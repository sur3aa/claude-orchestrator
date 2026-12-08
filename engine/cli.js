#!/usr/bin/env node
'use strict';
// Small command-line companion. Everything here is also available in the VS Code sidebar.
//   node cli.js status [projectDir]
//   node cli.js on | off                     (master switch)
//   node cli.js project on|off [projectDir]  (per-project exclusion)
//   node cli.js task cancel|complete <T-id> [projectDir]
//   node cli.js checkpoint [projectDir]      (write the master handoff now)
const path = require('path');
const C = require('./lib/config');
const P = require('./lib/paths');
const S = require('./lib/state');
const H = require('./lib/handoff');
const { iso } = require('./lib/util');

const [cmd, a1, a2, a3] = process.argv.slice(2);
const projectArg = (x) => P.normalizePath(x || process.cwd());

function status(root) {
  const { cfg } = C.loadConfig();
  const ps = C.projectStatus(cfg, root);
  console.log(`config:   ${P.globalConfigPath()}`);
  console.log(`global:   ${cfg.enabled ? 'ON' : 'OFF'}`);
  console.log(`project:  ${root} — ${ps.enabled ? 'enabled' : 'disabled'} (${ps.reason})`);
  const st = S.readStateOnly(P.projectStateDir(root), root);
  if (!st) return console.log('state:    none yet');
  const tasks = Object.values(st.tasks);
  console.log(`tasks:    ${tasks.length} (${tasks.filter(S.isOutstanding).length} outstanding)`);
  console.log(`agents:   ${Object.keys(st.agents).length} (${Object.values(st.agents).filter((a) => S.ACTIVE_AGENT.has(a.status)).length} active)`);
  console.log(`replace:  ${st.pendingReplacements.join(', ') || 'none'}`);
  console.log(`master:   ${st.master ? `${st.master.id} ${st.master.state}${st.master.consumedBy ? ' (consumed)' : ''}` : 'none'}`);
  console.log(`recovery: ${st.recovery.status}`);
}

function taskCmd(action, id, root) {
  const dir = P.projectStateDir(root);
  S.mutateState(dir, root, (st) => {
    const t = st.tasks[String(id).toUpperCase()];
    if (!t) throw new Error('unknown task ' + id);
    t.status = action === 'cancel' ? 'cancelled' : 'completed';
    t.result = t.result || `Marked ${t.status} by the user at ${iso()}.`;
    t.currentAgent = null;
    t.updatedAt = iso();
    st.pendingReplacements = st.pendingReplacements.filter((x) => x !== t.id);
  });
  console.log(`${id} → ${action === 'cancel' ? 'cancelled' : 'completed'}`);
}

function checkpoint(root) {
  const dir = P.projectStateDir(root);
  const st = S.mutateState(dir, root, (st) => {
    const m = H.ensureMaster(dir, st, st.lastSessionId, 'manual checkpoint', true);
    H.composeMaster(dir, st);
    m.state = 'ready';
    m.readyAt = iso();
  });
  H.writeProjectState(dir, st);
  console.log(`master handoff: ${st.master.path}`);
}

try {
  switch (cmd) {
    case 'status':
      status(projectArg(a1));
      break;
    case 'on':
    case 'off':
      C.setGlobalEnabled(cmd === 'on');
      console.log(`orchestrator ${cmd.toUpperCase()}`);
      break;
    case 'project':
      C.setProjectEnabled(projectArg(a2), a1 === 'on');
      status(projectArg(a2));
      break;
    case 'task':
      taskCmd(a1, a2, projectArg(a3));
      break;
    case 'checkpoint':
      checkpoint(projectArg(a1));
      break;
    default:
      console.log('usage: node cli.js status|on|off|project on|off [dir]|task cancel|complete <id> [dir]|checkpoint [dir]');
  }
} catch (e) {
  console.error('error: ' + e.message);
  process.exitCode = 1;
}
