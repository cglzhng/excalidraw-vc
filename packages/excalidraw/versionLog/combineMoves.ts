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
 * The two are combined as *entries*, before classification, rather than as
 * ops: each element's `before` comes from the first and its `after` from
 * the second, and the result is classified as though it had been one
 * gesture. Followers come along with no merging of their own, whatever
 * kinds of op they were — an aligned partner that moved in one drag and
 * stretched in the other, an arrow whose points changed in both, a label
 * refitted to its container.
 */

import type { ExcalidrawElement } from "@excalidraw/element/types";

import { isLabelFollow } from "./classify";

import type { LogEntry, LogMoment, LogOperation, LogPropertyMap } from "./types";

type GetElement = (id: string) => ExcalidrawElement | undefined;

/** Float noise: replay re-derives followers, so a position can come back
 * this far from the one recorded. */
const EPSILON = 1e-6;

const GEOMETRY_KEYS = ["x", "y", "width", "height", "angle"] as const;

/**
 * What a gesture moves or resizes, as a key two Moments can be compared by,
 * or `null` if it does anything else. Followers aren't in it: which partners
 * came along is up to the solver, not the user.
 */
export const movementTargets = (
  operations: readonly LogOperation[],
  entries: readonly LogEntry[],
  getElement: GetElement,
): string | null => {
  const entryOf = new Map(entries.map((entry) => [entry.elementId, entry]));
  const follows = (id: string) =>
    isLabelFollow(entryOf.get(id), entryOf, getElement);

  const targets: string[] = [];
  for (const op of operations) {
    switch (op.kind) {
      case "move":
        if (!follows(op.elementId)) {
          targets.push(`move:${op.elementId}`);
        }
        break;
      case "resize":
      case "arrow-resize":
        if (!follows(op.elementId)) {
          targets.push(`resize:${op.elementId}`);
        }
        break;
      case "move-group":
      case "resize-group": {
        const members = [...op.elementIds].sort().join(",");
        targets.push(`${op.kind}:${op.groupId}:${members}`);
        break;
      }
      case "raw":
        if (!follows(op.entry.elementId)) {
          return null;
        }
        break;
      default:
        return null;
    }
  }
  return targets.length > 0 ? targets.sort().join("|") : null;
};

/**
 * Whether `next` starts where `prev` left everything it changed. A skip, a
 * reassignment or a jump in between can have put an element somewhere else,
 * and then the two gestures don't add up to one: the combined change would
 * cover ground neither of them did.
 *
 * An arrow that only followed its bindings isn't asked: a replay re-places
 * it from them, not quite where the gesture left it, and would again. Nor is
 * a label that only followed its container, which a replay refits.
 */
const isContinuous = (
  prev: LogMoment,
  nextById: ReadonlyMap<string, LogEntry>,
  getElement: GetElement,
): boolean => {
  const own = new Set(
    prev.operations.flatMap((op) => {
      switch (op.kind) {
        case "move":
        case "resize":
        case "arrow-resize":
          return [op.elementId];
        case "move-group":
        case "resize-group":
          return op.elementIds;
        default:
          return [];
      }
    }),
  );
  const prevById = new Map(prev.entries.map((entry) => [entry.elementId, entry]));
  return prev.entries.every((entry) => {
    const element = getElement(entry.elementId);
    if (element == null) {
      return false;
    }
    if (element.type === "arrow" && !own.has(element.id)) {
      return true;
    }
    if (isLabelFollow(entry, prevById, getElement)) {
      return true;
    }
    const next = nextById.get(entry.elementId);
    return GEOMETRY_KEYS.every((key) => {
      if (!(key in entry.after)) {
        return true;
      }
      const start = next && key in next.before ? next.before[key] : element[key];
      return Math.abs(Number(start) - Number(entry.after[key])) <= EPSILON;
    });
  });
};

/** Structural, since the store diffs arrays such as `points` by reference. */
const valuesEqual = (a: unknown, b: unknown) =>
  a === b || JSON.stringify(a) === JSON.stringify(b);

const combineEntry = (prev: LogEntry, next: LogEntry): LogEntry => {
  const before: LogPropertyMap = { ...next.before, ...prev.before };
  const after: LogPropertyMap = { ...prev.after, ...next.after };
  // what the second gesture put back didn't change
  for (const key of Object.keys(before)) {
    if (key in after && valuesEqual(before[key], after[key])) {
      delete before[key];
      delete after[key];
    }
  }
  return { ...next, before, after };
};

/**
 * The entries of `prev` and `next` as one gesture's, or `null` if `next`
 * isn't a further move, or resize, of what `prev` moved or resized.
 * `nextOperations` is `next` as classified on its own; `getElement` reads
 * the scene after it.
 */
export const combineMovementEntries = (
  prev: LogMoment,
  next: readonly LogEntry[],
  nextOperations: readonly LogOperation[],
  getElement: GetElement,
): LogEntry[] | null => {
  const targets = movementTargets(nextOperations, next, getElement);
  if (
    targets == null ||
    targets !== movementTargets(prev.operations, prev.entries, getElement)
  ) {
    return null;
  }
  const nextById = new Map(next.map((entry) => [entry.elementId, entry]));
  if (!isContinuous(prev, nextById, getElement)) {
    return null;
  }

  const combined = prev.entries.map((entry) => {
    const following = nextById.get(entry.elementId);
    nextById.delete(entry.elementId);
    return following ? combineEntry(entry, following) : entry;
  });
  return [...combined, ...nextById.values()];
};
