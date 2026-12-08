// Claude Orchestrator dashboard (webview). Plain JS, no libraries.
// Renders the view model sent by the extension; never talks to Claude.
(function () {
  'use strict';
  const vscode = acquireVsCodeApi();
  const saved = vscode.getState() || {};
  const ui = {
    tab: saved.tab || 'overview',
    filter: saved.filter || 'all',
    brainMode: saved.brainMode || 'network',
    tables: {},
    open: new Set(),
    details: {},
    docs: {},
    openDocs: new Set(),
  };
  let vm = null;
  const app = document.getElementById('app');
  const tip = document.getElementById('tip');

  const persist = () => vscode.setState({ tab: ui.tab, filter: ui.filter, brainMode: ui.brainMode });
  const post = (m) => vscode.postMessage(m);

  // ---------- formatting ----------
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const short = (id) => String(id || '').slice(0, 8);
  function ago(isoOrMs) {
    const t = typeof isoOrMs === 'number' ? isoOrMs : Date.parse(isoOrMs || '');
    if (!Number.isFinite(t)) return '—';
    const s = Math.max(0, (Date.now() - t) / 1000);
    if (s < 60) return `${Math.round(s)}s ago`;
    if (s < 3600) return `${Math.round(s / 60)}m ago`;
    if (s < 86400) return `${Math.round(s / 3600)}h ago`;
    return `${Math.round(s / 86400)}d ago`;
  }
  const mins = (m) => (m == null ? '—' : m < 1 ? '<1 min' : m < 90 ? `${Math.round(m)} min` : `${(m / 60).toFixed(1)} h`);
  const num = (n) => (n == null ? '—' : Number(n).toLocaleString());
  /** Context value: actual "42%", derived "≈42%", unavailable "—" (never 0). */
  function ctxText(c) {
    if (!c || c.percent == null) return '<span class="muted" title="unavailable">—</span>';
    const derived = c.source !== 'actual';
    const title = derived ? `derived: ${num(c.tokens)} tokens ÷ ${num(c.window)} window (${c.windowSource})` : 'actual, reported by Claude Code';
    return `<span title="${esc(title)}">${derived ? '≈' : ''}${Math.round(c.percent)}%</span>`;
  }
  const STATUS = {
    active: ['▶', 'Active'],
    completed: ['✓', 'Completed'],
    waiting: ['⏸', 'Waiting'],
    handoff: ['⇄', 'Handoff required'],
    failed: ['✕', 'Failed'],
  };
  const statusTag = (g) => `<span class="status st-${g}"><span class="dot"></span>${STATUS[g][0]} ${STATUS[g][1]}</span>`;
  function taskStatusGroup(s) {
    if (s === 'active' || s === 'spawning') return 'active';
    if (s === 'completed' || s === 'cancelled') return 'completed';
    if (s === 'handoff_required') return 'handoff';
    if (s === 'needs_attention' || s === 'failed') return 'failed';
    return 'waiting';
  }

  // ---------- shared widgets ----------
  function gauge(pct, marks) {
    const w = 200;
    const x = (v) => Math.max(0, Math.min(100, v)) * (w / 100);
    const fill = pct == null ? '' : `<rect x="0" y="6" width="${x(pct)}" height="6" rx="3" fill="var(--series)"/>`;
    const ticks = (marks || []).map((m) => `<line x1="${x(m)}" x2="${x(m)}" y1="3" y2="15" class="thr"/>`).join('');
    return `<svg class="gauge" viewBox="0 0 ${w} 18" preserveAspectRatio="none" role="img" aria-label="context gauge"><rect x="0" y="6" width="${w}" height="6" rx="3" fill="var(--line)"/>${fill}${ticks}</svg>`;
  }
  const card = (k, v, s) => `<div class="card"><div class="k">${k}</div><div class="v">${v}</div>${s ? `<div class="s">${s}</div>` : ''}</div>`;
  const openBtn = (p, label) => (p ? `<button class="link" data-open="${esc(p)}">${esc(label || 'Open')}</button>` : '');

  // ---------- header ----------
  function header() {
    const p = vm.project || {};
    let pill;
    if (!vm.global.enabled) pill = statusTagRaw('failed', 'Orchestration OFF');
    else if (!p.root) pill = '<span class="muted">No folder</span>';
    else if (!p.managed) pill = `<span class="muted">Not orchestrated (${esc(p.reason)})</span>`;
    else if (!p.enabled) pill = statusTagRaw('waiting', 'Project OFF');
    else pill = statusTagRaw('completed', 'Orchestrated');
    const sel = (vm.roots || []).length > 1
      ? `<select data-select-project>${vm.roots.map((r) => `<option value="${esc(r)}" ${sameP(r, p.root) ? 'selected' : ''}>${esc(r)}</option>`).join('')}</select>`
      : '';
    const tabs = [
      ['overview', 'Overview'],
      ['agents', 'Agents'],
      ['context', 'Context'],
      ['handoffs', 'Handoffs'],
      ...(vm.cfg && vm.cfg.dashboard.brainViewEnabled !== false ? [['brain', 'Brain']] : []),
      ['models', 'Models'],
      ['controls', 'Controls'],
    ];
    if (!tabs.some((t) => t[0] === ui.tab)) ui.tab = 'overview';
    return `<div class="head"><div class="row spread"><div class="title" title="${esc(p.root || '')}">${esc(p.name || 'Claude Orchestrator')}</div>${pill}</div>${sel}
<nav class="tabs" role="tablist">${tabs.map(([k, l]) => `<button role="tab" class="${ui.tab === k ? 'on' : ''}" data-tab="${k}">${l}</button>`).join('')}</nav></div>`;
  }
  const statusTagRaw = (g, label) => `<span class="status st-${g}"><span class="dot"></span>${esc(label)}</span>`;
  const sameP = (a, b) => String(a || '').replace(/[\\/]+$/, '').toLowerCase() === String(b || '').replace(/[\\/]+$/, '').toLowerCase();

  function banners() {
    const out = [];
    const p = vm.project || {};
    if (vm.error) out.push(`<div class="banner bad">Dashboard error: ${esc(vm.error)}</div>`);
    if (!vm.global.enabled) out.push('<div class="banner off"><b>Orchestration is switched off globally.</b> Hooks do nothing: no monitoring, handoffs or recovery. Nothing was deleted. <button class="link" data-cmd="toggleGlobal">Turn on</button></div>');
    else if (p.root && p.managed && !p.enabled) out.push(`<div class="banner off"><b>Orchestration is off for this project</b> (${esc(p.reason)}${p.matched ? `: ${esc(p.matched)}` : ''}). Its state is kept and not read while off. <button class="link" data-cmd="toggleProject">Turn on for this project</button></div>`);
    if (vm.global.hooks && !vm.global.hooks.installed) out.push('<div class="banner">Hooks are <b>not installed</b> in ~/.claude/settings.json, so nothing is monitored yet. See the README (install step needs your approval).</div>');
    if (vm.global.configError) out.push(`<div class="banner bad">Config file unreadable (${esc(vm.global.configError)}); defaults are in use.</div>`);
    if (vm.stateRecovered) out.push('<div class="banner">state.json was unreadable; showing the backup copy.</div>');
    return out.join('');
  }

  // ---------- Overview ----------
  function overview() {
    if (!vm.hasState) return `<div class="empty">No orchestration activity recorded for this project yet. It starts automatically with the next Claude Code session here.</div>`;
    const o = vm.overview;
    const m = o.main;
    const T = vm.cfg.mainAgent;
    const lvl = m ? m.level : 'unknown';
    const lvlTxt = { ok: 'Normal', warning: 'Warning', prepare: 'Prepare handoff', critical: 'Critical', unknown: 'Unknown' }[lvl] || lvl;
    const mainCard = `<div class="card"><div class="row spread"><div class="k">Main agent</div><div class="k">${m ? esc(m.status) : '—'}</div></div>
<div class="v">${ctxText(m && m.context)} <span class="small muted">${esc(lvlTxt)}</span></div>${gauge(m && m.context ? m.context.percent : null, [T.warningPercent, T.prepareHandoffPercent, T.criticalHandoffPercent])}
<div class="s">${m && m.context && m.context.tokens != null ? `${num(m.context.tokens)} of ${num(m.context.window)} tokens · ${num(m.context.window - m.context.tokens)} remaining (${m.context.source === 'actual' ? 'actual' : 'derived'})` : 'Context unavailable until the first model reply is logged.'}</div>
<div class="s">Model ${m && m.model ? `<b>${esc(m.model)}</b>` : '<span class="muted">unknown</span>'} · effort ${m && m.effort ? `<b>${esc(m.effort)}</b>` : '<span class="muted">unknown</span>'} <span class="muted">(from Claude Code's log)</span>${m && m.pick && m.pick.model ? ` · picker: ${pickTag(m.pick.status)} ${esc(m.pick.model)}${m.pick.effort ? '·' + esc(m.pick.effort) : ''} <button class="link" data-tab="models">why</button>` : ''}</div>
<div class="s">Session ${esc(short(m && m.sessionId))} · runtime ${mins(m && m.runtimeMin)} · last activity ${ago(m && m.lastActivity)}${o.otherActiveSessions ? ` · ${o.otherActiveSessions} other active session(s)` : ''}</div></div>`;
    const a = o.agents;
    const handoffCls = o.handoffReadiness.startsWith('ready') ? 'completed' : o.handoffReadiness === 'not needed' ? null : 'handoff';
    const rec = o.recovery || { status: 'none' };
    const recG = { recovered: 'completed', partial: 'waiting', failed: 'failed' }[rec.status];
    return `${mainCard}
<div class="grid" style="margin-top:6px">
${card('Current task', o.currentTask ? esc(o.currentTask).slice(0, 60) : '<span class="muted">none</span>')}
${card('Subagents active', a.active, `${a.completed} completed · ${a.waiting} waiting · ${a.handoff} handoff · ${a.failed} failed`)}
${card('Tasks pending', o.tasks.outstanding, `${o.tasks.completed} of ${o.tasks.total} completed`)}
${card('Project progress', o.progressPercent == null ? '—' : o.progressPercent + '%', 'completed ÷ tracked tasks')}
${card('Handoff readiness', handoffCls ? statusTagRaw(handoffCls, o.handoffReadiness) : esc(o.handoffReadiness), vm.master && !vm.master.consumedBy ? openBtn(vm.master.path, 'Open master handoff') : '')}
${card('Recovery', recG ? statusTagRaw(recG, rec.status) : esc(rec.status), rec.at ? `${ago(rec.at)}${rec.reason ? ' · ' + esc(rec.reason) : ''}` : '')}
</div>
${o.pendingReplacements.length ? `<div class="banner">Waiting for replacement agents: <b>${o.pendingReplacements.map(esc).join(', ')}</b>. The main agent is told to launch one per task.</div>` : ''}
<h2>Outstanding tasks</h2>${taskList(vm.tasks.filter((t) => t.status !== 'completed' && t.status !== 'cancelled'), true)}
<div class="row" style="margin-top:8px"><button class="btn" data-cmd="checkpoint" title="Write the master handoff from the current state now">Write master handoff now</button></div>`;
  }

  function taskList(tasks, actions) {
    if (!tasks.length) return '<div class="empty">None.</div>';
    return `<div class="list">${tasks
      .map((t) => `<div class="item"><div class="row spread"><span><b>${esc(t.id)}</b> ${esc(t.title)}</span>${statusTagRaw(taskStatusGroup(t.status), t.status.replace(/_/g, ' '))}</div>
<div class="row small muted">attempts ${t.attempts} · agents ${t.agentIds.map(short).join(', ') || '—'}${t.dependsOn.length ? ' · depends on ' + t.dependsOn.map(esc).join(', ') : ''}${t.needsVerification ? ' · needs verification' : ''}</div>
${t.result ? `<div class="small">${esc(t.result.slice(0, 200))}</div>` : ''}
${actions ? `<div class="row small">${t.briefPath ? openBtn(t.briefPath, 'Brief') + ' · ' : ''}<button class="link" data-task="complete" data-id="${esc(t.id)}">Mark completed</button> · <button class="link" data-task="cancel" data-id="${esc(t.id)}">Cancel</button></div>` : ''}</div>`)
      .join('')}</div>`;
  }

  // ---------- Agents ----------
  function agents() {
    if (!vm.hasState) return '<div class="empty">No agents recorded yet.</div>';
    const counts = { all: vm.agents.length };
    for (const g of Object.keys(STATUS)) counts[g] = vm.agents.filter((a) => a.group === g).length;
    const chips = [['all', 'All'], ['active', 'Active'], ['completed', 'Completed'], ['waiting', 'Waiting'], ['handoff', 'Handoff required'], ['failed', 'Failed']]
      .map(([k, l]) => `<button class="chip ${ui.filter === k ? 'on' : ''}" data-filter="${k}">${l} ${counts[k]}</button>`)
      .join('');
    const list = vm.agents.filter((a) => ui.filter === 'all' || a.group === ui.filter);
    const S = vm.cfg.subagents;
    return `<div class="row" style="margin:6px 0">${chips}</div>
<div class="small muted">Limits: ${S.runtimeLimitMinutes} min runtime · checkpoint at ${S.contextHandoffPercent}% context (warning ${S.contextWarningPercent}%). ≈ = derived from real token counts and an assumed window.</div>
<div class="list">${list.length ? list.map(agentRow).join('') : '<div class="empty">No agents match this filter.</div>'}</div>`;
  }

  function agentRow(a) {
    const open = ui.open.has(a.id);
    const prog = a.progress ? ` · todo ${a.progress.done}/${a.progress.total}` : '';
    return `<div class="item" id="agent-${esc(a.id)}"><div class="row spread" data-toggle-agent="${esc(a.id)}" role="button" aria-expanded="${open}">
<span>${open ? '▾' : '▸'} <b>${esc(a.name)}</b> <span class="mono muted">${esc(short(a.id))}</span></span>${statusTag(a.group)}</div>
<div class="small">${esc(a.taskId)} · ${esc((a.description || a.taskTitle || '').slice(0, 80))}${a.modelLabel ? ` · <span class="mono">${esc(a.modelLabel)}</span>` : ''}${a.pick ? ' ' + pickTag(a.pick.status) : ''}</div>
<div class="row small muted">context ${ctxText(a.context)} · runtime ${mins(a.runtimeMin)} · started ${ago(a.startedAt)} · last ${ago(a.lastActivity)}${a.lastTool ? ' (' + esc(a.lastTool) + ')' : ''}${prog} · handoff: ${esc(a.handoffStatus)}</div>
${open ? agentDetailHtml(a) : ''}</div>`;
  }

  function agentDetailHtml(a) {
    const d = ui.details[a.id];
    if (!d) return '<div class="detail muted">Loading…</div>';
    const sec = (title, body) => (body ? `<h3>${title}</h3><pre>${esc(body)}</pre>` : '');
    return `<div class="detail">
<div class="kv small"><div>Agent ID</div><div class="mono">${esc(a.id)}</div><div>Status</div><div>${esc(a.status)}${a.gate ? ' — ' + esc(a.gate.reason) : ''}</div>
<div>Started</div><div>${esc(a.startedAt || '—')}</div><div>Context</div><div>${ctxText(a.context)}${a.context && a.context.tokens != null ? ` (${num(a.context.tokens)} tokens; start ${a.baselinePercent ?? '—'}%, peak ${a.peakPercent ?? '—'}%)` : ''}</div>
<div>Model</div><div>${modelLine(a)}</div>
<div>Tool calls</div><div>${a.toolCalls}</div>${a.replacementOf ? `<div>Replaces</div><div class="mono">${esc(a.replacementOf)}</div>` : ''}${a.replacedBy ? `<div>Replaced by</div><div class="mono">${esc(a.replacedBy)}</div>` : ''}</div>
${sec('Original task', d.originalTask)}
${sec('Completed work', d.completed)}
${sec('Outstanding work', d.outstanding)}
${sec('Findings and decisions', d.findings)}
${!d.completed && d.result ? sec('Result', d.result) : ''}
${!d.completed && !d.result && d.lastMessage ? sec('Last message', d.lastMessage) : ''}
<div class="row small">${openBtn(d.handoffPath, 'Open handoff document')}${d.briefPath ? ' · ' + openBtn(d.briefPath, 'Open replacement brief') : ''}</div>
<h3>Modified files</h3>${d.files.length ? `<div class="small">${d.files.map((f) => `<div>${openBtn(f, f)}</div>`).join('')}</div>` : '<div class="small muted">None recorded (Write/Edit only; shell commands are not tracked).</div>'}
</div>`;
  }

  // ---------- Context analytics ----------
  function context() {
    if (!vm.hasState) return '<div class="empty">No measurements yet.</div>';
    const an = vm.analytics;
    if (an.disabled) return '<div class="banner off">Historical analytics are switched off (Controls → Analytics). Live values still appear on the Overview.</div>';
    const T = vm.cfg.mainAgent;
    const main = an.main;
    const lastMain = vm.overview.main && vm.overview.main.context;
    const evMarks = an.events.filter((e) => ['handoff', 'compacted', 'master-ready', 'checkpoint', 'recovered'].includes(e.ev));
    let html = `<h2>Main agent context</h2>
<div class="small muted">${lastMain ? (lastMain.source === 'actual' ? 'Actual: window size reported by Claude Code.' : `Derived: API-reported tokens ÷ assumed window of ${num(lastMain.window)} (${esc(lastMain.windowSource)}).`) : 'Unavailable.'}</div>
<div class="legend"><span><svg width="12" height="12"><circle cx="6" cy="6" r="4" class="pt-actual"/></svg> actual</span><span><svg width="12" height="12"><circle cx="6" cy="6" r="3.5" class="pt-derived"/></svg> derived</span><span><svg width="16" height="8"><line x1="0" x2="16" y1="4" y2="4" class="thr"/></svg> thresholds</span><span>H handoff · C compaction · M master · K checkpoint</span></div>
${main.length ? lineChart('main', main, [[T.warningPercent, 'warn'], [T.prepareHandoffPercent, 'prepare'], [T.criticalHandoffPercent, 'critical']], evMarks) : '<div class="empty">No samples for the current session yet.</div>'}
${tableToggle('main', main, ['time', 'context %', 'tokens', 'source', 'after'], (p) => [new Date(p.t).toLocaleTimeString(), p.pct, num(p.tokens), p.src, p.after || ''])}`;
    const S = vm.cfg.subagents;
    const ids = Object.keys(an.perAgent).slice(-12).reverse();
    html += `<h2>Subagent context</h2>${ids.length ? '' : '<div class="empty">No subagent samples yet.</div>'}`;
    for (const id of ids) {
      const a = vm.agents.find((x) => x.id === id);
      const pts = an.perAgent[id];
      html += `<div class="item"><div class="row spread small"><span><b>${esc(a ? a.name : 'agent')}</b> <span class="mono muted">${esc(short(id))}</span> ${a ? esc(a.taskId) : ''}</span><span>${a ? statusTag(a.group) : ''}</span></div>${lineChart('a-' + id, pts, [[S.contextWarningPercent, 'warn'], [S.contextHandoffPercent, 'handoff']], [], 70)}</div>`;
    }
    const st = an.stats;
    html += `<h2>Summary</h2><div class="grid">
${card('Handoffs', st.handoffs)}${card('Replacement agents', st.replacements)}${card('Avg agent runtime', mins(st.avgRuntimeMin))}${card('Completed tasks', st.completedTasks)}${card('Failed / attention', st.failedTasks)}${card('Compactions', st.compactions)}</div>
<h2>Context spikes (≥ ${vm.cfg.analytics.spikePercent} points between samples)</h2>
<div class="small muted">"Preceded by" is the hook event recorded just before the jump. It is a correlation, not a proven cause.</div>
${an.spikes.length ? `<table><tr><th>When</th><th>Who</th><th>Change</th><th>Tokens</th><th>Preceded by</th></tr>${an.spikes.map((s) => `<tr><td>${ago(s.t)}</td><td class="mono">${esc(s.who === 'main' ? 'main' : short(s.who))}</td><td>${s.from}% → ${s.to}%</td><td>+${num(s.tokensDelta)}</td><td>${esc(s.precededBy || '—')}</td></tr>`).join('')}</table>` : '<div class="empty">None recorded.</div>'}
<h2>Context before and after handoffs</h2>
${an.beforeAfter.length ? `<table><tr><th>Task</th><th>Agent at handoff</th><th>Replacement starts at</th></tr>${an.beforeAfter.map((b) => `<tr><td>${esc(b.task)}</td><td>${b.before == null ? '—' : '≈' + b.before + '%'}</td><td>${b.after == null ? '—' : '≈' + b.after + '%'}</td></tr>`).join('')}</table>` : '<div class="empty">No handoffs yet.</div>'}
<h2>Timeline</h2>${timeline(an.events)}`;
    return html;
  }

  function tableToggle(key, rows, head, fn) {
    const on = ui.tables[key];
    return `<button class="link small" data-table="${key}">${on ? 'Hide' : 'Show'} data table</button>${on ? `<table><tr>${head.map((h) => `<th>${h}</th>`).join('')}</tr>${rows.slice(-200).reverse().map((r) => `<tr>${fn(r).map((c) => `<td>${esc(c)}</td>`).join('')}</tr>`).join('')}</table>` : ''}`;
  }

  function timeline(events) {
    const label = { 'agent-start': 'agent started', 'agent-complete': 'agent completed', checkpoint: 'checkpoint', handoff: 'handoff', 'agent-interrupted': 'agent interrupted', 'main-warning': 'main warning', 'main-prepare': 'main: prepare handoff', 'main-critical': 'main: critical', 'master-ready': 'master handoff ready', recovered: 'session recovered', compacting: 'compacting', compacted: 'compacted', 'session-ended': 'session ended', 'session-interrupted': 'session interrupted', 'needs-attention': 'task needs attention', 'threshold-below-baseline': 'limit below starting context', 'agent-warning': 'agent context warning' };
    const ev = events.slice(-40).reverse();
    if (!ev.length) return '<div class="empty">No events yet.</div>';
    return `<table>${ev.map((e) => `<tr><td class="muted">${ago(e.t)}</td><td>${esc(label[e.ev] || e.ev)}</td><td class="small muted">${esc([e.task, e.agent && short(e.agent), e.pct != null ? '≈' + e.pct + '%' : '', e.reason || ''].filter(Boolean).join(' · '))}</td></tr>`).join('')}</table>`;
  }

  // Line chart: one series, y = context %, dashed thresholds, event markers, crosshair tooltip.
  const charts = {};
  function lineChart(key, pts, thresholds, events, height) {
    const W = Math.max(220, (document.body.clientWidth || 300) - 24);
    const Hh = height || 150;
    const pad = { l: 28, r: 64, t: 8, b: 16 };
    const t0 = pts[0].t;
    const t1 = Math.max(pts[pts.length - 1].t, t0 + 60000);
    const maxP = Math.max(...pts.map((p) => p.pct || 0), ...thresholds.map((x) => x[0]));
    const yMax = Math.min(100, Math.ceil((maxP * 1.15) / 10) * 10) || 100;
    const x = (t) => pad.l + ((t - t0) / (t1 - t0)) * (W - pad.l - pad.r);
    const y = (v) => pad.t + (1 - Math.min(v, yMax) / yMax) * (Hh - pad.t - pad.b);
    const d = pts.map((p, i) => `${i ? 'L' : 'M'}${x(p.t).toFixed(1)},${y(p.pct || 0).toFixed(1)}`).join('');
    const shown = thresholds.filter(([v]) => v <= yMax).sort((p, q) => q[0] - p[0]);
    let lastY = -99;
    const thr = shown.map(([v, l]) => {
      const yy = y(v);
      const label = yy - lastY >= 11 ? `<text class="thr-label" x="${W - pad.r + 3}" y="${yy + 3}">${v}% ${l}</text>` : '';
      if (label) lastY = yy;
      return `<line class="thr" x1="${pad.l}" x2="${W - pad.r}" y1="${yy}" y2="${yy}"/>${label}`;
    }).join('');
    const letter = { handoff: 'H', compacted: 'C', 'master-ready': 'M', checkpoint: 'K', recovered: 'R' };
    const evs = (events || []).filter((e) => e.t >= t0 && e.t <= t1).map((e) => `<line class="evt" x1="${x(e.t)}" x2="${x(e.t)}" y1="${pad.t}" y2="${Hh - pad.b}"/><text x="${x(e.t) + 2}" y="${pad.t + 8}">${letter[e.ev] || '•'}</text>`).join('');
    const showPts = pts.length <= 60 ? pts : [pts[pts.length - 1]];
    const dots = showPts.map((p) => `<circle r="${p.src === 'actual' ? 4 : 3.5}" cx="${x(p.t)}" cy="${y(p.pct || 0)}" class="${p.src === 'actual' ? 'pt-actual' : 'pt-derived'}"/>`).join('');
    const axis = `<line class="axis" x1="${pad.l}" x2="${W - pad.r}" y1="${Hh - pad.b}" y2="${Hh - pad.b}"/><text x="2" y="${y(yMax) + 4}">${yMax}%</text><text x="2" y="${Hh - pad.b}">0%</text><text x="${pad.l}" y="${Hh - 3}">${new Date(t0).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</text><text x="${W - pad.r}" y="${Hh - 3}" text-anchor="end">${new Date(t1).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</text>`;
    charts[key] = { pts, x, y, W, Hh, pad };
    return `<svg width="${W}" height="${Hh}" role="img" aria-label="context over time" data-chart="${esc(key)}">${axis}${thr}${evs}<path class="series" d="${d}"/>${dots}<line class="cross" data-cross x1="0" x2="0" y1="${pad.t}" y2="${Hh - pad.b}" visibility="hidden"/><rect x="${pad.l}" y="0" width="${W - pad.l - pad.r}" height="${Hh}" fill="transparent" data-hit="${esc(key)}"/></svg>`;
  }

  function onChartMove(ev, key, svg) {
    const c = charts[key];
    if (!c) return;
    const r = svg.getBoundingClientRect();
    const mx = ev.clientX - r.left;
    let best = c.pts[0];
    for (const p of c.pts) if (Math.abs(c.x(p.t) - mx) < Math.abs(c.x(best.t) - mx)) best = p;
    const cross = svg.querySelector('[data-cross]');
    cross.setAttribute('x1', c.x(best.t));
    cross.setAttribute('x2', c.x(best.t));
    cross.setAttribute('visibility', 'visible');
    tip.textContent = `${new Date(best.t).toLocaleTimeString()}\n${best.src === 'actual' ? '' : '≈'}${best.pct}% · ${num(best.tokens)} tokens\n${best.src}${best.after ? ' · after ' + best.after : ''}`;
    tip.hidden = false;
    tip.style.left = Math.min(ev.clientX + 12, window.innerWidth - 170) + 'px';
    tip.style.top = ev.clientY + 12 + 'px';
  }

  // ---------- Handoffs ----------
  function handoffs() {
    if (!vm.hasState) return '<div class="empty">No handoffs yet.</div>';
    const m = vm.master;
    let html = '<h2>Master handoff</h2>';
    if (!m) html += '<div class="empty">None yet. It is prepared automatically when the main agent reaches the prepare threshold, when a session ends with outstanding work, or with "Write master handoff now".</div>';
    else {
      const g = m.consumedBy ? 'completed' : m.state === 'ready' ? 'completed' : 'handoff';
      html += `<div class="card"><div class="row spread"><b>${esc(m.id)}</b>${statusTagRaw(g, m.consumedBy ? 'recovered by a new session' : m.state)}</div>
<div class="kv small"><div>Reason</div><div>${esc(m.reason)}</div><div>Created</div><div>${esc(m.createdAt)}</div><div>Ready</div><div>${esc(m.readyAt || '—')}</div><div>Notes</div><div>${m.notesFilled ? 'written by the main agent' : 'not written (automatic facts only)'}</div><div>Recovered by</div><div class="mono">${esc(m.consumedBy || '—')}</div></div>
<div class="row small">${openBtn(m.path, 'Open')} · <button class="link" data-doc="${esc(m.path)}">${ui.openDocs.has(m.path) ? 'Hide' : 'View here'}</button></div>${docView(m.path)}</div>`;
    }
    html += '<h2>Subagent handoffs</h2>';
    if (!vm.handoffs.length) html += '<div class="empty">None yet.</div>';
    else
      html += `<div class="list">${vm.handoffs
        .map((h) => `<div class="item"><div class="row spread"><span><b>${esc(h.id)}</b> ${esc(h.taskId)}</span>${statusTagRaw(h.status === 'completed' ? 'completed' : h.status === 'replacement-started' ? 'active' : 'waiting', h.status.replace(/-/g, ' '))}</div>
<div class="small">From <span class="mono">${esc(short(h.fromAgent))}</span>${h.toAgent ? ` → <span class="mono">${esc(short(h.toAgent))}</span>` : ' → (no replacement yet)'} · ${esc(h.reason)}${h.auto ? ' · <b>automatic</b>' : ''}</div>
<div class="row small muted">${ago(h.createdAt)} · context at handoff ${h.contextPercent == null ? '—' : '≈' + h.contextPercent + '%'} · ${openBtn(h.path, 'Open')} · <button class="link" data-doc="${esc(h.path)}">${ui.openDocs.has(h.path) ? 'Hide' : 'View here'}</button></div>${docView(h.path)}</div>`)
        .join('')}</div>`;
    return html;
  }
  function docView(p) {
    if (!ui.openDocs.has(p)) return '';
    const t = ui.docs[p];
    return t === undefined ? '<div class="muted small">Loading…</div>' : t === null ? '<div class="muted small">File not found.</div>' : `<pre class="doc">${esc(t)}</pre>`;
  }

  // ---------- Brain ----------
  function brain() {
    if (!vm.hasState) return '<div class="empty">Nothing to show yet.</div>';
    const toggle = `<div class="row" style="margin:6px 0"><button class="chip ${ui.brainMode === 'network' ? 'on' : ''}" data-brain="network">Network</button><button class="chip ${ui.brainMode === 'list' ? 'on' : ''}" data-brain="list">Compact list</button></div>`;
    const tasks = vm.tasks.slice(0, 14);
    if (!tasks.length) return toggle + '<div class="empty">No tasks yet.</div>';
    if (ui.brainMode === 'list') {
      return `${toggle}<div class="list mono small"><div class="item">● MAIN ${ctxText(vm.overview.main && vm.overview.main.context)}</div>${tasks
        .map((t) => `<div class="item">└ ${esc(t.id)} [${esc(t.status)}] ${esc(t.title.slice(0, 50))}${t.dependsOn.length ? ' ⟵ ' + t.dependsOn.map(esc).join(',') : ''}${t.agentIds.map((id) => { const a = vm.agents.find((x) => x.id === id); return a ? `<div>&nbsp;&nbsp;&nbsp;└ ${STATUS[a.group][0]} ${esc(short(id))} ${esc(a.name)} ${ctxText(a.context)}</div>` : ''; }).join('')}</div>`)
        .join('')}</div>`;
    }
    const W = Math.max(240, (document.body.clientWidth || 300) - 20);
    const Hh = Math.max(300, Math.min(460, W));
    const cx = W / 2;
    const cy = Hh / 2;
    const r1 = Math.min(W, Hh) * 0.24;
    const r2 = Math.min(W, Hh) * 0.42;
    const pos = {};
    const S = vm.cfg.subagents;
    let edges = '';
    let nodes = '';
    tasks.forEach((t, i) => {
      const ang = -Math.PI / 2 + (i / tasks.length) * Math.PI * 2;
      const tx = cx + r1 * Math.cos(ang);
      const ty = cy + r1 * Math.sin(ang);
      pos[t.id] = [tx, ty];
      edges += `<line class="edge" x1="${cx}" y1="${cy}" x2="${tx}" y2="${ty}"/>`;
      const ags = t.agentIds.map((id) => vm.agents.find((x) => x.id === id)).filter(Boolean).slice(-4);
      ags.forEach((a, j) => {
        const spread = ags.length > 1 ? ((j - (ags.length - 1) / 2) * 0.32) / Math.max(1, tasks.length / 6) : 0;
        const ax = cx + r2 * Math.cos(ang + spread);
        const ay = cy + r2 * Math.sin(ang + spread);
        pos[a.id] = [ax, ay];
        edges += `<line class="edge" x1="${tx}" y1="${ty}" x2="${ax}" y2="${ay}"/>`;
        const pct = a.context && a.context.percent != null ? a.context.percent : null;
        const frac = pct == null ? 0 : Math.min(1, pct / S.contextHandoffPercent);
        const circ = 2 * Math.PI * 13;
        const ring = pct == null ? '' : `<circle class="ring-bg" cx="${ax}" cy="${ay}" r="13"/><circle class="ring ${frac >= 1 ? 'over' : ''}" cx="${ax}" cy="${ay}" r="13" stroke-dasharray="${(frac * circ).toFixed(1)} ${circ.toFixed(1)}" transform="rotate(-90 ${ax} ${ay})"/>`;
        nodes += `<g class="clickable" data-goto-agent="${esc(a.id)}">${a.group === 'active' ? `<circle class="halo" cx="${ax}" cy="${ay}" r="9"/>` : ''}${ring}<circle class="n-${a.group}" cx="${ax}" cy="${ay}" r="8"><title>${esc(`${a.name} ${a.id}\n${STATUS[a.group][1]} · ${a.taskId}\ncontext ${pct == null ? 'unavailable' : (a.context.source === 'actual' ? '' : '≈') + pct + '%'} · runtime ${mins(a.runtimeMin)}`)}</title></circle><text x="${ax}" y="${ay + 3}" text-anchor="middle">${STATUS[a.group][0]}</text></g>`;
      });
      nodes += `<circle class="node-task" cx="${tx}" cy="${ty}" r="6"><title>${esc(`${t.id} ${t.title}\n${t.status}`)}</title></circle><text x="${tx}" y="${ty + 16}" text-anchor="middle">${esc(t.id)}</text>`;
    });
    for (const a of vm.agents) {
      if (a.replacementOf && pos[a.id] && pos[a.replacementOf]) {
        const [x1, y1] = pos[a.replacementOf];
        const [x2, y2] = pos[a.id];
        edges += `<path class="edge-rep" d="M${x1},${y1} Q${(x1 + x2) / 2 + (cy - (y1 + y2) / 2) * 0.2},${(y1 + y2) / 2 + ((x1 + x2) / 2 - cx) * 0.2} ${x2},${y2}"/>`;
      }
    }
    for (const t of tasks) {
      for (const dep of t.dependsOn) {
        if (!pos[dep] || !pos[t.id]) continue;
        const [x1, y1] = pos[dep];
        const [x2, y2] = pos[t.id];
        // Bend sideways (perpendicular to the chord) so the curve never runs through MAIN.
        const mx = (x1 + x2) / 2;
        const my = (y1 + y2) / 2;
        const len = Math.hypot(x2 - x1, y2 - y1) || 1;
        const qx = mx + ((y2 - y1) / len) * len * 0.45;
        const qy = my - ((x2 - x1) / len) * len * 0.45;
        edges += `<path class="edge-dep" d="M${x1},${y1} Q${qx.toFixed(1)},${qy.toFixed(1)} ${x2},${y2}"/>`;
      }
    }
    for (const l of vm.links || []) {
      const a = l.from === 'main' ? [cx, cy] : pos[l.from];
      const b = pos[l.to];
      if (a && b) edges += `<line class="edge-msg" x1="${a[0]}" y1="${a[1]}" x2="${b[0]}" y2="${b[1]}"/>`;
    }
    const mc = vm.overview.main && vm.overview.main.context;
    const mainNode = `<circle class="halo" cx="${cx}" cy="${cy}" r="16"/><circle class="node-main" cx="${cx}" cy="${cy}" r="16"><title>Main agent · context ${mc && mc.percent != null ? mc.percent + '%' : 'unavailable'}</title></circle><text x="${cx}" y="${cy + 3}" text-anchor="middle" fill="#fff">MAIN</text><text x="${cx}" y="${cy + 30}" text-anchor="middle">${mc && mc.percent != null ? (mc.source === 'actual' ? '' : '≈') + Math.round(mc.percent) + '%' : '—'}</text>`;
    const legend = `<div class="legend">${Object.keys(STATUS).map((g) => `<span class="status st-${g}"><span class="dot"></span>${STATUS[g][0]} ${STATUS[g][1]}</span>`).join('')}</div>
<div class="legend"><span>○ task</span><span>ring = context ÷ ${S.contextHandoffPercent}% checkpoint</span><span><svg width="18" height="6"><line x1="0" x2="18" y1="3" y2="3" class="edge-rep"/></svg> replacement</span><span><svg width="18" height="6"><line x1="0" x2="18" y1="3" y2="3" class="edge-dep"/></svg> dependency</span><span><svg width="18" height="6"><line x1="0" x2="18" y1="3" y2="3" class="edge-msg"/></svg> message</span></div>`;
    return `${toggle}<svg width="${W}" height="${Hh}" role="img" aria-label="agent network">${edges}${mainNode}${nodes}</svg>${legend}<div class="small muted">Shows the latest ${tasks.length} tasks. Animation only marks running agents; it does not poll anything.</div>`;
  }

  // ---------- Controls ----------
  function controls() {
    const g = vm.global;
    const p = vm.project || {};
    const c = vm.cfg || {};
    const sw = (label, sub, on, cmd, disabled) => `<div class="switch"><div><div><b>${label}</b></div><div class="small muted">${sub}</div></div><button class="btn ${on ? '' : 'primary'}" data-cmd="${cmd}" ${disabled ? 'disabled' : ''}>${on ? 'Turn off' : 'Turn on'}</button></div>`;
    const num = (key, label, val, unit) => `<label class="set"><span>${label}</span><span><input type="number" data-set="${key}" value="${esc(val)}" min="1"> ${unit || ''}</span></label>`;
    const chk = (key, label, val) => `<label class="set"><span>${label}</span><span><input type="checkbox" data-setb="${key}" ${val ? 'checked' : ''}></span></label>`;
    const projState = !p.root ? 'no folder open' : !p.managed ? `not orchestrated (${p.reason})` : p.enabled ? `enabled (${p.reason})` : `disabled (${p.reason})`;
    return `<h2>Orchestration</h2>
${sw(`Global orchestrator: ${g.enabled ? 'ON' : 'OFF'}`, 'Master switch for every project. Turning off asks for confirmation; nothing is deleted.', g.enabled, 'toggleGlobal')}
${p.root && p.managed ? sw(`This project: ${p.enabled ? 'ON' : 'OFF'}`, esc(p.root), p.enabled, 'toggleProject', !g.enabled) : `<div class="switch"><div class="small muted">This project: ${esc(projState)}</div></div>`}
<h2>Project state</h2><div class="kv small"><div>Project</div><div>${esc(p.root || '—')}</div><div>Status</div><div>${esc(projState)}</div><div>State folder</div><div>${p.stateDir ? esc(p.stateDir) : '—'}</div><div>Last update</div><div>${vm.stateUpdatedAt ? ago(vm.stateUpdatedAt) : '—'}</div></div>
<h2>Excluded projects</h2>
${vm.excluded.length ? `<div class="list">${vm.excluded.map((x) => `<div class="item row spread"><span class="small">${esc(x)}</span><button class="link" data-unexclude="${esc(x)}">Remove</button></div>`).join('')}</div>` : '<div class="empty">None.</div>'}
<button class="btn" data-cmd="addExclusion">Exclude a folder…</button>
${vm.included.length ? `<h3>Explicitly included</h3><div class="list">${vm.included.map((x) => `<div class="item row spread"><span class="small">${esc(x)}</span><button class="link" data-uninclude="${esc(x)}">Remove</button></div>`).join('')}</div>` : ''}
${chk('defaultProjectEnabled', 'New projects are orchestrated by default', c.defaultProjectEnabled)}
<h2>Monitoring status</h2><div class="kv small"><div>Hooks</div><div>${g.hooks.installed ? `installed (${g.hooks.events.length} events)` : '<b>not installed</b>'}</div><div>Claude status line</div><div>${g.hooks.statusLine ? 'installed' : 'not installed'}</div><div>Monitoring</div><div>${g.enabled && p.enabled && g.hooks.installed ? 'active (local hooks only, no AI calls)' : 'inactive'}</div><div>Config</div><div>${openBtn('__config__', g.configPath)}</div></div>
${c.subagents ? `<h2>Subagent limits</h2>
${num('subagents.runtimeLimitMinutes', 'Runtime limit', c.subagents.runtimeLimitMinutes, 'min')}
${num('subagents.contextWarningPercent', 'Context warning', c.subagents.contextWarningPercent, '%')}
${num('subagents.contextHandoffPercent', 'Context checkpoint', c.subagents.contextHandoffPercent, '%')}
${num('subagents.maxAttemptsPerTask', 'Max agents per task', c.subagents.maxAttemptsPerTask)}
${chk('subagents.autoReplace', 'Ask main agent to launch replacements', c.subagents.autoReplace)}
<div class="small muted">A fresh subagent already uses about 35–40k tokens (≈19% of a 200k window). Limits below an agent's starting context are ignored for that agent (runtime still applies).</div>
<h2>Main agent thresholds</h2>
${num('mainAgent.warningPercent', 'Warning', c.mainAgent.warningPercent, '%')}
${num('mainAgent.prepareHandoffPercent', 'Prepare handoff', c.mainAgent.prepareHandoffPercent, '%')}
${num('mainAgent.criticalHandoffPercent', 'Critical handoff', c.mainAgent.criticalHandoffPercent, '%')}
<div class="small muted">Assumed context windows (used when Claude Code has not reported one): ${esc(Object.entries(c.contextWindows).map(([k, v]) => `${k} ${num0(v)}`).join(', '))}. Edit in the config file.</div>
<h2>Features</h2>
${chk('analytics.enabled', 'Record context history', c.analytics.enabled)}
${num('analytics.spikePercent', 'Spike threshold', c.analytics.spikePercent, 'pts')}
${chk('dashboard.brainViewEnabled', 'Brain view', c.dashboard.brainViewEnabled)}
${chk('dashboard.statusBarEnabled', 'Status bar item', c.dashboard.statusBarEnabled)}` : ''}
<div class="small muted" style="margin-top:8px">All monitoring is local: Claude Code hooks, local JSON files and VS Code file watchers. No external services, no AI monitoring.</div>`;
  }
  const num0 = (n) => Number(n).toLocaleString();

  // ---------- Models (automatic model & effort picker) ----------
  const PICK_STATUS = {
    verified: ['completed', 'verified'],
    applied: ['completed', 'applied'],
    requested: ['waiting', 'requested'],
    explicit: ['waiting', 'set by Agent call'],
    mismatch: ['failed', 'not applied'],
    recommended: ['waiting', 'recommended'],
    matches: ['completed', 'matches'],
    off: ['muted', 'picker off'],
    'not-applicable': ['muted', 'not applicable'],
    inherited: ['muted', 'inherited'],
  };
  function pickTag(st) {
    const p = PICK_STATUS[st];
    if (!p) return '';
    return p[0] === 'muted' ? `<span class="small muted">[${esc(p[1])}]</span>` : statusTagRaw(p[0], p[1]);
  }
  function modelLine(a) {
    const p = a.pick;
    const parts = [];
    if (p) parts.push(`picker: ${p.tierName ? esc(p.tierName) + ' task → ' : ''}${esc(p.model || 'inherited')}${p.effort ? ' / ' + esc(p.effort) : ''} ${pickTag(p.status)}`);
    if (a.launch) parts.push(`launched as ${esc(a.launch.model || 'inherited')}${a.launch.effort ? ' / ' + esc(a.launch.effort) : ''} (.meta.json)`);
    if (a.modelActual) parts.push(`log shows <span class="mono">${esc(a.modelActual)}</span>`);
    if (p && p.reasons && p.reasons.length) parts.push(`<span class="muted">why: ${esc(p.reasons.join('; '))}</span>`);
    return parts.join('<br>') || '<span class="muted">unknown</span>';
  }
  function opt(v, label, cur) {
    const val = v == null ? '' : String(v);
    const sel = (cur == null ? '' : String(cur)) === val;
    return `<option value="${esc(val)}" ${sel ? 'selected' : ''}>${esc(label)}</option>`;
  }
  function pickerSelect(scope, key, label, cur, options) {
    return `<label class="set"><span>${label}</span><span><select data-picker="${key}" data-scope="${scope}">${options.map(([v, l]) => opt(v, l, cur)).join('')}</select></span></label>`;
  }
  function models() {
    const pk = vm.picker;
    if (!pk) return '<div class="empty">Picker data unavailable.</div>';
    const g = pk.global;
    const eff = pk.effective;
    const pr = pk.project || {};
    const aliases = pk.catalog.map((c) => [c.alias, `${c.alias} (${c.label})`]);
    const effOpts = pk.efforts.map((e) => [e, e]);
    const o = vm.overview;
    const m = o && o.main;
    const mp = (m && m.pick) || vm.mainPick;
    const sel = pk.mainSelection || {};
    const p = vm.project || {};
    const out = [];
    out.push('<h2>Main agent</h2>');
    out.push(`<div class="card"><div class="s">Running now: ${m && m.model ? `<b>${esc(m.model)}</b>` : '<span class="muted">unknown</span>'} · effort ${m && m.effort ? `<b>${esc(m.effort)}</b>` : '<span class="muted">unknown</span>'} <span class="muted">(read from Claude Code's session log)</span></div>`);
    if (mp && mp.model) {
      out.push(`<div class="s">Latest prompt: <b>${esc(mp.tierName)}</b> task (${esc((mp.signals || []).join(', '))}) → recommended <b>${esc(mp.model)}</b>${mp.effort ? ' · <b>' + esc(mp.effort) + '</b> effort' : ''} ${pickTag(mp.status)}</div>
<div class="s muted">${esc((mp.reasons || []).join('; '))}</div>`);
      if (mp.status === 'recommended') out.push(`<div class="s">Claude Code cannot change the model of a running session from a hook, so this is <b>not applied</b>. Switch now with <span class="mono">/model ${esc(mp.model)}</span>${mp.effort ? ` and <span class="mono">/effort ${esc(mp.effort)}</span>` : ''}, or apply it to new sessions.</div>`);
      out.push(`<div class="row" style="margin-top:6px"><button class="btn" data-cmd="applyMain" data-model="${esc(mp.model)}" data-effort="${esc(mp.effort || '')}">Apply ${esc(mp.model)}${mp.effort ? ' / ' + esc(mp.effort) : ''} to new sessions</button></div>`);
    } else out.push('<div class="s muted">No recommendation yet: one is made for each new prompt in this project.</div>');
    out.push(`<div class="s">New sessions: ${sel.applied ? `<b>${esc(sel.applied.model)}${sel.applied.effort ? ' / ' + esc(sel.applied.effort) : ''}</b> applied ${ago(sel.at)} ${sel.inEffect ? statusTagRaw('completed', 'in effect') : statusTagRaw('waiting', 'changed since')} <button class="link" data-cmd="restoreMain">Restore previous</button>` : '<span class="muted">Claude Code\'s own setting (nothing applied by the picker)</span>'}</div></div>`);
    out.push('<h2>Subagents</h2>');
    out.push(`<div class="small muted">Subagents are started with the chosen model and effort automatically (Agent tool input, set by the orchestrator's hook). <i>applied</i> = Claude Code launched it that way; <i>verified</i> = its log shows that model.</div>`);
    const ds = vm.decisions || [];
    out.push(ds.length ? `<div class="list">${ds.map((d) => `<div class="item"><div class="row spread"><span><b>${esc(d.taskId || '')}</b> ${esc(String(d.title || '').slice(0, 60))}</span>${pickTag(d.status)}</div>
<div class="small">${esc(d.tierName || '—')} → <span class="mono">${esc(d.model || 'inherited')}${d.effort ? '·' + esc(d.effort) : ''}</span>${d.verifiedModel ? ` · ran on <span class="mono">${esc(d.verifiedModel)}</span>` : ''}${d.attempt > 1 ? ' · attempt ' + d.attempt : ''} · ${esc(d.source || '')} · ${ago(d.at)}</div>
<div class="small muted">${esc((d.reasons || []).join('; '))}</div></div>`).join('')}</div>` : '<div class="empty">No subagent decisions yet in this project.</div>');
    out.push('<h2>Settings (all projects)</h2>');
    out.push(`<label class="set"><span>Automatic model selection</span><span><input type="checkbox" data-picker="autoModel" data-scope="global" ${g.autoModel ? 'checked' : ''}></span></label>
<label class="set"><span>Automatic effort selection</span><span><input type="checkbox" data-picker="autoEffort" data-scope="global" ${g.autoEffort ? 'checked' : ''}></span></label>
<label class="set"><span>Apply to subagents</span><span><input type="checkbox" data-picker="applyToSubagents" data-scope="global" ${g.applyToSubagents ? 'checked' : ''}></span></label>
${pickerSelect('global', 'preference', 'Preference', g.preference, [['efficiency', 'Prefer efficiency'], ['balanced', 'Balanced'], ['quality', 'Maximum quality']])}
${pickerSelect('global', 'minModel', 'Minimum model', g.minModel, [[null, 'none'], ...aliases])}
${pickerSelect('global', 'modelOverride', 'Manual model override', g.modelOverride, [[null, 'automatic'], ...aliases])}
${pickerSelect('global', 'effortOverride', 'Manual effort override', g.effortOverride, [[null, 'automatic'], ...effOpts])}
<div class="row"><button class="btn" data-cmd="pickerReset" data-scope="global">Reset to automatic</button></div>`);
    if (p.root) {
      const inh = (k, list) => [['inherit', `inherit: ${g[k] == null ? (k === 'minModel' ? 'none' : 'automatic') : String(g[k])}`], ...list];
      out.push(`<h2>This project only</h2><div class="small muted">${esc(p.root)} — overrides here beat the settings above. Effective now: ${esc(eff.preference)}, model ${esc(eff.modelOverride || 'automatic')}, effort ${esc(eff.effortOverride || 'automatic')}.</div>
${pickerSelect('project', 'preference', 'Preference', pr.hasOwnProperty('preference') ? pr.preference : 'inherit', inh('preference', [['efficiency', 'Prefer efficiency'], ['balanced', 'Balanced'], ['quality', 'Maximum quality']]))}
${pickerSelect('project', 'modelOverride', 'Model', pr.hasOwnProperty('modelOverride') ? pr.modelOverride : 'inherit', inh('modelOverride', [[null, 'automatic'], ...aliases]))}
${pickerSelect('project', 'effortOverride', 'Effort', pr.hasOwnProperty('effortOverride') ? pr.effortOverride : 'inherit', inh('effortOverride', [[null, 'automatic'], ...effOpts]))}
${pickerSelect('project', 'minModel', 'Minimum model', pr.hasOwnProperty('minModel') ? pr.minModel : 'inherit', inh('minModel', [[null, 'none'], ...aliases]))}
${pickerSelect('project', 'autoModel', 'Automatic model', pr.hasOwnProperty('autoModel') ? String(pr.autoModel) : 'inherit', [['inherit', 'inherit'], ['true', 'on'], ['false', 'off']])}
${pickerSelect('project', 'autoEffort', 'Automatic effort', pr.hasOwnProperty('autoEffort') ? String(pr.autoEffort) : 'inherit', [['inherit', 'inherit'], ['true', 'on'], ['false', 'off']])}
<div class="row"><button class="btn" data-cmd="pickerReset" data-scope="project">Reset this project to automatic</button></div>`);
    }
    out.push('<h2>Models</h2>');
    out.push(`<table class="tbl small"><thead><tr><th>Alias</th><th>Model</th><th>Status</th><th>Price in/out per 1M</th></tr></thead><tbody>${pk.catalog.map((c) => `<tr title="${esc(c.note)}"><td>${esc(c.alias)}</td><td class="mono">${esc(c.id)}</td><td>${statusTagRaw(c.status === 'verified' ? 'completed' : c.status === 'unavailable' ? 'failed' : 'waiting', c.status)}</td><td>${esc(c.price)}</td></tr>`).join('')}</tbody></table>
<div class="small muted">verified = seen working on this account in Claude Code's logs · unverified = offered by Claude Code, not yet seen · unavailable = blocked by settings or failed in the last 24 h (the picker falls back).</div>
<div class="row"><button class="btn" data-cmd="rescanModels">Rescan Claude Code logs</button></div>`);
    out.push('<h2>Policy</h2>');
    out.push(`<table class="tbl small"><thead><tr><th>Task</th>${['efficiency', 'balanced', 'quality'].map((k) => `<th>${k}${eff.preference === k ? ' ●' : ''}</th>`).join('')}</tr></thead><tbody>${pk.tiers.map((t, i) => `<tr><td>${t}</td>${['efficiency', 'balanced', 'quality'].map((k) => `<td class="mono">${pk.policy[k][i].join('·')}</td>`).join('')}</tr>`).join('')}</tbody></table>
<div class="small muted">Classification is local and deterministic (keywords, length, agent type); no model is asked. A replacement agent after an attempt that made no progress is escalated one step. Unsupported effort levels are lowered to the nearest supported one.</div>`);
    return out.join('');
  }

  // ---------- render & events ----------
  function render() {
    if (!vm) return;
    const body = { overview, agents, context, handoffs, brain, models, controls }[ui.tab] || overview;
    const scroll = window.scrollY;
    app.className = '';
    app.innerHTML = header() + banners() + body();
    window.scrollTo(0, scroll);
  }

  app.addEventListener('click', (e) => {
    const el = e.target.closest('[data-tab],[data-filter],[data-toggle-agent],[data-open],[data-cmd],[data-task],[data-table],[data-doc],[data-brain],[data-goto-agent],[data-unexclude],[data-uninclude]');
    if (!el) return;
    const d = el.dataset;
    if (d.tab) {
      ui.tab = d.tab;
      persist();
      render();
    } else if (d.filter) {
      ui.filter = d.filter;
      persist();
      render();
    } else if (d.toggleAgent) {
      if (ui.open.has(d.toggleAgent)) ui.open.delete(d.toggleAgent);
      else {
        ui.open.add(d.toggleAgent);
        post({ cmd: 'agentDetail', id: d.toggleAgent });
      }
      render();
    } else if (d.open) post(d.open === '__config__' ? { cmd: 'openConfig' } : { cmd: 'openFile', path: d.open });
    else if (d.cmd) {
      const m = { cmd: d.cmd };
      for (const k of ['model', 'effort', 'scope']) if (d[k]) m[k] = d[k];
      post(m);
    }
    else if (d.task) post({ cmd: 'task', action: d.task, id: d.id });
    else if (d.table) {
      ui.tables[d.table] = !ui.tables[d.table];
      render();
    } else if (d.doc) {
      if (ui.openDocs.has(d.doc)) ui.openDocs.delete(d.doc);
      else {
        ui.openDocs.add(d.doc);
        post({ cmd: 'doc', path: d.doc });
      }
      render();
    } else if (d.brain) {
      ui.brainMode = d.brain;
      persist();
      render();
    } else if (d.gotoAgent) {
      ui.tab = 'agents';
      ui.filter = 'all';
      ui.open.add(d.gotoAgent);
      post({ cmd: 'agentDetail', id: d.gotoAgent });
      persist();
      render();
      const n = document.getElementById('agent-' + d.gotoAgent);
      if (n) n.scrollIntoView();
    } else if (d.unexclude) post({ cmd: 'removeExclusion', path: d.unexclude });
    else if (d.uninclude) post({ cmd: 'removeInclusion', path: d.uninclude });
  });
  app.addEventListener('change', (e) => {
    const el = e.target;
    if (el.dataset.picker) {
      let v = el.type === 'checkbox' ? el.checked : el.value;
      if (v === '') v = null;
      else if (v === 'true') v = true;
      else if (v === 'false') v = false;
      post({ cmd: 'pickerSet', key: el.dataset.picker, value: v, scope: el.dataset.scope });
    } else if (el.dataset.set) post({ cmd: 'setValue', key: el.dataset.set, value: Number(el.value) });
    else if (el.dataset.setb) post({ cmd: 'setValue', key: el.dataset.setb, value: el.checked });
    else if (el.hasAttribute('data-select-project')) post({ cmd: 'selectProject', root: el.value });
  });
  app.addEventListener('mousemove', (e) => {
    const hit = e.target.closest && e.target.closest('[data-hit]');
    if (hit) onChartMove(e, hit.dataset.hit, hit.ownerSVGElement);
    else if (!tip.hidden) {
      tip.hidden = true;
      document.querySelectorAll('[data-cross]').forEach((c) => c.setAttribute('visibility', 'hidden'));
    }
  });
  let resizeT;
  window.addEventListener('resize', () => {
    clearTimeout(resizeT);
    resizeT = setTimeout(render, 150);
  });
  window.addEventListener('message', (e) => {
    const m = e.data;
    if (m.type === 'vm') {
      vm = m.vm;
      render();
    } else if (m.type === 'agentDetail' && m.detail) {
      ui.details[m.detail.id] = m.detail;
      render();
    } else if (m.type === 'doc') {
      ui.docs[m.path] = m.text;
      render();
    }
  });
  post({ cmd: 'ready' });
})();
