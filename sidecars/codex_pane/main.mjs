import { ChildProcess, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import {
  accessSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync,
  realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const CONVERSATION_ID = /^[0-9a-f-]{8,64}$/i;
const THREAD_SLUG = /^[a-zA-Z0-9._-]{1,64}$/;
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SEND_MODES = new Set(["read-only", "auto-review", "workspace-write", "danger-full-access"]);
const SEND_EFFORTS = new Set(["low", "medium", "high", "xhigh", "max", "ultra"]);
const MODEL_SLUG = /^[a-zA-Z0-9._:-]{1,64}$/;
const DEFAULT_MODELS = [
  { slug: "gpt-6.2-sol", label: "GPT-6.2-Sol", efforts: ["low", "medium", "high", "xhigh", "max", "ultra"], contextWindow: 475000 },
  { slug: "gpt-6.2-astra", label: "GPT-6.2-Astra", efforts: ["low", "medium", "high", "xhigh", "max", "ultra"], contextWindow: 258400 },
  { slug: "gpt-6.1-sol", label: "GPT-6.1-Sol", efforts: ["low", "medium", "high", "xhigh", "max", "ultra"], contextWindow: 475000 },
];
const MAX_PROMPT_BYTES = 256 * 1024;
const LOCK_GRACE_MS = 5000;
const QUEUE_ID_RE = /^q-\d{13,}-[0-9a-f]{8}$/;
const QUEUE_CLAIM_PREFIX = "claiming-";
const MAX_QUEUED_ITEMS = 10;
const CONTROL_ACK_TIMEOUT_MS = 8000;
const INTERRUPT_ACK_TIMEOUT_MS = 6000;
const FULL_ACCESS_MODE = "danger-full-access";
const FULL_ACCESS_AUTH_TTL_MS = 24 * 60 * 60 * 1000;
let lastQueueTs = 0;
const launchingThreads = new Map();
const TURN_ARTIFACT = /^turn-(.+)-(request\.json|events\.jsonl|output\.md)$/;
const COMMAND_PREVIEW_LIMIT = 4096;
const CACHE_MAX_FILES = 1024;
const CACHE_MAX_BYTES = 48 * 1024 * 1024;
const ROLLOUT_CACHE_LIMIT = 256;
const ROLLOUT_TAIL_WINDOWS = [64 * 1024, 256 * 1024, 1024 * 1024];
const artifactCache = new Map();
const rolloutPathCache = new Map();
const telemetryCache = new Map();
let cachedBytes = 0;
const isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const asText = (value) => typeof value === "string" ? value : null;
const asNonNegInt = (value) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : null;

export function isValidConversationId(value) {
  return typeof value === "string" && CONVERSATION_ID.exec(value)?.[0] === value;
}

export function isValidThreadSlug(value) {
  return typeof value === "string" && THREAD_SLUG.exec(value)?.[0] === value && value !== "." && value !== "..";
}

function stat(path) {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
}

function canonicalPath(path) {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

function findScratchRoot(conversationId, { appDataDirs = [
  process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR,
  process.env.ANTIGRAVITY_APP_DATA_DIR,
  join(homedir(), ".gemini", "antigravity"),
] } = {}) {
  if (!isValidConversationId(conversationId)) return null;

  for (const appData of appDataDirs) {
    if (typeof appData !== "string" || !appData) continue;
    const root = canonicalPath(resolve(appData));
    if (!root) continue;
    const brain = join(root, "brain");
    const conversation = join(brain, conversationId);
    if (!stat(brain)?.isDirectory() || !stat(conversation)?.isDirectory()) continue;

    const scratch = join(conversation, "scratch");
    const dir = join(scratch, "codex");
    if (!stat(scratch)?.isDirectory() || !stat(dir)?.isDirectory() || canonicalPath(dir) !== dir) return null;
    return { dir, alias: resolve(appData, "brain", conversationId, "scratch", "codex") };
  }
  return null;
}

export function resolveScratchRoot(conversationId, options) {
  return findScratchRoot(conversationId, options)?.dir ?? null;
}

function inside(base, path) {
  const localPath = relative(base, path);
  return localPath && localPath !== ".." && !localPath.startsWith(`..${sep}`) && !isAbsolute(localPath)
    ? localPath : null;
}

function localArtifact(thread, file) {
  const separators = sep === "\\" ? /[\\/]/ : "/";
  if (typeof file !== "string" || !file || file.includes("\0") || file.split(separators).includes("..")) return null;
  const path = resolve(thread.dir, file);
  return inside(thread.dir, path) ?? inside(thread.alias, path);
}

function checkedFile(thread, file) {
  const local = localArtifact(thread, file);
  if (!local) return null;

  const parts = local.split(sep);
  let path = thread.dir;
  for (const part of parts.slice(0, -1)) {
    path = join(path, part);
    if (!stat(path)?.isDirectory()) return null;
  }
  path = join(path, parts.at(-1));
  const info = stat(path);
  return info?.isFile() && info.nlink === 1 && canonicalPath(path) === path ? { path, info } : null;
}

function readCheckedText({ path, info }) {
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== info.dev || opened.ino !== info.ino) return null;
    return readFileSync(fd, "utf8");
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function readText(thread, file) {
  const checked = checkedFile(thread, file);
  return checked ? readCheckedText(checked) : null;
}

function sameFile(left, right) {
  return right && left.dev === right.dev && left.ino === right.ino && left.nlink === right.nlink &&
    left.mtimeMs === right.mtimeMs && left.ctimeMs === right.ctimeMs && left.size === right.size;
}

function evictFile(key) {
  const previous = artifactCache.get(key);
  if (previous) cachedBytes -= previous.info.size;
  artifactCache.delete(key);
}

function readCachedArtifact(thread, file, variant, decode) {
  // Revalidate the boundary even when returning a cached value.
  const checked = checkedFile(thread, file);
  if (!checked) return null;
  const { path, info } = checked;
  const key = variant + "\0" + path;
  const cached = artifactCache.get(key);
  if (cached && sameFile(info, cached.info)) {
    artifactCache.delete(key);
    artifactCache.set(key, cached);
    return cached.value;
  }
  evictFile(key);
  const text = readCheckedText(checked);
  if (text === null) return null;
  const value = decode(text);
  if (info.size <= CACHE_MAX_BYTES && sameFile(info, stat(path))) {
    artifactCache.set(key, { path, info, value });
    cachedBytes += info.size;
    while (cachedBytes > CACHE_MAX_BYTES || artifactCache.size > CACHE_MAX_FILES) {
      evictFile(artifactCache.keys().next().value);
    }
  }
  return value;
}

function parseObject(text) {
  if (!text) return null;
  try {
    const parsed = JSON.parse(text);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function parseEvents(text) {
  if (!text) return [];
  // The runner appends a newline in the same write as each event.
  return text.split("\n").slice(0, -1).map(parseObject).filter((event) => event?.schema === 1);
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

function artifactLabel(thread, file) {
  const local = localArtifact(thread, file);
  return local && !local.includes(sep) ? TURN_ARTIFACT.exec(local)?.[1] ?? null : null;
}

const FILE_FIELDS = ["requestFile", "eventsFile", "outputFile"];
const ARTIFACT_FIELDS = { "request.json": "requestFile", "events.jsonl": "eventsFile", "output.md": "outputFile" };

function artifactLabels(thread, record) {
  return FILE_FIELDS.map((field) => artifactLabel(thread, record[field])).filter(Boolean);
}

function attachArtifacts(thread, record, artifacts) {
  const nearby = artifacts.get(artifactLabels(thread, record)[0]);
  const runId = asText(record.runId);
  record.eventsFile ??= nearby?.eventsFile;
  record.history = readCachedArtifact(thread, record.eventsFile, "journal:" + (runId ?? ""),
    (text) => readHistory(parseEvents(text), runId)) ?? readHistory([], runId);
  const { started, finished, firstEvent } = record.history;
  record.requestFile ??= started?.requestFile ?? nearby?.requestFile;
  record.outputFile ??= finished?.outputFile ?? started?.outputFile ?? nearby?.outputFile;
  record.label = artifactLabels(thread, record)[0] ?? null;

  const request = checkedFile(thread, record.requestFile)?.info;
  const output = checkedFile(thread, record.outputFile)?.info;
  record.hasRequest = Boolean(request);
  record.hasOutputFile = Boolean(output);
  record.hasOutput = Boolean(output?.size);
  record.startedAt = started?.ts ?? record.startedAt ?? firstEvent?.ts ?? (request ?? output)?.mtime.toISOString();
  record.finishedAt = finished?.ts ?? record.finishedAt;
  if (!record.history.firstEvent && !record.isActive && output) record.finishedAt ??= output.mtime.toISOString();
  return record;
}

function turnRecords(thread, state, active) {
  const artifacts = new Map();
  for (const entry of directoryEntries(thread.dir)) {
    if (!entry.isFile()) continue;
    const match = TURN_ARTIFACT.exec(entry.name);
    if (!match) continue;
    if (!artifacts.has(match[1])) artifacts.set(match[1], {});
    artifacts.get(match[1])[ARTIFACT_FIELDS[match[2]]] = entry.name;
  }

  const records = (Array.isArray(state.turns) ? state.turns : [])
    .filter(isRecord).map((turn) => ({ ...turn, isActive: false }));
  if (active) {
    const index = records.findIndex((turn) => active.runId && turn.runId === active.runId);
    if (index < 0) records.push({ ...active, isActive: true });
    else records[index] = { ...records[index], ...active, isActive: true };
  }

  const coveredLabels = new Set();
  for (const record of records) {
    attachArtifacts(thread, record, artifacts);
    for (const label of artifactLabels(thread, record)) coveredLabels.add(label);
  }
  // Recover journals first so their request and reply paths can claim sibling artifacts.
  const discovered = [...artifacts].sort(([, a], [, b]) => Number(Boolean(b.eventsFile)) - Number(Boolean(a.eventsFile)));
  for (const [label, files] of discovered) {
    if (coveredLabels.has(label)) continue;
    const record = attachArtifacts(thread, { ...files, isActive: false }, artifacts);
    if (!record.hasRequest && !record.hasOutputFile && !record.history.firstEvent) continue;
    records.push(record);
    for (const artifact of artifactLabels(thread, record)) coveredLabels.add(artifact);
  }

  sortRecords(records);
  const stateOutput = localArtifact(thread, state.outputFile);
  const legacyOutput = !Array.isArray(state.turns) && stateOutput &&
    !discovered.some(([, files]) => checkedFile(thread, files.outputFile)) &&
    !records.some((record) => localArtifact(thread, record.outputFile) === stateOutput) &&
    checkedFile(thread, state.outputFile);
  if (legacyOutput) {
    const request = records.findLast((record) => record.hasRequest && !record.hasOutputFile &&
      !record.history.firstEvent && !record.isActive && timestamp(record.startedAt) <= legacyOutput.info.mtime.getTime());
    if (request) {
      request.outputFile = state.outputFile;
      attachArtifacts(thread, request, artifacts);
    } else {
      records.push(attachArtifacts(thread, { outputFile: state.outputFile, isActive: false }, artifacts));
    }
    sortRecords(records);
  }

  const keys = new Set();
  for (let index = records.length - 1; index >= 0; index--) {
    const record = records[index];
    const key = record.label ? "artifact:" + record.label
      : asText(record.runId) ?? record.history.firstEvent?.runId ?? "file:" + (localArtifact(thread, record.outputFile) ?? index);
    record.key = keys.has(key) ? "duplicate:" + index + ":" + key : key;
    keys.add(record.key);
  }
  return records;
}

function sortRecords(records) {
  const byArtifactNumber = records.every((record) => /^\d+$/.test(record.label ?? ""));
  records.sort(byArtifactNumber
    ? (a, b) => a.label.localeCompare(b.label, "en", { numeric: true })
    : (a, b) => timestamp(a.startedAt) - timestamp(b.startedAt));
}

function directoryEntries(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

function timestamp(value) {
  return Date.parse(asText(value)) || 0;
}

function findThread(root, name) {
  const thread = { dir: join(root.dir, name), alias: join(root.alias, name) };
  return stat(thread.dir)?.isDirectory() && canonicalPath(thread.dir) === thread.dir ? thread : null;
}

function ownerIsAlive(owner, pidIsAlive) {
  return [owner?.pid, owner?.childPid].some((pid) => Number.isInteger(pid) && pid > 0 && pidIsAlive(pid));
}

function threadSnapshot(root, name, { pidIsAlive = isPidAlive } = {}) {
  const thread = findThread(root, name);
  if (!thread) return null;
  const state = parseObject(readText(thread, "state.json"));
  const active = isRecord(state?.activeRun) ? state.activeRun : null;
  const records = turnRecords(thread, state ?? {}, active);
  if (!state && !records.length) return null;

  const latest = records.at(-1);
  const stateOutput = localArtifact(thread, state?.outputFile);
  const stateLabel = artifactLabel(thread, state?.outputFile);
  const current = active ? records.find((record) => record.isActive)
    : stateOutput ? records.findLast((record) => localArtifact(thread, record.outputFile) === stateOutput ||
      (stateLabel && record.label === stateLabel)) : latest;
  const activeAlive = Boolean(active && !current?.history.finished && ownerIsAlive(active, pidIsAlive));
  for (const record of records) {
    record.currentState = record === current ? state ?? {} : {};
    record.outcome = turnOutcome(record, activeAlive);
  }
  const persistedStatus = asText(state?.status);
  const outcome = (current ?? latest)?.outcome ?? {
    status: persistedStatus === "running" ? "interrupted" : persistedStatus ?? "pending",
    outcomeUnknown: persistedStatus === "running" || persistedStatus === "outcome_unknown",
  };
  const journalFinishedAt = current?.history.finished?.ts;
  const updatedAt = timestamp(journalFinishedAt) > timestamp(state?.updatedAt) ? journalFinishedAt
    : timestamp(state?.updatedAt) ? state.updatedAt
    : records.map((turn) => turn.finishedAt ?? turn.startedAt)
      .filter((value) => timestamp(value)).sort((a, b) => timestamp(b) - timestamp(a))[0] ?? null;
  return {
    thread, state: state ?? {}, current, records, activeAlive,
    summary: { name, ...outcome, turnCount: records.length, updatedAt, busy: threadIsBusy(thread, state ?? {}, pidIsAlive) },
  };
}

function turnOutcome(record, activeAlive) {
  const terminal = asText(record.history.finished?.status);
  if (terminal) return { status: terminal, outcomeUnknown: terminal === "outcome_unknown" };
  if (record.isActive && activeAlive) return { status: "running", outcomeUnknown: false };

  const status = asText(record.status) ?? asText(record.currentState.status);
  if (record.isActive || status === "running" || (!status && record.history.firstEvent)) {
    return { status: "interrupted", outcomeUnknown: true };
  }
  return { status: status ?? (record.hasOutput ? "completed" : "pending"), outcomeUnknown: status === "outcome_unknown" };
}

export function listThreads(conversationId, options) {
  const root = findScratchRoot(conversationId, options);
  if (!root) return [];
  return directoryEntries(root.dir)
    .filter((entry) => entry.isDirectory() && isValidThreadSlug(entry.name))
    .map((entry) => threadSnapshot(root, entry.name, options)?.summary)
    .filter(Boolean)
    .sort((a, b) =>
      Number(b.status === "running") - Number(a.status === "running") ||
      timestamp(b.updatedAt) - timestamp(a.updatedAt) || a.name.localeCompare(b.name));
}

function readHistory(events, runId) {
  const items = new Map();
  const errors = [];
  let started;
  let finished;
  let sessionId;
  let latestItem;
  let firstEvent;
  const journalRunId = asText(runId)
    ?? events.find((event) => event.type === "run.started" && typeof event.runId === "string")?.runId
    ?? events.find((event) => typeof event.runId === "string")?.runId;

  for (const event of events) {
    if (journalRunId === undefined || event.runId !== journalRunId) continue;
    firstEvent ??= event;
    switch (event.type) {
      case "run.started":
        started = event;
        break;
      case "run.finished":
        if (!asText(event.status) || event.status === "running" || event.status === "pending") break;
        finished = event;
        sessionId = asText(event.sessionId) ?? sessionId;
        break;
      case "session.bound":
        sessionId = asText(event.sessionId) ?? sessionId;
        break;
      case "item": {
        const key = asText(event.itemId) ?? Symbol();
        const item = { ...items.get(key), ...event };
        if (typeof item.outputPreview === "string") {
          item.outputPreview = item.outputPreview.slice(0, COMMAND_PREVIEW_LIMIT);
        }
        if (Array.isArray(item.changes)) {
          item.changes = item.changes.filter((change) => typeof change?.path === "string");
        }
        items.set(key, item);
        latestItem = item;
        break;
      }
      case "error":
        if (typeof event.message === "string") errors.push(event.message);
        break;
    }
  }
  return { firstEvent, started, finished, sessionId, activity: [...items.values()], latestItem, errors };
}

function readTurn({ thread, state, current }, record, index) {
  const { history, currentState, outcome } = record;
  const { firstEvent, started, finished } = history;
  const running = outcome.status === "running";
  const request = running ? parseObject(readText(thread, record.requestFile))
    : readCachedArtifact(thread, record.requestFile, "request", parseObject);
  const journalPrompt = asText(started?.prompt);
  const storedPrompt = journalPrompt === null || started?.promptTruncated
    ? asText(request?.prompt) ?? readText(thread, request?.promptFile ?? request?.prompt_file) : null;
  const prompt = started?.promptTruncated && storedPrompt?.startsWith(journalPrompt ?? "")
    ? storedPrompt : journalPrompt ?? storedPrompt ?? asText(record.promptPreview);
  const reply = running ? readText(thread, record.outputFile)
    : readCachedArtifact(thread, record.outputFile, "reply", (text) => text);
  const resultField = (field) => {
    if (finished && Object.hasOwn(finished, field)) return finished[field];
    return Object.hasOwn(record, field) ? record[field] : currentState[field];
  };
  const knownReplyReady = resultField("replyReady");

  return {
    key: record.key,
    turnIndex: index,
    runId: asText(record.runId) ?? asText(firstEvent?.runId),
    action: asText(started?.action ?? record.action ?? request?.action ?? currentState.action),
    mode: asText(started?.mode ?? record.mode ?? request?.mode ?? currentState.mode),
    model: asText(started?.model ?? record.model ?? request?.model ?? currentState.model),
    effort: asText(started?.effort ?? record.effort ?? request?.effort ?? currentState.effort),
    cwd: asText(started?.cwd ?? record.cwd ?? request?.cwd ?? currentState.cwd),
    reviewTarget: asText(started?.reviewTarget ?? request?.reviewTarget ?? request?.review_target),
    sessionId: history.sessionId ?? asText(record.sessionId) ?? asText(request?.session)
      ?? asText(record === current || !firstEvent ? state.sessionId : null),
    startedAt: asText(record.startedAt),
    finishedAt: asText(record.finishedAt),
    durationMs: resultField("durationMs") ?? null,
    exitCode: resultField("exitCode") ?? null,
    signal: asText(resultField("signal")),
    ...outcome,
    prompt,
    promptSource: asText(started?.promptSource) ?? asText(record.promptSource) ?? asText(request?.promptSource),
    promptTruncated: Boolean(started?.promptTruncated && prompt === journalPrompt),
    reply,
    turnCompleted: resultField("turnCompleted") ?? null,
    replyReady: typeof knownReplyReady === "boolean" ? knownReplyReady : outcome.status === "completed" && Boolean(reply),
    activity: history.activity,
    latestItem: history.latestItem ?? null,
    errors: history.errors,
    error: asText(resultField("error")),
    journalError: asText(record.journalError ?? currentState.journalError),
    usage: resultField("usage") ?? null,
    liveHistoryUnavailable: !firstEvent,
  };
}

export function readThread(conversationId, name, options = {}) {
  if (!isValidThreadSlug(name)) return null;
  const root = findScratchRoot(conversationId, options);
  const snapshot = root && threadSnapshot(root, name, options);
  if (!snapshot) return null;

  const { turnIndex } = options;
  const records = snapshot.records.flatMap((record, index) =>
    turnIndex === undefined || turnIndex === index ? [readTurn(snapshot, record, index)] : []);
  const latestTurn = records.at(-1);
  const sessionId = asText(snapshot.state.sessionId) ?? snapshot.current?.history.sessionId ?? null;
  const model = asText(snapshot.state.model) ?? latestTurn?.model ?? null;
  const effort = asText(snapshot.state.effort) ?? latestTurn?.effort ?? null;
  const cwd = asText(snapshot.state.cwd) ?? latestTurn?.cwd ?? null;
  const gitBranch = cwd ? readGitBranch(cwd) : null;
  const context = sessionId ? readSessionTelemetry(sessionId, options) : null;
  if (context && !context.contextWindow && model) {
    const modelInfo = readAvailableModels(options).find((item) => item.slug === model);
    if (modelInfo?.contextWindow) context.contextWindow = modelInfo.contextWindow;
  }
  const activeRun = isRecord(snapshot.state.activeRun) ? snapshot.state.activeRun : null;
  const { activeAlive } = snapshot;
  const transport = activeAlive ? asText(activeRun.transport) : asText(snapshot.state.transport);
  const activeRunId = activeAlive ? asText(activeRun.runId) : null;
  const activeMode = activeRunId
    ? asText(activeRun.mode ?? snapshot.current?.history.started?.mode ?? snapshot.state.mode)
    : null;
  const canSteer = Boolean(activeRunId && activeRun.transport === "app-server" && activeRun.canSteer && asText(activeRun.turnId));
  const canInterrupt = Boolean(activeRun?.canInterrupt === true && activeRunId);
  return {
    ...snapshot.summary,
    sessionId,
    model,
    effort,
    mode: asText(snapshot.state.mode),
    transport,
    cwd,
    cwdName: cwd ? basename(cwd) : null,
    gitBranch,
    context,
    activeRunId,
    activeMode,
    canResume: hasResumeState(snapshot.state),
    canSteer,
    canInterrupt,
    lastRunId: lastPersistedRunId(snapshot.state),
    queued: readQueuedItems(snapshot.thread),
    turns: records,
  };
}

function lastPersistedRunId(state) {
  return Array.isArray(state.turns) ? state.turns.at(-1)?.runId ?? null : null;
}

function hasResumeState(state) {
  const sessionId = asText(state?.sessionId);
  const cwd = asText(state?.cwd);
  if (!sessionId || SESSION_ID.exec(sessionId)?.[0] !== sessionId || !cwd || !isAbsolute(cwd)) return false;
  try {
    return statSync(cwd).isDirectory();
  } catch {
    return false;
  }
}

function lockIsBusy(thread, pidIsAlive) {
  const path = join(thread.dir, "state.json.lock");
  const info = stat(path);
  if (!info) return false;
  if (Date.now() - info.mtimeMs < LOCK_GRACE_MS) return true;
  // A stale regular lock is reclaimable by the runner. Avoid passing other file types to it.
  const lock = checkedFile(thread, "state.json.lock");
  if (!lock) return Boolean(stat(path));
  return ownerIsAlive(parseObject(readCheckedText(lock)), pidIsAlive);
}

function threadIsBusy(thread, state, pidIsAlive) {
  return launchingThreads.has(thread.dir) || ownerIsAlive(state.activeRun, pidIsAlive) || lockIsBusy(thread, pidIsAlive);
}

function discardRequest(path) {
  try {
    unlinkSync(path);
  } catch {
    // The request may already have been removed.
  }
}

const sendError = (status, code, error) => ({ status, ok: false, code, error });
const fullAccessUnconfirmed = () =>
  sendError(400, "full_access_unconfirmed", "Confirm full access before submitting this message.");

export function augmentRunnerPath(basePath = process.env.PATH ?? "", platform = process.platform, homeDir = homedir()) {
  if (platform === "win32") return basePath;
  const entries = typeof basePath === "string" ? basePath.split(":").filter(Boolean) : [];
  const seen = new Set(entries);
  const extras = [
    "/opt/homebrew/bin",
    "/usr/local/bin",
    join(homeDir, ".local", "bin"),
    join(homeDir, ".npm-global", "bin"),
    join(homeDir, ".volta", "bin"),
  ];
  for (const dir of extras) {
    if (seen.has(dir)) continue;
    try {
      if (statSync(dir).isDirectory()) {
        entries.push(dir);
        seen.add(dir);
      }
    } catch {
      // ignore missing standard dirs
    }
  }
  return entries.join(":");
}

export function canFindCodexCli(env = process.env, platform = process.platform) {
  const override = env.CODEX_RUNNER_BIN;
  if (typeof override === "string" && override.trim()) {
    try {
      return statSync(override.trim()).isFile();
    } catch {
      return false;
    }
  }
  const pathVal = platform === "win32" ? (env.PATH ?? env.Path ?? "") : (env.PATH ?? "");
  const dirs = pathVal.split(delimiter).map((d) => d.trim().replace(/^"(.*)"$/, "$1")).filter(Boolean);
  const names = platform === "win32" ? ["codex.exe", "codex.cmd"] : ["codex"];
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = join(dir, name);
      try {
        if (platform === "win32") {
          if (statSync(candidate).isFile()) return true;
        } else {
          accessSync(candidate, constants.X_OK);
          if (statSync(candidate).isFile()) return true;
        }
      } catch {
        // continue searching PATH
      }
    }
  }
  return false;
}

function waitForRunnerAcceptance(child, timeoutMs = 4000) {
  return new Promise((resolveOutcome, rejectOutcome) => {
    let settled = false;
    let outBuf = "";
    let errBuf = "";
    const cleanup = () => {
      clearTimeout(timer);
      child.stdout?.removeListener("data", onOut);
      child.stderr?.removeListener("data", onErr);
      child.removeListener("error", onError);
      child.removeListener("close", onClose);
      try { child.stdout?.destroy(); } catch {}
      try { child.stderr?.destroy(); } catch {}
    };
    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolveOutcome(outcome);
    };
    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectOutcome(err);
    };
    const onOut = (chunk) => {
      outBuf += String(chunk);
      if (outBuf.length > 8192) outBuf = outBuf.slice(-4096);
      if (/^\[codex-runner\] accepted\b/m.test(outBuf)) {
        finish({ accepted: true });
      }
    };
    const onErr = (chunk) => {
      if (errBuf.length < 4096) errBuf += String(chunk);
    };
    const onError = (err) => fail(err);
    const onClose = (code, signal) => finish({ accepted: false, code, signal, stderr: errBuf.trim() });
    const timer = setTimeout(() => finish({ accepted: true, timedOut: true }), timeoutMs);

    child.stdout?.on("data", onOut);
    child.stderr?.on("data", onErr);
    child.once("error", onError);
    child.once("close", onClose);
  });
}

export function readGitBranch(cwd) {
  if (typeof cwd !== "string" || !cwd || !isAbsolute(cwd)) return null;
  let dir = cwd;
  for (let depth = 0; depth < 12; depth++) {
    const dotGit = join(dir, ".git");
    const info = stat(dotGit);
    if (info) {
      let headPath = null;
      if (info.isDirectory()) {
        headPath = join(dotGit, "HEAD");
      } else if (info.isFile() && info.size > 0 && info.size < 4096) {
        try {
          const pointer = readFileSync(dotGit, "utf8").trim();
          const match = /^gitdir:\s*(.+)$/i.exec(pointer);
          if (match) headPath = join(resolve(dir, match[1].trim()), "HEAD");
        } catch {
          return null;
        }
      }
      if (headPath) {
        try {
          const headInfo = statSync(headPath);
          if (!headInfo.isFile() || headInfo.size > 4096) return null;
          const head = readFileSync(headPath, "utf8").trim();
          const refMatch = /^ref:\s*refs\/heads\/(.+)$/.exec(head);
          if (refMatch) return refMatch[1].trim();
          if (/^[0-9a-f]{7,40}$/i.test(head)) return head.slice(0, 7);
        } catch {
          return null;
        }
      }
      return null;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

function setBoundedCache(cache, key, value, limit) {
  cache.delete(key);
  cache.set(key, value);
  while (cache.size > limit) cache.delete(cache.keys().next().value);
}

function checkedRolloutFile(baseDir, filePath) {
  const canonicalBase = canonicalPath(baseDir);
  if (!canonicalBase || !inside(canonicalBase, filePath)) return null;
  const info = stat(filePath);
  if (!info?.isFile() || info.nlink !== 1 || canonicalPath(filePath) !== filePath) return null;
  return { path: filePath, info };
}

function findRolloutInDir(baseDir, suffix, depth = 0) {
  if (depth > 4) return null;
  const entries = directoryEntries(baseDir).sort((a, b) => b.name.localeCompare(a.name));
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const full = join(baseDir, entry.name);
    if (entry.isFile() && entry.name.endsWith(suffix)) {
      const checked = checkedRolloutFile(baseDir, full);
      if (checked) return checked;
    }
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
    const found = findRolloutInDir(join(baseDir, entry.name), suffix, depth + 1);
    if (found) return found;
  }
  return null;
}

function locateRolloutFile(codexHome, sessionId) {
  const roots = [join(codexHome, "sessions"), join(codexHome, "archived_sessions")];
  const cacheKey = codexHome + "\0" + sessionId;
  const cached = rolloutPathCache.get(cacheKey);
  if (cached) {
    for (const root of roots) {
      const checked = checkedRolloutFile(root, cached);
      if (checked) return checked;
    }
    rolloutPathCache.delete(cacheKey);
  }
  const suffix = `-${sessionId}.jsonl`;
  for (const root of roots) {
    if (!stat(root)?.isDirectory()) continue;
    const canonicalRoot = canonicalPath(root);
    if (!canonicalRoot) continue;
    const found = findRolloutInDir(canonicalRoot, suffix, 0);
    if (found && inside(canonicalRoot, found.path)) {
      setBoundedCache(rolloutPathCache, cacheKey, found.path, ROLLOUT_CACHE_LIMIT);
      return found;
    }
  }
  return null;
}

function sanitizeRateWindow(win) {
  if (!isRecord(win)) return null;
  const usedPercent = typeof win.used_percent === "number" && Number.isFinite(win.used_percent)
    ? Math.max(0, Math.min(100, Math.round(win.used_percent * 10) / 10)) : null;
  const windowMinutes = asNonNegInt(win.window_minutes);
  const resetsAt = asNonNegInt(win.resets_at);
  if (usedPercent === null && windowMinutes === null) return null;
  return { usedPercent, windowMinutes, resetsAt };
}

function parseTokenCountPayload(payload) {
  if (!isRecord(payload) || payload.type !== "token_count" || !isRecord(payload.info)) return null;
  const info = payload.info;
  const last = isRecord(info.last_token_usage) ? info.last_token_usage : null;
  if (!last) return null;
  const inputTokens = asNonNegInt(last.input_tokens);
  const cachedInputTokens = asNonNegInt(last.cached_input_tokens);
  const outputTokens = asNonNegInt(last.output_tokens);
  const reasoningTokens = asNonNegInt(last.reasoning_output_tokens);
  const totalTokens = asNonNegInt(last.total_tokens) ??
    (inputTokens !== null ? inputTokens + (outputTokens ?? 0) : null);
  if (totalTokens === null) return null;
  const contextWindow = asNonNegInt(info.model_context_window);
  const totalRaw = isRecord(info.total_token_usage) ? info.total_token_usage : null;
  const totalUsage = totalRaw ? {
    inputTokens: asNonNegInt(totalRaw.input_tokens),
    cachedInputTokens: asNonNegInt(totalRaw.cached_input_tokens),
    outputTokens: asNonNegInt(totalRaw.output_tokens),
    reasoningTokens: asNonNegInt(totalRaw.reasoning_output_tokens),
    totalTokens: asNonNegInt(totalRaw.total_tokens),
  } : null;
  const limitsRaw = isRecord(payload.rate_limits) ? payload.rate_limits : null;
  const primary = sanitizeRateWindow(limitsRaw?.primary);
  const secondary = sanitizeRateWindow(limitsRaw?.secondary);
  const rateLimits = primary || secondary ? { primary, secondary } : null;
  return {
    usedTokens: totalTokens,
    inputTokens,
    cachedInputTokens,
    outputTokens,
    reasoningTokens,
    contextWindow,
    totalUsage,
    rateLimits,
  };
}

function extractLatestTokenCount(fd, fileSize) {
  for (const windowSize of ROLLOUT_TAIL_WINDOWS) {
    const readLen = Math.min(fileSize, windowSize);
    if (readLen <= 0) return null;
    const offset = fileSize - readLen;
    const buf = Buffer.allocUnsafe(readLen);
    let totalRead = 0;
    while (totalRead < readLen) {
      const bytes = readSync(fd, buf, totalRead, readLen - totalRead, offset + totalRead);
      if (bytes <= 0) break;
      totalRead += bytes;
    }
    const text = buf.subarray(0, totalRead).toString("utf8");
    const lines = text.split("\n");
    const startIdx = offset > 0 ? 1 : 0;
    for (let i = lines.length - 1; i >= startIdx; i--) {
      const raw = lines[i];
      if (!raw || !raw.includes('"token_count"')) continue;
      const obj = parseObject(raw);
      if (obj?.type !== "event_msg") continue;
      const parsed = parseTokenCountPayload(obj.payload);
      if (parsed) return parsed;
    }
    if (offset === 0) break;
  }
  return null;
}

export function readSessionTelemetry(sessionId, options = {}) {
  if (typeof sessionId !== "string" || SESSION_ID.exec(sessionId)?.[0] !== sessionId) return null;
  const codexHome = options.codexHome !== undefined
    ? options.codexHome
    : (process.env.CODEX_HOME || join(homedir(), ".codex"));
  if (typeof codexHome !== "string" || !codexHome) return null;
  const found = locateRolloutFile(codexHome, sessionId);
  if (!found) return null;

  const cached = telemetryCache.get(found.path);
  if (cached && sameFile(found.info, cached.info)) {
    setBoundedCache(telemetryCache, found.path, cached, ROLLOUT_CACHE_LIMIT);
    return cached.value ? { ...cached.value } : null;
  }

  let fd;
  try {
    fd = openSync(found.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== found.info.dev || opened.ino !== found.info.ino) {
      return null;
    }
    const value = extractLatestTokenCount(fd, opened.size);
    if (sameFile(found.info, stat(found.path))) {
      setBoundedCache(telemetryCache, found.path, { info: found.info, value }, ROLLOUT_CACHE_LIMIT);
    }
    return value ? { ...value } : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function readAvailableModels(options = {}) {
  const codexHome = options.codexHome !== undefined
    ? options.codexHome
    : (process.env.CODEX_HOME || join(homedir(), ".codex"));
  const cachePath = options.modelsCachePath ??
    (typeof codexHome === "string" && codexHome ? join(codexHome, "models_cache.json") : "");
  try {
    if (!cachePath) throw new Error("no models cache path");
    const parsed = parseObject(readFileSync(cachePath, "utf8"));
    const list = Array.isArray(parsed?.models) ? parsed.models : [];
    const seen = new Set();
    const models = [];
    for (const item of list) {
      if (!isRecord(item) || item.visibility !== "list") continue;
      const slug = asText(item.slug);
      if (!slug || !MODEL_SLUG.test(slug) || seen.has(slug)) continue;
      seen.add(slug);
      const rawEfforts = Array.isArray(item.supported_reasoning_levels)
        ? item.supported_reasoning_levels.map((level) => asText(level?.effort)).filter((e) => e && SEND_EFFORTS.has(e))
        : [];
      const rawWin = asNonNegInt(item.context_window);
      const effPct = asNonNegInt(item.effective_context_window_percent);
      const contextWindow = rawWin && effPct && effPct > 0 && effPct <= 100
        ? Math.round((rawWin * effPct) / 100)
        : rawWin;
      models.push({
        slug,
        label: asText(item.display_name) || slug,
        efforts: rawEfforts.length ? rawEfforts : ["low", "medium", "high", "xhigh", "max", "ultra"],
        ...(contextWindow ? { contextWindow } : {}),
      });
    }
    if (models.length) return models;
  } catch {
    // Fall back to static defaults when models_cache.json is missing or unreadable.
  }
  return DEFAULT_MODELS.map((m) => ({ ...m, efforts: [...m.efforts] }));
}

export async function sendToThread(conversationId, threadName, payload, options = {}) {
  if (!isValidConversationId(conversationId) || !isValidThreadSlug(threadName)) {
    return sendError(400, "invalid_input", "A valid conversation and thread are required.");
  }
  const { prompt, mode, model, effort, expectedLastRunId, fullAccessConfirmed } = isRecord(payload) ? { ...payload } : {};
  if (typeof prompt !== "string" || !prompt.trim() || Buffer.byteLength(prompt, "utf8") > MAX_PROMPT_BYTES) {
    return sendError(400, "invalid_input", "Enter a message of up to 256 KiB.");
  }
  if (!SEND_MODES.has(mode)) return sendError(400, "invalid_input", "Select a valid execution mode.");
  if (mode === FULL_ACCESS_MODE && fullAccessConfirmed !== true) return fullAccessUnconfirmed();
  if (model !== undefined && (typeof model !== "string" || !MODEL_SLUG.test(model))) {
    return sendError(400, "invalid_input", "Select a valid Codex model.");
  }
  if (effort !== undefined && !SEND_EFFORTS.has(effort)) {
    return sendError(400, "invalid_input", "Select a valid reasoning effort.");
  }
  if (expectedLastRunId !== undefined && expectedLastRunId !== null &&
    (typeof expectedLastRunId !== "string" || !expectedLastRunId.trim() || expectedLastRunId.length > 128)) {
    return sendError(400, "invalid_input", "Invalid last run ID.");
  }

  const root = findScratchRoot(conversationId, options);
  const thread = root && findThread(root, threadName);
  if (!thread) return sendError(404, "not_found", "Codex thread was not found.");
  const state = parseObject(readText(thread, "state.json"));
  if (!hasResumeState(state)) return sendError(400, "unbound", "Thread has no active Codex session to resume.");

  const {
    pidIsAlive = isPidAlive,
    spawnFn = spawn,
    runnerPath = defaultRunnerPath,
    checkCodex = spawnFn === spawn,
    acceptTimeoutMs = 4000,
  } = options;
  if (threadIsBusy(thread, state, pidIsAlive)) {
    return sendError(409, "busy", "Codex is currently running on this thread.");
  }
  if (expectedLastRunId !== undefined && lastPersistedRunId(state) !== expectedLastRunId) {
    return sendError(409, "stale", "Newer turn detected. Thread refreshed; review before sending.");
  }
  const runner = canonicalPath(runnerPath);
  if (!runner || !stat(runner)?.isFile()) {
    return sendError(500, "runner_unavailable", "The Codex runner is unavailable.");
  }

  const env = { ...process.env, PATH: augmentRunnerPath(process.env.PATH), ELECTRON_RUN_AS_NODE: "1" };
  if (options.trustedAuthDir) env.CODEX_RUNNER_TRUSTED_AUTH_DIR = resolve(options.trustedAuthDir);
  delete env.NODE_OPTIONS;
  delete env.ANTIGRAVITY_SIDECAR_UI_TOKEN;
  delete env.ANTIGRAVITY_CSRF_TOKEN;

  if (checkCodex && !canFindCodexCli(env)) {
    return sendError(503, "codex_unavailable", "Codex CLI was not found on PATH. Install @openai/codex or set CODEX_RUNNER_BIN.");
  }

  const stem = "turn-" + Date.now() + "-u-" + randomBytes(4).toString("hex");
  const stateFile = join(thread.dir, "state.json");
  const requestFile = join(thread.dir, stem + "-request.json");
  const outputFile = join(thread.dir, stem + "-output.md");
  const eventsFile = join(thread.dir, stem + "-events.jsonl");
  const request = {
    action: "resume", mode, promptSource: "panel_user",
    ...(model !== undefined ? { model } : {}),
    ...(effort !== undefined ? { effort } : {}),
    ...(expectedLastRunId !== undefined ? { expectedLastRunId } : {}),
    ...(state.skipGitRepoCheck === true ? { skipGitRepoCheck: true } : {}),
    stateFile, outputFile, eventsFile, prompt,
  };
  if (!writeAtomicJson(requestFile, request)) {
    return sendError(500, "write_failed", "Could not save your Codex message.");
  }

  const launch = Symbol();
  launchingThreads.set(thread.dir, launch);
  const releaseLaunch = () => {
    if (launchingThreads.get(thread.dir) === launch) launchingThreads.delete(thread.dir);
  };
  try {
    const child = spawnFn(process.execPath, [runner, "--request-file", requestFile], {
      cwd: state.cwd, detached: true, stdio: ["ignore", "pipe", "pipe"], windowsHide: true, env,
    });
    if (child instanceof ChildProcess) {
      let accepted = false;
      child.once("close", () => {
        releaseLaunch();
        if (!options.disableAutoDispatch) {
          setImmediate(() => {
            if (accepted) void dispatchOldestQueued(conversationId, threadName, options, "completed");
          });
        }
      });
      const outcome = await waitForRunnerAcceptance(child, acceptTimeoutMs);
      accepted = outcome.accepted;
      if (!outcome.accepted) {
        releaseLaunch();
        discardRequest(requestFile);
        if (outcome.code === 3) {
          return sendError(409, "stale", "Newer turn detected. Thread refreshed; review before sending.");
        }
        if (/already active|lock/i.test(outcome.stderr || "")) {
          return sendError(409, "busy", "Codex is currently running on this thread.");
        }
        return sendError(500, "runner_failed", outcome.stderr || "Codex runner exited before starting the turn.");
      }
    } else {
      releaseLaunch();
    }
    child.unref();
  } catch {
    releaseLaunch();
    discardRequest(requestFile);
    return sendError(500, "spawn_failed", "Could not start the Codex runner.");
  }
  return { status: 200, ok: true, stem, requestFile, outputFile, eventsFile };
}

function ensurePrivateSubdir(thread, subName) {
  const dir = join(thread.dir, subName);
  const existing = stat(dir);
  if (existing) {
    return existing.isDirectory() && canonicalPath(dir) === dir ? dir : null;
  }
  try {
    mkdirSync(dir, { mode: 0o700 });
  } catch (err) {
    if (err?.code !== "EEXIST") return null;
  }
  return stat(dir)?.isDirectory() && canonicalPath(dir) === dir ? dir : null;
}

function writeAtomicJson(filePath, payload) {
  const tmpPath = join(dirname(filePath), `.tmp-${process.pid}-${randomBytes(6).toString("hex")}.json`);
  let created = false;
  try {
    const fd = openSync(tmpPath, "wx", 0o600);
    created = true;
    try {
      writeFileSync(fd, JSON.stringify(payload) + "\n", "utf8");
    } finally {
      closeSync(fd);
    }
    renameSync(tmpPath, filePath);
    return true;
  } catch {
    if (created) discardRequest(tmpPath);
    return false;
  }
}

function queueFileNames(thread) {
  const queueDir = join(thread.dir, "queue");
  const info = stat(queueDir);
  if (!info?.isDirectory() || canonicalPath(queueDir) !== queueDir) return [];
  return directoryEntries(queueDir).filter((entry) => entry.isFile()).map((entry) => entry.name);
}

const isQueuedFile = (name) => name.endsWith(".json") && QUEUE_ID_RE.test(name.slice(0, -5));

function readQueuedItems(thread) {
  const items = [];
  for (const name of queueFileNames(thread).filter(isQueuedFile).sort()) {
    const id = name.slice(0, -5);
    const parsed = parseObject(readText(thread, join("queue", name)));
    if (!parsed || typeof parsed.prompt !== "string" || !parsed.prompt.trim()) continue;
    items.push({
      id,
      prompt: parsed.prompt,
      mode: asText(parsed.mode) ?? "auto-review",
      model: asText(parsed.model),
      effort: asText(parsed.effort),
      promptSource: asText(parsed.promptSource) ?? "panel_user",
      createdAt: asText(parsed.createdAt),
    });
  }
  return items;
}

async function waitForControlAck(thread, id, timeoutMs = CONTROL_ACK_TIMEOUT_MS) {
  const rel = join("control", `ack-${id}.json`);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    const checked = checkedFile(thread, rel);
    if (checked) {
      const parsed = parseObject(readCheckedText(checked));
      discardRequest(checked.path);
      if (parsed) return parsed;
    }
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  return null;
}

function controlTimeout(file, id, action, message) {
  try {
    // An atomic unlink distinguishes a pending inbox file from one the runner already consumed.
    unlinkSync(file);
  } catch (error) {
    if (error.code === "ENOENT") {
      return {
        ...sendError(504, action + "_uncertain", "Operation was delivered to Codex but timed out waiting for confirmation."),
        uncertain: true, id,
      };
    }
  }
  return sendError(409, action + "_timeout", message);
}

function validRunId(value) {
  return typeof value === "string" && Boolean(value.trim());
}

const invalidRunId = () => sendError(400, "invalid_input", "A valid expected run ID is required.");
const runChanged = () => sendError(409, "run_changed", "Active run changed; refresh and retry.");

export async function steerThread(conversationId, threadName, payload, options = {}) {
  if (!isValidConversationId(conversationId) || !isValidThreadSlug(threadName)) {
    return sendError(400, "invalid_input", "A valid conversation and thread are required.");
  }
  const { prompt, expectedRunId } = isRecord(payload) ? payload : {};
  if (typeof prompt !== "string" || !prompt.trim() || Buffer.byteLength(prompt, "utf8") > MAX_PROMPT_BYTES) {
    return sendError(400, "invalid_input", "Enter a message of up to 256 KiB.");
  }
  if ((options.requireExpectedRunId || expectedRunId !== undefined) && !validRunId(expectedRunId)) return invalidRunId();
  const root = findScratchRoot(conversationId, options);
  const thread = root && findThread(root, threadName);
  if (!thread) return sendError(404, "not_found", "Codex thread was not found.");
  const state = parseObject(readText(thread, "state.json"));
  const active = isRecord(state?.activeRun) ? state.activeRun : null;
  const pidIsAlive = options.pidIsAlive ?? isPidAlive;
  if (expectedRunId !== undefined && active?.runId !== expectedRunId) return runChanged();
  if (!active || !asText(active.runId) || !ownerIsAlive(active, pidIsAlive)) {
    return sendError(409, "not_running", "Codex is not currently running on this thread.");
  }
  if (active.transport !== "app-server" || !active.canSteer || !asText(active.turnId)) {
    return sendError(409, "steer_unsupported", "Active turn cannot be steered mid-turn; queue or stop instead.");
  }
  const controlDir = ensurePrivateSubdir(thread, "control");
  if (!controlDir) return sendError(500, "control_unavailable", "Control directory is unavailable.");

  const id = `${Date.now()}-${randomBytes(4).toString("hex")}`;
  const steerFile = join(controlDir, `steer-${id}.json`);
  if (!writeAtomicJson(steerFile, {
    id,
    runId: active.runId,
    prompt,
    promptSource: "panel_user",
    createdAt: new Date().toISOString(),
  })) {
    return sendError(500, "write_failed", "Could not deliver your steer message.");
  }

  const ack = await waitForControlAck(thread, id, options.ackTimeoutMs ?? CONTROL_ACK_TIMEOUT_MS);
  if (!ack) {
    return controlTimeout(steerFile, id, "steer", "Active Codex runner did not acknowledge the steer message.");
  }
  if (!ack.ok) {
    return sendError(409, asText(ack.code) ?? "steer_failed", asText(ack.error) ?? "Could not steer the active turn.");
  }
  return { status: 200, ok: true, id, turnId: asText(ack.turnId) ?? asText(active.turnId) };
}

export async function interruptThread(conversationId, threadName, options = {}) {
  if (!isValidConversationId(conversationId) || !isValidThreadSlug(threadName)) {
    return sendError(400, "invalid_input", "A valid conversation and thread are required.");
  }
  const { expectedRunId, requireExpectedRunId } = options;
  if ((requireExpectedRunId || expectedRunId !== undefined) && !validRunId(expectedRunId)) return invalidRunId();
  const root = findScratchRoot(conversationId, options);
  const thread = root && findThread(root, threadName);
  if (!thread) return sendError(404, "not_found", "Codex thread was not found.");
  const state = parseObject(readText(thread, "state.json"));
  const active = isRecord(state?.activeRun) ? state.activeRun : null;
  const pidIsAlive = options.pidIsAlive ?? isPidAlive;
  if (expectedRunId !== undefined && active?.runId !== expectedRunId) return runChanged();
  if (!active || !asText(active.runId) || !ownerIsAlive(active, pidIsAlive)) {
    return sendError(409, "not_running", "Codex is not currently running on this thread.");
  }
  if (active.canInterrupt !== true) {
    return sendError(409, "interrupt_unsupported", "Active Codex run does not support graceful interruption.");
  }
  const controlDir = ensurePrivateSubdir(thread, "control");
  if (!controlDir) return sendError(500, "control_unavailable", "Control directory is unavailable.");

  const id = `${Date.now()}-${randomBytes(4).toString("hex")}`;
  const interruptFile = join(controlDir, `interrupt-${id}.json`);
  if (!writeAtomicJson(interruptFile, {
    id,
    runId: active.runId,
    createdAt: new Date().toISOString(),
  })) {
    return sendError(500, "write_failed", "Could not send interrupt signal.");
  }

  const ack = await waitForControlAck(thread, id, options.ackTimeoutMs ?? INTERRUPT_ACK_TIMEOUT_MS);
  if (!ack) {
    return controlTimeout(interruptFile, id, "interrupt", "Active Codex runner did not acknowledge the interrupt request.");
  }
  if (!ack.ok) {
    return sendError(409, asText(ack.code) ?? "interrupt_failed", asText(ack.error) ?? "Could not interrupt the active turn.");
  }
  return { status: 200, ok: true, id };
}

const sha256 = (value) => createHash("sha256").update(value).digest("hex");

function trustedAuthPath(thread, id, options, create = false) {
  const dir = options.trustedAuthDir || process.env.CODEX_RUNNER_TRUSTED_AUTH_DIR ||
    join(homedir(), ".gemini", "config", "plugin-data", "codex-as-subagent", "full-access-queue");
  if (create) {
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    } catch {
      return null;
    }
  }
  if (!stat(dir)?.isDirectory()) return null;
  const canonicalDir = canonicalPath(dir);
  return canonicalDir && join(canonicalDir, sha256(`${thread.dir}:${id}`) + ".json");
}

function clearQueuedAuthorization(thread, id, options) {
  const path = trustedAuthPath(thread, id, options);
  if (path) discardRequest(path);
}

function hasQueuedAuthorization(thread, id, item, options) {
  const path = trustedAuthPath(thread, id, options);
  const info = path && stat(path);
  if (!info?.isFile() || info.nlink !== 1 || canonicalPath(path) !== path) return false;
  const auth = parseObject(readCheckedText({ path, info }));
  return Boolean(auth && item.id === id && auth.id === id && auth.threadDir === thread.dir && auth.mode === FULL_ACCESS_MODE &&
    auth.promptSha256 === sha256(item.prompt) && auth.createdAt === item.createdAt && Date.parse(auth.expiresAt) > Date.now());
}

async function dispatchOldestQueued(conversationId, threadName, options, requiredStatus) {
  const root = findScratchRoot(conversationId, options);
  const thread = root && findThread(root, threadName);
  if (!thread) return null;
  const state = parseObject(readText(thread, "state.json"));
  const pidIsAlive = options.pidIsAlive ?? isPidAlive;
  if (!hasResumeState(state) || (requiredStatus && state.status !== requiredStatus) || threadIsBusy(thread, state, pidIsAlive)) {
    return null;
  }

  const names = queueFileNames(thread);
  // A runner may have handed the previous item to a child that has yet to acquire the run lock.
  if (names.some((name) => name.startsWith(QUEUE_CLAIM_PREFIX) && isQueuedFile(name.slice(QUEUE_CLAIM_PREFIX.length)))) {
    return null;
  }
  const [name] = names.filter(isQueuedFile).sort();
  if (!name) return null;
  const queueFile = checkedFile(thread, join("queue", name));
  if (!queueFile) return null;
  const id = name.slice(0, -5);
  const claimed = join("queue", QUEUE_CLAIM_PREFIX + name);
  const claimedPath = join(thread.dir, claimed);
  try {
    renameSync(queueFile.path, claimedPath);
  } catch {
    return null;
  }

  let started = false;
  try {
    const item = parseObject(readText(thread, claimed));
    if (!item || typeof item.prompt !== "string" || !item.prompt.trim()) return null;
    const result = await sendToThread(conversationId, threadName, {
      prompt: item.prompt,
      mode: SEND_MODES.has(item.mode) ? item.mode : "auto-review",
      model: asText(item.model) ?? undefined,
      effort: asText(item.effort) ?? undefined,
      expectedLastRunId: lastPersistedRunId(state),
      fullAccessConfirmed: item.mode === FULL_ACCESS_MODE && hasQueuedAuthorization(thread, id, item, options),
    }, options);
    started = result.ok;
    return started ? id : null;
  } finally {
    if (started) {
      discardRequest(claimedPath);
      clearQueuedAuthorization(thread, id, options);
    } else {
      try {
        renameSync(claimedPath, queueFile.path);
      } catch {
        // The thread may have been removed while the runner was starting.
      }
    }
  }
}

export async function enqueueThreadMessage(conversationId, threadName, payload, options = {}) {
  if (!isValidConversationId(conversationId) || !isValidThreadSlug(threadName)) {
    return sendError(400, "invalid_input", "A valid conversation and thread are required.");
  }
  const { prompt, mode, model, effort, fullAccessConfirmed } = isRecord(payload) ? { ...payload } : {};
  if (typeof prompt !== "string" || !prompt.trim() || Buffer.byteLength(prompt, "utf8") > MAX_PROMPT_BYTES) {
    return sendError(400, "invalid_input", "Enter a message of up to 256 KiB.");
  }
  if (!SEND_MODES.has(mode)) return sendError(400, "invalid_input", "Select a valid execution mode.");
  if (mode === FULL_ACCESS_MODE && fullAccessConfirmed !== true) return fullAccessUnconfirmed();
  if (model !== undefined && (typeof model !== "string" || !MODEL_SLUG.test(model))) {
    return sendError(400, "invalid_input", "Select a valid Codex model.");
  }
  if (effort !== undefined && !SEND_EFFORTS.has(effort)) {
    return sendError(400, "invalid_input", "Select a valid reasoning effort.");
  }

  const root = findScratchRoot(conversationId, options);
  const thread = root && findThread(root, threadName);
  if (!thread) return sendError(404, "not_found", "Codex thread was not found.");
  const state = parseObject(readText(thread, "state.json"));
  const pidIsAlive = options.pidIsAlive ?? isPidAlive;
  const busy = Boolean(state && threadIsBusy(thread, state, pidIsAlive));
  if (!busy && !hasResumeState(state)) {
    return sendError(400, "unbound", "Thread has no active Codex session to resume.");
  }
  const existingQueue = readQueuedItems(thread);
  if (existingQueue.length >= MAX_QUEUED_ITEMS) {
    return sendError(409, "queue_full", `At most ${MAX_QUEUED_ITEMS} queued messages are allowed per thread.`);
  }

  const queueDir = ensurePrivateSubdir(thread, "queue");
  if (!queueDir) return sendError(500, "queue_unavailable", "Queue directory is unavailable.");

  lastQueueTs = Math.max(Date.now(), lastQueueTs + 1);
  const id = `q-${lastQueueTs}-${randomBytes(4).toString("hex")}`;
  const item = {
    id,
    prompt,
    mode,
    ...(model !== undefined ? { model } : {}),
    ...(effort !== undefined ? { effort } : {}),
    promptSource: "panel_user",
    createdAt: new Date().toISOString(),
  };
  let authPath;
  if (mode === FULL_ACCESS_MODE) {
    authPath = trustedAuthPath(thread, id, options, true);
    if (!authPath || !writeAtomicJson(authPath, {
      id, threadDir: thread.dir, mode, promptSha256: sha256(prompt), createdAt: item.createdAt,
      expiresAt: new Date(Date.now() + FULL_ACCESS_AUTH_TTL_MS).toISOString(),
    })) {
      return sendError(500, "write_failed", "Could not authorize full access for the queued message.");
    }
  }
  const queueFile = join(queueDir, `${id}.json`);
  if (!writeAtomicJson(queueFile, item)) {
    if (authPath) discardRequest(authPath);
    return sendError(500, "write_failed", "Could not queue your Codex message.");
  }

  const dispatchedId = options.disableAutoDispatch ? null : await dispatchOldestQueued(conversationId, threadName, options);
  return { status: 200, ok: true, dispatched: dispatchedId === id, item };
}

export function removeQueuedMessage(conversationId, threadName, payload, options = {}) {
  if (!isValidConversationId(conversationId) || !isValidThreadSlug(threadName)) {
    return sendError(400, "invalid_input", "A valid conversation and thread are required.");
  }
  const id = isRecord(payload) ? asText(payload.id) : null;
  if (!id || !QUEUE_ID_RE.test(id)) {
    return sendError(400, "invalid_input", "Invalid queued message ID.");
  }
  const root = findScratchRoot(conversationId, options);
  const thread = root && findThread(root, threadName);
  if (!thread) return sendError(404, "not_found", "Codex thread was not found.");
  const checked = checkedFile(thread, join("queue", `${id}.json`));
  if (!checked) return sendError(404, "not_found", "Queued message was already sent or removed.");
  try {
    unlinkSync(checked.path);
  } catch {
    return sendError(404, "not_found", "Queued message was already sent or removed.");
  }
  clearQueuedAuthorization(thread, id, options);
  return { status: 200, ok: true, id };
}

export function deleteThread(conversationId, threadName, options = {}) {
  if (!isValidConversationId(conversationId) || !isValidThreadSlug(threadName)) {
    return sendError(400, "invalid_input", "A valid conversation and thread are required.");
  }
  const root = findScratchRoot(conversationId, options);
  const thread = root && findThread(root, threadName);
  if (!thread || !stat(thread.dir)?.isDirectory() || canonicalPath(thread.dir) !== thread.dir || dirname(thread.dir) !== root.dir) {
    return sendError(404, "not_found", "Codex thread was not found.");
  }
  const state = parseObject(readText(thread, "state.json")) ?? {};
  if (threadIsBusy(thread, state, options.pidIsAlive ?? isPidAlive)) {
    return sendError(409, "busy", "Thread is currently running. Stop it before closing.");
  }
  for (const name of queueFileNames(thread)) {
    const unclaimed = name.startsWith(QUEUE_CLAIM_PREFIX) ? name.slice(QUEUE_CLAIM_PREFIX.length) : name;
    if (isQueuedFile(unclaimed)) clearQueuedAuthorization(thread, unclaimed.slice(0, -5), options);
  }
  try {
    rmSync(thread.dir, { recursive: true, force: false });
  } catch (error) {
    if (error.code === "ENOENT") return sendError(404, "not_found", "Codex thread was not found.");
    return sendError(500, "delete_failed", "Could not delete the Codex thread.");
  }
  for (const [key, { path }] of artifactCache) {
    if (path === thread.dir || path.startsWith(thread.dir + sep)) evictFile(key);
  }
  return { status: 200, ok: true, thread: threadName };
}

export function registerAssetRoutes(app, Response, dir) {
  const vendorDir = join(dir, "vendor", "katex");
  const fontsDir = join(vendorDir, "fonts");
  const cacheHeaders = { "Cache-Control": "public, max-age=86400" };
  const registerFile = (route, filePath, contentType) => {
    if (!stat(filePath)?.isFile()) return;
    let cached = null;
    app.page(route, () => {
      cached ??= readFileSync(filePath);
      return new Response(cached, { contentType, headers: cacheHeaders });
    });
  };
  registerFile("/vendor/katex/katex.min.css", join(vendorDir, "katex.min.css"), "text/css; charset=utf-8");
  registerFile("/vendor/katex/katex.min.js", join(vendorDir, "katex.min.js"), "application/javascript; charset=utf-8");
  for (const entry of directoryEntries(fontsDir)) {
    if (!entry.isFile() || !entry.name.endsWith(".woff2")) continue;
    registerFile("/vendor/katex/fonts/" + entry.name, join(fontsDir, entry.name), "font/woff2");
  }
}

export function registerViewerRoutes(app, options) {
  app.api("/api/threads", (data) => ({
    threads: listThreads(data.conversationId, options),
    models: readAvailableModels(options),
  }), "POST");
  app.api("/api/thread", (data) => {
    const { turnIndex } = data;
    if (turnIndex !== undefined && (!Number.isSafeInteger(turnIndex) || turnIndex < 0)) {
      return { thread: null };
    }
    return { thread: readThread(data.conversationId, data.thread, { ...options, turnIndex }) };
  }, "POST");
}

export function registerSendRoute(app, Response, options) {
  app.api("/api/send", async (data) => {
    const { conversationId, thread, ...payload } = { ...data };
    const { status, ...body } = await sendToThread(conversationId, thread, payload, options);
    return new Response(JSON.stringify(body), { status, contentType: "application/json" });
  }, "POST");
}

export function registerControlRoutes(app, Response, options) {
  app.api("/api/steer", async (data) => {
    const { conversationId, thread, ...payload } = { ...data };
    const { status, ...body } = await steerThread(conversationId, thread, payload, { ...options, requireExpectedRunId: true });
    return new Response(JSON.stringify(body), { status, contentType: "application/json" });
  }, "POST");
  app.api("/api/interrupt", async (data) => {
    const { conversationId, thread, expectedRunId } = { ...data };
    const { status, ...body } = await interruptThread(conversationId, thread, { ...options, expectedRunId, requireExpectedRunId: true });
    return new Response(JSON.stringify(body), { status, contentType: "application/json" });
  }, "POST");
  app.api("/api/queue/add", async (data) => {
    const { conversationId, thread, ...payload } = { ...data };
    const { status, ...body } = await enqueueThreadMessage(conversationId, thread, payload, options);
    return new Response(JSON.stringify(body), { status, contentType: "application/json" });
  }, "POST");
  app.api("/api/queue/remove", (data) => {
    const { conversationId, thread, ...payload } = { ...data };
    const { status, ...body } = removeQueuedMessage(conversationId, thread, payload, options);
    return new Response(JSON.stringify(body), { status, contentType: "application/json" });
  }, "POST");
  app.api("/api/thread/delete", (data) => {
    const { conversationId, thread } = { ...data };
    const { status, ...body } = deleteThread(conversationId, thread, options);
    return new Response(JSON.stringify(body), { status, contentType: "application/json" });
  }, "POST");
}

const filename = fileURLToPath(import.meta.url);
const defaultRunnerPath = resolve(dirname(filename), "..", "..", "skills", "codex-subagent", "scripts", "codex-runner.mjs");
const isDirectEntry = Boolean(process.argv[1]) &&
  (pathToFileURL(resolve(process.argv[1])).href === import.meta.url || canonicalPath(process.argv[1]) === filename);

if (isDirectEntry) {
  // The SDK accepts unauthenticated POSTs when its UI token is unset.
  if (!process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN) {
    throw new Error("Antigravity did not provide the sidecar UI token");
  }
  const { SidecarApp, Response } = await import("sidecar_sdk");
  const app = new SidecarApp();
  const dir = dirname(filename);
  app.page("/", () => readFileSync(join(dir, "index.html"), "utf8"));
  app.page("/styles.css", () => new Response(readFileSync(join(dir, "styles.css"), "utf8"), {
    contentType: "text/css; charset=utf-8",
  }));
  app.page("/app.js", () => new Response(readFileSync(join(dir, "app.js"), "utf8"), {
    contentType: "application/javascript; charset=utf-8",
  }));
  registerAssetRoutes(app, Response, dir);
  registerViewerRoutes(app);
  registerSendRoute(app, Response);
  registerControlRoutes(app, Response);
  app.run();
}
