import type { Bounds } from "@excalidraw/common";

import {
  alignmentAnchorsInPlay,
  alignmentDragDriver,
  alignmentDriverFromEdgeDeltas,
  applyAlignmentResponse,
  getGroupMembers,
  isAlignmentAnchor,
  solveAlignmentResponse,
} from "./alignmentSolve";
import { updateBoundElements } from "./binding";
import { getElementBounds } from "./bounds";
import { newElementWith } from "./mutateElement";
import { getBoundTextElement, handleBindTextResize } from "./textElement";
import { isLinearElement, isTextElement } from "./typeChecks";

import type { PointerDownState } from "@excalidraw/excalidraw/types";

import type {
  AlignmentResponse,
  ConstraintRef,
  EdgeDelta,
} from "./alignmentSolve";
import type { Scene } from "./Scene";
import type {
  AlignmentEdge,
  ElementAlignment,
  ElementsMap,
  ExcalidrawElement,
  NonDeletedExcalidrawElement,
} from "./types";

// `isAlignmentAnchor` and `getGroupMembers` live in `alignmentSolve.ts`, which
// this file will come to depend on and so must not depend on it. Re-exported
// here because everything else reaches them through this module.
export { getGroupMembers, isAlignmentAnchor };

/**
 * VERSION-LOG: New feature hard alignment ("alignment lock")
 *
 * Excalidraw ships a soft alignment system: snapping.
 * Dragged elements can be nudged onto guides based on other elements, 
 * but aren't permanently attached to them.
 * 
 * Hard alignment persists a chosen alignment as data on the
 * elements (`ExcalidrawElement.alignments`) so that afterwards moving
 * one element drags its aligned partners to preserve the alignment.
 *
 * 
 * TERMINOLOGY:
 *  
 *  Two elements sharing a vertical edge (left / right / horizontal-center) 
 *  are locked on the **x** axis, so moving one horizontally moves the other,
 *  while vertical motion is unconstrained. 
 * 
 *  Sharing a horizontal edge locks the **y** axis.
 */

type Axis = "x" | "y";
type Edge = AlignmentEdge;
/** A directional link from element A to B: A's edge aligned to B's. */
type AlignAxisEdge = { axis: Axis; selfEdge: Edge; otherEdge: Edge };

/**
 * Edge pairs to test per axis, as [A's edge, B's edge], in priority
 * order — the first match on an axis wins, so the list runs from most to
 * least "obvious" alignment:
 *
 * 1. same-edge (left-to-left, …),
 * 2. the "opposite" crosses (A's right to B's left, and vice versa) so
 *    two abutting elements lock,
 * 3. centre-to-edge.
 *
 */
const EDGE_PAIRS: readonly (readonly [Edge, Edge])[] = [
  ["min", "min"],
  ["center", "center"],
  ["max", "max"],
  ["max", "min"],
  ["min", "max"],
  ["center", "min"],
  ["center", "max"],
  ["min", "center"],
  ["max", "center"],
];

/**
 * Whether an element can take part in hard alignment at all.
 *
 * Alignment is a statement about two boxes sharing an edge, so it only
 * means anything for elements whose bounding box *is* the shape. Lines
 * and arrows are excluded: their bounds are an artefact of where their
 * points happen to sit rather than a drawn edge, so aligning to one
 * couples elements along a line nobody can see — and an arrow bound to a
 * shape is already moved by its binding, which would fight the
 * propagator. Text is excluded too: its box is its wrapped content, which
 * any edit to the words or the font changes, so an edge on it is not one
 * anybody placed. That covers container-bound labels, which move with
 * their container in any case.
 */
export const isAlignable = (element: ExcalidrawElement | null): boolean =>
  element != null && !isLinearElement(element) && !isTextElement(element);

const EDGE_EPSILON = 1;

const roughlyEqual = (a: number, b: number, epsilon = EDGE_EPSILON) =>
  Math.abs(a - b) <= epsilon;

/** The coordinate of one edge of an AABB on a given axis. */
const edgeCoord = (bounds: Bounds, axis: Axis, edge: Edge): number => {
  const min = axis === "x" ? bounds[0] : bounds[1];
  const max = axis === "x" ? bounds[2] : bounds[3];
  return edge === "min" ? min : edge === "max" ? max : (min + max) / 2;
};

/**
 * The directional links (from A's perspective) two elements are aligned
 * on, judged from their current axis-aligned bounds. A coinciding pair
 * of vertical edges yields an "x" lock; horizontal edges yield "y". The
 * edges may match (left-to-left) or differ (A's right to B's left).
 *
 * A pair can align at several *places* on one axis — two same-width
 * elements share their left edge, their centre and their right edge, at
 * three distinct coordinates — and each of those is an independently
 * lockable alignment, so we emit one link per place rather than one per
 * axis. What we do collapse is redundant *descriptions* of a single
 * place: when several edge pairs land on the same coordinate, only the
 * highest-priority one (per `EDGE_PAIRS`) survives, so a shared line is
 * never reported twice under different names.
 */
export const getAlignedLinks = (
  a: ExcalidrawElement,
  b: ExcalidrawElement,
  elementsMap: ElementsMap,
): AlignAxisEdge[] => {
  const boundsA = getElementBounds(a, elementsMap);
  const boundsB = getElementBounds(b, elementsMap);

  const links: AlignAxisEdge[] = [];
  for (const axis of ["x", "y"] as const) {
    // coordinates already claimed on this axis, so a second edge pair
    // describing the same line is dropped
    const claimed: number[] = [];
    for (const [selfEdge, otherEdge] of EDGE_PAIRS) {
      const coord = edgeCoord(boundsA, axis, selfEdge);
      if (!roughlyEqual(coord, edgeCoord(boundsB, axis, otherEdge))) {
        continue;
      }
      if (claimed.some((claimedCoord) => roughlyEqual(coord, claimedCoord))) {
        continue;
      }
      claimed.push(coord);
      links.push({ axis, selfEdge, otherEdge });
    }
  }
  return links;
};

const withLink = (
  links: readonly ElementAlignment[] | undefined,
  partnerId: string,
  { axis, selfEdge, otherEdge }: AlignAxisEdge,
  elementsMap: ElementsMap,
): ElementAlignment[] => {
  // A dangling link on the same edge gives way: the line it held for an
  // element that isn't there is now held by one that is.
  const existing = (links ?? []).filter((l) => {
    const partner = elementsMap.get(l.elementId);
    return !(
      l.axis === axis &&
      l.selfEdge === selfEdge &&
      (!partner || partner.isDeleted)
    );
  });
  // Identity is (partner, axis, *edges*): a pair may be locked at several
  // places on one axis, so only the exact same edge pair is a duplicate.
  if (
    existing.some(
      (l) =>
        l.elementId === partnerId &&
        l.axis === axis &&
        l.selfEdge === selfEdge &&
        l.otherEdge === otherEdge,
    )
  ) {
    return existing.slice();
  }
  return [...existing, { elementId: partnerId, axis, selfEdge, otherEdge }];
};

/**
 * Build the updated `alignments` arrays for a set of elements so that
 * every pair that currently shares an edge becomes hard-aligned on the
 * matching axis. Links are symmetric (written on both partners).
 *
 * Returns a map of elementId -> new element (only for elements that
 * actually gained a link); callers splice these into the scene.
 */
export const lockAlignments = (
  elements: readonly NonDeletedExcalidrawElement[],
  elementsMap: ElementsMap,
): Map<string, ExcalidrawElement> => {
  // accumulate new link arrays keyed by id, seeded from current state
  const nextLinks = new Map<string, ElementAlignment[]>();
  const touched = new Set<string>();

  const linksFor = (el: ExcalidrawElement) =>
    nextLinks.get(el.id) ?? (el.alignments ? el.alignments.slice() : []);

  for (let i = 0; i < elements.length; i++) {
    for (let j = i + 1; j < elements.length; j++) {
      const a = elements[i];
      const b = elements[j];
      if (!isAlignable(a) || !isAlignable(b)) {
        continue;
      }
      for (const link of getAlignedLinks(a, b, elementsMap)) {
        nextLinks.set(a.id, withLink(linksFor(a), b.id, link, elementsMap));
        // reciprocal link from B's perspective — edges swap
        nextLinks.set(
          b.id,
          withLink(
            linksFor(b),
            a.id,
            {
              axis: link.axis,
              selfEdge: link.otherEdge,
              otherEdge: link.selfEdge,
            },
            elementsMap,
          ),
        );
        touched.add(a.id);
        touched.add(b.id);
      }
    }
  }

  const updated = new Map<string, ExcalidrawElement>();
  for (const id of touched) {
    const el = elementsMap.get(id);
    if (el) {
      updated.set(id, newElementWith(el, { alignments: nextLinks.get(id) }));
    }
  }
  return updated;
};

/**
 * Strip every alignment link from the given elements (and, on the other
 * side, the reciprocal links pointing back at them). Returns the updated
 * elements keyed by id.
 */
export const unlockAlignments = (
  elements: readonly NonDeletedExcalidrawElement[],
  elementsMap: ElementsMap,
): Map<string, ExcalidrawElement> => {
  const removedIds = new Set(elements.map((el) => el.id));
  const updated = new Map<string, ExcalidrawElement>();

  // clear links on the selected elements
  for (const el of elements) {
    if (el.alignments && el.alignments.length > 0) {
      updated.set(el.id, newElementWith(el, { alignments: [] }));
    }
  }

  // drop reciprocal links that point at any cleared element
  for (const el of elementsMap.values()) {
    if (removedIds.has(el.id) || !el.alignments?.length) {
      continue;
    }
    const filtered = el.alignments.filter((l) => !removedIds.has(l.elementId));
    if (filtered.length !== el.alignments.length) {
      updated.set(el.id, newElementWith(el, { alignments: filtered }));
    }
  }

  return updated;
};

/**
 * A single alignment line to surface for a selected element. `hard`
 * links are the persisted `alignments`; `soft` ones are live edge
 * coincidences detected on the fly (never stored) that the user can
 * promote to hard by clicking the line's lock icon. `selfId` is the
 * selected element the line hangs off; the fields otherwise mirror
 * `ElementAlignment`.
 */
export type AlignmentGuide = {
  selfId: string;
  elementId: string;
  axis: Axis;
  selfEdge: Edge;
  otherEdge: Edge;
  hard: boolean;
};

/** Canonical key for an unordered (element, edge) pair on an axis, so a
 * link and its reciprocal — or the same pair reached from two selected
 * elements — collapse to one guide. */
const guideKey = (g: {
  selfId: string;
  elementId: string;
  axis: Axis;
  selfEdge: Edge;
  otherEdge: Edge;
}): string => {
  const ends = [`${g.selfId}:${g.selfEdge}`, `${g.elementId}:${g.otherEdge}`]
    .sort()
    .join("|");
  return `${g.axis}:${ends}`;
};

/**
 * Every alignment line to draw for the current selection: the persisted
 * hard links, plus every *other* current edge coincidence as a soft,
 * convertible guide. Soft guides are detected with the same
 * `getAlignedLinks` geometry hard links use, so the two are defined
 * consistently; a coincidence already stored as hard is not re-emitted
 * as soft. Linear elements and text are never partners (see
 * `isAlignable`). `hardOnly` stops at the
 * persisted links, which is linear where the soft pass is quadratic.
 */
export const getAlignmentGuides = (
  selected: readonly NonDeletedExcalidrawElement[],
  elementsMap: ElementsMap,
  hardOnly = false,
): AlignmentGuide[] => {
  const guides: AlignmentGuide[] = [];
  const seen = new Set<string>();

  // Hard links first, so a hard pair is never also emitted as soft.
  for (const el of selected) {
    if (!isAlignable(el)) {
      continue;
    }
    for (const link of el.alignments ?? []) {
      const guide: AlignmentGuide = {
        selfId: el.id,
        elementId: link.elementId,
        axis: link.axis,
        selfEdge: link.selfEdge,
        otherEdge: link.otherEdge,
        hard: true,
      };
      const key = guideKey(guide);
      if (!seen.has(key)) {
        seen.add(key);
        guides.push(guide);
      }
    }
  }

  if (hardOnly) {
    return guides;
  }

  // Soft coincidences: any current alignment not already stored as hard.
  // Matched on the edges too, so a pair locked at one place on an axis
  // still surfaces its *other* coincidences on that axis as soft.
  const isHardWith = (
    el: NonDeletedExcalidrawElement,
    otherId: string,
    link: AlignAxisEdge,
  ) =>
    (el.alignments ?? []).some(
      (l) =>
        l.elementId === otherId &&
        l.axis === link.axis &&
        l.selfEdge === link.selfEdge &&
        l.otherEdge === link.otherEdge,
    );

  for (const el of selected) {
    if (!isAlignable(el)) {
      continue;
    }
    for (const other of elementsMap.values()) {
      if (other.id === el.id || other.isDeleted || !isAlignable(other)) {
        continue;
      }
      for (const link of getAlignedLinks(el, other, elementsMap)) {
        if (isHardWith(el, other.id, link)) {
          continue;
        }
        const guide: AlignmentGuide = {
          selfId: el.id,
          elementId: other.id,
          axis: link.axis,
          selfEdge: link.selfEdge,
          otherEdge: link.otherEdge,
          hard: false,
        };
        const key = guideKey(guide);
        if (!seen.has(key)) {
          seen.add(key);
          guides.push(guide);
        }
      }
    }
  }

  return guides;
};

/**
 * Promote a single soft guide to a hard link (the lock icon). Writes the
 * reciprocal pair, mirroring `lockAlignments` for one pair.
 */
export const lockAlignmentPair = (
  guide: AlignmentGuide,
  elementsMap: ElementsMap,
): Map<string, ExcalidrawElement> => {
  const a = elementsMap.get(guide.selfId);
  const b = elementsMap.get(guide.elementId);
  const updated = new Map<string, ExcalidrawElement>();
  if (!a || !b) {
    return updated;
  }
  updated.set(
    a.id,
    newElementWith(a, {
      alignments: withLink(
        a.alignments,
        b.id,
        {
          axis: guide.axis,
          selfEdge: guide.selfEdge,
          otherEdge: guide.otherEdge,
        },
        elementsMap,
      ),
    }),
  );
  updated.set(
    b.id,
    newElementWith(b, {
      alignments: withLink(
        b.alignments,
        a.id,
        {
          axis: guide.axis,
          selfEdge: guide.otherEdge,
          otherEdge: guide.selfEdge,
        },
        elementsMap,
      ),
    }),
  );
  return updated;
};

/**
 * Demote a single hard link back to soft (the unlock icon): drop exactly
 * the guide's edge pair, on both sides. Matching on the edges — not just
 * the axis — matters because the same two elements may be locked at
 * several places on one axis; unlocking one padlock must leave the
 * others alone. The elements stay edge-coincident, so
 * `getAlignmentGuides` re-surfaces the dropped one as a soft guide
 * immediately.
 */
export const unlockAlignmentPair = (
  guide: AlignmentGuide,
  elementsMap: ElementsMap,
): Map<string, ExcalidrawElement> => {
  const updated = new Map<string, ExcalidrawElement>();
  const drop = (fromId: string, toId: string, selfEdge: Edge, otherEdge: Edge) => {
    const el = elementsMap.get(fromId);
    if (!el?.alignments?.length) {
      return;
    }
    const filtered = el.alignments.filter(
      (l) =>
        !(
          l.elementId === toId &&
          l.axis === guide.axis &&
          l.selfEdge === selfEdge &&
          l.otherEdge === otherEdge
        ),
    );
    if (filtered.length !== el.alignments.length) {
      updated.set(el.id, newElementWith(el, { alignments: filtered }));
    }
  };
  drop(guide.selfId, guide.elementId, guide.selfEdge, guide.otherEdge);
  // the reciprocal link stores the edges swapped
  drop(guide.elementId, guide.selfId, guide.otherEdge, guide.selfEdge);
  return updated;
};

/**
 * Put several guides into one state in a single edit — the concentric
 * badge's gesture, which keeps or releases both centre alignments of a
 * pair at once. Each edit reads what the ones before it wrote: links
 * between the same pair land on the same two elements, and the second
 * would otherwise overwrite the first. Guides already in the requested
 * state are left alone.
 */
export const setAlignmentPairsLocked = (
  guides: readonly AlignmentGuide[],
  lock: boolean,
  elementsMap: ElementsMap,
): Map<string, ExcalidrawElement> => {
  const updated = new Map<string, ExcalidrawElement>();
  const current: ElementsMap = new Map(elementsMap);
  for (const guide of guides) {
    if (guide.hard === lock) {
      continue;
    }
    const edit = lock
      ? lockAlignmentPair(guide, current)
      : unlockAlignmentPair(guide, current);
    for (const [id, element] of edit) {
      current.set(id, element);
      updated.set(id, element);
    }
  }
  return updated;
};

/**
 * The links `element` would keep if every partner that isn't live were
 * released, or null if none of them name a partner that's gone.
 *
 * A gap chain with a missing member is dropped whole rather than
 * shortened: lose a middle member and the gaps either side of it merge
 * into one, so the spacing the chain asserted no longer exists anywhere.
 */
export const pruneAlignmentLinks = (
  element: ExcalidrawElement,
  isLive: (id: string) => boolean,
): {
  alignments?: ExcalidrawElement["alignments"];
  gapAlignments?: ExcalidrawElement["gapAlignments"];
} | null => {
  const alignments = element.alignments?.filter((link) =>
    isLive(link.elementId),
  );
  const gapAlignments = element.gapAlignments?.filter((link) =>
    link.ids.every(isLive),
  );
  const changed =
    (alignments?.length ?? 0) !== (element.alignments?.length ?? 0) ||
    (gapAlignments?.length ?? 0) !== (element.gapAlignments?.length ?? 0);
  return changed ? { alignments, gapAlignments } : null;
};

/**
 * Release every alignment that names a deleted element — the alignment
 * counterpart of `fixBindingsAfterDeletion`, called from the same places
 * a deletion is made.
 *
 * Left alone, the link doesn't go away with its partner: it stays on the
 * survivor as a *dangling* alignment, drawn as broken until released by
 * hand. That is what a version-log conflict resolution can leave on
 * purpose, for an element a skip took away, so a link naming something the
 * scene doesn't have at all is left alone here.
 *
 * `elements` must be the whole scene, deleted elements included. Survivors
 * that change come back through `newElementWith`, so the release lands in
 * the same captured update as the deletion and one undo restores both. The
 * deleted elements keep their own links for the same reason.
 */
export const releaseAlignmentsToDeleted = <T extends ExcalidrawElement>(
  elements: readonly T[],
): T[] => {
  const deleted = new Set(
    elements.filter((element) => element.isDeleted).map((e) => e.id),
  );
  return elements.map((element) => {
    if (element.isDeleted) {
      return element;
    }
    const updates = pruneAlignmentLinks(element, (id) => !deleted.has(id));
    // the two link fields exist on every element type alike
    return updates
      ? (newElementWith(element as ExcalidrawElement, updates) as T)
      : element;
  });
};

/**
 * Spread a per-element quantity across group membership: a group keeps
 * its layout, so a member with no value of its own takes a sibling's.
 *
 * This is what makes an alignment move a *group* move. Alignment links
 * are between elements, and without this an element dragged along by a
 * link would slide out of the group it was drawn as part of — the
 * arrangement the user grouped in order to preserve is exactly what the
 * constraint would break.
 *
 * Never overwrites an existing value. Two members can already disagree —
 * one pinned by a gap chain, another pulled by an edge link — and no
 * rigid translation satisfies both; first-wins is the same backstop the
 * over-constrained cases elsewhere in this file take. Only ever adding
 * also keeps the fixed-point loops that call this monotone, so they
 * terminate.
 */
export const spreadAcrossGroups = <T>(
  valueById: Map<string, T>,
  groupMembers: ReadonlyMap<string, string[]>,
  skip?: (id: string) => boolean,
): boolean => {
  let changed = false;
  for (const members of groupMembers.values()) {
    let value: T | undefined;
    for (const id of members) {
      if (skip?.(id)) {
        continue;
      }
      value = valueById.get(id);
      if (value !== undefined) {
        break;
      }
    }
    if (value === undefined) {
      continue;
    }
    for (const id of members) {
      if (!valueById.has(id) && !skip?.(id)) {
        valueById.set(id, value);
        changed = true;
      }
    }
  }
  return changed;
};

/**
 * {@link spreadAcrossGroups}, then write a zero for every element the solve
 * covered that is still unplaced — and spread once more, so their group
 * siblings get it too.
 *
 * The zeros are what put an element back. Everything is placed from its
 * gesture-start geometry each frame, so one the solve moved on an earlier
 * frame stays where that frame left it unless something is written now — and
 * "nothing moves" is exactly the answer when the gesture comes back to where
 * it started, which snapping makes a common frame rather than a rare one.
 * They go in after the first spread rather than before, so a member the solve
 * holds still never outranks a moving sibling for its group's displacement.
 */
const settleAcrossGroups = (
  valueById: Map<string, number>,
  covered: ReadonlySet<string>,
  groupMembers: ReadonlyMap<string, string[]>,
  skip: (id: string) => boolean,
) => {
  spreadAcrossGroups(valueById, groupMembers, skip);
  for (const id of covered) {
    if (!valueById.has(id) && !skip(id)) {
      valueById.set(id, 0);
    }
  }
  spreadAcrossGroups(valueById, groupMembers, skip);
};

/** Smallest extent alignment will leave an element with. Enough to keep
 * every constraint well defined — an element with a positive extent still
 * has a min edge below its max — without meaningfully limiting how small
 * anything can be drawn. */
export const MIN_ALIGNED_SIZE = 2;

/**
 * The anchors an element is held by: those reachable from it through the
 * constraints the solve says are *carrying load*.
 *
 * An element only stretches because something stopped it travelling, and
 * what stops it is an anchor somewhere on the other side of the links doing
 * the holding. This used to walk the link topology instead, which named
 * every anchor in the component whether or not it was doing anything —
 * the rows already know which of them the answer is pressed against.
 */
const anchorsHolding = (
  id: string,
  active: readonly ConstraintRef[],
): Set<string> => {
  const anchors = new Set<string>();
  const seen = new Set<string>([id]);
  const stack = [id];
  while (stack.length > 0) {
    const current = stack.pop()!;
    const reach = (next: string) => {
      if (!seen.has(next)) {
        seen.add(next);
        stack.push(next);
      }
    };
    for (const ref of active) {
      if (ref.kind === "anchor" && ref.elementId === current) {
        anchors.add(current);
      } else if (ref.kind === "link") {
        if (ref.selfId === current) {
          reach(ref.elementId);
        } else if (ref.elementId === current) {
          reach(ref.selfId);
        }
      } else if (
        (ref.kind === "chain" || ref.kind === "feel") &&
        ref.ids.includes(current)
      ) {
        ref.ids.forEach(reach);
      }
    }
  }
  return anchors;
};

/** What the scene does per unit of drag offset, on each axis. */
export type AlignmentDragResponse = {
  x: AlignmentResponse;
  y: AlignmentResponse;
};

export const getAlignmentDragResponse = (
  draggedIds: ReadonlySet<string>,
  elementsMap: ElementsMap,
): AlignmentDragResponse => {
  const driver = alignmentDragDriver(draggedIds);
  return {
    x: solveAlignmentResponse(driver, "x", elementsMap),
    y: solveAlignmentResponse(driver, "y", elementsMap),
  };
};

/**
 * How far each of an element's two edges travels on `axis`, as a multiple of
 * the drag offset.
 *
 * Both edges, not one displacement per element, because a drag can now change
 * a partner's size: the edge the drag pulls moves while the edge an anchor
 * holds does not. Anything anchored to a *particular* edge — a snap point on a
 * corner, the side of a gap — has to ask about that edge rather than about the
 * element.
 *
 * Empty on an axis the drag is refused on, where nothing moves at all.
 */
export const getAlignmentDragEdgeFactors = (
  seeds: ReadonlySet<string>,
  axis: Axis,
  elementsMap: ElementsMap,
): Map<string, EdgeDelta> => {
  const response = solveAlignmentResponse(
    alignmentDragDriver(seeds),
    axis,
    elementsMap,
  );
  const factors = new Map<string, EdgeDelta>();
  for (const [id, perDof] of response.byElement) {
    factors.set(id, perDof[0]);
  }
  return factors;
};

/**
 * Which elements move on each axis when `seeds` are dragged. The two axes are
 * independent, so an element may comove on one, both or neither. Includes the
 * seeds. Used by the snapping system to drop a comoving partner's stale snap
 * points on the axis it tracks.
 *
 * Membership, not distance: an element that follows at half the offset has
 * just as stale a snap point as one that follows at the full offset — and one
 * that only *stretches* has a stale far edge, so it counts too.
 *
 * Also carries the anchors the overlay should name: `refusing` where the drag
 * is impossible and they are why, `permitting` where it goes through but they
 * shaped where things landed.
 */
export type AlignmentMovers = {
  x: Set<string>;
  y: Set<string>;
  pinAnchors: { permitting: Set<string>; refusing: Set<string> };
  /**
   * The constraints refusing each axis, straight from that axis's solve —
   * what the UI draws to say which alignments are in the way.
   *
   * Per axis, because the axes are independent: a pair coupled on both —
   * an edge link on y and a gap chain on x, say — has only the y link
   * refusing when the y drag is the impossible one, and naming the chain
   * would point at a constraint letting the gesture through.
   */
  refusedBy: { x: readonly ConstraintRef[]; y: readonly ConstraintRef[] };
  /**
   * The constraints actually carrying the gesture on each axis — the ones
   * whose release would change where something lands. What the guides draw,
   * alongside the selection's own alignments: a link the gesture satisfies
   * for free (both its ends are being dragged, say) is doing nothing, and a
   * line saying otherwise is a line that isn't true.
   */
  active: { x: readonly ConstraintRef[]; y: readonly ConstraintRef[] };
  /** always empty for a drag, which holds no edge still — carried so the
   * renderer can ask one question of drags and resizes alike */
  releasedBy: { x: readonly ConstraintRef[]; y: readonly ConstraintRef[] };
};

export const getAlignmentMovers = (
  seeds: Set<string>,
  elementsMap: ElementsMap,
): AlignmentMovers => {
  const driver = alignmentDragDriver(seeds);
  const pinAnchors = {
    permitting: new Set<string>(),
    refusing: new Set<string>(),
  };
  const refusedBy: { x: readonly ConstraintRef[]; y: readonly ConstraintRef[] } =
    { x: [], y: [] };
  const active: { x: readonly ConstraintRef[]; y: readonly ConstraintRef[] } = {
    x: [],
    y: [],
  };
  const moversOn = (axis: Axis) => {
    const response = solveAlignmentResponse(driver, axis, elementsMap);
    const moving = new Set<string>();
    if (!response.feasible) {
      response.blockers.forEach((id) => pinAnchors.refusing.add(id));
      refusedBy[axis] = response.refusedBy;
      return moving;
    }
    active[axis] = response.activeConstraints;
    alignmentAnchorsInPlay(driver, axis, elementsMap).forEach((id) =>
      pinAnchors.permitting.add(id),
    );
    for (const [id, perDof] of response.byElement) {
      if (perDof[0].min !== 0 || perDof[0].max !== 0) {
        moving.add(id);
      }
    }
    return moving;
  };
  return {
    x: moversOn("x"),
    y: moversOn("y"),
    pinAnchors,
    refusedBy,
    active,
    releasedBy: { x: [], y: [] },
  };
};

/**
 * Which axes a drag of `directlyMovedIds` is refused on.
 *
 * Far fewer than before the engine could answer with a size change. An anchor
 * in the way used to freeze the axis outright, because everything the drag
 * reached could only be translated and a translation carries a whole rigid
 * component with it. A partner between the drag and the anchor now stretches
 * instead, and the drag goes through. What is left is the genuinely
 * impossible: an arrangement where no displacement of anything satisfies the
 * constraints — the driver linked directly to an anchor on the edge it is
 * pulling, say.
 */
export const getAlignmentLockedAxes = (
  directlyMovedIds: ReadonlySet<string>,
  elementsMap: ElementsMap,
): { x: boolean; y: boolean } => {
  const response = getAlignmentDragResponse(directlyMovedIds, elementsMap);
  return { x: !response.x.feasible, y: !response.y.feasible };
};

/**
 * The anchors that block a resize of `resizedIds`, per axis: elements
 * that preserving an alignment there would require moving, and that
 * anchoring forbids moving. A non-empty set means that axis is frozen —
 * and *which* anchors are in it is what the drag-style anvil overlay
 * needs in order to point at the reason.
 *
 * The drag counterpart is `getAlignmentLockedAxes`; the difference is
 * that a resize doesn't move the whole element, only some of its edges,
 * so this is a question about *edges* rather than the axis as a whole. If
 * A's left edge is locked to an anchored B, dragging A's right handle is
 * fine — A's left edge never moves — while dragging its left handle would
 * ask B to follow, which anchoring forbids. So the axis is frozen only
 * when the resize actually moves an edge that carries a demand onto an
 * anchor.
 *
 * As with drags, a demand doesn't stop at the direct partner: it floods
 * through same-axis links, so an anchor anywhere in the partner's rigid
 * component freezes the resize just the same.
 */
export type ResizeEdgeOpts = {
  handle: string | false;
  shouldResizeFromCenter: boolean;
  /**
   * Treat every edge as moving. True when the geometry doesn't let us
   * say which edges the handle holds still — a rotated element, whose
   * bounds both move with either dimension, or a multi-element resize,
   * where members move by a box scale rather than by the handle.
   */
  allEdgesMove: boolean;
};

/**
 * Whether a resize moves a given edge of a resized element. Shared with
 * the equal-gap blocker, which asks the same question of the edges that
 * bound a chain's gaps.
 */
export const resizeMovesEdge = (
  axis: Axis,
  edge: Edge,
  opts: ResizeEdgeOpts,
): boolean => {
  if (opts.allEdgesMove) {
    return true;
  }
  if (!opts.handle) {
    return false;
  }
  if (opts.shouldResizeFromCenter) {
    // both bounds grow outward, the centre stays put
    return edge !== "center";
  }
  // "nw" / "w" hold the right edge and move the left, and so on
  const movesMin = opts.handle.includes(axis === "x" ? "w" : "n");
  const movesMax = opts.handle.includes(axis === "x" ? "e" : "s");
  if (!movesMin && !movesMax) {
    // a pure "n" / "s" handle doesn't touch x at all
    return false;
  }
  // whichever side moves, the centre moves with it (by half)
  return edge === "center" || (edge === "min" ? movesMin : movesMax);
};

/** The seeds that stand for "which of the driver's edges does this handle
 * move" — 1 for one it moves, 0 for one it holds. Every "is this non-zero"
 * test on the response then reads as "does this move at all", so the anchors
 * the real solve will find are found without any geometry. */
const symbolicResizeSeeds = (
  axis: Axis,
  resizedIds: Set<string>,
  elementsMap: ElementsMap,
  opts: ResizeEdgeOpts,
): Map<string, EdgeDelta> => {
  const seeds = new Map<string, EdgeDelta>();
  for (const driverId of resizedIds) {
    const driver = elementsMap.get(driverId);
    if (!driver?.alignments?.length && !driver?.gapAlignments?.length) {
      continue;
    }
    seeds.set(driverId, {
      min: resizeMovesEdge(axis, "min", opts) ? 1 : 0,
      max: resizeMovesEdge(axis, "max", opts) ? 1 : 0,
    });
  }
  return seeds;
};

/**
 * Everything the UI needs to know about a resize before it happens: which
 * axes it is refused on and by which anchors, which anchors are forcing
 * something to change size rather than move, and what it sets moving.
 *
 * One question, so one solve. These used to be four functions over three
 * different propagations — an over-determination check, an edge-link anchor
 * pass, an equal-gap anchor pass, and two movers passes — and keeping their
 * notions of "refused" in step with each other, and with what the resize then
 * actually did, was a standing hazard. Now the prediction *is* the solve, run
 * against symbolic seeds instead of measured ones.
 *
 * `frozen` is its own answer rather than `blockers.size > 0`: a system can be
 * contradictory with no anchor involved at all — two drivers pulling one
 * partner in different directions, say — and the axis is refused just the
 * same, with nothing to point at.
 */
export type ResizeAlignmentEffects = {
  frozen: { x: boolean; y: boolean };
  /** anchors that refuse the resize outright */
  blockers: { x: Set<string>; y: Set<string> };
  /** anchors that permit it but shape it: holding a partner that had to
   * stretch instead of travelling, or making the gesture let go of the edge
   * its handle was holding. Both read off the solve's own answer — the
   * anchors among `releasedBy`, and those reachable from a stretched element
   * through the constraints carrying load */
  causes: { x: Set<string>; y: Set<string> };
  /** everything the resize sets moving, drivers included */
  movers: { x: Set<string>; y: Set<string> };
  /** the constraints a refused axis is refused *by*, straight from the solve
   * — what the UI draws when it has to say which alignments are in the way */
  refusedBy: { x: readonly ConstraintRef[]; y: readonly ConstraintRef[] };
  /** the constraints carrying the resize, for the guides to draw */
  active: { x: readonly ConstraintRef[]; y: readonly ConstraintRef[] };
  /** the constraints that made the resize let go of the edge its handle was
   * holding — why the element grew the other way as well */
  releasedBy: { x: readonly ConstraintRef[]; y: readonly ConstraintRef[] };
};

export const getAlignmentResizeEffects = (
  resizedIds: Set<string>,
  elementsMap: ElementsMap,
  opts: ResizeEdgeOpts,
): ResizeAlignmentEffects => {
  const onAxis = (axis: Axis) => {
    const seeds = symbolicResizeSeeds(axis, resizedIds, elementsMap, opts);
    const response = solveAlignmentResponse(
      alignmentDriverFromEdgeDeltas(seeds),
      axis,
      elementsMap,
    );

    if (!response.feasible) {
      return {
        frozen: true,
        blockers: new Set(response.blockers),
        causes: new Set<string>(),
        movers: new Set<string>(),
        refusedBy: response.refusedBy,
        active: [] as readonly ConstraintRef[],
        releasedBy: [] as readonly ConstraintRef[],
      };
    }

    const movers = new Set<string>();
    for (const [id, perDof] of response.byElement) {
      if (perDof[0].min !== 0 || perDof[0].max !== 0) {
        movers.add(id);
      }
    }

    // Anchors that permitted the resize and shaped it: the ones holding a
    // partner that had to stretch because it could not travel, and the ones
    // that made the gesture let go of the edge its handle was holding.
    //
    // Both read straight off the solve, which names the constraints behind
    // each. This used to be a graph walk per stretched element per axis —
    // "which anchors would stop this one travelling" — asking of the link
    // topology a question the rows had already answered.
    const causes = new Set<string>();
    for (const id of response.stretchers) {
      for (const anchorId of anchorsHolding(id, response.activeConstraints)) {
        causes.add(anchorId);
      }
    }
    for (const ref of response.releasedBy) {
      if (ref.kind === "anchor") {
        causes.add(ref.elementId);
      }
    }

    return {
      frozen: false,
      blockers: new Set<string>(),
      causes,
      movers,
      refusedBy: [] as readonly ConstraintRef[],
      active: response.activeConstraints,
      releasedBy: response.releasedBy,
    };
  };

  const x = onAxis("x");
  const y = onAxis("y");
  return {
    frozen: { x: x.frozen, y: y.frozen },
    blockers: { x: x.blockers, y: y.blockers },
    causes: { x: x.causes, y: y.causes },
    movers: { x: x.movers, y: y.movers },
    refusedBy: { x: x.refusedBy, y: y.refusedBy },
    active: { x: x.active, y: y.active },
    releasedBy: { x: x.releasedBy, y: y.releasedBy },
  };
};

/**
 * After the directly-dragged elements have been moved by `offset`, move and
 * resize their hard-aligned partners to preserve the alignment.
 *
 * Handled per-axis and per-edge: the drag response says how far each of a
 * partner's two edges travels per unit of `offset`, which is 1 on both for
 * everything an edge alignment carries rigidly, may be a fraction across a
 * gap chain, and differs between the two edges for a partner that has to
 * stretch because an anchor stops it travelling. Partner positions are
 * computed from their drag-start snapshot
 * (`originalElements`, which holds every element), so repeated
 * pointermove events don't accumulate drift.
 *
 * `directlyMovedIds` are skipped — they were already moved by the caller
 * (with snapping / grid applied); partners inherit from that final
 * offset.
 */
export const dragAlignedElements = (
  originalElements: PointerDownState["originalElements"],
  directlyMovedIds: ReadonlySet<string>,
  offset: { x: number; y: number },
  scene: Scene,
) => {
  const elementsMap = scene.getNonDeletedElementsMap();
  const response = getAlignmentDragResponse(directlyMovedIds, elementsMap);

  const dxById = new Map<string, number>();
  const dyById = new Map<string, number>();
  const dwById = new Map<string, number>();
  const dhById = new Map<string, number>();
  const covered = { x: new Set<string>(), y: new Set<string>() };

  for (const axis of ["x", "y"] as const) {
    const deltas = applyAlignmentResponse(response[axis], [offset[axis]]);
    const positionById = axis === "x" ? dxById : dyById;
    const sizeById = axis === "x" ? dwById : dhById;
    for (const [id, delta] of deltas) {
      // The directly dragged elements were already placed by the caller,
      // with snapping and the grid applied.
      if (directlyMovedIds.has(id)) {
        continue;
      }
      covered[axis].add(id);
      // A delta of zero is a real answer — "this one holds still" — but it is
      // written after the group spread, not here; see `settleAcrossGroups`.
      if (delta.min === 0 && delta.max === 0) {
        continue;
      }
      positionById.set(id, delta.min);
      if (delta.max !== delta.min) {
        sizeById.set(id, delta.max - delta.min);
      }
    }
  }

  // Groups are a post-pass over what the solve placed rather than constraints
  // in it, so a member it moved carries its siblings here.
  const groupMembers = getGroupMembers(elementsMap);
  const skip = (id: string) =>
    directlyMovedIds.has(id) || isAlignmentAnchor(elementsMap.get(id));
  settleAcrossGroups(dxById, covered.x, groupMembers, skip);
  settleAcrossGroups(dyById, covered.y, groupMembers, skip);

  // The same writer the resize path uses. Worth sharing now rather than
  // translating by hand as this used to: a drag can change a partner's size,
  // so it has the container-label question — carry it or refit it — that only
  // the resize path used to have.
  applyAlignmentDeltas(originalElements, dxById, dyById, dwById, dhById, scene);
};

/**
 * What the gesture itself is, for a single-element resize: the proposed
 * extent per axis, and the handle that says which edge that extent grows
 * from.
 *
 * Passed in rather than measured off the element, and that is the whole
 * point. The solve may move the edge the handle holds (see
 * {@link movedItsHeldEdge}), which writes the driver's own geometry — and a
 * seed measured from that geometry on the next frame no longer looks like
 * "this edge is held", so the answer flips, the element springs back, and
 * the two states alternate for as long as the pointer is held. Seeding from
 * the gesture instead closes the loop: the same pointer position asks the
 * same question every frame, whatever the last answer did to the element.
 */
export type ResizeIntent = {
  opts: ResizeEdgeOpts;
  /** the proposed extent on each axis — width and height */
  length: { x: number; y: number };
};

/** The driver seeds for one axis, from the gesture: how far the handle
 * moves each of the driver's edges, in scene units. An edge the handle holds
 * seeds as 0, which the solver reads as an *offer* to hold it rather than a
 * demand. */
const intendedResizeSeeds = (
  axis: Axis,
  originalElements: PointerDownState["originalElements"],
  resizedIds: Set<string>,
  elementsMap: ElementsMap,
  intent: ResizeIntent,
): Map<string, EdgeDelta> => {
  const seeds = new Map<string, EdgeDelta>();
  for (const driverId of resizedIds) {
    const original = originalElements.get(driverId);
    const driver = elementsMap.get(driverId);
    if (
      !driver ||
      !original ||
      (!driver.alignments?.length && !driver.gapAlignments?.length)
    ) {
      continue;
    }
    const was = getElementBounds(original, elementsMap);
    const originalLength =
      edgeCoord(was, axis, "max") - edgeCoord(was, axis, "min");
    const grew = intent.length[axis] - originalLength;
    const movesMin = resizeMovesEdge(axis, "min", intent.opts);
    const movesMax = resizeMovesEdge(axis, "max", intent.opts);
    if (!movesMin && !movesMax) {
      continue;
    }
    seeds.set(driverId, {
      // both edges move on a resize from centre, each by half; otherwise the
      // handle's own edge takes all of it and the other is held
      min: movesMin ? (movesMax ? -grew / 2 : -grew) : 0,
      max: movesMax ? (movesMin ? grew / 2 : grew) : 0,
    });
  }
  return seeds;
};

/** The driver seeds for one axis, read off how far each resized element's
 * bounds have actually moved. */
const geometricResizeSeeds = (
  axis: Axis,
  originalElements: PointerDownState["originalElements"],
  resizedIds: Set<string>,
  elementsMap: ElementsMap,
): Map<string, EdgeDelta> => {
  const seeds = new Map<string, EdgeDelta>();
  for (const driverId of resizedIds) {
    const driver = elementsMap.get(driverId);
    const original = originalElements.get(driverId);
    if (
      !driver ||
      !original ||
      (!driver.alignments?.length && !driver.gapAlignments?.length)
    ) {
      continue;
    }
    const now = getElementBounds(driver, elementsMap);
    const was = getElementBounds(original, elementsMap);
    seeds.set(driverId, {
      min: edgeCoord(now, axis, "min") - edgeCoord(was, axis, "min"),
      max: edgeCoord(now, axis, "max") - edgeCoord(was, axis, "max"),
    });
  }
  return seeds;
};

/** Below this a driver's answer is the measurement it was seeded with, give
 * or take the solve's own arithmetic. */
const DRIVER_CORRECTION_EPSILON = 1e-6;

/**
 * Whether the solve moved a *driver's* edge that the handle was holding still
 * — the one case where alignment has something to say about the geometry of
 * the element being resized, rather than only about its partners.
 *
 * Only for a lone, unrotated driver: a rotated element's axis-aligned bounds
 * are not its `x` and `width`, so a bounds delta can't be written back to it,
 * and a multi-element resize places every member from the box's scale rather
 * than from a handle, so no member has a held edge to give up.
 */
const movedItsHeldEdge = (
  id: string,
  delta: EdgeDelta,
  seeds: ReadonlyMap<string, EdgeDelta>,
  opts: { soleUnrotatedDriver: boolean },
): boolean => {
  const seed = seeds.get(id);
  return (
    opts.soleUnrotatedDriver &&
    seed != null &&
    (Math.abs(delta.min - seed.min) > DRIVER_CORRECTION_EPSILON ||
      Math.abs(delta.max - seed.max) > DRIVER_CORRECTION_EPSILON)
  );
};

/**
 * What every element must do so that a resize of `resizedIds` leaves every
 * hard alignment — edge links and equal-gap chains alike — intact.
 *
 * Both kinds in one solve, which is the whole of the change here. They used to
 * be two passes: an edge propagation, then an equal-gap correction that had to
 * treat whatever the first pass placed as immovable and iterate towards a fixed
 * point it was not guaranteed to reach. A member subject to both was the
 * awkward case, and it is no longer a case at all — its link and its chain are
 * two rows of one system.
 *
 * Deltas off the resize-start snapshot rather than nudges to live positions,
 * so repeated pointermove events can't accumulate drift.
 */
export const buildResizeAlignmentDeltas = (
  originalElements: PointerDownState["originalElements"],
  resizedIds: Set<string>,
  elementsMap: ElementsMap,
  /** the gesture, where the caller knows it — a single-element resize. A
   * multi-element one has no handle per member, so its seeds are measured. */
  intent?: ResizeIntent,
): {
  dxById: Map<string, number>;
  dyById: Map<string, number>;
  dwById: Map<string, number>;
  dhById: Map<string, number>;
  /** everything the solve placed, held-still ones included, per axis —
   * the maps above leave the zeros out (see `settleAcrossGroups`) */
  covered: { x: Set<string>; y: Set<string> };
} => {
  // Position and size rather than the pair of edges the solve works in:
  // a translation is then still a lone entry in `dxById`, which is what
  // every reader of these maps already understands, and only the ones
  // that care about an element's far edge need consult the size.
  const dxById = new Map<string, number>();
  const dyById = new Map<string, number>();
  const dwById = new Map<string, number>();
  const dhById = new Map<string, number>();
  const covered = { x: new Set<string>(), y: new Set<string>() };
  const [soleDriver] = [...resizedIds];
  const opts = {
    soleUnrotatedDriver:
      resizedIds.size === 1 && (elementsMap.get(soleDriver)?.angle ?? 0) === 0,
  };

  for (const axis of ["x", "y"] as const) {
    const seeds = intent
      ? intendedResizeSeeds(
          axis,
          originalElements,
          resizedIds,
          elementsMap,
          intent,
        )
      : geometricResizeSeeds(axis, originalElements, resizedIds, elementsMap);
    if (seeds.size === 0) {
      continue;
    }
    const response = solveAlignmentResponse(
      alignmentDriverFromEdgeDeltas(seeds),
      axis,
      elementsMap,
    );
    if (!response.feasible) {
      // The size change was refused up front, so there is nothing to carry.
      // Reaching here at all means the clamp let a gesture through that the
      // solve then couldn't answer, which is a bug rather than a state to
      // paper over — but writing a partial answer would break an alignment,
      // and holding still doesn't.
      continue;
    }
    // Evaluated at 1, since the seeds *are* the measurements.
    const deltas = applyAlignmentResponse(response, [1]);
    const positionById = axis === "x" ? dxById : dyById;
    const sizeById = axis === "x" ? dwById : dhById;
    for (const [id, delta] of deltas) {
      if (resizedIds.has(id) && !movedItsHeldEdge(id, delta, seeds, opts)) {
        // The driver is already where the pointer put it. The exception is
        // the edge the handle holds: the solve may let it go where holding
        // it would have refused the gesture (an element centred on an anchor
        // resizes symmetrically instead), and then the driver's own geometry
        // is the solve's answer rather than the pointer's.
        continue;
      }
      covered[axis].add(id);
      if (delta.min === 0 && delta.max === 0) {
        continue;
      }
      positionById.set(id, delta.min);
      if (delta.max !== delta.min) {
        sizeById.set(id, delta.max - delta.min);
      }
    }
  }

  return { dxById, dyById, dwById, dhById, covered };
};

/**
 * Write the accumulated deltas to the scene, each element placed relative
 * to its resize-start geometry.
 *
 * Size is written every time, from the start size plus whatever delta there
 * is, so a partner stretched on an earlier frame gets its size back once the
 * answer is a plain move again.
 *
 * A partner that only moved carries its label along, as it always has. A
 * partner whose box is changing — stretched now, or stretched on an earlier
 * frame and returning — is a container whose box changed under it, so its
 * label is refitted the same way a directly resized one would be; that is
 * also what lets a label shrunk on the way out grow back. See the bound-text
 * notes in `CLAUDE.md`.
 */
export const applyAlignmentDeltas = (
  originalElements: PointerDownState["originalElements"],
  dxById: ReadonlyMap<string, number>,
  dyById: ReadonlyMap<string, number>,
  dwById: ReadonlyMap<string, number>,
  dhById: ReadonlyMap<string, number>,
  scene: Scene,
) => {
  const elementsMap = scene.getNonDeletedElementsMap();
  const changedIds = new Set<string>([
    ...dxById.keys(),
    ...dyById.keys(),
    ...dwById.keys(),
    ...dhById.keys(),
  ]);
  for (const id of changedIds) {
    const partner = elementsMap.get(id);
    if (!partner) {
      continue;
    }
    const dx = dxById.get(id) ?? 0;
    const dy = dyById.get(id) ?? 0;
    const dw = dwById.get(id) ?? 0;
    const dh = dhById.get(id) ?? 0;
    const original = originalElements.get(id) ?? partner;
    // Per axis, because an axis with no answer is one this solve has nothing
    // to say about — not one whose geometry should go back to where the
    // gesture started. The driver is the case that makes the difference: a
    // corner resize writes both axes itself, and a correction on one of them
    // must not undo the other.
    const onX = dxById.has(id) || dwById.has(id);
    const onY = dyById.has(id) || dhById.has(id);
    const width = Math.max(1, original.width + dw);
    const height = Math.max(1, original.height + dh);
    const resized =
      (onX && (dw !== 0 || width !== partner.width)) ||
      (onY && (dh !== 0 || height !== partner.height));

    scene.mutateElement(partner, {
      ...(onX ? { x: original.x + dx, width } : {}),
      ...(onY ? { y: original.y + dy, height } : {}),
    });

    const boundText = getBoundTextElement(partner, elementsMap);
    if (boundText) {
      if (resized) {
        handleBindTextResize(partner, scene, false);
      } else {
        // the container's label rides along — see `dragAlignedElements`,
        // and per axis for the same reason its container is
        const originalText = originalElements.get(boundText.id) ?? boundText;
        scene.mutateElement(boundText, {
          ...(onX ? { x: originalText.x + dx } : {}),
          ...(onY ? { y: originalText.y + dy } : {}),
        });
      }
    }
    updateBoundElements(partner, scene);
  }
};

/**
 * The whole alignment response to a resize: solve, spread across groups, write
 * once.
 *
 * Groups are not constraints — they are a post-pass over whatever the solve
 * placed, so a member it moved carries its siblings and the arrangement the
 * user grouped survives the constraint that moved it. Positions only: a
 * sibling of a member that *stretched* travels by that member's leading edge,
 * which is as near as anything rigid can get to an answer when the group's own
 * extent has changed.
 */
export const propagateAlignmentsAfterResize = (
  originalElements: PointerDownState["originalElements"],
  resizedIds: Set<string>,
  scene: Scene,
  intent?: ResizeIntent,
) => {
  const elementsMap = scene.getNonDeletedElementsMap();
  const { dxById, dyById, dwById, dhById, covered } =
    buildResizeAlignmentDeltas(
      originalElements,
      resizedIds,
      elementsMap,
      intent,
    );
  const groupMembers = getGroupMembers(elementsMap);
  const skip = (id: string) =>
    resizedIds.has(id) || isAlignmentAnchor(elementsMap.get(id));
  settleAcrossGroups(dxById, covered.x, groupMembers, skip);
  settleAcrossGroups(dyById, covered.y, groupMembers, skip);
  applyAlignmentDeltas(
    originalElements,
    dxById,
    dyById,
    dwById,
    dhById,
    scene,
  );
};
