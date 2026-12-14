# Terminology

Here we define some of the terms used in this project. Terms are grouped by concern.

---

## Excalidraw terms

These are terms from the original Excalidraw project. 

### Scene
The full set of elements currently in the document, plus the state needed to render and edit them — effectively, "the drawing." Managed by Excalidraw's `Scene` (reachable as `app.scene`).

### Element
A single object on the canvas: rectangle, ellipse, diamond, arrow, line, freedraw, text, image, frame, etc. (`ExcalidrawElement`). Every element has a stable `id` and common fields such as `x`, `y`, `width`, `height`, `angle`, and `groupIds` (the groups it belongs to). Entries and operations are keyed by element id.

### Canvas
The surface elements are rendered onto. Excalidraw draws in layers; the **interactive canvas** is the overlay used for selection outlines and other transient UI, and it's where the version log's **hover preview** ghost is drawn.

### Store
Excalidraw's change-tracking layer. It snapshots element state, computes the diff on each commit, and emits it as a **durable increment**. Our version log subscribes to that stream (`Store.onDurableIncrementEmitter`) and wraps each one as a **moment**.

### Durable increment
Excalidraw's own unit of committed change from the **store** (`DurableIncrement`), carrying the `StoreDelta`. Each one becomes one of our **moments**. (This is Excalidraw's "increment"; our wrapper is a **moment**, a deliberately different word.)

### Delta / StoreDelta
`StoreDelta` is the diff between two store snapshots. Its `elements` field splits changes into `added`, `removed`, and `updated`, each mapping an element id to a per-element `Delta` with `deleted` (before) and `inserted` (after) property maps. A `StoreDelta` can be inverted (`StoreDelta.inverse`) to undo a change. 

### Sidebar (panel)
Excalidraw's docked side panel. The version log is one tab in the default sidebar (`DefaultSidebar`), rendered by `VersionLogPanel`. "The panel" throughout this doc refers to that tab.

### Binding (arrow)
The link between an arrow endpoint and a bindable element (`startBinding` / `endBinding`, a `FixedPointBinding`). When the bound element moves, the arrow's geometry recomputes.

### Bindable element
An element an arrow can attach to (rectangle, ellipse, etc.), as opposed to the arrow itself.

---

## Core data model

### Version log
The in-memory history of everything that has happened to the scene, newest-first. Owned by the `VersionLog` class
(`versionLog/VersionLog.ts`). It subscribes to the store's durable increments, takes for each the operations its change recorded (see **Recording**), and exposes them to the sidebar panel.

### Moment
One atomic entry in the log — the unit the user thinks of as "a single change." (We deliberately avoid Excalidraw's word "increment" here: our moment is a user-facing wrapper, not the same thing.) Corresponds to one Excalidraw `DurableIncrement` (one store commit) — or to a run of them, when each only moves what the one before it moved, or only resizes what it resized, since consecutive moves or resizes of the same thing are combined (`versionLog/combineMoves.ts`, undone one step at a time through `previous`) — and is stored as a `LogMoment`: an id, a timestamp, the list
of `operations` derived from it, and the raw `delta` it came from. A single moment can hold many operations (a multi-select drag, a paste, a group move).

### Operation (op)
A semantic, human-readable description of part of a moment — "moved rectangle by (12, 8)", "grouped 3 elements", "bound arrow start." Modeled as the `LogOperation` discriminated union (`kind: "move"`, `"move-group"`, `"resize"`, `"rotate"`, `"restyle"`, `"create"`, `"delete"`, `"group"`, `"ungroup"`, the `arrow-*` kinds, and `raw`). Operations are what the sidebar renders as rows and what dependency analysis and replay reason about.

### Entry
A per-element change as bare property maps (`LogEntry`): an element id, a
`type` (create/update/delete), and `before` / `after`. It is the payload
of a `raw` operation — whatever a change wrote that none of the semantic
kinds it declared claims, kept so nothing is lost.

### Recording
How a Moment's operations come about: the code that changes the scene
records what it did as it does it (`versionLog/recorder.ts`), and the
next durable increment takes those ops as its Moment. A gesture records a
*deferred* build, run at the commit against the elements as committed
(`movementOps.ts`); an action declares the kinds of change it makes
(`elementChangeOps.ts`). A `create` or `delete` is read off the increment
itself. A change nothing recorded gets no Moment, so the next replay
undoes it.

### Referent
The element or group an operation acts on and therefore depends on
existing — e.g. the rectangle a `move` moves, or the group a
`move-group` transforms. If an op's referent is missing at replay time,
the op can't apply (see **Conflict**).

### Baseline (baseline scene)
The snapshot of the scene captured immediately *before* the first
moment was ingested. Replay reconstructs the canvas by starting from
the baseline and forward-applying operations. `null` until the first
edit; reset on `clear()`.

---

## Navigation & editing actions

### Cursor (current moment)
The moment the document is currently "sitting at" — the latest one
whose effects are visible on the canvas. Tracked as
`currentMomentId`. The sidebar marks it with a **Current** badge.

### Jump
Move the document to a chosen moment — forward or backward along the
timeline — without deleting history. Reconstructs the scene at that
point by replaying operations from the baseline. Triggered by the
**Jump** button on a non-current card
(`App.jumpToVersionLogMoment`).

### Skip / Restore
Selectively deactivate ("Skip") or reactivate ("Restore") a single
moment *in place*, leaving it in the log but excluding its operations
from replay. The default model is "active unless skipped" — only the
exceptions (`inactiveMomentIds`) are tracked. Skipping is how the
user removes one change from the middle of history without touching the
changes around it.

### Selective undo
The capability that Skip enables: undoing a specific change in the
middle of the history while keeping later changes, rather than undoing
strictly newest-first. Implemented by replay over the active subset of
operations.

### Script undo / inverse undo
Two ways to take back a change from the middle of history. *Script undo*
replays the log without it — what Skip does — so later Moments re-run as
though it never happened. *Inverse undo* leaves history alone and appends a
Moment doing the opposite (`inverse.ts`; `LogMoment.undoes`), so later
Moments keep what they did and only then is the change taken back. A
conflict resolution offers the inverse as **Keep positions** where the two
disagree; so far only for alignment and anchor ops.

### Branch / branch-discard
Branching is the (future) ability to fork history. Today only
*branch-discard* exists: if a new edit arrives while the cursor is not
at the head, every moment newer than the cursor is dropped — we
conceptually start a fresh branch from the cursor and abandon the old
future. Real branching is later work.

---

## Replay & selective undo

### Replay
Rebuilding the scene by starting from the **baseline** and applying
operations in order — forward or backward — up to the cursor, skipping
inactive moments and honoring **remaps**. The core of selective undo
and jump (`replay.ts` → `replayActiveOps`; application in
`applyOps.ts`). It writes the recorded facts, and derives what follows
from them — bound arrow ends, alignment followers, label layout — as the
editor would, since a skipped Moment can leave the recorded values wrong.

### Apply (forward / backward)
Executing one operation against a scene snapshot. **Forward** performs
the op as it originally happened (move by +dx, set angle to `to`, etc.);
**backward** inverts it (move by −dx, set angle to `from`). Used to walk
the timeline in either direction.

### Consequential change / consequent ops
A change that happened only as a *side effect* of another operation in
the same moment — most commonly a bound arrow's geometry shifting
because the element it's bound to moved, or a label refitted because its
container was resized. Semantically it's one user
action, so the follow-on is not shown as its own row; instead it's
recorded as its own `LogOperation` and stashed on the causing op as
`consequentOps`, naming the element it followed (`via`) and by what
(`consequenceReason`). See `buildMovementOps` in `movementOps.ts`. Replay
derives most of them again rather than replaying them (`followAlignments.ts`,
`followBindings.ts`).

---

## Conflicts & resolution

### Conflict
A situation where an operation can't be applied during replay because a
**referent** it needs is missing — typically because an earlier
`create` or `group` op was skipped. Surfaced to the user for a decision
rather than silently dropped.

### Hard vs soft (conflict / dependency)
- **Hard**: removing the earlier op makes the later op *impossible* to
  apply — its referent element/group wouldn't exist.
- **Soft**: the later op still applies, but onto a *different baseline*
  than it originally expected (it read a `from`/`before` value that an
  earlier op had established), so the visual result may differ.

### Pending conflict
An unresolved hard conflict, grouped by the missing referent so the user
resolves it once per referent rather than once per affected op
(`PendingConflict`). Drives the conflict-resolution session.

### Conflict-resolution session
The interval between a toggle that strands ops and its Apply or Cancel
(`AppState.versionLogResolution`). Each pending conflict carries a
*tentative* decision — skip, leave dangling, or a stand-in — that the replay applies
without writing it to the log, so the canvas shows the outcome of each
choice as it is made. Apply turns the decisions into remaps; Cancel
reverts the toggle and leaves no trace.

### Skipped (by replay)
The set of operations the most recent replay couldn't apply because a
referent was missing (`skippedByReplay`). The sidebar puts a ⚠ warning
icon on these rows. Distinct from a user **Skip**, which deactivates a
whole moment on purpose.

### Remap
A user-supplied rewrite that redirects an operation from its original
referent to a different live one — "apply this move-group to group G′
instead of the missing G" — or explicitly skips it (`to: null`), with
`dangle` set when the missing element's alignments are to be kept,
dangling (see [Dangling alignment](#dangling-alignment)). A stand-in
for an aligned element also carries `edges`, the lines it lined up by when
it was picked (see [Placement](#placement)). Keyed
by the *original* referent id, so one decision (G → G′) automatically
rewrites every op that referenced G. Created when a conflict-resolution
session is applied;
read by replay before each referent check (`remap.ts`).

### Placement
Moving a stand-in's new partners to where the alignment it has taken over
holds, since a link is only true of edges that coincide. Only for the
alignments it doesn't already line up with: a stand-in for an aligned
element has to line up with at least one of them, within 5 scene units, in
the scene the session shows, to be offered at all, and takes each it lines
up with at the line it lined up by when it was picked (the remap's
`edges`). Runs at the end of the replay, when the links naming the stand-in
are written: the stand-in takes them as of the scene the session shows, so
the Moments after the alignment replay as they would under a skip. Derived
from the remap each time, so no position is stored. The stand-in is held
still — it never takes the missing element's movement — and the alignment
solver carries along whatever is coupled to the partners. Where it can't
get to every link, the alignments it can't
hold alongside the ones kept before them are dropped, each with the
reason, and the rest written (`versionLog/placement.ts`). Replay also uses
the solver to derive alignment followers (`versionLog/followAlignments.ts`).

---

## Dependencies & filtering

### Dependency
An earlier operation that a given op relies on. `findDependencies(op)`
walks backward and returns the **hard** and **soft** dependencies of an
op (`dependencyAnalysis.ts`).

### Dependent
The inverse of a dependency: a *later* operation that relies on a given
op. Computed by inverting the dependency edges.

### Related ops / neighbourhood
The transitive closure of an op's dependencies (upstream) *and* its
dependents (downstream), including the op itself — everything connected
to it in the dependency graph (`findRelatedOps`). This is the set the
**filter** shows.

### Filter / focus
Click-to-filter: clicking an operation ("the **focus**") collapses the
sidebar to just that op's **related ops**, hiding everything else.
Stored on the log as `filter = { focus, ops }`; cleared by the banner's
**Clear** button, by clicking the focus again, or automatically on the
next edit.

### Dependency highlight
The transient hover affordance: hovering an op tints its hard
dependencies (red) and soft dependencies (amber) so you can preview the
blast radius of skipping it. Separate from the (sticky) filter.

### Hover preview
The ghost / bounding-box the interactive canvas draws for the op under
the cursor, so you can see *where* on the canvas a log row acts
(`hoverPreview.ts`).

---

## Recording internals

### Coupled
The elements a Moment's gesture reached through hard alignments and groups,
moved or not (`LogMoment.coupled`). When one of them is missing at replay,
the Moment's followers take their recorded moves rather than being derived
without it.

### Held element
An element a gesture's alignments pulled on but an anchor kept where it
was — the anchor itself, or a partner holding against it, joined to it by
constraints carrying load (`HeldElement`, on the driver's op as
`heldElements`). Shown in the card's body with an anvil; nothing replays it.

### Group / ungroup, group node
`group` and `ungroup` operations record the affected group as a
`GroupNode` tree (nested groups + leaf element ids) rather than a flat
list, so structure is preserved and an ungroup can be correctly redone.

### Transform matrix
The 2D affine matrix (`TransformMatrix`) describing an element's
geometric change between its before- and after-state. Used to tell a
move from a resize or rotation and whether several elements received the
*same* transform (i.e. moved as a group).

### Bookkeeping
Element fields that are never a change (`BOOKKEEPING` in
`elementChangeOps.ts`: `version`, `versionNonce`, `updated`,
`boundElements`, `shortId`, …). `boundElements` is derived from the
arrows' `startBinding` / `endBinding` and the labels' `containerId`,
which replay rebuilds it from.

## Hard alignment

### Snapping (soft alignment)
Upstream Excalidraw's transient guides: while you drag, edges and gaps
that line up are highlighted and the drag is nudged onto them. Nothing
is stored — release the pointer and the relationship is forgotten.

### Hard alignment
A soft alignment the user has chosen to *keep*, persisted as element
data. Same geometry as snapping, opposite lifetime. Two kinds:

### Edge alignment
The binary kind: two elements share a coordinate on one axis
(`A.edge === B.edge`). Stored as `ExcalidrawElement.alignments`, one
`ElementAlignment` per shared coordinate, written symmetrically on both
partners. A pair can be aligned at several *places* on one axis (two
same-width elements share left, centre and right), so link identity is
`(partner, axis, selfEdge, otherEdge)` — never `(partner, axis)`.

### Gap alignment (equal spacing)
The n-ary kind: a **chain** of three or more elements ordered along an
axis whose consecutive gaps are all equal. Stored as
`ExcalidrawElement.gapAlignments`, one `ElementGapAlignment` per chain,
the identical record written on every member, so a member's role is just
its index in `ids`. For three elements it is equivalent to "the middle
element is centred in the span between its neighbours".

### Dangling alignment
A hard alignment naming an element the scene doesn't have: an edge link
whose partner, or a chain with a member, isn't there. Left on purpose by
a conflict resolution's *Leave dangling*, which skips a missing element's
ops but keeps the alignments made with it. Not enforced, and drawn as
broken, in the danger red, on
its element's own edge (lighter until that element is selected); its badge
releases it, and so does locking a new alignment on the same axis and edge
of that element. Deleting an element still releases the links to it.

### Broken alignment
A hard alignment that doesn't hold: one whose edges have come apart after
a replay, or a dangling one (`findBrokenAlignments`). Drawn in the theme's
danger red.

### Chain
The members of one gap alignment, in axis order. Soft chains are
reported *maximal* — four evenly spaced elements are one chain, not the
two triples inside it — and locking a chain that continues an existing
one merges the two rather than storing both.

### Edge delta / response
How far each of an element's two edges travels on one axis
(`EdgeDelta {min, max}`): equal is a translation, different is a
stretch. The solver's answer to a gesture is a **response** — one edge
delta per element per degree of freedom of the gesture (the offset for a
drag; the driver's two edges for a resize), linear in it, so it is solved
once and evaluated per frame. The old *drag factor* was the special case
of one number per element, which could only ever describe a translation.
Edge alignments pass the gesture along unchanged; gap alignments make the
travel an **arithmetic progression** along the chain, and the feel rules
pick its slope — dragging an end member holds the *far* end still,
dragging an interior member carries the whole chain rigidly. Computed by
`solveAlignmentResponse`.

### Driver / partner
The element the user is dragging or resizing is the driver; anything
moved or resized to preserve an alignment with it is a partner. A partner
**moves if it can and stretches only if it must** — when an anchor
somewhere in its rigid component forbids travelling. Only an anchor
refuses; a gesture is refused when no displacement of any partner
satisfies the constraints.

### Anchor
An element alignment must never move (`alignmentLocked`, the anvil
badge; upstream's `locked` implies it too — test with
`isAlignmentAnchor`). Since a component moves rigidly, an anchor freezes
its whole component on the shared axis.

### Over-constrained
A configuration where no translation of the partners satisfies every
alignment at once — e.g. a pair locked at both their left and right
edges pins that dimension. Detected structurally and refused (the size
change is clamped) rather than silently dropping one alignment.
