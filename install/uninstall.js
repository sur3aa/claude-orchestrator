#!/usr/bin/env node
'use strict';
// Removes only what install.js added. Project state, handoffs and the global
// config are kept (delete ~/.claude/orchestrator and <project>/.claude/orchestrator yourself if wanted).
//   node install/uninstall.js [--dry-run] [--extension]
const path = require('path');
const fs = require('fs');
const { spawnSync } = require('child_process');
const P = require('../engine/lib/paths');
const { writeJsonAtomic, readJson } = require('../engine/lib/store');
const { isOurs } = require('./install');

function unmerge(cur) {
  const next = JSON.parse(JSON.stringify(cur || {}));
  const changes = [];
  for (const [ev, groups] of Object.entries(next.hooks || {})) {
    if (!Array.isArray(groups)) continue;
    const kept = groups.filter((g) => !isOurs(g));
    if (kept.length !== groups.length) changes.push(`hooks.${ev}: remove orchestrator hook`);
    if (kept.length) next.hooks[ev] = kept;
    else delete next.hooks[ev];
  }
  if (next.hooks && !Object.keys(next.hooks).length) delete next.hooks;
  if (next.statusLine && isOurs(next.statusLine)) {
    delete next.statusLine;
    changes.push('statusLine: remove orchestrator status line');
  }
  return { next, changes };
}

function main(argv) {
  const settingsPath = P.claudeSettingsPath();
  const r = readJson(settingsPath);
  if (!r.data) return console.log('No settings.json; nothing to remove.');
  const { next, changes } = unmerge(r.data);
  console.log(changes.length ? changes.map((c) => '  - ' + c).join('\n') : '  (no orchestrator hooks found)');
  if (argv.includes('--dry-run')) return console.log('Dry run: nothing was written.');
  if (changes.length) {
    const dir = path.join(P.homeDir(), '.claude', 'backups');
    fs.mkdirSync(dir, { recursive: true });
    fs.copyFileSync(settingsPath, path.join(dir, `settings.json.pre-orchestrator-uninstall-${new Date().toISOString().replace(/[:.]/g, '-')}`));
    writeJsonAtomic(settingsPath, next, { backup: false });
  }
  // A model/effort the sidebar applied to new sessions is put back as it was.
  try {
    const MS = require('../engine/lib/mainsettings');
    if (MS.status().applied) {
      const rr = MS.restore();
      console.log(rr.restored ? '  - restored model/effort settings changed by "Apply to new sessions": ' + rr.changes.join(', ') : '  (applied model settings were changed by you since; left as they are)');
    }
  } catch (e) {
    console.log('  ! could not restore applied model settings: ' + e.message);
  }
  if (argv.includes('--extension')) spawnSync('code', ['--uninstall-extension', 'local.claude-orchestrator'], { shell: true, stdio: 'inherit' });
  console.log('Uninstalled. State, handoffs and config were kept.');
}

if (require.main === module) main(process.argv.slice(2));
module.exports = { unmerge };
