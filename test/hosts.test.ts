// test/hosts.test.ts — the dashboard's per-node hosts: backoff after a failed socket, incompatible peers, and the node
// ids remembered to open them as the page starts.
import { test, expect } from "bun:test";
import type { Host } from "@earendil-works/chord";
import { Hosts, type HostEvents, rememberedNodes } from "../src/dashboard/ui/hooks";

const SELF = "a".repeat(64);
const PEER = "b".repeat(64);

function fakeHost(): Host & { closed: boolean } {
  const host = { closed: false, close: async () => { host.closed = true; } };
  return host as unknown as Host & { closed: boolean };
}

/** Hosts over a fake socket factory, clock and timer. */
function rig() {
  let now = 0;
  const timers: { at: number; fn: () => void }[] = [];
  const attempts: { nodeId: string; events: HostEvents; host: Host & { closed: boolean } }[] = [];
  const changes: string[] = [];
  const self = fakeHost();
  const hosts = new Hosts(SELF, self, {
    connect: (nodeId, events) => {
      const host = fakeHost();
      attempts.push({ nodeId, events, host });
      return host;
    },
    now: () => now,
    schedule: (fn, ms) => { timers.push({ at: now + ms, fn }); },
  });
  hosts.onChange((id) => changes.push(id));
  const advance = (ms: number) => {
    now += ms;
    for (const t of timers.filter((t) => t.at <= now)) {
      timers.splice(timers.indexOf(t), 1);
      t.fn();
    }
  };
  const last = () => attempts[attempts.length - 1]!;
  return { hosts, self, attempts, changes, advance, last, timers };
}

test("this node is always the /ws host; another node's host is made once and reused", () => {
  const { hosts, self, attempts, last } = rig();
  expect(hosts.for(SELF)).toBe(self);
  expect(attempts).toHaveLength(0);
  const host = hosts.for(PEER);
  expect(attempts).toHaveLength(1);
  expect(hosts.status(PEER)).toBe("connecting");
  expect(hosts.for(PEER)).toBe(host);
  last().events.opened();
  expect(hosts.status(PEER)).toBe("open");
  expect(attempts).toHaveLength(1);
});

test("a closed socket backs off 1 s doubling to 30 s, without opening a socket meanwhile", () => {
  const { hosts, attempts, changes, advance, last } = rig();
  const delays: number[] = [];
  for (let i = 0; i < 7; i++) {
    const host = hosts.for(PEER) as Host & { closed: boolean };
    expect(host).toBeDefined();
    last().events.closed();
    expect(host.closed).toBe(true);
    expect(hosts.status(PEER)).toBe("backoff");
    expect(hosts.for(PEER)).toBeUndefined();
    let waited = 0;
    while (hosts.status(PEER) === "backoff") { advance(500); waited += 500; }
    expect(hosts.status(PEER)).toBe("idle");
    delays.push(waited);
  }
  expect(delays).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000]);
  expect(attempts).toHaveLength(7);
  // every drop and every end of a backoff re-renders the views
  expect(changes.filter((id) => id === PEER).length).toBeGreaterThanOrEqual(14);
});

test("a socket that stayed open a while starts the backoff over at 1 s", () => {
  const { hosts, advance, last } = rig();
  for (let i = 0; i < 3; i++) {                       // 1 s, 2 s, 4 s
    hosts.for(PEER);
    last().events.closed();
    advance(30_000);
  }
  hosts.for(PEER);
  last().events.opened();
  advance(60_000);
  last().events.closed();
  advance(999);
  expect(hosts.status(PEER)).toBe("backoff");
  advance(1);
  expect(hosts.status(PEER)).toBe("idle");
});

test("a protocol mismatch marks the node incompatible: the host is closed and never retried", () => {
  const { hosts, attempts, changes, advance, last, timers } = rig();
  const host = hosts.for(PEER) as Host & { closed: boolean };
  last().events.mismatch();
  expect(host.closed).toBe(true);
  expect(hosts.status(PEER)).toBe("incompatible");
  expect(changes).toContain(PEER);
  last().events.closed();                              // the socket's close after the mismatch changes nothing
  advance(120_000);
  expect(hosts.status(PEER)).toBe("incompatible");
  expect(hosts.for(PEER)).toBeUndefined();
  expect(attempts).toHaveLength(1);
  expect(timers).toHaveLength(0);
});

test("events from a replaced attempt are ignored", () => {
  const { hosts, attempts, advance } = rig();
  hosts.for(PEER);
  const first = attempts[0]!;
  first.events.closed();
  advance(1000);
  hosts.for(PEER);
  first.events.closed();                               // late duplicate from the old socket
  first.events.mismatch();
  expect(hosts.status(PEER)).toBe("connecting");
  expect(attempts).toHaveLength(2);
});

test("rememberedNodes reads what the shell stored, and nothing else", () => {
  const C = "c".repeat(64);
  expect(rememberedNodes(JSON.stringify({ self: SELF, others: [PEER, C] }))).toEqual({ self: SELF, others: [PEER, C] });
  expect(rememberedNodes(JSON.stringify({ self: SELF, others: [] }))).toEqual({ self: SELF, others: [] });
  for (const bad of [null, "", "{", "[]", "null", JSON.stringify({ self: "abc", others: [] }), JSON.stringify({ self: SELF, others: [PEER, 7] }),
    JSON.stringify({ self: SELF }), JSON.stringify({ self: SELF.toUpperCase(), others: [] })]) {
    expect(rememberedNodes(bad)).toBeNull();
  }
});

test("closed, Hosts closes what it opened and opens no more", () => {
  const { hosts, self, attempts, advance, timers } = rig();
  const C = "c".repeat(64);
  const a = hosts.for(PEER) as Host & { closed: boolean };
  attempts[0]!.events.opened();
  const b = hosts.for(C) as Host & { closed: boolean };
  let closes = 0;
  for (const h of [a, b]) {
    const close = h.close.bind(h);
    h.close = async () => { closes++; await close(); };
  }
  hosts.close();
  expect([a.closed, b.closed]).toEqual([true, true]);
  // The sockets' own close afterwards closes nothing again, and starts no backoff.
  for (const attempt of attempts) attempt.events.closed();
  expect(closes).toBe(2);
  expect(timers).toHaveLength(0);
  expect(hosts.for(PEER)).toBeUndefined();
  expect(attempts).toHaveLength(2);
  advance(60_000);
  expect(hosts.for(C)).toBeUndefined();
  expect(attempts).toHaveLength(2);
  // This node's own host is not Hosts' to close.
  expect(hosts.for(SELF)).toBe(self);
  expect(self.closed).toBe(false);
});

test("a dropped node's host is closed and forgotten: the next for opens another at once", () => {
  const { hosts, attempts, changes } = rig();
  const a = hosts.for(PEER) as Host & { closed: boolean };
  hosts.drop(PEER);
  expect(a.closed).toBe(true);
  expect(hosts.status(PEER)).toBe("idle");
  expect(changes).toContain(PEER);
  attempts[0]!.events.closed();
  expect(hosts.status(PEER)).toBe("idle");
  expect(hosts.for(PEER)).not.toBe(a);
  expect(attempts).toHaveLength(2);
});

test("wake lets a node in backoff be asked for again at once", () => {
  const { hosts, attempts, changes, last } = rig();
  hosts.for(PEER);
  last().events.closed();
  expect(hosts.status(PEER)).toBe("backoff");
  changes.length = 0;
  hosts.wake();
  expect(hosts.status(PEER)).toBe("idle");
  expect(changes).toContain(PEER);
  expect(hosts.for(PEER)).toBeDefined();
  expect(attempts).toHaveLength(2);
  expect(hosts.status(PEER)).toBe("connecting");
});

test("a close just after a wake leaves the node to be asked for at once, once", () => {
  const { hosts, advance, last } = rig();
  hosts.for(PEER);
  last().events.opened();
  advance(20_000);
  hosts.wake();
  advance(1000);
  last().events.closed();
  expect(hosts.status(PEER)).toBe("idle");
  hosts.for(PEER);
  advance(1000);
  last().events.closed();
  expect(hosts.status(PEER)).toBe("backoff");
});
