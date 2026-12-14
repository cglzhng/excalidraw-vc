import { Emitter } from "@excalidraw/common";

import type { DurableIncrement } from "@excalidraw/element";
import type { ExcalidrawElement } from "@excalidraw/element/types";

import { applyOpsToScene } from "./applyOps";
import { combineMoments } from "./combineMoves";
import { VersionLogRecorder } from "./recorder";
import { getOperationElementIds } from "./types";

import type { LogMoment, LogOperation, Remap } from "./types";

type DurableIncrementEmitter = Emitter<[DurableIncrement]>;

/**
 * What the panel narrows the log to. `ops` is what is shown; the rest
 * says why, for the banner:
 *   - `focus`: an op's dependency neighbourhood (click-to-filter), with
 *     the op styled as the anchor.
 *   - `elementIds`: every op that touched these elements
 *     (`filterByElements`).
 */
export type LogFilter =
  | { focus: LogOperation; ops: Set<LogOperation> }
  | { elementIds: ReadonlySet<string>; ops: Set<LogOperation> };

/**
 * One thing undo took back, and redo can restore: a whole moment, skipped,
 * or the last step of one that several were combined into — `moment` being
 * the version with that step, and its `previous` the one left in the log.
 */
export type UndoneChange =
  | { kind: "moment"; momentId: string }
  | { kind: "step"; momentId: string; moment: LogMoment };

/**
 * Minimal scene access the log needs at ingest time. Kept narrow so
 * callers don't have to pass a whole
 * `Scene`. Implementations typically wrap `app.scene`.
 */
export interface VersionLogSceneContext {
  /** Returns the post-change element by id, deleted or not. */
  getElement: (id: string) => ExcalidrawElement | undefined;
  /** Returns the iterable of all non-deleted elements in the current scene. */
  getAllElements: () => Iterable<ExcalidrawElement>;
}

/**
 * Default ring-buffer size, in *moments* (not operations). Each
 * moment may carry many ops — a multi-select drag, a paste, etc.
 */
const DEFAULT_MAX_MOMENTS = 1000;

/**
 * In-memory version log. Subscribes to `Store.onDurableIncrementEmitter`
 */
export class VersionLog {
  public readonly onChangeEmitter = new Emitter<[]>();
  /** Where changes record their ops for the next increment to take. */
  public readonly recorder = new VersionLogRecorder();

  private moments: LogMoment[] = [];
  private readonly maxMoments: number;
  private unsubscribe: (() => void) | null = null;
  /**
   * The id of the moment the document is currently at. `null` when
   * the log is empty.
   *
   * When a new moment arrives while the cursor is not at the head,
   * every moment newer than the cursor is discarded first — we
   * model this as "make a new branch and discard the old one." Real
   * branching is iteration 3+ work.
   */
  private currentMomentId: string | null = null;
  /**
   * DEBUG: dependency-highlight set, populated by the sidebar's
   * hover handler via `findDependencies`. The panel reads this to
   * tint rows that the currently-hovered op depends on. 
   * 
   * `null` when nothing is hovered. 
   * 
   * A UI affordance, so not actually part of the data model.
   */
  private dependencyHighlight: {
    hard: Set<LogOperation>;
    soft: Set<LogOperation>;
  } | null = null;
  /**
   * The panel's filter. When set, the panel collapses to just the
   * ops in `filter.ops`.
   *
   * `null` means no filter, so show the whole log.
   *
   * A UI affordance, so not actually part of the data model.
   */
  private filter: LogFilter | null = null;
  /**
   * Ids of moments the user has selectively deactivated. They
   * remain visible but are not applied to the current scene.
   */
  private inactiveMomentIds: Set<string> = new Set();
  /**
   * What undo has taken back, most recent last — the redo stack. Undo
   * and redo are linear walks over the log: undo takes back the newest
   * active moment at or before the cursor, redo restores the most recently
   * undone one. Taking back is a skip, except that a moment several moves or
   * resizes were combined into (`combineMoves.ts`) steps back through them
   * first.
   *
   * Entries are validated lazily (`findRedo`) rather than kept in sync
   * with every toggle, so a moment the user reactivated by hand is just
   * passed over. A new moment clears the stack, as a new action clears
   * any redo stack — which is also the end of any steps on it, since
   * nothing else holds them.
   */
  private undone: UndoneChange[] = [];
  /**
   * Every element the log or a replay of it has ever changed. A replay
   * stamps all of them, not only the ones its moments name: an element can
   * drop out of the log — with an undone step or a discarded branch —
   * while the store still holds it as it was, at a version that outranks
   * the one the replay would hand back.
   */
  private readonly touchedElementIds: Set<string> = new Set();
  /**
   * Scene state captured immediately BEFORE the first moment was
   * ingested. 
   * 
   * `null` until the first ingest. 
   * reset to `null` on `clear()`.
   */
  private baselineScene: Map<string, ExcalidrawElement> | null = null;
  /**
   * Ops the most recent replay had to skip because their referent
   * element / group was missing (typically because an earlier op in
   * their dependency chain is currently inactive). Per-op set; the
   * panel uses it to put a warning indicator on the row.
   */
  private skippedByReplay: Set<LogOperation> = new Set();
  /**
   * User-supplied referent remaps, keyed by ORIGINAL referent id.
   * Populated when a conflict-resolution session is applied
   * ("apply move-group X to group Y instead" / "skip everything that
   * touched element X"). Read by the replay engine before every
   * referent-presence check.
   *
   * Stale-remap cleanup (when the upstream `create` / `group` becomes
   * active again, so the referent is naturally live) is deferred — for
   * v1 these remaps persist until the user explicitly clears them, or
   * until the log is cleared. See VERSION_CONTROL_PLAN.md.
   */
  private remaps: Map<string, Remap> = new Map();
  /**
   * Highest element `version` this log has ever observed.
   * Used when reconstructing the scene to ensure that the Excalidraw store
   * adopts the replayed state, since elements with lower versions could be ignored.
   */
  private highWaterVersion = 0;

  constructor(opts: { maxMoments?: number } = {}) {
    this.maxMoments = opts.maxMoments ?? DEFAULT_MAX_MOMENTS;
  }

  /**
   * Attach to Ecalidraw store's durable-increment emitter.
   *
   * The `scene` context gives deferred recordings the elements as
   * committed, and is read on the first ingest to capture the baseline.
   */
  public subscribe(
    emitter: DurableIncrementEmitter,
    scene: VersionLogSceneContext,
  ): () => void {
    const off = emitter.on((increment) => this.ingest(increment, scene));
    this.unsubscribe = off;
    return off;
  }

  public destroy() {
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.moments = [];
    this.onChangeEmitter.clear();
  }

  public getMoments(): readonly LogMoment[] {
    return this.moments;
  }

  public getCurrentMomentId(): string | null {
    return this.currentMomentId;
  }

  public setCurrentMomentId(id: string | null) {
    if (this.currentMomentId === id) {
      return;
    }
    this.currentMomentId = id;
    this.onChangeEmitter.trigger();
  }

  /**
   * Move the cursor to a specific moment. Does not mutate the scene
   * but triggers `onChangeEmitter` so the panel re-renders.
   */


  public getInactiveMomentIds(): ReadonlySet<string> {
    return this.inactiveMomentIds;
  }

  /**
   * Toggle a moment between active and inactive. 
   * The scene change is the caller's responsibility
   * 
   * Note: App invokes a replay via `replayActiveOps` after this fires.
   */
  public toggleMomentActive(id: string): void {
    if (this.inactiveMomentIds.has(id)) {
      this.inactiveMomentIds.delete(id);
    } else {
      this.inactiveMomentIds.add(id);
    }
    this.onChangeEmitter.trigger();
  }

  /** The moment undo would skip: the newest active one at or before the cursor. */
  public getUndoTarget(): string | null {
    const cursorIdx = this.moments.findIndex(
      (m) => m.id === this.currentMomentId,
    );
    if (cursorIdx < 0) {
      return null;
    }
    for (let i = cursorIdx; i < this.moments.length; i++) {
      if (!this.inactiveMomentIds.has(this.moments[i].id)) {
        return this.moments[i].id;
      }
    }
    return null;
  }

  /** The moment redo would restore, in whole or by a step. */
  public getRedoTarget(): string | null {
    return this.undone[this.findRedo()]?.momentId ?? null;
  }

  /**
   * Take back the undo target — its last combined step, or the moment
   * itself, by skipping it — and push that onto the redo stack. Returns
   * what was done, or `null` if there was nothing to undo. As with
   * `toggleMomentActive`, the replay is the caller's responsibility.
   */
  public undo(): UndoneChange | null {
    const momentId = this.getUndoTarget();
    const moment = this.moments.find((m) => m.id === momentId);
    if (!moment) {
      return null;
    }
    this.findRedo();
    const change: UndoneChange = moment.previous
      ? { kind: "step", momentId: moment.id, moment }
      : { kind: "moment", momentId: moment.id };
    this.undone.push(change);
    if (moment.previous) {
      this.replaceMoment(moment.previous);
    } else {
      this.inactiveMomentIds.add(moment.id);
    }
    this.onChangeEmitter.trigger();
    return change;
  }

  /**
   * Restore the redo target. A whole moment stays on the stack, now active,
   * and is pruned on the next look — so a redo whose conflict resolution is
   * cancelled (which skips the moment again) leaves it there to retry. A
   * step opens no resolution and leaves the stack at once.
   */
  public redo(): UndoneChange | null {
    const index = this.findRedo();
    const change = this.undone[index];
    if (!change) {
      return null;
    }
    if (change.kind === "step") {
      this.undone.splice(index, 1);
      this.replaceMoment(change.moment);
    } else {
      this.inactiveMomentIds.delete(change.momentId);
    }
    this.onChangeEmitter.trigger();
    return change;
  }

  /**
   * The index of the entry redo would restore, or -1, dropping the stale
   * ones passed on the way: a moment that is active again, or one that has
   * left the log. A step of a moment skipped by hand is passed over but
   * kept, since restoring it would change nothing anyone can see.
   */
  private findRedo(): number {
    for (let i = this.undone.length - 1; i >= 0; i--) {
      const change = this.undone[i];
      const moment = this.moments.find((m) => m.id === change.momentId);
      const skipped = this.inactiveMomentIds.has(change.momentId);
      if (change.kind === "moment") {
        if (moment && skipped) {
          return i;
        }
        this.undone.splice(i, 1);
      } else if (!moment) {
        this.undone.splice(i, 1);
      } else if (!skipped && moment === change.moment.previous) {
        return i;
      }
    }
    return -1;
  }

  /**
   * Put `version` in place of the moment with its id. Whatever points at
   * the old one's ops is re-read or let go of.
   */
  private replaceMoment(version: LogMoment) {
    this.moments = this.moments.map((m) => (m.id === version.id ? version : m));
    this.dependencyHighlight = null;
    if (this.filter && "elementIds" in this.filter) {
      const { elementIds } = this.filter;
      this.filter = { elementIds, ops: this.opsTouching(elementIds) };
    } else {
      this.filter = null;
    }
  }

  public getBaselineScene(): ReadonlyMap<string, ExcalidrawElement> | null {
    return this.baselineScene;
  }

  /**
   * Reserve a fresh element `version` for a replay to stamp onto the
   * elements it commits. Strictly greater than every version this log
   * has observed (real edits) AND every stamp handed to a prior replay,
   * so the store's `detectChangedElements` — which gates on a strict
   * `snapshot.version < next.version` — always adopts the replayed
   * state. Called once per replay; the elements share the stamp (the
   * check is per-element, so one value clearing every element's snapshot
   * version is enough).
   */
  public reserveReplayVersion(): number {
    this.highWaterVersion += 1;
    return this.highWaterVersion;
  }

  /** Every element a replay has to stamp (see the field). */
  public getTouchedElementIds(): ReadonlySet<string> {
    return this.touchedElementIds;
  }

  /** Record what a replay changed: the next one has to stamp it too. */
  public addTouchedElementIds(ids: Iterable<string>): void {
    for (const id of ids) {
      this.touchedElementIds.add(id);
    }
  }

  /** Ops the most recent replay skipped due to missing referents. */
  public getSkippedByReplay(): ReadonlySet<LogOperation> {
    return this.skippedByReplay;
  }

  /**
   * Record the conflict set produced by the latest replay. Triggers
   * `onChangeEmitter` so the panel re-renders the warning indicators.
   */
  public setSkippedByReplay(skipped: Set<LogOperation>): void {
    this.skippedByReplay = skipped;
    this.onChangeEmitter.trigger();
  }

  public getDependencyHighlight(): {
    hard: Set<LogOperation>;
    soft: Set<LogOperation>;
  } | null {
    return this.dependencyHighlight;
  }

  public setDependencyHighlight(
    deps: { hard: Set<LogOperation>; soft: Set<LogOperation> } | null,
  ) {
    // Cheap pointer equality is fine here — the sidebar always
    // creates a fresh object per hover, so identity-comparing avoids
    // a re-render only in the "still null" case.
    if (this.dependencyHighlight === deps) {
      return;
    }
    this.dependencyHighlight = deps;
    this.onChangeEmitter.trigger();
  }

  public getFilter(): LogFilter | null {
    return this.filter;
  }

  public setFilter(filter: LogFilter | null) {
    if (this.filter === filter) {
      return;
    }
    this.filter = filter;
    this.onChangeEmitter.trigger();
  }

  /**
   * Narrow the log to the ops that touched any of `elementIds` —
   * including ops that touched them as a *consequence*, since
   * `getOperationElementIds` folds each op's `consequentOps` in. That
   * is the point of filtering by an element: an arrow dragged along by
   * its binding, or a partner an alignment moved, changed because of
   * the op that caused it, and the causing op is where the log records
   * that change. An empty set clears the filter.
   */
  public filterByElements(elementIds: ReadonlySet<string>) {
    if (elementIds.size === 0) {
      this.setFilter(null);
      return;
    }
    this.setFilter({ elementIds, ops: this.opsTouching(elementIds) });
  }

  private opsTouching(elementIds: ReadonlySet<string>): Set<LogOperation> {
    const ops = new Set<LogOperation>();
    for (const moment of this.moments) {
      for (const op of moment.operations) {
        if (getOperationElementIds(op).some((id) => elementIds.has(id))) {
          ops.add(op);
        }
      }
    }
    return ops;
  }

  public getRemaps(): ReadonlyMap<string, Remap> {
    return this.remaps;
  }

  /**
   * Merge new remap entries into the map (overwriting existing keys).
   * Setting a value to `{ to: null, ... }` records an explicit "skip"
   * for that referent. Callers pass the decisions of one resolution session.
   */
  public addRemaps(entries: Iterable<[string, Remap]>): void {
    let changed = false;
    for (const [id, remap] of entries) {
      this.remaps.set(id, remap);
      changed = true;
    }
    if (changed) {
      this.onChangeEmitter.trigger();
    }
  }

  public clearRemaps(): void {
    if (this.remaps.size === 0) {
      return;
    }
    this.remaps.clear();
    this.onChangeEmitter.trigger();
  }

  public clear() {
    this.recorder.clear();
    if (
      this.moments.length === 0 &&
      this.currentMomentId === null &&
      this.inactiveMomentIds.size === 0 &&
      this.baselineScene === null
    ) {
      return;
    }
    this.moments = [];
    this.currentMomentId = null;
    this.inactiveMomentIds = new Set();
    this.undone = [];
    this.touchedElementIds.clear();
    this.baselineScene = null;
    this.skippedByReplay = new Set();
    this.remaps = new Map();
    this.filter = null;
    this.highWaterVersion = 0;
    this.onChangeEmitter.trigger();
  }

  // Debug printing
  private printIncrement(increment: DurableIncrement) {
    const { added, removed, updated } = increment.delta.elements;
    const addedIds = Object.keys(added);
    const removedIds = Object.keys(removed);
    const updatedIds = Object.keys(updated);
    if (
      addedIds.length === 0 &&
      removedIds.length === 0 &&
      updatedIds.length === 0
    ) {
      return;
    }
    // eslint-disable-next-line no-console
    console.groupCollapsed(
      `[version-log] +${addedIds.length} ~${updatedIds.length} -${
        removedIds.length
      } @ ${new Date().toISOString()}`,
    );
    // eslint-disable-next-line no-console
    console.log("added:", added);
    // eslint-disable-next-line no-console
    console.log("updated:", updated);
    // eslint-disable-next-line no-console
    console.log("removed:", removed);
    // eslint-disable-next-line no-console
    console.log("full increment:", JSON.stringify(increment));
    // eslint-disable-next-line no-console
    console.groupEnd();
  }

  /**
   * On any user action: take what its hooks recorded (`recorder`) as a
   * `LogMoment` for the resulting durable increment, and prepend it, or fold
   * it into the newest one if both only move, or only resize, the same thing.
   */
  private ingest(increment: DurableIncrement, scene: VersionLogSceneContext) {
    // Debug
    this.printIncrement(increment);

    const { added, removed, updated } = increment.delta.elements;

    // The elements that were changed in this increment
    // (in their post-changed state)
    const changedElements = increment.change.elements;

    // Track the highest element version we've seen so a later replay can
    // mark all changed elements with a higher version to ensure that
    // the Excalidraw store registers the change
    for (const el of Object.values(changedElements)) {
      if (el.version > this.highWaterVersion) {
        this.highWaterVersion = el.version;
      }
    }

    const counts = {
      create: Object.keys(added).length,
      update: Object.keys(updated).length,
      delete: Object.keys(removed).length,
    };
    const changedIds = new Set([
      ...Object.keys(added),
      ...Object.keys(updated),
      ...Object.keys(removed),
    ]);
    // an increment of app state alone leaves what was recorded waiting for
    // the one that carries its elements
    if (changedIds.size === 0) {
      return;
    }
    // Stamped by every replay whether or not a Moment takes it, so a replay
    // takes back a change no hook recorded rather than losing to its version.
    this.addTouchedElementIds(changedIds);

    // An op naming nothing this increment changed was recorded for a change
    // that wrote nothing, which made no increment of its own.
    const { ops: recorded, coupled } = this.recorder.flush(
      (id) => changedElements[id] ?? scene.getElement(id),
    );
    const touched = recorded.filter((op) =>
      getOperationElementIds(op).some((id) => changedIds.has(id)),
    );
    if (touched.length < recorded.length) {
      // eslint-disable-next-line no-console
      console.warn(
        "[version-log] dropped ops for a change that wrote nothing:",
        recorded.filter((op) => !touched.includes(op)),
      );
    }
    // A `raw` op on an element this increment made says nothing its `create`
    // doesn't: one made and edited before the store took it (a text typed into
    // as it is drawn) is created as it ended up.
    const kept = touched.filter(
      (op) => op.kind !== "raw" || !added[op.entry.elementId],
    );
    // Elements coming and going are taken from the increment itself rather
    // than from hooks: a create or delete op is the element's values and
    // nothing more, which is exactly what the store has. Creates go first,
    // so what was recorded can name what they made, and deletes last.
    const operations = [
      ...lifecycleOps(increment, "create"),
      ...kept,
      ...lifecycleOps(increment, "delete"),
    ];

    // A change no hook recorded gets no Moment, and so is undone by the
    // next replay. Named here so the missing hook can be found.
    const named = new Set(operations.flatMap(getOperationElementIds));
    // bookkeeping that follows from a recorded change: an arrow's binding
    // written onto what it binds to
    const onlyBookkeeping = (id: string) =>
      !!updated[id] &&
      Object.keys({ ...updated[id].inserted, ...updated[id].deleted }).every(
        (key) => key === "boundElements",
      );
    const unrecorded = [...changedIds].filter(
      (id) => !named.has(id) && !onlyBookkeeping(id),
    );
    if (unrecorded.length > 0) {
      // eslint-disable-next-line no-console
      console.warn(
        operations.length === 0
          ? "[version-log] no hook recorded this change; dropped:"
          : "[version-log] a hook left part of this change unrecorded:",
        Object.fromEntries(
          unrecorded.map((id) => [
            id,
            Object.keys({
              ...(added[id]?.inserted ?? {}),
              ...(updated[id]?.inserted ?? {}),
              ...(removed[id]?.deleted ?? {}),
            }),
          ]),
        ),
      );
    }
    if (operations.length === 0) {
      return;
    }

    const logMoment: LogMoment = {
      id: increment.delta.id,
      timestamp: Date.now(),
      operations,
      counts,
      ...(coupled.length > 0 && { coupled }),
      // retained for revert / branch — see VERSION_CONTROL_PLAN.md.
      delta: increment.delta,
    };

    // First-ever ingest: capture the baseline scene by undoing this
    // moment on the current scene state. The selective-undo replay
    // starts from this baseline + forward-applies active ops.
    if (this.baselineScene == null) {
      const baseline = new Map<string, ExcalidrawElement>();
      for (const el of scene.getAllElements()) {
        // A copy, not the live element: Excalidraw's `mutateElement`
        // writes in place, so a shared object would move the baseline
        // along with every later drag of it.
        baseline.set(el.id, { ...el });
        // Seed the high-water mark from pre-existing elements too, so a
        // replay stamp dominates elements that were never edited after
        // the log started (whose only recorded version is the baseline's).
        if (el.version > this.highWaterVersion) {
          this.highWaterVersion = el.version;
        }
      }
      // `applyOpsToScene` is typed against the live scene's
      // OrderedExcalidrawElement; ExcalidrawElement is the supertype
      // and shape-compatible for the fields applyOps reads/writes.
      applyOpsToScene(
        logMoment.operations,
        baseline as unknown as Parameters<typeof applyOpsToScene>[1],
        "backward",
      );
      this.baselineScene = baseline;
    }

    this.branchFromCursor();

    // A further move or resize of what the head moved or resized is folded
    // into it (`combineMoves.ts`) — but not into a skipped head, whose change
    // isn't in the scene the new one started from, nor one the last replay
    // had to skip an op of.
    const head = this.moments[0];
    const combined =
      head &&
      !this.inactiveMomentIds.has(head.id) &&
      !head.operations.some((op) => this.skippedByReplay.has(op))
        ? combineMoments(
            head,
            logMoment,
            (id) => changedElements[id] ?? scene.getElement(id),
          )
        : null;
    this.moments = combined
      ? [combined, ...this.moments.slice(1)]
      : [logMoment, ...this.moments];
    if (this.moments.length > this.maxMoments) {
      this.moments.length = this.maxMoments;
    }
    this.currentMomentId = this.moments[0].id;
    this.undone = [];

    // Clear the filter
    this.filter = null;

    this.onChangeEmitter.trigger();
  }

  /**
   * If the cursor isn't at the head when a new moment arrives, every moment
   * newer than the cursor is dropped from the log. Conceptually we're
   * starting a new branch from the cursor's position.
   */
  private branchFromCursor() {
    if (this.currentMomentId != null) {
      const cursorIdx = this.moments.findIndex(
        (m) => m.id === this.currentMomentId,
      );
      if (cursorIdx > 0) {
        this.moments = this.moments.slice(cursorIdx);
      }
    }
  }

  /**
   * Put a Moment the log made itself at the head, as a recorded one would
   * go: a conflict resolution's inverse (`inverse.ts`). Nothing is combined
   * into or with it, since it is no gesture's.
   */
  public appendMoment(moment: LogMoment) {
    this.branchFromCursor();
    this.moments = [moment, ...this.moments];
    if (this.moments.length > this.maxMoments) {
      this.moments.length = this.maxMoments;
    }
    this.currentMomentId = moment.id;
    this.undone = [];
    this.filter = null;
    this.onChangeEmitter.trigger();
  }
}

/**
 * A `create` per element `increment` added, or a `delete` per element it
 * removed. A create holds the element as committed; a delete holds it as
 * it was before, which is the committed element with the values the
 * increment changed put back.
 */
const lifecycleOps = (
  increment: DurableIncrement,
  kind: "create" | "delete",
): LogOperation[] => {
  const { added, removed } = increment.delta.elements;
  const committed = increment.change.elements;
  const deltas = kind === "create" ? added : removed;
  return Object.entries(deltas).flatMap(([elementId, delta]): LogOperation[] => {
    const element = committed[elementId];
    if (!element) {
      return [];
    }
    const { updated, ...values } =
      kind === "create" ? { ...element } : { ...element, ...delta.deleted };
    return kind === "create"
      ? [{ kind, elementId, elementType: element.type, values }]
      : [
          {
            kind,
            elementId,
            elementType: element.type,
            lastValues: { ...values, isDeleted: false },
          },
        ];
  });
};

// Re-export so downstream code (e.g. the panel) can use the helper
// without importing from `./types` separately.
export type { LogOperation };
