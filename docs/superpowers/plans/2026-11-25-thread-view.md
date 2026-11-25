# Thread view (Compact, Detailed, Raw) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the thread's Raw toggle with an eye button whose menu picks Compact, Detailed or Raw; add the Compact
view; stop failed rows opening by themselves.

**Architecture:** The fold for Compact is pure and lives in `thread-model.ts` beside `foldSteps`, tested there.
`Task.tsx` keeps the view in state (seeded from localStorage), passes it to `Thread`, which picks the fold, and to
`ThreadView` context, which the row components read in place of `raw`.

**Tech Stack:** Preact + TypeScript, bun test, iconoir SVGs inlined as text.

**Spec:** `docs/superpowers/specs/2026-11-25-thread-view-design.md`

## Global Constraints

- User-facing strings are exactly: menu items `Compact`, `Detailed`, `Raw`; the eye button's `title` `View`; the run
  line `N tools` / `1 tool`. No other new text.
- Compact is the default. The view is per browser: localStorage key `meddle.view`, values `compact` | `detailed` | `raw`;
  anything else (or no storage) reads as `compact`.
- Match the surrounding code: doc comments in the file's voice, no new dependencies.
- Tests: `~/.bun/bin/bun test test/thread-model.test.ts` and `~/.bun/bin/bun run typecheck` only (not the full suite).
- Commit with jj (`jj commit -m "<4-7 words>"`); no AI attribution.

## Review Focus

- Thinking with empty text (the API left it out) and thinking alongside reply text: neither shows a quote in Compact.
- Unknown events never show in Compact or Detailed, only Raw.
- A run still growing in a live turn: its line's count rises and a line you opened stays open (keyed by its first call).
- An agent resumed with several reports shows only its newest; an agent with no report yet shows none.
- A stored view that is garbage, or storage that throws (private window): Compact, no crash.

---

### Task 1: Compact fold and view parsing (`thread-model.ts`)

**Files:**
- Modify: `src/dashboard/ui/thread-model.ts` (beside `foldSteps`, ~434-480; `keyOf` ~533)
- Test: `test/thread-model.test.ts`

**Interfaces:**
- Produces:
  - `export type View = "compact" | "detailed" | "raw";`
  - `export function viewOf(stored: string | null): View` — the value if it is a `View`, else `"compact"`.
  - `export type Run = { kind: "run"; steps: ToolItem[] };`
  - `export type Report = { kind: "report"; toolUseId: string; text: string };`
  - `ShownItem` becomes `ThreadItem | Explored | Run | Report`.
  - `export function compactSteps(items: readonly ThreadItem[]): ShownItem[]`
  - `keyOf` handles `run` (its first step's `toolUseId`) and `report` (`` `${toolUseId}:report` ``, distinct from the
    run's key).

- [ ] **Step 1: Write the failing tests** (reuse the file's `tool(...)` helper and the existing test's `thinking`/`read`
  fixtures style)

```ts
test("compactSteps folds each run of calls into one line, keeps replies and thinking, drops what says nothing", () => {
  const bash = tool("Bash", { command: "ls" });
  const read = tool("Read", { file_path: "a" });
  const edit = tool("Edit", { file_path: "b" }, { text: "no", isError: true });
  const think: ThreadItem = { kind: "assistant", text: "", thinking: "hmm" };
  const blank: ThreadItem = { kind: "assistant", text: "", thinking: "" };
  const reply: ThreadItem = { kind: "assistant", text: "done", thinking: "why" };
  const odd: ThreadItem = { kind: "unknown", type: "x", raw: {} };
  expect(compactSteps([reply, bash, read, think, edit, blank, odd, reply])).toEqual([
    reply, { kind: "run", steps: [bash, read] }, think, { kind: "run", steps: [edit] }, reply,
  ]);
  expect(keyOf(compactSteps([bash, read])[0]!)).toBe(bash.toolUseId);
});

test("compactSteps shows an agent's newest report after its run's line; none while it has not reported", () => {
  const agent = { ...tool("Agent", { description: "look" }), reports: ["first", "second"] };
  const quiet = tool("Agent", { description: "still going" });
  const bash = tool("Bash", { command: "ls" });
  expect(compactSteps([agent, bash, quiet])).toEqual([
    { kind: "run", steps: [agent, bash, quiet] },
    { kind: "report", toolUseId: agent.toolUseId, text: "second" },
  ]);
  expect(keyOf(compactSteps([agent])[1]!)).toBe(`${agent.toolUseId}:report`);
  // Resumed: the newest report follows the run of the SendMessage that resumed it.
  const again = { ...tool("SendMessage", { to: "a" }), resumes: agent.toolUseId };
  const said: ThreadItem = { kind: "assistant", text: "next" };
  expect(compactSteps([agent, said, again])).toEqual([
    { kind: "run", steps: [agent] }, said, { kind: "run", steps: [again] },
    { kind: "report", toolUseId: agent.toolUseId, text: "second" },
  ]);
  expect(compactSteps([{ ...agent, reports: [] }])).toEqual([{ kind: "run", steps: [{ ...agent, reports: [] }] }]);
});

test("viewOf reads a stored view, Compact for anything else", () => {
  expect(viewOf("raw")).toBe("raw");
  expect(viewOf("detailed")).toBe("detailed");
  expect(viewOf(null)).toBe("compact");
  expect(viewOf("Raw")).toBe("compact");
});
```

- [ ] **Step 2: Run them to verify they fail**

Run: `~/.bun/bin/bun test test/thread-model.test.ts`
Expected: FAIL, `compactSteps` / `viewOf` not exported.

- [ ] **Step 3: Implement** `View`, `viewOf`, `Run`, `Report`, `compactSteps`, and the `keyOf` cases.

`compactSteps`: walk the items; skip `unknown` and thinking-only assistant items with empty thinking; a `tool` joins the
open run (opening one if none); any other item closes the open run (push the run, then its queued reports) and is
pushed as it is; close the run at the end too. An agent's report is queued on the run holding the agent's latest call
among the items: its last `SendMessage` that `resumes` it, else its own call (an agent call, `isAgentCall`, whose
`reports.at(-1)` is defined). A background agent's report so shows after its launching run (accepted).

- [ ] **Step 4: Run the tests to verify they pass**

Run: `~/.bun/bin/bun test test/thread-model.test.ts`
Expected: PASS (all, the existing `foldSteps` tests included).

- [ ] **Step 5: Commit** — `jj commit -m "Fold tool runs for compact view"`

### Task 2: The eye button, the view, and Compact's rows

**Files:**
- Modify: `src/dashboard/ui/icons.tsx` (`ICONOIR`: add `eye` from `iconoir/icons/eye.svg`)
- Modify: `src/dashboard/ui/hooks.ts` (beside `stored`/`store`)
- Modify: `src/dashboard/ui/Task.tsx` (`Task` ~121-148, `TaskHead` ~176-240, `Thread` ~350-378, `blocksOf` ~320,
  `Items` comment ~532, `ThreadContext`/`ThreadView` ~577-590, `ShownView` ~600, `CallRow` ~743-755)
- Modify: `src/dashboard/ui/index.html` (styles, near `.thinking-text` ~416)

**Interfaces:**
- Consumes: `View`, `viewOf`, `compactSteps`, `Run`, `Report`, `ShownItem` from Task 1.
- Produces: `storedView(): View` and `storeView(view: View): void` in `hooks.ts`, under key `meddle.view`, each
  wrapped in try/catch like `stored`/`store`.

- [ ] **Step 1: State and header.** In `Task`, replace `raw` with `const [view, setView] = useState(storedView)`; picking
  stores then sets. `TaskHead` takes `view: View; onView(view: View): void` in place of `raw`/`onRaw`. Where the Raw
  button was (still hidden on the Changes tab): a button `title="View"`, `aria-haspopup="menu"`, class `on` while
  `view !== "compact"`, content `<Iconoir name="eye" />`, opening a `Popover` anchored on it. The menu: one
  `button.menu-item` per view (`on` on the current one) holding `<span class="menu-check">` (✓ for the current) and
  `<span class="menu-label">` (`Compact` / `Detailed` / `Raw`), as `ModelPicker` draws its models; picking closes it.

- [ ] **Step 2: Thread.** `Thread` takes `view: View` for `raw` (rename its `view` memo, the context value, to `ctx`); its items are
  `view === "compact" ? compactSteps(items) : foldSteps(items, view === "raw")`. `ThreadContext.raw` becomes
  `view: View` (default `"detailed"`); `CallRow` folds its children with `view === "raw"`. `blocksOf` puts `run` and
  `report` items in Claude's block (they already fall to `"claude"`; check). Update the `Items` comment ("…or the view
  changes").

- [ ] **Step 3: Compact's rows in `ShownView`.**
  - `assistant` with empty text, in Compact: `<div class="thought">{thinking}</div>` instead of `<Thinking>`.
  - `run`: `<RunLine steps={item.steps} />` — a `<details class="run">` whose `<summary>` is `N tools` / `1 tool`,
    and whose body is `<div class="sub"><Items items={foldSteps(steps)} /></div>` inside a `ThreadView.Provider` with the
    same context but `view: "detailed"`, so rows inside (an agent's steps included) draw as Detailed.
  - `report`: `<Markdown text={item.text} />`, like a reply.
  - The run's body always renders (no `open` prop on `RunLine`), so the agent list's focus finds a row inside a closed
    run and opens the run with it (`Thread`'s walk up `details`).

- [ ] **Step 4: Styles** in `index.html`:

```css
  .thought { white-space: pre-wrap; color: var(--muted); margin: 6px 0 10px; padding-left: 12px; border-left: 3px solid var(--line-strong); }
  .run { margin: 6px 0; font-size: 11.5px; color: var(--muted); }
  .run > summary { list-style: none; display: inline-block; cursor: pointer; }
  .run > summary::-webkit-details-marker { display: none; }
  .run > summary:hover { color: var(--fg-soft); }
  .run > .sub { margin-top: 4px; color: var(--fg); }
```

- [ ] **Step 5: Verify** — `~/.bun/bin/bun run typecheck` passes; `~/.bun/bin/bun test test/thread-model.test.ts`
  passes.

- [ ] **Step 6: Commit** — `jj commit -m "Add eye menu and compact view"`

### Task 3: Failed rows stay closed

**Files:**
- Modify: `src/dashboard/ui/Task.tsx` (`ExploredRow` ~640, `TaskMessageRow` ~680, `CallRow` ~820 and their doc comments)

- [ ] **Step 1:** `ExploredRow` and `TaskMessageRow` lose their `open={…}`. `CallRow`'s becomes
  `open={landed && diff.added + diff.removed <= SMALL_DIFF}` (a small landed change still opens; nothing failed does).
  Doc comments that say a failed call / stopped agent opens by itself now say it stays closed, red.

- [ ] **Step 2: Verify** — typecheck passes.

- [ ] **Step 3: Commit** — `jj commit -m "Keep failed thread rows closed"`

### Task 4: See it in a browser

- [ ] **Step 1:** Run a throwaway node on :7790 with a fixture that has tool calls and thinking, per the dev-node recipe
  (`lab/node.sh`, fake Claude replay); open a task headless in dark mode with Playwright.
- [ ] **Step 2:** Check, by screenshot: the eye menu opens with ✓ Compact; Compact shows replies, thinking quotes and
  `N tools` lines; a line opens to Detailed rows; Detailed shows a failed call red and closed; Raw adds `Event` rows; a
  reload keeps the picked view.
- [ ] **Step 3:** Stop the node by pid (check its environ has `MEDDLE_PORT=7790`).
