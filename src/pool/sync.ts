// Pool sync: each node holds every online peer's PoolObject (peer variant) over a chord link on iroh, merges the
// peer's roster, settings, token rows and line and branch rows into its own (and so relays them: a branch row once the
// applier has its commit here), pulls the value of each token it lists but lacks, by id, and deletes the value of each
// token the pool removed. Next to it each peer's RemovedProjectsObject is held, and its removed list merged into this
// node's; a peer of a meddle older than it serves none, and its PoolObject is held all the same.
import type { Database } from "bun:sqlite";
import { createHost, isChordError, type Host } from "@earendil-works/chord";
import type { NodeConfig } from "../config";
import { PoolObject, RemovedProjectsObject, ScopeHeadsObject } from "../state/contracts";
import { mergeHeadRows } from "./heads";
import { deleteTokenValue, hasTokenValue, listTokens, mergeTokens, tokenId, tokenRow, tokenValue, writeTokenValue } from "../token";
import { shortId } from "./identity";
import { IrohLink, type LinkTap } from "./link";
import { fromEndpoint, remoteAddrOf, type PoolNet } from "./net";
import { PEER_PRINCIPAL_PREFIX } from "./object";
import { mergeRemoved } from "./removed";
import { mergeBranchRows, mergeLineRows } from "./rows";
import type { PoolSettings } from "./settings";
import type { NodeSummary, PoolStore } from "./store";

export type SyncDeps = {
  cfg: NodeConfig;
  /** The node's database: a peer's token, line and branch rows are merged into it. */
  db: Database;
  store: PoolStore;
  net: PoolNet;
  selfId: string;
  /** The pool's settings: a peer's are merged in, then applied. */
  settings: PoolSettings;
  summary(): NodeSummary | Promise<NodeSummary>;
  /** The roster, the tokens, the settings or the rows changed because of a peer, or the self row was refreshed. */
  onChange(): void;
  onError?(err: unknown): void;
  /** Log lines (a peer's token rows this node dropped); default `console.error`. */
  log?(line: string): void;
  /** Tests: every frame sent or received on every peer link. */
  tap?: LinkTap;
  /** Self-row refresh period, default 15000. */
  refreshMs?: number;
  /**
   * The first wait before holding a peer's PoolObject (or its RemovedProjectsObject) again after a failure, default
   * 1000 (doubling to 30 s).
   */
  holdRetryMs?: number;
  /**
   * How long a held peer's PoolObject may deliver nothing (its roster changes with each of its self refreshes) while the
   * net has the peer online, before the view is dropped and the peer held again; default 180000.
   */
  staleMs?: number;
  /** How long a peer online may deliver nothing before its link reads as behind (`linkState`); default 60000. */
  behindMs?: number;
};

/** The peer's PoolObject as held over its link; `host` is this node's client host for that link. */
type PeerView = {
  host: Host | null;
  abort: AbortController;
  /** Whether the peer's PoolObject is held (its subscriptions are up). */
  held: boolean;
  /** When the view was made, and when the peer's PoolObject last delivered anything (`Date.now()`). */
  startedAt: number;
  heardAt: number;
  /** The ids of the tokens the peer's rows list as not removed, from its latest `tokens` state. */
  tokenIds: Set<string>;
  /** Asks the peer for a token's value (aborted with the view); set once its PoolObject is held. */
  fetchToken: ((id: string) => Promise<{ value: string }>) | null;
  /** Whether the peer's RemovedProjectsObject is held, or the peer serves none (an older meddle); `pending` until either. */
  removed: RemovedSupport;
  /** The next wait before holding the peer's RemovedProjectsObject again after a failure, and the timer of the try pending. */
  removedRetry: { waitMs: number; timer: ReturnType<typeof setTimeout> | null };
  /** Whether the peer's ScopeHeadsObject is held, or the peer serves none (an older meddle); `pending` until either. */
  heads: RemovedSupport;
  /** The next wait before holding the peer's ScopeHeadsObject again after a failure, and the timer of the try pending. */
  headsRetry: { waitMs: number; timer: ReturnType<typeof setTimeout> | null };
};

/** How a peer stands for the removed list (`PoolSync.removedSupport`). */
export type RemovedSupport = "held" | "older" | "pending";

/**
 * Reported when this node could not hold a peer's PoolObject, or its RemovedProjectsObject (each is tried again, with
 * backoff, while the peer is online).
 */
export class HoldFailed extends Error {
  constructor(readonly peerId: string, message: string) {
    super(message);
  }
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Settles as `promise` does, or rejects with the signal's reason once it aborts. */
function unlessAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => { signal.removeEventListener("abort", onAbort); resolve(value); },
      (err: unknown) => { signal.removeEventListener("abort", onAbort); reject(err); },
    );
  });
}

/** Whether `promise` settles within `ms`. */
async function settlesWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const settled = await Promise.race([
    promise.then(() => true, () => true),
    new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), ms); }),
  ]);
  clearTimeout(timer);
  return settled;
}

/** The longest wait between attempts to hold an online peer's PoolObject, or its RemovedProjectsObject. */
const HOLD_RETRY_MAX_MS = 30_000;

/** `staleMs` unless told otherwise: a healthy peer's roster changes every 15 s. */
const STALE_MS = 180_000;

/** `behindMs` unless told otherwise: four of a healthy peer's self refreshes missed. */
const BEHIND_MS = 60_000;

/** `ms` as `1h 2m`, `3m 4s` or `5s`. */
function durationOf(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

/** How many dropped token ids are logged at most, so that a peer sending junk cannot fill the log. */
const MAX_LOGGED_REJECTIONS = 100;

export class PoolSync {
  private readonly views = new Map<string, PeerView>();
  /** Client hosts being closed, so that `stop()` can wait for them. */
  private readonly closing = new Set<Promise<void>>();
  /**
   * Token value pulls and deletions, one at a time, so that two peers' answers, or an answer and a removal, cannot
   * interleave between a check of the row and the write.
   */
  private pulls: Promise<void> = Promise.resolve();
  /** Token ids a periodic retry queued and that have not run yet, so retries cannot pile up behind a slow pull. */
  private readonly retrying = new Set<string>();
  /** Periodic retries so far: which holder of an id is asked turns with it. */
  private retries = 0;
  /** Token ids already logged as dropped (at most `MAX_LOGGED_REJECTIONS`), so each is logged once. */
  private readonly rejectedLogged = new Set<string>();
  /** Per peer whose hold failed: the next wait before trying again, and the timer of the try pending. */
  private readonly holdRetry = new Map<string, { waitMs: number; timer: ReturnType<typeof setTimeout> | null }>();
  /** Per peer: why its chord link last closed under a view this node held, until held again. */
  private readonly closes = new Map<string, string>();
  /** Per peer online: when its PoolObject last delivered anything (`Date.now()`), across its views; from its first hold. */
  private readonly heard = new Map<string, number>();
  /** Callers of `awaitView`, woken whenever a view gets its client host. */
  private readonly waiters = new Set<() => void>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private unsubscribe: (() => void) | undefined;
  private started = false;
  private stopped = false;

  constructor(private readonly deps: SyncDeps) {}

  /** Holds every online peer's PoolObject (and each one that comes online), and refreshes the self row periodically. */
  start(): void {
    if (this.started || this.stopped) return;
    this.started = true;
    this.unsubscribe = this.deps.net.onPeer((id, online) => {
      if (online) this.hold(id);
      else {
        // Back online later, it is held at once, and a failure then backs off from the start.
        this.cancelRetry(id, true);
        this.heard.delete(id);
        void this.drop(id);
      }
    });
    for (const id of this.deps.net.online()) this.hold(id);
    this.refreshInBackground();
    this.timer = setInterval(() => this.refreshInBackground(), this.deps.refreshMs ?? 15_000);
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    clearInterval(this.timer);
    for (const id of [...this.holdRetry.keys()]) this.cancelRetry(id, true);
    this.unsubscribe?.();
    for (const id of [...this.views.keys()]) void this.drop(id);
    for (const wake of [...this.waiters]) wake();
    await Promise.all([...this.closing]);
    await this.pulls;
  }

  /**
   * This node's client host on its link to the peer, when it holds one (the peer is online and its stream opened): a
   * reconnect replaces it, so callers take what they need from it fresh for each step.
   */
  hostFor(peerId: string): Host | undefined {
    return this.views.get(peerId)?.host ?? undefined;
  }

  /**
   * `hostFor` with the signal that aborts when this view of the peer is dropped (the peer went offline, or its link
   * closed). A view already aborted is never handed out.
   */
  viewFor(peerId: string): { host: Host; signal: AbortSignal } | undefined {
    const view = this.views.get(peerId);
    return view?.host && !view.abort.signal.aborted ? { host: view.host, signal: view.abort.signal } : undefined;
  }

  /**
   * `viewFor`, or, while the net has the peer online but this node holds no view of it yet (it is being held again, say
   * after its link closed), the view once it has one, waiting at most `waitMs`; undefined when there is none by then.
   */
  async awaitView(peerId: string, waitMs: number): Promise<{ host: Host; signal: AbortSignal } | undefined> {
    const deadline = Date.now() + waitMs;
    for (;;) {
      const view = this.viewFor(peerId);
      const left = deadline - Date.now();
      if (view !== undefined || this.stopped || !this.deps.net.isOnline(peerId) || left <= 0) return view;
      await new Promise<void>((resolve) => {
        const wake = () => {
          clearTimeout(timer);
          this.waiters.delete(wake);
          resolve();
        };
        const timer = setTimeout(wake, left);
        timer.unref?.();
        this.waiters.add(wake);
      });
    }
  }

  /** Why the peer's chord link last closed under a view this node held, when it has not been held again since. */
  lastClose(peerId: string): string | undefined {
    const reason = this.closes.get(peerId);
    return reason === undefined ? undefined : `chord link closed: ${reason}`;
  }

  /**
   * How this node stands with the peer's pool: since when it has had nothing from it (`behindSince`, an ISO time), once
   * that is longer than `behindMs`, else null; and why its link last closed (`closed`), when it has not been held since.
   */
  linkState(peerId: string): { behindSince: string | null; closed: string | null } {
    const last = this.heard.get(peerId);
    const behind = last !== undefined && Date.now() - last > (this.deps.behindMs ?? BEHIND_MS);
    return { behindSince: behind ? new Date(last).toISOString() : null, closed: this.closes.get(peerId) ?? null };
  }

  /**
   * Whether this node holds the peer's RemovedProjectsObject (`held`), found that the peer serves none, as a meddle
   * older than it does (`older`, until the peer reconnects), or neither yet (`pending`: also a peer offline, or whose
   * PoolObject is not held).
   */
  removedSupport(peerId: string): RemovedSupport {
    return this.views.get(peerId)?.removed ?? "pending";
  }

  /** As `removedSupport`, for the peer's ScopeHeadsObject: the heads of the synced scopes. */
  headsSupport(peerId: string): RemovedSupport {
    return this.views.get(peerId)?.heads ?? "pending";
  }

  /**
   * Records this node's current summary and address in its own row, and a report of each connection it holds (now,
   * at the address it sees the peer at) in that peer's row, then tells the node.
   */
  async refreshSelf(): Promise<void> {
    const { store, net, selfId } = this.deps;
    const now = new Date().toISOString();
    store.seen(selfId, now, await this.deps.summary(), fromEndpoint(net.endpoint));
    await this.reportLinks(net.online(), now);
    this.deps.onChange();
  }

  /** Reports this node's connection with each of `ids` at `at` (default now), at the address it sees each at. */
  async reportLinks(ids: string[], at: string = new Date().toISOString()): Promise<boolean> {
    const { store, net } = this.deps;
    let changed = false;
    for (const id of ids) {
      const addr = await remoteAddrOf(net.endpoint, id).catch(() => null);
      if (net.isOnline(id) && store.reached(id, at, addr)) changed = true;
    }
    return changed;
  }

  private refreshInBackground(): void {
    this.refreshSelf().catch((err: unknown) => this.report(err));
    this.watchViews();
    try {
      this.retryPulls();
    } catch (err) {
      // A database or file error here must not escape the timer; the next refresh tries again.
      const message = (err instanceof Error ? err.message : String(err)).replace(/\s+/g, " ").trim();
      this.log(`meddle: tokens: retrying value pulls failed: ${message}`);
    }
  }

  /**
   * Asks again for every token value this node lists (not removed) and lacks, once per id per refresh, from one online
   * peer whose rows list it (each refresh the next such peer): a pull that failed, or found its holder unreachable,
   * is not left waiting for a row to change.
   */
  private retryPulls(): void {
    if (this.stopped) return;
    const round = this.retries++;
    for (const t of listTokens(this.deps.db)) {
      if (this.retrying.has(t.id) || hasTokenValue(this.deps.cfg, t.id)) continue;
      const holders = [...this.views.entries()].filter(([, v]) => v.fetchToken !== null && v.tokenIds.has(t.id));
      if (holders.length === 0) continue;
      const [peerId, view] = holders[round % holders.length]!;
      const fetch = view.fetchToken!;
      const current = () => !this.stopped && this.views.get(peerId) === view;
      this.retrying.add(t.id);
      this.serially(async () => {
        this.retrying.delete(t.id);
        await this.pull(t.id, () => fetch(t.id), current);
      }, current);
    }
  }

  /**
   * Holds again each peer the net has online whose view is missing (with no retry pending), or held but aborted, or
   * silent: held, yet nothing delivered for `staleMs` (a healthy peer's roster changes with each of its self refreshes),
   * or not held after that long (one aborted before it was held is `attach`'s to retry). The net for one, the view for
   * another can die without the other noticing.
   */
  private watchViews(): void {
    if (this.stopped) return;
    const staleMs = this.deps.staleMs ?? STALE_MS;
    const now = Date.now();
    for (const id of this.deps.net.online()) {
      if (id === this.deps.selfId) continue;
      const view = this.views.get(id);
      let why: string | null = null;
      if (view === undefined) {
        if ((this.holdRetry.get(id)?.timer ?? null) === null) why = "no view of it";
      } else if (view.held && view.abort.signal.aborted) why = `its view was aborted (${messageOf(view.abort.signal.reason)})`;
      else if (view.held && now - view.heardAt > staleMs) why = `nothing heard from it for ${durationOf(now - view.heardAt)}`;
      else if (!view.held && now - view.startedAt > staleMs) why = `not held after ${durationOf(now - view.startedAt)}`;
      if (why === null) continue;
      this.log(`meddle: pool: holding the pool of ${shortId(id)} again: ${why}`);
      this.hold(id);
    }
  }

  private log(line: string): void {
    (this.deps.log ?? ((l: string) => console.error(l)))(line);
  }

  private report(err: unknown): void {
    if (!this.stopped) this.deps.onError?.(err);
  }

  /** Starts holding the peer's PoolObject, replacing any view of it held before. */
  private hold(id: string): void {
    if (this.stopped) return;
    this.cancelRetry(id, false);
    void this.drop(id);
    const now = Date.now();
    if (!this.heard.has(id)) this.heard.set(id, now);
    const view: PeerView = {
      host: null, abort: new AbortController(), held: false, startedAt: now, heardAt: now, tokenIds: new Set(), fetchToken: null,
      removed: "pending", removedRetry: { waitMs: this.deps.holdRetryMs ?? 1000, timer: null },
      heads: "pending", headsRetry: { waitMs: this.deps.holdRetryMs ?? 1000, timer: null },
    };
    this.views.set(id, view);
    void this.attach(id, view);
  }

  /**
   * Opens a `chord` stream to the peer and holds its PoolObject. A failure is reported (unless the connection it rode
   * on closed: the net then says the peer went, and holding starts again when it is back) and tried again while the
   * peer stays online, after 1 s doubling to 30 s: a peer that was not serving its PoolObject yet (it is still
   * starting) is held once it does, without waiting for the connection to drop. Once held, a link that closes under the
   * view (chord's ping timeout, a reset stream) drops it and holds the peer again, the same way: the connection may well
   * stay up, and the net then never says the peer went.
   */
  private async attach(id: string, view: PeerView): Promise<void> {
    const current = () => !this.stopped && this.views.get(id) === view;
    const heard = () => {
      if (!current()) return false;
      view.heardAt = Date.now();
      this.heard.set(id, view.heardAt);
      return true;
    };
    let closed: Promise<string> | null = null;
    try {
      const stream = await this.deps.net.openStream(id, { stream: "chord" });
      closed = stream.closed;
      const link = new IrohLink(stream, this.deps.tap ? { tap: this.deps.tap } : {});
      if (!current()) {
        link.close("bye");
        return;
      }
      // Until the reference is held, a closed link fails the hold instead of leaving it waiting for a reconnect; after,
      // it drops the view and holds the peer again.
      const openedAt = Date.now();
      link.onClose((reason) => this.linkClosed(id, view, reason, openedAt));
      view.host = createHost({
        name: `peer-view:${shortId(id)}`,
        self: "node",
        kind: "client",
        upstream: { link, principal: `${PEER_PRINCIPAL_PREFIX}${id}` },
        onError: (err) => this.report(err),
      });
      for (const wake of [...this.waiters]) wake();
      const pool = await view.host.get(PoolObject, {}, { signal: view.abort.signal });
      if (!current()) return;
      if (pool.variant !== "peer") throw new Error(`${shortId(id)} did not serve the peer variant of PoolObject`);
      pool.roster.subscribe((rows) => {
        if (heard() && this.deps.store.merge([...rows])) this.deps.onChange();
      });
      pool.settings.subscribe((rows) => {
        if (!heard() || !this.deps.settings.merge([...rows])) return;
        this.deps.settings.apply();
        this.deps.onChange();
      });
      // A call in flight when the view is dropped is not settled by closing its client host: the drop's abort ends it,
      // so that one gone peer cannot hold up the chain (and `stop()`).
      view.fetchToken = (tokenId) => unlessAborted(pool.fetchToken({ id: tokenId }), view.abort.signal);
      // Held: a later failure backs off from the start again.
      view.held = true;
      this.holdRetry.delete(id);
      this.closes.delete(id);
      pool.tokens.subscribe((rows) => {
        if (!heard()) return;
        view.tokenIds = new Set(rows.filter((r) => !r.removed).map((r) => r.id));
        const merged = mergeTokens(this.deps.cfg, this.deps.db, rows);
        for (const id of merged.rejected) this.logRejected(id);
        for (const id of merged.removedValues) this.serially(() => this.dropValue(id), current);
        for (const id of merged.missingValues) this.serially(() => this.pull(id, () => view.fetchToken!(id), current), current);
        if (merged.changed) this.deps.onChange();
      });
      pool.lineRows.subscribe((rows) => {
        if (heard() && mergeLineRows(this.deps.db, rows).changed.length > 0) this.deps.onChange();
      });
      pool.branchRows.subscribe((rows) => {
        if (heard() && mergeBranchRows(this.deps.db, rows).changed.length > 0) this.deps.onChange();
      });
      void this.holdRemoved(id, view);
      void this.holdHeads(id, view);
    } catch (err) {
      if (!current()) return;
      // The connection the stream rode on closed (the peer went, or a connection that wins replaced it): the net says
      // so, and the hold starts again on the next connection. Nothing failed that is this node's to report.
      if (closed !== null && (await settlesWithin(closed, 250))) {
        if (current()) {
          await this.drop(id);
          this.retryHold(id);
        }
        return;
      }
      if (!current()) return;
      this.report(new HoldFailed(id, `holding the pool of ${shortId(id)}: ${messageOf(view.abort.signal.reason ?? err)}`));
      await this.drop(id);
      this.retryHold(id);
    }
  }

  /**
   * The view's chord link closed. Aborts the view. Before its PoolObject is held, that fails the hold (`attach` reports
   * it and tries again). After, unless this node closed it itself (dropping the view), logs why and how long the link
   * was up, drops the view and holds the peer again after the backoff.
   */
  private linkClosed(id: string, view: PeerView, reason: string, openedAt: number): void {
    const ours = this.stopped || this.views.get(id) !== view;
    view.abort.abort(new Error(`chord link to ${shortId(id)} closed: ${reason}`));
    if (ours || !view.held) return;
    this.closes.set(id, reason);
    this.log(`meddle: pool: chord link to ${shortId(id)} closed after ${durationOf(Date.now() - openedAt)}: ${reason}`);
    void this.drop(id);
    this.retryHold(id);
  }

  /**
   * Holds the peer's RemovedProjectsObject over the view's client host, once its PoolObject is held, and merges its
   * removed list into this node's. Apart from the PoolObject hold: its failure is reported (`HoldFailed`) and tried
   * again while the view lasts, after 1 s doubling to 30 s, and never drops the view. A peer that does not serve the
   * type (`unavailable`, `unknown_type`) runs an older meddle: it is marked `older`, not reported, and not tried again
   * until it reconnects.
   */
  private async holdRemoved(id: string, view: PeerView): Promise<void> {
    const current = () => !this.stopped && this.views.get(id) === view;
    if (!current() || view.host === null) return;
    try {
      const ref = await view.host.get(RemovedProjectsObject, {}, { signal: view.abort.signal });
      if (!current()) return;
      if (ref.variant !== "peer") throw new Error(`${shortId(id)} did not serve the peer variant of RemovedProjectsObject`);
      view.removed = "held";
      ref.removed.subscribe((rows) => {
        if (current()) mergeRemoved(this.deps.db, rows);
      });
    } catch (err) {
      // Aborted: the view was dropped, or the link it rode on closed (the net then says the peer went).
      if (!current() || view.abort.signal.aborted) return;
      if (isChordError(err, "unavailable") && err.reason === "unknown_type") {
        view.removed = "older";
        return;
      }
      this.report(new HoldFailed(id, `holding the removed projects of ${shortId(id)}: ${messageOf(err)}`));
      const retry = view.removedRetry;
      if (retry.timer !== null) return;
      const wait = retry.waitMs;
      retry.waitMs = Math.min(wait * 2, HOLD_RETRY_MAX_MS);
      retry.timer = setTimeout(() => {
        retry.timer = null;
        void this.holdRemoved(id, view);
      }, wait);
      retry.timer.unref?.();
    }
  }

  /**
   * Holds the peer's ScopeHeadsObject over the view's client host, once its PoolObject is held, and merges its head rows
   * into this node's on every change (a merge that set a row waiting tells the node). A peer of an older meddle serves
   * none: noted as `older`. Any other failure is reported and tried again after a backoff.
   */
  private async holdHeads(id: string, view: PeerView): Promise<void> {
    const current = () => !this.stopped && this.views.get(id) === view;
    if (!current() || view.host === null) return;
    try {
      const ref = await view.host.get(ScopeHeadsObject, {}, { signal: view.abort.signal });
      if (!current()) return;
      if (ref.variant !== "peer") throw new Error(`${shortId(id)} did not serve the peer variant of ScopeHeadsObject`);
      view.heads = "held";
      ref.heads.subscribe((rows) => {
        if (current() && mergeHeadRows(this.deps.db, rows).changed.length > 0) this.deps.onChange();
      });
    } catch (err) {
      if (!current() || view.abort.signal.aborted) return;
      if (isChordError(err, "unavailable") && err.reason === "unknown_type") {
        view.heads = "older";
        return;
      }
      this.report(new HoldFailed(id, `holding the scope heads of ${shortId(id)}: ${messageOf(err)}`));
      const retry = view.headsRetry;
      if (retry.timer !== null) return;
      const wait = retry.waitMs;
      retry.waitMs = Math.min(wait * 2, HOLD_RETRY_MAX_MS);
      retry.timer = setTimeout(() => {
        retry.timer = null;
        void this.holdHeads(id, view);
      }, wait);
      retry.timer.unref?.();
    }
  }

  /**
   * Holds the peer again after the wait its failures have earned, if it is still online and not held by then (a view
   * aborted meanwhile does not count as held).
   */
  private retryHold(id: string): void {
    if (this.stopped) return;
    const first = this.deps.holdRetryMs ?? 1000;
    const entry = this.holdRetry.get(id) ?? { waitMs: first, timer: null };
    if (entry.timer !== null) return;
    const wait = entry.waitMs;
    entry.waitMs = Math.min(wait * 2, HOLD_RETRY_MAX_MS);
    entry.timer = setTimeout(() => {
      entry.timer = null;
      const view = this.views.get(id);
      if (!this.stopped && this.deps.net.isOnline(id) && (view === undefined || view.abort.signal.aborted)) this.hold(id);
    }, wait);
    entry.timer.unref?.();
    this.holdRetry.set(id, entry);
  }

  /** Cancels a pending retry of holding the peer; `reset` also forgets its backoff. */
  private cancelRetry(id: string, reset: boolean): void {
    const entry = this.holdRetry.get(id);
    if (entry === undefined) return;
    if (entry.timer !== null) clearTimeout(entry.timer);
    entry.timer = null;
    if (reset) this.holdRetry.delete(id);
  }

  /** Runs `step` after the pulls and deletions before it; its failure is reported while the view is current. */
  private serially(step: () => Promise<void>, current: () => boolean): void {
    this.pulls = this.pulls.then(step).catch((err: unknown) => { if (current()) this.report(err); });
  }

  /** Whether token `id` is listed here, not removed, and its value is not here yet. */
  private async wanted(id: string): Promise<boolean> {
    const row = tokenRow(this.deps.db, id);
    return row !== null && !row.removed && (await tokenValue(this.deps.cfg, id)) === null;
  }

  /**
   * Fetches token `id`'s value from the peer and stores it, when this node still lists it and lacks it (checked again
   * after the fetch). A value that is not the one the id names is refused.
   */
  private async pull(id: string, fetch: () => Promise<{ value: string }>, current: () => boolean): Promise<void> {
    if (!current() || !(await this.wanted(id))) return;
    const { value } = await fetch();
    if (!current() || !(await this.wanted(id))) return;
    if (tokenId(value) !== id) throw new Error(`a peer answered token ${id} with a value of another id`);
    await writeTokenValue(this.deps.cfg, id, value.trim());
    // Removed here (by the CLI) while the value was being written: it does not stay.
    if (tokenRow(this.deps.db, id)?.removed !== false) await deleteTokenValue(this.deps.cfg, id);
    this.deps.onChange();
  }

  /** Deletes token `id`'s value, when the token is still removed here. */
  private async dropValue(id: string): Promise<void> {
    if (tokenRow(this.deps.db, id)?.removed !== true) return;
    await deleteTokenValue(this.deps.cfg, id);
    this.deps.onChange();
  }

  private logRejected(id: string): void {
    const key = id.slice(0, 80);
    if (this.rejectedLogged.has(key) || this.rejectedLogged.size >= MAX_LOGGED_REJECTIONS) return;
    this.rejectedLogged.add(key);
    this.log(`meddle: tokens: ignored replicated token ${JSON.stringify(key)}`);
  }

  /** Forgets the peer's view at once, ends its calls in flight and closes its client host, if it has one yet. */
  private async drop(id: string): Promise<void> {
    const view = this.views.get(id);
    if (!view) return;
    this.views.delete(id);
    for (const retry of [view.removedRetry, view.headsRetry]) {
      if (retry.timer !== null) clearTimeout(retry.timer);
      retry.timer = null;
    }
    view.abort.abort(new Error(`stopped holding the pool of ${shortId(id)}`));
    if (view.host === null) return;
    const closed = view.host.close().catch((err: unknown) => this.report(err));
    this.closing.add(closed);
    await closed;
    this.closing.delete(closed);
  }
}

/**
 * Accepts every `chord` stream a member opens as a client link on `host` acting as `peer:<peerId>` (a non-member's is
 * reset), and takes no other kind. Returns the unsubscribe.
 */
export function acceptPeerLinks(net: PoolNet, host: Host, isMember: (id: string) => boolean): () => void {
  return net.onStream((s) => {
    if (s.header.stream !== "chord") return false;
    if (!isMember(s.peerId)) {
      void s.stream.send.reset(0n).catch(() => {});
      void s.stream.recv.stop(0n).catch(() => {});
      return true;
    }
    host.accept(new IrohLink(s), { principal: `${PEER_PRINCIPAL_PREFIX}${s.peerId}`, kind: "client" });
    return true;
  });
}
