'use strict';

/**
 * NIKKE 桌宠渲染层
 * ---------------------------------------------------------------
 * 直接使用官方 spine-ts 4.1.20 runtime（spine-player.js 里导出的 spine.*）
 * 自己驱动 requestAnimationFrame，因此可以精确控制：
 *   - track 0：底层待机循环
 *   - track 1：动作叠加层（淡入 -> 保持 -> 淡出 -> 清除）
 */
(() => {
  const modelConfig = (window.appConfig && window.appConfig.model) || {};

  const CONFIG = {
    skel: modelConfig.skel || 'c513_02_00.skel',
    atlas: modelConfig.atlas || 'c513_02_00.atlas',
    hiddenSlots: Array.isArray(modelConfig.hiddenSlots) ? modelConfig.hiddenSlots : [],

    // 角色在屏幕上的目标高度（CSS 像素），窗口会按包围盒比例自动收缩到贴合物件
    displayHeight: 620,
    // 相机额外留白（占包围盒比例）
    padding: 0.015,
    maxPixelRatio: 2,

    // 动作叠加层的淡入 / 淡出时长（秒）
    fadeIn: 0.15,
    fadeOut: 0.35,
    // 底层动画互相切换时的混合时长
    defaultMix: 0.2,
    timeScale: 1,

    // 底层待机动画的候选名（按顺序匹配，找不到就用第一个动画）
    basePatterns: [/^idle$/i, /idle/i, /^stand/i, /wait/i, /^loop/i],

    // Spine 视角：width/height = 取景区域相对包围盒的比例，
    // scale = 窗口相对基准的最终倍率（半身固定 1.5x）
    views: {
      full: { width: 1.0, height: 1.0, scale: 1.0 },
      head: { width: 0.60, height: 0.35, scale: 1.5 },
    },
  };

  const host = window.petHost || null;
  // 聊天冻结、拖拽和菜单始终在同一个容器上，两种 WebGL 上下文分别使用自己的画布。
  const stage = document.getElementById('pet');
  const canvas = document.getElementById('spine-pet');
  const qCanvas = document.getElementById('q-pet');
  const notice = document.getElementById('pet-notice');
  const hud = document.getElementById('hud');

  const initialView = (window.appConfig && window.appConfig.ui && window.appConfig.ui.defaultView) || 'full';
  let currentViewMode = initialView === 'head' ? 'head' : 'full';
  let qPlayer = null;
  let interactionConfig = window.appConfig?.qInteraction;
  let menuOpen = false;
  let hovered = false;
  let qLoading = null;
  let viewRequest = 0;
  let noticeTimer;
  const isQ = () => currentViewMode === 'q';

  const app = {
    ctx: null,
    gl: null,
    renderer: null,
    skeleton: null,
    state: null,
    stateData: null,
    data: null,
    controller: null,
    bounds: null,
    animations: [],
    base: null,
    ready: false,
    error: null,
    frames: 0,
    fps: 0,
    allSlots: [],
    slotGroups: [],
    hiddenSlotSet: new Set(),
  };

  // -------------------------------------------------------------------------
  // 隐藏槽位（无损去掉 Spine 背景 / 周边装饰）
  // -------------------------------------------------------------------------
  function wildcardToRegex(pattern) {
    const escaped = String(pattern).replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
    return new RegExp(`^${escaped}$`, 'i');
  }

  function isDescendantOfBone(boneData, targetName) {
    let cur = boneData;
    while (cur) {
      if (cur.name === targetName) return true;
      cur = cur.parent;
    }
    return false;
  }

  function getSlotGroupKey(name) {
    const clean = String(name || '');
    const slash = clean.indexOf('/');
    const base = slash >= 0 ? clean.slice(slash + 1) : clean;
    if (/^bubble_2(?:$|_)/i.test(base)) return 'bubble_2';
    if (/^water\d*_/i.test(base)) return 'water';
    const parts = base.split('_');
    if (parts[0] === 'add' && parts.length >= 2) {
      return `add_${parts[1]}`;
    }
    return parts[0] || clean;
  }

  function isLikelyBgGroup(key) {
    return /^(?:add_bg|bg|bubble|big_bubble|mini_bubble|water|foam|mori|slime|add_light|add_fx|fx|ffx|reef|floor|chair|doll|levi|cinde|c|g|g1|h|m)$/i.test(
      key
    );
  }

  function buildSlotGroups(slots) {
    const map = new Map();
    for (const s of slots) {
      const key = getSlotGroupKey(s.name);
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(s.name);
    }
    const groups = Array.from(map.entries()).map(([key, names]) => ({
      key,
      names,
      isBg: isLikelyBgGroup(key),
    }));
    groups.sort((a, b) => {
      if (a.isBg !== b.isBg) return a.isBg ? -1 : 1;
      return a.key.localeCompare(b.key);
    });
    return groups;
  }

  function setHiddenPatterns(patterns) {
    const list = Array.isArray(patterns) ? patterns.map((p) => String(p || '').trim()).filter(Boolean) : [];
    const regexes = list.map(wildcardToRegex);
    app.hiddenSlotSet.clear();
    for (const name of app.allSlots) {
      if (regexes.some((re) => re.test(name))) app.hiddenSlotSet.add(name);
    }
  }

  function getBgPresetSlotNames() {
    if (!app.data) return [];
    const hasBubble2Bone = app.data.bones.some((b) => b.name === 'bubble_2');
    const hasBgBone = app.data.bones.some((b) => b.name === 'BG');
    const matched = [];
    for (const s of app.data.slots) {
      const n = s.name;
      if (/eyebg/i.test(n)) continue;
      const byBone =
        (hasBubble2Bone && isDescendantOfBone(s.boneData, 'bubble_2')) ||
        (hasBgBone && isDescendantOfBone(s.boneData, 'BG'));
      const byName =
        /^(?:add_)?bg(?:$|[_0-9])/i.test(n) ||
        /_bg(?:$|[_0-9])/i.test(n) ||
        /^foam[_0-9]/i.test(n) ||
        /^water\d*[_0-9]/i.test(n) ||
        /^bubble(?:$|[_0-9])/i.test(n) ||
        /^(?:big|mini)_bubble/i.test(n) ||
        /(?:^|\/)reef[_0-9]/i.test(n) ||
        /(?:^|\/)floor(?:$|[_0-9])/i.test(n);
      if (byBone || byName) matched.push(n);
    }
    return matched;
  }

  function serializeHiddenSlots() {
    const patterns = [];
    for (const g of app.slotGroups) {
      const hiddenInGroup = g.names.filter((n) => app.hiddenSlotSet.has(n));
      if (hiddenInGroup.length === 0) continue;
      if (hiddenInGroup.length === g.names.length && g.names.length > 1) {
        const candidate = `${g.key}*`;
        const re = wildcardToRegex(candidate);
        const leaks = app.allSlots.some((n) => re.test(n) && !app.hiddenSlotSet.has(n));
        if (!leaks) {
          patterns.push(candidate);
          continue;
        }
      }
      patterns.push(...hiddenInGroup);
    }
    return patterns;
  }

  function applyHiddenSlots(skeleton) {
    if (!app.hiddenSlotSet.size) return;
    const slots = skeleton.slots;
    for (let i = 0; i < slots.length; i++) {
      const slot = slots[i];
      if (app.hiddenSlotSet.has(slot.data.name)) {
        slot.setAttachment(null);
      }
    }
  }

  let boundsTimer = null;
  function scheduleRecomputeBounds(fast = true) {
    if (boundsTimer) clearTimeout(boundsTimer);
    boundsTimer = setTimeout(() => {
      boundsTimer = null;
      if (!app.ready || !app.skeleton || !app.data) return;
      const next = measureBounds(app.skeleton, app.data.animations, fast ? 14 : 90);
      if (next) {
        app.bounds = next;
        applyWindowSize();
        updateCamera();
      }
    }, fast ? 180 : 0);
  }

  async function saveHiddenSlotsConfig() {
    const patterns = serializeHiddenSlots();
    if (host && typeof host.saveHiddenSlots === 'function') {
      return host.saveHiddenSlots(patterns);
    }
    return { ok: false, error: '当前环境不支持直接写入 config.json' };
  }

  // -------------------------------------------------------------------------
  // HUD（按 D 显示 / 隐藏：动作试播 + 图层去背景勾选）
  // -------------------------------------------------------------------------
  const hudState = {
    tab: 'layers',
    filter: '',
    expanded: new Set(),
    status: '',
    statusTimer: null,
  };

  function setHudStatus(msg) {
    hudState.status = msg;
    const el = hud && hud.querySelector('.hud-status');
    if (el) el.textContent = msg;
    if (hudState.statusTimer) clearTimeout(hudState.statusTimer);
    if (msg) {
      hudState.statusTimer = setTimeout(() => {
        hudState.status = '';
        const cur = hud && hud.querySelector('.hud-status');
        if (cur) cur.textContent = '';
      }, 2200);
    }
  }

  function buildHudSnapshot(status = '') {
    if (isQ()) {
      return { ...activeState(), fps: app.fps, allSlots: [], slotGroups: [], hiddenSlots: [], status };
    }
    return {
      ready: app.ready,
      view: currentViewMode,
      fps: app.fps,
      base: app.base,
      animations: app.animations.slice(),
      allSlots: app.allSlots.slice(),
      slotGroups: app.slotGroups,
      hiddenSlots: Array.from(app.hiddenSlotSet),
      serializedHiddenSlots: serializeHiddenSlots(),
      status,
    };
  }

  function pushHudState(status = '') {
    if (host && typeof host.pushHudState === 'function') {
      host.pushHudState(buildHudSnapshot(status));
    }
  }

  function updateHudFps() {
    if (host && typeof host.pushHudState === 'function') {
      host.pushHudState({ fpsOnly: true, fps: app.fps });
    }
    if (!hud || hud.hidden) return;
    const el = hud.querySelector('.hud-fps');
    if (el) el.textContent = `${app.fps.toFixed(0)} fps`;
  }

  function renderLayersHtml() {
    const q = hudState.filter.trim().toLowerCase();
    const groupsHtml = [];
    for (const g of app.slotGroups) {
      const groupHit = !q || g.key.toLowerCase().includes(q);
      const matchedNames = groupHit ? g.names : g.names.filter((n) => n.toLowerCase().includes(q));
      if (matchedNames.length === 0) continue;
      const hiddenCount = g.names.filter((n) => app.hiddenSlotSet.has(n)).length;
      const allHidden = hiddenCount === g.names.length;
      const partHidden = hiddenCount > 0 && !allHidden;
      const isExpanded = hudState.expanded.has(g.key) || (!!q && !groupHit);
      const badge = g.isBg ? '<span class="hud-badge">背景/特效</span>' : '';
      const countText = partHidden ? `${hiddenCount}/${g.names.length}` : `${g.names.length}`;

      let childrenHtml = '';
      if (isExpanded) {
        childrenHtml =
          '<div class="hud-slot-children">' +
          matchedNames
            .map((name) => {
              const checked = app.hiddenSlotSet.has(name) ? ' checked' : '';
              const dim = checked ? ' is-hidden' : '';
              return `<label class="hud-slot-item${dim}"><input type="checkbox" data-slot="${escapeHtml(name)}"${checked} /><span>${escapeHtml(name)}</span></label>`;
            })
            .join('') +
          '</div>';
      }

      groupsHtml.push(
        `<div class="hud-group">` +
          `<div class="hud-group-row${allHidden ? ' is-hidden' : ''}">` +
            `<button type="button" class="hud-exp" data-expand="${escapeHtml(g.key)}" title="展开/收起">${isExpanded ? '▾' : '▸'}</button>` +
            `<label class="hud-group-label">` +
              `<input type="checkbox" data-group="${escapeHtml(g.key)}"${allHidden ? ' checked' : ''}${partHidden ? ' data-indeterminate="1"' : ''} />` +
              `<span class="hud-group-name">${escapeHtml(g.key)}</span>` +
              `<span class="hud-count">(${countText})</span>` +
              badge +
            `</label>` +
          `</div>` +
          childrenHtml +
        `</div>`
      );
    }

    return (
      `<div class="hud-toolbar">` +
        `<button type="button" class="hud-btn" data-action="preset-bg">去背景预设</button>` +
        `<button type="button" class="hud-btn" data-action="show-all">全部显示</button>` +
        `<button type="button" class="hud-btn hud-btn-primary" data-action="save-hidden">保存到配置</button>` +
        `<button type="button" class="hud-btn" data-action="copy-hidden">复制</button>` +
      `</div>` +
      `<div class="hud-hint">勾选 = 隐藏图层（已隐藏 ${app.hiddenSlotSet.size}/${app.allSlots.length}）<span class="hud-status">${escapeHtml(hudState.status)}</span></div>` +
      `<input type="text" class="hud-search" placeholder="搜索分组或槽位名…" value="${escapeHtml(hudState.filter)}" />` +
      `<div class="hud-list">${groupsHtml.join('') || '<div class="hud-empty">无匹配图层</div>'}</div>`
    );
  }

  function renderHud() {
    if (!hud) return;
    if (app.error) {
      hud.hidden = false;
      hud.innerHTML = `<div class="hud-title">加载失败</div><div class="hud-error">${escapeHtml(app.error)}</div>`;
      return;
    }

    const header =
      `<div class="hud-head">` +
        `<span class="hud-title"><span class="hud-fps">${app.fps.toFixed(0)} fps</span> · D 隐藏</span>` +
        `<div class="hud-tabs">` +
          `<button type="button" class="hud-tab${hudState.tab === 'layers' ? ' active' : ''}" data-tab="layers">图层 (${app.allSlots.length})</button>` +
          `<button type="button" class="hud-tab${hudState.tab === 'anims' ? ' active' : ''}" data-tab="anims">动作 (${app.animations.length})</button>` +
        `</div>` +
      `</div>`;

    let body = '';
    if (hudState.tab === 'layers') {
      body = renderLayersHtml();
    } else {
      const rows = app.animations
        .map((name) => {
          const mark = name === app.base ? ' [base]' : '';
          return `<button type="button" data-anim="${escapeHtml(name)}">${escapeHtml(name)}${mark}</button>`;
        })
        .join('');
      body =
        `<div class="hud-hint">点击试播（叠加在 ${escapeHtml(String(app.base))} 之上）</div>` +
        `<div class="hud-list">${rows}</div>`;
    }

    const prevList = hud.querySelector('.hud-list');
    const prevScroll = prevList ? prevList.scrollTop : 0;
    hud.innerHTML = header + body;
    for (const cb of hud.querySelectorAll('input[data-indeterminate="1"]')) {
      cb.indeterminate = true;
    }
    const nextList = hud.querySelector('.hud-list');
    if (nextList) nextList.scrollTop = prevScroll;
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  hud.addEventListener('click', async (e) => {
    const tabBtn = e.target.closest('button[data-tab]');
    if (tabBtn) {
      hudState.tab = tabBtn.dataset.tab;
      renderHud();
      return;
    }
    const expBtn = e.target.closest('button[data-expand]');
    if (expBtn) {
      const key = expBtn.dataset.expand;
      if (hudState.expanded.has(key)) hudState.expanded.delete(key);
      else hudState.expanded.add(key);
      renderHud();
      return;
    }
    const actBtn = e.target.closest('button[data-action]');
    if (actBtn) {
      const act = actBtn.dataset.action;
      if (act === 'preset-bg') {
        app.hiddenSlotSet = new Set(getBgPresetSlotNames());
        renderHud();
        scheduleRecomputeBounds(true);
        setHudStatus('已应用预设');
      } else if (act === 'show-all') {
        app.hiddenSlotSet.clear();
        renderHud();
        scheduleRecomputeBounds(true);
        setHudStatus('已全部显示');
      } else if (act === 'save-hidden') {
        const res = await saveHiddenSlotsConfig();
        setHudStatus(res && res.ok ? `已保存 (${res.count} 项)` : `保存失败`);
      } else if (act === 'copy-hidden') {
        const text = JSON.stringify(serializeHiddenSlots(), null, 2);
        try {
          await navigator.clipboard.writeText(text);
          setHudStatus('已复制 JSON');
        } catch {
          console.log('[pet] hiddenSlots =', text);
          setHudStatus('已打印到控制台');
        }
      }
      return;
    }
    const btn = e.target.closest('button[data-anim]');
    if (btn) play(btn.dataset.anim);
  });

  hud.addEventListener('change', (e) => {
    const groupCb = e.target.closest('input[data-group]');
    if (groupCb) {
      const key = groupCb.dataset.group;
      const g = app.slotGroups.find((item) => item.key === key);
      if (g) {
        for (const name of g.names) {
          if (groupCb.checked) app.hiddenSlotSet.add(name);
          else app.hiddenSlotSet.delete(name);
        }
        renderHud();
        scheduleRecomputeBounds(true);
      }
      return;
    }
    const slotCb = e.target.closest('input[data-slot]');
    if (slotCb) {
      const name = slotCb.dataset.slot;
      if (slotCb.checked) app.hiddenSlotSet.add(name);
      else app.hiddenSlotSet.delete(name);
      renderHud();
      scheduleRecomputeBounds(true);
    }
  });

  hud.addEventListener('input', (e) => {
    const search = e.target.closest('input.hud-search');
    if (search) {
      const pos = search.selectionStart;
      hudState.filter = search.value;
      renderHud();
      const next = hud.querySelector('input.hud-search');
      if (next) {
        next.focus();
        if (typeof pos === 'number') next.setSelectionRange(pos, pos);
      }
    }
  });

  function isEditableTarget(target) {
    if (!target || typeof target !== 'object') return false;
    const tag = String(target.tagName || '').toUpperCase();
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || !!target.isContentEditable;
  }

  window.addEventListener('keydown', (e) => {
    if (e.isComposing || isEditableTarget(e.target)) return;
    if (e.key === 'd' || e.key === 'D') {
      if (host && typeof host.toggleHud === 'function') {
        if (hud) hud.hidden = true;
        pushHudState();
        host.toggleHud();
      } else if (hud) {
        hud.hidden = !hud.hidden;
        renderHud();
      }
    }
    if (e.key === 'Escape') {
      const chatEl = document.getElementById('chat');
      if (chatEl && chatEl.classList.contains('show')) return;
      resetPetting();
      if (isQ()) {
        qPlayer.reset();
        reportState();
      }
      // 取消按 Esc 退出整个程序，改为停在当前待机画面
    }
  });

  // -------------------------------------------------------------------------
  // 动画控制器：底层循环 + 上层一次性动作（淡入 / 淡出）
  // -------------------------------------------------------------------------
  class AnimController {
    constructor(skeleton, state) {
      this.skeleton = skeleton;
      this.state = state;
      this.action = null;
      this.base = null;
    }

    setBase(name, loop = true) {
      if (!name || this.base === name) return false;
      this.base = name;
      this.state.setAnimation(0, name, loop);
      app.base = name;
      return true;
    }

    /**
     * 在 track 1 上叠加播放一次动作，结束后自动淡出回到待机。
     */
    play(name, opts = {}) {
      const entryAnim = app.data.findAnimation(name);
      if (!entryAnim) throw new Error(`animation not found: ${name}`);

      const fadeIn = Math.max(0, opts.fadeIn ?? CONFIG.fadeIn);
      const fadeOut = Math.max(0, opts.fadeOut ?? CONFIG.fadeOut);
      const from = this.action ? this.action.alpha : 0;

      // 摸头接替普通动作时保留上一帧姿态，其他动作仍按原逻辑清轨。
      const mix = this.action && opts.crossFade;
      if (!mix) this.state.clearTrack(1);
      const entry = this.state.setAnimation(1, name, !!opts.loop);
      if (mix) entry.mixDuration = fadeIn;
      entry.mixBlend = spine.MixBlend.replace;
      // 关键：默认 trackEnd = duration，播完 mix 会被强制归零（瞬间弹回待机）。
      // 设成 MAX 后动画播完会停在第最后一帧，让我们自己控制淡出。
      entry.trackEnd = Number.MAX_VALUE;
      entry.alpha = from;

      this.action = {
        name,
        entry,
        loop: !!opts.loop,
        duration: entryAnim.duration,
        elapsed: 0,
        alpha: from,
        phase: 'in',
        from,
        target: 1,
        t0: performance.now() / 1000,
        dur: fadeIn,
        fadeOut,
      };
      return this.action;
    }

    stopAction(fadeOut = CONFIG.fadeOut) {
      const a = this.action;
      if (!a || a.phase === 'out') return;
      a.phase = 'out';
      a.from = a.alpha;
      a.target = 0;
      a.t0 = performance.now() / 1000;
      a.dur = Math.max(0.001, fadeOut);
    }

    update(dt, now) {
      const a = this.action;
      if (!a) return;

      if (a.phase === 'in' || a.phase === 'hold') a.elapsed += dt;

      // 播完一轮后自动开始淡出
      if (!a.loop && a.phase !== 'out' && a.elapsed >= a.duration) this.stopAction(a.fadeOut);

      if (a.phase === 'in' || a.phase === 'out') {
        const t = Math.min(1, a.dur > 0 ? (now - a.t0) / a.dur : 1);
        const k = t * t * (3 - 2 * t); // smoothstep
        a.alpha = a.from + (a.target - a.from) * k;
        a.entry.alpha = a.alpha;

        if (t >= 1) {
          if (a.phase === 'in') {
            a.phase = 'hold';
            a.alpha = 1;
            a.entry.alpha = 1;
          } else {
            this.state.clearTrack(1);
            this.action = null;
            reportState();
          }
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // 工具
  // -------------------------------------------------------------------------
  function resolveName(name) {
    const all = app.animations;
    if (all.includes(name)) return name;
    const lower = String(name).toLowerCase();
    const ci = all.find((n) => n.toLowerCase() === lower);
    if (ci) return ci;
    const partial = all.find((n) => n.toLowerCase().includes(lower));
    return partial || null;
  }

  function pickByPatterns(patterns, fallback) {
    for (const re of patterns) {
      const hit = app.animations.find((n) => re.test(n));
      if (hit) return hit;
    }
    return fallback;
  }

  function activeState() {
    if (isQ()) {
      const pack = qPlayer.pack;
      return { view: 'q', ready: true, base: pack.base, current: pack.current, animations: pack.names.slice(), error: null };
    }
    return {
      view: currentViewMode,
      ready: app.ready,
      base: app.base,
      current: app.controller && app.controller.action ? app.controller.action.name : app.base,
      animations: app.animations.slice(),
      error: app.error,
    };
  }

  function reportState() {
    if (host) host.reportState(activeState());
  }

  async function switchView(mode) {
    if (mode !== 'q' && mode !== 'head' && mode !== 'full') return;
    resetPetting();
    const request = ++viewRequest;
    clearTimeout(noticeTimer);
    notice.hidden = true;
    if (mode === 'q' && !qPlayer) {
      notice.textContent = '正在加载 Q 版…';
      notice.hidden = false;
      try {
        qLoading ??= import('./qpet.js').then(({ createQPet }) => createQPet(qCanvas));
        qPlayer = await qLoading;
      } catch (err) {
        qLoading = null;
        if (request !== viewRequest) return;
        console.error('[qpet] load failed:', err);
        notice.textContent = 'Q 版加载失败，请检查 siren02.sdp 和 WebGL 2';
        noticeTimer = setTimeout(() => { notice.hidden = true; }, 4500);
        return;
      }
      // 加载期间可能又点了全身或半身，以最后一次选择为准。
      if (request !== viewRequest) return;
      notice.hidden = true;
    }
    if (mode === 'q') {
      if (app.controller?.action) {
        app.state.clearTrack(1);
        app.controller.action = null;
      }
      qPlayer.reset();
      qPlayer.activity.configure(interactionConfig);
      if (!isQ() && interactionConfig.spinOnEnter !== false && !window.pet.chatBusy?.()) {
        qPlayer.twirl(true);
        qPlayer.render(0);
      }
    } else if (isQ()) {
      qPlayer.reset();
    }
    currentViewMode = mode;
    canvas.hidden = isQ();
    qCanvas.hidden = !isQ();
    applyWindowSize();
    updateCamera();
    reportState();
    pushHudState();
  }

  // -------------------------------------------------------------------------
  // 包围盒：遍历所有动画采样，保证任何动作都不会被裁掉
  // -------------------------------------------------------------------------
  function measureBounds(skeleton, animations, maxSteps = 90) {
    const offset = new spine.Vector2();
    const size = new spine.Vector2();
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;

    const minSteps = maxSteps < 20 ? 4 : 8;
    const rate = maxSteps < 20 ? 8 : 24;
    for (const anim of animations) {
      const duration = anim.duration || 0.5;
      const steps = Math.max(minSteps, Math.min(maxSteps, Math.ceil(duration * rate)));
      for (let i = 0; i <= steps; i++) {
        const t = (duration * i) / steps;
        skeleton.setToSetupPose();
        anim.apply(skeleton, t, t, false, [], 1, spine.MixBlend.setup, spine.MixDirection.mixIn);
        applyHiddenSlots(skeleton);
        skeleton.updateWorldTransform();
        skeleton.getBounds(offset, size);
        if (!Number.isFinite(offset.x) || !Number.isFinite(offset.y)) continue;
        if (!Number.isFinite(size.x) || !Number.isFinite(size.y) || size.x <= 0 || size.y <= 0) continue;
        minX = Math.min(minX, offset.x);
        minY = Math.min(minY, offset.y);
        maxX = Math.max(maxX, offset.x + size.x);
        maxY = Math.max(maxY, offset.y + size.y);
      }
    }

    if (!Number.isFinite(minX) || maxX <= minX || maxY <= minY) return null;
    return {
      minX,
      minY,
      maxX,
      maxY,
      w: maxX - minX,
      h: maxY - minY,
      cx: (minX + maxX) / 2,
      cy: (minY + maxY) / 2,
    };
  }

  function updateCamera() {
    if (isQ() || !app.ready || !app.bounds) return;
    const cam = app.renderer.camera;
    const dpr = Math.min(window.devicePixelRatio || 1, CONFIG.maxPixelRatio);
    const cssW = canvas.clientWidth || window.innerWidth || 1;
    const cssH = canvas.clientHeight || window.innerHeight || 1;
    const pw = Math.max(1, Math.round(cssW * dpr));
    const ph = Math.max(1, Math.round(cssH * dpr));

    if (canvas.width !== pw || canvas.height !== ph) {
      canvas.width = pw;
      canvas.height = ph;
    }
    app.gl.viewport(0, 0, pw, ph);

    // 取景区域 = 包围盒顶部的一段，比例由当前视角决定；窗口尺寸用的是同一个比例，
    // 所以相机缩放后角色刚好填满小窗口，既不会被裁掉也不会留大片透明。
    const view = CONFIG.views[currentViewMode] || CONFIG.views.full;
    const regionW = app.bounds.w * view.width;
    const regionH = app.bounds.h * view.height;
    const regionCY = app.bounds.maxY - regionH / 2;

    const pad = 1 + CONFIG.padding * 2;
    const s = Math.min(pw / (regionW * pad), ph / (regionH * pad));

    cam.viewportWidth = pw;
    cam.viewportHeight = ph;
    cam.zoom = 1 / s;
    cam.position.x = app.bounds.cx;
    cam.position.y = regionCY;
    cam.update();
  }

  /** 按包围盒 + 固定视角比例重算窗口尺寸 */
  function applyWindowSize() {
    if (isQ()) {
      if (host) host.resize(320, 360, currentViewMode);
      return;
    }
    if (!app.bounds) return;
    const view = CONFIG.views[currentViewMode] || CONFIG.views.full;
    const pxPerUnit = CONFIG.displayHeight / app.bounds.h;
    const baseW = Math.ceil(app.bounds.w * pxPerUnit) + 16;
    const baseH = Math.ceil(app.bounds.h * pxPerUnit) + 16;
    const k = view.scale || 1;
    if (host) host.resize(Math.round(baseW * view.width * k), Math.round(baseH * view.height * k), currentViewMode);
  }

  // -------------------------------------------------------------------------
  // 加载
  // -------------------------------------------------------------------------
  async function load() {
    const ctx = new spine.ManagedWebGLRenderingContext(canvas, {
      alpha: true, // 关键：WebGL 后备缓冲必须带 alpha，否则就是黑底
      premultipliedAlpha: true,
      antialias: true,
      preserveDrawingBuffer: false,
    });
    app.ctx = ctx;
    app.gl = ctx.gl;

    // 关键：twoColorTint = true，与官方 SpinePlayer 4.1 的着色器配置一致
    app.renderer = new spine.SceneRenderer(canvas, ctx, true);

    const assets = new spine.AssetManager(ctx, '');
    assets.loadBinary(CONFIG.skel);
    assets.loadTextureAtlas(CONFIG.atlas);
    await assets.loadAll();

    const atlas = assets.get(CONFIG.atlas);
    const binary = new spine.SkeletonBinary(new spine.AtlasAttachmentLoader(atlas));
    const data = binary.readSkeletonData(assets.get(CONFIG.skel));

    const skeleton = new spine.Skeleton(data);
    if (data.skins.length) {
      skeleton.setSkinByName(data.skins[0].name);
      skeleton.setSlotsToSetupPose();
    }

    const stateData = new spine.AnimationStateData(data);
    stateData.defaultMix = CONFIG.defaultMix;
    const state = new spine.AnimationState(stateData);

    app.data = data;
    app.skeleton = skeleton;
    app.stateData = stateData;
    app.state = state;
    app.animations = data.animations.map((a) => a.name);
    app.allSlots = data.slots.map((s) => s.name);
    app.slotGroups = buildSlotGroups(data.slots);
    setHiddenPatterns(CONFIG.hiddenSlots);

    app.controller = new AnimController(skeleton, state);

    const base = pickByPatterns(CONFIG.basePatterns, app.animations[0]);
    app.controller.setBase(base, true);

    app.bounds = measureBounds(skeleton, data.animations) || {
      minX: -100,
      minY: -100,
      maxX: 100,
      maxY: 100,
      w: 200,
      h: 200,
      cx: 0,
      cy: 0,
    };

    // 按包围盒比例把窗口收缩到「刚好包住角色」，透明空白区最小
    applyWindowSize();

    app.ready = true;
    updateCamera();

    if (host) {
      host.ready(activeState());
    }
    renderHud();
    pushHudState();
    console.log('[pet] loaded', app.animations.length, 'animations, base =', base);
  }

  // -------------------------------------------------------------------------
  // 对外 API
  // -------------------------------------------------------------------------
  function play(name, opts) {
    resetPetting();
    if (isQ()) {
      const aliases = { talk_start: 'talk_1', talk: 'talk_1', speak: 'talk_1', talk_end: qPlayer.pack.base, think: 'talk_idle' };
      const resolved = aliases[name] || name;
      if (!qPlayer.pack.names.includes(resolved)) return { ok: false, error: '无此 Q 版动作' };
      qPlayer.stopTwirl();
      if (Object.hasOwn(aliases, name)) {
        qPlayer.dizziness.reset();
        if (name === 'think') {
          qPlayer.activity.faceFrontSmooth(0.45);
        }
        qPlayer.activity.setTalking(resolved === 'talk_1');
        reportState();
        return { ok: true, name: resolved };
      }
      qPlayer.activity.interrupt();
      qPlayer.activity.setTalking(false);
      qPlayer.dizziness.reset();
      if (!qPlayer.pack.play(resolved, opts?.loop)) return { ok: false, error: '无此 Q 版动作' };
      reportState();
      return { ok: true, name: resolved };
    }
    if (!app.ready) return { ok: false, error: 'not ready' };
    const resolved = resolveName(name);
    if (!resolved) {
      const msg = `unknown animation "${name}". available: ${app.animations.join(', ')}`;
      console.warn('[pet]', msg);
      return { ok: false, error: msg };
    }
    try {
      app.controller.play(resolved, opts);
      reportState();
      return { ok: true, name: resolved };
    } catch (err) {
      return { ok: false, error: String(err) };
    }
  }

  function setBase(name) {
    if (isQ()) return name === qPlayer.pack.base ? play(name) : { ok: false, error: 'Q 版待机固定为 ' + qPlayer.pack.base };
    const resolved = resolveName(name);
    if (!resolved) return { ok: false, error: `unknown animation "${name}"` };
    if (app.controller && app.controller.action) {
      app.controller.stopAction();
    }
    app.controller.setBase(resolved, true);
    reportState();
    pushHudState();
    return { ok: true, name: resolved };
  }

  function stop() {
    resetPetting();
    if (isQ()) play(qPlayer.pack.base);
    else if (app.controller) app.controller.stopAction();
  }

  window.pet = {
    play,
    setBase,
    stop,
    animations: () => activeState().animations,
    hiddenSlots: () => serializeHiddenSlots(),
    setHiddenSlots: (patterns) => {
      setHiddenPatterns(patterns);
      if (hud && !hud.hidden) renderHud();
      pushHudState();
      scheduleRecomputeBounds(true);
      return serializeHiddenSlots();
    },
    saveHiddenSlots: () => saveHiddenSlotsConfig(),
    state: activeState,
  };

  if (host) {
    host.onAction(({ name, ...opts }) => {
      const result = play(name, opts);
      host.actionResult(result);
    });
    host.onCommand((cmd) => {
      if (!cmd) return;
      if (cmd.type === 'menu-open') {
        menuOpen = cmd.open;
        if (menuOpen) resetPetting();
        if (menuOpen && isQ()) {
          qPlayer.stopTwirl();
          qPlayer.activity.interrupt();
        }
      } else if (cmd.type === 'q-twirl' && isQ() && !pointer && !window.pet.chatBusy?.()) {
        qPlayer.twirl();
      } else if (cmd.type === 'recover-dizziness' && isQ()) {
        qPlayer.dizziness.reset();
        reportState();
      } else if (cmd.type === 'zoom') {
        resetPetting();
        if (isQ()) qPlayer.activity.interrupt();
        zoomHint.textContent = cmd.percent + '%' + (cmd.limited ? ' · 已适配窗口' : '');
        zoomHint.classList.add('show');
        clearTimeout(zoomHintTimer);
        zoomHintTimer = setTimeout(() => zoomHint.classList.remove('show'), 1000);
      } else if (cmd.type === 'base') {
        setBase(cmd.name);
      } else if (cmd.type === 'stop') {
        stop();
      } else if (cmd.type === 'view') {
        switchView(cmd.mode);
      }
    });
    if (typeof host.onHudAction === 'function') {
      host.onHudAction(async (payload) => {
        if (!payload) return;
        const { type } = payload;
        if (isQ() && type !== 'play-anim') return;
        if (type === 'preset-bg') {
          app.hiddenSlotSet = new Set(getBgPresetSlotNames());
          scheduleRecomputeBounds(true);
          pushHudState('已应用预设');
        } else if (type === 'show-all') {
          app.hiddenSlotSet.clear();
          scheduleRecomputeBounds(true);
          pushHudState('已全部显示');
        } else if (type === 'toggle-group') {
          const g = app.slotGroups.find((item) => item.key === payload.key);
          if (g) {
            for (const name of g.names) {
              if (payload.hidden) app.hiddenSlotSet.add(name);
              else app.hiddenSlotSet.delete(name);
            }
            scheduleRecomputeBounds(true);
            pushHudState();
          }
        } else if (type === 'toggle-slot') {
          if (payload.hidden) app.hiddenSlotSet.add(payload.name);
          else app.hiddenSlotSet.delete(payload.name);
          scheduleRecomputeBounds(true);
          pushHudState();
        } else if (type === 'save-hidden') {
          const res = await saveHiddenSlotsConfig();
          pushHudState(res && res.ok ? `已保存 (${res.count} 项)` : '保存失败');
        } else if (type === 'play-anim' && payload.name) {
          play(payload.name);
        }
      });
    }
  }

  // -------------------------------------------------------------------------
  // 交互：拖拽 + 点击
  // -------------------------------------------------------------------------
  let pointer = null;
  let pettingConfig = window.appConfig?.petting;
  let petting = null;
  let petAction = null;
  let ui = window.appConfig?.ui || {};
  let interactions;
  const outlines = {};
  for (const name of ['face', 'chest']) {
    const el = document.createElement('div');
    el.className = 'click-zone ' + name;
    el.hidden = true;
    stage.append(el);
    outlines[name] = el;
  }

  function currentZones() {
    if (!interactions || !(isQ() ? qPlayer : app.ready)) return {};
    const points = isQ() ? qPlayer.clickPoints() : spineHeadArea(true);
    return interactions.clickZones(points, isQ(), ui);
  }

  function interactionBlocked() {
    return menuOpen || document.hidden || window.pet.chatBusy?.() ||
      window.pet.dizzyVoice?.playing || (isQ() && ['stun', 'death'].includes(qPlayer?.pack.current));
  }

  function zoneAt(e) {
    if (!interactions || interactionBlocked()) return null;
    const rect = stage.getBoundingClientRect();
    return interactions.hitZone(currentZones(), e.clientX - rect.left, e.clientY - rect.top);
  }

  function drawZones() {
    const zones = ui.showClickZones ? currentZones() : {};
    for (const [name, el] of Object.entries(outlines)) {
      const area = zones[name];
      el.hidden = !area;
      if (!area) continue;
      el.style.left = (area.x - area.rx) + 'px';
      el.style.top = (area.y - area.ry) + 'px';
      el.style.width = (area.rx * 2) + 'px';
      el.style.height = (area.ry * 2) + 'px';
    }
  }

  let spineHeadArea;
  const headVector = new spine.Vector3();
  import('./petting.js').then(module => {
    interactions = module;
    window.pet.pickLine = module.createPicker(module.presetGroups(window.appConfig || {}));
    const { createPetting, spineHead } = module;
    spineHeadArea = landmarks => spineHead(app.skeleton, app.renderer.camera,
      canvas.clientWidth, canvas.clientHeight, headVector, landmarks);
    petting = createPetting(stage, () => {
      if (isQ()) {
        qPlayer.activity.interrupt();
        if (qPlayer.pack.play('talk_2', false, false, 0.15)) petAction = 'talk_2';
      } else if (app.animations.includes('delight')) {
        petAction = app.controller.play('delight', { crossFade: true });
      }
      reportState();
    }, () => window.pet.pettingVoice, (group, event) => window.pet.pickLine?.(group, event));
  }).catch(err => console.warn('[摸头] 加载失败', err));

  function resetPetting() {
    stage.classList.remove('clickable');
    petting?.reset();
    window.pet.faceVoice?.stop();
    window.pet.chestVoice?.stop();
    if (!petAction) return;
    if (isQ() && qPlayer.pack.current === petAction) qPlayer.pack.play(qPlayer.pack.base);
    if (!isQ() && app.controller?.action === petAction) app.controller.stopAction();
    petAction = null;
    reportState();
  }

  let hoverPoint = null;
  let nextHoverCheck = 0;
  function updateHover(e, hoverOnly = false) {
    if (!hoverOnly) hoverPoint = e;
    nextHoverCheck = performance.now() + 100;
    stage.classList.toggle('clickable', e.pointerType === 'mouse' && !e.buttons && !!zoneAt(e));
    if (!petting || !pettingConfig?.enabled || e.buttons || e.pointerType !== 'mouse' || interactionBlocked()) {
      petting?.leave();
      return;
    }
    if (isQ()) {
      petting.move(e, qPlayer.headArea(), pettingConfig, hoverOnly);
    } else if (app.ready) {
      petting.move(e, spineHeadArea(), pettingConfig, hoverOnly);
    }
  }

  const zoomHint = document.getElementById('zoom-hint');
  let zoomHintTimer;
  let wheelEnabled = window.appConfig?.ui?.allowWheelZoom === true;
  function normalizeFpsLimit(val) {
    const n = Number(val);
    return [0, 15, 30, 60, 120, 144].includes(n) ? n : 60;
  }
  function normalizeIdleInterval(val) {
    const n = Math.round(Number(val));
    return Number.isFinite(n) && n >= 1 && n <= 3600 ? n : 20;
  }
  let fpsLimit = normalizeFpsLimit(window.appConfig?.ui?.fpsLimit);
  let idleOverlayTimer = 0;
  let idleOverlayLastName = '';
  let idleOverlayCfg = {
    enabled: window.appConfig?.ui?.idleOverlayEnabled === true,
    action: String(window.appConfig?.ui?.idleOverlayAction || '__random__').trim() || '__random__',
    intervalSec: normalizeIdleInterval(window.appConfig?.ui?.idleOverlayIntervalSec),
    pool: Array.isArray(window.appConfig?.ui?.idleOverlayPool) ? window.appConfig.ui.idleOverlayPool.filter(Boolean) : [],
  };

  function clearIdleOverlayTimer() {
    if (idleOverlayTimer) {
      clearTimeout(idleOverlayTimer);
      idleOverlayTimer = 0;
    }
  }

  function scheduleIdleOverlay(delayMs) {
    clearIdleOverlayTimer();
    if (!idleOverlayCfg.enabled) return;
    idleOverlayTimer = setTimeout(runIdleOverlayTick, Math.max(1000, delayMs));
  }

  function runIdleOverlayTick() {
    idleOverlayTimer = 0;
    if (!idleOverlayCfg.enabled) return;
    // 若当前正在播动作、互动或聊天，等动作彻底结束后再重新按完整间隔计时（绝不打断）
    if (
      isQ() || !app.ready || !app.controller || !app.animations.length ||
      pointer || menuOpen || document.hidden || petting?.active || window.pet.chatBusy?.() ||
      window.pet.dizzyVoice?.playing || window.pet.pettingVoice?.playing ||
      window.pet.faceVoice?.playing || window.pet.chestVoice?.playing ||
      app.controller.action
    ) {
      scheduleIdleOverlay(1000);
      return;
    }

    const baseName = app.controller.base;
    let chosen = '';
    if (idleOverlayCfg.action && idleOverlayCfg.action !== '__random__' && app.animations.includes(idleOverlayCfg.action)) {
      chosen = idleOverlayCfg.action;
    } else {
      const candidates = app.animations.filter((n) => n !== baseName && !/idle/i.test(n));
      const allPool = candidates.length ? candidates : app.animations.filter((n) => n !== baseName);
      const selected = idleOverlayCfg.pool.length
        ? allPool.filter((n) => idleOverlayCfg.pool.includes(n))
        : [];
      const pool = selected.length ? selected : allPool;
      if (!pool.length) {
        scheduleIdleOverlay(idleOverlayCfg.intervalSec * 1000);
        return;
      }
      const fresh = pool.filter((n) => n !== idleOverlayLastName);
      const pickPool = fresh.length ? fresh : pool;
      chosen = pickPool[Math.floor(Math.random() * pickPool.length)];
    }
    if (!chosen) {
      scheduleIdleOverlay(idleOverlayCfg.intervalSec * 1000);
      return;
    }
    idleOverlayLastName = chosen;
    play(chosen, { loop: false });
    // 取动作自身时长，等动作完整播完后再额外等待 intervalSec 秒，彻底避免中途打断
    const animObj = app.data?.findAnimation?.(chosen);
    const animMs = animObj && Number.isFinite(animObj.duration) ? Math.ceil(animObj.duration * 1000) : 2000;
    scheduleIdleOverlay(animMs + idleOverlayCfg.intervalSec * 1000);
  }

  function configureIdleOverlay(nextUi) {
    idleOverlayCfg = {
      enabled: nextUi?.idleOverlayEnabled === true,
      action: String(nextUi?.idleOverlayAction || '__random__').trim() || '__random__',
      intervalSec: normalizeIdleInterval(nextUi?.idleOverlayIntervalSec),
      pool: Array.isArray(nextUi?.idleOverlayPool) ? nextUi.idleOverlayPool.filter(Boolean) : [],
    };
    scheduleIdleOverlay(idleOverlayCfg.intervalSec * 1000);
  }
  configureIdleOverlay(window.appConfig?.ui);

  host?.onConfigUpdated((cfg) => {
    if (cfg.changed === 'settings' && cfg.dialogues && interactions) {
      window.pet.pickLine = interactions.createPicker(interactions.presetGroups({ ...window.appConfig, ...cfg }));
      resetPetting();
    }
    if ((cfg.changed === 'petting' || cfg.changed === 'settings') && cfg.petting) {
      pettingConfig = cfg.petting;
      resetPetting();
    }
    if (cfg.ui) {
      ui = cfg.ui;
      wheelEnabled = ui.allowWheelZoom === true;
      fpsLimit = normalizeFpsLimit(ui.fpsLimit);
      configureIdleOverlay(ui);
      drawZones();
    }
    if ((cfg.changed === 'qInteraction' || cfg.changed === 'settings') && cfg.qInteraction) {
      const old = interactionConfig;
      interactionConfig = cfg.qInteraction;
      qPlayer?.activity.configure(interactionConfig);
      if (JSON.stringify(old.dizziness) !== JSON.stringify(interactionConfig.dizziness)) qPlayer?.dizziness.reset();
      if (isQ()) reportState();
    }
  });
  let wheelDelta = 0;
  let lastWheel = 0;
  stage.addEventListener('wheel', (e) => {
    if (!wheelEnabled || !host || pointer || e.buttons || e.ctrlKey || !e.deltaY || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
    e.preventDefault();
    // 合并高精度滚轮的小幅事件，普通滚轮每格调整一次。
    const now = performance.now();
    if (now - lastWheel > 180 || wheelDelta * e.deltaY < 0) wheelDelta = 0;
    lastWheel = now;
    wheelDelta += e.deltaY;
    if (e.deltaMode === 0 && Math.abs(wheelDelta) < 40) return;
    host.wheelZoom(wheelDelta < 0 ? 1 : -1);
    wheelDelta = 0;
  }, { passive: false });

  stage.addEventListener('pointerenter', e => { hovered = true; hoverPoint = e; nextHoverCheck = 0; });
  stage.addEventListener('pointerleave', () => { hovered = false; hoverPoint = null; stage.classList.remove('clickable'); petting?.leave(); });
  stage.addEventListener('pointerdown', (e) => {
    hoverPoint = null;
    resetPetting();
    const rotate = e.button === 1 && isQ();
    if (e.button !== 0 && !rotate) return;
    const zone = rotate ? null : zoneAt(e);
    if (rotate) e.preventDefault(); // 阻止中键触发浏览器自动滚动
    if (isQ()) {
      qPlayer.stopTwirl();
      qPlayer.activity.interrupt();
      if (!window.pet.chatBusy?.()) qPlayer.dizziness.start(e, rotate, interactionConfig.dizziness);
    }
    pointer = { sx: e.screenX, sy: e.screenY, t: performance.now(), moved: false, id: e.pointerId, rotate, zone };
    try {
      stage.setPointerCapture(e.pointerId);
    } catch {}
    if (host && !rotate) host.dragStart();
  });

  stage.addEventListener('pointermove', (e) => {
    if (!pointer) return updateHover(e);
    if (pointer.id !== e.pointerId) return;
    if (isQ()) qPlayer.dizziness.sample(e);
    if (pointer.rotate) {
      qPlayer.rotate(e.screenX - pointer.sx);
      pointer.sx = e.screenX;
      return;
    }
    if (Math.abs(e.screenX - pointer.sx) + Math.abs(e.screenY - pointer.sy) > 4) pointer.moved = true;
  });

  function endPointer(e) {
    if (!pointer || pointer.id !== e.pointerId) return;
    if (e.type === 'pointerup' && hovered) {
      hoverPoint = e;
      nextHoverCheck = 0;
    }
    if (isQ()) {
      const before = qPlayer.pack.current;
      if (window.pet.chatBusy?.()) qPlayer.dizziness.reset();
      else qPlayer.dizziness.end(e);
      if (before !== qPlayer.pack.current) reportState();
    }
    const zone = interactions?.isZoneClick(pointer, e, performance.now()) &&
      pointer.zone === zoneAt(e) ? pointer.zone : null;
    const id = pointer.id;
    if (host && !pointer.rotate) host.dragEnd(pointer.moved);
    pointer = null;
    try {
      stage.releasePointerCapture(id);
    } catch {}
    if (!zone) return;
    const action = isQ()
      ? (zone === 'face' ? 'talk_1' : 'talk_2')
      : (zone === 'face' ? 'surprise' : 'special');
    // play 会清理上一轮互动，气泡要在动作开始后显示。
    if (play(action).ok) {
      const area = isQ() ? qPlayer.headArea() : spineHeadArea();
      const line = petting.clickReaction(zone, area, ui.clickBubble !== false);
      if (ui.clickVoice !== false && line != null) window.pet[zone + 'Voice']?.play(String(line));
    }
  }

  stage.addEventListener('pointerup', endPointer);
  stage.addEventListener('pointercancel', endPointer);
  stage.addEventListener('lostpointercapture', endPointer);

  stage.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    if (host) host.contextMenu();
  });

  // -------------------------------------------------------------------------
  // 主循环
  // -------------------------------------------------------------------------
  let last = performance.now();
  let lastFpsAt = last;

  /** 渲一帧后回读像素，确认真的画出了带 alpha 的内容（而不是黑底/空画面） */
  function logCoverage() {
    try {
      const w = canvas.width;
      const h = canvas.height;
      const px = new Uint8Array(w * h * 4);
      app.gl.readPixels(0, 0, w, h, app.gl.RGBA, app.gl.UNSIGNED_BYTE, px);
      let opaque = 0;
      for (let i = 3; i < px.length; i += 4) if (px[i] > 8) opaque++;
      app.coverage = Number(((opaque / (w * h)) * 100).toFixed(1));
      console.log(`[pet] ${w}x${h} frame, alpha coverage ${app.coverage}%`);
    } catch (err) {
      console.warn('[pet] coverage check failed:', err);
    }
  }

  let frameTimerId = 0;
  let frameRafId = 0;

  function scheduleNextFrame(renderedAt) {
    // Windows setTimeout 最小系统滴答约 15.6ms：
    // - 60 / 120 / 144 fps 不能走 setTimeout，否则 60fps 会被拖成 35~45fps；直接走纯 rAF 保满帧。
    // - 仅 15 / 30 fps 才用 setTimeout 真休眠，且提前 16ms 唤醒交给 rAF 对齐 VSync，确保不掉帧。
    if (fpsLimit > 0 && fpsLimit <= 30) {
      const interval = 1000 / fpsLimit;
      const elapsed = performance.now() - renderedAt;
      const waitMs = interval - elapsed - 16;
      if (waitMs >= 8) {
        frameTimerId = setTimeout(() => {
          frameTimerId = 0;
          frameRafId = requestAnimationFrame(frame);
        }, Math.floor(waitMs));
        return;
      }
    }
    frameRafId = requestAnimationFrame(frame);
  }

  function frame(now) {
    frameRafId = 0;
    if (fpsLimit > 0) {
      const interval = 1000 / fpsLimit;
      if (now - last < interval - 1.5) {
        scheduleNextFrame(last);
        return;
      }
    }
    const dtRaw = (now - last) / 1000;
    // 对齐目标帧相位，防止高刷屏下累计误差把 60fps 拖成 48fps
    if (fpsLimit > 0 && dtRaw < 0.25) {
      const interval = 1000 / fpsLimit;
      const steps = Math.max(1, Math.floor((now - last + 1.5) / interval));
      last = Math.min(now, last + steps * interval);
    } else {
      last = now;
    }
    const dt = Math.min(dtRaw, 0.1) * CONFIG.timeScale;

    if (isQ()) {
      const before = qPlayer.pack.current;
      const blocked = !!pointer || menuOpen || document.hidden || petting?.active || window.pet.dizzyVoice?.playing || window.pet.pettingVoice?.playing ||
        window.pet.faceVoice?.playing || window.pet.chestVoice?.playing;
      qPlayer.render(dt, blocked, hovered);
      if (qPlayer.pack.current === qPlayer.pack.base) petAction = null;
      if (before !== qPlayer.pack.current) reportState();
    } else if (app.ready) {
      updateCamera();

      app.controller.update(dt, now / 1000);

      app.skeleton.setToSetupPose();
      app.state.update(dt);
      app.state.apply(app.skeleton);
      applyHiddenSlots(app.skeleton);
      app.skeleton.updateWorldTransform();

      const gl = app.gl;
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      app.renderer.begin();
      app.renderer.drawSkeleton(app.skeleton, true); // true = 图集使用 PMA
      app.renderer.end();

      app.frameCount = (app.frameCount || 0) + 1;
      if (app.frameCount === 20) logCoverage();
    }
    if (ui.showClickZones) drawZones();
    // 角色动画可能让头部移进或移出静止的鼠标，只刷新手形，不累计抚摸。
    if (hovered && hoverPoint && !pointer && now >= nextHoverCheck) updateHover(hoverPoint, true);
    if (app.ready || isQ()) {
      app.frames++;
      if (now - lastFpsAt >= 500) {
        app.fps = (app.frames * 1000) / (now - lastFpsAt);
        app.frames = 0;
        lastFpsAt = now;
        updateHudFps();
      }
    }

    scheduleNextFrame(now);
  }

  frameRafId = requestAnimationFrame(frame);
  window.addEventListener('resize', updateCamera);

  load().then(() => {
    if (initialView === 'q' && !viewRequest) return switchView('q');
  }).catch((err) => {
    app.error = String((err && err.message) || err);
    console.error('[pet] load failed:', err);
    renderHud();
    if (host) host.ready({ animations: [], base: null, error: app.error });
  });
})();
