// test/links-model.test.ts — the Links page's grid: one cell per pair of members, its tooltip, and who is behind.
import { test, expect } from "bun:test";
import { linkGrid, type LinkNode } from "../src/dashboard/ui/links-model";

const NOW = Date.parse("2026-11-26T12:00:00.000Z");
const at = (msAgo: number) => new Date(NOW - msAgo).toISOString();
const up = (rttMs: number | null, relay = false, behindSince: string | null = null, closed: string | null = null) => ({ relay, rttMs, behindSince, closed });

function node(hostname: string, links: LinkNode["links"], online = true, lastSeenAt: string | null = null): LinkNode {
  return { nodeId: hostname.padEnd(64, "0"), hostname, online, gone: false, lastSeenAt, links };
}

const id = (n: string) => n.padEnd(64, "0");

test("the grid has a row for each member but the last and a column for each but the first, last first", () => {
  const nodes = [node("a", {}), node("b", {}), node("c", {}), node("d", {})];
  const grid = linkGrid(nodes, NOW);
  expect(grid.rows.map((n) => n.hostname)).toEqual(["a", "b", "c"]);
  expect(grid.cols.map((n) => n.hostname)).toEqual(["d", "c", "b"]);
  // Each pair once: a row's cells up to its own column are dashes.
  expect(grid.cells.map((row) => row.map((c) => c.kind))).toEqual([
    ["off", "off", "off"],
    ["off", "off", "self"],
    ["off", "self", "self"],
  ]);
});

test("a pair's cell has its path and round trip, from either side's report, and says so in its tooltip", () => {
  const a = node("a", { [id("b")]: up(2.4), [id("c")]: up(84.2, true) });
  const b = node("b", {});
  const c = node("c", { [id("b")]: up(12) });
  const grid = linkGrid([a, b, c], NOW);
  // Columns: c, b. Row a: a↔c, a↔b; row b: b↔c, then itself.
  expect(grid.cells[0]).toEqual([
    { kind: "up", relay: true, rttMs: 84, behind: false, tip: "a ↔ c\nrelay · 84 ms" },
    { kind: "up", relay: false, rttMs: 2, behind: false, tip: "a ↔ b\ndirect · 2 ms" },
  ]);
  expect(grid.cells[1]![0]).toEqual({ kind: "up", relay: false, rttMs: 12, behind: false, tip: "b ↔ c\ndirect · 12 ms" });
  expect(grid.behind).toEqual(new Set());
});

test("a side that has had no update over its link marks the cell and its name, and the tooltip says who and why", () => {
  const a = node("a", { [id("b")]: up(25) });
  const b = node("b", { [id("a")]: up(25, false, at(9 * 3600_000), "ping timeout") });
  const grid = linkGrid([a, b], NOW);
  expect(grid.cells[0]![0]).toEqual({ kind: "up", relay: false, rttMs: 25, behind: true, tip: "a ↔ b\ndirect · 25 ms\nb behind 9h · ping timeout" });
  expect(grid.behind).toEqual(new Set([id("b")]));
});

test("a pair with an offline member is grey, its tooltip the member's state; one neither side reports is not connected", () => {
  const a = node("a", { [id("b")]: up(5) });
  const b = node("b", {});
  const gone = node("g", { [id("a")]: up(9) }, false, at(3 * 3600_000));
  const grid = linkGrid([a, b, gone], NOW);
  // Columns: g, b. An offline node's own reports are stale and not used.
  expect(grid.cells[0]![0]).toEqual({ kind: "off", tip: "g offline 3h" });
  expect(grid.cells[1]![0]).toEqual({ kind: "off", tip: "g offline 3h" });
  const apart = linkGrid([node("a", {}), node("b", {})], NOW);
  expect(apart.cells[0]![0]).toEqual({ kind: "off", tip: "a ↔ b\nnot connected" });
});

test("a link with no round trip measured yet shows its path alone", () => {
  const grid = linkGrid([node("a", { [id("b")]: up(null, true) }), node("b", {})], NOW);
  expect(grid.cells[0]![0]).toEqual({ kind: "up", relay: true, rttMs: null, behind: false, tip: "a ↔ b\nrelay" });
});
