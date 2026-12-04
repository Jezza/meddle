// test/lean.test.ts — a session's events shaped for a view: signatures and unread fields out, and Compact's cutting.
import { test, expect } from "bun:test";
import { readdir } from "node:fs/promises";
import { CUT_CHARS, CUT_TOOLS, detailed, shaper, type ShapedEvent, UNREAD } from "../src/state/lean";
import { buildThread, compactSteps, cwdOf, foldSteps, type ShownItem } from "../src/dashboard/ui/thread-model";

const call = (seq: number, id: string, name: string, input: object, parent: string | null = null): ShapedEvent =>
  ({ seq, message: { type: "assistant", message: { id: `m${seq}`, content: [{ type: "tool_use", id, name, input }] }, parent_tool_use_id: parent } });
const answer = (seq: number, id: string, content: unknown, over: object = {}, parent: string | null = null): ShapedEvent =>
  ({ seq, message: { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content }] }, parent_tool_use_id: parent, ...over } });
const say = (seq: number, text: string, parent: string | null = null): ShapedEvent =>
  ({ seq, message: { type: "assistant", message: { id: `m${seq}`, content: [{ type: "text", text }] }, parent_tool_use_id: parent } });
const sys = (seq: number, subtype: string, over: object): ShapedEvent => ({ seq, message: { type: "system", subtype, ...over } });
const inner = (e: ShapedEvent) => e.message as { message: { content: Array<Record<string, any>> }; tool_use_result?: unknown };

test("a thinking block loses its signature, and nothing else", () => {
  const signed: ShapedEvent = {
    seq: 1, at: "t",
    message: { type: "assistant", message: { id: "m", content: [{ type: "thinking", thinking: "t", signature: "s".repeat(500) }, { type: "text", text: "hi" }] } },
  };
  const shaped = shaper("detailed")(signed);
  expect(inner(shaped).message.content[0]).toEqual({ type: "thinking", thinking: "t" });
  expect(Object.hasOwn(inner(shaped).message.content[0]!, "signature")).toBe(false);
  expect(inner(shaped).message.content[1]).toBe(inner(signed).message.content[1]);
  expect(shaped.at).toBe("t");
  expect(shaped.cut).toBeUndefined();
  // The logged event is untouched.
  expect(inner(signed).message.content[0]!.signature).toHaveLength(500);
  const plain = say(2, "hello");
  expect(shaper("detailed")(plain)).toBe(plain);
  const asLogged = shaper(undefined);
  for (const e of [signed, plain, call(3, "t", "Bash", { command: "x".repeat(1000) })]) expect(asLogged(e)).toBe(e);
});

test("an event for a view has none of the fields no view reads", () => {
  const assistant: ShapedEvent = {
    seq: 1,
    message: {
      type: "assistant", session_id: "s", request_id: "r", timestamp: "t", wire_tool_inputs: [{ x: 1 }], uuid: "u",
      parent_tool_use_id: null, message: { id: "m", content: [{ type: "text", text: "hi" }], usage: { input_tokens: 1 } },
    },
  };
  const lean = detailed(assistant).message as Record<string, unknown>;
  expect(Object.keys(lean).sort()).toEqual(["message", "parent_tool_use_id", "type", "uuid"]);
  expect(lean.message).toEqual({ id: "m", content: [{ type: "text", text: "hi" }] });
  expect((lean.message as { content: unknown }).content).toBe(inner(assistant).message.content);
  // The logged event is untouched.
  expect(Object.hasOwn(assistant.message as object, "session_id")).toBe(true);
  expect(Object.hasOwn(inner(assistant).message, "usage")).toBe(true);

  const result: ShapedEvent = {
    seq: 2,
    message: {
      type: "result", subtype: "success", session_id: "s", modelUsage: {}, usage: {}, model_usage_since_last_result: {},
      subagent_stats: {}, num_turns: 3, duration_ms: 1000, total_cost_usd: 0.5, result: "done",
    },
  };
  expect(detailed(result).message).toEqual({ type: "result", subtype: "success", num_turns: 3, duration_ms: 1000, total_cost_usd: 0.5, result: "done" });

  const init: ShapedEvent = {
    seq: 3,
    message: {
      type: "system", subtype: "init", session_id: "s", slash_commands: [], skills: [], plugins: [], capabilities: {}, tools: [],
      agents: [], memory_paths: [], terminal_slash_commands: [], mcp_servers: [], cwd: "/w", model: "m",
    },
  };
  expect(detailed(init).message).toEqual({ type: "system", subtype: "init", cwd: "/w", model: "m" });

  const user: ShapedEvent = { seq: 4, message: { type: "user", session_id: "s", tool_result_meta: {}, message: { role: "user", content: "hi" }, uuid: "u" } };
  expect(detailed(user).message).toEqual({ type: "user", message: { role: "user", content: "hi" }, uuid: "u" });

  for (const plain of [say(5, "hello"), answer(6, "t", "ok"), sys(7, "init", { cwd: "/w" }), { seq: 8, message: { type: "result", subtype: "success" } }]) {
    expect(detailed(plain)).toBe(plain);
  }
  // Compact leaves them out too, and does not mark an event for it.
  const compact = shaper("compact")(assistant);
  expect(compact.message).toEqual(detailed(assistant).message);
  expect(compact.cut).toBeUndefined();
  expect(shaper("detailed")(assistant).message).toEqual(detailed(assistant).message);
});

test("a message of another kind is given whole", () => {
  const others: ShapedEvent[] = [
    { seq: 1, message: { type: "system", subtype: "status", session_id: "s" } },
    { seq: 2, message: { type: "rate_limit_event", session_id: "s" } },
    { seq: 3, message: { type: "novel", session_id: "s", usage: {} } },
  ];
  const compact = shaper("compact");
  for (const e of others) {
    expect(detailed(e)).toBe(e);
    expect(compact(e)).toBe(e);
  }
});

test("Compact cuts a plain tool's input and output and marks the event", () => {
  const shape = shaper("compact");
  const read = shape(call(1, "tR", "Read", { file_path: "/a", note: "x".repeat(1000) }));
  expect(read.cut).toBe(true);
  const input = inner(read).message.content[0]!.input;
  expect(input.file_path).toBe("/a");
  expect(input.note).toHaveLength(CUT_CHARS);
  const result = shape(answer(2, "tR", [{ type: "text", text: "y".repeat(5000) }, { type: "image", source: {} }],
    { tool_use_result: { file: { content: "z".repeat(5000) } } }));
  expect(result.cut).toBe(true);
  const content = inner(result).message.content[0]!.content as Array<{ type: string; text: string }>;
  expect(content).toHaveLength(1);
  expect(content[0]!.text).toHaveLength(CUT_CHARS);
  expect(content.some((b) => b.type === "image")).toBe(false);
  expect(Object.hasOwn(result.message as object, "tool_use_result")).toBe(false);

  shape(call(3, "tB", "Bash", { command: "cat big" }));
  const text = shape(answer(4, "tB", "y".repeat(5000)));
  expect(text.cut).toBe(true);
  expect(inner(text).message.content[0]!.content).toBe("y".repeat(CUT_CHARS));

  shape(call(5, "tA", "Agent", { description: "look", prompt: "p".repeat(1000) }));
  const agent = shape(answer(6, "tA", "done", { tool_use_result: { agentId: "a1", content: "c".repeat(900) } }));
  expect(agent.cut).toBe(true);
  expect(inner(agent).tool_use_result).toEqual({ agentId: "a1" });
});

test("a tool Compact shows stays whole", () => {
  const shape = shaper("compact");
  for (const [i, name] of ["AskUserQuestion", "SubagentHandback", "SendMessage", "Skill", "mcp__x__y"].entries()) {
    const c = call(i * 2 + 1, `t${i}`, name, { message: "m".repeat(1000) });
    const r = answer(i * 2 + 2, `t${i}`, [{ type: "text", text: "r".repeat(5000) }]);
    const [sc, sr] = [shape(c), shape(r)];
    expect(sc).toBe(c);
    expect(sr).toBe(r);
    expect(sc.cut).toBeUndefined();
    expect(sr.cut).toBeUndefined();
  }
});

test("a result whose call was never seen stays whole", () => {
  const result = answer(9, "tB", "y".repeat(5000), { tool_use_result: { stdout: "y".repeat(5000) } });
  expect(shaper("compact")(result)).toBe(result);
});

test("an event the cutting does not change is not marked", () => {
  const shape = shaper("compact");
  const c = call(1, "tB", "Bash", { command: "ls" });
  const r = answer(2, "tB", [{ type: "text", text: "ok" }]);
  expect(shape(c).cut).toBeUndefined();
  expect(shape(r).cut).toBeUndefined();
  expect(shape(c)).toBe(c);
  expect(shape(r)).toBe(r);
});

/** A run's steps as their call ids: what a run's rows show is not Compact's until the run is opened. */
function strip(items: ShownItem[]): unknown[] {
  return items.map((item) => item.kind === "run" ? { kind: "run", steps: item.steps.map((s) => s.toolUseId) } : item);
}

/** A log with a call and its result for every tool in `CUT_TOOLS`, and the calls and messages Compact shows. */
function writtenLog(): ShapedEvent[] {
  const long = (c: string, n = 1000) => c.repeat(n);
  const hunk = { oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: [`-${long("o", 500)}`, `+${long("n", 500)}`] };
  const events: ShapedEvent[] = [];
  const push = (make: (seq: number) => ShapedEvent) => events.push(make(events.length + 1));
  push((s) => ({ seq: s, message: { type: "meddle", subtype: "turn_started", at: "", resume: false } }));
  push((s) => ({ seq: s, message: { type: "user", message: { role: "user", content: "Do it all" }, parent_tool_use_id: null } }));
  push((s) => ({ seq: s, message: { type: "assistant", message: { id: "think", content: [{ type: "thinking", thinking: "plan", signature: long("s") }] }, parent_tool_use_id: null } }));
  for (const name of CUT_TOOLS) {
    if (name === "Agent" || name === "Task") continue;
    const id = `t${name}`;
    const input: Record<string, unknown> = { file_path: `/w/${long("f", 400)}`, pattern: long("p"), command: long("c"), content: long("w"),
      old_string: long("o"), new_string: long("n"), url: `https://${long("u", 400)}`, query: long("q"), description: long("d", 400) };
    if (name === "Bash") delete input.description;
    push((s) => call(s, id, name, input));
    push((s) => answer(s, id, [{ type: "text", text: long("r", 5000) }, { type: "image", source: { data: long("i") } }],
      { tool_use_result: { structuredPatch: [hunk], originalFile: long("z", 5000), stdout: long("o", 5000) } }));
  }
  push((s) => say(s, "Now the rest"));
  // A question, a denial, a message and a skill: Compact shows each.
  push((s) => ({ seq: s, message: { type: "assistant", message: { id: `m${s}`, content: [{ type: "tool_use", id: "tQ", name: "AskUserQuestion",
    input: { questions: [{ question: long("Q", 400), header: "h", options: [{ label: long("L", 400) }], multiSelect: false }] } }] }, parent_tool_use_id: null } }));
  push((s) => answer(s, "tQ", long("a", 5000)));
  push((s) => call(s, "tD", "Bash", { command: `rm ${long("x", 400)}` }));
  push((s) => sys(s, "permission_denied", { tool_name: "Bash", tool_use_id: "tD", decision_reason: long("why", 200), decision_reason_type: "classifier" }));
  push((s) => answer(s, "tD", "Permission denied", { tool_use_result: "Error: denied" }));
  push((s) => call(s, "tM", "SendMessage", { to: "cccccccccccc", summary: "ask", message: long("m") }));
  push((s) => answer(s, "tM", [{ type: "text", text: '{"success":true,"message":"Sent."}' }]));
  push((s) => call(s, "tS", "Skill", { skill: "brainstorming" }));
  push((s) => answer(s, "tS", "Launching skill: brainstorming", { tool_use_result: { success: true, commandName: "brainstorming" } }));
  push((s) => ({ seq: s, message: { type: "user", message: { role: "user", content: [{ type: "text", text: long("k", 3000) }] }, parent_tool_use_id: null, isSynthetic: true } }));
  push((s) => say(s, "Then the agents"));
  // An agent (and an older Claude Code's `Task`) whose reports are its hand-backs, its own calls cut beneath it.
  for (const name of ["Agent", "Task"]) {
    const id = `t${name}`;
    push((s) => call(s, id, name, { description: long("D", 400), prompt: long("P"), run_in_background: true }));
    push((s) => sys(s, "task_started", { task_id: `a${name}`, tool_use_id: id, task_type: "local_agent", is_backgrounded: true, description: "x" }));
    push((s) => answer(s, id, "Async agent launched successfully.", { tool_use_result: { agentId: `a${name}`, prompt: long("P") } }));
    push((s) => call(s, `${id}r`, "Read", { file_path: `/w/${long("f", 400)}` }, id));
    push((s) => answer(s, `${id}r`, long("r", 5000), { tool_use_result: { file: { content: long("r", 5000) } } }, id));
    push((s) => call(s, `${id}h`, "SubagentHandback", { message: long("R", 3000) }, id));
    push((s) => answer(s, `${id}h`, "Report delivered to your caller.", {}, id));
    push((s) => sys(s, "task_notification", { task_id: `a${name}`, tool_use_id: id, status: "completed", summary: "done" }));
  }
  // A follow-up to the agent, which resumes it.
  push((s) => call(s, "tF", "SendMessage", { to: "aAgent", summary: "more", message: long("F") }));
  push((s) => answer(s, "tF", "Resuming agent aAgent"));
  push((s) => sys(s, "task_started", { task_id: "aAgent", tool_use_id: "tF", task_type: "local_agent", prompt: "more" }));
  push((s) => call(s, "tAgenth2", "SubagentHandback", { message: long("S", 3000) }, "tAgent"));
  // A background command with a long command, its start and its notice after other lines.
  const script = `python3 - <<'EOF'\n${long("print(1)\n", 100)}EOF`;
  push((s) => call(s, "tG", "Bash", { command: script, run_in_background: true, description: long("g", 400) }));
  push((s) => sys(s, "task_started", { task_id: "c1", tool_use_id: "tG", task_type: "local_bash", is_backgrounded: true }));
  push((s) => answer(s, "tG", `Command running in background with ID: c1 ${long("b", 500)}`, { tool_use_result: { stdout: long("b", 500), backgroundTaskId: "c1" } }));
  push((s) => say(s, "Waiting"));
  push((s) => sys(s, "task_notification", { task_id: "c1", tool_use_id: "tG", status: "completed", summary: `${script} completed (exit code 0)` }));
  push((s) => ({ seq: s, message: { type: "result", subtype: "success", num_turns: 3, duration_ms: 1000 } }));
  return events;
}

/** The SDK messages a recording sent, as a log. */
async function fixtureLog(file: string): Promise<ShapedEvent[]> {
  const lines = (await Bun.file(file).text()).trim().split("\n");
  return lines
    .map((l) => JSON.parse(l) as { dir: string; line: string })
    .filter((e) => e.dir === "out")
    .map((e) => JSON.parse(e.line) as { type?: unknown })
    .filter((m) => typeof m.type === "string")
    .map((message, i) => ({ seq: i + 1, message }));
}

/**
 * `events` with every field of `UNREAD` on each message of its kind (and a `session_id` on every message, as Claude
 * Code sends it), a value of its own where the log has none, then a message of a kind the thread does not know and a
 * `system` one of a subtype it does not know. A log's own values stand, so a field a view reads is read as recorded.
 */
function withUnread(events: ShapedEvent[]): ShapedEvent[] {
  const fill = (fields: readonly string[]) => Object.fromEntries(fields.map((f) => [f, `${f} ${"x".repeat(50)}`]));
  const next = events.map((e) => {
    const m = e.message as Record<string, unknown>;
    const fields = m.type === "assistant" ? UNREAD.assistant : m.type === "user" ? UNREAD.user : m.type === "result" ? UNREAD.result
      : m.type === "system" && m.subtype === "init" ? UNREAD.init : [];
    const message: Record<string, unknown> = { session_id: "s", ...fill(fields), ...m };
    if (m.type === "assistant" && m.message !== null && typeof m.message === "object") {
      message.message = { ...fill(UNREAD.assistantMessage), ...(m.message as object) };
    }
    return { ...e, message };
  });
  const seq = (next.at(-1)?.seq ?? 0) + 1;
  next.push({ seq, message: { type: "novel", session_id: "s", usage: { input_tokens: 1 }, timestamp: "t" } });
  next.push({ seq: seq + 1, message: { type: "system", subtype: "novel", session_id: "s", tools: ["Bash"], skills: [] } });
  return next;
}

/** The written log and every recorded one, as `withUnread` makes them. */
async function guardLogs(): Promise<Array<[string, ShapedEvent[]]>> {
  const dir = `${import.meta.dir}/fixtures`;
  const logs: Array<[string, ShapedEvent[]]> = [["written", withUnread(writtenLog())]];
  for (const name of (await readdir(dir)).filter((n) => n.endsWith(".jsonl")).sort()) logs.push([name, withUnread(await fixtureLog(`${dir}/${name}`))]);
  expect(logs.length).toBeGreaterThan(1);
  return logs;
}

test("Detailed's thread is the same from shaped events as from logged ones", async () => {
  for (const [name, events] of await guardLogs()) {
    const shaped = events.map(shaper("detailed"));
    expect(shaped.some((e, i) => e !== events[i])).toBe(true);
    expect({ name, thread: foldSteps(buildThread(shaped)) }).toEqual({ name, thread: foldSteps(buildThread(events)) });
    // The thread's paths are shown relative to the session's directory, which its `init` says.
    expect({ name, cwd: cwdOf(shaped) }).toEqual({ name, cwd: cwdOf(events) });
  }
});

test("Raw's thread is the same from shaped events as from logged ones", async () => {
  for (const [name, events] of await guardLogs()) {
    const shaped = events.map(shaper("detailed"));
    const thread = foldSteps(buildThread(events), true);
    expect({ name, thread: foldSteps(buildThread(shaped), true) }).toEqual({ name, thread });
    // The messages it does not know are there, whole.
    expect(thread.some((i) => i.kind === "unknown" && (i.raw as { type?: unknown }).type === "novel")).toBe(true);
  }
});

test("Compact's thread is the same from cut events as from whole ones", async () => {
  for (const [name, events] of await guardLogs()) {
    const shape = shaper("compact");
    const cutEvents = events.map(shape);
    const compact = (es: ShapedEvent[]) => strip(compactSteps(buildThread(es)));
    expect({ name, thread: compact(cutEvents) }).toEqual({ name, thread: compact(events) });
  }
  // The written log is cut where it should be: every listed tool's call and result, and the agents' own calls.
  const events = writtenLog();
  const shape = shaper("compact");
  const cutIds = new Set(events.map(shape).filter((e) => e.cut === true).flatMap((e) => {
    const m = e.message as { type: string; message: { content: Array<{ id?: string; tool_use_id?: string }> } };
    return m.message.content.map((b) => b.id ?? b.tool_use_id ?? "");
  }));
  for (const name of CUT_TOOLS) expect(cutIds.has(`t${name}`)).toBe(true);
  for (const id of ["tAgentr", "tTaskr", "tG"]) expect(cutIds.has(id)).toBe(true);
  for (const id of ["tQ", "tM", "tS", "tF", "tAgenth"]) expect(cutIds.has(id)).toBe(false);
  // The thread built from them is not trivially empty: its statuses, reports and runs are all there.
  const kinds = compactSteps(buildThread(events.map(shaper("compact")))).map((i) => i.kind);
  for (const kind of ["user", "assistant", "run", "question", "denied", "report", "status"] as const) expect(kinds).toContain(kind);
});
