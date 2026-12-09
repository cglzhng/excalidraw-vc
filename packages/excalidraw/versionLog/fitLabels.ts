/**
 * Fit container labels to their containers, as editing them live does.
 *
 * A label's layout is derived state, as bound arrow ends are
 * (`followBindings.ts`): its font size, wrapping and position follow from
 * the size its author picked (`baseFontSizeVC`) and the container's
 * geometry. The log records only the picked size (`changedKeys` in
 * `elementChangeOps.ts`), and whatever layout it does record was right for the
 * container as it was then. So replay computes the layout afresh, with the
 * live editor's own fit.
 *
 * Arrow and sticky note labels are left out, as they are from that fit
 * (`isAutoFitBoundText`), and replay as recorded.
 */

import {
  computeBoundTextPosition,
  getFittedBoundTextLayout,
  isAutoFitBoundText,
  isBoundToContainer,
} from "@excalidraw/element";

import type {
  ElementsMap,
  ExcalidrawTextElementWithContainer,
  OrderedExcalidrawElement,
} from "@excalidraw/element/types";

/** The scene snapshot of `applyOps.ts`, which imports this module. */
type Snapshot = Map<string, OrderedExcalidrawElement>;

/** Float noise: a label moved along with its container is already placed. */
const EPSILON = 1e-6;

/**
 * Fit and place every label that is itself in `changedIds`, or whose
 * container is. Returns the ids of the labels it rewrote.
 */
export const fitLabels = (
  scene: Snapshot,
  changedIds: ReadonlySet<string>,
): string[] => {
  const rewritten: string[] = [];
  const elementsMap = scene as unknown as ElementsMap;
  for (const el of Array.from(scene.values())) {
    if (
      el.isDeleted ||
      !isBoundToContainer(el) ||
      !isAutoFitBoundText(el, elementsMap) ||
      (!changedIds.has(el.id) && !changedIds.has(el.containerId))
    ) {
      continue;
    }
    const container = scene.get(el.containerId)!;
    if (container.isDeleted || !el.originalText) {
      continue;
    }

    const layout = getFittedBoundTextLayout(container, el);
    const position = computeBoundTextPosition(
      container,
      { ...el, ...layout } as ExcalidrawTextElementWithContainer,
      elementsMap,
    );
    const differs = (key: "x" | "y" | "width" | "height" | "fontSize") =>
      !(Math.abs({ ...layout, ...position }[key] - el[key]) <= EPSILON);
    if (
      layout.text === el.text &&
      !differs("fontSize") &&
      !differs("width") &&
      !differs("height") &&
      !differs("x") &&
      !differs("y")
    ) {
      continue;
    }
    scene.set(el.id, {
      ...el,
      ...layout,
      ...position,
      version: el.version + 1,
    } as OrderedExcalidrawElement);
    rewritten.push(el.id);
  }
  return rewritten;
};
