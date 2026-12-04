# Continue Prompt Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A task accepted to continue can carry a prompt, which meddle sends it once its work has landed.

**Architecture:** The prompt (`then`) is kept on the task's own line row beside `queuedAt` and `continues`: written
where the queue entry is written, cleared with it, replicated and moved with it. The task's holder sends it right
after `#continueOnBranch` records `landed`. It is given at accept (the CLI's `--then`, the dashboard's composer) or
left by the task's agent through `ready`, which is kept only when the accept gave none.

**Tech Stack:** Bun 1.4.4, `bun:sqlite`, chord 1.4.0 (TypeBox contracts), the Agent SDK's in-process MCP tools (zod), Preact, `bun:test`.

**Spec:** `docs/superpowers/specs/2026-12-04-continue-prompt-design.md`

## Global Constraints

- This machine has no bun of its own. `export PATH=/tmp/d2fef-bin:$PATH` first: `bun` there is the meddle binary
  acting as bun 1.4.4. There is no `node`: typecheck with `bun run --bun typecheck` (about 25 s).
- Run only the test files named in a task, never the whole suite (`bun test` alone takes 13 minutes). Three tests fail
  on this machine on unchanged `main` and are not yours: in `test/cli.test.ts`, "task new: --rev and --edit…" and
  "project status prints each branch…"; in `test/state.test.ts`, "a new task's first prompt is sent with only
  attachments…".
- Version control is jj, not git. One revision per task: `jj describe -m "<the message given>"`, then `jj new`. No
  `Co-Authored-By` or other AI attribution. Never `jj undo`, `jj op restore`, `jj abandon` or `--ignore-immutable`.
- User-facing text: exactly the strings in the spec's table, word for word, and no other. The dashboard gains none:
  the kept prompt shows with the `queued` tag and, when it is the agent's, the `meddle` mark, both as they exist.
- `then` never exists without `continue`, never outlives the queue entry, and yours (given at accept) stands over the
  agent's (left through `ready`).
- Work only in this workspace and `/tmp`. Never touch the node on port 7777, nginx, `meddle update` or `bun run build`.
  Do not create a `dist/` directory.
- Comments follow the files they sit in (a header line, a doc comment on each export, plain sentences, 120 columns); a
  comment your change makes untrue is yours to correct. The README and `docs/user-guide.md` likewise, where they
  describe accepting a task.

## Review Focus

- The task leaves the train without landing (Unqueue, a prompt of yours, a decline, the train giving up, an archive):
  the prompt is gone with the queue entry and is never sent. Task 2, step 1, second test.
- The task moves to another node while queued: the prompt goes with it and is sent there. Task 1, step 1, third
  test; Task 2, step 1, fifth test.
- A pool update holds work when the task's work lands: nothing is sent until the task continues, and then once.
  Task 2, step 1, fourth test.
- The agent leaves a note where you already gave a prompt, or on a task that does not continue: not kept, and told so.
  Task 3, step 1.
- A row from a node of a meddle before this (no `then`): read as none, and never taken over one that has it by that
  alone. Task 1, step 1, second test.

---

### Task 1: A line row keeps the prompt with its queue entry

**Files:**
- Modify: `src/pool/rows.ts` (`LineRow`, `LineRowIn`, the record, `writeLineRow`, `setQueued`, the wire checks)
- Modify: `src/store/db.ts` (the migrations list: a `line_rows` column, as `continues` was added)
- Test: `test/rows.test.ts`

**Interfaces:**
- Produces:

```ts
/** What a task accepted to continue is sent once its work has landed, and whose words they are. */
export type Then = { text: string; attachments: Attachment[]; by: "user" | "agent" };
// LineRow gains
then: Then | null;   // never with `continues` false
/** `then`: what the task is sent once its work lands; kept only with `continues`. */
export function setQueued(db: Database, project: string, task: string, name: string, queuedAt: string | null, continues?: boolean, then?: Then | null): LineRow;
/** Sets what a task queued to continue is sent once it lands (null for nothing); throws for a row not queued to continue. */
export function setThen(db: Database, project: string, task: string, name: string, then: Then | null): LineRow;
```

- [ ] **Step 1: Write the failing tests** in `test/rows.test.ts`, beside those of `continues`:

  1. `"a queued row keeps what its task is sent once it lands, and loses it with the queue"`: `setQueued(…, at, true,
     then)` reads back with `then`; `setQueued(…, at, false, then)` and `setQueued(…, null)` read back with `then`
     null; `setThen` on a row queued to continue replaces it, and throws on one not queued or not continuing.
  2. `"a peer's row without then reads as none, and does not unseat one with it"`: a `LineRowIn` with no `then`
     merges as `then: null`; merged over a stored row of the same key, epoch and seq that has one, the stored row
     stays (as the header says of `queuedAt`).
  3. `"a holder's later write keeps then"`: after `setQueued` with `then`, `writeLineRow` of the same line without
     `queuedAt` (a new commit, or a new holder and epoch as a move writes it) reads back with the same `then`.
  4. `"a row with then round-trips the wire"`: what `rowsOf` gives for the project is accepted by the merge on a
     second database, and reads back equal there.

- [ ] **Step 2: Run them to see them fail**

Run: `bun test test/rows.test.ts`
Expected: FAIL (`setQueued` takes no `then`; `setThen` is not exported)

- [ ] **Step 3: Implement.** One nullable text column holding the JSON of `then`; every place `continues` is read,
  kept, compared or sent does the same for `then`, with the same rule (nothing without `continues`).

- [ ] **Step 4: Run the tests, typecheck and commit**

Run: `bun test test/rows.test.ts test/queue.test.ts && bun run --bun typecheck`
Expected: PASS; no type errors

```bash
jj describe -m "Keep a landing prompt on line rows"
jj new
```

### Task 2: Accept takes the prompt, and the holder sends it once the work lands

**Files:**
- Modify: `src/tasks/durable.ts` (`accept`, `#accept`, `TaskQueue`, `queue`, `#continueOnBranch`, a new `leaveThen`)
- Modify: `src/engine/session.ts` (`MeddleEvent`, `RunTurnArgs`, how a turn's prompt is logged)
- Modify: `src/state/contracts.ts` (`TaskObject`'s `accept` and `queue`; the node summary's schemas)
- Modify: `src/state/host.ts` (what serves them), `src/pool/store.ts`, `src/pool/object.ts`, `src/pool/runtime.ts` (`acceptThen`, beside `acceptContinue`)
- Test: `test/accept.test.ts`, `test/queue.test.ts`

**Interfaces:**
- Consumes: `Then`, `setQueued`, `setThen` from Task 1.
- Produces:

```ts
// durable.ts
export type TaskQueue = { queuedAt: string; project: string; then: Then | null };
accept(taskId: string, options?: { continue?: boolean; then?: { text: string; attachments?: Attachment[] } }): Promise<void>;
/**
 * The agent's note for after landing (`ready`'s `then`): kept, as the agent's, when the task is queued to continue
 * and its accept gave no prompt. Says which: `"kept"`, `"yours"` (the accept gave one) or `"none"` (it does not continue).
 */
leaveThen(taskId: string, text: string): "kept" | "yours" | "none";

// session.ts — a prompt meddle sends for the agent, logged as meddle's
| { type: "meddle"; subtype: "then"; text: string }

// contracts.ts
accept: method(Type.Object({ continue: Type.Optional(Type.Boolean()), then: Type.Optional(Type.Object({ text: Type.String(), attachments: Type.Array(AttachmentSchema) })) })),
queue: Nullable(Type.Object({ queuedAt: Type.String(), project: Type.String(), then: Type.Optional(Nullable(Type.Object({ text: Type.String(), attachments: Type.Array(AttachmentSchema), by: Type.Union([Type.Literal("user"), Type.Literal("agent")]) }))) })),
// the node summary gains `acceptThen`, exactly as it carries `acceptContinue`
```

- [ ] **Step 1: Write the failing tests**, as `test/accept.test.ts` already drives a task to land and continue:

  1. `"accepted to continue with a prompt, the task is sent it once its work has landed"`: accept with
     `{ continue: true, then: { text: "next" } }`; the queue says `then` with `by: "user"`; nothing is sent while it
     is queued; once the work lands the log holds `landed` and then a user prompt `next`, a turn runs, and what Claude
     Code was sent starts with `Your work landed on <branch> at <the commit's first 12 characters>; your workspace
     is a new change on it.` followed by a blank line and `next`.
  2. `"a task that leaves the train without landing is never sent it"`: for each of `unqueue`, a prompt of yours, a
     `train_decline`, and an archive: the queue (if any) says no `then`, and after its work is pushed to the branch
     by hand nothing is sent.
  3. `"then needs continue"`: `accept(id, { then: { text: "x" } })` rejects with `then needs continue`; an empty or
     blank `text` with no attachments is no prompt.
  4. `"while a pool update holds work nothing is sent; once it lets go, once"`: with work held as the test file holds
     it for a continue, the landed task is sent nothing; released, it continues and is sent the prompt, and a second
     check sends nothing more.
  5. `"a task moved while queued is sent it by its new holder"`: with the two-node helper the file (or
     `test/queue.test.ts`) uses for a moved queue entry.
  6. `"leaveThen keeps the agent's note only without yours, and only on a task that continues"`: `"kept"` and the
     queue's `then` has `by: "agent"`; `"yours"` after an accept with a prompt, which stays; `"none"` for a plain
     accept and for a task not queued. Sent after landing, it is logged as `{ type: "meddle", subtype: "then", text }`
     and no user prompt.

- [ ] **Step 2: Run them to see them fail**

Run: `bun test test/accept.test.ts test/queue.test.ts`
Expected: the new tests FAIL (`accept` ignores `then`; `leaveThen` is not a function)

- [ ] **Step 3: Implement.** `#accept` writes `then` with the queue entry (`by: "user"`). `#continueOnBranch`, once
  it has recorded `landed` and written the lines, sends the row's `then` as the task's next prompt from inside the
  prompt chain it already holds: logged as written (`promptEvent`) when yours, as the `then` event when the agent's,
  and in both cases Claude Code is sent the sentence of test 1 before it (`RunTurnArgs.content`). It reads `then`
  before the queue entry is cleared. That turn is not input of yours (`#inputRuns` is not called for it). The
  contract's `accept` passes `then` on; `queue` serves it; a node says `acceptThen: true` in its summary.

- [ ] **Step 4: Run the tests, typecheck and commit**

Run: `bun test test/accept.test.ts test/queue.test.ts test/rows.test.ts test/state.test.ts && bun run --bun typecheck`
Expected: PASS but for the one named in Global Constraints; no type errors

```bash
jj describe -m "Send a kept prompt once work lands"
jj new
```

### Task 3: The agent leaves the prompt through `ready`

**Files:**
- Modify: `src/train/tools.ts` (`ready`, `trainToolList`, `trainTools`), and where the runner makes a train turn's tools
- Modify: `src/train/prompts.ts` (`preparePrompt`), `src/train/round.ts` (its callers)
- Test: `test/train-turn.test.ts`, and where `preparePrompt` is tested

**Interfaces:**
- Consumes: `leaveThen` from Task 2; `continues` and `then` of a task's line row from Task 1.
- Produces:

```ts
// tools.ts: a third argument, and `ready`'s second field
export function trainToolList(kind: TrainTurnKind, record: (e: MeddleEvent) => void, leaveThen?: (text: string) => "kept" | "yours" | "none"): SdkMcpToolDefinition<any>[];
then: z.string().min(1).optional().describe("What to do once your work has landed, if anything is left: you are sent this then. Only for a task that continues after landing.")

// prompts.ts: preparePrompt's first argument gains
/** Set for a task that continues after landing: what it will be sent then, null for nothing yet. */
after?: { then: string | null };
```

- [ ] **Step 1: Write the failing tests**:

  1. `ready` with `then`, on a tool list given a `leaveThen` answering each of the three: the answer's text is
     `Ready. You will be sent that once your work has landed. End your turn.` for `"kept"`,
     `Ready. Your note was not kept: a prompt was already given for after landing. End your turn.` for `"yours"`,
     `Ready. Your note was not kept: your task does not continue after landing. End your turn.` for `"none"`; without
     `then`, `Ready. End your turn.` as now and `leaveThen` is not called. The `train_ready` event is recorded each time.
  2. `preparePrompt` with `after: { then: null }` ends with
     ` Your task continues after its work lands. Pass then to ready with what to do next, if anything is left.`;
     with `after: { then: "deploy" }`, with ` Once your work lands you will be sent: deploy`; without `after`, as now.
  3. In `test/train-turn.test.ts`: a prepare turn of a task accepted to continue whose agent calls `ready` with
     `then` leaves the queue saying it, `by: "agent"`.

- [ ] **Step 2: Run them to see them fail**

Run: `bun test test/train-turn.test.ts test/train-round.test.ts test/train.test.ts`
Expected: the new tests FAIL

- [ ] **Step 3: Implement.** The runner gives a task's train turn `leaveThen` bound to that task; the conductor
  passes `after` from the task's line row.

- [ ] **Step 4: Run the tests, typecheck and commit**

Run: `bun test test/train-turn.test.ts test/train-round.test.ts test/train.test.ts test/train-merge.test.ts && bun run --bun typecheck`
Expected: PASS; no type errors

```bash
jj describe -m "Let ready leave a landing prompt"
jj new
```

### Task 4: `--then` on the CLI

**Files:**
- Modify: `src/cli.ts` (`taskAccept`, the command's parsing, the usage text at its head), `src/help.ts` (`task accept`)
- Modify: `README.md`, `docs/user-guide.md` (where they show `task accept`)
- Test: `test/train-cli.test.ts`

**Interfaces:**
- Consumes: `TaskObject.accept`'s `then` and the nodes' `acceptThen` from Task 2.
- Produces: `task accept [--continue [--then <prompt>]] <task-id>...`

- [ ] **Step 1: Write the failing tests**: `task accept --continue --then "next" <id>` prints `queued <id> on
  <project>'s train` and the task's queue says `then` `next`; `task accept --then "next" <id>` exits 2 printing
  `--then needs --continue`; `--then` with no prompt after it is a usage error as any malformed command is; against
  a holder whose summary lacks `acceptThen`, the refusal `<host> runs an older meddle` that `--continue` gives.

- [ ] **Step 2: Run them to see them fail**

Run: `bun test test/train-cli.test.ts`
Expected: the new tests FAIL (the command is not recognised)

- [ ] **Step 3: Implement**, with the usage line of the spec's table in `src/help.ts` and at the head of
  `src/cli.ts`, and its help sentence added to the command's details: `With --then, each task is sent that prompt
  once its work has landed.` The README and the guide show the flag where they show `--continue`.

- [ ] **Step 4: Run the tests, typecheck and commit**

Run: `bun test test/train-cli.test.ts test/help.test.ts && bun run --bun typecheck`
Expected: PASS; no type errors

```bash
jj describe -m "Add --then to task accept"
jj new
```

### Task 5: The dashboard: the composer's prompt goes with Accept & continue

**Files:**
- Modify: `src/dashboard/ui/thread-model.ts` (`buildThread`: the `then` event)
- Modify: `src/dashboard/ui/Task.tsx` (`TaskLoaded`, `TaskHead`, the thread's `after`)
- Modify: `README.md` (the Dashboard section, where it describes Accept & continue)
- Test: `test/thread-model.test.ts`

**Interfaces:**
- Consumes: `queue.then`, `accept`'s `then` and `acceptThen` from Task 2; the `then` event.
- Produces: no new text; a user item `by: "meddle"` for a `then` event.

- [ ] **Step 1: Write the failing test** in `test/thread-model.test.ts`, `"a prompt meddle sends for the agent after
  landing shows as meddle's"`: `{ type: "meddle", subtype: "then", text: "next" }` builds
  `{ kind: "user", text: "next", attachments: [], by: "meddle" }`, as a `train_turn` does.

- [ ] **Step 2: Run it to see it fail**

Run: `bun test test/thread-model.test.ts`
Expected: FAIL (the event builds an unknown item, or nothing)

- [ ] **Step 3: Implement the model, then the view.**
  - While the task is queued with a `then`, it shows after the thread's items where queued prompts show, in the same
    card: yours as a queued prompt of yours (`msg you queued`, the `queued` tag), the agent's with the `meddle` mark
    above it as a train's prompt has. No button on it.
  - Accept & continue in the task's head: when the composer holds something it could send now, that goes as `then`
    and the composer is emptied once the accept is taken; while it holds something it could not send (a file still
    uploading, or refused), the item is greyed out as Send is; with an empty composer, and for a holder without
    `acceptThen`, it accepts as now and leaves the composer alone. The sidebar's item stays as it is.
  - Unqueue in the task's head, of a task whose `then` is yours: once it is unqueued, the prompt's text and files
    are back in the composer (after any text already there, as a failed prompt's Edit puts it back).

- [ ] **Step 4: Run the tests, typecheck and commit**

Run: `bun run --bun typecheck && bun test test/thread-model.test.ts test/ui.test.ts`
Expected: no type errors; PASS

```bash
jj describe -m "Take the composer's prompt at Accept & continue"
```
