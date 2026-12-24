import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { createDizziness } from '../src/qpet-interaction/dizziness.js';
import { createDizzyPopup } from '../src/qpet-interaction/feedback.js';
import { openPack } from '../src/qpet.js';

const settings = JSON.parse(readFileSync(new URL('../../config/config.example.json', import.meta.url))).qInteraction.dizziness;
const model = new URL('../../assets/model/siren02.sdp', import.meta.url);

function simulate(pack = {
  base: 'talk_idle', current: 'talk_idle',
  play(name) { this.current = name; return true; },
}, feedback) {
  let timeStamp = 0;
  const d = createDizziness(pack, feedback);
  function drag(xs, ms, rotate = false, options = {}, type = 'pointerup') {
    d.start({ screenX: 0, screenY: 0, timeStamp }, rotate, { ...settings, ...options });
    for (const screenX of xs) {
      timeStamp += ms;
      d.sample({ screenX, screenY: 0, timeStamp });
    }
    d.end({ timeStamp, type });
    return pack.current;
  }
  function advance(frames) {
    for (let i = 0; i < frames; i++) {
      timeStamp += 1000 / 60;
      pack.update(1 / 60);
      d.update(1 / 60);
    }
  }
  return { drag, advance, reset: d.reset };
}

const shake = Array.from({ length: 12 }, (_, i) => i % 2 ? 0 : 80);
const spin = Array.from({ length: 13 }, (_, i) => 40 * (i + 1));

test('眩晕弹窗支持独立图标、独立气泡、提前恢复及倒地留图标', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const classes = new Set();
  const icon = { toggleAttribute(key, value) { this[key] = value; } };
  const text = {};
  const node = {
    querySelector: name => name === 'svg' ? icon : text,
    classList: {
      toggle: (name, on) => on ? classes.add(name) : classes.delete(name),
      remove: name => classes.delete(name),
    },
    set className(value) { classes.clear(); },
  };
  const show = createDizzyPopup(node);
  const sim = simulate(undefined, show);
  sim.drag(shake, 50);
  assert.ok(classes.has('down') && text.textContent);
  sim.reset();
  assert.ok(node.hidden && !text.textContent);
  show('light', { icon: true, bubble: false });
  assert.ok(!node.hidden && !icon.hidden && !text.textContent);
  show('dizzy', { icon: false, bubble: true });
  assert.ok(icon.hidden && text.textContent);
  t.mock.timers.tick(2400);
  assert.ok(node.hidden);
  show('rest', settings);
  show('again', settings);
  t.mock.timers.tick(2400);
  assert.ok(classes.has('resting') && !node.hidden && !icon.hidden && !text.textContent);
  show(null);
  assert.ok(node.hidden);
});

test('慢拖、慢转、单向快拖、短距离抖动及取消操作不触发', () => {
  const { drag } = simulate();
  for (let i = 0; i < 10; i++) {
    assert.equal(drag(shake, 200), 'talk_idle');
    assert.equal(drag(spin, 100, true), 'talk_idle');
  }
  assert.equal(drag(spin, 20), 'talk_idle');
  assert.equal(drag(shake.map(x => x / 8), 5), 'talk_idle');
  assert.equal(drag(shake, 40, false, {}, 'pointercancel'), 'talk_idle');
});

test('开关、灵敏度、快速旋转及不同采样频率的往返晃动', () => {
  assert.equal(simulate().drag(shake, 50, false, { enabled: false }), 'talk_idle');
  assert.equal(simulate().drag(shake, 50, false, { shake: false }), 'talk_idle');
  assert.equal(simulate().drag(spin, 20, true, { rotate: false }), 'talk_idle');
  assert.equal(simulate().drag(shake, 90, false, { sensitivity: 'low' }), 'talk_idle');
  assert.equal(simulate().drag(shake, 90, false, { faint: false }), 'stun');
  assert.equal(simulate().drag(spin, 20, true), 'stun');
  for (const hz of [60, 120]) {
    const wave = Array.from({ length: hz }, (_, i) => 100 * Math.sin((i + 1) * 6 * Math.PI / hz));
    assert.equal(simulate().drag(wave, 1000 / hz), 'stun');
  }
});

test('模型实测：分级、末帧保持、延长倒地、自动及手动恢复', { skip: !existsSync(model) }, async () => {
  globalThis.createImageBitmap = async () => ({});
  const bytes = readFileSync(model);
  const pack = await openPack(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length));
  const events = [];
  const { drag, advance, reset } = simulate(pack, event => events.push(event));
  for (const [count, frames] of [[3, 95], [5, 185], [8, 565]]) {
    reset();
    assert.equal(drag(shake.slice(0, count), 50), 'stun');
    advance(frames - 15);
    assert.equal(pack.current, count === 8 ? 'death' : 'stun');
    advance(15);
    assert.equal(pack.current, pack.base);
  }
  reset();
  events.length = 0;
  assert.equal(drag(shake, 50), 'death');
  advance(180);
  const pose = () => {
    const result = [];
    pack.root.traverse(n => { if (n.isBone) result.push(...n.position, ...n.quaternion); });
    return result;
  };
  const held = pose();
  assert.ok(held.length && pack.finished);
  drag(shake.slice(0, 3), 50);
  advance(660);
  assert.equal(pack.current, 'death');
  assert.deepEqual(pose(), held);
  advance(250);
  assert.equal(pack.current, 'talk_idle');
  assert.deepEqual(events, ['faint', 'rest', 'again', null]);
  drag(shake, 50);
  reset();
  assert.equal(pack.current, 'talk_idle');
});
