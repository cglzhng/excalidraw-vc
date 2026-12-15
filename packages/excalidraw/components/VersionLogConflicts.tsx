/**
 * The conflict-resolution bar, floating over the top of the canvas pane.
 *
 * Shown while a toggle has left later ops without a referent (see
 * `AppState.versionLogResolution`). The stand-ins themselves are picked
 * on the canvas; the bar says which element went missing, and
 * holds a switch per missing referent — Show before (the canvas as
 * Cancel would leave it), Skip, Leave dangling (offered where the missing
 * element had alignments), or Reassign, the only one in which the canvas
 * takes a pick — plus Cancel and Apply, which waits for every Reassign to
 * have its stand-in.
 * With several missing referents, one chip each switches which one the
 * canvas is picking for.
 */

import clsx from "clsx";
import React from "react";

import { useApp } from "./App";
import { useShortIdOf } from "./VersionLogMomentCard";
import { useUIAppState } from "../context/ui-appState";
import {
  canApplyResolution,
  canLeaveDangling,
  getActiveConflict,
  getConflictMode,
  isViewAtTop,
} from "../versionLog/conflictPicking";
import { isDanglingAlignment } from "../versionLog/brokenAlignments";
import { describeDroppedAlignment } from "../versionLog/placement";
import type {
  ConflictMode,
  ResolutionSession,
} from "../versionLog/conflictPicking";
import { summarizeAlignmentOp } from "../versionLog/types";
import type { LogMoment, PendingConflict } from "../versionLog/types";

import "./VersionLogConflicts.scss";

const MODES: readonly { mode: ConflictMode; label: string; title: string }[] =
  [
    {
      mode: "before",
      label: "Show before",
      title: "The canvas as it was before this change; Apply keeps it",
    },
    {
      mode: "skip",
      label: "Skip",
      title: "Drop the moments that depend on the missing element",
    },
    {
      mode: "dangle",
      label: "Leave dangling",
      title:
        "Skip those moments but keep their alignments to the missing element, drawn as broken until released",
    },
    {
      mode: "reassign",
      label: "Reassign",
      title: "Pick an element on the canvas to take those moments",
    },
  ];

/** The switch for a skipped Moment that can be taken back on top instead
 * (`versionLog/inverse.ts`). */
const INVERSE_MODES: readonly {
  mode: "before" | "replay" | "keep";
  label: string;
  title: string;
}[] = [
  {
    mode: "before",
    label: "Show before",
    title: "The canvas as it was before this change; Apply keeps it",
  },
  {
    mode: "replay",
    label: "Replay without it",
    title: "Replay the later moments as though this change never happened",
  },
  {
    mode: "keep",
    label: "Keep positions",
    title:
      "Leave everything where the later moments put it, and take this change back on top",
  },
];

export const VersionLogConflicts: React.FC = () => {
  const app = useApp();
  const session = useUIAppState().versionLogResolution;
  const shortIdOf = useShortIdOf();
  const nameOf = (id: string) => shortIdOf(id) ?? truncateId(id);

  if (session == null) {
    return null;
  }
  const conflict = getActiveConflict(session);
  const referentName = (c: PendingConflict) =>
    c.referentKind === "group"
      ? `group ${truncateId(c.referentId)}`
      : shortIdOf(c.referentId) ?? c.elementType ?? "element";
  // about the scene these decisions produce, which Show before isn't
  const warnings = session.showingBefore
    ? []
    : replayWarnings(session.replayIssues, nameOf);

  return (
    <div className="VersionLogConflicts">
      <div className="VersionLogConflicts__island">
        {session.conflicts.length > 1 && (
          <div className="VersionLogConflicts__chips">
            {session.conflicts.map((c) => {
              const standIn = session.decisions[c.referentId] ?? null;
              return (
                <button
                  key={c.referentId}
                  type="button"
                  className={clsx("VersionLogConflicts__chip", {
                    "VersionLogConflicts__chip--active":
                      c.referentId === session.activeReferentId,
                  })}
                  onClick={() => app.setActiveVersionLogConflict(c.referentId)}
                >
                  {referentName(c)}
                  <span className="VersionLogConflicts__chipState">
                    {standIn
                    ? `→ ${nameOf(standIn)}`
                    : session.reassigning[c.referentId]
                    ? "→ ?"
                    : session.dangling[c.referentId]
                    ? "dangling"
                    : "skipped"}
                  </span>
                </button>
              );
            })}
          </div>
        )}
        {conflict && (
          <div className="VersionLogConflicts__help">
            {helpText(referentName(conflict), canLeaveDangling(conflict))}
          </div>
        )}
        {session.inverse && (
          <div className="VersionLogConflicts__help">
            {inverseHelpText(describeUndone(session.inverse.moment, nameOf))}
          </div>
        )}
        {warnings.map((warning) => (
          <div key={warning} className="VersionLogConflicts__warning">
            {warning}
          </div>
        ))}
        {conflict && (
          <div className="VersionLogConflicts__buttons">
            {MODES.filter(
              ({ mode }) => mode !== "dangle" || canLeaveDangling(conflict),
            ).map(({ mode, label, title }) => {
              const chosen = getConflictMode(session, conflict.referentId);
              return (
                <button
                  key={mode}
                  type="button"
                  className={clsx("VersionLogConflicts__button", {
                    "VersionLogConflicts__button--chosen": chosen === mode,
                  })}
                  aria-pressed={chosen === mode}
                  // open even with no candidates: hovering an element in
                  // Reassign is what says why it can't stand in
                  onClick={() => app.setVersionLogConflictMode(mode)}
                  title={title}
                >
                  {label}
                </button>
              );
            })}
          </div>
        )}
        {session.inverse && (
          <div className="VersionLogConflicts__buttons">
            {INVERSE_MODES.map(({ mode, label, title }) => {
              const chosen = session.showingBefore
                ? "before"
                : session.inverse!.keep
                ? "keep"
                : "replay";
              return (
                <button
                  key={mode}
                  type="button"
                  className={clsx("VersionLogConflicts__button", {
                    "VersionLogConflicts__button--chosen": chosen === mode,
                  })}
                  aria-pressed={chosen === mode}
                  onClick={() =>
                    mode === "before"
                      ? app.setVersionLogConflictMode("before")
                      : app.setVersionLogInverse(mode === "keep")
                  }
                  title={title}
                >
                  {label}
                </button>
              );
            })}
          </div>
        )}
        <div className="VersionLogConflicts__buttons">
          <button
            type="button"
            className="VersionLogConflicts__button"
            onClick={app.cancelVersionLogResolution}
            title="Keep the change you were undoing (Esc)"
          >
            Cancel
          </button>
          <button
            type="button"
            className="VersionLogConflicts__button VersionLogConflicts__button--primary"
            onClick={app.applyVersionLogResolution}
            disabled={!canApplyResolution(session)}
            title={
              canApplyResolution(session)
                ? "Apply these choices (Enter)"
                : !isViewAtTop(session)
                ? "Jump back to the newest moment to apply"
                : "Pick an element on the canvas to reassign to first"
            }
          >
            Apply
          </button>
        </div>
      </div>
    </div>
  );
};

/**
 * A red tint and border over the whole canvas pane while a session is
 * open — the canvas is showing choices not yet made, and won't take an
 * edit until they are. Over the canvases but under the UI layer, so the
 * toolbar, the bar and the sidebar stay untinted.
 */
export const VersionLogConflictFrame: React.FC<{
  style?: React.CSSProperties;
}> = ({ style }) => {
  const session = useUIAppState().versionLogResolution;
  return session ? (
    <div className="VersionLogConflicts__frame" style={style} />
  ) : null;
};

/**
 * What went missing and what can be done about it — the same whatever
 * the switch says; the switch and the canvas show the rest.
 */
const helpText = (missing: string, aligned: boolean): string =>
  `${missing} is missing. Moments that depend on ${missing} could not be applied.\nYou can choose to skip them${
    aligned ? `, leave their alignments to ${missing} dangling,` : ""
  } or re-assign those moments to another element.`;

/** What skipping it changes and what can be done about it, for a Moment
 * that can be taken back on top instead. */
const inverseHelpText = (undone: string): string =>
  `Later moments depend on ${undone}, so without it they leave elements somewhere else.\nYou can replay them without it, or keep everything where it is and take it back on top.`;

/**
 * What the Moment `inverse` takes back did, named from its own ops: each
 * inverse holds the opposite of the op it takes back.
 */
const describeUndone = (
  inverse: LogMoment,
  nameOf: (id: string) => string,
): string => {
  const [op] = inverse.operations;
  if (op?.kind === "alignment-anchor") {
    return op.anchored
      ? `releasing the anchor on ${nameOf(op.elementId)}`
      : `anchoring ${nameOf(op.elementId)}`;
  }
  const summary = op && summarizeAlignmentOp(op);
  if (!op || op.kind !== "alignment" || !summary) {
    return "this change";
  }
  const what =
    summary.kind === "gap"
      ? `the equal spacing of ${summary.ids.map(nameOf).join(", ")}`
      : `the ${summary.kind === "centering" ? "centering" : "alignment"} of ${nameOf(
          summary.a,
        )} and ${nameOf(summary.b)}`;
  return op.action === "unlock" ? what : `releasing ${what}`;
};

/** What the replay under these decisions couldn't keep, one line each. An
 * alignment dropped the same way by several ops is said once. */
const replayWarnings = (
  { broken, dropped }: ResolutionSession["replayIssues"],
  nameOf: (id: string) => string,
): string[] => {
  const lines = new Set(
    dropped.map((d) => describeDroppedAlignment(d, nameOf, "applied")),
  );
  const dangling = broken.filter(isDanglingAlignment).length;
  const drifted = broken.length - dangling;
  if (drifted > 0) {
    lines.add(
      drifted === 1
        ? "1 alignment no longer holds after later Moments."
        : `${drifted} alignments no longer hold after later Moments.`,
    );
  }
  if (dangling > 0) {
    lines.add(
      dangling === 1
        ? "1 alignment is left dangling."
        : `${dangling} alignments are left dangling.`,
    );
  }
  return Array.from(lines);
};

const truncateId = (id: string): string =>
  id.length <= 10 ? id : `${id.slice(0, 8)}…`;

