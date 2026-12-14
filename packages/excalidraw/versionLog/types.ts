/**
 * Types for the in-memory version log / audit log.
 *
 * The primitive unit is a `LogMoment` — one user-facing change, holding
 * one or more semantic `LogOperation`s derived from the raw element
 * deltas. It wraps one upstream `DurableIncrement` and keeps related
 * changes (e.g. a multi-select drag, a paste) bound together for
 * display, revert, branching, etc.
 *
 * Operations are a higher-level view than the raw `Delta<ElementPartial>`
 * the store emits: "moved group G by (dx, dy)" instead of "elements A, B,
 * C each had x and y change." When classification fails for any single
 * change in a moment, the whole moment falls back to `raw`
 * operations (one per untouched entry) so no information is lost.
 */

import type { StoreDelta } from "@excalidraw/element";
import type {
  AlignmentEdge,
  ElementAlignment,
  ElementGapAlignment,
  FixedPointBinding,
  FractionalIndex,
} from "@excalidraw/element/types";

import type { TransformMatrix } from "./transform";

/**
 * The shape of `startBinding` / `endBinding` on an arrow element.
 * Re-exported from Excalidraw so the rest of the version-log code can
 * stay free of `unknown` casts.
 *
 * `null` represents "not bound"
 */
export type ArrowBinding = FixedPointBinding | null;

/**
 * An arrow's own geometry on either side of an op. `x` / `y` is the
 * points' origin, recorded only when it moved; `width` / `height` are
 * derived from the points, so they aren't stored at all.
 */
export interface ArrowGeometryChange {
  /** Local-space waypoints before the op. `[0,0]` is always the start. */
  before: ReadonlyArray<readonly [number, number]>;
  after: ReadonlyArray<readonly [number, number]>;
  beforeOrigin: [number, number] | null;
  afterOrigin: [number, number] | null;
}

/** How a text element is laid out in its box. */
export interface TextLayout {
  /** as wrapped, unlike the element's `originalText` */
  text: string;
  fontSize: number;
  /** whether the box fits the text, rather than the text wrapping to it */
  autoResize: boolean;
}

/** A text element's layout on either side of a resize. */
export interface TextLayoutChange {
  before: TextLayout;
  after: TextLayout;
}

export type LogEntryType ="create" | "update" | "delete";

/**
 * A child of a `GroupNode`: either another group (nested) or a leaf
 * element id.
 *
 * This is a tree representation of Excalidraw's flat `groupIds` array
 * on each element. We use it for `group` / `ungroup` ops because the
 * tree encodes structure (in particular the position of a group
 * relative to its siblings and ancestors).
 */
export type GroupChild =
  | { kind: "element"; elementId: string }
  | { kind: "group"; node: GroupNode };

/** A group with its members, in z-order. */
export interface GroupNode {
  id: string;
  children: GroupChild[];
}

/**
 * Collect every element id (recursively) under a `GroupNode`.
 * Defined here in `types.ts` so `getOperationElementIds` can use it
 * without a circular import.
 */
export const collectElementIdsFromGroupNode = (node: GroupNode): string[] => {
  const ids: string[] = [];
  const walk = (n: GroupNode) => {
    for (const child of n.children) {
      if (child.kind === "element") {
        ids.push(child.elementId);
      } else {
        walk(child.node);
      }
    }
  };
  walk(node);
  return ids;
};

/**
 * A shallow snapshot of element property values. Mirrors the shape of
 * `Delta<ElementPartial>.deleted` / `.inserted` — only the keys that
 * actually changed are present.
 */
export type LogPropertyMap = Record<string, unknown>;

/**
 * A raw, unclassified per-element change as it came out of the store.
 * Used as the payload for `LogOperation { kind: "raw" }`, and as the
 * intermediate form that the classifier consumes inside `VersionLog`.
 */
export interface LogEntry {
  /** Stable id for React keys + future persistence. Unique within a moment. */
  id: string;
  type: LogEntryType;
  elementId: string;
  /** The element's `type` field (e.g. "rectangle", "arrow", "text") if known. */
  elementType?: string;
  /** Property values before the change. Empty for `create`. */
  before: LogPropertyMap;
  /** Property values after the change. Empty for `delete`. */
  after: LogPropertyMap;
}

/** One style property's change inside a `restyle` op (e.g. "strokeColor"). */
export interface StyleChange {
  property: string;
  from: unknown;
  to: unknown;
}

/**
 * Semantic operations derived from raw element deltas. Each variant
 * carries just the data needed to describe that operation.
 * 
 * Use `getOperationElementIds` to enumerate the ids it touches (for
 * hover-highlight, future revert-scope previews, etc.).
 */
export type LogOperation =
  // Lifecycle ---------------------------------------------------------
  | {
      kind: "create";
      elementId: string;
      elementType?: string;
      /** Inserted property values. */
      values: LogPropertyMap;
    }
  | {
      kind: "delete";
      elementId: string;
      elementType?: string;
      /** Last-known property values before user deletion. */
      lastValues: LogPropertyMap;
    }
  // Geometric ---------------------------------------------------------
  | {
      kind: "move";
      elementId: string;
      elementType?: string;
      /**
       * Absolute element positions before / after the move — what replay
       * writes. `dx` / `dy` is the displacement, which a follower is moved
       * by instead (`applyOpToScene`).
       */
      from: { x: number; y: number };
      to: { x: number; y: number };
      dx: number;
      dy: number;
      transform: TransformMatrix;
      /**
       * Bound-arrow geometry changes that were captured in the same
       * moment as a consequence of this op (arrow endpoint follows
       * a moved/resized/rotated bindable). Not surfaced as separate
       * ops — the user did one thing, we show one op — but the raw
       * before/after values are stashed here so replay can reproduce
       * the arrow's dependent geometry when applying this op forward
       * or backward. See `versionLog/consequences.ts`.
       */
      consequentOps?: ConsequentOp[];
      /** what an anchor kept from following, for the panel */
      heldElements?: HeldElement[];
    }
  | {
      kind: "move-group";
      /** The innermost group id whose members all moved by (dx, dy). */
      groupId: string;
      /** All element ids that participated in the group move. */
      elementIds: string[];
      /**
       * Absolute starting position of each member, keyed by element id.
       * Each value is the element's `(x, y)` at the moment the move
       * fired. Replay writes these; a member not in them moves by
       * `dx` / `dy`.
       */
      fromPositions: Record<string, { x: number; y: number }>;
      /** Absolute ending positions, same shape as `fromPositions`. */
      toPositions: Record<string, { x: number; y: number }>;
      dx: number;
      dy: number;
      transform: TransformMatrix;
      consequentOps?: ConsequentOp[];
      heldElements?: HeldElement[];
    }
  | {
      kind: "resize";
      elementId: string;
      elementType?: string;
      /** Absolute element dimensions from the entry. */
      from: { width: number; height: number };
      to: { width: number; height: number };
      /** Absolute element positions before / after — with the sizes, what
       * replay writes. */
      fromPosition: { x: number; y: number };
      toPosition: { x: number; y: number };
      /** Per-axis scale factor derived from the change matrix. */
      scaleX: number;
      scaleY: number;
      /**
       * The anchor point (world coords) — i.e. the fixed point of the
       * change matrix. For a corner-drag resize this is the un-moved
       * corner. `null` for pure-scale-from-origin (sx=1 or sy=1 cases
       * where the fixed point is not unique).
       */
      center: readonly [number, number] | null;
      transform: TransformMatrix;
      /**
       * A text element's layout, which resizing it changes along with its
       * box. Left out for a label the fork fits, whose layout replay
       * derives, unless the resize scaled the size its author picked.
       */
      textLayout?: TextLayoutChange;
      consequentOps?: ConsequentOp[];
      heldElements?: HeldElement[];
    }
  | {
      kind: "resize-group";
      groupId: string;
      elementIds: string[];
      scaleX: number;
      scaleY: number;
      center: readonly [number, number] | null;
      transform: TransformMatrix;
      /** The text members' layouts, by element id, as `resize` has its own. */
      textLayouts?: Record<string, TextLayoutChange>;
      consequentOps?: ConsequentOp[];
      heldElements?: HeldElement[];
    }
  | {
      kind: "rotate";
      elementId: string;
      elementType?: string;
      /** Absolute element angles in radians, from the entry. */
      from: number;
      to: number;
      /** Signed rotation delta, in radians, derived from the matrix. */
      angle: number;
      /**
       * Rotation center in world coords — the fixed point of the
       * change matrix. For Excalidraw this is normally the element's
       * center; `null` only if the matrix is degenerate.
       */
      center: readonly [number, number] | null;
      transform: TransformMatrix;
      consequentOps?: ConsequentOp[];
    }
  | {
      kind: "rotate-group";
      groupId: string;
      elementIds: string[];
      angle: number;
      center: readonly [number, number] | null;
      transform: TransformMatrix;
      consequentOps?: ConsequentOp[];
    }
  // Style -------------------------------------------------------------
  | {
      kind: "restyle";
      elementId: string;
      elementType?: string;
      /**
       * Every style property the increment changed, in `STYLE_PROPS`
       * order. One action can change several at once (paste styles).
       */
      changes: readonly StyleChange[];
    }
  // Arrow-specific ---------------------------------------------------
  //
  // Arrows have derived geometry (x / y / width / height are computed
  // from `points`) and structural properties (`startBinding`,
  // `endBinding`) that don't fit the generic geometry/style classifier.
  //
  // For arrows we emit dedicated ops; the regular `move`, `restyle`,
  // `create`, `delete` still apply where appropriate. `arrow-resize`
  // and `arrow-rotate` mirror the shapes of `resize` and `rotate` but
  // exist as distinct kinds so the classifier can permit `points`
  // residue without weakening the generic resize/rotate paths.
  | ({
      kind: "arrow-edit-points";
      elementId: string;
      elementType?: string;
    } & ArrowGeometryChange)
  | {
      kind: "arrow-bind";
      elementId: string;
      elementType?: string;
      /**
       * Per-side binding change for STRUCTURAL changes: bind (null →
       * value), unbind (value → null), or rebind to a different
       * element (different `elementId`). Anchor moves within the same
       * element are reported as `arrow-move-binding` instead.
       */
      start?: { before: ArrowBinding; after: ArrowBinding };
      end?: { before: ArrowBinding; after: ArrowBinding };
      /**
       * The arrow's own points and origin, when the same gesture moved
       * them — binding drags an endpoint to the element's edge, and
       * dragging a bound arrow away unbinds it. Absent when only the
       * binding payload changed.
       */
      geometry?: ArrowGeometryChange;
    }
  | {
      kind: "arrow-move-binding";
      elementId: string;
      elementType?: string;
      /**
       * Per-side anchor move within the SAME bound element.
       * `boundElementId` is the (unchanging) element the arrow is
       * anchored to; `before` and `after` are the full binding
       * payloads so the panel can show the old / new `fixedPoint`,
       * `mode`, etc. Both sides are non-null by construction (an
       * anchor move only makes sense when both states are bound).
       */
      start?: {
        boundElementId: string;
        before: FixedPointBinding;
        after: FixedPointBinding;
      };
      end?: {
        boundElementId: string;
        before: FixedPointBinding;
        after: FixedPointBinding;
      };
      /** As on `arrow-bind`: sliding the anchor slides the endpoint. */
      geometry?: ArrowGeometryChange;
    }
  | {
      kind: "arrow-resize";
      elementId: string;
      elementType?: string;
      from: { width: number; height: number };
      to: { width: number; height: number };
      scaleX: number;
      scaleY: number;
      center: readonly [number, number] | null;
      transform: TransformMatrix;
    }
  | {
      kind: "arrow-rotate";
      elementId: string;
      elementType?: string;
      from: number;
      to: number;
      angle: number;
      center: readonly [number, number] | null;
      transform: TransformMatrix;
    }
  // Grouping ----------------------------------------------------------
  //
  // Group / ungroup events are multi-entry by nature: pressing Ctrl+G
  // on a selection adds the same new `groupId` to every selected
  // element's `groupIds`. We model the new (or dissolved) group as a
  // tree — `GroupNode` — rather than a flat element list, so that
  // nested structure is preserved and ungroup-redo can correctly
  // recreate the group at its original position relative to any
  // outer parent.
  | {
      kind: "group";
      /**
       * The new group's tree, with its members captured at the moment
       * of grouping. Member element ids (recursively) are available
       * via `collectElementIdsFromGroupNode`.
       */
      group: GroupNode;
      /**
       * Parent group id at the time of grouping, or `null` if the new
       * group sits at the top level of the scene's group structure.
       * Used at apply time to place the group's id at the right
       * position in each affected element's `groupIds`.
       */
      parentGroupId: string | null;
    }
  | {
      kind: "ungroup";
      /** The dissolved group's tree, with its (former) members. */
      group: GroupNode;
      /** Parent group id at the time of dissolution. */
      parentGroupId: string | null;
    }
  // Hard alignment ----------------------------------------------------
  //
  // Locking (Alt+L) / unlocking (Alt+Shift+L) hard alignments is
  // multi-entry like grouping: one gesture writes the `alignments`
  // field on several elements at once. We model the whole gesture as a
  // single op carrying each member's before/after link arrays so replay
  // can set them in either direction.
  | ({
      kind: "alignment";
      /** "lock" = links added, "unlock" = links removed. */
      action: "lock" | "unlock";
      /** Element ids whose link field changed. */
      elementIds: string[];
    } & (
      | {
          /**
           * Which link field the op writes. Edge alignments and equal-gap
           * chains are the same gesture ("lock what you can see") with
           * incompatible payloads — a chain has no single partner id —
           * so they share the kind and split here rather than adding a
           * second op kind and eight more switch arms.
           */
          field: "alignments";
          /** Per-element link arrays before / after, keyed by element id. */
          before: Record<string, readonly ElementAlignment[]>;
          after: Record<string, readonly ElementAlignment[]>;
        }
      | {
          field: "gapAlignments";
          before: Record<string, readonly ElementGapAlignment[]>;
          after: Record<string, readonly ElementGapAlignment[]>;
        }
    ))
  // Anchoring an element (the padlock badge) pins it against alignment
  // propagation. Unlike `alignment` this is a single-element flag, not a
  // link, so it gets its own op rather than riding along as a `restyle`.
  | {
      kind: "alignment-anchor";
      elementId: string;
      elementType?: string;
      /** `true` = anchored (locked), `false` = released. */
      anchored: boolean;
    }
  // Stacking order ----------------------------------------------------
  //
  // Every change to elements' fractional `index` in one increment,
  // whichever gesture made it. The index is recorded absolutely, like
  // `rotate`'s angles: it is a key between the neighbours it had, so it
  // still sorts sensibly when a selective undo has changed them.
  | {
      kind: "reorder";
      /** Elements whose `index` changed. */
      elementIds: string[];
      /** `index` before / after, keyed by element id. */
      from: Record<string, FractionalIndex | null>;
      to: Record<string, FractionalIndex | null>;
      /**
       * The reorder rode along with another op in the same Moment —
       * binding lifts an arrow above its element, grouping gathers the
       * members together — rather than being the gesture itself.
       * Replayed all the same; the panel gives it no row of its own,
       * since the gesture it belongs to already has one.
       */
      incidental: boolean;
    }
  // Fallback ----------------------------------------------------------
  | {
      kind: "raw";
      /** The original entry; rendered with before/after key-value diff. */
      entry: LogEntry;
    };

/**
 * Return every element id touched by the operation. Used by the panel
 * for hover-highlight (so hovering a "moved group" outlines all members).
 */
/**
 * Why a consequent op happened — which relationship carried the change
 * from the op that caused it to the element that followed.
 *
 * Recorded with the gesture, where the walk that found the consequence
 * still knows which kind of edge it travelled along; by the
 * time the panel has the op, the elements' links may have changed or
 * gone. The axis rides along so the panel can show the alignment the
 * user would recognise rather than a generic one.
 */
export type ConsequenceReason =
  | { kind: "binding" }
  | { kind: "centering" }
  | { kind: "alignment"; axis: "x" | "y" }
  | { kind: "gap-alignment"; axis: "x" | "y" }
  | { kind: "group" };

/**
 * An op absorbed into the one that caused it, with that cause named:
 * `consequenceReason` is the relationship it followed by, and `via` the
 * element it followed — the cause itself, or a follower in between.
 */
export type ConsequentOp = LogOperation & {
  consequenceReason?: ConsequenceReason;
  via?: string;
};

/**
 * An element a gesture's alignments pulled on but an anchor kept where it
 * was: the anchor itself, or a partner holding against it. Not an op:
 * nothing changed, so nothing replays, and replay's own solve holds them
 * again.
 */
export interface HeldElement {
  elementId: string;
  elementType?: string;
  /** the axes it was held on */
  axes: ("x" | "y")[];
  /** the anchor that held it, which is `elementId` for the anchor itself */
  anchorId: string;
  /** what it held against: for the anchor, what pulled on it; for a
   * partner, the anchor or a partner held between them */
  via: string;
}

const MOVEMENT_KINDS: ReadonlySet<LogOperation["kind"]> = new Set([
  "move",
  "move-group",
  "resize",
  "resize-group",
  "rotate",
  "rotate-group",
  "arrow-edit-points",
  "arrow-resize",
  "arrow-rotate",
]);

/**
 * An op that only changes where something is or what shape it has. One
 * whose referent is missing is dropped rather than raising a conflict, and
 * none is handed to a stand-in: the geometry belonged to the missing
 * element, so the stand-in stays where its own history put it.
 */
export const isMovementOp = (op: LogOperation): boolean =>
  MOVEMENT_KINDS.has(op.kind);

export const getOperationElementIds = (op: LogOperation): string[] => {
  switch (op.kind) {
    case "create":
    case "delete":
    case "restyle":
    case "arrow-edit-points":
    case "arrow-bind":
    case "arrow-move-binding":
    case "arrow-resize":
    case "arrow-rotate":
    case "alignment-anchor":
      return [op.elementId];
    case "move":
    case "resize":
    case "rotate":
      return [op.elementId, ...consequentIds(op)];
    case "move-group":
    case "rotate-group":
    case "resize-group":
      return [...op.elementIds, ...consequentIds(op)];
    case "group":
    case "ungroup":
      return collectElementIdsFromGroupNode(op.group);
    case "alignment":
    case "reorder":
      return op.elementIds;
    case "raw":
      return [op.entry.elementId];
  }
};

/**
 * Whether an `alignment` op is a centering — both centre alignments of a
 * pair kept or released together, the concentric badge's gesture —
 * rather than an ordinary edge link.
 *
 * The two are stored identically (a centering is just two centre links),
 * so this is read off the links: every link the op changed is
 * centre-to-centre, and the side of the op with more links holds centre
 * links on *both* axes to each partner involved. That also covers
 * locking the second half of a half-kept pair, which completes the
 * centering just as surely as locking both at once.
 */
export const isCenteringAlignmentOp = (op: LogOperation): boolean => {
  if (op.kind !== "alignment" || op.field !== "alignments") {
    return false;
  }
  const key = (link: ElementAlignment) =>
    `${link.elementId}:${link.axis}:${link.selfEdge}:${link.otherEdge}`;
  const isCentre = (link: ElementAlignment) =>
    link.selfEdge === "center" && link.otherEdge === "center";

  let changedAny = false;
  for (const id of op.elementIds) {
    const before = op.before[id] ?? [];
    const after = op.after[id] ?? [];
    const beforeKeys = new Set(before.map(key));
    const afterKeys = new Set(after.map(key));
    const changed = [
      ...before.filter((link) => !afterKeys.has(key(link))),
      ...after.filter((link) => !beforeKeys.has(key(link))),
    ];
    const fuller = op.action === "lock" ? after : before;
    for (const link of changed) {
      const centredOn = (axis: ElementAlignment["axis"]) =>
        fuller.some(
          (other) =>
            other.elementId === link.elementId &&
            other.axis === axis &&
            isCentre(other),
        );
      if (!isCentre(link) || !centredOn("x") || !centredOn("y")) {
        return false;
      }
      changedAny = true;
    }
  }
  return changedAny;
};

/**
 * What an `alignment` op actually did, read off the links it changed:
 * which elements, on which axis, at which edges.
 *
 * The op itself carries only the before/after link arrays, since that is
 * what replay needs — the *description* is a diff of them. Both partners
 * record the change reciprocally, so the first owner with a changed link
 * names the whole thing.
 */
export type AlignmentOpSummary =
  | {
      kind: "edge" | "centering";
      a: string;
      b: string;
      axis: ElementAlignment["axis"];
      aEdge: ElementAlignment["selfEdge"];
      bEdge: ElementAlignment["otherEdge"];
    }
  | { kind: "gap"; ids: readonly string[]; axis: ElementGapAlignment["axis"] }
  | null;

export const summarizeAlignmentOp = (op: LogOperation): AlignmentOpSummary => {
  if (op.kind !== "alignment") {
    return null;
  }

  // The side with more links holds the one that changed: added by a
  // lock, removed by an unlock. Written per branch rather than once
  // above, so each sees the link type its own field carries.
  if (op.field === "gapAlignments") {
    const sides = (id: string) => {
      const before = op.before[id] ?? [];
      const after = op.after[id] ?? [];
      return op.action === "lock"
        ? { fuller: after, leaner: before }
        : { fuller: before, leaner: after };
    };
    const key = (link: ElementGapAlignment) =>
      `${link.axis}:${link.ids.join(",")}`;
    for (const id of op.elementIds) {
      const { fuller, leaner } = sides(id);
      const seen = new Set(leaner.map(key));
      const changed = fuller.find((link) => !seen.has(key(link)));
      if (changed) {
        return { kind: "gap", ids: changed.ids, axis: changed.axis };
      }
    }
    return null;
  }

  const sides = (id: string) => {
    const before = op.before[id] ?? [];
    const after = op.after[id] ?? [];
    return op.action === "lock"
      ? { fuller: after, leaner: before }
      : { fuller: before, leaner: after };
  };
  const key = (link: ElementAlignment) =>
    `${link.elementId}:${link.axis}:${link.selfEdge}:${link.otherEdge}`;
  const centering = isCenteringAlignmentOp(op);
  for (const id of op.elementIds) {
    const { fuller, leaner } = sides(id);
    const seen = new Set(leaner.map(key));
    const changed = fuller.find((link) => !seen.has(key(link)));
    if (changed) {
      return {
        kind: centering ? "centering" : "edge",
        a: id,
        b: changed.elementId,
        axis: changed.axis,
        aEdge: changed.selfEdge,
        bEdge: changed.otherEdge,
      };
    }
  }
  return null;
};

const consequentIds = (op: { consequentOps?: ConsequentOp[] }): string[] =>
  op.consequentOps?.flatMap((o) => getOperationElementIds(o)) ?? [];

export interface LogMoment {
  id: string;
  /** Wall-clock time the moment was observed, ms since epoch. */
  timestamp: number;
  /**
   * What the change's hooks recorded, with a `create` / `delete` for each
   * element the increment added or removed. Never empty: an increment
   * nothing recorded gets no Moment.
   */
  operations: LogOperation[];
  /** Pre-computed tallies — handy for the card header. */
  counts: { create: number; update: number; delete: number };
  /**
   * Every element the moment's gesture reached through hard alignments
   * and groups, moved or not — what it was coupled to while it happened.
   * Recorded by the drag hook; absent for anything else.
   */
  coupled?: readonly string[];
  /**
   * This moment as it was before the last move or resize was combined into
   * it, under the same id. Undo steps back to it (`VersionLog.undo`).
   */
  previous?: LogMoment;
  /**
   * The Moment this one takes back on top of the log (`inverse.ts`): made
   * by a conflict resolution's Keep positions rather than recorded from a
   * change.
   */
  undoes?: string;
  /**
   * The store delta of the increment this moment was recorded for — the
   * latest, for one that several were combined into. Unused but retained
   * for debugging.
   */
  delta: StoreDelta;
}

/**
 * User-supplied rewrite for ops that reference a particular element or
 * group. Keyed in `VersionLog.remaps` by the ORIGINAL referent id —
 * once a remap exists for id `X`, every subsequent op the replay sees
 * that touches `X` is rewritten (or explicitly skipped if `to` is
 * null) before its referent-presence check runs.
 *
 * Created by the conflict-resolution session that opens when a
 * selective-undo causes downstream ops to lose their referent; the
 * session's own tentative decisions take the same shape.
 *
 * `dangle` is a skip that keeps the missing element's alignments: an
 * `alignment` op still writes its links to it, which then name nothing
 * (a *dangling* alignment). Every other op on it is skipped, as `to: null`
 * says.
 *
 * `edges` is, for a stand-in, which of its lines takes each edge alignment
 * it takes over, measured in the scene it was picked from
 * (`pickStandInEdges`), keyed by the partner's side of the link
 * (`standInEdgeKey`). The replay writes the links at those lines
 * (`retargetStandInEdges`) rather than measuring again, since by then
 * earlier picks' placements may have moved its partners.
 */
export type Remap =
  | { kind: "group"; to: string | null }
  | {
      kind: "element";
      to: string | null;
      dangle?: true;
      edges?: Readonly<Record<string, AlignmentEdge>>;
    };

/** The elements `remaps` leave their alignments dangling to. */
export const danglingReferents = (
  ...maps: ReadonlyMap<string, Remap>[]
): Set<string> => {
  const ids = new Set<string>();
  for (const map of maps) {
    for (const [id, remap] of map) {
      if (remap.kind === "element" && remap.dangle) {
        ids.add(id);
      }
    }
  }
  return ids;
};

/**
 * One unresolved hard conflict detected during replay, grouped by the
 * missing referent (so the user resolves once per referent rather than
 * once per affected op). The version-log panel shows one row per
 * conflict while a resolution session is open.
 *
 * `candidates` is computed at the moment the conflict is hit — they're
 * live referents of the matching kind in the in-progress replay
 * snapshot, so a group that wouldn't yet exist at that point in the
 * timeline isn't offered as a target.
 */
export interface PendingConflict {
  referentKind: "group" | "element";
  referentId: string;
  /** elementType filter (only for element conflicts); informational. */
  elementType?: string;
  /** Ops that couldn't apply because `referentId` is missing. */
  affectedOps: LogOperation[];
  /**
   * Live target ids the user can remap to: groups for a group, and for
   * an element whatever every affected op can carry over to — of any
   * type and not locked, unless an op's payload only describes one kind
   * of geometry (`standInRefusal` in `replay.ts`). Where the ops add
   * alignments to the missing element, only an element lined up with one of
   * them, within `STAND_IN_MARGIN`, is offered (`limitToAlignmentFits`); the
   * replay places for the others or drops them (`ReplayResult.dropped`).
   */
  candidates: string[];
  /**
   * Why each element that isn't a candidate can't be one, phrased to
   * follow its name ("is a line; …"). Element conflicts only, and only
   * for elements that existed where the conflict arose — one created
   * later has no entry, which is its own answer.
   */
  refusals: Record<string, string>;
}