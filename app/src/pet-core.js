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
    // 点击角色时播放的候选动作
    tapPatterns: [/action/i, /surprise/i, /delight/i, /happy/i, /touch/i, /tap/i],

    // 两套固定视角：width/height = 取景区域相对包围盒的比例，
    // scale = 窗口相对基准的最终倍率（半身固定 1.5x）
    views: {
      full: { width: 1.0, height: 1.0, scale: 1.0 },
      head: { width: 0.60, height: 0.35, scale: 1.5 },
    },
  };

  const host = window.petHost || null;
  const canvas = document.getElementById('pet');
  const hud = document.getElementById('hud');

  // 当前视角模式（右键菜单控制，只有 full / head 两种固定视角）
  // 初始值来自 config/config.json 的 ui.defaultView，非法值回退到 full
  const initialView = (window.appConfig && window.appConfig.ui && window.appConfig.ui.defaultView) || 'full';
  let currentViewMode = CONFIG.views[initialView] ? initialView : 'full';

  const app = {
    ctx: null,
    gl: null,
    renderer: null,
    skeleton: null,
    state: null,
    stateData: null,
    data: null,
    assets: null,
    controller: null,
    bounds: null,
    animations: [],
    base: null,
    ready: false,
    error: null,
    frames: 0,
    fps: 0,
  };

  // -------------------------------------------------------------------------
  // HUD（按 D 显示 / 隐藏，用来确认模型里到底有哪些动作名）
  // -------------------------------------------------------------------------
  function renderHud() {
    if (!hud) return;
    if (app.error) {
      hud.hidden = false;
      hud.innerHTML = `<div class="hud-title">加载失败</div><div class="hud-error">${escapeHtml(app.error)}</div>`;
      return;
    }
    const rows = app.animations
      .map((name) => {
        const mark = name === app.base ? ' [base]' : '';
        return `<button data-anim="${escapeHtml(name)}">${escapeHtml(name)}${mark}</button>`;
      })
      .join('');
    hud.innerHTML =
      `<div class="hud-title">${app.fps.toFixed(0)} fps · ${app.animations.length} animations · D 隐藏</div>` +
      `<div style="opacity:.65;margin-bottom:6px">点击试播（叠加在 ${escapeHtml(String(app.base))} 之上）</div>` +
      rows;
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  hud.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-anim]');
    if (btn) play(btn.dataset.anim);
  });

  function isEditableTarget(target) {
    if (!target || typeof target !== 'object') return false;
    const tag = String(target.tagName || '').toUpperCase();
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || !!target.isContentEditable;
  }

  window.addEventListener('keydown', (e) => {
    if (e.isComposing || isEditableTarget(e.target)) return;
    if (e.key === 'd' || e.key === 'D') {
      hud.hidden = !hud.hidden;
      renderHud();
    }
    if (e.key === 'Escape') {
      const chatEl = document.getElementById('chat');
      if (chatEl && chatEl.classList.contains('show')) return;
      host && host.quit();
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

      // 先清空 track 1，避免 spine 自动 crossfade 和我们手动的 alpha 打架
      this.state.clearTrack(1);
      const entry = this.state.setAnimation(1, name, !!opts.loop);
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

  function pickByPatterns(patterns, fallback, animations = app.animations) {
    for (const re of patterns) {
      const hit = animations.find((n) => re.test(n));
      if (hit) return hit;
    }
    return fallback;
  }

  function reportState() {
    if (!host) return;
    host.reportState({
      ready: app.ready,
      base: app.base,
      current: app.controller && app.controller.action ? app.controller.action.name : app.base,
      animations: app.animations,
      error: app.error,
    });
  }

  // -------------------------------------------------------------------------
  // 包围盒：遍历所有动画采样，保证任何动作都不会被裁掉
  // -------------------------------------------------------------------------
  function measureBounds(skeleton, animations) {
    const offset = new spine.Vector2();
    const size = new spine.Vector2();
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;

    for (const anim of animations) {
      const duration = anim.duration || 0.5;
      const steps = Math.max(8, Math.min(90, Math.ceil(duration * 24)));
      for (let i = 0; i <= steps; i++) {
        const t = (duration * i) / steps;
        skeleton.setToSetupPose();
        anim.apply(skeleton, t, t, false, [], 1, spine.MixBlend.setup, spine.MixDirection.mixIn);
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
    if (!app.ready || !app.bounds) return;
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
    if (!app.bounds) return;
    const view = CONFIG.views[currentViewMode] || CONFIG.views.full;
    const pxPerUnit = CONFIG.displayHeight / app.bounds.h;
    const baseW = Math.ceil(app.bounds.w * pxPerUnit) + 16;
    const baseH = Math.ceil(app.bounds.h * pxPerUnit) + 16;
    const k = view.scale || 1;
    if (host) host.resize(Math.round(baseW * view.width * k), Math.round(baseH * view.height * k));
  }

  // -------------------------------------------------------------------------
  // 加载
  // -------------------------------------------------------------------------
  let loadSeq = 0;

  function ensureRenderer() {
    if (app.renderer && app.ctx) return;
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
  }

  /** 加载指定 Spine 模型；成功后原子替换当前骨架并释放旧贴图资源。 */
  async function loadModel(model) {
    const seq = ++loadSeq;
    const skelPath = (model && model.skel) || CONFIG.skel;
    const atlasPath = (model && model.atlas) || CONFIG.atlas;
    ensureRenderer();

    const assets = new spine.AssetManager(app.ctx, '');
    try {
      assets.loadBinary(skelPath);
      assets.loadTextureAtlas(atlasPath);
      await assets.loadAll();
    } catch (err) {
      try {
        assets.dispose();
      } catch {}
      throw err;
    }

    if (seq !== loadSeq) {
      try {
        assets.dispose();
      } catch {}
      return false;
    }

    let data;
    let skeleton;
    let stateData;
    let state;
    let animations;
    let base;
    let bounds;
    try {
      const atlas = assets.get(atlasPath);
      const binary = new spine.SkeletonBinary(new spine.AtlasAttachmentLoader(atlas));
      data = binary.readSkeletonData(assets.get(skelPath));

      skeleton = new spine.Skeleton(data);
      if (data.skins.length) {
        skeleton.setSkinByName(data.skins[0].name);
        skeleton.setSlotsToSetupPose();
      }

      stateData = new spine.AnimationStateData(data);
      stateData.defaultMix = CONFIG.defaultMix;
      state = new spine.AnimationState(stateData);

      animations = data.animations.map((a) => a.name);
      base = pickByPatterns(CONFIG.basePatterns, animations[0], animations);
      bounds = measureBounds(skeleton, data.animations) || {
        minX: -100,
        minY: -100,
        maxX: 100,
        maxY: 100,
        w: 200,
        h: 200,
        cx: 0,
        cy: 0,
      };
    } catch (err) {
      try {
        assets.dispose();
      } catch {}
      throw err;
    }

    // 一次性切换状态，加载失败时不会丢掉旧模型
    const oldAssets = app.assets;
    app.data = data;
    app.skeleton = skeleton;
    app.stateData = stateData;
    app.state = state;
    app.animations = animations;
    app.bounds = bounds;
    app.controller = new AnimController(skeleton, state);
    app.controller.setBase(base, true);
    app.ready = true;
    app.error = null;
    app.assets = assets;
    CONFIG.skel = skelPath;
    CONFIG.atlas = atlasPath;

    if (oldAssets && oldAssets !== assets) {
      try {
        oldAssets.dispose();
      } catch {}
    }

    // 按包围盒比例把窗口收缩到「刚好包住角色」，透明空白区最小
    applyWindowSize();
    updateCamera();

    if (host) {
      host.ready({ animations: app.animations, base, error: null });
    }
    renderHud();
    console.log('[pet] loaded', app.animations.length, 'animations, base =', base, 'model =', skelPath);
    return true;
  }

  async function load() {
    await loadModel({ skel: CONFIG.skel, atlas: CONFIG.atlas });
  }

  // -------------------------------------------------------------------------
  // 对外 API
  // -------------------------------------------------------------------------
  function play(name, opts) {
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
    const resolved = resolveName(name);
    if (!resolved) return { ok: false, error: `unknown animation "${name}"` };
    if (app.controller && app.controller.action) {
      app.controller.stopAction();
    }
    app.controller.setBase(resolved, true);
    reportState();
    return { ok: true, name: resolved };
  }

  window.pet = {
    play,
    setBase,
    stop: () => app.controller && app.controller.stopAction(),
    animations: () => app.animations.slice(),
    model: () => ({ skel: CONFIG.skel, atlas: CONFIG.atlas }),
    setModel: (model) => loadModel(model || {}),
    state: () => ({
      ready: app.ready,
      base: app.base,
      current: app.controller && app.controller.action ? app.controller.action.name : app.base,
    }),
  };

  if (host) {
    host.onAction(({ name, ...opts }) => {
      const result = play(name, opts);
      host.actionResult(result);
    });
    host.onCommand((cmd) => {
      if (!cmd) return;
      if (cmd.type === 'base') {
        setBase(cmd.name);
      } else if (cmd.type === 'stop') {
        if (app.controller) app.controller.stopAction();
        reportState();
      } else if (cmd.type === 'view') {
        currentViewMode = cmd.mode || 'full';
        applyWindowSize();
        updateCamera();
        reportState();
      } else if (cmd.type === 'skin') {
        loadModel(cmd.model || {}).catch((err) => {
          console.error('[pet] 切换皮肤失败:', err);
        });
      }
    });
  }

  // -------------------------------------------------------------------------
  // 交互：拖拽 + 点击
  // -------------------------------------------------------------------------
  let pointer = null;

  canvas.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    pointer = { sx: e.screenX, sy: e.screenY, t: performance.now(), moved: false, id: e.pointerId };
    try {
      canvas.setPointerCapture(e.pointerId);
    } catch {}
    if (host) host.dragStart();
  });

  canvas.addEventListener('pointermove', (e) => {
    if (!pointer) return;
    if (Math.abs(e.screenX - pointer.sx) + Math.abs(e.screenY - pointer.sy) > 4) pointer.moved = true;
  });

  function endPointer(e) {
    if (!pointer) return;
    const wasClick = !pointer.moved && performance.now() - pointer.t < 350;
    const id = pointer.id;
    pointer = null;
    if (host) host.dragEnd();
    try {
      canvas.releasePointerCapture(id);
    } catch {}
    if (wasClick) {
      const tap = pickByPatterns(CONFIG.tapPatterns, null);
      if (tap) play(tap);
    }
  }

  canvas.addEventListener('pointerup', endPointer);
  canvas.addEventListener('pointercancel', endPointer);

  canvas.addEventListener('contextmenu', (e) => {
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

  function frame(now) {
    const dtRaw = (now - last) / 1000;
    last = now;
    const dt = Math.min(dtRaw, 0.1) * CONFIG.timeScale;

    if (app.ready) {
      updateCamera();

      app.controller.update(dt, now / 1000);

      app.skeleton.setToSetupPose();
      app.state.update(dt);
      app.state.apply(app.skeleton);
      app.skeleton.updateWorldTransform();

      const gl = app.gl;
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      app.renderer.begin();
      app.renderer.drawSkeleton(app.skeleton, true); // true = 图集使用 PMA
      app.renderer.end();

      app.frames++;
      app.frameCount = (app.frameCount || 0) + 1;
      if (app.frameCount === 20) logCoverage();
      if (now - lastFpsAt >= 500) {
        app.fps = (app.frames * 1000) / (now - lastFpsAt);
        app.frames = 0;
        lastFpsAt = now;
        if (!hud.hidden) renderHud();
      }
    }

    requestAnimationFrame(frame);
  }

  requestAnimationFrame(frame);
  window.addEventListener('resize', updateCamera);

  load().catch((err) => {
    app.error = String((err && err.message) || err);
    console.error('[pet] load failed:', err);
    renderHud();
    if (host) host.ready({ animations: [], base: null, error: app.error });
  });
})();
