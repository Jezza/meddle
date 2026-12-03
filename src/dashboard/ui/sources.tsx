// Gathers what the sidebar lists from every online node: its `NodeObject` (metrics, notifications), each of its live
// tasks, and its archived ones only when asked (the sidebar's Archived section is open, or a project's page is),
// counted from their ids until then. The sources render nothing; they report up while their objects are reachable.
import type { Host, Readable, Ref } from "@earendil-works/chord";
import { useCallback, useEffect, useState } from "preact/hooks";
import { NodeObject, type ProjectObject, RemovedProjectsObject, TaskObject } from "../../state/contracts";
import { type Hosts, useObject, useValue } from "./hooks";
import type { PoolRef, TaskRef } from "./common";
import { archivedCount, type NodeTaskIds, type TaskEntry } from "./sidebar-model";

export type NodeRef = Ref<typeof NodeObject>;
export type ProjectRef = Ref<typeof ProjectObject>;
/** A listed task with the reference to act on it. */
export type ListedTask = TaskEntry & { ref: TaskRef };

export type PoolIndex = {
  tasks: ListedTask[];
  /** Each reachable node's `NodeObject`. */
  nodes: ReadonlyMap<string, NodeRef>;
  /** Ids of the projects removed from the pool, as this node lists them: none from a node of an older meddle. */
  removed: ReadonlySet<string>;
  /** How many archived tasks the reachable nodes list (`archivedCount`), whether or not `tasks` holds them. */
  archivedCount: number;
};

type Report<T> = (key: string, value: T | null) => void;

function useReports<T>(): [ReadonlyMap<string, T>, Report<T>] {
  const [map, setMap] = useState<ReadonlyMap<string, T>>(() => new Map());
  const report = useCallback<Report<T>>((key, value) => setMap((prev) => {
    if (value === null ? !prev.has(key) : prev.get(key) === value) return prev;
    const next = new Map(prev);
    if (value === null) next.delete(key);
    else next.set(key, value);
    return next;
  }), []);
  return [map, report];
}

/**
 * Every online node's live tasks and `NodeObject`, and the sources gathering them (to render somewhere). `archived`:
 * whether to hold the nodes' archived tasks too (the sidebar's Archived section is open, or a project's page is, whose
 * memory names them). Each is a hold of its own, contract and all, and a pool collects far more archived tasks than
 * live ones: holding them only on request keeps opening the dashboard light.
 */
export function usePoolIndex(hosts: Hosts, pool: PoolRef, archived: boolean): { index: PoolIndex; sources: preact.JSX.Element } {
  const nodes = useValue(pool.nodes);
  const online = nodes.filter((n) => n.nodeId === hosts.selfId || (n.status === "member" && n.online));
  const [tasks, reportTask] = useReports<ListedTask>();
  const [nodeRefs, reportNode] = useReports<NodeRef>();
  const [nodeIds, reportIds] = useReports<NodeTaskIds>();
  const [removed, setRemoved] = useState<ReadonlySet<string>>(() => new Set());
  const live = new Set(online.map((n) => n.nodeId));
  const index: PoolIndex = {
    tasks: [...tasks.values()].filter((t) => live.has(t.nodeId)),
    nodes: new Map([...nodeRefs].filter(([id]) => live.has(id))),
    removed,
    archivedCount: archivedCount([...nodeIds].filter(([id]) => live.has(id)).map(([, ids]) => ids)),
  };
  const sources = (
    <>
      <RemovedSource host={hosts.selfHost} report={setRemoved} />
      {online.map((row) => {
        const host = hosts.for(row.nodeId);
        return host === undefined ? null : (
          <NodeSource key={row.nodeId} host={host} nodeId={row.nodeId} archived={archived} reportNode={reportNode} reportIds={reportIds} reportTask={reportTask} />
        );
      })}
    </>
  );
  return { index, sources };
}

/** Reports the ids on this node's removed list; reports none while it is unreachable or (an older meddle) does not serve it. */
function RemovedSource({ host, report }: { host: Host; report(removed: ReadonlySet<string>): void }) {
  const removed = useObject(host, RemovedProjectsObject, {});
  return removed.ref === undefined || removed.ref.variant !== "default" ? null : <RemovedSourceLoaded removed={removed.ref} report={report} />;
}

function RemovedSourceLoaded({ removed, report }: { removed: Extract<Ref<typeof RemovedProjectsObject>, { variant: "default" }>; report(removed: ReadonlySet<string>): void }) {
  const list = useValue(removed.removed);
  useEffect(() => {
    report(new Set(list.map((p) => p.id)));
    return () => report(new Set());
  }, [list, report]);
  return null;
}

type NodeSourceProps = {
  host: Host; nodeId: string; archived: boolean; reportNode: Report<NodeRef>; reportIds: Report<NodeTaskIds>; reportTask: Report<ListedTask>;
};

function NodeSource(props: NodeSourceProps) {
  const node = useObject(props.host, NodeObject, {});
  return node.ref === undefined ? null : <NodeSourceLoaded {...props} node={node.ref} />;
}

/** Reports the node and the ids of its tasks, and holds each of its live tasks, and its archived ones while `archived`. */
function NodeSourceLoaded({ host, node, nodeId, archived, reportNode, reportIds, reportTask }: NodeSourceProps & { node: NodeRef }) {
  const taskIds = useValue(node.taskIds);
  const archivedIds = useValue(node.archivedIds);
  useEffect(() => {
    reportNode(nodeId, node);
    return () => reportNode(nodeId, null);
  }, [node, nodeId, reportNode]);
  useEffect(() => {
    reportIds(nodeId, { taskIds, archivedIds });
    return () => reportIds(nodeId, null);
  }, [taskIds, archivedIds, nodeId, reportIds]);
  return (
    <>
      {taskIds.map((id) => <TaskSource key={id} host={host} nodeId={nodeId} id={id} archived={false} report={reportTask} />)}
      {archived && archivedIds.map((id) => <TaskSource key={`archived/${id}`} host={host} nodeId={nodeId} id={id} archived report={reportTask} />)}
    </>
  );
}

function TaskSource({ host, nodeId, id, archived, report }: { host: Host; nodeId: string; id: string; archived: boolean; report: Report<ListedTask> }) {
  const task = useObject(host, TaskObject, { id });
  return task.ref === undefined ? null : <TaskSourceLoaded task={task.ref} nodeId={nodeId} id={id} archived={archived} report={report} />;
}

function TaskSourceLoaded({ task, nodeId, id, archived, report }: { task: TaskRef; nodeId: string; id: string; archived: boolean; report: Report<ListedTask> }) {
  const manifest = useValue(task.manifest);
  const state = useValue(task.state);
  const pending = useValue(task.pending);
  const move = useValue(task.move);
  // A node of an older meddle has no `activityAt`: its tasks sort by creation.
  const activityAt = useOptionalValue(task, "activityAt") ?? "";
  // Likewise `agentsRunning`: such a node's tasks run no agents.
  const agents = useOptionalValue(task, "agentsRunning") ?? 0;
  // And `queue`: such a node's tasks are not queued.
  const queued = (useOptionalValue(task, "queue") ?? null) !== null;
  useEffect(() => {
    const key = `${nodeId}/${archived ? "archived/" : ""}${id}`;
    report(key, {
      ref: task, nodeId, id, archived,
      title: manifest.title,
      projects: manifest.projects.map((p) => ({ id: p.id, name: p.name })),
      state,
      pending: pending.length,
      agents,
      activityAt,
      createdAt: manifest.createdAt,
      moveTo: move?.to ?? null,
      queued,
      merge: manifest.merge !== undefined,
    });
    return () => report(key, null);
  }, [task, nodeId, id, archived, manifest, state, pending, move, agents, activityAt, queued, report]);
  return null;
}

/** A state member of `owner` a node of an older meddle may not have: its value, or undefined there. */
function useOptional<T>(owner: object, member: string): T | undefined {
  const readable = (owner as Record<string, unknown>)[member] as Readable<T> | undefined;
  const [, tick] = useState(0);
  useEffect(() => readable?.subscribe(() => tick((n) => n + 1)), [readable]);
  try {
    return readable?.value;
  } catch {
    return undefined;
  }
}

/** A state member a node of an older meddle may not have: its value, or undefined there. */
export function useOptionalValue<M extends "activityAt" | "agents" | "agentsRunning" | "queue">(task: TaskRef, member: M): TaskRef[M]["value"] | undefined {
  return useOptional<TaskRef[M]["value"]>(task, member);
}

/** A project's train as its node serves it: undefined from one of an older meddle, which has none. */
export function useOptionalTrain(project: ProjectRef): ProjectRef["train"]["value"] | undefined {
  return useOptional<ProjectRef["train"]["value"]>(project, "train");
}

/** Whether the task's node serves a queue (`queue`, and with it `accept` and `unqueue`): one of an older meddle does not. */
export function queueable(task: TaskRef): boolean {
  try {
    return (task as unknown as { queue?: Readable<unknown> }).queue?.value !== undefined;
  } catch {
    return false;
  }
}
