'use strict';
// Per-project orchestration state: <project>/.claude/orchestrator/state.json.
// Every change is a locked read-modify-write with an atomic replace and a .bak.
const fs = require('fs');
const path = require('path');
const { readJson, writeJsonAtomic, withLock, ensureDir, appendLine } = require('./store');
const { now, iso } = require('./util');

const VERSION = 1;
const OUTSTANDING_EXCLUDE = new Set(['completed', 'cancelled']);
const isOutstanding = (task) => task && !OUTSTANDING_EXCLUDE.has(task.status);
const ACTIVE_AGENT = new Set(['running', 'handoff_required']);

function emptyState(root) {
  return {
    version: VERSION,
    project: { root, name: path.basename(root) || root },
    createdAt: iso(),
    updatedAt: iso(),
    lastSessionId: null,
    sessions: {},
    agents: {},
    tasks: {},
    handoffs: [],
    pendingSpawns: [],
    pendingReplacements: [],
    replacementReminded: {},
    replacementBlocked: {},
    files: [],
    links: [],
    master: null,
    recovery: { status: 'none', at: null },
    counters: { task: 0, handoff: 0, master: 0 },
  };
}

function statePath(dir) {
  return path.join(dir, 'state.json');
}

/** Load state; a corrupt file is preserved as state.corrupt-<ts>.json and .bak is used. */
function loadState(dir, root) {
  const file = statePath(dir);
  const r = readJson(file);
  if (r.error && r.exists) {
    try {
      fs.copyFileSync(file, path.join(dir, `state.corrupt-${Date.now()}.json`));
    } catch (e) {
      /* ignore */
    }
    appendLine(path.join(dir, 'logs', 'engine.log'), { t: iso(), level: 'warn', msg: `state.json unreadable (${r.error}); ${r.recovered ? 'restored from .bak' : 'started fresh'}` }, 512 * 1024);
  }
  const st = r.data && typeof r.data === 'object' ? r.data : emptyState(root);
  const base = emptyState(root);
  for (const k of Object.keys(base)) if (st[k] == null) st[k] = base[k];
  st.project.root = root;
  return st;
}

function ensureProjectDir(dir) {
  ensureDir(dir);
  const gi = path.join(dir, '.gitignore');
  // Keep orchestration files out of the project's git without editing its .gitignore.
  if (!fs.existsSync(gi)) fs.writeFileSync(gi, '# Claude Orchestrator local state\n*\n');
}

/**
 * Locked read-modify-write. fn(state) mutates in place; return false to skip the write.
 * Returns the state after the change.
 */
function mutateState(dir, root, fn) {
  ensureProjectDir(dir);
  return withLock(path.join(dir, 'state.lock'), () => {
    const st = loadState(dir, root);
    const res = fn(st);
    if (res !== false) {
      st.updatedAt = iso();
      writeJsonAtomic(statePath(dir), st);
    }
    return st;
  });
}

function readStateOnly(dir, root) {
  if (!fs.existsSync(statePath(dir))) return null;
  return loadState(dir, root);
}

function nextId(st, kind, prefix) {
  st.counters[kind] = (st.counters[kind] || 0) + 1;
  return `${prefix}-${String(st.counters[kind]).padStart(4, '0')}`;
}

function newTask(st, { title, prompt, promptHash, subagentType, parent, deps, untracked }) {
  const id = nextId(st, 'task', 'T');
  const t = iso();
  st.tasks[id] = {
    id,
    title: title || id,
    prompt: prompt ? String(prompt).slice(0, 6000) : '',
    promptHash: promptHash || null,
    subagentType: subagentType || null,
    parent: parent || 'main',
    dependsOn: deps || [],
    status: 'pending',
    attempts: 0,
    agentIds: [],
    currentAgent: null,
    handoffs: [],
    result: null,
    needsVerification: false,
    untracked: !!untracked,
    createdAt: t,
    updatedAt: t,
  };
  return st.tasks[id];
}

function activeAgentFor(st, task) {
  const a = task.currentAgent && st.agents[task.currentAgent];
  return a && ACTIVE_AGENT.has(a.status) ? a : null;
}

function addPending(st, taskId) {
  if (!st.pendingReplacements.includes(taskId)) st.pendingReplacements.push(taskId);
}

function addFile(list, file, cap = 300) {
  if (!file) return;
  const i = list.indexOf(file);
  if (i >= 0) list.splice(i, 1);
  list.push(file);
  if (list.length > cap) list.splice(0, list.length - cap);
}

function session(st, sid) {
  if (!sid) return null;
  if (!st.sessions[sid]) {
    st.sessions[sid] = {
      id: sid,
      status: 'active',
      source: null,
      startedAt: iso(),
      lastActivity: iso(),
      endedAt: null,
      transcriptPath: null,
      context: null,
      level: 'unknown',
      levelNotified: 'ok',
      toolCalls: 0,
      backgroundTasks: null,
    };
  }
  return st.sessions[sid];
}

/** Keep state small: drop the oldest finished agents/tasks/sessions beyond fixed caps. */
function prune(st, dir) {
  const archive = [];
  const finishedTasks = Object.values(st.tasks)
    .filter((t) => !isOutstanding(t))
    .sort((a, b) => String(a.updatedAt).localeCompare(String(b.updatedAt)));
  while (finishedTasks.length > 150) {
    const t = finishedTasks.shift();
    archive.push({ task: t, agents: t.agentIds.map((id) => st.agents[id]).filter(Boolean) });
    for (const id of t.agentIds) delete st.agents[id];
    delete st.tasks[t.id];
  }
  const sess = Object.values(st.sessions).sort((a, b) => String(a.lastActivity).localeCompare(String(b.lastActivity)));
  while (sess.length > 40) {
    const s = sess.shift();
    if (s.status === 'active') continue;
    delete st.sessions[s.id];
  }
  if (st.handoffs.length > 300) st.handoffs.splice(0, st.handoffs.length - 300);
  if (st.links.length > 200) st.links.splice(0, st.links.length - 200);
  if (archive.length) {
    appendLine(path.join(dir, 'history', 'archived-tasks.jsonl'), { t: iso(), archived: archive }, 8 * 1024 * 1024);
  }
}

module.exports = {
  VERSION,
  emptyState,
  statePath,
  loadState,
  readStateOnly,
  mutateState,
  ensureProjectDir,
  newTask,
  nextId,
  activeAgentFor,
  addPending,
  addFile,
  session,
  prune,
  isOutstanding,
  ACTIVE_AGENT,
  now,
};
