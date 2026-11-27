import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  registerAppResource,
  registerAppTool,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
import {
  monitorSnapshot,
  readGitDiff,
  readRunFiles,
  readSessionDetail,
  resolveSession,
} from "./codex-data.mjs";

const resourceUri = "ui://codex-monitor/dashboard.html";
const server = new McpServer({ name: "codex-monitor", version: "0.1.0" });
const readLogLines = z.number().int().min(20).max(2000).optional();
const conversationScope = {
  conversationId: z.string().optional(),
  scope: z.enum(["current", "grouped", "all"]).optional(),
};
const resourceMeta = { ui: { prefersBorder: false } };

registerAppResource(
  server,
  "Codex Monitor Dashboard",
  resourceUri,
  {
    description: "Live dashboard for Codex Worker runs, sessions, diffs, and quota.",
    _meta: resourceMeta,
  },
  async () => {
    const htmlPath = process.env.CODEX_MONITOR_APP_HTML
      || path.join(path.dirname(fileURLToPath(import.meta.url)), "app.html");
    return {
      contents: [{
        uri: resourceUri,
        mimeType: RESOURCE_MIME_TYPE,
        text: await readFile(htmlPath, "utf8"),
        _meta: resourceMeta,
      }],
    };
  },
);

function label(value) {
  return String(value).replace(/\s+/g, " ").trim().slice(0, 120);
}

function quotaWindowLabel(minutes, fallback) {
  if (!Number.isFinite(minutes) || minutes <= 0) return fallback;
  if (minutes % 1440 === 0) return `${minutes / 1440}d`;
  if (minutes % 60 === 0) return `${minutes / 60}h`;
  return `${minutes}m`;
}

function summarizeSnapshot({ activeRun, sessions, quota, scope, activeConversationId, conversations }) {
  const conversation = scope === "current" && activeConversationId
    ? conversations.find(({ conversationId }) => conversationId === activeConversationId) : null;
  const run = activeRun
    ? `Worker: ${label(activeRun.taskId || activeRun.runId || "Unnamed run")} (${label(activeRun.status)}).`
    : "Worker: no runs found.";
  const session = sessions[0];
  const recent = session
    ? `Latest session: ${label(session.threadName || session.firstUserPrompt || session.sessionId)}${session.isActive ? " (live)" : ""}.`
    : "Latest session: no local sessions found.";
  const usage = [["5h", quota?.primary], ["7d", quota?.secondary]]
    .filter(([, bucket]) => Number.isFinite(bucket?.usedPercent))
    .map(([fallback, bucket]) => `${quotaWindowLabel(bucket.windowMinutes, fallback)} ${Math.round(bucket.usedPercent)}% used`);
  const lines = [run, recent, `Quota: ${usage.length ? usage.join(", ") : "unavailable"}.`];
  if (conversation) {
    const { title, runCount, sessionCount } = conversation;
    lines.unshift(`Conversation: ${label(title)} (${runCount} ${runCount === 1 ? "run" : "runs"}, ${sessionCount} ${sessionCount === 1 ? "session" : "sessions"}).`);
  }
  return lines.join("\n");
}

registerAppTool(server, "open_codex_monitor", {
  title: "Codex Monitor",
  description: "Open the Codex dashboard, optionally scoped to an Antigravity conversation, and summarize the latest worker, session, and quota.",
  inputSchema: z.object({
    workDir: z.string().optional(),
    runId: z.string().optional(),
    sessionId: z.string().optional(),
    tab: z.enum(["runs", "sessions", "diff", "quota"]).optional(),
    ...conversationScope,
  }),
  _meta: {
    ui: { resourceUri },
    "com.google.antigravity/ui": {
      entrypoints: [
        { type: "aux_pane", title: "Codex Monitor" },
        { type: "global", title: "Codex Monitor" },
      ],
    },
  },
}, async ({ workDir, runId, sessionId, tab, conversationId, scope }) => {
  const snapshot = await monitorSnapshot({ workDir, runId, conversationId, scope });
  const structuredContent = {
    ...snapshot,
    initialTab: tab ?? null,
    initialSessionId: sessionId ?? null,
  };
  if (Buffer.byteLength(JSON.stringify(structuredContent)) >= 512_000) {
    structuredContent.initialSessionId = null;
  }
  return {
    content: [{ type: "text", text: summarizeSnapshot(snapshot) }],
    structuredContent,
  };
});

function registerDashboardTool(name, description, inputSchema, readData) {
  registerAppTool(server, name, {
    description,
    inputSchema,
    _meta: { ui: { resourceUri, visibility: ["app"] } },
  }, async (args) => ({ content: [], structuredContent: await readData(args) }));
}

registerDashboardTool(
  "monitor_snapshot",
  "Read worker runs, local sessions, conversation summaries, and Codex quota.",
  z.object({
    workDir: z.string().optional(),
    runId: z.string().optional(),
    logTailLines: readLogLines,
    includeLiveQuota: z.boolean().optional(),
    ...conversationScope,
  }),
  monitorSnapshot,
);

registerDashboardTool(
  "monitor_session_detail",
  "Read a page of recorded messages, reasoning, and tool activity from a Codex session.",
  z.object({
    sessionPath: z.string(),
    maxItems: z.number().int().min(10).max(400).optional(),
    before: z.number().int().positive().optional(),
  }),
  readSessionDetail,
);

registerDashboardTool(
  "monitor_git_diff",
  "Inspect changed files and their diff in a workspace.",
  z.object({
    workDir: z.string(),
    maxDiffBytes: z.number().int().min(4096).max(200_000).optional(),
  }),
  readGitDiff,
);

registerDashboardTool(
  "monitor_run_files",
  "Read a worker run's task specification, summary, and log tail.",
  z.object({
    runId: z.string().optional(),
    metaFile: z.string().optional(),
    workDir: z.string().optional(),
    taskId: z.string().optional(),
    logTailLines: readLogLines,
  }),
  readRunFiles,
);

registerDashboardTool(
  "monitor_resolve_session",
  "Resolve a Codex session descriptor by runId or sessionId even when outside the recent session window.",
  z.object({
    workDir: z.string().optional(),
    runId: z.string().optional(),
    sessionId: z.string().optional(),
    ...conversationScope,
  }),
  resolveSession,
);

await server.connect(new StdioServerTransport());
