'use strict';

(() => {
  const host = window.settingsHost;
  const $ = (id) => document.getElementById(id);
  const el = {
    banner: $('first-run-banner'),
    pathHint: $('config-path-hint'),
    navTabs: $('nav-tabs'),
    presets: $('api-presets'),
    baseUrl: $('api-base-url'),
    model: $('api-model'),
    apiKey: $('api-key'),
    toggleKey: $('btn-toggle-key'),
    testApi: $('btn-test-api'),
    testStatus: $('api-test-status'),
    roleplayName: $('roleplay-name'),
    userName: $('user-name'),
    togglePrompt: $('btn-toggle-prompt'),
    resetPrompt: $('btn-reset-prompt'),
    promptEditor: $('roleplay-prompt-editor'),
    systemPrompt: $('roleplay-prompt'),
    stylePresets: $('speech-style-presets'),
    styleDesc: $('speech-style-desc'),
    styleCustom: $('speech-style-custom'),
    ttsModeBadge: $('tts-mode-badge'),
    btnTtsCpu: $('btn-tts-cpu'),
    btnTtsGpu: $('btn-tts-gpu'),
    voiceInputModes: $('voice-input-modes'),
    voiceInputDesc: $('voice-input-desc'),
    bindHotkey: $('btn-bind-hotkey'),
    kwsKeywords: $('kws-keywords'),
    audioOutput: $('audio-output-device'),
    audioInput: $('audio-input-device'),
    refreshAudio: $('btn-refresh-audio'),
    audioStatus: $('audio-device-status'),
    openConfig: $('btn-open-config'),
    save: $('btn-save'),
    cancel: $('btn-cancel'),
    close: $('btn-close'),
  };

  function switchTab(tabName) {
    for (const btn of el.navTabs.querySelectorAll('.nav-tab')) {
      btn.classList.toggle('active', btn.dataset.tab === tabName);
    }
    for (const pane of document.querySelectorAll('.tab-pane')) {
      pane.classList.toggle('active', pane.dataset.pane === tabName);
    }
    const bodyEl = document.querySelector('.body');
    if (bodyEl) bodyEl.scrollTop = 0;
  }

  el.navTabs.addEventListener('click', (e) => {
    const btn = e.target.closest('.nav-tab');
    if (btn && btn.dataset.tab) switchTab(btn.dataset.tab);
  });

  function makeRadioGroup(containerId, attrName, fallback) {
    const box = $(containerId);
    let value = fallback;
    const set = (next) => {
      const buttons = Array.from(box.querySelectorAll('.preset'));
      const valid = buttons.some((b) => b.dataset[attrName] === next);
      value = valid ? next : fallback;
      for (const b of buttons) b.classList.toggle('active', b.dataset[attrName] === value);
    };
    box.addEventListener('click', (e) => {
      const btn = e.target.closest('.preset');
      if (btn && btn.dataset[attrName] !== undefined) set(btn.dataset[attrName]);
    });
    return { set, get: () => value };
  }

  const vpModeGroup = makeRadioGroup('vp-mode-presets', 'vp', 'off');
  const bubbleFontGroup = makeRadioGroup('ui-font-presets', 'val', 'cute');
  const fpsLimitGroup = makeRadioGroup('ui-fps-presets', 'val', '60');
  const petSensGroup = makeRadioGroup('pet-sens-presets', 'val', 'normal');
  const roamAreaGroup = makeRadioGroup('q-roam-area-presets', 'val', 'screen');
  const roamActGroup = makeRadioGroup('q-roam-act-presets', 'val', 'normal');
  const dizzySensGroup = makeRadioGroup('q-dizzy-sens-presets', 'val', 'normal');

  const DEPENDENT_GROUPS = [
    ['flag-pet-enabled', ['flag-pet-hearts', 'flag-pet-bubble', 'flag-pet-voice']],
    ['flag-q-roam-enabled', ['flag-q-roam-walk', 'flag-q-roam-run', 'flag-q-roam-turn']],
    ['flag-q-rand-enabled', ['flag-q-rand-march', 'flag-q-rand-talk', 'flag-q-rand-look', 'flag-q-rand-spin', 'flag-q-rand-combat']],
    ['flag-q-dizzy-enabled', ['flag-q-dizzy-shake', 'flag-q-dizzy-rotate', 'flag-q-dizzy-faint', 'flag-q-dizzy-icon', 'flag-q-dizzy-bubble', 'flag-q-dizzy-voice']],
  ];

  function syncDependentSwitches() {
    for (const [masterId, childIds] of DEPENDENT_GROUPS) {
      const on = !!$(masterId)?.checked;
      for (const id of childIds) {
        const box = $(id);
        if (box) box.disabled = !on;
      }
    }
  }
  for (const [masterId] of DEPENDENT_GROUPS) {
    $(masterId)?.addEventListener('change', syncDependentSwitches);
  }

  const SPEECH_STYLE_DESCRIPTIONS = {
    default: '完全遵循人设原文中的字数与语气设定。',
    short: '日常回复控制在 10～25 字以内，精简轻快、开口最快，最适合语音互动。',
    balanced: '日常回复约 20～45 字，自然口语、有来有回。',
    detailed: '回复约 45～90 字，展开情绪细节与温柔陪伴感，适合倾诉和聊剧情。',
    classical: '雅致简短的浅近文言文（约 12～30 字），古风清丽且易于语音朗读。',
  };
  let selectedSpeechStyle = 'default';
  let selectedVoiceInputMode = 'kws';
  let currentPttHotkey = { vk: 0xA3, code: 'ControlRight', label: '右 Ctrl' };
  let defaultRoleplay = null;
  let promptExpanded = false;

  const VOICE_INPUT_DESCRIPTIONS = {
    kws: '持续监听唤醒词（KWS + VAD + ASR），喊出唤醒词后进入自由对话。',
    vad: '跳过唤醒词（仅 VAD + ASR）：开口说话自动识别回复，低 CPU，适合戴耳机独处聊天（直播解说时慎用防插嘴）。',
    ptt: '仅加载 ASR：按住热键说话、松开立刻识别，不跑 KWS/VAD，打游戏零误触、平时 0 占用。',
    off: '完全关闭麦克风与语音输入，仅使用文字聊天。',
  };

  function setVoiceInputModeUI(mode) {
    selectedVoiceInputMode = Object.hasOwn(VOICE_INPUT_DESCRIPTIONS, mode) ? mode : 'kws';
    for (const btn of el.voiceInputModes.querySelectorAll('.preset')) {
      btn.classList.toggle('active', btn.dataset.mode === selectedVoiceInputMode);
    }
    el.voiceInputDesc.textContent = VOICE_INPUT_DESCRIPTIONS[selectedVoiceInputMode];
  }

  function syncHotkeyButton(hk) {
    if (hk && hk.label) currentPttHotkey = hk;
    el.bindHotkey.textContent = `设置说话热键：${currentPttHotkey.label || '右 Ctrl'}`;
  }

  function updatePromptToggleLabel() {
    const len = String(el.systemPrompt.value || '').trim().length;
    el.togglePrompt.textContent = promptExpanded
      ? `▼ 收起人设背景提示词（共 ${len} 字）`
      : `▶ 展开编辑人设背景提示词（共 ${len} 字）`;
  }

  function setSpeechStyle(styleKey) {
    selectedSpeechStyle = Object.hasOwn(SPEECH_STYLE_DESCRIPTIONS, styleKey) ? styleKey : 'default';
    for (const btn of el.stylePresets.querySelectorAll('.preset')) {
      btn.classList.toggle('active', btn.dataset.style === selectedSpeechStyle);
    }
    el.styleDesc.textContent = SPEECH_STYLE_DESCRIPTIONS[selectedSpeechStyle];
  }

  function stripSystemDevicePrefix(label) {
    return String(label || '')
      .trim()
      .replace(/^(?:默认|通信|Default|Communications)\s*-\s*/i, '')
      .trim();
  }

  let savedAudioConfig = { outputDeviceId: '', outputDeviceLabel: '', inputDeviceName: '' };

  async function refreshAudioDevices(preserveSelection = false) {
    if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) {
      el.audioStatus.textContent = '当前环境不支持枚举音频设备，将使用系统默认设备。';
      return;
    }
    const targetOutId = preserveSelection ? el.audioOutput.value : savedAudioConfig.outputDeviceId || '';
    const targetOutLabel = preserveSelection
      ? (el.audioOutput.selectedOptions[0]?.dataset.rawLabel || '')
      : (savedAudioConfig.outputDeviceLabel || '');
    const targetInName = preserveSelection ? el.audioInput.value : savedAudioConfig.inputDeviceName || '';

    el.refreshAudio.disabled = true;
    try {
      let list = await navigator.mediaDevices.enumerateDevices();
      const hasAnyLabel = list.some((d) => (d.kind === 'audioinput' || d.kind === 'audiooutput') && d.label);
      if (!hasAnyLabel && navigator.mediaDevices.getUserMedia) {
        try {
          const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
          stream.getTracks().forEach((t) => t.stop());
          list = await navigator.mediaDevices.enumerateDevices();
        } catch {
          /* 用户或系统未授予麦克风权限时仍继续渲染 */
        }
      }

      const defaultOutRaw = list.find((d) => d.kind === 'audiooutput' && d.deviceId === 'default');
      const defaultInRaw = list.find((d) => d.kind === 'audioinput' && d.deviceId === 'default');
      const defOutName = stripSystemDevicePrefix(defaultOutRaw?.label || '');
      const defInName = stripSystemDevicePrefix(defaultInRaw?.label || '');

      el.audioOutput.replaceChildren();
      const defOutOpt = new Option(defOutName ? `跟随系统默认（${defOutName}）` : '跟随系统默认', '');
      defOutOpt.dataset.rawLabel = '';
      el.audioOutput.add(defOutOpt);

      const seenOut = new Set();
      let outMatched = targetOutId === '';
      for (const dev of list) {
        if (dev.kind !== 'audiooutput') continue;
        if (!dev.deviceId || dev.deviceId === 'default' || dev.deviceId === 'communications') continue;
        if (seenOut.has(dev.deviceId)) continue;
        seenOut.add(dev.deviceId);
        const cleanLabel = stripSystemDevicePrefix(dev.label) || `输出设备 (${dev.deviceId.slice(0, 6)})`;
        const opt = new Option(cleanLabel, dev.deviceId);
        opt.dataset.rawLabel = cleanLabel;
        el.audioOutput.add(opt);
        if (dev.deviceId === targetOutId) outMatched = true;
      }
      if (!outMatched && targetOutId) {
        const missingOpt = new Option(`${targetOutLabel || '已保存的输出设备'}（当前未连接）`, targetOutId);
        missingOpt.dataset.rawLabel = targetOutLabel || '';
        el.audioOutput.add(missingOpt);
      }
      el.audioOutput.value = targetOutId;

      el.audioInput.replaceChildren();
      const defInOpt = new Option(defInName ? `跟随系统默认（${defInName}）` : '跟随系统默认', '');
      el.audioInput.add(defInOpt);

      const seenIn = new Set();
      let inMatched = targetInName === '';
      for (const dev of list) {
        if (dev.kind !== 'audioinput') continue;
        if (!dev.deviceId || dev.deviceId === 'default' || dev.deviceId === 'communications') continue;
        const cleanLabel = stripSystemDevicePrefix(dev.label);
        if (!cleanLabel) continue;
        const key = cleanLabel.toLowerCase();
        if (seenIn.has(key)) continue;
        seenIn.add(key);
        el.audioInput.add(new Option(cleanLabel, cleanLabel));
        if (key === targetInName.toLowerCase()) {
          inMatched = true;
          el.audioInput.value = cleanLabel;
        }
      }
      if (!inMatched && targetInName) {
        el.audioInput.add(new Option(`${targetInName}（当前未连接）`, targetInName));
        el.audioInput.value = targetInName;
      } else if (!targetInName) {
        el.audioInput.value = '';
      }

      el.audioStatus.textContent =
        `已检测到 ${seenOut.size} 个播放设备、${seenIn.size} 个麦克风。播放设备保存后热生效，麦克风切换后自动重启 KWS。`;
    } catch (err) {
      el.audioStatus.textContent = `枚举音频设备失败：${err.message || err}`;
    } finally {
      el.refreshAudio.disabled = false;
    }
  }

  function setStatus(text, kind = '') {
    el.testStatus.textContent = text || '';
    el.testStatus.className = kind ? `status-line ${kind}` : 'status-line';
  }

  function highlightPreset() {
    const curUrl = el.baseUrl.value.trim().replace(/\/+$/, '').toLowerCase();
    for (const btn of el.presets.querySelectorAll('.preset')) {
      const target = String(btn.dataset.url || '').trim().replace(/\/+$/, '').toLowerCase();
      btn.classList.toggle('active', !!curUrl && curUrl === target);
    }
  }

  function parseKeywordLines(raw) {
    return String(raw || '')
      .split(/[\r\n,，]+/)
      .map((item) => item.trim())
      .filter(Boolean);
  }

  const scales = ['full', 'head', 'q'].map(view => ({
    view, input: document.getElementById('scale-' + view), current: 100, edited: false,
  }));
  function syncScales({ view, scales: values }) {
    for (const field of scales) {
      field.current = Math.round((values[field.view] ?? 1) * 100);
      if (!field.edited) field.input.value = field.current;
      field.input.parentElement.classList.toggle('active', view === field.view);
    }
  }
  for (const field of scales) {
    field.input.addEventListener('input', () => {
      field.edited = field.input.valueAsNumber !== field.current;
    });
  }
  document.getElementById('scale-reset').addEventListener('click', () => {
    for (const field of scales) {
      field.input.value = 100;
      field.edited = field.current !== 100;
    }
  });
  host?.onScale?.(syncScales);

  const dialoguePatch = {};
  let validateLines = () => true;
  async function setupVoices(cfg) {
    const { presetGroups, tones, triggers, defaultTone } = await import('./voice-presets.js');
    const panel = document.getElementById('voice-panel');
    const tabs = document.getElementById('voice-groups');
    const rows = document.getElementById('voice-rows');
    const result = document.getElementById('voice-result');
    const generate = document.getElementById('voice-generate');
    let current;
    let player;
    let running = false;
    const groups = presetGroups(cfg);
    for (const spec of groups) spec.rows = structuredClone(spec.rows);
    const shortcut = document.getElementById('open-dialogue');
    const report = (text, error = false) => {
      result.textContent = text;
      result.className = error ? 'error' : '';
    };
    function stopPreview() {
      if (!player) return;
      player.pause();
      URL.revokeObjectURL(player.src);
      player = null;
    }
    function edited() {
      dialoguePatch[current.group] = current.rows;
      stopPreview();
      report('尚未保存，点击「保存并立即生效」应用修改。');
    }
    async function request(items, preview) {
      if (running) return;
      if (!items.length) return report('本组没有启用的台词。', true);
      if (items.some(row => !row.text.trim())) return report('请先填写台词。', true);
      running = true;
      shortcut.disabled = true;
      stopPreview();
      const controls = panel.querySelectorAll('select, input, button');
      controls.forEach(control => { control.disabled = true; });
      let hits = 0, generated = 0;
      try {
        for (const [i, item] of items.entries()) {
          report('正在准备 ' + (i + 1) + ' / ' + items.length + ' · ' + item.text.trim());
          const response = await host.previewVoice({
            text: item.text.trim(), emotion: item.emotion, group: current.group,
          });
          if (response.error) throw Error(response.error);
          if (response.cache === 'HIT') hits++;
          if (response.cache === 'MISS') generated++;
          if (preview) {
            player = new Audio(URL.createObjectURL(new Blob([response.wav], { type: 'audio/wav' })));
            if (typeof player.setSinkId === 'function' && el.audioOutput && el.audioOutput.value) {
              try {
                await player.setSinkId(el.audioOutput.value);
              } catch {
                /* 选定设备不可用时回退系统默认 */
              }
            }
            player.onended = stopPreview;
            await player.play();
          }
        }
        if (hits + generated !== items.length) report('语音已返回，服务未确认本地缓存。', true);
        else if (preview) report(hits ? '正在试听 · 已读取缓存' : '正在试听 · 已生成 WAV');
        else report('本组已完成 · 复用 ' + hits + ' 句，生成 ' + generated + ' 句');
      } catch (err) {
        report('语音准备失败：' + err.message, true);
      } finally {
        running = false;
        shortcut.disabled = false;
        controls.forEach(control => { control.disabled = false; });
      }
    }
    function makeSelect(options, value, title) {
      const field = document.createElement('select');
      for (const [id, name] of Object.entries(options)) field.add(new Option(name, id));
      field.value = value;
      field.setAttribute('aria-label', title);
      return field;
    }
    function show(spec) {
      current = spec;
      stopPreview();
      report('');
      for (const tab of tabs.children) tab.setAttribute('aria-pressed', String(tab.value === spec.group));
      rows.replaceChildren();
      spec.rows.forEach((item, index) => {
        const row = document.createElement('div');
        row.className = 'voice-row';
        const title = spec.label + '第' + (index + 1) + '句';
        if (Object.keys(triggers[spec.group]).length > 1) {
          const scene = makeSelect(triggers[spec.group], item.event, title + '触发场景');
          scene.className = 'scene';
          scene.onchange = () => { item.event = scene.value; edited(); };
          row.append(scene);
        }
        const enabled = document.createElement('input');
        enabled.type = 'checkbox';
        enabled.checked = item.enabled;
        enabled.setAttribute('aria-label', '启用' + title);
        enabled.onchange = () => { item.enabled = enabled.checked; edited(); };
        const input = document.createElement('input');
        input.type = 'text';
        input.value = item.text;
        input.maxLength = 500;
        input.placeholder = '输入新台词';
        input.setAttribute('aria-label', title);
        input.oninput = () => { item.text = input.value; edited(); };
        const options = spec.group === 'dialogue' ? { '': '默认', ...tones } : tones;
        const tone = makeSelect(options, item.emotion, title + '语气');
        tone.onchange = () => { item.emotion = tone.value; edited(); };
        const play = document.createElement('button');
        play.type = 'button';
        play.className = 'mini-btn';
        play.textContent = '▷ 试听';
        play.onclick = () => request([item], true);
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'mini-btn remove';
        remove.textContent = '删除';
        remove.onclick = () => {
          spec.rows.splice(index, 1);
          show(spec);
          edited();
          const undo = document.createElement('button');
          undo.className = 'mini-btn';
          undo.textContent = '撤销删除';
          undo.onclick = () => { spec.rows.splice(index, 0, item); show(spec); edited(); };
          result.append(undo);
        };
        row.append(enabled, input, tone, play, remove);
        rows.append(row);
      });
    }
    for (const group of groups) {
      const tab = document.createElement('button');
      tab.type = 'button';
      tab.className = 'mini-btn';
      tab.value = group.group;
      tab.textContent = group.label;
      tab.onclick = () => show(group);
      tabs.append(tab);
    }
    shortcut.onclick = () => {
      switchTab('dialogue');
      show(groups.find(g => g.group === 'dialogue'));
      panel.scrollIntoView({ block: 'start' });
    };
    document.getElementById('voice-add').onclick = () => {
      const group = current.group;
      const event = current.rows.at(-1)?.event || Object.keys(triggers[group])[0];
      current.rows.push({ id: crypto.randomUUID(), event, text: '', enabled: true,
        emotion: defaultTone(group, event) });
      show(current);
      edited();
      rows.lastElementChild.querySelector('input[type="text"]').focus();
    };
    document.getElementById('voice-reset').onclick = () => {
      if (!window.confirm('恢复「' + current.label + '」的默认台词和语气？保存后生效。')) return;
      current.rows = structuredClone(current.defaults);
      dialoguePatch[current.group] = null;
      show(current);
      report('已恢复本组默认，保存后生效。');
    };
    validateLines = () => {
      for (const spec of groups) {
        const index = spec.rows.findIndex(row => !row.text.trim());
        if (index < 0) continue;
        show(spec);
        rows.children[index].querySelector('input[type="text"]').focus();
        report('请填写空白台词，或删除这一行。', true);
        return false;
      }
      for (const list of Object.values(dialoguePatch)) {
        for (const row of list || []) row.text = row.text.trim();
      }
      return true;
    };
    generate.onclick = () => request(current.rows.filter(row => row.enabled), false);
    generate.disabled = false;
    show(groups[0]);
  }

  async function init() {
    if (!host || !host.load) return;
    try {
      const data = await host.load();
      const cfg = (data && data.config) || {};
      syncScales(data.scaleState || { scales: cfg.ui?.viewScale || {} });
      const api = cfg.api || {};
      const roleplay = cfg.roleplay || {};
      const kws = cfg.kws || {};

      if (data && data.isFirstRun) {
        el.banner.classList.add('show');
      }
      if (data && data.configPath) {
        el.pathHint.textContent = `配置文件：${data.configPath}`;
      }

      el.baseUrl.value = api.baseUrl || 'https://api.deepseek.com';
      el.model.value = api.model || 'deepseek-chat';
      el.apiKey.value = api.apiKey || '';
      defaultRoleplay = (data && data.defaultRoleplay) || null;
      el.roleplayName.value = roleplay.name || (defaultRoleplay && defaultRoleplay.name) || '赛莲';
      el.userName.value = roleplay.userName || (defaultRoleplay && defaultRoleplay.userName) || '王子殿下';
      el.systemPrompt.value = roleplay.systemPrompt || (defaultRoleplay && defaultRoleplay.systemPrompt) || '';
      updatePromptToggleLabel();
      setSpeechStyle(roleplay.speechStyle || 'default');
      el.styleCustom.value = roleplay.speechStyleCustom || '';

      const kwsMode = ['kws', 'vad', 'ptt', 'off'].includes(String(kws.input_mode || '').toLowerCase())
        ? String(kws.input_mode).toLowerCase()
        : (kws.enabled === false ? 'off' : 'kws');
      setVoiceInputModeUI(kwsMode);
      syncHotkeyButton(kws.ptt_hotkey || currentPttHotkey);
      const kwList = Array.isArray(kws.keywords) && kws.keywords.length ? kws.keywords : ['赛莲赛莲'];
      el.kwsKeywords.value = kwList.join('\n');
      const audio = cfg.audio || {};
      savedAudioConfig = {
        outputDeviceId: String(audio.outputDeviceId || '').trim(),
        outputDeviceLabel: String(audio.outputDeviceLabel || '').trim(),
        inputDeviceName: String(audio.inputDeviceName || '').trim(),
      };

      // 语音推理模式状态
      const curTtsMode = String((cfg.tts && cfg.tts.provider) || 'genie_onnx').toLowerCase() === 'gpt_sovits' ? 'gpu' : 'cpu';
      el.ttsModeBadge.textContent = curTtsMode === 'gpu' ? '当前：GPU 原生加速' : '当前：CPU 通用离线';
      el.btnTtsCpu.classList.toggle('active', curTtsMode === 'cpu');
      el.btnTtsGpu.classList.toggle('active', curTtsMode === 'gpu');

      // 情绪与声纹开关
      const emotionCfg = cfg.emotion || {};
      const vpCfg = cfg.voiceprint || {};
      $('flag-emotion-enabled').checked = !!emotionCfg.enabled;
      $('flag-vp-reply').checked = !!vpCfg.reply_on_mismatch;
      const vpMode = ['off', 'wake', 'all'].includes(String(vpCfg.mode || '').toLowerCase())
        ? String(vpCfg.mode).toLowerCase()
        : (vpCfg.enabled ? 'all' : 'off');
      vpModeGroup.set(vpMode);

      // 界面与点击互动开关
      const uiCfg = cfg.ui || {};
      $('flag-ui-wheel').checked = uiCfg.allowWheelZoom === true;
      $('flag-ui-autochat').checked = uiCfg.autoShowChat !== false;
      $('flag-ui-badge').checked = !!uiCfg.showEmotionBadge;
      $('flag-ui-replybubble').checked = uiCfg.replyBubble !== false;
      bubbleFontGroup.set(uiCfg.bubbleFont || 'cute');
      fpsLimitGroup.set(uiCfg.fpsLimit !== undefined ? String(uiCfg.fpsLimit) : '60');
      const idleSel = $('ui-idle-action');
      const idlePoolEl = $('ui-idle-pool');
      const idlePoolWrap = $('ui-idle-pool-wrap');
      const updateIdlePoolVisibility = () => {
        if (idlePoolWrap && idleSel) {
          idlePoolWrap.style.display = idleSel.value === '__random__' ? '' : 'none';
        }
      };
      if (idleSel) {
        const anims = Array.isArray(data && data.animations) ? data.animations : [];
        idleSel.innerHTML = '<option value="__random__">随机动作</option>';
        for (const a of anims) {
          const opt = document.createElement('option');
          opt.value = a;
          opt.textContent = a;
          idleSel.appendChild(opt);
        }
        const savedIdleAction = String(uiCfg.idleOverlayAction || '__random__');
        idleSel.value = (savedIdleAction === '__random__' || anims.includes(savedIdleAction)) ? savedIdleAction : '__random__';
        idleSel.onchange = updateIdlePoolVisibility;
        updateIdlePoolVisibility();

        if (idlePoolEl) {
          const poolAnims = anims.filter((n) => !/idle/i.test(n));
          const savedPool = Array.isArray(uiCfg.idleOverlayPool) && uiCfg.idleOverlayPool.length
            ? new Set(uiCfg.idleOverlayPool)
            : null;
          idlePoolEl.innerHTML = '';
          if (!poolAnims.length) {
            idlePoolEl.innerHTML = '<span class="hint">当前模型暂无可随机动作</span>';
          } else {
            for (const name of poolAnims) {
              const lbl = document.createElement('label');
              lbl.style.cssText = 'display:flex;align-items:center;gap:6px;font-size:12px;color:var(--text);cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;';
              const cb = document.createElement('input');
              cb.type = 'checkbox';
              cb.value = name;
              cb.checked = savedPool ? savedPool.has(name) : true;
              const span = document.createElement('span');
              span.textContent = name;
              span.title = name;
              span.style.cssText = 'overflow:hidden;text-overflow:ellipsis;';
              lbl.appendChild(cb);
              lbl.appendChild(span);
              idlePoolEl.appendChild(lbl);
            }
          }
          const btnAll = $('ui-idle-pool-all');
          const btnNone = $('ui-idle-pool-none');
          if (btnAll) btnAll.onclick = () => idlePoolEl.querySelectorAll('input[type="checkbox"]').forEach((c) => { c.checked = true; });
          if (btnNone) btnNone.onclick = () => idlePoolEl.querySelectorAll('input[type="checkbox"]').forEach((c) => { c.checked = false; });
        }
      }
      $('flag-ui-idle-overlay').checked = uiCfg.idleOverlayEnabled === true;
      const idleIntEl = $('ui-idle-interval');
      if (idleIntEl) {
        const iv = Number(uiCfg.idleOverlayIntervalSec);
        idleIntEl.value = Number.isFinite(iv) && iv >= 1 ? String(Math.round(iv)) : '20';
      }
      $('flag-ui-face').checked = uiCfg.faceClick !== false;
      $('flag-ui-collar').checked = uiCfg.collarClick !== false;
      $('flag-ui-clickbubble').checked = uiCfg.clickBubble !== false;
      $('flag-ui-clickvoice').checked = uiCfg.clickVoice !== false;
      $('flag-ui-zones').checked = !!uiCfg.showClickZones;

      // 摸头互动开关
      const petCfg = cfg.petting || {};
      $('flag-pet-enabled').checked = petCfg.enabled !== false;
      $('flag-pet-hearts').checked = petCfg.hearts !== false;
      $('flag-pet-bubble').checked = petCfg.bubble !== false;
      $('flag-pet-voice').checked = petCfg.voice !== false;
      petSensGroup.set(petCfg.sensitivity || 'normal');

      // Q 版互动开关
      const qCfg = cfg.qInteraction || {};
      const roamCfg = qCfg.roaming || {};
      const randCfg = qCfg.randomAction || {};
      const dizzyCfg = qCfg.dizziness || {};
      $('flag-q-spinenter').checked = qCfg.spinOnEnter !== false;
      $('flag-q-roam-enabled').checked = !!roamCfg.enabled;
      $('flag-q-roam-walk').checked = roamCfg.walk !== false;
      $('flag-q-roam-run').checked = roamCfg.allowRun !== false;
      $('flag-q-roam-turn').checked = roamCfg.autoTurn !== false;
      $('flag-q-roam-hover').checked = roamCfg.pauseOnHover !== false;
      roamAreaGroup.set(roamCfg.area || 'screen');
      roamActGroup.set(roamCfg.activity || 'normal');
      $('flag-q-rand-enabled').checked = randCfg.enabled !== false;
      $('flag-q-rand-march').checked = randCfg.march !== false;
      $('flag-q-rand-talk').checked = randCfg.talk !== false;
      $('flag-q-rand-look').checked = randCfg.look !== false;
      $('flag-q-rand-spin').checked = randCfg.spin !== false;
      $('flag-q-rand-combat').checked = !!randCfg.combat;
      $('flag-q-dizzy-enabled').checked = dizzyCfg.enabled !== false;
      $('flag-q-dizzy-shake').checked = dizzyCfg.shake !== false;
      $('flag-q-dizzy-rotate').checked = dizzyCfg.rotate !== false;
      $('flag-q-dizzy-faint').checked = dizzyCfg.faint !== false;
      $('flag-q-dizzy-icon').checked = dizzyCfg.icon !== false;
      $('flag-q-dizzy-bubble').checked = dizzyCfg.bubble !== false;
      $('flag-q-dizzy-voice').checked = dizzyCfg.voice !== false;
      dizzySensGroup.set(dizzyCfg.sensitivity || 'normal');
      syncDependentSwitches();

      highlightPreset();
      await Promise.all([setupVoices(cfg), refreshAudioDevices(false)]);
    } catch (err) {
      setStatus(`读取配置失败：${err.message || err}`, 'err');
    }
  }

  el.presets.addEventListener('click', (e) => {
    const btn = e.target.closest('.preset');
    if (!btn) return;
    if (btn.dataset.url) el.baseUrl.value = btn.dataset.url;
    if (btn.dataset.model) el.model.value = btn.dataset.model;
    highlightPreset();
    setStatus('');
  });

  el.baseUrl.addEventListener('input', highlightPreset);

  el.togglePrompt.addEventListener('click', () => {
    promptExpanded = !promptExpanded;
    el.promptEditor.classList.toggle('open', promptExpanded);
    updatePromptToggleLabel();
    if (promptExpanded) el.systemPrompt.focus();
  });

  el.systemPrompt.addEventListener('input', updatePromptToggleLabel);

  el.resetPrompt.addEventListener('click', () => {
    if (!window.confirm('恢复默认赛莲人设与语言风格（不会覆盖称呼与 API 配置）？保存后生效。')) return;
    if (defaultRoleplay) {
      if (defaultRoleplay.name) el.roleplayName.value = defaultRoleplay.name;
      if (defaultRoleplay.systemPrompt) el.systemPrompt.value = defaultRoleplay.systemPrompt;
    }
    setSpeechStyle('default');
    el.styleCustom.value = '';
    updatePromptToggleLabel();
    setStatus('已恢复默认赛莲人设，点击「保存并立即生效」应用。', 'ok');
  });

  el.stylePresets.addEventListener('click', (e) => {
    const btn = e.target.closest('.preset');
    if (!btn || !btn.dataset.style) return;
    setSpeechStyle(btn.dataset.style);
  });

  el.refreshAudio.addEventListener('click', () => {
    refreshAudioDevices(true);
  });

  el.voiceInputModes.addEventListener('click', (e) => {
    const btn = e.target.closest('.preset');
    if (!btn || !btn.dataset.mode) return;
    setVoiceInputModeUI(btn.dataset.mode);
  });

  el.bindHotkey.addEventListener('click', () => {
    if (host && host.bindHotkey) host.bindHotkey();
  });
  host?.onHotkey?.(syncHotkeyButton);
  host?.onVoiceInputMode?.(setVoiceInputModeUI);

  el.btnTtsCpu.addEventListener('click', () => {
    if (host && host.selectTtsMode) host.selectTtsMode('cpu');
  });
  el.btnTtsGpu.addEventListener('click', () => {
    if (host && host.selectTtsMode) host.selectTtsMode('gpu');
  });

  el.toggleKey.addEventListener('click', () => {
    const show = el.apiKey.type === 'password';
    el.apiKey.type = show ? 'text' : 'password';
    el.toggleKey.textContent = show ? '隐藏' : '显示';
  });

  el.testApi.addEventListener('click', async () => {
    if (!host || !host.testApi) return;
    const baseUrl = el.baseUrl.value.trim();
    const apiKey = el.apiKey.value.trim();
    const model = el.model.value.trim();
    if (!baseUrl) {
      setStatus('请先填写 Base URL', 'err');
      return;
    }
    el.testApi.disabled = true;
    setStatus('正在测试接口连通性…');
    try {
      const res = await host.testApi({ baseUrl, apiKey, model });
      if (res && res.ok) {
        setStatus(`✓ 连接成功（${res.latencyMs}ms，模型：${res.model || model || '默认'}）`, 'ok');
      } else {
        setStatus(`✗ 连接失败：${(res && res.error) || '未知错误'}`, 'err');
      }
    } catch (err) {
      setStatus(`✗ 测试异常：${err.message || err}`, 'err');
    } finally {
      el.testApi.disabled = false;
    }
  });

  el.save.addEventListener('click', async () => {
    if (!host || !host.save || !validateLines()) return;
    const scalePercent = {};
    for (const { view, input, edited } of scales) {
      if (!input.checkValidity()) {
        switchTab('interact');
        input.focus();
        input.reportValidity();
        return;
      }
      if (edited) scalePercent[view] = input.valueAsNumber;
    }
    const keywords = parseKeywordLines(el.kwsKeywords.value);
    const patch = {
      scalePercent,
      dialogues: dialoguePatch,
      api: {
        baseUrl: el.baseUrl.value.trim(),
        apiKey: el.apiKey.value.trim(),
        model: el.model.value.trim(),
      },
      roleplay: {
        name: el.roleplayName.value.trim() || '赛莲',
        userName: el.userName.value.trim() || '王子殿下',
        systemPrompt: el.systemPrompt.value.trim(),
        speechStyle: selectedSpeechStyle,
        speechStyleCustom: el.styleCustom.value.trim(),
      },
      kws: {
        enabled: selectedVoiceInputMode !== 'off',
        input_mode: selectedVoiceInputMode,
        keywords: keywords.length ? keywords : ['赛莲赛莲'],
      },
      audio: {
        outputDeviceId: el.audioOutput.value || '',
        outputDeviceLabel: el.audioOutput.selectedOptions[0]?.dataset.rawLabel || '',
        inputDeviceName: el.audioInput.value || '',
      },
      emotion: {
        enabled: $('flag-emotion-enabled').checked,
      },
      voiceprint: {
        mode: vpModeGroup.get(),
        enabled: vpModeGroup.get() !== 'off',
        reply_on_mismatch: $('flag-vp-reply').checked,
      },
      ui: {
        allowWheelZoom: $('flag-ui-wheel').checked,
        autoShowChat: $('flag-ui-autochat').checked,
        showEmotionBadge: $('flag-ui-badge').checked,
        replyBubble: $('flag-ui-replybubble').checked,
        bubbleFont: bubbleFontGroup.get(),
        fpsLimit: Number(fpsLimitGroup.get()),
        idleOverlayEnabled: $('flag-ui-idle-overlay').checked,
        idleOverlayAction: ($('ui-idle-action') && $('ui-idle-action').value) || '__random__',
        idleOverlayIntervalSec: Math.max(1, Math.min(3600, Math.round(Number(($('ui-idle-interval') && $('ui-idle-interval').value) || 20) || 20))),
        idleOverlayPool: (() => {
          const boxes = $('ui-idle-pool')?.querySelectorAll('input[type="checkbox"]');
          if (!boxes || !boxes.length) return [];
          return Array.from(boxes).filter((c) => c.checked).map((c) => c.value);
        })(),
        faceClick: $('flag-ui-face').checked,
        collarClick: $('flag-ui-collar').checked,
        clickBubble: $('flag-ui-clickbubble').checked,
        clickVoice: $('flag-ui-clickvoice').checked,
        showClickZones: $('flag-ui-zones').checked,
      },
      petting: {
        enabled: $('flag-pet-enabled').checked,
        hearts: $('flag-pet-hearts').checked,
        bubble: $('flag-pet-bubble').checked,
        voice: $('flag-pet-voice').checked,
        sensitivity: petSensGroup.get(),
      },
      qInteraction: {
        spinOnEnter: $('flag-q-spinenter').checked,
        roaming: {
          enabled: $('flag-q-roam-enabled').checked,
          walk: $('flag-q-roam-walk').checked,
          allowRun: $('flag-q-roam-run').checked,
          autoTurn: $('flag-q-roam-turn').checked,
          pauseOnHover: $('flag-q-roam-hover').checked,
          area: roamAreaGroup.get(),
          activity: roamActGroup.get(),
        },
        randomAction: {
          enabled: $('flag-q-rand-enabled').checked,
          march: $('flag-q-rand-march').checked,
          talk: $('flag-q-rand-talk').checked,
          look: $('flag-q-rand-look').checked,
          spin: $('flag-q-rand-spin').checked,
          combat: $('flag-q-rand-combat').checked,
        },
        dizziness: {
          enabled: $('flag-q-dizzy-enabled').checked,
          shake: $('flag-q-dizzy-shake').checked,
          rotate: $('flag-q-dizzy-rotate').checked,
          faint: $('flag-q-dizzy-faint').checked,
          icon: $('flag-q-dizzy-icon').checked,
          bubble: $('flag-q-dizzy-bubble').checked,
          voice: $('flag-q-dizzy-voice').checked,
          sensitivity: dizzySensGroup.get(),
        },
      },
    };

    el.save.disabled = true;
    try {
      const res = await host.save(patch);
      if (res && res.ok) {
        setStatus('✓ 已保存并立即生效！', 'ok');
        setTimeout(() => host.close(), 280);
      } else {
        setStatus(`保存失败：${(res && res.error) || '未知错误'}`, 'err');
      }
    } catch (err) {
      setStatus(`保存失败：${err.message || err}`, 'err');
    } finally {
      el.save.disabled = false;
    }
  });

  el.openConfig.addEventListener('click', () => {
    if (host && host.openConfigFile) host.openConfigFile();
  });

  const aboutLinks = $('about-streamer-links');
  if (aboutLinks) {
    aboutLinks.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-external-url]');
      if (!btn) return;
      const url = btn.dataset.externalUrl;
      if (url && host && host.openExternal) host.openExternal(url);
    });
  }

  const closeWin = () => {
    if (host && host.close) host.close();
  };
  el.cancel.addEventListener('click', closeWin);
  el.close.addEventListener('click', closeWin);
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeWin();
  });

  init();
})();
