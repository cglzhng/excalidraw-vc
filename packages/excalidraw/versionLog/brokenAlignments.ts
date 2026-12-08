/**
 * The hard alignments a replayed scene no longer satisfies.
 *
 * Replay reproduces followers from what was recorded rather than running
 * the solver, so a link can stop holding: a stand-in's own later drag was
 * recorded while it had no partners to carry, and a skipped Moment can take
 * away a move that one side of a link depended on. Nothing repairs that
 * here — releasing or re-solving a link would change data the user hasn't
 * looked at — so a conflict-resolution session just shows them.
 *
 * A link can also name an element that isn't there: one a conflict left
 * dangling (a `dangle` remap) rather than dropped. Those are reported too.
 */

import { getElementBounds } from "@excalidraw/element";

import type {
  AlignmentEdge,
  ElementsMap,
} from "@excalidraw/element/types";

import { ALIGNMENT_HOLD_TOLERANCE, coordOf } from "./placement";

import type { SceneSnapshot } from "./applyOps";

export type BrokenAlignment =
  | {
      readonly kind: "edge";
      readonly axis: "x" | "y";
      readonly a: string;
      readonly aEdge: AlignmentEdge;
      readonly b: string;
      readonly bEdge: AlignmentEdge;
    }
  | {
      readonly kind: "gap";
      readonly axis: "x" | "y";
      readonly ids: readonly string[];
    }
  | {
      /** an edge link whose partner isn't live */
      readonly kind: "dangling-edge";
      readonly axis: "x" | "y";
      readonly ownerId: string;
      readonly selfEdge: AlignmentEdge;
      readonly missing: string;
    }
  | {
      /** a gap chain with members that aren't live */
      readonly kind: "dangling-gap";
      readonly axis: "x" | "y";
      readonly ids: readonly string[];
      readonly missing: readonly string[];
    };

export const isDanglingAlignment = (
  alignment: BrokenAlignment,
): alignment is Extract<
  BrokenAlignment,
  { kind: "dangling-edge" | "dangling-gap" }
> => alignment.kind === "dangling-edge" || alignment.kind === "dangling-gap";

/**
 * Every hard edge link whose two edges have come apart, every gap chain
 * whose gaps are no longer equal, and every link naming an element that
 * isn't live.
 */
export const findBrokenAlignments = (
  snapshot: SceneSnapshot,
): BrokenAlignment[] => {
  const elementsMap = snapshot as unknown as ElementsMap;
  const isLive = (id: string) => {
    const el = snapshot.get(id);
    return !!el && !el.isDeleted;
  };
  const rangeOf = (id: string, axis: "x" | "y") => {
    const el = snapshot.get(id);
    if (!el || el.isDeleted) {
      return null;
    }
    const [minX, minY, maxX, maxY] = getElementBounds(el, elementsMap);
    return (axis === "x" ? [minX, maxX] : [minY, maxY]) as [number, number];
  };

  const broken: BrokenAlignment[] = [];
  const seen = new Set<string>();
  for (const el of snapshot.values()) {
    if (el.isDeleted) {
      continue;
    }
    for (const link of el.alignments ?? []) {
      if (!isLive(link.elementId)) {
        // stored only on the survivor, so reached once
        broken.push({
          kind: "dangling-edge",
          axis: link.axis,
          ownerId: el.id,
          selfEdge: link.selfEdge,
          missing: link.elementId,
        });
        continue;
      }
      // stored on both partners, so each is reached twice
      const key = [`${el.id}:${link.selfEdge}`, `${link.elementId}:${link.otherEdge}`]
        .sort()
        .concat(link.axis)
        .join("|");
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      const own = rangeOf(el.id, link.axis);
      const partner = rangeOf(link.elementId, link.axis);
      if (
        own &&
        partner &&
        Math.abs(coordOf(own, link.selfEdge) - coordOf(partner, link.otherEdge)) >
          ALIGNMENT_HOLD_TOLERANCE
      ) {
        broken.push({
          kind: "edge",
          axis: link.axis,
          a: el.id,
          aEdge: link.selfEdge,
          b: link.elementId,
          bEdge: link.otherEdge,
        });
      }
    }

    for (const chain of el.gapAlignments ?? []) {
      // the identical record is stored on every member
      const key = `gap:${chain.axis}:${chain.ids.join(",")}`;
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      const missing = chain.ids.filter((id) => !isLive(id));
      if (missing.length > 0) {
        broken.push({
          kind: "dangling-gap",
          axis: chain.axis,
          ids: chain.ids,
          missing,
        });
        continue;
      }
      const spans = chain.ids.map((id) => rangeOf(id, chain.axis)!);
      const gaps = spans.slice(1).map((span, i) => span[0] - spans[i][1]);
      if (Math.max(...gaps) - Math.min(...gaps) > ALIGNMENT_HOLD_TOLERANCE) {
        broken.push({ kind: "gap", axis: chain.axis, ids: chain.ids });
      }
    }
  }
  return broken;
};
