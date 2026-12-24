'use strict';
const fs = require('node:fs');
const events = {
  face: ['click'], chest: ['click'], petting: ['normal', 'long', 'both'],
  dizziness: ['light', 'dizzy', 'faint', 'rest', 'again'],
  dialogue: ['wake', 'exit', 'timeout_exit', 'voiceprint_reject'],
};

function validate(groups) {
  if (!groups || typeof groups !== 'object' || Array.isArray(groups)) throw Error('台词文件格式错误');
  for (const [group, rows] of Object.entries(groups)) {
    if (!Object.hasOwn(events, group) || !Array.isArray(rows)) throw Error('未知台词分组');
    const ids = new Set();
    for (const row of rows) {
      if (!row || typeof row.id !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(row.id) ||
          ids.has(row.id) || !events[group].includes(row.event) ||
          typeof row.text !== 'string' || !row.text.trim() || row.text.length > 500 ||
          !['', 'neutral', 'happy', 'angry', 'sad'].includes(row.emotion) ||
          typeof row.enabled !== 'boolean') throw Error('请检查台词内容、语气和触发场景');
      ids.add(row.id);
    }
  }
  return groups;
}

function readDialogues(file) {
  return fs.existsSync(file) ? validate(JSON.parse(fs.readFileSync(file, 'utf8'))) : {};
}

function saveDialogues(file, patch) {
  const groups = readDialogues(file);
  for (const [key, rows] of Object.entries(patch)) {
    if (!Object.hasOwn(events, key)) throw Error('未知台词分组');
    if (rows === null) delete groups[key];
    else groups[key] = rows;
  }
  validate(groups);
  fs.writeFileSync(file + '.tmp', JSON.stringify(groups, null, 2) + '\n', 'utf8');
  fs.renameSync(file + '.tmp', file);
  return groups;
}

module.exports = { readDialogues, saveDialogues };
