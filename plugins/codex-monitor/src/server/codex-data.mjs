import { execFile, spawn } from 'node:child_process';
import { createReadStream } from 'node:fs';
import * as fs from 'node:fs/promises';
import { request } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const KiB = 1024;
const logBytes = 128 * KiB;
const logCache = new Map();
const logAttributionCache = new Map();
const localConversationDbCache = new Map();
const sessionWalkCache = new Map();
const sessionWalkInFlight = new Map();
const sessionHeadIdCache = new Map();
let conversationTitleCache;

function homePath(codexHome) {
  return path.resolve(codexHome || process.env.CODEX_HOME || path.join(os.homedir(), '.codex'));
}

function string(value) {
  return typeof value === 'string' && value ? value : null;
}

function timestamp(value) {
  if (typeof value === 'number') return Math.abs(value) < 1e12 ? value * 1000 : value;
  return typeof value === 'string' ? Date.parse(value) : NaN;
}

function isoTime(value) {
  const date = new Date(timestamp(value));
  return Number.isFinite(date.valueOf()) ? date.toISOString() : null;
}

function inside(root, target) {
  const relative = path.relative(root, target);
  return Boolean(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function samePath(left, right) {
  return Boolean(left && right) && path.relative(left, right) === '';
}

async function scopedDirectory(parent, name) {
  try {
    const root = await fs.realpath(parent);
    const directory = await fs.realpath(path.join(parent, name));
    return inside(root, directory) ? directory : null;
  } catch {
    return null;
  }
}

async function directoryEntries(directory) {
  if (!directory) return [];
  try {
    return await fs.readdir(directory, { withFileTypes: true });
  } catch {
    return [];
  }
}

async function readBytes(handle, start, length) {
  const buffer = Buffer.alloc(length);
  let bytesRead = 0;
  while (bytesRead < length) {
    const result = await handle.read(buffer, bytesRead, length - bytesRead, start + bytesRead);
    if (result.bytesRead === 0) break;
    bytesRead += result.bytesRead;
  }
  return buffer.subarray(0, bytesRead);
}

function clipText(text, maxBytes) {
  if (Buffer.byteLength(text) <= maxBytes) return text;
  return new TextDecoder().decode(Buffer.from(text).subarray(0, maxBytes), { stream: true });
}

function json(line) {
  try {
    return JSON.parse(line.replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
}

async function readHead(file, maxBytes) {
  const handle = await fs.open(file, 'r');
  try {
    const { size } = await handle.stat();
    const buffer = await readBytes(handle, 0, Math.min(size, maxBytes));
    return new TextDecoder().decode(buffer, { stream: size > buffer.length });
  } finally {
    await handle.close();
  }
}

function reference(value, root) {
  const file = string(value);
  if (!file || file.includes('\0')) return null;
  if (path.isAbsolute(file)) return path.resolve(file);
  return root ? path.resolve(root, file) : null;
}

async function readRunRecords(directory, suffix, workDir, indexed) {
  const entries = await directoryEntries(directory);
  const records = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(suffix)) continue;
    const file = path.join(directory, entry.name);
    try {
      const stat = await fs.lstat(file);
      if (!stat.isFile()) continue;
      const raw = json(await readHead(file, 256 * KiB));
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const workspace = indexed ? reference(raw.workDir ?? raw.work_dir ?? raw.cwd, null) : workDir;
      const base = workspace ?? directory;
      const metaFile = indexed ? reference(raw.metaFile ?? raw.meta_file, base) : file;
      const run = {
        runId: string(raw.runId ?? raw.run_id),
        taskId: string(raw.taskId ?? raw.task_id),
        sessionId: string(raw.sessionId ?? raw.session_id),
        antigravityConversationId: string(raw.antigravityConversationId ?? raw.antigravity_conversation_id),
        antigravityProjectId: string(raw.antigravityProjectId ?? raw.antigravity_project_id),
        antigravityConversationTitle: string(raw.antigravityConversationTitle ?? raw.antigravity_conversation_title),
        workDir: workspace,
        metaFile,
        status: string(raw.status),
        pid: Number.isInteger(raw.pid) ? raw.pid : null,
        startedAt: isoTime(raw.startedAt ?? raw.started_at),
        finishedAt: isoTime(raw.finishedAt ?? raw.finished_at ?? raw.completedAt),
        model: string(raw.model),
        effort: string(raw.effort ?? raw.reasoningEffort ?? raw.reasoning_effort),
        logFile: reference(raw.logFile ?? raw.log_file, base),
        specFile: reference(raw.specFile ?? raw.spec_file, base),
        summaryFile: reference(raw.summaryFile ?? raw.summary_file, base),
      };
      records.push({ run, file, modified: stat.mtimeMs, indexed });
    } catch {
      // Workers can replace metadata while it is being read.
    }
  }
  return records;
}

async function runRecords(codexHome, workDir) {
  const workspace = string(workDir) ? path.resolve(workDir) : null;
  const [indexDir, taskDir] = await Promise.all([
    scopedDirectory(codexHome, path.join('codex-monitor', 'runs')),
    workspace ? scopedDirectory(workspace, '.codex-tasks') : null,
  ]);
  const [indexed, local] = await Promise.all([
    readRunRecords(indexDir, '.json', null, true),
    readRunRecords(taskDir, '.meta.json', workspace, false),
  ]);
  const merged = [];
  const byId = new Map();
  const byPath = new Map();
  const keyPath = (file) => process.platform === 'win32' ? file.toLowerCase() : file;
  for (const record of [...indexed, ...local].sort((a, b) => a.modified - b.modified)) {
    const { run, file } = record;
    const ids = [run.metaFile, file].filter(Boolean).map(keyPath);
    const hasSameRun = (candidate) => candidate && (!run.runId || !candidate.run.runId || run.runId === candidate.run.runId);
    let match = byId.get(run.runId) ?? ids.map((id) => byPath.get(id)).find(hasSameRun);
    if (!match) {
      match = { run: {}, records: [] };
      merged.push(match);
    }
    for (const [key, value] of Object.entries(run)) {
      if (value !== null) match.run[key] = value;
    }
    match.records.push(record);
    if (match.run.runId) byId.set(match.run.runId, match);
    for (const id of ids) byPath.set(id, match);
  }
  for (const match of merged) {
    const { run, records } = match;
    run.metaFile ??= records.at(-1).file;
    run.runId ??= run.metaFile;
    run.taskId ??= path.basename(run.metaFile).replace(/(?:\.meta)?\.json$/i, '');
    run.status ??= 'unknown';
  }
  return merged.sort((a, b) => (timestamp(b.run.startedAt) || 0) - (timestamp(a.run.startedAt) || 0)
    || b.records.at(-1).modified - a.records.at(-1).modified);
}

async function authorizedRunFile(record, field) {
  const file = record.run[field];
  if (!file) return null;
  try {
    const stat = await fs.lstat(file);
    if (!stat.isFile()) return null;
    const real = await fs.realpath(file);
    for (const source of record.records) {
      if (!samePath(source.run[field], file)) continue;
      if (source.indexed && samePath(real, file)) return real;
      const workDir = source.run.workDir;
      if (!workDir || !inside(path.join(workDir, '.codex-tasks'), file)) continue;
      const taskDir = source.indexed ? await scopedDirectory(workDir, '.codex-tasks') : path.dirname(source.file);
      if (taskDir && inside(taskDir, real)) return real;
    }
    return null;
  } catch {
    return null;
  }
}

async function effectiveStatus(record, now) {
  const { status, pid, startedAt } = record.run;
  if (status !== 'running') return status;
  if (Number.isInteger(pid) && pid > 0) {
    try {
      process.kill(pid, 0);
      return status;
    } catch (error) {
      if (error.code === 'EPERM') return status;
      if (error.code === 'ESRCH') return 'stale';
    }
  }
  if (now - timestamp(startedAt) > 12 * 60 * 60 * 1000) {
    const log = await authorizedRunFile(record, 'logFile');
    const stat = log ? await fs.stat(log).catch(() => null) : null;
    if (!stat || now - stat.mtimeMs > 30 * 60 * 1000) return 'stale';
  }
  return status;
}

async function preparedRuns(codexHome, workDir) {
  const records = await runRecords(codexHome, workDir);
  const now = Date.now();
  await Promise.all(records.map(async (record) => {
    record.run.status = await effectiveStatus(record, now);
  }));
  return records;
}

export async function listWorkerRuns({ codexHome, workDir } = {}) {
  return (await preparedRuns(homePath(codexHome), workDir)).map(({ run }) => run);
}

function countNewlines(buffer) {
  let count = 0;
  for (let index = buffer.indexOf(10); index >= 0; index = buffer.indexOf(10, index + 1)) count++;
  return count;
}

async function scanLog(file) {
  const handle = await fs.open(file, 'r');
  try {
    const stat = await handle.stat();
    const cached = logCache.get(file);
    const sameFile = cached && cached.stat.dev === stat.dev && cached.stat.ino === stat.ino && cached.stat.birthtimeMs === stat.birthtimeMs;
    if (sameFile && stat.size === cached.stat.size && stat.mtimeMs === cached.stat.mtimeMs) return cached;

    let offset = 0;
    let newlines = 0;
    let tail = Buffer.alloc(0);
    if (sameFile && stat.size > cached.stat.size) {
      const signature = cached.tail.subarray(Math.max(0, cached.tail.length - 64));
      const previousEnd = await readBytes(handle, cached.stat.size - signature.length, signature.length);
      if (previousEnd.equals(signature)) {
        offset = cached.stat.size;
        newlines = cached.newlines;
        tail = cached.tail;
      }
    }
    if (offset < stat.size) {
      for await (const chunk of handle.createReadStream({ start: offset, end: stat.size - 1, autoClose: false })) {
        newlines += countNewlines(chunk);
        const keep = Math.max(0, logBytes - chunk.length);
        tail = Buffer.concat([tail.subarray(Math.max(0, tail.length - keep)), chunk]);
      }
    }
    const result = { stat, tail, newlines };
    logCache.delete(file);
    logCache.set(file, result);
    if (logCache.size > 16) logCache.delete(logCache.keys().next().value);
    return result;
  } finally {
    await handle.close();
  }
}

async function readLogTail(file, lines) {
  if (!file) return { logTail: '', logLineCount: 0, logTruncated: false };
  try {
    const { stat, tail, newlines } = await scanLog(file);
    const finalNewline = tail.at(-1) === 10;
    const logLineCount = newlines + Number(stat.size > 0 && !finalNewline);
    const available = tail.toString('utf8').replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
    const selected = available.slice(-lines);
    const logTruncated = stat.size > tail.length && selected.length === available.length;
    if (logTruncated) selected[0] = selected[0].replace(/^\uFFFD+/, '');
    return { logTail: selected.join('\n'), logLineCount, logTruncated };
  } catch {
    return { logTail: '', logLineCount: 0, logTruncated: false };
  }
}

async function readLogAttribution(file, stat) {
  try {
    stat ??= await fs.lstat(file);
    if (!stat.isFile()) return null;
    const { mtimeMs, size } = stat;
    const cached = logAttributionCache.get(file);
    if (cached?.mtimeMs === mtimeMs && cached.size === size) return cached;

    const head = await readHead(file, 16 * KiB);
    const result = {
      mtimeMs, size,
      runId: head.match(/^\[CODEX-WORKER\][ \t]+RunId[ \t]*:[ \t]*(\S+)/m)?.[1] ?? null,
      sessionId: head.match(/^session id:[ \t]*([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\b/im)?.[1] ?? null,
    };
    logAttributionCache.delete(file);
    logAttributionCache.set(file, result);
    if (logAttributionCache.size > 2048) logAttributionCache.delete(logAttributionCache.keys().next().value);
    return result;
  } catch {
    return null;
  }
}

async function readRunHeadSessionId(logFile, expectedRunId = null) {
  if (!logFile) return null;
  const attr = await readLogAttribution(logFile);
  if (!attr?.sessionId) return null;
  if (expectedRunId && attr.runId && attr.runId !== expectedRunId) return null;
  return attr.sessionId;
}

async function runWithFiles(record, logTailLines = 250) {
  const [rawLogFile, specFile, summaryFile] = await Promise.all(
    ['logFile', 'specFile', 'summaryFile'].map((field) => authorizedRunFile(record, field)),
  );
  const logAttr = rawLogFile ? await readLogAttribution(rawLogFile) : null;
  const logMismatch = Boolean(logAttr?.runId && record.run.runId && logAttr.runId !== record.run.runId);
  const logFile = logMismatch ? null : rawLogFile;
  const [log, spec, summary] = await Promise.all([
    readLogTail(logFile, logTailLines),
    specFile ? readHead(specFile, 32 * KiB).catch(() => null) : null,
    summaryFile ? readHead(summaryFile, 32 * KiB).catch(() => null) : null,
  ]);
  const sessionId = record.run.sessionId ?? (logMismatch ? null : logAttr?.sessionId ?? null);
  return { ...record.run, ...log, spec, summary, sessionId };
}

export async function readRunFiles({ codexHome, runId, metaFile, workDir, taskId, logTailLines } = {}) {
  const records = await preparedRuns(homePath(codexHome), workDir);
  const requestedPath = metaFile ? path.resolve(workDir || '.', metaFile) : null;
  const match = string(runId)
    ? records.find(({ run }) => run.runId === runId)
    : records.find(({ run, records: sources }) => {
        if (requestedPath) return sources.some((source) => samePath(source.file, requestedPath) || samePath(source.run.metaFile, requestedPath));
        if (!workDir && !taskId) return false;
        return (!taskId || run.taskId === taskId) && (!workDir || samePath(run.workDir, path.resolve(workDir)));
      });
  if (!match) throw new Error('No indexed run or matching workspace task metadata was found.');
  return runWithFiles(match, logTailLines);
}

const sessionScanCount = 30;

async function walkSessionFiles(root) {
  if (!root) return { files: [], byId: new Map(), walkedAt: Date.now() };
  const pending = sessionWalkInFlight.get(root);
  if (pending) return pending;
  const run = (async () => {
    const files = [];
    const byId = new Map();
    const directories = [root];
    while (directories.length) {
      const directory = directories.pop();
      const entries = await directoryEntries(directory);
      for (const entry of entries) {
        const file = path.join(directory, entry.name);
        if (entry.isDirectory()) directories.push(file);
        if (!entry.isFile() || path.extname(entry.name) !== '.jsonl') continue;
        const stat = await fs.lstat(file).catch(() => null);
        if (stat?.isFile()) files.push({ file, mtimeMs: stat.mtimeMs, size: stat.size });
      }
    }
    files.sort((a, b) => b.mtimeMs - a.mtimeMs || a.file.localeCompare(b.file));
    for (const { file } of files) {
      const id = sessionIdFromFile(file)?.toLowerCase();
      if (id && !byId.has(id)) byId.set(id, file);
    }
    const result = { files, byId, walkedAt: Date.now() };
    sessionWalkCache.delete(root);
    sessionWalkCache.set(root, result);
    if (sessionWalkCache.size > 16) sessionWalkCache.delete(sessionWalkCache.keys().next().value);
    return result;
  })();
  sessionWalkInFlight.set(root, run);
  try {
    return await run;
  } finally {
    if (sessionWalkInFlight.get(root) === run) sessionWalkInFlight.delete(root);
  }
}

async function recentSessionFiles(root) {
  return (await walkSessionFiles(root)).files.slice(0, sessionScanCount);
}

async function sessionHeadId(file, stat) {
  const cached = sessionHeadIdCache.get(file);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.sessionId;
  const handle = await fs.open(file, 'r');
  try {
    const state = await readSessionHead(handle, stat.size);
    const id = state.sessionId?.toLowerCase() ?? null;
    sessionHeadIdCache.delete(file);
    sessionHeadIdCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, sessionId: id });
    if (sessionHeadIdCache.size > 512) sessionHeadIdCache.delete(sessionHeadIdCache.keys().next().value);
    return id;
  } finally {
    await handle.close();
  }
}

async function findSessionFileById(codexHome, targetId) {
  const needle = string(targetId)?.toLowerCase();
  const root = await scopedDirectory(codexHome, 'sessions');
  if (!needle || !root) return null;

  const verifyCandidate = async (candidate) => {
    if (!candidate) return null;
    try {
      const safe = await sessionFile(codexHome, candidate);
      const fromName = sessionIdFromFile(safe)?.toLowerCase();
      if (fromName === needle) return safe;
      const stat = await fs.stat(safe);
      const id = await sessionHeadId(safe, stat);
      return id === needle ? safe : null;
    } catch {
      return null;
    }
  };

  const cached = sessionWalkCache.get(root);
  if (cached?.byId.has(needle)) {
    const verified = await verifyCandidate(cached.byId.get(needle));
    if (verified) return verified;
  }

  const walk = await walkSessionFiles(root);
  if (walk.byId.has(needle)) {
    const verified = await verifyCandidate(walk.byId.get(needle));
    if (verified) return verified;
  }

  for (const entry of walk.files) {
    if (sessionIdFromFile(entry.file)) continue;
    const id = await sessionHeadId(entry.file, entry).catch(() => null);
    if (id) walk.byId.set(id, entry.file);
    if (id === needle) {
      const verified = await verifyCandidate(entry.file);
      if (verified) return verified;
    }
  }
  return null;
}

function parseRecords(text) {
  return text.split('\n').map(json).filter((entry) => entry && typeof entry === 'object');
}

async function readSessionHead(handle, size) {
  const state = sessionState();
  const buffer = Buffer.allocUnsafe(Math.min(size, 512 * KiB));
  let offset = 0;
  let lineStart = 0;
  let lines = 0;
  while (offset < buffer.length) {
    const { bytesRead } = await handle.read(buffer, offset, Math.min(32 * KiB, buffer.length - offset), offset);
    if (bytesRead === 0) break;
    const chunkStart = offset;
    offset += bytesRead;
    const available = buffer.subarray(0, offset);
    for (let end = available.indexOf(10, chunkStart); end >= 0; end = available.indexOf(10, end + 1)) {
      const record = json(available.toString('utf8', lineStart, end));
      if (record && typeof record === 'object') updateSession(state, record);
      lineStart = end + 1;
      lines++;
      if (lines === 40 || (state.sessionId && state.model && state.firstUserPrompt)) return state;
    }
  }
  if (offset === size && lineStart < offset) {
    const record = json(buffer.toString('utf8', lineStart, offset));
    if (record && typeof record === 'object') updateSession(state, record);
  }
  return state;
}

async function sessionSample(file, { includeHead = true } = {}) {
  const handle = await fs.open(file, 'r');
  try {
    const { size, mtimeMs } = await handle.stat();
    const state = includeHead ? await readSessionHead(handle, size) : null;
    const offset = Math.max(0, size - 32 * KiB);
    const buffer = await readBytes(handle, offset ? offset - 1 : 0, size - offset + Number(offset > 0));
    const start = offset ? buffer.indexOf(10) : -1;
    const tail = offset && start < 0 ? [] : parseRecords(buffer.subarray(start + 1).toString());
    if (state) for (const record of tail) updateSession(state, record);
    return { state, tail, mtimeMs };
  } finally {
    await handle.close();
  }
}

async function* jsonLines(file) {
  const stream = createReadStream(file);
  const lines = readline.createInterface({ input: stream, crlfDelay: Infinity });
  let lineNumber = 0;
  try {
    for await (const line of lines) {
      lineNumber++;
      const record = json(line);
      if (record && typeof record === 'object') yield { record, lineNumber };
    }
  } finally {
    lines.close();
    stream.destroy();
  }
}

function textParts(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((part) => {
    if (typeof part === 'string') return part;
    if (['input_text', 'output_text', 'text', 'summary_text'].includes(part?.type)) return string(part.text) ?? '';
    return '';
  }).filter(Boolean).join('\n');
}

function sessionState() {
  return {
    sessionId: null, cwd: null, originator: null, cliVersion: null, model: null, effort: null,
    agentNickname: null, parentThreadId: null, isSubagent: false,
    contextWindow: null, tokenUsage: null, firstUserPrompt: null, started: -Infinity, completed: -Infinity,
  };
}

function measured(value) {
  if (typeof value !== 'number' && !(typeof value === 'string' && value.trim())) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function usageCounts(info) {
  const usage = info?.total_token_usage ?? info?.totalTokenUsage ?? info?.last_token_usage ?? info?.lastTokenUsage;
  if (!usage) return null;
  return {
    totalTokens: measured(usage.total_tokens ?? usage.totalTokens),
    inputTokens: measured(usage.input_tokens ?? usage.inputTokens),
    cachedInputTokens: measured(usage.cached_input_tokens ?? usage.cachedInputTokens),
    outputTokens: measured(usage.output_tokens ?? usage.outputTokens),
    reasoningOutputTokens: measured(usage.reasoning_output_tokens ?? usage.reasoningOutputTokens),
  };
}

const userContext = /^\s*(?:# AGENTS\.md instructions\b|<environment_context>|<permissions instructions>)/i;
const otherUserContext = /^\s*<(?:INSTRUCTIONS|collaboration_mode|AGENTS\.md)>/i;

function updateSession(state, record) {
  const { type, payload } = record;
  if (!payload || typeof payload !== 'object') return;
  if (type === 'session_meta') {
    state.sessionId ??= string(payload.id ?? payload.session_id);
    state.cwd ??= string(payload.cwd);
    state.originator ??= string(payload.originator);
    state.cliVersion ??= string(payload.cli_version ?? payload.cliVersion);
    state.agentNickname ??= string(payload.agent_nickname ?? payload.agentNickname);
    state.parentThreadId ??= string(payload.parent_thread_id ?? payload.parentThreadId ?? payload.source?.subagent?.thread_spawn?.parent_thread_id);
    state.isSubagent ||= Boolean(state.parentThreadId || payload.source?.subagent);
  }
  if (type === 'session_meta' || type === 'turn_context' || (type === 'event_msg' && payload.type === 'task_started')) {
    state.model = string(payload.model) ?? state.model;
    state.effort = string(payload.effort ?? payload.reasoning_effort ?? payload.collaboration_mode?.settings?.reasoning_effort) ?? state.effort;
    state.contextWindow = measured(payload.model_context_window ?? payload.context_window ?? payload.contextWindow) ?? state.contextWindow;
  }
  if (type === 'event_msg') {
    const time = timestamp(record.timestamp ?? payload.timestamp);
    if (Number.isFinite(time) && ['task_started', 'turn_started'].includes(payload.type)) state.started = Math.max(state.started, time);
    if (Number.isFinite(time) && ['task_complete', 'turn_complete', 'turn_aborted'].includes(payload.type)) state.completed = Math.max(state.completed, time);
    if (payload.type === 'token_count') {
      state.tokenUsage = usageCounts(payload.info) ?? state.tokenUsage;
      state.contextWindow = measured(payload.info?.model_context_window ?? payload.info?.modelContextWindow) ?? state.contextWindow;
    }
  }
  if (!state.firstUserPrompt) {
    const prompt = type === 'response_item' && payload.type === 'message' && payload.role === 'user'
      ? textParts(payload.content)
      : type === 'event_msg' && payload.type === 'user_message' ? string(payload.message) : null;
    if (prompt?.trim() && !userContext.test(prompt) && !otherUserContext.test(prompt)) {
      state.firstUserPrompt = clipText(prompt.trim().replace(/\s+/g, ' '), 320);
    }
  }
}

function activeSession(state, mtimeMs) {
  return Date.now() - mtimeMs < 20_000 && state.started > state.completed;
}

function sessionIdFromFile(file) {
  const match = path.basename(file).match(/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.jsonl$/i);
  return match?.[1] ?? null;
}

async function readSessionIndex(codexHome) {
  const index = new Map();
  const file = path.join(codexHome, 'session_index.jsonl');
  try {
    if (!(await fs.lstat(file)).isFile()) return index;
    for await (const { record } of jsonLines(file)) {
      if (!string(record.id) || !string(record.thread_name)) continue;
      const previous = index.get(record.id);
      const updatedAt = timestamp(record.updated_at);
      if (previous?.updatedAt > updatedAt) continue;
      index.set(record.id, { threadName: record.thread_name, updatedAt });
    }
  } catch {
    // Missing or concurrently replaced session index is normal.
  }
  return index;
}

async function sessionInventory(codexHome) {
  const root = await scopedDirectory(codexHome, 'sessions');
  const [files, index] = await Promise.all([recentSessionFiles(root), readSessionIndex(codexHome)]);
  const samples = await Promise.all(files.map(async ({ file }) => {
    const sample = await sessionSample(file).catch(() => null);
    if (!sample) return null;
    const { state } = sample;
    const sessionId = state.sessionId ?? sessionIdFromFile(file);
    return {
      tail: sample.tail,
      mtimeMs: sample.mtimeMs,
      session: {
        sessionId, sessionPath: file, threadName: index.get(sessionId)?.threadName ?? null, cwd: state.cwd,
        firstUserPrompt: state.firstUserPrompt, model: state.model, effort: state.effort,
        agentNickname: state.agentNickname, parentThreadId: state.parentThreadId, isSubagent: state.isSubagent,
        antigravityConversationId: null, antigravityConversationTitle: null,
        mtime: new Date(sample.mtimeMs).toISOString(), isActive: activeSession(state, sample.mtimeMs),
      },
    };
  }));
  return samples.filter(Boolean);
}

export async function listCodexSessions({ codexHome } = {}) {
  return (await sessionInventory(homePath(codexHome))).map(({ session }) => session);
}

async function sessionFile(codexHome, sessionPath) {
  const root = await scopedDirectory(codexHome, 'sessions');
  if (!root || !string(sessionPath)) throw new Error('Session path must be inside the Codex sessions directory.');
  const configured = path.join(codexHome, 'sessions');
  const requested = path.resolve(configured, sessionPath);
  if ((!inside(configured, requested) && !inside(root, requested)) || path.extname(requested) !== '.jsonl') {
    throw new Error('Session path must point to a .jsonl file inside the Codex sessions directory.');
  }
  const file = await fs.realpath(requested).catch(() => null);
  if (!file || !inside(root, file) || path.extname(file) !== '.jsonl' || !(await fs.stat(file).catch(() => null))?.isFile()) {
    throw new Error('Session path must point to an existing .jsonl file inside the Codex sessions directory.');
  }
  return file;
}

function printable(value) {
  return typeof value === 'string' ? value : value == null ? '' : JSON.stringify(value);
}

function displayedText(value, maxBytes) {
  const clipped = clipText(value, maxBytes);
  return clipped === value ? value : `${clipped}\n…`;
}

function timelineItem(record, lineNumber) {
  const payload = record.payload;
  if (!payload || typeof payload !== 'object') return null;
  const { type } = payload;
  const common = { type, timestamp: isoTime(record.timestamp ?? payload.timestamp), lineNumber };
  const agentParties = payload.author ?? payload.recipient ?? payload.sender;
  if (type === 'agent_message' && (record.type === 'response_item' || (record.type === 'event_msg' && agentParties))) {
    const raw = textParts(payload.message ?? payload.text ?? payload.content);
    const match = raw.match(/^\s*Message Type:\s*([^\r\n]+)\r?\n(?:Task name:\s*[^\r\n]+\r?\n)?(?:Sender:\s*[^\r\n]+\r?\n)?Payload:\s*(?:\r?\n)?([\s\S]*)$/i);
    const body = match ? match[2].trim() : raw;
    if (!body.trim()) return null;
    return {
      ...common, author: string(payload.author ?? payload.sender), recipient: string(payload.recipient),
      ...(match ? { messageType: match[1].trim() } : {}),
      text: displayedText(body, 32 * KiB),
    };
  }
  if (record.type === 'event_msg') {
    if (['task_started', 'turn_started'].includes(type)) return { ...common, type: 'task_started' };
    if (['task_complete', 'turn_complete', 'turn_aborted'].includes(type)) {
      return { ...common, type: 'task_complete', text: type === 'turn_aborted' ? string(payload.reason) : null };
    }
    if (type === 'token_count' && payload.info) return { ...common, tokenUsage: usageCounts(payload.info) };
    return null;
  }
  if (record.type !== 'response_item') return null;
  if (type === 'message' && ['user', 'assistant'].includes(payload.role)) {
    const text = textParts(payload.content);
    if (!text.trim()) return null;
    const collapsed = payload.role === 'user' && (userContext.test(text) || otherUserContext.test(text));
    return { ...common, role: payload.role, text: displayedText(text, 32 * KiB), collapsed };
  }
  if (type === 'reasoning') {
    const text = textParts(payload.summary);
    return text.trim() ? { ...common, text: displayedText(text, 32 * KiB) } : null;
  }
  const callId = string(payload.call_id ?? payload.callId);
  if (['function_call', 'custom_tool_call'].includes(type)) {
    return { ...common, type: 'tool_call', name: string(payload.name), callId, args: printable(payload.arguments ?? payload.input).slice(0, 2000) };
  }
  if (['function_call_output', 'custom_tool_call_output'].includes(type)) {
    return { ...common, type: 'tool_output', callId, text: printable(payload.output).slice(0, 3000) };
  }
  return null;
}

export async function readSessionDetail({ codexHome, sessionPath, maxItems = 150, before } = {}) {
  const file = await sessionFile(homePath(codexHome), sessionPath);
  const { mtimeMs } = await fs.stat(file);
  const state = sessionState();
  const timelineBuffer = [];
  let eligible = 0;
  for await (const { record, lineNumber } of jsonLines(file)) {
    updateSession(state, record);
    if (before && lineNumber >= before) continue;
    const item = timelineItem(record, lineNumber);
    if (item) timelineBuffer[eligible++ % maxItems] = item;
  }
  const timeline = [];
  let remainingBytes = 2 * 1024 * KiB;
  let index = eligible - 1;
  const first = Math.max(0, eligible - maxItems);
  for (; index >= first; index--) {
    const item = timelineBuffer[index % maxItems];
    remainingBytes -= Buffer.byteLength(JSON.stringify(item)) + 1;
    if (remainingBytes < 0 && timeline.length) break;
    timeline.push(item);
  }
  timeline.reverse();
  return {
    sessionId: state.sessionId ?? sessionIdFromFile(file), cwd: state.cwd, originator: state.originator,
    cliVersion: state.cliVersion, model: state.model, effort: state.effort, contextWindow: state.contextWindow,
    agentNickname: state.agentNickname, parentThreadId: state.parentThreadId, isSubagent: state.isSubagent,
    tokenUsage: state.tokenUsage, isActive: activeSession(state, mtimeMs), timeline,
    nextBefore: index >= 0 ? timeline[0]?.lineNumber ?? null : null,
  };
}

function quotaWindow(raw) {
  const usedPercent = measured(raw?.usedPercent ?? raw?.used_percent);
  if (usedPercent === null) return null;
  const windowMinutes = measured(raw.windowDurationMins ?? raw.window_duration_mins ?? raw.windowMinutes ?? raw.window_minutes);
  const reset = raw.resetsAt ?? raw.resets_at;
  return {
    usedPercent: Math.min(100, Math.max(0, usedPercent)),
    windowMinutes: windowMinutes > 0 ? windowMinutes : null,
    resetsAt: isoTime(measured(reset) ?? reset),
  };
}

export function normalizeRateLimits(raw, { source = null, updatedAt = null } = {}) {
  if (!raw || typeof raw !== 'object') return null;
  const rate = raw.rateLimitsByLimitId?.codex ?? raw.rate_limits_by_limit_id?.codex ?? raw.rateLimits ?? raw.rate_limits ?? raw;
  const primary = quotaWindow(rate.primary);
  const secondary = quotaWindow(rate.secondary);
  const plan = string(rate.planType ?? rate.plan_type ?? raw.planType ?? raw.plan_type);
  const hasCredits = rate.credits?.hasCredits ?? rate.credits?.has_credits;
  const unlimited = rate.credits?.unlimited;
  const balance = rate.credits?.balance;
  const credits = typeof hasCredits === 'boolean' || typeof unlimited === 'boolean' || string(balance) || Number.isFinite(balance)
    ? {
        hasCredits: typeof hasCredits === 'boolean' ? hasCredits : null,
        unlimited: typeof unlimited === 'boolean' ? unlimited : null,
        balance: typeof balance === 'string' ? clipText(balance, 128) : Number.isFinite(balance) ? balance : null,
      }
    : null;
  if (!primary && !secondary && !credits && !plan) return null;
  const limitId = string(rate.limitId ?? rate.limit_id);
  return {
    source, primary, secondary, credits, planType: plan ? clipText(plan, 128) : null,
    updatedAt: isoTime(updatedAt), limitId: limitId ? clipText(limitId, 128) : null,
  };
}

function quotaFromSamples(samples) {
  let newest = null;
  let general = null;
  for (const { tail, mtimeMs } of samples.slice(0, 6)) {
    for (const { type, timestamp: time, payload } of tail) {
      if (type !== 'event_msg' || payload?.type !== 'token_count') continue;
      const quota = normalizeRateLimits(payload.rate_limits ?? payload.rateLimits, { source: 'sessions', updatedAt: time ?? mtimeMs });
      if (!quota) continue;
      if (!newest || (quota.updatedAt ?? '') >= (newest.updatedAt ?? '')) newest = quota;
      if ((!quota.limitId || quota.limitId === 'codex') && (!general || (quota.updatedAt ?? '') >= (general.updatedAt ?? ''))) general = quota;
    }
  }
  return general ?? newest;
}

async function codexLauncher() {
  if (process.platform !== 'win32') return { command: 'codex', args: [] };
  const prefixes = [process.env.npm_config_prefix, path.dirname(process.execPath),
    process.env.APPDATA && path.join(process.env.APPDATA, 'npm'), ...(process.env.PATH ?? '').split(path.delimiter)];
  for (const prefix of new Set(prefixes.filter(Boolean))) {
    const launcher = path.join(prefix, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
    if ((await fs.stat(launcher).catch(() => null))?.isFile()) return { command: process.execPath, args: [launcher] };
  }
  return { command: 'codex', args: [] };
}

function requestRateLimits(launcher, args, codexHome, timeout) {
  return new Promise((resolve) => {
    const child = spawn(launcher.command, [...launcher.args, 'app-server', ...args], {
      env: { ...process.env, CODEX_HOME: codexHome }, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
    });
    const lines = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    let settled = false;
    let initialized = false;
    const timer = setTimeout(() => finish(null, false), timeout);

    function finish(quota, tryAlternate) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      lines.close();
      child.stdin.end();
      const killTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill();
      }, 150);
      killTimer.unref();
      resolve({ quota, tryAlternate });
    }

    function send(message) {
      child.stdin.write(`${JSON.stringify(message)}\n`);
    }

    child.once('error', () => finish(null, false));
    child.once('close', () => finish(null, !initialized));
    child.stdin.on('error', () => finish(null, !initialized));
    child.stdout.on('error', () => finish(null, !initialized));
    lines.on('line', (line) => {
      const message = json(line);
      if (message?.id === 1 && !initialized) {
        if (message.error) return finish(null, false);
        initialized = true;
        send({ method: 'initialized' });
        send({ id: 2, method: 'account/rateLimits/read' });
      } else if (message?.id === 2) {
        const quota = message.error ? null : normalizeRateLimits(message.result, { source: 'app-server', updatedAt: Date.now() });
        finish(quota, false);
      }
    });
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'codex_monitor', title: 'Codex Monitor', version: '0.1.0' } } });
  });
}

async function liveQuota(codexHome) {
  try {
    const deadline = Date.now() + 4000;
    const launcher = await codexLauncher();
    const first = await requestRateLimits(launcher, ['--stdio'], codexHome, Math.max(1, deadline - Date.now()));
    const remaining = deadline - Date.now();
    if (!first.tryAlternate || remaining <= 0) return first.quota;
    return (await requestRateLimits(launcher, ['--listen', 'stdio://'], codexHome, remaining)).quota;
  } catch {
    return null;
  }
}

export async function readCodexQuota({ codexHome, includeLiveQuota = false } = {}) {
  const home = homePath(codexHome);
  if (includeLiveQuota) {
    const quota = await liveQuota(home);
    if (quota) return quota;
  }
  const root = await scopedDirectory(home, 'sessions');
  const files = (await recentSessionFiles(root)).slice(0, 6);
  const samples = await Promise.all(files.map(({ file }) => sessionSample(file, { includeHead: false }).catch(() => null)));
  return quotaFromSamples(samples.filter(Boolean));
}

const gitReadArgs = ['--no-pager', '--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false'];

async function readGit(workDir, args, maxBuffer = 2 * 1024 * KiB) {
  try {
    const { stdout } = await execFileAsync('git', [...gitReadArgs, ...args], {
      cwd: workDir, timeout: 5000, maxBuffer, encoding: 'buffer', windowsHide: true,
    });
    return { bytes: stdout, truncated: false };
  } catch (error) {
    if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' && Buffer.isBuffer(error.stdout)) {
      return { bytes: error.stdout, truncated: true };
    }
    return { bytes: Buffer.alloc(0), truncated: false, error };
  }
}

function diffLineStats(...results) {
  const stats = new Map();
  if (results.some(({ error, truncated }) => error || truncated)) return stats;
  for (const { bytes } of results) {
    const entries = bytes.toString().split('\0');
    entries.pop();
    for (let index = 0; index < entries.length; index++) {
      const entry = entries[index].match(/^(\d+|-)\t(\d+|-)\t(.*)$/s);
      if (!entry) continue;
      const [, added, removed, relative] = entry;
      let filePath = relative;
      // With -z, Git gives renamed files a blank path followed by old and new paths.
      if (!filePath) {
        filePath = entries[index + 2];
        index += 2;
      }
      if (!filePath) continue;
      const previous = stats.get(filePath);
      const binary = added === '-' || removed === '-' || previous?.additions === null;
      stats.set(filePath, {
        additions: binary ? null : (previous?.additions ?? 0) + Number(added),
        deletions: binary ? null : (previous?.deletions ?? 0) + Number(removed),
      });
    }
  }
  return stats;
}

function changedFiles(statusBuffer, repoRoot, lineStats) {
  const entries = statusBuffer.toString().split('\0');
  entries.pop();
  const files = [];
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    if (entry[2] !== ' ') continue;
    const status = entry.slice(0, 2).trim();
    const relative = entry.slice(3);
    const oldPath = /[RC]/.test(status) ? entries[++index] : null;
    if (oldPath === undefined || !relative) continue;
    const file = path.resolve(repoRoot, relative);
    if (inside(repoRoot, file)) {
      const stats = status === '??' ? null : lineStats.get(relative);
      const { additions = null, deletions = null } = stats ?? {};
      files.push({ path: relative, status, oldPath, fileUri: pathToFileURL(file).href, additions, deletions });
    }
  }
  return files;
}

function formatDiff(staged, unstaged, maxDiffBytes) {
  const parts = [];
  if (unstaged.bytes.length) {
    if (staged.bytes.length) parts.push(Buffer.from('### Unstaged changes\n'));
    parts.push(unstaged.bytes);
  }
  if (staged.bytes.length) {
    if (parts.length) parts.push(Buffer.from('\n'));
    parts.push(Buffer.from('### Staged changes\n'), staged.bytes);
  }
  const bytes = Buffer.concat(parts);
  const truncated = staged.truncated || unstaged.truncated || bytes.length > maxDiffBytes;
  return {
    diff: new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes.subarray(0, maxDiffBytes), { stream: truncated }),
    truncated,
  };
}

export async function readGitDiff({ workDir, maxDiffBytes = 120_000 } = {}) {
  const directory = path.resolve(workDir);
  const unavailable = { workDir: directory, isGitRepo: false, branch: null, files: [], diff: '', truncated: false };
  const check = await readGit(directory, ['rev-parse', '--is-inside-work-tree']);
  if (check.bytes.toString().trim() !== 'true') {
    return { ...unavailable, error: check.error?.code === 'ENOENT' ? 'Git or workspace directory is unavailable.' : 'Workspace is outside a Git work tree.' };
  }
  const root = await readGit(directory, ['rev-parse', '--show-toplevel']);
  if (root.error || !root.bytes.length) return { ...unavailable, error: 'Could not determine the Git work tree root.' };
  const repoRoot = path.resolve(root.bytes.toString().replace(/\r?\n$/, ''));
  const diffArgs = ['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--submodule=short'];
  const [head, status, staged, unstaged, stagedStats, unstagedStats] = await Promise.all([
    readGit(repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD']),
    readGit(repoRoot, ['status', '--porcelain=v1', '-uall', '-z']),
    readGit(repoRoot, [...diffArgs, '--cached'], maxDiffBytes),
    readGit(repoRoot, diffArgs, maxDiffBytes),
    readGit(repoRoot, [...diffArgs, '--numstat', '-z', '--cached']),
    readGit(repoRoot, [...diffArgs, '--numstat', '-z']),
  ]);
  const branch = head.error ? await readGit(repoRoot, ['symbolic-ref', '--quiet', '--short', 'HEAD']) : head;
  const error = [status, staged, unstaged].some((result) => result.error) ? 'Git could not read part of the workspace changes.' : null;
  return {
    workDir: directory, repoRoot, isGitRepo: true, branch: branch.bytes.toString().trim() || null,
    files: changedFiles(status.bytes, repoRoot, diffLineStats(stagedStats, unstagedStats)),
    filesTruncated: status.truncated,
    ...formatDiff(staged, unstaged, maxDiffBytes), error,
  };
}

function jsonSize(value) {
  return Buffer.byteLength(JSON.stringify(value));
}

function fitString(text, maxBytes, keepEnd = false) {
  if (typeof text !== 'string' || jsonSize(text) <= maxBytes) return text;
  let lower = 0;
  let upper = text.length;
  const section = (length) => keepEnd ? text.slice(text.length - length) : text.slice(0, length);
  while (lower < upper) {
    const candidate = Math.ceil((lower + upper) / 2);
    if (jsonSize(section(candidate)) <= maxBytes) lower = candidate;
    else upper = candidate - 1;
  }
  return keepEnd ? section(lower).replace(/^[\uDC00-\uDFFF]/, '') : section(lower).replace(/[\uD800-\uDBFF]$/, '');
}

function fitSnapshot(snapshot) {
  const limit = 500_000;
  if (jsonSize(snapshot) <= limit) return snapshot;
  const { activeRun } = snapshot;
  if (activeRun) {
    const logTail = fitString(activeRun.logTail, 230_000, true);
    activeRun.logTruncated ||= logTail !== activeRun.logTail;
    activeRun.logTail = logTail;
    activeRun.spec = fitString(activeRun.spec, 56_000);
    activeRun.summary = fitString(activeRun.summary, 56_000);
  }
  const { runs, sessions } = snapshot;
  const activeSessionId = snapshot.activeRun?.sessionId?.toLowerCase();
  const orderedSessions = activeSessionId
    ? [...sessions.filter((session) => session.sessionId?.toLowerCase() === activeSessionId),
       ...sessions.filter((session) => session.sessionId?.toLowerCase() !== activeSessionId)]
    : sessions;
  snapshot.runs = [];
  snapshot.sessions = [];
  let size = jsonSize(snapshot);
  if (size > limit) {
    snapshot.activeRun = null;
    size = jsonSize(snapshot);
  }
  // Keep both lists useful and protect activeRun's matching session from tail eviction.
  for (let index = 0; index < Math.max(runs.length, orderedSessions.length); index++) {
    for (const [row, list] of [[runs[index], snapshot.runs], [orderedSessions[index], snapshot.sessions]]) {
      if (!row) continue;
      const bytes = jsonSize(row) + Number(list.length > 0);
      if (size + bytes > limit) continue;
      list.push(row);
      size += bytes;
    }
  }
  return snapshot;
}

async function recentEntries(directory, matches, limit) {
  const entries = (await directoryEntries(directory)).filter(matches);
  const files = await Promise.all(entries.map(async (entry) => {
    const file = path.join(directory, entry.name);
    const stat = await fs.lstat(file).catch(() => null);
    if (!stat || (entry.isDirectory() ? !stat.isDirectory() : !stat.isFile())) return null;
    return { file, name: entry.name, stat };
  }));
  return files.filter(Boolean)
    .sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs || a.name.localeCompare(b.name)).slice(0, limit);
}

async function readAntigravityLinks(appDataDir) {
  const brain = await scopedDirectory(appDataDir, 'brain');
  const conversations = await recentEntries(brain, (entry) => entry.isDirectory() && /^[0-9a-f-]{8,}$/i.test(entry.name), 40);
  const runToConv = new Map();
  const sessionToConv = new Map();
  for (const { file: directory, name: conversationId } of conversations) {
    const tasks = await scopedDirectory(directory, path.join('.system_generated', 'tasks'));
    const logs = await recentEntries(tasks, (entry) => entry.isFile() && entry.name.endsWith('.log'), 25);
    const links = await Promise.all(logs.map(({ file, stat }) => readLogAttribution(file, stat)));
    for (const link of links) {
      if (link?.runId && !runToConv.has(link.runId)) runToConv.set(link.runId, conversationId);
      const sessionId = link?.sessionId?.toLowerCase();
      if (sessionId && !sessionToConv.has(sessionId)) sessionToConv.set(sessionId, conversationId);
    }
  }
  return { runToConv, sessionToConv };
}

function conversationTitle(value) {
  return string(string(value)?.trim().slice(0, 160));
}

async function readLanguageServerTitles(address, csrfToken) {
  const titles = new Map();
  try {
    const endpoint = new URL(`http://${address}/product.v1.ConversationService/ListConversations`);
    const body = JSON.stringify({ pageSize: 50, includeArchived: true });
    const response = await new Promise((resolve, reject) => {
      const req = request(endpoint, {
        method: 'POST', signal: AbortSignal.timeout(1500),
        headers: {
          'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body),
          'Connect-Protocol-Version': '1', 'x-antigravity-csrf-token': csrfToken,
        },
      }, resolve);
      req.on('error', reject);
      req.end(body);
    });
    if (response.statusCode !== 200) {
      response.destroy();
      return titles;
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of response) {
      size += chunk.length;
      if (size > 2 * 1024 * KiB) return titles;
      chunks.push(chunk);
    }
    const { conversations } = json(Buffer.concat(chunks).toString()) ?? {};
    if (!Array.isArray(conversations)) return titles;
    for (const conversation of conversations) {
      const id = string(conversation?.conversationId ?? conversation?.conversation_id ?? conversation?.id);
      const title = conversationTitle(conversation?.annotations?.title || conversation?.title || conversation?.state?.summary);
      if (id && title) titles.set(id, title);
    }
  } catch {
    // The language server is optional and can exit while the dashboard is polling.
  }
  return titles;
}

async function readLocalConversationDbTitles(appDataDir, missingIds) {
  const titles = new Map();
  if (!appDataDir || !missingIds?.length) return titles;

  try {
    const dbPath = path.join(appDataDir, 'conversation_summaries.db');
    const stat = await fs.lstat(dbPath);
    if (!stat.isFile()) return titles;
    const { DatabaseSync } = await import('node:sqlite');
    const { mtimeMs, size } = stat;
    const now = Date.now();
    let cache = localConversationDbCache.get(dbPath);
    if (!cache || cache.mtimeMs !== mtimeMs || cache.size !== size || cache.expiresAt <= now) {
      // The expiry also covers SQLite writes that have not reached the main file yet.
      cache = { mtimeMs, size, expiresAt: now + 15_000, titles: new Map() };
      localConversationDbCache.set(dbPath, cache);
    }

    const ids = [...new Set(missingIds)];
    const uncachedIds = ids.filter((id) => !cache.titles.has(id));
    if (uncachedIds.length) {
      // Remember misses and failed reads until the cache expires or the database changes.
      for (const id of uncachedIds) cache.titles.set(id, null);
      const found = new Map();
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        try { db.exec('PRAGMA busy_timeout = 500'); } catch {}
        const normalize = (value) => clipText(String(value || '').replace(/\s+/g, ' ').trim(), 160);
        const chunkSize = 200;
        for (let offset = 0; offset < uncachedIds.length; offset += chunkSize) {
          const chunk = uncachedIds.slice(offset, offset + chunkSize);
          const placeholders = chunk.map(() => '?').join(', ');
          const statement = db.prepare(`
            SELECT conversation_id, title, preview FROM conversation_summaries
            WHERE conversation_id IN (${placeholders})
          `);
          for (const row of statement.all(...chunk)) {
            const title = normalize(row.title) || normalize(row.preview);
            if (title) found.set(row.conversation_id, title);
          }
        }
      } finally {
        db.close();
      }
      for (const [id, title] of found) cache.titles.set(id, title);
    }

    for (const id of ids) {
      const title = cache.titles.get(id);
      if (title) titles.set(id, title);
    }
  } catch {
    // The local database and the SQLite module may be unavailable.
  }
  return titles;
}

async function readAntigravityTitles({ runs, sessions, conversationId, appDataDir, disableLiveConversationLookup }) {
  const titles = new Map();
  const ids = new Set();
  if (conversationId) ids.add(conversationId);
  for (const { antigravityConversationId: id, antigravityConversationTitle: rawTitle } of runs) {
    if (!id) continue;
    ids.add(id);
    const title = conversationTitle(rawTitle);
    if (title && !titles.has(id)) titles.set(id, title);
  }
  for (const { antigravityConversationId: id } of sessions) {
    if (id) ids.add(id);
  }
  const address = process.env.ANTIGRAVITY_LS_ADDRESS;
  const csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN;
  if (!disableLiveConversationLookup && address && csrfToken) {
    const { key, expiresAt } = conversationTitleCache ?? {};
    const cacheKey = JSON.stringify([address, csrfToken]);
    if (key !== cacheKey || expiresAt <= Date.now()) {
      conversationTitleCache = { key: cacheKey, expiresAt: Date.now() + 15_000, titles: readLanguageServerTitles(address, csrfToken) };
    }
    for (const [id, title] of await conversationTitleCache.titles) titles.set(id, title);
  }

  const missingIds = [...ids].filter((id) => !titles.has(id));
  if (missingIds.length) {
    for (const [id, title] of await readLocalConversationDbTitles(appDataDir, missingIds)) {
      titles.set(id, title);
    }
  }
  return titles;
}

async function attributeRuns(records, runToConv, sessionToConv) {
  await Promise.all(records.map(async (record) => {
    const { run } = record;
    run.sessionId ??= await readRunHeadSessionId(await authorizedRunFile(record, 'logFile'), run.runId);
    run.antigravityConversationId ??= runToConv.get(run.runId) ?? sessionToConv.get(run.sessionId?.toLowerCase()) ?? null;
  }));
  // A session logged by Antigravity wins over an indirect match from Worker metadata.
  for (const { run } of records) {
    const sessionId = run.sessionId?.toLowerCase();
    if (sessionId && run.antigravityConversationId && !sessionToConv.has(sessionId)) {
      sessionToConv.set(sessionId, run.antigravityConversationId);
    }
  }
}

export async function resolveSession({
  codexHome, workDir, runId, sessionId, conversationId, scope, antigravityAppDataDir, disableLiveConversationLookup = false,
} = {}) {
  const home = homePath(codexHome);
  const appDataDir = antigravityAppDataDir || process.env.ANTIGRAVITY_APP_DATA_DIR
    || path.join(os.homedir(), '.gemini', 'antigravity');
  const wantedRunId = string(runId);
  const wantedSessionId = string(sessionId);
  if (!wantedRunId && !wantedSessionId) return { session: null, reason: 'missing' };

  const [records, { runToConv, sessionToConv }] = await Promise.all([
    preparedRuns(home, workDir),
    readAntigravityLinks(appDataDir),
  ]);
  await attributeRuns(records, runToConv, sessionToConv);

  let matchedRun = null;
  let targetSessionId = wantedSessionId;
  if (wantedRunId) {
    const match = records.find(({ run }) => run.runId === wantedRunId);
    if (!match) return { session: null, reason: 'missing' };
    matchedRun = match.run;
    if (scope === 'current' && conversationId && matchedRun.antigravityConversationId !== conversationId) {
      return { session: null, reason: 'conflict' };
    }
    targetSessionId = matchedRun.sessionId;
    if (!targetSessionId) {
      return { session: null, reason: matchedRun.status === 'running' ? 'pending' : 'missing' };
    }
  }

  const file = await findSessionFileById(home, targetSessionId);
  if (!file) {
    return { session: null, reason: matchedRun?.status === 'running' ? 'pending' : 'missing' };
  }

  const [sample, index] = await Promise.all([
    sessionSample(file).catch(() => null),
    readSessionIndex(home),
  ]);
  if (!sample) return { session: null, reason: 'missing' };
  const { state, mtimeMs } = sample;
  const resolvedId = state.sessionId ?? sessionIdFromFile(file);
  if (!resolvedId || resolvedId.toLowerCase() !== targetSessionId.toLowerCase()) {
    return { session: null, reason: 'missing' };
  }

  let sessionConvId = sessionToConv.get(resolvedId.toLowerCase()) ?? null;
  let parentId = state.parentThreadId?.toLowerCase();
  const visited = new Set([resolvedId.toLowerCase()]);
  for (let depth = 0; !sessionConvId && parentId && !visited.has(parentId) && depth < 8; depth++) {
    visited.add(parentId);
    sessionConvId = sessionToConv.get(parentId) ?? null;
    if (sessionConvId) break;
    const parentFile = await findSessionFileById(home, parentId);
    const parentSample = parentFile ? await sessionSample(parentFile).catch(() => null) : null;
    parentId = parentSample?.state?.parentThreadId?.toLowerCase() ?? null;
  }

  if (scope === 'current' && conversationId && sessionConvId !== conversationId) {
    return { session: null, reason: 'conflict' };
  }

  const session = {
    sessionId: resolvedId,
    sessionPath: file,
    threadName: index.get(resolvedId)?.threadName ?? null,
    cwd: state.cwd,
    firstUserPrompt: state.firstUserPrompt,
    model: state.model,
    effort: state.effort,
    agentNickname: state.agentNickname,
    parentThreadId: state.parentThreadId,
    isSubagent: state.isSubagent,
    antigravityConversationId: sessionConvId,
    antigravityConversationTitle: null,
    mtime: new Date(mtimeMs).toISOString(),
    isActive: activeSession(state, mtimeMs),
  };

  if (sessionConvId) {
    const titles = await readAntigravityTitles({
      runs: matchedRun ? [matchedRun] : [],
      sessions: [session],
      conversationId,
      appDataDir,
      disableLiveConversationLookup,
    });
    session.antigravityConversationTitle = titles.get(sessionConvId) ?? null;
  }

  return { session, reason: null };
}

function attributeSessions(sessions, sessionToConv) {
  const sessionById = new Map(sessions.filter((session) => session.sessionId)
    .map((session) => [session.sessionId.toLowerCase(), session]));
  for (const session of sessions) {
    const id = session.sessionId?.toLowerCase();
    const visited = new Set([id]);
    let conversationId = sessionToConv.get(id);
    let parentId = session.parentThreadId?.toLowerCase();
    while (!conversationId && parentId && !visited.has(parentId)) {
      visited.add(parentId);
      conversationId = sessionToConv.get(parentId);
      parentId = sessionById.get(parentId)?.parentThreadId?.toLowerCase();
    }
    session.antigravityConversationId = conversationId ?? null;
  }
}

function summarizeConversations(runs, sessions, titles, currentId) {
  const byId = new Map();
  const entry = (conversationId) => ({
    conversationId, title: titles.get(conversationId) ?? conversationId.slice(0, 8),
    runCount: 0, sessionCount: 0, latestAt: null, hasActive: false,
  });
  function count(id, field, time, active) {
    if (!id) return;
    const conversation = byId.get(id) ?? entry(id);
    conversation[field]++;
    if (time && (!conversation.latestAt || time > conversation.latestAt)) conversation.latestAt = time;
    conversation.hasActive ||= active;
    byId.set(id, conversation);
  }
  for (const run of runs) count(run.antigravityConversationId, 'runCount', run.finishedAt ?? run.startedAt, run.status === 'running');
  for (const session of sessions) count(session.antigravityConversationId, 'sessionCount', session.mtime, session.isActive);
  const conversations = [...byId.values()].sort((a, b) => (b.latestAt ?? '').localeCompare(a.latestAt ?? ''));
  if (currentId && !byId.has(currentId)) conversations.unshift(entry(currentId));
  return conversations;
}

export async function monitorSnapshot({
  codexHome, workDir, runId, logTailLines, includeLiveQuota = false,
  conversationId, scope, antigravityAppDataDir, disableLiveConversationLookup = false,
} = {}) {
  const home = homePath(codexHome);
  const appDataDir = antigravityAppDataDir || process.env.ANTIGRAVITY_APP_DATA_DIR
    || path.join(os.homedir(), '.gemini', 'antigravity');
  const effectiveScope = scope ?? (conversationId ? 'current' : 'grouped');
  const [records, samples, live, { runToConv, sessionToConv }] = await Promise.all([
    preparedRuns(home, workDir), sessionInventory(home), includeLiveQuota ? liveQuota(home) : null,
    readAntigravityLinks(appDataDir),
  ]);
  await attributeRuns(records, runToConv, sessionToConv);
  const runs = records.map(({ run }) => run);
  const sessions = samples.map(({ session }) => session);
  attributeSessions(sessions, sessionToConv);
  const titles = await readAntigravityTitles({ runs, sessions, conversationId, appDataDir, disableLiveConversationLookup });
  for (const item of [...runs, ...sessions]) {
    item.antigravityConversationTitle = titles.get(item.antigravityConversationId) ?? null;
  }
  const conversations = summarizeConversations(runs, sessions, titles, conversationId);

  const scoped = effectiveScope === 'current' && Boolean(conversationId);
  const belongs = (item) => item.antigravityConversationId === conversationId;
  const visibleRecords = scoped ? records.filter(({ run }) => belongs(run)) : records;
  const selected = (runId && visibleRecords.find(({ run }) => run.runId === runId))
    || visibleRecords.find(({ run }) => run.status === 'running') || visibleRecords[0];
  return fitSnapshot({
    now: new Date().toISOString(), codexHome: home,
    scope: effectiveScope, activeConversationId: conversationId ?? null, conversations,
    runs: visibleRecords.slice(0, 40).map(({ run }) => run),
    activeRun: selected ? await runWithFiles(selected, logTailLines) : null,
    sessions: scoped ? sessions.filter(belongs) : sessions, quota: live ?? quotaFromSamples(samples),
  });
}
