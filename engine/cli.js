#!/usr/bin/env node
'use strict';
// Small command-line companion. Everything here is also available in the VS Code sidebar.
//   node cli.js status [projectDir]
//   node cli.js on | off                     (master switch)
//   node cli.js project on|off [projectDir]  (per-project exclusion)
//   node cli.js task cancel|complete <T-id> [projectDir]
//   node cli.js checkpoint [projectDir]      (write the master handoff now)
//   node cli.js picker [projectDir]          (model & effort picker settings and latest decisions)
//   node cli.js picker set <key> <value>     (global: autoModel, autoEffort, preference, minModel, modelOverride, effortOverride, applyToSubagents)
//   node cli.js picker project <key> <value|inherit> [projectDir]
//   node cli.js picker reset [projectDir]    (manual overrides back to automatic; global if no dir)
//   node cli.js models [scan]                (model availability; scan = read Claude Code's logs for models used)
//   node cli.js pick "<task text>" [projectDir]  (dry run: what the picker would choose)
//   node cli.js apply-main <model> [effort]  (write model + effort for NEW sessions into ~/.claude/settings.json, with backup)
//   node cli.js restore-main                 (undo apply-main)
const path = require('path');
const C = require('./lib/config');
const P = require('./lib/paths');
const S = require('./lib/state');
const H = require('./lib/handoff');
const { iso } = require('./lib/util');
const PK = require('./lib/picker');

function parseVal(v) {
  if (v === 'true' || v === 'on') return true;
  if (v === 'false' || v === 'off') return false;
  if (v === 'null' || v === 'auto' || v === 'none') return null;
  if (v === 'inherit') return undefined;
  return v;
}

function pickerStatus(root) {
  const { cfg } = C.loadConfig();
  const pc = PK.pickerConfig(cfg, root);
  console.log(`picker (${root}):`);
  for (const k of C.PICKER_KEYS) console.log(`  ${k.padEnd(17)} ${JSON.stringify(pc[k])}${pc.projectOverrides.includes(k) ? '   (project override)' : ''}`);
  const st = S.readStateOnly(P.projectStateDir(root), root);
  const mp = st && st.picker && st.picker.main;
  if (mp) console.log(`main:     ${mp.status} — ${mp.tierName} task → ${mp.model}/${mp.effort} (current ${(mp.current && mp.current.model) || '?'} / ${(mp.current && mp.current.effort) || '?'})`);
  const ds = (st && st.picker && st.picker.decisions) || [];
  for (const d of ds.slice(-8)) {
    const a = d.agentId && st.agents[d.agentId];
    console.log(`  ${d.taskId} ${d.tierName} → ${d.model || 'inherited'}/${d.effort || 'default'} [${(a && a.pick && a.pick.status) || d.status}] ${d.title || ''}`);
  }
  const ms = require('./lib/mainsettings').status();
  if (ms.applied) console.log(`new sessions: ${ms.applied.model}/${ms.applied.effort || 'default'} applied ${ms.at} (${ms.inEffect ? 'in effect' : 'changed since'})`);
}

function models(doScan) {
  if (doScan) {
    const r = require('./lib/modelscan').scan();
    console.log(`scanned ${r.files} session logs: ${Object.entries(r.models).map(([k, v]) => k + ' ×' + v).join(', ') || 'no models found'}`);
  }
  for (const c of PK.availability()) console.log(`  ${c.alias.padEnd(7)} ${c.id.padEnd(18)} ${c.status.padEnd(11)} ${c.note}`);
}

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
    case 'picker':
      if (a1 === 'set') {
        C.setValue('picker.' + a2, parseVal(a3));
        pickerStatus(projectArg());
      } else if (a1 === 'project') {
        const root = projectArg(process.argv[6]);
        C.setProjectPicker(root, a2, parseVal(a3));
        pickerStatus(root);
      } else if (a1 === 'reset') {
        C.resetPickerOverrides(a2 ? projectArg(a2) : null);
        pickerStatus(projectArg(a2));
      } else pickerStatus(projectArg(a1));
      break;
    case 'models':
      models(a1 === 'scan');
      break;
    case 'pick': {
      const root = projectArg(a2);
      const { cfg } = C.loadConfig();
      const cls = PK.classify(a1 || '');
      const ch = PK.choose({ tier: cls.tier, avail: PK.availability(), pc: PK.pickerConfig(cfg, root) });
      console.log(`${cls.tierName} (${cls.signals.join(', ')}) → ${ch.alias}/${ch.effort}`);
      for (const r of ch.reasons) console.log('  ' + r);
      break;
    }
    case 'apply-main': {
      const r = require('./lib/mainsettings').apply({ model: a1, effort: a2 });
      console.log(`new sessions will start with ${r.applied.model}${r.applied.effort ? ' / ' + r.applied.effort : ''}. Backup: ${r.backup || '(no settings file existed)'}`);
      break;
    }
    case 'restore-main':
      console.log(JSON.stringify(require('./lib/mainsettings').restore()));
      break;
    default:
      console.log('usage: node cli.js status|on|off|project on|off [dir]|task cancel|complete <id> [dir]|checkpoint [dir]');
  }
} catch (e) {
  console.error('error: ' + e.message);
  process.exitCode = 1;
}
