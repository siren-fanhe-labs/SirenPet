// 与气泡共用台词。网关负责 WAV 磁盘缓存，这里只保留当前音色的可播放缓冲区。
export function createPresetVoice({ tts, parseWavHeader, getContext, busy, reportSpeaking, lines, emotions, group }) {
  const buffers = new Map();
  let controller = null;
  let source = null;
  let queued = null;

  function stop() {
    queued = null;
    if (!source) return;
    source.onended = null;
    source.stop();
    source.disconnect();
    source = null;
    reportSpeaking(false);
  }

  function clear() {
    controller?.abort();
    controller = null;
    buffers.clear();
    stop();
  }

  async function warm() {
    if (controller || buffers.size === Object.keys(lines).length) return;
    controller = new AbortController();
    const { signal } = controller;
    for (const [event, text] of Object.entries(lines)) {
      if (buffers.has(event)) continue;
      while (!signal.aborted && busy()) await new Promise(resolve => setTimeout(resolve, 300));
      if (signal.aborted) return;
      try {
        const res = await fetch(tts.url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: AbortSignal.any([signal, AbortSignal.timeout(120000)]),
          body: JSON.stringify({
            text, emotion: emotions[event], cache: true, cache_group: group, preset: true, streaming_mode: 1,
            text_lang: tts.textLang, prompt_lang: tts.promptLang, text_split_method: tts.splitMethod,
          }),
        });
        if (!res.ok) throw Error('HTTP ' + res.status);
        const bytes = new Uint8Array(await res.arrayBuffer());
        if (signal.aborted) return;
        // 流式 WAV 的长度字段可能是占位值，使用实际收到的 PCM 字节数。
        const { format, headerLength } = parseWavHeader(bytes);
        const { sampleRate, channels } = format;
        const pcm = new DataView(bytes.buffer, headerLength);
        const length = Math.floor(pcm.byteLength / (2 * channels));
        const buffer = new AudioBuffer({ length, sampleRate, numberOfChannels: channels });
        for (let ch = 0; ch < channels; ch++) {
          const data = buffer.getChannelData(ch);
          for (let i = 0; i < length; i++) data[i] = pcm.getInt16((i * channels + ch) * 2, true) / 32768;
        }
        buffers.set(event, buffer);
      } catch (err) {
        if (signal.aborted) return;
        console.warn('[互动语音] 预热失败', event, err.message);
      }
    }
    if (signal.aborted) return;
    controller = null;
    console.log('[预设语音] 已加载', group, buffers.size, '/', Object.keys(lines).length);
  }

  function play(event) {
    const buffer = buffers.get(event);
    if (busy() || !buffer) return;
    // 连续倒地台词等上一句说完，重复晃动最多保留最后一句。
    if (source) {
      queued = event;
      return;
    }
    const ctx = getContext(buffer.sampleRate);
    const node = ctx.createBufferSource();
    node.buffer = buffer;
    node.connect(ctx.destination);
    node.onended = () => {
      if (source !== node) return;
      node.disconnect();
      source = null;
      const next = queued;
      queued = null;
      if (next) play(next);
      if (!source) reportSpeaking(false);
    };
    node.start();
    source = node;
    reportSpeaking(true);
    return true;
  }

  return { warm, clear, play, stop, get playing() { return !!source; } };
}
