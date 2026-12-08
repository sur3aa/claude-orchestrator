'use strict';
// Launches an isolated VS Code (own profile + extensions folder, sandbox home)
// with this extension in development mode and runs suite.js inside it.
// Usage: node test-vscode/run-activation.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { Sandbox, MockSession } = require('../../test/helpers');

const sb = new Sandbox('ext-activation');
const proj = sb.project('ActivationProject');
const s = new MockSession(sb, proj, 'sessAct');
s.start();
s.mainTokens(420000);
s.prompt();
const a = s.spawn('Activation test task');
s.agentStart('agentact001', a.toolUseId);
sb.config({ enabled: true });

const result = path.join(sb.root, 'result.json');
const extDir = path.join(__dirname, '..');
const env = { ...process.env, ORCH_HOME: sb.home, ORCH_RESULT_FILE: result, ORCH_CONFIG_FILE: path.join(sb.home, '.claude', 'orchestrator', 'config.json') };
delete env.CLAUDE_PROJECT_DIR;
delete env.ELECTRON_RUN_AS_NODE;
const t0 = Date.now();
const r = spawnSync(
  'code',
  [
    '--user-data-dir', path.join(sb.root, 'ud'),
    '--extensions-dir', path.join(sb.root, 'exts'),
    '--disable-extensions',
    '--disable-workspace-trust',
    '--skip-welcome',
    '--skip-release-notes',
    '--new-window',
    '--wait',
    `--extensionDevelopmentPath=${extDir}`,
    `--extensionTestsPath=${path.join(__dirname, 'suite.js')}`,
    proj,
  ],
  { env, shell: true, encoding: 'utf8', timeout: 180000 }
);
console.log(`VS Code exited (${r.status}) after ${Math.round((Date.now() - t0) / 1000)} s`);
if (!fs.existsSync(result)) {
  console.log('No result file. stdout/stderr:\n' + (r.stdout || '') + (r.stderr || ''));
  process.exitCode = 1;
} else {
  const out = JSON.parse(fs.readFileSync(result, 'utf8'));
  for (const st of out.steps) console.log(`${st.ok ? 'PASS' : 'FAIL'}  ${st.name}${Object.keys(st).length > 2 ? '  ' + JSON.stringify(Object.fromEntries(Object.entries(st).filter(([k]) => !['name', 'ok'].includes(k)))) : ''}`);
  if (out.steps.some((x) => !x.ok)) process.exitCode = 1;
}
sb.cleanup();
