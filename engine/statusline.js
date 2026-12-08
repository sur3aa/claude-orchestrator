#!/usr/bin/env node
'use strict';
// Claude Code status line (terminal CLI sessions). Claude Code passes the real
// context window size and percentage on stdin; we show them, cache the window
// size for the hooks, and add orchestrator counts from local state.
const fs = require('fs');
const path = require('path');

function main() {
  let input = {};
  try {
    input = JSON.parse(fs.readFileSync(0, 'utf8') || '{}');
  } catch (e) {
    /* show what we can */
  }
  const { loadConfig, projectStatus } = require('./lib/config');
  const P = require('./lib/paths');
  const { readJson, writeJsonAtomic, ensureDir } = require('./lib/store');
  const { cfg } = loadConfig();
  const cw = input.context_window || {};
  const model = (input.model && (input.model.display_name || input.model.id)) || '?';
  const pct = typeof cw.used_percentage === 'number' ? `${Math.round(cw.used_percentage)}%` : '—';
  const head = `${model} | MAIN ${pct}`;
  if (!cfg.enabled) return `${head} | ORCH off`;
  const proj = P.resolveProject({ cwd: (input.workspace && (input.workspace.project_dir || input.workspace.current_dir)) || input.cwd });
  if (!proj.managed) return `${head} | ORCH: no project`;
  if (!projectStatus(cfg, proj.root).enabled) return `${head} | ORCH: project off`;

  const dir = P.projectStateDir(proj.root);
  const sid = input.session_id;
  if (cw.context_window_size && input.model && input.model.id) {
    try {
      require('./lib/monitor').rememberWindow(input.model.id, cw.context_window_size);
    } catch (e) {
      /* cache is optional */
    }
  }
  if (sid && fs.existsSync(dir)) {
    const f = path.join(dir, 'statusline.json');
    const d = readJson(f).data || { sessions: {} };
    d.sessions = d.sessions || {};
    d.sessions[sid] = {
      t: new Date().toISOString(),
      modelId: input.model && input.model.id,
      contextWindowSize: cw.context_window_size || null,
      usedPercentage: typeof cw.used_percentage === 'number' ? cw.used_percentage : null,
    };
    const cutoff = Date.now() - 24 * 3600 * 1000;
    for (const [k, v] of Object.entries(d.sessions)) if (Date.parse(v.t) < cutoff) delete d.sessions[k];
    ensureDir(dir);
    writeJsonAtomic(f, d, { backup: false });
  }

  const st = readJson(path.join(dir, 'state.json')).data;
  if (!st) return `${head} | ORCH ready`;
  const agents = Object.values(st.agents || {});
  const active = agents.filter((a) => a.status === 'running' || a.status === 'handoff_required').length;
  const done = agents.filter((a) => a.status === 'completed').length;
  const sess = (sid && st.sessions && st.sessions[sid]) || null;
  const mins = sess ? Math.max(0, Math.round((Date.now() - Date.parse(sess.startedAt)) / 60000)) : null;
  const parts = [head, `AGENTS ${agents.length}`, `ACTIVE ${active}`, `DONE ${done}`];
  if (mins != null) parts.push(`${mins}m`);
  const m = st.master;
  if (m && !m.consumedBy) parts.push(m.state === 'ready' ? 'HANDOFF READY' : 'HANDOFF PREPARING');
  if ((st.pendingReplacements || []).length) parts.push(`REPLACE ${st.pendingReplacements.length}`);
  if (st.recovery && st.recovery.sessionId === sid && st.recovery.status !== 'none') parts.push(`RECOVERY ${st.recovery.status.toUpperCase()}`);
  return `◆ ${parts.join(' | ')}`;
}

let line = '';
try {
  line = main();
} catch (e) {
  line = 'ORCH error';
}
process.stdout.write(line + '\n');
