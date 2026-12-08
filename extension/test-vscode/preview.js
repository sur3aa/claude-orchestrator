'use strict';
// Renders the dashboard tabs to PNG with headless Edge for a visual check.
// Usage: node test-vscode/preview.js <outDir>
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { Sandbox, MockSession } = require('../../test/helpers');

const outDir = path.resolve(process.argv[2] || 'preview');
fs.mkdirSync(outDir, { recursive: true });
const sb = new Sandbox('preview');
// Demo drawn with the fixture thresholds so every panel has content.
sb.base = require('../../test/helpers').MECHANICS;
sb.config({});
process.env.ORCH_HOME = sb.home;
const M = require('../out/model');

// A realistic session: main agent at ~68%, one replacement chain, one running agent, one finished.
const proj = sb.project('SHOP-demo');
const s = new MockSession(sb, proj, 'sessDemo1');
s.start();
for (const [mins, tok] of [[0, 60000], [5, 120000], [10, 180000], [15, 260000], [20, 330000], [25, 420000], [30, 520000]]) {
  sb.clock = Date.now() - (60 - mins) * 60000;
  s.mainTokens(tok);
  s.prompt();
}
sb.clock = Date.now() - 28 * 60000;
const a = s.spawn('Build the lesson-plan export to PDF', { description: 'Lesson-plan PDF export' });
s.agentStart('a1f3c9e2b7d4', a.toolUseId);
for (const t of [38000, 45000, 52000, 61000]) {
  s.agentTokens('a1f3c9e2b7d4', t);
  s.agentTool('a1f3c9e2b7d4', 'Edit', { file_path: path.join(proj, 'src', 'export.ts') });
  sb.clock += 3 * 60000;
}
s.agentStop('a1f3c9e2b7d4', '## Original task\nExport lesson plans to PDF\n## Completed work\n- PDF layout component\n- page breaks\n## Outstanding work\n- fonts for Arabic text\n- download button\n## Findings and decisions\n- use the existing print stylesheet\n## Modified files\n- src/export.ts\n');
const r = s.spawn('[orch-task:T-0001] Continue this task.');
s.agentStart('b2e4d6f8a0c1', r.toolUseId);
s.agentTokens('b2e4d6f8a0c1', 39000);
s.agentTool('b2e4d6f8a0c1', 'Read', {});
const b = s.spawn('Review the staff accounts change [orch-deps:T-0001]', { description: 'Review staff accounts' });
s.agentStart('c3d5e7f9b1a2', b.toolUseId);
s.agentTokens('c3d5e7f9b1a2', 41000);
s.agentTool('c3d5e7f9b1a2', 'Grep', {});
s.agentStop('c3d5e7f9b1a2', 'No issues found in the staff accounts change.');
sb.clock = Date.now() - 2 * 60000;
s.mainTokens(680000);
s.mainTool('Read');
const vm = M.buildViewModel(proj, [proj], { installed: true, statusLine: true, events: ['PreToolUse', 'PostToolUse'] });

const css = fs.readFileSync(path.join(__dirname, '..', 'media', 'dashboard.css'), 'utf8');
const js = fs.readFileSync(path.join(__dirname, '..', 'media', 'dashboard.js'), 'utf8');
// Dark+ theme tokens, enough for a faithful preview.
const theme = `:root{--vscode-font-size:13px;--vscode-font-family:Segoe UI,sans-serif;--vscode-editor-font-family:Consolas,monospace;--vscode-foreground:#cccccc;--vscode-descriptionForeground:#9d9d9d;--vscode-sideBar-background:#181818;--vscode-widget-border:#3c3c3c;--vscode-sideBarSectionHeader-background:#1f1f1f;--vscode-focusBorder:#0078d4;--vscode-button-background:#0078d4;--vscode-button-foreground:#fff;--vscode-button-secondaryBackground:#313131;--vscode-button-secondaryForeground:#ccc;--vscode-textLink-foreground:#4daafc;--vscode-list-activeSelectionBackground:#04395e;--vscode-list-activeSelectionForeground:#fff;--vscode-textCodeBlock-background:#2b2b2b;--vscode-input-background:#313131;--vscode-input-foreground:#ccc;--vscode-editorHoverWidget-background:#202020;--vscode-editorHoverWidget-foreground:#ccc;--vscode-editorHoverWidget-border:#454545;--vscode-dropdown-background:#313131;--vscode-dropdown-foreground:#ccc;--vscode-dropdown-border:#3c3c3c}body{background:#181818;font-family:Segoe UI,sans-serif;font-size:13px;margin:0}`;
const edge = ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe'].find((p) => fs.existsSync(p));
for (const tab of ['overview', 'agents', 'context', 'handoffs', 'brain', 'models', 'controls']) {
  const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><style>${theme}${css}</style></head><body class="vscode-dark"><div id="app"></div><div id="tip" class="tip" hidden></div>
<script>window.acquireVsCodeApi=()=>({postMessage(){},getState:()=>({tab:${JSON.stringify(tab)}}),setState(){}});</script><script>${js}</script>
<script>window.postMessage({type:'vm',vm:${JSON.stringify(vm)}},'*');</script></body></html>`;
  const f = path.join(outDir, `preview-${tab}.html`);
  fs.writeFileSync(f, html);
  if (edge) spawnSync(edge, ['--headless=new', '--disable-gpu', '--hide-scrollbars', `--screenshot=${path.join(outDir, `preview-${tab}.png`)}`, '--window-size=520,1300', 'file:///' + f.replace(/\\/g, '/')], { timeout: 60000 });
}
console.log(edge ? `screenshots in ${outDir}` : 'Edge not found; HTML previews written to ' + outDir);
sb.cleanup();

