import type { Database } from "bun:sqlite";
import { shortId } from "./ids";
import { DEFAULT_POOL_NAME, poolKey } from "./secret";

/**
 * A project a node holds (its own or a replica), as the rest of the pool sees it. `defaultBranch`: absent (an older
 * node's summary) reads as none.
 */
export type NodeProject = { id: string; name: string; home: string; defaultBranch?: string | null };

/**
 * A node's link with one peer it is connected to, as the node reports it: whether its connection goes through a relay,
 * its round trip in ms (null until measured), since when the node has had nothing from the peer's pool (an ISO time,
 * null while it is in step), and why its link to the peer's pool last closed (null when it has been held since).
 */
export type PeerLink = { relay: boolean; rttMs: number | null; behindSince: string | null; closed: string | null };

/**
 * What a node reports about itself to the rest of the pool. `running`: its tasks in state `running` or `waiting`;
 * `limit`: how many may run at once (0 is no limit); `projects`: every project it holds; `attachments`: whether it takes
 * prompts with attachments; `mergeStarts`: whether it starts a task on a merge of several commits (`Start.parents`);
 * `acceptContinue`: whether it takes Accept & continue; `acceptThen`: whether it takes a prompt for after the work
 * lands with it (`accept`'s `then`); `createPermissionMode`: whether it takes a permission mode with a new task
 * (`createTaskAt`'s `permissionMode`); `links`: its link with each peer it is connected to, by node id. A node of an
 * older meddle reports none of the nine: they read as 0, 0, [], false, false, false, false, false and {}
 * (`withSummaryDefaults`).
 */
export type NodeSummary = {
  hostname: string; version: string; claudeCodeVersion: string; hostsTasks: boolean; taskCount: number;
  running: number; limit: number; projects: NodeProject[]; attachments: boolean; mergeStarts: boolean; acceptContinue: boolean;
  acceptThen: boolean; createPermissionMode: boolean; links: Record<string, PeerLink>;
};

/**
 * A summary as a peer may send it: an older meddle's has no `running`, `limit`, `projects`, `attachments`,
 * `mergeStarts`, `acceptContinue`, `acceptThen`, `createPermissionMode` or `links`.
 */
export type WireSummary = Omit<
  NodeSummary,
  "running" | "limit" | "projects" | "attachments" | "mergeStarts" | "acceptContinue" | "acceptThen" | "createPermissionMode" | "links"
> & {
  running?: number; limit?: number; projects?: NodeProject[]; attachments?: boolean; mergeStarts?: boolean; acceptContinue?: boolean;
  acceptThen?: boolean; createPermissionMode?: boolean; links?: Record<string, PeerLink>;
};

/**
 * A summary with what an older peer left out filled in: nothing running, no limit, no projects, no attachments, no
 * merge starts, no Accept & continue, no prompt for after landing, no permission mode with a new task, no links.
 */
export function withSummaryDefaults(s: WireSummary): NodeSummary {
  return {
    ...s, running: s.running ?? 0, limit: s.limit ?? 0, projects: s.projects ?? [], attachments: s.attachments ?? false,
    mergeStarts: s.mergeStarts ?? false, acceptContinue: s.acceptContinue ?? false, acceptThen: s.acceptThen ?? false,
    createPermissionMode: s.createPermissionMode ?? false, links: s.links ?? {},
  };
}

/** An iroh endpoint address in JSON form: `id` is the node id. */
export type WireAddr = { id: string; relay: string | null; direct: string[] };

/**
 * One node of the pool. `status`, `hostname`, `updatedAt` and `addedBy` are membership, merged
 * last-writer-wins on `updatedAt`; `summary`, `lastSeenAt` and `lastAddr` are presence, the node's own word about
 * itself, merged on `lastSeenAt`; `reachedAt` and `reachedAddr` are the newest report by any member of a connection
 * with the node (a member reports each node it is connected to, with the address it sees), merged on `reachedAt`.
 */
export type RosterRow = {
  nodeId: string; hostname: string; status: "member" | "removed"; updatedAt: string; addedBy: string;
  summary: NodeSummary | null; lastSeenAt: string | null; lastAddr: WireAddr | null;
  reachedAt: string | null; reachedAddr: WireAddr | null;
};

/**
 * The name `row`'s node goes by. Another node's is the hostname in its latest summary, its own word, which follows a
 * rename; the roster's hostname is what the node was called when the row was made, kept with its membership. This
 * node's own (`selfId`) is the roster's, which `ensurePool` refreshes at every start.
 */
export function rosterName(row: Pick<RosterRow, "nodeId" | "hostname" | "summary">, selfId: string | null): string {
  return (row.nodeId === selfId ? "" : row.summary?.hostname) || row.hostname;
}

/** A roster row as a peer may send it (its summary perhaps an older meddle's, perhaps without link reports). */
export type WireRosterRow = Omit<RosterRow, "summary" | "reachedAt" | "reachedAddr"> & {
  summary: WireSummary | null; reachedAt?: string | null; reachedAddr?: WireAddr | null;
};

/** The one form a replicated time may take: what `new Date().toISOString()` prints. */
export const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
/** How far ahead of this node's clock a reported link may be dated and still count. */
export const MAX_REPORT_AHEAD_MS = 5 * 60_000;

/**
 * The address to dial the node at: the newer of its own word (`lastAddr` at `lastSeenAt`) and the newest report of a
 * member connected to it (`reachedAddr` at `reachedAt`); null when neither is known.
 */
export function newestAddr(row: Pick<RosterRow, "lastSeenAt" | "lastAddr" | "reachedAt" | "reachedAddr">): WireAddr | null {
  if (row.reachedAddr === null) return row.lastAddr;
  if (row.lastAddr === null) return row.reachedAddr;
  return (row.reachedAt ?? "") > (row.lastSeenAt ?? "") ? row.reachedAddr : row.lastAddr;
}

/**
 * The pool this node is in: `poolId` is the topic public key `poolName` and `poolSecret` derive (`poolKey`), and both it
 * and the secret are empty until `meddle pool secret` set one. `createdAt` is when the secret was set here.
 */
export type PoolIdentity = { poolId: string; poolName: string; poolSecret: string; createdAt: string };

type PoolRecord = { pool_id: string; pool_secret: string | null; created_at: string | null; name: string | null };

/**
 * The `updatedAt` of the row a node gets here when it proved the secret before anything was heard of it: older than
 * any row the node sends of itself, so that one wins the merge and fills in its hostname.
 */
export const PROVISIONAL_AT = "1970-01-01T00:00:00.000Z";

type RosterRecord = {
  node_id: string; hostname: string; status: RosterRow["status"]; updated_at: string; added_by: string;
  summary: string | null; last_seen_at: string | null; last_addr: string | null;
  reached_at: string | null; reached_addr: string | null;
};

function toRow(r: RosterRecord): RosterRow {
  return {
    nodeId: r.node_id,
    hostname: r.hostname,
    status: r.status,
    updatedAt: r.updated_at,
    addedBy: r.added_by,
    summary: r.summary === null ? null : withSummaryDefaults(JSON.parse(r.summary) as WireSummary),
    lastSeenAt: r.last_seen_at,
    lastAddr: r.last_addr === null ? null : (JSON.parse(r.last_addr) as WireAddr),
    reachedAt: r.reached_at,
    reachedAddr: r.reached_addr === null ? null : (JSON.parse(r.reached_addr) as WireAddr),
  };
}

/** A pool row of an older meddle (no name) reads as an empty pool: its random id and secret derive nothing. */
function toPool(r: PoolRecord): PoolIdentity {
  if (r.name === null) return { poolId: "", poolName: DEFAULT_POOL_NAME, poolSecret: "", createdAt: r.created_at ?? "" };
  return { poolId: r.pool_id, poolName: r.name, poolSecret: r.pool_secret ?? "", createdAt: r.created_at ?? "" };
}

/** The pool's identity (name, secret, id) and its roster, in `meddle.sqlite`. */
export class PoolStore {
  constructor(private readonly db: Database) {}

  /**
   * Makes sure there is a pool row (empty: no secret yet) and a member row for this node; returns the pool. A pool row
   * of an older meddle (no name: a random id and secret that derive nothing) is reset to empty.
   */
  ensurePool(self: { nodeId: string; hostname: string }, now: string = new Date().toISOString()): PoolIdentity {
    return this.db.transaction(() => {
      const r = this.db.query<PoolRecord, []>("SELECT * FROM pool").get();
      if (r === null) {
        this.db.query("INSERT INTO pool (pool_id, pool_secret, created_at, name) VALUES ('', '', ?, ?)").run(now, DEFAULT_POOL_NAME);
      } else if (r.name === null) {
        this.db.query("UPDATE pool SET pool_id = '', pool_secret = '', created_at = ?, name = ?").run(now, DEFAULT_POOL_NAME);
      }
      this.ensureSelf(self, now);
      return this.pool();
    })();
  }

  /**
   * Gives this node a member row, or brings the hostname of the one it has up to date (the machine was renamed). The
   * rename leaves `updatedAt` alone: a newer one would win the membership merge over a removal this node has not heard
   * of yet. The other nodes learn the new name from this node's summary instead (`rosterName`).
   */
  private ensureSelf(self: { nodeId: string; hostname: string }, now: string): void {
    const row = this.row(self.nodeId);
    if (row === null) {
      this.upsert({
        nodeId: self.nodeId, hostname: self.hostname, status: "member", updatedAt: now, addedBy: self.nodeId,
        summary: null, lastSeenAt: null, lastAddr: null, reachedAt: null, reachedAddr: null,
      });
    } else if (row.hostname !== self.hostname) {
      this.db.query("UPDATE roster SET hostname = ? WHERE node_id = ?").run(self.hostname, self.nodeId);
    }
  }

  pool(): PoolIdentity {
    const r = this.db.query<PoolRecord, []>("SELECT * FROM pool").get();
    if (r === null) throw new Error("no pool");
    return toPool(r);
  }

  /** Whether a pool secret is set here. */
  hasSecret(): boolean {
    return this.pool().poolSecret !== "";
  }

  /**
   * Sets the pool's name and secret (its id follows from them) and, when that is another pool than before, starts the
   * roster over with this node alone (`resetRoster`): the nodes of the old pool, or of no pool, are not this pool's
   * members until they prove the new secret. The same name and secret again change nothing. The settings and the
   * tokens stay: they are this node's, and merge with the pool's as any member's do.
   */
  setSecret(self: { nodeId: string; hostname: string }, name: string, secret: string, now: string = new Date().toISOString()): PoolIdentity {
    const { id } = poolKey(name, secret);
    return this.db.transaction(() => {
      const before = this.db.query("SELECT 1 FROM pool").get() === null ? null : this.pool();
      if (before?.poolId === id) return before;
      if (before === null) {
        this.db.query("INSERT INTO pool (pool_id, pool_secret, created_at, name) VALUES (?, ?, ?, ?)").run(id, secret, now, name);
      } else {
        this.db.query("UPDATE pool SET pool_id = ?, pool_secret = ?, created_at = ?, name = ?").run(id, secret, now, name);
      }
      this.resetRoster(self, now);
      return this.pool();
    })();
  }

  /** Starts the roster over with this node alone, as a member from `now` (whatever its old row said of it). */
  resetRoster(self: { nodeId: string; hostname: string }, now: string = new Date().toISOString()): void {
    this.db.transaction(() => {
      this.db.exec("DELETE FROM roster");
      this.ensureSelf(self, now);
    })();
  }

  /**
   * The status of `nodeId`'s row after making sure it has one: a node that proved the secret and was never heard of
   * gets a provisional member row (named by its short id, `updatedAt` PROVISIONAL_AT, added by `by`, at `addr` when
   * one is known), which the row it sends of itself replaces at the first sync.
   */
  ensureMember(nodeId: string, by: string, addr: WireAddr | null = null): RosterRow["status"] {
    return this.db.transaction(() => {
      const row = this.row(nodeId);
      if (row !== null) return row.status;
      this.upsert({
        nodeId, hostname: shortId(nodeId), status: "member", updatedAt: PROVISIONAL_AT, addedBy: by,
        summary: null, lastSeenAt: null, lastAddr: addr, reachedAt: null, reachedAddr: null,
      });
      return "member";
    })();
  }

  /**
   * Makes a removed node a member again, at `now` or 1 ms after its row's `updatedAt` when that is later, as `remove`
   * dates its change; false when the node has no row here.
   */
  allow(nodeId: string, now: string = new Date().toISOString()): boolean {
    return this.db.transaction(() => {
      const row = this.row(nodeId);
      if (row === null) return false;
      this.db.query("UPDATE roster SET status = 'member', updated_at = ? WHERE node_id = ?").run(this.after(row, now), nodeId);
      return true;
    })();
  }

  /** `now`, or 1 ms after the row's `updatedAt` when that is later (another node's clock may be ahead of this one's). */
  private after(row: RosterRow, now: string): string {
    const at = Date.parse(row.updatedAt);
    const floor = Number.isFinite(at) ? new Date(at + 1).toISOString() : now;
    return floor > now ? floor : now;
  }

  roster(): RosterRow[] {
    return this.db.query<RosterRecord, []>("SELECT * FROM roster ORDER BY node_id").all().map(toRow);
  }

  members(): RosterRow[] {
    return this.db.query<RosterRecord, []>("SELECT * FROM roster WHERE status = 'member' ORDER BY node_id").all().map(toRow);
  }

  row(nodeId: string): RosterRow | null {
    const r = this.db.query<RosterRecord, [string]>("SELECT * FROM roster WHERE node_id = ?").get(nodeId);
    return r === null ? null : toRow(r);
  }

  isMember(nodeId: string): boolean {
    return this.row(nodeId)?.status === "member";
  }

  upsert(row: WireRosterRow): void {
    const reachedAddr = row.reachedAddr ?? null;
    this.db.query(
      `INSERT OR REPLACE INTO roster
         (node_id, hostname, status, updated_at, added_by, summary, last_seen_at, last_addr, reached_at, reached_addr)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      row.nodeId, row.hostname, row.status, row.updatedAt, row.addedBy,
      row.summary === null ? null : JSON.stringify(row.summary), row.lastSeenAt,
      row.lastAddr === null ? null : JSON.stringify(row.lastAddr),
      row.reachedAt ?? null, reachedAddr === null ? null : JSON.stringify(reachedAddr),
    );
  }

  /**
   * Folds a peer's roster into this one: membership fields when the remote `updatedAt` is newer, presence fields when
   * the remote `lastSeenAt` is newer, and the link report when the remote `reachedAt` is newer (a millisecond ISO time
   * at most five minutes ahead of `now`; any other is dropped, so that no report outlives the node it names). Returns
   * true when any row changed.
   */
  merge(rows: WireRosterRow[], now: number = Date.now()): boolean {
    const latest = new Date(now + MAX_REPORT_AHEAD_MS).toISOString();
    const report = (r: WireRosterRow) =>
      typeof r.reachedAt === "string" && ISO_TIME.test(r.reachedAt) && r.reachedAt <= latest
        ? { reachedAt: r.reachedAt, reachedAddr: r.reachedAddr ?? null }
        : { reachedAt: null, reachedAddr: null };
    return this.db.transaction(() => {
      let changed = false;
      for (const remote of rows) {
        const local = this.row(remote.nodeId);
        if (local === null) {
          this.upsert({ ...remote, ...report(remote) });
          changed = true;
          continue;
        }
        const next: WireRosterRow = { ...local };
        let rowChanged = false;
        if (remote.updatedAt > local.updatedAt) {
          next.hostname = remote.hostname;
          next.status = remote.status;
          next.updatedAt = remote.updatedAt;
          next.addedBy = remote.addedBy;
          rowChanged = true;
        }
        if (typeof remote.lastSeenAt === "string" && (local.lastSeenAt === null || remote.lastSeenAt > local.lastSeenAt)) {
          next.summary = remote.summary;
          next.lastSeenAt = remote.lastSeenAt;
          next.lastAddr = remote.lastAddr;
          rowChanged = true;
        }
        const reached = report(remote);
        if (reached.reachedAt !== null && (local.reachedAt === null || reached.reachedAt > local.reachedAt)) {
          next.reachedAt = reached.reachedAt;
          next.reachedAddr = reached.reachedAddr ?? local.reachedAddr;
          rowChanged = true;
        }
        if (rowChanged) {
          this.upsert(next);
          changed = true;
        }
      }
      return changed;
    })();
  }

  /**
   * Marks `nodeId` removed at `now`, or 1 ms after its row's `updatedAt` when that is later (another node's clock may
   * be ahead of this one's): a removal always supersedes the row it acts on.
   */
  remove(nodeId: string, now: string = new Date().toISOString()): void {
    this.db.transaction(() => {
      const row = this.row(nodeId);
      if (row === null) return;
      this.db.query("UPDATE roster SET status = 'removed', updated_at = ? WHERE node_id = ?").run(this.after(row, now), nodeId);
    })();
  }

  /**
   * Records that this node is connected to `nodeId` at `at`, as seen at `addr` (null: the address is not known, and
   * the one reported before stays). Only a report newer than the row's moves it. True when the row changed.
   */
  reached(nodeId: string, at: string, addr: WireAddr | null): boolean {
    return this.db.transaction(() => {
      const row = this.row(nodeId);
      if (row === null || (row.reachedAt !== null && row.reachedAt >= at)) return false;
      const keep = addr === null || (addr.relay === null && addr.direct.length === 0) ? row.reachedAddr : addr;
      this.db.query("UPDATE roster SET reached_at = ?, reached_addr = ? WHERE node_id = ?")
        .run(at, keep === null ? null : JSON.stringify(keep), nodeId);
      return true;
    })();
  }

  /** Records that `nodeId` was heard from at `at`; membership and `updatedAt` are left alone. */
  seen(nodeId: string, at: string, summary: NodeSummary | null, addr: WireAddr | null): void {
    this.db.query("UPDATE roster SET summary = ?, last_seen_at = ?, last_addr = ? WHERE node_id = ?").run(
      summary === null ? null : JSON.stringify(summary), at, addr === null ? null : JSON.stringify(addr), nodeId,
    );
  }
}
