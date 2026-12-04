# A prompt for after the work lands

## Intent

Accept & continue lands a task's work and keeps the task open, but nothing then gives its agent a turn: it knows what
comes next (build, deploy, the next step) and has to wait for a word from you. It cannot leave itself one either: a
prompt sent to a queued task takes it off the train, and a background command keeps the train from taking it. So a
task accepted to continue can carry a prompt, which meddle sends it once its work has landed.

## Goals

- You, accepting from the CLI or the dashboard, can say what the task does after landing.
- The task's agent, in its prepare turn, can leave that prompt itself when you gave none.
- The prompt is sent only if the work lands. Any other way off the train drops it.

Non-goals: prompts on other events (a rollout confirmed, another task's work landing): the next step, for which the
sending is made reusable; attachments from the CLI.

Anti-goals: a prompt that outlives the accept it came with; an agent's note that reads as yours in the thread; any new
text in the dashboard.

## Constraints

- A prompt sent to a queued task takes it off the train: this one is not sent, it is kept with the queue entry.
- The moment is the task holder's: `#continueOnBranch` (src/tasks/durable.ts) starts the workspace's new change on the
  landed commit and records `landed`. The merge agent's turn ends before the default branch moves.
- A queued task can move to another node, and the choice to continue travels on its line row (`continues`).

## Approaches

- **Picked: kept on the task's line row beside `continues`, sent by the holder after it records `landed`.** Written
  only where the queue entry is, cleared with it, replicated with it.
- The merge agent sends it with SendMessage: it finishes before the work lands, and would relay a fixed text.
- A queued prompt held back until landing: every way a prompt reaches a task would need to tell the two apart, and one
  left behind by a failed merge would be sent as an ordinary prompt.

## Design

**Kept.** `accept` takes `then`, a prompt (text and attachments, as a queued prompt has), only with `continue`. It is
stored on the task's own line row with `queuedAt` and `continues`, and cleared with them. Accepting a queued task
still changes nothing. A node of a meddle before this refuses it as it refuses `continue` from one before that.

**Left by the agent.** `ready` takes an optional `then` (text). It is kept only when the task continues and its
accept carried no prompt: yours stands. The prepare prompt of a task that continues says that it does, and what it
will be sent if anything; the tool says what became of `then`.

**Sent.** Once `#continueOnBranch` has recorded `landed` and written the lines, the holder sends the kept prompt as
the task's next prompt, and a turn starts. Yours is logged as any prompt of yours; the agent's as meddle's, as the
train's own prompts are. Either way Claude Code is sent, before the prompt's own text, `Your work landed on <branch> at
<commit>; your workspace is a new change on it.`: the thread shows only the prompt. While a pool update holds work,
the task does not continue, so nothing is sent until it does.

**Shown.** The task's `queue` says what will be sent (`then`), and the thread shows it where queued prompts show, as
one. In the dashboard, Accept & continue from a task's own view takes what the composer holds (text and files) as the
prompt and empties it; from the sidebar's menu, and with an empty composer, it is as now. Unqueue from the dashboard
puts a prompt of yours back into the composer.

**Every string this adds:**

| Where | Text |
|---|---|
| CLI usage | `task accept [--continue [--then <prompt>]] <task-id>...` |
| CLI help, under accept | With `--then`, each task is sent that prompt once its work has landed. |
| CLI refusal | `--then needs --continue` |
| Dashboard | none: the prompt shows with the `queued` tag queued prompts have, and an agent's with the `meddle` mark the train's prompts have |
| The agent's prepare prompt, when the task continues | `Your task continues after its work lands. Pass then to ready with what to do next, if anything is left.` or, with a prompt kept, `Once your work lands you will be sent: <prompt>` |
| `ready`'s `then` | `What to do once your work has landed, if anything is left: you are sent this then. Only for a task that continues after landing.` |
| `ready`'s answer | `Ready. You will be sent that once your work has landed. End your turn.`, or `Ready. Your note was not kept: a prompt was already given for after landing. End your turn.`, or `Ready. Your note was not kept: your task does not continue after landing. End your turn.` |

## Known limits

Found building it, and left as they are:

- The prompt is read and its queue entry cleared before its turn is made. A node that stops in between, or a turn
  that cannot be made, loses the prompt: the work has landed and the task is open, as it was before there were
  prompts for after landing.
- A pool update that holds turns, not only one that holds work, makes a task with a prompt wait to continue: its
  turn could not start. It continues, and is sent the prompt, when the hold lifts.
- The dashboard's Unqueue reads the prompt before it asks: a task whose work lands in that instant has been sent
  the prompt, and gets it back in the composer too.
- A queued task moved to a node of a meddle before this loses its prompt, as one moved to a node before Accept &
  continue loses that.

## Left to the builder

- The column and the wire form of `then` on a line row, and how an older peer's row reads.
- How the holder sends the prompt from inside the task's prompt chain.
- Tests: accepted with a prompt, it is sent after `landed` and only then; unqueued, declined, given up on or prompted,
  it is dropped; `ready`'s `then` is kept without yours and ignored with it; a moved task keeps it; the CLI's flag.

## My calls

- `--then`: it reads as what it does after `--continue`.
- Yours wins over the agent's, rather than both being sent.
- A dropped prompt is not kept anywhere: it was an instruction for after a landing that did not happen. Only the
  dashboard's own Unqueue gives it back, as you are right there.
