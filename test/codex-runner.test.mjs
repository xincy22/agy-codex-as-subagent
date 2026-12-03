import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  acquireStateLock,
  buildAppServerModeConfig,
  buildCodexArgs,
  createJsonlFramer,
  getTrustedWindowsTaskkillPath,
  isValidUuid,
  mergeRequestOptions,
  normalizeAppServerNotification,
  parseCliArgs,
  readStateFile,
  resolveCodexCommand,
  runCodex,
  validateAndNormalizeOptions,
  writeStateFileAtomic,
} from "../skills/codex-subagent/scripts/codex-runner.mjs";

const RUNNER_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../skills/codex-subagent/scripts/codex-runner.mjs",
);

function makeTempDir(prefix = "codex-runner-test-") {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.mkdirSync(path.join(directory, ".git"));
  return directory;
}

function writeMockCodex(dir, body, name = "mock-codex.mjs", { rejectAppServer = true } = {}) {
  const file = path.join(dir, name);
  const guard = rejectAppServer
    ? 'if (process.argv[2] === "app-server") { process.stderr.write("error: unrecognized subcommand app-server\\n"); process.exit(2); }\n'
    : "";
  fs.writeFileSync(file, `${guard}${body}`, "utf8");
  return file;
}

function readJournal(eventsFile) {
  const contents = fs.readFileSync(eventsFile, "utf8");
  assert.ok(contents.endsWith("\n"));
  return contents.slice(0, -1).split("\n").map((line) => JSON.parse(line));
}

test("parseCliArgs and mergeRequestOptions parse flags, request files, and reject unknown/duplicate args", () => {
  const parsed = parseCliArgs([
    "--action",
    "exec",
    "--cwd",
    "/tmp/repo",
    "--mode",
    "read-only",
    "--prompt-file",
    "/tmp/p.txt",
    "--skip-git-repo-check",
  ]);
  assert.equal(parsed.action, "exec");
  assert.equal(parsed.cwd, "/tmp/repo");
  assert.equal(parsed.skipGitRepoCheck, true);

  assert.throws(() => parseCliArgs(["--bogus", "1"]), /Unknown argument/);
  assert.throws(() => parseCliArgs(["--action", "exec", "--action", "resume"]), /Duplicate/);
  assert.throws(() => parseCliArgs(["--action", "--cwd", "/tmp"]), /Missing value/);

  const tmp = makeTempDir();
  try {
    const reqPath = path.join(tmp, "req.json");
    fs.writeFileSync(
      reqPath,
      JSON.stringify({
        action: "resume",
        mode: "read-only",
        model: "gpt-6.1-sol",
        effort: "medium",
        prompt: "follow up via json",
      }),
      "utf8",
    );
    const merged = mergeRequestOptions(parseCliArgs(["--request-file", reqPath]));
    assert.equal(merged.action, "resume");
    assert.equal(merged.mode, "read-only");
    assert.equal(merged.prompt, "follow up via json");

    const badReq = path.join(tmp, "bad.json");
    fs.writeFileSync(badReq, JSON.stringify({ action: "exec", unexpected: true }), "utf8");
    assert.throws(
      () => mergeRequestOptions(parseCliArgs(["--request-file", badReq])),
      /Unknown field/,
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("validateAndNormalizeOptions enforces sandbox safety, UUID validation, path aliasing, symlinks, and review exclusion", () => {
  const tmp = makeTempDir();
  try {
    const promptPath = path.join(tmp, "prompt.txt");
    const statePath = path.join(tmp, "state.json");
    fs.writeFileSync(promptPath, "hello", "utf8");

    assert.equal(isValidUuid("01a2318b-1111-2222-3333-444444444444"), true);
    assert.equal(isValidUuid("--dangerously-bypass-approvals-and-sandbox"), false);

    assert.throws(
      () =>
        validateAndNormalizeOptions(
          { action: "resume", cwd: tmp, promptFile: promptPath },
          { sessionId: "--dangerously-bypass-approvals-and-sandbox", cwd: tmp },
        ),
      /Invalid session ID/,
    );
    assert.throws(
      () =>
        validateAndNormalizeOptions({
          action: "resume",
          cwd: tmp,
          session: "-c",
          promptFile: promptPath,
        }),
      /Invalid session ID/,
    );

    assert.throws(
      () =>
        validateAndNormalizeOptions({
          action: "exec",
          cwd: tmp,
          promptFile: promptPath,
          outputFile:
            process.platform === "win32" ? path.join(tmp, "PROMPT.TXT") : promptPath,
        }),
      /cannot be the same file as --prompt-file/,
    );
    assert.throws(
      () =>
        validateAndNormalizeOptions({
          action: "exec",
          cwd: tmp,
          promptFile: promptPath,
          stateFile: statePath,
          outputFile:
            process.platform === "win32" ? path.join(tmp, "STATE.JSON") : statePath,
        }),
      /cannot be the same file as --state-file/,
    );

    // Dangling output symlink must be rejected before spawning
    const danglingOut = path.join(tmp, "dangling-out.md");
    let symlinkCreated = false;
    try {
      fs.symlinkSync(path.join(tmp, "not-yet-created-state.json"), danglingOut);
      symlinkCreated = true;
    } catch {
      // Some unprivileged Windows setups disallow file symlinks without Developer Mode
    }
    if (symlinkCreated) {
      assert.throws(
        () =>
          validateAndNormalizeOptions({
            action: "exec",
            cwd: tmp,
            promptFile: promptPath,
            outputFile: danglingOut,
          }),
        /symbolic link/,
      );
    }

    // Reject unknown modes
    assert.throws(
      () =>
        validateAndNormalizeOptions({
          action: "exec",
          cwd: tmp,
          mode: "bogus-mode",
          promptFile: promptPath,
        }),
      /Expected one of: read-only, auto-review, workspace-write, danger-full-access/,
    );

    // Review rejects non-read-only modes and simultaneous --review-target + --prompt-file
    for (const badReviewMode of ["auto-review", "workspace-write", "danger-full-access"]) {
      assert.throws(
        () =>
          validateAndNormalizeOptions({
            action: "review",
            cwd: tmp,
            mode: badReviewMode,
            reviewTarget: "uncommitted",
          }),
        /only permits --mode read-only/,
      );
    }
    assert.throws(
      () =>
        validateAndNormalizeOptions({
          action: "review",
          cwd: tmp,
          reviewTarget: "uncommitted",
          promptFile: promptPath,
        }),
      /mutually exclusive/,
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("buildCodexArgs constructs exact CLI flag matrix for exec, resume (including explicit overrides), and review", () => {
  const tmp = makeTempDir();
  try {
    const promptPath = path.join(tmp, "prompt.txt");
    const outPath = path.join(tmp, "out.md");
    fs.writeFileSync(promptPath, "test prompt", "utf8");

    const execOpts = validateAndNormalizeOptions({
      action: "exec",
      cwd: tmp,
      mode: "workspace-write",
      model: "gpt-6.2-sol",
      effort: "high",
      promptFile: promptPath,
      outputFile: outPath,
    });
    assert.deepEqual(buildCodexArgs(execOpts), [
      "exec",
      "-C",
      tmp,
      "-s",
      "workspace-write",
      "-c",
      "approval_policy=never",
      "-m",
      "gpt-6.2-sol",
      "-c",
      "model_reasoning_effort=high",
      "--json",
      "-o",
      outPath,
      "-",
    ]);

    const autoReviewExec = validateAndNormalizeOptions({
      action: "exec",
      cwd: tmp,
      mode: "auto-review",
      model: "gpt-6.2-sol",
      effort: "high",
      promptFile: promptPath,
      outputFile: outPath,
    });
    assert.deepEqual(buildCodexArgs(autoReviewExec), [
      "exec",
      "-C",
      tmp,
      "-c",
      "sandbox_mode=workspace-write",
      "-c",
      "approval_policy=on-request",
      "-c",
      "approvals_reviewer=auto_review",
      "-m",
      "gpt-6.2-sol",
      "-c",
      "model_reasoning_effort=high",
      "--json",
      "-o",
      outPath,
      "-",
    ]);

    const dangerFullExec = validateAndNormalizeOptions({
      action: "exec",
      cwd: tmp,
      mode: "danger-full-access",
      model: "gpt-6.2-sol",
      effort: "high",
      promptFile: promptPath,
      outputFile: outPath,
    });
    assert.deepEqual(buildCodexArgs(dangerFullExec), [
      "exec",
      "-C",
      tmp,
      "-s",
      "danger-full-access",
      "-c",
      "approval_policy=never",
      "-m",
      "gpt-6.2-sol",
      "-c",
      "model_reasoning_effort=high",
      "--json",
      "-o",
      outPath,
      "-",
    ]);

    const resumeAutoReview = validateAndNormalizeOptions(
      {
        action: "resume",
        mode: "auto-review",
        prompt: "continue with guardian",
        outputFile: outPath,
      },
      {
        sessionId: "01a2318b-0000-0000-0000-000000000001",
        cwd: tmp,
        mode: "read-only",
      },
    );
    assert.deepEqual(buildCodexArgs(resumeAutoReview), [
      "exec",
      "-C",
      tmp,
      "resume",
      "01a2318b-0000-0000-0000-000000000001",
      "-c",
      "sandbox_mode=workspace-write",
      "-c",
      "approval_policy=on-request",
      "-c",
      "approvals_reviewer=auto_review",
      "-m",
      "gpt-6.2-sol",
      "-c",
      "model_reasoning_effort=high",
      "--json",
      "-o",
      outPath,
      "-",
    ]);

    // Explicit read-only override on resume MUST override persisted danger-full-access state
    const resumeOverride = validateAndNormalizeOptions(
      {
        action: "resume",
        mode: "read-only",
        prompt: "follow up",
        outputFile: outPath,
        skipGitRepoCheck: true,
      },
      {
        sessionId: "01a2318b-0000-0000-0000-000000000001",
        cwd: tmp,
        mode: "danger-full-access",
        model: "gpt-6.1-sol",
        effort: "medium",
      },
    );
    assert.deepEqual(buildCodexArgs(resumeOverride), [
      "exec",
      "-C",
      tmp,
      "resume",
      "01a2318b-0000-0000-0000-000000000001",
      "-c",
      "sandbox_mode=read-only",
      "-c",
      "approval_policy=never",
      "-m",
      "gpt-6.1-sol",
      "-c",
      "model_reasoning_effort=medium",
      "--json",
      "-o",
      outPath,
      "--skip-git-repo-check",
      "-",
    ]);

    const targetedReview = validateAndNormalizeOptions({
      action: "review",
      cwd: tmp,
      reviewTarget: "base:main",
      outputFile: outPath,
    });
    assert.deepEqual(buildCodexArgs(targetedReview), [
      "exec",
      "-C",
      tmp,
      "review",
      "--base",
      "main",
      "-c",
      "sandbox_mode=read-only",
      "-c",
      "approval_policy=never",
      "-m",
      "gpt-6.2-sol",
      "-c",
      "model_reasoning_effort=high",
      "--json",
      "-o",
      outPath,
    ]);

    const customReview = validateAndNormalizeOptions({
      action: "review",
      cwd: tmp,
      prompt: "review uncommitted edge cases",
      outputFile: outPath,
    });
    assert.deepEqual(buildCodexArgs(customReview), [
      "exec",
      "-C",
      tmp,
      "review",
      "-c",
      "sandbox_mode=read-only",
      "-c",
      "approval_policy=never",
      "-m",
      "gpt-6.2-sol",
      "-c",
      "model_reasoning_effort=high",
      "--json",
      "-o",
      outPath,
      "-",
    ]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("resolveCodexCommand uses platform-accurate path semantics on Windows and POSIX", () => {
  // Relative JS override resolved against callerCwd on POSIX
  const relResolved = resolveCodexCommand({
    codexBin: "./tools/mock-codex.mjs",
    callerCwd: "/caller/dir",
    execPath: "/usr/bin/node",
    platform: "linux",
  });
  assert.deepEqual(relResolved, {
    command: "/usr/bin/node",
    prefixArgs: ["/caller/dir/tools/mock-codex.mjs"],
  });

  // Explicit Windows npm codex.cmd override (passes on both Windows and POSIX hosts!)
  const explicitCmd = path.win32.join("C:\\bin", "codex.cmd");
  const siblingJs = path.win32.join(
    "C:\\bin",
    "node_modules",
    "@openai",
    "codex",
    "bin",
    "codex.js",
  );
  assert.deepEqual(
    resolveCodexCommand({
      codexBin: explicitCmd,
      platform: "win32",
      callerCwd: "C:\\work",
      execPath: "C:\\node\\node.exe",
      existsSync: (p) => p === siblingJs,
    }),
    { command: "C:\\node\\node.exe", prefixArgs: [siblingJs] },
  );

  // Relative PATH entry on Windows is resolved against callerCwd before probing
  const relPathExe = path.win32.resolve("C:\\caller", "relbin", "codex.exe");
  assert.deepEqual(
    resolveCodexCommand({
      platform: "win32",
      callerCwd: "C:\\caller",
      env: { PATH: "relbin;C:\\other" },
      existsSync: (p) => p === relPathExe,
    }),
    { command: relPathExe, prefixArgs: [] },
  );

  // Unsupported batch file rejected before spawn
  assert.throws(
    () =>
      resolveCodexCommand({
        codexBin: "C:\\weird\\custom.cmd",
        platform: "win32",
        callerCwd: "C:\\work",
        existsSync: () => false,
      }),
    /Unsupported Windows batch override/,
  );

  // Trusted absolute taskkill.exe path ignores relative SystemRoot/WINDIR
  assert.equal(
    getTrustedWindowsTaskkillPath({ SystemRoot: "D:\\Win" }),
    "D:\\Win\\System32\\taskkill.exe",
  );
  assert.equal(
    getTrustedWindowsTaskkillPath({ SystemRoot: "relative\\win", WINDIR: ".\\bad" }),
    "C:\\Windows\\System32\\taskkill.exe",
  );
});

test("createJsonlFramer handles split UTF-8 chunks, CRLF, unterminated EOF, and oversized lines", () => {
  const lines = [];
  const oversized = [];
  const framer = createJsonlFramer({
    maxLineBytes: 32,
    onLine: (line) => lines.push(line),
    onOversized: (bytes) => oversized.push(bytes),
  });

  const msgBuf = Buffer.from('{"a":"中文"}\r\n', "utf8");
  framer.push(msgBuf.subarray(0, 8));
  framer.push(msgBuf.subarray(8));
  framer.push(Buffer.from(`${"x".repeat(50)}\n{"ok":true}`, "utf8"));
  framer.end();

  assert.deepEqual(lines, ['{"a":"中文"}', '{"ok":true}']);
  assert.equal(oversized.length, 1);
  assert.equal(oversized[0], 50);
});

test("writeStateFileAtomic uses owner-only permissions when replacing state", {
  skip: process.platform === "win32",
}, (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const stateFile = path.join(tmp, "state.json");
  const originalUmask = process.umask(0o000);
  try {
    fs.writeFileSync(stateFile, "{}", { mode: 0o644 });
    writeStateFileAtomic(stateFile, { turns: [{ promptPreview: "private prompt" }] });
    assert.equal(fs.statSync(stateFile).mode & 0o777, 0o600);
    process.umask(0o777);
    writeStateFileAtomic(stateFile, { turns: [] });
    assert.equal(fs.statSync(stateFile).mode & 0o777, 0o600);
    assert.deepEqual(readStateFile(stateFile), { turns: [] });
  } finally {
    process.umask(originalUmask);
  }
});

test("acquireStateLock protects fresh empty locks during grace window and reclaims genuinely stale locks safely", () => {
  const tmp = makeTempDir();
  try {
    const stateFile = path.join(tmp, "state.json");
    const lockPath = `${stateFile}.lock`;

    // Fresh 0-byte lock must NOT be treated as stale within grace window
    fs.writeFileSync(lockPath, "", "utf8");
    assert.throws(
      () => acquireStateLock(stateFile, { nowMs: () => fs.statSync(lockPath).mtimeMs + 100 }),
      /initializing its lock/,
    );

    // Genuinely stale lock (dead PID) is reclaimed atomically
    fs.writeFileSync(
      lockPath,
      JSON.stringify({ token: "dead-token", pid: 999999999, startedAt: "2020-01-01T00:00:00Z" }),
      "utf8",
    );
    const lock = acquireStateLock(stateFile);
    assert.ok(lock);
    assert.ok(lock.token && lock.token !== "dead-token");
    lock.release();
    assert.equal(fs.existsSync(lockPath), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("runCodex allows only one winner when 3 contenders race to reclaim a stale lock", async () => {
  const tmp = makeTempDir();
  try {
    const prompt = path.join(tmp, "p.txt");
    const stateFile = path.join(tmp, "state.json");
    fs.writeFileSync(prompt, "3-way stale race", "utf8");
    fs.writeFileSync(
      `${stateFile}.lock`,
      JSON.stringify({ token: "dead-stale-token", pid: 999999999, startedAt: "2020-01-01T00:00:00Z" }),
      "utf8",
    );

    const slowMock = writeMockCodex(
      tmp,
      `
process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "01a2318b-3333-3333-3333-333333333333" }) + "\\n");
await new Promise((r) => setTimeout(r, 400));
process.stdout.write(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "WINNER" } }) + "\\n");
process.stdout.write(JSON.stringify({ type: "turn.completed" }) + "\\n");
`,
    );

    const spawnOne = (idx) =>
      new Promise((resolve) => {
        const p = spawn(
          process.execPath,
          [
            RUNNER_PATH,
            "--action",
            "exec",
            "--cwd",
            tmp,
            "--prompt-file",
            prompt,
            "--output-file",
            path.join(tmp, `out-${idx}.md`),
            "--state-file",
            stateFile,
            "--codex-bin",
            slowMock,
          ],
          { stdio: ["ignore", "pipe", "pipe"] },
        );
        let stderr = "";
        p.stderr.on("data", (d) => {
          stderr += d.toString();
        });
        p.on("close", (code) => resolve({ code, stderr }));
      });

    const results = await Promise.all([spawnOne(1), spawnOne(2), spawnOne(3)]);
    const codes = results.map((r) => r.code).sort();
    assert.deepEqual(codes, [0, 2, 2]);
    assert.equal(fs.existsSync(`${stateFile}.lock`), false);
    assert.equal(fs.existsSync(`${stateFile}.lock.reclaim.dead-stale-token`), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("runCodex via --request-file passes tricky UTF-8 prompt verbatim and honors explicit resume mode override", async () => {
  const tmp = makeTempDir();
  const callerTmp = makeTempDir("codex-caller-");
  try {
    const trickyPrompt = [
      "Line 1: 中文测试 & quotes 'single' \"double\" `backtick`",
      "Line 2: PowerShell trap '@ and bash trap EOF and $HOME $env:PATH $(calc)",
    ].join("\n");

    const req1 = path.join(tmp, "turn-1-request.json");
    const out1 = path.join(tmp, "turn-1-output.md");
    const stateFile = path.join(tmp, "codex-state.json");
    const recordedPrompt1 = path.join(tmp, "seen-prompt1.txt");
    const recordedArgs2 = path.join(tmp, "seen-args2.json");

    const mockBin = writeMockCodex(
      callerTmp,
      `
import fs from "node:fs";
const args = process.argv.slice(2);
const outIdx = args.indexOf("-o");
const outFile = outIdx >= 0 ? args[outIdx + 1] : null;
const isResume = args.includes("resume");
let stdinText = "";
for await (const chunk of process.stdin) stdinText += chunk.toString("utf8");
if (!isResume) {
  fs.writeFileSync(${JSON.stringify(recordedPrompt1)}, stdinText, "utf8");
} else {
  fs.writeFileSync(${JSON.stringify(recordedArgs2)}, JSON.stringify(args), "utf8");
}
const tid = isResume ? args[args.indexOf("resume") + 1] : "01a2318b-1111-2222-3333-444444444444";
process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: tid }) + "\\n");
process.stdout.write(JSON.stringify({ type: "turn.started" }) + "\\n");
const reply = isResume ? "RESUMED:" + tid + ":" + stdinText.trim() : "TURN1_OK";
if (outFile) fs.writeFileSync(outFile, reply, "utf8");
process.stdout.write(JSON.stringify({ type: "item.completed", item: { id: "item_1", type: "agent_message", text: reply } }) + "\\n");
process.stdout.write(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10, cached_input_tokens: 5, output_tokens: 2 } }) + "\\n");
`,
    );

    fs.writeFileSync(
      req1,
      JSON.stringify({
        action: "exec",
        cwd: tmp,
        mode: "workspace-write",
        prompt: trickyPrompt,
        outputFile: out1,
        stateFile,
        codexBin: mockBin,
      }),
      "utf8",
    );

    const res1 = await runCodex({ requestFile: req1 }, { writeOut: () => {}, writeErr: () => {} });
    assert.equal(res1.status, "completed");
    assert.equal(fs.readFileSync(recordedPrompt1, "utf8"), trickyPrompt);
    assert.equal(fs.readFileSync(out1, "utf8"), "TURN1_OK");

    // Turn 2: explicit mode: read-only override via request-file MUST override workspace-write
    const req2 = path.join(tmp, "turn-2-request.json");
    const out2 = path.join(tmp, "turn-2-output.md");
    fs.writeFileSync(
      req2,
      JSON.stringify({
        action: "resume",
        mode: "read-only",
        prompt: "follow up in read-only",
        outputFile: out2,
        stateFile,
        codexBin: mockBin,
      }),
      "utf8",
    );

    const res2 = await runCodex({ requestFile: req2 }, { writeOut: () => {}, writeErr: () => {} });
    assert.equal(res2.status, "completed");
    const seenArgs2 = JSON.parse(fs.readFileSync(recordedArgs2, "utf8"));
    assert.ok(seenArgs2.includes("sandbox_mode=read-only"));
    assert.equal(readStateFile(stateFile).mode, "read-only");
    assert.equal(
      fs.readFileSync(out2, "utf8"),
      "RESUMED:01a2318b-1111-2222-3333-444444444444:follow up in read-only",
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(callerTmp, { recursive: true, force: true });
  }
});

test("runCodex rejects simultaneous overlapping starts and locks while childPid is alive", async () => {
  const tmp = makeTempDir();
  try {
    const prompt = path.join(tmp, "p.txt");
    const stateFile = path.join(tmp, "state.json");
    const outA = path.join(tmp, "outA.md");
    const outB = path.join(tmp, "outB.md");
    fs.writeFileSync(prompt, "concurrent test", "utf8");

    const slowMock = writeMockCodex(
      tmp,
      `
process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "01a2318b-5555-5555-5555-555555555555" }) + "\\n");
await new Promise((r) => setTimeout(r, 350));
process.stdout.write(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "DONE" } }) + "\\n");
process.stdout.write(JSON.stringify({ type: "turn.completed" }) + "\\n");
`,
    );

    const spawnRunner = (outPath) =>
      new Promise((resolve) => {
        const p = spawn(
          process.execPath,
          [
            RUNNER_PATH,
            "--action",
            "exec",
            "--cwd",
            tmp,
            "--prompt-file",
            prompt,
            "--output-file",
            outPath,
            "--state-file",
            stateFile,
            "--codex-bin",
            slowMock,
          ],
          { stdio: ["ignore", "pipe", "pipe"] },
        );
        let stderr = "";
        p.stderr.on("data", (d) => {
          stderr += d.toString();
        });
        p.on("close", (code) => resolve({ code, stderr }));
      });

    const [a, b] = await Promise.all([spawnRunner(outA), spawnRunner(outB)]);
    const codes = [a.code, b.code].sort();
    assert.deepEqual(codes, [0, 2]);
    assert.match(a.code === 2 ? a.stderr : b.stderr, /already active|lock contention/);

    writeStateFileAtomic(stateFile, {
      sessionId: "01a2318b-5555-5555-5555-555555555555",
      cwd: tmp,
      status: "running",
      activeRun: { pid: 999999999, childPid: process.pid, startedAt: new Date().toISOString() },
    });
    await assert.rejects(
      () => runCodex({ action: "resume", promptFile: prompt, stateFile, codexBin: slowMock }),
      /already active/,
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("runCodex isolates failed fresh exec, ignores null JSONL, and cleans up on callback exception", async () => {
  const tmp = makeTempDir();
  try {
    const prompt = path.join(tmp, "p.txt");
    const out1 = path.join(tmp, "out1.md");
    const out2 = path.join(tmp, "out2.md");
    const out3 = path.join(tmp, "out3.md");
    const stateFile = path.join(tmp, "state.json");
    fs.writeFileSync(prompt, "hello", "utf8");
    writeStateFileAtomic(stateFile, {
      sessionId: "01a2318b-aaaa-bbbb-cccc-dddddddddddd",
      cwd: tmp,
      status: "completed",
      activeRun: null,
    });

    const failMock = writeMockCodex(tmp, `process.exit(1);`, "fail-mock.mjs");
    const failRes = await runCodex(
      {
        action: "exec",
        cwd: tmp,
        promptFile: prompt,
        outputFile: out1,
        stateFile,
        codexBin: failMock,
      },
      { writeOut: () => {}, writeErr: () => {} },
    );
    assert.equal(failRes.status, "failed");
    assert.equal(failRes.sessionId, null);
    assert.equal(readStateFile(stateFile).sessionId, null);

    const nullRecordMock = writeMockCodex(
      tmp,
      `
process.stdout.write("null\\n42\\n[]\\n");
process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "01a2318b-7777-7777-7777-777777777777" }) + "\\n");
process.stdout.write(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "SURVIVED_NULL" } }) + "\\n");
process.stdout.write(JSON.stringify({ type: "turn.completed" }) + "\\n");
`,
      "null-mock.mjs",
    );
    const okRes = await runCodex(
      {
        action: "exec",
        cwd: tmp,
        promptFile: prompt,
        outputFile: out2,
        stateFile,
        codexBin: nullRecordMock,
      },
      { writeOut: () => {}, writeErr: () => {} },
    );
    assert.equal(okRes.status, "completed");
    assert.equal(fs.readFileSync(out2, "utf8"), "SURVIVED_NULL");

    // Throwing writeOut inside stdout callback must trigger cleanup, reject cleanly, and release lock
    await assert.rejects(
      () =>
        runCodex(
          {
            action: "exec",
            cwd: tmp,
            promptFile: prompt,
            outputFile: out3,
            stateFile,
            codexBin: nullRecordMock,
          },
          {
            writeOut: () => {
              throw new Error("boom in writeOut");
            },
            writeErr: () => {},
          },
        ),
      /boom in writeOut/,
    );
    assert.equal(fs.existsSync(`${stateFile}.lock`), false);
    assert.equal(readStateFile(stateFile).activeRun, null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("runCodex treats exit 0 without turn.completed as failed and handles oversized JSONL line", async () => {
  const tmp = makeTempDir();
  try {
    const prompt = path.join(tmp, "p.txt");
    const out1 = path.join(tmp, "out1.md");
    const out2 = path.join(tmp, "out2.md");
    const stateFile = path.join(tmp, "state.json");
    fs.writeFileSync(prompt, "hello", "utf8");
    fs.writeFileSync(out1, "STALE", "utf8");

    const earlyExitMock = writeMockCodex(
      tmp,
      `
process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "01a2318b-9999-0000-0000-000000000009" }) + "\\n");
process.stdout.write(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "interim" } }) + "\\n");
process.exit(0);
`,
      "early-mock.mjs",
    );

    const res1 = await runCodex(
      {
        action: "exec",
        cwd: tmp,
        promptFile: prompt,
        outputFile: out1,
        stateFile,
        codexBin: earlyExitMock,
      },
      { writeOut: () => {}, writeErr: () => {} },
    );
    assert.equal(res1.status, "failed");
    assert.equal(res1.runnerExitCode, 1);
    assert.equal(res1.sessionId, "01a2318b-9999-0000-0000-000000000009");
    assert.equal(fs.existsSync(out1), false);

    const bigMock = writeMockCodex(
      tmp,
      `
process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "01a2318b-8888-0000-0000-000000000008" }) + "\\n");
process.stdout.write(JSON.stringify({ type: "item.completed", item: { type: "command_execution", output: "A".repeat(400) } }) + "\\n");
process.stdout.write(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "FALLBACK_OK" } }) + "\\n");
process.stdout.write(JSON.stringify({ type: "turn.completed" }) + "\\n");
`,
      "big-mock.mjs",
    );
    const logs = [];
    const res2 = await runCodex(
      {
        action: "exec",
        cwd: tmp,
        promptFile: prompt,
        outputFile: out2,
        codexBin: bigMock,
      },
      { maxLineBytes: 128, writeOut: (l) => logs.push(l), writeErr: () => {} },
    );
    assert.equal(res2.status, "completed");
    assert.equal(fs.readFileSync(out2, "utf8"), "FALLBACK_OK");
    assert.ok(logs.some((l) => l.includes("skipped oversized JSONL event")));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("eventsFile accepts CLI and request options, derives sibling paths, and rejects aliases", (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const requestFile = path.join(tmp, "request.json");
  const promptFile = path.join(tmp, "prompt.txt");
  const stateFile = path.join(tmp, "state.json");
  const outputFile = path.join(tmp, "turn-1-output.md");
  const eventsFile = path.join(tmp, "custom", "journal.jsonl");
  fs.writeFileSync(promptFile, "prompt");

  const inputs = { action: "exec", cwd: tmp, promptFile, outputFile, stateFile };
  const fromRequest = (...extra) =>
    validateAndNormalizeOptions(mergeRequestOptions(parseCliArgs(["--request-file", requestFile, ...extra])));
  fs.writeFileSync(requestFile, JSON.stringify(inputs));
  assert.equal(fromRequest().eventsFile, path.join(tmp, "turn-1-events.jsonl"));
  for (const [outputName, eventsName] of [
    ["report.final.md", "report.final-events.jsonl"],
    ["report", "report-events.jsonl"],
  ]) {
    assert.equal(
      validateAndNormalizeOptions({ ...inputs, outputFile: path.join(tmp, outputName) }).eventsFile,
      path.join(tmp, eventsName),
    );
  }

  for (const key of ["eventsFile", "events_file"]) {
    fs.writeFileSync(requestFile, JSON.stringify({ ...inputs, [key]: eventsFile }));
    assert.equal(fromRequest().eventsFile, eventsFile);
  }
  const override = path.join(tmp, "override.jsonl");
  assert.equal(fromRequest("--events-file", override).eventsFile, override);
  assert.throws(() => parseCliArgs(["--events-file"]), /Missing value for --events-file/);

  for (const [conflict, pattern] of [
    [outputFile, /--events-file.*--output-file/],
    [promptFile, /--events-file.*--prompt-file/],
    [requestFile, /--events-file.*--request-file/],
    [stateFile, /--events-file.*--state-file/],
    [`${stateFile}.lock`, /--events-file.*state lock file/],
  ]) {
    assert.throws(() => fromRequest("--events-file", conflict), pattern);
  }
  const derived = path.join(tmp, "turn-1-events.jsonl");
  fs.linkSync(promptFile, derived);
  assert.throws(
    () => validateAndNormalizeOptions(inputs),
    /--events-file.*--prompt-file/,
  );
  fs.unlinkSync(derived);
  try {
    fs.symlinkSync(path.join(tmp, "missing.jsonl"), derived);
  } catch (err) {
    if (process.platform === "win32" && err.code === "EPERM") {
      t.diagnostic("Symbolic link creation requires additional Windows privileges");
      return;
    }
    throw err;
  }
  assert.throws(() => validateAndNormalizeOptions(inputs), /--events-file.*symbolic link/);

  const realDir = path.join(tmp, "real");
  const alias = path.join(tmp, "alias");
  fs.mkdirSync(realDir);
  fs.symlinkSync(realDir, alias, "junction");
  assert.throws(() => validateAndNormalizeOptions({
    ...inputs,
    outputFile: path.join(realDir, "not-yet-created", "nested", "reply.md"),
    eventsFile: path.join(alias, "not-yet-created", "nested", "reply.md"),
  }), /--events-file.*--output-file/);
});

test("prompt source and last run expectation accept CLI and request options", (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const base = { action: "exec", cwd: tmp, prompt: "test", stateFile: path.join(tmp, "state.json") };
  const requestFile = path.join(tmp, "request.json");
  const fromRequest = (...extra) =>
    validateAndNormalizeOptions(mergeRequestOptions(parseCliArgs(["--request-file", requestFile, ...extra])));

  for (const [sourceKey, runIdKey] of [
    ["promptSource", "expectedLastRunId"],
    ["prompt_source", "expected_last_run_id"],
  ]) {
    fs.writeFileSync(requestFile, JSON.stringify({ ...base, [sourceKey]: "panel_user", [runIdKey]: null }));
    const opts = fromRequest();
    assert.equal(opts.promptSource, "panel_user");
    assert.equal(opts.hasExpectedLastRunId, true);
    assert.equal(opts.expectedLastRunId, null);
  }

  fs.writeFileSync(requestFile, JSON.stringify({
    ...base, promptSource: "parent", expectedLastRunId: "run-previous",
  }));
  const overrides = fromRequest("--prompt-source", "panel_user", "--expected-last-run-id", "");
  assert.equal(overrides.promptSource, "panel_user");
  assert.equal(overrides.hasExpectedLastRunId, true);
  assert.equal(overrides.expectedLastRunId, null);

  for (const promptSource of [null, "", "Panel_User"]) {
    fs.writeFileSync(requestFile, JSON.stringify({ ...base, promptSource }));
    assert.throws(() => fromRequest(), /Invalid --prompt-source/);
  }
  const defaults = validateAndNormalizeOptions(base);
  assert.equal(defaults.promptSource, "parent");
  assert.equal(defaults.hasExpectedLastRunId, false);
  assert.throws(
    () => validateAndNormalizeOptions({ ...base, expectedLastRunId: false }),
    /--expected-last-run-id must be a string or null/,
  );
  assert.throws(
    () => validateAndNormalizeOptions({ ...base, stateFile: undefined, expectedLastRunId: null }),
    /--expected-last-run-id requires --state-file/,
  );
});

test("runCodex journals live activity, bounds previews, and persists turns across resume", async (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const sessionId = "01a2318b-0001-0002-0003-000000000004";
  const stateFile = path.join(tmp, "state.json");
  const outputFile = path.join(tmp, "turn-1-output.md");
  const eventsFile = path.join(tmp, "turn-1-events.jsonl");
  const requestFile = path.join(tmp, "turn-1-request.json");
  const promptFile = path.join(tmp, "prompt.txt");
  const promptPrefix = "p".repeat(256 * 1024 - 1);
  fs.writeFileSync(promptFile, `${promptPrefix}💡extra prompt text`);
  const commandOutput = "界".repeat(2000);
  const reasoning = "💡".repeat(3000);
  const response = "答".repeat(6000);
  const activity = [
    { type: "item.started", item: {
      type: "command_execution", id: "c", command: "pwd", status: "in_progress",
    } },
    { type: "item.updated", item: {
      type: "command_execution", id: "c", command: "pwd", status: "in_progress",
      aggregated_output: "working\n",
    } },
    { type: "item.completed", item: {
      type: "command_execution", id: "c", command: "pwd", status: "completed",
      exit_code: 0, aggregated_output: commandOutput,
    } },
    { type: "item.completed", item: {
      type: "file_change", id: "f", status: "completed",
      changes: [{ path: "notes.md", kind: "add", diff: "raw diff" }],
    } },
    { type: "item.updated", item: { type: "reasoning", id: "r", text: reasoning } },
    { type: "item.completed", item: {
      type: "mcp_tool_call", id: "m", server: "files", tool: "list", status: "completed",
      arguments: { input: "raw args" }, result: { content: "raw result" },
    } },
    { type: "item.completed", item: { type: "web_search", id: "w", query: "raw query" } },
    { type: "error", message: "Retrying" },
    { type: "item.completed", item: { type: "agent_message", text: response } },
  ];
  const mock = writeMockCodex(tmp, `
import assert from "node:assert/strict";
import fs from "node:fs";
const resumed = process.argv.includes("resume");
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const stdin = Buffer.concat(chunks);
const emit = (event) => console.log(JSON.stringify(event));
emit({ type: "thread.started", thread_id: ${JSON.stringify(sessionId)} });
emit({ type: "turn.started" });
if (resumed) {
  assert.equal(stdin.toString("utf8"), "follow-up");
  emit({ type: "item.completed", item: { type: "agent_message", text: "Second reply" } });
  emit({ type: "turn.completed" });
} else {
  assert.deepEqual(stdin, fs.readFileSync(${JSON.stringify(promptFile)}));
  ${JSON.stringify(activity)}.forEach(emit);
  emit({ type: "turn.completed", usage: { input_tokens: 20, cached_input_tokens: 5, output_tokens: 7 } });
}
`);
  fs.writeFileSync(requestFile, JSON.stringify({
    action: "exec", cwd: tmp, prompt_file: promptFile, outputFile, stateFile, codexBin: mock,
  }));
  const footer = [];
  let runningState;
  let liveTypes;
  const result = await runCodex({ requestFile }, {
    writeOut: (line) => {
      footer.push(line);
      if (line === `[codex] session=${sessionId}`) {
        runningState = readStateFile(stateFile);
        liveTypes = readJournal(eventsFile).map((event) => event.type);
      }
    },
  });
  assert.equal(result.status, "completed");
  assert.equal(result.eventsFile, eventsFile);
  assert.match(result.runId, /^run-\d+-[0-9a-f]+$/);
  assert.ok(footer.includes(`RUN_ID=${result.runId}`));
  assert.ok(footer.includes(`EVENTS_FILE=${eventsFile}`));
  assert.deepEqual(liveTypes, ["run.started", "session.bound"]);
  assert.equal(fs.readFileSync(outputFile, "utf8"), response);

  const journal = readJournal(eventsFile);
  const payloads = journal.map(({ schema, seq, ts, runId, ...record }, index) => {
    assert.equal(schema, 1);
    assert.equal(seq, index + 1);
    assert.equal(new Date(ts).toISOString(), ts);
    assert.equal(runId, result.runId);
    return record;
  });
  const usage = { inputTokens: 20, cachedInputTokens: 5, outputTokens: 7 };
  const durationMs = payloads.at(-1).durationMs;
  assert.ok(Number.isInteger(durationMs) && durationMs >= 0);
  assert.deepEqual(payloads, [
    {
      type: "run.started", action: "exec", mode: "read-only", model: "gpt-6.2-sol", effort: "high",
      cwd: tmp, promptSource: "parent", prompt: promptPrefix, promptTruncated: true,
      reviewTarget: null, requestFile, outputFile,
    },
    { type: "session.bound", sessionId },
    { type: "turn.started" },
    {
      type: "item", phase: "started", itemId: "c", kind: "command", command: "pwd",
      status: "in_progress", exitCode: null, outputPreview: "",
    },
    {
      type: "item", phase: "updated", itemId: "c", kind: "command", command: "pwd",
      status: "in_progress", exitCode: null, outputPreview: "working\n",
    },
    {
      type: "item", phase: "completed", itemId: "c", kind: "command", command: "pwd",
      status: "completed", exitCode: 0, outputPreview: commandOutput.slice(0, Math.floor(4096 / 3)),
    },
    {
      type: "item", phase: "completed", itemId: "f", kind: "file_change", status: "completed",
      changes: [{ path: "notes.md", kind: "add" }],
    },
    { type: "item", phase: "updated", itemId: "r", kind: "reasoning", text: reasoning.slice(0, 4096) },
    { type: "item", phase: "completed", itemId: "m", kind: "tool", name: "list", status: "completed" },
    { type: "item", phase: "completed", itemId: "w", kind: "tool", name: "web_search", status: null },
    { type: "error", message: "Retrying" },
    { type: "item", phase: "completed", kind: "agent_message", text: response.slice(0, Math.floor(16384 / 3)) },
    {
      type: "run.finished", status: "completed", exitCode: 0, signal: null, turnCompleted: true,
      replyReady: true, transport: "exec", sessionId, outputFile, durationMs, usage, error: null,
    },
  ]);

  const active = runningState.activeRun;
  assert.equal(runningState.sessionId, sessionId);
  assert.equal(runningState.status, "running");
  assert.deepEqual(active, {
    runId: result.runId, action: "exec", mode: "read-only", model: "gpt-6.2-sol", effort: "high",
    startedAt: runningState.turns[0].startedAt, eventsFile, outputFile, requestFile,
    transport: "exec", turnId: null, canSteer: false, canInterrupt: false,
    pid: process.pid, childPid: active.childPid,
  });
  assert.ok(Number.isInteger(active.childPid) && active.childPid > 0);
  const { pid, childPid, turnId, canSteer, canInterrupt, ...activeDetails } = active;
  assert.deepEqual(runningState.turns, [{
    ...activeDetails, cwd: tmp, status: "running", finishedAt: null, durationMs: null,
    promptPreview: "p".repeat(4096), usage: null, error: null, journalError: null,
    sessionId, exitCode: null, signal: null, turnCompleted: false, replyReady: false,
    promptSource: "parent",
  }]);

  const outputFile2 = path.join(tmp, "turn-2-output.md");
  const result2 = await runCodex({
    action: "resume", prompt: "follow-up", outputFile: outputFile2, eventsFile, stateFile, codexBin: mock,
    promptSource: "panel_user", expectedLastRunId: result.runId,
  }, { writeOut: () => {} });
  assert.equal(result2.status, "completed");
  assert.notEqual(result2.runId, result.runId);
  assert.equal(result2.sessionId, sessionId);
  const appended = readJournal(eventsFile);
  assert.deepEqual(appended.slice(0, journal.length), journal);
  const secondRun = appended.slice(journal.length);
  assert.deepEqual(secondRun.map(({ runId, seq, type }) => [runId, seq, type]), [
    [result2.runId, 1, "run.started"],
    [result2.runId, 2, "session.bound"],
    [result2.runId, 3, "turn.started"],
    [result2.runId, 4, "item"],
    [result2.runId, 5, "run.finished"],
  ]);
  assert.equal(secondRun[0].prompt, "follow-up");
  assert.equal(secondRun[0].promptSource, "panel_user");
  assert.equal(secondRun[4].usage, null);

  const state = readStateFile(stateFile);
  assert.equal(state.activeRun, null);
  assert.equal(state.status, "completed");
  assert.equal(state.outputFile, outputFile2);
  assert.equal(state.turns.length, 2);
  const [first, second] = state.turns;
  assert.equal(new Date(first.finishedAt).toISOString(), first.finishedAt);
  assert.deepEqual(first, {
    ...runningState.turns[0], status: "completed", finishedAt: first.finishedAt, durationMs, usage,
    exitCode: 0, turnCompleted: true, replyReady: true,
  });
  assert.equal(second.runId, result2.runId);
  assert.equal(second.action, "resume");
  assert.equal(second.status, "completed");
  assert.equal(second.eventsFile, eventsFile);
  assert.equal(second.outputFile, outputFile2);
  assert.equal(second.requestFile, null);
  assert.equal(second.promptPreview, "follow-up");
  assert.equal(second.promptSource, "panel_user");
  assert.equal(second.usage, null);
});

test("runCodex rejects stale run IDs under the state lock before writing or spawning", async (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const stateFile = path.join(tmp, "state.json");
  const eventsFile = path.join(tmp, "events.jsonl");
  const staleEventsFile = path.join(tmp, "stale-events.jsonl");
  const outputFile = path.join(tmp, "reply.md");
  const startsFile = path.join(tmp, "starts.txt");
  const requestFile = path.join(tmp, "request.json");
  const sessionId = "01a2318b-0001-0002-0003-000000000005";
  writeStateFileAtomic(stateFile, { sessionId, cwd: tmp, turns: [{ status: "completed" }] });
  const mock = writeMockCodex(tmp, `
import fs from "node:fs";
fs.appendFileSync(${JSON.stringify(startsFile)}, "started\\n");
console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "reply" } }));
console.log(JSON.stringify({ type: "turn.completed" }));
`);
  const options = { action: "resume", prompt: "follow-up", stateFile, eventsFile, outputFile, codexBin: mock };
  fs.writeFileSync(requestFile, JSON.stringify({ ...options, expectedLastRunId: null }));
  const result = await runCodex({ requestFile }, { writeOut: () => {} });
  assert.equal(result.status, "completed");
  assert.equal(readStateFile(stateFile).turns.at(-1).runId, result.runId);

  const before = fs.readFileSync(stateFile);
  const beforeStat = fs.statSync(stateFile, { bigint: true });
  const canonicalStateFile = fs.realpathSync.native(stateFile);
  const readFileSync = fs.readFileSync;
  let readUnderLock = false;
  const readSpy = t.mock.method(fs, "readFileSync", (file, ...args) => {
    if (file === canonicalStateFile) {
      readUnderLock = fs.existsSync(`${canonicalStateFile}.lock`);
    }
    return readFileSync(file, ...args);
  });
  await assert.rejects(
    runCodex({ ...options, expectedLastRunId: "run-stale", eventsFile: staleEventsFile }),
    { code: "STALE_THREAD_STATE", message: /Stale thread state/ },
  );
  readSpy.mock.restore();
  assert.equal(readUnderLock, true);
  assert.equal(fs.existsSync(`${stateFile}.lock`), false);

  const cli = spawnSync(process.execPath, [
    RUNNER_PATH, "--request-file", requestFile, "--expected-last-run-id", "", "--events-file", staleEventsFile,
  ], { encoding: "utf8", timeout: 10_000 });
  assert.ifError(cli.error);
  assert.equal(cli.status, 3);
  assert.match(cli.stderr, /Stale thread state: expected last run ID null/);
  assert.equal(fs.existsSync(`${stateFile}.lock`), false);
  assert.equal(fs.existsSync(staleEventsFile), false);
  assert.equal(fs.readFileSync(startsFile, "utf8"), "started\n");
  assert.equal(fs.readFileSync(outputFile, "utf8"), "reply");
  assert.deepEqual(fs.readFileSync(stateFile), before);
  const afterStat = fs.statSync(stateFile, { bigint: true });
  assert.equal(afterStat.ino, beforeStat.ino);
  assert.equal(afterStat.mtimeNs, beforeStat.mtimeNs);
});

test("runCodex journals a failed targeted review and its reported error", async (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const stateFile = path.join(tmp, "state.json");
  const mock = writeMockCodex(tmp, `
console.log(JSON.stringify({ type: "turn.failed", error: { message: "Review failed" } }));
process.exitCode = 1;
`);
  const result = await runCodex({
    action: "review", cwd: tmp, stateFile, codexBin: mock,
  }, { writeOut: () => {}, writeErr: () => {} });
  assert.equal(result.status, "failed");
  const [started, error, finished] = readJournal(result.eventsFile);
  assert.equal(started.type, "run.started");
  assert.equal(started.reviewTarget, "uncommitted");
  assert.equal(started.prompt, null);
  assert.equal(error.type, "error");
  assert.equal(error.message, "Review failed");
  assert.equal(finished.type, "run.finished");
  assert.equal(finished.status, "failed");
  assert.equal(finished.turnCompleted, false);
  assert.equal(finished.replyReady, false);
  assert.equal(finished.error, "Review failed");
  const { sessionId, exitCode, signal, turnCompleted, replyReady, error: stateError } =
    readStateFile(stateFile).turns[0];
  assert.deepEqual({ sessionId, exitCode, signal, turnCompleted, replyReady, stateError }, {
    sessionId: null, exitCode: 1, signal: null, turnCompleted: false, replyReady: false,
    stateError: finished.error,
  });
});

test("runCodex starts a fresh JSONL record after an unterminated journal tail", async (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const eventsFile = path.join(tmp, "events.jsonl");
  const priorRecord = '{"schema":1,"seq":1,"ts":"2026-01-01T00:00:00.000Z","runId":"prior","type":"run.started"}';
  const tornTail = '{"schema":1,"seq":2,"type":"item","text":"partial';
  fs.writeFileSync(eventsFile, `${priorRecord}\n${tornTail}`);
  const mock = writeMockCodex(tmp, `
console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "reply" } }));
console.log(JSON.stringify({ type: "turn.completed" }));
`);
  const result = await runCodex({
    action: "exec", cwd: tmp, prompt: "test", outputFile: path.join(tmp, "reply.md"),
    eventsFile, codexBin: mock,
  }, { writeOut: () => {} });
  assert.equal(result.status, "completed");
  const [first, second, ...newLines] = fs.readFileSync(eventsFile, "utf8").split("\n");
  assert.equal(first, priorRecord);
  assert.equal(second, tornTail);
  assert.equal(newLines.pop(), "");
  assert.deepEqual(newLines.map((line) => {
    const { runId, seq, type } = JSON.parse(line);
    return [runId, seq, type];
  }), [
    [result.runId, 1, "run.started"],
    [result.runId, 2, "item"],
    [result.runId, 3, "run.finished"],
  ]);
});

test("runCodex preserves successful replies when opening or appending the journal fails", async (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const mock = writeMockCodex(tmp, `
import fs from "node:fs";
const output = process.argv[process.argv.indexOf("-o") + 1];
fs.writeFileSync(output, "intact reply");
console.log(JSON.stringify({ type: "turn.completed" }));
`);
  const directory = path.join(tmp, "existing-directory");
  fs.mkdirSync(directory);
  const outputFile = path.join(tmp, "reply.md");
  const stateFile = path.join(tmp, "state.json");
  const writeFileSync = fs.writeFileSync;
  t.mock.method(fs, "writeFileSync", (file, data, ...options) => {
    if (typeof file === "number" && typeof data === "string" && data.includes('"type":"run.finished"')) {
      throw new Error("simulated append failure");
    }
    return writeFileSync(file, data, ...options);
  });

  for (const [eventsFile, expectedWarning] of [
    [path.join(stateFile, "journal.jsonl"), /ENOENT|ENOTDIR/],
    [directory, /EISDIR|EACCES|EPERM|regular file/],
    [path.join(tmp, "append-fails.jsonl"), /simulated append failure/],
  ]) {
    const logs = [];
    const warnings = [];
    const result = await runCodex({
      action: "exec", cwd: tmp, prompt: "test", outputFile, stateFile, eventsFile, codexBin: mock,
    }, { writeOut: (line) => logs.push(line), writeErr: (line) => warnings.push(line) });
    assert.equal(result.status, "completed");
    assert.equal(result.runnerExitCode, 0);
    assert.ok(logs.includes("STATUS=completed"));
    assert.equal(fs.readFileSync(outputFile, "utf8"), "intact reply");
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /journal warning/);
    assert.match(warnings[0], expectedWarning);
    const state = readStateFile(stateFile);
    assert.equal(state.status, "completed");
    assert.match(state.journalError, expectedWarning);
    assert.equal(state.turns[0].journalError, state.journalError);
    assert.equal(state.turns[0].error, null);
    const { sessionId, exitCode, signal, turnCompleted, replyReady } = state.turns[0];
    assert.deepEqual({ sessionId, exitCode, signal, turnCompleted, replyReady }, {
      sessionId: null, exitCode: 0, signal: null, turnCompleted: true, replyReady: true,
    });
  }
});

test("buildAppServerModeConfig and normalizeAppServerNotification map all modes and item types accurately", () => {
  assert.deepEqual(buildAppServerModeConfig("read-only"), {
    sandbox: "read-only",
    approvalPolicy: "never",
  });
  assert.deepEqual(buildAppServerModeConfig("auto-review"), {
    sandbox: "workspace-write",
    approvalPolicy: "on-request",
    approvalsReviewer: "auto_review",
  });
  assert.deepEqual(buildAppServerModeConfig("workspace-write"), {
    sandbox: "workspace-write",
    approvalPolicy: "never",
  });
  assert.deepEqual(buildAppServerModeConfig("danger-full-access"), {
    sandbox: "danger-full-access",
    approvalPolicy: "never",
  });

  // Initial userMessage is ignored; steered userMessage becomes user_steer.
  assert.equal(normalizeAppServerNotification("item/completed", {
    item: { type: "userMessage", id: "u1", clientId: null, content: [{ type: "text", text: "init" }] },
  }, { seenInitialUserMessage: false }), null);
  assert.deepEqual(normalizeAppServerNotification("item/completed", {
    item: { type: "userMessage", id: "u2", clientId: "steer:s1", content: [{ type: "text", text: "change plan" }] },
  }, { seenInitialUserMessage: true }), {
    type: "item", phase: "completed", itemId: "u2", kind: "user_steer", promptSource: "panel_user", text: "change plan",
  });
  assert.deepEqual(normalizeAppServerNotification("item/completed", {
    item: { type: "fileChange", id: "f1", status: "completed", changes: [{ path: "a.js", kind: { type: "update" } }] },
  }), {
    type: "item", phase: "completed", itemId: "f1", kind: "file_change", status: "completed",
    changes: [{ path: "a.js", kind: "update" }],
  });
});

test("runCodex via app-server supports mid-turn turn/steer, approval auto-decline, and resume", async (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const sessionId = "01a2318b-4444-5555-6666-000000000001";
  const recordPath = path.join(tmp, "rpc-log.json");
  const mockAppServer = writeMockCodex(tmp, `
import fs from "node:fs";
import readline from "node:readline";
const log = [];
const write = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const rl = readline.createInterface({ input: process.stdin });
let activeTurn = null;
let steeredText = null;
let serverDeclineSeen = false;
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id && !msg.method) {
    if (msg.result?.decision === "decline") serverDeclineSeen = true;
    return;
  }
  log.push({ method: msg.method, params: msg.params });
  if (msg.method === "initialize") {
    write({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "mock-app-server" } });
  } else if (msg.method === "thread/start") {
    write({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: ${JSON.stringify(sessionId)} } } });
  } else if (msg.method === "thread/resume") {
    write({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: msg.params.threadId } } });
  } else if (msg.method === "turn/start") {
    activeTurn = "turn-live-1";
    write({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: activeTurn, status: "inProgress", items: [] } } });
    write({ jsonrpc: "2.0", method: "turn/started", params: { threadId: msg.params.threadId, turn: { id: activeTurn, status: "inProgress", items: [] } } });
    write({ jsonrpc: "2.0", method: "item/completed", params: { item: { type: "userMessage", id: "u0", clientId: null, content: msg.params.input } } });
    write({ jsonrpc: "2.0", method: "item/started", params: { item: { type: "commandExecution", id: "c1", command: "sleep 1", status: "inProgress" } } });
    write({ jsonrpc: "2.0", id: 9001, method: "item/commandExecution/requestApproval", params: { itemId: "c1" } });
    setTimeout(() => {
      write({ jsonrpc: "2.0", method: "item/completed", params: { item: { type: "commandExecution", id: "c1", command: "sleep 1", status: "completed", exitCode: 0, aggregatedOutput: "ok" } } });
      const finalText = steeredText ? "FINAL_WITH_STEER:" + steeredText + ":DECLINED=" + serverDeclineSeen : "FINAL_PLAIN";
      write({ jsonrpc: "2.0", method: "item/completed", params: { item: { type: "agentMessage", id: "m1", phase: "final_answer", text: finalText } } });
      write({ jsonrpc: "2.0", method: "thread/tokenUsage/updated", params: { tokenUsage: { total: { inputTokens: 120, cachedInputTokens: 80, outputTokens: 25 } } } });
      fs.writeFileSync(${JSON.stringify(recordPath)}, JSON.stringify(log), "utf8");
      write({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: msg.params.threadId, turn: { id: activeTurn, status: "completed", items: [] } } });
    }, 450);
  } else if (msg.method === "turn/steer") {
    steeredText = msg.params.input[0].text;
    write({ jsonrpc: "2.0", id: msg.id, result: { turnId: msg.params.expectedTurnId } });
    write({ jsonrpc: "2.0", method: "item/completed", params: { item: { type: "userMessage", id: "u-steer", clientId: msg.params.clientUserMessageId, content: msg.params.input } } });
  }
});
`, "mock-app-server.mjs", { rejectAppServer: false });

  const stateFile = path.join(tmp, "state.json");
  const out1 = path.join(tmp, "turn-1-output.md");
  const events1 = path.join(tmp, "turn-1-events.jsonl");
  const controlDir = path.join(tmp, "control");
  const cwd = path.join(tmp, "workspace");
  fs.mkdirSync(cwd);
  fs.mkdirSync(controlDir);
  const oldAck = path.join(controlDir, "ack-old.json");
  const hiddenTemp = path.join(controlDir, ".tmp-steer-hidden.json");
  fs.writeFileSync(oldAck, "{}");
  fs.utimesSync(oldAck, 1, 1);
  fs.writeFileSync(hiddenTemp, JSON.stringify({ prompt: "Ignore atomic writer staging files" }));
  const observedSteerTimeouts = [];
  const setTimeoutOriginal = globalThis.setTimeout;
  const timeoutSpy = t.mock.method(globalThis, "setTimeout", (handler, delay, ...args) => {
    observedSteerTimeouts.push(delay);
    return setTimeoutOriginal(handler, delay, ...args);
  });
  const ackPath = path.join(controlDir, "ack-s1.json");
  const canonicalAckPath = path.join(fs.realpathSync.native(controlDir), "ack-s1.json");
  const renameOriginal = fs.renameSync;
  let ackStagingFile;
  const renameSpy = t.mock.method(fs, "renameSync", (source, destination) => {
    if (destination === canonicalAckPath) {
      ackStagingFile = path.basename(source);
    }
    return renameOriginal(source, destination);
  });

  const runPromise = runCodex({
    action: "exec",
    cwd,
    mode: "auto-review",
    prompt: "Initial task",
    outputFile: out1,
    eventsFile: events1,
    stateFile,
    codexBin: mockAppServer,
  }, { allowTmpControl: true, writeOut: () => {}, writeErr: () => {} });

  // Wait until activeRun binds turnId + canSteer, then send a live steer control file.
  let activeRun = null;
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 25));
    const st = fs.existsSync(stateFile) ? readStateFile(stateFile) : null;
    if (st?.activeRun?.canSteer && st.activeRun.turnId) {
      activeRun = st.activeRun;
      break;
    }
  }
  assert.ok(activeRun, "activeRun should expose canSteer=true and turnId");
  assert.equal(activeRun.transport, "app-server");
  assert.equal(activeRun.turnId, "turn-live-1");

  fs.mkdirSync(controlDir, { recursive: true });
  fs.writeFileSync(
    path.join(controlDir, "steer-s1.json"),
    JSON.stringify({ id: "s1", runId: activeRun.runId, prompt: "Focus on edge cases", promptSource: "panel_user" }),
    "utf8",
  );

  const res = await runPromise;
  timeoutSpy.mock.restore();
  renameSpy.mock.restore();
  assert.equal(res.status, "completed");
  assert.equal(res.transport, "app-server");
  assert.equal(fs.readFileSync(out1, "utf8"), "FINAL_WITH_STEER:Focus on edge cases:DECLINED=true");

  const ack = JSON.parse(fs.readFileSync(ackPath, "utf8"));
  assert.equal(ack.ok, true);
  assert.equal(ack.turnId, "turn-live-1");
  assert.ok(observedSteerTimeouts.includes(6000));
  assert.match(ackStagingFile, /^\.tmp-/);
  assert.equal(fs.existsSync(oldAck), false);
  assert.equal(fs.existsSync(hiddenTemp), true);
  assert.deepEqual(fs.readdirSync(controlDir).sort(), [".tmp-steer-hidden.json", "ack-s1.json"]);
  const startRpcLog = JSON.parse(fs.readFileSync(recordPath, "utf8"));
  assert.equal(startRpcLog.find((call) => call.method === "thread/start").params.sandbox, "workspace-write");
  assert.equal(Object.hasOwn(startRpcLog.find((call) => call.method === "turn/start").params, "sandboxPolicy"), false);

  const journal = readJournal(events1);
  assert.ok(journal.some((ev) => ev.type === "item" && ev.kind === "user_steer" && ev.text === "Focus on edge cases"));

  // Resume verifies excludeTurns: true and auto_review forwarding.
  const out2 = path.join(tmp, "turn-2-output.md");
  const res2 = await runCodex({
    action: "resume",
    prompt: "Second turn",
    outputFile: out2,
    stateFile,
    codexBin: mockAppServer,
  }, { allowTmpControl: true, writeOut: () => {}, writeErr: () => {} });
  assert.equal(res2.status, "completed");
  const rpcLog = JSON.parse(fs.readFileSync(recordPath, "utf8"));
  const resumeCall = rpcLog.find((c) => c.method === "thread/resume");
  assert.equal(resumeCall.params.threadId, sessionId);
  assert.equal(resumeCall.params.excludeTurns, true);
  assert.equal(resumeCall.params.approvalsReviewer, "auto_review");
  assert.equal(resumeCall.params.sandbox, "workspace-write");
  assert.equal(Object.hasOwn(rpcLog.find((call) => call.method === "turn/start").params, "sandboxPolicy"), false);
});

test("runCodex handles graceful turn/interrupt via control inbox without draining queue", async (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const sessionId = "01a2318b-4444-5555-6666-000000000002";
  const mockAppServer = writeMockCodex(tmp, `
import readline from "node:readline";
const write = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const rl = readline.createInterface({ input: process.stdin });
let tid = ${JSON.stringify(sessionId)};
let activeTurn = "turn-int-1";
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    write({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "mock" } });
  } else if (msg.method === "thread/start") {
    write({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: tid } } });
  } else if (msg.method === "turn/start") {
    write({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: activeTurn, status: "inProgress", items: [] } } });
    write({ jsonrpc: "2.0", method: "turn/started", params: { threadId: tid, turn: { id: activeTurn, status: "inProgress", items: [] } } });
  } else if (msg.method === "turn/interrupt") {
    write({ jsonrpc: "2.0", id: msg.id, result: {} });
    write({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: tid, turn: { id: activeTurn, status: "interrupted", items: [] } } });
  }
});
`, "mock-interrupt.mjs", { rejectAppServer: false });

  const stateFile = path.join(tmp, "state.json");
  const controlDir = path.join(tmp, "control");
  const queueDir = path.join(tmp, "queue");
  const cwd = path.join(tmp, "workspace");
  fs.mkdirSync(cwd);
  fs.mkdirSync(queueDir, { recursive: true });
  const queuedFile = path.join(queueDir, "q-1700000000000-aabbccdd.json");
  fs.writeFileSync(queuedFile, JSON.stringify({ id: "q-1700000000000-aabbccdd", prompt: "Should wait", mode: "read-only" }), "utf8");

  const runPromise = runCodex({
    action: "exec",
    cwd,
    mode: "read-only",
    prompt: "Long task",
    outputFile: path.join(tmp, "turn-1-output.md"),
    stateFile,
    codexBin: mockAppServer,
  }, { allowTmpControl: true, writeOut: () => {}, writeErr: () => {} });

  let runId = null;
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 25));
    const st = fs.existsSync(stateFile) ? readStateFile(stateFile) : null;
    if (st?.activeRun?.turnId) {
      runId = st.activeRun.runId;
      break;
    }
  }
  assert.ok(runId);
  fs.mkdirSync(controlDir, { recursive: true });
  fs.writeFileSync(path.join(controlDir, "interrupt-i1.json"), JSON.stringify({ id: "i1", runId }), "utf8");

  const res = await runPromise;
  assert.equal(res.status, "interrupted");
  const ack = JSON.parse(fs.readFileSync(path.join(controlDir, "ack-i1.json"), "utf8"));
  assert.equal(ack.ok, true);
  // Queue item must remain untouched after an interrupt!
  assert.equal(fs.existsSync(queuedFile), true);
});

test("runCodex automatically dispatches the next queued turn after normal completion", async (t) => {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const sessionId = "01a2318b-4444-5555-6666-000000000003";
  const mock = writeMockCodex(tmp, `
import fs from "node:fs";
const args = process.argv.slice(2);
const out = args[args.indexOf("-o") + 1];
let prompt = "";
for await (const c of process.stdin) prompt += c.toString("utf8");
process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: ${JSON.stringify(sessionId)} }) + "\\n");
process.stdout.write(JSON.stringify({ type: "turn.started" }) + "\\n");
const reply = "ECHO:" + prompt.trim();
fs.writeFileSync(out, reply, "utf8");
process.stdout.write(JSON.stringify({ type: "item.completed", item: { id: "m", type: "agent_message", text: reply } }) + "\\n");
process.stdout.write(JSON.stringify({ type: "turn.completed" }) + "\\n");
`);

  const stateFile = path.join(tmp, "state.json");
  const queueDir = path.join(tmp, "queue");
  const cwd = path.join(tmp, "workspace");
  fs.mkdirSync(cwd);
  fs.mkdirSync(queueDir, { recursive: true });
  const queuedFile = path.join(queueDir, "q-1700000000001-11223344.json");
  fs.writeFileSync(queuedFile, JSON.stringify({
    id: "q-1700000000001-11223344",
    prompt: "Auto queued follow-up",
    mode: "read-only",
    promptSource: "panel_user",
  }), "utf8");

  const res1 = await runCodex({
    action: "exec",
    cwd,
    mode: "read-only",
    prompt: "First turn",
    outputFile: path.join(tmp, "turn-1-output.md"),
    stateFile,
    codexBin: mock,
  }, { allowTmpControl: true, writeOut: () => {}, writeErr: () => {} });
  assert.equal(res1.status, "completed");

  // Wait for detached Turn 2 to finish draining the queue.
  let finalState = null;
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 50));
    const st = readStateFile(stateFile);
    if (st?.turns?.length === 2 && st.status === "completed" && !st.activeRun) {
      finalState = st;
      break;
    }
  }
  assert.ok(finalState, "queued second turn should complete automatically");
  assert.equal(fs.existsSync(queuedFile), false);
  assert.equal(fs.existsSync(path.join(queueDir, `claiming-${path.basename(queuedFile)}`)), false);
  assert.equal(finalState.turns[1].promptSource, "panel_user");
  assert.equal(fs.readFileSync(finalState.turns[1].outputFile, "utf8"), "ECHO:Auto queued follow-up");
});


const APP_SESSION_ID = "01a2318b-4444-5555-6666-000000000009";

function writeAppServerMock(dir, { onStart, onInterrupt = "", setup = "" }) {
  return writeMockCodex(dir, `
import fs from "node:fs";
import readline from "node:readline";
${setup}
const write = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const reply = (id, result) => write({ jsonrpc: "2.0", id, result });
const notify = (method, params) => write({ jsonrpc: "2.0", method, params });
const sessionId = ${JSON.stringify(APP_SESSION_ID)};
const turnId = "audit-turn";
const finish = (status = "completed") => {
  notify("item/completed", { item: { type: "agentMessage", id: "m", phase: "final_answer", text: "APP REPLY" } });
  notify("turn/completed", { turn: { id: turnId, status } });
};
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") reply(msg.id, {});
  if (msg.method === "thread/start" || msg.method === "thread/resume") reply(msg.id, { thread: { id: sessionId } });
  if (msg.method === "turn/start") {
    reply(msg.id, { turn: { id: turnId } });
    notify("turn/started", { turn: { id: turnId } });
    ${onStart}
  }
  if (msg.method === "turn/interrupt") {
    ${onInterrupt}
  }
});
`, "mock-audit-app-server.mjs", { rejectAppServer: false });
}

function makeAuditFixture(t, { useGit = true, threadInsideCwd = false } = {}) {
  const tmp = fs.realpathSync.native(makeTempDir());
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  if (!useGit) fs.rmdirSync(path.join(tmp, ".git"));
  const cwd = path.join(tmp, "workspace");
  const threadDir = path.join(threadInsideCwd ? cwd : tmp, "thread");
  const queueDir = path.join(threadDir, "queue");
  const controlDir = path.join(threadDir, "control");
  fs.mkdirSync(cwd);
  fs.mkdirSync(queueDir, { recursive: true });
  fs.mkdirSync(controlDir);
  const stateFile = path.join(threadDir, "state.json");
  const outputFile = path.join(threadDir, "turn-output.md");
  const request = { action: "exec", cwd, stateFile, outputFile, prompt: "Audit initial turn", transport: "app-server" };
  return { tmp, cwd, threadDir, queueDir, controlDir, stateFile, outputFile, request };
}

function enqueueAuditTurn(queueDir, index, mode = "read-only") {
  const id = `q-1700000000000-${index.toString(16).padStart(8, "0")}`;
  const item = { id, mode, prompt: `Queued item ${index}`, createdAt: new Date().toISOString() };
  const file = path.join(queueDir, `${id}.json`);
  const claim = path.join(queueDir, `claiming-${id}.json`);
  fs.writeFileSync(file, JSON.stringify(item));
  return { file, claim, item };
}

async function waitForAuditCondition(read, timeout = 4000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = read();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail("Timed out waiting for runner condition");
}

const quietAuditIo = { writeOut: () => {}, writeErr: () => {} };

for (const { name, threadInsideCwd, envOptIn } of [
  { name: "inside cwd", threadInsideCwd: true, envOptIn: false },
  { name: "inside cwd with the temp override", threadInsideCwd: true, envOptIn: true },
  { name: "inside os.tmpdir outside cwd", threadInsideCwd: false, envOptIn: false },
]) {
  test(`runCodex disallows control and queue dispatch for thread directories ${name}`, async (t) => {
    const oldOptIn = process.env.CODEX_RUNNER_ALLOW_TMP_CONTROL;
    t.after(() => {
      if (oldOptIn === undefined) delete process.env.CODEX_RUNNER_ALLOW_TMP_CONTROL;
      else process.env.CODEX_RUNNER_ALLOW_TMP_CONTROL = oldOptIn;
    });
    if (envOptIn) process.env.CODEX_RUNNER_ALLOW_TMP_CONTROL = "1";
    else delete process.env.CODEX_RUNNER_ALLOW_TMP_CONTROL;

    const { tmp, request, stateFile, controlDir, queueDir } = makeAuditFixture(t, { threadInsideCwd });
    const pending = enqueueAuditTurn(queueDir, 1);
    const steerFile = path.join(controlDir, "steer-refused.json");
    const interruptFile = path.join(controlDir, "interrupt-refused.json");
    fs.writeFileSync(steerFile, JSON.stringify({ prompt: "Should not steer" }));
    fs.writeFileSync(interruptFile, "{}");
    const codexBin = writeAppServerMock(tmp, {
      onStart: "setTimeout(finish, 250);",
      onInterrupt: 'reply(msg.id, {}); finish("interrupted");',
    });
    let activeRun;
    const result = await runCodex({ ...request, codexBin }, {
      ...quietAuditIo,
      writeOut(line) {
        if (line === "[codex] turn started") activeRun = readStateFile(stateFile).activeRun;
      },
    });
    assert.equal(result.status, "completed");
    assert.equal(activeRun.canSteer, false);
    assert.equal(activeRun.canInterrupt, false);
    assert.equal(fs.existsSync(steerFile), true);
    assert.equal(fs.existsSync(interruptFile), true);
    assert.deepEqual(fs.readdirSync(queueDir), [path.basename(pending.file)]);
    assert.equal(readStateFile(stateFile).turns.length, 1);
  });
}

test("runCodex refuses control and queue subdirectories replaced with symlinks", {
  skip: process.platform === "win32",
}, async (t) => {
  const { tmp, request, controlDir, queueDir } = makeAuditFixture(t);
  const externalControl = path.join(tmp, "elsewhere-control");
  const externalQueue = path.join(tmp, "elsewhere-queue");
  fs.mkdirSync(externalControl);
  fs.mkdirSync(externalQueue);
  const externalInterrupt = path.join(externalControl, "interrupt-external.json");
  fs.writeFileSync(externalInterrupt, "{}");
  const queued = enqueueAuditTurn(externalQueue, 1);
  const codexBin = writeAppServerMock(tmp, {
    onStart: "setTimeout(finish, 250);",
    onInterrupt: 'reply(msg.id, {}); finish("interrupted");',
  });
  const result = await runCodex({ ...request, codexBin }, {
    ...quietAuditIo,
    allowTmpControl: true,
    writeOut(line) {
      if (line !== "[codex] turn started") return;
      fs.renameSync(controlDir, controlDir + "-original");
      fs.renameSync(queueDir, queueDir + "-original");
      fs.symlinkSync(externalControl, controlDir, "dir");
      fs.symlinkSync(externalQueue, queueDir, "dir");
    },
  });
  assert.equal(result.status, "completed");
  assert.equal(fs.existsSync(externalInterrupt), true);
  assert.deepEqual(fs.readdirSync(externalControl), [path.basename(externalInterrupt)]);
  assert.deepEqual(fs.readdirSync(externalQueue), [path.basename(queued.file)]);
});

test("runCodex drops unauthorized full-access queue items and consumes valid authorization at handoff", {
  skip: process.platform === "win32",
}, async (t) => {
  const { tmp, request, queueDir, threadDir, stateFile } = makeAuditFixture(t);
  const trustedAuthDir = path.join(tmp, "auth");
  fs.mkdirSync(trustedAuthDir);
  const hash = (text) => createHash("sha256").update(text).digest("hex");
  const variants = [
    "missing", "expired", "wrong-prompt", "wrong-id", "wrong-thread", "wrong-mode", "wrong-created",
    "symlink", "hardlink", "valid",
  ];
  const items = variants.map((variant, index) => {
    const entry = enqueueAuditTurn(queueDir, index + 1, "danger-full-access");
    const { item } = entry;
    const authFile = path.join(trustedAuthDir, `${hash(`${threadDir}:${item.id}`)}.json`);
    const record = {
      id: variant === "wrong-id" ? "not-the-item" : item.id,
      threadDir: variant === "wrong-thread" ? tmp : threadDir,
      mode: variant === "wrong-mode" ? "read-only" : item.mode,
      promptSha256: hash(variant === "wrong-prompt" ? "wrong" : item.prompt),
      createdAt: variant === "wrong-created" ? new Date(0).toISOString() : item.createdAt,
      expiresAt: new Date(Date.now() + (variant === "expired" ? -60_000 : 60_000)).toISOString(),
    };
    if (variant === "symlink" || variant === "hardlink") {
      const other = path.join(tmp, `${variant}.json`);
      fs.writeFileSync(other, JSON.stringify(record));
      if (variant === "symlink") fs.symlinkSync(other, authFile);
      else fs.linkSync(other, authFile);
    } else if (variant !== "missing") {
      fs.writeFileSync(authFile, JSON.stringify(record));
    }
    return { ...entry, authFile };
  });
  const authorized = items.at(-1);
  const codexBin = writeAppServerMock(tmp, {
    onStart: `
if (msg.params.input[0].text === ${JSON.stringify(authorized.item.prompt)}) {
  if (!fs.existsSync(${JSON.stringify(stateFile + ".lock")}) ||
      fs.existsSync(${JSON.stringify(authorized.claim)}) ||
      fs.existsSync(${JSON.stringify(authorized.authFile)})) process.exit(9);
}
finish();
`,
  });
  const errors = [];
  let handoff;
  const result = await runCodex({ ...request, codexBin }, {
    ...quietAuditIo,
    allowTmpControl: true,
    trustedAuthDir,
    writeErr: (line) => errors.push(line),
    spawnQueueRunner(command, args, options) {
      handoff = JSON.parse(fs.readFileSync(args.at(-1), "utf8"));
      assert.equal(fs.existsSync(authorized.claim), true);
      assert.equal(fs.existsSync(authorized.authFile), true);
      assert.equal(fs.existsSync(`${stateFile}.lock`), false);
      return spawn(command, args, options);
    },
  });
  assert.equal(result.status, "completed");
  assert.equal(handoff.queueClaimFile, authorized.claim);
  assert.equal(handoff.queueAuthFile, authorized.authFile);
  for (const { item } of items.slice(0, -1)) {
    assert.ok(errors.some((line) => line.includes(item.id) && line.includes("invalid trusted authorization")));
  }
  const final = await waitForAuditCondition(() => {
    const state = readStateFile(stateFile);
    return state.turns.length === 2 && !state.activeRun && !fs.existsSync(`${stateFile}.lock`) && state;
  });
  assert.deepEqual(fs.readdirSync(queueDir), []);
  assert.equal(fs.existsSync(authorized.authFile), false);
  assert.equal(final.status, "completed");
  assert.equal(final.turns[1].mode, "danger-full-access");
  assert.equal(final.turns[1].promptPreview, authorized.item.prompt);
});

test("runCodex refuses an authorization directory under cwd even with temp control enabled", async (t) => {
  const { tmp, cwd, request, queueDir, threadDir } = makeAuditFixture(t);
  const item = enqueueAuditTurn(queueDir, 1, "danger-full-access");
  const trustedAuthDir = path.join(cwd, "untrusted-auth");
  fs.mkdirSync(trustedAuthDir);
  const hash = (text) => createHash("sha256").update(text).digest("hex");
  fs.writeFileSync(path.join(trustedAuthDir, `${hash(`${threadDir}:${item.item.id}`)}.json`), JSON.stringify({
    id: item.item.id,
    threadDir,
    mode: item.item.mode,
    promptSha256: hash(item.item.prompt),
    createdAt: item.item.createdAt,
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  }));
  const errors = [];
  const codexBin = writeAppServerMock(tmp, { onStart: "finish();" });
  const result = await runCodex({ ...request, codexBin }, {
    ...quietAuditIo,
    allowTmpControl: true,
    trustedAuthDir,
    writeErr: (line) => errors.push(line),
  });
  assert.equal(result.status, "completed");
  assert.deepEqual(fs.readdirSync(queueDir), []);
  assert.match(errors.join("\n"), /invalid trusted authorization/);
});

test("runCodex restores a claim after a busy thread or stale last-run check", async (t) => {
  const { request, stateFile, queueDir } = makeAuditFixture(t);
  const queued = enqueueAuditTurn(queueDir, 1);
  const resume = {
    ...request,
    action: "resume",
    mode: queued.item.mode,
    prompt: queued.item.prompt,
    expectedLastRunId: "old-run",
    queueClaimFile: queued.claim,
  };
  writeStateFileAtomic(stateFile, {
    cwd: request.cwd,
    sessionId: APP_SESSION_ID,
    turns: [{ runId: "winning-run" }],
  });
  const runnerIo = { ...quietAuditIo, allowTmpControl: true };
  fs.renameSync(queued.file, queued.claim);
  const winner = acquireStateLock(stateFile);
  try {
    await assert.rejects(runCodex(resume, runnerIo), /Another Codex turn is already active/);
    assert.equal(fs.existsSync(winner.lockPath), true);
    assert.deepEqual(fs.readdirSync(queueDir), [path.basename(queued.file)]);
  } finally {
    winner.release();
  }
  fs.renameSync(queued.file, queued.claim);
  await assert.rejects(runCodex(resume, runnerIo), { code: "STALE_THREAD_STATE" });
  assert.deepEqual(fs.readdirSync(queueDir), [path.basename(queued.file)]);
  assert.equal(fs.existsSync(`${stateFile}.lock`), false);
  assert.equal(fs.existsSync(request.outputFile), false);
});

test("runCodex recovers a stale claim and restores it when replacement spawn emits ENOENT", async (t) => {
  const { tmp, request, queueDir, threadDir, stateFile } = makeAuditFixture(t);
  const queued = enqueueAuditTurn(queueDir, 1);
  fs.renameSync(queued.file, queued.claim);
  const staleTime = new Date(Date.now() - 20_000);
  fs.utimesSync(queued.claim, staleTime, staleTime);
  const errors = [];
  let generatedRequest;
  const codexBin = writeAppServerMock(tmp, { onStart: "finish();" });
  const result = await runCodex({ ...request, codexBin }, {
    ...quietAuditIo,
    allowTmpControl: true,
    writeErr: (line) => errors.push(line),
    spawnQueueRunner(_command, args, options) {
      generatedRequest = args.at(-1);
      assert.equal(fs.existsSync(queued.claim), true);
      assert.equal(fs.existsSync(queued.file), false);
      assert.equal(JSON.parse(fs.readFileSync(generatedRequest, "utf8")).queueClaimFile, queued.claim);
      return spawn(path.join(threadDir, "missing-runner-binary"), [], options);
    },
  });
  assert.equal(result.status, "completed");
  assert.ok(generatedRequest);
  assert.equal(fs.existsSync(generatedRequest), false);
  assert.equal(fs.existsSync(`${stateFile}.lock`), false);
  assert.deepEqual(fs.readdirSync(queueDir), [path.basename(queued.file)]);
  assert.match(errors.join("\n"), /queue dispatch spawn failed:.*ENOENT/);
});

for (const duringFallback of [false, true]) {
  test(`runCodex does not launch exec on SIGTERM ${duringFallback ? "while awaiting fallback shutdown" : "during app-server initialization"}`, {
    timeout: 7000,
    skip: process.platform === "win32",
  }, async (t) => {
    const { tmp, request, stateFile } = makeAuditFixture(t);
    const initMarker = path.join(tmp, "initializing");
    const shutdownMarker = path.join(tmp, "shutting-down");
    const execMarker = path.join(tmp, "exec-started");
    const codexBin = writeMockCodex(tmp, `
import fs from "node:fs";
if (process.argv[2] !== "app-server") {
  fs.writeFileSync(${JSON.stringify(execMarker)}, "");
  process.exit(0);
}
${duringFallback ? `process.once("SIGTERM", () => {
  fs.writeFileSync(${JSON.stringify(shutdownMarker)}, "");
  setTimeout(() => process.exit(0), 400);
});` : ""}
process.stdin.once("data", () => {
  fs.writeFileSync(${JSON.stringify(initMarker)}, "");
  ${duringFallback ? 'console.log("legacy CLI");' : ""}
});
process.stdin.resume();
`, "mock-init.mjs", { rejectAppServer: false });
    const requestFile = path.join(tmp, "request.json");
    fs.writeFileSync(requestFile, JSON.stringify({ ...request, transport: "auto", codexBin }));
    const runner = spawn(process.execPath, [RUNNER_PATH, "--request-file", requestFile], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    t.after(() => runner.kill("SIGKILL"));
    const stdout = [];
    runner.stdout.on("data", (chunk) => stdout.push(chunk));
    const closed = new Promise((resolve, reject) => {
      runner.once("error", reject);
      runner.once("close", resolve);
    });
    await waitForAuditCondition(() => fs.existsSync(duringFallback ? shutdownMarker : initMarker));
    runner.kill("SIGTERM");
    assert.equal(await closed, 1);
    assert.match(Buffer.concat(stdout).toString("utf8"), /^STATUS=interrupted$/m);
    assert.equal(fs.existsSync(execMarker), false);
    assert.equal(fs.existsSync(`${stateFile}.lock`), false);
    assert.equal(readStateFile(stateFile).status, "interrupted");
  });
}

test("runCodex only accepts app-server replies written to its original exclusive output file", async (t) => {
  const { tmp, request, stateFile, outputFile } = makeAuditFixture(t);
  const movedOutput = outputFile + ".original";
  const codexBin = writeAppServerMock(tmp, { onStart: "setTimeout(finish, 150);" });
  const errors = [];
  const stdout = [];
  const result = await runCodex({ ...request, codexBin }, {
    ...quietAuditIo,
    writeErr: (line) => errors.push(line),
    writeOut(line) {
      stdout.push(line);
      if (line !== "[codex] turn started") return;
      fs.renameSync(outputFile, movedOutput);
      fs.writeFileSync(outputFile, "Unrelated text");
    },
  });
  assert.equal(result.status, "completed");
  assert.equal(result.replyReady, false);
  assert.ok(stdout.includes("REPLY_READY=false"));
  assert.equal(readStateFile(stateFile).replyReady, false);
  assert.equal(fs.readFileSync(outputFile, "utf8"), "Unrelated text");
  assert.equal(fs.readFileSync(movedOutput, "utf8"), "APP REPLY");
  assert.match(errors.join("\n"), /output file changed during the turn/);
});

test("runCodex rejects a preexisting FIFO during queued app-server preflight and restores the claim", {
  skip: process.platform === "win32",
}, (t) => {
  const { tmp, request, stateFile, queueDir, outputFile } = makeAuditFixture(t);
  const queued = enqueueAuditTurn(queueDir, 1);
  fs.renameSync(queued.file, queued.claim);
  writeStateFileAtomic(stateFile, {
    cwd: request.cwd,
    sessionId: APP_SESSION_ID,
    turns: [{ runId: "previous-run" }],
  });
  const fifo = spawnSync("mkfifo", [outputFile], { encoding: "utf8", timeout: 2000 });
  assert.ifError(fifo.error);
  assert.equal(fifo.status, 0, fifo.stderr);
  const codexBin = writeAppServerMock(tmp, { onStart: "finish();" });
  const requestFile = path.join(tmp, "queued-request.json");
  fs.writeFileSync(requestFile, JSON.stringify({
    ...request,
    action: "resume",
    mode: queued.item.mode,
    prompt: queued.item.prompt,
    queueClaimFile: queued.claim,
    expectedLastRunId: "previous-run",
    codexBin,
  }));
  const runner = spawnSync(process.execPath, [RUNNER_PATH, "--request-file", requestFile], {
    encoding: "utf8",
    timeout: 3000,
    killSignal: "SIGKILL",
    env: { ...process.env, CODEX_RUNNER_ALLOW_TMP_CONTROL: "1" },
  });
  assert.ifError(runner.error);
  assert.equal(runner.status, 2);
  assert.match(runner.stderr, /--output-file must be a regular file/);
  assert.equal(fs.lstatSync(outputFile).isFIFO(), true);
  assert.deepEqual(fs.readdirSync(queueDir), [path.basename(queued.file)]);
  assert.equal(fs.existsSync(`${stateFile}.lock`), false);
});

for (const status of ["completed", "failed"]) {
  test(`runCodex honors app-server terminal status ${status} when Stop races completion`, async (t) => {
    const { tmp, request, stateFile, controlDir, queueDir } = makeAuditFixture(t, { useGit: false });
    const queued = enqueueAuditTurn(queueDir, 1);
    const codexBin = writeAppServerMock(tmp, {
      onStart: `if (msg.params.input[0].text === ${JSON.stringify(queued.item.prompt)}) finish();`,
      onInterrupt: `finish(${JSON.stringify(status)}); reply(msg.id, {});`,
    });
    const timeouts = [];
    const realSetTimeout = globalThis.setTimeout;
    const timeoutSpy = t.mock.method(globalThis, "setTimeout", (handler, delay, ...args) => {
      timeouts.push(delay);
      return realSetTimeout(handler, delay, ...args);
    });
    const result = await runCodex({ ...request, codexBin, skipGitRepoCheck: true }, {
      ...quietAuditIo,
      allowTmpControl: true,
      appServerInitTimeoutMs: 1000,
      writeOut(line) {
        if (line === "[codex] turn started") {
          const { runId } = readStateFile(stateFile).activeRun;
          fs.writeFileSync(path.join(controlDir, "interrupt-late.json"), JSON.stringify({ runId }));
        }
      },
    });
    timeoutSpy.mock.restore();
    assert.ok(timeouts.includes(4000));
    assert.equal(result.status, status);
    assert.equal(result.replyReady, status === "completed");
    const ack = JSON.parse(fs.readFileSync(path.join(controlDir, "ack-late.json"), "utf8"));
    assert.equal(ack.ok, true);
    if (status === "completed") {
      const final = await waitForAuditCondition(() => {
        const state = readStateFile(stateFile);
        return state.turns.length === 2 && !state.activeRun && !fs.existsSync(`${stateFile}.lock`) && state;
      });
      assert.equal(final.status, "completed");
      assert.equal(final.skipGitRepoCheck, true);
      assert.equal(fs.existsSync(queued.claim), false);
      assert.equal(fs.existsSync(queued.file), false);
    } else {
      assert.equal(fs.existsSync(queued.file), true);
      assert.equal(readStateFile(stateFile).turns.length, 1);
    }
  });
}

test("runCodex fails promptly and releases the lock on an oversized app-server frame without a newline", {
  timeout: 3500,
}, async (t) => {
  const { tmp, request, stateFile } = makeAuditFixture(t);
  const codexBin = writeAppServerMock(tmp, {
    onStart: `
const oversized = JSON.stringify({ method: "turn/completed", params: {
  turn: { status: "completed", items: ["x".repeat(2048)] },
} });
process.stdout.write(oversized.slice(0, 512));
setTimeout(() => process.stdout.write(oversized.slice(512)), 20);
`,
  });
  const errors = [];
  const result = await runCodex({ ...request, codexBin, transport: "auto" }, {
    ...quietAuditIo,
    maxFrameBytes: 512,
    writeErr: (line) => errors.push(line),
  });
  assert.equal(result.status, "failed");
  assert.equal(result.transport, "app-server");
  assert.equal(result.replyReady, false);
  assert.equal(fs.existsSync(`${stateFile}.lock`), false);
  assert.match(errors.join("\n"), /Codex app-server frame exceeded maximum size limit/);
  assert.equal(readStateFile(stateFile).turns[0].error, "Codex app-server frame exceeded maximum size limit");
});

test("runCodex enforces app-server Git preflight and persists an explicit skip across resume", async (t) => {
  const { tmp, cwd, request, stateFile, outputFile } = makeAuditFixture(t, { useGit: false });
  const launchMarker = path.join(tmp, "app-started");
  const codexBin = writeAppServerMock(tmp, {
    setup: `fs.writeFileSync(${JSON.stringify(launchMarker)}, "started");`,
    onStart: "finish();",
  });
  const options = { ...request, codexBin };
  await assert.rejects(runCodex(options, quietAuditIo), /Not inside a trusted Git repository; pass --skip-git-repo-check to run here\./);
  assert.equal(fs.existsSync(launchMarker), false);
  assert.equal(fs.existsSync(`${stateFile}.lock`), false);
  assert.equal(fs.existsSync(outputFile), false);

  assert.equal((await runCodex({ ...options, skipGitRepoCheck: true }, quietAuditIo)).status, "completed");
  assert.equal(readStateFile(stateFile).skipGitRepoCheck, true);
  assert.equal((await runCodex({ ...options, action: "resume" }, quietAuditIo)).status, "completed");
  assert.equal(readStateFile(stateFile).skipGitRepoCheck, true);

  fs.writeFileSync(path.join(cwd, ".git"), "gitdir: worktrees/example\n");
  const nested = path.join(cwd, "nested");
  fs.mkdirSync(nested);
  assert.equal((await runCodex({ ...options, cwd: nested }, quietAuditIo)).status, "completed");
  assert.equal(readStateFile(stateFile).skipGitRepoCheck, undefined);
});
