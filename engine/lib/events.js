'use strict';
// Hook event handlers. Each takes a context c = { input, cfg, root, dir, sid }
// and returns the JSON Claude Code expects on stdout, or null for "no opinion".
const crypto = require('crypto');
const path = require('path');
const { appendLine, readJson } = require('./store');
const { now, iso, trunc, firstLine, minutesSince, round1 } = require('./util');
const S = require('./state');
const H = require('./handoff');
const M = require('./monitor');
const T = require('./transcript');
const P = require('./paths');
const PK = require('./picker');

const AGENT_TOOLS = new Set(['Agent', 'Task']);
const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const READONLY_TOOLS = new Set(['Read', 'Glob', 'Grep', 'LS', 'TodoWrite', 'ToolSearch']);
const MARK_RE = /\[orch-task:(T-\d+)\]/i;
const DEPS_RE = /\[orch-deps:([^\]]+)\]/i;
const FORCE = '[orch-force]';
const STALE_SPAWN_MIN = 10;

// ---------- output helpers ----------
function ctxOut(event, msgs) {
  const text = (Array.isArray(msgs) ? msgs : [msgs]).filter(Boolean).join('\n\n');
  return text ? { hookSpecificOutput: { hookEventName: event, additionalContext: text } } : null;
}
function deny(reason) {
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } };
}
function fmtPct(ctx) {
  if (!ctx || ctx.percent == null) return 'unavailable';
  return `${ctx.source === 'actual' ? '' : '≈'}${ctx.percent}%`;
}
const sid8 = (s) => String(s || '').slice(0, 8);

// ---------- analytics (local JSONL, optional) ----------
function sample(c, who, ctx, extra) {
  if (!c.cfg.analytics.enabled || !ctx || ctx.tokens == null) return;
  appendLine(path.join(c.dir, 'analytics', 'context.jsonl'), {
    t: iso(),
    who,
    tokens: ctx.tokens,
    pct: ctx.percent,
    window: ctx.window,
    src: ctx.source,
    ...extra,
  });
}
function event(c, ev, data) {
  if (!c.cfg.analytics.enabled) return;
  appendLine(path.join(c.dir, 'analytics', 'events.jsonl'), { t: iso(), ev, ...data });
}

// ---------- measurement ----------
function reportedWindow(c) {
  const d = readJson(path.join(c.dir, 'statusline.json')).data;
  const s = d && d.sessions && d.sessions[c.sid];
  if (!s || minutesSince(s.t) > 30) return null;
  return { size: s.contextWindowSize, model: s.modelId, usedPercentage: s.usedPercentage };
}

function measureMain(st, c) {
  const sess = S.session(st, c.sid);
  if (c.input.transcript_path) sess.transcriptPath = c.input.transcript_path;
  const m = M.measure(sess.transcriptPath, c.cfg, reportedWindow(c));
  if (m.tokens != null) {
    if (!sess.context || sess.context.tokens !== m.tokens) sample(c, 'main:' + sid8(c.sid), m, { ev: c.input.hook_event_name, after: c.input.tool_name || null });
    sess.context = m;
    sess.level = M.mainLevel(m.percent, c.cfg.mainAgent);
    if (m.model) PK.noteObserved(m.model);
  }
  return sess;
}

function measureAgent(c, a) {
  const tp = a.transcriptPath || T.subagentTranscript(c.input, a.id);
  a.transcriptPath = tp;
  const sz = T.fileSize(tp);
  if (sz == null || sz === a.measuredSize) return;
  a.measuredSize = sz;
  const m = M.measure(tp, c.cfg, null);
  if (m.tokens == null) return;
  if (!a.context || a.context.tokens !== m.tokens) sample(c, a.id, m, { ev: c.input.hook_event_name, after: c.input.tool_name || null });
  a.context = m;
  if (m.model && a.modelActual !== m.model) {
    a.modelActual = m.model;
    verifyPick(a);
    const verifiedAlias = a.pick && a.pick.status === 'verified' ? a.pick.model : null;
    PK.noteObserved(m.model, (a.launch && a.launch.model) || verifiedAlias);
  }
  if (a.baselinePercent == null) a.baselinePercent = m.percent;
  if (!a.peakPercent || m.percent > a.peakPercent) a.peakPercent = m.percent;
}

/** Compare what the picker asked for with what Claude Code actually ran. */
function verifyPick(a) {
  const p = a.pick;
  if (!p || !p.model) return;
  const ranAlias = PK.aliasForModelId(a.modelActual);
  if (!a.modelActual) return;
  if (ranAlias === p.model) {
    p.status = ['requested', 'applied', 'explicit'].includes(p.status) ? 'verified' : p.status;
    p.verifiedModel = a.modelActual;
  } else {
    p.status = 'mismatch';
    p.verifiedModel = a.modelActual;
    p.reasons = (p.reasons || []).concat(`Claude Code ran ${a.modelActual}, not ${p.model}`);
  }
}

function touchMain(st, c) {
  const sess = S.session(st, c.sid);
  sess.lastActivity = iso();
  if (sess.status !== 'active') sess.status = 'active';
  st.lastSessionId = c.sid;
  return sess;
}

function ensureAgent(st, c, id, type) {
  if (!st.agents[id]) {
    // SubagentStart was missed (e.g. orchestrator enabled mid-session): adopt the agent.
    const task = S.newTask(st, { title: `${type || 'agent'} (adopted mid-run)`, untracked: true });
    task.status = 'active';
    task.agentIds.push(id);
    task.currentAgent = id;
    st.agents[id] = newAgentRecord(c, id, type, task);
  }
  return st.agents[id];
}

function newAgentRecord(c, id, type, task) {
  return {
    id,
    type: type || 'unknown',
    taskId: task.id,
    sessionId: c.sid,
    parent: 'main',
    status: 'running',
    startedAt: iso(),
    lastActivity: iso(),
    endedAt: null,
    transcriptPath: T.subagentTranscript(c.input, id),
    handoffPath: H.handoffPathFor(c.dir, task.id, id),
    context: null,
    peakPercent: null,
    toolCalls: 0,
    files: [],
    progress: null,
    gate: null,
    readsAfterGate: 0,
    warned: false,
    warnPending: false,
    replacementOf: null,
    replacedBy: null,
    lastMessage: null,
  };
}

// ---------- shared transitions ----------
/** Queue a replacement agent, unless the task has used up its attempts. However an agent ended, the limit is the same. */
function replaceOrStop(st, c, task, status) {
  if (task.attempts >= c.cfg.subagents.maxAttemptsPerTask) {
    task.status = 'needs_attention';
    event(c, 'needs-attention', { task: task.id, attempts: task.attempts });
  } else {
    task.status = status;
    S.addPending(st, task.id);
  }
}

function interruptAgent(st, c, a, why) {
  a.status = 'interrupted';
  a.endedAt = a.endedAt || iso();
  const task = st.tasks[a.taskId];
  if (!task || !S.isOutstanding(task) || task.currentAgent !== a.id) return;
  if (!H.fileHasContent(a.handoffPath)) H.writeAutoHandoff(c.dir, st, a, task, why);
  H.recordHandoff(st, { kind: 'subagent', taskId: task.id, fromAgent: a.id, reason: why, path: a.handoffPath, auto: !!a.autoHandoff, contextPercent: a.context && a.context.percent });
  task.currentAgent = null;
  task.updatedAt = iso();
  replaceOrStop(st, c, task, 'interrupted');
  H.writeBrief(c.dir, st, task);
  event(c, 'agent-interrupted', { agent: a.id, task: task.id, why });
}

function sessionAlive(sess) {
  // Another live session keeps writing its transcript; 20 quiet minutes = gone.
  const mt = T.fileMtime(sess.transcriptPath);
  const last = Math.max(mt || 0, Date.parse(sess.lastActivity || '') || 0);
  return now() - last < 20 * 60000;
}

function endSession(st, c, sess, how) {
  sess.status = how;
  sess.endedAt = sess.endedAt || iso();
  for (const a of Object.values(st.agents)) {
    if (a.sessionId === sess.id && S.ACTIVE_AGENT.has(a.status)) interruptAgent(st, c, a, `session ${how}`);
  }
  const outstanding = Object.values(st.tasks).some(S.isOutstanding);
  const masterOpen = st.master && !st.master.consumedBy && st.master.sessionId === sess.id;
  if (outstanding || masterOpen) {
    const m = H.ensureMaster(c.dir, st, sess.id, masterOpen ? st.master.reason : `session ${how}`, !masterOpen);
    H.composeMaster(c.dir, st);
    m.state = 'ready';
    m.readyAt = m.readyAt || iso();
  }
  event(c, 'session-' + how, { session: sess.id, context: sess.context && sess.context.percent });
}

function replacementText(st, ids) {
  const lines = ids.map((id) => {
    const t = st.tasks[id];
    return `- ${id} "${trunc(t.title, 70)}" (${t.status}) — brief: ${t.briefPath || 'n/a'}`;
  });
  return [
    '[Claude Orchestrator] These tasks stopped at a checkpoint and need a replacement agent:',
    ...lines,
    'Launch exactly one Agent per task now, with a prompt that begins with its marker, for example "[orch-task:' + ids[0] + '] Continue this task." The orchestrator gives the new agent the original task and the handoff automatically. Do not redo completed work, and do not launch a second agent for the same task.',
  ].join('\n');
}

function prepareText(c, st, sess, master) {
  const lv = sess.level;
  const m = c.cfg.mainAgent;
  const active = Object.values(st.agents).filter((a) => S.ACTIVE_AGENT.has(a.status)).length;
  return [
    `[Claude Orchestrator] Main-agent context is ${fmtPct(sess.context)} (${lv === 'critical' ? `CRITICAL threshold ${m.criticalHandoffPercent}%` : `prepare-handoff threshold ${m.prepareHandoffPercent}%`}).`,
    '1. Do not start new subagents or large new work; new Agent calls are paused.',
    `2. Let running subagents finish (${active} active) and collect their results. Do not assume unfinished agents have completed.`,
    '3. When the subagents are done, reply to the user with the master handoff notes. Start the reply with the line "## Master handoff notes", then use these headings: ' + H.NOTES_SECTIONS.map((x) => '### ' + x).join(', ') + '. Under 80 lines. Do not write a file: the orchestrator saves that reply (to ' + master.notesPath + ') and appends tasks, agents, handoffs and modified files automatically.',
    '4. End that reply by telling the user the checkpoint is complete and that they can start a fresh Claude Code session, which will recover automatically.',
  ].join('\n');
}

/** Threshold notices for the main agent. where = prompt | tool | stop */
function mainNotices(st, c, sess, where) {
  const ctx = sess.context;
  if (!ctx || ctx.percent == null) return [];
  const lv = sess.level;
  const prev = sess.levelNotified || 'ok';
  const msgs = [];
  if (M.levelRank(lv) < M.levelRank(prev)) sess.levelNotified = lv; // context fell (compaction)
  if (lv === 'warning' && where !== 'stop' && M.levelRank(prev) < M.levelRank('warning')) {
    msgs.push(`[Claude Orchestrator] Main-agent context is ${fmtPct(ctx)} (warning threshold ${c.cfg.mainAgent.warningPercent}%). Keep replies and tool output lean; delegate large reads to subagents.`);
    sess.levelNotified = 'warning';
  }
  if (M.levelRank(lv) >= M.levelRank('prepare')) {
    const first = M.levelRank(prev) < M.levelRank(lv);
    sess.levelNotified = lv;
    const master = H.ensureMaster(c.dir, st, c.sid, `main context ${fmtPct(ctx)}`);
    if (first) event(c, 'main-' + lv, { session: c.sid, pct: ctx.percent });
    if (!H.notesFilled(master.notesPath)) {
      const every = lv === 'critical' ? 4 : 10;
      if (first || where === 'prompt' || sess.toolCalls % every === 0) msgs.push(prepareText(c, st, sess, master));
    }
  }
  return msgs;
}

function refreshMaster(st, c) {
  const m = st.master;
  if (!m || m.consumedBy) return;
  H.composeMaster(c.dir, st);
  if (m.state !== 'ready' && (m.auto || H.notesFilled(m.notesPath))) {
    m.state = 'ready';
    m.readyAt = iso();
    event(c, 'master-ready', { master: m.id });
  }
}

function cleanupStaleSpawns(st) {
  st.pendingSpawns = st.pendingSpawns.filter((sp) => {
    if (minutesSince(sp.at) < STALE_SPAWN_MIN) return true;
    revertSpawn(st, sp);
    return false;
  });
}

function revertSpawn(st, sp) {
  const task = st.tasks[sp.taskId];
  if (!task || task.status !== 'spawning') return;
  task.attempts = Math.max(0, (task.attempts || 0) - 1); // no agent ran, so it doesn't count
  if (task.agentIds.length) {
    task.status = 'replacement_pending';
    S.addPending(st, task.id);
  } else {
    task.status = 'cancelled';
    task.result = 'Agent did not start (call refused or failed).';
  }
  task.updatedAt = iso();
}

// ---------- handlers ----------
function onSessionStart(c) {
  const src = c.input.source || 'startup';
  let text = null;
  const st = S.mutateState(c.dir, c.root, (st) => {
    // Sessions that went quiet without SessionEnd were interrupted.
    for (const s of Object.values(st.sessions)) {
      if (s.id !== c.sid && s.status === 'active' && !sessionAlive(s)) endSession(st, c, s, 'interrupted');
    }
    // Agents whose session is gone cannot still be running.
    for (const a of Object.values(st.agents)) {
      const s = st.sessions[a.sessionId];
      if (a.sessionId !== c.sid && S.ACTIVE_AGENT.has(a.status) && (!s || s.status !== 'active')) interruptAgent(st, c, a, 'its session ended');
    }
    cleanupStaleSpawns(st);
    const sess = S.session(st, c.sid);
    sess.source = src;
    sess.status = 'active';
    sess.transcriptPath = c.input.transcript_path || sess.transcriptPath;
    touchMain(st, c);
    if (src === 'compact') {
      sess.levelNotified = 'ok';
      measureMain(st, c);
      event(c, 'compacted', { session: c.sid, pctAfter: sess.context && sess.context.percent });
      text = compactSummary(st);
    } else if ((src === 'startup' || src === 'clear') && c.cfg.recovery.enabled) {
      text = buildRecovery(st, c);
    }
    S.prune(st, c.dir);
  });
  H.writeProjectState(c.dir, st);
  return ctxOut('SessionStart', text);
}

function outstandingLines(st, max = 12) {
  const out = Object.values(st.tasks).filter(S.isOutstanding);
  const lines = out.slice(0, max).map((t) => `- ${t.id} [${t.status}] ${trunc(t.title, 80)}${t.briefPath ? ` — brief: ${t.briefPath}` : ''}`);
  if (out.length > max) lines.push(`- … ${out.length - max} more in project-state.md`);
  return { out, lines };
}

function buildRecovery(st, c) {
  const m = st.master;
  const { out, lines } = outstandingLines(st);
  const active = Object.values(st.agents).filter((a) => S.ACTIVE_AGENT.has(a.status));
  const head = `[Claude Orchestrator — fresh-session recovery for project "${st.project.name}" (${st.project.root})]`;
  const report = [
    'Before anything else, give the user a short recovery report: (1) recovery successful, partial or unsuccessful, (2) previous project status, (3) outstanding tasks, (4) active agents, if any, (5) the first actions you intend to take. Then continue with what the user asks; if they say "continue", resume the outstanding tasks.',
    'Verify work marked completed before building on it, and do not repeat it. Relaunch an outstanding task with ONE Agent call whose prompt begins with its marker, e.g. "[orch-task:T-0001] Continue this task." — the orchestrator supplies the brief and blocks duplicates.',
  ];
  if (m && !m.consumedBy) {
    const ownerAlive = m.sessionId && st.sessions[m.sessionId] && st.sessions[m.sessionId].status === 'active' && m.sessionId !== c.sid;
    if (m.state === 'ready' || !ownerAlive) {
      if (m.state !== 'ready') {
        m.auto = !H.notesFilled(m.notesPath);
        m.state = 'ready';
      }
      H.composeMaster(c.dir, st);
      let doc = '';
      try {
        doc = require('fs').readFileSync(m.path, 'utf8');
      } catch (e) {
        st.recovery = { status: 'failed', at: iso(), sessionId: c.sid, reason: 'master handoff file missing: ' + m.path };
        return [head, `Recovery UNSUCCESSFUL: the master handoff file ${m.path} is missing.`, 'Outstanding tasks from state:', ...lines, ...report].join('\n');
      }
      const max = c.cfg.recovery.maxInjectChars;
      m.consumedBy = c.sid;
      m.consumedAt = iso();
      st.recovery = { status: 'recovered', at: iso(), sessionId: c.sid, masterId: m.id, path: m.path, outstanding: out.length, auto: !!m.auto };
      event(c, 'recovered', { master: m.id, session: c.sid, outstanding: out.length });
      return [
        head,
        `Recovery source: master handoff ${m.id} (${m.notesFilled ? 'notes written by the previous main agent' : 'automatic checkpoint; the previous main agent did not write notes'}) — ${m.path}`,
        active.length ? `Agents still marked active: ${active.map((a) => a.id + ' on ' + a.taskId).join(', ')}` : 'Agents still active: none.',
        '--- MASTER HANDOFF ---',
        doc.length > max ? doc.slice(0, max) + `\n… (truncated; read the full file at ${m.path})` : doc,
        '--- END MASTER HANDOFF ---',
        ...report,
      ].join('\n');
    }
  }
  if (out.length && c.cfg.recovery.remindOutstandingTasks) {
    st.recovery = { status: 'partial', at: iso(), sessionId: c.sid, reason: 'no unconsumed master handoff', outstanding: out.length };
    return [head, 'No new master handoff (the last one was already used, or none was written). Outstanding tasks from orchestrator state:', ...lines, `Full state: ${path.join(c.dir, 'project-state.md')}`, ...report].join('\n');
  }
  st.recovery = { status: 'none', at: iso(), sessionId: c.sid };
  return null;
}

function compactSummary(st) {
  const { out, lines } = outstandingLines(st, 8);
  if (!out.length && !st.pendingReplacements.length && !st.master) return null;
  const snap = st.lastCompaction && st.lastCompaction.snapshot;
  return [
    '[Claude Orchestrator] Context was compacted. Orchestrator state for this project:',
    snap ? `Full pre-compaction snapshot (tasks, handoffs, files): ${snap}` : '',
    out.length ? 'Outstanding tasks:' : 'No outstanding tasks.',
    ...lines,
    st.pendingReplacements.length ? `Waiting for replacement agents: ${st.pendingReplacements.join(', ')}` : '',
    st.master && !st.master.consumedBy ? `Master handoff ${st.master.id}: ${st.master.state} (notes: ${st.master.notesPath})` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * Model/effort recommendation for the main agent. A running session's model
 * cannot be changed by a hook, so this is only recorded (sidebar) and, when the
 * gap is large, shown to the user once as a systemMessage (no model tokens).
 */
function mainPick(st, c, sess) {
  const pc = PK.pickerConfig(c.cfg, c.root);
  if (!pc.recommendForMain) return null;
  const prompt = String(c.input.prompt || '');
  if (!prompt.trim() || prompt.trim().startsWith('/')) return null;
  const ctx = sess.context || {};
  const current = { model: ctx.model || null, effort: ctx.effort || null };
  const prev = sess.pick;
  // Same prompt text again: keep the cached decision (no reclassification).
  if (prev && prev.hash === PK.classify(prompt).hash) return null;
  const rec = PK.recommendForMain({ cfg: c.cfg, root: c.root, prompt, current });
  sess.pick = rec;
  st.picker = st.picker || { decisions: [] };
  st.picker.main = { ...rec, sessionId: c.sid };
  if (!pc.notifyMainMismatch || rec.status !== 'recommended' || rec.gap == null) return null;
  const big = Math.abs(rec.gap) >= 2 || (rec.tier === 3 && rec.gap < 0);
  const key = rec.model + '/' + rec.tierName;
  if (!big || (sess.pickNotified || []).includes(key)) return null;
  sess.pickNotified = (sess.pickNotified || []).concat(key).slice(-10);
  const curTxt = `${current.model || 'unknown model'}${current.effort ? ' · ' + current.effort : ''}`;
  return `Claude Orchestrator: this looks like a ${rec.tierName} task (${rec.signals.slice(0, 3).join(', ')}). Recommended: ${rec.model}${rec.effort ? ' · ' + rec.effort + ' effort' : ''} (current: ${curTxt}). Claude Code cannot switch a running session automatically: use /model ${rec.model}${rec.effort ? ' and /effort ' + rec.effort : ''}, or "Apply to new sessions" in the sidebar.`;
}

function onUserPromptSubmit(c) {
  let msgs = [];
  let sys = null;
  S.mutateState(c.dir, c.root, (st) => {
    const sess = touchMain(st, c);
    measureMain(st, c);
    try {
      sys = mainPick(st, c, sess);
    } catch (e) {
      sys = null;
    }
    msgs = mainNotices(st, c, sess, 'prompt');
    if (st.pendingReplacements.length && c.cfg.subagents.autoReplace && M.levelRank(sess.level) < M.levelRank('prepare')) {
      const due = st.pendingReplacements.filter((id) => !st.replacementReminded[id] || minutesSince(st.replacementReminded[id]) > 60);
      if (due.length) {
        msgs.push(replacementText(st, st.pendingReplacements));
        for (const id of st.pendingReplacements) st.replacementReminded[id] = iso();
      }
    }
  });
  const out = ctxOut('UserPromptSubmit', msgs);
  if (!sys) return out;
  return { ...(out || {}), systemMessage: sys };
}

function onPreToolUse(c) {
  const tool = c.input.tool_name;
  const isSub = !!c.input.agent_id;
  if (AGENT_TOOLS.has(tool)) return spawnGate(c, isSub);
  if (!isSub) return null; // main-agent tools: no work, no state I/O
  return subagentGate(c, tool);
}

function allowedWhileGated(c, a, tool) {
  const ti = c.input.tool_input || {};
  if (WRITE_TOOLS.has(tool)) return P.samePath(ti.file_path || ti.notebook_path, a.handoffPath);
  if (READONLY_TOOLS.has(tool)) {
    a.readsAfterGate = (a.readsAfterGate || 0) + 1;
    return a.readsAfterGate <= c.cfg.subagents.readOnlyCallsAfterCheckpoint;
  }
  return false;
}

function subagentGate(c, tool) {
  let decision = null;
  S.mutateState(c.dir, c.root, (st) => {
    const a = ensureAgent(st, c, c.input.agent_id, c.input.agent_type);
    a.lastActivity = iso();
    a.toolCalls = (a.toolCalls || 0) + 1;
    a.lastTool = tool;
    measureAgent(c, a);
    if (a.gate) {
      if (!allowedWhileGated(c, a, tool)) decision = deny(H.checkpointReason(a));
      return;
    }
    if (!['running'].includes(a.status)) return;
    const s = c.cfg.subagents;
    const runMin = minutesSince(a.startedAt);
    const pct = a.context && a.context.percent;
    let reason = null;
    // A limit below the agent's own starting context can never be met: only runtime applies.
    const ctxLimitActive = a.baselinePercent == null || a.baselinePercent < s.contextHandoffPercent;
    if (!ctxLimitActive && !a.baselineWarned) {
      a.baselineWarned = true;
      event(c, 'threshold-below-baseline', { agent: a.id, baseline: a.baselinePercent, limit: s.contextHandoffPercent });
    }
    if (ctxLimitActive && pct != null && pct >= s.contextHandoffPercent) reason = `context ${fmtPct(a.context)} reached the ${s.contextHandoffPercent}% handoff limit`;
    else if (runMin >= s.runtimeLimitMinutes) reason = `runtime ${Math.floor(runMin)} min reached the ${s.runtimeLimitMinutes} min limit`;
    if (reason) {
      a.gate = { reason, at: iso(), percent: pct, runtimeMin: round1(runMin), kind: pct != null && pct >= s.contextHandoffPercent ? 'context' : 'runtime' };
      a.status = 'handoff_required';
      const task = st.tasks[a.taskId];
      if (task) {
        task.status = 'handoff_required';
        task.updatedAt = iso();
      }
      event(c, 'checkpoint', { agent: a.id, task: a.taskId, reason, pct, runtimeMin: round1(runMin) });
      if (WRITE_TOOLS.has(tool) && allowedWhileGated(c, a, tool)) return;
      decision = deny(H.checkpointReason(a));
      return;
    }
    if (pct != null && pct >= s.contextWarningPercent && !a.warned) {
      a.warned = true;
      a.warnPending = true;
      event(c, 'agent-warning', { agent: a.id, pct });
    }
  });
  return decision;
}

function promptHash(p) {
  return crypto.createHash('sha1').update(String(p).replace(/\s+/g, ' ').trim()).digest('hex').slice(0, 16);
}

function spawnGate(c, isSub) {
  const ti = c.input.tool_input || {};
  const prompt = String(ti.prompt || '');
  let decision = null;
  let updatedInput = null;
  S.mutateState(c.dir, c.root, (st) => {
    cleanupStaleSpawns(st);
    if (isSub) {
      const a = st.agents[c.input.agent_id];
      if (a && a.gate) {
        decision = deny(H.checkpointReason(a));
        return;
      }
    }
    const force = prompt.includes(FORCE);
    const sess = st.sessions[c.sid];
    if (!force && sess && M.levelRank(sess.level) >= M.levelRank('prepare')) {
      const notes = st.master ? st.master.notesPath : '(see orchestrator instructions)';
      decision = deny(
        `[Claude Orchestrator] New subagent work is paused: main-agent context is ${fmtPct(sess.context)} (prepare-handoff threshold ${c.cfg.mainAgent.prepareHandoffPercent}%). Write the master handoff notes to ${notes} instead. Only if the user explicitly asked for this agent, include ${FORCE} in the prompt.`
      );
      return;
    }
    const mk = MARK_RE.exec(prompt);
    let task;
    if (mk) {
      const id = mk[1].toUpperCase();
      task = st.tasks[id];
      if (!task) {
        const ids = Object.values(st.tasks).filter(S.isOutstanding).map((t) => t.id);
        decision = deny(`[Claude Orchestrator] Unknown task ${id} in this project. Outstanding tasks: ${ids.join(', ') || 'none'}.`);
        return;
      }
      if (task.status === 'needs_attention' && !force) {
        decision = deny(`[Claude Orchestrator] Task ${id} already used ${task.attempts} agents and needs the user's attention. Ask the user; only if they want another attempt, include ${FORCE} in the prompt.`);
        return;
      }
      if (task.status === 'completed' || task.status === 'cancelled') {
        decision = deny(`[Claude Orchestrator] Task ${id} is already ${task.status}${task.result ? ': ' + trunc(task.result, 300) : ''}. Do not repeat it.`);
        return;
      }
      const busy = S.activeAgentFor(st, task);
      if (busy || st.pendingSpawns.some((s) => s.taskId === id)) {
        decision = deny(`[Claude Orchestrator] Task ${id} already has an agent ${busy ? `(${busy.id}, ${busy.status})` : 'starting'}. Do not launch a duplicate.`);
        return;
      }
    } else {
      const h = promptHash(prompt);
      const dup = !force && Object.values(st.tasks).find((t) => t.promptHash === h && S.isOutstanding(t) && (S.activeAgentFor(st, t) || st.pendingSpawns.some((s) => s.taskId === t.id)));
      if (dup) {
        decision = deny(`[Claude Orchestrator] Duplicate: task ${dup.id} with an identical prompt is already running. If a second copy is really intended, include ${FORCE} in the prompt.`);
        return;
      }
      const dm = DEPS_RE.exec(prompt);
      task = S.newTask(st, {
        title: ti.description || firstLine(prompt),
        prompt,
        promptHash: h,
        subagentType: ti.subagent_type,
        parent: isSub ? c.input.agent_id : 'main',
        deps: dm ? dm[1].split(/[\s,]+/).filter(Boolean).map((x) => x.toUpperCase()) : [],
      });
    }
    const isReplacement = !!mk && task.agentIds.length > 0;
    let pick = null;
    try {
      pick = PK.decideForAgent({ cfg: c.cfg, root: c.root, ti, task, st, isReplacement });
    } catch (e) {
      pick = null; // the picker must never block an agent launch
    }
    if (pick) {
      const r = pick.record;
      if (!task.pick || task.pick.tier == null) task.pick = { tier: r.tier, tierName: r.tierName, signals: r.signals, hash: r.hash };
      task.pick.model = r.model;
      task.pick.effort = r.effort;
      st.picker = st.picker || { decisions: [] };
      st.picker.decisions.push({ ...r, attempt: (task.attempts || 0) + 1, title: trunc(task.title, 80) });
      if (st.picker.decisions.length > 40) st.picker.decisions = st.picker.decisions.slice(-40);
      if (pick.apply) updatedInput = { ...ti, ...pick.updated };
      event(c, 'model-pick', { task: task.id, tier: r.tierName, model: r.model, effort: r.effort, status: r.status, source: r.source });
    }
    task.status = 'spawning';
    task.attempts = (task.attempts || 0) + 1;
    task.updatedAt = iso();
    st.pendingReplacements = st.pendingReplacements.filter((x) => x !== task.id);
    st.pendingSpawns.push({
      pick: pick ? pick.record : null,
      toolUseId: c.input.tool_use_id || null,
      taskId: task.id,
      subagentType: ti.subagent_type || 'general-purpose',
      description: ti.description || '',
      at: iso(),
      parent: isSub ? c.input.agent_id : 'main',
      background: !!ti.run_in_background,
    });
  });
  if (decision) return decision;
  // Supported mechanism (verified live on Claude Code 2.1.339): updatedInput without a
  // permissionDecision changes the Agent call's model/effort and leaves permission
  // handling to Claude Code.
  return updatedInput ? { hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput } } : null;
}

function onSubagentStart(c) {
  let text = null;
  const id = c.input.agent_id;
  S.mutateState(c.dir, c.root, (st) => {
    if (st.agents[id] && st.agents[id].taskId && st.tasks[st.agents[id].taskId] && !st.tasks[st.agents[id].taskId].untracked) return false;
    const meta = T.subagentMeta(c.input, id);
    let idx = -1;
    if (meta && meta.toolUseId) idx = st.pendingSpawns.findIndex((s) => s.toolUseId === meta.toolUseId);
    if (idx < 0) idx = st.pendingSpawns.findIndex((s) => s.subagentType === c.input.agent_type);
    if (idx < 0 && st.pendingSpawns.length === 1) idx = 0;
    let task = null;
    let parent = 'main';
    let pick = null;
    if (idx >= 0) {
      const sp = st.pendingSpawns.splice(idx, 1)[0];
      task = st.tasks[sp.taskId];
      parent = sp.parent;
      pick = sp.pick ? { ...sp.pick } : null;
    }
    if (!task) task = S.newTask(st, { title: (meta && meta.description) || `${c.input.agent_type || 'agent'} (not launched through a tracked Agent call)`, untracked: true });
    const prevId = task.agentIds.length ? task.agentIds[task.agentIds.length - 1] : null;
    const a = newAgentRecord(c, id, c.input.agent_type, task);
    a.parent = parent;
    require('./store').ensureDir(path.dirname(a.handoffPath));
    a.description = (meta && meta.description) || task.title;
    a.replacementOf = prevId;
    // What Claude Code says it launched the agent with (.meta.json).
    a.launch = meta && (meta.model || meta.effort) ? { model: meta.model || null, effort: meta.effort || null } : null;
    if (pick) {
      if (pick.status === 'requested' && a.launch) {
        const okModel = !pick.model || a.launch.model === pick.model;
        const okEffort = !pick.effort || !a.launch.effort || a.launch.effort === pick.effort;
        pick.status = okModel && okEffort ? 'applied' : 'mismatch';
        if (!okModel || !okEffort) pick.reasons = (pick.reasons || []).concat(`Claude Code launched it with ${a.launch.model || 'inherited model'}/${a.launch.effort || 'default effort'}`);
      }
      a.pick = pick;
      const d = st.picker && st.picker.decisions.slice().reverse().find((x) => x.taskId === task.id && !x.agentId);
      if (d) {
        d.agentId = id;
        d.status = pick.status;
      }
    }
    st.agents[id] = a;
    if (prevId && st.agents[prevId]) st.agents[prevId].replacedBy = id;
    for (const h of st.handoffs) {
      if (h.taskId === task.id && h.status === 'pending-replacement') {
        h.status = 'replacement-started';
        h.toAgent = id;
      }
    }
    task.status = 'active';
    task.currentAgent = id;
    task.agentIds.push(id);
    task.updatedAt = iso();
    st.pendingReplacements = st.pendingReplacements.filter((x) => x !== task.id);
    if (parent !== 'main') st.links.push({ from: parent, to: id, kind: 'spawned', at: iso() });
    const briefPath = prevId || task.handoffs.length ? task.briefPath || H.writeBrief(c.dir, st, task) : null;
    text = H.protocolText({ agent: a, task, cfg: c.cfg, briefPath });
    event(c, 'agent-start', { agent: id, task: task.id, replacementOf: prevId });
  });
  return ctxOut('SubagentStart', text);
}

function onPostToolUse(c) {
  const tool = c.input.tool_name;
  const ti = c.input.tool_input || {};
  const isSub = !!c.input.agent_id;
  const fileTool = WRITE_TOOLS.has(tool);
  if (isSub && !fileTool && tool !== 'TodoWrite' && tool !== 'SendMessage') {
    // Cheap path: only touch state if a warning is waiting for this agent.
    const st0 = S.readStateOnly(c.dir, c.root);
    const a0 = st0 && st0.agents[c.input.agent_id];
    if (!a0 || !a0.warnPending) return null;
  }
  let msgs = [];
  const st = S.mutateState(c.dir, c.root, (st) => {
    const file = ti.file_path || ti.notebook_path;
    if (tool === 'SendMessage' && ti.to) st.links.push({ from: isSub ? c.input.agent_id : 'main', to: String(ti.to), kind: 'message', at: iso() });
    if (isSub) {
      const a = ensureAgent(st, c, c.input.agent_id, c.input.agent_type);
      if (fileTool && file) {
        if (P.samePath(file, a.handoffPath)) a.handoffWritten = true;
        else {
          S.addFile(a.files, file, 100);
          S.addFile(st.files, file);
        }
      }
      if (tool === 'TodoWrite' && Array.isArray(ti.todos)) a.progress = progressOf(ti.todos);
      if (a.warnPending) {
        a.warnPending = false;
        msgs.push(`[Claude Orchestrator] Your context is ${fmtPct(a.context)} (warning threshold ${c.cfg.subagents.contextWarningPercent}%; checkpoint at ${c.cfg.subagents.contextHandoffPercent}%). Keep the remaining work focused and avoid large reads.`);
      }
      return;
    }
    const sess = touchMain(st, c);
    sess.toolCalls = (sess.toolCalls || 0) + 1;
    if (fileTool && file) {
      if (st.master && P.samePath(file, st.master.notesPath)) refreshMaster(st, c);
      else S.addFile(st.files, file);
    }
    if (tool === 'TodoWrite' && Array.isArray(ti.todos)) sess.progress = progressOf(ti.todos);
    if (AGENT_TOOLS.has(tool)) {
      const resp = c.input.tool_response || {};
      const sp = st.pendingSpawns.find((s) => s.toolUseId && s.toolUseId === c.input.tool_use_id);
      if (sp && !resp.agentId) {
        noteModelFailure(c, sp, JSON.stringify(resp));
        st.pendingSpawns = st.pendingSpawns.filter((s) => s !== sp);
        revertSpawn(st, sp);
      }
    }
    measureMain(st, c);
    msgs = mainNotices(st, c, sess, 'tool');
    if (AGENT_TOOLS.has(tool) && st.pendingReplacements.length && c.cfg.subagents.autoReplace && M.levelRank(sess.level) < M.levelRank('prepare')) {
      msgs.push(replacementText(st, st.pendingReplacements));
      for (const id of st.pendingReplacements) st.replacementReminded[id] = iso();
    }
  });
  if (!isSub && AGENT_TOOLS.has(tool)) H.writeProjectState(c.dir, st);
  return ctxOut('PostToolUse', msgs);
}

function progressOf(todos) {
  const total = todos.length;
  const done = todos.filter((t) => t && t.status === 'completed').length;
  return total ? { done, total, percent: Math.round((100 * done) / total) } : null;
}

function onSubagentStop(c) {
  let decision = null;
  const st = S.mutateState(c.dir, c.root, (st) => {
    const a = ensureAgent(st, c, c.input.agent_id, c.input.agent_type);
    if (c.input.agent_transcript_path) a.transcriptPath = c.input.agent_transcript_path;
    if (!a.launch) {
      // Claude Code completes .meta.json after SubagentStart; read what it launched the agent with.
      const meta = T.subagentMeta(c.input, a.id);
      if (meta && (meta.model || meta.effort)) a.launch = { model: meta.model || null, effort: meta.effort || null };
    }
    a.measuredSize = null;
    measureAgent(c, a);
    a.lastMessage = trunc(c.input.last_assistant_message || '', 3000) || a.lastMessage;
    a.lastActivity = iso();
    const task = st.tasks[a.taskId];
    if (a.gate) {
      let written = H.fileHasContent(a.handoffPath, 80);
      if (!written && H.looksLikeHandoff(c.input.last_assistant_message)) {
        H.saveAgentHandoff(a, task, c.input.last_assistant_message);
        written = true;
      }
      if (!written && !c.input.stop_hook_active && !a.stopBlocked) {
        a.stopBlocked = true;
        decision = { decision: 'block', reason: H.checkpointReason(a) };
        return;
      }
      if (!written) H.writeAutoHandoff(c.dir, st, a, task, 'the agent reached its checkpoint but its final reply was not a handoff');
      a.status = 'handed_off';
      a.endedAt = iso();
      if (task) {
        H.recordHandoff(st, { kind: 'subagent', taskId: task.id, fromAgent: a.id, reason: a.gate.reason, path: a.handoffPath, auto: !!a.autoHandoff, contextPercent: a.context && a.context.percent });
        task.currentAgent = null;
        task.updatedAt = iso();
        H.writeBrief(c.dir, st, task);
        replaceOrStop(st, c, task, 'replacement_pending');
      }
      event(c, 'handoff', { agent: a.id, task: a.taskId, auto: !!a.autoHandoff, pct: a.context && a.context.percent });
    } else {
      a.status = 'completed';
      a.endedAt = iso();
      if (task && task.currentAgent === a.id) {
        task.status = 'completed';
        task.result = trunc(a.lastMessage || 'Finished (no final message).', 1500);
        task.completedAt = iso();
        task.currentAgent = null;
        task.updatedAt = iso();
        task.needsVerification = task.handoffs.length > 0;
        for (const h of st.handoffs) if (h.taskId === task.id && h.status !== 'completed') h.status = 'completed';
      }
      event(c, 'agent-complete', { agent: a.id, task: a.taskId, pct: a.context && a.context.percent });
    }
    if (st.master && !st.master.consumedBy) refreshMaster(st, c);
  });
  H.writeProjectState(c.dir, st);
  return decision;
}

function onStop(c) {
  let out = null;
  const st = S.mutateState(c.dir, c.root, (st) => {
    const sess = touchMain(st, c);
    measureMain(st, c);
    const bg = c.input.background_tasks;
    sess.backgroundTasks = Array.isArray(bg) ? bg.length : null;
    if (Array.isArray(bg)) {
      const blob = JSON.stringify(bg);
      for (const a of Object.values(st.agents)) if (a.sessionId === c.sid && a.status === 'running') a.seenRunning = blob.includes(a.id);
    }
    const notices = mainNotices(st, c, sess, 'stop');
    if (st.master && !st.master.consumedBy) {
      const notes = H.extractNotes(c.input.last_assistant_message);
      if (notes) require('./store').writeTextAtomic(st.master.notesPath, notes + '\n');
      refreshMaster(st, c);
    }
    const m = st.master;
    const sys = [];
    if (m && !m.consumedBy && m.state === 'ready' && !m.announced && m.sessionId === c.sid) {
      const active = Object.values(st.agents).filter((a) => S.ACTIVE_AGENT.has(a.status)).length;
      if (!active) {
        m.announced = true;
        sys.push(`Claude Orchestrator: master handoff ready (${m.path}). You can start a fresh Claude Code session; it will recover this project automatically.`);
      }
    }
    if (c.input.stop_hook_active) {
      if (sys.length) out = { systemMessage: sys.join('\n') };
      return;
    }
    let reason = null;
    const lvHigh = M.levelRank(sess.level) >= M.levelRank('prepare');
    if (lvHigh && m && !m.consumedBy && !H.notesFilled(m.notesPath) && sess.stopBlockedLevel !== sess.level) {
      sess.stopBlockedLevel = sess.level;
      reason = notices.length ? notices.join('\n\n') : prepareText(c, st, sess, m);
    } else if (!lvHigh && st.pendingReplacements.length && c.cfg.subagents.autoReplace) {
      const fresh = st.pendingReplacements.filter((id) => !st.replacementBlocked[id]);
      if (fresh.length) {
        for (const id of fresh) st.replacementBlocked[id] = iso();
        reason = replacementText(st, st.pendingReplacements);
      }
    }
    if (reason || sys.length) out = { ...(reason ? { decision: 'block', reason } : {}), ...(sys.length ? { systemMessage: sys.join('\n') } : {}) };
  });
  H.writeProjectState(c.dir, st);
  return out;
}

function onPreCompact(c) {
  const st = S.mutateState(c.dir, c.root, (st) => {
    const sess = touchMain(st, c);
    measureMain(st, c);
    event(c, 'compacting', { session: c.sid, pctBefore: sess.context && sess.context.percent, trigger: c.input.trigger || null });
    if (st.master && !st.master.consumedBy) refreshMaster(st, c);
    // Compaction keeps the session but drops detail: save the state facts to a
    // file the compacted session is pointed at (SessionStart source=compact).
    const snap = path.join(c.dir, 'handoffs', 'compact-snapshot.md');
    try {
      require('./store').ensureDir(path.dirname(snap));
      require('./store').writeTextAtomic(
        snap,
        [`# Compaction snapshot — ${st.project.name}`, '', `Written ${iso()} just before Claude Code ${c.input.trigger || 'auto'}-compacted session ${c.sid}, at ${fmtPct(sess.context)} context.`, '', H.renderFacts(st), ''].join('\n')
      );
      st.lastCompaction = { at: iso(), sessionId: c.sid, trigger: c.input.trigger || null, pctBefore: sess.context && sess.context.percent, tokensBefore: sess.context && sess.context.tokens, snapshot: snap };
    } catch (e) {
      st.lastCompaction = { at: iso(), sessionId: c.sid, error: String(e.message || e) };
    }
  });
  H.writeProjectState(c.dir, st);
  return null;
}

const MODEL_ERR_RE = /\bmodel\b[\s\S]{0,120}\b(not available|unavailable|not found|invalid|not allowed|access|denied|not supported|overloaded|rate.?limit)|\b(not available|unavailable|not allowed|not supported|rate.?limit|overloaded)\b[\s\S]{0,80}\bmodel\b/i;
/** If an Agent launch failed because of its model, remember that (24 h) so the picker falls back. */
function noteModelFailure(c, sp, errText) {
  const p = sp && sp.pick;
  if (!p || !p.model || !MODEL_ERR_RE.test(errText || '')) return;
  PK.markUnavailable(p.model, trunc(String(errText), 200));
  event(c, 'model-unavailable', { model: p.model, task: sp.taskId });
}

function onPostToolUseFailure(c) {
  if (!AGENT_TOOLS.has(c.input.tool_name)) return null;
  S.mutateState(c.dir, c.root, (st) => {
    const sp = st.pendingSpawns.find((s) => s.toolUseId && s.toolUseId === c.input.tool_use_id);
    if (!sp) return false;
    noteModelFailure(c, sp, c.input.error || JSON.stringify(c.input.tool_response || ''));
    st.pendingSpawns = st.pendingSpawns.filter((s) => s !== sp);
    revertSpawn(st, sp);
  });
  return null;
}

function onSessionEnd(c) {
  const st = S.mutateState(c.dir, c.root, (st) => {
    const sess = S.session(st, c.sid);
    endSession(st, c, sess, 'ended');
    sess.endReason = c.input.reason || null;
  });
  H.writeProjectState(c.dir, st);
  return null;
}

const HANDLERS = {
  SessionStart: onSessionStart,
  UserPromptSubmit: onUserPromptSubmit,
  PreToolUse: onPreToolUse,
  PostToolUse: onPostToolUse,
  PostToolUseFailure: onPostToolUseFailure,
  SubagentStart: onSubagentStart,
  SubagentStop: onSubagentStop,
  Stop: onStop,
  PreCompact: onPreCompact,
  SessionEnd: onSessionEnd,
};

module.exports = { HANDLERS, promptHash, MARK_RE };
