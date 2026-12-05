// test/engine.test.ts
import { test, expect } from "bun:test";
import { mkdtemp, mkdir } from "node:fs/promises";
import { readdirSync, readFileSync } from "node:fs";
import { openDb } from "../src/store/db";
import { listEvents } from "../src/store/events";
import { SqliteSessionStore } from "../src/store/session-store";
import { Approvals, } from "../src/engine/approvals";
import { InputQueue } from "../src/engine/input";
import { promptEvent, runTurn, tokenFaultOf, type TokenFault } from "../src/engine/session";
import { PeerInbox } from "../src/engine/peer-inbox";
import { findSocket } from "../src/engine/peer-socket";
import type { Attachment, Prompt } from "../src/blobs/attachment";
import { loadConfig, ensureDataDirs, paths } from "../src/config";
import { DEFAULT_CONTEXT } from "../src/projects/context";
import { BlobStore } from "../src/blobs/store";
import { writeFile } from "node:fs/promises";
const replay = `${import.meta.dir}/fake-claude/replay.ts`;
const att: Attachment = { hash: "a".repeat(64), name: "a.png", type: "image/png", size: 3 };
async function setup() {
  const home = await mkdtemp("/tmp/meddle-eng-");
  const cfg = loadConfig({ HOME: home, MEDDLE_DATA_DIR: `${home}/d`, MEDDLE_TASK_ROOT: `${home}/t` });
  await ensureDataDirs(cfg); await mkdir(`${home}/t/abc/a/.jj`, { recursive: true }); await mkdir(`${home}/t/abc/.meddle/claude`, { recursive: true });
  const db = openDb(":memory:");
  const manifest = { id: "abc", title: "t", sessionId: crypto.randomUUID(), primaryProjectId: "p1", createdAt: "", projects: [{ id: "p1", name: "a", replica: `${home}/t/abc/a`, workspace: "a", parent: "root()", base: ["0000000000000000000000000000000000000000"], context: null }] };
  const fixture = (name: string) => ({ MEDDLE_FIXTURE: `${import.meta.dir}/fixtures/${name}.jsonl` });
  return { cfg, db, manifest, fixture, input: { cfg, manifest, projectSettings: [], contexts: [DEFAULT_CONTEXT], token: "tok", sessionStore: new SqliteSessionStore(db), resume: false, claudePath: replay, claudeRuntime: "bun" as const } };
}
test("hello: every message is recorded, the result returns, the child exits", async () => {
  const { db, input, fixture } = await setup();
  const { done } = runTurn({ input: { ...input, extraEnv: fixture("hello") }, prompt: { text: "Reply with the single word ok.", attachments: [] }, db, approvals: new Approvals() });
  const result = await done;
  expect(result.type).toBe("result");
  const types = listEvents(db, "abc").map(e => (e.message as any).type);
  expect(types[0]).toBe("meddle"); expect(types).toContain("system"); expect(types.at(-1)).toBe("result");
  // the prompt is recorded right after turn_started: Claude Code does not echo it
  expect(listEvents(db, "abc")[1]!.message).toEqual({ type: "user", message: { role: "user", content: "Reply with the single word ok." }, parent_tool_use_id: null, uuid: expect.any(String) });
});
test("a train turn's prompt is logged as meddle's train_turn, not as a prompt of the user's", async () => {
  const { db, input, fixture } = await setup();
  const { done } = runTurn({ input: { ...input, extraEnv: fixture("hello") }, prompt: { text: "Describe it.", attachments: [] }, db, approvals: new Approvals(), train: { kind: "describe", after: 7 } });
  expect((await done).type).toBe("result");
  const recorded = listEvents(db, "abc").map(e => e.message as any);
  expect(recorded[0]).toMatchObject({ type: "meddle", subtype: "turn_started" });
  expect(recorded[1]).toEqual({ type: "meddle", subtype: "train_turn", kind: "describe", text: "Describe it.", after: 7 });
  expect(recorded.filter(m => m.type === "user" && m.message?.content === "Describe it.")).toEqual([]);
});
test("approval: the dashboard's answer unblocks the tool", async () => {
  const { db, input, fixture } = await setup();
  const approvals = new Approvals();
  approvals.onChange(() => { for (const p of approvals.pending("abc")) approvals.answer(p.requestId, { behavior: "allow", updatedInput: p.input }); });
  const { done } = runTurn({ input: { ...input, extraEnv: fixture("approval") }, prompt: { text: "Run: echo hi", attachments: [] }, db, approvals });
  expect((await done).type).toBe("result");
  expect(listEvents(db, "abc").some(e => (e.message as any).type === "user")).toBe(true);
  const recorded = listEvents(db, "abc").map(e => e.message as any);
  expect(recorded[0]).toMatchObject({ type: "meddle", subtype: "turn_started" });
  expect(recorded.filter(m => m.type === "result")).toHaveLength(1);
});
test("abort closes the query", async () => {
  const { db, input, fixture } = await setup();
  const ac = new AbortController();
  const { done } = runTurn({ input: { ...input, extraEnv: { ...fixture("hello"), MEDDLE_FIXTURE_STALL: "1" } }, prompt: { text: "x", attachments: [] }, db, approvals: new Approvals(), signal: ac.signal });
  setTimeout(() => ac.abort(), 300);
  await expect(done).rejects.toMatchObject({ name: "AbortError" });
});
/** Pids of live processes whose environment carries `mark`. */
function processesWith(mark: string): number[] {
  return readdirSync("/proc").filter(d => /^\d+$/.test(d)).filter(d => {
    try { return readFileSync(`/proc/${d}/environ`, "latin1").includes(mark); } catch { return false; }
  }).map(Number);
}
test("a turn that fails to record closes the child and logs turn_failed", async () => {
  const { db, input, fixture } = await setup();
  const mark = `MEDDLE_TEST_MARK=${crypto.randomUUID()}`;
  let childSeen = false;
  const boom = new Error("broadcast failed");
  const { done } = runTurn({
    input: { ...input, extraEnv: { ...fixture("hello"), MEDDLE_FIXTURE_STALL: "1", MEDDLE_TEST_MARK: mark.split("=")[1]! } },
    prompt: { text: "x", attachments: [] }, db, approvals: new Approvals(),
    onMessage: (m) => { if (m.type !== "meddle" && m.type !== "user") { childSeen = processesWith(mark).length > 0; throw boom; } },
  });
  await expect(done).rejects.toBe(boom);
  expect(childSeen).toBe(true);
  const failed = listEvents(db, "abc").map(e => e.message as any).filter(m => m.subtype === "turn_failed");
  expect(failed).toMatchObject([{ type: "meddle", error: "Error: broadcast failed" }]);
  expect(typeof failed[0].at).toBe("string");
  for (let i = 0; i < 100 && processesWith(mark).length > 0; i++) await Bun.sleep(20);
  expect(processesWith(mark)).toEqual([]);
});
test("an abort after the result resolves with the result", async () => {
  const { db, input, fixture } = await setup();
  const ac = new AbortController();
  const { done } = runTurn({ input: { ...input, extraEnv: fixture("hello") }, prompt: { text: "x", attachments: [] }, db, approvals: new Approvals(), signal: ac.signal, onMessage: (m) => { if (m.type === "result") ac.abort(); } });
  expect((await done).type).toBe("result");
  expect(listEvents(db, "abc").map(e => (e.message as any).subtype)).not.toContain("turn_aborted");
});
test("a synchronous failure to start still closes the turn in the log", async () => {
  const { db, input } = await setup();
  expect(() => runTurn({ input: { ...input, cfg: undefined as any }, prompt: { text: "x", attachments: [] }, db, approvals: new Approvals() })).toThrow();
  expect(listEvents(db, "abc").map(e => (e.message as any).subtype ?? (e.message as any).type)).toEqual(["turn_started", "user", "turn_failed"]);
});
test("onMessage streams every recorded event, meddle's own included, in seq order", async () => {
  const { db, input, fixture } = await setup();
  const streamed: [number, unknown][] = [];
  const { done } = runTurn({ input: { ...input, extraEnv: fixture("hello") }, prompt: { text: "x", attachments: [] }, db, approvals: new Approvals(), onMessage: (m, seq) => streamed.push([seq, m]) });
  expect(streamed).toHaveLength(2); // turn_started and the prompt, both before the child says anything
  await done;
  expect(streamed).toEqual(listEvents(db, "abc").map(e => [e.seq, e.message]));
});
/** The SDK message of line `n` (1-based) of a fixture. */
function fixtureFrame(name: string, n: number): any {
  const line = readFileSync(`${import.meta.dir}/fixtures/${name}.jsonl`, "utf8").split("\n").filter(Boolean)[n - 1]!;
  return JSON.parse(JSON.parse(line).line);
}
test("tokenFaultOf reads a rejected rate limit and the login-class assistant errors, nothing else", () => {
  // the recorded rejection: resetsAt in unix seconds
  expect(tokenFaultOf(fixtureFrame("rate-limited", 6))).toEqual({ kind: "exhausted", until: new Date(4102444800 * 1000).toISOString(), type: "five_hour" });
  // a resetsAt in milliseconds is taken as such; none gives a null until; no type gives a null type
  const at = Date.parse("2030-01-02T03:04:05.000Z");
  expect(tokenFaultOf({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: at } } as any)).toEqual({ kind: "exhausted", until: "2030-01-02T03:04:05.000Z", type: null });
  expect(tokenFaultOf({ type: "rate_limit_event", rate_limit_info: { status: "rejected" } } as any)).toEqual({ kind: "exhausted", until: null, type: null });
  // hello.jsonl line 6: status allowed, overageStatus rejected: the discriminator is status
  const allowed = fixtureFrame("hello", 6);
  expect(allowed.rate_limit_info).toMatchObject({ status: "allowed", overageStatus: "rejected" });
  expect(tokenFaultOf(allowed)).toBeNull();
  expect(tokenFaultOf({ type: "rate_limit_event", rate_limit_info: { status: "allowed_warning", resetsAt: 1 } } as any)).toBeNull();
  const assistant = fixtureFrame("hello", 7);
  expect(tokenFaultOf(assistant)).toBeNull();
  expect(tokenFaultOf({ ...assistant, error: "rate_limit" })).toEqual({ kind: "exhausted", until: null, type: null });
  for (const reason of ["billing_error", "account_on_hold", "authentication_failed", "oauth_org_not_allowed", "verification_required"]) {
    expect(tokenFaultOf({ ...assistant, error: reason })).toEqual({ kind: "disabled", reason });
  }
  for (const other of ["max_output_tokens", "overloaded", "server_error", "unknown"]) expect(tokenFaultOf({ ...assistant, error: other })).toBeNull();
  expect(tokenFaultOf(fixtureFrame("hello", 8))).toBeNull();
});
test("onTokenFault is called once, before done resolves, for a turn whose login hit a limit", async () => {
  const { db, input, fixture } = await setup();
  const faults: TokenFault[] = [];
  const { done } = runTurn({ input: { ...input, extraEnv: fixture("rate-limited") }, prompt: { text: "x", attachments: [] }, db, approvals: new Approvals(), onTokenFault: (f) => faults.push(f) });
  const result = await done;
  expect(result).toMatchObject({ subtype: "error_during_execution", is_error: true });
  expect(faults).toEqual([{ kind: "exhausted", until: new Date(4102444800 * 1000).toISOString(), type: "five_hour" }]);
  // a turn without one never calls it
  const none: TokenFault[] = [];
  await runTurn({ input: { ...input, extraEnv: fixture("hello") }, prompt: { text: "x", attachments: [] }, db, approvals: new Approvals(), onTokenFault: (f) => none.push(f) }).done;
  expect(none).toEqual([]);
});
const STEER = "Also: end your reply with the word PINEAPPLE.";
/**
 * Runs a turn of recording `name` whose first assistant message is answered with a steer into its input, as the
 * runner steers a live turn; `extraEnv` goes to the stand-in.
 */
async function steeredTurn(name: string, extraEnv: Record<string, string> = {}, steerPrompt: Prompt = { text: STEER, attachments: [] }) {
  const { db, input, fixture } = await setup();
  const queue = new InputQueue();
  let steer: string | undefined;
  let steerableAfterFirstResult: boolean | undefined;
  const { done } = runTurn({
    input: { ...input, extraEnv: { ...fixture(name), ...extraEnv } }, prompt: { text: "Reply with the single word ok.", attachments: [] }, db, approvals: new Approvals(), queue,
    onMessage: (m) => {
      if (m.type === "assistant" && steer === undefined) steer = queue.push(steerPrompt);
      if (m.type === "result") steerableAfterFirstResult ??= !queue.ended;
    },
  });
  const result = await done;
  const recorded = listEvents(db, "abc").map(e => e.message as any);
  return { result, recorded, steer: steer!, queue, steerableAfterFirstResult };
}
/** Each recorded event as `type[/subtype]`, a prompt's text after the user's. */
const shape = (recorded: any[]) => recorded.filter(m => m.type !== "stream_event" && m.subtype !== "thinking_tokens" && m.type !== "rate_limit_event")
  .map(m => (m.subtype ? `${m.type}/${m.subtype}` : m.type) + (m.type === "user" && typeof m.message.content === "string" ? `: ${m.message.content}` : ""));
test("a steer Claude Code folds into the running turn is logged where it took it, and the turn ends with that turn's result", async () => {
  const { result, recorded, steer, queue } = await steeredTurn("steer-fold");
  expect(result).toMatchObject({ subtype: "success", result: "done\n\nPINEAPPLE" });
  expect(queue.untaken()).toEqual([]);
  // logged once, with its uuid, as Claude Code started on it: after the tool's result, before the reply to it
  expect(recorded.filter(m => m.type === "user" && m.message.content === STEER)).toEqual([{ type: "user", message: { role: "user", content: STEER }, parent_tool_use_id: null, uuid: steer }]);
  const s = shape(recorded);
  expect(s.slice(s.indexOf(`user: ${STEER}`) - 1, s.indexOf(`user: ${STEER}`) + 3)).toEqual(["user", `user: ${STEER}`, "command_lifecycle", "assistant"]);
  expect(s.filter(x => x === "result/success")).toHaveLength(1);
});
test("a prompt's and a steer's attachments are logged as refs beside their text, never as content", async () => {
  const { db, input, fixture } = await setup();
  const prompt = { text: "Reply with the single word ok.", attachments: [att] };
  await runTurn({ input: { ...input, extraEnv: fixture("hello") }, prompt, content: [{ type: "text", text: "sent to Claude Code" }], db, approvals: new Approvals() }).done;
  expect(listEvents(db, "abc").map(e => e.message as any).filter(m => m.type === "user")).toEqual([{ type: "user", message: { role: "user", content: prompt.text }, parent_tool_use_id: null, uuid: expect.any(String), attachments: [att] }]);
  const steer = { text: STEER, attachments: [att] };
  const { recorded, steer: uuid } = await steeredTurn("steer-fold", {}, steer);
  expect(recorded.filter(m => m.type === "user" && m.message.content === STEER)).toEqual([{ type: "user", message: { role: "user", content: STEER }, parent_tool_use_id: null, uuid, attachments: [att] }]);
});
test("a steer that gets a turn of its own keeps the turn going past the exit grace, open to more steers, to its own result", async () => {
  const { result, recorded, queue, steerableAfterFirstResult } = await steeredTurn("steer-turn", { MEDDLE_FIXTURE_LATER_RESULTS_MS: "5500" });
  expect(result).toMatchObject({ subtype: "success", result: "ok PINEAPPLE" });
  expect(recorded.filter(m => m.type === "result").map(m => m.result)).toEqual(["ok", "ok PINEAPPLE"]);
  expect(recorded.map(m => m.subtype)).not.toContain("turn_failed");
  expect(steerableAfterFirstResult).toBe(true);
  expect(queue.untaken()).toEqual([]);
  const s = shape(recorded);
  expect(s.indexOf(`user: ${STEER}`)).toBeGreaterThan(s.indexOf("result/success"));
  expect(s.indexOf(`user: ${STEER}`)).toBeLessThan(s.lastIndexOf("system/init"));
}, 15_000);
test("a steer Claude Code never takes ends the turn after the exit grace, unlogged and handed back untaken", async () => {
  const { db, input, fixture } = await setup();
  const queue = new InputQueue();
  let steer: string | undefined;
  const { done } = runTurn({
    input: { ...input, extraEnv: fixture("hello") }, prompt: { text: "Reply with the single word ok.", attachments: [] }, db, approvals: new Approvals(), queue,
    onMessage: (m) => { if (m.type === "assistant") steer = queue.push({ text: STEER, attachments: [] }); },
  });
  expect(await done).toMatchObject({ result: "ok" });
  expect(queue.untaken()).toEqual([{ uuid: steer!, prompt: { text: STEER, attachments: [] } }]);
  expect(listEvents(db, "abc").map(e => e.message as any).filter(m => m.type === "user").map(m => m.message.content)).toEqual(["Reply with the single word ok."]);
}, 15_000);
test("background work live at a result keeps the child past the exit grace, and the turn ends with the result of Claude Code's wake for it", async () => {
  const { db, input, fixture } = await setup();
  const queue = new InputQueue();
  let openAfterFirstResult: boolean | undefined;
  const { done } = runTurn({
    input: { ...input, extraEnv: { ...fixture("background-wake"), MEDDLE_FIXTURE_BACKGROUND_MS: "6000" } }, prompt: { text: "Run the suite.", attachments: [] }, db, approvals: new Approvals(), queue,
    onMessage: (m) => { if (m.type === "result") openAfterFirstResult ??= !queue.ended; },
  });
  expect(await done).toMatchObject({ subtype: "success", result: "The suite passed." });
  expect(openAfterFirstResult).toBe(true);
  const s = shape(listEvents(db, "abc").map(e => e.message as any));
  expect(s.filter(x => x === "result/success")).toHaveLength(2);
  expect(s.indexOf("system/task_notification")).toBeGreaterThan(s.indexOf("result/success"));
  expect(s.lastIndexOf("system/init")).toBeGreaterThan(s.indexOf("system/task_notification"));
  expect(s).not.toContain("meddle/turn_failed");
}, 20_000);
test("a result Claude Code gives before it starts the prompt (a resumed session's, for work the last process left) is not the turn's: the input stays open for the background work that follows", async () => {
  const { db, input, fixture } = await setup();
  const queue = new InputQueue();
  const openAtResults: boolean[] = [];
  const { done } = runTurn({
    input: { ...input, extraEnv: { ...fixture("background-resume"), MEDDLE_FIXTURE_BACKGROUND_MS: "3000" } }, prompt: { text: "Run the suite.", attachments: [] }, db, approvals: new Approvals(), queue,
    onMessage: (m) => { if (m.type === "result") openAtResults.push(!queue.ended); },
  });
  expect(await done).toMatchObject({ subtype: "success", result: "The suite passed." });
  // the resumed session's empty result, the prompt's own (background work live), then the wake's, which ends the turn
  expect(openAtResults).toEqual([true, true, true]);
  expect(shape(listEvents(db, "abc").map(e => e.message as any))).not.toContain("meddle/turn_failed");
}, 25_000);
test("send now gets a text pushed just before it to Claude Code first, and Claude Code cuts the turn to run it", async () => {
  const { db, input, fixture } = await setup();
  const queue = new InputQueue();
  let steer: string | undefined;
  let sent: Promise<unknown> | undefined;
  const turn = runTurn({
    input: { ...input, extraEnv: { ...fixture("hello"), MEDDLE_FIXTURE_STALL: "1" } }, prompt: { text: "Reply with the single word ok.", attachments: [] }, db, approvals: new Approvals(), queue,
    onMessage: (m) => { if (m.type === "assistant" && sent === undefined) { steer = queue.push({ text: STEER, attachments: [] }); sent = turn.sendNow(); } },
  });
  expect(await turn.done).toMatchObject({ subtype: "error_during_execution" });
  expect(await sent).toBe("stopped");
  // the stand-in ends rather than run it: it is handed back untaken, for the task's next turn
  expect(queue.untaken()).toEqual([{ uuid: steer!, prompt: { text: STEER, attachments: [] } }]);
}, 15_000);
test("send now with nothing waiting leaves the turn running", async () => {
  const { db, input, fixture } = await setup();
  let sent: Promise<unknown> | undefined;
  const turn = runTurn({
    input: { ...input, extraEnv: { ...fixture("hello"), MEDDLE_FIXTURE_STALL: "1" } }, prompt: { text: "Reply with the single word ok.", attachments: [] }, db, approvals: new Approvals(),
    onMessage: (m) => { if (m.type === "assistant" && sent === undefined) sent = turn.sendNow(); },
  });
  while (sent === undefined) await Bun.sleep(10);
  expect(await sent).toBe("nothing_waiting");
  expect(await settles(turn.done)).toBe(false);
  await turn.query.interrupt();
  expect(await turn.done).toMatchObject({ subtype: "error_during_execution" });
}, 15_000);
test("send now is refused by a Claude Code that does not offer it", async () => {
  const { db, input, cfg } = await setup();
  const recording = readFileSync(`${import.meta.dir}/fixtures/hello.jsonl`, "utf8");
  expect(recording).toContain('\\"interrupt_send_now_v1\\",');
  const older = `${cfg.dataDir}/older.jsonl`;
  await Bun.write(older, recording.replace('\\"interrupt_send_now_v1\\",', ""));
  let sent: Promise<unknown> | undefined;
  const turn = runTurn({
    input: { ...input, extraEnv: { MEDDLE_FIXTURE: older } }, prompt: { text: "Reply with the single word ok.", attachments: [] }, db, approvals: new Approvals(),
    onMessage: (m) => { if (m.type === "assistant" && sent === undefined) sent = turn.sendNow().catch((err: Error) => err.message); },
  });
  await turn.done;
  expect(await sent).toBe("this Claude Code cannot send now");
}, 15_000);
test("take back withdraws a steer Claude Code holds, attachments and all: it is never logged, and the turn goes on without it", async () => {
  const { db, input, fixture } = await setup();
  const queue = new InputQueue();
  const steer: Prompt = { text: STEER, attachments: [att] };
  let taken: Promise<Prompt[]> | undefined;
  const turn = runTurn({
    input: { ...input, extraEnv: { ...fixture("hello"), MEDDLE_FIXTURE_STALL: "1" } }, prompt: { text: "Reply with the single word ok.", attachments: [] }, db, approvals: new Approvals(), queue,
    // written first, so Claude Code holds it and only it can give it back
    onMessage: (m) => { if (m.type === "assistant" && taken === undefined) { queue.push(steer); taken = queue.written().then(() => turn.takeBack()); } },
  });
  while (taken === undefined) await Bun.sleep(10);
  expect(await taken).toEqual([steer]);
  expect(queue.untaken()).toEqual([]);
  await turn.query.interrupt();
  expect(await turn.done).toMatchObject({ subtype: "error_during_execution" });
  expect(listEvents(db, "abc").map(e => e.message as any).filter(m => m.type === "user").map(m => m.message.content)).toEqual(["Reply with the single word ok."]);
}, 15_000);
test("a steer Claude Code already took is not taken back", async () => {
  const { db, input, fixture } = await setup();
  const queue = new InputQueue();
  let steer: string | undefined;
  let taken: Promise<Prompt[]> | undefined;
  const turn = runTurn({
    input: { ...input, extraEnv: fixture("steer-fold") }, prompt: { text: "Reply with the single word ok.", attachments: [] }, db, approvals: new Approvals(), queue,
    onMessage: (m) => {
      if (m.type === "assistant" && steer === undefined) steer = queue.push({ text: STEER, attachments: [] });
      if (m.type === "user" && (m as any).message.content === STEER && taken === undefined) taken = turn.takeBack();
    },
  });
  expect(await turn.done).toMatchObject({ subtype: "success", result: "done\n\nPINEAPPLE" });
  expect(await taken).toEqual([]);
  expect(listEvents(db, "abc").map(e => e.message as any).filter(m => m.type === "user" && m.message.content === STEER)).toHaveLength(1);
}, 15_000);
test("taking back the steer a finished turn waits on ends the turn at once", async () => {
  const { input, db, fixture } = await setup();
  const queue = new InputQueue();
  let taken: Promise<Prompt[]> | undefined;
  let resultAt = 0;
  const turn = runTurn({
    input: { ...input, extraEnv: fixture("hello") }, prompt: { text: "Reply with the single word ok.", attachments: [] }, db, approvals: new Approvals(), queue,
    onMessage: (m) => {
      if (m.type === "assistant" && taken === undefined) queue.push({ text: STEER, attachments: [] });
      if (m.type === "result" && taken === undefined) { resultAt = Date.now(); taken = turn.takeBack(); }
    },
  });
  expect(await turn.done).toMatchObject({ result: "ok" });
  expect(Date.now() - resultAt).toBeLessThan(2_000); // not the 5 s grace an untaken steer gets
  expect(await taken).toEqual([{ text: STEER, attachments: [] }]);
  expect(queue.untaken()).toEqual([]);
}, 15_000);
test("a take-back with nothing to withdraw leaves a finished turn's child to exit on its own", async () => {
  const { input, db, fixture } = await setup();
  let taken: Promise<Prompt[]> | undefined;
  const turn = runTurn({
    input: { ...input, extraEnv: fixture("hello") }, prompt: { text: "Reply with the single word ok.", attachments: [] }, db, approvals: new Approvals(),
    // a tick later: once the turn has its result and its input has closed, while the child exits
    onMessage: (m) => { if (m.type === "result" && taken === undefined) taken = Bun.sleep(0).then(() => turn.takeBack()); },
  });
  let closed = false;
  const close = turn.query.close.bind(turn.query);
  turn.query.close = () => { closed = true; close(); };
  expect(await turn.done).toMatchObject({ result: "ok" });
  expect(await taken).toEqual([]);
  expect(closed).toBe(false);
}, 15_000);
test("input queue: every prompt pushed is untaken, in order, until taken by its uuid; taken ones are told once", () => {
  const q = new InputQueue();
  const p = (text: string): Prompt => ({ text, attachments: [] });
  const a = q.push(p("a")), b = q.push(p("b")), c = q.push(p("c"), "now");
  expect(new Set([a, b, c]).size).toBe(3);
  expect(q.untaken()).toEqual([{ uuid: a, prompt: p("a") }, { uuid: b, prompt: p("b") }, { uuid: c, prompt: p("c") }]);
  expect(q.take(b)).toEqual(p("b"));
  expect(q.take(b)).toBeNull(); // taken already
  expect(q.take("unknown")).toBeNull();
  expect(q.untaken()).toEqual([{ uuid: a, prompt: p("a") }, { uuid: c, prompt: p("c") }]);
});
test("a pushed prompt is sent as its content and logged as its text and refs", async () => {
  const q = new InputQueue();
  const content = [{ type: "text" as const, text: "look\n\nAttached files:\n- a.png: /x" }];
  const uuid = q.push({ text: "look", attachments: [att] }, "next", content);
  const sent = (await q[Symbol.asyncIterator]().next()).value;
  expect(sent.message.content).toEqual(content);
  expect(q.untaken()).toEqual([{ uuid, prompt: { text: "look", attachments: [att] } }]);
  expect(q.take(uuid)).toEqual({ text: "look", attachments: [att] });
});
test("input queue: a prompt pushed with an origin is sent with it", async () => {
  const q = new InputQueue();
  const it = q[Symbol.asyncIterator]();
  q.push({ text: "mine", attachments: [] }, "next", "mine", { kind: "human" });
  q.push({ text: "meddle's", attachments: [] });
  expect((await it.next()).value).toMatchObject({ message: { content: "mine" }, origin: { kind: "human" } });
  expect("origin" in (await it.next()).value).toBe(false);
});
test("promptEvent keeps the text as content and adds the refs", () => {
  expect(promptEvent({ text: "look", attachments: [att] }, "u1")).toMatchObject({ message: { content: "look" }, attachments: [att], uuid: "u1" });
  expect("attachments" in promptEvent({ text: "hi", attachments: [] })).toBe(false);
});
test("input queue: yields pushed items in order, waits while empty, finishes after end", async () => {
  const q = new InputQueue();
  const it = q[Symbol.asyncIterator]();
  const one = q.push({ text: "one", attachments: [] }); q.push({ text: "two", attachments: [] }, "now");
  expect((await it.next()).value).toEqual({ type: "user", message: { role: "user", content: "one" }, parent_tool_use_id: null, session_id: "", priority: "next", uuid: one });
  expect((await it.next()).value).toMatchObject({ message: { content: "two" }, priority: "now" });
  let settled = false;
  const waiting = it.next().then(r => { settled = true; return r; });
  await Bun.sleep(20);
  expect(settled).toBe(false);
  q.push({ text: "three", attachments: [] });
  expect((await waiting).value).toMatchObject({ message: { content: "three" }, priority: "next" });
  q.push({ text: "four", attachments: [] }); q.end(); q.end();
  expect(() => q.push({ text: "five", attachments: [] })).toThrow("input queue ended");
  expect((await it.next()).value).toMatchObject({ message: { content: "four" } });
  expect((await it.next()).done).toBe(true);
});
/** Whether `p` has settled within a few milliseconds. */
async function settles(p: Promise<unknown>): Promise<boolean> {
  return Promise.race([p.then(() => true), Bun.sleep(20).then(() => false)]);
}
test("input queue: written waits until the reader has come back past every prompt pushed so far", async () => {
  const q = new InputQueue();
  const it = q[Symbol.asyncIterator]();
  expect(await settles(q.written())).toBe(true); // nothing pushed
  q.push({ text: "one", attachments: [] }); q.push({ text: "two", attachments: [] });
  const written = q.written();
  await it.next(); // the reader has "one" and is writing it
  expect(await settles(written)).toBe(false);
  await it.next(); // past "one", the reader has "two"
  expect(await settles(written)).toBe(false);
  const more = it.next(); // past "two": both are written, and the reader waits for more
  expect(await settles(written)).toBe(true);
  q.end();
  expect((await more).done).toBe(true);
});
test("input queue: written does not wait once there is no more input", async () => {
  const q = new InputQueue();
  const it = q[Symbol.asyncIterator]();
  q.push({ text: "one", attachments: [] });
  const written = q.written();
  await it.next();
  q.end(); // the turn is over while the reader still has "one"
  expect(await settles(written)).toBe(true);
});
test("input queue: drop removes an unread prompt, and tells a read one from one that is gone", async () => {
  const q = new InputQueue();
  const p = (text: string): Prompt => ({ text, attachments: [] });
  const a = q.push(p("a")), b = q.push(p("b"));
  expect(q.drop(b)).toBe("dropped");
  expect(q.untaken()).toEqual([{ uuid: a, prompt: p("a") }]);
  const it = q[Symbol.asyncIterator]();
  expect((await it.next()).value.uuid).toBe(a);
  expect(q.drop(a)).toBe("written");
  expect(q.drop(b)).toBe("gone");
  q.take(a);
  expect(q.drop(a)).toBe("gone");
});
test("input queue: dropping the last unread prompt tells written", async () => {
  const q = new InputQueue();
  const one = q.push({ text: "one", attachments: [] }), two = q.push({ text: "two", attachments: [] });
  const written = q.written();
  q.drop(one);
  expect(await settles(written)).toBe(false); // "two" is still unread
  q.drop(two);
  expect(await settles(written)).toBe(true);
});
test("approvals: pending until answered, unknown ids refused, listeners told", async () => {
  const approvals = new Approvals();
  let changes = 0;
  approvals.onChange(() => { changes++; });
  expect(approvals.answer("nope", { behavior: "deny", message: "x" })).toBe(false);
  const asked = approvals.ask({ requestId: "r1", taskId: "abc", toolName: "Bash", input: { command: "ls" }, toolUseId: "t1" });
  expect(changes).toBe(1);
  expect(approvals.pending("abc")).toMatchObject([{ requestId: "r1", toolName: "Bash", toolUseId: "t1" }]);
  expect(typeof approvals.pending()[0]!.askedAt).toBe("string");
  expect(approvals.pending("other")).toEqual([]);
  expect(approvals.answer("r1", { behavior: "allow", updatedInput: { command: "ls" } })).toBe(true);
  expect(changes).toBe(2);
  expect(await asked).toEqual({ behavior: "allow", updatedInput: { command: "ls" } });
  expect(approvals.pending()).toEqual([]);
  expect(approvals.answer("r1", { behavior: "deny", message: "x" })).toBe(false);
});

// Messages from other tasks' agents, written into the turn's Claude Code through its own socket (the replayer's peer
// mode stands in for Claude Code's registry entry and socket).
const sender = { taskId: "bbbbbbbbbbbb", nodeId: "n2", title: "Quiet fox" };
const peerMessage = (text: string) => ({ text, attachments: [] as Attachment[], peer: sender });
async function peerSetup() {
  const s = await setup();
  const sessions = `${s.cfg.taskRoot}/abc/.meddle/claude/sessions`;
  const inputFile = `${s.cfg.taskRoot}/input.jsonl`;
  const socket = paths(s.cfg).taskSocket("abc");
  const inbox = (opts: { timeoutMs?: number; startMs?: number } = {}) => new PeerInbox(
    (signal) => findSocket(sessions, socket, { signal, ...(opts.timeoutMs === undefined ? {} : { timeoutMs: opts.timeoutMs }) }),
    () => `${s.cfg.taskRoot}/receipts.sock`,
    opts.startMs === undefined ? {} : { startMs: opts.startMs },
  );
  const socketInput = () => {
    try { return readFileSync(inputFile, "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l)).filter(f => f.via === "socket"); } catch { return []; }
  };
  return { ...s, input: { ...s.input, messagingSocket: socket }, inbox, inputFile, socketInput };
}
test("a turn with no prompt runs the message Claude Code takes from its socket", async () => {
  const { db, input, fixture, inbox, inputFile, socketInput } = await peerSetup();
  const box = inbox();
  box.push(peerMessage("hi"));
  const { done } = runTurn({ input: { ...input, extraEnv: { ...fixture("hello"), MEDDLE_FIXTURE_PEER: "1", MEDDLE_FIXTURE_INPUT: inputFile } }, db, approvals: new Approvals(), inbox: box });
  expect((await done).type).toBe("result");
  const recorded = listEvents(db, "abc").map(e => e.message as any);
  expect(recorded[0]).toMatchObject({ type: "meddle", subtype: "turn_started" });
  const at = recorded.findIndex(m => m.subtype === "peer_message");
  expect(recorded[at]).toMatchObject({ type: "meddle", subtype: "peer_message", from: sender, text: "hi", uuid: expect.any(String) });
  expect(at).toBeLessThan(recorded.findIndex(m => m.type === "result"));
  expect(recorded.filter(m => m.type === "user" && typeof m.message?.content === "string")).toEqual([]);
  expect(socketInput().map(f => f.message.content)).toEqual(['<cross-session-message from="bbbbbbbbbbbb">\nhi\n</cross-session-message>']);
  expect(box.untaken()).toEqual([]);
});
test("a resumed session's empty result does not end a message-only turn", async () => {
  const { db, input, fixture, inbox } = await peerSetup();
  const box = inbox();
  box.push(peerMessage("hi"));
  const { done } = runTurn({ input: { ...input, extraEnv: { ...fixture("background-resume"), MEDDLE_FIXTURE_PEER: "1" } }, db, approvals: new Approvals(), inbox: box });
  const result = await done;
  const recorded = listEvents(db, "abc").map(e => e.message as any);
  const results = recorded.filter(m => m.type === "result");
  expect(results.length).toBeGreaterThan(1);
  expect(result).toEqual(results.at(-1));
  expect(recorded.findIndex(m => m.subtype === "peer_message")).toBeLessThan(recorded.indexOf(results.at(-1)));
  expect(box.untaken()).toEqual([]);
});
test("a message folded into a running turn is logged where it was taken", async () => {
  const { db, input, fixture, inbox } = await peerSetup();
  const box = inbox();
  let pushed = false;
  const { done } = runTurn({
    input: { ...input, extraEnv: { ...fixture("steer-fold"), MEDDLE_FIXTURE_PEER: "1" } }, prompt: { text: "Run: sleep 2", attachments: [] }, db, approvals: new Approvals(), inbox: box,
    onMessage: (m) => { if ((m as any).type === "assistant" && !pushed) { pushed = true; box.push(peerMessage("also this")); } },
  });
  await done;
  const recorded = listEvents(db, "abc").map(e => e.message as any);
  const at = recorded.findIndex(m => m.subtype === "peer_message");
  expect(at).toBeGreaterThan(-1);
  expect(at).toBeLessThan(recorded.findIndex(m => m.type === "result"));
  expect(box.untaken()).toEqual([]);
});
test("a message the turn did not take is handed back untaken", async () => {
  const { db, input, fixture, inbox, inputFile, socketInput } = await peerSetup();
  const box = inbox();
  let pushed = false;
  const { done } = runTurn({
    input: { ...input, extraEnv: { ...fixture("hello"), MEDDLE_FIXTURE_PEER: "1", MEDDLE_FIXTURE_RESULTS_MS: "500", MEDDLE_FIXTURE_INPUT: inputFile } }, prompt: { text: "x", attachments: [] }, db, approvals: new Approvals(), inbox: box,
    onMessage: (m) => { if ((m as any).type === "assistant" && !pushed) { pushed = true; box.push(peerMessage("late")); } },
  });
  expect((await done).type).toBe("result");
  expect(socketInput()).toHaveLength(1); // written, never taken
  expect(box.untaken().map(u => u.prompt.text)).toEqual(["late"]);
  expect(listEvents(db, "abc").some(e => (e.message as any).subtype === "peer_message")).toBe(false);
}, 15_000);
test("a peer turn whose socket never registers fails and hands its message back", async () => {
  const { db, input, fixture, inbox } = await peerSetup();
  const box = inbox({ timeoutMs: 300 });
  box.push(peerMessage("hi"));
  const { done } = runTurn({ input: { ...input, extraEnv: { ...fixture("hello"), MEDDLE_FIXTURE_PEER: "1", MEDDLE_FIXTURE_PEER_SKIP: "1" } }, db, approvals: new Approvals(), inbox: box });
  await expect(done).rejects.toThrow("messaging socket never registered");
  expect(listEvents(db, "abc").map(e => e.message as any).at(-1)).toMatchObject({ type: "meddle", subtype: "turn_failed", error: "messaging socket never registered" });
  expect(box.untaken().map(u => u.prompt.text)).toEqual(["hi"]);
});
test("a message Claude Code never starts fails its message-only turn", async () => {
  const { db, input, fixture, inbox } = await peerSetup();
  const box = inbox({ startMs: 300 });
  box.push(peerMessage("hi"));
  const { done } = runTurn({ input: { ...input, extraEnv: { ...fixture("hello"), MEDDLE_FIXTURE_PEER: "1", MEDDLE_FIXTURE_PEER_IGNORE: "1" } }, db, approvals: new Approvals(), inbox: box });
  await expect(done).rejects.toThrow("the message was not taken");
  expect(box.untaken().map(u => u.prompt.text)).toEqual(["hi"]);
});
test("files the agent sends go into the blob store and the log as sent_files; the agent hears of any not sent", async () => {
  const { cfg, db, input, fixture } = await setup();
  const blobs = new BlobStore(paths(cfg).blobs);
  // The stand-in runs in the task's folder, as Claude Code does: a relative path is under it.
  await writeFile(`${input.manifest.projects[0]!.replica}/report.md`, "# Report\n");
  const env = { ...fixture("hello"), MEDDLE_FIXTURE_TOOL_USE: "SendUserFile", MEDDLE_FIXTURE_TOOL_INPUT: JSON.stringify({ files: ["report.md", "gone.png"] }) };
  const { done } = runTurn({ input: { ...input, extraEnv: env }, prompt: { text: "Send the report.", attachments: [] }, db, approvals: new Approvals(), blobs });
  expect((await done).type).toBe("result");
  const sent = listEvents(db, "abc").map(e => e.message as any).filter(m => m.subtype === "sent_files");
  expect(sent).toEqual([{
    type: "meddle", subtype: "sent_files", toolUseId: "toolu_replay",
    files: [{ hash: expect.any(String), name: "report.md", type: "text/markdown", size: 9 }],
    missed: [{ name: "gone.png", why: "no such file" }],
  }]);
  expect(readFileSync(blobs.path(sent[0].files[0].hash), "utf8")).toBe("# Report\n");
});
