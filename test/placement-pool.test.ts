// test/placement-pool.test.ts — a new task is placed on a node of the pool and created there.
import { loadConfig } from "../src/config";
import { test, expect } from "bun:test";
import { createHost, memoryLinkPair, type Subscribable } from "@earendil-works/chord";
import { NodeObject, PeerObject } from "../src/state/contracts";
import { servePeer } from "../src/state/host";
import { listEvents } from "../src/store/events";
import { getTask, getTaskSettings, listTasks } from "../src/store/records";
import { openDb } from "../src/store/db";
import { listLineRows } from "../src/pool/rows";
import type { NodeSummary } from "../src/pool/store";
import { linkClient, peerReady, storedShot, twoPoolNodes, type GitPoolNode } from "./pool-helpers";
import { createTask } from "./helpers";

async function eventually(cond: () => boolean, what: () => string, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting: ${what()}`);
    await Bun.sleep(10);
  }
}

/** Waits until `viewer`'s roster has `of`'s summary listing project `projectId`. */
function knowsProject(viewer: GitPoolNode, of: GitPoolNode, projectId: string): Promise<void> {
  return eventually(
    () => viewer.store.row(of.id)?.summary?.projects.some((p) => p.id === projectId) === true,
    () => `${viewer.id.slice(0, 6)} to hear of ${of.id.slice(0, 6)}'s project: ${JSON.stringify(viewer.store.row(of.id)?.summary)}`,
  );
}

test("auto places a task on its project's home and creates it there; here keeps it on this node", async () => {
  const { A, B, close } = await twoPoolNodes();
  const linked = linkClient(A.host);
  try {
    await peerReady(A, B);
    await peerReady(B, A);
    await knowsProject(A, B, B.project.id);
    const nodeA = await linked.client.get(NodeObject, {});
    try {
      const auto = await nodeA.createTask({ title: "t", projects: [{ id: B.project.id }], node: null });
      expect(auto.nodeId).toBe(B.id);
      expect(getTask(B.db, auto.manifest.id)?.title).toBe("t");
      expect(getTask(A.db, auto.manifest.id)).toBeNull();
      // B's own NodeObject lists it, and the pool hears of it.
      await eventually(() => A.store.row(B.id)?.summary?.taskCount === 1, () => "A to see B's new task");

      const absent = await nodeA.createTask({ title: "u", projects: [{ id: B.project.id }] });
      expect(absent.nodeId).toBe(B.id);

      const here = await nodeA.createTask({ title: "h", projects: [{ id: B.project.id }], node: "here" });
      expect(here.nodeId).toBe(A.id);
      expect(getTask(A.db, here.manifest.id)?.title).toBe("h");
      expect(getTask(B.db, here.manifest.id)).toBeNull();

      const named = await nodeA.createTask({ title: "n", projects: [{ id: A.project.id }], node: B.id });
      expect(named.nodeId).toBe(B.id);
      expect(getTask(B.db, named.manifest.id)?.title).toBe("n");
    } finally {
      nodeA.release();
    }
  } finally {
    await linked.close();
    await close();
  }
}, 60_000);

test("a home at its running limit is passed over for a node with room", async () => {
  // B allows one running task, and its one task's turn stalls before its result.
  const { A, B, close } = await twoPoolNodes({ nodes: [{}, { extraEnv: { MEDDLE_MAX_RUNNING: "1", MEDDLE_FIXTURE_STALL: "1" } }] });
  const linked = linkClient(A.host);
  try {
    await peerReady(A, B);
    await peerReady(B, A);
    await knowsProject(A, B, B.project.id);
    await eventually(() => A.store.row(B.id)?.summary?.limit === 1, () => `A to hear B's limit: ${JSON.stringify(A.store.row(B.id)?.summary)}`);
    const busy = await createTask(B, { title: "busy", projectIds: [B.project.id] });
    await B.runner.prompt(busy.id, "Reply with the single word ok.");
    await eventually(() => A.store.row(B.id)?.summary?.running === 1, () => `A to see B running: ${JSON.stringify(A.store.row(B.id)?.summary)}`);

    const nodeA = await linked.client.get(NodeObject, {});
    try {
      const placed = await nodeA.createTask({ title: "t", projects: [{ id: B.project.id }], node: null });
      expect(placed.nodeId).toBe(A.id);
      expect(getTask(A.db, placed.manifest.id)?.title).toBe("t");
    } finally {
      nodeA.release();
    }
  } finally {
    await linked.close();
    await close();
  }
}, 60_000);

test("a prompt given with the task runs as its first turn on the node chosen", async () => {
  const { A, B, close } = await twoPoolNodes();
  const linked = linkClient(A.host);
  try {
    await peerReady(A, B);
    await peerReady(B, A);
    await knowsProject(A, B, B.project.id);
    const nodeA = await linked.client.get(NodeObject, {});
    try {
      const created = await nodeA.createTask({ title: "t", projects: [{ id: B.project.id }], node: null, prompt: "Reply with the single word ok." });
      expect(created.nodeId).toBe(B.id);
      const id = created.manifest.id;
      const messages = () => listEvents(B.db, id).map((e) => e.message as any);
      await eventually(() => messages().some((m) => m.type === "result"), () => `B's turn: ${JSON.stringify(messages().map((m) => m.subtype ?? m.type))}`, 20_000);
      const prompts = messages().filter((m) => m.type === "user" && typeof m.message?.content === "string").map((m) => m.message.content);
      expect(prompts).toEqual(["Reply with the single word ok."]);
      expect(messages().find((m) => m.type === "result")?.subtype).toBe("success");
      expect(listEvents(A.db, id)).toEqual([]);
      expect(getTask(B.db, id)?.title).toBe("t");

      // Untitled: made with a made-up name, which B replaces with Haiku's title (the stand-in's reply, `ok`).
      const untitled = await nodeA.createTask({ projects: [{ id: B.project.id }], node: B.id, prompt: "Reply with the single word ok." });
      expect(untitled.manifest.title).toMatch(/^[a-z]+ [a-z]+ [a-z]+$/);
      const titleOnB = () => getTask(B.db, untitled.manifest.id)?.title;
      await eventually(() => titleOnB() === "ok", () => `Haiku's title on B, not ${titleOnB()}`, 20_000);
    } finally {
      nodeA.release();
    }
  } finally {
    await linked.close();
    await close();
  }
}, 60_000);

test("a new task with attachments is not placed on a node that takes none, nor created on one named", async () => {
  const { A, B, close } = await twoPoolNodes();
  const linked = linkClient(A.host);
  try {
    await peerReady(A, B);
    await peerReady(B, A);
    await knowsProject(A, B, B.project.id);
    const row = A.store.row(B.id)!;
    // What A last heard of B, dated later than anything B sends meanwhile: an older meddle's summary, or B's own.
    const heard = (summary: Omit<NodeSummary, "attachments">) => A.store.seen(B.id, "9999-01-01T00:00:00.000Z", summary as NodeSummary, row.lastAddr);
    const { attachments: _, ...older } = { ...row.summary!, hostname: "older-b" };
    heard(older);
    const shot = await storedShot(A);
    const userMessages = (node: GitPoolNode, id: string) => listEvents(node.db, id).map((e) => e.message as any).filter((m) => m.type === "user");
    const resulted = (node: GitPoolNode, id: string) => listEvents(node.db, id).some((e) => (e.message as any).type === "result");
    const nodeA = await linked.client.get(NodeObject, {});
    try {
      // B, the project's home, is where placement would put it; it takes no attachments, so A takes the task.
      const placed = await nodeA.createTask({ title: "t", projects: [{ id: B.project.id }], node: null, prompt: "look", attachments: [shot] });
      expect(placed.nodeId).toBe(A.id);
      await eventually(() => resulted(A, placed.manifest.id), () => "A's turn", 20_000);
      expect(userMessages(A, placed.manifest.id)).toMatchObject([{ message: { content: "look" }, attachments: [shot] }]);

      // Named, it is refused before anything is written.
      const rows = listLineRows(A.db, B.project.id).length;
      await expect(nodeA.createTask({ title: "n", projects: [{ id: B.project.id }], node: B.id, prompt: "look", attachments: [shot] }))
        .rejects.toThrow("older-b runs a meddle that takes no attachments");
      expect(listLineRows(A.db, B.project.id)).toHaveLength(rows);
      expect(listTasks(B.db)).toEqual([]);

      // B saying it takes them, the task goes to B, which fetches the file from A for its first turn.
      heard(row.summary!);
      const there = await nodeA.createTask({ title: "u", projects: [{ id: B.project.id }], node: null, prompt: "look", attachments: [shot] });
      expect(there.nodeId).toBe(B.id);
      await eventually(() => resulted(B, there.manifest.id), () => "B's turn", 20_000);
      expect(userMessages(B, there.manifest.id)).toMatchObject([{ message: { content: "look" }, attachments: [shot] }]);
      expect(await B.runner.blobs.store.has(shot.hash)).toBe(true);
    } finally {
      nodeA.release();
    }
  } finally {
    await linked.close();
    await close();
  }
}, 60_000);

test("a new task's permission mode is its first turn's, here and on a peer; not placed on, nor created on, a node that would drop it", async () => {
  const { A, B, close } = await twoPoolNodes();
  const linked = linkClient(A.host);
  try {
    await peerReady(A, B);
    await peerReady(B, A);
    await knowsProject(A, B, B.project.id);
    const row = A.store.row(B.id)!;
    const heard = (summary: Omit<NodeSummary, "createPermissionMode">) => A.store.seen(B.id, "9999-01-01T00:00:00.000Z", summary as NodeSummary, row.lastAddr);
    const { createPermissionMode: _, ...older } = { ...row.summary!, hostname: "older-b" };
    heard(older);
    expect(A.runner.noPermissionModeOn(B.id)).toBe("older-b runs an older meddle");
    // The mode each first turn's Claude Code is started with.
    const modes = new Map<string, string | undefined>();
    for (const n of [A, B]) n.hooks.engineInput = (id, input) => { if (!modes.has(id)) modes.set(id, input.permissionMode); };
    const resulted = (node: GitPoolNode, id: string) => listEvents(node.db, id).some((e) => (e.message as any).type === "result");
    const nodeA = await linked.client.get(NodeObject, {});
    try {
      // B, the project's home, is where placement would put it; it would drop the mode, so A takes the task.
      const placed = await nodeA.createTask({ title: "t", projects: [{ id: B.project.id }], node: null, prompt: "look", permissionMode: "plan" });
      expect(placed.nodeId).toBe(A.id);
      await eventually(() => resulted(A, placed.manifest.id), () => "A's turn", 20_000);
      expect(modes.get(placed.manifest.id)).toBe("plan");
      expect(getTaskSettings(A.db, placed.manifest.id).permissionMode).toBe("plan");

      // Named, it is refused before anything is written.
      const rows = listLineRows(A.db, B.project.id).length;
      await expect(nodeA.createTask({ title: "n", projects: [{ id: B.project.id }], node: B.id, prompt: "look", permissionMode: "plan" }))
        .rejects.toThrow("older-b runs an older meddle");
      expect(listLineRows(A.db, B.project.id)).toHaveLength(rows);
      expect(listTasks(B.db)).toEqual([]);

      // B saying it takes one, the task goes to B, whose first turn starts in it.
      heard(row.summary!);
      const there = await nodeA.createTask({ title: "u", projects: [{ id: B.project.id }], node: null, prompt: "look", permissionMode: "acceptEdits" });
      expect(there.nodeId).toBe(B.id);
      await eventually(() => resulted(B, there.manifest.id), () => "B's turn", 20_000);
      expect(modes.get(there.manifest.id)).toBe("acceptEdits");
      expect(getTaskSettings(B.db, there.manifest.id).permissionMode).toBe("acceptEdits");
    } finally {
      nodeA.release();
    }
  } finally {
    await linked.close();
    await close();
  }
}, 60_000);

test("a new task's model and effort take what defaults.model and defaults.effort take; anything else is refused before anything is written", async () => {
  const { A, B, close } = await twoPoolNodes();
  const linked = linkClient(A.host);
  try {
    await peerReady(A, B);
    const nodeA = await linked.client.get(NodeObject, {});
    try {
      const rows = listLineRows(A.db, A.project.id).length;
      for (const [turn, error] of [
        [{ effort: "huge" }, "effort must be one of low, medium, high, xhigh, max"],
        [{ model: "" }, "model must not be empty"],
        [{ model: "a\u0007b" }, "model must be at most 4096 characters with no control characters"],
      ] as const) {
        for (const node of ["here", B.id] as const) {
          await expect(nodeA.createTask({ title: "t", projects: [{ id: A.project.id }], node, ...turn })).rejects.toThrow(error);
        }
      }
      expect(listTasks(A.db)).toEqual([]);
      expect(listTasks(B.db)).toEqual([]);
      expect(listLineRows(A.db, A.project.id)).toHaveLength(rows);

      const ok = await nodeA.createTask({ title: "t", projects: [{ id: A.project.id }], node: B.id, model: "claude-sonnet-5-5", effort: "xhigh" });
      expect(getTaskSettings(B.db, ok.manifest.id)).toEqual({ model: "claude-sonnet-5-5", effort: "xhigh" });
    } finally {
      nodeA.release();
    }
  } finally {
    await linked.close();
    await close();
  }
}, 60_000);

test("PeerObject.createTaskAt (and the train's calls) refuses a peer that is not a member, before creating anything", async () => {
  const db = openDb(":memory:");
  const created: unknown[] = [];
  const never: Subscribable<null> = { subscribe: () => () => {} };
  const host = createHost({ name: "node", self: "node" });
  servePeer(host, {
    cfg: loadConfig({}),
    db,
    selfId: "self",
    claudeCodeVersion: "2.0.0",
    hostsTasks: async () => true,
    changes: never,
    isMember: () => false,
    runner: {
      receiveTask: async () => ({ ok: false, reason: "no" }),
      activateTask: async () => ({ ok: false }),
      abandonTask: async () => {},
      create: async (input) => { created.push(input); throw new Error("not reached"); },
      prompt: async () => { created.push("prompt"); return "turn" as const; },
      nameFromPrompt: async () => {},
      setModel: async () => {},
      setEffort: async () => {},
      setPermissionMode: async () => {},
      trainTurn: async () => { created.push("trainTurn"); return { kind: "done" as const }; },
      trainStatus: async () => { created.push("trainStatus"); return []; },
      abandonLeftovers: async () => { created.push("abandonLeftovers"); },
      unqueue: async () => { created.push("unqueue"); },
      discardMergeTask: async () => { created.push("discardMergeTask"); },
      listLive: () => { created.push("listLive"); return []; },
      message: async () => { created.push("message"); return "waking" as const; },
    },
  });
  const [down, up] = memoryLinkPair();
  host.accept(down, { principal: `peer:${"f".repeat(64)}`, kind: "client" });
  const client = createHost({ name: "peer", self: "peer", kind: "client", upstream: { link: up, principal: "node" } });
  try {
    const peer = await client.get(PeerObject, {});
    if (peer.variant !== "peer") throw new Error("expected the peer variant");
    let refusal: unknown = null;
    await peer.createTaskAt({ title: "t", taskId: "0123456789ab", starts: [{ projectId: "p", mode: "child", commit: "1".repeat(40), base: ["1".repeat(40)] }], prompt: "hi" })
      .catch((err: unknown) => { refusal = err; });
    expect(refusal).toMatchObject({ code: "forbidden" });
    expect(created).toEqual([]);
    refusal = null;
    await peer.trainTurn({ taskId: "0123456789ab", kind: "describe", text: "hi" }).catch((err: unknown) => { refusal = err; });
    expect(refusal).toMatchObject({ code: "forbidden" });
    const taskId = "0123456789ab";
    for (const call of [
      () => peer.trainTasks({ taskIds: [taskId] }),
      () => peer.abandonLeftovers({ taskId, commits: ["1".repeat(40)] }),
      () => peer.unqueueTask({ taskId, reason: "r" }),
      () => peer.discardTask({ taskId }),
      () => peer.tasks({}),
      () => peer.message({ to: taskId, from: { taskId: "111111111111", nodeId: "n", title: "t" }, text: "hi" }),
    ]) {
      refusal = null;
      await call().catch((err: unknown) => { refusal = err; });
      expect(refusal).toMatchObject({ code: "forbidden" });
    }
    expect(created).toEqual([]);
    peer.release();
  } finally {
    await client.close();
    await host.close();
  }
});

test("with the home unreachable, placement picks a node holding a replica, which starts the task from the default branch as its rows have it", async () => {
  const { writeFile } = await import("node:fs/promises");
  const { jj } = await import("../src/jj");
  const { paths } = await import("../src/config");
  const { writeBranchRow } = await import("../src/pool/rows");
  const { A, B, close } = await twoPoolNodes();
  const linked = linkClient(B.host);
  try {
    // A is the home of its project, whose default branch `main` A moved on (its row too).
    const repo = A.project.replica;
    await jj(["new", "main"], repo, A.cfg);
    await writeFile(`${repo}/README`, "hello\n");
    await jj(["commit", "-m", "hello"], repo, A.cfg);
    await jj(["bookmark", "set", "main", "-r", "@-"], repo, A.cfg);
    const main = (await jj(["log", "-r", "main", "--no-graph", "-T", "commit_id"], repo, A.cfg)).trim();
    writeBranchRow(A.db, A.id, { project: A.project.id, branch: "main", commit: main, drops: [] });
    await peerReady(B, A);
    const nodeB = await linked.client.get(NodeObject, {});
    try {
      // B catches up on `main`'s rows and commit as it creates a first task from it.
      const first = await nodeB.createTask({ title: "first", projects: [{ id: A.project.id }], node: "here" });
      expect(first.manifest.projects[0]!.base).toEqual([main]);

      await A.net.stop();
      await eventually(() => !B.net.isOnline(A.id), () => "B to see A offline");
      const placed = await nodeB.createTask({ title: "second", projects: [{ id: A.project.id }], node: null });
      expect(placed.nodeId).toBe(B.id);
      expect(placed.manifest.projects[0]!.base).toEqual([main]);
      const workspace = `${paths(B.cfg).task(placed.manifest.id)}/a`;
      expect((await jj(["log", "-r", "@-", "--no-graph", "-T", "commit_id"], workspace, B.cfg)).trim()).toBe(main);
    } finally {
      nodeB.release();
    }
  } finally {
    await linked.close();
    await close();
  }
}, 60_000);

test("a peer's refusal of a create names the node that refused", async () => {
  const { rm } = await import("node:fs/promises");
  const { shortId } = await import("../src/pool/ids");
  const { A, B, close } = await twoPoolNodes();
  const linked = linkClient(A.host);
  try {
    await peerReady(A, B);
    await rm(B.cfg.taskRoot, { recursive: true, force: true });
    const nodeA = await linked.client.get(NodeObject, {});
    try {
      let refusal: unknown = null;
      await nodeA.createTask({ title: "t", projects: [], node: B.id }).catch((err: unknown) => { refusal = err; });
      expect(refusal).toBeInstanceOf(Error);
      const message = (refusal as Error).message;
      expect(message).toContain(`${shortId(B.id)}: task root ${B.cfg.taskRoot} does not exist`);
    } finally {
      nodeA.release();
    }
  } finally {
    await linked.close();
    await close();
  }
}, 60_000);

test("with no other node online, an automatic create says why this node cannot take the task", async () => {
  const { rm } = await import("node:fs/promises");
  const { startPoolNode } = await import("./pool-helpers");
  const rootless = await startPoolNode();
  const full = await startPoolNode(undefined, { MEDDLE_MAX_RUNNING: "1", MEDDLE_FIXTURE_STALL: "1" });
  const one = linkClient(rootless.host);
  const two = linkClient(full.host);
  try {
    await rm(rootless.cfg.taskRoot, { recursive: true, force: true });
    const nodeOne = await one.client.get(NodeObject, {});
    await expect(nodeOne.createTask({ title: "t", projects: [], node: null })).rejects.toThrow("this node does not host tasks: task root");
    nodeOne.release();

    const busy = await createTask(full, { title: "busy", projectIds: [] });
    await full.runner.prompt(busy.id, "Reply with the single word ok.");
    await eventually(() => full.runner.running() === 1, () => "the stalled turn to run");
    const nodeTwo = await two.client.get(NodeObject, {});
    await expect(nodeTwo.createTask({ title: "t", projects: [], node: null })).rejects.toThrow("this node is at its running limit; use --here");
    const here = await nodeTwo.createTask({ title: "h", projects: [], node: "here" });
    expect(here.nodeId).toBe(full.id);
    nodeTwo.release();
  } finally {
    await one.close();
    await two.close();
    await rootless.close();
    await full.close();
  }
}, 60_000);
