#!/usr/bin/env node
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { pathToFileURL } from "node:url";

export const DEFAULT_MODEL = "gpt-6.2-sol";
export const DEFAULT_EFFORT = "high";
export const DEFAULT_MAX_LINE_BYTES = 2 * 1024 * 1024; // 2 MiB per JSONL record

const VALID_ACTIONS = new Set(["exec", "resume", "review"]);
const VALID_PROMPT_SOURCES = new Set(["parent", "panel_user"]);
const VALID_MODES = new Set(["read-only", "auto-review", "workspace-write", "danger-full-access"]);
const VALID_EFFORTS = new Set(["low", "medium", "high", "xhigh", "max", "ultra"]);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_STDERR_BYTES = 32 * 1024;
const MAX_PROMPT_BYTES = 256 * 1024;
const MAX_TURNS = 200;
const RENAME_RETRIES = 5;
const CORRUPT_LOCK_GRACE_MS = 5000;

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function sleepAsync(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function isValidUuid(value) {
  return typeof value === "string" && UUID_RE.test(value);
}

export function canonicalizePath(filePath) {
  const resolved = path.resolve(filePath);
  let ancestor = resolved;
  const suffix = [];
  while (true) {
    try {
      return path.join(fs.realpathSync.native(ancestor), ...suffix.reverse());
    } catch {
      const parent = path.dirname(ancestor);
      if (ancestor === parent) {
        return resolved;
      }
      suffix.push(path.basename(ancestor));
      ancestor = parent;
    }
  }
}

function normalizePathForCompare(filePath, platform = process.platform) {
  const canonical = canonicalizePath(filePath);
  return platform === "win32" || platform === "darwin" ? canonical.toLowerCase() : canonical;
}

function isSymlinkPath(filePath) {
  try {
    return fs.lstatSync(filePath).isSymbolicLink();
  } catch {
    return false;
  }
}

function statIfAccessible(filePath) {
  try {
    return fs.statSync(filePath, { bigint: true });
  } catch {
    return null;
  }
}

function validateArtifactPath(filePath, flag, protectedPaths) {
  if (isSymlinkPath(filePath)) {
    throw new Error(`${flag} must not be a symbolic link: ${filePath}`);
  }

  const normalized = normalizePathForCompare(filePath);
  // The journal appends to existing files, so hard links to inputs would modify them.
  const journalStat = flag === "--events-file" ? statIfAccessible(filePath) : null;
  for (const [label, protectedPath] of protectedPaths) {
    if (!protectedPath) {
      continue;
    }
    const protectedStat = journalStat && statIfAccessible(protectedPath);
    const sameInode =
      protectedStat &&
      journalStat.ino !== 0n &&
      journalStat.dev === protectedStat.dev &&
      journalStat.ino === protectedStat.ino;
    if (sameInode || normalized === normalizePathForCompare(protectedPath)) {
      const reason = label === "state lock file"
        ? "cannot collide with state lock file"
        : `cannot be the same file as ${label}`;
      throw new Error(`${flag} ${reason}: ${filePath}`);
    }
  }
}

export function parseCliArgs(argv) {
  const opts = {
    requestFile: undefined,
    action: undefined,
    cwd: undefined,
    mode: undefined,
    session: undefined,
    promptFile: undefined,
    prompt: undefined,
    promptSource: undefined,
    outputFile: undefined,
    eventsFile: undefined,
    stateFile: undefined,
    expectedLastRunId: undefined,
    model: undefined,
    effort: undefined,
    reviewTarget: undefined,
    skipGitRepoCheck: false,
    codexBin: undefined,
  };

  const valueFlags = new Map([
    ["--request-file", "requestFile"],
    ["--action", "action"],
    ["--cwd", "cwd"],
    ["--mode", "mode"],
    ["--session", "session"],
    ["--prompt-file", "promptFile"],
    ["--prompt-source", "promptSource"],
    ["--output-file", "outputFile"],
    ["--events-file", "eventsFile"],
    ["--state-file", "stateFile"],
    ["--expected-last-run-id", "expectedLastRunId"],
    ["--model", "model"],
    ["--effort", "effort"],
    ["--review-target", "reviewTarget"],
    ["--codex-bin", "codexBin"],
  ]);

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--skip-git-repo-check") {
      opts.skipGitRepoCheck = true;
      continue;
    }
    if (arg === "-h" || arg === "--help") {
      opts.help = true;
      continue;
    }
    const key = valueFlags.get(arg);
    if (!key) {
      throw new Error(`Unknown argument: ${arg}`);
    }
    if (i + 1 >= argv.length || argv[i + 1].startsWith("--")) {
      throw new Error(`Missing value for ${arg}`);
    }
    if (opts[key] !== undefined) {
      throw new Error(`Duplicate argument: ${arg}`);
    }
    opts[key] = argv[i + 1];
    i += 1;
  }

  return opts;
}

export function loadRequestFile(requestFilePath) {
  const resolved = path.resolve(requestFilePath);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
    throw new Error(`Request file does not exist or is not a file: ${resolved}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(resolved, "utf8"));
  } catch (err) {
    throw new Error(`Invalid JSON in --request-file ${resolved}: ${err.message}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`--request-file must contain a JSON object: ${resolved}`);
  }

  const allowedKeys = new Set([
    "action",
    "cwd",
    "mode",
    "session",
    "prompt",
    "promptFile",
    "prompt_file",
    "promptSource",
    "prompt_source",
    "outputFile",
    "output_file",
    "eventsFile",
    "events_file",
    "stateFile",
    "state_file",
    "expectedLastRunId",
    "expected_last_run_id",
    "model",
    "effort",
    "reviewTarget",
    "review_target",
    "skipGitRepoCheck",
    "skip_git_repo_check",
    "codexBin",
    "codex_bin",
  ]);
  for (const key of Object.keys(parsed)) {
    if (!allowedKeys.has(key)) {
      throw new Error(`Unknown field "${key}" in --request-file ${resolved}`);
    }
  }

  return {
    action: parsed.action,
    cwd: parsed.cwd,
    mode: parsed.mode,
    session: parsed.session,
    prompt: parsed.prompt,
    promptFile: parsed.promptFile ?? parsed.prompt_file,
    promptSource: parsed.promptSource !== undefined ? parsed.promptSource : parsed.prompt_source,
    outputFile: parsed.outputFile ?? parsed.output_file,
    eventsFile: parsed.eventsFile ?? parsed.events_file,
    stateFile: parsed.stateFile ?? parsed.state_file,
    expectedLastRunId: parsed.expectedLastRunId !== undefined
      ? parsed.expectedLastRunId
      : parsed.expected_last_run_id,
    model: parsed.model,
    effort: parsed.effort,
    reviewTarget: parsed.reviewTarget ?? parsed.review_target,
    skipGitRepoCheck: Boolean(parsed.skipGitRepoCheck ?? parsed.skip_git_repo_check ?? false),
    codexBin: parsed.codexBin ?? parsed.codex_bin,
    _requestFilePath: resolved,
  };
}

export function mergeRequestOptions(cliOpts) {
  if (!cliOpts.requestFile) {
    return cliOpts;
  }
  const fromFile = loadRequestFile(cliOpts.requestFile);
  return {
    ...fromFile,
    ...(cliOpts.action !== undefined ? { action: cliOpts.action } : {}),
    ...(cliOpts.cwd !== undefined ? { cwd: cliOpts.cwd } : {}),
    ...(cliOpts.mode !== undefined ? { mode: cliOpts.mode } : {}),
    ...(cliOpts.session !== undefined ? { session: cliOpts.session } : {}),
    ...(cliOpts.prompt !== undefined ? { prompt: cliOpts.prompt } : {}),
    ...(cliOpts.promptFile !== undefined ? { promptFile: cliOpts.promptFile } : {}),
    ...(cliOpts.promptSource !== undefined ? { promptSource: cliOpts.promptSource } : {}),
    ...(cliOpts.outputFile !== undefined ? { outputFile: cliOpts.outputFile } : {}),
    ...(cliOpts.eventsFile !== undefined ? { eventsFile: cliOpts.eventsFile } : {}),
    ...(cliOpts.stateFile !== undefined ? { stateFile: cliOpts.stateFile } : {}),
    ...(cliOpts.expectedLastRunId !== undefined ? { expectedLastRunId: cliOpts.expectedLastRunId } : {}),
    ...(cliOpts.model !== undefined ? { model: cliOpts.model } : {}),
    ...(cliOpts.effort !== undefined ? { effort: cliOpts.effort } : {}),
    ...(cliOpts.reviewTarget !== undefined ? { reviewTarget: cliOpts.reviewTarget } : {}),
    ...(cliOpts.codexBin !== undefined ? { codexBin: cliOpts.codexBin } : {}),
    skipGitRepoCheck: Boolean(fromFile.skipGitRepoCheck || cliOpts.skipGitRepoCheck),
  };
}

export function parseReviewTarget(rawTarget) {
  if (rawTarget === "uncommitted") {
    return ["--uncommitted"];
  }
  if (rawTarget.startsWith("base:")) {
    const branch = rawTarget.slice("base:".length).trim();
    if (!branch) {
      throw new Error("Invalid --review-target: base:<branch> requires a branch name");
    }
    return ["--base", branch];
  }
  if (rawTarget.startsWith("commit:")) {
    const sha = rawTarget.slice("commit:".length).trim();
    if (!sha) {
      throw new Error("Invalid --review-target: commit:<sha> requires a commit SHA");
    }
    return ["--commit", sha];
  }
  throw new Error(
    `Invalid --review-target "${rawTarget}". Expected "uncommitted", "base:<branch>", or "commit:<sha>".`,
  );
}

function normalizeLastRunExpectation(rawOpts) {
  const value = rawOpts.expectedLastRunId;
  const hasExpectedLastRunId = value !== undefined;
  if (hasExpectedLastRunId) {
    if (typeof value !== "string" && value !== null) {
      throw new Error("--expected-last-run-id must be a string or null.");
    }
    if (!rawOpts.stateFile) {
      throw new Error("--expected-last-run-id requires --state-file.");
    }
  }
  return { hasExpectedLastRunId, expectedLastRunId: value === "" ? null : value };
}

export function validateAndNormalizeOptions(rawOpts, existingState = null) {
  const action = rawOpts.action;
  if (!action || !VALID_ACTIONS.has(action)) {
    throw new Error(`Invalid or missing --action. Expected one of: exec, resume, review.`);
  }

  const lastRunExpectation = normalizeLastRunExpectation(rawOpts);
  const promptSource = rawOpts.promptSource === undefined ? "parent" : rawOpts.promptSource;
  if (!VALID_PROMPT_SOURCES.has(promptSource)) {
    throw new Error("Invalid --prompt-source. Expected one of: parent, panel_user.");
  }

  const state = existingState && typeof existingState === "object" ? existingState : null;

  const cwdInput = rawOpts.cwd ?? (action === "resume" ? state?.cwd : undefined);
  if (!cwdInput) {
    throw new Error(
      action === "resume"
        ? "Missing --cwd (and no cwd persisted in --state-file)."
        : "Missing required argument: --cwd",
    );
  }
  const cwd = path.resolve(cwdInput);
  if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
    throw new Error(`Working directory does not exist or is not a directory: ${cwd}`);
  }

  let mode = rawOpts.mode;
  if (action === "review") {
    if (mode && mode !== "read-only") {
      throw new Error(`--action review only permits --mode read-only (got "${mode}").`);
    }
    mode = "read-only";
  } else {
    mode = mode ?? (action === "resume" ? state?.mode : undefined) ?? "read-only";
    if (!VALID_MODES.has(mode)) {
      throw new Error(
        `Invalid --mode "${mode}". Expected one of: ${[...VALID_MODES].join(", ")}.`,
      );
    }
  }

  const model = rawOpts.model ?? (action === "resume" ? state?.model : undefined) ?? DEFAULT_MODEL;
  const effort =
    rawOpts.effort ?? (action === "resume" ? state?.effort : undefined) ?? DEFAULT_EFFORT;
  if (!VALID_EFFORTS.has(effort)) {
    throw new Error(
      `Invalid --effort "${effort}". Expected one of: ${[...VALID_EFFORTS].join(", ")}.`,
    );
  }

  let sessionId = null;
  if (action === "resume") {
    sessionId = rawOpts.session ?? state?.sessionId ?? null;
    if (!sessionId) {
      throw new Error("Missing --session for resume (and no sessionId persisted in --state-file).");
    }
    if (!isValidUuid(sessionId)) {
      throw new Error(
        `Invalid session ID "${sessionId}". Expected a canonical UUID (8-4-4-4-12 hex).`,
      );
    }
  } else if (rawOpts.session) {
    throw new Error(`--session is only valid with --action resume (got --action ${action}).`);
  }

  if (rawOpts.prompt !== undefined && rawOpts.promptFile !== undefined) {
    throw new Error("Specify either prompt or promptFile, not both.");
  }

  const hasPromptInput = rawOpts.prompt !== undefined || rawOpts.promptFile !== undefined;
  let promptFile = null;
  let inlinePrompt = null;
  let reviewTargetFlags = null;

  if (action === "review") {
    if (hasPromptInput && rawOpts.reviewTarget) {
      throw new Error(
        "Conflicting options for --action review: --review-target and prompt/--prompt-file are mutually exclusive in codex exec review. Use either --review-target alone, or a custom prompt alone with the review scope inside the prompt.",
      );
    }
    if (rawOpts.promptFile !== undefined) {
      promptFile = path.resolve(rawOpts.promptFile);
    } else if (rawOpts.prompt !== undefined) {
      inlinePrompt = rawOpts.prompt;
    } else {
      reviewTargetFlags = parseReviewTarget(rawOpts.reviewTarget ?? "uncommitted");
    }
  } else {
    if (rawOpts.reviewTarget) {
      throw new Error(`--review-target is only valid with --action review.`);
    }
    if (!hasPromptInput) {
      throw new Error(
        `Missing required prompt (--prompt-file or request-file "prompt", required for --action ${action}).`,
      );
    }
    if (rawOpts.promptFile !== undefined) {
      promptFile = path.resolve(rawOpts.promptFile);
    } else {
      inlinePrompt = rawOpts.prompt;
    }
  }

  if (promptFile) {
    if (!fs.existsSync(promptFile) || !fs.statSync(promptFile).isFile()) {
      throw new Error(`Prompt file does not exist or is not a file: ${promptFile}`);
    }
    if (fs.statSync(promptFile).size === 0) {
      throw new Error(`Prompt file is empty: ${promptFile}`);
    }
  }

  if (inlinePrompt !== null) {
    if (typeof inlinePrompt !== "string" || inlinePrompt.length === 0) {
      throw new Error("Prompt must be a non-empty string.");
    }
  }

  const stateFile = rawOpts.stateFile ? canonicalizePath(rawOpts.stateFile) : null;
  const outputFile = rawOpts.outputFile
    ? path.resolve(rawOpts.outputFile)
    : path.join(
        stateFile ? path.dirname(stateFile) : os.tmpdir(),
        `codex-${action}-${Date.now()}-${process.pid}.md`,
      );

  const requestFile = rawOpts._requestFilePath ?? null;
  const protectedPaths = [
    ["--prompt-file", promptFile],
    ["--request-file", requestFile],
    ["--state-file", stateFile],
    ["state lock file", stateFile && `${stateFile}.lock`],
  ];
  validateArtifactPath(outputFile, "--output-file", protectedPaths);

  const outputName = path.basename(outputFile);
  const eventsPrefix = outputName.endsWith("-output.md")
    ? outputName.slice(0, -"-output.md".length)
    : path.parse(outputName).name;
  const eventsFile = rawOpts.eventsFile !== undefined && rawOpts.eventsFile !== null
    ? path.resolve(rawOpts.eventsFile)
    : path.join(path.dirname(outputFile), `${eventsPrefix}-events.jsonl`);
  validateArtifactPath(eventsFile, "--events-file", [["--output-file", outputFile], ...protectedPaths]);

  return {
    action,
    cwd,
    mode,
    model,
    effort,
    sessionId,
    promptFile,
    inlinePrompt,
    promptSource,
    hasPrompt: Boolean(promptFile || inlinePrompt !== null),
    reviewTarget: reviewTargetFlags ? rawOpts.reviewTarget ?? "uncommitted" : null,
    reviewTargetFlags,
    requestFile,
    outputFile,
    eventsFile,
    stateFile,
    ...lastRunExpectation,
    skipGitRepoCheck: Boolean(rawOpts.skipGitRepoCheck || (action === "resume" && state?.skipGitRepoCheck)),
    codexBin: rawOpts.codexBin ?? process.env.CODEX_RUNNER_BIN ?? null,
  };
}

function buildModeFlags(action, mode) {
  if (mode === "auto-review") {
    return [
      "-c",
      "sandbox_mode=workspace-write",
      "-c",
      "approval_policy=on-request",
      "-c",
      "approvals_reviewer=auto_review",
    ];
  }
  if (action === "exec") {
    return ["-s", mode, "-c", "approval_policy=never"];
  }
  return ["-c", `sandbox_mode=${mode}`, "-c", "approval_policy=never"];
}

export function buildCodexArgs(opts) {
  const sharedTail = [
    "-m",
    opts.model,
    "-c",
    `model_reasoning_effort=${opts.effort}`,
    "--json",
    "-o",
    opts.outputFile,
  ];
  if (opts.skipGitRepoCheck) {
    sharedTail.push("--skip-git-repo-check");
  }

  if (opts.action === "exec") {
    return ["exec", "-C", opts.cwd, ...buildModeFlags("exec", opts.mode), ...sharedTail, "-"];
  }

  if (opts.action === "resume") {
    return [
      "exec",
      "-C",
      opts.cwd,
      "resume",
      opts.sessionId,
      ...buildModeFlags("resume", opts.mode),
      ...sharedTail,
      "-",
    ];
  }

  if (opts.action === "review") {
    const args = [
      "exec",
      "-C",
      opts.cwd,
      "review",
      ...(opts.reviewTargetFlags ?? []),
      ...buildModeFlags("review", "read-only"),
      ...sharedTail,
    ];
    if (opts.hasPrompt) {
      args.push("-");
    }
    return args;
  }

  throw new Error(`Unsupported action: ${opts.action}`);
}

function resolveWindowsNpmShimToJs(cmdFilePath, existsSync) {
  const dir = path.win32.dirname(cmdFilePath);
  const siblingJs = path.win32.join(dir, "node_modules", "@openai", "codex", "bin", "codex.js");
  if (existsSync(siblingJs)) {
    return siblingJs;
  }
  const parentJs = path.win32.resolve(
    dir,
    "..",
    "node_modules",
    "@openai",
    "codex",
    "bin",
    "codex.js",
  );
  if (existsSync(parentJs)) {
    return parentJs;
  }
  return null;
}

export function resolveCodexCommand({
  codexBin = null,
  platform = process.platform,
  env = process.env,
  execPath = process.execPath,
  callerCwd = process.cwd(),
  existsSync = fs.existsSync,
} = {}) {
  const pathMod = platform === "win32" ? path.win32 : path.posix;

  if (codexBin) {
    const hasPathSep = codexBin.includes("/") || codexBin.includes("\\");
    const candidateFromCaller = pathMod.resolve(callerCwd, codexBin);
    const resolvedBin =
      pathMod.isAbsolute(codexBin) || hasPathSep
        ? candidateFromCaller
        : existsSync(candidateFromCaller)
          ? candidateFromCaller
          : codexBin;
    const lower = resolvedBin.toLowerCase();

    if (lower.endsWith(".js") || lower.endsWith(".mjs") || lower.endsWith(".cjs")) {
      return { command: execPath, prefixArgs: [resolvedBin] };
    }
    if (platform === "win32" && (lower.endsWith(".cmd") || lower.endsWith(".bat"))) {
      const jsPath = resolveWindowsNpmShimToJs(resolvedBin, existsSync);
      if (jsPath) {
        return { command: execPath, prefixArgs: [jsPath] };
      }
      throw new Error(
        `Unsupported Windows batch override "${resolvedBin}": expected an npm codex.cmd alongside node_modules/@openai/codex/bin/codex.js, or pass a .exe / .js path directly.`,
      );
    }
    return { command: resolvedBin, prefixArgs: [] };
  }

  if (platform !== "win32") {
    return { command: "codex", prefixArgs: [] };
  }

  const pathEnv = env.PATH ?? env.Path ?? "";
  const dirs = pathEnv
    .split(";")
    .map((entry) => entry.trim().replace(/^"(.*)"$/, "$1"))
    .filter(Boolean);

  for (const rawDir of dirs) {
    const dir = path.win32.resolve(callerCwd, rawDir);
    const exeCandidate = path.win32.join(dir, "codex.exe");
    if (existsSync(exeCandidate)) {
      return { command: exeCandidate, prefixArgs: [] };
    }

    const cmdCandidate = path.win32.join(dir, "codex.cmd");
    if (existsSync(cmdCandidate)) {
      const jsPath = resolveWindowsNpmShimToJs(cmdCandidate, existsSync);
      if (jsPath) {
        return { command: execPath, prefixArgs: [jsPath] };
      }
    }
  }

  throw new Error(
    "Could not locate Codex CLI on Windows PATH (checked codex.exe and npm codex.cmd -> node_modules/@openai/codex/bin/codex.js). Install @openai/codex or pass --codex-bin / CODEX_RUNNER_BIN.",
  );
}

export function createJsonlFramer({
  maxLineBytes = DEFAULT_MAX_LINE_BYTES,
  onLine,
  onOversized = () => {},
}) {
  const decoder = new StringDecoder("utf8");
  let buffered = "";
  let bufferedBytes = 0;
  let discarding = false;
  let discardedBytes = 0;

  function emitLine(rawLine) {
    const trimmed = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (trimmed.length > 0) {
      onLine(trimmed);
    }
  }

  function push(chunk) {
    const text = typeof chunk === "string" ? chunk : decoder.write(chunk);
    let start = 0;

    while (start < text.length) {
      const nlIndex = text.indexOf("\n", start);

      if (discarding) {
        if (nlIndex === -1) {
          discardedBytes += Buffer.byteLength(text.slice(start), "utf8");
          return;
        }
        discardedBytes += Buffer.byteLength(text.slice(start, nlIndex), "utf8");
        onOversized(discardedBytes);
        discarding = false;
        discardedBytes = 0;
        start = nlIndex + 1;
        continue;
      }

      if (nlIndex === -1) {
        const tail = text.slice(start);
        const tailBytes = Buffer.byteLength(tail, "utf8");
        if (bufferedBytes + tailBytes > maxLineBytes) {
          discarding = true;
          discardedBytes = bufferedBytes + tailBytes;
          buffered = "";
          bufferedBytes = 0;
        } else {
          buffered += tail;
          bufferedBytes += tailBytes;
        }
        return;
      }

      const segment = text.slice(start, nlIndex);
      const segmentBytes = Buffer.byteLength(segment, "utf8");
      if (bufferedBytes + segmentBytes > maxLineBytes) {
        onOversized(bufferedBytes + segmentBytes);
        buffered = "";
        bufferedBytes = 0;
      } else {
        const line = buffered + segment;
        buffered = "";
        bufferedBytes = 0;
        emitLine(line);
      }
      start = nlIndex + 1;
    }
  }

  function end() {
    const remainder = decoder.end();
    if (remainder.length > 0) {
      push(remainder);
    }
    if (discarding) {
      onOversized(discardedBytes);
      discarding = false;
      discardedBytes = 0;
      return;
    }
    if (buffered.length > 0) {
      const finalLine = buffered;
      buffered = "";
      bufferedBytes = 0;
      emitLine(finalLine);
    }
  }

  return { push, end };
}

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err && err.code === "EPERM") {
      return true;
    }
    return false;
  }
}

function isProcessGroupAlive(pgid) {
  if (!Number.isInteger(pgid) || pgid <= 0) {
    return false;
  }
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    if (err && err.code === "EPERM") {
      return true;
    }
    return false;
  }
}

export function readStateFile(stateFile) {
  if (!stateFile || !fs.existsSync(stateFile)) {
    return null;
  }
  const raw = fs.readFileSync(stateFile, "utf8");
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new Error(`Corrupt state file at ${stateFile}: ${err.message}`);
  }
}

export function writeStateFileAtomic(stateFile, data) {
  if (!stateFile) {
    return;
  }
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  const tmpFile = `${stateFile}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
  const serialized = `${JSON.stringify(data, null, 2)}\n`;
  fs.writeFileSync(tmpFile, serialized, { encoding: "utf8", mode: 0o600 });
  if (process.platform !== "win32") {
    try {
      fs.chmodSync(tmpFile, 0o600);
    } catch {
      // The creation mode already restricts access to the owner.
    }
  }

  let lastErr = null;
  for (let attempt = 0; attempt < RENAME_RETRIES; attempt += 1) {
    try {
      fs.renameSync(tmpFile, stateFile);
      return;
    } catch (err) {
      lastErr = err;
      if (err && (err.code === "EPERM" || err.code === "EACCES" || err.code === "EBUSY")) {
        sleepSync(20 * (attempt + 1));
        continue;
      }
      break;
    }
  }

  try {
    fs.unlinkSync(tmpFile);
  } catch {
    // ignore cleanup error
  }
  throw lastErr;
}

function readLockOwner(lockPath) {
  try {
    const raw = fs.readFileSync(lockPath, "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function isRunOwnerAlive(owner) {
  if (!owner || typeof owner !== "object") {
    return false;
  }
  return isProcessAlive(owner.pid) || isProcessAlive(owner.childPid);
}

function tryLinkExclusive(claimPath, lockPath) {
  try {
    fs.linkSync(claimPath, lockPath);
    return true;
  } catch (err) {
    if (err && err.code === "EEXIST") {
      return false;
    }
    throw err;
  }
}

function tryReclaimAndInstallLock(
  lockPath,
  claimPath,
  expectedToken,
  canonicalState,
  nowMs = Date.now(),
) {
  // Per-token exclusive recovery guard: at most one contender can reclaim a given dead token,
  // and no other contender ever unlinks another process's recovery guard.
  const tokenKey =
    expectedToken && /^[0-9a-zA-Z_-]{1,64}$/.test(expectedToken) ? expectedToken : "corrupt";
  const guardPath = `${lockPath}.reclaim.${tokenKey}`;

  let guardFd;
  try {
    guardFd = fs.openSync(guardPath, "wx");
  } catch (err) {
    if (err && err.code === "EEXIST") {
      return false;
    }
    throw err;
  }

  try {
    try {
      fs.writeFileSync(
        guardFd,
        JSON.stringify({ pid: process.pid, startedAt: new Date(nowMs).toISOString() }),
        "utf8",
      );
    } finally {
      fs.closeSync(guardFd);
    }

    // Re-verify lockPath inside the exclusive recovery guard BEFORE touching it
    const currentOwner = readLockOwner(lockPath);
    const stateOwner = (() => {
      try {
        return readStateFile(canonicalState)?.activeRun ?? null;
      } catch {
        return null;
      }
    })();

    if (isRunOwnerAlive(currentOwner) || isRunOwnerAlive(stateOwner)) {
      return false;
    }

    if (expectedToken && currentOwner?.token && currentOwner.token !== expectedToken) {
      return false;
    }

    if (!currentOwner) {
      try {
        const st = fs.statSync(lockPath);
        if (nowMs - st.mtimeMs < CORRUPT_LOCK_GRACE_MS) {
          return false;
        }
      } catch {
        return tryLinkExclusive(claimPath, lockPath);
      }
    }

    // Atomically replace stale lockPath with our already-populated claimPath (zero vacancy window)
    for (let attempt = 0; attempt < RENAME_RETRIES; attempt += 1) {
      try {
        fs.renameSync(claimPath, lockPath);
        return true;
      } catch (err) {
        if (err && (err.code === "EPERM" || err.code === "EACCES" || err.code === "EBUSY")) {
          sleepSync(20 * (attempt + 1));
          continue;
        }
        return false;
      }
    }
    return false;
  } finally {
    try {
      fs.unlinkSync(guardPath);
    } catch {
      // ignore
    }
  }
}

export function acquireStateLock(stateFile, { nowMs = Date.now } = {}) {
  if (!stateFile) {
    return null;
  }
  const canonicalState = canonicalizePath(stateFile);
  const lockPath = `${canonicalState}.lock`;
  fs.mkdirSync(path.dirname(canonicalState), { recursive: true });

  const token = crypto.randomUUID();
  const startedAt = new Date(nowMs()).toISOString();
  const claimPath = `${lockPath}.claim.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
  fs.writeFileSync(claimPath, JSON.stringify({ token, pid: process.pid, startedAt }), "utf8");

  const makeHandle = () => ({
    lockPath,
    token,
    updateChildPid(childPid) {
      try {
        const current = readLockOwner(lockPath);
        if (current && current.token !== token) {
          return;
        }
        writeStateFileAtomic(lockPath, {
          token,
          pid: process.pid,
          childPid,
          startedAt,
        });
      } catch {
        // best-effort; state.json also stores childPid
      }
    },
    release() {
      try {
        const current = readLockOwner(lockPath);
        if (current && current.token && current.token !== token) {
          return;
        }
        fs.unlinkSync(lockPath);
      } catch {
        // ignore if already removed
      }
    },
  });

  try {
    if (tryLinkExclusive(claimPath, lockPath)) {
      return makeHandle();
    }

    const lockOwner = readLockOwner(lockPath);
    const stateOwner = (() => {
      try {
        return readStateFile(canonicalState)?.activeRun ?? null;
      } catch {
        return null;
      }
    })();

    if (isRunOwnerAlive(lockOwner) || isRunOwnerAlive(stateOwner)) {
      const livePid =
        lockOwner?.pid ?? lockOwner?.childPid ?? stateOwner?.pid ?? stateOwner?.childPid;
      throw new Error(
        `Another Codex turn is already active for state file ${canonicalState} (pid=${livePid}). Wait for it to finish before starting a new turn.`,
      );
    }

    if (!lockOwner) {
      let mtimeMs = nowMs();
      try {
        mtimeMs = fs.statSync(lockPath).mtimeMs;
      } catch {
        // Disappeared between EEXIST and stat — one clean link retry
        if (tryLinkExclusive(claimPath, lockPath)) {
          return makeHandle();
        }
        throw new Error(
          `Could not acquire exclusive lock for state file ${canonicalState}: lock contention.`,
        );
      }
      if (nowMs() - mtimeMs < CORRUPT_LOCK_GRACE_MS) {
        throw new Error(
          `Another Codex turn is initializing its lock for state file ${canonicalState}. Wait briefly and retry.`,
        );
      }
    }

    if (
      tryReclaimAndInstallLock(
        lockPath,
        claimPath,
        lockOwner?.token ?? null,
        canonicalState,
        nowMs(),
      )
    ) {
      return makeHandle();
    }

    throw new Error(
      `Could not acquire exclusive lock for state file ${canonicalState}: lock contention.`,
    );
  } finally {
    try {
      fs.unlinkSync(claimPath);
    } catch {
      // ignore (already moved into lockPath on atomic reclaim)
    }
  }
}

function safeString(value, maxLen = 200) {
  try {
    if (typeof value === "string") {
      return value.replace(/\s+/g, " ").slice(0, maxLen);
    }
    if (value === null || value === undefined) {
      return "";
    }
    return String(value).replace(/\s+/g, " ").slice(0, maxLen);
  } catch {
    return "[unprintable]";
  }
}

function utf8Preview(text, maxBytes) {
  if (typeof text !== "string") {
    return "";
  }
  if (Buffer.byteLength(text) <= maxBytes) {
    return text;
  }
  return new StringDecoder("utf8").write(Buffer.from(text).subarray(0, maxBytes));
}

function createEventJournal(eventsFile, runId, warn) {
  let fd = null;
  let seq = 0;
  let error = null;

  function reportError(err) {
    if (error === null) {
      error = err.message;
      warn(`[codex-runner] journal warning for ${eventsFile}: ${error}`);
    }
  }

  function close() {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch (err) {
        reportError(err);
      } finally {
        fd = null;
      }
    }
  }

  function append(record) {
    if (error !== null) {
      return;
    }
    try {
      let separator = "";
      if (fd === null) {
        if (isSymlinkPath(eventsFile)) {
          throw new Error("--events-file must not be a symbolic link");
        }
        const { O_RDWR, O_APPEND, O_CREAT, O_NOFOLLOW = 0, O_NONBLOCK = 0 } = fs.constants;
        // Opening the journal must not create a directory at an output or state path.
        fd = fs.openSync(eventsFile, O_RDWR | O_APPEND | O_CREAT | O_NOFOLLOW | O_NONBLOCK, 0o600);
        const stat = fs.fstatSync(fd);
        if (!stat.isFile()) {
          throw new Error("--events-file must be a regular file");
        }
        if (stat.size > 0) {
          const lastByte = Buffer.alloc(1);
          if (fs.readSync(fd, lastByte, 0, 1, stat.size - 1) === 1 && lastByte[0] !== 0x0a) {
            separator = "\n";
          }
        }
      }
      const line = JSON.stringify({ schema: 1, seq: ++seq, ts: new Date().toISOString(), runId, ...record });
      fs.writeFileSync(fd, `${separator}${line}\n`, "utf8");
    } catch (err) {
      reportError(err);
      close();
    }
  }

  return {
    append,
    close,
    get error() {
      return error;
    },
  };
}

const ITEM_PHASES = new Map([
  ["item.started", "started"],
  ["item.updated", "updated"],
  ["item.completed", "completed"],
]);

function normalizeActivityEvent(event) {
  if (event.type === "turn.started") {
    return { type: "turn.started" };
  }
  if (event.type === "turn.failed" || event.type === "error") {
    const message = event.error?.message ?? event.message;
    return { type: "error", message: utf8Preview(message, 8 * 1024) || event.type };
  }

  const phase = ITEM_PHASES.get(event.type);
  const item = event.item;
  if (!phase || typeof item?.type !== "string") {
    return null;
  }
  const base = { type: "item", phase, ...(typeof item.id === "string" ? { itemId: item.id } : {}) };
  const status = typeof item.status === "string" ? item.status : null;
  switch (item.type) {
    case "command_execution":
      return {
        ...base,
        kind: "command",
        command: typeof item.command === "string" ? item.command : null,
        status,
        exitCode: Number.isInteger(item.exit_code) ? item.exit_code : null,
        outputPreview: utf8Preview(item.aggregated_output ?? item.output, 4 * 1024),
      };
    case "file_change":
      return {
        ...base,
        kind: "file_change",
        status,
        changes: Array.isArray(item.changes)
          ? item.changes
              .filter((change) => typeof change?.path === "string")
              .map(({ path, kind }) => ({ path, ...(typeof kind === "string" ? { kind } : {}) }))
          : [],
      };
    case "reasoning":
      return { ...base, kind: "reasoning", text: utf8Preview(item.text, 8 * 1024) };
    case "agent_message":
      return { ...base, kind: "agent_message", text: utf8Preview(item.text, 16 * 1024) };
    case "error":
      return { type: "error", message: utf8Preview(item.message, 8 * 1024) || item.type };
    default: {
      const name = item.tool ?? item.name;
      return { ...base, kind: "tool", name: typeof name === "string" ? name : item.type, status };
    }
  }
}

function normalizeUsage(usage) {
  return usage && typeof usage === "object"
    ? {
        inputTokens: Number(usage.input_tokens) || 0,
        cachedInputTokens: Number(usage.cached_input_tokens) || 0,
        outputTokens: Number(usage.output_tokens) || 0,
      }
    : null;
}

function formatProgressEvent(event) {
  if (!event || typeof event !== "object") {
    return null;
  }
  if (event.type === "thread.started" && typeof event.thread_id === "string") {
    return `[codex] session=${event.thread_id}`;
  }
  if (event.type === "turn.started") {
    return `[codex] turn started`;
  }
  if (event.type === "item.started" && event.item && typeof event.item === "object") {
    const itemType = event.item.type;
    if (itemType === "command_execution" && typeof event.item.command === "string") {
      return `[codex] running: ${safeString(event.item.command, 120)}`;
    }
    if (typeof itemType === "string" && itemType !== "reasoning") {
      return `[codex] step: ${safeString(itemType, 60)}`;
    }
  }
  if (event.type === "item.completed" && event.item && typeof event.item === "object") {
    if (event.item.type === "error" && typeof event.item.message === "string") {
      return `[codex] warning: ${safeString(event.item.message, 200)}`;
    }
    if (event.item.type === "file_change") {
      return `[codex] updated files`;
    }
  }
  if (event.type === "turn.completed") {
    const u = event.usage;
    if (u && typeof u === "object") {
      return `[codex] turn completed (in=${Number(u.input_tokens) || 0} cached=${Number(u.cached_input_tokens) || 0} out=${Number(u.output_tokens) || 0})`;
    }
    return `[codex] turn completed`;
  }
  if (event.type === "turn.failed") {
    const msg = event.error?.message ?? event.message ?? "unknown failure";
    return `[codex] turn failed: ${safeString(msg, 200)}`;
  }
  return null;
}

export function getTrustedWindowsTaskkillPath(env = process.env) {
  const candidates = [env.SystemRoot, env.WINDIR, "C:\\Windows"];
  for (const root of candidates) {
    if (typeof root === "string" && root.trim() && path.win32.isAbsolute(root.trim())) {
      return path.win32.join(root.trim(), "System32", "taskkill.exe");
    }
  }
  return "C:\\Windows\\System32\\taskkill.exe";
}

function terminateChildTree(
  child,
  { platform = process.platform, writeErr = () => {}, graceMs = 3000 } = {},
) {
  if (!child || !Number.isInteger(child.pid)) {
    return Promise.resolve();
  }

  const pid = child.pid;

  if (platform === "win32") {
    return new Promise((resolve) => {
      const taskkillPath = getTrustedWindowsTaskkillPath();
      let settled = false;
      const done = () => {
        if (!settled) {
          settled = true;
          resolve();
        }
      };
      try {
        const killer = spawn(taskkillPath, ["/PID", String(pid), "/T", "/F"], {
          stdio: "ignore",
          shell: false,
          windowsHide: true,
        });
        killer.on("error", (err) => {
          try {
            writeErr(`[codex-runner] taskkill failed to start: ${err.message}`);
          } catch {
            // ignore
          }
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
          done();
        });
        killer.on("close", (code) => {
          if (code !== 0 && isProcessAlive(pid)) {
            try {
              child.kill("SIGKILL");
            } catch {
              // ignore
            }
          }
          done();
        });
      } catch (err) {
        try {
          writeErr(`[codex-runner] taskkill spawn threw: ${err.message}`);
        } catch {
          // ignore
        }
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
        done();
      }
    });
  }

  // POSIX: child was spawned with detached: true so -pid signals the entire process group
  return (async () => {
    const pgid = pid;
    try {
      process.kill(-pgid, "SIGTERM");
    } catch {
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
    }

    const deadline = Date.now() + graceMs;
    while (Date.now() < deadline && isProcessGroupAlive(pgid)) {
      await sleepAsync(50);
    }

    if (isProcessGroupAlive(pgid)) {
      try {
        process.kill(-pgid, "SIGKILL");
      } catch {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
      }
      const killDeadline = Date.now() + 1000;
      while (Date.now() < killDeadline && isProcessGroupAlive(pgid)) {
        await sleepAsync(50);
      }
    }
  })();
}

export async function runCodex(rawInputOpts, io = {}) {
  const rawOut = io.writeOut ?? ((line) => process.stdout.write(`${line}\n`));
  const rawErr = io.writeErr ?? ((line) => process.stderr.write(`${line}\n`));
  const safeWriteErr = (line) => {
    try {
      rawErr(line);
    } catch {
      // never allow error reporting to interrupt cleanup
    }
  };
  const maxLineBytes = io.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES;
  const runId = `run-${Date.now()}-${crypto.randomBytes(12).toString("hex")}`;

  const rawOpts = mergeRequestOptions(rawInputOpts);
  const { hasExpectedLastRunId, expectedLastRunId } = normalizeLastRunExpectation(rawOpts);
  const canonicalStateFile = rawOpts.stateFile ? canonicalizePath(rawOpts.stateFile) : null;
  const lock = acquireStateLock(canonicalStateFile);

  let opts;
  let existingState;
  let promptBuffer;
  let codexArgs;

  try {
    existingState = readStateFile(canonicalStateFile);
    const turns = existingState?.turns;
    const actualLastRunId = Array.isArray(turns) ? (turns.at(-1)?.runId ?? null) : null;
    if (hasExpectedLastRunId && actualLastRunId !== expectedLastRunId) {
      const err = new Error(
        `Stale thread state: expected last run ID ${JSON.stringify(expectedLastRunId)}, found ${JSON.stringify(actualLastRunId)}.`,
      );
      err.code = "STALE_THREAD_STATE";
      throw err;
    }
    if (existingState?.activeRun && isRunOwnerAlive(existingState.activeRun)) {
      const livePid = existingState.activeRun.pid ?? existingState.activeRun.childPid;
      throw new Error(
        `Another Codex turn is already active for state file ${canonicalStateFile} (pid=${livePid}). Wait for it to finish before starting a new turn.`,
      );
    }

    opts = validateAndNormalizeOptions(rawOpts, existingState);
    codexArgs = buildCodexArgs(opts);
    if (opts.promptFile) {
      promptBuffer = fs.readFileSync(opts.promptFile);
    } else if (opts.inlinePrompt !== null) {
      promptBuffer = Buffer.from(opts.inlinePrompt, "utf8");
    } else {
      promptBuffer = null;
    }

    fs.mkdirSync(path.dirname(opts.outputFile), { recursive: true });
  } catch (err) {
    lock?.release();
    throw err;
  }

  // Only inherit a prior sessionId on resume; fresh exec/review must wait for thread.started
  let sessionId = opts.action === "resume" ? opts.sessionId : null;
  const startedAt = new Date().toISOString();
  const startTime = performance.now();
  const journal = createEventJournal(opts.eventsFile, runId, safeWriteErr);
  const runDetails = {
    runId,
    action: opts.action,
    mode: opts.mode,
    model: opts.model,
    effort: opts.effort,
    startedAt,
    eventsFile: opts.eventsFile,
    outputFile: opts.outputFile,
    requestFile: opts.requestFile,
  };
  let promptTruncated = promptBuffer !== null && promptBuffer.length > MAX_PROMPT_BYTES;
  let promptText = null;
  if (promptBuffer !== null) {
    promptText = promptTruncated
      ? new StringDecoder("utf8").write(promptBuffer.subarray(0, MAX_PROMPT_BYTES))
      : promptBuffer.toString("utf8");
  }
  const prompt = promptText === null ? null : utf8Preview(promptText, MAX_PROMPT_BYTES);
  promptTruncated ||= prompt !== promptText;
  journal.append({
    type: "run.started",
    action: opts.action,
    mode: opts.mode,
    model: opts.model,
    effort: opts.effort,
    cwd: opts.cwd,
    promptSource: opts.promptSource,
    prompt,
    ...(promptTruncated ? { promptTruncated: true } : {}),
    reviewTarget: opts.reviewTarget,
    requestFile: opts.requestFile,
    outputFile: opts.outputFile,
  });

  const previousTurns =
    sessionId && sessionId === existingState?.sessionId && Array.isArray(existingState.turns)
      ? existingState.turns.slice(-(MAX_TURNS - 1))
      : [];
  const turn = {
    ...runDetails,
    cwd: opts.cwd,
    promptSource: opts.promptSource,
    status: "running",
    exitCode: null,
    signal: null,
    turnCompleted: false,
    replyReady: false,
    finishedAt: null,
    durationMs: null,
    promptPreview: prompt === null ? null : utf8Preview(prompt, 4 * 1024),
    usage: null,
    error: null,
  };

  let turnFailedMessage = null;
  let lastReportedError = null;
  let usage = null;
  let lastAgentMessage = null;
  let stderrTail = "";
  let finalized = false;
  let internalError = null;
  let childPid = null;
  let terminationPromise = null;

  const persistState = (patch) => {
    if (!opts.stateFile) {
      return;
    }
    const nextState = {
      sessionId,
      cwd: opts.cwd,
      mode: opts.mode,
      model: opts.model,
      effort: opts.effort,
      action: opts.action,
      outputFile: opts.outputFile,
      ...(opts.skipGitRepoCheck ? { skipGitRepoCheck: true } : {}),
      updatedAt: new Date().toISOString(),
      turns: [...previousTurns, { ...turn, sessionId, journalError: journal.error }],
      ...(journal.error === null ? {} : { journalError: journal.error }),
      ...patch,
    };
    writeStateFileAtomic(opts.stateFile, nextState);
  };

  const persistRunningState = () => persistState({
    status: "running",
    activeRun: { ...runDetails, pid: process.pid, childPid },
  });

  let child;
  try {
    persistRunningState();
    try {
      rawOut(`[codex-runner] accepted runId=${runId}`);
    } catch {
      // ignore closed stdout when detached
    }
    const resolvedCmd = resolveCodexCommand({ codexBin: opts.codexBin });
    if (isSymlinkPath(opts.outputFile)) {
      throw new Error(`--output-file must not be a symbolic link: ${opts.outputFile}`);
    }
    if (fs.existsSync(opts.outputFile)) {
      fs.unlinkSync(opts.outputFile);
    }
    child = spawn(resolvedCmd.command, [...resolvedCmd.prefixArgs, ...codexArgs], {
      cwd: opts.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
      detached: process.platform !== "win32",
      windowsHide: true,
    });
  } catch (err) {
    internalError = err;
  }

  const startTermination = () => {
    if (!terminationPromise) {
      terminationPromise = terminateChildTree(child, { writeErr: safeWriteErr });
    }
    return terminationPromise;
  };

  const abortOnInternalError = (err) => {
    if (!internalError) {
      internalError = err instanceof Error ? err : new Error(String(err));
      safeWriteErr(`[codex-runner] internal error: ${internalError.message}`);
      startTermination();
    }
  };

  childPid = child?.pid ?? null;
  if (childPid !== null) {
    lock?.updateChildPid(childPid);
    try {
      persistRunningState();
    } catch (err) {
      abortOnInternalError(err);
    }
  }

  let receivedSignal = null;
  const onParentSignal = (sig) => {
    receivedSignal = sig;
    startTermination();
  };
  process.on("SIGINT", onParentSignal);
  process.on("SIGTERM", onParentSignal);

  const framer = createJsonlFramer({
    maxLineBytes,
    onLine: (line) => {
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        rawOut(`[codex] ${line.slice(0, 240)}`);
        return;
      }

      if (!event || typeof event !== "object" || Array.isArray(event)) {
        return;
      }

      if (event.type === "thread.started" && typeof event.thread_id === "string") {
        sessionId = event.thread_id;
        journal.append({ type: "session.bound", sessionId });
        persistRunningState();
      }

      const activity = normalizeActivityEvent(event);
      if (activity) {
        journal.append(activity);
        if (activity.type === "error") {
          lastReportedError = activity.message;
        }
      }

      if (
        event.type === "item.completed" &&
        event.item &&
        typeof event.item === "object" &&
        event.item.type === "agent_message" &&
        typeof event.item.text === "string"
      ) {
        lastAgentMessage = event.item.text;
      }

      if (event.type === "turn.completed") {
        turn.turnCompleted = true;
        usage = normalizeUsage(event.usage);
      }

      if (event.type === "turn.failed") {
        turnFailedMessage = safeString(event.error?.message ?? event.message ?? "turn.failed", 300);
      }

      const progress = formatProgressEvent(event);
      if (progress) {
        rawOut(progress);
      }
    },
    onOversized: (byteCount) => {
      rawOut(`[codex] skipped oversized JSONL event (${byteCount} bytes)`);
    },
  });

  child?.stdout.on("data", (chunk) => {
    try {
      framer.push(chunk);
    } catch (err) {
      abortOnInternalError(err);
    }
  });

  const stderrDecoder = new StringDecoder("utf8");
  child?.stderr.on("data", (chunk) => {
    const text = stderrDecoder.write(chunk);
    stderrTail += text;
    if (stderrTail.length > MAX_STDERR_BYTES) {
      stderrTail = stderrTail.slice(stderrTail.length - MAX_STDERR_BYTES);
    }
  });

  child?.stdin.on("error", (err) => {
    if (err && (err.code === "EPIPE" || err.code === "ERR_STREAM_DESTROYED")) {
      return;
    }
    safeWriteErr(`[codex-runner] stdin error: ${err.message}`);
  });

  child?.stdin.end(promptBuffer ?? undefined);

  return await new Promise((resolve, reject) => {
    const finalize = async (exitCode, signal, spawnError = null) => {
      if (finalized) {
        return;
      }
      finalized = true;
      process.off("SIGINT", onParentSignal);
      process.off("SIGTERM", onParentSignal);

      // Ensure any triggered tree/group termination completes before releasing state ownership
      if (terminationPromise) {
        try {
          await terminationPromise;
        } catch {
          // ignore
        }
      }

      try {
        framer.end();
        stderrTail += stderrDecoder.end();
      } catch (err) {
        if (!internalError) {
          internalError = err instanceof Error ? err : new Error(String(err));
        }
      }

      const effectiveSignal = signal ?? receivedSignal ?? null;
      const { turnCompleted } = turn;
      const succeeded =
        !internalError &&
        !spawnError &&
        exitCode === 0 &&
        effectiveSignal === null &&
        turnCompleted === true;

      let replyReady = false;
      if (succeeded) {
        try {
          if (isSymlinkPath(opts.outputFile)) {
            throw new Error(`Refusing to read symbolic link output file: ${opts.outputFile}`);
          }
          if (fs.existsSync(opts.outputFile) && fs.statSync(opts.outputFile).size > 0) {
            replyReady = true;
          } else if (lastAgentMessage && lastAgentMessage.length > 0) {
            fs.writeFileSync(opts.outputFile, lastAgentMessage, "utf8");
            replyReady = true;
          }
        } catch (err) {
          if (!internalError) {
            internalError = err instanceof Error ? err : new Error(String(err));
          }
        }
      }

      let status;
      if (!internalError && succeeded && replyReady) {
        status = "completed";
      } else if (effectiveSignal) {
        status = "interrupted";
      } else {
        status = "failed";
      }

      const runnerExitCode = status === "completed" ? 0 : exitCode && exitCode !== 0 ? exitCode : 1;

      const trimmedStderr = stderrTail.trim();
      if (trimmedStderr && status !== "completed") {
        safeWriteErr(trimmedStderr);
      }
      if (spawnError) {
        safeWriteErr(`[codex-runner] spawn error: ${spawnError.message}`);
      }
      if (turnFailedMessage && status !== "completed") {
        safeWriteErr(`[codex-runner] ${turnFailedMessage}`);
      }
      if (succeeded && !replyReady && !internalError) {
        safeWriteErr(`[codex-runner] turn completed but no reply output was produced.`);
      }

      const stateError = internalError?.message ?? turnFailedMessage ?? spawnError?.message;
      let error = stateError ?? null;
      if (error === null && status !== "completed") {
        error = lastReportedError ?? (utf8Preview(trimmedStderr, 8 * 1024) || null);
        if (error === null) {
          if (effectiveSignal) {
            error = `Codex was interrupted by ${effectiveSignal}.`;
          } else if (exitCode !== 0) {
            error = `Codex exited with code ${exitCode}.`;
          } else if (!turnCompleted) {
            error = "Codex exited without reporting turn.completed.";
          } else if (!replyReady) {
            error = "Codex completed the turn without producing a reply.";
          }
        }
      }
      const durationMs = Math.round(performance.now() - startTime);
      const outcome = {
        status,
        exitCode: exitCode ?? null,
        signal: effectiveSignal,
        turnCompleted,
        replyReady,
      };
      Object.assign(turn, { ...outcome, finishedAt: new Date().toISOString(), durationMs, usage, error });
      journal.append({
        type: "run.finished",
        ...outcome,
        sessionId,
        outputFile: opts.outputFile,
        durationMs,
        usage,
        error,
      });
      journal.close();

      let finalPersistError = null;
      try {
        persistState({
          ...outcome,
          activeRun: null,
          ...(stateError === undefined ? {} : { error: stateError }),
        });
      } catch (err) {
        finalPersistError = err;
        safeWriteErr(`[codex-runner] failed to persist final state: ${err.message}`);
      } finally {
        lock?.release();
      }

      if (internalError || finalPersistError) {
        reject(internalError ?? finalPersistError);
        return;
      }

      const emitFooter = (line) => {
        try {
          rawOut(line);
        } catch {
          // ignore
        }
      };

      emitFooter("--- CODEX_RUNNER_RESULT ---");
      emitFooter(`STATUS=${status}`);
      emitFooter(`EXIT_CODE=${exitCode ?? "null"}`);
      emitFooter(`SIGNAL=${effectiveSignal ?? "none"}`);
      emitFooter(`TURN_COMPLETED=${turnCompleted}`);
      emitFooter(`REPLY_READY=${replyReady}`);
      emitFooter(`ACTION=${opts.action}`);
      emitFooter(`MODE=${opts.mode}`);
      emitFooter(`MODEL=${opts.model}`);
      emitFooter(`EFFORT=${opts.effort}`);
      emitFooter(`CWD=${opts.cwd}`);
      emitFooter(`SESSION_ID=${sessionId ?? ""}`);
      emitFooter(`OUTPUT_FILE=${opts.outputFile}`);
      emitFooter(`RUN_ID=${runId}`);
      emitFooter(`EVENTS_FILE=${opts.eventsFile}`);
      if (opts.stateFile) {
        emitFooter(`STATE_FILE=${opts.stateFile}`);
      }
      emitFooter("--- END_CODEX_RUNNER_RESULT ---");

      resolve({
        status,
        exitCode,
        runnerExitCode,
        signal: effectiveSignal,
        turnCompleted,
        replyReady,
        sessionId,
        runId,
        eventsFile: opts.eventsFile,
        outputFile: opts.outputFile,
        stateFile: opts.stateFile,
      });
    };

    if (!child) {
      void finalize(null, null);
      return;
    }

    child.on("error", (err) => {
      void finalize(null, null, err);
    });

    child.on("close", (code, signal) => {
      void finalize(code, signal, null);
    });
  });
}

function printUsage() {
  process.stdout.write(
    [
      "Usage: node codex-runner.mjs --request-file <json>",
      "   or: node codex-runner.mjs --action <exec|resume|review> --cwd <dir> [options]",
      "",
      "Options:",
      "  --request-file <json>              JSON file specifying options and optional inline prompt (recommended; avoids shell interpolation)",
      "  --action <exec|resume|review>      Codex action to execute (required)",
      "  --cwd <dir>                        Working directory (required for exec/review; optional on resume if in state file)",
      "  --mode <mode>                      Sandbox/approval mode: read-only (default) | auto-review | workspace-write | danger-full-access (review forces read-only)",
      "  --session <uuid>                   Session UUID for resume (optional if stored in --state-file)",
      "  --prompt-file <path>               UTF-8 prompt file piped via stdin (mutually exclusive with --review-target)",
      "  --prompt-source <source>          Parent or side pane prompt origin: parent (default) | panel_user",
      "  --output-file <path>               Output file for final message (-o)",
      "  --events-file <path>               JSONL event journal (defaults to a sibling of --output-file)",
      "  --state-file <path>                Durable JSON state file storing sessionId/cwd/mode/model/effort",
      "  --expected-last-run-id <value>     Require this latest run ID in --state-file (empty means no prior run ID)",
      "  --model <model>                    Model override (default: gpt-6.2-sol)",
      "  --effort <level>                   Reasoning effort: low|medium|high|xhigh|max|ultra (default: high)",
      "  --review-target <target>           Review target: uncommitted | base:<branch> | commit:<sha>",
      "  --skip-git-repo-check              Pass --skip-git-repo-check through to codex",
      "  --codex-bin <path>                 Explicit Codex executable/script override",
      "",
    ].join("\n"),
  );
}

async function main() {
  try {
    const rawOpts = parseCliArgs(process.argv.slice(2));
    if (rawOpts.help) {
      printUsage();
      process.exitCode = 0;
      return;
    }
    const result = await runCodex(rawOpts);
    process.exitCode = result.runnerExitCode;
  } catch (err) {
    process.stderr.write(`[codex-runner] error: ${err.message}\n`);
    process.exitCode = err.code === "STALE_THREAD_STATE" ? 3 : 2;
  }
}

const isDirectEntry =
  process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isDirectEntry) {
  process.stdout.on("error", (err) => {
    if (err?.code !== "EPIPE") throw err;
  });
  process.stderr.on("error", (err) => {
    if (err?.code !== "EPIPE") throw err;
  });
  main();
}
