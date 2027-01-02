'use strict';
// Faults found by trying to break it: each of these failed in v0.1.0.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { Sandbox, MockSession, cleanEnv, isDeny, denyText } = require('./helpers');

const REPO = path.join(__dirname, '..');
const EVENTS = ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'SubagentStart', 'SubagentStop', 'Stop', 'PreCompact', 'SessionEnd'];

function sandbox(name) {
  const sb = new Sandbox(name);
  test.after(() => sb.cleanup());
  return { sb, file: path.join(sb.home, '.claude', 'settings.json') };
}
function copyTo(sb, folder) {
  const d = path.join(sb.root, folder);
  for (const x of ['engine', 'install']) fs.cpSync(path.join(REPO, x), path.join(d, x), { recursive: true });
  return d;
}
function node(sb, script, ...args) {
  return spawnSync(process.execPath, [script, ...args], { env: cleanEnv({ ORCH_HOME: sb.home }), encoding: 'utf8' });
}
function ok(r) {
  assert.equal(r.status, 0, r.stderr || r.stdout);
  return r.stdout;
}
const json = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const commands = (s, ev) => (s.hooks[ev] || []).flatMap((g) => g.hooks).map((h) => h.command);

for (const folder of ['claude-orchestrator-main', 'my tools']) {
  test(`install from a folder called "${folder}": a second run adds nothing, and uninstall removes everything`, () => {
    const { sb, file } = sandbox('folder');
    const d = copyTo(sb, folder);
    fs.writeFileSync(file, '{"autoUpdatesChannel":"latest"}');
    ok(node(sb, path.join(d, 'install', 'install.js')));
    ok(node(sb, path.join(d, 'install', 'install.js')));
    for (const ev of EVENTS) assert.equal(commands(json(file), ev).length, 1, ev);
    ok(node(sb, path.join(d, 'install', 'uninstall.js')));
    assert.deepEqual(json(file), { autoUpdatesChannel: 'latest' });
  });
}

test('install after moving the folder points the hooks at the new place', () => {
  const { sb, file } = sandbox('moved');
  ok(node(sb, path.join(copyTo(sb, 'old/claude-orchestrator'), 'install', 'install.js')));
  fs.renameSync(path.join(sb.root, 'old'), path.join(sb.root, 'new'));
  ok(node(sb, path.join(sb.root, 'new', 'claude-orchestrator', 'install', 'install.js')));
  const s = json(file);
  for (const c of [...EVENTS.flatMap((ev) => commands(s, ev)), s.statusLine.command]) assert.ok(fs.existsSync(/"([^"]+)"/.exec(c)[1]), `points at nothing: ${c}`);
  for (const ev of EVENTS) assert.equal(commands(s, ev).length, 1, ev);
});

test('uninstall keeps your own hook when it shares a group with ours', () => {
  const { sb, file } = sandbox('shared');
  ok(node(sb, path.join(REPO, 'install', 'install.js')));
  const s = json(file);
  s.hooks.Stop[0].hooks.push({ type: 'command', command: 'my-own-sound.ps1' });
  fs.writeFileSync(file, JSON.stringify(s));
  ok(node(sb, path.join(REPO, 'install', 'uninstall.js')));
  assert.deepEqual(json(file), { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'my-own-sound.ps1' }] }] } });
});

test('a broken settings.json is never replaced by an old .bak that happens to be next to it', () => {
  const { sb, file } = sandbox('oldbak');
  for (const script of ['install.js', 'uninstall.js']) {
    fs.writeFileSync(file, '{ "model": "opus", broken');
    fs.writeFileSync(file + '.bak', '{"model":"something-old"}');
    const r = node(sb, path.join(REPO, 'install', script));
    assert.equal(r.status, 1, script);
    assert.match(r.stderr, /not valid JSON/, script);
    assert.equal(fs.readFileSync(file, 'utf8'), '{ "model": "opus", broken', script);
  }
});

test('a config.json broken by hand is kept when a switch is used', () => {
  const { sb } = sandbox('cfg');
  const d = path.join(sb.home, '.claude', 'orchestrator'), mine = '{ "subagents": { "runtimeLimitMinutes": 55, } }';
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'config.json'), mine);
  ok(node(sb, path.join(REPO, 'engine', 'cli.js'), 'off'));
  const kept = fs.readdirSync(d).filter((f) => f.startsWith('config.corrupt-'));
  assert.equal(kept.length, 1, 'a copy of the broken file');
  assert.equal(fs.readFileSync(path.join(d, kept[0]), 'utf8'), mine);
});

for (const model of ['claude-opus-5-6', 'claude-sonnet-5-6']) {
  test(`${model} has a 1M window, so an agent at 100k tokens is not stopped`, () => {
    const { sb } = sandbox('model');
    const s = new MockSession(sb, sb.project('p'), 'S1');
    s.start();
    const { toolUseId } = s.spawn('Work on something long');
    s.agentStart('a1', toolUseId);
    s.agentTokens('a1', 20000, model);
    s.agentTool('a1', 'Read');
    s.agentTokens('a1', 100000, model);
    assert.ok(!isDeny(s.agentTool('a1', 'Bash').pre));
    assert.equal(sb.state(s.projectDir).agents.a1.context.percent, 10);
  });
  test(`${model} accepts an effort level`, () => {
    assert.equal(require('../engine/lib/picker').clampEffort('high', model).effort, 'high');
  });
}

test('a task whose agents keep dying with their session needs attention after 4, like any other', () => {
  const { sb } = sandbox('dying');
  const p = sb.project('p');
  for (let i = 1; i <= 4; i++) {
    const s = new MockSession(sb, p, 'S' + i);
    s.start();
    const { pre, toolUseId } = s.spawn(i === 1 ? 'Count the files' : '[orch-task:T-0001] Continue this task.');
    assert.ok(!isDeny(pre), denyText(pre));
    s.agentStart('a' + i, toolUseId);
    s.end();
    sb.advance(1);
  }
  const st = sb.state(p);
  assert.equal(st.tasks['T-0001'].status, 'needs_attention');
  assert.deepEqual(st.pendingReplacements, []);
});

test('a launch that was refused does not count as an agent', () => {
  const { sb } = sandbox('refused');
  const s = new MockSession(sb, sb.project('p'), 'S1');
  s.start();
  const first = s.spawn('Count the files');
  s.agentStart('a1', first.toolUseId);
  s.end();
  const s2 = new MockSession(sb, s.projectDir, 'S2');
  s2.start();
  for (let i = 0; i < 3; i++) {
    const { toolUseId } = s2.spawn('[orch-task:T-0001] Continue this task.');
    s2.run('PostToolUseFailure', { tool_name: 'Agent', tool_use_id: toolUseId, tool_input: {}, error: 'The user refused this call' });
  }
  const t = sb.state(s.projectDir).tasks['T-0001'];
  assert.equal(t.attempts, 1);
  assert.equal(t.status, 'replacement_pending');
});
