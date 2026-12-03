// The sidebar: projects with their tasks, the tasks with no project or several, the archived tasks (collapsed, counted
// from the nodes' ids; the shell holds them for it only while the section is open), and the pool's nodes at the foot.
// Each project's line opens its train too. Each task row carries its state, what waits on you, how many of its agents
// run, whether it is queued on its train, and the node it runs on.
import { useContext, useState } from "preact/hooks";
import { shortId } from "../../pool/ids";
import { useAction, useValue } from "./hooks";
import { type Anchor, BuildAlerts, deleteTask, MenuItem, MoveMenu, nodeDot, type PoolNode, type PoolRef, Popover, RemovedProjects, RenameInput, RestoreMenu, StateDot } from "./common";
import { Glyph } from "./icons";
import { projectChoices } from "./pool-model";
import { hashOf, type View } from "./routes";
import { groupTasks, nodeLineText, orderedMembers, restoreBlocked, waitsOnYou } from "./sidebar-model";
import { type ListedTask, type PoolIndex, queueable } from "./sources";
import { trainOffer } from "./train-model";

/**
 * `archivedOpen`: whether the Archived section is open, which the shell keeps, as it holds the archived tasks only
 * then; `onToggleArchived` opens or closes it.
 */
export function Sidebar({ pool, index, view, selfId, onHide, onNavigate, archivedOpen, onToggleArchived }: {
  pool: PoolRef; index: PoolIndex; view: View; selfId: string; onHide(): void; onNavigate(): void;
  archivedOpen: boolean; onToggleArchived(): void;
}) {
  const alerts = useContext(BuildAlerts);
  const nodes = useValue(pool.nodes);
  const mixedVersions = useValue(pool.mixedVersions);
  const groups = groupTasks(projectChoices(nodes), index.tasks);
  const nameOf = (nodeId: string) => nodes.find((n) => n.nodeId === nodeId)?.hostname ?? shortId(nodeId);
  const isNew = (projectId: string | null) => view.name === "new" && view.projectId === projectId;
  const trainSelected = (projectId: string) => view.name === "train" && view.projectId === projectId;
  const row = (t: ListedTask, indent: boolean) => (
    <TaskRow key={`${t.nodeId}/${t.id}`} task={t} nodes={nodes} nameOf={nameOf} indent={indent}
      selected={view.name === "task" && view.id === t.id} onNavigate={onNavigate} />
  );
  const ordered = orderedMembers(nodes, selfId);
  const selfLinks = nodes.find((n) => n.nodeId === selfId)?.links ?? {};
  return (
    <nav class="sidebar" onClick={(e) => { if ((e.target as HTMLElement).closest("a") !== null) onNavigate(); }}>
      <div class="side-top">
        <strong class="brand">meddle</strong>
        <button class="icon" title="Hide the sidebar" onClick={onHide}>◧</button>
        <a class={`icon${view.name === "settings" ? " on" : ""}`} title="Settings" href={hashOf({ name: "settings" })}>⚙</a>
      </div>
      <div class="side-scroll">
        <div class="side-head">
          <span>Projects</span>
          <a class="icon" title="Add a project" href={hashOf({ name: "add-project" })}>＋</a>
        </div>
        {groups.projects.length === 0 && <div class="side-note">No projects yet.</div>}
        {groups.projects.map((p) => (
          <div key={p.id} class="side-group">
            <a class={`side-project${view.name === "project" && view.id === p.id ? " sel" : ""}`} href={hashOf({ name: "project", id: p.id })} title={p.id}>
              <span class="folder">▸</span><span class="title">{p.name}</span>
              {/* Its train: how many tasks are queued, or, while none are, "Train" on hover or focus. Not stopped, so the drawer closes. */}
              <button class={`train-mark${p.queued > 0 ? " busy" : ""}${trainSelected(p.id) ? " sel" : ""}`}
                title="Merge train"
                onClick={(e) => { e.preventDefault(); location.hash = hashOf({ name: "train", projectId: p.id }); }}>
                <Glyph name="merge" />{p.queued > 0 ? p.queued : "Train"}
              </button>
            </a>
            {p.tasks.map((t) => row(t, true))}
            <a class={`side-row new indent${isNew(p.id) ? " sel" : ""}`} href={hashOf({ name: "new", projectId: p.id })}>New task</a>
          </div>
        ))}
        <div class="side-head">
          <span>Tasks</span>
          <a class="icon" title="New task" href={hashOf({ name: "new", projectId: null })}>＋</a>
        </div>
        {groups.shared.map((t) => row(t, false))}
        <a class={`side-row new${isNew(null) ? " sel" : ""}`} href={hashOf({ name: "new", projectId: null })}>New task</a>
        {index.archivedCount > 0 && (
          <>
            <button class="side-head toggle" onClick={onToggleArchived}>
              <span>{archivedOpen ? "▾" : "▸"} Archived</span>
              <span class="count">{index.archivedCount}</span>
            </button>
            {archivedOpen && groups.archived.map((t) => row(t, false))}
          </>
        )}
      </div>
      <div class="side-foot">
        <div class="side-head">
          <span>Nodes</span>
          <span class="row">
            {mixedVersions && <span class="flag" title="The pool's members run different meddle or Claude Code versions">⚠ versions differ</span>}
            <a class={`train-mark links-mark${view.name === "links" ? " sel" : ""}`} href={hashOf({ name: "links" })}><Glyph name="agent" />Links</a>
          </span>
        </div>
        {ordered.map((n) => (
          <NodeRow key={n.nodeId} row={n} index={index} selected={view.name === "node" && view.nodeId === n.nodeId} self={n.nodeId === selfId}
            alert={alerts.get(n.nodeId) ?? null} relay={selfLinks[n.nodeId]?.relay === true} />
        ))}
      </div>
    </nav>
  );
}

function NodeRow({ row, index, selected, self, alert, relay }: {
  row: PoolNode; index: PoolIndex; selected: boolean; self: boolean; alert: string | null; relay: boolean;
}) {
  const ref = index.nodes.get(row.nodeId);
  return (
    <a class={`node-row${selected ? " sel" : ""}`} href={hashOf({ name: "node", nodeId: row.nodeId })}
      title={`${row.nodeId}${self ? " (this node)" : ""}${alert === null ? "" : `\n${alert}`}`}>
      <span class={nodeDot(row, alert, relay)} />
      <span class={row.online ? "" : "muted"}>{row.hostname}</span>
      {ref === undefined ? <span class="meta">{nodeLineText(row, null, Date.now())}</span> : <NodeLoad row={row} node={ref} />}
    </a>
  );
}

function NodeLoad({ row, node }: { row: PoolNode; node: NonNullable<ReturnType<PoolIndex["nodes"]["get"]>> }) {
  const metrics = useValue(node.metrics);
  return <span class="meta">{nodeLineText(row, metrics?.load1 ?? null, Date.now())}</span>;
}

type Menu = { kind: "actions" | "move" | "restore"; anchor: Anchor };

/**
 * A task's row: its state, title, what waits on you, how many of its agents run, and its node; ⋯ (or a right click)
 * opens its actions.
 */
function TaskRow({ task, nodes, nameOf, indent, selected, onNavigate }: {
  task: ListedTask; nodes: readonly PoolNode[]; nameOf(nodeId: string): string; indent: boolean; selected: boolean; onNavigate(): void;
}) {
  const [menu, setMenu] = useState<Menu | null>(null);
  const [renaming, setRenaming] = useState(false);
  const action = useAction();
  const noRestore = restoreBlocked(task.projects.map((p) => p.id), useContext(RemovedProjects));
  const close = () => setMenu(null);
  const openMenu = (e: MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setMenu({ kind: "actions", anchor: { x: e.clientX, y: e.clientY } });
  };
  const moving = task.moveTo !== null;
  const offer = task.archived || !queueable(task.ref) ? null : trainOffer({ state: task.state, queued: task.queued, merge: task.merge, moving, projects: task.projects.length });
  const trainHref = hashOf({ name: "train", projectId: task.projects[0]?.id ?? "", task: task.id });
  const where = moving ? `${nameOf(task.nodeId)} → ${nameOf(task.moveTo!)}` : task.archived ? `on ${nameOf(task.nodeId)}` : nameOf(task.nodeId);
  const href = hashOf({ name: "task", nodeId: task.nodeId, id: task.id });
  const others = task.projects.length > 1 ? `${task.projects.length} projects` : null;
  return (
    <>
      <a class={`side-row trow${indent ? " indent" : ""}${selected ? " sel" : ""}${task.archived ? " archived" : ""}`} href={href}
        onContextMenu={openMenu} title={[task.id, task.projects.map((p) => p.name).join(", ")].filter((l) => l !== "").join("\n")}>
        <StateDot state={task.state} waiting={waitsOnYou(task)} />
        {renaming
          ? <RenameInput value={task.title} onDone={() => setRenaming(false)} onSave={(title) => action.run(() => task.ref.rename({ title }))} />
          : <span class="title">
              {task.queued && task.projects.length === 1 && (
                <button class="queued-mark" title="Open train"
                  onClick={(e) => { e.preventDefault(); e.stopPropagation(); location.hash = trainHref; }}><Glyph name="merge" /></button>
              )}
              {task.merge && <Glyph name="merge" cls="merge-mark" />}{task.title}
            </span>}
        {task.pending > 0 && <span class="badge">{task.pending}</span>}
        {task.agents > 0 && (
          <span class="agent-count" title={`${task.agents} ${task.agents === 1 ? "agent" : "agents"} running`}><Glyph name="agent" />{task.agents}</span>
        )}
        {others !== null && <span class="tag">{others}</span>}
        <span class={`where${moving ? " moving" : ""}`}>{where}</span>
        <button class="more" title="Actions" onClick={openMenu}>⋯</button>
      </a>
      {action.error !== null && <div class="side-note error">{action.error}</div>}
      {menu?.kind === "actions" && (
        <Popover anchor={menu.anchor} onClose={close}>
          {task.archived ? (
            <>
              <MenuItem disabled={noRestore !== null} title={noRestore ?? undefined} onClick={() => setMenu({ kind: "restore", anchor: menu.anchor })}>Restore…</MenuItem>
              <MenuItem onClick={() => {
                close();
                void action.run(() => deleteTask(task.ref, task.title, selected));
              }}>Delete</MenuItem>
            </>
          ) : (
            <>
              {offer === "accept" && (
                <MenuItem onClick={() => { close(); void action.run(() => task.ref.accept({})); }}>Accept</MenuItem>
              )}
              {offer === "accept" && (
                <MenuItem disabled={nodes.find((n) => n.nodeId === task.nodeId)?.acceptContinue !== true}
                  onClick={() => { close(); void action.run(() => task.ref.accept({ continue: true })); }}>Accept &amp; continue</MenuItem>
              )}
              {offer === "unqueue" && (
                <MenuItem onClick={() => { close(); void action.run(() => task.ref.unqueue({})); }}>Unqueue</MenuItem>
              )}
              <MenuItem disabled={moving} onClick={() => { close(); setRenaming(true); }}>Rename</MenuItem>
              <MenuItem disabled={moving} onClick={() => setMenu({ kind: "move", anchor: menu.anchor })} meta={nameOf(task.nodeId)}>Move to…</MenuItem>
              <MenuItem disabled={task.state !== "idle" || moving} onClick={() => { close(); void action.run(() => task.ref.archive({})); }}>Archive</MenuItem>
            </>
          )}
        </Popover>
      )}
      {menu?.kind === "move" && <MoveMenu task={task.ref} nodes={nodes} from={task.nodeId} anchor={menu.anchor} onClose={close} />}
      {menu?.kind === "restore" && (
        <RestoreMenu task={task.ref} nodes={nodes} holder={task.nodeId} anchor={menu.anchor} onClose={close} onRestored={onNavigate} />
      )}
    </>
  );
}

