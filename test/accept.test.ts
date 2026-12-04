// test/accept.test.ts — a task's work is accepted by a push: once a branch's computed position contains the task's line
// head, for every project of it, the task's holder archives it (at once when idle, at its turn's end when mid-turn),
// its lines released. Some projects only is "partly accepted"; a conflicted branch accepts nothing.
import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import type { SdkMcpToolDefinition } from "@anthropic-ai/claude-agent-sdk";
import { paths, type NodeConfig } from "../src/config";
import { git, initColocated, jj } from "../src/jj";
import { shortId } from "../src/pool/ids";
import { listLineRows, mergeBranchRows, settleBranchRows, writeBranchRow } from "../src/pool/rows";
import { startApplier } from "../src/projects/applier";
import { makeCheckout } from "../src/projects/checkouts";
import { addProjectFromFolder, type Project } from "../src/projects/project";
import { TaskObject } from "../src/state/contracts";
import { listEvents } from "../src/store/events";
import { getTask } from "../src/store/records";
import { acceptance } from "../src/tasks/accept";
import { UNQUEUED_BY_USER } from "../src/tasks/durable";
import { pauseTrain } from "../src/train/train";
import { createTask } from "./helpers";
import { linkClient, peerReady, poolNodes, twoPoolNodes, type GitPoolNode } from "./pool-helpers";

/** Sends `text` to the task on `node` and waits for the turn to end. */
async function promptAndWait(node: GitPoolNode, taskId: string, text: string): Promise<void> {
  const idle = new Promise<void>((res) => {
    let ran = false;
    const off = node.runner.onState((id, s) => {
      if (id !== taskId) return;
      if (s === "running") ran = true;
      else if (s === "idle" && ran) { off(); res(); }
    });
  });
  await node.runner.prompt(taskId, text);
  await idle;
}

/** Polls `get` until it returns `want`; fails with the last value after `ms` (20 s). */
async function until<T>(what: string, get: () => Promise<T> | T, want: T, ms = 20_000): Promise<void> {
  const end = Date.now() + ms;
  for (;;) {
    const got = await get();
    if (JSON.stringify(got) === JSON.stringify(want)) return;
    if (Date.now() > end) throw new Error(`${what} is still ${JSON.stringify(got)}, not ${JSON.stringify(want)}`);
    await Bun.sleep(50);
  }
}

const read = async (cfg: NodeConfig, repo: string, rev: string, template = "commit_id") =>
  (await jj(["log", "--ignore-working-copy", "-r", rev, "--no-graph", "-T", template], repo, cfg)).trim();

/** A PATH with `node`'s `<data>/bin` first: git finds the remote helper there. */
const helperEnv = (node: GitPoolNode) => ({ PATH: `${paths(node.cfg).bin}${delimiter}${process.env.PATH}` });

/** The commit of task `taskId`'s line `name` of project `projectId` as `node`'s rows have it. */
const lineHead = (node: GitPoolNode, projectId: string, taskId: string, name: string) =>
  listLineRows(node.db, projectId, taskId).find((r) => r.name === name)?.commit ?? null;

/** Task `taskId`'s line rows on `node`, as `name commit`. */
const linesOf = (node: GitPoolNode, taskId: string) =>
  listLineRows(node.db, undefined, taskId).map((r) => `${r.name} ${r.commit}`);

/** Task `taskId`'s line refs in `repo` (`refs/remotes/meddle/task/<id>/*`) and in its view. */
async function lineRefs(node: GitPoolNode, repo: string, taskId: string): Promise<string[]> {
  const out = await git(["for-each-ref", "--format=%(refname)", `refs/remotes/meddle/task/${taskId}`, `refs/namespaces/view/refs/heads/meddle/task/${taskId}`], repo, node.cfg);
  return out.split("\n").filter(Boolean);
}

/**
 * Fast-forwards `main` of `project` onto `commit` in a checkout of it on `node` (made the first time) and pushes it:
 * what you do to accept a task's work.
 */
async function pushMain(node: GitPoolNode, project: Pick<Project, "id" | "name">, commit: string): Promise<void> {
  const co = `${node.home}/co-${project.name}`;
  if (!existsSync(co)) await makeCheckout(node.cfg, node.id, project, co, helperEnv(node));
  else await jj(["git", "fetch", "--remote", "meddle"], co, node.cfg);
  await jj(["bookmark", "set", "main", "-r", commit], co, node.cfg);
  await jj(["git", "push", "--remote", "meddle", "-b", "main"], co, node.cfg);
}

/** A second folder project `name` homed on `node`, its `main` one commit. */
async function secondProject(node: GitPoolNode, name: string): Promise<Project> {
  const folder = `${node.home}/${name}`;
  await mkdir(folder, { recursive: true });
  await initColocated(folder, node.cfg);
  await writeFile(`${folder}/${name}`, `${name}\n`);
  await jj(["commit", "-m", name], folder, node.cfg);
  await jj(["bookmark", "set", "main", "-r", "@-"], folder, node.cfg);
  return addProjectFromFolder(node.cfg, node.db, folder, node.id, name);
}

test("a push of main onto an idle task's line archives the task on its holder, and its lines are released on every node", async () => {
  const { A, B, close } = await twoPoolNodes();
  const stops = [A, B].map((n) => startApplier({ cfg: n.cfg, db: n.db, pool: n.pool, log: (line) => n.logs.push(line) }));
  try {
    await peerReady(A, B);
    await peerReady(B, A);
    const P = A.project;
    await until("A's project in B's roster", () => B.store.row(A.id)?.summary?.projects.some((p) => p.id === P.id) === true, true);
    const m = await createTask(A, { title: "t", projectIds: [P.id] });
    // A new task's line starts where main is: that is no work of its own, and nothing is accepted.
    expect(lineHead(A, P.id, m.id, "a")).toBe(await read(A.cfg, P.replica, "main"));
    expect(await acceptance({ cfg: A.cfg, db: A.db, pool: A.pool }, m)).toBe("no");
    await writeFile(join(paths(A.cfg).task(m.id), "a", "work"), "work\n");
    await promptAndWait(A, m.id, "Reply with the single word ok.");
    const head = lineHead(A, P.id, m.id, "a")!;
    expect(await read(A.cfg, P.replica, `${head}-`)).toBe(await read(A.cfg, P.replica, "main"));
    expect(A.runner.acceptance(m.id)).toBe("no");
    const replicaB = paths(B.cfg).replica(P.id);
    // B has the line as A's: a row, and a ref its checkout fetches.
    await until("the line's view ref on B", async () => (await lineRefs(B, replicaB, m.id)).length, 2);

    // You fast-forward main onto the task's line in a checkout on B, and push it.
    await pushMain(B, P, head);

    await until("the task's state on A", () => getTask(A.db, m.id)?.state, "archived");
    expect(getTask(A.db, m.id)).toMatchObject({ state: "archived", archived_on: A.id });
    // Released, not kept: every row of the task's lines, on both nodes, and the refs they made.
    await until("A's line rows", () => linesOf(A, m.id), ["a null"]);
    expect(existsSync(paths(A.cfg).task(m.id))).toBe(false);
    await until("B's line rows", () => linesOf(B, m.id), ["a null"]);
    await until("A's line refs", () => lineRefs(A, P.replica, m.id), []);
    await until("B's line refs", () => lineRefs(B, replicaB, m.id), []);
    // The work is main's now.
    expect(await read(A.cfg, P.replica, "main")).toBe(head);
    expect(A.logs.filter((l) => l.startsWith("meddle: accept:"))).toEqual([]);
  } finally {
    for (const stop of stops) stop();
    await close();
  }
}, 90_000);

test("the same push mid-turn archives the task only as its turn ends", async () => {
  const { nodes, close } = await poolNodes(1, { nodes: [{ extraEnv: { MEDDLE_FIXTURE_RESULTS_MS: "6000" } }] });
  const A = nodes[0]!;
  try {
    const P = A.project;
    const m = await createTask(A, { title: "t", projectIds: [P.id] });
    const ended = new Promise<void>((res) => {
      let ran = false;
      const off = A.runner.onState((id, s) => {
        if (id !== m.id) return;
        if (s === "running") ran = true;
        else if (s !== "waiting" && ran) { off(); res(); }
      });
    });
    await A.runner.prompt(m.id, "Reply with the single word ok.");
    await until("the task's state", () => A.runner.state(m.id), "running");
    // The agent's work, written mid-turn as its tool calls write it.
    await writeFile(join(paths(A.cfg).task(m.id), "a", "work"), "work\n");
    await A.runner.writeTaskLines(m.id);
    const head = lineHead(A, P.id, m.id, "a")!;

    await pushMain(A, P, head);
    // Seen as accepted, and still running: nothing is archived mid-turn.
    await until("the task's acceptance", () => A.runner.acceptance(m.id), "accepted");
    expect(A.runner.state(m.id)).toBe("running");
    expect(linesOf(A, m.id)).toEqual([`a ${head}`]);
    expect(existsSync(paths(A.cfg).task(m.id))).toBe(true);

    await ended;
    await until("the task's state", () => getTask(A.db, m.id)?.state, "archived");
    await until("A's line rows", () => linesOf(A, m.id), ["a null"]);
    await until("A's line refs", () => lineRefs(A, P.replica, m.id), []);
  } finally {
    await close();
  }
}, 60_000);

test("a two-project task with one project pushed is partly accepted, shown so, and stays live until the other is pushed too", async () => {
  const { nodes, close } = await poolNodes(1);
  const A = nodes[0]!;
  const owner = linkClient(A.host);
  try {
    const a = A.project;
    const b = await secondProject(A, "b");
    const m = await createTask(A, { title: "t", projectIds: [a.id, b.id] });
    for (const p of m.projects) await writeFile(join(paths(A.cfg).task(m.id), p.workspace, "work"), `${p.name}\n`);
    await promptAndWait(A, m.id, "Reply with the single word ok.");
    const headA = lineHead(A, a.id, m.id, "a")!;
    const headB = lineHead(A, b.id, m.id, "b")!;
    const task = await owner.client.get(TaskObject, { id: m.id });
    try {
      expect(task.acceptance.value).toBe("no");
      await pushMain(A, a, headA);
      await until("the task's acceptance", () => task.acceptance.value, "partly");
      expect(A.runner.acceptance(m.id)).toBe("partly");
      expect(await acceptance({ cfg: A.cfg, db: A.db, pool: A.pool }, m)).toBe("partly");
      expect(A.runner.state(m.id)).toBe("idle");
      expect(linesOf(A, m.id).sort()).toEqual([`a ${headA}`, `b ${headB}`]);

      await pushMain(A, b, headB);
      await until("the task's state", () => getTask(A.db, m.id)?.state, "archived");
      await until("A's line rows", () => linesOf(A, m.id).sort(), ["a null", "b null"]);
    } finally {
      task.release();
    }
  } finally {
    await owner.close();
    await close();
  }
}, 60_000);

test("a conflicted branch containing the task's line archives nothing, until it is resolved", async () => {
  const { nodes, close } = await poolNodes(1);
  const A = nodes[0]!;
  try {
    const P = A.project;
    const repo = P.replica;
    const init = await read(A.cfg, repo, "main");
    const m = await createTask(A, { title: "t", projectIds: [P.id] });
    await writeFile(join(paths(A.cfg).task(m.id), "a", "work"), "work\n");
    await promptAndWait(A, m.id, "Reply with the single word ok.");
    const head = lineHead(A, P.id, m.id, "a")!;
    // Another node's push of main to a sibling of the task's work: main is at the sibling.
    await jj(["new", init], repo, A.cfg);
    await writeFile(`${repo}/theirs`, "theirs\n");
    await jj(["commit", "-m", "theirs"], repo, A.cfg);
    const theirs = await read(A.cfg, repo, "@-");
    const other = "f".repeat(64);
    mergeBranchRows(A.db, [{ project: P.id, branch: "main", node: other, seq: 1, commit: theirs, drops: [] }]);
    settleBranchRows(A.db, P.id, new Set([init, theirs]));
    // This node's push of main onto the task's line, not having seen that one: main is conflicted.
    writeBranchRow(A.db, A.id, { project: P.id, branch: "main", commit: head, drops: [] });
    const deps = { cfg: A.cfg, db: A.db, pool: A.pool };
    expect(await acceptance(deps, m)).toBe("no");
    await Bun.sleep(2000);
    expect(A.runner.acceptance(m.id)).toBe("no");
    expect(getTask(A.db, m.id)?.state).toBe("idle");
    expect(linesOf(A, m.id)).toEqual([`a ${head}`]);

    // The sibling dropped: main is the task's line, and the task is accepted.
    writeBranchRow(A.db, A.id, { project: P.id, branch: "main", commit: head, drops: [{ node: other, seq: 1 }] });
    await until("the task's state", () => getTask(A.db, m.id)?.state, "archived");
    await until("A's line rows", () => linesOf(A, m.id), ["a null"]);
  } finally {
    await close();
  }
}, 60_000);

/** Task `taskId`'s line rows on `node`, as `name commit holder archived`, by name. */
const heldOf = (node: GitPoolNode, taskId: string) =>
  listLineRows(node.db, undefined, taskId).map((r) => `${r.name} ${r.commit} ${r.holder === node.id ? "here" : r.holder} ${r.archived}`).sort();

test("a two-project task with work in one project only is accepted once that one is pushed; the untouched project's line, which main contains, is released too", async () => {
  const { nodes, close } = await poolNodes(1);
  const A = nodes[0]!;
  try {
    const a = A.project;
    const b = await secondProject(A, "b");
    const m = await createTask(A, { title: "t", projectIds: [a.id, b.id] });
    // The agent works in a only; b's line is the empty change a turn end leaves on top of its start.
    await writeFile(join(paths(A.cfg).task(m.id), "a", "work"), "a\n");
    await promptAndWait(A, m.id, "Reply with the single word ok.");
    const headA = lineHead(A, a.id, m.id, "a")!;
    const headB = lineHead(A, b.id, m.id, "b")!;
    expect(await read(A.cfg, b.replica, `${headB}-`)).toBe(await read(A.cfg, b.replica, "main"));
    expect(await acceptance({ cfg: A.cfg, db: A.db, pool: A.pool }, m)).toBe("no");

    await pushMain(A, a, headA);
    await until("the task's state", () => getTask(A.db, m.id)?.state, "archived");
    // b's line is main's start under an empty change: main holds all of it, so it goes like a's.
    await until("A's line rows", () => heldOf(A, m.id), ["a null here true", "b null here true"]);
    await until("a's line refs", () => lineRefs(A, a.replica, m.id), []);
    await until("b's line refs", () => lineRefs(A, b.replica, m.id), []);
  } finally {
    await close();
  }
}, 60_000);

test("a side line the pushed branch does not contain keeps its archived row and its ref after acceptance", async () => {
  const { nodes, close } = await poolNodes(1);
  const A = nodes[0]!;
  try {
    const P = A.project;
    const m = await createTask(A, { title: "t", projectIds: [P.id] });
    const workspace = join(paths(A.cfg).task(m.id), "a");
    // A spike the agent keeps on a side line, and its work on the task's line beside it.
    await writeFile(join(workspace, "spike"), "spike\n");
    await jj(["commit", "-m", "spike"], workspace, A.cfg);
    await jj(["bookmark", "create", `meddle/task/${m.id}/a.spike`, "-r", "@-"], workspace, A.cfg);
    await jj(["new", "@--"], workspace, A.cfg);
    await writeFile(join(workspace, "work"), "work\n");
    await promptAndWait(A, m.id, "Reply with the single word ok.");
    const head = lineHead(A, P.id, m.id, "a")!;
    const spike = lineHead(A, P.id, m.id, "a.spike")!;
    expect(await read(A.cfg, P.replica, `${spike} & ::${head}`)).toBe("");

    await pushMain(A, P, head);
    await until("the task's state", () => getTask(A.db, m.id)?.state, "archived");
    await until("A's line rows", () => heldOf(A, m.id), ["a null here true", `a.spike ${spike} here true`]);
    await until("A's line refs", () => lineRefs(A, P.replica, m.id), [`refs/remotes/meddle/task/${m.id}/a.spike`]);
    expect(await read(A.cfg, P.replica, `task/${m.id}/a.spike@meddle`)).toBe(spike);
  } finally {
    await close();
  }
}, 60_000);

/** A commit of yours on `main` of `project`, made in a checkout of it on `node` and pushed; returns its id. */
async function userCommit(node: GitPoolNode, project: Pick<Project, "id" | "name">): Promise<string> {
  const co = `${node.home}/co-${project.name}`;
  if (!existsSync(co)) await makeCheckout(node.cfg, node.id, project, co, helperEnv(node));
  else await jj(["git", "fetch", "--remote", "meddle"], co, node.cfg);
  await jj(["new", "main"], co, node.cfg);
  await writeFile(`${co}/yours`, "yours\n");
  await jj(["commit", "-m", "yours"], co, node.cfg);
  const commit = await read(node.cfg, co, "@-");
  await pushMain(node, project, commit);
  return commit;
}

test("an untouched project whose line is rebased onto a moved main counts as contained, the task partly accepted until the other is pushed", async () => {
  const { nodes, close } = await poolNodes(1);
  const A = nodes[0]!;
  try {
    const a = A.project;
    const b = await secondProject(A, "b");
    const m = await createTask(A, { title: "t", projectIds: [a.id, b.id] });
    await writeFile(join(paths(A.cfg).task(m.id), "a", "work"), "a\n");
    await promptAndWait(A, m.id, "Reply with the single word ok.");
    const headA = lineHead(A, a.id, m.id, "a")!;
    // You move b's main on, and the agent rebases its untouched line onto it.
    const moved = await userCommit(A, b);
    await jj(["rebase", "-r", "@", "-d", moved], join(paths(A.cfg).task(m.id), "b"), A.cfg);
    await A.runner.writeTaskLines(m.id);
    const headB = lineHead(A, b.id, m.id, "b")!;
    expect(await read(A.cfg, b.replica, `${headB}-`)).toBe(moved);
    // b's line, an empty change on the moved main, is above its base and main contains it; a's is not pushed.
    const deps = { cfg: A.cfg, db: A.db, pool: A.pool };
    expect(await acceptance(deps, m)).toBe("partly");
    await until("the task's acceptance", () => A.runner.acceptance(m.id), "partly");

    await pushMain(A, a, headA);
    await until("the task's state", () => getTask(A.db, m.id)?.state, "archived");
    await until("A's line rows", () => heldOf(A, m.id), ["a null here true", "b null here true"]);
  } finally {
    await close();
  }
}, 60_000);

test("a line with an empty change above its committed work is accepted when main is fast-forwarded onto the committed work", async () => {
  const { nodes, close } = await poolNodes(1);
  const A = nodes[0]!;
  try {
    const P = A.project;
    const m = await createTask(A, { title: "t", projectIds: [P.id] });
    const workspace = join(paths(A.cfg).task(m.id), "a");
    await writeFile(join(workspace, "work"), "work\n");
    await jj(["commit", "-m", "work"], workspace, A.cfg);
    await promptAndWait(A, m.id, "Reply with the single word ok.");
    const head = lineHead(A, P.id, m.id, "a")!;
    const work = await read(A.cfg, P.replica, `${head}-`);
    expect(await read(A.cfg, P.replica, head, "empty")).toBe("true");

    await pushMain(A, P, work);
    await until("the task's state", () => getTask(A.db, m.id)?.state, "archived");
    await until("A's line rows", () => linesOf(A, m.id), ["a null"]);
  } finally {
    await close();
  }
}, 60_000);

test("an agent that starts over with jj new main keeps its earlier attempt as a side line, which stays archived with its ref once the task is accepted", async () => {
  const { nodes, close } = await poolNodes(1);
  const A = nodes[0]!;
  try {
    const P = A.project;
    const m = await createTask(A, { title: "t", projectIds: [P.id] });
    const workspace = join(paths(A.cfg).task(m.id), "a");
    await writeFile(join(workspace, "attempt"), "attempt\n");
    await promptAndWait(A, m.id, "Reply with the single word ok.");
    const attempt = lineHead(A, P.id, m.id, "a")!;
    // You move main on; the agent drops its attempt and starts again from main.
    const moved = await userCommit(A, P);
    await jj(["new", "main"], workspace, A.cfg);
    await A.runner.writeTaskLines(m.id);
    expect(A.logs).toContain(`meddle: line: ${m.id}'s line ${shortId(P.id)}/a moved off its work at ${attempt.slice(0, 12)}; kept as a.before-1`);

    // Its line is an empty change on main: main contains it, and the task is accepted. The attempt is not lost.
    await until("the task's state", () => getTask(A.db, m.id)?.state, "archived");
    await until("A's line rows", () => heldOf(A, m.id), ["a null here true", `a.before-1 ${attempt} here true`]);
    await until("A's line refs", () => lineRefs(A, P.replica, m.id), [`refs/remotes/meddle/task/${m.id}/a.before-1`]);
    expect(await read(A.cfg, P.replica, `task/${m.id}/a.before-1@meddle`)).toBe(attempt);
    expect(await read(A.cfg, P.replica, "main")).toBe(moved);
  } finally {
    await close();
  }
}, 60_000);

test("a line rebased onto a moved main, or squashed into its own commit, keeps no .before- side line", async () => {
  const { nodes, close } = await poolNodes(1);
  const A = nodes[0]!;
  try {
    const P = A.project;
    const m = await createTask(A, { title: "t", projectIds: [P.id] });
    const workspace = join(paths(A.cfg).task(m.id), "a");
    await writeFile(join(workspace, "work"), "work\n");
    await jj(["commit", "-m", "work"], workspace, A.cfg);
    await writeFile(join(workspace, "more"), "more\n");
    await promptAndWait(A, m.id, "Reply with the single word ok.");
    // You move main on; the agent rebases its work onto it.
    const moved = await userCommit(A, P);
    await jj(["rebase", "-b", "@", "-d", "main"], workspace, A.cfg);
    await A.runner.writeTaskLines(m.id);
    const rebased = lineHead(A, P.id, m.id, "a")!;
    expect(await read(A.cfg, P.replica, `${rebased}--`)).toBe(moved);
    // Then it squashes its last change into the commit below: that change's id is gone, its work is not.
    await jj(["squash"], workspace, A.cfg);
    await A.runner.writeTaskLines(m.id);
    expect(await read(A.cfg, P.replica, `${lineHead(A, P.id, m.id, "a")!}--`)).toBe(moved);
    expect(linesOf(A, m.id).map((l) => l.split(" ")[0])).toEqual(["a"]);
    expect(A.logs.filter((l) => l.startsWith("meddle: line:"))).toEqual([]);
  } finally {
    await close();
  }
}, 60_000);

test("a task whose work was accepted restores here on main, where its work is now: its line starts again there with no work of its own, and is accepted again once more of it is pushed", async () => {
  const { nodes, close } = await poolNodes(1);
  const A = nodes[0]!;
  try {
    const P = A.project;
    const m = await createTask(A, { title: "t", projectIds: [P.id] });
    await writeFile(join(paths(A.cfg).task(m.id), "a", "work"), "work\n");
    await promptAndWait(A, m.id, "Reply with the single word ok.");
    await pushMain(A, P, lineHead(A, P.id, m.id, "a")!);
    await until("the task's state", () => getTask(A.db, m.id)?.state, "archived");
    await until("A's line rows", () => heldOf(A, m.id), ["a null here true"]);
    // main moves on before you take the task up again.
    const main = await userCommit(A, P);

    expect(await A.runner.restore(m.id, "here")).toEqual({ nodeId: A.id });
    expect(getTask(A.db, m.id)?.state).toBe("idle");
    const workspace = join(paths(A.cfg).task(m.id), "a");
    expect(await read(A.cfg, workspace, "@-")).toBe(main);
    expect(await Bun.file(join(workspace, "work")).text()).toBe("work\n");
    expect(heldOf(A, m.id)).toEqual([`a ${main} here false`]);
    expect(listLineRows(A.db, P.id, m.id)[0]!.base).toEqual([main]);
    expect((JSON.parse(getTask(A.db, m.id)!.manifest) as { projects: Array<{ base: string[] }> }).projects[0]!.base).toEqual([main]);
    expect(A.logs).toContain(`meddle: restore: ${m.id}'s line ${shortId(P.id)}/a, released as its work was accepted, starts again on main at ${main.slice(0, 12)}`);

    // A turn on main holds no work of the task's own: nothing is accepted, and it stays.
    await promptAndWait(A, m.id, "Reply with the single word ok.");
    expect(A.runner.acceptance(m.id)).toBe("no");
    expect(getTask(A.db, m.id)?.state).toBe("idle");
    // Its next work, pushed, is accepted as any task's is.
    await writeFile(join(workspace, "more"), "more\n");
    await promptAndWait(A, m.id, "Reply with the single word ok.");
    await pushMain(A, P, lineHead(A, P.id, m.id, "a")!);
    await until("the task's state", () => getTask(A.db, m.id)?.state, "archived");
  } finally {
    await close();
  }
}, 60_000);

test("a task accepted to continue is not archived when a push lands its work: it continues on main with no work of its own, and is archived once a plain accept's work lands", async () => {
  const { nodes, close } = await poolNodes(1);
  const A = nodes[0]!;
  try {
    const P = A.project;
    // The push below lands the work, not the train.
    pauseTrain(A.db, P.id, "held by the test");
    const m = await createTask(A, { title: "t", projectIds: [P.id] });
    const workspace = join(paths(A.cfg).task(m.id), "a");
    await writeFile(join(workspace, "work"), "work\n");
    await promptAndWait(A, m.id, "Reply with the single word ok.");
    await A.runner.accept(m.id, { continue: true });
    expect(listLineRows(A.db, P.id, m.id)[0]).toMatchObject({ continues: true });
    const head = lineHead(A, P.id, m.id, "a")!;

    await pushMain(A, P, head);

    await until("the task's queue", () => A.runner.queue(m.id), null);
    expect(getTask(A.db, m.id)?.state).toBe("idle");
    // A new change on main, where its work is now, which is its base: no work of its own, so not accepted.
    expect(await read(A.cfg, workspace, "@-")).toBe(head);
    expect(await read(A.cfg, workspace, "@", "empty")).toBe("true");
    expect(await Bun.file(join(workspace, "work")).text()).toBe("work\n");
    await until("A's line rows", () => heldOf(A, m.id), [`a ${await read(A.cfg, workspace, "@")} here false`]);
    expect(listLineRows(A.db, P.id, m.id)[0]).toMatchObject({ base: [head], queuedAt: null, continues: false });
    expect((JSON.parse(getTask(A.db, m.id)!.manifest) as { projects: Array<{ base: string[] }> }).projects[0]!.base).toEqual([head]);
    expect(A.runner.acceptance(m.id)).toBe("no");
    const landed = listEvents(A.db, m.id).map((e) => e.message as Record<string, unknown>).filter((e) => e.subtype === "landed");
    expect(landed).toEqual([{ type: "meddle", subtype: "landed", branch: "main", commit: head }]);
    expect(A.logs).toContain(`meddle: accept: ${m.id}'s work landed; it continues on main at ${head.slice(0, 12)}`);
    expect(A.logs.filter((l) => l.startsWith("meddle: accept:") && !l.includes("work landed"))).toEqual([]);

    // The conversation goes on there; its next work, accepted plainly and pushed, archives it as any task's does.
    await writeFile(join(workspace, "more"), "more\n");
    await promptAndWait(A, m.id, "Reply with the single word ok.");
    expect(A.runner.acceptance(m.id)).toBe("no");
    await A.runner.accept(m.id);
    await pushMain(A, P, lineHead(A, P.id, m.id, "a")!);
    await until("the task's state", () => getTask(A.db, m.id)?.state, "archived");
  } finally {
    await close();
  }
}, 60_000);

test("a task accepted to continue whose work is pushed to another branch only stays queued, and continues once main has it", async () => {
  const { nodes, close } = await poolNodes(1);
  const A = nodes[0]!;
  try {
    const P = A.project;
    pauseTrain(A.db, P.id, "held by the test");
    const m = await createTask(A, { title: "t", projectIds: [P.id] });
    const workspace = join(paths(A.cfg).task(m.id), "a");
    await writeFile(join(workspace, "work"), "work\n");
    await promptAndWait(A, m.id, "Reply with the single word ok.");
    await A.runner.accept(m.id, { continue: true });
    const head = lineHead(A, P.id, m.id, "a")!;
    const main = await read(A.cfg, P.replica, "main");

    // A branch of yours, say a PR's, has the work; main doesn't. That accepts it, but it hasn't landed on main.
    const co = `${A.home}/co-${P.name}`;
    await makeCheckout(A.cfg, A.id, P, co, helperEnv(A));
    await jj(["bookmark", "create", "feature", "-r", head], co, A.cfg);
    await jj(["git", "push", "--remote", "meddle", "-b", "feature"], co, A.cfg);
    await until("the task's acceptance", () => A.runner.acceptance(m.id), "accepted");
    await Bun.sleep(1000);
    expect(getTask(A.db, m.id)?.state).toBe("idle");
    expect(A.runner.queue(m.id)).not.toBeNull();
    expect(await read(A.cfg, workspace, "@-")).toBe(main);
    expect(listEvents(A.db, m.id).some((e) => (e.message as { subtype?: string }).subtype === "landed")).toBe(false);

    await pushMain(A, P, head);
    await until("the task's queue", () => A.runner.queue(m.id), null);
    expect(getTask(A.db, m.id)?.state).toBe("idle");
    expect(await read(A.cfg, workspace, "@-")).toBe(head);
  } finally {
    await close();
  }
}, 60_000);

test("a task whose work was accepted restores on another node through a move: its line, opened again on main by the node it is archived on, is taken there one epoch up", async () => {
  const { A, B, close } = await twoPoolNodes();
  try {
    await peerReady(A, B);
    await peerReady(B, A);
    const P = A.project;
    const m = await createTask(A, { title: "t", projectIds: [P.id] });
    await writeFile(join(paths(A.cfg).task(m.id), "a", "work"), "work\n");
    await promptAndWait(A, m.id, "Reply with the single word ok.");
    await pushMain(A, P, lineHead(A, P.id, m.id, "a")!);
    await until("the task's state", () => getTask(A.db, m.id)?.state, "archived");
    await until("A's line rows", () => heldOf(A, m.id), ["a null here true"]);
    const main = await userCommit(A, P);

    expect(await A.runner.restore(m.id, B.id)).toEqual({ nodeId: B.id });
    await until("the task's state on A", () => getTask(A.db, m.id)?.state, "moved");
    expect(getTask(B.db, m.id)).toMatchObject({ state: "idle", receiving_from: null });
    const workspace = join(paths(B.cfg).task(m.id), "a");
    expect(await read(B.cfg, workspace, "@-")).toBe(main);
    expect(await Bun.file(join(workspace, "work")).text()).toBe("work\n");
    const [row] = listLineRows(B.db, P.id, m.id);
    expect(row).toMatchObject({ holder: B.id, epoch: 2, commit: main, base: [main], archived: false });
  } finally {
    await close();
  }
}, 60_000);

/** The texts of the user prompts task `taskId`'s log holds on `node`, oldest first. */
const userPrompts = (node: GitPoolNode, taskId: string) =>
  listEvents(node.db, taskId).map((e) => e.message as { type?: string; message?: { content?: unknown } })
    .filter((m) => m.type === "user").map((m) => m.message?.content);

/** Task `taskId`'s logged events of meddle's of `subtype` on `node`. */
const meddleEvents = (node: GitPoolNode, taskId: string, subtype: string) =>
  listEvents(node.db, taskId).map((e) => e.message as Record<string, unknown>).filter((m) => m.type === "meddle" && m.subtype === subtype);

/** What each user message `node`'s Claude Code was sent on stdin said (its content), oldest first, from `file`. */
const sentTo = (file: string): unknown[] => {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { via?: string; message?: { content?: unknown } })
    .filter((f) => f.via === undefined).map((f) => f.message?.content);
};

/** What Claude Code is told before a kept prompt, of where the work landed. */
const landedOn = (branch: string, commit: string) => `Your work landed on ${branch} at ${commit.slice(0, 12)}; your workspace is a new change on it.`;

/** A task of `node`'s project with work, after one turn: what is accepted next. */
async function taskWithWork(node: GitPoolNode, file = "work") {
  const m = await createTask(node, { title: "t", projectIds: [node.project.id] });
  const workspace = join(paths(node.cfg).task(m.id), "a");
  await writeFile(join(workspace, file), `${file}\n`);
  await promptAndWait(node, m.id, "Reply with the single word ok.");
  return { m, workspace };
}

/** A node whose train is paused (the pushes land the work, not the train), its Claude Code's input kept in `input`. */
async function inputNode() {
  const dir = await mkdtemp(join(tmpdir(), "meddle-input-"));
  const input = join(dir, "input.jsonl");
  const { nodes, close } = await poolNodes(1, { nodes: [{ extraEnv: { MEDDLE_FIXTURE_INPUT: input } }] });
  const A = nodes[0]!;
  pauseTrain(A.db, A.project.id, "held by the test");
  // The input's directory goes with the node: nothing of a test stays in the temp dir.
  return { A, input, close: async () => { await close(); await rm(dir, { recursive: true, force: true }); } };
}

test("accepted to continue with a prompt, the task is sent it once its work has landed", async () => {
  const { A, input, close } = await inputNode();
  try {
    const P = A.project;
    const { m } = await taskWithWork(A);
    await A.runner.accept(m.id, { continue: true, then: { text: "next" } });
    const queue = A.runner.queue(m.id)!;
    expect(queue).toEqual({ queuedAt: expect.any(String), project: P.id, then: { text: "next", attachments: [], by: "user" } });
    // Nothing is sent while it is queued.
    await Bun.sleep(500);
    expect(userPrompts(A, m.id)).toEqual(["Reply with the single word ok."]);
    expect(sentTo(input)).toEqual(["Reply with the single word ok."]);
    const head = lineHead(A, P.id, m.id, "a")!;
    const idle = new Promise<void>((res) => {
      let ran = false;
      const off = A.runner.onState((id, s) => {
        if (id !== m.id) return;
        if (s === "running") ran = true;
        else if (s === "idle" && ran) { off(); res(); }
      });
    });

    await pushMain(A, P, head);

    await idle;
    expect(A.runner.queue(m.id)).toBeNull();
    // Logged as yours, after the landing; a turn ran for it.
    const log = listEvents(A.db, m.id).map((e) => e.message as Record<string, unknown>);
    const landedAt = log.findIndex((e) => e.subtype === "landed");
    const sentAt = log.findIndex((e) => e.type === "user" && (e.message as { content?: unknown }).content === "next");
    expect(landedAt).toBeGreaterThan(-1);
    expect(sentAt).toBeGreaterThan(landedAt);
    expect(log.slice(landedAt).filter((e) => e.subtype === "turn_started")).toHaveLength(1);
    expect(log.slice(sentAt).some((e) => e.type === "result")).toBe(true);
    expect(userPrompts(A, m.id)).toEqual(["Reply with the single word ok.", "next"]);
    expect(meddleEvents(A, m.id, "then")).toEqual([]);
    // Claude Code was told where the work landed first; the thread shows only the prompt.
    expect(sentTo(input)).toEqual(["Reply with the single word ok.", `${landedOn("main", head)}\n\nnext`]);
    expect(getTask(A.db, m.id)?.state).toBe("idle");
  } finally {
    await close();
  }
}, 90_000);

test("a task that leaves the train without landing is never sent it", async () => {
  const { A, input, close } = await inputNode();
  try {
    const P = A.project;
    let tools: SdkMcpToolDefinition<any>[] | undefined;
    A.hooks.trainTools = (_id, wired) => { tools = wired; };
    const ways: Record<string, (taskId: string) => Promise<void>> = {
      unqueue: (id) => A.runner.unqueue(id, UNQUEUED_BY_USER),
      prompt: (id) => promptAndWait(A, id, "Reply with the single word ok."),
      decline: async (id) => {
        expect(await A.runner.trainTurn(id, "rebase", "Rebase it.")).toEqual({ kind: "done" });
        await tools!.find((t) => t.name === "decline")!.handler({ reason: "not now" }, {});
      },
      archive: (id) => A.runner.archive(id),
    };
    for (const [way, leave] of Object.entries(ways)) {
      const { m } = await taskWithWork(A, way);
      await A.runner.accept(m.id, { continue: true, then: { text: `after ${way}` } });
      expect(A.runner.queue(m.id)?.then).toEqual({ text: `after ${way}`, attachments: [], by: "user" });
      await leave(m.id);
      expect(A.runner.queue(m.id)).toBeNull();
      expect(listLineRows(A.db, P.id, m.id).find((r) => r.name === "a")).toMatchObject({ queuedAt: null, then: null });

      // Its work pushed by hand lands it as any task's: archived, and sent nothing. An archived task's line is out of
      // the view a checkout fetches: main is put on it as a push of it would.
      const head = lineHead(A, P.id, m.id, "a")!;
      if (way === "archive") writeBranchRow(A.db, A.id, { project: P.id, branch: "main", commit: head, drops: [] });
      else await pushMain(A, P, head);
      await until(`the state of the task left by ${way}`, () => getTask(A.db, m.id)?.state, "archived");
      await Bun.sleep(300);
      expect(userPrompts(A, m.id).filter((t) => t === `after ${way}`)).toEqual([]);
      expect(meddleEvents(A, m.id, "then")).toEqual([]);
      expect(sentTo(input).some((c) => typeof c === "string" && c.includes(`after ${way}`))).toBe(false);
    }
  } finally {
    await close();
  }
}, 240_000);

test("while a pool update holds work nothing is sent; once it lets go, once", async () => {
  const { A, input, close } = await inputNode();
  try {
    const P = A.project;
    const { m } = await taskWithWork(A);
    await A.runner.accept(m.id, { continue: true, then: { text: "next" } });
    const head = lineHead(A, P.id, m.id, "a")!;
    A.runner.setHolds({ turns: null, work: "update in progress", hosting: null });

    await pushMain(A, P, head);
    await until("the task's acceptance", () => A.runner.acceptance(m.id), "accepted");
    await Bun.sleep(1000);
    // Held: it has not continued, so it is still queued with its prompt, and nothing was sent.
    expect(A.runner.queue(m.id)?.then).toEqual({ text: "next", attachments: [], by: "user" });
    expect(meddleEvents(A, m.id, "landed")).toEqual([]);
    expect(userPrompts(A, m.id)).toEqual(["Reply with the single word ok."]);

    A.runner.setHolds({ turns: null, work: null, hosting: null });
    await until("the prompts", () => userPrompts(A, m.id), ["Reply with the single word ok.", "next"]);
    await until("the task's state", () => getTask(A.db, m.id)?.state === "idle" && A.runner.liveQuery(m.id) === null, true);
    // Checked again (a hold that lifts, a line write), it is sent nothing more.
    A.runner.setHolds({ turns: null, work: "update in progress", hosting: null });
    A.runner.setHolds({ turns: null, work: null, hosting: null });
    await A.runner.writeTaskLines(m.id);
    await Bun.sleep(1000);
    expect(userPrompts(A, m.id)).toEqual(["Reply with the single word ok.", "next"]);
    expect(meddleEvents(A, m.id, "landed")).toHaveLength(1);
    expect(sentTo(input)).toEqual(["Reply with the single word ok.", `${landedOn("main", head)}\n\nnext`]);
  } finally {
    await close();
  }
}, 90_000);

test("while a pool update holds turns, a task with a prompt kept does not continue until they lift, and is sent it then", async () => {
  const { A, close } = await inputNode();
  try {
    const P = A.project;
    const { m, workspace } = await taskWithWork(A);
    await A.runner.accept(m.id, { continue: true, then: { text: "next" } });
    const head = lineHead(A, P.id, m.id, "a")!;
    A.runner.setHolds({ turns: "update in progress", work: null, hosting: null });

    await pushMain(A, P, head);
    await until("the task's acceptance", () => A.runner.acceptance(m.id), "accepted");
    await Bun.sleep(1000);
    // A turn could not start for the prompt: the task waits to continue, its workspace where it was.
    expect(A.runner.queue(m.id)?.then).toEqual({ text: "next", attachments: [], by: "user" });
    expect(meddleEvents(A, m.id, "landed")).toEqual([]);
    expect(await read(A.cfg, workspace, "@-")).not.toBe(head);

    A.runner.setHolds({ turns: null, work: null, hosting: null });
    await until("the prompts", () => userPrompts(A, m.id), ["Reply with the single word ok.", "next"]);
    expect(meddleEvents(A, m.id, "landed")).toHaveLength(1);
    await until("the task's state", () => getTask(A.db, m.id)?.state === "idle" && A.runner.liveQuery(m.id) === null, true);
  } finally {
    await close();
  }
}, 90_000);

test("a task moved while queued is sent it by its new holder", async () => {
  const { A, B, close } = await twoPoolNodes();
  const stops = [A, B].map((n) => startApplier({ cfg: n.cfg, db: n.db, pool: n.pool, log: (line) => n.logs.push(line) }));
  try {
    await peerReady(A, B);
    await peerReady(B, A);
    const P = A.project;
    pauseTrain(A.db, P.id, "held by the test");
    await until("A's project in B's roster", () => B.store.row(A.id)?.summary?.projects.some((p) => p.id === P.id) === true, true);
    const { m } = await taskWithWork(A);
    await A.runner.accept(m.id, { continue: true, then: { text: "next" } });
    const head = lineHead(A, P.id, m.id, "a")!;

    await A.runner.moveTo(m.id, B.id, false);
    await until("the task's state on A", () => getTask(A.db, m.id)?.state, "moved");
    await until("the task's state on B", () => getTask(B.db, m.id)?.state, "idle");
    expect(B.runner.queue(m.id)).toEqual({ queuedAt: expect.any(String), project: P.id, then: { text: "next", attachments: [], by: "user" } });
    expect(listLineRows(B.db, P.id, m.id)[0]).toMatchObject({ holder: B.id, continues: true, then: { text: "next", by: "user" } });

    await pushMain(A, P, head);
    await until("the prompts on B", () => userPrompts(B, m.id), ["Reply with the single word ok.", "next"], 30_000);
    expect(meddleEvents(B, m.id, "landed")).toEqual([{ type: "meddle", subtype: "landed", branch: "main", commit: head }]);
    expect(B.runner.queue(m.id)).toBeNull();
    // A, which no longer holds it, sends nothing.
    expect(userPrompts(A, m.id).filter((t) => t === "next")).toEqual([]);
  } finally {
    for (const stop of stops) stop();
    await close();
  }
}, 120_000);

test("leaveThen keeps the agent's note only without yours, and only on a task that continues", async () => {
  const { A, input, close } = await inputNode();
  try {
    const P = A.project;
    // Not queued, or queued plainly: it does not continue.
    const plain = await taskWithWork(A, "plain");
    expect(A.runner.leaveThen(plain.m.id, "deploy")).toBe("none");
    await A.runner.accept(plain.m.id);
    expect(A.runner.leaveThen(plain.m.id, "deploy")).toBe("none");
    expect(A.runner.queue(plain.m.id)?.then).toBeNull();
    await A.runner.unqueue(plain.m.id, UNQUEUED_BY_USER);

    // Yours stands.
    await A.runner.accept(plain.m.id, { continue: true, then: { text: "yours" } });
    expect(A.runner.leaveThen(plain.m.id, "deploy")).toBe("yours");
    expect(A.runner.queue(plain.m.id)?.then).toEqual({ text: "yours", attachments: [], by: "user" });
    await A.runner.archive(plain.m.id);

    // Without yours, the agent's is kept, and sent as meddle's once the work lands.
    const { m } = await taskWithWork(A, "agent");
    await A.runner.accept(m.id, { continue: true });
    expect(A.runner.queue(m.id)?.then).toBeNull();
    expect(A.runner.leaveThen(m.id, "deploy")).toBe("kept");
    expect(A.runner.queue(m.id)?.then).toEqual({ text: "deploy", attachments: [], by: "agent" });
    const head = lineHead(A, P.id, m.id, "a")!;
    await pushMain(A, P, head);
    await until("the agent's note", () => meddleEvents(A, m.id, "then"), [{ type: "meddle", subtype: "then", text: "deploy" }]);
    await until("the task's state", () => getTask(A.db, m.id)?.state === "idle" && A.runner.liveQuery(m.id) === null, true);
    expect(userPrompts(A, m.id)).toEqual(["Reply with the single word ok."]);
    expect(sentTo(input).at(-1)).toBe(`${landedOn("main", head)}\n\ndeploy`);
    expect(A.runner.queue(m.id)).toBeNull();
  } finally {
    await close();
  }
}, 120_000);
