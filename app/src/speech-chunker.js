/**
 * 渐进式流式语音切句器（纯函数，无 DOM 依赖，可供 chat.js 与 node:test 共用）。
 *
 * 策略：
 * - 第 1 段（chunkIndex === 0）：极速开口
 *   * >= 6 字遇强边界（，,；;。！？!?\n）立即切；
 *   * >= 8 字遇弱边界（…… / ~ / ～ / 、 / —）立即切；
 *   * 超过 18 字仍无标点时，在安全连词/语气词处切分，最多 22 字硬兜底（避开数字/英文词/括号内部）。
 * - 第 2 段（chunkIndex === 1）：过渡掩盖
 *   * >= 12 字遇句末标点切；>= 18 字遇逗号/分号切；>= 40 字兜底切。
 * - 第 3 段及以后（chunkIndex >= 2）：稳韵律
 *   * >= 20 字遇句末标点切；>= 60 字兜底切。
 */

const SPEAKABLE_STRIP_RE = /[\s，,。！？!?、…~～—\-·'"“”‘’()（）\[\]【】]/g;
const STRONG_PUNCT_RE = /[，,；;。！？!?\n]+/g;
const WEAK_PUNCT_RE = /(?:……|…+|~+|～+|、|—+|\.{3,})/g;
const SENTENCE_END_RE = /[。！？!?\n]+/g;
const CLAUSE_END_RE = /[，,；;。！？!?\n]+/g;
const CONJUNCTION_RE = /(但是|不过|而且|所以|如果|其实|因为|然后|可是|只是|或者|还有|于是|接着)/g;
const PARTICLE_RE = /(的话|呢|呀|吧|哦|啊|吗|啦|咯)/g;
const WORD_OR_NUM_CHAR = /[A-Za-z0-9._]/;

export function countSpeakableChars(text) {
  return String(text || '').replace(SPEAKABLE_STRIP_RE, '').length;
}

function insideBrackets(text, pos) {
  let depth = 0;
  for (let i = 0; i < pos; i++) {
    const ch = text[i];
    if (ch === '(' || ch === '（' || ch === '[' || ch === '【') depth++;
    else if (ch === ')' || ch === '）' || ch === ']' || ch === '】') depth = Math.max(0, depth - 1);
  }
  return depth > 0;
}

function isSafeNonSplitPos(text, pos) {
  if (pos <= 0 || pos >= text.length) return true;
  if (insideBrackets(text, pos)) return false;
  // 避免把连续英文单词或数字（如 RTX 3060 / Siren / 3.14）从中间劈开
  if (WORD_OR_NUM_CHAR.test(text[pos - 1]) && WORD_OR_NUM_CHAR.test(text[pos])) return false;
  return true;
}

function indexAtSpeakableCount(text, target) {
  let seen = 0;
  for (let i = 0; i < text.length; i++) {
    if (!SPEAKABLE_STRIP_RE.test(text[i])) {
      seen++;
      if (seen >= target) return i + 1;
    }
    SPEAKABLE_STRIP_RE.lastIndex = 0;
  }
  return text.length;
}

function findFirstMatchingBoundary(text, regex, minSpeakable) {
  const re = new RegExp(regex.source, 'g');
  let m;
  while ((m = re.exec(text))) {
    const end = m.index + m[0].length;
    if (insideBrackets(text, m.index)) continue;
    if (countSpeakableChars(text.slice(0, end)) >= minSpeakable) return end;
  }
  return -1;
}

function lastRegexEnd(text, regex) {
  const re = new RegExp(regex.source, 'g');
  let end = -1;
  let m;
  while ((m = re.exec(text))) {
    if (!insideBrackets(text, m.index)) end = m.index + m[0].length;
  }
  return end;
}

function findSoftBoundary(text, minSpeakable, softMaxSpeakable, hardMaxSpeakable) {
  const searchIdx = indexAtSpeakableCount(text, hardMaxSpeakable);
  const windowText = text.slice(0, searchIdx);

  // 1. 优先在连词之前切分（如 “…的话|但是…” -> 切在“但是”前）
  let best = -1;
  const conj = new RegExp(CONJUNCTION_RE.source, 'g');
  let m;
  while ((m = conj.exec(windowText))) {
    const pos = m.index;
    if (pos > 0 && isSafeNonSplitPos(text, pos) && countSpeakableChars(text.slice(0, pos)) >= minSpeakable) {
      best = pos;
    }
  }
  if (best > 0) return best;

  // 2. 其次在语气词/助词之后切分
  const part = new RegExp(PARTICLE_RE.source, 'g');
  while ((m = part.exec(windowText))) {
    const pos = m.index + m[0].length;
    if (isSafeNonSplitPos(text, pos) && countSpeakableChars(text.slice(0, pos)) >= minSpeakable) {
      best = pos;
    }
  }
  if (best > 0) return best;

  // 3. 超过硬上限时找最近的安全位置切分，绝不把英文词/数字截断
  if (countSpeakableChars(text) >= hardMaxSpeakable) {
    let cut = indexAtSpeakableCount(text, hardMaxSpeakable);
    while (cut < text.length && !isSafeNonSplitPos(text, cut)) cut++;
    return cut;
  }
  return -1;
}

export function findNextSpeechCut(rest, chunkIndex, force = false, opts = {}) {
  const text = String(rest || '');
  if (!text) return -1;

  const firstMinStrong = opts.firstMinStrong ?? 6;
  const firstMinWeak = opts.firstMinWeak ?? 8;
  const firstSoftMax = opts.firstSoftMax ?? 18;
  const firstHardMax = opts.firstHardMax ?? 22;
  const secondMinSentence = opts.secondMinSentence ?? 12;
  const secondMinClause = opts.secondMinClause ?? 18;
  const minChunkChars = opts.minChunkChars ?? 20;
  const maxChars = opts.maxChars ?? 200;

  if (force) {
    if (text.length <= maxChars) return text.length;
    const limit = text.slice(0, maxChars);
    const sent = lastRegexEnd(limit, SENTENCE_END_RE);
    if (sent > 0) return sent;
    const clause = lastRegexEnd(limit, CLAUSE_END_RE);
    if (clause > 0) return clause;
    return maxChars;
  }

  // 第 1 段：极速开口
  if (chunkIndex === 0) {
    const strong = findFirstMatchingBoundary(text, STRONG_PUNCT_RE, firstMinStrong);
    const weak = findFirstMatchingBoundary(text, WEAK_PUNCT_RE, firstMinWeak);
    if (strong > 0 && weak > 0) return Math.min(strong, weak);
    if (strong > 0) return strong;
    if (weak > 0) return weak;
    if (countSpeakableChars(text) >= firstSoftMax) {
      return findSoftBoundary(text, firstMinWeak, firstSoftMax, firstHardMax);
    }
    return -1;
  }

  // 第 2 段：过渡掩盖
  if (chunkIndex === 1) {
    const sent = findFirstMatchingBoundary(text, SENTENCE_END_RE, secondMinSentence);
    if (sent > 0) return sent;
    const clause = findFirstMatchingBoundary(text, STRONG_PUNCT_RE, secondMinClause);
    if (clause > 0) return clause;
    if (text.length >= 40) {
      const limit = text.slice(0, maxChars);
      const fb = lastRegexEnd(limit, CLAUSE_END_RE);
      return fb > 0 ? fb : Math.min(text.length, maxChars);
    }
    return -1;
  }

  // 第 3 段及以后：保韵律
  const sent = lastRegexEnd(text, SENTENCE_END_RE);
  if (sent > 0 && countSpeakableChars(text.slice(0, sent)) >= minChunkChars) {
    return sent;
  }
  if (text.length >= 60) {
    const limit = text.slice(0, maxChars);
    const fb = lastRegexEnd(limit, CLAUSE_END_RE);
    return fb > 0 ? fb : Math.min(text.length, maxChars);
  }
  return -1;
}
