# Thread Load Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A thread fetches what its view shows (Compact a fifth of today's bytes), fetches a missing call instead of
paging to it, and the other nodes' tasks reach the sidebar about four round trips sooner.

**Architecture:** The session object takes the thread's view as input and shapes its events for it on the node: no
thinking signatures for Detailed, and for Compact the plain tools' input and output cut to 300 characters, each cut
event marked. Two new methods give back cut events whole (when a run is opened) and the events of calls the thread
refers to but does not hold. In the browser, the node ids of the pool are remembered, and their sockets opened when the
page starts rather than once the pool has answered.

**Tech Stack:** Bun 1.4.4, chord 1.4.0 (TypeBox contracts), Preact, `bun:sqlite`, `bun:test`.

**Spec:** `docs/superpowers/specs/2026-12-04-thread-load-design.md`

## Global Constraints

- This machine has no bun of its own. `export PATH=/tmp/d2fef-bin:$PATH` first: `bun` there is the meddle binary
  acting as bun 1.4.4. There is no `node`: typecheck with `bun run --bun typecheck` (about 25 s).
- Run only the test files named in a task, never the whole suite (`bun test` alone takes 13 minutes).
- Version control is jj, not git. One revision per task: `jj describe -m "<the message given>"`, then `jj new`. No
  `Co-Authored-By` or other AI attribution. Never `jj undo`, `jj op restore`, `jj abandon` or `--ignore-immutable`.
- Add no user-facing text, and change none: labels, tooltips and status lines stay word for word.
- `{ taskId }` alone keeps giving events exactly as logged: the CLI (`src/cli.ts`) holds that object and must not change.
- Work only in this workspace and `/tmp`. Never touch the node on port 7777, nginx, `meddle update` or `bun run build`.
- Values from the spec: views `"detailed"` and `"compact"`; 300 characters; `CUT_TOOLS` is `Read`, `NotebookRead`,
  `LS`, `Grep`, `Glob`, `ToolSearch`, `WebFetch`, `WebSearch`, `Edit`, `MultiEdit`, `Write`, `NotebookEdit`, `Bash`,
  `BashOutput`, `Agent`, `Task`; at most 20 ids a `calls`, 400 seqs a `whole`; the storage key `meddle.pool.nodes`.
- Comments follow the files they sit in: a header line saying what the file is, a doc comment on each export saying
  what it does and why, in plain sentences. A comment your change makes untrue is yours to correct.
- The README is the reference: where it describes what you change (the thread's views, a session's window, how the
  dashboard opens), say the new behaviour there in its own voice, briefly, in the task that changes it.

## Review Focus

- A window update brings an event the thread already holds whole: the whole one stays. Task 3, step 1, third test.
- A call nothing in the log holds: asked for once, never again, and no paging starts for it. Task 4, step 1.
- A result whose call the session object never shaped (older than its window): left whole. Task 1, step 1, fourth test.
- Remembered node ids gone stale (another node serves the page, a node offline or removed, storage malformed): no
  socket kept open for nothing, no error. Task 5, step 1.
- A tool Compact shows outside its runs (a question, an agent's hand-back, a message, a skill, a denial) cut by
  mistake: the thread built from cut events equals the one built from whole ones. Task 1, step 1, sixth test.

---

### Task 1: Shaping a session's events for a view

**Files:**
- Create: `src/state/lean.ts`
- Test: `test/lean.test.ts`

**Interfaces:**
- Produces:

```ts
export type SessionViewKind = "detailed" | "compact";
export const CUT_CHARS = 300;
export const CUT_TOOLS: ReadonlySet<string>;
/** An event as a session gives it: `cut` when Compact's shaping changed it. */
export type ShapedEvent = { seq: number; message: unknown; at?: string; cut?: boolean };
/** `event` with no `signature` on its thinking blocks; the same object when it has none. */
export function withoutSignatures<E extends { message: unknown }>(event: E): E;
/**
 * What shapes one session object's events for `view`, fed in seq order: as they are for none, `withoutSignatures` for
 * Detailed, and for Compact also the cutting. It remembers each call's name by id, to cut that call's result.
 */
export function shaper(view: SessionViewKind | undefined): (event: ShapedEvent) => ShapedEvent;
```

- [ ] **Step 1: Write the failing tests** in `test/lean.test.ts`. Build events as `test/thread-model.test.ts` builds
  them (an assistant message's `message.content` blocks, a user message's `tool_result` blocks and `tool_use_result`).

  1. `"a thinking block loses its signature, and nothing else"`: an assistant event with
     `{ type: "thinking", thinking: "t", signature: "s".repeat(500) }` shaped by `shaper("detailed")` has no
     `signature` key and `thinking: "t"`; an event with no thinking block comes back as the same object (`toBe`);
     `shaper(undefined)` gives every event back as the same object.
  2. `"Compact cuts a plain tool's input and output and marks the event"`: a `Read` call with
     `input: { file_path: "/a", note: "x".repeat(1000) }`, then its result with content
     `[{ type: "text", text: "y".repeat(5000) }, { type: "image", source: {} }]` and
     `tool_use_result: { file: { content: "z".repeat(5000) } }`. Shaped by one `shaper("compact")`: the call has
     `cut: true`, `input.file_path` `"/a"`, `input.note` 300 long; the result has `cut: true`, one text block 300 long,
     no image block, no `tool_use_result`. A result whose content is the string `"y".repeat(5000)` is cut to 300. An
     `Agent` call's result with `tool_use_result: { agentId: "a1", content: "c".repeat(900) }` keeps exactly
     `{ agentId: "a1" }`.
  3. `"a tool Compact shows stays whole"`: for `AskUserQuestion`, `SubagentHandback`, `SendMessage`, `Skill` and
     `mcp__x__y`, a call with a 1,000-character input string and its result with a 5,000-character text come back as
     the same objects, without `cut`.
  4. `"a result whose call was never seen stays whole"`: a fresh `shaper("compact")` given only a `Bash` result event
     gives it back as the same object.
  5. `"an event the cutting does not change is not marked"`: a `Bash` call with `input: { command: "ls" }` and a
     result of text `"ok"` without `tool_use_result` both come back without `cut`.
  6. `"Compact's thread is the same from cut events as from whole ones"`: over the SDK messages of every file in
     `test/fixtures/` that holds them, and over a log you write holding a call and its result for every tool in
     `CUT_TOOLS` (inputs and outputs over 300 characters), an `AskUserQuestion`, an `Agent` call with a
     `SubagentHandback` inside it, a `SendMessage`, a `Skill`, a denied call and a background `Bash` with its
     `task_started` and `task_notification`: `strip(compactSteps(buildThread(cutEvents)))` equals
     `strip(compactSteps(buildThread(events)))`, where `strip` replaces every run's `steps` with their `toolUseId`s.

- [ ] **Step 2: Run them to see them fail**

Run: `bun test test/lean.test.ts`
Expected: FAIL, `Cannot find module "../src/state/lean"`

- [ ] **Step 3: Implement `src/state/lean.ts`**

Cutting walks a block's value: a string over `CUT_CHARS` becomes its first `CUT_CHARS` characters, arrays and
objects are walked, everything else is kept. An event is copied only along the path that changes; `cut: true` is set
only when the cut form differs from the whole one. Test 6 decides any doubt about `CUT_TOOLS`: if a listed tool makes
it fail, read what `buildThread` takes from that tool's events, and report it rather than weakening the test.

- [ ] **Step 4: Run them to see them pass**

Run: `bun test test/lean.test.ts test/thread-model.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
jj describe -m "Shape session events for a view"
jj new
```

### Task 2: Sessions by view, with `calls` and `whole`

**Files:**
- Modify: `src/state/contracts.ts` (`EventSchema`, `SessionObject`)
- Modify: `src/state/host.ts` (`host.serve(SessionObject, …)`, `foldSession`'s callers)
- Modify: `src/store/events.ts` (three queries)
- Modify: `README.md` (where it describes a session's window, if it does)
- Test: `test/state.test.ts`, `test/store.test.ts` if it tests `src/store/events.ts` (else beside the session tests)

**Interfaces:**
- Consumes: `shaper`, `withoutSignatures`, `SessionViewKind` from Task 1.
- Produces:

```ts
// contracts.ts
EventSchema = Type.Object({ seq: Type.Number(), message: Type.Unknown(), at: Type.Optional(Type.String()), cut: Type.Optional(Type.Boolean()) })
SessionObject.input = Type.Object({ taskId: Type.String(), view: Type.Optional(Type.Union([Type.Literal("detailed"), Type.Literal("compact")])) })
// two more methods of its default variant
calls: method(Type.Object({ ids: Type.Array(Type.String()) }), Type.Array(EventSchema)),
whole: method(Type.Object({ seqs: Type.Array(Type.Number()) }), Type.Array(EventSchema)),

// store/events.ts
/** The task's events at `seqs`, oldest first; a seq it has no event at gives nothing. */
export function listEventsAt(db: Database, taskId: string, seqs: readonly number[]): EventRecord[];
/** The task's `assistant` event holding the `tool_use` block with this id, or null. */
export function findCall(db: Database, taskId: string, toolUseId: string): EventRecord | null;
/** The task's `user` events after `afterSeq` holding the `tool_result` of any of `toolUseIds`, oldest first. */
export function findResults(db: Database, taskId: string, afterSeq: number, toolUseIds: readonly string[]): EventRecord[];
```

- [ ] **Step 1: Write the failing tests.** Log events straight into the node's database with `appendEvent` (as the
  store's tests do), then hold the session as `test/state.test.ts` does.

  1. `"a session held for Detailed has no thinking signatures; held plain, it has them"`: one assistant event with a
     signed thinking block; `{ taskId }` gives the signature, `{ taskId, view: "detailed" }` none.
  2. `"a session held for Compact cuts a Bash call and marks it, and whole gives it back"`: a `Bash` call and a result
     of 5,000 characters; with `view: "compact"` the window's result event has `cut: true` and 300 characters,
     `loadEarlier({ beforeSeq: <past the end>, limit: 10 })` gives the same cut form, and `whole({ seqs: [<its seq>] })`
     gives all 5,000 without `cut`, and without signatures.
  3. `"calls gives a call as its tool_use blocks alone, with its result"`: an assistant event holding a text block and
     the call `toolu_a`, then the result of `toolu_a`, then 250 more events; `calls({ ids: ["toolu_a"] })` on a session
     whose window no longer holds them gives two events, oldest first, the first's content one `tool_use` block;
     `calls({ ids: ["toolu_none"] })` gives `[]`.
  4. `"a streamed delta leaves the window as it was"`: hold `{ taskId, view: "compact" }` in the node's own host
     (`host.get`), keep `window.value`, append a `stream_event` text delta, wait for `live` to change:
     `window.value` is the same array (`toBe`).
  5. `"calls takes 20 ids and whole 400 seqs"`: 21 ids of 21 logged calls give the events of the first 20; 401 seqs
     give 400 events.
  6. The three queries, each on a small log: `listEventsAt` in seq order skipping a missing seq; `findCall` finding
     the event among others whose text merely mentions the id in a string (it must hold the block); `findResults`
     only after `afterSeq`.

- [ ] **Step 2: Run them to see them fail**

Run: `bun test test/state.test.ts`
Expected: the new tests FAIL (`view` is stripped from the input; `calls` and `whole` are not methods)

- [ ] **Step 3: Implement.** The factory makes one `shaper(view)` for the object and feeds every event through it
  where events enter: the tail read in `init`, the fresh ones in `catchUp` (stream events pass unshaped to
  `foldSession`), and the answers of `loadEarlier` and `calls`. `whole` answers with `withoutSignatures` only.
  `calls` takes the first 20 ids: for each, `findCall`, the event reduced to its `tool_use` blocks, then
  `findResults` for those blocks' ids after it. `findCall` and `findResults` may narrow by `type` and a text search
  of `json`, then check the parsed blocks.

- [ ] **Step 4: Run the tests**

Run: `bun test test/state.test.ts test/lean.test.ts test/archive.test.ts test/cli.test.ts`
Expected: PASS (the CLI's and the archive's sessions hold `{ taskId }` and read what they read before)

- [ ] **Step 5: Typecheck and commit**

Run: `bun run --bun typecheck`
Expected: no output after `$ tsc --noEmit -p .`

```bash
jj describe -m "Serve sessions by view, calls, whole"
jj new
```

### Task 3: The thread holds its view's session, and opens a run whole

**Files:**
- Modify: `src/dashboard/ui/thread-model.ts` (`ToolItem`, `buildThread`, three new exports)
- Modify: `src/dashboard/ui/Task.tsx` (`TaskOnline`, `TaskLoaded`, `Thread`, `ThreadContext`, `RunLine`)
- Modify: `README.md` (where it describes the thread's views)
- Test: `test/thread-model.test.ts`

**Interfaces:**
- Consumes: `SessionObject`'s `view` input, `cut` on events and `whole` from Task 2.
- Produces:

```ts
// thread-model.ts — ToolItem gains
/** The seqs of the events its call and its result came in. */
seqs: number[];
/** The session a thread shown in `view` holds: Compact's own, Detailed's for Detailed and Raw. */
export function sessionView(view: View): "compact" | "detailed";
/** The seqs in `cut` among the events `steps` came from, their children's too, each once, ascending. */
export function cutSeqs(steps: readonly ThreadItem[], cut: ReadonlySet<number>): number[];
/**
 * The thread's events in seq order: `loaded` (the window and its pages), each replaced by its whole form where `whole`
 * has one, and `strays` (calls fetched apart) wherever `loaded` has no event at that seq.
 */
export function threadEvents<E extends { seq: number }>(loaded: Iterable<E>, whole: ReadonlyMap<number, E>, strays: ReadonlyMap<number, E>): E[];

// Task.tsx — ThreadContext gains
/** Asks for the cut events under `steps` whole; nothing to do where none is cut. */
whole(steps: readonly ToolItem[]): void;
```

- [ ] **Step 1: Write the failing tests** in `test/thread-model.test.ts`:

  1. `"a tool item records the events it came from"`: a call at seq 3 and its result at seq 5 give `seqs` `[3, 5]`; a
     call with no result yet, `[3]`.
  2. `"cutSeqs finds the cut events under steps, agents' rows included"`: an `Agent` call (seqs 2 and 9) whose child
     is a `Bash` call (seqs 4 and 5), `cut` `{ 4, 5, 9, 20 }`: `[4, 5, 9]`.
  3. `"threadEvents keeps a whole event over the loaded one, and a stray only where nothing is loaded"`: loaded seqs
     5 (cut) and 6, whole has 5, strays have 2 and 6: seqs `[2, 5, 6]`, 5 the whole object, 6 the loaded one.
  4. `"sessionView"`: `compact` gives `"compact"`; `detailed` and `raw` give `"detailed"`.

- [ ] **Step 2: Run them to see them fail**

Run: `bun test test/thread-model.test.ts`
Expected: FAIL (`cutSeqs`, `threadEvents`, `sessionView` are not exported; `seqs` is undefined)

- [ ] **Step 3: Implement the model**, and run `bun test test/thread-model.test.ts test/lean.test.ts`: PASS.

- [ ] **Step 4: Hold the session by view.** The view's state (`storedView`, `pickView`) moves from `TaskLoaded` up to
  `TaskOnline`, which holds `SessionObject` with `{ taskId, view: sessionView(view) }` and passes both down. `Thread`
  is keyed by `sessionView(view)`, so its own state starts over with the other object. While the other session
  loads, the task's head and composer stay as they are; only the thread waits.

- [ ] **Step 5: Open a run whole.** `Thread` keeps the whole events it fetched in a map by seq and builds its events
  with `threadEvents`. Its context's `whole(steps)` takes `cutSeqs(steps, <the seqs of its events with cut>)`, less
  those already asked for, and calls `session.whole` with 400 at a time, merging what comes back; a failure shows
  where a failed "Load earlier" shows. `RunLine` calls it when its `details` toggles open (the `toggle` event, so a
  pick that opens it by script fetches too). Nothing about how a run or its rows look changes.

- [ ] **Step 6: Typecheck, run the tests and commit**

Run: `bun run --bun typecheck && bun test test/thread-model.test.ts test/ui.test.ts`
Expected: no type errors; PASS

```bash
jj describe -m "Hold thread by view; open runs whole"
jj new
```

### Task 4: A missing call is fetched, not paged to

**Files:**
- Modify: `src/dashboard/ui/thread-model.ts` (one export)
- Modify: `src/dashboard/ui/Task.tsx` (`Thread`'s load loop)
- Test: `test/thread-model.test.ts`

**Interfaces:**
- Consumes: `calls` from Task 2; `threadEvents` from Task 3 (its `strays`).
- Produces:

```ts
/** The calls to ask the session for: those `events` refer to and none holds (`missingCalls`), less the ones `asked` already. */
export function callsToAsk(events: ReadonlyArray<{ message: unknown }>, asked: ReadonlySet<string>): string[];
```

- [ ] **Step 1: Write the failing test**, `"a missing call is asked for once"`: events whose one message has
  `parent_tool_use_id: "toolu_a"` and no event holding `toolu_a`: `callsToAsk(events, new Set())` is `["toolu_a"]`,
  `callsToAsk(events, new Set(["toolu_a"]))` is `[]`, and with the call's event among them, `[]`.

- [ ] **Step 2: Run it to see it fail**

Run: `bun test test/thread-model.test.ts`
Expected: FAIL, `callsToAsk` is not exported

- [ ] **Step 3: Implement it, and use it.** In `Thread`: whenever `callsToAsk(events, asked)` is not empty, add those
  ids to `asked` and call `session.calls({ ids })`, keeping what comes back as strays for `threadEvents` (so a call's
  own references are asked for at the next pass, and an id that gives nothing ends there). The load loop no longer
  pages back for a missing call: it pages for "Load earlier" and for a pick, as now. `oldest`, which "Load earlier"
  continues from, is the oldest of the window and its pages, never a stray's.

- [ ] **Step 4: Typecheck, run the tests and commit**

Run: `bun run --bun typecheck && bun test test/thread-model.test.ts`
Expected: no type errors; PASS

```bash
jj describe -m "Fetch a thread's missing calls directly"
jj new
```

### Task 5: The other nodes' sockets, opened when the page starts

**Files:**
- Modify: `src/dashboard/ui/hooks.ts` (`Hosts`, two exports)
- Modify: `src/dashboard/ui/main.tsx` (the page's start, `Shell`)
- Modify: `README.md` (the Dashboard section's paragraph on how it loads)
- Test: `test/hosts.test.ts`

**Interfaces:**
- Produces:

```ts
// hooks.ts
export const NODES_KEY = "meddle.pool.nodes";
/** This node's id and the other online members', as the shell last stored them. */
export type RememberedNodes = { self: string; others: string[] };
/** What a stored value remembers; null for none, or for anything that is not it (ids are 64 hex digits). */
export function rememberedNodes(stored: string | null): RememberedNodes | null;
// Hosts gains
/** Closes every host it opened; `for` then opens none. */
close(): void;
```

- [ ] **Step 1: Write the failing tests** in `test/hosts.test.ts`, with the fake deps its tests use:

  1. `"rememberedNodes reads what the shell stored, and nothing else"`: a stored `{ self, others }` of 64-hex ids comes
     back; `null`, `""`, `"{"`, `"[]"`, a `self` that is not 64 hex digits and an `others` holding a number give `null`.
  2. `"closed, Hosts closes what it opened and opens no more"`: after `for(a)` and `for(b)`, `close()` closes both
     hosts once, and `for(a)` gives `undefined` without connecting.

- [ ] **Step 2: Run them to see them fail**

Run: `bun test test/hosts.test.ts`
Expected: FAIL (`rememberedNodes` is not exported; `close` is not a function)

- [ ] **Step 3: Implement both, then use them in `main.tsx`.** At the page's start, when `rememberedNodes` reads
  something: make `new Hosts(self, host)`, and for each of `others` take `for(id)` and hold its `NodeObject`. In
  `Shell`, use those `Hosts` when the pool's own id is the remembered `self`; otherwise `close()` them and make new
  ones as now. Release the early holds in an effect once the shell has rendered its sources. Store
  `{ self, others }` (the other members that are online, as `usePoolIndex` filters them) under `NODES_KEY` whenever
  either changes. A page with nothing remembered starts exactly as it does now.

- [ ] **Step 4: Typecheck, run the tests and commit**

Run: `bun run --bun typecheck && bun test test/hosts.test.ts test/upstream.test.ts test/ui.test.ts`
Expected: no type errors; PASS

```bash
jj describe -m "Open other nodes' sockets at start"
```
