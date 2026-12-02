import {
  clamp,
  rangeInclusive,
  rangeIntersection,
  rangesOverlap,
} from "@excalidraw/math";

import { getElementBounds } from "./bounds";
import { MIN_ALIGNED_SIZE, isAlignable } from "./alignment";
import {
  alignmentDragDriver,
  alignmentDriverFromEdgeDeltas,
  applyAlignmentResponse,
  solveAlignmentResponse,
} from "./alignmentSolve";
import { newElementWith } from "./mutateElement";
import { getMinExtentForBoundText } from "./textElement";

import type { Bounds } from "@excalidraw/common";
import type { InclusiveRange } from "@excalidraw/math";

import type {
  ElementGapAlignment,
  ElementsMap,
  ExcalidrawElement,
  NonDeletedExcalidrawElement,
} from "./types";

/**
 * VERSION-LOG: hard *gap* alignment — the equal-spacing counterpart of
 * `alignment.ts`.
 *
 * Excalidraw's snapping already surfaces equal gaps while you drag: line
 * three elements up with matching spaces between them and it offers to
 * hold that spacing. Like every other snap it is forgotten the moment you
 * release. This module persists that relationship, so the spacing
 * survives later moves and resizes.
 *
 * WHY A SEPARATE FILE FROM `alignment.ts`
 *
 * An edge alignment is a *binary* relation — `A.edge === B.edge` — which
 * is why `ElementAlignment` is a link from one element to a partner. An
 * equal gap is *ternary*: three elements ordered along an axis with
 * `gap(a,b) === gap(b,c)`. Neither the storage shape nor the detection
 * loop carries over, so they live apart and share only the predicates
 * (`isAlignable`, `isAlignmentAnchor`) and, later, the propagators'
 * per-axis component walk.
 *
 * THE INVARIANT
 *
 *   gap(a,b) === gap(b,c)
 *     ⟺  b.min - a.max === c.min - b.max
 *     ⟺  b.min + b.max === a.max + c.min
 *     ⟺  b.center === (a.max + c.min) / 2
 *
 * "the middle element is centred in the span between its neighbours".
 * One equation per triple per axis. Detection reads it as two equal
 * lengths (which is what the user sees); the propagators solve the
 * centred form (which is what's easy to restore).
 *
 * NOTE ON LAYERING: `packages/element` cannot import `snapping.ts` (a
 * `packages/excalidraw` module), so upstream's `getVisibleGaps` is not
 * reusable here and gap enumeration is reimplemented below. Same wall
 * that already keeps hard alignment and snapping in separate files.
 */

type Axis = "x" | "y";

/** Gap lengths within this many units of each other count as equal. */
const GAP_EPSILON = 1;

/**
 * Ceiling on enumerated gaps per axis. Enumeration is O(n²) in the
 * scene's alignable elements and runs on demand (render + hit-test), so
 * a pathological scene gets truncated rather than janky. Mirrors
 * upstream's `VISIBLE_GAPS_LIMIT_PER_AXIS`.
 */
const GAP_LIMIT_PER_AXIS = 2000;

/** The empty space between two elements, on one axis. */
type Gap = {
  startId: string;
  endId: string;
  /** where the gap begins: the start element's far edge */
  from: number;
  /** where it ends: the end element's near edge */
  to: number;
  length: number;
  /** the two elements' shared extent on the *perpendicular* axis */
  overlap: InclusiveRange;
};

const axisRange = (bounds: Bounds, axis: Axis): InclusiveRange =>
  axis === "x"
    ? rangeInclusive(bounds[0], bounds[2])
    : rangeInclusive(bounds[1], bounds[3]);

const perpendicular = (axis: Axis): Axis => (axis === "x" ? "y" : "x");

/**
 * Every gap on one axis between the given elements, plus indexes by
 * which element sits on each side. A pair only counts when the two
 * elements overlap on the perpendicular axis — otherwise the "gap"
 * spans empty space the user would never read as spacing. Same rule
 * upstream's snapping uses.
 */
const enumerateGaps = (
  elements: readonly ExcalidrawElement[],
  elementsMap: ElementsMap,
  axis: Axis,
): { gapsFrom: Map<string, Gap[]>; gapsTo: Map<string, Gap[]> } => {
  const perp = perpendicular(axis);
  const boxes = elements.map((element) => ({
    id: element.id,
    along: axisRange(getElementBounds(element, elementsMap), axis),
    across: axisRange(getElementBounds(element, elementsMap), perp),
  }));
  boxes.sort((a, b) => a.along[0] - b.along[0]);

  const gapsFrom = new Map<string, Gap[]>();
  const gapsTo = new Map<string, Gap[]>();
  const push = (map: Map<string, Gap[]>, key: string, gap: Gap) => {
    const list = map.get(key);
    if (list) {
      list.push(gap);
    } else {
      map.set(key, [gap]);
    }
  };

  let count = 0;
  outer: for (let i = 0; i < boxes.length; i++) {
    for (let j = i + 1; j < boxes.length; j++) {
      if (++count > GAP_LIMIT_PER_AXIS) {
        break outer;
      }
      const start = boxes[i];
      const end = boxes[j];
      if (start.along[1] >= end.along[0]) {
        // touching or overlapping — no gap to speak of
        continue;
      }
      const overlap = rangeIntersection(start.across, end.across);
      if (!overlap || !rangesOverlap(start.across, end.across)) {
        continue;
      }
      const gap: Gap = {
        startId: start.id,
        endId: end.id,
        from: start.along[1],
        to: end.along[0],
        length: end.along[0] - start.along[1],
        overlap,
      };
      push(gapsFrom, gap.startId, gap);
      push(gapsTo, gap.endId, gap);
    }
  }

  return { gapsFrom, gapsTo };
};

/**
 * Where one gap of a guide sits along the guide's axis. The
 * perpendicular coordinate is `GapAlignmentGuide.across`, shared by every
 * gap of the chain.
 *
 * `to` may be *less* than `from`: a hard chain whose members have been
 * pushed past each other has negative gaps, which is a perfectly valid
 * state of the constraint (they are still all equal) and one the
 * propagators will reach the moment an end element is dragged far
 * enough. Consumers should treat the pair as an interval, not a
 * direction.
 */
export type GapSpan = {
  from: number;
  to: number;
};

/**
 * One equal-gap relationship to surface for the current selection.
 * `hard` ones are the persisted `gapAlignments`; soft ones are live
 * equalities detected on the fly that the user can promote by clicking
 * a padlock — the same hard/soft split `AlignmentGuide` uses.
 */
export type GapAlignmentGuide = {
  axis: Axis;
  /** the chain, ordered along `axis`; at least 3 long */
  ids: readonly string[];
  hard: boolean;
  /** the gaps being held equal — one per adjacent pair, in `ids` order */
  gaps: readonly GapSpan[];
  /**
   * The perpendicular coordinate every gap is drawn at: the centre of
   * what *all* the members share on that axis.
   *
   * One coordinate, not one per gap. The gaps are parts of a single
   * measurement and have to sit on a single line to read as one — and
   * this is where upstream puts the transient gap snap line during a
   * drag (`createGapSnapLines` intersects the outer pair's overlap with
   * the dragged element's range), so the hard guide lands exactly where
   * the soft one that offered it did.
   */
  across: number;
};

const guideKey = (axis: Axis, ids: readonly string[]): string =>
  `${axis}:${ids.join("|")}`;

/**
 * The gaps of a chain, measured from the elements' current bounds — one
 * per adjacent pair. Returns null only when a member has been deleted,
 * or the chain is too short to have two gaps to hold equal.
 *
 * The measurement is signed and unconditional: whatever the elements are
 * currently doing, the stored order still names the same spans, and
 * equal negative spans satisfy the constraint exactly as equal positive
 * ones do. Requiring positive gaps here would blank the guide the moment
 * a chain was squeezed shut — precisely when the user most needs to see
 * that the relationship is still there — even though the propagators are
 * still holding it.
 */
const measureChain = (
  ids: readonly string[],
  axis: Axis,
  elementsMap: ElementsMap,
): { gaps: readonly GapSpan[]; across: number } | null => {
  if (ids.length < 3) {
    return null;
  }
  const perp = perpendicular(axis);
  const boxes: { along: InclusiveRange; across: InclusiveRange }[] = [];
  for (const id of ids) {
    const element = elementsMap.get(id);
    if (!element || element.isDeleted) {
      return null;
    }
    const bounds = getElementBounds(element, elementsMap);
    boxes.push({
      along: axisRange(bounds, axis),
      across: axisRange(bounds, perp),
    });
  }

  const gaps: GapSpan[] = [];
  for (let i = 0; i < boxes.length - 1; i++) {
    gaps.push({ from: boxes[i].along[1], to: boxes[i + 1].along[0] });
  }

  // The centre of what every member shares on the perpendicular axis,
  // written as bounds rather than as a set so it survives the band
  // closing. Only each *pair* is required to overlap, so the shared band
  // can be empty — and for a hard chain, dragged far enough, even the
  // pairs can separate.
  //
  // `lo` and `hi` are each a max/min of continuous functions of
  // position, so their midpoint is continuous whether or not lo <= hi:
  // at the instant the band closes lo === hi, and the midpoint is
  // exactly that last shared point. Testing for emptiness and falling
  // back elsewhere is what would make the guide jump mid-drag, so we
  // don't test — past closure the midpoint just keeps drifting between
  // the members.
  const lo = Math.max(...boxes.map((box) => box.across[0]));
  const hi = Math.min(...boxes.map((box) => box.across[1]));
  // Held inside the median member, so a wide separation can't leave the
  // guide floating in empty space. A no-op while the band exists (it is
  // a subrange of every member), so this costs nothing in the ordinary
  // case and only bounds the drift after.
  const median = boxes[Math.floor(boxes.length / 2)].across;
  const across = clamp((lo + hi) / 2, median[0], median[1]);

  return { gaps, across };
};

/**
 * Every equal-gap line to draw for the current selection: the persisted
 * hard chains, plus every *other* live equal-gap chain involving a
 * selected element, as a soft convertible guide.
 *
 * Only chains containing a selected element are enumerated — a scene's
 * full set of equal gaps is both enormous and meaningless without a
 * subject. A selected element can occupy any position in a chain, so a
 * triple is sought around it in all three roles and then grown outward.
 *
 * Soft chains are reported **maximal**: four evenly spaced elements
 * surface as one four-member guide rather than as the two overlapping
 * triples inside it, which is both what the arrangement looks like and
 * what the user would want a padlock to pin. `hardOnly` stops at the
 * persisted chains.
 */
export const getGapAlignmentGuides = (
  selected: readonly NonDeletedExcalidrawElement[],
  elementsMap: ElementsMap,
  hardOnly = false,
): GapAlignmentGuide[] => {
  const guides: GapAlignmentGuide[] = [];
  const seen = new Set<string>();

  const add = (axis: Axis, ids: readonly string[], hard: boolean) => {
    const key = guideKey(axis, ids);
    if (seen.has(key)) {
      return;
    }
    const measured = measureChain(ids, axis, elementsMap);
    if (!measured) {
      return;
    }
    seen.add(key);
    guides.push({ axis, ids, hard, ...measured });
  };

  // Hard links first, so a hard chain is never re-emitted as soft.
  for (const element of selected) {
    for (const link of element.gapAlignments ?? []) {
      add(link.axis, link.ids, true);
    }
  }
  if (hardOnly) {
    return guides;
  }

  const candidates: ExcalidrawElement[] = [];
  for (const element of elementsMap.values()) {
    if (!element.isDeleted && isAlignable(element)) {
      candidates.push(element);
    }
  }
  const selectedIds = new Set(
    selected.filter(isAlignable).map((element) => element.id),
  );
  if (selectedIds.size === 0) {
    return guides;
  }

  const equal = (a: number, b: number) => Math.abs(a - b) <= GAP_EPSILON;

  for (const axis of ["x", "y"] as const) {
    const { gapsFrom, gapsTo } = enumerateGaps(candidates, elementsMap, axis);

    /**
     * Grow a seed triple into the longest run of the same gap in both
     * directions, then emit it.
     *
     * Only the maximal run is emitted, so the sub-chains inside it never
     * reach `add` and can't clutter the canvas with nested guides. Where
     * several elements could continue the run (two shapes starting at
     * the same coordinate, overlapping the chain perpendicular), the
     * first is taken — `enumerateGaps` builds its lists in axis order,
     * so the choice is at least stable from frame to frame.
     *
     * Termination is structural: a gap only ever runs from a lower
     * coordinate to a higher one, so each step moves strictly along the
     * axis and can't revisit a member.
     */
    const addMaximalChain = (seed: readonly string[], length: number) => {
      const ids = [...seed];
      const taken = new Set(ids);

      for (;;) {
        const next = (gapsFrom.get(ids[ids.length - 1]) ?? []).find(
          (gap) => equal(gap.length, length) && !taken.has(gap.endId),
        );
        if (!next) {
          break;
        }
        ids.push(next.endId);
        taken.add(next.endId);
      }
      for (;;) {
        const previous = (gapsTo.get(ids[0]) ?? []).find(
          (gap) => equal(gap.length, length) && !taken.has(gap.startId),
        );
        if (!previous) {
          break;
        }
        ids.unshift(previous.startId);
        taken.add(previous.startId);
      }

      add(axis, ids, false);
    };

    for (const id of selectedIds) {
      const before = gapsTo.get(id) ?? [];
      const after = gapsFrom.get(id) ?? [];

      // selected element is the middle: a — [id] — c
      for (const left of before) {
        for (const right of after) {
          if (equal(left.length, right.length)) {
            addMaximalChain([left.startId, id, right.endId], left.length);
          }
        }
      }

      // selected element is first: [id] — b — c
      for (const first of after) {
        for (const second of gapsFrom.get(first.endId) ?? []) {
          if (equal(first.length, second.length)) {
            addMaximalChain([id, first.endId, second.endId], first.length);
          }
        }
      }

      // selected element is last: a — b — [id]
      for (const second of before) {
        for (const first of gapsTo.get(second.startId) ?? []) {
          if (equal(first.length, second.length)) {
            addMaximalChain(
              [first.startId, second.startId, id],
              second.length,
            );
          }
        }
      }
    }
  }

  // A soft chain may run through gaps that are already hard-linked —
  // the arrangement where locking it would extend the existing chain.
  // That hard link has to be surfaced even though no *selected* element
  // belongs to it, or the run it holds would be reported as unlocked:
  // the renderer only suppresses a soft span where it can see a hard
  // guide covering the same gap, and the padlocked badges the user
  // should see come from that guide.
  //
  // Only when the soft chain covers it as a contiguous run, though —
  // the same test `lockGapAlignment` uses to decide what it absorbs. A
  // hard chain that merely shares elements with the selection's soft
  // chain holds different gaps, is none of the selection's business, and
  // would be drawn as an unrelated second constraint.
  const soft = guides.filter((guide) => !guide.hard);
  for (const link of collectHardChains(elementsMap)) {
    if (
      soft.some(
        (guide) =>
          guide.axis === link.axis && isContiguousRun(guide.ids, link.ids),
      )
    ) {
      add(link.axis, link.ids, true);
    }
  }

  return guides;
};

const sameChain = (
  link: ElementGapAlignment,
  axis: Axis,
  ids: readonly string[],
): boolean =>
  link.axis === axis &&
  link.ids.length === ids.length &&
  link.ids.every((id, index) => id === ids[index]);

/**
 * Order a set of members along `axis` and check they form one chain —
 * every consecutive gap equal. Returns the ordered ids, or null if the
 * members don't describe a single evenly spaced run (which is what
 * stops two chains of different spacing from being merged just because
 * they touch).
 */
const asOneChain = (
  ids: readonly string[],
  axis: Axis,
  elementsMap: ElementsMap,
): string[] | null => {
  const ranges = new Map<string, InclusiveRange>();
  for (const id of ids) {
    const element = elementsMap.get(id);
    if (!element || element.isDeleted) {
      return null;
    }
    ranges.set(id, axisRange(getElementBounds(element, elementsMap), axis));
  }
  const ordered = [...ids].sort(
    (a, b) => ranges.get(a)![0] - ranges.get(b)![0],
  );

  let first: number | null = null;
  for (let i = 0; i < ordered.length - 1; i++) {
    const gap = ranges.get(ordered[i + 1])![0] - ranges.get(ordered[i])![1];
    if (first === null) {
      first = gap;
    } else if (Math.abs(gap - first) > GAP_EPSILON) {
      return null;
    }
  }
  return ordered;
};

/** Whether `part` appears as a consecutive slice of `chain` — i.e. the
 * chain holds every gap the part holds. */
const isContiguousRun = (
  chain: readonly string[],
  part: readonly string[],
): boolean => {
  for (let i = 0; i + part.length <= chain.length; i++) {
    if (part.every((id, offset) => chain[i + offset] === id)) {
      return true;
    }
  }
  return false;
};

/**
 * Promote a soft equal-gap guide to a hard one (the padlock). The same
 * record is written to every member — there is no reciprocal form to
 * derive, unlike an edge link.
 *
 * Locking a chain that continues one already locked **merges** them
 * rather than adding a second link: A—B—C plus C—D—E becomes A—B—C—D—E.
 * Two links over the same run would otherwise both be enforced, both be
 * drawn, and have to be unlocked separately, while describing one
 * arrangement. A candidate is absorbed only if it shares a member and
 * the union is still a single evenly spaced run, so two groups that
 * merely touch — or that are spaced differently — stay apart.
 *
 * The search repeats to a fixed point because one new chain can bridge
 * two existing ones that had nothing in common until now.
 */
export const lockGapAlignment = (
  guide: GapAlignmentGuide,
  elementsMap: ElementsMap,
): Map<string, ExcalidrawElement> => {
  const candidates = collectHardChains(elementsMap).filter(
    (link) => link.axis === guide.axis,
  );

  let ids: readonly string[] = guide.ids;
  const tried = new Set<string>();
  for (;;) {
    const members = new Set(ids);
    const candidate = candidates.find(
      (link) =>
        !tried.has(guideKey(link.axis, link.ids)) &&
        link.ids.some((id) => members.has(id)),
    );
    if (!candidate) {
      break;
    }
    tried.add(guideKey(candidate.axis, candidate.ids));
    const merged = asOneChain(
      [...new Set([...ids, ...candidate.ids])],
      guide.axis,
      elementsMap,
    );
    if (merged) {
      ids = merged;
    }
  }

  // Which existing links the new one replaces: those whose members are a
  // *contiguous run* of it, so the new chain holds every gap they held.
  // Sharing members isn't enough — a chain through every other element
  // covers different gaps and is a constraint of its own, which locking
  // this one must not quietly delete. Because a run's members are all in
  // the new chain, no element is left holding a link to something the
  // chain no longer mentions.
  const link: ElementGapAlignment = { axis: guide.axis, ids };
  const replaced = (l: ElementGapAlignment) =>
    l.axis === guide.axis && isContiguousRun(ids, l.ids);

  const updated = new Map<string, ExcalidrawElement>();
  for (const id of ids) {
    const element = elementsMap.get(id);
    if (!element) {
      // a chain is all-or-nothing: if any member is gone, lock nothing
      return new Map();
    }
    const existing = element.gapAlignments ?? [];
    if (existing.some((l) => sameChain(l, guide.axis, ids))) {
      continue;
    }
    updated.set(
      id,
      newElementWith(element, {
        gapAlignments: [...existing.filter((l) => !replaced(l)), link],
      }),
    );
  }
  return updated;
};

/**
 * Demote a hard equal-gap link back to soft: drop the whole chain from
 * every member, whichever of its badges was clicked.
 *
 * All of it, not just the clicked gap. Splitting reads as a fiddly
 * partial edit of something the user thinks of as one arrangement, and
 * an equal-gap chain is one assertion however many gaps it spans. The
 * elements stay equally spaced, so `getGapAlignmentGuides` re-surfaces
 * the whole thing as a soft guide immediately.
 */
export const unlockGapAlignment = (
  guide: GapAlignmentGuide,
  elementsMap: ElementsMap,
): Map<string, ExcalidrawElement> => {
  const updated = new Map<string, ExcalidrawElement>();
  for (const id of guide.ids) {
    const element = elementsMap.get(id);
    if (!element?.gapAlignments?.length) {
      continue;
    }
    const kept = element.gapAlignments.filter(
      (l) => !sameChain(l, guide.axis, guide.ids),
    );
    if (kept.length !== element.gapAlignments.length) {
      updated.set(id, newElementWith(element, { gapAlignments: kept }));
    }
  }
  return updated;
};

/**
 * Limit a drag offset so that nothing it moves closes past zero: no hard gap
 * alignment pushed through contact, and no element squashed away.
 *
 * Past zero a chain's members swap places, and the constraint stops describing
 * anything the user can see: the equation is still satisfied — measured in the
 * stored order the gaps are equal and negative — but the *visible* spacing in
 * the new order is `−gap − w(outer) − w(middle)` on each side, which is only
 * equal again when the two outer elements happen to be the same width. So for
 * most chains, crossing silently turns "equally spaced" into a relationship
 * that no longer looks like one, and cannot be restored by dragging back
 * without a jump.
 *
 * An element's own extent is now bounded for the same reason and in the same
 * pass. A drag can change a partner's size — that is the whole point of
 * solving rather than propagating — and a partner squeezed through zero width
 * has its edges the wrong way round, so every link naming one of them starts
 * reading the other.
 *
 * Stopping at contact avoids both, and gives the drag an honest feel: the
 * arrangement closes up, then holds. Clamping rather than refusing is the
 * deliberate choice — the user gets as much of the gesture as is possible
 * instead of none of it.
 *
 * Every quantity here is affine in the drag offset `t`, because the response
 * is linear in it:
 *
 *     gap(t)    = gap(0)    + (δmin(far) − δmax(near))·t
 *     extent(t) = extent(0) + (δmax − δmin)·t
 *
 * so each contributes one bound on `t` and the answer is the tightest interval
 * around 0. Anything *already* past zero — from a scene built before these
 * rules, say — contributes nothing, so an existing crossing is left alone
 * rather than trapping the drag.
 */
/**
 * What stopped a gesture short of where the pointer asked for: a gap that
 * reached contact, or an element the solve was stretching that reached its
 * minimum extent.
 *
 * The clamps have always known this — the tightest bound wins and the rest
 * are discarded — and have always thrown it away. Reported so the same cue
 * that says which alignments refuse a gesture can say which one it is
 * resting against.
 */
export type ClampBlame =
  | {
      readonly kind: "gap";
      readonly axis: Axis;
      readonly ids: readonly string[];
      /** which gap of the chain: the one between `ids[at]` and `ids[at + 1]` */
      readonly at: number;
    }
  | { readonly kind: "extent"; readonly axis: Axis; readonly elementId: string };

/** Per axis, what a gesture is resting against, where it is resting against
 * anything. */
export type ClampBlames = {
  readonly x: ClampBlame | null;
  readonly y: ClampBlame | null;
};

export const NO_CLAMP_BLAME: ClampBlames = { x: null, y: null };

/** How close to a bound counts as resting on it, in scene units. Far above
 * float error, far below anything visible. */
const CLAMP_BLAME_EPSILON = 1e-6;

/** Identity for comparing blame across frames: each clamp builds a fresh one. */
export const clampBlameKey = (blame: ClampBlame | null): string =>
  !blame
    ? ""
    : blame.kind === "gap"
    ? `gap:${blame.axis}:${blame.ids.join(",")}:${blame.at}`
    : `extent:${blame.axis}:${blame.elementId}`;

/** One axis of a gesture, clamped. */
type ClampedAxis = {
  readonly value: number;
  readonly blame: ClampBlame | null;
  /** how much wider or taller the clamped gesture makes an element */
  readonly stretchOf: (id: string) => number;
};

/**
 * Clamp x, then y, with every label still fitting its container afterwards.
 *
 * A label wraps, so how narrow its container may get depends on how tall it
 * is, and the other way round. x goes first and takes a container to be as
 * tall as it is now, or as tall as the gesture would make it if that is
 * taller; y then goes by the width x ended at.
 *
 * `clampAxis` is handed how much an element stretches along the other axis,
 * or null to leave labels out of it.
 */
const clampBothAxes = (
  clampAxis: (
    axis: Axis,
    crossStretchOf: ((id: string) => number) | null,
  ) => ClampedAxis,
): { x: ClampedAxis; y: ClampedAxis } => {
  // only asked for if there is a label to fit
  let unfittedY: ClampedAxis | null = null;
  const x = clampAxis("x", (id) => {
    unfittedY = unfittedY ?? clampAxis("y", null);
    return Math.max(0, unfittedY.stretchOf(id));
  });
  return { x, y: clampAxis("y", x.stretchOf) };
};

/** The smallest a gesture may make `element`, which is `extent` long as it
 * begins: what its label needs, or `minimum` if that is more. */
const minExtentOf = (
  element: ExcalidrawElement,
  axis: Axis,
  extent: number,
  minimum: number,
  crossStretchOf: ((id: string) => number) | null,
  elementsMap: ElementsMap,
): number => {
  if (!crossStretchOf || !element.boundElements?.length) {
    return minimum;
  }
  const needed = getMinExtentForBoundText(
    element,
    axis,
    (axis === "x" ? element.height : element.width) +
      crossStretchOf(element.id),
    elementsMap,
  );
  // An extent read off the bounds can come out a hair below the element's
  // own, and one already below its minimum isn't held to it.
  return Math.max(minimum, Math.min(needed, extent));
};

export const clampDragToGapAlignments = (
  directlyMovedIds: ReadonlySet<string>,
  offset: { x: number; y: number },
  originalElements: ReadonlyMap<string, ExcalidrawElement>,
  elementsMap: ElementsMap,
): {
  x: number;
  y: number;
  /** what each axis was stopped by, where it was stopped at all */
  blame: ClampBlames;
} => {
  const clampAxis = (
    axis: Axis,
    crossStretchOf: ((id: string) => number) | null,
  ): ClampedAxis => {
    const t = offset[axis];
    if (t === 0) {
      return { value: t, blame: null, stretchOf: () => 0 };
    }
    const response = solveAlignmentResponse(
      alignmentDragDriver(directlyMovedIds),
      axis,
      elementsMap,
    );
    let lo = -Infinity;
    let hi = Infinity;
    let loBlame: ClampBlame | null = null;
    let hiBlame: ClampBlame | null = null;

    /** Hold `value(t) = value + slope·t` at or above zero. */
    const keepNonNegative = (
      value: number,
      slope: number,
      blame: ClampBlame,
    ) => {
      if (slope === 0 || value < 0) {
        return;
      }
      const contact = -value / slope;
      if (slope < 0) {
        if (contact < hi) {
          hi = contact;
          hiBlame = blame;
        }
      } else if (contact > lo) {
        lo = contact;
        loBlame = blame;
      }
    };

    const NO_MOVEMENT = { min: 0, max: 0 };
    const deltaOf = (id: string) =>
      response.byElement.get(id)?.[0] ?? NO_MOVEMENT;

    const rangeOf = (id: string): InclusiveRange | null => {
      const element = originalElements.get(id) ?? elementsMap.get(id);
      return element
        ? axisRange(getElementBounds(element, elementsMap), axis)
        : null;
    };

    for (const link of collectHardChains(elementsMap)) {
      if (link.axis !== axis) {
        continue;
      }
      const ranges = link.ids.map(rangeOf);
      if (ranges.some((range) => range == null)) {
        continue;
      }
      const spans = ranges as InclusiveRange[];

      // one bound per gap, over every adjacent pair in the chain. The gap runs
      // from one element's far edge to the next one's near edge, so those are
      // the two edges whose travel decides it — not the elements' positions,
      // which are the same number only while nothing changes size.
      for (let i = 0; i < spans.length - 1; i++) {
        keepNonNegative(
          spans[i + 1][0] - spans[i][1],
          deltaOf(link.ids[i + 1]).min - deltaOf(link.ids[i]).max,
          { kind: "gap", axis, ids: link.ids, at: i },
        );
      }
    }

    for (const [id, perDof] of response.byElement) {
      const { min, max } = perDof[0];
      if (min === max) {
        continue;
      }
      const element = originalElements.get(id) ?? elementsMap.get(id);
      const range = rangeOf(id);
      if (element && range) {
        const extent = range[1] - range[0];
        const minExtent = minExtentOf(
          element,
          axis,
          extent,
          MIN_ALIGNED_SIZE,
          crossStretchOf,
          elementsMap,
        );
        keepNonNegative(extent - minExtent, max - min, {
          kind: "extent",
          axis,
          elementId: id,
        });
      }
    }

    // Blamed at the bound as well as past it: snapping clamps the offset
    // before the drag does, so by the time the drag asks, a held gesture
    // arrives sitting on its contact point — give or take the float error
    // of the drag rebuilding the offset from absolute coordinates.
    const value = Math.min(Math.max(t, lo), hi);
    return {
      value,
      blame:
        t >= hi - CLAMP_BLAME_EPSILON
          ? hiBlame
          : t <= lo + CLAMP_BLAME_EPSILON
          ? loBlame
          : null,
      stretchOf: (id) => {
        const { min, max } = deltaOf(id);
        return (max - min) * value;
      },
    };
  };

  const { x, y } = clampBothAxes(clampAxis);
  return { x: x.value, y: y.value, blame: { x: x.blame, y: y.blame } };
};

/**
 * Cap a proposed size at the point something it moves would close past zero:
 * a hard gap alignment pushed through contact, or a partner squashed away.
 *
 * The resize counterpart of {@link clampDragToGapAlignments}, refused for the
 * same reasons and now computed the same way. Past contact a chain's members
 * reorder and "equally spaced" stops meaning what it looks like; past zero
 * width a partner's edges are the wrong way round, so every link naming one of
 * them starts reading the other.
 *
 * The response is linear in the driver's two edges, and the driver's two edges
 * are affine in the proposed length — the handle says which side is held, and
 * resizing from centre holds neither — so every quantity here is affine in the
 * length, and two samples pin each line exactly. At the original length nothing
 * has moved, which makes that sample simply the original gaps and extents.
 *
 * What this replaced is worth naming, because the shape of the bug it could
 * have was specific: the cap used to *reconstruct* the propagation, reproducing
 * the edge pass and then the equal-gap correction at a hypothetical size, and
 * so had to be kept in step with a solve it did not share any code with. It now
 * asks the solve itself, and cannot predict something other than what will
 * happen.
 *
 * Scope, deliberately: single-element resizes of an unrotated driver. A rotated
 * element's axis-aligned box moves on *both* axes as either dimension changes,
 * which breaks the per-axis independence the rest of this assumes; it falls
 * through uncapped rather than capped wrongly. Multi-element resizes derive
 * each member's bounds from a common box scale and are likewise uncapped.
 */
export const clampSizeToAlignments = (
  size: { nextWidth: number; nextHeight: number },
  driver: ExcalidrawElement,
  originalElements: ReadonlyMap<string, ExcalidrawElement>,
  elementsMap: ElementsMap,
  opts: {
    handle: string | false;
    shouldResizeFromCenter: boolean;
    /** the smallest the driver itself may get — `MIN_RESIZE_EXTENT`,
     * which lives with the resize code that imports this */
    minDriverExtent: number;
    /** whether the driver's label is scaled with it, as keeping the aspect
     * ratio does, so that what it needs now says nothing about later */
    scalesDriverLabel: boolean;
  },
): {
  nextWidth: number;
  nextHeight: number;
  /** what each axis was stopped by — see {@link ClampBlame} */
  blame: ClampBlames;
} => {
  const handle = opts.handle;
  if (driver.angle !== 0 || !handle) {
    return { ...size, blame: NO_CLAMP_BLAME };
  }

  const chains = collectHardChains(elementsMap);

  const origRangeOf = (id: string, axis: Axis): InclusiveRange | null => {
    const element = originalElements.get(id) ?? elementsMap.get(id);
    return element
      ? axisRange(getElementBounds(element, elementsMap), axis)
      : null;
  };

  const clampAxis = (
    axis: Axis,
    crossStretchOf: ((id: string) => number) | null,
  ): ClampedAxis => {
    const length = axis === "x" ? size.nextWidth : size.nextHeight;
    const unclamped: ClampedAxis = {
      value: length,
      blame: null,
      stretchOf: () => 0,
    };
    const origDriver = origRangeOf(driver.id, axis);
    if (!origDriver) {
      return unclamped;
    }
    const originalLength = origDriver[1] - origDriver[0];
    if (length === originalLength) {
      return unclamped;
    }

    // How far each of the driver's edges travels per unit the length grows.
    // The same seeds the resize itself is solved from (`intendedResizeSeeds`):
    // the edge the handle holds is 0, which the solve offers rather than
    // imposes, so an element centred on an anchor answers here as it does
    // there — by letting that edge go and resizing about its centre — rather
    // than reading as a refusal and going uncapped.
    const perUnit = opts.shouldResizeFromCenter
      ? // both bounds grow outward, the centre stays put
        { min: -0.5, max: 0.5 }
      : // "nw" / "w" hold the right edge and move the left, and so on
      handle.includes(axis === "x" ? "w" : "n")
      ? { min: -1, max: 0 }
      : { min: 0, max: 1 };
    const response = solveAlignmentResponse(
      alignmentDriverFromEdgeDeltas(new Map([[driver.id, perUnit]])),
      axis,
      elementsMap,
    );
    if (!response.feasible) {
      return unclamped;
    }

    const NO_MOVEMENT = { min: 0, max: 0 };

    const minDriverExtent = minExtentOf(
      originalElements.get(driver.id) ?? driver,
      axis,
      originalLength,
      opts.minDriverExtent,
      opts.scalesDriverLabel ? null : crossStretchOf,
      elementsMap,
    );
    // Only the elements the solve changes the size of: everything else keeps
    // the extent it had.
    const stretched: { id: string; extent: number; minExtent: number }[] = [];
    for (const id of response.stretchers) {
      const element = originalElements.get(id) ?? elementsMap.get(id);
      const range = origRangeOf(id, axis);
      if (element && range) {
        const extent = range[1] - range[0];
        stretched.push({
          id,
          extent,
          minExtent: minExtentOf(
            element,
            axis,
            extent,
            MIN_ALIGNED_SIZE,
            crossStretchOf,
            elementsMap,
          ),
        });
      }
    }

    /**
     * Every quantity that has to stay at or above zero, in a fixed order so
     * the two samples can be matched term by term. `Infinity` stands for one
     * that can't be measured — it never binds, and it is the same at both
     * samples, since what it depends on doesn't vary with the length.
     */
    const marginsAt = (
      at: number,
    ): { value: number; blame: ClampBlame }[] => {
      const deltas = applyAlignmentResponse(response, [at - originalLength]);
      const deltaOf = (id: string) => deltas.get(id) ?? NO_MOVEMENT;
      const margins: { value: number; blame: ClampBlame }[] = [];

      for (const link of chains) {
        if (link.axis !== axis) {
          continue;
        }
        for (let i = 0; i < link.ids.length - 1; i++) {
          const before = origRangeOf(link.ids[i], axis);
          const after = origRangeOf(link.ids[i + 1], axis);
          margins.push({
            value:
              before && after
                ? after[0] +
                  deltaOf(link.ids[i + 1]).min -
                  (before[1] + deltaOf(link.ids[i]).max)
                : Infinity,
            blame: { kind: "gap", axis, ids: link.ids, at: i },
          });
        }
      }

      // The driver's own extent. `clampSizeToMinimumExtent` has already
      // floored the length the pointer asks for, but where the solve lets
      // the held edge go, that edge closes in too and the driver shrinks
      // faster than the length says.
      const driverDelta = deltaOf(driver.id);
      margins.push({
        value:
          originalLength + driverDelta.max - driverDelta.min - minDriverExtent,
        blame: { kind: "extent", axis, elementId: driver.id },
      });

      for (const { id, extent, minExtent } of stretched) {
        const delta = deltaOf(id);
        margins.push({
          value: extent + delta.max - delta.min - minExtent,
          blame: { kind: "extent", axis, elementId: id },
        });
      }
      return margins;
    };

    // Which way a margin runs with the size depends on how the resize reaches
    // it, so the contact point can bound the length from either side. Growing
    // a chain member closes the gaps beside it, and the cap is a maximum;
    // shrinking an element the chain's end is aligned to drags that end
    // inward, and the cap is a minimum.
    const atOriginal = marginsAt(originalLength);
    const atProposed = marginsAt(length);
    let lo = -Infinity;
    let hi = Infinity;
    let loBlame: ClampBlame | null = null;
    let hiBlame: ClampBlame | null = null;

    for (let i = 0; i < atOriginal.length; i++) {
      const start = atOriginal[i].value;
      const proposed = atProposed[i].value;
      if (start < 0 || proposed >= 0) {
        // already past zero before the gesture began, or not crossing now
        continue;
      }
      const slope = (proposed - start) / (length - originalLength);
      if (slope === 0) {
        continue;
      }
      // the length at which this margin reaches exactly zero
      const contact = originalLength - start / slope;
      if (slope < 0) {
        if (contact < hi) {
          hi = contact;
          hiBlame = atOriginal[i].blame;
        }
      } else if (contact > lo) {
        lo = contact;
        loBlame = atOriginal[i].blame;
      }
    }
    // at the bound as well as past it, as the drag clamp does
    const value = clamp(length, lo, hi);
    return {
      value,
      blame:
        length >= hi - CLAMP_BLAME_EPSILON
          ? hiBlame
          : length <= lo + CLAMP_BLAME_EPSILON
          ? loBlame
          : null,
      stretchOf: (id) => {
        const deltas = applyAlignmentResponse(response, [
          value - originalLength,
        ]);
        const { min, max } = deltas.get(id) ?? NO_MOVEMENT;
        return max - min;
      },
    };
  };

  const { x, y } = clampBothAxes(clampAxis);
  return {
    nextWidth: x.value,
    nextHeight: y.value,
    blame: { x: x.blame, y: y.blame },
  };
};

/** Every distinct hard chain in the scene, deduped across the copies it
 * is stored under (one per member). */
const collectHardChains = (
  elementsMap: ElementsMap,
): ElementGapAlignment[] => {
  const byKey = new Map<string, ElementGapAlignment>();
  for (const element of elementsMap.values()) {
    for (const link of element.gapAlignments ?? []) {
      const key = guideKey(link.axis, link.ids);
      if (!byKey.has(key)) {
        byKey.set(key, link);
      }
    }
  }
  return [...byKey.values()];
};

/**
 * Whether one hard equal-gap triple on `axis` already contains all three
 * participants — a dragged selection and the two elements bounding a
 * candidate gap.
 *
 * Each participant arrives as a list of ids because snapping works in
 * maximum groups, whose bounds are the union of several elements; any
 * member matching is enough. Roles aren't checked: if the same three
 * elements are already pinned to equal spacing, none of the arrangements
 * the snapper might offer between them is news.
 *
 * Used by `snapping.ts` to drop transient gap guides that only restate a
 * constraint the scene already holds — the equal-gap counterpart of
 * masking a hard-aligned partner out of the reference snap points.
 */
export const hasHardGapAlignmentAmong = (
  axis: Axis,
  a: readonly string[],
  b: readonly string[],
  c: readonly string[],
  elementsMap: ElementsMap,
): boolean => {
  for (const id of a) {
    for (const link of elementsMap.get(id)?.gapAlignments ?? []) {
      if (
        link.axis === axis &&
        b.some((other) => link.ids.includes(other)) &&
        c.some((other) => link.ids.includes(other))
      ) {
        return true;
      }
    }
  }
  return false;
};

/**
 * Strip every gap link involving any of `elements` — including from the
 * *other* members of those triples, since a triple missing a member is
 * meaningless. The gap-alignment half of the "clear alignments" action.
 */
export const unlockGapAlignments = (
  elements: readonly NonDeletedExcalidrawElement[],
  elementsMap: ElementsMap,
): Map<string, ExcalidrawElement> => {
  const removedIds = new Set(elements.map((el) => el.id));
  const updated = new Map<string, ExcalidrawElement>();

  for (const element of elementsMap.values()) {
    const links = element.gapAlignments;
    if (!links?.length) {
      continue;
    }
    const filtered = links.filter(
      (link) => !link.ids.some((id) => removedIds.has(id)),
    );
    if (filtered.length !== links.length) {
      updated.set(element.id, newElementWith(element, { gapAlignments: filtered }));
    }
  }
  return updated;
};
