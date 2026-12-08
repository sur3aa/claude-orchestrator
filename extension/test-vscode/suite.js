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
    step('status bar text (context, main model, agents)', /\$\(hubot\) MAIN ≈42% opus \| AGENTS 1 \| ACTIVE 1/.test(ctl.status.text), { text: ctl.status.text });
    step('status bar tooltip shows model and picker', /Main model: claude-opus-5-5/.test(String(ctl.status.tooltip)) && /Picker:/.test(String(ctl.status.tooltip)));
    await vscode.commands.executeCommand('claudeOrchestrator.open');
    await new Promise((r) => setTimeout(r, 2500));
    step('sidebar view resolved', !!ctl.view, { visible: ctl.view && ctl.view.visible });
    step('webview html set', ctl.view && /dashboard\.js/.test(ctl.view.webview.html));
    const cfgPath = process.env.ORCH_CONFIG_FILE;
    // Model & effort picker controls, driven through the real message handler.
    const readCfg = () => JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    await ctl.onMessage({ cmd: 'pickerSet', key: 'preference', value: 'quality', scope: 'global' });
    step('picker: global preference saved', readCfg().picker.preference === 'quality');
    await ctl.onMessage({ cmd: 'pickerSet', key: 'modelOverride', value: 'opus', scope: 'project' });
    const projKeys = Object.keys(readCfg().picker.projects || {});
    step('picker: project override saved', projKeys.length === 1 && readCfg().picker.projects[projKeys[0]].modelOverride === 'opus', { projKeys });
    await ctl.onMessage({ cmd: 'pickerReset', scope: 'project' });
    step('picker: project reset to automatic', projKeys.length === 1 && readCfg().picker.projects[projKeys[0]].modelOverride === null);
    for (const k of ['modelOverride', 'effortOverride']) await ctl.onMessage({ cmd: 'pickerSet', key: k, value: 'inherit', scope: 'project' });
    await ctl.onMessage({ cmd: 'pickerSet', key: 'preference', value: 'balanced', scope: 'global' });
    step('picker: inherit removes the project entry', !Object.keys(readCfg().picker.projects || {}).length);
    let refused = false;
    const origErr = vscode.window.showErrorMessage;
    vscode.window.showErrorMessage = (m) => ((refused = /invalid/.test(String(m))), Promise.resolve(undefined));
    await ctl.onMessage({ cmd: 'pickerSet', key: 'modelOverride', value: 'gpt-9', scope: 'global' });
    vscode.window.showErrorMessage = origErr;
    step('picker: invalid value refused', refused && readCfg().picker.modelOverride == null);
    // Event-driven refresh: change the global config, the watcher must update the status bar.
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
