# Hook-based version log

The log today watches the store's durable increments and *reconstructs*
what the user did from the deltas (`classify.ts`): which element was the
driver, which ones followed and why, whether a font-size change was a
resize, which link changes were phantom. Some of what replay now needs is
not in the deltas at all — what an anchor held still, the path a follower
was reached by. The code that made the change knew all of it.

This plan replaces classification with **recording at the source**: the
code that changes the scene says what it did, as `LogOperation`s.

## Decisions

- **Hooks only.** `classify.ts` is deleted; nothing infers ops from deltas.
- **Except elements coming and going.** A `create` or `delete` op is the
  element's values and nothing more, which is exactly what the increment
  lists as added and removed, so those are read off the increment
  (`lifecycleOps` in `VersionLog.ts`) rather than hooked at the dozen-plus
  places elements are drawn, pasted, duplicated, inserted or deleted.
  Creates go before the recorded ops, deletes after.
- **The store increment stays the commit point.** It still gives the
  Moment its id, its timing and its `delta`, and the baseline is still
  captured from it. What changes is where `operations` come from.
- **An increment no hook described is warned about and dropped.** It gets
  no Moment. Its change is therefore erased by the next replay — recorded
  in `limitations.md`. The development warning names the changed element
  ids and properties, so missing hooks surface as they are hit.
- **Recorded ops with no increment are discarded** (a gesture that changed
  nothing).
- **`LogOperation` keeps its shape.** Replay, `applyOps`, remap,
  dependency analysis and the panel keep working; ops are enriched where
  the hooks know more (below).
- **Big bang**, on a branch. The log is broken until enough hooks exist.

## The recorder

`versionLog/recorder.ts`, owned by `App`, reachable from actions through
the `ActionManager`'s app reference.

- `record(...ops)` — append to the pending list. Used by one-shot changes
  (an action, a badge click).
- `recordDeferred(build, key?)` — a function building the ops from the
  elements as committed, called when the increment arrives. Gestures use
  it, so whatever their own clean-up does after pointer-up is in what they
  record; a `key` already pending isn't recorded twice.
- Gestures (drag, resize, rotate, linear edits, drawing) don't record per
  frame. Each frame's work already starts from the elements as they were
  at pointer-down (`pointerDownState.originalElements`) and the solve is
  linear in the gesture, so **the last frame's answer is the gesture's
  answer**. The frame code stashes what it learned (the solve's response,
  followers, clamps, bound arrows moved) on `pointerDownState`; pointer-up
  turns that, plus the originals, into ops and records them.
- `VersionLog` no longer classifies: on a durable increment it takes the
  pending ops (`recorder.flush()`). None → warn and drop. In development it
  also warns when the increment changed an element no recorded op names,
  which catches a hook that records part of what it did.
- To verify early: recording must happen before the store emits. Actions
  run before `syncActionResult` → `updateScene` → the store's commit, so
  they are fine; gesture ends need checking against where pointer-up
  commits.

`packages/element` can't import `versionLog` (the same wall as
`snapping.ts`). Element-side code — `dragSelectedElements`,
`transformElements`, the solver, binding updates — **returns** what it did,
as it already returns clamp blame; recording happens in `packages/excalidraw`.

## What records what

| Op | Source |
|---|---|
| `create`, `delete` | the increment's added / removed elements (not hooked) — but what a deletion does to survivors (bindings, alignments) still needs its hooks |
| `move`, `move-group` | drag pointer-up; arrow-key nudge; `actionAlign`, `actionDistribute`; Stats panel x / y |
| `resize`, `resize-group` | transform pointer-up; Stats panel width / height; flip |
| `rotate`, `rotate-group` | rotation pointer-up; Stats panel angle |
| `restyle` | `actionProperties`, paste styles, font picker, text alignment, element lock |
| `arrow-*` | linear editor and midpoint drags, point delete, binding at create / drag end, elbow re-routing |
| `group`, `ungroup` | `actionGroup` |
| `alignment`, `alignment-anchor` | badge clicks, crosshair, `actionAlignmentLock`, anvil; deletion's `releaseAlignmentsToDeleted` |
| `reorder` | `actionZindex`; binding and grouping record their incidental one |
| `raw` | anything with no semantic op yet, recorded *explicitly* by its hook with the properties it wrote: text edit submit, frame membership, links, crop, … |

Consequences come from the code that caused them, not from a graph walk
afterwards: the drag / resize solve names each follower, and binding
updates name each arrow they re-placed.

## Enrichments

- `ConsequentOp.via` — the element a follower followed (its parent in the
  solve's coupling), alongside `consequenceReason`.
- `LogMoment.coupled` — every element the gesture's alignment component
  reached, moved or not. It answers "was the missing element involved in
  this gesture?", which gives the rewrite-history rule from the anchored-B
  discussion: if a missing element was coupled to a Moment's gesture,
  replay its followers as recorded; otherwise derive them. That replaces
  `promoteOrphanedFollowers` and its coarse test.

## What goes away

`classify.ts` entirely: driver detection, selection-as-driver,
consequence detection, `stripPhantomLinkChanges`, the label font-size fold,
`isResizeGesture`, `TRACKING_PROPS` filtering. `LogMoment.entries` too,
unless something outside classification still reads it (`combineMoves`,
`groupTree`, `placement` and `remap` mention `LogEntry` and need checking).

## What changes

- **`combineMoves.ts`** combines *ops* instead of re-classifying combined
  entries: two moves of the same targets become one with the first's
  `from` and the second's `to`, followers merged by element the same way.
  The current rules for when not to combine carry over.
- **Docs**: `CLAUDE.md`'s version-control section, `terminology.md`,
  `VERSION_CONTROL_PLAN.md`, `limitations.md`.

## Risks

1. **Coverage.** Upstream changes the scene from hundreds of places. A
   missed one is dropped and then erased by replay. The warning is the
   only net.
2. **Before values.** Every hook has to capture the state before it
   writes. Gestures have `originalElements`; actions need to read the
   elements before they return their result.
3. **Async and indirect writes**: text editing, image loading, font
   loading refits, elbow arrow routing, frame membership on drag. Each
   needs checking for whether it reaches the store as a durable increment.
4. **Host writes**: `updateScene({ captureUpdate: IMMEDIATELY })` from the
   embedding app has no hook, so it is dropped.
5. **Upstream divergence.** Hooks sit inside upstream code paths; keep
   them to one call each.

## Order of work

1. Recorder, `VersionLog` ingest from it, warn-and-drop; delete
   `classify.ts`. *Done.*
2. Create and delete, from the increment. *Done.*
3. Drag and nudge, with consequents, `via` and `coupled`. *Done:*
   `buildMovementOps` (`movementOps.ts`), recorded deferred — built at the
   commit from the elements as the gesture found them — by
   `App.recordGesture` (drivers from `PointerDownState.drag.movedElementIds`,
   set by `dragSelectedElements`) and `App.recordNudge` (a run of presses
   commits as one change, so it records once, keyed `"nudge"`). Nudging
   doesn't move hard-aligned partners at all, so it records no followers and
   no `coupled`. A gesture that left its drivers where they were records
   nothing, since it makes no increment and the next one would take its ops.
4. Resize and rotate. *Done:* the same `App.recordGesture` at a transform
   handle's pointer-up, with the selection as drivers (the crop editor's
   handles excepted). `movementOp` tells an arrow's resize (points scaled
   with its extent) from an edit of its points, rotates an arrow as
   `arrow-rotate`, and records a text's `textLayout` on its resize — a
   fitted label's only when its authored size was scaled, and as that size.
   A selected group whose members all took the same map becomes a
   `move-group`, `resize-group` or `rotate-group`. A loose multi-element
   rotation records one `rotate` per element, which replays the angle only,
   not the orbit about the selection's centre — as the classifier did.
5. Restyle actions, z-index, group / ungroup, alignment ops. *Done:* an
   action declares what it records (`Action.versionLog`), and
   `ActionManager.perform` — the one place all three ways of running an
   action meet — snapshots the elements, runs it, and records the result
   unless it is `CaptureUpdateAction.NEVER`. The declaration is a set of
   change kinds (`elementChangeOps` in `elementChangeOps.ts`: `restyle`,
   `movement`, `alignment`, `anchor`, `grouping`, `reorder`), each claiming
   its properties; whatever else the action wrote is kept as `raw`, so an
   action that does more than it declares is still recorded. The badge
   clicks, the crosshair, a dangling alignment's release and the anvil go
   through `App.commitElementChanges`, and the eraser records its release of
   alignments the same way. `restyle` keeps the classifier's seven
   properties; fonts, text alignment, roundness, arrowheads and `locked`
   are `raw` as before. Elements a change adds or removes are left to the
   increment.
6. Arrows: linear editor, binding. *Done:* `bindingOp` (`movementOps.ts`)
   records an arrow whose bindings changed as `arrow-bind` (an end bound,
   freed or moved to another element) or `arrow-move-binding` (an anchor
   slid), holding the points the change moved; `arrowOp` falls back to
   `movementOp` where no binding changed. Gestures build with `arrowOp`, so
   an arrow dragged off what it was bound to records the unbinding; an arrow
   whose binding changed while following isn't absorbed as a consequent.
   `elementChangeOps` gained a `binding` kind, declared by delete (and cut),
   the eraser and the arrow-type change. A drag of a point, a segment, a
   binding's focus point or an arrow's label — whatever sets
   `selectedLinearElement.isDragging` or `draggedFocusPointBinding` — is
   recorded at pointer-up as everything changed since pointer-down
   (`App.recordChangesSince`, against `originalElements`), finalizing
   included; so are a point deleted by double-click and an elbow segment
   deleted by double-click, against copies taken just before. An elbow
   arrow's `fixedSegments` and `start/endIsSpecial` have no op, so they are
   `raw`; an angle changed together with a binding is not recorded.
7. Text, frames, Stats panel, the remaining actions. *Done:*
   - **What a gesture writes besides its ops** — frame membership, a group
     left by dragging out of a frame, an elbow arrow's routing, an image's
     flip — is recorded as `raw` with them (`gestureResidueOps`, from every
     element changed since the gesture began: `changedSince`). The drag,
     resize, rotate and nudge records all carry it; the resize record moved
     after the frame-membership pass it now includes. `App.recordMovement`
     is the shared entry, taking the drivers and the elements as found.
   - **Stats panel**: `recordMovement` from `DragInput`, with the edited
     elements as drivers and its own snapshot as `before`, on pointer-up and
     on a typed value; a font size is `raw`.
   - **Text editing**: everything the session changed, from a snapshot taken
     when it opens, recorded on submit as `raw` (plus `binding`, for the
     arrows an emptied text frees). A text created by the session is in that
     snapshot too, so ingest drops a `raw` op on an element the increment
     added: its `create` already holds where it ended up.
   - **A fitted label's layout is never a change** (`changedKeys`): its
     `fontSize` unless `baseFontSizeVC` changed, its wrapped `text` unless
     `originalText` did — on both sides fitted, since binding or freeing a
     text makes them its own. This replaces the classifier's fold.
   - **Actions**: align and distribute (`movement`), flip (`movement`,
     `binding`), remove-from-frame and wrap-in-frame, bind / unbind / wrap
     text, unwrap (text auto-resize), toggle wrap (`binding`), duplicate
     (points duplicated in the line editor, and `reorder`), toggle polygon.
   - **Crop**: a crop handle's drag, and a double-click that uncrops a side,
     as `raw`.
   - **Links and frame names**: the hyperlink editor, the element-link
     dialog and renaming a frame record their change as `raw`. None of them
     commits, as upstream has it, so the op waits with the change for
     whatever commits next.
   - Not hooked: font-load refits, image initialisation, the elbow re-route
     on clicking a selected elbow arrow, `actionLoadScene`, and host
     `updateScene` calls.
8. `combineMoves` on ops; replace `promoteOrphanedFollowers`; docs; remove
   dead code. *Done:*
   - **Combining** (`combineMoments`, from `ingest`): two Moments whose
     top-level ops move, or resize, the same targets combine op by op — the
     first's start, the second's end, transforms composed, followers merged
     by element (an arrow's that don't add up keep the later one). The old
     rules for when not to carry over: a skipped head or one the replay
     skipped an op of, a start that isn't where the head left everything it
     moved (bindings' followers aside), a result that leaves an element as it
     began, two resizes adding up to a move.
   - **Rewritten history** (`placeRecordedFollowers`, `replay.ts`): when
     anything in a Moment's `coupled` is missing, every follower the
     recording had takes its recorded move and joins the drivers; otherwise
     followers are derived. `alignmentReach` went with the old test.
   - **Dead code**: `classify.ts`, and `groupTree.ts`'s entry-based
     helpers. `LogEntry` stays, as the `raw` op's payload.
