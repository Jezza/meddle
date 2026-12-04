# Coming back to the page, and less in every event

## Intent

After [2026-12-04-thread-load-design.md](2026-12-04-thread-load-design.md), what a phone still pays for most often is
coming back to the page: its sockets drop while it is in the background, and each return is a full open again.
Measured on 2026-12-04 at the node, on this pool, replaying real frames through Bun's socket server:

| What | Now | Why |
|---|---|---|
| A return: every hold and its state, and the open thread's window | about 130 KB down | Nothing is kept across a socket |
| The other nodes' tasks after a return | at least 1 s later than this node's | Their sockets wait out a backoff; only this node's is woken |
| A Compact thread's window (200 events) | 52 KB packed | 37% of it is fields no view reads: ids, token usage, a second copy of tool inputs, the lists of a session's start |
| The same window, 50 events, those fields left out | 12 KB packed | |
| The dashboard's open, down | 76 KB, not the 31 KB computed before | Bun's `dedicated` compressor is weak on ordinary JSON: 216 KB of thread JSON becomes 145 KB, where its `shared` one makes 38 KB |
| A thread's window as chord packs it | 56 KB (deflate level 1, fixed in chord) | Sent as text through a `shared` compressor: 38 KB |

## Goals

- A return shows the other nodes' tasks as soon as this node's.
- A thread opens, and comes back, with about a fifth of the bytes: no unread fields, 50 events, compressed properly.
- Nothing a view shows changes, except that a thread starts with its newest 50 events.

Non-goals: a summary of a node's tasks in place of one hold per task (the next thing: an open's 68 KB is 517 small
frames, which no socket setting compresses well); noticing a socket that died without closing sooner than chord's 45 s;
the page from cache; the login.

Anti-goals: the CLI's session (`{ taskId }`) changing in any way; Raw showing an event it does not know with fields
missing.

## Constraints

- No new user-facing text. No change to chord: its packing level is not an option, but a link's packing is.
- Bun compresses a sent frame only when told to; with `shared` each message is compressed on its own (no window),
  with `dedicated` a window is kept but the compressor is weak. The browser's own compressor, for what it sends, keeps
  a window and is a good one: `decompress` stays `dedicated`.

## Approaches

For compression: **picked, `compress: "shared"` and browser links that do not pack**, so that a big payload is one
text frame the socket compresses well; a frame another node packed for its hop over iroh is inflated where it is
relayed to the browser. Dropped: patching chord's level in `node_modules` (a patch to carry at every upgrade, for the
same bytes); keeping `dedicated` (measured: worse on every phase but repeated contracts, which travel the other way).

For unread fields: **picked, a list of fields left out per kind of message**, in the shaping the session already does
for `detailed` and `compact`, guarded by the same test that guards the cutting (each view's thread is the same from
shaped events as from logged ones). Dropped: a list of fields kept (a field a later view reads would be missing
silently).

For the window: **picked, 50 events for a session held with a view, 200 as now for one held without** (the CLI prints
a task's last turn from it).

## Design

**Returning.** `Hosts` gains `wake()`, called where `Upstream.wake()` is (the page shown again, the network back):
every node waiting out a backoff may be asked for again at once. Because a dropped socket's close may be delivered
after the page is shown, a close within 5 s after a wake counts as part of it: `Upstream` reconnects and `Hosts` lets
the node be asked for again, at once, the first time. A second close in that window backs off as now.

**Unread fields.** `shaper("detailed")` and `shaper("compact")` leave out, where present:

- of an `assistant` or `user` message: `session_id`, `request_id`, `timestamp`, `wire_tool_inputs`, `tool_result_meta`;
  and of an assistant's `message`: `usage`;
- of a `result`: `session_id`, `modelUsage`, `usage`, `model_usage_since_last_result`, `subagent_stats`;
- of a `system` message with subtype `init`: `session_id`, `slash_commands`, `skills`, `plugins`, `capabilities`,
  `tools`, `agents`, `memory_paths`, `terminal_slash_commands`, `mcp_servers`.

Any other message is given whole. `whole` and `calls` leave the same fields out (they answer as `detailed` does). An
event is marked `cut` only by Compact's cutting, as now. If the guard shows a view reading one of these, that field
stays and the list says why.

**The window.** A session held with a view keeps its newest 50 events; one held without, 200. "Load earlier" pages
stay 200.

**Compression.** The dashboard's `Bun.serve` takes `perMessageDeflate: { compress: "shared", decompress: "dedicated" }`.
Its own links are made with `webSocketLink(socket, { compress: false, acceptPacked: false })` and accepted as clients
with the same principal check as now, in place of `acceptWebSockets` (which always packs). `bridgeSocket` inflates a
packed frame from the other node (`inflateMessage`) and sends its text. The other node still packs for its hop.

## Left to the builder

- How `Hosts.wake()` reaches the shell's hosts (the listeners are the page's; the hosts are the shell's or the early
  ones).
- Tests: the wake and its window for both classes, with their fake clocks; the fields left out, and each view's
  thread unchanged over the fixtures (Compact, Detailed and Raw); the two window sizes; that a payload over chord's
  packing threshold reaches a browser as a compressed text frame, on `/ws` and through a tunnel.

## My calls

- 5 s for a late close: long enough for a resumed page to hear of its dead sockets, short enough that a real drop
  right after still backs off.
- `uuid` and `parent_tool_use_id` stay: the first is small and may yet be useful to tell events apart; the second
  nests an agent's messages.
