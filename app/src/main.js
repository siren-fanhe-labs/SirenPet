'use strict';

const { app, BrowserWindow, ipcMain, Menu, screen, protocol, net, dialog, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const http = require('http');
const { spawn, execFileSync } = require('child_process');
const { pathToFileURL } = require('url');

// Electron 应用目录（main.js 在 app/src/ 里，页面在 app/，配置/语音/音色在仓库根目录）
const APP_ROOT = path.join(__dirname, '..');
const REPO_ROOT = path.join(APP_ROOT, '..');
// 打包后：app 代码在 resources/app.asar，外部资源（voice_server/voices/GenieData/assets 等）
// 由 electron-builder 的 extraResources 放到 resources/ 下。
const RESOURCE_ROOT = app.isPackaged ? process.resourcesPath : REPO_ROOT;
const WARDROBE_DIR = path.join(RESOURCE_ROOT, 'assets', 'model', 'wardrobe');
const DEFAULT_MODEL_SKIN = 'c513_02';

// 用自定义协议加载页面：file:// 下 Chromium 会拦截 XHR/fetch 读取本地
// .skel / .atlas，直接导致模型加载失败。pet:// 是标准安全源，没有这个问题。
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'pet',
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true },
  },
]);

// ---------------------------------------------------------------------------
// 配置
// ---------------------------------------------------------------------------
const CONFIG = {
  // 初始窗口尺寸（像素，逻辑像素）。载入模型后 renderer 会按角色实际包围盒
  // 回调 pet:resize 精确收缩窗口，尽量不留透明空白区。
  width: 460,
  height: 760,
  // 距离屏幕右下角的边距
  marginRight: 40,
  marginBottom: 20,
  // 给 Python 用的本地控制端口
  bridgePort: Number(process.env.PET_PORT || 8756),
};

// ---------------------------------------------------------------------------
// config.json：模型文件 / API 接口配置（renderer 通过 config:get 同步获取）
// ---------------------------------------------------------------------------
// portable 单文件运行时，程序会被解压到临时目录；配置和记忆必须写到
// portable exe 所在目录，否则退出后会丢失。
const PORTABLE_DIR = process.env.PORTABLE_EXECUTABLE_DIR || '';

function resolveDataRoot() {
  // portable：放在 portable exe 同级；dir：放在 SirenPet.exe 同级
  let baseDir = '';
  if (PORTABLE_DIR) {
    baseDir = PORTABLE_DIR;
  } else if (app.isPackaged) {
    baseDir = path.dirname(process.execPath);
  }
  if (!baseDir) return RESOURCE_ROOT;

  const candidate = path.join(baseDir, 'SirenPetData');
  try {
    fs.mkdirSync(path.join(candidate, 'config'), { recursive: true });
    return candidate;
  } catch (err) {
    console.error('[config] 数据目录不可写，回退到 resources:', err.message);
    return RESOURCE_ROOT;
  }
}

const DATA_ROOT = resolveDataRoot();

function ensureUserConfig() {
  const defaultConfig = path.join(RESOURCE_ROOT, 'config', 'config.json');
  const exampleConfig = path.join(RESOURCE_ROOT, 'config', 'config.example.json');
  const templateConfig = fs.existsSync(defaultConfig) ? defaultConfig : exampleConfig;
  const userConfigDir = path.join(DATA_ROOT, 'config');
  const userConfig = path.join(userConfigDir, 'config.json');
  try {
    fs.mkdirSync(userConfigDir, { recursive: true });
    if (!fs.existsSync(userConfig) && fs.existsSync(templateConfig)) {
      fs.copyFileSync(templateConfig, userConfig);
      console.log('[config] 已从模板创建用户配置:', userConfig);
      return;
    }
    // 升级兼容：老用户保留旧 config.json 时，无损补齐新版模板中新增的缺失字段（绝不覆盖已有值）
    if (fs.existsSync(userConfig) && fs.existsSync(templateConfig) && userConfig !== templateConfig) {
      const tpl = JSON.parse(fs.readFileSync(templateConfig, 'utf8'));
      const cur = JSON.parse(fs.readFileSync(userConfig, 'utf8'));
      if (tpl && typeof tpl === 'object' && cur && typeof cur === 'object') {
        const added = [];
        for (const [sec, tplVal] of Object.entries(tpl)) {
          if (!(sec in cur)) {
            cur[sec] = tplVal;
            added.push(sec);
            continue;
          }
          if (
            tplVal &&
            typeof tplVal === 'object' &&
            !Array.isArray(tplVal) &&
            cur[sec] &&
            typeof cur[sec] === 'object' &&
            !Array.isArray(cur[sec])
          ) {
            for (const [k, v] of Object.entries(tplVal)) {
              if (!(k in cur[sec])) {
                cur[sec][k] = v;
                added.push(`${sec}.${k}`);
              }
            }
          }
        }
        if (added.length) {
          const tmp = `${userConfig}.tmp`;
          fs.writeFileSync(tmp, `${JSON.stringify(cur, null, 2)}\n`, 'utf8');
          fs.renameSync(tmp, userConfig);
          console.log('[config] 已自动补齐新版默认配置项:', added.join(', '));
        }
      }
    }
  } catch (err) {
    console.error('[config] 初始化用户配置失败:', err.message);
  }
}

ensureUserConfig();

// ---------------------------------------------------------------------------
// 子进程日志：写进 logs/（开发模式）或 exe 同级目录（打包模式），方便排查问题
const RUNTIME_DIR = app.isPackaged ? path.dirname(process.execPath) : path.join(REPO_ROOT, 'logs');
let LOG_DIR = PORTABLE_DIR || RUNTIME_DIR;
try {
  fs.mkdirSync(LOG_DIR, { recursive: true });
} catch (err) {
  console.error('[log] 创建日志目录失败，回退到数据目录:', err.message);
  LOG_DIR = DATA_ROOT;
}

const MAIN_LOG_FILE = path.join(LOG_DIR, 'main_log.txt');
const TTS_LOG_FILE = path.join(LOG_DIR, 'tts_log.txt');
const KWS_LOG_FILE = path.join(LOG_DIR, 'kws_log.txt');

function resetLog(file, title) {
  try {
    fs.writeFileSync(file, `=== ${title} ${new Date().toISOString()} ===\n`, 'utf8');
  } catch {
    /* 忽略 */
  }
}

function logTo(file, text) {
  if (!file) return;
  const value = String(text || '');
  try {
    fs.appendFileSync(file, value.endsWith('\n') ? value : `${value}\n`, 'utf8');
  } catch {
    /* 忽略 */
  }
}

function logMain(text) {
  const line = `[${new Date().toISOString()}] ${text}`;
  console.log(line);
  logTo(MAIN_LOG_FILE, line);
}

const CONFIG_FILE_PATH = path.join(DATA_ROOT, 'config', 'config.json');

function toResourceRelative(absPath) {
  return path.relative(RESOURCE_ROOT, absPath).split(path.sep).join('/');
}

function readAtlasPageFiles(atlasPath) {
  const text = fs.readFileSync(atlasPath, 'utf8');
  const pages = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.includes(':')) continue;
    if (/\.(png|jpg|jpeg|webp)$/i.test(line)) pages.push(line);
  }
  return pages;
}

function scanWardrobeSkins() {
  const skins = [];
  if (!fs.existsSync(WARDROBE_DIR)) return skins;
  let entries = [];
  try {
    entries = fs.readdirSync(WARDROBE_DIR, { withFileTypes: true });
  } catch (err) {
    console.warn('[skin] 扫描皮肤目录失败:', err.message);
    return skins;
  }
  for (const ent of entries) {
    if (!ent.isDirectory() || ent.name.startsWith('_') || ent.name.startsWith('.')) continue;
    const folder = path.join(WARDROBE_DIR, ent.name);
    const metaPath = path.join(folder, 'skin.json');
    if (!fs.existsSync(metaPath)) continue;
    try {
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) || {};
      const id = String(meta.id || ent.name).trim() || ent.name;
      const name = String(meta.name || id).trim() || id;
      const skelName = String(meta.skel || '').trim();
      const atlasName = String(meta.atlas || '').trim();
      const iconName = String(meta.icon || '_icon.png').trim();
      const skelAbs = skelName ? path.resolve(folder, skelName) : '';
      const atlasAbs = atlasName ? path.resolve(folder, atlasName) : '';
      if (!skelAbs || !atlasAbs || !fs.existsSync(skelAbs) || !fs.existsSync(atlasAbs)) {
        console.warn(`[skin] 跳过不完整皮肤: ${ent.name}`);
        continue;
      }
      const missingPages = readAtlasPageFiles(atlasAbs).filter(
        (page) => !fs.existsSync(path.resolve(path.dirname(atlasAbs), page))
      );
      if (missingPages.length) {
        console.warn(`[skin] 皮肤 ${id} 缺少贴图页: ${missingPages.join(', ')}`);
        continue;
      }
      const iconAbs = path.resolve(folder, iconName);
      skins.push({
        id,
        name,
        skel: toResourceRelative(skelAbs),
        atlas: toResourceRelative(atlasAbs),
        icon: fs.existsSync(iconAbs) ? toResourceRelative(iconAbs) : '',
      });
    } catch (err) {
      console.warn(`[skin] 读取皮肤失败 (${ent.name}): ${err.message}`);
    }
  }
  skins.sort((a, b) => a.id.localeCompare(b.id, 'en', { numeric: true }));
  return skins;
}

function activeSkinId() {
  const skins = scanWardrobeSkins();
  const configured = String((APP_CONFIG.model && APP_CONFIG.model.skin) || '').trim();
  const preferred = configured || DEFAULT_MODEL_SKIN;
  if (skins.some((s) => s.id === preferred)) return preferred;
  if (skins.some((s) => s.id === DEFAULT_MODEL_SKIN)) return DEFAULT_MODEL_SKIN;
  return skins.length ? skins[0].id : preferred;
}

function applyActiveSkin(config, requestedSkin = '') {
  if (!config || !config.model) return;
  const skins = scanWardrobeSkins();
  if (!skins.length) return;
  const wanted = String(requestedSkin || activeSkinId()).trim();
  const skin = skins.find((s) => s.id === wanted) || skins.find((s) => s.id === DEFAULT_MODEL_SKIN) || skins[0];
  config.model.skin = skin.id;
  config.model.skel = skin.skel;
  config.model.atlas = skin.atlas;
  if (skin.icon) config.model.avatar = skin.icon;
}

function loadConfigFile() {
  const fallback = {
    model: { pic: '', skel: 'c513_02_00.skel', atlas: 'c513_02_00.atlas', skin: DEFAULT_MODEL_SKIN },
    api: { baseUrl: '', apiKey: '', model: '' },
    roleplay: { name: '赛莲', systemPrompt: '' },
    ui: { defaultView: 'full', autoHideChat: false, respectManualHide: true },
    voiceprint: { enabled: false, threshold: 0.75, model_path: '', my_voice_path: '' },
    emotion: { enabled: false, default: 'happy', ref_audio: {} },
    tts: {},
    // 本地语音助手（KWS + VAD + ASR）。没有这个配置时默认尝试启动；
    // 不想用语音唤醒时在 config.json 里写 "kws": { "enabled": false }。
    kws: { enabled: true },
  };
  try {
    const raw = fs.readFileSync(CONFIG_FILE_PATH, 'utf8');
    const cfg = JSON.parse(raw) || {};
    return {
      model: { ...fallback.model, ...(cfg.model || {}) },
      api: { ...fallback.api, ...(cfg.api || {}) },
      roleplay: { ...fallback.roleplay, ...(cfg.roleplay || {}) },
      ui: { ...fallback.ui, ...(cfg.ui || {}) },
      voiceprint: { ...fallback.voiceprint, ...(cfg.voiceprint || {}) },
      emotion: {
        ...fallback.emotion,
        ...(cfg.emotion || {}),
        ref_audio: {
          ...fallback.emotion.ref_audio,
          ...((cfg.emotion && cfg.emotion.ref_audio) || {}),
        },
      },
      tts: { ...fallback.tts, ...(cfg.tts || {}) },
      kws: { ...fallback.kws, ...(cfg.kws || {}) },
    };
  } catch (err) {
    console.error('[config] 读取 config.json 失败，使用默认配置:', err.message);
    return fallback;
  }
}

const APP_CONFIG = loadConfigFile();
applyActiveSkin(APP_CONFIG);

/**
 * 参考音频路径防呆：
 * 换电脑后 config.json 里的绝对路径很容易失效，启动时统一解析成绝对路径。
 * 配置的音频不存在 -> 回退到项目内 tts_engine/ref_audio/ 同名文件；
 * 两者都不存在 -> 打印醒目红字警告，但绝不阻止程序启动。
 */
function resolveVoiceRefFallback(voiceName, fileName) {
  const candidates = [
    path.join(DATA_ROOT, 'voices', voiceName, 'ref_audio', fileName),
    path.join(RESOURCE_ROOT, 'voices', voiceName, 'ref_audio', fileName),
    path.join(RESOURCE_ROOT, 'tts_engine', 'ref_audio', fileName),
  ];
  return candidates.find((p) => fs.existsSync(p)) || candidates[1];
}

function resolveTtsRefAudio(config) {
  if (!config || !config.tts) return;
  const tts = config.tts;
  const activeVoice = String(tts.voice || 'siren').trim() || 'siren';
  const configured = typeof tts.ref_audio_path === 'string' ? tts.ref_audio_path.trim() : '';
  const configuredPath = configured
    ? path.isAbsolute(configured)
      ? configured
      : path.join(RESOURCE_ROOT, configured)
    : '';
  const fallbackPath = resolveVoiceRefFallback(activeVoice, 'neutral.wav');

  if (configuredPath && fs.existsSync(configuredPath)) {
    tts.ref_audio_path = configuredPath;
  } else if (fs.existsSync(fallbackPath)) {
    if (configured) {
      console.warn(`[TTS] 参考音频不存在: ${configuredPath}，已自动改用项目内路径: ${fallbackPath}`);
    }
    tts.ref_audio_path = fallbackPath;
  } else {
    console.warn(
      `[TTS] 未找到本地参考音频（使用 edge_tts / openai_tts 等在线引擎时可忽略）：${configuredPath || fallbackPath}`
    );
    tts.ref_audio_path = configuredPath || fallbackPath;
  }

  // 情绪音色：每一条参考音频同样做存在性检查和项目内回退
  const emotion = config.emotion;
  if (!emotion || !emotion.ref_audio || typeof emotion.ref_audio !== 'object') return;
  const fallbackNames = {
    happy: 'happy.wav',
    sad: 'sad.wav',
    angry: 'angry.wav',
    neutral: 'neutral.wav',
  };

  for (const key of Object.keys(emotion.ref_audio)) {
    const entry = emotion.ref_audio[key];
    if (!entry || typeof entry !== 'object') continue;
    const rawPath = typeof entry.path === 'string' ? entry.path.trim() : '';
    const resolved = rawPath ? (path.isAbsolute(rawPath) ? rawPath : path.join(RESOURCE_ROOT, rawPath)) : '';
    const fallback = resolveVoiceRefFallback(activeVoice, fallbackNames[key] || 'neutral.wav');

    if (resolved && fs.existsSync(resolved)) {
      entry.path = resolved;
    } else if (fs.existsSync(fallback)) {
      if (rawPath) {
        console.warn(`[TTS] 情绪音色 ${key} 参考音频不存在: ${resolved}，已改用: ${fallback}`);
      }
      entry.path = fallback;
    } else {
      entry.path = resolved || fallback;
    }
  }
}

resolveTtsRefAudio(APP_CONFIG);

// ---------------------------------------------------------------------------
// 功能开关：右键菜单修改后立即写回 config.json，并通知 renderer / Python
// ---------------------------------------------------------------------------
function writeConfigFile(raw) {
  const payload = `${JSON.stringify(raw, null, 2)}\n`;
  const tmp = `${CONFIG_FILE_PATH}.tmp`;
  fs.writeFileSync(tmp, payload, 'utf8');
  fs.renameSync(tmp, CONFIG_FILE_PATH);
}

/** 修改 config.json 里某个功能块的若干字段，并同步到内存 */
function updateConfigSection(section, patch) {
  try {
    // 重新读一遍，保留用户在别处的手动修改和 _comment 注释键
    const raw = JSON.parse(fs.readFileSync(CONFIG_FILE_PATH, 'utf8')) || {};
    if (!raw[section] || typeof raw[section] !== 'object') raw[section] = {};
    Object.assign(raw[section], patch);
    writeConfigFile(raw);

    if (!APP_CONFIG[section] || typeof APP_CONFIG[section] !== 'object') APP_CONFIG[section] = {};
    Object.assign(APP_CONFIG[section], patch);

    if (win && !win.isDestroyed()) {
      win.webContents.send('config:updated', {
        changed: section,
        model: APP_CONFIG.model,
        voiceprint: APP_CONFIG.voiceprint,
        emotion: APP_CONFIG.emotion,
        tts: APP_CONFIG.tts,
        ui: APP_CONFIG.ui,
      });
    }
    console.log(`[config] ${section}:`, patch);
  } catch (err) {
    console.error(`[config] 保存 ${section} 配置失败:`, err.message);
  }
}

/** 兼容旧调用：只改 enabled */
function setKwsEnabled(enabled) {
  const next = !!enabled;
  updateConfigSection('kws', { enabled: next });
  if (!next) {
    if (kwsProcess) {
      killChild('kws', kwsProcess);
      kwsProcess = null;
    }
    kwsReady = false;
    logMain('[kws] 用户已关闭离线语音唤醒');
    return;
  }
  if (kwsProcess) return;
  logMain('[kws] 用户已开启离线语音唤醒，正在启动…');
  startKwsService(bridgePort).catch((err) => {
    logMain(`[kws] 手动启动失败: ${err.message}`);
  });
}

function setFeatureEnabled(section, enabled) {
  updateConfigSection(section, { enabled: !!enabled });
}

/** 兼容旧配置：没有 mode 时，enabled=true 等同 all，false 等同 off */
function voiceprintMode() {
  const vp = APP_CONFIG.voiceprint || {};
  if (vp.mode === 'wake' || vp.mode === 'all' || vp.mode === 'off') return vp.mode;
  return vp.enabled === false ? 'off' : 'all';
}

function setVoiceprintMode(mode) {
  updateConfigSection('voiceprint', { mode, enabled: mode !== 'off' });
}

// ---------------------------------------------------------------------------
// memory.json：赛莲的长期日记，由 renderer 通过 IPC 读写
// ---------------------------------------------------------------------------
const MEMORY_FILE = path.join(DATA_ROOT, 'config', 'memory.json');

function todayDate() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function normalizeDate(value) {
  const match = String(value || '').match(/\d{4}-\d{2}-\d{2}/);
  return match ? match[0] : '';
}

/** 模型偶尔会把换行输出成字面量 \n（JSON 里表现为 \\n），这里统一还原成真实换行 */
function normalizeDiaryText(value) {
  return String(value || '')
    .replace(/\\+r\\+n/g, '\n')
    .replace(/\\+n/g, '\n')
    .replace(/\\+r/g, '\n')
    .replace(/\r\n?/g, '\n')
    .trim();
}

/**
 * 统一成按天归档的日记格式，并兼容旧版 { time, content }。
 * 同一天的多条旧记录会合并成一篇，避免出现重复的 date。
 */
function normalizeMemories(list) {
  if (!Array.isArray(list)) return [];
  const byDate = new Map();
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const date = normalizeDate(item.date || item.time) || todayDate();
    const raw = item.diary != null ? item.diary : item.content;
    const diary = normalizeDiaryText(raw);
    if (!diary) continue;
    const prev = byDate.get(date);
    byDate.set(date, prev ? `${prev}\n${diary}` : diary);
  }
  return Array.from(byDate, ([date, diary]) => ({ date, diary })).sort((a, b) =>
    a.date < b.date ? -1 : a.date > b.date ? 1 : 0
  );
}

/** 读取记忆；文件不存在或损坏时返回空数组，绝不阻塞聊天 */
function readMemory() {
  try {
    const raw = fs.readFileSync(MEMORY_FILE, 'utf8');
    const data = JSON.parse(raw);
    return { memories: normalizeMemories(data && data.memories) };
  } catch (err) {
    if (err.code !== 'ENOENT') {
      console.error('[memory] 读取 memory.json 失败:', err.message);
    }
    return { memories: [] };
  }
}

/** 原子写入：先写临时文件再 rename，避免写一半时被读到损坏内容 */
function writeMemory(data) {
  const memories = normalizeMemories(data && data.memories);
  const payload = `${JSON.stringify({ memories }, null, 2)}\n`;
  try {
    fs.mkdirSync(path.dirname(MEMORY_FILE), { recursive: true });
    const tmp = `${MEMORY_FILE}.tmp`;
    fs.writeFileSync(tmp, payload, 'utf8');
    fs.renameSync(tmp, MEMORY_FILE);
    return { memories };
  } catch (err) {
    console.error('[memory] 写入 memory.json 失败:', err.message);
    return { memories, error: err.message };
  }
}

// 后台运行也要保持 60fps，不能被 Chromium 节流
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
// 彻底禁用触摸屏 / 触摸板的 pinch-to-zoom，避免长按拖动被当成双指缩放手势把画面放大
app.commandLine.appendSwitch('disable-pinch');

let win = null;
let dragTimer = null;
let bridge = null;
let bridgePort = CONFIG.bridgePort;

/** 视角（右键菜单控制，只有全身 / 半身两套固定尺寸）；初始值来自 config.ui.defaultView */
let viewMode = APP_CONFIG.ui && APP_CONFIG.ui.defaultView === 'head' ? 'head' : 'full';

/** 聊天面板状态 + 角色真实需要的窗口尺寸（开关聊天时按它增减窗口） */
let chatVisible = false;
let lastPetSize = { width: CONFIG.width, height: CONFIG.height };
/** 聊天期间请求的视角切换，等面板收起后再应用 */
let pendingView = null;
/** 面板与画布之间的间隙（像素） */
const CHAT_GAP = 12;

/** renderer 上报的快照，供 /state 查询 */
const petState = {
  ready: false,
  base: null,
  current: null,
  animations: [],
  error: null,
  // renderer 播放 TTS 时上报，语音助手靠它做半双工回声保护
  speaking: false,
};

// ---------------------------------------------------------------------------
// 启动时序：先拉起 TTS 服务，预热完成后再显示窗口
// ---------------------------------------------------------------------------
const STARTUP_TIMEOUT_MS = 20000;
const HARD_STARTUP_TIMEOUT_MS = 135000;
const TTS_HEALTH_INTERVAL_MS = 500;
const TTS_HEALTH_TIMEOUT_MS = 120000;
const KWS_READY_TIMEOUT_MS = 25000;

let pageReady = false;
let petReady = false;
let ttsReady = false;
let kwsReady = false;
let kwsAttempted = false;
let servicesReady = false;
let forcedShow = false;
let windowShown = false;
let startupError = '';
let startupFatal = false;
let softShowTimer = null;
let hardShowTimer = null;
let splashWindow = null;
let splashStatusText = null;
let settingsWindow = null;
let settingsIsFirstRun = false;
let firstRunPrompted = false;
let ttsProcess = null;
let kwsProcess = null;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 启动时把所有路径/资源存在性写入 main_log.txt，排查打包问题 */
function logStartupEnvironment() {
  logMain(`[startup] isPackaged=${app.isPackaged}`);
  logMain(`[startup] execPath=${process.execPath}`);
  logMain(`[startup] __dirname=${__dirname}`);
  logMain(`[startup] APP_ROOT=${APP_ROOT}`);
  logMain(`[startup] RESOURCE_ROOT=${RESOURCE_ROOT}`);
  logMain(`[startup] DATA_ROOT=${DATA_ROOT}`);
  logMain(`[startup] PORTABLE_DIR=${PORTABLE_DIR || '(none)'}`);
  logMain(`[startup] LOG_DIR=${LOG_DIR}`);
  logMain(`[startup] TTS url=${(APP_CONFIG.tts && APP_CONFIG.tts.url) || ''}`);
  logMain(`[startup] logs: main=${MAIN_LOG_FILE} tts=${TTS_LOG_FILE} kws=${KWS_LOG_FILE}`);

  const checks = {
    'voice_server dir': path.join(RESOURCE_ROOT, 'voice_server'),
    'voice_server/server.py': path.join(RESOURCE_ROOT, 'voice_server', 'server.py'),
    'voice_server/kws_assistant.py': path.join(RESOURCE_ROOT, 'voice_server', 'kws_assistant.py'),
    'voices dir': path.join(RESOURCE_ROOT, 'voices'),
    GenieData: path.join(RESOURCE_ROOT, 'GenieData'),
    'config template': path.join(RESOURCE_ROOT, 'config', 'config.example.json'),
    'user config': path.join(DATA_ROOT, 'config', 'config.json'),
    'assets/model': path.join(RESOURCE_ROOT, 'assets', 'model'),
  };
  for (const [label, value] of Object.entries(checks)) {
    logMain(`[startup] ${fs.existsSync(value) ? 'OK' : 'MISSING'} ${label}: ${value}`);
  }
}

// ---------------------------------------------------------------------------
// Splash Screen
// ---------------------------------------------------------------------------
function createSplashWindow() {
  if (splashWindow || windowShown) return;

  splashWindow = new BrowserWindow({
    width: 300,
    height: 300,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    closable: true,
    skipTaskbar: true,
    alwaysOnTop: true,
    hasShadow: false,
    focusable: false,
    show: false,
    webPreferences: {
      // Splash 是本地静态页，没有 Node；关掉 contextIsolation 让
      // executeJavaScript 能直接调用 window.setSplashStatus。
      contextIsolation: false,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  });

  splashWindow.setAlwaysOnTop(true, 'screen-saver');
  splashWindow.loadURL('pet://app/splash.html');

  splashWindow.webContents.once('did-finish-load', () => {
    applySplashStatus();
  });

  splashWindow.once('ready-to-show', () => {
    if (!splashWindow || splashWindow.isDestroyed()) return;
    const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    const area = display.workArea;
    const size = 300;
    splashWindow.setBounds({
      x: Math.round(area.x + (area.width - size) / 2),
      y: Math.round(area.y + (area.height - size) / 2),
      width: size,
      height: size,
    });
    splashWindow.showInactive();
  });

  splashWindow.on('closed', () => {
    splashWindow = null;
  });
}

function closeSplash() {
  if (!splashWindow) return;
  const current = splashWindow;
  splashWindow = null;
  try {
    if (!current.isDestroyed()) current.destroy();
  } catch {
    /* 忽略 */
  }
}

function applySplashStatus() {
  if (!splashStatusText || !splashWindow || splashWindow.isDestroyed()) return;
  const script = `window.setSplashStatus && window.setSplashStatus(${JSON.stringify(
    splashStatusText
  )});`;
  splashWindow.webContents.executeJavaScript(script).catch(() => {});
}

function setSplashStatus(text) {
  splashStatusText = text;
  logMain(`[splash] ${text}`);
  applySplashStatus();
}

function closeSettingsWindow() {
  if (settingsWindow && !settingsWindow.isDestroyed()) {
    try {
      settingsWindow.close();
    } catch {
      /* 忽略 */
    }
  }
  settingsWindow = null;
}

function isLocalEndpoint(baseUrl) {
  const val = String(baseUrl || '').trim().toLowerCase();
  return /^https?:\/\/(127\.0\.0\.1|localhost|0\.0\.0\.0|\[::1\])(?::\d+)?(\/|$)/.test(val);
}

function needsApiKeySetup() {
  const api = APP_CONFIG.api || {};
  const key = String(api.apiKey || '').trim();
  if (key) return false;
  if (isLocalEndpoint(api.baseUrl)) return false;
  return true;
}

function resolveChatEndpoint(baseUrl) {
  const base = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!base) return '';
  if (/\/chat\/completions$/i.test(base)) return base;
  if (/\/v1$/i.test(base)) return `${base}/chat/completions`;
  return `${base}/v1/chat/completions`;
}

function openSettingsWindow(isFirstRun = false) {
  settingsIsFirstRun = !!isFirstRun;
  if (settingsWindow && !settingsWindow.isDestroyed()) {
    settingsWindow.show();
    settingsWindow.focus();
    return;
  }

  settingsWindow = new BrowserWindow({
    width: 540,
    height: 615,
    frame: false,
    resizable: false,
    minimizable: false,
    maximizable: false,
    center: true,
    alwaysOnTop: true,
    backgroundColor: '#151223',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'settings-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  settingsWindow.setMenu(null);
  settingsWindow.loadURL('pet://app/settings.html');
  settingsWindow.once('ready-to-show', () => {
    if (settingsWindow && !settingsWindow.isDestroyed()) {
      settingsWindow.show();
      settingsWindow.focus();
    }
  });
  settingsWindow.on('closed', () => {
    settingsWindow = null;
  });
}

/** 页面、模型、TTS 都就绪后才显示窗口；超时则强制显示并提示 */
function maybeShowWindow() {
  if (windowShown || !win || win.isDestroyed()) return;
  if (!forcedShow && (!pageReady || !petReady || !servicesReady)) return;

  windowShown = true;
  if (softShowTimer) {
    clearTimeout(softShowTimer);
    softShowTimer = null;
  }
  if (hardShowTimer) {
    clearTimeout(hardShowTimer);
    hardShowTimer = null;
  }

  // 先关 Splash，再弹赛莲
  closeSplash();
  placeBottomRight();
  win.show();
  win.setAlwaysOnTop(true, 'screen-saver');
  console.log('[startup] 窗口已显示');

  // 首次启动且未填写云端 API Key 时，自动弹出图形化快速设置窗口引导配置
  if (!firstRunPrompted && needsApiKeySetup()) {
    firstRunPrompted = true;
    setTimeout(() => {
      if (win && !win.isDestroyed()) openSettingsWindow(true);
    }, 450);
  }

  if (startupError) {
    logMain(`[startup] ${startupError}`);
    try {
      win.webContents.send('pet:startup-info', { message: startupError, fatal: startupFatal });
    } catch {
      /* 页面还没加载好时忽略 */
    }
    // 只有真正失败（服务进程没起来/已退出）才弹模态框；
    // 单纯的“还在加载”只写日志，不打断用户。
    if (startupFatal) {
      try {
        dialog
          .showMessageBox(win, {
            type: 'error',
            title: 'SirenPet 启动失败',
            message: startupError,
            detail: `请查看日志：\n${TTS_LOG_FILE}\n${KWS_LOG_FILE}`,
            noLink: true,
          })
          .catch(() => {});
      } catch {
        /* 忽略 */
      }
    }
  }
}

function triggerStartupSlow() {
  if (windowShown) return;
  softShowTimer = null;
  setSplashStatus('加载较慢，请稍候…');
  logMain('[startup] 20 秒软超时：Splash 显示加载较慢，继续等待 TTS');
}

function triggerHardStartupTimeout() {
  if (windowShown) return;
  hardShowTimer = null;
  forcedShow = true;

  if (ttsReady) {
    startupFatal = false;
    startupError = `界面/模型加载超时，已强制显示。日志: ${MAIN_LOG_FILE}`;
  } else {
    startupFatal = true;
    startupError = `TTS 启动超时（135 秒），已强制显示。请查看 ${TTS_LOG_FILE}`;
  }

  logMain(`[startup] 135 秒硬超时：${startupError}`);
  maybeShowWindow();
}

// 页面/模型资源查找：优先 app.asar 内的页面，找不到再查 resources/（extraResources）
function resolveAppFilePath(rel) {
  const clean = path.normalize(rel).replace(/^([/\\])+/, '');
  const roots = RESOURCE_ROOT === APP_ROOT ? [APP_ROOT] : [APP_ROOT, RESOURCE_ROOT];
  for (const root of roots) {
    const candidate = path.normalize(path.join(root, clean));
    if (candidate !== root && !candidate.startsWith(root + path.sep)) continue;
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

/** 开发模式回退用的 Python；打包后优先使用 siren_tts_server.exe */
function resolvePythonExe() {
  const names = process.platform === 'win32' ? ['python.exe', 'python'] : ['python3', 'python'];
  const candidates = [process.env.SIREN_PYTHON, ...names].filter(Boolean);
  for (const candidate of candidates) {
    if (candidate === path.basename(candidate) || fs.existsSync(candidate)) return candidate;
  }
  return names[0];
}

function ttsEndpoint() {
  const raw = (APP_CONFIG.tts && APP_CONFIG.tts.url) || 'http://127.0.0.1:9880/tts';
  try {
    const url = new URL(raw);
    const local = ['127.0.0.1', 'localhost', '::1'].includes(url.hostname.toLowerCase());
    return {
      origin: url.origin,
      health: `${url.origin}/health`,
      voices: `${url.origin}/voices`,
      switchVoice: `${url.origin}/voice/switch`,
      switchProvider: `${url.origin}/provider/switch`,
      port: url.port || '9880',
      local,
    };
  } catch {
    return {
      origin: 'http://127.0.0.1:9880',
      health: 'http://127.0.0.1:9880/health',
      voices: 'http://127.0.0.1:9880/voices',
      switchVoice: 'http://127.0.0.1:9880/voice/switch',
      switchProvider: 'http://127.0.0.1:9880/provider/switch',
      port: '9880',
      local: true,
    };
  }
}

function httpGetJson(url, timeoutMs = 1000) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { timeout: timeoutMs }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        data += chunk;
      });
      res.on('end', () => {
        try {
          resolve(JSON.parse(data));
        } catch (err) {
          reject(err);
        }
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

function httpPostJson(url, payload, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const body = Buffer.from(JSON.stringify(payload || {}), 'utf8');
    const req = http.request(
      {
        hostname: target.hostname,
        port: target.port || 80,
        path: `${target.pathname}${target.search}`,
        method: 'POST',
        timeout: timeoutMs,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': body.length,
        },
      },
      (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          data += chunk;
        });
        res.on('end', () => {
          try {
            const parsed = JSON.parse(data || '{}');
            if (res.statusCode && res.statusCode >= 400) {
              reject(new Error(parsed.error || `HTTP ${res.statusCode}`));
              return;
            }
            resolve(parsed);
          } catch (err) {
            reject(err);
          }
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

function isTtsHealth(data) {
  return !!(data && data.ok === true && (data.character || data.sample_rate));
}

async function checkTtsHealth(healthUrl) {
  try {
    return isTtsHealth(await httpGetJson(healthUrl, 800));
  } catch {
    return false;
  }
}

function pipeChildLogs(name, child, logFile, onText) {
  const attach = (stream, tag) => {
    if (!stream) return;
    stream.setEncoding('utf8');
    stream.on('data', (text) => {
      const value = String(text);
      logTo(logFile, `[${tag}] ${value}`);
      for (const line of value.split(/\r?\n/)) {
        if (line.trim()) console.log(`[${name}:${tag}] ${line}`);
      }
      if (onText) onText(value);
    });
  };
  attach(child.stdout, 'out');
  attach(child.stderr, 'err');
}

function spawnService(name, command, args, cwd, envExtra = {}, onText = null, logFile = null) {
  logTo(logFile, `\n=== ${new Date().toISOString()} spawn ${name} ===`);
  logTo(logFile, `command=${command}`);
  logTo(logFile, `args=${JSON.stringify(args)}`);
  logTo(logFile, `cwd=${cwd}`);
  logTo(logFile, `cwd exists=${fs.existsSync(cwd)}`);
  logTo(logFile, `command exists=${fs.existsSync(command)}`);
  for (const key of [
    'GENIE_DATA_DIR',
    'GENIE_ONNX_DIR',
    'GENIE_TTS_PORT',
    'GENIE_CHARACTER',
    'GENIE_LANGUAGE',
    'SIREN_CONFIG_PATH',
    'SIREN_PARENT_PID',
    'PET_BRIDGE_PORT',
    'PYTHONIOENCODING',
    'PYTHONUNBUFFERED',
  ]) {
    if (envExtra[key] !== undefined) logTo(logFile, `${key}=${envExtra[key]}`);
  }

  let child = null;
  try {
    child = spawn(command, args, {
      cwd,
      env: { ...process.env, ...envExtra },
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    logTo(logFile, `spawn error: ${err.stack || err.message}`);
    console.error(`[${name}] 启动失败:`, err.message);
    return null;
  }

  logTo(logFile, `pid=${child.pid}`);
  pipeChildLogs(name, child, logFile, onText);
  console.log(`[startup] 已启动 ${name}: ${command} (pid=${child.pid})`);
  child.on('error', (err) => {
    logTo(logFile, `process error: ${err.stack || err.message}`);
    console.error(`[${name}] 进程错误:`, err.message);
  });
  child.on('exit', (code, signal) => {
    const line = `[${new Date().toISOString()}] process exit code=${code} signal=${signal || ''}`;
    logTo(logFile, line);
    console.log(`[${name}] 进程退出 code=${code} signal=${signal || ''}`);
    if (name === 'tts') ttsProcess = null;
    if (name === 'kws') kwsProcess = null;
  });
  return child;
}

function killChild(name, child) {
  if (!child || !child.pid || child.__sirenKilled) return;
  child.__sirenKilled = true;

  // PyInstaller onefile 是「引导父进程 + 实际子进程」两层，
  // 只 kill 父进程会留下真正占端口的子进程，必须 taskkill /T 杀整棵树。
  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        timeout: 3000,
        stdio: 'ignore',
      });
      console.log(`[shutdown] 结束 ${name} 进程树 pid=${child.pid}`);
    } catch (err) {
      if (err && !/not found|没有找到/i.test(String(err.message))) {
        console.warn(`[shutdown] taskkill ${name} 失败:`, err.message);
      }
    }
    return;
  }

  try {
    child.kill('SIGTERM');
    console.log(`[shutdown] 结束 ${name}`);
  } catch {
    /* 忽略 */
  }
}

/**
 * 启动 TTS：优先 resources/tts_engine/siren_tts_server.exe；
 * 开发环境找不到 exe 时回退到 python genie_api.py。
 * 启动后轮询 /health，直到预热完成或超时。
 */
async function startTtsService() {
  const endpoint = ttsEndpoint();
  logMain(`[startup] TTS health=${endpoint.health} local=${endpoint.local}`);
  if (await checkTtsHealth(endpoint.health)) {
    logMain('[startup] 检测到已运行的 TTS 服务，跳过启动');
    ttsReady = true;
    refreshVoices().catch(() => {});
    setSplashStatus('语音模块已就绪，正在唤醒赛莲…');
    maybeShowWindow();
    return true;
  }

  let command = null;
  let args = [];
  let cwd = RESOURCE_ROOT;

  if (endpoint.local) {
    const exeCandidates = [
      path.join(RESOURCE_ROOT, 'voice_server', 'siren_voice_server', 'siren_voice_server.exe'),
      path.join(RESOURCE_ROOT, 'voice_server', 'siren_voice_server.exe'),
      // 兼容旧版打包路径
      path.join(RESOURCE_ROOT, 'tts_engine', 'siren_tts_server', 'siren_tts_server.exe'),
      path.join(RESOURCE_ROOT, 'tts_engine', 'siren_tts_server.exe'),
    ];
    const exePath = exeCandidates.find((item) => fs.existsSync(item));
    const scriptCandidates = [
      path.join(RESOURCE_ROOT, 'voice_server', 'server.py'),
      path.join(RESOURCE_ROOT, 'tts_engine', 'genie_api.py'),
    ];
    const scriptPath = scriptCandidates.find((item) => fs.existsSync(item));

    for (const item of exeCandidates) {
      logMain(`[startup] TTS exe ${fs.existsSync(item) ? 'OK' : 'MISSING'}: ${item}`);
    }
    logMain(`[startup] TTS script=${scriptPath || '(none)'}`);

    if (exePath) {
      command = exePath;
      cwd = path.dirname(exePath);
    } else if (scriptPath) {
      command = resolvePythonExe();
      args = [scriptPath];
      cwd = path.dirname(scriptPath);
      console.log('[startup] 开发模式启动 Python 语音服务:', command, scriptPath);
    }
  } else {
    console.log('[startup] TTS 地址不是本机，不启动本地服务');
  }

  logMain(`[startup] TTS command=${command || '(none)'} cwd=${cwd}`);

  const voicesDir =
    app.isPackaged && fs.existsSync(path.join(DATA_ROOT, 'voices'))
      ? path.join(DATA_ROOT, 'voices')
      : path.join(RESOURCE_ROOT, 'voices');

  const env = {
    GENIE_DATA_DIR: path.join(RESOURCE_ROOT, 'GenieData'),
    GENIE_TTS_PORT: endpoint.port,
    GENIE_CHARACTER: (APP_CONFIG.tts && APP_CONFIG.tts.voice) || 'siren',
    GENIE_LANGUAGE: (APP_CONFIG.tts && APP_CONFIG.tts.text_lang) || 'zh',
    SIREN_CONFIG_PATH: CONFIG_FILE_PATH,
    SIREN_TTS_CACHE_DIR: path.join(DATA_ROOT, 'tts_cache'),
    SIREN_VOICES_DIR: voicesDir,
    PYTHONIOENCODING: 'utf-8',
    PYTHONUNBUFFERED: '1',
    // 父进程看门狗：Electron 被强杀 / 崩溃时子进程收不到退出信号，
    // 这里把主进程 PID 传进去，让 TTS 自己发现父进程没了就退出、释放端口。
    SIREN_PARENT_PID: String(process.pid),
  };

  // 语音设备：config.tts.device = auto/cpu/gpu，决定 ONNX 后端（改后需重启语音服务）
  const ttsDeviceValue = String((APP_CONFIG.tts && APP_CONFIG.tts.device) || 'auto').toLowerCase();
  if (ttsDeviceValue === 'cpu' || ttsDeviceValue === 'gpu') {
    env.GENIE_ONNX_PROVIDER = ttsDeviceValue;
  }

  // 可选：如果 onnx_models 作为外部资源放在 tts_engine/onnx_models，
  // 就让服务读取外部目录；否则使用 exe 内置的模型。
  const externalModels = path.join(RESOURCE_ROOT, 'tts_engine', 'onnx_models');
  if (fs.existsSync(path.join(externalModels, 't2s_encoder_fp32.onnx'))) {
    env.GENIE_ONNX_DIR = externalModels;
  }

  let exited = false;
  if (command) {
    const child = spawnService('tts', command, args, cwd, env, null, TTS_LOG_FILE);
    if (!child) {
      console.error('[startup] TTS 进程创建失败');
      return false;
    }
    ttsProcess = child;
    child.on('exit', () => {
      exited = true;
    });
    setSplashStatus('正在加载语音模块…');
  } else if (endpoint.local) {
    logMain('[startup] 找不到 siren_tts_server.exe / genie_api.py，TTS 无法启动');
    return false;
  }

  const started = Date.now();
  let lastLogged = -1;
  while (Date.now() - started < TTS_HEALTH_TIMEOUT_MS) {
    const elapsed = Date.now() - started;
    if (elapsed - lastLogged >= 5000) {
      lastLogged = elapsed;
      logMain(`[startup] 等待 TTS /health… ${(elapsed / 1000).toFixed(0)}s`);
    }
    if (exited) {
      logMain('[startup] TTS 进程已退出，停止等待');
      return false;
    }
    if (await checkTtsHealth(endpoint.health)) {
      ttsReady = true;
      refreshVoices().catch(() => {});
      setSplashStatus('语音模块已就绪，正在唤醒赛莲…');
      logMain(
        `[startup] TTS 就绪（${((Date.now() - started) / 1000).toFixed(1)}s）` +
          (windowShown ? '（窗口已显示，延迟就绪）' : '')
      );
      maybeShowWindow();
      return true;
    }
    await sleep(TTS_HEALTH_INTERVAL_MS);
  }

  logMain('[startup] 等待 TTS 就绪超时（120s）');
  return false;
}

/**
 * 可选 KWS 语音助手：
 * - 打包版优先找 py_scripts/siren_kws.exe；
 * - 开发模式回退到 python py_scripts/test_kws.py。
 * 没有这个 exe 时只打印提示，不影响窗口显示。
 */
function startKwsService(bridgePortValue) {
  return new Promise((resolve) => {
    if (!APP_CONFIG.kws || APP_CONFIG.kws.enabled === false) {
      logMain('[startup] KWS 未启用');
      kwsReady = true;
      resolve(true);
      return;
    }

    kwsAttempted = true;
    if (!bridgePortValue) {
      logMain('[startup] 桥接端口未就绪，跳过 KWS');
      resolve(false);
      return;
    }

    const exeCandidates = [
      path.join(RESOURCE_ROOT, 'voice_server', 'siren_kws', 'siren_kws.exe'),
      path.join(RESOURCE_ROOT, 'voice_server', 'siren_kws.exe'),
      path.join(RESOURCE_ROOT, 'py_scripts', 'siren_kws.exe'),
    ];
    const exePath = exeCandidates.find((item) => fs.existsSync(item));
    const scriptPath = path.join(RESOURCE_ROOT, 'voice_server', 'kws_assistant.py');
    let command = null;
    let args = [];
    let cwd = RESOURCE_ROOT;

    logMain(`[startup] KWS exe=${exePath || '(none)'}`);
    logMain(`[startup] KWS script ${fs.existsSync(scriptPath) ? 'OK' : 'MISSING'}: ${scriptPath}`);

    if (exePath) {
      command = exePath;
      cwd = path.dirname(exePath);
    } else if (!app.isPackaged && fs.existsSync(scriptPath)) {
      command = resolvePythonExe();
      args = [scriptPath];
      cwd = path.dirname(scriptPath);
    }

    logMain(`[startup] KWS command=${command || '(none)'} cwd=${cwd}`);

    if (!command) {
      logMain(
        '[startup] 未找到 KWS 可执行文件；打包版需要额外用 PyInstaller 打包 py_scripts/test_kws.py'
      );
      resolve(false);
      return;
    }

    setSplashStatus('正在准备语音助手…');

    let settled = false;
    const finish = (ok, note) => {
      if (settled) return;
      settled = true;
      kwsReady = ok;
      console.log(`[startup] KWS ${ok ? '就绪' : '未就绪'}${note ? ` (${note})` : ''}`);
      resolve(ok);
    };

    kwsProcess = spawnService(
      'kws',
      command,
      args,
      cwd,
      {
        PET_BRIDGE_PORT: String(bridgePortValue),
        SIREN_CONFIG_PATH: path.join(DATA_ROOT, 'config', 'config.json'),
        SIREN_KWS_MODELS_DIR: path.join(RESOURCE_ROOT, 'models', 'kws_asr'),
        PYTHONIOENCODING: 'utf-8',
        PYTHONUNBUFFERED: '1',
        // 父进程看门狗：强杀 / 崩溃时自动退出，避免一直占着麦克风。
        SIREN_PARENT_PID: String(process.pid),
      },
      (text) => {
        if (/等待唤醒词|\[mic\] 输入设备/.test(text)) {
          kwsReady = true;
          if (!settled) finish(true);
          else console.log('[startup] KWS 延迟就绪');
        }
      },
      KWS_LOG_FILE
    );

    if (!kwsProcess) {
      resolve(false);
      return;
    }

    kwsProcess.on('exit', (code) => {
      if (!kwsReady) finish(false, `退出 code=${code}`);
    });
    setTimeout(() => finish(kwsReady, '等待就绪超时'), KWS_READY_TIMEOUT_MS);
  });
}

async function orchestrateStartup(bridgeReady) {
  const startedAt = Date.now();
  const ttsTask = startTtsService().catch((err) => {
    console.error('[startup] TTS 任务异常:', err);
    return false;
  });
  const kwsTask = bridgeReady
    .then((port) => startKwsService(port))
    .catch((err) => {
      console.error('[startup] KWS 任务异常:', err);
      return false;
    });

  const [ttsOk, kwsOk] = await Promise.all([ttsTask, kwsTask]);
  ttsReady = !!ttsOk;
  kwsReady = kwsReady || !!kwsOk;
  servicesReady = true;

  if (!ttsReady) {
    forcedShow = true;
    startupFatal = true;
    startupError = `TTS 服务未就绪，语音功能不可用。请查看 ${TTS_LOG_FILE}`;
  } else {
    setSplashStatus('语音已就绪，正在唤醒赛莲…');
  }
  if (kwsAttempted && !kwsReady) {
    logMain('[startup] KWS 未就绪，语音唤醒暂不可用');
  }

  logMain(
    `[startup] 检查完成：TTS=${ttsReady ? '就绪' : '未就绪'}` +
      (kwsAttempted ? `，KWS=${kwsReady ? '就绪' : '未就绪'}` : '') +
      `，用时 ${((Date.now() - startedAt) / 1000).toFixed(1)}s`
  );
  maybeShowWindow();
}

// ---------------------------------------------------------------------------
// 窗口
// ---------------------------------------------------------------------------
function createWindow() {
  win = new BrowserWindow({
    width: CONFIG.width,
    height: CONFIG.height,
    transparent: true,          // 关键 1：整个窗口支持逐像素透明
    backgroundColor: '#00000000', // 关键 2：初始背景完全透明（否则首帧黑底）
    frame: false,               // 无边框
    hasShadow: false,           // 无阴影，否则透明窗口边缘会有黑边
    thickFrame: false,          // Windows：去掉 WS_THICKFRAME，避免透明窗口的 1px 边框
    resizable: false,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    skipTaskbar: true,          // 不占任务栏
    alwaysOnTop: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false, // 关键 3：失焦后动画也不能停
      // 聊天请求由 renderer 直接 fetch 第三方（OpenAI 兼容）接口，这些服务的
      // CORS 白名单不可控，且 Authorization 头会触发预检，所以直接放开同源策略。
      webSecurity: false,
      devTools: true,
    },
  });

  // 置顶到最高层级，压住全屏应用之上的普通窗口
  win.setAlwaysOnTop(true, 'screen-saver');
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  win.setMenu(null);
  // 把可视化缩放锁死在 1.0，即使收到 pinch 手势页面也不会放大
  win.webContents.setVisualZoomLevelLimits(1, 1);

  win.webContents.on('did-start-navigation', (_e, _url, isInPlace) => {
    if (!isInPlace) {
      chatVisible = false;
      pendingView = null;
    }
  });

  win.loadURL('pet://app/index.html');
  createSplashWindow();

  win.once('ready-to-show', () => {
    pageReady = true;
    placeBottomRight();
    maybeShowWindow();
  });

  // renderer 的 console 转发到终端（兼容 Electron 新旧事件签名）
  win.webContents.on('console-message', (...args) => {
    const details = args[0];
    const msg =
      details && typeof details === 'object' && typeof details.message === 'string'
        ? details.message
        : args[2];
    if (typeof msg === 'string') console.log('[renderer]', msg);
  });

  // 调试用：PET_SNAPSHOT=out.png 时截一张带 alpha 的页面图，确认渲染正常
  if (process.env.PET_SNAPSHOT) {
    win.webContents.once('did-finish-load', () => {
      setTimeout(async () => {
        try {
          const image = await win.webContents.capturePage();
          require('fs').writeFileSync(process.env.PET_SNAPSHOT, image.toPNG());
          console.log('[pet] snapshot ->', process.env.PET_SNAPSHOT);
        } catch (err) {
          console.error('[pet] snapshot failed:', err);
        }
        if (process.env.PET_SNAPSHOT_EXIT) setTimeout(() => app.quit(), 100);
      }, Number(process.env.PET_SNAPSHOT_DELAY || 4000));
    });
  }

  win.on('closed', () => {
    stopDrag();
    closeSplash();
    closeSettingsWindow();
    win = null;
  });
}

function placeBottomRight() {
  if (!win) return;
  const [w, h] = win.getSize();
  const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const area = display.workArea;
  const x = area.x + area.width - w - CONFIG.marginRight;
  const y = area.y + area.height - h - CONFIG.marginBottom;
  win.setPosition(Math.round(x), Math.round(y), false);
}

// ---------------------------------------------------------------------------
// 拖拽：主进程按 60fps 轮询真实光标位置，比在 renderer 里累加 mousemove 稳得多
//
// 坐标全程使用 Electron 的 DIP（逻辑像素）：
//   screen.getCursorScreenPoint()、win.getPosition()、win.getSize()、win.setBounds()
// 返回/接收的都是 DIP，绝对不要手动乘除 display.scaleFactor —— 那会在 125%/150%
// 缩放下把偏移量放大，导致窗口一边拖一边“跑偏/变大”。
// 多显示器也无需额外换算：Electron 的 screen 模块把所有显示器的坐标统一在同一套
// DIP 虚拟桌面里，直接使用全局 DIP 坐标即可定位到光标所在的那块屏幕。
// ---------------------------------------------------------------------------
function startDrag() {
  if (!win || win.isDestroyed()) return;
  stopDrag();

  // 拖拽起点（DIP）：记录光标、窗口位置，以及必须锁死的窗口宽高
  const startCursor = screen.getCursorScreenPoint();
  const [winX, winY] = win.getPosition();
  const [winW, winH] = win.getSize();

  // 用“光标相对窗口左上角”的偏移做锚点，而不是每帧拿变化后的窗口位置重算，
  // 避免 setBounds 被系统取整后产生累积漂移
  const offsetX = startCursor.x - winX;
  const offsetY = startCursor.y - winY;

  dragTimer = setInterval(() => {
    if (!win || win.isDestroyed()) return stopDrag();

    const p = screen.getCursorScreenPoint();

    // Math.round：DIP 可能是小数，取整后交给系统，避免亚像素渲染造成抖动
    const x = Math.round(p.x - offsetX);
    const y = Math.round(p.y - offsetY);

    // 关键：不能只用 setPosition —— Windows 在高 DPI 下会对坐标做物理像素取整，
    // 每帧重新推导尺寸时会悄悄把窗口加宽/加高，表现为画面被拉伸。
    // 这里显式带上开始时的 width/height，把尺寸彻底锁死，只允许位置变化。
    win.setBounds({ x, y, width: winW, height: winH }, false);
  }, 16);
}

function stopDrag() {
  if (dragTimer) {
    clearInterval(dragTimer);
    dragTimer = null;
  }
}

// ---------------------------------------------------------------------------
// IPC
// ---------------------------------------------------------------------------
// preload 在沙箱里拿不到 fs，这里同步把配置交给它
ipcMain.on('config:get', (e) => {
  e.returnValue = APP_CONFIG;
});

// 长期记忆读写（renderer 沙箱里没有 fs，只能走主进程）
ipcMain.handle('memory:read', () => readMemory());
ipcMain.handle('memory:write', (_e, data) => writeMemory(data));

// 快速设置窗口 IPC：读取 / 保存并热生效 / 测试 API 连通 / 打开配置目录
ipcMain.handle('settings:load', () => {
  let raw = APP_CONFIG;
  try {
    raw = JSON.parse(fs.readFileSync(CONFIG_FILE_PATH, 'utf8')) || APP_CONFIG;
  } catch {
    /* 使用内存配置兜底 */
  }
  return {
    config: raw,
    configPath: CONFIG_FILE_PATH,
    isFirstRun: settingsIsFirstRun,
  };
});

ipcMain.handle('settings:save', (_e, patch) => {
  try {
    const raw = JSON.parse(fs.readFileSync(CONFIG_FILE_PATH, 'utf8')) || {};
    const prevKwsEnabled = !!(raw.kws && raw.kws.enabled !== false);
    const nextPatch = patch && typeof patch === 'object' ? patch : {};

    for (const sec of ['api', 'roleplay', 'kws']) {
      if (nextPatch[sec] && typeof nextPatch[sec] === 'object') {
        if (!raw[sec] || typeof raw[sec] !== 'object') raw[sec] = {};
        Object.assign(raw[sec], nextPatch[sec]);
        if (!APP_CONFIG[sec] || typeof APP_CONFIG[sec] !== 'object') APP_CONFIG[sec] = {};
        Object.assign(APP_CONFIG[sec], nextPatch[sec]);
      }
    }

    writeConfigFile(raw);

    const nextKwsEnabled = !!(APP_CONFIG.kws && APP_CONFIG.kws.enabled !== false);
    if (nextKwsEnabled !== prevKwsEnabled) {
      setKwsEnabled(nextKwsEnabled);
    }

    if (win && !win.isDestroyed()) {
      win.webContents.send('config:updated', {
        changed: 'settings',
        model: APP_CONFIG.model,
        api: APP_CONFIG.api,
        roleplay: APP_CONFIG.roleplay,
        kws: APP_CONFIG.kws,
        ui: APP_CONFIG.ui,
        emotion: APP_CONFIG.emotion,
        tts: APP_CONFIG.tts,
        voiceprint: APP_CONFIG.voiceprint,
      });
    }
    logMain('[settings] 已保存快速设置并热同步到前端');
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) };
  }
});

ipcMain.handle('settings:test-api', async (_e, apiCfg) => {
  const endpoint = resolveChatEndpoint(apiCfg && apiCfg.baseUrl);
  if (!endpoint) return { ok: false, error: 'Base URL 为空' };
  const apiKey = String((apiCfg && apiCfg.apiKey) || '').trim();
  const model = String((apiCfg && apiCfg.model) || '').trim();
  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  const body = {
    messages: [{ role: 'user', content: 'Hi' }],
    max_tokens: 4,
    stream: false,
  };
  if (model) body.model = model;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  const t0 = Date.now();
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const latencyMs = Date.now() - t0;
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      let detail = txt.slice(0, 140);
      try {
        const j = JSON.parse(txt);
        detail = (j && ((j.error && j.error.message) || j.message)) || detail;
      } catch {
        /* 保持纯文本 */
      }
      return { ok: false, error: `HTTP ${res.status}${detail ? `：${detail}` : ''}` };
    }
    const data = await res.json().catch(() => ({}));
    return { ok: true, latencyMs, model: (data && data.model) || model };
  } catch (err) {
    const msg = err && err.name === 'AbortError' ? '请求超时（12s）' : (err && err.message) || String(err);
    return { ok: false, error: msg };
  } finally {
    clearTimeout(timer);
  }
});

ipcMain.handle('settings:open-config-file', () => {
  try {
    if (fs.existsSync(CONFIG_FILE_PATH)) shell.showItemInFolder(CONFIG_FILE_PATH);
    else shell.openPath(path.dirname(CONFIG_FILE_PATH));
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) };
  }
});

ipcMain.on('settings:close', () => {
  closeSettingsWindow();
});

ipcMain.on('pet:drag-start', startDrag);
ipcMain.on('pet:drag-end', stopDrag);

function getWindowWorkArea() {
  if (win && !win.isDestroyed()) {
    try {
      return screen.getDisplayMatching(win.getBounds()).workArea;
    } catch {
      /* fallback below */
    }
  }
  return screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
}

function clampToWorkArea(x, y, width, height, area) {
  const minX = area.x;
  const minY = area.y;
  const maxX = Math.max(minX, area.x + area.width - width);
  const maxY = Math.max(minY, area.y + area.height - height);
  return {
    x: Math.max(minX, Math.min(Math.round(x), maxX)),
    y: Math.max(minY, Math.min(Math.round(y), maxY)),
  };
}

ipcMain.on('pet:resize', (_e, { width, height }) => {
  if (!win) return;
  const area = getWindowWorkArea();
  const maxH = Math.round(area.height * 0.9);
  const w = Math.max(160, Math.min(Math.round(width), Math.round(area.width * 0.9)));
  const h = Math.max(160, Math.min(Math.round(height), maxH));

  // 记住角色真实需要的尺寸，关闭聊天后按它还原
  lastPetSize = { width: w, height: h };

  // 聊天面板打开时画布被 renderer 冻结在原始尺寸，这里不再跟随变化，
  // 免得关掉面板后窗口尺寸和画布对不上；但会保留新的 lastPetSize
  if (chatVisible) return;
  resizeKeepingBottomRight(w, h);
});

/** 改变窗口尺寸，但保持右下角不跑（桌宠底部贴着屏幕） */
function resizeKeepingBottomRight(width, height) {
  if (!win) return;
  const w = Math.round(width);
  const h = Math.round(height);
  const [oldW, oldH] = win.getSize();
  const [x, y] = win.getPosition();
  if (oldW === w && oldH === h) return;
  const area = getWindowWorkArea();
  const pos = clampToWorkArea(x + (oldW - w), y + (oldH - h), w, h, area);
  win.setBounds({ x: pos.x, y: pos.y, width: w, height: h });
}

/**
 * 窗口尺寸变化期间整窗临时透明。
 * Windows 在 SetWindowPos 之后会先把「上一帧」按新尺寸拉伸/错位呈现一次，然后
 * Chromium 才用新 viewport 重绘 —— 这就是打开 / 关闭聊天时角色跳动、闪一下的
 * 真正来源。这里在 setBounds 前把不透明度设为 0，等 renderer 在新尺寸下真的
 * 画出一帧（pet:window-settled）后再恢复，中间帧就永远不会被看到。
 */
let windowChangeTimer = null;

function beginWindowChange() {
  if (!win) return;
  if (windowChangeTimer) clearTimeout(windowChangeTimer);
  try {
    win.setOpacity(0);
  } catch {
    /* 个别平台不支持时忽略 */
  }
  // 兜底：renderer 异常或 IPC 丢失时，600ms 后无论如何都恢复可见
  windowChangeTimer = setTimeout(endWindowChange, 600);
}

function endWindowChange() {
  if (windowChangeTimer) {
    clearTimeout(windowChangeTimer);
    windowChangeTimer = null;
  }
  if (!win) return;
  // 重新声明透明背景，避免 resize 期间 Chromium 用默认底色清屏
  try {
    win.setBackgroundColor('#00000000');
  } catch {
    /* ignore */
  }
  try {
    win.setOpacity(1);
  } catch {
    /* ignore */
  }
}

ipcMain.on('pet:window-settled', endWindowChange);

/**
 * 聊天面板开 / 关。
 * renderer 会把 canvas 冻结成固定像素尺寸并水平居中、贴住窗口底部；这里只向上
 * /向两侧加窗口，canvas 尺寸和角色在屏幕上的位置都不变。
 * 返回 { granted, resized }：resized 表示窗口尺寸是否真的变了，renderer 只有
 * 在 resized 时才需要等 resize 事件。
 */
ipcMain.handle('pet:chat-visible', (_e, msg) => {
  chatVisible = !!(msg && msg.visible);
  if (!win) return { granted: 0, resized: false };

  const area = getWindowWorkArea();
  const maxW = Math.round(area.width * 0.96);
  const maxH = Math.round(area.height * 0.96);
  const baseW = Math.min(lastPetSize.width, maxW);
  const baseH = Math.min(lastPetSize.height, maxH);
  const [oldW, oldH] = win.getSize();
  const [x, y] = win.getPosition();

  if (!chatVisible) {
    // 还原成角色原始尺寸：水平中心对齐、底边不动，并钳制在工作区内
    const resized = oldW !== baseW || oldH !== baseH;
    if (resized) beginWindowChange();
    const pos = clampToWorkArea(x + (oldW - baseW) / 2, y + (oldH - baseH), baseW, baseH, area);
    win.setBounds({
      x: pos.x,
      y: pos.y,
      width: baseW,
      height: baseH,
    });
    // 聊天期间用户切了视角的话，等面板收起后再真正应用尺寸
    if (pendingView) {
      const mode = pendingView;
      pendingView = null;
      sendCommand({ type: 'view', mode });
    }
    return { granted: 0, resized };
  }

  const panelW = Math.max(260, Math.min(Math.round(Number(msg.width) || 420), maxW - 16));
  const panelH = Math.max(120, Math.min(Math.round(Number(msg.height) || 320), 560));
  const width = Math.min(Math.max(baseW, panelW + 16), maxW);
  const totalH = Math.min(baseH + panelH + CHAT_GAP, maxH);
  const granted = Math.max(0, totalH - baseH);
  const resized = oldW !== width || oldH !== totalH;

  if (resized) beginWindowChange();
  const pos = clampToWorkArea(x + (oldW - width) / 2, y + (oldH - totalH), width, totalH, area);
  win.setBounds({
    x: pos.x,
    y: pos.y,
    width,
    height: totalH,
  });
  return { granted, resized };
});

function toggleChat() {
  if (!win) return;
  win.webContents.send('pet:chat-toggle', { manual: true });
}

/**
 * 切换视角。聊天面板开着时先收起面板（renderer 会解冻画布并还原窗口），
 * 收起完成后再真正应用新视角，避免冻结的画布和窗口尺寸对不上。
 */
function applyView(mode) {
  viewMode = mode;
  if (!win) return;
  if (chatVisible) {
    pendingView = mode;
    win.webContents.send('pet:chat-toggle', { manual: false });
    return;
  }
  sendCommand({ type: 'view', mode });
}

ipcMain.on('pet:ready', (_e, info) => {
  petState.ready = true;
  petState.animations = info.animations || [];
  petState.base = info.base || null;
  petState.current = info.base || null;
  petState.error = info.error || null;
  petReady = true;
  console.log('[pet] ready. animations:', petState.animations.join(', '));
  maybeShowWindow();
});

ipcMain.on('pet:state', (_e, s) => {
  Object.assign(petState, s);
});

ipcMain.on('pet:quit', () => app.quit());

ipcMain.on('pet:context-menu', () => {
  if (!win) return;
  Menu.buildFromTemplate(buildMenu(true)).popup({ window: win });
});

ipcMain.on('pet:action-result', (_e, r) => {
  if (r && r.ok === false) console.warn('[pet] action failed:', r.error);
});

function sendAction(name, opts = {}) {
  if (!win) return { ok: false, error: 'window not ready' };
  win.webContents.send('pet:action', { name, ...opts });
  return { ok: true };
}

function sendBase(name) {
  if (!win) return { ok: false, error: 'window not ready' };
  win.webContents.send('pet:command', { type: 'base', name });
  return { ok: true };
}

function sendCommand(cmd) {
  if (!win) return { ok: false, error: 'window not ready' };
  win.webContents.send('pet:command', cmd);
  return { ok: true };
}

const TTS_PROVIDER_LABELS = [
  { id: 'genie_onnx', label: '本地 ONNX（Genie）' },
  { id: 'gpt_sovits', label: '本地原生（GPT-SoVITS）' },
  { id: 'edge_tts', label: '在线轻量（Edge-TTS）' },
  { id: 'openai_tts', label: 'OpenAI 兼容 TTS' },
];

let availableVoices = [];

function activeVoiceId() {
  return String((APP_CONFIG.tts && APP_CONFIG.tts.voice) || 'siren').trim() || 'siren';
}

function ttsProvider() {
  const v = String((APP_CONFIG.tts && APP_CONFIG.tts.provider) || 'genie_onnx').trim().toLowerCase();
  return TTS_PROVIDER_LABELS.some((p) => p.id === v) ? v : 'genie_onnx';
}

function scanLocalVoices() {
  const dirs = [path.join(DATA_ROOT, 'voices'), path.join(RESOURCE_ROOT, 'voices')];
  const map = new Map();
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue;
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (!ent.isDirectory() || ent.name.startsWith('_') || ent.name.startsWith('.')) continue;
      if (map.has(ent.name)) continue;
      const folder = path.join(dir, ent.name);
      const metaPath = path.join(folder, 'voice.json');
      let meta = {};
      if (fs.existsSync(metaPath)) {
        try {
          meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) || {};
        } catch {
          continue;
        }
      }
      const hasOnnx = fs.existsSync(path.join(folder, meta.onnx_dir || 'onnx', 't2s_encoder_fp32.onnx'));
      const hasNative = fs.existsSync(path.join(folder, 'native'));
      if (!fs.existsSync(metaPath) && !hasOnnx && !hasNative) continue;
      map.set(ent.name, {
        id: String(meta.id || ent.name),
        name: String(meta.name || ent.name),
        has_onnx: hasOnnx,
        has_native: hasNative,
      });
    }
  }
  return Array.from(map.values());
}

async function refreshVoices() {
  const endpoint = ttsEndpoint();
  try {
    const res = await httpGetJson(endpoint.voices, 2000);
    if (res && Array.isArray(res.voices)) {
      availableVoices = res.voices;
      return availableVoices;
    }
  } catch {
    /* 语音网关未就绪时回退本地扫描 */
  }
  availableVoices = scanLocalVoices();
  return availableVoices;
}

/** 不重启热切换外置音色包，同时热更新前端的参考音频配置。 */
async function switchVoice(voiceId) {
  const endpoint = ttsEndpoint();
  logMain(`[tts] 请求热切换音色 -> ${voiceId}`);
  try {
    const res = await httpPostJson(endpoint.switchVoice, { voice: voiceId }, 30000);
    const pack = res && res.pack;
    const ttsPatch = { voice: voiceId };
    if (pack && pack.ref_audio && typeof pack.ref_audio === 'object') {
      const defKey = pack.default_emotion || 'neutral';
      const defRef =
        pack.ref_audio[defKey] ||
        pack.ref_audio.neutral ||
        Object.values(pack.ref_audio)[0] ||
        null;
      if (defRef && defRef.path) {
        ttsPatch.ref_audio_path = defRef.path;
        if (defRef.prompt_text) ttsPatch.prompt_text = defRef.prompt_text;
      }
      updateConfigSection('emotion', {
        default: defKey,
        ref_audio: pack.ref_audio,
      });
    }
    updateConfigSection('tts', ttsPatch);
    await refreshVoices();
    logMain(`[tts] 音色已热切换 -> ${voiceId}`);
  } catch (err) {
    logMain(`[tts] 热切换音色失败 (${voiceId}): ${err.message}`);
  }
}

/** 不重启热切换 TTS 引擎（genie_onnx / gpt_sovits / edge_tts / openai_tts）。 */
async function switchTtsProvider(providerName) {
  updateConfigSection('tts', { provider: providerName });
  const endpoint = ttsEndpoint();
  logMain(`[tts] 请求热切换语音引擎 -> ${providerName}`);
  try {
    await httpPostJson(endpoint.switchProvider, { provider: providerName }, 30000);
    await refreshVoices();
    logMain(`[tts] 语音引擎已热切换 -> ${providerName}`);
  } catch (err) {
    logMain(`[tts] 热切换失败，改用重启语音服务: ${err.message}`);
    restartTtsService();
  }
}

function ttsDevice() {
  const v = String((APP_CONFIG.tts && APP_CONFIG.tts.device) || 'auto').toLowerCase();
  return v === 'cpu' || v === 'gpu' ? v : 'auto';
}

function setTtsDevice(device) {
  updateConfigSection('tts', { device });
  restartTtsService();
}

let ttsRestarting = false;
let ttsRestartPending = false;

/** 按最新配置重启语音服务（切换 CPU/GPU 后调用）。防并发重入，失败只记日志，不弹窗打断用户。 */
async function restartTtsService() {
  if (ttsRestarting) {
    ttsRestartPending = true;
    return;
  }
  ttsRestarting = true;
  try {
    do {
      ttsRestartPending = false;
      const endpoint = ttsEndpoint();
      logMain(`[tts] 重启语音服务，device=${ttsDevice()}`);
      killChild('tts', ttsProcess);
      ttsProcess = null;
      ttsReady = false;
      // 等旧进程释放端口，再重新拉起
      for (let i = 0; i < 20; i++) {
        if (!(await checkTtsHealth(endpoint.health))) break;
        await sleep(250);
      }
      const ok = await startTtsService().catch((err) => {
        console.error('[tts] 重启失败:', err);
        return false;
      });
      logMain(ok ? '[tts] 语音服务已按新设备重启' : '[tts] 语音服务重启失败，请查看 tts_log.txt');
    } while (ttsRestartPending);
  } finally {
    ttsRestarting = false;
  }
}

/** 切换角色皮肤并持久化到 config.json；下次启动沿用上次选择。 */
function switchSkin(skinId) {
  const skins = scanWardrobeSkins();
  const target = skins.find((s) => s.id === skinId);
  if (!target) {
    logMain(`[skin] 未找到皮肤: ${skinId}`);
    return;
  }

  // 先校验配置文件可读，再写回；保留已有 API Key 与其他配置
  try {
    const raw = JSON.parse(fs.readFileSync(CONFIG_FILE_PATH, 'utf8')) || {};
    if (!raw.model || typeof raw.model !== 'object') raw.model = {};
    raw.model.skin = target.id;
    raw.model.skel = target.skel;
    raw.model.atlas = target.atlas;
    if (target.icon) raw.model.avatar = target.icon;
    writeConfigFile(raw);
  } catch (err) {
    logMain(`[skin] 保存皮肤配置失败: ${err.message}`);
    return;
  }

  APP_CONFIG.model.skin = target.id;
  APP_CONFIG.model.skel = target.skel;
  APP_CONFIG.model.atlas = target.atlas;
  if (target.icon) APP_CONFIG.model.avatar = target.icon;

  logMain(`[skin] 已切换皮肤 -> ${target.name} (${target.id})`);
  if (win && !win.isDestroyed()) {
    win.webContents.send('pet:command', {
      type: 'skin',
      model: { skel: target.skel, atlas: target.atlas },
    });
    win.webContents.send('config:updated', {
      changed: 'model',
      model: APP_CONFIG.model,
      voiceprint: APP_CONFIG.voiceprint,
      emotion: APP_CONFIG.emotion,
      tts: APP_CONFIG.tts,
      ui: APP_CONFIG.ui,
    });
  }
}

function buildMenu(fromRightClick) {
  const items = [];

  if (fromRightClick) {
    items.push({
      // 勾选状态就是聊天框当前是否可见，点击直接切换
      label: '显示/隐藏聊天框',
      type: 'checkbox',
      checked: chatVisible,
      click: () => toggleChat(),
    });
    items.push({
      label: '快速设置…',
      click: () => openSettingsWindow(false),
    });
    items.push({ type: 'separator' });

    const extras = petState.animations.filter((a) => a !== petState.base).slice(0, 20);
    if (extras.length) {
      items.push({
        label: '播放动作',
        submenu: extras.map((name) => ({
          label: name,
          click: () => sendAction(name),
        })),
      });
      items.push({ type: 'separator' });
    }
    items.push({
      label: '回到待机',
      click: () => {
        sendCommand({ type: 'stop' });
        if (petState.base) sendBase(petState.base);
      },
    });
    items.push({
      label: '视角切换',
      submenu: [
        { label: '全身', type: 'radio', checked: viewMode === 'full', click: () => applyView('full') },
        { label: '半身', type: 'radio', checked: viewMode === 'head', click: () => applyView('head') },
      ],
    });
    const wardrobeSkins = scanWardrobeSkins();
    const currentSkin = activeSkinId();
    items.push({
      label: '赛莲的衣柜',
      submenu: wardrobeSkins.length
        ? wardrobeSkins.map((skin) => ({
            label: `${skin.name} (${skin.id})${skin.id === DEFAULT_MODEL_SKIN ? ' · 默认' : ''}`,
            type: 'radio',
            checked: skin.id === currentSkin,
            click: () => switchSkin(skin.id),
          }))
        : [{ label: '（未发现皮肤包，请放入 assets/model/wardrobe/）', enabled: false }],
    });
    const voices = availableVoices.length ? availableVoices : scanLocalVoices();
    const currentVoice = activeVoiceId();
    const voiceSubmenu = voices.length
      ? voices.map((v) => {
          const tags = [v.has_onnx ? 'ONNX' : '', v.has_native ? '原生' : ''].filter(Boolean).join('/');
          const suffix = tags ? ` [${tags}]` : '';
          return {
            label: `${v.name} (${v.id})${suffix}`,
            type: 'radio',
            checked: v.id === currentVoice,
            click: () => switchVoice(v.id),
          };
        })
      : [{ label: '（未发现音色包，放到 voices/ 目录后点击刷新）', enabled: false }];
    voiceSubmenu.push({ type: 'separator' });
    voiceSubmenu.push({
      label: '刷新音色列表',
      click: () => refreshVoices(),
    });
    items.push({
      label: '切换音色',
      submenu: voiceSubmenu,
    });
    items.push({
      label: '功能开关',
      submenu: [
        {
          label: '语音引擎（热切换）',
          submenu: TTS_PROVIDER_LABELS.map((p) => ({
            label: p.label,
            type: 'radio',
            checked: ttsProvider() === p.id,
            click: () => switchTtsProvider(p.id),
          })),
        },
        {
          label: '离线语音唤醒（KWS）',
          type: 'checkbox',
          checked: !!(APP_CONFIG.kws && APP_CONFIG.kws.enabled !== false),
          click: (item) => setKwsEnabled(item.checked),
        },
        {
          label: '声纹验证模式',
          submenu: [
            {
              label: '只在唤醒阶段',
              type: 'radio',
              checked: voiceprintMode() === 'wake',
              click: () => setVoiceprintMode('wake'),
            },
            {
              label: '每句都校验',
              type: 'radio',
              checked: voiceprintMode() === 'all',
              click: () => setVoiceprintMode('all'),
            },
            {
              label: '完全关闭（全部放行）',
              type: 'radio',
              checked: voiceprintMode() === 'off',
              click: () => setVoiceprintMode('off'),
            },
          ],
        },
        {
          label: '声纹不匹配时回复',
          type: 'checkbox',
          checked: !!(APP_CONFIG.voiceprint && APP_CONFIG.voiceprint.reply_on_mismatch),
          click: (item) =>
            updateConfigSection('voiceprint', { reply_on_mismatch: !!item.checked }),
        },
        {
          label: '情绪音色切换',
          type: 'checkbox',
          checked: !!(APP_CONFIG.emotion && APP_CONFIG.emotion.enabled),
          click: (item) => setFeatureEnabled('emotion', item.checked),
        },
        {
          label: '显示情绪徽标',
          type: 'checkbox',
          checked: !!(APP_CONFIG.ui && APP_CONFIG.ui.showEmotionBadge),
          click: (item) => updateConfigSection('ui', { showEmotionBadge: !!item.checked }),
        },
        {
          label: '语音设备（重启语音服务）',
          submenu: [
            { label: '自动', type: 'radio', checked: ttsDevice() === 'auto', click: () => setTtsDevice('auto') },
            { label: 'CPU', type: 'radio', checked: ttsDevice() === 'cpu', click: () => setTtsDevice('cpu') },
            { label: 'GPU', type: 'radio', checked: ttsDevice() === 'gpu', click: () => setTtsDevice('gpu') },
          ],
        },
      ],
    });
    items.push({ type: 'separator' });
    items.push({
      label: '重新载入模型',
      click: () => {
        chatVisible = false;
        pendingView = null;
        if (win) win.webContents.reload();
      },
    });
    items.push({ type: 'separator' });
    items.push({ label: '退出', click: () => app.quit() });
  }
  return items;
}

// ---------------------------------------------------------------------------
// HTTP 桥（给 Python / 大模型进程用）
//   GET  /ping               健康检查
//   GET  /animations         可用动画列表
//   GET  /state              当前状态
//   POST /action {"name":...} 播放动作（叠加在待机之上）
//   POST /chat/send {"text":...} 把文字送进聊天面板并直接发送
//   POST /base   {"name":...} 切换底层循环动画
//   POST /quit               退出
// ---------------------------------------------------------------------------
function json(res, code, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 64 * 1024) {
        req.destroy();
        return resolve(null);
      }
      data += chunk;
    });
    req.on('end', () => {
      if (!data) return resolve({});
      try {
        resolve(JSON.parse(data));
      } catch {
        resolve(null);
      }
    });
    req.on('error', () => resolve(null));
  });
}

function startBridge(port, attempt = 0) {
  return new Promise((resolve) => {
    const server = http.createServer(async (req, res) => {
    // 拒绝浏览器发来的跨站请求，避免任意网页都能操控桌宠
    if (req.headers.origin) return json(res, 403, { ok: false, error: 'origin not allowed' });
    if (!req.url) return json(res, 400, { ok: false, error: 'bad request' });

    const url = new URL(req.url, 'http://127.0.0.1');
    const route = `${req.method} ${url.pathname}`;

    try {
      switch (route) {
        case 'GET /ping':
          return json(res, 200, { ok: true, app: 'nikke-pet', port: bridgePort });
        case 'GET /animations':
          return json(res, 200, { ok: true, base: petState.base, animations: petState.animations });
        case 'GET /state':
          return json(res, 200, { ok: true, ...petState });
        case 'POST /action': {
          const body = await readBody(req);
          if (!body || typeof body.name !== 'string') {
            return json(res, 400, { ok: false, error: 'expected {"name":"<animation>"}' });
          }
          return json(res, 200, sendAction(body.name, body));
        }
        case 'POST /chat/send': {
          const body = await readBody(req);
          const text = body && typeof body.text === 'string' ? body.text.trim() : '';
          if (!text) {
            return json(res, 400, { ok: false, error: 'expected {"text":"<message>"}' });
          }
          if (!win || win.isDestroyed()) {
            return json(res, 503, { ok: false, error: 'window not ready' });
          }
          win.webContents.send('pet:chat-send', {
            text,
            bypassLLM: !!(body && body.bypassLLM),
            exit: !!(body && body.exit),
            event: body && typeof body.event === 'string' ? body.event : '',
            // 声纹不匹配等特殊播报可以指定情绪音色（如 angry）
            emotion: body && typeof body.emotion === 'string' ? body.emotion : '',
          });
          return json(res, 200, { ok: true });
        }
        case 'POST /base': {
          const body = await readBody(req);
          if (!body || typeof body.name !== 'string') {
            return json(res, 400, { ok: false, error: 'expected {"name":"<animation>"}' });
          }
          return json(res, 200, sendBase(body.name));
        }
        case 'POST /quit':
          json(res, 200, { ok: true });
          setTimeout(() => app.quit(), 50);
          return;
        default:
          return json(res, 404, { ok: false, error: 'unknown route' });
      }
    } catch (err) {
      return json(res, 500, { ok: false, error: String(err) });
    }
  });

    server.on('error', (err) => {
      if (err.code === 'EADDRINUSE' && attempt < 10) {
        server.close();
        const next = port + 1;
        console.warn(`[bridge] port ${port} busy, trying ${next}`);
        resolve(startBridge(next, attempt + 1));
        return;
      }
      console.error('[bridge] failed:', err.message);
      resolve(0);
    });

    server.listen(port, '127.0.0.1', () => {
      bridgePort = port;
      bridge = server;
      console.log(`[bridge] listening on http://127.0.0.1:${port}`);
      resolve(port);
    });
  });
}

// ---------------------------------------------------------------------------
// 生命周期
// ---------------------------------------------------------------------------
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win) {
      forcedShow = true;
      maybeShowWindow();
      win.show();
      win.setAlwaysOnTop(true, 'screen-saver');
    }
  });

  app.whenReady().then(() => {
    resetLog(MAIN_LOG_FILE, 'MAIN');
    resetLog(TTS_LOG_FILE, 'TTS');
    resetLog(KWS_LOG_FILE, 'KWS');
    logStartupEnvironment();

    protocol.handle('pet', (request) => {
      const url = new URL(request.url);
      let rel = decodeURIComponent(url.pathname);
      if (!rel || rel === '/') rel = '/index.html';
      const filePath = resolveAppFilePath(rel);
      if (!filePath) return new Response('not found', { status: 404 });
      return net.fetch(pathToFileURL(filePath).toString());
    });

    createWindow();

    // 从应用启动开始计时：20 秒只更新 Splash 文案；
    // 135 秒仍未就绪才强制显示主窗口，避免用户一直看不到界面。
    softShowTimer = setTimeout(triggerStartupSlow, STARTUP_TIMEOUT_MS);
    hardShowTimer = setTimeout(triggerHardStartupTimeout, HARD_STARTUP_TIMEOUT_MS);

    const bridgeReady = startBridge(CONFIG.bridgePort);
    orchestrateStartup(bridgeReady).catch((err) => {
      logMain(`[startup] 启动流程异常: ${err.stack || err.message}`);
      servicesReady = true;
      forcedShow = true;
      startupFatal = true;
      startupError = `启动流程异常，请查看 ${MAIN_LOG_FILE}`;
      maybeShowWindow();
    });

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });
}

app.on('window-all-closed', () => {
  stopDrag();
  closeSplash();
  if (bridge) bridge.close();
  killChild('tts', ttsProcess);
  killChild('kws', kwsProcess);
  app.quit();
});

app.on('before-quit', () => {
  stopDrag();
  closeSplash();
  if (bridge) bridge.close();
  killChild('tts', ttsProcess);
  killChild('kws', kwsProcess);
});
