import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  rmSync, statSync, symlinkSync, utimesSync, writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  formatRosterMessage, handlePreInvocation, resolveScratchCodexDir, scanCodexThreads,
} from "../hooks/roster.mjs";

const conversationId = "aabb1234-5abc-66de-7f00-aabbccddeeff";
const cliPath = fileURLToPath(new URL("../hooks/roster.mjs", import.meta.url));

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "codex-hook-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const artifactDirectoryPath = join(dir, "artifacts");
  const scratch = join(artifactDirectoryPath, "scratch", "codex");
  const dataDir = join(dir, "plugin-data");
  const cacheDir = join(dataDir, "roster-state");
  const input = { conversationId, artifactDirectoryPath, initialNumSteps: 10, invocationNum: 1, hookEventName: "PreInvocation" };
  return {
    dir, scratch, dataDir, cacheDir,
    cacheFile: join(cacheDir, `${conversationId}.json`),
    input,
    invoke: (changes = {}) => handlePreInvocation({ ...input, ...changes }, { dataDir }),
  };
}

function writeThread(scratch, name, state = {}) {
  const dir = join(scratch, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "state.json"), JSON.stringify(state));
  return dir;
}

function message(result) {
  const message = result.injectSteps?.[0]?.systemMessage?.systemMessage;
  assert.equal(typeof message, "string");
  assert.deepEqual(result, { injectSteps: [{ systemMessage: { systemMessage: message } }] });
  return message;
}

test("resolves absolute artifact paths and falls back in Antigravity environment order", () => {
  const artifactDirectoryPath = join(tmpdir(), "artifacts");
  const executable = join(tmpdir(), "executable-data");
  const app = join(tmpdir(), "app-data");
  const env = { ANTIGRAVITY_EXECUTABLE_DATA_DIR: executable, ANTIGRAVITY_APP_DATA_DIR: app };
  const fallback = (dir) => join(dir, "brain", conversationId, "scratch", "codex");
  assert.equal(resolveScratchCodexDir({ artifactDirectoryPath }, env), join(artifactDirectoryPath, "scratch", "codex"));
  assert.equal(resolveScratchCodexDir({ conversationId, artifactDirectoryPath: "relative" }, env), fallback(executable));
  assert.equal(resolveScratchCodexDir({ conversationId, artifactDirectoryPath: `${artifactDirectoryPath}\0` }, env), fallback(executable));
  assert.equal(resolveScratchCodexDir({ conversationId }, { ...env, ANTIGRAVITY_EXECUTABLE_DATA_DIR: "" }), fallback(app));
  assert.equal(resolveScratchCodexDir({ conversationId }, {}), fallback(join(homedir(), ".gemini", "antigravity")));
  assert.equal(resolveScratchCodexDir({ conversationId: "../unsafe" }, env), null);
});

test("stays silent with missing or empty scratch and creates no cache", (t) => {
  const { scratch, dataDir, invoke } = fixture(t);
  assert.deepEqual(invoke(), {});
  assert.equal(existsSync(dataDir), false);
  mkdirSync(scratch, { recursive: true });
  assert.deepEqual(invoke(), {});
  assert.equal(existsSync(dataDir), false);
});

test("injects once, then reports finishes, panel turns, queue changes, and closed threads", (t) => {
  const { scratch, cacheFile, invoke } = fixture(t);
  const firstTurn = { runId: "run-1", promptSource: "parent" };
  const state = { status: "running", activeRun: { pid: process.pid }, turns: [firstTurn] };
  const review = writeThread(scratch, "review", state);
  const build = writeThread(scratch, "build", { status: "completed" });

  const first = message(invoke());
  assert.match(first, /^- review \(running, 1 turn\)$/m);
  assert.match(first, /^- build \(completed, 0 turns\)$/m);
  assert.match(first, /Closed threads are deleted from scratch\/codex\/ and omitted here\.$/);
  assert.equal(statSync(cacheFile).mode & 0o777, 0o600);
  assert.deepEqual(invoke(), {});

  const completed = { ...state, status: "completed", activeRun: null };
  writeThread(scratch, "review", completed);
  assert.match(message(invoke()), /^- review \(completed, 1 turn\)$/m);
  assert.deepEqual(invoke(), {});

  writeThread(scratch, "review", {
    ...completed, turns: [...completed.turns, { runId: "run-2", promptSource: "panel_user", promptPreview: "private prompt" }],
  });
  const panel = message(invoke());
  assert.match(panel, /^- review \(completed, 2 turns, last: panel_user\)$/m);
  assert.doesNotMatch(panel, /private prompt/);

  const queue = join(review, "queue");
  mkdirSync(queue);
  writeFileSync(join(queue, "q-1700000000000-abcdef01.json"), "{}");
  assert.match(message(invoke()), /queued: 1/);
  assert.deepEqual(invoke(), {});

  rmSync(build, { recursive: true });
  const remaining = message(invoke());
  assert.match(remaining, /^- review /m);
  assert.doesNotMatch(remaining, /^- build /m);

  rmSync(review, { recursive: true });
  assert.equal(message(invoke()), "Codex subagents in this conversation: none remaining (all previous Codex threads were closed).");
  assert.deepEqual(JSON.parse(readFileSync(cacheFile, "utf8")), { hash: "", hadThreads: false, lastInitialNumSteps: 10 });
  assert.deepEqual(invoke(), {});
});

test("reinjects after a step-count drop from a silent invocation", (t) => {
  const { scratch, invoke } = fixture(t);
  writeThread(scratch, "review");
  const first = message(invoke({ initialNumSteps: 10 }));
  assert.deepEqual(invoke({ initialNumSteps: 40 }), {});
  assert.equal(message(invoke({ initialNumSteps: 20 })), first);
  assert.deepEqual(invoke({ initialNumSteps: 20 }), {});
});

test("keeps deduplication independent of timestamps and tracks run and prompt source changes", (t) => {
  const { scratch, input, invoke } = fixture(t);
  const old = "2026-11-01T00:00:00Z";
  const fresh = "2026-11-02T00:00:00Z";
  writeThread(scratch, "alpha", { updatedAt: fresh });
  writeThread(scratch, "beta", { updatedAt: old });
  message(invoke());
  writeThread(scratch, "alpha", { updatedAt: old });
  writeThread(scratch, "beta", { updatedAt: fresh });
  assert.deepEqual(scanCodexThreads(scratch).map(({ name }) => name), ["beta", "alpha"]);
  assert.deepEqual(invoke(), {});

  writeThread(scratch, "alpha", { turns: [{ runId: "run-1", promptSource: "parent" }] });
  message(invoke());
  writeThread(scratch, "alpha", { turns: [{ runId: "run-2", promptSource: "parent" }] });
  message(invoke());
  writeThread(scratch, "alpha", { turns: [{ runId: "run-2", promptSource: "panel_user" }] });
  assert.match(message(invoke()), /last: panel_user/);
  assert.deepEqual(invoke(), {});
  assert.match(message(invoke({ conversationId: "bbbb1234" })), /last: panel_user/);
  assert.deepEqual(invoke({ conversationId: input.conversationId }), {});
});

test("reports live PIDs, persisted fields, queue counts and stable sort order", (t) => {
  const { scratch } = fixture(t);
  const updatedAt = "2026-11-01T00:00:00Z";
  const running = writeThread(scratch, "live", {
    status: "completed", activeRun: { pid: -1, childPid: process.pid }, mode: "read-only", model: "gpt-6.2-sol",
    effort: "high", cwd: join(tmpdir(), "project"), turns: [{ runId: "last", promptSource: "panel_user" }], updatedAt,
  });
  writeThread(scratch, "zeta", { updatedAt: "2026-11-02T00:00:00Z" });
  writeThread(scratch, "alpha", { updatedAt: "2026-11-02T00:00:00Z" });
  writeThread(scratch, "interrupted", { status: "running", activeRun: { pid: 0, childPid: process.pid + 0x100000000 } });
  const queue = join(running, "queue");
  mkdirSync(queue);
  const regular = join(queue, "q-17000000000000-abcdef01.json");
  writeFileSync(regular, "{}");
  writeFileSync(join(queue, "q-1700000000000-ABCDEF01.json"), "{}");
  writeFileSync(join(queue, "claimed-q-1700000000000-abcdef01.json"), "{}");
  symlinkSync(regular, join(queue, "q-1700000000000-abcdef02.json"));
  mkdirSync(join(queue, "q-1700000000000-abcdef03.json"));
  symlinkSync(queue, join(scratch, "alpha", "queue"));

  const threads = scanCodexThreads(scratch);
  assert.deepEqual(threads.map(({ name, status, queuedCount }) => [name, status, queuedCount]), [
    ["live", "running", 1], ["alpha", "pending", 0], ["zeta", "pending", 0], ["interrupted", "interrupted", 0],
  ]);
  assert.deepEqual(threads[0], {
    name: "live", status: "running", turnCount: 1, mode: "read-only", model: "gpt-6.2-sol", effort: "high",
    cwdName: "project", lastRunId: "last", lastPromptSource: "panel_user", queuedCount: 1, updatedAt,
  });
  assert.match(formatRosterMessage(threads), /read-only, gpt-6\.2-sol, last: panel_user, queued: 1/);
});

test("treats EPERM as a live process and ESRCH as interrupted", (t) => {
  const { scratch } = fixture(t);
  writeThread(scratch, "protected", { activeRun: { pid: 1234 } });
  writeThread(scratch, "exited", { status: "running", activeRun: { pid: 5678 } });
  const kill = t.mock.method(process, "kill", (pid, signal) => {
    assert.equal(signal, 0);
    throw Object.assign(new Error("PID probe failed"), { code: pid === 1234 ? "EPERM" : "ESRCH" });
  });
  assert.deepEqual(scanCodexThreads(scratch).map(({ name, status }) => [name, status]), [
    ["protected", "running"], ["exited", "interrupted"],
  ]);
  assert.equal(kill.mock.callCount(), 2);
});

test("rejects symlinked roots, threads and state files, hard links and invalid thread names", (t) => {
  const { dir, scratch, invoke } = fixture(t);
  const external = writeThread(dir, "external", { status: "completed" });
  const externalState = join(external, "state.json");
  mkdirSync(scratch, { recursive: true });
  symlinkSync(external, join(scratch, "linked-thread"));
  const hardLink = join(scratch, "hard-linked-state");
  const symLink = join(scratch, "symlinked-state");
  mkdirSync(hardLink);
  mkdirSync(symLink);
  linkSync(externalState, join(hardLink, "state.json"));
  symlinkSync(externalState, join(symLink, "state.json"));
  writeThread(scratch, "invalid name");
  writeThread(scratch, "x".repeat(65));
  const malformed = writeThread(scratch, "malformed");
  writeFileSync(join(malformed, "state.json"), "{");
  assert.deepEqual(scanCodexThreads(scratch), []);
  assert.deepEqual(invoke(), {});

  writeThread(scratch, "regular");
  assert.deepEqual(scanCodexThreads(scratch).map(({ name }) => name), ["regular"]);
  const outsideScratch = join(dir, "outside", "codex");
  writeThread(outsideScratch, "outside-thread");
  const rootAlias = join(dir, "root-alias");
  mkdirSync(join(rootAlias, "scratch"), { recursive: true });
  symlinkSync(outsideScratch, join(rootAlias, "scratch", "codex"));
  assert.deepEqual(invoke({ artifactDirectoryPath: rootAlias }), {});
  const scratchAlias = join(dir, "scratch-alias");
  mkdirSync(scratchAlias);
  symlinkSync(join(dir, "outside"), join(scratchAlias, "scratch"));
  assert.deepEqual(invoke({ artifactDirectoryPath: scratchAlias }), {});
});

test("prunes old conversation files without touching a fresh cache or unrelated files", (t) => {
  const { scratch, cacheDir, cacheFile, invoke } = fixture(t);
  writeThread(scratch, "review");
  mkdirSync(cacheDir, { recursive: true });
  const stale = join(cacheDir, "aaaa1234.json");
  const fresh = join(cacheDir, "bbbb1234.json");
  const other = join(cacheDir, "unrelated.json");
  const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
  for (const path of [stale, fresh, other]) writeFileSync(path, "{}");
  for (const path of [stale, other]) utimesSync(path, old, old);
  message(invoke());
  assert.equal(existsSync(stale), false);

  writeFileSync(stale, "{}");
  for (const path of [stale, cacheFile]) utimesSync(path, old, old);
  assert.deepEqual(invoke({ invocationNum: 32 }), {});
  assert.deepEqual(readdirSync(cacheDir).sort(), ["bbbb1234.json", `${conversationId}.json`, "unrelated.json"].sort());
});

test("CLI emits JSON for hook input, --list, and malformed input", (t) => {
  const { scratch, dataDir, input, cacheFile } = fixture(t);
  writeThread(scratch, "review");
  const env = { ...process.env, PLUGIN_DATA: dataDir };
  const cli = (args, stdin) => {
    const run = spawnSync(process.execPath, [cliPath, ...args], { input: stdin, encoding: "utf8", env, timeout: 5000 });
    assert.ifError(run.error);
    assert.equal(run.status, 0);
    assert.equal(run.stderr, "");
    return run.stdout;
  };
  assert.deepEqual(JSON.parse(cli(["--list", scratch], "")), scanCodexThreads(realpathSync(scratch)));
  assert.equal(existsSync(cacheFile), false);
  assert.equal(cli([], "invalid JSON"), "{}\n");
  assert.equal(cli([], "null"), "{}\n");
  assert.equal(cli(["--list"], ""), "{}\n");
  assert.equal(cli([], JSON.stringify({ ...input, hookEventName: "SessionStart" })), "{}\n");
  assert.match(message(JSON.parse(cli([], JSON.stringify(input)))), /^- review \(pending, 0 turns\)$/m);
  assert.equal(cli([], JSON.stringify(input)), "{}\n");
});

test("hooks.json registers one enabled Antigravity PreInvocation command", () => {
  const manifest = JSON.parse(readFileSync(new URL("../hooks.json", import.meta.url), "utf8"));
  assert.deepEqual(manifest, {
    "codex-subagent-roster": {
      enabled: true,
      PreInvocation: [{ type: "command", command: "node ./hooks/roster.mjs", timeout: 5 }],
    },
  });
});
