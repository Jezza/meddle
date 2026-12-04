// Rows: where every line and branch points, carried in pool sync and relayed by every node. Each row has one writer,
// who numbers its writes with `seq`: a write uses one above the highest seq seen for its key, so a node that lost its
// data but kept its id never writes a row that loses to its own older one.
// - A line row, keyed (project, task, name), is written by the task's holder; the greater (epoch, seq) wins.
// - A branch row, keyed (project, branch, node), is written by that node; the greater seq wins.
// Equal on those, the greater content wins, so that every node settles on the same row.
// A line row also says when its task was queued for the project's train (`queuedAt`), the holder's to write
// (`setQueued`). It is not part of the content: a row without it (a copy relayed by a node of a meddle before queues)
// never beats one with it, and a write that says nothing of it keeps the one stored. `continues` goes with `queuedAt`:
// whether the task continues once its work lands rather than being archived. `then` goes with `continues`: what the
// task is sent once its work has landed (`Then`), kept only on a row that continues, and gone with the queue.
// A peer's branch row waits (`branch_rows_waiting`) until this node holds the commit it names, and only then is it
// used and relayed: a push is seen nowhere its commit is not, so no node judges a push against a row it can't read,
// and every node that hands a row on can hand its commit on too. A waiting row's seq still counts for its writer's
// next row here.
// No row of a removed project (`removed.ts`) is taken or written: a merge skips it, a write refuses it.
import type { Database } from "bun:sqlite";
import type { Subscribable } from "@earendil-works/chord";
import type { Attachment } from "../blobs/attachment";
import { COMMIT_ID, SAFE_ID } from "../tasks/provision";
import { shortId } from "./ids";
import { isRemoved, removedIds } from "./removed";

/**
 * What a task accepted to continue is sent once its work has landed, and whose words they are: `user`, given with the
 * accept; `agent`, left by the task's agent in its prepare turn (`ready`'s `then`).
 */
export type Then = { text: string; attachments: Attachment[]; by: "user" | "agent" };

/** A branch row, named by its writer and seq: what a branch row's `drops` list. */
export type RowRef = { node: string; seq: number };

/**
 * Where line `name` of task `task` points: `commit` null is released; `base` are its base commits; `queuedAt` is when
 * the task was queued for the project's train (the line of the project's own name carries it), null for not queued;
 * `continues`, that the task continues once its work lands (Accept & continue), never with `queuedAt` null; `then`,
 * what it is sent once its work has landed, null for nothing, never with `continues` false.
 */
export type LineRow = {
  project: string; task: string; name: string; holder: string; epoch: number; seq: number;
  commit: string | null; base: string[]; archived: boolean; queuedAt: string | null; continues: boolean; then: Then | null;
};

/**
 * A line row as a peer sends it: no `queuedAt` from a node of a meddle before queues, no `continues` from one before
 * it, no `then` from one before that; a `then` whose `by` this meddle does not know is checked as the row is merged.
 */
export type LineRowIn = Omit<LineRow, "queuedAt" | "continues" | "then"> & {
  queuedAt?: string | null; continues?: boolean; then?: (Omit<Then, "by"> & { by: string }) | null;
};

/** Where node `node` puts branch `branch`: `commit` null is deleted; `drops` are the rows it replaced. */
export type BranchRow = { project: string; branch: string; node: string; seq: number; commit: string | null; drops: RowRef[] };

type LineRecord = {
  project: string; task: string; name: string; holder: string; epoch: number; seq: number; commit_id: string | null;
  base: string; archived: number; queued_at: string | null; continues: number | null; then_prompt: string | null;
  seen_seq: number;
};

type BranchRecord = { project: string; branch: string; node: string; seq: number; commit_id: string | null; drops: string };

const listeners = new Set<(project: string) => void>();

/** Fires with a project's id after a write or a merge changed one of its rows on this node. */
export const rowChanges: Subscribable<string> = {
  subscribe(cb) {
    listeners.add(cb);
    return () => { listeners.delete(cb); };
  },
};

/** A Subscribable of `T` and the call that tells its listeners, each failure of one its own. */
export function topic<T>(): { subscribable: Subscribable<T>; tell(value: T): void } {
  const subscribers = new Set<(value: T) => void>();
  return {
    subscribable: {
      subscribe(cb) {
        subscribers.add(cb);
        return () => { subscribers.delete(cb); };
      },
    },
    tell(value) {
      for (const cb of [...subscribers]) {
        try {
          cb(value);
        } catch {
          // A listener's failure is its own; the others still hear of the change.
        }
      }
    },
  };
}

const branchTopic = topic<string>();
const lineTopic = topic<{ project: string; task: string }>();

/** Fires with a project's id after a write or a merge changed one of its branch rows on this node (and `rowChanges`). */
export const branchChanges: Subscribable<string> = branchTopic.subscribable;

/** Fires with a line row's project and task after a write or a merge changed it on this node (and `rowChanges`). */
export const lineChanges: Subscribable<{ project: string; task: string }> = lineTopic.subscribable;

function changed(projects: Iterable<string>): void {
  for (const project of projects) {
    for (const cb of [...listeners]) {
      try {
        cb(project);
      } catch {
        // A listener's failure is its own; the others still hear of the change.
      }
    }
  }
}

/** Tells `rowChanges` and `lineChanges` of the line rows changed, given as `[project, task]` keys. */
function linesChanged(keys: Iterable<string>): void {
  const pairs = [...keys].map((k) => JSON.parse(k) as [string, string]);
  changed(new Set(pairs.map(([project]) => project)));
  for (const [project, task] of pairs) lineTopic.tell({ project, task });
}

/** Tells `rowChanges` and `branchChanges` of the projects whose branch rows changed. */
function branchesChanged(projects: Iterable<string>): void {
  const all = [...projects];
  changed(all);
  for (const project of all) branchTopic.tell(project);
}

/** A name `git check-ref-format --branch` accepts (without expanding `@{-n}`, which is refused). */
function isBranchName(name: string): boolean {
  if (name === "" || name.startsWith("-") || name === "HEAD" || name.endsWith(".")) return false;
  if (/[\x00-\x20\x7f~^:?*[\\]/.test(name) || name.includes("..") || name.includes("@{")) return false;
  return name.split("/").every((part) => part !== "" && !part.startsWith(".") && !part.endsWith(".lock"));
}

function isCommit(commit: unknown): commit is string {
  return typeof commit === "string" && COMMIT_ID.test(commit);
}

/** Whether `t` is a `Then` as a node writes it: a text, attachments each with its four fields, and whose it is. */
function isThen(t: unknown): t is Then {
  if (typeof t !== "object" || t === null) return false;
  const { text, attachments, by } = t as { text?: unknown; attachments?: unknown; by?: unknown };
  return typeof text === "string" && (by === "user" || by === "agent") && Array.isArray(attachments)
    && attachments.every((a: unknown) => {
      if (typeof a !== "object" || a === null) return false;
      const { hash, name, type, size } = a as { hash?: unknown; name?: unknown; type?: unknown; size?: unknown };
      return typeof hash === "string" && typeof name === "string" && typeof type === "string" && typeof size === "number";
    });
}

/** `t` with only the fields a `Then` has, in one order, so that two equal ones compare (and serialise) equal. */
function thenOf(t: Then): Then {
  return {
    text: t.text, attachments: t.attachments.map(({ hash, name, type, size }) => ({ hash, name, type, size })), by: t.by,
  };
}

/** A peer's line row as this node stores it, or null when no node would write it. */
function acceptLine(r: LineRowIn): LineRow | null {
  const ok = typeof r.project === "string"
    && typeof r.task === "string" && SAFE_ID.test(r.task)
    && typeof r.name === "string"
    && typeof r.holder === "string"
    && Number.isSafeInteger(r.epoch) && Number.isSafeInteger(r.seq)
    && (r.commit === null || isCommit(r.commit))
    && Array.isArray(r.base) && r.base.every(isCommit)
    && typeof r.archived === "boolean"
    && (r.queuedAt === undefined || r.queuedAt === null || typeof r.queuedAt === "string")
    && (r.continues === undefined || typeof r.continues === "boolean")
    && (r.then === undefined || r.then === null || isThen(r.then));
  if (!ok) return null;
  const queuedAt = r.queuedAt ?? null;
  const continues = queuedAt !== null && r.continues === true;
  return {
    project: r.project, task: r.task, name: r.name, holder: r.holder, epoch: r.epoch, seq: r.seq, commit: r.commit,
    base: [...r.base], archived: r.archived, queuedAt, continues,
    then: continues && isThen(r.then) ? thenOf(r.then) : null,
  };
}

/** A peer's branch row as this node stores it, or null when no node would write it. */
function acceptBranch(r: BranchRow): BranchRow | null {
  const ok = typeof r.project === "string"
    && typeof r.branch === "string" && isBranchName(r.branch) && !r.branch.startsWith("meddle/")
    && typeof r.node === "string"
    && Number.isSafeInteger(r.seq)
    && (r.commit === null || isCommit(r.commit))
    && Array.isArray(r.drops)
    && r.drops.every((d) => typeof d === "object" && d !== null && typeof d.node === "string" && Number.isSafeInteger(d.seq));
  if (!ok) return null;
  return {
    project: r.project, branch: r.branch, node: r.node, seq: r.seq, commit: r.commit,
    drops: r.drops.map((d) => ({ node: d.node, seq: d.seq })),
  };
}

function lineOf(r: LineRecord): LineRow {
  const continues = r.queued_at !== null && r.continues === 1;
  return {
    project: r.project, task: r.task, name: r.name, holder: r.holder, epoch: r.epoch, seq: r.seq, commit: r.commit_id,
    base: JSON.parse(r.base) as string[], archived: r.archived !== 0, queuedAt: r.queued_at, continues,
    then: continues && r.then_prompt !== null ? JSON.parse(r.then_prompt) as Then : null,
  };
}

function branchOf(r: BranchRecord): BranchRow {
  return { project: r.project, branch: r.branch, node: r.node, seq: r.seq, commit: r.commit_id, drops: JSON.parse(r.drops) as RowRef[] };
}

function lineRecord(db: Database, project: string, task: string, name: string): LineRecord | null {
  return db.query<LineRecord, [string, string, string]>("SELECT * FROM line_rows WHERE project = ? AND task = ? AND name = ?")
    .get(project, task, name);
}

type BranchTable = "branch_rows" | "branch_rows_waiting";

function branchRecord(db: Database, project: string, branch: string, node: string, table: BranchTable = "branch_rows"): BranchRecord | null {
  return db.query<BranchRecord, [string, string, string]>(`SELECT * FROM ${table} WHERE project = ? AND branch = ? AND node = ?`)
    .get(project, branch, node);
}

function putLine(db: Database, r: LineRow, seenSeq: number): void {
  const continuing = r.queuedAt !== null && r.continues;
  db.query(
    `INSERT INTO line_rows (project, task, name, holder, epoch, seq, commit_id, base, archived, queued_at, continues,
       then_prompt, seen_seq)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (project, task, name) DO UPDATE SET holder = excluded.holder, epoch = excluded.epoch,
       seq = excluded.seq, commit_id = excluded.commit_id, base = excluded.base, archived = excluded.archived,
       queued_at = excluded.queued_at, continues = excluded.continues, then_prompt = excluded.then_prompt,
       seen_seq = excluded.seen_seq`,
  ).run(
    r.project, r.task, r.name, r.holder, r.epoch, r.seq, r.commit, JSON.stringify(r.base), r.archived ? 1 : 0, r.queuedAt,
    continuing ? 1 : null, continuing && r.then !== null ? JSON.stringify(thenOf(r.then)) : null, seenSeq,
  );
}

function putBranch(db: Database, r: BranchRow, table: BranchTable = "branch_rows"): void {
  db.query(
    `INSERT INTO ${table} (project, branch, node, seq, commit_id, drops) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (project, branch, node) DO UPDATE SET seq = excluded.seq, commit_id = excluded.commit_id,
       drops = excluded.drops`,
  ).run(r.project, r.branch, r.node, r.seq, r.commit, JSON.stringify(r.drops));
}

function deleteBranch(db: Database, r: Pick<BranchRow, "project" | "branch" | "node">, table: BranchTable): void {
  db.query(`DELETE FROM ${table} WHERE project = ? AND branch = ? AND node = ?`).run(r.project, r.branch, r.node);
}

/**
 * Everything a line row carries but its key, epoch, seq, `queuedAt`, `continues` and `then`, as one comparable string.
 * Not those: a copy of a row relayed by a node that does not know them has none, and must not beat the row it came from.
 */
function lineContent(r: LineRow): string {
  return JSON.stringify([r.holder, r.commit, r.base, r.archived]);
}

/** Everything a branch row carries but its key and seq, as one comparable string. */
function branchContent(r: BranchRow): string {
  return JSON.stringify([r.commit, r.drops]);
}

/**
 * Whether line row `r` wins over `local`, of the same key: the greater (epoch, seq), then the greater content, then
 * the greater `queuedAt` (none the least), then `continues` over not, then the greater `then` (none the least), so that
 * a copy without the queue (or without `continues`, or `then`) never clears it, and every node settles on the row with
 * it.
 */
function lineWins(r: LineRow, local: LineRow): boolean {
  if (r.epoch !== local.epoch) return r.epoch > local.epoch;
  if (r.seq !== local.seq) return r.seq > local.seq;
  const [content, localContent] = [lineContent(r), lineContent(local)];
  if (content !== localContent) return content > localContent;
  const [queuedAt, localQueuedAt] = [r.queuedAt ?? "", local.queuedAt ?? ""];
  if (queuedAt !== localQueuedAt) return queuedAt > localQueuedAt;
  if (r.continues !== local.continues) return r.continues;
  const then = (row: LineRow) => (row.then === null ? "" : JSON.stringify(thenOf(row.then)));
  return then(r) > then(local);
}

/** Whether branch row `r` wins over `local`, of the same key: the greater seq, then the greater content. */
function branchWins(r: BranchRow, local: BranchRow): boolean {
  if (r.seq !== local.seq) return r.seq > local.seq;
  return branchContent(r) > branchContent(local);
}

/** Throws `project <short id> was removed` when `project` is on the removed list: no row of it is written. */
function refuseRemoved(db: Database, project: string): void {
  if (isRemoved(db, project)) throw new Error(`project ${shortId(project)} was removed`);
}

/**
 * Merges a peer's line rows: per (project, task, name), the greater (epoch, seq) wins, then the greater content.
 * A row of a removed project is skipped (not counted as rejected). `changed` are the projects whose rows changed;
 * `rejected` counts the rows dropped (a task id failing `SAFE_ID`, a commit or base that is not 40 or 64 hex
 * characters, an epoch or seq that is not an integer, a `queuedAt` that is neither a string nor null, a `continues`
 * that is not a boolean, a `then` that is neither null nor a `Then`, a malformed field).
 */
export function mergeLineRows(db: Database, rows: readonly LineRowIn[]): { changed: string[]; rejected: number } {
  const projects = new Set<string>();
  const keys = new Set<string>();
  let rejected = 0;
  db.transaction(() => {
    const removed = removedIds(db);
    for (const row of rows) {
      const r = acceptLine(row);
      if (r === null) {
        rejected++;
        continue;
      }
      if (removed.has(r.project)) continue;
      const local = lineRecord(db, r.project, r.task, r.name);
      if (local === null || lineWins(r, lineOf(local))) {
        putLine(db, r, Math.max(r.seq, local?.seen_seq ?? r.seq));
        projects.add(r.project);
        keys.add(JSON.stringify([r.project, r.task]));
      } else if (r.seq > local.seen_seq) {
        // A losing row's seq is still seen: the line's next write goes above it.
        db.query("UPDATE line_rows SET seen_seq = ? WHERE project = ? AND task = ? AND name = ?").run(r.seq, r.project, r.task, r.name);
      }
    }
  }).immediate();
  linesChanged(keys);
  return { changed: [...projects], rejected };
}

/**
 * Merges a peer's branch rows: per (project, branch, node), the greater seq wins, then the greater content. A winning
 * row waits (`waitingBranchRows`) until `settleBranchRows` admits it. `changed` are the projects with a row waiting
 * anew (`rowChanges` fires for each, so that the applier fetches its commit); a row of a removed project is skipped
 * (not counted as rejected); `rejected` counts the rows dropped (a branch name failing `git check-ref-format --branch`
 * or under `meddle/`, a commit that is not 40 or 64 hex characters, a seq or a drop's seq that is not an integer, a
 * malformed field).
 */
export function mergeBranchRows(db: Database, rows: readonly BranchRow[]): { changed: string[]; rejected: number } {
  const projects = new Set<string>();
  let rejected = 0;
  db.transaction(() => {
    const removed = removedIds(db);
    for (const row of rows) {
      const r = acceptBranch(row);
      if (r === null) {
        rejected++;
        continue;
      }
      if (removed.has(r.project)) continue;
      const local = branchRecord(db, r.project, r.branch, r.node);
      if (local !== null && !branchWins(r, branchOf(local))) continue;
      const waiting = branchRecord(db, r.project, r.branch, r.node, "branch_rows_waiting");
      if (waiting !== null && !branchWins(r, branchOf(waiting))) continue;
      putBranch(db, r, "branch_rows_waiting");
      projects.add(r.project);
    }
  }).immediate();
  changed(projects);
  return { changed: [...projects], rejected };
}

function listBranchTable(db: Database, table: BranchTable, project: string): BranchRow[] {
  return db.query<BranchRecord, [string]>(`SELECT * FROM ${table} WHERE project = ? ORDER BY branch, node`).all(project).map(branchOf);
}

/**
 * A project's branch rows waiting to be admitted, by branch and node: each a peer's row newer than its key's row in
 * `listBranchRows`, if any, until the applier's next `settleBranchRows` (and after it while its commit is not here).
 */
export function waitingBranchRows(db: Database, project: string): BranchRow[] {
  return listBranchTable(db, "branch_rows_waiting", project);
}

/**
 * Admits each of project `project`'s waiting branch rows that is newer than its key's row and either deleted or at a
 * commit of `present` (commits this node holds), and lets go of each its key's row beats. True (and `branchChanges`
 * fires) when the rows `listBranchRows` lists changed.
 */
export function settleBranchRows(db: Database, project: string, present: ReadonlySet<string>): boolean {
  const moved = db.transaction(() => {
    let changes = false;
    for (const w of listBranchTable(db, "branch_rows_waiting", project)) {
      const local = branchRecord(db, project, w.branch, w.node);
      const wins = local === null || branchWins(w, branchOf(local));
      if (wins && w.commit !== null && !present.has(w.commit)) continue;
      if (wins) putBranch(db, w);
      deleteBranch(db, w, "branch_rows_waiting");
      changes ||= wins;
    }
    return changes;
  }).immediate();
  if (moved) branchesChanged([project]);
  return moved;
}

/** The line rows, of one project and one task of it when given, by project, task and name. */
export function listLineRows(db: Database, project?: string, task?: string): LineRow[] {
  const where: string[] = [];
  const args: string[] = [];
  if (project !== undefined) {
    where.push("project = ?");
    args.push(project);
  }
  if (task !== undefined) {
    where.push("task = ?");
    args.push(task);
  }
  const clause = where.length === 0 ? "" : `WHERE ${where.join(" AND ")}`;
  return db.query<LineRecord, string[]>(`SELECT * FROM line_rows ${clause} ORDER BY project, task, name`).all(...args).map(lineOf);
}

/** The branch rows of a project (not the ones waiting for their commits), of one branch when given, by branch and node. */
export function listBranchRows(db: Database, project: string, branch?: string): BranchRow[] {
  const rows = branch === undefined
    ? db.query<BranchRecord, [string]>("SELECT * FROM branch_rows WHERE project = ? ORDER BY branch, node").all(project)
    : db.query<BranchRecord, [string, string]>("SELECT * FROM branch_rows WHERE project = ? AND branch = ? ORDER BY node").all(project, branch);
  return rows.map(branchOf);
}

/** Every branch row of every project (not the ones waiting for their commits), by project, branch and node: what pool sync carries. */
export function allBranchRows(db: Database): BranchRow[] {
  return db.query<BranchRecord, []>("SELECT * FROM branch_rows ORDER BY project, branch, node").all().map(branchOf);
}

/**
 * Writes a line row (this node being its holder) at one above the highest seq seen for the line. A `row` that does not
 * say `queuedAt` keeps the one the line has, `continues` and `then` with it (none for a line with no row yet): only
 * `setQueued` and `setThen` change the queue.
 */
export function writeLineRow(
  db: Database,
  row: Omit<LineRow, "seq" | "queuedAt" | "continues" | "then"> & { queuedAt?: string | null; continues?: boolean; then?: Then | null },
): LineRow {
  const written = db.transaction(() => {
    refuseRemoved(db, row.project);
    const local = lineRecord(db, row.project, row.task, row.name);
    const kept = row.queuedAt === undefined;
    const stored = local === null ? null : lineOf(local);
    const queuedAt = kept ? stored?.queuedAt ?? null : row.queuedAt!;
    const continues = queuedAt !== null && (kept ? stored?.continues === true : row.continues === true);
    // seen_seq is never below the stored row's seq.
    const r: LineRow = {
      project: row.project, task: row.task, name: row.name, holder: row.holder, epoch: row.epoch,
      seq: (local?.seen_seq ?? 0) + 1, commit: row.commit, base: [...row.base], archived: row.archived, queuedAt,
      continues, then: !continues ? null : kept ? stored?.then ?? null : row.then == null ? null : thenOf(row.then),
    };
    putLine(db, r, r.seq);
    return r;
  }).immediate();
  linesChanged([JSON.stringify([written.project, written.task])]);
  return written;
}

/**
 * Sets when line `name` of task `task` was queued (null: not queued), whether it `continues` once its work lands
 * (never when not queued), and what it is sent `then` (kept only with `continues`), as its holder: the row is written
 * at one above the highest seq seen for the line, everything else as it is. Throws when this node has no row of the
 * line.
 */
export function setQueued(
  db: Database, project: string, task: string, name: string, queuedAt: string | null, continues = false,
  then: Then | null = null,
): LineRow {
  return rewriteLine(db, project, task, name, (row) => {
    const continuing = queuedAt !== null && continues;
    return { ...row, queuedAt, continues: continuing, then: continuing && then !== null ? thenOf(then) : null };
  });
}

/**
 * Sets what the task of line `name` of task `task`, queued to continue, is sent once its work lands (null for nothing),
 * as its holder: the row is written at one above the highest seq seen for the line, everything else as it is. Throws
 * when this node has no row of the line, or the row is not queued to continue.
 */
export function setThen(db: Database, project: string, task: string, name: string, then: Then | null): LineRow {
  return rewriteLine(db, project, task, name, (row) => {
    if (!row.continues) throw new Error(`line row ${project}/${task}/${name} is not queued to continue`);
    return { ...row, then: then === null ? null : thenOf(then) };
  });
}

/** Writes this node's row of a line as `change` makes the stored one, one above the highest seq seen for it. */
function rewriteLine(db: Database, project: string, task: string, name: string, change: (row: LineRow) => LineRow): LineRow {
  const written = db.transaction(() => {
    refuseRemoved(db, project);
    const local = lineRecord(db, project, task, name);
    if (local === null) throw new Error(`no line row ${project}/${task}/${name}`);
    const r: LineRow = { ...change(lineOf(local)), seq: local.seen_seq + 1 };
    putLine(db, r, r.seq);
    return r;
  }).immediate();
  linesChanged([JSON.stringify([written.project, written.task])]);
  return written;
}

/**
 * Writes this node's row of a branch at one above the highest seq seen for it, a waiting row's included. A waiting row
 * of this node's own (its row come back from a peer after this node lost it) is replaced, its drops kept: every node
 * holding it still counts what it dropped, and a push carries its row's drops on.
 */
export function writeBranchRow(db: Database, selfId: string, row: Omit<BranchRow, "seq" | "node">): BranchRow {
  const written = db.transaction(() => {
    refuseRemoved(db, row.project);
    const local = branchRecord(db, row.project, row.branch, selfId);
    const waiting = branchRecord(db, row.project, row.branch, selfId, "branch_rows_waiting");
    const drops = new Map<string, RowRef>();
    for (const d of [...row.drops, ...(waiting === null ? [] : branchOf(waiting).drops)]) {
      drops.set(JSON.stringify([d.node, d.seq]), { node: d.node, seq: d.seq });
    }
    // The greater seq always wins, so the stored rows have the highest seq seen.
    const r: BranchRow = {
      project: row.project, branch: row.branch, node: selfId, seq: Math.max(local?.seq ?? 0, waiting?.seq ?? 0) + 1,
      commit: row.commit, drops: [...drops.values()],
    };
    putBranch(db, r);
    if (waiting !== null) deleteBranch(db, r, "branch_rows_waiting");
    return r;
  }).immediate();
  branchesChanged([written.project]);
  return written;
}

/** Deletes every row of `projectId` (its line rows, branch rows, waiting branch rows and its memory's head rows) in one transaction, and tells `rowChanges`. */
export function deleteProjectRows(db: Database, projectId: string): void {
  db.transaction(() => {
    for (const table of ["line_rows", "branch_rows", "branch_rows_waiting"]) db.query(`DELETE FROM ${table} WHERE project = ?`).run(projectId);
    for (const table of ["scope_heads", "scope_heads_waiting"]) db.query(`DELETE FROM ${table} WHERE scope = ?`).run(`memory/${projectId}`);
  }).immediate();
  changed([projectId]);
}
