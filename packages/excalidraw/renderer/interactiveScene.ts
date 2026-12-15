import {
  clamp,
  pointDistance,
  pointFrom,
  pointsEqual,
  type GlobalPoint,
  type LocalPoint,
  type Radians,
  bezierEquation,
  pointRotateRads,
} from "@excalidraw/math";

import {
  arrayToMap,
  BIND_MODE_TIMEOUT,
  DEFAULT_SIDEBAR,
  DEFAULT_TRANSFORM_HANDLE_SPACING,
  FRAME_STYLE,
  getFeatureFlag,
  invariant,
  shouldRotateWithDiscreteAngle,
  THEME,
  applyDarkModeFilter,
  VERSION_LOG_SIDEBAR_TAB,
} from "@excalidraw/common";

import {
  deconstructDiamondElement,
  deconstructRectanguloidElement,
  elementCenterPoint,
  getAllMidpoints,
  FOCUS_POINT_SIZE,
  getOmitSidesForEditorInterface,
  getTransformHandles,
  getTransformHandlesFromCoords,
  hasBoundingBox,
  hitElementItself,
  isArrowElement,
  isBindableElement,
  isElbowArrow,
  isFrameLikeElement,
  isImageElement,
  isLinearElement,
  isLineElement,
  isTextElement,
  getTextElementWithAccuratePosition,
  LinearElementEditor,
  getActiveTextElement,
  getElementsInGroup,
  getSelectedGroupIds,
  isSelectedViaGroup,
  selectGroupsFromGivenElements,
} from "@excalidraw/element";

import { renderElement, renderSelectionElement } from "@excalidraw/element";

import {
  getCommonBounds,
  getElementAbsoluteCoords,
  getElementLineSegments,
} from "@excalidraw/element";
import {
  getGlobalFixedPointForBindableElement,
  isFocusPointVisible,
} from "@excalidraw/element";

import rough from "roughjs/bin/rough";

import type { EditorInterface } from "@excalidraw/common";

import type {
  TransformHandles,
  TransformHandleType,
} from "@excalidraw/element";

import type {
  ElementsMap,
  ExcalidrawArrowElement,
  ExcalidrawBindableElement,
  ExcalidrawElement,
  ExcalidrawFrameLikeElement,
  ExcalidrawImageElement,
  ExcalidrawLinearElement,
  ExcalidrawTextElement,
  GroupId,
  NonDeleted,
  NonDeletedExcalidrawElement,
  NonDeletedSceneElementsMap,
} from "@excalidraw/element/types";

import {
  getAlignmentDragMovers,
  type AlignmentDragMovers,
  getVisibleAlignmentGuideLines,
  getVisibleGapGuideLines,
  layOutAlignmentBadges,
  renderAlignmentClusterBadges,
  renderAlignmentHoverHighlights,
  renderAlignmentLockIcons,
  renderAlignmentLocks,
  renderElementAlignmentLocks,
  renderGapAlignmentIcons,
  renderGapAlignmentLocks,
  renderAnchorBorders,
  renderAnchorLockOverlays,
  getAnchorOverlays,
  getClampedExtentIds,
  renderClampedExtents,
} from "../renderer/renderAlignmentLocks";
import { renderSnaps } from "../renderer/renderSnaps";
import { roundRect } from "../renderer/roundRect";
import {
  getActiveConflict,
  getCandidateElements,
  getPickingConflict,
  getSessionSubjects,
} from "../versionLog/conflictPicking";
import { describeDroppedAlignment } from "../versionLog/placement";
import { animationGuides } from "../versionLog/animation";
import {
  getScrollBars,
  SCROLLBAR_COLOR,
  SCROLLBAR_WIDTH,
} from "../scene/scrollbars";

import { getClientColor, renderRemoteCursors } from "../clients";
import {
  getTextAutoResizeHandle,
  getTextBoxPadding,
} from "../textAutoResizeHandle";

import {
  bootstrapCanvas,
  fillCircle,
  getNormalizedCanvasDimensions,
  strokeRectWithRotation_simple,
  snapScrollToDevicePixels,
} from "./helpers";
import {
  drawBindingLeader,
  drawBindingPadlock,
  drawElementIdLabel,
  getNarrowIndicatorLineDash,
  getWideIndicatorLineDash,
} from "./indicatorHelpers";
import {
  renderBrokenAlignments,
  renderConflictWash,
  renderHeldAlignments,
  renderMissingOutline,
  renderRefusalLabel,
  renderStandInConnector,
  renderStandInOutline,
} from "./renderConflictResolution";
import {
  getSceneDanglingAlignmentLines,
  isDanglingLineSelected,
  renderDanglingAlignmentIcons,
  renderDanglingAlignmentLines,
} from "./renderDanglingAlignments";

import type {
  AppState,
  AppClassProperties,
  InteractiveCanvasAppState,
} from "../types";
import type {
  InteractiveCanvasRenderConfig,
  InteractiveSceneRenderConfig,
  RenderableElementsMap,
} from "../scene/types";

// The interactive canvas used to be inverted in dark mode via a CSS filter
// (`invert(93%) hue-rotate(180deg)`), which is prohibitively slow in browsers
// that composite in software (e.g. Firefox on software WebRender). We now map
// the colors in JS instead (see `applyDarkModeFilter`), so the dark-mode
// values below are the post-filter equivalents of the previous ones.
// ---------------------------------------------------------------------------

const BINDING_HIGHLIGHT_RGB = {
  [THEME.LIGHT]: "106, 189, 252",
  [THEME.DARK]: "104, 182, 240",
} as const;

const BINDING_MIDPOINT_COLOR = {
  [THEME.LIGHT]: "rgba(65, 65, 65, 0.5)",
  [THEME.DARK]: "rgba(237, 237, 237, 0.8)",
} as const;

const SEARCH_MATCH_COLOR = {
  [THEME.LIGHT]: {
    focus: "rgba(255, 124, 0, 0.4)",
    match: "rgba(255, 226, 0, 0.4)",
  },
  [THEME.DARK]: {
    focus: "rgba(250, 123, 53, 0.4)",
    match: "rgba(221, 181, 136, 0.4)",
  },
} as const;

/** maps a light-mode UI color to its dark-mode counterpart when in dark mode */
const getThemedColor = (
  color: string,
  theme: InteractiveCanvasAppState["theme"],
) => applyDarkModeFilter(color, theme === THEME.DARK);

const renderElbowArrowMidPointHighlight = (
  context: CanvasRenderingContext2D,
  appState: InteractiveCanvasAppState,
) => {
  invariant(appState.selectedLinearElement, "selectedLinearElement is null");

  const { segmentMidPointHoveredCoords } = appState.selectedLinearElement;

  invariant(segmentMidPointHoveredCoords, "midPointCoords is null");

  highlightPoint(segmentMidPointHoveredCoords, context, appState);
};

const renderLinearElementPointHighlight = (
  context: CanvasRenderingContext2D,
  appState: InteractiveCanvasAppState,
  elementsMap: ElementsMap,
) => {
  const { elementId, hoverPointIndex } = appState.selectedLinearElement!;
  if (
    appState.selectedLinearElement?.isEditing &&
    appState.selectedLinearElement?.selectedPointsIndices?.includes(
      hoverPointIndex,
    )
  ) {
    return;
  }
  if (appState.selectedLinearElement?.isDragging) {
    return;
  }
  const element = LinearElementEditor.getElement(elementId, elementsMap);

  if (!element) {
    return;
  }
  const point = LinearElementEditor.getPointAtIndexGlobalCoordinates(
    element,
    hoverPointIndex,
    elementsMap,
  );
  highlightPoint(point, context, appState);
};

/** draws the point marker in scene coordinates */
const highlightPoint = <Point extends LocalPoint | GlobalPoint>(
  point: Point,
  context: CanvasRenderingContext2D,
  appState: InteractiveCanvasAppState,
) => {
  context.save();
  context.translate(appState.scrollX, appState.scrollY);

  context.fillStyle = getThemedColor(
    "rgba(105, 101, 219, 0.4)",
    appState.theme,
  );

  fillCircle(
    context,
    point[0],
    point[1],
    LinearElementEditor.POINT_HANDLE_SIZE / appState.zoom.value,
    false,
  );

  context.restore();
};

const renderSingleLinearPoint = <Point extends GlobalPoint | LocalPoint>(
  context: CanvasRenderingContext2D,
  appState: InteractiveCanvasAppState,
  point: Point,
  radius: number,
  isSelected: boolean,
  isPhantomPoint: boolean,
  isOverlappingPoint: boolean,
) => {
  context.strokeStyle = getThemedColor("#5e5ad8", appState.theme);
  context.setLineDash([]);
  context.fillStyle = getThemedColor(
    "rgba(255, 255, 255, 0.9)",
    appState.theme,
  );
  if (isSelected) {
    context.fillStyle = getThemedColor(
      "rgba(134, 131, 226, 0.9)",
      appState.theme,
    );
  } else if (isPhantomPoint) {
    context.fillStyle = getThemedColor(
      "rgba(177, 151, 252, 0.7)",
      appState.theme,
    );
  }

  fillCircle(
    context,
    point[0],
    point[1],
    (isOverlappingPoint
      ? radius * (appState.selectedLinearElement?.isEditing ? 1.5 : 2)
      : radius) / appState.zoom.value,
    !isPhantomPoint,
    !isOverlappingPoint || isSelected,
  );
};

const renderBindingHighlightForBindableElement_simple = (
  context: CanvasRenderingContext2D,
  suggestedBinding: NonNullable<AppState["suggestedBinding"]>,
  elementsMap: ElementsMap,
  appState: InteractiveCanvasAppState,
  pointerCoords: GlobalPoint | null,
  angleLocked = false,
) => {
  const enclosingFrame =
    suggestedBinding.element.frameId &&
    elementsMap.get(suggestedBinding.element.frameId);
  if (enclosingFrame && isFrameLikeElement(enclosingFrame)) {
    context.translate(enclosingFrame.x, enclosingFrame.y);

    context.beginPath();

    if (FRAME_STYLE.radius && context.roundRect) {
      context.roundRect(
        -1,
        -1,
        enclosingFrame.width + 1,
        enclosingFrame.height + 1,
        FRAME_STYLE.radius / appState.zoom.value,
      );
    } else {
      context.rect(-1, -1, enclosingFrame.width + 1, enclosingFrame.height + 1);
    }

    context.clip();

    context.translate(-enclosingFrame.x, -enclosingFrame.y);
  }

  switch (suggestedBinding.element.type) {
    case "magicframe":
    case "frame":
      context.save();

      context.translate(suggestedBinding.element.x, suggestedBinding.element.y);

      context.lineWidth = FRAME_STYLE.strokeWidth / appState.zoom.value;
      context.strokeStyle = `rgba(${BINDING_HIGHLIGHT_RGB[appState.theme]}, 1)`;

      if (FRAME_STYLE.radius && context.roundRect) {
        context.beginPath();
        context.roundRect(
          0,
          0,
          suggestedBinding.element.width,
          suggestedBinding.element.height,
          FRAME_STYLE.radius / appState.zoom.value,
        );
        context.stroke();
        context.closePath();
      } else {
        context.strokeRect(
          0,
          0,
          suggestedBinding.element.width,
          suggestedBinding.element.height,
        );
      }

      context.restore();
      break;
    default:
      context.save();

      const center = elementCenterPoint(suggestedBinding.element, elementsMap);

      context.translate(center[0], center[1]);
      context.rotate(suggestedBinding.element.angle as Radians);
      context.translate(-center[0], -center[1]);

      context.translate(suggestedBinding.element.x, suggestedBinding.element.y);

      context.lineWidth =
        clamp(1.75, suggestedBinding.element.strokeWidth, 4) /
        Math.max(0.25, appState.zoom.value);
      context.strokeStyle = `rgba(${BINDING_HIGHLIGHT_RGB[appState.theme]}, 1)`;

      switch (suggestedBinding.element.type) {
        case "ellipse":
          context.beginPath();
          context.ellipse(
            suggestedBinding.element.width / 2,
            suggestedBinding.element.height / 2,
            suggestedBinding.element.width / 2,
            suggestedBinding.element.height / 2,
            0,
            0,
            2 * Math.PI,
          );
          context.closePath();
          context.stroke();
          break;
        case "diamond":
          {
            const [segments, curves] = deconstructDiamondElement(
              suggestedBinding.element,
            );

            // Draw each line segment individually
            segments.forEach((segment) => {
              context.beginPath();
              context.moveTo(
                segment[0][0] - suggestedBinding.element.x,
                segment[0][1] - suggestedBinding.element.y,
              );
              context.lineTo(
                segment[1][0] - suggestedBinding.element.x,
                segment[1][1] - suggestedBinding.element.y,
              );
              context.stroke();
            });

            // Draw each curve individually (for rounded corners)
            curves.forEach((curve) => {
              const [start, control1, control2, end] = curve;
              context.beginPath();
              context.moveTo(
                start[0] - suggestedBinding.element.x,
                start[1] - suggestedBinding.element.y,
              );
              context.bezierCurveTo(
                control1[0] - suggestedBinding.element.x,
                control1[1] - suggestedBinding.element.y,
                control2[0] - suggestedBinding.element.x,
                control2[1] - suggestedBinding.element.y,
                end[0] - suggestedBinding.element.x,
                end[1] - suggestedBinding.element.y,
              );
              context.stroke();
            });
          }

          break;
        default:
          {
            const [segments, curves] = deconstructRectanguloidElement(
              suggestedBinding.element,
            );

            // Draw each line segment individually
            segments.forEach((segment) => {
              context.beginPath();
              context.moveTo(
                segment[0][0] - suggestedBinding.element.x,
                segment[0][1] - suggestedBinding.element.y,
              );
              context.lineTo(
                segment[1][0] - suggestedBinding.element.x,
                segment[1][1] - suggestedBinding.element.y,
              );
              context.stroke();
            });

            // Draw each curve individually (for rounded corners)
            curves.forEach((curve) => {
              const [start, control1, control2, end] = curve;
              context.beginPath();
              context.moveTo(
                start[0] - suggestedBinding.element.x,
                start[1] - suggestedBinding.element.y,
              );
              context.bezierCurveTo(
                control1[0] - suggestedBinding.element.x,
                control1[1] - suggestedBinding.element.y,
                control2[0] - suggestedBinding.element.x,
                control2[1] - suggestedBinding.element.y,
                end[0] - suggestedBinding.element.x,
                end[1] - suggestedBinding.element.y,
              );
              context.stroke();
            });
          }

          break;
      }

      context.restore();

      break;
  }

  // Draw midpoint indicators
  if (
    appState.isMidpointSnappingEnabled &&
    !appState.gridModeEnabled &&
    !angleLocked &&
    (isFrameLikeElement(suggestedBinding.element) ||
      isBindableElement(suggestedBinding.element))
  ) {
    const linearElement = appState.selectedLinearElement;
    const arrow =
      linearElement?.elementId &&
      LinearElementEditor.getElement(linearElement.elementId, elementsMap);
    const isElbow =
      (arrow && isElbowArrow(arrow)) ||
      (appState.activeTool.type === "arrow" &&
        appState.currentItemArrowType === "elbow");
    const cursorIsInsideBindable =
      pointerCoords &&
      hitElementItself({
        point: pointerCoords,
        element: suggestedBinding.element,
        elementsMap,
        threshold: 0,
        overrideShouldTestInside: true,
      });

    // VERSION-LOG: the four midpoints are drawn for every arrow type,
    // and all four at once, rather than only the one being approached.
    //
    // They are the only places on the outline an arrow may attach (see
    // `isAtEdgeMidpoint` in binding.ts), so they have to be visible
    // *before* the pointer is near one — revealing a port only once you
    // have already found it is no help in finding it. This is what elbow
    // arrows have always done; the branch below now takes it for
    // everything.
    {
      context.save();

      const midpointRadius = 4 / appState.zoom.value;
      // Every other midpoint is drawn in the resting style. Only the
      // highlight stays conditional on the cursor being outside the
      // shape: inside, the arrow binds to the interior, so highlighting
      // a port would promise an attachment that won't happen.
      const highlightedMidpoint =
        !cursorIsInsideBindable || isElbow
          ? suggestedBinding.midPoint
          : undefined;
      const midpoints = getAllMidpoints(suggestedBinding.element, elementsMap);

      context.fillStyle = BINDING_MIDPOINT_COLOR[appState.theme];
      for (const midpoint of midpoints) {
        if (highlightedMidpoint && pointsEqual(midpoint, highlightedMidpoint)) {
          continue;
        }
        context.beginPath();
        context.arc(midpoint[0], midpoint[1], midpointRadius, 0, 2 * Math.PI);
        context.fill();
      }

      if (highlightedMidpoint) {
        context.fillStyle = `rgba(${BINDING_HIGHLIGHT_RGB[appState.theme]}, 1)`;
        context.beginPath();
        context.arc(
          highlightedMidpoint[0],
          highlightedMidpoint[1],
          midpointRadius,
          0,
          2 * Math.PI,
        );
        context.fill();
      }

      context.restore();
    }
  }
};

const renderBindingHighlightForBindableElement_complex = (
  app: AppClassProperties,
  context: CanvasRenderingContext2D,
  element: ExcalidrawBindableElement,
  allElementsMap: NonDeletedSceneElementsMap,
  appState: InteractiveCanvasAppState,
  deltaTime: number,
  state?: { runtime: number },
) => {
  const countdownInProgress =
    app.state.bindMode === "orbit" && app.bindModeHandler !== null;

  const remainingTime =
    BIND_MODE_TIMEOUT -
    (state?.runtime ?? (countdownInProgress ? 0 : BIND_MODE_TIMEOUT));
  const opacity = clamp((1 / BIND_MODE_TIMEOUT) * remainingTime, 0.0001, 1);
  const offset = element.strokeWidth / 2;

  const enclosingFrame = element.frameId && allElementsMap.get(element.frameId);
  if (enclosingFrame && isFrameLikeElement(enclosingFrame)) {
    context.translate(enclosingFrame.x, enclosingFrame.y);

    context.beginPath();

    if (FRAME_STYLE.radius && context.roundRect) {
      context.roundRect(
        -1,
        -1,
        enclosingFrame.width + 1,
        enclosingFrame.height + 1,
        FRAME_STYLE.radius / appState.zoom.value,
      );
    } else {
      context.rect(-1, -1, enclosingFrame.width + 1, enclosingFrame.height + 1);
    }

    context.clip();

    context.translate(-enclosingFrame.x, -enclosingFrame.y);
  }

  switch (element.type) {
    case "magicframe":
    case "frame":
      context.save();

      context.translate(element.x, element.y);

      context.lineWidth = FRAME_STYLE.strokeWidth / appState.zoom.value;
      context.strokeStyle = `rgba(${
        BINDING_HIGHLIGHT_RGB[appState.theme]
      }, ${opacity})`;

      if (FRAME_STYLE.radius && context.roundRect) {
        context.beginPath();
        context.roundRect(
          0,
          0,
          element.width,
          element.height,
          FRAME_STYLE.radius / appState.zoom.value,
        );
        context.stroke();
        context.closePath();
      } else {
        context.strokeRect(0, 0, element.width, element.height);
      }

      context.restore();
      break;
    default:
      context.save();

      const center = elementCenterPoint(element, allElementsMap);
      const cx = center[0] + appState.scrollX;
      const cy = center[1] + appState.scrollY;

      context.translate(cx, cy);
      context.rotate(element.angle as Radians);
      context.translate(-cx, -cy);

      context.translate(
        element.x + appState.scrollX - offset,
        element.y + appState.scrollY - offset,
      );

      context.lineWidth =
        clamp(2.5, element.strokeWidth * 1.75, 4) /
        Math.max(0.25, appState.zoom.value);
      context.strokeStyle = `rgba(${BINDING_HIGHLIGHT_RGB[appState.theme]}, ${
        opacity / 2
      })`;

      switch (element.type) {
        case "ellipse":
          context.beginPath();
          context.ellipse(
            (element.width + offset * 2) / 2,
            (element.height + offset * 2) / 2,
            (element.width + offset * 2) / 2,
            (element.height + offset * 2) / 2,
            0,
            0,
            2 * Math.PI,
          );
          context.closePath();
          context.stroke();
          break;
        case "diamond":
          {
            const [segments, curves] = deconstructDiamondElement(
              element,
              offset,
            );

            // Draw each line segment individually
            segments.forEach((segment) => {
              context.beginPath();
              context.moveTo(
                segment[0][0] - element.x + offset,
                segment[0][1] - element.y + offset,
              );
              context.lineTo(
                segment[1][0] - element.x + offset,
                segment[1][1] - element.y + offset,
              );
              context.stroke();
            });

            // Draw each curve individually (for rounded corners)
            curves.forEach((curve) => {
              const [start, control1, control2, end] = curve;
              context.beginPath();
              context.moveTo(
                start[0] - element.x + offset,
                start[1] - element.y + offset,
              );
              context.bezierCurveTo(
                control1[0] - element.x + offset,
                control1[1] - element.y + offset,
                control2[0] - element.x + offset,
                control2[1] - element.y + offset,
                end[0] - element.x + offset,
                end[1] - element.y + offset,
              );
              context.stroke();
            });
          }

          break;
        default:
          {
            const [segments, curves] = deconstructRectanguloidElement(
              element,
              offset,
            );

            // Draw each line segment individually
            segments.forEach((segment) => {
              context.beginPath();
              context.moveTo(
                segment[0][0] - element.x + offset,
                segment[0][1] - element.y + offset,
              );
              context.lineTo(
                segment[1][0] - element.x + offset,
                segment[1][1] - element.y + offset,
              );
              context.stroke();
            });

            // Draw each curve individually (for rounded corners)
            curves.forEach((curve) => {
              const [start, control1, control2, end] = curve;
              context.beginPath();
              context.moveTo(
                start[0] - element.x + offset,
                start[1] - element.y + offset,
              );
              context.bezierCurveTo(
                control1[0] - element.x + offset,
                control1[1] - element.y + offset,
                control2[0] - element.x + offset,
                control2[1] - element.y + offset,
                end[0] - element.x + offset,
                end[1] - element.y + offset,
              );
              context.stroke();
            });
          }

          break;
      }

      context.restore();

      break;
  }

  // Middle indicator is not rendered after it expired
  if (!countdownInProgress || (state?.runtime ?? 0) > BIND_MODE_TIMEOUT) {
    return;
  }

  const radius = 0.5 * (Math.min(element.width, element.height) / 2);

  // Draw center snap area
  if (!isFrameLikeElement(element)) {
    context.save();
    context.translate(
      element.x + appState.scrollX,
      element.y + appState.scrollY,
    );

    const PROGRESS_RATIO = (1 / BIND_MODE_TIMEOUT) * remainingTime;

    context.strokeStyle = getThemedColor("rgba(0, 0, 0, 0.2)", appState.theme);
    context.lineWidth = 1 / appState.zoom.value;
    context.setLineDash(getWideIndicatorLineDash(appState.zoom.value));
    context.lineDashOffset = (-PROGRESS_RATIO * 10) / appState.zoom.value;

    context.beginPath();
    context.ellipse(
      element.width / 2,
      element.height / 2,
      radius,
      radius,
      0,
      0,
      2 * Math.PI,
    );
    context.stroke();

    // context.strokeStyle = "transparent";
    context.fillStyle = getThemedColor("rgba(0, 0, 0, 0.04)", appState.theme);
    context.beginPath();
    context.ellipse(
      element.width / 2,
      element.height / 2,
      radius * (1 - opacity),
      radius * (1 - opacity),
      0,
      0,
      2 * Math.PI,
    );

    context.fill();

    context.restore();

    if (
      appState.isMidpointSnappingEnabled &&
      !appState.gridModeEnabled &&
      (!app.lastPointerMoveEvent ||
        !shouldRotateWithDiscreteAngle(app.lastPointerMoveEvent))
    ) {
      // Draw midpoint indicators
      context.save();
      context.translate(
        element.x + appState.scrollX,
        element.y + appState.scrollY,
      );

      const midpointRadius = 5 / appState.zoom.value;
      const cutoutPadding = 5 / appState.zoom.value;
      const cutoutRadius = midpointRadius + cutoutPadding;

      let midpoints;
      if (element.type === "diamond") {
        const [, curves] = deconstructDiamondElement(element);
        const center = elementCenterPoint(element, allElementsMap);

        midpoints = curves.map((curve) => {
          const point = bezierEquation(curve, 0.5);
          const rotatedPoint = pointRotateRads(point, center, element.angle);
          return {
            x: rotatedPoint[0] - element.x,
            y: rotatedPoint[1] - element.y,
          };
        });
      } else {
        const center = elementCenterPoint(element, allElementsMap);
        const basePoints = [
          { x: element.width / 2, y: 0 }, // TOP
          { x: element.width, y: element.height / 2 }, // RIGHT
          { x: element.width / 2, y: element.height }, // BOTTOM
          { x: 0, y: element.height / 2 }, // LEFT
        ];
        midpoints = basePoints.map((point) => {
          const globalPoint = pointFrom<GlobalPoint>(
            point.x + element.x,
            point.y + element.y,
          );
          const rotatedPoint = pointRotateRads(
            globalPoint,
            center,
            element.angle,
          );
          return {
            x: rotatedPoint[0] - element.x,
            y: rotatedPoint[1] - element.y,
          };
        });
      }

      // Clear cutouts around midpoints
      midpoints.forEach((midpoint) => {
        context.clearRect(
          midpoint.x - cutoutRadius,
          midpoint.y - cutoutRadius,
          cutoutRadius * 2,
          cutoutRadius * 2,
        );
      });

      context.fillStyle = `rgba(${
        BINDING_HIGHLIGHT_RGB[appState.theme]
      }, ${opacity})`;

      midpoints.forEach((midpoint) => {
        context.beginPath();
        context.arc(midpoint.x, midpoint.y, midpointRadius, 0, 2 * Math.PI);
        context.fill();
      });

      context.restore();
    }
  }

  return {
    runtime: (state?.runtime ?? 0) + deltaTime,
  };
};

const renderBindingHighlightForBindableElement = (
  app: AppClassProperties,
  context: CanvasRenderingContext2D,
  suggestedBinding: AppState["suggestedBinding"],
  allElementsMap: NonDeletedSceneElementsMap,
  appState: InteractiveCanvasAppState,
  deltaTime: number,
  state?: { runtime: number },
) => {
  if (suggestedBinding === null) {
    return;
  }

  if (getFeatureFlag("COMPLEX_BINDINGS")) {
    return renderBindingHighlightForBindableElement_complex(
      app,
      context,
      suggestedBinding.element,
      allElementsMap,
      appState,
      deltaTime,
      state,
    );
  }

  context.save();
  context.translate(appState.scrollX, appState.scrollY);
  const pointerCoords = app.lastPointerMoveCoords
    ? pointFrom<GlobalPoint>(
        app.lastPointerMoveCoords.x,
        app.lastPointerMoveCoords.y,
      )
    : null;
  const angleLocked =
    !!app.lastPointerMoveEvent &&
    shouldRotateWithDiscreteAngle(app.lastPointerMoveEvent);
  renderBindingHighlightForBindableElement_simple(
    context,
    suggestedBinding,
    allElementsMap,
    appState,
    pointerCoords,
    angleLocked,
  );
  context.restore();
};

type ElementSelectionBorder = {
  angle: number;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  selectionColors: string[];
  dashed?: boolean;
  cx: number;
  cy: number;
  activeEmbeddable: boolean;
  padding?: number;
};

const renderSelectionBorder = (
  context: CanvasRenderingContext2D,
  appState: InteractiveCanvasAppState,
  elementProperties: ElementSelectionBorder,
) => {
  const {
    angle,
    x1,
    y1,
    x2,
    y2,
    selectionColors,
    cx,
    cy,
    dashed,
    activeEmbeddable,
  } = elementProperties;
  const elementWidth = x2 - x1;
  const elementHeight = y2 - y1;

  const padding =
    elementProperties.padding ?? DEFAULT_TRANSFORM_HANDLE_SPACING * 2;

  const linePadding = padding / appState.zoom.value;
  const lineWidth = 8 / appState.zoom.value;
  const spaceWidth = 4 / appState.zoom.value;

  context.save();
  context.translate(appState.scrollX, appState.scrollY);
  context.lineWidth = (activeEmbeddable ? 4 : 1) / appState.zoom.value;

  const count = selectionColors.length;
  for (let index = 0; index < count; ++index) {
    context.strokeStyle = selectionColors[index];
    if (dashed) {
      context.setLineDash([
        lineWidth,
        spaceWidth + (lineWidth + spaceWidth) * (count - 1),
      ]);
    }
    context.lineDashOffset = (lineWidth + spaceWidth) * index;
    strokeRectWithRotation_simple(
      context,
      x1 - linePadding,
      y1 - linePadding,
      elementWidth + linePadding * 2,
      elementHeight + linePadding * 2,
      cx,
      cy,
      angle,
    );
  }
  context.restore();
};

/**
 * VERSION-LOG: the selection halo — a thick green tracing of each
 * selected element's own silhouette.
 *
 * The dashed boxes upstream draws are a poor answer to "what is selected"
 * in this fork: an arrow has no box at all now (see `hasBoundingBox`), a
 * single selection's box is easily read as a transform frame rather than
 * a membership marker, and a multi-selection stacks per-element boxes,
 * group boxes and the common box until none of them reads as anything.
 * Tracing the shape itself can't be ambiguous — the mark is *on* the
 * thing that's selected.
 *
 * Green, not blue: blue is already spoken for several times over in this
 * editor — frame highlights, binding suggestions, the link affordance,
 * remote cursors — so a blue halo would be one more thing to
 * disambiguate rather than the unambiguous answer it's meant to be.
 *
 * It also has to be unmistakably editor chrome rather than artwork,
 * since a user can draw a green stroke of any width. Nothing about the
 * colour alone can guarantee that, so the halo leans on properties a
 * drawn stroke doesn't have: it's translucent while the shape underneath
 * stays fully opaque, it's much wider than any default stroke width, and
 * it holds that width in *screen* space, so it doesn't scale with zoom.
 *
 * Drawn as one path per element and stroked once, so the overlaps where
 * segments meet don't compound the alpha into darker blobs at corners.
 */
const SELECTION_HALO_COLOR = "rgba(0, 184, 100, 0.4)";
/** Screen-space px, i.e. divided by zoom before use. */
const SELECTION_HALO_WIDTH = 10;

const renderSelectionHalo = (
  context: CanvasRenderingContext2D,
  appState: InteractiveCanvasAppState,
  selectedElements: readonly NonDeletedExcalidrawElement[],
  elementsMap: ElementsMap,
) => {
  if (selectedElements.length === 0) {
    return;
  }

  context.save();
  context.translate(appState.scrollX, appState.scrollY);
  context.setLineDash([]);
  context.strokeStyle = SELECTION_HALO_COLOR;
  context.lineWidth = SELECTION_HALO_WIDTH / appState.zoom.value;
  context.lineCap = "round";
  context.lineJoin = "round";

  for (const element of selectedElements) {
    // a frame's own border already reads as a container edge, and a halo
    // on it would swamp everything inside
    if (isFrameLikeElement(element)) {
      continue;
    }
    context.beginPath();
    // `getElementLineSegments` samples curves and rounded corners into
    // segments, so this follows the real outline for every element type —
    // including arrows, which is the case the boxes never covered.
    for (const [from, to] of getElementLineSegments(element, elementsMap)) {
      context.moveTo(from[0], from[1]);
      context.lineTo(to[0], to[1]);
    }
    context.stroke();
  }

  context.restore();
};

const renderFrameHighlight = (
  context: CanvasRenderingContext2D,
  appState: InteractiveCanvasAppState,
  frame: NonDeleted<ExcalidrawFrameLikeElement>,
  elementsMap: ElementsMap,
) => {
  const [x1, y1, x2, y2] = getElementAbsoluteCoords(frame, elementsMap);
  const width = x2 - x1;
  const height = y2 - y1;

  context.strokeStyle = getThemedColor("rgb(0,118,255)", appState.theme);
  context.lineWidth = FRAME_STYLE.strokeWidth / appState.zoom.value;

  context.save();
  context.translate(appState.scrollX, appState.scrollY);
  strokeRectWithRotation_simple(
    context,
    x1,
    y1,
    width,
    height,
    x1 + width / 2,
    y1 + height / 2,
    frame.angle,
    false,
    FRAME_STYLE.radius / appState.zoom.value,
  );
  context.restore();
};

const renderElementsBoxHighlight = (
  context: CanvasRenderingContext2D,
  appState: InteractiveCanvasAppState,
  elements: readonly NonDeletedExcalidrawElement[],
  config?: { colors?: string[]; dashed?: boolean },
) => {
  const {
    colors = [getThemedColor("rgb(0,118,255)", appState.theme)],
    dashed = false,
  } = config || {};
  const individualElements = elements.filter(
    (element) => element.groupIds.length === 0,
  );

  const elementsInGroups = elements.filter(
    (element) => element.groupIds.length > 0,
  );

  const getSelectionFromElements = (elements: ExcalidrawElement[]) => {
    const [x1, y1, x2, y2] = getCommonBounds(elements);
    return {
      angle: 0,
      x1,
      x2,
      y1,
      y2,
      selectionColors: colors,
      dashed,
      cx: x1 + (x2 - x1) / 2,
      cy: y1 + (y2 - y1) / 2,
      activeEmbeddable: false,
    };
  };

  const getSelectionForGroupId = (groupId: GroupId) => {
    const groupElements = getElementsInGroup(elements, groupId);
    return getSelectionFromElements(groupElements);
  };

  Object.entries(selectGroupsFromGivenElements(elementsInGroups, appState))
    .filter(([id, isSelected]) => isSelected)
    .map(([id, isSelected]) => id)
    .map((groupId) => getSelectionForGroupId(groupId))
    .concat(
      individualElements.map((element) => getSelectionFromElements([element])),
    )
    .forEach((selection) =>
      renderSelectionBorder(context, appState, selection),
    );
};

const renderLinearPointHandles = (
  context: CanvasRenderingContext2D,
  appState: InteractiveCanvasAppState,
  element: NonDeleted<ExcalidrawLinearElement>,
  elementsMap: RenderableElementsMap,
) => {
  if (!appState.selectedLinearElement) {
    return;
  }
  context.save();
  context.translate(appState.scrollX, appState.scrollY);
  context.lineWidth = 1 / appState.zoom.value;
  const points: GlobalPoint[] = LinearElementEditor.getPointsGlobalCoordinates(
    element,
    elementsMap,
  );

  const { POINT_HANDLE_SIZE } = LinearElementEditor;
  const radius = appState.selectedLinearElement?.isEditing
    ? POINT_HANDLE_SIZE
    : POINT_HANDLE_SIZE / 2;

  const _isElbowArrow = isElbowArrow(element);
  const _isLineElement = isLineElement(element);

  points.forEach((point, idx) => {
    if (_isElbowArrow && idx !== 0 && idx !== points.length - 1) {
      return;
    }

    const isOverlappingPoint =
      idx > 0 &&
      (idx !== points.length - 1 || !_isLineElement || !element.polygon) &&
      pointsEqual(
        point,
        idx === points.length - 1 ? points[0] : points[idx - 1],
        2 / appState.zoom.value,
      );

    let isSelected =
      !!appState.selectedLinearElement?.isEditing &&
      !!appState.selectedLinearElement?.selectedPointsIndices?.includes(idx);
    // when element is a polygon, highlight the last point as well if first
    // point is selected since they overlap and the last point tends to be
    // rendered on top
    if (
      _isLineElement &&
      element.polygon &&
      !isSelected &&
      idx === element.points.length - 1 &&
      !!appState.selectedLinearElement?.isEditing &&
      !!appState.selectedLinearElement?.selectedPointsIndices?.includes(0)
    ) {
      isSelected = true;
    }

    renderSingleLinearPoint(
      context,
      appState,
      point,
      radius,
      isSelected,
      false,
      isOverlappingPoint,
    );
  });

  // Rendering segment mid points
  if (isElbowArrow(element)) {
    const fixedSegments =
      element.fixedSegments?.map((segment) => segment.index) || [];
    points.slice(0, -1).forEach((p, idx) => {
      if (
        !LinearElementEditor.isSegmentTooShort(
          element,
          points[idx + 1],
          points[idx],
          idx,
          appState.zoom,
          elementsMap,
        )
      ) {
        renderSingleLinearPoint(
          context,
          appState,
          pointFrom<GlobalPoint>(
            (p[0] + points[idx + 1][0]) / 2,
            (p[1] + points[idx + 1][1]) / 2,
          ),
          POINT_HANDLE_SIZE / 2,
          false,
          !fixedSegments.includes(idx + 1),
          false,
        );
      }
    });
  } else {
    const midPoints = LinearElementEditor.getEditorMidPoints(
      element,
      elementsMap,
      appState,
    ).filter(
      (midPoint, idx, midPoints): midPoint is GlobalPoint =>
        midPoint !== null &&
        !(isElbowArrow(element) && (idx === 0 || idx === midPoints.length - 1)),
    );

    midPoints.forEach((segmentMidPoint) => {
      if (
        appState.selectedLinearElement?.isEditing ||
        points.length === 2 ||
        LinearElementEditor.hasMidpointsOutsideEditor(element)
      ) {
        renderSingleLinearPoint(
          context,
          appState,
          segmentMidPoint,
          POINT_HANDLE_SIZE / 2,
          false,
          true,
          false,
        );
      }
    });
  }

  context.restore();
};

/** Colour of the binding affordances — the focus-point padlock and its
 * connection line. */
const BINDING_INDICATOR_COLOR = "rgba(134, 131, 226, 0.6)";
const BINDING_INDICATOR_COLOR_HOVER = "rgba(134, 131, 226, 0.9)";

const renderFocusPointConnectionLine = (
  context: CanvasRenderingContext2D,
  appState: InteractiveCanvasAppState,
  fromPoint: GlobalPoint,
  toPoint: GlobalPoint,
) => {
  context.save();
  context.translate(appState.scrollX, appState.scrollY);

  context.strokeStyle = getThemedColor(
    BINDING_INDICATOR_COLOR,
    appState.theme,
  );
  context.lineWidth = 1 / appState.zoom.value;
  context.setLineDash(getWideIndicatorLineDash(appState.zoom.value));

  context.beginPath();
  context.moveTo(fromPoint[0], fromPoint[1]);
  context.lineTo(toPoint[0], toPoint[1]);
  context.stroke();

  context.restore();
};

const renderFocusPointCicle = (
  context: CanvasRenderingContext2D,
  appState: InteractiveCanvasAppState,
  point: GlobalPoint,
  radius: number,
  isHovered: boolean,
) => {
  context.save();
  context.translate(appState.scrollX, appState.scrollY);
  context.strokeStyle = getThemedColor(
    BINDING_INDICATOR_COLOR,
    appState.theme,
  );
  context.lineWidth = 1 / appState.zoom.value;
  context.setLineDash([]);
  context.fillStyle = getThemedColor(
    isHovered ? BINDING_INDICATOR_COLOR_HOVER : "rgba(255, 255, 255, 0.9)",
    appState.theme,
  );

  fillCircle(
    context,
    point[0],
    point[1],
    radius / appState.zoom.value,
    true,
    true,
  );
  context.restore();
};

/**
 * The endpoint whose binding is currently in flight, and whether it would
 * bind if the user let go now — or null when no endpoint is being dragged.
 *
 * `startBinding` / `endBinding` are only rewritten when the drag commits,
 * so mid-gesture they describe where the endpoint *was*. `suggestedBinding`
 * is the live answer, and it is already what the binding highlight on the
 * target shape is drawn from; reading it here keeps the padlock and that
 * highlight saying the same thing at the same moment.
 *
 * It carries no end of its own, so the dragged end has to be recovered
 * from the editor's selected points. When both ends are dragged the
 * strategy attributes the suggestion to the start (`linearElementEditor.ts`),
 * and this follows it rather than claiming the answer for both.
 */
const getInFlightBinding = (
  appState: InteractiveCanvasAppState,
  arrow: NonDeleted<ExcalidrawArrowElement>,
): { type: "start" | "end"; bound: boolean } | null => {
  const editor = appState.selectedLinearElement;
  if (!editor || !editor.isDragging || editor.elementId !== arrow.id) {
    return null;
  }
  const indices = editor.selectedPointsIndices;
  if (!indices) {
    return null;
  }
  const type = indices.includes(0)
    ? "start"
    : indices.includes(arrow.points.length - 1)
    ? "end"
    : null;

  return type
    ? { type, bound: appState.isBindingEnabled && !!appState.suggestedBinding }
    : null;
};

/**
 * A padlock over each bound arrow endpoint the current selection makes
 * relevant, saying "this end is attached to that shape". Drawn on top of
 * the point handle it belongs to, so it marks the thing the user would
 * grab to detach it.
 *
 * A binding is a relationship, so either end of it can be the reason to
 * show the badge: selecting the arrow surfaces both of its bound ends,
 * and selecting a shape surfaces the ends bound *to that shape* — not the
 * far ends, which belong to a relationship the user hasn't asked about.
 *
 * Mid-gesture the same goes for every shape an alignment is *moving*:
 * its bindings are about to drag their arrows along exactly as the
 * selection's do, so they are marked too, and the whole set takes the
 * active form for the length of the gesture.
 *
 * This is the product-facing half of what Visual Debug shows as the ∞ on
 * a binding; the debug view draws both directions of the relationship
 * because it is checking them against each other, whereas here one badge
 * per bound endpoint is the whole story.
 */
const renderBindingLocks = (
  context: CanvasRenderingContext2D,
  appState: InteractiveCanvasAppState,
  selectedElements: readonly NonDeletedExcalidrawElement[],
  elementsMap: NonDeletedSceneElementsMap,
  movers: AlignmentDragMovers | null,
) => {
  // (arrow, end) pairs to mark, deduped — a selected arrow bound to a
  // selected shape is reached from both sides. `onHandle` records whether
  // the arrow itself is selected, i.e. whether there is a point handle
  // under the badge; reaching the same endpoint both ways keeps it.
  const marks = new Map<
    string,
    {
      arrow: NonDeleted<ExcalidrawArrowElement>;
      type: "start" | "end";
      onHandle: boolean;
    }
  >();

  const mark = (
    arrow: NonDeleted<ExcalidrawArrowElement>,
    type: "start" | "end",
    onHandle: boolean,
  ) => {
    // an endpoint under the pointer answers for itself; the stored binding
    // is a gesture behind until pointer-up
    const inFlight = getInFlightBinding(appState, arrow);
    if (inFlight?.type === type) {
      if (!inFlight.bound) {
        return;
      }
    } else {
      const binding = type === "start" ? arrow.startBinding : arrow.endBinding;
      const bindableElement =
        binding?.elementId && elementsMap.get(binding.elementId);

      if (
        !bindableElement ||
        !isBindableElement(bindableElement) ||
        bindableElement.isDeleted
      ) {
        return;
      }
    }
    const key = `${arrow.id}:${type}`;
    marks.set(key, {
      arrow,
      type,
      onHandle: onHandle || !!marks.get(key)?.onHandle,
    });
  };

  /** arrows bound to this shape, via its own record of them */
  const markBoundArrows = (element: NonDeletedExcalidrawElement) => {
    for (const bound of element.boundElements ?? []) {
      if (bound.type !== "arrow") {
        continue;
      }
      const arrow = elementsMap.get(bound.id);
      if (!arrow || !isArrowElement(arrow) || arrow.isDeleted) {
        continue;
      }
      if (arrow.startBinding?.elementId === element.id) {
        mark(arrow, "start", false);
      }
      if (arrow.endBinding?.elementId === element.id) {
        mark(arrow, "end", false);
      }
    }
  };

  for (const element of selectedElements) {
    if (element.locked) {
      continue;
    }

    if (isArrowElement(element)) {
      mark(element, "start", true);
      mark(element, "end", true);
    }

    markBoundArrows(element);
  }

  // Everything an alignment is carrying along with the selection. Only
  // ever during a gesture: `movers` is null at rest, where an arrow bound
  // to something the user hasn't selected is not their concern.
  const selectedIds = new Set(selectedElements.map((element) => element.id));
  for (const id of movers ? new Set([...movers.x, ...movers.y]) : []) {
    const element = selectedIds.has(id) ? undefined : elementsMap.get(id);
    if (element && !element.locked) {
      markBoundArrows(element);
    }
  }

  if (marks.size === 0) {
    return;
  }

  context.save();
  context.translate(appState.scrollX, appState.scrollY);
  context.setLineDash([]);

  // A drag or resize of the bound shape is what makes the binding *do*
  // something — the arrow follows because of it — so the badge takes its
  // active form for the gesture, as an alignment indicator does when the
  // constraint it marks is the one moving things.
  const gesturing =
    appState.selectedElementsAreBeingDragged || appState.isResizing;

  for (const { arrow, type, onHandle } of marks.values()) {
    const active = onHandle || gesturing;
    const point = LinearElementEditor.getPointAtIndexGlobalCoordinates(
      arrow,
      type === "start" ? 0 : arrow.points.length - 1,
      elementsMap,
    );

    renderMidpointBindingLeader(
      context,
      appState,
      arrow,
      type,
      point,
      elementsMap,
      active,
    );

    drawBindingPadlock(
      context,
      point[0],
      point[1],
      appState.zoom.value,
      LinearElementEditor.POINT_HANDLE_SIZE / 2,
      active,
    );
  }

  context.restore();
};

/** Fixed-point ratios of the four edge midpoints, and how far a stored
 * ratio may sit from one and still be that port. Loose enough to absorb
 * `normalizeFixedPoint`'s 0.5 → 0.5001 nudge and any rounding on the way
 * in, tight enough that an interior binding is never mistaken for one. */
const MIDPOINT_FIXED_POINTS: readonly (readonly [number, number])[] = [
  [0.5, 0],
  [1, 0.5],
  [0.5, 1],
  [0, 0.5],
];
const MIDPOINT_FIXED_POINT_EPSILON = 0.02;

/** Below this screen-space distance the endpoint is close enough to its
 * port that a leader would be a smudge rather than an explanation. */
const MIDPOINT_LEADER_MIN_GAP = 6;

/**
 * VERSION-LOG: a dashed leader from an arrow's endpoint to the edge
 * midpoint it is bound to, drawn only when the two aren't in the same
 * place.
 *
 * An arrow bound to a port does not necessarily *touch* it: the visible
 * attachment is resolved to the outline crossing nearest the arrow's
 * other end (`updateBoundPoint`), so an arrow approaching from a shallow
 * angle lands somewhere else on the perimeter entirely. The binding is
 * correct and behaves correctly, but on screen it looks arbitrary —
 * there is nothing to say which port it belongs to.
 *
 * The leader says it. It is the same relationship debug mode draws
 * between an arrow and its binding, promoted to something a user can
 * see, and it costs nothing when the endpoint is already on its port.
 *
 * Elbow arrows are excluded, because for them the gap the leader explains
 * cannot exist: an elbow endpoint is placed *at* its fixed point
 * (`getGlobalPoint` in `elbowArrow.ts` resolves it through the same
 * `getGlobalFixedPointForBindableElement` used here), so the two always
 * coincide. The one moment they don't is mid-drag, where the endpoint
 * follows the pointer while `fixedPoint` still holds the port the user is
 * dragging away from — precisely when a leader back to that port is
 * describing a binding that is about to stop existing.
 */
const renderMidpointBindingLeader = (
  context: CanvasRenderingContext2D,
  appState: InteractiveCanvasAppState,
  arrow: NonDeleted<ExcalidrawArrowElement>,
  type: "start" | "end",
  endpoint: GlobalPoint,
  elementsMap: NonDeletedSceneElementsMap,
  active: boolean,
) => {
  if (isElbowArrow(arrow)) {
    return;
  }
  const binding = type === "start" ? arrow.startBinding : arrow.endBinding;
  const target = binding && elementsMap.get(binding.elementId);
  if (!binding || !target || !isBindableElement(target)) {
    return;
  }
  const isMidpoint = MIDPOINT_FIXED_POINTS.some(
    ([mx, my]) =>
      Math.abs(binding.fixedPoint[0] - mx) <= MIDPOINT_FIXED_POINT_EPSILON &&
      Math.abs(binding.fixedPoint[1] - my) <= MIDPOINT_FIXED_POINT_EPSILON,
  );
  if (!isMidpoint) {
    return;
  }

  const zoom = appState.zoom.value;
  const port = getGlobalFixedPointForBindableElement(
    binding.fixedPoint,
    target,
    elementsMap,
  );
  if (pointDistance(endpoint, port) <= MIDPOINT_LEADER_MIN_GAP / zoom) {
    return;
  }

  drawBindingLeader(context, endpoint, port, zoom, active);
};

const renderFocusPointIndicator = ({
  arrow,
  appState,
  type,
  context,
  elementsMap,
}: {
  arrow: NonDeleted<ExcalidrawArrowElement>;
  appState: InteractiveCanvasAppState;
  context: CanvasRenderingContext2D;
  elementsMap: NonDeletedSceneElementsMap;
  type: "start" | "end";
}) => {
  const binding = type === "start" ? arrow.startBinding : arrow.endBinding;
  const bindableElement =
    binding?.elementId && elementsMap.get(binding.elementId);

  if (
    !bindableElement ||
    !isBindableElement(bindableElement) ||
    bindableElement.isDeleted
  ) {
    return;
  }

  const focusPoint = getGlobalFixedPointForBindableElement(
    binding.fixedPoint,
    bindableElement,
    elementsMap,
  );

  // Only render if focus point is within the bindable element
  if (
    !isFocusPointVisible(
      focusPoint,
      arrow,
      bindableElement,
      elementsMap,
      appState,
      type,
    )
  ) {
    return;
  }

  const linearState = appState.selectedLinearElement;
  const isDragging = !!linearState?.isDragging;
  const pointIndex = type === "start" ? 0 : arrow.points.length - 1;
  const pointSelected =
    !!linearState?.selectedPointsIndices?.includes(pointIndex);

  // render focus point highlight
  // ----------------------------

  if (
    linearState?.hoveredFocusPointBinding === type &&
    !linearState.draggedFocusPointBinding
  ) {
    highlightPoint(focusPoint, context, appState);
  }

  // render focus point
  // ----------------------------

  if (!(pointSelected && isDragging)) {
    const focusPoint = getGlobalFixedPointForBindableElement(
      binding.fixedPoint,
      bindableElement,
      elementsMap,
    );

    const isHovered = linearState?.hoveredFocusPointBinding === type;

    // Render dashed line from arrow start point to focus point
    const arrowPoint = LinearElementEditor.getPointAtIndexGlobalCoordinates(
      arrow,
      pointIndex,
      elementsMap,
    );

    renderFocusPointConnectionLine(context, appState, arrowPoint, focusPoint);

    renderFocusPointCicle(
      context,
      appState,
      focusPoint,
      FOCUS_POINT_SIZE / 1.5,
      isHovered,
    );
  }
};

const renderTransformHandles = (
  context: CanvasRenderingContext2D,
  renderConfig: InteractiveCanvasRenderConfig,
  appState: InteractiveCanvasAppState,
  transformHandles: TransformHandles,
  angle: number,
): void => {
  Object.keys(transformHandles).forEach((key) => {
    const transformHandle = transformHandles[key as TransformHandleType];
    if (transformHandle !== undefined) {
      const [x, y, width, height] = transformHandle;

      context.save();
      context.lineWidth = 1 / appState.zoom.value;
      if (renderConfig.selectionColor) {
        context.strokeStyle = renderConfig.selectionColor;
      }
      if (key === "rotation") {
        fillCircle(context, x + width / 2, y + height / 2, width / 2, true);
        // prefer round corners if roundRect API is available
      } else if (context.roundRect) {
        context.beginPath();
        context.roundRect(x, y, width, height, 2 / appState.zoom.value);
        context.fill();
        context.stroke();
      } else {
        strokeRectWithRotation_simple(
          context,
          x,
          y,
          width,
          height,
          x + width / 2,
          y + height / 2,
          angle,
          true, // fill before stroke
        );
      }
      context.restore();
    }
  });
};

const renderCropHandles = (
  context: CanvasRenderingContext2D,
  renderConfig: InteractiveCanvasRenderConfig,
  appState: InteractiveCanvasAppState,
  croppingElement: ExcalidrawImageElement,
  elementsMap: ElementsMap,
): void => {
  const [x1, y1, , , cx, cy] = getElementAbsoluteCoords(
    croppingElement,
    elementsMap,
  );

  const LINE_WIDTH = 3;
  const LINE_LENGTH = 20;

  const ZOOMED_LINE_WIDTH = LINE_WIDTH / appState.zoom.value;
  const ZOOMED_HALF_LINE_WIDTH = ZOOMED_LINE_WIDTH / 2;

  const HALF_WIDTH = cx - x1 + ZOOMED_LINE_WIDTH;
  const HALF_HEIGHT = cy - y1 + ZOOMED_LINE_WIDTH;

  const HORIZONTAL_LINE_LENGTH = Math.min(
    LINE_LENGTH / appState.zoom.value,
    HALF_WIDTH,
  );
  const VERTICAL_LINE_LENGTH = Math.min(
    LINE_LENGTH / appState.zoom.value,
    HALF_HEIGHT,
  );

  context.save();
  context.fillStyle = renderConfig.selectionColor;
  context.strokeStyle = renderConfig.selectionColor;
  context.lineWidth = ZOOMED_LINE_WIDTH;

  const handles: Array<
    [
      [number, number],
      [number, number],
      [number, number],
      [number, number],
      [number, number],
    ]
  > = [
    [
      // x, y
      [-HALF_WIDTH, -HALF_HEIGHT],
      // horizontal line: first start and to
      [0, ZOOMED_HALF_LINE_WIDTH],
      [HORIZONTAL_LINE_LENGTH, ZOOMED_HALF_LINE_WIDTH],
      // vertical line: second  start and to
      [ZOOMED_HALF_LINE_WIDTH, 0],
      [ZOOMED_HALF_LINE_WIDTH, VERTICAL_LINE_LENGTH],
    ],
    [
      [HALF_WIDTH - ZOOMED_HALF_LINE_WIDTH, -HALF_HEIGHT],
      [ZOOMED_HALF_LINE_WIDTH, ZOOMED_HALF_LINE_WIDTH],
      [
        -HORIZONTAL_LINE_LENGTH + ZOOMED_HALF_LINE_WIDTH,
        ZOOMED_HALF_LINE_WIDTH,
      ],
      [0, 0],
      [0, VERTICAL_LINE_LENGTH],
    ],
    [
      [-HALF_WIDTH, HALF_HEIGHT],
      [0, -ZOOMED_HALF_LINE_WIDTH],
      [HORIZONTAL_LINE_LENGTH, -ZOOMED_HALF_LINE_WIDTH],
      [ZOOMED_HALF_LINE_WIDTH, 0],
      [ZOOMED_HALF_LINE_WIDTH, -VERTICAL_LINE_LENGTH],
    ],
    [
      [HALF_WIDTH - ZOOMED_HALF_LINE_WIDTH, HALF_HEIGHT],
      [ZOOMED_HALF_LINE_WIDTH, -ZOOMED_HALF_LINE_WIDTH],
      [
        -HORIZONTAL_LINE_LENGTH + ZOOMED_HALF_LINE_WIDTH,
        -ZOOMED_HALF_LINE_WIDTH,
      ],
      [0, 0],
      [0, -VERTICAL_LINE_LENGTH],
    ],
  ];

  handles.forEach((handle) => {
    const [[x, y], [x1s, y1s], [x1t, y1t], [x2s, y2s], [x2t, y2t]] = handle;

    context.save();
    context.translate(cx, cy);
    context.rotate(croppingElement.angle);

    context.beginPath();
    context.moveTo(x + x1s, y + y1s);
    context.lineTo(x + x1t, y + y1t);
    context.stroke();

    context.beginPath();
    context.moveTo(x + x2s, y + y2s);
    context.lineTo(x + x2t, y + y2t);
    context.stroke();
    context.restore();
  });

  context.restore();
};

const renderTextBox = (
  text: ExcalidrawTextElement,
  context: CanvasRenderingContext2D,
  appState: InteractiveCanvasAppState,
  selectionColor: InteractiveCanvasRenderConfig["selectionColor"],
) => {
  context.save();
  const padding = getTextBoxPadding(appState.zoom.value);
  const width = text.width + padding * 2;
  const height = text.height + padding * 2;
  const cx = text.x + text.width / 2;
  const cy = text.y + text.height / 2;
  const shiftX = -(text.width / 2 + padding);
  const shiftY = -(text.height / 2 + padding);
  context.translate(cx + appState.scrollX, cy + appState.scrollY);
  context.rotate(text.angle);
  context.lineWidth = 1 / appState.zoom.value;
  context.strokeStyle = selectionColor;
  context.globalAlpha = 0.5;
  context.setLineDash([6 / appState.zoom.value, 4 / appState.zoom.value]);
  context.strokeRect(shiftX, shiftY, width, height);
  context.restore();
};

/**
 * The text tool's hover affordance — what a click would act on (see
 * `AppTextTool`): a dashed box around the text it would edit, the binding
 * outline around the empty container it would label, or a point on the arrow
 * anchor (free endpoint / midpoint label) it would attach text to.
 *
 * Purely presentational: `AppTextTool` keeps the state current at every event
 * that can change it. The element lookup only guards against the element
 * vanishing through channels no local event covers, e.g. a collaborator
 * deleting it.
 */
const renderTextToolHover = (
  app: AppClassProperties,
  context: CanvasRenderingContext2D,
  appState: InteractiveCanvasAppState,
  elementsMap: NonDeletedSceneElementsMap,
  selectionColor: InteractiveCanvasRenderConfig["selectionColor"],
) => {
  const hover = appState.textToolHover!;
  const element = elementsMap.get(hover.elementId);
  if (!element || element.isDeleted) {
    return;
  }
  switch (hover.type) {
    case "text": {
      if (isTextElement(element)) {
        // the same subtle box as around a wrapped text being edited; a
        // label's stored coords can be stale, so derive them
        renderTextBox(
          getTextElementWithAccuratePosition(element, elementsMap),
          context,
          appState,
          selectionColor,
        );
      }
      return;
    }
    case "container": {
      if (isBindableElement(element)) {
        // the outline arrow binding shows, minus its animation and its
        // `isBindingEnabled` gate: the resolved target already accounts for
        // the modifier, independently of the arrow-binding preference
        context.save();
        context.translate(appState.scrollX, appState.scrollY);
        renderBindingHighlightForBindableElement_simple(
          context,
          { element },
          elementsMap,
          appState,
          app.lastPointerMoveCoords
            ? pointFrom<GlobalPoint>(
                app.lastPointerMoveCoords.x,
                app.lastPointerMoveCoords.y,
              )
            : null,
        );
        context.restore();
      }
      return;
    }
    case "arrow": {
      if (isArrowElement(element)) {
        const point =
          hover.anchor === "label"
            ? LinearElementEditor.getBoundTextElementCenter(
                element,
                elementsMap,
              )
            : LinearElementEditor.getPointAtIndexGlobalCoordinates(
                element,
                hover.anchor === "start" ? 0 : -1,
                elementsMap,
              );
        highlightPoint(point, context, appState);
      }
    }
  }
};

const renderResetAutoResizeHandle = (
  text: ExcalidrawTextElement,
  context: CanvasRenderingContext2D,
  appState: InteractiveCanvasAppState,
  selectionColor: InteractiveCanvasRenderConfig["selectionColor"],
  formFactor: EditorInterface["formFactor"],
) => {
  const autoResizeHandle = getTextAutoResizeHandle(
    text,
    appState.zoom.value,
    formFactor,
  );

  if (!autoResizeHandle) {
    return;
  }

  context.save();
  context.globalAlpha = 0.5;
  context.lineWidth = 1.5 / appState.zoom.value;
  context.lineCap = "round";
  context.strokeStyle = selectionColor;
  context.beginPath();
  context.moveTo(
    autoResizeHandle.start[0] + appState.scrollX,
    autoResizeHandle.start[1] + appState.scrollY,
  );
  context.lineTo(
    autoResizeHandle.end[0] + appState.scrollX,
    autoResizeHandle.end[1] + appState.scrollY,
  );
  context.stroke();
  context.restore();
};

const _renderInteractiveScene = ({
  app,
  canvas,
  elementsMap,
  visibleElements,
  selectedElements,
  allElementsMap,
  scale,
  appState: unsnappedAppState,
  renderConfig,
  editorInterface,
  animationState,
  deltaTime,
}: InteractiveSceneRenderConfig): {
  scrollBars?: ReturnType<typeof getScrollBars>;
  animationState?: typeof animationState;
} => {
  if (canvas === null) {
    return {};
  }

  // the same whole-device-pixel scroll the static scene draws at, so the
  // overlays sit exactly on the content
  const appState = snapScrollToDevicePixels(unsnappedAppState, scale);

  const [normalizedWidth, normalizedHeight] = getNormalizedCanvasDimensions(
    canvas,
    scale,
  );
  let nextAnimationState = animationState;

  const context = bootstrapCanvas({
    canvas,
    scale,
    normalizedWidth,
    normalizedHeight,
  });

  // Apply zoom
  context.save();
  context.scale(appState.zoom.value, appState.zoom.value);

  let editingLinearElement: NonDeleted<ExcalidrawLinearElement> | undefined =
    undefined;

  visibleElements.forEach((element) => {
    // Getting the element using LinearElementEditor during collab mismatches version - being one head of visible elements due to
    // ShapeCache returns empty hence making sure that we get the
    // correct element from visible elements
    if (
      appState.selectedLinearElement?.isEditing &&
      appState.selectedLinearElement.elementId === element.id
    ) {
      if (element) {
        editingLinearElement = element as NonDeleted<ExcalidrawLinearElement>;
      }
    }
  });

  if (editingLinearElement) {
    renderLinearPointHandles(
      context,
      appState,
      editingLinearElement,
      elementsMap,
    );
  }

  // Paint selection element
  if (appState.selectionElement && !appState.isCropping) {
    try {
      renderSelectionElement(
        appState.selectionElement,
        context,
        appState,
        renderConfig.selectionColor,
      );
    } catch (error: any) {
      console.error(error);
    }
  }

  const activeTextElement = getActiveTextElement(selectedElements, appState);

  if (activeTextElement && !activeTextElement.autoResize) {
    renderResetAutoResizeHandle(
      activeTextElement,
      context,
      appState,
      renderConfig.selectionColor,
      editorInterface.formFactor,
    );
  }

  if (appState.editingTextElement) {
    const textElement = allElementsMap.get(appState.editingTextElement.id) as
      | ExcalidrawTextElement
      | undefined;
    if (textElement && !textElement.autoResize) {
      renderTextBox(
        textElement,
        context,
        appState,
        renderConfig.selectionColor,
      );
    }
  }

  if (appState.isBindingEnabled && appState.suggestedBinding) {
    nextAnimationState = {
      ...animationState,
      bindingHighlight: renderBindingHighlightForBindableElement(
        app,
        context,
        appState.suggestedBinding,
        allElementsMap,
        appState,
        deltaTime,
        animationState?.bindingHighlight,
      ),
    };
  } else {
    nextAnimationState = {
      ...animationState,
      bindingHighlight: undefined,
    };
  }

  if (appState.textToolHover) {
    renderTextToolHover(
      app,
      context,
      appState,
      allElementsMap,
      renderConfig.selectionColor,
    );
  }

  if (appState.frameToHighlight) {
    renderFrameHighlight(
      context,
      appState,
      appState.frameToHighlight,
      elementsMap,
    );
  }

  if (appState.elementsToHighlight) {
    renderElementsBoxHighlight(context, appState, appState.elementsToHighlight);
  }

  // version-log DEBUG: dashed outlines via a manually-set appState
  // field. Not wired to any UI today; kept around so we can poke
  // `debugVersionLogHighlightedElementIds` from DevTools when
  // diagnosing what `getOperationElementIds` is returning.
  if (appState.debugVersionLogHighlightedElementIds) {
    const ids = Object.keys(appState.debugVersionLogHighlightedElementIds);
    if (ids.length > 0) {
      const vlColor = "rgb(255,140,0)";
      for (const id of ids) {
        const element = allElementsMap.get(id);
        if (!element) {
          continue;
        }
        const [x1, y1, x2, y2] = getCommonBounds([element]);
        renderSelectionBorder(context, appState, {
          angle: 0,
          x1,
          x2,
          y1,
          y2,
          selectionColors: [vlColor],
          dashed: false,
          cx: x1 + (x2 - x1) / 2,
          cy: y1 + (y2 - y1) / 2,
          activeEmbeddable: false,
        });
      }
    }
  }

  // Ghost elements: render each at low alpha using the same per-element
  // renderer the static canvas uses. Shared by the hover preview and a
  // conflict-resolution session's missing referents.
  const renderGhosts = (
    ghosts: readonly ExcalidrawElement[],
    opacity = 0.35,
  ) => {
    if (ghosts.length === 0) {
      return;
    }
    const rc = rough.canvas(canvas);
    const ghostRenderConfig = {
      // Minimal config — most fields are only consulted by code
      // paths that don't apply to hover (export, eraser tool, etc.).
      canvasBackgroundColor: "#ffffff" as AppState["viewBackgroundColor"],
      imageCache: app.imageCache,
      renderGrid: false,
      isExporting: false,
      embedsValidationStatus: new Map(),
      elementsPendingErasure: new Set<string>(),
      pendingFlowchartNodes: null,
      theme: appState.theme,
      scale,
    };

    for (const ghost of ghosts) {
      // Deleted ghost? We still want to draw them (e.g. the
      // pre-delete preview), so force isDeleted: false on a clone.
      const drawable =
        ghost.isDeleted === false
          ? ghost
          : ({ ...ghost, isDeleted: false } as typeof ghost);
      context.save();
      // `globalAlpha` doesn't work here — `renderElement` resets it
      // to 1 via `getRenderOpacity` before drawing. CSS-style
      // `filter` composes at draw time and is not touched by that
      // path, so the ghost actually comes out translucent.
      context.filter = `opacity(${opacity})`;
      try {
        renderElement(
          drawable as NonDeleted<ExcalidrawElement>,
          elementsMap,
          allElementsMap,
          rc,
          context,
          ghostRenderConfig,
          appState,
        );
      } catch (e) {
        // Per-ghost render shouldn't be able to take down the
        // whole interactive scene.
        // eslint-disable-next-line no-console
        console.warn("[version-log] ghost render failed", e);
      }
      context.restore();
    }
  };

  // version-log hover preview: ghosts (low-alpha element renders) +
  // group / ungroup bboxes. Driven by mousing over a row in the
  // version-log sidebar. See packages/excalidraw/versionLog/hoverPreview.ts.
  // (During conflict resolution the preview is a stand-in's outcome, drawn
  // with the session's own overlay below so the wash doesn't dim it.)
  if (appState.versionLogHoverPreview && !appState.versionLogResolution) {
    const { ghosts, bboxes } = appState.versionLogHoverPreview;

    renderGhosts(ghosts);

    // Group / ungroup bboxes: one teal box per entry, enclosing every
    // element in its `elementIds` list.
    if (bboxes.length > 0) {
      const bboxColor = "rgb(11,114,133)";
      for (const { elementIds } of bboxes) {
        const elements: ExcalidrawElement[] = [];
        for (const id of elementIds) {
          const el = allElementsMap.get(id);
          if (el) {
            elements.push(el);
          }
        }
        if (elements.length === 0) {
          continue;
        }
        const [x1, y1, x2, y2] = getCommonBounds(elements);
        renderSelectionBorder(context, appState, {
          angle: 0,
          x1,
          x2,
          y1,
          y2,
          selectionColors: [bboxColor],
          dashed: false,
          cx: x1 + (x2 - x1) / 2,
          cy: y1 + (y2 - y1) / 2,
          activeEmbeddable: false,
        });
      }
    }
  }

  if (appState.activeLockedId) {
    const element = allElementsMap.get(appState.activeLockedId);
    const elements = element
      ? [element]
      : getElementsInGroup(allElementsMap, appState.activeLockedId);
    renderElementsBoxHighlight(
      context,
      appState,
      elements as NonDeletedExcalidrawElement[], // We don't typecheck runtime because of performance
      {
        colors: [getThemedColor("#ced4da", appState.theme)],
        dashed: true,
      },
    );
  }

  const isFrameSelected = selectedElements.some((element) =>
    isFrameLikeElement(element),
  );

  // Getting the element using LinearElementEditor during collab mismatches version - being one head of visible elements due to
  // ShapeCache returns empty hence making sure that we get the
  // correct element from visible elements
  if (
    selectedElements.length === 1 &&
    appState.selectedLinearElement?.isEditing &&
    appState.selectedLinearElement.elementId === selectedElements[0].id
  ) {
    renderLinearPointHandles(
      context,
      appState,
      selectedElements[0] as NonDeleted<ExcalidrawLinearElement>,
      elementsMap,
    );
  }

  const linearState = appState.selectedLinearElement;
  // `selectedLinearElement` outlives the selection: clicking a shape while
  // an arrow is selected leaves the editor pointing at that arrow (see the
  // `: prevState.selectedLinearElement` fallback in App's pointer-up
  // selection). Its affordances — endpoint highlights, focus points — must
  // follow the actual selection, or they appear on an arrow the user has
  // already moved on from. `renderLinearPointHandles` below always made
  // this check; the hover affordances did not.
  const selectedLinearElement =
    linearState &&
    appState.selectedElementIds[linearState.elementId] &&
    LinearElementEditor.getElement(linearState.elementId, allElementsMap);
  // Arrows have a different highlight behavior when
  // they are the only selected element
  if (selectedLinearElement) {
    if (!appState.selectedLinearElement.isDragging) {
      if (linearState.segmentMidPointHoveredCoords) {
        renderElbowArrowMidPointHighlight(context, appState);
      } else if (
        isElbowArrow(selectedLinearElement)
          ? linearState.hoverPointIndex === 0 ||
            linearState.hoverPointIndex ===
              selectedLinearElement.points.length - 1
          : linearState.hoverPointIndex >= 0
      ) {
        renderLinearElementPointHighlight(context, appState, elementsMap);
      }
    }

    if (isArrowElement(selectedLinearElement)) {
      renderFocusPointIndicator({
        arrow: selectedLinearElement,
        elementsMap: allElementsMap,
        appState,
        context,
        type: "start",
      });

      renderFocusPointIndicator({
        arrow: selectedLinearElement,
        elementsMap: allElementsMap,
        appState,
        context,
        type: "end",
      });
    }
  }

  // What the gesture is setting in motion, if anything — null at rest.
  // Solved once and shared: the guides show the constraints doing the
  // moving, the anvil overlays the anchors standing in the way, and the
  // binding badges mark the arrows dragged along, which are three
  // readings of the same answer.
  const alignmentDragMovers = getAlignmentDragMovers(
    allElementsMap,
    selectedElements,
    appState,
  );

  // Paint selected elements
  if (
    !appState.multiElement &&
    !appState.newElement &&
    !appState.selectedLinearElement?.isEditing
  ) {
    const showBoundingBox = hasBoundingBox(
      selectedElements,
      appState,
      editorInterface,
    );

    // under the point handles / badges, so those stay legible on top of it
    renderSelectionHalo(context, appState, selectedElements, elementsMap);

    const isSingleLinearElementSelected =
      selectedElements.length === 1 && isLinearElement(selectedElements[0]);
    // render selected linear element points
    if (
      isSingleLinearElementSelected &&
      appState.selectedLinearElement?.elementId === selectedElements[0].id &&
      !selectedElements[0].locked
    ) {
      renderLinearPointHandles(
        context,
        appState,
        selectedElements[0] as NonDeleted<ExcalidrawLinearElement>,
        elementsMap,
      );
    }

    // after the point handles, so a badge sits on top of the endpoint dot
    renderBindingLocks(
      context,
      appState,
      selectedElements,
      allElementsMap,
      alignmentDragMovers,
    );

    const selectionColor =
      renderConfig.selectionColor || getThemedColor("#000", appState.theme);
    const lockedSelectionColor = getThemedColor("#ced4da", appState.theme);
    const groupSelectionColor = getThemedColor("#000", appState.theme);

    if (showBoundingBox) {
      // Optimisation for finding quickly relevant element ids
      const locallySelectedIds = arrayToMap(selectedElements);

      const selections: ElementSelectionBorder[] = [];

      for (const element of elementsMap.values()) {
        const selectionColors = [];
        const remoteClients = renderConfig.remoteSelectedElementIds.get(
          element.id,
        );
        if (
          !(
            // Elbow arrow elements cannot be selected when bound on either end
            (
              isSingleLinearElementSelected &&
              isElbowArrow(element) &&
              (element.startBinding || element.endBinding)
            )
          )
        ) {
          // local user
          if (
            locallySelectedIds.has(element.id) &&
            !isSelectedViaGroup(appState, element)
          ) {
            selectionColors.push(selectionColor);
          }
          // remote users
          if (remoteClients) {
            selectionColors.push(
              ...remoteClients.map((socketId) => {
                const background = getClientColor(
                  socketId,
                  appState.collaborators.get(socketId),
                );
                return background;
              }),
            );
          }
        }

        if (selectionColors.length) {
          const [x1, y1, x2, y2, cx, cy] = getElementAbsoluteCoords(
            element,
            elementsMap,
            true,
          );
          selections.push({
            angle: element.angle,
            x1,
            y1,
            x2,
            y2,
            selectionColors: element.locked
              ? [lockedSelectionColor]
              : selectionColors,
            // always dashed (upstream dashes only remote/locked selections)
            dashed: true,
            cx,
            cy,
            activeEmbeddable:
              appState.activeEmbeddable?.element === element &&
              appState.activeEmbeddable.state === "active",
            // On the element's own edge, not floated off it. Upstream
            // holds it clear by `DEFAULT_TRANSFORM_HANDLE_SPACING * 2`
            // and already drops that to nothing for images and while
            // cropping; here every element is treated that way.
            padding: 0,
          });
        }
      }

      const addSelectionForGroupId = (groupId: GroupId) => {
        const groupElements = getElementsInGroup(elementsMap, groupId);
        const [x1, y1, x2, y2] = getCommonBounds(groupElements);
        selections.push({
          angle: 0,
          x1,
          x2,
          y1,
          y2,
          selectionColors: groupElements.some((el) => el.locked)
            ? [lockedSelectionColor]
            : [groupSelectionColor],
          dashed: true,
          cx: x1 + (x2 - x1) / 2,
          cy: y1 + (y2 - y1) / 2,
          activeEmbeddable: false,
        });
      };

      for (const groupId of getSelectedGroupIds(appState)) {
        // TODO: support multiplayer selected group IDs
        addSelectionForGroupId(groupId);
      }

      if (appState.editingGroupId) {
        addSelectionForGroupId(appState.editingGroupId);
      }

      selections.forEach((selection) =>
        renderSelectionBorder(context, appState, selection),
      );
    }
    // Paint resize transformHandles
    context.save();
    context.translate(appState.scrollX, appState.scrollY);

    if (selectedElements.length === 1) {
      context.fillStyle = getThemedColor("#fff", appState.theme);
      const transformHandles = getTransformHandles(
        selectedElements[0],
        appState.zoom,
        elementsMap,
        "mouse", // when we render we don't know which pointer type so use mouse,
        getOmitSidesForEditorInterface(editorInterface),
      );
      if (
        !appState.viewModeEnabled &&
        showBoundingBox &&
        // do not show transform handles when text is being edited
        !isTextElement(appState.editingTextElement) &&
        // do not show transform handles when image is being cropped
        !appState.croppingElementId
      ) {
        renderTransformHandles(
          context,
          renderConfig,
          appState,
          transformHandles,
          selectedElements[0].angle,
        );
      }

      if (appState.croppingElementId && !appState.isCropping) {
        const croppingElement = elementsMap.get(appState.croppingElementId);

        if (croppingElement && isImageElement(croppingElement)) {
          renderCropHandles(
            context,
            renderConfig,
            appState,
            croppingElement,
            elementsMap,
          );
        }
      }
    } else if (
      selectedElements.length > 1 &&
      !appState.isRotating &&
      !selectedElements.some((el) => el.locked)
    ) {
      const dashedLinePadding =
        (DEFAULT_TRANSFORM_HANDLE_SPACING * 2) / appState.zoom.value;
      context.fillStyle = getThemedColor("#fff", appState.theme);
      const [x1, y1, x2, y2] = getCommonBounds(selectedElements, elementsMap);
      const initialLineDash = context.getLineDash();
      context.setLineDash([2 / appState.zoom.value]);
      const lineWidth = context.lineWidth;
      context.lineWidth = 1 / appState.zoom.value;
      context.strokeStyle = selectionColor;
      strokeRectWithRotation_simple(
        context,
        x1 - dashedLinePadding,
        y1 - dashedLinePadding,
        x2 - x1 + dashedLinePadding * 2,
        y2 - y1 + dashedLinePadding * 2,
        (x1 + x2) / 2,
        (y1 + y2) / 2,
        0,
      );
      context.lineWidth = lineWidth;
      context.setLineDash(initialLineDash);
      const transformHandles = getTransformHandlesFromCoords(
        [x1, y1, x2, y2, (x1 + x2) / 2, (y1 + y2) / 2],
        0 as Radians,
        appState.zoom,
        "mouse",
        isFrameSelected
          ? {
              ...getOmitSidesForEditorInterface(editorInterface),
              rotation: true,
            }
          : getOmitSidesForEditorInterface(editorInterface),
      );
      if (selectedElements.some((element) => !element.locked)) {
        renderTransformHandles(
          context,
          renderConfig,
          appState,
          transformHandles,
          0,
        );
      }
    }
    context.restore();
  }

  appState.searchMatches?.matches.forEach(({ id, focus, matchedLines }) => {
    const element = elementsMap.get(id);

    if (element) {
      const [elementX1, elementY1, , , cx, cy] = getElementAbsoluteCoords(
        element,
        elementsMap,
        true,
      );

      context.save();
      context.fillStyle =
        SEARCH_MATCH_COLOR[appState.theme][focus ? "focus" : "match"];

      const zoomFactor = isFrameLikeElement(element) ? appState.zoom.value : 1;

      context.translate(appState.scrollX, appState.scrollY);
      context.translate(cx, cy);
      context.rotate(element.angle);

      matchedLines.forEach((matchedLine) => {
        (matchedLine.showOnCanvas || focus) &&
          context.fillRect(
            elementX1 + matchedLine.offsetX / zoomFactor - cx,
            elementY1 + matchedLine.offsetY / zoomFactor - cy,
            matchedLine.width / zoomFactor,
            matchedLine.height / zoomFactor,
          );
      });

      context.restore();
    }
  });

  let gapGuideLines = getVisibleGapGuideLines(
    allElementsMap,
    selectedElements,
    alignmentDragMovers,
  );

  // Every guide line first, then every badge, so no line can be laid
  // over an icon. Within the icon pass, equal-gap badges come before
  // edge padlocks: where the two land on the same spot, the padlock is
  // the one that takes the hover and the click
  // (`getAlignmentGuideIconAt` is hit-tested first), so it has to be the
  // one on top.
  let edgeGuideLines = getVisibleAlignmentGuideLines(
    allElementsMap,
    selectedElements,
    alignmentDragMovers,
  );
  // a version-log animation draws only the soft guide its step is about
  if (appState.versionLogAnimation) {
    ({ edgeLines: edgeGuideLines, gapLines: gapGuideLines } = animationGuides(
      edgeGuideLines,
      gapGuideLines,
      appState.versionLogAnimation.badge,
    ));
  }
  // Where every badge actually lands: the ones crowded too close to aim
  // between collapse into a single counted badge, and the one the pointer
  // has opened fans out onto a ring. Solved once here for all the passes
  // below; `App` derives the same layout for hit-testing, and the two
  // have to agree or the cursor promises a click that won't land.
  // Links naming an element that isn't there, on every element, released
  // by their badge once it is selected — a lighter red until then. Their
  // badges are laid out with the others so crowded ones fan out together.
  const badgeLayout = layOutAlignmentBadges(
    edgeGuideLines,
    gapGuideLines,
    appState.zoom.value,
    appState.expandedAlignmentCluster,
    getSceneDanglingAlignmentLines(
      allElementsMap,
      appState.zoom.value,
      appState.versionLogResolution,
    ),
  );
  const selectedIds = new Set(selectedElements.map((el) => el.id));
  const danglingSelected = badgeLayout.danglingLines.filter((line) =>
    isDanglingLineSelected(line, selectedIds),
  );
  const danglingIdle = badgeLayout.danglingLines.filter(
    (line) => !isDanglingLineSelected(line, selectedIds),
  );

  renderAlignmentHoverHighlights(
    context,
    appState,
    allElementsMap,
    selectedElements,
    badgeLayout.edgeLines,
    badgeLayout.gapLines,
  );
  const anchorOverlays = getAnchorOverlays(
    appState,
    allElementsMap,
    selectedElements,
    alignmentDragMovers,
  );
  // A refusal flashes, so while one is on screen the scene keeps asking for
  // frames — the gesture is usually held still against the constraint that
  // refused it, and nothing else would be repainting.
  const clampedExtentIds = getClampedExtentIds(alignmentDragMovers);
  // what a conflict-resolution session's choices leave not holding flashes
  // on the same beat
  const brokenAlignments =
    appState.versionLogResolution &&
    !appState.versionLogResolution.showingBefore
      ? appState.versionLogResolution.replayIssues.broken
      : [];
  const refusing =
    badgeLayout.edgeLines.some((line) => line.blocked) ||
    badgeLayout.gapLines.some((line) => line.blocked) ||
    (anchorOverlays?.flashing.size ?? 0) > 0 ||
    clampedExtentIds.size > 0 ||
    brokenAlignments.length > 0;
  const refusalRuntime = refusing
    ? (animationState?.alignmentRefusal?.runtime ?? 0) + deltaTime
    : null;
  nextAnimationState = {
    ...nextAnimationState,
    alignmentRefusal:
      refusalRuntime === null ? undefined : { runtime: refusalRuntime },
  };
  renderClampedExtents(
    context,
    appState,
    allElementsMap,
    clampedExtentIds,
    refusalRuntime,
  );
  // under every line, snap lines included
  renderAnchorBorders(
    context,
    appState,
    allElementsMap,
    anchorOverlays,
    refusalRuntime,
  );
  // The equal-gap guides are drawn below, but the snap renderer needs to
  // know which gaps they cover so it can drop its own duplicates of them.
  renderSnaps(
    context,
    appState,
    gapGuideLines.flatMap((line) =>
      line.spans.map((span) => ({
        direction:
          line.guide.axis === "x" ? ("horizontal" as const) : ("vertical" as const),
        from: line.guide.axis === "x" ? span.from[0] : span.from[1],
        to: line.guide.axis === "x" ? span.to[0] : span.to[1],
      })),
    ),
  );
  renderGapAlignmentLocks(
    context,
    appState,
    badgeLayout.gapLines,
    refusalRuntime,
  );
  renderAlignmentLocks(
    context,
    appState,
    badgeLayout.edgeLines,
    refusalRuntime,
  );
  renderDanglingAlignmentLines(context, appState, danglingIdle, {
    idle: true,
  });
  renderDanglingAlignmentLines(context, appState, danglingSelected);
  renderGapAlignmentIcons(
    context,
    appState,
    badgeLayout.gapLines,
    refusalRuntime,
  );
  renderAlignmentLockIcons(
    context,
    appState,
    badgeLayout.edgeLines,
    refusalRuntime,
  );
  renderDanglingAlignmentIcons(context, appState, danglingIdle, {
    idle: true,
  });
  renderDanglingAlignmentIcons(context, appState, danglingSelected, {
    hoveredIcon: appState.hoveredAlignmentIcon,
  });
  renderAlignmentClusterBadges(context, appState, badgeLayout.clusters);
  renderElementAlignmentLocks(
    context,
    appState,
    allElementsMap,
    selectedElements,
  );
  renderAnchorLockOverlays(
    context,
    appState,
    allElementsMap,
    anchorOverlays,
    refusalRuntime,
  );

  // Conflict resolution: the element the active conflict lost is drawn
  // where it was, and in Reassign its candidates stand out of a wash over
  // everything else. Under the short ids, so the names stay legible on the
  // wash.
  const resolution = appState.versionLogResolution;
  // showing the scene before the toggle, none of this applies to it
  const activeConflict =
    resolution && !resolution.showingBefore && getActiveConflict(resolution);
  // and only Reassign offers candidates
  const picking = resolution && getPickingConflict(resolution);
  if (resolution?.showingBefore) {
    // the alignments of what the session is about, as they were
    renderHeldAlignments(
      context,
      appState,
      allElementsMap,
      [],
      [],
      getSessionSubjects(resolution, allElementsMap.values()),
    );
    // and the anvil of each element an anchor op toggled, as it stood
    for (const op of resolution.inverse?.moment.operations ?? []) {
      const element =
        op.kind === "alignment-anchor" ? allElementsMap.get(op.elementId) : null;
      if (element) {
        renderElementAlignmentLocks(context, appState, allElementsMap, [
          element,
        ]);
      }
    }
  }
  if (resolution && activeConflict) {
    const candidates = getCandidateElements(
      activeConflict,
      allElementsMap.values(),
    );
    const candidateBounds = new Map(
      Array.from(candidates, ([id, elements]) => [
        id,
        getCommonBounds(elements),
      ]),
    );
    if (picking) {
      renderConflictWash(context, appState, normalizedWidth, normalizedHeight);
      // the candidates, back at full strength over the wash, in stacking
      // order and with their labels — which can't stand in themselves
      const standing = new Set(
        Array.from(candidates.values()).flatMap((elements) =>
          elements.map((element) => element.id),
        ),
      );
      renderGhosts(
        Array.from(allElementsMap.values()).filter(
          (element) =>
            standing.has(element.id) ||
            (isTextElement(element) &&
              element.containerId != null &&
              standing.has(element.containerId)),
        ),
        1,
      );
    }

    const ghosts = resolution.ghosts[activeConflict.referentId] ?? [];
    renderGhosts(ghosts);
    // a hovered candidate's outcome
    renderGhosts(appState.versionLogHoverPreview?.ghosts ?? []);
    const chosen = resolution.decisions[activeConflict.referentId] ?? null;
    if (picking) {
      const hoveredPick =
        resolution.hover?.kind === "pick" ? resolution.hover.id : null;
      renderHeldAlignments(
        context,
        appState,
        allElementsMap,
        brokenAlignments,
        // once something stands in, it holds these links itself
        chosen ? [] : ghosts,
        [chosen, hoveredPick].flatMap((id) =>
          id ? candidates.get(id) ?? [] : [],
        ),
      );
    }
    if (refusalRuntime !== null) {
      renderBrokenAlignments(
        context,
        appState,
        brokenAlignments,
        allElementsMap,
        refusalRuntime,
      );
    }
    const ghostBounds = ghosts.length > 0 ? getCommonBounds(ghosts) : null;
    // the candidates on offer need no mark of their own — the wash leaves
    // them out — but the one chosen does
    const chosenBounds = chosen ? candidateBounds.get(chosen) : undefined;
    if (chosen && chosenBounds) {
      const chosenName =
        activeConflict.referentKind === "group"
          ? "group"
          : allElementsMap.get(chosen)?.shortId ?? "element";
      renderStandInOutline(
        context,
        appState,
        chosenBounds,
        `Moments applied to ${chosenName}`,
      );
    }
    if (ghostBounds) {
      if (chosenBounds) {
        renderStandInConnector(context, appState, ghostBounds, chosenBounds);
      }
      const name =
        activeConflict.referentKind === "group"
          ? "group"
          : ghosts[0]?.shortId ?? activeConflict.elementType ?? "element";
      renderMissingOutline(context, appState, ghostBounds, `${name} missing`);
    }
    const hover = resolution.hover;
    const refused =
      hover?.kind === "refused" && allElementsMap.get(hover.elementId);
    if (refused) {
      renderRefusalLabel(
        context,
        appState,
        getCommonBounds([refused]),
        `${refused.shortId ?? refused.type} ${hover.reason}`,
      );
    }
    // a candidate that can stand in, but only by leaving something out
    const dropped = hover?.kind === "pick" ? hover.dropped ?? [] : [];
    const droppingBounds =
      hover?.kind === "pick" ? candidateBounds.get(hover.id) : undefined;
    if (dropped.length > 0 && droppingBounds) {
      const nameOf = (id: string) => {
        const el = allElementsMap.get(id);
        return el ? el.shortId ?? el.type : "element";
      };
      const more = dropped.length - 1;
      renderRefusalLabel(
        context,
        appState,
        droppingBounds,
        `${describeDroppedAlignment(dropped[0], nameOf, "predicted")}${
          more > 0 ? ` (+${more} more)` : ""
        }`,
      );
    }
  }

  // Short ids, drawn only while the version log is open: the log names
  // elements by them, so the canvas has to answer "which one is R3?" at
  // the same time — and outside that, they are furniture nobody asked
  // for. Bound text is skipped; its label would land inside its own
  // container, on top of the container's own.
  if (
    appState.openSidebar?.name === DEFAULT_SIDEBAR.name &&
    appState.openSidebar.tab === VERSION_LOG_SIDEBAR_TAB
  ) {
    context.save();
    context.translate(appState.scrollX, appState.scrollY);
    for (const element of visibleElements) {
      if (!element.shortId || (isTextElement(element) && element.containerId)) {
        continue;
      }
      // A linear element's bounding box corner is a point on empty
      // canvas, so its label goes over where the line starts instead.
      const linear = isLinearElement(element);
      const [x, y] = linear
        ? LinearElementEditor.getPointAtIndexGlobalCoordinates(
            element,
            0,
            elementsMap,
          )
        : getElementAbsoluteCoords(element, elementsMap);
      drawElementIdLabel(
        context,
        x,
        y,
        element.shortId,
        appState.zoom.value,
        appState.theme,
        linear ? "above" : "inside",
      );
    }
    context.restore();
  }

  context.restore();

  renderRemoteCursors({
    context,
    renderConfig,
    appState,
    normalizedWidth,
    normalizedHeight,
  });

  // Paint scrollbars
  let scrollBars;
  if (renderConfig.renderScrollbars) {
    scrollBars = getScrollBars(
      elementsMap,
      normalizedWidth,
      normalizedHeight,
      appState,
    );

    context.save();
    context.fillStyle = getThemedColor(SCROLLBAR_COLOR, appState.theme);
    context.strokeStyle = getThemedColor(
      "rgba(255,255,255,0.8)",
      appState.theme,
    );
    [scrollBars.horizontal, scrollBars.vertical].forEach((scrollBar) => {
      if (scrollBar) {
        roundRect(
          context,
          scrollBar.x,
          scrollBar.y,
          scrollBar.width,
          scrollBar.height,
          SCROLLBAR_WIDTH / 2,
        );
      }
    });
    context.restore();
  }

  return {
    scrollBars,
    animationState: nextAnimationState,
  };
};

/**
 * Interactive scene is the ui-canvas where we render bounding boxes, selections
 * and other ui stuff.
 */
export const renderInteractiveScene = <
  U extends typeof _renderInteractiveScene,
>(
  renderConfig: InteractiveSceneRenderConfig,
): ReturnType<U> => {
  const ret = _renderInteractiveScene(renderConfig);
  renderConfig.callback(ret);
  return ret as ReturnType<U>;
};
