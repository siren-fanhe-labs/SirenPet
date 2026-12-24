import * as T from '../vendor/three/three.module.min.js';

const tau = Math.PI * 2;
const clamp = x => Math.max(0, Math.min(1, x));
const smooth = x => clamp(x) ** 2 * (3 - 2 * clamp(x));
const bell = x => Math.exp(-x * x);

// 一次生成三张透明贴图，后续重播只更新精灵的位置、大小和透明度。
function texture(size, pixel) {
  const bytes = new Uint8ClampedArray(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const u = (x + 0.5) * 2 / size - 1;
      const v = (y + 0.5) * 2 / size - 1;
      bytes.set(pixel(u, v, Math.hypot(u, v)), (y * size + x) * 4);
    }
  }
  const map = new T.DataTexture(new Uint8Array(bytes.buffer), size, size);
  map.colorSpace = T.SRGBColorSpace;
  map.magFilter = map.minFilter = T.LinearFilter;
  map.needsUpdate = true;
  return map;
}

function makeEffects(scene) {
  const bubble = texture(96, (x, y, r) => {
    const gloss = bell((r - 0.62) / 0.09) * bell((x + 0.4) / 0.24) * clamp(y * 6)
      + bell((x - 0.42) / 0.10) * bell((y + 0.43) / 0.09);
    const rim = bell((r - 0.86) / 0.054);
    const pink = clamp(0.4 + x * 0.7 - y * 0.55);
    return [102 + 145 * pink + 190 * gloss + 48 * rim, 249 - 76 * pink + 120 * gloss,
      255, (24 + 86 * r ** 4) * smooth((0.97 - r) * 10) + 145 * rim + 255 * gloss];
  });
  const star = texture(64, (x, y, r) => {
    const rays = Math.sqrt(Math.abs(x)) + Math.sqrt(Math.abs(y));
    return [255, 255, 255, 255 * smooth((1 - rays) * 7) + 108 * bell(r * 3)];
  });
  const ripple = texture(192, (x, y, r) => [
    136 + 110 * bell((x + 0.55) * 3), 232, 255,
    235 * bell((r - 0.92) / 0.035) + 80 * bell((r - 0.79) / 0.05) + 60 * bell(r * 1.3),
  ]);
  const group = new T.Group();
  scene.add(group);
  function sprite(map, color = 0xffffff) {
    const material = new T.SpriteMaterial({ map, color, transparent: true, depthWrite: false });
    const item = new T.Sprite(material);
    group.add(item);
    return item;
  }
  const rings = [sprite(ripple), sprite(ripple)];
  const pearls = Array.from({ length: 14 }, () => sprite(bubble));
  const glints = Array.from({ length: 12 }, (_, i) => sprite(star, [0xffedac, 0xc1ffff, 0xffdefb][i % 3]));

  function draw(t) {
    rings.forEach((ring, i) => {
      const p = clamp((t - i * 1.1) / 0.72);
      const w = 0.19 + 0.78 * (1 - (1 - p) ** 2);
      ring.position.set(0, -0.51, -0.65);
      ring.scale.set(w, w * 0.13, 1);
      ring.material.opacity = smooth(p * 5) * (1 - smooth(p));
    });
    pearls.forEach((item, i) => {
      const side = i % 2 ? -1 : 1;
      const p = clamp((t - (i % 7) * 0.123) / (0.97 + i % 3 * 0.11));
      const x = side * (0.11 + 0.26 * Math.sin(p * 2.2) + 0.06 * Math.sin(7 * p + i));
      const y = -0.48 + (0.69 + 0.105 * (i % 4)) * p;
      item.position.set(x, y, i % 3 ? -0.6 : 0.6);
      item.scale.setScalar((0.032 + (i % 5) * 0.016) * (0.62 + p * 0.6));
      item.material.opacity = smooth(p * 5) * smooth((1 - p) * 4);
    });
    glints.forEach((item, i) => {
      const p = clamp((t - 0.09 - i * 0.115) / 0.56);
      const fade = Math.sin(Math.PI * p);
      const angle = i * 2.4 + p * 0.32;
      item.position.set(0.34 * Math.cos(angle), -0.34 + i * 0.065 + p * 0.15, -0.55);
      item.scale.setScalar((0.07 + (i % 3) * 0.04) * fade);
      item.material.rotation = (p - 0.5) * 0.85;
      item.material.opacity = fade;
    });
  }
  return { group, draw };
}

export function createEntrance(scene, actor) {
  let effects;
  let elapsed = null;
  let entering = false;
  let from = Math.PI;

  function stop() {
    if (elapsed === null) return;
    elapsed = null;
    effects.group.visible = false;
    actor.scale.setScalar(1);
    actor.position.y = 0;
    actor.rotation.set(0, from, 0);
  }

  function update(dt) {
    if (elapsed === null) return;
    elapsed += dt;
    if (elapsed >= 2) return stop();
    const t = elapsed;
    const progress = smooth(t / 1.14);
    const jump = 4 * progress * (1 - progress);
    const scale = entering ? 1 - 0.999 * (1 - clamp(t / 0.65)) ** 3 : 1;
    const landing = Math.sin(Math.PI * clamp((t - 1.08) / 0.22));
    // 以脚下为缩放支点，独立于窗口尺寸和用户保存的倍率。
    actor.scale.set(scale, scale * (1 - 0.045 * landing), scale);
    actor.position.y = (actor.scale.y - 1) * 0.51 + jump * 0.115;
    actor.rotation.y = from + tau * progress;
    actor.rotation.z = Math.sin(tau * progress) * 0.055;
    effects.draw(t);
  }

  return {
    start(reveal = true) {
      stop();
      effects ??= makeEffects(scene);
      effects.group.visible = true;
      entering = reveal;
      from = reveal ? Math.PI : actor.rotation.y;
      elapsed = 0;
      update(0);
    },
    get active() { return elapsed !== null; },
    stop, update,
  };
}
