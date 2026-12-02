import {
  ARROW_LABEL_FONT_SIZE_TO_MIN_WIDTH_RATIO,
  ARROW_LABEL_WIDTH_FRACTION,
  BOUND_TEXT_PADDING,
  DEFAULT_FONT_SIZE,
  MIN_FONT_SIZE_VC,
  STICKY_NOTE_BODY_INSET_Y,
  STICKY_NOTE_PADDING,
  TEXT_ALIGN,
  VERTICAL_ALIGN,
  getFontString,
  isProdEnv,
  invariant,
} from "@excalidraw/common";

import { pointFrom, pointRotateRads, type Radians } from "@excalidraw/math";

import type { ExtractSetType } from "@excalidraw/common/utility-types";

import {
  resetOriginalContainerCache,
  updateOriginalContainerCache,
} from "./containerCache";
import { LinearElementEditor } from "./linearElementEditor";
import { getPositionAfterHeightChange } from "./sizeHelpers";

import { updateStickyNoteLayout } from "./stickyNote";
import { measureText } from "./textMeasurements";
import { wrapText } from "./textWrapping";

import {
  isBoundToContainer,
  isArrowElement,
  isStickyNoteElement,
  isTextElement,
} from "./typeChecks";

import { isNonDeletedElement } from ".";

import type { RenderEnvironment } from "./renderEnvironment";

import type { Scene } from "./Scene";

import type { MaybeTransformHandleType } from "./transformHandles";
import type {
  ElementsMap,
  ExcalidrawElement,
  ExcalidrawElementType,
  ExcalidrawTextContainer,
  ExcalidrawTextElement,
  ExcalidrawTextElementWithContainer,
  NonDeleted,
} from "./types";

export const redrawTextBoundingBox = (
  textElement: ExcalidrawTextElement,
  container: ExcalidrawElement | null,
  scene: Scene,
  renderEnvironment?: RenderEnvironment,
) => {
  const elementsMap = scene.getNonDeletedElementsMap();

  if (container && isStickyNoteElement(container)) {
    // the sticky fit owns both halves (label + note geometry). `textElement`
    // may be an uncommitted clone (font actions clone before install), so it
    // is passed explicitly instead of looked up in the scene
    updateStickyNoteLayout(container, scene, {
      text: textElement,
      renderEnvironment,
    });
    return;
  }

  let maxWidth = undefined;

  if (!isProdEnv()) {
    invariant(
      !container || !isArrowElement(container) || textElement.angle === 0,
      "text element angle must be 0 if bound to arrow container",
    );
  }

  const boundTextUpdates = {
    x: textElement.x,
    y: textElement.y,
    text: textElement.text,
    width: textElement.width,
    height: textElement.height,
    fontSize: textElement.fontSize,
    baseFontSizeVC: textElement.baseFontSizeVC,
    angle: (container
      ? isArrowElement(container)
        ? 0
        : container.angle
      : textElement.angle) as Radians,
  };

  boundTextUpdates.text = textElement.text;

  if (container || !textElement.autoResize) {
    maxWidth = container
      ? getBoundTextMaxWidth(container, textElement)
      : textElement.width;
    boundTextUpdates.text = wrapText(
      textElement.originalText,
      getFontString(textElement),
      maxWidth,
      renderEnvironment,
    );
  }

  const metrics = measureText(
    boundTextUpdates.text,
    getFontString(textElement),
    textElement.lineHeight,
    renderEnvironment,
  );

  // Note: only update width for unwrapped text and bound texts (which always have autoResize set to true)
  if (textElement.autoResize) {
    boundTextUpdates.width = metrics.width;
  }
  boundTextUpdates.height = metrics.height;

  if (container) {
    const maxContainerHeight = getBoundTextMaxHeight(
      container,
      textElement as ExcalidrawTextElementWithContainer,
    );
    const maxContainerWidth = getBoundTextMaxWidth(container, textElement);

    // Typing refits the text rather than growing the box — the same rule
    // a resize follows. Deleting text back out grows it again, up to the
    // author's size. Only the overflow branches below are bypassed; if
    // the text can't be made to fit at all, they still run.
    if (!isArrowElement(container)) {
      const fit = fitBoundTextToContainer(
        container,
        textElement,
        renderEnvironment,
      );
      if (fit.kind === "refit") {
        boundTextUpdates.fontSize = fit.fontSize;
        boundTextUpdates.baseFontSizeVC = fit.baseFontSizeVC;
        boundTextUpdates.text = fit.text;
        boundTextUpdates.height = fit.height;
        if (textElement.autoResize) {
          boundTextUpdates.width = fit.width;
        }
        metrics.width = fit.width;
        metrics.height = fit.height;
      }
    }

    if (!isArrowElement(container) && metrics.height > maxContainerHeight) {
      const nextHeight = computeContainerDimensionForBoundText(
        metrics.height,
        container.type,
      );
      scene.mutateElement(container, { height: nextHeight });
      updateOriginalContainerCache(container.id, nextHeight);
    }

    if (metrics.width > maxContainerWidth) {
      const nextWidth = computeContainerDimensionForBoundText(
        metrics.width,
        container.type,
      );
      scene.mutateElement(container, { width: nextWidth });
    }

    const updatedTextElement = {
      ...textElement,
      ...boundTextUpdates,
    } as ExcalidrawTextElementWithContainer;

    const { x, y } = computeBoundTextPosition(
      container,
      updatedTextElement,
      elementsMap,
    );

    boundTextUpdates.x = x;
    boundTextUpdates.y = y;
  }

  scene.mutateElement(textElement, boundTextUpdates);
};

/** Bisection steps spent locating the largest font size that fits.
 * Eight brings the bracket down to a fraction of a point, and the search
 * only runs when the text has actually overflowed. */
const FONT_FIT_PASSES = 8;

export type BoundTextFit =
  /** already laid out at the author's size, nothing to write */
  | { kind: "fits" }
  /** the font size (and hence the layout) has to change */
  | {
      kind: "refit";
      fontSize: number;
      /** the author's size, kept whether or not it's in force */
      baseFontSizeVC: number;
      text: string;
      width: number;
      height: number;
    }
  /** no allowed font size fits — the container is simply too small */
  | { kind: "overflows" };

/**
 * Whether `fitBoundTextToContainer` owns this text's font size, so that the
 * size the user picked lives in `baseFontSizeVC`. Bound text only, and not
 * an arrow's label (its box is a fraction of the arrow, not a size anyone
 * set) or a sticky note's (upstream fits those, against `baseFontSize`).
 */
export const isAutoFitBoundText = (
  textElement: ExcalidrawTextElement,
  elementsMap: ElementsMap,
) => {
  const container = textElement.containerId
    ? elementsMap.get(textElement.containerId)
    : undefined;
  return (
    !!container && !isArrowElement(container) && !isStickyNoteElement(container)
  );
};

/**
 * The smallest a text set in `fontSize` can be made. One that is already
 * below the minimum can't shrink, but isn't made to grow.
 */
export const getMinFontSize = (fontSize: number) =>
  Math.min(MIN_FONT_SIZE_VC, fontSize);

/** The text laid out at `fontSize`, wrapped to the container's width. */
const layoutBoundTextAt = (
  container: ExcalidrawElement,
  textElement: ExcalidrawTextElement,
  fontSize: number,
  renderEnvironment?: RenderEnvironment,
) => {
  const font = getFontString({ ...textElement, fontSize });
  const text = wrapText(
    textElement.originalText,
    font,
    getBoundTextMaxWidth(container, textElement),
    renderEnvironment,
  );
  const { width, height } = measureText(
    text,
    font,
    textElement.lineHeight,
    renderEnvironment,
  );
  return { fontSize, text, width, height };
};

/**
 * The whole layout `fitBoundTextToContainer` settles on, whatever the
 * text's own layout currently says: for a caller that has only the sizes
 * to go by, such as a version-log replay. Where no size fits, the text is
 * as small as it's allowed to be, and the container keeps its size.
 */
export const getFittedBoundTextLayout = (
  container: ExcalidrawElement,
  textElement: ExcalidrawTextElement,
  renderEnvironment?: RenderEnvironment,
) => {
  const fit = fitBoundTextToContainer(
    container,
    textElement,
    renderEnvironment,
  );
  const baseFontSizeVC = textElement.baseFontSizeVC ?? textElement.fontSize;
  if (fit.kind === "refit") {
    const { fontSize, text, width, height } = fit;
    return { baseFontSizeVC, fontSize, text, width, height };
  }
  return {
    baseFontSizeVC,
    ...layoutBoundTextAt(
      container,
      textElement,
      fit.kind === "fits" ? baseFontSizeVC : getMinFontSize(baseFontSizeVC),
      renderEnvironment,
    ),
  };
};

/**
 * The font sizes a resize that scales the label with its container gives
 * it. The authored size scales too: the fit measures from it, and would
 * otherwise put the label back to the size it was before the resize.
 */
export const getScaledBoundTextFont = (
  container: ExcalidrawElement,
  textElement: ExcalidrawTextElement,
  scale: number,
): { fontSize: number; baseFontSizeVC?: number } => {
  const fontSize = textElement.fontSize * scale;
  return isArrowElement(container) || isStickyNoteElement(container)
    ? { fontSize }
    : {
        fontSize,
        baseFontSizeVC:
          (textElement.baseFontSizeVC ?? textElement.fontSize) * scale,
      };
};

/**
 * Fit a bound text to its container by font size: shrink it when the box
 * is too small for it, and grow it back — up to the size its author
 * chose, held in `baseFontSizeVC` — when there's room again.
 *
 * Excalidraw's default is the opposite: a bound text that outgrows its
 * container makes the *container* bigger, whether the text grew because
 * it was typed into or because the container was narrowed. That turns a
 * one-axis resize into a two-axis one, and it makes a container's size
 * something its label can overrule. Refitting the text instead keeps the
 * box the size the user gave it.
 */
export const fitBoundTextToContainer = (
  container: ExcalidrawElement,
  textElement: ExcalidrawTextElement,
  renderEnvironment?: RenderEnvironment,
): BoundTextFit => {
  const maxWidth = getBoundTextMaxWidth(container, textElement);
  const maxHeight = getBoundTextMaxHeight(
    container,
    textElement as ExcalidrawTextElementWithContainer,
  );

  const layoutAt = (fontSize: number) =>
    layoutBoundTextAt(container, textElement, fontSize, renderEnvironment);
  const fits = (layout: { width: number; height: number }) =>
    layout.height <= maxHeight && layout.width <= maxWidth;

  // Everything is measured against the author's size, not the current
  // one — that's what lets a text that was shrunk earlier come back.
  // It is recorded permanently, not just while a shrink is in force: it
  // is the size the user actually chose, and `fontSize` is a derived
  // value that any container edit may overwrite.
  const authored = textElement.baseFontSizeVC ?? textElement.fontSize;
  const atAuthored = layoutAt(authored);
  if (fits(atAuthored)) {
    return textElement.fontSize === authored &&
      textElement.baseFontSizeVC === authored
      ? { kind: "fits" }
      : { kind: "refit", baseFontSizeVC: authored, ...atAuthored };
  }

  // Even the smallest font we allow can overflow — a container narrower
  // than one unbreakable word, say. There is no fit to report.
  const minFontSize = getMinFontSize(authored);
  const smallest = layoutAt(minFontSize);
  if (!fits(smallest)) {
    return { kind: "overflows" };
  }

  // Both dimensions shrink monotonically with the font size (a smaller
  // font is narrower, wraps to no more lines, and has a shorter line
  // box), so the largest fitting size can be bisected for.
  let low = minFontSize;
  let high = authored;
  let best = smallest;
  for (let i = 0; i < FONT_FIT_PASSES; i++) {
    const mid = (low + high) / 2;
    const layout = layoutAt(mid);
    if (fits(layout)) {
      best = layout;
      low = mid;
    } else {
      high = mid;
    }
  }
  return { kind: "refit", baseFontSizeVC: authored, ...best };
};

/** How closely `getMinExtentForBoundText` finds the limit, and how far on the
 * fitting side of it the answer is left, so that a size built back up from it
 * isn't put past the limit by float error. */
const MIN_EXTENT_SLACK = 0.01;

/**
 * The smallest a container can be made along `axis` with its label still
 * fitting at some font size, if it is `otherExtent` along the other axis.
 * Never more than the container's own extent: one whose label fits at no
 * size already can't get smaller, but isn't asked to grow. 0 where there is
 * no label the fit is responsible for.
 */
export const getMinExtentForBoundText = (
  container: ExcalidrawElement,
  axis: "x" | "y",
  otherExtent: number,
  elementsMap: ElementsMap,
): number => {
  const textElement = getBoundTextElement(container, elementsMap);
  if (!textElement?.text || !isAutoFitBoundText(textElement, elementsMap)) {
    return 0;
  }
  const minFontSize = getMinFontSize(
    textElement.baseFontSizeVC ?? textElement.fontSize,
  );
  const fitsAt = (extent: number) => {
    const box = {
      ...container,
      width: axis === "x" ? extent : otherExtent,
      height: axis === "x" ? otherExtent : extent,
    };
    const { width, height } = layoutBoundTextAt(box, textElement, minFontSize);
    return (
      width <= getBoundTextMaxWidth(box, textElement) &&
      height <= getBoundTextMaxHeight(box, textElement)
    );
  };

  const current = axis === "x" ? container.width : container.height;
  if (!fitsAt(current)) {
    return current;
  }
  let low = 0;
  let high = current;
  while (high - low > MIN_EXTENT_SLACK) {
    const mid = (low + high) / 2;
    if (fitsAt(mid)) {
      high = mid;
    } else {
      low = mid;
    }
  }
  return Math.min(high + MIN_EXTENT_SLACK, current);
};

export const handleBindTextResize = (
  container: ExcalidrawElement,
  scene: Scene,
  transformHandleType: MaybeTransformHandleType,
  shouldMaintainAspectRatio = false,
  shouldResizeFromCenter = false,
  flipByY = false,
  renderEnvironment?: RenderEnvironment,
) => {
  if (isStickyNoteElement(container)) {
    // resize callers pass their intents to `updateStickyNoteLayout` directly
    // and own the bound-arrow pass; this is the fallback for generic callers
    updateStickyNoteLayout(container, scene, {
      bindings: false,
      renderEnvironment,
    });
    return;
  }
  const elementsMap = scene.getNonDeletedElementsMap();
  const boundTextElementId = getBoundTextElementId(container);
  if (!boundTextElementId) {
    return;
  }
  resetOriginalContainerCache(container.id);
  const textElement = getBoundTextElement(container, elementsMap);
  if (textElement && textElement.text) {
    if (!container) {
      return;
    }

    let text = textElement.text;
    let nextHeight = textElement.height;
    let nextWidth = textElement.width;
    let nextFontSize = textElement.fontSize;
    let nextBaseFontSizeVC = textElement.baseFontSizeVC;
    const maxWidth = getBoundTextMaxWidth(container, textElement);
    const maxHeight = getBoundTextMaxHeight(container, textElement);
    let containerHeight = container.height;
    // Upstream rewraps only when the width can have changed. A text this
    // function fits has to be laid out again whatever the handle: an
    // earlier frame may have left it at a smaller size.
    if (
      shouldMaintainAspectRatio ||
      !isArrowElement(container) ||
      (transformHandleType !== "n" && transformHandleType !== "s")
    ) {
      if (text) {
        text = wrapText(
          textElement.originalText,
          getFontString(textElement),
          maxWidth,
          renderEnvironment,
        );
      }
      const metrics = measureText(
        text,
        getFontString(textElement),
        textElement.lineHeight,
        renderEnvironment,
      );
      nextHeight = metrics.height;
      nextWidth = metrics.width;
    }

    // Refit the text to the box rather than letting it push the box back
    // out. Runs on every resize, not just the overflowing ones, so that
    // a text shrunk earlier grows again as the container is enlarged.
    // Aspect-ratio drags included, which have scaled the authored size by
    // now (`getScaledBoundTextFont`), but not arrow labels, whose box
    // isn't a size the user sets.
    if (!isArrowElement(container)) {
      const fit = fitBoundTextToContainer(
        container,
        textElement,
        renderEnvironment,
      );
      if (fit.kind === "refit") {
        nextFontSize = fit.fontSize;
        nextBaseFontSizeVC = fit.baseFontSizeVC;
        text = fit.text;
        nextWidth = fit.width;
        nextHeight = fit.height;
      }
    }

    // increase height in case text element height exceeds (but not an
    // arrow's, which its points determine, and its label doesn't grow)
    if (!isArrowElement(container) && nextHeight > maxHeight) {
      containerHeight = computeContainerDimensionForBoundText(
        nextHeight,
        container.type,
      );

      // Crossing the opposite edge swaps the anchor for text-driven growth.
      const shouldResizeFromTop =
        (transformHandleType === "n" ||
          transformHandleType === "ne" ||
          transformHandleType === "nw") !== flipByY;

      scene.mutateElement(container, {
        height: containerHeight,
        ...getPositionAfterHeightChange(
          container,
          containerHeight,
          shouldResizeFromCenter
            ? "center"
            : shouldResizeFromTop
            ? "bottom"
            : "top",
        ),
      });
    }

    scene.mutateElement(textElement, {
      text,
      width: nextWidth,
      height: nextHeight,
      fontSize: nextFontSize,
      baseFontSizeVC: nextBaseFontSizeVC,
    });

    if (!isArrowElement(container)) {
      scene.mutateElement(
        textElement,
        computeBoundTextPosition(container, textElement, elementsMap),
      );
    }
  }
};

export const computeBoundTextPosition = (
  container: ExcalidrawElement,
  boundTextElement: ExcalidrawTextElementWithContainer,
  elementsMap: ElementsMap,
) => {
  if (isArrowElement(container)) {
    return LinearElementEditor.getBoundTextElementPosition(
      container,
      boundTextElement,
      elementsMap,
    );
  }
  const containerCoords = getContainerCoords(container);
  const maxContainerHeight = getBoundTextMaxHeight(container, boundTextElement);
  const maxContainerWidth = getBoundTextMaxWidth(container, boundTextElement);

  let x;
  let y;
  if (boundTextElement.verticalAlign === VERTICAL_ALIGN.TOP) {
    y = containerCoords.y;
  } else if (boundTextElement.verticalAlign === VERTICAL_ALIGN.BOTTOM) {
    y = containerCoords.y + (maxContainerHeight - boundTextElement.height);
  } else if (isStickyNoteElement(container)) {
    // a note's label body ends above the creation-date footer, but a label
    // centered in that body sits visibly high — center it in the whole
    // padded note while it stays clear of the footer, and only push it up
    // against the body's bottom once it would overlap
    const paddedHeight = container.height - STICKY_NOTE_PADDING * 2;
    y =
      containerCoords.y +
      Math.min(
        (paddedHeight - boundTextElement.height) / 2,
        maxContainerHeight - boundTextElement.height,
      );
  } else {
    y =
      containerCoords.y +
      (maxContainerHeight / 2 - boundTextElement.height / 2);
  }
  if (boundTextElement.textAlign === TEXT_ALIGN.LEFT) {
    x = containerCoords.x;
  } else if (boundTextElement.textAlign === TEXT_ALIGN.RIGHT) {
    x = containerCoords.x + (maxContainerWidth - boundTextElement.width);
  } else {
    x =
      containerCoords.x + (maxContainerWidth / 2 - boundTextElement.width / 2);
  }
  const angle = (container.angle ?? 0) as Radians;

  if (angle !== 0) {
    // A sticky's footer makes its body asymmetric. The body still rotates
    // about the note's center, rather than about its own (higher) center.
    const contentCenter = isStickyNoteElement(container)
      ? pointFrom(
          container.x + container.width / 2,
          container.y + container.height / 2,
        )
      : pointFrom(
          containerCoords.x + maxContainerWidth / 2,
          containerCoords.y + maxContainerHeight / 2,
        );
    const textCenter = pointFrom(
      x + boundTextElement.width / 2,
      y + boundTextElement.height / 2,
    );

    const [rx, ry] = pointRotateRads(textCenter, contentCenter, angle);

    return {
      x: rx - boundTextElement.width / 2,
      y: ry - boundTextElement.height / 2,
    };
  }

  return { x, y };
};

export const getBoundTextElementId = (container: ExcalidrawElement | null) => {
  return container?.boundElements?.length
    ? container?.boundElements?.find((ele) => ele.type === "text")?.id || null
    : null;
};

export const getBoundTextElement = (
  element: ExcalidrawElement | null,
  elementsMap: ElementsMap,
): NonDeleted<ExcalidrawTextElementWithContainer> | null => {
  if (!element) {
    return null;
  }
  const boundTextElementId = getBoundTextElementId(element);

  if (boundTextElementId) {
    const boundTextElement = (elementsMap.get(boundTextElementId) ||
      null) as NonDeleted<ExcalidrawTextElementWithContainer> | null;

    // SAFETY: This should never happen, but log it just in case
    if (boundTextElement && !isNonDeletedElement(boundTextElement)) {
      console.error(
        "[NONDELETED][INVARIANT] Bound text element `isDeleted: true` which is not expected.",
      );
    }

    return boundTextElement;
  }
  return null;
};

export const getContainerElement = <
  T extends ExcalidrawTextElement,
  R extends ExcalidrawTextContainer,
>(
  element: T | null,
  elementsMap: ElementsMap,
): R | null => {
  if (!element) {
    return null;
  }
  if (element.containerId) {
    return (elementsMap.get(element.containerId) || null) as R | null;
  }
  return null;
};

/**
 * The point a text bound to this container centers on — and, for arrows, the
 * point the text tool snaps a new label to.
 */
export const getContainerCenter = (
  container: ExcalidrawElement,
  elementsMap: ElementsMap,
) => {
  if (!isArrowElement(container)) {
    return {
      x: container.x + container.width / 2,
      y: container.y + container.height / 2,
    };
  }

  const center = LinearElementEditor.getBoundTextElementCenter(
    container,
    elementsMap,
  );

  return { x: center[0], y: center[1] };
};

export const getContainerCoords = (container: ExcalidrawElement) => {
  const padding = isStickyNoteElement(container)
    ? STICKY_NOTE_PADDING
    : BOUND_TEXT_PADDING;
  let offsetX = padding;
  let offsetY = padding;

  if (container.type === "ellipse") {
    // The derivation of coordinates is explained in https://github.com/excalidraw/excalidraw/pull/6172
    offsetX += (container.width / 2) * (1 - Math.sqrt(2) / 2);
    offsetY += (container.height / 2) * (1 - Math.sqrt(2) / 2);
  }
  // The derivation of coordinates is explained in https://github.com/excalidraw/excalidraw/pull/6265
  if (container.type === "diamond") {
    offsetX += container.width / 4;
    offsetY += container.height / 4;
  }
  return {
    x: container.x + offsetX,
    y: container.y + offsetY,
  };
};

export const getTextElementAngle = (
  textElement: ExcalidrawTextElement,
  container: ExcalidrawTextContainer | null,
) => {
  if (isArrowElement(container)) {
    return 0;
  }
  if (!container) {
    return textElement.angle;
  }
  return container.angle;
};

export const getBoundTextElementPosition = (
  container: ExcalidrawElement,
  boundTextElement: ExcalidrawTextElementWithContainer,
  elementsMap: ElementsMap,
) => {
  if (isArrowElement(container)) {
    return LinearElementEditor.getBoundTextElementPosition(
      container,
      boundTextElement,
      elementsMap,
    );
  }
};

/**
 * Returns the text element with its accurate coords. An arrow label's
 * position is derived from the arrow at render time rather than kept in
 * sync on the element itself (see getBoundTextElementPosition), so
 * consumers reading a label's coords directly must go through this helper.
 */
export const getTextElementWithAccuratePosition = <
  T extends ExcalidrawTextElement,
>(
  textElement: T,
  elementsMap: ElementsMap,
): T => {
  if (!textElement.containerId) {
    return textElement;
  }
  const container = elementsMap.get(textElement.containerId);
  if (!container || !isArrowElement(container)) {
    return textElement;
  }
  return {
    ...textElement,
    ...LinearElementEditor.getBoundTextElementPosition(
      container,
      textElement as ExcalidrawTextElementWithContainer,
      elementsMap,
    ),
  };
};

export const shouldAllowVerticalAlign = (
  selectedElements: readonly ExcalidrawElement[],
  elementsMap: ElementsMap,
) => {
  return selectedElements.some((element) => {
    if (isBoundToContainer(element)) {
      const container = getContainerElement(element, elementsMap);
      if (isArrowElement(container)) {
        return false;
      }
      return true;
    }
    return false;
  });
};

export const suppportsHorizontalAlign = (
  selectedElements: readonly ExcalidrawElement[],
  elementsMap: ElementsMap,
) => {
  return selectedElements.some((element) => {
    if (isBoundToContainer(element)) {
      const container = getContainerElement(element, elementsMap);
      if (isArrowElement(container)) {
        return false;
      }
      return true;
    }

    return isTextElement(element);
  });
};

const VALID_CONTAINER_TYPES = new Set([
  "rectangle",
  "stickynote",
  "ellipse",
  "diamond",
  "arrow",
]);

export const isValidTextContainer = (element: {
  type: ExcalidrawElementType;
}): element is ExcalidrawTextContainer =>
  VALID_CONTAINER_TYPES.has(element.type);

export const computeContainerDimensionForBoundText = (
  dimension: number,
  containerType: ExtractSetType<typeof VALID_CONTAINER_TYPES>,
) => {
  dimension = Math.ceil(dimension);
  const padding = BOUND_TEXT_PADDING * 2;

  if (containerType === "ellipse") {
    return Math.round(((dimension + padding) / Math.sqrt(2)) * 2);
  }
  if (containerType === "arrow") {
    return dimension + padding * 8;
  }
  if (containerType === "diamond") {
    return 2 * (dimension + padding);
  }
  return dimension + padding;
};

export const getBoundTextMaxWidth = (
  container: ExcalidrawElement,
  boundTextElement: ExcalidrawTextElement | null,
) => {
  const { width } = container;
  if (isArrowElement(container)) {
    const minWidth =
      (boundTextElement?.fontSize ?? DEFAULT_FONT_SIZE) *
      ARROW_LABEL_FONT_SIZE_TO_MIN_WIDTH_RATIO;
    return Math.max(ARROW_LABEL_WIDTH_FRACTION * width, minWidth);
  }
  if (container.type === "ellipse") {
    // The width of the largest rectangle inscribed inside an ellipse is
    // Math.round((ellipse.width / 2) * Math.sqrt(2)) which is derived from
    // equation of an ellipse -https://github.com/excalidraw/excalidraw/pull/6172
    return Math.round((width / 2) * Math.sqrt(2)) - BOUND_TEXT_PADDING * 2;
  }
  if (container.type === "diamond") {
    // The width of the largest rectangle inscribed inside a rhombus is
    // Math.round(width / 2) - https://github.com/excalidraw/excalidraw/pull/6265
    return Math.round(width / 2) - BOUND_TEXT_PADDING * 2;
  }
  return (
    width -
    (isStickyNoteElement(container)
      ? STICKY_NOTE_PADDING
      : BOUND_TEXT_PADDING) *
      2
  );
};

export const getBoundTextMaxHeight = (
  container: ExcalidrawElement,
  boundTextElement: ExcalidrawTextElementWithContainer,
) => {
  const { height } = container;
  if (isStickyNoteElement(container)) {
    // the label body ends above the creation-date footer
    return Math.max(0, height - STICKY_NOTE_BODY_INSET_Y);
  }
  if (isArrowElement(container)) {
    const containerHeight = height - BOUND_TEXT_PADDING * 8 * 2;
    if (containerHeight <= 0) {
      return boundTextElement.height;
    }
    return height;
  }
  if (container.type === "ellipse") {
    // The height of the largest rectangle inscribed inside an ellipse is
    // Math.round((ellipse.height / 2) * Math.sqrt(2)) which is derived from
    // equation of an ellipse - https://github.com/excalidraw/excalidraw/pull/6172
    return Math.round((height / 2) * Math.sqrt(2)) - BOUND_TEXT_PADDING * 2;
  }
  if (container.type === "diamond") {
    // The height of the largest rectangle inscribed inside a rhombus is
    // Math.round(height / 2) - https://github.com/excalidraw/excalidraw/pull/6265
    return Math.round(height / 2) - BOUND_TEXT_PADDING * 2;
  }
  return height - BOUND_TEXT_PADDING * 2;
};

/** retrieves text from text elements and concatenates to a single string */
export const getTextFromElements = (
  elements: readonly ExcalidrawElement[],
  separator = "\n\n",
) => {
  const text = elements
    .reduce((acc: string[], element) => {
      if (isTextElement(element)) {
        acc.push(element.text);
      }
      return acc;
    }, [])
    .join(separator);
  return text;
};

export const DEFAULT_BOUND_TEXT_LABEL_POSITION = 0.5;
