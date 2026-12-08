/**
 * Replay the active subset of the log to produce a fresh scene snapshot. 
 * Entry point for selective undo.
 * 
 * Algorithm:
 *
 *   1. Clone the baseline scene captured just before the first
 *      moment was ingested.
 *   2. Walk moments oldest-first, up to AND INCLUDING the cursor.
 *      Skip any whose id is in the inactive set entirely.
 *   3. For each remaining moment, walk its ops in chronological
 *      order. Apply user-supplied remaps; then before applying each
 *      op, check whether its (possibly-rewritten) referent actually
 *      exists. If any referent is missing, emit a `PendingConflict` so
 *      the UI can let the user choose a resolution, and apply the
 *      session's tentative decision for it if there is one — otherwise
 *      record the op as skipped.
 *   4. Return the resulting snapshot + skipped set + conflicts.
 *
 * The caller (App) hands the snapshot to `updateScene` with
 * `captureUpdate: NEVER` and stores the skipped set on the log. If a
 * toggle's replay reports conflicts, it opens a conflict-resolution
 * session instead, which commits a replay under its own decisions.
 */

import {
  isAlignable,
  isArrowElement,
  isBindableElement,
  isBoundToContainer,
  isTextElement,
  orderByFractionalIndex,
} from "@excalidraw/element";

import type {
  AlignmentEdge,
  BoundElement,
  ElementsMap,
  ExcalidrawElement,
} from "@excalidraw/element/types";

import { applyOpsToScene } from "./applyOps";
import { fitLabels } from "./fitLabels";
import {
  alignmentReach,
  followAlignments,
  isFollowedOp,
  ownElementIds,
  withoutAlignmentFollowers,
} from "./followAlignments";
import { followBindings } from "./followBindings";
import {
  alignmentReferences,
  linesUpWithAlignment,
  placeStandInsDropping,
  retargetStandInEdges,
  STAND_IN_MARGIN,
} from "./placement";
import { applyRemapsToOp } from "./remap";
import {
  collectElementIdsFromGroupNode,
  danglingReferents,
  getOperationElementIds,
  isMovementOp,
} from "./types";

import type { Link, LinkMap, SceneSnapshot } from "./applyOps";
import type { DroppedAlignment } from "./placement";
import type {
  ConsequentOp,
  LogMoment,
  LogOperation,
  PendingConflict,
  Remap,
} from "./types";
import type { VersionLog } from "./VersionLog";

type AlignmentOp = Extract<LogOperation, { kind: "alignment" }>;

export interface ReplayResult {
  snapshot: SceneSnapshot;
  /** Ops that couldn't apply because a referent was missing. */
  skipped: Set<LogOperation>;
  /**
   * Unresolved hard conflicts, grouped by the missing referent.
   * Empty when every skipped op was explicitly resolved (via a remap
   * to `null`) or there were no missing referents in the first place.
   */
  conflicts: PendingConflict[];
  /** What stand-ins were handed but couldn't take, and so went without. */
  dropped: DroppedAlignment[];
}

/**
 * `tentative` holds decisions a conflict-resolution session hasn't
 * committed yet, keyed by missing referent like the log's own remaps.
 * Each applies only where the log's remaps leave that referent missing,
 * and its conflict is still reported — with candidates and affected ops,
 * so the session can offer the choice again — while the decision is
 * applied. The caller tells the two apart by whether the referent has a
 * tentative decision.
 */
export const replayActiveOps = (
  log: VersionLog,
  tentative: ReadonlyMap<string, Remap> = new Map(),
): ReplayResult | null => {
  const baseline = log.getBaselineScene();
  if (baseline == null) {
    return null;
  }

  // Each element is copied, not just the Map: `applyOps` replaces
  // entries rather than mutating them, but the snapshot is handed to the
  // scene, where `mutateElement` writes in place — an element no op
  // touches would otherwise *be* the baseline's object, and the next drag
  // of it would move the baseline too. One level is enough, since
  // `mutateElement` replaces fields rather than editing nested arrays.
  const snapshot: SceneSnapshot = new Map(
    Array.from(baseline, ([id, el]) => [id, { ...el }]),
  ) as unknown as SceneSnapshot;

  const moments = log.getMoments();
  const inactive = log.getInactiveMomentIds();
  const remaps = log.getRemaps();
  const dangling = {
    log: danglingReferents(remaps),
    tentative: danglingReferents(remaps, tentative),
  };

  // Cursor index. If unset, treat as head (newest = index 0). Empty
  // log was handled by the baseline === null guard above.
  const cursorId = log.getCurrentMomentId();
  const cursorIdx =
    cursorId == null
      ? 0
      : moments.findIndex((m) => m.id === cursorId);
  if (cursorIdx < 0) {
    return null;
  }

  const skipped = new Set<LogOperation>();
  // Conflicts are accumulated under their missing-referent id so
  // multiple ops referencing the same dead group/element collapse
  // into a single user decision.
  const conflictMap = new Map<string, PendingConflict>();
  // per missing element, the alignment ops that lost it, which its stand-in
  // has to line up with one of once the walk is done
  const alignmentOps = new Map<string, AlignmentOp[]>();
  // the links stand-ins take over, held back to the end of the walk
  const deferred: StandInAlignment[] = [];
  const dropped: DroppedAlignment[] = [];

  // Elements the log, or an earlier replay of it, ever changed. These are
  // the only ones whose state can differ from the store's snapshot, so
  // they're the only ones that need a version bump at commit time (see
  // the stamping pass below). Not just the ones the walked moments write:
  // a skipped moment, one past the cursor or an undone step reverts
  // elements that no op here re-writes, and those still need to dominate
  // the snapshot.
  const inPlay = new Set(log.getTouchedElementIds());

  // Walk oldest-first (high array index → low). Stop after applying
  // the cursor's moment.
  for (let i = moments.length - 1; i >= cursorIdx; i--) {
    const moment = moments[i];
    if (inactive.has(moment.id)) {
      // Moment is deactivated wholesale; nothing to apply, no
      // conflicts to record at this level — its ops simply didn't
      // happen.
      continue;
    }
    applyMomentTracked(
      moment,
      snapshot,
      remaps,
      tentative,
      dangling,
      skipped,
      conflictMap,
      alignmentOps,
      deferred,
      inPlay,
    );
  }
  for (const standInAlignment of deferred) {
    applyStandInAlignment(standInAlignment, snapshot, dropped, inPlay);
  }
  limitToAlignmentFits(conflictMap, alignmentOps, snapshot);

  for (const id of syncBoundElements(snapshot)) {
    inPlay.add(id);
  }

  // Once, at the end: nothing in the walk reads a label's layout, except an
  // op that frees one from its container, which fits it first.
  for (const id of fitLabels(snapshot, inPlay)) {
    inPlay.add(id);
  }

  // what this replay stamps, the next has to out-version
  log.addTouchedElementIds(inPlay);

  // Stamp the in-play elements with a version that dominates the store's
  // snapshot so the commit is adopted wholesale despite the store's
  // strict `snapshot.version < next.version` gate. Untouched-since-
  // baseline elements are deliberately left alone: their version already
  // matches the store, so they stay out of the ephemeral change the
  // commit emits (onChange / collab / persistence). See
  // `VersionLog.reserveReplayVersion`.
  const replayVersion = log.reserveReplayVersion();
  for (const id of inPlay) {
    const el = snapshot.get(id);
    if (el) {
      snapshot.set(id, { ...el, version: replayVersion } as typeof el);
    }
  }

  // Order the scene by `index`. Ops write the key and leave the map's
  // insertion order alone, and the commit's `syncInvalidIndices` treats
  // array order as the truth — so without this, every replay would put
  // each element back where it was first inserted and quietly undo
  // every reorder in the log.
  const ordered: SceneSnapshot = new Map(
    orderByFractionalIndex(Array.from(snapshot.values())).map((el) => [
      el.id,
      el,
    ]),
  );

  return {
    snapshot: ordered,
    skipped,
    conflicts: Array.from(conflictMap.values()),
    dropped,
  };
};

// ---------------------------------------------------------------------

/**
 * Rebuild every element's `boundElements` from the relations it is the
 * reverse of: each live arrow's `startBinding` / `endBinding`, and each
 * live label's `containerId`. The log never records the list — an entry
 * carrying only it is bookkeeping (`classify.ts`), since the arrow's or
 * the label's own change is what the user did — so after a replay it
 * would say whatever the baseline or an element's creation left in it.
 * Upstream reads it to find a container's label and the arrows to drag
 * along with an element, so a stale list detaches both.
 *
 * Rewrites only lists whose membership differs, keeping the existing
 * order where it does, and returns their ids so the replay stamps them.
 */
const syncBoundElements = (snapshot: SceneSnapshot): string[] => {
  const derived = new Map<string, BoundElement[]>();
  const add = (ownerId: string, bound: BoundElement) => {
    const list = derived.get(ownerId) ?? [];
    if (!list.some((b) => b.id === bound.id)) {
      list.push(bound);
    }
    derived.set(ownerId, list);
  };
  for (const el of snapshot.values()) {
    if (el.isDeleted) {
      continue;
    }
    if (isArrowElement(el)) {
      for (const binding of [el.startBinding, el.endBinding]) {
        if (binding) {
          add(binding.elementId, { id: el.id, type: "arrow" });
        }
      }
    } else if (isTextElement(el) && el.containerId) {
      add(el.containerId, { id: el.id, type: "text" });
    }
  }

  const changed: string[] = [];
  for (const el of snapshot.values()) {
    const current = el.boundElements ?? [];
    const next = derived.get(el.id) ?? [];
    const same =
      current.length === next.length &&
      next.every((b) => current.some((c) => c.id === b.id && c.type === b.type));
    if (same) {
      continue;
    }
    const kept = current.filter((c) => next.some((b) => b.id === c.id));
    const added = next.filter((b) => !current.some((c) => c.id === b.id));
    const merged = [...kept, ...added];
    snapshot.set(el.id, {
      ...el,
      boundElements: merged.length > 0 ? merged : null,
    });
    changed.push(el.id);
  }
  return changed;
};

const applyMomentTracked = (
  moment: LogMoment,
  snapshot: SceneSnapshot,
  remaps: ReadonlyMap<string, Remap>,
  tentative: ReadonlyMap<string, Remap>,
  /** the referents left dangling by the log's remaps, and by those with
   * the session's on top */
  dangling: { log: ReadonlySet<string>; tentative: ReadonlySet<string> },
  skipped: Set<LogOperation>,
  conflictMap: Map<string, PendingConflict>,
  alignmentOps: Map<string, AlignmentOp[]>,
  deferred: StandInAlignment[],
  inPlay: Set<string>,
): void => {
  // The scene as the Moment found it, which its alignment followers are
  // solved against once its ops have run (`followAlignments.ts`), and the
  // elements those ops moved themselves.
  const before = moment.operations.some(isFollowedOp)
    ? new Map(snapshot)
    : null;
  const drivers = new Set<string>();
  const strippedFollowers = new Set<string>();
  // followers taken out of an op that something it moved is missing from,
  // which `promoteOrphanedFollowers` may hand back
  const orphanCandidates: ConsequentOp[] = [];

  // A dropped movement hands what moved with it to the ops after it
  // (`survivingMovement`), which run as though they were the Moment's own.
  const ops = [...moment.operations];
  const survivors = new Set<LogOperation>();
  const dropMovement = (op: LogOperation, at: number) => {
    skipped.add(op);
    if (!survivors.has(op)) {
      const surviving = survivingMovement(op, snapshot);
      surviving.forEach((s) => survivors.add(s));
      ops.splice(at + 1, 0, ...surviving);
    }
  };

  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];
    const remap = applyRemapsToOp(op, remaps);
    if (remap.status === "skip") {
      // User explicitly chose to skip everything that touched this
      // referent. Mark the (original) op for the panel's warning row
      // and move on — no conflict.
      if (isMovementOp(op)) {
        dropMovement(op, i);
      } else {
        skipped.add(op);
      }
      continue;
    }

    // For group-keyed transforms, the captured `elementIds` is the
    // ORIGINAL member set. After a group remap (G1 → G2) those ids
    // are stale — apply the transform to the live members of G2 in
    // the current snapshot instead. A survivor names only live elements
    // already, whether or not they still bear the group.
    let finalOp = survivors.has(op)
      ? remap.op
      : resolveLiveGroupMembers(remap.op, snapshot);

    const missing = survivors.has(op)
      ? []
      : enumerateMissingReferents(finalOp, snapshot, dangling.log);
    // a movement of something missing is dropped, not asked about: no
    // stand-in would take it (`isMovementOp`)
    if (missing.length > 0 && isMovementOp(finalOp)) {
      dropMovement(op, i);
      continue;
    }
    if (missing.length > 0) {
      for (const ref of missing) {
        recordConflict(op, finalOp, ref, snapshot, conflictMap);
        if (finalOp.kind === "alignment" && ref.kind === "element") {
          const ops = alignmentOps.get(ref.id) ?? [];
          ops.push(finalOp);
          alignmentOps.set(ref.id, ops);
        }
      }
      // A session's decision stands in for the user's answer only once
      // it covers every referent this op is missing.
      if (!missing.every((ref) => tentative.has(ref.id))) {
        skipped.add(op);
        continue;
      }
      const decided = applyRemapsToOp(finalOp, tentative);
      if (decided.status === "skip") {
        skipped.add(op);
        continue;
      }
      finalOp = resolveLiveGroupMembers(decided.op, snapshot);
      if (
        enumerateMissingReferents(finalOp, snapshot, dangling.tentative)
          .length > 0
      ) {
        skipped.add(op);
        continue;
      }
    }
    // Alignment followers are derived after the Moment's ops rather than
    // replayed, so a stand-in follows the links it took over and a skip
    // that moved a partner is followed from where the partner now is.
    if (isFollowedOp(finalOp)) {
      ownElementIds(finalOp).forEach((id) => drivers.add(id));
      const derived = withoutAlignmentFollowers(finalOp, snapshot);
      if (getOperationElementIds(op).some((id) => !isLive(snapshot, id))) {
        const kept = new Set(derived.op.consequentOps ?? []);
        orphanCandidates.push(
          ...(finalOp.consequentOps ?? []).filter((c) => !kept.has(c)),
        );
      }
      finalOp = derived.op;
      derived.stripped.forEach((id) => strippedFollowers.add(id));
    }
    // the ids the op names now, which a remap may have changed: a stand-in
    // has to out-version the store's snapshot like anything else it moves
    for (const id of getOperationElementIds(finalOp)) {
      inPlay.add(id);
    }

    // A reassigned alignment's links to its stand-ins wait for the end of
    // the walk (`applyStandInAlignment`); the rest of it applies here.
    if (op.kind === "alignment" && finalOp.kind === "alignment") {
      const standIns = alignmentStandIns(op, finalOp, remaps, tentative);
      if (standIns.size > 0) {
        const split = splitStandInLinks(finalOp, standIns);
        deferred.push({ op: split.standIn, standIns });
        finalOp = split.rest;
      }
    }

    // `applyOpsToScene` reverses ops for "backward" but applies in
    // order for "forward"; single-op call is the same either way. A
    // remapped bind needs nothing extra: its recorded geometry ends where
    // the original element was, and the follow pass re-places it on the
    // new one.
    for (const id of applyOpsToScene([finalOp], snapshot, "forward")) {
      inPlay.add(id);
    }
  }

  if (before && orphanCandidates.length > 0) {
    for (const id of promoteOrphanedFollowers(
      orphanCandidates,
      before,
      snapshot,
      drivers,
    )) {
      inPlay.add(id);
    }
  }

  if (before && drivers.size > 0) {
    const followed = followAlignments(
      before,
      snapshot,
      drivers,
      strippedFollowers,
    );
    for (const id of followed) {
      inPlay.add(id);
    }
    for (const id of followBindings(snapshot, followed)) {
      inPlay.add(id);
    }
  }
};

/**
 * What still happens of a movement dropped for a missing referent (or
 * skipped by a remap): the moves of everything else that went with it,
 * which are those elements' own history and shouldn't vanish along with
 * the element that caused them.
 *
 *  - A group transform keeps its live captured members, whether or not
 *    they still bear the group (the `group` op may be what was skipped).
 *  - Any other movement hands on its recorded consequents, each as a
 *    top-level op, so a follower lands where the drag left it, as a move
 *    of its own would put it, and drives its own followers from there. Not
 *    arrows, whose ends are derived from their bindings, nor a label
 *    whose container is gone — the missing element's own.
 */
const survivingMovement = (
  op: LogOperation,
  snapshot: SceneSnapshot,
): LogOperation[] => {
  const live = (id: string) => {
    const el = snapshot.get(id);
    return el && !el.isDeleted ? el : null;
  };
  if (
    op.kind === "move-group" ||
    op.kind === "resize-group" ||
    op.kind === "rotate-group"
  ) {
    const elementIds = op.elementIds.filter((id) => live(id));
    return elementIds.length > 0 ? [{ ...op, elementIds }] : [];
  }
  const consequents = ("consequentOps" in op && op.consequentOps) || [];
  return consequents.filter((c) => {
    const ids = getOperationElementIds(c);
    return ids.every((id) => {
      const el = live(id);
      if (!el || isArrowElement(el)) {
        return false;
      }
      return (
        !isTextElement(el) ||
        (el.containerId != null && !!live(el.containerId))
      );
    });
  });
};

const isLive = (snapshot: SceneSnapshot, id: string) => {
  const el = snapshot.get(id);
  return !!el && !el.isDeleted;
};

/** The axes a recorded follower moved or resized on. */
const movedAxes = (op: LogOperation): ("x" | "y")[] => {
  const axes = (x: boolean, y: boolean) =>
    [x && ("x" as const), y && ("y" as const)].filter(
      (axis): axis is "x" | "y" => !!axis,
    );
  switch (op.kind) {
    case "move":
      return axes(op.dx !== 0, op.dy !== 0);
    case "resize":
      return axes(
        op.fromPosition.x !== op.toPosition.x || op.from.width !== op.to.width,
        op.fromPosition.y !== op.toPosition.y ||
          op.from.height !== op.to.height,
      );
    default:
      return ["x", "y"];
  }
};

/**
 * History rewritten around a missing element: what followed through it
 * follows the cause without it. When an op's recording moved something
 * that is now missing, a follower the solve can no longer reach from the
 * Moment's drivers — its path to them ran through the missing element —
 * takes the move the recording gave it, as a top-level op, and joins the
 * drivers so what is still coupled to it follows from there. A follower
 * still reachable is left to the solve, as is one cut off by a link that
 * was skipped rather than by an element that went missing.
 */
const promoteOrphanedFollowers = (
  candidates: readonly ConsequentOp[],
  before: SceneSnapshot,
  snapshot: SceneSnapshot,
  drivers: Set<string>,
): Set<string> => {
  const live = new Map(
    [...before].filter(([, el]) => !el.isDeleted),
  ) as unknown as ElementsMap;
  const reach = {
    x: alignmentReach(drivers, "x", live),
    y: alignmentReach(drivers, "y", live),
  };
  const changed = new Set<string>();
  for (const candidate of candidates) {
    const ids = getOperationElementIds(candidate);
    const orphaned =
      ids.every(
        (id) => isLive(snapshot, id) && !isArrowElement(snapshot.get(id)!),
      ) &&
      movedAxes(candidate).some((axis) =>
        ids.some((id) => !reach[axis].has(id)),
      );
    if (!orphaned) {
      continue;
    }
    for (const id of applyOpsToScene([candidate], snapshot, "forward")) {
      changed.add(id);
    }
    ids.forEach((id) => drivers.add(id));
  }
  return changed;
};

/** The part of a reassigned alignment op that links its stand-ins, with
 * the lines each was picked for. */
type StandInAlignment = {
  op: AlignmentOp;
  standIns: ReadonlyMap<string, Readonly<Record<string, AlignmentEdge>>>;
};

/**
 * Split a reassigned alignment op into the links that name one of its
 * stand-ins and the rest. Both halves keep every member, filtered alike on
 * both sides, so each still applies as the part of the difference it holds.
 */
const splitStandInLinks = (
  op: AlignmentOp,
  standIns: ReadonlyMap<string, unknown>,
): { standIn: AlignmentOp; rest: AlignmentOp } => {
  const names = (ownerId: string, link: Link) =>
    standIns.has(ownerId) ||
    ("ids" in link
      ? link.ids.some((id) => standIns.has(id))
      : standIns.has(link.elementId));
  const filter = (map: LinkMap, standIn: boolean): LinkMap =>
    Object.fromEntries(
      Object.entries(map).map(([ownerId, links]) => [
        ownerId,
        links.filter((link) => names(ownerId, link) === standIn),
      ]),
    );
  const half = (standIn: boolean) =>
    ({
      ...op,
      before: filter(op.before as LinkMap, standIn),
      after: filter(op.after as LinkMap, standIn),
    } as AlignmentOp);
  return { standIn: half(true), rest: half(false) };
};

/**
 * Write the links a stand-in takes over, once the walk is done, to the
 * scene the session shows: the stand-in takes them as of now, so the
 * Moments between the alignment and the end replay as they do without it,
 * and neither drags the other through them. Each link first moves to the
 * line the stand-in was picked lining up by (`retargetStandInEdges`), then
 * the partners it doesn't line up with are moved to where they hold
 * against it (`placement.ts`). Whatever can't be placed is dropped and the
 * rest kept: nothing an alignment asks of a stand-in stops it being chosen.
 */
const applyStandInAlignment = (
  { op, standIns }: StandInAlignment,
  snapshot: SceneSnapshot,
  dropped: DroppedAlignment[],
  inPlay: Set<string>,
): void => {
  const placed = placeStandInsDropping(
    retargetStandInEdges(op, standIns),
    [...standIns.keys()],
    snapshot,
  );
  dropped.push(...placed.dropped);
  for (const id of placed.changed) {
    inPlay.add(id);
  }
  for (const id of getOperationElementIds(placed.op)) {
    inPlay.add(id);
  }
  const written = applyOpsToScene([placed.op], snapshot, "forward");
  for (const id of [
    ...written,
    ...followBindings(snapshot, new Set([...placed.changed, ...written])),
  ]) {
    inPlay.add(id);
  }
};

/**
 * The stand-ins a remapped alignment op names: where the recorded op named
 * an element the remaps — the log's, then the session's — carried somewhere
 * else, the element it went to. Read off the remaps rather than off which
 * ids are new, since a stand-in may already have been one of the op's own
 * partners. Each comes with the lines it was picked for (`Remap.edges`).
 */
const alignmentStandIns = (
  op: AlignmentOp,
  finalOp: AlignmentOp,
  ...maps: ReadonlyMap<string, Remap>[]
): Map<string, Readonly<Record<string, AlignmentEdge>>> => {
  const named = alignmentReferences(finalOp);
  const standIns = new Map<string, Readonly<Record<string, AlignmentEdge>>>();
  for (const id of alignmentReferences(op)) {
    let to = id;
    let edges: Readonly<Record<string, AlignmentEdge>> = {};
    for (const map of maps) {
      const remap = map.get(to);
      if (remap?.kind === "element" && remap.to) {
        to = remap.to;
        edges = remap.edges ?? {};
      }
    }
    // a session's decision applies only where its referent is gone, so
    // one the op still names wasn't remapped here
    if (to !== id && !named.has(id) && named.has(to)) {
      standIns.set(to, { ...standIns.get(to), ...edges });
    }
  }
  return standIns;
};

/**
 * For group transforms whose `groupId` may have been remapped, swap
 * `elementIds` for the live members of the (possibly new) group in
 * the current snapshot. For all other ops, return as-is.
 */
const resolveLiveGroupMembers = (
  op: LogOperation,
  snapshot: SceneSnapshot,
): LogOperation => {
  if (
    op.kind !== "move-group" &&
    op.kind !== "rotate-group" &&
    op.kind !== "resize-group"
  ) {
    return op;
  }
  const liveMembers: string[] = [];
  for (const el of snapshot.values()) {
    if (!el.isDeleted && el.groupIds.includes(op.groupId)) {
      liveMembers.push(el.id);
    }
  }
  if (
    liveMembers.length === op.elementIds.length &&
    liveMembers.every((id, idx) => id === op.elementIds[idx])
  ) {
    return op;
  }
  return { ...op, elementIds: liveMembers };
};

interface MissingReferent {
  kind: "element" | "group";
  id: string;
  elementType?: string;
}

const recordConflict = (
  op: LogOperation,
  /** `op` with the log's remaps applied, which is what a stand-in joins */
  resolved: LogOperation,
  ref: MissingReferent,
  snapshot: SceneSnapshot,
  conflictMap: Map<string, PendingConflict>,
): void => {
  const existing = conflictMap.get(ref.id);
  if (existing) {
    // Multiple ops can converge on the same missing referent (e.g. a
    // create + the moves that followed); add this op to the existing
    // bucket only if it isn't already there (an arrow-bind with two
    // distinct missing bound-to elements would otherwise double-list).
    if (!existing.affectedOps.includes(op)) {
      existing.affectedOps.push(op);
      // one stand-in takes every op in the bucket, so it has to suit
      // each of them
      if (ref.kind === "element") {
        existing.candidates = existing.candidates.filter((id) => {
          const refusal = standInRefusal(resolved, ref.id, snapshot.get(id));
          if (refusal != null) {
            existing.refusals[id] = refusal;
          }
          return refusal == null;
        });
      }
    }
    return;
  }

  const candidates: string[] = [];
  const refusals: Record<string, string> = {};
  if (ref.kind === "element") {
    for (const el of snapshot.values()) {
      if (el.id === ref.id) {
        continue;
      }
      const refusal = standInRefusal(resolved, ref.id, el);
      if (refusal == null) {
        candidates.push(el.id);
      } else {
        refusals[el.id] = refusal;
      }
    }
  } else {
    candidates.push(...collectGroupCandidates(ref.id, snapshot));
  }
  conflictMap.set(ref.id, {
    referentKind: ref.kind,
    referentId: ref.id,
    elementType: ref.elementType,
    affectedOps: [op],
    candidates,
    refusals,
  });
};

/**
 * Leave only the candidates that line up with one of the alignments they
 * would take over (`linesUpWithAlignment`), within `STAND_IN_MARGIN`: a
 * stand-in for an aligned element has to be where that element's alignments
 * are. Asked of `snapshot` once the walk is done — the scene the session
 * shows, which is what the user picks from — rather than where each op
 * found things. A conflict whose ops add no measurable alignment to the
 * missing element keeps every candidate.
 */
const limitToAlignmentFits = (
  conflictMap: Map<string, PendingConflict>,
  alignmentOps: ReadonlyMap<string, readonly AlignmentOp[]>,
  snapshot: SceneSnapshot,
): void => {
  const elementsMap = snapshot as unknown as ElementsMap;
  for (const [refId, ops] of alignmentOps) {
    const conflict = conflictMap.get(refId);
    if (!conflict) {
      continue;
    }
    const answers = (id: string) => {
      const el = snapshot.get(id);
      return el
        ? ops.map((op) => linesUpWithAlignment(op, refId, el, elementsMap))
        : [];
    };
    conflict.candidates = conflict.candidates.filter((id) => {
      const asked = answers(id);
      if (asked.every((fits) => fits === null) || asked.includes(true)) {
        return true;
      }
      conflict.refusals[id] = `isn't within ${STAND_IN_MARGIN}px of any alignment it would take over`;
      return false;
    });
  }
};

/**
 * Why `el` can't take the place of the missing element `refId` in `op`,
 * or `null` if it can. Only what exists at this point in the replay is
 * asked: an element drawn later in the log isn't there yet to stand in,
 * and gets no reason here at all (`PendingConflict.refusals`).
 *
 * Movement ops never get here: one whose referent is missing is dropped
 * (`isMovementOp`). Most of the rest carry over to any kind of element — a
 * restyle is a set of style values, a delete is a delete. The exceptions
 * are payloads that only fit some kinds of element. Each reason is phrased
 * to follow the element's name.
 */
const standInRefusal = (
  op: LogOperation,
  refId: string,
  el: ExcalidrawElement | undefined,
): string | null => {
  if (!el || el.id === refId) {
    return "is the element that went missing";
  }
  if (el.isDeleted) {
    return "is deleted at this point in the log";
  }
  // locked means nothing may change it, the links a stand-in takes included
  if (el.locked) {
    return "is locked";
  }
  switch (op.kind) {
    case "arrow-bind":
    case "arrow-move-binding":
      // the binding lives on the arrow; what it binds to only has to be
      // something an arrow can bind to, of any type
      if (refId === op.elementId) {
        return isArrowElement(el) ? null : "isn't an arrow";
      }
      if (el.id === op.elementId) {
        return "is the arrow itself";
      }
      if (isBoundToContainer(el)) {
        return "is a label; it follows its container";
      }
      return isBindableElement(el) ? null : "can't have an arrow bound to it";
    case "alignment":
      // A link is between two boxes' edges; the engine's own rule. Where
      // the stand-in sits is asked across the whole conflict instead, since
      // lining up with any one of its alignments is enough
      // (`limitToAlignmentFits`); the rest are placed for, or dropped
      // (`placeStandInsDropping`).
      return isAlignable(el) ? null : "can't be aligned";
    case "raw":
      // an arbitrary property map is only safe on its own kind
      return el.type === op.entry.elementType
        ? null
        : `isn't a ${op.entry.elementType}, which this change was written for`;
    default:
      // A container's label is never placed or styled on its own: it
      // follows its container, which would undo anything written to it.
      return isBoundToContainer(el)
        ? "is a label; it follows its container"
        : null;
  }
};

const collectGroupCandidates = (
  missingId: string,
  snapshot: SceneSnapshot,
): string[] => {
  // every unique gid currently borne by some live element, minus the
  // missing one
  const gids = new Set<string>();
  for (const el of snapshot.values()) {
    if (el.isDeleted) {
      continue;
    }
    for (const gid of el.groupIds) {
      if (gid !== missingId) {
        gids.add(gid);
      }
    }
  }
  return Array.from(gids);
};

/**
 * Enumerate every referent of `op` that's currently missing from the
 * scene snapshot. Empty array means the op can apply cleanly.
 *
 * For ops with multiple potential referents (notably `arrow-bind`,
 * which can fail because the arrow itself OR either bound-to element
 * is gone), every missing one is surfaced — each becomes its own
 * conflict of its own so the user resolves them
 * independently.
 *
 * `create` and `group` always return [] — they introduce referents
 * rather than depending on them. (Group with all-dead members still
 * no-ops harmlessly; we don't surface a conflict.)
 *
 * A link to an element in `dangling` isn't missing anything: the user
 * chose to keep it naming nothing.
 */
const enumerateMissingReferents = (
  op: LogOperation,
  snapshot: SceneSnapshot,
  dangling: ReadonlySet<string> = new Set(),
): MissingReferent[] => {
  const isLive = (id: string): boolean => {
    const el = snapshot.get(id);
    return el != null && !el.isDeleted;
  };
  const out: MissingReferent[] = [];

  switch (op.kind) {
    case "create":
      return out;
    case "delete":
    case "move":
    case "rotate":
    case "arrow-rotate":
    case "resize":
    case "arrow-resize":
    case "arrow-edit-points":
    case "restyle":
    case "alignment-anchor":
      if (!isLive(op.elementId)) {
        out.push({
          kind: "element",
          id: op.elementId,
          elementType: op.elementType,
        });
      }
      return out;

    case "arrow-bind": {
      // The arrow itself + each side's bound-to element on the AFTER
      // side (forward apply writes that side). Unbinds (after === null)
      // contribute no bound-to referent for forward apply.
      if (!isLive(op.elementId)) {
        out.push({
          kind: "element",
          id: op.elementId,
          elementType: op.elementType,
        });
      }
      const boundTo = (b: typeof op.start) => b?.after?.elementId;
      const startTarget = boundTo(op.start);
      const endTarget = boundTo(op.end);
      if (startTarget && !isLive(startTarget)) {
        out.push({ kind: "element", id: startTarget });
      }
      if (endTarget && startTarget !== endTarget && !isLive(endTarget)) {
        out.push({ kind: "element", id: endTarget });
      }
      return out;
    }

    case "arrow-move-binding": {
      // Same arrow + per-side boundElementId (which is unchanged
      // between before/after by construction — only the anchor
      // location moves).
      if (!isLive(op.elementId)) {
        out.push({
          kind: "element",
          id: op.elementId,
          elementType: op.elementType,
        });
      }
      if (op.start && !isLive(op.start.boundElementId)) {
        out.push({ kind: "element", id: op.start.boundElementId });
      }
      if (
        op.end &&
        op.end.boundElementId !== op.start?.boundElementId &&
        !isLive(op.end.boundElementId)
      ) {
        out.push({ kind: "element", id: op.end.boundElementId });
      }
      return out;
    }

    case "move-group":
    case "rotate-group":
    case "resize-group":
      // The group itself must still exist — at least one captured
      // member must currently bear this group id. If none do, the
      // `group` op that established this group has been deactivated
      // and the transform has no group to act on.
      if (
        !op.elementIds.some((id) => {
          const el = snapshot.get(id);
          return (
            el != null && !el.isDeleted && el.groupIds.includes(op.groupId)
          );
        })
      ) {
        out.push({ kind: "group", id: op.groupId });
      }
      return out;

    case "group": {
      // Creating a new group: harmless no-op if no captured members
      // are alive, but the gid isn't a referent so we don't surface
      // a conflict the user could resolve.
      return out;
    }
    case "reorder":
      // A key on a missing element is never written, and one on a
      // deleted element orders nothing anyone sees — no conflict to
      // resolve either way.
      return out;
    case "ungroup": {
      // Dissolving an existing group: at least one captured member
      // must still bear the group id.
      const ids = collectElementIdsFromGroupNode(op.group);
      if (
        !ids.some((id) => {
          const el = snapshot.get(id);
          return (
            el != null && !el.isDeleted && el.groupIds.includes(op.group.id)
          );
        })
      ) {
        out.push({ kind: "group", id: op.group.id });
      }
      return out;
    }
    case "alignment": {
      // Writing `alignments` onto a missing *member* is a harmless
      // no-op. A link *pointing at* a missing element is not: it would
      // leave a live element carrying a dangling, one-sided alignment
      // to something that no longer exists. So the referents are the
      // partner ids inside the links this op would write — and only for
      // owners that are themselves still live, since a dead owner's
      // links never get written anyway.
      const partnerIds = new Set<string>();
      for (const [ownerId, links] of Object.entries(
        op.after as Record<string, readonly unknown[]>,
      )) {
        if (!isLive(ownerId)) {
          continue;
        }
        for (const link of links) {
          // an edge link names one partner; a gap chain names every
          // member (the owner among them, which `isLive` filters below)
          if (typeof link === "object" && link != null) {
            if ("elementId" in link) {
              partnerIds.add((link as { elementId: string }).elementId);
            } else if ("ids" in link) {
              for (const id of (link as { ids: readonly string[] }).ids) {
                partnerIds.add(id);
              }
            }
          }
        }
      }
      for (const id of partnerIds) {
        if (!isLive(id) && !dangling.has(id)) {
          out.push({ kind: "element", id });
        }
      }
      return out;
    }

    case "raw":
      if (!isLive(op.entry.elementId)) {
        out.push({
          kind: "element",
          id: op.entry.elementId,
          elementType: op.entry.elementType,
        });
      }
      return out;
  }
};
