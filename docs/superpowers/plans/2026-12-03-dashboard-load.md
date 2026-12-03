# Dashboard Load Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Opening the dashboard sends about 0.25 MB the first time and about 50 KB after, instead of 3.6 MB.

**Architecture:** Three independent changes on the node, none to a contract or to the link protocol. The page, its
script and its files become in-memory static files with an ETag and lazily made encodings, the script minified and
also served at an address named after its content. The dashboard's sockets negotiate `permessage-deflate` with a
window kept per socket. The sidebar holds a node's archived tasks only while its Archived section is open, and counts
them from the ids each node already serves.

**Tech Stack:** Bun 1.4.4 (`Bun.serve`, `Bun.build`, `node:zlib`), Preact, chord 1.4.0, `bun:test`.

**Spec:** `docs/superpowers/specs/2026-12-03-dashboard-load-design.md`

## Global Constraints

- This machine has no bun of its own. `export PATH=/tmp/d2fef-bin:$PATH` first: `bun` there is the meddle binary
  acting as bun 1.4.4. There is no `node`: typecheck with `bun run --bun typecheck` (about 25 s).
- Run only the test files named in a task, never the whole suite (`bun test` alone takes 13 minutes).
- Version control is jj, not git. One revision per task: `jj describe -m "<4 to 7 words>"`, then `jj new`. No
  `Co-Authored-By` or other AI attribution. Never `jj undo`, `jj op restore`, `jj abandon` or `--ignore-immutable`.
- No contract (`src/state/contracts.ts`) or chord link change.
- Add no user-facing text. The section's label stays `▾ Archived` / `▸ Archived` with its count, word for word.
- Work only in this workspace and `/tmp`. Never touch the node on port 7777, nginx, or `meddle update`.
- Values from the spec: ETag is the first 16 hex digits of the SHA-256, quoted; brotli quality 9; gzip level 9;
  `Cache-Control` is `no-cache` or `private, max-age=31536000, immutable`; the socket option is
  `{ compress: "dedicated", decompress: "dedicated" }`.
- Comments follow the files they sit in: a header line saying what the file is, a doc comment on each export saying
  what it does and why, in plain sentences.

## Review Focus

- A client or proxy that does not offer `permessage-deflate` (curl, a proxy that drops the header): the socket opens
  and its frames arrive uncompressed. Task 3, step 1, third test.
- A page from before a restart asks for its old `/main.<hash>.js`: a 404, never the new script under the old name.
  Task 2, step 1, second test.
- `If-None-Match` as a proxy's gzip rewrites it (`W/"…"`) or as a list: still a 304. Task 1, step 1, third test.
- A task restored on one node while its archive stays on another (one id, live and archived): not counted as
  archived, as it is not listed as archived. Task 4, step 1.
- A file compression cannot shrink (the 19-byte page `test/embedded.test.ts` embeds): sent as it is, with no
  `Content-Encoding`. Task 1, step 1, fourth test.

---

### Task 1: Static files with an ETag and encodings

**Files:**
- Create: `src/dashboard/static.ts`
- Test: `test/dashboard-static.test.ts`

**Interfaces:**
- Produces:

```ts
export const REVALIDATE = "no-cache";
export const IMMUTABLE = "private, max-age=31536000, immutable";
/** The encoding to answer an `Accept-Encoding` with: `br` if it takes it, else `gzip`, else null. `q=0` refuses one. */
export function pickEncoding(header: string | null): "br" | "gzip" | null;
/** Whether an `If-None-Match` names `etag`: compared weakly (a `W/` prefix is ignored), in a list, or as `*`. */
export function etagMatches(header: string | null, etag: string): boolean;
/** A file the dashboard serves from memory. */
export class StaticFile {
  constructor(bytes: Uint8Array, type: string);
  /** The first 16 hex digits of the bytes' SHA-256. */
  readonly hash: string;
  /** `hash`, quoted. */
  readonly etag: string;
  /** A 304 when the request's `If-None-Match` names the ETag, else the bytes in the best encoding the request accepts. */
  respond(request: Request, cacheControl: string): Promise<Response>;
}
```

- [ ] **Step 1: Write the failing tests** in `test/dashboard-static.test.ts`, with
  `const text = new TextEncoder().encode("const meddle = 1;\n".repeat(400))` and
  `const get = (headers = {}) => new Request("http://x/", { headers })`:

  1. `"a file answers with its bytes, type, ETag and the cache rule given"`: `new StaticFile(text, "text/javascript; charset=utf-8")`;
     `hash` equals `new Bun.CryptoHasher("sha256").update(text).digest("hex").slice(0, 16)`; `etag` is `` `"${hash}"` ``;
     `respond(get(), REVALIDATE)` is 200 with `content-type` as given, `etag`, `cache-control: no-cache`,
     `vary: accept-encoding`, no `content-encoding`, body equal to `text`; with `IMMUTABLE`, `cache-control` is
     `private, max-age=31536000, immutable`.
  2. `"it is sent as brotli, else gzip, by what the request accepts"`: `accept-encoding: br` gives
     `content-encoding: br`, a body shorter than `text`, and `zlib.brotliDecompressSync(body)` equal to `text`; `gzip`
     likewise with `zlib.gunzipSync`; `gzip, deflate, br, zstd` gives `br`; `br;q=0, gzip` gives `gzip`; `identity`,
     `br;q=0` and no header give none.
  3. `"an unchanged file costs a 304"`: `if-none-match` of the ETag, of `` `W/${etag}` ``, of `` `"other", ${etag}` `` and
     of `*` each give 304 with an empty body and the `etag` and `cache-control` headers; `"other"` gives 200.
  4. `"a PNG is never compressed, nor a file compression does not shrink"`: `new StaticFile(new Uint8Array(4000), "image/png")`
     asked with `accept-encoding: br` has no `content-encoding` and no `vary`;
     `new StaticFile(new TextEncoder().encode("<p>packed page</p>"), "text/html; charset=utf-8")` asked with `br`
     has no `content-encoding` and the body as it is.
  5. `"pickEncoding and etagMatches read their headers"`: `pickEncoding(null)` is null, `pickEncoding("BR")` is `"br"`,
     `pickEncoding("gzip;q=0.5, br;q=0.0")` is `"gzip"`; `etagMatches(null, '"a"')` is false,
     `etagMatches('W/"a"', '"a"')` is true, `etagMatches('"b"', '"a"')` is false.

- [ ] **Step 2: Run them to see them fail**

Run: `bun test test/dashboard-static.test.ts`
Expected: FAIL, `Cannot find module "../src/dashboard/static"`

- [ ] **Step 3: Implement `src/dashboard/static.ts`**

A type is compressible when, before any `;`, it starts with `text/` or is `application/manifest+json` or
`image/svg+xml`; only a compressible file carries `vary`. Each encoding is made once, at its first request, with
`node:zlib`'s asynchronous `brotliCompress` (`BROTLI_PARAM_QUALITY` 9) and `gzip` (level 9), and kept as a promise; an
encoding no smaller than the bytes is not used. A 304 carries `etag`, `cache-control` and `vary`, and no body.

- [ ] **Step 4: Run them to see them pass**

Run: `bun test test/dashboard-static.test.ts`
Expected: PASS, 5 tests

- [ ] **Step 5: Commit**

```bash
jj describe -m "Add static files with ETag, encodings"
jj new
```

### Task 2: The page, its script and its files, cached and compressed

**Files:**
- Modify: `src/dashboard/server.ts` (`startDashboard`'s page, script and `ASSETS` routes; `uiPage`; `uiScript`)
- Modify: `scripts/build.ts:80-86` (the UI's `Bun.build`)
- Modify: `README.md` (the Dashboard section, after the paragraph on installing it as an app)
- Test: `test/dashboard-static.test.ts`; `test/ws-shim.test.ts`, `test/embedded.test.ts` and `test/dashboard-pwa.test.ts` keep passing

**Interfaces:**
- Consumes: `StaticFile`, `REVALIDATE`, `IMMUTABLE` from Task 1.
- Produces: `GET /main.<hash>.js` (the script, `IMMUTABLE`), where `<hash>` is the script file's `hash`; `/`,
  `/index.html`, `/main.js` and every name in `ASSETS` answered by a `StaticFile` with `REVALIDATE`.

- [ ] **Step 1: Write the failing tests**, appended to `test/dashboard-static.test.ts`, on a dashboard started in
  `beforeAll` as `test/dashboard-pwa.test.ts` starts its own (`startDashboard({ port: 0 }, createHost({ name: "node", self: "node" }))`):

  1. `"the page names its script by content, and that script is cached for good"`: the page's text matches
     `/<script type="module" src="(\/main\.[0-9a-f]{16}\.js)"><\/script>/`; a GET of that path is 200,
     `content-type: text/javascript; charset=utf-8`, `cache-control: private, max-age=31536000, immutable`; `/main.js`
     gives the same body with `cache-control: no-cache`.
  2. `"an older page's script is gone"`: `/main.0123456789abcdef.js` and `/main..js` are 404.
  3. `"the page and each file revalidate to a 304"`: for `/`, `/index.html`, `/main.js`, `/manifest.webmanifest`,
     `/favicon.svg` and `/icon-192.png`: the first GET has `cache-control: no-cache` and an `etag`; a second with that
     `etag` as `if-none-match` is 304.
  4. `"the script is minified, and comes compressed"`: `/main.js` fetched with
     `{ headers: { "accept-encoding": "br" }, decompress: false }` has `content-encoding: br` and under 300,000 bytes;
     fetched with `accept-encoding: identity`, under 1,000,000 bytes.

- [ ] **Step 2: Run them to see them fail**

Run: `bun test test/dashboard-static.test.ts`
Expected: the four new tests FAIL (the page still names `/main.js`; no `etag`; no `content-encoding`)

- [ ] **Step 3: Serve them through `StaticFile`** in `startDashboard`

At start: the script's bytes become a `StaticFile` of type `text/javascript; charset=utf-8`; the page's text has its
one `src="/main.js"` replaced by `` src="/main.${script.hash}.js" `` (a page without it, as the embedded test's, is
served as it is) and becomes a `StaticFile` of type `text/html; charset=utf-8`; the manifest (`inlineManifest`) and
each other file of `ASSETS` become one of their type, read once. Routes: `/` and `/index.html` the page, `/main.js`
the script, each with `REVALIDATE`; `/main.<hash>.js` the script with `IMMUTABLE`; an `ASSETS` name its file with
`REVALIDATE`. Everything stays behind `trusted` as now.

- [ ] **Step 4: Minify the bundle** in both builds: add `minify: true` to the `Bun.build` of `uiScript`
  (`src/dashboard/server.ts`) and of `scripts/build.ts`.

- [ ] **Step 5: Run the tests**

Run: `bun test test/dashboard-static.test.ts test/dashboard-pwa.test.ts test/embedded.test.ts test/ws-shim.test.ts test/dashboard-origin.test.ts test/dashboard-blobs.test.ts`
Expected: PASS, none failing

- [ ] **Step 6: Say it in `README.md`**, as one paragraph of the Dashboard section in the README's own voice: the
  page, its script and its files carry an ETag and are sent as brotli or gzip to a browser that accepts it; the
  script is minified and served at an address named after its content (`/main.<hash>.js`), which the browser keeps, so
  a later open fetches a 304 for the page and nothing for the script; a proxy must pass `Accept-Encoding` and
  `If-None-Match` on (nginx does).

- [ ] **Step 7: Typecheck and commit**

Run: `bun run --bun typecheck`
Expected: no output after `$ tsc --noEmit -p .`

```bash
jj describe -m "Minify, compress and cache dashboard files"
jj new
```

### Task 3: Compressed sockets

**Files:**
- Modify: `src/dashboard/server.ts` (`Bun.serve`'s `websocket`)
- Modify: `src/dashboard/ws-shim.ts` (`BunSocketShim.send`)
- Modify: `README.md` (the paragraph Task 2 added)
- Test: `test/ws-shim.test.ts`; `test/tunnel.test.ts` keeps passing

**Interfaces:**
- Produces: `/ws` and `/ws/node/<nodeId>` agree to `permessage-deflate` with no `no_context_takeover`;
  `BunSocketShim.send(data)` calls `socket.send(data, typeof data === "string")`.

- [ ] **Step 1: Write the failing tests** in `test/ws-shim.test.ts`, with a helper that opens a raw `node:net`
  connection to the dashboard's port, writes an upgrade request for `/ws` (`Host: 127.0.0.1:<port>`,
  `Upgrade: websocket`, `Connection: Upgrade`, `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==`,
  `Sec-WebSocket-Version: 13`, plus the extra headers given), collects what arrives for 300 ms, and returns the
  response's head and the bytes after it. The node speaks first: its `hello` frame follows the handshake unasked.

  1. `"a socket agrees to compression with a window kept across messages"`: with
     `Sec-WebSocket-Extensions: permessage-deflate; client_max_window_bits`, the head is a 101 whose
     `Sec-WebSocket-Extensions` line contains `permessage-deflate` and not `no_context_takeover`, and the first frame's
     first byte has `0x40` set (RSV1: compressed).
  2. `"a text message goes out compressed, a binary one as it is"`: a `BunSocketShim` over a fake
     `{ send: (data, compress) => calls.push([data, compress]) }` (cast to `ServerWebSocket<unknown>`): `send("x")`
     records `["x", true]`, `send(new Uint8Array([1]))` records `[<those bytes>, false]`.
  3. `"a client that offers no compression gets plain frames"`: with no extension header, the head is a 101 with no
     `Sec-WebSocket-Extensions` line, the first frame's first byte is `0x81`, and its payload starts `{"t":"hello"`.

- [ ] **Step 2: Run them to see them fail**

Run: `bun test test/ws-shim.test.ts`
Expected: tests 1 and 2 FAIL (no extension in the head; `compress` is `undefined`); test 3 passes already

- [ ] **Step 3: Turn it on**: `perMessageDeflate: { compress: "dedicated", decompress: "dedicated" }` beside
  `closeOnBackpressureLimit`, and the flag in `BunSocketShim.send`, each with a comment saying why (Bun compresses
  only what `send` is told to; a binary message is a frame chord already deflated; every hold repeats its contract,
  which only a kept window saves).

- [ ] **Step 4: Run the tests**

Run: `bun test test/ws-shim.test.ts test/tunnel.test.ts test/dashboard-origin.test.ts`
Expected: PASS. Bun's `WebSocket` client offers the extension by default, so the chord clients in these files now read
their objects over compressed sockets.

- [ ] **Step 5: Say it in `README.md`**: a sentence in Task 2's paragraph: the sockets are compressed too
  (`permessage-deflate`, a window kept per socket) for a browser that offers it, which a proxy must pass on as
  `Sec-WebSocket-Extensions` (nginx does).

- [ ] **Step 6: Typecheck and commit**

Run: `bun run --bun typecheck`
Expected: no output after `$ tsc --noEmit -p .`

```bash
jj describe -m "Compress dashboard sockets with kept window"
jj new
```

### Task 4: Archived tasks on request

**Files:**
- Modify: `src/dashboard/ui/sidebar-model.ts` (new `archivedCount`)
- Modify: `src/dashboard/ui/sources.tsx` (`PoolIndex`, `usePoolIndex`, `NodeSource`, `NodeSourceLoaded`)
- Modify: `src/dashboard/ui/main.tsx` (`Shell`)
- Modify: `src/dashboard/ui/Sidebar.tsx` (`Sidebar`'s props and its Archived section)
- Modify: `README.md` (the sidebar's sentence in the Dashboard section, "then Archived, collapsed, every online node's
  archived tasks"; the pool view's sentence in Archiving a task)
- Test: `test/ui.test.ts`

**Interfaces:**
- Produces:

```ts
// sidebar-model.ts
/** What a node lists: its live tasks' ids and its archived ones'. */
export type NodeTaskIds = { taskIds: readonly string[]; archivedIds: readonly string[] };
/** How many archived tasks the pool lists: each id some node lists as archived, once, unless some node lists it live (as `uniqueTasks` prefers a live entry). */
export function archivedCount(nodes: Iterable<NodeTaskIds>): number;

// sources.tsx
export type PoolIndex = { tasks: ListedTask[]; nodes: ReadonlyMap<string, NodeRef>; removed: ReadonlySet<string>; archivedCount: number };
/** `archived`: whether to hold the nodes' archived tasks too (the sidebar's Archived section is open). */
export function usePoolIndex(hosts: Hosts, pool: PoolRef, archived: boolean): { index: PoolIndex; sources: preact.JSX.Element };

// Sidebar.tsx: two more props
archivedOpen: boolean; onToggleArchived(): void;
```

- [ ] **Step 1: Write the failing test** in `test/ui.test.ts`, `"archived tasks are counted from the nodes' ids, each once, a live one never"`:

```ts
expect(archivedCount([])).toBe(0);
expect(archivedCount([{ taskIds: ["a"], archivedIds: ["b", "c"] }, { taskIds: [], archivedIds: ["c", "d"] }])).toBe(3);
// restored on one node while its archive stays on another
expect(archivedCount([{ taskIds: ["a"], archivedIds: ["b"] }, { taskIds: ["b"], archivedIds: [] }])).toBe(0);
```

- [ ] **Step 2: Run it to see it fail**

Run: `bun test test/ui.test.ts`
Expected: FAIL, `archivedCount` is not exported

- [ ] **Step 3: Implement `archivedCount`** in `sidebar-model.ts`, and run `bun test test/ui.test.ts`: PASS.

- [ ] **Step 4: Hold archived tasks only when asked**, in `sources.tsx`: `NodeSourceLoaded` reports its node's
  `{ taskIds, archivedIds }` up (a third `useReports`, cleared when it unmounts) and renders its archived
  `TaskSource`s only while `archived`; the index's `archivedCount` is `archivedCount` over the reports of the nodes
  that are `live`, as `tasks` and `nodes` are filtered.

- [ ] **Step 5: Move the switch to the shell**: `ARCHIVED_OPEN_KEY` and its `useState(() => stored(...))` leave
  `Sidebar` for `Shell` (`main.tsx`), which calls `usePoolIndex(hosts, pool, open && archivedOpen)` (`open` is whether
  the sidebar is shown, so its state moves above the call) and passes `archivedOpen` and an `onToggleArchived` that
  stores and sets it. In `Sidebar`, the section shows while `index.archivedCount > 0`, its count is
  `index.archivedCount`, and its rows are `groups.archived` while `archivedOpen`: the markup and its text stay as they
  are.

- [ ] **Step 6: Say it in `README.md`**: the sidebar's Archived section shows how many archived tasks the online nodes
  hold, and fetches them while it is open.

- [ ] **Step 7: Typecheck, run the tests and commit**

Run: `bun run --bun typecheck && bun test test/ui.test.ts test/ws-shim.test.ts`
Expected: no type errors; PASS

```bash
jj describe -m "Hold archived tasks while Archived is open"
```
