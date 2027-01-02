// View model for the sidebar and status bar. Pure: reads local files only,
// never writes, never imports vscode (so it is unit-testable with plain node).
import * as fs from 'fs';
import * as path from 'path';

/* eslint-disable @typescript-eslint/no-var-requires */
const C = require('../engine/lib/config');
const P = require('../engine/lib/paths');
const store = require('../engine/lib/store');
const H = require('../engine/lib/handoff');
const PK = require('../engine/lib/picker');
const MS = require('../engine/lib/mainsettings');

const EFFORT_SHORT: Record<string, string> = { low: 'low', medium: 'med', high: 'high', xhigh: 'xhigh', max: 'max' };
/** "opus·med" style label from a model id/alias and effort; unknown parts are omitted, never guessed. */
export function modelLabel(model: string | null | undefined, effort?: string | null): string {
  const alias = model ? PK.aliasForModelId(model) || String(model).replace(/^claude-/, '') : null;
  if (!alias) return '';
  return effort ? `${alias}·${EFFORT_SHORT[effort] || effort}` : alias;
}

function pickerView(cfg: Any, root: string | null): Any {
  const pc = PK.pickerConfig(cfg, root);
  const g = cfg.picker || {};
  let mainSel: Any = { applied: null };
  try {
    mainSel = MS.status();
  } catch (e) {
    mainSel = { applied: null, error: String(e) };
  }
  return {
    effective: pc,
    global: { autoModel: g.autoModel, autoEffort: g.autoEffort, preference: g.preference, minModel: g.minModel, modelOverride: g.modelOverride, effortOverride: g.effortOverride, applyToSubagents: g.applyToSubagents },
    project: root ? (g.projects || {})[P.pathKey(root)] || {} : {},
    catalog: PK.availability(),
    policy: PK.POLICY,
    tiers: PK.TIERS,
    efforts: PK.EFFORTS,
    mainSelection: mainSel,
  };
}

type Any = any; // state files are plain JSON written by the engine

export interface HookStatus {
  installed: boolean;
  statusLine: boolean;
  events: string[];
}

const OUTSTANDING = (t: Any) => t && t.status !== 'completed' && t.status !== 'cancelled';
const ACTIVE = new Set(['running', 'handoff_required']);

export function readHookStatus(settingsPath = P.claudeSettingsPath()): HookStatus {
  const r = store.readJson(settingsPath);
  const s = r.data || {};
  const events: string[] = [];
  // By file, not by folder name: a GitHub ZIP unpacks as claude-orchestrator-main, and a clone can be called anything.
  const runs = (x: Any, file: string) => !!x && String(x.command || '').replace(/\\/g, '/').includes(`/engine/${file}`);
  for (const [ev, groups] of Object.entries(s.hooks || {})) {
    if (Array.isArray(groups) && groups.some((g: Any) => g && Array.isArray(g.hooks) && g.hooks.some((h: Any) => runs(h, 'hook.js')))) events.push(ev);
  }
  return { installed: events.length > 0, statusLine: runs(s.statusLine, 'statusline.js'), events };
}

export function fmtCtx(ctx: Any): string {
  if (!ctx || ctx.percent == null) return '—';
  return `${ctx.source === 'actual' ? '' : '≈'}${Math.round(ctx.percent)}%`;
}

function minutes(fromIso: string, toMs: number): number | null {
  const s = Date.parse(fromIso || '');
  return Number.isFinite(s) ? Math.max(0, (toMs - s) / 60000) : null;
}

function agentGroup(a: Any, task: Any): string {
  if (a.status === 'running') return 'active';
  if (a.status === 'handoff_required') return 'handoff';
  if (a.status === 'interrupted' || a.status === 'failed') return 'failed';
  if (a.status === 'handed_off') return task && OUTSTANDING(task) ? 'waiting' : 'completed';
  return 'completed';
}

/** Read state without any side effect (no corrupt-file copies, no logs). */
function readStateRaw(dir: string): Any {
  const r = store.readJson(path.join(dir, 'state.json'));
  return r.data && typeof r.data === 'object' ? { state: r.data, recovered: r.recovered, error: r.error } : { state: null, recovered: false, error: r.error };
}

export function buildViewModel(root: string | null, roots: string[], hooks: HookStatus, now = Date.now()): Any {
  const { cfg, error: cfgError, recovered: cfgRecovered } = C.loadConfig();
  const vm: Any = {
    generatedAt: now,
    global: { enabled: cfg.enabled, configPath: P.globalConfigPath(), configError: cfgError && !cfgRecovered ? cfgError : null, hooks },
    cfg: {
      subagents: cfg.subagents,
      mainAgent: cfg.mainAgent,
      analytics: cfg.analytics,
      dashboard: cfg.dashboard,
      contextWindows: cfg.contextWindows,
      defaultProjectEnabled: cfg.defaultProjectEnabled,
    },
    excluded: cfg.excludedProjects.map((p: string) => P.normalizePath(p)),
    included: cfg.includedProjects.map((p: string) => P.normalizePath(p)),
    roots,
    project: null,
    hasState: false,
    picker: pickerView(cfg, root ? P.normalizePath(root) : null),
  };
  if (!root) {
    vm.project = { root: null, name: 'No folder open', managed: false, enabled: false, reason: 'no-folder' };
    return vm;
  }
  const norm = P.normalizePath(root);
  const cls = P.classifyRoot(norm);
  const ps = C.projectStatus(cfg, norm);
  const dir = P.projectStateDir(norm);
  vm.project = {
    root: norm,
    name: path.basename(norm) || norm,
    managed: cls.managed,
    enabled: cls.managed && ps.enabled,
    reason: cls.managed ? ps.reason : cls.reason,
    matched: ps.matched,
    stateDir: dir,
  };
  // An excluded project's state is never read.
  if (!cls.managed || ps.reason === 'excluded' || ps.reason === 'default-disabled') return vm;
  const { state: st, recovered, error } = readStateRaw(dir);
  if (!st) {
    vm.stateError = error && error !== 'ENOENT' ? error : null;
    return vm;
  }
  vm.hasState = true;
  vm.stateRecovered = !!recovered;
  vm.stateUpdatedAt = st.updatedAt;
  Object.assign(vm, buildFromState(st, cfg, dir, now));
  return vm;
}

function buildFromState(st: Any, cfg: Any, dir: string, now: number): Any {
  const tasks: Any[] = Object.values(st.tasks || {});
  const agentsRaw: Any[] = Object.values(st.agents || {});
  const sessions: Any[] = Object.values(st.sessions || {});
  const sess = (st.lastSessionId && st.sessions[st.lastSessionId]) || null;
  const otherActive = sessions.filter((s) => s.status === 'active' && (!sess || s.id !== sess.id)).length;

  const agents = agentsRaw
    .map((a) => {
      const task = st.tasks[a.taskId];
      const end = a.endedAt ? Date.parse(a.endedAt) : now;
      return {
        id: a.id,
        name: a.type,
        description: (task && !task.untracked && task.title) || a.description || '',
        taskId: a.taskId,
        taskTitle: task ? task.title : '',
        taskStatus: task ? task.status : null,
        status: a.status,
        group: agentGroup(a, task),
        startedAt: a.startedAt,
        endedAt: a.endedAt,
        runtimeMin: a.startedAt ? Math.round(((end - Date.parse(a.startedAt)) / 60000) * 10) / 10 : null,
        lastActivity: a.lastActivity,
        lastTool: a.lastTool || null,
        toolCalls: a.toolCalls || 0,
        context: a.context ? { percent: a.context.percent, tokens: a.context.tokens, window: a.context.window, source: a.context.source, windowSource: a.context.windowSource, model: a.context.model } : null,
        baselinePercent: a.baselinePercent ?? null,
        peakPercent: a.peakPercent ?? null,
        progress: a.progress || null,
        gate: a.gate || null,
        handoffStatus: a.gate ? (a.status === 'handed_off' ? (a.autoHandoff ? 'automatic handoff' : 'handoff written') : 'checkpoint reached') : 'none',
        handoffPath: a.handoffPath,
        files: a.files || [],
        replacementOf: a.replacementOf,
        replacedBy: a.replacedBy,
        parent: a.parent || 'main',
        sessionId: a.sessionId,
        seenRunning: a.seenRunning,
        // Model/effort: what the picker asked for, what Claude Code launched, what the log shows.
        pick: a.pick ? { model: a.pick.model, effort: a.pick.effort, status: a.pick.status, tierName: a.pick.tierName, reasons: a.pick.reasons || [], source: a.pick.source, signals: a.pick.signals || [] } : null,
        launch: a.launch || null,
        modelActual: a.modelActual || (a.context && a.context.model) || null,
        modelLabel: modelLabel(a.modelActual || (a.context && a.context.model) || (a.launch && a.launch.model) || (a.pick && a.pick.model), (a.launch && a.launch.effort) || (a.pick && a.pick.effort)),
      };
    })
    .sort((x, y) => String(y.startedAt).localeCompare(String(x.startedAt)));

  const count = (g: string) => agents.filter((a) => a.group === g).length;
  const outstanding = tasks.filter(OUTSTANDING);
  const completedTasks = tasks.filter((t) => t.status === 'completed');
  const countable = tasks.filter((t) => !(t.status === 'cancelled' && !t.agentIds.length));
  const m = st.master;
  let handoffReadiness = 'not needed';
  if (m && !m.consumedBy) handoffReadiness = m.state === 'ready' ? (m.activeAgents ? `ready (${m.activeAgents} agents were still active)` : 'ready') : 'preparing';
  else if (sess && (sess.level === 'prepare' || sess.level === 'critical')) handoffReadiness = 'required';

  const ctx = sess && sess.context;
  const overview = {
    main: sess
      ? {
          sessionId: sess.id,
          status: sess.status === 'active' && minutes(sess.lastActivity, now)! > 20 ? 'idle' : sess.status,
          context: ctx ? { percent: ctx.percent, tokens: ctx.tokens, window: ctx.window, source: ctx.source, windowSource: ctx.windowSource, model: ctx.model } : null,
          model: ctx ? ctx.model : null,
          effort: ctx ? ctx.effort || null : null,
          modelLabel: ctx ? modelLabel(ctx.model, ctx.effort) : '',
          pick: sess.pick || null,
          level: sess.level,
          startedAt: sess.startedAt,
          lastActivity: sess.lastActivity,
          runtimeMin: minutes(sess.startedAt, sess.endedAt ? Date.parse(sess.endedAt) : now),
          progress: sess.progress || null,
          backgroundTasks: sess.backgroundTasks,
        }
      : null,
    otherActiveSessions: otherActive,
    agents: { total: agents.length, active: count('active'), completed: count('completed'), waiting: count('waiting'), handoff: count('handoff'), failed: count('failed') },
    tasks: { total: countable.length, outstanding: outstanding.length, completed: completedTasks.length },
    progressPercent: countable.length ? Math.round((100 * completedTasks.length) / countable.length) : null,
    currentTask: (() => {
      const act = agents.find((a) => a.group === 'active');
      return act ? `${act.taskId} ${act.taskTitle}` : outstanding.length ? `${outstanding[0].id} ${outstanding[0].title}` : null;
    })(),
    handoffReadiness,
    pendingReplacements: st.pendingReplacements || [],
    recovery: st.recovery || { status: 'none' },
  };

  const taskList = tasks
    .map((t) => ({ id: t.id, title: t.title, status: t.status, attempts: t.attempts, agentIds: t.agentIds, dependsOn: t.dependsOn || [], needsVerification: !!t.needsVerification, untracked: !!t.untracked, result: t.result ? String(t.result).slice(0, 400) : null, briefPath: t.briefPath || null, createdAt: t.createdAt, updatedAt: t.updatedAt }))
    .sort((a, b) => b.id.localeCompare(a.id));

  const handoffs = (st.handoffs || []).slice(-60).reverse();
  const master = m ? { id: m.id, state: m.state, path: m.path, notesPath: m.notesPath, reason: m.reason, createdAt: m.createdAt, readyAt: m.readyAt, consumedBy: m.consumedBy, consumedAt: m.consumedAt, notesFilled: !!m.notesFilled, sessionId: m.sessionId } : null;

  return {
    overview,
    agents,
    tasks: taskList,
    handoffs,
    master,
    links: (st.links || []).slice(-60),
    decisions: ((st.picker && st.picker.decisions) || [])
      .slice(-40)
      .reverse()
      .map((d: Any) => {
        const a = d.agentId && st.agents[d.agentId];
        return { ...d, status: (a && a.pick && a.pick.status) || d.status, verifiedModel: (a && a.pick && a.pick.verifiedModel) || null, launch: (a && a.launch) || null };
      }),
    mainPick: (st.picker && st.picker.main) || null,
    lastCompaction: st.lastCompaction || null,
    analytics: cfg.analytics.enabled ? buildAnalytics(st, cfg, dir, agentsRaw) : { disabled: true },
  };
}

function buildAnalytics(st: Any, cfg: Any, dir: string, agentsRaw: Any[]): Any {
  const lines: Any[] = store.readJsonlTail(path.join(dir, 'analytics', 'context.jsonl'), 3000);
  const events: Any[] = store.readJsonlTail(path.join(dir, 'analytics', 'events.jsonl'), 600);
  const mainKey = st.lastSessionId ? 'main:' + String(st.lastSessionId).slice(0, 8) : null;
  const toPoint = (l: Any) => ({ t: Date.parse(l.t), pct: l.pct, tokens: l.tokens, src: l.src, after: l.after || null, ev: l.ev || null });
  const main = lines.filter((l) => l.who === mainKey).map(toPoint);
  const perAgent: Any = {};
  for (const l of lines) {
    if (String(l.who).startsWith('main:')) continue;
    (perAgent[l.who] = perAgent[l.who] || []).push(toPoint(l));
  }
  const spikeAt = cfg.analytics.spikePercent;
  const spikes: Any[] = [];
  const scan = (who: string, pts: Any[]) => {
    for (let i = 1; i < pts.length; i++) {
      const d = (pts[i].pct ?? 0) - (pts[i - 1].pct ?? 0);
      if (d >= spikeAt) spikes.push({ who, t: pts[i].t, from: pts[i - 1].pct, to: pts[i].pct, delta: Math.round(d * 10) / 10, tokensDelta: pts[i].tokens - pts[i - 1].tokens, precededBy: pts[i].after || pts[i].ev });
    }
  };
  scan('main', main);
  for (const [who, pts] of Object.entries(perAgent)) scan(who, pts as Any[]);
  spikes.sort((a, b) => b.t - a.t);

  const finished = agentsRaw.filter((a) => a.endedAt && a.startedAt);
  const avgRuntime = finished.length ? Math.round((finished.reduce((s, a) => s + (Date.parse(a.endedAt) - Date.parse(a.startedAt)), 0) / finished.length / 60000) * 10) / 10 : null;
  const handoffEvents = events.filter((e) => e.ev === 'handoff');
  const beforeAfter = handoffEvents.slice(-20).map((e) => {
    const rep = agentsRaw.find((a) => a.replacementOf === e.agent);
    return { task: e.task, agent: e.agent, before: e.pct ?? null, after: rep ? rep.baselinePercent ?? null : null, replacement: rep ? rep.id : null, t: Date.parse(e.t) };
  });
  const tasks: Any[] = Object.values(st.tasks || {});
  return {
    main,
    perAgent,
    spikes: spikes.slice(0, 30),
    events: events.slice(-150).map((e) => ({ ...e, t: Date.parse(e.t) })),
    stats: {
      samples: lines.length,
      handoffs: handoffEvents.length,
      replacements: agentsRaw.filter((a) => a.replacementOf).length,
      avgRuntimeMin: avgRuntime,
      completedTasks: tasks.filter((t) => t.status === 'completed').length,
      failedTasks: tasks.filter((t) => t.status === 'needs_attention' || t.status === 'failed').length + agentsRaw.filter((a) => a.status === 'interrupted').length,
      compactions: events.filter((e) => e.ev === 'compacted').length,
      masterHandoffs: events.filter((e) => e.ev === 'master-ready').length,
    },
    beforeAfter,
  };
}

/** Compact status bar text. Unavailable values are a dash, never zero. */
export function statusBar(vm: Any): { text: string; tooltip: string; warn: boolean } {
  if (!vm.global.enabled) return { text: '$(circle-slash) ORCH OFF', tooltip: 'Claude Orchestrator is switched off globally. Click to open the dashboard.', warn: false };
  const p = vm.project;
  if (!p || !p.root) return { text: '$(hubot) ORCH', tooltip: 'No folder open.', warn: false };
  if (!p.managed) return { text: '$(hubot) ORCH —', tooltip: `This folder is not orchestrated (${p.reason}).`, warn: false };
  if (!p.enabled) return { text: '$(circle-slash) ORCH project off', tooltip: `Orchestration is off for ${p.root} (${p.reason}).`, warn: false };
  const hooksNote = vm.global.hooks && !vm.global.hooks.installed ? ' | HOOKS NOT INSTALLED' : '';
  if (!vm.hasState) return { text: `$(hubot) ORCH ready${hooksNote}`, tooltip: 'No orchestration activity recorded for this project yet.', warn: !!hooksNote };
  const o = vm.overview;
  const ml = o.main && o.main.modelLabel;
  const parts = [`MAIN ${fmtCtx(o.main && o.main.context)}${ml ? ' ' + ml : ''}`, `AGENTS ${o.agents.total}`, `ACTIVE ${o.agents.active}`];
  const mp = o.main && o.main.pick;
  if (mp && mp.status === 'recommended' && mp.model) parts.push(`PICK ${mp.model}${mp.effort ? '·' + (EFFORT_SHORT[mp.effort] || mp.effort) : ''}?`);
  const m = vm.master;
  if (m && !m.consumedBy) parts.push(m.state === 'ready' ? 'HANDOFF READY' : 'HANDOFF PREP');
  else if (o.handoffReadiness === 'required') parts.push('HANDOFF REQUIRED');
  if (o.pendingReplacements.length) parts.push(`REPLACE ${o.pendingReplacements.length}`);
  if (o.recovery && o.recovery.sessionId && o.main && o.recovery.sessionId === o.main.sessionId && o.recovery.status !== 'none') parts.push(`RECOVERY ${String(o.recovery.status).toUpperCase()}`);
  const level = o.main && o.main.level;
  const ctx = o.main && o.main.context;
  const tooltip = [
    `Project: ${p.root}`,
    `Main context: ${ctx && ctx.percent != null ? `${ctx.percent}% (${ctx.source === 'actual' ? 'actual, reported by Claude Code' : `derived: ${ctx.tokens} tokens ÷ ${ctx.window} window (${ctx.windowSource})`})` : 'unavailable'}`,
    `Agents: ${o.agents.active} active · ${o.agents.completed} completed · ${o.agents.waiting} waiting · ${o.agents.failed} failed`,
    `Tasks: ${o.tasks.outstanding} outstanding · ${o.tasks.completed} completed`,
    `Handoff: ${o.handoffReadiness} · Recovery: ${o.recovery.status}`,
    `Main model: ${(o.main && o.main.model) || 'unknown'} · effort ${(o.main && o.main.effort) || 'unknown'} (from Claude Code's log)`,
    mp && mp.model ? `Picker: ${mp.tierName} task → ${mp.model}${mp.effort ? ' / ' + mp.effort : ''} (${mp.status === 'matches' ? 'current model matches' : 'recommended — not applied; use /model or the sidebar'})` : 'Picker: no recommendation yet',
    '≈ = derived estimate · — = unavailable',
  ].join('\n');
  return { text: `$(hubot) ${parts.join(' | ')}${hooksNote}`, tooltip, warn: level === 'prepare' || level === 'critical' || !!hooksNote };
}

/** Details for one agent, loaded on demand when it is expanded. */
export function agentDetail(root: string, agentId: string): Any {
  const dir = P.projectStateDir(P.normalizePath(root));
  const { state: st } = readStateRaw(dir);
  const a = st && st.agents[agentId];
  if (!a) return null;
  const task = st.tasks[a.taskId] || {};
  let handoff = null;
  let sections: Any = {};
  try {
    handoff = fs.readFileSync(a.handoffPath, 'utf8');
    sections = H.parseSections(handoff);
  } catch (e) {
    /* none yet */
  }
  return {
    id: agentId,
    originalTask: task.prompt || task.title || '',
    completed: sections['Completed work'] || null,
    outstanding: sections['Outstanding work'] || null,
    findings: sections['Findings and decisions'] || null,
    verification: sections['Verification needed'] || null,
    handoffPath: handoff ? a.handoffPath : null,
    briefPath: task.briefPath || null,
    lastMessage: a.lastMessage || null,
    files: a.files || [],
    result: task.result || null,
  };
}

/** Read a document only if it lives inside the project's orchestrator folder. */
export function readDoc(root: string, file: string): string | null {
  const dir = P.projectStateDir(P.normalizePath(root));
  if (!P.isSameOrInside(file, dir)) return null;
  try {
    return fs.readFileSync(file, 'utf8').slice(0, 60000);
  } catch (e) {
    return null;
  }
}
