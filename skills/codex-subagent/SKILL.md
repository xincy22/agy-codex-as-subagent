---
name: codex-subagent
description: >-
  Explicitly triggered via `/codex-subagent` (or when the user directly asks
  to use Codex) to delegate adversarial design critique, independent diff
  review, or well-scoped implementation to the local OpenAI Codex CLI
  (`gpt-6.2-sol` by default), or to enable dual-model collaboration for the
  current conversation only. NEVER activate unprompted when the user has not
  mentioned Codex or `/codex-subagent`.
---

# Codex Subagent Runbook (`/codex-subagent`)

Delegate bounded tasks to the local `codex` CLI (`codex-cli >= 0.172.0` on `PATH`) without any wrapper scripts, MCP servers, or always-on global rules.

## Activation Modes

1. **Session Collaboration Mode** (when the user types `/codex-subagent` by itself or asks to turn on Codex collaboration for this chat):
   - Stay active **only for the current conversation** (other conversations remain unaffected).
   - Acknowledge briefly in 1–2 lines that Codex collaboration is active for this conversation, then follow these checkpoints:
     - **Adversarial critique (`critic`)**: before locking in a major architecture/design choice, offer or run a read-only Codex critique to counter sycophancy.
     - **Independent review (`review`)**: after substantial or edge-case-heavy edits, run `codex exec review` before declaring completion.
     - **Spec-driven implementation (`work`)**: align requirements, non-goals, file scope, and verification commands with the user first, then delegate execution to Codex.
     - **Skip trivial work**: handle simple Q&A and tiny 1–2 line edits yourself without burning Codex time/quota.
2. **One-Shot Invocation** (when the user writes `/codex-subagent <specific request>`):
   - Execute the requested `critic` / `review` / `work` / `resume` task immediately without turning on ongoing checkpoints unless asked.

## Defaults & Model Selection

- **Default model**: `gpt-6.2-sol` with `model_reasoning_effort=high`.
- **Alternatives**:
  - `-m gpt-6.1-sol`: use if the user asks for `6.1-sol` or if `6.2-sol` feels overly terse/conservative on a specific task.
  - `-m gpt-6.2-astra`: use only when the user explicitly wants maximum reasoning horsepower on a very hard problem (smaller context window).
  - Reasoning effort (`low`, `medium`, `high`, `xhigh`, `max`, `ultra`): default `high`; lower to `medium` for fast lightweight checks.

## Critical Sandbox Guardrail

The user's global `~/.codex/config.toml` may set `sandbox_mode = "danger-full-access"`.
**NEVER run bare `codex exec` without an explicit sandbox constraint:**

- Read-only tasks (`critic` / research): always pass `-s read-only`.
- Diff review (`review`): always pass `-c sandbox_mode=read-only`.
- Code implementation (`work`): always pass `-s workspace-write --approve-for-me` (add `--worktree` if the user wants an isolated Git worktree).
- Session continuation (`resume`): `codex exec resume` does not take `-s`, so **always** pass `-c sandbox_mode=read-only` or `-c sandbox_mode=workspace-write`.
- Outside a Git repository: append `--skip-git-repo-check`.

## Cross-Platform Prompt Piping & Live Monitoring

- **Stdin piping**: always pipe multi-line prompts via stdin (`-`) instead of shell argv so quotes and UTF-8 text pass cleanly:
  - **Windows PowerShell**: `@' ... '@ | codex exec ... -` (with `$out = Join-Path $env:TEMP "codex-<mode>-$(Get-Date -Format 'HHmmss').md"`)
  - **macOS / Linux (`bash`/`zsh`)**: `codex exec ... - <<'EOF' ... EOF` (with `out="$(mktemp -t codex-XXXXXX.md)"`)
- **Clean output capture**: pass `-o <out-file>` whenever tool chatter might be long, and note the `session id` printed by Codex for follow-up `resume` turns.
- **Native live monitoring**: For non-trivial Codex runs (typically 1–3+ min), call `run_command` with `WaitMsBeforeAsync: 5000` and `NotificationTimeoutSeconds: 300`. Antigravity moves the command into its native Background Tasks panel with a live streaming log so the user can watch Codex's progress in real time, and wakes you up automatically on completion—do not poll in a loop.

## Invocation Patterns

### 1. Critic Mode (方案挑刺 / 对抗谄媚 / 只读调研)

**Windows PowerShell:**
```powershell
$out = Join-Path $env:TEMP "codex-critic-$(Get-Date -Format 'HHmmss').md"
@'
[Task / Proposal Context]
...

[Critique Rules]
- Be direct and skeptical; do NOT flatter or soften real flaws.
- Group findings strictly into 3 buckets:
  1. Blockers (hard flaws, wrong assumptions, breaking failure modes)
  2. Concrete Edge Cases (specific inputs/states that break the design)
  3. Ignorable Nits (optional polish)
- Every Blocker or Edge Case MUST state a concrete trigger scenario.
- Do NOT invent complexity or recommend over-engineered abstractions for simple problems.
'@ | codex exec -C "<WORKSPACE_DIR>" -s read-only -m gpt-6.2-sol -c model_reasoning_effort=high -o $out -
```

**macOS / Linux (`bash`/`zsh`):**
```bash
out="$(mktemp -t codex-critic-XXXXXX.md)"
codex exec -C "<WORKSPACE_DIR>" -s read-only -m gpt-6.2-sol -c model_reasoning_effort=high -o "$out" - <<'EOF'
<same structured prompt as above>
EOF
```

### 2. Review Mode (独立 Diff / 代码审查)

Review uncommitted changes (staged, unstaged, untracked) — works identically on PowerShell and POSIX shells (adjust temp path variable syntax per shell):

```bash
codex exec -C "<WORKSPACE_DIR>" review --uncommitted -m gpt-6.2-sol -c sandbox_mode=read-only -c model_reasoning_effort=high -o "<OUT_FILE>"
```

Other targets:
- Against a branch: replace `--uncommitted` with `--base <BRANCH>`.
- Specific commit: replace `--uncommitted` with `--commit <SHA>`.

### 3. Work Mode (边界清晰的高精度实现)

Before invoking `work` mode, make sure requirements, boundaries, and acceptance checks are crystal clear (aligned with the user first if anything is ambiguous).

**Windows PowerShell:**
```powershell
$out = Join-Path $env:TEMP "codex-work-$(Get-Date -Format 'HHmmss').md"
@'
[Goal]
...

[Allowed Scope & Files]
- ...

[Explicit Non-Goals (Do NOT do)]
- Do NOT refactor unrelated code.
- Do NOT add unrequested abstractions, fallback layers, or over-defensive validation.
- ...

[Acceptance Criteria & Verification Commands]
- ...

[Output]
Summarize exact files changed, edge cases handled, and verification command results.
'@ | codex exec -C "<WORKSPACE_DIR>" -s workspace-write --approve-for-me -m gpt-6.2-sol -c model_reasoning_effort=high -o $out -
```

**macOS / Linux (`bash`/`zsh`):**
```bash
out="$(mktemp -t codex-work-XXXXXX.md)"
codex exec -C "<WORKSPACE_DIR>" -s workspace-write --approve-for-me -m gpt-6.2-sol -c model_reasoning_effort=high -o "$out" - <<'EOF'
<same structured task contract as above>
EOF
```

### 4. Resume Mode (多轮追问 / 反驳 / 补修)

Reuse the `session id` from the prior turn when pushing back on Codex's critique or asking it to fix review findings (omit `--ephemeral` on sessions you may resume):

**Windows PowerShell:**
```powershell
$out = Join-Path $env:TEMP "codex-resume-$(Get-Date -Format 'HHmmss').md"
@'
<Follow-up question, pushback, or targeted fix request>
'@ | codex exec resume <SESSION_ID> -m gpt-6.2-sol -c sandbox_mode=read-only -c model_reasoning_effort=high -o $out -
```

**macOS / Linux (`bash`/`zsh`):**
```bash
out="$(mktemp -t codex-resume-XXXXXX.md)"
codex exec resume <SESSION_ID> -m gpt-6.2-sol -c sandbox_mode=read-only -c model_reasoning_effort=high -o "$out" - <<'EOF'
<Follow-up question, pushback, or targeted fix request>
EOF
```

Use `-c sandbox_mode=workspace-write` when resuming a `work` session that needs to edit files.

## Post-Run Synthesis (Your Responsibility)

1. **Counter both failure modes**:
   - Do not hide or water down real Blockers / Edge Cases Codex caught.
   - Do not blindly obey GPT's over-defensive instincts (excessive boilerplate guards, speculative abstractions, unnecessary config knobs). Separate genuine risks from over-engineering when presenting to the user.
2. **Verify `work` outputs yourself**:
   - Inspect `git diff` / changed files and run or confirm the acceptance tests before reporting success.
3. **Clean up temp files** (`$out`) when no longer needed.
