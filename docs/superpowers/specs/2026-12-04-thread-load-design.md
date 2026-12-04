# A thread that loads what its view shows, and a sidebar that fills sooner

## Intent

With the dashboard's open down to about 45 KB ([2026-12-03-dashboard-load-design.md](2026-12-03-dashboard-load-design.md)),
opening a task's thread is the heavy part on a slow link, and the sidebar still fills in after thirteen round trips.
Measured on 2026-12-04 at the node, on one long thread (846 events) and the pool's four nodes:

| What | Now | Why |
|---|---|---|
| The thread's events, as they travel | 1.31 MB | Thinking signatures (never shown, and they do not compress) are 0.52 MB; the input and output of tool calls most of the rest |
| Same, without signatures | 0.79 MB | |
| Same, with tool input and output cut to 300 characters | 0.26 MB | What Compact, the default view, shows before a run of calls is opened |
| A thread whose events refer to a call older than its window | up to 0.7 MB more | The view pages back 200 events at a time until it has the call |
| Sidebar complete, over a 300 ms round trip | 4.0 s | The other nodes' sockets are asked for only once the pool has answered |

## Goals

- Compact fetches a fifth of what a thread fetches now; Detailed and Raw about three fifths.
- A thread missing a call fetches that call, not the pages between.
- The other nodes' tasks show about 1.3 s sooner at 300 ms a round trip.

Non-goals: a smaller first window; harder compression of chord's packed frames; the page shown from the browser's
cache while it revalidates (below); a login that lasts.

Anti-goals: Compact showing anything other than it shows now; a row opened in a run showing cut text for good; the
CLI's `task watch --json` changing what it prints.

## Constraints

- No new user-facing text.
- A session object's window is one state member for all who hold that object: what a view gets has to be part of the
  object's address (its input), not of a call.
- A contract change stops a dashboard of the new build from binding the session of a node on the old one. Nodes swap
  together in a rollout, and the page reloads when the build changes, so this is as any contract change so far.
- The thread is built from raw events by `buildThread` in the browser. The node cuts events, it does not build threads.

## Approaches

For what a view fetches:

- **Picked: the session object takes the view as input, and shapes its events for it.** `{ taskId }` stays as it is
  (events as logged); `view: "detailed"` leaves out thinking signatures; `view: "compact"` also cuts the input and
  output of the plain, heavy tools, marks each event it cut, and a new method gives events back whole when a run is
  opened. One mechanism for the window, its updates and earlier pages.
- A second state member beside `window`: a hold implies every state member, so both would travel.
- Signatures out for everyone and nothing more: no design, but 0.79 MB where Compact needs 0.26 MB.
- The node builds the thread's items and sends those: the thread's model would live on both sides of the link.

For a missing call: **picked, a method that returns the calls asked for with their results**; the alternative, widening
the window to hold every call its events refer to, breaks what `fromSeq` and "Load earlier" mean by the window's start.

For the sidebar: **picked, remember the pool's node ids in the browser and open their sockets when the page starts.**
Dropped after a closer look: showing the page from cache while it revalidates (`stale-while-revalidate`). A browser
that has forgotten the proxy's login gets its prompt from the page's own request; a page shown from cache makes none,
and its sockets would then fail with nothing asking for the login. It cannot be tried from here (no browser, no way
through the proxy), so it waits.

## Design

### The session object

`SessionObject`'s input becomes `{ taskId, view?: "detailed" | "compact" }`, and `EventSchema` gains
`cut?: boolean`.

- No `view`: events as logged. The CLI holds this one.
- `detailed`: each thinking block without its `signature`.
- `compact`: as `detailed`, and for a call to one of `CUT_TOOLS`, in the call's `tool_use` block and in its
  `tool_result` block, every string longer than 300 characters is cut to its first 300; an image block of the result
  is left out; and the result message's `tool_use_result` is reduced to its `agentId` (dropped when it has none). An
  event changed by this carries `cut: true`.
- `CUT_TOOLS`: `Read`, `NotebookRead`, `LS`, `Grep`, `Glob`, `ToolSearch`, `WebFetch`, `WebSearch`, `Edit`,
  `MultiEdit`, `Write`, `NotebookEdit`, `Bash`, `BashOutput`, `Agent`, `Task`. Any other tool's events stay whole:
  questions, hand-backs (an agent's reports), messages and skills are what Compact shows, and a tool the list does
  not know costs bytes, never a wrong thread.
- Two input fields of a cut call stay whole, as Compact reads them outside its runs (found building it: the test that
  compares both threads failed without them): any call's `description` (an agent's status line and the line under a
  running turn say it) and a `Bash` call's `command` (a background command's notice is matched against it). Measured
  on real logs, the commands cost about 5% of what Compact fetches.
- A result is cut by its call's name, which the object learns from the calls it has shaped; a result whose call it
  never saw stays whole.
- Events are shaped once, as they enter the object's view cell and in each method's answer: a streamed delta, which
  changes only `live`, leaves `window` the value it was.

Methods, beside `loadEarlier` (which answers in the object's view):

- `calls({ ids })`: for each tool call id (at most 20), the event that holds it, reduced to its `tool_use` blocks, and
  the events holding those blocks' results; oldest first, each once, as `detailed` gives them, never cut (a fetched
  call stands apart from the window, where no opened run would ask for it whole). An id no event holds gives nothing.
- `whole({ seqs })`: those events (at most 400) as `detailed` gives them, never cut.

### The thread

- The task view holds the session with `view: "compact"` while the thread shows Compact, else `view: "detailed"`. The
  view's state moves up to where the session is held. Changing it holds the other object and starts the thread's own
  state (earlier pages, whole events) over.
- A tool item records the seqs of the events it came from (`seqs`). Opening a run in Compact (its `details` toggling
  open, by a click or by a pick's arrival) asks for the cut events under its steps, their agents' rows included, with
  `whole`, 400 at a time. Whole events override the window's and the pages' by seq for as long as the thread is
  mounted, so a window update does not cut them again. The run opens at once, from what is there.
- While its events refer to a call none of them holds (`missingCalls`), the thread asks `calls` for those ids instead
  of paging back. What comes back is kept apart from the window and its pages, so "Load earlier" still continues from
  the oldest contiguous event. An id asked for once is not asked for again.
- A pick still pages back to its agent's start, and "Load earlier" still loads a page, as now.

### The other nodes' sockets

- The shell stores `{ self, others }` (this node's id and the ids of the other online members) in localStorage under
  `meddle.pool.nodes` whenever they change.
- When the page starts and that is stored, it makes the `Hosts` then, opens each other node's socket and holds its
  `NodeObject`, so that by the time the pool answers, the nodes have too. The shell uses those `Hosts` when the pool's
  own id is the stored one, and closes them otherwise. The early holds are released once the shell's sources hold the
  nodes.
- A remembered node that is offline or gone answers 503 or 404; its host backs off as any dropped one does, and
  nothing asks for it again unless the pool lists it online.

## Left to the builder

- How the node finds the event holding a call (`json` text search within the task's `assistant` events is enough).
- Where the whole events and the fetched calls live in the thread's state, and how a failed fetch shows (as a failed
  "Load earlier" does).
- Tests: the shaping, pure; that Compact's thread is the same built from cut events as from whole ones, a run's steps
  aside, over the fixtures and every tool in `CUT_TOOLS`; the session object by view, `calls`, `whole`; `cutSeqs`;
  `Hosts` adopted or closed.

## My calls

- 300 characters: rows in an opened run show 120 of a call's input, so their lines are right before the whole events
  land.
- Results of `Agent` calls are cut: Compact's report comes from the agent's hand-backs, not from the call's result.
- The untouched form stays the default, so nothing that holds a session today changes.
