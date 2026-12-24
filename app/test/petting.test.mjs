import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import vm from 'node:vm';
import { clickLines, clickZones, hitZone, isZoneClick, createStrokes, spineHead, createPetting } from '../src/petting.js';
import { createHeadTracker, openPack } from '../src/qpet.js';
import { Group, OrthographicCamera } from '../src/vendor/three/three.module.min.js';

const asset = name => new URL('../../assets/model/' + name, import.meta.url);
const settings = JSON.parse(readFileSync(new URL('../../config/config.example.json', import.meta.url))).petting;
const area = { x: 150, y: 60, rx: 50, ry: 30 };

test('停留、快速划过、微抖、纵向移动和跨区域往返不算摸头', () => {
  for (const path of [
    () => [150, 60], i => [50 + i * 15, 60], i => [150 + (i % 2) * 3, 60],
    i => [150, 50 + i % 20], i => [i % 2 ? 116 : 184, 110],
    i => [[115, 185, 240][i % 3], 60],
  ]) {
    const s = createStrokes();
    for (let i = 0; i < 300; i++) assert.equal(s.move(...path(i), i * 20, area, 'normal'), undefined);
  }
});

test('灵敏度会改变最小往返距离，移开后重新计时', () => {
  const s = createStrokes();
  for (const sensitivity of ['low', 'normal', 'high']) {
    s.reset();
    for (const [i, x] of [140, 160, 140].entries()) {
      const result = s.move(x, 60, i * 200, area, sensitivity);
      assert.equal(result, sensitivity === 'high' && i === 2 ? 1 : undefined);
    }
  }
  s.reset();
  assert.equal(s.move(160, 60, 600, area, 'high'), undefined);
});

function checkStrokes(project, animate) {
  const initial = project();
  const s = createStrokes();
  const levels = [];
  for (let i = 0; i < 450; i++) {
    const t = i / 60;
    const x = initial.x + initial.rx * 0.65 * Math.sin(t * 3 * Math.PI);
    const level = s.move(x, initial.y, t * 1000, project(), 'normal');
    if (level) levels.push(level);
    animate(t, level);
  }
  assert.deepEqual(levels, [1, 2, 3, 4]);
}

test('Spine 全身和半身的不同缩放、高 DPI、开心表情使用同一套头部判定', {
  skip: !existsSync(asset('model.atlas')) || !existsSync(asset('model.skel')),
}, () => {
  const runtime = readFileSync(new URL('../src/spine-player.js', import.meta.url), 'utf8');
  const sp = vm.runInNewContext(runtime + '\nspine', {
    console, window: {}, navigator: { userAgent: '' }, Uint8Array, Float32Array, ArrayBuffer, TextDecoder, DataView,
  });
  const atlas = new sp.TextureAtlas(readFileSync(asset('model.atlas'), 'utf8'));
  for (const page of atlas.pages) page.setTexture(new sp.FakeTexture({ width: page.width, height: page.height }));
  const data = new sp.SkeletonBinary(new sp.AtlasAttachmentLoader(atlas)).readSkeletonData(readFileSync(asset('model.skel')));
  const skeleton = new sp.Skeleton(data);
  skeleton.setSkinByName(data.skins[0].name);
  const idle = data.findAnimation('idle');
  const delight = data.findAnimation('delight');
  function pose(anim, time) {
    skeleton.setToSetupPose();
    anim.apply(skeleton, 0, time, true, [], 1, sp.MixBlend.setup, sp.MixDirection.mixIn);
    skeleton.updateWorldTransform();
  }
  for (const [w, h, zoom] of [[317, 636, 1], [285, 334, 1.5]]) {
    for (const scale of [0.5, 1, 2]) {
      pose(idle, 0);
      const camera = new sp.OrthoCamera(w * scale * 2, h * scale * 2);
      camera.zoom = 3.8 / (scale * zoom * 2);
      camera.position.set(19, 2384 - h * 3.8 / zoom / 2, 0);
      camera.update();
      const project = () => spineHead(skeleton, camera, w * scale, h * scale, new sp.Vector3());
      assert.ok(Math.abs(project().x / scale - w / 2) < 12);
      assert.ok(project().y / scale > 25 && project().y / scale < 95);
      const bones = spineHead(skeleton, camera, w * scale, h * scale, new sp.Vector3(), true);
      checkZones(bones, false);
      checkStrokes(project, t => pose(t > 1.3 ? delight : idle, t));
    }
  }
});

test('Q 版正面、侧面和背面在 talk_2 歪头时能连续轻抚', {
  skip: !existsSync(asset('siren02.sdp')),
}, async () => {
  globalThis.createImageBitmap = async () => ({});
  const bytes = readFileSync(asset('siren02.sdp'));
  const pack = await openPack(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length));
  const camera = new OrthographicCamera(-0.516, 0.516, 0.58, -0.58, 0.01, 50);
  camera.position.z = 8;
  camera.updateMatrixWorld();
  const actor = new Group();
  actor.add(pack.root);
  const track = createHeadTracker(pack.root, camera);
  for (const [angle, scale] of [[Math.PI, 1], [Math.PI / 2, 0.5], [0, 2]]) {
    actor.rotation.y = angle;
    pack.play(pack.base);
    pack.update(1 / 60);
    if (angle === Math.PI) checkZones(track(320, 360, true), true);
    checkStrokes(() => track(320 * scale, 360 * scale), (_t, level) => {
      if (level === 2) pack.play('talk_2');
      pack.update(1 / 60);
    });
  }
});

test('关闭气泡和爱心仍能播放动作和语音，连续互动有语音冷却', t => {
  const doc = { createElement: () => ({ replaceChildren() {} }) };
  const previous = globalThis.document;
  globalThis.document = doc;
  t.after(() => { globalThis.document = previous; });
  const classes = new Set();
  const stage = {
    classList: { add: key => classes.add(key), remove: key => classes.delete(key) },
    append() {}, getBoundingClientRect: () => ({ left: 40, top: 100 }),
  };
  let actions = 0, voices = 0;
  const petting = createPetting(stage, () => actions++, () => ({ play() { voices++; return true; }, stop() {} }));
  const cfg = { ...settings, bubble: false, hearts: false };
  const point = { clientX: 190, clientY: 160, timeStamp: 0 };
  petting.move(point, area, cfg, true);
  assert.ok(classes.has('pettable'));
  assert.equal(petting.active, false);
  petting.move(point, { ...area, y: 140 }, cfg, true);
  assert.ok(!classes.has('pettable'));
  petting.move(point, area, cfg);
  assert.ok(classes.has('pettable'));
  petting.leave();
  assert.ok(!classes.has('pettable'));
  for (let i = 0; i < 200; i++) {
    petting.move({ clientX: 190 + 30 * Math.sin(i * 0.32), clientY: 160, timeStamp: 40 * i }, area, cfg);
  }
  assert.equal(actions, 2);
  assert.equal(voices, 2);
  petting.reset();
  assert.ok(!classes.has('pettable'));
  assert.equal(petting.active, false);
});

function checkZones(bones, q) {
  const zones = clickZones(bones, q, {});
  const { face, chest } = zones;
  assert.ok(face.y + face.ry < chest.y - chest.ry);
  assert.equal(chest.x, bones.chest.x);
  assert.equal(chest.y, bones.chest.y);
  const h = Math.hypot(bones.bottom.x - bones.top.x, bones.bottom.y - bones.top.y);
  assert.equal(chest.rx, h * (q ? .36 : .64));
  const originalRy = h * (q ? .16 : .32);
  assert.equal(chest.ry, originalRy * 1.15);
  for (const side of [-1, 1]) {
    const y = bones.chest.y + side * originalRy * 1.1;
    assert.equal(hitZone(zones, bones.chest.x, y), 'chest');
  }
  assert.equal(hitZone(zones, bones.chest.x, bones.chest.y), 'chest');
  assert.equal(hitZone(zones, face.x, face.y), 'face');
  assert.equal(hitZone(zones, chest.x, chest.y), 'chest');
  assert.equal(hitZone(zones, bones.top.x, bones.top.y), null);
  assert.equal(hitZone(zones, chest.x, chest.y + 2 * chest.ry), null);
  assert.deepEqual(clickZones(bones, q, { faceClick: false }), { chest });
  assert.deepEqual(clickZones(bones, q, { collarClick: false }), { face });
}

test('仅接受短按左键，排除拖动、长按、中键、取消和失去捕获', () => {
  const down = { zone: 'face', sx: 50, sy: 80, t: 10 };
  const up = { type: 'pointerup', button: 0, screenX: 51, screenY: 81 };
  assert.ok(isZoneClick(down, up, 100));
  assert.ok(!isZoneClick(down, up, 360));
  for (const change of [{ moved: true }, { rotate: true }, { zone: null }]) {
    assert.ok(!isZoneClick({ ...down, ...change }, up, 100));
  }
  for (const change of [{ screenX: 55 }, { button: 1 }, { type: 'pointercancel' }, { type: 'lostpointercapture' }]) {
    assert.ok(!isZoneClick(down, { ...up, ...change }, 100));
  }
});

test('戳脸和胸前的语音与气泡共用台词，关闭气泡仍能选取语音', t => {
  const previous = globalThis.document;
  const layer = { append(p) { this.p = p; }, querySelector() { return this.p; }, replaceChildren() {} };
  globalThis.document = { createElement: tag => tag === 'div' ? layer :
    { style: {}, offsetWidth: 100, offsetHeight: 24, remove() { layer.p = null; } } };
  t.after(() => { globalThis.document = previous; });
  const petting = createPetting({ append() {}, classList: { remove() {} }, clientWidth: 300, clientHeight: 400 }, () => {}, () => null);
  t.after(() => petting.reset());
  for (const zone of ['face', 'chest']) {
    const silent = petting.clickReaction(zone, area, false);
    assert.ok(clickLines[zone][silent]);
    assert.ok(!layer.p);
    const index = petting.clickReaction(zone, area, true);
    assert.notEqual(index, silent);
    assert.equal(layer.p.textContent, clickLines[zone][index]);
    assert.equal(layer.p.className, 'bubble-' + zone);
    layer.p.remove();
  }
});

test('点击语音占用超过 6 秒时，持续摸头能补播，停止、移开和冷却期间不会误播', t => {
  const previous = globalThis.document;
  globalThis.document = { createElement: () => ({ replaceChildren() {} }) };
  t.after(() => { globalThis.document = previous; });
  const stage = { append() {}, classList: { add() {}, remove() {} },
    getBoundingClientRect: () => ({ left: 0, top: 0 }) };
  const played = [];
  let now = 0, busy = true;
  const voice = { play(id) { if (busy) return; played.push([id, now]); return true; }, stop() {} };
  const pet = createPetting(stage, () => {}, () => voice, (_, id) => ({ id, text: id }));
  const cfg = { ...settings, bubble: false, hearts: false };
  function stroke(until) {
    for (; now < until; now += 100) {
      pet.move({ clientX: now % 200 ? 120 : 180, clientY: 60, timeStamp: now }, area, cfg);
    }
  }
  stroke(8500);
  assert.equal(played.length, 0);
  busy = false;
  stroke(9000);
  assert.deepEqual(played, [['long', 8500]]);
  pet.leave();
  stroke(13000);
  assert.equal(played.length, 1);
  stroke(14000);
  assert.deepEqual(played[1], ['normal', 13500]);
  busy = true;
  stroke(20000);
  pet.leave();
  busy = false;
  stroke(21100);
  assert.equal(played.length, 2);
  stroke(22000);
  assert.deepEqual(played[2], ['normal', 21300]);
});
