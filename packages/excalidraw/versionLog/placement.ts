/**
 * Where a stand-in's new partners have to be for the alignment links it is
 * handed.
 *
 * A reassigned `alignment` op names the stand-in in links that were true of
 * the missing element: its edge sat on its partner's, or it sat in an evenly
 * spaced run. The stand-in stays where its own history put it, so before
 * those links are written its new partners are moved to where they hold
 * (`ALIGNMENT_REASSIGN_PLAN.md`). Two steps:
 *
 * - `getPlacementTarget` works out *where*: per axis, how far each partner's
 *   two edges travel, measured off the stand-in.
 * - `solvePlacement` works out what getting there does to everything coupled
 *   to the partners, with the stand-in held still, and `writePlacement`
 *   writes it.
 */

import {
  alignmentDriverFromEdgeDeltas,
  applyAlignmentResponse,
  canAlignmentStretch,
  getElementBounds,
  getGroupMembers,
  isAlignmentAnchor,
  isBoundToContainer,
  MIN_ALIGNED_SIZE,
  solveAlignmentResponse,
  spreadAcrossGroups,
} from "@excalidraw/element";

import type { ConstraintRef, EdgeDelta } from "@excalidraw/element";
import type {
  AlignmentEdge,
  ElementsMap,
  ExcalidrawElement,
} from "@excalidraw/element/types";

import { alignmentLinkKey, updateElement } from "./applyOps";

import type { Link, LinkMap, SceneSnapshot } from "./applyOps";
import type { LogOperation } from "./types";

type Axis = "x" | "y";
type AlignmentOp = Extract<LogOperation, { kind: "alignment" }>;

export type PlacementTarget =
  | {
      readonly status: "place";
      /** per axis, how far each new partner's edges travel; one already
       * where its links want it travels zero, and has to stay put */
      readonly x: ReadonlyMap<string, EdgeDelta>;
      readonly y: ReadonlyMap<string, EdgeDelta>;
    }
  | {
      readonly status: "refused";
      /** phrased to follow the stand-in's name, as `standInRefusal`'s are */
      readonly reason: string;
    };

/** One requirement on the stand-in's edge displacements on one axis:
 * `a·δmin + b·δmax = c`. */
type Equation = { a: number; b: number; c: number };

/** Float noise in the arithmetic below; anything above it is a real
 * disagreement. */
const EPSILON = 1e-6;

/** How far apart two edges, or a chain's gaps, may be and still count as
 * equal — the tolerance alignment detection locks at. */
export const ALIGNMENT_HOLD_TOLERANCE = 1;

/**
 * An alignment a stand-in was handed but couldn't be placed for, so the
 * replay left it out and kept the rest.
 */
export type DroppedAlignment = {
  readonly standInId: string;
  /** phrased to follow the stand-in's name */
  readonly reason: string;
  readonly what:
    | { readonly kind: "edge"; readonly partnerId: string }
    | { readonly kind: "chain"; readonly ids: readonly string[] }
    /** a link between the missing element and the stand-in itself */
    | { readonly kind: "own-partner" };
};

/**
 * One sentence for a dropped alignment: the bar's account of what the
 * decisions cost (`"applied"`), or the hover's prediction (`"predicted"`).
 */
export const describeDroppedAlignment = (
  dropped: DroppedAlignment,
  nameOfId: (id: string) => string,
  tense: "applied" | "predicted",
): string => {
  const { what } = dropped;
  const thing =
    what.kind === "edge"
      ? `its alignment to ${nameOfId(what.partnerId)}`
      : what.kind === "chain"
      ? `its place in the ${what.ids.map(nameOfId).join("–")} spacing`
      : "that alignment";
  return `${nameOfId(dropped.standInId)} ${dropped.reason}, so ${thing} ${
    tense === "applied" ? "wasn't applied." : "would be dropped"
  }`;
};

const nameOf = (el: ExcalidrawElement) => el.shortId ?? el.type;

/** The equation putting `edge` of an element spanning `range` at `target`. */
const edgeAt = (
  range: readonly [number, number],
  edge: AlignmentEdge,
  target: number,
): Equation =>
  edge === "min"
    ? { a: 1, b: 0, c: target - range[0] }
    : edge === "max"
    ? { a: 0, b: 1, c: target - range[1] }
    : // the centre is the mean of the two edges
      { a: 1, b: 1, c: 2 * target - (range[0] + range[1]) };

export const coordOf = (
  range: readonly [number, number],
  edge: AlignmentEdge,
) =>
  edge === "min"
    ? range[0]
    : edge === "max"
    ? range[1]
    : (range[0] + range[1]) / 2;

/** The links `op` adds to `ownerId`, applied forward: the ones its recorded
 * field gained (see the `alignment` case of `applyOpToScene`). */
const addedLinks = (op: AlignmentOp, ownerId: string): readonly Link[] => {
  const before = new Set(
    ((op.before as LinkMap)[ownerId] ?? []).map(alignmentLinkKey),
  );
  return ((op.after as LinkMap)[ownerId] ?? []).filter(
    (link) => !before.has(alignmentLinkKey(link)),
  );
};

/**
 * How far a candidate's edge may sit from an alignment's line, or a chain's
 * gaps from equal, and it still count as lined up with it — what decides
 * whether it may stand in for a missing element at all. Scene units.
 */
export const STAND_IN_MARGIN = 5;

/** An element can line up by any of its three lines on an axis. */
const EDGES: readonly AlignmentEdge[] = ["min", "center", "max"];

const rangeOn = (
  el: ExcalidrawElement,
  axis: Axis,
  elementsMap: ElementsMap,
): [number, number] => {
  const [minX, minY, maxX, maxY] = getElementBounds(el, elementsMap);
  return axis === "x" ? [minX, maxX] : [minY, maxY];
};

/** The line of `range` within `STAND_IN_MARGIN` of `target`: `preferred` if
 * it is, else the nearest that is, else null. */
const edgeNear = (
  range: readonly [number, number],
  target: number,
  preferred: AlignmentEdge,
): AlignmentEdge | null => {
  const off = (edge: AlignmentEdge) => Math.abs(coordOf(range, edge) - target);
  if (off(preferred) <= STAND_IN_MARGIN) {
    return preferred;
  }
  const nearest = [...EDGES].sort((a, b) => off(a) - off(b))[0];
  return off(nearest) <= STAND_IN_MARGIN ? nearest : null;
};

/**
 * Whether `candidate` lines up, within `STAND_IN_MARGIN`, with any alignment
 * `op` adds that names `missingId`, measured on `elementsMap`: an edge link
 * by any of its three lines on the link's axis, a chain by sitting where the
 * missing element's place keeps the gaps equal. Null when `op` adds no
 * alignment to the missing element that can be measured — every other
 * member of a chain has to be there.
 *
 * Asked of the scene the session shows, the replay's end state, since that
 * is what the user is picking from (`limitToAlignmentFits`).
 */
export const linesUpWithAlignment = (
  op: AlignmentOp,
  missingId: string,
  candidate: ExcalidrawElement,
  elementsMap: ElementsMap,
): boolean | null => {
  const live = (id: string) => {
    const el = elementsMap.get(id);
    return el && !el.isDeleted ? el : null;
  };
  let asked = false;
  const chainsSeen = new Set<string>();
  for (const ownerId of op.elementIds) {
    const owner = live(ownerId);
    if (!owner) {
      continue;
    }
    for (const link of addedLinks(op, ownerId)) {
      if (!("ids" in link)) {
        if (link.elementId !== missingId) {
          continue;
        }
        asked = true;
        const target = coordOf(
          rangeOn(owner, link.axis, elementsMap),
          link.selfEdge,
        );
        // by any of its lines, so which one is asked for first doesn't matter
        if (
          edgeNear(rangeOn(candidate, link.axis, elementsMap), target, "min")
        ) {
          return true;
        }
        continue;
      }
      const key = alignmentLinkKey(link);
      if (chainsSeen.has(key) || !link.ids.includes(missingId)) {
        continue;
      }
      chainsSeen.add(key);
      const others = link.ids.filter((id) => id !== missingId);
      if (!others.every((id) => live(id))) {
        continue;
      }
      asked = true;
      if (others.includes(candidate.id)) {
        // it can't take a second place in the chain
        continue;
      }
      const spans = link.ids.map((id) =>
        rangeOn(id === missingId ? candidate : live(id)!, link.axis, elementsMap),
      );
      const gaps = spans.slice(1).map((span, i) => span[0] - spans[i][1]);
      if (Math.max(...gaps) - Math.min(...gaps) <= STAND_IN_MARGIN) {
        return true;
      }
    }
  }
  return asked ? false : null;
};

/** Names an edge link a stand-in takes over by its other side: the partner,
 * the axis and the partner's edge — the same from either copy of the link. */
export const standInEdgeKey = (
  partnerId: string,
  axis: Axis,
  partnerEdge: AlignmentEdge,
) => `${partnerId}:${axis}:${partnerEdge}`;

/**
 * Which of `standIn`'s lines takes each edge alignment `ops` add to
 * `missingId`: the line within `STAND_IN_MARGIN` of the partner's edge,
 * measured on `elementsMap` — the scene the stand-in is picked from. The
 * recorded edge if it lines up, else the nearest that does; an alignment it
 * lines up with by none is left out, keeping its recorded edge.
 */
export const pickStandInEdges = (
  ops: readonly LogOperation[],
  missingId: string,
  standIn: ExcalidrawElement,
  elementsMap: ElementsMap,
): Record<string, AlignmentEdge> => {
  const edges: Record<string, AlignmentEdge> = {};
  for (const op of ops) {
    if (op.kind !== "alignment" || op.field !== "alignments") {
      continue;
    }
    for (const ownerId of op.elementIds) {
      const owner = elementsMap.get(ownerId);
      if (!owner || owner.isDeleted || ownerId === standIn.id) {
        continue;
      }
      for (const link of addedLinks(op, ownerId)) {
        if ("ids" in link || link.elementId !== missingId) {
          continue;
        }
        const edge = edgeNear(
          rangeOn(standIn, link.axis, elementsMap),
          coordOf(rangeOn(owner, link.axis, elementsMap), link.selfEdge),
          link.otherEdge,
        );
        if (edge) {
          edges[standInEdgeKey(ownerId, link.axis, link.selfEdge)] = edge;
        }
      }
    }
  }
  return edges;
};

/**
 * `op` with each edge link a stand-in takes over moved to the line it was
 * picked for (`pickStandInEdges`): a stand-in chosen for lining up by its
 * middle where the missing element lined up by its top takes a middle
 * alignment. A link with no line recorded keeps its recorded edge, for
 * `placeStandIns` to move partners to.
 */
export const retargetStandInEdges = (
  op: AlignmentOp,
  edgesByStandIn: ReadonlyMap<string, Readonly<Record<string, AlignmentEdge>>>,
): AlignmentOp => {
  if (op.field !== "alignments") {
    return op;
  }
  let changed = false;

  const retarget = (map: LinkMap): LinkMap => {
    const next: Record<string, Link[]> = {};
    for (const [ownerId, links] of Object.entries(map)) {
      const seen = new Set<string>();
      const out: Link[] = [];
      for (const original of links) {
        let link = original;
        if (!("ids" in link)) {
          // the owner's copy: the stand-in's line is the far end
          const theirs = edgesByStandIn.get(link.elementId)?.[
            standInEdgeKey(ownerId, link.axis, link.selfEdge)
          ];
          // the stand-in's own copy: its line is the near end
          const own = edgesByStandIn.get(ownerId)?.[
            standInEdgeKey(link.elementId, link.axis, link.otherEdge)
          ];
          if (theirs && theirs !== link.otherEdge) {
            link = { ...link, otherEdge: theirs };
          } else if (own && own !== link.selfEdge && link.elementId !== ownerId) {
            link = { ...link, selfEdge: own };
          }
        }
        changed ||= link !== original;
        const key = alignmentLinkKey(link);
        if (!seen.has(key)) {
          seen.add(key);
          out.push(link);
        }
      }
      next[ownerId] = out;
    }
    return next;
  };

  const before = retarget(op.before as LinkMap);
  const after = retarget(op.after as LinkMap);
  return changed
    ? ({ ...op, before, after } as AlignmentOp)
    : op;
};

/**
 * Where the stand-in's new partners have to be for the links `op` adds to
 * hold, measured off `standInId` on `snapshot` before any of them is
 * written.
 *
 * Only links the op *adds* ask anything: one it leaves in place was placed
 * by the op that added it, and an unlock adds nothing at all. A partner that
 * isn't live is passed over — writing a link to it is a missing referent of
 * its own, which the replay reports separately.
 */
export const getPlacementTarget = (
  op: AlignmentOp,
  standInId: string,
  snapshot: SceneSnapshot,
): PlacementTarget => {
  const elementsMap = snapshot as unknown as ElementsMap;
  const live = (id: string) => {
    const el = snapshot.get(id);
    return el && !el.isDeleted ? el : null;
  };
  const standIn = live(standInId);
  if (!standIn) {
    return { status: "place", x: new Map(), y: new Map() };
  }

  const rangeOf = (el: ExcalidrawElement, axis: Axis) => {
    const [minX, minY, maxX, maxY] = getElementBounds(el, elementsMap);
    return (axis === "x" ? [minX, maxX] : [minY, maxY]) as [number, number];
  };

  // per axis, what each partner's edges have to satisfy
  const equations: Record<Axis, Map<string, Equation[]>> = {
    x: new Map(),
    y: new Map(),
  };
  const require = (axis: Axis, id: string, eq: Equation) => {
    const list = equations[axis].get(id) ?? [];
    list.push(eq);
    equations[axis].set(id, list);
  };
  const chainsSeen = new Set<string>();

  for (const ownerId of op.elementIds) {
    for (const link of addedLinks(op, ownerId)) {
      if ("ids" in link) {
        // the same chain is recorded on every member
        const key = alignmentLinkKey(link);
        if (chainsSeen.has(key) || !link.ids.includes(standInId)) {
          continue;
        }
        chainsSeen.add(key);
        const axis = link.axis;
        const refusal = chainEquations(
          link.ids,
          axis,
          standIn,
          live,
          rangeOf,
          (id, eq) => require(axis, id, eq),
        );
        if (refusal) {
          return { status: "refused", reason: refusal };
        }
        continue;
      }

      // An edge link is stored on both partners, so the same coincidence
      // arrives from each side; the duplicate equation is harmless.
      let partner: ExcalidrawElement | null;
      let standInEdge: AlignmentEdge;
      let partnerEdge: AlignmentEdge;
      if (ownerId === standInId) {
        partner = link.elementId === standInId ? null : live(link.elementId);
        standInEdge = link.selfEdge;
        partnerEdge = link.otherEdge;
      } else if (link.elementId === standInId) {
        partner = live(ownerId);
        standInEdge = link.otherEdge;
        partnerEdge = link.selfEdge;
      } else {
        continue;
      }
      if (!partner) {
        continue;
      }
      require(
        link.axis,
        partner.id,
        edgeAt(
          rangeOf(partner, link.axis),
          partnerEdge,
          coordOf(rangeOf(standIn, link.axis), standInEdge),
        ),
      );
    }
  }

  const moves: Record<Axis, Map<string, EdgeDelta>> = {
    x: new Map(),
    y: new Map(),
  };
  for (const axis of ["x", "y"] as const) {
    for (const [id, eqs] of equations[axis]) {
      const partner = live(id)!;
      const solved = solveAxis(eqs, rangeOf(partner, axis), partner);
      if (typeof solved === "string") {
        return { status: "refused", reason: solved };
      }
      moves[axis].set(id, solved);
    }
  }
  return { status: "place", x: moves.x, y: moves.y };
};

/**
 * The equations a gap chain puts on its members other than the stand-in,
 * handed to `require`, or why the stand-in can't join the chain at all.
 *
 * The chain's common gap comes from the gaps the stand-in isn't part of,
 * where there are any. The members on each side of the stand-in move as one
 * block, their own gaps already equal, to sit one gap from it. A
 * three-member chain with the stand-in in the middle has no other gap to go
 * by, so its two neighbours share the difference between theirs — pushed
 * apart, if the stand-in is wider than the space between them.
 */
const chainEquations = (
  ids: readonly string[],
  axis: Axis,
  standIn: ExcalidrawElement,
  live: (id: string) => ExcalidrawElement | null,
  rangeOf: (el: ExcalidrawElement, axis: Axis) => [number, number],
  require: (id: string, eq: Equation) => void,
): string | null => {
  const at = ids.indexOf(standIn.id);
  const members = ids.map(live);
  if (members.some((member, i) => i !== at && member == null)) {
    // a missing member is a referent of its own
    return null;
  }
  const ranges = members.map((member) => rangeOf(member!, axis));
  const chainName = members.map((member) => nameOf(member!)).join("–");

  const otherGaps: number[] = [];
  for (let i = 0; i < ids.length - 1; i++) {
    if (i !== at && i + 1 !== at) {
      otherGaps.push(ranges[i + 1][0] - ranges[i][1]);
    }
  }
  if (otherGaps.some((gap) => Math.abs(gap - otherGaps[0]) > ALIGNMENT_HOLD_TOLERANCE)) {
    return `would join ${chainName}, whose other gaps aren't equal`;
  }

  const own = ranges[at];
  const gap =
    otherGaps.length > 0
      ? otherGaps[0]
      : Math.max(
          0,
          (own[0] - ranges[at - 1][1] + (ranges[at + 1][0] - own[1])) / 2,
        );
  const shift = (from: number, to: number, by: number) => {
    for (let i = from; i < to; i++) {
      require(ids[i], { a: 1, b: 0, c: by });
      require(ids[i], { a: 0, b: 1, c: by });
    }
  };
  if (at > 0) {
    shift(0, at, own[0] - gap - ranges[at - 1][1]);
  }
  if (at < ids.length - 1) {
    shift(at + 1, ids.length, own[1] + gap - ranges[at + 1][0]);
  }
  return null;
};

/**
 * The displacement of a partner's two edges that meets every equation on
 * one axis, or why there is none, phrased to follow the stand-in's name.
 *
 * Two unknowns, so at most two equations are independent: one leaves the
 * partner free to keep its size, and it does (a translation); two fix both
 * edges, which may mean a stretch. Every equation is then checked against
 * the answer, since any beyond those two has to agree with them.
 */
const solveAxis = (
  equations: readonly Equation[],
  range: readonly [number, number],
  partner: ExcalidrawElement,
): EdgeDelta | string => {
  const first = equations[0];
  const second = equations.find(
    (eq) => Math.abs(first.a * eq.b - first.b * eq.a) > EPSILON,
  );

  let delta: EdgeDelta;
  if (!second) {
    const d = first.c / (first.a + first.b);
    delta = { min: d, max: d };
  } else {
    const det = first.a * second.b - first.b * second.a;
    delta = {
      min: (first.c * second.b - first.b * second.c) / det,
      max: (first.a * second.c - first.c * second.a) / det,
    };
  }

  if (
    equations.some(
      (eq) =>
        Math.abs(eq.a * delta.min + eq.b * delta.max - eq.c) >
        EPSILON * (1 + Math.abs(eq.c)),
    )
  ) {
    return `would have to put ${nameOf(partner)} in two places at once`;
  }
  if (
    Math.abs(delta.max - delta.min) > EPSILON &&
    !canAlignmentStretch(partner)
  ) {
    return `would have to resize ${nameOf(partner)}, which alignment keeps rigid`;
  }
  if (range[1] + delta.max - (range[0] + delta.min) < MIN_ALIGNED_SIZE) {
    return `would have to squash ${nameOf(partner)} to nothing`;
  }
  // float noise left in place would seed a tiny move rather than a hold
  const clean = (v: number) => (Math.abs(v) < EPSILON ? 0 : v);
  return { min: clean(delta.min), max: clean(delta.max) };
};

// ---------------------------------------------------------------------

/** How far each element moves and changes size, in scene units. */
export type PlacementWrite = { dx: number; dy: number; dw: number; dh: number };

export type PlacementSolution =
  | {
      readonly status: "solved";
      /** every element the placement changes, the stand-in among them;
       * container labels aren't in here — `writePlacement` carries them */
      readonly writes: ReadonlyMap<string, PlacementWrite>;
    }
  | { readonly status: "refused"; readonly reason: string };

const isZero = (delta: EdgeDelta) =>
  Math.abs(delta.min) < EPSILON && Math.abs(delta.max) < EPSILON;

/**
 * What moving the stand-in's partners to `target` does to everything coupled
 * to them, or why it can't be done. Writes nothing, so a refusal costs only
 * the alignment it was asked for (`placeStandInsDropping`).
 *
 * Per axis, one solve: every partner driven by its target, the stand-in and
 * the rest of `held` driven by zero. The solver reads a zero seed as an
 * *offer* — the edge a resize handle holds still — and declines it rather
 * than refuse the gesture, so holding them is checked on the answer instead:
 * every partner has to land exactly on its target and everything held has to
 * stay put, or the links written next wouldn't hold. What made the solver
 * let go is its `releasedBy`.
 *
 * The solve is asked before the op's links exist. Its rows only say "these
 * edges move together", which can't close a gap of a given size; holding
 * the stand-in while the partners travel is what closes it.
 */
export const solvePlacement = (
  target: Extract<PlacementTarget, { status: "place" }>,
  standInId: string,
  /** the stand-in, and those placed before it in the same op */
  held: ReadonlySet<string>,
  snapshot: SceneSnapshot,
): PlacementSolution => {
  // the solve and the group spread read every element they're handed
  const live = new Map(
    [...snapshot].filter(([, el]) => !el.isDeleted),
  ) as unknown as ElementsMap;
  const standIn = live.get(standInId);
  const writes = new Map<string, PlacementWrite>();
  if (!standIn) {
    return { status: "solved", writes };
  }
  const refused = (reason: string): PlacementSolution => ({
    status: "refused",
    reason,
  });
  const nameOfId = (id: string) => {
    const el = live.get(id);
    return el ? nameOf(el) : id;
  };
  const groupMembers = getGroupMembers(live);
  const list = (ids: Iterable<string>) =>
    [...new Set(ids)].map(nameOfId).join(", ");
  const STILL: EdgeDelta = { min: 0, max: 0 };

  for (const axis of ["x", "y"] as const) {
    const moving = [...target[axis]].filter(([, delta]) => !isZero(delta));
    if (moving.length === 0) {
      continue;
    }
    const placedAlready = moving.find(([id]) => held.has(id));
    if (placedAlready) {
      return refused(
        `would have to move ${nameOfId(placedAlready[0])}, which stands in too`,
      );
    }
    // A driver isn't held by its own anchor flag — its displacement *is*
    // the gesture — so an anchored partner has to be caught here.
    const anchored = moving
      .filter(([id]) => isAlignmentAnchor(live.get(id)))
      .map(([id]) => id);
    if (anchored.length > 0) {
      return refused(
        `would have to move ${list(anchored)}, which ${
          anchored.length === 1 ? "is" : "are"
        } anchored`,
      );
    }

    const seeds = new Map<string, EdgeDelta>();
    for (const id of held) {
      seeds.set(id, STILL);
    }
    for (const [id, delta] of target[axis]) {
      seeds.set(id, delta);
    }
    const response = solveAlignmentResponse(
      alignmentDriverFromEdgeDeltas(seeds),
      axis,
      live,
    );
    if (!response.feasible) {
      return refused(blame(response.refusedBy, standInId, nameOfId));
    }
    const deltas = applyAlignmentResponse(response, [1]);
    if (
      [...seeds].some(([id, seed]) => {
        const got = deltas.get(id) ?? STILL;
        return !isZero({ min: got.min - seed.min, max: got.max - seed.max });
      })
    ) {
      return refused(blame(response.releasedBy, standInId, nameOfId));
    }

    const position = new Map<string, number>();
    const size = new Map<string, number>();
    for (const [id, delta] of deltas) {
      if (isZero(delta)) {
        continue;
      }
      position.set(id, delta.min);
      if (Math.abs(delta.max - delta.min) > EPSILON) {
        size.set(id, delta.max - delta.min);
      }
    }
    // Groups as a drag spreads them: a member that moved carries its
    // siblings, anchors excepted. Labels are left to `writePlacement`,
    // which moves them with their container whether or not it's grouped.
    spreadAcrossGroups(
      position,
      groupMembers,
      (id) => isAlignmentAnchor(live.get(id)) || isBoundToContainer(live.get(id)!),
    );
    // the stand-ins, and any partner already where its links want it
    const carried = [...seeds].find(
      ([id, seed]) => isZero(seed) && position.has(id),
    )?.[0];
    if (carried) {
      return refused(
        carried === standInId
          ? "is grouped with an element that would have to move"
          : `would have to move ${nameOfId(carried)}, which is grouped with an element that moves`,
      );
    }

    const clash = checkGeometry(axis, position, size, live, nameOfId);
    if (clash) {
      return refused(clash);
    }

    for (const id of new Set([...position.keys(), ...size.keys()])) {
      const write = writes.get(id) ?? { dx: 0, dy: 0, dw: 0, dh: 0 };
      if (axis === "x") {
        write.dx = position.get(id) ?? 0;
        write.dw = size.get(id) ?? 0;
      } else {
        write.dy = position.get(id) ?? 0;
        write.dh = size.get(id) ?? 0;
      }
      writes.set(id, write);
    }
  }
  return { status: "solved", writes };
};

/**
 * Why the solve couldn't move the partners, from the constraints it names:
 * an anchor in the way, a partner the stand-in is already tied to some other
 * way, partners tied to each other, or an element alignment won't resize.
 * Phrased to follow the stand-in's name.
 */
const blame = (
  refs: readonly ConstraintRef[],
  standInId: string,
  nameOfId: (id: string) => string,
): string => {
  const list = (ids: Iterable<string>) => [...new Set(ids)].map(nameOfId).join(", ");
  const anchors = refs.flatMap((ref) =>
    ref.kind === "anchor" && ref.elementId !== standInId ? [ref.elementId] : [],
  );
  if (anchors.length > 0) {
    return `would have to move ${list(anchors)}, which ${
      new Set(anchors).size === 1 ? "is" : "are"
    } anchored`;
  }
  const drivers = refs.flatMap((ref) =>
    ref.kind === "driver" ? [ref.elementId] : [],
  );
  const others = drivers.filter((id) => id !== standInId);
  if (drivers.includes(standInId) && others.length > 0) {
    return `is already aligned with ${list(others)} another way`;
  }
  if (others.length > 0) {
    return `would have to move ${list(others)} in ways their own alignments don't allow`;
  }
  const rigid = refs.flatMap((ref) =>
    ref.kind === "rigid" ? [ref.elementId] : [],
  );
  if (rigid.length > 0) {
    return `would have to resize ${list(rigid)}, which alignment keeps rigid`;
  }
  return "can't be lined up without breaking an alignment";
};

/**
 * What the drag and resize clamps stop at, as refusals: a gap in a chain
 * pushed through zero (past it the chain reorders), or an element squashed
 * below the alignment minimum. A placement has no pointer to stop short, so
 * it either fits or doesn't.
 *
 * `unsquashed` are elements whose size change was the user's own rather
 * than the solve's — a replayed resize — so the alignment minimum isn't
 * theirs to meet; their extents still count toward every gap.
 */
export const checkGeometry = (
  axis: Axis,
  position: ReadonlyMap<string, number>,
  size: ReadonlyMap<string, number>,
  live: ElementsMap,
  nameOfId: (id: string) => string,
  unsquashed: ReadonlySet<string> = new Set(),
): string | null => {
  const rangeOf = (id: string) => {
    const [minX, minY, maxX, maxY] = getElementBounds(live.get(id)!, live);
    return axis === "x" ? [minX, maxX] : [minY, maxY];
  };
  const movedRange = (id: string) => {
    const [min, max] = rangeOf(id);
    const dmin = position.get(id) ?? 0;
    return [min + dmin, max + dmin + (size.get(id) ?? 0)];
  };

  for (const id of size.keys()) {
    if (unsquashed.has(id)) {
      continue;
    }
    const [min, max] = movedRange(id);
    // a partner the clamp stopped exactly at the minimum is still at it
    if (max - min < MIN_ALIGNED_SIZE - EPSILON) {
      return `would squash ${nameOfId(id)}`;
    }
  }

  const seen = new Set<string>();
  for (const el of live.values()) {
    for (const chain of el.gapAlignments ?? []) {
      const key = alignmentLinkKey(chain);
      if (chain.axis !== axis || seen.has(key)) {
        continue;
      }
      seen.add(key);
      if (!chain.ids.every((id) => live.has(id))) {
        continue;
      }
      if (!chain.ids.some((id) => position.has(id) || size.has(id))) {
        continue;
      }
      for (let i = 0; i + 1 < chain.ids.length; i++) {
        const gapBefore = rangeOf(chain.ids[i + 1])[0] - rangeOf(chain.ids[i])[1];
        const gapAfter =
          movedRange(chain.ids[i + 1])[0] - movedRange(chain.ids[i])[1];
        // a chain that already overlaps is left alone, as the clamps leave it
        if (gapBefore >= -EPSILON && gapAfter < -EPSILON) {
          return `would push ${chain.ids.map(nameOfId).join("–")} into each other`;
        }
      }
    }
  }
  return null;
};

/** Every element an alignment op names: the members whose field it writes,
 * every edge link's partner and every chain's members. */
export const alignmentReferences = (op: AlignmentOp): Set<string> => {
  const ids = new Set(op.elementIds);
  for (const map of [op.before, op.after] as LinkMap[]) {
    for (const [ownerId, links] of Object.entries(map)) {
      ids.add(ownerId);
      for (const link of links) {
        if ("ids" in link) {
          link.ids.forEach((id) => ids.add(id));
        } else {
          ids.add(link.elementId);
        }
      }
    }
  }
  return ids;
};

/**
 * Place every stand-in in `standInIds` for `op`, one after another, or say
 * why one can't be.
 *
 * In turn rather than together: a second stand-in's partners are measured
 * against the scene the first one's placement left, with the first held as
 * still as the second — so if the two are linked to each other, the first
 * pass moves the second to the first, and the second finds it in place. All
 * or nothing — the placements run on a copy, so a refusal halfway leaves
 * `snapshot` as it was, and only with `commit` does a success reach it. The
 * returned ids are what changed, for the caller to re-place the arrows bound
 * to them.
 */
export const placeStandIns = (
  op: AlignmentOp,
  standInIds: Iterable<string>,
  snapshot: SceneSnapshot,
  commit: boolean,
):
  | { readonly status: "placed"; readonly changed: ReadonlySet<string> }
  | {
      readonly status: "refused";
      readonly standInId: string;
      /** phrased to follow the stand-in's name */
      readonly reason: string;
    } => {
  const trial: SceneSnapshot = new Map(snapshot);
  const changed = new Set<string>();
  const held = new Set<string>();
  for (const standInId of standInIds) {
    held.add(standInId);
    const target = getPlacementTarget(op, standInId, trial);
    if (target.status === "refused") {
      return { ...target, standInId };
    }
    const solution = solvePlacement(target, standInId, held, trial);
    if (solution.status === "refused") {
      return { ...solution, standInId };
    }
    for (const id of writePlacement(solution.writes, trial)) {
      changed.add(id);
    }
  }
  if (commit) {
    for (const id of changed) {
      snapshot.set(id, trial.get(id)!);
    }
  }
  return { status: "placed", changed };
};

/** One alignment `op` adds that names a stand-in, as the unit it is kept
 * or dropped by. */
type StandInAlignment = {
  readonly key: string;
  readonly standInId: string;
  readonly what: DroppedAlignment["what"];
};

/** An edge link's identity whichever partner it is read from — the op
 * stores it on both. Chains carry the same record on every member, so
 * their own key already is. */
const unitKey = (ownerId: string, link: Link): string =>
  "ids" in link
    ? alignmentLinkKey(link)
    : `edge:${link.axis}:${[
        `${ownerId}:${link.selfEdge}`,
        `${link.elementId}:${link.otherEdge}`,
      ]
        .sort()
        .join("|")}`;

/** Whether `ownerId`'s `link` is one `op` adds rather than one it keeps. */
const isAdded = (op: AlignmentOp, ownerId: string, link: Link) =>
  !((op.before as LinkMap)[ownerId] ?? []).some(
    (kept) => alignmentLinkKey(kept) === alignmentLinkKey(link),
  );

/** The alignments `op` adds that name one of `standIns`, in the order the op
 * records them. */
const standInAlignments = (
  op: AlignmentOp,
  standIns: ReadonlySet<string>,
): StandInAlignment[] => {
  const units = new Map<string, StandInAlignment>();
  for (const [ownerId, links] of Object.entries(op.after as LinkMap)) {
    for (const link of links) {
      if (!isAdded(op, ownerId, link)) {
        continue;
      }
      const key = unitKey(ownerId, link);
      if (units.has(key)) {
        continue;
      }
      if ("ids" in link) {
        const standInId = link.ids.find((id) => standIns.has(id));
        if (standInId) {
          units.set(key, {
            key,
            standInId,
            // the missing element and the stand-in were both in the chain
            what:
              new Set(link.ids).size < link.ids.length
                ? { kind: "own-partner" }
                : { kind: "chain", ids: link.ids },
          });
        }
        continue;
      }
      const standInId = standIns.has(ownerId)
        ? ownerId
        : standIns.has(link.elementId)
        ? link.elementId
        : null;
      if (standInId) {
        units.set(key, {
          key,
          standInId,
          what:
            link.elementId === ownerId
              ? { kind: "own-partner" }
              : {
                  kind: "edge",
                  partnerId: standInId === ownerId ? link.elementId : ownerId,
                },
        });
      }
    }
  }
  return [...units.values()];
};

/** `op` without the added links whose unit is in `keys`. */
const withoutAlignments = (
  op: AlignmentOp,
  keys: ReadonlySet<string>,
): AlignmentOp => {
  if (keys.size === 0) {
    return op;
  }
  const after: Record<string, readonly Link[]> = {};
  for (const [ownerId, links] of Object.entries(op.after as LinkMap)) {
    after[ownerId] = links.filter(
      (link) => !isAdded(op, ownerId, link) || !keys.has(unitKey(ownerId, link)),
    );
  }
  return { ...op, after } as AlignmentOp;
};

/**
 * Place the stand-ins for `op`, keeping every alignment they can be given
 * and dropping the rest — the replay's answer to a reassigned alignment,
 * where nothing the stand-in is handed stops it being chosen.
 *
 * The alignments are tried in the order the op records them, each with the
 * ones kept before it, and one that can't hold alongside them is dropped
 * with the reason the placement gave — as the solver itself declines a row
 * that contradicts the rows before it. A link between the missing element
 * and the stand-in names the stand-in at both ends once remapped, so it is
 * dropped without being tried.
 */
export const placeStandInsDropping = (
  op: AlignmentOp,
  standInIds: readonly string[],
  snapshot: SceneSnapshot,
): {
  /** `op` with only what was kept */
  readonly op: AlignmentOp;
  readonly changed: ReadonlySet<string>;
  readonly dropped: readonly DroppedAlignment[];
} => {
  const units = standInAlignments(op, new Set(standInIds));
  const left = new Set<string>();
  const dropped: DroppedAlignment[] = [];
  for (const unit of units) {
    if (unit.what.kind === "own-partner") {
      left.add(unit.key);
      dropped.push({
        standInId: unit.standInId,
        reason: "was the missing element's own partner",
        what: unit.what,
      });
    }
  }
  const tried = units.filter((unit) => !left.has(unit.key));
  tried.forEach((unit, i) => {
    const untried = tried.slice(i + 1).map((later) => later.key);
    const placed = placeStandIns(
      withoutAlignments(op, new Set([...left, ...untried])),
      standInIds,
      snapshot,
      false,
    );
    if (placed.status === "refused") {
      left.add(unit.key);
      dropped.push({
        standInId: placed.standInId,
        reason: placed.reason,
        what: unit.what,
      });
    }
  });

  // the same set the last alignment kept was tried with, so it places
  const kept = withoutAlignments(op, left);
  const placed = placeStandIns(kept, standInIds, snapshot, true);
  return {
    op: kept,
    changed: placed.status === "placed" ? placed.changed : new Set(),
    dropped,
  };
};

/**
 * Write a solved placement to `snapshot`, returning the ids it changed so
 * the caller can re-place the arrows bound to them (`followBindings`).
 *
 * A container's label moves with it, by the container's centre where that
 * stretched, since a label is never its own constraint. `fitLabels` lays it
 * out properly once the replay is done, except a sticky note's.
 */
export const writePlacement = (
  writes: ReadonlyMap<string, PlacementWrite>,
  snapshot: SceneSnapshot,
): Set<string> => {
  const changed = new Set<string>();
  for (const [id, { dx, dy, dw, dh }] of writes) {
    const el = snapshot.get(id);
    if (!el) {
      continue;
    }
    updateElement(snapshot, id, {
      x: el.x + dx,
      y: el.y + dy,
      width: Math.max(1, el.width + dw),
      height: Math.max(1, el.height + dh),
    });
    changed.add(id);
  }
  for (const el of Array.from(snapshot.values())) {
    if (el.isDeleted || !isBoundToContainer(el)) {
      continue;
    }
    const write = writes.get(el.containerId);
    if (!write || writes.has(el.id)) {
      continue;
    }
    updateElement(snapshot, el.id, {
      x: el.x + write.dx + write.dw / 2,
      y: el.y + write.dy + write.dh / 2,
    });
    changed.add(el.id);
  }
  return changed;
};
