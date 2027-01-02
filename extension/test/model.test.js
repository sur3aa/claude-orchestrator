'use strict';
// View-model and status-bar tests against state produced by the real engine hooks.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { Sandbox, MockSession, MECHANICS } = require('../../test/helpers');

const sb = new Sandbox('ext-model');
// Fixtures were drawn for these thresholds; the defaults are tested in the engine suite.
sb.base = MECHANICS;
sb.config({});
process.env.ORCH_HOME = sb.home; // the model reads config from the sandbox home
const M = require('../out/model');
test.after(() => sb.cleanup());

const HOOKS_ON = { installed: true, statusLine: true, events: ['PreToolUse'] };
const HOOKS_OFF = { installed: false, statusLine: false, events: [] };

function busyProject(name) {
  const proj = sb.project(name);
  const s = new MockSession(sb, proj, 'sess-' + name);
  s.start();
  s.mainTokens(420000);
  s.prompt();
  const a = s.spawn('Build the reports page', { description: 'reports page' });
  s.agentStart('agentrep001', a.toolUseId);
  s.agentTokens('agentrep001', 40000);
  s.agentTool('agentrep001', 'Write', { file_path: path.join(proj, 'reports.js') });
  s.agentTokens('agentrep001', 64000);
  s.agentTool('agentrep001', 'Bash', {});
  s.agentStop('agentrep001', '## Original task\nreports\n## Completed work\n- table\n## Outstanding work\n- charts\n## Findings and decisions\n- none\n');
  const b = s.spawn('Fix the login bug', { description: 'login bug' });
  s.agentStart('agentlog002', b.toolUseId);
  s.agentTokens('agentlog002', 30000);
  s.agentTool('agentlog002', 'Read', {});
  return { proj, s };
}

test('view model: overview, agents, handoffs and analytics from real state', () => {
  const { proj } = busyProject('Busy');
  const vm = M.buildViewModel(proj, [proj], HOOKS_ON);
  assert.equal(vm.hasState, true);
  assert.equal(vm.project.enabled, true);
  const o = vm.overview;
  assert.equal(o.main.context.percent, 42);
  assert.equal(o.main.context.source, 'derived');
  assert.deepEqual([o.agents.total, o.agents.active, o.agents.waiting], [2, 1, 1]);
  assert.equal(o.tasks.outstanding, 2);
  assert.deepEqual(o.pendingReplacements.length, 1);
  const rep = vm.agents.find((a) => a.id === 'agentrep001');
  assert.equal(rep.group, 'waiting');
  assert.equal(rep.handoffStatus, 'handoff written');
  assert.equal(vm.handoffs.length, 1);
  assert.ok(vm.analytics.main.length >= 1);
  assert.ok(vm.analytics.perAgent.agentrep001.length >= 2);
  assert.ok(vm.analytics.spikes.some((s) => s.who === 'agentrep001'), 'agent jump 20% → 32% is a spike');
  const d = M.agentDetail(proj, 'agentrep001');
  assert.equal(d.outstanding, '- charts');
  assert.deepEqual(d.files, [path.join(proj, 'reports.js')]);
  assert.match(M.readDoc(proj, rep.handoffPath), /charts/);
  assert.equal(M.readDoc(proj, path.join(sb.home, '.claude', 'settings.json')), null, 'documents outside the state folder are refused');
});

test('status bar: actual, derived and unavailable values are distinct; never a fake zero', () => {
  const { proj, s } = busyProject('Bar');
  let sbText = M.statusBar(M.buildViewModel(proj, [proj], HOOKS_ON)).text;
  assert.match(sbText, /MAIN ≈42% opus \| AGENTS 2 \| ACTIVE 1 \|.*REPLACE 1/);
  // A fresh status-line reading makes it "actual".
  sb.statusline(proj, { session_id: 'sess-Bar', model: { id: 'claude-opus-5-5', display_name: 'Opus' }, context_window: { used_percentage: 42, context_window_size: 1000000 }, workspace: { project_dir: proj } });
  s.prompt();
  sbText = M.statusBar(M.buildViewModel(proj, [proj], HOOKS_ON)).text;
  assert.match(sbText, /MAIN 42% opus \|/);
  // A project with a session but no logged usage yet shows a dash.
  const empty = sb.project('NoUsage');
  new MockSession(sb, empty, 'sess-none').start();
  assert.match(M.statusBar(M.buildViewModel(empty, [empty], HOOKS_ON)).text, /MAIN — \|/);
  assert.equal(M.fmtCtx(null), '—');
  assert.equal(M.fmtCtx({ percent: 0, source: 'derived' }), '≈0%');
});

test('status bar and model: global off, excluded project (state not read), hooks missing', () => {
  const { proj } = busyProject('Toggle');
  sb.config({ enabled: false });
  let vm = M.buildViewModel(proj, [proj], HOOKS_ON);
  assert.equal(M.statusBar(vm).text, '$(circle-slash) ORCH OFF');
  sb.config({ excludedProjects: [proj.toLowerCase() + '\\'] });
  vm = M.buildViewModel(proj, [proj], HOOKS_ON);
  assert.equal(vm.project.enabled, false);
  assert.equal(vm.project.reason, 'excluded');
  assert.equal(vm.hasState, false, 'excluded project state is never read');
  assert.equal(vm.overview, undefined);
  assert.match(M.statusBar(vm).text, /project off/);
  sb.config({});
  vm = M.buildViewModel(proj, [proj], HOOKS_OFF);
  assert.match(M.statusBar(vm).text, /HOOKS NOT INSTALLED/);
  assert.equal(vm.hasState, true, 're-enabled project shows its previous state');
});

test('hook detection reads ~/.claude/settings.json without changing it', () => {
  const f = path.join(sb.home, '.claude', 'settings.json');
  fs.writeFileSync(f, JSON.stringify({ model: 'x', hooks: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: 'node C:/dev/claude-orchestrator/engine/hook.js PreToolUse' }] }] }, statusLine: { type: 'command', command: 'node C:\\dev\\claude-orchestrator\\engine\\statusline.js' } }));
  const before = fs.readFileSync(f, 'utf8');
  const h = M.readHookStatus(f);
  assert.deepEqual(h, { installed: true, statusLine: true, events: ['PreToolUse'] });
  assert.equal(fs.readFileSync(f, 'utf8'), before);
  assert.equal(M.readHookStatus(path.join(sb.root, 'missing.json')).installed, false);
  fs.writeFileSync(f, before.split('/claude-orchestrator/').join('/my tools/'));
  assert.equal(M.readHookStatus(f).installed, true, 'the folder can have any name');
});

module.exports = { busyProject, sb, M, HOOKS_ON };
