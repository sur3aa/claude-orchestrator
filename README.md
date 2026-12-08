# Claude Orchestrator

Local orchestration for Claude Code on Windows. It does four things:

- Watches the context use of the main agent and each subagent.
- Checkpoints subagents before they get too large, and hands their work to a replacement.
- Prepares a master handoff before the main agent runs out of room.
- Lets a fresh session pick up where the last one stopped.

A VS Code sidebar and status bar show what is happening.

It runs entirely on Claude Code hooks, local JSON files and VS Code file watchers. It makes **no AI calls, uses no external services and runs no background process.**

```
C:\dev\claude-orchestrator
  engine/            hook.js (all hook events), statusline.js, cli.js, lib/ (no dependencies)
  extension/         VS Code extension (TypeScript, no framework)
  install/           install.js / uninstall.js (merge into ~/.claude/settings.json, with backup)
  test/              engine + installer tests (node --test)
  docs/design.md     design record
```

## Install (only after you approve)

```powershell
cd C:\dev\claude-orchestrator
node install\install.js --dry-run       # shows every change; writes nothing
node install\install.js --extension     # backs up settings.json, adds hooks + status line, installs the extension
```

The installer:

- **backs up** `~/.claude/settings.json` to `~/.claude/backups/settings.json.pre-orchestrator-<time>`.
- **appends** one hook per event next to any hooks you already have. Nothing is removed.
- adds the status line **only if you have none**.
- creates `~/.claude/orchestrator/config.json` with defaults if it doesn't exist.
- installs the extension from `extension/claude-orchestrator.vsix` (about 53 KB).

To remove it: `node install\uninstall.js --extension`. This removes only what the installer added. State, handoffs and config are kept.

After installing, reload VS Code and start a new Claude Code session.

## Where things live

| What | Where |
|---|---|
| Global switch, exclusions, thresholds | `~/.claude/orchestrator/config.json`, editable from the sidebar's **Controls** tab |
| Per-project state (tasks, agents, handoffs, analytics, history) | `<project>/.claude/orchestrator/`. It contains a `.gitignore` of `*`, so it never shows up in git |
| Readable summary | `<project>/.claude/orchestrator/project-state.md` |
| Master handoff | `<project>/.claude/orchestrator/handoffs/MASTER.md`, plus `M-xxxx-master.md` |
| Subagent handoffs and replacement briefs | `<project>/.claude/orchestrator/handoffs/T-xxxx-*.md` |
| Errors (the hooks fail open) | `~/.claude/orchestrator/logs/errors.log` |

**Which project a session belongs to:** the folder Claude Code was opened in (`CLAUDE_PROJECT_DIR`). Paths are compared case-insensitively, ignoring slash direction and trailing separators. `C:\SHOP` never matches `C:\SHOP2`.

Your home folder, drive roots, missing folders and `~/.claude` itself are never orchestrated.

## Using it

- **Sidebar:** click the Claude Orchestrator icon in the Activity Bar. The tabs are:
  - **Overview**
  - **Agents** (filters; click an agent to expand it)
  - **Context** (charts, spikes and timeline; each chart has a data table)
  - **Handoffs** (view or open documents)
  - **Brain** (network view or compact list)
  - **Controls**
- **Status bar:** shows something like `MAIN ≈42% | AGENTS 3 | ACTIVE 2 | HANDOFF READY`. Click it to open the sidebar.
- **Controls tab:**
  - the global ON/OFF switch (turning it off asks for confirmation)
  - this project ON/OFF
  - excluded projects (add or remove)
  - thresholds, and switches for analytics, Brain view and the status bar
  - monitoring status
- **CLI:** `node engine\cli.js status|on|off|project on|off|task cancel <id>|checkpoint`

### What happens automatically

1. **Each subagent** gets the checkpoint rules when it starts.
2. **When a subagent passes its limit** (20 min or 30% context by default), its next tool call is refused with `ORCHESTRATOR CHECKPOINT`. It may make up to 6 read-only calls. Its final reply becomes its handoff (`T-xxxx-<agent>-handoff.md`). If it doesn't write one, the engine asks once, then writes an automatic handoff from what it knows.
3. **The main agent is told** to launch exactly one replacement for each checkpointed task, with a prompt starting `[orch-task:T-xxxx]`. A Stop hook enforces this once per task.
4. **The replacement** automatically receives a brief: the original task, every earlier handoff, and the rule not to redo verified work.
5. **Duplicate launches are refused.** That covers a second agent for a task that is still running, relaunching a completed task, and an identical prompt while it is running. Adding `[orch-force]` overrides this.
6. **After 4 agents on one task** (`maxAttemptsPerTask`), the task is marked *needs attention* instead of looping.
7. **Main agent thresholds:**
   - at 50% it gets a single warning.
   - at 65% new subagent launches are paused. It's told to let running agents finish, then reply with master-handoff notes. The engine saves those notes and adds tasks, agents, handoffs and files to them.
   - at 75% the reminders get more frequent.
   - When the handoff is ready and no agents are running, Claude Code and VS Code both tell you to start a fresh session.
8. **A fresh session** (startup or `/clear`) in that project loads the unused master handoff and is told to report: recovery result, previous status, outstanding tasks, active agents and its first actions. A session that ended without a handoff gets an automatic checkpoint, and running agents from it are marked *interrupted* and queued for replacement.

### Verify a subagent handoff yourself

1. Temporarily set **Context checkpoint** to 1% in **Controls**, or **Runtime limit** to 1 min.
2. Ask Claude Code to run a multi-step subagent task. After the agent's second tool call it reaches the checkpoint.
3. In the sidebar, check each of these:
   - **Agents:** the agent goes *Handoff required → Waiting*.
   - **Handoffs:** `H-0001` appears.
   - **Agents (replacement):** expand the new agent to see *Replaces …*.
   - **Brain:** a dashed replacement edge appears.
4. Open `handoffs/T-0001-…-handoff.md` and `T-0001-brief.md`.
5. Put the limit back.

This exact flow was run live with Claude Haiku during development (see docs/design.md, "Live verification").

### Start a fresh session and recover

When the status bar shows **HANDOFF READY**, or you get a notification:

1. Open a new Claude Code session in the same folder. A new tab, `/clear`, or restarting VS Code all work.
2. Send any message, for example "continue". The session reports what it recovered and carries on.

A handoff is loaded only once. Later sessions just get a short list of outstanding tasks.

## What is measured, and how honestly

| Value | Status | Source |
|---|---|---|
| Main-agent context **tokens** | **Real** | API-reported usage of the latest request in Claude Code's session log (input + cache read + cache creation) |
| Main-agent context **%** | **Actual** in terminal sessions with the status line (Claude Code reports the window size). **Derived (≈)** in the VS Code panel | tokens ÷ window. The VS Code panel does not run the status line, so the window comes from earlier status-line readings or from config: `claude-opus-5-5` = 1,000,000, others 200,000 |
| Subagent tokens | **Real** | Each subagent's own log (`<session>/subagents/agent-<id>.jsonl`) |
| Subagent % | **Derived (≈)** | tokens ÷ configured window. Claude Code never reports a window size for subagents. Readings lag by one tool call, because the agent's first token count is written to its log only after its first tool call |
| Runtime, tool calls, files changed by Write/Edit | **Real** | Hook events |
| Files changed by shell commands | **Not tracked** | |
| Cause of a context spike | **Not claimed** | The dashboard shows the hook event recorded just before a jump, labelled as a correlation |
| Cost, rate limits, weekly usage | **Unavailable** | Not exposed to hooks |

In the UI, `42%` means actual, `≈42%` means derived from real tokens and an assumed window, and `—` means unavailable. An unavailable value is never shown as 0.

**Check the window sizes.** If the context window of a model you use isn't 200k (or 1M for Opus 5.5), set it under `contextWindows` in the config. Otherwise every percentage for that model is off. A window is raised automatically if a session goes past it.

**Subagent baseline.** A fresh subagent already uses about 35–40k tokens before doing anything. On a 200k-window model, the default 30% limit leaves only about 22k tokens of working room. If an agent *starts* above the limit, only the runtime limit applies to it.

## Cost and resource use (measured)

- **Claude tokens used by monitoring: zero.** Hooks and the dashboard never call a model. The only token cost is what you'd spend anyway on continuity:
  - the checkpoint instructions added to each subagent (about 250 tokens)
  - the handoff replies
  - the recovery text loaded into a fresh session (up to about 9,000 characters, configurable)
  - short notices to the main agent at the thresholds
- **Hook overhead:** about 45–55 ms per hook call, measured median. That is mostly Node start-up. Tool calls by the main agent run two hooks (Pre and Post); the Pre hook returns immediately without touching state. Each hook process lives for about 50 ms.
- **Extension:**
  - no polling; it refreshes when `state.json` or `config.json` changes.
  - a 60-second tick runs only while the sidebar is visible, to keep runtimes current.
  - a refresh takes about 5 ms and about 0.5 MB of heap (20 tasks and 20 agents).
  - the package is 53 KB.
  - idle CPU is effectively zero.
- **Disk:** about 35 KB of state per project. Analytics are append-only and rotate at 2 MB; old finished tasks are archived after 150.

## Switches

- **Global OFF:** every hook exits immediately after reading `config.json`. There's no monitoring, no handoffs and no recovery, and nothing is written. The hooks stay registered, so turning it back on needs no reinstall. Node still starts for each hook, about 40 ms. Run `uninstall.js` for a true zero.
- **Project OFF (exclusion):** that project's state is never read or written. It's kept intact, and turning the project back on resumes with its history. Rules apply to the folder and its subfolders, and the most specific rule wins.

## Limitations (Claude Code, December 2026, v2.1.339)

- **No hook can stop an agent mid-thought.** Checkpoints happen at the agent's next tool call. A long single model turn finishes first.
- **Only the main agent can start agents.** Replacement relies on the main agent following the injected instruction, which the Stop hook enforces once per task. If you tell it not to, it won't.
- **Hooks can't open a new session.** Starting the fresh session is your click.
- **Agents can't write under `.claude/` without a permission prompt.** That's why handoffs are taken from the agents' replies instead of file writes.
- **Context injected after a tool call is sometimes treated cautiously by the model**, like content inside a tool result. The trusted channels are used for everything that matters: subagent start, prompt submit and Stop.
- **The VS Code chat panel doesn't show Claude Code's status line.** The VS Code status bar item replaces it there.

## Tests

```powershell
npm test                                   # engine + installer: 31 tests
cd extension; npm test                     # view model + webview render: 6 tests
node test-vscode\run-activation.js         # real VS Code activation in an isolated instance
node test-vscode\preview.js <outDir>       # PNG screenshots of every tab (headless Edge)
```
