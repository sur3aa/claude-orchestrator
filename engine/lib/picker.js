'use strict';
// Automatic model & effort picker. Deterministic and local: no model calls.
//
// What Claude Code 2.1.339 supports (verified live, see docs/design.md):
//  - Subagents: a PreToolUse hook may return hookSpecificOutput.updatedInput for
//    the Agent tool with `model` (alias: haiku | sonnet | opus | fable) and
//    `effort` (low | medium | high | xhigh | max). The agent's .meta.json and its
//    log then show the model and effort it really ran with. => APPLIED + VERIFIED.
//  - Main agent: no hook can change the model or effort of a running session.
//    New sessions read `model` and `modelSettings.<id>.effortLevel` from
//    ~/.claude/settings.json. => RECOMMENDED (optionally applied to new sessions
//    from the sidebar, which writes those two supported keys with a backup).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { readJson, writeJsonAtomic } = require('./store');
const P = require('./paths');
const { iso, now } = require('./util');

const TIERS = ['simple', 'medium', 'complex', 'critical'];
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const SETTINGS_EFFORTS = ['low', 'medium', 'high', 'xhigh']; // settings.json enum

// Aliases accepted by the Agent tool's `model` input, weakest to strongest.
// `id` is the model the alias resolved to when observed; it is replaced by what
// Claude Code actually reports once an agent has run on it (models.json).
const CATALOG = [
  { alias: 'haiku', id: 'claude-haiku-5-5', rank: 1, label: 'Haiku 5.5', price: '$0.10 / $0.50' },
  { alias: 'sonnet', id: 'claude-sonnet-5-5', rank: 2, label: 'Sonnet 5.5', price: '$2 / $10' },
  { alias: 'opus', id: 'claude-opus-5-5', rank: 3, label: 'Opus 5.5', price: '$4 / $20' },
  { alias: 'fable', id: 'claude-fable-5-2', rank: 4, label: 'Fable 5.2', price: '$8 / $40' },
];
// Effort levels each model accepts (documented). Unknown models: none assumed.
const MODEL_EFFORTS = {
  'claude-haiku-5-5': EFFORTS,
  'claude-sonnet-5-6': EFFORTS,
  'claude-sonnet-5-5': EFFORTS,
  'claude-opus-5-6': EFFORTS,
  'claude-opus-5-5': EFFORTS,
  'claude-fable-5-2': EFFORTS,
  'claude-fable-5-1': EFFORTS,
  'claude-fable-5': EFFORTS,
  'claude-opus-5': EFFORTS,
  'claude-sonnet-5': EFFORTS,
  'claude-opus-4-8': EFFORTS,
  'claude-opus-4-7': EFFORTS,
  'claude-opus-4-6': ['low', 'medium', 'high', 'max'],
  'claude-sonnet-4-6': ['low', 'medium', 'high', 'max'],
  'claude-haiku-4-5': [],
};

// tier -> [alias, effort] for each preference.
const POLICY = {
  efficiency: [['haiku', 'low'], ['sonnet', 'low'], ['sonnet', 'high'], ['opus', 'high']],
  balanced: [['haiku', 'low'], ['sonnet', 'medium'], ['opus', 'high'], ['fable', 'high']],
  quality: [['sonnet', 'low'], ['opus', 'medium'], ['opus', 'xhigh'], ['fable', 'xhigh']],
};

// ---------------- classification ----------------
const RULES = [
  { tier: 3, tag: 'security', re: /\b(security|vulnerab\w*|exploit\w*|cve-\d|pen-?test\w*|credential\w*|secrets?|encrypt\w*|xss|csrf|sql injection|privilege escalation|auth(entication|orization)? (bypass|flaw|bug))\b/i },
  { tier: 3, tag: 'production incident', re: /\b(outage|incident|data loss|data corruption|hotfix|rollback|production (is )?(down|broken|failing))\b/i },
  { tier: 3, tag: 'high-risk migration', re: /\b(migrat\w+ (the )?(production|prod|database|schema|data|users?))\b|\b(production|database|schema) migrat\w+/i },
  { tier: 3, tag: 'high-stakes domain', re: /\b(payments?|billing|financial|gdpr|hipaa|compliance)\b/i },
  { tier: 2, tag: 'architecture', re: /\b(architect\w*|system design|redesign|design (the|a|an) (system|architecture|schema))\b/i },
  { tier: 2, tag: 'refactor', re: /\brefactor\w*\b/i },
  { tier: 2, tag: 'hard debugging', re: /\b(race condition|deadlock|concurren\w+|memory leak|intermittent\w*|flaky|root cause|heisenbug)\b/i },
  { tier: 2, tag: 'performance', re: /\b(performance|optimi[sz]\w+|bottleneck|latency|profil\w+)\b/i },
  { tier: 2, tag: 'audit', re: /\baudit\w*\b/i },
  { tier: 2, tag: 'technical decision', re: /\b(trade-?offs?|decide between|evaluate (the )?(options|approaches)|strategy)\b/i },
  { tier: 1, tag: 'implementation', re: /\b(implement\w*|build|create|add (a |an |the )?\w+|feature|integrat\w+|write (a |the )?(test|function|module|component|script))\b/i },
  { tier: 1, tag: 'debugging', re: /\b(debug\w*|fix\w*|bug|errors?|failing|broken|crash\w*)\b/i },
  { tier: 1, tag: 'analysis', re: /\b(review\w*|research\w*|investigat\w+|analy[sz]\w+|compare|tests?|testing)\b/i },
  { tier: 1, tag: 'multi-file', re: /\b(multiple files|several files|multi-file|across (the )?(codebase|repo|files|modules|project))\b/i },
  { tier: 0, tag: 'lookup', re: /\b(find|search|locate|list|grep|look ?up|where is|which files?|read|summari[sz]e|explain|what (is|does|are)|show me|check whether|count)\b/i },
  { tier: 0, tag: 'small edit', re: /\b(rename|typo|reformat|format(ting)?|spelling|reword|translate|one-line|single line|small (change|edit|fix))\b/i },
];
const CHANGE_VERBS = /\b(fix|change|modify|update|implement|write|migrat\w*|refactor|patch|harden|remove|delete|deploy|rotate)\b/i;
const LOOKUP_VERBS = /^\s*(\[[^\]]*\]\s*)*(find|search|locate|list|grep|look ?up|where|which|read|summari[sz]e|explain|what|show|check|count)\b/i;

const TYPE_HINTS = {
  explore: { max: 1, tag: 'read-only search agent' },
  'claude-code-guide': { max: 0, tag: 'documentation lookup agent' },
  'web-fetch': { max: 0, tag: 'web fetch agent' },
  'statusline-setup': { max: 0, tag: 'small settings agent' },
  plan: { min: 2, tag: 'planning agent' },
};

function hash(text) {
  return crypto.createHash('sha1').update(String(text || '').replace(/\s+/g, ' ').trim()).digest('hex').slice(0, 16);
}

/**
 * Classify a task description. Deterministic: same text -> same result.
 * Returns { tier, tierName, signals[], hash }.
 */
function classify(text, opts = {}) {
  const t = String(text || '').replace(/\[orch-[a-z]+:[^\]]*\]|\[orch-force\]/gi, ' ');
  const signals = [];
  let tier = -1;
  for (const r of RULES) {
    if (r.re.test(t)) {
      signals.push(r.tag);
      if (r.tier > tier) tier = r.tier;
    }
  }
  if (tier < 0) {
    tier = 1;
    signals.push('unclassified (default: medium)');
  }
  // "Fix the typo" is a small edit, even though "fix" is also a debugging word.
  if (tier === 1 && signals.includes('small edit')) {
    const others = signals.filter((s) => s !== 'small edit' && s !== 'lookup');
    if (others.every((s) => s === 'debugging')) {
      tier = 0;
      signals.push('small edit outweighs the generic "fix"');
    }
  }
  // "Find where auth is configured" is a lookup about a security topic, not a security change.
  if (tier === 3 && LOOKUP_VERBS.test(t) && !CHANGE_VERBS.test(t)) {
    tier = 1;
    signals.push('read-only question about a sensitive topic (capped at medium)');
  }
  const len = t.length;
  if (len > 12000 && tier < 2) {
    tier = 2;
    signals.push('very long specification');
  } else if (len > 3000 && tier < 1) {
    tier = 1;
    signals.push('long specification');
  }
  const paths = (t.match(/[\w.-]+\/[\w./-]+\.\w{1,5}|\b[\w-]+\.(js|ts|tsx|py|cs|lua|go|rs|java|sql|json|md)\b/g) || []).length;
  if (paths >= 6 && tier < 1) {
    tier = 1;
    signals.push(`${paths} files mentioned`);
  }
  const type = String(opts.subagentType || '').toLowerCase();
  const hint = TYPE_HINTS[type];
  if (hint) {
    // Read-only helper agents cannot change anything, so they never need more than their cap.
    if (hint.max != null && tier > hint.max) tier = hint.max;
    if (hint.min != null && tier < hint.min) tier = hint.min;
    signals.push(hint.tag);
  }
  return { tier, tierName: TIERS[tier], signals, hash: hash(t + '|' + type) };
}

// ---------------- availability ----------------
function modelsPath() {
  return path.join(P.globalDir(), 'models.json');
}
function readModels() {
  const d = readJson(modelsPath()).data;
  return d && typeof d === 'object' ? { observed: {}, aliases: {}, unavailable: {}, ...d } : { observed: {}, aliases: {}, unavailable: {} };
}
function writeModels(m) {
  try {
    writeJsonAtomic(modelsPath(), m, { backup: false });
  } catch (e) {
    /* informational only */
  }
}
/** Record a model id seen in a real API response (main or agent log). */
function noteObserved(modelId, alias) {
  if (!modelId || modelId === '<synthetic>') return;
  const id = String(modelId).replace(/\[.*\]$/, '');
  const m = readModels();
  const o = m.observed[id];
  const changedAlias = alias && (!m.aliases[alias] || m.aliases[alias].id !== id);
  if (o && !changedAlias && now() - Date.parse(o.lastSeen || 0) < 6 * 3600e3) return; // throttle writes
  m.observed[id] = { firstSeen: (o && o.firstSeen) || iso(), lastSeen: iso() };
  if (alias) {
    m.aliases[alias] = { id, verifiedAt: iso() };
    delete m.unavailable[alias];
  }
  writeModels(m);
}
function markUnavailable(alias, reason) {
  if (!alias) return;
  const m = readModels();
  m.unavailable[alias] = { at: iso(), reason: String(reason || '').slice(0, 300) };
  writeModels(m);
}
function claudeSettings() {
  return readJson(P.claudeSettingsPath()).data || {};
}
function allowedBySettings(entry, settings) {
  const allow = settings.availableModels;
  if (!Array.isArray(allow)) return true;
  return allow.some((a) => {
    const s = String(a).toLowerCase();
    return s === entry.alias || entry.id.startsWith(s) || entry.id.includes('-' + s.replace(/^claude-/, '')) || s.startsWith(entry.id);
  });
}
const UNAVAILABLE_TTL_H = 24;
/** Catalog with live availability: verified | unverified | unavailable. */
function availability(models = readModels(), settings = claudeSettings()) {
  return CATALOG.map((c) => {
    const known = models.aliases[c.alias];
    const id = (known && known.id) || c.id;
    const un = models.unavailable[c.alias];
    const unFresh = un && now() - Date.parse(un.at) < UNAVAILABLE_TTL_H * 3600e3;
    let status = models.observed[id] ? 'verified' : 'unverified';
    let note = models.observed[id] ? `used successfully ${models.observed[id].lastSeen.slice(0, 10)}` : 'offered by Claude Code; not yet seen working on this account';
    if (!allowedBySettings({ ...c, id }, settings)) {
      status = 'unavailable';
      note = 'not in availableModels (settings)';
    } else if (unFresh) {
      status = 'unavailable';
      note = 'failed recently: ' + un.reason;
    }
    return { ...c, id, status, note, efforts: MODEL_EFFORTS[id] || [] };
  });
}

// ---------------- policy ----------------
function rankOf(alias) {
  const c = CATALOG.find((x) => x.alias === alias);
  return c ? c.rank : null;
}
function aliasForModelId(id) {
  if (!id) return null;
  const s = String(id).toLowerCase();
  const c = CATALOG.find((x) => s.includes(x.alias));
  return c ? c.alias : null;
}
function clampEffort(effort, modelId, allowed = EFFORTS) {
  const sup = (MODEL_EFFORTS[modelId] || []).filter((e) => allowed.includes(e));
  if (!effort) return { effort: null, note: null };
  if (!sup.length) return { effort: null, note: `${modelId} takes no effort setting` };
  if (sup.includes(effort)) return { effort, note: null };
  const want = EFFORTS.indexOf(effort);
  let best = sup[0];
  for (const e of sup) if (EFFORTS.indexOf(e) <= want) best = e;
  return { effort: best, note: `${effort} not supported by ${modelId}; using ${best}` };
}

/** Effective picker settings for a project (global + project overrides). */
function pickerConfig(cfg, root) {
  const base = { ...(cfg.picker || {}) };
  const projects = base.projects || {};
  delete base.projects;
  const k = root ? P.pathKey(root) : null;
  const over = (k && projects[k]) || {};
  const eff = { ...base, ...over };
  eff.projectOverrides = Object.keys(over);
  if (!POLICY[eff.preference]) eff.preference = 'balanced';
  return eff;
}

/**
 * Pick a model and effort.
 * input: { tier, escalate=0, avail (from availability()), pc (pickerConfig) }
 * Returns { alias, id, effort, reasons[], escalated, fallback }.
 */
function choose({ tier, escalate = 0, avail, pc }) {
  const reasons = [];
  const [baseAlias, baseEffort] = POLICY[pc.preference][tier];
  reasons.push(`${TIERS[tier]} task, ${pc.preference} preference → ${baseAlias}/${baseEffort}`);
  let rank = rankOf(baseAlias);
  let effort = baseEffort;
  if (escalate > 0) {
    const before = rank;
    rank = Math.min(4, rank + escalate);
    if (rank === before && effort !== 'xhigh') effort = EFFORTS[Math.min(3, EFFORTS.indexOf(effort) + 1)];
    reasons.push(`escalated ${escalate} step(s): earlier attempt made no progress`);
  }
  const minR = rankOf(pc.minModel);
  if (minR && rank < minR) {
    rank = minR;
    reasons.push(`raised to minimum model ${pc.minModel}`);
  }
  let pick = avail.find((c) => c.rank === rank);
  let fallback = false;
  if (!pick || pick.status === 'unavailable') {
    const up = avail.filter((c) => c.rank > rank && c.status !== 'unavailable').sort((a, b) => a.rank - b.rank)[0];
    const down = avail.filter((c) => c.rank < rank && c.status !== 'unavailable' && (!minR || c.rank >= minR)).sort((a, b) => b.rank - a.rank)[0];
    const alt = up || down;
    if (alt) reasons.push(`${pick ? pick.alias : 'model'} unavailable (${pick ? pick.note : 'not offered'}); fell back to ${alt.alias}`);
    pick = alt || pick;
    fallback = true;
  }
  if (!pick) return { alias: null, id: null, effort: null, reasons: reasons.concat('no model available'), escalated: escalate > 0, fallback };
  const ce = clampEffort(effort, pick.id);
  if (ce.note) reasons.push(ce.note);
  return { alias: pick.alias, id: pick.id, effort: ce.effort, reasons, escalated: escalate > 0, fallback };
}

/**
 * Decide model/effort for an Agent tool call.
 * Returns { apply: bool, updated: {model?, effort?} , record } where record is
 * stored on the task/agent for the dashboard.
 */
function decideForAgent({ cfg, root, ti, task, st, isReplacement }) {
  const pc = pickerConfig(cfg, root);
  const type = String(ti.subagent_type || 'general-purpose');
  const record = { at: iso(), taskId: task && task.id, subagentType: type, status: 'none', model: null, effort: null, tier: null, signals: [], reasons: [], source: 'auto' };
  if (!pc.applyToSubagents || (!pc.autoModel && !pc.autoEffort && !pc.modelOverride && !pc.effortOverride)) {
    record.status = 'off';
    record.reasons.push('automatic selection is off');
    return { apply: false, updated: {}, record };
  }
  if (type === 'fork') {
    record.status = 'not-applicable';
    record.reasons.push('fork agents always inherit the parent model (Claude Code ignores a model for them)');
    return { apply: false, updated: {}, record };
  }
  // Classify once per task; replacements reuse the original classification.
  let cls = task && task.pick && task.pick.tier != null ? { tier: task.pick.tier, tierName: TIERS[task.pick.tier], signals: task.pick.signals || [], hash: task.pick.hash } : null;
  if (!cls) cls = classify([ti.description, ti.prompt].filter(Boolean).join('\n'), { subagentType: type });
  record.tier = cls.tier;
  record.tierName = cls.tierName;
  record.signals = cls.signals;
  record.hash = cls.hash;
  let escalate = 0;
  if (isReplacement && pc.escalateOnStuck && task && st) {
    const prev = (task.agentIds || []).map((id) => st.agents[id]).filter(Boolean);
    const stuck = prev.filter((a) => a.autoHandoff || (a.status === 'interrupted' && !(a.files && a.files.length) && (a.toolCalls || 0) < 3)).length;
    escalate = Math.min(2, stuck);
    if (escalate) record.reasons.push(`${stuck} earlier agent(s) on ${task.id} ended without a usable handoff`);
  }
  const avail = availability();
  const ch = choose({ tier: cls.tier, escalate, avail, pc });
  record.reasons.push(...ch.reasons);
  record.escalated = ch.escalated;
  record.fallback = ch.fallback;
  const updated = {};
  // Model: user override > explicit choice in the call > automatic.
  if (pc.modelOverride && rankOf(pc.modelOverride)) {
    updated.model = pc.modelOverride;
    record.source = 'manual override';
    record.reasons.unshift(`manual model override: ${pc.modelOverride}`);
  } else if (ti.model && pc.respectExplicit) {
    record.source = 'explicit in Agent call';
    record.reasons.unshift(`the Agent call already names model ${ti.model}; kept`);
  } else if (pc.autoModel && ch.alias) updated.model = ch.alias;
  const finalAlias = updated.model || ti.model || null;
  const finalEntry = avail.find((c) => c.alias === finalAlias);
  const finalId = finalEntry ? finalEntry.id : null;
  // Effort: user override > explicit > automatic (clamped to the model's levels).
  let effort = null;
  if (pc.effortOverride && EFFORTS.includes(pc.effortOverride)) {
    effort = pc.effortOverride;
    record.reasons.unshift(`manual effort override: ${pc.effortOverride}`);
  } else if (ti.effort && pc.respectExplicit) {
    record.reasons.push(`the Agent call already sets effort ${ti.effort}; kept`);
  } else if (pc.autoEffort) effort = ch.effort;
  if (effort && finalId) {
    const ce = clampEffort(effort, finalId);
    if (ce.note && ce.effort !== effort) record.reasons.push(ce.note);
    effort = ce.effort;
  }
  if (effort) updated.effort = effort;
  record.model = finalAlias;
  record.modelId = finalId;
  record.effort = updated.effort || ti.effort || null;
  record.status = Object.keys(updated).length ? 'requested' : finalAlias ? 'explicit' : 'inherited';
  return { apply: Object.keys(updated).length > 0, updated, record };
}

/** Recommendation for the main agent (cannot be applied to a running session). */
function recommendForMain({ cfg, root, prompt, current }) {
  const pc = pickerConfig(cfg, root);
  const cls = classify(prompt);
  const avail = availability();
  const ch = choose({ tier: cls.tier, avail, pc });
  let alias = ch.alias;
  let effort = ch.effort;
  const reasons = ch.reasons.slice();
  if (pc.modelOverride && rankOf(pc.modelOverride)) {
    alias = pc.modelOverride;
    reasons.unshift(`manual model override: ${alias}`);
  }
  if (pc.effortOverride) {
    effort = pc.effortOverride;
    reasons.unshift(`manual effort override: ${effort}`);
  }
  const entry = avail.find((c) => c.alias === alias);
  const id = entry ? entry.id : null;
  if (effort && id) effort = clampEffort(effort, id, SETTINGS_EFFORTS).effort || effort;
  const curAlias = aliasForModelId(current && current.model);
  const gap = curAlias && alias ? rankOf(curAlias) - rankOf(alias) : null;
  let status = 'recommended';
  if (curAlias === alias && (!effort || !current.effort || current.effort === effort)) status = 'matches';
  return {
    at: iso(),
    hash: cls.hash,
    tier: cls.tier,
    tierName: cls.tierName,
    signals: cls.signals,
    model: alias,
    modelId: id,
    effort,
    reasons,
    current: current || null,
    gap, // >0: current model is stronger than needed; <0: weaker
    status,
    auto: !!(pc.autoModel || pc.autoEffort),
  };
}

module.exports = {
  TIERS,
  EFFORTS,
  SETTINGS_EFFORTS,
  CATALOG,
  MODEL_EFFORTS,
  POLICY,
  classify,
  choose,
  clampEffort,
  pickerConfig,
  decideForAgent,
  recommendForMain,
  availability,
  readModels,
  noteObserved,
  markUnavailable,
  aliasForModelId,
  rankOf,
  modelsPath,
};
