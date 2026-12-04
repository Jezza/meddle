// test/tunnel.test.ts — the dashboard tunnel: a browser on one node reaching another node's objects over iroh.
import { test, expect } from "bun:test";
import { deflateRawSync } from "node:zlib";
import type { ServerWebSocket } from "bun";
import { createHost, webSocketLink, type Host } from "@earendil-works/chord";
import { startDashboard, type Dashboard } from "../src/dashboard/server";
import { IrohSocketShim, acceptDashboardStreams, bridgeSocket } from "../src/dashboard/tunnel";
import { BunSocketShim } from "../src/dashboard/ws-shim";
import { NodeObject, PoolObject, SessionObject } from "../src/state/contracts";
import { appendEvent } from "../src/store/events";
import { linkClient, linkNodes, startPoolNode, twoNodes } from "./pool-helpers";

type Node = Awaited<ReturnType<typeof startPoolNode>>;

const WAIT_MS = 10_000;

async function eventually(cond: () => boolean, ms = WAIT_MS): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await Bun.sleep(10);
  }
}

/** Starts `count` pool nodes, each accepting dashboard streams from its members; `run` gets them, all stopped after. */
async function withNodes(count: number, run: (nodes: Node[]) => Promise<void>): Promise<void> {
  const nodes: Node[] = [];
  const unsubscribes: (() => void)[] = [];
  try {
    for (let i = 0; i < count; i++) {
      const node = await startPoolNode();
      nodes.push(node);
      unsubscribes.push(acceptDashboardStreams(node.net, node.host, (id) => node.store.isMember(id)));
    }
    await run(nodes);
  } finally {
    for (const off of unsubscribes) off();
    for (const n of nodes) await n.close();
  }
}

/** Links the two nodes (both have the test pool's secret) and waits until each sees the other online. */
async function join(a: Node, b: Node): Promise<void> {
  await linkNodes(a, b);
  await eventually(() => a.net.isOnline(b.id) && b.net.isOnline(a.id));
}

/** A chord client host over a browser socket to `url`. */
function browserClient(url: string): { client: Host; socket: WebSocket } {
  const socket = new WebSocket(url);
  const client = createHost({ name: "browser", self: "browser", kind: "client", upstream: { link: webSocketLink(socket), principal: "node" } });
  return { client, socket };
}

/** Whether a WebSocket to `url` with `headers` opens (true) or is refused (false). */
function opens(url: string, headers: Record<string, string>): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = new WebSocket(url, { headers } as any);
    socket.addEventListener("open", () => { socket.close(); resolve(true); });
    socket.addEventListener("error", () => resolve(false));
    socket.addEventListener("close", () => resolve(false));
  });
}

const UPGRADE = {
  Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
};

/** Records every IrohSocketShim started while `run` runs, with how often each dispatched `close`. */
async function spyShims(run: (shims: { closes: number }[]) => Promise<void>): Promise<void> {
  const shims: { closes: number }[] = [];
  const start = IrohSocketShim.prototype.start;
  IrohSocketShim.prototype.start = function (this: IrohSocketShim) {
    const seen = { closes: 0 };
    shims.push(seen);
    this.addEventListener("close", () => { seen.closes++; });
    start.call(this);
  };
  try {
    await run(shims);
  } finally {
    IrohSocketShim.prototype.start = start;
  }
}

test("a browser reaches a remote node's objects through the tunnel", async () => {
  await spyShims((shims) => withNodes(2, async ([A, B]) => {
    await join(A!, B!);
    let dashboard: Dashboard | undefined;
    const browsers: Host[] = [];
    try {
      dashboard = await startDashboard({ ...A!.cfg, port: 0 }, A!.host, A!.pool);
      const path = `${dashboard.url.replace("http", "ws")}ws/node/${B!.id}`;

      const first = browserClient(path);
      browsers.push(first.client);
      const node = await first.client.get(NodeObject, {});
      expect(node.nodeId.value).toBe(B!.id);
      const pool = await first.client.get(PoolObject, {});
      if (pool.variant !== "default") throw new Error("expected the default variant");
      expect(pool.self.value).toBe(B!.id);
      const { manifest, nodeId } = await node.createTask({ title: "t", projects: [{ id: B!.project.id }] });
      expect(nodeId).toBe(B!.id);
      expect(B!.runner.state(manifest.id)).toBe("idle");
      node.release();
      pool.release();
      expect(shims).toHaveLength(1);

      // the browser leaves: B's end of the tunnel closes, once
      await first.client.close();
      await eventually(() => shims[0]!.closes > 0);
      await Bun.sleep(100);
      expect(shims[0]!.closes).toBe(1);

      // a fresh socket to the same path is a fresh tunnel
      const second = browserClient(path);
      browsers.push(second.client);
      const again = await second.client.get(NodeObject, {});
      expect(again.nodeId.value).toBe(B!.id);
      again.release();
      expect(shims).toHaveLength(2);

      // this node's own id is plain /ws
      const own = browserClient(`${dashboard.url.replace("http", "ws")}ws/node/${A!.id}`);
      browsers.push(own.client);
      const self = await own.client.get(NodeObject, {});
      expect(self.nodeId.value).toBe(A!.id);
      self.release();
      expect(shims).toHaveLength(2);
    } finally {
      for (const b of browsers) await b.close();
      await dashboard?.stop();
    }
  }));
}, 15_000);

test("a frame the other node packed reaches the browser as text", async () => {
  await withNodes(2, async ([A, B]) => {
    await join(A!, B!);
    let dashboard: Dashboard | undefined;
    let browser: Host | undefined;
    try {
      dashboard = await startDashboard({ ...A!.cfg, port: 0 }, A!.host, A!.pool);
      const { client, socket } = browserClient(`${dashboard.url.replace("http", "ws")}ws/node/${B!.id}`);
      browser = client;
      const kinds = new Set<string>();
      socket.addEventListener("message", (event) => kinds.add(typeof event.data));
      const node = await client.get(NodeObject, {});
      const { manifest } = await node.createTask({ title: "t", projects: [{ id: B!.project.id }] });
      const text = "x".repeat(100_000);
      appendEvent(B!.db, manifest.id, { type: "assistant", message: { id: "m", content: [{ type: "text", text }] } });
      const session = await client.get(SessionObject, { taskId: manifest.id });
      expect(JSON.stringify(session.window.value)).toContain(text);
      expect(kinds).toEqual(new Set(["string"]));
      session.release();
      node.release();
    } finally {
      await browser?.close();
      await dashboard?.stop();
    }
  });
}, 15_000);

test("unknown, removed and offline nodes fail fast; the tunnel path is gated like /ws", async () => {
  await withNodes(3, async ([A, B, C]) => {
    await join(A!, B!);
    await join(A!, C!);
    let dashboard: Dashboard | undefined;
    try {
      dashboard = await startDashboard({ ...A!.cfg, port: 0 }, A!.host, A!.pool);
      const url = dashboard.url;
      const port = new URL(url).port;

      const unknown = await fetch(`${url}ws/node/${"0".repeat(64)}`, { headers: UPGRADE });
      expect(unknown.status).toBe(404);
      expect(await unknown.text()).toBe("unknown node");
      const malformed = await fetch(`${url}ws/node/not-a-node`, { headers: UPGRADE });
      expect(malformed.status).toBe(404);
      expect(await malformed.text()).toBe("unknown node");

      // gated like /ws: another site's page, or the port under another name, never gets a tunnel
      const tunnel = `${url.replace("http", "ws")}ws/node/${B!.id}`;
      expect(await opens(tunnel, { Origin: "http://evil.example" })).toBe(false);
      expect((await fetch(`${url}ws/node/${B!.id}`, { headers: { ...UPGRADE, Origin: "http://evil.example" } })).status).toBe(403);
      expect((await fetch(`${url}ws/node/${B!.id}`, { headers: { ...UPGRADE, Host: `other.example:${port}` } })).status).toBe(403);
      expect(await opens(tunnel, { Origin: url.slice(0, -1) })).toBe(true);

      // an offline member answers 503 at once
      await C!.net.stop();
      await eventually(() => !A!.net.isOnline(C!.id));
      const started = Date.now();
      const offline = await fetch(`${url}ws/node/${C!.id}`, { headers: UPGRADE });
      expect(Date.now() - started).toBeLessThan(1000);
      expect(offline.status).toBe(503);
      expect(await offline.text()).toBe("node offline");

      // a removed node is unknown
      await A!.pool.remove(B!.id);
      const removed = await fetch(`${url}ws/node/${B!.id}`, { headers: UPGRADE });
      expect(removed.status).toBe(404);
      expect(await removed.text()).toBe("unknown node");
    } finally {
      await dashboard?.stop();
    }
  });
}, 15_000);

test("without a pool the tunnel path answers 404", async () => {
  const node = await startPoolNode();
  let dashboard: Dashboard | undefined;
  try {
    dashboard = await startDashboard({ ...node.cfg, port: 0 }, node.host);
    const response = await fetch(`${dashboard.url}ws/node/${node.id}`, { headers: UPGRADE });
    expect(response.status).toBe(404);
  } finally {
    await dashboard?.stop();
    await node.close();
  }
}, 15_000);

/**
 * A message as chord packs it for a WebSocket: `[envelope length: u32 BE][envelope JSON, with z: field][deflated
 * payload]`, and the text frame it stands for.
 */
function packed(envelope: object, field: string, payload: unknown): { bytes: Uint8Array; text: string } {
  const json = JSON.stringify(payload);
  const head = new TextEncoder().encode(JSON.stringify({ ...envelope, z: field }));
  const body = deflateRawSync(json);
  const bytes = new Uint8Array(4 + head.byteLength + body.byteLength);
  new DataView(bytes.buffer).setUint32(0, head.byteLength);
  bytes.set(head, 4);
  bytes.set(body, 4 + head.byteLength);
  return { bytes, text: JSON.stringify({ ...envelope, [field]: payload }) };
}

test("the tunnel carries binary frames up, and a packed one down as its text; one it cannot inflate ends it", async () => {
  const pair = await twoNodes();
  const { a, b } = pair;
  type Data = { shim?: BunSocketShim };
  const server = Bun.serve<Data, never>({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, server) {
      return server.upgrade(request, { data: {} }) ? undefined : new Response("expected a WebSocket upgrade", { status: 400 });
    },
    websocket: {
      open(ws: ServerWebSocket<Data>) {
        const shim = new BunSocketShim(ws as ServerWebSocket<unknown>);
        ws.data.shim = shim;
        void bridgeSocket(shim, a.net, b.id);
      },
      message(ws: ServerWebSocket<Data>, data) {
        ws.data.shim?.dispatchMessage(data);
      },
      close(ws: ServerWebSocket<Data>) {
        ws.data.shim?.dispatchClose();
      },
    },
  });
  const remotes: IrohSocketShim[] = [];
  const browsers: WebSocket[] = [];
  /** A browser's socket through the tunnel, open, with what it got and how it closed. */
  const openBrowser = async () => {
    const browser = new WebSocket(`ws://127.0.0.1:${server.port}/`);
    browsers.push(browser);
    browser.binaryType = "arraybuffer";
    const got: unknown[] = [];
    browser.addEventListener("message", (event) => got.push(event.data));
    const closed = Promise.withResolvers<{ code: number; reason: string }>();
    browser.addEventListener("close", (event) => closed.resolve({ code: event.code, reason: event.reason }));
    await new Promise((resolve, reject) => {
      browser.addEventListener("open", resolve);
      browser.addEventListener("error", reject);
    });
    return { browser, got, closed: closed.promise };
  };
  try {
    await eventually(() => a.net.isOnline(b.id));
    const atRemote: unknown[] = [];
    const off = b.net.onStream((s) => {
      if (s.header.stream !== "dashboard") return false;
      const shim = new IrohSocketShim(s);
      shim.addEventListener("message", (event) => atRemote.push(event.data));
      shim.start();
      remotes.push(shim);
      return true;
    });
    try {
      const { browser, got: atBrowser, closed } = await openBrowser();
      const mib = (seed: number) => Uint8Array.from({ length: 1024 * 1024 }, (_, i) => (i * 31 + seed) & 0xff);
      const up = mib(7);
      browser.send(up);
      browser.send("hello remote");
      await eventually(() => remotes.length === 1 && atRemote.length === 2);
      const remote = remotes[0]!;
      expect(atRemote[0]).toBeInstanceOf(Uint8Array);
      expect(Buffer.from(atRemote[0] as Uint8Array).equals(Buffer.from(up))).toBe(true);
      expect(atRemote[1]).toBe("hello remote");

      // A packed message reaches the browser as the text frame it stands for.
      const down = packed({ t: "result", id: 7 }, "value", { text: "y".repeat(1024 * 1024) });
      remote.send(down.bytes);
      remote.send("hello browser");
      await eventually(() => atBrowser.length === 2);
      expect(atBrowser[0]).toBe(down.text);
      expect(atBrowser[1]).toBe("hello browser");

      // the remote end closes: the browser's socket is closed 1011 `tunnel closed`
      remote.close();
      expect(remote.readyState).toBe(3);
      expect(await closed).toEqual({ code: 1011, reason: "tunnel closed" });

      // A binary frame that is no packed message ends the tunnel as a failed read does.
      const second = await openBrowser();
      second.browser.send("hello again");
      await eventually(() => remotes.length === 2 && atRemote.length === 3);
      remotes[1]!.send(mib(13));
      expect(await second.closed).toEqual({ code: 1011, reason: "tunnel closed" });
      expect(second.got).toEqual([]);
    } finally {
      off();
    }
  } finally {
    for (const browser of browsers) browser.close();
    for (const remote of remotes) remote.close();
    await server.stop(true);
    await pair.close();
  }
}, 15_000);
