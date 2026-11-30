import { Emitter } from "@excalidraw/common";

import type { DurableIncrement } from "@excalidraw/element";
import type { ExcalidrawElement } from "@excalidraw/element/types";

import { replayActiveOps } from "../versionLog/replay";
import { VersionLog } from "../versionLog/VersionLog";

type Patch = Record<string, unknown>;

const box = (id: string, x: number, extra: Patch = {}) =>
  ({
    id,
    type: "rectangle",
    x,
    y: 0,
    width: 100,
    height: 50,
    angle: 0,
    version: 1,
    isDeleted: false,
    groupIds: [],
    boundElements: null,
    ...extra,
  } as unknown as ExcalidrawElement);

const linkTo = (elementId: string) => ({
  alignments: [{ elementId, axis: "x", selfEdge: "min", otherEdge: "min" }],
});

/** A log over a scene whose gestures are written out as patches. */
const setup = (...elements: ExcalidrawElement[]) => {
  const scene = new Map(elements.map((el) => [el.id, el]));
  const emitter = new Emitter<[DurableIncrement]>();
  const log = new VersionLog();
  let selected: string[] = [];
  let seq = 0;
  log.subscribe(emitter, {
    getElement: (id) => scene.get(id),
    getAllElements: () => scene.values(),
    getSelectedElementIds: () => new Set(selected),
  });

  /** change the scene without the log seeing it, as a replay does */
  const place = (id: string, patch: Patch) => {
    scene.set(id, { ...scene.get(id)!, ...patch } as ExcalidrawElement);
  };
  const gesture = (selection: string[], patches: Record<string, Patch>) => {
    selected = selection;
    const updated: Record<string, { deleted: Patch; inserted: Patch }> = {};
    const changed: Record<string, ExcalidrawElement> = {};
    for (const [id, patch] of Object.entries(patches)) {
      const was = scene.get(id)! as unknown as Patch;
      const inserted: Patch = { ...patch, version: Number(was.version) + 1 };
      const deleted: Patch = {};
      for (const key of Object.keys(inserted)) {
        deleted[key] = was[key];
      }
      updated[id] = { deleted, inserted };
      place(id, inserted);
      changed[id] = scene.get(id)!;
    }
    emitter.trigger({
      delta: {
        id: `delta-${seq++}`,
        elements: { added: {}, removed: {}, updated },
      },
      change: { elements: changed },
    } as unknown as DurableIncrement);
  };
  return { log, gesture, place };
};

describe("combining consecutive moves in the version log", () => {
  it("folds a move into the move of the same element before it", () => {
    const { log, gesture } = setup(box("A", 0));
    gesture(["A"], { A: { x: 10 } });
    const first = log.getMoments()[0].id;
    gesture(["A"], { A: { x: 25, y: 5 } });

    const moments = log.getMoments();
    expect(moments).toHaveLength(1);
    expect(moments[0].id).toBe(first);
    expect(log.getCurrentMomentId()).toBe(first);
    expect(moments[0].operations).toMatchObject([
      {
        kind: "move",
        elementId: "A",
        from: { x: 0, y: 0 },
        to: { x: 25, y: 5 },
      },
    ]);
    const [op] = moments[0].operations as any[];
    expect(op.dx).toBeCloseTo(25);
    expect(op.dy).toBeCloseTo(5);
  });

  it("combines the followers, including one only the first move carried", () => {
    const { log, gesture } = setup(
      box("A", 0, {
        alignments: [
          ...linkTo("B").alignments,
          ...linkTo("C").alignments.map((link) => ({ ...link, axis: "y" })),
        ],
      }),
      box("B", 0, linkTo("A")),
      box("C", 300, {
        alignments: [
          { elementId: "A", axis: "y", selfEdge: "min", otherEdge: "min" },
        ],
      }),
    );
    gesture(["A"], { A: { x: 10, y: 7 }, B: { x: 10 }, C: { y: 7 } });
    gesture(["A"], { A: { x: 30 }, B: { x: 30 } });

    const [op, ...rest] = log.getMoments()[0].operations as any[];
    expect(log.getMoments()).toHaveLength(1);
    expect(rest).toEqual([]);
    expect(op).toMatchObject({ kind: "move", to: { x: 30, y: 7 } });
    const followers = Object.fromEntries(
      op.consequentOps.map((c: any) => [c.elementId, c]),
    );
    expect(followers.B).toMatchObject({
      kind: "move",
      from: { x: 0, y: 0 },
      to: { x: 30, y: 0 },
    });
    expect(followers.C).toMatchObject({
      kind: "move",
      from: { x: 300, y: 0 },
      to: { x: 300, y: 7 },
    });
    expect(followers.C.consequenceReason).toEqual({
      kind: "alignment",
      axis: "y",
    });
  });

  it("combines moves of one group", () => {
    const grouped = { groupIds: ["g"] };
    const { log, gesture } = setup(box("A", 0, grouped), box("B", 200, grouped));
    gesture(["A", "B"], { A: { x: 10 }, B: { x: 210 } });
    gesture(["A", "B"], { A: { x: 40 }, B: { x: 240 } });

    expect(log.getMoments()).toHaveLength(1);
    expect(log.getMoments()[0].operations).toMatchObject([
      {
        kind: "move-group",
        groupId: "g",
        fromPositions: { A: { x: 0, y: 0 }, B: { x: 200, y: 0 } },
        toPositions: { A: { x: 40, y: 0 }, B: { x: 240, y: 0 } },
      },
    ]);
  });

  it("keeps moves with another change between them apart", () => {
    const { log, gesture } = setup(box("A", 0), box("B", 200));
    gesture(["A"], { A: { x: 10 } });
    gesture(["B"], { B: { x: 210 } });
    gesture(["A"], { A: { x: 20 } });
    gesture(["A"], { A: { strokeColor: "red" } });
    gesture(["A"], { A: { x: 30 } });
    expect(log.getMoments()).toHaveLength(5);
  });

  it("keeps a resize apart from a move", () => {
    const { log, gesture } = setup(box("A", 0));
    gesture(["A"], { A: { x: 10 } });
    gesture(["A"], { A: { width: 120 } });
    gesture(["A"], { A: { width: 140 } });
    expect(log.getMoments()).toHaveLength(3);
  });

  it("doesn't combine with a skipped move", () => {
    const { log, gesture, place } = setup(box("A", 0));
    gesture(["A"], { A: { x: 10 } });
    log.undo();
    place("A", { x: 0 });
    gesture(["A"], { A: { x: 50 } });
    expect(log.getMoments()).toHaveLength(2);
  });

  it("doesn't combine when a replay moved the element in between", () => {
    const { log, gesture, place } = setup(box("A", 0));
    gesture(["A"], { A: { x: 10 } });
    place("A", { x: 100 });
    gesture(["A"], { A: { x: 130 } });
    expect(log.getMoments()).toHaveLength(2);
  });

  it("doesn't combine when a replay moved a follower in between", () => {
    const { log, gesture, place } = setup(
      box("A", 0, linkTo("B")),
      box("B", 0, linkTo("A")),
    );
    gesture(["A"], { A: { x: 10 }, B: { x: 10 } });
    place("B", { x: 90 });
    gesture(["A"], { A: { x: 30 }, B: { x: 110 } });
    expect(log.getMoments()).toHaveLength(2);
  });

  describe("undo and redo", () => {
    const threeDrags = () => {
      const test = setup(box("A", 0));
      for (const x of [10, 20, 30]) {
        test.gesture(["A"], { A: { x } });
      }
      return test;
    };
    /** where the log's one move leaves A, or null with the moment skipped */
    const end = (log: VersionLog) => {
      const [moment, ...rest] = log.getMoments();
      expect(rest).toEqual([]);
      return log.getInactiveMomentIds().has(moment.id)
        ? null
        : (moment.operations[0] as any).to.x;
    };

    it("steps back through the combined moves, then skips the moment", () => {
      const { log } = threeDrags();
      const ends = [end(log)];
      const kinds = [];
      for (let i = 0; i < 3; i++) {
        kinds.push(log.undo()?.kind);
        ends.push(end(log));
      }
      expect(ends).toEqual([30, 20, 10, null]);
      expect(kinds).toEqual(["step", "step", "moment"]);
      expect(log.undo()).toBe(null);

      const redone = [];
      while (log.redo()) {
        redone.push(end(log));
      }
      expect(redone).toEqual([10, 20, 30]);
    });

    it("steps back again after a redo", () => {
      const { log } = threeDrags();
      log.undo();
      log.undo();
      log.redo();
      expect(end(log)).toBe(20);
      log.undo();
      expect(end(log)).toBe(10);
      log.redo();
      log.redo();
      expect(end(log)).toBe(30);
      expect(log.redo()).toBe(null);
    });

    it("discards undone steps on the next move, which combines as usual", () => {
      const { log, gesture, place } = threeDrags();
      log.undo();
      place("A", { x: 20 });
      gesture(["A"], { A: { x: 27 } });
      expect(end(log)).toBe(27);
      expect(log.getRedoTarget()).toBe(null);
      log.undo();
      expect(end(log)).toBe(20);
    });

    it("skips the whole run when the moment is toggled, keeping its steps", () => {
      const { log } = threeDrags();
      const { id } = log.getMoments()[0];
      log.undo();
      log.toggleMomentActive(id);
      expect(end(log)).toBe(null);
      expect(log.getRedoTarget()).toBe(null);
      log.toggleMomentActive(id);
      expect(end(log)).toBe(20);
      log.redo();
      expect(end(log)).toBe(30);
    });

    it("reaches the steps of a moment under an undone one", () => {
      const { log, gesture } = threeDrags();
      gesture(["A"], { A: { strokeColor: "red" } });
      expect(log.undo()?.kind).toBe("moment");
      expect(log.undo()?.kind).toBe("step");
      expect(log.redo()?.kind).toBe("step");
      expect(log.redo()?.kind).toBe("moment");
      expect(log.redo()).toBe(null);
    });

    it("stamps a follower only the undone step carried, so it goes back", () => {
      const { log, gesture } = setup(
        box("A", 0, {
          alignments: [
            { elementId: "C", axis: "y", selfEdge: "min", otherEdge: "min" },
          ],
        }),
        box("C", 300, {
          alignments: [
            { elementId: "A", axis: "y", selfEdge: "min", otherEdge: "min" },
          ],
        }),
      );
      gesture(["A"], { A: { x: 10 } });
      gesture(["A"], { A: { y: 7 }, C: { y: 7 } });
      expect(log.getMoments()).toHaveLength(1);
      log.undo();

      const snapshot = replayActiveOps(log)!.snapshot;
      expect(snapshot.get("A")).toMatchObject({ x: 10, y: 0 });
      expect(snapshot.get("C")).toMatchObject({ x: 300, y: 0 });
      // the store adopts an element only over the version it has, which the
      // step left at 2
      expect(snapshot.get("C")!.version).toBeGreaterThan(2);
    });
  });

  it("keeps a move that takes the last one back exactly", () => {
    const { log, gesture } = setup(box("A", 0));
    gesture(["A"], { A: { x: 10 } });
    gesture(["A"], { A: { x: 0 } });
    expect(log.getMoments()).toHaveLength(2);
  });
});
