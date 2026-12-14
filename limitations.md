# Known limitations

Ways this fork **behaves** less than fully, with the cause diagnosed where it
is known. These are not bugs waiting to be discovered — they are places we
chose a bounded answer over a general one, or stopped short.

Behaviour only. Cosmetic work, internal cleanups and performance notes are
tracked separately; nothing belongs here unless a user could see the program
do the wrong thing.

Companion to `CLAUDE.md` (how the systems work) and `terminology.md` (what
the words mean). Verify against the code before acting: entries are
point-in-time.

---

## Hard alignment — the constraint solver

Alignment is solved rather than propagated: every link, chain, anchor and the
gesture itself is a row in one linear system, and a gesture is refused only
when no displacement of anything satisfies it. See `ALIGNMENT_SOLVER_PLAN.md`
for the design and the remaining stages. What follows is what it still does
not cover.

**Rotated elements never change size.** A rotated element gets a rigidity row
(`δmin = δmax`), so alignment may move it but never stretch it, and a
constraint that could only be met by stretching one is refused. Its
axis-aligned box *is* linear in its width and height, so this is modellable —
it couples the two axes into one system of twice the size, which is
deliberately out of scope for now. Text is excluded on the same row for a
different reason: a width change rewraps it, so the constraint would be
rewriting the element's content rather than its box.

**Multi-element resize is uncapped.** Both clamps are wired into the
single-element path only. Per-element proposed bounds come from a common box
scale, so the driver's edges are not affine in one proposed length the way
`clampSizeToAlignments` needs them to be. A multi-element resize can therefore
close a gap past contact or squash a partner below `MIN_ALIGNED_SIZE`, or below
what its label needs, and then the label grows the partner back over whatever
it was aligned to.

**Sticky notes don't stop a gesture.** The clamps ask what a partner's label
needs only where the fork fits the label. A note that alignment squeezes below
what upstream's fit allows grows back on its own and breaks the alignment.

**A gesture stops at the first contact, even where the rest could be
absorbed.** The solve has equality rows only, so its answer is one linear
response for the whole gesture; "a gap can't go below zero" and "an extent
can't go below its minimum" are inequalities, which the clamps
(`clampDragToGapAlignments`, `clampSizeToAlignments`) apply by walking that
one response forward and stopping where the first bound is reached. Nothing
re-solves with the closed gap held shut, so freedom elsewhere goes unused.
Example: chains A–B–C–D and D–E–F share D, with `endDragHoldsFarEnd` off.
Dragging F away lets D drift back against the drag, which the minimum-
disturbance answer spreads across the first chain by shrinking its gaps; when
they reach zero the drag stops, though the second chain's gaps could have kept
growing. The fix is an active set: at each contact, add a hard row holding
that gap (or extent) where it is for the rest of the gesture, re-solve, and
continue until the gesture is used up or the rows contradict. The response
then becomes piecewise linear in the gesture, which the symbolic-seed
questions (movers, anchor overlays, guides) assume it isn't, and the resize
cap needs the same treatment so the two gestures still agree. Even then the
closed chain would keep drifting slowly as a block, since nothing holds it;
stopping it outright needs a separate rule, such as a feel row holding a chain
that the gesture doesn't drive.

**Rotated driver escapes the resize cap.** Resize a *rotated* member of a hard
gap chain and its gaps run straight past zero into negative; every unrotated
member stops at contact. `clampSizeToAlignments` bails out at the top
(`if (driver.angle !== 0 || !handle) return size`) because a rotated element's
axis-aligned box moves on *both* axes as either dimension changes, which breaks
the per-axis independence the cap assumes. Drag is unaffected —
`clampDragToGapAlignments` has no angle guard, because a drag doesn't change
the driver's size.

**The feel rules stop at the first chain.** A chain driven from a single
point has a free slope, and the feel rules (far end holds, interior travels
rigidly) are what pin it. Which member is "driven" comes from
`edgeReachable`, which walks edge links and groups from the drivers but never
*through* a gap chain. So in driver → link → chain → link → chain 2, the first
chain gets its rule and chain 2 finds no driven member and gets none: its
slope falls to the minimum-disturbance objective, and its far end drifts
*against* the drag (`1, 0.4, −0.2` for a 3-chain, where the rule gives
`1, ½, 0`). Invisible when chain 2 hangs off a member of the first chain that
doesn't move. The fix is to let the walk enter chains — the member it first
arrives at becomes that chain's driven one, and the walk continues from the
chain's members, so each chain downstream finds its own entry point; a chain
entered at several members at once is genuinely multiply driven and gets no
rule.

**A gap side's overlap range is approximate when its element stretches across
the gap.** `gapSideShift` translates a cached gap's side rigidly, taking its
position on the gap's own axis from the edge that bounds it — so the gap's
*length* is exact. Across the gap it uses the leading edge, so a partner the
gesture stretches in that direction has its side drawn with the right position
and a slightly wrong extent, which can include or exclude an overlap near the
threshold. The gap's measurement is unaffected.

**A dangling chain is still half enforced, and not clamped.** The solver builds
a chain's rows per consecutive triple and skips any triple with a member it
can't find, so a chain of four with one end missing still holds the other
three's gaps equal. The contact clamps skip a chain with a missing member
outright, so those gaps can be dragged through zero. Releasing the chain by its
badge ends both.

---

## Hard alignment — snapping

**The gap cache enumerates pairs once.** `getVisibleGaps` is quadratic in
reference elements and so is built at pointer-down. `shiftCachedGap` brings
each cached gap's *geometry* forward every frame using the drag factors, so
gaps bounded by comoving elements land correctly — but a pair that only
*starts* overlapping mid-drag was never enumerated and cannot appear. A gap
that fails to show up, rather than one drawn in the wrong place.

**The resize snap mask treats frozen axes as free.** `getSnapComovers` passes
`frozen: {x: false, y: false}`, because the freeze is decided later in the
same pointermove and reading it would be a frame stale and flicker the mask.
The effect is over-masking: a partner that won't move because the axis is
refused is still removed as a snap target there.

**Stale snap line on resize.** Soft-snap guides can still render to a
hard-aligned partner's pre-resize position. The uniform-offset correction
used for drags doesn't transfer: snapping runs *before* the mutation each
frame, so partner deltas must be predicted, and resize partners move by
per-edge amounts rather than one shared offset. Now more tractable than it
was — `getAlignmentResizeMovers` answers the per-edge question — and the
drag-side machinery (`factorX`/`factorY` on `ReferenceSnapPoint`) is the
shape to copy.

---

## Hard alignment — groups

Alignment is **element-level** by design: a link is always between two
elements, never between an element and a group. Snapping now matches — the
reference caches enumerate elements rather than maximum groups, so a group's
members are each snappable and the group's union box is not a target at all.

Both sides of snapping now follow that rule. A multi-element drag snaps
*from* the element it was grabbed by — not the selection's common bounding
box, which is a rectangle no element occupies — and snaps *to* individual
elements, group members included.

**A multi-selection grabbed by its empty interior does not snap.** Excalidraw
lets you drag a multi-selection from anywhere inside its bounding box; when
that point is over no element there is nothing to measure from, and the box
is deliberately not a substitute, so the drag runs unsnapped. Deliberate, and
the reason the behaviour is worth knowing rather than fixing: the alternative
is snapping by a rectangle the user cannot see or point at.

Moving is the one place a group *is* a unit: when a constraint moves an
element, `spreadAcrossGroups` carries its group siblings by the same amount,
so the arrangement the user grouped survives the constraint that moved it.
Three things follow, all bounded.

**Always the outermost group.** Entering a group to work on its inner
structure is editor state (`editingGroupId`) that the alignment engine, which
lives in `packages/element`, cannot see. Alignment therefore always moves the
outermost group, even while you are editing an inner one.

**Group and constraint conflicts are first-wins, not reconciled.** If two
members of one group already have different displacements — one pinned by a
gap chain, another pulled by an edge link — no rigid translation satisfies
both. The spread only fills in members with no displacement of their own and
never overwrites, so the group silently distorts rather than the conflict
being reported. This is the same backstop the over-constrained edge and chain
cases take, and keeping the spread purely additive is also what guarantees
the fixed-point loops around it terminate.

**An anchored group member no longer freezes anything.** Group membership is
not a row in the solver — it stays the post-pass `spreadAcrossGroups` applies
to the solved deltas — so the solve never sees that moving a member would have
to move an anchored sibling. The anchor itself is skipped and stays put, its
siblings move, and the group comes apart around it. This used to hold on the
drag path, where the anchor picked up a non-zero factor from its siblings
during the propagator's alternating passes and froze the axis; it now behaves
as the resize path always did. The fix is the same one that fixes the item
below — make group membership a constraint — and it is the strongest argument
for doing that sooner rather than later.

**Group propagation does not re-enter the solve.** The old drag propagator
alternated spreading across groups with following links, so a sibling pulled
along by its group then dragged *its* own alignment partners. The post-pass
runs once, after the solve, so that second hop no longer happens.

---

## Version control

**Inverse undo is offered only for skipping a Moment of alignment ops.**
Keep positions (`inverse.ts`) has an inverse only for `alignment` and
`alignment-anchor` so far, and a Moment holding anything else — the links a delete releases, say — gets the plain
skip, since keeping it active for the part that has an inverse would keep the
rest too. Restoring a skipped Moment doesn't offer the mirror choice (add it on
top now rather than replay it from where it was). The two Moments stay
independent: skipping the original while its inverse is active takes back
nothing, and nothing ties their fates together.

**Replayed followers answer to today's solver, not the one that recorded
them.** Replay re-derives alignment followers (`followAlignments.ts`) rather
than replaying the recorded `consequentOps`, using `ALIGNMENT_FEEL_ROWS` and the
solver as they stand. Change either and a replay with nothing skipped can put
partners somewhere other than where they went — history re-read under new
rules. The recorded consequents are still what the panel shows.

**A follow the scene no longer allows is all or nothing, per axis.** Live, a
gesture that would close a gap through zero or squash a partner stops at the
contact. Replay can't stop the recorded move short — its op already placed
the elements the user moved — so where the solve contradicts, would let go of
an edge an op placed, or would cross a clamp, nothing follows on that axis at
all, and the links it leaves broken are only what `findBrokenAlignments`
reports. A partial follow up to the contact would be closer to what the
gesture would have done.

**Rotation and elbow arrows still replay what was recorded.** A rotate's
consequent ops are replayed, not derived — rotation doesn't move partners
live, so there is nothing to derive, but anything that did follow one was
recorded against the old scene. Bound arrow ends are re-placed from their
bindings after every op (`followBindings.ts`), with upstream's
`updateBoundPoint`, so they land wherever the element ended up. Elbow arrows
are left out, since moving one needs the router, and replay their recorded
follows; after a skip or remap those end where the element was when the
follow was recorded.

**Replay doesn't refit arrow and sticky note labels.** Other labels are laid
out afresh by the live fit (`fitLabels.ts`), so a skip can't leave one at a
size its container no longer calls for. These two replay what was recorded,
as the fit leaves them alone live too. A sticky note that followed an
alignment has its label moved by how far the note's centre went.

**A label that fits at no size spills out of its container in a replay.** Live,
typing or picking a size that can't fit grows the container, and a resize
that would leave none, of the container or of one it is aligned to, stops
short. Replay can't do either, since the container's
size is what the log recorded, so the label is set at `MIN_FONT_SIZE_VC`
(or the size its author picked, if that is smaller). A label that was shrunk
below that minimum before it was raised from 1 to 4 has this happen too, as
its box was sized for the smaller text.

**Replay measures labels in the main window.** The live fit measures text with
the editor's own render environment; replay has none to hand and uses the
global one. They differ only for an editor rendered into another window.

**An undone step of a combined move or resize can't be restored after the next
change.** An undone Moment stays in the log, skipped, and can be restored at
any time. Consecutive moves share one Moment, though, as consecutive resizes
do, so undoing one of them only shortens it, and the rest is held by the redo
stack alone — which the next change clears. Deliberate: keeping them would put
the separate steps back in the log.

**A font size set from the Stats panel is recorded as `raw`.** The log has no
op for a font size, so the card lists the property rather than describing the
change. The panel's other fields are recorded as moves and resizes.

**A change no hook records is undone by the next replay.** The log takes a
Moment's ops from the code that made the change (`recorder.ts`), so a write
nothing records gets no Moment, and every replay — a skip, a jump, an undo —
rebuilds the scene without it. Not hooked: a font load refitting text, an
image's initialisation, the elbow re-route on clicking a selected elbow arrow,
loading a scene, and the host's `updateScene` calls. Each logs a console
warning naming what it dropped.

**A redo cancelled in conflict resolution can't be redone.** A redo opens a
session only if something was skipped by hand after the undo: draw A, recolour
it, undo the recolour, skip "draw A", redo. Cancel skips the recolour again,
but its redo entry is gone, so redo no longer offers it even once "draw A" is
restored. `VersionLog.redo` means to keep the entry for a retry, but
triggering `onChangeEmitter` has the toolbar ask `getRedoTarget`, which drops
any entry whose Moment is active — as this one is until the cancel. Nothing is
lost: the Moment is still in the log, and Restore on its card does the same.
The fix is to drop an entry only once its redo has gone through.

**A resolved conflict's element can't come back.** Apply writes each decision
to the log as a remap, and a remap applies to every op naming its referent on
every replay, whether or not the referent is missing there — X's own `create`
op included (`remapOwnReferents`). So skip X's creation, resolve the conflict,
then restore that creation, and X still doesn't appear: under a skip or a Leave
dangling its `create` is skipped, and its dangling alignments stay dangling;
under a reassignment to Y, the `create` is rewritten to Y's id. The fix is to
never remap a `create` (it introduces its referent rather than depending on
it, and no conflict comes from one) and to apply a log remap only while its
referent is missing at that point in the replay, as the session's tentative
decisions already are. That changes Skip and Reassign too.

**A stand-in takes its alignments as of now, not as of when they were made.**
The links a reassignment hands a stand-in are written once the replay is done
(`applyStandInAlignment`), against the scene the user picked from, so the
Moments between the alignment and the end replay as they do under a skip. In
the recorded history the missing element was coupled through them: a partner's
later move dragged it along, and its moves dragged its partners. The stand-in
inherits none of that. Writing the links at the alignment's own Moment would
replay it, but then the stand-in drags and is dragged through history it had no
part in, and placement there works from where things stood at the time, so
picking a stand-in that lines up on screen could move things a long way.

**Only what moved around a missing element is kept; what it held still isn't.**
When anything a Moment's gesture was coupled to is missing, every follower it
recorded keeps its recorded move (`placeRecordedFollowers`), so it lands where
it did with the element there. But the log records only what moved: an element
the missing one held in place — an anchor, a partner whose follow it refused, a
gap it clamped — has no op to keep, so without it the solve is free to move
that partner where it didn't move before. The test is also all or nothing: a
follower cut off by a separately skipped lock in the same Moment keeps its
recorded move too, and doesn't let go. Telling them apart would mean walking
each follower's `via` back to the gesture to see whether the path ran through
the missing element.

**A card lists only the partners an anchor held against something.** A
partner counts as held when it stood still joined to an anchor by constraints
the solve was pressed against (`heldByAnchors`). One linked to the anchor with
nothing pulling on it carries no load, so it isn't listed, though it would have
followed had the anchor been free. A group sibling of a held partner isn't
listed either: groups aren't rows in the solve, so they aren't in its answer.

**Broken alignments are only reported during a resolution session.** While one
is open, the bar counts the hard links and gap chains that no longer hold and
the canvas flashes them (`findBrokenAlignments`). A skip that strands nothing
opens no session, so it can break a link without a word: skipping a Moment
that moved a locked element, or a move made before a lock, which then replays
a coincidence that isn't there. After Apply the report is gone too. The check
looks at the whole scene, so a session also counts links that were already
broken when it opened.
