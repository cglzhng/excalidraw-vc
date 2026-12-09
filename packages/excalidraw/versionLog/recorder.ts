/**
 * Where the code that changes the scene says what it did.
 *
 * The log doesn't work out what happened from the store's deltas: each
 * change records its own `LogOperation`s here as it makes them, and the
 * next durable increment takes them as its Moment (`VersionLog.ingest`).
 * One-shot changes — an action, a badge click — record their ops as they
 * go. A gesture records a *deferred* recording instead: what it knows (the
 * elements it moved, as they were when it began) and a function that
 * builds its ops from them and the elements as committed. Building at the
 * commit rather than when the gesture ends catches whatever the gesture's
 * own clean-up does after it, and lets a run of key presses that the store
 * commits as one change be recorded as one.
 *
 * A hook records only what it changed. A change that writes nothing makes
 * no increment, so an op for it would wait for the next one and be read as
 * part of it; `VersionLog` drops ops naming nothing the increment changed,
 * but a hook should not record them in the first place.
 */

import type { ExcalidrawElement } from "@excalidraw/element/types";

import type { LogOperation } from "./types";

export type GetElement = (id: string) => ExcalidrawElement | undefined;

/** What a recording adds to the Moment its increment becomes. */
export interface Recorded {
  ops: LogOperation[];
  /** see `LogMoment.coupled` */
  coupled?: readonly string[];
}

type Deferred = {
  key?: string;
  build: (committed: GetElement) => Recorded;
};

export class VersionLogRecorder {
  private pending: (LogOperation | Deferred)[] = [];

  public record(...ops: LogOperation[]): void {
    this.pending.push(...ops);
  }

  /**
   * Record ops to be built once the change commits, from the elements as
   * committed. A `key` already pending is not recorded again: a gesture
   * that commits as one change across several events (a run of arrow-key
   * nudges) records once, on its first event.
   */
  public recordDeferred(
    build: (committed: GetElement) => Recorded,
    key?: string,
  ): void {
    if (key == null || !this.isPending(key)) {
      this.pending.push({ key, build });
    }
  }

  public isPending(key: string): boolean {
    return this.pending.some((r) => "build" in r && r.key === key);
  }

  /** Everything recorded since the last call, built against `committed`,
   * which the caller takes over. */
  public flush(committed: GetElement): Required<Recorded> {
    const pending = this.pending;
    this.pending = [];
    const ops: LogOperation[] = [];
    const coupled = new Set<string>();
    for (const recording of pending) {
      if (!("build" in recording)) {
        ops.push(recording);
        continue;
      }
      const built = recording.build(committed);
      ops.push(...built.ops);
      built.coupled?.forEach((id) => coupled.add(id));
    }
    return { ops, coupled: [...coupled] };
  }

  public clear(): void {
    this.pending = [];
  }
}
