import test from 'node:test';
import assert from 'node:assert/strict';
import { Group, Scene } from '../src/vendor/three/three.module.min.js';
import { createEntrance } from '../src/qpet-interaction/entrance.js';

function setup() {
  const actor = new Group();
  const model = new Group();
  model.scale.setScalar(0.35);
  actor.add(model);
  const scene = new Scene();
  scene.add(actor);
  return { actor, scene, model, fx: createEntrance(scene, actor) };
}

test('登场旋转一整圈，落地后恢复正面和原始模型尺寸', () => {
  const { actor, scene, model, fx } = setup();
  fx.start();
  assert.equal(fx.active, true);
  assert.ok(actor.scale.x < 0.01);
  fx.update(0.57);
  assert.equal(actor.rotation.y, 2 * Math.PI);
  assert.ok(actor.position.y > 0);
  assert.ok(scene.children[1].children.some(item => item.material.opacity > 0));
  fx.update(0.57);
  assert.equal(actor.rotation.y, 3 * Math.PI);
  fx.update(0.9);
  assert.equal(fx.active, false);
  assert.equal(scene.children[1].visible, false);
  assert.equal(actor.rotation.y, Math.PI);
  assert.deepEqual(actor.position.toArray(), [0, 0, 0]);
  assert.deepEqual(actor.scale.toArray(), [1, 1, 1]);
  assert.deepEqual(model.scale.toArray(), [0.35, 0.35, 0.35]);
});

test('主动转圈保留玩家设置的朝向，中断和重复播放不会堆积粒子', () => {
  const { actor, scene, fx } = setup();
  actor.rotation.y = 1.2;
  fx.start(false);
  const group = scene.children[1];
  const items = group.children.length;
  for (let i = 0; i < 10; i++) {
    fx.start(false);
    assert.equal(actor.scale.y, 1);
    fx.update(0.57);
    assert.equal(actor.rotation.y, 1.2 + Math.PI);
  }
  fx.stop();
  fx.update(0.8);
  assert.equal(actor.rotation.y, 1.2);
  assert.equal(actor.position.y, 0);
  assert.equal(actor.rotation.z, 0);
  assert.equal(group.visible, false);
  assert.equal(scene.children.length, 2);
  assert.equal(group.children.length, items);
});
