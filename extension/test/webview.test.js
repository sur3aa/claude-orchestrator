'use strict';
// Smoke test for the webview script: runs the real dashboard.js in a tiny fake
// DOM and renders every tab from a view model built from real engine state.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vmMod = require('vm');
const { Sandbox, MockSession, MECHANICS } = require('../../test/helpers');

const sb = new Sandbox('ext-webview');
// Fixtures were drawn for these thresholds; the defaults are tested in the engine suite.
sb.base = MECHANICS;
sb.config({});
process.env.ORCH_HOME = sb.home;
const M = require('../out/model');
test.after(() => sb.cleanup());

function fakeWebview() {
  const posted = [];
  const handlers = {};
  const app = { innerHTML: '', className: '', addEventListener: (ev, fn) => (handlers['app:' + ev] = fn) };
  const tip = { hidden: true, style: {}, textContent: '' };
  const ctx = {
    acquireVsCodeApi: () => ({ postMessage: (m) => posted.push(JSON.parse(JSON.stringify(m))), getState: () => null, setState: () => {} }),
    document: {
      getElementById: (id) => (id === 'app' ? app : id === 'tip' ? tip : null),
      body: { clientWidth: 320 },
      querySelectorAll: () => [],
    },
    window: { scrollY: 0, scrollTo() {}, innerWidth: 320, addEventListener: (ev, fn) => (handlers['win:' + ev] = fn) },
    setTimeout,
    clearTimeout,
    console,
  };
  vmMod.createContext(ctx);
  vmMod.runInContext(fs.readFileSync(path.join(__dirname, '..', 'media', 'dashboard.js'), 'utf8'), ctx);
  const click = (dataset) => handlers['app:click']({ target: { closest: () => ({ dataset }) } });
  const send = (msg) => handlers['win:message']({ data: msg });
  return { app, posted, click, send };
}

test('webview: every tab renders from real state without errors', () => {
  const proj = sb.project('Web');
  const s = new MockSession(sb, proj, 'sessW');
  s.start();
  s.mainTokens(300000);
  s.prompt();
  const a = s.spawn('Draw <the> charts & "tables"', { description: 'charts <b>bold</b>' });
  s.agentStart('agentweb001', a.toolUseId);
  s.agentTokens('agentweb001', 40000);
  s.agentTool('agentweb001', 'Read', {});
  s.agentTokens('agentweb001', 66000);
  s.agentTool('agentweb001', 'Bash', {});
  s.agentStop('agentweb001', '## Original task\nx\n## Completed work\n- a\n## Outstanding work\n- b\n');
  const r = s.spawn('[orch-task:T-0001] Continue.');
  s.agentStart('agentweb002', r.toolUseId);
  s.mainTokens(680000);
  s.mainTool('Read');
  const vm = M.buildViewModel(proj, [proj, sb.project('Other')], { installed: true, statusLine: false, events: ['PreToolUse'] });
  const w = fakeWebview();
  assert.deepEqual(w.posted[0], { cmd: 'ready' });
  w.send({ type: 'vm', vm });
  assert.match(w.app.innerHTML, /Main agent/);
  assert.match(w.app.innerHTML, /≈68%/);
  assert.match(w.app.innerHTML, /Prepare handoff/, '68% with the fixture thresholds (prepare 65%)');
  assert.match(w.app.innerHTML, /Model <b>claude-opus-5-5<\/b>/);
  assert.doesNotMatch(w.app.innerHTML, /<b>bold<\/b>/, 'task text is escaped');
  for (const tab of ['agents', 'context', 'handoffs', 'brain', 'models', 'controls']) {
    w.click({ tab });
    assert.ok(w.app.innerHTML.length > 500, tab + ' rendered');
    assert.doesNotMatch(w.app.innerHTML, /undefined|NaN/, tab + ' has no undefined/NaN');
  }
  // Models tab: main recommendation, subagent decisions, settings, availability and policy.
  w.click({ tab: 'models' });
  for (const re of [/Main agent/, /Subagents/, /T-0001/, /Settings \(all projects\)/, /This project only/, /Manual model override/, /Reset to automatic/, /claude-sonnet-5-5/, /Policy/, /Rescan Claude Code logs/]) assert.match(w.app.innerHTML, re);
  w.click({ tab: 'brain' });
  assert.match(w.app.innerHTML, /aria-label="agent network"/);
  w.click({ brain: 'list' });
  assert.match(w.app.innerHTML, /MAIN/);
  w.click({ tab: 'agents' });
  w.click({ toggleAgent: 'agentweb001' });
  assert.deepEqual(w.posted[w.posted.length - 1], { cmd: 'agentDetail', id: 'agentweb001' });
  w.send({ type: 'agentDetail', detail: M.agentDetail(proj, 'agentweb001') });
  assert.match(w.app.innerHTML, /Outstanding work/);
  w.click({ filter: 'failed' });
  assert.match(w.app.innerHTML, /No agents match/);
  w.click({ tab: 'controls' });
  assert.match(w.app.innerHTML, /Global orchestrator: ON/);
  w.click({ cmd: 'toggleGlobal' });
  assert.deepEqual(w.posted[w.posted.length - 1], { cmd: 'toggleGlobal' });
  w.click({ tab: 'context' });
  w.click({ table: 'main' });
  assert.match(w.app.innerHTML, /<table>/);
});

test('webview: disabled and empty states render clearly', () => {
  const proj = sb.project('Quiet');
  sb.config({ enabled: false });
  const w = fakeWebview();
  w.send({ type: 'vm', vm: M.buildViewModel(proj, [proj], { installed: false, statusLine: false, events: [] }) });
  assert.match(w.app.innerHTML, /switched off globally/);
  assert.match(w.app.innerHTML, /not installed/);
  for (const tab of ['agents', 'context', 'handoffs', 'brain', 'controls']) {
    w.click({ tab });
    assert.doesNotMatch(w.app.innerHTML, /undefined|NaN/, tab);
  }
  sb.config({});
});
