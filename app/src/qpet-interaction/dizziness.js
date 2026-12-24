// 与 Q 版实际旋转共用同一个角度系数，距离单位为屏幕 CSS 像素。
export const radiansPerPixel = 0.012;

export function createDizziness(pack, feedback = () => {}) {
  let gesture = null;
  let score = 0;
  let lastFast = 0;
  let phase = null;
  let next = null;
  let hold = 0;
  let resting = false;
  let display;

  function reset() {
    gesture = null;
    score = 0;
    if (phase && pack.current === phase) pack.play(pack.base);
    phase = next = null;
    hold = 0;
    resting = false;
    feedback(null, { cancel: true });
  }

  function start(e, rotate, cfg) {
    gesture = null;
    if (!cfg?.enabled || !(rotate ? cfg.rotate : cfg.shake)) return;
    if (!phase && pack.current !== pack.base) return;
    const speed = { low: 1100, normal: 800, high: 600 }[cfg.sensitivity] || 800;
    gesture = {
      x: e.screenX, y: e.screenY, time: e.timeStamp, rotate, speed,
      direction: null, last: 0, turns: 0, points: 0, faint: cfg.faint, display: cfg,
    };
  }

  function sample(e) {
    const g = gesture;
    if (!g) return;
    const dx = e.screenX - g.x;
    const dy = g.rotate ? 0 : e.screenY - g.y;
    const distance = Math.hypot(dx, dy);
    const elapsed = e.timeStamp - g.time;
    // 按小段位移测速，过滤单个事件的抖动、低速拖动和停顿。
    if (elapsed <= 0 || (distance < 40 && elapsed < (g.rotate ? 24 : 65))) return;
    g.x = e.screenX;
    g.y = e.screenY;
    g.time = e.timeStamp;
    // 换向时必然短暂减速，保留上一段方向，超过间隔才断开连续晃动。
    if (elapsed > 120 || distance < (g.rotate ? 12 : 40) || distance * 1000 < g.speed * elapsed) return;
    if (e.timeStamp - g.last > 250) {
      g.direction = null;
      g.turns = g.points = 0;
    }
    g.last = e.timeStamp;
    if (g.rotate) {
      g.points += distance * radiansPerPixel * 20 / (2 * Math.PI);
    } else {
      const unit = { x: dx / distance, y: dy / distance };
      // 只有两段高速移动明显反向才算一次，单向甩动不计分。
      if (g.direction && unit.x * g.direction.x + unit.y * g.direction.y < -0.65) {
        g.turns++;
        g.points += 10;
      }
      g.direction = unit;
    }
  }

  function begin(name) {
    if (!pack.play(name, false, true)) return reset();
    phase = name;
  }

  function end(e) {
    const g = gesture;
    gesture = null;
    if (!g || e.type !== 'pointerup' || e.timeStamp - g.last > 450) return;
    if (g.rotate ? g.points < 8 : g.turns < 2) return;
    // 旋转结束时可能剩下不足一个采样段的距离，给整圈判定留出余量。
    if (g.rotate && g.points >= 18.5 && g.points < 20) g.points = 20;
    if (phase === 'death') {
      hold = Math.min(30, hold + 5);
      feedback('again', display);
      return;
    }
    score = Math.min(100, Math.max(0, score - (g.last - lastFast) * 0.005) + g.points);
    lastFast = g.last;
    const level = Math.round(score);
    if (level < 20) return;
    display = g.display;
    resting = false;
    const faint = g.faint && level >= 70;
    hold = faint ? (level >= 90 ? 10 : 5) : 0;
    next = faint ? 'death' : level >= 40 ? 'stun' : null;
    if (faint && level >= 90) {
      next = null;
      begin('death');
      if (phase) feedback('faint', display);
    } else {
      begin('stun');
      if (phase) feedback(level >= 40 ? 'dizzy' : 'light', display);
    }
  }

  function update(dt) {
    if (!phase || !pack.finished) return;
    if (phase === 'death' && !resting) {
      resting = true;
      feedback('rest', display);
    }
    if (next) {
      const name = next;
      next = null;
      begin(name);
      if (phase === 'death') feedback('faint', display);
    } else {
      hold -= dt;
      if (hold <= 0) {
        phase = null;
        feedback(null);
        pack.play(pack.base);
      }
    }
  }

  return { start, sample, end, update, reset };
}
