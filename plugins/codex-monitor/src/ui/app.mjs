import { App, applyDocumentTheme, applyHostStyleVariables } from "@modelcontextprotocol/ext-apps";
import { z } from "zod";

const app = new App({ name: "Codex Monitor", version: "0.1.0" }, {});
const $ = (id) => document.getElementById(id);
const all = (selector) => [...document.querySelectorAll(selector)];
const number = new Intl.NumberFormat("zh-CN");
const relative = new Intl.RelativeTimeFormat("zh-CN", { numeric: "auto" });
const dateTime = new Intl.DateTimeFormat("zh-CN", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
const time = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
const statusLabels = { running: "运行中", completed: "已完成", failed: "失败", stale: "进程已退出" };
const openFileResult = z.object({ isError: z.boolean().optional() }).passthrough().nullable();
const fingerprints = new WeakMap();
const narrowPane = matchMedia("(width < 720px)");
const icons = {
  chevron: "m6 4 4 4-4 4",
  external: "M8 3H4a1 1 0 0 0-1 1v8a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1V8m-4-5h4v4m0-4L7 9",
  folder: "M2 5a1 1 0 0 1 1-1h3l1 1h6a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1z",
  terminal: "M3 4.5 6.5 8 3 11.5m5-1h5",
  edit: "m3 10 7.5-7.5 3 3L6 13H3zm6-6 3 3",
  file: "M4 2.5h5l3 3v8H4zm5 0v3h3m-6 3h4m-4 2h4",
  search: "M10.2 10.2 13 13m-1.5-6a4.5 4.5 0 1 1-9 0 4.5 4.5 0 0 1 9 0",
  tool: "m8 2 5.2 3v6L8 14l-5.2-3V5zm-5.2 3L8 8l5.2-3M8 8v6",
  copy: "M6 5.5h6.5v8H6zm-2 5H3.5v-8H10V3",
  check: "m3.5 8 3 3 6-6",
};
const state = {
  ready: false,
  closed: false,
  auto: true,
  tab: "sessions",
  scope: "grouped",
  activeConversationId: null,
  manualScope: false,
  conversations: [],
  conversationDisclosures: new Map(),
  selection: "run",
  followRun: true,
  runView: "spec",
  stickToLog: true,
  contextVersion: 0,
  runVersion: 0,
  sessionVersion: 0,
  diffVersion: 0,
  timelineFilter: "all",
  workDir: "",
  railCollapsed: false,
  drawerOpen: false,
  diffWorkspace: "",
  diffPinned: false,
  resolvedSession: undefined,
  resolvedTargetKey: "",
  resolveReason: "",
  resolveNextRetryAt: 0,
  resolveVersion: 0,
  resolveInFlight: undefined,
};
let toolQueue = Promise.resolve();
let queuedTools = 0;
let pollTimer;
let refreshInFlight;
let refreshVersion;
let sessionLoad;
let diffLoad;
let tickTimer;
let drawerTrigger;

function element(tag, className, value) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (value != null) node.textContent = value;
  return node;
}

function icon(name) {
  const namespace = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(namespace, "svg");
  svg.setAttribute("class", "icon");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(namespace, "path");
  path.setAttribute("d", icons[name]);
  svg.append(path);
  return svg;
}

function renderSidebarVisibility() {
  const narrow = narrowPane.matches;
  const overlay = narrow && state.drawerOpen;
  const open = narrow ? overlay : !state.railCollapsed;
  const sidebar = $("sidebar");
  const shell = sidebar.parentElement;
  shell.classList.toggle("drawer-open", overlay);
  shell.classList.toggle("rail-collapsed", state.railCollapsed);
  sidebar.inert = !open;
  $("stage").inert = overlay;
  $("sidebar-backdrop").hidden = !overlay;
  $("sidebar-toggle").setAttribute("aria-expanded", String(open));
  const title = $("active-title-trigger");
  title.disabled = !narrow;
  title.setAttribute("aria-expanded", String(overlay));
  const quotaRefresh = $("quota-refresh");
  const quotaTarget = narrow ? $("quota-popover") : $("header-controls");
  if (quotaRefresh.parentElement !== quotaTarget) {
    quotaTarget.insertBefore(quotaRefresh, narrow ? null : $("refresh"));
  }
  if (overlay) {
    sidebar.setAttribute("role", "dialog");
    sidebar.setAttribute("aria-modal", "true");
  } else {
    sidebar.removeAttribute("role");
    sidebar.removeAttribute("aria-modal");
  }
}

function setSidebar(open, trigger) {
  if (narrowPane.matches) {
    if (open) drawerTrigger = trigger;
    state.drawerOpen = open;
  } else {
    state.railCollapsed = !open;
  }
  renderSidebarVisibility();
  (open ? $("sidebar-close") : drawerTrigger || $("sidebar-toggle")).focus({ preventScroll: true });
  if (!open) drawerTrigger = undefined;
}

function closeDrawerAfterSelection() {
  if (narrowPane.matches && state.drawerOpen) setSidebar(false);
}

function write(node, value) {
  if (node.textContent !== value) node.textContent = value;
}

function listButton(title, description, pressed, key, handler) {
  const button = element("button", "row-button");
  button.type = "button";
  button.setAttribute("aria-pressed", String(pressed));
  button.dataset.focusKey = key;
  button.title = description || title;
  button.addEventListener("click", handler);
  return button;
}

function redraw(container, fingerprint, fragments) {
  if (fingerprints.get(container) === fingerprint) return false;
  const focused = container.contains(document.activeElement) ? document.activeElement.dataset.focusKey : undefined;
  const { scrollLeft, scrollTop } = container;
  container.replaceChildren(...fragments());
  fingerprints.set(container, fingerprint);
  container.scrollLeft = scrollLeft;
  container.scrollTop = scrollTop;
  if (focused) {
    [...container.querySelectorAll("[data-focus-key]")].find((node) => node.dataset.focusKey === focused)?.focus({ preventScroll: true });
  }
  return true;
}

function toMillis(value) {
  if (typeof value !== "number") return typeof value === "string" ? Date.parse(value) : NaN;
  const millis = Math.abs(value) < 1e12 ? value * 1000 : value;
  return Math.abs(millis) <= 8.64e15 ? millis : NaN;
}

function relativeDate(value) {
  const delta = Math.round((toMillis(value) - Date.now()) / 1000);
  if (!Number.isFinite(delta)) return "";
  const absolute = Math.abs(delta);
  if (absolute < 60) return relative.format(delta, "second");
  if (absolute < 3600) return relative.format(Math.round(delta / 60), "minute");
  if (absolute < 86400) return relative.format(Math.round(delta / 3600), "hour");
  return relative.format(Math.round(delta / 86400), "day");
}

function elapsed(run) {
  const start = toMillis(run.startedAt);
  const end = run.status === "running" ? Date.now() : toMillis(run.finishedAt ?? run.completedAt ?? run.endedAt);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return "";
  const seconds = Math.max(0, Math.floor((end - start) / 1000));
  if (seconds < 60) return seconds + "s";
  if (seconds < 3600) return Math.floor(seconds / 60) + "m " + seconds % 60 + "s";
  return Math.floor(seconds / 3600) + "h " + Math.floor(seconds / 60) % 60 + "m";
}

function basename(path) {
  return path?.split(/[\\/]/).filter(Boolean).at(-1) || path || "";
}


function runKey(run) {
  return run?.runId || run?.metaFile || "";
}

function currentRun() {
  const snapshot = state.snapshot;
  const active = snapshot?.activeRun;
  const rows = snapshot?.runs || [];
  let run;
  if (state.selection === "session") {
    const id = state.chosenSession?.sessionId;
    if (!id) return undefined;
    run = [active, ...rows].find((item) => sameSessionId(item?.sessionId, id));
  } else if (state.selectedRun) {
    run = state.selectedRun === runKey(active) ? active
      : rows.find((item) => runKey(item) === state.selectedRun) || (state.scope === "current" ? active : state.chosenRun || active);
  } else {
    run = active;
  }
  if (run && runKey(run) === state.runFilesKey && state.runFiles) {
    return {
      ...run,
      ...state.runFiles,
      sessionId: state.runFiles.sessionId ?? run.sessionId,
      ...((run === active) ? active : {}),
    };
  }
  return run;
}

function sameSessionId(first, second) {
  return typeof first === "string" && typeof second === "string" && first.toLowerCase() === second.toLowerCase();
}

function resolveTargetKey(kind, id) {
  return id ? JSON.stringify([state.scope, state.activeConversationId || "", kind, String(id).toLowerCase()]) : "";
}

function clearResolvedSession() {
  state.resolveVersion++;
  state.resolvedSession = undefined;
  state.resolvedTargetKey = "";
  state.resolveReason = "";
  state.resolveNextRetryAt = 0;
  state.resolveInFlight = undefined;
}

function resolvedSessionForRun(run) {
  if (!state.resolvedSession || !run) return undefined;
  if (state.scope === "current" && state.resolvedSession.antigravityConversationId !== state.activeConversationId) return undefined;
  if (run.sessionId && sameSessionId(state.resolvedSession.sessionId, run.sessionId)) return state.resolvedSession;
  if (state.resolvedTargetKey && state.resolvedTargetKey === resolveTargetKey("run", runKey(run))) return state.resolvedSession;
  return undefined;
}

function sessionById(id) {
  if (!id) return undefined;
  const inSnapshot = state.snapshot?.sessions?.find((session) => sameSessionId(session.sessionId, id));
  if (inSnapshot) return inSnapshot;
  if (state.resolvedSession && sameSessionId(state.resolvedSession.sessionId, id)
    && (state.scope !== "current" || state.resolvedSession.antigravityConversationId === state.activeConversationId)) {
    return state.resolvedSession;
  }
  return undefined;
}


function sessionName(session) {
  return session.threadName || session.firstUserPrompt || session.sessionId || basename(session.sessionPath);
}

function setNotice(message, error = false, source = "") {
  const notice = $("notice");
  write(notice, message);
  notice.dataset.error = String(error);
  notice.hidden = !message;
  state.noticeSource = source;
}

function resultData(result) {
  if (result.isError) {
    const reason = result.content?.find((part) => part.type === "text")?.text;
    throw new Error(reason || "工具未能返回数据");
  }
  if (!result.structuredContent) throw new Error("工具未返回可用数据");
  return result.structuredContent;
}

function activeWork() {
  return Boolean(state.snapshot?.runs?.some((run) => run.status === "running")
    || state.snapshot?.sessions?.some((session) => session.isActive));
}

function stopPoll() {
  clearTimeout(pollTimer);
  pollTimer = undefined;
}

function schedulePoll() {
  stopPoll();
  if (!state.ready || state.closed || !state.auto || document.hidden || refreshInFlight || queuedTools) return;
  pollTimer = setTimeout(() => void refresh(), activeWork() ? 1500 : 4000);
}

function callTool(name, args) {
  stopPoll();
  queuedTools++;
  const pending = toolQueue.then(() => {
    if (state.closed) throw new Error("面板已关闭");
    return app.callServerTool({ name, arguments: args }, { timeout: 12000 });
  }).then(resultData);
  toolQueue = pending.catch(() => {});
  return pending.finally(() => {
    queuedTools--;
    schedulePoll();
  });
}

function renderHeader() {
  const run = currentRun();
  const session = state.session;
  const status = state.selection === "session" && session?.isActive ? "running"
    : Object.hasOwn(statusLabels, run?.status) ? run.status : "";
  const title = state.selection === "run" && run ? run.taskId || runKey(run) : session ? sessionName(session) : "Codex Monitor";
  const cwd = (state.selection === "run" ? run?.workDir || session?.cwd : session?.cwd || run?.workDir) || state.workDir;
  const workspace = $("active-workspace");
  workspace.hidden = !cwd;
  workspace.title = cwd || "";
  write(workspace, basename(cwd));
  const selection = $("active-title");
  selection.parentElement.title = title;
  write(selection, title);
  $("run-status").className = ["status", status].filter(Boolean).join(" ");
  updateStatus(run, status);

  $("auto-refresh").setAttribute("aria-pressed", String(state.auto));
  write($("auto-refresh"), state.auto ? state.snapshot && !activeWork() ? "自动 4s" : "自动 1.5s" : "已暂停");
  $("quota-refresh").disabled = !state.ready || Boolean(refreshInFlight);
  $("refresh").disabled = !state.ready || Boolean(refreshInFlight);
  $("diff-load").disabled = !state.ready;
  renderQuota();
}

function updateStatus(run, status) {
  const duration = status === "running" && run?.status === "running" ? elapsed(run) : "";
  const label = statusLabels[status] || (state.snapshot ? "空闲" : state.ready ? "读取中" : state.connectionError ? "未连接" : "连接中");
  const text = [label, duration].filter(Boolean).join(" · ");
  write($("run-status-text"), text);
  $("run-status").title = text;
}

function usageLabel(bucket) {
  return Number.isFinite(bucket?.usedPercent) ? number.format(Math.round(bucket.usedPercent * 10) / 10) + "%" : "—";
}

function windowLabel(bucket, fallback) {
  const minutes = bucket?.windowMinutes;
  if (!Number.isFinite(minutes) || minutes <= 0) return fallback;
  if (minutes % 1440 === 0) return minutes / 1440 + "d";
  if (minutes % 60 === 0) return minutes / 60 + "h";
  return minutes + "m";
}

function renderQuota() {
  const quota = state.quota;
  const pills = [
    { id: "quota-primary", bucket: quota?.primary, label: "5h" },
    { id: "quota-secondary", bucket: quota?.secondary, label: "7d" },
  ];
  const hasWindow = pills.some(({ bucket }) => bucket);
  for (const { id, bucket, label } of pills) {
    const target = $(id);
    target.closest(".quota-pill").hidden = !bucket && (hasWindow || id === "quota-secondary");
    target.previousSibling.nodeValue = windowLabel(bucket, label) + " ";
    target.dataset.level = bucket?.usedPercent >= 95 ? "danger" : bucket?.usedPercent >= 75 ? "warning" : "";
    write(target, usageLabel(bucket));
  }
  redraw($("quota-details"), JSON.stringify(quota), () => {
    if (!quota) return [element("p", "quiet", "暂无额度记录。可以尝试刷新实时额度。")];
    const rows = [];
    for (const { bucket, label } of pills) {
      if (!bucket) continue;
      const resets = toMillis(bucket.resetsAt);
      rows.push(element("p", "", [
        windowLabel(bucket, label) + " 已用 " + usageLabel(bucket),
        Number.isFinite(resets) ? "重置 " + dateTime.format(resets) : "",
      ].filter(Boolean).join(" · ")));
    }
    const credits = quota.credits;
    const updated = toMillis(quota.updatedAt);
    if (credits?.unlimited) rows.push(element("p", "", "点数不限"));
    else if (credits?.balance != null) rows.push(element("p", "", "点数余额 " + credits.balance));
    else if (credits?.hasCredits === false) rows.push(element("p", "", "无点数余额"));
    rows.push(element("p", "quiet", [
      quota.planType,
      quota.source === "app-server" ? "实时查询" : "会话记录",
      Number.isFinite(updated) ? dateTime.format(updated) : "",
    ].filter(Boolean).join(" · ")));
    return rows;
  });
}


function matchesSearch(search, fields) {
  return !search || fields.filter(Boolean).join(" ").toLowerCase().includes(search);
}

function runMatchesSearch(run, search) {
  return matchesSearch(search, [run.taskId, run.runId, run.workDir, run.model, run.effort, statusLabels[run.status]]);
}

function sessionMatchesSearch(session, search) {
  return matchesSearch(search, [sessionName(session), session.firstUserPrompt, session.agentNickname, session.cwd, session.model, session.effort]);
}

function runRowKey(run) {
  return [runKey(run), run.metaFile, run.taskId, run.status, run.workDir, run.model, run.effort];
}

function sessionRowKey(session) {
  return [session.sessionPath, session.sessionId, sessionName(session), session.isActive, session.agentNickname, session.cwd];
}

function runRow(run, selectedRun) {
  const key = runKey(run);
  const title = run.taskId || key || "运行记录";
  const status = statusLabels[run.status] || "状态未知";
  const button = listButton(title, [title, status, run.workDir].filter(Boolean).join(" · "), key === selectedRun, key, () => selectRun(run));
  button.setAttribute("aria-label", title + " · " + status);
  const heading = element("span", "item-title");
  const recent = element("span", "rail-time quiet");
  recent.dataset.runMeta = key;
  heading.append(statusDot(run.status), element("span", "ellipsis", title), recent);
  const meta = element("span", "rail-meta quiet");
  meta.append(element("span", "ellipsis", basename(run.workDir)));
  const model = [run.model, run.effort].filter(Boolean).join(" · ");
  if (model) meta.append(element("span", "rail-chip ellipsis", model));
  button.append(heading, meta);
  const row = element("li");
  row.append(button);
  return row;
}

function sessionRow(session, selectedSession) {
  const title = sessionName(session);
  const button = listButton(title, [title, session.isActive ? "进行中" : "", session.cwd].filter(Boolean).join(" · "), session.sessionPath === selectedSession, session.sessionPath, () => selectSession(session));
  const heading = element("span", "item-title");
  if (session.isActive) heading.append(statusDot("running"));
  const recent = element("span", "rail-time quiet");
  recent.dataset.sessionMeta = session.sessionPath;
  heading.append(element("span", "ellipsis", title), recent);
  const meta = element("span", "rail-meta quiet");
  meta.append(element("span", "ellipsis", basename(session.cwd || "")));
  if (session.agentNickname) {
    const chip = element("span", "rail-chip ellipsis", "Subagent · " + session.agentNickname);
    chip.title = chip.textContent;
    meta.append(chip);
  }
  button.append(heading, meta);
  const row = element("li");
  row.append(button);
  return row;
}

function currentConversationTitle() {
  const id = state.activeConversationId;
  return state.conversations.find((conversation) => conversation.conversationId === id)?.title || id?.slice(0, 8) || "";
}

function rememberConversationDisclosures(container) {
  const open = openDisclosures(container);
  for (const details of container.children) {
    const key = details.firstElementChild.dataset.focusKey;
    const isOpen = open.has(key);
    if (String(isOpen) !== details.dataset.renderedOpen) state.conversationDisclosures.set(key, isOpen);
  }
}

function conversationSection(label, rows) {
  const section = element("section");
  const list = element("ul", "rail-list");
  list.setAttribute("aria-label", label);
  list.append(...rows);
  section.append(element("h2", "", label), list);
  return section;
}

function conversationGroup(group, open, selectedRun, selectedSession) {
  const { conversationId, title, runs, sessions } = group;
  const key = conversationId ? "conversation:" + conversationId : "standalone";
  const isOpen = state.conversationDisclosures.get(key) ?? open;
  const [details, summary] = disclosure("conversation-group", key, new Set(isOpen ? [key] : []));
  details.dataset.renderedOpen = String(isOpen);
  const heading = element("span", "conversation-title ellipsis", title);
  heading.title = title;
  const count = (group.runCount ?? runs.length) + (group.sessionCount ?? sessions.length);
  const countLabel = element("span", "conversation-count quiet", number.format(count));
  countLabel.setAttribute("aria-label", number.format(count) + " 条记录");
  summary.append(icon("chevron"), heading);
  if (group.hasActive) {
    const dot = statusDot("running");
    dot.title = "有活动记录";
    summary.append(dot);
  }
  summary.append(countLabel);
  if (conversationId) {
    const only = element("button", "conversation-only", "仅看");
    only.type = "button";
    only.dataset.focusKey = key + ":only";
    only.setAttribute("aria-label", "仅看 " + title);
    only.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      chooseScope("current", conversationId);
    });
    summary.append(only);
  }
  const body = element("div", "conversation-items");
  if (runs.length) body.append(conversationSection("派工任务", runs.map((run) => runRow(run, selectedRun))));
  if (sessions.length) body.append(conversationSection("本地会话", sessions.map((session) => sessionRow(session, selectedSession))));
  if (!runs.length && !sessions.length) body.append(element("p", "quiet", count ? "没有可显示的匹配记录。" : "暂无派工或会话。"));
  details.append(body);
  return details;
}

function renderConversationGroups(runs, sessions, search, selectedRun, selectedSession) {
  const container = $("conversation-groups");
  const grouped = state.scope === "grouped";
  const empty = $("conversation-groups-empty");
  if (!grouped || !state.snapshot) {
    redraw(container, null, () => {
      rememberConversationDisclosures(container);
      return [];
    });
    empty.hidden = !grouped;
    write(empty, "等待读取…");
    return;
  }

  const groups = new Map(state.conversations.map((conversation) => [
    conversation.conversationId, { ...conversation, runs: [], sessions: [] },
  ]));
  const standalone = { title: "独立本地会话", runs: [], sessions: [] };
  for (const [items, kind] of [[runs, "runs"], [sessions, "sessions"]]) {
    for (const item of items) {
      const id = item.antigravityConversationId;
      if (id && !groups.has(id)) groups.set(id, {
        conversationId: id, title: item.antigravityConversationTitle || id.slice(0, 8), runs: [], sessions: [],
      });
      const group = id ? groups.get(id) : standalone;
      group[kind].push(item);
      group.hasActive ||= item.status === "running" || item.isActive;
    }
  }
  const ordered = [...groups.values()].sort((a, b) => (toMillis(b.latestAt) || 0) - (toMillis(a.latestAt) || 0));
  if (standalone.runs.length || standalone.sessions.length) ordered.push(standalone);
  const visible = ordered.flatMap((group) => {
    if (matchesSearch(search, [group.title, group.conversationId])) return [group];
    const matchingRuns = group.runs.filter((run) => runMatchesSearch(run, search));
    const matchingSessions = group.sessions.filter((session) => sessionMatchesSearch(session, search));
    return matchingRuns.length || matchingSessions.length
      ? [{ ...group, runs: matchingRuns, sessions: matchingSessions }] : [];
  });
  const defaultOpen = visible.find(({ conversationId }) => conversationId === state.activeConversationId)?.conversationId
    ?? visible[0]?.conversationId;
  const fingerprint = JSON.stringify([selectedRun, selectedSession, defaultOpen, visible.map((group) => [
    group.conversationId, group.title, group.runCount, group.sessionCount, group.hasActive,
    group.runs.map(runRowKey), group.sessions.map(sessionRowKey),
  ])]);
  redraw(container, fingerprint, () => {
    rememberConversationDisclosures(container);
    return visible.map((group) => conversationGroup(group,
      Boolean(defaultOpen && group.conversationId === defaultOpen), selectedRun, selectedSession));
  });
  empty.hidden = Boolean(visible.length);
  write(empty, search ? "没有匹配项。" : "暂无派工或会话。");
}

function renderSidebar() {
  const search = $("session-search").value.trim().toLowerCase();
  const snapshot = state.snapshot;
  const active = snapshot?.activeRun;
  const rows = snapshot?.runs || [];
  const runs = active && !rows.some((item) => runKey(item) === runKey(active)) ? [active, ...rows] : rows;
  const sessions = snapshot?.sessions || [];
  const current = state.scope === "current";
  const grouped = state.scope === "grouped";
  for (const button of $("scope-switch").children) {
    button.hidden = button.dataset.scope === "current" && !state.activeConversationId;
    button.setAttribute("aria-pressed", String(button.dataset.scope === state.scope));
  }
  const badge = $("conversation-badge");
  const title = current ? currentConversationTitle() : "";
  write(badge, title);
  badge.title = title;
  badge.hidden = !title;
  const currentEmpty = current && Boolean(snapshot) && !runs.length && !sessions.length;
  $("current-conversation-empty").hidden = !currentEmpty;
  $("flat-lists").hidden = grouped || currentEmpty;
  const selectedRun = state.selection === "run" ? runKey(currentRun()) : "";
  const selectedSession = state.selection === "session" ? state.session?.sessionPath : "";

  const matchingRuns = grouped ? [] : runs.filter((run) => runMatchesSearch(run, search));
  const matchingSessions = grouped ? [] : sessions.filter((session) => sessionMatchesSearch(session, search));
  redraw($("run-list"), JSON.stringify([selectedRun, matchingRuns.map(runRowKey)]),
    () => matchingRuns.map((run) => runRow(run, selectedRun)));
  redraw($("session-list"), JSON.stringify([selectedSession, matchingSessions.map(sessionRowKey)]),
    () => matchingSessions.map((session) => sessionRow(session, selectedSession)));
  showListEmpty("run-list-empty", matchingRuns, "暂无派工记录。", snapshot, search);
  showListEmpty("session-empty", matchingSessions, "暂无本地会话。", snapshot, search);
  renderConversationGroups(runs, sessions, search, selectedRun, selectedSession);
  updateTimes();
}

function changeScope(scope, conversationId) {
  const next = scope === "grouped" || scope === "all" || scope === "current" && conversationId
    ? scope : conversationId ? "current" : "grouped";
  if (next === state.scope && conversationId === state.activeConversationId) return false;
  const inventoryChanged = state.scope === "current" || next === "current";
  state.scope = next;
  state.activeConversationId = conversationId;
  state.contextVersion++;
  clearResolvedSession();
  if (inventoryChanged) state.snapshot = undefined;
  if (next === "current") {
    state.selection = "run";
    state.followRun = !state.manualTab;
    state.chosenRun = undefined;
    state.selectedRun = undefined;
    state.requestedRunId = undefined;
    state.chosenSession = undefined;
    state.pendingSession = undefined;
    state.runVersion++;
    state.runFiles = undefined;
    state.runFilesKey = "";
    state.runLoading = undefined;
    if (state.noticeSource === "run" || state.noticeSource === "session") setNotice("");
  }
  return true;
}

function chooseScope(scope, conversationId = state.activeConversationId) {
  if (!changeScope(scope, conversationId)) return;
  state.manualScope = true;
  render();
  $("scope-switch").querySelector('[aria-pressed="true"]').focus({ preventScroll: true });
  void refresh({ manual: true });
}

function showListEmpty(id, items, empty, snapshot, search) {
  $(id).hidden = Boolean(items.length);
  write($(id), !snapshot ? "等待读取…" : search ? "没有匹配项。" : empty);
}

function statusDot(status) {
  const dot = element("span", "dot " + (Object.hasOwn(statusLabels, status) ? status : ""));
  dot.setAttribute("aria-hidden", "true");
  return dot;
}


function logText(value) {
  const text = Array.isArray(value) ? value.join("\n") : value;
  return (text || "")
    .replace(/\u001b\][\s\S]*?(?:\u0007|\u001b\\)/g, "")
    .replace(/(?:\u001b\[|\u009b)[\u0030-\u003f]*[\u0020-\u002f]*[\u0040-\u007e]/g, "")
    .replace(/\u001b[\u0040-\u005f]/g, "")
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");
}

function selectedLog(run) {
  return logText(run.logTail);
}

function renderRunText() {
  const run = currentRun();
  const loading = Boolean(state.runLoading && state.runLoading.key === runKey(run));
  $("run-panel").hidden = !run;
  $("run-empty").hidden = Boolean(run);
  write($("run-empty"), state.selection === "session" ? "此会话没有关联的派工日志。" : "选择派工查看日志。");
  if (run && state.tab === "runs") {
    const term = $("log-search").value.trim().toLowerCase();
    const text = selectedLog(run);
    const lines = text ? text.replace(/\n$/, "").split("\n") : [];
    const matches = term ? lines.filter((line) => line.toLowerCase().includes(term)) : lines;
    const total = run.logLineCount ?? lines.length;
    const count = term || lines.length < total ? number.format(matches.length) + " / " : "";
    write($("log-lines"), count + number.format(total) + " 行" + (run.logTruncated ? " · 已截断" : ""));
    const pane = $("run-text");
    const top = pane.scrollTop;
    write(pane, matches.length ? matches.join("\n") : loading ? "正在读取日志…" : term ? "未找到匹配的日志行。" : "暂无日志。");
    pane.scrollTop = state.stickToLog ? pane.scrollHeight : state.logRestore ? state.logScroll || 0 : top;
    state.logRestore = false;
    updateJumpButton();
  }
  const view = state.runView;
  selectTabs(all("[data-view]"), view, "view");
  const spec = $("spec-content");
  spec.setAttribute("aria-labelledby", "run-tab-" + view);
  if (state.tab !== "spec") return;
  const value = run?.[view];
  const empty = loading ? "正在读取…" : !run ? "没有可查看的派工资料。"
    : view === "spec" ? "暂无任务契约。" : "暂无 Codex 摘要。";
  redraw(spec, JSON.stringify([runKey(run), view, value, empty]), () => {
    if (!value) return [element("p", "empty", empty)];
    const body = document.createDocumentFragment();
    appendMarkdown(body, value);
    return [body];
  });
}

function updateJumpButton() {
  const pane = $("run-text");
  $("log-follow").setAttribute("aria-pressed", String(state.stickToLog));
  $("log-jump").hidden = state.stickToLog || pane.scrollHeight - pane.clientHeight <= 12;
}

function updateTimes() {
  if (document.hidden) return;
  const active = state.snapshot?.activeRun;
  const runs = new Map([...(state.snapshot?.runs || []), ...(active ? [active] : [])].map((run) => [runKey(run), run]));
  for (const node of all("[data-run-meta]")) {
    const run = runs.get(node.dataset.runMeta);
    if (run) write(node, relativeDate(run.finishedAt ?? run.completedAt ?? run.endedAt ?? run.startedAt));
  }
  const sessions = new Map((state.snapshot?.sessions || []).map((session) => [session.sessionPath, session]));
  for (const node of all("[data-session-meta]")) {
    const session = sessions.get(node.dataset.sessionMeta);
    if (session) write(node, relativeDate(session.mtime));
  }
  const status = $("run-status").classList[1];
  updateStatus(currentRun(), status);
}


function appendInline(container, raw, depth = 0) {
  const tokens = /`([^`\n]+)`|\*\*([^*\n]+)\*\*|__([^_\n]+)__|\[([^\]\n]+)\]\(([^)\s]+)\)/g;
  let offset = 0;
  for (const match of raw.matchAll(tokens)) {
    container.append(raw.slice(offset, match.index));
    const [, code, starBold, underscoreBold, label, target] = match;
    if (code != null) {
      container.append(element("code", "", code));
    } else if (starBold || underscoreBold) {
      const bold = element("strong");
      if (depth < 2) appendInline(bold, starBold || underscoreBold, depth + 1);
      else bold.textContent = starBold || underscoreBold;
      container.append(bold);
    } else {
      let url;
      try {
        if (/^https?:\/\//i.test(target)) url = new URL(target);
      } catch {
        // Keep malformed links as text.
      }
      if (!url || !app.getHostCapabilities()?.openLinks) {
        container.append(url ? label : match[0]);
      } else {
        const link = element("a", "", label);
        link.href = url.href;
        link.addEventListener("auxclick", (event) => event.preventDefault());
        link.addEventListener("click", async (event) => {
          event.preventDefault();
          try {
            const result = await app.openLink({ url: url.href });
            if (result.isError) setNotice("宿主未能打开此链接。", true, "link");
          } catch (error) {
            setNotice("打开链接失败 · " + error.message, true, "link");
          }
        });
        container.append(link);
      }
    }
    offset = match.index + match[0].length;
  }
  container.append(raw.slice(offset));
}

async function copyCode(code, button) {
  let copied = false;
  try {
    if (navigator.clipboard) {
      await navigator.clipboard.writeText(code);
      copied = true;
    }
  } catch {
    // Embedded hosts may decline Clipboard API access.
  }
  if (!copied) {
    const field = element("textarea");
    field.value = code;
    field.readOnly = true;
    field.style.position = "fixed";
    field.style.insetInlineStart = "-10000px";
    document.body.append(field);
    field.select();
    try {
      copied = document.execCommand("copy");
    } catch {
      copied = false;
    } finally {
      field.remove();
      button.focus({ preventScroll: true });
    }
  }
  const label = copied ? "已复制" : "复制失败";
  button.replaceChildren(icon(copied ? "check" : "copy"), label);
  button.setAttribute("aria-label", label);
  setTimeout(() => {
    button.replaceChildren(icon("copy"), "Copy");
    button.setAttribute("aria-label", "复制代码");
  }, 1600);
}

function codeBlock(language, code) {
  const block = element("div", "markdown-code");
  const toolbar = element("div", "code-toolbar");
  const copy = element("button", "copy-code");
  copy.append(icon("copy"), "Copy");
  copy.type = "button";
  copy.setAttribute("aria-label", "复制代码");
  copy.addEventListener("click", () => void copyCode(code, copy));
  toolbar.append(element("span", "quiet ellipsis", language || "代码"), copy);
  const pre = element("pre", "code-pane");
  pre.tabIndex = 0;
  pre.append(element("code", "", code));
  block.append(toolbar, pre);
  return block;
}

const markdownFence = /^ {0,3}(`{3,}|~{3,})\s*([^\s`~]*)\s*$/;
const markdownHeading = /^ {0,3}(#{1,6})[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/;
const markdownQuote = /^ {0,3}>\s?/;
const markdownList = /^ {0,3}(?:([-+*])|(\d{1,9})[.)])\s+(.+)$/;
const markdownRule = /^ {0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/;

function tableCells(line) {
  if (!line?.includes("|") || /^ {4}|^\t/.test(line)) return;
  line = line.trim();
  const cells = [];
  let cell = "";
  let escaped = false;
  for (const char of line) {
    if (char === "|" && !escaped) {
      cells.push(cell.trim());
      cell = "";
    } else if (char === "|" && escaped) {
      cell = cell.slice(0, -1) + char;
    } else {
      cell += char;
    }
    escaped = char === "\\" && !escaped;
  }
  if (!cells.length) return;
  if (line.startsWith("|")) cells.shift();
  if (cell || !line.endsWith("|")) cells.push(cell.trim());
  return cells;
}

function tableHeader(line, separator) {
  const columns = tableCells(line);
  const delimiters = tableCells(separator);
  if (!columns?.length || delimiters?.length !== columns.length
      || !delimiters.every((cell) => /^:?-{3,}:?$/.test(cell))) return;
  const alignments = delimiters.map((cell) => cell.endsWith(":")
    ? cell.startsWith(":") ? "center" : "right" : "");
  return { columns, alignments };
}

function appendTableRow(section, tag, cells, alignments) {
  const row = element("tr");
  for (const [index, alignment] of alignments.entries()) {
    const cell = element(tag);
    if (tag === "th") cell.scope = "col";
    if (alignment) cell.dataset.align = alignment;
    appendInline(cell, cells[index] || "");
    row.append(cell);
  }
  section.append(row);
}

function isMarkdownBlock(line) {
  return markdownRule.test(line) || markdownFence.test(line) || markdownHeading.test(line)
    || markdownQuote.test(line) || markdownList.test(line);
}

function appendMarkdown(container, source, depth = 0) {
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  for (let index = 0; index < lines.length;) {
    const line = lines[index++];
    if (!line.trim()) continue;
    const fence = line.match(markdownFence);
    const heading = line.match(markdownHeading);
    const firstList = line.match(markdownList);
    const table = !isMarkdownBlock(line) && tableHeader(line, lines[index]);
    if (fence) {
      const [, marker, language] = fence;
      const end = new RegExp("^ {0,3}" + marker[0] + "{" + marker.length + ",}\\s*$");
      const code = [];
      while (index < lines.length && !end.test(lines[index])) code.push(lines[index++]);
      if (index < lines.length) index++;
      container.append(codeBlock(language, code.join("\n")));
    } else if (heading) {
      const node = element("h" + heading[1].length);
      appendInline(node, heading[2]);
      container.append(node);
    } else if (depth < 5 && markdownQuote.test(line)) {
      const quote = element("blockquote");
      const body = [line.replace(markdownQuote, "")];
      while (index < lines.length && markdownQuote.test(lines[index])) body.push(lines[index++].replace(markdownQuote, ""));
      appendMarkdown(quote, body.join("\n"), depth + 1);
      container.append(quote);
    } else if (markdownRule.test(line)) {
      container.append(element("hr"));
    } else if (firstList) {
      const ordered = firstList[2] != null;
      const list = element(ordered ? "ol" : "ul");
      if (ordered && Number(firstList[2]) !== 1) list.start = Number(firstList[2]);
      let match = firstList;
      while (match) {
        const item = element("li");
        appendInline(item, match[3]);
        list.append(item);
        match = lines[index]?.match(markdownList);
        if (!match || (match[2] != null) !== ordered || markdownRule.test(lines[index])) break;
        index++;
      }
      container.append(list);
    } else if (table) {
      const wrap = element("div", "md-table-wrap");
      wrap.tabIndex = 0;
      const tableNode = element("table");
      const head = element("thead");
      const body = element("tbody");
      appendTableRow(head, "th", table.columns, table.alignments);
      index++;
      while (index < lines.length && !isMarkdownBlock(lines[index])) {
        const cells = tableCells(lines[index]);
        if (!cells) break;
        appendTableRow(body, "td", cells, table.alignments);
        index++;
      }
      tableNode.append(head, body);
      wrap.append(tableNode);
      container.append(wrap);
    } else {
      const body = [line];
      while (index < lines.length && lines[index].trim()
        && !isMarkdownBlock(lines[index]) && !tableHeader(lines[index], lines[index + 1])) body.push(lines[index++]);
      const paragraph = element("p");
      appendInline(paragraph, body.join("\n"));
      container.append(paragraph);
    }
  }
}

function disclosure(className, key, open) {
  const details = element("details", className);
  const summary = element("summary", "detail-summary");
  summary.dataset.focusKey = key;
  details.open = open.has(key);
  details.append(summary);
  return [details, summary];
}

function openDisclosures(container) {
  return new Set([...container.querySelectorAll("details[open] > summary")].map((node) => node.dataset.focusKey));
}

function textData(value) {
  if (typeof value === "string") return value;
  return value == null ? "" : JSON.stringify(value, null, 2);
}

function parseObject(value) {
  if (typeof value === "string" && value.trimStart().startsWith("{")) {
    try {
      value = JSON.parse(value);
    } catch {
      return undefined;
    }
  }
  return value && typeof value === "object" && !Array.isArray(value) ? value : undefined;
}

function actionFor(item) {
  const name = item.name || "";
  const kind = name.split(/\.|__/).at(-1);
  const args = parseObject(item.args);
  const raw = textData(item.args);
  if (["exec_command", "shell_command", "shell"].includes(kind)) {
    const command = args?.cmd ?? args?.command;
    const text = typeof command === "string" ? command : raw;
    return { label: "Ran", glyph: "terminal", preview: text, body: text, shell: true };
  }
  const path = args?.file_path ?? args?.filePath ?? args?.path;
  if (["apply_patch", "write_file", "edit_file"].includes(kind)) {
    const patchPath = raw.match(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/m)?.[1];
    return { label: "Edited", glyph: "edit", preview: path || patchPath || name, body: raw };
  }
  if (["read_file", "read", "list_directory"].includes(kind)) {
    return { label: "Read", glyph: "file", preview: path || raw || name, body: raw };
  }
  if (["search", "grep", "rg", "glob", "grep_files", "search_files", "web_search"].includes(kind)) {
    return { label: "Searched", glyph: "search", preview: args?.query || args?.pattern || raw || name, body: raw };
  }
  return { label: name || "工具输出", glyph: "tool", preview: raw, body: raw };
}

function toolOutput(item) {
  const object = parseObject(item.text);
  const rawExit = object?.exit_code ?? object?.exitCode;
  let exit = Number.isInteger(rawExit) ? rawExit : undefined;
  const output = logText(textData(object?.output ?? object?.stdout ?? item.text));
  const stderr = textData(object?.stderr);
  const lines = output.split("\n");
  let index = 0;
  const hasHeader = /^(?:Chunk ID:|Wall time:|Process exited with code|Exit code:)/i.test(lines[0]);
  if (hasHeader) {
    while (index < lines.length) {
      const line = lines[index];
      const code = line.match(/^(?:Process exited with code\s+|Exit code:\s*)(-?\d+)\b/i);
      if (code) exit = Number(code[1]);
      else if (/^(?:Final output|Output):/i.test(line)) {
        lines[index] = line.replace(/^(?:Final output|Output):[ \t]?/i, "");
        if (!lines[index]) index++;
        break;
      } else if (!/^(?:Chunk ID:|Wall time:|Original token count:)/i.test(line)) break;
      index++;
    }
  }
  return { exit, text: [lines.slice(index).join("\n"), stderr].filter(Boolean).join("\n") };
}

function terminalBlock(body) {
  const pre = element("pre", "code-pane", body);
  pre.tabIndex = 0;
  return pre;
}

function makeTool(item, outputs, open, key) {
  const entry = element("li", "tool-entry");
  const { label, glyph, preview, body, shell } = actionFor(item);
  const result = outputs.map(toolOutput);
  const exit = result.map((output) => output.exit).filter(Number.isInteger).at(-1);
  const [details, summary] = disclosure("tool-card", key, open);
  const concise = String(preview || "").replace(/[\r\n]+/g, " ").trim();
  summary.append(icon(glyph), element("span", "tool-label ellipsis", label));
  if (concise) {
    const text = element("code", "tool-preview ellipsis", concise.length > 90 ? concise.slice(0, 90) + "…" : concise);
    text.title = concise;
    summary.append(text);
  }
  if (exit != null) summary.append(element("span", "exit-badge " + (exit === 0 ? "ok" : "failed"), "exit " + exit));
  else if (!outputs.length) summary.append(element("span", "exit-badge", "暂无输出"));
  summary.append(icon("chevron"));
  const content = element("div", "tool-body");
  if (body && (!shell || /[\r\n]/.test(body) || body.length > 90)) {
    const command = terminalBlock(body);
    command.classList.add("tool-command");
    content.append(command);
  }
  const output = terminalBlock(result.map((part) => part.text || "无输出内容").join("\n\n") || "暂无输出。");
  output.classList.add("tool-output");
  content.append(output);
  details.append(content);
  entry.append(details);
  return entry;
}

function appendContextMessage(entry, text, open, key, collapsed) {
  const tags = /^[ \t]*(?:# AGENTS\.md instructions[ \t]*(?:\r?\n[ \t\r\n]*<INSTRUCTIONS>|$)|<(AGENTS\.md|environment_context|permissions instructions|collaboration_mode|INSTRUCTIONS)>)/gim;
  let offset = 0;
  let index = 0;
  const appendBubble = (source) => {
    if (!source.trim()) return;
    const bubble = element("div", "markdown user-bubble");
    appendMarkdown(bubble, source.trim());
    entry.append(bubble);
  };
  const appendPill = (name, source) => {
    const [details, summary] = disclosure("context-pill", key + "-context-" + index++, open);
    summary.append(icon("file"), element("span", "", "Context · " + name), icon("chevron"));
    details.append(terminalBlock(source));
    entry.append(details);
  };
  for (const match of text.matchAll(tags)) {
    if (match.index < offset) continue;
    const name = match[1] || "AGENTS.md";
    const tag = match[1] || (/<INSTRUCTIONS>$/i.test(match[0]) ? "INSTRUCTIONS" : "");
    let until = text.length;
    if (tag) {
      const closing = new RegExp("</" + tag.replace(".", "\\.") + ">", "gi");
      closing.lastIndex = match.index + match[0].length;
      if (closing.test(text)) until = closing.lastIndex;
    }
    appendBubble(text.slice(offset, match.index));
    appendPill(name, text.slice(match.index, until));
    offset = until;
  }
  if (!offset && collapsed) appendPill("instructions", text);
  else appendBubble(text.slice(offset));
}

function timelineMessages(item, open, key) {
  const entry = element("li", item.type);
  if (item.role) entry.dataset.role = item.role;
  if (item.role === "user") {
    appendContextMessage(entry, item.text || "", open, key, item.collapsed);
    return entry;
  }

  const body = element("div", "markdown");
  appendMarkdown(body, item.text || "");
  const isSubagentMessage = item.type === "agent_message";
  if (item.type === "reasoning" || isSubagentMessage) {
    let label = "推理过程";
    if (isSubagentMessage) {
      const parties = [item.author, item.recipient]
        .map((party) => party?.replace(/^(?:\/root\/|\/)/, ""))
        .filter(Boolean).join(" → ");
      const title = item.messageType === "FINAL_ANSWER" ? "子代理汇报" : "子代理消息";
      label = [title, parties].filter(Boolean).join(" · ");
    }
    const [details, summary] = disclosure(isSubagentMessage ? "subagent-block" : "reasoning-block", key, open);
    summary.append(icon("chevron"), element("span", "", label));
    details.append(body);
    entry.append(details);
  } else {
    entry.append(body);
  }
  return entry;
}

function turnMarker(item, usage) {
  const duration = toMillis(item.timestamp);
  const label = item.type === "task_started" ? "回合开始" : item.type === "task_complete" ? "已完成" : "累计用量";
  const marker = element("li", "turn-divider");
  marker.dataset.kind = item.type;
  const summary = element("span", "", [label, tokenCount(usage)].filter(Boolean).join(" · "));
  summary.title = [item.text, tokenBreakdown(usage)].filter(Boolean).join(" · ");
  marker.append(summary);
  if (Number.isFinite(duration)) {
    const stamp = element("time", "", time.format(duration));
    stamp.dateTime = new Date(duration).toISOString();
    stamp.title = dateTime.format(duration);
    marker.append(stamp);
  }
  return marker;
}

function timelineRows(timeline, filter, open) {
  const calls = new Set();
  const outputs = new Map();
  for (const item of timeline) {
    if (!item.callId) continue;
    if (item.type === "tool_call") calls.add(item.callId);
    if (item.type === "tool_output") {
      if (!outputs.has(item.callId)) outputs.set(item.callId, []);
      outputs.get(item.callId).push(item);
    }
  }
  const rows = [];
  let lastUsage;
  for (const [index, item] of timeline.entries()) {
    const key = item.type + "-" + (item.lineNumber ?? item.callId ?? index);
    switch (item.type) {
      case "tool_call":
      case "tool_output":
        if (filter !== "all" && filter !== "tools") break;
        if (item.type === "tool_call") rows.push(makeTool(item, outputs.get(item.callId) || [], open, key));
        else if (!calls.has(item.callId)) rows.push(makeTool({ name: item.name }, [item], open, key));
        break;
      case "token_count":
        if (item.tokenUsage) lastUsage = item;
        break;
      case "task_started":
      case "task_complete":
        if (filter === "all") {
          if (item.type === "task_started" && lastUsage) rows.push(turnMarker(lastUsage, lastUsage.tokenUsage));
          rows.push(turnMarker(item, item.type === "task_complete" ? lastUsage?.tokenUsage : undefined));
        }
        lastUsage = undefined;
        break;
      case "reasoning":
        if (filter === "all" || filter === "reasoning") rows.push(timelineMessages(item, open, key));
        break;
      case "message":
      case "agent_message":
        if (filter === "all" || filter === "messages") rows.push(timelineMessages(item, open, key));
        break;
    }
  }
  if (filter === "all" && lastUsage) rows.push(turnMarker(lastUsage, lastUsage.tokenUsage));
  return rows.filter((row, index) => row.dataset.kind !== "task_started"
    || !rows[index + 1]?.matches('.message[data-role="user"]:has(.user-bubble)'));
}


function tokenCount(usage) {
  if (Number.isFinite(usage?.totalTokens)) return number.format(usage.totalTokens) + " tokens";
  return "";
}

function tokenBreakdown(usage) {
  if (!usage) return "";
  const fields = [
    ["合计", usage.totalTokens], ["输入", usage.inputTokens], ["缓存输入", usage.cachedInputTokens],
    ["输出", usage.outputTokens], ["推理输出", usage.reasoningOutputTokens],
  ];
  return fields.filter(([, value]) => Number.isFinite(value))
    .map(([label, value]) => label + " " + number.format(value)).join(" · ");
}

function renderTimeline() {
  const detail = state.timeline;
  $("timeline-empty").hidden = Boolean(detail);
  $("session-detail").hidden = !detail;
  const run = currentRun();
  const resolveKey = run ? resolveTargetKey("run", runKey(run)) : "";
  const resolving = Boolean(resolveKey && (state.resolveInFlight?.key === resolveKey || state.resolveReason === "pending"));
  const empty = state.session ? "正在读取时间线…"
    : resolving ? "正在定位此派工关联的 Codex 会话…"
    : run && state.resolveReason === "conflict" ? "此派工对应的会话不属于当前选定的 Antigravity 对话范围。"
    : run && state.resolveReason === "missing" ? "未找到此派工对应的本地 Codex 会话记录。"
    : run ? "最近的本地会话中暂无此派工的对话记录。"
    : state.snapshot ? "选择派工或会话查看对话。" : state.connectionError ? "未连接到 Antigravity。" : "正在读取派工和会话…";
  write($("timeline-empty-text"), state.sessionError || empty);
  $("thread-console").hidden = !run || Boolean(state.session && !state.sessionError);
  if (!detail || state.tab !== "sessions") return;
  const earlier = $("timeline-earlier");
  earlier.hidden = detail.nextBefore == null;
  earlier.disabled = Boolean(state.earlierLoading);
  write(earlier, state.earlierLoading ? "加载中…" : "加载更早 ↑");
  const filter = state.timelineFilter;
  for (const button of all("[data-filter]")) button.setAttribute("aria-pressed", String(button.dataset.filter === filter));
  const list = $("timeline");
  const scroller = $("thread-scroll");
  const oldHeight = scroller.scrollHeight;
  const oldTop = scroller.scrollTop;
  const atBottom = oldHeight - oldTop - scroller.clientHeight < 16;
  const timeline = detail.timeline || [];
  const changed = redraw(list, JSON.stringify([state.session?.sessionPath, filter, timeline]), () => {
    const open = state.timelineReset === "latest" ? new Set() : openDisclosures(list);
    return timelineRows(timeline, filter, open);
  });
  $("timeline-filter-empty").hidden = list.childElementCount > 0;
  if (state.threadRestore != null) scroller.scrollTop = state.threadRestore;
  if (changed) {
    if (state.timelineReset === "latest") scroller.scrollTop = scroller.scrollHeight;
    else if (state.timelineReset === "filter") scroller.scrollTop = 0;
    else if (state.timelinePrepending) scroller.scrollTop = oldTop + scroller.scrollHeight - oldHeight;
    else if (atBottom && detail.isActive) scroller.scrollTop = scroller.scrollHeight;
  }
  state.threadRestore = undefined;
  state.timelineReset = undefined;
  state.timelinePrepending = false;
}


function mergeTimeline(previous, current) {
  const indexed = new Map(previous.filter((item) => item.lineNumber != null).map((item) => [item.lineNumber, item]));
  for (const item of current) {
    if (item.lineNumber != null) indexed.set(item.lineNumber, item);
  }
  return [...indexed.values()].sort((a, b) => a.lineNumber - b.lineNumber)
    .concat(current.filter((item) => item.lineNumber == null));
}

function loadSession({ earlier = false } = {}) {
  const sessionPath = state.session?.sessionPath;
  const before = earlier ? state.timeline?.nextBefore : undefined;
  if (!state.ready || !sessionPath || (earlier && before == null)) return Promise.resolve();
  const version = state.sessionVersion;
  if (sessionLoad?.version === version) return sessionLoad.promise;
  const mtime = state.session.mtime;
  const request = { version };
  state.earlierLoading = earlier;
  renderTimeline();
  request.promise = callTool("monitor_session_detail", { sessionPath, maxItems: 120, before })
    .then((detail) => {
      if (version !== state.sessionVersion) return;
      state.sessionError = "";
      if (state.noticeSource === "session") setNotice("");
      const previous = state.timeline;
      if (earlier) {
        state.timeline = { ...previous, timeline: mergeTimeline(detail.timeline, previous.timeline), nextBefore: detail.nextBefore };
        state.earlierLoaded = true;
        state.timelinePrepending = true;
      } else if (previous && state.earlierLoaded) {
        state.timeline = { ...detail, timeline: mergeTimeline(previous.timeline, detail.timeline), nextBefore: previous.nextBefore };
      } else {
        state.timelineReset = previous ? undefined : "latest";
        state.timeline = detail;
      }
      if (!earlier) state.sessionMtime = mtime;
    })
    .catch((error) => {
      if (version !== state.sessionVersion) return;
      state.sessionError = "读取会话失败 · " + error.message;
      if (state.timeline) setNotice(state.sessionError, true, "session");
    })
    .finally(() => {
      if (sessionLoad === request) sessionLoad = undefined;
      if (version === state.sessionVersion) {
        if (earlier) state.earlierLoading = false;
        renderTimeline();
        renderFooter();
      }
    });
  sessionLoad = request;
  return request.promise;
}

function resolveSelectedSession({ kind, run, sessionId, manual = false }) {
  const targetId = kind === "run" ? runKey(run) : sessionId;
  const key = resolveTargetKey(kind, targetId);
  if (!state.ready || !key) return Promise.resolve();
  if (state.resolveInFlight?.key === key) return state.resolveInFlight.promise;
  if (!manual && state.resolvedTargetKey === key) {
    if (state.resolvedSession) return Promise.resolve();
    if (state.resolveReason && state.resolveReason !== "pending") return Promise.resolve();
    if (state.resolveReason === "pending" && Date.now() < state.resolveNextRetryAt) return Promise.resolve();
  }
  const version = state.resolveVersion;
  const contextVersion = state.contextVersion;
  const args = {
    workDir: (kind === "run" ? run?.workDir : undefined) || state.workDir || undefined,
    runId: kind === "run" && run?.runId && run.runId !== run.metaFile ? run.runId : undefined,
    sessionId: kind === "run" ? run?.sessionId || undefined : sessionId,
    conversationId: state.activeConversationId || undefined,
    scope: state.scope,
  };
  if (!args.runId && !args.sessionId) {
    state.resolvedTargetKey = key;
    state.resolvedSession = undefined;
    state.resolveReason = run?.status === "running" ? "pending" : "missing";
    state.resolveNextRetryAt = state.resolveReason === "pending" ? Date.now() + 2000 : 0;
    return Promise.resolve();
  }
  const request = { key, version };
  request.promise = callTool("monitor_resolve_session", args)
    .then((result) => {
      if (state.closed || version !== state.resolveVersion || contextVersion !== state.contextVersion) return;
      state.resolvedTargetKey = key;
      if (result?.session) {
        state.resolvedSession = result.session;
        state.resolveReason = "";
        state.resolveNextRetryAt = 0;
        if (state.noticeSource === "session") setNotice("");
      } else {
        state.resolvedSession = undefined;
        state.resolveReason = result?.reason || "missing";
        state.resolveNextRetryAt = state.resolveReason === "pending" ? Date.now() + 2000 : 0;
      }
    })
    .catch(() => {
      if (state.closed || version !== state.resolveVersion || contextVersion !== state.contextVersion) return;
      state.resolvedTargetKey = key;
      state.resolvedSession = undefined;
      state.resolveReason = "pending";
      state.resolveNextRetryAt = Date.now() + 3000;
    })
    .finally(() => {
      if (state.resolveInFlight === request) state.resolveInFlight = undefined;
      if (state.closed || version !== state.resolveVersion || contextVersion !== state.contextVersion) return;
      render();
      if (state.tab === "sessions" && state.session && !state.timeline) void loadSession();
    });
  state.resolveInFlight = request;
  renderTimeline();
  return request.promise;
}

function selectSession(session) {
  state.chosenSession = session;
  state.pendingSession = undefined;
  state.followRun = false;
  state.selection = "session";
  state.resolvedTargetKey = resolveTargetKey("session", session?.sessionId || session?.sessionPath);
  state.resolvedSession = session || undefined;
  state.resolveReason = "";
  setTab("sessions");
  closeDrawerAfterSelection();
}

function syncSelection() {
  let session;
  if (state.pendingSession) {
    const found = sessionById(state.pendingSession);
    if (found) {
      state.pendingSession = undefined;
      state.chosenSession = found;
      state.selection = "session";
      state.resolvedSession = found;
      state.resolvedTargetKey = resolveTargetKey("session", found.sessionId);
      state.resolveReason = "";
      if (state.noticeSource === "session") setNotice("");
    } else if (state.snapshot && !state.missingSessionNotified
      && state.resolvedTargetKey === resolveTargetKey("session", state.pendingSession)
      && state.resolveReason && state.resolveReason !== "pending") {
      state.missingSessionNotified = true;
      const message = state.resolveReason === "conflict"
        ? "请求的会话不属于当前对话范围。" : "未找到请求的 Codex 会话记录。";
      setNotice(message, false, "session");
    }
  }
  if (state.selection === "run") {
    const run = currentRun();
    session = sessionById(run?.sessionId) || resolvedSessionForRun(run);
    if (session && run) {
      state.resolvedSession = session;
      state.resolvedTargetKey = resolveTargetKey("run", runKey(run));
      state.resolveReason = "";
    }
    if (!run && state.snapshot && !state.selectedRun && !state.pendingSession && state.followRun) {
      state.chosenSession = state.snapshot.sessions?.[0];
      if (state.chosenSession) state.selection = "session";
    }
    if (state.followRun && run && session) changeTab("sessions");
    else if (state.followRun && run && !session) changeTab("runs");
  }
  if (state.selection === "session") {
    const chosen = state.chosenSession;
    session = (chosen && state.snapshot?.sessions?.find((item) => item.sessionPath === chosen.sessionPath))
      || (chosen && state.resolvedSession && chosen.sessionPath === state.resolvedSession.sessionPath
        && (state.scope !== "current" || state.resolvedSession.antigravityConversationId === state.activeConversationId)
        ? state.resolvedSession : undefined)
      || (state.scope === "current" ? undefined : chosen)
      || (!state.pendingSession ? state.snapshot?.sessions?.[0] : undefined);
    state.chosenSession = session;
  }
  if (session?.sessionPath !== state.session?.sessionPath) {
    state.sessionVersion++;
    state.timeline = undefined;
    state.timelineFilter = "all";
    state.sessionError = "";
    state.sessionMtime = undefined;
    state.earlierLoaded = false;
    state.earlierLoading = false;
    state.threadRestore = undefined;
    state.threadScroll = undefined;
  }
  state.session = session;
}

function workspaceChoices() {
  const run = currentRun();
  const preferred = state.selection === "run" ? run?.workDir || state.session?.cwd : state.session?.cwd || run?.workDir;
  return [...new Set([
    state.diffUsesInput ? state.workDir : preferred, state.diffUsesInput ? preferred : state.workDir,
    ...(state.snapshot?.runs || []).map((item) => item.workDir),
    ...(state.snapshot?.sessions || []).map((session) => session.cwd),
  ].filter(Boolean))];
}

function syncWorkspace() {
  const choices = workspaceChoices();
  redraw($("workspaces"), JSON.stringify(choices), () => choices.map((choice) => {
    const option = element("option");
    option.value = choice;
    return option;
  }));
  if (state.diffPinned) return;
  const next = choices[0] || "";
  if (state.diffWorkspace !== next) setWorkspace(next, false);
  if (!state.diffDirty) $("work-dir").value = next;
}


function setWorkspace(workDir, pinned) {
  state.diffPinned = pinned;
  if (state.diffWorkspace === workDir) return;
  state.diffVersion++;
  state.diffWorkspace = workDir;
  state.diff = undefined;
  state.diffError = "";

  setFileNotice("");
  renderDiff();
}

function toggleDiffWorkspace(open) {
  const form = $("diff-form");
  const toggle = $("diff-workspace-toggle");
  const input = $("work-dir");
  form.hidden = !open;
  toggle.setAttribute("aria-expanded", String(open));
  if (open) {
    input.focus();
    input.select();
  } else {
    input.value = state.diffWorkspace;
    state.diffDirty = false;
    toggle.focus({ preventScroll: true });
  }
}

function decodeGitPath(printed) {
  if (!printed.startsWith('"')) return printed.split("\t", 1)[0];
  const escapes = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, "\\": 92, '"': 34 };
  const bytes = [];
  const encoder = new TextEncoder();
  for (let position = 1; position < printed.length; position++) {
    const character = printed[position];
    if (character === '"') break;
    if (character === "\\") {
      const octal = printed.slice(position + 1).match(/^[0-7]{3}/)?.[0];
      if (octal) {
        bytes.push(Number.parseInt(octal, 8));
        position += 3;
        continue;
      }
      bytes.push(escapes[printed[++position]] ?? 92);
    } else {
      const value = String.fromCodePoint(printed.codePointAt(position));
      bytes.push(...encoder.encode(value));
      position += value.length - 1;
    }
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

function diffGroups(diff, files) {
  const known = new Set(files.map((file) => file.path));
  const oldPaths = new Map(files.filter((file) => file.oldPath && file.status.includes("R")).map((file) => [file.oldPath, file.path]));
  const byPath = new Map();
  const other = [];
  let group;
  let section = "";

  const resolve = (printed, prefixed = true) => {
    const path = decodeGitPath(printed);
    if (path === "/dev/null") return undefined;
    const name = prefixed && /^[ab]\//.test(path) ? path.slice(2) : path;
    return known.has(name) ? name : oldPaths.get(name) || (known.has(path) ? path : oldPaths.get(path));
  };
  const finish = () => {
    if (!group) return;
    if (group.lines.length) {
      const path = group.destination || group.header || group.source;
      if (!path) other.push(group);
      else {
        if (!byPath.has(path)) byPath.set(path, []);
        byPath.get(path).push(group);
      }
    }
    group = undefined;
  };
  for (const line of diff.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n")) {
    if (line === "### Staged changes" || line === "### Unstaged changes") {
      finish();
      section = line === "### Staged changes" ? "已暂存" : "未暂存";
      continue;
    }
    const gitHeader = line.match(/^diff --(git|cc|combined) (.*)$/);
    if (gitHeader) {
      finish();
      const [, kind, paths] = gitHeader;
      group = { section, lines: [], header: kind === "git" ? undefined : resolve(paths, false) };
      if (kind === "git") {
        for (const part of paths.matchAll(/ (?="?b\/)/g)) {
          const candidate = resolve(paths.slice(part.index + 1));
          if (candidate) group.header = candidate;
        }
        if (!group.header) {
          const midpoint = (paths.length - 1) / 2;
          if (paths.slice(0, midpoint) === paths.slice(midpoint + 1)) group.header = resolve(paths.slice(0, midpoint), false);
        }
      }
      continue;
    }
    if (!group) continue;

    const header = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?:\s|$)/);
    if (header) {
      const [, oldStart, oldCount = "1", newStart, newCount = "1"] = header;
      group.hunk = { old: Number(oldStart), oldLeft: Number(oldCount), next: Number(newStart), newLeft: Number(newCount) };
      group.lines.push({ line, kind: "hunk" });
      continue;
    }
    if (line.startsWith("@@@ ")) {
      group.combined = true;
      group.lines.push({ line, kind: "hunk" });
      continue;
    }
    const hunk = group.hunk;
    if (hunk && (hunk.oldLeft || hunk.newLeft) && (line === "" || /^[ +\-]/.test(line))) {
      const kind = line.startsWith("+") ? "add" : line.startsWith("-") ? "remove" : "context";
      const row = { line, kind };
      if (kind !== "add" && hunk.oldLeft > 0) {
        row.old = hunk.old++;
        hunk.oldLeft--;
      }
      if (kind !== "remove" && hunk.newLeft > 0) {
        row.next = hunk.next++;
        hunk.newLeft--;
      }
      group.lines.push(row);
      continue;
    }
    if (group.combined) {
      if (line) group.lines.push({ line, kind: "context" });
      continue;
    }
    if (line.startsWith("+++ ")) {
      group.destination = resolve(line.slice(4));
    } else if (line.startsWith("--- ")) {
      group.source = resolve(line.slice(4));
    } else if (line && !line.startsWith("index ")) {
      if (/^(?:rename|copy) to /.test(line)) {
        group.destination = resolve(line.slice(line.indexOf(" to ") + 4), false);
      } else if (/^(?:rename|copy) from /.test(line)) {
        group.source = resolve(line.slice(line.indexOf(" from ") + 6), false);
      }
      group.lines.push({ line, kind: "note" });
    }
  }
  finish();
  return { byPath, other };
}

function diffCounts(additions, deletions) {
  const counts = element("span", "diff-counts");
  if (Number.isFinite(additions)) counts.append(element("span", "diff-added", "+" + number.format(additions)));
  if (Number.isFinite(deletions)) counts.append(element("span", "diff-removed", "-" + number.format(deletions)));
  return counts;
}

function syncDiffToggle() {
  const list = $("diff-files");
  const button = $("diff-toggle-all");
  const hasCards = Boolean(list.querySelector(".git-card"));
  const expanded = hasCards && !list.querySelector(".git-card:not([open])");
  button.hidden = !hasCards || $("diff-result").hidden;
  button.setAttribute("aria-expanded", String(expanded));
  write(button, expanded ? "全部折叠" : "全部展开");
}

function makeDiffCard(file, parts, open, canOpen, truncated) {
  const row = element("li", "git-file");
  const [details, summary] = disclosure("git-card", file.path, open);
  summary.classList.add("diff-head");
  const chevron = icon("chevron");
  chevron.classList.add("diff-chevron");
  summary.append(chevron);
  if (file.status) {
    const status = element("span", "file-status", file.status);
    status.dataset.kind = file.status.includes("A") || file.status === "??" ? "added" : file.status.includes("D") ? "deleted" : "";
    summary.append(status);
  }
  const title = file.oldPath ? file.oldPath + " → " + file.path : file.path;
  const name = element("span", "diff-path ellipsis");
  const lastSlash = file.path.lastIndexOf("/") + 1;
  name.title = title;
  if (lastSlash) name.append(element("span", "diff-directory", file.path.slice(0, lastSlash)));
  name.append(element("span", "diff-filename", file.path.slice(lastSlash)));
  summary.append(name, diffCounts(file.additions, file.deletions));
  const renderBody = () => {
    if (!details.open || details.childElementCount > 1) return;
    if (!parts?.length) {
      const empty = file.status === "??" ? "未跟踪的文件暂无差异内容。" : truncated ? "差异可能已截断。" : "暂无可显示的差异内容。";
      details.append(element("p", "quiet diff-section-label", empty));
      return;
    }
    for (const part of parts) {
      const wrapper = element("div", "diff-part");
      if (part.section) wrapper.append(element("p", "quiet diff-section-label", part.section));
      const code = element("div", "diff-code");
      code.tabIndex = 0;
      code.setAttribute("aria-label", "Git 差异 · " + title);
      for (const { line, kind, old, next } of part.lines) {
        const lineRow = element("div", "diff-row diff-row-" + kind);
        lineRow.append(
          element("span", "diff-line-number", old),
          element("span", "diff-line-number", next),
          element("span", "diff-line-code", line),
        );
        code.append(lineRow);
      }
      wrapper.append(code);
      details.append(wrapper);
    }
  };
  details.addEventListener("toggle", () => {
    renderBody();
    syncDiffToggle();
  });
  renderBody();
  row.append(details);
  if (canOpen && file.fileUri?.startsWith("file:")) {
    row.classList.add("has-open");
    const button = element("button", "icon-button file-open");
    button.append(icon("external"));
    button.type = "button";
    button.dataset.focusKey = file.path + "-open";
    button.title = "打开文件";
    button.setAttribute("aria-label", "在侧栏打开 " + file.path);
    button.addEventListener("click", () => void openFile(file.fileUri));
    row.append(button);
  }
  return row;
}

function renderDiff() {
  const result = state.diff;
  const showResult = result?.isGitRepo && !result.error;
  const files = showResult ? result.files || [] : [];
  const count = (result?.filesTruncated ? "≥" : "") + number.format(files.length);
  const badge = $("diff-count");
  badge.hidden = !showResult;
  write(badge, showResult ? count : "");
  const branch = $("diff-branch");
  branch.hidden = !showResult || !result.branch;
  write(branch, showResult ? result.branch || "" : "");
  branch.title = branch.textContent;
  const workspace = $("diff-workspace-path");
  write(workspace, state.diffWorkspace || "选择工作区");
  $("diff-workspace-toggle").title = state.diffWorkspace || "选择工作区";
  const meta = $("diff-meta");
  meta.hidden = !showResult;
  $("diff-result").hidden = !showResult;
  $("diff-empty").hidden = Boolean(showResult && (files.length || result.diff));
  write($("diff-empty"), state.diffError || result?.error || (showResult ? "工作区没有改动。" : result ? "这个路径下没有 Git 工作区。" : !state.diffWorkspace ? "选择工作区查看 Git 改动。" : "正在读取 Git 改动…"));
  if (!showResult) {
    syncDiffToggle();
    return;
  }
  if (state.tab !== "diff") return;
  const totals = files.reduce((sum, file) => {
    sum.additions += Number.isFinite(file.additions) ? file.additions : 0;
    sum.deletions += Number.isFinite(file.deletions) ? file.deletions : 0;
    return sum;
  }, { additions: 0, deletions: 0 });
  redraw(meta, JSON.stringify([count, totals, result.truncated, result.filesTruncated]), () => {
    const counts = diffCounts(totals.additions, totals.deletions);
    counts.title = "Git 已统计的文本改动行数";
    const labels = [result.truncated && "差异已截断", result.filesTruncated && "文件列表已截断"].filter(Boolean);
    const stats = [element("span", "", count + " 个文件"), counts];
    if (labels.length) stats.push(element("span", "diff-truncated", labels.join(" · ")));
    return stats;
  });
  const canOpen = state.canOpenFiles !== false;
  const list = $("diff-files");
  redraw(list, JSON.stringify([state.diffWorkspace, files, result.diff, result.truncated, canOpen]), () => {
    const open = state.diffCardsWorkspace === state.diffWorkspace ? openDisclosures(list) : new Set();
    const { byPath, other } = diffGroups(result.diff || "", files);
    const cards = files.map((file) => makeDiffCard(file, byPath.get(file.path), open, canOpen, result.truncated));
    if (other.length) cards.push(makeDiffCard({ path: "其他差异" }, other, open, false, result.truncated));
    state.diffCardsWorkspace = state.diffWorkspace;
    return cards;
  });
  syncDiffToggle();
}


function setFileNotice(message) {
  const target = $("file-open-notice");
  write(target, message);
  target.hidden = !message;
}

async function openFile(uri) {
  try {
    const result = await app.request({
      method: "com.google.antigravity/toggle-aux-pane",
      params: { tabType: "fileView", uri },
    }, openFileResult, { timeout: 5000 });
    setFileNotice(result?.isError ? "当前视图无法打开文件侧栏。" : "");
  } catch (error) {
    if (error.code === -32601) {
      state.canOpenFiles = false;
      renderDiff();
      setFileNotice("当前视图不支持打开文件侧栏。");
    } else {
      setFileNotice("未能打开文件侧栏 · " + error.message);
    }
  }
}

function loadDiff() {
  const workDir = state.diffWorkspace;
  if (!state.ready || !workDir) return Promise.resolve();
  const version = state.diffVersion;
  if (diffLoad?.version === version) return diffLoad.promise;
  const request = { version };
  request.promise = callTool("monitor_git_diff", { workDir, maxDiffBytes: 200000 })
    .then((diff) => {
      if (version !== state.diffVersion) return;
      state.diff = diff;
      state.diffError = "";
      if (state.noticeSource === "diff") setNotice("");
    })
    .catch((error) => {
      if (version !== state.diffVersion) return;
      state.diffError = "读取 Git 改动失败 · " + error.message;
      if (state.diff) setNotice(state.diffError, true, "diff");
    })
    .finally(() => {
      if (diffLoad === request) diffLoad = undefined;
      if (version === state.diffVersion) {
        renderDiff();
        renderActions();
      }
    });
  diffLoad = request;
  return request.promise;
}

function attachmentText() {
  if (state.tab === "diff" && state.diff?.diff) {
    return [state.diff.workDir || state.diffWorkspace, state.diff.diff.slice(0, 12000)].join("\n\n");
  }
  if (state.tab === "diff") return "";
  const run = currentRun();
  if (!run) return "";
  const source = state.tab === "spec" ? run[state.runView] : run.summary || selectedLog(run).slice(-9000);
  const body = source?.slice(0, 12000);
  return body ? [run.taskId || runKey(run), run.workDir, "", body].filter((value) => value != null).join("\n") : "";
}

function analysisPrompt() {
  if (state.tab === "sessions" && state.session) {
    return "请分析 Codex 会话「" + sessionName(state.session).slice(0, 140) + "」（会话 ID " + state.session.sessionId + "），说明做了什么、可能的问题和待确认事项。";
  }
  if (state.tab === "diff") {
    return state.diff?.isGitRepo ? "请审查工作区「" + state.diffWorkspace + "」的 Git 改动，指出值得检查的风险。" : "";
  }
  const run = currentRun();
  return run ? "请分析 Codex Worker 任务「" + (run.taskId || runKey(run)) + "」的执行结果和待确认事项。" : "";
}

function renderActions() {
  const capabilities = state.ready ? app.getHostCapabilities() : undefined;
  $("attach").hidden = !capabilities?.updateModelContext || !attachmentText();
  $("analyze").hidden = !capabilities?.message || !analysisPrompt();
  $("actions").hidden = $("attach").hidden && $("analyze").hidden;
}

function renderFooter() {
  const run = currentRun();
  const detail = state.timeline;
  const session = state.session;
  const cwd = state.tab === "diff" ? state.diffWorkspace : detail?.cwd || session?.cwd || run?.workDir || state.workDir;
  const model = detail?.model || session?.model || run?.model;
  const effort = detail?.effort || session?.effort || run?.effort;
  const usage = detail?.tokenUsage || session?.tokenUsage;
  const context = detail?.contextWindow ?? session?.contextWindow;
  const meta = $("footer-meta");
  meta.title = cwd || "";
  redraw(meta, JSON.stringify([cwd, model, effort, usage, context]), () => {
    const nodes = [];
    const profile = [model, effort].filter(Boolean).join(" · ");
    if (profile) {
      const pill = element("span", "footer-pill footer-profile ellipsis", profile);
      pill.title = profile;
      nodes.push(pill);
    }
    const tokens = tokenCount(usage);
    const windowSize = Number.isFinite(context) ? number.format(context) : "";
    if (tokens || windowSize) {
      const label = tokens && windowSize ? number.format(usage.totalTokens) + " / " + windowSize
        : tokens || "上下文 " + windowSize;
      const pill = element("span", "footer-pill footer-usage ellipsis", label);
      pill.title = [tokenBreakdown(usage), windowSize && "上下文 " + windowSize].filter(Boolean).join(" · ");
      nodes.push(pill);
    }
    if (cwd) {
      const location = element("span", "footer-cwd ellipsis", cwd);
      location.title = cwd;
      nodes.push(location);
    }
    return nodes;
  });
  renderActions();
}


async function conversationAction(kind) {
  const text = kind === "attach" ? attachmentText() : analysisPrompt();
  if (!text) return;
  const button = $(kind);
  button.disabled = true;
  const content = [{ type: "text", text }];
  try {
    const result = kind === "attach"
      ? await app.updateModelContext({ content })
      : await app.sendMessage({ role: "user", content });
    if (result.isError) throw new Error("当前会话未接受此操作");
    setNotice(kind === "attach" ? "内容已附到下一条提示。" : "已向当前会话发送分析请求。", false, "conversation");
  } catch (error) {
    setNotice(error.message, true, "conversation");
  } finally {
    button.disabled = false;
  }
}

function selectTabs(buttons, value, datasetKey) {
  for (const button of buttons) {
    const selected = button.dataset[datasetKey] === value;
    button.setAttribute("aria-selected", String(selected));
    button.tabIndex = selected ? 0 : -1;
  }
}

function renderTabs() {
  const tabs = all("[data-tab]");
  selectTabs(tabs, state.tab, "tab");
  for (const tab of tabs) $(tab.getAttribute("aria-controls")).hidden = tab.dataset.tab !== state.tab;
}

function render() {
  syncSelection();
  renderTabs();
  renderHeader();
  renderSidebar();
  renderRunText();
  renderTimeline();
  syncWorkspace();
  renderDiff();
  renderFooter();
}

function changeTab(tab) {
  if (tab === state.tab) return;
  if (state.tab === "runs") state.logScroll = $("run-text").scrollTop;
  if (state.tab === "sessions") state.threadScroll = $("thread-scroll").scrollTop;
  state.tab = tab;
  if (tab === "runs") state.logRestore = true;
  if (tab === "sessions") state.threadRestore = state.threadScroll;
}

function setTab(tab, manual = false) {
  if (manual) {
    state.manualTab = true;
    state.followRun = false;
  }
  if (tab === "quota") {
    $("quota").open = true;
    return;
  }
  if (!["runs", "sessions", "spec", "diff"].includes(tab)) return;
  changeTab(tab);
  render();
  void loadCurrentView();
}

function setRunView(view) {
  if (state.runView === view) return;
  state.runView = view;
  $("panel-spec").scrollTop = 0;
  renderRunText();
}

function loadRunFiles(run) {
  const key = runKey(run);
  if (!state.ready || !key || (!run.metaFile && !(run.workDir && run.taskId))) return;
  if (state.runLoading?.key === key) return state.runLoading.promise;
  const request = { key, version: state.runVersion };
  const stillSelected = () => request.version === state.runVersion && key === runKey(currentRun());
  request.promise = callTool("monitor_run_files", {
    runId: run.runId && run.runId !== run.metaFile ? run.runId : undefined,
    metaFile: run.metaFile || undefined, workDir: run.workDir || undefined, taskId: run.taskId || undefined,
    logTailLines: 250,
  }).then((files) => {
    if (!stillSelected()) return;
    state.runFiles = files;
    state.runFilesKey = key;
    if (state.noticeSource === "run") setNotice("");
  }).catch((error) => {
    if (stillSelected()) setNotice("读取运行资料失败 · " + error.message, true, "run");
  }).finally(() => {
    if (state.runLoading === request) state.runLoading = undefined;
    if (stillSelected()) {
      render();
      void loadCurrentView();
    }
  });
  state.runLoading = request;
  renderRunText();
  return request.promise;
}

function selectRun(run) {
  const key = runKey(run);
  if (!key) return;
  const changed = state.selection !== "run" || runKey(currentRun()) !== key;
  state.selection = "run";
  state.followRun = true;
  state.pendingSession = undefined;
  state.selectedRun = key;
  state.chosenRun = run;
  state.requestedRunId = run.runId || undefined;
  if (changed) {
    state.runVersion++;
    state.runFiles = undefined;
    state.runFilesKey = "";
    state.runLoading = undefined;
    clearResolvedSession();
    state.stickToLog = true;
    state.manualLogLock = false;
    state.logScroll = 0;
    $("log-search").value = "";
  }
  if (state.noticeSource === "run" || state.noticeSource === "session") setNotice("");
  render();
  closeDrawerAfterSelection();
  void loadCurrentView({ manual: true });
}

function loadCurrentView({ manual = false, poll = false } = {}) {
  if (!state.ready || !state.snapshot || state.closed) return;
  const run = currentRun();
  const session = state.session;
  const runNeedsFiles = run && runKey(run) !== runKey(state.snapshot.activeRun)
    && (state.runFilesKey !== runKey(run) || (state.tab === "runs" || state.tab === "spec") && (manual || (poll && run.status === "running")));
  if (runNeedsFiles && (state.selection === "run" || state.tab === "runs" || state.tab === "spec")) void loadRunFiles(run);
  if (state.pendingSession && !sessionById(state.pendingSession)) {
    void resolveSelectedSession({ kind: "session", sessionId: state.pendingSession, manual });
  } else if (state.selection === "run" && run && !session && !runNeedsFiles) {
    void resolveSelectedSession({ kind: "run", run, manual });
  }
  if (state.tab === "sessions" && session && (!state.timeline || manual || session.mtime !== state.sessionMtime)) return loadSession();
  if (state.tab === "diff" && (manual || !state.diff || (poll && activeWork()))) return loadDiff();
}

function applySnapshot(snapshot, { liveQuota = false } = {}) {
  const previousRun = runKey(currentRun());
  state.conversations = snapshot.conversations || [];
  if (state.scope === "current") {
    const belongs = (item) => item?.antigravityConversationId === state.activeConversationId;
    state.snapshot = {
      ...snapshot,
      runs: snapshot.runs.filter(belongs),
      sessions: snapshot.sessions.filter(belongs),
      activeRun: belongs(snapshot.activeRun) ? snapshot.activeRun : null,
    };
  } else {
    state.snapshot = snapshot;
  }
  const incoming = snapshot.quota;
  const quotaTime = toMillis(state.quota?.updatedAt);
  const incomingTime = toMillis(incoming?.updatedAt);
  if (liveQuota || state.quota?.source !== "app-server" || incomingTime > quotaTime) state.quota = incoming;
  if (runKey(currentRun()) !== previousRun) {
    state.stickToLog = true;
    state.manualLogLock = false;
    state.logScroll = 0;
  }
  render();
}

function refresh({ liveQuota = false, manual = false } = {}) {
  if (!state.ready || state.closed) return Promise.resolve();
  const version = state.contextVersion;
  if (refreshInFlight) {
    return refreshVersion === version ? refreshInFlight
      : refreshInFlight.then(() => refresh({ liveQuota, manual }));
  }
  refreshVersion = version;
  refreshInFlight = (async () => {
    try {
      const snapshot = await callTool("monitor_snapshot", {
        workDir: state.workDir || undefined, runId: state.requestedRunId,
        logTailLines: 250, includeLiveQuota: liveQuota,
        conversationId: state.activeConversationId || undefined, scope: state.scope,
      });
      if (state.closed || version !== state.contextVersion) return;
      if (state.noticeSource === "snapshot") setNotice("");
      applySnapshot(snapshot, { liveQuota });
      if (liveQuota) {
        const message = snapshot.quota?.source === "app-server" ? "实时额度已更新。"
          : snapshot.quota ? "实时额度暂不可用，已显示会话记录中的额度。" : "当前没有可读取的额度记录。";
        setNotice(message, false, "quota");
        $("quota").open = true;
      }
      if (manual || !document.hidden) await loadCurrentView({ manual, poll: true });
    } catch (error) {
      if (state.closed || version !== state.contextVersion) return;
      setNotice("刷新失败 · " + error.message, true, "snapshot");
    }
  })().finally(() => {
    refreshInFlight = undefined;
    if (state.closed) return;
    renderHeader();
    schedulePoll();
  });
  renderHeader();
  return refreshInFlight;
}


function bindTabs(selector, datasetKey, onSelect) {
  const buttons = all(selector);
  buttons.forEach((button, index) => {
    button.addEventListener("click", () => onSelect(button.dataset[datasetKey]));
    button.addEventListener("keydown", (event) => {
      const move = { ArrowRight: 1, ArrowLeft: -1 }[event.key];
      if (move == null && event.key !== "Home" && event.key !== "End") return;
      event.preventDefault();
      const nextIndex = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1
        : (index + move + buttons.length) % buttons.length;
      const next = buttons[nextIndex];
      onSelect(next.dataset[datasetKey]);
      next.focus();
    });
  });
}

let hostStyles = {};
function applyContext(context) {
  if (context?.theme) applyDocumentTheme(context.theme);
  const variables = context?.styles?.variables ?? {};
  for (const key of Object.keys(hostStyles)) {
    if (!Object.hasOwn(variables, key)) document.documentElement.style.removeProperty(key);
  }
  applyHostStyleVariables(variables);
  hostStyles = variables;
}

bindTabs("[data-tab]", "tab", (tab) => setTab(tab, true));
bindTabs("[data-view]", "view", setRunView);
for (const button of all("[data-scope]")) {
  button.addEventListener("click", () => chooseScope(button.dataset.scope));
}
$("sidebar-toggle").addEventListener("click", (event) => setSidebar(true, event.currentTarget));
$("active-title-trigger").addEventListener("click", (event) => setSidebar(true, event.currentTarget));
$("sidebar-close").addEventListener("click", () => setSidebar(false));
$("sidebar-backdrop").addEventListener("click", () => setSidebar(false));
narrowPane.addEventListener("change", () => {
  const focused = document.activeElement;
  state.drawerOpen = false;
  drawerTrigger = undefined;
  renderSidebarVisibility();
  if ($("sidebar").inert && $("sidebar").contains(focused)) $("sidebar-toggle").focus({ preventScroll: true });
  else if (!narrowPane.matches && (focused === $("active-title-trigger") || focused === $("sidebar-toggle") && !state.railCollapsed)) {
    $(state.railCollapsed ? "sidebar-toggle" : "sidebar-close").focus({ preventScroll: true });
  }
});
document.addEventListener("keydown", (event) => {
  if (!narrowPane.matches || !state.drawerOpen) return;
  if (event.key === "Escape") {
    event.preventDefault();
    setSidebar(false);
  } else if (event.key === "Tab") {
    const focusable = [...$("sidebar").querySelectorAll("button:not(:disabled), input:not(:disabled), summary")]
      .filter((node) => node.getClientRects().length && (!node.closest("details:not([open])") || node.closest("summary")));
    const boundary = event.shiftKey ? focusable[0] : focusable.at(-1);
    if (document.activeElement === boundary) {
      event.preventDefault();
      (event.shiftKey ? focusable.at(-1) : focusable[0]).focus();
    }
  }
});
renderSidebarVisibility();
$("thread-console").addEventListener("click", () => setTab("runs", true));
$("log-search").addEventListener("input", renderRunText);
$("session-search").addEventListener("input", renderSidebar);
$("run-text").addEventListener("scroll", () => {
  if (state.tab !== "runs" || state.manualLogLock) return;
  const log = $("run-text");
  if (log.scrollHeight - log.clientHeight <= 12) return;
  state.stickToLog = log.scrollHeight - log.scrollTop - log.clientHeight < 12;
  updateJumpButton();
});
$("log-follow").addEventListener("click", () => {
  state.manualLogLock = state.stickToLog;
  state.stickToLog = !state.stickToLog;
  renderRunText();
});
$("log-jump").addEventListener("click", () => {
  state.manualLogLock = false;
  state.stickToLog = true;
  renderRunText();
});
for (const button of all("[data-filter]")) {
  button.addEventListener("click", () => {
    state.timelineFilter = button.dataset.filter;
    state.timelineReset = "filter";
    renderTimeline();
  });
}

$("timeline-earlier").addEventListener("click", () => void loadSession({ earlier: true }));
$("diff-workspace-toggle").addEventListener("click", () => toggleDiffWorkspace($("diff-form").hidden));
$("work-dir").addEventListener("input", () => { state.diffDirty = true; });
$("diff-form").addEventListener("keydown", (event) => {
  if (event.key === "Escape") toggleDiffWorkspace(false);
});
$("diff-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const workDir = $("work-dir").value.trim();
  if (!workDir) return;
  setWorkspace(workDir, true);
  toggleDiffWorkspace(false);
  void loadDiff();
});
$("diff-toggle-all").addEventListener("click", () => {
  const expand = $("diff-toggle-all").getAttribute("aria-expanded") !== "true";
  for (const card of $("diff-files").querySelectorAll(".git-card")) card.open = expand;
  syncDiffToggle();
});
$("auto-refresh").addEventListener("click", () => {
  state.auto = !state.auto;
  renderHeader();
  schedulePoll();
});
$("refresh").addEventListener("click", () => void refresh({ manual: true }));
$("quota-refresh").addEventListener("click", () => void refresh({ liveQuota: true, manual: true }));
$("attach").addEventListener("click", () => void conversationAction("attach"));
$("analyze").addEventListener("click", () => void conversationAction("analyze"));
document.addEventListener("visibilitychange", () => {
  if (document.hidden) stopPoll();
  else if (state.ready && state.auto) void refresh();
});

function applyInitialView(tab) {
  if (state.manualTab) return;
  if (tab === "quota") $("quota").open = true;
  if (state.pendingSession || (tab === "sessions" && !state.selectedRun)) {
    state.selection = "session";
    state.followRun = false;
  } else if (tab === "runs" || tab === "diff") {
    state.followRun = false;
  } else if (tab === "sessions" && state.selectedRun) {
    state.followRun = true;
  }
  if (["runs", "sessions", "diff"].includes(tab)) changeTab(tab);
  else if (state.pendingSession) changeTab("sessions");
}

app.ontoolinput = ({ arguments: args = {} }) => {
  state.contextVersion++;
  const conversationId = typeof args.conversationId === "string" && args.conversationId || null;
  if (!state.manualScope || conversationId) changeScope(state.manualScope ? state.scope : args.scope, conversationId);
  state.workDir = typeof args.workDir === "string" ? args.workDir : "";
  state.diffUsesInput = args.tab === "diff";
  if (typeof args.runId === "string") {
    state.runVersion++;
    state.selectedRun = args.runId;
    state.requestedRunId = args.runId;
    state.chosenRun = undefined;
    state.selection = "run";
    clearResolvedSession();
  }
  if (typeof args.sessionId === "string") {
    state.pendingSession = args.sessionId;
    clearResolvedSession();
  }
  state.missingSessionNotified = false;
  applyInitialView(args.tab);
  render();
};

app.ontoolresult = (result) => {
  try {
    const snapshot = resultData(result);
    if (!Array.isArray(snapshot.runs) || !Array.isArray(snapshot.sessions)) return;
    const conversationId = snapshot.activeConversationId === undefined
      ? state.activeConversationId : snapshot.activeConversationId || null;
    if (state.manualScope && (snapshot.scope !== state.scope || conversationId !== state.activeConversationId)) {
      void refresh({ manual: true });
      return;
    }
    if (!state.manualScope) changeScope(snapshot.scope, conversationId);
    state.contextVersion++;
    if (!state.chosenSession && typeof snapshot.initialSessionId === "string") state.pendingSession = snapshot.initialSessionId;
    applyInitialView(snapshot.initialTab);
    if (state.noticeSource === "snapshot") setNotice("");
    applySnapshot(snapshot);
    void loadCurrentView();
  } catch (error) {
    setNotice("读取初始数据失败 · " + error.message, true, "snapshot");
  }
};

app.ontoolcancelled = () => setNotice("初始读取已取消，可以点击刷新重试。", false, "snapshot");
app.onhostcontextchanged = () => applyContext(app.getHostContext());
app.onteardown = () => {
  state.closed = true;
  stopPoll();
  clearInterval(tickTimer);
  return {};
};

try {
  await app.connect();
  applyContext(app.getHostContext());
  state.ready = true;
  render();
  tickTimer = setInterval(updateTimes, 1000);
  if (!state.snapshot && !document.hidden) void refresh();
  else {
    void loadCurrentView();
    schedulePoll();
  }

} catch (error) {
  state.connectionError = true;
  setNotice("无法连接 Antigravity · " + error.message, true, "connection");
  render();
}
