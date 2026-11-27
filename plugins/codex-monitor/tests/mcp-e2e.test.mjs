import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const runCommand = promisify(execFile);
const repo = fileURLToPath(new URL("..", import.meta.url));
const resourceUri = "ui://codex-monitor/dashboard.html";

async function callTool(client, name, args) {
  const result = await client.callTool({ name, arguments: args });
  assert.notEqual(result.isError, true, `${name} returned ${JSON.stringify(result.content)}`);
  assert.ok(result.structuredContent, `${name} returned no structured content`);
  return result;
}

test("installs and serves the bundled MCP App from a temp directory without node_modules", {
  timeout: 30_000,
}, async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "codex-monitor-mcp-"));
  const target = path.join(root, "standalone plugin");
  const codexHome = path.join(root, "codex");
  const workDir = path.join(root, "work");
  const tasks = path.join(workDir, ".codex-tasks");
  const sessions = path.join(codexHome, "sessions");
  const runs = path.join(codexHome, "codex-monitor", "runs");
  const env = {
    ...getDefaultEnvironment(),
    CODEX_HOME: codexHome,
    ANTIGRAVITY_APP_DATA_DIR: path.join(root, "antigravity"),
    ANTIGRAVITY_LS_ADDRESS: "",
    ANTIGRAVITY_CSRF_TOKEN: "",
    GIT_CONFIG_GLOBAL: path.join(root, "gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
  };
  let client;
  t.after(async () => {
    try {
      await client?.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  await Promise.all([tasks, sessions, runs].map((dir) => mkdir(dir, { recursive: true })));

  await runCommand(process.execPath, [path.join(repo, "scripts", "install-plugin.mjs"), "--target", target], {
    cwd: root, env, windowsHide: true,
  });
  const manifest = JSON.parse(await readFile(path.join(target, "plugin.json"), "utf8"));
  assert.equal(manifest.name, "codex-monitor");
  assert.equal(manifest.displayName, "Codex Monitor");
  assert.equal(manifest.logo, "assets/logo.svg");
  assert.ok(manifest.suggestedPrompts.length <= 3);
  assert.ok(Object.keys(manifest).every((key) => [
    "name", "displayName", "version", "description", "logo", "suggestedPrompts",
  ].includes(key)));
  assert.match(await readFile(path.join(target, manifest.logo), "utf8"), /<svg\b/i);

  const config = JSON.parse(await readFile(path.join(target, "mcp_config.json"), "utf8"));
  assert.deepEqual(config, {
    mcpServers: {
      monitor: { command: "node", args: ["${PLUGIN_ROOT}/dist/server.mjs"] },
    },
  });
  const serverPath = path.join(target, "dist", "server.mjs");
  const appHtml = await readFile(path.join(target, "dist", "app.html"), "utf8");
  for (const directory of [root, target, path.dirname(serverPath)]) {
    await assert.rejects(access(path.join(directory, "node_modules")), { code: "ENOENT" });
  }
  assert.match(appHtml, /<script\b/i);
  assert.match(appHtml, /<style\b/i);
  assert.doesNotMatch(appHtml, /<script\b[^>]*\bsrc\s*=/i);
  assert.doesNotMatch(appHtml, /<link\b[^>]*\brel\s*=\s*(?:"stylesheet"|'stylesheet'|stylesheet\b)/i);

  const startedAt = new Date().toISOString();
  const logFile = path.join(tasks, "inspect.log");
  const specFile = path.join(tasks, "inspect.spec.md");
  const summaryFile = path.join(tasks, "inspect.summary.md");
  const metaFile = path.join(runs, "run-fixture.json");
  const sessionPath = path.join(sessions, "rollout-fixture.jsonl");
  const otherSessionPath = path.join(sessions, "rollout-other.jsonl");
  const standaloneSessionPath = path.join(sessions, "rollout-standalone.jsonl");
  const writeFixture = (file, contents) => writeFile(file, contents, "utf8");
  const writeSession = (file, id) => writeFixture(file, JSON.stringify({
    timestamp: startedAt, type: "session_meta", payload: { id, cwd: workDir },
  }) + "\n");
  const rollout = [
    {
      type: "session_meta",
      payload: { id: "session-fixture", cwd: workDir, originator: "fixture", cli_version: "1.2.3" },
    },
    { type: "turn_context", payload: { model: "fixture-model", effort: "medium" } },
    {
      type: "response_item",
      payload: {
        type: "message", role: "assistant", content: [{ type: "output_text", text: "Fixture response" }],
      },
    },
    {
      type: "event_msg",
      payload: {
        type: "token_count",
        rate_limits: {
          primary: { used_percent: 11, window_minutes: 10080 },
          secondary: null,
          plan_type: "prolite",
        },
      },
    },
  ].map((entry) => JSON.stringify({ timestamp: startedAt, ...entry })).join("\n") + "\n";
  await Promise.all([
    writeFixture(logFile, "Worker log fixture\n"),
    writeFixture(specFile, "Task spec fixture"),
    writeFixture(summaryFile, "Codex summary fixture"),
    writeFixture(sessionPath, rollout),
    writeSession(otherSessionPath, "session-other"),
    writeSession(standaloneSessionPath, "session-standalone"),
    writeFixture(metaFile, JSON.stringify({
      runId: "run-fixture", taskId: "inspect", workDir, status: "completed",
      startedAt, logFile, specFile, summaryFile, model: "fixture-model", effort: "medium",
      sessionId: "session-fixture", antigravityConversationId: "conv-fixture", antigravityConversationTitle: "Fixture conversation",
    })),
    writeFixture(path.join(runs, "run-other.json"), JSON.stringify({
      runId: "run-other", workDir, status: "completed", startedAt: new Date(Date.now() - 60_000).toISOString(),
      sessionId: "session-other", antigravityConversationId: "conv-other", antigravityConversationTitle: "Other conversation",
    })),
  ]);
  const older = new Date(Date.now() - 60_000);
  await Promise.all([otherSessionPath, standaloneSessionPath].map((file) => utimes(file, older, older)));

  const git = (...args) => runCommand("git", args, { cwd: workDir, env, windowsHide: true });
  await git("init", "--quiet");
  await git("config", "core.autocrlf", "false");
  const changedPath = path.join(workDir, "edit me.txt");
  await writeFixture(changedPath, "before\n");
  await git("add", "--", "edit me.txt");
  await writeFixture(changedPath, "after\n");

  client = new Client({ name: "codex-monitor-verification", version: "1.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverPath],
    cwd: target,
    env,
    stderr: "inherit",
  });
  await client.connect(transport);

  const { tools } = await client.listTools();
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  const appTools = [
    "monitor_snapshot", "monitor_session_detail", "monitor_git_diff", "monitor_run_files", "monitor_resolve_session",
  ];
  assert.deepEqual([...byName.keys()].sort(), ["open_codex_monitor", ...appTools].sort());
  const open = byName.get("open_codex_monitor");
  assert.equal(open._meta.ui.resourceUri, resourceUri);
  assert.deepEqual(open.inputSchema.required ?? [], []);
  assert.deepEqual(open._meta["com.google.antigravity/ui"].entrypoints, [
    { type: "aux_pane", title: "Codex Monitor" },
    { type: "global", title: "Codex Monitor" },
  ]);
  for (const name of appTools) {
    assert.equal(byName.get(name)._meta.ui.resourceUri, resourceUri);
    assert.deepEqual(byName.get(name)._meta.ui.visibility, ["app"]);
  }

  const resource = await client.readResource({ uri: resourceUri });
  assert.equal(resource.contents.length, 1);
  assert.equal(resource.contents[0].uri, resourceUri);
  assert.equal(resource.contents[0].mimeType, "text/html;profile=mcp-app");
  assert.equal(resource.contents[0].text, appHtml);
  assert.equal(resource.contents[0]._meta.ui.prefersBorder, false);

  const initial = await callTool(client, "open_codex_monitor", {});
  const summary = initial.content.find((item) => item.type === "text")?.text ?? "";
  assert.equal(summary.split("\n").find((line) => line.startsWith("Quota:")), "Quota: 7d 11% used.");
  assert.equal(initial.structuredContent.initialTab, null);
  assert.equal(initial.structuredContent.initialSessionId, null);
  assert.equal(initial.structuredContent.activeRun.runId, "run-fixture");
  assert.equal(initial.structuredContent.scope, "grouped");
  assert.equal(initial.structuredContent.activeConversationId, null);
  assert.equal(initial.structuredContent.runs.length, 2);
  assert.equal(initial.structuredContent.sessions.length, 3);

  const deepLink = await callTool(client, "open_codex_monitor", {
    tab: "sessions", sessionId: "session-fixture", runId: "run-fixture", workDir,
  });
  assert.equal(deepLink.structuredContent.initialTab, "sessions");
  assert.equal(deepLink.structuredContent.initialSessionId, "session-fixture");

  const snapshot = (await callTool(client, "monitor_snapshot", {
    workDir, runId: "run-fixture", logTailLines: 20,
  })).structuredContent;
  assert.equal(snapshot.codexHome, codexHome);
  assert.equal(snapshot.activeRun.runId, "run-fixture");
  assert.match(snapshot.activeRun.logTail, /Worker log fixture/);
  assert.equal(snapshot.sessions[0].sessionId, "session-fixture");
  assert.equal(snapshot.quota.primary.usedPercent, 11);
  assert.equal(snapshot.quota.primary.windowMinutes, 10080);
  assert.equal(snapshot.quota.secondary, null);
  assert.ok(Buffer.byteLength(JSON.stringify(snapshot)) < 512_000);

  const current = { workDir, runId: "run-other", conversationId: "conv-fixture", scope: "current" };
  for (const tool of ["open_codex_monitor", "monitor_snapshot"]) {
    const result = await callTool(client, tool, current);
    const scoped = result.structuredContent;
    assert.equal(scoped.scope, "current");
    assert.equal(scoped.activeConversationId, "conv-fixture");
    assert.equal(scoped.activeRun.runId, "run-fixture");
    assert.deepEqual(scoped.runs.map((run) => run.runId), ["run-fixture"]);
    assert.deepEqual(scoped.sessions.map((session) => session.sessionId), ["session-fixture"]);
    assert.deepEqual(scoped.conversations.map((conversation) => conversation.conversationId), ["conv-fixture", "conv-other"]);
    if (tool === "open_codex_monitor") {
      assert.match(result.content[0].text, /^Conversation: Fixture conversation \(1 run, 1 session\)\./);
      assert.doesNotMatch(result.content[0].text, /Other conversation|run-other|session-standalone/);
    }
  }

  const run = (await callTool(client, "monitor_run_files", {
    runId: "run-fixture", metaFile, logTailLines: 20,
  })).structuredContent;
  assert.equal(run.spec, "Task spec fixture");
  assert.equal(run.summary, "Codex summary fixture");
  assert.match(run.logTail, /Worker log fixture/);

  const resolved = (await callTool(client, "monitor_resolve_session", {
    workDir, runId: "run-fixture", scope: "grouped",
  })).structuredContent;
  assert.equal(resolved.reason, null);
  assert.equal(resolved.session.sessionId, "session-fixture");
  assert.equal(resolved.session.sessionPath, sessionPath);

  const detail = (await callTool(client, "monitor_session_detail", {
    sessionPath, maxItems: 10,
  })).structuredContent;
  assert.equal(detail.sessionId, "session-fixture");
  assert.equal(detail.model, "fixture-model");
  assert.ok(detail.timeline.some((item) => item.type === "message" && item.text === "Fixture response"));

  const diff = (await callTool(client, "monitor_git_diff", {
    workDir, maxDiffBytes: 4096,
  })).structuredContent;
  assert.equal(diff.isGitRepo, true);
  assert.match(diff.diff, /^-before$/m);
  assert.match(diff.diff, /^\+after$/m);
  const changed = diff.files.find((file) => file.path === "edit me.txt");
  assert.ok(changed);
  assert.equal(fileURLToPath(changed.fileUri), changedPath);

  const blocked = await client.callTool({
    name: "monitor_session_detail", arguments: { sessionPath: logFile },
  });
  assert.equal(blocked.isError, true);
  assert.doesNotMatch(JSON.stringify(blocked), /Worker log fixture/);
});
