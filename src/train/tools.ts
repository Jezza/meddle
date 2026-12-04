// The merge train's turns on a task: what kinds there are, the tools meddle gives them, and how one went.
import { createSdkMcpServer, tool, type McpSdkServerConfigWithInstance, type SdkMcpToolDefinition } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { resultError, tokenFaultNotice, type MeddleEvent } from "../engine/session";

/**
 * A train turn: a task's `describe` (fix its revisions' descriptions and conflicts before landing), `rebase` (onto a
 * branch that moved on), `fix` (a rebase turn opening with what the merge agent blamed it for); or the merge task's
 * `merge` (check a batch).
 */
export type TrainTurnKind = "describe" | "rebase" | "fix" | "merge";

/**
 * How a train turn went: it ended as asked (`done`, with the `tests` the task's agent named by calling `ready`, if it
 * did), the task's agent called `decline`, the merge agent called `blame`, or the turn did not end well (`failed`: an
 * error result, a failure, an abort).
 */
export type TrainTurnOutcome =
  | { kind: "done"; tests?: string[] }
  | { kind: "declined"; reason: string }
  | { kind: "blamed"; task: string; reason: string }
  | { kind: "failed"; reason: string };

/** The names Claude Code knows meddle's train tools by: allowed without asking (`allowedTools`). */
export const TRAIN_TOOLS = ["mcp__meddle__decline", "mcp__meddle__ready", "mcp__meddle__blame"] as const;

/**
 * The tools of a train turn of `kind`: `blame(task, reason)` for the merge task's turns, `decline(reason)` and
 * `ready(tests, then)` for a task's. A call is told to `record` as a `train_decline`, `train_ready` or `train_blame`
 * event; the turn's outcome is read from those (`trainOutcome`), so it survives a restart. `ready`'s `then`, the
 * agent's note for after its work lands, goes to `leaveThen` (`TaskRunner.leaveThen`, bound to the task), and the
 * answer says what became of it; without `leaveThen` it is not kept, as for a task that does not continue.
 */
export function trainToolList(
  kind: TrainTurnKind, record: (e: MeddleEvent) => void, leaveThen?: (text: string) => "kept" | "yours" | "none",
): SdkMcpToolDefinition<any>[] {
  if (kind === "merge") {
    return [tool(
      "blame",
      "Call this when a test fails on the merge: name the task responsible, as the prompt names it, and say what failed. " +
        "That task leaves the batch and is asked to fix it; the others are checked again without it.",
      {
        task: z.string().describe("The task responsible, as the prompt names it"),
        reason: z.string().describe("What failed: the test, and its error"),
      },
      async ({ task, reason }) => {
        record({ type: "meddle", subtype: "train_blame", task, reason });
        return { content: [{ type: "text", text: `Blamed ${task}. meddle takes it out of this batch; end your turn.` }] };
      },
    )];
  }
  return [
    tool(
      "decline",
      "Call this when meddle's request no longer makes sense for your change, for example because something it relies on " +
        "is gone from main or has changed meaning. Your task leaves the merge train's queue, with your reason shown to the user.",
      { reason: z.string().describe("Why your change no longer makes sense on main") },
      async ({ reason }) => {
        record({ type: "meddle", subtype: "train_decline", reason });
        return { content: [{ type: "text", text: "Declined. meddle takes the task off the merge train's queue; end your turn." }] };
      },
    ),
    tool(
      "ready",
      "Call this once your work is ready to land, rebased, squashed and described as asked: name the commands that run " +
        "the tests covering your change, so the merge agent runs them too.",
      {
        tests: z.array(z.string().min(1)).min(1)
          .describe("Shell commands that run the tests covering your change, e.g. bun test test/foo.test.ts"),
        then: z.string().min(1).optional().describe(
          "What to do once your work has landed, if anything is left: you are sent this then. Only for a task that continues after landing.",
        ),
      },
      async ({ tests, then }) => {
        record({ type: "meddle", subtype: "train_ready", tests });
        if (then === undefined) return { content: [{ type: "text", text: "Ready. End your turn." }] };
        return { content: [{ type: "text", text: READY_WITH[leaveThen?.(then) ?? "none"] }] };
      },
    ),
  ];
}

/** What `ready` answers, by what became of the agent's note for after landing (`TaskRunner.leaveThen`). */
const READY_WITH = {
  kept: "Ready. You will be sent that once your work has landed. End your turn.",
  yours: "Ready. Your note was not kept: a prompt was already given for after landing. End your turn.",
  none: "Ready. Your note was not kept: your task does not continue after landing. End your turn.",
} as const;

/** An in-process MCP server named `meddle` with the tools of a train turn of `kind` (`trainToolList`). */
export function trainTools(
  kind: TrainTurnKind, record: (e: MeddleEvent) => void, leaveThen?: (text: string) => "kept" | "yours" | "none",
): McpSdkServerConfigWithInstance {
  return trainServer(trainToolList(kind, record, leaveThen));
}

/** An in-process MCP server named `meddle` serving `tools` (made by `trainToolList`). */
export function trainServer(tools: SdkMcpToolDefinition<any>[]): McpSdkServerConfigWithInstance {
  return createSdkMcpServer({ name: "meddle", version: "1", tools });
}

/** What a decline's `reason` takes the task off its queue with: the agent's words, or `its agent declined` without any. */
export function declineReason(reason: string): string {
  return reason.trim() === "" ? "its agent declined" : reason;
}

/**
 * How a train turn went, from the events it logged, oldest first (from its first `turn_started` to its end; a rerun after
 * a restart or a token fault is the same turn): the first `train_decline` or `train_blame` in them, whatever came after;
 * else how its last attempt ended: a `result` (`done`, or `failed` with its error), a `turn_failed`, a `turn_aborted`,
 * or a `token_fault` that did not rerun it. A turn that logged none of these failed without a result. A `done` carries
 * the tests of the last `train_ready`, from any attempt: a rerun is told not to redo finished work.
 */
export function trainOutcome(events: readonly unknown[]): TrainTurnOutcome {
  let end: TrainTurnOutcome | null = null;
  let tests: string[] | undefined;
  for (const e of events) {
    const m = (e ?? {}) as { type?: unknown; subtype?: unknown; [key: string]: unknown };
    if (m.type === "result") {
      const error = resultError(m);
      end = error === null ? { kind: "done" } : { kind: "failed", reason: `the turn ended with ${error}` };
      continue;
    }
    if (m.type !== "meddle") continue;
    switch (m.subtype) {
      case "train_decline":
        return { kind: "declined", reason: str(m.reason) };
      case "train_blame":
        return { kind: "blamed", task: str(m.task), reason: str(m.reason) };
      case "train_ready":
        if (Array.isArray(m.tests)) tests = m.tests.filter((t): t is string => typeof t === "string");
        break;
      case "turn_started":
        end = null; // another attempt: how the one before ended is not how the turn did
        break;
      case "turn_failed":
        end = { kind: "failed", reason: str(m.error).replace(/^Error: /, "") };
        break;
      case "turn_aborted":
        end = { kind: "failed", reason: "the turn was aborted" };
        break;
      case "token_fault":
        end = m.rerun === true ? null : { kind: "failed", reason: tokenFaultNotice(m) };
        break;
    }
  }
  if (end?.kind === "done" && tests !== undefined) return { kind: "done", tests };
  return end ?? { kind: "failed", reason: "the turn ended without a result" };
}

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}
