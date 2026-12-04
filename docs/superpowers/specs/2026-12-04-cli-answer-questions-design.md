# Answering a task's question from the CLI

## Intent

An agent that drives a task from outside (`task new`, `task prompt`, `task watch`) cannot answer the questions the task
asks (`AskUserQuestion`). It sees at most `waiting for an approval` on stderr while `task watch` blocks, so it either
relays the question to the user, who answers in the dashboard, or never notices it. The agent should notice the
question and answer it itself.

## Goals

- `task watch` and `task prompt` stop at a pending question, show it, and say how to answer it.
- `task answer` answers it from any node, as the dashboard's question panel does.

Non-goals: permission requests (allowing or denying a tool call) from the CLI; they stay dashboard-only, and `task
watch` keeps waiting through them as now. Changes to the dashboard.

Anti-goals: an agent stuck in a foreground `task watch` with a question it cannot answer; a question answered with
answers in the wrong order or for the wrong question.

## Approaches

- **Stop at the question** (picked): `task watch` and `task prompt` print the question and exit with their own status.
  A backgrounded watch exiting wakes the agent that ran it, so it cannot miss the question; scripts that expected the
  command to block until the turn ends see a new exit status.
- Print the question and keep waiting: nothing changes for scripts, but a foreground watch is stuck and a background
  one is only noticed if the agent reads its output, which is today's problem with more words.
- Read the answer from stdin: agents cannot type into a running command.

## Design

The node already answers questions: the task object's `answerQuestion({ requestId, answers })`, with `answers` keyed by
question text, and its `pending` cell. Only the CLI changes.

**Stopping.** While following a turn, when the task's `pending` holds an `AskUserQuestion` request, `task watch` and
`task prompt` (the waiting form) print it and exit 3. A question already pending when `task watch` starts stops it at
once. Exit 2 stays the usage error. `task prompt --no-wait` is unchanged. A permission request still prints `waiting
for an approval` on stderr and keeps waiting.

Printed on stdout, one block per question, numbered options with their descriptions:

```
Which database should it use?
  1. Postgres: the one already running
  2. SQLite
answer: meddle task answer 4f2a "<answer>"
```

With several questions the answer line has one `"<answer>"` per question, in order. With `--json` (watch), one line
instead: `{"type":"question","requestId":…,"questions":[…]}` (the tool's input as asked).

**Answering.** `task answer <id> <answer>...`: one argument per question, in the order printed. An answer is free
text; an option's number stands for its label, and on a multi-select question numbers separated by commas stand for
their labels joined with `, ` (what the dashboard sends). Errors: the task has no question waiting; the count of
answers differs from the count of questions. On success it prints nothing and exits 0; the agent follows the rest of
the turn with `task watch`.

**Help.** `task watch` and `task prompt` say they exit 3 at a question and how to answer it; a new `task answer` entry.

## Left to the builder

Where the question printing lives (shared by watch and prompt); tests in `test/cli.test.ts` style against the fake
Claude, covering stop-at-question for both commands, an answer reaching the turn, and both errors.
