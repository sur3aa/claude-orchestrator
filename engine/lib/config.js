'use strict';
// Global configuration (~/.claude/orchestrator/config.json): master switch,
// per-project exclusions and all thresholds. One file, edited from VS Code.
const path = require('path');
const { readJson, writeJsonAtomic, withLock } = require('./store');
const P = require('./paths');

const DEFAULTS = Object.freeze({
  enabled: true,
  defaultProjectEnabled: true,
  excludedProjects: [],
  includedProjects: [],
  subagents: {
    runtimeLimitMinutes: 20,
    contextWarningPercent: 25,
    contextHandoffPercent: 30,
    autoReplace: true,
    readOnlyCallsAfterCheckpoint: 6,
    maxAttemptsPerTask: 4,
  },
  mainAgent: {
    warningPercent: 50,
    prepareHandoffPercent: 65,
    criticalHandoffPercent: 75,
  },
  // Context window per model id, used to turn real token counts into a
  // percentage when Claude Code has not reported the window itself.
  contextWindows: {
    default: 200000,
    'claude-opus-5-5': 1000000,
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
  const allowed = ['subagents', 'mainAgent', 'recovery', 'analytics', 'dashboard', 'contextWindows', 'defaultProjectEnabled'];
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

module.exports = {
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
