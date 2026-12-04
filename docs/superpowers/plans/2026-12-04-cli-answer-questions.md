# CLI Answers to Task Questions Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `task watch` and `task prompt` stop at a pending `AskUserQuestion` (exit 3, question printed), and `task answer` answers it.

**Architecture:** CLI only. A new pure module `src/question.ts` reads a pending request's questions, prints them, and
turns answer arguments into the `answers` map; `src/cli.ts` watches the task object's `pending` cell in `taskWatch` and
`promptOn` and adds `task answer`, which calls the task object's existing `answerQuestion`.

**Tech Stack:** Bun, TypeScript, chord host objects (`TaskObject`), the fake Claude replayer for e2e.

**Spec:** `docs/superpowers/specs/2026-12-04-cli-answer-questions-design.md`

## Global Constraints

- Exit 3 at a question; exit 2 stays the usage error.
- Permission requests (any `toolName` other than `AskUserQuestion`) keep today's behaviour: `waiting for an approval` on stderr, keep waiting.
- `task prompt --no-wait` unchanged.
- A multi-select's numbers become their labels joined with `", "` (what the dashboard sends).
- User-facing text terse: name the thing, one term per concept ("question", "answer").

## Review Focus

- A question already pending when `task watch` starts: stops at once with exit 3 (Task 2 e2e).
- An option number out of range (`5` on a two-option question): sent as free text `"5"`, not an error (Task 1 test).
- A multi-select answer with spaces (`1, 3`) maps the same as `1,3` (Task 1 test).
- `task answer` on a task waiting only on a permission request: refused as "no question waiting", not answered (Task 1 `pendingQuestion` test).
- The answer line quotes the task id as given to the command, so it can be pasted (Task 2 e2e checks the id appears).

---

### Task 1: `src/question.ts`

**Files:**
- Create: `src/question.ts`
- Test: `test/question.test.ts`

**Interfaces:**
- Produces:
  - `type Question = { question: string; header?: string; options: { label: string; description?: string }[]; multiSelect?: boolean }`
  - `pendingQuestion(pending: readonly { requestId: string; toolName: string; input: Record<string, unknown> }[]): { requestId: string; questions: Question[] } | null` — the first `AskUserQuestion` request with at least one well-formed question.
  - `questionText(id: string, questions: readonly Question[]): string` — the stdout block, ending in `\n`.
  - `answersFor(questions: readonly Question[], args: readonly string[]): Record<string, string> | { problem: string }`

- [ ] **Step 1: Write failing tests** in `test/question.test.ts`:
  - `pendingQuestion` skips a `Bash` request and returns the `AskUserQuestion` one's `requestId` and questions; returns null for `[]` and for only a `Bash` request.
  - `questionText("4f2a", [db])` where `db = { question: "Which database should it use?", header: "DB", options: [{ label: "Postgres", description: "the one already running" }, { label: "SQLite" }], multiSelect: false }` equals
    `"Which database should it use?\n  1. Postgres: the one already running\n  2. SQLite\nanswer: meddle task answer 4f2a \"<answer>\"\n"`.
  - Two questions: blocks separated by a blank line, one answer line at the end with `"<answer>" "<answer>"`.
  - `answersFor([db], ["2"])` → `{ "Which database should it use?": "SQLite" }`; `["Use MySQL"]` → free text kept; `["5"]` → `"5"`.
  - Multi-select `{ question: "Which?", options: [a, b, c], multiSelect: true }`: `["1,3"]` and `["1, 3"]` → `"a, c"`; on a single-select, `"1,2"` is free text.
  - `answersFor([db], [])` and `answersFor([db], ["1", "2"])` → `{ problem: "the task asks 1 question: give 1 answer" }`; with two questions `"... asks 2 questions: give 2 answers"`.
  - An empty answer (`[" "]`) → `{ problem: "an answer is empty" }`.

- [ ] **Step 2: Run** `~/.bun/bin/bun test test/question.test.ts` — FAIL (module missing).
- [ ] **Step 3: Implement** `src/question.ts`. A number maps only when every comma-separated part is an integer in `1..options.length` (and, with more than one part, only on a multi-select).
- [ ] **Step 4: Run** the test — PASS.

### Task 2: stop at the question, and `task answer`

**Files:**
- Modify: `src/cli.ts` (`taskWatch`, `promptOn`, dispatch, usage line near 89), `src/help.ts` (`task watch`, `task prompt`, new `task answer` after `task watch`)
- Create: `test/fixtures/question.jsonl` (from `approval.jsonl`: the tool_use and the `can_use_tool` request become `AskUserQuestion` with `{ questions: [db] }` from Task 1, the tool_result content `User has answered your questions: "Which database should it use?"="SQLite".`, the final text `ok`; result text `ok`)
- Test: `test/e2e.test.ts`

**Interfaces:**
- Consumes: Task 1's `pendingQuestion`, `questionText`, `answersFor`; `TaskObject`'s `pending` cell and `answerQuestion({ requestId, answers })`.
- Produces: `QUESTION_STATUS = 3` in `src/cli.ts`.

- [ ] **Step 1: Write the failing e2e test** "task watch and task prompt stop at a question with exit 3; task answer answers it and the turn ends" with `MEDDLE_FIXTURE` = `question.jsonl`:
  - `task prompt <id> "Ask me"` (fresh task) → code 3, stdout is `questionText(<id as given>, [db])`.
  - `task watch <id>` → code 3, same stdout (already pending).
  - `task watch --json <id>` → code 3, last stdout line parses to `{ type: "question", requestId: <string>, questions: [db] }`.
  - `task answer <id>` (no answers) → usage error code 2; `task answer <id> 1 2` → code 1, stderr `meddle: the task asks 1 question: give 1 answer\n`.
  - `task answer <id> 2` → code 0, stdout `""`; then `task watch <id>` → code 0, stdout `ok\n`.
  - `task answer <id> 2` again → code 1, stderr `meddle: <id> has no question waiting\n`.
- [ ] **Step 2: Run** `~/.bun/bin/bun test test/e2e.test.ts -t "stop at a question"` — FAIL.
- [ ] **Step 3: Implement.** In `taskWatch` and `promptOn` (waiting form, once the text is ours), subscribe to `task.pending`; on a `pendingQuestion`, print it (`questionText`, or with `--json` one `{type:"question", requestId, questions}` line) and settle with `QUESTION_STATUS`. Check the cell's current value too, so a question already pending stops at once. `taskAnswer(text, args)`: `withTask`, read `pending`, `pendingQuestion` or throw `<id as given> has no question waiting`, `answersFor` or throw its problem, `answerQuestion`. Dispatch: `task answer <id> <answer>...` needs at least one answer. Help: watch/prompt say "Exits 3 at a question, printing it and the `task answer` command for it"; `task answer` entry per the spec's Answering paragraph.
- [ ] **Step 4: Run** the e2e test plus `test/help.test.ts`, `test/cli.test.ts`, `test/question.test.ts`, and `~/.bun/bin/bun x tsc --noEmit` — PASS.
- [ ] **Step 5: Describe** the revision with jj (4-7 words).
