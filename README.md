# Antigravity Codex Suite (`codex-worker` + `codex-monitor`)

A cohesive workflow + visual observability suite for running local OpenAI Codex CLI (`codex exec`) inside **Google Antigravity**:

- **`skills/codex-worker`** — Architect + Worker + Reviewer orchestration skill that delegates coding/research specs to local `codex exec`, streams live logs (`-run.log`), writes structured run metadata (`.meta.json`), indexes runs globally (`$CODEX_HOME/codex-monitor/runs/`), and attributes each run to its originating Antigravity conversation.
- **`plugins/codex-monitor`** — Native Antigravity MCP App plugin (`open_codex_monitor`) styled after the OpenAI Codex Desktop App, rendering live worker runs, clean session activity timelines, Antigravity conversation grouping/scoping, workspace Git diffs, and Codex quota status directly inside Antigravity.

---

## Architecture / 工作流架构

```text
Google Antigravity (Gemini / Opus)
  ├─ 1. Design spec & write .codex-tasks/<id>-spec.md
  ├─ 2. Dispatch via codex-worker (run-codex.ps1 / run-codex.sh)
  │       ├─ Pipes UTF-8 spec via stdin -> `codex exec`
  │       ├─ Streams live `<id>-run.log` + writes `<id>.meta.json`
  │       └─ Records run index + Antigravity conversationId/title -> $CODEX_HOME/codex-monitor/runs/
  ├─ 3. Inspect live progress & clean Codex threads via Codex Monitor (MCP App)
  │       └─ Open from Aux Pane, Global Sidebar, or `open_codex_monitor` chat card
  └─ 4. Review `git diff` + run independent tests -> approve or `resume --last` rework
```

---

## Features / 核心特性

### 1. `codex-worker` Skill (`skills/codex-worker`)
- **Strict Architect / Worker / Reviewer Separation**: Antigravity owns design & acceptance review; Codex runs inside `workspace-write` or `read-only` sandboxes and is forbidden from auto-committing.
- **UTF-8 Stdin Spec Contract**: Avoids shell escaping/truncation and Windows encoding issues when passing long specs and prompts.
- **Per-Task Overrides**: Optional `-Model` (`--model`) and `-ReasoningEffort` (`--reasoning-effort`: `minimal` | `low` | `medium` | `high` | `xhigh` | `max` | `ultra`) flags without mutating `~/.codex/config.toml`.
- **Clean Git Hygiene**: Automatically registers `.codex-tasks/` in `.git/info/exclude` rather than touching tracked `.gitignore`.
- **Live Observability & Attribution**: Writes `<task-id>-run.log`, `<task-id>.meta.json`, global run index entries under `$CODEX_HOME/codex-monitor/runs/`, and Antigravity attribution (`antigravityConversationId`, `antigravityProjectId`, `antigravityConversationTitle`).

### 2. `codex-monitor` MCP App Plugin (`plugins/codex-monitor`)
- **Codex Desktop-Inspired UI**: Clean dark/light-aware Antigravity UI for browsing **Live Worker** runs, **Sessions**, and **Git Diff**.
- **Antigravity Conversation Grouping & Scoping**: Groups sessions by their calling Antigravity conversation (falling back to standalone local sessions when unlinked) and resolves historical conversation titles locally from Antigravity's `conversation_summaries.db` via `node:sqlite`.
- **Noise-Filtered Activity Timeline**: Filters internal developer/system tool harness messages, inherited parent session metadata leaks, and empty encrypted/scaffold stubs so threads show real prompts, reasoning summaries, tool calls, commands, and replies.
- **Quota & Status Tracking**: Displays latest local session rate-limit windows (`5h` / `7d`) with manual refresh support via Codex CLI.

---

## Prerequisites / 环境依赖

- **Google Antigravity** (IDE / Desktop)
- **OpenAI Codex CLI** (`@openai/codex`) installed and authenticated (`codex login` or desktop app session)
- **Node.js 22.5+** (Node.js 24 recommended; uses built-in `node:sqlite`) and `npm`
- **Git** (initialized baseline repository for `git diff` review)
- **Windows**: PowerShell 7 (`pwsh`) or Windows PowerShell 5.1; **macOS / Linux**: `bash`

---

## Quick Install / 一键安装

Clone the repository and run the unified installer:

```powershell
# Windows (PowerShell)
git clone https://github.com/zilu-fuck/antigravity-codex-suite.git
cd antigravity-codex-suite
pwsh -NoProfile -ExecutionPolicy Bypass -File .\install.ps1
```

```bash
# macOS / Linux
git clone https://github.com/zilu-fuck/antigravity-codex-suite.git
cd antigravity-codex-suite
chmod +x ./install.sh
./install.sh
```

Default installation targets:
- Skill: `~/.gemini/config/skills/codex-worker`
- Plugin: `~/.gemini/config/plugins/codex-monitor`

Custom targets are supported via `-SkillTarget` / `-PluginTarget` (`install.ps1`) or `--skill-target` / `--plugin-target` (`install.sh`). After installing, reload plugins / MCP servers in Antigravity and open **Codex Monitor** from the sidebar/aux pane or prompt `"打开 Codex Monitor"`.

---

## Repository Structure / 目录结构

```text
antigravity-codex-suite/
├── README.md
├── LICENSE
├── .gitignore
├── install.ps1                  # Windows one-command installer (skill + plugin)
├── install.sh                   # macOS / Linux one-command installer (skill + plugin)
├── skills/
│   └── codex-worker/            # Antigravity Agent Skill + ps1/sh launchers + Pester tests
└── plugins/
    └── codex-monitor/           # Antigravity MCP App plugin (server + UI + tests)
```

---

## Development & Verification / 本地开发与测试

Run skill tests:

```powershell
pwsh -NoProfile -ExecutionPolicy Bypass -File .\skills\codex-worker\tests\run-codex.Tests.ps1
```

Run plugin build and tests:

```bash
cd plugins/codex-monitor
npm ci
npm run build
npm test
```

---

## Credits & License / 致谢与开源协议

- `skills/codex-worker` is built upon and extends **[lbc9168/antigravity-codex-worker](https://github.com/lbc9168/antigravity-codex-worker)** (MIT License, Copyright (c) 2026 Bingcai Liu), whose workflow was inspired by [khanhbkqt/spawn-agent](https://github.com/khanhbkqt/spawn-agent).
- Distributed under the [MIT License](./LICENSE).
