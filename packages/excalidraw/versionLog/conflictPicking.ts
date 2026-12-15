/**
 * Picking a stand-in on the canvas during a conflict-resolution session.
 *
 * Shared by the pointer handler (what does a click pick? what does a
 * hover preview?) and the interactive renderer (what to outline?), so
 * what is drawn as pickable is exactly what a click picks.
 */

import type {
  ExcalidrawElement,
  NonDeletedExcalidrawElement,
} from "@excalidraw/element/types";

import type { AppState } from "../types";
import { getOperationElementIds } from "./types";

import type { DroppedAlignment } from "./placement";
import type { LogMoment, PendingConflict, Remap } from "./types";

export type ResolutionSession = NonNullable<AppState["versionLogResolution"]>;

/** A session's decisions in the shape the replay and the log take. */
export const toRemaps = (
  decisions: Readonly<Record<string, string | null>>,
  kinds: ReadonlyMap<string, Remap["kind"]>,
  dangling: Readonly<Record<string, true>> = {},
  standInEdges: ResolutionSession["standInEdges"] = {},
): Map<string, Remap> =>
  new Map(
    Object.entries(decisions).map(([id, to]) => [
      id,
      (to == null && dangling[id]
        ? { kind: "element", to: null, dangle: true }
        : to != null && standInEdges[id]
        ? { kind: "element", to, edges: standInEdges[id] }
        : { kind: kinds.get(id) ?? "element", to }) as Remap,
    ]),
  );

/** Whether leaving `conflict`'s alignments dangling means anything: some
 * op it holds back links to the missing element. */
export const canLeaveDangling = (conflict: PendingConflict): boolean =>
  conflict.referentKind === "element" &&
  conflict.affectedOps.some((op) => op.kind === "alignment");

/** Bookkeeping a replay rewrites without changing what is drawn: every
 * replay stamps a fresh version, the scene names elements after the
 * replay hands them over, and a stacking change alone looks the same as
 * a ghost drawn on top. */
const UNDRAWN_KEYS = new Set([
  "version",
  "versionNonce",
  "updated",
  "boundElements",
  "index",
  "shortId",
]);

/** Whether `b` would be drawn differently from `a` — the elements of a
 * hover preview worth a ghost. */
export const drawsDifferently = (
  a: ExcalidrawElement,
  b: ExcalidrawElement,
): boolean => {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const key of keys) {
    if (UNDRAWN_KEYS.has(key)) {
      continue;
    }
    const x = (a as Record<string, unknown>)[key];
    const y = (b as Record<string, unknown>)[key];
    if (x === y) {
      continue;
    }
    // replay rebuilds points, bindings and the like as new objects
    if (
      typeof x === "object" &&
      typeof y === "object" &&
      JSON.stringify(x) === JSON.stringify(y)
    ) {
      continue;
    }
    return true;
  }
  return false;
};

/**
 * What the bar's switch says for `referentId`: the scene as it was before
 * the toggle (session-wide — it is Cancel's answer, not one conflict's),
 * its ops skipped, its ops skipped but its alignments kept naming it
 * (dangling), or reassigned to a stand-in picked on the canvas. Reassign
 * without a pick yet still replays as a skip.
 */
export type ConflictMode = "before" | "skip" | "dangle" | "reassign";

export const getConflictMode = (
  session: ResolutionSession,
  referentId: string,
): ConflictMode =>
  session.showingBefore
    ? "before"
    : session.reassigning[referentId]
    ? "reassign"
    : session.dangling[referentId]
    ? "dangle"
    : "skip";

/** Apply needs every conflict answered — showing before answers them all
 * at once, and a reassign needs its stand-in — and the canvas at the top,
 * where Apply leaves the document. */
export const canApplyResolution = (session: ResolutionSession): boolean =>
  isViewAtTop(session) &&
  (session.showingBefore ||
    session.conflicts.every(
      (c) =>
        !session.reassigning[c.referentId] ||
        session.decisions[c.referentId] != null,
    ));

/** Whether a Keep positions' inverse is on top of the session's view: in
 * the panel as a provisional card, and walked after the session's point. */
export const showsProvisionalInverse = (session: ResolutionSession): boolean =>
  !!session.inverse?.keep && !session.showingBefore;

/** The newest point the session's view can reach: the provisional inverse,
 * or else the session's own point. */
export const getSessionTop = (session: ResolutionSession): string =>
  showsProvisionalInverse(session)
    ? session.inverse!.moment.id
    : session.sessionCursorId;

export const isViewAtTop = (session: ResolutionSession): boolean =>
  session.viewCursorId === getSessionTop(session);

/** The log's Moments as the session's view has them, newest first: the
 * provisional inverse just above the session's point. */
export const getSessionMoments = (
  session: ResolutionSession,
  moments: readonly LogMoment[],
): LogMoment[] => {
  if (!showsProvisionalInverse(session)) {
    return [...moments];
  }
  const at = moments.findIndex((m) => m.id === session.sessionCursorId);
  return [
    ...moments.slice(0, at),
    session.inverse!.moment,
    ...moments.slice(at),
  ];
};

/** Whether the session's view replays `momentId` skipped: as the log has
 * it, but with the toggle reverted under Show before, and the skipped
 * Moment kept under Keep positions. */
export const isInactiveInSession = (
  session: ResolutionSession,
  inactive: ReadonlySet<string>,
  momentId: string,
): boolean =>
  inactive.has(momentId) !==
  (momentId === session.pendingMomentId &&
    (session.showingBefore || !!session.inverse?.keep));

/** The conflict the canvas is picking for, if it is picking at all. */
export const getPickingConflict = (
  session: ResolutionSession,
): PendingConflict | null => {
  const conflict = getActiveConflict(session);
  return conflict &&
    getConflictMode(session, conflict.referentId) === "reassign"
    ? conflict
    : null;
};

/**
 * What the session is about, among `elements`: the elements the skipped
 * Moment's alignment ops link, for one that can be taken back on top, or
 * else the active conflict's missing referent (a group's members). Show
 * before draws their alignments, which the scene then has again.
 */
export const getSessionSubjects = (
  session: ResolutionSession,
  elements: Iterable<NonDeletedExcalidrawElement>,
): NonDeletedExcalidrawElement[] => {
  const conflict = getActiveConflict(session);
  const ids = new Set(
    session.inverse
      ? session.inverse.moment.operations.flatMap(getOperationElementIds)
      : conflict?.referentKind === "element"
      ? [conflict.referentId]
      : [],
  );
  const groupId = conflict?.referentKind === "group" ? conflict.referentId : null;
  return Array.from(elements).filter(
    (element) =>
      !element.isDeleted &&
      (ids.has(element.id) ||
        (groupId != null && element.groupIds.includes(groupId))),
  );
};

/** The conflict the canvas is picking for. */
export const getActiveConflict = (
  session: ResolutionSession,
): PendingConflict | null =>
  session.conflicts.find((c) => c.referentId === session.activeReferentId) ??
  null;

/**
 * What each candidate of `conflict` is on the canvas: the element itself,
 * or a group's members. A candidate with nothing on the canvas — one the
 * log deletes after the point where the conflict arises — is left out;
 * the panel's list still offers it.
 */
export const getCandidateElements = (
  conflict: PendingConflict,
  elements: Iterable<NonDeletedExcalidrawElement>,
): Map<string, NonDeletedExcalidrawElement[]> => {
  const candidates = new Set(conflict.candidates);
  const out = new Map<string, NonDeletedExcalidrawElement[]>();
  const add = (id: string, element: NonDeletedExcalidrawElement) => {
    const list = out.get(id) ?? [];
    list.push(element);
    out.set(id, list);
  };
  for (const element of elements) {
    if (element.isDeleted) {
      continue;
    }
    if (conflict.referentKind === "element") {
      if (candidates.has(element.id)) {
        add(element.id, element);
      }
    } else {
      for (const groupId of element.groupIds) {
        if (candidates.has(groupId)) {
          add(groupId, element);
        }
      }
    }
  }
  return out;
};

export type ConflictHover =
  | {
      kind: "pick";
      id: string;
      /** what choosing it would leave out, from the hover preview's replay
       * (`App.updateVersionLogResolutionHover`) */
      dropped?: readonly DroppedAlignment[];
    }
  | { kind: "refused"; elementId: string; reason: string };

/**
 * What is under the pointer: the candidate a click would pick, or else
 * the topmost element there and why it can't stand in — so a dimmed
 * element can answer for itself.
 *
 * `hits` is what the editor's own hit test finds at the point
 * (`App.getElementsAtPosition`), bottom first, so a pick lands exactly
 * where a selecting click would — an unfilled shape by its outline, a
 * line by its stroke. Elements that can't stand in are passed over, so a
 * candidate under one is still reachable; among candidates, the topmost
 * wins. For a group conflict, an element in several candidate groups
 * picks the innermost.
 */
export const getConflictHover = (
  conflict: PendingConflict,
  hits: readonly NonDeletedExcalidrawElement[],
): ConflictHover | null => {
  const candidates = new Set(conflict.candidates);
  let topmost: NonDeletedExcalidrawElement | null = null;
  for (let i = hits.length - 1; i >= 0; i--) {
    const element = hits[i];
    const pick =
      conflict.referentKind === "element"
        ? candidates.has(element.id)
          ? element.id
          : null
        : // `groupIds` runs innermost first
          element.groupIds.find((groupId) => candidates.has(groupId)) ?? null;
    if (pick != null) {
      return { kind: "pick", id: pick };
    }
    if (topmost == null) {
      topmost = element;
    }
  }
  return topmost
    ? {
        kind: "refused",
        elementId: topmost.id,
        reason: getRefusal(conflict, topmost),
      }
    : null;
};

/** Why `element` can't stand in for `conflict`'s referent. */
const getRefusal = (
  conflict: PendingConflict,
  element: NonDeletedExcalidrawElement,
): string => {
  if (conflict.referentKind === "group") {
    return element.groupIds.length === 0
      ? "isn't in a group"
      : "is only in groups made later in the log";
  }
  return (
    conflict.refusals[element.id] ??
    // nothing was asked of it where the conflict arose: it wasn't there
    "is drawn later in the log, so it can't stand in this early"
  );
};
