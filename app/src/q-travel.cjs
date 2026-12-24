'use strict';

// 原点记在窗口底边中心的横坐标，缩放不会改变活动中心。
function planTravel(bounds, area, home, cfg, random = Math.random) {
  if (!cfg.walk && !cfg.allowRun) return null;
  const { x, width, height } = bounds;
  const radius = cfg.area === 'near' ? 300 : Infinity;
  const origin = home - Math.floor(width / 2);
  const left = Math.max(area.x, origin - radius);
  const right = Math.min(area.x + area.width - width, origin + radius);
  const scale = height / 360;
  const min = Math.max(40, Math.round(80 * scale));
  const sides = [-1, 1].filter(d => (d < 0 ? x - left : right - x) >= min);
  if (right < left || !sides.length) return null;
  const dir = sides[Math.floor(random() * sides.length)];
  const limit = Math.min(dir < 0 ? x - left : right - x, 520 * scale);
  const distance = Math.round(min + (limit - min) * random());
  const run = cfg.allowRun && (!cfg.walk || (distance >= 200 * scale && random() < 0.4));
  return { dx: dir * distance, action: run ? 'run' : 'walk' };
}

function createTravel(getWindow, getArea, allowed) {
  let home = null;
  let anchorY = null;
  let anchorW = null;
  let anchorH = null;
  let cancel = null;
  function stop() { cancel?.(); }
  function syncAnchor(bounds) {
    const b = bounds || getWindow()?.getBounds();
    if (!b) return;
    anchorY = b.y;
    anchorW = b.width;
    anchorH = b.height;
  }
  function mark() {
    const b = getWindow().getBounds();
    home = b.x + Math.floor(b.width / 2);
    syncAnchor(b);
  }
  function plan(cfg) {
    if (!allowed()) return null;
    const bounds = getWindow().getBounds();
    const area = getArea();
    if (home === null || home < area.x || home >= area.x + area.width) mark();
    if (anchorY === null) syncAnchor(bounds);
    return planTravel(bounds, area, home, cfg);
  }
  function back() {
    stop();
    if (home === null) return;
    const win = getWindow();
    const b = win.getBounds();
    const area = getArea();
    const w = anchorW || b.width;
    const h = anchorH || b.height;
    const y = anchorY !== null ? anchorY : b.y;
    const x = Math.max(area.x, Math.min(home - Math.floor(w / 2), area.x + area.width - w));
    win.setBounds({ x, y, width: w, height: h }, false);
  }
  function move(dx, action) {
    stop();
    if (!allowed() || !Number.isFinite(dx) || !['walk', 'run'].includes(action)) return false;
    const win = getWindow();
    const b = win.getBounds();
    // 125%/150% 高 DPI 下反复 getBounds -> setBounds 会产生 ±1px 向下取整累积（沉底）。
    // 这里锁定水平移动的基准 y 与尺寸；只有外部大幅移动/缩放（>6px）才刷新锚点。
    if (
      anchorY === null ||
      Math.abs(b.y - anchorY) > 6 ||
      Math.abs(b.width - (anchorW || b.width)) > 4 ||
      Math.abs(b.height - (anchorH || b.height)) > 4
    ) {
      syncAnchor(b);
    }
    const lockedY = anchorY;
    const lockedW = anchorW;
    const lockedH = anchorH;
    const area = getArea();
    const target = Math.min(area.x + area.width - lockedW, Math.max(area.x, b.x + dx));
    const distance = target - b.x;
    if (!distance || Math.sign(distance) !== Math.sign(dx)) return false;
    const speed = (action === 'run' ? 315 : 144) * lockedH / 360;
    const cruise = 1000 * Math.abs(distance) / speed;
    const ramp = Math.min(120, cruise / 2);
    const duration = cruise + ramp;
    let elapsed = 0;
    let last = performance.now();
    let lastX = b.x;
    return new Promise(resolve => {
      const timer = setInterval(() => {
        if (!allowed() || win !== getWindow()) return stop();
        const now = performance.now();
        elapsed += Math.min(80, now - last);
        last = now;
        // 起步和停下各留一小段匀加减速，中段速度跟随步幅。
        const remaining = Math.max(0, duration - elapsed);
        const progress = elapsed < ramp ? elapsed ** 2 / (2 * ramp * cruise)
          : remaining < ramp ? 1 - remaining ** 2 / (2 * ramp * cruise)
          : (elapsed - ramp / 2) / cruise;
        const nextX = b.x + Math.round(distance * progress);
        if (nextX !== lastX) {
          lastX = nextX;
          win.setBounds({ x: nextX, y: lockedY, width: lockedW, height: lockedH }, false);
        }
        if (progress === 1) finish(true);
      }, 16);
      function finish(ok) {
        clearInterval(timer);
        cancel = null;
        resolve(ok);
      }
      cancel = () => finish(false);
    });
  }
  return {
    plan,
    move,
    stop,
    mark,
    back,
    syncAnchor,
    reset() {
      stop();
      home = null;
      anchorY = null;
      anchorW = null;
      anchorH = null;
    },
  };
}

module.exports = { planTravel, createTravel };
