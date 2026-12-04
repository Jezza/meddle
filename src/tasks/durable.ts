import { existsSync } from "node:fs";
import { mkdir, readFile, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createServer, type Server } from "node:net";
import { randomBytes } from "node:crypto";
import type { Database } from "bun:sqlite";
import type { PermissionMode, Query, SDKMessage, SdkMcpToolDefinition } from "@anthropic-ai/claude-agent-sdk";
import { forbidden, isChordError } from "@earendil-works/chord";
import { awaitWithContext, BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { defineTask, type Harness, type TaskInspection, type TaskRuntime } from "@earendil-works/pi-durable";
import type { NodeConfig } from "../config";
import { attachmentProblem, inlined, isPeerPrompt, promptOf, queueEntry, type Attachment, type PeerFrom, type PeerPrompt, type Prompt } from "../blobs/attachment";
import { materialize, promptContent } from "../blobs/content";
import { BlobFetcher } from "../blobs/pool";
import { BlobStore } from "../blobs/store";
import { Approvals } from "../engine/approvals";
import { HUMAN, InputQueue } from "../engine/input";
import { PeerInbox } from "../engine/peer-inbox";
import { findSocket, type PeerSocket } from "../engine/peer-socket";
import type { EngineInput } from "../engine/options";
import { resultError, runTurn, type MeddleEvent, type SendNowOutcome, type TokenFault } from "../engine/session";
import { askTitle, type TitleFile } from "../engine/title";
import { abandon, bookmarkForget, bookmarkSet, changeId, changesIn, jj } from "../jj";
import { checkTaskRoot, paths } from "../paths";
import { shortId } from "../pool/ids";
import { DESCRIBE_PROMPT, FALLBACK_EFFORT, FALLBACK_MODEL } from "../pool/settings";
import { dedupe } from "../pool/report";
import type { PoolRuntime } from "../pool/runtime";
import { Messenger } from "./messenger";
import { applyProject } from "../projects/applier";
import { loadProjectSettings, parseContext, withTaskRules } from "../projects/context";
import type { ScopeSync } from "../scopes/sync";
import type { StreamReader } from "../pool/frames";
import { getProject, listProjects, type Project } from "../projects/project";
import { defaultBranchCommit } from "../projects/starts";
import { awaitLine, holdLineRows, reclaimLineRows, releaseLineRows, writeLineRows } from "../projects/lines";
import {
  branchChanges, lineChanges, listLineRows, mergeLineRows, setQueued, setThen, writeLineRow, type LineRow, type LineRowIn,
  type Then,
} from "../pool/rows";
import { withProjectLocks } from "../projects/locks";
import { ensureServiceRepo, type ReplicaDeps } from "../projects/replicas";
import { place, placementCandidates } from "../pool/placement";
import { isRemoved } from "../pool/removed";
import {
  appendEvent, lastSeq, latestEventOfType, listEventsBetween, listEventsOfKinds, listEventsTail, listPromptAttachments,
  type EventRecord,
} from "../store/events";
import { SqliteSessionStore } from "../store/session-store";
import {
  clearTaskLog,
  countRunningTasks,
  deleteTask,
  getTask,
  getTaskSettings,
  listLiveTasks,
  listTasks,
  queuedOf,
  updateTask,
  updateTaskSettings,
  type TaskRow,
  type TaskSettings,
} from "../store/records";
import { markToken, pickToken } from "../token";
import { recordUsage, usageReadingOf } from "../token-usage";
import { repoKey, serialised } from "../serial";
import { claudeCodeVersion } from "../version";
import {
  declineReason, TRAIN_TOOLS, trainOutcome, trainServer, trainToolList, type TrainTurnKind, type TrainTurnOutcome,
} from "../train/tools";
import { MeddleTrain } from "../train/train";
import { acceptanceOf, branchTips, containedIn, effectiveHead, type Acceptance, type BranchTips, type LineName } from "./accept";
import { readArchive, unpackArchiveFiles, writeArchive } from "./archive";
import { readManifest, taskGlob, taskNamespace, transcriptPath, writeManifest, type ManifestProject, type Start, type TaskManifest } from "./manifest";
import { MeddleMove, releaseFolder, type MoveInput } from "./move";
import { promptTitle } from "./names";
import { checkReceivedManifest, COMMIT_ID, dropWorkspace, provisionFromManifest, provisionTask, refreshClaudeMd, SAFE_ID } from "./provision";
import { adoptTranscriptSlot, importTask, type Receipt } from "./transfer";

export type TaskState = "idle" | "running" | "waiting" | "receiving" | "moving" | "moved" | "archived";

/**
 * One turn's input: its prompt's text and attachments (an input stored by an older meddle has no `attachments`: none).
 * `freshAfter` (the first turn of a task received from another node, and every train turn): the cut-off check looks
 * only at events after this seq, so a turn the sender ended (by moving the task), or one before the train's, is never
 * taken for one this node must carry on. `train`: a turn of the merge train's (`trainTurn`), run in `auto` with
 * meddle's train tools, its prompt logged as meddle's; what it logged after `freshAfter` says how it went. `landed`: a
 * turn of the prompt kept for after the task's work landed, on `branch` at `commit` (`#continueOnBranch`): Claude Code
 * is told so before the prompt (`landedNote`), and `by` says whose the prompt is, the agent's logged as meddle's.
 */
export type TurnInput = {
  taskId: string; prompt: string; attachments?: Attachment[]; freshAfter?: number; train?: { kind: TrainTurnKind };
  landed?: { branch: string; commit: string; by: Then["by"] };
  /**
   * Messages from other tasks' agents, written into the turn's Claude Code through its socket. With them, an empty
   * `prompt` with no attachments is none: the turn is the messages' alone, and Claude Code starts it as it takes them.
   */
  messages?: PeerPrompt[];
  /** With `messages`: the seq the task's log was at when the turn was made; a rerun counts what was taken after it. */
  messagesAfter?: number;
};
/**
 * Where a turn is. `tokenRetries`: how often `run` was entered again after the turn's token failed it (at most once). A
 * checkpoint stored by an older meddle has none: read it as 0.
 */
type TurnCheckpoint = { phase: "run"; tokenRetries?: number } | { phase: "finish" };
/** Installed by `openHarness`: how a phase finds the Harness it runs in. */
export type MeddleHooks = { harness(): Harness };

/** Test hooks of a runner. */
export type RunnerHooks = {
  /** Called as `activateTask` starts, before anything else; a throw fails the call. */
  beforeActivate?(taskId: string): void | Promise<void>;
  /** Called once `activateTask` made the task live, before it answers. */
  afterActivate?(taskId: string): void | Promise<void>;
  /** Called as `receiveTask` starts its work on the task (after its checks, in the task's serialised section). */
  beforeReceive?(taskId: string): void | Promise<void>;
  /** Called once `create` made the task, before it answers; a throw fails the call, and the task stays. */
  afterCreate?(taskId: string): void | Promise<void>;
  /** Called as a failed move restores the task's state; a throw stands for a failure there. */
  beforeRestore?(taskId: string): void | Promise<void>;
  /**
   * Called in a move's `prepare` once the task is marked moving, before the step commits; `signal` aborts when the
   * Harness closes (a test stops the node there).
   */
  afterEnterMove?(taskId: string, signal: AbortSignal): void | Promise<void>;
  /** Called once a turn's `token_fault` with `rerun: true` is in the log, before the `run` phase enters itself again. */
  afterTokenFault?(taskId: string): void | Promise<void>;
  /** Called once what a steer sends Claude Code is made, before the steer goes into the turn's input. */
  afterSteerContent?(taskId: string): void | Promise<void>;
  /** Called with what a turn's Claude Code is started with (`#engineInput`), before it starts. */
  engineInput?(taskId: string, input: Omit<EngineInput, "prompt" | "canUseTool" | "onPermissionDenied">): void;
  /** Called with the tools a train turn's `meddle` server serves, as wired (`#engineInput`): a test calls them so. */
  trainTools?(taskId: string, tools: SdkMcpToolDefinition<any>[]): void;
  /** The time a move gives the target to answer `activateTask` (default 30 s). */
  callMs?: number;
  /** The time a stop for a removed project (`stopForRemoval`) waits for each task's archive, move or turns to end (default 60 s). */
  removalStopMs?: number;
  /**
   * Called as `trainTurn` starts, before anything else: an outcome it answers is the turn's, and no turn runs (a test
   * stands in for the agent so); undefined lets the turn run.
   */
  trainTurn?(taskId: string, kind: TrainTurnKind, text: string): Promise<TrainTurnOutcome | undefined> | TrainTurnOutcome | undefined;
};

/**
 * What a pool update holds on this node (`Updater`), each the reason given to whatever is refused or kept waiting:
 * `turns`, no turn starts (prompts queue, a parked turn is not retried); `work`, no move, archive or restore starts;
 * `hosting`, no task is created or received here. `moveTo(id)` says why a task may not move to member `id` (its build
 * differs from this node's), or null.
 */
/** A refusal for what keeps this node from taking a task (`TaskRunner.hostingProblem`). */
export function hostingRefusal(problem: { reason: string; held: boolean }): string {
  return problem.held ? `this node takes no tasks now: ${problem.reason}` : `this node does not host tasks: ${problem.reason}`;
}

export type RunnerHolds = { turns: string | null; work: string | null; hosting: string | null };

/**
 * A train turn refused because a pool update holds turns here (`trainTurn`): the message is the hold's reason. The
 * merge train waits for the hold to lift rather than count it against the task.
 */
export class TurnsHeld extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "TurnsHeld";
  }
}

/** A move of a task in progress here: where to, the step it is at, and the error that is failing it (if any). */
export type MoveState = { to: string; phase: string; error: string | null };

/**
 * A task queued on its project's train: when the user accepted it, the project's id, and what it is sent once its work
 * has landed (`then`, null for nothing; only a task accepted to continue has one).
 */
export type TaskQueue = { queuedAt: string; project: string; then: Then | null };

/** A prompt given with an accept for after the work lands (`accept`'s `then`): its text, and attachments (or none). */
type GivenThen = { text: string; attachments?: Attachment[] };

/** What Claude Code is told, before the prompt kept for after the task's work landed, of where it landed. */
export function landedNote(branch: string, commit: string): string {
  return `Your work landed on ${branch} at ${commit.slice(0, 12)}; your workspace is a new change on it.`;
}

/**
 * How a task stands for the merge train on its holder (`trainStatus`): `idle`, a train turn could start on it now;
 * `train`, a turn of the train's runs on it; `busy`, anything else keeps it (its own turn, prompts waiting, a move or an
 * archive); `absent`, it is not live there. `title` is the task's, null when it is absent.
 */
export type TrainTaskStatus = { taskId: string; state: "idle" | "busy" | "train" | "absent"; title: string | null };

/** A project of a task accepted to continue, whose work landed on its default branch `branch`, at `commit`. */
type Landing = { p: ManifestProject; branch: string; commit: string };

/**
 * Why a task left the queue: the user's Unqueue; input of the user's that runs in it; its archive (or delete); its
 * work landed and it continues (Accept & continue).
 */
export const UNQUEUED_BY_USER = "you unqueued it";
export const UNQUEUED_BY_INPUT = "you sent it a prompt";
export const UNQUEUED_ARCHIVED = "archived";
export const UNQUEUED_LANDED = "landed";
/** Why a task leaves the queue when the user took it off, or got what was asked: no news to tell, nothing to keep. */
export const UNQUEUED_AS_ASKED: ReadonlySet<string> = new Set([UNQUEUED_BY_USER, UNQUEUED_BY_INPUT, UNQUEUED_ARCHIVED, UNQUEUED_LANDED]);

export type RunnerDeps = {
  claudePath?: string;
  claudeRuntime?: "bun" | "node";
  extraEnv?: Record<string, string>;
  /**
   * The node's pool. With it, tasks get a service repo of each project, write their lines as rows (`writeLineRows`)
   * as their agents work and at every turn end, and sync memory around turns; without it, the runner keeps to this
   * node.
   */
  pool?: PoolRuntime;
  /** Where `meddle: git: …` lines go (each distinct line at most once a minute); default `console.error`. */
  log?(line: string): void;
  /** Tests only. */
  hooks?: RunnerHooks;
};

/** One TaskRunner per Harness; a phase may start before its runner exists, so it waits for it. */
type RunnerSlot = PromiseWithResolvers<TaskRunner> & { bound: boolean };
const runners = new WeakMap<Harness, RunnerSlot>();

function runnerSlot(harness: Harness): RunnerSlot {
  let slot = runners.get(harness);
  if (slot === undefined) {
    slot = { ...Promise.withResolvers<TaskRunner>(), bound: false };
    runners.set(harness, slot);
  }
  return slot;
}

/** The TaskRunner of the Harness a phase of a meddle task runs in. */
export async function runnerFor(runtime: { hooks: TaskRuntime<unknown, unknown, unknown, MeddleHooks>["hooks"] }, context: Context): Promise<TaskRunner> {
  let harness: Harness | undefined;
  await runtime.hooks.each("harness", (get) => { harness = get(); });
  if (harness === undefined) throw new Error("the meddle extension is not installed");
  return awaitWithContext(runnerSlot(harness).promise, context);
}

/** What a rerun of a cut-off turn sends into the resumed session instead of the turn's prompt. */
export const CARRY_ON_PROMPT =
  "The meddle service restarted while you were working on the previous message. Continue where you left off; do not redo work that is already done.";

/** What the rerun of a turn whose token failed it sends into the resumed session instead of the turn's prompt. */
export const TOKEN_RETRY_PROMPT =
  "The previous attempt at this message failed because the login it used hit a usage limit; meddle switched to another login. If you had not started on it, start now; otherwise continue where you left off and do not redo finished work.";

/** What a retry of an idle task's last turn (one the user interrupted, or that failed) sends into its session. */
export const RETRY_PROMPT =
  "The previous turn did not finish: it was interrupted or failed. Continue where you left off; do not redo work that is already done.";

/** How long a token that hit a limit the SDK gave no reset time for is left alone. */
const EXHAUSTED_DEFAULT_MS = 3600_000;

/**
 * One Claude Code turn of a task. `run` drives the turn; a rerun after a crash resumes the task's
 * session and tells Claude to carry on. A turn whose token failed it (a usage limit, a refused login) enters `run` once
 * more, through a sleep until now, with the next token. `finish` does the bookkeeping once the turn is over, so a rerun
 * from there skips the turn.
 */
export const MeddleTurn = defineTask<TurnInput, TurnCheckpoint, null, MeddleHooks>({
  name: "meddle.turn",
  version: 1,
  initial: () => ({ phase: "run", tokenRetries: 0 }),
  phases: {
    // Commits nothing before the turn ends: a commit would be progress to pi-durable and start its restart count
    // over, so a turn that kept crashing the process would never park. Whether this is a rerun comes from the log.
    // A token rerun is a sleep, which is progress too; it happens at most once per turn (`tokenRetries`).
    run: async (task, runtime, context) => {
      const runner = await runnerFor(runtime, context);
      const checkpoint = task.state.checkpoint;
      const tokenRetries = checkpoint.phase === "run" ? checkpoint.tokenRetries ?? 0 : 0;
      const outcome = await runner.runTurnPhase(task.input, tokenRetries, context);
      if (outcome === "rerun") {
        await runtime.sleepUntil(runtime.now(), { phase: "run", tokenRetries: 1 }, context);
        return;
      }
      await runtime.commit(() => ({ status: "running", checkpoint: { phase: "finish" } }), context);
    },
    finish: async (task, runtime, context) => {
      const runner = await runnerFor(runtime, context);
      await runner.finishTurnPhase(task.input.taskId, context);
      await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), context);
      runner.completeTurn(task.input.taskId);
    },
  },
  abort: async (task, runtime, context) => {
    const runner = await runnerFor(runtime, context);
    runner.abortTurnPhase(task.input.taskId, task.input.freshAfter ?? 0);
    await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
  },
});

type LiveTurn = {
  query: Query;
  queue: InputQueue;
  sendNow: () => Promise<SendNowOutcome | undefined>;
  takeBack: () => Promise<Prompt[]>;
  state: "running" | "waiting";
  /** A turn of the train's: the user's prompts wait for it, and Send now has nothing to send into it. */
  train?: TrainTurnKind;
  /** The messages from other tasks' agents written into the turn (`message`). */
  inbox: PeerInbox;
};

/** How long a turn interrupted by a "move now" has to end before it is closed. */
const INTERRUPT_GRACE_MS = 15_000;

/** How long a turn end's apply of a project may spend fetching commits its rows name that are not here yet. */
const APPLY_AT_TURN_END_MS = 5000;
/** How long creating, receiving or restoring a task waits for each of its lines' rows and commits to be here. */
const AWAIT_LINE_MS = 30_000;
/** How long after an agent's file-changing tool call its task's lines are written (`PostToolUse`, once per window). */
const LINE_DEBOUNCE_MS = 5000;
/** How long after a check of a task's acceptance that lacked a commit a row names it is made again. */
const ACCEPT_RETRY_MS = 15_000;
/** How often an accepted idle task whose turn the Harness still holds (a failed turn) looks again for it gone. */
const ACCEPT_TURN_POLL_MS = 500;
/** How often a stop for a removed project (`stopForRemoval`) looks again for an archive, a move or a turn of the task gone. */
const STOP_POLL_MS = 250;
/** How long a stop for a removed project waits for a task's archive, move or turns to end before it defers the task. */
const STOP_FOR_REMOVAL_MS = 60_000;

/** The key that serialises a task's receive, import, activation and abandonment (exported for tests). */
export function taskKey(taskId: string): string {
  return `task\0${taskId}`;
}

function messageOf(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).replace(/\s+/g, " ").trim();
}

/** Creates tasks and drives their turns as durable `meddle.turn` tasks on one Harness. */
export class TaskRunner {
  readonly approvals = new Approvals();
  /** This node's files (the ones attached to prompts), and the way to fetch those it lacks from its pool, once it has one. */
  readonly blobs: BlobFetcher;
  #cfg: NodeConfig;
  #db: Database;
  #harness: Harness;
  #deps: RunnerDeps;
  #sessionStore: SqliteSessionStore;
  #live = new Map<string, LiveTurn>();
  /**
   * The primary project of each task whose turn is live, from its start to the end of its `finish`, so whether a project
   * is live here needs no manifest.
   */
  #primaries = new Map<string, string>();
  #scopeSync: ScopeSync | null = null;
  /** The tasks whose memory was brought in step before a first turn here (in this process). */
  #memorySynced = new Set<string>();
  #pool: PoolRuntime | undefined;
  #log: (line: string) => void;
  /** Tasks whose new `meddle.turn` is being created or has not started running yet. */
  #pending = new Set<string>();
  /** The queued prompt `startQueued` is starting a task's turn with, until it has left `queued`. */
  #starting = new Map<string, Prompt>();
  /**
   * Tasks whose last turn of messages alone failed: their queued messages wait for the next turn something else starts
   * (a prompt, or a new message), rather than starting one that would fail the same way.
   */
  #parkedMessages = new Set<string>();
  /** What carries this node's tasks' messages (`#messengerNow`), with the pool it was made for. */
  #messenger: { messenger: Messenger; pool: PoolRuntime | undefined } | undefined;
  /** The socket Claude Code sends its receipts for messages to (`#messageSocket`), once listening. */
  #receipts: { path: string; server: Server } | undefined;
  #eventListeners = new Set<(taskId: string, seq: number, message: SDKMessage | MeddleEvent) => void>();
  #stateListeners = new Set<(taskId: string, state: TaskState) => void>();
  #queuedListeners = new Set<(taskId: string) => void>();
  #liveListeners = new Set<(taskId: string) => void>();
  /** Per task, the `queued` its listeners were last told (JSON); none told means `[]`. */
  #toldQueued = new Map<string, string>();
  /**
   * The moves of tasks running here (decision 11). While a task is in it, its turns do not write its state, prompts are
   * queued and the rest is refused; its row says `moving` for a restart and the dashboard.
   */
  #moving = new Map<string, MoveState>();
  /** Tasks whose move waiting for the turn was told to interrupt it (`hurryMove`). */
  #hurried = new Set<string>();
  /** Tasks whose move is being aborted because it was cancelled (`cancelMove`), not because it failed. */
  #cancelling = new Set<string>();
  #moveListeners = new Set<(taskId: string, move: MoveState | null) => void>();
  #manifestListeners = new Set<(taskId: string, manifest: TaskManifest) => void>();
  /** Told whenever a task's stored settings (model, effort, permission mode) change here. */
  #settingsListeners = new Set<(taskId: string) => void>();
  /** Woken whenever a turn of the task ends (completed, failed or aborted): a move waits for it. */
  #turnWaiters = new Map<string, Set<() => void>>();
  /** Tasks being archived: until the row says `archived`, no turn or move of them starts. */
  #archiving = new Set<string>();
  /** Tasks being restored here (`restoreHere`): no restore-move of them starts meanwhile. */
  #restoring = new Set<string>();
  /**
   * Per task, the write of its lines its agent's last file-changing tool call scheduled (`#filesChanged`), and the
   * write in flight: one at a time, so that a turn end's write is never overtaken by an earlier one.
   */
  #lineWrites = new Map<string, { timer: ReturnType<typeof setTimeout> | undefined; running: Promise<void> }>();
  /** Per live task held here, whether its work is accepted, as its last check found (`acceptance`). */
  #acceptance = new Map<string, Acceptance>();
  /** Per task, the check of its acceptance running, and whether another was asked for meanwhile. */
  #acceptChecks = new Map<string, { again: boolean }>();
  /** Per task, the check of its acceptance made again later: the last one lacked a commit a row names. */
  #acceptRetries = new Map<string, ReturnType<typeof setTimeout>>();
  /** Per task, the continue on its branch tried again later (`ACCEPT_RETRY_MS`): the last one failed. */
  #continueRetries = new Map<string, ReturnType<typeof setTimeout>>();
  #acceptanceListeners = new Set<(taskId: string, acceptance: Acceptance) => void>();
  #queueListeners = new Set<(taskId: string, queue: TaskQueue | null, reason: string | null) => void>();
  #holdsListeners = new Set<(holds: RunnerHolds) => void>();
  /** Per task, the accepted idle task waiting for its turn to leave the Harness (`#awaitTurnGone`). */
  #acceptTurnWaits = new Set<string>();
  /** Tasks whose check lacked a commit a row names, and those whose lack is logged already (once per task). */
  #acceptPending = new Set<string>();
  #acceptPendingLogged = new Set<string>();
  /**
   * Per project, its branches as a check reads them (`branchTips`), computed once per change of its branch rows
   * (`#branchVersions`) for every task checked; a reading that lacked a commit is not kept.
   */
  #tips = new Map<string, { version: number; tips: Promise<BranchTips> }>();
  #branchVersions = new Map<string, number>();
  /** What a pool update holds here (`setHolds`); nothing until it says. */
  #holds: RunnerHolds = { turns: null, work: null, hosting: null };
  /** Why a task may not move to a member: a build other than this node's. */
  #moveProblem: (to: string) => string | null = () => null;
  /** Stops the checks of tasks' acceptance on row changes (`#watchAcceptance`). */
  #stopAcceptance: (() => void) | undefined;
  #closed = false;

  constructor(cfg: NodeConfig, db: Database, harness: Harness, deps: RunnerDeps) {
    this.#cfg = cfg;
    this.#db = db;
    this.#harness = harness;
    this.#deps = deps;
    this.#pool = deps.pool;
    this.blobs = new BlobFetcher(new BlobStore(paths(cfg).blobs), () => this.#pool?.net ?? null);
    const sink = deps.log ?? ((line: string) => console.error(line));
    this.#log = dedupe((line) => sink(line));
    this.#sessionStore = new SqliteSessionStore(db);
    const slot = runnerSlot(harness);
    if (slot.bound) throw new Error("this Harness already has a TaskRunner");
    slot.bound = true;
    slot.resolve(this);
    this.approvals.onChange(() => this.#syncWaiting());
    if (this.#pool !== undefined) {
      this.#sweepOrphans();
      this.#watchAcceptance();
    }
  }

  /**
   * Gives a runner built before the pool its pool, before any turn runs. Attaching the pool it already has is a no-op;
   * another one is refused.
   */
  attachPool(pool: PoolRuntime): void {
    if (this.#pool === pool) return;
    if (this.#pool !== undefined) throw new Error("this TaskRunner already has a pool");
    this.#pool = pool;
    this.#sweepOrphans();
    this.#watchAcceptance();
  }

  /**
   * Sets what a pool update holds here. Lifting the hold on turns starts each idle task's queued prompts; lifting
   * either hold checks again whether each task's work is accepted (an accepted task is archived then, or continues: one
   * with a prompt kept for after landing waits for turns too). Turns the Harness holds (cut off by a restart) resume
   * when the caller resumes the Harness.
   */
  setHolds(holds: RunnerHolds): void {
    const was = this.#holds;
    this.#holds = { ...holds };
    if (was.turns !== null && holds.turns === null) {
      for (const row of listLiveTasks(this.#db)) {
        this.startQueued(row.id).catch((err: unknown) => {
          this.#log(`meddle: task ${row.id}'s queued prompt did not start a turn after the update: ${messageOf(err)}`);
        });
      }
    }
    const lifted = (was.work !== null && holds.work === null) || (was.turns !== null && holds.turns === null);
    if (lifted) for (const row of listLiveTasks(this.#db)) this.#checkAcceptance(row.id);
    notify(this.#holdsListeners, (cb) => cb({ ...this.#holds }));
  }

  /** Called with what is held here whenever `setHolds` sets it. */
  onHolds(cb: (holds: RunnerHolds) => void): () => void {
    this.#holdsListeners.add(cb);
    return () => { this.#holdsListeners.delete(cb); };
  }

  /** Why a task may not move to member `to` (set by the node: builds that differ); null when it may. */
  setMoveCheck(check: (to: string) => string | null): void {
    this.#moveProblem = check;
  }

  /** What is held here now. */
  holds(): RunnerHolds {
    return { ...this.#holds };
  }

  /**
   * Why this node takes no task now, or null: its task root, jj or git not usable (`checkTaskRoot`), or a pool update
   * holding it (`held`). What placement, a receive, peers and the node's own state all go by.
   */
  async hostingProblem(): Promise<{ reason: string; held: boolean } | null> {
    const root = await checkTaskRoot(this.#cfg);
    if (!root.ok) return { reason: root.reason, held: false };
    return this.#holds.hosting === null ? null : { reason: this.#holds.hosting, held: true };
  }

  /** The Harness this runner drives its turns on; the merge train's conductor runs its rounds there too. */
  get harness(): Harness {
    return this.#harness;
  }

  /**
   * The tasks whose turns or moves are in flight here: live or pending turns, and the Harness's unfinished turns and
   * moves that can run (not parked; none while its scheduling is paused), and a round of a merge train's in flight
   * (`meddle.train`) as `train:<project id>`. What a queued update drains.
   */
  async busyTasks(): Promise<string[]> {
    const busy = new Set<string>([...this.#live.keys(), ...this.#pending]);
    const { scheduling, tasks } = await this.#harness.inspect(BACKGROUND_CONTEXT);
    if (scheduling === "running") {
      for (const t of tasks) {
        if (t.record.state.status === "terminal" || isParked(t)) continue;
        const kind = t.record.kind;
        if (kind === MeddleTrain.definition.name) busy.add(`train:${(t.record.input as { projectId: string }).projectId}`);
        if (kind !== MeddleTurn.definition.name && kind !== MeddleMove.definition.name) continue;
        busy.add((t.record.input as { taskId: string }).taskId);
      }
    }
    return [...busy].sort();
  }

  /** Lets the Harness run its tasks: turns cut off by a restart resume (with `CARRY_ON_PROMPT`), held moves go on. */
  resumeHarness(): void {
    this.#harness.resume();
  }

  /** Stops checking whether tasks' work is accepted, and drops the checks scheduled for later. */
  close(): void {
    this.#closed = true;
    this.#receipts?.server.close();
    this.#receipts = undefined;
    this.#stopAcceptance?.();
    this.#stopAcceptance = undefined;
    for (const timer of this.#acceptRetries.values()) clearTimeout(timer);
    this.#acceptRetries.clear();
    this.#tips.clear();
  }

  /**
   * Provisions task `taskId` (with no project, or several) from the starts the node asked resolved (`startAt`), in
   * order, the first the primary. With a pool, each project gets a service repo here when it has none
   * (`ensureServiceRepo`), each start's line must reach it first (`awaitLine`: its row, and its commit and every base
   * commit fetched: a start on a merge has several), and once the task is provisioned this node takes each line, one
   * epoch up, and applies the project (which forgets the line's remote ref now that the task's own bookmark holds it).
   * A merge task of the merge train (`merge`, on a start with parents) writes its lines from its workspace at once, so
   * that its line names the merge it starts on, not the merge's first parent. Refused for an id that is not one path
   * segment, or that a task here already has, and (`project <short id> was removed`) for a removed project: checked
   * holding the projects' locks (`withProjectLocks`) until the task's line rows are written, so that a removal waits.
   */
  async create(input: { title: string; taskId: string; starts: Start[]; merge?: TaskManifest["merge"] }): Promise<TaskManifest> {
    const { taskId, starts } = input;
    if (this.#holds.hosting !== null) throw new Error(`this node takes no tasks now: ${this.#holds.hosting}`);
    if (!SAFE_ID.test(taskId)) throw new Error(`invalid task id: ${taskId}`);
    if (getTask(this.#db, taskId) !== null) throw new Error(`task ${taskId} exists here`);
    if ((await pickToken(this.#cfg, this.#db)) === null) throw new Error("no usable token");
    const deps = this.#replicaDeps();
    const projectIds = starts.map((s) => s.projectId);
    // From the removed list's check to the task's line rows: a removal of one of its projects waits, or this refuses.
    const manifest = await withProjectLocks(projectIds, async () => {
      const removed = this.#removedProblem(projectIds);
      if (removed !== null) throw new Error(removed);
      const names = new Map<string, string>();
      for (const start of starts) {
        const project = deps === null ? getProject(this.#db, start.projectId) : await ensureServiceRepo(deps, start.projectId);
        if (project === null) throw new Error(`unknown project: ${start.projectId}`);
        names.set(start.projectId, project.name);
        if (deps === null) continue;
        const at = await awaitLine(deps, start.projectId, taskId, project.name, AWAIT_LINE_MS, { withBase: true });
        if (at !== start.commit) throw new Error(`the line of ${project.name} is not at ${start.commit.slice(0, 12)}`);
      }
      // A removal merged while the lines were awaited (its entry is written without the lock): refused before the task is.
      const late = this.#removedProblem(projectIds);
      if (late !== null) throw new Error(late);
      const manifest = await provisionTask(this.#cfg, this.#db, {
        title: input.title, taskId, starts, ...(input.merge === undefined ? {} : { merge: input.merge }),
      });
      if (deps !== null) {
        const self = deps.pool.identity.id;
        for (const start of starts) {
          const name = names.get(start.projectId)!;
          const row = listLineRows(this.#db, start.projectId, taskId).find((r) => r.name === name);
          if (row !== undefined && row.commit !== null) {
            writeLineRow(this.#db, { ...row, holder: self, epoch: row.epoch + 1 });
          }
        }
      }
      return manifest;
    });
    if (deps !== null) {
      for (const start of starts) {
        await applyProject(deps, start.projectId, APPLY_AT_TURN_END_MS).catch((err: unknown) => {
          this.#log(`meddle: apply: project ${shortId(start.projectId)} as ${taskId} was created failed: ${messageOf(err)}`);
        });
      }
      if (input.merge !== undefined) await this.writeTaskLines(taskId);
    }
    // The new task is live here: whoever lists this node's tasks hears of it, whichever node asked for it.
    this.#emitState(manifest.id, "idle");
    await this.#deps.hooks?.afterCreate?.(manifest.id);
    return manifest;
  }

  /**
   * Haiku's title for a new task whose first prompt is `prompt` (`askTitle`), run with this node's first usable token
   * and its Claude Code; null when no token is usable or the query failed. It does not mark the token: a turn will.
   * Haiku is shown each attachment's name, and the images a turn would get inline (`inlined`) as images, each fetched
   * from the pool when it is not here; one that cannot be had, or is not the size it says, goes by its name alone.
   */
  async askTitle(prompt: Prompt): Promise<string | null> {
    const picked = await pickToken(this.#cfg, this.#db);
    if (picked === null) return null;
    const inline = inlined(prompt.attachments);
    const files: TitleFile[] = [];
    for (const [i, a] of prompt.attachments.entries()) {
      const bytes = inline[i] ? await this.#blobBytes(a) : null;
      files.push(bytes === null ? { name: a.name } : { name: a.name, image: { type: a.type, data: bytes.toString("base64") } });
    }
    return askTitle(prompt.text, {
      cfg: this.#cfg,
      token: picked.value,
      ...(this.#deps.claudePath === undefined ? {} : { claudePath: this.#deps.claudePath }),
      ...(this.#deps.claudeRuntime === undefined ? {} : { claudeRuntime: this.#deps.claudeRuntime }),
      ...(this.#deps.extraEnv === undefined ? {} : { extraEnv: this.#deps.extraEnv }),
    }, files);
  }

  /** The bytes of `a`'s file, fetched from the pool when it is not here; null when it cannot be had or is not `a.size`. */
  async #blobBytes(a: Attachment): Promise<Buffer | null> {
    try {
      if (attachmentProblem(a) !== null || !(await this.blobs.ensure(a.hash))) return null;
      const bytes = await readFile(this.blobs.store.path(a.hash));
      return bytes.length === a.size ? bytes : null;
    } catch {
      return null;
    }
  }

  /** How many of this node's tasks are in state `running` or `waiting`. */
  running(): number {
    return countRunningTasks(this.#db);
  }

  /**
   * Steers the live turn with the prompt of `text` and `attachments`, or starts a new durable turn with it when the
   * task is idle; a busy task is never refused a prompt. A task's prompts are taken one at a time, in the order they
   * were sent: one waits for any earlier one's files to be fetched or written, so a prompt never overtakes another.
   * First every attachment must be valid (else `bad attachment: <why>`), its file here, fetched from the pool when it
   * is not (else `attachment <name> is not on any online node`), and the size it says (else `bad attachment: size does
   * not match its file`): a prompt refused for one queues nothing, and the next is taken as usual. Only an
   * attachment's `hash`, `name`, `type` and `size` are kept. A prompt sent while the task waits to move travels with
   * it, so one with attachments is refused when the node it goes to does not take them (`<host> runs a meddle that
   * takes no attachments`).
   * A steer goes into the turn's input, for Claude Code to take into the running turn at its next chance (or as a
   * turn of its own once that one ends), and is `queued` until it does. A turn of the train's (`trainTurn`) takes no
   * steer: a prompt sent while one runs or is pending waits for the task's next turn. A prompt the live turn can no
   * longer take (its input closed with its `result`), or for a turn that is being created, resumed by the Harness or
   * retried after it was parked (which this retries), is queued for the task's next turn. A task left `running` with
   * no turn here or in the Harness is idle again, and the prompt starts a turn. Answers `"turn"` when the prompt
   * started a turn, `"queued"` when it waits to be taken (a steer, or a prompt for a later turn).
   */
  prompt(taskId: string, text: string, attachments: Attachment[] = []): Promise<"turn" | "queued"> {
    // A chain of its own: never behind the task's receive, import or activation (`taskKey`).
    return serialised(`prompt\0${taskId}`, () => this.#prompt(taskId, text, attachments));
  }

  /**
   * Delivers a message from another task's agent (`from`) to the task's agent, as Claude Code's own peers do: written
   * into its running turn's Claude Code through its socket (`"delivered"`), or, when the task is idle, a turn started
   * for it alone, which Claude Code runs as it takes it (`"waking"`). Queued for the task's next turn (`"queued"`) when
   * that turn is the train's, has had its `result`, or when the task takes no turn now (prompts queued ahead, a turn
   * pending, a pool update's hold, a move whose queue it joins). Refused as `prompt` is. A message is never the user's
   * input: it does not take the task off the train's queue.
   */
  message(taskId: string, from: PeerFrom, text: string): Promise<"delivered" | "waking" | "queued"> {
    return serialised(`prompt\0${taskId}`, () => this.#message(taskId, { text, attachments: [], peer: from }));
  }

  async #message(taskId: string, p: PeerPrompt): Promise<"delivered" | "waking" | "queued"> {
    if (this.#refusePrompt(taskId, p) === "travels") {
      this.#enqueue(taskId, p);
      return "queued";
    }
    // Something new to say: the task's parked messages go with it.
    this.#parkedMessages.delete(taskId);
    const row = this.#row(taskId);
    let stale = false;
    if (row.state === "running" || row.state === "waiting") {
      const live = this.#live.get(taskId);
      if (live !== undefined) {
        // Not into a turn of the train's, nor one whose input closed with its `result`: it would never take it.
        if (live.train !== undefined || live.queue.ended) {
          await this.#enqueueNext(taskId, p);
          return "queued";
        }
        live.inbox.push(p);
        this.#emitQueued(taskId);
        return "delivered";
      }
      const turn = await this.#durableTurn(taskId);
      if (turn !== undefined && isParked(turn) && this.#holds.turns === null) await this.#harness.retryTask(turn.record.id, BACKGROUND_CONTEXT);
      if (turn !== undefined) {
        await this.#enqueueNext(taskId, p);
        return "queued";
      }
      stale = true;
    }
    if (queuedOf(this.#row(taskId)).length > 0 || this.#pending.has(taskId) || this.#holds.turns !== null) {
      if (stale) this.#setState(taskId, "idle");
      await this.#enqueueNext(taskId, p);
      return "queued";
    }
    this.#pending.add(taskId);
    try {
      if (stale) this.#setState(taskId, "idle");
      await this.#createTurn({ taskId, prompt: "", messages: [p], messagesAfter: lastSeq(this.#db, taskId) });
    } catch (err) {
      this.#pending.delete(taskId);
      throw err;
    }
    return "waking";
  }

  /**
   * The tasks held here that another task's agent can message: live (not archived, moved away or being received), not a
   * merge task. What `PeerObject.tasks` answers.
   */
  listLive(): Array<{ id: string; title: string; state: string }> {
    return listLiveTasks(this.#db)
      .filter((t) => t.state !== "archived" && t.state !== "moved" && t.state !== "receiving")
      .filter((t) => (JSON.parse(t.manifest) as TaskManifest).merge === undefined)
      .map((t) => ({ id: t.id, title: t.title, state: t.state }));
  }

  /**
   * Drops the first message from another task's agent queued for the task that equals `entry` (its text and sender);
   * throws `not a queued message` when none is queued. A prompt of the user's is taken back (`takeBackQueued`), never
   * dropped.
   */
  dropQueued(taskId: string, entry: Prompt): Promise<void> {
    return serialised(`prompt\0${taskId}`, async () => {
      this.#refuseElsewhere(taskId);
      let found = false;
      this.#db.transaction(() => {
        const queued = queuedOf(this.#row(taskId));
        const at = queued.findIndex((q) => isPeerPrompt(q) && Bun.deepEquals(q, entry));
        if (at === -1) return;
        found = true;
        updateTask(this.#db, taskId, { queued: queuedColumn([...queued.slice(0, at), ...queued.slice(at + 1)]) });
      })();
      if (!found) throw new Error("not a queued message");
      this.#emitQueued(taskId);
    });
  }

  /** What carries this node's tasks' messages: made again once the runner has a pool. */
  #messengerNow(): Messenger {
    if (this.#messenger === undefined || this.#messenger.pool !== this.#pool) {
      const pool = this.#pool;
      const messenger = new Messenger({
        selfId: pool?.identity.id ?? "",
        runner: this,
        ...(pool === undefined ? {} : { pool }),
        holderOf: (id) => listLineRows(this.#db, undefined, id)[0]?.holder ?? null,
      });
      this.#messenger = { messenger, pool };
    }
    return this.#messenger.messenger;
  }

  /** A turn's inbox for the messages written into its Claude Code, which listens at the task's socket (`#engineInput`). */
  #inboxFor(taskId: string): PeerInbox {
    const sessions = join(paths(this.#cfg).taskConfig(taskId), "sessions");
    const socket = paths(this.#cfg).taskSocket(taskId);
    return new PeerInbox((signal) => findSocket(sessions, socket, { signal }), (session) => this.#messageSocket(session));
  }

  /**
   * The socket Claude Code sends its receipts for messages to: one per runner, listening beside the first session
   * socket written to (Claude Code sends them only to a socket in its own socket dir). A receipt is logged on the task
   * whose live turn wrote the message; one that says it was dropped, expired or refused fails that message.
   */
  #messageSocket(session: PeerSocket): string {
    if (this.#receipts !== undefined) return this.#receipts.path;
    const path = join(dirname(session.path), `${process.pid}-${randomBytes(4).toString("hex")}.sock`);
    const server = createServer((c) => {
      let buf = "";
      c.on("data", (chunk) => { buf += chunk.toString(); });
      c.on("end", () => { for (const line of buf.split("\n")) this.#receipt(line); });
      c.on("error", () => {});
    });
    server.on("error", (err) => this.#log(`meddle: messages: the receipt socket failed: ${messageOf(err)}`));
    server.listen(path);
    server.unref();
    this.#receipts = { path, server };
    return path;
  }

  /** Handles one line Claude Code sent the receipt socket (see `#messageSocket`); anything else is ignored. */
  #receipt(line: string): void {
    let f: { type?: unknown; action?: unknown; orig_msg_id?: unknown; status?: unknown; reason?: unknown };
    try {
      f = JSON.parse(line);
    } catch {
      return;
    }
    if (f.type !== "control" || f.action !== "peer_message_status" || typeof f.orig_msg_id !== "string" || typeof f.status !== "string") return;
    const uuid = f.orig_msg_id;
    for (const [taskId, live] of this.#live) {
      if (!live.inbox.untaken().some((u) => u.uuid === uuid)) continue;
      this.#record(taskId, {
        type: "meddle", subtype: "peer_receipt", uuid, status: f.status,
        ...(typeof f.reason === "string" ? { reason: f.reason } : {}),
      });
      if (f.status === "dropped" || f.status === "expired" || f.status === "refused") live.inbox.fail(uuid, `the message was ${f.status}`);
      return;
    }
  }

  async #prompt(taskId: string, text: string, attachments: Attachment[]): Promise<"turn" | "queued"> {
    await this.#ensureAttachments(attachments);
    // A prompt starts a turn the task's parked messages go into.
    this.#parkedMessages.delete(taskId);
    // Whatever else a caller put on an attachment never reaches meddle's records (the queue, a turn's input, the log).
    const refs = attachments.map(({ hash, name, type, size }) => ({ hash, name, type, size }));
    const p: Prompt = { text, attachments: refs };
    if (this.#refusePrompt(taskId, p) === "travels") {
      this.#enqueue(taskId, p);
      return "queued";
    }
    const row = this.#row(taskId);
    let stale = false;
    if (row.state === "running" || row.state === "waiting") {
      const live = this.#live.get(taskId);
      // The train's turn takes no steer: the prompt waits for the task's next turn, the user's own.
      if (live !== undefined) return live.train === undefined ? this.#send(taskId, live.queue, p) : this.#enqueueNext(taskId, p);
      const turn = await this.#durableTurn(taskId);
      // Held: a parked turn waits for the hold to lift (retrying it would start it).
      if (turn !== undefined && isParked(turn) && this.#holds.turns === null) await this.#harness.retryTask(turn.record.id, BACKGROUND_CONTEXT);
      if (turn !== undefined) return this.#enqueueNext(taskId, p);
      stale = true;
    }
    // Prompts queued while the task moved run first, one turn each; this one waits its turn behind them.
    if (queuedOf(this.#row(taskId)).length > 0) {
      if (stale) this.#setState(taskId, "idle");
      return this.#enqueueNext(taskId, p);
    }
    // Reserved before the next await and until the turn runs, so neither a later prompt nor `startQueued` creates a
    // second turn meanwhile: a prompt waits for the next.
    if (this.#pending.has(taskId)) return this.#enqueueNext(taskId, p);
    // A pool update holds new turns: the prompt queues, and runs once the hold lifts.
    if (this.#holds.turns !== null) {
      if (stale) this.#setState(taskId, "idle");
      return this.#enqueueNext(taskId, p);
    }
    this.#pending.add(taskId);
    try {
      if (stale) this.#setState(taskId, "idle");
      await this.#createTurn({ taskId, prompt: text, attachments: refs });
    } catch (err) {
      this.#pending.delete(taskId);
      throw err;
    }
    this.#inputRuns(taskId);
    return "turn";
  }

  /**
   * Throws why the task takes no prompt now (see `prompt`): it is archived or being archived, being received, moved
   * away, being restored, moving past the point where its queue travels with it, or moving to a node that takes no
   * attachments when `p` has some. `"travels"`: it is moving, and `p` may only join the queue that goes with it.
   */
  #refusePrompt(taskId: string, p: Prompt): "here" | "travels" {
    const row = this.#row(taskId);
    if (row.state === "archived") throw new Error(`task is archived: ${taskId}`);
    if (this.#archiving.has(taskId)) throw new Error("task is being archived");
    refuseReceiving(row);
    refuseMoved(row);
    if (!this.#isMoving(row)) return "here";
    // A restore-move sends the archive's row, which has no queue: nothing sent meanwhile would travel.
    if (row.archived_on !== null) throw new Error("task is being restored; send it again once it has arrived");
    // Queued prompts travel with the task, and its export reads them once the handoff has begun: one sent after that
    // would be left behind.
    const move = this.#moving.get(taskId);
    if (move?.phase !== "prepare") throw new Error("task is moving; send it again once it has arrived");
    // It travels with the task: never to a node that would drop its attachments.
    if (p.attachments.length > 0) {
      const refusal = this.noAttachmentsOn(move.to);
      if (refusal !== null) throw new Error(refusal);
    }
    return "travels";
  }

  /**
   * Refuses a prompt unless every attachment is valid, then each one's file is here (fetched from the pool when it is
   * not), then each file is the size its attachment says, which is what decides whether it goes inline. See `prompt`.
   */
  async #ensureAttachments(attachments: readonly Attachment[]): Promise<void> {
    for (const a of attachments) {
      const problem = attachmentProblem(a);
      if (problem !== null) throw new Error(`bad attachment: ${problem}`);
    }
    for (const a of attachments) {
      if (!(await this.blobs.ensure(a.hash))) throw new Error(`attachment ${a.name} is not on any online node`);
    }
    for (const a of attachments) await this.#checkSize(a);
  }

  /** Throws `bad attachment: size does not match its file` unless the stored file is the size `a` says. */
  async #checkSize(a: Attachment): Promise<void> {
    const { size } = await stat(this.blobs.store.path(a.hash));
    if (size !== a.size) throw new Error("bad attachment: size does not match its file");
  }

  /**
   * Why node `to` must not be given prompts with attachments (its summary does not say it takes them, as an older
   * meddle's does not), or null: what a move and a new task's placement check.
   */
  noAttachmentsOn(to: string): string | null {
    const summary = this.#pool?.store.row(to)?.summary ?? null;
    if (summary?.attachments === true) return null;
    return `${summary?.hostname ?? shortId(to)} runs a meddle that takes no attachments`;
  }

  /**
   * Why node `to` must not be sent a start with `parents` (its summary does not say it starts a task on a merge, as an
   * older meddle's does not, and it would start on the first parent alone), or null: what a creation on another node
   * checks.
   */
  noMergeStartsOn(to: string): string | null {
    const summary = this.#pool?.store.row(to)?.summary ?? null;
    if (summary?.mergeStarts === true) return null;
    return `${summary?.hostname ?? shortId(to)} runs an older meddle`;
  }

  /**
   * Why node `to` must not be sent a new task with a permission mode (its summary does not say it takes one, as an
   * older meddle's does not, and it would drop it), or null: what a creation's placement and a creation on another
   * node check.
   */
  noPermissionModeOn(to: string): string | null {
    const summary = this.#pool?.store.row(to)?.summary ?? null;
    if (summary?.createPermissionMode === true) return null;
    return `${summary?.hostname ?? shortId(to)} runs an older meddle`;
  }

  /** Creates the task's next `meddle.turn`; the caller has reserved it in `#pending`. */
  async #createTurn(input: TurnInput): Promise<void> {
    const root = await this.#harness.root(BACKGROUND_CONTEXT);
    await root.commit((tx) => tx.createTask(MeddleTurn, input, { ownership: { kind: "conversation" } }), BACKGROUND_CONTEXT);
  }

  /**
   * Runs a turn of the merge train's on the task, `kind` with prompt `text`, and answers how it went (`trainOutcome`,
   * from what the turn logged, so a restart loses nothing). It is a durable turn like the user's, started apart from
   * their input, so the task stays on its queue: it runs in `auto` with meddle's train tools (`#engineInput`), its
   * prompt shows as meddle's, the user's prompts wait for it (`prompt`), and Send now has nothing to send into it. A
   * train turn of `kind` already running (one a restart cut off from the call that started it) is joined, whatever its
   * text; a train turn the restart limit parked has failed. Refused, before anything starts, as `#refuseElsewhere`
   * refuses, while the task is being archived, while it runs another turn (`task is running`: the user's, or the
   * train's of another kind) or has prompts waiting, and while a pool update holds turns (`TurnsHeld`).
   *
   * The agent's `decline` takes the task off its queue here, its holder, with the agent's reason, as it is logged
   * (`#engineInput`), whether or not a call waits for the turn: a call cut off by a restart, or one that never comes,
   * changes nothing, and the call's end takes it off no more (the user may have accepted it again meanwhile). Asked
   * again for a task turn of `kind` once the latest one ended declined, and the task is still off its queue, this
   * answers that decline and prompts no one: it is what a call cut off from that turn would have heard.
   */
  async trainTurn(taskId: string, kind: TrainTurnKind, text: string): Promise<TrainTurnOutcome> {
    // Only with the hook set: awaiting nothing would let a prompt sent just after onto the prompt chain first.
    const standIn = this.#deps.hooks?.trainTurn;
    if (standIn !== undefined) {
      const stood = await standIn(taskId, kind, text);
      if (stood !== undefined) return stood;
    }
    // On the task's prompt chain: a prompt sent meanwhile either came first (and the task is busy) or sees the turn.
    const turn = await serialised(`prompt\0${taskId}`, () => this.#startTrainTurn(taskId, kind, text));
    if (!("end" in turn)) return turn;
    const end = await turn.end;
    const events = listEventsBetween(this.#db, taskId, turn.after, end, ["meddle", "result"]);
    // A decline took the task off its queue as it was logged: one queued now was accepted again since.
    return trainOutcome(events.map((e) => e.message));
  }

  /**
   * Starts the train's turn for `trainTurn`, or joins the one running: its events are those after `after`, up to `end`'s
   * seq. Or answers at once: the one running is parked (failed), or the latest of `kind` declined (`#declined`).
   */
  async #startTrainTurn(
    taskId: string, kind: TrainTurnKind, text: string,
  ): Promise<{ after: number; end: Promise<number> } | TrainTurnOutcome> {
    const refuse = () => {
      this.#refuseElsewhere(taskId);
      if (this.#archiving.has(taskId)) throw new Error("task is being archived");
    };
    refuse();
    // Listening before looking: a train turn that ends while the Harness is asked is still heard.
    const joined = this.#turnEnd(taskId);
    let running: TaskInspection | undefined;
    try {
      running = await this.#durableTurn(taskId);
    } catch (err) {
      joined.cancel();
      throw err;
    }
    const input = running?.record.input as TurnInput | undefined;
    if (running !== undefined && input?.train !== undefined && (isParked(running) || input.train.kind === kind)) {
      if (!isParked(running)) return { after: input.freshAfter ?? 0, end: joined.end };
      joined.cancel();
      return { kind: "failed", reason: "the task's turn is parked; retry it" };
    }
    joined.cancel();
    // Nothing is awaited from here until the turn is reserved.
    refuse();
    const declined = this.#declined(taskId, kind);
    if (declined !== null) return declined;
    const busy = running !== undefined || this.#live.has(taskId) || this.#pending.has(taskId) || this.#row(taskId).state !== "idle";
    if (busy) throw new Error("task is running");
    if (this.queued(taskId).length > 0) throw new Error("task has prompts waiting");
    if (this.#holds.turns !== null) throw new TurnsHeld(this.#holds.turns);
    const after = lastSeq(this.#db, taskId);
    const started = this.#turnEnd(taskId);
    this.#pending.add(taskId);
    try {
      await this.#createTurn({ taskId, prompt: text, freshAfter: after, train: { kind } });
    } catch (err) {
      this.#pending.delete(taskId);
      started.cancel();
      throw err;
    }
    return { after, end: started.end };
  }

  /**
   * The decline a task turn of `kind` would answer without running: the first `train_decline` logged since the task's
   * latest train turn of `kind` began (its `train_turn`'s `after`, the same on a rerun), while the task is off its
   * queue (a decline took it off; accepting it again lets the train ask afresh). Null otherwise, and always for the
   * merge task, which is never queued and has no `decline`.
   */
  #declined(taskId: string, kind: TrainTurnKind): TrainTurnOutcome | null {
    if (kind === "merge" || this.queue(taskId) !== null) return null;
    const latest = listEventsOfKinds(this.#db, taskId, ["meddle:train_turn"])
      .map((e) => e.message as { kind?: unknown; after?: unknown })
      .findLast((m) => m.kind === kind);
    if (latest === undefined || typeof latest.after !== "number") return null;
    const decline = listEventsBetween(this.#db, taskId, latest.after, lastSeq(this.#db, taskId), ["meddle"])
      .map((e) => e.message as { subtype?: unknown; reason?: unknown })
      .find((m) => m.subtype === "train_decline");
    return decline === undefined ? null : { kind: "declined", reason: typeof decline.reason === "string" ? decline.reason : "" };
  }

  /**
   * Starts the task's next turn from its queued prompts (decision 13 as amended: one turn per prompt, in order) when it
   * is idle with a prompt queued and no turn pending or live; otherwise does nothing. The prompt leaves `queued` only
   * once its turn is created, so a crash never loses it; a crash in the moment between the two runs it twice.
   * `completeTurn` calls this after every turn, so the queue drains turn by turn. A moving task's queue waits for the
   * node it goes to. `freshAfter`: see `TurnInput`.
   */
  async startQueued(taskId: string, options: { freshAfter?: number } = {}): Promise<void> {
    const row = getTask(this.#db, taskId);
    if (row === null || row.state !== "idle" || this.#moving.has(taskId) || this.#pending.has(taskId) || this.#live.has(taskId)) return;
    if (this.#archiving.has(taskId) || this.#holds.turns !== null) return;
    // One turn takes the messages at the head of the queue and the prompt after them, if any.
    const run = headRun(queuedOf(row));
    if (run.length === 0) return;
    const head = run.find((p) => !isPeerPrompt(p));
    const messages = run.filter(isPeerPrompt);
    // Messages whose last turn failed wait for a turn something else starts.
    if (head === undefined && this.#parkedMessages.has(taskId)) return;
    this.#pending.add(taskId);
    if (head !== undefined) this.#starting.set(taskId, head);
    try {
      await this.#createTurn({
        taskId, prompt: head?.text ?? "", attachments: head?.attachments ?? [],
        ...(messages.length > 0 ? { messages, messagesAfter: lastSeq(this.#db, taskId) } : {}),
        ...(options.freshAfter === undefined ? {} : { freshAfter: options.freshAfter }),
      });
    } catch (err) {
      this.#pending.delete(taskId);
      this.#starting.delete(taskId);
      throw err;
    }
    // This is the one taker, kept single by `#pending`; meanwhile a prompt may join the tail, or the steers a turn
    // ended without the front, so the first entry equal to each it took (text, attachments, sender) goes.
    this.#db.transaction(() => {
      let rest = queuedOf(this.#row(taskId));
      for (const taken of run) {
        const at = rest.findIndex((q) => Bun.deepEquals(q, taken));
        if (at !== -1) rest = [...rest.slice(0, at), ...rest.slice(at + 1)];
      }
      updateTask(this.#db, taskId, { queued: queuedColumn(rest) });
    })();
    this.#starting.delete(taskId);
    // A prompt runs now: sent after the task was accepted (`accept` refuses while one waits), it changes what was
    // accepted. Messages alone change nothing the user accepted.
    if (head !== undefined) this.#inputRuns(taskId);
    this.#emitQueued(taskId);
  }

  /** What the task has been sent and not started on, oldest first: its live turn's untaken steers, then its queue. */
  queued(taskId: string): Prompt[] {
    const turn = this.#live.get(taskId);
    const live = turn?.queue.untaken().map((u) => u.prompt) ?? [];
    const messages = turn?.inbox.untaken().map((u) => u.prompt) ?? [];
    return [...live, ...messages, ...queuedOf(this.#row(taskId))];
  }

  /** Called whenever what `queued` answers for a task changes. */
  onQueued(cb: (taskId: string) => void): () => void {
    this.#queuedListeners.add(cb);
    return () => { this.#queuedListeners.delete(cb); };
  }

  /** Tells the queued listeners when the task's `queued` differs from what they were last told. */
  #emitQueued(taskId: string): void {
    const row = getTask(this.#db, taskId);
    const now = row === null ? "[]" : JSON.stringify(this.queued(taskId));
    if ((this.#toldQueued.get(taskId) ?? "[]") === now) return;
    this.#toldQueued.set(taskId, now);
    notify(this.#queuedListeners, (cb) => cb(taskId));
  }

  /** Appends prompt `p` to the task's queued prompts. */
  #enqueue(taskId: string, p: Prompt): void {
    this.#db.transaction(() => {
      updateTask(this.#db, taskId, { queued: queuedColumn([...queuedOf(this.#row(taskId)), p]) });
    })();
    this.#emitQueued(taskId);
  }

  /** Queues prompt `p` for the task's next turn, which starts now if the task is idle meanwhile. */
  async #enqueueNext(taskId: string, p: Prompt): Promise<"queued"> {
    this.#enqueue(taskId, p);
    await this.startQueued(taskId);
    return "queued";
  }

  /** Puts the prompts a turn ended without taking ahead of the task's queued prompts, which came after them. */
  #requeueFront(taskId: string, prompts: Prompt[]): void {
    if (prompts.length === 0) return;
    this.#db.transaction(() => {
      updateTask(this.#db, taskId, { queued: queuedColumn([...prompts, ...queuedOf(this.#row(taskId))]) });
    })();
  }

  /**
   * Sends prompt `p` into a live turn's input, for Claude Code to take at its next chance; it is logged when taken.
   * What Claude Code is sent for it (its images inline, its files written under the task) is made first; a prompt the
   * turn can no longer take by then (its input closed with its `result` while it is still live, or it has ended) waits
   * for the task's next turn instead, unless the task has meanwhile come to take no prompt (`#refusePrompt`): then it
   * is refused as `prompt` would refuse it, rather than queued where nothing would take it.
   */
  async #send(taskId: string, queue: InputQueue, p: Prompt): Promise<"queued"> {
    const content = await promptContent(this.blobs.store, paths(this.#cfg).taskAttachments(taskId), p);
    await this.#deps.hooks?.afterSteerContent?.(taskId);
    if (queue.ended || this.#live.get(taskId)?.queue !== queue) {
      if (this.#refusePrompt(taskId, p) === "travels") {
        this.#enqueue(taskId, p);
        return "queued";
      }
      return this.#enqueueNext(taskId, p);
    }
    queue.push(p, "next", content, HUMAN);
    // Taken into the turn the user accepted the task in, which now has more to do than what they accepted.
    this.#inputRuns(taskId);
    this.#emitQueued(taskId);
    return "queued";
  }

  /** Appends an event to the task's log and tells the listeners. */
  #record(taskId: string, event: SDKMessage | MeddleEvent): void {
    const seq = appendEvent(this.#db, taskId, event);
    notify(this.#eventListeners, (cb) => cb(taskId, seq, event));
  }

  /**
   * Marks token `id` as its fault says, for the whole pool: `exhausted` until the SDK's reset time (an hour from now when
   * it gave none) with the limit's type, or `disabled` with the error. A token no longer listed is left alone. Returns
   * the fault as marked (its `until` the one stored).
   */
  async #markFault(id: string, fault: TokenFault): Promise<TokenFault> {
    let marked: TokenFault;
    if (fault.kind === "exhausted") {
      marked = { ...fault, until: fault.until ?? new Date(Date.now() + EXHAUSTED_DEFAULT_MS).toISOString() };
      markToken(this.#db, id, "exhausted", marked.until, markDetail(fault.type));
    } else {
      marked = fault;
      markToken(this.#db, id, "disabled", null, markDetail(fault.reason));
    }
    try {
      await this.#pool?.tokenChanged();
    } catch (err) {
      this.#log(`meddle: tokens: could not tell the pool of token ${id}'s mark: ${messageOf(err)}`);
    }
    return marked;
  }

  async interrupt(taskId: string): Promise<void> {
    this.#refuseElsewhere(taskId);
    await this.#liveQueryOrThrow(taskId).interrupt();
  }

  /**
   * Sends the steers the task's running turn has not taken now, as Claude Code's own "send now" does: in order, into
   * the turn when Claude Code can fit them in, or else it cuts the turn short and runs them next. A steer `prompt` sent
   * just before is among them; texts queued for the task's next turn are not (they run next already). Answers what
   * Claude Code says it did, `nothing_waiting` without a running turn or for a turn of the train's (what the user sent
   * meanwhile waits for the turn after it).
   */
  async sendNow(taskId: string): Promise<SendNowOutcome | undefined> {
    this.#refuseElsewhere(taskId);
    const live = this.#live.get(taskId);
    if (live === undefined || live.train !== undefined) return "nothing_waiting";
    const outcome = await live.sendNow();
    // Input of the user's runs now, when there was any: a queued task is no longer what they accepted.
    if (outcome === "delivering" || outcome === "stopped") this.#inputRuns(taskId);
    return outcome;
  }

  /**
   * Takes back what the task has been sent and not started on, as `queued` lists it: the live turn's steers Claude Code
   * has not taken (one it takes meanwhile stays taken), then the prompts queued for later turns, each with its
   * attachments. It waits for the task's prompts sent before it (see `prompt`), so it takes those back too. A prompt
   * whose turn is being started stays, so it never both runs and comes back. Answers the prompts taken back, oldest
   * first; refused while the task is not live here (its queue travels with a move).
   */
  takeBackQueued(taskId: string): Promise<Prompt[]> {
    return serialised(`prompt\0${taskId}`, () => this.#takeBackQueued(taskId));
  }

  async #takeBackQueued(taskId: string): Promise<Prompt[]> {
    this.#refuseElsewhere(taskId);
    const live = await this.#live.get(taskId)?.takeBack() ?? [];
    // `startQueued` takes the prompt it starts out of `queued` once its turn exists: until then it stays there.
    const starting = this.#starting.get(taskId);
    let later: Prompt[] = [];
    this.#db.transaction(() => {
      const queued = queuedOf(this.#row(taskId));
      // as `startQueued` does, the first prompt equal to the one starting (text and attachments) stays
      const at = starting === undefined ? -1 : queued.findIndex((q) => Bun.deepEquals(q, starting));
      // Messages from other tasks are not the user's to take back: they stay, in order.
      later = queued.filter((q, i) => i !== at && !isPeerPrompt(q));
      updateTask(this.#db, taskId, { queued: queuedColumn(queued.filter((q, i) => i === at || isPeerPrompt(q))) });
    })();
    this.#emitQueued(taskId);
    return [...live, ...later];
  }

  /**
   * Switches the live turn's permission mode, if any, and keeps it for the task's later turns. A turn of the train's
   * keeps `auto`: the mode is the user's turns'.
   */
  async setPermissionMode(taskId: string, mode: PermissionMode): Promise<void> {
    this.#refuseElsewhere(taskId);
    const live = this.#live.get(taskId);
    if (live?.train === undefined) await live?.query.setPermissionMode(mode);
    this.#updateSettings(taskId, { permissionMode: mode });
  }

  /** Switches the live turn's model, if any, and keeps it for the task's later turns; none is the pool's default (`#defaultModel`). */
  async setModel(taskId: string, model?: string): Promise<void> {
    this.#refuseElsewhere(taskId);
    // Cleared, the running turn goes on with the model the next turn takes, not Claude Code's own default.
    await this.liveQuery(taskId)?.setModel(model ?? this.#defaultModel());
    this.#updateSettings(taskId, { model });
  }

  /**
   * Renames the task: its row (title and manifest) and the manifest in its folder. Refused while it is not live here
   * (moving, moved, being received or archived) and for a blank title. Answers the new manifest.
   */
  async rename(taskId: string, title: string): Promise<TaskManifest> {
    return (await this.#rename(taskId, title))!;
  }

  /**
   * Names task `taskId`, created with the made-up title `placeholder` (`initialTitle`), from its first prompt and its
   * attachments (`promptTitle`: Haiku's title, else the text's first line) once that answers, unless the task was
   * renamed meanwhile (its title is no longer `placeholder`). Never rejects: a task that moved or was archived meanwhile keeps
   * the title it has.
   */
  async nameFromPrompt(taskId: string, placeholder: string, prompt: Prompt): Promise<void> {
    try {
      const title = await promptTitle(prompt, (p) => this.askTitle(p));
      if (title !== null) await this.#rename(taskId, title, placeholder);
    } catch (err) {
      this.#log(`meddle: could not name task ${taskId} from its prompt: ${messageOf(err)}`);
    }
  }

  /**
   * `rename`, one at a time per task, so that a rename's check and its write are not split by another's; with `from`,
   * only while the title is still `from` (null otherwise, and nothing changes).
   */
  #rename(taskId: string, title: string, from?: string): Promise<TaskManifest | null> {
    return serialised(`title\0${taskId}`, async () => {
      const trimmed = title.trim();
      if (trimmed === "") throw new Error("a task's title cannot be blank");
      this.#refuseElsewhere(taskId);
      const row = this.#row(taskId);
      if (from !== undefined && row.title !== from) return null;
      const manifest: TaskManifest = { ...(JSON.parse(row.manifest) as TaskManifest), title: trimmed };
      await writeManifest(this.#cfg, manifest);
      updateTask(this.#db, taskId, { title: trimmed, manifest: JSON.stringify(manifest) });
      notify(this.#manifestListeners, (cb) => cb(taskId, manifest));
      return manifest;
    });
  }

  onManifest(cb: (taskId: string, manifest: TaskManifest) => void): () => void {
    this.#manifestListeners.add(cb);
    return () => { this.#manifestListeners.delete(cb); };
  }

  /** Effort for the task's later turns; a live turn keeps its own. */
  async setEffort(taskId: string, effort: string): Promise<void> {
    this.#refuseElsewhere(taskId);
    this.#updateSettings(taskId, { effort });
  }

  onSettings(cb: (taskId: string) => void): () => void {
    this.#settingsListeners.add(cb);
    return () => { this.#settingsListeners.delete(cb); };
  }

  /** The model of a task that names none: the pool's default, else meddle's. */
  #defaultModel(): string {
    return this.#pool?.settings.defaultModel() ?? FALLBACK_MODEL;
  }

  /** Stores a change to the task's settings and tells the `onSettings` listeners. */
  #updateSettings(taskId: string, patch: Parameters<typeof updateTaskSettings>[2]): void {
    updateTaskSettings(this.#db, taskId, patch);
    notify(this.#settingsListeners, (cb) => cb(taskId));
  }

  /** The model, effort and permission mode the task's next turn starts with, where the user chose one. */
  settings(taskId: string): TaskSettings {
    this.#row(taskId);
    return getTaskSettings(this.#db, taskId);
  }

  /**
   * Runs the task's turn again: one pi-durable's restart limit parked, else (an idle task that has had a turn) a new
   * turn that carries on in the session with `RETRY_PROMPT`, for a turn that was interrupted or failed.
   */
  async retry(taskId: string): Promise<void> {
    this.#refuseElsewhere(taskId);
    const turn = await this.#durableTurn(taskId);
    if (turn !== undefined && isParked(turn)) {
      if (this.#holds.turns !== null) throw new Error(this.#holds.turns);
      // A stop for a removed project aborts it (`stopForRemoval`).
      if (this.#archiving.has(taskId)) throw new Error("task is being archived");
      await this.#harness.retryTask(turn.record.id, BACKGROUND_CONTEXT);
      this.#inputRuns(taskId);
      return;
    }
    if (this.#row(taskId).state === "idle" && latestEventOfType(this.#db, taskId, "meddle", "turn_started") !== null) {
      await this.prompt(taskId, RETRY_PROMPT);
      return;
    }
    throw new Error(`nothing to retry for task ${taskId}`);
  }

  onEvent(cb: (taskId: string, seq: number, message: SDKMessage | MeddleEvent) => void): () => void {
    this.#eventListeners.add(cb);
    return () => { this.#eventListeners.delete(cb); };
  }

  onState(cb: (taskId: string, state: TaskState) => void): () => void {
    this.#stateListeners.add(cb);
    return () => { this.#stateListeners.delete(cb); };
  }

  /**
   * Told when a task's turn gains or loses its Claude Code process: right after `liveQuery` becomes non-null, and right
   * after it is null again. The state does not say so: a turn's `idle` comes later, after its finish, and not at all
   * while the task moves.
   */
  onLive(cb: (taskId: string) => void): () => void {
    this.#liveListeners.add(cb);
    return () => { this.#liveListeners.delete(cb); };
  }

  state(taskId: string): TaskState {
    return this.#row(taskId).state as TaskState;
  }

  liveQuery(taskId: string): Query | null {
    return this.#live.get(taskId)?.query ?? null;
  }

  /**
   * The `run` phase of `meddle.turn`: drives the turn to its end with the first usable token. A rerun that resumes the
   * session sends `CARRY_ON_PROMPT` (the turn was cut off) or `TOKEN_RETRY_PROMPT` (its token failed it) instead of the
   * prompt; otherwise Claude Code is sent the prompt with its images inline and its files' paths (`promptContent`).
   * Steers the turn ends without taking are queued, with their attachments, ahead of the task's queued prompts. When
   * the turn's token hit a limit or was refused, the token is marked for the pool. When the turn also ended
   * with an error, a `token_fault` is logged, and `"rerun"` is returned when this was the turn's first try
   * (`tokenRetries` 0, and this run is not already the rerun) and another token is usable now, so the phase enters
   * itself again. A turn that succeeded all the same is done.
   * Not for callers outside this module.
   */
  async runTurnPhase(input: TurnInput, tokenRetries: number, context: Context): Promise<"done" | "rerun"> {
    const { taskId } = input;
    let failureLogged = false; // the turn's own turn_failed is in the log
    try {
      const cutOff = lastTurnCutOff(this.#db, taskId, input.freshAfter ?? 0);
      // A stop after the fault was logged but before the sleep was committed re-enters with the old checkpoint.
      const retries = cutOff === "token" ? Math.max(tokenRetries, 1) : tokenRetries;
      const row = this.#row(taskId);
      const started = row.started === 1;
      const moving = this.#isMoving(row);
      this.#db.transaction(() => updateTask(this.#db, taskId, moving ? { started: 1 } : { started: 1, state: "running" }))();
      this.#pending.delete(taskId);
      if (!moving) this.#emitState(taskId, "running");
      const manifest = await readManifest(this.#cfg, taskId);
      // The task's CLAUDE.md as this meddle writes it, so a task made earlier is asked what newer ones are; the row's
      // manifest names the projects. A turn does not fail for it.
      const describe = this.#pool?.settings.describePrompt() ?? DESCRIBE_PROMPT;
      await refreshClaudeMd(this.#cfg, this.#db, JSON.parse(row.manifest) as TaskManifest, describe).catch((err: unknown) => {
        this.#log(`meddle: task ${taskId}: CLAUDE.md was not refreshed: ${messageOf(err)}`);
      });
      const primary = manifest.primaryProjectId;
      // A task without a project has no memory to sync.
      if (primary !== null) {
        this.#primaries.set(taskId, primary);
        // The memory in step with the pool before the task's first turn here (a new task, one moved in): later turns
        // find it kept in step by the scope sync. Not under any lock; a failure is logged by the sync.
        if (this.#scopeSync !== null && !this.#memorySynced.has(taskId)) {
          this.#memorySynced.add(taskId);
          await this.#scopeSync.syncNow({ kind: "memory", projectId: primary });
        }
      }
      // Resume only a session whose transcript Claude Code wrote, not one a turn merely set out to create.
      const resume = started && existsSync(transcriptPath(this.#cfg, manifest));
      const picked = await pickToken(this.#cfg, this.#db);
      if (picked === null) {
        this.#record(taskId, tokenFaultEvent(null, { kind: "none" }, false));
        throw new Error("no usable token");
      }
      // Without a session to resume, a rerun has nothing to carry on from and sends the prompt again.
      const carryOn = resume && (cutOff === "token" || cutOff === "restart"); // meddle's words, not the person's
      const messages = input.messages ?? [];
      // A turn of messages alone has no prompt of its own. A rerun writes again only the messages Claude Code did not
      // take since the turn was made (taken ones are in its session), and carries on once it took any.
      const ownPrompt = !(messages.length > 0 && input.prompt === "" && (input.attachments ?? []).length === 0);
      const toWrite = cutOff === null ? messages : notTaken(this.#db, taskId, input.messagesAfter ?? input.freshAfter ?? 0, messages);
      const delivered = carryOn && toWrite.length < messages.length;
      const prompt: Prompt | undefined = carryOn && (ownPrompt || delivered)
        ? { text: cutOff === "token" ? TOKEN_RETRY_PROMPT : CARRY_ON_PROMPT, attachments: [] }
        : ownPrompt ? { text: input.prompt, attachments: input.attachments ?? [] }
        : undefined;
      // Claude Code is given the task's attachments folder as an additional directory, so it exists for every turn.
      const attachmentsDir = paths(this.#cfg).taskAttachments(taskId);
      await mkdir(attachmentsDir, { recursive: true });
      // The prompt kept for after landing goes with where the work landed; the log holds the prompt alone.
      const landed = carryOn ? undefined : input.landed;
      const note = landed === undefined ? "" : landedNote(landed.branch, landed.commit);
      const sent = prompt === undefined || landed === undefined
        ? prompt
        : { ...prompt, text: prompt.text.trim() === "" ? note : `${note}\n\n${prompt.text}` };
      const content = sent === undefined ? undefined : await promptContent(this.blobs.store, attachmentsDir, sent);
      const queue = new InputQueue();
      const inbox = this.#inboxFor(taskId);
      const own = new Set(toWrite.map((m) => inbox.push(m)));
      let threw = false;
      let ownLeft: Prompt[] = [];
      let fault = null as TokenFault | null; // set by onTokenFault, as `done` settles
      const train = input.train?.kind;
      const { query, done, sendNow, takeBack } = runTurn({
        input: await this.#engineInput(taskId, manifest, resume, picked.value, train),
        ...(prompt === undefined ? {} : { prompt, content: content! }),
        inbox,
        ...(train === undefined ? {} : { train: { kind: train, after: input.freshAfter ?? 0 } }),
        ...(landed?.by === "agent" ? { then: true } : {}),
        // A train turn's prompt is meddle's too, and so is the one the agent left for after landing.
        ...(carryOn || train !== undefined || prompt === undefined || landed?.by === "agent" ? {} : { origin: HUMAN }),
        db: this.#db,
        approvals: this.approvals,
        blobs: this.blobs.store,
        queue,
        ...(context.abortSignal !== undefined ? { signal: context.abortSignal } : {}),
        onMessage: (m, seq) => {
          if (m.type === "meddle" && m.subtype === "turn_failed") failureLogged = true;
          // Recorded before the event goes out, so a listener reads it; a reading that cannot be kept never fails the turn.
          const reading = usageReadingOf(m, new Date().toISOString());
          try {
            if (reading !== null) recordUsage(this.#db, picked.id, reading);
          } catch (err) {
            this.#log(`meddle: tokens: could not keep token ${picked.id}'s usage reading: ${messageOf(err)}`);
          }
          notify(this.#eventListeners, (cb) => cb(taskId, seq, m));
          // A steer, or a message, it took is logged.
          if (m.type === "user" || (m.type === "meddle" && m.subtype === "peer_message")) this.#emitQueued(taskId);
        },
        onTokenFault: (f) => { fault = f; },
      });
      this.#live.set(taskId, { query, queue, sendNow, takeBack, inbox, state: "running", ...(train === undefined ? {} : { train }) });
      notify(this.#liveListeners, (cb) => cb(taskId));
      let result: Awaited<typeof done>;
      try {
        result = await done;
      } catch (err) {
        // A turn that ended without a result after its token failed it fails as before; the token is marked all the same.
        if (fault !== null) await this.#markFault(picked.id, fault).catch(() => {});
        // Its messages wait for a turn something else starts: one of them alone would likely fail the same way.
        if (!ownPrompt && !context.abortSignal?.aborted) this.#parkedMessages.add(taskId);
        threw = true;
        throw err;
      } finally {
        // Steers and messages sent in meanwhile that Claude Code did not take wait for the next turn. The turn's own
        // messages it did not take do too once the turn failed, but not when it was cut short: its rerun writes them
        // (`notTaken`); after a result, whether it reruns decides (below). The task stays in `#primaries` until
        // `finish` has synced its memory.
        const left = inbox.untaken();
        ownLeft = left.filter((u) => own.has(u.uuid)).map((u) => u.prompt);
        const others = [...queue.untaken().map((u) => u.prompt), ...left.filter((u) => !own.has(u.uuid)).map((u) => u.prompt)];
        const cutShort = context.abortSignal?.aborted === true;
        this.#requeueFront(taskId, threw && !cutShort ? [...ownLeft, ...others] : others);
        this.#live.delete(taskId);
        notify(this.#liveListeners, (cb) => cb(taskId));
        this.#emitQueued(taskId);
      }
      // A turn that is done hands back its own messages Claude Code did not take; one that reruns writes them again.
      const finished = (): "done" => {
        this.#requeueFront(taskId, ownLeft);
        this.#emitQueued(taskId);
        return "done";
      };
      if (fault === null) return finished();
      const marked = await this.#markFault(picked.id, fault);
      // Only a turn that failed reruns (a limit Claude Code retried past still ends in a success).
      if (resultError(result) === null) return finished();
      const next = await pickToken(this.#cfg, this.#db);
      const another = next !== null && next.id !== picked.id;
      const rerun = retries === 0 && another;
      this.#record(taskId, tokenFaultEvent(picked, marked, rerun, !rerun && another));
      if (!rerun) return finished();
      await this.#deps.hooks?.afterTokenFault?.(taskId);
      return "rerun";
    } catch (err) {
      this.#primaries.delete(taskId);
      // A turn that failed before it ran (no token, a bad context.toml, …) says why in the log like any other.
      if (!context.abortSignal?.aborted && !failureLogged) this.#logFailure(taskId, err);
      this.#failTurn(taskId, context);
      throw err;
    }
  }

  /**
   * The `finish` phase of `meddle.turn`: moves the task's bookmarks; with a pool, writes its lines as rows, once more
   * after any write its agent's tool calls scheduled (`writeTaskLines`), applies each project's rows here
   * (`applyProject`: puts back a branch bookmark its agent moved), and syncs the primary project's memory, unless
   * another task of that project is live here (decision 15: the last of them to end commits for all). A failed
   * bookmark or row write fails the turn; a failed apply or sync is logged, never thrown: the turn completed, the
   * applier applies again on the next row change, and the next turn end tries again. Not for callers outside this
   * module.
   */
  async finishTurnPhase(taskId: string, context: Context): Promise<void> {
    try {
      let manifest: TaskManifest;
      const deps = this.#replicaDeps();
      try {
        manifest = await readManifest(this.#cfg, taskId);
        if (deps === null) await this.setTaskBookmarks(manifest);
        else await this.writeTaskLines(taskId);
      } catch (err) {
        this.#failTurn(taskId, context);
        throw err;
      }
      if (deps === null) return;
      for (const p of manifest.projects) {
        await applyProject(deps, p.id, APPLY_AT_TURN_END_MS).catch((err: unknown) => {
          this.#log(`meddle: apply: project ${shortId(p.id)} at the turn end of ${taskId} failed: ${messageOf(err)}`);
        });
      }
      const primary = manifest.primaryProjectId;
      if (primary === null) return; // no project: no bookmarks moved, no memory
      // What the turn wrote, committed under its task's name and published.
      this.#scopeSync?.touched({ kind: "memory", projectId: primary }, taskId);
    } finally {
      this.#primaries.delete(taskId);
    }
  }

  /** Whether any task whose primary project is `projectId` has a turn live here. */
  projectLive(projectId: string): boolean {
    return [...this.#primaries.values()].includes(projectId);
  }

  /** The tasks whose primary project is `projectId` with a turn live here: what a memory commit names. */
  liveTasks(projectId: string): string[] {
    return [...this.#primaries].filter(([, p]) => p === projectId).map(([id]) => id);
  }

  /** The node's scope sync: turn ends ask it to commit and publish the memory they wrote. */
  setScopeSync(sync: ScopeSync | null): void {
    this.#scopeSync = sync;
  }

  /** Points each of the task's project bookmarks at its workspace's working-copy change. */
  async setTaskBookmarks(manifest: TaskManifest): Promise<void> {
    for (const p of manifest.projects) {
      const workspace = join(paths(this.#cfg).task(manifest.id), p.workspace);
      const bookmark = `${taskNamespace(manifest.id)}${p.name}`;
      const change = await changeId(workspace, this.#cfg);
      // Without a snapshot of the service repo's own working copy: only the task's workspace is snapshotted.
      await serialised(repoKey(p.replica), () => bookmarkSet(p.replica, bookmark, change, this.#cfg, { ignoreWorkingCopy: true }));
    }
  }

  /**
   * Writes task `taskId`'s lines as rows from its workspaces here (`writeLineRows`), with this node their holder: what
   * a turn end writes, and what a move writes as it begins and hands the task over. Drops the write its agent's tool
   * calls scheduled (this one covers it), then writes on the task's chain of writes (`#writeLinesNext`), after the one
   * in flight. Nothing without a pool, or for a task whose row is gone, `receiving`, `moved` or `archived` by the time
   * its turn on the chain comes: a former holder never writes over its receiver's newer rows. A failure is thrown.
   */
  async writeTaskLines(taskId: string): Promise<void> {
    await this.#dropScheduledLines(taskId);
    await this.#writeLinesNext(taskId);
  }

  /**
   * After an agent's file-changing tool call (`PostToolUse`): writes the task's lines `LINE_DEBOUNCE_MS` later, once
   * for every call made meanwhile. A failed write is logged (`meddle: line: …`); the turn end writes them again. A turn
   * that ends without its `finish` (failed, aborted) drops it (`#dropScheduledLines`).
   */
  #filesChanged(taskId: string): void {
    const entry = this.#lineWrites.get(taskId) ?? { timer: undefined, running: Promise.resolve() };
    if (entry.timer !== undefined) return;
    this.#lineWrites.set(taskId, entry);
    entry.timer = setTimeout(() => {
      entry.timer = undefined;
      this.#writeLinesNext(taskId).catch((err: unknown) => {
        this.#log(`meddle: line: the lines of ${taskId} were not written: ${messageOf(err)}`);
      });
    }, LINE_DEBOUNCE_MS);
    entry.timer.unref?.();
  }

  /**
   * Every write of task `taskId`'s lines goes through here: once the write in flight, if any, is done, writes them
   * (`writeLineRows`, with `archived` as given) unless there is no pool, or the task's row is gone, `receiving`,
   * `moved` or `archived` by then. One at a time per task, in the order asked. Each write is followed by a check of
   * the task's acceptance (`#checkAcceptance`): a row already as written fires no row change.
   */
  #writeLinesNext(taskId: string, options: { archived?: boolean } = {}): Promise<void> {
    const entry = this.#lineWrites.get(taskId) ?? { timer: undefined, running: Promise.resolve() };
    this.#lineWrites.set(taskId, entry);
    const write = entry.running.catch(() => {}).then(async () => {
      const deps = this.#replicaDeps();
      const row = getTask(this.#db, taskId);
      if (deps === null || row === null || row.state === "receiving" || row.state === "moved" || row.state === "archived") return;
      await writeLineRows(deps, JSON.parse(row.manifest) as TaskManifest, options);
      this.#checkAcceptance(taskId);
    });
    entry.running = write;
    const forget = () => {
      if (this.#lineWrites.get(taskId) === entry && entry.running === write && entry.timer === undefined) this.#lineWrites.delete(taskId);
    };
    write.then(forget, forget);
    return write;
  }

  /** Drops the write of the task's lines its agent's tool calls scheduled; resolves once none is in flight. */
  async #dropScheduledLines(taskId: string): Promise<void> {
    const entry = this.#lineWrites.get(taskId);
    if (entry === undefined) return;
    clearTimeout(entry.timer);
    entry.timer = undefined;
    await entry.running.catch(() => {});
  }

  // ─── receiving a moved task ───

  /**
   * Prepares to receive task `manifest.id` from node `from`: refused unless both report the same, known Claude Code
   * version, this node hosts tasks and has a pool, and no other copy of the task is here (a partial one still being
   * received from `from` is abandoned first: the sender's handoff ran again). Merges the task's line rows `from` sent
   * with the request (`lineRows`, its last write of them; rows of other tasks or projects are dropped), so that it
   * never starts from a stale row; gets a service repo of each project, sets the task's bookmarks from its line rows
   * (`#takeLines`, the commits fetched by id), and provisions the task at them as `receiving`. Writes no row: the rows
   * stay `from`'s until the task is activated here, and a receive abandoned or refused leaves none of this node's.
   * Refused `project <short id> was removed` for a removed project: checked holding the projects' locks
   * (`withProjectLocks`) until the task's row is written, so that a removal waits.
   */
  async receiveTask(
    manifest: TaskManifest, from: string, version: string, lineRows: readonly LineRowIn[],
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    const ours = claudeCodeVersion();
    if (version !== ours || ours === "unknown" || version === "unknown") return { ok: false, reason: `claude code ${ours} here, ${version} there` };
    const hosting = await this.hostingProblem();
    if (hosting !== null) return { ok: false, reason: hostingRefusal(hosting) };
    const deps = this.#replicaDeps();
    if (deps === null) return { ok: false, reason: "this node has no pool" };
    try {
      checkReceivedManifest(manifest);
    } catch (err) {
      return { ok: false, reason: messageOf(err) };
    }
    const taskId = manifest.id;
    return serialised<{ ok: true } | { ok: false; reason: string }>(taskKey(taskId), async () => {
      await this.#deps.hooks?.beforeReceive?.(taskId);
      const existing = getTask(this.#db, taskId);
      if (existing !== null) {
        // A `moved` row is what is left of the task's earlier stay here: it is coming back.
        const replaces = existing.state === "moved" || (existing.state === "receiving" && existing.receiving_from === from);
        if (!replaces) return { ok: false, reason: `task ${taskId} already exists here` };
        await this.#discard(existing);
      } else {
        await this.#clearLeftovers(manifest);
      }
      const projects = new Set(manifest.projects.map((p) => p.id));
      // From the removed list's check to the task's row: a removal of one of its projects waits, or this refuses.
      return withProjectLocks<{ ok: true } | { ok: false; reason: string }>([...projects], async () => {
        const removed = this.#removedProblem(projects);
        if (removed !== null) return { ok: false, reason: removed };
        mergeLineRows(this.#db, lineRows.filter((r) => r.task === taskId && projects.has(r.project)));
        /** The repos this receive set the task's bookmarks in: forgotten there again when it fails. */
        const fetched: string[] = [];
        try {
          const parents: Record<string, string> = {};
          for (const p of manifest.projects) {
            const project = await ensureServiceRepo(deps, p.id);
            fetched.push(project.replica);
            parents[p.id] = await this.#takeLines(deps, project, taskId, p.name);
          }
          await provisionFromManifest(this.#cfg, this.#db, manifest, parents, "receiving");
          updateTask(this.#db, taskId, { receiving_from: from });
          return { ok: true };
        } catch (err) {
          for (const replica of fetched) await this.#forgetBookmarks(replica, taskId).catch(() => {});
          return { ok: false, reason: messageOf(err) };
        }
      });
    });
  }

  /**
   * Sets task `taskId`'s bookmarks under its namespace in `project`'s repo here from its line rows of the project, each
   * once jj here has its commit (`awaitLine`, which fetches it by id; `line <t>/<n> is not here yet` past
   * `AWAIT_LINE_MS`), dropping any other bookmark there under the namespace. The project's own line (`name`) is waited
   * for first, its row too. Returns its commit.
   */
  async #takeLines(deps: ReplicaDeps, project: Project, taskId: string, name: string): Promise<string> {
    const commits = new Map([[name, await awaitLine(deps, project.id, taskId, name, AWAIT_LINE_MS)]]);
    for (const r of listLineRows(this.#db, project.id, taskId)) {
      if (r.commit !== null && r.name !== name) commits.set(r.name, await awaitLine(deps, project.id, taskId, r.name, AWAIT_LINE_MS));
    }
    await serialised(repoKey(project.replica), async () => {
      await bookmarkForget(project.replica, taskGlob(taskId), this.#cfg, { ignoreWorkingCopy: true });
      for (const [line, commit] of commits) {
        await bookmarkSet(project.replica, `${taskNamespace(taskId)}${line}`, commit, this.#cfg, { ignoreWorkingCopy: true });
      }
    });
    return commits.get(name)!;
  }

  /** Forgets every bookmark under task `taskId`'s namespace in `repo`, never snapshotting its working copy. */
  async #forgetBookmarks(repo: string, taskId: string): Promise<void> {
    await serialised(repoKey(repo), () => bookmarkForget(repo, taskGlob(taskId), this.#cfg, { ignoreWorkingCopy: true }));
  }

  /**
   * Imports the task `from` sends over a `blob` stream into its `receiving` row (what an earlier attempt imported is
   * replaced), keeping its settings, queued prompts and turn count. Every file its queued prompts name is fetched (from
   * `from` first) before it answers: one no member gives (`attachment <name> could not be fetched from <short id>`),
   * or one that is not the size its attachment says (`bad attachment: size does not match its file`), fails the
   * import. Refused `forbidden` unless the task is being received from `from`.
   */
  async importIncoming(taskId: string, from: string, reader: StreamReader): Promise<Receipt> {
    return serialised(taskKey(taskId), async () => {
      const row = this.#receivingFrom(taskId, from);
      clearTaskLog(this.#db, taskId, row.session_id);
      const got = await importTask(this.#cfg, this.#db, reader, { taskId });
      const queued = got.queued.map(promptOf);
      for (const a of queued.flatMap((p) => p.attachments)) {
        if (!(await this.blobs.ensure(a.hash, from))) throw new Error(`attachment ${a.name} could not be fetched from ${shortId(from)}`);
        await this.#checkSize(a);
      }
      // The manifest checked as the task was received, not the stream's copy.
      await adoptTranscriptSlot(this.#cfg, this.#db, JSON.parse(row.manifest) as TaskManifest);
      updateTask(this.#db, taskId, {
        settings: got.settings === null ? null : JSON.stringify(got.settings),
        queued: queuedColumn(queued),
        turns: got.turns,
      });
      notify(this.#settingsListeners, (cb) => cb(taskId));
      return got.receipt;
    });
  }

  /**
   * Makes a task received from `from` live here (`idle`); a follow-up joins the front of its queued prompts, which
   * then run one turn each, in order (`startQueued`), and its lines' rows are this node's, one epoch up
   * (`holdLineRows`, in the same transaction as the row's state: a failure to hold them is no activation). The files of
   * its earlier prompts are then written under the task again, without waiting (`#rewriteAttachments`, from `from`
   * first). A task already activated is a no-op: the sender's commit ran again, also when this node has moved the
   * task on since. Refused `forbidden` when this node has no copy of the task or is receiving it from another node.
   * Every answer is definite, so the sender can tell it from a lost one: `ok: true` when this node activated the task,
   * `ok: false` when activating it failed and it did not (its received copy stays, for the sender to abandon).
   */
  async activateTask(taskId: string, from: string, followUp: string | null): Promise<{ ok: boolean }> {
    return serialised(taskKey(taskId), async () => {
      // Received and no longer being received: this node activated it (a `receiveTask` replaces any earlier row with a
      // `receiving` one), even if it has moved the task on since.
      const activated = () => {
        const current = getTask(this.#db, taskId);
        return current !== null && current.receiving_from === null && current.state !== "receiving";
      };
      try {
        await this.#deps.hooks?.beforeActivate?.(taskId);
        if (activated()) return { ok: true };
        const row = this.#receivingFrom(taskId, from);
        const queued = [...(followUp === null ? [] : [{ text: followUp, attachments: [] }]), ...queuedOf(row)];
        const pool = this.#pool;
        // One transaction: an activation holds the task's lines, or did not happen (and the sender rolls back).
        this.#db.transaction(() => {
          updateTask(this.#db, taskId, { state: "idle", receiving_from: null, queued: queuedColumn(queued) });
          // Its lines are this node's from now on: once its row says `moved`, the sender never writes them again.
          if (pool !== undefined) holdLineRows(this.#db, pool.identity.id, taskId);
        }).immediate();
      } catch (err) {
        if (isChordError(err, "forbidden")) throw err;
        if (activated()) return { ok: true };
        this.#log(`meddle: move: could not activate ${taskId} from ${shortId(from)}: ${messageOf(err)}`);
        return { ok: false };
      }
      this.#emitState(taskId, "idle");
      try {
        // However the sender's last turn ended, this one starts the task's stay here: it is never a rerun of that.
        await this.startQueued(taskId, { freshAfter: listEventsTail(this.#db, taskId, { limit: 1 })[0]?.seq ?? 0 });
      } catch (err) {
        // The task is here now; its prompts stay queued, and the next prompt starts them.
        this.#log(`meddle: move: task ${taskId} is here, but its queued prompts did not start a turn: ${messageOf(err)}`);
      }
      void this.#rewriteAttachments(taskId, from);
      await this.#deps.hooks?.afterActivate?.(taskId);
      return { ok: true };
    });
  }

  /**
   * Writes the files of the task's logged prompts under it again (`materialize`), so that the paths Claude Code was
   * given in earlier turns still work after a move or a restore. Best effort: each file is fetched when it is not here
   * (from `prefer` first); one no online node has is logged (`meddle: task <id>: attachment <name> is not on any online
   * node`) and left out, as is one that is not the size its attachment says or cannot be written. Stops once the task
   * leaves (moving, archived, moved), so that nothing is written into a folder taken off this node. Never rejects.
   */
  async #rewriteAttachments(taskId: string, prefer?: string): Promise<void> {
    const here = () => {
      const row = getTask(this.#db, taskId);
      return row !== null && (row.state === "idle" || row.state === "running" || row.state === "waiting")
        && !this.#isMoving(row) && !this.#archiving.has(taskId);
    };
    try {
      const dir = paths(this.#cfg).taskAttachments(taskId);
      const done = new Set<string>();
      for (const a of listPromptAttachments(this.#db, taskId)) {
        // A file sent with several prompts is fetched, or found missing, once.
        if (done.has(`${a.hash}/${a.name}`)) continue;
        done.add(`${a.hash}/${a.name}`);
        if (!here()) return;
        try {
          if (!(await this.blobs.ensure(a.hash, prefer))) {
            this.#log(`meddle: task ${taskId}: attachment ${a.name} is not on any online node`);
            continue;
          }
          await this.#checkSize(a);
          if (!here()) return;
          await materialize(this.blobs.store, dir, a);
        } catch (err) {
          this.#log(`meddle: task ${taskId}: attachment ${a.name} was not written again: ${messageOf(err)}`);
        }
      }
    } catch (err) {
      this.#log(`meddle: task ${taskId}: the files of its prompts were not written again: ${messageOf(err)}`);
    }
  }

  /**
   * Removes a task still being received from `from`: its rows, folder and config dir, workspaces and task bookmarks.
   * An unknown task is a no-op; any other is refused `forbidden`.
   */
  async abandonTask(taskId: string, from: string): Promise<void> {
    await serialised(taskKey(taskId), async () => {
      if (getTask(this.#db, taskId) === null) return;
      await this.#discard(this.#receivingFrom(taskId, from));
    });
  }

  /** Abandons every task still `receiving`: a move that did not finish before this node stopped. */
  async abandonOrphans(): Promise<void> {
    for (const orphan of listTasks(this.#db).filter((t) => t.state === "receiving")) {
      await serialised(taskKey(orphan.id), async () => {
        const row = getTask(this.#db, orphan.id);
        if (row?.state !== "receiving") return;
        try {
          await this.#discard(row);
        } catch (err) {
          this.#log(`meddle: move: could not abandon the partly received task ${orphan.id}: ${messageOf(err)}`);
        }
      });
    }
  }

  #sweepOrphans(): void {
    this.abandonOrphans().catch((err: unknown) => this.#log(`meddle: move: could not abandon partly received tasks: ${messageOf(err)}`));
    this.reconcileMoves().catch((err: unknown) => this.#log(`meddle: move: could not reconcile moving tasks: ${messageOf(err)}`));
  }

  /**
   * Makes each task whose row says `moving` live here again when no move of it can go on: there is no `meddle.move` of
   * it left in the Harness (one that faulted, or a rollback that could not finish), or its move was parked by the
   * restart limit before the receipt (`prepare`, `handoff`), which is then aborted as well. The task gets the state the
   * Harness gives it (a turn rerunning keeps it `running`, never `idle`) and its queued prompts start. A move parked in
   * `commit` is left alone: the target may have the task.
   */
  async reconcileMoves(): Promise<void> {
    const rows = listTasks(this.#db).filter((t) => t.state === "moving");
    if (rows.length === 0) return;
    const { tasks } = await this.#harness.inspect(BACKGROUND_CONTEXT);
    const moves = new Map<string, TaskInspection>();
    for (const t of tasks) if (t.record.kind === MeddleMove.definition.name) moves.set((t.record.input as MoveInput).taskId, t);
    for (const row of rows) {
      await serialised(taskKey(row.id), async () => {
        if (this.#moving.has(row.id) || getTask(this.#db, row.id)?.state !== "moving") return;
        const move = moves.get(row.id);
        if (move === undefined) {
          await this.#release(row.id, `meddle: move: ${row.id} was left moving with no move in progress; it is live here again`);
          return;
        }
        const phase = (move.record.state as { checkpoint?: { phase?: string } }).checkpoint?.phase;
        if (!isParked(move) || (phase !== "prepare" && phase !== "handoff")) return;
        const { to } = move.record.input as MoveInput;
        await this.#release(row.id, `meddle: move: ${row.id} to ${shortId(to)} at ${phase} parked; released`);
        // Its abort finds the task live here again and only drops what the target may hold of it.
        await this.#harness.abortTask(move.record.id, BACKGROUND_CONTEXT);
      });
    }
  }

  /** Makes a task left `moving` live here again: its state as the Harness has it, `line` logged, its queue started. */
  async #release(taskId: string, line: string): Promise<void> {
    try {
      await this.#restoreState(taskId);
    } catch (err) {
      // Never left `moving` with no move behind it.
      this.#log(`meddle: move: could not tell whether ${taskId} has a turn running: ${messageOf(err)}`);
      this.#setState(taskId, this.#knownState(taskId));
    }
    this.#log(line);
    await this.startQueued(taskId).catch((err: unknown) => {
      this.#log(`meddle: move: task ${taskId}'s next queued prompt did not start a turn: ${messageOf(err)}`);
    });
  }

  /** The task's row when it is being received from `from`; otherwise refused `forbidden`. */
  #receivingFrom(taskId: string, from: string): TaskRow {
    const row = getTask(this.#db, taskId);
    if (row === null || row.state !== "receiving" || row.receiving_from !== from) throw forbidden(`not receiving ${taskId} from ${shortId(from)}`);
    return row;
  }

  /**
   * Removes the task's folder and forgets its workspaces, when the folder is here: what a receive that died while
   * provisioning left of a task this node has no row for, or what an archive stopped between its row update and the
   * folder's removal left of an archived one (cleared before a restore).
   */
  async #clearLeftovers(manifest: TaskManifest): Promise<void> {
    const task = paths(this.#cfg).task(manifest.id);
    if (!existsSync(task)) return;
    for (const p of manifest.projects) {
      const replica = getProject(this.#db, p.id)?.replica;
      if (replica !== undefined) await dropWorkspace(this.#cfg, replica, `meddle-${manifest.id}`, join(task, p.workspace));
    }
    await rm(task, { recursive: true, force: true });
  }

  /**
   * Removes a received task's workspaces, every bookmark under its namespace, folder and rows. Its line rows stay the
   * sender's: the applier keeps their refs.
   */
  async #discard(row: TaskRow): Promise<void> {
    const manifest = JSON.parse(row.manifest) as TaskManifest;
    for (const p of manifest.projects) {
      await dropWorkspace(this.#cfg, p.replica, `meddle-${row.id}`, join(paths(this.#cfg).task(row.id), p.workspace));
      await serialised(repoKey(p.replica), () => bookmarkForget(p.replica, taskGlob(row.id), this.#cfg, { ignoreWorkingCopy: true })).catch(() => {});
    }
    await rm(paths(this.#cfg).task(row.id), { recursive: true, force: true });
    deleteTask(this.#db, row.id, row.session_id);
  }

  // ─── archiving a task ───

  /**
   * Archives idle task `taskId` on this node (spec 21.4): refused (`task is <state>`, `task has queued prompts`) unless
   * its row is `idle` with nothing queued and no turn of it is live, pending or in the Harness, and it is not moving.
   * Writes its lines' rows a last time, archived (`writeLineRows`): kept, held by this node, and out of the view
   * checkouts fetch. Then writes the archive to `<data>/archives/<id>.json.gz`, records the row `archived` here (its
   * event and transcript rows stay), takes the folder and the task's bookmarks off this node (`releaseFolder`) and
   * applies each project here (logged when that fails), so that its lines are refs of the rows again. No other node is
   * asked anything. A refused or failed archive leaves the task idle and in place.
   */
  async archive(taskId: string): Promise<void> {
    await this.#archive(taskId, false);
  }

  /**
   * `archive`, by hand or (`accepted`) because the task's work was accepted. An accepted task's lines are written as
   * they are now (`#writeLinesNext`, not archived), and its acceptance checked again on them under the task's key: a
   * task no longer accepted is left idle and in place (false). Otherwise it is archived as by hand, and once its folder
   * is gone, each line a branch contains is released (`releaseLineRows`): the branch holds that work. Every other line
   * (a side line no branch contains) stays held here and archived, as a manual archive leaves it. Returns whether
   * the task was archived. `force` (`stopForRemoval`, which holds the reservation already and made the task's turns
   * terminal) archives the task whatever holds, turn or queue it has; it releases the reservation all the same.
   */
  async #archive(taskId: string, accepted: boolean, opts: { force?: boolean } = {}): Promise<boolean> {
    const force = opts.force ?? false;
    if (!force && this.#holds.work !== null) throw new Error(this.#holds.work);
    const deps = this.#replicaDeps();
    if (deps === null) throw new Error("this node has no pool");
    const self = deps.pool.identity.id;
    if (!force) {
      if (this.#archiving.has(taskId)) throw new Error("task is being archived");
      this.#refuseArchive(this.#row(taskId));
    }
    // Reserved before the first await: no prompt, queued turn or move starts meanwhile. Under the task's key, so a
    // restore or delete waits until the folder is gone.
    this.#archiving.add(taskId);
    let archived = false;
    try {
      archived = await serialised(taskKey(taskId), async () => {
        if (!force && (await this.#durableTurn(taskId)) !== undefined) throw new Error("task is running");
        const row = this.#row(taskId);
        if (!force) this.#refuseArchive(row);
        // On the task's chain of writes, after any in flight; one its last turn's tool calls scheduled is dropped.
        await this.#dropScheduledLines(taskId);
        /** The lines to release: those a branch contains, read from the rows as archived. */
        let release: LineName[] = [];
        if (accepted) {
          const manifest = JSON.parse(row.manifest) as TaskManifest;
          await this.#writeLinesNext(taskId);
          const tipsOf = (id: string) => this.#tipsOf(deps, id);
          if ((await acceptanceOf(deps, manifest, tipsOf)).verdict !== "accepted") return false;
          await this.#writeLinesNext(taskId, { archived: true });
          release = (await acceptanceOf(deps, manifest, tipsOf)).contained;
        } else await this.#writeLinesNext(taskId, { archived: true });
        await writeArchive(this.#cfg, this.#db, taskId, paths(this.#cfg).archiveFile(taskId));
        // Off the queue as it is archived (nothing awaited between): a line released below says no more of it.
        this.#leaveQueue(taskId, UNQUEUED_ARCHIVED);
        // Recorded before the folder goes: a node that stops in between has an archived task whose leftovers a
        // restore clears, never an idle one without its folder.
        updateTask(this.#db, taskId, { state: "archived", archived_on: self, archived_at: new Date().toISOString() });
        try {
          await releaseFolder(this.#cfg, this.#db, taskId);
        } catch (err) {
          this.#log(`meddle: archive: ${taskId} is archived, but its folder could not be removed: ${messageOf(err)}`);
        }
        for (const project of new Set(release.map((l) => l.project))) {
          const out = new Set(release.filter((l) => l.project === project).map((l) => l.name));
          const keep = listLineRows(this.#db, project, taskId).map((r) => r.name).filter((name) => !out.has(name));
          releaseLineRows(this.#db, taskId, keep, project);
        }
        await this.#applyProjects(deps, row, "was archived");
        return true;
      });
    } finally {
      this.#archiving.delete(taskId);
    }
    if (archived) {
      // What its acceptance was is no news about an archived task.
      this.#forgetAcceptance(taskId);
      this.#emitState(taskId, "archived");
    }
    return archived;
  }

  /**
   * Applies each project of task `row` here (`applyProject`, bounded): its line rows' refs at once, not at the
   * applier's next pass. A failure is logged (`meddle: apply: project <short> as <id> <what> failed: …`). A removed
   * project is skipped: it has nothing here to apply.
   */
  async #applyProjects(deps: ReplicaDeps, row: TaskRow, what: string): Promise<void> {
    for (const p of (JSON.parse(row.manifest) as TaskManifest).projects) {
      if (isRemoved(this.#db, p.id)) continue;
      await applyProject(deps, p.id, APPLY_AT_TURN_END_MS).catch((err: unknown) => {
        this.#log(`meddle: apply: project ${shortId(p.id)} as ${row.id} ${what} failed: ${messageOf(err)}`);
      });
    }
  }

  /** `project <short id> was removed` for the first of `projectIds` on the removed list, or null. */
  #removedProblem(projectIds: Iterable<string>): string | null {
    for (const id of projectIds) if (isRemoved(this.#db, id)) return `project ${shortId(id)} was removed`;
    return null;
  }

  /** Throws `project <name> was removed` (the name its manifest gives) when a project of task `row` was removed: no restore. */
  #refuseRestoreRemoved(row: TaskRow): void {
    const removed = projectsOf(row).find((p) => isRemoved(this.#db, p.id));
    if (removed !== undefined) throw new Error(`project ${removed.name} was removed`);
  }

  /** Throws why task `row` cannot be archived now, as `archive` says. */
  #refuseArchive(row: TaskRow): void {
    if (this.#isMoving(row)) throw new Error("task is moving");
    const live = this.#live.get(row.id);
    if (live !== undefined) throw new Error(`task is ${live.state}`);
    if (this.#pending.has(row.id)) throw new Error("task is running");
    if (row.state !== "idle") throw new Error(`task is ${row.state}`);
    if (queuedOf(row).length > 0) throw new Error("task has queued prompts");
  }

  // ─── stopping the tasks of a removed project ───

  /**
   * Stops each task here whose manifest names project `projectId`, which was removed (`meddle project remove`'s
   * cleanup), and answers those it stopped (`done`) and those it cannot stop now (`deferred`): an archived or moved
   * task is left alone, and one being received is discarded (`#discard`), so that its sender cannot make it live here.
   * Any other is cut off and archived where it is (`#stopTask`). The caller holds no project's lock.
   */
  async stopForRemoval(projectId: string): Promise<{ done: string[]; deferred: string[] }> {
    const done: string[] = [];
    const deferred: string[] = [];
    for (const row of listTasks(this.#db)) {
      if (!manifestNames(row, projectId)) continue;
      const outcome = await this.#stopTask(row.id);
      if (outcome === "done") done.push(row.id);
      else if (outcome === "deferred") deferred.push(row.id);
    }
    return { done, deferred };
  }

  /**
   * Stops task `taskId` for `stopForRemoval`: `left` when there is nothing to stop (gone, archived or moved, at once or
   * once its archive or move under way is over). Otherwise it is reserved as an archive reserves it (`#archiving`, on
   * the task's prompt chain, after any prompt in flight), so that no prompt, turn or move of it starts from then on;
   * its queue is dropped (the live turn's steers taken back too); a move of it is cancelled, or waited for once too late
   * to cancel; each of its turns in the Harness is aborted (`#cutTurns`); and it is archived (`#archive`, forced).
   * `deferred` when a pool update holds turns while it has one (the Harness only marks the abort then), or its row
   * says `moving` with no move of it here (parked in `commit`: the target may have it), or what it waits for has not
   * ended `STOP_FOR_REMOVAL_MS` after it began (logged); the reservation is released.
   */
  async #stopTask(taskId: string): Promise<"done" | "deferred" | "left"> {
    const deadline = Date.now() + (this.#deps.hooks?.removalStopMs ?? STOP_FOR_REMOVAL_MS);
    const giveUp = (why: string): "deferred" => {
      this.#log(`meddle: task ${taskId}: not stopped for removal: ${why}`);
      return "deferred";
    };
    for (;;) {
      const row = getTask(this.#db, taskId);
      if (row === null || row.state === "archived" || row.state === "moved") return "left";
      if (row.state === "receiving") {
        const discarded = await serialised(taskKey(taskId), async () => {
          const now = getTask(this.#db, taskId);
          if (now?.state !== "receiving") return false;
          await this.#discard(now);
          return true;
        });
        if (discarded) return "done";
        continue;
      }
      // On the prompt chain: a prompt in flight is queued or has started its turn by then, and any later one is refused.
      const reserved = await serialised(`prompt\0${taskId}`, async () => {
        if (this.#archiving.has(taskId)) return false;
        this.#archiving.add(taskId);
        return true;
      });
      if (reserved) break;
      // An archive under way: the task is looked at again once it is over.
      if (Date.now() >= deadline) return giveUp("its archive did not end");
      await Bun.sleep(STOP_POLL_MS);
    }
    try {
      await this.#dropQueue(taskId);
      if (this.#isMoving(this.#row(taskId))) {
        // Refused once too late (or with no move of it here): what the move comes to is waited for all the same.
        await this.cancelMove(taskId).catch(() => {});
        while (this.#moving.has(taskId)) {
          if (Date.now() >= deadline) return giveUp("its move did not end");
          await Bun.sleep(STOP_POLL_MS);
        }
        const state = getTask(this.#db, taskId)?.state;
        if (state === undefined || state === "moved" || state === "archived") return "left";
        if (state === "moving") return "deferred";
      }
      const cut = await this.#cutTurns(taskId, deadline);
      if (cut === "held") return "deferred";
      if (cut === "late") return giveUp("its turn did not end");
      // Steers the cut turn ended without are put back in front of the queue (`#requeueFront`).
      await this.#dropQueue(taskId);
      await this.#archive(taskId, false, { force: true });
      return "done";
    } finally {
      this.#archiving.delete(taskId);
    }
  }

  /** Drops what task `taskId` has been sent and not started on: its live turn's steers Claude Code has not taken, and its queue. */
  async #dropQueue(taskId: string): Promise<void> {
    await this.#live.get(taskId)?.takeBack();
    updateTask(this.#db, taskId, { queued: null });
    this.#emitQueued(taskId);
  }

  /**
   * Aborts each turn of task `taskId` the Harness holds (parked, durable or live) and waits until it holds none (`cut`);
   * the turn's reservation (`#pending`), which an aborted turn never clears, goes then. `held`, without waiting, when a
   * pool update holds turns while there is one: the Harness only marks its abort, to run once it runs again. `late` when
   * there is one still at `deadline`.
   */
  async #cutTurns(taskId: string, deadline: number): Promise<"cut" | "held" | "late"> {
    const aborted = new Set<TaskInspection["record"]["id"]>();
    for (;;) {
      // A turn `startQueued` is creating (begun before the reservation) is in the Harness once it is made.
      if (!this.#starting.has(taskId)) {
        const { tasks } = await this.#harness.inspect(BACKGROUND_CONTEXT);
        const turns = tasks.filter((t) => t.record.kind === MeddleTurn.definition.name
          && (t.record.input as TurnInput).taskId === taskId && t.record.state.status !== "terminal");
        if (turns.length === 0) break;
        for (const t of turns) {
          if (aborted.has(t.record.id)) continue;
          aborted.add(t.record.id);
          await this.#harness.abortTask(t.record.id, BACKGROUND_CONTEXT);
        }
        if (this.#holds.turns !== null) return "held";
      }
      if (Date.now() >= deadline) return "late";
      await Bun.sleep(STOP_POLL_MS);
    }
    this.#pending.delete(taskId);
    return "cut";
  }

  /**
   * Restores task `taskId`, archived on this node, here: the task's bookmarks come back from its line rows, held here
   * (`#takeLines`), and each project's workspace starts on its project's line; the folder is provisioned from the
   * manifest and the archive's files are unpacked into it (a task without a project's transcript into this node's
   * slot). The row is `idle` again, no longer archived, its lines' rows live again (`holdLineRows`, then applied here),
   * and the archive is deleted. No other node is asked anything but for the files of its prompts, which are written
   * under the task again without waiting (`#rewriteAttachments`). On failure, what it made is taken off again and the
   * task stays archived. While it runs, another restore of the task is refused (`task is being restored`). Refused
   * `project <name> was removed` for a task of a removed project.
   */
  async restoreHere(taskId: string): Promise<TaskManifest> {
    this.#refuseRestoreRemoved(this.#row(taskId));
    const deps = this.#replicaDeps();
    if (deps === null) throw new Error("this node has no pool");
    if (this.#restoring.has(taskId)) throw new Error("task is being restored");
    if (this.#holds.work !== null) throw new Error(this.#holds.work);
    if (this.#holds.hosting !== null) throw new Error(`this node takes no tasks now: ${this.#holds.hosting}`);
    // Reserved before the first await: the row says `archived` until the restore is done, and a restore-move of it
    // started meanwhile would take the task away from under it.
    this.#restoring.add(taskId);
    try {
      return await this.#restoreHereLocked(taskId, deps);
    } finally {
      this.#restoring.delete(taskId);
    }
  }

  /** `restoreHere`'s work, under the task's key; the caller holds the reservation. */
  async #restoreHereLocked(taskId: string, deps: ReplicaDeps): Promise<TaskManifest> {
    const self = deps.pool.identity.id;
    return serialised(taskKey(taskId), async () => {
      const row = this.#row(taskId);
      // A restore-move of it has started (its row still says `archived` until its `prepare` runs).
      if (this.#moving.has(taskId)) throw new Error("task is moving");
      if (row.state !== "archived") throw new Error(`task is ${row.state}`);
      if (row.archived_on !== self) throw new Error(`task is archived on ${shortId(row.archived_on ?? "another node")}`);
      const projectIds = projectsOf(row).map((p) => p.id);
      // From the removed list's check to the task's line rows: a removal of one of its projects waits, or this refuses.
      return withProjectLocks(projectIds, async () => {
        const removed = this.#removedProblem(projectIds);
        if (removed !== null) throw new Error(removed);
        const manifest = await this.reopenReleasedLines(taskId);
        const file = paths(this.#cfg).archiveFile(taskId);
        const archive = await readArchive(file);
        // What a node that stopped while archiving it left.
        await this.#clearLeftovers(manifest);
        let restored: TaskManifest;
        try {
          const parents: Record<string, string> = {};
          for (const p of manifest.projects) {
            const project = getProject(this.#db, p.id);
            if (project === null) throw new Error(`unknown project: ${p.id}`);
            parents[p.id] = await this.#takeLines(deps, project, taskId, p.name);
          }
          restored = await provisionFromManifest(this.#cfg, this.#db, manifest, parents, "idle", { keepRow: true });
          await unpackArchiveFiles(this.#cfg, taskId, archive);
          await adoptTranscriptSlot(this.#cfg, this.#db, restored);
          updateTask(this.#db, taskId, { state: "idle", archived_on: null, archived_at: null, manifest: JSON.stringify(restored) });
        } catch (err) {
          // Back to what an archived task has here: no folder, no workspace, no task bookmarks.
          await releaseFolder(this.#cfg, this.#db, taskId).catch(() => {});
          throw err;
        }
        holdLineRows(this.#db, self, taskId);
        await this.#applyProjects(deps, this.#row(taskId), "was restored");
        await rm(file, { force: true });
        this.#emitState(taskId, "idle");
        void this.#rewriteAttachments(taskId);
        return restored;
      });
    });
  }

  /**
   * Opens again each project's own line of task `taskId`, archived here, that its acceptance released (its row held
   * here, with no commit), so that a restore, here or through a move, takes it as it takes any line: at the project's
   * default branch as its rows compute it, which holds the accepted work, as its base too, archived as the task is, at
   * the line's epoch. The manifest's `base` for the project becomes that commit: the restored task's work is measured
   * from there (none yet, so it is not accepted again at once), and its workspace cannot rewrite the branch. Returns
   * the manifest, written to the task's row when a line was opened. Rejects, opening none, when a branch cannot be
   * read (`defaultBranchCommit`'s reason).
   */
  async reopenReleasedLines(taskId: string): Promise<TaskManifest> {
    const deps = this.#replicaDeps();
    const manifest = JSON.parse(this.#row(taskId).manifest) as TaskManifest;
    if (deps === null) return manifest;
    const self = deps.pool.identity.id;
    const opened: Array<{ project: Project; name: string; epoch: number; commit: string }> = [];
    for (const p of manifest.projects) {
      const line = listLineRows(this.#db, p.id, taskId).find((r) => r.name === p.name);
      if (line === undefined || line.commit !== null || line.holder !== self) continue;
      const project = getProject(this.#db, p.id);
      if (project === null) throw new Error(`unknown project: ${p.id}`);
      try {
        opened.push({ project, name: p.name, epoch: line.epoch, commit: await defaultBranchCommit({ ...deps, selfId: self }, project) });
      } catch (err) {
        throw new Error(`${p.name}: its work was accepted, and its line cannot start again on its default branch: ${messageOf(err)}`);
      }
    }
    if (opened.length === 0) return manifest;
    for (const { project, name, epoch, commit } of opened) {
      writeLineRow(this.#db, { project: project.id, task: taskId, name, holder: self, epoch, commit, base: [commit], archived: true });
      this.#log(`meddle: restore: ${taskId}'s line ${shortId(project.id)}/${name}, released as its work was accepted, starts again on ${project.defaultBranch} at ${commit.slice(0, 12)}`);
    }
    const reopened: TaskManifest = {
      ...manifest,
      projects: manifest.projects.map((p) => {
        const o = opened.find((x) => x.project.id === p.id);
        return o === undefined ? p : { ...p, base: [o.commit] };
      }),
    };
    updateTask(this.#db, taskId, { manifest: JSON.stringify(reopened) });
    return reopened;
  }

  /**
   * Restores task `taskId`, archived on this node, on node `node` (spec 21.4): `"here"` or this node's id restores it
   * here (`restoreHere`); another node's id moves it there from its archive (a `meddle.move` with `fromArchive`, refused
   * first as `checkMove` says); null lets placement pick the node over the roster, as for a new task of the manifest's
   * projects (the primary's home first). Resolves with the node once the restore is done here, or once the move has
   * started (`onMove` and `onState` tell how it goes). Refused `project <name> was removed` for a task of a removed
   * project.
   */
  async restore(taskId: string, node: string | null): Promise<{ nodeId: string }> {
    const pool = this.#pool;
    if (pool === undefined) throw new Error("this node has no pool");
    const self = pool.identity.id;
    const row = this.#row(taskId);
    this.#refuseRestoreRemoved(row);
    if (this.#restoring.has(taskId)) throw new Error("task is being restored");
    if (this.#moving.has(taskId)) throw new Error("task is moving");
    if (this.#holds.work !== null) throw new Error(this.#holds.work);
    if (row.state !== "archived") throw new Error(`task is ${row.state}`);
    if (row.archived_on !== self) throw new Error(`task is archived on ${shortId(row.archived_on ?? "another node")}`);
    let target: string;
    if (node === "here" || node === self) target = self;
    else if (node !== null) {
      this.checkMove(row, node, false, true);
      target = node;
    } else {
      const manifest = JSON.parse(row.manifest) as TaskManifest;
      const ids = manifest.projects.map((p) => p.id);
      const primary = manifest.primaryProjectId;
      // Only nodes the restore-move could go to: placement never picks one `checkMove` then refuses (another or an
      // unknown Claude Code version, …). This node stays a candidate: a restore here is no move.
      const movable = (nodeId: string) => {
        try {
          this.checkMove(row, nodeId, false, true);
          return true;
        } catch {
          return false;
        }
      };
      target = await this.chooseNode(primary === null ? ids : [primary, ...ids.filter((id) => id !== primary)], movable);
    }
    if (target === self) {
      await this.restoreHere(taskId);
      return { nodeId: self };
    }
    await this.moveTo(taskId, target, false, true);
    return { nodeId: target };
  }

  /**
   * The node a task of `projectIds` (the first is the primary) goes to when none is named: `place` over every member
   * as the roster last heard of it and this node as it is now, leaving out the other nodes `accept` refuses. Refused
   * with placement's reason, or this node's own when no other node is online.
   */
  async chooseNode(projectIds: string[], accept: (nodeId: string) => boolean = () => true): Promise<string> {
    const pool = this.#pool;
    if (pool === undefined) throw new Error("this node has no pool");
    const hosting = await this.hostingProblem();
    const self = {
      nodeId: pool.identity.id,
      hostsTasks: hosting === null,
      running: this.running(),
      taskCount: listLiveTasks(this.#db).length,
      projects: listProjects(this.#db).map((p) => ({ id: p.id, home: p.home })),
      limit: pool.settings.runningLimit(),
    };
    const nodes = placementCandidates(pool.store.roster(), (id) => pool.net.isOnline(id), self, (id) => pool.isGone(id))
      .filter((n) => n.nodeId === self.nodeId || accept(n.nodeId));
    const choice = place({ projectIds, nodes });
    if (!("error" in choice)) return choice.nodeId;
    // Alone (the only member, or the only one online): the reason is this node's own.
    if (!nodes.some((n) => n.online && n.nodeId !== self.nodeId)) {
      if (hosting !== null) throw new Error(hostingRefusal(hosting));
      if (self.limit > 0 && self.running >= self.limit) throw new Error("this node is at its running limit; use --here");
    }
    throw new Error(choice.error);
  }

  /**
   * Deletes task `taskId` from this node: only an `archived` or `moved` one (else `task is <state>`). What is left of its
   * folder goes first (an archive whose folder removal was cut short, a move whose cleanup has not run: the folder, the
   * workspaces and the task's bookmarks), then, with a pool, its bookmarks in each project's repo here and, for an
   * archived task (a moved one lives on elsewhere), its whole line: every row released (`releaseLineRows`), applied
   * here at once. No other node is asked anything. Then its archive (or a move's leftover), then its row, event log
   * and transcript rows.
   */
  async deleteTask(taskId: string): Promise<void> {
    await serialised(taskKey(taskId), async () => {
      const row = this.#row(taskId);
      if (this.#moving.has(taskId)) throw new Error("task is moving");
      if (row.state !== "archived" && row.state !== "moved") {
        throw new Error(`task is ${row.state}${row.state === "idle" ? "; only an archived task is deleted: archive it first" : ""}`);
      }
      const deps = this.#replicaDeps();
      const manifest = JSON.parse(row.manifest) as TaskManifest;
      // A queue the archive left (an older meddle's) must not outlive the lines it was written on.
      if (row.state === "archived") this.#leaveQueue(taskId, UNQUEUED_ARCHIVED);
      if (deps !== null) {
        await releaseFolder(this.#cfg, this.#db, taskId);
        await this.#releaseTask(deps, manifest, row.state === "archived");
      } else await this.#clearLeftovers(manifest);
      const p = paths(this.#cfg);
      await rm(p.archiveFile(taskId), { force: true });
      await rm(p.movedFile(taskId), { force: true });
      deleteTask(this.#db, taskId, row.session_id);
      this.#forgetAcceptance(taskId);
      // Told with the state it had: whoever lists this node's tasks reads them again.
      this.#emitState(taskId, row.state as TaskState);
    });
  }

  /**
   * What `deleteTask` takes off the projects' repos, with a pool: the task's bookmarks in each, and, with `release`, its
   * line (`releaseLineRows`), applied here at once.
   */
  async #releaseTask(deps: ReplicaDeps, manifest: TaskManifest, release: boolean): Promise<void> {
    const taskId = manifest.id;
    for (const p of manifest.projects) {
      if (getProject(this.#db, p.id) === null) continue;
      await this.#forgetBookmarks(p.replica, taskId).catch(() => {});
      if (!release) continue;
      releaseLineRows(this.#db, taskId, [], p.id);
      // Its released rows applied here now: the line's refs (and its base's) go at once, not at the applier's next pass.
      await applyProject(deps, p.id, APPLY_AT_TURN_END_MS).catch((err: unknown) => {
        this.#log(`meddle: apply: project ${shortId(p.id)} as ${taskId} was deleted failed: ${messageOf(err)}`);
      });
    }
  }

  // ─── accepting a task's work ───

  /**
   * Whether task `taskId`'s work is accepted (`acceptance`), as this node, its holder, last checked: `"partly"` when a
   * branch contains the lines of some of its projects only. `"no"` for a task never checked here.
   */
  acceptance(taskId: string): Acceptance {
    return this.#acceptance.get(taskId) ?? "no";
  }

  /** Called whenever what `acceptance` answers for a task changes. */
  onAcceptance(cb: (taskId: string, acceptance: Acceptance) => void): () => void {
    this.#acceptanceListeners.add(cb);
    return () => { this.#acceptanceListeners.delete(cb); };
  }

  /**
   * Checks the acceptance of each live task here whose project's branch rows change (`branchChanges`: a push here or on
   * another node), of a task whose own line rows change (`lineChanges`), and of every live task here once, now.
   */
  #watchAcceptance(): void {
    if (this.#stopAcceptance !== undefined || this.#closed) return;
    const live = (): TaskRow[] => {
      try {
        return listLiveTasks(this.#db);
      } catch {
        return []; // a closed database: the node has stopped
      }
    };
    const stopBranches = branchChanges.subscribe((projectId) => {
      this.#branchVersions.set(projectId, (this.#branchVersions.get(projectId) ?? 0) + 1);
      for (const row of live()) if (manifestNames(row, projectId)) this.#checkAcceptance(row.id);
    });
    const stopLines = lineChanges.subscribe(({ task }) => {
      let row: TaskRow | null;
      try {
        row = getTask(this.#db, task);
      } catch {
        return;
      }
      if (row !== null && row.state !== "moved" && row.state !== "receiving" && row.state !== "archived") this.#checkAcceptance(task);
    });
    this.#stopAcceptance = () => {
      stopBranches();
      stopLines();
    };
    for (const row of live()) this.#checkAcceptance(row.id);
  }

  /** Project `projectId`'s branches as the current version of its branch rows computes them (`branchTips`), cached. */
  #tipsOf(deps: ReplicaDeps, projectId: string): Promise<BranchTips> {
    const version = this.#branchVersions.get(projectId) ?? 0;
    const cached = this.#tips.get(projectId);
    if (cached !== undefined && cached.version === version) return cached.tips;
    const tips = branchTips(deps, projectId);
    const entry = { version, tips };
    this.#tips.set(projectId, entry);
    const drop = () => { if (this.#tips.get(projectId) === entry) this.#tips.delete(projectId); };
    // A reading that lacked a commit (or failed) is read again next time: the commit may have come since.
    tips.then((t) => { if (t.error !== null) drop(); }, drop);
    return tips;
  }

  /**
   * Checks whether task `taskId`'s work is accepted (`#acceptOnce`), once the write that asked for it is done: one check
   * per task at a time, and one more after it when asked for meanwhile (its own archive's row writes ask for one, which
   * finds the task archived). A failure is logged (`meddle: accept: …`).
   */
  #checkAcceptance(taskId: string): void {
    if (this.#pool === undefined || this.#closed) return;
    const running = this.#acceptChecks.get(taskId);
    if (running !== undefined) {
      running.again = true;
      return;
    }
    const check = { again: true };
    this.#acceptChecks.set(taskId, check);
    void (async () => {
      while (check.again && !this.#closed) {
        check.again = false;
        // Never inside the write that asked for it (rows are written in transactions): after it.
        await Promise.resolve();
        try {
          await this.#acceptOnce(taskId);
        } catch (err) {
          this.#log(`meddle: accept: could not check whether ${taskId}'s work is accepted: ${messageOf(err)}`);
        }
      }
      this.#acceptChecks.delete(taskId);
    })();
  }

  /**
   * Checks task `taskId`'s acceptance (`acceptanceOf`) when it is live here and neither moving nor being archived, and
   * records it. A task accepted, and idle with nothing queued, is archived with its lines released (`#archive`), or
   * continues on the branch when it was accepted to (`#continueOnBranch`); one mid-turn is checked again as its turn
   * ends (`#turnState`). A check that lacked a commit a row names is made again
   * `ACCEPT_RETRY_MS` later.
   */
  async #acceptOnce(taskId: string): Promise<void> {
    const deps = this.#replicaDeps();
    const checkable = (row: TaskRow | null): row is TaskRow =>
      row !== null && (row.state === "idle" || row.state === "running" || row.state === "waiting")
      && !this.#isMoving(row) && !this.#archiving.has(taskId);
    const row = getTask(this.#db, taskId);
    if (deps === null || !checkable(row)) return;
    const manifest = JSON.parse(row.manifest) as TaskManifest;
    if (manifest.projects.length === 0) return;
    const { verdict, pending } = await acceptanceOf(deps, manifest, (id) => this.#tipsOf(deps, id));
    const now = getTask(this.#db, taskId);
    if (this.#closed || !checkable(now)) return;
    this.#setAcceptance(taskId, verdict);
    if (pending === null) {
      this.#acceptPending.delete(taskId);
      this.#acceptPendingLogged.delete(taskId);
    } else if (!this.#acceptPending.has(taskId)) this.#acceptPending.add(taskId);
    else if (!this.#acceptPendingLogged.has(taskId)) {
      // Still lacking after a retry: said once per task, until a check lacks nothing.
      this.#acceptPendingLogged.add(taskId);
      this.#log(`meddle: accept: whether ${taskId}'s work is accepted is not known yet: ${pending}`);
    }
    if (pending !== null && !this.#acceptRetries.has(taskId)) {
      const timer = setTimeout(() => {
        this.#acceptRetries.delete(taskId);
        this.#checkAcceptance(taskId);
      }, ACCEPT_RETRY_MS);
      timer.unref?.();
      this.#acceptRetries.set(taskId, timer);
    }
    // Held by a pool update: checked again once the hold lifts (`setHolds`).
    if (verdict !== "accepted" || this.#holds.work !== null) return;
    try {
      this.#refuseArchive(now);
    } catch {
      return; // mid-turn, or prompts queued: checked again as its turn ends
    }
    if ((await this.#durableTurn(taskId)) !== undefined) {
      // A failed turn left idle while the Harness still holds it: checked again once it is gone.
      this.#awaitTurnGone(taskId);
      return;
    }
    if (projectsOf(now).some((p) => this.#ownLine(taskId, p)?.continues === true)) {
      // A failed continue is tried again later, not at once: the line write it makes asks for another check.
      if (this.#continueRetries.has(taskId)) return;
      try {
        // Only once the work is on the default branch: a push of it to any branch accepts it too.
        if ((await this.#landings(deps, taskId, JSON.parse(now.manifest) as TaskManifest)) === null) return;
        await this.#continueOnBranch(taskId);
      } catch (err) {
        this.#log(`meddle: accept: ${taskId}'s work is accepted, but the task did not continue on its branch: ${messageOf(err)}`);
        const timer = setTimeout(() => {
          this.#continueRetries.delete(taskId);
          this.#checkAcceptance(taskId);
        }, ACCEPT_RETRY_MS);
        timer.unref?.();
        this.#continueRetries.set(taskId, timer);
      }
      return;
    }
    try {
      await this.#archive(taskId, true);
    } catch (err) {
      this.#log(`meddle: accept: ${taskId}'s work is accepted, but the task was not archived: ${messageOf(err)}`);
    }
  }

  /**
   * Where the work of each project of task `taskId` whose own line `continues` landed: its default branch and that
   * branch's commit, as the rows compute it. Null when none continues, or one's work (its line's effective head) is not
   * on its default branch, which has it only once a push of it to another branch accepted it.
   */
  async #landings(deps: ReplicaDeps, taskId: string, manifest: TaskManifest): Promise<Landing[] | null> {
    const landed: Landing[] = [];
    for (const p of manifest.projects) {
      const line = this.#ownLine(taskId, p);
      if (line === null || !line.continues || line.commit === null) continue;
      const project = getProject(this.#db, p.id);
      if (project === null || project.defaultBranch === null) return null;
      const commit = await defaultBranchCommit({ ...deps, selfId: deps.pool.identity.id }, project);
      const head = await effectiveHead(deps.cfg, project.replica, line.commit);
      if (!(await containedIn(deps.cfg, project.replica, head, [commit]))) return null;
      landed.push({ p, branch: project.defaultBranch, commit });
    }
    return landed.length === 0 ? null : landed;
  }

  /**
   * Has task `taskId`, whose work is accepted and on its default branch (`#landings`), continue rather than be archived
   * (Accept & continue: a project's own line row `continues`). On the task's prompt chain, so that a prompt sent
   * meanwhile waits for it, and under its key; only while it is still idle with nothing queued, no turn of it in the
   * Harness and no pool update holding work (nor turns, when it has a prompt kept for after landing), and its work
   * still accepted and landed once its lines are written as they are now. Each such project's workspace then starts a
   * new change on the branch's commit (`jj new`), which becomes the project's base, the manifest's and its own line
   * row's: the task has no work again, and is no longer accepted. The task leaves the queue, a `landed` event tells
   * where each project's work landed, and then the lines are written there. The prompt its line row kept (`then`), read
   * before it left the queue, is then sent as its next prompt (`#sendThen`), even when that write failed: its work did
   * land. Returns whether it did. One that stops after `jj new` is done again by the next check: the line row still
   * names the landed work.
   */
  async #continueOnBranch(taskId: string): Promise<boolean> {
    const deps = this.#replicaDeps();
    if (deps === null) return false;
    return serialised(`prompt\0${taskId}`, () => serialised(taskKey(taskId), async () => {
      const ready = (): TaskRow | null => {
        const row = getTask(this.#db, taskId);
        if (row === null || this.#archiving.has(taskId) || this.#closed || this.#holds.work !== null) return null;
        // Its kept prompt starts a turn as it continues: not while no turn may start (the hold's lifting checks again).
        const keeps = projectsOf(row).some((p) => (this.#ownLine(taskId, p)?.then ?? null) !== null);
        if (this.#holds.turns !== null && keeps) return null;
        try {
          this.#refuseArchive(row);
        } catch {
          return null; // a turn, a prompt or a move came in meanwhile: checked again once it is over
        }
        return row;
      };
      const row = ready();
      if (row === null || (await this.#durableTurn(taskId)) !== undefined) return false;
      await this.#dropScheduledLines(taskId);
      await this.#writeLinesNext(taskId);
      const manifest = JSON.parse(row.manifest) as TaskManifest;
      if ((await acceptanceOf(deps, manifest, (id) => this.#tipsOf(deps, id))).verdict !== "accepted") return false;
      const landed = await this.#landings(deps, taskId, manifest);
      if (landed === null || ready() === null) return false;
      for (const { p, commit } of landed) await jj(["new", commit], join(paths(this.#cfg).task(taskId), p.workspace), this.#cfg);
      const next: TaskManifest = {
        ...manifest,
        projects: manifest.projects.map((p) => {
          const l = landed.find((x) => x.p.id === p.id);
          return l === undefined ? p : { ...p, base: [l.commit] };
        }),
      };
      await writeManifest(this.#cfg, next);
      // Nothing is awaited from here until the lines are written: the base, the queue and the event go together.
      updateTask(this.#db, taskId, { manifest: JSON.stringify(next) });
      notify(this.#manifestListeners, (cb) => cb(taskId, next));
      let kept: { then: Then; landing: Landing } | null = null;
      for (const landing of landed) {
        const line = this.#ownLine(taskId, landing.p);
        if (line === null) continue;
        writeLineRow(this.#db, { ...line, base: [landing.commit] });
        // Read before the queue is left, which clears it.
        if (kept === null && line.then !== null) kept = { then: line.then, landing };
      }
      this.#leaveQueue(taskId, UNQUEUED_LANDED);
      for (const { branch, commit } of landed) this.#record(taskId, { type: "meddle", subtype: "landed", branch, commit });
      this.#log(`meddle: accept: ${taskId}'s work landed; it continues on ${landed.map((l) => `${l.branch} at ${l.commit.slice(0, 12)}`).join(", ")}`);
      // Reserved before the next await, so that no other turn starts ahead of the kept prompt's.
      if (kept !== null) this.#pending.add(taskId);
      try {
        await this.#writeLinesNext(taskId);
      } finally {
        if (kept !== null) await this.#sendThen(taskId, kept.then, kept.landing);
      }
      return true;
    }));
  }

  /**
   * Starts task `taskId`'s turn of `then`, the prompt kept for after its work landed (`landing`), which the caller has
   * reserved in `#pending`: Claude Code is told where the work landed before the prompt; yours is logged as written,
   * the agent's as meddle's `then`. It is no input of the user's that runs in the task (`#inputRuns`): the task has
   * left the queue as it landed.
   */
  async #sendThen(taskId: string, then: Then, landing: Landing): Promise<void> {
    try {
      await this.#createTurn({
        taskId, prompt: then.text, attachments: then.attachments,
        landed: { branch: landing.branch, commit: landing.commit, by: then.by },
      });
    } catch (err) {
      this.#pending.delete(taskId);
      throw err;
    }
  }

  /**
   * Checks task `taskId`'s acceptance again once the Harness no longer holds a turn of it, looking every
   * `ACCEPT_TURN_POLL_MS` while the task stays idle here (a turn that starts again checks at its own end).
   */
  #awaitTurnGone(taskId: string): void {
    if (this.#acceptTurnWaits.has(taskId)) return;
    this.#acceptTurnWaits.add(taskId);
    void (async () => {
      try {
        while (!this.#closed && getTask(this.#db, taskId)?.state === "idle") {
          if ((await this.#durableTurn(taskId)) === undefined) {
            this.#checkAcceptance(taskId);
            return;
          }
          await Bun.sleep(ACCEPT_TURN_POLL_MS);
        }
      } catch {
        // A closed node: nothing to check.
      } finally {
        this.#acceptTurnWaits.delete(taskId);
      }
    })();
  }

  /** Drops what this node knows of task `taskId`'s acceptance: it is archived, moved away or deleted. */
  #forgetAcceptance(taskId: string): void {
    this.#setAcceptance(taskId, "no");
    clearTimeout(this.#acceptRetries.get(taskId));
    this.#acceptRetries.delete(taskId);
    clearTimeout(this.#continueRetries.get(taskId));
    this.#continueRetries.delete(taskId);
    this.#acceptPending.delete(taskId);
    this.#acceptPendingLogged.delete(taskId);
  }

  /** Records task `taskId`'s acceptance, and tells the listeners when it changed (`"no"` is kept as none). */
  #setAcceptance(taskId: string, verdict: Acceptance): void {
    if (this.acceptance(taskId) === verdict) return;
    if (verdict === "no") this.#acceptance.delete(taskId);
    else this.#acceptance.set(taskId, verdict);
    notify(this.#acceptanceListeners, (cb) => cb(taskId, verdict));
  }

  // ─── queueing a task on its project's train ───

  /**
   * Accepts task `taskId`: queues it on its project's train by recording on the task's own line row, which this node
   * holds, when (`setQueued`), so the queue replicates and moves with the task. An idle or a running task can be
   * accepted; a running one stays queued when its turn ends. Accepting a queued task changes nothing. With `continue`,
   * the row also says that the task continues once its work lands, rather than being archived (`#continueOnBranch`);
   * with `then` too, the prompt (its text and attachments, yours: `by` `user`) the task is sent once its work has
   * landed, kept on the row with the queue and gone with it. A `then` with a blank text and no attachments is none.
   * Refused:
   * - `then` without `continue`: `then needs continue`;
   * - an attachment of `then`, as `prompt` refuses one;
   * - while the task is not live here, or is moving or being archived (the state's own message);
   * - a merge task: `a merge task lands with its train`;
   * - work in several projects: `accept handles one project for now; push to land the rest`;
   * - prompts waiting, queued for a later turn or steered into the running turn: `send or clear the waiting prompts
   *   first`, so that nothing newer than what the user accepted runs after it;
   * - no work to land, the line's effective head at or below its base or already on the project's default branch:
   *   `nothing to land: the task's work is already on <branch>`.
   * One at a time with the task's prompts (their chain), so that a prompt sent just before is waiting or has run, and
   * one sent just after unqueues it.
   */
  accept(taskId: string, options: { continue?: boolean; then?: GivenThen } = {}): Promise<void> {
    const continues = options.continue ?? false;
    const given = options.then;
    const blank = given !== undefined && given.text.trim() === "" && (given.attachments ?? []).length === 0;
    const then = given === undefined || blank ? null : given;
    if (then !== null && !continues) return Promise.reject(new Error("then needs continue"));
    return serialised(`prompt\0${taskId}`, () => this.#accept(taskId, continues, then));
  }

  async #accept(taskId: string, continues: boolean, given: GivenThen | null): Promise<void> {
    const deps = this.#replicaDeps();
    if (deps === null) throw new Error("this node has no pool");
    let then: Then | null = null;
    if (given !== null) {
      const attachments = given.attachments ?? [];
      await this.#ensureAttachments(attachments);
      // As a prompt's: whatever else a caller put on an attachment is not kept.
      const refs = attachments.map(({ hash, name, type, size }) => ({ hash, name, type, size }));
      then = { text: given.text, attachments: refs, by: "user" };
    }
    /** Throws why the task cannot be accepted now; the manifest of one that can. Asked again once git has answered. */
    const check = (): TaskManifest => {
      this.#refuseElsewhere(taskId);
      if (this.#archiving.has(taskId)) throw new Error("task is being archived");
      const manifest = JSON.parse(this.#row(taskId).manifest) as TaskManifest;
      if (manifest.merge !== undefined) throw new Error("a merge task lands with its train");
      if (manifest.projects.length > 1) throw new Error("accept handles one project for now; push to land the rest");
      if (this.queued(taskId).length > 0) throw new Error("send or clear the waiting prompts first");
      return manifest;
    };
    const p = check().projects[0];
    if (p === undefined) throw new Error("nothing to land: the task has no project");
    const project = getProject(this.#db, p.id);
    if (project === null) throw new Error(`unknown project: ${p.id}`);
    const line = this.#ownLine(taskId, p);
    if (line === null || line.commit === null) throw new Error(`this node holds no line of ${project.name} for the task`);
    if (line.queuedAt !== null) return;
    const branch = project.defaultBranch;
    if (branch === null) throw new Error(`${project.name} has no default branch to land on`);
    const { cfg } = deps;
    const head = await effectiveHead(cfg, project.replica, line.commit);
    // Work is what is above the line's base commits and not on the branch yet.
    const base = [...new Set([...line.base, ...p.base])];
    const tip = await defaultBranchCommit({ cfg, db: deps.db, selfId: deps.pool.identity.id, pool: deps.pool, log: this.#log }, project);
    if ((await containedIn(cfg, project.replica, head, base)) || (await containedIn(cfg, project.replica, head, [tip]))) {
      throw new Error(`nothing to land: the task's work is already on ${branch}`);
    }
    // Nothing is awaited from here on: a move, an archive or a queue that came in meanwhile counts.
    check();
    const now = this.#ownLine(taskId, p);
    if (now === null || now.queuedAt !== null) return;
    const queuedAt = new Date().toISOString();
    const written = setQueued(this.#db, p.id, taskId, p.name, queuedAt, continues, then);
    notify(this.#queueListeners, (cb) => cb(taskId, { queuedAt, project: p.id, then: written.then }, null));
  }

  /**
   * Takes task `taskId` off its project's train for `reason` (what `onQueue` tells, and the dashboard shows): its line
   * row says it is not queued. A reason of the train's (any but `UNQUEUED_AS_ASKED`) stays in the task's conversation
   * too, as a `train_left` event. A task not queued stays as it is. Refused while the task is not live here (moved,
   * archived, being received) or is moving.
   */
  async unqueue(taskId: string, reason: string): Promise<void> {
    this.#refuseElsewhere(taskId);
    if (this.#unqueue(taskId, reason) && !UNQUEUED_AS_ASKED.has(reason)) {
      this.#record(taskId, { type: "meddle", subtype: "train_left", reason });
    }
  }

  /**
   * Where task `taskId` is queued (when, and the project's id), and what it is sent once its work has landed, as its
   * line row says; null when it is not, or not held here.
   */
  queue(taskId: string): TaskQueue | null {
    const line = this.#queuedLine(taskId);
    return line === null ? null : { queuedAt: line.queuedAt!, project: line.project, then: line.then };
  }

  /** The own line row of task `taskId` that says it is queued, when this node holds one. */
  #queuedLine(taskId: string): LineRow | null {
    const row = this.#pool === undefined ? null : getTask(this.#db, taskId);
    if (row === null) return null;
    for (const p of projectsOf(row)) {
      const line = this.#ownLine(taskId, p);
      if (line !== null && line.queuedAt !== null) return line;
    }
    return null;
  }

  /**
   * The note task `taskId`'s agent left for after its work lands (`ready`'s `then`, its `text`): kept, as the agent's
   * (`by` `agent`), when the task is queued to continue and its accept gave no prompt, replacing a note it left before.
   * Answers which: `"kept"`, `"yours"` (the accept gave one, which stands) or `"none"` (the task is not queued to
   * continue here). Called from the task's train turn, which runs on its holder.
   */
  leaveThen(taskId: string, text: string): "kept" | "yours" | "none" {
    const line = this.#queuedLine(taskId);
    if (line === null || !line.continues) return "none";
    if (line.then?.by === "user") return "yours";
    const written = setThen(this.#db, line.project, taskId, line.name, { text, attachments: [], by: "agent" });
    const queue = { queuedAt: written.queuedAt!, project: written.project, then: written.then };
    notify(this.#queueListeners, (cb) => cb(taskId, queue, null));
    return "kept";
  }

  /**
   * Called whenever a task is queued here (`queue` is where, `reason` null), what a queued one is sent once its work
   * lands changes (the same), or it leaves the queue (`queue` null, and the `reason` it went, as `unqueue` was given it
   * or as input of the user's or an archive made it).
   */
  onQueue(cb: (taskId: string, queue: TaskQueue | null, reason: string | null) => void): () => void {
    this.#queueListeners.add(cb);
    return () => { this.#queueListeners.delete(cb); };
  }

  /** Task `taskId`'s own line row of its project `p`, when this node holds it: the row that says whether it is queued. */
  #ownLine(taskId: string, p: ManifestProject): LineRow | null {
    const self = this.#pool?.identity.id;
    const line = listLineRows(this.#db, p.id, taskId).find((r) => r.name === p.name);
    return line !== undefined && line.holder === self ? line : null;
  }

  /**
   * Takes the task off the queue, if it is on it, and tells the listeners: whether it was. A task without a project has
   * no queue, nor has a removed project (its rows are not written again).
   */
  #unqueue(taskId: string, reason: string): boolean {
    const row = this.#pool === undefined ? null : getTask(this.#db, taskId);
    if (row === null) return false;
    let left = false;
    for (const p of projectsOf(row)) {
      if (isRemoved(this.#db, p.id)) continue;
      const line = this.#ownLine(taskId, p);
      if (line === null || line.queuedAt === null) continue;
      setQueued(this.#db, p.id, taskId, p.name, null);
      left = true;
      notify(this.#queueListeners, (cb) => cb(taskId, null, reason));
    }
    return left;
  }

  /** `#unqueue` for what must go on whether or not it works: a failure is logged (`meddle: queue: …`), never thrown. */
  #leaveQueue(taskId: string, reason: string): void {
    try {
      this.#unqueue(taskId, reason);
    } catch (err) {
      this.#log(`meddle: queue: ${taskId} was not taken off its queue (${reason}): ${messageOf(err)}`);
    }
  }

  /**
   * Input of the user's runs in the task (a prompt starts a turn or is steered into one, Send now delivers, Retry runs
   * a turn again): a task accepted before it is no longer what the user accepted, so it leaves the queue. Never called
   * for a turn of the train's, nor an approval's answer, which carries on the work that was accepted.
   */
  #inputRuns(taskId: string): void {
    this.#leaveQueue(taskId, UNQUEUED_BY_INPUT);
  }

  // ─── what the merge train's conductor asks of a task's holder ───

  /**
   * How each of `taskIds` stands for the merge train here (`TrainTaskStatus`), in their order: `idle` when a train turn
   * could start on it now (live here and idle, no turn of it live, pending or in the Harness, no prompt waiting, neither
   * moving nor being archived), `train` while a train turn of it runs or is pending in the Harness, `busy` otherwise
   * (its own turn, held open by background work too; a turn the restart limit parked), `absent` when it is not live
   * here. One look at the Harness for all of them.
   */
  async trainStatus(taskIds: readonly string[]): Promise<TrainTaskStatus[]> {
    if (taskIds.length === 0) return [];
    const { tasks } = await this.#harness.inspect(BACKGROUND_CONTEXT);
    const turns = new Map<string, TaskInspection>();
    for (const t of tasks) if (t.record.kind === MeddleTurn.definition.name) turns.set((t.record.input as TurnInput).taskId, t);
    return taskIds.map((taskId): TrainTaskStatus => {
      const row = getTask(this.#db, taskId);
      if (row === null || row.state === "archived" || row.state === "moved" || row.state === "receiving") return { taskId, state: "absent", title: null };
      const live = this.#live.get(taskId);
      const turn = turns.get(taskId);
      const trainTurn = live?.train !== undefined || (turn !== undefined && (turn.record.input as TurnInput).train !== undefined && !isParked(turn));
      const busy = live !== undefined || turn !== undefined || this.#pending.has(taskId) || row.state !== "idle"
        || this.#isMoving(row) || this.#archiving.has(taskId) || this.queued(taskId).length > 0;
      return { taskId, state: trainTurn ? "train" : busy ? "busy" : "idle", title: row.title };
    });
  }

  /**
   * Abandons `commits` (commit ids) of task `taskId`'s work, the empty undescribed leftovers the merge train found in it,
   * in its workspace of the project whose repo has them, keeping bookmarks where they are (`abandon`), then writes its
   * lines. Its workspace sees them as its own, which another node's repo may not. Refused while the task is not live
   * here, and while it is not idle (`task is running`), so no turn of it races the rewrite: one at a time with its
   * prompts (their chain).
   */
  abandonLeftovers(taskId: string, commits: readonly string[]): Promise<void> {
    return serialised(`prompt\0${taskId}`, async () => {
      this.#refuseElsewhere(taskId);
      for (const c of commits) if (!COMMIT_ID.test(c)) throw new Error(`invalid commit: ${c}`);
      if (commits.length === 0) return;
      const row = this.#row(taskId);
      const idle = row.state === "idle" && !this.#live.has(taskId) && !this.#pending.has(taskId) && !this.#archiving.has(taskId);
      if (!idle || (await this.#durableTurn(taskId)) !== undefined) throw new Error("task is running");
      for (const p of (JSON.parse(row.manifest) as TaskManifest).projects) {
        const workspace = join(paths(this.#cfg).task(taskId), p.workspace);
        const here = await changesIn(workspace, commits.map((c) => `present(${c})`).join(" | "), this.#cfg);
        if (here.length > 0) await abandon(workspace, here.map((k) => k.commitId).join(" | "), this.#cfg);
      }
      await this.writeTaskLines(taskId);
    });
  }

  /**
   * Takes merge task `taskId` off this node, as the merge train does with a merge task it no longer needs: a turn of it
   * that runs is interrupted and waited for, then the task is archived and deleted (`archive`, `deleteTask`). A task
   * gone already is a no-op, one archived is only deleted. Refused for a task that is no merge task.
   */
  async discardMergeTask(taskId: string): Promise<void> {
    const row = getTask(this.#db, taskId);
    if (row === null) return;
    if ((JSON.parse(row.manifest) as TaskManifest).merge === undefined) throw new Error(`task ${taskId} is no merge task`);
    if (row.state !== "archived") {
      await this.awaitTurnEnd(taskId, true, BACKGROUND_CONTEXT, async () => {});
      if (getTask(this.#db, taskId)?.state !== "archived") await this.archive(taskId);
    }
    await this.deleteTask(taskId);
  }

  // ─── moving a task to another node ───

  /**
   * Starts moving task `taskId` to node `to` (a durable `meddle.move`); with `now`, a live turn is interrupted rather
   * than waited for; with `fromArchive`, the task archived here is restored there from its archive (`restore`). Refused, before anything starts, as `checkMove` says, or when the task's turn is parked. Resolves
   * once the move has started; `onMove` and `onState` tell how it goes.
   */
  async moveTo(taskId: string, to: string, now: boolean, fromArchive = false): Promise<void> {
    const row = this.#row(taskId);
    this.checkMove(row, to, false, fromArchive);
    // Reserved before the first await: one move per task.
    const reservation: MoveState = { to, phase: "prepare", error: null };
    this.#moving.set(taskId, reservation);
    try {
      const turn = await this.#durableTurn(taskId);
      if (turn !== undefined && isParked(turn)) throw new Error("the task's turn is parked; retry it first");
      const input: MoveInput = { taskId, to, now, ...(fromArchive ? { fromArchive: true } : {}) };
      const root = await this.#harness.root(BACKGROUND_CONTEXT);
      await root.commit((tx) => tx.createTask(MeddleMove, input, { ownership: { kind: "conversation" } }), BACKGROUND_CONTEXT);
    } catch (err) {
      if (this.#moving.get(taskId) === reservation) {
        this.#moving.delete(taskId);
        // A turn that ended meanwhile left its state to the move.
        await this.#restoreState(taskId);
      }
      throw err;
    }
  }

  /**
   * Throws why task `row` cannot move to `to` (decision 16): it is not live here (received, moved, archived) or is
   * already moving (unless `own`: the move's own steps check again), there is no pool, `to` is this node, not a
   * member, offline or hosts no tasks, the two report different or unknown Claude Code versions, or the task has a
   * prompt with attachments queued and `to` does not say it takes them (an older meddle would drop them). With
   * `fromArchive` (a restore-move) it is the other way round: the task must be archived here, or (`own`, a rerun of
   * `prepare`) moving with its row still naming this node as where it is archived, and none of its projects removed
   * (`project <name> was removed`, `own` too).
   */
  checkMove(row: TaskRow, to: string, own = false, fromArchive = false): void {
    refuseReceiving(row);
    refuseMoved(row);
    if (fromArchive) {
      this.#refuseRestoreRemoved(row);
      const self = this.#pool?.identity.id;
      // `prepare` runs again after it marked the task moving (a restart before its checkpoint).
      const rerun = own && row.state === "moving" && row.archived_on !== null && row.archived_on === self;
      if (!rerun) {
        if (row.state !== "archived") throw new Error(`task is ${row.state}`);
        if (row.archived_on !== self) throw new Error(`task is archived on ${shortId(row.archived_on ?? "another node")}`);
      }
      // Only the move's own steps pass a reservation: an archive still finishing, or another move.
      if (!own && this.#archiving.has(row.id)) throw new Error("task is being archived");
      if (!own && this.#restoring.has(row.id)) throw new Error("task is being restored");
      if (!own && this.#isMoving(row)) throw new Error("task is moving");
    } else {
      if (row.state === "archived") throw new Error(`task is archived: ${row.id}`);
      if (this.#archiving.has(row.id)) throw new Error("task is being archived");
      if (!own && this.#isMoving(row)) throw new Error("task is moving");
    }
    if (!own && this.#holds.work !== null) throw new Error(this.#holds.work);
    const pool = this.#pool;
    if (pool === undefined) throw new Error("this node has no pool");
    const short = shortId(to);
    if (to === pool.identity.id) throw new Error("the task is already on this node");
    const builds = this.#moveProblem(to);
    if (builds !== null) throw new Error(builds);
    if (!pool.store.isMember(to)) throw new Error(`${short} is not a member of this pool`);
    if (!pool.net.isOnline(to)) throw new Error(`${short} is offline`);
    const summary = pool.store.row(to)?.summary ?? null;
    if (summary === null || !summary.hostsTasks) throw new Error(`${short} does not host tasks`);
    const ours = claudeCodeVersion();
    const theirs = summary.claudeCodeVersion;
    if (ours !== theirs || ours === "unknown" || theirs === "unknown") throw new Error(`claude code ${ours} here, ${theirs} there`);
    if (this.queued(row.id).some((p) => p.attachments.length > 0)) {
      const refusal = this.noAttachmentsOn(to);
      if (refusal !== null) throw new Error(refusal);
    }
  }

  onMove(cb: (taskId: string, move: MoveState | null) => void): () => void {
    this.#moveListeners.add(cb);
    return () => { this.#moveListeners.delete(cb); };
  }

  /** The task's move in progress here, or null. */
  moveState(taskId: string): MoveState | null {
    return this.#moving.get(taskId) ?? null;
  }

  /** What a move's steps work with. Not for callers outside this module and `move.ts`. */
  moveDeps(): {
    cfg: NodeConfig; db: Database; pool: PoolRuntime; log(line: string): void; callMs: number | undefined; hooks: RunnerHooks | undefined;
  } {
    if (this.#pool === undefined) throw new Error("this node has no pool");
    return { cfg: this.#cfg, db: this.#db, pool: this.#pool, log: this.#log, callMs: this.#deps.hooks?.callMs, hooks: this.#deps.hooks };
  }

  /**
   * Throws `task is no longer moving` unless the task's row says `moving`: a step of a move that was already rolled back
   * here (its own end never recorded) must not hand the task over or activate it.
   */
  requireMoving(taskId: string): void {
    if (this.#row(taskId).state !== "moving") throw new Error("task is no longer moving");
  }

  /** Whether the task is moving here: a step of its move holds it, or its row says so. */
  isMovingHere(taskId: string): boolean {
    return this.#isMoving(this.#row(taskId));
  }

  /** The move of the task to `to` is at `phase`: held here, the row says `moving`, and both are told. */
  enterMove(taskId: string, to: string, phase: string): void {
    this.#moving.set(taskId, { to, phase, error: null });
    if (this.#row(taskId).state !== "moving") this.#setState(taskId, "moving");
    this.#emitMove(taskId);
  }

  /**
   * Resolves once the task has no turn here: none pending, live, finishing or reran by the Harness. With `interrupt`,
   * a live turn that has not yet had its `result` is interrupted (after `onCut`), and closed when it has not ended
   * `INTERRUPT_GRACE_MS` later. Throws when the turn is parked or `context` aborts.
   */
  async awaitTurnEnd(taskId: string, interrupt: boolean, context: Context, onCut: () => Promise<void>): Promise<void> {
    let cutting: Query | null = null;
    let cutAt = 0;
    for (;;) {
      context.abortSignal?.throwIfAborted();
      const live = this.#live.get(taskId);
      const busy = live !== undefined || this.#pending.has(taskId);
      const turn = busy ? undefined : await this.#durableTurn(taskId);
      if (!busy && turn === undefined) return;
      if (turn !== undefined && isParked(turn)) throw new Error("the task's turn is parked");
      // `hurryMove` turns a move that waits into a "move now" while it waits.
      if ((interrupt || this.#hurried.has(taskId)) && live !== undefined && (cutting === live.query || !live.queue.ended)) {
        if (cutting !== live.query) {
          cutting = live.query;
          cutAt = Date.now();
          await onCut();
          await live.query.interrupt().catch(() => {});
        } else if (Date.now() - cutAt > INTERRUPT_GRACE_MS) {
          live.query.close();
        }
      }
      await this.#nextTurnEnd(taskId, 250, context);
    }
  }

  /**
   * Resolves as the task's turn now running (or its next) ends, with the seq of the task's newest event then: what that
   * turn logged ends there, before a turn that follows starts. `cancel` stops listening.
   */
  #turnEnd(taskId: string): { end: Promise<number>; cancel(): void } {
    const { promise, resolve, reject } = Promise.withResolvers<number>();
    const waiters = this.#turnWaiters.get(taskId) ?? new Set<() => void>();
    this.#turnWaiters.set(taskId, waiters);
    const wake = () => {
      try {
        resolve(lastSeq(this.#db, taskId));
      } catch (err) {
        reject(err);
      }
    };
    waiters.add(wake);
    return {
      end: promise,
      cancel: () => {
        waiters.delete(wake);
        if (waiters.size === 0 && this.#turnWaiters.get(taskId) === waiters) this.#turnWaiters.delete(taskId);
      },
    };
  }

  /** Resolves when a turn of the task ends, after `ms`, or when `context` aborts. */
  #nextTurnEnd(taskId: string, ms: number, context: Context): Promise<void> {
    return new Promise<void>((resolve) => {
      const waiters = this.#turnWaiters.get(taskId) ?? new Set<() => void>();
      this.#turnWaiters.set(taskId, waiters);
      const done = () => {
        clearTimeout(timer);
        waiters.delete(done);
        if (waiters.size === 0 && this.#turnWaiters.get(taskId) === waiters) this.#turnWaiters.delete(taskId);
        context.abortSignal?.removeEventListener("abort", done);
        resolve();
      };
      waiters.add(done);
      const timer = setTimeout(done, ms);
      context.abortSignal?.addEventListener("abort", done, { once: true });
    });
  }

  /**
   * Cancels the task's move, which then ends with the task live here (or archived here again, for a restore-move), its
   * turn untouched, and anything sent to the target dropped there. Only while the move waits for the turn or hands the
   * task over: once the target holds the whole task (`commit`) it is refused, and a move that got there meanwhile
   * completes (refused afterwards with where the task went).
   */
  async cancelMove(taskId: string): Promise<void> {
    const move = this.#moving.get(taskId);
    if (move === undefined) throw new Error("task is not moving");
    if (move.phase !== "prepare" && move.phase !== "handoff") {
      throw new Error(`too late to cancel: ${shortId(move.to)} has the task and is taking it over`);
    }
    const { tasks } = await this.#harness.inspect(BACKGROUND_CONTEXT);
    const record = tasks.find(
      (t) => t.record.kind === MeddleMove.definition.name && (t.record.input as MoveInput).taskId === taskId && t.record.state.status !== "terminal",
    );
    if (record === undefined) throw new Error("task is not moving");
    this.#cancelling.add(taskId);
    try {
      await this.#harness.abortTask(record.record.id, BACKGROUND_CONTEXT);
    } catch (err) {
      this.#cancelling.delete(taskId);
      throw err;
    }
    if (getTask(this.#db, taskId)?.state === "moved") throw new Error(`too late to cancel: the task moved to ${shortId(move.to)}`);
  }

  /** Whether the move being aborted was cancelled (`cancelMove`); forgets it. For `meddle.move`'s `abort`. */
  takeCancel(taskId: string): boolean {
    return this.#cancelling.delete(taskId);
  }

  /**
   * Makes the task's move, while it waits for the running turn to end, interrupt that turn instead ("move now"):
   * refused once the move is past waiting.
   */
  hurryMove(taskId: string): void {
    const move = this.#moving.get(taskId);
    if (move === undefined) throw new Error("task is not moving");
    if (move.phase !== "prepare") throw new Error("the move is no longer waiting for the turn");
    this.#hurried.add(taskId);
  }

  /**
   * The task now lives on `to`: its row says `moved` and where (its queue went with it), it is no longer moving, and
   * that is told.
   */
  completeMove(taskId: string, to: string): void {
    updateTask(this.#db, taskId, { state: "moved", moved_to: to, queued: null });
    // Its acceptance is the node it went to's to tell.
    this.#forgetAcceptance(taskId);
    this.#moving.delete(taskId);
    this.#hurried.delete(taskId);
    this.#cancelling.delete(taskId);
    this.#emitState(taskId, "moved");
    this.#emitMove(taskId);
  }

  /**
   * Ends a move that did not happen: the task is live here again (idle, or its turn's state), the prompts queued
   * meanwhile run, and the failure is logged once and told (`onMove` with the error, then null). A restore-move's task
   * is archived here again instead. A move that got to `commit` (the target may have activated the task, and so taken
   * its lines one epoch up) takes the task's line rows back above any epoch the target could have written
   * (`reclaimLineRows`); before it, the target wrote none.
   */
  async failMove(taskId: string, to: string, phase: string, error: string | null): Promise<void> {
    // First, before anything that can throw: the row must never be left `moving` with no move behind it (nor be written
    // `idle` over a turn this runner knows is live).
    const row = getTask(this.#db, taskId);
    const restore = row !== null && row.state !== "moved";
    if (restore) updateTask(this.#db, taskId, { state: this.#knownState(taskId) });
    const pool = this.#pool;
    if (restore && phase === "commit" && pool !== undefined) {
      try {
        reclaimLineRows(this.#db, pool.identity.id, taskId, row.archived_on !== null);
      } catch (err) {
        this.#log(`meddle: move: ${taskId}'s lines were not taken back from ${shortId(to)}: ${messageOf(err)}`);
      }
    }
    this.#moving.set(taskId, { to, phase, error });
    this.#emitMove(taskId);
    this.#moving.delete(taskId);
    if (restore) {
      try {
        await this.#deps.hooks?.beforeRestore?.(taskId);
        await this.#restoreState(taskId);
      } catch (err) {
        this.#log(`meddle: move: could not tell whether ${taskId} has a turn running: ${messageOf(err)}`);
        this.#emitState(taskId, this.#row(taskId).state as TaskState);
      }
    }
    this.#emitMove(taskId);
    this.#hurried.delete(taskId);
    this.#log(error === null ? `meddle: move: ${taskId} to ${shortId(to)} cancelled at ${phase}` : `meddle: move: ${taskId} failed at ${phase}: ${error}`);
    this.startQueued(taskId).catch((err: unknown) => {
      this.#log(`meddle: move: task ${taskId}'s next queued prompt did not start a turn: ${messageOf(err)}`);
    });
  }

  /**
   * The state of the task's turn as this runner alone knows it (live or pending), without asking the Harness; with
   * none, `archived` for a task archived here (a restore-move's), else `idle`.
   */
  #knownState(taskId: string): "idle" | "running" | "waiting" | "archived" {
    return this.#live.get(taskId)?.state ?? (this.#pending.has(taskId) ? "running" : this.#restingState(taskId));
  }

  /**
   * Writes the state the task's turn has, if any (`running` for one between its phases), else `archived` for a task
   * archived here (a restore-move's), else `idle`.
   */
  async #restoreState(taskId: string): Promise<void> {
    const live = this.#live.get(taskId);
    const busy = live !== undefined || this.#pending.has(taskId) || (await this.#durableTurn(taskId)) !== undefined;
    this.#setState(taskId, live?.state ?? (busy ? "running" : this.#restingState(taskId)));
  }

  /** A task's state with no turn: `archived` when its row says where it is archived, else `idle`. */
  #restingState(taskId: string): "idle" | "archived" {
    return getTask(this.#db, taskId)?.archived_on != null ? "archived" : "idle";
  }

  #isMoving(row: TaskRow): boolean {
    return this.#moving.has(row.id) || row.state === "moving";
  }

  /** Refuses what only a task live here takes (interrupt, retry, settings): received, moved, archived and moving tasks. */
  #refuseElsewhere(taskId: string): void {
    const row = this.#row(taskId);
    refuseReceiving(row);
    refuseMoved(row);
    if (row.state === "archived") throw new Error(`task is archived: ${taskId}`);
    if (this.#isMoving(row)) throw new Error("task is moving");
  }

  #emitMove(taskId: string): void {
    const move = this.#moving.get(taskId) ?? null;
    notify(this.#moveListeners, (cb) => cb(taskId, move === null ? null : { ...move }));
  }

  /** What the replica and memory functions need, or null without a pool. */
  #replicaDeps(): ReplicaDeps | null {
    return this.#pool === undefined ? null : { cfg: this.#cfg, db: this.#db, pool: this.#pool, log: this.#log };
  }

  /** After the turn's terminal commit: count it and make the task idle. Not for callers outside this module. */
  completeTurn(taskId: string): void {
    updateTask(this.#db, taskId, { turns: this.#row(taskId).turns + 1 });
    this.#turnState(taskId, "idle");
    this.startQueued(taskId).catch((err: unknown) => {
      this.#log(`meddle: move: task ${taskId}'s next queued prompt did not start a turn: ${messageOf(err)}`);
    });
  }

  /**
   * The `abort` phase of `meddle.turn`; not for callers outside this module. An abort between a `token_fault` that
   * reruns the turn and the rerun's `turn_started` leaves no `turn_aborted` from `runTurn`: one is logged here, so the
   * task's next new turn is not taken for that rerun (and sent `TOKEN_RETRY_PROMPT` in place of its own prompt).
   */
  abortTurnPhase(taskId: string, freshAfter = 0): void {
    if (lastTurnCutOff(this.#db, taskId, freshAfter) === "token") {
      try {
        this.#record(taskId, { type: "meddle", subtype: "turn_aborted", at: new Date().toISOString() });
      } catch (err) {
        this.#log(`meddle: could not log the abort of task ${taskId}'s turn: ${messageOf(err)}`);
      }
    }
    this.#primaries.delete(taskId);
    this.#live.get(taskId)?.query.close();
    // No `finish` follows: a write its tool calls scheduled would land after whatever comes next (a move's).
    void this.#dropScheduledLines(taskId);
    this.#turnState(taskId, "idle");
  }

  /**
   * A turn path's state change: written and told, except while the task moves (the row says `moving`, and the move is
   * told the turn ended instead). An `idle` is the end of the turn.
   */
  #turnState(taskId: string, state: "idle" | "running" | "waiting"): void {
    if (!this.#isMoving(this.#row(taskId))) this.#setState(taskId, state);
    if (state === "idle") {
      this.#turnOver(taskId);
      // A task whose work was accepted mid-turn is archived now, if it still is.
      this.#checkAcceptance(taskId);
    }
  }

  /** Wakes whatever waits for the end of the task's turn. */
  #turnOver(taskId: string): void {
    const waiters = this.#turnWaiters.get(taskId);
    if (waiters === undefined) return;
    this.#turnWaiters.delete(taskId);
    for (const wake of waiters) wake();
  }

  /** Appends a `turn_failed` for `err` and tells the listeners; a failure to do so never hides `err`. */
  #logFailure(taskId: string, err: unknown): void {
    const failed: MeddleEvent = { type: "meddle", subtype: "turn_failed", at: new Date().toISOString(), error: String(err) };
    try {
      const seq = appendEvent(this.#db, taskId, failed);
      notify(this.#eventListeners, (cb) => cb(taskId, seq, failed));
    } catch (logErr) {
      console.error(`meddle: could not log the failure of task ${taskId}'s turn:`, logErr);
    }
  }

  /** A turn that failed of itself ends the task's turn; an aborted one (close, abortTask) stays running for its rerun or abort handler. */
  #failTurn(taskId: string, context: Context): void {
    this.#pending.delete(taskId);
    // No `finish` follows: a write its tool calls scheduled would land after whatever comes next (a move's).
    void this.#dropScheduledLines(taskId);
    if (!context.abortSignal?.aborted) this.#turnState(taskId, "idle");
  }

  /** The task's live `meddle.turn` as the Harness sees it, if any. */
  async #durableTurn(taskId: string): Promise<TaskInspection | undefined> {
    const { tasks } = await this.#harness.inspect(BACKGROUND_CONTEXT);
    return tasks.find((t) => t.record.kind === MeddleTurn.definition.name && (t.record.input as TurnInput).taskId === taskId);
  }

  /**
   * What the task's turn starts Claude Code with. A train turn (`train`) runs in `auto` whatever the task's mode (which
   * stays as it is), with meddle's train tools (`trainToolList`) allowed without asking. A call is logged in the task's
   * log; a `decline` takes the task off its queue then and there, with the agent's reason, and `ready`'s `then` is
   * left on its queue entry (`leaveThen`): this node runs the turn, so it holds the task's line, and nothing waits on a
   * caller of `trainTurn`, which a restart may have cut off.
   */
  async #engineInput(
    taskId: string,
    manifest: TaskManifest,
    resume: boolean,
    token: string,
    train?: TrainTurnKind,
  ): Promise<Omit<EngineInput, "prompt" | "canUseTool" | "onPermissionDenied">> {
    // A project's meddle context is the one captured at the task's start, from the task's row: not `task.json` nor the
    // workspace, which its agent can edit. The row alone names the projects, their workspaces and their contexts; a
    // project `task.json` names that the row lacks fails the turn.
    // Claude Code settings are the workspace's, as Claude Code itself reads them.
    const workspaceOf = (p: TaskManifest["projects"][number]) => join(paths(this.#cfg).task(manifest.id), p.workspace);
    const own = (JSON.parse(this.#row(taskId).manifest) as TaskManifest).projects;
    for (const p of manifest.projects) {
      if (!own.some((o) => o.id === p.id)) throw new Error(`task.json names project ${p.id}, which is not one of the task's`);
    }
    const contexts = [];
    for (const p of own) {
      contexts.push(parseContext(p.context));
    }
    const projectSettings = [];
    if (manifest.projects.length > 1) {
      for (const p of manifest.projects) projectSettings.push(await loadProjectSettings(workspaceOf(p)));
    }
    const input: Omit<EngineInput, "prompt" | "canUseTool" | "onPermissionDenied"> = {
      cfg: this.#cfg,
      manifest,
      contexts: withTaskRules(contexts, taskId),
      projectSettings,
      token,
      sessionStore: this.#sessionStore,
      resume,
    };
    input.messagingSocket = paths(this.#cfg).taskSocket(taskId);
    // With a pool, the task's lines follow its agent's work (`#filesChanged`).
    if (this.#pool !== undefined) input.onFilesChanged = () => this.#filesChanged(taskId);
    // Its agent messages other tasks, anywhere in the pool, through Claude Code's own tools; a train turn's does not.
    if (train === undefined) {
      const messenger = this.#messengerNow();
      input.messaging = {
        selfId: taskId,
        directory: () => messenger.directory(),
        send: (to, text) => messenger.send({ taskId, nodeId: this.#pool?.identity.id ?? "", title: this.#row(taskId).title }, to, text),
      };
    }
    const chosen = getTaskSettings(this.#db, taskId);
    const { permissionMode } = chosen;
    input.model = chosen.model ?? this.#defaultModel();
    input.effort = chosen.effort ?? this.#pool?.settings.defaultEffort() ?? FALLBACK_EFFORT;
    if (train !== undefined) {
      input.permissionMode = "auto";
      const tools = trainToolList(train, (e) => {
        this.#record(taskId, e);
        if (e.subtype === "train_decline") this.#leaveQueue(taskId, declineReason(e.reason));
      }, (text) => this.leaveThen(taskId, text));
      input.extraMcpServers = { meddle: trainServer(tools) };
      input.allowedTools = [...TRAIN_TOOLS];
      this.#deps.hooks?.trainTools?.(taskId, tools);
    } else if (permissionMode !== undefined) {
      input.permissionMode = permissionMode;
    }
    if (this.#deps.claudePath !== undefined) input.claudePath = this.#deps.claudePath;
    if (this.#deps.claudeRuntime !== undefined) input.claudeRuntime = this.#deps.claudeRuntime;
    if (this.#deps.extraEnv !== undefined) input.extraEnv = this.#deps.extraEnv;
    this.#deps.hooks?.engineInput?.(taskId, input);
    return input;
  }

  /** `waiting` while a live turn has an approval pending, `running` otherwise. Never throws into Approvals. */
  #syncWaiting(): void {
    for (const [taskId, live] of this.#live) {
      const state = this.approvals.pending(taskId).length > 0 ? "waiting" : "running";
      if (state === live.state) continue;
      live.state = state;
      try {
        this.#turnState(taskId, state);
      } catch (err) {
        console.error(`meddle: could not record task ${taskId} as ${state}:`, err);
      }
    }
  }

  #liveQueryOrThrow(taskId: string): Query {
    const query = this.liveQuery(taskId);
    if (query === null) throw new Error("task is not running");
    return query;
  }

  #row(taskId: string): TaskRow {
    const row = getTask(this.#db, taskId);
    if (row === null) throw new Error(`unknown task: ${taskId}`);
    return row;
  }

  #setState(taskId: string, state: TaskState): void {
    updateTask(this.#db, taskId, { state });
    this.#emitState(taskId, state);
  }

  #emitState(taskId: string, state: TaskState): void {
    notify(this.#stateListeners, (cb) => cb(taskId, state));
    // A state change goes with a queue that travelled, arrived or was dropped (a move, an archive).
    this.#emitQueued(taskId);
  }
}

/** Whether task `row`'s manifest names project `projectId`. */
export function manifestNames(row: TaskRow, projectId: string): boolean {
  try {
    return (JSON.parse(row.manifest) as TaskManifest).projects.some((p) => p.id === projectId);
  } catch {
    return false;
  }
}

/** The `tasks.queued` value that holds `prompts`: null for none, else each one's `queueEntry`. */
/**
 * The projects of task `row`'s manifest (their lines can carry its queue): none for a task without a project (a row
 * whose manifest names no `projects` at all included).
 */
function projectsOf(row: TaskRow): ManifestProject[] {
  return (JSON.parse(row.manifest) as Partial<TaskManifest>).projects ?? [];
}

function queuedColumn(prompts: Prompt[]): string | null {
  return prompts.length === 0 ? null : JSON.stringify(prompts.map(queueEntry));
}

/** Refuses a task that is still being received. */
function refuseReceiving(row: TaskRow): void {
  if (row.state === "receiving") throw new Error("task is being received");
}

/** Refuses a task that has moved to another node. */
function refuseMoved(row: TaskRow): void {
  if (row.state === "moved") throw new Error(`task has moved to ${shortId(row.moved_to ?? "")}`);
}


/** Calls each listener; one that throws is logged and never reaches the turn that told it. */
function notify<T>(listeners: Set<T>, call: (cb: T) => void): void {
  for (const cb of [...listeners]) {
    try {
      call(cb);
    } catch (err) {
      console.error("meddle: a task listener threw:", err);
    }
  }
}

/**
 * Why this run of the task's turn is a rerun, if it is: of the events that start or end a turn (after `afterSeq`), the
 * newest is a `token_fault` with `rerun` set (`"token"`: the turn's token failed it, the next one takes over), or a
 * `turn_started` (the process died mid-turn) or `turn_aborted` (a close interrupted it) (`"restart"`). A `result`, a
 * `turn_failed`, a `token_fault` without `rerun`, or none means a first attempt (null). A process that dies between a
 * turn's `result` and the commit of its `finish` checkpoint (milliseconds), or between its `result` and its
 * `token_fault`, has its rerun send the prompt again: the one replay this accepts.
 */
function lastTurnCutOff(db: Database, taskId: string, afterSeq: number): "token" | "restart" | null {
  const latest = [
    latestEventOfType(db, taskId, "meddle", "turn_started"),
    latestEventOfType(db, taskId, "meddle", "turn_aborted"),
    latestEventOfType(db, taskId, "meddle", "turn_failed"),
    latestEventOfType(db, taskId, "meddle", "token_fault"),
    latestEventOfType(db, taskId, "result"),
  ].reduce<EventRecord | null>((a, b) => (b !== null && b.seq > afterSeq && (a === null || b.seq > a.seq) ? b : a), null);
  if (latest === null) return null;
  const m = latest.message as { type?: unknown; subtype?: unknown; rerun?: unknown };
  if (m.type !== "meddle") return null;
  if (m.subtype === "token_fault") return m.rerun === true ? "token" : null;
  return m.subtype === "turn_started" || m.subtype === "turn_aborted" ? "restart" : null;
}

/**
 * What the task's next turn takes from its queue: the messages from other tasks at its head and the prompt after them,
 * if any; just the first prompt when there are none.
 */
function headRun(queued: Prompt[]): Prompt[] {
  let n = 0;
  while (n < queued.length && isPeerPrompt(queued[n]!)) n++;
  return queued.slice(0, Math.min(n + 1, queued.length));
}

/**
 * Of a turn's own `messages`, those Claude Code has not taken (logged as `peer_message`) since seq `afterSeq`, when the
 * turn was made: matched by sender and text, each logged message accounting for one.
 */
function notTaken(db: Database, taskId: string, afterSeq: number, messages: PeerPrompt[]): PeerPrompt[] {
  const taken = listEventsOfKinds(db, taskId, ["meddle:peer_message"])
    .filter((e) => e.seq > afterSeq)
    .map((e) => e.message as { from?: { taskId?: unknown }; text?: unknown });
  return messages.filter((m) => {
    const at = taken.findIndex((t) => t.from?.taskId === m.peer.taskId && t.text === m.text);
    if (at === -1) return true;
    taken.splice(at, 1);
    return false;
  });
}

/** The `token_fault` event for the token a turn ran with (null: none was usable). */
function tokenFaultEvent(
  token: { id: string; label: string } | null, fault: TokenFault | { kind: "none" }, rerun: boolean, retried = false,
): MeddleEvent {
  return {
    type: "meddle", subtype: "token_fault", at: new Date().toISOString(),
    tokenId: token?.id ?? null, label: token?.label ?? null, fault, rerun, ...(retried ? { retried: true as const } : {}),
  };
}

/** A token mark's detail from what the SDK said: kept when a peer would accept it (short, no control characters). */
function markDetail(s: string | null): string | null {
  return s !== null && s.length <= 256 && !/[\x00-\x1f\x7f-\x9f]/.test(s) ? s : null;
}

function isParked(turn: TaskInspection): boolean {
  return turn.state.kind === "blocked" && turn.state.reason === "restart_limit";
}
