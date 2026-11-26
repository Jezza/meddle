// The pool's links: a grid of the members, each pair once, its cell the link's path and round trip as its nodes report
// them, amber while either side has had nothing from the other's pool; the details are the cell's tooltip.
import { useNow, useValue } from "./hooks";
import { nodeDot, PaneHead, type PoolRef } from "./common";
import { Glyph } from "./icons";
import { linkGrid, type LinkCell } from "./links-model";
import { hashOf } from "./routes";
import { orderedMembers } from "./sidebar-model";

export function LinksPage({ pool }: { pool: PoolRef }) {
  const nodes = useValue(pool.nodes);
  const selfId = useValue(pool.self);
  // Each node reports its links with its self refresh, every 15 s; the tooltips' durations follow.
  const now = useNow(15_000);
  const members = orderedMembers(nodes, selfId);
  const grid = linkGrid(members, now);
  const name = (n: { nodeId: string; hostname: string }) => (
    <a class={grid.behind.has(n.nodeId) ? "warn" : undefined} href={hashOf({ name: "node", nodeId: n.nodeId })}>{n.hostname}</a>
  );
  return (
    <>
      <PaneHead><strong><Glyph name="agent" cls="train-ico" /> Links</strong></PaneHead>
      <div class="page">
        {members.length < 2 ? <p class="muted">No other nodes.</p> : (
          <div class="links-scroll">
            <table class="links">
              <thead><tr><th class="muted">ms</th>{grid.cols.map((c) => <th key={c.nodeId}>{name(c)}</th>)}</tr></thead>
              <tbody>
                {grid.rows.map((r, i) => (
                  <tr key={r.nodeId}><th>{name(r)}</th>{grid.cells[i]!.map((c, k) => <Cell key={grid.cols[k]!.nodeId} cell={c} />)}</tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </>
  );
}

function Cell({ cell }: { cell: LinkCell }) {
  if (cell.kind === "self") return <td class="self">—</td>;
  if (cell.kind === "off") return <td title={cell.tip}><span class="dot off" /></td>;
  const dot = cell.behind ? `dot wait${cell.relay ? " relay" : ""}` : nodeDot({ online: true, running: 0 }, null, cell.relay);
  return <td class={cell.behind ? "warn" : undefined} title={cell.tip}><span class={dot} />{cell.rttMs ?? ""}</td>;
}
