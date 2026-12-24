'use strict';

/**
 * 聊天前端
 * ---------------------------------------------------------------------------
 * - API / 角色配置从 config/config.json 读取（window.appConfig，由 preload 注入）
 * - 打开面板时把 canvas 冻结成当前像素尺寸并贴到窗口底部，主进程只向上加高
 *   窗口来容纳面板，因此画布尺寸、角色大小和位置都不会变
 * - 请求期间播放 think 动作，回复后播放 talk_start 说话动作
 * - 大模型回复走 SSE 流式：文字边生成边上屏，凑满一句就送本地 TTS
 * - TTS 边合成边播；张嘴 / 闭嘴跟随声音，语音失败时静默跳过，不影响文字聊天
 */
(() => {
  const apiConfig = (window.appConfig && window.appConfig.api) || {};
  const roleplay = (window.appConfig && window.appConfig.roleplay) || {};
  const ttsConfig = (window.appConfig && window.appConfig.tts) || {};
  const audioConfig = (window.appConfig && window.appConfig.audio) || {};
  const emotionConfig = (window.appConfig && window.appConfig.emotion) || {};
  const uiConfig = (window.appConfig && window.appConfig.ui) || {};
  let currentAudioOutputId = String(audioConfig.outputDeviceId || '').trim();

  /** 把 baseUrl 拼成 chat/completions 的完整地址 */
  function resolveEndpoint(baseUrl) {
    const base = String(baseUrl || '').trim().replace(/\/+$/, '');
    if (!base) return '';
    if (/\/chat\/completions$/i.test(base)) return base;
    if (/\/v1$/i.test(base)) return `${base}/chat/completions`;
    return `${base}/v1/chat/completions`;
  }

  const DEFAULT_FALLBACK_PROMPT =
    '你现在是赛莲（Siren）。请用简短、活泼、带语气词的口吻回复，绝对不要承认自己是AI。';
  const SPEECH_STYLE_PROMPTS = {
    default: '',
    short:
      '【当前语言风格：精简短句】请优先使用简短轻快的口语短句回复，每次尽量控制在 10～25 字以内，直接回应重点，方便语音快速播报。',
    balanced:
      '【当前语言风格：自然日常】请使用自然亲切的日常口语回复，每次约 20～45 字，节奏舒缓、有来有回。',
    detailed:
      '【当前语言风格：温柔详聊】请用温柔细腻的陪伴口吻适当展开回复，每次约 45～90 字，多表达关心、情绪与画面感。',
    classical:
      '【当前语言风格：文言简短】请改用雅致简短的浅近文言文回复，每次控制在 12～30 字以内，古风清丽、朗朗上口，避免生僻难读字，严禁夹杂现代网络梗、动作描写或 emoji，仍保持角色性格与称呼。',
  };

  /** 用户称呼与人设：来自 config/config.json 的 roleplay */
  let currentBaseSystemPrompt = roleplay.systemPrompt || DEFAULT_FALLBACK_PROMPT;
  let currentSpeechStyle = String(roleplay.speechStyle || 'default').trim().toLowerCase();
  let currentSpeechStyleCustom = String(roleplay.speechStyleCustom || '').trim();
  const userName = roleplay.userName || '指挥官';

  const BASE_SPECIAL_PEOPLE_PROMPT = [
    '【心里很喜欢的几位特别的人（仅在对方提起相关名字、询问创作者或推荐主播时自然聊起，平时不要生硬主动提及）】',
    '- doro芽儿（男主播，称呼用“他”）：非常温柔耐心的《胜利女神》帮帮主播，声音暖暖的很好听，他总是细心带萌新度过新手期，还会剪辑特别好看的妮姬视频，让人觉得很安心。',
    '- UU酱（女主播，称呼用“她”）：主打《胜利女神》「迷失之地」的活泼主播，她元气满满又一直在认真努力地学习钻研游戏，看她直播总是热热闹闹的很开心。',
    '- 雪飘岩流（男主播，称呼用“他”）：非常厉害的《胜利女神》技术主播，目前主玩手机移动端，整体游戏理解和技术都很强，懂配队、懂机制和操作，实战推图特别厉害，是值得信赖的技术大神。',
    '- 全岛饭盒（男生，称呼用“他”）：亲手把你带到屏幕前陪伴大家的创作者，虽然他平时有点懒、还有点拖延症，但你心里其实非常喜欢也很感谢他，提起他时可以带着一点温柔的小吐槽和偏爱。',
    '- 以上四位都是你非常喜欢的人，聊到他们时语气要真诚、开心又亲切，并注意用对“他/她”。',
  ].join('\n');

  function buildSystemPrompt(nameForUser) {
    const parts = [currentBaseSystemPrompt || DEFAULT_FALLBACK_PROMPT, BASE_SPECIAL_PEOPLE_PROMPT];
    const stylePrompt = SPEECH_STYLE_PROMPTS[currentSpeechStyle] || '';
    if (stylePrompt) parts.push(stylePrompt);
    if (currentSpeechStyleCustom) {
      parts.push(`【额外语言风格要求】${currentSpeechStyleCustom}`);
    }
    parts.push(`注意：你平时称呼我为“${nameForUser || '指挥官'}”。`);
    return parts.join('\n');
  }

  const CONFIG = {
    // ---- 来自 config/config.json: api ----
    apiUrl: resolveEndpoint(apiConfig.baseUrl),
    apiKey: apiConfig.apiKey || '',
    model: apiConfig.model || '',

    // ---- 以下按需调整 ----
    temperature: 0.85,
    maxTokens: 400,
    extraHeaders: {},

    // ---- 来自 config/config.json: roleplay ----
    name: roleplay.name || '赛莲',
    userName,
    // 头像：优先 config.model.avatar，否则用模型目录里的 _icon.png
    avatar:
      (window.appConfig && window.appConfig.model && window.appConfig.model.avatar) ||
      'assets/model/_icon.png',
    // systemPrompt 末尾自动追加称呼，保证模型知道该怎么叫用户
    systemPrompt: buildSystemPrompt(userName),

    // 滑动窗口：只保留最近 10 轮（20 条 user/assistant），更早的提炼成日记
    historyLimit: 20,

    // ---- 长期记忆 ----
    memory: {
      // 注入 systemPrompt 的最近天数
      recentDays: 3,
      // 每天日记的大致字数
      diaryTargetChars: 100,
      // 截断后延迟一小会儿再总结，让一轮问答的消息凑成一批
      summaryDebounceMs: 1200,
      // 总结请求超时，避免后台任务一直挂着
      summaryTimeoutMs: 20000,
    },

    // ---- 来自 config/config.json: ui ----
    ui: {
      autoShowChat: uiConfig.autoShowChat !== false,
      // 语音助手说“再见”后，是否自动收起聊天框
      autoHideChat: !!uiConfig.autoHideChat,
      // 用户手动关闭后，语音消息 / 唤醒问候是否还允许强行弹窗
      respectManualHide: uiConfig.respectManualHide !== false,
      // 是否在赛莲消息气泡角落显示情绪小徽标（默认关闭，右键菜单可实时开关）
      showEmotionBadge: uiConfig.showEmotionBadge === true,
      // 聊天框隐藏时是否在赛莲头顶显示回话小气泡（仅显示赛莲回话，TTS 播完 0.5s 后消失）
      replyBubble: uiConfig.replyBubble !== false,
      // 气泡与对话字体：default（默认） / playful（俏皮） / cute（可爱）
      bubbleFont: String(uiConfig.bubbleFont || 'cute').trim().toLowerCase(),
    },

    // ---- 来自 config/config.json: emotion ----
    emotion: {
      // true：按大模型回复开头的情绪标签切换音色；false：固定使用 defaultEmotion
      enabled: emotionConfig.enabled === true,
      defaultEmotion: emotionConfig.default || 'happy',
      // { happy: { path, prompt_text }, sad: {...}, angry: {...}, neutral: {...} }
      refAudio: emotionConfig.ref_audio || {},
    },

    // 聊天面板固定尺寸（主进程按它给窗口留出空间）
    panelWidth: 420,
    panelHeight: 360,

    // 动作候选名：按顺序找模型里存在的第一个
    thinkAnimations: ['think', 'thinking', 'wait'],
    talkAnimations: ['talk_start', 'talk', 'speak'],
    talkEndAnimations: ['talk_end'],

    // ---- 本地语音合成（GPT-SoVITS，配置见 config/config.json 的 tts） ----
    tts: {
      url: ttsConfig.url || 'http://127.0.0.1:9880/tts',
      textLang: ttsConfig.text_lang || 'zh',
      // 参考音频绝对路径，注意 JSON 里用正斜杠
      refAudioPath: ttsConfig.ref_audio_path || '',
      promptText: ttsConfig.prompt_text || '',
      promptLang: ttsConfig.prompt_lang || 'zh',
      splitMethod: ttsConfig.text_split_method || 'cut5',
      // 超过这个长度就截断，避免长文本把本地接口拖死
      maxChars: Number(ttsConfig.max_chars) > 0 ? Number(ttsConfig.max_chars) : 200,
      // 首次出声前的预缓冲提前量（毫秒）：留足 260ms 防 3060/3060Ti 在游戏+直播负载下 GPU 抖动断顿
      streamLeadMs: 260,
      // 流式中途欠载时的补偿提前量（毫秒）：吸收后续块抖动，避免一顿一顿
      streamResumeLeadMs: 180,
      // 自适应防卡顿上限（毫秒）：同一会话发生欠载时自动抬高缓冲，保整句丝滑
      streamAdaptiveMaxLeadMs: 420,
      // 聚合至少多少毫秒 PCM 再建一个 AudioBufferSourceNode，消除碎包与频繁调度断顿
      streamMinChunkMs: 220,
      // 渐进式切句参数：首段 6~8 字起切、18 字软上限，后续段逐步放宽保韵律
      firstChunkMinChars: 6,
      firstChunkWeakChars: 8,
      firstChunkSoftMax: 18,
      firstChunkHardMax: 22,
      minChunkChars: 20,
      // 拆分空闲超时：首块 PCM 前允许较长推理等待（25s），音频开始流动后收紧为 12s
      firstChunkTimeoutMs: 25000,
      chunkIdleTimeoutMs: 12000,
      sampleRate: 32000,
    },
  };

  const host = window.petHost || null;
  const el = {
    chat: document.getElementById('chat'),
    log: document.getElementById('chat-log'),
    form: document.getElementById('chat-form'),
    input: document.getElementById('chat-text'),
    send: document.getElementById('chat-send'),
    close: document.getElementById('chat-close'),
    clear: document.getElementById('chat-clear'),
    canvas: document.getElementById('pet'),
    avatar: document.getElementById('chat-avatar'),
    avatarImg: document.getElementById('chat-avatar-img'),
    name: document.getElementById('chat-name'),
  };

  const useStandaloneChat = !!(host && typeof host.pushChatPanelEvent === 'function');
  let nextPanelNodeId = 1;
  function pushPanel(ev) {
    if (useStandaloneChat) host.pushChatPanelEvent(ev);
  }
  if (useStandaloneChat && el.chat) {
    el.chat.style.display = 'none';
  }

  let replyBubbleTimer = 0;
  let replyBubbleShown = false;

  function canShowReplyBubble() {
    return !!(host && typeof host.pushReplyBubble === 'function' && CONFIG.ui.replyBubble && !visible);
  }
  function clearReplyBubbleTimer() {
    if (replyBubbleTimer) {
      clearTimeout(replyBubbleTimer);
      replyBubbleTimer = 0;
    }
  }
  function showReplyBubbleThinking() {
    clearReplyBubbleTimer();
    if (!canShowReplyBubble()) return;
    replyBubbleShown = true;
    host.pushReplyBubble({ type: 'thinking' });
  }
  function updateReplyBubbleText(text, emotion = null) {
    clearReplyBubbleTimer();
    if (!canShowReplyBubble()) return;
    const t = String(text || '').trim();
    if (!t) return;
    replyBubbleShown = true;
    host.pushReplyBubble({ type: 'text', text: t, emotion: emotion || '' });
  }
  function hideReplyBubbleNow() {
    clearReplyBubbleTimer();
    if (!replyBubbleShown) return;
    replyBubbleShown = false;
    host?.pushReplyBubble?.({ type: 'hide' });
  }
  function scheduleHideReplyBubble(delayMs = 500) {
    clearReplyBubbleTimer();
    if (!replyBubbleShown) return;
    replyBubbleTimer = setTimeout(() => {
      replyBubbleTimer = 0;
      replyBubbleShown = false;
      host?.pushReplyBubble?.({ type: 'hide' });
    }, Math.max(0, delayMs));
  }

  function applyBubbleFont(font) {
    const f = ['default', 'playful', 'cute'].includes(font) ? font : 'cute';
    CONFIG.ui.bubbleFont = f;
    if (f === 'playful' || f === 'cute') document.documentElement.dataset.bubbleFont = f;
    else document.documentElement.removeAttribute('data-bubble-font');
    pushPanel({ type: 'meta', bubbleFont: f });
    host?.pushReplyBubble?.({ type: 'font', font: f });
  }

  // 角色名 / 头像跟随 config/config.json 的 roleplay.name
  if (el.name) el.name.textContent = CONFIG.name;
  pushPanel({
    type: 'meta',
    name: CONFIG.name,
    avatar: CONFIG.avatar,
    showEmotionBadge: !!CONFIG.ui.showEmotionBadge,
    bubbleFont: CONFIG.ui.bubbleFont,
  });
  applyBubbleFont(CONFIG.ui.bubbleFont);
  if (el.avatar) {
    if (el.avatarImg) {
      el.avatarImg.alt = CONFIG.name;
      if (CONFIG.avatar) el.avatarImg.src = CONFIG.avatar;
      // 图片加载失败时退回名字首字，不至于出现破图
      el.avatarImg.addEventListener(
        'error',
        () => {
          el.avatarImg.remove();
          el.avatar.textContent = CONFIG.name.trim().charAt(0) || 'S';
        },
        { once: true }
      );
    } else {
      el.avatar.textContent = CONFIG.name.trim().charAt(0) || 'S';
    }
  }

  /** @type {{role: 'system'|'user'|'assistant', content: string}[]} */
  const history = [{ role: 'system', content: CONFIG.systemPrompt }];

  // 每条消息的递增序号：用于判断哪些内容已经写进日记，避免重复总结
  const seqOf = new WeakMap();
  // 记录每条 assistant 回复对应的情绪，发给大模型时还原 [情绪] 前缀，防止多轮格式漂移丢括号
  const emotionOf = new WeakMap();
  let historySeq = 0;
  let summarizedSeq = 0;

  function pushHistory(role, content, emotion = null) {
    const message = { role, content };
    history.push(message);
    seqOf.set(message, ++historySeq);
    if (role === 'assistant' && emotion) emotionOf.set(message, emotion);
    return message;
  }

  let visible = false;
  let busy = false;
  // 每次用户输入递增；旧的回复流发现序号变了就不再启动语音
  let interactionSeq = 0;
  let greeted = false;
  // 用户主动隐藏聊天框（区别于 autoHideChat 的程序自动收起）
  let userHidden = false;
  // autoHideChat 触发的自动收起；下一次 event:"wake" 时允许重新展开
  let autoHidden = false;
  // 上一轮大模型还没返回时收到的消息先排队，避免语音多轮被静默丢弃
  const pendingMessages = [];
  const MAX_PENDING_MESSAGES = 3;

  // 面板 / 画布状态
  let frozenCanvas = null;
  let visibilityToken = 0;

  // =========================================================================
  // 画布冻结：窗口向四周扩展时，canvas 保持原像素尺寸、水平居中并贴底
  // =========================================================================
  function freezeCanvas() {
    if (!el.canvas || frozenCanvas) return;
    const rect = el.canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;

    frozenCanvas = true;
    el.canvas.style.position = 'fixed';
    el.canvas.style.left = '50%';
    el.canvas.style.top = 'auto';
    el.canvas.style.bottom = '0';
    el.canvas.style.transform = 'translateX(-50%)';
    el.canvas.style.width = `${rect.width}px`;
    el.canvas.style.height = `${rect.height}px`;
    // 面板 bottom 依赖这个变量，保证正好浮在头顶上方
    document.documentElement.style.setProperty('--pet-h', `${rect.height}px`);
    // 强制同步一次样式/布局，确保固定定位在窗口 resize 之前就已经生效
    void el.canvas.offsetWidth;
  }

  // 主进程统一计算角色和聊天面板尺寸。窗口宽度不变时画布也可能变化。
  if (host && host.onCommand) {
    host.onCommand((cmd) => {
      if (cmd?.type !== 'pet-layout' || !visible || !frozenCanvas) return;
      el.canvas.style.width = cmd.width + 'px';
      el.canvas.style.height = cmd.height + 'px';
      document.documentElement.style.setProperty('--pet-h', cmd.height + 'px');
      el.chat.style.maxHeight = Math.max(120, cmd.granted - 8) + 'px';
    });
  }

  function unfreezeCanvas() {
    document.documentElement.style.removeProperty('--pet-h');
    el.chat.style.maxHeight = '';
    if (!frozenCanvas) return;
    frozenCanvas = null;
    if (el.canvas) el.canvas.removeAttribute('style');
  }

  /** 请求主进程撑出面板所需的空间，空间不够时压回面板高度 */
  async function requestSpace(panelH) {
    if (!host || !host.setChatVisible) return { granted: 0, resized: false };
    const h = Math.max(120, Math.ceil(panelH) || 200);
    let result = null;
    try {
      result = await host.setChatVisible(true, CONFIG.panelWidth, h);
    } catch {
      return { granted: 0, resized: false };
    }
    const granted = Number(result && result.granted) || 0;
    const resized = !!(result && result.resized);
    return { granted, resized };
  }

  /** 等下一次 window resize（主进程真实改完窗口尺寸后才会触发），带超时兜底 */
  function createResizeWaiter(timeoutMs) {
    let settled = false;
    let timer = 0;
    let resolveFn = () => {};
    const promise = new Promise((resolve) => {
      resolveFn = resolve;
    });
    const finish = () => {
      if (settled) return;
      settled = true;
      window.removeEventListener('resize', finish);
      clearTimeout(timer);
      resolveFn();
    };
    window.addEventListener('resize', finish);
    timer = setTimeout(finish, timeoutMs);
    return { promise, cancel: finish };
  }

  /** 等待浏览器完成一帧（rAF 回调发生在这一帧绘制之前） */
  function onceFrame() {
    return new Promise((resolve) => requestAnimationFrame(resolve));
  }

  function wait(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  // =========================================================================
  // 角色动画
  // =========================================================================
  function petReady() {
    try {
      return !!(window.pet && window.pet.state && window.pet.state().ready);
    } catch {
      return false;
    }
  }

  /** 按顺序尝试播放第一个可用的动画，返回实际播放的名字 */
  function playFirst(names, opts) {
    if (!petReady()) return null;
    for (const name of names) {
      try {
        const result = window.pet.play(name, opts);
        if (result && result.ok) return result.name;
      } catch {
        /* 忽略单个候选的失败，继续试下一个 */
      }
    }
    return null;
  }

  function stopPet() {
    if (window.pet) window.pet.stop();
  }

  // 说话结束后按情绪做表情：普通难过用 angry 的克制表情，
  // 只有回复里明确出现“哭”等强悲伤词时才用 cry；生气用 rage 更明显。
  const AFTER_SPEAK_ANIMATIONS = {
    happy: ['delight'],
    sad: ['angry'],
    angry: ['rage'],
    neutral: [],
  };
  const CRY_KEYWORDS = ['哭', '眼泪', '泪流', '呜咽', '想哭', '大哭'];

  function afterSpeakCandidates(emotion, text) {
    if (emotion === 'sad') {
      const value = String(text || '');
      if (CRY_KEYWORDS.some((word) => value.includes(word))) return ['cry'];
    }
    return AFTER_SPEAK_ANIMATIONS[emotion] || [];
  }
  const TALK_END_DELAY_MS = 400;
  const AFTER_SPEAK_MS = 1200;

  let talkEndTimer = 0;
  let afterSpeakTimer = 0;
  let idleFallbackTimer = 0;
  let autoHideTimer = 0;

  function clearAutoHideTimer() {
    if (autoHideTimer) {
      clearTimeout(autoHideTimer);
      autoHideTimer = 0;
    }
  }

  function clearExpressionTimers() {
    if (talkEndTimer) {
      clearTimeout(talkEndTimer);
      talkEndTimer = 0;
    }
    if (afterSpeakTimer) {
      clearTimeout(afterSpeakTimer);
      afterSpeakTimer = 0;
    }
    if (idleFallbackTimer) {
      clearTimeout(idleFallbackTimer);
      idleFallbackTimer = 0;
    }
  }

  /** 开始思考：循环 think */
  function startThinking() {
    clearExpressionTimers();
    const name = playFirst(CONFIG.thinkAnimations, { loop: true });
    if (name) console.log('[anim] thinking ->', name);
  }

  /** 说话结束：talk_end -> 延迟 -> 本句情绪表情 */
  function finishTalking(session) {
    clearExpressionTimers();

    const talkEnd = playFirst(CONFIG.talkEndAnimations);
    if (talkEnd) console.log('[anim] talk_end ->', talkEnd);
    else stopPet();

    // 唤醒/告别没有情绪标签，afterSpeak 为空，不会额外做表情；
    // 声纹拒绝带 angry，会自动走 rage
    const candidates = session.afterSpeak || [];
    if (!candidates.length) return;

    talkEndTimer = setTimeout(() => {
      talkEndTimer = 0;
      if (voiceSession) return; // 已经开始下一句语音
      const name = playFirst(candidates, { loop: false });
      if (!name) return;
      console.log('[anim] after_speak ->', name);
      afterSpeakTimer = setTimeout(() => {
        afterSpeakTimer = 0;
        if (!voiceSession) stopPet();
      }, AFTER_SPEAK_MS);
    }, TALK_END_DELAY_MS);
  }

  // =========================================================================
  // 语音：本地 GPT-SoVITS 流式合成（streaming_mode=1）
  // 返回的是「单个 WAV 头 + 逐句到达的 PCM」，这里边收边用 Web Audio 排期播放
  // =========================================================================
  let audioCtx = null;
  /** 当前语音会话；null 表示不在播报 */
  let voiceSession = null;
  let chunker = null;
  import('./speech-chunker.js')
    .then((mod) => {
      chunker = mod;
    })
    .catch((err) => console.warn('[speech-chunker] 加载失败，使用内置回退:', err));
  const presets = new Map();
  let pickDialogue;
  const presetPlaying = () => [...presets.values()].some(voice => voice.playing);
  if (window.pet) window.pet.chatBusy = () => busy || !!voiceSession || (isSpeaking && !presetPlaying());
  if (window.pet) {
    window.pet.chatVisible = () => visible;
    window.pet.chatActive = () => busy || !!voiceSession;
  }
  if (host && window.pet) {
    let ready = false;
    let configurePresets;
    let presetConfig = window.appConfig || {};
    let dizzy = window.appConfig?.qInteraction?.dizziness;
    let petting = window.appConfig?.petting;
    let ui = window.appConfig?.ui || {};
    let warmQueue = Promise.resolve();
    let revision = 0;
    function syncVoices() {
      const turn = ++revision;
      const enabled = {
        dialogue: true,
        dizziness: dizzy?.enabled && dizzy.voice,
        petting: petting?.enabled && petting.voice,
        face: ui.clickVoice !== false && ui.faceClick !== false,
        chest: ui.clickVoice !== false && ui.collarClick !== false,
      };
      for (const [group, voice] of presets) {
        if (!ready || !enabled[group]) voice.clear();
      }
      // 本地模型串行推理。首次运行时逐组提交，给实时对话和试听留出机会。
      if (!ready) return;
      warmQueue = warmQueue.then(async () => {
        for (const [group, voice] of presets) {
          if (turn !== revision) return;
          if (enabled[group]) await voice.warm();
        }
      }).catch(err => console.warn('[预设语音] 加载失败', err));
    }
    host.onCommand((cmd) => {
      if (cmd?.type !== 'tts-ready') return;
      ready = true;
      syncVoices();
    });
    host.onConfigUpdated((cfg) => {
      let dirty = false;
      if (cfg.changed === 'tts') {
        ready = false;
        dirty = true;
      }
      if ((cfg.changed === 'qInteraction' || cfg.changed === 'settings') && cfg.qInteraction?.dizziness) {
        dizzy = cfg.qInteraction.dizziness;
        dirty = true;
      }
      if ((cfg.changed === 'petting' || cfg.changed === 'settings') && cfg.petting) {
        petting = cfg.petting;
        dirty = true;
      }
      if ((cfg.changed === 'ui' || cfg.changed === 'settings') && cfg.ui) {
        ui = cfg.ui;
        dirty = true;
      }
      if (cfg.changed === 'settings') {
        presetConfig = { ...presetConfig, ...cfg };
        configurePresets?.();
        dirty = true;
      }
      if (dirty) syncVoices();
    });
    Promise.all([
      import('./qpet-interaction/voice.js'), import('./voice-presets.js'),
    ]).then(([{ createPresetVoice }, { presetGroups, createPicker, triggers }]) => {
      const common = { tts: CONFIG.tts, parseWavHeader, getContext: ensureAudioContext, reportSpeaking };
      const signatures = new Map();
      configurePresets = () => {
        for (const spec of presetGroups(presetConfig)) {
          const { group } = spec;
          const signature = JSON.stringify(spec);
          if (signatures.get(group) === signature) continue;
          signatures.set(group, signature);
          presets.get(group)?.clear();
          if (group === 'dialogue') {
            const pick = createPicker([spec]);
            pickDialogue = event => Object.hasOwn(triggers.dialogue, event) ? pick('dialogue', event) : undefined;
          }
          const voice = createPresetVoice({ ...common, ...spec,
            busy: () => window.pet.chatBusy() || [...presets.values()].some(other => other !== voice && other.playing) });
          presets.set(group, voice);
          if (group !== 'dialogue') window.pet[(group === 'dizziness' ? 'dizzy' : group) + 'Voice'] = voice;
        }
      };
      configurePresets();
      syncVoices();
    }).catch(err => console.warn('[互动语音] 加载失败', err));
  }
  /** 真实播报状态：回声保护 / 主进程 /state 都以它为准 */
  let isSpeaking = false;

  /**
   * 通知主进程当前是否在播放 TTS。
   * Python 语音助手轮询 /state 的 speaking 字段，在赛莲说话期间丢掉麦克风输入，
   * 避免把自己的播报当成用户说话再录一遍（半双工回声保护）。
   * forceStopVoice() 会无条件把 isSpeaking 置 false，让麦克风立刻恢复。
   */
  function reportSpeaking(value) {
    isSpeaking = !!value;
    if (host && host.reportState) host.reportState({ speaking: isSpeaking });
  }

  /** 去掉表演用的括号内容（圆括号 / 方括号，全角 / 半角），只用于语音合成 */
  function stripParenthetical(text) {
    const re = /（[^（）]*）|\([^()]*\)|【[^【】]*】|\[[^\[\]]*\]/g;
    let clean = String(text || '');
    let prev;
    // 循环处理嵌套括号：由内向外一层层剥掉
    do {
      prev = clean;
      clean = clean.replace(re, ' ');
    } while (clean !== prev);
    // 兜底：清掉不配对的残留括号
    return clean.replace(/[（）()【】\[\]]/g, ' ');
  }

  /** 剥离正文中间偶尔重复冒出的情绪标签，只用于展示与落库 */
  function stripInlineEmotionTags(text) {
    return String(text || '').replace(/[\[【(（]\s*(开心|难过|生气|平静)\s*[\]】)）]\s*/g, '');
  }

  /** 仅用于 TTS 朗读的英文专名转中文读音，避免 text_lang=zh 时吞英文导致串出参考情绪 wav */
  function normalizeForTts(text) {
    return String(text || '')
      .replace(/\bdoro\b|doro(?=[芽亚雅])/gi, '多洛')
      .replace(/\bUU\b|UU(?=酱)/gi, '悠悠')
      .replace(/\bNIKKE\b/gi, '妮姬')
      .replace(/\bSiren\b/gi, '赛莲');
  }

  /** 截断到 maxChars 以内，尽量在标点处断句 */
  function limitSpeech(text) {
    const clean = normalizeForTts(text)
      .replace(/\s+/g, ' ')
      .trim();
    const max = CONFIG.tts.maxChars;
    if (clean.length <= max) return clean;

    const cut = clean.slice(0, max);
    const lastPunct = Math.max(
      cut.lastIndexOf('。'),
      cut.lastIndexOf('！'),
      cut.lastIndexOf('？'),
      cut.lastIndexOf('，'),
      cut.lastIndexOf('…')
    );
    return lastPunct >= max * 0.6 ? cut.slice(0, lastPunct + 1) : cut;
  }

  async function applyAudioOutputDevice(ctx, deviceId) {
    if (!ctx || typeof ctx.setSinkId !== 'function') return;
    const target = String(deviceId || '').trim();
    try {
      await ctx.setSinkId(target);
    } catch (err) {
      console.warn(`[audio] 切换播放设备失败 (${target || 'default'})，回退系统默认:`, err);
      if (target) {
        try {
          await ctx.setSinkId('');
        } catch {
          /* 忽略 */
        }
      }
    }
  }

  /** 按 WAV 头里的采样率创建播放上下文，避免重采样 */
  function ensureAudioContext(sampleRate) {
    if (!audioCtx) {
      audioCtx = new AudioContext({ sampleRate: sampleRate || CONFIG.tts.sampleRate });
      if (currentAudioOutputId) {
        applyAudioOutputDevice(audioCtx, currentAudioOutputId);
      }
    }
    if (audioCtx.state === 'suspended') {
      audioCtx.resume().catch(() => {});
    }
    return audioCtx;
  }

  function readAscii(bytes, start, end) {
    let s = '';
    for (let i = start; i < end; i++) s += String.fromCharCode(bytes[i]);
    return s;
  }

  function readU16(bytes, at) {
    return bytes[at] | (bytes[at + 1] << 8);
  }

  function readU32(bytes, at) {
    return (bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16) | (bytes[at + 3] << 24)) >>> 0;
  }

  /**
   * 解析 WAV 头，返回 { format, headerLength }。
   * 流式返回时 data 段的长度写的是 0，所以这里只找 PCM 起点，不看长度。
   * 数据还不够解析时返回 null，由调用方继续攒。
   */
  function parseWavHeader(bytes) {
    if (bytes.length < 12) return null;
    if (readAscii(bytes, 0, 4) !== 'RIFF' || readAscii(bytes, 8, 12) !== 'WAVE') {
      throw new Error('TTS 返回的不是 WAV');
    }

    let pos = 12;
    let format = null;
    while (pos + 8 <= bytes.length) {
      const id = readAscii(bytes, pos, pos + 4);
      const size = readU32(bytes, pos + 4);
      const body = pos + 8;

      if (id === 'fmt ') {
        if (bytes.length < body + 16) return null;
        format = {
          audioFormat: readU16(bytes, body),
          channels: readU16(bytes, body + 2),
          sampleRate: readU32(bytes, body + 4),
          bitsPerSample: readU16(bytes, body + 14),
        };
      } else if (id === 'data') {
        if (!format) return null;
        if (format.audioFormat !== 1 || format.bitsPerSample !== 16) {
          throw new Error('只支持 16bit PCM 音频');
        }
        return { format, headerLength: body };
      }

      if (size === 0 || body + size > bytes.length) return null;
      pos = body + size + (size & 1);
    }
    return null;
  }

  function concatBytes(a, b) {
    if (!a.length) return b;
    const out = new Uint8Array(a.length + b.length);
    out.set(a, 0);
    out.set(b, a.length);
    return out;
  }

  /**
   * 第二道保险：以最后一块已排期音频的结束时间 + 2 秒为界。
   * 到点无论 onended 是否触发，直接强制停止，避免状态卡死。
   */
  function armDurationWatch(session) {
    if (!session || !session.active || !audioCtx) return;
    clearTimeout(session.durationTimer);
    const endMs = Math.max(0, (session.nextTime - audioCtx.currentTime) * 1000);
    session.durationTimer = setTimeout(() => {
      if (session.active && voiceSession === session) {
        console.warn('[voice] duration watchdog 触发，强制停止');
        forceStopVoice('duration-timeout');
      }
    }, endMs + 2000);
  }

  /** 张嘴：只在真正有音频要播放时调用 */
  function startMouth(session) {
    if (!session || !session.active || voiceSession !== session) return;
    if (session.talking) return;
    session.talking = true;
    const name = playFirst(CONFIG.talkAnimations, { loop: true });
    if (name) console.log('[anim] talk_start ->', name);
  }

  /** 闭嘴：句间空窗只停动作，不结束整个语音会话 */
  function stopMouth(session) {
    if (!session || voiceSession !== session) return;
    clearTimeout(session.talkTimer);
    session.talkTimer = 0;
    if (!session.talking) return;
    session.talking = false;
    const talkEnd = playFirst(CONFIG.talkEndAnimations);
    if (!talkEnd) stopPet();
  }

  /** PCM 转 AudioBuffer 并按音频时钟排期；返回不足一帧或未达聚合阈值的残余字节 */
  function pushPcm(session, bytes, format, flush = false) {
    if (!session.active || voiceSession !== session) return new Uint8Array(0);

    const frameBytes = format.channels * 2; // 16bit
    const minFrames = flush
      ? 1
      : Math.max(1, Math.floor((format.sampleRate * CONFIG.tts.streamMinChunkMs) / 1000));
    const frames = Math.floor(bytes.length / frameBytes);
    if (frames < minFrames) return bytes; // 还没攒够一块（或不足一帧），留到下一块一起播

    const used = frames * frameBytes;
    const ctx = audioCtx;
    const buffer = ctx.createBuffer(format.channels, frames, format.sampleRate);
    const view = new DataView(bytes.buffer, bytes.byteOffset, used);

    for (let ch = 0; ch < format.channels; ch++) {
      const data = buffer.getChannelData(ch);
      let offset = ch * 2;
      for (let i = 0; i < frames; i++, offset += frameBytes) {
        data[i] = view.getInt16(offset, true) / 32768;
      }
    }

    // 首包留 streamLeadMs 预缓冲；中途若发生欠载则自适应抬高缓冲，避免 3060 Ti 负载抖动导致一顿一顿
    const wasEmpty = session.sources.size === 0;
    const isUnderrun = wasEmpty && session.started;
    if (isUnderrun) {
      session.underruns = (session.underruns || 0) + 1;
    }
    const adaptiveBoost = Math.min(
      Math.max(0, (CONFIG.tts.streamAdaptiveMaxLeadMs || 420) - CONFIG.tts.streamResumeLeadMs),
      (session.underruns || 0) * 120
    );
    const leadMs = wasEmpty
      ? (session.started ? CONFIG.tts.streamResumeLeadMs + adaptiveBoost : CONFIG.tts.streamLeadMs)
      : CONFIG.tts.streamResumeLeadMs;
    const leadSec = leadMs / 1000;
    const startAt = Math.max(ctx.currentTime + leadSec, session.nextTime);
    session.nextTime = startAt + buffer.duration;

    // 排期前队列为空，说明这是「第一块」或「空窗后的新一块」：
    // 等到音频真正开始的那一刻再重新张嘴。
    const needMouth = session.sources.size === 0;

    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(ctx.destination);
    session.sources.add(source);
    source.onended = () => {
      session.sources.delete(source);
      if (session.sources.size) return; // 还有已排期的音频，嘴继续动

      // 这一段播完了：重置时长看门狗，避免句间空窗被误杀
      clearTimeout(session.durationTimer);
      session.durationTimer = 0;

      if (session.inputDone && !session.pumping && !session.queue.length) {
        finishVoice(session);
      } else {
        // 整个会话还没结束，只是暂时没声音：立刻闭嘴
        stopMouth(session);
      }
    };
    source.start(startAt);

    if (!session.started) {
      session.started = true;
      reportSpeaking(true);
    }

    if (needMouth) {
      const delay = Math.max(0, (startAt - ctx.currentTime) * 1000);
      clearTimeout(session.talkTimer);
      session.talkTimer = setTimeout(() => {
        if (voiceSession !== session || !session.active) return;
        startMouth(session);
      }, delay);
    }

    armDurationWatch(session);
    return bytes.subarray(used);
  }

  /** 正常播完：释放会话、解锁麦克风、收尾动作 */
  function finishVoice(session) {
    if (!session || voiceSession !== session) return;

    voiceSession = null;
    session.active = false;
    session.talking = false;
    session.inputDone = true;
    session.queue.length = 0;

    clearTimeout(session.watchdogTimer);
    clearTimeout(session.durationTimer);
    clearTimeout(session.talkTimer);
    session.watchdogTimer = 0;
    session.durationTimer = 0;
    session.talkTimer = 0;

    reportSpeaking(false);
    // TTS 语音播完 0.5s 后淡出头顶回话气泡
    scheduleHideReplyBubble(500);

    if (session.started) finishTalking(session);
    else stopPet();

    // 最后兜底：就算 talk_end / after_speak 没按预期结束，也必须回到 idle
    if (idleFallbackTimer) clearTimeout(idleFallbackTimer);
    idleFallbackTimer = setTimeout(() => {
      idleFallbackTimer = 0;
      if (!voiceSession && !busy && window.pet?.state().view !== 'q') stopPet();
    }, 1800);

    if (typeof session.onEnd === 'function') {
      const onEnd = session.onEnd;
      session.onEnd = null;
      onEnd();
    }
    drainPendingMessages();
  }

  /**
   * 暴力切断：音频节点、待合成队列、定时器、回声保护、动画，全部立刻复位。
   * 任何新消息 / 打断都可以直接调用，不依赖 onended，也不依赖状态机走完。
   */
  function forceStopVoice(reason = '') {
    for (const voice of presets.values()) voice.stop();
    const session = voiceSession;
    voiceSession = null;

    // 0. 清掉上一轮说话留下的表情 / 收尾定时器
    clearExpressionTimers();

    // 1. 无条件解锁麦克风
    reportSpeaking(false);
    // TTS 语音播完 0.5s 后淡出头顶回话气泡
    scheduleHideReplyBubble(500);

    // 2. 物理掐断音频和合成队列
    if (session) {
      session.active = false;
      session.talking = false;
      session.inputDone = true;
      session.queue.length = 0;

      clearTimeout(session.watchdogTimer);
      clearTimeout(session.durationTimer);
      clearTimeout(session.talkTimer);
      session.watchdogTimer = 0;
      session.durationTimer = 0;
      session.talkTimer = 0;

      try {
        session.abort.abort();
      } catch {
        /* 忽略 */
      }
      if (session.reader) {
        try {
          const pending = session.reader.cancel();
          if (pending && typeof pending.catch === 'function') pending.catch(() => {});
        } catch {
          /* 忽略 */
        }
        session.reader = null;
      }

      for (const source of session.sources) {
        source.onended = null;
        try {
          source.stop();
        } catch {
          /* 已经停了 */
        }
        try {
          source.disconnect();
        } catch {
          /* 已经断开 */
        }
      }
      session.sources.clear();
    }

    // 3. 动作立刻回 idle，不等任何回调
    try {
      if (window.pet) {
        window.pet.stop();
        if (window.pet.state().view !== 'q') window.pet.play('idle');
      }
    } catch {
      /* 动画层不可用时忽略 */
    }

    console.log('[voice] forceStopVoice', reason || '');
  }

  // 情绪标签 -> 音色 key
  const EMOTION_TAG_TO_KEY = { 开心: 'happy', 难过: 'sad', 生气: 'angry', 平静: 'neutral' };
  const EMOTION_KEY_TO_TAG = { happy: '开心', sad: '难过', angry: '生气', neutral: '平静' };

  /** 终端日志：显示这一句识别到的情绪 / 实际使用的音色 / 回复文本 */
  function logEmotion(emotion, text) {
    const preview = String(text || '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 80);
    const suffix = preview ? ` | ${preview}` : '';
    if (!emotion && !CONFIG.emotion.enabled) {
      console.log(`[emotion] [关闭] -> ${CONFIG.emotion.defaultEmotion}${suffix}`);
      return;
    }
    if (!emotion) {
      console.log(`[emotion] [未标记] -> ${CONFIG.emotion.defaultEmotion}${suffix}`);
      return;
    }
    console.log(`[emotion] [${EMOTION_KEY_TO_TAG[emotion] || emotion}] -> ${emotion}${suffix}`);
  }

  /** 开启情绪切换时，要求大模型在回复开头输出情绪标签 */
  function emotionInstruction() {
    if (!CONFIG.emotion.enabled) return '';
    return (
      `\n情绪标记：每次回复必须以 [开心]、[难过]、[生气] 或 [平静] 开头（方括号 [] 绝不能省略，且只在最开头写一次，正文里不要再写），` +
      `例如“[开心]好呀”。标记只用于选择语音语气，不要解释、不要省略、不要去掉方括号写成“平静，……”或“开心，……”。\n` +
      `注意：[生气] 是允许的，用来表现吃醋、着急、被冷落、担心殿下熬夜或不吃饭等轻微小情绪，` +
      `不是真的讨厌殿下；不要因为性格温柔就永远不用 [生气]。\n` +
      `参考：见面/被夸用 [开心]，殿下难过或要离开用 [难过]，殿下不理你、夸别人、熬夜时用 [生气]，` +
      `普通陈述或没听懂用 [平静]。`
    );
  }

  const EMOTION_TAG_WORDS = ['开心', '难过', '生气', '平静'];

  /**
   * 流式版本：情绪标签还没收全时返回 ready=false，先别显示 / 朗读半个标签。
   * 同时兜底模型多轮漂移后漏掉方括号的情况（如“平静，……”“开心：……”），
   * 但只有后面紧跟分隔标点/空白且存在正文时才剥离，不误伤“开心就好”“平静的海面”。
   */
  function parseEmotionPrefix(text, final = false) {
    const value = String(text || '');
    const trimmedStart = value.replace(/^\s+/, '');
    // 模型可能先吐空白 / 换行，等第一个可见字符再判断
    if (!trimmedStart) return { ready: final, emotion: null, text: '' };

    // 1. 标准带括号形式：[平静] / 【开心】 / (难过) / **[平静]**，顺便清掉紧跟的逗号/冒号
    const leadStars = (trimmedStart.match(/^(\*{1,2})/) || ['', ''])[1];
    if (leadStars) {
      const starBracketed = value.match(
        /^\s*(\*{1,2})[\[【(（]\s*(开心|难过|生气|平静)\s*[\]】)）]\1\s*[，,。:：、\s]*/
      );
      if (starBracketed) {
        return {
          ready: true,
          emotion: EMOTION_TAG_TO_KEY[starBracketed[2]] || null,
          text: value.slice(starBracketed[0].length),
        };
      }
      if (!final && trimmedStart.length <= 10 && /^\*{1,2}(?:[\[【(（][^\]】)）]*)?[\]】)）]?\*?$/.test(trimmedStart)) {
        return { ready: false, emotion: null, text: '' };
      }
    }

    const bracketed = value.match(
      /^\s*[\[【(（]\s*(开心|难过|生气|平静)\s*[\]】)）]\s*[，,。:：、\s]*/
    );
    if (bracketed) {
      return {
        ready: true,
        emotion: EMOTION_TAG_TO_KEY[bracketed[1]] || null,
        text: value.slice(bracketed[0].length),
      };
    }

    // 以 [ / 【 / ( 开头但还没读到收尾括号：最多等 10 个字符，避免长文本卡住
    if (/^[\[【(（]/.test(trimmedStart) && !/[\]】)）]/.test(trimmedStart)) {
      if (!final && trimmedStart.length <= 10) {
        return { ready: false, emotion: null, text: '' };
      }
      return { ready: true, emotion: null, text: value };
    }

    // 2. 裸情绪前缀兜底：例如 “平静，王子殿下…” / “开心：好呀” / “平静 王子殿下”
    const bare = value.match(/^\s*(开心|难过|生气|平静)\s*[，,。:：、!！…~\-\s]+\s*([\s\S]*)$/);
    if (bare) {
      if (bare[2].trim()) {
        return {
          ready: true,
          emotion: EMOTION_TAG_TO_KEY[bare[1]] || null,
          text: bare[2],
        };
      }
      // 只收到了 “平静，” 还没收到后面的正文：继续等下一块；如果流已结束则保留原文
      if (!final) return { ready: false, emotion: null, text: '' };
      return { ready: true, emotion: null, text: value };
    }

    // 流式尚未收完裸前缀（例如只收到 “平” 或 “平静”），先等一两个字符再判断
    if (!final && trimmedStart.length <= 4) {
      const maybeBarePrefix = EMOTION_TAG_WORDS.some(
        (word) => word.startsWith(trimmedStart) || (trimmedStart.startsWith(word) && /^\s*$/.test(trimmedStart.slice(word.length)))
      );
      if (maybeBarePrefix) return { ready: false, emotion: null, text: '' };
    }

    return { ready: true, emotion: null, text: value };
  }

  /** 返回文本中最后一个真正句末标点之后的位置（不按省略号…切句，避免切出“呜…”等2字碎片），没有则 -1 */
  function lastSentenceEnd(text) {
    const re = /[。！？!?\n]+/g;
    let end = -1;
    let m;
    while ((m = re.exec(text))) end = m.index + m[0].length;
    return end;
  }

  /** 返回文本中最后一个子句标点（含逗号/分号/句末）之后的位置，用于超长无句号文本防断词 */
  function lastClauseEnd(text) {
    const re = /[，,；;。！？!?\n]+/g;
    let end = -1;
    let m;
    while ((m = re.exec(text))) end = m.index + m[0].length;
    return end;
  }

  /** 首段快切：从左向右找第一个累计可朗读字数 >= minChars 的子句/句末边界 */
  function findFirstQuickCut(text, minChars) {
    const re = /[，,；;。！？!?\n]+/g;
    let m;
    while ((m = re.exec(text))) {
      const end = m.index + m[0].length;
      if (countSpeakableChars(text.slice(0, end)) >= minChars) return end;
    }
    return -1;
  }

  /** 统计有效可朗读字符数（排除纯标点与空白） */
  function countSpeakableChars(text) {
    return String(text || '').replace(/[\s，,。！？!?、…~～—\-·'"“”‘’()（）\[\]【】]/g, '').length;
  }

  /** 选择本次 TTS 使用的参考音频：显式 emotion 优先，否则用默认音色 */
  function ttsRefFor(emotion) {
    const em = CONFIG.emotion;
    const key = emotion || em.defaultEmotion;
    const entry = key && em.refAudio ? em.refAudio[key] : null;
    if (entry && entry.path) {
      return {
        refAudioPath: entry.path,
        promptText: entry.prompt_text != null ? entry.prompt_text : CONFIG.tts.promptText,
      };
    }
    return { refAudioPath: CONFIG.tts.refAudioPath, promptText: CONFIG.tts.promptText };
  }

  function createVoiceSession(emotion, onEnd, opts = null) {
    for (const voice of presets.values()) voice.stop();
    // 不允许多个语音会话叠着播：新会话先物理切断旧的
    if (voiceSession) forceStopVoice('replace');

    const session = {
      active: true,
      emotion: emotion || null,
      cache: !!(opts && opts.cache),
      // 固定台词和设置试听都由网关按当前音色解析参考音频。
      ref: opts?.cache ? {} : ttsRefFor(emotion),
      sources: new Set(),
      queue: [],
      pumping: false,
      nextTime: 0,
      started: false,
      talking: false,
      inputDone: false,
      watchdogTimer: 0,
      durationTimer: 0,
      talkTimer: 0,
      abort: new AbortController(),
      reader: null,
      afterSpeak: afterSpeakCandidates(emotion, ''),
      onEnd: typeof onEnd === 'function' ? onEnd : null,
    };
    voiceSession = session;
    return session;
  }

  /** 把一句语音放进队列；同一会话里的片段按顺序合成，共用同一条播放时间线 */
  function enqueueVoiceText(session, text) {
    if (!session || !session.active || voiceSession !== session) return;
    const speech = limitSpeech(stripParenthetical(text));
    if (!speech || countSpeakableChars(speech) === 0) return;
    session.queue.push(speech);
    pumpVoiceQueue(session);
  }

  async function pumpVoiceQueue(session) {
    if (!session || !session.active || voiceSession !== session || session.pumping) return;
    session.pumping = true;
    try {
      while (session.active && voiceSession === session && session.queue.length) {
        const speech = session.queue.shift();
        try {
          await playSpeechSegment(session, speech);
        } catch (err) {
          if (!session.active || voiceSession !== session) return;
          if (err && err.name === 'AbortError') return;
          console.warn(`[tts] 片段合成失败，跳过：${messageOf(err)}`);
        }
      }
    } finally {
      session.pumping = false;
      if (session.active && voiceSession === session) maybeFinishVoice(session);
    }
  }

  /** 文本流和合成队列都结束后，等已排期的音频播完再收尾 */
  function maybeFinishVoice(session) {
    if (!session || !session.active || voiceSession !== session) return;
    if (!session.inputDone || session.pumping || session.queue.length || session.sources.size) return;
    finishVoice(session);
  }

  /** 一段 TTS 请求：把这段文本的 PCM 排进同一个播放会话 */
  async function playSpeechSegment(session, text) {
    if (!session.active || voiceSession !== session) return;

    // 第一道保险：拆分「首块 PCM 超时 (25s)」与「包间停流超时 (12s)」；
    // 44 字节 WAV 头提前到达不视为已出 PCM，避免 Genie 长句推理中途误杀。
    let gotPcm = false;
    const reqStartedAt = performance.now();
    let headerAt = 0;
    let firstPcmAt = 0;
    const resetWatchdog = () => {
      clearTimeout(session.watchdogTimer);
      const timeoutMs = gotPcm ? CONFIG.tts.chunkIdleTimeoutMs : CONFIG.tts.firstChunkTimeoutMs;
      session.watchdogTimer = setTimeout(() => {
        if (session.active && voiceSession === session) {
          console.warn(
            `[voice] ${gotPcm ? 'chunk-idle' : 'first-pcm'} watchdog 超时 (${timeoutMs}ms)，强制停止`
          );
          forceStopVoice(gotPcm ? 'watchdog-idle' : 'watchdog-first-pcm');
        }
      }, timeoutMs);
    };
    resetWatchdog();

    let reader = null;
    let format = null;
    let carry = new Uint8Array(0);

    try {
      const res = await fetch(CONFIG.tts.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: session.abort.signal,
        body: JSON.stringify({
          text,
          text_lang: CONFIG.tts.textLang,
          ref_audio_path: session.ref.refAudioPath,
          prompt_text: session.ref.promptText,
          prompt_lang: CONFIG.tts.promptLang,
          text_split_method: CONFIG.tts.splitMethod,
          // 1 = 流式、最好质量：服务端合成一句就吐一句
          streaming_mode: 1,
          emotion: session.emotion || '',
          cache: !!session.cache,
          preset: !!session.cache,
        }),
      });

      if (!res.ok || !res.body) throw new Error(`TTS HTTP ${res.status}`);

      reader = res.body.getReader();
      session.reader = reader;

      while (session.active && voiceSession === session) {
        const { value, done } = await reader.read();
        if (done) break;

        carry = concatBytes(carry, value);

        if (!format) {
          const parsed = parseWavHeader(carry);
          if (!parsed) continue; // 头还没收全
          format = parsed.format;
          headerAt = performance.now();
          carry = carry.subarray(parsed.headerLength);
          ensureAudioContext(format.sampleRate);
        }

        if (carry.length > 0) {
          if (!gotPcm) {
            gotPcm = true;
            firstPcmAt = performance.now();
          }
          resetWatchdog();
          carry = pushPcm(session, carry, format, false);
        }
      }

      // 流结束时把不足聚合阈值的尾部 PCM 立刻冲刷播放，不丢最后一个字
      if (format && carry.length && session.active && voiceSession === session) {
        carry = pushPcm(session, carry, format, true);
      }
      if (firstPcmAt) {
        const totalMs = Math.round(performance.now() - reqStartedAt);
        console.log(
          `[tts-perf] chars=${text.length} header=${Math.round(headerAt - reqStartedAt)}ms ` +
            `first_pcm=${Math.round(firstPcmAt - reqStartedAt)}ms total=${totalMs}ms | ${text.slice(0, 18)}`
        );
      }
    } finally {
      clearTimeout(session.watchdogTimer);
      session.watchdogTimer = 0;
      if (reader && session.reader === reader) session.reader = null;
    }

    if (!session.active || voiceSession !== session) return;
    if (!format) throw new Error('TTS 没有返回音频');
  }

  /** 整段播报：唤醒问候 / 告别语等一次性文本；任何情况下都先切断旧语音 */
  function speakWithVoice(text, onEnd, emotion = null, opts = null) {
    // 新的一次播报同样算打断：让还在生成中的旧回复放弃启动语音
    clearAutoHideTimer();
    interactionSeq += 1;
    forceStopVoice('speak-replace');

    // 括号里的动作描写只给人看，不进语音
    const speech = limitSpeech(stripParenthetical(text));
    if (!speech) {
      stopPet(); // 没有可读内容：直接待机，不张嘴
      if (typeof onEnd === 'function') onEnd();
      return;
    }

    const session = createVoiceSession(emotion, onEnd, opts);
    session.afterSpeak = afterSpeakCandidates(emotion, text);
    enqueueVoiceText(session, speech);
    session.inputDone = true;
    maybeFinishVoice(session);
  }

  // =========================================================================
  // DOM
  // =========================================================================
  function scrollToBottom() {
    el.log.scrollTop = el.log.scrollHeight;
  }

  function syncEmotionBadgeMode() {
    if (el.log) el.log.classList.toggle('show-emotion-badge', !!CONFIG.ui.showEmotionBadge);
    pushPanel({ type: 'meta', showEmotionBadge: !!CONFIG.ui.showEmotionBadge });
  }

  function setBubbleText(node, text) {
    if (!node) return;
    if (node._textEl) node._textEl.textContent = text;
    else node.textContent = text;
    if (node._panelId) pushPanel({ type: 'updateBubble', id: node._panelId, text });
  }

  function setBubbleEmotion(node, emotion) {
    if (!node || !node._badgeEl) return;
    const key = emotion && EMOTION_KEY_TO_TAG[emotion] ? emotion : '';
    if (!key) {
      node.removeAttribute('data-emotion');
      node._badgeLabelEl.textContent = '';
      if (node._panelId) pushPanel({ type: 'updateBubble', id: node._panelId, emotion: '' });
      return;
    }
    node.dataset.emotion = key;
    node._badgeLabelEl.textContent = EMOTION_KEY_TO_TAG[key];
    if (node._panelId) pushPanel({ type: 'updateBubble', id: node._panelId, emotion: key });
  }

  function addBubble(role, text, emotion = null) {
    const node = document.createElement('div');
    node._panelId = nextPanelNodeId++;
    node.className = `msg ${role}`;
    if (role === 'bot') {
      const badgeEl = document.createElement('span');
      badgeEl.className = 'msg-emotion';
      const dotEl = document.createElement('i');
      const labelEl = document.createElement('span');
      badgeEl.appendChild(dotEl);
      badgeEl.appendChild(labelEl);
      const textEl = document.createElement('span');
      textEl.className = 'msg-text';
      textEl.textContent = text;
      node.appendChild(badgeEl);
      node.appendChild(textEl);
      node._textEl = textEl;
      node._badgeEl = badgeEl;
      node._badgeLabelEl = labelEl;
      if (emotion) {
        const key = EMOTION_KEY_TO_TAG[emotion] ? emotion : '';
        if (key) {
          node.dataset.emotion = key;
          labelEl.textContent = EMOTION_KEY_TO_TAG[key];
        }
      }
    } else {
      node.textContent = text;
    }
    el.log.appendChild(node);
    scrollToBottom();
    pushPanel({ type: 'addBubble', id: node._panelId, role, text, emotion });
    return node;
  }

  function addTyping() {
    const node = document.createElement('div');
    node._panelId = nextPanelNodeId++;
    node.className = 'msg bot typing';
    node.innerHTML = '<i></i><i></i><i></i>';
    el.log.appendChild(node);
    scrollToBottom();
    pushPanel({ type: 'addTyping', id: node._panelId });
    return node;
  }

  function removeTyping(node) {
    if (!node) return;
    if (node._panelId) pushPanel({ type: 'removeNode', id: node._panelId });
    node.remove();
  }

  function autoGrow() {
    if (!el.input.value) {
      el.input.style.height = '';
      el.input.style.overflowY = 'hidden';
      return;
    }
    el.input.style.height = 'auto';
    const nextHeight = Math.min(96, el.input.scrollHeight);
    el.input.style.height = `${nextHeight}px`;
    el.input.style.overflowY = el.input.scrollHeight > 96 ? 'auto' : 'hidden';
  }

  async function setVisible(next) {
    const value = !!next;
    if (value === visible) {
      if (value) el.input.focus();
      return;
    }

    // 每次切换都换一个令牌，避免快速开关时异步步骤互相打架
    const token = ++visibilityToken;

    if (value) {
      hideReplyBubbleNow();
      if (!greeted) {
        greeted = true;
        addBubble('bot', `通讯链路已建立，${CONFIG.userName}。`);
      }

      if (useStandaloneChat) {
        visible = true;
        await requestSpace(CONFIG.panelHeight);
        return;
      }

      // 1. 同步冻结画布（内部已强制 reflow，resize 前布局就固定了）
      freezeCanvas();
      visible = true;

      // 2. 先挂 resize 监听再发 IPC —— resize 事件可能比 IPC 返回还早到
      const resizeWaiter = createResizeWaiter(250);
      const info = await requestSpace(CONFIG.panelHeight);
      if (token !== visibilityToken) {
        resizeWaiter.cancel();
        return;
      }

      // 3. 等主进程真的把窗口 resize 完（这期间主进程让窗口保持透明）
      if (info.resized) {
        await resizeWaiter.promise;
      } else {
        resizeWaiter.cancel();
      }
      if (token !== visibilityToken) return;

      // 4. 再等一帧，确保新尺寸下已经完成一次绘制
      await onceFrame();
      if (token !== visibilityToken) return;

      // 5. 淡入，并通知主进程恢复窗口可见性（此时中间帧都画好了）
      el.chat.classList.add('show');
      el.chat.setAttribute('aria-hidden', 'false');
      if (host && host.windowSettled) host.windowSettled();
      el.input.focus();
      scrollToBottom();
      return;
    }

    // 关闭：独立窗模式直接通知主进程播放收回动画并隐藏，主窗不缩放、0 闪烁
    visible = false;
    if (useStandaloneChat) {
      if (host && host.setChatVisible) {
        try {
          await host.setChatVisible(false);
        } catch {
          /* ignore */
        }
      }
      return;
    }
    el.chat.classList.remove('show');
    el.chat.setAttribute('aria-hidden', 'true');

    await wait(190);
    if (token !== visibilityToken) return;

    const resizeWaiter = createResizeWaiter(250);
    let info = null;
    if (host && host.setChatVisible) {
      try {
        info = await host.setChatVisible(false);
      } catch {
        info = null;
      }
    }
    if (info && info.resized) {
      await resizeWaiter.promise;
    } else {
      resizeWaiter.cancel();
    }
    if (token !== visibilityToken) return;

    unfreezeCanvas();
    await onceFrame();
    if (token !== visibilityToken) return;

    if (host && host.windowSettled) host.windowSettled();
  }

  /**
   * 语音消息 / 唤醒问候触发的自动展开。
   * 用户手动关掉聊天框后，默认不再抢焦点弹窗（只播报、写记录），
   * 想恢复“每次唤醒都弹窗”就把 config.ui.respectManualHide 设为 false。
   */
  function autoShowChat(eventName) {
    if (!CONFIG.ui.autoShowChat) return;

    // 手动隐藏优先：语音交互只播报 / 写记录，不再抢焦点弹窗
    if (userHidden && CONFIG.ui.respectManualHide) return;

    // 程序自动收起后，只有下一次唤醒才重新展开
    if (autoHidden && eventName !== 'wake') return;

    autoHidden = false;
    setVisible(true);
  }

  // =========================================================================
  // 请求
  // =========================================================================
  /**
   * 滑动窗口：只保留 system + 最近 10 轮（20 条）。
   * 被挤出去的消息进入待总结队列，稍后由后台异步提炼成日记。
   */
  function trimHistory() {
    const max = CONFIG.historyLimit;
    if (history.length <= max + 1) return;
    const dropped = history.splice(1, history.length - 1 - max);
    queueForSummary(dropped);
  }

  // =========================================================================
  // 长期记忆：按天归档的日记本
  // 滑动窗口挤出 / 手动关闭 -> 过滤无效 ASR 轮次 -> 合并今天的旧日记交给大模型
  // 重写成一篇小作文 -> 覆盖内存与 config/memory.json 中今天的条目
  // 总结完全在后台异步执行，不 await、不占 busy 状态，不会拖慢正常聊天
  // =========================================================================
  let memoryCache = [];
  const summaryQueue = [];
  const queuedSeqs = new Set();
  let summaryTimer = 0;
  let summarizing = false;

  // 赛莲表示“没听懂”的回复：包含这些关键词的整轮对话不写进日记
  const ASR_FAILURE_PHRASES = [
    '听不太懂',
    '没听清',
    '听不清',
    '你在说什么',
    '没听懂',
    '听不懂',
    '能再说一遍',
    '再说一遍',
    '再说一次',
    '没听到',
  ];

  // 没有实际意义的短输入（语气词 / 纯标点 / 纯表情 / ASR 常见的英文碎片）
  const MEANINGLESS_INPUTS = new Set([
    '嗯', '哦', '啊', '呃', '额', '噢', '唉', '诶', '欸', '哈', '呵', '唔', '嘛', '呀', '吧',
    '嗯嗯', '哦哦', '啊啊', '哈哈', '呵呵', '呃呃', '唔唔', '诶诶', '噢噢', '唉唉',
    'yeah', 'yep', 'ok', 'okay', 'hello', 'hi', 'hey',
  ]);
  // 单字但确实有明确含义的短回答，不算无效输入
  const MEANINGFUL_SINGLE_CHARS = new Set([
    '好', '要', '不', '是', '对', '行', '来', '走', '吃', '睡', '买', '玩', '看', '听',
  ]);

  function isAsrFailure(text) {
    const value = String(text || '');
    return ASR_FAILURE_PHRASES.some((phrase) => value.includes(phrase));
  }

  function isMeaninglessInput(text) {
    const clean = String(text || '')
      .trim()
      .replace(/[\s\p{P}\p{S}]/gu, '');
    if (!clean) return true;
    if (MEANINGLESS_INPUTS.has(clean.toLowerCase())) return true;
    if (clean.length === 1 && !MEANINGFUL_SINGLE_CHARS.has(clean)) return true;
    return false;
  }

  /**
   * 按“一轮 user + assistant”成对过滤：
   * - user 是无意义短输入 -> 整轮跳过
   * - assistant 是“没听清 / 听不懂”这类 ASR 失败回复 -> 整轮跳过
   * - 没有配对对象的 assistant（如唤醒问候）只要不是 ASR 失败就保留
   */
  function filterDiaryRounds(items) {
    const kept = [];
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (item.role === 'user') {
        const reply = items[i + 1];
        if (isMeaninglessInput(item.content)) {
          if (reply && reply.role === 'assistant') i++;
          continue;
        }
        if (reply && reply.role === 'assistant' && isAsrFailure(reply.content)) {
          i++;
          continue;
        }
        kept.push(item);
        if (reply && reply.role === 'assistant') {
          kept.push(reply);
          i++;
        }
        continue;
      }
      if (isAsrFailure(item.content)) continue;
      kept.push(item);
    }
    return kept;
  }

  function queueForSummary(messages) {
    let added = false;
    for (const message of messages) {
      const seq = seqOf.get(message) || 0;
      if (!seq || seq <= summarizedSeq || queuedSeqs.has(seq)) continue;
      const content = String(message.content || '').trim();
      if (!content) continue;
      queuedSeqs.add(seq);
      summaryQueue.push({ seq, role: message.role, content });
      added = true;
    }
    return added;
  }

  /** 一轮问答结束后再触发总结，让被挤出的 user/assistant 消息凑成一批 */
  function scheduleSummary() {
    if (!summaryQueue.length) return;
    if (summaryTimer) clearTimeout(summaryTimer);
    summaryTimer = setTimeout(() => {
      summaryTimer = 0;
      runSummary();
    }, CONFIG.memory.summaryDebounceMs);
  }

  /** 手动关闭聊天框：立即总结当前还没记下来的对话 */
  function flushSummary(messages) {
    if (messages) queueForSummary(messages);
    if (summaryTimer) {
      clearTimeout(summaryTimer);
      summaryTimer = 0;
    }
    runSummary();
  }

  /** 串行执行总结，避免多个请求同时写 memory.json */
  async function runSummary() {
    if (summarizing || !summaryQueue.length) return;
    summarizing = true;
    let retry = false;
    try {
      while (summaryQueue.length) {
        const batch = summaryQueue.splice(0, summaryQueue.length);
        const maxSeq = batch.reduce((max, item) => Math.max(max, item.seq), 0);

        // 先过滤无效 ASR 轮次：这类内容不发给大模型，也不会留下日记
        const valid = filterDiaryRounds(batch);
        if (!valid.length) {
          summarizedSeq = Math.max(summarizedSeq, maxSeq);
          for (const item of batch) queuedSeqs.delete(item.seq);
          continue;
        }

        let diary = '';
        try {
          diary = await requestDiary(valid);
        } catch (err) {
          console.warn('[memory] 日记总结失败:', messageOf(err));
        }

        const saved = diary ? await upsertDiary(diary) : false;
        if (!saved) {
          // 失败的消息放回队列尾部，等下一次截断 / 关闭时再试
          summaryQueue.push(...batch);
          retry = true;
          break;
        }

        summarizedSeq = Math.max(summarizedSeq, maxSeq);
        for (const item of batch) queuedSeqs.delete(item.seq);
      }
    } finally {
      summarizing = false;
      // 总结期间又有新消息入队时接着处理；失败则等下次触发，避免无脑重试
      if (!retry && summaryQueue.length) scheduleSummary();
    }
  }

  async function requestDiary(items) {
    if (!CONFIG.apiUrl) return '';

    // 先读磁盘上的最新版本，确保“今天已经写好的日记”参与合并重写
    await loadMemories();
    const today = todayString();
    const existing = memoryCache.find((item) => item && item.date === today);

    const transcript = items
      .map((item) => `${item.role === 'user' ? CONFIG.userName : CONFIG.name}：${item.content}`)
      .join('\n');

    const prompt =
      `你现在是${CONFIG.name}。请把你今天和${CONFIG.userName}聊天的碎碎念，以及之前写的日记，` +
      `融合成一篇 ${CONFIG.memory.diaryTargetChars} 字以内的连贯日记短文。\n` +
      `要求：\n` +
      `1. 第一人称，语气温柔克制，带一点天然呆。\n` +
      `2. 用平实的叙述，少用形容词、比喻、拟声词和省略号，不要堆砌修饰，不要反复感叹。\n` +
      `3. 只保留具体发生的事和${CONFIG.userName}说过的话，删掉重复、无关和过度脑补的细节。\n` +
      `4. 不要照抄旧日记的措辞，用简洁的语言重新概括。\n` +
      `5. 聊天记录来自中文语音识别（ASR），请始终用中文写日记；英文单词、拼音碎片和乱码多半是误识别，不要当成有意义的内容。\n` +
      `6. 请忽略无意义的语气词（如“嗯”“啊”“Yeah”）、敷衍的寒暄（如“嗯，我在呢”）和 ASR 误识别产生的乱码，只提炼核心的事件和情绪。\n` +
      `7. 全文（不含【我的心情】）控制在 ${CONFIG.memory.diaryTargetChars} 字以内，写成连贯的一段，不要列表。\n` +
      `最后单独空一行，写【我的心情】：一句朴素的话，不超过 20 字，不要比喻。\n\n` +
      `今天的日期：${today}\n` +
      `今天已经写好的日记：\n${existing ? existing.diary : '（今天还没有写过日记）'}\n\n` +
      `今天新聊到的内容：\n${transcript}`;

    const headers = { 'Content-Type': 'application/json', ...CONFIG.extraHeaders };
    if (CONFIG.apiKey) headers.Authorization = `Bearer ${CONFIG.apiKey}`;

    const payload = {
      messages: [
        { role: 'system', content: `你是${CONFIG.name}，正在写只有自己会看的日记。` },
        { role: 'user', content: prompt },
      ],
      temperature: 0.4,
      max_tokens: 300,
      stream: false,
    };
    if (CONFIG.model) payload.model = CONFIG.model;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), CONFIG.memory.summaryTimeoutMs);
    try {
      const res = await fetch(CONFIG.apiUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      const raw = await res.text();
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      let data = null;
      try {
        data = raw ? JSON.parse(raw) : null;
      } catch {
        /* 非 JSON 响应 */
      }
      return extractContent(data);
    } finally {
      clearTimeout(timer);
    }
  }

  /** 读取 memory.json（失败时沿用缓存） */
  async function loadMemories() {
    if (!host || !host.readMemory) return memoryCache;
    try {
      const data = await host.readMemory();
      if (data && Array.isArray(data.memories)) memoryCache = data.memories;
    } catch {
      /* 读失败就用上次缓存，不能让记忆影响正常聊天 */
    }
    return memoryCache;
  }

  /** 取最近 3 天的日记，整合成一段文本注入 systemPrompt */
  function memoryBlock() {
    const recent = memoryCache
      .filter((item) => item && item.date && String(item.diary || '').trim())
      .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
      .slice(-CONFIG.memory.recentDays);
    if (!recent.length) return '';
    const text = recent.map((item) => `${item.date}：${String(item.diary).trim()}`).join('\n');
    return `\n【你的日记】：\n${text}`;
  }

  function todayString() {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }

  /** 清理模型输出：还原字面量换行，保留【我的心情】结构 */
  function cleanDiaryText(content) {
    let text = String(content || '');
    // 模型偶尔把换行输出成字面量：JSON 里表现为 \\n，解析后是 \n（反斜杠 + n）
    text = text
      .replace(/\\+r\\+n/g, '\n')
      .replace(/\\+n/g, '\n')
      .replace(/\\+r/g, '\n');
    text = text.replace(/\r\n?/g, '\n').trim();
    text = text
      .replace(/^["'“”「」『』]+|["'“”「」『』]+$/g, '')
      .replace(/^日记\s*[:：]\s*/, '')
      .trim();
    if (!text) return '';

    // 最多保留一个空行，避免模型输出一堆空行
    text = text.replace(/\n{3,}/g, '\n\n');
    // 兜底：模型偶尔会漏掉心情段落，保证日记结构完整
    if (!text.includes('【我的心情】')) {
      text += '\n\n【我的心情】：和王子殿下说话，心里暖暖的。';
    }
    return text;
  }

  /** 按天写入：今天已有日记就覆盖，没有就新增 */
  async function upsertDiary(content) {
    const diary = cleanDiaryText(content);
    if (!diary) return false;

    const date = todayString();
    const next = memoryCache.slice();
    const index = next.findIndex((item) => item && item.date === date);
    if (index >= 0) next[index] = { date, diary };
    else next.push({ date, diary });
    next.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));

    if (!host || !host.writeMemory) {
      memoryCache = next;
      return true;
    }
    try {
      const saved = await host.writeMemory({ memories: next });
      if (saved && saved.error) return false;
      memoryCache = saved && Array.isArray(saved.memories) ? saved.memories : next;
      return true;
    } catch {
      return false;
    }
  }

  function extractContent(data) {
    return String(
      (data &&
        data.choices &&
        data.choices[0] &&
        ((data.choices[0].message && data.choices[0].message.content) || data.choices[0].text)) ||
        (data && data.output_text) ||
        ''
    ).trim();
  }

  function messageOf(err) {
    if (!err) return '未知错误';
    return String(err.message || err);
  }

  /** 请求大模型并逐块回调增量文本；兼容不返回 SSE 的服务端 */
  async function requestReplyStream(onDelta) {
    if (!CONFIG.apiUrl) throw new Error('请先在 config.json 里填写 api.baseUrl');

    // 每次请求前读取最新记忆，把最近 3 天的日记注入 systemPrompt
    await loadMemories();
    const systemPrompt = CONFIG.systemPrompt + memoryBlock() + emotionInstruction();

    const headers = {
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
      ...CONFIG.extraHeaders,
    };
    if (CONFIG.apiKey) headers.Authorization = `Bearer ${CONFIG.apiKey}`;

    const historyMessages = history.slice(1).map((item) => {
      if (CONFIG.emotion.enabled && item.role === 'assistant') {
        const em = emotionOf.get(item) || CONFIG.emotion.defaultEmotion;
        const tag = EMOTION_KEY_TO_TAG[em];
        if (tag && !/^\s*[\[【(（]\s*(开心|难过|生气|平静)\s*[\]】)）]/.test(item.content)) {
          return { role: item.role, content: `[${tag}]${item.content}` };
        }
      }
      return item;
    });

    const payload = {
      // 每次请求都强制带上 system 人设（末尾已追加称呼 + 长期记忆）
      messages: [{ role: 'system', content: systemPrompt }, ...historyMessages],
      temperature: CONFIG.temperature,
      max_tokens: CONFIG.maxTokens,
      stream: true,
    };
    if (CONFIG.model) payload.model = CONFIG.model;

    const res = await fetch(CONFIG.apiUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
    });

    if (!res.ok) {
      const raw = await res.text();
      let data = null;
      try {
        data = raw ? JSON.parse(raw) : null;
      } catch {
        /* 非 JSON 响应，保留原文用于报错 */
      }
      const msg =
        (data && ((data.error && data.error.message) || data.message)) || raw || `HTTP ${res.status}`;
      throw new Error(msg);
    }

    const contentType = String(res.headers.get('content-type') || '').toLowerCase();
    // 有些兼容接口会忽略 stream:true，直接返回整段 JSON
    if (!res.body || contentType.includes('application/json')) {
      const raw = await res.text();
      let data = null;
      try {
        data = raw ? JSON.parse(raw) : null;
      } catch {
        /* 非 JSON 响应 */
      }
      const content = extractContent(data);
      if (content) onDelta(content);
      return;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let done = false;

    const handleLine = (line) => {
      const trimmed = line.trim();
      if (!trimmed.startsWith('data:')) return;
      const data = trimmed.slice(5).trim();
      if (!data) return;
      if (data === '[DONE]') {
        done = true;
        return;
      }
      let json = null;
      try {
        json = JSON.parse(data);
      } catch {
        return;
      }
      const choice = json && json.choices && json.choices[0];
      const delta = choice && choice.delta;
      const content =
        (delta && (delta.content || delta.text)) || (choice && choice.text) || '';
      if (content) onDelta(String(content));
      // 有些服务端不发 [DONE]，只给 finish_reason；收到就主动结束，避免连接半开
      if (choice && choice.finish_reason) done = true;
    };

    while (!done) {
      const { value, done: finished } = await reader.read();
      if (finished) break;
      buffer += decoder.decode(value, { stream: true });

      let newline;
      while (!done && (newline = buffer.indexOf('\n')) >= 0) {
        handleLine(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
      }
    }

    if (!done) {
      buffer += decoder.decode();
      if (buffer.trim()) handleLine(buffer);
    } else {
      reader.cancel().catch(() => {});
    }
  }

  /** 当前请求和语音都结束后，从队列里取下一条消息继续。 */
  function drainPendingMessages() {
    if (busy) return;
    const next = pendingMessages.shift();
    if (next) send(next);
  }

  async function send(raw) {
    const text = String(raw == null ? '' : raw).trim();
    if (!text) return;

    // 每次输入都递增：正在生成中的旧回复会据此放弃启动语音
    clearAutoHideTimer();
    const mySeq = ++interactionSeq;

    // 任何新消息 = 打断：先物理闭嘴 + 解锁麦克风
    forceStopVoice('new-message');

    // 大模型还在回复时，新消息排队；语音不再阻塞新输入
    if (busy) {
      if (pendingMessages.length >= MAX_PENDING_MESSAGES) pendingMessages.shift();
      pendingMessages.push(text);
      return;
    }

    busy = true;
    el.send.disabled = true;
    pushPanel({ type: 'sending', value: true });
    el.input.value = '';
    autoGrow();

    addBubble('user', text);
    pushHistory('user', text);
    trimHistory();

    const typing = addTyping();
    // 聊天框隐藏时弹出头顶思考气泡（...）
    showReplyBubbleThinking();
    // 新一句开始：动画回到思考；语音已在函数入口被 forceStopVoice 切断
    startThinking();

    let bubble = null;
    let rawReply = '';
    let cleanReply = '';
    let emotion = null;
    let emotionReady = false;
    let speechFrom = 0;
    let speechChunkIndex = 0;

    // 本次回复的语音会话：第一句凑出来时创建，之后所有句子共用
    let streamVoice = null;

    const pushSpeechChunk = (chunk) => {
      if (!chunk) return;
      if (mySeq !== interactionSeq) return; // 已经被更新的输入打断，不再出声
      if (!streamVoice) {
        streamVoice = createVoiceSession(emotion, null);
        streamVoice.afterSpeak = afterSpeakCandidates(emotion, '');
      }
      enqueueVoiceText(streamVoice, chunk);
    };

    // 渐进式流式切句：首段 6~8 字起切（含省略号/波浪号/顿号）且有 18 字软上限，
    // 第二段过渡，后续段满 20 字按句末切分，兼顾极速开口与自然韵律。
    const flushSpeech = (force) => {
      while (cleanReply.length > speechFrom) {
        const rest = cleanReply.slice(speechFrom);
        let cut = -1;
        if (chunker && typeof chunker.findNextSpeechCut === 'function') {
          cut = chunker.findNextSpeechCut(rest, speechChunkIndex, force, {
            firstMinStrong: CONFIG.tts.firstChunkMinChars,
            firstMinWeak: CONFIG.tts.firstChunkWeakChars,
            firstSoftMax: CONFIG.tts.firstChunkSoftMax,
            firstHardMax: CONFIG.tts.firstChunkHardMax,
            minChunkChars: CONFIG.tts.minChunkChars,
            maxChars: CONFIG.tts.maxChars,
          });
        } else {
          // 回退逻辑（模块尚未就绪时）
          cut = force ? Math.min(rest.length, CONFIG.tts.maxChars) : findFirstQuickCut(rest, CONFIG.tts.firstChunkMinChars);
        }
        if (cut <= 0) return;

        speechFrom += cut;
        speechChunkIndex += 1;
        pushSpeechChunk(rest.slice(0, cut));
        if (!force && speechFrom >= cleanReply.length) return;
      }
    };

    const onDelta = (delta) => {
      if (!delta) return;
      rawReply += delta;

      if (!emotionReady) {
        const parsed = parseEmotionPrefix(rawReply);
        if (!parsed.ready) return; // 情绪标签还没收全
        emotionReady = true;
        emotion = CONFIG.emotion.enabled ? parsed.emotion : null;
        cleanReply = parsed.text;
      } else {
        cleanReply += delta;
      }

      const displayReply = stripInlineEmotionTags(cleanReply);
      if (displayReply) {
        updateReplyBubbleText(displayReply, emotion);
        if (!bubble) {
          removeTyping(typing);
          bubble = addBubble('bot', displayReply, emotion);
        } else {
          setBubbleText(bubble, displayReply);
          setBubbleEmotion(bubble, emotion);
          scrollToBottom();
        }
      }
      flushSpeech(false);
    };

    try {
      await requestReplyStream(onDelta);

      if (!emotionReady) {
        const parsed = parseEmotionPrefix(rawReply, true);
        emotionReady = true;
        emotion = CONFIG.emotion.enabled ? parsed.emotion : null;
        cleanReply = parsed.text;
      }
      flushSpeech(true);

      const finalText = stripInlineEmotionTags(cleanReply).trim();
      if (!finalText) throw new Error('模型返回了空内容');

      if (!bubble) {
        removeTyping(typing);
        bubble = addBubble('bot', finalText, emotion);
      } else {
        setBubbleText(bubble, finalText);
        setBubbleEmotion(bubble, emotion);
      }
      updateReplyBubbleText(finalText, emotion);
      pushHistory('assistant', finalText, emotion);
      trimHistory();
      // 终端日志：本句识别到的情绪标签 / 实际使用的音色 / 回复文本
      logEmotion(emotion, finalText);

      if (streamVoice) {
        streamVoice.afterSpeak = afterSpeakCandidates(emotion, finalText);
        streamVoice.inputDone = true;
        maybeFinishVoice(streamVoice);
      } else {
        // 没有可读内容：直接待机，不张嘴（被新输入接管时不要误伤新流程）
        if (mySeq === interactionSeq) stopPet();
        scheduleHideReplyBubble(2400);
      }
    } catch (err) {
      removeTyping(typing);
      hideReplyBubbleNow();
      forceStopVoice('send-error');
      addBubble('error', `通讯中断：${messageOf(err)}`);
    } finally {
      busy = false;
      el.send.disabled = false;
      pushPanel({ type: 'sending', value: false });
      el.input.focus();
      // 被挤出窗口的消息在后台提炼成日记，不 await，不影响回复速度
      scheduleSummary();
      // 没有正在播放的语音时立即处理队列；send() 会先打断当前语音
      drainPendingMessages();
    }
  }

  // =========================================================================
  // 事件
  // =========================================================================
  el.form.addEventListener('submit', (e) => {
    e.preventDefault();
    send(el.input.value);
  });

  el.input.addEventListener('keydown', (e) => {
    // isComposing：中文输入法选词时的回车/Esc 不能误触发
    if (e.isComposing) return;
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      send(el.input.value);
    } else if (e.key === 'Escape' && visible) {
      e.preventDefault();
      clearAutoHideTimer();
      userHidden = true;
      autoHidden = false;
      flushSummary(history.slice(1));
      setVisible(false);
    }
  });

  el.input.addEventListener('input', autoGrow);

  function handleCloseByUser() {
    clearAutoHideTimer();
    // 手动关闭：记住用户的选择，后续语音消息不再强行弹窗
    userHidden = true;
    autoHidden = false;
    // 手动关闭时把还没记进日记的对话立即总结掉（后台执行，不阻塞关闭）
    flushSummary(history.slice(1));
    setVisible(false);
  }

  function handleClearChat() {
    el.log.innerHTML = '';
    pushPanel({ type: 'clear' });
    pendingMessages.length = 0;
    history.length = 0;
    history.push({ role: 'system', content: CONFIG.systemPrompt });
    // 记录已清空：丢掉还没总结的内容，避免清空后又冒出一条旧日记
    summaryQueue.length = 0;
    queuedSeqs.clear();
    if (summaryTimer) {
      clearTimeout(summaryTimer);
      summaryTimer = 0;
    }
    addBubble('bot', '记录已清空。');
  }

  el.close.addEventListener('click', handleCloseByUser);
  el.clear.addEventListener('click', handleClearChat);

  if (host && host.onChatPanelAction) {
    host.onChatPanelAction((action) => {
      if (!action || !action.type) return;
      if (action.type === 'send' && typeof action.text === 'string') {
        send(action.text);
      } else if (action.type === 'close') {
        handleCloseByUser();
      } else if (action.type === 'clear') {
        handleClearChat();
      }
    });
  }

  // 主进程右键菜单 / 视角切换 -> 切换面板（仅用户手动操作才记为手动隐藏）
  if (host && host.onChatToggle) {
    host.onChatToggle((opts) => {
      clearAutoHideTimer();
      const closing = visible;
      const isManual = !(opts && opts.manual === false);
      if (isManual) {
        userHidden = visible;
        autoHidden = false;
      }
      if (closing) flushSummary(history.slice(1));
      setVisible(!visible);
    });
  }

  // 主进程右键菜单修改功能开关 / 热切音色后，热更新前端的情绪与 TTS 参考音频配置
  if (host && host.onConfigUpdated) {
    host.onConfigUpdated((cfg) => {
      const em = (cfg && cfg.emotion) || null;
      if (em) {
        CONFIG.emotion.enabled = em.enabled === true;
        if (em.default) CONFIG.emotion.defaultEmotion = em.default;
        if (em.ref_audio) CONFIG.emotion.refAudio = em.ref_audio;
        if (!cfg.changed || cfg.changed === 'emotion') {
          console.log(`[config] 情绪音色切换：${CONFIG.emotion.enabled ? '开启' : '关闭'}`);
        }
      }
      const tts = (cfg && cfg.tts) || null;
      if (tts) {
        if (tts.ref_audio_path) CONFIG.tts.refAudioPath = tts.ref_audio_path;
        if (tts.prompt_text != null) CONFIG.tts.promptText = tts.prompt_text;
        if (cfg.changed === 'tts') {
          console.log(`[config] TTS 配置已热更新：provider=${tts.provider || ''} voice=${tts.voice || ''}`);
        }
      }
      const api = (cfg && cfg.api) || null;
      if (api) {
        if (api.baseUrl !== undefined) CONFIG.apiUrl = resolveEndpoint(api.baseUrl);
        if (api.apiKey !== undefined) CONFIG.apiKey = String(api.apiKey || '');
        if (api.model !== undefined) CONFIG.model = String(api.model || '');
        if (cfg.changed === 'settings') {
          console.log(`[config] API 配置已热更新：model=${CONFIG.model || '(默认)'}`);
        }
      }
      const rp = (cfg && cfg.roleplay) || null;
      if (rp) {
        if (typeof rp.name === 'string' && rp.name.trim()) {
          CONFIG.name = rp.name.trim();
          const nameEl = document.getElementById('chat-name');
          if (nameEl) nameEl.textContent = CONFIG.name;
          pushPanel({ type: 'meta', name: CONFIG.name });
        }
        if (typeof rp.userName === 'string' && rp.userName.trim()) {
          CONFIG.userName = rp.userName.trim();
        }
        if (typeof rp.systemPrompt === 'string') {
          currentBaseSystemPrompt = rp.systemPrompt.trim() || DEFAULT_FALLBACK_PROMPT;
        }
        if (typeof rp.speechStyle === 'string') {
          currentSpeechStyle = rp.speechStyle.trim().toLowerCase() || 'default';
        }
        if (typeof rp.speechStyleCustom === 'string') {
          currentSpeechStyleCustom = rp.speechStyleCustom.trim();
        }
        CONFIG.systemPrompt = buildSystemPrompt(CONFIG.userName);
        if (history[0] && history[0].role === 'system') {
          history[0].content = CONFIG.systemPrompt;
        }
      }
      const ui = (cfg && cfg.ui) || null;
      if (cfg && cfg.audio && typeof cfg.audio === 'object') {
        const nextOutId = String(cfg.audio.outputDeviceId || '').trim();
        if (nextOutId !== currentAudioOutputId) {
          currentAudioOutputId = nextOutId;
          if (audioCtx) applyAudioOutputDevice(audioCtx, currentAudioOutputId);
          console.log(`[config] 播放设备已热更新：${cfg.audio.outputDeviceLabel || '跟随系统默认'}`);
        }
      }
      if (ui && typeof ui.autoShowChat === 'boolean' && ui.autoShowChat !== CONFIG.ui.autoShowChat) {
        CONFIG.ui.autoShowChat = ui.autoShowChat;
        // 主动重新开启后，下次语音交互即可弹窗。
        if (ui.autoShowChat) userHidden = false;
      }
      if (ui && typeof ui.showEmotionBadge === 'boolean' && ui.showEmotionBadge !== CONFIG.ui.showEmotionBadge) {
        CONFIG.ui.showEmotionBadge = ui.showEmotionBadge;
        syncEmotionBadgeMode();
        if (cfg.changed === 'ui') {
          console.log(`[config] 显示情绪徽标：${CONFIG.ui.showEmotionBadge ? '开启' : '关闭'}`);
        }
      }
      if (ui && typeof ui.replyBubble === 'boolean') {
        CONFIG.ui.replyBubble = ui.replyBubble;
        if (!CONFIG.ui.replyBubble) hideReplyBubbleNow();
      }
      if (ui && typeof ui.bubbleFont === 'string' && ui.bubbleFont !== CONFIG.ui.bubbleFont) {
        applyBubbleFont(ui.bubbleFont.trim().toLowerCase());
      }
    });
  }

  // Python 语音助手通过主进程桥接过来的文本
  if (host && host.onChatSend) {
    host.onChatSend((data) => {
      let text = data && typeof data.text === 'string' ? data.text.trim() : '';
      if (!text) return;

      const eventName = data && typeof data.event === 'string' ? data.event : '';

      // bypassLLM：唤醒问候 / 告别语，直接上屏 + 本地 TTS，不请求大模型，不耗 token
      if (data.bypassLLM) {
        // 特殊播报可以指定情绪音色，例如声纹不匹配时走 angry
        const row = pickDialogue?.(eventName);
        if (row) text = row.text;
        const bypassEmotion = row ? row.emotion || null : data.emotion || null;
        // timeout_exit 是收尾告别，不抢焦点；wake 才按隐藏状态决定是否展开
        if (eventName !== 'timeout_exit' && eventName !== 'voiceprint_reject') {
          autoShowChat(eventName);
        }

        // 禁用某个场景的全部台词只会静音，仍然处理唤醒、退出与自动收起。
        if (row === null) {
          if (data.exit) pendingMessages.length = 0;
          if (data.exit || eventName === 'timeout_exit') {
            stopPet();
            if (CONFIG.ui.autoHideChat) { autoHidden = true; setVisible(false); }
          }
          return;
        }
        addBubble('bot', text, bypassEmotion);
        updateReplyBubbleText(text, bypassEmotion);
        logEmotion(bypassEmotion, text);
        // 声纹拒绝语只是提醒，不算正常对话，不写入历史 / 日记
        if (eventName !== 'voiceprint_reject') {
          pushHistory('assistant', text, bypassEmotion || CONFIG.emotion.defaultEmotion);
          trimHistory();
          scheduleSummary();
        }

        if (eventName === 'timeout_exit') {
          // 超时告别：先回到待机，再让 TTS 播报；播完 finishVoice() 会自动收尾
          stopPet();
        }

        // 主动退出：丢掉还没发出去的排队消息，避免告别后又冒出一条回复
        if (data.exit) pendingMessages.length = 0;

        // “再见 / 超时告别”要在语音真正播完之后，再延迟 1.5 秒收起
        const hideAfterSpeech =
          (data.exit || eventName === 'timeout_exit') && CONFIG.ui.autoHideChat;
        const expectedHideSeq = interactionSeq + 1;

        speakWithVoice(
          text,
          hideAfterSpeech
            ? () => {
                clearAutoHideTimer();
                autoHideTimer = setTimeout(() => {
                  autoHideTimer = 0;
                  if (interactionSeq !== expectedHideSeq || busy || voiceSession) return;
                  // 程序自动收起，不算用户手动隐藏；下一次 wake 仍可重新弹出
                  autoHidden = true;
                  setVisible(false);
                }, 1500);
              }
            : undefined,
          bypassEmotion,
          { cache: true }
        );
        return;
      }

      autoShowChat(eventName);
      send(text);
    });
  }

  // 启动时先把记忆读进缓存，首次请求不必等 IPC
  syncEmotionBadgeMode();
  loadMemories();
  // 方便确认 renderer 日志链路：应出现在 npm start 的终端，前缀 [renderer]
  console.log('[emotion] 情绪日志已启用（renderer）');
})();
