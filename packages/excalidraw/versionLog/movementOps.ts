/**
 * The ops for a gesture that moved elements, built from what the gesture
 * knows: which elements it moved itself, and every element as it was when
 * the gesture began and as the change committed it.
 *
 * Nothing here guesses at roles. The drivers are the gesture's own; a
 * follower is an element reached from them through the links and groups
 * the gesture started with — the couplings the solver worked from — that
 * changed; a label went with its container; an arrow with what it is
 * bound to. Each follower names the element it was reached from (`via`)
 * and by what (`consequenceReason`), and goes in the op of the driver it
 * was first reached from.
 */

import {
  isArrowElement,
  isBoundToContainer,
  isLinearElement,
  isTextElement,
} from "@excalidraw/element";

import type {
  ElementsMap,
  ExcalidrawElement,
  ExcalidrawTextElement,
} from "@excalidraw/element/types";

import { heldByAnchors } from "./followAlignments";
import {
  composeMatrix,
  elementBoxMatrix,
  fixedPoint,
  inverseMatrix,
  matricesEqual,
  translationMatrix,
} from "./transform";

import type { GetElement, Recorded } from "./recorder";
import type { TransformMatrix } from "./transform";
import type {
  ArrowBinding,
  ArrowGeometryChange,
  ConsequenceReason,
  ConsequentOp,
  LogOperation,
  TextLayout,
  TextLayoutChange,
} from "./types";

let nextEntrySeq = 0;

/** An id for a recorded `raw` op's entry, unique within the session. */
export const rawEntryId = () => `vlh-${nextEntrySeq++}`;

/**
 * The map from `before`'s box to `after`'s, or null when `before` has no
 * area and the change is more than a translation, which no invertible map
 * describes.
 */
const geometryMatrix = (
  before: ExcalidrawElement,
  after: ExcalidrawElement,
): TransformMatrix | null => {
  const sameShape =
    before.width === after.width &&
    before.height === after.height &&
    before.angle === after.angle;
  if (sameShape) {
    return translationMatrix(after.x - before.x, after.y - before.y);
  }
  if (before.width === 0 || before.height === 0) {
    return null;
  }
  const from = elementBoxMatrix(
    before.x,
    before.y,
    before.width,
    before.height,
    before.angle,
  );
  const to = elementBoxMatrix(
    after.x,
    after.y,
    after.width,
    after.height,
    after.angle,
  );
  const fromInverse = inverseMatrix(from);
  return fromInverse ? composeMatrix(to, fromInverse) : null;
};

const GEOMETRY_KEYS = ["x", "y", "width", "height", "angle"] as const;

/** A geometry change no semantic op describes, kept as its values. */
const rawGeometryOp = (
  before: ExcalidrawElement,
  after: ExcalidrawElement,
): LogOperation => ({
  kind: "raw",
  entry: {
    id: rawEntryId(),
    type: "update",
    elementId: after.id,
    elementType: after.type,
    before: Object.fromEntries(GEOMETRY_KEYS.map((key) => [key, before[key]])),
    after: Object.fromEntries(GEOMETRY_KEYS.map((key) => [key, after[key]])),
  },
});

type Point = readonly [number, number];

const EPS = 1e-3;

/** Whether `after` is `before` scaled by `(scaleX, scaleY)`, point by point:
 * a resize, rather than an edit of the points that changed the extent. */
const pointsAreScaledBy = (
  before: readonly Point[],
  after: readonly Point[],
  scaleX: number,
  scaleY: number,
) =>
  before.length === after.length &&
  before.every(
    ([x, y], i) =>
      Math.abs(after[i][0] - x * scaleX) <= EPS &&
      Math.abs(after[i][1] - y * scaleY) <= EPS,
  );

/**
 * Whether `element` is a label the fork fits to its container, so that its
 * layout is derived. An arrow's or a sticky note's isn't (the container's
 * type says so, as `isAutoFitBoundText` has it, but may not be at hand
 * here): only an arrow's label has a position along it, and only a sticky
 * note's an authored size of upstream's.
 */
export const isFittedLabel = (element: ExcalidrawElement) =>
  isTextElement(element) &&
  !!element.containerId &&
  element.baseFontSizeVC !== undefined &&
  element.baseFontSize == null &&
  element.labelPosition == null;

/**
 * A text's layout on either side of a resize, or undefined if it isn't one.
 *
 * A side handle wraps the text to the new width, which rewrites `text` and
 * turns `autoResize` off, and a corner scales `fontSize`; `originalText`,
 * the text without its wrapping, stays the same. A fitted label's layout is
 * derived, so it is left out unless the size its author picked was scaled,
 * and that is the size recorded.
 */
const textLayoutChange = (
  before: ExcalidrawElement,
  after: ExcalidrawElement,
): TextLayoutChange | undefined => {
  if (
    !isTextElement(before) ||
    !isTextElement(after) ||
    before.originalText !== after.originalText ||
    before.containerId !== after.containerId ||
    // unwrapping the text, which is a command of its own
    (!before.autoResize && after.autoResize)
  ) {
    return undefined;
  }
  const fitted = isFittedLabel(after);
  const layout = (el: ExcalidrawTextElement): TextLayout => ({
    text: el.text,
    fontSize: fitted ? el.baseFontSizeVC ?? el.fontSize : el.fontSize,
    autoResize: el.autoResize,
  });
  const change = { before: layout(before), after: layout(after) };
  return fitted && change.before.fontSize === change.after.fontSize
    ? undefined
    : change;
};

/**
 * The op taking `before`'s geometry to `after`'s, or null if it didn't
 * change: an arrow's points edited, a resize, a rotation or a move.
 */
export const movementOp = (
  before: ExcalidrawElement,
  after: ExcalidrawElement,
): LogOperation | null => {
  const moved = before.x !== after.x || before.y !== after.y;
  const resized =
    before.width !== after.width || before.height !== after.height;
  const rotated = before.angle !== after.angle;

  if (
    isLinearElement(before) &&
    isLinearElement(after) &&
    JSON.stringify(before.points) !== JSON.stringify(after.points)
  ) {
    const scaleX = before.width === 0 ? 1 : after.width / before.width;
    const scaleY = before.height === 0 ? 1 : after.height / before.height;
    const transform =
      resized && !rotated ? geometryMatrix(before, after) : null;
    if (
      transform &&
      pointsAreScaledBy(before.points, after.points, scaleX, scaleY)
    ) {
      return {
        kind: "arrow-resize",
        elementId: after.id,
        elementType: after.type,
        from: { width: before.width, height: before.height },
        to: { width: after.width, height: after.height },
        scaleX,
        scaleY,
        center: fixedPoint(transform),
        transform,
      };
    }
    return {
      kind: "arrow-edit-points",
      elementId: after.id,
      elementType: after.type,
      before: before.points,
      after: after.points,
      beforeOrigin: moved ? [before.x, before.y] : null,
      afterOrigin: moved ? [after.x, after.y] : null,
    };
  }
  if (!moved && !resized && !rotated) {
    return null;
  }
  const transform = geometryMatrix(before, after);
  if (!transform || (resized && rotated)) {
    return rawGeometryOp(before, after);
  }
  if (resized) {
    const textLayout = textLayoutChange(before, after);
    return {
      kind: "resize",
      elementId: after.id,
      elementType: after.type,
      from: { width: before.width, height: before.height },
      to: { width: after.width, height: after.height },
      fromPosition: { x: before.x, y: before.y },
      toPosition: { x: after.x, y: after.y },
      scaleX: before.width === 0 ? 1 : after.width / before.width,
      scaleY: before.height === 0 ? 1 : after.height / before.height,
      center: fixedPoint(transform),
      transform,
      ...(textLayout && { textLayout }),
    };
  }
  if (rotated) {
    return {
      kind: isArrowElement(after) ? "arrow-rotate" : "rotate",
      elementId: after.id,
      elementType: after.type,
      from: before.angle,
      to: after.angle,
      angle: after.angle - before.angle,
      center: fixedPoint(transform),
      transform,
    };
  }
  return {
    kind: "move",
    elementId: after.id,
    elementType: after.type,
    from: { x: before.x, y: before.y },
    to: { x: after.x, y: after.y },
    dx: after.x - before.x,
    dy: after.y - before.y,
    transform,
  };
};

const bindingOf = (
  el: ExcalidrawElement,
  side: "startBinding" | "endBinding",
): ArrowBinding => (isArrowElement(el) ? el[side] : null);

const sameBinding = (a: ArrowBinding, b: ArrowBinding) =>
  a === b ||
  (!!a &&
    !!b &&
    a.elementId === b.elementId &&
    a.mode === b.mode &&
    Math.abs(a.fixedPoint[0] - b.fixedPoint[0]) <= EPS &&
    Math.abs(a.fixedPoint[1] - b.fixedPoint[1]) <= EPS);

type BindingChange = { before: ArrowBinding; after: ArrowBinding };

/** One end's anchor slid along the element it stays bound to. */
const anchorMove = (change: BindingChange | null) =>
  change?.before && change.after
    ? {
        boundElementId: change.after.elementId,
        before: change.before,
        after: change.after,
      }
    : undefined;

/**
 * The op for an arrow whose bindings changed, or null if they didn't: an
 * `arrow-bind` where an end was bound, freed or moved to another element,
 * an `arrow-move-binding` where only an anchor slid. With `withGeometry`,
 * it also holds what the change did to the arrow's points, as binding drags
 * an end to the element's edge.
 */
export const bindingOp = (
  before: ExcalidrawElement,
  after: ExcalidrawElement,
  withGeometry: boolean,
): LogOperation | null => {
  const change = (side: "startBinding" | "endBinding") => {
    const was = bindingOf(before, side);
    const now = bindingOf(after, side);
    return sameBinding(was, now) ? null : { before: was, after: now };
  };
  const start = change("startBinding");
  const end = change("endBinding");
  if (!start && !end) {
    return null;
  }
  const moved = before.x !== after.x || before.y !== after.y;
  const geometry: ArrowGeometryChange | undefined =
    withGeometry &&
    isLinearElement(before) &&
    isLinearElement(after) &&
    (moved || JSON.stringify(before.points) !== JSON.stringify(after.points))
      ? {
          before: before.points,
          after: after.points,
          beforeOrigin: moved ? [before.x, before.y] : null,
          afterOrigin: moved ? [after.x, after.y] : null,
        }
      : undefined;
  const isStructural = (c: BindingChange | null) =>
    !!c && (!c.before || !c.after || c.before.elementId !== c.after.elementId);
  if (isStructural(start) || isStructural(end)) {
    return {
      kind: "arrow-bind",
      elementId: after.id,
      elementType: after.type,
      ...(start && { start }),
      ...(end && { end }),
      ...(geometry && { geometry }),
    };
  }
  const startMove = anchorMove(start);
  const endMove = anchorMove(end);
  return {
    kind: "arrow-move-binding",
    elementId: after.id,
    elementType: after.type,
    ...(startMove && { start: startMove }),
    ...(endMove && { end: endMove }),
    ...(geometry && { geometry }),
  };
};

/** `bindingOp`, with the arrow's geometry, or `movementOp` if no binding
 * changed. */
export const arrowOp = (
  before: ExcalidrawElement,
  after: ExcalidrawElement,
): LogOperation | null =>
  bindingOp(before, after, true) ?? movementOp(before, after);

const isBindingOp = (op: LogOperation) =>
  op.kind === "arrow-bind" || op.kind === "arrow-move-binding";

/** The ops a follower can be absorbed into. */
type CausingOp = Extract<
  LogOperation,
  {
    kind:
      | "move"
      | "move-group"
      | "resize"
      | "resize-group"
      | "rotate"
      | "rotate-group";
  }
>;

const canHoldConsequents = (op: LogOperation): op is CausingOp =>
  op.kind === "move" ||
  op.kind === "move-group" ||
  op.kind === "resize" ||
  op.kind === "resize-group" ||
  op.kind === "rotate" ||
  op.kind === "rotate-group";

/** The ops alignment follows, which an anchor can hold against. Rotation
 * doesn't move partners at all. */
const canHoldHeld = (
  op: LogOperation,
): op is Extract<
  LogOperation,
  { kind: "move" | "move-group" | "resize" | "resize-group" }
> =>
  op.kind === "move" ||
  op.kind === "move-group" ||
  op.kind === "resize" ||
  op.kind === "resize-group";

/** Most specific first, where a pair is coupled more than one way. */
const REASON_RANK: Record<ConsequenceReason["kind"], number> = {
  binding: 0,
  centering: 1,
  alignment: 2,
  "gap-alignment": 3,
  group: 4,
};

export interface MovementGesture {
  /** the elements the gesture moved itself */
  drivers: ReadonlySet<string>;
  /** every element as the gesture found it */
  before: GetElement;
  /** every element as the change committed it */
  after: GetElement;
  /** the elements as the gesture found them, for their group memberships */
  all: Iterable<ExcalidrawElement>;
  /** the groups the gesture moved as a whole (`AppState.selectedGroupIds`) */
  selectedGroupIds: Readonly<Record<string, boolean>>;
  /** whether hard alignments carried the gesture to their partners */
  followsAlignments: boolean;
}

/**
 * The elements `el` is coupled to through its hard alignments and groups,
 * each with the most specific relationship.
 */
const couplings = (
  el: ExcalidrawElement,
  groupMembers: ReadonlyMap<string, readonly string[]>,
): Map<string, ConsequenceReason> => {
  const found = new Map<string, ConsequenceReason>();
  const add = (id: string, reason: ConsequenceReason) => {
    const existing = found.get(id);
    if (id !== el.id && (!existing || REASON_RANK[reason.kind] < REASON_RANK[existing.kind])) {
      found.set(id, reason);
    }
  };
  // a partner centred on both axes is one relationship, the concentric pair
  const centredOn = new Map<string, number>();
  for (const link of el.alignments ?? []) {
    if (link.selfEdge === "center" && link.otherEdge === "center") {
      centredOn.set(link.elementId, (centredOn.get(link.elementId) ?? 0) + 1);
    }
  }
  for (const link of el.alignments ?? []) {
    add(
      link.elementId,
      (centredOn.get(link.elementId) ?? 0) >= 2
        ? { kind: "centering" }
        : { kind: "alignment", axis: link.axis },
    );
  }
  for (const chain of el.gapAlignments ?? []) {
    chain.ids.forEach((id) =>
      add(id, { kind: "gap-alignment", axis: chain.axis }),
    );
  }
  for (const groupId of el.groupIds) {
    groupMembers.get(groupId)?.forEach((id) => add(id, { kind: "group" }));
  }
  return found;
};

/**
 * One op for a group transformed as a whole, or null if its members weren't
 * all moved, resized or rotated by the same map (one of them hit a clamp, or
 * is rotated and so resized off the box's axes).
 */
const groupOpOf = (
  groupId: string,
  elementIds: string[],
  memberOps: readonly (LogOperation | null)[],
): LogOperation | null => {
  const [first] = memberOps;
  if (!first || !("transform" in first)) {
    return null;
  }
  const { transform } = first;
  const all = <K extends LogOperation["kind"]>(...kinds: K[]) => {
    const found: Extract<LogOperation, { kind: K }>[] = [];
    for (const op of memberOps) {
      if (
        !op ||
        !(kinds as string[]).includes(op.kind) ||
        !("transform" in op) ||
        !matricesEqual(op.transform, transform)
      ) {
        return null;
      }
      found.push(op as Extract<LogOperation, { kind: K }>);
    }
    return found;
  };

  const moves = all("move");
  if (moves) {
    return {
      kind: "move-group",
      groupId,
      elementIds,
      fromPositions: Object.fromEntries(
        moves.map((op) => [op.elementId, op.from]),
      ),
      toPositions: Object.fromEntries(moves.map((op) => [op.elementId, op.to])),
      dx: moves[0].dx,
      dy: moves[0].dy,
      transform,
    };
  }
  const resizes = all("resize", "arrow-resize");
  if (resizes) {
    const textLayouts = Object.fromEntries(
      resizes.flatMap((op) =>
        op.kind === "resize" && op.textLayout
          ? [[op.elementId, op.textLayout]]
          : [],
      ),
    );
    return {
      kind: "resize-group",
      groupId,
      elementIds,
      scaleX: resizes[0].scaleX,
      scaleY: resizes[0].scaleY,
      center: resizes[0].center,
      transform,
      ...(Object.keys(textLayouts).length > 0 && { textLayouts }),
    };
  }
  const rotations = all("rotate", "arrow-rotate");
  if (rotations) {
    return {
      kind: "rotate-group",
      groupId,
      elementIds,
      angle: rotations[0].angle,
      center: rotations[0].center,
      transform,
    };
  }
  return null;
};

export const buildMovementOps = (gesture: MovementGesture): Recorded => {
  const { before, after } = gesture;
  // read twice, and a caller may hand over an iterator
  const all = [...gesture.all];
  const changed = (id: string) => {
    const was = before(id);
    const now = after(id);
    return was && now && !now.isDeleted ? arrowOp(was, now) : null;
  };

  // a label goes with its container rather than being driven itself
  const drivers = [...gesture.drivers].filter((id) => {
    const el = before(id);
    return (
      el &&
      after(id) &&
      !(isBoundToContainer(el) && gesture.drivers.has(el.containerId))
    );
  });

  // Breadth-first from every driver at once, over the couplings the gesture
  // started with: each element reached is reached from the nearest driver,
  // by the link it is itself held by.
  const reached = new Map<
    string,
    { root: string; via: string; reason: ConsequenceReason }
  >();
  const seen = new Set(drivers);
  if (gesture.followsAlignments) {
    const groupMembers = new Map<string, string[]>();
    for (const el of all) {
      if (el.isDeleted) {
        continue;
      }
      for (const groupId of el.groupIds) {
        const members = groupMembers.get(groupId) ?? [];
        members.push(el.id);
        groupMembers.set(groupId, members);
      }
    }
    const queue = [...drivers];
    while (queue.length > 0) {
      const id = queue.shift()!;
      const el = before(id);
      if (!el) {
        continue;
      }
      const root = reached.get(id)?.root ?? id;
      for (const [next, reason] of couplings(el, groupMembers)) {
        if (!seen.has(next) && before(next)) {
          seen.add(next);
          reached.set(next, { root, via: id, reason });
          queue.push(next);
        }
      }
    }
  }
  const rootOf = (id: string) => reached.get(id)?.root ?? id;

  // The drivers' own ops: one per group transformed as a whole — the outermost
  // selected group a driver is in — and one per driver otherwise.
  const ops: LogOperation[] = [];
  const opOf = new Map<string, LogOperation>();
  const byGroup = new Map<string, string[]>();
  const loose: string[] = [];
  for (const id of drivers) {
    // innermost first, so the last selected one is the outermost
    const groupId = [...before(id)!.groupIds]
      .reverse()
      .find((g) => gesture.selectedGroupIds[g]);
    if (groupId) {
      byGroup.set(groupId, [...(byGroup.get(groupId) ?? []), id]);
    } else {
      loose.push(id);
    }
  }
  for (const [groupId, members] of byGroup) {
    const groupOp = groupOpOf(
      groupId,
      members,
      members.map((id) => changed(id)),
    );
    if (groupOp) {
      ops.push(groupOp);
      members.forEach((id) => opOf.set(id, groupOp));
    } else {
      loose.push(...members);
    }
  }
  for (const id of loose) {
    const op = changed(id);
    if (op) {
      ops.push(op);
      opOf.set(id, op);
    }
  }

  // Everything that went along, in the op of the driver it came from. One
  // that came from a driver whose op can't hold it stands on its own, as does
  // an arrow whose binding changed, which is more than following.
  const absorb = (
    op: LogOperation,
    via: string,
    reason: ConsequenceReason,
  ) => {
    const consequent: ConsequentOp = { ...op, consequenceReason: reason, via };
    const cause = opOf.get(rootOf(via));
    if (cause && canHoldConsequents(cause) && !isBindingOp(op)) {
      cause.consequentOps = [...(cause.consequentOps ?? []), consequent];
    } else {
      ops.push(op);
    }
  };
  const moved: string[] = [...opOf.keys()];
  for (const [id, { via, reason }] of reached) {
    const op = changed(id);
    if (op) {
      absorb(op, via, reason);
      moved.push(id);
    }
  }
  // labels with their containers, arrows with what they're bound to
  const handled = new Set([...drivers, ...reached.keys()]);
  for (const id of moved) {
    for (const bound of after(id)?.boundElements ?? []) {
      if (handled.has(bound.id)) {
        continue;
      }
      handled.add(bound.id);
      const op = changed(bound.id);
      if (op) {
        absorb(op, id, { kind: "binding" });
      }
    }
  }

  // What an anchor kept from following, in the op of the driver whose pull
  // it held against: the anchor, by what pulled on it, and the partners it
  // held, by the element each would have followed.
  if (gesture.followsAlignments && ops.length > 0) {
    const was = new Map<string, ExcalidrawElement>();
    const now = new Map<string, ExcalidrawElement>();
    for (const el of all) {
      if (!el.isDeleted) {
        was.set(el.id, el);
        now.set(el.id, after(el.id) ?? el);
      }
    }
    const held = heldByAnchors(
      new Set(drivers),
      was as unknown as ElementsMap,
      now as unknown as ElementsMap,
    );
    for (const [id, { axes, anchorId, via }] of held) {
      const cause = opOf.get(rootOf(id));
      if (!cause || !canHoldHeld(cause)) {
        continue;
      }
      cause.heldElements = [
        ...(cause.heldElements ?? []),
        {
          elementId: id,
          elementType: before(id)?.type,
          axes,
          anchorId,
          via: via ?? reached.get(id)?.via ?? rootOf(id),
        },
      ];
    }
  }

  return {
    ops,
    coupled: gesture.followsAlignments ? [...seen] : undefined,
  };
};
