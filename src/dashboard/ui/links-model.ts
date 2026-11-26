// The Links page's grid without a DOM: one cell per pair of members, each pair once, with its tooltip. Pure.
import type { PeerLink } from "../../pool/store";
import { ago, nodeLineText } from "./sidebar-model";

/** A member as the grid reads it: its state here, and its link with each peer, as it last reported them. */
export type LinkNode = {
  nodeId: string; hostname: string; online: boolean; gone: boolean; lastSeenAt: string | null;
  links: Readonly<Record<string, PeerLink>>;
};

/**
 * One cell: `self` for a node against itself or the half of the grid that repeats the other (a dash), `off` for a pair
 * with no link (a member offline, or the two not connected), `up` for a link, `behind` when either side has had
 * nothing from the other's pool. `tip` is the cell's tooltip.
 */
export type LinkCell =
  | { kind: "self" }
  | { kind: "off"; tip: string }
  | { kind: "up"; relay: boolean; rttMs: number | null; behind: boolean; tip: string };

/**
 * The grid of `nodes` (in the sidebar's order): a row for each but the last, a column for each but the first, last
 * first, so each pair has one cell, above the diagonal. A link is read from either side's report, an offline member's
 * reports (stale) never. `behind`: the ids of the nodes behind on any link, whose names the grid marks too.
 */
export function linkGrid(nodes: readonly LinkNode[], now: number): {
  rows: LinkNode[]; cols: LinkNode[]; cells: LinkCell[][]; behind: Set<string>;
} {
  const rows = nodes.slice(0, -1);
  const cols = nodes.slice(1).reverse();
  const behind = new Set<string>();
  const cells = rows.map((a, i) => cols.map((b): LinkCell => {
    if (nodes.indexOf(b) <= i) return { kind: "self" };
    const away = [a, b].find((n) => !n.online);
    if (away !== undefined) return { kind: "off", tip: `${away.hostname} ${nodeLineText({ ...away, running: 0 }, null, now)}` };
    const fromA = a.links[b.nodeId];
    const fromB = b.links[a.nodeId];
    const pair = `${a.hostname} ↔ ${b.hostname}`;
    if (fromA === undefined && fromB === undefined) return { kind: "off", tip: `${pair}\nnot connected` };
    const relay = fromA?.relay === true || fromB?.relay === true;
    const rtt = fromA?.rttMs ?? fromB?.rttMs ?? null;
    const rttMs = rtt === null ? null : Math.round(rtt);
    const lines = [pair, `${relay ? "relay" : "direct"}${rttMs === null ? "" : ` · ${rttMs} ms`}`];
    for (const [side, link] of [[a, fromA], [b, fromB]] as const) {
      if (link?.behindSince == null) continue;
      behind.add(side.nodeId);
      lines.push(`${side.hostname} behind ${ago(now - Date.parse(link.behindSince))}${link.closed === null ? "" : ` · ${link.closed}`}`);
    }
    return { kind: "up", relay, rttMs, behind: lines.length > 2, tip: lines.join("\n") };
  }));
  return { rows, cols, cells, behind };
}
