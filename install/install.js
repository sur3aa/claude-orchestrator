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
const { writeJsonAtomic, readUserJson } = require('../engine/lib/store');

const ENGINE = path.join(__dirname, '..', 'engine').replace(/\\/g, '/');
const TOOL_EVENTS = ['PreToolUse', 'PostToolUse', 'PostToolUseFailure'];
const OTHER_EVENTS = ['SessionStart', 'UserPromptSubmit', 'SubagentStart', 'SubagentStop', 'Stop', 'PreCompact', 'SessionEnd'];

// Ours if it runs from this copy, whatever its folder is called, or from another copy whose folder
// still has the project's name (GitHub's ZIP unpacks as claude-orchestrator-main).
const OTHER_COPY = /claude-orchestrator[^/"]*\/engine\/(hook|statusline)\.js/i;
function isOurs(x) {
  const cmd = String((x && x.command) || '').replace(/\\/g, '/');
  return cmd.toLowerCase().includes(ENGINE.toLowerCase() + '/') || OTHER_COPY.test(cmd);
}
const oursIn = (group) => (group && Array.isArray(group.hooks) ? group.hooks : []).filter(isOurs);
const hookCmd = (ev) => `node "${ENGINE}/hook.js" ${ev}`;

/** Pure merge: returns { next, changes, statusLineKept }. Never removes anything that is not ours. */
function mergeSettings(cur) {
  const next = JSON.parse(JSON.stringify(cur || {}));
  const changes = [];
  next.hooks = next.hooks && typeof next.hooks === 'object' ? next.hooks : {};
  for (const ev of [...TOOL_EVENTS, ...OTHER_EVENTS]) {
    const groups = Array.isArray(next.hooks[ev]) ? next.hooks[ev] : [];
    const mine = groups.flatMap(oursIn);
    if (mine.length) {
      // Already there, but the folder may have been moved since: a hook that points at nothing does nothing.
      const old = mine.filter((h) => h.command !== hookCmd(ev));
      for (const h of old) h.command = hookCmd(ev);
      if (old.length) changes.push(`hooks.${ev}: point the orchestrator hook at this folder`);
      continue;
    }
    const group = { hooks: [{ type: 'command', command: hookCmd(ev), timeout: 10 }] };
    if (TOOL_EVENTS.includes(ev)) group.matcher = '*';
    groups.push(group);
    next.hooks[ev] = groups;
    changes.push(`hooks.${ev}: add orchestrator hook`);
  }
  let statusLineKept = false;
  const line = `node "${ENGINE}/statusline.js"`;
  if (!next.statusLine) {
    next.statusLine = { type: 'command', command: line };
    changes.push('statusLine: add orchestrator status line');
  } else if (!isOurs(next.statusLine)) statusLineKept = true;
  else if (next.statusLine.command !== line) {
    next.statusLine.command = line;
    changes.push('statusLine: point the orchestrator status line at this folder');
  }
  return { next, changes, statusLineKept };
}

function main(argv) {
  const dry = argv.includes('--dry-run');
  const settingsPath = P.claudeSettingsPath();
  const r = readUserJson(settingsPath);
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

module.exports = { mergeSettings, main, isOurs, oursIn, hookCmd };
