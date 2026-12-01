# agy-codex-as-subagent

An ultra-minimal **Google Antigravity** plugin that delegates adversarial design critique, independent diff review, and spec-driven implementation to the local **OpenAI Codex CLI** (`gpt-6.2-sol` / `gpt-6.1-sol`).

- **Zero scripts, zero MCP servers, zero background daemons** — literally 2 runtime text files (`plugin.json` + `SKILL.md`).
- **Zero always-on global rules** — stays completely silent in ordinary conversations until you explicitly invoke `/codex-subagent` (or ask for Codex).
- **Session-scoped or one-shot** — turn on dual-model collaboration for a single conversation with `/codex-subagent`, or fire a single critique / review / implementation task directly.
- **Explicit sandbox guardrails** — always overrides global `~/.codex/config.toml` defaults (`read-only` for critique & review, `workspace-write --approve-for-me` for bounded implementation).
- **Native live monitoring** — relies on Antigravity's built-in Background Tasks log streaming and completion wakeups instead of custom job-polling scripts.

---

## Why

- **Antigravity (Gemini)** excels at open-ended alignment, communication, and orchestration, but can lean sycophantic on ideas or occasionally miss edge cases during heavy execution.
- **Codex (GPT-6.2-Sol / GPT-6.1-Sol)** can feel overly defensive in free-form chat, yet shines as a skeptical red-team critic and high-precision, spec-driven implementer once boundaries are explicit.

This plugin pairs them cleanly: Antigravity aligns requirements with you, delegates bounded critique / review / implementation to Codex, and synthesizes Codex's output by keeping real blockers while filtering out over-defensive boilerplate.

---

## Requirements

1. **Google Antigravity** (App, IDE, or `agy` CLI)
2. **OpenAI Codex CLI** (`>= 0.172.0`) installed on `PATH` and logged in:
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
Dual-model collaboration stays active **only for that conversation** (design critiques before major decisions, diff reviews after big edits, spec-driven delegation for tricky tasks). Newly opened chats remain untouched.

### 2. One-Shot Delegation
- **Adversarial design critique (`read-only`)**:
  ```text
  /codex-subagent 对我刚才这个设计方案做一次无情挑刺，别顺着我说
  ```
- **Independent diff review (`codex exec review`)**:
  ```text
  /codex-subagent review 当前未提交的改动，重点查边界条件和潜在 bug
  ```
- **Spec-driven implementation (`workspace-write --approve-for-me`)**:
  ```text
  /codex-subagent 先和我对齐需求、Non-goals 与验收标准，确认后交给 Codex 实现
  ```
- **Model override**: defaults to `gpt-6.2-sol` (`model_reasoning_effort=high`); mention `gpt-6.1-sol` or `gpt-6.2-astra` anytime to override.

---

## Repository Layout

```text
agy-codex-as-subagent/
├── plugin.json                        # Plugin manifest
├── skills/
│   └── codex-subagent/
│       └── SKILL.md                   # Complete cross-platform runbook
├── README.md                          # User docs (not loaded into agent context)
└── LICENSE                            # MIT
```

## License

[MIT](./LICENSE)
