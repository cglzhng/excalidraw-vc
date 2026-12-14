/**
 * Inverse undo: taking a Moment back *on top* of everything after it,
 * rather than replaying the log without it.
 *
 * The log's skip is script undo — the Moments after the skipped one replay
 * as though it never happened, so a later drag that carried a partner
 * through a skipped lock no longer carries it. Its inverse leaves history
 * alone and appends a Moment that does the opposite (`inverseMoment`),
 * made by a conflict resolution rather than recorded from a change: every
 * later Moment replays as it was recorded, and only then is the change
 * taken back. It goes at the head of the log, so the Moments made after it
 * were made without the change, as they would have been.
 *
 * Added op kind by op kind, as each gets a conflict of its own. A Moment
 * holding an op with no inverse here has none, since keeping it active for
 * the op that has one would keep the rest of it too.
 */

import { StoreDelta } from "@excalidraw/element";

import type { ExcalidrawElement } from "@excalidraw/element/types";

import { drawsDifferently } from "./conflictPicking";
import { getOperationElementIds } from "./types";

import type { SceneSnapshot } from "./applyOps";
import type { LogMoment, LogOperation } from "./types";

/**
 * Whether skipping a Moment and taking it back on top leave anything drawn
 * differently, `skipped` and `kept` being the two replays — the only case
 * worth asking about. The link fields are left out of it: both end without
 * the change, though not necessarily in the same order.
 */
export const inverseMatters = (
  skipped: SceneSnapshot,
  kept: SceneSnapshot,
): boolean => {
  const withoutLinks = (el: ExcalidrawElement) => ({
    ...el,
    alignments: undefined,
    gapAlignments: undefined,
  });
  for (const id of new Set([...skipped.keys(), ...kept.keys()])) {
    const a = skipped.get(id);
    const b = kept.get(id);
    if (!a || !b) {
      if (!(a ?? b)!.isDeleted) {
        return true;
      }
      continue;
    }
    if (drawsDifferently(withoutLinks(a), withoutLinks(b))) {
      return true;
    }
  }
  return false;
};

/** The op that takes `op` back, or `null` if there is none yet. */
const inverseOp = (op: LogOperation): LogOperation | null => {
  switch (op.kind) {
    // applied as the difference between its sides (`applyOps.ts`), so the
    // sides swapped take back exactly the links it added and removed
    case "alignment":
      return {
        ...op,
        action: op.action === "lock" ? "unlock" : "lock",
        before: op.after,
        after: op.before,
      } as LogOperation;
    // an anchor held through the later Moments, then let go, or the reverse
    case "alignment-anchor":
      return { ...op, anchored: !op.anchored };
    default:
      return null;
  }
};

/**
 * A Moment taking `moment` back on top of the log, or `null` if one of its
 * ops has no inverse. Its ops are the inverses in reverse order, as undoing
 * a sequence runs it backwards.
 */
export const inverseMoment = (moment: LogMoment): LogMoment | null => {
  const operations: LogOperation[] = [];
  for (const op of [...moment.operations].reverse()) {
    const inverse = inverseOp(op);
    if (!inverse) {
      return null;
    }
    operations.push(inverse);
  }
  const delta = StoreDelta.empty();
  return {
    id: delta.id,
    timestamp: Date.now(),
    operations,
    counts: {
      create: 0,
      update: new Set(operations.flatMap(getOperationElementIds)).size,
      delete: 0,
    },
    undoes: moment.id,
    delta,
  };
};
