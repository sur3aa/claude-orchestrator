'use strict';
// Global configuration (~/.claude/orchestrator/config.json): master switch,
// per-project exclusions and all thresholds. One file, edited from VS Code.
const fs = require('fs');
const path = require('path');
const { readJson, writeJsonAtomic, withLock } = require('./store');
const P = require('./paths');

const DEFAULTS = Object.freeze({
  enabled: true,
  defaultProjectEnabled: true,
  excludedProjects: [],
  includedProjects: [],
  subagents: {
    runtimeLimitMinutes: 30,
    contextWarningPercent: 25,
    contextHandoffPercent: 30,
    autoReplace: true,
    readOnlyCallsAfterCheckpoint: 6,
    maxAttemptsPerTask: 4,
  },
  mainAgent: {
    // Claude Code auto-compacts 1M-window sessions at roughly 300-600k tokens
    // (observed 306k-607k in this account), so the handoff must be ready before 30%.
    warningPercent: 20,
    prepareHandoffPercent: 25,
    criticalHandoffPercent: 30,
  },
  // Context window per model id, used to turn real token counts into a
  // percentage when Claude Code has not reported the window itself.
  // Documented windows (Anthropic model table, Dec 2026). "default" is the
  // conservative fallback for any model not listed: never 1M without evidence.
  // A window is raised automatically only when a session's real token count
  // exceeds it (evidence), and replaced by Claude Code's own report when the
  // status line runs.
  contextWindows: {
    default: 200000,
    'claude-fable-5-2': 1000000,
    'claude-fable-5-1': 1000000,
    'claude-fable-5': 1000000,
    'claude-mythos-5-2': 1000000,
    'claude-mythos-5-1': 1000000,
    'claude-opus-5-6': 1000000,
    'claude-opus-5-5': 1000000,
    'claude-opus-5': 1000000,
    'claude-opus-4-8': 1000000,
    'claude-opus-4-7': 1000000,
    'claude-opus-4-6': 1000000,
    'claude-sonnet-5-6': 1000000,
    'claude-sonnet-5-5': 1000000,
    'claude-sonnet-5': 1000000,
    'claude-sonnet-4-6': 1000000,
    'claude-haiku-5-5': 1000000,
    'claude-haiku-4-5': 200000,
  },
  // Automatic model & effort picker (engine/lib/picker.js).
  picker: {
    autoModel: true,
    autoEffort: true,
    preference: 'balanced', // efficiency | balanced | quality
    minModel: null, // haiku | sonnet | opus | fable
    modelOverride: null, // manual model for every subagent (and the main recommendation)
    effortOverride: null, // manual effort: low | medium | high | xhigh | max
    applyToSubagents: true,
    respectExplicit: true, // keep a model/effort the Agent call already names
    escalateOnStuck: true,
    recommendForMain: true,
    notifyMainMismatch: true,
    projects: {}, // per-project overrides, keyed by normalised project path
  },
  recovery: {
    enabled: true,
    maxInjectChars: 9000,
    remindOutstandingTasks: true,
  },
  analytics: {
    enabled: true,
    spikePercent: 5,
  },
  dashboard: {
    enabled: true,
    brainViewEnabled: true,
    statusBarEnabled: true,
  },
  monitoring: {
    externalServices: false,
    aiMonitoring: false,
    localOnly: true,
  },
});

function isObj(x) {
  return x && typeof x === 'object' && !Array.isArray(x);
}

function deepMerge(base, over) {
  const out = Array.isArray(base) ? base.slice() : { ...base };
  if (!isObj(over)) return out;
  for (const [k, v] of Object.entries(over)) {
    out[k] = isObj(v) && isObj(base[k]) ? deepMerge(base[k], v) : v;
  }
  return out;
}

function defaults() {
  return JSON.parse(JSON.stringify(DEFAULTS));
}

/** Effective config = defaults overlaid with the user's file. Never throws. */
function loadConfig() {
  const r = readJson(P.globalConfigPath());
  const cfg = deepMerge(defaults(), r.data || {});
  if (!Array.isArray(cfg.excludedProjects)) cfg.excludedProjects = [];
  if (!Array.isArray(cfg.includedProjects)) cfg.includedProjects = [];
  return { cfg, exists: r.exists, recovered: r.recovered, error: r.error };
}

/** Longest list entry that contains root (most specific rule wins). */
function bestMatch(list, root) {
  let best = null;
  for (const e of list || []) {
    if (!P.isSameOrInside(root, e)) continue;
    const k = P.pathKey(e);
    if (!best || k.length > best.length) best = k;
  }
  return best;
}

/**
 * Whether orchestration runs for a project.
 * Returns { enabled, reason, matched } where reason is one of
 * global-disabled | excluded | included | default | default-disabled.
 */
function projectStatus(cfg, root) {
  if (!cfg.enabled) return { enabled: false, reason: 'global-disabled', matched: null };
  const ex = bestMatch(cfg.excludedProjects, root);
  const inc = bestMatch(cfg.includedProjects, root);
  if (ex && (!inc || ex.length >= inc.length)) return { enabled: false, reason: 'excluded', matched: ex };
  if (inc) return { enabled: true, reason: 'included', matched: inc };
  return cfg.defaultProjectEnabled
    ? { enabled: true, reason: 'default', matched: null }
    : { enabled: false, reason: 'default-disabled', matched: null };
}

/** Change one project's rule so it ends up enabled/disabled. State files are never touched. */
function applyProjectEnabled(cfg, root, on) {
  const k = P.pathKey(root);
  const norm = P.normalizePath(root);
  cfg.excludedProjects = (cfg.excludedProjects || []).filter((e) => P.pathKey(e) !== k);
  cfg.includedProjects = (cfg.includedProjects || []).filter((e) => P.pathKey(e) !== k);
  const st = projectStatus({ ...cfg, enabled: true }, norm);
  if (st.enabled !== on) (on ? cfg.includedProjects : cfg.excludedProjects).push(norm);
  return cfg;
}

/**
 * Read-modify-write the user's config file under a lock. Only keys the user
 * file already has, or that the mutator sets, are written (defaults stay implicit).
 */
function updateConfig(mutator) {
  const file = P.globalConfigPath();
  return withLock(path.join(P.globalDir(), 'config.lock'), () => {
    const r = readJson(file);
    // A file somebody broke while editing it by hand still holds their settings: keep a copy.
    if (r.error && r.exists) fs.copyFileSync(file, path.join(P.globalDir(), `config.corrupt-${Date.now()}.json`));
    const user = isObj(r.data) ? r.data : {};
    const eff = deepMerge(defaults(), user);
    mutator(eff, user);
    // Persist: the user's own keys plus anything the mutator changed.
    const out = { ...user };
    for (const k of Object.keys(eff)) {
      if (JSON.stringify(eff[k]) !== JSON.stringify(DEFAULTS[k]) || k in user || k === 'enabled') out[k] = eff[k];
    }
    writeJsonAtomic(file, out);
    return deepMerge(defaults(), out);
  });
}

function setGlobalEnabled(on) {
  return updateConfig((c) => {
    c.enabled = !!on;
  });
}

function setProjectEnabled(root, on) {
  return updateConfig((c) => applyProjectEnabled(c, root, !!on));
}

function removeListEntry(listName, entry) {
  return updateConfig((c) => {
    const k = P.pathKey(entry);
    c[listName] = (c[listName] || []).filter((e) => P.pathKey(e) !== k);
  });
}

/** Set a numeric/boolean setting by dotted key, e.g. "subagents.contextHandoffPercent". */
function setValue(dotted, value) {
  const parts = String(dotted).split('.');
  const allowed = ['subagents', 'mainAgent', 'recovery', 'analytics', 'dashboard', 'contextWindows', 'defaultProjectEnabled', 'picker'];
  if (parts[0] === 'picker' && parts[1] === 'projects') throw new Error('use setProjectPicker for project overrides');
  if (parts[0] === 'picker') validatePicker(parts[1], value);
  if (!allowed.includes(parts[0])) throw new Error('setting not editable: ' + dotted);
  return updateConfig((c) => {
    let o = c;
    for (const p of parts.slice(0, -1)) {
      if (!isObj(o[p])) o[p] = {};
      o = o[p];
    }
    o[parts[parts.length - 1]] = value;
  });
}

const PICKER_ENUMS = {
  preference: ['efficiency', 'balanced', 'quality'],
  minModel: [null, 'haiku', 'sonnet', 'opus', 'fable'],
  modelOverride: [null, 'haiku', 'sonnet', 'opus', 'fable'],
  effortOverride: [null, 'low', 'medium', 'high', 'xhigh', 'max'],
};
function validatePicker(key, value) {
  if (PICKER_ENUMS[key]) {
    if (!PICKER_ENUMS[key].includes(value)) throw new Error(`invalid ${key}: ${value}`);
  } else if (typeof value !== 'boolean') throw new Error(`${key} must be true or false`);
}
const PICKER_KEYS = ['autoModel', 'autoEffort', 'preference', 'minModel', 'modelOverride', 'effortOverride', 'applyToSubagents'];
/**
 * Project-specific picker override. value undefined removes it (the project
 * inherits the global setting); null is an explicit "automatic" for
 * modelOverride/effortOverride/minModel, which beats a global override.
 */
function setProjectPicker(root, key, value) {
  if (!PICKER_KEYS.includes(key)) throw new Error('not a project picker setting: ' + key);
  if (value !== undefined) validatePicker(key, value);
  return updateConfig((c) => {
    const k = P.pathKey(root);
    c.picker.projects = c.picker.projects || {};
    const o = { ...(c.picker.projects[k] || {}) };
    if (value === undefined) delete o[key];
    else o[key] = value;
    if (Object.keys(o).length) c.picker.projects[k] = o;
    else delete c.picker.projects[k];
  });
}
/** "Reset to automatic": drop manual overrides globally, or for one project. */
function resetPickerOverrides(root) {
  return updateConfig((c) => {
    if (root) {
      const k = P.pathKey(root);
      // Explicit "automatic" for this project, even if a global override exists.
      c.picker.projects = c.picker.projects || {};
      c.picker.projects[k] = { ...(c.picker.projects[k] || {}), modelOverride: null, effortOverride: null };
    } else {
      c.picker.modelOverride = null;
      c.picker.effortOverride = null;
    }
  });
}

module.exports = {
  PICKER_KEYS,
  setProjectPicker,
  resetPickerOverrides,
  DEFAULTS,
  defaults,
  deepMerge,
  loadConfig,
  projectStatus,
  applyProjectEnabled,
  updateConfig,
  setGlobalEnabled,
  setProjectEnabled,
  removeListEntry,
  setValue,
};
