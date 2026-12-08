'use strict';
// "Apply to new sessions": writes the picker's main-agent recommendation into
// the two settings Claude Code itself reads at session start:
//   ~/.claude/settings.json  model                          (alias, e.g. "sonnet")
//   ~/.claude/settings.json  modelSettings.<id>.effortLevel (low|medium|high|xhigh)
// Only ever user-initiated (sidebar button / CLI). The previous values are kept
// in ~/.claude/orchestrator/main-selection.json and restored exactly by
// restore() (and by the uninstaller), unless the user changed them since.
const fs = require('fs');
const path = require('path');
const { readJson, writeJsonAtomic } = require('./store');
const P = require('./paths');
const PK = require('./picker');
const { iso } = require('./util');

const ABSENT = '__absent__';

function selectionPath() {
  return path.join(P.globalDir(), 'main-selection.json');
}
function readSettings() {
  const f = P.claudeSettingsPath();
  if (!fs.existsSync(f)) return { data: {}, file: f };
  let txt;
  try {
    txt = fs.readFileSync(f, 'utf8');
    return { data: txt.trim() ? JSON.parse(txt) : {}, file: f };
  } catch (e) {
    throw new Error(`${f} is not valid JSON; nothing was changed`);
  }
}
function backup(file, tag) {
  if (!fs.existsSync(file)) return null;
  const dir = path.join(P.homeDir(), '.claude', 'backups');
  fs.mkdirSync(dir, { recursive: true });
  const b = path.join(dir, `settings.json.pre-orchestrator-${tag}-${new Date().toISOString().replace(/[:.]/g, '-')}`);
  fs.copyFileSync(file, b);
  return b;
}
function status() {
  const sel = readJson(selectionPath()).data;
  if (!sel || !sel.applied) return { applied: null };
  let s = {};
  try {
    s = readSettings().data;
  } catch (e) {
    return { applied: sel.applied, inEffect: null, error: e.message };
  }
  const id = sel.applied.modelId;
  const eff = id && s.modelSettings && s.modelSettings[id] && s.modelSettings[id].effortLevel;
  return { applied: sel.applied, at: sel.at, inEffect: s.model === sel.applied.model && (!sel.applied.effort || eff === sel.applied.effort), previous: sel.previous };
}

/** Apply { model: alias, effort } to new sessions. Returns { backup, applied }. */
function apply({ model, effort }) {
  const entry = PK.availability().find((c) => c.alias === model);
  if (!entry) throw new Error('unknown model alias: ' + model);
  if (entry.status === 'unavailable') throw new Error(`${model} is unavailable: ${entry.note}`);
  const eff = effort ? PK.clampEffort(effort, entry.id, PK.SETTINGS_EFFORTS).effort : null;
  const { data: s, file } = readSettings();
  const sel = readJson(selectionPath()).data || {};
  // Remember what was there before the FIRST apply, per key we touch.
  const previous = sel.previous || { model: 'model' in s ? s.model : ABSENT, efforts: {} };
  if (eff && !(entry.id in previous.efforts)) {
    const cur = s.modelSettings && s.modelSettings[entry.id] && 'effortLevel' in s.modelSettings[entry.id] ? s.modelSettings[entry.id].effortLevel : ABSENT;
    previous.efforts[entry.id] = cur;
  }
  const b = backup(file, 'model');
  s.model = model;
  if (eff) {
    s.modelSettings = s.modelSettings || {};
    s.modelSettings[entry.id] = { ...(s.modelSettings[entry.id] || {}), effortLevel: eff };
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeJsonAtomic(file, s, { backup: false });
  const applied = { model, modelId: entry.id, effort: eff };
  const appliedEfforts = { ...(sel.appliedEfforts || {}) };
  if (eff) appliedEfforts[entry.id] = eff;
  writeJsonAtomic(selectionPath(), { at: iso(), applied, appliedEfforts, previous, backup: sel.backup || b }, { backup: false });
  return { backup: b, applied };
}

/** Put back the values that were there before apply(); values the user changed since are left alone. */
function restore() {
  const sel = readJson(selectionPath()).data;
  if (!sel || !sel.applied) return { restored: false, reason: 'nothing applied' };
  const { data: s, file } = readSettings();
  const changes = [];
  if (s.model === sel.applied.model) {
    if (sel.previous.model === ABSENT) delete s.model;
    else s.model = sel.previous.model;
    changes.push('model');
  }
  for (const [id, prev] of Object.entries(sel.previous.efforts || {})) {
    const ms = s.modelSettings && s.modelSettings[id];
    if (!ms) continue;
    const appliedEffort = (sel.appliedEfforts || {})[id] || null;
    if (appliedEffort && ms.effortLevel !== appliedEffort) continue; // user changed it since
    if (prev === ABSENT) delete ms.effortLevel;
    else ms.effortLevel = prev;
    if (!Object.keys(ms).length) delete s.modelSettings[id];
    changes.push(`modelSettings.${id}.effortLevel`);
  }
  if (s.modelSettings && !Object.keys(s.modelSettings).length) delete s.modelSettings;
  let b = null;
  if (changes.length) {
    b = backup(file, 'model-restore');
    writeJsonAtomic(file, s, { backup: false });
  }
  fs.rmSync(selectionPath(), { force: true });
  return { restored: changes.length > 0, changes, backup: b };
}

module.exports = { apply, restore, status, selectionPath };
