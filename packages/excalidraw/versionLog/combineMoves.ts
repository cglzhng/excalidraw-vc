/**
 * Combine a move with the move of the same thing right before it in the log,
 * and likewise a resize with a resize.
 *
 * Nudging an element into place or to size is one change to the user however
 * many drags or arrow-key presses it took, so a Moment that only moves what
 * the Moment before it moved, or only resizes what that one resized, is
 * folded into it (`VersionLog.ingest`). Undo still takes the drags back one
 * by one: the combined Moment keeps the one it replaced
 * (`LogMoment.previous`).
 *
 * The two are combined op by op: each takes its start from the first and its
 * end from the second. Followers are merged by element, whatever each was in
 * either drag — an aligned partner that moved in one and was stretched in the
 * other was resized by the two together, and an arrow's points come from the
 * first's start and the second's end.
 */

import type { ExcalidrawElement } from "@excalidraw/element/types";

import { composeMatrix, fixedPoint, translationMatrix } from "./transform";
import { getOperationElementIds } from "./types";

import type {
  ConsequentOp,
  HeldElement,
  LogMoment,
  LogOperation,
  TextLayoutChange,
} from "./types";

type GetElement = (id: string) => ExcalidrawElement | undefined;

/** Float noise: replay re-derives followers, so a position can come back
 * this far from the one recorded. */
const EPSILON = 1e-6;

type Op<K extends LogOperation["kind"]> = Extract<LogOperation, { kind: K }>;

/** What a gesture moves or resizes, as a key two Moments can be compared by,
 * or `null` if it does anything else. */
const targetOf = (op: LogOperation): string | null => {
  switch (op.kind) {
    case "move":
      return `move:${op.elementId}`;
    case "resize":
    case "arrow-resize":
      return `resize:${op.elementId}`;
    case "move-group":
    case "resize-group":
      return `${op.kind}:${op.groupId}:${[...op.elementIds].sort().join(",")}`;
    default:
      return null;
  }
};

/**
 * What the ops move or resize, as one key, or `null` if any of them does
 * anything else. Followers aren't in it: which partners came along is up to
 * the solver, not the user.
 */
export const movementTargets = (
  operations: readonly LogOperation[],
): string | null => {
  const targets: string[] = [];
  for (const op of operations) {
    const target = targetOf(op);
    if (target == null) {
      return null;
    }
    targets.push(target);
  }
  return targets.length > 0 ? targets.sort().join("|") : null;
};

type Box = { x?: number; y?: number; width?: number; height?: number };
const BOX_KEYS = ["x", "y", "width", "height"] as const;

const startBox = (op: LogOperation): Box | null => {
  switch (op.kind) {
    case "move":
      return { ...op.from };
    case "resize":
      return { ...op.fromPosition, ...op.from };
    case "arrow-resize":
      return { ...op.from };
    default:
      return null;
  }
};

const endBox = (op: LogOperation): Box | null => {
  switch (op.kind) {
    case "move":
      return { ...op.to };
    case "resize":
      return { ...op.toPosition, ...op.to };
    case "arrow-resize":
      return { ...op.to };
    default:
      return null;
  }
};

/**
 * Where each element the Moment moved began (`side` "start") or ended, as
 * far as its ops say: its own ops' and its followers', but not what only
 * followed a binding — an arrow, which a replay re-places from its bindings,
 * or a label, which it refits.
 */
const boxes = (moment: LogMoment, side: "start" | "end") => {
  const found = new Map<string, Box>();
  const note = (op: LogOperation) => {
    const box = side === "start" ? startBox(op) : endBox(op);
    if (box && "elementId" in op) {
      found.set(op.elementId, box);
    } else if (op.kind === "move-group") {
      const positions = side === "start" ? op.fromPositions : op.toPositions;
      for (const [id, position] of Object.entries(positions)) {
        found.set(id, { ...position });
      }
    }
  };
  for (const op of moment.operations) {
    note(op);
    if ("consequentOps" in op) {
      op.consequentOps
        ?.filter((c) => c.consequenceReason?.kind !== "binding")
        .forEach(note);
    }
  }
  return found;
};

/**
 * Whether `next` starts where `prev` left everything it moved. A skip, a
 * reassignment or a jump in between can have put an element somewhere else,
 * and then the two gestures don't add up to one: the combined change would
 * cover ground neither of them did. `getElement` reads the scene after
 * `next`, which has where `next` began for whatever it didn't move.
 */
const isContinuous = (
  prev: LogMoment,
  next: LogMoment,
  getElement: GetElement,
): boolean => {
  const nextStarts = boxes(next, "start");
  return [...boxes(prev, "end")].every(([id, end]) => {
    const element = getElement(id);
    const start = nextStarts.get(id);
    return (
      !!element &&
      BOX_KEYS.every(
        (key) =>
          end[key] === undefined ||
          Math.abs((start?.[key] ?? element[key]) - end[key]!) <= EPSILON,
      )
    );
  });
};

const mergeTextLayout = (
  prev: TextLayoutChange | undefined,
  next: TextLayoutChange | undefined,
): TextLayoutChange | undefined =>
  prev || next
    ? { before: (prev ?? next)!.before, after: (next ?? prev)!.after }
    : undefined;

/** A move or resize of one element, from `prev`'s start to `next`'s end. */
const combineBoxes = (
  prev: Op<"move" | "resize">,
  next: Op<"move" | "resize">,
): LogOperation => {
  // a move says nothing of size, which the other op has
  const start = { ...startBox(next), ...startBox(prev) };
  const end = { ...endBox(prev), ...endBox(next) };
  const from = { x: start.x!, y: start.y! };
  const to = { x: end.x!, y: end.y! };
  const resized =
    start.width !== undefined &&
    end.width !== undefined &&
    (Math.abs(start.width - end.width) > EPSILON ||
      Math.abs(start.height! - end.height!) > EPSILON);
  if (!resized) {
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    return {
      kind: "move",
      elementId: next.elementId,
      elementType: next.elementType,
      from,
      to,
      dx,
      dy,
      transform: translationMatrix(dx, dy),
    };
  }
  const transform = composeMatrix(next.transform, prev.transform);
  const textLayout = mergeTextLayout(
    prev.kind === "resize" ? prev.textLayout : undefined,
    next.kind === "resize" ? next.textLayout : undefined,
  );
  return {
    kind: "resize",
    elementId: next.elementId,
    elementType: next.elementType,
    from: { width: start.width!, height: start.height! },
    to: { width: end.width!, height: end.height! },
    fromPosition: from,
    toPosition: to,
    scaleX: start.width === 0 ? 1 : end.width! / start.width!,
    scaleY: start.height === 0 ? 1 : end.height! / start.height!,
    center: fixedPoint(transform),
    transform,
    ...(textLayout && { textLayout }),
  };
};

/** `prev` and `next` as one op, leaving out followers, or `null` if they
 * aren't two of a kind that adds up. */
const combineOp = (
  prev: LogOperation,
  next: LogOperation,
): LogOperation | null => {
  const isBox = (op: LogOperation): op is Op<"move" | "resize"> =>
    op.kind === "move" || op.kind === "resize";
  if (isBox(prev) && isBox(next)) {
    return combineBoxes(prev, next);
  }
  if (prev.kind === "arrow-resize" && next.kind === "arrow-resize") {
    const transform = composeMatrix(next.transform, prev.transform);
    return {
      ...next,
      from: prev.from,
      scaleX: prev.scaleX * next.scaleX,
      scaleY: prev.scaleY * next.scaleY,
      center: fixedPoint(transform),
      transform,
    };
  }
  if (prev.kind === "arrow-edit-points" && next.kind === "arrow-edit-points") {
    // an origin is recorded only by the op that moved it
    return {
      ...next,
      before: prev.before,
      beforeOrigin: prev.beforeOrigin ?? next.beforeOrigin,
      afterOrigin: next.afterOrigin ?? prev.afterOrigin,
    };
  }
  if (prev.kind === "move-group" && next.kind === "move-group") {
    const dx = prev.dx + next.dx;
    const dy = prev.dy + next.dy;
    return {
      ...next,
      fromPositions: { ...next.fromPositions, ...prev.fromPositions },
      toPositions: { ...prev.toPositions, ...next.toPositions },
      dx,
      dy,
      transform: translationMatrix(dx, dy),
    };
  }
  if (prev.kind === "resize-group" && next.kind === "resize-group") {
    const transform = composeMatrix(next.transform, prev.transform);
    const textLayouts: Record<string, TextLayoutChange> = {};
    for (const id of new Set([
      ...Object.keys(prev.textLayouts ?? {}),
      ...Object.keys(next.textLayouts ?? {}),
    ])) {
      textLayouts[id] = mergeTextLayout(
        prev.textLayouts?.[id],
        next.textLayouts?.[id],
      )!;
    }
    return {
      ...next,
      scaleX: prev.scaleX * next.scaleX,
      scaleY: prev.scaleY * next.scaleY,
      center: fixedPoint(transform),
      transform,
      ...(Object.keys(textLayouts).length > 0 && { textLayouts }),
    };
  }
  return null;
};

const followerKey = (op: LogOperation) =>
  getOperationElementIds(op).join(",");

/** The two ops' followers, merged by element, or `null` if one followed in
 * ways that don't add up. An arrow's that don't take the later one: replay
 * re-places its ends from its bindings either way. */
const mergeFollowers = (
  prev: readonly ConsequentOp[],
  next: readonly ConsequentOp[],
): ConsequentOp[] | null => {
  const nextByKey = new Map(next.map((op) => [followerKey(op), op]));
  const merged: ConsequentOp[] = [];
  for (const op of prev) {
    const later = nextByKey.get(followerKey(op));
    nextByKey.delete(followerKey(op));
    if (!later) {
      merged.push(op);
      continue;
    }
    const combined = combineOp(op, later);
    if (!combined) {
      if (later.consequenceReason?.kind !== "binding") {
        return null;
      }
      merged.push(later);
      continue;
    }
    merged.push({
      ...combined,
      consequenceReason: later.consequenceReason ?? op.consequenceReason,
      via: later.via ?? op.via,
    });
  }
  return [...merged, ...nextByKey.values()];
};

/** What anchors held in either drag, by element: the later's anchor and
 * path, on every axis either held it on. */
const mergeHeld = (
  prev: readonly HeldElement[],
  next: readonly HeldElement[],
): HeldElement[] => {
  const merged = new Map(prev.map((held) => [held.elementId, held]));
  for (const held of next) {
    const earlier = merged.get(held.elementId);
    merged.set(held.elementId, {
      ...held,
      axes: [...new Set([...(earlier?.axes ?? []), ...held.axes])],
    });
  }
  return [...merged.values()];
};

/** Whether `op`, combined, takes its element back where it began, or adds
 * up to a move where it was two resizes. */
const isUndone = (op: LogOperation) => {
  switch (op.kind) {
    case "move":
    case "move-group":
      return Math.abs(op.dx) <= EPSILON && Math.abs(op.dy) <= EPSILON;
    case "arrow-resize":
    case "resize-group":
      return (
        Math.abs(op.scaleX - 1) <= EPSILON && Math.abs(op.scaleY - 1) <= EPSILON
      );
    default:
      return false;
  }
};

/**
 * `next` folded into `prev`, if it only moves what `prev` moved or resizes
 * what it resized, starting where `prev` left everything; otherwise `null`.
 * The combined Moment keeps `prev`'s id, and `prev` as the version undo
 * steps back to. `getElement` reads the scene after `next`.
 *
 * A gesture that exactly takes back the one before it, or two resizes that
 * add up to a move, stay apart rather than saying that.
 */
export const combineMoments = (
  prev: LogMoment,
  next: LogMoment,
  getElement: GetElement,
): LogMoment | null => {
  const targets = movementTargets(next.operations);
  if (
    targets == null ||
    targets !== movementTargets(prev.operations) ||
    !isContinuous(prev, next, getElement)
  ) {
    return null;
  }
  const prevByTarget = new Map(prev.operations.map((op) => [targetOf(op), op]));
  const operations: LogOperation[] = [];
  for (const op of next.operations) {
    const earlier = prevByTarget.get(targetOf(op))!;
    const combined = combineOp(earlier, op);
    const followers = mergeFollowers(
      ("consequentOps" in earlier && earlier.consequentOps) || [],
      ("consequentOps" in op && op.consequentOps) || [],
    );
    if (!combined || !followers || isUndone(combined)) {
      return null;
    }
    const held = mergeHeld(
      ("heldElements" in earlier && earlier.heldElements) || [],
      ("heldElements" in op && op.heldElements) || [],
    );
    operations.push({
      ...combined,
      ...(followers.length > 0 && { consequentOps: followers }),
      ...(held.length > 0 && { heldElements: held }),
    } as LogOperation);
  }
  if (movementTargets(operations) !== targets) {
    return null;
  }
  const coupled = new Set([...(prev.coupled ?? []), ...(next.coupled ?? [])]);
  return {
    id: prev.id,
    timestamp: next.timestamp,
    operations,
    counts: {
      create: 0,
      update: new Set(operations.flatMap(getOperationElementIds)).size,
      delete: 0,
    },
    ...(coupled.size > 0 && { coupled: [...coupled] }),
    previous: prev,
    delta: next.delta,
  };
};
