// The dashboard in the browser: a client host linked to this node over /ws, one more per other node of the pool
// (over /ws/node/<nodeId>, opened as the page starts for the nodes it remembers), the sidebar over every node's tasks,
// and the view the location hash names beside it.
import type { Host, Ref } from "@earendil-works/chord";
import { type ComponentChildren, render } from "preact";
import { useEffect, useMemo, useState } from "preact/hooks";
import { NodeObject, PoolObject, ProjectObject, type Notification } from "../../state/contracts";
import { bareClientHost, Hosts, NODES_KEY, rememberedNodes, selfUpstream, store, stored, useAction, useObject, useValue } from "./hooks";
import { BuildAlerts, Nav, PaneHead, type PoolRef, RemovedProjects } from "./common";
import { NewTask } from "./NewTask";
import { NodePage } from "./NodePage";
import { AddProject, ProjectPage } from "./Projects";
import { hashOf, viewOf, type Open, type View } from "./routes";
import { Settings } from "./Settings";
import { Sidebar } from "./Sidebar";
import { homeTask } from "./sidebar-model";
import { type NodeRef, type PoolIndex, usePoolIndex } from "./sources";
import { TaskView } from "./Task";
import { TrainPage } from "./Train";
import { LinksPage } from "./Links";
import { Blind, UpdateBar, useBuildReload, useUpdate } from "./Update";
import { buildAlerts, type UpdateView } from "./update-model";
import { guardDrops } from "./attach-model";
import { Glyph } from "./icons";
import { shortId } from "../../pool/ids";

const NO_ALERTS: ReadonlyMap<string, string> = new Map();

// A file dropped beside a composer (or on one that takes none) would otherwise replace the dashboard with it.
guardDrops(document);

const host = bareClientHost();
// This node's own server changed its link protocol (it was upgraded): a reload picks up its new bundle.
const upstream = selfUpstream(host, () => location.reload());
/** The other nodes' hosts in use: the early ones until the shell has its own (which may be them). */
let hostsInUse: Hosts | null = null;
// A phone drops a background page's sockets: once the page shows again (or the network is back), no socket waits out a
// backoff, this node's or another's.
const wake = () => {
  upstream.wake();
  hostsInUse?.wake();
};
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") wake(); });
addEventListener("online", wake);

/**
 * The other nodes' hosts, opened as the page starts for the nodes the shell remembered (`NODES_KEY`), each holding its
 * node's `NodeObject` until the shell's own sources hold it: so the nodes answer by the time the pool has, rather than
 * being asked only then. The shell adopts them when the pool's own id is the remembered one, and closes them otherwise.
 */
type Early = {
  hosts: Hosts;
  /** The nodes whose early hold has not been let go of yet. */
  held(): string[];
  /** Lets go of the early hold on `nodeId`, or on every node. */
  release(nodeId?: string): void;
};

function startEarly(): Early | null {
  let remembered;
  try {
    remembered = rememberedNodes(localStorage.getItem(NODES_KEY));
  } catch {
    return null;
  }
  if (remembered === null) return null;
  const hosts = new Hosts(remembered.self, host);
  const holds = new Map<string, () => void>();
  for (const nodeId of remembered.others) {
    const nodeHost = hosts.for(nodeId);
    if (nodeHost === undefined) continue;
    let ref: { release(): void } | undefined;
    let released = false;
    // A node offline or gone answers 503 or 404: its host backs off, and nothing asks for it again unless the pool
    // lists it online.
    nodeHost.get(NodeObject, {}).then((r) => {
      const releasable = r as unknown as { release(): void };
      if (released) releasable.release();
      else ref = releasable;
    }, () => {});
    holds.set(nodeId, () => {
      released = true;
      ref?.release();
    });
  }
  return {
    hosts,
    held: () => [...holds.keys()],
    release(nodeId) {
      for (const [id, release] of holds) {
        if (nodeId !== undefined && id !== nodeId) continue;
        release();
        holds.delete(id);
      }
    },
  };
}

const early = startEarly();
hostsInUse = early?.hosts ?? null;

const NARROW = "(max-width: 760px)";
const SIDEBAR_KEY = "meddle.sidebar.hidden";
/** Whether the sidebar's Archived section is open: the shell holds the archived tasks for it only then. */
const ARCHIVED_OPEN_KEY = "meddle.sidebar.archived";

function App({ host }: { host: Host }) {
  const [view, setView] = useState<View>(() => viewOf(location.hash));
  const [connected, setConnected] = useState(upstream.open);
  useEffect(() => upstream.onChange(() => setConnected(upstream.open)), []);
  useEffect(() => {
    const follow = () => setView(viewOf(location.hash));
    addEventListener("hashchange", follow);
    return () => removeEventListener("hashchange", follow);
  }, []);
  const pool = useObject(host, PoolObject, {});
  const node = useObject(host, NodeObject, {});
  const error = pool.error ?? node.error ?? (pool.ref !== undefined && pool.ref.variant !== "default" ? "unexpected pool view" : undefined);
  const notice = !connected ? "Disconnected from the node. Reconnecting…" : error;
  if (pool.ref === undefined || pool.ref.variant !== "default" || node.ref === undefined) {
    return <div class="boot">{notice === undefined ? <p class="muted">Connecting…</p> : <p class="error">{notice}</p>}</div>;
  }
  return <Shell host={host} pool={pool.ref} node={node.ref} view={view} notice={notice} connected={connected} />;
}

function Shell({ host, pool, node, view, notice, connected }: {
  host: Host; pool: PoolRef; node: NodeRef; view: View; notice: string | undefined; connected: boolean;
}) {
  const selfId = useValue(pool.self);
  const nodes = useValue(pool.nodes);
  const update = useUpdate(host);
  useBuildReload(update);
  const alerts = update === null ? NO_ALERTS : buildAlerts(update);
  const nameOf = (nodeId: string) => nodes.find((n) => n.nodeId === nodeId)?.hostname ?? shortId(nodeId);
  // The hosts opened as the page started, when they were opened for this node; new ones otherwise.
  const hosts = useMemo(() => early !== null && early.hosts.selfId === selfId ? early.hosts : new Hosts(selfId, host), [selfId, host]);
  useEffect(() => { hostsInUse = hosts; }, [hosts]);
  /** The other members online, as the sidebar's sources hold them (`usePoolIndex`). */
  const others = nodes.filter((n) => n.nodeId !== selfId && n.status === "member" && n.online).map((n) => n.nodeId);
  const othersKey = others.join(" ");
  // Remembered for the next page, which opens their sockets as it starts.
  useEffect(() => {
    try {
      localStorage.setItem(NODES_KEY, JSON.stringify({ self: selfId, others }));
    } catch {
      // a private window, or storage full: the next page asks the pool first
    }
  }, [selfId, othersKey]);
  // A node's host was dropped, its backoff ended or it is incompatible: render again, so the views ask anew.
  const [, tick] = useState(0);
  useEffect(() => hosts.onChange(() => tick((n) => n + 1)), [hosts]);
  const [narrow, setNarrow] = useState(() => matchMedia(NARROW).matches);
  useEffect(() => {
    const media = matchMedia(NARROW);
    const change = () => setNarrow(media.matches);
    media.addEventListener("change", change);
    return () => media.removeEventListener("change", change);
  }, []);
  const [hidden, setHidden] = useState(() => stored(SIDEBAR_KEY));
  const [drawer, setDrawer] = useState(false);
  const open = narrow ? drawer : !hidden;
  const toggle = () => {
    if (narrow) return setDrawer(!drawer);
    store(SIDEBAR_KEY, !hidden);
    setHidden(!hidden);
  };
  // Archived tasks are held only where they are read: by the sidebar's Archived section while it shows them, and by a
  // project's page, whose memory names the task behind each change, archived or not.
  const [archivedOpen, setArchivedOpen] = useState(() => stored(ARCHIVED_OPEN_KEY));
  const toggleArchived = () => {
    store(ARCHIVED_OPEN_KEY, !archivedOpen);
    setArchivedOpen(!archivedOpen);
  };
  const { index, sources } = usePoolIndex(hosts, pool, (open && archivedOpen) || view.name === "project");
  // The early holds go once the sources hold their nodes; a remembered node no longer online has its socket closed.
  // Hosts the shell did not take are closed, holds and all.
  useEffect(() => {
    if (early === null) return;
    if (hosts !== early.hosts) {
      early.release();
      early.hosts.close();
      return;
    }
    for (const nodeId of early.held()) {
      if (index.nodes.has(nodeId)) early.release(nodeId);
      else if (!others.includes(nodeId)) {
        early.release(nodeId);
        hosts.drop(nodeId);
      }
    }
  }, [hosts, index.nodes, othersKey]);
  const openTask: Open = (nodeId, id) => { location.hash = hashOf({ name: "task", nodeId, id }); };

  return (
    <Nav.Provider value={{ open, toggle }}>
      <BuildAlerts.Provider value={alerts}>
        <RemovedProjects.Provider value={index.removed}>
          {sources}
          <div class={`app${open ? "" : " nav-closed"}${narrow ? " narrow" : ""}`}>
            {open && (
              <Sidebar pool={pool} index={index} view={view} selfId={selfId} onHide={toggle} onNavigate={() => setDrawer(false)}
                archivedOpen={archivedOpen} onToggleArchived={toggleArchived} />
            )}
            {narrow && drawer && <div class="scrim" onClick={() => setDrawer(false)} />}
            <main class="pane">
              {notice !== undefined && <p class="error notice">{notice}</p>}
              {update !== null && <UpdateBar update={update} name={nameOf} tasks={index.tasks} />}
              <Body hosts={hosts} pool={pool} node={node} index={index} view={view} open={openTask} update={update} />
            </main>
          </div>
          <Toasts hosts={hosts} index={index} pool={pool} open={openTask} />
          {update !== null && <Blind update={update} name={nameOf} connected={connected} />}
        </RemovedProjects.Provider>
      </BuildAlerts.Provider>
    </Nav.Provider>
  );
}

function Body({ hosts, pool, node, index, view, open, update }: {
  hosts: Hosts; pool: PoolRef; node: NodeRef; index: PoolIndex; view: View; open: Open; update: UpdateView | null;
}) {
  switch (view.name) {
    case "home": return <Home hosts={hosts} pool={pool} index={index} open={open} />;
    case "task": return <TaskView key={`${view.nodeId}/${view.id}`} hosts={hosts} pool={pool} nodeId={view.nodeId} taskId={view.id} tab={view.tab} />;
    case "new": return <NewTask hosts={hosts} pool={pool} index={index} projectId={view.projectId} open={open} />;
    case "project": return <ProjectPage key={view.id} hosts={hosts} pool={pool} index={index} id={view.id} tab={view.tab} />;
    case "add-project": return <AddProject node={node} />;
    case "node": return <NodePage key={view.nodeId} hosts={hosts} pool={pool} index={index} nodeId={view.nodeId} update={update} />;
    case "train": return <TrainPage key={view.projectId} hosts={hosts} pool={pool} index={index} projectId={view.projectId} highlight={view.task} />;
    case "links": return <LinksPage pool={pool} />;
    case "settings": return <Settings pool={pool} node={node} />;
  }
}

/** How long after opening home a task found waiting on you still opens instead: past it, you may be typing a new task. */
const HOME_SETTLE_MS = 3000;

/** Nothing chosen: the most recently active task waiting on you, found as the tasks come in; a new task otherwise. */
function Home({ hosts, pool, index, open }: { hosts: Hosts; pool: PoolRef; index: PoolIndex; open: Open }) {
  const [since] = useState(() => Date.now());
  const waiting = homeTask(index.tasks);
  const go = waiting !== null && Date.now() - since < HOME_SETTLE_MS;
  useEffect(() => {
    if (go) location.replace(hashOf({ name: "task", nodeId: waiting.nodeId, id: waiting.id }));
  }, [go, waiting?.nodeId, waiting?.id]);
  if (go) return <PaneHead><span class="muted">Opening…</span></PaneHead>;
  return <NewTask hosts={hosts} pool={pool} index={index} projectId={null} open={open} />;
}

// ─── notifications ───

/** The kinds that toast: what the sidebar's dots do not already say. */
const TOASTED: ReadonlySet<Notification["kind"]> = new Set(["failed", "move", "token", "train"]);

const TOAST_ICONS: Partial<Record<Notification["kind"], ComponentChildren>> = { failed: "✕", token: "⚠", train: <Glyph name="merge" cls="train-ico" /> };

/** Failed turns, moves, token trouble and tasks the train left from every reachable node, newest first, each dismissable. */
function Toasts({ hosts, index, pool, open }: { hosts: Hosts; index: PoolIndex; pool: PoolRef; open: Open }) {
  const nodes = useValue(pool.nodes);
  return (
    <div class="toasts">
      {[...index.nodes].map(([nodeId, ref]) => (
        <NodeToasts key={nodeId} hosts={hosts} index={index} nodeId={nodeId} node={ref} hostname={nodes.find((n) => n.nodeId === nodeId)?.hostname ?? ""} open={open} />
      ))}
    </div>
  );
}

function NodeToasts({ hosts, index, nodeId, node, hostname, open }: {
  hosts: Hosts; index: PoolIndex; nodeId: string; node: Ref<typeof NodeObject>; hostname: string; open: Open;
}) {
  const notes = useValue(node.notifications);
  const action = useAction();
  return (
    <>
      {notes.filter((n) => TOASTED.has(n.kind)).slice(-3).reverse().map((note) => (
        <div key={note.id} class={`toast ${note.kind}`}>
          <span class="toast-icon">{TOAST_ICONS[note.kind] ?? "⇄"}</span>
          <div class="toast-body">
            {note.kind === "train"
              ? note.text
              : <a href={hashOf({ name: "task", nodeId, id: note.taskId })} onClick={(e) => { e.preventDefault(); open(nodeId, note.taskId); }}>{note.text}</a>}
            <div class="muted">{hostname} · {new Date(note.at).toLocaleTimeString()}</div>
            {note.kind === "train" && <TrainActions hosts={hosts} index={index} nodeId={nodeId} node={node} note={note} open={open} />}
            {action.error !== null && <div class="error">Not dismissed: {action.error}</div>}
          </div>
          <button class="icon" title="Dismiss" disabled={action.busy} onClick={() => action.run(() => node.dismiss({ id: note.id }))}>×</button>
        </div>
      ))}
    </>
  );
}

/**
 * What a train notice offers: Open task, and by its `action` Accept again (the task's accept, on its holder) or Retry (the
 * project's retry, on the node that raised the notice: the project's home, which runs the train). A notice of a task
 * sitting out comes from the home, and the task may be on another node: it is found in the pool's tasks. Either action
 * takes the notice away once it is done.
 */
function TrainActions({ hosts, index, nodeId, node, note, open }: {
  hosts: Hosts; index: PoolIndex; nodeId: string; node: Ref<typeof NodeObject>; note: Notification; open: Open;
}) {
  const action = useAction();
  const task = index.tasks.find((t) => t.id === note.taskId && !t.archived);
  const projectId = task?.projects[0]?.id;
  const host = hosts.for(nodeId);
  const done = () => node.dismiss({ id: note.id });
  return (
    <div class="toast-acts">
      <button disabled={action.busy} onClick={() => open(task?.nodeId ?? nodeId, note.taskId)}>Open task</button>
      {note.action === "accept" && (
        <button class="primary" disabled={task === undefined || action.busy} onClick={() => action.run(async () => { await task!.ref.accept({}); await done(); })}>Accept again</button>
      )}
      {note.action === "retry" && host !== undefined && projectId !== undefined && (
        <RetryButton host={host} projectId={projectId} taskId={note.taskId} busy={action.busy} run={(call) => action.run(async () => { await call(); await done(); })} />
      )}
      {action.error !== null && <div class="error">{action.error}</div>}
    </div>
  );
}

function RetryButton({ host, projectId, taskId, busy, run }: {
  host: Host; projectId: string; taskId: string; busy: boolean; run: (call: () => Promise<unknown>) => Promise<boolean>;
}) {
  const project = useObject(host, ProjectObject, { id: projectId });
  const ref = project.ref;
  return <button class="primary" disabled={ref === undefined || busy} onClick={() => run(() => ref!.retry({ taskId }))}>Retry</button>;
}

render(<App host={host} />, document.getElementById("app")!);
