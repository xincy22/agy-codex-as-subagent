#!/usr/bin/env node
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath, pathToFileURL } from "node:url";

const SELF_SCRIPT_PATH = fileURLToPath(import.meta.url);

export const DEFAULT_MODEL = "gpt-6.2-sol";
export const DEFAULT_EFFORT = "high";
export const DEFAULT_MAX_LINE_BYTES = 16 * 1024 * 1024;

const VALID_ACTIONS = new Set(["exec", "resume", "review"]);
const VALID_PROMPT_SOURCES = new Set(["parent", "panel_user"]);
const VALID_MODES = new Set(["read-only", "auto-review", "workspace-write", "danger-full-access"]);
const VALID_EFFORTS = new Set(["low", "medium", "high", "xhigh", "max", "ultra"]);
const VALID_TRANSPORTS = new Set(["auto", "app-server", "exec"]);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const QUEUE_FILE_RE = /^q-\d{13,}-[0-9a-f]{8}\.json$/;
const QUEUE_CLAIM_PREFIX = "claiming-";
const QUEUE_CLAIM_TIMEOUT_MS = 15_000;
const CONTROL_STEER_RE = /^steer-([a-zA-Z0-9_-]{1,64})\.json$/;
const CONTROL_INTERRUPT_RE = /^interrupt-([a-zA-Z0-9_-]{1,64})\.json$/;
const APP_SERVER_INIT_TIMEOUT_MS = 4000;
const CONTROL_POLL_INTERVAL_MS = 150;
const CONTROL_ACK_TIMEOUT_MS = 60_000;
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
    transport: undefined,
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
    ["--transport", "transport"],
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
    "transport",
    "queueClaimFile",
    "queueAuthFile",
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
    transport: parsed.transport,
    queueClaimFile: parsed.queueClaimFile,
    queueAuthFile: parsed.queueAuthFile,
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
    ...(cliOpts.transport !== undefined ? { transport: cliOpts.transport } : {}),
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

  const transport = rawOpts.transport ?? process.env.CODEX_RUNNER_TRANSPORT ?? "auto";
  if (!VALID_TRANSPORTS.has(transport)) {
    throw new Error(
      `Invalid --transport "${transport}". Expected one of: ${[...VALID_TRANSPORTS].join(", ")}.`,
    );
  }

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
    transport,
  };
}

export function buildAppServerModeConfig(mode) {
  if (mode === "auto-review") {
    return {
      sandbox: "workspace-write",
      approvalPolicy: "on-request",
      approvalsReviewer: "auto_review",
    };
  }
  if (mode === "workspace-write") {
    return {
      sandbox: "workspace-write",
      approvalPolicy: "never",
    };
  }
  if (mode === "danger-full-access") {
    return {
      sandbox: "danger-full-access",
      approvalPolicy: "never",
    };
  }
  return {
    sandbox: "read-only",
    approvalPolicy: "never",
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
  onOversizedFrame = () => {},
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
          onOversizedFrame(discardedBytes);
        } else {
          buffered += tail;
          bufferedBytes += tailBytes;
        }
        return;
      }

      const segment = text.slice(start, nlIndex);
      const segmentBytes = Buffer.byteLength(segment, "utf8");
      if (bufferedBytes + segmentBytes > maxLineBytes) {
        onOversizedFrame(bufferedBytes + segmentBytes);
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

export function writeStateFileAtomic(stateFile, data, directoryIsSafe = null) {
  if (!stateFile) {
    return;
  }
  const dir = path.dirname(stateFile);
  const verifyDirectory = () => {
    if (directoryIsSafe && !directoryIsSafe()) throw new Error(`Unsafe directory: ${dir}`);
  };
  if (!directoryIsSafe) fs.mkdirSync(dir, { recursive: true });
  const tmpFile = path.join(dir, `.tmp-${process.pid}-${crypto.randomBytes(8).toString("hex")}`);
  const serialized = `${JSON.stringify(data, null, 2)}\n`;
  verifyDirectory();
  const fd = fs.openSync(tmpFile, "wx", 0o600);
  try {
    try {
      if (process.platform !== "win32") {
        try { fs.fchmodSync(fd, 0o600); } catch {}
      }
      fs.writeFileSync(fd, serialized, "utf8");
    } finally {
      fs.closeSync(fd);
    }

    for (let attempt = 0; attempt < RENAME_RETRIES; attempt += 1) {
      try {
        verifyDirectory();
        fs.renameSync(tmpFile, stateFile);
        return;
      } catch (err) {
        if (attempt === RENAME_RETRIES - 1 || !["EPERM", "EACCES", "EBUSY"].includes(err.code)) throw err;
        sleepSync(20 * (attempt + 1));
      }
    }
  } catch (err) {
    try {
      verifyDirectory();
      fs.unlinkSync(tmpFile);
    } catch {
      // Ignore cleanup errors.
    }
    throw err;
  }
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
        inputTokens: Number(usage.input_tokens ?? usage.inputTokens) || 0,
        cachedInputTokens: Number(usage.cached_input_tokens ?? usage.cachedInputTokens) || 0,
        outputTokens: Number(usage.output_tokens ?? usage.outputTokens) || 0,
      }
    : null;
}

function extractUserInputText(content) {
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (part && typeof part === "object" && typeof part.text === "string" ? part.text : ""))
    .filter(Boolean)
    .join("\n");
}

function extractReasoningText(item) {
  const parts = [];
  for (const field of [item?.summary, item?.content]) {
    if (typeof field === "string" && field.trim()) {
      parts.push(field.trim());
    } else if (Array.isArray(field)) {
      for (const entry of field) {
        if (typeof entry === "string" && entry.trim()) parts.push(entry.trim());
        else if (entry && typeof entry === "object" && typeof entry.text === "string" && entry.text.trim()) {
          parts.push(entry.text.trim());
        }
      }
    }
  }
  return parts.join("\n");
}

export function normalizeAppServerNotification(method, params, context = {}) {
  if (!params || typeof params !== "object") return null;
  if (method === "turn/started") {
    const turnId = typeof params.turn?.id === "string" ? params.turn.id : null;
    return { type: "turn.started", ...(turnId ? { turnId } : {}) };
  }
  if (method === "error") {
    if (params.willRetry === true) return null;
    const message = params.error?.message ?? params.message ?? "error";
    return { type: "error", message: utf8Preview(message, 8 * 1024) || "error" };
  }
  if (method !== "item/started" && method !== "item/completed") return null;

  const phase = method === "item/started" ? "started" : "completed";
  const item = params.item;
  if (!item || typeof item !== "object" || typeof item.type !== "string") return null;
  const base = { type: "item", phase, ...(typeof item.id === "string" ? { itemId: item.id } : {}) };
  const status = typeof item.status === "string" ? item.status : null;

  switch (item.type) {
    case "userMessage": {
      if (phase !== "completed") return null;
      const isSteer = typeof item.clientId === "string" && item.clientId.startsWith("steer:");
      const isExtra = Boolean(context.seenInitialUserMessage);
      if (!isSteer && !isExtra) return null;
      const text = extractUserInputText(item.content);
      if (!text.trim()) return null;
      return {
        ...base,
        kind: "user_steer",
        promptSource: "panel_user",
        text: utf8Preview(text, 16 * 1024),
      };
    }
    case "commandExecution":
      return {
        ...base,
        kind: "command",
        command: typeof item.command === "string" ? item.command : null,
        status,
        exitCode: Number.isInteger(item.exitCode) ? item.exitCode : null,
        outputPreview: utf8Preview(item.aggregatedOutput ?? "", 4 * 1024),
      };
    case "fileChange":
      return {
        ...base,
        kind: "file_change",
        status,
        changes: Array.isArray(item.changes)
          ? item.changes
              .filter((change) => typeof change?.path === "string")
              .map((change) => {
                const kind = typeof change.kind === "string"
                  ? change.kind
                  : typeof change.kind?.type === "string"
                    ? change.kind.type
                    : undefined;
                return { path: change.path, ...(kind ? { kind } : {}) };
              })
          : [],
      };
    case "reasoning": {
      const text = extractReasoningText(item);
      if (!text && phase === "started") return null;
      return { ...base, kind: "reasoning", text: utf8Preview(text, 8 * 1024) };
    }
    case "agentMessage": {
      const text = typeof item.text === "string" ? item.text : "";
      if (!text && phase === "started") return null;
      return {
        ...base,
        kind: "agent_message",
        ...(typeof item.phase === "string" ? { messagePhase: item.phase } : {}),
        text: utf8Preview(text, 16 * 1024),
      };
    }
    case "mcpToolCall":
      return {
        ...base,
        kind: "tool",
        name: [item.server, item.tool].filter(Boolean).join("/") || "mcp",
        status,
      };
    case "webSearch":
      return {
        ...base,
        kind: "tool",
        name: typeof item.query === "string" && item.query ? `webSearch: ${safeString(item.query, 80)}` : "webSearch",
        status,
      };
    case "hookPrompt":
      return null;
    default: {
      const name = item.tool ?? item.name ?? item.type;
      return { ...base, kind: "tool", name: typeof name === "string" ? name : item.type, status };
    }
  }
}

function buildServerRequestReply(method) {
  switch (method) {
    case "item/commandExecution/requestApproval":
    case "item/fileChange/requestApproval":
      return { result: { decision: "decline" } };
    case "item/permissions/requestApproval":
      return { result: { permissions: {}, scope: "turn" } };
    case "item/tool/requestUserInput":
      return { result: { answers: {} } };
    case "mcpServer/elicitation/request":
      return { result: { action: "decline" } };
    case "execCommandApproval":
    case "applyPatchApproval":
      return { result: { decision: "denied" } };
    default:
      return { error: { code: -32601, message: `Unsupported server request in headless runner: ${method}` } };
  }
}

function sha256(text) {
  return crypto.createHash("sha256").update(text).digest("hex");
}

function sameFile(left, right) {
  return left.dev === right.dev && left.ino === right.ino;
}

function isInsidePath(filePath, directory) {
  const relative = path.relative(directory, filePath);
  return relative === "" ||
    (relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative));
}

function isThreadDirControlSafe(threadDir, cwd, options) {
  if (!threadDir || !cwd) return false;
  try {
    const realThreadDir = fs.realpathSync.native(threadDir);
    const realCwd = fs.realpathSync.native(cwd);
    if (isInsidePath(realThreadDir, realCwd)) return false;
    if (options.allowTmpControl === true || process.env.CODEX_RUNNER_ALLOW_TMP_CONTROL === "1") {
      return true;
    }
    for (const tmp of ["/tmp", os.tmpdir()]) {
      try {
        if (isInsidePath(realThreadDir, fs.realpathSync.native(tmp))) return false;
      } catch (err) {
        if (err.code !== "ENOENT") return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

function watchCanonicalDirectory(directory, parentIsSafe = () => true) {
  let expected;
  return () => {
    try {
      if (!parentIsSafe() || fs.realpathSync.native(directory) !== directory) return false;
      const current = fs.lstatSync(directory, { bigint: true });
      if (!current.isDirectory() || (expected && !sameFile(expected, current))) return false;
      expected ??= current;
      return true;
    } catch {
      return false;
    }
  };
}

function readSafeJsonFile(filePath, canonicalSubdir, directoryIsSafe, { touch = false } = {}) {
  let fd;
  try {
    if (!directoryIsSafe()) return null;
    const info = fs.lstatSync(filePath, { bigint: true });
    if (!info.isFile() || info.nlink !== 1n) return null;
    const { O_RDONLY, O_NOFOLLOW = 0, O_NONBLOCK = 0 } = fs.constants;
    fd = fs.openSync(filePath, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    const opened = fs.fstatSync(fd, { bigint: true });
    const realFile = fs.realpathSync.native(filePath);
    if (!opened.isFile() || opened.nlink !== 1n || !sameFile(opened, info) ||
        !realFile.startsWith(canonicalSubdir + path.sep) || realFile !== filePath ||
        !directoryIsSafe()) {
      return null;
    }
    if (touch) {
      const now = new Date();
      fs.futimesSync(fd, now, now);
    }
    const parsed = JSON.parse(fs.readFileSync(fd, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function unlinkQueueOrControlFile(filePath, directoryIsSafe) {
  try {
    if (!directoryIsSafe()) return false;
    fs.unlinkSync(filePath);
    return true;
  } catch {
    return false;
  }
}

function writeControlAck(controlDir, directoryIsSafe, id, payload) {
  try {
    writeStateFileAtomic(path.join(controlDir, `ack-${id}.json`), {
      id, ...payload, ts: new Date().toISOString(),
    }, directoryIsSafe);
  } catch {
    // Best-effort acknowledgment.
  }
}

function createControlInbox({ threadDir, threadIsSafe, runId, onSteer, onInterrupt }) {
  if (!threadDir) {
    return { start() {}, stop() {}, sweepPending() {} };
  }
  const controlDir = path.join(threadDir, "control");
  const directoryIsSafe = watchCanonicalDirectory(controlDir, threadIsSafe);
  const processing = new Set();
  let timer = null;
  let stopped = false;
  let nextPruneAt = 0;

  const listControlFiles = () => {
    try {
      return directoryIsSafe() ? fs.readdirSync(controlDir).sort() : [];
    } catch {
      return [];
    }
  };
  const tryUnlink = (filePath) => unlinkQueueOrControlFile(filePath, directoryIsSafe);
  const ack = (id, payload) => writeControlAck(controlDir, directoryIsSafe, id, payload);

  const pollOnce = () => {
    if (stopped) return;
    const now = Date.now();
    const pruneAcks = now >= nextPruneAt;
    if (pruneAcks) nextPruneAt = now + 5000;
    for (const name of listControlFiles()) {
      if (pruneAcks && /^ack-[a-zA-Z0-9_-]{1,64}\.json$/.test(name)) {
        const ackPath = path.join(controlDir, name);
        try {
          if (directoryIsSafe() && now - fs.lstatSync(ackPath).mtimeMs > CONTROL_ACK_TIMEOUT_MS) {
            tryUnlink(ackPath);
          }
        } catch {
          // An acknowledgment may have already been collected.
        }
        continue;
      }
      if (processing.has(name)) continue;
      const steerMatch = CONTROL_STEER_RE.exec(name);
      const interruptMatch = CONTROL_INTERRUPT_RE.exec(name);
      if (!steerMatch && !interruptMatch) continue;
      const fullPath = path.join(controlDir, name);
      const payload = readSafeJsonFile(fullPath, controlDir, directoryIsSafe);
      if (!payload) {
        tryUnlink(fullPath);
        continue;
      }
      const id = (steerMatch ?? interruptMatch)[1];
      if (payload.runId && payload.runId !== runId) {
        tryUnlink(fullPath);
        ack(id, {
          ok: false,
          code: "turn_inactive",
          error: "Target turn is no longer active.",
        });
        continue;
      }
      processing.add(name);
      if (interruptMatch) {
        if (!tryUnlink(fullPath)) {
          processing.delete(name);
          continue;
        }
        Promise.resolve(onInterrupt(id, payload))
          .then((outcome) => ack(id, outcome ?? { ok: true }))
          .catch((err) => ack(id, { ok: false, code: "interrupt_failed", error: err.message }))
          .finally(() => processing.delete(name));
      } else {
        Promise.resolve(onSteer(id, payload))
          .then((outcome) => {
            if (outcome === "defer") return;
            tryUnlink(fullPath);
            ack(id, outcome ?? { ok: true });
          })
          .catch((err) => {
            tryUnlink(fullPath);
            ack(id, { ok: false, code: "steer_failed", error: err.message });
          })
          .finally(() => processing.delete(name));
      }
    }
  };

  return {
    start() {
      if (timer || stopped) return;
      timer = setInterval(pollOnce, CONTROL_POLL_INTERVAL_MS);
      timer.unref?.();
      pollOnce();
    },
    stop() {
      stopped = true;
      clearInterval(timer);
      timer = null;
    },
    sweepPending() {
      for (const name of listControlFiles()) {
        if (processing.has(name)) continue;
        const match = CONTROL_STEER_RE.exec(name) ?? CONTROL_INTERRUPT_RE.exec(name);
        if (!match) continue;
        const fullPath = path.join(controlDir, name);
        const payload = readSafeJsonFile(fullPath, controlDir, directoryIsSafe);
        if (!payload || !payload.runId || payload.runId === runId) {
          tryUnlink(fullPath);
          ack(match[1], {
            ok: false,
            code: "turn_inactive",
            error: "Turn has already finished.",
          });
        }
      }
    },
  };
}

function trustedAuthDirectory(options) {
  return path.resolve(options.trustedAuthDir || process.env.CODEX_RUNNER_TRUSTED_AUTH_DIR ||
    path.join(os.homedir(), ".gemini", "config", "plugin-data", "codex-as-subagent", "full-access-queue"));
}

function validateQueueAuthorization(threadDir, cwd, itemId, item, options) {
  const directory = trustedAuthDirectory(options);
  const directoryIsSafe = watchCanonicalDirectory(directory);
  if (item.id !== itemId || !directoryIsSafe() ||
      !isThreadDirControlSafe(directory, cwd, options)) return null;
  const filePath = path.join(directory, `${sha256(`${threadDir}:${itemId}`)}.json`);
  const record = readSafeJsonFile(filePath, directory, directoryIsSafe);
  if (record?.id !== itemId || record.threadDir !== threadDir ||
      record.mode !== "danger-full-access" || record.promptSha256 !== sha256(item.prompt) ||
      (item.createdAt !== undefined && record.createdAt !== item.createdAt) ||
      typeof record.createdAt !== "string" || typeof record.expiresAt !== "string" ||
      !Number.isFinite(Date.parse(record.createdAt)) || !(Date.parse(record.expiresAt) > Date.now())) {
    return null;
  }
  return { filePath, directoryIsSafe };
}

function restoreQueueClaim(claimFile, queueIsSafe) {
  if (!claimFile) return false;
  const queueDir = path.dirname(claimFile);
  const srcPath = path.join(queueDir, path.basename(claimFile).slice(QUEUE_CLAIM_PREFIX.length));
  try {
    if (!queueIsSafe()) return false;
    const info = fs.lstatSync(claimFile);
    if (!info.isFile() || info.nlink !== 1 || fs.realpathSync.native(claimFile) !== claimFile) return false;
    if (fs.lstatSync(srcPath, { throwIfNoEntry: false })) return false;
    if (!queueIsSafe()) return false;
    fs.renameSync(claimFile, srcPath);
    return true;
  } catch {
    return false;
  }
}

function consumeQueueClaim(claimFile, queueIsSafe, authFile) {
  if (authFile && !unlinkQueueOrControlFile(authFile.filePath, authFile.directoryIsSafe)) {
    throw new Error(`Queued turn authorization could not be consumed: ${authFile.filePath}`);
  }
  if (!unlinkQueueOrControlFile(claimFile, queueIsSafe)) {
    throw new Error(`Queued turn claim could not be consumed: ${claimFile}`);
  }
}

function queueItemMode(item) {
  return VALID_MODES.has(item.mode) ? item.mode : "auto-review";
}

async function dispatchNextQueuedTurn(opts, runId, threadIsSafe, options, safeWriteErr) {
  const { stateFile, cwd, codexBin, transport, skipGitRepoCheck } = opts;
  const threadDir = path.dirname(stateFile);
  const queueDir = path.join(threadDir, "queue");
  const queueIsSafe = watchCanonicalDirectory(queueDir, threadIsSafe);
  const listQueue = () => queueIsSafe() ? fs.readdirSync(queueDir) : [];

  let entries;
  try {
    for (const name of listQueue()) {
      if (!name.startsWith(QUEUE_CLAIM_PREFIX) ||
          !QUEUE_FILE_RE.test(name.slice(QUEUE_CLAIM_PREFIX.length))) continue;
      const claimFile = path.join(queueDir, name);
      try {
        if (queueIsSafe() && Date.now() - fs.lstatSync(claimFile).mtimeMs > QUEUE_CLAIM_TIMEOUT_MS) {
          restoreQueueClaim(claimFile, queueIsSafe);
        }
      } catch {
        // Another runner may have accepted the claim.
      }
    }
    entries = listQueue().filter((name) => QUEUE_FILE_RE.test(name)).sort();
  } catch {
    return null;
  }

  for (const name of entries) {
    const srcPath = path.join(queueDir, name);
    const claimedPath = path.join(queueDir, QUEUE_CLAIM_PREFIX + name);
    try {
      if (!queueIsSafe() || fs.lstatSync(claimedPath, { throwIfNoEntry: false })) continue;
      const info = fs.lstatSync(srcPath);
      if (!info.isFile() || info.nlink !== 1 || !queueIsSafe()) continue;
      fs.renameSync(srcPath, claimedPath);
    } catch {
      continue;
    }

    const item = readSafeJsonFile(claimedPath, queueDir, queueIsSafe, { touch: true });
    if (!item || typeof item.prompt !== "string" || !item.prompt.trim()) {
      unlinkQueueOrControlFile(claimedPath, queueIsSafe);
      continue;
    }

    const mode = queueItemMode(item);
    let authFile;
    if (mode === "danger-full-access") {
      const itemId = name.slice(0, -".json".length);
      authFile = validateQueueAuthorization(threadDir, cwd, itemId, item, options);
      if (!authFile) {
        safeWriteErr(`[codex-runner] refusing full-access queue item ${itemId}: missing or invalid trusted authorization`);
        unlinkQueueOrControlFile(claimedPath, queueIsSafe);
        continue;
      }
    }

    const stem = `turn-${Date.now()}-q-${crypto.randomBytes(4).toString("hex")}`;
    const requestFile = path.join(threadDir, `${stem}-request.json`);
    const request = {
      action: "resume",
      cwd,
      mode,
      promptSource: VALID_PROMPT_SOURCES.has(item.promptSource) ? item.promptSource : "panel_user",
      ...(typeof item.model === "string" && item.model ? { model: item.model } : {}),
      ...(VALID_EFFORTS.has(item.effort) ? { effort: item.effort } : {}),
      ...(skipGitRepoCheck ? { skipGitRepoCheck: true } : {}),
      ...(codexBin ? { codexBin } : {}),
      ...(transport ? { transport } : {}),
      stateFile,
      expectedLastRunId: runId,
      outputFile: path.join(threadDir, `${stem}-output.md`),
      eventsFile: path.join(threadDir, `${stem}-events.jsonl`),
      prompt: item.prompt,
      queueClaimFile: claimedPath,
      ...(authFile ? { queueAuthFile: authFile.filePath } : {}),
    };

    let requestCreated = false;
    try {
      if (!queueIsSafe()) throw new Error(`Unsafe queue directory: ${queueDir}`);
      const fd = fs.openSync(requestFile, "wx", 0o600);
      requestCreated = true;
      try {
        fs.writeFileSync(fd, `${JSON.stringify(request)}\n`, "utf8");
      } finally {
        fs.closeSync(fd);
      }
    } catch (err) {
      safeWriteErr(`[codex-runner] queue request write failed: ${err.message}`);
      if (requestCreated) unlinkQueueOrControlFile(requestFile, threadIsSafe);
      restoreQueueClaim(claimedPath, queueIsSafe);
      return null;
    }

    try {
      const env = { ...process.env, ELECTRON_RUN_AS_NODE: "1" };
      if (options.allowTmpControl === true) env.CODEX_RUNNER_ALLOW_TMP_CONTROL = "1";
      if (options.trustedAuthDir) env.CODEX_RUNNER_TRUSTED_AUTH_DIR = trustedAuthDirectory(options);
      delete env.NODE_OPTIONS;
      delete env.ANTIGRAVITY_SIDECAR_UI_TOKEN;
      delete env.ANTIGRAVITY_CSRF_TOKEN;
      if (!queueIsSafe()) throw new Error(`Unsafe queue directory: ${queueDir}`);
      const spawnRunner = options.spawnQueueRunner ?? spawn;
      const nextChild = spawnRunner(process.execPath, [SELF_SCRIPT_PATH, "--request-file", requestFile], {
        cwd,
        detached: true,
        stdio: "ignore",
        shell: false,
        windowsHide: true,
        env,
      });
      await new Promise((resolve, reject) => {
        nextChild.on("error", reject);
        nextChild.once("spawn", () => {
          nextChild.on("error", () => {});
          nextChild.off("error", reject);
          resolve();
        });
      });
      nextChild.unref();
      return { stem, requestFile };
    } catch (err) {
      safeWriteErr(`[codex-runner] queue dispatch spawn failed: ${err.message}`);
      unlinkQueueOrControlFile(requestFile, threadIsSafe);
      restoreQueueClaim(claimedPath, queueIsSafe);
      return null;
    }
  }
  return null;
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

function isInsideGitRepo(dir) {
  let ancestor = fs.realpathSync.native(dir);
  while (true) {
    const git = fs.statSync(path.join(ancestor, ".git"), { throwIfNoEntry: false });
    if (git?.isDirectory() || git?.isFile()) return true;
    const parent = path.dirname(ancestor);
    if (parent === ancestor) return false;
    ancestor = parent;
  }
}

function removeExistingOutput(filePath) {
  const info = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (!info) return;
  if (!info.isFile()) throw new Error(`--output-file must be a regular file: ${filePath}`);
  fs.unlinkSync(filePath);
}

function bindAppServerOutput(filePath) {
  const canonicalPath = path.join(fs.realpathSync.native(path.dirname(filePath)), path.basename(filePath));
  const { O_CREAT, O_EXCL, O_WRONLY, O_NOFOLLOW = 0 } = fs.constants;
  const fd = fs.openSync(filePath, O_CREAT | O_EXCL | O_WRONLY | O_NOFOLLOW, 0o600);
  try {
    return { fd, canonicalPath, info: fs.fstatSync(fd, { bigint: true }) };
  } catch (err) {
    fs.closeSync(fd);
    throw err;
  }
}

function isBoundOutput(filePath, boundOutput) {
  const info = fs.lstatSync(filePath, { bigint: true, throwIfNoEntry: false });
  return info?.isFile() && info.nlink === 1n && sameFile(info, boundOutput.info) &&
    fs.realpathSync.native(filePath) === boundOutput.canonicalPath;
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
  const trustOptions = {
    allowTmpControl: io.allowTmpControl ?? rawOpts.allowTmpControl,
    trustedAuthDir: io.trustedAuthDir ?? rawOpts.trustedAuthDir,
    spawnQueueRunner: io.spawnQueueRunner,
  };
  const canonicalStateFile = rawOpts.stateFile ? canonicalizePath(rawOpts.stateFile) : null;
  const threadDir = canonicalStateFile ? path.dirname(canonicalStateFile) : null;
  const threadIsCanonical = threadDir ? watchCanonicalDirectory(threadDir) : () => false;
  let lock;
  let claimFile;
  let queueIsSafe;
  let realCwd;

  let opts;
  let existingState;
  let promptBuffer;
  let codexArgs;
  let authFile;

  try {
    if (rawOpts.queueClaimFile !== undefined) {
      const queueDir = threadDir && path.join(threadDir, "queue");
      const suppliedClaim = rawOpts.queueClaimFile;
      const claimName = typeof suppliedClaim === "string" ? path.basename(suppliedClaim) : "";
      const rawCwd = rawOpts.cwd ?? readStateFile(canonicalStateFile)?.cwd;
      realCwd = rawCwd && fs.realpathSync.native(rawCwd);
      queueIsSafe = queueDir && watchCanonicalDirectory(queueDir,
        () => threadIsCanonical() && isThreadDirControlSafe(threadDir, realCwd, trustOptions));
      if (!queueIsSafe || !claimName.startsWith(QUEUE_CLAIM_PREFIX) ||
          !QUEUE_FILE_RE.test(claimName.slice(QUEUE_CLAIM_PREFIX.length)) ||
          suppliedClaim !== path.join(queueDir, claimName) || !queueIsSafe()) {
        throw new Error("Invalid or unsafe queued turn claim.");
      }
      claimFile = suppliedClaim;
    } else if (rawOpts.queueAuthFile !== undefined) {
      throw new Error("Queued turn authorization requires a queue claim.");
    }
    const { hasExpectedLastRunId, expectedLastRunId } = normalizeLastRunExpectation(rawOpts);
    lock = acquireStateLock(canonicalStateFile);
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
    realCwd = fs.realpathSync.native(opts.cwd);
    if (opts.action !== "review" && !opts.skipGitRepoCheck && !isInsideGitRepo(realCwd)) {
      throw new Error("Not inside a trusted Git repository; pass --skip-git-repo-check to run here.");
    }
    codexArgs = buildCodexArgs({ ...opts, cwd: realCwd });
    if (opts.promptFile) {
      promptBuffer = fs.readFileSync(opts.promptFile);
    } else if (opts.inlinePrompt !== null) {
      promptBuffer = Buffer.from(opts.inlinePrompt, "utf8");
    } else {
      promptBuffer = null;
    }

    fs.mkdirSync(path.dirname(opts.outputFile), { recursive: true });
    if (claimFile) {
      const queueDir = path.dirname(claimFile);
      const item = readSafeJsonFile(claimFile, queueDir, queueIsSafe);
      if (typeof item?.prompt !== "string" || !item.prompt.trim() || opts.action !== "resume" ||
          opts.inlinePrompt !== item.prompt || opts.mode !== queueItemMode(item)) {
        throw new Error("Queued turn request does not match its claim.");
      }
      if (opts.mode === "danger-full-access") {
        const itemId = path.basename(claimFile).slice(QUEUE_CLAIM_PREFIX.length, -".json".length);
        authFile = validateQueueAuthorization(threadDir, realCwd, itemId, item, trustOptions);
        if (!authFile || rawOpts.queueAuthFile !== authFile.filePath) {
          unlinkQueueOrControlFile(claimFile, queueIsSafe);
          throw new Error(`Refusing full-access queue item ${itemId}: missing or invalid trusted authorization.`);
        }
      }
    }
  } catch (err) {
    restoreQueueClaim(claimFile, queueIsSafe);
    lock?.release();
    throw err;
  }

  const threadIsSafe = () => threadIsCanonical() && isThreadDirControlSafe(threadDir, realCwd, trustOptions);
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
  let lastFinalAnswer = null;
  let stderrTail = "";
  let finalized = false;
  let internalError = null;
  let childPid = null;
  let terminationPromise = null;
  let activeTransport = opts.action === "review" || opts.transport === "exec" ? "exec" : "app-server";
  let activeTurnId = null;
  let externalInterruptRequested = false;
  let shuttingDownAppServer = false;
  let appServerOutcome = null;
  let appServerFrameTooLarge = false;
  let child = null;
  let boundOutput = null;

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
      transport: activeTransport,
      outputFile: opts.outputFile,
      ...(opts.skipGitRepoCheck ? { skipGitRepoCheck: true } : {}),
      updatedAt: new Date().toISOString(),
      turns: [...previousTurns, { ...turn, sessionId, transport: activeTransport, journalError: journal.error }],
      ...(journal.error === null ? {} : { journalError: journal.error }),
      ...patch,
    };
    writeStateFileAtomic(opts.stateFile, nextState);
  };

  const persistRunningState = () => {
    const canInterrupt = threadIsSafe();
    persistState({
      status: "running",
      activeRun: {
        ...runDetails,
        transport: activeTransport,
        turnId: activeTurnId,
        canSteer: canInterrupt && activeTransport === "app-server" && Boolean(activeTurnId && sessionId),
        canInterrupt,
        pid: process.pid,
        childPid,
      },
    });
  };

  const startTermination = () => {
    if (!terminationPromise && child) {
      terminationPromise = terminateChildTree(child, { writeErr: safeWriteErr });
    }
    return terminationPromise ?? Promise.resolve();
  };

  const abortOnInternalError = (err) => {
    if (!internalError) {
      internalError = err instanceof Error ? err : new Error(String(err));
      safeWriteErr(`[codex-runner] internal error: ${internalError.message}`);
      startTermination();
    }
  };

  let receivedSignal = null;
  const wasCancelled = () => externalInterruptRequested || receivedSignal !== null;
  let activeInterruptHandler = () => {
    startTermination();
  };
  const onParentSignal = (sig) => {
    receivedSignal = sig;
    activeInterruptHandler();
  };
  process.on("SIGINT", onParentSignal);
  process.on("SIGTERM", onParentSignal);

  let resolvedCmd = null;
  try {
    resolvedCmd = resolveCodexCommand({ codexBin: opts.codexBin });
    removeExistingOutput(opts.outputFile);
    if (activeTransport === "app-server") {
      boundOutput = bindAppServerOutput(opts.outputFile);
    }
    persistRunningState();
    if (claimFile) consumeQueueClaim(claimFile, queueIsSafe, authFile);
    try {
      rawOut(`[codex-runner] accepted runId=${runId}`);
    } catch {
      // ignore closed stdout when detached
    }
  } catch (err) {
    restoreQueueClaim(claimFile, queueIsSafe);
    internalError = err;
  }

  const spawnChild = (args) => {
    const spawned = spawn(resolvedCmd.command, [...resolvedCmd.prefixArgs, ...args], {
      cwd: realCwd,
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
      detached: process.platform !== "win32",
      windowsHide: true,
    });
    child = spawned;
    terminationPromise = null;
    childPid = spawned?.pid ?? null;
    if (childPid !== null) {
      lock?.updateChildPid(childPid);
      try {
        persistRunningState();
      } catch (err) {
        abortOnInternalError(err);
      }
    }
    return spawned;
  };

  const runExecTransport = () => new Promise((resolveRun) => {
    activeTransport = "exec";
    activeTurnId = null;
    try {
      persistRunningState();
    } catch (err) {
      abortOnInternalError(err);
    }

    let execChild;
    try {
      execChild = spawnChild(codexArgs);
    } catch (err) {
      internalError = err;
      resolveRun({ exitCode: null, signal: null, spawnError: null });
      return;
    }

    const control = createControlInbox({
      threadDir,
      threadIsSafe,
      runId,
      onSteer: () => ({
        ok: false,
        code: "steer_unsupported",
        error: "Active turn is using exec transport and cannot be steered mid-turn; queue or stop instead.",
      }),
      onInterrupt: () => {
        externalInterruptRequested = true;
        startTermination();
        return { ok: true };
      },
    });
    control.start();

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

    const stderrDecoder = new StringDecoder("utf8");
    execChild.stdout.on("data", (chunk) => {
      try {
        framer.push(chunk);
      } catch (err) {
        abortOnInternalError(err);
      }
    });
    execChild.stderr.on("data", (chunk) => {
      const text = stderrDecoder.write(chunk);
      stderrTail += text;
      if (stderrTail.length > MAX_STDERR_BYTES) {
        stderrTail = stderrTail.slice(stderrTail.length - MAX_STDERR_BYTES);
      }
    });
    execChild.stdin.on("error", (err) => {
      if (err && (err.code === "EPIPE" || err.code === "ERR_STREAM_DESTROYED")) return;
      safeWriteErr(`[codex-runner] stdin error: ${err.message}`);
    });
    execChild.stdin.end(promptBuffer ?? undefined);

    let done = false;
    const finishExec = (exitCode, signal, spawnError) => {
      if (done) return;
      done = true;
      control.stop();
      control.sweepPending();
      try {
        framer.end();
        stderrTail += stderrDecoder.end();
      } catch (err) {
        if (!internalError) internalError = err instanceof Error ? err : new Error(String(err));
      }
      resolveRun({ exitCode, signal, spawnError });
    };

    execChild.on("error", (err) => finishExec(null, null, err));
    execChild.on("close", (code, signal) => finishExec(code, signal, null));
  });

  const runAppServerTransport = () => new Promise((resolveRun) => {
    activeTransport = "app-server";
    activeTurnId = null;

    let appChild;
    try {
      appChild = spawnChild(["app-server", "--stdio"]);
    } catch (err) {
      internalError = err;
      resolveRun({ exitCode: null, signal: null, spawnError: null });
      return;
    }

    let initialized = false;
    let done = false;
    let nextRpcId = 1;
    let seenInitialUserMessage = false;
    let shutdownTimer = null;
    const pendingRpc = new Map();
    const agentDeltaBuffers = new Map();

    const rejectAllPending = (err) => {
      for (const entry of pendingRpc.values()) {
        clearTimeout(entry.timer);
        entry.reject(err);
      }
      pendingRpc.clear();
    };

    const writeJsonRpc = (payload) => {
      if (!appChild?.stdin || appChild.stdin.destroyed || appChild.stdin.writableEnded) {
        throw new Error("app-server stdin is closed");
      }
      appChild.stdin.write(`${JSON.stringify(payload)}\n`);
    };

    const rpc = (method, params, timeoutMs = 30_000) => new Promise((res, rej) => {
      const id = nextRpcId++;
      const timer = timeoutMs > 0
        ? setTimeout(() => {
            pendingRpc.delete(id);
            rej(new Error(`app-server RPC "${method}" timed out after ${timeoutMs}ms`));
          }, timeoutMs)
        : null;
      timer?.unref?.();
      pendingRpc.set(id, { resolve: res, reject: rej, method, timer });
      try {
        writeJsonRpc({ jsonrpc: "2.0", id, method, params });
      } catch (err) {
        clearTimeout(timer);
        pendingRpc.delete(id);
        rej(err);
      }
    });

    const beginGracefulShutdown = () => {
      if (shuttingDownAppServer) return;
      shuttingDownAppServer = true;
      try {
        if (!appChild.stdin.destroyed && !appChild.stdin.writableEnded) {
          appChild.stdin.end();
        }
      } catch {
        // ignore
      }
      shutdownTimer = setTimeout(() => {
        startTermination();
      }, 600);
      shutdownTimer.unref?.();
    };

    const requestInterrupt = () => {
      if (shuttingDownAppServer || appServerOutcome) return Promise.resolve();
      if (sessionId && activeTurnId) {
        return rpc("turn/interrupt", { threadId: sessionId, turnId: activeTurnId }, 4000).catch((err) => {
          if (!appServerOutcome) {
            startTermination();
            throw err;
          }
        });
      }
      startTermination();
      return Promise.resolve();
    };

    activeInterruptHandler = () => {
      void requestInterrupt().catch(() => {});
    };

    const control = createControlInbox({
      threadDir,
      threadIsSafe,
      runId,
      onSteer: async (id, payload) => {
        if (shuttingDownAppServer || appServerOutcome) {
          return { ok: false, code: "turn_inactive", error: "Turn is no longer active." };
        }
        if (!sessionId || !activeTurnId) {
          return "defer";
        }
        if (typeof payload.prompt !== "string" || !payload.prompt.trim()) {
          return { ok: false, code: "invalid_input", error: "Empty steer prompt." };
        }
        const res = await rpc("turn/steer", {
          threadId: sessionId,
          expectedTurnId: activeTurnId,
          clientUserMessageId: `steer:${id}`,
          input: [{ type: "text", text: payload.prompt }],
        }, 6000);
        try {
          rawOut(`[codex] steered turn ${activeTurnId}`);
        } catch {
          // ignore
        }
        return { ok: true, turnId: res?.turnId ?? activeTurnId };
      },
      onInterrupt: async () => {
        externalInterruptRequested = true;
        await requestInterrupt();
        return { ok: true };
      },
    });

    const canFallbackToExec = () =>
      !done && !initialized && !wasCancelled() && !appServerFrameTooLarge && !internalError &&
      opts.transport === "auto";

    const fallbackToExecIfAllowed = async (reason) => {
      if (!canFallbackToExec()) return;
      done = true;
      control.stop();
      clearTimeout(shutdownTimer);
      rejectAllPending(new Error(reason));
      await startTermination();
      if (wasCancelled()) {
        resolveRun({ exitCode: null, signal: receivedSignal, spawnError: null });
        return;
      }
      stderrTail = "";
      child = null;
      childPid = null;
      terminationPromise = null;
      activeInterruptHandler = () => { startTermination(); };
      resolveRun({ fallbackToExec: true });
    };

    const handleServerMessage = (msg) => {
      // JSON-RPC response to our client request
      if (msg.id !== undefined && msg.method === undefined) {
        const entry = pendingRpc.get(msg.id);
        if (!entry) return;
        pendingRpc.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) {
          const message = typeof msg.error?.message === "string"
            ? msg.error.message
            : JSON.stringify(msg.error);
          entry.reject(new Error(`app-server ${entry.method}: ${message}`));
        } else {
          entry.resolve(msg.result);
        }
        return;
      }

      // Server-initiated request (e.g., approval prompt in headless mode)
      if (msg.id !== undefined && typeof msg.method === "string") {
        const reply = buildServerRequestReply(msg.method);
        try {
          writeJsonRpc({ jsonrpc: "2.0", id: msg.id, ...reply });
        } catch {
          // ignore if closing
        }
        return;
      }

      // Server notification
      if (typeof msg.method !== "string") return;
      const { method, params } = msg;

      if (method === "thread/started" && typeof params?.thread?.id === "string" && !sessionId) {
        sessionId = params.thread.id;
        journal.append({ type: "session.bound", sessionId });
        persistRunningState();
        rawOut(`[codex] session=${sessionId}`);
        return;
      }

      if (method === "turn/started" && typeof params?.turn?.id === "string") {
        activeTurnId = params.turn.id;
        journal.append({ type: "turn.started", turnId: activeTurnId });
        persistRunningState();
        rawOut(`[codex] turn started`);
        return;
      }

      if (method === "item/agentMessage/delta" && typeof params?.itemId === "string" && typeof params?.delta === "string") {
        const prev = agentDeltaBuffers.get(params.itemId) ?? "";
        if (prev.length < 256 * 1024) {
          agentDeltaBuffers.set(params.itemId, prev + params.delta);
        }
        return;
      }

      if (method === "thread/tokenUsage/updated" && params?.tokenUsage?.total) {
        usage = normalizeUsage(params.tokenUsage.total);
        return;
      }

      if (method === "item/started" || method === "item/completed") {
        const item = params?.item;
        if (method === "item/completed" && item?.type === "agentMessage") {
          const text = typeof item.text === "string" && item.text.length > 0
            ? item.text
            : (agentDeltaBuffers.get(item.id) ?? "");
          agentDeltaBuffers.delete(item.id);
          if (text) {
            lastAgentMessage = text;
            if (item.phase === "final_answer") {
              lastFinalAnswer = text;
            }
          }
          const enriched = { ...params, item: { ...item, text } };
          const activity = normalizeAppServerNotification(method, enriched, { seenInitialUserMessage });
          if (activity) journal.append(activity);
          return;
        }

        const activity = normalizeAppServerNotification(method, params, { seenInitialUserMessage });
        if (method === "item/completed" && item?.type === "userMessage") {
          const isSteer = typeof item.clientId === "string" && item.clientId.startsWith("steer:");
          if (!isSteer && !seenInitialUserMessage) {
            seenInitialUserMessage = true;
          }
        }
        if (activity) {
          journal.append(activity);
          if (activity.type === "error") {
            lastReportedError = activity.message;
          }
          if (method === "item/started" && activity.kind === "command" && activity.command) {
            rawOut(`[codex] running: ${safeString(activity.command, 120)}`);
          } else if (method === "item/completed" && activity.kind === "file_change") {
            rawOut(`[codex] updated files`);
          }
        }
        return;
      }

      if (method === "error") {
        const activity = normalizeAppServerNotification(method, params, { seenInitialUserMessage });
        if (activity) {
          journal.append(activity);
          lastReportedError = activity.message;
        }
        return;
      }

      if (method === "turn/completed") {
        if (appServerOutcome) return;
        const turnStatus = typeof params?.turn?.status === "string" ? params.turn.status : "completed";
        const turnError = typeof params?.turn?.error?.message === "string"
          ? params.turn.error.message
          : null;
        if (turnStatus === "completed") {
          turn.turnCompleted = true;
          rawOut(usage
            ? `[codex] turn completed (in=${usage.inputTokens} cached=${usage.cachedInputTokens} out=${usage.outputTokens})`
            : `[codex] turn completed`);
        } else if (turnStatus === "failed") {
          turnFailedMessage = safeString(turnError ?? "turn failed", 300);
          rawOut(`[codex] turn failed: ${turnFailedMessage}`);
        } else if (turnStatus === "interrupted") {
          rawOut(`[codex] turn interrupted`);
        }
        appServerOutcome = { turnStatus, turnError };
        beginGracefulShutdown();
      }
    };

    const framer = createJsonlFramer({
      maxLineBytes: io.maxFrameBytes ?? rawOpts.maxFrameBytes ?? maxLineBytes,
      onLine: (line) => {
        if (done || appServerFrameTooLarge) return;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          if (!initialized && opts.transport === "auto") {
            void fallbackToExecIfAllowed("non-JSON output before app-server initialize");
          }
          return;
        }
        if (!msg || typeof msg !== "object" || Array.isArray(msg)) return;
        if (!initialized && msg.id === undefined && msg.method === undefined && typeof msg.type === "string") {
          void fallbackToExecIfAllowed("non-JSON-RPC output before app-server initialize");
          return;
        }
        handleServerMessage(msg);
      },
      onOversizedFrame: () => {
        if (appServerFrameTooLarge || done || appServerOutcome) return;
        appServerFrameTooLarge = true;
        turnFailedMessage = "Codex app-server frame exceeded maximum size limit";
        rejectAllPending(new Error(turnFailedMessage));
        beginGracefulShutdown();
      },
    });

    const stderrDecoder = new StringDecoder("utf8");
    appChild.stdout.on("data", (chunk) => {
      try {
        framer.push(chunk);
      } catch (err) {
        abortOnInternalError(err);
      }
    });
    appChild.stderr.on("data", (chunk) => {
      const text = stderrDecoder.write(chunk);
      stderrTail += text;
      if (stderrTail.length > MAX_STDERR_BYTES) {
        stderrTail = stderrTail.slice(stderrTail.length - MAX_STDERR_BYTES);
      }
    });
    appChild.stdin.on("error", (err) => {
      if (err && (err.code === "EPIPE" || err.code === "ERR_STREAM_DESTROYED")) return;
      if (!shuttingDownAppServer) safeWriteErr(`[codex-runner] stdin error: ${err.message}`);
    });

    const finishAppServer = (exitCode, signal, spawnError) => {
      if (done) return;
      if (canFallbackToExec() && spawnError?.code !== "ENOENT") {
        void fallbackToExecIfAllowed(spawnError?.message ?? `app-server exited early (${exitCode})`);
        return;
      }
      clearTimeout(shutdownTimer);
      control.stop();
      control.sweepPending();
      rejectAllPending(new Error("app-server process exited"));
      try {
        framer.end();
        stderrTail += stderrDecoder.end();
      } catch (err) {
        if (!internalError) internalError = err instanceof Error ? err : new Error(String(err));
      }
      done = true;
      clearTimeout(shutdownTimer);
      resolveRun({ exitCode, signal, spawnError });
    };

    appChild.on("error", (err) => finishAppServer(null, null, err));
    appChild.on("close", (code, signal) => finishAppServer(code, signal, null));

    const modeCfg = buildAppServerModeConfig(opts.mode);
    const initTimeoutMs = io.appServerInitTimeoutMs ?? APP_SERVER_INIT_TIMEOUT_MS;

    (async () => {
      try {
        await rpc("initialize", {
          clientInfo: { name: "agy-codex-as-subagent", title: "Antigravity Codex Runner", version: "0.3.0-alpha" },
          capabilities: { experimentalApi: false },
        }, initTimeoutMs);
        if (done || wasCancelled() || appServerFrameTooLarge) return;
        initialized = true;
        writeJsonRpc({ jsonrpc: "2.0", method: "initialized" });

        let threadRes;
        if (opts.action === "resume") {
          threadRes = await rpc("thread/resume", {
            threadId: opts.sessionId,
            cwd: realCwd,
            model: opts.model,
            sandbox: modeCfg.sandbox,
            approvalPolicy: modeCfg.approvalPolicy,
            ...(modeCfg.approvalsReviewer ? { approvalsReviewer: modeCfg.approvalsReviewer } : {}),
            excludeTurns: true,
          }, 30_000);
        } else {
          threadRes = await rpc("thread/start", {
            cwd: realCwd,
            model: opts.model,
            sandbox: modeCfg.sandbox,
            approvalPolicy: modeCfg.approvalPolicy,
            ...(modeCfg.approvalsReviewer ? { approvalsReviewer: modeCfg.approvalsReviewer } : {}),
            ephemeral: false,
          }, 30_000);
        }
        if (done || wasCancelled() || appServerFrameTooLarge) return;

        const boundId = threadRes?.thread?.id ?? (opts.action === "resume" ? opts.sessionId : null);
        if (typeof boundId === "string" && boundId && boundId !== sessionId) {
          sessionId = boundId;
          journal.append({ type: "session.bound", sessionId });
          persistRunningState();
          rawOut(`[codex] session=${sessionId}`);
        } else if (sessionId && opts.action === "resume") {
          journal.append({ type: "session.bound", sessionId });
          persistRunningState();
        }

        const turnRes = await rpc("turn/start", {
          threadId: sessionId,
          cwd: realCwd,
          model: opts.model,
          effort: opts.effort,
          approvalPolicy: modeCfg.approvalPolicy,
          ...(modeCfg.approvalsReviewer ? { approvalsReviewer: modeCfg.approvalsReviewer } : {}),
          input: [{ type: "text", text: promptBuffer ? promptBuffer.toString("utf8") : "" }],
        }, 30_000);
        if (done || appServerFrameTooLarge) return;

        if (typeof turnRes?.turn?.id === "string" && turnRes.turn.id !== activeTurnId) {
          activeTurnId = turnRes.turn.id;
          persistRunningState();
        }
      } catch (err) {
        if (done || wasCancelled() || appServerFrameTooLarge) return;
        if (canFallbackToExec()) {
          await fallbackToExecIfAllowed(err.message);
          return;
        }
        turnFailedMessage = safeString(err.message, 300);
        beginGracefulShutdown();
      }
    })();
    control.start();
  });

  const finalize = async (exitCode, signal, spawnError = null) => {
    if (finalized) return null;
    finalized = true;

    if (terminationPromise) {
      try {
        await terminationPromise;
      } catch {
        // ignore
      }
    }

    const effectiveSignal = appServerOutcome ? null : (receivedSignal ?? signal ?? null);
    const { turnCompleted } = turn;
    const appServerRun = activeTransport === "app-server";
    const terminalStatus = appServerOutcome?.turnStatus;
    const interrupted = terminalStatus
      ? terminalStatus === "interrupted"
      : !appServerFrameTooLarge && (wasCancelled() || Boolean(effectiveSignal && !turnFailedMessage));
    const execSucceeded =
      !appServerRun &&
      !internalError &&
      !spawnError &&
      !interrupted &&
      turnCompleted &&
      exitCode === 0;

    const finalReplyText = lastFinalAnswer ?? lastAgentMessage;
    let replyReady = false;
    let replyError;
    if (boundOutput) {
      try {
        try {
          if (finalReplyText) {
            fs.ftruncateSync(boundOutput.fd, 0);
            fs.writeFileSync(boundOutput.fd, finalReplyText, "utf8");
          }
        } finally {
          fs.closeSync(boundOutput.fd);
        }
        if (!isBoundOutput(opts.outputFile, boundOutput)) {
          throw new Error(`App-server output file changed during the turn: ${opts.outputFile}`);
        }
        replyReady = terminalStatus === "completed" && Boolean(finalReplyText);
      } catch (err) {
        replyError = err.message;
      }
    } else if (execSucceeded) {
      try {
        if (isSymlinkPath(opts.outputFile)) {
          throw new Error(`Refusing to read symbolic link output file: ${opts.outputFile}`);
        }
        if (fs.existsSync(opts.outputFile) && fs.statSync(opts.outputFile).size > 0) {
          replyReady = true;
        } else if (finalReplyText && finalReplyText.length > 0) {
          fs.writeFileSync(opts.outputFile, finalReplyText, "utf8");
          replyReady = true;
        }
      } catch (err) {
        if (!internalError) {
          internalError = err instanceof Error ? err : new Error(String(err));
        }
      }
    } else if (!appServerRun && interrupted && finalReplyText) {
      try {
        if (!isSymlinkPath(opts.outputFile) && !fs.existsSync(opts.outputFile)) {
          fs.writeFileSync(opts.outputFile, finalReplyText, "utf8");
        }
      } catch {
        // best-effort partial output on interrupt
      }
    }

    let status;
    if (terminalStatus === "completed" || (execSucceeded && replyReady)) {
      status = "completed";
    } else if (interrupted) {
      status = "interrupted";
    } else {
      status = "failed";
    }

    const reportedExitCode = status === "completed" ? 0 : exitCode;
    const runnerExitCode = status === "completed" ? 0 : reportedExitCode && reportedExitCode !== 0 ? reportedExitCode : 1;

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
    if (replyError) {
      safeWriteErr(`[codex-runner] ${replyError}`);
    } else if ((status === "completed" || execSucceeded) && !replyReady && !internalError) {
      safeWriteErr(`[codex-runner] turn completed but no reply output was produced.`);
    }

    const stateError = internalError?.message ?? turnFailedMessage ?? spawnError?.message ?? replyError;
    let error = stateError ?? null;
    if (error === null && status !== "completed") {
      error = lastReportedError ?? (utf8Preview(trimmedStderr, 8 * 1024) || null);
      if (error === null) {
        if (terminalStatus === "interrupted" || externalInterruptRequested) {
          error = "Interrupted by user.";
        } else if (effectiveSignal) {
          error = `Codex was interrupted by ${effectiveSignal}.`;
        } else if (reportedExitCode !== 0 && reportedExitCode !== null) {
          error = `Codex exited with code ${reportedExitCode}.`;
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
      exitCode: reportedExitCode ?? null,
      signal: effectiveSignal,
      turnCompleted,
      replyReady,
    };
    Object.assign(turn, {
      ...outcome,
      transport: activeTransport,
      finishedAt: new Date().toISOString(),
      durationMs,
      usage,
      error,
    });
    journal.append({
      type: "run.finished",
      ...outcome,
      transport: activeTransport,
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
      process.off("SIGINT", onParentSignal);
      process.off("SIGTERM", onParentSignal);
      lock?.release();
    }

    if (internalError || finalPersistError) {
      throw internalError ?? finalPersistError;
    }

    if (status === "completed" && sessionId && opts.stateFile && !io.disableQueueDispatch && threadIsSafe()) {
      await dispatchNextQueuedTurn({ ...opts, cwd: realCwd }, runId, threadIsSafe, trustOptions, safeWriteErr);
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
    emitFooter(`EXIT_CODE=${reportedExitCode ?? "null"}`);
    emitFooter(`SIGNAL=${effectiveSignal ?? "none"}`);
    emitFooter(`TURN_COMPLETED=${turnCompleted}`);
    emitFooter(`REPLY_READY=${replyReady}`);
    emitFooter(`ACTION=${opts.action}`);
    emitFooter(`TRANSPORT=${activeTransport}`);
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

    return {
      status,
      exitCode: reportedExitCode,
      runnerExitCode,
      signal: effectiveSignal,
      turnCompleted,
      replyReady,
      sessionId,
      runId,
      transport: activeTransport,
      eventsFile: opts.eventsFile,
      outputFile: opts.outputFile,
      stateFile: opts.stateFile,
    };
  };

  if (internalError || !resolvedCmd) {
    return await finalize(null, null, null);
  }

  let runResult;
  if (activeTransport === "app-server") {
    runResult = await runAppServerTransport();
    if (runResult.fallbackToExec && !wasCancelled()) {
      try {
        const output = boundOutput;
        boundOutput = null;
        fs.closeSync(output.fd);
        if (!isBoundOutput(opts.outputFile, output)) {
          throw new Error(`App-server output file changed before fallback: ${opts.outputFile}`);
        }
        fs.unlinkSync(opts.outputFile);
        runResult = await runExecTransport();
      } catch (err) {
        internalError = err;
      }
    }
  } else {
    runResult = await runExecTransport();
  }
  return await finalize(runResult.exitCode, runResult.signal, runResult.spawnError);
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
      "  --prompt-source <source>           Parent or side pane prompt origin: parent (default) | panel_user",
      "  --output-file <path>               Output file for final message (-o)",
      "  --events-file <path>               JSONL event journal (defaults to a sibling of --output-file)",
      "  --state-file <path>                Durable JSON state file storing sessionId/cwd/mode/model/effort",
      "  --expected-last-run-id <value>     Require this latest run ID in --state-file (empty means no prior run ID)",
      "  --model <model>                    Model override (default: gpt-6.2-sol)",
      "  --effort <level>                   Reasoning effort: low|medium|high|xhigh|max|ultra (default: high)",
      "  --review-target <target>           Review target: uncommitted | base:<branch> | commit:<sha>",
      "  --transport <mode>                 Runner transport: auto (default, app-server with exec fallback) | app-server | exec",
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
