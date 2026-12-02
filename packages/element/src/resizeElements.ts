import {
  pointCenter,
  normalizeRadians,
  pointFrom,
  pointRotateRads,
  type Radians,
  type LocalPoint,
} from "@excalidraw/math";

import {
  SHIFT_LOCKING_ANGLE,
  STICKY_NOTE_MIN_SIZE,
  getSizeFromPoints,
  rescalePoints,
  getFontString,
} from "@excalidraw/common";

import type { GlobalPoint } from "@excalidraw/math";

import type { PointerDownState } from "@excalidraw/excalidraw/types";

import type { Mutable } from "@excalidraw/common/utility-types";

import {
  getAlignmentResizeEffects,
  propagateAlignmentsAfterResize,
} from "./alignment";
import { clampSizeToAlignments } from "./gapAlignment";

import type { ClampBlame, ClampBlames } from "./gapAlignment";
import {
  getArrowLocalFixedPoints,
  unbindBindingElement,
  updateBoundElements,
} from "./binding";
import {
  getElementAbsoluteCoords,
  getCommonBounds,
  getResizedElementAbsoluteCoords,
  getCommonBoundingBox,
  getElementBounds,
} from "./bounds";
import { LinearElementEditor } from "./linearElementEditor";
import {
  getBoundTextElement,
  getBoundTextElementId,
  getContainerElement,
  handleBindTextResize,
  getBoundTextMaxWidth,
  computeBoundTextPosition,
  fitBoundTextToContainer,
  getMinFontSize,
  getScaledBoundTextFont,
  isAutoFitBoundText,
} from "./textElement";
import {
  getMinTextElementWidth,
  measureText,
  getApproxMinLineWidth,
  getApproxMinLineHeight,
} from "./textMeasurements";
import { wrapText } from "./textWrapping";

import {
  isArrowElement,
  isBindingElement,
  isBoundToContainer,
  isElbowArrow,
  isFrameLikeElement,
  isFreeDrawElement,
  isImageElement,
  isLinearElement,
  isStickyNoteElement,
  isTextElement,
} from "./typeChecks";

import { isInGroup } from "./groups";
import {
  getStickyNoteMinSize,
  getStickyNoteResizeIntent,
  updateStickyNoteLayout,
} from "./stickyNote";

import type { RenderEnvironment } from "./renderEnvironment";

import type { Scene } from "./Scene";

import type { BoundingBox } from "./bounds";
import type {
  MaybeTransformHandleType,
  TransformHandleDirection,
} from "./transformHandles";
import type {
  ExcalidrawLinearElement,
  ExcalidrawTextElement,
  NonDeletedExcalidrawElement,
  NonDeleted,
  ExcalidrawElement,
  ExcalidrawTextElementWithContainer,
  ExcalidrawImageElement,
  ElementsMap,
  ExcalidrawElbowArrowElement,
  ExcalidrawArrowElement,
} from "./types";
import type { ElementUpdate } from "./mutateElement";

// Returns true when transform (resizing/rotation) happened
/**
 * The smallest extent a resize may leave an element with.
 *
 * Upstream lets a handle cross the opposite edge, flipping the element
 * and passing a negative width or height down to be normalised further
 * on. Alignment cannot follow that: mid-flip an element's min edge sits
 * above its max, so every link recorded against an edge names the other
 * one and every gap the element bounds runs backwards — the same
 * objection the drag path makes to a chain reordering past contact.
 *
 * Held for **every** single-element resize rather than only for aligned
 * ones. A handle that stops at the far edge on some shapes and folds
 * through it on others is harder to predict than either rule on its own,
 * and the alignment an element carries isn't visible in the gesture.
 * Flipping stays available through the flip actions.
 */
const MIN_RESIZE_EXTENT = 2;

const clampSizeToMinimumExtent = (size: {
  nextWidth: number;
  nextHeight: number;
}) => ({
  nextWidth: Math.max(size.nextWidth, MIN_RESIZE_EXTENT),
  nextHeight: Math.max(size.nextHeight, MIN_RESIZE_EXTENT),
});

/**
 * The same refusal for a multi-element resize, where neither half of it
 * transfers directly.
 *
 * The **floor** is a bound on the box's *scale*, not its size: the
 * selection scales as one, so the narrowest member reaches the minimum
 * first, and holding the box itself at `MIN_RESIZE_EXTENT` would instead
 * put every member far below it. Members with no extent on an axis — a
 * vertical line has no width — are skipped rather than divided by; they
 * are already as small as they can get and scaling can't change that.
 *
 * The **fold-through** can't be stopped by a floor at all. The box size
 * is an absolute distance from the anchor, so past the crossing it grows
 * again while `flipByX` / `flipByY` mirror the selection. Those flags are
 * therefore what says the pointer has crossed, and the axis is pinned at
 * its floor and the flip dropped — matching the single-element path, and
 * for the same reason: a mirrored element has its min and max edges
 * swapped, so every stored edge link on it reads the wrong edge from then
 * on and jumps by the element's width.
 */
const clampMultiElementResize = (
  next: {
    nextWidth: number;
    nextHeight: number;
    flipByX: boolean;
    flipByY: boolean;
  },
  selectedElements: readonly NonDeletedExcalidrawElement[],
  originalElements: ElementsMap,
  box: BoundingBox,
  shouldMaintainAspectRatio: boolean,
) => {
  /** The scale at which the first member of the selection reaches the
   * floor on this dimension, or 0 if none of them has any extent there
   * — a vertical line never gets narrower than it already is. Also which
   * member that is, since it is the one a held floor blames. */
  const minScaleFor = (dimension: "width" | "height") => {
    let least = Infinity;
    let narrowest: string | null = null;
    for (const element of selectedElements) {
      const extent = (originalElements.get(element.id) ?? element)[dimension];
      if (extent > 0 && extent < least) {
        least = extent;
        narrowest = element.id;
      }
    }
    return {
      scale: least === Infinity ? 0 : MIN_RESIZE_EXTENT / least,
      narrowest,
    };
  };
  const extentBlame = (
    axis: "x" | "y",
    elementId: string | null,
  ): ClampBlame | null =>
    elementId ? { kind: "extent", axis, elementId } : null;

  const width = minScaleFor("width");
  const height = minScaleFor("height");

  if (shouldMaintainAspectRatio) {
    // One scale drives both dimensions, so the floor has to be a floor on
    // *it*: flooring the two sides independently would change the ratio
    // the gesture exists to preserve.
    const floor =
      width.scale >= height.scale
        ? { ...width, axis: "x" as const }
        : { ...height, axis: "y" as const };
    const requested =
      box.width > 0
        ? Math.abs(next.nextWidth) / box.width
        : box.height > 0
        ? Math.abs(next.nextHeight) / box.height
        : 1;
    // That scale is the larger of two absolute ratios, so it starts
    // growing again as soon as the pointer passes the anchor on *either*
    // axis — and it feeds both dimensions. So a crossing anywhere pins
    // the whole box, not just the axis whose own flag is set.
    const held = next.flipByX || next.flipByY || requested < floor.scale;
    const scale = held ? floor.scale : requested;
    const blame = held ? extentBlame(floor.axis, floor.narrowest) : null;
    return {
      nextWidth: box.width * scale,
      nextHeight: box.height * scale,
      flipByX: false,
      flipByY: false,
      blame: {
        x: floor.axis === "x" ? blame : null,
        y: floor.axis === "y" ? blame : null,
      },
    };
  }

  // Without a shared scale the two dimensions are read off their own
  // axis, so each is held on its own.
  const floorWidth = box.width * width.scale;
  const floorHeight = box.height * height.scale;
  const requestedWidth = next.flipByX ? 0 : next.nextWidth;
  const requestedHeight = next.flipByY ? 0 : next.nextHeight;

  return {
    nextWidth: Math.max(requestedWidth, floorWidth),
    nextHeight: Math.max(requestedHeight, floorHeight),
    flipByX: false,
    flipByY: false,
    blame: {
      x: requestedWidth < floorWidth ? extentBlame("x", width.narrowest) : null,
      y:
        requestedHeight < floorHeight
          ? extentBlame("y", height.narrowest)
          : null,
    },
  };
};

/**
 * Hold a proposed size at its original value on any dimension the alignments
 * cannot accommodate at all — one where no displacement of anything satisfies
 * the constraints, which is now the only reason a resize is refused.
 *
 * Far fewer dimensions than before the engine could answer with a size change.
 * A pair locked at two places on one axis used to pin that axis outright,
 * because a partner could only ever be translated and one translation cannot
 * meet two demands; the partner now changes size to meet both.
 *
 * A width maps to the x axis and a height to y only while the element is
 * unrotated: once rotated, either dimension moves both bounds, so a freeze on
 * either axis has to freeze both dimensions. Same for a maintained aspect
 * ratio, where changing one dimension changes the other.
 */
const clampSizeToFrozenAlignmentAxes = (
  size: { nextWidth: number; nextHeight: number },
  original: { width: number; height: number },
  resizedIds: Set<string>,
  elementsMap: ElementsMap,
  opts: {
    rotated: boolean;
    shouldMaintainAspectRatio: boolean;
    handle: string | false;
    shouldResizeFromCenter: boolean;
    /** members scale as one box, so the handle doesn't say which of an
     * individual member's edges hold still */
    boxScaled: boolean;
  },
): { nextWidth: number; nextHeight: number } => {
  const { frozen } = getAlignmentResizeEffects(resizedIds, elementsMap, {
    handle: opts.handle,
    shouldResizeFromCenter: opts.shouldResizeFromCenter,
    allEdgesMove: opts.rotated || opts.boxScaled,
  });
  if (!frozen.x && !frozen.y) {
    return size;
  }
  const coupled =
    opts.rotated || opts.shouldMaintainAspectRatio
      ? frozen.x || frozen.y
      : false;
  return {
    nextWidth: coupled || frozen.x ? original.width : size.nextWidth,
    nextHeight: coupled || frozen.y ? original.height : size.nextHeight,
  };
};

export const transformElements = (
  originalElements: PointerDownState["originalElements"],
  transformHandleType: MaybeTransformHandleType,
  selectedElements: readonly NonDeletedExcalidrawElement[],
  scene: Scene,
  shouldRotateWithDiscreteAngle: boolean,
  shouldResizeFromCenter: boolean,
  shouldMaintainAspectRatio: boolean,
  pointerX: number,
  pointerY: number,
  centerX: number,
  centerY: number,
  renderEnvironment?: RenderEnvironment,
  /** told what the resize is resting against, where a floor or an
   * alignment clamp stopped it short of the pointer */
  onClampBlame?: (blame: ClampBlames) => void,
): boolean => {
  const elementsMap = scene.getNonDeletedElementsMap();
  if (selectedElements.length === 1) {
    const [element] = selectedElements;
    if (transformHandleType === "rotation") {
      if (!isElbowArrow(element)) {
        rotateSingleElement(
          element,
          scene,
          pointerX,
          pointerY,
          shouldRotateWithDiscreteAngle,
        );
        updateBoundElements(element, scene, { renderEnvironment });
      }
    } else if (transformHandleType) {
      const elementId = selectedElements[0].id;
      const latestElement = elementsMap.get(elementId);
      const origElement = originalElements.get(elementId);

      if (latestElement && origElement) {
        const proposed = getNextSingleWidthAndHeightFromPointer(
          latestElement,
          origElement,
          transformHandleType,
          pointerX,
          pointerY,
          {
            shouldMaintainAspectRatio,
            shouldResizeFromCenter,
          },
        );
        const { nextWidth, nextHeight, blame } = clampSizeToAlignments(
          clampSizeToFrozenAlignmentAxes(
            // first, so nothing downstream has to reason about an
            // element whose edges have crossed over
            clampSizeToMinimumExtent(proposed),
            origElement,
            new Set([elementId]),
            elementsMap,
            {
              rotated: latestElement.angle !== 0,
              shouldMaintainAspectRatio,
              handle: transformHandleType,
              shouldResizeFromCenter,
              boxScaled: false,
            },
          ),
          origElement,
          originalElements,
          elementsMap,
          {
            handle: transformHandleType,
            shouldResizeFromCenter,
            minDriverExtent: MIN_RESIZE_EXTENT,
            scalesDriverLabel: shouldMaintainAspectRatio,
          },
        );
        let heldAtMinimum = { x: false, y: false };
        const resized = resizeSingleElement(
          nextWidth,
          nextHeight,
          latestElement,
          origElement,
          originalElements,
          scene,
          transformHandleType,
          {
            shouldMaintainAspectRatio,
            shouldResizeFromCenter,
            renderEnvironment,
            onHeldAtMinimum: (held) => {
              heldAtMinimum = held;
            },
          },
        );
        // A floor is blamed only where it is what the size ended at — a
        // frozen axis puts the size back to where it started instead, and
        // the refusal says why. The element's own minimum is checked after
        // `MIN_RESIZE_EXTENT`, so where it holds, it is the one that did.
        const floorBlame = (
          axis: "x" | "y",
          requested: number,
          held: number,
        ): ClampBlame | null =>
          heldAtMinimum[axis] ||
          (requested < MIN_RESIZE_EXTENT && held === MIN_RESIZE_EXTENT)
            ? { kind: "extent", axis, elementId }
            : null;
        onClampBlame?.({
          x: blame.x ?? floorBlame("x", proposed.nextWidth, nextWidth),
          y: blame.y ?? floorBlame("y", proposed.nextHeight, nextHeight),
        });

        // Hard alignment: drag partners aligned to this element so the
        // shared edge follows the resize, and restore any equal gaps the
        // new size broke. Handed the gesture rather than left to measure
        // it: alignment may move the edge this handle holds, and reading
        // the driver's own geometry back would mistake that for the
        // gesture (see `ResizeIntent`). A frame that resized nothing moves
        // no partners either.
        if (resized) {
          propagateAlignmentsAfterResize(
            originalElements,
            new Set([elementId]),
            scene,
            // A rotated element's bounds are not its width and height, so a
            // proposed length says nothing about how far its bounds moved.
            // Those seeds stay measured, as they were before.
            latestElement.angle === 0
              ? {
                  opts: {
                    handle: transformHandleType,
                    shouldResizeFromCenter,
                    allEdgesMove: false,
                  },
                  length: { x: resized.width, y: resized.height },
                }
              : undefined,
          );
        }
      }
    }
    if (isTextElement(element)) {
      updateBoundElements(element, scene, { renderEnvironment });
    }
    return true;
  } else if (selectedElements.length > 1) {
    if (transformHandleType === "rotation") {
      rotateMultipleElements(
        originalElements,
        selectedElements,
        scene,
        pointerX,
        pointerY,
        shouldRotateWithDiscreteAngle,
        centerX,
        centerY,
        renderEnvironment,
      );
      return true;
    } else if (transformHandleType) {
      const next = getNextMultipleWidthAndHeightFromPointer(
        selectedElements,
        originalElements,
        elementsMap,
        transformHandleType,
        pointerX,
        pointerY,
        {
          shouldMaintainAspectRatio,
          shouldResizeFromCenter,
        },
      );
      const { originalBoundingBox } = next;
      const held = clampMultiElementResize(
        next,
        selectedElements,
        originalElements,
        originalBoundingBox,
        shouldMaintainAspectRatio,
      );
      const { flipByX, flipByY } = held;
      // The selection scales as one box, so a freeze from any member
      // holds the whole box — and a rotated member couples both
      // dimensions for everyone.
      const resizedIds = new Set(selectedElements.map((el) => el.id));
      const { nextWidth, nextHeight } = clampSizeToFrozenAlignmentAxes(
        held,
        originalBoundingBox,
        resizedIds,
        elementsMap,
        {
          rotated: selectedElements.some((el) => el.angle !== 0),
          shouldMaintainAspectRatio,
          handle: transformHandleType,
          shouldResizeFromCenter,
          boxScaled: true,
        },
      );
      onClampBlame?.({
        x: nextWidth === held.nextWidth ? held.blame.x : null,
        y: nextHeight === held.nextHeight ? held.blame.y : null,
      });

      resizeMultipleElements(
        selectedElements,
        elementsMap,
        transformHandleType,
        scene,
        originalElements,
        {
          shouldResizeFromCenter,
          shouldMaintainAspectRatio,
          flipByX,
          flipByY,
          nextWidth,
          nextHeight,
          originalBoundingBox,
          renderEnvironment,
        },
      );

      // Hard alignment: drag partners aligned to any resized element so
      // their shared edges follow the resize, and restore any equal gaps
      // the new sizes broke.
      propagateAlignmentsAfterResize(originalElements, resizedIds, scene);

      return true;
    }
  }
  return false;
};

const rotateSingleElement = (
  element: NonDeletedExcalidrawElement,
  scene: Scene,
  pointerX: number,
  pointerY: number,
  shouldRotateWithDiscreteAngle: boolean,
) => {
  const [x1, y1, x2, y2] = getElementAbsoluteCoords(
    element,
    scene.getNonDeletedElementsMap(),
  );
  const cx = (x1 + x2) / 2;
  const cy = (y1 + y2) / 2;
  let angle: Radians;
  if (isFrameLikeElement(element)) {
    angle = 0 as Radians;
  } else {
    angle = ((5 * Math.PI) / 2 +
      Math.atan2(pointerY - cy, pointerX - cx)) as Radians;
    if (shouldRotateWithDiscreteAngle) {
      angle = (angle + SHIFT_LOCKING_ANGLE / 2) as Radians;
      angle = (angle - (angle % SHIFT_LOCKING_ANGLE)) as Radians;
    }
    angle = normalizeRadians(angle as Radians);
  }
  const boundTextElementId = getBoundTextElementId(element);

  let update: ElementUpdate<NonDeletedExcalidrawElement> = {
    angle,
  };

  if (isBindingElement(element)) {
    update = {
      ...update,
    } as ElementUpdate<NonDeletedExcalidrawElement>;

    if (element.startBinding) {
      unbindBindingElement(element, "start", scene);
    }
    if (element.endBinding) {
      unbindBindingElement(element, "end", scene);
    }
  }

  scene.mutateElement(element, update);

  if (boundTextElementId) {
    const textElement =
      scene.getElement<ExcalidrawTextElementWithContainer>(boundTextElementId);

    if (textElement && !isArrowElement(element)) {
      const { x, y } = computeBoundTextPosition(
        element,
        textElement,
        scene.getNonDeletedElementsMap(),
      );
      scene.mutateElement(textElement, {
        angle,
        x,
        y,
      });
    }
  }
};

export const rescalePointsInElement = (
  element: NonDeletedExcalidrawElement,
  width: number,
  height: number,
  normalizePoints: boolean,
) =>
  isLinearElement(element) || isFreeDrawElement(element)
    ? {
        points: rescalePoints(
          0,
          width,
          rescalePoints(1, height, element.points, normalizePoints),
          normalizePoints,
        ),
      }
    : {};

/**
 * VERSION-LOG: which of an arrow's endpoints a group transform must not move.
 *
 * An endpoint bound to an element that is *also* in the selection travels
 * with it, so the binding survives on its own. One bound to something
 * outside the selection does not: transforming it drags the endpoint off its
 * shape, which is what used to force an unbind. Those are pinned.
 *
 * Applies to elbow arrows too, but they are answered differently — see
 * {@link isFollowerElbowArrow}.
 */
const getPinnedArrowEndpoints = (
  element: NonDeletedExcalidrawElement,
  transformedIds: ReadonlySet<string>,
): { start: boolean; end: boolean } => {
  if (!isArrowElement(element)) {
    return { start: false, end: false };
  }
  return {
    start:
      !!element.startBinding &&
      !transformedIds.has(element.startBinding.elementId),
    end:
      !!element.endBinding && !transformedIds.has(element.endBinding.elementId),
  };
};

/**
 * Whether a group transform should leave this elbow arrow alone entirely and
 * let its bindings place it.
 *
 * An elbow arrow's whole route is derived — `updateElbowArrowPoints` rebuilds
 * it from the two bindings on every mutation — so there is no meaningful way
 * to transform it: the only correct geometry is whatever the router
 * produces. Transforming it anyway is what made a *still-bound* elbow arrow
 * drift visibly off its shape: the scaled endpoints stuck, because a
 * transformed arrow is passed to `updateBoundElements` as
 * `simultaneouslyUpdated`, which skips it on the assumption that it is
 * already being moved deliberately. Excluding it from the transform also
 * excludes it from that list, which is what lets the router run.
 */
const isFollowerElbowArrow = (
  element: NonDeletedExcalidrawElement,
  transformedIds: ReadonlySet<string>,
): boolean => {
  if (!isElbowArrow(element)) {
    return false;
  }
  const pinned = getPinnedArrowEndpoints(element, transformedIds);
  return pinned.start || pinned.end;
};

/**
 * Re-derives an arrow's geometry for a group transform, holding its pinned
 * endpoints still while the rest of its points follow `transformPoint`.
 *
 * Mirrors what dragging does (see `dragArrowFreePoints`): the free points
 * take the transform, the pinned ones keep the position their binding gave
 * them, and nothing has to be unbound. Points are read in the element's
 * unrotated frame — the same approximation `rescalePointsInElement` makes.
 */
const transformArrowFreePoints = (
  orig: NonDeletedExcalidrawElement & { points: ExcalidrawLinearElement["points"] },
  pinned: { start: boolean; end: boolean },
  transformPoint: (x: number, y: number) => [number, number],
) => {
  const lastIndex = orig.points.length - 1;
  const moved = orig.points.map(([px, py], idx) => {
    const [gx, gy] = [orig.x + px, orig.y + py];
    return (idx === 0 && pinned.start) || (idx === lastIndex && pinned.end)
      ? ([gx, gy] as [number, number])
      : transformPoint(gx, gy);
  });

  const [originX, originY] = moved[0];
  const points = moved.map(([gx, gy]) =>
    pointFrom<LocalPoint>(gx - originX, gy - originY),
  ) as ExcalidrawLinearElement["points"];

  return { x: originX, y: originY, points, ...getSizeFromPoints(points) };
};

export const measureFontSizeFromWidth = (
  element: NonDeleted<ExcalidrawTextElement>,
  elementsMap: ElementsMap,
  nextWidth: number,
  /** the size at the start of the gesture */
  origFontSize: number = element.fontSize,
): { size: number } | null => {
  // We only use width to scale font on resize
  let width = element.width;

  const hasContainer = isBoundToContainer(element);
  if (hasContainer) {
    const container = getContainerElement(element, elementsMap);
    if (container) {
      width = getBoundTextMaxWidth(container, element);
    }
  }
  const nextFontSize = element.fontSize * (nextWidth / width);
  if (nextFontSize < getMinFontSize(origFontSize)) {
    return null;
  }

  return {
    size: nextFontSize,
  };
};

/**
 * Whether a resize would leave `container` too small for its label at any
 * size the label is allowed to be, so that the label would push the box back
 * out. One that was too small to begin with isn't held to it, or it couldn't
 * be resized at all.
 */
const outgrowsContainer = (
  container: ExcalidrawElement,
  label: ExcalidrawTextElement,
  size: { width: number; height: number },
  font: { fontSize?: number; baseFontSizeVC?: number },
  renderEnvironment?: RenderEnvironment,
) => {
  const overflows = (box: ExcalidrawElement, text: ExcalidrawTextElement) =>
    fitBoundTextToContainer(box, text, renderEnvironment).kind === "overflows";
  return (
    overflows({ ...container, ...size }, { ...label, ...font }) &&
    !overflows(container, label)
  );
};

export const resizeSingleTextElement = (
  origElement: NonDeleted<ExcalidrawTextElement>,
  element: NonDeleted<ExcalidrawTextElement>,
  scene: Scene,
  transformHandleType: TransformHandleDirection,
  shouldResizeFromCenter: boolean,
  nextWidth: number,
  nextHeight: number,
  renderEnvironment?: RenderEnvironment,
) => {
  const elementsMap = scene.getNonDeletedElementsMap();

  // a corner follows the axis it grows most, as keeping the aspect ratio
  // does (which text always does)
  if (transformHandleType.length === 2) {
    nextHeight = Math.max(
      nextHeight,
      (nextWidth / origElement.width) * origElement.height,
    );
  }

  const metricsWidth = element.width * (nextHeight / element.height);

  const metrics = measureFontSizeFromWidth(
    element,
    elementsMap,
    metricsWidth,
    origElement.fontSize,
  );
  if (metrics === null) {
    return;
  }

  if (transformHandleType.includes("n") || transformHandleType.includes("s")) {
    const previousOrigin = pointFrom<GlobalPoint>(origElement.x, origElement.y);

    const newOrigin = getResizedOrigin(
      previousOrigin,
      origElement.width,
      origElement.height,
      metricsWidth,
      nextHeight,
      origElement.angle,
      transformHandleType,
      false,
      shouldResizeFromCenter,
    );

    scene.mutateElement(element, {
      fontSize: metrics.size,
      width: metricsWidth,
      height: nextHeight,
      x: newOrigin.x,
      y: newOrigin.y,
    });
    return;
  }

  if (transformHandleType === "e" || transformHandleType === "w") {
    const minWidth = getMinTextElementWidth(
      getFontString({
        fontSize: element.fontSize,
        fontFamily: element.fontFamily,
      }),
      element.lineHeight,
      renderEnvironment,
    );

    const newWidth = Math.max(minWidth, nextWidth);

    const text = wrapText(
      element.originalText,
      getFontString(element),
      Math.abs(newWidth),
      renderEnvironment,
    );
    const metrics = measureText(
      text,
      getFontString(element),
      element.lineHeight,
      renderEnvironment,
    );

    const newHeight = metrics.height;

    const previousOrigin = pointFrom<GlobalPoint>(origElement.x, origElement.y);

    const newOrigin = getResizedOrigin(
      previousOrigin,
      origElement.width,
      origElement.height,
      newWidth,
      newHeight,
      element.angle,
      transformHandleType,
      false,
      shouldResizeFromCenter,
    );

    const resizedElement: Partial<NonDeleted<ExcalidrawTextElement>> = {
      width: Math.abs(newWidth),
      height: Math.abs(metrics.height),
      x: newOrigin.x,
      y: newOrigin.y,
      text,
      autoResize: false,
    };

    scene.mutateElement(element, resizedElement);
  }
};

const rotateMultipleElements = (
  originalElements: PointerDownState["originalElements"],
  elements: readonly NonDeletedExcalidrawElement[],
  scene: Scene,
  pointerX: number,
  pointerY: number,
  shouldRotateWithDiscreteAngle: boolean,
  centerX: number,
  centerY: number,
  renderEnvironment?: RenderEnvironment,
) => {
  const elementsMap = scene.getNonDeletedElementsMap();
  let centerAngle =
    (5 * Math.PI) / 2 + Math.atan2(pointerY - centerY, pointerX - centerX);
  if (shouldRotateWithDiscreteAngle) {
    centerAngle += SHIFT_LOCKING_ANGLE / 2;
    centerAngle -= centerAngle % SHIFT_LOCKING_ANGLE;
  }

  const rotatedIds = new Set(elements.map((element) => element.id));

  // Follower elbow arrows are placed by their bindings, so they must not be
  // rotated *and* must not be reported as simultaneously updated — that flag
  // is what stops `updateBoundElements` re-routing them.
  const rotatedElements = elements.filter(
    (element) => !isFollowerElbowArrow(element, rotatedIds),
  );

  for (const element of rotatedElements) {
    if (!isFrameLikeElement(element)) {
      // VERSION-LOG: an arrow pinned by a binding outside the selection
      // rotates its free points about the selection centre instead of
      // turning as a body, so the pinned endpoints stay on their shapes.
      // `centerAngle` is measured from the handle's rest position, so it is
      // the rotation delta; the arrow keeps its own original angle.
      const pinned = getPinnedArrowEndpoints(element, rotatedIds);
      const origArrow = originalElements.get(element.id);
      if (
        (pinned.start || pinned.end) &&
        isLinearElement(element) &&
        origArrow &&
        isLinearElement(origArrow)
      ) {
        scene.mutateElement(element, {
          ...transformArrowFreePoints(origArrow, pinned, (gx, gy) => {
            const rotated = pointRotateRads(
              pointFrom(gx, gy),
              pointFrom(centerX, centerY),
              centerAngle as Radians,
            );
            return [rotated[0], rotated[1]];
          }),
          angle: origArrow.angle,
        });

        updateBoundElements(element, scene, {
          simultaneouslyUpdated: rotatedElements,
          renderEnvironment,
        });
        // arrow labels are positioned at render time, so nothing else to do
        continue;
      }

      const [x1, y1, x2, y2] = getElementAbsoluteCoords(element, elementsMap);
      const cx = (x1 + x2) / 2;
      const cy = (y1 + y2) / 2;
      const origAngle =
        originalElements.get(element.id)?.angle ?? element.angle;
      const [rotatedCX, rotatedCY] = pointRotateRads(
        pointFrom(cx, cy),
        pointFrom(centerX, centerY),
        (centerAngle + origAngle - element.angle) as Radians,
      );

      const updates = isElbowArrow(element)
        ? {
            // Needed to re-route the arrow
            points: getArrowLocalFixedPoints(element, elementsMap),
          }
        : {
            x: element.x + (rotatedCX - cx),
            y: element.y + (rotatedCY - cy),
            angle: normalizeRadians((centerAngle + origAngle) as Radians),
          };

      scene.mutateElement(element, updates);

      updateBoundElements(element, scene, {
        simultaneouslyUpdated: rotatedElements,
        renderEnvironment,
      });

      // VERSION-LOG: no unbinding — an arrow with an endpoint bound outside
      // the selection took the pinned-points path above and never turned as
      // a body, so its bound endpoints are untouched.

      const boundText = getBoundTextElement(element, elementsMap);
      if (boundText && !isArrowElement(element)) {
        const { x, y } = computeBoundTextPosition(
          element,
          boundText,
          elementsMap,
        );

        scene.mutateElement(boundText, {
          x,
          y,
          angle: normalizeRadians((centerAngle + origAngle) as Radians),
        });
      }
    }
  }

  scene.triggerUpdate();
};

export const getResizeOffsetXY = (
  transformHandleType: MaybeTransformHandleType,
  selectedElements: NonDeletedExcalidrawElement[],
  elementsMap: ElementsMap,
  x: number,
  y: number,
): [number, number] => {
  const [x1, y1, x2, y2] =
    selectedElements.length === 1
      ? getElementAbsoluteCoords(selectedElements[0], elementsMap)
      : getCommonBounds(selectedElements);
  const cx = (x1 + x2) / 2;
  const cy = (y1 + y2) / 2;
  const angle = (
    selectedElements.length === 1 ? selectedElements[0].angle : 0
  ) as Radians;
  [x, y] = pointRotateRads(
    pointFrom(x, y),
    pointFrom(cx, cy),
    -angle as Radians,
  );
  switch (transformHandleType) {
    case "n":
      return pointRotateRads(
        pointFrom(x - (x1 + x2) / 2, y - y1),
        pointFrom(0, 0),
        angle,
      );
    case "s":
      return pointRotateRads(
        pointFrom(x - (x1 + x2) / 2, y - y2),
        pointFrom(0, 0),
        angle,
      );
    case "w":
      return pointRotateRads(
        pointFrom(x - x1, y - (y1 + y2) / 2),
        pointFrom(0, 0),
        angle,
      );
    case "e":
      return pointRotateRads(
        pointFrom(x - x2, y - (y1 + y2) / 2),
        pointFrom(0, 0),
        angle,
      );
    case "nw":
      return pointRotateRads(pointFrom(x - x1, y - y1), pointFrom(0, 0), angle);
    case "ne":
      return pointRotateRads(pointFrom(x - x2, y - y1), pointFrom(0, 0), angle);
    case "sw":
      return pointRotateRads(pointFrom(x - x1, y - y2), pointFrom(0, 0), angle);
    case "se":
      return pointRotateRads(pointFrom(x - x2, y - y2), pointFrom(0, 0), angle);
    default:
      return [0, 0];
  }
};

export const getResizeArrowDirection = (
  transformHandleType: MaybeTransformHandleType,
  element: NonDeleted<ExcalidrawLinearElement>,
): "origin" | "end" => {
  const [, [px, py]] = element.points;
  const isResizeEnd =
    (transformHandleType === "nw" && (px < 0 || py < 0)) ||
    (transformHandleType === "ne" && px >= 0) ||
    (transformHandleType === "sw" && px <= 0) ||
    (transformHandleType === "se" && (px > 0 || py > 0));
  return isResizeEnd ? "end" : "origin";
};

type ResizeAnchor =
  | "top-left"
  | "top-right"
  | "bottom-left"
  | "bottom-right"
  | "west-side"
  | "north-side"
  | "east-side"
  | "south-side"
  | "center";

const getResizeAnchor = (
  handleDirection: TransformHandleDirection,
  shouldMaintainAspectRatio: boolean,
  shouldResizeFromCenter: boolean,
): ResizeAnchor => {
  if (shouldResizeFromCenter) {
    return "center";
  }

  if (shouldMaintainAspectRatio) {
    switch (handleDirection) {
      case "n":
        return "south-side";
      case "e": {
        return "west-side";
      }
      case "s":
        return "north-side";
      case "w":
        return "east-side";
      case "ne":
        return "bottom-left";
      case "nw":
        return "bottom-right";
      case "se":
        return "top-left";
      case "sw":
        return "top-right";
    }
  }

  if (["e", "se", "s"].includes(handleDirection)) {
    return "top-left";
  } else if (["n", "nw", "w"].includes(handleDirection)) {
    return "bottom-right";
  } else if (handleDirection === "ne") {
    return "bottom-left";
  }
  return "top-right";
};

const getResizedOrigin = (
  prevOrigin: GlobalPoint,
  prevWidth: number,
  prevHeight: number,
  newWidth: number,
  newHeight: number,
  angle: number,
  handleDirection: TransformHandleDirection,
  shouldMaintainAspectRatio: boolean,
  shouldResizeFromCenter: boolean,
): { x: number; y: number } => {
  const anchor = getResizeAnchor(
    handleDirection,
    shouldMaintainAspectRatio,
    shouldResizeFromCenter,
  );

  const [x, y] = prevOrigin;

  switch (anchor) {
    case "top-left":
      return {
        x:
          x +
          (prevWidth - newWidth) / 2 +
          ((newWidth - prevWidth) / 2) * Math.cos(angle) +
          ((prevHeight - newHeight) / 2) * Math.sin(angle),
        y:
          y +
          (prevHeight - newHeight) / 2 +
          ((newWidth - prevWidth) / 2) * Math.sin(angle) +
          ((newHeight - prevHeight) / 2) * Math.cos(angle),
      };
    case "top-right":
      return {
        x:
          x +
          ((prevWidth - newWidth) / 2) * (Math.cos(angle) + 1) +
          ((prevHeight - newHeight) / 2) * Math.sin(angle),
        y:
          y +
          (prevHeight - newHeight) / 2 +
          ((prevWidth - newWidth) / 2) * Math.sin(angle) +
          ((newHeight - prevHeight) / 2) * Math.cos(angle),
      };

    case "bottom-left":
      return {
        x:
          x +
          ((prevWidth - newWidth) / 2) * (1 - Math.cos(angle)) +
          ((newHeight - prevHeight) / 2) * Math.sin(angle),
        y:
          y +
          ((prevHeight - newHeight) / 2) * (Math.cos(angle) + 1) +
          ((newWidth - prevWidth) / 2) * Math.sin(angle),
      };
    case "bottom-right":
      return {
        x:
          x +
          ((prevWidth - newWidth) / 2) * (Math.cos(angle) + 1) +
          ((newHeight - prevHeight) / 2) * Math.sin(angle),
        y:
          y +
          ((prevHeight - newHeight) / 2) * (Math.cos(angle) + 1) +
          ((prevWidth - newWidth) / 2) * Math.sin(angle),
      };
    case "center":
      return {
        x: x - (newWidth - prevWidth) / 2,
        y: y - (newHeight - prevHeight) / 2,
      };
    case "east-side":
      return {
        x: x + ((prevWidth - newWidth) / 2) * (Math.cos(angle) + 1),
        y:
          y +
          ((prevWidth - newWidth) / 2) * Math.sin(angle) +
          (prevHeight - newHeight) / 2,
      };
    case "west-side":
      return {
        x: x + ((prevWidth - newWidth) / 2) * (1 - Math.cos(angle)),
        y:
          y +
          ((newWidth - prevWidth) / 2) * Math.sin(angle) +
          (prevHeight - newHeight) / 2,
      };
    case "north-side":
      return {
        x:
          x +
          (prevWidth - newWidth) / 2 +
          ((prevHeight - newHeight) / 2) * Math.sin(angle),
        y: y + ((newHeight - prevHeight) / 2) * (Math.cos(angle) - 1),
      };
    case "south-side":
      return {
        x:
          x +
          (prevWidth - newWidth) / 2 +
          ((newHeight - prevHeight) / 2) * Math.sin(angle),
        y: y + ((prevHeight - newHeight) / 2) * (Math.cos(angle) + 1),
      };
  }
};

/** Returns the size the element was given, which its own minimum can make
 * larger than the one asked for, or null where the element was left alone. */
export const resizeSingleElement = (
  nextWidth: number,
  nextHeight: number,
  latestElement: NonDeletedExcalidrawElement,
  origElement: NonDeletedExcalidrawElement,
  originalElementsMap: ElementsMap,
  scene: Scene,
  handleDirection: TransformHandleDirection,
  {
    shouldInformMutation = true,
    shouldMaintainAspectRatio = false,
    shouldResizeFromCenter = false,
    renderEnvironment,
    onHeldAtMinimum,
  }: {
    shouldMaintainAspectRatio?: boolean;
    shouldResizeFromCenter?: boolean;
    shouldInformMutation?: boolean;
    renderEnvironment?: RenderEnvironment;
    /** told which dimensions the element's own minimum — its label's, or a
     * sticky note's — held above the size asked for */
    onHeldAtMinimum?: (held: { x: boolean; y: boolean }) => void;
  } = {},
): { width: number; height: number } | null => {
  if (isTextElement(latestElement) && isTextElement(origElement)) {
    resizeSingleTextElement(
      origElement,
      latestElement,
      scene,
      handleDirection,
      shouldResizeFromCenter,
      nextWidth,
      nextHeight,
      renderEnvironment,
    );
    return { width: nextWidth, height: nextHeight };
  }

  // Constraints and font scaling use magnitudes. Keep the signs for the
  // geometry below, where crossing the opposite edge flips the element.
  const flipFactorX = nextWidth < 0 ? -1 : 1;
  const flipFactorY = nextHeight < 0 ? -1 : 1;
  nextWidth = Math.abs(nextWidth);
  nextHeight = Math.abs(nextHeight);
  const requestedWidth = nextWidth;
  const requestedHeight = nextHeight;

  const elementsMap = scene.getNonDeletedElementsMap();
  const boundTextElement = getBoundTextElement(latestElement, elementsMap);
  const isResizingStickyNote = isStickyNoteElement(latestElement);
  let minSize: { width: number; height: number } | undefined;
  if (isResizingStickyNote) {
    // A note must fit one line at its label's font ceiling.
    minSize = boundTextElement
      ? getStickyNoteMinSize({
          fontSize: boundTextElement.baseFontSize ?? boundTextElement.fontSize,
          fontFamily: boundTextElement.fontFamily,
        })
      : { width: STICKY_NOTE_MIN_SIZE, height: STICKY_NOTE_MIN_SIZE };
  } else if (boundTextElement && !shouldMaintainAspectRatio) {
    minSize = {
      width: getApproxMinLineWidth(
        getFontString(boundTextElement),
        boundTextElement.lineHeight,
        renderEnvironment,
      ),
      height: getApproxMinLineHeight(
        boundTextElement.fontSize,
        boundTextElement.lineHeight,
      ),
    };
  }

  if (minSize) {
    nextWidth = Math.max(nextWidth, minSize.width);
    nextHeight = Math.max(nextHeight, minSize.height);
    if (shouldMaintainAspectRatio) {
      // Both dimensions must use the same scale even at the minimum size.
      const scale = Math.max(
        nextWidth / origElement.width,
        nextHeight / origElement.height,
      );
      nextWidth = origElement.width * scale;
      nextHeight = origElement.height * scale;
    }
  }

  let boundTextFont: { fontSize?: number; baseFontSizeVC?: number } = {};
  if (boundTextElement && !isResizingStickyNote) {
    const stateOfBoundTextElementAtResize = originalElementsMap.get(
      boundTextElement.id,
    ) as typeof boundTextElement | undefined;
    if (stateOfBoundTextElementAtResize) {
      // both sizes, since an earlier frame may have scaled them
      boundTextFont = getScaledBoundTextFont(
        latestElement,
        stateOfBoundTextElementAtResize,
        1,
      );
    }
    if (shouldMaintainAspectRatio) {
      const updatedElement = {
        ...latestElement,
        width: nextWidth,
        height: nextHeight,
      };

      if (
        stateOfBoundTextElementAtResize &&
        isAutoFitBoundText(boundTextElement, elementsMap)
      ) {
        // From the state at the start rather than the last frame's, whose
        // size is a fit and so not one to keep scaling.
        boundTextFont = getScaledBoundTextFont(
          latestElement,
          stateOfBoundTextElementAtResize,
          getBoundTextMaxWidth(updatedElement, boundTextElement) /
            getBoundTextMaxWidth(origElement, stateOfBoundTextElementAtResize),
        );
        const minFontSize = getMinFontSize(
          stateOfBoundTextElementAtResize.fontSize,
        );
        if (
          !(boundTextFont.fontSize! >= minFontSize) ||
          outgrowsContainer(
            origElement,
            stateOfBoundTextElementAtResize,
            { width: nextWidth, height: nextHeight },
            boundTextFont,
            renderEnvironment,
          )
        ) {
          return null;
        }
      } else {
        const nextFont = measureFontSizeFromWidth(
          boundTextElement,
          elementsMap,
          getBoundTextMaxWidth(updatedElement, boundTextElement),
          stateOfBoundTextElementAtResize?.fontSize,
        );
        if (nextFont === null) {
          return null;
        }
        boundTextFont = {
          fontSize: nextFont.size,
        };
      }
    } else {
      // Below a certain size no font this text is allowed to use fits,
      // and `handleBindTextResize` would fall back to growing the box —
      // the very thing refitting exists to avoid. Refuse the frame
      // instead, holding the size the element already has: that is the
      // last one that did fit, since every earlier frame passed here too.
      const probe = {
        ...latestElement,
        width: nextWidth,
        height: nextHeight,
      } as ExcalidrawElement;
      if (
        fitBoundTextToContainer(probe, boundTextElement, renderEnvironment)
          .kind === "overflows"
      ) {
        onHeldAtMinimum?.({
          x: latestElement.width > requestedWidth,
          y: latestElement.height > requestedHeight,
        });
        return null;
      }
    }
  }
  onHeldAtMinimum?.({
    x: nextWidth > requestedWidth,
    y: nextHeight > requestedHeight,
  });

  nextWidth *= flipFactorX;
  nextHeight *= flipFactorY;

  const rescaledPoints = rescalePointsInElement(
    origElement,
    nextWidth,
    nextHeight,
    true,
  );

  let previousOrigin = pointFrom<GlobalPoint>(origElement.x, origElement.y);

  if (isLinearElement(origElement)) {
    const [x1, y1] = getElementBounds(origElement, originalElementsMap);
    previousOrigin = pointFrom<GlobalPoint>(x1, y1);
  }

  const newOrigin: {
    x: number;
    y: number;
  } = getResizedOrigin(
    previousOrigin,
    origElement.width,
    origElement.height,
    nextWidth,
    nextHeight,
    origElement.angle,
    handleDirection,
    shouldMaintainAspectRatio!!,
    shouldResizeFromCenter!!,
  );

  if (isLinearElement(origElement) && rescaledPoints.points) {
    const offsetX = origElement.x - previousOrigin[0];
    const offsetY = origElement.y - previousOrigin[1];

    newOrigin.x += offsetX;
    newOrigin.y += offsetY;

    const scaledX = rescaledPoints.points[0][0];
    const scaledY = rescaledPoints.points[0][1];

    newOrigin.x += scaledX;
    newOrigin.y += scaledY;

    rescaledPoints.points = rescaledPoints.points.map((p) =>
      pointFrom<LocalPoint>(p[0] - scaledX, p[1] - scaledY),
    );
  }

  // flipping
  if (nextWidth < 0) {
    newOrigin.x = newOrigin.x + nextWidth;
  }
  if (nextHeight < 0) {
    newOrigin.y = newOrigin.y + nextHeight;
  }

  if ("scale" in latestElement && "scale" in origElement) {
    scene.mutateElement(latestElement, {
      scale: [
        // defaulting because scaleX/Y can be 0/-0
        (Math.sign(nextWidth) || origElement.scale[0]) * origElement.scale[0],
        (Math.sign(nextHeight) || origElement.scale[1]) * origElement.scale[1],
      ],
    });
  }

  if (
    isArrowElement(latestElement) &&
    boundTextElement &&
    shouldMaintainAspectRatio
  ) {
    const fontSize =
      (Math.abs(nextWidth) / latestElement.width) * boundTextElement.fontSize;
    if (fontSize < getMinFontSize(boundTextElement.fontSize)) {
      return null;
    }
    boundTextFont.fontSize = fontSize;
  }

  if (
    nextWidth !== 0 &&
    nextHeight !== 0 &&
    Number.isFinite(newOrigin.x) &&
    Number.isFinite(newOrigin.y)
  ) {
    let updates: ElementUpdate<ExcalidrawElement> = {
      ...newOrigin,
      width: Math.abs(nextWidth),
      height: Math.abs(nextHeight),
      ...rescaledPoints,
    };

    if (isBindingElement(latestElement)) {
      if (latestElement.startBinding) {
        updates = {
          ...updates,
        } as ElementUpdate<ExcalidrawArrowElement>;

        if (latestElement.startBinding) {
          unbindBindingElement(latestElement, "start", scene);
        }
      }

      if (latestElement.endBinding) {
        updates = {
          ...updates,
          endBinding: null,
        } as ElementUpdate<ExcalidrawArrowElement>;
      }
    }

    scene.mutateElement(latestElement, updates, {
      informMutation: shouldInformMutation,
      isDragging: false,
    });

    if (isStickyNoteElement(latestElement)) {
      updateStickyNoteLayout(latestElement, scene, {
        ...getStickyNoteResizeIntent(
          latestElement,
          originalElementsMap,
          handleDirection,
          {
            proportional: shouldMaintainAspectRatio,
            fromCenter: shouldResizeFromCenter,
          },
        ),
        // the arrow pass below is this function's — keep it single
        bindings: false,
        renderEnvironment,
      });
    } else {
      if (boundTextElement && boundTextFont != null) {
        scene.mutateElement(boundTextElement, boundTextFont);
      }
      handleBindTextResize(
        latestElement,
        scene,
        handleDirection,
        shouldMaintainAspectRatio,
        shouldResizeFromCenter,
        flipFactorY < 0,
        renderEnvironment,
      );
    }

    updateBoundElements(latestElement, scene, { renderEnvironment });
    return { width: nextWidth, height: nextHeight };
  }
  return null;
};

export const getNextSingleWidthAndHeightFromPointer = (
  latestElement: ExcalidrawElement,
  origElement: ExcalidrawElement,
  handleDirection: TransformHandleDirection,
  pointerX: number,
  pointerY: number,
  {
    shouldMaintainAspectRatio = false,
    shouldResizeFromCenter = false,
  }: {
    shouldMaintainAspectRatio?: boolean;
    shouldResizeFromCenter?: boolean;
  } = {},
) => {
  // Gets bounds corners
  const [x1, y1, x2, y2] = getResizedElementAbsoluteCoords(
    origElement,
    origElement.width,
    origElement.height,
    true,
  );
  const startTopLeft = pointFrom(x1, y1);
  const startBottomRight = pointFrom(x2, y2);
  const startCenter = pointCenter(startTopLeft, startBottomRight);

  // Calculate new dimensions based on cursor position
  const rotatedPointer = pointRotateRads(
    pointFrom(pointerX, pointerY),
    startCenter,
    -origElement.angle as Radians,
  );

  // Get bounds corners rendered on screen
  const [esx1, esy1, esx2, esy2] = getResizedElementAbsoluteCoords(
    latestElement,
    latestElement.width,
    latestElement.height,
    true,
  );

  const boundsCurrentWidth = esx2 - esx1;
  const boundsCurrentHeight = esy2 - esy1;

  // It's important we set the initial scale value based on the width and height at resize start,
  // otherwise previous dimensions affected by modifiers will be taken into account.
  const atStartBoundsWidth = startBottomRight[0] - startTopLeft[0];
  const atStartBoundsHeight = startBottomRight[1] - startTopLeft[1];
  let scaleX = atStartBoundsWidth / boundsCurrentWidth;
  let scaleY = atStartBoundsHeight / boundsCurrentHeight;

  if (handleDirection.includes("e")) {
    scaleX = (rotatedPointer[0] - startTopLeft[0]) / boundsCurrentWidth;
  }
  if (handleDirection.includes("s")) {
    scaleY = (rotatedPointer[1] - startTopLeft[1]) / boundsCurrentHeight;
  }
  if (handleDirection.includes("w")) {
    scaleX = (startBottomRight[0] - rotatedPointer[0]) / boundsCurrentWidth;
  }
  if (handleDirection.includes("n")) {
    scaleY = (startBottomRight[1] - rotatedPointer[1]) / boundsCurrentHeight;
  }

  // We have to use dimensions of element on screen, otherwise the scaling of the
  // dimensions won't match the cursor for linear elements.
  let nextWidth = latestElement.width * scaleX;
  let nextHeight = latestElement.height * scaleY;

  if (shouldResizeFromCenter) {
    nextWidth = 2 * nextWidth - origElement.width;
    nextHeight = 2 * nextHeight - origElement.height;
  }

  // adjust dimensions to keep sides ratio
  if (shouldMaintainAspectRatio) {
    const widthRatio = Math.abs(nextWidth) / origElement.width;
    const heightRatio = Math.abs(nextHeight) / origElement.height;
    if (handleDirection.length === 1) {
      nextHeight *= widthRatio;
      nextWidth *= heightRatio;
    }
    if (handleDirection.length === 2) {
      const ratio = Math.max(widthRatio, heightRatio);
      nextWidth = origElement.width * ratio * Math.sign(nextWidth);
      nextHeight = origElement.height * ratio * Math.sign(nextHeight);
    }
  }

  return {
    nextWidth,
    nextHeight,
  };
};

const getNextMultipleWidthAndHeightFromPointer = (
  selectedElements: readonly NonDeletedExcalidrawElement[],
  originalElementsMap: ElementsMap,
  elementsMap: ElementsMap,
  handleDirection: TransformHandleDirection,
  pointerX: number,
  pointerY: number,
  {
    shouldMaintainAspectRatio = false,
    shouldResizeFromCenter = false,
  }: {
    shouldResizeFromCenter?: boolean;
    shouldMaintainAspectRatio?: boolean;
  } = {},
) => {
  const originalElementsArray = selectedElements.map(
    (el) => originalElementsMap.get(el.id)!,
  );

  // getCommonBoundingBox() uses getBoundTextElement() which returns null for
  // original elements from pointerDownState, so we have to find and add these
  // bound text elements manually. Additionally, the coordinates of bound text
  // elements aren't always up to date.
  const boundTextElements = originalElementsArray.reduce((acc, orig) => {
    if (!isLinearElement(orig)) {
      return acc;
    }
    const textId = getBoundTextElementId(orig);
    if (!textId) {
      return acc;
    }
    const text = originalElementsMap.get(textId) ?? null;
    if (!isBoundToContainer(text)) {
      return acc;
    }
    return [
      ...acc,
      {
        ...text,
        ...LinearElementEditor.getBoundTextElementPosition(
          orig,
          text,
          elementsMap,
        ),
      },
    ];
  }, [] as ExcalidrawTextElementWithContainer[]);

  const originalBoundingBox = getCommonBoundingBox(
    originalElementsArray.map((orig) => orig).concat(boundTextElements),
  );

  const { minX, minY, maxX, maxY, midX, midY } = originalBoundingBox;
  const width = maxX - minX;
  const height = maxY - minY;

  const anchorsMap = {
    ne: [minX, maxY],
    se: [minX, minY],
    sw: [maxX, minY],
    nw: [maxX, maxY],
    e: [minX, minY + height / 2],
    w: [maxX, minY + height / 2],
    n: [minX + width / 2, maxY],
    s: [minX + width / 2, minY],
  } as Record<TransformHandleDirection, GlobalPoint>;

  // anchor point must be on the opposite side of the dragged selection handle
  // or be the center of the selection if shouldResizeFromCenter
  const [anchorX, anchorY] = shouldResizeFromCenter
    ? [midX, midY]
    : anchorsMap[handleDirection];

  const resizeFromCenterScale = shouldResizeFromCenter ? 2 : 1;

  const scale =
    Math.max(
      Math.abs(pointerX - anchorX) / width || 0,
      Math.abs(pointerY - anchorY) / height || 0,
    ) * resizeFromCenterScale;

  let nextWidth =
    handleDirection.includes("e") || handleDirection.includes("w")
      ? Math.abs(pointerX - anchorX) * resizeFromCenterScale
      : width;
  let nextHeight =
    handleDirection.includes("n") || handleDirection.includes("s")
      ? Math.abs(pointerY - anchorY) * resizeFromCenterScale
      : height;

  if (shouldMaintainAspectRatio) {
    nextWidth = width * scale * Math.sign(pointerX - anchorX);
    nextHeight = height * scale * Math.sign(pointerY - anchorY);
  }

  const flipConditionsMap: Record<
    TransformHandleDirection,
    // Condition for which we should flip or not flip the selected elements
    // - when evaluated to `true`, we flip
    // - therefore, setting it to always `false` means we do not flip (in that direction) at all
    [x: boolean, y: boolean]
  > = {
    ne: [pointerX < anchorX, pointerY > anchorY],
    se: [pointerX < anchorX, pointerY < anchorY],
    sw: [pointerX > anchorX, pointerY < anchorY],
    nw: [pointerX > anchorX, pointerY > anchorY],
    // e.g. when resizing from the "e" side, we do not need to consider changes in the `y` direction
    //      and therefore, we do not need to flip in the `y` direction at all
    e: [pointerX < anchorX, false],
    w: [pointerX > anchorX, false],
    n: [false, pointerY > anchorY],
    s: [false, pointerY < anchorY],
  };

  const [flipByX, flipByY] = flipConditionsMap[handleDirection].map(
    (condition) => condition,
  );

  return {
    originalBoundingBox,
    nextWidth,
    nextHeight,
    flipByX,
    flipByY,
  };
};

export const resizeMultipleElements = (
  selectedElements: readonly NonDeletedExcalidrawElement[],
  elementsMap: ElementsMap,
  handleDirection: TransformHandleDirection,
  scene: Scene,
  originalElementsMap: ElementsMap,
  {
    shouldMaintainAspectRatio = false,
    shouldResizeFromCenter = false,
    flipByX = false,
    flipByY = false,
    nextHeight,
    nextWidth,
    originalBoundingBox,
    renderEnvironment,
  }: {
    nextWidth?: number;
    nextHeight?: number;
    shouldMaintainAspectRatio?: boolean;
    shouldResizeFromCenter?: boolean;
    flipByX?: boolean;
    flipByY?: boolean;
    // added to improve performance
    originalBoundingBox?: BoundingBox;
    renderEnvironment?: RenderEnvironment;
  } = {},
) => {
  // in the case of just flipping, there is no need to specify the next width and height
  if (
    nextWidth === undefined &&
    nextHeight === undefined &&
    flipByX === undefined &&
    flipByY === undefined
  ) {
    return;
  }

  // do not allow next width or height to be 0
  if (nextHeight === 0 || nextWidth === 0) {
    return;
  }

  if (!originalElementsMap) {
    originalElementsMap = elementsMap;
  }

  const targetElements = selectedElements.reduce(
    (
      acc: {
        /** element at resize start */
        orig: NonDeletedExcalidrawElement;
        /** latest element */
        latest: NonDeletedExcalidrawElement;
      }[],
      element,
    ) => {
      // originalElementsMap holds snapshots of the (non-deleted) selection
      const origElement = originalElementsMap!.get(element.id) as
        | NonDeletedExcalidrawElement
        | undefined;
      if (origElement) {
        acc.push({ orig: origElement, latest: element });
      }
      return acc;
    },
    [],
  );

  let boundingBox: BoundingBox;

  if (originalBoundingBox) {
    boundingBox = originalBoundingBox;
  } else {
    const boundTextElements = targetElements.reduce((acc, { orig }) => {
      if (!isLinearElement(orig)) {
        return acc;
      }
      const textId = getBoundTextElementId(orig);
      if (!textId) {
        return acc;
      }
      const text = originalElementsMap!.get(textId) ?? null;
      if (!isBoundToContainer(text)) {
        return acc;
      }
      return [
        ...acc,
        {
          ...text,
          ...LinearElementEditor.getBoundTextElementPosition(
            orig,
            text,
            elementsMap,
          ),
        },
      ];
    }, [] as ExcalidrawTextElementWithContainer[]);

    boundingBox = getCommonBoundingBox([
      ...targetElements.map(({ orig }) => orig),
      ...boundTextElements,
    ]);
  }
  const { minX, minY, maxX, maxY, midX, midY } = boundingBox;
  const width = maxX - minX;
  const height = maxY - minY;

  if (nextWidth === undefined && nextHeight === undefined) {
    nextWidth = width;
    nextHeight = height;
  }

  if (shouldMaintainAspectRatio) {
    if (nextWidth === undefined) {
      nextWidth = nextHeight! * (width / height);
    } else if (nextHeight === undefined) {
      nextHeight = nextWidth! * (height / width);
    } else if (Math.abs(nextWidth / nextHeight - width / height) > 0.001) {
      nextWidth = nextHeight * (width / height);
    }
  }

  if (nextWidth && nextHeight) {
    let scaleX =
      handleDirection.includes("e") || handleDirection.includes("w")
        ? Math.abs(nextWidth) / width
        : 1;
    let scaleY =
      handleDirection.includes("n") || handleDirection.includes("s")
        ? Math.abs(nextHeight) / height
        : 1;

    let scale: number;

    if (handleDirection.length === 1) {
      scale =
        handleDirection.includes("e") || handleDirection.includes("w")
          ? scaleX
          : scaleY;
    } else {
      scale = Math.max(
        Math.abs(nextWidth) / width || 0,
        Math.abs(nextHeight) / height || 0,
      );
    }

    const anchorsMap = {
      ne: [minX, maxY],
      se: [minX, minY],
      sw: [maxX, minY],
      nw: [maxX, maxY],
      e: [minX, minY + height / 2],
      w: [maxX, minY + height / 2],
      n: [minX + width / 2, maxY],
      s: [minX + width / 2, minY],
    } as Record<TransformHandleDirection, GlobalPoint>;

    // anchor point must be on the opposite side of the dragged selection handle
    // or be the center of the selection if shouldResizeFromCenter
    const [anchorX, anchorY] = shouldResizeFromCenter
      ? [midX, midY]
      : anchorsMap[handleDirection];

    const keepAspectRatio =
      shouldMaintainAspectRatio ||
      targetElements.some(
        (item) =>
          item.latest.angle !== 0 ||
          isTextElement(item.latest) ||
          isInGroup(item.latest),
      );

    if (keepAspectRatio) {
      scaleX = scale;
      scaleY = scale;
    }

    /**
     * to flip an element:
     * 1. determine over which axis is the element being flipped
     *    (could be x, y, or both) indicated by `flipFactorX` & `flipFactorY`
     * 2. shift element's position by the amount of width or height (or both) or
     *    mirror points in the case of linear & freedraw elemenets
     * 3. adjust element angle
     */
    const [flipFactorX, flipFactorY] = [flipByX ? -1 : 1, flipByY ? -1 : 1];

    const elementsAndUpdates: {
      element: NonDeletedExcalidrawElement;
      update: Mutable<
        Pick<ExcalidrawElement, "x" | "y" | "width" | "height" | "angle">
      > & {
        points?: ExcalidrawLinearElement["points"];
        fontSize?: ExcalidrawTextElement["fontSize"];
        scale?: ExcalidrawImageElement["scale"];
        boundTextFont?: ReturnType<typeof getScaledBoundTextFont>;
        startBinding?: ExcalidrawElbowArrowElement["startBinding"];
        endBinding?: ExcalidrawElbowArrowElement["endBinding"];
        fixedSegments?: ExcalidrawElbowArrowElement["fixedSegments"];
      };
    }[] = [];

    const transformedIds = new Set(targetElements.map(({ orig }) => orig.id));

    for (const { orig, latest } of targetElements) {
      // bounded text elements are updated along with their container elements
      if (isTextElement(orig) && isBoundToContainer(orig)) {
        continue;
      }

      // VERSION-LOG: an elbow arrow still tied to something outside the
      // selection is a follower, not a target — its bindings place it.
      if (isFollowerElbowArrow(orig, transformedIds)) {
        continue;
      }

      const width = orig.width * scaleX;
      const height = orig.height * scaleY;
      const angle = normalizeRadians(
        (orig.angle * flipFactorX * flipFactorY) as Radians,
      );

      const isLinearOrFreeDraw =
        isLinearElement(orig) || isFreeDrawElement(orig);
      const offsetX = orig.x - anchorX;
      const offsetY = orig.y - anchorY;
      const shiftX = flipByX && !isLinearOrFreeDraw ? width : 0;
      const shiftY = flipByY && !isLinearOrFreeDraw ? height : 0;
      const x = anchorX + flipFactorX * (offsetX * scaleX + shiftX);
      const y = anchorY + flipFactorY * (offsetY * scaleY + shiftY);

      const rescaledPoints = rescalePointsInElement(
        orig,
        width * flipFactorX,
        height * flipFactorY,
        false,
      );

      const update: typeof elementsAndUpdates[0]["update"] = {
        x,
        y,
        width,
        height,
        angle,
        ...rescaledPoints,
      };

      // VERSION-LOG: hold bound arrow endpoints still instead of unbinding.
      // The scale above maps every point through the same affine about the
      // selection anchor, which would drag a pinned endpoint off its shape.
      const pinned = getPinnedArrowEndpoints(orig, transformedIds);
      if ((pinned.start || pinned.end) && isLinearElement(orig)) {
        Object.assign(
          update,
          transformArrowFreePoints(orig, pinned, (gx, gy) => [
            anchorX + flipFactorX * ((gx - anchorX) * scaleX),
            anchorY + flipFactorY * ((gy - anchorY) * scaleY),
          ]),
        );
      }

      if (isElbowArrow(orig)) {
        // Mirror fixed point binding for elbow arrows
        // when resize goes into the negative direction
        if (orig.startBinding) {
          update.startBinding = {
            ...orig.startBinding,
            fixedPoint: [
              flipByX
                ? -orig.startBinding.fixedPoint[0] + 1
                : orig.startBinding.fixedPoint[0],
              flipByY
                ? -orig.startBinding.fixedPoint[1] + 1
                : orig.startBinding.fixedPoint[1],
            ],
          };
        }
        if (orig.endBinding) {
          update.endBinding = {
            ...orig.endBinding,
            fixedPoint: [
              flipByX
                ? -orig.endBinding.fixedPoint[0] + 1
                : orig.endBinding.fixedPoint[0],
              flipByY
                ? -orig.endBinding.fixedPoint[1] + 1
                : orig.endBinding.fixedPoint[1],
            ],
          };
        }
        if (orig.fixedSegments && rescaledPoints.points) {
          update.fixedSegments = orig.fixedSegments.map((segment) => ({
            ...segment,
            start: rescaledPoints.points[segment.index - 1],
            end: rescaledPoints.points[segment.index],
          }));
        }
      }

      if (isImageElement(orig)) {
        update.scale = [
          orig.scale[0] * flipFactorX,
          orig.scale[1] * flipFactorY,
        ];
      }

      if (isTextElement(orig)) {
        const metrics = measureFontSizeFromWidth(orig, elementsMap, width);
        if (!metrics) {
          return;
        }
        update.fontSize = metrics.size;
      }

      const boundTextElement = originalElementsMap.get(
        getBoundTextElementId(orig) ?? "",
      ) as ExcalidrawTextElementWithContainer | undefined;

      // sticky notes derive their label's size from the layout below
      if (boundTextElement && !isStickyNoteElement(orig)) {
        update.boundTextFont = getScaledBoundTextFont(
          orig,
          boundTextElement,
          keepAspectRatio ? scale : 1,
        );
        if (
          (keepAspectRatio &&
            update.boundTextFont.fontSize <
              getMinFontSize(boundTextElement.fontSize)) ||
          (isAutoFitBoundText(boundTextElement, elementsMap) &&
            outgrowsContainer(
              orig,
              boundTextElement,
              { width, height },
              update.boundTextFont,
              renderEnvironment,
            ))
        ) {
          return;
        }
      }

      elementsAndUpdates.push({
        element: latest,
        update,
      });
    }

    const elementsToUpdate = elementsAndUpdates.map(({ element }) => element);
    const resizedElementsMap = new Map<
      ExcalidrawElement["id"],
      NonDeletedExcalidrawElement
    >(elementsAndUpdates.map(({ element }) => [element.id, element]));

    for (const {
      element,
      update: { boundTextFont, ...update },
    } of elementsAndUpdates) {
      const { angle } = update;

      scene.mutateElement(element, update);

      if (isStickyNoteElement(element)) {
        // the content correction runs before the (single) arrow pass, which
        // must still skip arrows resized in the same gesture
        updateStickyNoteLayout(element, scene, {
          ...getStickyNoteResizeIntent(
            element,
            originalElementsMap,
            handleDirection,
            {
              proportional: keepAspectRatio,
              fromCenter: shouldResizeFromCenter,
              flip: flipByX || flipByY,
            },
          ),
          bindings: { simultaneouslyUpdated: elementsToUpdate },
          renderEnvironment,
        });
      } else {
        updateBoundElements(element, scene, {
          simultaneouslyUpdated: elementsToUpdate,
          renderEnvironment,
        });
      }

      // VERSION-LOG: no unbinding here — endpoints bound outside the
      // selection were pinned above, so they are still exactly where their
      // shape put them and the binding remains true.

      const boundTextElement = getBoundTextElement(element, elementsMap);
      if (
        boundTextElement &&
        boundTextFont &&
        !isStickyNoteElement(element)
      ) {
        scene.mutateElement(boundTextElement, {
          ...boundTextFont,
          angle: isLinearElement(element) ? undefined : angle,
        });
        handleBindTextResize(
          element,
          scene,
          handleDirection,
          true,
          shouldResizeFromCenter,
          flipByY,
          renderEnvironment,
        );
      }
    }

    scene.triggerUpdate();
  }
};
