# Resume and Lean Events Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A page that comes back shows every node's tasks at once, and a thread opens and comes back with about a fifth
of the bytes.

**Architecture:** Three independent changes. The browser wakes the other nodes' hosts as it wakes its own socket, and
treats a close that arrives just after a wake as part of it. The session's shaping for a view also leaves out the
fields no view reads, and a session held with a view keeps 50 events rather than 200. The dashboard's sockets compress
each message on its own with Bun's good compressor, and its chord links stop packing, so that a big payload is one
well-compressed text frame; a frame packed by another node for its hop is inflated where it is relayed.

**Tech Stack:** Bun 1.4.4 (`Bun.serve` WebSockets, `permessage-deflate`), chord 1.4.0 (`webSocketLink`, `inflateMessage`), Preact, `bun:test`.

**Spec:** `docs/superpowers/specs/2026-12-04-resume-and-lean-events-design.md`

## Global Constraints

- This machine has no bun of its own. `export PATH=/tmp/d2fef-bin:$PATH` first: `bun` there is the meddle binary
  acting as bun 1.4.4. There is no `node`: typecheck with `bun run --bun typecheck` (about 25 s).
- Run only the test files named in a task, never the whole suite (`bun test` alone takes 13 minutes). Two tests fail
  on this machine on unchanged `main` and are not yours: in `test/cli.test.ts`, "task new: --rev and --edit…" and
  "project status prints each branch…"; in `test/state.test.ts`, "a new task's first prompt is sent with only
  attachments…" (when run alone, and sometimes in the file).
- Version control is jj, not git. One revision per task: `jj describe -m "<the message given>"`, then `jj new`. No
  `Co-Authored-By` or other AI attribution. Never `jj undo`, `jj op restore`, `jj abandon` or `--ignore-immutable`.
- Add no user-facing text, and change none.
- A session held with `{ taskId }` alone keeps giving its 200 newest events exactly as logged: the CLI holds that one.
- No change to chord or to `node_modules`.
- Work only in this workspace and `/tmp`. Never touch the node on port 7777, nginx, `meddle update` or `bun run build`.
- Values from the spec: 5,000 ms for a close after a wake; 50 events for a session held with a view; the fields left
  out, by kind of message, exactly as the spec lists them; `{ compress: "shared", decompress: "dedicated" }`;
  `webSocketLink(socket, { compress: false, acceptPacked: false })`.
- Comments follow the files they sit in (a header line, a doc comment on each export, plain sentences, 120 columns);
  a comment your change makes untrue is yours to correct. The README likewise, where it describes what you change.

## Review Focus

- A dropped socket's close is delivered after the page is shown: the socket (or node) is asked for again at once all
  the same, and a second close right after backs off. Task 1, step 1.
- A message of a kind the thread does not know: every field stays, as Raw shows it whole. Task 2, step 1, second test.
- The CLI's session: 200 events, every field. Task 2, step 1, fourth test.
- A client that offers no `permessage-deflate`: it still gets every frame, plain. Task 3, step 1, third test.

---

### Task 1: Every node's socket wakes when the page comes back

**Files:**
- Modify: `src/dashboard/ui/hooks.ts` (`Upstream`, `Hosts`)
- Modify: `src/dashboard/ui/main.tsx` (the page's `visibilitychange` and `online` listeners)
- Test: `test/upstream.test.ts`, `test/hosts.test.ts`

**Interfaces:**
- Produces:

```ts
/** A close this long after a wake is part of it: the phone's page hears of its dead sockets once it is shown. */
export const WAKE_GRACE_MS = 5000;
// Hosts gains
/** Every node waiting out a backoff may be asked for again at once (the page shown again, the network back). */
wake(): void;
```

- [ ] **Step 1: Write the failing tests**, with the fake `now` and `schedule` the two files already use:

  1. `test/upstream.test.ts`, `"a close just after a wake reconnects at once, once"`: a socket open 20 s; `wake()`;
     1 s later it closes: `connect` has been called again without any scheduled wait run. That socket closes 1 s
     later: nothing connects until the scheduled backoff runs.
  2. `test/upstream.test.ts`, `"a close long after a wake backs off as before"`: `wake()`, then a close 6 s later:
     nothing connects until the scheduled backoff runs.
  3. `test/hosts.test.ts`, `"wake lets a node in backoff be asked for again at once"`: `for(a)`, its socket closes,
     `status(a)` is `"backoff"`; `wake()`: `status(a)` is `"idle"`, a listener of `onChange` heard `a`, and `for(a)`
     connects.
  4. `test/hosts.test.ts`, `"a close just after a wake leaves the node to be asked for at once, once"`: `for(a)` open
     20 s; `wake()`; 1 s later it closes: `status(a)` is `"idle"`. Asked for again and closed 1 s later:
     `"backoff"`.

- [ ] **Step 2: Run them to see them fail**

Run: `bun test test/upstream.test.ts test/hosts.test.ts`
Expected: the four new tests FAIL (`Hosts` has no `wake`; a close after a wake waits out its backoff)

- [ ] **Step 3: Implement.** Each class remembers when it was last woken, and uses that once: the first close within
  `WAKE_GRACE_MS` of it reconnects (`Upstream`) or goes straight to `idle` (`Hosts`) and clears it. `Hosts.wake()`
  also turns every `backoff` entry to `idle`, keeping its failure count, and notifies. In `main.tsx`, the listeners
  that wake the upstream wake the hosts in use too (the shell's, which may be the early ones).

- [ ] **Step 4: Run the tests, typecheck and commit**

Run: `bun test test/upstream.test.ts test/hosts.test.ts test/ui.test.ts && bun run --bun typecheck`
Expected: PASS; no type errors

```bash
jj describe -m "Wake other nodes' sockets on return"
jj new
```

### Task 2: Events without the fields no view reads, and a window of 50

**Files:**
- Modify: `src/state/lean.ts`
- Modify: `src/state/host.ts` (`host.serve(SessionObject, …)`, `foldSession`, `WINDOW_SIZE`)
- Modify: `src/state/contracts.ts` (the doc comments of `SessionObject`, its `window`, `whole` and `calls`)
- Modify: `README.md` (where it says what a thread loads first, if it does)
- Test: `test/lean.test.ts`, `test/state.test.ts`

**Interfaces:**
- Produces:

```ts
// lean.ts
/** The fields no thread view reads, left out of an event shaped for a view, by kind of message. */
export const UNREAD: { readonly assistant: readonly string[]; readonly user: readonly string[]; readonly result: readonly string[]; readonly init: readonly string[]; readonly assistantMessage: readonly string[] };
/**
 * `event` as Detailed gets it: no thinking signatures (`withoutSignatures`) and none of `UNREAD`'s fields. The same
 * object when it has none of them; a message of any other kind is never touched.
 */
export function detailed<E extends { message: unknown }>(event: E): E;
// shaper("detailed") is `detailed`; shaper("compact") applies it before the cutting.

// host.ts
const WINDOW_SIZE = 200;      // a session held without a view (the CLI's)
const VIEW_WINDOW_SIZE = 50;  // a session held for a thread's view
```

- [ ] **Step 1: Write the failing tests**:

  1. `test/lean.test.ts`, `"an event for a view has none of the fields no view reads"`: an assistant message with
     `session_id`, `request_id`, `timestamp`, `wire_tool_inputs`, `uuid`, `parent_tool_use_id` and
     `message.usage`: `detailed` leaves `uuid`, `parent_tool_use_id`, `type` and `message.content`, and none of the
     others; a `result` loses `session_id`, `modelUsage`, `usage`, `model_usage_since_last_result`, `subagent_stats`
     and keeps the rest; a `system` `init` loses `session_id`, `slash_commands`, `skills`, `plugins`, `capabilities`,
     `tools`, `agents`, `memory_paths`, `terminal_slash_commands`, `mcp_servers` and keeps `cwd` and `model`; an
     event with none of them comes back as the same object.
  2. `test/lean.test.ts`, `"a message of another kind is given whole"`: `{ type: "system", subtype: "status",
     session_id: "s" }`, `{ type: "rate_limit_event", session_id: "s" }` and `{ type: "novel", session_id: "s",
     usage: {} }` come back as the same objects from `detailed` and from `shaper("compact")`.
  3. `test/lean.test.ts`: widen the existing guard, `"Compact's thread is the same from cut events as from whole
     ones"`, into one per view over the same logs, whose messages now carry every field of `UNREAD` (and an event of
     a kind the thread does not know): Compact as now; Detailed, `foldSteps(buildThread(shaped))` equal to
     `foldSteps(buildThread(events))` with `shaper("detailed")`; Raw, the same with `foldSteps(…, true)`.
  4. `test/state.test.ts`, `"a session held with a view keeps its newest 50 events; held plain, 200, with every
     field"`: 260 assistant events logged with `session_id` and `message.usage`: `{ taskId, view: "detailed" }` and
     `{ taskId, view: "compact" }` have a `window` of 50 without those fields; `{ taskId }` one of 200 with them.
  5. `test/state.test.ts`, `"whole and calls leave the unread fields out"`: their answers hold no `session_id`.

- [ ] **Step 2: Run them to see them fail**

Run: `bun test test/lean.test.ts test/state.test.ts`
Expected: the new tests FAIL (`detailed` is not exported; the fields are there; the window is 200)

- [ ] **Step 3: Implement.** `UNREAD` holds the spec's lists. If a guard of step 1's third test fails for a field,
  that view reads it: take it off the list, say why beside it, and report it. `whole` and `calls` answer through
  `detailed`. `foldSession` takes the window's size, which the factory picks by whether its input has a `view`.

- [ ] **Step 4: Run the tests, typecheck and commit**

Run: `bun test test/lean.test.ts test/state.test.ts test/thread-model.test.ts test/archive.test.ts && bun run --bun typecheck`
Expected: PASS but for the one named in Global Constraints; no type errors

```bash
jj describe -m "Leave unread fields out; window of 50"
jj new
```

### Task 3: Sockets that compress each message well

**Files:**
- Modify: `src/dashboard/server.ts` (`perMessageDeflate`; how a browser's socket becomes a chord link)
- Modify: `src/dashboard/tunnel.ts` (`bridgeSocket`)
- Modify: `src/dashboard/ws-shim.ts` (`ShimServer`, if nothing uses it any more; `BunSocketShim.send`'s comment)
- Modify: `README.md` (the Dashboard section's sentence on the sockets' compression)
- Test: `test/ws-shim.test.ts`, `test/tunnel.test.ts`

**Interfaces:**
- Produces: `/ws` and `/ws/node/<nodeId>` answer the upgrade with `permessage-deflate; server_no_context_takeover`;
  every frame a browser gets from either is a text frame.

- [ ] **Step 1: Write the failing tests**:

  1. `test/ws-shim.test.ts`: change `"a socket agrees to compression with a window kept across messages"` into
     `"a socket agrees to compression: each message on its own from the node, a window kept from the browser"`: the
     extensions line contains `permessage-deflate` and `server_no_context_takeover`, and not
     `client_no_context_takeover`; the first frame still has `0x40` set.
  2. `test/ws-shim.test.ts`, `"a payload over chord's packing threshold reaches the browser as text"`: on a node from
     `startPoolNode()`, log one assistant event whose text is 100,000 characters into a task, then hold
     `SessionObject` with `{ taskId }` over a `WebSocket` to the dashboard's `/ws`, listening to the socket's own
     `message` events: every `data` is a string, and the reference's `window` holds the 100,000 characters.
  3. `test/ws-shim.test.ts`: `"a client that offers no compression gets plain frames"` stays as it is, and passes.
  4. `test/tunnel.test.ts`, `"a frame the other node packed reaches the browser as text"`: the same hold as test 2,
     of a task on the second node, over the first node's `/ws/node/<second node's id>`: every `data` is a string,
     and the window holds the text.

- [ ] **Step 2: Run them to see them fail**

Run: `bun test test/ws-shim.test.ts test/tunnel.test.ts`
Expected: tests 1, 2 and 4 FAIL (no `server_no_context_takeover`; a binary message arrives)

- [ ] **Step 3: Implement.** In `server.ts`: the option; and in place of `acceptWebSockets`, each opened socket
  that is not tunnelled is accepted with `host.accept(webSocketLink(shim, { compress: false, acceptPacked: false }),
  { principal: PRINCIPAL, kind: "client" })`, as `acceptDashboardStreams` accepts a stream (the request was already
  checked by `trusted` before its upgrade; keep that the only way in). In `bridgeSocket`: a binary frame from the
  peer is sent to the browser as `inflateMessage(data)`; one that cannot be inflated ends the tunnel as a read error
  does. Say in each place why: Bun's `dedicated` compressor is weak on ordinary JSON, its `shared` one good, and chord
  packs at its fastest level; the browser's own compressor keeps its window, which is what makes the contracts it
  repeats small.

- [ ] **Step 4: Run the tests, typecheck and commit**

Run: `bun test test/ws-shim.test.ts test/tunnel.test.ts test/dashboard-origin.test.ts test/dashboard-blobs.test.ts test/dashboard-static.test.ts && bun run --bun typecheck`
Expected: PASS; no type errors

```bash
jj describe -m "Compress sockets per message, frames unpacked"
```
