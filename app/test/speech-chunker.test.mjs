import test from 'node:test';
import assert from 'node:assert/strict';
import { countSpeakableChars, findNextSpeechCut } from '../src/speech-chunker.js';

test('首段在 6 字以上强标点立刻切分（经典 38 字长句不再等第二逗号）', () => {
  const s = '今晚我们去海边散步吧，听听浪花拍打礁石的声音，再一起等天上的星星慢慢亮起来。';
  const cut = findNextSpeechCut(s, 0, false);
  assert.equal(s.slice(0, cut), '今晚我们去海边散步吧，');
});

test('首段支持省略号/波浪号/顿号弱边界，且跳过过短的前置逗号', () => {
  const s = '呜……王子殿下，今天我用泡泡做了一座花园……我们去看看吧！';
  // “呜……”仅1字跳过，“呜……王子殿下，”仅5字跳过；到“花园……”累计18字触发弱边界
  const cut = findNextSpeechCut(s, 0, false);
  assert.equal(s.slice(0, cut), '呜……王子殿下，今天我用泡泡做了一座花园……');
});

test('无标点超长句在软上限处按连词/语气词安全切分，不等 60 字', () => {
  const s = '我今天在海底花园里打磨了好久泡泡海玻璃但是还没有完全做好呢';
  const cut = findNextSpeechCut(s, 0, false);
  assert.ok(cut > 0 && cut < s.length);
  const head = s.slice(0, cut);
  assert.ok(countSpeakableChars(head) >= 8 && countSpeakableChars(head) <= 22);
  assert.equal(head, '我今天在海底花园里打磨了好久泡泡海玻璃');
});

test('无标点硬上限切分不劈断英文单词与数字（如 RTX 3060 / Siren）', () => {
  const s = '这是一段完全没有标点并且正好在边界出现RTX3060显卡型号的测试长句';
  const cut = findNextSpeechCut(s, 0, false);
  assert.ok(cut > 0);
  const head = s.slice(0, cut);
  assert.ok(!head.endsWith('RTX') && !head.endsWith('RTX30'));
  assert.ok(head.includes('RTX3060'));
});

test('第二段与后续段采用渐进窗口，流结束 force=true 强制吐完', () => {
  const rest = '听听浪花拍打礁石的声音，再一起等天上的星星慢慢亮起来。';
  const cut2 = findNextSpeechCut(rest, 1, false);
  assert.equal(rest.slice(0, cut2), rest);

  const shortTail = '好呀。';
  assert.equal(findNextSpeechCut(shortTail, 2, false), -1);
  assert.equal(findNextSpeechCut(shortTail, 2, true), shortTail.length);
});
