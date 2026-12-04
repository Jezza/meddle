// test/ws-shim.test.ts
import { test, expect } from "bun:test";
import { connect } from "node:net";
import type { ServerWebSocket } from "bun";
import { createHost, webSocketLink, type Host } from "@earendil-works/chord";
import { startDashboard } from "../src/dashboard/server";
import { BunSocketShim } from "../src/dashboard/ws-shim";
import { NodeObject, SessionObject } from "../src/state/host";
import { appendEvent } from "../src/store/events";
import { VERSION } from "../src/version";
import { startPoolNode } from "./pool-helpers";

test("the dashboard serves the UI and a chord link on /ws", async () => {
  const node = await startPoolNode();
  const { host } = node;
  let dashboard: Awaited<ReturnType<typeof startDashboard>> | undefined;
  let client: Host | undefined;
  try {
    dashboard = await startDashboard({ ...node.cfg, port: 0 }, host);
    expect(dashboard.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/$/);

    const page = await fetch(dashboard.url);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("<html");
    const script = await fetch(`${dashboard.url}main.js`);
    expect(script.status).toBe(200);
    expect(script.headers.get("content-type")).toContain("javascript");
    expect((await script.text()).length).toBeGreaterThan(0);

    const socket = new WebSocket(`${dashboard.url.replace("http", "ws")}ws`);
    client = createHost({ name: "client", self: "client", kind: "client", upstream: { link: webSocketLink(socket), principal: "node" } });
    const nodeObject = await client.get(NodeObject, {});
    expect(nodeObject.version.value).toBe(VERSION);
    expect(nodeObject.projectIds.value).toContain(node.project.id);
    nodeObject.release();

    // another site's page, or a request reaching the port under another name, never gets a link
    const ws = `${dashboard.url.replace("http", "ws")}ws`;
    expect(await opens(ws, { Origin: "http://evil.example" })).toBe(false);
    expect((await fetch(`${dashboard.url}ws`, { headers: { Origin: "http://evil.example" } })).status).toBe(403);
    expect((await fetch(dashboard.url, { headers: { Host: `evil.example:${new URL(dashboard.url).port}` } })).status).toBe(403);
    // the dashboard's own page does
    const own = new WebSocket(ws, { headers: { Origin: dashboard.url.slice(0, -1) } } as any);
    const ownClient = createHost({ name: "own", self: "own", kind: "client", upstream: { link: webSocketLink(own), principal: "node" } });
    try {
      const fromOwnPage = await ownClient.get(NodeObject, {});
      expect(fromOwnPage.version.value).toBe(VERSION);
      fromOwnPage.release();
    } finally {
      await ownClient.close();
    }
  } finally {
    await client?.close();
    await dashboard?.stop();
    await node.close();
  }
});

/** Whether a WebSocket to `url` with `headers` opens (true) or is refused (false). */
function opens(url: string, headers: Record<string, string>): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = new WebSocket(url, { headers } as any);
    socket.addEventListener("open", () => { socket.close(); resolve(true); });
    socket.addEventListener("error", () => resolve(false));
    socket.addEventListener("close", () => resolve(false));
  });
}

/**
 * Opens a raw connection to the dashboard on `port`, asks to upgrade `/ws` with `headers` besides the handshake's own,
 * and gives back the response's head and the bytes that arrived after it within 300 ms: the node speaks first, its
 * `hello` frame following the handshake unasked.
 */
function upgrade(port: number, headers: Record<string, string> = {}): Promise<{ head: string; frames: Buffer }> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const socket = connect(port, "127.0.0.1", () => {
      const lines = [
        "GET /ws HTTP/1.1",
        `Host: 127.0.0.1:${port}`,
        "Upgrade: websocket",
        "Connection: Upgrade",
        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
        "Sec-WebSocket-Version: 13",
        ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`),
      ];
      socket.write(`${lines.join("\r\n")}\r\n\r\n`);
    });
    socket.on("data", (chunk: Buffer) => chunks.push(chunk));
    socket.on("error", reject);
    setTimeout(() => {
      socket.destroy();
      const all = Buffer.concat(chunks);
      const end = all.indexOf("\r\n\r\n");
      if (end < 0) return reject(new Error(`no response head in ${JSON.stringify(all.toString())}`));
      resolve({ head: all.subarray(0, end).toString(), frames: all.subarray(end + 4) });
    }, 300);
  });
}

/** The `Sec-WebSocket-Extensions` line of a response head, or null. */
function extensionsLine(head: string): string | null {
  return head.split("\r\n").find((line) => line.toLowerCase().startsWith("sec-websocket-extensions:")) ?? null;
}

/** The payload of the server's (unmasked) frame at the start of `frames`. */
function payload(frames: Buffer): Buffer {
  const length = frames[1]! & 0x7f;
  if (length === 126) return frames.subarray(4, 4 + frames.readUInt16BE(2));
  if (length === 127) return frames.subarray(10, 10 + Number(frames.readBigUInt64BE(2)));
  return frames.subarray(2, 2 + length);
}

test("a socket agrees to compression: each message on its own from the node, a window kept from the browser", async () => {
  const dashboard = await startDashboard({ port: 0 }, createHost({ name: "node", self: "node" }));
  try {
    const port = Number(new URL(dashboard.url).port);
    const { head, frames } = await upgrade(port, { "Sec-WebSocket-Extensions": "permessage-deflate; client_max_window_bits" });
    expect(head).toStartWith("HTTP/1.1 101");
    const extensions = extensionsLine(head);
    expect(extensions).toContain("permessage-deflate");
    expect(extensions).toContain("server_no_context_takeover");
    expect(extensions).not.toContain("client_no_context_takeover");
    expect(frames.length).toBeGreaterThan(0);
    expect(frames[0]! & 0x40).toBe(0x40);
  } finally {
    await dashboard.stop();
  }
});

test("a payload over chord's packing threshold reaches the browser as text", async () => {
  const node = await startPoolNode();
  let dashboard: Awaited<ReturnType<typeof startDashboard>> | undefined;
  let client: Host | undefined;
  try {
    dashboard = await startDashboard({ ...node.cfg, port: 0 }, node.host);
    const socket = new WebSocket(`${dashboard.url.replace("http", "ws")}ws`);
    const kinds = new Set<string>();
    socket.addEventListener("message", (event) => kinds.add(typeof event.data));
    client = createHost({ name: "client", self: "client", kind: "client", upstream: { link: webSocketLink(socket), principal: "node" } });
    const nodeObject = await client.get(NodeObject, {});
    const { id } = (await nodeObject.createTask({ title: "t", projects: [{ id: node.project.id }] })).manifest;
    const text = "x".repeat(100_000);
    appendEvent(node.db, id, { type: "assistant", message: { id: "m", content: [{ type: "text", text }] } });
    const session = await client.get(SessionObject, { taskId: id });
    expect(JSON.stringify(session.window.value)).toContain(text);
    expect(kinds).toEqual(new Set(["string"]));
    session.release();
    nodeObject.release();
  } finally {
    await client?.close();
    await dashboard?.stop();
    await node.close();
  }
});

test("a text message goes out compressed, a binary one as it is", () => {
  const calls: [string | Uint8Array, boolean | undefined][] = [];
  const fake = { send: (data: string | Uint8Array, compress?: boolean) => calls.push([data, compress]) };
  const shim = new BunSocketShim(fake as unknown as ServerWebSocket<unknown>);
  shim.send("x");
  const bytes = new Uint8Array([1]);
  shim.send(bytes);
  expect(calls).toEqual([["x", true], [bytes, false]]);
});

test("a client that offers no compression gets plain frames", async () => {
  const dashboard = await startDashboard({ port: 0 }, createHost({ name: "node", self: "node" }));
  try {
    const port = Number(new URL(dashboard.url).port);
    const { head, frames } = await upgrade(port);
    expect(head).toStartWith("HTTP/1.1 101");
    expect(extensionsLine(head)).toBeNull();
    expect(frames[0]).toBe(0x81);
    expect(payload(frames).toString()).toStartWith(`{"t":"hello"`);
  } finally {
    await dashboard.stop();
  }
});
