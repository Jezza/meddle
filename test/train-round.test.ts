// test/train-round.test.ts
import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { loadConfig } from "../src/config";
import { abandon, bookmarkSet, commitOf, commitsIn, initColocated, jj } from "../src/jj";
import type { LineRow } from "../src/pool/rows";
import type { Candidate } from "../src/train/batch";
import { mergeTitle, preparePrompt } from "../src/train/prompts";
import { BatchChanged, NodeOffline, runRound, TaskGone, type RoundDeps, type RoundStep } from "../src/train/round";
import type { TrainTurnKind, TrainTurnOutcome } from "../src/train/tools";

const DESCRIBE = "Add a description (4-7 words) to your revision(s).";

/** The prepare turn onto `main` of a task whose work is all its own, opening with the merge agent's `report` if any. */
const prepare = (main: string, report?: string) =>
  preparePrompt({ main, rewrite: "squash", describe: true, conflicted: [], ...(report === undefined ? {} : { report }) }, DESCRIBE);
const LINES = ["one", "two", "three", "four", "five", "six", "seven"].map((l) => `${l}\n`);

/** `LINES` with line `n` (1-based) replaced by `text`. */
const edited = (n: number, text: string) => LINES.map((l, i) => (i === n - 1 ? `${text}\n` : l)).join("");

/**
 * A task as the fake queue keeps it: its title and size, its base, whether it is queued, archived or sitting out, and
 * the test list its agent named, with the tip it was named for.
 */
type Task = {
  id: string; title: string; size: number; base: string[]; queued: boolean; archived: boolean; sitting: boolean;
  tests: { tip: string; tests: string[] } | null;
  /** Accepted to continue, and the text it is sent once its work lands (null for nothing). */
  continues?: { then: string | null };
};

/** What a train turn does in the repo, and how it ends (`done` when it says nothing). */
type Behaviour = (turn: { taskId: string; kind: TrainTurnKind; text: string }) => Promise<TrainTurnOutcome | void>;

/**
 * A colocated repo whose `main` is one commit `B` holding `f.txt` (`LINES`) and `g.txt`, a fake queue of tasks whose
 * lines are bookmarks (`meddle/task/<id>/p`) in it, and fake `RoundDeps` over both: candidates are the queued tasks that
 * are neither archived nor sitting out, `advance` moves `main` (refusing unless it is at `old`, or with `refusal` when
 * set), the merge task is the repo's `@` (`jj new` of its parents), and a train turn runs the task's behaviour (`act`;
 * the merge task's is under "merge", and by default describes the merge). A call for a task in `offline` (the merge task
 * too) rejects with `NodeOffline`, and reading the head of one in `gone` with `TaskGone`.
 */
async function fixture() {
  const repo = await mkdtemp("/tmp/meddle-train-round-");
  await initColocated(repo);
  const cfg = loadConfig({ HOME: repo, MEDDLE_DATA_DIR: `${repo}/d`, MEDDLE_TASK_ROOT: `${repo}/t` });
  /** A commit of `files` on `parent` (a revset: several parents make a merge), described `message`. */
  const on = async (parent: string, message: string, files: Record<string, string> = {}) => {
    await jj(["new", parent], repo);
    for (const [name, content] of Object.entries(files)) await Bun.write(`${repo}/${name}`, content);
    await jj(["commit", "-m", message], repo);
    return commitOf(repo, "@-");
  };
  const B = await on("root()", "init", { "f.txt": LINES.join(""), "g.txt": "g\n" });
  await bookmarkSet(repo, "main", B);

  const tasks = new Map<string, Task>();
  const line = (id: string) => `meddle/task/${id}/p`;
  const tipOf = (id: string) => commitOf(repo, line(id));
  /**
   * Task `id`, titled `Task <id>` unless said otherwise, whose line is at `tip`; queued, and with the test list
   * `bun test` for `tip`, unless said otherwise.
   */
  const task = async (id: string, tip: string, over: Partial<Task> = {}) => {
    await bookmarkSet(repo, line(id), tip);
    tasks.set(id, {
      id, title: `Task ${id}`, size: 1, base: [B], queued: true, archived: false, sitting: false, tests: { tip, tests: ["bun test"] }, ...over,
    });
  };

  /** Every call that changes something, in order, as `<call> <task>`. */
  const log: string[] = [];
  const turns: Array<{ taskId: string; kind: TrainTurnKind; text: string }> = [];
  const created: Array<{ projectId: string; parents: string[]; title: string; batch: string[] }> = [];
  const discarded: string[] = [];
  const advances: Array<[string, string]> = [];
  const abandoned: Array<[string, string[]]> = [];
  const left: Array<[string, string]> = [];
  /** The tasks that left by declining: their holder took them off already, so `leave` only records them. */
  const declines: string[] = [];
  const satOut: Array<[string, string]> = [];
  const heldBack: Array<[string, string]> = [];
  const steps: RoundStep[] = [];
  /** The test lists the round kept, by task. */
  const saved: Array<[string, string[]]> = [];
  /** The tasks whose node is offline, and its name: a call for them rejects. */
  const offline = new Map<string, string>();
  const gone = new Set<string>();
  const refuse = { with: null as string | null };
  const behaviours = new Map<string, Behaviour>();
  behaviours.set("merge", async () => { await jj(["describe", "-m", "Merge the batch"], repo); });

  const deps: RoundDeps = {
    projectId: "p",
    branch: () => commitOf(repo, "main"),
    async candidates() {
      const out: Candidate[] = [];
      for (const t of tasks.values()) {
        if (!t.queued || t.archived || t.sitting) continue;
        const tip = await tipOf(t.id);
        const tests = t.tests !== null && t.tests.tip === tip ? t.tests.tests : null;
        out.push({ taskId: t.id, title: t.title, tip, base: t.base, workspace: null, size: t.size, tests });
      }
      return out;
    },
    async lines() {
      const rows: LineRow[] = [];
      for (const t of tasks.values()) {
        rows.push({
          project: "p", task: t.id, name: "p", holder: "h", epoch: 0, seq: 1, commit: await tipOf(t.id), base: t.base,
          archived: t.archived, queuedAt: t.queued ? "2026-11-18T10:00:00.000Z" : null,
          continues: t.queued && t.continues !== undefined,
          then: t.queued && t.continues?.then != null ? { text: t.continues.then, attachments: [], by: "user" } : null,
        });
      }
      return rows;
    },
    async title(taskId) {
      return tasks.get(taskId)?.title ?? taskId;
    },
    async createMergeTask(input) {
      created.push(input);
      log.push(`create m${created.length}`);
      await jj(["new", ...input.parents], repo);
      return { taskId: `m${created.length}`, nodeId: "home" };
    },
    async turn(taskId, kind, text) {
      log.push(`turn ${taskId}`);
      turns.push({ taskId, kind, text });
      const node = offline.get(taskId);
      if (node !== undefined) throw new NodeOffline(node);
      const behaviour = behaviours.get(kind === "merge" ? "merge" : taskId);
      const outcome = await behaviour?.({ taskId, kind, text });
      // Snapshot what the turn did to the files.
      await jj(["status"], repo);
      // An agent that did as asked names its tests.
      return outcome ?? (kind === "merge" ? { kind: "done" } : { kind: "done", tests: ["bun test"] });
    },
    async head(taskId) {
      if (gone.has(taskId)) throw new TaskGone(taskId);
      const node = offline.get(taskId);
      if (node !== undefined) throw new NodeOffline(node);
      return (await commitsIn(repo, "@", cfg))[0]!;
    },
    async discard(taskId) {
      log.push(`discard ${taskId}`);
      const node = offline.get(taskId);
      if (node !== undefined) throw new NodeOffline(node);
      discarded.push(taskId);
    },
    async abandonLeftovers(taskId, commits) {
      log.push(`abandon ${taskId}`);
      const node = offline.get(taskId);
      if (node !== undefined) throw new NodeOffline(node);
      abandoned.push([taskId, commits]);
      await abandon(repo, commits.join(" | "));
    },
    async advance(old, next) {
      log.push("advance");
      const at = await commitOf(repo, "main");
      if (at !== old) throw new Error(`main is not at ${old}`);
      if (refuse.with !== null) throw new Error(refuse.with);
      await bookmarkSet(repo, "main", next);
      advances.push([old, next]);
    },
    async leave(taskId, reason, declined) {
      left.push([taskId, reason]);
      if (declined) declines.push(taskId);
      else tasks.get(taskId)!.queued = false;
    },
    async sitOut(taskId, reason) {
      satOut.push([taskId, reason]);
      tasks.get(taskId)!.sitting = true;
    },
    async holdBack(taskId, notice) {
      heldBack.push([taskId, notice]);
    },
    async saveTests(taskId, tip, tests) {
      saved.push([taskId, tests]);
      const t = tasks.get(taskId);
      if (t !== undefined) t.tests = { tip, tests };
    },
    async checkpoint(step) {
      steps.push(step);
    },
  };
  const run = (resume?: RoundStep) => runRound(deps, cfg, repo, DESCRIBE, resume);
  return {
    repo, cfg, B, on, task, tasks, tipOf, line, deps, run, log, turns, created, discarded, advances, abandoned, left, declines, satOut,
    heldBack, steps, saved, offline, gone, act: (id: string, f: Behaviour) => behaviours.set(id, f),
    /** Makes `advance` refuse with `text` (null: as usual), with `main` where it is. */
    refuse: (text: string | null) => { refuse.with = text; },
    /** The merge task's head now (the repo's `@`). */
    head: async () => (await commitsIn(repo, "@", cfg))[0]!,
    /** Describes `commit` as `message`, as an agent would (its line's bookmark follows it). */
    describe: (commit: string, message: string) => jj(["describe", "-r", commit, "-m", message], repo),
  };
}

test("one task on top of main fast-forwards without a merge task", async () => {
  const { B, on, task, run, created, advances, turns, steps } = await fixture();
  const tip = await on(B, "add g", { "g.txt": "more g\n" });
  await task("t1", tip);

  expect(await run()).toEqual({ landed: tip, again: false, paused: null });
  expect(advances).toEqual([[B, tip]]);
  expect(created).toEqual([]);
  expect(turns).toEqual([]);
  expect(steps).toEqual([
    { step: "picking", batch: [], mergeTask: null },
    { step: "landing", batch: ["t1"], mergeTask: null },
  ]);
});

test("two clean tasks land as one checked merge", async () => {
  const { B, on, task, run, created, advances, turns, discarded, steps, head } = await fixture();
  const tip1 = await on(B, "first task", { "f.txt": edited(1, "ONE") });
  const tip2 = await on(B, "second task", { "f.txt": edited(7, "SEVEN") });
  await task("t1", tip1, { size: 2 });
  await task("t2", tip2);

  const result = await run();
  const L = await head();
  expect(result).toEqual({ landed: L.commitId, again: false, paused: null });
  expect(L.parents).toEqual([tip1, tip2]);
  expect(L.description.trim()).toBe("Merge the batch");
  expect(created).toEqual([{ projectId: "p", parents: [tip1, tip2], title: mergeTitle(["Task t1", "Task t2"]), batch: ["t1", "t2"] }]);
  expect(turns.map((t) => [t.taskId, t.kind])).toEqual([["m1", "merge"]]);
  expect(advances).toEqual([[B, L.commitId]]);
  // A merge task that landed is left to acceptance, which archives it.
  expect(discarded).toEqual([]);
  expect(steps).toEqual([
    { step: "picking", batch: [], mergeTask: null },
    { step: "checking", batch: ["t1", "t2"], mergeTask: null },
    { step: "checking", batch: ["t1", "t2"], mergeTask: "m1" },
    { step: "landing", batch: ["t1", "t2"], mergeTask: "m1" },
  ]);
});

/** A repo where `main` moved on (`M`, line 3 of f.txt) since `t2` started (`stale`, line 3 too), and `t1` is on `M`. */
async function movedOn() {
  const f = await fixture();
  const stale = await f.on(f.B, "mine", { "f.txt": edited(3, "mine") });
  const M = await f.on(f.B, "main moved", { "f.txt": edited(3, "main's") });
  await bookmarkSet(f.repo, "main", M);
  const fresh = await f.on(M, "add g", { "g.txt": "more g\n" });
  await f.task("t1", fresh, { base: [M] });
  await f.task("t2", stale, { size: 5 });
  return { ...f, stale, M, fresh };
}

test("a conflicting task gets a rebase turn after the batch lands", async () => {
  const { repo, on, line, run, log, turns, advances, satOut, steps, M, fresh, act } = await movedOn();
  let rebased = "";
  act("t2", async () => {
    // The agent rebases onto main and resolves the conflict its own way.
    rebased = await on(fresh, "mine, rebased", { "f.txt": edited(3, "mine, on main's") });
    await bookmarkSet(repo, line("t2"), rebased);
  });

  // The rebased task can go in the next round: another one starts.
  expect(await run()).toEqual({ landed: fresh, again: true, paused: null });
  expect(advances).toEqual([[M, fresh]]);
  expect(turns).toEqual([{ taskId: "t2", kind: "rebase", text: prepare(fresh) }]);
  expect(log).toEqual(["advance", "turn t2"]);
  expect(satOut).toEqual([]);
  expect(steps.at(-1)).toEqual({ step: "rebasing", batch: ["t2"], mergeTask: null });

  expect(await run()).toEqual({ landed: rebased, again: false, paused: null });
  expect(advances).toEqual([[M, fresh], [fresh, rebased]]);
});

test("a rebase turn that leaves the work conflicting sits the task out", async () => {
  const { run, turns, satOut, fresh } = await movedOn();

  expect(await run()).toEqual({ landed: fresh, again: false, paused: null });
  expect(turns.map((t) => [t.taskId, t.kind])).toEqual([["t2", "rebase"]]);
  expect(satOut).toEqual([["t2", "its work isn't on main after its prepare turn"]]);
});

test("decline takes a task off", async () => {
  const { B, on, task, tasks, run, turns, left, declines, satOut, advances, act } = await fixture();
  const draft = await on(B, "", { "f.txt": edited(1, "ONE") });
  const clean = await on(B, "add g", { "g.txt": "more g\n" });
  await task("t1", draft);
  await task("t2", clean);
  act("t1", async () => {
    // The holder takes the task off its queue as the decline is recorded.
    tasks.get("t1")!.queued = false;
    return { kind: "declined", reason: "main already does this" };
  });

  expect(await run()).toEqual({ landed: clean, again: false, paused: null });
  expect(turns).toEqual([{ taskId: "t1", kind: "describe", text: prepare(B) }]);
  expect(left).toEqual([["t1", "main already does this"]]);
  // Only recorded: the user may have accepted it again since.
  expect(declines).toEqual(["t1"]);
  expect(satOut).toEqual([]);
  expect(advances).toEqual([[B, clean]]);
});

test("a failed describe sits the task out", async () => {
  const { B, on, task, run, turns, satOut, left, advances, act } = await fixture();
  const draft = await on(B, "", { "f.txt": edited(1, "ONE") });
  await task("t1", draft);
  act("t1", async () => ({ kind: "failed", reason: "the agent crashed" }));

  expect(await run()).toEqual({ landed: null, again: false, paused: null });
  expect(turns.map((t) => [t.taskId, t.kind])).toEqual([["t1", "describe"]]);
  expect(satOut).toEqual([["t1", expect.stringContaining("the agent crashed")]]);
  expect(left).toEqual([]);
  expect(advances).toEqual([]);
});

test("a describe turn that leaves a revision undescribed sits the task out", async () => {
  const { B, on, task, run, satOut, advances } = await fixture();
  const draft = await on(B, "", { "f.txt": edited(1, "ONE") });
  await task("t1", draft);

  expect(await run()).toEqual({ landed: null, again: false, paused: null });
  expect(satOut).toEqual([["t1", expect.stringContaining("still undescribed or conflicted")]]);
  expect(advances).toEqual([]);
});


test("a prepared task lands in the round that prepared it, squashed and described", async () => {
  const { repo, B, on, task, line, tipOf, run, turns, steps, advances, act } = await fixture();
  const draft = await on(B, "", { "g.txt": "more g\n" });
  const left = await on(draft, "left", { "f.txt": edited(3, "L") });
  const right = await on(B, "right", { "f.txt": edited(3, "R") });
  const merge = await on(`${left} | ${right}`, "both sides");
  await task("t1", merge);
  const [conflicted] = await commitsIn(repo, merge);
  expect(conflicted!.conflict).toBe(true);
  act("t1", async () => {
    // The agent resolves the merge's conflict, and squashes its work into one described revision on main.
    const one = await on(B, "Add more g, both sides", { "g.txt": "more g\n", "f.txt": edited(3, "L and R") });
    await bookmarkSet(repo, line("t1"), one);
  });

  const result = await run();
  const tip = await tipOf("t1");
  expect(result).toEqual({ landed: tip, again: false, paused: null });
  expect(turns).toEqual([{ taskId: "t1", kind: "describe", text: prepare(B) }]);
  expect(steps[0]).toEqual({ step: "describing", batch: ["t1"], mergeTask: null });
  expect(advances).toEqual([[B, tip]]);
});

test("the train abandons a task's empty leftovers itself, and its test list follows", async () => {
  const { B, on, task, tipOf, run, abandoned, turns, advances, saved } = await fixture();
  const empty = await on(B, "");
  const first = await on(empty, "first", { "g.txt": "first\n" });
  await task("t1", first);

  const result = await run();
  const tip = await tipOf("t1");
  expect(abandoned).toEqual([["t1", [empty]]]);
  // No turn: its list is kept for the work the abandoning left.
  expect(turns).toEqual([]);
  expect(saved).toEqual([["t1", ["bun test"]]]);
  expect(tip).not.toBe(first);
  expect(result).toEqual({ landed: tip, again: false, paused: null });
  expect(advances).toEqual([[B, tip]]);
});

test("an offline node sits out and the rest lands", async () => {
  const { B, on, task, run, offline, turns, satOut, advances } = await fixture();
  const draft = await on(B, "", { "f.txt": edited(1, "ONE") });
  const clean = await on(B, "add g", { "g.txt": "more g\n" });
  await task("t1", draft, { size: 9 });
  await task("t2", clean);
  // t1's node went offline after the round read the queue.
  offline.set("t1", "laptop");

  expect(await run()).toEqual({ landed: clean, again: false, paused: null });
  expect(turns.map((t) => t.taskId)).toEqual(["t1"]);
  expect(satOut).toEqual([["t1", "waiting for laptop"]]);
  expect(advances).toEqual([[B, clean]]);
});

test("a foreign unqueued task holds back with the notice", async () => {
  const { B, on, task, run, heldBack, turns, advances, created } = await fixture();
  const mine = await on(B, "mine", { "g.txt": "mine\n" });
  const theirs = await on(B, "theirs", { "h.txt": "theirs\n" });
  // t1's agent merged t2's line, and t2 isn't queued.
  const merged = await on(`${mine} | ${theirs}`, "merge theirs");
  const clean = await on(B, "fix one", { "f.txt": edited(1, "ONE") });
  await task("t1", merged, { title: "Add mine", size: 9 });
  await task("t2", theirs, { title: "Add theirs", queued: false });
  await task("t3", clean);

  expect(await run()).toEqual({ landed: clean, again: false, paused: null });
  expect(heldBack).toEqual([["t1", "Add mine includes work from Add theirs, which isn't queued"]]);
  expect(turns).toEqual([]);
  expect(created).toEqual([]);
  expect(advances).toEqual([[B, clean]]);
});

test("a stacked pair lands once", async () => {
  const { B, on, task, run, created, advances, heldBack, turns } = await fixture();
  const lower = await on(B, "lower", { "f.txt": edited(2, "TWO") });
  // The upper task started on the lower one's line.
  const upper = await on(lower, "upper", { "g.txt": "upper\n" });
  await task("tl", lower, { size: 2 });
  await task("tu", upper, { size: 4, base: [lower] });

  expect(await run()).toEqual({ landed: upper, again: false, paused: null });
  // One move of the branch, to the upper tip, which carries the lower one: no merge task.
  expect(advances).toEqual([[B, upper]]);
  expect(created).toEqual([]);
  expect(turns).toEqual([]);
  expect(heldBack).toEqual([]);
});

test("a task of several revisions gets a prepare turn and lands as one", async () => {
  const { repo, B, on, task, line, tipOf, run, turns, advances, satOut, saved, act } = await fixture();
  const first = await on(B, "first", { "g.txt": "first\n" });
  const second = await on(first, "second", { "f.txt": edited(2, "TWO") });
  await task("t1", second);
  act("t1", async () => {
    // The agent squashes its two revisions into one.
    const one = await on(B, "First and second", { "g.txt": "first\n", "f.txt": edited(2, "TWO") });
    await bookmarkSet(repo, line("t1"), one);
    return { kind: "done", tests: ["bun test test/two.test.ts"] };
  });

  const result = await run();
  const tip = await tipOf("t1");
  expect(turns).toEqual([{ taskId: "t1", kind: "describe", text: prepare(B) }]);
  expect(satOut).toEqual([]);
  expect(saved).toEqual([["t1", ["bun test test/two.test.ts"]]]);
  expect(result).toEqual({ landed: tip, again: false, paused: null });
  expect(advances).toEqual([[B, tip]]);
});

test("a task that continues after landing is told so in its prepare turn, with what it will be sent", async () => {
  const { B, on, task, run, turns, satOut } = await fixture();
  await task("t1", await on(B, "fix one", { "f.txt": edited(1, "ONE") }), { size: 2, tests: null, continues: { then: null } });
  await task("t2", await on(B, "fix seven", { "f.txt": edited(7, "SEVEN") }), { tests: null, continues: { then: "deploy" } });
  await task("t3", await on(B, "add g", { "g.txt": "more g\n" }), { tests: null });

  expect((await run()).landed).not.toBeNull();
  expect(satOut).toEqual([]);
  const after = (then: string | null) => preparePrompt({ main: B, rewrite: "squash", describe: true, conflicted: [], after: { then } }, DESCRIBE);
  expect(turns.slice(0, 3).map((t) => [t.taskId, t.text])).toEqual([["t1", after(null)], ["t2", after("deploy")], ["t3", prepare(B)]]);
});

test("a rebase turn of a task that continues after landing is told so too", async () => {
  const { tasks, run, turns, fresh } = await movedOn();
  tasks.get("t2")!.continues = { then: "deploy" };
  await run();
  expect(turns).toEqual([{
    taskId: "t2", kind: "rebase",
    text: preparePrompt({ main: fresh, rewrite: "squash", describe: true, conflicted: [], after: { then: "deploy" } }, DESCRIBE),
  }]);
});

test("a task without a test list for its tip is prepared, and the merge agent gets the list it named", async () => {
  const { B, on, task, run, turns, satOut, act } = await fixture();
  // t1 has no list; t2's list is for another tip, so stale.
  await task("t1", await on(B, "fix one", { "f.txt": edited(1, "ONE") }), { size: 2, tests: null });
  await task("t2", await on(B, "fix seven", { "f.txt": edited(7, "SEVEN") }), { tests: { tip: B, tests: ["bun test old"] } });
  act("t1", async () => ({ kind: "done", tests: ["bun test test/one.test.ts"] }));
  act("t2", async () => ({ kind: "done", tests: ["bun test test/seven.test.ts"] }));

  const result = await run();
  expect(result.landed).not.toBeNull();
  expect(satOut).toEqual([]);
  expect(turns.slice(0, 2).map((t) => [t.taskId, t.kind, t.text])).toEqual([["t1", "describe", prepare(B)], ["t2", "describe", prepare(B)]]);
  const merge = turns.find((t) => t.kind === "merge")!;
  expect(merge.text).toContain("Task t1 (t1): `bun test test/one.test.ts`; Task t2 (t2): `bun test test/seven.test.ts`.");
});

test("a prepare turn that doesn't call ready sits the task out", async () => {
  const { B, on, task, run, satOut, advances, act } = await fixture();
  await task("t1", await on(B, "fix one", { "f.txt": edited(1, "ONE") }), { tests: null });
  act("t1", async () => ({ kind: "done" }));

  expect(await run()).toEqual({ landed: null, again: false, paused: null });
  expect(satOut).toEqual([["t1", "its prepare turn didn't call ready"]]);
  expect(advances).toEqual([]);
});

test("a prepare turn that leaves several revisions sits the task out", async () => {
  const { B, on, task, run, satOut, advances } = await fixture();
  const first = await on(B, "first", { "g.txt": "first\n" });
  await task("t1", await on(first, "second", { "f.txt": edited(2, "TWO") }));

  expect(await run()).toEqual({ landed: null, again: false, paused: null });
  expect(satOut).toEqual([["t1", "its work is still 2 revisions after its prepare turn"]]);
  expect(advances).toEqual([]);
});

test("a resumed round asks again a task whose test list was lost", async () => {
  const { B, on, task, run, turns, satOut } = await fixture();
  const tip = await on(B, "fix one", { "f.txt": edited(1, "ONE") });
  await task("t1", tip, { tests: null });

  // Its prepare turn ran before a restart; what it named was not kept.
  expect(await run({ step: "describing", batch: ["t1"], mergeTask: null })).toEqual({ landed: tip, again: false, paused: null });
  expect(turns.map((t) => [t.taskId, t.kind])).toEqual([["t1", "describe"]]);
  expect(satOut).toEqual([]);
});

test("a round resumed from a describe step of before the prepare turn asks again a task its old turn left unsquashed", async () => {
  const { B, on, task, run, turns, satOut } = await fixture();
  // Its old describe turn described two revisions, and named no tests.
  const first = await on(B, "first", { "g.txt": "first\n" });
  await task("t1", await on(first, "second", { "f.txt": edited(2, "TWO") }), { tests: null });

  await run({ step: "describing", batch: ["t1"], mergeTask: null });
  // Not sat out for what the old turn never asked: prepared, which (as its agent does nothing) sits it out now.
  expect(turns.map((t) => [t.taskId, t.kind, t.text])).toEqual([["t1", "describe", prepare(B)]]);
  expect(satOut).toEqual([["t1", "its work is still 2 revisions after its prepare turn"]]);
});

test("a task holding another's work keeps it, and the task it builds on is asked only for its tests", async () => {
  const { B, on, task, run, turns, satOut, advances } = await fixture();
  const lower = await on(B, "lower", { "f.txt": edited(2, "TWO") });
  // The upper task started on the lower one's line, and has two revisions of its own.
  const upper1 = await on(lower, "upper one", { "g.txt": "upper\n" });
  const upper = await on(upper1, "upper two", { "f.txt": edited(2, "TWO").replace("seven", "SEVEN") });
  await task("tl", lower, { size: 2, tests: null });
  await task("tu", upper, { size: 4, base: [lower], tests: null });

  expect(await run()).toEqual({ landed: upper, again: false, paused: null });
  const base = { main: B, conflicted: [] };
  expect(turns.map((t) => [t.taskId, t.text])).toEqual([
    ["tl", preparePrompt({ ...base, rewrite: "none", describe: false }, DESCRIBE)],
    ["tu", preparePrompt({ ...base, rewrite: "keep", describe: false }, DESCRIBE)],
  ]);
  // Not sat out for its two revisions: they hold the lower task's work.
  expect(satOut).toEqual([]);
  expect(advances).toEqual([[B, upper]]);
});

test("blame drops the culprit and lands the rest", async () => {
  const { repo, cfg, B, on, task, line, run, created, discarded, advances, turns, log, saved, act } = await fixture();
  const tip1 = await on(B, "first", { "f.txt": edited(1, "ONE") });
  const tip2 = await on(B, "second", { "f.txt": edited(4, "FOUR") });
  const tip3 = await on(B, "third", { "g.txt": "third\n" });
  await task("t1", tip1, { size: 3 });
  await task("t2", tip2, { size: 2 });
  await task("t3", tip3);
  act("merge", async ({ taskId }) => {
    if (taskId === "m1") return { kind: "blamed", task: "Task t2", reason: "test four fails" };
    await jj(["describe", "-m", "Merge first and third"], repo);
  });
  act("t2", async () => {
    // The agent fixes its work on the main that landed, and names the test it fixed.
    const fixed = await on("main", "second, fixed", { "f.txt": LINES.map((l, i) => (i === 0 ? "ONE\n" : i === 3 ? "FOUR, fixed\n" : l)).join("") });
    await bookmarkSet(repo, line("t2"), fixed);
    return { kind: "done", tests: ["bun test test/four.test.ts"] };
  });

  const result = await run();
  // What landed (the merge task's head, before the fix turn moved the repo's `@`).
  const [L] = await commitsIn(repo, advances[0]![1], cfg);
  // The culprit's fix turn ends: it can go in the next round.
  expect(result).toEqual({ landed: L!.commitId, again: true, paused: null });
  expect(created.map((c) => [c.batch, c.parents])).toEqual([[["t1", "t2", "t3"], [tip1, tip2, tip3]], [["t1", "t3"], [tip1, tip3]]]);
  expect(discarded).toEqual(["m1"]);
  expect(advances).toEqual([[B, L!.commitId]]);
  expect(L!.parents).toEqual([tip1, tip3]);
  // The fix turn opens with what the merge agent reported, and asks for a rebase onto the main that landed; the tests
  // its agent named are kept for its fixed work.
  expect(turns.at(-1)).toEqual({ taskId: "t2", kind: "fix", text: prepare(L!.commitId, "test four fails") });
  expect(log).toEqual(["create m1", "turn m1", "discard m1", "create m2", "turn m2", "advance", "turn t2"]);
  expect(saved).toEqual([["t2", ["bun test test/four.test.ts"]]]);
});

test("a frozen task that needs a rebase leaves", async () => {
  const { repo, B, on, task, run, left, turns, advances } = await fixture();
  const lower = await on(B, "lower", { "f.txt": edited(3, "lower") });
  // Another task (not queued) started on the lower task's line, which freezes it in the lower task's workspace.
  const upper = await on(lower, "upper", { "g.txt": "upper\n" });
  await task("tl", lower);
  await task("tu", upper, { base: [lower], queued: false });
  // main moved on, conflicting with the lower task.
  const M = await on(B, "main moved", { "f.txt": edited(3, "main's") });
  await bookmarkSet(repo, "main", M);

  expect(await run()).toEqual({ landed: null, again: false, paused: null });
  expect(left).toEqual([["tl", "another task builds on this work, so it can't rebase"]]);
  expect(turns).toEqual([]);
  expect(advances).toEqual([]);
});

test("a task archived or unqueued mid-round leaves and the round restarts", async () => {
  for (const gone of ["unqueued", "archived"] as const) {
    const { repo, B, on, task, tasks, run, created, discarded, advances, act } = await fixture();
    const tip1 = await on(B, "first", { "f.txt": edited(1, "ONE") });
    const tip2 = await on(B, "second", { "f.txt": edited(7, "SEVEN") });
    await task("t1", tip1, { size: 2 });
    await task("t2", tip2);
    act("merge", async () => {
      // While the batch is checked, the user unqueues t2, or it is archived.
      if (gone === "unqueued") tasks.get("t2")!.queued = false;
      else tasks.get("t2")!.archived = true;
      await jj(["describe", "-m", "Merge the batch"], repo);
    });

    // Nothing stale lands: the merge task is discarded, and the round starts over.
    expect(await run()).toEqual({ landed: null, again: true, paused: null });
    expect(discarded).toEqual(["m1"]);
    expect(advances).toEqual([]);

    // Without t2: t1 is a single head, landed as it is.
    expect(await run()).toEqual({ landed: tip1, again: false, paused: null });
    expect(advances).toEqual([[B, tip1]]);
    expect(created).toHaveLength(1);
  }
});

test("a branch that moved before landing starts the round over", async () => {
  const { repo, B, on, task, run, discarded, advances, act } = await fixture();
  const tip1 = await on(B, "first", { "f.txt": edited(1, "ONE") });
  const tip2 = await on(B, "second", { "f.txt": edited(7, "SEVEN") });
  await task("t1", tip1, { size: 2 });
  await task("t2", tip2);
  const pushed = await on(B, "pushed", { "g.txt": "pushed\n" });
  act("merge", async () => {
    await jj(["describe", "-m", "Merge the batch"], repo);
    // Someone pushes to main meanwhile.
    await bookmarkSet(repo, "main", pushed);
  });

  expect(await run()).toEqual({ landed: null, again: true, paused: null });
  expect(advances).toEqual([]);
  expect(discarded).toEqual(["m1"]);
});

test("BatchChanged from the merge turn rounds again without pausing", async () => {
  const { B, on, task, tasks, run, created, discarded, advances, satOut, left, log, act } = await fixture();
  const tip1 = await on(B, "first", { "f.txt": edited(1, "ONE") });
  const tip2 = await on(B, "second", { "f.txt": edited(7, "SEVEN") });
  await task("t1", tip1, { size: 2 });
  await task("t2", tip2);
  // While the merge agent checks the batch, the user unqueues t2: the conductor stops the check, and the merge turn
  // rejects so.
  act("merge", async () => {
    tasks.get("t2")!.queued = false;
    throw new BatchChanged("t2");
  });

  // Nothing pauses, nothing lands, nobody sits out or is taken off: the merge task is discarded, and the round starts over.
  expect(await run()).toEqual({ landed: null, again: true, paused: null });
  expect(discarded).toEqual(["m1"]);
  expect(satOut).toEqual([]);
  expect(left).toEqual([]);
  expect(advances).toEqual([]);
  expect(log).toEqual(["create m1", "turn m1", "discard m1"]);

  // Without t2: t1 is a single head, landed as it is.
  expect(await run()).toEqual({ landed: tip1, again: false, paused: null });
  expect(advances).toEqual([[B, tip1]]);
  expect(created).toHaveLength(1);
});

test("BatchChanged before the merge task is made, or as the batch lands, rounds again too", async () => {
  const { B, on, task, deps, run, created, discarded, advances, satOut, steps } = await fixture();
  const tip1 = await on(B, "first", { "f.txt": edited(1, "ONE") });
  const tip2 = await on(B, "second", { "f.txt": edited(7, "SEVEN") });
  await task("t1", tip1, { size: 2 });
  await task("t2", tip2);

  // A task left before the merge task was made: none is, so none is discarded.
  const create = deps.createMergeTask;
  deps.createMergeTask = async () => { throw new BatchChanged("t2"); };
  expect(await run()).toEqual({ landed: null, again: true, paused: null });
  expect(created).toEqual([]);
  expect(discarded).toEqual([]);

  // A task left as the check ended: the landing is refused so, and the merge task is discarded.
  deps.createMergeTask = create;
  const advance = deps.advance;
  deps.advance = async () => { throw new BatchChanged("t2"); };
  expect(await run()).toEqual({ landed: null, again: true, paused: null });
  expect(discarded).toEqual(["m1"]);
  expect(advances).toEqual([]);
  expect(satOut).toEqual([]);

  // The merge task can't be discarded as the check stops: the round rejects, its checkpoint still naming the merge task,
  // for the next round to discard.
  deps.advance = advance;
  deps.turn = async () => { throw new BatchChanged("t2"); };
  deps.discard = async () => { throw new Error("desk did not answer"); };
  await expect(run()).rejects.toThrow("desk did not answer");
  expect(steps.at(-1)).toEqual({ step: "checking", batch: ["t1", "t2"], mergeTask: "m2" });
  expect(created).toHaveLength(2);
});

test("a stuck check pauses, and the round resumed from it checks afresh", async () => {
  const { repo, B, on, task, run, created, discarded, advances, steps, head, act } = await fixture();
  const tip1 = await on(B, "first", { "f.txt": edited(1, "ONE") });
  const tip2 = await on(B, "second", { "f.txt": edited(7, "SEVEN") });
  await task("t1", tip1, { size: 2 });
  await task("t2", tip2);
  act("merge", async () => ({ kind: "failed", reason: "the agent crashed" }));

  expect(await run()).toEqual({ landed: null, again: false, paused: expect.stringContaining("the agent crashed") });
  // The stuck merge task is left for the user to open; the checkpoint names it.
  expect(discarded).toEqual([]);
  const last = steps.at(-1)!;
  expect(last).toEqual({ step: "checking", batch: ["t1", "t2"], mergeTask: "m1" });

  // Retry: the round resumed from that checkpoint discards it and checks with a fresh one.
  act("merge", async () => { await jj(["describe", "-m", "Merge the batch"], repo); });
  const result = await run(last);
  const L = await head();
  expect(result).toEqual({ landed: L.commitId, again: false, paused: null });
  expect(discarded).toEqual(["m1"]);
  expect(created).toHaveLength(2);
  expect(advances).toEqual([[B, L.commitId]]);
});

test("a task whose work can't be trial merged sits out, and the rest lands", async () => {
  const { B, on, task, run, satOut, advances } = await fixture();
  // Work with no history in common with main.
  const unrelated = await on("root()", "unrelated", { "x.txt": "x\n" });
  const clean = await on(B, "add g", { "g.txt": "more g\n" });
  await task("t1", unrelated, { size: 9, base: [] });
  await task("t2", clean);

  expect(await run()).toEqual({ landed: clean, again: false, paused: null });
  expect(satOut).toEqual([["t1", expect.stringContaining("could not be trial merged")]]);
  expect(advances).toEqual([[B, clean]]);
});

test("a task already on main is left out of the round", async () => {
  const { repo, B, on, task, run, created, advances, head } = await fixture();
  const landed = await on(B, "add g", { "g.txt": "more g\n" });
  const tip2 = await on(B, "fix one", { "f.txt": edited(1, "ONE") });
  const tip3 = await on(B, "fix seven", { "f.txt": edited(7, "SEVEN") });
  await task("t1", landed);
  await task("t2", tip2);
  await task("t3", tip3);
  // t1 landed, and its holder hasn't archived it yet: it is still queued.
  await bookmarkSet(repo, "main", landed);

  const result = await run();
  const L = await head();
  expect(result).toEqual({ landed: L.commitId, again: false, paused: null });
  expect(created).toEqual([{ projectId: "p", parents: [tip2, tip3, landed], title: mergeTitle(["Task t2", "Task t3"]), batch: ["t2", "t3"] }]);
  expect(advances).toEqual([[landed, L.commitId]]);
});

test("a task holding the work of one that left in the round is held back", async () => {
  const { B, on, task, run, left, heldBack, advances } = await fixture();
  const mine = await on(B, "mine", { "g.txt": "mine\n" });
  // tl's draft is undescribed, and tu merged tl's line, which freezes the draft in tl's workspace.
  const draft = await on(B, "", { "h.txt": "draft\n" });
  const merged = await on(`${mine} | ${draft}`, "merge a draft");
  await task("tu", merged, { title: "Use the draft", size: 9 });
  await task("tl", draft, { title: "Draft" });

  expect(await run()).toEqual({ landed: null, again: false, paused: null });
  expect(left).toEqual([["tl", expect.stringContaining("has no description, and it is not the task's to change")]]);
  // tu would land tl's undescribed draft.
  expect(heldBack).toEqual([["tu", "Use the draft includes work from Draft, which isn't queued"]]);
  expect(advances).toEqual([]);
});

test("blaming a contained task drops the task holding its work too", async () => {
  const { B, on, task, run, created, advances, left, turns, act } = await fixture();
  const lower = await on(B, "lower", { "f.txt": edited(2, "TWO") });
  const upper = await on(lower, "upper", { "g.txt": "upper\n" });
  const apart = await on(B, "apart", { "f.txt": edited(6, "SIX") });
  await task("tu", upper, { size: 4, base: [lower] });
  await task("tl", lower, { size: 2 });
  await task("tx", apart);
  act("merge", async () => ({ kind: "blamed", task: "Task tl", reason: "test two fails" }));

  expect(await run()).toEqual({ landed: apart, again: false, paused: null });
  // The lower tip is in the upper one: the merge's parents are the upper tip and the other task's.
  expect(created.map((c) => [c.batch, c.parents])).toEqual([[["tu", "tl", "tx"], [upper, apart]]]);
  // The upper task would land the blamed work: it waits, and the rest is one head.
  expect(advances).toEqual([[B, apart]]);
  // tl can't rebase what tu has built on: it leaves rather than get its fix turn.
  expect(left).toEqual([["tl", "another task builds on this work, so it can't rebase"]]);
  expect(turns.map((t) => t.taskId)).toEqual(["m1"]);
});

/** A commit on `parent` that renames f.txt to h.txt: git merges it cleanly with an edit of f.txt, jj conflicts. */
async function renameOf(f: Awaited<ReturnType<typeof fixture>>, parent: string): Promise<string> {
  await jj(["new", parent], f.repo);
  await rm(`${f.repo}/f.txt`);
  await Bun.write(`${f.repo}/h.txt`, LINES.join(""));
  await jj(["commit", "-m", "rename f"], f.repo);
  return commitOf(f.repo, "@-");
}

test("a batch whose real merge conflicts puts its smallest task back, and that one rebases when it is all that's left", async () => {
  const f = await fixture();
  const { repo, B, on, task, line, run, created, discarded, advances, turns, satOut, steps, act } = f;
  const renamed = await renameOf(f, B);
  const edit = await on(B, "fix seven", { "f.txt": edited(7, "SEVEN") });
  await task("t1", renamed, { size: 3 });
  await task("t2", edit);

  // git says the pair merges cleanly, jj's merge conflicts: m1 is discarded before its first turn, t2 waits, t1 lands.
  expect(await run()).toEqual({ landed: renamed, again: true, paused: null });
  expect(created.map((c) => c.batch)).toEqual([["t1", "t2"]]);
  expect(discarded).toEqual(["m1"]);
  expect(advances).toEqual([[B, renamed]]);
  expect(turns).toEqual([]);

  // Alone against main, t2's real merge still conflicts: no pause, a rebase turn.
  let rebased = "";
  act("t2", async () => {
    rebased = await on(renamed, "fix seven, rebased", { "h.txt": edited(7, "SEVEN") });
    await bookmarkSet(repo, line("t2"), rebased);
  });
  expect(await run()).toEqual({ landed: null, again: true, paused: null });
  expect(created.map((c) => c.batch)).toEqual([["t1", "t2"], ["t2"]]);
  expect(discarded).toEqual(["m1", "m2"]);
  expect(turns).toEqual([{ taskId: "t2", kind: "rebase", text: prepare(renamed) }]);
  expect(steps.at(-1)).toEqual({ step: "rebasing", batch: ["t2"], mergeTask: null });

  expect(await run()).toEqual({ landed: rebased, again: false, paused: null });
  expect(advances).toEqual([[B, renamed], [renamed, rebased]]);
  expect(satOut).toEqual([]);
});

test("a task whose real merge conflicts, and that isn't on main after its rebase turn, sits out", async () => {
  const f = await fixture();
  const { B, on, task, run, discarded, turns, satOut, advances } = f;
  const renamed = await renameOf(f, B);
  await bookmarkSet(f.repo, "main", renamed);
  // The agent leaves its work as it was: git still merges it cleanly with main.
  await task("t1", await on(B, "fix seven", { "f.txt": edited(7, "SEVEN") }));

  expect(await run()).toEqual({ landed: null, again: false, paused: null });
  expect(discarded).toEqual(["m1"]);
  expect(turns).toEqual([{ taskId: "t1", kind: "rebase", text: prepare(renamed) }]);
  expect(satOut).toEqual([["t1", "its work isn't on main after its prepare turn"]]);
  expect(advances).toEqual([]);
});

test("a lasting refusal pauses the train, after the turns the round owes", async () => {
  const { on, task, run, refuse, log, turns, discarded, advances, satOut, steps, M } = await movedOn();
  const other = await on(M, "fix one", { "f.txt": edited(1, "ONE") });
  await task("t3", other, { base: [M] });
  // main stays at M, and refuses whatever lands on it.
  refuse("main: its siblings must be merged first");

  // Not `again`: the next round would check the same batch, to the same refusal.
  expect(await run()).toEqual({ landed: null, again: false, paused: expect.stringContaining("main: its siblings must be merged first") });
  expect(advances).toEqual([]);
  // The merge task never outlives its batch, and the task to rebase still gets its turn onto main as it is.
  expect(discarded).toEqual(["m1"]);
  expect(turns.at(-1)).toEqual({ taskId: "t2", kind: "rebase", text: prepare(M) });
  expect(log.slice(-3)).toEqual(["advance", "discard m1", "turn t2"]);
  expect(satOut).toEqual([["t2", "its work isn't on main after its prepare turn"]]);
  expect(steps.at(-1)).toEqual({ step: "rebasing", batch: ["t2"], mergeTask: null });
});

test("a resumed round keeps the checkpoint while its merge task can't be reached, and counts only a gone one as gone", async () => {
  const { repo, B, on, task, run, created, discarded, advances, steps, offline, gone, head, act } = await fixture();
  const tip1 = await on(B, "first", { "f.txt": edited(1, "ONE") });
  const tip2 = await on(B, "second", { "f.txt": edited(7, "SEVEN") });
  await task("t1", tip1, { size: 2 });
  await task("t2", tip2);
  act("merge", async () => ({ kind: "failed", reason: "the agent crashed" }));
  expect((await run()).paused).toContain("the agent crashed");
  const last = steps.at(-1)!;
  expect(last).toEqual({ step: "checking", batch: ["t1", "t2"], mergeTask: "m1" });

  // Retry while m1's node is offline: whether m1 landed can't be told, so the round fails before it checkpoints anything.
  offline.set("m1", "desk");
  act("merge", async () => { await jj(["describe", "-m", "Merge the batch"], repo); });
  await expect(run(last)).rejects.toBeInstanceOf(NodeOffline);
  expect(steps.at(-1)).toBe(last);
  expect(created).toHaveLength(1);
  expect(discarded).toEqual([]);

  // The user deleted m1 meanwhile: gone, so nothing is left to discard, and a fresh merge task checks the batch.
  offline.delete("m1");
  gone.add("m1");
  const result = await run(last);
  const L = await head();
  expect(result).toEqual({ landed: L.commitId, again: false, paused: null });
  expect(discarded).toEqual([]);
  expect(created).toHaveLength(2);
  expect(advances).toEqual([[B, L.commitId]]);
});
