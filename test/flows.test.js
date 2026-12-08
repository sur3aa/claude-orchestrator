'use strict';
// End-to-end flows: real hook processes, mock projects and mock transcripts.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { Sandbox, MockSession, ctxText, isDeny, denyText, MECHANICS } = require('./helpers');

const HANDOFF_REPLY = '## Original task\nx\n## Completed work\ny\n## Outstanding work\nz\n';

function setup(name) {
  const sb = new Sandbox(name);
  test.after(() => sb.cleanup());
  sb.base = MECHANICS;
  sb.config({});
  return sb;
}

test('subagent: context checkpoint → handoff → replacement → duplicate prevention → completion', () => {
  const sb = setup('ctx');
  const proj = sb.project('ProjA');
  const s = new MockSession(sb, proj, 'sessA');
  s.start();
  s.mainTokens(40000);
  s.prompt('build it');

  const { pre, toolUseId } = s.spawn('Refactor the parser module', { description: 'Refactor parser' });
  assert.ok(!isDeny(pre), 'first spawn is allowed');
  const st0 = sb.state(proj);
  const taskId = Object.keys(st0.tasks)[0];
  assert.equal(st0.tasks[taskId].status, 'spawning');

  const startOut = s.agentStart('agent1aaaa', toolUseId);
  const proto = ctxText(startOut);
  assert.match(proto, /ORCHESTRATOR CHECKPOINT/);
  assert.match(proto, new RegExp(taskId));
  let st = sb.state(proj);
  assert.equal(st.agents.agent1aaaa.taskId, taskId);
  assert.equal(st.tasks[taskId].status, 'active');

  // 20% → fine; 26% → warning delivered after the tool call; 31% → checkpoint.
  s.agentTokens('agent1aaaa', 40000);
  let r = s.agentTool('agent1aaaa', 'Read', { file_path: path.join(proj, 'a.js') });
  assert.equal(isDeny(r.pre), false);
  assert.equal(ctxText(r.post), '');
  s.agentTokens('agent1aaaa', 52000);
  r = s.agentTool('agent1aaaa', 'Edit', { file_path: path.join(proj, 'a.js') });
  assert.equal(isDeny(r.pre), false);
  assert.match(ctxText(r.post), /warning threshold 25%/);
  s.agentTokens('agent1aaaa', 62000);
  r = s.agentTool('agent1aaaa', 'Bash', { command: 'npm test' });
  assert.equal(isDeny(r.pre), true);
  assert.match(denyText(r.pre), /ORCHESTRATOR CHECKPOINT: context ≈31%/);
  st = sb.state(proj);
  assert.equal(st.agents.agent1aaaa.status, 'handoff_required');
  assert.equal(st.tasks[taskId].status, 'handoff_required');
  const handoffPath = st.agents.agent1aaaa.handoffPath;

  // Gated: no more real work, but the handoff write is allowed.
  assert.equal(isDeny(s.agentTool('agent1aaaa', 'Bash', { command: 'ls' }).pre), true);
  assert.equal(isDeny(s.agentTool('agent1aaaa', 'Agent', { prompt: 'help me' }).pre), true);
  const hw = s.agentTool('agent1aaaa', 'Write', { file_path: handoffPath });
  assert.equal(isDeny(hw.pre), false);
  fs.writeFileSync(handoffPath, '# h\n## Original task\nRefactor\n## Completed work\n- split lexer\n## Outstanding work\n- parser tests\n## Findings and decisions\n- none\n## Modified files\n- a.js\n');
  assert.equal(s.agentStop('agent1aaaa', 'Checkpoint written.').out, null);
  st = sb.state(proj);
  assert.equal(st.agents.agent1aaaa.status, 'handed_off');
  assert.equal(st.tasks[taskId].status, 'replacement_pending');
  assert.deepEqual(st.pendingReplacements, [taskId]);
  assert.ok(fs.existsSync(st.tasks[taskId].briefPath));
  assert.deepEqual(st.agents.agent1aaaa.files, [path.join(proj, 'a.js')]);

  // Main agent is told (foreground result) and Stop blocks once if it ignores it.
  const notify = s.agentToolDone(toolUseId, 'agent1aaaa');
  assert.match(ctxText(notify), new RegExp(`\\[orch-task:${taskId}\\]`));
  const stop1 = s.stop();
  assert.equal(stop1.out.decision, 'block');
  assert.match(stop1.out.reason, /replacement agent/);
  assert.equal(s.stop(true).out, null, 'never blocks when stop_hook_active');
  assert.equal(s.stop().out, null, 'blocks only once per task');

  // Replacement launches with the marker; a second one is refused.
  const rep = s.spawn(`[orch-task:${taskId}] Continue this task.`);
  assert.ok(!isDeny(rep.pre));
  const dup = s.spawn(`[orch-task:${taskId}] Continue this task.`);
  assert.equal(isDeny(dup.pre), true);
  assert.match(denyText(dup.pre), /already has an agent/);
  const proto2 = ctxText(s.agentStart('agent2bbbb', rep.toolUseId));
  assert.match(proto2, /replacement brief/);
  assert.match(proto2, /-brief\.md/);
  st = sb.state(proj);
  assert.equal(st.agents.agent2bbbb.replacementOf, 'agent1aaaa');
  assert.equal(st.agents.agent1aaaa.replacedBy, 'agent2bbbb');
  assert.deepEqual(st.pendingReplacements, []);
  assert.equal(st.handoffs[0].toAgent, 'agent2bbbb');
  const dup2 = s.spawn(`[orch-task:${taskId}] Continue again.`);
  assert.match(denyText(dup2.pre), /already has an agent \(agent2bbbb/);

  s.agentTokens('agent2bbbb', 30000);
  s.agentTool('agent2bbbb', 'Read', { file_path: path.join(proj, 'a.js') });
  s.agentStop('agent2bbbb', 'Parser tests added; all green.');
  st = sb.state(proj);
  assert.equal(st.tasks[taskId].status, 'completed');
  assert.equal(st.tasks[taskId].needsVerification, true);
  assert.match(st.tasks[taskId].result, /all green/);
  const again = s.spawn(`[orch-task:${taskId}] Continue.`);
  assert.match(denyText(again.pre), /already completed/);
  const unknown = s.spawn('[orch-task:T-0099] go');
  assert.match(denyText(unknown.pre), /Unknown task T-0099/);
});

test('subagent: a handoff given as the final reply is saved without any file write', () => {
  const sb = setup('replyhandoff');
  const proj = sb.project('ProjRH');
  const s = new MockSession(sb, proj, 'sessRH');
  s.start();
  const { toolUseId } = s.spawn('Migrate the database helpers');
  s.agentStart('agentreply', toolUseId);
  s.agentTokens('agentreply', 40000);
  s.agentTool('agentreply', 'Read', {});
  s.agentTokens('agentreply', 65000);
  assert.equal(isDeny(s.agentTool('agentreply', 'Edit', { file_path: path.join(proj, 'db.js') }).pre), true);
  const reply = '## Original task\nMigrate helpers\n## Completed work\n- moved query()\n## Outstanding work\n- move tx()\n## Findings and decisions\n- keep pool size\n## Modified files\n- db.js\n';
  assert.equal(s.agentStop('agentreply', reply).out, null, 'no block: the reply is a valid handoff');
  const st = sb.state(proj);
  const a = st.agents.agentreply;
  assert.equal(a.status, 'handed_off');
  assert.notEqual(a.autoHandoff, true);
  const doc = fs.readFileSync(a.handoffPath, 'utf8');
  assert.match(doc, /Written by the agent at its checkpoint/);
  assert.match(doc, /move tx\(\)/);
  assert.match(fs.readFileSync(st.tasks[a.taskId].briefPath, 'utf8'), /agentreply/);
});

test('subagent: runtime limit triggers the checkpoint; a missing handoff blocks once, then is written automatically', () => {
  const sb = setup('runtime');
  const proj = sb.project('ProjR');
  const s = new MockSession(sb, proj, 'sessR');
  s.start();
  const { toolUseId } = s.spawn('Long research task');
  s.agentStart('agentslow1', toolUseId);
  s.agentTokens('agentslow1', 10000);
  assert.equal(isDeny(s.agentTool('agentslow1', 'Grep', {}).pre), false);
  sb.advance(21);
  const r = s.agentTool('agentslow1', 'WebFetch', {});
  assert.match(denyText(r.pre), /runtime 21 min reached the 20 min limit/);
  // Read-only calls are allowed for a few calls after the checkpoint, then refused.
  for (let i = 0; i < 6; i++) assert.equal(isDeny(s.agentTool('agentslow1', 'Read', {}).pre), false);
  assert.equal(isDeny(s.agentTool('agentslow1', 'Read', {}).pre), true);
  const stop1 = s.agentStop('agentslow1', 'I found three sources.');
  assert.equal(stop1.out.decision, 'block');
  assert.match(stop1.out.reason, /ORCHESTRATOR CHECKPOINT/);
  const stop2 = s.agentStop('agentslow1', 'I found three sources.', true);
  assert.equal(stop2.out, null);
  const st = sb.state(proj);
  const a = st.agents.agentslow1;
  assert.equal(a.status, 'handed_off');
  assert.equal(a.autoHandoff, true);
  const doc = fs.readFileSync(a.handoffPath, 'utf8');
  assert.match(doc, /Automatic handoff/);
  assert.match(doc, /I found three sources/);
  assert.equal(st.handoffs[0].auto, true);
});

test('subagent: several agents finishing at different times are tracked independently', () => {
  const sb = setup('multi');
  const proj = sb.project('ProjM');
  const s = new MockSession(sb, proj, 'sessM');
  s.start();
  const spawns = ['alpha', 'beta', 'gamma'].map((n) => ({ n, ...s.spawn(`Task ${n}`, { description: n, background: true }) }));
  // They start out of order.
  s.agentStart('agent-gamma', spawns[2].toolUseId, 'general-purpose', 'gamma');
  s.agentStart('agent-alpha', spawns[0].toolUseId, 'general-purpose', 'alpha');
  s.agentStart('agent-beta', spawns[1].toolUseId, 'general-purpose', 'beta');
  let st = sb.state(proj);
  for (const n of ['alpha', 'beta', 'gamma']) assert.equal(st.tasks[st.agents['agent-' + n].taskId].title, n);
  s.agentStop('agent-beta', 'beta done');
  sb.advance(1);
  s.agentTokens('agent-alpha', 40000);
  s.agentTool('agent-alpha', 'Read', {});
  s.agentTokens('agent-alpha', 70000);
  assert.equal(isDeny(s.agentTool('agent-alpha', 'Bash', {}).pre), true);
  s.agentStop('agent-alpha', 'x', false);
  s.agentStop('agent-alpha', 'x', true);
  sb.advance(1);
  s.agentStop('agent-gamma', 'gamma done');
  st = sb.state(proj);
  const byTitle = Object.fromEntries(Object.values(st.tasks).map((t) => [t.title, t.status]));
  assert.deepEqual(byTitle, { alpha: 'replacement_pending', beta: 'completed', gamma: 'completed' });
  assert.equal(Object.values(st.agents).filter((a) => a.status === 'running').length, 0);
});

test('subagent: a limit below the starting context is ignored; repeated checkpoints stop at the attempt cap', () => {
  const sb = setup('guards');
  const proj = sb.project('ProjGuard');
  const s = new MockSession(sb, proj, 'sessGuard');
  s.start();
  // Starts at 35% (above the 30% limit): context limit inactive, runtime still applies.
  const a = s.spawn('Big-context task');
  s.agentStart('agentbig01', a.toolUseId);
  s.agentTokens('agentbig01', 70000);
  assert.equal(isDeny(s.agentTool('agentbig01', 'Read', {}).pre), false);
  s.agentTokens('agentbig01', 90000);
  assert.equal(isDeny(s.agentTool('agentbig01', 'Read', {}).pre), false);
  sb.advance(25);
  assert.match(denyText(s.agentTool('agentbig01', 'Read', {}).pre), /runtime/);
  s.agentStop('agentbig01', HANDOFF_REPLY);
  // Attempts 2..4 also checkpoint; after the 4th the task needs attention instead of looping.
  let st = sb.state(proj);
  const tid = st.agents.agentbig01.taskId;
  for (let i = 2; i <= 4; i++) {
    const r = s.spawn('[orch-task:' + tid + '] Continue.');
    assert.ok(!isDeny(r.pre));
    s.agentStart('agentrep0' + i, r.toolUseId);
    s.agentTokens('agentrep0' + i, 20000);
    s.agentTool('agentrep0' + i, 'Read', {});
    sb.advance(25);
    s.agentTool('agentrep0' + i, 'Read', {});
    s.agentStop('agentrep0' + i, HANDOFF_REPLY);
  }
  st = sb.state(proj);
  assert.equal(st.tasks[tid].status, 'needs_attention');
  assert.deepEqual(st.pendingReplacements, []);
  assert.match(denyText(s.spawn('[orch-task:' + tid + '] Again.').pre), /needs the user's attention/);
  assert.ok(!isDeny(s.spawn('[orch-task:' + tid + '] Again. [orch-force]').pre));
});

test('duplicate prevention for identical unmarked prompts, with an explicit override', () => {
  const sb = setup('dup');
  const proj = sb.project('ProjD');
  const s = new MockSession(sb, proj, 'sessD');
  s.start();
  const a = s.spawn('Audit the login flow');
  assert.ok(!isDeny(a.pre));
  const b = s.spawn('Audit   the login flow');
  assert.match(denyText(b.pre), /Duplicate/);
  const c = s.spawn('Audit the login flow [orch-force]');
  assert.ok(!isDeny(c.pre));
});

test('main agent: thresholds, paused spawns, master handoff, fresh-session recovery', () => {
  const sb = setup('main');
  const proj = sb.project('ProjMain');
  const s = new MockSession(sb, proj, 'sessMain1');
  s.start();
  s.mainTokens(300000);
  assert.equal(ctxText(s.prompt()), '');
  s.mainTokens(520000);
  assert.match(ctxText(s.prompt()), /≈52% \(warning threshold 50%\)/);
  assert.equal(ctxText(s.prompt()), '', 'warning is shown once');

  // A running subagent at the moment the main agent reaches 65%.
  const sp = s.spawn('Write migration');
  s.agentStart('agentmig01', sp.toolUseId);
  s.mainTokens(660000);
  const post = s.mainTool('Read');
  const txt = ctxText(post);
  assert.match(txt, /prepare-handoff threshold 65%/);
  assert.match(txt, /M-0001-notes\.md/);
  let st = sb.state(proj);
  assert.equal(st.master.state, 'preparing');
  assert.match(txt, /## Master handoff notes/);
  const blocked = s.spawn('New feature work');
  assert.match(denyText(blocked.pre), /New subagent work is paused/);

  // Stop blocks once to get the notes written.
  const stop1 = s.stop();
  assert.equal(stop1.out.decision, 'block');
  assert.match(stop1.out.reason, /master handoff notes/);
  assert.equal(s.stop().out, null, 'blocks once per level');

  // The main agent replies with its notes; the orchestrator saves them (no file write needed).
  const reply =
    'Here is the checkpoint.\n\n## Master handoff notes\n### Project overview\nA parser project.\n### Current objectives\n- ship v2\n### Completed work\n- lexer\n### Important decisions\n- keep CommonJS\n### Outstanding problems\n- flaky test\n### Next recommended actions\n- finish migration\n';
  assert.equal(s.stop(false, [], reply).out, null, 'ready, but not announced while a subagent is still running');
  st = sb.state(proj);
  assert.equal(st.master.state, 'ready');
  assert.match(fs.readFileSync(st.master.notesPath, 'utf8'), /keep CommonJS/);
  s.agentStop('agentmig01', 'Migration written.');
  const ann = s.stop();
  assert.match(ann.out.systemMessage, /start a fresh Claude Code session/);
  st = sb.state(proj);
  const masterDoc = fs.readFileSync(st.master.path, 'utf8');
  assert.match(masterDoc, /keep CommonJS/);
  assert.match(masterDoc, /Migration written/);
  assert.match(masterDoc, /Agents still active when written: none/);
  s.end();

  // Fresh session: master is injected once.
  const s2 = new MockSession(sb, proj, 'sessMain2');
  const rec = ctxText(s2.start('startup'));
  assert.match(rec, /fresh-session recovery/);
  assert.match(rec, /MASTER HANDOFF/);
  assert.match(rec, /keep CommonJS/);
  assert.match(rec, /recovery report/);
  st = sb.state(proj);
  assert.equal(st.recovery.status, 'recovered');
  assert.equal(st.master.consumedBy, 'sessMain2');
  // The new session is a fresh main agent: spawning works again.
  s2.mainTokens(30000);
  assert.ok(!isDeny(s2.spawn('Next feature').pre));
  // Session 2 ends with an outstanding task → a new automatic checkpoint for session 3.
  s2.end();
  const s3 = new MockSession(sb, proj, 'sessMain3');
  const rec3 = ctxText(s3.start('startup'));
  assert.match(rec3, /M-0002/);
  assert.match(rec3, /automatic checkpoint/);
  assert.match(rec3, /Next feature|test task/);
  // A consumed master is never injected twice: session 4 gets only the outstanding list.
  const s4 = new MockSession(sb, proj, 'sessMain4');
  const rec4 = ctxText(s4.start('startup'));
  assert.doesNotMatch(rec4, /MASTER HANDOFF/);
  assert.match(rec4, /Outstanding tasks/);
  // Resume and compact do not inject a recovery.
  assert.doesNotMatch(ctxText(s3.start('resume')), /fresh-session recovery/);
});

test('interrupted session: running agents are marked interrupted and an automatic master is recovered', () => {
  const sb = setup('interrupt');
  const proj = sb.project('ProjI');
  const s = new MockSession(sb, proj, 'sessI1');
  s.start();
  const sp = s.spawn('Index the repository');
  s.agentStart('agentidx01', sp.toolUseId);
  s.agentTool('agentidx01', 'Write', { file_path: path.join(proj, 'index.md') });
  // VS Code is closed: no SessionEnd. 30 minutes later a new session starts.
  sb.advance(30);
  const past = new Date(sb.clock - 60 * 60000);
  fs.utimesSync(s.transcript, past, past);
  const s2 = new MockSession(sb, proj, 'sessI2');
  const rec = ctxText(s2.start());
  const st = sb.state(proj);
  assert.equal(st.sessions.sessI1.status, 'interrupted');
  assert.equal(st.agents.agentidx01.status, 'interrupted');
  const task = st.tasks[st.agents.agentidx01.taskId];
  assert.equal(task.status, 'interrupted');
  assert.deepEqual(st.pendingReplacements, [task.id]);
  assert.match(rec, /automatic checkpoint/);
  assert.match(rec, new RegExp(task.id));
  assert.match(fs.readFileSync(st.agents.agentidx01.handoffPath, 'utf8'), /index\.md/);
  // The new session is reminded to relaunch it on the first prompt.
  assert.match(ctxText(s2.prompt()), new RegExp(`\\[orch-task:${task.id}\\]`));
});

test('concurrent sessions in one project do not interrupt each other', () => {
  const sb = setup('concurrent');
  const proj = sb.project('ProjC');
  const a = new MockSession(sb, proj, 'sessC1');
  a.start();
  const sp = a.spawn('Long job');
  a.agentStart('agentlong1', sp.toolUseId);
  const b = new MockSession(sb, proj, 'sessC2');
  b.start();
  const st = sb.state(proj);
  assert.equal(st.sessions.sessC1.status, 'active');
  assert.equal(st.agents.agentlong1.status, 'running');
});

test('corrupted state is recovered from the backup and the corrupt copy is kept', () => {
  const sb = setup('corrupt');
  const proj = sb.project('ProjX');
  const s = new MockSession(sb, proj, 'sessX');
  s.start();
  s.spawn('Task one');
  s.prompt();
  const f = path.join(sb.stateDir(proj), 'state.json');
  fs.writeFileSync(f, '{"version":1, "tasks": {broken');
  const r = s.prompt();
  assert.equal(r.code, 0);
  const st = sb.state(proj);
  assert.equal(Object.keys(st.tasks).length, 1, 'task survived via .bak');
  assert.ok(fs.readdirSync(sb.stateDir(proj)).some((n) => n.startsWith('state.corrupt-')));
  // Even with both files destroyed the hook keeps working (fresh state) and never fails Claude Code.
  fs.writeFileSync(f, 'garbage');
  fs.writeFileSync(f + '.bak', 'garbage');
  assert.equal(s.prompt().code, 0);
  assert.ok(sb.state(proj).version);
});

test('malformed hook input never breaks Claude Code', () => {
  const sb = setup('malformed');
  const proj = sb.project('ProjBad');
  const r = sb.hook(proj, 'PreToolUse', 'not json {');
  assert.equal(r.code, 0);
  assert.equal(r.out, null);
});

test('isolation: two projects keep separate tasks, handoffs and recovery', () => {
  const sb = setup('iso');
  const shop = sb.project('SHOP');
  const roblox = sb.project('Roblox-Games');
  const y = new MockSession(sb, shop, 'sessY');
  const r = new MockSession(sb, roblox, 'sessRb');
  y.start();
  r.start();
  y.spawn('Shop: fix lesson planner', { description: 'shop-task' });
  r.spawn('Roblox: tune physics', { description: 'roblox-task' });
  y.mainTokens(700000);
  y.mainTool('Read');
  y.end();
  r.end();
  const sy = sb.state(shop);
  const sr = sb.state(roblox);
  assert.deepEqual(Object.values(sy.tasks).map((t) => t.title), ['shop-task']);
  assert.deepEqual(Object.values(sr.tasks).map((t) => t.title), ['roblox-task']);
  assert.ok(sy.master.path.startsWith(sb.stateDir(shop)));
  assert.ok(sr.master.path.startsWith(sb.stateDir(roblox)));
  const recY = ctxText(new MockSession(sb, shop, 'sessY2').start());
  const recR = ctxText(new MockSession(sb, roblox, 'sessRb2').start());
  assert.match(recY, /shop-task/);
  assert.doesNotMatch(recY, /roblox/i);
  assert.match(recR, /roblox-task/);
  assert.doesNotMatch(recR, /shop/i);
});

test('new projects initialise automatically and only .claude/orchestrator is created', () => {
  const sb = setup('init');
  const proj = sb.project('Fresh');
  fs.writeFileSync(path.join(proj, 'README.md'), 'hello');
  new MockSession(sb, proj, 'sessF').start();
  assert.deepEqual(fs.readdirSync(proj).sort(), ['.claude', 'README.md']);
  assert.deepEqual(fs.readdirSync(path.join(proj, '.claude')), ['orchestrator']);
  assert.equal(fs.readFileSync(path.join(proj, 'README.md'), 'utf8'), 'hello');
  assert.match(fs.readFileSync(path.join(sb.stateDir(proj), '.gitignore'), 'utf8'), /^\*$/m);
  // An existing project .claude folder (settings, commands) is left untouched.
  const p2 = sb.project('HasClaude');
  fs.mkdirSync(path.join(p2, '.claude'));
  fs.writeFileSync(path.join(p2, '.claude', 'settings.json'), '{"x":1}');
  new MockSession(sb, p2, 'sessH').start();
  assert.equal(fs.readFileSync(path.join(p2, '.claude', 'settings.json'), 'utf8'), '{"x":1}');
});

test('global disable: no output, no state, nothing created; re-enable resumes with state intact', () => {
  const sb = setup('global');
  const proj = sb.project('ProjG');
  const s = new MockSession(sb, proj, 'sessG');
  s.start();
  s.spawn('Before disable', { description: 'Before disable' });
  const before = fs.readFileSync(path.join(sb.stateDir(proj), 'state.json'), 'utf8');
  sb.config({ enabled: false });
  const fresh = sb.project('NewWhileOff');
  const s2 = new MockSession(sb, fresh, 'sessOff');
  for (const r of [s2.start(), s2.prompt(), s2.spawn('x').pre, s.spawn('y').pre, s.stop(), s.end()]) {
    assert.equal(r.out, null);
    assert.equal(r.code, 0);
  }
  s.mainTokens(900000);
  assert.equal(s.mainTool('Read').out, null);
  assert.equal(fs.existsSync(path.join(fresh, '.claude')), false, 'nothing created while disabled');
  assert.equal(fs.readFileSync(path.join(sb.stateDir(proj), 'state.json'), 'utf8'), before, 'state untouched while disabled');
  assert.match(sb.statusline(proj, { session_id: 'sessG', model: { display_name: 'Opus' }, context_window: { used_percentage: 12 } }), /ORCH off/);
  sb.config({ enabled: true });
  const s3 = new MockSession(sb, proj, 'sessG2');
  assert.match(ctxText(s3.start()), /Before disable/);
});

test('project exclusion: excluded project is never read or written; re-enable keeps its history', () => {
  const sb = setup('exclude');
  const exp = sb.project('Experimental-Project');
  const other = sb.project('Experimental-Project2');
  const e = new MockSession(sb, exp, 'sessE');
  e.start();
  e.spawn('Experiment A', { description: 'Experiment A' });
  const dir = sb.stateDir(exp);
  const snapshot = () => fs.readdirSync(dir).sort().map((n) => [n, fs.statSync(path.join(dir, n)).mtimeMs]);
  const before = snapshot();
  sb.config({ excludedProjects: [exp.toUpperCase() + '\\'] });
  for (const r of [e.prompt(), e.spawn('Experiment B').pre, e.stop(), e.end(), new MockSession(sb, exp, 'sessE2').start()]) assert.equal(r.out, null);
  assert.deepEqual(snapshot(), before, 'excluded project state untouched');
  assert.match(sb.statusline(exp, { session_id: 'sessE', model: { display_name: 'Opus' }, context_window: {} }), /project off/);
  // The similarly named project still works.
  const o = new MockSession(sb, other, 'sessO');
  o.start();
  assert.ok(!isDeny(o.spawn('Other work').pre));
  assert.ok(sb.state(other));
  // Re-enable: previous task is still there.
  sb.config({ excludedProjects: [] });
  const rec = ctxText(new MockSession(sb, exp, 'sessE3').start());
  assert.match(rec, /Experiment A/);
});

test('unmanaged folders (home, missing) are ignored safely', () => {
  const sb = setup('unmanaged');
  const r1 = sb.hook(sb.home, 'SessionStart', { session_id: 'h', source: 'startup' });
  assert.equal(r1.out, null);
  assert.equal(fs.existsSync(path.join(sb.home, '.claude', 'orchestrator', 'state.json')), false);
  const r2 = sb.hook(path.join(sb.root, 'does-not-exist'), 'SessionStart', { session_id: 'm', source: 'startup' });
  assert.equal(r2.out, null);
});

test('status line: real values from Claude Code, orchestrator counts, window cache', () => {
  const sb = setup('statusline');
  const proj = sb.project('ProjS');
  const s = new MockSession(sb, proj, 'sessS');
  s.start();
  const sp = s.spawn('Status task');
  s.agentStart('agentstat1', sp.toolUseId);
  const line = sb.statusline(proj, { session_id: 'sessS', model: { id: 'claude-opus-5-5[1m]', display_name: 'Opus 5.5' }, context_window: { used_percentage: 42.4, context_window_size: 1000000 }, workspace: { project_dir: proj } });
  assert.match(line, /Opus 5\.5 \| MAIN 42% \| AGENTS 1 \| ACTIVE 1 \| DONE 0/);
  const cache = JSON.parse(fs.readFileSync(path.join(sb.home, '.claude', 'orchestrator', 'model-windows.json'), 'utf8'));
  assert.equal(cache['claude-opus-5-5'], 1000000);
  // With a fresh status-line reading the hooks label the main context "actual".
  s.mainTokens(424000);
  s.prompt();
  assert.equal(sb.state(proj).sessions.sessS.context.source, 'actual');
  // Unavailable is shown as a dash, never as zero.
  assert.match(sb.statusline(proj, { session_id: 'sessS', model: { display_name: 'Opus' }, context_window: {} }), /MAIN —/);
});

test('analytics: samples, events and the disable switch', () => {
  const sb = setup('analytics');
  const proj = sb.project('ProjAn');
  const s = new MockSession(sb, proj, 'sessAn');
  s.start();
  s.mainTokens(100000);
  s.prompt();
  s.mainTokens(200000);
  s.prompt();
  s.prompt(); // unchanged tokens → no duplicate sample
  const lines = fs.readFileSync(path.join(sb.stateDir(proj), 'analytics', 'context.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(lines.map((l) => l.tokens), [100000, 200000]);
  assert.equal(lines[0].src, 'derived');
  sb.config({ analytics: { enabled: false } });
  s.mainTokens(300000);
  s.prompt();
  const after = fs.readFileSync(path.join(sb.stateDir(proj), 'analytics', 'context.jsonl'), 'utf8').trim().split('\n');
  assert.equal(after.length, 2);
});

test('performance: hook overhead per call', () => {
  const sb = setup('perf');
  const proj = sb.project('ProjP');
  const s = new MockSession(sb, proj, 'sessP');
  s.start();
  const sp = s.spawn('perf');
  s.agentStart('agentperf1', sp.toolUseId);
  s.agentTokens('agentperf1', 20000);
  const time = (fn, n = 15) => {
    const ts = [];
    for (let i = 0; i < n; i++) ts.push(fn().ms);
    ts.sort((a, b) => a - b);
    return ts[Math.floor(n / 2)];
  };
  const mainPre = time(() => s.run('PreToolUse', { tool_name: 'Read', tool_input: {} }));
  const subPre = time(() => s.run('PreToolUse', { agent_id: 'agentperf1', tool_name: 'Read', tool_input: {} }));
  const mainPost = time(() => s.run('PostToolUse', { tool_name: 'Read', tool_input: {}, tool_response: {} }));
  console.log(`  median hook wall time (incl. node start): main PreToolUse ${mainPre} ms, subagent PreToolUse ${subPre} ms, main PostToolUse ${mainPost} ms`);
  assert.ok(mainPre < 1500 && subPre < 1500 && mainPost < 1500);
});
