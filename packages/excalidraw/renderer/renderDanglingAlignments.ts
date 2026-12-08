/**
 * Dangling alignments: hard links that name an element that isn't there.
 *
 * A conflict-resolution session can leave them on purpose (Leave dangling),
 * so an element keeps the alignments it had with one a skip took away.
 * Nothing enforces them — the solver only builds rows between elements it
 * can find — so they are drawn as broken, in the theme's danger red.
 *
 * With no partner to reach, an edge link is drawn along its own element's
 * edge, run a little past it either way, with its badge on its middle. A
 * gap chain draws a span across each gap left between members still there,
 * its badge on the first; with only one member left, a span off that
 * member's far edge. They are drawn whatever is selected, in a lighter red
 * while their element isn't, since only then does the badge take a click
 * (a solid colour rather than a fade, which would show the line through the
 * badge's disc): clicking it
 * releases the link (`App.releaseDanglingAlignment`), as clicking a hard
 * guide's does.
 *
 * Geometry is shared with the pointer handler, as `getAlignmentGuideLines`
 * is, so a click hit-tests exactly what is drawn. The badges are placed by
 * the same layout as the alignment badges (`layOutAlignmentBadges`), so
 * where they crowd each other or an alignment's they collapse and fan out
 * with them.
 */

import { getElementBounds } from "@excalidraw/element";

import type { Bounds } from "@excalidraw/common";
import type {
  ElementAlignment,
  ElementGapAlignment,
  ElementsMap,
  ExcalidrawElement,
} from "@excalidraw/element/types";

import {
  drawAlignmentBadge,
  drawEqualsBadge,
  getBrokenAlignmentColor,
  getIdleDanglingAlignmentColor,
  getIndicatorLineWidth,
} from "./indicatorHelpers";

import type { InteractiveCanvasAppState } from "../types";

/** How far an edge link's line runs past its element either way. Screen
 * pixels. */
const DANGLING_OVERHANG = 28;

/** How much heavier a dangling line is than other indicator lines, so a
 * link that names nothing reads as more than a guide. */
const DANGLING_LINE_WEIGHT = 2.5;

type Segment = readonly [[number, number], [number, number]];

export type DanglingAlignmentLine = (
  | {
      kind: "edge";
      ownerId: string;
      link: ElementAlignment;
    }
  | {
      kind: "gap";
      link: ElementGapAlignment;
    }
) & {
  segments: readonly Segment[];
  /** badge centre, scene coords — where the badge layout put it */
  icon: [number, number];
  /** inside a collapsed cluster: the line still draws, the badge does not
   * (`layOutAlignmentBadges`) */
  badgeHidden?: boolean;
};

const span = (bounds: Bounds, axis: "x" | "y") =>
  axis === "x"
    ? { along: [bounds[0], bounds[2]], across: [bounds[1], bounds[3]] }
    : { along: [bounds[1], bounds[3]], across: [bounds[0], bounds[2]] };

/** A point given as a coordinate on `axis` and one across it. */
const point = (
  axis: "x" | "y",
  along: number,
  across: number,
): [number, number] => (axis === "x" ? [along, across] : [across, along]);

/**
 * The dangling links of `owners`, laid out for drawing. A chain stored on
 * several of them is laid out once.
 */
export const getDanglingAlignmentLines = (
  owners: readonly ExcalidrawElement[],
  elementsMap: ElementsMap,
  zoom: number,
): DanglingAlignmentLine[] => {
  const isLive = (id: string) => {
    const element = elementsMap.get(id);
    return !!element && !element.isDeleted;
  };
  const overhang = DANGLING_OVERHANG / zoom;

  const lines: DanglingAlignmentLine[] = [];
  const seenChains = new Set<string>();
  for (const owner of owners) {
    if (owner.isDeleted) {
      continue;
    }
    const bounds = getElementBounds(owner, elementsMap);
    // links on one edge put their badges on one spot, which the badge
    // layout collapses and fans out as it does any crowded badges
    for (const link of owner.alignments ?? []) {
      if (isLive(link.elementId)) {
        continue;
      }
      const { along, across } = span(bounds, link.axis);
      const coord =
        link.selfEdge === "min"
          ? along[0]
          : link.selfEdge === "max"
          ? along[1]
          : (along[0] + along[1]) / 2;
      const middle = (across[0] + across[1]) / 2;
      lines.push({
        kind: "edge",
        ownerId: owner.id,
        link,
        segments: [
          [
            point(link.axis, coord, across[0] - overhang),
            point(link.axis, coord, across[1] + overhang),
          ],
        ],
        icon: point(link.axis, coord, middle),
      });
    }

    for (const link of owner.gapAlignments ?? []) {
      const key = `${link.axis}:${link.ids.join("|")}`;
      if (seenChains.has(key) || link.ids.every(isLive)) {
        continue;
      }
      seenChains.add(key);
      const members = link.ids
        .filter(isLive)
        .map((id) => span(getElementBounds(elementsMap.get(id)!, elementsMap), link.axis));
      if (members.length === 0) {
        continue;
      }
      const across =
        (Math.min(...members.map((m) => m.across[0])) +
          Math.max(...members.map((m) => m.across[1]))) /
        2;
      const segments: Segment[] =
        members.length === 1
          ? [
              [
                point(link.axis, members[0].along[1], across),
                point(link.axis, members[0].along[1] + overhang, across),
              ],
            ]
          : members.slice(1).map((member, i) => [
              point(link.axis, members[i].along[1], across),
              point(link.axis, member.along[0], across),
            ]);
      const [from, to] = segments[0];
      lines.push({
        kind: "gap",
        link,
        segments,
        icon: [(from[0] + to[0]) / 2, (from[1] + to[1]) / 2],
      });
    }
  }
  return lines;
};

/**
 * Whether `line`'s badge takes a click, given the selection: an edge link
 * when its element is selected, a chain when any member still there is.
 * The same lines `App` hit-tests, which lays them out from the selection.
 */
export const isDanglingLineSelected = (
  line: DanglingAlignmentLine,
  selectedIds: ReadonlySet<string>,
) =>
  line.kind === "edge"
    ? selectedIds.has(line.ownerId)
    : line.link.ids.some((id) => selectedIds.has(id));

/**
 * The dangling links drawn on the canvas: those of every element, outside a
 * resolution session, which draws its own (`renderBrokenAlignments`). Laid
 * out with the alignment badges (`layOutAlignmentBadges`), by the renderer
 * and by `App`'s hit-test alike, so both have to ask here.
 */
export const getSceneDanglingAlignmentLines = (
  elementsMap: ElementsMap,
  zoom: number,
  resolution: { showingBefore: boolean } | null,
): DanglingAlignmentLine[] =>
  resolution && !resolution.showingBefore
    ? []
    : getDanglingAlignmentLines([...elementsMap.values()], elementsMap, zoom);

/** The danger red, or the lighter one for lines whose badges can't be
 * clicked (`idle`). */
const danglingColor = (appState: InteractiveCanvasAppState, idle: boolean) =>
  idle
    ? getIdleDanglingAlignmentColor(appState.theme, appState.zenModeEnabled)
    : getBrokenAlignmentColor(appState.theme, appState.zenModeEnabled, null);

/** The lines alone, drawn with the other guide lines so that none is laid
 * over a badge. */
export const renderDanglingAlignmentLines = (
  context: CanvasRenderingContext2D,
  appState: InteractiveCanvasAppState,
  lines: readonly DanglingAlignmentLine[],
  { idle = false }: { idle?: boolean } = {},
) => {
  if (lines.length === 0) {
    return;
  }
  const zoom = appState.zoom.value;
  context.save();
  context.translate(appState.scrollX, appState.scrollY);
  context.strokeStyle = danglingColor(appState, idle);
  context.lineWidth =
    getIndicatorLineWidth(zoom, appState.zenModeEnabled) * DANGLING_LINE_WEIGHT;
  context.lineCap = "round";
  context.setLineDash([]);
  for (const line of lines) {
    for (const [from, to] of line.segments) {
      context.beginPath();
      context.moveTo(from[0], from[1]);
      context.lineTo(to[0], to[1]);
      context.stroke();
    }
  }
  context.restore();
};

/** The badges alone, where the layout put them, drawn with the other
 * badges. One inside a collapsed cluster isn't drawn. */
export const renderDanglingAlignmentIcons = (
  context: CanvasRenderingContext2D,
  appState: InteractiveCanvasAppState,
  lines: readonly DanglingAlignmentLine[],
  {
    hoveredIcon = null,
    idle = false,
  }: {
    hoveredIcon?: readonly [number, number] | null;
    idle?: boolean;
  } = {},
) => {
  if (lines.length === 0) {
    return;
  }
  const zoom = appState.zoom.value;
  const color = danglingColor(appState, idle);
  context.save();
  context.translate(appState.scrollX, appState.scrollY);
  context.setLineDash([]);
  for (const line of lines) {
    if (line.badgeHidden) {
      continue;
    }
    const [x, y] = line.icon;
    const hovered =
      !!hoveredIcon &&
      Math.abs(hoveredIcon[0] - x) < 0.01 &&
      Math.abs(hoveredIcon[1] - y) < 0.01;
    if (line.kind === "gap") {
      drawEqualsBadge(context, x, y, zoom, color, true, hovered);
    } else {
      drawAlignmentBadge(
        context,
        x,
        y,
        zoom,
        color,
        line.link.axis === "x" ? true : null,
        line.link.axis === "y" ? true : null,
        hovered,
      );
    }
  }
  context.restore();
};

/** Lines, then badges, as they stand: for a resolution session, whose own
 * are drawn apart from the badge layout. */
export const renderDanglingAlignments = (
  context: CanvasRenderingContext2D,
  appState: InteractiveCanvasAppState,
  lines: readonly DanglingAlignmentLine[],
) => {
  renderDanglingAlignmentLines(context, appState, lines);
  renderDanglingAlignmentIcons(context, appState, lines);
};
