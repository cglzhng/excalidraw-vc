/**
 * The ops for a change to element properties, made in one go by code that
 * knows which kinds of change it makes: an action, a badge click.
 *
 * The caller says what it does (`ChangeKind`) and this works out the
 * payload from each element as it was and as committed. Each kind claims
 * its properties; anything else the change wrote is kept as `raw`, so that
 * what a hook didn't declare is still recorded rather than lost. Elements
 * the change added or removed aren't asked about: their `create` and
 * `delete` come from the increment (`VersionLog.ingest`).
 */

import type {
  ElementAlignment,
  ElementGapAlignment,
  ExcalidrawElement,
  FractionalIndex,
} from "@excalidraw/element/types";

import { groupNodeOf, parentGroupOf } from "./groupTree";
import {
  bindingOp,
  isFittedLabel,
  movementOp,
  rawEntryId,
} from "./movementOps";

import type { GetElement, VersionLogRecorder } from "./recorder";
import type { LogOperation, LogPropertyMap, StyleChange } from "./types";

/**
 * - `restyle`: the style properties (`RESTYLE_PROPS`)
 * - `movement`: geometry, as `movementOp` reads it
 * - `binding`: an arrow's bindings, as `bindingOp` reads them — holding
 *   what the change did to its points, if `movement` is declared too
 * - `alignment`: the link fields, one `alignment` op per field
 * - `anchor`: `alignmentLocked`
 * - `grouping`: `groupIds`, one `group` / `ungroup` per group gained or lost
 * - `reorder`: `index`, as one `reorder` op, incidental if anything else
 *   was recorded with it
 */
export type ChangeKind =
  | "restyle"
  | "movement"
  | "binding"
  | "alignment"
  | "anchor"
  | "grouping"
  | "reorder";

export interface ElementsChange {
  /** each element the change touched, as it found it */
  before: GetElement;
  /** each element as the change left it */
  after: GetElement;
  /** the elements the change touched, which were in the scene before and
   * after it */
  ids: readonly string[];
}

export type ElementChangeRecorder = (change: ElementsChange) => LogOperation[];

/** Properties that are `restyle`. */
const RESTYLE_PROPS = [
  "strokeColor",
  "backgroundColor",
  "fillStyle",
  "strokeWidth",
  "strokeStyle",
  "roughness",
  "opacity",
] as const;

const MOVEMENT_PROPS = ["x", "y", "width", "height", "angle", "points"];

const CLAIMS: Record<ChangeKind, readonly string[]> = {
  restyle: RESTYLE_PROPS,
  movement: MOVEMENT_PROPS,
  binding: ["startBinding", "endBinding"],
  alignment: ["alignments", "gapAlignments"],
  anchor: ["alignmentLocked"],
  grouping: ["groupIds"],
  reorder: ["index"],
};

/**
 * Store bookkeeping, never a change. `boundElements` is derived from the
 * arrows' bindings and the labels' `containerId`, which replay rebuilds it
 * from (`syncBoundElements`); `shortId` is a name the scene hands out; and
 * `moveMidPointsWithElement` is an option `LinearElementEditor.movePoints`
 * spreads into the element along with its real updates.
 */
const BOOKKEEPING: ReadonlySet<string> = new Set([
  "version",
  "versionNonce",
  "updated",
  "boundElements",
  "shortId",
  "moveMidPointsWithElement",
]);

const alignmentKey = (link: ElementAlignment) =>
  `${link.elementId}:${link.axis}:${link.selfEdge}:${link.otherEdge}`;
const gapAlignmentKey = (link: ElementGapAlignment) =>
  `${link.axis}:${link.ids.join("|")}`;

/** Order-insensitive: the store diffs the link fields by reference, so an
 * equal array rebuilt is no change. */
const sameLinks = <T>(
  a: readonly T[] | undefined,
  b: readonly T[] | undefined,
  key: (link: T) => string,
) => {
  const keys = new Set((a ?? []).map(key));
  return (a ?? []).length === (b ?? []).length && (b ?? []).every((l) => keys.has(key(l)));
};

const sameValue = (key: string, a: unknown, b: unknown): boolean => {
  if (a === b) {
    return true;
  }
  if (key === "alignments") {
    return sameLinks(
      a as readonly ElementAlignment[] | undefined,
      b as readonly ElementAlignment[] | undefined,
      alignmentKey,
    );
  }
  if (key === "gapAlignments") {
    return sameLinks(
      a as readonly ElementGapAlignment[] | undefined,
      b as readonly ElementGapAlignment[] | undefined,
      gapAlignmentKey,
    );
  }
  return (
    typeof a === "object" &&
    typeof b === "object" &&
    JSON.stringify(a) === JSON.stringify(b)
  );
};

/**
 * The properties `before` and `after` differ in, bookkeeping aside — and a
 * fitted label's layout, which is derived from the size its author picked
 * and its container: `fontSize` unless that size changed, the wrapped `text`
 * unless the text did.
 */
const changedKeys = (
  before: ExcalidrawElement,
  after: ExcalidrawElement,
): Set<string> => {
  const keys = new Set<string>();
  const a = before as unknown as LogPropertyMap;
  const b = after as unknown as LogPropertyMap;
  for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (!BOOKKEEPING.has(key) && !sameValue(key, a[key], b[key])) {
      keys.add(key);
    }
  }
  // not where the text is bound or freed, on one side of which they are a
  // plain text's own
  if (isFittedLabel(before) && isFittedLabel(after)) {
    if (!keys.has("baseFontSizeVC")) {
      keys.delete("fontSize");
    }
    if (!keys.has("originalText")) {
      keys.delete("text");
    }
  }
  return keys;
};

/** `was` and `now`'s values of `keys`, as a `raw` op. */
const rawOp = (
  was: ExcalidrawElement,
  now: ExcalidrawElement,
  keys: readonly string[],
): LogOperation => {
  const values = (el: ExcalidrawElement) =>
    Object.fromEntries(
      keys.map((key) => [key, (el as unknown as LogPropertyMap)[key]]),
    );
  return {
    kind: "raw",
    entry: {
      id: rawEntryId(),
      type: "update",
      elementId: now.id,
      elementType: now.type,
      before: values(was),
      after: values(now),
    },
  };
};

/**
 * A `raw` op for each element, of what it changed besides `claimed` — for a
 * change whose own ops are recorded some other way, and which may also have
 * written things they don't hold.
 */
export const residueOps =
  (claimed: readonly string[]): ElementChangeRecorder =>
  ({ before, after, ids }) =>
    ids.flatMap((id): LogOperation[] => {
      const was = before(id);
      const now = after(id);
      const rest = was && now
        ? [...changedKeys(was, now)].filter((key) => !claimed.includes(key))
        : [];
      return was && now && rest.length > 0 ? [rawOp(was, now, rest)] : [];
    });

/**
 * What a drag, resize or rotation can write besides what its ops hold
 * (`buildMovementOps`): frame membership, a group left by dragging out of
 * a frame, an elbow arrow's routing, an image's flip.
 */
export const gestureResidueOps = residueOps([
  ...MOVEMENT_PROPS,
  "startBinding",
  "endBinding",
  // a text's layout, which a resize records, or a fitted label's, derived
  "text",
  "fontSize",
  "baseFontSizeVC",
  "autoResize",
]);

const alignmentOps = (
  pairs: readonly (readonly [ExcalidrawElement, ExcalidrawElement])[],
): LogOperation[] =>
  (["alignments", "gapAlignments"] as const).flatMap((field) => {
    const before: Record<string, readonly any[]> = {};
    const after: Record<string, readonly any[]> = {};
    let added = 0;
    let removed = 0;
    for (const [was, now] of pairs) {
      // the change may have written only the other field
      if (sameValue(field, was[field], now[field])) {
        continue;
      }
      const b = was[field] ?? [];
      const a = now[field] ?? [];
      before[now.id] = b;
      after[now.id] = a;
      added += a.length > b.length ? 1 : 0;
      removed += a.length < b.length ? 1 : 0;
    }
    const elementIds = Object.keys(after);
    if (elementIds.length === 0) {
      return [];
    }
    const action = removed > added ? "unlock" : "lock";
    return [
      field === "alignments"
        ? {
            kind: "alignment",
            action,
            elementIds,
            field,
            before: before as Record<string, readonly ElementAlignment[]>,
            after: after as Record<string, readonly ElementAlignment[]>,
          }
        : {
            kind: "alignment",
            action,
            elementIds,
            field,
            before: before as Record<string, readonly ElementGapAlignment[]>,
            after: after as Record<string, readonly ElementGapAlignment[]>,
          },
    ];
  });

const groupingOps = (
  pairs: readonly (readonly [ExcalidrawElement, ExcalidrawElement])[],
): LogOperation[] => {
  const gained = new Map<string, ExcalidrawElement[]>();
  const lost = new Map<string, ExcalidrawElement[]>();
  const note = (
    into: Map<string, ExcalidrawElement[]>,
    groupIds: readonly string[],
    without: readonly string[],
    el: ExcalidrawElement,
  ) => {
    for (const gid of groupIds) {
      if (!without.includes(gid)) {
        into.set(gid, [...(into.get(gid) ?? []), el]);
      }
    }
  };
  for (const [was, now] of pairs) {
    note(gained, now.groupIds, was.groupIds, now);
    note(lost, was.groupIds, now.groupIds, was);
  }
  return [
    ...[...gained].map(
      ([gid, members]): LogOperation => ({
        kind: "group",
        group: groupNodeOf(gid, members),
        parentGroupId: parentGroupOf(gid, members),
      }),
    ),
    ...[...lost].map(
      ([gid, members]): LogOperation => ({
        kind: "ungroup",
        group: groupNodeOf(gid, members),
        parentGroupId: parentGroupOf(gid, members),
      }),
    ),
  ];
};

/**
 * The ops for a change that makes the given kinds of change. Whatever else
 * it wrote is recorded as `raw`, one op per element.
 */
export const elementChangeOps =
  (...kinds: ChangeKind[]): ElementChangeRecorder =>
  ({ before, after, ids }) => {
    const claimed = new Set(kinds.flatMap((kind) => CLAIMS[kind]));
    const changed = new Map<
      string,
      { was: ExcalidrawElement; now: ExcalidrawElement; keys: Set<string> }
    >();
    for (const id of ids) {
      const was = before(id);
      const now = after(id);
      const keys = was && now ? changedKeys(was, now) : null;
      if (was && now && keys?.size) {
        changed.set(id, { was, now, keys });
      }
    }
    const pairsChanging = (kind: ChangeKind) =>
      [...changed.values()]
        .filter(({ keys }) => CLAIMS[kind].some((key) => keys.has(key)))
        .map(({ was, now }) => [was, now] as const);
    const has = (kind: ChangeKind) => kinds.includes(kind);

    const ops: LogOperation[] = [];
    if (has("grouping")) {
      ops.push(...groupingOps(pairsChanging("grouping")));
    }
    if (has("alignment")) {
      ops.push(...alignmentOps(pairsChanging("alignment")));
    }
    for (const { was, now, keys } of changed.values()) {
      const binding = has("binding")
        ? bindingOp(was, now, has("movement"))
        : null;
      // a binding change holds the points it moved
      if (binding) {
        ops.push(binding);
      } else if (
        has("movement") &&
        MOVEMENT_PROPS.some((key) => keys.has(key))
      ) {
        const op = movementOp(was, now);
        if (op) {
          ops.push(op);
        }
      }
      if (has("anchor") && keys.has("alignmentLocked")) {
        ops.push({
          kind: "alignment-anchor",
          elementId: now.id,
          elementType: now.type,
          anchored: !!now.alignmentLocked,
        });
      }
      const styleChanges: StyleChange[] = has("restyle")
        ? RESTYLE_PROPS.filter((prop) => keys.has(prop)).map((property) => ({
            property,
            from: was[property],
            to: now[property],
          }))
        : [];
      if (styleChanges.length > 0) {
        ops.push({
          kind: "restyle",
          elementId: now.id,
          elementType: now.type,
          changes: styleChanges,
        });
      }
      const rest = [...keys].filter((key) => !claimed.has(key));
      if (rest.length > 0) {
        ops.push(rawOp(was, now, rest));
      }
    }
    // last, so it replays after whatever it rode along with
    const reordered = has("reorder") ? pairsChanging("reorder") : [];
    if (reordered.length > 0) {
      ops.push({
        kind: "reorder",
        elementIds: reordered.map(([, now]) => now.id),
        from: Object.fromEntries(
          reordered.map(([was, now]) => [now.id, was.index as FractionalIndex | null]),
        ),
        to: Object.fromEntries(
          reordered.map(([, now]) => [now.id, now.index as FractionalIndex | null]),
        ),
        incidental: ops.length > 0,
      });
    }
    return ops;
  };

/** The change to each element in `before` that `after` has, live, at another
 * version. */
export const changedSince = (
  before: ReadonlyMap<string, ExcalidrawElement>,
  after: GetElement,
): ElementsChange => ({
  before: (id) => before.get(id),
  after,
  ids: [...before].flatMap(([id, was]) => {
    const now = after(id);
    return now && !was.isDeleted && !now.isDeleted && now.version !== was.version
      ? [id]
      : [];
  }),
});

/**
 * Record a change from `before` to `after` made by code that makes the
 * kinds of change `build` records. `before` is every element as the change
 * found it, as copies where the change may mutate them in place.
 *
 * The ops are built once the change commits, from the elements as
 * committed — which is where the scene's own clean-up has written, such as
 * the stacking order's fractional indices. A change that writes nothing
 * records nothing, since it makes no increment and the next one would take
 * its ops.
 */
export const recordElementChanges = (
  recorder: VersionLogRecorder,
  before: ReadonlyMap<string, ExcalidrawElement>,
  after: readonly ExcalidrawElement[],
  build: ElementChangeRecorder,
): void => {
  const afterMap = new Map(after.map((el) => [el.id, el]));
  const ids = after
    .filter((el) => {
      const was = before.get(el.id);
      return (
        !!was && !was.isDeleted && !el.isDeleted && was.version !== el.version
      );
    })
    .map((el) => el.id);
  const getBefore = (id: string) => before.get(id);
  if (
    ids.length === 0 ||
    build({ before: getBefore, after: (id) => afterMap.get(id), ids })
      .length === 0
  ) {
    return;
  }
  recorder.recordDeferred((committed) => ({
    ops: build({ before: getBefore, after: committed, ids }),
  }));
};
