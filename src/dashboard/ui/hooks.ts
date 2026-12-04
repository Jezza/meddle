// chord references and state members as Preact hooks.
import { type Dispatch, type StateUpdater, useEffect, useRef, useState } from "preact/hooks";
import { createHost, webSocketLink, type AnyContract, type Host, type InputOf, type Readable, type Ref } from "@earendil-works/chord";
import { isNodeId } from "../../pool/ids";
import { type View, viewOf } from "./thread-model";

/** A socket to the node the page came from at `path` (`/ws`, `/ws/node/<nodeId>`). */
export function nodeSocket(path: string): WebSocket {
  return new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}${path}`);
}

/** A chord client host whose upstream is `socket`; `onMismatch` runs when the far side speaks another link protocol. */
export function clientHost(socket: WebSocket, onMismatch: () => void): Host {
  return createHost({
    name: "browser",
    self: "browser",
    kind: "client",
    upstream: { link: webSocketLink(socket), principal: "node", onProtocolMismatch: onMismatch },
  });
}

/** A chord client host with no upstream yet: `selfUpstream` gives it this node's `/ws`, and gives it again. */
export function bareClientHost(): Host {
  return createHost({ name: "browser", self: "browser", kind: "client" });
}

/**
 * `host`'s link to this node over `/ws`, opened again whenever its socket closes. `onMismatch` runs (and no socket is
 * opened again) when the node speaks another link protocol.
 */
export function selfUpstream(host: Host, onMismatch: () => void): Upstream {
  return new Upstream({
    connect(events) {
      const socket = nodeSocket("/ws");
      socket.addEventListener("open", () => events.opened());
      socket.addEventListener("close", () => events.closed());
      host.connect(webSocketLink(socket), { principal: "node", onProtocolMismatch: () => events.mismatch() });
    },
    mismatch: onMismatch,
    now: () => Date.now(),
    schedule: (fn, ms) => { setTimeout(fn, ms); },
  });
}

/** What a node's host is doing: none yet (`idle`), its socket opening or open, waiting to retry, or never again. */
export type HostStatus = "idle" | "connecting" | "open" | "backoff" | "incompatible";

/** What one connection attempt reports back to `Hosts`. */
export type HostEvents = { opened(): void; closed(): void; mismatch(): void };

export type HostsDeps = {
  /** Opens a host to `nodeId`, reporting its socket's open and close and a protocol mismatch through `events`. */
  connect(nodeId: string, events: HostEvents): Host;
  now(): number;
  schedule(fn: () => void, ms: number): void;
};

const BACKOFF_FIRST_MS = 1000;
const BACKOFF_MAX_MS = 30_000;
/** A socket open at least this long counts as a success: the next failure backs off from the start again. */
const STABLE_MS = 10_000;
/** A close this long after a wake is part of it: the phone's page hears of its dead sockets once it is shown. */
export const WAKE_GRACE_MS = 5000;

/** How long to wait before the next socket after `failures` failed ones in a row. */
const backoffMs = (failures: number) => Math.min(BACKOFF_FIRST_MS * 2 ** failures, BACKOFF_MAX_MS);

export type UpstreamDeps = {
  /** Opens a socket to this node as the host's upstream link, reporting its open and close and a protocol mismatch. */
  connect(events: HostEvents): void;
  mismatch(): void;
  now(): number;
  schedule(fn: () => void, ms: number): void;
};

/**
 * This node's own link (`/ws`), opened again when its socket closes, after the same backoff as `Hosts`, or at once on
 * `wake` (the page shown again, the network back). A socket that closes within `WAKE_GRACE_MS` of a wake died while the
 * page was hidden and is opened again at once too, the first time only: a second close backs off as any other. The
 * host's references keep their values meanwhile and re-hold over the new link; calls wait for it. `open` holds from the
 * start until a socket closes, and again once one opens; `onChange` hears it change.
 */
export class Upstream {
  readonly #deps: UpstreamDeps;
  readonly #listeners = new Set<() => void>();
  #open = true;
  #attempt = 0;
  #openedAt: number | null = null;
  #failures = 0;
  #waiting = false;
  #incompatible = false;
  /** When the open socket's close would still count as part of a wake; null when it would not. */
  #wokenAt: number | null = null;

  constructor(deps: UpstreamDeps) {
    this.#deps = deps;
    this.#connect();
  }

  get open(): boolean {
    return this.#open;
  }

  /**
   * Opens a socket now if one is waiting out its backoff; otherwise the open socket, if it closes within
   * `WAKE_GRACE_MS`, is opened again at once.
   */
  wake(): void {
    if (this.#waiting) {
      this.#wokenAt = null;
      this.#connect();
    } else {
      this.#wokenAt = this.#deps.now();
    }
  }

  onChange(cb: () => void): () => void {
    this.#listeners.add(cb);
    return () => { this.#listeners.delete(cb); };
  }

  #connect(): void {
    const attempt = ++this.#attempt;
    const current = () => attempt === this.#attempt && !this.#incompatible;
    this.#waiting = false;
    this.#openedAt = null;
    this.#deps.connect({
      opened: () => {
        if (!current()) return;
        this.#openedAt = this.#deps.now();
        this.#set(true);
      },
      closed: () => {
        if (!current()) return;
        const now = this.#deps.now();
        const stable = this.#openedAt !== null && now - this.#openedAt >= STABLE_MS;
        if (stable) this.#failures = 0;
        const woken = this.#wokenAt !== null && now - this.#wokenAt <= WAKE_GRACE_MS;
        this.#wokenAt = null;
        if (woken) {
          this.#set(false);
          this.#connect();
          return;
        }
        this.#waiting = true;
        this.#deps.schedule(() => { if (attempt === this.#attempt && this.#waiting) this.#connect(); }, backoffMs(this.#failures++));
        this.#set(false);
      },
      mismatch: () => {
        if (!current()) return;
        this.#incompatible = true;
        this.#deps.mismatch();
      },
    });
  }

  #set(open: boolean): void {
    if (open === this.#open) return;
    this.#open = open;
    for (const cb of this.#listeners) cb();
  }
}

/** The browser's `HostsDeps`: a socket to `/ws/node/<nodeId>` and a client host over it. */
const browserDeps: HostsDeps = {
  connect(nodeId, events) {
    const socket = nodeSocket(`/ws/node/${encodeURIComponent(nodeId)}`);
    socket.addEventListener("open", () => events.opened());
    socket.addEventListener("close", () => events.closed());
    return clientHost(socket, () => events.mismatch());
  },
  now: () => Date.now(),
  schedule: (fn, ms) => { setTimeout(fn, ms); },
};

type Entry =
  | { status: "connecting" | "open"; host: Host; openedAt: number | null; failures: number }
  | { status: "backoff" | "idle"; failures: number }
  | { status: "incompatible" };

/**
 * One client host per node, created on first use over `/ws/node/<nodeId>` and dropped when its socket closes. A dropped
 * node waits out a backoff (1 s doubling to 30 s, from the start again after a socket stayed open 10 s) before `for`
 * opens another; a node whose link protocol differs is `incompatible` and never retried. `onChange` tells the views to
 * re-render whenever a node's status changes. `wake` (the page shown again, the network back) ends every backoff at
 * once, and a node whose socket closes within `WAKE_GRACE_MS` of it is left to be asked for at once, the first time
 * only. Made as the page starts (from the node ids the shell remembered), they are the shell's when this node is the
 * one remembered, and closed otherwise.
 */
export class Hosts {
  readonly #entries = new Map<string, Entry>();
  readonly #listeners = new Set<(nodeId: string) => void>();
  readonly #deps: HostsDeps;
  #closed = false;
  /** The last wake, and the nodes whose close has already been taken as part of it. */
  #woken: { at: number; spent: Set<string> } | null = null;

  constructor(readonly selfId: string, readonly selfHost: Host, deps: Partial<HostsDeps> = {}) {
    this.#deps = { ...browserDeps, ...deps };
  }

  /** The host for `nodeId` (the `/ws` host for this node), opened now if need be; undefined while it may not be. */
  for(nodeId: string): Host | undefined {
    if (nodeId === this.selfId) return this.selfHost;
    if (this.#closed) return undefined;
    const entry = this.#entries.get(nodeId);
    if (entry?.status === "connecting" || entry?.status === "open") return entry.host;
    if (entry?.status === "backoff" || entry?.status === "incompatible") return undefined;
    return this.#connect(nodeId, entry?.failures ?? 0);
  }

  status(nodeId: string): HostStatus {
    if (nodeId === this.selfId) return "open";
    return this.#entries.get(nodeId)?.status ?? "idle";
  }

  /** Closes every host it opened; `for` then opens none. */
  close(): void {
    this.#closed = true;
    const entries = [...this.#entries.values()];
    // Cleared first, so that the closing sockets' events find no attempt of theirs.
    this.#entries.clear();
    for (const entry of entries) if (entry.status === "connecting" || entry.status === "open") entry.host.close().catch(() => {});
  }

  /**
   * Closes `nodeId`'s host, if it has one open, and forgets it: `for` opens another, with no backoff. For a node the
   * page asked for before it knew the node was offline or gone.
   */
  drop(nodeId: string): void {
    const entry = this.#entries.get(nodeId);
    if (entry === undefined) return;
    this.#entries.delete(nodeId);
    if (entry.status === "connecting" || entry.status === "open") entry.host.close().catch(() => {});
    this.#notify(nodeId);
  }

  /**
   * Every node waiting out a backoff may be asked for again at once (the page shown again, the network back), keeping
   * its count of failures; a node whose socket closes within `WAKE_GRACE_MS` may be too, once.
   */
  wake(): void {
    if (this.#closed) return;
    const spent = new Set<string>();
    this.#woken = { at: this.#deps.now(), spent };
    for (const [nodeId, entry] of [...this.#entries]) {
      if (entry.status !== "backoff") continue;
      // Its close was heard before the wake: this one is what it was for.
      spent.add(nodeId);
      this.#set(nodeId, { status: "idle", failures: entry.failures });
    }
  }

  /** `cb` runs whenever a node's status changes, so views re-render and ask `for` again. Returns the unsubscribe. */
  onChange(cb: (nodeId: string) => void): () => void {
    this.#listeners.add(cb);
    return () => { this.#listeners.delete(cb); };
  }

  #connect(nodeId: string, failures: number): Host {
    let entry: Entry | undefined;
    const current = () => entry !== undefined && this.#entries.get(nodeId) === entry;
    const host = this.#deps.connect(nodeId, {
      opened: () => {
        if (!current() || entry!.status !== "connecting") return;
        this.#set(nodeId, (entry = { ...entry!, status: "open", openedAt: this.#deps.now() }));
      },
      closed: () => {
        if (!current()) return;
        const was = entry as Extract<Entry, { host: Host }>;
        const now = this.#deps.now();
        const stable = was.openedAt !== null && now - was.openedAt >= STABLE_MS;
        const woken = this.#woken;
        if (woken !== null && now - woken.at <= WAKE_GRACE_MS && !woken.spent.has(nodeId)) {
          // A socket that died while the page was hidden: no backoff, the first time.
          woken.spent.add(nodeId);
          was.host.close().catch(() => {});
          this.#set(nodeId, { status: "idle", failures: stable ? 0 : was.failures });
          return;
        }
        this.#backoff(nodeId, was.host, stable ? 0 : was.failures);
      },
      mismatch: () => {
        if (!current()) return;
        (entry as Extract<Entry, { host: Host }>).host.close().catch(() => {});
        this.#set(nodeId, { status: "incompatible" });
      },
    });
    entry = { status: "connecting", host, openedAt: null, failures };
    this.#entries.set(nodeId, entry);
    return host;
  }

  #backoff(nodeId: string, host: Host, failures: number): void {
    host.close().catch(() => {});
    const entry = { status: "backoff", failures: failures + 1 } as const;
    this.#set(nodeId, entry);
    const delay = backoffMs(failures);
    this.#deps.schedule(() => {
      if (!this.#closed && this.#entries.get(nodeId) === entry) this.#set(nodeId, { status: "idle", failures: entry.failures });
    }, delay);
  }

  #set(nodeId: string, entry: Entry): void {
    this.#entries.set(nodeId, entry);
    this.#notify(nodeId);
  }

  #notify(nodeId: string): void {
    for (const cb of this.#listeners) cb(nodeId);
  }
}

/** Where the shell keeps the pool's node ids (`RememberedNodes`), so that the next page opens their sockets at once. */
export const NODES_KEY = "meddle.pool.nodes";

/** This node's id and the other online members', as the shell last stored them. */
export type RememberedNodes = { self: string; others: string[] };

/** What a stored value remembers; null for none, or for anything that is not it (ids are 64 hex digits). */
export function rememberedNodes(stored: string | null): RememberedNodes | null {
  if (stored === null || stored === "") return null;
  let value: unknown;
  try {
    value = JSON.parse(stored);
  } catch {
    return null;
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const { self, others } = value as { self?: unknown; others?: unknown };
  if (typeof self !== "string" || !isNodeId(self) || !Array.isArray(others)) return null;
  if (!others.every((id): id is string => typeof id === "string" && isNodeId(id))) return null;
  return { self, others };
}

/**
 * The current value of a state member, re-rendering on every new one. Once its reference has ended (its node's socket
 * closed) the last value read stands in until the view re-renders without it.
 */
export function useValue<T>(readable: Readable<T>): T {
  const [, tick] = useState(0);
  const last = useRef<{ value: T } | undefined>(undefined);
  useEffect(() => readable.subscribe(() => tick((n) => n + 1)), [readable]);
  try {
    last.current = { value: readable.value };
  } catch (err) {
    if (last.current === undefined) throw err;
  }
  return last.current.value;
}

/** A reference held while the component is mounted (and released after), or why it could not be had. */
export function useObject<C extends AnyContract>(host: Host, contract: C, input: InputOf<C>): { ref?: Ref<C>; error?: string } {
  const key = JSON.stringify(input);
  const [state, setState] = useState<{ host: Host; key: string; ref?: Ref<C>; error?: string } | null>(null);
  useEffect(() => {
    let live = true;
    let held: { release(): void } | undefined;
    setState(null);
    host.get(contract, input).then(
      (ref) => {
        const releasable = ref as unknown as { release(): void };
        if (!live) return releasable.release();
        held = releasable;
        setState({ host, key, ref });
      },
      (err: unknown) => { if (live) setState({ host, key, error: errorText(err) }); },
    );
    return () => {
      live = false;
      held?.release();
    };
  }, [host, contract, key]);
  // A reference from a host (or input) no longer asked for is never handed out, not even for the render before the effect.
  if (state === null || state.host !== host || state.key !== key) return {};
  return { ref: state.ref, error: state.error };
}

/** Runs a method call, remembering whether one is in flight and its error. */
export function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (fn: () => Promise<unknown>): Promise<boolean> => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      return true;
    } catch (err) {
      setError(errorText(err));
      return false;
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, run };
}

/**
 * Text being written, kept in localStorage under `meddle.draft.<key>` as it is typed: it outlives the view it is typed
 * in (another task opened meanwhile, a reload) until it is set to nothing, as a sent text is. The setter writes through
 * at once rather than from an effect, so a draft cleared just before the view goes away is cleared all the same.
 */
export function useDraft(key: string): [string, Dispatch<StateUpdater<string>>] {
  const name = `meddle.draft.${key}`;
  const [text, setText] = useState(() => {
    try {
      return localStorage.getItem(name) ?? "";
    } catch {
      return "";
    }
  });
  const now = useRef(text);
  const set = (next: StateUpdater<string>) => {
    const value = typeof next === "function" ? next(now.current) : next;
    now.current = value;
    try {
      if (value === "") localStorage.removeItem(name);
      else localStorage.setItem(name, value);
    } catch {
      // a private window, or storage full: the draft lasts as long as the view
    }
    setText(value);
  };
  return [text, set];
}

/** The time now, renewed every `ms`: every minute for an age or a window's reset, every second for a countdown. */
export function useNow(ms = 60_000): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(timer);
  }, [ms]);
  return now;
}

/** Renders again every `ms` while mounted; never for null. */
export function useTick(ms: number | null) {
  const [, setTick] = useState(0);
  useEffect(() => {
    if (ms === null) return;
    const timer = setInterval(() => setTick((n) => n + 1), ms);
    return () => clearInterval(timer);
  }, [ms]);
}

/** A phone's width: the sidebar becomes a drawer, and the task page's head and bar lean. */
export const NARROW = "(max-width: 760px)";

/** Whether the page is as narrow as a phone (`NARROW`), again whenever that changes (a turn, a resize). */
export function useNarrow(): boolean {
  const [narrow, setNarrow] = useState(() => matchMedia(NARROW).matches);
  useEffect(() => {
    const media = matchMedia(NARROW);
    const change = () => setNarrow(media.matches);
    media.addEventListener("change", change);
    return () => media.removeEventListener("change", change);
  }, []);
  return narrow;
}

/** A switch remembered per browser under `key` (`store`); off where it never was, or storage is out of reach. */
export function stored(key: string): boolean {
  try {
    return localStorage.getItem(key) === "1";
  } catch {
    return false;
  }
}

export function store(key: string, on: boolean): void {
  try {
    localStorage.setItem(key, on ? "1" : "0");
  } catch {
    // a private window: remembered for this page only
  }
}

/** The thread view this browser picked (`storeView`); Compact where it never picked one, or storage is out of reach. */
export function storedView(): View {
  try {
    return viewOf(localStorage.getItem(VIEW_KEY));
  } catch {
    return "compact";
  }
}

export function storeView(view: View): void {
  try {
    localStorage.setItem(VIEW_KEY, view);
  } catch {
    // a private window: remembered for this page only
  }
}

const VIEW_KEY = "meddle.view";

export function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
