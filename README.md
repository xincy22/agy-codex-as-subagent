# agy-codex-as-subagent

A lightweight **Google Antigravity** plugin that lets Antigravity run and reuse **named, multi-turn Codex threads** directly through the local **OpenAI Codex CLI** (`gpt-6.2-sol` / `gpt-6.1-sol`)—with **zero extra bridge-LLM subagent overhead**.

- **Direct `run_command` execution (no bridge LLM)** — Antigravity invokes the bundled `codex-runner.mjs` directly via `run_command` instead of bouncing prompts through an intermediate `flash` subagent: lower latency, zero extra model/token overhead, and zero relay distortion.
- **Named multi-turn & parallel threads** — each thread (`default`, `architect`, `reviewer`, `impl`, ...) keeps its own `<scratch>/codex/<thread>/state.json`, persists Codex's `session_id`, workspace, and settings on `thread.started`, and seamlessly runs `codex exec resume` on follow-up turns (preserving full context and prompt cache). Multiple independent threads run in parallel as background commands with automatic completion wakeups.
- **Native Codex side pane (live view + mid-turn steer / queue / stop / close)** — open the conversation pane in Antigravity Desktop to watch interleaved Codex narrations, single-line collapsible command steps, and rendered Markdown + offline KaTeX LaTeX replies in real time; monitor live context window occupancy, workspace/Git branch, and session usage; steer a running turn mid-flight (`turn/steer`), gracefully stop/interrupt it (`turn/interrupt`), queue follow-up messages for automatic FIFO next-turn execution, message an idle thread directly with selectable model/effort/mode, or close any idle thread tab (deleting its conversation scratch record after inline confirmation).
- **Zero-dependency deterministic runner** — a pure-Node ESM runner (`codex-runner.mjs`) uses `codex app-server --stdio` by default (with automatic transparent fallback to `codex exec` for `review` or older CLIs), enforcing explicit sandbox/approval modes (`read-only` for discussion/review, `auto-review` with Codex Guardian for coding/execution, optional `workspace-write`, and explicit user-requested `danger-full-access`), shell-free `--request-file` input, Windows npm shim resolution, exclusive state locking, a private `control/` steer/interrupt inbox, recoverable FIFO `queue/` draining, and truncation-proof file output.
- **Zero-noise conversation thread roster hook** — a lightweight `PreInvocation` hook (`hooks/roster.mjs`) keeps Antigravity aware of which Codex subagents are currently open, running, idle, or closed in the active conversation (deduplicated by content hash and re-injected after `/compact`), while returning `{}` (zero tokens, zero cache files) in ordinary conversations without Codex threads.
- **Zero always-on global rules & zero MCP servers** — stays completely silent in ordinary conversations until you explicitly invoke `/codex-subagent` (or ask for Codex).
- **Lightweight guidance, never ties the model's hands** — explains clearly how to call and resume Codex while keeping collaboration styles (`discuss`, `critic`, `review`, `work`) flexible.

---

## Why

- **Antigravity (Gemini)** excels at open-ended alignment, communication, and orchestration, but can lean overly optimistic on engineering solutions and occasionally miss edge cases during heavy execution.
- **Codex (`gpt-6.2-sol` / `gpt-6.1-sol`)** shines as an engineering-skeptical peer for design discussions, red-team critiques, independent diff reviews, and bounded implementation.

Calling Codex directly through a deterministic runner lets Antigravity hold fast, lossless multi-round engineering discussions with Codex—challenging optimistic assumptions while trimming over-defensive bloat—without paying for an extra relay LLM hop on every turn.

---

## Requirements

1. **Google Antigravity** (App, IDE, or `agy` CLI)
2. **Node.js `>= 20`** on `PATH` (zero npm dependencies required)
3. **OpenAI Codex CLI** (`>= 0.172.0`) installed on `PATH` and logged in:
   ```bash
   npm install -g @openai/codex
   codex --version
   codex login status
   ```

---

## Install

Clone or copy this repository into Antigravity's global plugins directory as `codex-as-subagent`:

**Windows (PowerShell):**
```powershell
git clone https://github.com/xincy22/agy-codex-as-subagent.git "$env:USERPROFILE\.gemini\config\plugins\codex-as-subagent"
```

**macOS / Linux:**
```bash
git clone https://github.com/xincy22/agy-codex-as-subagent.git ~/.gemini/config/plugins/codex-as-subagent
```

The plugin is discovered automatically; no restart required. You can disable or uninstall it anytime from Antigravity's **Skills & Customizations** panel.

---

## Usage

### 1. Session Collaboration Mode (current chat only)
Type in any conversation:
```text
/codex-subagent
```
or:
```text
/codex-subagent 开启本次对话的双模型协作模式
```
Dual-model collaboration stays active **only for that conversation**, and defaults to running Codex via `codex-runner.mjs` for delegated engineering tasks (if a specialized built-in subagent like `browser` is needed instead, Antigravity will explain why rather than switching silently). Newly opened chats remain untouched.

### 2. Named Multi-Turn Codex Threads
Just ask naturally after `/codex-subagent`:
- **Engineering discussion & multi-round follow-up (`read-only`)**:
  ```text
  /codex-subagent 起一个 Codex 架构师，和我一起讨论这个问题的工程方案
  ```
  Follow up anytime ("追问一下刚才那个 Codex 架构师，如果砍掉缓存层会怎样？")—Antigravity automatically runs `action: "resume"` against that thread's `state.json` and continues the exact Codex session.
- **Adversarial design critique (`read-only`)**:
  ```text
  /codex-subagent 对我刚才这个设计方案做一次无情挑刺，别顺着我说
  ```
- **Independent diff review (`codex exec review`)**:
  ```text
  /codex-subagent review 当前未提交的改动，重点查边界条件和潜在 bug
  ```
- **Implementation & execution (`auto-review` by default, or explicit `danger-full-access`)**:
  ```text
  /codex-subagent 先和我对齐需求、Non-goals 与验收标准，确认后交给 Codex 实现
  ```
  Coding and command execution default to `auto-review` (`workspace-write` + Codex Guardian auto-review). If you explicitly want unrestricted access for a task, just ask for `full access` / `danger-full-access`.
- **Model & effort override**: defaults to `gpt-6.2-sol` (`effort: high`); mention `gpt-6.1-sol`, `gpt-6.2-astra`, or an effort level (`low`..`ultra`) anytime.

### 3. Live Codex Side Pane (Antigravity Desktop)

Click the **Codex** pill in chat to open or toggle the native side pane. Antigravity surfaces the pill once per conversation when it starts or resumes a Codex thread.

The sidecar uses Antigravity's `sidecar_sdk` to read runner artifacts from the owning conversation's `scratch/codex/` directory and live context occupancy from the matching Codex rollout under `~/.codex/sessions/`. It streams interleaved Codex narrations, single-line collapsible commands/edits, inline `You · Steered` bubbles, and rendered Markdown + offline KaTeX math replies in real time, displays workspace/Git branch and context/quota details, and lets you steer an active turn mid-flight (`Steer`), gracefully interrupt it (`Stop`), queue follow-up messages (`Queue`, automatically dispatched in FIFO order when the active turn completes), close/delete idle thread tabs (removing `<scratch>/codex/<thread>/` with two-step inline confirmation), or send direct messages to an idle thread with selectable model, reasoning effort, and execution mode (all control routes are `POST`-only and guarded by `x-sidecar-token`, the thread's exclusive lock, `expectedRunId`/`expectedLastRunId`, trusted full-access authorization records, and safe mode defaults that never silently inherit `danger-full-access`). The pane is native to Antigravity and has zero dependencies on CDP or `obsidian-prism`.

Meanwhile, `hooks/roster.mjs` keeps Antigravity automatically synced with the conversation's live Codex subagent roster whenever threads start, finish, receive direct side-pane messages, or get closed from the tab bar—without injecting anything in conversations that do not use Codex.

To inspect or continue a thread in your terminal, copy its session ID and run `codex resume <SESSION_ID>`. You can also use `codex resume --include-non-interactive` to find it in the picker because local `codex exec` sessions are stored with `source: "exec"`. External terminal turns bypass the plugin's lock and pane journal.

---

## Testing

Run the zero-dependency unit test suite (requires Node.js `>= 20`):

```bash
node --test test/codex-runner.test.mjs test/codex-pane.test.mjs test/codex-hook.test.mjs
```

---

## Repository Layout

```text
agy-codex-as-subagent/
├── plugin.json                                     # Plugin manifest
├── hooks.json                                      # Zero-noise PreInvocation thread-roster hook config
├── hooks/
│   └── roster.mjs                                  # Conversation-scoped Codex subagent roster scanner & deduplicated hook
├── skills/
│   └── codex-subagent/
│       ├── SKILL.md                                # Direct runner runbook & collaboration guide
│       └── scripts/
│           └── codex-runner.mjs                    # Zero-dependency deterministic Codex CLI runner
├── sidecars/
│   └── codex_pane/
│       ├── sidecar.json                            # Native sidecar manifest
│       ├── main.mjs                                # Conversation-scoped artifacts, rollout telemetry, steer/queue/stop/delete & asset routes
│       ├── index.html                              # Pane markup
│       ├── styles.css                              # Pane styles
│       ├── app.js                                  # Live timeline, Markdown/KaTeX renderer, composer, tab close & context meter
│       └── vendor/katex/                           # Offline KaTeX 0.19.1 assets (JS, woff2-only CSS & fonts)
├── test/
│   ├── codex-runner.test.mjs                       # Runner unit, app-server, control/queue & security tests
│   ├── codex-pane.test.mjs                         # Pane API, control/queue, thread delete & UI tests
│   └── codex-hook.test.mjs                         # PreInvocation roster hook & CLI tests
├── README.md                                       # User docs (not loaded into agent context)
└── LICENSE                                         # MIT
```

## License

[MIT](./LICENSE)
