---
name: codex-subagent
description: >-
  Explicitly triggered via `/codex-subagent` (or when the user directly asks
  to use or discuss with Codex) to run and reuse named, multi-turn Codex
  threads backed directly by the local OpenAI Codex CLI (`gpt-6.2-sol` by
  default) via `run_command` and `codex-runner.mjs`—no extra bridge LLM
  subagent needed—or to enable dual-model collaboration for the current
  conversation only. NEVER activate unprompted when the user has not mentioned
  Codex or `/codex-subagent`.
---

# Codex Direct Runner (`/codex-subagent`)

Talk directly to the local OpenAI Codex CLI (`codex-cli >= 0.172.0`, Node.js `>= 20`) through the bundled `codex-runner.mjs` script via `run_command`—with zero extra bridge-LLM latency or token overhead, durable per-thread session resume, parallel background execution, and deterministic sandbox guardrails. Adapt your prompts naturally to the task; don't force rigid templates.

## Activation Discipline

- **Never activate unprompted** in ordinary conversations where the user did not mention Codex or `/codex-subagent`.
- **Session Collaboration Mode** (`/codex-subagent` by itself or "开启本次对话的双模型协作"): stay active **only for this conversation**, acknowledge briefly in 1–2 lines, and bring Codex in for non-trivial design discussion, critique, diff review, or bounded implementation (skip trivial Q&A / tiny edits).
- **Prefer Codex directly once activated**: while `/codex-subagent` is active in this conversation, default to running Codex via `codex-runner.mjs` for delegated engineering research, review, or implementation rather than silently falling back to built-in Gemini subagents (`research` / `self`). If a task genuinely calls for a specialized built-in subagent (e.g. `browser` for live web UI, `image-generator` for images, or Codex is unavailable), briefly tell the user why instead of switching silently.
- **One-Shot Invocation** (`/codex-subagent <request>`): handle that request with Codex directly without turning on ongoing checkpoints unless asked.

## Core Rules

1. **Never run bare `codex`**: always invoke Codex through `<skill-dir>/scripts/codex-runner.mjs` using `--request-file`. Derive `<skill-dir>` from the exact path of this `SKILL.md` in `<skills>` (`<skill-dir>/scripts/codex-runner.mjs`). If the runner file does not exist on disk, stop and report a clear setup error rather than falling back to raw `codex`.
2. **Never interpolate prompts or caller options into shell arguments**: always write a JSON request file via `write_file` and pass only the runner path and `--request-file` path to `run_command`.
3. **Never silently escalate permissions**: use `read-only` for discussion/critique/review and `auto-review` for coding/execution unless the user explicitly asks for `workspace-write` or `danger-full-access`.

## Named Multi-Turn & Parallel Codex Threads

Give each thread a directory at `<Artifact Directory Path>/scratch/codex/<thread>/`. Use a short lowercase slug such as `default`, `architect`, `reviewer`, or `impl`.

- `state.json` holds the thread's session binding and turn summaries.
- `turn-<id>-request.json` contains the request for one attempt.
- `turn-<id>-events.jsonl` is the event journal. `codex-runner.mjs` derives this path alongside `turn-<id>-output.md` unless the request supplies `eventsFile`.
- `turn-<id>-output.md` contains the final Markdown reply.

Choose a unique turn stem for every attempt, including retries. Use `turn-1` for the first attempt, or `turn-<N>-<short-tag>` when concurrent submissions might choose the same turn number. Use the same stem for the request, output, and journal so attempts cannot overwrite one another. Keep the output and journal paths distinct from the prompt and state paths.

### Step 1: Write `turn-<id>-request.json` (`write_file`)

- **Turn 1 (`exec` or `review`)**:
  ```json
  {
    "action": "exec",
    "cwd": "/abs/path/to/workspace",
    "mode": "read-only",
    "model": "gpt-6.2-sol",
    "effort": "high",
    "stateFile": "<Artifact Directory Path>/scratch/codex/<thread>/state.json",
    "outputFile": "<Artifact Directory Path>/scratch/codex/<thread>/turn-1-output.md",
    "prompt": "<your message to Codex>"
  }
  ```
- **Turn 2+ (`resume` in the same `<thread>`)**:
  - Use `"action": "resume"` **only if** the prior turn established a valid `sessionId` in `state.json`. If a fresh `exec` failed before persisting a session, do not silently resume an older unrelated thread.
  - Omit `session`, `cwd`, `mode`, `model`, and `effort` to inherit them automatically from `state.json` (preserving full context and prompt cache), **or explicitly include any field you want to override** for this turn (e.g. `"mode": "auto-review"` when moving from design discussion to implementation, or `"mode": "read-only"` to drop back down):
    ```json
    {
      "action": "resume",
      "stateFile": "<Artifact Directory Path>/scratch/codex/<thread>/state.json",
      "outputFile": "<Artifact Directory Path>/scratch/codex/<thread>/turn-2-output.md",
      "prompt": "<your follow-up or pushback to Codex>"
    }
    ```

### Step 2: Run `codex-runner.mjs` (`run_command`)

Invoke with single quotes around both paths (escape embedded single quotes cleanly if any: `'\''` in POSIX shells, `''` in PowerShell):

```text
node '<skill-dir>/scripts/codex-runner.mjs' --request-file '<Artifact Directory Path>/scratch/codex/<thread>/turn-<id>-request.json'
```

- Set `WaitMsBeforeAsync: 5000`, `NotificationTimeoutSeconds: 300`, and a clear `toolSummary` (e.g. `Codex Architect turn 1` or `Codex diff review`).
- **Async & parallel execution**: if a run backgrounds, do **not** poll in a loop—either launch additional independent threads (with distinct `<thread>` names) in parallel or stop calling tools and wait for the automatic task-completion notification.
- **Git isolation (optional)**: if you want Codex to implement edits without touching the main working tree, create a dedicated `git worktree` first and pass its path as `cwd`.

### Step 3: Read & Handle the Result

1. Check the `CODEX_RUNNER_RESULT` footer at the end of stdout (or read `state.json` via `read_file` if stdout was truncated). `RUN_ID` identifies this runner attempt. `EVENTS_FILE` gives the path to its JSONL event journal.
2. **On `STATUS=completed` and `REPLY_READY=true`**:
   - Read `<OUTPUT_FILE>` via `read_file` (continuing through remaining lines if chunked) so nothing is dropped.
   - Surface Codex's real engineering findings honestly—don't hide genuine blockers or failure modes it caught, and don't blindly adopt over-defensive bloat.
3. **On `STATUS=failed` or `STATUS=interrupted` (or non-zero exit)**:
   - Do **not** silently retry (especially in `auto-review` / `workspace-write` / `danger-full-access`, where partial edits may already exist).
   - Inspect `state.json` and the error output, and report `STATUS`, `EXIT_CODE`, `SESSION_ID` (if persisted), and `STATE_FILE` clearly.

## Live Conversation Pane (`Codex` sidecar)

When starting or resuming a Codex thread in Antigravity Desktop, emit this clickable native pill once in the chat so the user can open or toggle the live viewer in the side pane. Skip it on later turns if the chat already contains it.

[Codex](sidecar://codex-as-subagent/codex_pane/)

The user can also steer an active turn mid-flight (`Steer`), interrupt it (`Stop`), queue follow-up messages (`Queue`), send direct turns to an idle thread, or close/delete idle thread tabs directly from the side pane. A lightweight `PreInvocation` hook (`hooks/roster.mjs`) automatically injects a compact roster summary whenever this conversation's Codex threads change (including after `/compact` or tab deletion); closed threads are removed from `scratch/codex/` and should not be resumed as existing threads.

For terminal handoff, local `codex exec` sessions are stored with `source: "exec"`. The user can inspect or continue a thread in the interactive CLI with `codex resume <SESSION_ID>` or find it in the picker with `codex resume --include-non-interactive`. External terminal turns bypass the plugin's lock and pane journal.

## Request Fields Reference

| Field | Values & Notes |
| :--- | :--- |
| `action` | `"exec"` (Turn 1 default), `"resume"` (Turn 2+ default), or `"review"` (always `read-only`) |
| `transport` | `"auto"` (default: `codex app-server --stdio` for live mid-turn `Steer`/`Stop`, with automatic fallback to `codex exec` for `review` or older CLIs), `"app-server"`, or `"exec"` |
| `mode` | `"read-only"` (default for discussion/critique/inspection), `"auto-review"` (default for coding/execution: `workspace-write` + Codex Guardian auto-review), `"workspace-write"` (strict workspace-only sandbox), or `"danger-full-access"` (**only** when the user explicitly requests full access—never self-escalate; `review` forces `read-only`) |
| `model` | `"gpt-6.2-sol"` (default), `"gpt-6.1-sol"` (if `6.2-sol` feels overly terse), `"gpt-6.2-astra"` (max reasoning depth, smaller context) |
| `effort` | `"low"`, `"medium"`, `"high"` (default), `"xhigh"`, `"max"`, `"ultra"` |
| `reviewTarget` | `"uncommitted"`, `"base:<branch>"`, or `"commit:<sha>"` — **mutually exclusive** with `prompt` / `promptFile`! For custom review focus, use `action: "review"`, omit `reviewTarget`, and state scope + focus inside `prompt`. |
| `cwd` | Target repository/directory path (inherited automatically on `resume`) |
| `skipGitRepoCheck` | `true` only when deliberately running outside a Git repository |
| `prompt` / `promptFile` | Inline UTF-8 prompt string or path to an existing prompt file (mutually exclusive) |
| `eventsFile` | Optional path for this attempt's JSONL event journal. Defaults to `turn-<id>-events.jsonl` alongside `turn-<id>-output.md`. |

## Optional Collaboration Tips (Recommended, Not Rigid)

Choose when to work directly or involve Codex based on the task and each model's strengths. Each option below is a recommendation.

- **Multi-turn discussion** can help when a design tradeoff is still open. Share the problem, constraints, and code paths, then resume the same thread as needed to test simpler alternatives.
- **Parallel bounded subtasks** can run in separate named Codex threads when the work splits cleanly into independent tracks with disjoint file ownership or separate Git worktrees.
- **Independent skeptical review** can surface blockers and concrete failure scenarios. Ask Codex to distinguish them from minor issues.
- **Bounded implementation**: align scope, explicit non-goals, and verification commands before running with `mode: "auto-review"` (or `"workspace-write"`, or `"danger-full-access"` only if explicitly requested); inspect `git diff` and run verification yourself afterward.
