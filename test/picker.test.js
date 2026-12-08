'use strict';
// Automatic model & effort picker: classification, policy, overrides, fallback,
// and the end-to-end flow through real hook processes.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-picker-'));
process.env.ORCH_HOME = path.join(tmp, 'home');
fs.mkdirSync(path.join(process.env.ORCH_HOME, '.claude'), { recursive: true });
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const PK = require('../engine/lib/picker');
const C = require('../engine/lib/config');
const { Sandbox, MockSession, ctxText, isDeny, updatedInput } = require('./helpers');

const cfg0 = () => C.defaults();
const avail = (over = {}) => PK.CATALOG.map((c) => ({ ...c, status: over[c.alias] || 'verified', efforts: PK.MODEL_EFFORTS[c.id] }));

test('picker: classification of simple, medium, complex and critical tasks', () => {
  const cases = [
    ['Find where the login button component is defined', 'simple'],
    ['Explain what this regex does', 'simple'],
    ['Fix the typo in the README heading', 'simple'],
    ['Implement a CSV export feature for the reports page', 'medium'],
    ['Debug why the unit tests are failing after the update', 'medium'],
    ['Review the changes in the checkout form', 'medium'],
    ['Refactor the data layer across the codebase into repositories', 'complex'],
    ['Find the root cause of the intermittent deadlock in the job queue', 'complex'],
    ['Design the architecture for the multiplayer matchmaking service', 'complex'],
    ['Fix the SQL injection vulnerability in the search endpoint', 'critical'],
    ['Production is down after the deploy: roll back and hotfix the outage', 'critical'],
    ['Write the production database migration for the users table', 'critical'],
  ];
  for (const [text, want] of cases) assert.equal(PK.classify(text).tierName, want, text);
  // A read-only question about a sensitive topic is not a security change.
  const q = PK.classify('Where is the authentication secret loaded? Just list the files.');
  assert.equal(q.tierName, 'medium');
  assert.ok(q.signals.some((s) => /read-only question/.test(s)));
  // Unknown wording defaults to medium, never to the most expensive option.
  assert.equal(PK.classify('do the thing').tierName, 'medium');
  // Deterministic: same text, same hash and result.
  assert.deepEqual(PK.classify('Refactor X'), PK.classify('Refactor   X'));
  // Agent-type hints: read-only Explore agents are capped; Plan agents are at least complex.
  assert.equal(PK.classify('Refactor the whole engine', { subagentType: 'Explore' }).tierName, 'medium');
  assert.equal(PK.classify('List the files', { subagentType: 'Plan' }).tierName, 'complex');
});

test('picker: policy per preference, minimum model, escalation and effort support', () => {
  const pc = (o = {}) => ({ ...PK.pickerConfig(cfg0(), null), ...o });
  const pick = (tier, o, esc = 0, a = avail()) => {
    const r = PK.choose({ tier, escalate: esc, avail: a, pc: pc(o) });
    return `${r.alias}/${r.effort}`;
  };
  assert.deepEqual([0, 1, 2, 3].map((t) => pick(t)), ['haiku/low', 'sonnet/medium', 'opus/high', 'fable/high']);
  assert.deepEqual([0, 1, 2, 3].map((t) => pick(t, { preference: 'efficiency' })), ['haiku/low', 'sonnet/low', 'sonnet/high', 'opus/high']);
  assert.deepEqual([0, 1, 2, 3].map((t) => pick(t, { preference: 'quality' })), ['sonnet/low', 'opus/medium', 'opus/xhigh', 'fable/xhigh']);
  // Never max effort automatically.
  for (const p of ['efficiency', 'balanced', 'quality']) for (const t of [0, 1, 2, 3]) assert.notEqual(pick(t, { preference: p }).split('/')[1], 'max');
  assert.equal(pick(0, { minModel: 'sonnet' }), 'sonnet/low');
  assert.equal(pick(0, {}, 1), 'sonnet/low');
  assert.equal(pick(3, {}, 2), 'fable/xhigh', 'already strongest: escalation raises effort instead');
  // Unavailable model: next stronger available, else next weaker.
  assert.equal(pick(1, {}, 0, avail({ sonnet: 'unavailable' })), 'opus/medium');
  assert.equal(pick(3, {}, 0, avail({ fable: 'unavailable' })), 'opus/high');
  // Unsupported effort combinations are clamped, never sent as-is.
  assert.deepEqual(PK.clampEffort('xhigh', 'claude-opus-4-6'), { effort: 'high', note: 'xhigh not supported by claude-opus-4-6; using high' });
  assert.equal(PK.clampEffort('low', 'claude-haiku-4-5').effort, null);
  assert.equal(PK.clampEffort('high', 'claude-unknown-model').effort, null, 'unknown model: no effort assumed');
  assert.equal(PK.clampEffort('max', 'claude-opus-5-5', PK.SETTINGS_EFFORTS).effort, 'xhigh', 'settings.json has no max');
});

test('picker: manual overrides, explicit choices, fork agents and the off switch', () => {
  const st = { agents: {} };
  const task = { id: 'T-0001', agentIds: [] };
  const ti = { prompt: 'Find the config file', description: 'find config', subagent_type: 'general-purpose' };
  const cfg = cfg0();
  let d = PK.decideForAgent({ cfg, root: 'C:\\P', ti, task, st });
  assert.deepEqual(d.updated, { model: 'haiku', effort: 'low' });
  // Manual overrides win until reset.
  cfg.picker.modelOverride = 'opus';
  cfg.picker.effortOverride = 'high';
  d = PK.decideForAgent({ cfg, root: 'C:\\P', ti, task, st });
  assert.deepEqual(d.updated, { model: 'opus', effort: 'high' });
  assert.equal(d.record.source, 'manual override');
  cfg.picker.modelOverride = null;
  cfg.picker.effortOverride = null;
  // A model the Agent call already names is kept.
  d = PK.decideForAgent({ cfg, root: 'C:\\P', ti: { ...ti, model: 'sonnet' }, task, st });
  assert.equal(d.updated.model, undefined);
  assert.equal(d.record.model, 'sonnet');
  // Fork agents ignore a model: nothing is changed.
  d = PK.decideForAgent({ cfg, root: 'C:\\P', ti: { ...ti, subagent_type: 'fork' }, task, st });
  assert.equal(d.apply, false);
  assert.equal(d.record.status, 'not-applicable');
  // Both switches off: nothing applied.
  cfg.picker.autoModel = false;
  cfg.picker.autoEffort = false;
  d = PK.decideForAgent({ cfg, root: 'C:\\P', ti, task, st });
  assert.equal(d.apply, false);
  assert.equal(d.record.status, 'off');
  // Effort only.
  cfg.picker.autoEffort = true;
  d = PK.decideForAgent({ cfg, root: 'C:\\P', ti, task, st });
  assert.deepEqual(d.updated, { effort: 'low' });
});

test('picker: project-specific overrides and config validation', () => {
  C.setValue('picker.preference', 'efficiency');
  assert.throws(() => C.setValue('picker.preference', 'cheapest'));
  assert.throws(() => C.setValue('picker.modelOverride', 'gpt-9'));
  assert.throws(() => C.setValue('picker.autoModel', 'yes'));
  C.setProjectPicker('C:\\Roblox-Games', 'modelOverride', 'sonnet');
  C.setProjectPicker('C:\\Roblox-Games', 'preference', 'quality');
  let cfg = C.loadConfig().cfg;
  let pc = PK.pickerConfig(cfg, 'c:/roblox-games/');
  assert.equal(pc.modelOverride, 'sonnet');
  assert.equal(pc.preference, 'quality');
  assert.deepEqual(pc.projectOverrides.sort(), ['modelOverride', 'preference']);
  assert.equal(PK.pickerConfig(cfg, 'C:\\SHOP').preference, 'efficiency', 'other projects keep the global setting');
  assert.equal(PK.pickerConfig(cfg, 'C:\\SHOP').modelOverride, null);
  C.resetPickerOverrides('C:\\Roblox-Games');
  cfg = C.loadConfig().cfg;
  pc = PK.pickerConfig(cfg, 'C:\\Roblox-Games');
  assert.equal(pc.modelOverride, null, 'reset to automatic');
  assert.equal(pc.preference, 'quality', 'reset keeps non-override preferences');
  // undefined = inherit the global value again; the empty project entry is removed.
  for (const k of ['preference', 'modelOverride', 'effortOverride']) C.setProjectPicker('C:\\Roblox-Games', k, undefined);
  assert.deepEqual(C.loadConfig().cfg.picker.projects, {});
  C.setValue('picker.preference', 'balanced');
});

test('picker: main-agent recommendation is a recommendation, with the size of the gap', () => {
  const cfg = cfg0();
  const r1 = PK.recommendForMain({ cfg, root: null, prompt: 'Fix the typo in the footer', current: { model: 'claude-fable-5-2', effort: 'high' } });
  assert.equal(r1.model, 'haiku');
  assert.equal(r1.status, 'recommended');
  assert.equal(r1.gap, 3, 'current model is 3 steps stronger than needed');
  const r2 = PK.recommendForMain({ cfg, root: null, prompt: 'Implement the export feature', current: { model: 'claude-sonnet-5-5', effort: 'medium' } });
  assert.equal(r2.status, 'matches');
  const r3 = PK.recommendForMain({ cfg, root: null, prompt: 'Patch the auth bypass vulnerability', current: { model: 'claude-haiku-5-5', effort: 'low' } });
  assert.equal(r3.tierName, 'critical');
  assert.ok(r3.gap < 0);
});

test('picker: model availability from settings, observations and failures', () => {
  const sp = path.join(process.env.ORCH_HOME, '.claude', 'settings.json');
  fs.writeFileSync(sp, JSON.stringify({ availableModels: ['sonnet', 'opus'] }));
  let a = PK.availability();
  assert.equal(a.find((x) => x.alias === 'haiku').status, 'unavailable');
  assert.equal(a.find((x) => x.alias === 'sonnet').status, 'unverified');
  fs.unlinkSync(sp);
  PK.noteObserved('claude-sonnet-5-5', 'sonnet');
  a = PK.availability();
  assert.equal(a.find((x) => x.alias === 'sonnet').status, 'verified');
  PK.markUnavailable('opus', 'model not available for your account');
  a = PK.availability();
  assert.equal(a.find((x) => x.alias === 'opus').status, 'unavailable');
  PK.noteObserved('claude-opus-5-5', 'opus'); // it worked again later
  assert.equal(PK.availability().find((x) => x.alias === 'opus').status, 'verified');
});

test('picker: the engine makes no network or model calls', () => {
  const dir = path.join(__dirname, '..', 'engine');
  const files = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (p.endsWith('.js')) files.push(p);
    }
  };
  walk(dir);
  for (const f of files) {
    const src = fs.readFileSync(f, 'utf8');
    assert.doesNotMatch(src, /require\(['"](https?|net|tls|dgram|undici|anthropic|@anthropic-ai\/sdk)['"]\)|\bfetch\(|api\.anthropic\.com|child_process/i, f);
  }
});

// ---------- end to end through real hook processes ----------
function setup(name) {
  const sb = new Sandbox(name);
  test.after(() => sb.cleanup());
  return sb;
}

test('flow: subagents get a model and effort for their task; launch and log verify it', () => {
  const sb = setup('pick-flow');
  const proj = sb.project('Game');
  const s = new MockSession(sb, proj, 'sessP');
  s.start();
  s.mainTokens(40000, 'claude-fable-5-2');
  s.prompt('go');
  const simple = s.spawn('Find where the player spawn points are defined', { description: 'Find spawn points', type: 'Explore' });
  assert.ok(!isDeny(simple.pre));
  assert.equal(updatedInput(simple.pre).model, 'haiku');
  assert.equal(updatedInput(simple.pre).effort, 'low');
  assert.equal(updatedInput(simple.pre).prompt, 'Find where the player spawn points are defined', 'other input fields are preserved');
  const hard = s.spawn('Find the root cause of the intermittent race condition in the save system', { description: 'Debug save race' });
  assert.deepEqual([updatedInput(hard.pre).model, updatedInput(hard.pre).effort], ['opus', 'high']);
  const crit = s.spawn('Fix the remote code execution vulnerability in the admin command handler', { description: 'Security fix' });
  assert.deepEqual([updatedInput(crit.pre).model, updatedInput(crit.pre).effort], ['fable', 'high']);
  // Claude Code launches the first agent as asked (.meta.json), then its log shows the real model.
  const P1 = s.agentPath('a1').replace(/\.jsonl$/, '.meta.json');
  fs.writeFileSync(P1, JSON.stringify({ agentType: 'Explore', description: 'Find spawn points', toolUseId: simple.toolUseId, model: 'haiku', effort: 'low' }));
  s.run('SubagentStart', { agent_id: 'a1', agent_type: 'Explore' });
  let st = sb.state(proj);
  assert.equal(st.agents.a1.pick.status, 'applied');
  assert.deepEqual(st.agents.a1.launch, { model: 'haiku', effort: 'low' });
  s.agentTokens('a1', 30000, 'claude-haiku-5-5');
  s.agentTool('a1', 'Grep', { pattern: 'spawn' });
  s.agentTokens('a1', 31000, 'claude-haiku-5-5');
  s.agentTool('a1', 'Read', { file_path: 'x' });
  st = sb.state(proj);
  assert.equal(st.agents.a1.pick.status, 'verified');
  assert.equal(st.agents.a1.pick.verifiedModel, 'claude-haiku-5-5');
  assert.equal(st.picker.decisions.length, 3);
  assert.deepEqual(st.picker.decisions.map((d) => d.tierName), ['simple', 'complex', 'critical']);
  // A launch Claude Code did not honour is reported, never claimed as applied.
  const P2 = s.agentPath('a2').replace(/\.jsonl$/, '.meta.json');
  fs.writeFileSync(P2, JSON.stringify({ agentType: 'general-purpose', toolUseId: hard.toolUseId, model: 'sonnet', effort: 'high' }));
  s.run('SubagentStart', { agent_id: 'a2', agent_type: 'general-purpose' });
  assert.equal(sb.state(proj).agents.a2.pick.status, 'mismatch');
});

test('flow: manual override, global OFF and project override', () => {
  const sb = setup('pick-ovr');
  const a = sb.project('A');
  const b = sb.project('B');
  sb.config({ picker: { modelOverride: 'sonnet', effortOverride: 'medium', projects: {} } });
  const s = new MockSession(sb, a, 'sA');
  s.start();
  let r = s.spawn('Fix the typo in the title', { description: 'typo' });
  assert.deepEqual([updatedInput(r.pre).model, updatedInput(r.pre).effort], ['sonnet', 'medium'], 'manual override beats the automatic haiku/low');
  // Project B has its own override; A keeps the global one.
  const k = require('../engine/lib/paths').pathKey(b);
  sb.config({ picker: { modelOverride: 'sonnet', effortOverride: 'medium', projects: { [k]: { modelOverride: null, effortOverride: null } } } });
  const t = new MockSession(sb, b, 'sB');
  t.start();
  r = t.spawn('Fix the typo in the title', { description: 'typo' });
  assert.deepEqual([updatedInput(r.pre).model, updatedInput(r.pre).effort], ['haiku', 'low'], 'project reset to automatic');
  // Global OFF: no model change, no state.
  sb.config({ enabled: false, picker: { modelOverride: 'sonnet' } });
  r = s.spawn('Another task', { description: 'x' });
  assert.equal(r.pre.out, null);
});

test('flow: a replacement after an agent that made no progress is escalated; a model failure falls back', () => {
  const sb = setup('pick-esc');
  sb.base = { subagents: { runtimeLimitMinutes: 20 } };
  sb.config({});
  const proj = sb.project('Esc');
  const s = new MockSession(sb, proj, 'sE');
  s.start();
  s.mainTokens(30000);
  const first = s.spawn('Implement the inventory sorting feature', { description: 'Inventory sort' });
  assert.equal(updatedInput(first.pre).model, 'sonnet');
  s.agentStart('e1', first.toolUseId);
  s.agentTokens('e1', 20000);
  s.agentTool('e1', 'Read', { file_path: 'a' });
  sb.advance(21);
  s.agentTool('e1', 'Read', { file_path: 'b' }); // runtime checkpoint
  s.agentStop('e1', 'no handoff here'); // blocked once
  s.agentStop('e1', 'still nothing', true); // automatic handoff
  const st = sb.state(proj);
  const tid = Object.keys(st.tasks)[0];
  assert.equal(st.tasks[tid].status, 'replacement_pending');
  const rep = s.spawn(`[orch-task:${tid}] Continue this task.`);
  assert.ok(!isDeny(rep.pre));
  assert.equal(updatedInput(rep.pre).model, 'opus', 'escalated one step after an agent that ended without a usable handoff');
  assert.ok(sb.state(proj).picker.decisions.pop().reasons.some((x) => /escalated/.test(x)));
  // The launch fails because the model is unavailable: remembered, and the next pick falls back.
  s.run('PostToolUseFailure', { tool_name: 'Agent', tool_use_id: rep.toolUseId, tool_input: {}, error: 'API Error: model claude-opus-5-5 is not available for your account' });
  const models = JSON.parse(fs.readFileSync(path.join(sb.home, '.claude', 'orchestrator', 'models.json'), 'utf8'));
  assert.ok(models.unavailable.opus);
  const rep2 = s.spawn(`[orch-task:${tid}] Continue this task.`);
  assert.equal(updatedInput(rep2.pre).model, 'fable', 'fell back to the next available model');
});

test('flow: the main agent gets a recommendation, shown once, never claimed as applied', () => {
  const sb = setup('pick-main');
  const proj = sb.project('M');
  const s = new MockSession(sb, proj, 'sM');
  s.start();
  s.mainTokens(30000, 'claude-fable-5-2');
  let r = s.prompt('Fix the typo in the footer text');
  assert.match(r.out.systemMessage, /simple task.*Recommended: haiku.*cannot switch a running session/s);
  assert.equal(ctxText(r), '', 'nothing is added to the model context (no token cost)');
  const st = sb.state(proj);
  assert.equal(st.picker.main.status, 'recommended');
  assert.equal(st.picker.main.current.model, 'claude-fable-5-2');
  r = s.prompt('Fix the typo in the footer text');
  assert.equal(r.out, null, 'same prompt: cached decision, no repeat message');
  r = s.prompt('Fix the typo in the header text');
  assert.equal(r.out, null, 'same recommendation already shown in this session');
});

test('flow: PreCompact saves a recovery snapshot that the compacted session is pointed at', () => {
  const sb = setup('pick-compact');
  const proj = sb.project('C');
  const s = new MockSession(sb, proj, 'sC');
  s.start();
  s.mainTokens(300000);
  const sp = s.spawn('Implement the shop UI', { description: 'Shop UI' });
  s.agentStart('c1', sp.toolUseId);
  s.run('PreCompact', { trigger: 'auto' });
  const snap = path.join(proj, '.claude', 'orchestrator', 'handoffs', 'compact-snapshot.md');
  assert.ok(fs.existsSync(snap));
  assert.match(fs.readFileSync(snap, 'utf8'), /Shop UI/);
  assert.equal(sb.state(proj).lastCompaction.tokensBefore, 300000);
  s.mainTokens(35000);
  const after = s.start('compact');
  assert.match(ctxText(after), /compact-snapshot\.md/);
  assert.match(ctxText(after), /Shop UI/);
});

test('apply to new sessions: writes only model + effortLevel, backs up, restores exactly', () => {
  const MS = require('../engine/lib/mainsettings');
  const sp = path.join(process.env.ORCH_HOME, '.claude', 'settings.json');
  const original = { modelSettings: { 'claude-opus-5-5': { effortLevel: 'medium' } }, permissions: { allow: ['Bash(npm test)'] }, hooks: { Stop: [{ hooks: [{ type: 'command', command: 'x' }] }] }, env: { A: '1' } };
  fs.writeFileSync(sp, JSON.stringify(original, null, 2));
  const r = MS.apply({ model: 'sonnet', effort: 'max' });
  assert.ok(fs.existsSync(r.backup));
  let s = JSON.parse(fs.readFileSync(sp, 'utf8'));
  assert.equal(s.model, 'sonnet');
  assert.equal(s.modelSettings['claude-sonnet-5-5'].effortLevel, 'xhigh', 'max is not a settings value: clamped');
  assert.deepEqual(s.permissions, original.permissions);
  assert.deepEqual(s.hooks, original.hooks);
  assert.deepEqual(s.env, original.env);
  assert.equal(MS.status().inEffect, true);
  MS.apply({ model: 'opus', effort: 'high' });
  s = JSON.parse(fs.readFileSync(sp, 'utf8'));
  assert.equal(s.modelSettings['claude-opus-5-5'].effortLevel, 'high');
  MS.restore();
  assert.deepEqual(JSON.parse(fs.readFileSync(sp, 'utf8')), original, 'restore gives back the original settings');
  // A value the user changed after applying is never overwritten by restore.
  MS.apply({ model: 'haiku', effort: 'low' });
  s = JSON.parse(fs.readFileSync(sp, 'utf8'));
  s.model = 'fable';
  fs.writeFileSync(sp, JSON.stringify(s));
  MS.restore();
  assert.equal(JSON.parse(fs.readFileSync(sp, 'utf8')).model, 'fable');
  // Invalid settings: nothing is written.
  fs.writeFileSync(sp, '{ broken');
  assert.throws(() => MS.apply({ model: 'sonnet', effort: 'low' }), /not valid JSON/);
  assert.equal(fs.readFileSync(sp, 'utf8'), '{ broken');
  fs.unlinkSync(sp);
});
