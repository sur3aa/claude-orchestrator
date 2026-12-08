'use strict';
// Runs inside a real VS Code extension host (launched by run-activation.js).
// Writes its findings to ORCH_RESULT_FILE because the host has no console we can read.
const vscode = require('vscode');
const fs = require('fs');

async function run() {
  const out = { steps: [] };
  const step = (name, ok, extra) => out.steps.push({ name, ok: !!ok, ...(extra || {}) });
  try {
    const ext = vscode.extensions.getExtension('local.claude-orchestrator');
    step('extension found', ext);
    const api = await ext.activate();
    step('activated', ext.isActive);
    const cmds = await vscode.commands.getCommands(true);
    for (const c of ['claudeOrchestrator.open', 'claudeOrchestrator.refresh', 'claudeOrchestrator.toggleGlobal', 'claudeOrchestrator.toggleProject', 'claudeOrchestrator.checkpoint']) step('command ' + c, cmds.includes(c));
    const ctl = api.controller;
    ctl.refresh();
    step('status bar text', /\$\(hubot\) MAIN ≈42% \| AGENTS 1 \| ACTIVE 1/.test(ctl.status.text), { text: ctl.status.text });
    await vscode.commands.executeCommand('claudeOrchestrator.open');
    await new Promise((r) => setTimeout(r, 2500));
    step('sidebar view resolved', !!ctl.view, { visible: ctl.view && ctl.view.visible });
    step('webview html set', ctl.view && /dashboard\.js/.test(ctl.view.webview.html));
    // Event-driven refresh: change the global config, the watcher must update the status bar.
    const cfgPath = process.env.ORCH_CONFIG_FILE;
    fs.writeFileSync(cfgPath, JSON.stringify({ enabled: false }));
    let off = false;
    for (let i = 0; i < 40 && !off; i++) {
      await new Promise((r) => setTimeout(r, 250));
      off = ctl.status.text.includes('ORCH OFF');
    }
    step('watcher refresh on config change', off, { text: ctl.status.text });
    fs.writeFileSync(cfgPath, JSON.stringify({ enabled: true }));
    const mem = process.memoryUsage();
    step('extension host memory (whole host, MB)', true, { rssMB: Math.round(mem.rss / 1048576), heapMB: Math.round(mem.heapUsed / 1048576) });
  } catch (e) {
    step('exception', false, { error: String(e && e.stack) });
  }
  fs.writeFileSync(process.env.ORCH_RESULT_FILE, JSON.stringify(out, null, 1));
}

module.exports = { run };
