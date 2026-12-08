'use strict';
// Installer tests against a sandbox home: existing settings are preserved,
// install is idempotent, uninstall restores the original exactly.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { Sandbox, cleanEnv } = require('./helpers');

const INSTALL = path.join(__dirname, '..', 'install', 'install.js');
const UNINSTALL = path.join(__dirname, '..', 'install', 'uninstall.js');

function run(sb, script, args = []) {
  const r = spawnSync(process.execPath, [script, ...args], { env: cleanEnv({ ORCH_HOME: sb.home }), encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stderr || r.stdout);
  return r.stdout;
}

const ORIGINAL = {
  modelSettings: { 'claude-opus-5-5': { effortLevel: 'high' } },
  autoUpdatesChannel: 'latest',
  hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'my-own-guard.sh' }] }] },
};

test('install: dry run changes nothing', () => {
  const sb = new Sandbox('inst-dry');
  test.after(() => sb.cleanup());
  const f = path.join(sb.home, '.claude', 'settings.json');
  fs.writeFileSync(f, JSON.stringify(ORIGINAL, null, 2));
  const out = run(sb, INSTALL, ['--dry-run']);
  assert.match(out, /Dry run: nothing was written/);
  assert.equal(fs.readFileSync(f, 'utf8'), JSON.stringify(ORIGINAL, null, 2));
  assert.equal(fs.existsSync(path.join(sb.home, '.claude', 'orchestrator')), false);
});

test('install: backup, preserve, idempotent; uninstall restores the original', () => {
  const sb = new Sandbox('inst');
  test.after(() => sb.cleanup());
  const f = path.join(sb.home, '.claude', 'settings.json');
  fs.writeFileSync(f, JSON.stringify(ORIGINAL, null, 2));
  run(sb, INSTALL);
  const s = JSON.parse(fs.readFileSync(f, 'utf8'));
  assert.deepEqual(s.modelSettings, ORIGINAL.modelSettings);
  assert.equal(s.autoUpdatesChannel, 'latest');
  assert.equal(s.hooks.PreToolUse.length, 2, 'existing PreToolUse hook kept, ours appended');
  assert.equal(s.hooks.PreToolUse[0].hooks[0].command, 'my-own-guard.sh');
  for (const ev of ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'SubagentStart', 'SubagentStop', 'Stop', 'PreCompact', 'SessionEnd']) {
    assert.ok(JSON.stringify(s.hooks[ev]).includes('claude-orchestrator/engine/hook.js'), ev);
  }
  assert.match(s.hooks.PreToolUse[1].hooks[0].command, /^node "[A-Za-z]:\/.*\/claude-orchestrator\/engine\/hook\.js" PreToolUse$/, 'absolute path with forward slashes');
  assert.match(s.statusLine.command, /statusline\.js/);
  const backups = fs.readdirSync(path.join(sb.home, '.claude', 'backups'));
  assert.equal(backups.length, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(sb.home, '.claude', 'backups', backups[0]), 'utf8')), ORIGINAL);
  assert.ok(fs.existsSync(path.join(sb.home, '.claude', 'orchestrator', 'config.json')));
  // Second run adds nothing.
  const once = fs.readFileSync(f, 'utf8');
  assert.match(run(sb, INSTALL), /hooks already installed/);
  assert.equal(fs.readFileSync(f, 'utf8'), once);
  // Uninstall restores the original settings exactly (config and state are kept).
  run(sb, UNINSTALL);
  assert.deepEqual(JSON.parse(fs.readFileSync(f, 'utf8')), ORIGINAL);
  assert.ok(fs.existsSync(path.join(sb.home, '.claude', 'orchestrator', 'config.json')));
});

test('install: an existing status line is never replaced; invalid settings abort untouched', () => {
  const sb = new Sandbox('inst-sl');
  test.after(() => sb.cleanup());
  const f = path.join(sb.home, '.claude', 'settings.json');
  fs.writeFileSync(f, JSON.stringify({ statusLine: { type: 'command', command: 'my-status.sh' } }));
  const out = run(sb, INSTALL);
  assert.match(out, /already have one; it is kept/);
  assert.equal(JSON.parse(fs.readFileSync(f, 'utf8')).statusLine.command, 'my-status.sh');
  fs.writeFileSync(f, '{ broken');
  assert.throws(() => run(sb, INSTALL), /not valid JSON/);
  assert.equal(fs.readFileSync(f, 'utf8'), '{ broken');
});

test('uninstall also restores a model/effort applied to new sessions; models are seeded from logs', () => {
  const sb = new Sandbox('inst-model');
  test.after(() => sb.cleanup());
  const f = path.join(sb.home, '.claude', 'settings.json');
  fs.writeFileSync(f, JSON.stringify(ORIGINAL, null, 2));
  // A previous session on Opus 5.5 in some project.
  const pd = path.join(sb.home, '.claude', 'projects', 'C--x');
  fs.mkdirSync(pd, { recursive: true });
  fs.writeFileSync(path.join(pd, 's.jsonl'), JSON.stringify({ type: 'assistant', message: { model: 'claude-opus-5-5', id: 'msg_1', usage: {} } }) + '\n');
  const out = run(sb, INSTALL);
  assert.match(out, /models:\s+claude-opus-5-5/);
  const CLI = path.join(__dirname, '..', 'engine', 'cli.js');
  run(sb, CLI, ['apply-main', 'sonnet', 'medium']);
  let s = JSON.parse(fs.readFileSync(f, 'utf8'));
  assert.equal(s.model, 'sonnet');
  assert.equal(s.modelSettings['claude-sonnet-5-5'].effortLevel, 'medium');
  assert.equal(s.modelSettings['claude-opus-5-5'].effortLevel, 'high', 'other per-model settings untouched');
  run(sb, UNINSTALL);
  assert.deepEqual(JSON.parse(fs.readFileSync(f, 'utf8')), ORIGINAL);
  const models = JSON.parse(fs.readFileSync(path.join(sb.home, '.claude', 'orchestrator', 'models.json'), 'utf8'));
  assert.ok(models.observed['claude-opus-5-5']);
});
