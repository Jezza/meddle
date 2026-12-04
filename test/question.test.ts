// test/question.test.ts — reading, printing and answering a task's pending question from the CLI.
import { test, expect } from "bun:test";
import { answersFor, pendingQuestion, questionText, type Question } from "../src/question";

const db: Question = {
  question: "Which database should it use?",
  header: "DB",
  options: [{ label: "Postgres", description: "the one already running" }, { label: "SQLite" }],
  multiSelect: false,
};
const which: Question = { question: "Which?", header: "Pick", options: [{ label: "a" }, { label: "b" }, { label: "c" }], multiSelect: true };

test("pendingQuestion finds the AskUserQuestion request, skipping permission requests", () => {
  const bash = { requestId: "r1", toolName: "Bash", input: { command: "ls" } };
  const ask = { requestId: "r2", toolName: "AskUserQuestion", input: { questions: [db] } };
  expect(pendingQuestion([bash, ask])).toEqual({ requestId: "r2", questions: [db] });
  expect(pendingQuestion([])).toBeNull();
  expect(pendingQuestion([bash])).toBeNull();
  expect(pendingQuestion([{ requestId: "r3", toolName: "AskUserQuestion", input: { questions: "nope" } }])).toBeNull();
});

test("questionText prints each question with its numbered options, then the command that answers them", () => {
  expect(questionText("4f2a", [db])).toBe(
    "Which database should it use?\n  1. Postgres: the one already running\n  2. SQLite\nanswer: meddle task answer 4f2a \"<answer>\"\n",
  );
  expect(questionText("4f2a", [db, which])).toBe(
    "Which database should it use?\n  1. Postgres: the one already running\n  2. SQLite\n\n" +
      "Which? (one or more)\n  1. a\n  2. b\n  3. c\n" +
      "answer: meddle task answer 4f2a \"<answer>\" \"<answer>\"\n",
  );
});

test("answersFor takes an option's number for its label, and any other text as typed", () => {
  expect(answersFor([db], ["2"])).toEqual({ "Which database should it use?": "SQLite" });
  expect(answersFor([db], ["Use MySQL"])).toEqual({ "Which database should it use?": "Use MySQL" });
  expect(answersFor([db], ["5"])).toEqual({ "Which database should it use?": "5" });
  expect(answersFor([db], ["1,2"])).toEqual({ "Which database should it use?": "1,2" });
});

test("answersFor joins a multi-select's numbers into their labels", () => {
  expect(answersFor([which], ["1,3"])).toEqual({ "Which?": "a, c" });
  expect(answersFor([which], ["1, 3"])).toEqual({ "Which?": "a, c" });
  expect(answersFor([db, which], ["1", "2"])).toEqual({ "Which database should it use?": "Postgres", "Which?": "b" });
});

test("answersFor refuses the wrong count of answers, and an empty one", () => {
  expect(answersFor([db], [])).toEqual({ problem: "the task asks 1 question: give 1 answer" });
  expect(answersFor([db], ["1", "2"])).toEqual({ problem: "the task asks 1 question: give 1 answer" });
  expect(answersFor([db, which], ["1"])).toEqual({ problem: "the task asks 2 questions: give 2 answers" });
  expect(answersFor([db], [" "])).toEqual({ problem: "an answer is empty" });
});
