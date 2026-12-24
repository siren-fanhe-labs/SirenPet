export const pettingLines = {
  prince: '王子殿下……嘿嘿。',
  comfort: '好舒服……',
  happy: '赛莲很喜欢哦。',
  more: '可以……再摸摸吗？',
  shy: '呜……有点害羞……',
};
export const clickLines = {
  face: ['王子殿下，脸要戳圆啦！', '唔……好痒呀。', '嘿嘿，换另一边？'],
  chest: ['王子殿下，不要乱摸啦！', '呜……好害羞。', '等、等一下……手拿开嘛。'],
};
export const dizzyLines = {
  light: '呜……有点晕。',
  dizzy: '怎么还在转呀……',
  faint: '王子殿下……',
  rest: '让我躺一会……',
  again: '呜……别再摇啦。',
};

export const tones = { happy: '开心', neutral: '平静', sad: '低落', angry: '生气' };

export const triggers = {
  face: { click: '戳脸' },
  chest: { click: '胸前' },
  petting: { normal: '普通摸头', long: '长时间摸头', both: '普通和长时间' },
  dizziness: { light: '轻微眩晕', dizzy: '强烈眩晕', faint: '晕倒', rest: '倒地休息', again: '倒地后再摇' },
  dialogue: { wake: '唤醒', exit: '告别', timeout_exit: '超时告别', voiceprint_reject: '声纹不匹配' },
};

function triggerFor(group, id) {
  if (group === 'petting') return id === 'shy' ? 'both' : 'normal';
  if (group === 'dialogue' && id.startsWith('timeout')) return 'timeout_exit';
  return group === 'face' || group === 'chest' ? 'click' : id;
}

export function defaultTone(group, event) {
  if (group === 'dialogue') return event === 'voiceprint_reject' ? 'angry' : '';
  return group === 'dizziness' || group === 'chest' ? 'sad' : 'happy';
}

// 已保存的行按稳定 ID 关联音频，删除或禁用其他行不会改变关联。

export function presetGroups(cfg) {
  const kws = cfg.kws || {};
  const dialogue = {
    wake: kws.wake_reply || '在的，王子殿下！',
    exit: kws.exit_reply || '王子殿下再见，赛莲会想你的！',
  };
  const timeouts = kws.timeout_replies?.length ? kws.timeout_replies : [
    '王子殿下是不是很忙呀？那我先不打扰您啦，需要我的时候再叫我哦~',
    '王子殿下肯定在忙，赛莲乖乖等您~',
  ];
  timeouts.forEach((text, i) => { dialogue['timeout' + i] = text; });
  if (cfg.voiceprint?.mismatch_reply) dialogue.voiceprint_reject = cfg.voiceprint.mismatch_reply;
  const groups = {
    face: ['戳脸', clickLines.face],
    chest: ['胸前', clickLines.chest],
    petting: ['摸头', pettingLines],
    dizziness: ['眩晕', dizzyLines],
    dialogue: ['固定对话', dialogue],
  };
  return Object.entries(groups).map(([group, [label, source]]) => {
    const defaults = Object.entries(source).map(([id, text]) => {
      const event = triggerFor(group, id);
      const value = cfg.presetTones?.[group + '.' + id];
      const fallback = group === 'face' && id === '0' ? 'neutral' :
        event === 'voiceprint_reject' ? cfg.voiceprint.mismatch_emotion || 'angry' : defaultTone(group, event);
      const emotion = Object.hasOwn(tones, value) ? value : fallback;
      return { id, event, text, emotion, enabled: true };
    });
    const saved = cfg.dialogues?.[group];
    const rows = Array.isArray(saved) ? saved : defaults;
    const active = rows.filter(r => r.enabled !== false && r.text.trim());
    return { group, label, rows, defaults,
      lines: Object.fromEntries(active.map(r => [r.id, r.text])),
      emotions: Object.fromEntries(active.map(r => [r.id, r.emotion])),
    };
  });
}

export function createPicker(groups) {
  const byName = new Map(groups.map(g => [g.group, g.rows]));
  const previous = new Map();
  return (group, event) => {
    const options = (byName.get(group) || []).filter(row => row.enabled !== false &&
      (row.event === event || (group === 'petting' && row.event === 'both')));
    const key = group + '.' + event;
    const fresh = options.filter(row => row.text !== previous.get(key));
    const pool = fresh.length ? fresh : options;
    if (!pool.length) return null;
    const selected = pool[Math.floor(Math.random() * pool.length)];
    previous.set(key, selected.text);
    return selected;
  };
}
