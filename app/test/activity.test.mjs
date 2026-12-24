import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { openPack } from '../src/qpet.js';
import { createActivity } from '../src/qpet-interaction/activity.js';
import { planTravel, createTravel } from '../src/q-travel.cjs';

const defaults = JSON.parse(readFileSync(new URL('../../config/config.example.json', import.meta.url))).qInteraction;
const area = { x: -1920, y: 0, width: 1920, height: 1080 };
const bounds = { x: -1100, y: 470, width: 320, height: 360 };
const model = new URL('../../assets/model/siren02.sdp', import.meta.url);

test('实际 Q 版模型的随机动作均会结束并恢复正面待机', { skip: !existsSync(model) }, async () => {
  globalThis.createImageBitmap = async () => ({});
  const bytes = readFileSync(model);
  const pack = await openPack(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length));
  for (const kind of ['march', 'talk', 'look', 'spin', 'combat']) {
    const rotation = { y: Math.PI };
    const controller = createActivity(pack, rotation, {}, {
      roaming: defaults.roaming, randomAction: { enabled: true, [kind]: true },
    });
    const played = new Set();
    let turned = false;
    for (let frame = 0; frame < 720; frame++) {
      controller.update(1 / 60, false, false);
      pack.update(1 / 60);
      played.add(pack.current);
      if (Math.abs(rotation.y - Math.PI) > 0.25) turned = true;
    }
    if (kind === 'march') assert.ok(played.has('walk'));
    if (kind === 'talk') assert.ok(played.has('talk_1') || played.has('talk_2'));
    if (kind === 'combat') assert.ok(played.has('shot') && played.has('aim_end'));
    if (kind === 'look' || kind === 'spin') assert.ok(turned);
    assert.equal(pack.current, 'talk_idle');
    assert.equal(rotation.y, Math.PI);
  }
});

test('不同屏幕坐标和倍率下，目标在工作区和指定半径内', () => {
  for (const scale of [0.5, 1, 2]) {
    for (const zone of ['near', 'screen']) {
      const cfg = { ...defaults.roaming, area: zone };
      const b = { ...bounds, width: 320 * scale, height: 360 * scale };
      const home = b.x + b.width / 2;
      for (let i = 0; i < 100; i++) {
        const plan = planTravel(b, area, home, cfg);
        assert.ok(plan);
        b.x += plan.dx;
        assert.ok(b.x >= area.x && b.x + b.width <= 0);
        if (zone === 'near') assert.ok(Math.abs(b.x + b.width / 2 - home) <= 300);
      }
    }
  }
  assert.equal(planTravel(bounds, area, -940, { ...defaults.roaming, walk: false }).action, 'run');
  assert.equal(planTravel(bounds, area, -940, { ...defaults.roaming, allowRun: false }).action, 'walk');
});

test('移动只改变 x，能返回原点、取消和阻止新移动', async () => {
  let b = { ...bounds };
  let allowed = true;
  const win = { getBounds: () => b, setBounds: value => { b = value; } };
  const travel = createTravel(() => win, () => area, () => allowed);
  travel.mark();
  assert.equal(await travel.move(-32, 'run'), true);
  assert.deepEqual(b, { ...bounds, x: bounds.x - 32 });
  travel.back();
  assert.deepEqual(b, bounds);
  const pending = travel.move(250, 'walk');
  travel.stop();
  assert.equal(await pending, false);
  allowed = false;
  assert.equal(await travel.move(100, 'run'), false);
  assert.deepEqual(b, bounds);
});

function setup(roaming, randomAction, plan) {
  const config = { roaming: { ...defaults.roaming, ...roaming }, randomAction };
  const rotation = { y: Math.PI };
  const calls = [];
  const pack = {
    base: 'talk_idle', current: 'talk_idle',
    play(name) { this.current = name; this.finished = false; return true; },
  };
  let finish;
  const host = {
    planWalk: async () => plan,
    walk(dx, action) {
      calls.push({ dx, action, yaw: rotation.y });
      return new Promise(resolve => { finish = resolve; });
    },
    stopWalk() { finish(false); },
  };
  const activity = createActivity(pack, rotation, host, config);
  function tick(frames = 1, blocked = false, hovered = false, stationaryOnly = false) {
    for (let i = 0; i < frames; i++) activity.update(1 / 60, blocked, hovered, stationaryOnly);
  }
  return { pack, rotation, calls, tick, finish: () => finish(true), activity };
}

test('走跑前先转身，结束后恢复正面', async () => {
  for (const dx of [-180, 180]) {
    for (const action of ['run', 'walk']) {
      const s = setup({ enabled: true }, { enabled: false }, { dx, action });
      s.tick(241);
      await Promise.resolve();
      s.tick(30);
      assert.deepEqual(s.calls, [{ dx, action, yaw: Math.PI + Math.sign(dx) * Math.PI / 2 }]);
      assert.equal(s.pack.current, action);
      s.finish();
      await Promise.resolve();
      s.tick(30);
      assert.equal(s.rotation.y, Math.PI);
      assert.equal(s.pack.current, 'talk_idle');
    }
  }
});

test('悬停取消行程，晚到的规划结果不抢占手动动作', async () => {
  const s = setup({ enabled: true }, {}, { dx: 100, action: 'walk' });
  s.tick(241);
  s.tick(1, true);
  s.pack.play('stun');
  await Promise.resolve();
  s.tick(500);
  assert.equal(s.pack.current, 'stun');
  assert.equal(s.calls.length, 0);
  s.pack.play(s.pack.base);
  s.tick(400);
  await Promise.resolve();
  s.tick(30);
  assert.equal(s.calls.length, 1);
  s.tick(1, false, true);
  await Promise.resolve();
  assert.equal(s.pack.current, s.pack.base);
  s.tick(500, false, true);
  assert.equal(s.calls.length, 1);
});

test('原地踏步独立运行，始终正面，不移动窗口', () => {
  const s = setup({ enabled: false }, { enabled: true, march: true });
  s.rotation.y = 0;
  s.tick(280);
  assert.equal(s.pack.current, 'walk');
  assert.equal(s.rotation.y, Math.PI);
  for (let i = 0; i < 2; i++) {
    s.pack.finished = true;
    s.tick();
  }
  assert.equal(s.pack.current, 'talk_idle');
  assert.equal(s.calls.length, 0);
});

test('聊天窗口打开时只执行原地动作，手动打断后可恢复', () => {
  const s = setup({ enabled: true }, { enabled: true, march: true }, { dx: 120, action: 'run' });
  s.tick(280, false, false, true);
  assert.equal(s.pack.current, 'walk');
  assert.equal(s.calls.length, 0);
  s.tick(1, true, false, true);
  assert.equal(s.pack.current, s.pack.base);
  s.tick(400, false, false, true);
  assert.equal(s.pack.current, 'walk');
  assert.equal(s.calls.length, 0);
});

test('打开聊天框取消移动计划，关闭后恢复自由活动', async () => {
  const s = setup({ enabled: true }, { enabled: false }, { dx: 120, action: 'run' });
  s.tick(241);
  s.tick(1, false, false, true);
  await Promise.resolve();
  s.tick(500, false, false, true);
  assert.equal(s.calls.length, 0);
  s.tick(240);
  await Promise.resolve();
  s.tick(30);
  assert.equal(s.pack.current, 'run');
  s.tick(1, false, false, true);
  assert.equal(s.pack.current, s.pack.base);
});

test('活泼档连续对话时能反复原地踏步并恢复说话，结束后恢复待机', { skip: !existsSync(model) }, async () => {
  globalThis.createImageBitmap = async () => ({});
  const bytes = readFileSync(model);
  const pack = await openPack(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length));
  const activity = createActivity(pack, { y: Math.PI }, {}, {
    roaming: { ...defaults.roaming, enabled: true, activity: 'active' },
    randomAction: { enabled: true, march: true },
  });
  const sequence = [];
  for (let frame = 0; frame < 1200; frame++) {
    if (frame % 30 === 0) activity.setTalking(true);
    activity.update(1 / 60, false, false, true);
    pack.update(1 / 60);
    if (sequence.at(-1) !== pack.current) sequence.push(pack.current);
  }
  assert.deepEqual(sequence.slice(0, 5), ['talk_1', 'walk', 'talk_1', 'walk', 'talk_1']);
  activity.setTalking(false);
  activity.interrupt();
  assert.equal(pack.current, pack.base);
});
