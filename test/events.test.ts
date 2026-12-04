import { test, expect } from "bun:test";
import type { Attachment } from "../src/blobs/attachment";
import { promptEvent } from "../src/engine/session";
import { openDb } from "../src/store/db";
import {
  appendEvent, findCall, findResults, latestEventOfType, latestEventWithField, listEvents, listEventsAt, listEventsOfKinds, listEventsTail,
  listPromptAttachments,
} from "../src/store/events";
test("unknown message shapes are stored verbatim with sequence numbers", () => {
  const db = openDb(":memory:");
  expect(appendEvent(db, "t", { type: "assistant", uuid: "u1" })).toBe(1);
  expect(appendEvent(db, "t", { type: "something_new", payload: { x: 1 } })).toBe(2);
  expect(listEvents(db, "t").map(e => e.message)).toEqual([{ type: "assistant", uuid: "u1" }, { type: "something_new", payload: { x: 1 } }]);
  expect(listEvents(db, "t", { fromSeq: 2 }).length).toBe(1);
});

test("a message without a type is stored, and seq numbering is per task", () => {
  const db = openDb(":memory:");
  expect(appendEvent(db, "a", { foo: 1 })).toBe(1);
  expect(appendEvent(db, "b", { type: "system", subtype: "init" })).toBe(1);
  expect(appendEvent(db, "a", { type: "result" })).toBe(2);
  expect(listEvents(db, "a")).toEqual([
    { seq: 1, at: expect.any(String), message: { foo: 1 } },
    { seq: 2, at: expect.any(String), message: { type: "result" } },
  ]);
  expect(listEvents(db, "b")).toEqual([{ seq: 1, at: expect.any(String), message: { type: "system", subtype: "init" } }]);
  expect(listEvents(db, "a", { limit: 1 })).toEqual([{ seq: 1, at: expect.any(String), message: { foo: 1 } }]);
});

test("listEventsTail returns the newest events oldest first, before beforeSeq, without the excluded types", () => {
  const db = openDb(":memory:");
  for (const m of [{ type: "user" }, { type: "stream_event" }, { type: "assistant" }, { foo: 1 }, { type: "stream_event" }, { type: "result" }]) appendEvent(db, "t", m);
  appendEvent(db, "u", { type: "assistant" });
  expect(listEventsTail(db, "t", { limit: 2 }).map(e => e.seq)).toEqual([5, 6]);
  expect(listEventsTail(db, "t", { limit: 3, excludeTypes: ["stream_event"] })).toEqual([
    { seq: 3, at: expect.any(String), message: { type: "assistant" } },
    { seq: 4, at: expect.any(String), message: { foo: 1 } },
    { seq: 6, at: expect.any(String), message: { type: "result" } },
  ]);
  expect(listEventsTail(db, "t", { beforeSeq: 4, limit: 10, excludeTypes: ["stream_event"] }).map(e => e.seq)).toEqual([1, 3]);
  expect(listEventsTail(db, "t", { beforeSeq: 4, limit: 1, excludeTypes: ["stream_event", "assistant"] }).map(e => e.seq)).toEqual([1]);
  expect(listEventsTail(db, "t", { beforeSeq: 1, limit: 10 })).toEqual([]);
  expect(listEventsTail(db, "none", { limit: 10 })).toEqual([]);
});

test("latestEventOfType finds the task's newest event of a type, and of a subtype", () => {
  const db = openDb(":memory:");
  appendEvent(db, "t", { type: "system", subtype: "init", model: "a" });
  appendEvent(db, "t", { type: "system", subtype: "status", status: "compacting" });
  appendEvent(db, "t", { type: "system", subtype: "init", model: "b" });
  appendEvent(db, "t", { type: "system", subtype: "status", status: null });
  appendEvent(db, "u", { type: "system", subtype: "init", model: "c" });
  expect(latestEventOfType(db, "t", "system", "init")).toEqual({ seq: 3, at: expect.any(String), message: { type: "system", subtype: "init", model: "b" } });
  expect(latestEventOfType(db, "t", "system")?.seq).toBe(4);
  expect(latestEventOfType(db, "t", "result")).toBeNull();
});

test("latestEventWithField finds the newest event of a subtype whose JSON carries the field", () => {
  const db = openDb(":memory:");
  appendEvent(db, "t", { type: "system", subtype: "status", permissionMode: "plan" });
  appendEvent(db, "t", { type: "system", subtype: "status", status: "compacting" });
  appendEvent(db, "t", { type: "system", subtype: "status", permissionMode: null });
  appendEvent(db, "u", { type: "system", subtype: "status", permissionMode: "auto" });
  expect(latestEventWithField(db, "t", "system", "status", "permissionMode")?.seq).toBe(1);
  expect(latestEventWithField(db, "t", "system", "init", "permissionMode")).toBeNull();
});

test("openDb adds the tasks settings column to an older database, once", async () => {
  const { mkdtemp } = await import("node:fs/promises");
  const { Database } = await import("bun:sqlite");
  const file = `${await mkdtemp("/tmp/meddle-db-")}/old.sqlite`;
  const old = new Database(file, { create: true });
  old.exec("CREATE TABLE tasks (id TEXT PRIMARY KEY, title TEXT, state TEXT, session_id TEXT, manifest TEXT, started INTEGER NOT NULL DEFAULT 0, turns INTEGER NOT NULL DEFAULT 0, created_at TEXT, updated_at TEXT)");
  old.exec("INSERT INTO tasks (id, title, state) VALUES ('t', 'old', 'idle')");
  old.close();
  openDb(file).close();
  const db = openDb(file);
  expect(db.query<{ name: string }, []>("PRAGMA table_info(tasks)").all().filter(c => c.name === "settings")).toHaveLength(1);
  expect(db.query("SELECT title, settings FROM tasks").get()).toEqual({ title: "old", settings: null });
  db.close();
});

test("listEventsTail leaves out a type:subtype entry without dropping messages missing either", () => {
  const db = openDb(":memory:");
  for (const m of [{ type: "system", subtype: "thinking_tokens" }, { type: "system", subtype: "init" }, { type: "system" }, { foo: 1 }, { type: "tool_progress" }]) appendEvent(db, "t", m);
  expect(listEventsTail(db, "t", { limit: 10, excludeTypes: ["system:thinking_tokens", "tool_progress"] }).map(e => e.seq)).toEqual([2, 3, 4]);
});

const shot: Attachment = { hash: "a".repeat(64), name: "shot.png", type: "image/png", size: 7 };
const log: Attachment = { hash: "b".repeat(64), name: "server.log", type: "text/plain", size: 5 };

test("listPromptAttachments finds the refs of logged prompts", () => {
  const db = openDb(":memory:");
  appendEvent(db, "t", promptEvent({ text: "a", attachments: [shot] }));
  appendEvent(db, "t", promptEvent({ text: "b", attachments: [] }));
  appendEvent(db, "t", { type: "assistant", message: { content: [] } });
  expect(listPromptAttachments(db, "t")).toEqual([shot]);
});

test("listPromptAttachments lists the task's own prompts' valid refs oldest first, each as its four fields", () => {
  const db = openDb(":memory:");
  appendEvent(db, "u", promptEvent({ text: "another task", attachments: [shot] }));
  appendEvent(db, "t", promptEvent({ text: "a", attachments: [{ ...log, data: "AAAA" } as Attachment] }));
  appendEvent(db, "t", { type: "assistant", attachments: [shot] });
  appendEvent(db, "t", { type: "user", message: { content: "b" }, attachments: [{ ...shot, name: "../x" }, "junk", shot] });
  appendEvent(db, "t", { type: "user", message: { content: "c" }, attachments: "none" });
  expect(listPromptAttachments(db, "t")).toEqual([log, shot]);
  expect(listPromptAttachments(db, "none")).toEqual([]);
});

test("listEventsOfKinds returns only the task's events of those type:subtype kinds, oldest first", () => {
  const db = openDb(":memory:");
  for (const m of [
    { type: "system", subtype: "task_started" }, { type: "stream_event" }, { type: "meddle", subtype: "turn_started" },
    { type: "system", subtype: "init" }, { type: "system", subtype: "task_started" },
  ]) appendEvent(db, "t", m);
  appendEvent(db, "u", { type: "system", subtype: "task_started" });
  expect(listEventsOfKinds(db, "t", ["system:task_started", "meddle:turn_started"]).map((e) => e.seq)).toEqual([1, 3, 5]);
  expect(listEventsOfKinds(db, "t", [])).toEqual([]);
});

test("listEventsAt gives the events at those seqs in seq order, skipping a seq with none", () => {
  const db = openDb(":memory:");
  for (let i = 1; i <= 5; i++) appendEvent(db, "t", { type: "user", n: i });
  appendEvent(db, "u", { type: "user", n: 0 });
  expect(listEventsAt(db, "t", [4, 9, 2]).map((e) => [e.seq, (e.message as { n: number }).n])).toEqual([[2, 2], [4, 4]]);
  expect(listEventsAt(db, "t", [])).toEqual([]);
});

test("findCall finds the event holding the call, not one whose text merely mentions its id", () => {
  const db = openDb(":memory:");
  appendEvent(db, "t", { type: "assistant", message: { content: [{ type: "text", text: 'see "toolu_a"' }] } });
  appendEvent(db, "t", { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "toolu_a", content: "x" }] } });
  appendEvent(db, "t", { type: "assistant", message: { content: [{ type: "text", text: "go" }, { type: "tool_use", id: "toolu_a", name: "Bash", input: {} }] } });
  appendEvent(db, "u", { type: "assistant", message: { content: [{ type: "tool_use", id: "toolu_b", name: "Bash", input: {} }] } });
  expect(findCall(db, "t", "toolu_a")?.seq).toBe(3);
  expect(findCall(db, "t", "toolu_b")).toBeNull();
  expect(findCall(db, "t", "toolu_none")).toBeNull();
});

test("findResults finds the results of those calls after afterSeq only", () => {
  const db = openDb(":memory:");
  const result = (id: string) => ({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: "x" }] } });
  appendEvent(db, "t", result("toolu_a"));
  appendEvent(db, "t", { type: "assistant", message: { content: [{ type: "tool_use", id: "toolu_a", name: "Bash", input: {} }] } });
  appendEvent(db, "t", { type: "user", message: { content: [{ type: "text", text: 'about "toolu_a"' }] } });
  appendEvent(db, "t", result("toolu_a"));
  appendEvent(db, "t", result("toolu_c"));
  appendEvent(db, "t", result("toolu_b"));
  expect(findResults(db, "t", 2, ["toolu_a", "toolu_b"]).map((e) => e.seq)).toEqual([4, 6]);
  expect(findResults(db, "t", 0, ["toolu_a"]).map((e) => e.seq)).toEqual([1, 4]);
  expect(findResults(db, "t", 0, [])).toEqual([]);
});
