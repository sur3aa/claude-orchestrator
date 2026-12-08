'use strict';
// Test sandbox: a fake home folder (ORCH_HOME), mock projects and mock Claude
// Code transcripts. Hooks are run as real child processes, exactly as Claude
// Code runs them.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ENGINE = path.join(__dirname, '..', 'engine');
const HOOK = path.join(ENGINE, 'hook.js');
const STATUSLINE = path.join(ENGINE, 'statusline.js');
const T0 = Date.parse('2026-12-08T10:00:00.000Z');

function cleanEnv(extra) {
  const env = { ...process.env };
  for (const k of ['CLAUDE_PROJECT_DIR', 'ORCH_TEST_NOW', 'ORCH_HOME', 'ORCH_PERF_LOG']) delete env[k];
  return { ...env, ...extra };
}

class Sandbox {
  constructor(name) {
    this.root = fs.mkdtempSync(path.join(os.tmpdir(), `orch-${name}-`));
    this.home = path.join(this.root, 'home');
    fs.mkdirSync(path.join(this.home, '.claude'), { recursive: true });
    this.clock = T0;
  }
  project(name) {
    const p = path.join(this.root, name);
    fs.mkdirSync(p, { recursive: true });
    return p;
  }
  config(obj) {
    const d = path.join(this.home, '.claude', 'orchestrator');
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'config.json'), JSON.stringify({ ...(this.base || {}), ...obj }, null, 1));
  }
  advance(minutes) {
    this.clock += minutes * 60000;
  }
  env(projectDir, extra) {
    return cleanEnv({ ORCH_HOME: this.home, CLAUDE_PROJECT_DIR: projectDir, ORCH_TEST_NOW: String(this.clock), ...extra });
  }
  /** Run a hook; returns { out, code, ms }. */
  hook(projectDir, event, input, extraEnv) {
    const t = Date.now();
    const r = spawnSync(process.execPath, [HOOK, event], {
      input: typeof input === 'string' ? input : JSON.stringify({ hook_event_name: event, cwd: projectDir, ...input }),
      env: this.env(projectDir, extraEnv),
      encoding: 'utf8',
    });
    const ms = Date.now() - t;
    if (r.stderr && r.stderr.trim()) throw new Error('hook stderr: ' + r.stderr);
    let out = null;
    if (r.stdout && r.stdout.trim()) out = JSON.parse(r.stdout);
    return { out, code: r.status, ms };
  }
  statusline(projectDir, input) {
    const r = spawnSync(process.execPath, [STATUSLINE], { input: JSON.stringify(input), env: this.env(projectDir), encoding: 'utf8' });
    return r.stdout.trim();
  }
  stateDir(projectDir) {
    return path.join(projectDir, '.claude', 'orchestrator');
  }
  state(projectDir) {
    const f = path.join(this.stateDir(projectDir), 'state.json');
    return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : null;
  }
  cleanup() {
    try {
      fs.rmSync(this.root, { recursive: true, force: true });
    } catch (e) {
      /* ignore */
    }
  }
}

/** A mock Claude Code session: main transcript plus subagent transcripts. */
class MockSession {
  constructor(sb, projectDir, sid) {
    this.sb = sb;
    this.projectDir = projectDir;
    this.sid = sid;
    const enc = projectDir.replace(/[:\\/]/g, '-');
    this.dir = path.join(sb.home, '.claude', 'projects', enc);
    fs.mkdirSync(path.join(this.dir, sid, 'subagents'), { recursive: true });
    this.transcript = path.join(this.dir, `${sid}.jsonl`);
    fs.writeFileSync(this.transcript, JSON.stringify({ type: 'user', message: { content: 'hi' } }) + '\n');
    this.toolSeq = 0;
  }
  usageLine(tokens, model, sidechain) {
    return (
      JSON.stringify({
        type: 'assistant',
        isSidechain: !!sidechain,
        timestamp: new Date(this.sb.clock).toISOString(),
        message: { model, role: 'assistant', content: [{ type: 'text', text: 'x' }], usage: { input_tokens: 2, cache_read_input_tokens: tokens - 1002, cache_creation_input_tokens: 1000, output_tokens: 50 } },
      }) + '\n'
    );
  }
  mainTokens(tokens, model = 'claude-opus-5-5') {
    fs.appendFileSync(this.transcript, this.usageLine(tokens, model));
  }
  agentPath(agentId) {
    return path.join(this.dir, this.sid, 'subagents', `agent-${agentId}.jsonl`);
  }
  // Default: a model with no documented window, so the conservative 200k fallback applies.
  agentTokens(agentId, tokens, model = 'claude-test-agent') {
    fs.appendFileSync(this.agentPath(agentId), this.usageLine(tokens, model, true));
  }
  agentMeta(agentId, toolUseId, description) {
    fs.writeFileSync(this.agentPath(agentId).replace(/\.jsonl$/, '.meta.json'), JSON.stringify({ agentType: 'general-purpose', description, toolUseId }));
  }
  base(extra) {
    return { session_id: this.sid, transcript_path: this.transcript, cwd: this.projectDir, ...extra };
  }
  run(event, extra, env) {
    return this.sb.hook(this.projectDir, event, this.base(extra), env);
  }
  start(source = 'startup') {
    return this.run('SessionStart', { source });
  }
  prompt(text = 'go') {
    return this.run('UserPromptSubmit', { prompt: text });
  }
  /** Main agent calls the Agent tool. Returns { pre, toolUseId }. */
  spawn(prompt, { description = 'test task', type = 'general-purpose', background = false } = {}) {
    const toolUseId = `toolu_${this.sid}_${++this.toolSeq}`;
    const pre = this.run('PreToolUse', { tool_name: 'Agent', tool_use_id: toolUseId, tool_input: { description, prompt, subagent_type: type, run_in_background: background } });
    return { pre, toolUseId };
  }
  /** The spawned agent starts (meta.json written, SubagentStart fired). */
  agentStart(agentId, toolUseId, type = 'general-purpose', description = 'test task') {
    this.agentMeta(agentId, toolUseId, description);
    return this.run('SubagentStart', { agent_id: agentId, agent_type: type });
  }
  agentTool(agentId, tool, toolInput = {}) {
    const pre = this.run('PreToolUse', { agent_id: agentId, agent_type: 'general-purpose', tool_name: tool, tool_input: toolInput, tool_use_id: `t${++this.toolSeq}` });
    let post = null;
    if (!(pre.out && pre.out.hookSpecificOutput && pre.out.hookSpecificOutput.permissionDecision === 'deny')) {
      post = this.run('PostToolUse', { agent_id: agentId, agent_type: 'general-purpose', tool_name: tool, tool_input: toolInput, tool_response: {} });
    }
    return { pre, post };
  }
  agentStop(agentId, lastMessage = 'done', stopHookActive = false) {
    return this.run('SubagentStop', { agent_id: agentId, agent_type: 'general-purpose', agent_transcript_path: this.agentPath(agentId), last_assistant_message: lastMessage, stop_hook_active: stopHookActive });
  }
  agentToolDone(toolUseId, agentId) {
    return this.run('PostToolUse', { tool_name: 'Agent', tool_use_id: toolUseId, tool_input: {}, tool_response: { status: 'completed', agentId } });
  }
  mainTool(tool = 'Read', toolInput = {}) {
    this.run('PreToolUse', { tool_name: tool, tool_input: toolInput });
    return this.run('PostToolUse', { tool_name: tool, tool_input: toolInput, tool_response: {} });
  }
  stop(stopHookActive = false, background = [], lastMessage = 'ok') {
    return this.run('Stop', { stop_hook_active: stopHookActive, last_assistant_message: lastMessage, background_tasks: background });
  }
  end(reason = 'exit') {
    return this.run('SessionEnd', { reason });
  }
}

const ctxText = (r) => (r && r.out && r.out.hookSpecificOutput && r.out.hookSpecificOutput.additionalContext) || '';
/** The engine's updatedInput for an Agent call (model/effort picker), or null. */
const updatedInput = (r) => (r && r.out && r.out.hookSpecificOutput && r.out.hookSpecificOutput.updatedInput) || null;
const isDeny = (r) => !!(r && r.out && r.out.hookSpecificOutput && r.out.hookSpecificOutput.permissionDecision === 'deny');
const denyText = (r) => (isDeny(r) ? r.out.hookSpecificOutput.permissionDecisionReason : '');

// Thresholds the mechanics tests were written against (the defaults are tested separately).
const MECHANICS = { subagents: { runtimeLimitMinutes: 20 }, mainAgent: { warningPercent: 50, prepareHandoffPercent: 65, criticalHandoffPercent: 75 } };

module.exports = { Sandbox, MockSession, ctxText, isDeny, denyText, updatedInput, MECHANICS, HOOK, ENGINE, T0, cleanEnv };
