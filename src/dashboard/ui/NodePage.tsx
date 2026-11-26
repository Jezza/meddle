// One node of the pool: red lines for what stops it working, its versions and resources side by side, then its tasks.
// While it is reachable, from its node object; otherwise the same layout with what the roster knows of it.
import type { Host, Ref } from "@earendil-works/chord";
import type { ComponentChildren } from "preact";
import { NodeObject, ScopeHeadsObject } from "../../state/contracts";
import { shortId } from "../../pool/ids";
import { type Hosts, useObject, useValue } from "./hooks";
import { nodeDot, PaneHead, type PoolNode, type PoolRef, StateDot, Unavailable } from "./common";
import { diskMeters, loadMeter, mb, memoryMeter, taskRows } from "./node-model";
import { unknownVersion } from "./pool-model";
import { hashOf } from "./routes";
import { nodeLineText, waitsOnYou } from "./sidebar-model";
import type { PoolIndex } from "./sources";
import { buildAlert, type UpdateView } from "./update-model";
import { syncRows } from "./sync-model";
import { UsageMeter } from "./Usage";

type NodeRef = Ref<typeof NodeObject>;
type IndexTask = PoolIndex["tasks"][number];
type Build = UpdateView["nodes"][number] | undefined;

export function NodePage({ hosts, pool, index, nodeId, update }: {
  hosts: Hosts; pool: PoolRef; index: PoolIndex; nodeId: string; update: UpdateView | null;
}) {
  const nodes = useValue(pool.nodes);
  const build = update?.nodes.find((n) => n.node === nodeId);
  const alert = buildAlert(build, update?.poolBuild ?? null);
  const selfId = useValue(pool.self);
  const row = nodes.find((n) => n.nodeId === nodeId);
  const selfRow = nodes.find((n) => n.nodeId === selfId);
  if (row === undefined) return <><PaneHead><strong>Node</strong></PaneHead><p class="pane-note error">Node {shortId(nodeId)} is not in this pool.</p></>;
  const host = row.status === "member" && (row.online || nodeId === selfId) ? hosts.for(nodeId) : undefined;
  const tasks = index.tasks.filter((t) => t.nodeId === nodeId && !t.archived);
  const known = { row, selfRow, build, tasks, nodes };
  return (
    <>
      <PaneHead>
        <span class={nodeDot(row, alert, selfRow?.links[nodeId]?.relay === true)} title={alert ?? undefined} />
        <strong>{row.hostname}</strong>
        <span class="muted id" title={row.nodeId}>{shortId(row.nodeId)}</span>
        <span class="muted">{row.status === "removed" ? "removed from the pool" : nodeLineText(row, null, Date.now())}{nodeId === selfId && " · this node"}</span>
      </PaneHead>
      <div class="page">
        {row.status === "removed" && <p class="muted">Removed from the pool.</p>}
        {alert !== null && <p class="error">{alert}</p>}
        {row.status === "member" && row.online && host === undefined && <Unavailable status={hosts.status(nodeId)} />}
        {host === undefined ? <Summary {...known} /> : <Live host={host} {...known} />}
      </div>
    </>
  );
}

type Known = { row: PoolNode; selfRow: PoolNode | undefined; build: Build; tasks: IndexTask[]; nodes: readonly PoolNode[] };

/** What the roster knows about a node that is offline (or whose objects are still loading). */
function Summary({ row, selfRow, build, tasks }: Known) {
  return (
    <>
      <div class="node-groups">
        <Versions version={row.version} claudeCodeVersion={row.claudeCodeVersion} selfRow={selfRow} build={build} />
      </div>
      <Tasks
        row={row} count={tasks.length > 0 ? tasks.length : row.taskCount} taskRoot={null}
        problem={row.hostsTasks || row.status === "removed" ? null : "Can't host tasks"} tasks={tasks} rss={null}
      />
    </>
  );
}

function Live({ host, ...known }: Known & { host: Host }) {
  const node = useObject(host, NodeObject, {});
  if (node.ref === undefined) {
    return <>{node.error === undefined ? <p class="muted">Connecting…</p> : <p class="error">{node.error}</p>}<Summary {...known} /></>;
  }
  return <LiveLoaded node={node.ref} host={host} {...known} />;
}

function LiveLoaded({ node, host, row, selfRow, build, tasks, nodes }: Known & { node: NodeRef; host: Host }) {
  const version = useValue(node.version);
  const claudeCodeVersion = useValue(node.claudeCodeVersion);
  const token = useValue(node.token);
  const metrics = useValue(node.metrics);
  const hostsTasks = useValue(node.hostsTasks);
  const hostingProblem = useValue(node.hostingProblem);
  const taskRoot = useValue(node.taskRoot);
  return (
    <>
      {!token.present && <p class="error">No usable token: turns cannot run.</p>}
      <div class="node-groups">
        <Versions version={version} claudeCodeVersion={claudeCodeVersion} selfRow={selfRow} build={build} sync={<Sync host={host} nodes={nodes} />} />
        <Resources metrics={metrics} />
      </div>
      <Tasks
        row={row} count={tasks.length} taskRoot={taskRoot}
        problem={hostsTasks ? null : `Can't host tasks: ${hostingProblem ?? "its task root is not usable"}`}
        tasks={tasks} rss={metrics?.tasks ?? null}
      />
    </>
  );
}

function Versions({ version, claudeCodeVersion, selfRow, build, sync }: {
  version: string; claudeCodeVersion: string; selfRow: PoolNode | undefined; build: Build; sync?: ComponentChildren;
}) {
  return (
    <section>
      <h3>Versions</h3>
      <dl>
        <dt>meddle</dt><dd><Version value={version} self={selfRow?.version} /></dd>
        <dt>Claude Code</dt><dd><Version value={claudeCodeVersion} self={selfRow?.claudeCodeVersion} /></dd>
        {build !== undefined && (
          <><dt>Build</dt><dd><code>{build.build}</code> <span class="muted">{build.platform} · {build.step ?? build.state}</span></dd></>
        )}
        {sync}
      </dl>
    </section>
  );
}

function Resources({ metrics }: { metrics: Ref<typeof NodeObject>["metrics"]["value"] }) {
  if (metrics === null) {
    return <section><h3>Resources</h3><p class="muted">no sample yet</p></section>;
  }
  const disks = diskMeters(metrics);
  return (
    <section>
      <h3>Resources <span class="muted">{new Date(metrics.at).toLocaleTimeString()}</span></h3>
      <dl>
        <dt>Load</dt><dd><UsageMeter meter={loadMeter(metrics)} /></dd>
        <dt>Memory</dt><dd><UsageMeter meter={memoryMeter(metrics)} /></dd>
        {disks === null ? <><dt>Disk free</dt><dd>{mb(metrics.diskFreeKb)}</dd></> : disks.length > 0 && (
          <>
            <dt>Disk</dt>
            <dd>{disks.map((d) => <div key={d.label} class="node-disk"><UsageMeter meter={d.meter} /><span class="muted">{d.label}</span></div>)}</dd>
          </>
        )}
        <dt>Service</dt><dd>{mb(metrics.serviceRssKb)} RSS, event loop lag {metrics.eventLoopLagMs.toFixed(1)} ms</dd>
      </dl>
    </section>
  );
}

/** The node's tasks: where they live, how many run, why it takes none, and the list with each one's memory. */
function Tasks({ row, count, taskRoot, problem, tasks, rss }: {
  row: PoolNode; count: number; taskRoot: string | null; problem: string | null; tasks: IndexTask[];
  rss: Record<string, { totalRssKb: number }> | null;
}) {
  return (
    <>
      <h3>Tasks <span class="muted">{count}</span></h3>
      <dl>
        {taskRoot !== null && <><dt>Task root</dt><dd>{taskRoot}</dd></>}
        <dt>Running</dt><dd>{row.running}{row.limit > 0 && ` of at most ${row.limit}`}</dd>
      </dl>
      {problem !== null && <p class="error">{problem}</p>}
      {tasks.length === 0 ? <p class="muted">{row.online ? "No tasks." : `${row.taskCount} tasks, not reachable while it is offline.`}</p> : (
        <table class="node-tasks">
          <thead><tr><th>Task</th><th>Project</th>{rss !== null && <th class="num">Memory</th>}</tr></thead>
          <tbody>
            {taskRows(tasks, rss).map(({ task: t, memory }) => (
              <tr key={t.id}>
                <td>
                  <StateDot state={t.state} waiting={waitsOnYou(t)} />{" "}
                  <a href={hashOf({ name: "task", nodeId: t.nodeId, id: t.id })}>{t.title}</a>
                </td>
                <td class="muted">{t.projects.map((p) => p.name).join(", ") || "no project"}</td>
                {rss !== null && <td class="num">{memory}</td>}
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}

/** The node's synced scopes that are not in step with the pool (nothing when all are), as rows of the Versions list. */
function Sync({ host, nodes }: { host: Host; nodes: readonly PoolNode[] }) {
  const heads = useObject(host, ScopeHeadsObject, {});
  if (heads.ref === undefined || heads.ref.variant !== "default") return null;
  return <SyncLoaded scopes={heads.ref.scopes} nodes={nodes} />;
}

function SyncLoaded({ scopes, nodes }: { scopes: Extract<Ref<typeof ScopeHeadsObject>, { variant: "default" }>["scopes"]; nodes: readonly PoolNode[] }) {
  const list = useValue(scopes);
  const projects = nodes.flatMap((n) => n.projects);
  const rows = syncRows(list, (id) => nodes.find((n) => n.nodeId === id)?.hostname ?? shortId(id), (id) => projects.find((p) => p.id === id)?.name ?? null);
  return <>{rows.flatMap((r) => [<dt key={`t:${r.label}`}>{r.label}</dt>, <dd key={`d:${r.label}`}>{r.text}</dd>])}</>;
}

/** A version, flagged when it is not this node's. */
function Version({ value, self }: { value: string; self: string | undefined }) {
  if (unknownVersion(value)) return <span class="muted">unknown</span>;
  const differs = self !== undefined && !unknownVersion(self) && value !== self;
  return differs ? <span class="flag" title={`this node runs ${self}`}>{value} (differs)</span> : <span>{value}</span>;
}
