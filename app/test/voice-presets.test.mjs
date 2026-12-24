import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readDialogues, saveDialogues } from '../src/dialogues.cjs';
import { presetGroups, createPicker } from '../src/voice-presets.js';
import { createPresetVoice } from '../src/qpet-interaction/voice.js';

const cfg = JSON.parse(readFileSync(new URL('../../config/config.example.json', import.meta.url)));

test('五组预设逐句选语气，未指定的台词继续使用原语气', () => {
  const groups = presetGroups({ ...cfg, presetTones: {
    'face.1': 'angry', 'petting.prince': 'sad', 'chest.1': 'unknown',
    'dialogue.timeout1': 'neutral', 'dialogue.wake': 'happy',
  } });
  const [face, chest, petting, dizziness, dialogue] = groups;
  assert.deepEqual(groups.map(g => Object.keys(g.lines).length), [3, 3, 5, 5, 5]);
  assert.deepEqual(Object.values(face.emotions), ['neutral', 'angry', 'happy']);
  assert.equal(chest.emotions[1], 'sad');
  assert.equal(petting.emotions.prince, 'sad');
  assert.equal(dizziness.emotions.light, 'sad');
  const pick = createPicker(groups);
  assert.equal(pick('dialogue', 'wake').emotion, 'happy');
  assert.notEqual(pick('dialogue', 'timeout_exit').id, pick('dialogue', 'timeout_exit').id);
  assert.equal(dialogue.emotions.timeout1, 'neutral');
  assert.equal(dialogue.emotions.timeout0, '');
  assert.equal(pick('dialogue', 'voiceprint_reject').emotion, 'angry');
});

test('启动时逐句请求缓存，重复就绪不重发，切换音色后重新加载', async t => {
  const requests = [];
  const previous = globalThis.AudioBuffer;
  globalThis.AudioBuffer = class { getChannelData() { return new Float32Array(4); } };
  t.after(() => { globalThis.AudioBuffer = previous; });
  t.mock.method(globalThis, 'fetch', async (_, opts) => {
    requests.push(JSON.parse(opts.body));
    return { ok: true, arrayBuffer: async () => new ArrayBuffer(8) };
  });
  const [face] = presetGroups({ presetTones: { 'face.0': 'sad' } });
  const voice = createPresetVoice({
    ...face, tts: {}, busy: () => false,
    parseWavHeader: () => ({ format: { sampleRate: 32000, channels: 1 }, headerLength: 0 }),
  });
  await Promise.all([voice.warm(), voice.warm()]);
  await voice.warm();
  assert.deepEqual(requests.map(r => r.emotion), ['sad', 'happy', 'happy']);
  assert.ok(requests.every(r => r.cache && r.preset && r.cache_group === 'face'));
  voice.clear();
  await voice.warm();
  assert.equal(requests.length, 6);
});

test('自定义台词按 ID 保存和还原，禁用或空组不生成语音', t => {
  const dir = mkdtempSync(join(tmpdir(), 'siren-lines-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'dialogues.json');
  const [face, chest, , , fixed] = presetGroups(cfg);
  assert.deepEqual(Object.values(face.emotions), ['neutral', 'happy', 'happy']);
  assert.deepEqual(Object.values(chest.emotions), ['sad', 'sad', 'sad']);
  const item = { id: 'custom-1', event: 'click', text: '新台词', enabled: true, emotion: 'angry' };
  saveDialogues(file, { face: [{ ...face.rows[1], enabled: false }, item], chest: [], dialogue: fixed.rows });
  const groups = presetGroups({ ...cfg, dialogues: readDialogues(file) });
  assert.deepEqual(groups[0].lines, { 'custom-1': '新台词' });
  assert.deepEqual(groups[1].lines, {});
  const pick = createPicker(groups);
  assert.equal(pick('chest', 'click'), null);
  assert.equal(pick('face', 'click').emotion, 'angry');
  assert.equal(pick('face', 'click').text, '新台词');
  assert.equal(pick('dizziness', 'rest').id, 'rest');
  assert.equal(pick('petting', 'long').id, 'shy');
  assert.throws(() => saveDialogues(file, { face: [item, item] }));
  assert.throws(() => saveDialogues(file, { face: [{ ...item, text: '  ' }] }));
  assert.equal(readDialogues(file).face[1].id, item.id);
  const restored = presetGroups({ ...cfg, dialogues: saveDialogues(file, { face: null }) });
  assert.deepEqual(restored[0].rows, face.rows);
  assert.deepEqual(restored[1].rows, []);
});
