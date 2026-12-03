import { createHash, randomUUID } from "node:crypto";
import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync,
  readdirSync, realpathSync, renameSync, unlinkSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const CONVERSATION_ID = /^[0-9a-f-]{8,64}$/i;
const THREAD_NAME = /^[a-zA-Z0-9._-]{1,64}$/;
const QUEUE_FILE = /^q-\d{13,}-[0-9a-f]{8}\.json$/;
const DISPLAY_TOKEN = /^[a-zA-Z0-9._:-]{1,64}$/;
const CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const NO_THREADS = "Codex subagents in this conversation: none remaining (all previous Codex threads were closed).";

const matches = (pattern, value) => typeof value === "string" && pattern.exec(value)?.[0] === value;
const asText = (value) => typeof value === "string" && value ? value : null;
const isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const compareNames = (a, b) => a.name < b.name ? -1 : Number(a.name > b.name);

export function resolveScratchCodexDir(input = {}, env = process.env) {
  const { artifactDirectoryPath, conversationId } = input;
  if (typeof artifactDirectoryPath === "string" && isAbsolute(artifactDirectoryPath) && !artifactDirectoryPath.includes("\0")) {
    return join(artifactDirectoryPath, "scratch", "codex");
  }
  if (!matches(CONVERSATION_ID, conversationId)) return null;

  const appData = env.ANTIGRAVITY_EXECUTABLE_DATA_DIR || env.ANTIGRAVITY_APP_DATA_DIR ||
    join(homedir(), ".gemini", "antigravity");
  return join(appData, "brain", conversationId, "scratch", "codex");
}

function ignoreMissing(error) {
  if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
  return null;
}

function canonicalDirectory(path) {
  try {
    return lstatSync(path).isDirectory() && realpathSync(path) === path;
  } catch (error) {
    return ignoreMissing(error);
  }
}

function readJsonFile(path) {
  let fd;
  try {
    const expected = lstatSync(path);
    if (!expected.isFile() || expected.nlink !== 1 || realpathSync(path) !== path) return null;

    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== expected.dev || opened.ino !== expected.ino ||
        realpathSync(path) !== path) return null;

    const parsed = JSON.parse(readFileSync(fd, "utf8"));
    return isRecord(parsed) ? parsed : null;
  } catch (error) {
    if (error instanceof SyntaxError || error.code === "ELOOP") return null;
    return ignoreMissing(error);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function pidIsAlive(pid) {
  if (!Number.isInteger(pid) || pid < 1 || pid > 0x7fffffff) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

function countQueued(threadDir) {
  const queueDir = join(threadDir, "queue");
  if (!canonicalDirectory(queueDir)) return 0;
  try {
    return readdirSync(queueDir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && matches(QUEUE_FILE, entry.name)).length;
  } catch (error) {
    ignoreMissing(error);
    return 0;
  }
}

export function scanCodexThreads(dir) {
  if (!dir) return [];

  const path = resolve(dir);
  const parent = dirname(path);
  let entries;
  let root;
  try {
    // Resolve platform aliases above scratch. Within scratch, every path must be canonical.
    const scratch = join(realpathSync(dirname(parent)), basename(parent));
    root = join(scratch, basename(path));
    if (!canonicalDirectory(scratch) || !canonicalDirectory(root)) return [];
    entries = readdirSync(root, { withFileTypes: true });
  } catch (error) {
    ignoreMissing(error);
    return [];
  }

  const threads = [];
  for (const entry of entries) {
    const name = entry.name;
    if (!entry.isDirectory() || !matches(THREAD_NAME, name) || name === "." || name === "..") continue;

    const threadDir = join(root, name);
    if (!canonicalDirectory(threadDir)) continue;
    const state = readJsonFile(join(threadDir, "state.json"));
    if (!state) continue;

    const turns = Array.isArray(state.turns) ? state.turns : [];
    const lastTurn = turns.at(-1);
    const active = state.activeRun;
    const live = pidIsAlive(active?.pid) || pidIsAlive(active?.childPid);
    const persistedStatus = asText(state.status) ?? "pending";
    const status = live ? "running" : persistedStatus === "running" ? "interrupted" : persistedStatus;
    const cwd = asText(state.cwd);
    threads.push({
      name,
      status,
      turnCount: turns.length,
      mode: asText(state.mode),
      model: asText(state.model),
      effort: asText(state.effort),
      cwdName: cwd ? basename(cwd) : null,
      lastRunId: asText(lastTurn?.runId) ?? asText(state.lastRunId),
      lastPromptSource: asText(lastTurn?.promptSource),
      queuedCount: countQueued(threadDir),
      updatedAt: asText(state.updatedAt),
    });
  }

  const timestamp = (value) => {
    const parsed = Date.parse(value ?? "");
    return Number.isNaN(parsed) ? -Infinity : parsed;
  };
  return threads.sort((a, b) =>
    Number(b.status === "running") - Number(a.status === "running") ||
    timestamp(b.updatedAt) - timestamp(a.updatedAt) || compareNames(a, b));
}

export function formatRosterMessage(threads) {
  if (threads.length === 0) return NO_THREADS;

  const lines = threads.map((thread) => {
    const { name, status, turnCount, mode, model, lastPromptSource, queuedCount } = thread;
    const details = [matches(DISPLAY_TOKEN, status) ? status : "unknown", `${turnCount} ${turnCount === 1 ? "turn" : "turns"}`];
    if (matches(DISPLAY_TOKEN, mode)) details.push(mode);
    if (matches(DISPLAY_TOKEN, model)) details.push(model);
    if (lastPromptSource === "panel_user") details.push("last: panel_user");
    if (queuedCount > 0) details.push(`queued: ${queuedCount}`);
    return `- ${name} (${details.join(", ")})`;
  });
  return ["Codex subagents in this conversation:", ...lines,
    "Closed threads are deleted from scratch/codex/ and omitted here."].join("\n");
}

function rosterHash(threads) {
  // Display order can change with updatedAt, which is deliberately outside deduplication.
  const summary = [...threads].sort(compareNames).map(({
    name, status, turnCount, mode, model, lastRunId, lastPromptSource, queuedCount,
  }) => [name, status, turnCount, mode, model, lastRunId, lastPromptSource, queuedCount]);
  return createHash("sha256").update(JSON.stringify(summary)).digest("hex");
}

function writeCache(path, state) {
  const temporary = join(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`);
  let created = false;
  try {
    const fd = openSync(temporary, "wx", 0o600);
    created = true;
    try {
      writeFileSync(fd, `${JSON.stringify(state)}\n`);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, path);
    created = false;
  } finally {
    if (created) {
      try { unlinkSync(temporary); } catch { /* Best-effort cleanup. */ }
    }
  }
}

function pruneCache(dir, currentFile) {
  const cutoff = Date.now() - CACHE_MAX_AGE_MS;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || entry.name === currentFile || !entry.name.endsWith(".json") ||
        !matches(CONVERSATION_ID, entry.name.slice(0, -5))) continue;
    try {
      const path = join(dir, entry.name);
      const info = lstatSync(path);
      if (info.isFile() && info.nlink === 1 && info.mtimeMs < cutoff) unlinkSync(path);
    } catch { /* Pruning is best effort. */ }
  }
}

export function handlePreInvocation(input, options = {}) {
  try {
    if (!isRecord(input) || !matches(CONVERSATION_ID, input.conversationId) ||
        (input.hookEventName !== undefined && input.hookEventName !== "PreInvocation")) return {};

    const threads = scanCodexThreads(resolveScratchCodexDir(input));
    const dataDir = options.dataDir ?? (process.env.PLUGIN_DATA ||
      join(homedir(), ".gemini", "config", "plugin-data", "codex-as-subagent"));
    const cacheName = `${input.conversationId}.json`;
    let cacheDir = join(resolve(dataDir), "roster-state");
    let previous = null;
    try {
      cacheDir = join(realpathSync(dirname(cacheDir)), "roster-state");
      if (canonicalDirectory(cacheDir)) previous = readJsonFile(join(cacheDir, cacheName));
    } catch (error) {
      ignoreMissing(error);
    }
    if (threads.length === 0 && previous?.hadThreads !== true) return {};

    const hadThreads = threads.length > 0;
    const hash = hadThreads ? rosterHash(threads) : "";
    const lastInitialNumSteps = typeof input.initialNumSteps === "number" ? input.initialNumSteps : null;
    const compacted = typeof lastInitialNumSteps === "number" && typeof previous?.lastInitialNumSteps === "number" &&
      lastInitialNumSteps < previous.lastInitialNumSteps;
    const inject = !hadThreads || hash !== previous?.hash || compacted;

    if (inject || lastInitialNumSteps !== previous?.lastInitialNumSteps) {
      mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
      cacheDir = join(realpathSync(dirname(cacheDir)), "roster-state");
      if (!canonicalDirectory(cacheDir)) return {};
      writeCache(join(cacheDir, cacheName), { hash, hadThreads, lastInitialNumSteps });
    }
    const periodicPrune = Number.isSafeInteger(input.invocationNum) && input.invocationNum % 32 === 0;
    if (!previous || periodicPrune) {
      try { pruneCache(cacheDir, cacheName); } catch { /* Pruning is best effort. */ }
    }

    if (!inject) return {};
    return { injectSteps: [{ systemMessage: { systemMessage: formatRosterMessage(threads) } }] };
  } catch {
    return {};
  }
}

function runCli() {
  try {
    if (process.argv[2] === "--list") {
      if (process.argv.length !== 4 || !process.argv[3]) return {};
      return scanCodexThreads(process.argv[3]);
    }
    return handlePreInvocation(JSON.parse(readFileSync(0, "utf8")));
  } catch {
    return {};
  }
}

function isCli(path) {
  if (!path) return false;
  try {
    return realpathSync(path) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

if (isCli(process.argv[1])) {
  process.stdout.write(`${JSON.stringify(runCli())}\n`);
}
