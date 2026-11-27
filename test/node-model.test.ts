// test/node-model.test.ts
import { test, expect } from "bun:test";
import { diskMeters, loadMeter, memoryMeter, taskRows } from "../src/dashboard/ui/node-model";

const GiB = 1024 * 1024;

test("loadMeter is the load over the cores", () => {
  const m = loadMeter({ load1: 1.47, cores: 20 });
  expect(m.text).toBe("1.47 of 20 cores");
  expect(m.level).toBe("ok");
  expect(m.fraction).toBeCloseTo(0.0735);
  expect(loadMeter({ load1: 3.88, cores: 4 }).level).toBe("bad");
  expect(loadMeter({ load1: 9, cores: 4 }).fraction).toBe(1);
  const none = loadMeter({ load1: 0.5, cores: 0 });
  expect(Number.isNaN(none.fraction)).toBe(true);
  expect(none.level).toBe("ok");
});

test("memoryMeter is the memory used over the total", () => {
  const m = memoryMeter({ memAvailableKb: 1.1 * GiB, memTotalKb: 7.6 * GiB });
  expect(m.text).toBe("1.1 GiB free of 7.6 GiB");
  expect(m.level).toBe("warn");
  expect(Number.isNaN(memoryMeter({ memAvailableKb: 0, memTotalKb: 0 }).fraction)).toBe(true);
});

test("diskMeters labels a disk by the task root when it holds it, else the data dir", () => {
  expect(diskMeters({})).toBeNull();
  expect(diskMeters({ disks: [{ holds: ["data", "tasks"], freeKb: 158.2 * GiB, totalKb: 467 * GiB }] })!.map((d) => [d.label, d.meter.text]))
    .toEqual([["task root", "158.2 GiB free of 467.0 GiB"]]);
  const two = diskMeters({ disks: [{ holds: ["data"], freeKb: 212 * GiB, totalKb: 457 * GiB }, { holds: ["tasks"], freeKb: 120 * GiB, totalKb: 916 * GiB }] })!;
  expect(two.map((d) => [d.label, d.meter.level])).toEqual([["data dir", "ok"], ["task root", "warn"]]);
});

test("taskRows puts running and waiting tasks first, with each one's memory", () => {
  const tasks = [{ id: "a", state: "idle" }, { id: "b", state: "running" }, { id: "c", state: "idle" }, { id: "d", state: "waiting" }];
  const rows = taskRows(tasks, { b: { totalRssKb: 612 * 1024 }, d: { totalRssKb: 2 * GiB } });
  expect(rows.map((r) => [r.task.id, r.memory])).toEqual([["b", "612 MiB"], ["d", "2.0 GiB"], ["a", "—"], ["c", "—"]]);
  expect(taskRows(tasks, null).map((r) => r.memory)).toEqual(["—", "—", "—", "—"]);
});
