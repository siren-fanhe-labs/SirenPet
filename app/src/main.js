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
const APP_ICON = path.join(RESOURCE_ROOT, 'assets', 'model', '_ico.ico');
const APP_ID = 'com.siren.pet';
if (process.platform === 'win32') app.setAppUserModelId(APP_ID);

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
    const fallback = path.join(app.getPath('userData'), 'SirenPetData');
    console.error('[config] 程序目录不可写，改用用户数据目录:', fallback, err.message);
    fs.mkdirSync(path.join(fallback, 'config'), { recursive: true });
    return fallback;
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

function loadConfigFile() {
  const fallback = {
    model: { pic: '', skel: 'c513_02_00.skel', atlas: 'c513_02_00.atlas' },
    api: { baseUrl: '', apiKey: '', model: '' },
    roleplay: { name: '赛莲', systemPrompt: '' },
    ui: { defaultView: 'full', faceClick: true, collarClick: true, clickBubble: true, clickVoice: true, showClickZones: false, autoShowChat: true, autoHideChat: false, respectManualHide: true, replyBubble: true, bubbleFont: 'cute', fpsLimit: 60 },
    petting: { enabled: true, hearts: true, bubble: true, voice: true, sensitivity: 'normal' },
    qInteraction: {
      spinOnEnter: true,
      roaming: { enabled: false, walk: true, allowRun: true, autoTurn: true, pauseOnHover: true, area: 'screen', activity: 'normal' },
      randomAction: { enabled: true, march: true, talk: true, look: true, spin: true, combat: false },
      dizziness: { enabled: true, shake: true, rotate: true, faint: true, icon: true, bubble: true, voice: true, sensitivity: 'normal' },
    },
    voiceprint: { enabled: false, threshold: 0.75, model_path: '', my_voice_path: '' },
    emotion: { enabled: false, default: 'happy', ref_audio: {} },
    presetTones: {},
    tts: {},
    audio: { outputDeviceId: '', outputDeviceLabel: '', inputDeviceName: '' },
    // 本地语音助手（KWS 唤醒持续监听 / PTT 按住热键纯 ASR / off 关闭）。
    kws: {
      enabled: true,
      input_mode: 'kws',
      ptt_hotkey: { vk: 0xA3, code: 'ControlRight', label: '右 Ctrl' },
    },
  };
  try {
    const raw = fs.readFileSync(CONFIG_FILE_PATH, 'utf8');
    const cfg = JSON.parse(raw) || {};
    return {
      model: { ...fallback.model, ...(cfg.model || {}) },
      api: { ...fallback.api, ...(cfg.api || {}) },
      roleplay: { ...fallback.roleplay, ...(cfg.roleplay || {}) },
      ui: { ...fallback.ui, ...(cfg.ui || {}) },
      presetTones: { ...cfg.presetTones },
      petting: { ...fallback.petting, ...cfg.petting },
      qInteraction: {
        spinOnEnter: fallback.qInteraction.spinOnEnter,
        ...cfg.qInteraction,
        roaming: { ...fallback.qInteraction.roaming, ...cfg.qInteraction?.roaming },
        randomAction: { ...fallback.qInteraction.randomAction, ...cfg.qInteraction?.randomAction },
        dizziness: { ...fallback.qInteraction.dizziness, ...cfg.qInteraction?.dizziness },
      },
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
      audio: { ...fallback.audio, ...(cfg.audio || {}) },
      kws: { ...fallback.kws, ...(cfg.kws || {}) },
    };
  } catch (err) {
    console.error('[config] 读取 config.json 失败，使用默认配置:', err.message);
    return fallback;
  }
}

const APP_CONFIG = loadConfigFile();
const DIALOGUES_PATH = path.join(DATA_ROOT, 'config', 'dialogues.json');
const { readDialogues, saveDialogues } = require('./dialogues.cjs');
try {
  APP_CONFIG.dialogues = readDialogues(DIALOGUES_PATH);
} catch (err) {
  console.warn('[台词] 无法读取，暂用内置台词', err.message);
  APP_CONFIG.dialogues = {};
}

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
        petting: APP_CONFIG.petting,
        qInteraction: APP_CONFIG.qInteraction,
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

const DEFAULT_PTT_HOTKEY = { vk: 0xA3, code: 'ControlRight', label: '右 Ctrl' };

function voiceInputMode() {
  const kws = (APP_CONFIG && APP_CONFIG.kws) || {};
  const m = String(kws.input_mode || '').trim().toLowerCase();
  if (m === 'kws' || m === 'vad' || m === 'ptt' || m === 'off') return m;
  return kws.enabled === false ? 'off' : 'kws';
}

function pttHotkey() {
  const raw = APP_CONFIG && APP_CONFIG.kws && APP_CONFIG.kws.ptt_hotkey;
  if (raw && typeof raw === 'object' && Number(raw.vk) > 0) {
    return {
      vk: Number(raw.vk),
      code: String(raw.code || 'ControlRight'),
      label: String(raw.label || '右 Ctrl'),
    };
  }
  return { ...DEFAULT_PTT_HOTKEY };
}

function setVoiceInputMode(mode, forceRestart = false) {
  const next = mode === 'vad' || mode === 'ptt' || mode === 'off' ? mode : 'kws';
  const prev = voiceInputMode();
  updateConfigSection('kws', { enabled: next !== 'off', input_mode: next });
  if (settingsWindow && !settingsWindow.isDestroyed()) {
    settingsWindow.webContents.send('settings:voice-input-mode', next);
  }
  if (next === 'off') {
    if (kwsProcess) {
      killChild('kws', kwsProcess);
      kwsProcess = null;
    }
    kwsReady = false;
    logMain('[kws] 用户已关闭语音输入');
    return;
  }
  if (!forceRestart && kwsProcess && prev === next) return;
  if (kwsProcess) {
    killChild('kws', kwsProcess);
    kwsProcess = null;
  }
  kwsReady = false;
  logMain(`[kws] 切换语音输入模式 -> ${next}，正在启动语音助手…`);
  startKwsService(bridgePort).catch((err) => {
    logMain(`[kws] 启动语音助手失败: ${err.message}`);
  });
}

/** 兼容旧调用：只改 enabled */
function setKwsEnabled(enabled) {
  setVoiceInputMode(enabled ? 'kws' : 'off');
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

/** 聊天面板状态 + 角色真实需要的窗口尺寸（开关聊天时按它增减窗口） */
let chatVisible = false;
let petBase = { view: 'full', width: CONFIG.width, height: CONFIG.height };
/** 聊天期间请求的视角切换，等面板收起后再应用 */
let pendingView = null;
/** 面板与画布之间的间隙（像素） */
const CHAT_GAP = 12;

/** renderer 上报的快照，供 /state 查询 */
const petState = {
  view: 'full',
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
let hudWindow = null;
let latestHudState = null;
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
    icon: APP_ICON,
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

function closeHudWindow() {
  if (hudWindow && !hudWindow.isDestroyed()) {
    try {
      hudWindow.close();
    } catch {
      /* 忽略 */
    }
  }
  hudWindow = null;
}

function toggleHudWindow() {
  if (hudWindow && !hudWindow.isDestroyed()) {
    closeHudWindow();
    return;
  }

  const hudW = 320;
  const hudH = 560;
  const area = getWindowWorkArea();
  let x = area.x + Math.max(8, Math.round((area.width - hudW) / 2));
  let y = area.y + Math.max(8, Math.round((area.height - hudH) / 2));

  if (win && !win.isDestroyed()) {
    const [wx, wy] = win.getPosition();
    const [ww, wh] = win.getSize();
    if (wx - hudW - 12 >= area.x + 8) {
      x = wx - hudW - 12;
    } else if (wx + ww + 12 + hudW <= area.x + area.width - 8) {
      x = wx + ww + 12;
    } else {
      x = Math.max(area.x + 8, Math.min(wx - hudW - 12, area.x + area.width - hudW - 8));
    }
    const desiredY = wy + wh - hudH;
    y = Math.max(area.y + 8, Math.min(desiredY, area.y + area.height - hudH - 8));
  }

  hudWindow = new BrowserWindow({
    icon: APP_ICON,
    x: Math.round(x),
    y: Math.round(y),
    width: hudW,
    height: hudH,
    minWidth: 260,
    minHeight: 320,
    frame: false,
    resizable: true,
    minimizable: false,
    maximizable: false,
    alwaysOnTop: true,
    backgroundColor: '#10131c',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'hud-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  hudWindow.setMenu(null);
  hudWindow.loadURL('pet://app/hud.html');
  hudWindow.once('ready-to-show', () => {
    if (hudWindow && !hudWindow.isDestroyed()) {
      hudWindow.show();
      hudWindow.focus();
    }
  });
  hudWindow.on('closed', () => {
    hudWindow = null;
  });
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
    icon: APP_ICON,
    width: 600,
    height: 650,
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
  settingsWindow.setAlwaysOnTop(true, 'screen-saver');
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

/**
 * 开发模式用的 Python 解释器解析（纯相对路径 + 标准环境变量，不写死任何本机路径）：
 * 1. SIREN_PYTHON 环境变量
 * 2. 仓库根目录 .venv/Scripts/python.exe（快速配置.bat / setup.ps1 创建）
 * 3. 当前激活的 Conda 环境（CONDA_PREFIX）
 * 4. 系统 PATH 中的 python
 */
function resolveDevPythonExe() {
  const isWin = process.platform === 'win32';
  const venvPy = isWin
    ? path.join(REPO_ROOT, '.venv', 'Scripts', 'python.exe')
    : path.join(REPO_ROOT, '.venv', 'bin', 'python');
  const condaPy = process.env.CONDA_PREFIX
    ? path.join(process.env.CONDA_PREFIX, isWin ? 'python.exe' : path.join('bin', 'python'))
    : '';
  const explicitCandidates = [process.env.SIREN_PYTHON, venvPy, condaPy].filter(Boolean);
  for (const candidate of explicitCandidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function resolvePythonExe() {
  const explicit = resolveDevPythonExe();
  if (explicit) return explicit;
  const names = process.platform === 'win32' ? ['python.exe', 'python'] : ['python3', 'python'];
  return names[0];
}

function preferDevPythonScript() {
  if (app.isPackaged) return false;
  if (process.env.SIREN_USE_EXE === '1') return false;
  if (process.env.SIREN_USE_PY === '1') return true;
  return !!resolveDevPythonExe();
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
async function startTtsService(opts = null) {
  const timeoutMs = (opts && Number(opts.timeoutMs) > 0) ? Number(opts.timeoutMs) : TTS_HEALTH_TIMEOUT_MS;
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

    if (preferDevPythonScript() && scriptPath) {
      command = resolvePythonExe();
      args = [scriptPath];
      cwd = path.dirname(scriptPath);
      logMain(`[startup] 开发模式优先运行源码脚本: ${command} ${scriptPath}`);
    } else if (exePath) {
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
  while (Date.now() - started < timeoutMs) {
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

  logMain(`[startup] 等待 TTS 就绪超时（${Math.round(timeoutMs / 1000)}s）`);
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
    if (voiceInputMode() === 'off') {
      logMain('[startup] 语音输入已关闭');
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

    if (preferDevPythonScript() && fs.existsSync(scriptPath)) {
      command = resolvePythonExe();
      args = [scriptPath];
      cwd = path.dirname(scriptPath);
      logMain(`[startup] 开发模式优先运行 KWS 源码脚本: ${command} ${scriptPath}`);
    } else if (exePath) {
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
        SIREN_INPUT_DEVICE: String((APP_CONFIG.audio && APP_CONFIG.audio.inputDeviceName) || ''),
        PYTHONIOENCODING: 'utf-8',
        PYTHONUNBUFFERED: '1',
        // 父进程看门狗：强杀 / 崩溃时自动退出，避免一直占着麦克风。
        SIREN_PARENT_PID: String(process.pid),
      },
      (text) => {
        if (/等待唤醒词|免唤醒自由对话已就绪|纯 ASR 按住说话已就绪|\[mic\] 输入设备/.test(text)) {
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
  const initialProvider = String((APP_CONFIG.tts && APP_CONFIG.tts.provider) || '').trim().toLowerCase();
  const initialTimeout = initialProvider === 'gpt_sovits' ? 90000 : TTS_HEALTH_TIMEOUT_MS;
  const ttsTask = startTtsService({ timeoutMs: initialTimeout }).catch((err) => {
    console.error('[startup] TTS 任务异常:', err);
    return false;
  });
  const kwsTask = bridgeReady
    .then((port) => startKwsService(port))
    .catch((err) => {
      console.error('[startup] KWS 任务异常:', err);
      return false;
    });

  let [ttsOk, kwsOk] = await Promise.all([ttsTask, kwsTask]);

  // 开机为 GPU 模式但 TTS 启动失败/超时：自动清理残留进程并无缝回退到 CPU 模式（genie_onnx）
  if (!ttsOk && initialProvider === 'gpt_sovits') {
    logMain('[startup] GPU 语音启动失败，正在自动回退到 CPU 模式（genie_onnx）…');
    setSplashStatus('GPU 语音启动失败，正在自动切换为 CPU 语音…');
    if (hardShowTimer) {
      clearTimeout(hardShowTimer);
      hardShowTimer = setTimeout(triggerHardStartupTimeout, 70000);
    }
    if (ttsProcess) {
      killChild('tts', ttsProcess);
      ttsProcess = null;
    }
    await sleep(800);
    updateConfigSection('tts', { provider: 'genie_onnx', device: 'cpu' });
    ttsOk = await startTtsService({ timeoutMs: 60000 }).catch((err) => {
      console.error('[startup] CPU 回退 TTS 启动异常:', err);
      return false;
    });
    if (ttsOk) {
      logMain('[startup] 已自动从 GPU 回退至 CPU 语音模式并就绪');
      if (win && !win.isDestroyed()) {
        win.webContents.send('config:updated', { changed: 'tts', tts: APP_CONFIG.tts });
      }
    } else {
      logMain('[startup] CPU 语音回退也未能就绪');
    }
  }

  ttsReady = !!ttsOk;
  if (ttsReady && petReady) sendCommand({ type: 'tts-ready' });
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
    icon: APP_ICON,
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
    skipTaskbar: false,         // 主窗口显示在 Windows 任务栏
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

  if (process.platform === 'win32' && app.isPackaged) {
    win.setAppDetails({
      appId: APP_ID, appIconPath: process.execPath, appIconIndex: 0,
      relaunchCommand: '"' + process.execPath + '"', relaunchDisplayName: 'SirenPet',
    });
  }

  // 置顶到最高层级，压住全屏应用之上的普通窗口
  win.setAlwaysOnTop(true, 'screen-saver');
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  win.setMenu(null);
  // 把可视化缩放锁死在 1.0，即使收到 pinch 手势页面也不会放大
  win.webContents.setVisualZoomLevelLimits(1, 1);

  win.webContents.on('did-start-navigation', (_e, _url, isInPlace) => {
    if (!isInPlace) {
      travel.reset();
      menuOpen = false;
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

  // 无论鼠标拖动、Q 版自由走动/小跑还是返回原位，主窗移动时聊天框与头顶气泡实时跟随
  win.on('move', () => {
    if (chatVisible) positionChatWindow();
    if (replyBubbleVisible) positionReplyBubbleWindow();
  });

  win.on('closed', () => {
    travel.reset();
    stopDrag();
    closeSplash();
    closeSettingsWindow();
    closeHudWindow();
    closeChatWindow();
    closeReplyBubbleWindow();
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
  travel.stop();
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
    if (chatVisible) positionChatWindow();
    if (replyBubbleVisible) positionReplyBubbleWindow();
  }, 16);
}

function stopDrag() {
  if (dragTimer) {
    clearInterval(dragTimer);
    dragTimer = null;
    if (win && !win.isDestroyed()) travel.syncAnchor?.();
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

// 保存 Spine 隐藏槽位列表到 config.json（model.hiddenSlots）
ipcMain.handle('model:save-hidden-slots', (_e, hiddenSlots) => {
  try {
    const cleaned = Array.isArray(hiddenSlots)
      ? Array.from(new Set(hiddenSlots.map((s) => String(s || '').trim()).filter(Boolean)))
      : [];
    const raw = JSON.parse(fs.readFileSync(CONFIG_FILE_PATH, 'utf8')) || {};
    if (!raw.model || typeof raw.model !== 'object') raw.model = {};
    raw.model.hiddenSlots = cleaned;
    writeConfigFile(raw);
    if (!APP_CONFIG.model || typeof APP_CONFIG.model !== 'object') APP_CONFIG.model = {};
    APP_CONFIG.model.hiddenSlots = cleaned;
    logMain(`[model] 已保存 hiddenSlots (${cleaned.length} 项)`);
    return { ok: true, count: cleaned.length };
  } catch (err) {
    console.error('[model] 保存 hiddenSlots 失败:', err.message);
    return { ok: false, error: err.message };
  }
});

function loadDefaultRoleplay() {
  const candidates = [
    path.join(RESOURCE_ROOT, 'config', 'config.example.json'),
    path.join(REPO_ROOT, 'config', 'config.example.json'),
  ];
  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (parsed && parsed.roleplay && typeof parsed.roleplay === 'object') {
        return {
          name: parsed.roleplay.name || '赛莲',
          userName: parsed.roleplay.userName || '王子殿下',
          systemPrompt: parsed.roleplay.systemPrompt || '',
        };
      }
    } catch {
      /* 忽略损坏模板 */
    }
  }
  return { name: '赛莲', userName: '王子殿下', systemPrompt: '' };
}

// 快速设置窗口 IPC：读取 / 保存并热生效 / 测试 API 连通 / 打开配置目录
ipcMain.handle('settings:load', () => {
  let raw = APP_CONFIG;
  try {
    raw = JSON.parse(fs.readFileSync(CONFIG_FILE_PATH, 'utf8')) || APP_CONFIG;
  } catch {
    /* 使用内存配置兜底 */
  }
  return {
    config: { ...raw, dialogues: APP_CONFIG.dialogues },
    defaultRoleplay: loadDefaultRoleplay(),
    scaleState: getScaleState(),
    animations: Array.isArray(petState.animations) ? petState.animations.slice() : [],
    configPath: CONFIG_FILE_PATH,
    isFirstRun: settingsIsFirstRun,
  };
});

ipcMain.handle('settings:save', (_e, patch) => {
  try {
    let raw = {};
    try {
      raw = JSON.parse(fs.readFileSync(CONFIG_FILE_PATH, 'utf8')) || {};
    } catch {
      raw = JSON.parse(JSON.stringify(APP_CONFIG || {}));
    }
    const prevMode = (() => {
      const k = raw.kws || {};
      const m = String(k.input_mode || '').trim().toLowerCase();
      if (m === 'kws' || m === 'vad' || m === 'ptt' || m === 'off') return m;
      return k.enabled === false ? 'off' : 'kws';
    })();
    const prevInputDevice = String((raw.audio && raw.audio.inputDeviceName) || '').trim();
    const nextPatch = patch && typeof patch === 'object' ? patch : {};

    // 只合并实际编辑过的视角，避免覆盖设置窗口打开后滚轮调出的新值。
    const percentages = Object.entries(nextPatch.scalePercent || {});
    const scales = { ...viewScales };
    for (const [view, percent] of percentages) {
      if (!Object.hasOwn(scales, view) || !Number.isInteger(percent) || percent < 50 || percent > 300) {
        return { ok: false, error: '缩放倍率请输入 50 到 300 的整数' };
      }
      scales[view] = percent / 100;
    }
    if (percentages.length) raw.ui = { ...raw.ui, viewScale: scales };

    if (nextPatch.dialogues && Object.keys(nextPatch.dialogues).length) {
      APP_CONFIG.dialogues = saveDialogues(DIALOGUES_PATH, nextPatch.dialogues);
    }
    for (const sec of ['api', 'roleplay', 'kws', 'audio', 'emotion', 'voiceprint', 'ui', 'petting', 'presetTones']) {
      if (nextPatch[sec] && typeof nextPatch[sec] === 'object') {
        if (!raw[sec] || typeof raw[sec] !== 'object') raw[sec] = {};
        Object.assign(raw[sec], nextPatch[sec]);
        if (!APP_CONFIG[sec] || typeof APP_CONFIG[sec] !== 'object') APP_CONFIG[sec] = {};
        Object.assign(APP_CONFIG[sec], nextPatch[sec]);
      }
    }
    if (nextPatch.qInteraction && typeof nextPatch.qInteraction === 'object') {
      const qi = nextPatch.qInteraction;
      if (!raw.qInteraction || typeof raw.qInteraction !== 'object') raw.qInteraction = {};
      if (!APP_CONFIG.qInteraction || typeof APP_CONFIG.qInteraction !== 'object') APP_CONFIG.qInteraction = {};
      if (typeof qi.spinOnEnter === 'boolean') {
        raw.qInteraction.spinOnEnter = qi.spinOnEnter;
        APP_CONFIG.qInteraction.spinOnEnter = qi.spinOnEnter;
      }
      for (const sub of ['roaming', 'randomAction', 'dizziness']) {
        if (qi[sub] && typeof qi[sub] === 'object') {
          raw.qInteraction[sub] = { ...(raw.qInteraction[sub] || {}), ...qi[sub] };
          APP_CONFIG.qInteraction[sub] = { ...(APP_CONFIG.qInteraction[sub] || {}), ...qi[sub] };
        }
      }
    }

    writeConfigFile(raw);

    if (percentages.length) {
      clearTimeout(scaleSaveTimer);
      scaleSaveTimer = null;
      const resize = scales[petBase.view] !== viewScales[petBase.view];
      Object.assign(viewScales, scales);
      APP_CONFIG.ui.viewScale = scales;
      if (resize && win && !win.isDestroyed()) layoutPet(false, true);
      notifyScaleChange();
    }

    const nextMode = voiceInputMode();
    const nextInputDevice = String((APP_CONFIG.audio && APP_CONFIG.audio.inputDeviceName) || '').trim();
    if (nextMode !== prevMode) {
      setVoiceInputMode(nextMode, true);
    } else if (nextMode !== 'off' && nextInputDevice !== prevInputDevice) {
      logMain(`[kws] 麦克风切换为「${nextInputDevice || '系统默认'}」，正在重启语音助手…`);
      if (kwsProcess) {
        killChild('kws', kwsProcess);
        kwsProcess = null;
      }
      kwsReady = false;
      startKwsService(bridgePort).catch((err) => {
        logMain(`[kws] 切换麦克风后重启失败: ${err.message}`);
      });
    }

    if (win && !win.isDestroyed()) {
      win.webContents.send('config:updated', {
        changed: 'settings',
        presetTones: APP_CONFIG.presetTones,
        dialogues: APP_CONFIG.dialogues,
        api: APP_CONFIG.api,
        roleplay: APP_CONFIG.roleplay,
        kws: APP_CONFIG.kws,
        audio: APP_CONFIG.audio,
        ui: APP_CONFIG.ui,
        petting: APP_CONFIG.petting,
        qInteraction: APP_CONFIG.qInteraction,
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

let hotkeyWindow = null;

function openHotkeyDialog() {
  if (hotkeyWindow && !hotkeyWindow.isDestroyed()) {
    hotkeyWindow.show();
    hotkeyWindow.focus();
    return;
  }
  const fromSettings = !!(settingsWindow && !settingsWindow.isDestroyed());
  const parentWin = fromSettings ? settingsWindow : null;

  hotkeyWindow = new BrowserWindow({
    width: 400,
    height: 220,
    resizable: false,
    minimizable: false,
    maximizable: false,
    frame: false,
    transparent: false,
    backgroundColor: '#151223',
    alwaysOnTop: true,
    center: true,
    parent: parentWin || undefined,
    modal: fromSettings,
    title: '绑定说话热键',
    icon: fs.existsSync(APP_ICON) ? APP_ICON : undefined,
    webPreferences: {
      preload: path.join(__dirname, 'hotkey-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  hotkeyWindow.setAlwaysOnTop(true, 'screen-saver');
  hotkeyWindow.loadFile(path.join(APP_ROOT, 'hotkey.html'));
  hotkeyWindow.on('closed', () => {
    hotkeyWindow = null;
  });
}

ipcMain.handle('hotkey:get-current', () => pttHotkey());

ipcMain.handle('hotkey:confirm', async (_e, keyInfo) => {
  if (!keyInfo || !Number(keyInfo.vk) || !keyInfo.label) {
    return { ok: false, retry: true };
  }
  const hkWin = hotkeyWindow && !hotkeyWindow.isDestroyed() ? hotkeyWindow : undefined;
  const riskyNote = keyInfo.risky
    ? '\n\n提示：该按键在日常办公或游戏中触发频率较高，可能容易误触（推荐使用 右 Ctrl / 右 Alt / F8）。'
    : '';
  const res = await dialog.showMessageBox(hkWin, {
    type: 'question',
    title: '确认绑定说话热键',
    message: `确认将【${keyInfo.label}】绑定为按住说话热键吗？`,
    detail: `绑定后在「按住热键说话（纯 ASR）」模式下，按住【${keyInfo.label}】说话、松开立刻识别。${riskyNote}`,
    buttons: ['确认绑定', '重新按键', '取消'],
    defaultId: 0,
    cancelId: 2,
    noLink: true,
  });

  if (res.response === 1) {
    return { ok: false, retry: true };
  }
  if (res.response === 2) {
    if (hotkeyWindow && !hotkeyWindow.isDestroyed()) hotkeyWindow.close();
    return { ok: false, retry: false };
  }

  const nextHotkey = {
    vk: Number(keyInfo.vk),
    code: String(keyInfo.code || ''),
    label: String(keyInfo.label),
  };
  updateConfigSection('kws', { ptt_hotkey: nextHotkey });
  logMain(`[kws] 已绑定按住说话热键：${nextHotkey.label} (vk=${nextHotkey.vk})`);
  if (settingsWindow && !settingsWindow.isDestroyed()) {
    settingsWindow.webContents.send('settings:hotkey', nextHotkey);
  }
  if (hotkeyWindow && !hotkeyWindow.isDestroyed()) hotkeyWindow.close();
  return { ok: true, hotkey: nextHotkey };
});

ipcMain.on('hotkey:cancel', () => {
  if (hotkeyWindow && !hotkeyWindow.isDestroyed()) hotkeyWindow.close();
});

ipcMain.handle('settings:bind-hotkey', () => {
  openHotkeyDialog();
  return { ok: true };
});

ipcMain.handle('settings:select-tts-mode', async (_e, mode) => {
  if (mode === 'gpu') {
    await selectGpuMode();
  } else {
    await selectCpuMode();
  }
  return { ok: true };
});

// 仅向当前配置的语音网关请求 WAV，设置窗口无需放宽网络权限。
ipcMain.handle('settings:preview-voice', async (event, { text, emotion, group }) => {
  if (event.sender !== settingsWindow?.webContents ||
      !['face', 'chest', 'petting', 'dizziness', 'dialogue'].includes(group) ||
      !['', 'happy', 'neutral', 'sad', 'angry'].includes(emotion) ||
      typeof text !== 'string' || !text.trim() || text.length > 500) {
    return { error: '请检查台词和语气' };
  }
  try {
    const tts = APP_CONFIG.tts;
    const response = await fetch(tts.url || 'http://127.0.0.1:9880/tts', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(120000),
      body: JSON.stringify({
        text: text.trim(), emotion, cache_group: group, preset: true, cache: true, streaming_mode: 1,
        text_lang: tts.text_lang || 'zh', prompt_lang: tts.prompt_lang || 'zh',
        text_split_method: tts.text_split_method || 'cut5',
      }),
    });
    if (!response.ok) throw Error('语音服务返回 ' + response.status);
    const wav = Buffer.from(await response.arrayBuffer());
    if (wav.length < 44 || wav.toString('ascii', 0, 4) !== 'RIFF') throw Error('未收到有效语音');
    // 流式合成首包的长度为占位值，试听前修正为实际接收长度。
    wav.writeUInt32LE(wav.length - 8, 4);
    for (let pos = 12; pos + 8 <= wav.length;) {
      const size = wav.readUInt32LE(pos + 4);
      if (wav.toString('ascii', pos, pos + 4) === 'data') {
        if (wav.length - pos - 8 < 640) throw Error('返回的音频过短');
        wav.writeUInt32LE(wav.length - pos - 8, pos + 4);
        return { wav, cache: response.headers.get('X-TTS-Cache') };
      }
      pos += 8 + size + (size % 2);
    }
    throw Error('音频格式不完整');
  } catch (err) {
    return { error: err.message === 'fetch failed' ? '语音服务尚未就绪，请稍后重试' : err.message };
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

ipcMain.handle('settings:open-external', async (_e, rawUrl) => {
  const url = String(rawUrl || '').trim();
  if (!/^https?:\/\//i.test(url)) return { ok: false, error: '无效链接' };
  try {
    await shell.openExternal(url);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) };
  }
});

ipcMain.on('settings:close', () => {
  closeSettingsWindow();
});

ipcMain.on('hud:toggle', () => toggleHudWindow());
ipcMain.on('hud:close', () => closeHudWindow());
ipcMain.handle('hud:get-state', () => latestHudState);
ipcMain.on('hud:state', (_e, snapshot) => {
  if (snapshot && snapshot.fpsOnly) {
    if (latestHudState) latestHudState.fps = snapshot.fps;
  } else {
    latestHudState = snapshot;
  }
  if (hudWindow && !hudWindow.isDestroyed()) {
    hudWindow.webContents.send('hud:state', snapshot);
  }
});
ipcMain.on('hud:action', (_e, payload) => {
  if (win && !win.isDestroyed()) {
    win.webContents.send('hud:action', payload);
  }
});

ipcMain.on('pet:drag-start', startDrag);
ipcMain.on('pet:drag-end', (_e, moved) => {
  stopDrag();
  if (moved && win && petBase.view === 'q') travel.mark();
});

let menuOpen = false;
const travel = require('./q-travel.cjs').createTravel(
  () => win, getWindowWorkArea,
  () => win && !win.isDestroyed() && win.isVisible() && petBase.view === 'q' &&
    !dragTimer && !chatVisible && !menuOpen && APP_CONFIG.qInteraction.roaming.enabled,
);
ipcMain.handle('pet:plan-walk', () => travel.plan(APP_CONFIG.qInteraction.roaming));
ipcMain.handle('pet:walk', (_e, dx, action) => travel.move(dx, action));
ipcMain.on('pet:stop-walk', () => travel.stop());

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

const viewScales = {};
for (const view of ['full', 'head', 'q']) {
  const saved = APP_CONFIG.ui.viewScale?.[view];
  viewScales[view] = Number.isFinite(saved) ? Math.min(3, Math.max(0.5, saved)) : 1;
}
let scaleSaveTimer = null;
let panelSize = { width: 420, height: 360 };

function getScaleState() {
  return { view: petBase.view, scales: { ...viewScales } };
}

function notifyScaleChange() {
  if (settingsWindow && !settingsWindow.isDestroyed()) {
    settingsWindow.webContents.send('settings:scale', getScaleState());
  }
}

function flushViewScales() {
  if (!scaleSaveTimer) return;
  clearTimeout(scaleSaveTimer);
  scaleSaveTimer = null;
  updateConfigSection('ui', { viewScale: { ...viewScales } });
}

// 始终从 100% 的尺寸计算，避免反复缩放累积舍入误差。
// 聊天面板已拆为独立透明子窗，主窗不再因 chatVisible 改变尺寸或位置，角色 0 闪烁 0 偏移。
function layoutPet(transition = false, showScale = false) {
  travel.stop();
  const area = getWindowWorkArea();
  const { width, height, view } = petBase;
  const scale = viewScales[view];
  const limitH = area.height * 0.9;
  const fit = Math.min(scale, area.width * 0.9 / width, limitH / height);
  const w = Math.max(1, Math.round(width * fit));
  const h = Math.max(1, Math.round(height * fit));
  const old = win.getBounds();
  const resized = old.width !== w || old.height !== h;
  if (resized) {
    if (transition) beginWindowChange();
    const x = old.x + Math.floor(old.width / 2) - Math.floor(w / 2);
    const pos = clampToWorkArea(x, old.y + old.height - h, w, h, area);
    win.setBounds({ ...pos, width: w, height: h });
    travel.syncAnchor?.({ ...pos, width: w, height: h });
  }
  if (chatVisible) positionChatWindow();
  if (replyBubbleVisible) positionReplyBubbleWindow();
  if (showScale) sendCommand({ type: 'zoom', percent: Math.round(scale * 100), limited: fit < scale });
  return { granted: panelSize.height, resized: false };
}

ipcMain.on('pet:resize', (_e, { width, height, view }) => {
  if (!win || !Object.hasOwn(viewScales, view) || !Number.isFinite(width) ||
      !Number.isFinite(height) || width <= 0 || height <= 0) return;
  if (petBase.view !== view) travel.reset();
  petBase = { width, height, view };
  notifyScaleChange();
  layoutPet();
});

function setViewScale(value) {
  if (!win) return;
  const scale = Math.max(50, Math.min(300, Math.round(value * 100))) / 100;
  if (viewScales[petBase.view] !== scale) {
    viewScales[petBase.view] = scale;
    notifyScaleChange();
    clearTimeout(scaleSaveTimer);
    scaleSaveTimer = setTimeout(flushViewScales, 500);
  }
  layoutPet(false, true);
}

ipcMain.on('pet:wheel-zoom', (_e, step) => {
  if (APP_CONFIG.ui.allowWheelZoom !== true || dragTimer || ![1, -1].includes(step)) return;
  setViewScale(viewScales[petBase.view] + step * 0.05);
});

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
  // 保持窗口不隐身（避免开关对话框时角色整个人闪一下），仅维持透明背景
  try {
    win.setBackgroundColor('#00000000');
  } catch {
    /* ignore */
  }
}

function endWindowChange() {
  if (windowChangeTimer) {
    clearTimeout(windowChangeTimer);
    windowChangeTimer = null;
  }
  if (!win) return;
  try {
    win.setBackgroundColor('#00000000');
  } catch {
    /* ignore */
  }
}

ipcMain.on('pet:window-settled', endWindowChange);

// ---------------------------------------------------------------------------
// 独立透明聊天面板窗口（关闭时完全 hide，不挡桌面；打开时贴在角色头顶并播弹簧动画）
// ---------------------------------------------------------------------------
let chatWindow = null;
let chatWindowReady = false;
let chatHideTimer = null;
const chatEventQueue = [];
const CHAT_WIN_W = 384;
const CHAT_WIN_H = 284;

function ensureChatWindow() {
  if (chatWindow && !chatWindow.isDestroyed()) return chatWindow;
  chatWindowReady = false;
  chatWindow = new BrowserWindow({
    width: CHAT_WIN_W,
    height: CHAT_WIN_H,
    transparent: true,
    frame: false,
    resizable: false,
    minimizable: false,
    maximizable: false,
    skipTaskbar: true,
    hasShadow: false,
    show: false,
    alwaysOnTop: true,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, 'chat-panel-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: true,
    },
  });
  chatWindow.setMenu(null);
  chatWindow.setAlwaysOnTop(true, 'screen-saver');
  chatWindow.loadURL('pet://app/chat-panel.html');
  chatWindow.on('closed', () => {
    chatWindow = null;
    chatWindowReady = false;
  });
  return chatWindow;
}

function closeChatWindow() {
  if (chatHideTimer) {
    clearTimeout(chatHideTimer);
    chatHideTimer = null;
  }
  if (chatWindow && !chatWindow.isDestroyed()) {
    try {
      chatWindow.destroy();
    } catch {
      /* ignore */
    }
  }
  chatWindow = null;
  chatWindowReady = false;
}

function sendChatPanelEvent(ev) {
  if (chatWindow && !chatWindow.isDestroyed() && chatWindowReady) {
    chatWindow.webContents.send('chat-panel:event', ev);
    return;
  }
  chatEventQueue.push(ev);
  if (chatEventQueue.length > 200) chatEventQueue.shift();
  ensureChatWindow();
}

function positionChatWindow() {
  if (!win || win.isDestroyed() || !chatWindow || chatWindow.isDestroyed()) return;
  const pet = win.getBounds();
  const area = getWindowWorkArea();
  // Q 版站姿上方留白下沉约 20%，贴近头顶同时保留摸头区不遮挡
  const qTopOffset = petState.view === 'q' ? Math.round(pet.height * 0.20) : 0;
  let x = Math.round(pet.x + (pet.width - CHAT_WIN_W) / 2);
  let y = Math.round(pet.y + qTopOffset - CHAT_WIN_H + 22);
  // 只有拖到屏幕最顶部实在放不下时，才自动贴到左侧或右侧
  if (y < area.y - 8) {
    const leftX = pet.x - CHAT_WIN_W + 6;
    const rightX = pet.x + pet.width - 6;
    x = leftX >= area.x ? leftX : rightX;
    y = Math.round(pet.y + Math.max(0, (pet.height - CHAT_WIN_H) / 2));
  }
  const pos = clampToWorkArea(x, y, CHAT_WIN_W, CHAT_WIN_H, area);
  chatWindow.setBounds({ x: pos.x, y: pos.y, width: CHAT_WIN_W, height: CHAT_WIN_H }, false);
}

ipcMain.on('chat-panel:ready', () => {
  chatWindowReady = true;
  if (chatWindow && !chatWindow.isDestroyed()) {
    while (chatEventQueue.length) {
      chatWindow.webContents.send('chat-panel:event', chatEventQueue.shift());
    }
    if (chatVisible) {
      positionChatWindow();
      chatWindow.show();
      chatWindow.webContents.send('chat-panel:event', { type: 'show' });
    }
  }
});

ipcMain.on('chat-panel:push', (_e, ev) => {
  sendChatPanelEvent(ev);
});

ipcMain.on('chat-panel:user-action', (_e, data) => {
  if (win && !win.isDestroyed()) {
    win.webContents.send('chat-panel:action', data);
  }
});

// ---------------------------------------------------------------------------
// 独立鼠标穿透头顶回话气泡窗（仅聊天框关闭时显示，不抢焦点、不挡点击、0 闪烁）
// ---------------------------------------------------------------------------
let replyBubbleWindow = null;
let replyBubbleReady = false;
let replyBubbleVisible = false;
let replyBubbleHideTimer = null;
let pendingReplyBubbleEvent = null;
const REPLY_BUBBLE_W = 316;
const REPLY_BUBBLE_H = 140;

function ensureReplyBubbleWindow() {
  if (replyBubbleWindow && !replyBubbleWindow.isDestroyed()) return replyBubbleWindow;
  replyBubbleReady = false;
  replyBubbleWindow = new BrowserWindow({
    width: REPLY_BUBBLE_W,
    height: REPLY_BUBBLE_H,
    transparent: true,
    frame: false,
    resizable: false,
    minimizable: false,
    maximizable: false,
    focusable: false,
    skipTaskbar: true,
    hasShadow: false,
    show: false,
    alwaysOnTop: true,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, 'reply-bubble-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: true,
    },
  });
  replyBubbleWindow.setMenu(null);
  replyBubbleWindow.setAlwaysOnTop(true, 'screen-saver');
  replyBubbleWindow.setIgnoreMouseEvents(true);
  replyBubbleWindow.loadURL('pet://app/reply-bubble.html');
  replyBubbleWindow.on('closed', () => {
    replyBubbleWindow = null;
    replyBubbleReady = false;
    replyBubbleVisible = false;
  });
  return replyBubbleWindow;
}

function closeReplyBubbleWindow() {
  if (replyBubbleHideTimer) {
    clearTimeout(replyBubbleHideTimer);
    replyBubbleHideTimer = null;
  }
  if (replyBubbleWindow && !replyBubbleWindow.isDestroyed()) {
    try {
      replyBubbleWindow.destroy();
    } catch {
      /* ignore */
    }
  }
  replyBubbleWindow = null;
  replyBubbleReady = false;
  replyBubbleVisible = false;
  pendingReplyBubbleEvent = null;
}

function positionReplyBubbleWindow() {
  if (!win || win.isDestroyed() || !replyBubbleWindow || replyBubbleWindow.isDestroyed()) return;
  const pet = win.getBounds();
  const area = getWindowWorkArea();
  // Q 版站姿上方留有透明留白（原为 idle 坐泡泡预留），按比例下沉 22% 贴近真实头顶
  const qTopOffset = petState.view === 'q' ? Math.round(pet.height * 0.22) : 0;
  let x = Math.round(pet.x + (pet.width - REPLY_BUBBLE_W) / 2);
  let y = Math.round(pet.y + qTopOffset - REPLY_BUBBLE_H + 26);
  if (y < area.y - 4) {
    const leftX = pet.x - REPLY_BUBBLE_W + 10;
    const rightX = pet.x + pet.width - 10;
    x = leftX >= area.x ? leftX : rightX;
    y = Math.round(pet.y + qTopOffset + 12);
  }
  const pos = clampToWorkArea(x, y, REPLY_BUBBLE_W, REPLY_BUBBLE_H, area);
  replyBubbleWindow.setBounds({ x: pos.x, y: pos.y, width: REPLY_BUBBLE_W, height: REPLY_BUBBLE_H }, false);
}

function hideReplyBubbleImmediately() {
  if (replyBubbleHideTimer) {
    clearTimeout(replyBubbleHideTimer);
    replyBubbleHideTimer = null;
  }
  replyBubbleVisible = false;
  pendingReplyBubbleEvent = null;
  if (replyBubbleWindow && !replyBubbleWindow.isDestroyed()) {
    if (replyBubbleReady) {
      replyBubbleWindow.webContents.send('reply-bubble:event', { type: 'hide' });
    }
    replyBubbleWindow.hide();
  }
}

ipcMain.on('reply-bubble:ready', () => {
  replyBubbleReady = true;
  if (replyBubbleWindow && !replyBubbleWindow.isDestroyed()) {
    replyBubbleWindow.webContents.send('reply-bubble:event', {
      type: 'font',
      font: (APP_CONFIG.ui && APP_CONFIG.ui.bubbleFont) || 'cute',
    });
  }
  if (pendingReplyBubbleEvent && !chatVisible && replyBubbleWindow && !replyBubbleWindow.isDestroyed()) {
    const ev = pendingReplyBubbleEvent;
    pendingReplyBubbleEvent = null;
    positionReplyBubbleWindow();
    replyBubbleWindow.setAlwaysOnTop(true, 'screen-saver');
    replyBubbleWindow.showInactive();
    replyBubbleVisible = true;
    replyBubbleWindow.webContents.send('reply-bubble:event', ev);
  }
});

ipcMain.on('reply-bubble:push', (_e, ev) => {
  if (!ev || !ev.type) return;
  if (ev.type === 'font') {
    if (replyBubbleWindow && !replyBubbleWindow.isDestroyed() && replyBubbleReady) {
      replyBubbleWindow.webContents.send('reply-bubble:event', ev);
    }
    return;
  }
  if (ev.type === 'hide') {
    if (replyBubbleHideTimer) clearTimeout(replyBubbleHideTimer);
    replyBubbleVisible = false;
    pendingReplyBubbleEvent = null;
    if (replyBubbleWindow && !replyBubbleWindow.isDestroyed()) {
      if (replyBubbleReady) {
        replyBubbleWindow.webContents.send('reply-bubble:event', { type: 'hide' });
      }
      replyBubbleHideTimer = setTimeout(() => {
        replyBubbleHideTimer = null;
        if (!replyBubbleVisible && replyBubbleWindow && !replyBubbleWindow.isDestroyed()) {
          replyBubbleWindow.hide();
        }
      }, 200);
    }
    return;
  }
  // 聊天框已打开或功能已关闭时，不显示头顶回话气泡
  if (chatVisible || APP_CONFIG.ui?.replyBubble === false) {
    hideReplyBubbleImmediately();
    return;
  }
  if (replyBubbleHideTimer) {
    clearTimeout(replyBubbleHideTimer);
    replyBubbleHideTimer = null;
  }
  ensureReplyBubbleWindow();
  if (!replyBubbleReady) {
    pendingReplyBubbleEvent = ev;
    return;
  }
  positionReplyBubbleWindow();
  if (replyBubbleWindow && !replyBubbleWindow.isDestroyed()) {
    replyBubbleWindow.setAlwaysOnTop(true, 'screen-saver');
    if (!replyBubbleVisible) replyBubbleWindow.showInactive();
    replyBubbleVisible = true;
    replyBubbleWindow.webContents.send('reply-bubble:event', ev);
  }
});

/**
 * 聊天面板开 / 关（独立透明窗口模式，主窗尺寸保持不变，彻底消除闪烁和位移）。
 */
ipcMain.handle('pet:chat-visible', (_e, msg) => {
  chatVisible = !!msg?.visible;
  if (!win) return { granted: 0, resized: false };
  if (chatHideTimer) {
    clearTimeout(chatHideTimer);
    chatHideTimer = null;
  }
  if (chatVisible) {
    hideReplyBubbleImmediately();
    travel.stop();
    ensureChatWindow();
    positionChatWindow();
    if (chatWindow && !chatWindow.isDestroyed()) {
      chatWindow.setAlwaysOnTop(true, 'screen-saver');
      chatWindow.show();
      if (chatWindowReady) {
        chatWindow.webContents.send('chat-panel:event', { type: 'show' });
      }
    }
  } else {
    if (chatWindow && !chatWindow.isDestroyed()) {
      if (chatWindowReady) {
        chatWindow.webContents.send('chat-panel:event', { type: 'hide' });
      }
      chatHideTimer = setTimeout(() => {
        chatHideTimer = null;
        if (!chatVisible && chatWindow && !chatWindow.isDestroyed()) {
          chatWindow.hide();
        }
      }, 200);
    }
    if (pendingView) {
      const mode = pendingView;
      pendingView = null;
      sendCommand({ type: 'view', mode });
    }
  }
  return { granted: 360, resized: false };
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
  if (!win) return;
  if (chatVisible) {
    pendingView = mode;
    win.webContents.send('pet:chat-toggle', { manual: false });
    return;
  }
  sendCommand({ type: 'view', mode });
}

ipcMain.on('pet:ready', (_e, info) => {
  if (ttsReady) sendCommand({ type: 'tts-ready' });
  petState.view = info.view || 'full';
  petState.ready = true;
  petState.animations = info.animations || [];
  petState.base = info.base || null;
  petState.current = info.base || null;
  petState.error = info.error || null;
  petReady = true;
  ensureChatWindow();
  ensureReplyBubbleWindow();
  console.log('[pet] ready. animations:', petState.animations.join(', '));
  maybeShowWindow();
});

ipcMain.on('pet:state', (_e, s) => {
  Object.assign(petState, s);
});

ipcMain.on('pet:quit', () => app.quit());

ipcMain.on('pet:context-menu', () => {
  if (!win) return;
  menuOpen = true;
  travel.stop();
  sendCommand({ type: 'menu-open', open: true });
  Menu.buildFromTemplate(buildMenu(true)).popup({ window: win, callback: () => {
    menuOpen = false;
    sendCommand({ type: 'menu-open', open: false });
  } });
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

let availableVoices = [];

function activeVoiceId() {
  return String((APP_CONFIG.tts && APP_CONFIG.tts.voice) || 'siren').trim() || 'siren';
}

function ttsMode() {
  const provider = String((APP_CONFIG.tts && APP_CONFIG.tts.provider) || 'genie_onnx')
    .trim()
    .toLowerCase();
  return provider === 'gpt_sovits' ? 'gpu' : 'cpu';
}

function ttsDevice() {
  if (ttsMode() === 'gpu') return 'gpu';
  const v = String((APP_CONFIG.tts && APP_CONFIG.tts.device) || 'cpu').toLowerCase();
  return v === 'cpu' || v === 'gpu' ? v : 'auto';
}

function hasNativeWeightPair(folder) {
  const nativeDir = path.join(folder, 'native');
  if (!fs.existsSync(nativeDir)) return false;
  try {
    const files = fs.readdirSync(nativeDir);
    const hasCkpt = files.some((f) => f.toLowerCase().endsWith('.ckpt'));
    const hasPth = files.some((f) => f.toLowerCase().endsWith('.pth'));
    return hasCkpt && hasPth;
  } catch {
    return false;
  }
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
      const hasNative = hasNativeWeightPair(folder);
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

function parseDriverMajor(versionStr) {
  const m = String(versionStr || '').match(/^\s*(\d+)/);
  return m ? Number(m[1]) : 0;
}

function classifyGsvDirTier(dirPath) {
  const lower = path.basename(String(dirPath || '')).toLowerCase();
  if (lower.includes('cu128') || lower.includes('v5') || (lower.includes('50xx') && !lower.includes('non50xx'))) {
    return 'cu128';
  }
  if (lower.includes('cu118') || lower.includes('non50xx')) {
    return 'cu118';
  }
  return 'unknown';
}

function checkDriverForCudaTier(driverVersion, cudaTier) {
  const tier = String(cudaTier || '').trim().toLowerCase();
  const minMajor = tier === 'cu128' ? 570 : tier === 'cu118' ? 520 : 0;
  if (minMajor <= 0) return { ok: true, minMajor: 0, reason: '' };
  const major = parseDriverMajor(driverVersion);
  if (major <= 0) return { ok: true, minMajor, reason: '未读取到驱动版本号' };
  if (major < minMajor) {
    return {
      ok: false,
      minMajor,
      reason: `当前驱动 ${driverVersion} 偏旧，${tier} 要求驱动 >= ${minMajor}（请更新 NVIDIA 驱动）`,
    };
  }
  return { ok: true, minMajor, reason: `驱动 ${driverVersion} 满足 ${tier}（>= ${minMajor}）` };
}

function classifyNvidiaGpuLocal(name, computeCap, vramMb, driverVersion = '') {
  const isBlackwell = computeCap >= 12.0 || /RTX\s*50|B100|B200|RTX\s*PRO\s*6/i.test(name);
  const isGtx16 = /GTX\s*16\d{2}/i.test(name);
  let archTier = 'legacy';
  let cudaTier = 'cu118';
  if (isBlackwell) {
    archTier = 'blackwell';
    cudaTier = 'cu128';
  } else if (computeCap >= 8.0) {
    archTier = 'ada_ampere';
    cudaTier = 'cu118';
  } else if (computeCap >= 7.5) {
    archTier = isGtx16 ? 'turing_gtx16' : 'turing_rtx';
    cudaTier = 'cu118';
  }
  if (vramMb < 3500) {
    return {
      has_nvidia: true,
      name,
      compute_cap: computeCap,
      vram_mb: vramMb,
      driver_version: driverVersion,
      arch_tier: archTier,
      cuda_streaming_supported: false,
      recommended_cuda_tier: cudaTier,
      reason: `显存 ${vramMb} MiB 不足（原生 CUDA 建议 >= 4 GB）`,
    };
  }
  if (computeCap > 0 && computeCap < 7.0) {
    return {
      has_nvidia: true,
      name,
      compute_cap: computeCap,
      vram_mb: vramMb,
      driver_version: driverVersion,
      arch_tier: archTier,
      cuda_streaming_supported: false,
      recommended_cuda_tier: cudaTier,
      reason: `算力 SM ${computeCap.toFixed(1)} 偏旧（需 SM >= 7.0）`,
    };
  }
  return {
    has_nvidia: true,
    name,
    compute_cap: computeCap,
    vram_mb: vramMb,
    driver_version: driverVersion,
    arch_tier: archTier,
    cuda_streaming_supported: true,
    recommended_cuda_tier: cudaTier,
    reason: `支持原生 CUDA 流式加速（${archTier}, SM ${computeCap.toFixed(1)}, ${vramMb} MiB）`,
  };
}

function detectNvidiaGpuLocal() {
  try {
    const out = execFileSync(
      'nvidia-smi',
      ['--query-gpu=name,compute_cap,memory.total,driver_version', '--format=csv,noheader,nounits'],
      { encoding: 'utf8', timeout: 4000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }
    );
    let best = null;
    for (const rawLine of String(out || '').split(/\r?\n/)) {
      const parts = rawLine.split(',').map((s) => s.trim());
      if (parts.length < 3 || !parts[0]) continue;
      const name = parts[0];
      const cc = Number.parseFloat(parts[1]) || 0;
      const vram = Math.round(Number.parseFloat(parts[2]) || 0);
      const driver = parts[3] || '';
      const info = classifyNvidiaGpuLocal(name, cc, vram, driver);
      if (
        !best ||
        Number(info.cuda_streaming_supported) > Number(best.cuda_streaming_supported) ||
        (info.cuda_streaming_supported === best.cuda_streaming_supported && info.vram_mb > best.vram_mb)
      ) {
        best = info;
      }
    }
    if (best) return best;
  } catch {
    /* nvidia-smi 不可用 */
  }
  return {
    has_nvidia: false,
    name: '',
    compute_cap: 0,
    vram_mb: 0,
    driver_version: '',
    arch_tier: 'none',
    cuda_streaming_supported: false,
    recommended_cuda_tier: '',
    reason: '未检测到 NVIDIA 显卡或未安装 NVIDIA 显卡驱动',
  };
}

function discoverGsvRuntimeLocal(gpu) {
  const candidates = [];
  const explicitDir = String(
    (APP_CONFIG.tts && APP_CONFIG.tts.gpt_sovits && APP_CONFIG.tts.gpt_sovits.gsv_dir) || ''
  ).trim();
  for (const raw of [explicitDir, process.env.SIREN_GSV_DIR || '']) {
    if (raw && raw.trim()) candidates.push(path.resolve(raw.trim()));
  }
  const baseRoots = [];
  const seenRoots = new Set();
  const pushRoot = (p) => {
    const r = path.resolve(p);
    const k = r.toLowerCase();
    if (!seenRoots.has(k)) {
      seenRoots.add(k);
      baseRoots.push(r);
    }
  };
  for (const start of [DATA_ROOT, RESOURCE_ROOT]) {
    let cur = path.resolve(start);
    for (let depth = 0; depth < 7; depth++) {
      pushRoot(cur);
      pushRoot(path.join(cur, 'tools'));
      pushRoot(path.join(cur, 'nikke_live_tool', 'tools'));
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }
  for (const root of baseRoots) {
    if (!fs.existsSync(root)) continue;
    try {
      for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
        if (ent.isDirectory() && ent.name.toLowerCase().includes('gpt-sovits')) {
          candidates.push(path.resolve(path.join(root, ent.name)));
        }
      }
    } catch {
      /* 忽略不可读目录 */
    }
  }
  const seen = new Set();
  const valid = [];
  for (const dir of candidates) {
    const key = dir.toLowerCase();
    if (seen.has(key) || !fs.existsSync(dir)) continue;
    seen.add(key);
    if (!fs.existsSync(path.join(dir, 'GPT_SoVITS', 'TTS_infer_pack', 'TTS.py'))) continue;
    const py = [
      path.join(dir, 'runtime', 'python.exe'),
      path.join(dir, 'python', 'python.exe'),
      path.join(dir, '.venv', 'Scripts', 'python.exe'),
    ].find((p) => fs.existsSync(p));
    if (py) valid.push({ dir, py, tier: classifyGsvDirTier(dir) });
  }
  if (!valid.length) return { gsvDir: '', gsvPython: '', gsvTier: '' };
  if (gpu && gpu.arch_tier === 'blackwell') {
    const match = valid.find((v) => v.tier === 'cu128');
    return match ? { gsvDir: match.dir, gsvPython: match.py, gsvTier: match.tier } : { gsvDir: '', gsvPython: '', gsvTier: '' };
  }
  for (const prefer of ['cu128', 'cu118', 'unknown']) {
    const match = valid.find((v) => v.tier === prefer);
    if (match) return { gsvDir: match.dir, gsvPython: match.py, gsvTier: match.tier };
  }
  return { gsvDir: valid[0].dir, gsvPython: valid[0].py, gsvTier: valid[0].tier };
}

async function probeGpuModeSupport() {
  let hw = null;
  try {
    const health = await httpGetJson(ttsEndpoint().health, 2000);
    if (health && health.hardware && typeof health.hardware === 'object') {
      hw = health.hardware;
    }
  } catch {
    /* 语音网关未就绪时走本地探测 */
  }

  const gpu = hw && hw.gpu && typeof hw.gpu === 'object' ? hw.gpu : detectNvidiaGpuLocal();
  let gsvDir = hw && hw.gsv_dir ? String(hw.gsv_dir) : '';
  let gsvTier = hw && hw.gsv_tier ? String(hw.gsv_tier) : '';
  if (!gsvDir) {
    const localRt = discoverGsvRuntimeLocal(gpu);
    gsvDir = localRt.gsvDir;
    gsvTier = localRt.gsvTier;
  } else if (!gsvTier) {
    gsvTier = classifyGsvDirTier(gsvDir);
  }

  const effectiveTier = gsvTier === 'cu128' || gsvTier === 'cu118' ? gsvTier : gpu.recommended_cuda_tier || '';
  const driverCheck = gpu.has_nvidia
    ? checkDriverForCudaTier(gpu.driver_version, effectiveTier)
    : { ok: false, minMajor: 0, reason: '未检测到 NVIDIA 显卡驱动' };

  const voices = scanLocalVoices();
  const voiceId = activeVoiceId();
  const voicePack = voices.find((v) => v.id === voiceId) || null;
  const hasNativeWeights = !!(voicePack && voicePack.has_native);

  const gpuOk = !!(gpu && gpu.has_nvidia && gpu.cuda_streaming_supported);
  const runtimeOk = !!gsvDir;
  const driverOk = gpuOk ? driverCheck.ok : false;
  const supported = gpuOk && driverOk && runtimeOk && hasNativeWeights;

  const lines = [];
  if (gpuOk) {
    lines.push(`✅ 显卡：${gpu.name}（${gpu.vram_mb} MB，SM ${Number(gpu.compute_cap || 0).toFixed(1)}）`);
  } else {
    lines.push(`❌ 显卡：${(gpu && gpu.reason) || '未检测到支持的 NVIDIA 显卡'}`);
  }

  if (!gpu || !gpu.has_nvidia) {
    lines.push('❌ 显卡驱动：未检测到 NVIDIA 显卡驱动');
  } else if (driverOk) {
    lines.push(`✅ 显卡驱动：${gpu.driver_version || '已安装'}${driverCheck.minMajor ? `（满足 ${effectiveTier} >= ${driverCheck.minMajor}）` : ''}`);
  } else {
    lines.push(`❌ 显卡驱动：${driverCheck.reason}`);
  }

  if (runtimeOk) {
    lines.push(`✅ 原生加速运行时：已检测到（${gsvTier || '本地'}：${path.basename(gsvDir)}）`);
  } else {
    const needTip =
      gpu && gpu.arch_tier === 'blackwell'
        ? 'RTX 50 系需要 cu128 版 GPT-SoVITS 运行时'
        : '未找到本地 GPT-SoVITS 运行时（可放置于 tools/ 目录或设置 SIREN_GSV_DIR）';
    lines.push(`❌ 原生加速运行时：${needTip}`);
  }

  if (hasNativeWeights) {
    lines.push(`✅ 音色权重：${voiceId} 已包含 native/*.ckpt 与 *.pth`);
  } else {
    lines.push(`❌ 音色权重：当前音色（${voiceId}）缺少 voices/${voiceId}/native/ 下的 .ckpt / .pth 权重`);
  }

  return { supported, lines, gpu, gsvDir, gsvTier, hasNativeWeights };
}

function relaunchApp(reason = '') {
  logMain(`[app] 准备重启应用 reason=${reason}`);
  flushViewScales();
  stopDrag();
  closeSplash();
  if (bridge) {
    try {
      bridge.close();
    } catch {
      /* 忽略 */
    }
    bridge = null;
  }
  killChild('tts', ttsProcess);
  ttsProcess = null;
  killChild('kws', kwsProcess);
  kwsProcess = null;
  try {
    app.releaseSingleInstanceLock();
  } catch {
    /* 忽略 */
  }
  const portableExe = process.env.PORTABLE_EXECUTABLE_FILE;
  if (portableExe && fs.existsSync(portableExe)) {
    app.relaunch({ execPath: portableExe });
  } else {
    app.relaunch();
  }
  app.exit(0);
}

function activeDialogParent() {
  if (settingsWindow && !settingsWindow.isDestroyed()) return settingsWindow;
  if (win && !win.isDestroyed()) return win;
  return undefined;
}

async function selectCpuMode() {
  if (ttsMode() === 'cpu') return;
  const parentWin = activeDialogParent();
  const res = await dialog.showMessageBox(parentWin, {
    type: 'question',
    title: '切换到 CPU 模式',
    message: '切换到 CPU 模式（通用离线）需要重启 SirenPet',
    detail: 'CPU 模式使用本地 ONNX（Genie）在 CPU 上运行，0 显存占用，适合无独显或游戏时不希望占用显卡的场景。',
    buttons: ['切换并重启', '取消'],
    defaultId: 0,
    cancelId: 1,
    noLink: true,
  });
  if (res.response !== 0) return;
  updateConfigSection('tts', { provider: 'genie_onnx', device: 'cpu' });
  relaunchApp('switch-tts-cpu');
}

async function selectGpuMode() {
  const parentWin = activeDialogParent();
  const alreadyGpu = ttsMode() === 'gpu';
  const probe = await probeGpuModeSupport();
  const detail = probe.lines.join('\n');

  if (probe.supported) {
    if (alreadyGpu) {
      await dialog.showMessageBox(parentWin, {
        type: 'info',
        title: 'GPU 原生加速环境检测',
        message: '当前已启用 GPU 模式（NVIDIA 原生加速）',
        detail,
        buttons: ['知道了'],
        defaultId: 0,
        noLink: true,
      });
      return;
    }
    const res = await dialog.showMessageBox(parentWin, {
      type: 'info',
      title: 'GPU 原生加速环境检测',
      message: '检测通过！当前电脑支持 GPU 原生加速',
      detail: `${detail}\n\n切换为 GPU 模式后将重启 SirenPet 生效。`,
      buttons: ['切换到 GPU 并重启', '取消'],
      defaultId: 0,
      cancelId: 1,
      noLink: true,
    });
    if (res.response !== 0) return;
    updateConfigSection('tts', { provider: 'gpt_sovits', device: 'gpu' });
    relaunchApp('switch-tts-gpu');
    return;
  }

  if (alreadyGpu) {
    const res = await dialog.showMessageBox(parentWin, {
      type: 'warning',
      title: 'GPU 原生加速环境检测',
      message: '当前电脑不满足 GPU 原生加速条件，建议切回 CPU 模式',
      detail,
      buttons: ['切换回 CPU 并重启', '取消'],
      defaultId: 0,
      cancelId: 1,
      noLink: true,
    });
    if (res.response === 0) {
      updateConfigSection('tts', { provider: 'genie_onnx', device: 'cpu' });
      relaunchApp('fallback-tts-cpu');
    }
    return;
  }

  const missingOnlyRuntime =
    !probe.gsvDir &&
    probe.gpu &&
    probe.gpu.has_nvidia &&
    probe.gpu.cuda_streaming_supported &&
    probe.hasNativeWeights;

  const buttons = missingOnlyRuntime
    ? ['手动选择运行时目录…', '保持 CPU 模式']
    : ['保持 CPU 模式'];
  const warnRes = await dialog.showMessageBox(parentWin, {
    type: 'warning',
    title: 'GPU 原生加速环境检测',
    message: '当前电脑暂不支持 GPU 原生加速，已保持 CPU 模式',
    detail,
    buttons,
    defaultId: 0,
    cancelId: buttons.length - 1,
    noLink: true,
  });

  if (missingOnlyRuntime && warnRes.response === 0) {
    const picked = await dialog.showOpenDialog(parentWin, {
      title: '选择本地 GPT-SoVITS 运行时根目录（包含 runtime/python.exe）',
      properties: ['openDirectory'],
    });
    if (!picked.canceled && picked.filePaths && picked.filePaths[0]) {
      const chosenDir = picked.filePaths[0];
      const nextGsv = { ...((APP_CONFIG.tts && APP_CONFIG.tts.gpt_sovits) || {}), gsv_dir: chosenDir };
      updateConfigSection('tts', { gpt_sovits: nextGsv });
      await selectGpuMode();
    }
  }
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
    sendCommand({ type: 'tts-ready' });
    await refreshVoices();
    logMain(`[tts] 音色已热切换 -> ${voiceId}`);
  } catch (err) {
    logMain(`[tts] 热切换音色失败 (${voiceId}): ${err.message}`);
  }
}

// （旧版热切换语音引擎/设备入口已简化为右键「语音模式（切换后重启）」：selectCpuMode / selectGpuMode）

function buildPettingMenu() {
  const cfg = APP_CONFIG.petting;
  const toggle = (label, key) => ({
    label, type: 'checkbox', checked: !!cfg[key], enabled: key === 'enabled' || cfg.enabled,
    click: item => updateConfigSection('petting', { [key]: item.checked }),
  });
  return {
    label: '摸头互动',
    submenu: [
      toggle('开启摸头互动', 'enabled'),
      toggle('显示爱心特效', 'hearts'),
      toggle('显示摸头气泡', 'bubble'),
      toggle('播放摸头语音', 'voice'),
      {
        label: '摸头灵敏度', enabled: cfg.enabled,
        submenu: [['低', 'low'], ['正常', 'normal'], ['高', 'high']].map(([label, sensitivity]) => ({
          label, type: 'radio', checked: cfg.sensitivity === sensitivity,
          click: () => updateConfigSection('petting', { sensitivity }),
        })),
      },
    ],
  };
}

function buildQInteractionMenu() {
  function controls(section) {
    const cfg = APP_CONFIG.qInteraction[section];
    const save = (key, value) => updateConfigSection('qInteraction', {
      [section]: { ...APP_CONFIG.qInteraction[section], [key]: value },
    });
    return {
      toggle: (label, key) => ({
        label, type: 'checkbox', checked: !!cfg[key], enabled: key === 'enabled' || key === 'pauseOnHover' || cfg.enabled,
        click: item => save(key, item.checked),
      }),
      choose: (label, key, choices) => ({
        label, enabled: key === 'activity' || cfg.enabled,
        submenu: choices.map(([title, value]) => ({
          label: title, type: 'radio', checked: cfg[key] === value, click: () => save(key, value),
        })),
      }),
    };
  }
  const roam = controls('roaming');
  const random = controls('randomAction');
  const dizzy = controls('dizziness');
  return {
    label: 'Q版互动',
    submenu: [
      { label: '转个圈', click: () => sendCommand({ type: 'q-twirl' }) },
      {
        label: '切换到 Q 版时旋转登场',
        type: 'checkbox',
        checked: APP_CONFIG.qInteraction.spinOnEnter !== false,
        click: item => updateConfigSection('qInteraction', { spinOnEnter: item.checked }),
      },
      { type: 'separator' },
      { label: '自由活动', submenu: [
        roam.toggle('开启自由活动', 'enabled'),
        roam.toggle('左右散步', 'walk'),
        roam.toggle('允许跑步', 'allowRun'),
        roam.toggle('自动转向', 'autoTurn'),
        roam.toggle('鼠标悬停时暂停', 'pauseOnHover'),
        roam.choose('活动范围', 'area', [['当前屏幕', 'screen'], ['原点附近（左右 300 像素）', 'near']]),
        roam.choose('活跃程度', 'activity', [['安静（45～120 秒）', 'quiet'], ['正常（8～20 秒）', 'normal'], ['活泼（2～5 秒）', 'active']]),
        { type: 'separator' },
        { label: '设置当前位置为原点', enabled: !chatVisible, click: () => travel.mark() },
        { label: '返回原位', enabled: !chatVisible, click: () => travel.back() },
      ] },
      { label: '随机动作', submenu: [
        random.toggle('开启随机动作', 'enabled'),
        random.toggle('面朝屏幕原地踏步', 'march'),
        random.toggle('随机对话动作（无声）', 'talk'),
        random.toggle('左右张望', 'look'),
        random.toggle('原地转圈', 'spin'),
        random.toggle('战斗动作', 'combat'),
      ] },
      { label: '眩晕系统', submenu: [
        dizzy.toggle('开启眩晕系统', 'enabled'),
        dizzy.toggle('左键晃动眩晕', 'shake'),
        dizzy.toggle('中键旋转眩晕', 'rotate'),
        dizzy.toggle('严重眩晕时倒地', 'faint'),
        dizzy.toggle('显示眩晕图标', 'icon'),
        dizzy.toggle('弹出眩晕气泡', 'bubble'),
        dizzy.toggle('播放眩晕语音', 'voice'),
        dizzy.choose('眩晕灵敏度', 'sensitivity', [['低', 'low'], ['正常', 'normal'], ['高', 'high']]),
        { type: 'separator' },
        { label: '立即恢复', click: () => sendCommand({ type: 'recover-dizziness' }) },
      ] },
    ],
  };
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
      label: '设置中心…',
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
    }
    items.push({
      label: '回到待机',
      click: () => {
        sendCommand({ type: 'stop' });
        if (petState.base) sendBase(petState.base);
      },
    });
    if (petState.view === 'q') {
      items.push({
        label: 'Q版快捷动作',
        submenu: [
          { label: '转个圈', click: () => sendCommand({ type: 'q-twirl' }) },
          { label: '立即恢复眩晕', click: () => sendCommand({ type: 'recover-dizziness' }) },
          { type: 'separator' },
          { label: '设置当前位置为原点', enabled: !chatVisible, click: () => travel.mark() },
          { label: '返回原位', enabled: !chatVisible, click: () => travel.back() },
        ],
      });
    }
    items.push({ type: 'separator' });
    items.push({
      label: '视角切换',
      submenu: [
        // 只勾选已经渲染成功的视角，Q 版首次异步加载失败时仍可操作原模型。
        { label: '全身', type: 'radio', checked: petState.view === 'full', click: () => applyView('full') },
        { label: '半身', type: 'radio', checked: petState.view === 'head', click: () => applyView('head') },
        { label: 'Q版', type: 'radio', checked: petState.view === 'q', click: () => applyView('q') },
        { type: 'separator' },
        {
          label: '恢复当前视角大小（' + Math.round(viewScales[petBase.view] * 100) + '% → 100%）',
          enabled: viewScales[petBase.view] !== 1,
          click: () => setViewScale(1),
        },
      ],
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
      label: '语音输入模式',
      submenu: [
        {
          label: '唤醒词持续监听（KWS）',
          type: 'radio',
          checked: voiceInputMode() === 'kws',
          click: () => setVoiceInputMode('kws'),
        },
        {
          label: '免唤醒自由对话（直聊 · VAD）',
          type: 'radio',
          checked: voiceInputMode() === 'vad',
          click: () => setVoiceInputMode('vad'),
        },
        {
          label: `按住热键说话（纯 ASR · ${pttHotkey().label}）`,
          type: 'radio',
          checked: voiceInputMode() === 'ptt',
          click: () => setVoiceInputMode('ptt'),
        },
        {
          label: '关闭语音输入',
          type: 'radio',
          checked: voiceInputMode() === 'off',
          click: () => setVoiceInputMode('off'),
        },
        { type: 'separator' },
        {
          label: `设置说话热键…（当前：${pttHotkey().label}）`,
          click: () => openHotkeyDialog(),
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
    items.push({
      label: '关于与鸣谢',
      click: async () => {
        const version = app.getVersion ? app.getVersion() : '1.1.1';
        const author = {
          name: '全岛饭盒',
          url: 'https://www.douyin.com/user/MS4wLjABAAAA4243tNuLLDr8sFQVHuHFRhs46NVwYyzLnkWGgwgbL9w',
        };
        const credits = [
          { name: 'doro芽儿🌱', url: 'https://v.douyin.com/zWbygadww7s/' },
          { name: 'UU酱', url: 'https://v.douyin.com/t2CfPyDEypA/' },
          { name: '雪飘岩流', url: 'https://v.douyin.com/DohNiPOAM3w/' },
        ];
        const links = [author, ...credits];
        const res = await dialog.showMessageBox(activeDialogParent(), {
          type: 'info',
          title: '关于赛莲桌宠',
          message: `赛莲 AI 桌宠 (SirenPet) v${version}`,
          detail: [
            `作者：${author.name}`,
            '',
            '特别鸣谢 & 喜爱主播推荐（抖音）：',
            ...credits.map((c) => `• ${c.name}`),
            '',
            '点击下方按钮可直达对应抖音主页，感谢每一位陪伴赛莲的王子殿下！',
          ].join('\n'),
          buttons: ['确定', '作者', ...credits.map((c) => c.name)],
          defaultId: 0,
          cancelId: 0,
          noLink: true,
        });
        if (res.response >= 1 && res.response <= links.length) {
          shell.openExternal(links[res.response - 1].url).catch(() => {});
        }
      },
    });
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
  flushViewScales();
  stopDrag();
  closeSplash();
  if (bridge) bridge.close();
  killChild('tts', ttsProcess);
  killChild('kws', kwsProcess);
});
