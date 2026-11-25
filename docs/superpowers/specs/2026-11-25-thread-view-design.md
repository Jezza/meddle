# A thread's view: Compact, Detailed, Raw

## Why

A task's thread shows every tool call as a row, so reading what the agent said and thought means scrolling past
commands you rarely care about. The Raw toggle is the only choice there is. And a failed call opens by itself, though
the agent brings a failure up when it matters.

## What changes

**The eye button** (`Task.tsx`'s `TaskHead`) takes the Raw button's place: iconoir's `eye`, opening a `Popover` menu
of three views, the current one checked (`menu-item on` + `menu-check` ✓, as the model picker draws it). It is hidden
on the Changes tab, as Raw is. While the view is not the default, the button shows `on` (bordered), so a thread left
on Raw says so.

- **Compact** (the default):
  - Replies show as today.
  - Thinking shows inline as its whole text, as a quote: grey text, indented, a bar on the left (the markdown
    blockquote's look, in `--muted`).
  - Each run of tool calls between them (any calls: looks, edits, Bash, agents, messages) folds into one small muted
    line, "N tools" ("1 tool"), the size and colour of the turn-end line, without icon or chevron. Clicking it opens
    the run's rows as Detailed draws them.
  - A failed call adds nothing to the line.
  - An agent's call counts in its run, but its newest report shows like a reply, after the line.
  - Questions, denials, status lines and turn ends show as today.
- **Detailed**: today's thread, but a failed call, a stopped or failed agent, and an unsent message no longer open by
  themselves. They stay red.
- **Raw**: Detailed plus the events the thread does not know, as Raw shows today.

The view is the browser's, not the task's: remembered in localStorage across tasks and reloads, read once.

## Approaches

Picked from mockups. The control: a segmented switch beside Thread · Changes, or a menu behind an eye button; the
menu, as the header has room for one icon, not three labels. Compact: rows kept with tool runs folded into one
"N tools" row, each call as its own small line, or each run as one small line; the last, with thinking as a quote.

## Left to the builder

- What a run is: consecutive tool items once thinking and replies are taken out. Builder's call: a thinking-only
  assistant item splits runs, since it shows between them.
- Whether the line has a hover state and a cursor: it opens on click, so it should look clickable on hover.
- Agent nesting: inside an opened run, rows nest as Detailed does.
