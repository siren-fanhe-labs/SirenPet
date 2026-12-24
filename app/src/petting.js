import { createPicker, presetGroups } from './voice-presets.js';
export { createPicker, presetGroups };
export { pettingLines, clickLines } from './voice-presets.js';

// 输入都是画布内的 CSS 像素。只取头顶到下巴的上半段，避开躯干。
export function headOval(top, bottom) {
  const h = Math.hypot(bottom.x - top.x, bottom.y - top.y);
  if (!Number.isFinite(h) || h < 6) return null;
  return {
    x: top.x + (bottom.x - top.x) * 0.34, y: top.y + (bottom.y - top.y) * 0.34,
    rx: h * 0.68, ry: h * 0.45,
  };
}

export function spineHead(skeleton, camera, width, height, vector, landmarks = false) {
  const hair = skeleton.findBone('hair_front');
  const head = skeleton.findBone('head');
  if (!hair || !head) return null;
  const project = bone => {
    const point = camera.worldToScreen(vector.set(bone.worldX, bone.worldY, 0), width, height);
    return { x: point.x, y: height - point.y };
  };
  if (!landmarks) return headOval(project(hair), project(head));
  const eye = skeleton.findBone('eye');
  const chest = skeleton.findBone('chest5') || skeleton.findBone('add_clothe_1');
  return { top: project(hair), bottom: project(head), eye: eye && project(eye), chest: chest && project(chest) };
}

// 眼睛到下巴之间取脸颊中心，胸前区域跟随躯干骨骼。
export function clickZones(points, q, ui) {
  if (!points) return {};
  const { top, bottom, eye, chest } = points;
  const h = Math.hypot(bottom.x - top.x, bottom.y - top.y);
  if (!Number.isFinite(h) || h < 6) return {};
  const zones = {};
  if (eye && ui.faceClick !== false) {
    zones.face = {
      x: eye.x, y: eye.y + (bottom.y - eye.y) * (q ? .2 : .5),
      rx: h * .46, ry: h * .26,
    };
  }
  // 沿用领口开关，保留已有用户设置。
  if (chest && ui.collarClick !== false) {
    zones.chest = {
      x: chest.x, y: chest.y,
      rx: h * (q ? .36 : .64), ry: h * (q ? .16 : .32) * 1.15,
    };
  }
  return zones;
}

export function hitZone(zones, x, y) {
  for (const [name, area] of Object.entries(zones)) {
    if (((x - area.x) / area.rx) ** 2 + ((y - area.y) / area.ry) ** 2 <= 1) return name;
  }
  return null;
}

export function isZoneClick(pointer, e, now) {
  return !!pointer.zone && e.type === 'pointerup' && e.button === 0 && !pointer.rotate &&
    !pointer.moved && now - pointer.t < 350 &&
    Math.abs(e.screenX - pointer.sx) + Math.abs(e.screenY - pointer.sy) <= 4;
}

// 水平行程按头部半径归一化，方向改变后必须移动足够距离才算新的一下。
export function createStrokes() {
  let stroke = null;
  function reset() { stroke = null; }
  function contains(x, y, area) {
    // Q 版 talk_2 会歪头，已识别的抚摸可在发梢横向多延伸一点。
    const edge = stroke?.level ? 1.22 : 1;
    return !!area && ((x - area.x) / (area.rx * edge)) ** 2 + ((y - area.y) / area.ry) ** 2 <= 1;
  }
  function move(x, y, now, area, sensitivity, onRepeat) {
    if (!contains(x, y, area)) {
      reset();
      return;
    }
    if (!stroke || now - stroke.last > 420) {
      stroke = { start: now, last: now, extreme: x, dir: 0, turns: 0, level: 0 };
      return;
    }
    const s = stroke;
    const dx = x - s.extreme;
    const distance = area.rx * ({ low: 0.72, normal: 0.48, high: 0.32 }[sensitivity] || 0.48);
    if (s.dir && s.dir * dx > 0) {
      s.extreme = x;
      s.last = now;
      return;
    }
    if (Math.abs(dx) < distance) return;
    s.extreme = x;
    s.last = now;
    s.dir = Math.sign(dx);
    s.turns++;
    if (s.turns < 2) return;
    const age = now - s.start;
    if (age < 320) return;
    const level = age >= 6000 ? 4 : age >= 3000 ? 3 : age >= 1300 ? 2 : 1;
    if (level <= s.level) {
      if (level >= 2) onRepeat?.(now);
      return;
    }
    s.level = level;
    return level;
  }
  return { move, reset, contains };
}

export function createPetting(stage, react, voice, pick = createPicker(presetGroups({}))) {
  const strokes = createStrokes();
  const layer = document.createElement('div');
  layer.className = 'petting-layer';
  stage.append(layer);
  let line = null;
  let nextVoice = 0;
  let pendingVoice = null;
  let nextAction = 0;
  let nextHeart = 0;
  let bubbleTimer;
  let activeUntil = 0;

  function leave() {
    strokes.reset();
    line = null;
    pendingVoice = null;
    stage.classList.remove('pettable');
  }

  function reset() {
    leave();
    activeUntil = 0;
    nextAction = 0;
    clearTimeout(bubbleTimer);
    layer.replaceChildren();
    voice()?.stop();
  }

  function hearts(area, count) {
    for (let i = 0; i < count; i++) {
      const heart = document.createElement('span');
      heart.textContent = '♥';
      const side = i % 2 ? 1 : -1;
      const x = area.x + side * area.rx * (0.55 + 0.16 * i);
      heart.style.left = Math.max(12, Math.min(stage.clientWidth - 12, x)) + 'px';
      heart.style.top = Math.max(16, area.y - area.ry * 0.5) + 'px';
      heart.style.setProperty('--drift', side * (9 + i * 3) + 'px');
      heart.style.setProperty('--rise', -Math.min(62, Math.max(8, area.y - area.ry * 0.5 - 9)) + 'px');
      heart.style.animationDelay = i * 95 + 'ms';
      heart.onanimationend = () => heart.remove();
      layer.append(heart);
    }
  }

  function bubble(area, text, zone) {
    clearTimeout(bubbleTimer);
    layer.querySelector('p')?.remove();
    const p = document.createElement('p');
    if (zone) p.className = 'bubble-' + zone;
    p.textContent = text;
    layer.append(p);
    const left = Math.max(4, Math.min(stage.clientWidth - p.offsetWidth - 4, area.x - p.offsetWidth / 2));
    const above = area.y - area.ry - p.offsetHeight - 12;
    const below = area.y + area.ry * 1.85 + 8;
    p.style.left = left + 'px';
    p.style.top = Math.max(3, Math.min(stage.clientHeight - p.offsetHeight - 3, above > 3 ? above : below)) + 'px';
    bubbleTimer = setTimeout(() => p.remove(), 2400);
  }

  // 只在有效往返时重试。语音被占用或还未加载时，保留当前台词。
  function tryVoice(now) {
    if (!pendingVoice || now < nextVoice) return;
    const player = voice();
    if (!player || player.playing || !player.play(pendingVoice.id)) return;
    pendingVoice = null;
    nextVoice = now + 5000;
  }

  function move(e, area, cfg, hoverOnly = false) {
    const rect = stage.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    if (!strokes.contains(x, y, area)) return leave();
    stage.classList.add('pettable');
    if (hoverOnly) return;
    const now = e.timeStamp;
    if (!cfg.voice) pendingVoice = null;
    const level = strokes.move(x, y, now, area, cfg.sensitivity, tryVoice);
    if (!level) return;
    activeUntil = performance.now() + 2600;
    if (cfg.hearts && now >= nextHeart) {
      hearts(area, level === 1 ? 2 : 5);
      nextHeart = now + 650;
    }
    if (level === 1) {
      line = pendingVoice = null;
      return;
    }
    if (now >= nextAction) {
      react();
      nextAction = now + 4500;
    }
    if (level === 2 || level === 4) {
      line = pick('petting', level === 4 ? 'long' : 'normal');
      if (line && cfg.voice) pendingVoice = line;
    }
    if (cfg.bubble && line) bubble(area, line.text);
    tryVoice(now);
  }

  function clickReaction(zone, area, showBubble) {
    if (!area) return;
    const selected = pick(zone, 'click');
    if (!selected) return;
    if (showBubble) bubble(area, selected.text, zone);
    return selected.id;
  }

  return { move, reset, leave, clickReaction, get active() { return performance.now() < activeUntil; } };
}
