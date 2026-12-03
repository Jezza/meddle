# A dashboard that opens with little to send

## Intent

Opening the dashboard on a phone abroad took about 30 seconds and failed once. One open of this pool's dashboard,
measured at the node on 2026-12-03 (136 tasks, 120 of them archived, four nodes):

| | Sent | Why |
|---|---|---|
| Script | 1.46 MB down | Not minified, not compressed, no cache headers: fetched whole at every open |
| Page | 60 KB down | No validator, fetched whole at every open (nginx gzips it; it gzips nothing else) |
| Sockets, up | 1.45 MB | 143 holds, each carrying its contract (8–10 KB); 120 are archived tasks |
| Sockets, down | 0.68 MB | 3,120 frames, one per state member of every held object |

The sidebar holds every archived task of every node to draw a section that is collapsed. Upload from a roaming phone
is the slow direction, and the holds are all upload.

## Goals

- A first open sends about 0.25 MB instead of 3.6 MB; a later one about 50 KB.
- Nothing to set up: the node does it, behind any proxy and on localhost alike.

Non-goals: fewer round trips (about ten in sequence before the sidebar is full: next, if it still drags), a service
worker, a task summary in place of one hold per task, a login that lasts (the proxy's), an Android app.

Anti-goals: a browser kept on an old script after the node's build changed; a contract or link protocol change, which
would stop nodes of the old build and the new from showing each other's tasks during a rollout.

## Constraints

- Behind nginx as `meddle.ichor.io` runs it (confirmed 2026-12-03): HTTP/2 to the browser, HTTP/1.1 to the node, Basic
  auth, `gzip on` with the default types (HTML only). It passes `Accept-Encoding`, `If-None-Match` and
  `Sec-WebSocket-Extensions` on and their answers back, and leaves a response that already has a `Content-Encoding`
  alone. No change to its configuration is needed.
- Bun 1.4.4 compresses a frame it sends only when `send` is passed `true`, and keeps a window across messages only
  with a `dedicated` compressor: `perMessageDeflate: true` alone negotiates `no_context_takeover` both ways, where
  every hold is compressed on its own and its repeated contract saves nothing (1.45 MB to 220 KB, against 30 KB with a
  window).
- A dashboard's tests start many dashboards: nothing costly at start.

## Approaches

For the holds:

- **Picked: hold archived tasks while the Archived section is open, and compress the sockets.** No contract changes.
  Measured on the capture: 143 holds become 23, and what is left compresses to 14 KB up and 30 KB down.
- A list of task summaries on `NodeObject` in place of one hold per task: one snapshot a node, but a new state member,
  the rows' actions (accept, move, archive) reached some other way, and, after the picked changes, about 10 KB saved.
- A shorter hold in chord: its frame is the library's.

For the script:

- **Picked: the node minifies it, serves it compressed, and gives it an address named after its content, cached for
  good.** Works on localhost, through `ssh -L` and behind any proxy.
- `gzip_types` in nginx: one line, but only this proxy, no brotli, and still fetched at every open.
- A service worker: also caches the page, but a second cache to keep in step with the node's build, and the page
  revalidates in one round trip without it.

## Design

**Archived on request.** `usePoolIndex` takes whether archived tasks are wanted and holds a node's archived tasks only
then. `PoolIndex` gains `archivedCount`: the ids every reachable node lists as archived, each once, less those some
node lists live (as `uniqueTasks` prefers a live entry). The switch (`meddle.sidebar.archived`) moves from `Sidebar`
up to the shell, which wants archived tasks while the sidebar is shown and the section open, and on a project's page,
whose memory names the task behind each change, archived or not (found in review: the first draft held that no other
view read them). The section's head shows whenever `archivedCount > 0`, with that count; its rows are the archived
tasks held so far. A task's own view holds its task itself.

**Compressed sockets.** `Bun.serve`'s `websocket` gets `perMessageDeflate: { compress: "dedicated", decompress:
"dedicated" }`. `BunSocketShim.send` passes `true` for text. A binary message is a frame chord already deflated
(`Packed`), and is sent as it is. A tunnelled socket's frames go out through the same shim. About 300 KB of memory a
socket, a handful of sockets a browser.

**The page, its script and its files.** A static file is its bytes, its type and an ETag (the first 16 hex digits of
its SHA-256, quoted). It answers `If-None-Match` with 304, and is sent as brotli (quality 9: 189 KB in 0.1 s; 11 saves
13 KB for 1.3 s), else gzip, else as it is, by `Accept-Encoding`, with `Vary: Accept-Encoding`. Each encoding is made
at its first request, off the event loop, and kept. PNGs are not compressed.

- The script is bundled with `minify: true`, by `scripts/build.ts` and by a checkout's serve alike (1.50 MB to 0.70 MB).
- It is served at `/main.<etag hex>.js` with `Cache-Control: private, max-age=31536000, immutable`, and still at
  `/main.js` with `no-cache`. Another `/main.<x>.js` is a 404.
- The page's `<script type="module" src="/main.js">` is rewritten at start to the named address. The page, the
  manifest and the icons are served `no-cache` with their ETag, so an unchanged one costs a 304.
- A build change reloads the page (`useBuildReload`), which revalidates it and so finds the new script.

**Documentation.** README's Dashboard section says what is compressed and cached and that Archived loads when opened;
its Archiving section's sentence on the pool view follows.

## Left to the builder

- How `Accept-Encoding` is read (`q=0` refuses an encoding).
- Where the index's archived count is computed and how nodes report their ids to it.
- Tests: the static file (ETag, 304, encodings, the named script, 404), the handshake's extension header and that a
  chord client still reads an object over a compressed socket, the shim's flag for text and binary, the archived count.

## My calls

- Fully minified, no source map: a stack trace in a browser's console loses its names.
- Brotli quality 9, made at first request rather than at start or at build.
- Archived tasks are not held while the sidebar itself is hidden.
