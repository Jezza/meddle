// Claude Code's `SendUserFile`, with its files left to meddle (`CLAUDE_CODE_ATTACHMENTS_BY_PATH`): a `PostToolUse` hook
// hands each call's files to meddle, which keeps them for the thread, and tells the agent of any it could not send.
import type { HookCallbackMatcher } from "@anthropic-ai/claude-agent-sdk";
import { type Missed, sentPaths } from "../blobs/sent";

/** The tool an agent sends you files with. */
export const SEND_FILES_TOOL = "SendUserFile";

/** What the agent is told of the files that were not sent: `Not sent: a.bin (exceeds 64 MB); …`. */
export function missedText(missed: readonly Missed[]): string {
  return `Not sent: ${missed.map((m) => `${m.name} (${m.why})`).join("; ")}.`;
}

/**
 * The `PostToolUse` matcher for `SendUserFile`: hands the call's files, as absolute paths under the hook's `cwd`, to
 * `send`, and adds what it says was not sent to what the agent reads. A call that names no file sends nothing.
 */
export function sendFilesHook(send: (toolUseId: string, paths: string[]) => Promise<Missed[]>): HookCallbackMatcher {
  return {
    matcher: SEND_FILES_TOOL,
    hooks: [async (input) => {
      if (input.hook_event_name !== "PostToolUse") return { continue: true };
      const paths = sentPaths((input.tool_input as { files?: unknown } | null)?.files, input.cwd);
      if (paths.length === 0) return { continue: true };
      const missed = await send(input.tool_use_id, paths);
      if (missed.length === 0) return { continue: true };
      return { continue: true, hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: missedText(missed) } };
    }],
  };
}
