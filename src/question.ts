// A task's pending question (`AskUserQuestion`) as the CLI shows and answers it: `task watch`, `task prompt`, `task answer`.

/** One question of an `AskUserQuestion` call, as Claude asked it. */
export type Question = { question: string; header?: string; options: { label: string; description?: string }[]; multiSelect?: boolean };

/** The first `AskUserQuestion` request among `pending` with a question in it, or null: permission requests are not questions. */
export function pendingQuestion(
  pending: readonly { requestId: string; toolName: string; input: Record<string, unknown> }[],
): { requestId: string; questions: Question[] } | null {
  for (const req of pending) {
    if (req.toolName !== "AskUserQuestion") continue;
    const questions = questionsOf(req.input.questions);
    if (questions.length > 0) return { requestId: req.requestId, questions };
  }
  return null;
}

function questionsOf(value: unknown): Question[] {
  if (!Array.isArray(value)) return [];
  return value.filter((q): q is Question => typeof q?.question === "string" && Array.isArray(q.options));
}

/** Each question with its numbered options, a blank line between them, then the `task answer` command for task `id`. */
export function questionText(id: string, questions: readonly Question[]): string {
  const blocks = questions.map((q) => {
    const options = q.options.map((o, i) => `  ${i + 1}. ${o.label}${o.description ? `: ${o.description}` : ""}\n`);
    return `${q.question}${q.multiSelect ? " (one or more)" : ""}\n${options.join("")}`;
  });
  return `${blocks.join("\n")}answer: meddle task answer ${id}${' "<answer>"'.repeat(questions.length)}\n`;
}

/**
 * The `answers` for `answerQuestion`, keyed by question text, from one argument per question in order. An argument
 * that is an option's number stands for its label; on a multi-select, comma-separated numbers stand for their labels
 * joined with `, `. Any other argument is the answer as typed.
 */
export function answersFor(questions: readonly Question[], args: readonly string[]): Record<string, string> | { problem: string } {
  if (args.length !== questions.length) {
    const n = questions.length;
    return { problem: `the task asks ${n} question${n === 1 ? "" : "s"}: give ${n} answer${n === 1 ? "" : "s"}` };
  }
  if (args.some((a) => a.trim() === "")) return { problem: "an answer is empty" };
  return Object.fromEntries(questions.map((q, i) => [q.question, answerOf(q, args[i]!.trim())]));
}

function answerOf(q: Question, arg: string): string {
  const parts = arg.split(",").map((p) => p.trim());
  if (parts.length > 1 && !q.multiSelect) return arg;
  const picked = parts.map((p) => (/^\d+$/.test(p) ? q.options[Number(p) - 1]?.label : undefined));
  return picked.every((label) => label !== undefined) ? picked.join(", ") : arg;
}
