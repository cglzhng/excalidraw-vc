/**
 * Playing Moments back as an animation: a debugging aid that shows what each
 * Moment between two points of the log did, as though the user were doing
 * it again — what it moved slides there, what it made fades in, what it
 * locked lights its badge up and then changes.
 *
 * Nothing here knows what started it. `App.animateVersionLog` drives it
 * frame by frame, today from the panel's Jump; it is kept apart from the
 * jump so it can become a feature of its own.
 *
 * A step is one Moment, done or undone, as two scenes: the replay with the
 * cursor before it and the replay with the cursor after it (`stepScenes`).
 * Its frames are those two blended (`interpolateScene`) along a fixed
 * timeline (`STEP_TIMELINE`), and what to point at while it plays — the
 * elements to select, the badge or anvil to light — comes from its ops
 * (`stepFocus`).
 */

import type { AlignmentGuide, GapAlignmentGuide } from "@excalidraw/element";
import type { OrderedExcalidrawElement } from "@excalidraw/element/types";

import { replayActiveOps } from "./replay";
import { getOperationElementIds, summarizeAlignmentOp } from "./types";

import type { SceneSnapshot } from "./applyOps";
import type { VersionLog } from "./VersionLog";
import type { AlignmentOpSummary, LogMoment, LogOperation } from "./types";

/** Whether the panel's Jump plays the Moments in between
 * (`App.animateVersionLogTo`) or goes straight there. */
export const ANIMATE_VERSION_LOG_JUMPS = true;

/**
 * One step's timeline, in ms. The lead-in shows the step's focus on the
 * scene before it, the way a user selects something and reaches for it;
 * the change then plays out, and the hold leaves it in view before the
 * next step. Whatever can't be blended switches as the change begins.
 */
export const STEP_TIMELINE = {
  lead: 500,
  change: 1200,
  hold: 300,
} as const;

export const STEP_DURATION =
  STEP_TIMELINE.lead + STEP_TIMELINE.change + STEP_TIMELINE.hold;

/** Where `elapsed` ms into a step stands: how far the change has gone
 * (0–1, eased), and whether the step's badge is still lit. */
export const stepProgress = (
  elapsed: number,
): { t: number; switched: boolean; lit: boolean } => {
  const into = elapsed - STEP_TIMELINE.lead;
  const linear = Math.min(1, Math.max(0, into / STEP_TIMELINE.change));
  return {
    t: easeInOut(linear),
    switched: into >= 0,
    lit: into < STEP_TIMELINE.change,
  };
};

const easeInOut = (x: number) =>
  x < 0.5 ? 2 * x * x : 1 - Math.pow(-2 * x + 2, 2) / 2;

export type AnimationStep = {
  /** the Moment this step does, or undoes */
  moment: LogMoment;
  direction: "forward" | "backward";
  /** the cursor after the step */
  cursorId: string;
};

/**
 * The steps from the cursor at `fromId` to the cursor at `toId`: each Moment
 * between them, oldest first going forward and newest first going back.
 * Skipped Moments change nothing, so they get no step. `null` is the head.
 */
export const planSteps = (
  /** newest first, as the log holds them — a session's view of it, with a
   * provisional Moment (`getSessionMoments`) */
  moments: readonly LogMoment[],
  isInactive: (momentId: string) => boolean,
  fromId: string | null,
  toId: string,
): AnimationStep[] => {
  const from = fromId == null ? 0 : moments.findIndex((m) => m.id === fromId);
  const to = moments.findIndex((m) => m.id === toId);
  if (from < 0 || to < 0 || from === to) {
    return [];
  }
  const steps: AnimationStep[] = [];
  if (to < from) {
    // newer: each Moment from the one after the cursor up to the target
    for (let i = from - 1; i >= to; i--) {
      if (!isInactive(moments[i].id)) {
        steps.push({
          moment: moments[i],
          direction: "forward",
          cursorId: moments[i].id,
        });
      }
    }
  } else {
    // older: each Moment from the cursor's down to the one after the target
    for (let i = from; i < to; i++) {
      if (!isInactive(moments[i].id)) {
        steps.push({
          moment: moments[i],
          direction: "backward",
          cursorId: moments[i + 1].id,
        });
      }
    }
  }
  return steps;
};

/** The scene with the cursor at `cursorId` — a step's start or end. */
export const sceneAt = (
  log: VersionLog,
  cursorId: string,
): SceneSnapshot | null =>
  replayActiveOps(log, new Map(), {}, cursorId)?.snapshot ?? null;

/** Properties blended between a step's two scenes; everything else
 * switches as the change begins. */
const BLENDED = [
  "x",
  "y",
  "width",
  "height",
  "angle",
  "fontSize",
] as const;

const lerp = (a: number, b: number, t: number) => a + (b - a) * t;

const TAU = Math.PI * 2;

/** The turn from angle `a` to `b` that is at most half a revolution. */
const shortestTurn = (a: number, b: number) => {
  const turn = (((b - a) % TAU) + TAU) % TAU;
  return turn > Math.PI ? turn - TAU : turn;
};

/** Whether a step blends `a` into `b` rather than showing one then the
 * other: whether anything it blends differs. */
const blends = (a: OrderedExcalidrawElement, b: OrderedExcalidrawElement) =>
  BLENDED.some(
    (key) =>
      (a as Record<string, unknown>)[key] !==
      (b as Record<string, unknown>)[key],
  ) ||
  a.opacity !== b.opacity ||
  ("points" in a &&
    "points" in b &&
    JSON.stringify(a.points) !== JSON.stringify(b.points));

/**
 * The frames from `from` to `to`: frame `t` (0–1) of the way, before the
 * change switches (`switched` false) or after. An element in both is
 * blended where it can be — position, size, rotation, a line's points when
 * it keeps their count — and takes the rest from whichever side the switch
 * says. One only in `to` fades in, one only in `from` fades out.
 *
 * Only what moves or fades is a new object each frame. The rest is the
 * snapshot's own element, the same object frame after frame, since the
 * renderer caches each element's shape by its object: copied every frame,
 * every element on the canvas would be drawn from scratch every frame.
 */
export const sceneFrames = (
  from: SceneSnapshot,
  to: SceneSnapshot,
): ((t: number, switched: boolean) => OrderedExcalidrawElement[]) => {
  const live = (scene: SceneSnapshot, id: string) => {
    const el = scene.get(id);
    return el && !el.isDeleted ? el : undefined;
  };
  // stacking order, what only `from` has included where it was — out of
  // order, the commit's index repair would rewrite the elements shared
  // between frames
  const indexOf = (id: string) => (to.get(id) ?? from.get(id))?.index ?? "";
  const ids = [...new Set([...to.keys(), ...from.keys()])].sort((a, b) =>
    indexOf(a) < indexOf(b) ? -1 : indexOf(a) > indexOf(b) ? 1 : 0,
  );
  const animated = new Set(
    ids.filter((id) => {
      const a = live(from, id);
      const b = live(to, id);
      return a && b ? blends(a, b) : !!(a ?? b);
    }),
  );
  return (t, switched) =>
    ids.flatMap((id) => {
      if (!animated.has(id)) {
        const el = (switched ? to.get(id) : from.get(id)) ?? to.get(id);
        return el ? [el] : [];
      }
      return interpolateElement(live(from, id), live(to, id), t, switched);
    });
};

/** One animated element's frame: blended between `a` and `b`, or fading
 * in (only `b`) or out (only `a`, gone once `t` reaches 1). */
const interpolateElement = (
  a: OrderedExcalidrawElement | undefined,
  b: OrderedExcalidrawElement | undefined,
  t: number,
  switched: boolean,
): OrderedExcalidrawElement[] => {
  if (a && b) {
    const base = { ...(switched ? b : a) } as Record<string, unknown>;
    for (const key of BLENDED) {
      const x = (a as Record<string, unknown>)[key];
      const y = (b as Record<string, unknown>)[key];
      if (typeof x === "number" && typeof y === "number") {
        base[key] =
          key === "angle"
            ? // the shorter way round, wrapped back into [0, 2π)
              (((x + shortestTurn(x, y) * t) % TAU) + TAU) % TAU
            : lerp(x, y, t);
      }
    }
    if ("points" in a && "points" in b && a.points.length === b.points.length) {
      base.points = a.points.map((p, i) => [
        lerp(p[0], b.points[i][0], t),
        lerp(p[1], b.points[i][1], t),
      ]);
    }
    base.opacity = lerp(a.opacity, b.opacity, t);
    return [base as unknown as OrderedExcalidrawElement];
  }
  if (b) {
    return [{ ...b, opacity: b.opacity * t }];
  }
  if (a && t < 1) {
    return [{ ...a, opacity: a.opacity * (1 - t) }];
  }
  return [];
};

/**
 * What to point at while a step plays: the elements its ops were done to
 * (drivers only — what followed them is what the step shows happening),
 * and, for a step whose Moment locked, released or anchored, the badge or
 * anvil the user would have clicked. The first such op is the one shown;
 * a Moment is one user action.
 */
export type StepFocus = {
  select: string[];
  badge: Exclude<AlignmentOpSummary, null> | null;
  anchor: string | null;
};

/** Whether `guide` is the link `badge` names, read from either end. */
export const isFocusEdgeGuide = (
  guide: AlignmentGuide,
  badge: StepFocus["badge"],
): boolean =>
  badge != null &&
  badge.kind !== "gap" &&
  guide.axis === badge.axis &&
  ((guide.selfId === badge.a &&
    guide.elementId === badge.b &&
    guide.selfEdge === badge.aEdge &&
    guide.otherEdge === badge.bEdge) ||
    (guide.selfId === badge.b &&
      guide.elementId === badge.a &&
      guide.selfEdge === badge.bEdge &&
      guide.otherEdge === badge.aEdge));

/** Whether `guide` is the chain `badge` names: the same run, or one that
 * holds it or is held in it — a lock merges chains, and a soft chain is
 * offered at its longest. */
export const isFocusGapGuide = (
  guide: GapAlignmentGuide,
  badge: StepFocus["badge"],
): boolean => {
  if (badge?.kind !== "gap" || guide.axis !== badge.axis) {
    return false;
  }
  const ids = new Set(badge.ids);
  return (
    guide.ids.every((id) => ids.has(id)) ||
    badge.ids.every((id) => guide.ids.includes(id))
  );
};

/**
 * The guides to draw while a step plays: the hard ones, and of the soft
 * ones only the one the step locks or releases — every other soft
 * coincidence the selection has would only be noise. The renderer and the
 * badge search filter alike, so the badge lit is where one is drawn.
 */
export const animationGuides = <
  E extends { guide: AlignmentGuide },
  G extends { guide: GapAlignmentGuide },
>(
  edgeLines: readonly E[],
  gapLines: readonly G[],
  badge: StepFocus["badge"],
): { edgeLines: E[]; gapLines: G[] } => ({
  edgeLines: edgeLines.filter(
    ({ guide }) => guide.hard || isFocusEdgeGuide(guide, badge),
  ),
  gapLines: gapLines.filter(
    ({ guide }) => guide.hard || isFocusGapGuide(guide, badge),
  ),
});

const driversOf = (op: LogOperation): string[] =>
  getOperationElementIds({ ...op, consequentOps: undefined } as LogOperation);

export const stepFocus = (moment: LogMoment): StepFocus => {
  for (const op of moment.operations) {
    if (op.kind === "alignment-anchor") {
      return { select: [op.elementId], badge: null, anchor: op.elementId };
    }
    const badge = summarizeAlignmentOp(op);
    if (badge) {
      // one element's guides, so its badges lay out as a click found them
      return {
        select: [badge.kind === "gap" ? badge.ids[0] : badge.a],
        badge,
        anchor: null,
      };
    }
  }
  return {
    select: [...new Set(moment.operations.flatMap(driversOf))],
    badge: null,
    anchor: null,
  };
};
