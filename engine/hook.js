#!/usr/bin/env node
'use strict';
// Claude Code hook entry point:  node C:/dev/claude-orchestrator/engine/hook.js <EventName>
// Hook JSON arrives on stdin. Fail-open: any internal error exits 0 with no
// output, so a bug here can never block Claude Code.
const fs = require('fs');

function readStdin() {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch (e) {
    return '';
  }
}

function logError(err, extra) {
  try {
    const P = require('./lib/paths');
    const { appendLine } = require('./lib/store');
    appendLine(P.globalLogPath(), { t: new Date().toISOString(), event: process.argv[2], err: String((err && err.stack) || err).slice(0, 2000), ...extra }, 512 * 1024);
  } catch (e) {
    /* nothing else we can do */
  }
}

function main() {
  const t0 = Date.now();
  const raw = readStdin();
  let input;
  try {
    input = JSON.parse(raw || '{}');
  } catch (e) {
    return;
  }
  const { loadConfig, projectStatus } = require('./lib/config');
  const { cfg } = loadConfig();
  if (!cfg.enabled) return; // master switch: nothing else runs
  const P = require('./lib/paths');
  const proj = P.resolveProject(input);
  if (!proj.managed) return;
  if (!projectStatus(cfg, proj.root).enabled) return; // excluded: never read or write its state
  const event = process.argv[2] || input.hook_event_name;
  const { HANDLERS } = require('./lib/events');
  const handler = HANDLERS[event];
  if (!handler) return;
  const c = { input, cfg, root: proj.root, dir: P.projectStateDir(proj.root), sid: input.session_id || 'unknown-session' };
  let out = null;
  try {
    out = handler(c);
  } catch (e) {
    logError(e, { project: proj.root });
    return;
  }
  if (out) process.stdout.write(JSON.stringify(out));
  if (process.env.ORCH_PERF_LOG) {
    fs.appendFileSync(process.env.ORCH_PERF_LOG, `${event}\t${Date.now() - t0}\n`);
  }
}

try {
  main();
} catch (e) {
  logError(e);
}
process.exitCode = 0;
