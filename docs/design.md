# Design record â€” Claude Orchestrator

Date: 2026-12-08 Â· Claude Code 2.1.339 Â· VS Code 1.149 Â· Node 26 Â· Windows 11

## Intent

Make VS Code a command centre for Claude Code. It should:

- show the main agent and its subagents, their tasks, context use, progress and handoffs.
- checkpoint agents before their context gets too large, and continue their work with a replacement agent.
- let the main agent prepare its own handoff, so a fresh session continues without anyone re-explaining the project.

Priorities, in order: reliable handoffs, reliable recovery, accurate monitoring, a light sidebar, useful visualisation, minimal overhead.

## Constraints

- No extra AI calls, no external services, no background processes, no polling of Claude.
- Global installation, with fully isolated per-project state.
- A global master switch and per-project exclusions.
- Never overwrite existing configuration.
- Nothing is activated or installed without the user's approval.

## Approaches considered

1. **Hooks + local JSON + native VS Code extension (chosen).** Claude Code hooks give agent lifecycle events, tool events, and the session and subagent log paths. They can refuse tool calls, inject trusted context, and block Stop or SubagentStop once. These are exactly the levers needed. The extension only reads files and edits the config.
2. **MCP server that agents call to check in.** Rejected: agents would have to remember to call it, it costs tokens on every call, and it is another long-running process.
3. **A separate dashboard app or local web server.** Rejected by the brief: it's heavier, and it isn't integrated into VS Code.

## What was verified live, not assumed

- Inspection of Claude Code's settings schema found 35 hook events, including SubagentStart, SubagentStop, PreCompact and SessionEnd.
- **Probe 1** (Haiku, temporary `--settings`):
  - PreToolUse fires inside subagents, with `agent_id`.
  - SubagentStart context reaches the subagent.
  - PostToolUse context reaches the main agent.
  - A bare deny reason is treated by the model as possible prompt injection and retried.
  - So the checkpoint protocol is injected at SubagentStart (trusted), and the gate keeps refusing until the handoff is written.
- **Probe 2:**
  - The checkpoint fired and the agent obeyed.
  - Claude Code refused the agent's write under `.claude/` as a "sensitive file".
  - So handoffs are taken from the agent's final reply (`last_assistant_message`), not a file write.
- **Probe 3:**
  - The reply-based handoff worked.
  - The replacement read the brief and skipped the work already done.
  - The main agent launched exactly one replacement.
- **Probe 4:**
  - The main agent reached the prepare threshold and replied with master notes, which the engine saved. The master handoff became ready and the "fresh session" message appeared.
  - A new session recovered automatically and knew the earlier decision.
- **Session-log observations:**
  - The Opus 5.5 sessions in this account reached 727k tokens, so the window is at least 1M.
  - A fresh subagent starts at about 38k tokens. This led to the baseline guard and the attempt cap.
- **Probe 5 (model picker mechanism, Haiku main session):**
  - A PreToolUse hook returning `hookSpecificOutput.updatedInput` with `model: "sonnet"`, `effort: "low"` (no permissionDecision) changed the Agent call. The session used `claude-haiku-5-5` and `claude-sonnet-5-5`.
  - The agent's `.meta.json` recorded `"model":"sonnet","effort":"low"`, and its log showed `claude-sonnet-5-5`.
  - Hook inputs carry `effort`, and every API request in the session log records `output_config.effort`, so the main agent's real effort can be read (this account's VS Code sessions run at `medium`).
  - Settings keys that exist in the 2.1.339 schema: `model`, `effortLevel`, `modelSettings.<id>.effortLevel`, `availableModels`. No hook output can switch a running session's model, so the main agent gets recommendations only.
- **Probe 6 (real engine, end to end):** a "review" task was classified medium, launched on sonnet/medium, and marked *verified* from the agent's log (`claude-sonnet-5-5`). `.meta.json` is completed after SubagentStart, so the engine also reads it at SubagentStop.
- **Compaction:** this account's sessions auto-compacted at 306k–607k tokens (manual at 288k and 661k). Hence main thresholds of 20/25/30% and the PreCompact snapshot.
- **VS Code integration:** the extension's own `extension.js` never references the status line, so the VS Code panel doesn't run it. The extension's status bar item replaces it.

## Design

### Engine (`engine/`)

- **Entry point:** one script, `hook.js <Event>`. It fails open on any error.
- **Switches:** it reads `~/.claude/orchestrator/config.json` first. If orchestration is off globally, or the project is excluded, it exits before any project I/O.
- **State:** `<project>/.claude/orchestrator/state.json`.
  - Locked read-modify-write (mkdir lock with stale-lock breaking).
  - Atomic writes (temp file then rename), with the previous version kept as `.bak`.
  - A corrupt file is preserved as `state.corrupt-*.json`, and a broken `config.json` as `config.corrupt-*.json`.
- **Tasks:** each Agent call becomes a task, `T-nnnn`. A replacement reuses its task through the `[orch-task:T-nnnn]` marker.
- **Matching agents to calls:** spawns are matched to SubagentStart through the `toolUseId` in the agent's `.meta.json`, falling back to the agent type.
- **Sessions:** tracked separately. A session counts as interrupted only after 20 quiet minutes without a SessionEnd, so concurrent sessions in one project never interrupt each other.
- **Master handoff:** the main agent's notes, plus facts generated from state. It's composed again whenever state changes until it is used. Each master is injected only once.

### Extension (`extension/`)

- **Structure:** a pure view model (`model.ts`, no `vscode` import, unit-tested) plus a thin host (`extension.ts`).
- **Engine access:** it bundles a copy of the engine library and never imports Claude Code internals.
- **Refresh:** file watchers on `state.json`, `statusline.json`, `config.json` and `settings.json`. A refresh also runs on window focus, and on a 60 s tick only while the view is visible.
- **Webview:** one webview, plain JS with a strict CSP. Charts follow the dataviz rules:
  - one series per chart
  - the blue series step chosen per theme
  - status colours always shown with an icon and label
  - solid markers for actual values, hollow for derived
  - a data table for every chart
  - an animation that respects reduced-motion settings
- **Reading state:** an excluded project's state is never read.

## Calls made by the builder (correct me if wrong)

- **Project identity** is the folder Claude Code was opened in. A session opened in `C:\SHOP\shop-platform` is its own project, separate from `C:\SHOP`.
- **Exclusions** cover subfolders; the most specific include or exclude rule wins.
- **Unidentical duplicate prompts** without a marker are allowed. Identical ones are refused while the first is still running; `[orch-force]` overrides.
- **`maxAttemptsPerTask` = 4.** Up to 6 read-only tool calls are allowed after a checkpoint.
- **Ending a session** with unfinished tasks automatically writes a master handoff (facts only).
- **Global OFF** keeps the hooks registered, so it can be turned back on without a reinstall. Node still starts for each hook, about 40 ms.
- **Context windows:** documented 1M models are 1M (Anthropic model table; consistent with this account's logs), Haiku 4.5 and unknown models 200k. The main thresholds are 20/25/30% because Claude Code auto-compacts at roughly 300–600k tokens.

## Left open

- **Window sizes for models other than Opus 5.5** are unverified, because Claude Code doesn't expose them to hooks or the VS Code panel.
- **Files changed by shell commands** aren't attributed to agents.

