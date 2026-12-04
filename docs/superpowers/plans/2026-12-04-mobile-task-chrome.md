# Leaner Phone Task Page Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** On a phone (≤ 760px), the task page's header takes two rows and the bar beneath the composer one row.

**Architecture:** A `useNarrow()` hook (lifted from `main.tsx`) tells `TaskHead`, `BottomBar` and `Settings` they are
on a phone. They then render the phone layout: rarer header actions in a ⋯ `Popover`, and the permission mode as a
section of `ModelPicker`'s menu. Which header actions show is one pure function, so the desktop buttons and the ⋯ menu
can't drift apart.

**Tech Stack:** Preact + TSX, bun test, the dashboard's own CSS in `src/dashboard/ui/index.html`.

**Spec:** `docs/superpowers/specs/2026-12-04-mobile-task-chrome-design.md`

## Global Constraints

- Phone means `(max-width: 760px)`, the existing `NARROW` query. Wide screens render exactly as today.
- Existing labels stay word for word (`↻ Retry`, `▣ Archive`, `Accept`, `Restore ▾`, `Delete`, `■ Interrupt`,
  `Compact` / `Detailed` / `Raw`). The only new strings: the ⋯ button's title `More`, the menu items `Rename` and
  `Copy id`, and the menu headings `View` and `Permission mode`.
- Run only affected tests: `~/.bun/bin/bun test test/ui.test.ts` and `~/.bun/bin/bun run typecheck`, never the full suite.
- Commit with jj (`jj describe` / `jj new`), 4–7 word descriptions, no AI attribution.

## Review Focus

1. A running task: ■ Interrupt stays on row 2 beside Accept, and Retry shows in ⋯ only when it shows today (live with nothing pending).
2. An archived task: no ⋯ items for Rename, Retry or Archive; Restore ▾ and Delete stay on row 2. Copy id stays in ⋯.
3. A moving task: Rename, Retry and Archive are hidden, as today.
4. The Changes tab: the View section leaves ⋯, as the eye button hides today.
5. Rotating the phone or resizing past 760px swaps layouts live (the hook listens to `change`).

---

### Task 1: Which header actions show, as one function

**Files:**
- Modify: `src/dashboard/ui/train-model.ts` (next to `trainOffer`, the header's other offer function)
- Test: `test/ui.test.ts`

**Interfaces:**
- Produces: `headActions(t: { state: string; pendingCount: number; moving: boolean; changesOn: boolean }): { rename: boolean; view: boolean; retry: boolean; archive: boolean }`

These are the conditions `TaskHead` inlines today (`src/dashboard/ui/Task.tsx` ~lines 236–280):
rename = `!archived && !moving && state !== "moved"`; view = `!changesOn`;
retry = `(live ? pendingCount === 0 : state === "idle") && !moving` with `live = state is running|waiting`;
archive = `state === "idle" && !moving`.

- [ ] **Step 1: Write the failing test** `"headActions: rename, view, retry and archive show as the header showed them"`, asserting:
  - idle, nothing pending, not moving, thread → all four true
  - running, pendingCount 0 → retry true, archive false; running, pendingCount 1 → retry false
  - waiting, pendingCount 1 → retry false
  - archived → rename false, retry false, archive false, view true
  - idle and moving → rename, retry, archive all false
  - changesOn → view false
- [ ] **Step 2:** `~/.bun/bin/bun test test/ui.test.ts -t headActions` fails (not exported).
- [ ] **Step 3:** Implement `headActions` in `train-model.ts`, and make `TaskHead`'s desktop buttons use it instead of their inline conditions.
- [ ] **Step 4:** The test passes, and typecheck is clean.
- [ ] **Step 5:** Commit: "Factor header action visibility".

### Task 2: `useNarrow()` and the phone header

**Files:**
- Modify: `src/dashboard/ui/hooks.ts` (add `useNarrow`), `src/dashboard/ui/main.tsx` (use it; drop its local `NARROW` state)
- Modify: `src/dashboard/ui/Task.tsx` (`TaskHead`), `src/dashboard/ui/index.html` (the `@media (max-width: 760px)` block)

**Interfaces:**
- Produces: `export const NARROW = "(max-width: 760px)"` and `export function useNarrow(): boolean` in `hooks.ts`

Phone header, when `useNarrow()` is true:
- **Row 1** (`.task-title`): ☰, title, `StateDot`, state text, "partly accepted" / "queued" as now. No ✎ and no `CopyId`. Then a
  `<button class="icon more" title="More" aria-haspopup="menu">` with three dots (iconoir has `more-horiz`; use the
  `Iconoir` component if the icon set includes it, otherwise add it the way the other icons are added).
- **Row 2** (`.head-actions`, full width, no wrap): the tabs at the left; then, pushed right, the action error,
  ■ Interrupt, Accept ▾ / Unqueue / Restore ▾ + Delete exactly as today.
- **⋯ Popover**, items in this order and each gated by `headActions`: `MenuItem` "Rename" (opens the existing
  `RenameInput`); `MenuItem` "Copy id" with `meta` = the id, copying it the way `CopyId` does; `menu-sep`;
  `menu-head` "View" plus a `menu-seg` of `VIEWS` (`.on` for the current one); `menu-sep`; "↻ Retry"; "▣ Archive".
  No separator at the start, the end, or doubled when a section is empty. Picking an item closes the menu.
- CSS: on a phone `.task > .pane-head` becomes two rows. Row 1 is title + ⋯; `.head-actions` takes `flex: 1 1 100%`,
  `flex-wrap: nowrap`, with the tabs at the left and the actions at the right. Replace the current rule that wraps
  and right-aligns `.head-actions`.

- [ ] **Step 1:** Add `NARROW`/`useNarrow` to `hooks.ts`, switch `main.tsx` over, and check that typecheck and `test/ui.test.ts` (the bundle test) pass.
- [ ] **Step 2:** Build the phone header and the ⋯ menu in `TaskHead`, and the CSS.
- [ ] **Step 3:** Typecheck and `test/ui.test.ts` pass.
- [ ] **Step 4:** Commit: "Two-row task header on phones".

### Task 3: One-row bar, permission mode in the model menu

**Files:**
- Modify: `src/dashboard/ui/common.tsx` (`ModelPicker`), `src/dashboard/ui/Task.tsx` (`BottomBar`, `Settings`), `src/dashboard/ui/index.html`

**Interfaces:**
- Consumes: `useNarrow()` from Task 2
- Produces: `ModelPicker` gains an optional prop `mode?: { value: PermissionMode | null; modes: readonly PermissionMode[]; onMode(m: PermissionMode): void }`.
  When given, its menu ends with `menu-sep`, `menu-head` "Permission mode", and a `menu-seg` laid out as a
  two-column grid (`.menu-seg.grid`), with `.on` on `value`. `NewTask.tsx` doesn't pass it.

On a phone:
- `Settings` drops the mode `<select>` and passes `mode` to `ModelPicker`, wired to the same `pickedMode` /
  `setPermissionMode` logic the select uses.
- `BottomBar`: one row, no wrap: the collapsed project pill (`.bar-collapsed`, already what a phone shows), the
  context `UsageMeter` without its `.usage-v` (CSS: `.bar .usage-v { display: none }`; the tooltip keeps the numbers),
  then the node pill and the model pill at the right. Pills `white-space: nowrap`. Drop
  `.bar { flex-wrap: wrap }` and the other wrap rules from the phone block. At 412px wide,
  `◉ meddle ▾  ctx ▬  ⌂ peeriot-00X ▾  ✦ Opus · high ▾` must fit with nothing cut. Shrink the gaps and the meter
  width (24px) on a phone to fit.

- [ ] **Step 1:** Add the `mode` prop to `ModelPicker`, and the `.menu-seg.grid` CSS.
- [ ] **Step 2:** Make `Settings` and `BottomBar` use the phone layout.
- [ ] **Step 3:** Typecheck and `test/ui.test.ts` pass.
- [ ] **Step 4:** Commit: "One-row task bar on phones".

### Task 4: See it in a browser

- [ ] **Step 1:** Start a throwaway node on :7790 with a task, following the memory `dev-node-ui-check`
  (`/opt/meddle/tasks/53bd4a33a6c4/.meddle/claude/projects/ffc17aa0e7ff/memory/dev-node-ui-check.md`). Never touch the
  real node on :7777.
- [ ] **Step 2:** With Playwright from the bun cache, dark color scheme, screenshot the task page at 412×892
  (deviceScaleFactor 2.625, isMobile) and at 1280×800. Also screenshot the ⋯ menu open and the model menu open at
  412. Check:
  - phone: header two rows, bar one row, no truncated pill
  - desktop: identical to before (compare against a screenshot taken before the change, or the code on `main`)
- [ ] **Step 3:** Stop the throwaway node by pid (check `/proc/<pid>/environ` has `MEDDLE_PORT=7790`). Leave the
  screenshots in `/tmp/mobile-chrome-shots/`.
