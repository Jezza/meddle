// Bun's server-side WebSockets as chord expects them: chord's `webSocketLink` wants a socket with `addEventListener`,
// and Bun's `ServerWebSocket` is fed by handlers instead.
import type { ServerWebSocket } from "bun";
import type { WebSocketLike } from "@earendil-works/chord";

type Listener = (event: { readonly data: unknown }) => void;
type EventType = "open" | "message" | "close" | "error";

/** A Bun `ServerWebSocket` with `addEventListener`, fed by `Bun.serve`'s `websocket` handlers. */
export class BunSocketShim implements WebSocketLike {
  #listeners: Record<EventType, Set<Listener>> = { open: new Set(), message: new Set(), close: new Set(), error: new Set() };

  constructor(private readonly socket: ServerWebSocket<unknown>) {}

  get readyState(): number {
    return this.socket.readyState;
  }

  /**
   * Sends a text message compressed, when the socket agreed to `permessage-deflate` (Bun compresses only what it is told
   * to), and a binary one as it is: that is a frame chord deflated already (`Packed`), which would not shrink again.
   * The dashboard's own links pack nothing, and a tunnel sends the other node's packed frames as their text
   * (`bridgeSocket`).
   */
  send(data: string | Uint8Array): void {
    this.socket.send(data, typeof data === "string");
  }

  close(code?: number, reason?: string): void {
    this.socket.close(code, reason);
  }

  addEventListener(type: "message", listener: (event: { readonly data: unknown }) => void): void;
  addEventListener(type: "open" | "close" | "error", listener: () => void): void;
  addEventListener(type: EventType, listener: Listener): void {
    this.#listeners[type].add(listener);
  }

  dispatchMessage(data: string | Buffer): void {
    for (const listener of this.#listeners.message) listener({ data });
  }

  dispatchClose(): void {
    for (const listener of this.#listeners.close) listener({ data: undefined });
  }

  dispatchError(): void {
    for (const listener of this.#listeners.error) listener({ data: undefined });
  }
}
