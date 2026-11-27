# Codex Monitor

Codex Monitor is an Antigravity MCP App for watching Codex Worker logs, reading task specs and raw summaries, replaying local Codex sessions, inspecting Git changes, and checking account quota.

## Build and test

The development workspace uses Node.js 24 and the dependencies in `package-lock.json`. Build and test with:

```sh
npm run build
npm test
```

`dist/app.html` contains the complete dashboard. `dist/server.mjs` runs with Node.js alone. The tests use an isolated Codex home and plugin installation directory.

## Install

After building, run `npm run install:plugin` to copy the plugin to `~/.gemini/config/plugins/codex-monitor/`. To stage a review copy elsewhere, use `npm run install:plugin -- --target <directory>`. The target machine needs `node` on `PATH`, and Git for workspace diffs.

## Use in Antigravity

Open **Codex Monitor** from the Aux Pane or Global Sidebar, or ask for Codex Monitor in chat to open an inline card. Switch between **Live Worker**, **Sessions**, and **Git Diff**, and select a quota pill to see its source and reset time.

- **Live Worker** reads indexed runs from `$CODEX_HOME/codex-monitor/runs/` and workspace run metadata from `.codex-tasks/*.meta.json`. The run metadata supplies fields such as `runId`, `taskId`, `workDir`, `status`, `pid`, `startedAt`, `logFile`, `specFile`, and `summaryFile`.
- **Sessions** lists recent local rollouts under `$CODEX_HOME/sessions/`. Open a session to browse messages, reasoning summaries recorded by Codex, tool calls, and tool output. Load earlier entries for longer sessions.
- **Git Diff** shows changed paths and the workspace diff. The file-open action needs Antigravity's file pane support in the current view.
- **Quota** shows the latest limits recorded in local sessions. Select quota refresh to query the Codex CLI. If the query is unavailable, the dashboard uses the recorded limits.

`CODEX_HOME` defaults to `~/.codex`. Conversation actions appear when the current Antigravity view provides the required controls.
