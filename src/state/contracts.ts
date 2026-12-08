// The node's chord objects: what the dashboard and the CLI watch and steer over a link.
import Type from "typebox";
import { hostNamed, local, method, remote } from "@earendil-works/chord";
import { AttachmentSchema, PeerFromSchema, PromptSchema } from "../blobs/attachment";

const Nullable = <S extends Type.TSchema>(schema: S) => Type.Union([schema, Type.Null()]);

export const TaskStateSchema = Type.Union([
  Type.Literal("idle"),
  Type.Literal("running"),
  Type.Literal("waiting"),
  /** Being moved here from another node: not live here until the sender activates it. */
  Type.Literal("receiving"),
  /** Being moved to another node: prompts are queued for it there. */
  Type.Literal("moving"),
  /** Moved to another node (`movedTo`); nothing of it is left here but its row. */
  Type.Literal("moved"),
  /** Archived on `archivedOn`: its rows and archive are there, its folder is not; it renders read-only. */
  Type.Literal("archived"),
]);

export const HandoffModeSchema = Type.Union([Type.Literal("edit"), Type.Literal("child")]);

export const StartSchema = Type.Object({
  projectId: Type.String(), mode: HandoffModeSchema, commit: Type.String(), base: Type.Array(Type.String()),
  /** Set for a start on a merge of these commits (`Start.parents`); a node older than this field would start on `commit` alone. */
  parents: Type.Optional(Type.Array(Type.String())),
});

export const TaskManifestSchema = Type.Object({
  id: Type.String(),
  title: Type.String(),
  sessionId: Type.String(),
  projects: Type.Array(Type.Object({
    id: Type.String(),
    name: Type.String(),
    replica: Type.String(),
    workspace: Type.String(),
    parent: Type.String(),
    base: Type.Array(Type.String()),
    /** The project's context.toml as the task's start had it; null for none. */
    context: Nullable(Type.String()),
  })),
  /** Null for a task without a project. */
  primaryProjectId: Nullable(Type.String()),
  createdAt: Type.String(),
  /** A merge task's project and the tasks it merges (`TaskManifest.merge`); absent on every other task. */
  merge: Type.Optional(Type.Object({ project: Type.String(), batch: Type.Array(Type.String()) })),
});

/** A turn of the merge train's (`TrainTurnKind`). */
export const TrainTurnKindSchema = Type.Union([Type.Literal("describe"), Type.Literal("rebase"), Type.Literal("fix"), Type.Literal("merge")]);

/** A merge task's project and the tasks it merges (`TaskManifest.merge`). */
export const MergeOfSchema = Type.Object({ project: Type.String(), batch: Type.Array(Type.String()) });

/** How a task stands for the merge train on its holder (`TrainTaskStatus`). */
export const TrainTaskStatusSchema = Type.Object({
  taskId: Type.String(),
  state: Type.Union([Type.Literal("idle"), Type.Literal("busy"), Type.Literal("train"), Type.Literal("absent")]),
  title: Nullable(Type.String()),
});

/** How a train turn went (`TrainTurnOutcome`). */
export const TrainTurnOutcomeSchema = Type.Union([
  Type.Object({ kind: Type.Literal("done"), tests: Type.Optional(Type.Array(Type.String())) }),
  Type.Object({ kind: Type.Literal("declined"), reason: Type.String() }),
  Type.Object({ kind: Type.Literal("blamed"), task: Type.String(), reason: Type.String() }),
  Type.Object({ kind: Type.Literal("failed"), reason: Type.String() }),
]);

export const PendingApprovalSchema = Type.Object({
  requestId: Type.String(),
  taskId: Type.String(),
  toolName: Type.String(),
  input: Type.Record(Type.String(), Type.Unknown()),
  toolUseId: Type.String(),
  decisionReason: Type.Optional(Type.String()),
  askedAt: Type.String(),
});

export const NodeMetricsSchema = Type.Object({
  at: Type.String(),
  serviceRssKb: Type.Number(),
  eventLoopLagMs: Type.Number(),
  tasks: Type.Record(Type.String(), Type.Object({ childRssKb: Type.Number(), totalRssKb: Type.Number() })),
  cores: Type.Number(),
  memTotalKb: Type.Number(),
  memAvailableKb: Type.Number(),
  load1: Type.Number(),
  diskFreeKb: Type.Number(),
  /** The filesystems of the data dir and the task root (`disks`); absent from a node of an older meddle. */
  disks: Type.Optional(Type.Array(Type.Object({
    holds: Type.Array(Type.Union([Type.Literal("data"), Type.Literal("tasks")])),
    freeKb: Type.Number(),
    totalKb: Type.Number(),
  }))),
});

/** A limit window of a token's plan usage (`UsageWindow`): the share used, 0–1, and when it resets. */
const UsageWindowSchema = Nullable(Type.Object({ utilization: Type.Number(), resetsAt: Nullable(Type.String()) }));

/** A token's latest plan-usage reading on a node (`UsageReading`). */
export const UsageReadingSchema = Type.Object({ fiveHour: UsageWindowSchema, sevenDay: UsageWindowSchema, readAt: Type.String() });

/**
 * The tokens a task's latest main-thread API call sent (input, cache read and cache creation: how full its context
 * window is) and the model it went to; null before the first.
 */
const TaskContextSchema = Nullable(Type.Object({ tokens: Type.Number(), model: Nullable(Type.String()) }));

/** A model Claude Code offers (its `ModelInfo`): the alias or id a turn takes, what the dashboard shows, its efforts. */
export const ModelSchema = Type.Object({
  value: Type.String(),
  /** The id `value` resolves to, when it is an alias. */
  resolvedModel: Nullable(Type.String()),
  displayName: Type.String(),
  description: Type.String(),
  /** The efforts it takes; none when it takes no effort. */
  efforts: Type.Array(Type.String()),
});

/**
 * A notice of the node (`NodeObject.notifications`). `train` is the merge train telling of a task: it left the train, sits
 * out of it or is held back. `action` is what the notice offers beside opening the task: `accept` (Accept again, a task
 * that left), `retry` (the project's Retry of a task sitting out, called on the node showing the notice, which runs the
 * train); none for a task held back, which accepting the task it includes work from, or unqueuing it, settles.
 */
export const NotificationSchema = Type.Object({
  id: Type.String(),
  at: Type.String(),
  taskId: Type.String(),
  kind: Type.Union([
    Type.Literal("approval"), Type.Literal("question"), Type.Literal("finished"), Type.Literal("failed"), Type.Literal("move"),
    Type.Literal("token"), Type.Literal("train"),
  ]),
  text: Type.String(),
  action: Type.Optional(Type.Union([Type.Literal("accept"), Type.Literal("retry")])),
});
export type Notification = Type.Static<typeof NotificationSchema>;

export const ProjectSourceSchema = Type.Union([
  Type.Object({ kind: Type.Literal("folder"), path: Type.String() }),
  Type.Object({ kind: Type.Literal("upstream"), url: Type.String() }),
]);

export const ProjectSchema = Type.Object({
  id: Type.String(),
  name: Type.String(),
  source: ProjectSourceSchema,
  replica: Type.String(),
  /** The node id of the project's home. */
  home: Type.String(),
  /** The branch a task starts from when it names no revision; null for none (absent from an older node). */
  defaultBranch: Type.Optional(Nullable(Type.String())),
});

/** A project as another node sees it. */
export const ProjectInfoSchema = Type.Object({
  id: Type.String(),
  name: Type.String(),
  home: Type.String(),
  /** The branch a task starts from when it names no revision, and the view's `HEAD`; absent from an older node. */
  defaultBranch: Type.Optional(Nullable(Type.String())),
});

/** `at`: when the event was logged; absent from a node from before it was sent. */
export const EventSchema = Type.Object({
  seq: Type.Number(),
  message: Type.Unknown(),
  at: Type.Optional(Type.String()),
  /** Set on an event Compact's shaping cut (`shaper` in src/state/lean.ts): a session's `whole` gives it uncut. */
  cut: Type.Optional(Type.Boolean()),
});

export const PermissionModeSchema = Type.Union([
  Type.Literal("default"),
  Type.Literal("acceptEdits"),
  Type.Literal("bypassPermissions"),
  Type.Literal("plan"),
  Type.Literal("dontAsk"),
  Type.Literal("auto"),
]);
/** Every mode `PermissionModeSchema` takes, for a caller to check one against. */
export const PERMISSION_MODES: readonly Type.Static<typeof PermissionModeSchema>[] = ["default", "acceptEdits", "bypassPermissions", "plan", "dontAsk", "auto"];

const nodeState = {
  /** This node's id in the pool. */
  nodeId: Type.String(),
  hostname: Type.String(),
  version: Type.String(),
  claudeCodeVersion: Type.String(),
  taskRoot: Type.String(),
  hostsTasks: Type.Boolean(),
  /** Why this node hosts no tasks (its task root, or jj or git missing from its PATH); null while it does. */
  hostingProblem: Nullable(Type.String()),
  metrics: Nullable(NodeMetricsSchema),
  /** Whether this node holds a usable token now (`pickToken`), and when that one expires. */
  token: Type.Object({ present: Type.Boolean(), expiresAt: Nullable(Type.String()) }),
  /** This node's latest plan-usage reading of each token not removed, by token id (`tokenUsages`). */
  tokenUsage: Type.Record(Type.String(), UsageReadingSchema),
  /** The token this node's next turn uses, else its first (`activeUsage`), with its reading here; null with no token. */
  activeUsage: Nullable(Type.Object({ tokenId: Type.String(), label: Type.String(), reading: Nullable(UsageReadingSchema) })),
  /** The tasks that live on this node (archived, moved and received-but-not-yet-active ones left out). */
  taskIds: Type.Array(Type.String()),
  /** The tasks archived on this node: their rows and archive are here, their folder is not. */
  archivedIds: Type.Array(Type.String()),
  projectIds: Type.Array(Type.String()),
  /** The models the node's Claude Code offers, as its latest turn listed them (none before its first), its own default left out. */
  models: Type.Array(ModelSchema),
  /** Newest last; the newest 50 are kept. */
  notifications: Type.Array(NotificationSchema),
};

const nodeMethods = {
  /**
   * Creates a task on the node `node` names: absent or null, the one placement picks (`place`); `"here"`, this node;
   * else that node id, a member of the pool. It mints the task's id, resolves each project's start here (`startAt`,
   * which writes the task's line row), and creates the task there from those starts; when a start or the creation
   * certainly failed, the line rows already written are released. `prompt` (its text) and `attachments` start its first
   * turn there when the text is not blank or there are attachments. With attachments, placement picks only a node that
   * takes them, and a named node that does not is refused `<host> runs a meddle that takes no attachments` before
   * anything is written. `title` absent or blank: the task is created as two adjectives and a noun (`initialTitle`),
   * and with a prompt the node it is on renames it to Haiku's title for the prompt and its attachments, else the text's
   * first line, once that answers, unless it was renamed meanwhile (`nameFromPrompt`). Answers the manifest and
   * the node the task is on, without waiting for that title.
   */
  createTask: method(
    Type.Object({
      title: Type.Optional(Type.String()),
      /**
       * The task's projects, the first the primary, each starting where this node resolves (`startAt`): at `rev`
       * (`child` mode unless `mode` says `edit`), or, without one, at its default branch. `checkout` is the path of the
       * user's checkout `task new` ran in, which pushed `rev` (a commit id) to this node and checked it there.
       */
      projects: Type.Array(Type.Object({
        id: Type.String(),
        rev: Type.Optional(Type.String()),
        mode: Type.Optional(HandoffModeSchema),
        checkout: Type.Optional(Type.String()),
      })),
      prompt: Type.Optional(Nullable(Type.String())),
      /** Files on the first prompt, each already in a node's blob store; none when absent. */
      attachments: Type.Optional(Type.Array(AttachmentSchema)),
      node: Type.Optional(Nullable(Type.String())),
      /**
       * The model and effort the task's turns use, where the user chose them; else the pool's defaults. Each takes what
       * `defaults.model` and `defaults.effort` take (`modelProblem`, `effortProblem`), refused otherwise.
       */
      model: Type.Optional(Type.String()),
      effort: Type.Optional(Type.String()),
      /**
       * The permission mode the task's turns start in, its first turn included, where the user chose one. Placed only
       * on a node that takes one (`createPermissionMode`); `<node> runs an older meddle` for a `node` that does not.
       */
      permissionMode: Type.Optional(PermissionModeSchema),
    }),
    Type.Object({ manifest: TaskManifestSchema, nodeId: Type.String() }),
  ),
  /**
   * Adds the project in folder `path`, or answers the one it already is: `projectId` (the project its `meddle` remote
   * names) when this node has it, else the one added from `path`.
   */
  addProjectFromFolder: method(
    Type.Object({ path: Type.String(), name: Type.Optional(Type.String()), projectId: Type.Optional(Type.String()) }),
    ProjectSchema,
  ),
  addProjectFromUpstream: method(Type.Object({ url: Type.String(), name: Type.Optional(Type.String()) }), ProjectSchema),
  /** Sets the default branch of project `projectId` on this node (`no project <short id>` when it has none). */
  setDefaultBranch: method(Type.Object({ projectId: Type.String(), branch: Type.String() }), ProjectSchema),
  dismiss: method(Type.Object({ id: Type.String() })),
};

export const NodeObject = remote("meddle.node", {
  version: 1,
  input: Type.Object({}),
  host: hostNamed("node"),
  variants: { default: { state: nodeState, methods: nodeMethods } },
});

/**
 * The node's one shared copy of its state, for the host's lifetime: every `NodeObject` (one per principal) exposes it,
 * so viewers agree and notifications accumulate while nobody watches. `efforts` backs `TaskObject.effort`.
 */
export const NodeStore = local("meddle.node-store", {
  version: 1,
  input: Type.Object({}),
  members: {
    ...nodeState,
    ...nodeMethods,
    efforts: Type.Record(Type.String(), Type.String()),
    setEffort: method(Type.Object({ taskId: Type.String(), effort: Type.String() })),
    /** Each task's chosen model; backs `TaskObject.model`. */
    chosenModels: Type.Record(Type.String(), Type.String()),
    setModel: method(Type.Object({ taskId: Type.String(), model: Type.Optional(Type.String()) })),
  },
});

/** A branch, or a task's line in the project (`GraphBookmark`). */
export const GraphBookmarkSchema = Type.Union([
  Type.Object({ kind: Type.Literal("branch"), name: Type.String() }),
  Type.Object({ kind: Type.Literal("task"), task: Type.String() }),
]);

/** A commit of a project's graph (`GraphCommit`). */
export const GraphCommitSchema = Type.Object({
  commit: Type.String(),
  change: Type.String(),
  /** Every parent's commit id, whether or not it is in the same read; never the root's. */
  parents: Type.Array(Type.String()),
  /** The description's first line. */
  description: Type.String(),
  immutable: Type.Boolean(),
  /** The committer's timestamp, in ms. */
  time: Type.Number(),
  bookmarks: Type.Array(GraphBookmarkSchema),
});

/**
 * A shared branch of a project as its node computes it from every node's rows (`ProjectBranch`): `single` at `commit`;
 * `conflicted`, its `siblings` the heads concurrent pushes left, served at `commit`, their merge base (null when they
 * share no history); `fetching` while it is only pushed elsewhere. `waiting` are the commits of other nodes' pushes of
 * it not on the node yet.
 */
export const BranchSchema = Type.Object({
  name: Type.String(),
  state: Type.Union([Type.Literal("single"), Type.Literal("conflicted"), Type.Literal("fetching")]),
  commit: Nullable(Type.String()),
  siblings: Type.Array(Type.String()),
  waiting: Type.Array(Type.String()),
});

/** A change of a project's memory history (`MemoryChange`). */
export const MemoryChangeSchema = Type.Object({
  change: Type.String(),
  /** The author timestamp, ISO 8601 in UTC. */
  at: Type.String(),
  node: Nullable(Type.String()),
  task: Nullable(Type.String()),
  kind: Type.Union([Type.Literal("task"), Type.Literal("dashboard"), Type.Literal("import"), Type.Literal("node"), Type.Literal("other")]),
  /** The description's first line. */
  description: Type.String(),
  files: Type.Array(Type.String()),
  added: Type.Number(),
  removed: Type.Number(),
});

/** A memory file of a project on disk (`MemoryEntry`). */
export const MemoryEntrySchema = Type.Object({
  path: Type.String(),
  size: Type.Number(),
  /** sha256 hex of the bytes on disk: the `base` a write of it gives. */
  hash: Type.String(),
  name: Nullable(Type.String()),
  description: Nullable(Type.String()),
  type: Nullable(Type.String()),
  /** The newest change under `memory` touching the path; null when the file is not in it yet. */
  last: Nullable(MemoryChangeSchema),
});

/**
 * A project's merge train (`TrainState`): why it is paused (null: it runs), where its round is (null when none is under
 * way or left unfinished), and its queue in the order tasks were accepted. A queued task's `state` is `queued`, `turn
 * running`, `describing`, `rebasing onto main`, `in the batch`, `sitting out` or `waiting for <node>`; its `reason` is why
 * it sits out (or waits for its node), or, for a task `queued` that is held back, the notice that says so.
 */
export const TrainStateSchema = Type.Object({
  paused: Nullable(Type.String()),
  round: Nullable(Type.Object({
    step: Type.Union([Type.Literal("describing"), Type.Literal("picking"), Type.Literal("checking"), Type.Literal("landing"), Type.Literal("rebasing")]),
    batch: Type.Array(Type.String()),
    /** The merge task checking the batch, once made. */
    mergeTask: Nullable(Type.String()),
  })),
  queued: Type.Array(Type.Object({ taskId: Type.String(), state: Type.String(), reason: Nullable(Type.String()) })),
});

export const ProjectObject = remote("meddle.project", {
  version: 1,
  input: Type.Object({ id: Type.String() }),
  host: hostNamed("node"),
  variants: {
    default: {
      state: {
        ...ProjectSchema.properties,
        contextLoaded: Type.Boolean(),
        /**
         * The commits of this node's replica from the default branch's parent up to its branches and the project's
         * task lines not archived, and those bookmarks' own commits (`projectGraph`), newest first, at most 200:
         * re-read when projects change, when a task of the project changes state, when the project's rows change, and
         * every 60 s; the read is skipped while the bookmarks and the default branch are as they were, and a failed
         * one keeps the last value. So the `immutable` flags follow the counted bookmarks' moves: a fetch that moves
         * only a remote bookmark (`main@origin`) shows on the next counted move.
         */
        graph: Type.Array(GraphCommitSchema),
        /** The project's branches, by name: re-computed when its branch rows change, and every 60 s. */
        branches: Type.Array(BranchSchema),
        /**
         * Where `memory` and the memory working copy's parent are in this node's memory repo of the project, as one
         * opaque string (their commit ids), null without a repo: it changes whenever either moves. Re-read whenever a
         * memory sync, a dashboard write or a peer's push here moves one (on the home, a push is followed by bringing
         * the working copy onto `memory` when no task of the project is live here), and every 60 s. A signal to read
         * memory again, not a change id.
         */
        memoryHead: Nullable(Type.String()),
        /**
         * The project's merge train, as its home runs it (`trainState`): re-read when the train's row changes, a task
         * of the project changes state, and when the project's rows change. Meaningful on the project's home only: any
         * other node serves it empty (`{ paused: null, round: null, queued: [] }`), so read the home's copy. A node
         * older than the train serves no `train`: read a missing member as empty.
         */
        train: TrainStateSchema,
      },
      methods: {
        // The reads of the project's memory work on any node holding its memory repo (refused without one); a path
        // that is not a memory file (a `*.md` in the repo's top folder) is refused (`path: …`).
        /** Every memory file on disk, `MEMORY.md` first. */
        memoryEntries: method(Type.Object({}), Type.Array(MemoryEntrySchema)),
        /** The file on disk, or at `change` (or its parent, `<change>-`); null where it is absent. */
        memoryFile: method(Type.Object({ path: Type.String(), change: Type.Optional(Type.String()) }), Nullable(Type.String())),
        /** The history under `memory`, newest first: below `before`, touching `path`, at most `limit` (1..200). */
        memoryHistory: method(
          Type.Object({ before: Type.Optional(Type.String()), limit: Type.Number(), path: Type.Optional(Type.String()) }),
          Type.Array(MemoryChangeSchema),
        ),
        /** `change`'s diff, in git's format. */
        memoryDiff: method(Type.Object({ change: Type.String() }), Type.String()),
        /**
         * The commits under the same bookmarks as `graph`'s (probed now before its first read) with no lower bound,
         * newest first, at most `limit` (1..2000).
         */
        olderGraph: method(Type.Object({ limit: Type.Number() }), Type.Array(GraphCommitSchema)),
        /**
         * The one revision `rev` (a revset) names in this node's replica, as `graph` reads a commit (with its counted
         * bookmarks): what a new task's start at `rev` would be. Refused as `startAt` refuses it: `no revision <rev>
         * in <project>`, `<rev> names <n> revisions in <project>`.
         */
        resolve: method(Type.Object({ rev: Type.String() }), GraphCommitSchema),
        /**
         * Writes (`deleteMemory`: deletes) a memory file here (any node holding the project) and commits just it to
         * `memory`, which the scope sync then publishes; `base` is the `hash` it was read with (null: it was absent).
         * Answers the change `memory` is on after it. Refused with a reason (as `remoteReason` reads it) starting with
         * why: `changed:` (the file is not `base` any more), `path:` or `no-repo:`; any other failure as it is.
         */
        writeMemory: method(Type.Object({ path: Type.String(), text: Type.String(), base: Nullable(Type.String()) }), Type.Object({ change: Type.String() })),
        deleteMemory: method(Type.Object({ path: Type.String(), base: Nullable(Type.String()) }), Type.Object({ change: Type.String() })),
        // The train's calls work on the project's home only, which runs it (refused `not-home: …` elsewhere).
        /**
         * Pauses the project's train for `reason` (default `you paused it`): a round under way lets its running turns
         * finish, but nothing lands and no new round starts, until Resume. Pausing a paused train changes its reason.
         */
        pause: method(Type.Object({ reason: Type.Optional(Type.String()) })),
        /** Lets a paused train run: Resume, and Retry of a train the merge agent's trouble paused. */
        resume: method(Type.Object({})),
        /** Brings task `taskId` back from sitting out: it is eligible again, and a round starts. */
        retry: method(Type.Object({ taskId: Type.String() })),
      },
    },
  },
});

/** A local bookmark under a task's namespace (`meddle/task/<id>/`) in one project's replica; "" when conflicted. */
export const TaskBookmarkSchema = Type.Object({ project: Type.String(), name: Type.String(), changeId: Type.String() });

/** A change of a task's line in one project (`TaskChange`). */
export const TaskChangeSchema = Type.Object({
  change: Type.String(),
  commit: Type.String(),
  /** The description's first line. */
  description: Type.String(),
  files: Type.Number(),
  added: Type.Number(),
  removed: Type.Number(),
  empty: Type.Boolean(),
  conflicted: Type.Boolean(),
  /** The line bookmark's commit: the workspace's working copy as of its last snapshot (a turn's end). */
  workingCopy: Type.Boolean(),
});

/** A task's changes in one of its projects (`ProjectChanges`). */
export const ProjectChangesSchema = Type.Object({
  /** The project's id. */
  project: Type.String(),
  name: Type.String(),
  /** A local bookmark on the task's base commit (the project's default branch first), else its short change id. */
  start: Type.String(),
  /** Whether the line's bookmark is conflicted; its changes are then not listed. */
  conflicted: Type.Boolean(),
  /** The commit the line leaves its start at, which `All changes` is diffed from; null without the line. */
  from: Nullable(Type.String()),
  /** The line's changes since its start, newest first. */
  changes: Type.Array(TaskChangeSchema),
});

/**
 * One sub-agent of a task, as served on its `TaskObject` (`servedAgents`). `id` is the `local_agent` task id and
 * `toolUseId` the call that first started it; `seq` is that `task_started`'s, how far back the thread must load to
 * show the agent's row. `startedAt` is when the current piece of work began (first start or follow-up). `commands` is
 * the agent's own live background commands. `orphaned`: stopped because its Claude Code process went (no live turn to
 * run it, or a later turn's process started), not by a notice.
 */
export const AgentEntrySchema = Type.Object({
  id: Type.String(),
  toolUseId: Type.String(),
  seq: Type.Number(),
  description: Type.String(),
  agentType: Nullable(Type.String()),
  background: Type.Boolean(),
  parent: Nullable(Type.String()),
  state: Type.Union([Type.Literal("running"), Type.Literal("completed"), Type.Literal("failed"), Type.Literal("stopped")]),
  orphaned: Type.Boolean(),
  /**
   * While running: the latest step, or the descriptions of the commands it waits on ("Waiting on N commands" if none
   * has one).
   */
  doing: Nullable(Type.String()),
  commands: Type.Number(),
  tools: Type.Number(),
  tokens: Type.Number(),
  ms: Type.Number(),
  startedAt: Type.String(),
  endedAt: Nullable(Type.String()),
});
export type AgentEntry = Type.Static<typeof AgentEntrySchema>;

export const TaskObject = remote("meddle.task", {
  version: 1,
  input: Type.Object({ id: Type.String() }),
  host: hostNamed("node"),
  variants: {
    default: {
      state: {
        manifest: TaskManifestSchema,
        state: TaskStateSchema,
        pending: Type.Array(PendingApprovalSchema),
        /**
         * What the task was sent and has not started on, oldest first: steers its running turn has not taken yet, then
         * prompts waiting for its next turn (one turn each). A text leaves it as it enters the log. The texts only, for
         * a dashboard older than `queuedPrompts`.
         */
        queued: Type.Array(Type.String()),
        /** `queued` as the prompts themselves, each text with its attachments. */
        queuedPrompts: Type.Array(PromptSchema),
        lastSeq: Type.Number(),
        permissionMode: Nullable(Type.String()),
        /** The model and effort chosen for the task; null where its turns take the pool's defaults. */
        model: Nullable(Type.String()),
        effort: Nullable(Type.String()),
        /** `usage` and `modelUsage` of the latest `result`. */
        contextUsage: Type.Unknown(),
        /**
         * The task's sub-agents, running ones first (newest first), then the rest (last ended first). One the log leaves
         * running is served `stopped` once the task has no live turn. A node older than this serves no `agents`: read a
         * missing member as an empty list.
         */
        agents: Type.Array(AgentEntrySchema),
        /**
         * How many of `agents` run. Its own member so that the sidebar, reading only this, does not re-render at every
         * progress frame; its reference to the task is still sent `agents`' deltas. A node older than this serves no
         * `agentsRunning`: read a missing member as 0.
         */
        agentsRunning: Type.Number(),
        /** The context the latest main-thread API call sent, and its model (`TaskContextSchema`). */
        context: TaskContextSchema,
        /** The task's move in progress: to which node, the step it is at, and the error failing it (if any). */
        move: Nullable(Type.Object({ to: Type.String(), phase: Type.String(), error: Nullable(Type.String()) })),
        /** The node a `moved` task went to. */
        movedTo: Nullable(Type.String()),
        /** The node an `archived` task was archived on (its archive is there); null for any other. */
        archivedOn: Nullable(Type.String()),
        /**
         * Whether the task's work is accepted, as its node last checked: a pushed branch contains its line for every
         * project of it (`accepted`: archived once idle), for some only (`partly`), or for none (`no`).
         */
        acceptance: Type.Union([Type.Literal("accepted"), Type.Literal("partly"), Type.Literal("no")]),
        /**
         * Whether the user accepted the task for its project's train, and still has it queued: when (ISO) and the
         * project's id; null when it is not queued. Read from the task's own line row, which its holder writes, so it
         * moves with the task. A node older than this serves no `queue`: read a missing member as null. `then`: what
         * the task, accepted to continue, is sent once its work has landed, its text and attachments, and whose it is
         * (`user`, given with the accept; `agent`, left by its agent through `ready`); null for nothing, and missing
         * from a node older than it.
         */
        queue: Nullable(Type.Object({
          queuedAt: Type.String(),
          project: Type.String(),
          then: Type.Optional(Nullable(Type.Object({
            text: Type.String(),
            attachments: Type.Array(AttachmentSchema),
            by: Type.Union([Type.Literal("user"), Type.Literal("agent")]),
          }))),
        })),
        /**
         * Every local bookmark under the task's namespace, per project (its id) in the manifest's order: the project's
         * own and the side bookmarks. Re-read when projects change, when the task changes state, and every 60 s.
         */
        bookmarks: Type.Array(TaskBookmarkSchema),
        /**
         * The task's changes in each of its projects, in the manifest's order (a project jj cannot read left out); re-read
         * like `bookmarks`. [] while the task is not live here (moved, archived).
         */
        changes: Type.Array(ProjectChangesSchema),
        /** When the task's row last changed (ISO): its state, settings or title; what the dashboard sorts by. */
        activityAt: Type.String(),
      },
      methods: {
        /**
         * Sends the task a prompt, its text and `attachments` (none when absent): a steer into its running turn, a
         * prompt for its next turn when the running one can no longer take it (both `queued` until started), or a new
         * turn when it is idle. Refused `a prompt needs text or an attachment` for a blank text with none, for an
         * attachment as `TaskRunner.prompt` refuses it (`bad attachment: …`, `attachment <name> is not on any online
         * node`, …), and while the task is not live here (moved, archived, being received) or is being archived or
         * restored. `queued`: the prompt waits to be taken (logged as a `user` event when it is) rather than starting a
         * turn.
         */
        prompt: method(
          Type.Object({ text: Type.String(), attachments: Type.Optional(Type.Array(AttachmentSchema)) }),
          Type.Object({ queued: Type.Boolean() }),
        ),
        /** Renames the task; refused for a blank title and while it is not live here (moving, moved, archived). */
        rename: method(Type.Object({ title: Type.String() })),
        interrupt: method(Type.Object({})),
        /**
         * Sends what the running turn has not taken now, as Claude Code's "send now" does: every steer, in order, into
         * the turn when Claude Code can fit it in, or else the turn is cut short for them. Does nothing without a
         * running turn; refused while the task is not live here.
         */
        sendNow: method(Type.Object({})),
        /**
         * Takes back what the task has been sent and not started on (`queuedPrompts`), for the composer to edit: answers
         * the prompts it withdrew, oldest first, each with its attachments. One Claude Code takes meanwhile, or whose
         * turn is starting, stays. Refused while the task is not live here.
         */
        takeBackQueued: method(Type.Object({}), Type.Object({ prompts: Type.Array(PromptSchema) })),
        /**
         * Drops a message from another task's agent queued for the task (`entry`, as `queuedPrompts` lists it): it is
         * not the user's to take back. Refused when no such message is queued. A node older than this method has none.
         */
        dropQueued: method(Type.Object({ entry: PromptSchema })),
        /**
         * Accepts the task: queues it on its project's train, where its work waits to land on the project's default
         * branch. Idle and running tasks can be accepted; accepting a queued task changes nothing. Refused `nothing to
         * land: the task's work is already on <branch>`, `send or clear the waiting prompts first`, `accept handles one
         * project for now; push to land the rest`, `a merge task lands with its train`, and while the task is not live
         * here (moved, archived, being received) or is moving. With `continue`, the task is not archived once its work
         * lands: it continues on the branch's new commit (Accept & continue). With `then` too, a prompt (its text and
         * attachments, refused as `prompt` refuses them), the task is sent it once its work has landed; refused `then
         * needs continue` without `continue`, and none when its text is blank and it has no attachments. A node older
         * than `then` drops it (its summary has no `acceptThen`).
         */
        accept: method(Type.Object({
          continue: Type.Optional(Type.Boolean()),
          then: Type.Optional(Type.Object({ text: Type.String(), attachments: Type.Array(AttachmentSchema) })),
        })),
        /**
         * Takes the task off its project's train. A task not queued stays as it is; refused while it is not live here.
         * Input of the user's that runs in an accepted task does the same (a prompt, a steer, Send now, Retry);
         * answering an approval does not.
         */
        unqueue: method(Type.Object({})),
        /** Runs the task's turn again after repeated crashes parked it, or, for an idle task that has had a turn, starts one that carries on from it (after an interrupt or a failure); rejects otherwise. */
        retry: method(Type.Object({})),
        approve: method(Type.Object({ requestId: Type.String(), updatedInput: Type.Optional(Type.Record(Type.String(), Type.Unknown())) })),
        deny: method(Type.Object({ requestId: Type.String(), message: Type.String(), interrupt: Type.Optional(Type.Boolean()) })),
        answerQuestion: method(Type.Object({ requestId: Type.String(), answers: Type.Record(Type.String(), Type.String()) })),
        setPermissionMode: method(Type.Object({ mode: PermissionModeSchema })),
        setModel: method(Type.Object({ model: Type.Optional(Type.String()) })),
        setEffort: method(Type.Object({ effort: Type.String() })),
        /**
         * Moves the task to node `nodeId`; with `now`, a running turn is interrupted rather than waited for. Rejects
         * with the reason when the move is refused; resolves once it has started (`move` follows it).
         */
        moveTo: method(Type.Object({ nodeId: Type.String(), now: Type.Boolean() })),
        /**
         * Cancels the task's move while it waits for the turn or hands the task over: the task stays here, its turn
         * untouched. Rejects once the target has the task (`too late to cancel: …`) or when it is not moving.
         */
        cancelMove: method(Type.Object({})),
        /** Makes the task's move, while it waits for the running turn, interrupt the turn ("move now") instead. */
        moveNow: method(Type.Object({})),
        /**
         * Archives the idle task on its node: its folder goes, its rows stay, and its lines stay as rows held by that
         * node, archived. Rejects with the reason when refused.
         */
        archive: method(Type.Object({})),
        /**
         * Restores an archived task: `node` null places it over the roster like a new task of its projects (nodes a
         * move would refuse left out); `"here"` or this node's id restores it on the node holding the archive; another
         * member's id moves it there from the archive. Answers the node it is on, or is on its way to.
         */
        restore: method(Type.Object({ node: Nullable(Type.String()) }), Type.Object({ nodeId: Type.String() })),
        /** Deletes an archived or moved task's rows and archive from its node; refused for any other. */
        delete: method(Type.Object({})),
        // The reads of the task's changes: not held while an update awaits confirmation. Refused `moved: …` or
        // `archived: …` while the task is not live here, `project: …` for a project not of the task, and with the code
        // of a `ChangesError` (`bad-id: …`, `outside: …`, `not-a-file: …`, `too-large: …`).
        /** Change `change`'s diff in git's format: against its parent, or from `from` (a project's `from`, for the whole line). */
        changeDiff: method(Type.Object({ project: Type.String(), change: Type.String(), from: Type.Optional(Type.String()) }), Type.String()),
        /** The file `path` (from the repo's root) at `rev` (a change or commit id, or `<id>-` its parent); null when absent there. */
        changeFile: method(Type.Object({ project: Type.String(), rev: Type.String(), path: Type.String() }), Nullable(Type.String())),
        /** The file at `path` (absolute, in one of the task's workspaces) as it is on disk now; null when absent. */
        workspaceFile: method(Type.Object({ path: Type.String() }), Nullable(Type.String())),
      },
    },
  },
});

/**
 * Progress frames, as `type` or `type:subtype`: a stream delta, a spinner's thinking estimate, a tool's elapsed time,
 * the session going busy and idle. A session's window and the thread leave them out.
 */
export const PROGRESS_KINDS: readonly string[] = [
  "stream_event",
  "tool_progress",
  "system:thinking_tokens",
  "system:hook_progress",
  "system:task_progress",
  "system:session_state_changed",
];

/** Whether a message is one of the `PROGRESS_KINDS`. */
export function isProgress(m: { type?: unknown; subtype?: unknown }): boolean {
  return PROGRESS_KINDS.includes(typeof m.subtype === "string" ? `${String(m.type)}:${m.subtype}` : String(m.type));
}

/**
 * Whether a message ends a turn in which Claude never ran: Claude Code wakes the session on a background task's notice
 * it does not pass on (an agent pausing for its own commands), and ends the wake at once. Neither the thread nor a
 * notification says anything of it.
 */
export function isEmptyTurnEnd(m: { type?: unknown; subtype?: unknown; num_turns?: unknown }): boolean {
  return m.type === "result" && m.subtype === "success" && m.num_turns === 0;
}

/** What streams in a running turn after the last event in its log; null when nothing is streaming. */
const LiveSchema = Nullable(Type.Object({
  text: Type.String(),
  thinking: Type.String(),
  block: Type.Optional(Type.String()),
  tool: Type.Optional(Type.String()),
}));
export type Live = Type.Static<typeof LiveSchema>;

/**
 * A task's session: its event log as a window of the newest events, what streams after them, and its earlier events
 * on request. `view` says what the events are shaped for (`shaper` in src/state/lean.ts): none gives them as logged
 * (the CLI's), with a window of 200; `detailed` without thinking signatures and the fields no view reads (`UNREAD`),
 * `compact` also with the input and output of the plain tools cut, each event it cut marked `cut`, either with a
 * window of 50. Each view is an object of its own, its window shaped once for all who hold it.
 */
export const SessionObject = remote("meddle.session", {
  version: 1,
  input: Type.Object({
    taskId: Type.String(),
    view: Type.Optional(Type.Union([Type.Literal("detailed"), Type.Literal("compact")])),
  }),
  host: hostNamed("node"),
  variants: {
    default: {
      state: {
        /**
         * The newest events (200 held without a view, 50 with one), progress frames (`PROGRESS_KINDS`) left out, in
         * the object's view.
         */
        window: Type.Array(EventSchema),
        /** The seq of the window's oldest event; 0 when it is empty. */
        fromSeq: Type.Number(),
        /**
         * Text and thinking streamed since the last event in the window, and the kind of content block streaming
         * (`thinking`, `text`, `tool_use`, …), with a tool call's name; a thinking block streams no text when the
         * API leaves it out. Older nodes send no `block`.
         */
        live: LiveSchema,
      },
      methods: {
        /** The newest `limit` events (no progress frames) before `beforeSeq`, oldest first, in the object's view. */
        loadEarlier: method(Type.Object({ beforeSeq: Type.Number(), limit: Type.Number() }), Type.Array(EventSchema)),
        /**
         * For each tool call id (the first 20), the event that holds it, reduced to its `tool_use` blocks, and the
         * events holding those blocks' results: oldest first, each once, as `detailed` gives them, never cut. An id
         * no event holds gives nothing. What a thread refers to and does not hold, fetched without the pages between.
         */
        calls: method(Type.Object({ ids: Type.Array(Type.String()) }), Type.Array(EventSchema)),
        /** The events at `seqs` (the first 400) as `detailed` gives them, never cut: a run's rows opened in Compact. */
        whole: method(Type.Object({ seqs: Type.Array(Type.Number()) }), Type.Array(EventSchema)),
      },
    },
  },
});

// ─── the node host's private cells ───

/** A `ProjectObject`'s one cell, which its state members derive from. */
export const ProjectViewSchema = Type.Object({ ...ProjectSchema.properties, contextLoaded: Type.Boolean() });

/** What a `TaskObject` keeps from its task's event log. */
export const TaskLogSchema = Type.Object({
  lastSeq: Type.Number(),
  permissionMode: Nullable(Type.String()),
  contextUsage: Type.Unknown(),
  context: TaskContextSchema,
});
export type TaskLog = Type.Static<typeof TaskLogSchema>;

/**
 * An agent as the log has it: no `commands` (served ones work those out), and `state` is the last notice's, or
 * `stopped` and `orphaned` when a later turn started while it ran or waited on its own commands (a new process: the
 * old one's are gone). `runSeq` is the seq of its latest `task_started`, wakes included.
 */
export const AgentRecordSchema = Type.Object({
  ...Type.Omit(AgentEntrySchema, ["commands"]).properties,
  runSeq: Type.Number(),
});
export type AgentRecord = Type.Static<typeof AgentRecordSchema>;

/**
 * What a `TaskObject` keeps of its task's agents from its event log: the seq of the latest `turn_started`, every
 * agent, and the descriptions of each agent's live background commands by its id (since that turn started: its
 * process's; "" for one with none).
 */
export const AgentLogSchema = Type.Object({
  turnSeq: Type.Number(),
  agents: Type.Array(AgentRecordSchema),
  commands: Type.Record(Type.String(), Type.Array(Type.String())),
});
export type AgentLog = Type.Static<typeof AgentLogSchema>;

/**
 * What a `SessionObject` keeps from its task's event log, shaped for its view; `lastSeq` counts `stream_event`s too.
 */
export const SessionViewSchema = Type.Object({
  lastSeq: Type.Number(),
  window: Type.Array(EventSchema),
  live: LiveSchema,
});
export type SessionView = Type.Static<typeof SessionViewSchema>;

// ─── the pool ───

/** An iroh endpoint address in JSON form (`WireAddr`): `id` is the node id. */
export const WireAddrSchema = Type.Object({ id: Type.String(), relay: Nullable(Type.String()), direct: Type.Array(Type.String()) });

/**
 * What a node reports about itself to the rest of the pool (`NodeSummary`). `running`, `limit`, `projects`,
 * `attachments` and `mergeStarts` are optional: an older meddle sends none of them, and they read as 0, 0, [], false
 * and false (`withSummaryDefaults`).
 */
/** A node's link with one peer (`PeerLink`). */
export const PeerLinkSchema = Type.Object({
  relay: Type.Boolean(),
  rttMs: Nullable(Type.Number()),
  behindSince: Nullable(Type.String()),
  closed: Nullable(Type.String()),
});

export const NodeSummarySchema = Type.Object({
  hostname: Type.String(),
  version: Type.String(),
  claudeCodeVersion: Type.String(),
  hostsTasks: Type.Boolean(),
  taskCount: Type.Number(),
  /** Tasks in state `running` or `waiting`. */
  running: Type.Optional(Type.Number()),
  /** How many tasks may run at once; 0 is no limit. */
  limit: Type.Optional(Type.Number()),
  /** Every project the node holds, its own and its replicas of others'. */
  projects: Type.Optional(Type.Array(ProjectInfoSchema)),
  /** Whether the node takes prompts with attachments. */
  attachments: Type.Optional(Type.Boolean()),
  /** Whether the node starts a task on a merge of several commits (`Start.parents`). */
  mergeStarts: Type.Optional(Type.Boolean()),
  /** Whether the node takes Accept & continue (`accept`'s `continue`): an older one would drop it and archive the task. */
  acceptContinue: Type.Optional(Type.Boolean()),
  /**
   * Whether the node takes a prompt for after the work lands with Accept & continue (`accept`'s `then`): an older one
   * would drop it.
   */
  acceptThen: Type.Optional(Type.Boolean()),
  /** Whether the node takes a permission mode with a new task (`createTaskAt`'s `permissionMode`): an older one would drop it. */
  createPermissionMode: Type.Optional(Type.Boolean()),
  /** Its link with each peer it is connected to, by node id. */
  links: Type.Optional(Type.Record(Type.String(), PeerLinkSchema)),
});

/** One node of the pool's roster (`RosterRow`). */
export const RosterRowSchema = Type.Object({
  nodeId: Type.String(),
  hostname: Type.String(),
  status: Type.Union([Type.Literal("member"), Type.Literal("removed")]),
  updatedAt: Type.String(),
  addedBy: Type.String(),
  summary: Nullable(NodeSummarySchema),
  lastSeenAt: Nullable(Type.String()),
  lastAddr: Nullable(WireAddrSchema),
  /** The newest report by a member of a connection with the node, and the address it saw (absent from older nodes). */
  reachedAt: Type.Optional(Nullable(Type.String())),
  reachedAddr: Type.Optional(Nullable(WireAddrSchema)),
});

/** One pool setting as replicated (`SettingRow`); `value: null` is an unset. */
export const SettingRowSchema = Type.Object({
  key: Type.String(),
  value: Nullable(Type.String()),
  updatedAt: Type.String(),
  setBy: Type.String(),
});

/**
 * One login token's metadata as replicated and shown (`TokenMeta` in src/token.ts), never its value. Plain strings, so
 * that one malformed row from a peer is dropped by `mergeTokens` rather than failing the whole state.
 */
export const TokenMetaSchema = Type.Object({
  id: Type.String(),
  label: Type.String(),
  setAt: Type.String(),
  setBy: Nullable(Type.String()),
  /** `ok`, `exhausted` (until `until`) or `disabled`. */
  status: Type.String(),
  until: Nullable(Type.String()),
  detail: Nullable(Type.String()),
  updatedAt: Type.String(),
  removed: Type.Boolean(),
  /** Where the token sits in the order (ascending); absent from a node of a meddle before ranks. */
  rank: Type.Optional(Type.Number()),
  expiresAt: Type.String(),
});

/**
 * Where a task's line points, as pool sync carries it (`LineRow` in src/pool/rows.ts): `commit` null is released.
 * Plain numbers, so that a row with a seq that is not an integer is dropped by `mergeLineRows` rather than failing the
 * whole state.
 */
export const LineRowSchema = Type.Object({
  project: Type.String(),
  task: Type.String(),
  name: Type.String(),
  holder: Type.String(),
  epoch: Type.Number(),
  seq: Type.Number(),
  commit: Nullable(Type.String()),
  base: Type.Array(Type.String()),
  archived: Type.Boolean(),
  /** When the task was queued for the project's train, null for not queued; absent from a node of a meddle before queues. */
  queuedAt: Type.Optional(Nullable(Type.String())),
  /** Whether the queued task continues once its work lands (Accept & continue); absent from a node of a meddle before it. */
  continues: Type.Optional(Type.Boolean()),
  /**
   * What the task, queued to continue, is sent once its work has landed (`Then`), null for nothing; absent from a node
   * of a meddle before it. `by` a plain string, so that a row with a value this meddle does not know is dropped by
   * `mergeLineRows` rather than failing the whole state.
   */
  then: Type.Optional(Nullable(Type.Object({
    text: Type.String(), attachments: Type.Array(AttachmentSchema), by: Type.String(),
  }))),
});

/**
 * Where a node puts a branch, as pool sync carries it (`BranchRow` in src/pool/rows.ts): `commit` null is deleted,
 * `drops` the `(node, seq)` rows it replaced. Plain numbers, as `LineRowSchema`.
 */
export const BranchRowSchema = Type.Object({
  project: Type.String(),
  branch: Type.String(),
  node: Type.String(),
  seq: Type.Number(),
  commit: Nullable(Type.String()),
  drops: Type.Array(Type.Object({ node: Type.String(), seq: Type.Number() })),
});

export const PoolNodeSchema = Type.Object({
  nodeId: Type.String(),
  hostname: Type.String(),
  status: Type.Union([Type.Literal("member"), Type.Literal("removed")]),
  online: Type.Boolean(),
  version: Type.String(),
  claudeCodeVersion: Type.String(),
  hostsTasks: Type.Boolean(),
  taskCount: Type.Number(),
  /** Tasks in state `running` or `waiting` (0 for a node of an older meddle). */
  running: Type.Number(),
  /** How many tasks may run at once; 0 is no limit (and what a node of an older meddle shows). */
  limit: Type.Number(),
  /** Every project the node holds ([] for a node of an older meddle). */
  projects: Type.Array(ProjectInfoSchema),
  /** Whether the node takes prompts with attachments (false for a node of an older meddle). */
  attachments: Type.Boolean(),
  /** Whether the node takes Accept & continue (false for a node of an older meddle). */
  acceptContinue: Type.Boolean(),
  /**
   * Whether the node takes a prompt for after the work lands with Accept & continue (false for a node of an older
   * meddle).
   */
  acceptThen: Type.Boolean(),
  /** Its link with each peer it is connected to, by node id, as it last reported them ({} for a node of an older meddle). */
  links: Type.Record(Type.String(), PeerLinkSchema),
  lastSeenAt: Nullable(Type.String()),
  /**
   * Not heard of (no connection, no member reporting one, no lighthouse listing) for longer than the pool's
   * `roster.forget`: not dialed, and placement counts its work as lost. It rejoins by proving the secret.
   */
  gone: Type.Boolean(),
  /**
   * The connection this node holds with it, null when none (and for this node): the node id that dialed it and the
   * node's session on it. Two nodes hold the same connection when they agree on the dialer and each names the other's
   * session.
   */
  link: Type.Optional(Nullable(Type.Object({ dialer: Type.String(), session: Type.String() }))),
});

/** What one node asks of another (principal `peer:<nodeId>` only); bulk goes over `git` and `blob` streams. */
export const PeerObject = remote("meddle.peer", {
  version: 1,
  input: Type.Object({}),
  host: hostNamed("node"),
  variants: {
    peer: {
      state: {
        /** The projects this node holds, its own and its replicas of others'. */
        projects: Type.Array(ProjectInfoSchema),
        claudeCodeVersion: Type.String(),
        hostsTasks: Type.Boolean(),
      },
      methods: {
        /** The project with this id, or null when this node does not hold it. */
        projectInfo: method(Type.Object({ id: Type.String() }), Nullable(ProjectInfoSchema)),
        /**
         * Prepares to receive a task from the caller: merges the task's line rows the caller sends (`lineRows`, its
         * last write of them), sets the task's bookmarks from them (their commits fetched by id) and provisions it as
         * `receiving`. `ok: false` says why it was refused (versions, no task root, a task already here, …).
         */
        receiveTask: method(
          Type.Object({ manifest: TaskManifestSchema, claudeCodeVersion: Type.String(), lineRows: Type.Array(LineRowSchema) }),
          Type.Object({ ok: Type.Boolean(), reason: Type.Optional(Type.String()) }),
        ),
        /** Makes a task received from the caller live here, running `followUp` and its queued prompts one turn each. */
        activateTask: method(Type.Object({ taskId: Type.String(), followUp: Nullable(Type.String()) }), Type.Object({ ok: Type.Boolean() })),
        /** Removes a task still being received from the caller. */
        abandonTask: method(Type.Object({ taskId: Type.String() })),
        /**
         * Creates task `taskId` here for the caller (a member; anyone else is refused `forbidden`) from the starts the
         * caller resolved, then starts its first turn with `prompt` and `attachments` when the text is not blank or
         * there are attachments. Refused like a local create: no task root, no usable token, a task `taskId` already
         * here, …. `nameFromPrompt`: `title` is made up, and the task is renamed from `prompt` once Haiku answers,
         * unless it was renamed meanwhile (`TaskRunner.nameFromPrompt`); a node older than this field keeps `title`.
         */
        createTaskAt: method(
          Type.Object({
            title: Type.String(),
            taskId: Type.String(),
            starts: Type.Array(StartSchema),
            prompt: Nullable(Type.String()),
            /**
             * Files on the first prompt, each in a blob store of the pool (fetched from there); none when absent. A
             * node older than this field drops them: the caller sends none to a node that does not say it takes them.
             */
            attachments: Type.Optional(Type.Array(AttachmentSchema)),
            nameFromPrompt: Type.Optional(Type.Boolean()),
            model: Type.Optional(Type.String()),
            effort: Type.Optional(Type.String()),
            /**
             * Set before the first prompt is. A node older than this field drops it: the caller sends one only to a
             * node that says it takes one (`createPermissionMode`).
             */
            permissionMode: Type.Optional(PermissionModeSchema),
            /**
             * Makes it a merge task of the merge train (`TaskManifest.merge`). A node older than this field drops it:
             * the train sends a merge task only to a node that starts tasks on merges (`mergeStarts`), which has it.
             */
            merge: Type.Optional(MergeOfSchema),
          }),
          Type.Object({ manifest: TaskManifestSchema }),
        ),
        /**
         * Every line row and branch row this node holds of project `projectId` (a member only; `forbidden` otherwise):
         * what a node catching up on one project asks each peer, rather than waiting for pool sync.
         */
        rowsOf: method(
          Type.Object({ projectId: Type.String() }),
          Type.Object({ lineRows: Type.Array(LineRowSchema), branchRows: Type.Array(BranchRowSchema) }),
        ),
        /** Whether this node has task `id` (a `moved` row, left by a task that went on, is not having it). */
        taskHeld: method(Type.Object({ id: Type.String() }), Type.Boolean()),
        /**
         * Runs a turn of the merge train's on task `taskId` here for the caller (a member only; `forbidden` otherwise),
         * `kind` with prompt `text`, and answers how it went once it has ended (`TaskRunner.trainTurn`): the conductor
         * drives tasks on other nodes so. A train turn already running there is joined. Refused as `trainTurn` refuses.
         * A node older than this method has none.
         */
        trainTurn: method(
          Type.Object({ taskId: Type.String(), kind: TrainTurnKindSchema, text: Type.String() }),
          TrainTurnOutcomeSchema,
        ),
        /**
         * How each of `taskIds` stands for the merge train here (`TaskRunner.trainStatus`; a member only, `forbidden`
         * otherwise): what the conductor reads to tell which queued tasks are eligible. A node older than this method
         * has none.
         */
        trainTasks: method(Type.Object({ taskIds: Type.Array(Type.String()) }), Type.Array(TrainTaskStatusSchema)),
        /**
         * Abandons the empty leftovers `commits` of task `taskId` here, where its workspace sees them as its own, and
         * writes its lines (`TaskRunner.abandonLeftovers`; a member only). Refused as that refuses.
         */
        abandonLeftovers: method(Type.Object({ taskId: Type.String(), commits: Type.Array(Type.String()) })),
        /**
         * Takes task `taskId` off its train's queue for `reason` (`TaskRunner.unqueue`; a member only): what the
         * conductor does when the task leaves the train. A task not queued stays as it is.
         */
        unqueueTask: method(Type.Object({ taskId: Type.String(), reason: Type.String() })),
        /**
         * Discards merge task `taskId` here: its turn interrupted, the task archived and deleted
         * (`TaskRunner.discardMergeTask`; a member only). Refused for a task that is no merge task.
         */
        discardTask: method(Type.Object({ taskId: Type.String() })),
        /**
         * The tasks held here that another task's agent can message (`TaskRunner.listLive`; a member only): live, not a
         * merge task. What a node's `Messenger` lists for `ListAgents`. A node older than this method has none.
         */
        tasks: method(Type.Object({}), Type.Array(Type.Object({ id: Type.String(), title: Type.String(), state: Type.String() }))),
        /**
         * Hands a message from task `from`'s agent to task `to`'s here (`TaskRunner.message`; a member only): written
         * into its running turn, a turn started for it, or queued for its next. Refused as that refuses. A node older
         * than this method has none.
         */
        message: method(
          Type.Object({ to: Type.String(), from: PeerFromSchema, text: Type.String() }),
          Type.Union([Type.Literal("delivered"), Type.Literal("waking"), Type.Literal("queued")]),
        ),
      },
    },
  },
});

export const PoolObject = remote("meddle.pool", {
  version: 1,
  input: Type.Object({}),
  host: hostNamed("node"),
  variants: {
    /** Dashboards and the CLI (principal `local`, `cli`, …). */
    default: {
      state: {
        /** The pool's id (the public key its name and secret derive), or "" while this node has no pool secret. */
        poolId: Type.String(),
        poolName: Type.String(),
        self: Type.String(),
        /** This node's session: its process, as its proofs to other nodes name it. */
        session: Type.Optional(Type.String()),
        nodes: Type.Array(PoolNodeSchema),
        /** The login tokens in the order turns try them, removed ones left out. */
        tokens: Type.Array(TokenMetaSchema),
        /** The token a turn starting now would use on this node, or null when none is usable. */
        activeTokenId: Nullable(Type.String()),
        /** Members report more than one meddle or Claude Code version. */
        mixedVersions: Type.Boolean(),
        /** The pool's settings with a value, by key, with the node that last set each and when. */
        settings: Type.Array(
          Type.Object({ key: Type.String(), value: Type.String(), setBy: Type.String(), updatedAt: Type.String() }),
        ),
        /** The model and effort of a task that chose none: `defaults.model` and `defaults.effort`, else the fallback. */
        defaults: Type.Object({ model: Type.String(), effort: Type.String() }),
      },
      methods: {
        /** The pool row or the roster changed on this node (the CLI wrote it): re-read it and act on it. */
        poolChanged: method(Type.Object({})),
        /** Removes a node from the pool: every member cuts it off and refuses it until it is allowed again. */
        remove: method(Type.Object({ nodeId: Type.String() })),
        /** Makes a removed node a member again, for the whole pool. */
        allow: method(Type.Object({ nodeId: Type.String() })),
        /** The tokens changed on this node (written by the CLI); re-read them and tell the pool. */
        tokenChanged: method(Type.Object({})),
        /**
         * Makes the token with this full id usable again (`ok`, its `until` and `detail` cleared) and tells the pool;
         * refuses `no such token: <id>` for an id this node does not list or lists as removed
         * (`no such token` when it is not an id at all).
         */
        enableToken: method(Type.Object({ id: Type.String() })),
        /**
         * Puts the token with full id `id` just before or just after the one with full id `before` or `after` (exactly
         * one of them) and tells the pool; refuses `give one of before and after`, `no such token: <id>` for an id this
         * node does not list or lists as removed (`no such token` when it is not an id at all), and
         * `cannot move a token before or after itself`.
         */
        moveToken: method(Type.Object({ id: Type.String(), before: Type.Optional(Type.String()), after: Type.Optional(Type.String()) })),
        /** Sets a pool setting; refuses an invalid key, a reserved env name or an invalid value. */
        setSetting: method(Type.Object({ key: Type.String(), value: Type.String() })),
        /** Unsets a pool setting. */
        unsetSetting: method(Type.Object({ key: Type.String() })),
      },
    },
    /** Other nodes (principal `peer:<nodeId>`). */
    peer: {
      state: {
        roster: Type.Array(RosterRowSchema),
        /** Every token row, removed ones included, so that a removal replicates. */
        tokens: Type.Array(TokenMetaSchema),
        settings: Type.Array(SettingRowSchema),
        /** Every line row and every branch row this node holds, of every project. */
        lineRows: Type.Array(LineRowSchema),
        branchRows: Type.Array(BranchRowSchema),
      },
      methods: {
        /** The value of a token this node lists (not removed); refuses non-members and any other id. */
        fetchToken: method(Type.Object({ id: Type.String() }), Type.Object({ value: Type.String() })),
      },
    },
  },
});

/** A project on the removed list (`RemovedProject`): its id and the name it had, when it was removed and the node that removed it. */
export const RemovedProjectSchema = Type.Object({
  id: Type.String(), name: Type.String(), removedAt: Type.String(), removedBy: Type.String(),
});

/**
 * The projects removed from the pool (`removed.ts`): a type of its own rather than members of `PoolObject`, so that a
 * node binds an older peer's `PoolObject` all the same. A node of a meddle older than it does not serve it.
 */
export const RemovedProjectsObject = remote("meddle.removed-projects", {
  version: 1,
  input: Type.Object({}),
  host: hostNamed("node"),
  variants: {
    /** Dashboards and the CLI (principal `local`, `cli`, …). */
    default: {
      state: {
        /** The removed list, by when each project was removed, then its id. */
        removed: Type.Array(RemovedProjectSchema),
      },
      methods: {
        /** Removes project `id` from the pool and answers its entry on the removed list. */
        remove: method(Type.Object({ id: Type.String() }), RemovedProjectSchema),
      },
    },
    /** Other nodes (principal `peer:<nodeId>`), which merge the list into theirs. */
    peer: {
      state: {
        /** The removed list, by when each project was removed, then its id. */
        removed: Type.Array(RemovedProjectSchema),
      },
    },
  },
});

export const UpdateStateSchema = Type.Union([
  Type.Literal("idle"), Type.Literal("staged"), Type.Literal("draining"), Type.Literal("swapped"), Type.Literal("healthy"),
  Type.Literal("failed"),
]);

const RolloutOutcomeSchema = Nullable(Type.Union([
  Type.Object({ status: Type.Literal("confirmed"), at: Type.String() }),
  Type.Object({ status: Type.Literal("failed"), at: Type.String(), node: Nullable(Type.String()), reason: Type.String() }),
]));

/** One participant of a rollout: where it is, and (draining) the tasks whose turns it waits for. */
export const RolloutParticipantSchema = Type.Object({
  node: Type.String(),
  state: UpdateStateSchema,
  /** What it is doing within its state (`fetching`, `preflight`, …), or null. */
  step: Nullable(Type.String()),
  reason: Nullable(Type.String()),
  drained: Type.Boolean(),
  waitingOn: Type.Array(Type.String()),
  online: Type.Boolean(),
  /** When its record about the rollout last changed (for `swapped`, the swap: its health deadline counts from it), or null. */
  at: Nullable(Type.String()),
});

/** The current rollout (open, or the newest done). */
export const RolloutSummarySchema = Type.Object({
  id: Type.String(),
  build: Type.String(),
  mode: Type.Union([Type.Literal("queued"), Type.Literal("forced")]),
  startedBy: Type.String(),
  startedAt: Type.String(),
  /** When it fails unless confirmed. */
  deadline: Type.String(),
  /** How long each participant has, from its swap, to report healthy. */
  healthMs: Type.Number(),
  platforms: Type.Array(Type.String()),
  outcome: RolloutOutcomeSchema,
  participants: Type.Array(RolloutParticipantSchema),
  /** While open: each participant not yet healthy (nor drained and ready), its state and the tasks whose turns it waits for. */
  waiting: Type.Array(Type.Object({
    node: Type.String(), state: UpdateStateSchema, step: Nullable(Type.String()), turns: Type.Array(Type.String()),
  })),
});

/** A node's build and update state, as the rollout channel last told this node. */
export const NodeBuildSchema = Type.Object({
  node: Type.String(),
  build: Type.String(),
  platform: Type.String(),
  state: UpdateStateSchema,
  reason: Nullable(Type.String()),
  step: Nullable(Type.String()),
  /** Its update is its own, catching up with a confirmed rollout. */
  late: Type.Boolean(),
  /** Why it cannot be updated (a checkout, a binary it cannot replace, no guard in its unit), or null. */
  blocked: Nullable(Type.String()),
  /** A binary on a build other than the pool's: it is out of the pool's work until it has caught up (the red dot). */
  mismatched: Type.Boolean(),
  /** What is wrong with its binary (replaced on disk since it started, or not its build's), or null: a red dot too. */
  binary: Nullable(Type.String()),
  at: Type.String(),
});

/** Pool updates as dashboards and the CLI see them (`meddle update`): builds, the current rollout, the last failure. */
export const UpdateObject = remote("meddle.update", {
  version: 1,
  input: Type.Object({}),
  host: hostNamed("node"),
  variants: {
    default: {
      state: {
        self: Type.String(),
        build: Type.Object({ buildId: Type.String(), platform: Type.String() }),
        /** The build the pool runs (its newest confirmed rollout's), or null before the first rollout. */
        poolBuild: Nullable(Type.String()),
        rollout: Nullable(RolloutSummarySchema),
        /** The newest rollout when it failed, until another starts. */
        lastFailure: Nullable(Type.Object({
          rollout: Type.String(), build: Type.String(), node: Nullable(Type.String()), reason: Type.String(), at: Type.String(),
        })),
        /** This node runs a new build not yet confirmed: it accepts no input until the pool confirms or rolls back. */
        awaitingConfirmation: Type.Boolean(),
        /** Why turns are held on this node, or null. */
        held: Nullable(Type.String()),
        nodes: Type.Array(NodeBuildSchema),
      },
      methods: {
        /**
         * Rolls these binaries out to the pool (their files on this machine, read by the node), or with `force` and no
         * binaries (or the open rollout's) forces the open rollout. `withinMs` overrides the pool's `update.within`.
         * Refused before anything changes as `Updater.startRollout` says.
         */
        start: method(
          Type.Object({
            binaries: Type.Array(Type.Object({
              path: Type.String(), buildId: Type.String(), platform: Type.String(), sha256: Type.String(), size: Type.Number(),
            })),
            force: Type.Boolean(),
            withinMs: Type.Optional(Type.Number()),
          }),
          Type.Object({ rollout: Type.String(), build: Type.String(), escalated: Type.Boolean(), participants: Type.Array(Type.String()) }),
        ),
      },
    },
  },
});

/** Where a node's copy of a synced scope is (`HeadRow`, src/pool/heads.ts). */
export const HeadRowSchema = Type.Object({
  scope: Type.String(), node: Type.String(), seq: Type.Number(), commit: Nullable(Type.String()), rule: Type.Number(),
  seed: Nullable(Type.String()), edited: Type.Boolean(),
});

/** How one synced scope stands on a node (`ScopeState`, src/scopes/sync.ts). */
export const ScopeStateSchema = Type.Object({
  scope: Type.String(),
  head: Nullable(Type.String()),
  /** Peer heads not merged yet. */
  behind: Type.Number(),
  waiting: Type.Array(Type.Object({ node: Type.String(), why: Type.Union([Type.Literal("fetch"), Type.Literal("rule"), Type.Literal("seed")]) })),
});

/**
 * The heads of the synced scopes (the profile, each project's memory): a type of its own rather than members of
 * `PoolObject`, so that a node binds an older peer's `PoolObject` all the same. A node of a meddle older than it does not
 * serve it.
 */
export const ScopeHeadsObject = remote("meddle.scope-heads", {
  version: 1,
  input: Type.Object({}),
  host: hostNamed("node"),
  variants: {
    /** Dashboards and the CLI (principal `local`, `cli`, …): how each scope stands here. */
    default: {
      state: {
        scopes: Type.Array(ScopeStateSchema),
      },
    },
    /** Other nodes (principal `peer:<nodeId>`), which merge the rows into theirs. */
    peer: {
      state: {
        /** Every admitted head row this node holds, by scope and node. */
        heads: Type.Array(HeadRowSchema),
      },
    },
  },
});

/** This node's standing in the pool's profile (src/profile.ts): `none` before it has a profile repo. */
export const ProfileStandingSchema = Type.Union([Type.Literal("legacy"), Type.Literal("seed"), Type.Literal("pool"), Type.Literal("none")]);

/** The pool's profile on this node, for the CLI and dashboards (principal `local`, `cli`, …); no peer view. */
export const ProfileObject = remote("meddle.profile", {
  version: 1,
  input: Type.Object({}),
  host: hostNamed("node"),
  variants: {
    default: {
      state: {
        /**
         * `legacy`: an older meddle's profile, this node's alone until an import; `seed`: seeded from this machine's
         * `~/.claude`, yielding to the pool's; `pool`: the pool's.
         */
        standing: ProfileStandingSchema,
      },
      methods: {
        /**
         * Makes the profile laid out in `dir` (like `~/.claude`; this node's own profile when absent) the pool's, and
         * answers the commit (`importProfile`).
         */
        import: method(Type.Object({ dir: Type.Optional(Type.String()) }), Type.Object({ commit: Type.String() })),
      },
    },
  },
});
