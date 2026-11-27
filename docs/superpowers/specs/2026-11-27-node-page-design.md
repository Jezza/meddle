# Node page

## Intent

The node page (`src/dashboard/ui/NodePage.tsx`) is one flat list of facts. Its Token row is left over from when each
node had one login token of its own: tokens are now the pool's, listed in Settings, so the row mostly repeats the pool's
first token's expiry on every node. Its disk figure is the data dir's filesystem only, which on a machine with several
disks may not be the one task folders fill. Its "hosts none" line says nothing a reader understands.

Show what is true of this node, grouped so it can be read at a glance, in words that say what they mean.

Non-goals: every mounted disk (only the ones meddle writes to), token management on this page (Settings has it).

## Approaches

- Keep the one list, swap the Token row for a "can run turns" row: smallest, but leaves the flat list and the disk gap.
- **Picked:** group into Versions and Resources side by side, then Tasks; problems as red lines; meters for load,
  memory and disks; a task table with each task's memory. Mocked up against the live dashboard and approved.
- A card grid of stat tiles: louder than the rest of the dashboard, which is `dl`s and tables.

## Design

**Page** (`NodePage.tsx`), under the unchanged pane head:

- Red lines at the top, each only when it applies: the build alert (as now), `No usable token: turns cannot run.`
  (live node, `token.present` false), and the unavailable status (as now). `Removed from the pool.` stays.
- **Versions** and **Resources** side by side (one column on a narrow screen):
  - Versions: `meddle`, `Claude Code` (flagged when it differs from this node's, as now), `Build` (from the update
    view, as now, moved here), then the sync rows (profile or memory behind someone), as now.
  - Resources, its heading followed by the sample time, muted: `Load` meter (`1.47 of 20 cores`, load over cores),
    `Memory` meter (`10.8 GiB free of 30.9 GiB`, used over total), `Disk` one meter per disk (`158.2 GiB free of
    467 GiB`, then its label muted), `Service` (as now). No sample yet: `Resources` with `no sample yet`, as now.
  - Meters reuse `UsageMeter` with `levelOf` (amber from 80%, red from 95%).
- **Tasks**, its heading followed by the count, muted:
  - `Task root`, `Running` (`2 of at most 4`, as now).
  - When the node hosts no tasks, a red line: `Can't host tasks: <hostingProblem>`.
  - A table of Task (state dot and link), Project, Memory (the task's `totalRssKb` from `metrics.tasks`, `—` when it
    has no process), running and waiting tasks first. Empty: `No tasks.` / the offline sentence, as now.
- **Offline or loading**: the same layout from the roster. Versions has meddle and Claude Code; no Resources; Tasks has
  `Running` and, when `hostsTasks` is false, `Can't host tasks` with no reason; the tasks list as now. `Last seen` goes:
  the pane head already says `offline 3h`.

**Disks** (`src/metrics.ts`): the sampler takes the task root too, and each sample carries
`disks: { holds: ("data" | "tasks")[]; freeKb; totalKb }[]`: the data dir's filesystem and the task root's, one entry
when they share a device (`stat().dev`), none for a path that cannot be read. The page labels an entry `task root` when
it holds tasks, else `data dir`. `disks` is optional in `NodeMetricsSchema`; `diskFreeKb` stays for older dashboards,
and a sample without `disks` (an older node) shows the old `Disk free` row.

**Wording elsewhere**: the move menu's reason `hosts no tasks` (`moveChoices`) becomes `can't host tasks`.

**CLI** (`meddle status`): the `token present expires …` / `token absent` line goes; `no usable token: turns cannot
run` prints in its place only when none is usable. Help's summary of `status` drops "token".

`NodeObject.token` stays in the contract: older dashboards read it.

## Left to the builder

CSS class names, component split inside `NodePage.tsx`, test placement.
