import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import {
  appendFile, chmod, mkdir, mkdtemp, readFile, rename, rm, symlink, utimes, writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  listCodexSessions,
  listWorkerRuns,
  monitorSnapshot,
  normalizeRateLimits,
  readCodexQuota,
  readGitDiff,
  readRunFiles,
  readSessionDetail,
  resolveSession,
} from "../src/server/codex-data.mjs";

const runCommand = promisify(execFile);

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "codex-monitor-data-"));
  const codexHome = path.join(root, "codex");
  const sessions = path.join(codexHome, "sessions");
  const index = path.join(codexHome, "codex-monitor", "runs");
  const workDir = path.join(root, "A workspace");
  const tasks = path.join(workDir, ".codex-tasks");
  overrideEnvironment(t, {
    ANTIGRAVITY_APP_DATA_DIR: path.join(root, "antigravity"),
    ANTIGRAVITY_LS_ADDRESS: "",
    ANTIGRAVITY_CSRF_TOKEN: "",
  });
  const previousCodexHome = process.env.CODEX_HOME;
  t.after(async () => {
    if (previousCodexHome === undefined) {
      delete process.env.CODEX_HOME;
    } else {
      process.env.CODEX_HOME = previousCodexHome;
    }
    await rm(root, { recursive: true, force: true });
  });
  process.env.CODEX_HOME = codexHome;
  await Promise.all([sessions, index, tasks].map((dir) => mkdir(dir, { recursive: true })));
  return { root, codexHome, sessions, index, workDir, tasks };
}

function writeJson(file, value) {
  return writeFile(file, JSON.stringify(value), "utf8");
}

function writeJsonl(file, entries) {
  const lines = entries.map((entry) => typeof entry === "string" ? entry : JSON.stringify(entry));
  return writeFile(file, lines.join("\n") + "\n", "utf8");
}

function overrideEnvironment(t, values) {
  const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  Object.assign(process.env, values);
}

const rolloutEntry = (type, payload, timestamp = new Date().toISOString()) => ({
  type, payload, timestamp,
});

async function prepareGit(root, workDir) {
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: path.join(root, "gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
  };
  const git = (...args) => runCommand("git", args, { cwd: workDir, env });
  await git("init", "--quiet");
  await git("config", "core.autocrlf", "false");
  return git;
}

test("merges global and workspace runs, detects a dead PID, and selects a live run", async (t) => {
  const { index, tasks, workDir } = await fixture(t);
  const now = Date.now();
  const sessionId = "019abcde-0000-7000-8000-123456789abc";
  const explicitSessionId = "019abcde-0000-7000-8000-123456789def";
  const logFile = path.join(tasks, "running-run.log");
  const specFile = path.join(tasks, "running.spec.md");
  const summaryFile = path.join(tasks, "running.summary.md");
  const deadProcess = spawnSync(process.execPath, ["-e", ""], { windowsHide: true });
  assert.equal(deadProcess.status, 0);
  assert.throws(() => process.kill(deadProcess.pid, 0), { code: "ESRCH" });

  const running = {
    runId: "running",
    taskId: "replay",
    workDir,
    status: "running",
    pid: process.pid,
    startedAt: new Date(now - 2_000).toISOString(),
    model: "fixture-model",
    effort: "high",
    logFile,
    specFile,
    summaryFile,
  };
  await Promise.all([
    writeJson(path.join(index, "running.json"), running),
    writeJson(path.join(tasks, "replay.meta.json"), running),
    writeJson(path.join(index, "stale.json"), {
      runId: "stale", taskId: "stale", workDir, status: "running",
      pid: deadProcess.pid, startedAt: new Date(now - 1_000).toISOString(),
    }),
    writeJson(path.join(tasks, "local.meta.json"), {
      runId: "local", taskId: "local", workDir, status: "completed", sessionId: explicitSessionId, logFile,
      startedAt: new Date(now - 3_000).toISOString(),
    }),
    writeFile(path.join(index, "partial.json"), '{"runId":', "utf8"),
    writeFile(logFile, [
      "OpenAI Codex", `session id: ${sessionId}`,
      ...Array.from({ length: 39 }, (_, i) => `line ${i + 3}`), "",
    ].join("\n"), "utf8"),
    writeFile(specFile, "The task specification", "utf8"),
    writeFile(summaryFile, "The raw Codex summary", "utf8"),
  ]);

  const runs = await listWorkerRuns({ workDir });
  assert.deepEqual(runs.map((run) => run.runId), ["stale", "running", "local"]);
  assert.equal(runs[0].status, "stale");
  assert.equal(runs[0].pid, deadProcess.pid);
  assert.equal(runs[1].status, "running");

  const snapshot = await monitorSnapshot({ workDir, logTailLines: 20 });
  assert.equal(snapshot.activeRun.runId, "running");
  assert.equal(snapshot.activeRun.sessionId, sessionId);
  assert.equal(snapshot.runs.find((run) => run.runId === "running").sessionId, sessionId);
  assert.equal((await readRunFiles({ workDir, taskId: "replay", logTailLines: 20 })).sessionId, sessionId);
  assert.equal(snapshot.activeRun.logLineCount, 41);
  assert.equal(snapshot.activeRun.logTail.trimEnd().split(/\r?\n/).length, 20);
  assert.match(snapshot.activeRun.logTail, /^line 22\r?\n/);
  assert.match(snapshot.activeRun.logTail.trimEnd(), /line 41$/);
  assert.equal(snapshot.activeRun.spec, "The task specification");
  assert.equal(snapshot.activeRun.summary, "The raw Codex summary");

  await appendFile(logFile, "line 42\n", "utf8");
  const afterAppend = await monitorSnapshot({ workDir, logTailLines: 20 });
  assert.equal(afterAppend.activeRun.logLineCount, 42);
  assert.match(afterAppend.activeRun.logTail, /^line 23\r?\n/);
  assert.match(afterAppend.activeRun.logTail.trimEnd(), /line 42$/);

  const selected = await monitorSnapshot({ workDir, runId: "local" });
  assert.equal(selected.activeRun.runId, "local");
  assert.equal(selected.activeRun.sessionId, explicitSessionId);
  assert.equal(selected.runs.find((run) => run.runId === "running").sessionId, sessionId);
});

test("uses log freshness when a long-running entry has no usable PID", async (t) => {
  const { index, tasks, workDir } = await fixture(t);
  const startedAt = new Date(Date.now() - 13 * 60 * 60 * 1000).toISOString();
  const now = new Date();
  const quietSince = new Date(now.valueOf() - 45 * 60 * 1000);
  const runs = await Promise.all(["quiet", "writing"].map(async (runId) => {
    const logFile = path.join(tasks, `${runId}.log`);
    await writeFile(logFile, "Worker output\n", "utf8");
    await writeJson(path.join(index, `${runId}.json`), {
      runId, taskId: runId, workDir, status: "running", startedAt, logFile,
    });
    return logFile;
  }));
  await utimes(runs[0], quietSince, quietSince);

  const byId = new Map((await listWorkerRuns({ workDir })).map((run) => [run.runId, run]));
  assert.equal(byId.get("quiet").status, "stale");
  assert.equal(byId.get("writing").status, "running");
});

test("caps worker snapshots by encoded bytes and preserves the newest log lines", async (t) => {
  const { index, tasks, workDir } = await fixture(t);
  const startedAt = new Date().toISOString();
  const logFile = path.join(tasks, "large.log");
  const specFile = path.join(tasks, "large.spec.md");
  const summaryFile = path.join(tasks, "large.summary.md");
  const olderLog = path.join(tasks, "older.log");
  const olderSessionId = "019abcde-0000-7000-8000-123456789abc";
  const largeText = "日志".repeat(200);
  await Promise.all([
    writeFile(logFile, `${`${largeText}\n`.repeat(2200)}final log line\n`, "utf8"),
    writeFile(specFile, largeText.repeat(100), "utf8"),
    writeFile(summaryFile, largeText.repeat(100), "utf8"),
    writeFile(olderLog, `session id: ${olderSessionId}\n`, "utf8"),
    writeJson(path.join(index, "large.json"), {
      runId: "large", taskId: "large", workDir, status: "running", pid: process.pid,
      startedAt, logFile, specFile, summaryFile,
    }),
    ...Array.from({ length: 41 }, (_, i) => {
      return writeJson(path.join(index, `old-${i}.json`), {
        runId: `old-${i}`, taskId: `old-${i}`, status: "completed",
        startedAt: new Date(Date.now() - 10_000 - i).toISOString(), workDir,
        ...(i === 40 ? { antigravityConversationId: "conv-older", logFile: olderLog } : {}),
      });
    }),
  ]);

  const snapshot = await monitorSnapshot({ workDir, logTailLines: 2000 });
  assert.equal(snapshot.runs.length, 40);
  assert.equal(snapshot.activeRun.logLineCount, 2201);
  assert.match(snapshot.activeRun.logTail.trimEnd(), /final log line$/);
  assert.ok(Buffer.byteLength(snapshot.activeRun.spec) <= 32 * 1024);
  assert.ok(Buffer.byteLength(snapshot.activeRun.summary) <= 32 * 1024);
  assert.ok(Buffer.byteLength(JSON.stringify(snapshot)) < 512_000);
  assert.equal(snapshot.scope, "grouped");
  assert.equal(snapshot.activeConversationId, null);
  assert.equal(snapshot.conversations.find(({ conversationId }) => conversationId === "conv-older")?.runCount, 1);
  const older = await monitorSnapshot({ workDir, conversationId: "conv-older" });
  assert.equal(older.scope, "current");
  assert.deepEqual(older.runs.map((run) => run.runId), ["old-40"]);
  assert.equal(older.runs[0].sessionId, olderSessionId);
});

test("attributes Worker runs, historical CLI sessions and nested subagents before strict conversation filtering", async (t) => {
  const { root, index, sessions, tasks, workDir } = await fixture(t);
  const antigravityAppDataDir = path.join(root, "history");
  const historicalConversation = "33655098-0000-4000-8000-123456789abc";
  const history = path.join(antigravityAppDataDir, "brain", historicalConversation, ".system_generated", "tasks");
  await mkdir(history, { recursive: true });

  const main = "019abcde-0000-7000-8000-123456789abc";
  const historicalWorker = "019abcde-0000-7000-8000-123456789def";
  const historicalCli = "019abcde-0000-7000-8000-123456789aad";
  const now = Date.now();
  const time = (offset) => new Date(now + offset).toISOString();
  const meta = (runId, data) => writeJson(path.join(index, `${runId}.json`), {
    runId, status: "completed", workDir, startedAt: time(-40_000), ...data,
  });
  const rollout = async (id, data = {}) => {
    const file = path.join(sessions, `rollout-${id}.jsonl`);
    await writeJsonl(file, [rolloutEntry("session_meta", { id, cwd: workDir, ...data })]);
    await utimes(file, new Date(now - 30_000), new Date(now - 30_000));
  };
  const workerLog = path.join(tasks, "worker-a.log");
  const historicalWorkerLog = path.join(tasks, "worker-history.log");
  await Promise.all([
    meta("worker-a", {
      antigravity_conversation_id: "conv-a", antigravity_project_id: "project-a",
      antigravity_conversation_title: "  Conversation A  ", logFile: workerLog, finishedAt: time(1_000),
    }),
    meta("worker-b", {
      antigravityConversationId: "conv-b", antigravityConversationTitle: "Conversation B",
      sessionId: "session-b", status: "running", pid: process.pid, startedAt: time(2_000),
    }),
    meta("historical-worker", { logFile: historicalWorkerLog }),
    meta("historical-cli", { sessionId: historicalCli }),
    meta("worker-local", {}),
    writeFile(workerLog, `session id: ${main.toUpperCase()}\n`),
    writeFile(historicalWorkerLog, `session id: ${historicalWorker}\n`),
    writeFile(path.join(history, "tasks.log"), [
      "[CODEX-WORKER] RunId   : historical-worker", `session id: ${historicalCli.toUpperCase()}`, "",
    ].join("\n")),
    rollout(main),
    rollout("child", { parent_thread_id: main }),
    rollout("grandchild", { source: { subagent: { thread_spawn: { parent_thread_id: "child" } } } }),
    rollout("session-b"), rollout("standalone"), rollout(historicalCli), rollout(historicalWorker),
    rollout("cycle-a", { parentThreadId: "cycle-b" }),
    rollout("cycle-b", { parentThreadId: "cycle-a" }),
  ]);

  const options = { antigravityAppDataDir, disableLiveConversationLookup: true };
  const scoped = await monitorSnapshot({ ...options, conversationId: "conv-a", scope: "current", runId: "worker-b" });
  assert.equal(scoped.scope, "current");
  assert.equal(scoped.activeConversationId, "conv-a");
  assert.deepEqual(scoped.runs.map((run) => run.runId), ["worker-a"]);
  assert.equal(scoped.activeRun.runId, "worker-a");
  assert.equal(scoped.activeRun.antigravityProjectId, "project-a");
  assert.equal(scoped.activeRun.antigravityConversationTitle, "Conversation A");
  assert.deepEqual(scoped.sessions.map((session) => session.sessionId).sort(), [main, "child", "grandchild"]);
  assert.ok(scoped.sessions.every((session) => session.antigravityConversationId === "conv-a"
    && session.antigravityConversationTitle === "Conversation A"));
  assert.equal(scoped.sessions.find((session) => session.sessionId === "child").parentThreadId, main);
  assert.equal(scoped.sessions.find((session) => session.sessionId === "grandchild").parentThreadId, "child");

  const grouped = await monitorSnapshot({ ...options, scope: "grouped" });
  assert.equal(grouped.scope, "grouped");
  assert.equal(grouped.activeConversationId, null);
  assert.equal(grouped.runs.length, 5);
  assert.equal(grouped.sessions.length, 9);
  assert.deepEqual(grouped.conversations, scoped.conversations);
  assert.deepEqual(grouped.conversations.map((c) => [c.conversationId, c.runCount, c.sessionCount, c.hasActive]), [
    ["conv-b", 1, 1, true], ["conv-a", 1, 3, false], [historicalConversation, 2, 2, false],
  ]);
  assert.equal(grouped.conversations[1].latestAt, time(1_000));
  for (const id of ["historical-worker", "historical-cli"]) {
    assert.equal(grouped.runs.find((run) => run.runId === id).antigravityConversationId, historicalConversation);
  }
  for (const id of [historicalWorker, historicalCli]) {
    assert.equal(grouped.sessions.find((session) => session.sessionId === id).antigravityConversationId, historicalConversation);
  }
  assert.equal(grouped.conversations[2].title, historicalConversation.slice(0, 8));
  assert.ok(grouped.sessions.filter(({ sessionId }) => sessionId.startsWith("cycle-") || sessionId === "standalone")
    .every((session) => session.antigravityConversationId === null));

  const empty = await monitorSnapshot({ ...options, conversationId: "conv-empty", scope: "current" });
  assert.deepEqual(empty.runs, []);
  assert.deepEqual(empty.sessions, []);
  assert.equal(empty.activeRun, null);
  assert.deepEqual(empty.conversations, [{
    conversationId: "conv-empty", title: "conv-emp", runCount: 0, sessionCount: 0, latestAt: null, hasActive: false,
  }, ...grouped.conversations]);

  const all = await monitorSnapshot({ ...options, conversationId: "conv-a", scope: "all" });
  assert.equal(all.scope, "all");
  assert.equal(all.activeConversationId, "conv-a");
  assert.equal(all.runs.length, grouped.runs.length);
  assert.equal(all.sessions.length, grouped.sessions.length);
});

test("resolves historical conversation titles and previews from the local database", async (t) => {
  const { root, index, sessions, workDir } = await fixture(t);
  const antigravityAppDataDir = path.join(root, "history");
  const workerConversation = "33655098-0000-4000-8000-123456789abc";
  const sessionConversation = "c0ffee02-0000-4000-8000-123456789abc";
  const runId = "historical-worker";
  const sessionId = "019abcde-0000-7000-8000-123456789abc";
  const logLinks = [
    [workerConversation, `[CODEX-WORKER] RunId: ${runId}\n`],
    [sessionConversation, `session id: ${sessionId}\n`],
  ];
  await Promise.all(logLinks.map(async ([conversationId, log]) => {
    const tasks = path.join(antigravityAppDataDir, "brain", conversationId, ".system_generated", "tasks");
    await mkdir(tasks, { recursive: true });
    await writeFile(path.join(tasks, "history.log"), log);
  }));

  const db = new DatabaseSync(path.join(antigravityAppDataDir, "conversation_summaries.db"));
  try {
    db.exec(`CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT '',
      preview TEXT NOT NULL DEFAULT ''
    )`);
    const insert = db.prepare("INSERT INTO conversation_summaries (conversation_id, title, preview) VALUES (?, ?, ?)");
    insert.run(workerConversation, "本地数据库标题", "备用预览");
    insert.run(sessionConversation, "", "预览兜底标题");
  } finally {
    db.close();
  }

  await Promise.all([
    writeJson(path.join(index, `${runId}.json`), { runId, status: "completed", workDir }),
    writeJsonl(path.join(sessions, `rollout-${sessionId}.jsonl`), [rolloutEntry("session_meta", { id: sessionId, cwd: workDir })]),
  ]);
  const snapshot = await monitorSnapshot({ scope: "grouped", antigravityAppDataDir, disableLiveConversationLookup: true });
  const titles = new Map(snapshot.conversations.map(({ conversationId, title }) => [conversationId, title]));
  assert.equal(titles.get(workerConversation), "本地数据库标题");
  assert.equal(titles.get(sessionConversation), "预览兜底标题");
  assert.equal(snapshot.runs.find((run) => run.runId === runId)?.antigravityConversationTitle, "本地数据库标题");
  assert.equal(snapshot.sessions.find((session) => session.sessionId === sessionId)?.antigravityConversationTitle, "预览兜底标题");
});

test("resolves live conversation titles once per cache window and falls back when lookup is disabled or times out", async (t) => {
  const { index } = await fixture(t);
  await writeJson(path.join(index, "current.json"), {
    runId: "current", antigravityConversationId: "conv-current", antigravityConversationTitle: "Saved title",
  });
  const calls = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const token = req.headers["x-antigravity-csrf-token"];
    calls.push({
      url: req.url, method: req.method, contentType: req.headers["content-type"],
      protocol: req.headers["connect-protocol-version"], token, body: Buffer.concat(chunks).toString(),
    });
    if (token === "timeout") return;
    res.end(JSON.stringify({ conversations: [
      { conversationId: "conv-current", annotations: { title: `  ${"Live title ".repeat(20)}  ` }, title: "Ignored title" },
      { id: "summary-only", state: { summary: "  Summary title  " } },
    ] }));
  });
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  await new Promise((resolve, reject) => server.listen(0, "127.0.0.1", resolve).once("error", reject));
  process.env.ANTIGRAVITY_LS_ADDRESS = `127.0.0.1:${server.address().port}`;
  process.env.ANTIGRAVITY_CSRF_TOKEN = "fixture-token";
  const [current, summary] = await Promise.all([
    monitorSnapshot({ conversationId: "conv-current" }), monitorSnapshot({ conversationId: "summary-only" }),
  ]);
  assert.deepEqual(calls, [{
    url: "/product.v1.ConversationService/ListConversations", method: "POST", contentType: "application/json",
    protocol: "1", token: "fixture-token", body: '{"pageSize":50,"includeArchived":true}',
  }]);
  assert.equal(current.activeRun.antigravityConversationTitle, "Live title ".repeat(20).slice(0, 160));
  assert.equal(summary.conversations[0].title, "Summary title");
  const disabled = await monitorSnapshot({ conversationId: "conv-current", disableLiveConversationLookup: true });
  assert.equal(disabled.conversations[0].title, "Saved title");
  assert.equal(calls.length, 1);

  process.env.ANTIGRAVITY_CSRF_TOKEN = "timeout";
  const timedOut = await monitorSnapshot({ conversationId: "conv-current" });
  assert.equal(timedOut.conversations[0].title, "Saved title");
  assert.equal(calls.length, 2);
});

test("reads the session index and replays normalized rollout events past malformed lines", async (t) => {
  const { codexHome, sessions, workDir } = await fixture(t);
  const day = path.join(sessions, "2026", "11", "25");
  await mkdir(day, { recursive: true });
  const sessionPath = path.join(day, "rollout-current.jsonl");
  const olderPath = path.join(day, "rollout-older.jsonl");
  const base = Date.now() - 2_000;
  const entry = (type, payload, offset = 0) => {
    return rolloutEntry(type, payload, new Date(base + offset).toISOString());
  };
  const sessionId = "thread-replay";
  await Promise.all([
    writeJsonl(path.join(codexHome, "session_index.jsonl"), [
      "malformed index",
      { id: sessionId, thread_name: "Replay sample", updated_at: new Date().toISOString() },
      { id: sessionId, thread_name: "Older title", updated_at: new Date(base - 5_000).toISOString() },
    ]),
    writeJsonl(olderPath, [
      entry("session_meta", { id: "older", cwd: workDir, base_instructions: { text: "metadata ".repeat(4500) } }),
      entry("event_msg", { type: "task_started", turn_id: "old" }, 10),
    ]),
    writeJsonl(sessionPath, [
      entry("session_meta", { id: sessionId, cwd: workDir, originator: "fixture", cli_version: "1.2.3" }),
      "malformed rollout line",
      entry("event_msg", { type: "task_started", turn_id: "first" }, 10),
      entry("event_msg", { type: "task_complete", turn_id: "first" }, 20),
      entry("event_msg", { type: "task_started", turn_id: "second" }, 30),
      entry("turn_context", { model: "fixture-model", effort: "high", cwd: workDir }, 40),
      entry("response_item", {
        type: "message", role: "user", content: [{ type: "input_text", text: "Replay this turn" }],
      }, 50),
      entry("response_item", {
        type: "message", role: "developer", content: [{ type: "text", text: "Context ".repeat(300) }],
      }, 60),
      entry("response_item", {
        type: "message", role: "developer", content: "<tools>\nAdded deferred tool namespaces:\n- tool\n</tools>",
      }, 61),
      entry("response_item", {
        type: "message", role: "developer", content: "<multi_agent_mode>Default</multi_agent_mode>",
      }, 62),
      entry("response_item", {
        type: "message", role: "system", content: "Internal system instructions",
      }, 63),
      entry("response_item", {
        type: "reasoning",
        summary: [{ type: "summary_text", text: "First step" }, { type: "text", text: "Second step" }],
        encrypted_content: "PRIVATE_ENCRYPTED_BLOB",
      }, 70),
      entry("response_item", {
        type: "function_call", name: "list_files", call_id: "call-1", arguments: "x".repeat(4000),
      }, 80),
      entry("response_item", {
        type: "function_call_output", call_id: "call-1", output: "y".repeat(5000),
      }, 90),
      entry("response_item", {
        type: "custom_tool_call", name: "show_status", call_id: "call-2", input: "status",
      }, 100),
      entry("response_item", {
        type: "custom_tool_call_output", call_id: "call-2", output: "Ready",
      }, 110),
      entry("response_item", {
        type: "agent_message", author: "worker", recipient: "parent", text: "Finished the check",
      }, 120),
      entry("event_msg", {
        type: "token_count",
        info: { model_context_window: 128000, total_token_usage: { total_tokens: 400 } },
      }, 130),
      entry("response_item", {
        type: "message", role: "assistant", content: [{ type: "output_text", text: "The check passed" }],
      }, 140),
      entry("event_msg", { type: "world_state", state: "PRIVATE_WORLD_STATE_BLOB" }, 150),
    ]),
  ]);
  const olderTime = new Date(base - 60_000);
  await utimes(olderPath, olderTime, olderTime);

  const listed = await listCodexSessions();
  assert.deepEqual(listed.map((session) => session.sessionId), [sessionId, "older"]);
  assert.equal(listed[0].threadName, "Replay sample");
  assert.match(listed[0].firstUserPrompt, /Replay this turn/);
  assert.equal(listed[0].model, "fixture-model");
  assert.equal(listed[0].effort, "high");
  assert.equal(listed[0].isActive, true);
  assert.equal(listed[1].cwd, workDir);
  assert.equal(listed[1].isActive, false);

  const detail = await readSessionDetail({ sessionPath, maxItems: 50 });
  assert.equal(detail.sessionId, sessionId);
  assert.equal(detail.cwd, workDir);
  assert.equal(detail.originator, "fixture");
  assert.equal(detail.cliVersion, "1.2.3");
  assert.equal(detail.model, "fixture-model");
  assert.equal(detail.effort, "high");
  assert.equal(detail.isActive, true);
  assert.equal(detail.contextWindow, 128000);
  assert.ok(detail.tokenUsage);

  const { timeline } = detail;
  const find = (type, fields = {}) => timeline.find((item) => {
    return item.type === type && Object.entries(fields).every(([key, value]) => item[key] === value);
  });
  assert.ok(find("task_started"));
  assert.ok(find("task_complete"));
  assert.ok(find("token_count"));
  assert.equal(find("message", { role: "user" }).text, "Replay this turn");
  assert.equal(find("message", { role: "assistant" }).text, "The check passed");
  assert.equal(find("message", { role: "developer" }), undefined);
  assert.equal(find("message", { role: "system" }), undefined);
  const reasoning = find("reasoning");
  assert.match(reasoning.text, /First step/);
  assert.match(reasoning.text, /Second step/);
  const toolCall = find("tool_call", { callId: "call-1" });
  assert.equal(toolCall.name, "list_files");
  assert.ok(toolCall.args.length <= 2000);
  const toolOutput = find("tool_output", { callId: "call-1" });
  assert.ok(toolOutput.text.length <= 3000);
  assert.equal(find("tool_call", { callId: "call-2" }).args, "status");
  assert.equal(find("tool_output", { callId: "call-2" }).text, "Ready");
  const agentMessage = find("agent_message", { author: "worker", recipient: "parent" });
  assert.equal(agentMessage.text, "Finished the check");
  assert.doesNotMatch(JSON.stringify(detail), /PRIVATE_ENCRYPTED_BLOB|PRIVATE_WORLD_STATE_BLOB/);

  const limited = await readSessionDetail({ sessionPath, maxItems: 10 });
  assert.ok(limited.timeline.length <= 10);
  assert.ok(limited.timeline.some((item) => item.text === "The check passed"));
  assert.ok(limited.nextBefore > 0);
  const preceding = await readSessionDetail({ sessionPath, maxItems: 10, before: limited.nextBefore });
  assert.equal(preceding.nextBefore, null);
  assert.deepEqual([...preceding.timeline, ...limited.timeline], timeline);

  const completed = entry("event_msg", { type: "task_complete", turn_id: "second" }, 160);
  await appendFile(sessionPath, JSON.stringify(completed) + "\n", "utf8");
  assert.equal((await readSessionDetail({ sessionPath })).isActive, false);
});

test("finds the real prompt and subagent nickname after a large Codex rollout preamble", async (t) => {
  const { sessions, workDir } = await fixture(t);
  const sessionId = "late-prompt";
  const sessionPath = path.join(sessions, "rollout-late-prompt.jsonl");
  const agents = "# AGENTS.md instructions\n<INSTRUCTIONS>\n" + "a".repeat(10 * 1024) + "\n</INSTRUCTIONS>";
  const shortContexts = [
    "<environment_context>cwd</environment_context>",
    "<permissions instructions>Read only</permissions instructions>",
    "<INSTRUCTIONS>Instructions</INSTRUCTIONS>",
    "<collaboration_mode>Default</collaboration_mode>",
    "<AGENTS.md>Instructions</AGENTS.md>",
  ];
  const prompt = "先检查结果，再交给架构师。";
  const response = (role, text) => rolloutEntry("response_item", {
    type: "message", role, content: [{ type: role === "user" ? "input_text" : "text", text }],
  });
  await writeJsonl(sessionPath, [
    rolloutEntry("session_meta", {
      id: sessionId, cwd: workDir, cli_version: "0.172.0",
      agent_nickname: "Stella", parent_thread_id: "parent",
      base_instructions: { text: "m".repeat(30 * 1024) },
    }),
    rolloutEntry("event_msg", { type: "additional_tools", tools: [{ description: "t".repeat(24 * 1024) }] }),
    response("developer", "d".repeat(210 * 1024)),
    response("user", agents),
    response("user", "<environment_context>" + "e".repeat(500) + "</environment_context>"),
    rolloutEntry("event_msg", { type: "user_message", message: "<permissions instructions>" + "p".repeat(500) }),
    ...shortContexts.map((text) => response("user", text)),
    rolloutEntry("turn_context", { model: "initial-model", effort: "medium" }),
    response("user", prompt),
    // Keep the prompt outside the last 32 KiB, so it must be found by the head scan.
    response("assistant", "r".repeat(40 * 1024)),
    rolloutEntry("turn_context", { model: "latest-model", effort: "high" }),
  ]);

  const [session] = await listCodexSessions();
  assert.equal(session.sessionId, sessionId);
  assert.equal(session.firstUserPrompt, prompt);
  assert.equal(session.agentNickname, "Stella");
  assert.equal(session.isSubagent, true);
  assert.equal(session.model, "latest-model");
  assert.equal(session.effort, "high");
  assert.deepEqual((await monitorSnapshot()).sessions[0], session);

  const { timeline } = await readSessionDetail({ sessionPath });
  const userMessages = timeline.filter((item) => item.type === "message" && item.role === "user");
  assert.equal(userMessages.find((item) => item.text === agents)?.collapsed, true);
  assert.equal(userMessages.find((item) => item.text.startsWith("<environment_context>"))?.collapsed, true);
  for (const context of shortContexts) {
    assert.equal(userMessages.find((item) => item.text === context)?.collapsed, true, context);
  }
  assert.equal(userMessages.find((item) => item.text === prompt)?.collapsed, false);
});

test("drops empty agent stubs and unwraps readable agent messages", async (t) => {
  const { sessions } = await fixture(t);
  const sessionPath = path.join(sessions, "rollout-agents.jsonl");
  const parties = { sender: "/root/diff_js", recipient: "/root" };
  const envelope = (type, body = "") => `Message Type: ${type}\nTask name: /root\nSender: /root/diff_js\nPayload:\n${body}`;
  await writeJsonl(sessionPath, [
    rolloutEntry("response_item", {
      type: "agent_message", ...parties,
      content: [
        { type: "text", text: envelope("MESSAGE") },
        { type: "encrypted_content", text: "PRIVATE_AGENT_PAYLOAD" },
      ],
    }),
    rolloutEntry("response_item", { type: "agent_message", ...parties, message: envelope("NEW_TASK") }),
    rolloutEntry("response_item", { type: "agent_message", ...parties, text: " \n " }),
    rolloutEntry("response_item", { type: "agent_message", ...parties, message: envelope("FINAL_ANSWER", "Done") }),
    rolloutEntry("event_msg", {
      type: "agent_message", ...parties, text: "Message Type: MESSAGE\r\nPayload: Progress update",
    }),
  ]);

  const { timeline } = await readSessionDetail({ sessionPath });
  assert.deepEqual(timeline.map(({ type, author, recipient, messageType, text }) => (
    { type, author, recipient, messageType, text }
  )), [
    {
      type: "agent_message", author: parties.sender, recipient: parties.recipient,
      messageType: "FINAL_ANSWER", text: "Done",
    },
    {
      type: "agent_message", author: parties.sender, recipient: parties.recipient,
      messageType: "MESSAGE", text: "Progress update",
    },
  ]);
});

test("preserves child session identity when parent metadata is inherited", async (t) => {
  const { sessions, workDir } = await fixture(t);
  const sessionPath = path.join(sessions, "rollout-child.jsonl");
  await writeJsonl(sessionPath, [
    rolloutEntry("session_meta", {
      id: "child-id", cwd: workDir, originator: "child", cli_version: "1.2.3",
      agent_nickname: "Averroes", source: { subagent: { thread_spawn: {} } },
    }),
    rolloutEntry("session_meta", {
      id: "parent-id", cwd: sessions, originator: "parent", cli_version: "4.5.6",
    }),
  ]);

  const [listed] = await listCodexSessions();
  const detail = await readSessionDetail({ sessionPath });
  for (const session of [listed, detail]) {
    assert.equal(session.sessionId, "child-id");
    assert.equal(session.agentNickname, "Averroes");
    assert.equal(session.isSubagent, true);
    assert.equal(session.cwd, workDir);
  }
  assert.equal(detail.originator, "child");
  assert.equal(detail.cliVersion, "1.2.3");
});

test("rejects session escapes and never exposes files from untrusted run metadata", async (t) => {
  const { sessions, workDir, tasks } = await fixture(t);
  const outside = `${sessions}-private`;
  await mkdir(outside);
  const secret = "PRIVATE_CONTENT_SENTINEL";
  const privateSessionId = "019abcde-0000-7000-8000-123456789abc";
  const secretSession = path.join(outside, "rollout-secret.jsonl");
  const secretText = path.join(outside, "secret.txt");
  const invalidExtension = path.join(sessions, "rollout.txt");
  const records = [rolloutEntry("session_meta", { id: "outside", cwd: workDir, originator: secret })];
  await Promise.all([
    writeJsonl(secretSession, records),
    writeJsonl(invalidExtension, records),
    writeFile(secretText, `session id: ${privateSessionId}\n${secret}`, "utf8"),
  ]);

  await assert.rejects(() => readSessionDetail({ sessionPath: secretSession }));
  await assert.rejects(() => readSessionDetail({ sessionPath: invalidExtension }));
  const linkType = process.platform === "win32" ? "junction" : "dir";
  const alias = path.join(sessions, "linked-private");
  await symlink(outside, alias, linkType);
  await assert.rejects(() => readSessionDetail({ sessionPath: path.join(alias, "rollout-secret.jsonl") }));

  const taskAlias = path.join(tasks, "linked-private");
  await symlink(outside, taskAlias, linkType);
  const unsafeRun = {
    runId: "unsafe", taskId: "unsafe", workDir, status: "completed",
    startedAt: new Date().toISOString(),
    specFile: secretText, summaryFile: path.join(taskAlias, "secret.txt"), logFile: secretText,
  };
  const unindexedMetaFile = path.join(outside, "unsafe.meta.json");
  await Promise.all([
    writeJson(path.join(tasks, "unsafe.meta.json"), unsafeRun),
    writeJson(unindexedMetaFile, unsafeRun),
  ]);

  // Both refusal and empty artifacts are safe results for untrusted paths.
  for (const args of [{ workDir, taskId: "unsafe" }, { workDir, metaFile: unindexedMetaFile }]) {
    const result = await Promise.resolve().then(() => readRunFiles(args)).catch(() => null);
    assert.doesNotMatch(JSON.stringify(result ?? null), new RegExp(secret));
    assert.notEqual(result?.sessionId, privateSessionId);
  }
  assert.equal((await monitorSnapshot({ workDir })).runs[0].sessionId, null);
});

test("worker metadata cannot claim a different workspace to read its task files", async (t) => {
  const { root, workDir, tasks } = await fixture(t);
  const otherWorkspace = path.join(root, "other workspace");
  const otherTasks = path.join(otherWorkspace, ".codex-tasks");
  const secretFile = path.join(otherTasks, "other.log");
  const secret = "OTHER_WORKSPACE_SECRET";
  const metaFile = path.join(tasks, "forged.meta.json");
  await mkdir(otherTasks, { recursive: true });
  await Promise.all([
    writeFile(secretFile, secret, "utf8"),
    writeJson(metaFile, {
      runId: "forged", taskId: "forged", workDir: otherWorkspace, status: "completed",
      startedAt: new Date().toISOString(), logFile: secretFile, specFile: secretFile, summaryFile: secretFile,
    }),
  ]);
  const files = await readRunFiles({ workDir, metaFile }).catch(() => null);
  assert.doesNotMatch(JSON.stringify(files ?? null), new RegExp(secret));
  const snapshot = await monitorSnapshot({ workDir, runId: "forged" });
  assert.doesNotMatch(JSON.stringify(snapshot.activeRun ?? null), new RegExp(secret));
});

test("normalizes session and app-server quota formats and discovers a session fallback", async (t) => {
  const { sessions, workDir } = await fixture(t);
  const resetIso = "2026-12-01T12:00:00.000Z";
  const resetSeconds = Date.parse(resetIso) / 1000;
  const raw = {
    primary: { used_percent: 36.5, window_minutes: 300, resets_at: resetSeconds },
    secondary: { used_percent: 62, window_minutes: 10080, resets_at: resetSeconds },
    credits: { has_credits: true, unlimited: false, balance: "1.25" },
    plan_type: "pro",
  };
  const live = {
    primary: { usedPercent: 36.5, windowDurationMins: 300, resetsAt: Date.parse(resetIso) },
    secondary: { usedPercent: 62, windowDurationMins: 10080, resetsAt: resetIso },
    credits: { hasCredits: true, unlimited: false, balance: "1.25" },
    planType: "pro",
  };
  await writeJsonl(path.join(sessions, "rollout-quota.jsonl"), [
    rolloutEntry("session_meta", { id: "quota", cwd: workDir }),
    rolloutEntry("event_msg", { type: "token_count", rate_limits: raw }),
    rolloutEntry("event_msg", { type: "token_count", info: null, rate_limits: null }),
  ]);

  const sessionQuota = normalizeRateLimits(raw, { source: "sessions" });
  const liveQuota = normalizeRateLimits({ rateLimitsByLimitId: { codex: live } }, { source: "app-server" });
  for (const quota of [sessionQuota, liveQuota]) {
    assert.equal(quota.planType, "pro");
    assert.deepEqual(quota.primary, { usedPercent: 36.5, windowMinutes: 300, resetsAt: resetIso });
    assert.deepEqual(quota.secondary, { usedPercent: 62, windowMinutes: 10080, resetsAt: resetIso });
    assert.equal(quota.credits.hasCredits, true);
    assert.equal(quota.credits.unlimited, false);
    assert.equal(String(quota.credits.balance), "1.25");
  }
  assert.equal(normalizeRateLimits(null), null);
  const fallback = await readCodexQuota();
  assert.equal(fallback.source, "sessions");
  assert.deepEqual(fallback.primary, sessionQuota.primary);
});

test("queries a fake Codex app-server and falls back when its rate-limit request fails", async (t) => {
  const { root, codexHome, sessions, workDir } = await fixture(t);
  const prefix = path.join(root, "fake-cli");
  const windows = process.platform === "win32";
  const fakeCli = windows
    ? path.join(prefix, "node_modules", "@openai", "codex", "bin", "codex.js")
    : path.join(prefix, "codex");
  const transcript = path.join(root, "app-server.jsonl");
  const modeVariable = "CODEX_MONITOR_FAKE_SERVER_MODE";
  const cliCode = `
const { appendFileSync } = require("node:fs");
const { createInterface } = require("node:readline");
const args = process.argv.slice(2);
const mode = process.env.${modeVariable};
const expectedMethods = ["initialize", "initialized", "account/rateLimits/read"];
const record = (entry) => appendFileSync(${JSON.stringify(transcript)}, JSON.stringify(entry) + "\\n");
record({ args, codexHome: process.env.CODEX_HOME });
if (mode === "alternate" && args[1] === "--stdio") process.exit(3);
const reply = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
let index = 0;
createInterface({ input: process.stdin }).on("line", (line) => {
  const request = JSON.parse(line);
  record({ method: request.method });
  if (request.method !== expectedMethods[index++]) process.exit(4);
  if (request.method === "initialize") {
    if (!request.params?.clientInfo?.name) process.exit(5);
    reply({ id: request.id, result: {} });
  }
  if (request.method === "account/rateLimits/read") {
    if (mode === "fail") {
      reply({ id: request.id, error: { code: -32000, message: "Unavailable fixture quota" } });
    } else {
      reply({
        id: request.id,
        result: { rateLimits: { primary: { usedPercent: 17, windowDurationMins: 300 } } },
      });
    }
  }
});
`.trimStart();
  await mkdir(path.dirname(fakeCli), { recursive: true });
  await writeFile(fakeCli, (windows ? "" : "#!/usr/bin/env node\n") + cliCode, "utf8");
  if (!windows) await chmod(fakeCli, 0o755);
  await writeJsonl(path.join(sessions, "rollout-fallback.jsonl"), [
    rolloutEntry("session_meta", { id: "fallback", cwd: workDir }),
    rolloutEntry("event_msg", {
      type: "token_count", rate_limits: { primary: { used_percent: 81, window_minutes: 300 } },
    }),
  ]);
  overrideEnvironment(t, {
    npm_config_prefix: prefix,
    PATH: [prefix, path.dirname(process.execPath), process.env.PATH].filter(Boolean).join(path.delimiter),
    [modeVariable]: "alternate",
  });

  const live = await readCodexQuota({ includeLiveQuota: true });
  assert.equal(live.source, "app-server");
  assert.equal(live.primary.usedPercent, 17);
  process.env[modeVariable] = "fail";
  const fallback = (await monitorSnapshot({ includeLiveQuota: true })).quota;
  assert.equal(fallback.source, "sessions");
  assert.equal(fallback.primary.usedPercent, 81);

  const calls = (await readFile(transcript, "utf8")).trimEnd().split("\n").map(JSON.parse);
  const initialize = { method: "initialize" };
  const initialized = { method: "initialized" };
  const readLimits = { method: "account/rateLimits/read" };
  assert.deepEqual(calls, [
    { args: ["app-server", "--stdio"], codexHome },
    { args: ["app-server", "--listen", "stdio://"], codexHome },
    initialize, initialized, readLimits,
    { args: ["app-server", "--stdio"], codexHome },
    initialize, initialized, readLimits,
  ]);
});

test("reads git status, file URI and unified diff with spaces, Unicode, and a byte limit", async (t) => {
  const { root, workDir } = await fixture(t);
  const git = await prepareGit(root, workDir);
  const trackedName = "样例 space.txt";
  const untrackedName = "untracked #.txt";
  const binaryName = "binary.dat";
  const tracked = path.join(workDir, trackedName);
  await Promise.all([
    writeFile(tracked, "before\n", "utf8"),
    writeFile(path.join(workDir, binaryName), Buffer.from([0, 1, 2, 255])),
  ]);
  await git("add", "--", trackedName, binaryName);
  await Promise.all([
    writeFile(tracked, `after\n${"新内容\n".repeat(5000)}`, "utf8"),
    writeFile(path.join(workDir, untrackedName), "untracked\n", "utf8"),
  ]);

  const result = await readGitDiff({ workDir, maxDiffBytes: 4096 });
  assert.equal(result.isGitRepo, true);
  assert.equal(result.branch, (await git("symbolic-ref", "--short", "HEAD")).stdout.trim());
  const changed = result.files.find((file) => file.path === trackedName);
  assert.ok(changed?.status.includes("M"));
  assert.equal(fileURLToPath(changed.fileUri), tracked);
  assert.equal(changed.additions, 5002);
  assert.equal(changed.deletions, 1);
  const untracked = result.files.find((file) => file.path === untrackedName);
  assert.equal(untracked?.status, "??");
  assert.equal(fileURLToPath(untracked.fileUri), path.join(workDir, untrackedName));
  assert.equal(untracked.additions, null);
  assert.equal(untracked.deletions, null);
  const binary = result.files.find((file) => file.path === binaryName);
  assert.equal(binary.additions, null);
  assert.equal(binary.deletions, null);
  assert.match(result.diff, /^@@ /m);
  assert.match(result.diff, /^-before$/m);
  assert.match(result.diff, /^\+after$/m);
  assert.equal(result.truncated, true);
  assert.ok(Buffer.byteLength(result.diff) <= 4096);

  const full = await readGitDiff({ workDir, maxDiffBytes: 200_000 });
  assert.equal(full.truncated, false);
  assert.match(full.diff, /^### Staged changes$/m);
  assert.match(full.diff, /^\+before$/m);
  assert.equal((await readGitDiff({ workDir: root })).isGitRepo, false);
});

test("attributes rename line counts to the new path", async (t) => {
  const { root, workDir } = await fixture(t);
  const git = await prepareGit(root, workDir);
  const oldPath = "原文件 old.txt";
  const newPath = "新文件 new.txt";
  const original = "original line for rename detection\n".repeat(10);
  await writeFile(path.join(workDir, oldPath), original);
  await git("add", "--", oldPath);
  await rename(path.join(workDir, oldPath), path.join(workDir, newPath));
  await appendFile(path.join(workDir, newPath), "added\n");
  await git("add", "--intent-to-add", "--", newPath);

  const { files } = await readGitDiff({ workDir });
  const renamed = files.find((file) => file.path === newPath);
  assert.equal(renamed?.status, "R");
  assert.equal(renamed.oldPath, oldPath);
  assert.equal(renamed.additions, 1);
  assert.equal(renamed.deletions, 0);
  assert.equal(files.find((file) => file.path === oldPath)?.additions, 10);
});

test("resolves sessions outside the top-30 window and guards against reused task logs and conflicts", async (t) => {
  const { root, sessions, index, workDir, tasks } = await fixture(t);
  const oldId = "019aaaaa-0000-7000-8000-000000000001";
  const newId = "019bbbbb-0000-7000-8000-000000000002";
  const oldSessionPath = path.join(sessions, `rollout-${oldId}.jsonl`);
  await writeJsonl(oldSessionPath, [
    rolloutEntry("session_meta", { id: oldId, cwd: workDir }),
    rolloutEntry("response_item", { type: "message", role: "user", content: "Old parent prompt" }),
  ]);
  const veryOld = new Date(Date.now() - 120_000);
  await utimes(oldSessionPath, veryOld, veryOld);

  // Create 35 newer rollouts so oldSessionPath ranks at #36 (outside sessionScanCount = 30).
  const newerTime = new Date(Date.now() - 10_000);
  await Promise.all(Array.from({ length: 35 }, (_, idx) => {
    const id = `019ccccc-0000-7000-8000-${String(idx + 1).padStart(12, "0")}`;
    const file = path.join(sessions, `rollout-${id}.jsonl`);
    return writeJsonl(file, [
      rolloutEntry("session_meta", {
        id, cwd: workDir, parent_thread_id: oldId, source: { subagent: { thread_spawn: { parent_thread_id: oldId } } },
      }),
    ]).then(() => utimes(file, newerTime, newerTime));
  }));

  const sharedLog = path.join(tasks, "shared-task-run.log");
  const oldMeta = path.join(tasks, "shared-task.meta.json");
  await Promise.all([
    writeFile(sharedLog, `${"warning line\n".repeat(450)}[CODEX-WORKER] RunId   : run-new\nsession id: ${newId}\n`, "utf8"),
    writeJson(oldMeta, {
      runId: "run-old", taskId: "shared-task", sessionId: oldId, workDir, status: "completed",
      startedAt: new Date(Date.now() - 90_000).toISOString(), logFile: sharedLog, metaFile: oldMeta,
      antigravityConversationId: "conv-a",
    }),
    writeJson(path.join(index, "run-old.json"), {
      runId: "run-old", taskId: "shared-task", workDir, status: "completed",
      startedAt: new Date(Date.now() - 90_000).toISOString(), logFile: sharedLog, metaFile: oldMeta,
      antigravityConversationId: "conv-a",
    }),
    writeJson(path.join(index, "run-new.json"), {
      runId: "run-new", taskId: "shared-task", workDir, status: "completed",
      startedAt: new Date(Date.now() - 5_000).toISOString(), logFile: sharedLog, metaFile: oldMeta,
      antigravityConversationId: "conv-b",
    }),
    writeJson(path.join(index, "run-running-pending.json"), {
      runId: "run-running-pending", taskId: "pending-task", workDir, status: "running",
      pid: process.pid, startedAt: new Date().toISOString(),
    }),
  ]);

  // Snapshot shows newer rollouts, pushing oldId out of the top-30 session list.
  const snap = await monitorSnapshot({ workDir, runId: "run-old", scope: "grouped" });
  assert.equal(snap.sessions.length, 30);
  assert.equal(snap.sessions.some((s) => s.sessionId === oldId), false);
  // Overwritten log must NOT pollute run-old's sessionId or logTail!
  assert.equal(snap.activeRun.runId, "run-old");
  assert.equal(snap.activeRun.logTail, "");

  // Reused taskId with explicit runId selects exact run and resolves session beyond rank #30.
  const exactOld = await readRunFiles({ workDir, runId: "run-old" });
  assert.equal(exactOld.runId, "run-old");
  assert.equal(exactOld.logTail, "");
  const exactNew = await readRunFiles({ workDir, runId: "run-new" });
  assert.equal(exactNew.runId, "run-new");
  assert.equal(exactNew.sessionId, newId);

  const resolvedOld = await resolveSession({ workDir, runId: "run-old", scope: "grouped" });
  assert.equal(resolvedOld.reason, null);
  assert.equal(resolvedOld.session.sessionId, oldId);
  assert.equal(resolvedOld.session.firstUserPrompt, "Old parent prompt");

  // Scope conflict vs pending vs missing checks.
  assert.equal((await resolveSession({ workDir, runId: "run-old", scope: "current", conversationId: "conv-other" })).reason, "conflict");
  assert.equal((await resolveSession({ workDir, runId: "run-running-pending" })).reason, "pending");
  assert.equal((await resolveSession({ workDir, sessionId: "019fffff-0000-7000-8000-000000000099" })).reason, "missing");

  // Junction / symlink outside sessions root must never resolve.
  const outside = path.join(root, "outside-sessions");
  const escapedId = "019eeeee-0000-7000-8000-000000000005";
  await mkdir(outside, { recursive: true });
  await writeJsonl(path.join(outside, `rollout-${escapedId}.jsonl`), [
    rolloutEntry("session_meta", { id: escapedId, cwd: workDir }),
  ]);
  await symlink(outside, path.join(sessions, "linked-outside"), process.platform === "win32" ? "junction" : "dir");
  assert.equal((await resolveSession({ sessionId: escapedId })).reason, "missing");
});
