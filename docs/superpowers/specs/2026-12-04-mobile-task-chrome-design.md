# Leaner task page on a phone

## Intent

On a phone, the task page's header takes three rows (title, then Thread/Changes with view, Retry and Archive, then
Accept on its own) and the bar beneath the composer two (project and context, then node, mode, model). That's about a
quarter of the screen. The user wants it less cluttered. Desktop stays as it is.

## Goals

- Header: two rows at most on a phone.
- Bar: one row on a phone.
- Every action still reachable; nothing changes on a wide screen.

Non-goals: new actions, new wording, changes to the thread or composer.

## Approaches

- **A, picked:** the header keeps its two rows, the rarer actions go into a ⋯ menu, and the bar stays on one row
  (permission mode moves into the model menu; the context meter loses its numbers).
- **B:** the same header, but the bar's pills move into the composer, like New task. It took less room, but the user
  chose A.
- Leave the bar as is and only fix the header. Rejected: the bar wraps to two rows as well.

## Design (≤ 760px, the existing phone breakpoint)

**Header row 1:** ☰ · title · state dot and state text (plus "partly accepted" / "queued" as now) · ⋯.
Rename (✎) and the copy-id icon leave the row.

**Header row 2:** Thread | Changes on the left; the task's main action on the right: Accept ▾, Unqueue, or (archived)
Restore ▾ and Delete. ■ Interrupt stays on this row while a turn runs. The action error shows on this row, as now.

**⋯ menu** (a `Popover` of `MenuItem`s), in this order, each only when it shows today:
Rename · Copy id (its id as meta) · separator · View: Compact / Detailed / Raw (a `menu-seg`, as Effort is; hidden on
Changes, like the view button) · separator · ↻ Retry · ▣ Archive.

**Bar:** one row, no wrap: `◉ meddle ▾` (the collapsed project pill) · `ctx ▬` (meter without its value; the
tooltip still has it) · `⌂ <node> ▾` · `✦ Opus · high ▾`. 5h / 7d stay hidden, as now. The permission mode `select`
leaves the bar.

**Model menu:** gains a third section after Effort, "Permission mode", with the six modes as a two-column `menu-seg`.
Picking one does what the bar's select does now (shown at once, until the session reports it).

Mockups: the Now / A / B sheet and the two menus, posted in the thread on 2026-12-04.

## Left to the builder

- Whether phone vs desktop is CSS (render both, hide one) or a width hook. CSS is preferred where the markup allows it.
- Labels are the existing ones word for word; the only new strings are "Copy id", "View" and "Permission mode" as
  menu headings and items, and the ⋯ button's title "More".
