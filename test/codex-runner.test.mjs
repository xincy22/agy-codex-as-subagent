import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  acquireStateLock,
  buildCodexArgs,
  createJsonlFramer,
  getTrustedWindowsTaskkillPath,
  isValidUuid,
  mergeRequestOptions,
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
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeMockCodex(dir, body, name = "mock-codex.mjs") {
  const file = path.join(dir, name);
  fs.writeFileSync(file, body, "utf8");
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
      replyReady: true, sessionId, outputFile, durationMs, usage, error: null,
    },
  ]);

  const active = runningState.activeRun;
  assert.equal(runningState.sessionId, sessionId);
  assert.equal(runningState.status, "running");
  assert.deepEqual(active, {
    runId: result.runId, action: "exec", mode: "read-only", model: "gpt-6.2-sol", effort: "high",
    startedAt: runningState.turns[0].startedAt, eventsFile, outputFile, requestFile, pid: process.pid,
    childPid: active.childPid,
  });
  assert.ok(Number.isInteger(active.childPid) && active.childPid > 0);
  const { pid, childPid, ...activeDetails } = active;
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
