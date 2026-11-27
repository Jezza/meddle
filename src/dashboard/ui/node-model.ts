// The node page's meters and task rows: load, memory and each disk meddle writes to, and the node's tasks with their
// memory, from the node's latest metrics sample.
import type { Disk } from "../../metrics";
import { levelOf, type Meter } from "./usage-model";

/** A size in KB as MiB, or GiB from 1 GiB. */
export function mb(kb: number): string {
  return kb >= 1024 * 1024 ? `${(kb / 1024 / 1024).toFixed(1)} GiB` : `${(kb / 1024).toFixed(0)} MiB`;
}

/** A meter of a share `fraction` (NaN: no whole to measure against, so no bar), clamped to 0–1. */
function meter(fraction: number, text: string): Meter {
  const f = Number.isNaN(fraction) ? NaN : Math.min(1, Math.max(0, fraction));
  return { label: "", fraction: f, text, level: Number.isNaN(f) ? "ok" : levelOf(f), faded: false, title: text, note: null };
}

/** The 1-minute load over the cores: `1.47 of 20 cores`. */
export function loadMeter(m: { load1: number; cores: number }): Meter {
  return meter(m.cores > 0 ? m.load1 / m.cores : NaN, `${m.load1.toFixed(2)} of ${m.cores} cores`);
}

/** The memory in use over the total: `10.8 GiB free of 30.9 GiB`. */
export function memoryMeter(m: { memAvailableKb: number; memTotalKb: number }): Meter {
  const fraction = m.memTotalKb > 0 ? 1 - m.memAvailableKb / m.memTotalKb : NaN;
  return meter(fraction, `${mb(m.memAvailableKb)} free of ${mb(m.memTotalKb)}`);
}

/**
 * Each disk meddle writes to, labelled `task root` when it holds the task root, else `data dir`, with its space in use;
 * null for a sample without disks (a node of an older meddle).
 */
export function diskMeters(m: { disks?: Disk[] }): { label: "task root" | "data dir"; meter: Meter }[] | null {
  if (m.disks === undefined) return null;
  return m.disks.map((d) => ({
    label: d.holds.includes("tasks") ? "task root" : "data dir",
    meter: meter(d.totalKb > 0 ? 1 - d.freeKb / d.totalKb : NaN, `${mb(d.freeKb)} free of ${mb(d.totalKb)}`),
  }));
}

/** The tasks, running and waiting ones first, each with its processes' memory (`—` with none). */
export function taskRows<T extends { id: string; state: string }>(
  tasks: readonly T[],
  rss: Record<string, { totalRssKb: number }> | null,
): { task: T; memory: string }[] {
  const busy = (t: T) => t.state === "running" || t.state === "waiting";
  return [...tasks.filter(busy), ...tasks.filter((t) => !busy(t))].map((task) => {
    const kb = rss?.[task.id]?.totalRssKb;
    return { task, memory: kb === undefined ? "—" : mb(kb) };
  });
}
