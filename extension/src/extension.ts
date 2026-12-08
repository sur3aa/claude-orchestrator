// Claude Orchestrator — VS Code side. Event-driven: file watchers on the
// project's state file and the global config; no polling of Claude, no AI calls.
import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import * as M from './model';

/* eslint-disable @typescript-eslint/no-var-requires */
const C = require('../engine/lib/config');
const P = require('../engine/lib/paths');
const S = require('../engine/lib/state');
const H = require('../engine/lib/handoff');
const { iso } = require('../engine/lib/util');

type Any = any;
const VIEW_ID = 'claudeOrchestrator.dashboard';
const ROOT_KEY = 'claudeOrchestrator.root';

class Controller implements vscode.WebviewViewProvider {
  private view?: vscode.WebviewView;
  private status: vscode.StatusBarItem;
  private watchers: vscode.Disposable[] = [];
  private timer?: NodeJS.Timeout;
  private visibleTicker?: NodeJS.Timeout;
  private vm: Any = null;
  private seen = new Set<string>();
  private primed = false;
  private hooks: M.HookStatus = { installed: false, statusLine: false, events: [] };

  constructor(private ctx: vscode.ExtensionContext) {
    this.status = vscode.window.createStatusBarItem('claudeOrchestrator.status', vscode.StatusBarAlignment.Left, 50);
    this.status.name = 'Claude Orchestrator';
    this.status.command = 'claudeOrchestrator.open';
    ctx.subscriptions.push(this.status);
  }

  // ---------- project selection ----------
  roots(): string[] {
    return (vscode.workspace.workspaceFolders || []).filter((f) => f.uri.scheme === 'file').map((f) => f.uri.fsPath);
  }
  root(): string | null {
    const roots = this.roots();
    const pinned = this.ctx.workspaceState.get<string>(ROOT_KEY);
    if (pinned && roots.some((r) => P.samePath(r, pinned))) return pinned;
    return roots[0] || null;
  }

  // ---------- watching (event-driven refresh) ----------
  watch(): void {
    this.watchers.forEach((w) => w.dispose());
    this.watchers = [];
    const add = (base: string, glob: string) => {
      try {
        const w = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(base), glob));
        w.onDidChange(() => this.schedule());
        w.onDidCreate(() => this.schedule());
        w.onDidDelete(() => this.schedule());
        this.watchers.push(w);
      } catch (e) {
        /* watcher unsupported here: focus/visibility refresh still works */
      }
    };
    const root = this.root();
    if (root) add(root, '.claude/orchestrator/{state.json,statusline.json}');
    const claudeDir = path.join(P.homeDir(), '.claude');
    add(claudeDir, 'orchestrator/{config.json,models.json,main-selection.json}');
    add(claudeDir, 'settings.json');
  }

  schedule(delay = 250): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.refresh(), delay);
  }

  refresh(): void {
    try {
      this.hooks = M.readHookStatus();
      this.vm = M.buildViewModel(this.root(), this.roots(), this.hooks);
    } catch (e: Any) {
      this.vm = { error: String((e && e.message) || e), global: { enabled: false, hooks: this.hooks }, project: null };
    }
    this.updateStatusBar();
    this.notify();
    if (this.view && this.view.visible) this.view.webview.postMessage({ type: 'vm', vm: this.vm });
  }

  updateStatusBar(): void {
    const cfgOn = !this.vm || !this.vm.cfg || this.vm.cfg.dashboard.statusBarEnabled !== false;
    if (!cfgOn || this.vm.error) {
      this.status.hide();
      return;
    }
    const sb = M.statusBar(this.vm);
    this.status.text = sb.text;
    this.status.tooltip = sb.tooltip;
    this.status.backgroundColor = sb.warn ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;
    this.status.show();
  }

  /** One notification per transition (never on startup state). */
  notify(): void {
    const vm = this.vm;
    if (!vm || !vm.hasState || !vm.project || !vm.project.enabled) return;
    const keys: [string, () => void][] = [];
    const main = vm.overview.main;
    if (main && (main.level === 'prepare' || main.level === 'critical')) {
      keys.push([`level:${main.sessionId}:${main.level}`, () => vscode.window.showWarningMessage(`Claude Orchestrator: main-agent context ${M.fmtCtx(main.context)} — ${main.level === 'critical' ? 'critical, finish the master handoff now' : 'preparing the master handoff'}.`)]);
    }
    const m = vm.master;
    if (m && m.state === 'ready' && !m.consumedBy && !vm.overview.agents.active) {
      keys.push([`master:${m.id}`, () => {
        vscode.window.showInformationMessage('Claude Orchestrator: master handoff is ready. You can start a fresh Claude Code session; it will recover this project automatically.', 'Open handoff').then((c) => {
          if (c) this.openFile(m.path);
        });
      }]);
    }
    for (const t of vm.tasks.filter((x: Any) => x.status === 'needs_attention')) {
      keys.push([`attention:${t.id}:${t.attempts}`, () => vscode.window.showWarningMessage(`Claude Orchestrator: task ${t.id} used ${t.attempts} agents and needs your attention.`)]);
    }
    for (const [k, fn] of keys) {
      if (this.seen.has(k)) continue;
      this.seen.add(k);
      if (this.primed) fn();
    }
    this.primed = true;
  }

  // ---------- webview ----------
  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    const media = vscode.Uri.joinPath(this.ctx.extensionUri, 'media');
    view.webview.options = { enableScripts: true, localResourceRoots: [media] };
    view.webview.html = this.html(view.webview, media);
    view.webview.onDidReceiveMessage((msg) => this.onMessage(msg));
    view.onDidChangeVisibility(() => {
      if (view.visible) this.refresh();
      this.tick();
    });
    this.tick();
  }

  /** Runtimes tick only while the dashboard is visible (cheap: one small file read per minute). */
  tick(): void {
    if (this.visibleTicker) clearInterval(this.visibleTicker);
    this.visibleTicker = undefined;
    if (this.view && this.view.visible) this.visibleTicker = setInterval(() => this.refresh(), 60000);
  }

  html(webview: vscode.Webview, media: vscode.Uri): string {
    const nonce = Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
    const css = webview.asWebviewUri(vscode.Uri.joinPath(media, 'dashboard.css'));
    const js = webview.asWebviewUri(vscode.Uri.joinPath(media, 'dashboard.js'));
    return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}'; img-src ${webview.cspSource} data:;">
<meta name="viewport" content="width=device-width, initial-scale=1.0"><link href="${css}" rel="stylesheet"><title>Claude Orchestrator</title></head>
<body><div id="app" class="loading">Loading…</div><div id="tip" class="tip" role="tooltip" hidden></div><script nonce="${nonce}" src="${js}"></script></body></html>`;
  }

  async onMessage(msg: Any): Promise<void> {
    const root = this.root();
    try {
      switch (msg.cmd) {
        case 'ready':
          this.refresh();
          return;
        case 'toggleGlobal':
          return this.toggleGlobal();
        case 'toggleProject':
          return this.toggleProject();
        case 'selectProject':
          await this.ctx.workspaceState.update(ROOT_KEY, msg.root);
          this.watch();
          break;
        case 'addExclusion': {
          const pick = await vscode.window.showOpenDialog({ canSelectFolders: true, canSelectFiles: false, canSelectMany: false, openLabel: 'Exclude from orchestration' });
          if (pick && pick[0]) C.setProjectEnabled(pick[0].fsPath, false);
          break;
        }
        case 'removeExclusion':
          C.removeListEntry('excludedProjects', msg.path);
          break;
        case 'removeInclusion':
          C.removeListEntry('includedProjects', msg.path);
          break;
        case 'setValue':
          this.setValue(msg.key, msg.value);
          break;
        case 'openFile':
          this.openFile(msg.path);
          return;
        case 'openConfig':
          if (!fs.existsSync(P.globalConfigPath())) C.updateConfig(() => undefined);
          this.openFile(P.globalConfigPath(), true);
          return;
        case 'agentDetail':
          if (root) this.view?.webview.postMessage({ type: 'agentDetail', detail: M.agentDetail(root, msg.id) });
          return;
        case 'doc':
          if (root) this.view?.webview.postMessage({ type: 'doc', path: msg.path, text: M.readDoc(root, msg.path) });
          return;
        case 'task':
          if (root) await this.taskAction(root, msg.action, msg.id);
          break;
        case 'checkpoint':
          if (root) this.checkpoint(root);
          break;
        case 'pickerSet':
          // scope 'global' (default) or 'project'; for project, value 'inherit' removes the override.
          if (msg.scope === 'project') {
            if (!root) return;
            C.setProjectPicker(root, msg.key, msg.value === 'inherit' ? undefined : msg.value);
          } else C.setValue('picker.' + msg.key, msg.value);
          break;
        case 'pickerReset':
          C.resetPickerOverrides(msg.scope === 'project' ? root : null);
          break;
        case 'rescanModels': {
          const r = require('../engine/lib/modelscan').scan();
          vscode.window.showInformationMessage(`Claude Orchestrator: ${r.files} session logs scanned; models used: ${Object.keys(r.models).join(', ') || 'none'}.`);
          break;
        }
        case 'applyMain': {
          const ok = await vscode.window.showWarningMessage(
            `Start NEW Claude Code sessions with ${msg.model}${msg.effort ? ' / ' + msg.effort + ' effort' : ''}?`,
            { modal: true, detail: 'Writes "model" and "modelSettings.<model>.effortLevel" in ~/.claude/settings.json (a backup is made first). Sessions that are already open may keep their current model. "Restore" puts the previous values back.' },
            'Apply'
          );
          if (ok !== 'Apply') return;
          const r = require('../engine/lib/mainsettings').apply({ model: msg.model, effort: msg.effort || null });
          vscode.window.showInformationMessage(`Claude Orchestrator: new sessions will start with ${r.applied.model}${r.applied.effort ? ' / ' + r.applied.effort : ''}. Backup: ${r.backup || 'none needed'}`);
          break;
        }
        case 'restoreMain': {
          const r = require('../engine/lib/mainsettings').restore();
          vscode.window.showInformationMessage(r.restored ? 'Claude Orchestrator: previous model settings restored (' + r.changes.join(', ') + ').' : 'Claude Orchestrator: nothing to restore (' + (r.reason || 'values were changed since') + ').');
          break;
        }
      }
    } catch (e: Any) {
      vscode.window.showErrorMessage('Claude Orchestrator: ' + ((e && e.message) || e));
    }
    this.refresh();
  }

  async toggleGlobal(): Promise<void> {
    const on = C.loadConfig().cfg.enabled;
    if (on) {
      const ok = await vscode.window.showWarningMessage(
        'Turn off Claude Orchestrator for ALL projects?',
        { modal: true, detail: 'Hooks stay installed but do nothing: no monitoring, no handoffs, no recovery. No state or handoff is deleted. Turn it back on at any time.' },
        'Turn off'
      );
      if (ok !== 'Turn off') return;
    }
    C.setGlobalEnabled(!on);
    this.refresh();
  }

  async toggleProject(): Promise<void> {
    const root = this.root();
    if (!root) return;
    const { cfg } = C.loadConfig();
    const on = C.projectStatus(cfg, root).enabled;
    C.setProjectEnabled(root, !on);
    vscode.window.showInformationMessage(`Claude Orchestrator ${on ? 'disabled' : 'enabled'} for ${root}.${on ? ' Its state and handoffs are kept.' : ''}`);
    this.refresh();
  }

  setValue(key: string, value: Any): void {
    const pctKeys = ['subagents.contextWarningPercent', 'subagents.contextHandoffPercent', 'mainAgent.warningPercent', 'mainAgent.prepareHandoffPercent', 'mainAgent.criticalHandoffPercent', 'analytics.spikePercent'];
    const intKeys = ['subagents.runtimeLimitMinutes', 'subagents.maxAttemptsPerTask', 'subagents.readOnlyCallsAfterCheckpoint'];
    const boolKeys = ['subagents.autoReplace', 'analytics.enabled', 'dashboard.brainViewEnabled', 'dashboard.statusBarEnabled', 'recovery.enabled', 'defaultProjectEnabled'];
    let v: Any = value;
    if (pctKeys.includes(key)) {
      v = Number(value);
      if (!Number.isFinite(v) || v <= 0 || v > 100) throw new Error(`${key} must be between 1 and 100`);
    } else if (intKeys.includes(key)) {
      v = Math.round(Number(value));
      if (!Number.isFinite(v) || v < 1 || v > 1000) throw new Error(`${key} must be a positive whole number`);
    } else if (boolKeys.includes(key)) v = !!value;
    else throw new Error('Unknown setting ' + key);
    C.setValue(key, v);
    const m = C.loadConfig().cfg.mainAgent;
    if (!(m.warningPercent < m.prepareHandoffPercent && m.prepareHandoffPercent < m.criticalHandoffPercent)) {
      vscode.window.showWarningMessage('Main-agent thresholds should increase: warning < prepare < critical.');
    }
  }

  openFile(file: string, allowConfig = false): void {
    const root = this.root();
    const okProject = root && P.isSameOrInside(file, P.projectStateDir(root));
    const okConfig = allowConfig && P.samePath(file, P.globalConfigPath());
    const vm = this.vm;
    const okAgentFile = vm && vm.agents && vm.agents.some((a: Any) => (a.files || []).some((f: string) => P.samePath(f, file)));
    if (!okProject && !okConfig && !okAgentFile) return;
    vscode.window.showTextDocument(vscode.Uri.file(file), { preview: true });
  }

  async taskAction(root: string, action: string, id: string): Promise<void> {
    const verb = action === 'cancel' ? 'Cancel' : 'Mark completed';
    const ok = await vscode.window.showWarningMessage(`${verb} task ${id}? No agent is stopped and no file is deleted.`, { modal: true }, verb);
    if (ok !== verb) return;
    const dir = P.projectStateDir(P.normalizePath(root));
    S.mutateState(dir, P.normalizePath(root), (st: Any) => {
      const t = st.tasks[id];
      if (!t) return false;
      t.status = action === 'cancel' ? 'cancelled' : 'completed';
      t.result = t.result || `Marked ${t.status} by the user in VS Code at ${iso()}.`;
      t.currentAgent = null;
      t.updatedAt = iso();
      st.pendingReplacements = st.pendingReplacements.filter((x: string) => x !== id);
    });
  }

  checkpoint(root: string): void {
    const norm = P.normalizePath(root);
    const dir = P.projectStateDir(norm);
    const st = S.mutateState(dir, norm, (st: Any) => {
      const m = H.ensureMaster(dir, st, st.lastSessionId, 'manual checkpoint from VS Code', true);
      H.composeMaster(dir, st);
      m.state = 'ready';
      m.readyAt = iso();
    });
    H.writeProjectState(dir, st);
    vscode.window.showInformationMessage('Master handoff written. A fresh Claude Code session in this project will recover from it.', 'Open').then((c) => {
      if (c) this.openFile(st.master.path);
    });
  }

  dispose(): void {
    this.watchers.forEach((w) => w.dispose());
    if (this.timer) clearTimeout(this.timer);
    if (this.visibleTicker) clearInterval(this.visibleTicker);
  }
}

export function activate(ctx: vscode.ExtensionContext): Any {
  const c = new Controller(ctx);
  ctx.subscriptions.push(
    vscode.window.registerWebviewViewProvider(VIEW_ID, c, { webviewOptions: { retainContextWhenHidden: false } }),
    vscode.commands.registerCommand('claudeOrchestrator.open', () => vscode.commands.executeCommand(`${VIEW_ID}.focus`)),
    vscode.commands.registerCommand('claudeOrchestrator.refresh', () => c.refresh()),
    vscode.commands.registerCommand('claudeOrchestrator.toggleGlobal', () => c.toggleGlobal()),
    vscode.commands.registerCommand('claudeOrchestrator.toggleProject', () => c.toggleProject()),
    vscode.commands.registerCommand('claudeOrchestrator.checkpoint', () => {
      const r = c.root();
      if (r) c.checkpoint(r);
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      c.watch();
      c.refresh();
    }),
    vscode.window.onDidChangeWindowState((s) => {
      if (s.focused) c.schedule(100);
    }),
    { dispose: () => c.dispose() }
  );
  c.watch();
  c.refresh();
  return { controller: c }; // exposed for the activation test
}

export function deactivate(): void {
  /* disposables handle cleanup */
}
