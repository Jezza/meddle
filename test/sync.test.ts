import { test, expect } from "bun:test";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { createHost, memoryLinkPair } from "@earendil-works/chord";
import { ensureDataDirs, loadConfig, paths } from "../src/config";
import { startPool } from "../src/pool/runtime";
import { PeerObject, PoolObject } from "../src/state/contracts";
import { openDb } from "../src/store/db";
import { addToken, listTokens, tokenFile, tokenId, tokenValue } from "../src/token";
import { listBranchRows, listLineRows, settleBranchRows, waitingBranchRows, writeBranchRow, writeLineRow } from "../src/pool/rows";
import { isRemoved, listRemoved, markRemoved } from "../src/pool/removed";
import { HoldFailed } from "../src/pool/sync";
import { shortId } from "../src/pool/identity";
import { selectedPath, type PeerStream } from "../src/pool/net";
import { POOL_ENV, linkNodes, linkPoolNodes, peerReady, startPoolNode, poolSummaryOf, threeNodes, twoNodes, type PoolNode, type TappedFrame } from "./pool-helpers";

const C = "c".repeat(64);
const TOKENS = ["tok2", "tok3"];

async function until(cond: () => boolean | Promise<boolean>, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await Bun.sleep(10);
  }
}

/** `holder` knows `about`'s summary as `about` reports it, when it last heard of it, and an address. */
function knows(holder: PoolNode, about: PoolNode): boolean {
  const row = holder.store.row(about.id);
  return row?.summary?.hostname === about.summary.hostname && row.lastSeenAt !== null && row.lastAddr !== null;
}

/** `node` lists the token `value` as set at `setAt` by `setBy`, and holds its value (compared without printing it). */
async function hasToken(node: PoolNode, value: string, setAt: string, setBy: string): Promise<boolean> {
  const id = tokenId(value);
  const row = listTokens(node.db).find((t) => t.id === id);
  return row?.setAt === setAt && row.setBy === setBy && (await tokenValue(node.cfg, id)) === value;
}

function parsed(frame: TappedFrame): { t: string; m?: string; member?: string } {
  return JSON.parse(frame.text) as { t: string; m?: string; member?: string };
}

/** The frames of the first test's sync links, for the second. */
const tapped: TappedFrame[] = [];

test("summaries, roster edits and the tokens replicate through chord over iroh", async () => {
  const { a, b, framesOf, close } = await twoNodes();
  try {
    const third = { ...a.store.row(a.id)!, nodeId: C, hostname: "host-c", updatedAt: "2026-10-31T00:00:00.000Z" };
    a.store.upsert(third);
    b.store.upsert(third);

    await until(() => knows(a, b) && knows(b, a));

    const fromA = await addToken(a.cfg, a.db, "tok2", { setBy: a.id });
    await a.deps.tokenChanged();
    await until(() => hasToken(b, "tok2", fromA.setAt, a.id));
    expect((await stat(tokenFile(b.cfg, fromA.id))).mode & 0o777).toBe(0o600);

    const fromB = await addToken(b.cfg, b.db, "tok3", { setBy: b.id });
    await b.deps.tokenChanged();
    await until(() => hasToken(a, "tok3", fromB.setAt, b.id));
    // Each node lists both, in the same order.
    await until(() => JSON.stringify(listTokens(a.db)) === JSON.stringify(listTokens(b.db)));
    expect(listTokens(a.db).map((t) => t.id)).toEqual([fromA.id, fromB.id]);

    a.store.remove(C);
    a.changed();
    await until(() => b.store.row(C)?.status === "removed");
    expect([...a.errors, ...b.errors].map(String)).toEqual([]);

    tapped.push(...framesOf(a), ...framesOf(b));
  } finally {
    await close();
  }
}, 15_000);

test("a peer not serving its pool yet (still starting) is held once it does, over the connection already up", async () => {
  const { a, b, servePeers, close } = await twoNodes({ servePeersLater: true });
  try {
    await until(() => a.net.isOnline(b.id) && b.net.isOnline(a.id));
    // Each tries to hold the other's pool and is refused: nothing replicates yet.
    await until(() => a.errors.some((e) => e instanceof HoldFailed) && b.errors.some((e) => e instanceof HoldFailed));
    expect(knows(a, b) || knows(b, a)).toBe(false);
    const link = a.net.linkOf(b.id);

    // Both start serving; neither connection drops, yet each holds the other's pool and learns its summary.
    servePeers();
    await until(() => knows(a, b) && knows(b, a));
    expect(a.net.linkOf(b.id)).toEqual(link);
  } finally {
    await close();
  }
}, 15_000);

test("a token value never appears in a frame other than a fetchToken result", () => {
  expect(tapped.length).toBeGreaterThan(0);
  const carrying = tapped.filter((f) => TOKENS.some((t) => f.text.includes(t)));
  // One result each way: B fetched tok2 from A, A fetched tok3 from B; each seen once sent and once received.
  expect(carrying.length).toBeGreaterThanOrEqual(2);
  for (const frame of carrying) expect(parsed(frame).t).toBe("result");
  const states = tapped.filter((f) => parsed(f).t === "state");
  expect(states.length).toBeGreaterThan(0);
  for (const frame of states) expect(TOKENS.some((t) => frame.text.includes(t))).toBe(false);
});

test("fetchToken refuses a principal that is not a current member", async () => {
  const { a, b, close } = await twoNodes({ start: false });
  const [down, up] = memoryLinkPair();
  const probe = createHost({ name: "probe", self: "probe", kind: "client", upstream: { link: up, principal: "node" } });
  try {
    const { id } = await addToken(b.cfg, b.db, "tok2", { setBy: b.id });
    b.host.accept(down, { principal: `peer:${a.id}`, kind: "client" });
    const pool = await probe.get(PoolObject, {});
    expect(pool.variant).toBe("peer");
    if (pool.variant !== "peer") return;
    // A member is answered.
    expect((await pool.fetchToken({ id })).value === "tok2").toBe(true);

    b.store.remove(a.id);
    let refusal: unknown = null;
    await pool.fetchToken({ id }).catch((err: unknown) => { refusal = err; });
    expect(refusal).toMatchObject({ code: "forbidden" });
    expect(String((refusal as Error).message)).toContain("not a member");
    pool.release();
  } finally {
    await probe.close();
    await close();
  }
}, 15_000);

test("a peer's older row for a token does not overwrite a newer local one, and a value held is not fetched", async () => {
  const { a, b, framesOf, start, close } = await twoNodes({ start: false });
  try {
    const older = "2026-10-31T01:00:00.000Z";
    const newer = "2026-10-31T02:00:00.000Z";
    // The same token on both, renamed later on B.
    await addToken(a.cfg, a.db, "tok2", { label: "old", setBy: a.id, now: older });
    await addToken(b.cfg, b.db, "tok2", { label: "new", setBy: b.id, now: newer });
    start();

    // A takes B's newer row; B has seen A's older one (its tokens snapshot) and kept its own.
    await until(() => listTokens(a.db)[0]?.label === "new");
    await until(() => framesOf(b).some((f) => f.direction === "in" && parsed(f).t === "state" && parsed(f).m === "tokens"));
    await Bun.sleep(200);
    expect(listTokens(b.db)).toEqual(listTokens(a.db));
    expect(listTokens(b.db)[0]).toMatchObject({ label: "new", setAt: newer, setBy: b.id });
    // Both hold the value, so neither asked for it.
    const fetches = [...framesOf(a), ...framesOf(b)].filter((f) => f.direction === "out" && parsed(f).t === "call" && parsed(f).member === "fetchToken");
    expect(fetches).toEqual([]);
  } finally {
    await close();
  }
}, 15_000);

test("a branch row written on one node reaches a node it is not linked to, relayed by the node between once it holds the commit", async () => {
  const { a, b, c, close } = await threeNodes({ links: [["a", "b"], ["b", "c"]] });
  try {
    // No `changed()`: the write itself tells the pool.
    const commit = "d".repeat(40);
    const written = writeBranchRow(a.db, a.id, { project: "p", branch: "main", commit, drops: [] });
    await until(() => JSON.stringify(waitingBranchRows(b.db, "p")) === JSON.stringify([written]));
    // b lacks the commit: the row waits there, unused and unrelayed.
    expect(listBranchRows(b.db, "p")).toEqual([]);
    await Bun.sleep(200);
    expect(waitingBranchRows(c.db, "p")).toEqual([]);
    // b holds the commit now (as its applier would have fetched it): the row is admitted, and goes on to c.
    expect(settleBranchRows(b.db, "p", new Set([commit]))).toBe(true);
    expect(listBranchRows(b.db, "p")).toEqual([written]);
    await until(() => JSON.stringify(waitingBranchRows(c.db, "p")) === JSON.stringify([written]));
    expect(a.net.isOnline(c.id) || c.net.isOnline(a.id)).toBe(false);
    expect([...a.errors, ...b.errors, ...c.errors].map(String)).toEqual([]);
  } finally {
    await close();
  }
}, 15_000);

test("a removal on one node reaches the others", async () => {
  // C is linked to no one yet: it comes online after the removal.
  const { a, b, c, close } = await threeNodes({ links: [["a", "b"]] });
  try {
    await until(() => a.sync.removedSupport(b.id) === "held" && b.sync.removedSupport(a.id) === "held");
    const entry = { id: "proj-gone", name: "gone", removedAt: "2026-11-23T10:00:00.000Z", removedBy: a.id };
    expect(markRemoved(a.db, entry)).toBe(true);
    await until(() => isRemoved(b.db, entry.id));
    expect(isRemoved(c.db, entry.id)).toBe(false);

    // Online later, C has it from B, as A wrote it.
    linkPoolNodes(b, c);
    await until(() => isRemoved(c.db, entry.id));
    expect(listRemoved(c.db)).toEqual([entry]);
    expect(listRemoved(b.db)).toEqual([entry]);
    expect(c.sync.removedSupport(b.id)).toBe("held");
    expect([...a.errors, ...b.errors, ...c.errors].map(String)).toEqual([]);
  } finally {
    await close();
  }
}, 15_000);

test("a peer without the removed list still syncs and reads as older", async () => {
  const { a, b, close } = await twoNodes({ older: "b" });
  try {
    await until(() => a.sync.removedSupport(b.id) === "older");
    // Its PoolObject is held all the same: a setting set on it arrives.
    await b.deps.setSetting("defaults.model", "opus");
    await until(() => a.settings.rows().some((r) => r.key === "defaults.model" && r.value === "opus"));
    expect(a.sync.removedSupport(b.id)).toBe("older");
    expect(b.sync.removedSupport(a.id)).toBe("held");
    // Not retried while the peer stays connected, and never reported.
    await Bun.sleep(300);
    expect(a.sync.removedSupport(b.id)).toBe("older");
    expect([...a.errors, ...b.errors].map(String)).toEqual([]);
  } finally {
    await close();
  }
}, 15_000);

test("a row written on a node fires its pool's change notification at once", async () => {
  const home = await mkdtemp("/tmp/meddle-rows-");
  const cfg = loadConfig({ HOME: home, MEDDLE_DATA_DIR: `${home}/d`, MEDDLE_TASK_ROOT: `${home}/t`, ...POOL_ENV });
  await ensureDataDirs(cfg);
  const db = openDb(paths(cfg).db);
  const pool = await startPool(cfg, db, poolSummaryOf(cfg, db), { log: () => {} });
  try {
    let fired = 0;
    const off = pool.onChange(() => fired++);
    // Counted with no await in between, so that a periodic refresh cannot pass for the write's notification.
    writeBranchRow(db, pool.identity.id, { project: "p", branch: "main", commit: "d".repeat(40), drops: [] });
    const afterBranch = fired;
    writeLineRow(db, {
      project: "p", task: "t", name: "w", holder: pool.identity.id, epoch: 0, commit: "d".repeat(40), base: [], archived: false,
    });
    const afterLine = fired;
    off();
    expect([afterBranch, afterLine]).toEqual([1, 2]);
  } finally {
    await pool.stop();
    db.close();
    await rm(home, { recursive: true, force: true });
  }
}, 15_000);

/** Keeps every `chord` stream `node` opens to its peers, in order. */
function chordStreamsOf(node: PoolNode): PeerStream[] {
  const opened: PeerStream[] = [];
  const open = node.net.openStream.bind(node.net);
  node.net.openStream = async (peerId, header) => {
    const s = await open(peerId, header);
    if (header.stream === "chord") opened.push(s);
    return s;
  };
  return opened;
}

/** Ends a stream from this side, as a stalled or broken link would end: the connection under it stays up. */
function breakStream(s: PeerStream): void {
  void s.stream.send.reset(0n).catch(() => {});
  void s.stream.recv.stop(0n).catch(() => {});
}

test("a peer view whose chord link closes while the peer stays online is held again and gets later rows and roster changes", async () => {
  const { a, b, start, close } = await twoNodes({ start: false });
  const opened = chordStreamsOf(a);
  try {
    start();
    await until(() => knows(a, b) && a.sync.removedSupport(b.id) === "held");
    const before = opened.length;

    breakStream(opened.at(-1)!);
    // The close is logged once, with the peer and why.
    await until(() => a.logs.some((l) => l.includes(`chord link to ${shortId(b.id)} closed`)));
    expect(a.logs.filter((l) => l.includes(`chord link to ${shortId(b.id)} closed`)).length).toBe(1);
    expect(a.net.isOnline(b.id)).toBe(true);

    // Held again over the same connection.
    await until(() => opened.length > before && a.sync.removedSupport(b.id) === "held");
    const row = { project: "p", task: "t", name: "w", holder: b.id, epoch: 0, commit: "d".repeat(40), base: [], archived: false };
    writeLineRow(b.db, row);
    await until(() => listLineRows(a.db, "p", "t").some((r) => r.name === "w"));
    b.store.upsert({ ...b.store.row(b.id)!, nodeId: C, hostname: "host-c" });
    b.changed();
    await until(() => a.store.row(C)?.hostname === "host-c");
    expect(a.sync.viewFor(b.id)?.signal.aborted).toBe(false);
  } finally {
    await close();
  }
}, 15_000);

test("after a peer's chord link closes, its view is never handed out aborted, and awaitView waits for the one held again", async () => {
  const { a, b, start, close } = await twoNodes({ start: false });
  const opened = chordStreamsOf(a);
  try {
    start();
    await until(() => knows(a, b));
    breakStream(opened.at(-1)!);
    await until(() => a.logs.some((l) => l.includes(`chord link to ${shortId(b.id)} closed`)));
    expect(a.sync.viewFor(b.id)?.signal.aborted ?? false).toBe(false);
    const view = await a.sync.awaitView(b.id, 5000);
    expect(view?.signal.aborted).toBe(false);
    const pool = await view!.host.get(PoolObject, {}, { signal: view!.signal });
    expect(pool.variant).toBe("peer");
    pool.release();
  } finally {
    await close();
  }
}, 15_000);

test("a peer view that hears nothing for longer than staleMs while the peer is online is held again", async () => {
  const { a, b, start, close } = await twoNodes({ start: false, sync: { refreshMs: 50, staleMs: 600 } });
  const opened = chordStreamsOf(a);
  try {
    start();
    await until(() => knows(a, b));
    // b's roster ticks with each self refresh; with b's sync stopped it goes quiet, though the link stays up.
    const before = opened.length;
    await b.sync.stop();
    await until(() => a.logs.some((l) => l.includes(`holding the pool of ${shortId(b.id)} again: nothing heard from it`)), 5000);
    await until(() => opened.length > before, 5000);
    expect(a.net.isOnline(b.id)).toBe(true);
  } finally {
    await close();
  }
}, 15_000);

test("peerRef right after a peer's chord link closed waits for the view held again, over the same connection", async () => {
  const A = await startPoolNode();
  const B = await startPoolNode();
  const opened: PeerStream[] = [];
  const open = A.net.openStream.bind(A.net);
  A.net.openStream = async (peerId, header) => {
    const s = await open(peerId, header);
    if (header.stream === "chord") opened.push(s);
    return s;
  };
  try {
    await linkNodes(A, B);
    await peerReady(A, B);
    const link = A.net.linkOf(B.id);
    breakStream(opened.at(-1)!);
    await until(() => A.logs.some((l) => l.includes(`chord link to ${shortId(B.id)} closed`)));
    const ref = await A.pool.peerRef(B.id, PeerObject);
    expect(ref.variant).toBe("peer");
    ref.release();
    expect(A.net.linkOf(B.id)).toEqual(link);
  } finally {
    for (const n of [A, B]) {
      await n.close();
      n.db.close();
      await rm(n.home, { recursive: true, force: true });
    }
  }
}, 30_000);

/** A path snapshot as iroh reports one; only what `selectedPath` reads matters. */
function snapshot(isSelected: boolean, isRelay: boolean, rttMs: number) {
  const stats = { rttMs, udpTxDatagrams: 0, udpTxBytes: 0, udpRxDatagrams: 0, udpRxBytes: 0, cwnd: 0, congestionEvents: 0, lostPackets: 0, lostBytes: 0, currentMtu: 0 };
  return { id: String(Math.random()), isSelected, remoteAddr: "x", isIp: !isRelay, isRelay, rttMs, stats };
}

test("selectedPath reads the path a connection uses: relayed or direct, and its round trip", () => {
  expect(selectedPath([snapshot(false, false, 3), snapshot(true, true, 84)])).toEqual({ relay: true, rttMs: 84 });
  expect(selectedPath([snapshot(true, false, 3), snapshot(false, true, 84)])).toEqual({ relay: false, rttMs: 3 });
  expect(selectedPath([snapshot(false, true, 84)])).toBeNull();
  expect(selectedPath([])).toBeNull();
});

test("a peer's link reads as direct with a round trip, and as behind once the peer's pool goes quiet", async () => {
  const { a, b, close } = await twoNodes({ sync: { refreshMs: 50, behindMs: 400 } });
  try {
    await until(() => knows(a, b));
    await until(() => a.net.pathOf(b.id)?.rttMs != null);
    expect(a.net.pathOf(b.id)).toMatchObject({ relay: false });
    expect(a.sync.linkState(b.id)).toEqual({ behindSince: null, closed: null });

    // b's roster ticks with each self refresh; with b's sync stopped it goes quiet.
    await b.sync.stop();
    await until(() => a.sync.linkState(b.id).behindSince !== null, 5000);
    expect(Date.parse(a.sync.linkState(b.id).behindSince!)).toBeLessThan(Date.now() - 400);
  } finally {
    await close();
  }
}, 15_000);

test("a node's summary carries its links, and its peers have them", async () => {
  const A = await startPoolNode();
  const B = await startPoolNode();
  try {
    await linkNodes(A, B);
    await peerReady(A, B);
    await until(async () => {
      await A.pool.refresh();
      return A.store.row(A.id)?.summary?.links[B.id]?.rttMs != null;
    });
    expect(A.store.row(A.id)?.summary?.links[B.id]).toMatchObject({ relay: false, behindSince: null, closed: null });
    // B has it from A's roster row.
    await until(() => B.store.row(A.id)?.summary?.links[B.id] !== undefined);
  } finally {
    for (const n of [A, B]) {
      await n.close();
      n.db.close();
      await rm(n.home, { recursive: true, force: true });
    }
  }
}, 30_000);
