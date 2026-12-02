import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import {
  isPidAlive, isValidConversationId, isValidThreadSlug, listThreads, parseEvents, readAvailableModels, readGitBranch,
  readSessionTelemetry, readThread, registerAssetRoutes, registerSendRoute, registerViewerRoutes, resolveScratchRoot,
  sendToThread,
} from "../sidecars/codex_pane/main.mjs";

const CONVERSATION = "a0b1c2d3-0000-0000-0000-0123456789ab";
const SESSION = "2b76c81f-0fcc-43d4-b95e-883aa8d2dfbf";
const STARTED = "2026-12-02T00:00:00.000Z";
const FINISHED = "2026-12-02T00:02:00.000Z";
const DIRECTORY_LINK = process.platform === "win32" ? "junction" : "dir";

function fileSymlink(t, target, path) {
  try {
    symlinkSync(target, path, "file");
    return true;
  } catch (error) {
    if (process.platform !== "win32" || !["EPERM", "EACCES"].includes(error.code)) throw error;
    t.skip("Windows file symlink privileges are unavailable");
    return false;
  }
}

function fixture(t) {
  const work = mkdtempSync(join(tmpdir(), "codex-pane-test-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const appData = join(work, "app-data");
  const root = join(appData, "brain", CONVERSATION, "scratch", "codex");
  mkdirSync(root, { recursive: true });
  return {
    work, appData, root, options: { appDataDirs: [appData] },
    addThread(name, state, files = {}) {
      const directory = join(root, name);
      mkdirSync(directory, { recursive: true });
      if (state) writeJson(join(directory, "state.json"), state);
      for (const [relative, value] of Object.entries(files)) {
        const path = join(directory, relative);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value));
      }
      return directory;
    },
  };
}

function writeJson(path, value) {
  writeFileSync(path, JSON.stringify(value));
}

function sendFixture(t) {
  const context = fixture(t);
  const state = { sessionId: SESSION, cwd: context.work, status: "completed", mode: "read-only", turns: [{ runId: "previous" }] };
  const thread = context.addThread("architect", state);
  const runnerPath = join(context.work, "fake-runner.mjs");
  writeFileSync(runnerPath, "");
  const calls = [];
  let unrefCalls = 0;
  const options = {
    ...context.options, runnerPath, pidIsAlive: () => false,
    spawnFn(...args) {
      calls.push(args);
      return { unref() { unrefCalls++; } };
    },
  };
  const payload = { prompt: "Check the result.", mode: "auto-review", expectedLastRunId: "previous" };
  return {
    ...context, state, thread, options, payload, calls,
    get unrefCalls() { return unrefCalls; },
    send(data = payload, overrides = {}) { return sendToThread(CONVERSATION, "architect", data, { ...options, ...overrides }); },
  };
}

function journal(runId, events) {
  return events.map((event, index) => JSON.stringify({
    schema: 1, seq: index + 1, ts: STARTED, runId, ...event,
  })).join("\n") + "\n";
}

test("validates conversation IDs and thread slugs at exact length and character boundaries", (t) => {
  assert.equal(isValidConversationId(CONVERSATION), true);
  assert.equal(isValidConversationId("1234ABCD"), true);
  assert.equal(isValidConversationId("A".repeat(64)), true);
  for (const id of [null, [], 12345678, "", "..", "1234567", "a".repeat(65), "1234567G", "12345678\n",
    " 12345678", "../12345678", "12345678/../deadbeef", "12345678\\deadbeef", "12345678%2fdeadbeef"]) {
    assert.equal(isValidConversationId(id), false, String(id));
  }
  for (const slug of ["architect", "runner-impl", "v2.1_x", "A".repeat(64)]) {
    assert.equal(isValidThreadSlug(slug), true, slug);
  }
  for (const slug of [null, ["foo"], "", ".", "..", "/runner", "../runner", "a/b", "a\\b", "a b", "a\n",
    "a%2fb", "a:b", "测试", "a".repeat(65)]) {
    assert.equal(isValidThreadSlug(slug), false, String(slug));
  }
  const { options } = fixture(t);
  assert.equal(resolveScratchRoot("../12345678", options), null);
  assert.deepEqual(listThreads("invalid", options), []);
  assert.equal(readThread(CONVERSATION, "..", options), null);
});

test("registers only POST viewer routes and reads their JSON body fields", (t) => {
  const { options, addThread } = fixture(t);
  addThread("architect", null, { "turn-1-output.md": "Reply", "turn-2-output.md": "Follow-up" });
  const routes = new Map();
  registerViewerRoutes({ api(path, handler, method) { routes.set(method + " " + path, handler); } }, options);
  assert.deepEqual([...routes.keys()], ["POST /api/threads", "POST /api/thread"]);
  const list = routes.get("POST /api/threads");
  const detail = routes.get("POST /api/thread");
  assert.equal(list({ conversationId: CONVERSATION }).threads[0].name, "architect");
  const invalidList = list({ conversationId: ".." });
  assert.deepEqual(invalidList.threads, []);
  assert.ok(Array.isArray(invalidList.models) && invalidList.models.length > 0);
  const data = { conversationId: CONVERSATION, thread: "architect" };
  assert.equal(detail(data).thread.turnCount, 2);
  assert.equal(detail({ ...data, turnIndex: 1 }).thread.turns[0].reply, "Follow-up");
  assert.deepEqual(detail({ ...data, turnIndex: "1" }), { thread: null });
  assert.deepEqual(detail({ ...data, thread: "../architect" }), { thread: null });
});

test("refuses to start the SDK without a sidecar UI token", () => {
  const entry = fileURLToPath(new URL("../sidecars/codex_pane/main.mjs", import.meta.url));
  const result = spawnSync(process.execPath, [entry], {
    env: { ...process.env, ANTIGRAVITY_SIDECAR_UI_TOKEN: "" },
    encoding: "utf8",
    timeout: 5000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Antigravity did not provide the sidecar UI token/);
});

test("registers send only as an SDK POST and returns JSON with the preflight HTTP status", async (t) => {
  const context = sendFixture(t);
  const routes = new Map();
  class SdkResponse {
    constructor(body, options) { Object.assign(this, options, { body }); }
  }
  registerSendRoute({ api(path, handler, method) { routes.set(method + " " + path, handler); } }, SdkResponse, context.options);
  assert.deepEqual([...routes.keys()], ["POST /api/send"]);
  const handler = routes.get("POST /api/send");
  const data = { conversationId: CONVERSATION, thread: "architect", ...context.payload };
  const response = await handler({ ...data, expectedLastRunId: "obsolete" });
  assert.equal(response.status, 409);
  assert.equal(response.contentType, "application/json");
  assert.deepEqual(JSON.parse(response.body), {
    ok: false, code: "stale", error: "Newer turn detected. Thread refreshed; review before sending.",
  });
  const accepted = await handler(data);
  assert.equal(accepted.status, 200);
  assert.equal(JSON.parse(accepted.body).ok, true);
  assert.equal(context.calls.length, 1);
});

test("rejects invalid send body fields and path identifiers before creating a request", async (t) => {
  const { thread, options, payload, calls, send } = sendFixture(t);
  for (const invalid of [null, [], {}, { ...payload, prompt: {} }, { ...payload, prompt: " \n\t" },
    { ...payload, prompt: "界".repeat(100_000) }, { ...payload, mode: undefined }, { ...payload, mode: "READ-ONLY" },
    Object.assign(Object.create({ mode: "danger-full-access" }), { prompt: "An implicit mode is invalid" }),
    { ...payload, mode: ["read-only"] }, { ...payload, expectedLastRunId: false }, { ...payload, expectedLastRunId: "" },
    { ...payload, expectedLastRunId: " " }, { ...payload, expectedLastRunId: "x".repeat(129) }]) {
    const result = await send(invalid);
    assert.equal(result.status, 400);
    assert.equal(result.code, "invalid_input");
  }
  assert.equal((await sendToThread("../bad", "architect", payload, options)).status, 400);
  assert.equal((await sendToThread(CONVERSATION, "../architect", payload, options)).status, 400);
  assert.equal((await sendToThread(CONVERSATION, "missing", payload, options)).status, 404);
  assert.deepEqual(calls, []);
  assert.deepEqual(readdirSync(thread), ["state.json"]);
});

test("requires a canonical UUID and an existing absolute working directory to resume", async (t) => {
  const { options, work, state, thread, send, calls, addThread } = sendFixture(t);
  for (const overrides of [
    { sessionId: null }, { sessionId: "just-a-string" }, { sessionId: SESSION + "\n" },
    { cwd: null }, { cwd: "." }, { cwd: join(work, "missing-directory") },
  ]) {
    writeJson(join(thread, "state.json"), { ...state, ...overrides });
    assert.deepEqual(await send(), {
      status: 400, ok: false, code: "unbound", error: "Thread has no active Codex session to resume.",
    });
    assert.equal(readThread(CONVERSATION, "architect", options).canResume, false);
  }
  addThread("no-state");
  assert.equal((await sendToThread(CONVERSATION, "no-state", { prompt: "Hello", mode: "read-only" }, options)).code, "unbound");
  assert.deepEqual(calls, []);
  assert.deepEqual(readdirSync(thread), ["state.json"]);
});

test("refuses to send through a linked thread directory or a hard-linked state file", async (t) => {
  const { options, work, root, state, thread, payload, send, calls } = sendFixture(t);
  const alias = join(root, "linked-thread");
  symlinkSync(thread, alias, DIRECTORY_LINK);
  assert.equal((await sendToThread(CONVERSATION, "linked-thread", payload, options)).status, 404);
  const outside = join(work, "external-state.json");
  writeJson(outside, state);
  rmSync(join(thread, "state.json"));
  linkSync(outside, join(thread, "state.json"));
  assert.equal((await send()).code, "unbound");
  assert.deepEqual(calls, []);
  assert.deepEqual(readdirSync(thread), ["state.json"]);
});

test("refuses to send with a state file symlink", async (t) => {
  const { work, state, thread, send, calls } = sendFixture(t);
  const outside = join(work, "external-state.json");
  writeJson(outside, state);
  rmSync(join(thread, "state.json"));
  if (!fileSymlink(t, outside, join(thread, "state.json"))) return;
  assert.equal((await send()).code, "unbound");
  assert.deepEqual(calls, []);
  assert.deepEqual(readdirSync(thread), ["state.json"]);
});

test("rejects sends for live runner or child PIDs and fresh or live lock owners", async (t) => {
  const { thread, state, send, payload, calls } = sendFixture(t);
  const pidIsAlive = (pid) => pid === 71;
  const busy = { status: 409, ok: false, code: "busy", error: "Codex is currently running on this thread." };
  for (const owner of [{ pid: 71 }, { pid: 73, childPid: 71 }]) {
    writeJson(join(thread, "state.json"), { ...state, activeRun: owner });
    assert.deepEqual(await send(payload, { pidIsAlive }), busy);
  }
  writeJson(join(thread, "state.json"), { ...state, activeRun: null });
  const lockPath = join(thread, "state.json.lock");
  const old = new Date(0);
  writeFileSync(lockPath, "");
  assert.deepEqual(await send(payload, { pidIsAlive }), busy);
  for (const owner of [{ pid: 71 }, { pid: 72, childPid: 71 }]) {
    writeJson(lockPath, owner);
    utimesSync(lockPath, old, old);
    assert.deepEqual(await send(payload, { pidIsAlive }), busy);
  }
  assert.deepEqual(calls, []);
  assert.deepEqual(readdirSync(thread).sort(), ["state.json", "state.json.lock"]);
});

test("stale preflight leaves both state and request directory alone", async (t) => {
  const { thread, payload, send, calls } = sendFixture(t);
  const before = readFileSync(join(thread, "state.json"), "utf8");
  for (const expectedLastRunId of ["obsolete", null]) {
    const result = await send({ ...payload, expectedLastRunId });
    assert.equal(result.status, 409);
    assert.equal(result.code, "stale");
    assert.equal(result.error, "Newer turn detected. Thread refreshed; review before sending.");
  }
  assert.equal(readFileSync(join(thread, "state.json"), "utf8"), before);
  assert.deepEqual(readdirSync(thread), ["state.json"]);
  assert.deepEqual(calls, []);
});

test("writes an exclusive private panel request, then detaches and unreferences the runner", async (t) => {
  const context = sendFixture(t);
  const { thread, payload, calls, options, state, send } = context;
  const lock = join(thread, "state.json.lock");
  writeJson(lock, { pid: 84 });
  utimesSync(lock, new Date(0), new Date(0));
  const prompt = "  问题\nReview this exactly.  ";
  const result = await send({ ...payload, prompt, mode: "workspace-write" });
  assert.equal(result.status, 200);
  assert.equal(result.ok, true);
  assert.match(result.stem, /^turn-\d+-u-[0-9a-f]{8}$/);
  const dir = realpathSync(thread);
  for (const [field, suffix] of [["requestFile", "-request.json"], ["outputFile", "-output.md"], ["eventsFile", "-events.jsonl"]]) {
    assert.equal(result[field], join(dir, result.stem + suffix));
  }
  if (process.platform !== "win32") assert.equal(statSync(result.requestFile).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(readFileSync(result.requestFile, "utf8")), {
    action: "resume", mode: "workspace-write", promptSource: "panel_user", expectedLastRunId: "previous",
    stateFile: join(dir, "state.json"), outputFile: result.outputFile, eventsFile: result.eventsFile, prompt,
  });
  assert.equal(calls.length, 1);
  const [[executable, args, childOptions]] = calls;
  assert.equal(executable, process.execPath);
  assert.deepEqual(args, [realpathSync(options.runnerPath), "--request-file", result.requestFile]);
  assert.equal(childOptions.cwd, state.cwd);
  assert.equal(childOptions.detached, true);
  assert.deepEqual(childOptions.stdio, ["ignore", "pipe", "pipe"]);
  assert.equal(childOptions.windowsHide, true);
  assert.equal(childOptions.env.ELECTRON_RUN_AS_NODE, "1");
  assert.equal(childOptions.env.NODE_OPTIONS, undefined);
  assert.equal(childOptions.env.ANTIGRAVITY_SIDECAR_UI_TOKEN, undefined);
  assert.equal(context.unrefCalls, 1);
  assert.deepEqual(JSON.parse(readFileSync(join(thread, "state.json"), "utf8")), state);

  const unguarded = await send({ prompt: "x".repeat(256 * 1024), mode: "read-only" });
  assert.equal(unguarded.ok, true);
  assert.equal(Object.hasOwn(JSON.parse(readFileSync(unguarded.requestFile, "utf8")), "expectedLastRunId"), false);
  assert.notEqual(unguarded.stem, result.stem);

  writeJson(join(thread, "state.json"), { ...state, turns: [] });
  const first = await send({ prompt: "First legacy follow-up", mode: "auto-review", expectedLastRunId: null });
  assert.equal(first.ok, true);
  assert.equal(JSON.parse(readFileSync(first.requestFile, "utf8")).expectedLastRunId, null);
});

test("missing runner and synchronous or asynchronous spawn failures leave no phantom request", async (t) => {
  const { work, thread, payload, send } = sendFixture(t);
  const missing = join(work, "does-not-exist");
  assert.equal((await send(payload, { runnerPath: missing })).code, "runner_unavailable");
  assert.equal((await send(payload, { spawnFn() { throw new Error("bad spawn"); } })).code, "spawn_failed");
  assert.equal((await send(payload, { spawnFn: () => spawn(missing) })).code, "spawn_failed");
  assert.deepEqual(readdirSync(thread), ["state.json"]);
});

test("blocks concurrent sends while a detached runner is starting", async (t) => {
  const { options, payload, send, thread } = sendFixture(t);
  writeFileSync(options.runnerPath, "console.log('[codex-runner] accepted runId=test'); setTimeout(() => {}, 5000);\n");
  let child;
  const first = send(payload, { spawnFn: (...args) => (child = spawn(...args)) });
  try {
    assert.equal((await send()).code, "busy");
    assert.equal((await first).ok, true);
    assert.equal(readThread(CONVERSATION, "architect", options).busy, true);
    assert.equal(readdirSync(thread).filter((name) => name.endsWith("-request.json")).length, 1);
  } finally {
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      child.ref();
      const closed = once(child, "close");
      child.kill();
      await closed;
    }
  }
});

test("cleans up abandoned request and returns 409 when runner rejects before accepting", async (t) => {
  const { options, payload, send, thread } = sendFixture(t);
  writeFileSync(options.runnerPath, "process.stderr.write('Stale thread state\\n'); process.exit(3);\n");
  const staleRes = await send(payload, { spawnFn: (...args) => spawn(...args), checkCodex: false });
  assert.equal(staleRes.status, 409);
  assert.equal(staleRes.code, "stale");
  assert.deepEqual(readdirSync(thread), ["state.json"]);

  writeFileSync(options.runnerPath, "process.stderr.write('Another Codex turn is already active\\n'); process.exit(2);\n");
  const busyRes = await send(payload, { spawnFn: (...args) => spawn(...args), checkCodex: false });
  assert.equal(busyRes.status, 409);
  assert.equal(busyRes.code, "busy");
  assert.deepEqual(readdirSync(thread), ["state.json"]);
});

test("selects the first app data root that owns the conversation and rejects symlinked scratch directories", (t) => {
  const { work, appData, root } = fixture(t);
  const first = join(work, "first-root");
  const conversation = join(first, "brain", CONVERSATION);
  const options = { appDataDirs: ["", first, appData] };
  assert.equal(resolveScratchRoot(CONVERSATION, options), realpathSync(root));
  mkdirSync(join(conversation, "scratch"), { recursive: true });
  assert.equal(resolveScratchRoot(CONVERSATION, options), null);
  symlinkSync(root, join(conversation, "scratch", "codex"), DIRECTORY_LINK);
  assert.equal(resolveScratchRoot(CONVERSATION, options), null);
  assert.deepEqual(listThreads(CONVERSATION, options), []);
});

test("discovers named threads, ranks live threads first, then sorts by recency", (t) => {
  const { options, addThread, root } = fixture(t);
  addThread("older", { status: "completed", updatedAt: STARTED }, { "turn-1-output.md": "Reply" });
  addThread("newer", { status: "failed", updatedAt: FINISHED });
  addThread("active", {
    activeRun: { runId: "run-active", pid: 8, childPid: 9, startedAt: STARTED, outputFile: "turn-2-output.md" },
    turns: [{ runId: "run-prior", status: "completed", outputFile: "turn-1-output.md", startedAt: STARTED }],
  }, { "turn-1-output.md": "Prior", "turn-2-request.json": { prompt: "Resume" } });
  addThread("invalid name", { status: "running" });
  addThread("empty");
  symlinkSync(join(root, "older"), join(root, "alias"), DIRECTORY_LINK);
  writeFileSync(join(root, "regular-file"), "not a thread");

  const threads = listThreads(CONVERSATION, { ...options, pidIsAlive: (pid) => pid === 9 });
  assert.deepEqual(threads.map(({ name, status, turnCount }) => [name, status, turnCount]), [
    ["active", "running", 2],
    ["newer", "failed", 0],
    ["older", "completed", 1],
  ]);
  assert.equal(readThread(CONVERSATION, "alias", options), null);
  assert.equal(readThread(CONVERSATION, "does-not-exist", options), null);
});

test("merges modern activity by run and item, retaining metadata and reading the full Markdown reply", (t) => {
  const { root, options, addThread } = fixture(t);
  const usage = { inputTokens: 2540, cachedInputTokens: 2024, outputTokens: 407 };
  const reply = "# Reply\n\nFirst line.\n\nSecond paragraph.\n";
  const name = "modern";
  const outputFile = join(root, name, "turn-2-output.md");
  const events = journal("run-2", [
    { type: "run.started", action: "resume", mode: "read-only", model: "codex", effort: "medium",
      cwd: "/workspace", promptSource: "parent", prompt: "Actual prompt\n\nwith newlines" },
    { type: "session.bound", sessionId: "journal-session" },
    { type: "item", phase: "started", itemId: "command", kind: "command", command: "git status", status: "in_progress" },
    { type: "item", phase: "started", runId: "different-run", itemId: "command", kind: "command", command: "wrong run" },
    { type: "item", phase: "updated", itemId: "command", kind: "command", outputPreview: "Working" },
    { type: "item", phase: "completed", itemId: "command", kind: "command", status: "completed", exitCode: 0,
      outputPreview: "x".repeat(4200) },
    { type: "item", phase: "completed", itemId: "changes", kind: "file_change", status: "completed",
      changes: [{ path: "notes.md", kind: "update" }] },
    { type: "item", phase: "completed", itemId: "thought", kind: "reasoning", text: "Check the working tree." },
    { type: "item", phase: "completed", itemId: "tool", kind: "tool", name: "Tool name", status: "completed" },
    { type: "item", phase: "completed", itemId: "reply", kind: "agent_message", text: "Reply preview" },
    { type: "error", message: "A tool emitted a warning." },
    { type: "run.finished", status: "completed", ts: FINISHED, durationMs: 120000, exitCode: 0, usage,
      signal: null, turnCompleted: true, replyReady: true, outputFile },
  ]);
  addThread(name, {
    sessionId: "state-session", status: "completed", outputFile,
    turns: [
      { runId: "run-1", action: "exec", status: "completed", eventsFile: "turn-1-events.jsonl",
        outputFile: "turn-1-output.md", startedAt: STARTED },
      { runId: "run-2", action: "resume", status: "completed", eventsFile: "turn-2-events.jsonl",
        requestFile: "turn-2-request.json", outputFile, startedAt: STARTED, journalError: "Journal warning" },
    ],
  }, {
    "turn-1-events.jsonl": journal("run-1", [
      { type: "item", phase: "completed", itemId: "command", kind: "command", command: "pwd" },
    ]),
    "turn-1-output.md": "Prior reply",
    "turn-2-request.json": { prompt: "Fallback request prompt" },
    "turn-2-events.jsonl": events + '{"schema":1,"type":"item","phase":"started","itemId":',
    "turn-2-output.md": reply,
  });

  const thread = readThread(CONVERSATION, name, options);
  const [previous, turn] = thread.turns;
  assert.equal(thread.turnCount, 2);
  assert.equal(thread.sessionId, "state-session");
  assert.equal(previous.activity[0].command, "pwd");
  assert.equal(turn.key, "artifact:2");
  assert.equal(turn.runId, "run-2");
  assert.equal(turn.turnIndex, 1);
  assert.equal(turn.prompt, "Actual prompt\n\nwith newlines");
  assert.equal(turn.reply, reply);
  assert.equal(turn.sessionId, "journal-session");
  assert.equal(turn.liveHistoryUnavailable, false);
  assert.equal(turn.status, "completed");
  assert.equal(turn.mode, "read-only");
  assert.equal(turn.model, "codex");
  assert.equal(turn.effort, "medium");
  assert.equal(turn.cwd, "/workspace");
  assert.equal(turn.durationMs, 120000);
  assert.equal(turn.exitCode, 0);
  assert.equal(turn.finishedAt, FINISHED);
  assert.deepEqual(turn.usage, usage);
  assert.equal(turn.journalError, "Journal warning");
  assert.deepEqual(turn.errors, ["A tool emitted a warning."]);
  assert.deepEqual(turn.activity.map((item) => item.itemId), ["command", "changes", "thought", "tool", "reply"]);
  const [command, changes, reasoning, tool, message] = turn.activity;
  assert.equal(command.command, "git status");
  assert.equal(command.phase, "completed");
  assert.equal(command.exitCode, 0);
  assert.equal(command.outputPreview.length, 4096);
  assert.deepEqual(changes.changes, [{ path: "notes.md", kind: "update" }]);
  assert.equal(reasoning.text, "Check the working tree.");
  assert.equal(tool.name, "Tool name");
  assert.equal(message.text, "Reply preview");
  assert.deepEqual(turn.latestItem, message);
  assert.deepEqual(readThread(CONVERSATION, name, { ...options, turnIndex: 1 }).turns, [turn]);
  assert.deepEqual(readThread(CONVERSATION, name, { ...options, turnIndex: 100 }).turns, []);
});

test("tolerates malformed records and only consumes newline-terminated journal entries", () => {
  const first = '{"schema":1,"runId":"r","type":"session.bound","sessionId":"live"}';
  const second = '{"schema":1,"runId":"r","type":"error","message":"oops"}';
  assert.deepEqual(parseEvents(first + "\r\nnot-json\nnull\n[]\n" + second), [JSON.parse(first)]);
  assert.deepEqual(parseEvents(first + "\n" + second + "\n"), [JSON.parse(first), JSON.parse(second)]);
  assert.deepEqual(parseEvents('{"schema":1,"type":'), []);
  assert.deepEqual(parseEvents('{"schema":2,"type":"error"}\n'), []);
});

test("reports a stale active run as interrupted with an unknown outcome and leaves state untouched", (t) => {
  const { options, addThread } = fixture(t);
  const path = addThread("stale", {
    status: "running",
    activeRun: { runId: "stale-run", pid: 8, childPid: 9, startedAt: STARTED, eventsFile: "turn-2-events.jsonl" },
    turns: [
      { runId: "finished-run", status: "completed", outputFile: "turn-1-output.md" },
      { runId: "stale-run", status: "running", outputFile: "turn-2-output.md" },
    ],
  }, {
    "turn-1-output.md": "Previous",
    "turn-2-events.jsonl": journal("stale-run", [{ type: "run.started", prompt: "Still running?" }]),
  });
  const statePath = join(path, "state.json");
  const before = readFileSync(statePath, "utf8");
  const dead = { ...options, pidIsAlive: () => false };
  const [summary] = listThreads(CONVERSATION, dead);
  const thread = readThread(CONVERSATION, "stale", dead);
  assert.equal(summary.status, "interrupted");
  assert.equal(thread.status, "interrupted");
  assert.equal(thread.outcomeUnknown, true);
  assert.equal(thread.turnCount, 2);
  assert.equal(thread.turns[0].status, "completed");
  assert.equal(thread.turns[0].outcomeUnknown, false);
  assert.equal(thread.turns[1].status, "interrupted");
  assert.equal(thread.turns[1].outcomeUnknown, true);
  assert.equal(thread.turns[1].prompt, "Still running?");
  assert.equal(readFileSync(statePath, "utf8"), before);
  assert.equal(isPidAlive(process.pid), true);
  assert.equal(isPidAlive(0), false);
  assert.equal(isPidAlive(-1), false);
});

test("trusts a matching terminal journal over a stale active run and conflicting top-level metadata", (t) => {
  const { options, addThread } = fixture(t);
  addThread("finished", {
    status: "running", sessionId: "stale-session", updatedAt: STARTED, signal: "SIGTERM", exitCode: 1, replyReady: false,
    activeRun: { runId: "finished-run", pid: 8, childPid: 9, eventsFile: "turn-1-events.jsonl", outputFile: "turn-1-output.md" },
    turns: [{ runId: "finished-run", status: "running", turnCompleted: false, replyReady: false }],
  }, {
    "turn-1-events.jsonl": journal("finished-run", [
      { type: "run.started" },
      { type: "run.finished", status: "completed", ts: FINISHED, exitCode: 0, signal: null, sessionId: "original-session",
        turnCompleted: true, replyReady: true },
      { type: "run.finished", runId: "other-run", status: "failed", exitCode: 8 },
    ]),
    "turn-1-output.md": "Verified output",
  });
  for (const alive of [true, false]) {
    const withPidCheck = { ...options, pidIsAlive: () => alive };
    const [summary] = listThreads(CONVERSATION, withPidCheck);
    const thread = readThread(CONVERSATION, "finished", withPidCheck);
    assert.equal(summary.status, "completed");
    assert.equal(summary.outcomeUnknown, false);
    assert.equal(summary.updatedAt, FINISHED);
    assert.equal(thread.status, "completed");
    assert.equal(thread.turnCount, 1);
    const [turn] = thread.turns;
    assert.equal(turn.status, "completed");
    assert.equal(turn.outcomeUnknown, false);
    assert.equal(turn.sessionId, "original-session");
    assert.equal(turn.exitCode, 0);
    assert.equal(turn.signal, null);
    assert.equal(turn.turnCompleted, true);
    assert.equal(turn.replyReady, true);
  }
});

test("marks a superseded running turn interrupted and uses per-turn result metadata when journals failed", (t) => {
  const { options, addThread } = fixture(t);
  addThread("superseded", {
    status: "completed", sessionId: "current-session", exitCode: 0, replyReady: true, outputFile: "turn-2-output.md",
    turns: [
      { runId: "old", status: "running", sessionId: "original-session", turnCompleted: false, replyReady: false,
        exitCode: 143, signal: "SIGTERM", eventsFile: "turn-1-events.jsonl", outputFile: "turn-1-output.md", journalError: "write failed" },
      { runId: "new", status: "completed", outputFile: "turn-2-output.md" },
    ],
  }, {
    "turn-1-events.jsonl": journal("old", [
      { type: "run.started", prompt: "Original prompt" },
      { type: "run.finished", runId: "unrelated", status: "completed", replyReady: true },
    ]),
    "turn-1-output.md": "Partial output",
    "turn-2-output.md": "New reply",
  });
  const thread = readThread(CONVERSATION, "superseded", options);
  const [old, current] = thread.turns;
  assert.equal(thread.status, "completed");
  assert.equal(old.status, "interrupted");
  assert.equal(old.outcomeUnknown, true);
  assert.equal(old.sessionId, "original-session");
  assert.equal(old.exitCode, 143);
  assert.equal(old.signal, "SIGTERM");
  assert.equal(old.turnCompleted, false);
  assert.equal(old.replyReady, false);
  assert.equal(old.reply, "Partial output");
  assert.equal(old.journalError, "write failed");
  assert.equal(current.status, "completed");
  assert.equal(current.replyReady, true);
});

test("synthesizes historical turns in numeric order when state has no turns or event journal", (t) => {
  const { root, options, addThread } = fixture(t);
  addThread("architect", {
    sessionId: "legacy-session", status: "completed", updatedAt: FINISHED,
    outputFile: join(root, "architect", "turn-10-output.md"),
  }, {
    "turn-10-request.json": { action: "resume", prompt: "Tenth prompt", mode: "auto-review" },
    "turn-10-output.md": "Tenth reply",
    "turn-2-request.json": { action: "resume", prompt: "Second prompt", mode: "read-only" },
    "turn-2-output.md": "Second reply",
    "turn-1-request.json": { action: "exec", prompt: "First prompt\n\nwith newlines" },
    "turn-1-output.md": "First **Markdown** reply",
  });
  const { turns } = readThread(CONVERSATION, "architect", options);
  assert.deepEqual(turns.map((turn) => turn.prompt), ["First prompt\n\nwith newlines", "Second prompt", "Tenth prompt"]);
  assert.deepEqual(turns.map((turn) => turn.reply), ["First **Markdown** reply", "Second reply", "Tenth reply"]);
  assert.equal(turns.every((turn) => turn.liveHistoryUnavailable && turn.sessionId === "legacy-session"), true);
  assert.equal(turns[2].mode, "auto-review");
  assert.equal(turns[2].runId, null);
});

test("recovers an unindexed journal and its original session, status, activity, usage and output", (t) => {
  const { options, addThread } = fixture(t);
  const usage = { inputTokens: 112, cachedInputTokens: 81, outputTokens: 15 };
  addThread("reset", {
    status: "completed", sessionId: "new-session",
    turns: [{ runId: "new", status: "completed", outputFile: "turn-202-output.md" }],
  }, {
    "turn-1-events.jsonl": journal("pruned", [
      { type: "run.started", prompt: "Original prompt", outputFile: "replies/old.md" },
      { type: "session.bound", sessionId: "old-session" },
      { type: "item", phase: "completed", itemId: "old-step", kind: "reasoning", text: "Original reasoning" },
      { type: "run.finished", status: "failed", ts: FINISHED, exitCode: 2, replyReady: false, usage },
    ]),
    "replies/old.md": "Unverified old output",
    "turn-2-events.jsonl": journal("journal-only", [
      { type: "run.started", prompt: "No sibling files" },
      { type: "run.finished", status: "interrupted", sessionId: "journal-only-session", exitCode: 1 },
    ]),
    "turn-202-output.md": "New reply",
  });
  const [summary] = listThreads(CONVERSATION, options);
  const { turns } = readThread(CONVERSATION, "reset", options);
  assert.equal(summary.turnCount, 3);
  const [old, journalOnly, current] = turns;
  assert.equal(old.key, "artifact:1");
  assert.equal(old.runId, "pruned");
  assert.equal(old.sessionId, "old-session");
  assert.equal(old.prompt, "Original prompt");
  assert.equal(old.reply, "Unverified old output");
  assert.equal(old.status, "failed");
  assert.equal(old.replyReady, false);
  assert.equal(old.exitCode, 2);
  assert.equal(old.activity[0].text, "Original reasoning");
  assert.deepEqual(old.usage, usage);
  assert.equal(old.liveHistoryUnavailable, false);
  assert.equal(journalOnly.sessionId, "journal-only-session");
  assert.equal(journalOnly.liveHistoryUnavailable, false);
  assert.equal(journalOnly.status, "interrupted");
  assert.equal(journalOnly.outcomeUnknown, false);
  assert.equal(current.sessionId, "new-session");
});

test("uses journal artifact references to avoid duplicate legacy rows across stems", (t) => {
  const { options, addThread } = fixture(t);
  addThread("cross-stem", null, {
    "turn-1-request.json": { prompt: "Prompt from request" },
    "turn-2-output.md": "Reply from output",
    "turn-3-events.jsonl": journal("journal", [
      { type: "run.started", requestFile: "turn-1-request.json", outputFile: "turn-2-output.md" },
      { type: "run.finished", status: "completed", replyReady: true },
    ]),
  });
  const thread = readThread(CONVERSATION, "cross-stem", options);
  assert.equal(thread.turnCount, 1);
  assert.equal(thread.turns[0].key, "artifact:1");
  assert.equal(thread.turns[0].prompt, "Prompt from request");
  assert.equal(thread.turns[0].reply, "Reply from output");
});

test("recovers an in-thread legacy top-level outputFile with or without a request", (t) => {
  const { options, addThread, root } = fixture(t);
  const state = { status: "completed", sessionId: "legacy-id", outputFile: "codex-resume-old.md" };
  const dir = addThread("custom", { ...state, outputFile: join(root, "custom", state.outputFile) }, {
    "turn-1-request.json": { prompt: "Legacy request" },
    [state.outputFile]: "Legacy custom reply",
  });
  addThread("only-output", state, { [state.outputFile]: "Standalone reply" });
  addThread("numbered", state, { "turn-1-output.md": "Numbered reply", [state.outputFile]: "Extra output" });
  addThread("outside", { ...state, outputFile: join(root, "custom", state.outputFile) });
  const custom = readThread(CONVERSATION, "custom", options);
  assert.equal(custom.turnCount, 1);
  assert.equal(custom.turns[0].prompt, "Legacy request");
  assert.equal(custom.turns[0].reply, "Legacy custom reply");
  assert.equal(custom.turns[0].replyReady, true);
  assert.equal(custom.turns[0].liveHistoryUnavailable, true);
  for (const file of [state.outputFile, "turn-1-request.json"]) {
    utimesSync(join(dir, file), new Date(STARTED), new Date(STARTED));
  }
  writeJson(join(dir, "turn-2-request.json"), { prompt: "Pending follow-up" });
  utimesSync(join(dir, "turn-2-request.json"), new Date(FINISHED), new Date(FINISHED));
  const { turns } = readThread(CONVERSATION, "custom", options);
  assert.deepEqual(turns.map((turn) => [turn.status, turn.reply]), [
    ["completed", "Legacy custom reply"], ["pending", null],
  ]);
  assert.deepEqual(readThread(CONVERSATION, "only-output", options).turns.map((turn) => turn.reply), ["Standalone reply"]);
  assert.deepEqual(readThread(CONVERSATION, "numbered", options).turns.map((turn) => turn.reply), ["Numbered reply"]);
  assert.equal(readThread(CONVERSATION, "outside", options).turnCount, 0);
});

test("keeps unlisted legacy turns alongside modern and legacy active runs", (t) => {
  const { options, addThread } = fixture(t);
  addThread("mixed", {
    status: "completed",
    turns: [{ runId: "new-run", status: "completed", eventsFile: "turn-3-events.jsonl", outputFile: "turn-3-output.md" }],
  }, {
    "turn-3-events.jsonl": journal("new-run", [{ type: "run.started", prompt: "Modern prompt" }]),
    "turn-3-request.json": { prompt: "Modern request" },
    "turn-3-output.md": "Modern reply",
    "turn-2-request.json": { prompt: "Request without reply" },
    "turn-1-output.md": "Legacy reply",
  });
  const mixed = readThread(CONVERSATION, "mixed", options);
  assert.equal(mixed.turnCount, 3);
  assert.deepEqual(mixed.turns.map((turn) => [turn.prompt, turn.reply, turn.status, turn.liveHistoryUnavailable]), [
    [null, "Legacy reply", "completed", true],
    ["Request without reply", null, "pending", true],
    ["Modern prompt", "Modern reply", "completed", false],
  ]);

  addThread("legacy-active", { status: "running", activeRun: { pid: process.pid, outputFile: "turn-2-output.md" } }, {
    "turn-1-output.md": "Prior legacy reply",
    "turn-2-request.json": { prompt: "Active legacy prompt" },
  });
  const legacy = readThread(CONVERSATION, "legacy-active", options);
  assert.equal(legacy.turnCount, 2);
  assert.equal(legacy.status, "running");
  assert.equal(legacy.turns[1].prompt, "Active legacy prompt");
  assert.equal(legacy.turns[1].status, "running");
});

test("keeps the same artifact row key when a pending request becomes an active run", (t) => {
  const { options, addThread, root } = fixture(t);
  const name = "transition";
  addThread(name, null, { "turn-1-request.json": { prompt: "Prompt to preserve" } });
  const [pending] = readThread(CONVERSATION, name, options).turns;
  assert.equal(pending.status, "pending");
  assert.equal(pending.runId, null);
  addThread(name, { status: "running", activeRun: {
    runId: "assigned", pid: process.pid, requestFile: join(root, name, "turn-1-request.json"),
    eventsFile: "turn-1-events.jsonl", outputFile: "turn-1-output.md",
  } }, {
    "turn-1-events.jsonl": journal("assigned", [{ type: "run.started", prompt: "Prompt to preserve" }]),
  });
  const running = readThread(CONVERSATION, name, options);
  assert.equal(running.turnCount, 1);
  assert.equal(running.turns[0].key, pending.key);
  assert.equal(running.turns[0].prompt, pending.prompt);
  assert.equal(running.turns[0].runId, "assigned");
  assert.equal(running.turns[0].status, "running");
});

test("exposes journal, state and pending-request prompt provenance and the persisted last-run guard", (t) => {
  const { options, addThread, work } = fixture(t);
  addThread("provenance", {
    sessionId: SESSION, cwd: work, mode: "workspace-write", status: "completed",
    turns: [
      { runId: "parent-run", outputFile: "turn-1-output.md", promptSource: "parent" },
      { runId: "state-run", outputFile: "turn-2-output.md", promptSource: "panel_user" },
      { runId: "journal-run", outputFile: "turn-3-output.md", eventsFile: "turn-3-events.jsonl" },
    ],
  }, {
    "turn-1-output.md": "First reply",
    "turn-2-output.md": "Second reply",
    "turn-3-output.md": "Third reply",
    "turn-3-events.jsonl": journal("journal-run", [
      { type: "run.started", promptSource: "panel_user", prompt: "Journal prompt" },
      { type: "run.finished", status: "completed" },
    ]),
    "turn-4-request.json": { promptSource: "panel_user", prompt: "Queued user message" },
  });
  const thread = readThread(CONVERSATION, "provenance", options);
  assert.equal(thread.lastRunId, "journal-run");
  assert.equal(thread.mode, "workspace-write");
  assert.equal(thread.canResume, true);
  assert.deepEqual(thread.turns.map((turn) => turn.promptSource), ["parent", "panel_user", "panel_user", "panel_user"]);
  assert.equal(thread.turns.at(-1).runId, null);
  assert.equal(readThread(CONVERSATION, "provenance", { ...options, turnIndex: 0 }).lastRunId, "journal-run");

  addThread("legacy-link", { sessionId: SESSION, cwd: work }, { "turn-1-output.md": "Legacy reply" });
  assert.equal(readThread(CONVERSATION, "legacy-link", options).lastRunId, null);
});

test("follows trusted app data aliases and recovers the full prompt from an in-thread request file", (t) => {
  const { work, appData, root, addThread } = fixture(t);
  const alias = join(work, "app-data-alias");
  symlinkSync(appData, alias, DIRECTORY_LINK);
  const artifacts = join(alias, "brain", CONVERSATION, "scratch", "codex", "aliased");
  addThread("aliased", {
    status: "completed",
    turns: [{ runId: "run", eventsFile: join(artifacts, "turn-1-events.jsonl"),
      requestFile: join(realpathSync(root), "aliased", "turn-1-request.json"), outputFile: join(artifacts, "nested", "reply.md") }],
  }, {
    "turn-1-events.jsonl": journal("run", [{ type: "run.started", prompt: "Full", promptTruncated: true }]),
    "turn-1-request.json": { promptFile: "nested/prompt.txt" },
    "nested/prompt.txt": "Full prompt from file\nwith newlines.",
    "nested/reply.md": "Markdown",
  });
  const [turn] = readThread(CONVERSATION, "aliased", { appDataDirs: [alias] }).turns;
  assert.equal(turn.prompt, "Full prompt from file\nwith newlines.");
  assert.equal(turn.promptTruncated, false);
  assert.equal(turn.reply, "Markdown");
});

test("rejects out-of-thread paths, traversals, prefix collisions, and linked directories", (t) => {
  const { root, options, addThread } = fixture(t);
  const sibling = addThread("victim-other", { status: "completed" }, {
    "turn-7-request.json": { prompt: "private prompt" },
    "turn-7-output.md": "private reply",
    "turn-7-events.jsonl": journal("r2", [{ type: "run.started", prompt: "private journal" }]),
    "prompt.txt": "private prompt file",
  });
  const name = "victim";
  const victim = addThread(name, {
    status: "completed",
    turns: [
      { runId: "r1", startedAt: STARTED, requestFile: "../victim-other/turn-7-request.json",
        eventsFile: join(sibling, "turn-7-events.jsonl"), outputFile: join(sibling, "turn-7-output.md") },
      { runId: "r2", startedAt: FINISHED, requestFile: "request.json",
        eventsFile: "linked-dir/turn-7-events.jsonl", outputFile: join(root, name, "linked-dir", "turn-7-output.md") },
    ],
  }, { "request.json": { promptFile: "linked-dir/prompt.txt" } });
  symlinkSync(sibling, join(victim, "linked-dir"), DIRECTORY_LINK);
  const { turns } = readThread(CONVERSATION, name, options);
  assert.equal(turns.length, 2);
  for (const turn of turns) {
    assert.equal(turn.prompt, null);
    assert.equal(turn.reply, null);
    assert.deepEqual(turn.activity, []);
  }
  assert.doesNotMatch(JSON.stringify(turns), /private/);
});

test("rejects file symlinks in state, journals, requests and replies", (t) => {
  const { options, addThread } = fixture(t);
  const donor = addThread("donor", { status: "completed" }, {
    "request.json": { prompt: "private prompt" },
    "events.jsonl": journal("linked", [{ type: "run.started", prompt: "private journal" }]),
    "output.md": "private reply",
  });
  const stateDir = addThread("linked-state");
  if (!fileSymlink(t, join(donor, "state.json"), join(stateDir, "state.json"))) return;
  assert.equal(readThread(CONVERSATION, "linked-state", options), null);
  assert.equal(listThreads(CONVERSATION, options).some((thread) => thread.name === "linked-state"), false);

  const threadDir = addThread("linked", { turns: [
    { runId: "linked", requestFile: "request.json", eventsFile: "events.jsonl", outputFile: "output.md" },
  ] });
  for (const name of ["request.json", "events.jsonl", "output.md"]) {
    if (!fileSymlink(t, join(donor, name), join(threadDir, name))) return;
  }
  if (!fileSymlink(t, join(donor, "output.md"), join(threadDir, "turn-2-output.md"))) return;
  const thread = readThread(CONVERSATION, "linked", options);
  assert.equal(thread.turnCount, 1);
  assert.equal(thread.turns[0].prompt, null);
  assert.equal(thread.turns[0].reply, null);
  assert.equal(thread.turns[0].liveHistoryUnavailable, true);
});

test("rejects hard-linked state and artifacts, including legacy fallback and discovery", (t) => {
  const { options, addThread } = fixture(t);
  const donor = addThread("donor", { sessionId: "private session" }, {
    "request.json": { prompt: "private prompt" },
    "events.jsonl": journal("linked", [{ type: "run.started", prompt: "private journal" }]),
    "output.md": "private reply",
  });
  const linkedState = addThread("hard-linked-state");
  linkSync(join(donor, "state.json"), join(linkedState, "state.json"));
  assert.equal(readThread(CONVERSATION, "hard-linked-state", options), null);

  const dir = addThread("linked", { turns: [
    { runId: "linked", requestFile: "request.json", eventsFile: "events.jsonl", outputFile: "output.md" },
  ] });
  for (const name of ["request.json", "events.jsonl", "output.md"]) linkSync(join(donor, name), join(dir, name));
  linkSync(join(donor, "events.jsonl"), join(dir, "turn-2-events.jsonl"));
  linkSync(join(donor, "output.md"), join(dir, "turn-3-output.md"));
  const thread = readThread(CONVERSATION, "linked", options);
  assert.equal(thread.turnCount, 1);
  assert.equal(thread.turns[0].prompt, null);
  assert.equal(thread.turns[0].reply, null);
  assert.equal(thread.turns[0].liveHistoryUnavailable, true);

  const legacy = addThread("linked-fallback", { status: "completed", outputFile: "codex-old.md" });
  linkSync(join(donor, "output.md"), join(legacy, "codex-old.md"));
  assert.equal(readThread(CONVERSATION, "linked-fallback", options).turnCount, 0);
});

test("refreshes changed completed artifacts and revalidates the boundary of cached files", (t) => {
  const { options, addThread, work } = fixture(t);
  const name = "cached";
  const eventsFile = "turn-1-events.jsonl";
  const outputFile = "turn-1-output.md";
  const history = (tokenCount) => journal("cached-run", [{ type: "run.finished", status: "completed",
    replyReady: true, usage: { inputTokens: tokenCount } }]);
  const dir = addThread(name, null, { [eventsFile]: history(5), [outputFile]: "Reply A" });
  const read = () => readThread(CONVERSATION, name, options).turns[0];
  assert.equal(read().reply, "Reply A");
  assert.equal(read().usage.inputTokens, 5);

  const eventsPath = join(dir, eventsFile);
  const outputPath = join(dir, outputFile);
  writeFileSync(eventsPath, history(6));
  writeFileSync(outputPath, "Reply B");
  const mtime = new Date(STARTED);
  utimesSync(eventsPath, mtime, mtime);
  utimesSync(outputPath, mtime, mtime);
  assert.equal(read().reply, "Reply B");
  assert.equal(read().usage.inputTokens, 6);

  linkSync(outputPath, join(work, "external-link.md"));
  assert.equal(read().reply, null);
});

const appSource = readFileSync(new URL("../sidecars/codex_pane/app.js", import.meta.url), "utf8");
function markdown(text) {
  return runInNewContext(appSource + "\nrenderMarkdown(markdown)", { markdown: text, URL });
}

test("posts JSON through the SDK bridge or the standalone fetch fallback", async () => {
  const path = "/api/thread";
  const data = { conversationId: CONVERSATION, thread: "architect" };
  for (const sidecar of [true, false]) {
    const calls = [];
    const fetch = async function (url, options) {
      calls.push({ receiver: this, url, options });
      return { ok: true, json: async () => ({ thread: "result" }) };
    };
    const window = sidecar ? { sidecar: { fetch } } : { fetch };
    const response = await runInNewContext(appSource + "\npostJson(path, data)", { window, path, data });
    assert.deepEqual(response, { thread: "result" });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].receiver, sidecar ? window.sidecar : window);
    assert.equal(calls[0].url, path);
    assert.equal(calls[0].options.method, "POST");
    assert.equal(calls[0].options.headers["Content-Type"], "application/json");
    assert.deepEqual(JSON.parse(calls[0].options.body), data);
  }
});

test("posts direct messages with an explicit mode and last-run guard and surfaces conflict details", async () => {
  const message = "Keep the linebreaks.\n\nThank you.";
  const calls = [];
  let conflict;
  const window = { sidecar: {
    async fetch(path, options) {
      calls.push({ path, method: options.method, body: JSON.parse(options.body) });
      return conflict
        ? { ok: false, status: 409, json: async () => ({ ok: false, ...conflict }) }
        : { ok: true, status: 200, json: async () => ({ ok: true, stem: "turn-1-u-1234abcd" }) };
    },
  } };
  const sendMessage = runInNewContext(appSource + "\nsendMessage", { window });
  assert.equal((await sendMessage(CONVERSATION, "architect", message, "read-only", null)).ok, true);
  assert.deepEqual(calls, [{
    path: "/api/send", method: "POST",
    body: { conversationId: CONVERSATION, thread: "architect", prompt: message, mode: "read-only", expectedLastRunId: null },
  }]);
  for (const [code, error] of [
    ["busy", "Codex is currently running on this thread."],
    ["stale", "Newer turn detected. Thread refreshed; review before sending."],
  ]) {
    conflict = { code, error };
    await assert.rejects(sendMessage(CONVERSATION, "architect", message, "workspace-write", "previous"),
      { status: 409, code, message: error });
  }
});

test("safe composer defaults preserve safe modes and never inherit full access", () => {
  const safeComposerMode = runInNewContext(appSource + "\nsafeComposerMode", {});
  for (const mode of ["read-only", "auto-review", "workspace-write"]) assert.equal(safeComposerMode(mode), mode);
  for (const mode of ["danger-full-access", "unknown", null, undefined]) assert.equal(safeComposerMode(mode), "auto-review");
});

test("labels unverified output and refreshes the label when the same reply becomes verified", () => {
  const updateReply = runInNewContext(appSource + "\nupdateReply", { URL });
  let markup;
  let writes = 0;
  let label;
  const section = {
    setAttribute(name, value) { if (name === "aria-label") label = value; },
    set innerHTML(html) { markup = html; writes++; },
  };
  const reply = "**Output**";
  updateReply(section, { reply, replyReady: false });
  assert.equal(section.hidden, false);
  assert.equal(label, "Partial / unverified output");
  assert.match(markup, /Partial \/ unverified output/);
  assert.match(markup, /<strong>Output<\/strong>/);
  updateReply(section, { reply, replyReady: false });
  assert.equal(writes, 1);

  updateReply(section, { reply, replyReady: true });
  assert.equal(label, "Codex reply");
  assert.doesNotMatch(markup, /unverified/);
  assert.equal(writes, 2);
  updateReply(section, { reply: null, replyReady: false });
  assert.equal(section.hidden, true);
  assert.equal(markup, "");
});

test("renders headings, formatting, lists, blockquotes, tables, code, and safe external links", () => {
  const html = markdown([
    "# Heading", "", "**Bold** and *italic* and \x60x < y\x60", "", "> Quoted", "",
    "- First", "  - Nested", "- Second", "", "3. Ordered", "",
    "| Key | Value |", "| :--- | ---: |", "| Number | 3 |", "",
    "\x60\x60\x60js", "const html = '<tag>'; ", "\x60\x60\x60", "",
    "[Link](https://example.com/a(b)?x=1&y=2) and [Mail](mailto:hi@example.com)",
  ].join("\n"));
  assert.match(html, /<h1>Heading<\/h1>/);
  assert.match(html, /<strong>Bold<\/strong> and <em>italic<\/em> and <code>x &lt; y<\/code>/);
  assert.match(html, /<blockquote><p>Quoted<\/p><\/blockquote>/);
  assert.match(html, /<ul><li><p>First<\/p><ul><li><p>Nested<\/p><\/li><\/ul><\/li>/);
  assert.match(html, /<ol start="3">/);
  assert.match(html, /<table>.*<td class="align-right">3<\/td>.*<\/table>/);
  assert.match(html, /<pre tabindex="0"><code>const html = &#39;&lt;tag&gt;&#39;; <\/code><\/pre>/);
  assert.match(html, /href="https:\/\/example\.com\/a\(b\)\?x=1&amp;y=2"/);
  assert.match(html, /href="mailto:hi@example\.com"/);
});

test("escapes raw Markdown HTML and rejects script, protocol-relative, and data links", () => {
  const html = markdown([
    "<script>alert('x')</script>", "<img src=x onerror=alert(1)>", "",
    "[bad](javascript:alert(1))", "[bad](data:text/html,<svg/onload=1>)",
    "[bad](//example.com)", '[bad](<https://example.com/"onclick="x>)',
    "\x60<img onerror=x>\x60",
    "\x60\x60\x60", "<iframe src=x>", "\x60\x60\x60",
  ].join("\n"));
  assert.doesNotMatch(html, /<(script|img|svg|iframe)\b|href="(?:javascript:|data:|\/\/)|\sonclick="/i);
  assert.match(html, /&lt;script&gt;alert\(&#39;x&#39;\)&lt;\/script&gt;/);
  assert.match(html, /<code>&lt;img onerror=x&gt;<\/code>/);
  assert.match(html, /<code>&lt;iframe src=x&gt;<\/code>/);
});

test("unwraps shell wrappers into concise command summaries and interleaves narrations with step groups", () => {
  const { unwrapShellCommand, formatCommandSummary, buildTimelineSegments } = runInNewContext(
    appSource + "\n({ unwrapShellCommand, formatCommandSummary, buildTimelineSegments })",
    { URL },
  );
  assert.equal(unwrapShellCommand(`/bin/zsh -lc "jsh-run --container foo bar <<'EOF'\nls -la\nEOF"`), "jsh-run --container foo bar <<'EOF'\nls -la\nEOF");
  assert.equal(unwrapShellCommand("bash -c 'git status --short'"), "git status --short");
  assert.equal(formatCommandSummary("/bin/zsh -lc 'echo hello   world\nsecond line'", 40), "echo hello world");

  const segments = buildTimelineSegments([
    { itemId: "m1", kind: "agent_message", text: "Starting collection on H20." },
    { itemId: "c1", kind: "command", command: "/bin/zsh -lc 'ls'", phase: "completed", exitCode: 0 },
    { itemId: "f1", kind: "file_change", changes: [{ path: "a.py", kind: "update" }] },
    { itemId: "m2", kind: "agent_message", text: "Final verified summary." },
  ], ["boom"], "Final verified summary.");
  assert.equal(segments.length, 2);
  assert.equal(segments[0].type, "message");
  assert.equal(segments[0].item.text, "Starting collection on H20.");
  assert.equal(segments[1].type, "steps");
  assert.equal(segments[1].items.length, 2);
  assert.deepEqual([...segments[1].errors], ["boom"]);
});

test("reads visible models from models_cache.json and forwards validated model and effort in sendToThread", async (t) => {
  const { work, payload, send } = sendFixture(t);
  const cachePath = join(work, "models_cache.json");
  writeJson(cachePath, {
    models: [
      { slug: "gpt-6.2-sol", display_name: "GPT-6.2-Sol", visibility: "list", supported_reasoning_levels: [{ effort: "high" }, { effort: "ultra" }] },
      { slug: "gpt-reserve", display_name: "Hidden", visibility: "hide", supported_reasoning_levels: [{ effort: "high" }] },
      { slug: "bad model/slug", display_name: "Bad", visibility: "list" },
    ],
  });
  const models = readAvailableModels({ modelsCachePath: cachePath });
  assert.deepEqual(models, [{ slug: "gpt-6.2-sol", label: "GPT-6.2-Sol", efforts: ["high", "ultra"] }]);
  assert.equal(readAvailableModels({ modelsCachePath: join(work, "missing.json") })[0].slug, "gpt-6.2-sol");

  assert.equal((await send({ ...payload, model: "bad/model" })).code, "invalid_input");
  assert.equal((await send({ ...payload, effort: "turbo" })).code, "invalid_input");
  const ok = await send({ ...payload, model: "gpt-6.2-astra", effort: "max" });
  assert.equal(ok.status, 200);
  const req = JSON.parse(readFileSync(ok.requestFile, "utf8"));
  assert.equal(req.model, "gpt-6.2-astra");
  assert.equal(req.effort, "max");
});

test("reads session telemetry safely from rollout tail, refreshes on growth, and detects git branches", (t) => {
  const { work, options, addThread } = fixture(t);
  const codexHome = join(work, "codex-home");
  const dayDir = join(codexHome, "sessions", "2026", "12", "02");
  mkdirSync(dayDir, { recursive: true });
  const sid = "01a23576-38e5-7dc3-a2ba-47aeb677b451";
  const rollout = join(dayDir, `rollout-2026-12-02T14-34-31-${sid}.jsonl`);
  writeFileSync(rollout, [
    JSON.stringify({ type: "session_meta", payload: { creator_user_id: "secret-user", id: sid } }),
    JSON.stringify({
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          last_token_usage: { input_tokens: 10000, cached_input_tokens: 8000, output_tokens: 200, total_tokens: 10200 },
          total_token_usage: { input_tokens: 10000, cached_input_tokens: 8000, output_tokens: 200, total_tokens: 10200 },
          model_context_window: 475000,
        },
        rate_limits: {
          primary: { used_percent: 2.0, window_minutes: 10080, resets_at: 1796791618 },
          credits: { balance: "99999" },
        },
      },
    }),
    '{"type":"event_msg","payload":{"type":"torn',
  ].join("\n"));

  const first = readSessionTelemetry(sid, { codexHome });
  assert.equal(first.usedTokens, 10200);
  assert.equal(first.contextWindow, 475000);
  assert.equal(first.rateLimits.primary.usedPercent, 2);
  assert.equal("credits" in first.rateLimits, false);
  assert.equal(readSessionTelemetry("not-a-uuid", { codexHome }), null);

  // Appending a newer token_count updates cached telemetry cleanly.
  writeFileSync(rollout, readFileSync(rollout, "utf8") + "\n" + JSON.stringify({
    type: "event_msg",
    payload: {
      type: "token_count",
      info: {
        last_token_usage: { input_tokens: 208124, cached_input_tokens: 204416, output_tokens: 592, reasoning_output_tokens: 453, total_tokens: 208716 },
        total_token_usage: { input_tokens: 6347632, cached_input_tokens: 6010240, output_tokens: 91586, reasoning_output_tokens: 34482, total_tokens: 6439218 },
        model_context_window: 475000,
      },
    },
  }) + "\n");
  const updated = readSessionTelemetry(sid, { codexHome });
  assert.equal(updated.usedTokens, 208716);
  assert.equal(updated.totalUsage.cachedInputTokens, 6010240);

  // Hard-linked rollout files are rejected (use a separate target so `rollout` keeps nlink === 1).
  const hardTarget = join(work, "external-rollout.jsonl");
  writeFileSync(hardTarget, readFileSync(rollout, "utf8"));
  const hardSid = "01a23576-38e5-7dc3-a2ba-47aeb677b452";
  const hardRollout = join(dayDir, `rollout-2026-12-02T14-34-32-${hardSid}.jsonl`);
  linkSync(hardTarget, hardRollout);
  assert.equal(readSessionTelemetry(hardSid, { codexHome }), null);

  // Git branch detection: normal repo, nested dir, detached HEAD, and worktree file.
  const repo = join(work, "repo");
  const nested = join(repo, "packages", "app");
  mkdirSync(join(repo, ".git"), { recursive: true });
  mkdirSync(nested, { recursive: true });
  writeFileSync(join(repo, ".git", "HEAD"), "ref: refs/heads/feat/context-meter\n");
  assert.equal(readGitBranch(nested), "feat/context-meter");

  const wtGit = join(work, "wt-git");
  const wtDir = join(work, "wt");
  mkdirSync(wtGit, { recursive: true });
  mkdirSync(wtDir, { recursive: true });
  writeFileSync(join(wtGit, "HEAD"), "0123456789abcdef0123456789abcdef01234567\n");
  writeFileSync(join(wtDir, ".git"), `gitdir: ${wtGit}\n`);
  assert.equal(readGitBranch(wtDir), "0123456");

  // readThread exposes model, effort, cwd, gitBranch, and live context together.
  addThread("ctx", { sessionId: sid, cwd: nested, model: "gpt-6.2-sol", effort: "high", mode: "auto-review", turns: [] });
  const thread = readThread(CONVERSATION, "ctx", { ...options, codexHome });
  assert.equal(thread.model, "gpt-6.2-sol");
  assert.equal(thread.effort, "high");
  assert.equal(thread.gitBranch, "feat/context-meter");
  assert.equal(thread.cwdName, "app");
  assert.equal(thread.context.usedTokens, 208716);
  assert.equal(thread.context.contextWindow, 475000);
});

test("formats compact token counts, quota windows, and context occupancy thresholds", () => {
  const { formatCompactTokens, formatWindowLabel, summarizeContext } = runInNewContext(
    appSource + "\n({ formatCompactTokens, formatWindowLabel, summarizeContext })",
    { URL },
  );
  assert.equal(formatCompactTokens(512), "512");
  assert.equal(formatCompactTokens(51404), "51.4k");
  assert.equal(formatCompactTokens(208716), "209k");
  assert.equal(formatCompactTokens(6347632), "6.35M");
  assert.equal(formatWindowLabel(300), "5h");
  assert.equal(formatWindowLabel(10080), "7d");

  const mid = summarizeContext({
    usedTokens: 208716,
    contextWindow: 475000,
    totalUsage: { inputTokens: 6347632, cachedInputTokens: 6010240 },
  });
  assert.equal(mid.displayPercent, 44);
  assert.equal(mid.level, "normal");
  assert.equal(mid.cachedPercent, 95);
  assert.equal(mid.usedText, "209k");
  assert.equal(mid.windowText, "475k");

  assert.equal(summarizeContext({ usedTokens: 380000, contextWindow: 475000 }).level, "warn");
  assert.equal(summarizeContext({ usedTokens: 450000, contextWindow: 475000 }).level, "critical");
  assert.equal(summarizeContext(null), null);
});

test("renders LaTeX inline and display math via vendored KaTeX, preserves pipes in tables, and blocks unsafe commands", () => {
  const katexSource = readFileSync(new URL("../sidecars/codex_pane/vendor/katex/katex.min.js", import.meta.url), "utf8");
  const sandbox = { URL };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  runInNewContext(katexSource, sandbox);
  assert.equal(typeof sandbox.katex?.renderToString, "function");
  const { renderMarkdown } = runInNewContext(appSource + "\n({ renderMarkdown })", {
    URL,
    katex: sandbox.katex,
  });

  const sample = [
    "| 指标 | 定义与读法 |",
    "| --- | --- |",
    "| Cosine ↑ | \\(\\langle y,r\\rangle / (\\|y\\|_2 \\|r\\|_2)\\)。适合看方向。\\(y=1.2r\\) 时仍为 1。 |",
    "| Max Abs ↓ | \\(\\max_i |y_i - r_i|\\) |",
    "",
    "把一次完整更新写成 \\(s_{k+1}=T_k(s_k)\\)，一阶误差模型为",
    "\\[ e_{k+1} \\approx D T_k^H(s_k^H) e_k + \\tau_k \\]",
    "",
    "$$",
    "\\alpha + \\beta = \\gamma",
    "$$",
    "",
    "**重点 $x_1 + x_2$**，价格 $50 and $60 或 $5-$10 与 \\$100，代码 `\\(x\\)` 和 `$HOME` 不转义。",
    "Unsafe: $\\href{javascript:alert(1)}{click}$",
  ].join("\n");

  const html = renderMarkdown(sample);
  assert.match(html, /class="katex"/);
  assert.match(html, /class="math-block"/);
  assert.match(html, /class="katex-display"/);
  // Table row with |y_i - r_i| is NOT truncated at '|'
  assert.match(html, /<td class="align-left">Max Abs ↓<\/td><td class="align-left"><span class="katex">/);
  assert.match(html, /y_i - r_i/);
  // Underscores inside \(s_{k+1}=T_k(s_k)\) are NOT mangled into <em>
  assert.doesNotMatch(html, /<em>.*T_k/);
  // Currency and code spans stay literal
  assert.match(html, /价格 \$50 and \$60 或 \$5-\$10 与 \$100/);
  assert.match(html, /<code>\\\(x\\\)<\/code>/);
  assert.match(html, /<code>\$HOME<\/code>/);
  // Bold around inline math works cleanly
  assert.match(html, /<strong>重点 <span class="katex">/);
  // trust: false blocks executable links from \href (only inert error/annotation text remains)
  assert.doesNotMatch(html, /<a\b|href=/i);
});

test("assigns proportional column width hints so prose tables are not crushed by long code paths", () => {
  const { renderMarkdown } = runInNewContext(appSource + "\n({ renderMarkdown })", { URL });
  const proseTable = renderMarkdown([
    "| 带去的例子 | 请法务和业务确认的问题 | 答案怎样改变工程方案 |",
    "| --- | --- | --- |",
    "| 源码包含 `sgl-kernel/klx_overlay/third_party/cutlass/python/CuTeDSL/EULA.txt:17` | 客户条款是否要求公开发布这些文件并且同步提供完整验证流程？ | 如果必须剥离则从公开仓库移除并改成独立安装包。 |",
  ].join("\n"));
  assert.match(proseTable, /<th class="align-left" data-col="wide">带去的例子<\/th>/);
  assert.match(proseTable, /<th class="align-left" data-col="wide">请法务和业务确认的问题<\/th>/);
  assert.match(proseTable, /<th class="align-left" data-col="wide">答案怎样改变工程方案<\/th>/);

  const metricTable = renderMarkdown([
    "| 指标 | 定义与读法 |",
    "| --- | --- |",
    "| Relative L2 ↓ | 同时报告参考范数、绝对 RMSE，以及近零参考下预先约定的绝对容差。 |",
  ].join("\n"));
  assert.match(metricTable, /<th class="align-left">指标<\/th>/);
  assert.match(metricTable, /<th class="align-left" data-col="wide">定义与读法<\/th>/);
});

test("registers vendored KaTeX CSS, JS, and woff2 font asset routes", () => {
  const pages = new Map();
  class MockResponse {
    constructor(body, opts) { Object.assign(this, opts, { body }); }
  }
  const paneDir = fileURLToPath(new URL("../sidecars/codex_pane", import.meta.url));
  registerAssetRoutes({ page(route, handler) { pages.set(route, handler); } }, MockResponse, paneDir);
  assert.ok(pages.has("/vendor/katex/katex.min.css"));
  assert.ok(pages.has("/vendor/katex/katex.min.js"));
  const fontRoutes = [...pages.keys()].filter((route) => route.startsWith("/vendor/katex/fonts/") && route.endsWith(".woff2"));
  assert.equal(fontRoutes.length, 20);
  const sampleFont = pages.get(fontRoutes[0])();
  assert.equal(sampleFont.contentType, "font/woff2");
  assert.ok(Buffer.isBuffer(sampleFont.body) && sampleFont.body.length > 0);
});

test("declares the read-only auxiliary pane manifest and required frontend CSP", () => {
  const manifest = JSON.parse(readFileSync(new URL("../sidecars/codex_pane/sidecar.json", import.meta.url), "utf8"));
  assert.equal(manifest.command, "node");
  assert.deepEqual(manifest.args, ["main.mjs"]);
  assert.equal(manifest.restart_policy, "on-failure");
  assert.equal(manifest.has_web_ui, true);
  assert.equal(manifest.agent_permissions.allows_user_interactions, false);
  assert.deepEqual(manifest.ui_config.views, [
    { path: "/", entrypoint: "SIDECAR_UI_ENTRYPOINT_AUX_PANE", title: "Codex" },
  ]);
  const html = readFileSync(new URL("../sidecars/codex_pane/index.html", import.meta.url), "utf8");
  assert.ok(html.includes("default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self'; img-src 'self' data:; frame-src 'none'; child-src 'none'"));
  assert.ok(html.indexOf('src="/preload.js"') < html.indexOf('src="/app.js"'));
});
