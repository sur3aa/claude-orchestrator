#!/usr/bin/env node
'use strict';
// Installs Claude Orchestrator for the current Windows user.
//   node install/install.js --dry-run     show exactly what would change, change nothing
//   node install/install.js               back up, merge hooks + status line, create config
//   node install/install.js --extension   also build and install the VS Code extension
// Existing settings are preserved: hooks are appended next to any existing ones,
// and an existing statusLine is never replaced.
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const P = require('../engine/lib/paths');
const C = require('../engine/lib/config');
const { writeJsonAtomic, readJson } = require('../engine/lib/store');

const ENGINE = path.join(__dirname, '..', 'engine').replace(/\\/g, '/');
const MARK = 'claude-orchestrator/engine/';
const TOOL_EVENTS = ['PreToolUse', 'PostToolUse', 'PostToolUseFailure'];
const OTHER_EVENTS = ['SessionStart', 'UserPromptSubmit', 'SubagentStart', 'SubagentStop', 'Stop', 'PreCompact', 'SessionEnd'];

const isOurs = (x) => JSON.stringify(x || '').replace(/\\\\/g, '/').includes(MARK);
const hookCmd = (ev) => `node "${ENGINE}/hook.js" ${ev}`;

/** Pure merge: returns { next, changes, statusLineKept }. Never removes anything that is not ours. */
function mergeSettings(cur) {
  const next = JSON.parse(JSON.stringify(cur || {}));
  const changes = [];
  next.hooks = next.hooks && typeof next.hooks === 'object' ? next.hooks : {};
  for (const ev of [...TOOL_EVENTS, ...OTHER_EVENTS]) {
    const groups = Array.isArray(next.hooks[ev]) ? next.hooks[ev] : [];
    if (groups.some(isOurs)) continue;
    const group = { hooks: [{ type: 'command', command: hookCmd(ev), timeout: 10 }] };
    if (TOOL_EVENTS.includes(ev)) group.matcher = '*';
    groups.push(group);
    next.hooks[ev] = groups;
    changes.push(`hooks.${ev}: add orchestrator hook`);
  }
  let statusLineKept = false;
  if (!next.statusLine) {
    next.statusLine = { type: 'command', command: `node "${ENGINE}/statusline.js"` };
    changes.push('statusLine: add orchestrator status line');
  } else if (!isOurs(next.statusLine)) statusLineKept = true;
  return { next, changes, statusLineKept };
}

function main(argv) {
  const dry = argv.includes('--dry-run');
  const settingsPath = P.claudeSettingsPath();
  const r = readJson(settingsPath);
  if (r.exists && !r.data) throw new Error(`${settingsPath} is not valid JSON; fix it first (nothing was changed).`);
  const { next, changes, statusLineKept } = mergeSettings(r.data || {});
  const cfgExists = fs.existsSync(P.globalConfigPath());
  console.log(`settings: ${settingsPath}`);
  console.log(changes.length ? changes.map((c) => '  + ' + c).join('\n') : '  (hooks already installed)');
  if (statusLineKept) console.log('  ! statusLine: you already have one; it is kept unchanged (orchestrator status line not installed).');
  console.log(`config:   ${P.globalConfigPath()} ${cfgExists ? '(exists, kept)' : '(will be created with defaults)'}`);
  if (dry) {
    console.log('\nDry run: nothing was written.');
    return { changes, dry: true };
  }
  let backup = null;
  if (r.exists) {
    const dir = path.join(P.homeDir(), '.claude', 'backups');
    fs.mkdirSync(dir, { recursive: true });
    backup = path.join(dir, `settings.json.pre-orchestrator-${new Date().toISOString().replace(/[:.]/g, '-')}`);
    fs.copyFileSync(settingsPath, backup);
    console.log(`backup:   ${backup}`);
  }
  if (changes.length) writeJsonAtomic(settingsPath, next, { backup: false });
  if (!cfgExists) C.updateConfig(() => undefined);
  try {
    // Seed the picker with the models this account has really used (read-only scan of Claude Code's logs).
    const sc = require('../engine/lib/modelscan').scan();
    console.log(`models:   ${Object.keys(sc.models).join(', ') || 'none seen yet'} (from ${sc.files} session logs)`);
  } catch (e) {
    console.log('models:   scan skipped (' + e.message + ')');
  }
  if (argv.includes('--extension')) installExtension(argv.includes('--build'));
  console.log('\nInstalled. Start a new Claude Code session (or reload VS Code) to activate the hooks.');
  return { changes, backup };
}

function installExtension(build) {
  const ext = path.join(__dirname, '..', 'extension');
  // The prebuilt VSIX is used as-is; --build repackages it first (downloads @vscode/vsce via npx).
  if (build || !fs.existsSync(path.join(ext, 'claude-orchestrator.vsix'))) {
    const pk = spawnSync('npm', ['run', 'package'], { cwd: ext, shell: true, stdio: 'inherit' });
    if (pk.status !== 0) throw new Error('extension packaging failed');
  }
  const inst = spawnSync('code', ['--install-extension', path.join(ext, 'claude-orchestrator.vsix'), '--force'], { shell: true, stdio: 'inherit' });
  if (inst.status !== 0) throw new Error('code --install-extension failed');
}

if (require.main === module) {
  try {
    main(process.argv.slice(2));
  } catch (e) {
    console.error('error: ' + e.message);
    process.exitCode = 1;
  }
}

module.exports = { mergeSettings, main, isOurs, hookCmd };
