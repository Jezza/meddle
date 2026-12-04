// Shapes a session's events for the view that holds them: no view has a use for thinking signatures or for the ids,
// token counts and lists (`UNREAD`) Claude Code puts beside a message, and Compact none for the input and output of the
// plain tools it folds into runs, which a run's rows ask for whole once opened. Pure, so the shaping is tested without
// a node.

/** The views a session object shapes its events for; a session held with none gives them as logged. */
export type SessionViewKind = "detailed" | "compact";

/** How long a string Compact's cutting keeps: a run's rows show 120 characters of a call's input. */
export const CUT_CHARS = 300;

/**
 * The tools whose input and output Compact cuts: those it shows only inside a run's rows. Any other tool's events stay
 * whole (a question, an agent's hand-back, a message, a skill are what Compact shows), so a tool this does not know
 * costs bytes, never a wrong thread.
 */
export const CUT_TOOLS: ReadonlySet<string> = new Set([
  "Read", "NotebookRead", "LS", "Grep", "Glob", "ToolSearch", "WebFetch", "WebSearch",
  "Edit", "MultiEdit", "Write", "NotebookEdit", "Bash", "BashOutput", "Agent", "Task",
]);

/**
 * The input fields of a cut call that Compact reads outside its runs, kept whole: a call's `description` (an agent's
 * status line names it, and the line under a running turn says it), and a command's `command` (its notice's status
 * line shows it by its first line, matched against the notice's summary).
 */
const KEPT_INPUTS: Readonly<Record<string, readonly string[]>> = { "*": ["description"], Bash: ["command"] };

/**
 * The fields no thread view reads, left out of an event shaped for a view, by kind of message: of an `assistant` or a
 * `user` message, of an assistant's `message` (`assistantMessage`), of a `result`, and of a `system` `init`. A message
 * of any other kind is given whole, as Raw shows one it does not know. `uuid` and `parent_tool_use_id` stay: the first
 * is small and may yet tell events apart, the second nests an agent's messages under its call. The bar beneath a
 * thread reads a turn's usage from the task (`contextUsage`), not from these events.
 */
export const UNREAD = {
  assistant: ["session_id", "request_id", "timestamp", "wire_tool_inputs", "tool_result_meta"],
  user: ["session_id", "request_id", "timestamp", "wire_tool_inputs", "tool_result_meta"],
  assistantMessage: ["usage"],
  result: ["session_id", "modelUsage", "usage", "model_usage_since_last_result", "subagent_stats"],
  init: [
    "session_id", "slash_commands", "skills", "plugins", "capabilities", "tools", "agents", "memory_paths",
    "terminal_slash_commands", "mcp_servers",
  ],
} as const satisfies Readonly<Record<string, readonly string[]>>;

/** An event as a session gives it: `cut` when Compact's shaping changed it. */
export type ShapedEvent = { seq: number; message: unknown; at?: string; cut?: boolean };

type Block = { type?: unknown; [key: string]: unknown };
type Message = { type?: unknown; message?: unknown; tool_use_result?: unknown; [key: string]: unknown };

/** `event` with no `signature` on its thinking blocks; the same object when it has none. */
export function withoutSignatures<E extends { message: unknown }>(event: E): E {
  const m = event.message as Message | null;
  if (m?.type !== "assistant") return event;
  const content = mapContent(m, (block) => {
    if (block.type !== "thinking" || !Object.hasOwn(block, "signature")) return block;
    const { signature: _, ...rest } = block;
    return rest;
  });
  return content === null ? event : { ...event, message: { ...m, message: { ...(m.message as object), content } } };
}

/**
 * `event` as Detailed gets it: no thinking signatures (`withoutSignatures`) and none of `UNREAD`'s fields. The same
 * object when it has none of them; a message of any other kind is never touched.
 */
export function detailed<E extends { message: unknown }>(event: E): E {
  const signed = withoutSignatures(event);
  const m = signed.message as Message | null;
  const fields = m === null || typeof m !== "object" ? undefined
    : m.type === "assistant" ? UNREAD.assistant
    : m.type === "user" ? UNREAD.user
    : m.type === "result" ? UNREAD.result
    : m.type === "system" && m.subtype === "init" ? UNREAD.init
    : undefined;
  if (fields === undefined) return signed;
  let next = without(m!, fields);
  if (m!.type === "assistant" && m!.message !== null && typeof m!.message === "object" && !Array.isArray(m!.message)) {
    const inner = without(m!.message as Record<string, unknown>, UNREAD.assistantMessage);
    if (inner !== m!.message) next = { ...next, message: inner };
  }
  return next === m ? signed : { ...signed, message: next };
}

/** `record` without `fields`; the same object when it has none of them. */
function without<T extends Record<string, unknown>>(record: T, fields: readonly string[]): T {
  if (!fields.some((f) => Object.hasOwn(record, f))) return record;
  const next: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) if (!fields.includes(key)) next[key] = value;
  return next as T;
}

/**
 * What shapes one session object's events for `view`, fed in seq order: as they are for none, `detailed` for Detailed,
 * and for Compact also the cutting. It remembers each call to one of `CUT_TOOLS` by id, to cut that call's result; a
 * result whose call it never saw stays whole.
 */
export function shaper(view: SessionViewKind | undefined): (event: ShapedEvent) => ShapedEvent {
  if (view === undefined) return (event) => event;
  if (view === "detailed") return detailed;
  const calls = new Set<string>();
  return (event) => {
    const lean = detailed(event);
    const m = lean.message as Message | null;
    const message = m?.type === "assistant" ? cutCalls(m, calls) : m?.type === "user" ? cutResults(m, calls) : m;
    return message === m ? lean : { ...lean, message, cut: true };
  };
}

/**
 * An assistant message with its calls to `CUT_TOOLS` cut, each remembered in `calls`; the same object when none
 * changed.
 */
function cutCalls(m: Message, calls: Set<string>): Message {
  const content = mapContent(m, (block) => {
    if (block.type !== "tool_use" || typeof block.name !== "string" || !CUT_TOOLS.has(block.name)) return block;
    if (typeof block.id === "string") calls.add(block.id);
    const kept = [...KEPT_INPUTS["*"]!, ...(KEPT_INPUTS[block.name] ?? [])];
    const input = block.input;
    if (input === null || typeof input !== "object" || Array.isArray(input)) return cut(block);
    let changed = false;
    const next: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(input)) {
      next[key] = kept.includes(key) ? value : cut(value);
      if (next[key] !== value) changed = true;
    }
    return changed ? { ...block, input: next } : block;
  });
  return content === null ? m : { ...m, message: { ...(m.message as object), content } };
}

/**
 * A user message with the results of `calls` cut: their long strings cut, their images left out, and when every result
 * it holds is one of theirs, its `tool_use_result` reduced to the `agentId` (dropped when it has none). The same object
 * when nothing changed.
 */
function cutResults(m: Message, calls: ReadonlySet<string>): Message {
  const results = blocksOf((m.message as { content?: unknown } | undefined)?.content).filter((b) => b.type === "tool_result");
  if (results.length === 0 || !results.some((b) => calls.has(String(b.tool_use_id)))) return m;
  const content = mapContent(m, (block) => {
    if (block.type !== "tool_result" || !calls.has(String(block.tool_use_id))) return block;
    const image = (b: unknown) => (b as Block | null)?.type === "image";
    const inner = Array.isArray(block.content) && block.content.some(image) ? block.content.filter((b) => !image(b)) : block.content;
    const next = cut(inner);
    return next === block.content ? block : { ...block, content: next };
  });
  let out: Message = content === null ? m : { ...m, message: { ...(m.message as object), content } };
  if (Object.hasOwn(m, "tool_use_result") && results.every((b) => calls.has(String(b.tool_use_id)))) {
    const agentId = (m.tool_use_result as { agentId?: unknown } | null)?.agentId;
    const { tool_use_result: was, ...rest } = out;
    const reduced = typeof agentId === "string" ? { agentId } : undefined;
    if (reduced === undefined) out = rest;
    else if (!sameAgentOnly(was, agentId as string)) out = { ...rest, tool_use_result: reduced };
  }
  return out;
}

/** Whether a `tool_use_result` is already `{ agentId }` alone. */
function sameAgentOnly(value: unknown, agentId: string): boolean {
  return value !== null && typeof value === "object" && Object.keys(value).length === 1 && (value as { agentId?: unknown }).agentId === agentId;
}

/**
 * A message's content blocks, each through `map`; null when `map` changed none (or there are none), so the message is
 * copied only along the path that changes.
 */
function mapContent(m: Message, map: (block: Block) => Block): unknown[] | null {
  const content = (m.message as { content?: unknown } | null | undefined)?.content;
  if (!Array.isArray(content)) return null;
  let changed = false;
  const next = content.map((b: unknown) => {
    if (b === null || typeof b !== "object") return b;
    const mapped = map(b as Block);
    if (mapped !== b) changed = true;
    return mapped;
  });
  return changed ? next : null;
}

function blocksOf(content: unknown): Block[] {
  return Array.isArray(content) ? (content.filter((b) => b !== null && typeof b === "object") as Block[]) : [];
}

/**
 * `value` with every string longer than `CUT_CHARS` cut to its first `CUT_CHARS` characters, arrays and objects
 * walked, everything else kept; the same value when nothing in it was cut.
 */
function cut<T>(value: T): T {
  if (typeof value === "string") return (value.length > CUT_CHARS ? value.slice(0, CUT_CHARS) : value) as T;
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((v) => {
      const c = cut(v);
      if (c !== v) changed = true;
      return c;
    });
    return (changed ? next : value) as T;
  }
  if (value !== null && typeof value === "object") {
    let changed = false;
    const next: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value)) {
      next[key] = cut(v);
      if (next[key] !== v) changed = true;
    }
    return (changed ? next : value) as T;
  }
  return value;
}
