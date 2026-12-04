// test/state.test.ts
import { test, expect } from "bun:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { NodeObject, ProjectObject, TaskObject, SessionObject } from "../src/state/host";
import { claudeCodeVersion } from "../src/version";
import { appendEvent, listEvents } from "../src/store/events";
import { createTask, errorResultFixture, sideAssistantsFixture } from "./helpers";
import { linkClient, peerReady, poolNodes, startPoolNode, storedShot, twoPoolNodes, type GitPoolNode } from "./pool-helpers";
import { repoKey, serialised } from "../src/serial";
import { getTask } from "../src/store/records";
import { getProject, setDefaultBranch } from "../src/projects/project";
import { readManifest, type TaskManifest } from "../src/tasks/manifest";
import { createHash } from "node:crypto";
import { remoteReason } from "../src/pool/object";
import { chmod, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { paths, type NodeConfig } from "../src/config";
import { commitOf, jj } from "../src/jj";
import { ensureServiceRepo } from "../src/projects/replicas";
import { listTokens } from "../src/token";
import { defaultBranchCommit } from "../src/projects/starts";
import type { Notification } from "../src/state/contracts";
import { UNQUEUED_ARCHIVED, UNQUEUED_BY_INPUT, UNQUEUED_BY_USER } from "../src/tasks/durable";
import { pauseTrain, saveTrainTests, trainNotices, trainState, trainUpdates } from "../src/train/train";

/** Resolves with the first value of `readable` (the current one included) that satisfies `pred`. */
function until<T>(readable: { subscribe(cb: (value: T) => void): () => void }, pred: (value: T) => boolean): Promise<T> {
  return new Promise((resolve) => {
    let done = false;
    let stop: (() => void) | undefined;
    stop = readable.subscribe((value) => {
      if (done || !pred(value)) return;
      done = true;
      resolve(value);
      stop?.();
    });
    if (done) stop();
  });
}

/** A node host (with its pool) for `fixture`, and a client host connected to it over a memory link. */
async function connect(fixture?: string) {
  const node = await startPoolNode(fixture);
  const { client, close: closeClient } = linkClient(node.host);
  const close = async () => {
    await closeClient();
    await node.close();
  };
  return { ...node, client, close };
}

test("claudeCodeVersion reads the pinned SDK's manifest", () => {
  expect(claudeCodeVersion()).toBe("2.1.328");
});

test("a client follows a task through a prompted turn over a link", async () => {
  const { client, metrics, project, db, close } = await connect();
  try {
    const node = await client.get(NodeObject, {});
    expect(node.projectIds.value).toContain(project.id);
    const token = listTokens(db)[0]!;
    // No turn has used the token yet: it is the active one, with no reading.
    expect(node.activeUsage.value).toEqual({ tokenId: token.id, label: token.label, reading: null });
    expect(node.tokenUsage.value).toEqual({});
    expect(node.metrics.value).toBeNull();
    metrics.start();
    await until(node.metrics, (m) => m !== null);
    metrics.stop();
    expect(node.claudeCodeVersion.value).toBe("2.1.328");
    expect(node.token.value.present).toBe(true);

    const { manifest } = await node.createTask({ title: "t", projects: [{ id: project.id }] });
    await until(node.taskIds, (ids) => ids.includes(manifest.id));

    const task = await client.get(TaskObject, { id: manifest.id });
    const session = await client.get(SessionObject, { taskId: manifest.id });
    expect(task.manifest.value.title).toBe("t");
    const states: string[] = [];
    task.state.subscribe((s) => { if (states.at(-1) !== s) states.push(s); });

    await task.prompt({ text: "Reply with the single word ok." });
    await until(task.state, () => states.join(" ") === "idle running idle");
    await until(session.window, (w) => (w.at(-1)?.message as { type?: string } | undefined)?.type === "result");

    expect(states).toEqual(["idle", "running", "idle"]);
    expect(session.window.value.some((e) => (e.message as { type?: string }).type === "stream_event")).toBe(false);
    expect(session.fromSeq.value).toBe(session.window.value[0]!.seq);
    expect(session.live.value).toBeNull();
    await until(task.contextUsage, (u) => u !== null);
    expect(task.contextUsage.value).toMatchObject({ usage: { input_tokens: 376 } });
    await until(task.context, (c) => c !== null);
    expect(task.context.value).toEqual({ tokens: 376, model: "claude-haiku-5-5" });
    // The turn's rate_limit_event (hello.jsonl: 27% of five hours, 33% of seven days) is the token's reading.
    const usage = await until(node.activeUsage, (u) => u?.reading != null);
    const read = { fiveHour: { utilization: 0.27 }, sevenDay: { utilization: 0.33 } };
    expect(usage).toMatchObject({ tokenId: token.id, label: token.label, reading: read });
    expect(node.tokenUsage.value[token.id]).toMatchObject(read);
    expect(task.permissionMode.value).toBe("auto");
    // none chosen: the pool's default, not the turn's
    expect(task.model.value).toBeNull();
    expect(task.lastSeq.value).toBe(session.window.value.at(-1)!.seq);
    expect(task.pending.value).toEqual([]);
    // the recorded initialize response carries the model list
    await until(node.models, (models) => models.length > 0);
    // Claude Code's own default is left out: the pool's is the one shown
    expect(node.models.value.map((m) => m.value)).toEqual(["sonnet", "fable", "opus", "haiku"]);
    expect(node.models.value[2]).toMatchObject({ resolvedModel: "claude-opus-5-5", displayName: "Opus", efforts: ["low", "medium", "high", "xhigh", "max"] });

    const earlier = await session.loadEarlier({ beforeSeq: session.window.value.at(-1)!.seq, limit: 2 });
    expect(earlier.map((e) => e.seq)).toEqual(session.window.value.slice(-3, -1).map((e) => e.seq));

    const notes = await until(node.notifications, (n) => n.some((x) => x.taskId === manifest.id && x.kind === "finished"));
    await node.dismiss({ id: notes.find((x) => x.kind === "finished")!.id });
    await until(node.notifications, (n) => !n.some((x) => x.kind === "finished"));
    expect(node.taskIds.value).toContain(manifest.id);

    await task.setEffort({ effort: "low" });
    await until(task.effort, (e) => e === "low");
    task.release();
    session.release();
    node.release();
  } finally {
    await close();
  }
});

test("a turn's subagent and synthetic messages leave the task's context at its main thread's", async () => {
  const { client, project, close } = await connect(await sideAssistantsFixture());
  try {
    const node = await client.get(NodeObject, {});
    const { manifest } = await node.createTask({ title: "t", projects: [{ id: project.id }] });
    const task = await client.get(TaskObject, { id: manifest.id });
    await task.prompt({ text: "Reply with the single word ok." });
    await until(task.contextUsage, (u) => u !== null);
    expect(task.context.value).toEqual({ tokens: 376, model: "claude-haiku-5-5" });
    task.release();
    node.release();
  } finally {
    await close();
  }
});

test("a plan-usage reading that cannot be written does not fail the turn", async () => {
  const { client, project, db, close } = await connect();
  try {
    // Every write of a reading fails (as a busy or full database would); reading them still works.
    db.run("CREATE TRIGGER no_usage BEFORE INSERT ON token_usage BEGIN SELECT RAISE(ABORT, 'disk full'); END");
    const node = await client.get(NodeObject, {});
    const { manifest } = await node.createTask({ title: "t", projects: [{ id: project.id }] });
    const task = await client.get(TaskObject, { id: manifest.id });
    await task.prompt({ text: "Reply with the single word ok." });
    const notes = await until(node.notifications, (n) => n.some((x) => x.taskId === manifest.id && x.kind !== "approval"));
    expect(notes.filter((x) => x.taskId === manifest.id).map((x) => x.kind)).toEqual(["finished"]);
    task.release();
    node.release();
  } finally {
    await close();
  }
});

test("a model chosen for an idle task shows at once, for every client, and its unset is the pool's default", async () => {
  const { client, project, close } = await connect();
  try {
    const node = await client.get(NodeObject, {});
    const { manifest } = await node.createTask({ title: "t", projects: [{ id: project.id }], model: "fable", effort: "high" });
    const task = await client.get(TaskObject, { id: manifest.id });
    const other = await client.get(TaskObject, { id: manifest.id });
    expect(task.model.value).toBe("fable");
    expect(task.effort.value).toBe("high");
    await task.setModel({ model: "opus" });
    await until(task.model, (m) => m === "opus");
    await until(other.model, (m) => m === "opus");
    await task.setModel({});
    await until(task.model, (m) => m === null);
    task.release();
    other.release();
    node.release();
  } finally {
    await close();
  }
});

test("renaming a task updates its manifest for every client, its row and its folder's manifest", async () => {
  const { client, project, cfg, db, close } = await connect();
  try {
    const node = await client.get(NodeObject, {});
    const { manifest } = await node.createTask({ title: "before", projects: [{ id: project.id }] });
    const task = await client.get(TaskObject, { id: manifest.id });
    const other = await client.get(TaskObject, { id: manifest.id });
    expect(task.activityAt.value).not.toBe("");
    await task.rename({ title: "  after  " });
    await until(task.manifest, (m) => m.title === "after");
    await until(other.manifest, (m) => m.title === "after");
    expect(getTask(db, manifest.id)!.title).toBe("after");
    expect((await readManifest(cfg, manifest.id)).title).toBe("after");
    await expect(task.rename({ title: "   " })).rejects.toThrow("a task's title cannot be blank");
    task.release();
    other.release();
    node.release();
  } finally {
    await close();
  }
});

test("a client sees a pending approval, and approving it lets the turn finish", async () => {
  const { client, project, close } = await connect("approval.jsonl");
  try {
    const node = await client.get(NodeObject, {});
    const { manifest } = await node.createTask({ title: "t", projects: [{ id: project.id }] });
    const task = await client.get(TaskObject, { id: manifest.id });

    await task.prompt({ text: "Run: echo hi" });
    const [pending] = await until(task.pending, (p) => p.length === 1);
    expect(pending!.toolName).toBe("Bash");
    await until(task.state, (s) => s === "waiting");
    await until(node.notifications, (n) => n.some((x) => x.kind === "approval" && x.taskId === manifest.id));
    await expect(task.approve({ requestId: "nope" })).rejects.toThrow("no pending request nope");

    await task.approve({ requestId: pending!.requestId });
    await until(task.pending, (p) => p.length === 0);
    await until(task.state, (s) => s === "idle");
    task.release();
    node.release();
  } finally {
    await close();
  }
});

test("a client sees what a busy task was sent and has not started on as queued", async () => {
  // the turn stalls before its result, so Claude Code takes nothing sent meanwhile
  const node0 = await startPoolNode("hello.jsonl", { MEDDLE_FIXTURE_STALL: "1" });
  const { client, close: closeClient } = linkClient(node0.host);
  try {
    const node = await client.get(NodeObject, {});
    const { manifest } = await node.createTask({ title: "t", projects: [{ id: node0.project.id }] });
    const task = await client.get(TaskObject, { id: manifest.id });
    const session = await client.get(SessionObject, { taskId: manifest.id });
    expect(task.queued.value).toEqual([]);
    await task.prompt({ text: "Reply with the single word ok." });
    await until(session.window, (w) => w.some((e) => (e.message as { type?: string; subtype?: string }).subtype === "init"));
    await task.prompt({ text: "Also say why." });
    await task.prompt({ text: "And keep it short." });
    expect((await until(task.queued, (q) => q.length === 2))).toEqual(["Also say why.", "And keep it short."]);
    task.release();
    session.release();
    node.release();
  } finally {
    await closeClient();
    await node0.close();
  }
});

test("a prompt with only an attachment is taken; a blank one with none is refused", async () => {
  const connected = await connect();
  const { client, project, close } = connected;
  try {
    const node = await client.get(NodeObject, {});
    const { manifest } = await node.createTask({ title: "t", projects: [{ id: project.id }] });
    const task = await client.get(TaskObject, { id: manifest.id });
    const session = await client.get(SessionObject, { taskId: manifest.id });
    const shot = await storedShot(connected);
    await expect(task.prompt({ text: "  " })).rejects.toThrow("a prompt needs text or an attachment");
    expect(await task.prompt({ text: "", attachments: [shot] })).toEqual({ queued: false });
    const window = await until(session.window, (w) => w.some((e) => (e.message as { type?: string }).type === "result"));
    expect(window.filter((e) => (e.message as { type?: string }).type === "user").map((e) => e.message))
      .toEqual([expect.objectContaining({ message: { role: "user", content: "" }, attachments: [shot] })]);
    task.release();
    session.release();
    node.release();
  } finally {
    await close();
  }
});

test("queuedPrompts shows a queued prompt's attachments; queued its text", async () => {
  const connected = await connect();
  const { client, project, runner, close } = connected;
  try {
    const node = await client.get(NodeObject, {});
    const { manifest } = await node.createTask({ title: "t", projects: [{ id: project.id }] });
    const task = await client.get(TaskObject, { id: manifest.id });
    const shot = await storedShot(connected);
    expect(task.queuedPrompts.value).toEqual([]);
    // A pool update's hold on new turns: the prompt waits for the next.
    runner.setHolds({ turns: "held", work: null, hosting: null });
    expect(await task.prompt({ text: "look", attachments: [shot] })).toEqual({ queued: true });
    await until(task.queuedPrompts, (q) => q.length === 1);
    await until(task.queued, (q) => q.length === 1);
    expect(task.queued.value).toEqual(["look"]);
    expect(task.queuedPrompts.value).toEqual([{ text: "look", attachments: [shot] }]);
    task.release();
    node.release();
  } finally {
    await close();
  }
});

test("a new task's first prompt is sent with only attachments, keeping its made-up title, and not when blank with none", async () => {
  const connected = await connect();
  const { client, project, db, close } = connected;
  try {
    const node = await client.get(NodeObject, {});
    const shot = await storedShot(connected);
    const blank = await node.createTask({ projects: [{ id: project.id }], prompt: "  " });
    const { manifest } = await node.createTask({ projects: [{ id: project.id }], prompt: "", attachments: [shot] });
    const session = await client.get(SessionObject, { taskId: manifest.id });
    const window = await until(session.window, (w) => w.some((e) => (e.message as { type?: string }).type === "result"));
    expect(window.filter((e) => (e.message as { type?: string }).type === "user").map((e) => e.message))
      .toEqual([expect.objectContaining({ message: { role: "user", content: "" }, attachments: [shot] })]);
    // A blank text names nothing: the made-up title stays.
    expect(manifest.title).toMatch(/^[a-z]+ [a-z]+ [a-z]+$/);
    expect(getTask(db, manifest.id)?.title).toBe(manifest.title);
    // Blank with nothing attached: no turn, the task idle and its log empty.
    expect(getTask(db, blank.manifest.id)?.state).toBe("idle");
    expect(listEvents(db, blank.manifest.id)).toEqual([]);
    session.release();
    node.release();
  } finally {
    await close();
  }
});

test("a session keeps stream deltas out of its window and in live until the next event", async () => {
  const { client, host, db, project, close } = await connect();
  try {
    const node = await client.get(NodeObject, {});
    const { id } = (await node.createTask({ title: "t", projects: [{ id: project.id }] })).manifest;
    const delta = (type: string, field: string, value: string) =>
      ({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type, [field]: value } } });
    appendEvent(db, id, { type: "system", subtype: "init", permissionMode: "default", model: "m" });
    appendEvent(db, id, delta("thinking_delta", "thinking", "hm"));
    appendEvent(db, id, delta("text_delta", "text", "Hel"));
    appendEvent(db, id, delta("text_delta", "text", "lo"));

    const session = await client.get(SessionObject, { taskId: id });
    expect(session.window.value.map((e) => e.seq)).toEqual([1]);
    expect(session.fromSeq.value).toBe(1);
    expect(session.live.value).toEqual({ text: "Hello", thinking: "hm" });
    session.release();

    // the node's own reference is another principal's object, so it reads the log afresh
    appendEvent(db, id, { type: "assistant", message: { content: [{ type: "text", text: "Hello" }] } });
    const again = await host.get(SessionObject, { taskId: id });
    expect(again.window.value.map((e) => e.seq)).toEqual([1, 5]);
    expect(again.live.value).toBeNull();
    expect(await again.loadEarlier({ beforeSeq: 5, limit: 10 })).toEqual([again.window.value[0]!]);
    again.release();
    node.release();
  } finally {
    await close();
  }
});

test("a session's live says which block streams, a thinking block with no text and a tool call's name among them", async () => {
  const { client, host, db, project, close } = await connect();
  try {
    const node = await client.get(NodeObject, {});
    const { id } = (await node.createTask({ title: "t", projects: [{ id: project.id }] })).manifest;
    const start = (block: Record<string, unknown>) => ({ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: block } });
    appendEvent(db, id, { type: "system", subtype: "init", permissionMode: "default", model: "m" });
    appendEvent(db, id, start({ type: "thinking", thinking: "" }));
    const session = await client.get(SessionObject, { taskId: id });
    expect(session.live.value).toEqual({ text: "", thinking: "", block: "thinking" });

    appendEvent(db, id, { type: "assistant", message: { content: [{ type: "thinking", thinking: "" }] } });
    appendEvent(db, id, start({ type: "text", text: "" }));
    appendEvent(db, id, { type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Let me look." } } });
    appendEvent(db, id, start({ type: "tool_use", id: "t1", name: "Bash", input: {} }));
    session.release();
    // the node's own reference is another principal's object, so it reads the log afresh
    const again = await host.get(SessionObject, { taskId: id });
    expect(again.live.value).toEqual({ text: "Let me look.", thinking: "", block: "tool_use", tool: "Bash" });
    again.release();
    node.release();
  } finally {
    await close();
  }
});

/** An assistant event holding one call, and a user event holding its result. */
const callEvent = (id: string, name: string, input: object, before: object[] = []) =>
  ({ type: "assistant", message: { id: `m-${id}`, content: [...before, { type: "tool_use", id, name, input }] }, parent_tool_use_id: null });
const resultEvent = (id: string, content: unknown) =>
  ({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content }] }, parent_tool_use_id: null });
const blocksOfEvent = (e: { message: unknown }) => (e.message as { message: { content: Array<Record<string, unknown>> } }).message.content;

test("a session held for Detailed has no thinking signatures; held plain, it has them", async () => {
  const { client, db, project, close } = await connect();
  try {
    const node = await client.get(NodeObject, {});
    const { id } = (await node.createTask({ title: "t", projects: [{ id: project.id }] })).manifest;
    appendEvent(db, id, { type: "assistant", message: { id: "m1", content: [{ type: "thinking", thinking: "hm", signature: "s".repeat(500) }] } });
    const plain = await client.get(SessionObject, { taskId: id });
    const detailed = await client.get(SessionObject, { taskId: id, view: "detailed" });
    expect(blocksOfEvent(plain.window.value[0]!)[0]).toEqual({ type: "thinking", thinking: "hm", signature: "s".repeat(500) });
    expect(blocksOfEvent(detailed.window.value[0]!)[0]).toEqual({ type: "thinking", thinking: "hm" });
    plain.release();
    detailed.release();
    node.release();
  } finally {
    await close();
  }
});

test("a session held for Compact cuts a Bash call and marks it, and whole gives it back", async () => {
  const { client, db, project, close } = await connect();
  try {
    const node = await client.get(NodeObject, {});
    const { id } = (await node.createTask({ title: "t", projects: [{ id: project.id }] })).manifest;
    appendEvent(db, id, callEvent("tB", "Bash", { command: "cat big" }, [{ type: "thinking", thinking: "hm", signature: "s".repeat(500) }]));
    const seq = appendEvent(db, id, resultEvent("tB", "y".repeat(5000)));
    const session = await client.get(SessionObject, { taskId: id, view: "compact" });
    const cut = session.window.value.find((e) => e.seq === seq)!;
    expect(cut.cut).toBe(true);
    expect(blocksOfEvent(cut)[0]!.content).toBe("y".repeat(300));
    expect(await session.loadEarlier({ beforeSeq: seq + 1, limit: 10 })).toEqual(session.window.value);
    const [whole] = await session.whole({ seqs: [seq] });
    expect(whole!.cut).toBeUndefined();
    expect(blocksOfEvent(whole!)[0]!.content).toBe("y".repeat(5000));
    // Whole as Detailed gives it: no signatures.
    const [call] = await session.whole({ seqs: [seq - 1] });
    expect(blocksOfEvent(call!)[0]).toEqual({ type: "thinking", thinking: "hm" });
    // The plain session still gives the events as logged.
    const plain = await client.get(SessionObject, { taskId: id });
    expect(plain.window.value.find((e) => e.seq === seq)).toEqual({ seq, message: resultEvent("tB", "y".repeat(5000)), at: expect.any(String) });
    plain.release();
    session.release();
    node.release();
  } finally {
    await close();
  }
});

test("calls gives a call as its tool_use blocks alone, with its result", async () => {
  const { client, db, project, close } = await connect();
  try {
    const node = await client.get(NodeObject, {});
    const { id } = (await node.createTask({ title: "t", projects: [{ id: project.id }] })).manifest;
    const callSeq = appendEvent(db, id, callEvent("toolu_a", "Agent", { description: "look", prompt: "p".repeat(1000) }, [{ type: "text", text: "Starting" }]));
    const resultSeq = appendEvent(db, id, resultEvent("toolu_a", "launched"));
    for (let i = 0; i < 250; i++) appendEvent(db, id, { type: "assistant", message: { id: `n${i}`, content: [{ type: "text", text: `${i}` }] } });
    const session = await client.get(SessionObject, { taskId: id, view: "compact" });
    expect(session.fromSeq.value).toBeGreaterThan(resultSeq);
    const got = await session.calls({ ids: ["toolu_a"] });
    expect(got.map((e) => e.seq)).toEqual([callSeq, resultSeq]);
    // Whole, even from a session held for Compact: a fetched call stands apart from the window, where no run asks for it.
    expect(blocksOfEvent(got[0]!)).toEqual([{ type: "tool_use", id: "toolu_a", name: "Agent", input: { description: "look", prompt: "p".repeat(1000) } }]);
    expect(got.some((e) => e.cut === true)).toBe(false);
    expect(await session.calls({ ids: ["toolu_none"] })).toEqual([]);
    session.release();
    node.release();
  } finally {
    await close();
  }
});

test("a session held with a view keeps its newest 50 events; held plain, 200, with every field", async () => {
  const { client, db, project, close } = await connect();
  try {
    const node = await client.get(NodeObject, {});
    const { id } = (await node.createTask({ title: "t", projects: [{ id: project.id }] })).manifest;
    for (let i = 0; i < 260; i++) {
      appendEvent(db, id, { type: "assistant", session_id: "s", message: { id: `n${i}`, content: [{ type: "text", text: `${i}` }], usage: { input_tokens: i } } });
    }
    const fields = (e: { message: unknown }) => ({
      session: Object.hasOwn(e.message as object, "session_id"),
      usage: Object.hasOwn((e.message as { message: object }).message, "usage"),
    });
    for (const view of ["detailed", "compact"] as const) {
      const session = await client.get(SessionObject, { taskId: id, view });
      expect(session.window.value).toHaveLength(50);
      expect(session.window.value.at(-1)!.seq).toBe(260);
      expect(session.fromSeq.value).toBe(211);
      for (const e of session.window.value) expect(fields(e)).toEqual({ session: false, usage: false });
      // "Load earlier" pages on from the window, shaped as it is.
      const earlier = await session.loadEarlier({ beforeSeq: session.fromSeq.value, limit: 200 });
      expect(earlier).toHaveLength(200);
      for (const e of earlier) expect(fields(e)).toEqual({ session: false, usage: false });
      session.release();
    }
    const plain = await client.get(SessionObject, { taskId: id });
    expect(plain.window.value).toHaveLength(200);
    expect(plain.window.value.at(-1)!.seq).toBe(260);
    for (const e of plain.window.value) expect(fields(e)).toEqual({ session: true, usage: true });
    plain.release();
    node.release();
  } finally {
    await close();
  }
});

test("whole and calls leave the unread fields out", async () => {
  const { client, db, project, close } = await connect();
  try {
    const node = await client.get(NodeObject, {});
    const { id } = (await node.createTask({ title: "t", projects: [{ id: project.id }] })).manifest;
    const callSeq = appendEvent(db, id, { ...callEvent("tB", "Bash", { command: "ls" }), session_id: "s" });
    const resultSeq = appendEvent(db, id, { ...resultEvent("tB", "ok"), session_id: "s" });
    for (const view of [undefined, "detailed", "compact"] as const) {
      const session = await client.get(SessionObject, view === undefined ? { taskId: id } : { taskId: id, view });
      const got = [...await session.whole({ seqs: [callSeq, resultSeq] }), ...await session.calls({ ids: ["tB"] })];
      expect(got).toHaveLength(4);
      for (const e of got) expect(Object.hasOwn(e.message as object, "session_id")).toBe(false);
      session.release();
    }
    node.release();
  } finally {
    await close();
  }
});

/** `hello.jsonl` with text streaming before its assistant message: a block's start, then `deltas` one by one. */
async function streamingFixture(deltas: string[]): Promise<string> {
  const lines = (await readFile(`${import.meta.dir}/fixtures/hello.jsonl`, "utf8")).split("\n").filter(Boolean).flatMap((l) => {
    const entry = JSON.parse(l) as { dir: string; line?: string };
    if (entry.dir !== "out" || entry.line === undefined || (JSON.parse(entry.line) as { type?: string }).type !== "assistant") return [l];
    const stream = (event: object) => JSON.stringify({ ...entry, line: JSON.stringify({ type: "stream_event", event, parent_tool_use_id: null, uuid: crypto.randomUUID(), session_id: "" }) });
    return [
      stream({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
      ...deltas.map((text) => stream({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } })),
      l,
    ];
  });
  const file = `${await mkdtemp("/tmp/meddle-fixture-")}/streaming.jsonl`;
  await writeFile(file, `${lines.join("\n")}\n`);
  return file;
}

test("a streamed delta leaves the window as it was", async () => {
  const { client, host, project, close } = await connect(await streamingFixture(["Hel", "lo"]));
  try {
    const node = await client.get(NodeObject, {});
    const { manifest } = await node.createTask({ title: "t", projects: [{ id: project.id }] });
    const task = await client.get(TaskObject, { id: manifest.id });
    const session = await host.get(SessionObject, { taskId: manifest.id, view: "compact" });
    /** The window as each streamed text came: the deltas change only `live`. */
    const seen: Array<{ text: string; window: unknown }> = [];
    const stop = session.live.subscribe((live) => { if (live !== null) seen.push({ text: live.text, window: session.window.value }); });
    await task.prompt({ text: "Reply with the single word ok." });
    await until(session.window, (w) => (w.at(-1)?.message as { type?: string } | undefined)?.type === "result");
    stop();
    expect(seen.map((s) => s.text)).toEqual(["", "Hel", "Hello"]);
    for (const s of seen) expect(s.window).toBe(seen[0]!.window);
    session.release();
    task.release();
    node.release();
  } finally {
    await close();
  }
});

test("calls takes 20 ids and whole 400 seqs", async () => {
  const { client, db, project, close } = await connect();
  try {
    const node = await client.get(NodeObject, {});
    const { id } = (await node.createTask({ title: "t", projects: [{ id: project.id }] })).manifest;
    const ids = Array.from({ length: 21 }, (_, i) => `toolu_${i}`);
    const seqs = ids.map((call) => appendEvent(db, id, callEvent(call, "Grep", { pattern: call })));
    for (let i = 0; i < 380; i++) appendEvent(db, id, { type: "assistant", message: { id: `n${i}`, content: [{ type: "text", text: `${i}` }] } });
    const session = await client.get(SessionObject, { taskId: id, view: "compact" });
    expect((await session.calls({ ids })).map((e) => e.seq)).toEqual(seqs.slice(0, 20));
    expect(await session.whole({ seqs: Array.from({ length: 401 }, (_, i) => i + 1) })).toHaveLength(400);
    session.release();
    node.release();
  } finally {
    await close();
  }
});

test("a turn whose result is an error is notified as failed", async () => {
  const { client, project, close } = await connect(await errorResultFixture("error_max_turns"));
  try {
    const node = await client.get(NodeObject, {});
    const { manifest } = await node.createTask({ title: "t", projects: [{ id: project.id }] });
    const task = await client.get(TaskObject, { id: manifest.id });
    await task.prompt({ text: "Reply with the single word ok." });
    const notes = await until(node.notifications, (n) => n.some((x) => x.taskId === manifest.id && x.kind === "failed"));
    expect(notes.filter((x) => x.taskId === manifest.id).map(({ kind, text }) => ({ kind, text }))).toEqual([{ kind: "failed", text: "Turn failed: error_max_turns" }]);
    await until(task.state, (s) => s === "idle");
    task.release();
    node.release();
  } finally {
    await close();
  }
});

test("a task's activation reads its log summary from the newest events, and its session from the log's tail", async () => {
  const { client, db, project, close } = await connect();
  try {
    const node = await client.get(NodeObject, {});
    const { id } = (await node.createTask({ title: "t", projects: [{ id: project.id }] })).manifest;
    appendEvent(db, id, { type: "system", subtype: "init", permissionMode: "default", model: "old" });
    appendEvent(db, id, { type: "result", subtype: "success", usage: { input_tokens: 1 } });
    appendEvent(db, id, { type: "system", subtype: "init", permissionMode: "auto", model: "new" });
    appendEvent(db, id, { type: "system", subtype: "status", permissionMode: "plan" });
    // A later status without a mode (a compaction notice) must not hide the mode change.
    appendEvent(db, id, { type: "system", subtype: "status", status: "compacting" });
    // The context is the newest main-thread call's: not a subagent's, nor a synthetic message's, nor one without usage.
    appendEvent(db, id, {
      type: "assistant", parent_tool_use_id: null,
      message: { model: "claude-opus-5-5", usage: { input_tokens: 2, cache_read_input_tokens: 1000, cache_creation_input_tokens: 10 } },
    });
    appendEvent(db, id, { type: "assistant", parent_tool_use_id: "tu1", message: { model: "claude-haiku-5-5", usage: { input_tokens: 5 } } });
    appendEvent(db, id, { type: "assistant", parent_tool_use_id: null, message: { model: "<synthetic>", usage: { input_tokens: 0 } } });
    for (let i = 0; i < 246; i++) appendEvent(db, id, { type: "assistant", n: i });
    appendEvent(db, id, { type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "x" } } });
    const task = await client.get(TaskObject, { id });
    expect(task.lastSeq.value).toBe(255);
    expect(task.permissionMode.value).toBe("plan");
    expect(task.contextUsage.value).toMatchObject({ usage: { input_tokens: 1 } });
    expect(task.context.value).toEqual({ tokens: 1012, model: "claude-opus-5-5" });
    const session = await client.get(SessionObject, { taskId: id });
    expect(session.window.value).toHaveLength(200);
    expect(session.window.value.at(-1)!.seq).toBe(254);
    expect(session.live.value).toEqual({ text: "x", thinking: "" });
    expect((await session.loadEarlier({ beforeSeq: session.fromSeq.value, limit: 3 })).map((e) => e.seq)).toEqual([52, 53, 54]);
    task.release();
    session.release();
    node.release();
  } finally {
    await close();
  }
});

test("a task's agents come from its log, and one left running with no live turn shows stopped", async () => {
  const { client, db, project, close } = await connect();
  try {
    const node = await client.get(NodeObject, {});
    const { id } = (await node.createTask({ title: "t", projects: [{ id: project.id }] })).manifest;
    appendEvent(db, id, { type: "meddle", subtype: "turn_started", at: "2026-11-17T19:00:00.000Z", resume: false });
    appendEvent(db, id, { type: "system", subtype: "task_started", task_id: "a1", tool_use_id: "tA", task_type: "local_agent", is_backgrounded: true, description: "Implement Task 3" });
    appendEvent(db, id, { type: "system", subtype: "task_started", task_id: "a2", tool_use_id: "tB", task_type: "local_agent", is_backgrounded: true, description: "Review Task 2" });
    appendEvent(db, id, { type: "system", subtype: "task_notification", task_id: "a2", tool_use_id: "tB", status: "completed", summary: "" });
    for (let i = 0; i < 300; i++) appendEvent(db, id, { type: "stream_event", event: {} });
    const task = await client.get(TaskObject, { id });
    expect(task.agents.value.map((a) => [a.id, a.state, a.orphaned]).sort()).toEqual([["a1", "stopped", true], ["a2", "completed", false]]);
    expect(task.agentsRunning.value).toBe(0);
    task.release();
    node.release();
  } finally {
    await close();
  }
});

/** A node whose turns replay `background-agent.jsonl` (a background agent, its step, then its notice), with `env`. */
async function agentNode(env: Record<string, string>) {
  const node0 = await startPoolNode("background-agent.jsonl", env);
  const { client, close: closeClient } = linkClient(node0.host);
  const node = await client.get(NodeObject, {});
  const { manifest } = await node.createTask({ title: "t", projects: [{ id: node0.project.id }] });
  const task = await client.get(TaskObject, { id: manifest.id });
  const session = await client.get(SessionObject, { taskId: manifest.id });
  const close = async () => {
    task.release();
    session.release();
    node.release();
    await closeClient();
    await node0.close();
  };
  return { task, session, close };
}

const kindOf = (e: { message: unknown }) => {
  const m = e.message as { type?: string; subtype?: string };
  return m.subtype === undefined ? m.type : `${m.type}/${m.subtype}`;
};

test("a task's agent runs while its turn is live and its notice is held back, then is done", async () => {
  // The agent's notice comes 1.5 s after the turn's first result: the turn stays live, waiting on it.
  const { task, session, close } = await agentNode({ MEDDLE_FIXTURE_BACKGROUND_MS: "1500" });
  try {
    expect(task.agents.value).toEqual([]);
    expect(task.agentsRunning.value).toBe(0);
    await task.prompt({ text: "Review the suite in the background." });
    await until(session.window, (w) => w.some((e) => kindOf(e) === "result/success"));
    await until(task.agents, (a) => a[0]?.doing === "bun test");
    await until(task.agentsRunning, (n) => n === 1);
    expect(session.window.value.map(kindOf)).not.toContain("system/task_notification");
    expect(task.state.value).toBe("running");
    expect(task.agents.value).toEqual([expect.objectContaining({
      id: "agent01", toolUseId: "toolu_agent", description: "Review the suite", background: true, state: "running", orphaned: false,
      doing: "bun test", tools: 3, tokens: 12000, ms: 4000, endedAt: null,
    })]);

    const [done] = await until(task.agents, (a) => a[0]?.state === "completed");
    expect(done).toMatchObject({ orphaned: false, doing: null, tools: 5, tokens: 15000, ms: 7000 });
    expect(done!.endedAt).not.toBeNull();
    await until(task.agentsRunning, (n) => n === 0);
    // The turn ends with the result of Claude Code's wake for the agent; its end leaves a done agent done.
    await until(task.state, (s) => s === "idle");
    expect(task.agents.value.map((a) => [a.id, a.state, a.orphaned])).toEqual([["agent01", "completed", false]]);
    expect(task.agentsRunning.value).toBe(0);
  } finally {
    await close();
  }
}, 20_000);

test("a task's agent left running when its turn's process goes is stopped and orphaned", async () => {
  // The turn stalls before its result, the agent running, until it is interrupted: then the process ends, no notice.
  const { task, session, close } = await agentNode({ MEDDLE_FIXTURE_STALL: "1" });
  try {
    await task.prompt({ text: "Review the suite in the background." });
    await until(task.agents, (a) => a[0]?.doing === "bun test");
    await until(task.agentsRunning, (n) => n === 1);
    expect(task.agents.value[0]).toMatchObject({ state: "running", orphaned: false });

    // The task's state when the agent stopped: the process goes before the turn's finish makes the task idle.
    let stateAtStop: string | undefined;
    const off = task.agents.subscribe((a) => { if (a[0]?.state === "stopped") stateAtStop ??= task.state.value; });
    await task.interrupt({});
    const [stopped] = await until(task.agents, (a) => a[0]?.state === "stopped");
    off();
    expect(stopped).toMatchObject({ id: "agent01", orphaned: true, doing: null, tools: 3 });
    expect(stateAtStop).toBe("running");
    await until(task.agentsRunning, (n) => n === 0);
    await until(task.state, (s) => s === "idle");
    expect(session.window.value.map(kindOf)).not.toContain("system/task_notification");
    expect(task.agents.value.map((a) => [a.state, a.orphaned])).toEqual([["stopped", true]]);
  } finally {
    await close();
  }
}, 20_000);

test("a project's graph shows a task's line and follows a turn's end", async () => {
  const { client, project, close } = await connect();
  try {
    const node = await client.get(NodeObject, {});
    const view = await client.get(ProjectObject, { id: project.id });
    expect(view.graph.value.some((c) => c.bookmarks.some((b) => b.kind === "task"))).toBe(false);
    const { manifest } = await node.createTask({ title: "t", projects: [{ id: project.id }] });
    const task = await client.get(TaskObject, { id: manifest.id });
    await task.prompt({ text: "Reply with the single word ok." });
    const graph = await until(view.graph, (list) => list.some((c) => c.bookmarks.some((b) => b.kind === "task")));
    expect(graph.flatMap((c) => c.bookmarks)).toContainEqual({ kind: "task", task: manifest.id });
    expect(graph.flatMap((c) => c.bookmarks)).toContainEqual({ kind: "branch", name: "main" });
    expect(await view.olderGraph({ limit: 1 })).toHaveLength(1);
    const main = graph.find((c) => c.bookmarks.some((b) => b.kind === "branch" && b.name === "main"))!;
    expect(await view.resolve({ rev: "main" })).toMatchObject({ commit: main.commit, bookmarks: [{ kind: "branch", name: "main" }] });
    await expect(view.resolve({ rev: "nope" })).rejects.toThrow(/no revision nope in/);
    // Clamped to 1..2000.
    expect(await view.olderGraph({ limit: 0 })).toHaveLength(1);

    // Archiving flips the line's row: its line leaves the graph.
    await until(task.state, (s) => s === "idle");
    await task.archive({});
    await until(view.graph, (list) => !list.some((c) => c.bookmarks.some((b) => b.kind === "task")));
  } finally {
    await close();
  }
}, 15_000);

test("a project's contextLoaded reads the context on its default branch, not the service repo's empty working copy", async () => {
  const { mkdir, writeFile } = await import("node:fs/promises");
  const { initColocated, jj } = await import("../src/jj");
  const { addProjectFromFolder } = await import("../src/projects/project");
  const { cfg, db, id, home, client, close } = await connect();
  try {
    // `bad`'s default branch holds a context.toml that does not parse; `fine`'s holds it only above its default branch.
    const add = async (name: string, onMain: boolean) => {
      const folder = `${home}/${name}`;
      await mkdir(`${folder}/.meddle`, { recursive: true });
      await initColocated(folder, cfg);
      await writeFile(`${folder}/README`, "r\n");
      await jj(["commit", "-m", "readme"], folder, cfg);
      if (!onMain) await jj(["bookmark", "set", "main", "-r", "@-"], folder, cfg);
      await writeFile(`${folder}/.meddle/context.toml`, "[claude]\nallwo = []\n");
      await jj(["commit", "-m", "context"], folder, cfg);
      if (onMain) await jj(["bookmark", "set", "main", "-r", "@-"], folder, cfg);
      return addProjectFromFolder(cfg, db, folder, id, name);
    };
    const bad = await add("bad", true);
    const fine = await add("fine", false);
    expect(await Bun.file(`${bad.replica}/.meddle/context.toml`).exists()).toBe(false);
    const loaded = async (projectId: string) => {
      const view = await client.get(ProjectObject, { id: projectId });
      try {
        return view.contextLoaded.value;
      } finally {
        view.release();
      }
    };
    expect(await loaded(bad.id)).toBe(false);
    expect(await loaded(fine.id)).toBe(true);
  } finally {
    await close();
  }
}, 15_000);

test("a task's bookmarks are listed without waiting for a push holding its replica's lock", async () => {
  const { client, project, close } = await connect();
  try {
    const node = await client.get(NodeObject, {});
    const { manifest } = await node.createTask({ title: "t", projects: [{ id: project.id }] });
    let release = () => {};
    const held = new Promise<void>((res) => { release = res; });
    let locked = () => {};
    const entered = new Promise<void>((res) => { locked = res; });
    const holder = serialised(repoKey(project.replica), async () => { locked(); await held; });
    await entered;
    try {
      const started = Date.now();
      const task = await client.get(TaskObject, { id: manifest.id });
      expect(Date.now() - started).toBeLessThan(1000);
      expect(task.bookmarks.value).toEqual([
        { project: project.id, name: `meddle/task/${manifest.id}/${project.name}`, changeId: expect.stringMatching(/^[k-z]+$/) },
      ]);
      task.release();
    } finally {
      release();
      await holder;
    }
    node.release();
  } finally {
    await close();
  }
}, 15_000);

test("changes come back over the object and follow a turn", async () => {
  const { client, project, cfg, close } = await connect();
  try {
    const node = await client.get(NodeObject, {});
    const { manifest } = await node.createTask({ title: "t", projects: [{ id: project.id }] });
    const task = await client.get(TaskObject, { id: manifest.id });
    // Read once the object is up, not before it.
    expect(await until(task.changes, (list) => list.length > 0)).toEqual([
      { project: project.id, name: project.name, start: "main", conflicted: false, from: manifest.projects[0]!.base[0], changes: [expect.objectContaining({ workingCopy: true, files: 0, empty: true })] },
    ]);
    // What the agent writes in its workspace shows once its turn's end snapshots it and moves the line.
    const workspace = `${paths(cfg).task(manifest.id)}/${manifest.projects[0]!.workspace}`;
    await writeFile(`${workspace}/notes.txt`, "one\ntwo\n");
    await task.prompt({ text: "Reply with the single word ok." });
    const changes = await until(task.changes, (list) => list[0]?.changes[0]?.files === 1);
    expect(changes[0]!.changes).toEqual([expect.objectContaining({ workingCopy: true, files: 1, added: 2, removed: 0, empty: false })]);

    const change = changes[0]!.changes[0]!.change;
    expect(await task.changeDiff({ project: project.id, change })).toContain("+two");
    expect(await task.changeDiff({ project: project.id, change: changes[0]!.changes[0]!.commit, from: changes[0]!.from! })).toContain("notes.txt");
    expect(await task.changeFile({ project: project.id, rev: change, path: "notes.txt" })).toBe("one\ntwo\n");
    expect(await task.changeFile({ project: project.id, rev: `${change}-`, path: "notes.txt" })).toBeNull();
    expect(await task.workspaceFile({ path: `${workspace}/notes.txt` })).toBe("one\ntwo\n");
    // A malformed id reaches the caller with its code.
    expect(await task.changeFile({ project: project.id, rev: "x|y", path: "notes.txt" }).then(() => "", remoteReason)).toStartWith("bad-id:");
    expect(await task.changeDiff({ project: "nope", change }).then(() => "", remoteReason)).toStartWith("project:");
    // An id that is not (or no longer) there: jj's own reason.
    expect(await task.changeDiff({ project: project.id, change: "kkkkkkkkkkkk" }).then(() => "", remoteReason)).toStartWith("jj:");
    task.release();
    node.release();
  } finally {
    await close();
  }
}, 15_000);

test("workspaceFile refuses outside the workspace", async () => {
  const { client, project, home, cfg, close } = await connect();
  try {
    const node = await client.get(NodeObject, {});
    const { manifest } = await node.createTask({ title: "t", projects: [{ id: project.id }] });
    const task = await client.get(TaskObject, { id: manifest.id });
    expect(await task.workspaceFile({ path: `${home}/a/README` }).then(() => "", remoteReason)).toStartWith("outside:");
    // An archived task's changes are not here.
    const inside = `${paths(cfg).task(manifest.id)}/a/README`;
    expect(await task.workspaceFile({ path: inside })).toBe("a\n");
    await task.archive({});
    await until(task.changes, (list) => list.length === 0);
    expect(await task.workspaceFile({ path: inside }).then(() => "", remoteReason)).toStartWith("archived:");
    expect(await task.changeDiff({ project: project.id, change: "abc" }).then(() => "", remoteReason)).toStartWith("archived:");
    task.release();
    node.release();
  } finally {
    await close();
  }
}, 15_000);

/**
 * Logs every jj call `cfg`'s node makes from now on, its end too (`<data>/bin` is first on jj's PATH); with
 * `failOnce`, the first call whose arguments contain it fails instead. Answers the log's lines so far.
 */
async function logJj(cfg: NodeConfig, dir: string, failOnce?: string): Promise<() => Promise<string[]>> {
  const log = `${dir}/jj.log`;
  await writeFile(log, "");
  await mkdir(paths(cfg).bin, { recursive: true });
  const wrapper = `${paths(cfg).bin}/jj`;
  await writeFile(wrapper, [
    "#!/bin/sh",
    `printf 'start %s\\n' "$*" >> '${log}'`,
    ...(failOnce === undefined ? [] : [`case "$*" in *'${failOnce}'*) if [ ! -e '${log}.failed' ]; then : > '${log}.failed'; exit 1; fi;; esac`]),
    `'${Bun.which("jj")}' "$@"`,
    "s=$?",
    `printf 'done %s\\n' "$*" >> '${log}'`,
    "exit $s",
    "",
  ].join("\n"));
  await chmod(wrapper, 0o755);
  return async () => (await Bun.file(log).text()).split("\n");
}

test("a trigger with the task's line where it was does not read its changes again", async () => {
  const { client, project, cfg, db, home, close } = await connect();
  try {
    const node = await client.get(NodeObject, {});
    const { manifest } = await node.createTask({ title: "t", projects: [{ id: project.id }] });
    const task = await client.get(TaskObject, { id: manifest.id });
    await until(task.changes, (list) => list.length > 0);
    expect(getProject(db, project.id)?.defaultBranch).toBe("main");
    const lines = await logJj(cfg, home);
    const line = `meddle/task/${manifest.id}/${project.name}`;

    // A project registration with the line where it was: probed, not read.
    setDefaultBranch(db, project.id, "main");
    for (let i = 0; !(await lines()).some((l) => l.startsWith("done") && l.includes(`exact:"${line}"`)); i++) {
      if (i > 100) throw new Error("the line was not probed");
      await Bun.sleep(50);
    }
    await Bun.sleep(300);
    // Moved: read.
    await jj(["--ignore-working-copy", "bookmark", "set", line, "-r", manifest.projects[0]!.base[0]!, "--allow-backwards"], project.replica, cfg);
    setDefaultBranch(db, project.id, "main");
    await until(task.changes, (list) => list[0]?.changes.length === 0);
    const reads = (await lines()).filter((l) => l.startsWith("start") && l.includes("diff().files()"));
    expect(reads).toHaveLength(1);
    task.release();
    node.release();
  } finally {
    await close();
  }
}, 15_000);

test("a project whose changes failed to read is read again on the next trigger", async () => {
  const { client, project, cfg, db, home, close } = await connect();
  try {
    // The first read of the task's range fails.
    await logJj(cfg, home, "diff().files()");
    const node = await client.get(NodeObject, {});
    const { manifest } = await node.createTask({ title: "t", projects: [{ id: project.id }] });
    const task = await client.get(TaskObject, { id: manifest.id });
    for (let i = 0; !(await Bun.file(`${home}/jj.log.failed`).exists()); i++) {
      if (i > 100) throw new Error("the range was not read");
      await Bun.sleep(50);
    }
    await Bun.sleep(300);
    expect(task.changes.value).toEqual([]);
    // Nothing moved, but the project was left out: read again.
    setDefaultBranch(db, project.id, "main");
    const changes = await until(task.changes, (list) => list.length === 1);
    expect(changes[0]).toMatchObject({ project: project.id, start: "main" });
    task.release();
    node.release();
  } finally {
    await close();
  }
}, 15_000);

test("a project whose re-read fails keeps its changes until a read lands", async () => {
  const { client, project, cfg, db, home, close } = await connect();
  try {
    const node = await client.get(NodeObject, {});
    const { manifest } = await node.createTask({ title: "t", projects: [{ id: project.id }] });
    const task = await client.get(TaskObject, { id: manifest.id });
    const earlier = await until(task.changes, (list) => list.length > 0);
    // The line moves, and the read that follows fails.
    await logJj(cfg, home, "diff().files()");
    const line = `meddle/task/${manifest.id}/${project.name}`;
    await jj(["--ignore-working-copy", "bookmark", "set", line, "-r", manifest.projects[0]!.base[0]!, "--allow-backwards"], project.replica, cfg);
    setDefaultBranch(db, project.id, "main");
    for (let i = 0; !(await Bun.file(`${home}/jj.log.failed`).exists()); i++) {
      if (i > 100) throw new Error("the range was not read");
      await Bun.sleep(50);
    }
    await Bun.sleep(300);
    expect(task.changes.value).toEqual(earlier);
    // The next trigger reads it again, though nothing moved since.
    setDefaultBranch(db, project.id, "main");
    await until(task.changes, (list) => list[0]?.changes.length === 0);
    task.release();
    node.release();
  } finally {
    await close();
  }
}, 15_000);

test("a trigger after the start's bookmark moved off the base names the start again", async () => {
  const { client, project, cfg, db, close } = await connect();
  try {
    const node = await client.get(NodeObject, {});
    const { manifest } = await node.createTask({ title: "t", projects: [{ id: project.id }] });
    const task = await client.get(TaskObject, { id: manifest.id });
    await until(task.changes, (list) => list[0]?.start === "main");
    await jj(["--ignore-working-copy", "bookmark", "delete", "main"], project.replica, cfg);
    setDefaultBranch(db, project.id, "main");
    // No bookmark on the base now: its short change id.
    const changes = await until(task.changes, (list) => list[0]?.start !== "main");
    expect(changes[0]!.start).toMatch(/^[k-z]{8}$/);
    task.release();
    node.release();
  } finally {
    await close();
  }
}, 15_000);

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/** `memoryHead` once `memory` and the memory working copy's parent are both on `change` (`memoryPlacing`'s line). */
async function headAt(cfg: NodeConfig, projectId: string, change: string): Promise<string> {
  const commit = await jj(["--ignore-working-copy", "log", "-r", change, "--no-graph", "-T", "commit_id"], paths(cfg).memory(projectId), cfg);
  return `${commit.trim()} true true`;
}

test("memoryHead follows a dashboard write", async () => {
  const { client, project, cfg, close } = await connect();
  try {
    const view = await client.get(ProjectObject, { id: project.id });
    const before = view.memoryHead.value;
    const { change } = await view.writeMemory({ path: "a.md", text: "x\n", base: null });
    const at = await headAt(cfg, project.id, change);
    expect(at).not.toBe(before);
    expect(await until(view.memoryHead, (head) => head === at)).toBe(at);
    view.release();
  } finally {
    await close();
  }
}, 15_000);

test("memoryEntries and memoryHistory come back over the object", async () => {
  const { client, project, close } = await connect();
  try {
    const view = await client.get(ProjectObject, { id: project.id });
    const text = "---\nname: Tides\ndescription: when the tide turns\ntype: user\n---\nbody\n";
    const first = await view.writeMemory({ path: "tides.md", text, base: null });
    const second = await view.writeMemory({ path: "MEMORY.md", text: "- [Tides](tides.md)\n", base: null });

    const entries = await view.memoryEntries({});
    expect(entries.map((e) => e.path)).toEqual(["MEMORY.md", "tides.md"]);
    expect(entries[1]).toMatchObject({
      path: "tides.md", size: text.length, hash: sha256(text), name: "Tides", description: "when the tide turns", type: "user",
      last: { change: first.change, kind: "dashboard", node: null, task: null, description: "memory: dashboard", files: ["tides.md"], removed: 0 },
    });

    const history = await view.memoryHistory({ limit: 10 });
    expect(history.slice(0, 2).map((c) => c.change)).toEqual([second.change, first.change]);
    expect(history[0]).toMatchObject({ kind: "dashboard", files: ["MEMORY.md"], added: 1, removed: 0 });
    expect(history[0]!.at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    // The limit is clamped to 1..200.
    expect(await view.memoryHistory({ limit: 0 })).toHaveLength(1);
    expect((await view.memoryHistory({ limit: 1, before: second.change })).map((c) => c.change)).toEqual([first.change]);
    expect((await view.memoryHistory({ limit: 10, path: "tides.md" })).map((c) => c.change)).toEqual([first.change]);

    expect(await view.memoryFile({ path: "tides.md" })).toBe(text);
    expect(await view.memoryFile({ path: "tides.md", change: first.change })).toBe(text);
    expect(await view.memoryFile({ path: "tides.md", change: `${first.change}-` })).toBeNull();
    expect(await view.memoryDiff({ change: first.change })).toContain("+name: Tides");
    // A read refuses a path that is not a memory file.
    const refused = await view.memoryFile({ path: "../x.md" }).then(() => "", remoteReason);
    expect(refused).toStartWith("path:");
    view.release();
  } finally {
    await close();
  }
}, 15_000);

test("a changed base reaches the caller as changed:, and a delete takes the file out", async () => {
  const { client, project, cfg, close } = await connect();
  try {
    const view = await client.get(ProjectObject, { id: project.id });
    await view.writeMemory({ path: "a.md", text: "x\n", base: null });
    // As the dashboard reads it: the reason, without chord's own code.
    const refused = await view.writeMemory({ path: "a.md", text: "z\n", base: sha256("y\n") }).then(() => "", remoteReason);
    expect(refused).toStartWith("changed:");
    expect(await view.memoryFile({ path: "a.md" })).toBe("x\n");

    const { change } = await view.deleteMemory({ path: "a.md", base: sha256("x\n") });
    expect(await view.memoryFile({ path: "a.md" })).toBeNull();
    expect((await view.memoryEntries({})).map((e) => e.path)).not.toContain("a.md");
    const at = await headAt(cfg, project.id, change);
    expect(await until(view.memoryHead, (head) => head === at)).toBe(at);
    view.release();
  } finally {
    await close();
  }
}, 15_000);

test("a peer's memory reaches this node's disk, and memoryHead says where it is", async () => {
  const { A, B, close } = await twoPoolNodes({ nodes: [{ scopeSync: true }, { scopeSync: true }] });
  const { client, close: closeClient } = linkClient(A.host);
  try {
    await peerReady(B, A);
    const id = A.project.id;
    await ensureServiceRepo({ cfg: B.cfg, db: B.db, pool: B.pool }, id);
    const memA = paths(A.cfg).memory(id);
    const memB = paths(B.cfg).memory(id);
    const view = await client.get(ProjectObject, { id });
    await view.writeMemory({ path: "MEMORY.md", text: "- base\n", base: null });
    const before = view.memoryHead.value;

    await writeFile(`${memB}/NOTES.md`, "- from b\n");
    // A's working copy takes B's head, and `memoryHead` says where it is.
    for (const end = Date.now() + 20_000; !(await Bun.file(`${memA}/NOTES.md`).exists());) {
      if (Date.now() > end) throw new Error("NOTES.md never reached A");
      await Bun.sleep(50);
    }
    const head = (await jj(["--ignore-working-copy", "log", "-r", "memory", "--no-graph", "-T", "change_id"], memA, A.cfg)).trim();
    const at = await headAt(A.cfg, id, head);
    expect(await until(view.memoryHead, (h) => h === at)).toBe(at);
    expect(at).not.toBe(before);
    expect(await Bun.file(`${memA}/NOTES.md`).text()).toBe("- from b\n");
    expect((await view.memoryEntries({})).map((e) => e.path)).toEqual(["MEMORY.md", "NOTES.md"]);
    view.release();
  } finally {
    await closeClient();
    await close();
  }
}, 30_000);

test("while an update awaits confirmation, a project's memory is not written, and still reads", async () => {
  let held: string | null = null;
  const node = await startPoolNode(undefined, {}, { inputHold: () => held });
  const { client, close } = linkClient(node.host);
  try {
    const view = await client.get(ProjectObject, { id: node.project.id });
    held = "update in progress";
    const refusal = (p: Promise<unknown>) => p.then(() => "", (err: unknown) => (err as Error).message);
    expect(await refusal(view.writeMemory({ path: "a.md", text: "x\n", base: null }))).toContain("update in progress");
    expect(await refusal(view.deleteMemory({ path: "a.md", base: null }))).toContain("update in progress");
    expect(await view.memoryEntries({})).toEqual([]);
    held = null;
    await view.writeMemory({ path: "a.md", text: "x\n", base: null });
    expect((await view.memoryEntries({})).map((e) => e.path)).toEqual(["a.md"]);
    view.release();
  } finally {
    await close();
    await node.close();
  }
}, 15_000);

// ─── the merge train's notices, and its state and calls on the project ───

async function waitFor(what: string, cond: () => boolean | Promise<boolean>, ms = 60_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(50);
  }
}

/** The task's workspace of its (one) project on node `n`. */
function workspaceOf(n: GitPoolNode, taskId: string): string {
  const manifest = JSON.parse(getTask(n.db, taskId)!.manifest) as TaskManifest;
  return join(paths(n.cfg).task(taskId), manifest.projects[0]!.workspace);
}

/**
 * A task of project `P` on node `on` titled `Add <file>`, whose work adds `file`: committed with a description (its tip
 * the commit), or with `undescribed` left in its working copy; built on `onTopOf` (a commit) rather than on main. Its
 * lines are written, as a turn end would.
 */
async function taskWithWork(on: GitPoolNode, P: string, file: string, options: { undescribed?: boolean; onTopOf?: string } = {}) {
  const m = await createTask(on, { title: `Add ${file}`, projectIds: [P] });
  const ws = workspaceOf(on, m.id);
  if (options.onTopOf !== undefined) await jj(["new", options.onTopOf], ws, on.cfg);
  await Bun.write(join(ws, file), `${file}\n`);
  if (options.undescribed === true) await jj(["status"], ws, on.cfg);
  else await jj(["commit", "-m", `Add ${file}`], ws, on.cfg);
  await on.runner.writeTaskLines(m.id);
  const tip = await commitOf(ws, options.undescribed === true ? "@" : "@-", on.cfg);
  return { id: m.id, ws, tip };
}

/** Project `P`'s held-back entries in node `n`'s `trains` table, by task. */
function heldOf(n: GitPoolNode, P: string): Record<string, string> {
  const row = n.db.query<{ held: string }, [string]>("SELECT held FROM trains WHERE project = ?").get(P);
  return row === null ? {} : (JSON.parse(row.held) as Record<string, string>);
}

/**
 * Runs `trigger` (Resume, say) and waits for the round it starts to end: its row shows a step, then none. Waits first
 * for any round under way to end, so the round waited for is the one `trigger` started.
 */
async function roundAfter(n: GitPoolNode, P: string, trigger: () => void): Promise<void> {
  const live = async () => (await n.harness.harness.inspect(BACKGROUND_CONTEXT)).tasks.filter((t) => t.record.kind === "meddle.train");
  await waitFor("rounds under way to end", async () => (await live()).length === 0);
  const ended = new Promise<void>((resolve) => {
    let started = false;
    const stop = trainUpdates.subscribe((projectId) => {
      if (projectId !== P) return;
      if (trainState(n.db, P).round !== null) started = true;
      else if (started) {
        stop();
        resolve();
      }
    });
  });
  trigger();
  await ended;
}

/** A node of `poolNodes` (`extraEnv`: for its turns' stand-in) with a client host linked to it. */
async function trainNode(extraEnv: Record<string, string> = {}) {
  const { nodes, close: closeNodes } = await poolNodes(1, { extraEnv });
  const n = nodes[0]!;
  const { client, close: closeClient } = linkClient(n.host);
  return {
    n, client, P: n.project.id,
    async close() {
      await closeClient();
      await closeNodes();
    },
  };
}

const trainNotes = (notes: Notification[]) => notes.filter((x) => x.kind === "train").map(({ taskId, text, action }) => ({ taskId, text, action }));

test("leaving the train raises a train notice, and what the user did to leave raises none", async () => {
  const { n, client, P, close } = await trainNode();
  try {
    const node = await client.get(NodeObject, {});
    const user = await taskWithWork(n, P, "u.txt");
    const leaver = await taskWithWork(n, P, "l.txt", { undescribed: true });
    // Its agent declines the describe turn, which takes it off its queue on its holder as the decline is logged.
    n.hooks.trainTurn = async (taskId, kind) => {
      if (kind !== "describe") return undefined;
      await n.runner.unqueue(taskId, "main already has this");
      return { kind: "declined", reason: "main already has this" };
    };
    // The train is held while the user queues and unqueues, so no round runs meanwhile.
    pauseTrain(n.db, P, "the test queues first");
    for (const reason of [UNQUEUED_BY_USER, UNQUEUED_BY_INPUT, UNQUEUED_ARCHIVED]) {
      await n.runner.accept(user.id);
      expect(n.runner.queue(user.id)).not.toBeNull();
      await n.runner.unqueue(user.id, reason);
      expect(n.runner.queue(user.id)).toBeNull();
    }
    await n.runner.accept(leaver.id);
    pauseTrain(n.db, P, null);

    const notes = await until(node.notifications, (ns) => trainNotes(ns).length > 0);
    // Only the decline is told: the unqueues before it, as the user's, said nothing.
    expect(trainNotes(notes)).toEqual([{ taskId: leaver.id, text: "Add l.txt left the queue: main already has this", action: "accept" }]);
    expect(n.runner.queue(leaver.id)).toBeNull();
    node.release();
  } finally {
    await close();
  }
}, 180_000);

test("a task that sits out raises a notice with Retry, and again each time it sits out anew after a Retry", async () => {
  const { n, client, P, close } = await trainNode();
  try {
    const node = await client.get(NodeObject, {});
    const project = await client.get(ProjectObject, { id: P });
    const describes: string[] = [];
    // Its first two describe turns fail; the next describes its work, as the agent would.
    n.hooks.trainTurn = async (taskId, kind, text) => {
      if (kind !== "describe") return undefined;
      describes.push(text);
      if (describes.length <= 2) return { kind: "failed", reason: "the agent gave up" };
      const ws = workspaceOf(n, taskId);
      await jj(["describe", "-m", "Add x"], ws, n.cfg);
      await n.runner.writeTaskLines(taskId);
      return { kind: "done", tests: ["bun test"] };
    };
    const t = await taskWithWork(n, P, "x.txt", { undescribed: true });
    await n.runner.accept(t.id);

    const notes = await until(node.notifications, (ns) => trainNotes(ns).length > 0);
    expect(trainNotes(notes)).toEqual([{ taskId: t.id, text: "Add x.txt is blocked: its describe turn failed: the agent gave up", action: "retry" }]);
    expect(project.train.value.queued).toEqual([{ taskId: t.id, state: "sitting out", reason: "its describe turn failed: the agent gave up" }]);

    // Retry clears the entry; it sits out again, and that is a new condition: told again, the first still showing.
    await project.retry({ taskId: t.id });
    const again = await until(node.notifications, (ns) => trainNotes(ns).length === 2);
    expect(trainNotes(again).map((x) => x.text)).toEqual(Array(2).fill("Add x.txt is blocked: its describe turn failed: the agent gave up"));

    await project.retry({ taskId: t.id });
    await until(project.train, (s) => s.queued.length === 0);
    expect(describes).toHaveLength(3);
    await waitFor("the landed task archived", () => getTask(n.db, t.id)?.state === "archived");
    // Nothing more was told: the task is a normal task again.
    expect(trainNotes(node.notifications.value)).toHaveLength(2);
    project.release();
    node.release();
  } finally {
    await close();
  }
}, 180_000);

test("a task held back for work that isn't queued raises its notice once, until its entry clears and the condition returns", async () => {
  const { n, client, P, close } = await trainNode();
  const heard: string[] = [];
  const stop = trainNotices.subscribe((notice) => heard.push(notice.text));
  const TEXT = "Add b.txt includes work from Add a.txt, which isn't queued";
  try {
    const node = await client.get(NodeObject, {});
    const other = await taskWithWork(n, P, "a.txt");
    // Built on the other task's work, which is not queued.
    const mine = await taskWithWork(n, P, "b.txt", { onTopOf: other.tip });
    await n.runner.accept(mine.id);

    const notes = await until(node.notifications, (ns) => trainNotes(ns).length > 0);
    expect(trainNotes(notes)).toEqual([{ taskId: mine.id, text: TEXT, action: undefined }]);
    expect(notes.find((x) => x.kind === "train")).not.toHaveProperty("action");
    expect(heldOf(n, P)).toEqual({ [mine.id]: TEXT });

    // The next round holds it back again, the entry standing: nothing more is told.
    await roundAfter(n, P, () => { pauseTrain(n.db, P, "again"); pauseTrain(n.db, P, null); });
    expect(heldOf(n, P)).toEqual({ [mine.id]: TEXT });
    expect(trainNotes(node.notifications.value)).toHaveLength(1);

    // Dismissed, it stays away while it stays held back.
    await node.dismiss({ id: node.notifications.value.find((x) => x.kind === "train")!.id });
    await roundAfter(n, P, () => { pauseTrain(n.db, P, "once more"); pauseTrain(n.db, P, null); });
    expect(heldOf(n, P)).toEqual({ [mine.id]: TEXT });
    expect(trainNotes(node.notifications.value)).toEqual([]);
    expect(heard).toEqual([TEXT]);

    // It leaves the train, which clears its entry; queued again, it is held back anew: a new condition, told.
    await n.runner.unqueue(mine.id, UNQUEUED_BY_USER);
    await waitFor("its entry to clear", () => Object.keys(heldOf(n, P)).length === 0);
    await n.runner.accept(mine.id);
    expect(trainNotes(await until(node.notifications, (ns) => trainNotes(ns).length === 1))).toEqual([{ taskId: mine.id, text: TEXT, action: undefined }]);
    expect(heard).toEqual([TEXT, TEXT]);
    node.release();
  } finally {
    stop();
    await close();
  }
}, 180_000);

test("a held-back task whose entry clears while it stays queued is told again when it is held back again", async () => {
  // Turns of tasks stall, so the other task can be busy.
  const { n, client, P, close } = await trainNode({ MEDDLE_FIXTURE_STALL: "1" });
  const TEXT = "Add b.txt includes work from Add a.txt, which isn't queued";
  try {
    const node = await client.get(NodeObject, {});
    const other = await taskWithWork(n, P, "a.txt");
    const mine = await taskWithWork(n, P, "b.txt", { onTopOf: other.tip });
    await n.runner.accept(mine.id);
    // Its work is ready as it is: as its agent's prepare turn would have, it names its tests.
    saveTrainTests(n.db, P, mine.id, mine.tip, ["bun test"]);
    await until(node.notifications, (ns) => trainNotes(ns).some((x) => x.text === TEXT));
    expect(heldOf(n, P)).toEqual({ [mine.id]: TEXT });

    // The other task, busy with a turn, is queued: this one waits for it, no longer held back, and its entry goes.
    await n.runner.prompt(other.id, "keep going");
    await waitFor("the other task's turn", () => n.runner.state(other.id) === "running");
    await n.runner.accept(other.id);
    await waitFor("its entry to clear", () => Object.keys(heldOf(n, P)).length === 0);
    expect(trainState(n.db, P).queued.find((q) => q.taskId === mine.id)).toEqual({ taskId: mine.id, state: "queued", reason: null });

    // The other task leaves the train, and this one, still queued, is held back anew: told again.
    await n.runner.unqueue(other.id, UNQUEUED_BY_USER);
    await waitFor("it to be held back again", () => heldOf(n, P)[mine.id] === TEXT);
    const notes = await until(node.notifications, (ns) => trainNotes(ns).length === 2);
    expect(trainNotes(notes).map((x) => x.text)).toEqual([TEXT, TEXT]);
    await n.runner.interrupt(other.id);
    node.release();
  } finally {
    await close();
  }
}, 180_000);

test("the project serves the train state and pauses", async () => {
  const { n, client, P, close } = await trainNode();
  try {
    const project = await client.get(ProjectObject, { id: P });
    expect(project.train.value).toEqual({ paused: null, round: null, queued: [] });

    await project.pause({ reason: "pushing to main" });
    expect((await until(project.train, (s) => s.paused !== null)).paused).toBe("pushing to main");
    // A pause without a reason says whose it is.
    await project.pause({});
    expect((await until(project.train, (s) => s.paused === "you paused it")).paused).toBe("you paused it");

    const t = await taskWithWork(n, P, "x.txt");
    await n.runner.accept(t.id);
    // Its work is ready as it is: as its agent's prepare turn would have, it names its tests.
    saveTrainTests(n.db, P, t.id, t.tip, ["bun test"]);
    // Queued, and held: no round starts while it is paused.
    expect(await until(project.train, (s) => s.queued.length === 1)).toEqual({
      paused: "you paused it", round: null, queued: [{ taskId: t.id, state: "queued", reason: null }],
    });
    await Bun.sleep(500);
    expect(getTask(n.db, t.id)?.state).not.toBe("archived");
    expect(project.train.value).toEqual(trainState(n.db, P));

    await project.resume({});
    // The round lands it, and the queue is empty again.
    await until(project.train, (s) => s.paused === null && s.queued.length === 0);
    expect(await defaultBranchCommit({ cfg: n.cfg, db: n.db, selfId: n.id }, getProject(n.db, P)!)).toBe(t.tip);
    project.release();
  } finally {
    await close();
  }
}, 180_000);

test("a node that does not run the project's train serves it as empty and refuses its calls", async () => {
  const { A, B, close } = await twoPoolNodes();
  const { client, close: closeClient } = linkClient(B.host);
  try {
    await peerReady(B, A);
    const P = A.project.id;
    // B holds a replica of A's project.
    await ensureServiceRepo({ cfg: B.cfg, db: B.db, pool: B.pool }, P);
    expect(getProject(B.db, P)?.home).toBe(A.id);
    // A's train is paused, and has a task queued.
    pauseTrain(A.db, P, "held on A");
    const t = await taskWithWork(A, P, "x.txt");
    await A.runner.accept(t.id);
    expect(trainState(A.db, P).queued).toHaveLength(1);

    const view = await client.get(ProjectObject, { id: P });
    expect(view.train.value).toEqual({ paused: null, round: null, queued: [] });
    const refusal = (p: Promise<unknown>) => p.then(() => "", (err: unknown) => remoteReason(err));
    expect(await refusal(view.pause({ reason: "no" }))).toStartWith("not-home:");
    expect(await refusal(view.resume({}))).toStartWith("not-home:");
    expect(await refusal(view.retry({ taskId: t.id }))).toStartWith("not-home:");
    // Nothing was written here, and A's train is as it was.
    expect(B.db.query("SELECT project FROM trains WHERE project = ?").all(P)).toEqual([]);
    expect(trainState(A.db, P).paused).toBe("held on A");
    view.release();
  } finally {
    await closeClient();
    await close();
  }
}, 60_000);

test("while an update awaits confirmation, the train is not paused, resumed or retried, and still reads", async () => {
  let held: string | null = null;
  const node = await startPoolNode(undefined, {}, { inputHold: () => held });
  const { client, close } = linkClient(node.host);
  try {
    const view = await client.get(ProjectObject, { id: node.project.id });
    held = "update in progress";
    const refusal = (p: Promise<unknown>) => p.then(() => "", (err: unknown) => (err as Error).message);
    expect(await refusal(view.pause({}))).toContain("update in progress");
    expect(await refusal(view.resume({}))).toContain("update in progress");
    expect(await refusal(view.retry({ taskId: "t" }))).toContain("update in progress");
    expect(view.train.value.paused).toBeNull();
    held = null;
    await view.pause({ reason: "now" });
    expect((await until(view.train, (s) => s.paused === "now")).paused).toBe("now");
    view.release();
  } finally {
    await close();
    await node.close();
  }
}, 15_000);
