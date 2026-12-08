'use strict';
// Context measurement. Token counts come from the API usage Claude Code logs
// (real). The percentage is "actual" only when Claude Code itself reported the
// window size (status line); otherwise it is "derived" from the configured or
// inferred window.
const { readJson, writeJsonAtomic } = require('./store');
const P = require('./paths');
const { lastUsage } = require('./transcript');
const { now, round1 } = require('./util');

function baseModel(m) {
  return m ? String(m).replace(/\[.*\]$/, '') : m;
}

function windowCache() {
  return readJson(P.modelWindowsPath()).data || {};
}

function rememberWindow(model, size) {
  if (!model || !size) return;
  const key = baseModel(model);
  const c = windowCache();
  if (c[key] === size) return;
  c[key] = size;
  writeJsonAtomic(P.modelWindowsPath(), c, { backup: false });
}

/** Returns { window, source } with source statusline | statusline-cache | config | inferred. */
function windowFor(model, cfg, tokens, reported) {
  const key = baseModel(model);
  if (reported && reported.size && (!reported.model || baseModel(reported.model) === key)) {
    return { window: reported.size, source: 'statusline' };
  }
  const cache = windowCache();
  let w;
  let source;
  if (key && cache[key]) {
    w = cache[key];
    source = 'statusline-cache';
  } else {
    const table = cfg.contextWindows || {};
    w = (key && table[key]) || table.default || 200000;
    source = 'config';
  }
  if (tokens && tokens > w) {
    w = Math.max(1000000, Math.ceil(tokens / 1000000) * 1000000);
    source = 'inferred';
  }
  return { window: w, source };
}

/** Measure a transcript. Returns a context record (never fabricated: null fields when unknown). */
function measure(transcriptPath, cfg, reported) {
  const u = lastUsage(transcriptPath);
  if (!u) return { tokens: null, window: null, percent: null, source: 'unavailable', windowSource: null, model: null, at: now() };
  const w = windowFor(u.model, cfg, u.tokens, reported);
  return {
    tokens: u.tokens,
    window: w.window,
    percent: round1((100 * u.tokens) / w.window),
    source: w.source === 'statusline' ? 'actual' : 'derived',
    windowSource: w.source,
    model: u.model,
    effort: u.effort || null,
    at: now(),
  };
}

const LEVELS = ['unknown', 'ok', 'warning', 'prepare', 'critical'];
function levelRank(l) {
  return Math.max(0, LEVELS.indexOf(l || 'ok'));
}
function mainLevel(pct, m) {
  if (pct == null) return 'unknown';
  if (pct >= m.criticalHandoffPercent) return 'critical';
  if (pct >= m.prepareHandoffPercent) return 'prepare';
  if (pct >= m.warningPercent) return 'warning';
  return 'ok';
}

module.exports = { measure, windowFor, rememberWindow, mainLevel, levelRank, baseModel };
