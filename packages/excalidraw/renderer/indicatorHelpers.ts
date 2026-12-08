import { THEME } from "@excalidraw/common";

import type { AppState } from "../types";

// ---------------------------------------------------------------------------
// Shared by every indicator
// ---------------------------------------------------------------------------

/** Stroke weight of every indicator line — guides, snap lines, leaders.
 * A hairline: these annotate the drawing, they aren't part of it. */
const INDICATOR_LINE_WIDTH = 1;

/** How far a hovered line's wash spreads either side of it, and how faint
 * it is. Narrower than the badge's halo deliberately: a line is long, so
 * it covers ground a badge never does, and the same spread that reads as
 * a soft glow round a chip reads as a stripe drawn across the canvas. */
const LINE_HOVER_HALO_WIDTH = 2;
const LINE_HOVER_HALO_OPACITY = 0.35;

/**
 * Zen mode draws little more than the crosses and the gap ticks, so what
 * survives is thickened to carry the whole message on its own.
 */
const ZEN_MODE_EMPHASIS = 1.5;

/** The inactive state of an icon — an open padlock, a lifted anvil — is
 * drawn faded to read as the weaker of the two. */
const INACTIVE_ICON_OPACITY = 0.45;

/** Upstream's `--color-primary` per theme (`css/theme.scss`), the purple the
 * anchor button is drawn in, so an alignment and the anvil that holds it
 * read as one system. The flash and the warning anvil take the theme's
 * `-darkest` and `-darker` shades. */
const ALIGNMENT_COLOR_LIGHT = "#6965db";
const ALIGNMENT_COLOR_DARK = "#a8a5ff";

export const getAlignmentIndicatorColor = (
  theme: AppState["theme"],
  zenModeEnabled: boolean,
): string =>
  theme === THEME.LIGHT || zenModeEnabled
    ? ALIGNMENT_COLOR_LIGHT
    : ALIGNMENT_COLOR_DARK;

/** One full there-and-back flash, in ms. Short enough to read as an alarm
 * rather than as decoration, and the gesture it reports on is usually over
 * in a second or two. */
const REFUSAL_FLASH_PERIOD = 600;

/** Channel-wise blend of two `#rrggbb` colours, `t` of the way from `from`
 * to `to`. */
const mixHex = (from: string, to: string, t: number): string => {
  const channel = (at: number) => {
    const a = parseInt(from.slice(at, at + 2), 16);
    const b = parseInt(to.slice(at, at + 2), 16);
    return Math.round(a + (b - a) * t)
      .toString(16)
      .padStart(2, "0");
  };
  return `#${channel(1)}${channel(3)}${channel(5)}`;
};

/**
 * The colour of an alignment that is *refusing* the gesture in progress,
 * pulsing between the ordinary indicator purple and a deeper one.
 *
 * A change of shade rather than of anything structural: the line still says
 * what it always says, and what the flash adds is that it is the reason
 * nothing is moving. Interpolated rather than switched, because a hard swap
 * at this rate reads as a rendering fault.
 */
/** Where in the there-and-back the flash is: 0 at rest, 1 at the far end. */
const flashPhase = (runtime: number) =>
  (1 - Math.cos((2 * Math.PI * runtime) / REFUSAL_FLASH_PERIOD)) / 2;

/** The far end of the flash: the shade a refusing alignment deepens to.
 *
 * Its own constants rather than the anvil's warning colour. The two answer to different questions — how far a *line* should
 * travel from the indicator colour it starts at, against what an anvil drawn
 * over an element's own artwork needs to stay legible — so tuning either
 * for its own job shouldn't silently move the other. */
const REFUSAL_FLASH_COLOR_LIGHT = "#4a47b1";
const REFUSAL_FLASH_COLOR_DARK = "#beb9ff";

export const getRefusalFlashColor = (
  theme: AppState["theme"],
  zenModeEnabled: boolean,
  runtime: number,
): string => {
  const light = theme === THEME.LIGHT || zenModeEnabled;
  return mixHex(
    light ? ALIGNMENT_COLOR_LIGHT : ALIGNMENT_COLOR_DARK,
    light ? REFUSAL_FLASH_COLOR_LIGHT : REFUSAL_FLASH_COLOR_DARK,
    flashPhase(runtime),
  );
};

/** A broken alignment — one that no longer holds, or names an element that
 * isn't there — in the theme's `--color-danger`. It flashes toward
 * `--color-danger-darkest` in light mode and `--color-danger-text` in dark,
 * away from the background either way, as the primary's darker shades go. */
const BROKEN_ALIGNMENT_COLOR_LIGHT = "#db6965";
const BROKEN_ALIGNMENT_COLOR_DARK = "#ffa8a5";
const BROKEN_FLASH_COLOR_LIGHT = "#d1413c";
const BROKEN_FLASH_COLOR_DARK = "#fbcbcc";

/** Steady when `runtime` is null, otherwise on the refusal beat. */
export const getBrokenAlignmentColor = (
  theme: AppState["theme"],
  zenModeEnabled: boolean,
  runtime: number | null,
): string => {
  const light = theme === THEME.LIGHT || zenModeEnabled;
  const base = light ? BROKEN_ALIGNMENT_COLOR_LIGHT : BROKEN_ALIGNMENT_COLOR_DARK;
  return runtime === null
    ? base
    : mixHex(
        base,
        light ? BROKEN_FLASH_COLOR_LIGHT : BROKEN_FLASH_COLOR_DARK,
        flashPhase(runtime),
      );
};

/** The canvas background each theme's lighter danger red is mixed toward. */
const CANVAS_BACKGROUND_LIGHT = "#ffffff";
const CANVAS_BACKGROUND_DARK = "#121212";

/** How much of the danger red a dangling alignment keeps while its badge
 * can't be clicked, the rest being the canvas background. */
const DANGLING_IDLE_STRENGTH = 0.70;

/** The danger red faded toward the background, as a solid colour: for a
 * dangling alignment whose badge can't be clicked, which has to stay
 * opaque, since the badge's disc covers its own line. */
export const getIdleDanglingAlignmentColor = (
  theme: AppState["theme"],
  zenModeEnabled: boolean,
): string => {
  const light = theme === THEME.LIGHT || zenModeEnabled;
  return mixHex(
    getBrokenAlignmentColor(theme, zenModeEnabled, null),
    light ? CANVAS_BACKGROUND_LIGHT : CANVAS_BACKGROUND_DARK,
    1 - DANGLING_IDLE_STRENGTH,
  );
};

/** How far a flashing badge swells at the peak of its pulse. Small: the
 * badge is a fixed screen size everywhere else, and a mark that changes
 * size reads as movement long before it reads as a change of size. */
const REFUSAL_PULSE_AMPLITUDE = 0.20;

/**
 * The size a flashing badge is drawn at, as a multiple of its usual radius.
 * On the same phase as {@link getRefusalFlashColor}, so a badge swells and
 * deepens as one beat rather than two overlapping ones.
 *
 * Drawing only — the hit radius doesn't pulse, or the badge would be a
 * target that moves under the pointer.
 */
export const getRefusalFlashScale = (
  runtime: number,
  amplitude = REFUSAL_PULSE_AMPLITUDE,
): number => 1 + amplitude * flashPhase(runtime);

// ---------------------------------------------------------------------------
// Badges and their glyphs
// ---------------------------------------------------------------------------

// Radius of a round indicator badge. Exported for hit testing.
export const INDICATOR_BADGE_RADIUS = 8;

/** The badge disc's own colour when it isn't filled with the badge's
 * colour. Also the colour a glyph inverts to. */
const BADGE_DISC_COLOR = "#ffffff";

/** Rim and glyph stroke weight, as a fraction of the badge radius — so a
 * badge keeps its proportions at any radius it is drawn at. */
const BADGE_LINE_RATIO = 0.14;

// How far the hover halo extends past the badge's rim
const BADGE_HOVER_HALO_WIDTH = 4;

const BADGE_HOVER_HALO_OPACITY = 0.35;

/** Badge centres closer together than this belong to one cluster. A badge
 * is `2 * INDICATOR_BADGE_RADIUS` across, so anything under that is
 * already overlapping; a little more also catches the ones that merely
 * touch, which are just as hard to aim between. */
export const BADGE_CLUSTER_DISTANCE = 18;

/** Whether such a cluster collapses into one counted badge until the
 * pointer opens it. Off, every cluster is drawn already fanned out along
 * its badges' own lines — nothing to open, and nothing overlapping. */
export const COLLAPSE_CROWDED_BADGES = false;

/** How far apart consecutive badges sit when a cluster is opened, as a
 * multiple of the badge radius. Comfortably over the 2 that would merely
 * stop them touching, so the gaps read as deliberate. */
const BADGE_FAN_SPACING = 2.6;

/** The count on a collapsed cluster, as a fraction of the badge radius. */
const BADGE_COUNT_FONT_RATIO = 1.25;

/** The outline drawn round every element a hovered badge's alignment
 * involves: a broad, translucent band rather than a line, so it reads as
 * a wash over the element the way a selection highlight does. Weight is
 * what carries it across a crowded canvas; the alpha is what keeps it
 * from competing with the guides and badges drawn on top of it.
 *
 * Stroked on the bounds themselves rather than offset from them, so the
 * band straddles the element's edge — the same placement as the green
 * selection halo, which is centred on the silhouette it traces. Sitting
 * on the edge is what makes it read as a mark *on* the element; a band
 * floating clear of the bounds reads as a box drawn around it, and next
 * to an alignment guide running along that same edge, a box is one more
 * line to tell apart. */
const ALIGNMENT_HIGHLIGHT_LINE_WIDTH = 6;
const ALIGNMENT_HIGHLIGHT_OPACITY = 0.4;
const ALIGNMENT_HIGHLIGHT_CORNER_RADIUS = 4;

/** The block drawn over an element a gesture has squeezed to its minimum
 * size. Held clear of the bounds so an element already down to a couple
 * of pixels still gets a box someone can see. Screen pixels, except the
 * opacity. */
const MIN_SIZE_WARNING_PADDING = 2;
const MIN_SIZE_WARNING_FILL_OPACITY = 0.5;
/** How far the block swells past its padding at the peak of its pulse.
 * A fixed distance rather than a multiple of its size, as the badges'
 * pulse is: the element is squeezed on one axis only, and a proportional
 * swell would balloon its long side while barely moving the short one. */
const MIN_SIZE_WARNING_PULSE = 2;

/** The border round an element whose warning anvil is drawn. Stroked on
 * the bounds themselves, straddling the edge as the alignment highlight
 * does. Screen pixels, except the opacity. */
const ANCHOR_WARNING_BORDER_WIDTH = 4;
const ANCHOR_WARNING_BORDER_OPACITY = 0.5;
/** How much thicker the border gets at the peak of its pulse. It thickens
 * rather than grows, so the edge it marks stays put. */
const ANCHOR_WARNING_BORDER_PULSE = 3;

/** The padlock silhouette, in fractions of the badge radius (or, where
 * noted, of another part of the lock). */
const PADLOCK_GLYPH = {
  /** body width and height */
  bodyWidth: 0.9,
  bodyHeight: 0.75,
  /** how far the body's top sits above centre, × bodyHeight */
  bodyRise: 0.15,
  /** shackle radius, × bodyWidth */
  shackleRadius: 0.42,
  /** open: the shackle slides sideways and lifts off the body */
  openShackleShift: 0.6,
  openShackleLift: 0.12,
  /** open: the arc stops short of the body instead of meeting it */
  openShackleEndAngle: -0.15,
} as const;

/** The equals sign, in fractions of the badge radius. */
const EQUALS_GLYPH = {
  halfBar: 0.44,
  /** each bar's distance from centre */
  barGap: 0.26,
  /** bar weight — heavier than the rim, so the sign reads at badge size */
  barWidth: 0.2,
} as const;

/** The kept arm of an alignment badge — a solid bar — in fractions of
 * the badge radius. A free arm needs no constants: it is a hairline at
 * the rim's weight, running rim to rim. */
const ALIGNMENT_BAR = {
  halfLength: 0.8,
  width: 0.3,
} as const;

// ---------------------------------------------------------------------------
// Element id labels
// ---------------------------------------------------------------------------

/** The short id drawn by an element while the version log is open (see
 * `shortId.ts`). Its own colour, shared with nothing: the label names an
 * element rather than reporting a constraint on it, so reusing the
 * alignment or binding purple would claim a relationship that
 * isn't there.
 *
 * Cased against the canvas like the anvil is, since a label lands
 * wherever the element happens to be. */
const ELEMENT_ID_FONT_SIZE = 10;
const ELEMENT_ID_GAP = 3;
const ELEMENT_ID_INSET = 3;
const ELEMENT_ID_CASING_WIDTH = 2;
const ELEMENT_ID_COLOR_LIGHT = "#1971c2";
const ELEMENT_ID_COLOR_DARK = "#74c0fc";
const ELEMENT_ID_CASING_LIGHT = "#ffffff";
const ELEMENT_ID_CASING_DARK = "#121212";

/**
 * One element's short id, in one of two places.
 *
 * `inside` tucks it into the element's top-left corner, `(x, y)` being
 * that corner: the label belongs to the shape it sits in, and always
 * taking the same corner makes a crowded canvas read as a column of
 * labels rather than a scatter.
 *
 * `above` centres it over `(x, y)` instead, for an element with no
 * interior to sit in — an arrow's top-left corner is a point on empty
 * canvas, often nowhere near the line, so the label goes over the
 * arrow's first point, where the thing it names actually starts.
 */
export const drawElementIdLabel = (
  context: CanvasRenderingContext2D,
  x: number,
  y: number,
  text: string,
  zoom: number,
  theme: AppState["theme"],
  placement: "inside" | "above",
) => {
  const light = theme === THEME.LIGHT;
  const inside = placement === "inside";
  const at: [number, number] = inside
    ? [x + ELEMENT_ID_INSET / zoom, y + ELEMENT_ID_INSET / zoom]
    : [x, y - ELEMENT_ID_GAP / zoom];

  context.save();
  context.font = `600 ${ELEMENT_ID_FONT_SIZE / zoom}px sans-serif`;
  context.textAlign = inside ? "left" : "center";
  context.textBaseline = inside ? "top" : "bottom";
  context.lineJoin = "round";
  context.lineWidth = (ELEMENT_ID_CASING_WIDTH * 2) / zoom;
  context.strokeStyle = light ? ELEMENT_ID_CASING_LIGHT : ELEMENT_ID_CASING_DARK;
  context.strokeText(text, at[0], at[1]);
  context.fillStyle = light ? ELEMENT_ID_COLOR_LIGHT : ELEMENT_ID_COLOR_DARK;
  context.fillText(text, at[0], at[1]);
  context.restore();
};

// ---------------------------------------------------------------------------
// Anchor crosses
// ---------------------------------------------------------------------------

/** Half-diagonal of the cross marking a point an indicator line is
 * anchored to. */
const INDICATOR_CROSS_SIZE = 2;

// ---------------------------------------------------------------------------
// Gap spans
// ---------------------------------------------------------------------------

/**
 * Half-length of the tick capping each end of a gap span, and of
 * upstream's transient gap snap line. One constant because a hard gap has
 * to read as the same measurement the snap just showed, only kept.
 */
const GAP_CAP_SIZE = 8;

/** The midpoint mark on an unbadged gap span, in fractions of
 * {@link GAP_CAP_SIZE}: a pair of short ticks straddling the centre, half
 * the height of the end caps. */
const GAP_TICK_HALF_HEIGHT = 0.5;
const GAP_TICK_SPREAD = 0.25;

// ---------------------------------------------------------------------------
// Arrow bindings
// ---------------------------------------------------------------------------

// Colour of the arrow-binding padlocks taken from the the point handle stroke
const BINDING_LOCK_COLOR = "#5e5ad8";
const BINDING_LOCK_COLOR_PASSIVE = "#5e5ad8";

/** The passive binding padlock's disc opacity: enough white to keep the
 * glyph readable where the arrow's stroke runs beneath, without the weight
 * of the solid disc the interactive form gets. Its rimlessness is a
 * separate choice — see {@link drawBindingPadlock}. */
const BINDING_LOCK_PASSIVE_BACKING = 0.6;

/** How much wider the binding padlock is than the point handle it covers.
 * This is because the padlock inside the disc create an optical illusion 
 * that makes the badge look smaller than is actually is. */
const BINDING_PADLOCK_HANDLE_PADDING = 2;

/** Radius of the dot capping the binding leader at its port end. */
const BINDING_LEADER_DOT_RADIUS = 2;

// ---------------------------------------------------------------------------
// Anchor anvils
// ---------------------------------------------------------------------------

/** The anchor *button* that toggles whether an element is anchored
 * The purple is taken from Excalidraw's selection color */
const ANCHOR_BUTTON_COLOR = "#6965db";

// Anchor color when the user is attempting a drag that is blocked
const ANCHOR_WARNING_COLOR_LIGHT = "#5b57d1";
const ANCHOR_WARNING_COLOR_DARK = "#b2aeff";

/** The anvil's height for an element: a fraction of the element's shorter
 * side, clamped to a screen-space range so it still reads on a tiny shape
 * and doesn't swamp a huge one. */
const ANCHOR_ICON_SIZE_RATIO = 0.6;
const ANCHOR_ICON_MIN_SIZE = 16;
const ANCHOR_ICON_MAX_SIZE = 60;

/** Outline weight as a fraction of the anvil's height. The resting weight
 * is thin enough to sit quietly over the element's own artwork; hover
 * thickens it to the warning overlay's weight, which is the affordance —
 * the icon firms up under the pointer to say it can be clicked. */
const ANCHOR_LINE_RATIO = 0.03;
const ANCHOR_LINE_RATIO_HOVER = 0.06;
/** What a refusing anchor's outline thickens to at the peak of its pulse. */
const ANCHOR_LINE_RATIO_FLASH = 0.06;

/** Opacity of an anvil overlay drawn over an element's own fill: it has
 * to stay translucent enough to read as an annotation rather than as part
 * of the drawing. */
const ANCHOR_OVERLAY_OPACITY = 0.6;

/** The pale casing stroked under the anvil, the way a map label is cased
 * against whatever terrain it falls on. The anvil is drawn over an
 * element whose colour it can't know — the indicators live on their own
 * canvas, so nothing here can sample what is underneath — and a purple
 * silhouette on a dark fill disappears. A light edge just outside the
 * outline is enough: on a dark element the casing is what reads, on a
 * light one the anvil itself does.
 *
 * The spread is a fraction of the anvil's height, so it stays in
 * proportion at any size, and its opacity rides on whatever the caller
 * set — the casing is part of the mark, not a separate thing that could
 * outlive its fade. */
const ANCHOR_CASING_COLOR = "#ffffff";
const ANCHOR_CASING_RATIO = 0.02;
const ANCHOR_CASING_OPACITY = 0.6;

/**
 * Anvil silhouette, as offsets from the icon's centre in units of its
 * height: overhanging horn on the left, wide face on top, pinched waist,
 * flared foot. Traced clockwise from the top-left of the face.
 */
const ANVIL_PATH: readonly (readonly [number, number])[] = [
  [-0.25, -0.5], // face, top-left
  [0.57, -0.5], // face, top-right
  [0.57, -0.3], // face, bottom-right
  [0.25, -0.2], // underside sloping in to the waist
  [0.19, 0.1], // waist, right
  [0.45, 0.3], // foot flares out
  [0.45, 0.5], // foot, bottom-right
  [-0.35, 0.5], // foot, bottom-left
  [-0.35, 0.3],
  [-0.09, 0.1], // waist, left
  [-0.19, -0.2],
  [-0.57, -0.28], // horn tip
];

// ---------------------------------------------------------------------------
// Line style
// ---------------------------------------------------------------------------

/** Stroke weight for any indicator line, at this zoom. Zen mode thickens
 * it, since most of the line work is suppressed there. */
export const getIndicatorLineWidth = (
  zoom: number,
  zenModeEnabled = false,
): number =>
  (zenModeEnabled ? INDICATOR_LINE_WIDTH * ZEN_MODE_EMPHASIS : INDICATOR_LINE_WIDTH) /
  zoom;

/** Dashed means soft: a coincidence that holds right now but isn't kept.
 *
 * Two weights, and which one a line takes says what kind of line it is
 * rather than how strong it is. Edge alignments and point snaps take the
 * wide dash; gap spans take the narrow one, matching upstream's transient
 * gap line, because a soft gap guide is offering exactly the relationship
 * that line just showed. */
export const getWideIndicatorLineDash = (zoom: number): number[] => [
  5 / zoom,
  4 / zoom,
];

export const getNarrowIndicatorLineDash = (zoom: number): number[] => [
  3 / zoom,
  2 / zoom,
];

// ---------------------------------------------------------------------------
// Badge internals
// ---------------------------------------------------------------------------

/**
 * The badge disc every indicator icon sits on, with the rim path left
 * current so the caller can stroke it.
 *
 * `filled` paints the disc in the badge's own colour instead of white,
 * for badges whose active state is worth reading at a glance; the glyph
 * then has to invert to white to stay legible, which is what
 * {@link badgeGlyphColor} is for. `backingOpacity` is the disc's own
 * alpha, independent of any fade the glyph gets: at 1 the badge reads as
 * a *control* sitting on the canvas, lower is enough to lift it off busy
 * artwork without looking pressable, and 0 omits the disc entirely.
 */
const fillBadgeDisc = (
  context: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  r: number,
  color: string,
  filled: boolean,
  backingOpacity: number,
) => {
  context.beginPath();
  context.arc(cx, cy, r, 0, Math.PI * 2);
  if (backingOpacity > 0) {
    context.globalAlpha = backingOpacity;
    context.fillStyle = filled ? color : BADGE_DISC_COLOR;
    context.fill();
  }
};

/** White on a filled disc, the badge's own colour otherwise — including
 * when there is no disc at all to invert against. */
const badgeGlyphColor = (color: string, filled: boolean): string =>
  filled ? BADGE_DISC_COLOR : color;

/** The badge's rim and glyph weight at a given radius, never thinner than
 * a device pixel however far out the canvas is zoomed. */
const badgeLineWidth = (r: number, zoom: number): number =>
  Math.max(1 / zoom, r * BADGE_LINE_RATIO);

/**
 * The soft ring drawn behind a badge the pointer is over — the same
 * affordance a linear element's point handle gets on hover
 * (`renderPointHighlight`), in the badge's own colour rather than the
 * handle purple.
 *
 * Drawn first, so the badge's opaque disc covers the middle and only the
 * fringe shows. It carries no state of its own: it says "clickable", and
 * the disc underneath still says locked or not.
 */
const drawBadgeHoverHalo = (
  context: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  r: number,
  zoom: number,
  color: string,
) => {
  context.save();
  context.globalAlpha = BADGE_HOVER_HALO_OPACITY;
  context.fillStyle = color;
  context.beginPath();
  context.arc(cx, cy, r + BADGE_HOVER_HALO_WIDTH / zoom, 0, Math.PI * 2);
  context.fill();
  context.restore();
};

/** The padlock silhouette itself, in the current stroke / fill colour.
 * `locked` closes the shackle; open lifts and tilts it to one side. */
const strokePadlockGlyph = (
  context: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  r: number,
  locked: boolean,
) => {
  const bodyW = r * PADLOCK_GLYPH.bodyWidth;
  const bodyH = r * PADLOCK_GLYPH.bodyHeight;
  const bodyTop = cy - bodyH * PADLOCK_GLYPH.bodyRise;
  const shackleR = bodyW * PADLOCK_GLYPH.shackleRadius;
  const shackleCx =
    cx + (locked ? 0 : shackleR * PADLOCK_GLYPH.openShackleShift);
  const shackleCy = bodyTop - (locked ? 0 : r * PADLOCK_GLYPH.openShackleLift);

  context.beginPath();
  context.arc(
    shackleCx,
    shackleCy,
    shackleR,
    Math.PI,
    locked ? 0 : PADLOCK_GLYPH.openShackleEndAngle,
  );
  context.stroke();

  context.beginPath();
  context.rect(cx - bodyW / 2, bodyTop, bodyW, bodyH);
  context.fill();
};

// ---------------------------------------------------------------------------
// Alignment badges
// ---------------------------------------------------------------------------

/**
 * An equals badge on a white disc — the equal-gap counterpart of
 * {@link drawAlignmentBadge}, and its sibling in every other respect
 * (same disc, same fill when active, same fade when not).
 */
export const drawEqualsBadge = (
  context: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  zoom: number,
  color: string,
  locked: boolean,
  hovered = false,
  /** see {@link getRefusalFlashScale} */
  scale = 1,
) => {
  const r = (INDICATOR_BADGE_RADIUS * scale) / zoom;
  const halfBar = r * EQUALS_GLYPH.halfBar;
  const barGap = r * EQUALS_GLYPH.barGap;

  if (hovered) {
    drawBadgeHoverHalo(context, cx, cy, r, zoom, color);
  }

  context.save();
  context.lineWidth = badgeLineWidth(r, zoom);

  fillBadgeDisc(context, cx, cy, r, color, locked, 1);

  context.globalAlpha = locked ? 1 : INACTIVE_ICON_OPACITY;
  context.strokeStyle = color;
  context.stroke();

  context.strokeStyle = badgeGlyphColor(color, locked);
  context.lineWidth = Math.max(1 / zoom, r * EQUALS_GLYPH.barWidth);
  context.lineCap = "round";
  for (const dy of [-barGap, barGap]) {
    context.beginPath();
    context.moveTo(cx - halfBar, cy + dy);
    context.lineTo(cx + halfBar, cy + dy);
    context.stroke();
  }
  context.restore();
};

/**
 * The badge on an edge-alignment guide — the soft/hard toggle — drawn as
 * the line it marks: a bar lying along the guide's own direction, so the
 * badge says which way the alignment runs without being read. An
 * alignment *on* x is a line of constant x, so it takes the vertical arm;
 * one on y takes the horizontal.
 *
 * A free arm is a faded hairline running rim to rim, the guide line
 * itself seen through the badge; a kept arm is a solid bar. The disc
 * fills only when every arm is kept, and the rim is faded only when
 * nothing is kept at all.
 *
 * Usually one arm, with `null` for the other. Both are drawn for a
 * **concentric pair**, whose two centre alignments would otherwise put
 * two badges on the shared centre: the arms then cross, and each takes
 * its own link's state, which is what lets one badge carry a pair that is
 * only half kept.
 *
 * The other two marks in this vocabulary are deliberately different
 * shapes because they say different things: an anvil
 * ({@link drawAnchorOverlayButton}) is about one element's own weight,
 * and {@link drawEqualsBadge} is about two gaps being the same size.
 */
export const drawAlignmentBadge = (
  context: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  zoom: number,
  color: string,
  lockedX: boolean | null,
  lockedY: boolean | null,
  hovered = false,
  /** see {@link getRefusalFlashScale} */
  scale = 1,
) => {
  const r = (INDICATOR_BADGE_RADIUS * scale) / zoom;
  const arms = [
    { locked: lockedX, vertical: true },
    { locked: lockedY, vertical: false },
  ].filter(
    (arm): arm is { locked: boolean; vertical: boolean } => arm.locked !== null,
  );
  const allKept = arms.every((arm) => arm.locked);

  if (hovered) {
    drawBadgeHoverHalo(context, cx, cy, r, zoom, color);
  }

  context.save();
  context.lineWidth = badgeLineWidth(r, zoom);

  fillBadgeDisc(context, cx, cy, r, color, allKept, 1);

  context.globalAlpha = arms.some((arm) => arm.locked)
    ? 1
    : INACTIVE_ICON_OPACITY;
  context.strokeStyle = color;
  context.stroke();

  const glyph = badgeGlyphColor(color, allKept);

  // Free arms first, so where the two cross the kept bar is on top.
  context.globalAlpha = INACTIVE_ICON_OPACITY;
  context.strokeStyle = glyph;
  context.lineCap = "butt";
  for (const { vertical } of arms.filter((arm) => !arm.locked)) {
    context.beginPath();
    context.moveTo(cx - (vertical ? 0 : r), cy - (vertical ? r : 0));
    context.lineTo(cx + (vertical ? 0 : r), cy + (vertical ? r : 0));
    context.stroke();
  }

  context.globalAlpha = 1;
  context.fillStyle = glyph;
  const long = r * ALIGNMENT_BAR.halfLength * 2;
  const thick = Math.max(1 / zoom, r * ALIGNMENT_BAR.width);
  for (const { vertical } of arms.filter((arm) => arm.locked)) {
    const w = vertical ? thick : long;
    const h = vertical ? long : thick;
    context.fillRect(cx - w / 2, cy - h / 2, w, h);
  }
  context.restore();
};

// ---------------------------------------------------------------------------
// Badge clusters
// ---------------------------------------------------------------------------

/**
 * Where the `index`th of `count` opened badges sits, as a signed distance
 * from the cluster's centre **along that badge's own guide line**.
 *
 * Centred on zero, so a cluster opens symmetrically about the point it
 * collapsed to rather than growing off in one direction. Every badge in a
 * cluster takes a different index, which is what separates them: two on
 * the same line end up a full spacing apart along it, and two on lines
 * that cross end up displaced along different axes from nearly the same
 * origin, which separates them just as well.
 */
export const getBadgeFanOffset = (
  index: number,
  count: number,
  zoom: number,
): number =>
  ((index - (count - 1) / 2) * INDICATOR_BADGE_RADIUS * BADGE_FAN_SPACING) /
  zoom;

/** How far an opened cluster reaches from its centre — the outermost
 * badge, its own radius, and the spread of the natural positions it was
 * gathered from. What the pointer has to stay inside to keep it open. */
export const getBadgeFanReach = (count: number, zoom: number): number =>
  Math.abs(getBadgeFanOffset(0, count, zoom)) +
  (INDICATOR_BADGE_RADIUS + BADGE_CLUSTER_DISTANCE) / zoom;

/**
 * A cluster of badges too close to aim between, drawn as one badge
 * carrying how many it stands for.
 *
 * Deliberately not a padlock or an equals sign: it is not a control and
 * toggles nothing, so it must not offer either glyph's promise. It is a
 * count, and what it affords is *opening* — which is why it takes the
 * plain disc and rim every badge shares, and nothing else.
 */
export const drawAlignmentClusterBadge = (
  context: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  zoom: number,
  color: string,
  count: number,
) => {
  const r = INDICATOR_BADGE_RADIUS / zoom;

  context.save();
  context.lineWidth = badgeLineWidth(r, zoom);

  fillBadgeDisc(context, cx, cy, r, color, false, 1);
  context.strokeStyle = color;
  context.stroke();

  context.fillStyle = color;
  context.font = `600 ${r * BADGE_COUNT_FONT_RATIO}px sans-serif`;
  context.textAlign = "center";
  context.textBaseline = "middle";
  context.fillText(String(count), cx, cy);
  context.restore();
};

// ---------------------------------------------------------------------------
// Binding marks
// ---------------------------------------------------------------------------

/**
 * The padlock marking an arrow's bound endpoint: "this end is attached to
 * that shape".
 *
 * `onHandle` is the whole difference between its two forms, and it is not
 * a style flag — it says whether the arrow itself is selected, i.e.
 * whether the binding is `active`. It is active when a point handle sits
 * underneath — the arrow is selected — and also while the shape it binds
 * is being dragged or resized, where the binding is the thing dragging
 * the arrow along. Active, the badge is full-strength purple with a solid
 * disc and a rim: on a handle that reads as the control it covers, and
 * mid-gesture as a constraint doing work, which is how the alignment
 * indicators behave too. Otherwise the same mark is pure *annotation*:
 * the washed-out purple, a translucent disc and no rim, because a stroked
 * edge is the part of a badge that draws a border and invites a click
 * there is nothing to accept. The disc survives either way, since it is
 * what keeps the glyph readable where the arrow's own stroke runs
 * beneath.
 *
 * A binding is not an alignment, so this is deliberately not
 * {@link drawAlignmentBadge}: it reports a fact rather than offering a
 * toggle. `handleRadius` is the point
 * handle's own radius; the padding is added here.
 */
export const drawBindingPadlock = (
  context: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  zoom: number,
  handleRadius: number,
  active: boolean,
) => {
  const r = (handleRadius + BINDING_PADLOCK_HANDLE_PADDING) / zoom;
  const color = active ? BINDING_LOCK_COLOR : BINDING_LOCK_COLOR_PASSIVE;

  context.save();
  context.lineWidth = badgeLineWidth(r, zoom);

  fillBadgeDisc(
    context,
    cx,
    cy,
    r,
    color,
    false,
    active ? 1 : BINDING_LOCK_PASSIVE_BACKING,
  );
  if (active) {
    context.strokeStyle = color;
    context.stroke();
  }

  context.strokeStyle = color;
  context.fillStyle = color;
  strokePadlockGlyph(context, cx, cy, r, true);
  context.restore();
};

/**
 * A dashed leader from an arrow's endpoint to the edge midpoint it is
 * bound to, with a dot on the port end so it reads as pointing *at*
 * something. Coloured to match the padlock at the other end of it — same
 * `active` question, same answer.
 */
export const drawBindingLeader = (
  context: CanvasRenderingContext2D,
  endpoint: readonly [number, number],
  port: readonly [number, number],
  zoom: number,
  active: boolean,
) => {
  const color = active ? BINDING_LOCK_COLOR : BINDING_LOCK_COLOR_PASSIVE;

  context.save();
  context.strokeStyle = color;
  context.fillStyle = color;
  context.lineWidth = getIndicatorLineWidth(zoom);
  context.setLineDash(getNarrowIndicatorLineDash(zoom));
  context.beginPath();
  context.moveTo(endpoint[0], endpoint[1]);
  context.lineTo(port[0], port[1]);
  context.stroke();

  context.setLineDash([]);
  context.beginPath();
  context.arc(port[0], port[1], BINDING_LEADER_DOT_RADIUS / zoom, 0, Math.PI * 2);
  context.fill();
  context.restore();
};

/**
 * A rounded outline round one element's bounds, marking it as a party to
 * the alignment whose badge the pointer is on.
 *
 * In the alignment colour rather than a state of its own: it answers
 * "which elements is this guide talking about", so it is the same
 * assertion the guide line makes and should look like it. Several
 * alignments in a crowded selection can be geometrically identical, and
 * this is what tells them apart.
 *
 * Drawn on the axis-aligned bounds even for a rotated element, because
 * that is the box alignment itself works from (`getElementBounds`) — an
 * outline hugging the rotated shape would claim a different box than the
 * one the guide is derived from.
 */
export const drawAlignmentHighlight = (
  context: CanvasRenderingContext2D,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  zoom: number,
  color: string,
) => {
  const radius = ALIGNMENT_HIGHLIGHT_CORNER_RADIUS / zoom;
  const w = x2 - x1;
  const h = y2 - y1;

  context.save();
  context.globalAlpha = ALIGNMENT_HIGHLIGHT_OPACITY;
  context.strokeStyle = color;
  context.lineWidth = ALIGNMENT_HIGHLIGHT_LINE_WIDTH / zoom;
  context.lineJoin = "round";
  context.setLineDash([]);
  context.beginPath();
  if (context.roundRect) {
    context.roundRect(x1, y1, w, h, radius);
  } else {
    context.rect(x1, y1, w, h);
  }
  context.stroke();
  context.restore();
};

/**
 * The warning drawn over an element the gesture in progress has squeezed
 * to its minimum size: the reason the pointer is no longer being followed.
 * A translucent block that flashes and swells on the refusal beat, in
 * the same colours as a refusing line, so every "this is why" mark on
 * screen pulses together.
 *
 * Axis-aligned bounds even for a rotated element, as with
 * {@link drawAlignmentHighlight} — that is the box the clamp measures.
 */
export const drawMinimumSizeWarning = (
  context: CanvasRenderingContext2D,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  zoom: number,
  theme: AppState["theme"],
  zenModeEnabled: boolean,
  flashRuntime: number,
) => {
  const pad =
    (MIN_SIZE_WARNING_PADDING +
      MIN_SIZE_WARNING_PULSE * flashPhase(flashRuntime)) /
    zoom;
  const color = getRefusalFlashColor(theme, zenModeEnabled, flashRuntime);

  context.save();
  context.fillStyle = color;
  context.globalAlpha = MIN_SIZE_WARNING_FILL_OPACITY;
  context.fillRect(x1 - pad, y1 - pad, x2 - x1 + pad * 2, y2 - y1 + pad * 2);
  context.restore();
};

/**
 * The border drawn on an anchor under its warning anvil. On a refusing one
 * it flashes and thickens on the refusal beat, as
 * {@link drawMinimumSizeWarning} does: the anvil over the element says *that*
 * it is an anchor in the way, and the border, with the anvil's own outline,
 * is what pulses with the lines naming it. On a permitting one `flashRuntime`
 * is null, and the border holds still where the flash rests. A translucent
 * border rather than a block, so the anvil inside it stays legible.
 */
export const drawAnchorWarningBorder = (
  context: CanvasRenderingContext2D,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  zoom: number,
  theme: AppState["theme"],
  zenModeEnabled: boolean,
  flashRuntime: number | null,
) => {
  const runtime = flashRuntime ?? 0;

  context.save();
  context.globalAlpha = ANCHOR_WARNING_BORDER_OPACITY;
  context.strokeStyle = getRefusalFlashColor(theme, zenModeEnabled, runtime);
  context.lineWidth =
    (ANCHOR_WARNING_BORDER_WIDTH +
      ANCHOR_WARNING_BORDER_PULSE * flashPhase(runtime)) /
    zoom;
  context.lineJoin = "round";
  context.setLineDash([]);
  context.strokeRect(x1, y1, x2 - x1, y2 - y1);
  context.restore();
};

// ---------------------------------------------------------------------------
// Line marks
// ---------------------------------------------------------------------------

/**
 * The wash behind an indicator line the pointer's badge belongs to — the
 * line's own {@link drawBadgeHoverHalo}, spread along it instead of round
 * a point, so hovering the badge lights the whole assertion rather than
 * just the chip that names it.
 *
 * Always solid, whatever dash the line above carries: a dashed halo would
 * read as a second, thicker guide rather than as backing for the one
 * already there. Butt caps, so it stops exactly where the line does — the
 * line's ends are its anchor points, and a cap overhanging them would put
 * colour past the thing being marked.
 */
export const drawIndicatorLineHalo = (
  context: CanvasRenderingContext2D,
  from: readonly [number, number],
  to: readonly [number, number],
  zoom: number,
  color: string,
) => {
  context.save();
  context.globalAlpha = LINE_HOVER_HALO_OPACITY;
  context.strokeStyle = color;
  context.lineWidth =
    getIndicatorLineWidth(zoom) + (LINE_HOVER_HALO_WIDTH * 2) / zoom;
  context.lineCap = "butt";
  context.setLineDash([]);
  context.beginPath();
  context.moveTo(from[0], from[1]);
  context.lineTo(to[0], to[1]);
  context.stroke();
  context.restore();
};

/**
 * The X marking a point an indicator line is anchored to — an element
 * corner or centre. Always solid, whatever dash the line it belongs to
 * carries: it is a couple of px across and would disappear into the gaps.
 */
export const drawIndicatorCross = (
  context: CanvasRenderingContext2D,
  x: number,
  y: number,
  zoom: number,
  zenModeEnabled = false,
) => {
  const size =
    (zenModeEnabled
      ? INDICATOR_CROSS_SIZE * ZEN_MODE_EMPHASIS
      : INDICATOR_CROSS_SIZE) / zoom;
  context.save();
  context.setLineDash([]);
  context.beginPath();
  context.moveTo(x - size, y - size);
  context.lineTo(x + size, y + size);
  context.moveTo(x + size, y - size);
  context.lineTo(x - size, y + size);
  context.stroke();
  context.restore();
};

/**
 * The tick capping one end of a gap measurement, perpendicular to the
 * axis the gap runs along. Solid for the same reason the cross is: these
 * are the measurement's endpoints.
 */
export const drawGapEndCap = (
  context: CanvasRenderingContext2D,
  x: number,
  y: number,
  axis: "x" | "y",
  zoom: number,
) => {
  const cap = GAP_CAP_SIZE / zoom;
  context.save();
  context.setLineDash([]);
  context.beginPath();
  if (axis === "x") {
    context.moveTo(x, y - cap);
    context.lineTo(x, y + cap);
  } else {
    context.moveTo(x - cap, y);
    context.lineTo(x + cap, y);
  }
  context.stroke();
  context.restore();
};

/**
 * Upstream's midpoint mark for a gap: a pair of short ticks straddling
 * the centre, half the height of the end caps. It is what tells a gap
 * line apart from an alignment line at a glance, so a span with no badge
 * to occupy its middle needs it — where a badge *is* drawn the ticks
 * would only hide behind the disc.
 */
export const drawGapMidpointTicks = (
  context: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  axis: "x" | "y",
  zoom: number,
) => {
  const cap = GAP_CAP_SIZE / zoom;
  const half = cap * GAP_TICK_HALF_HEIGHT;
  const spread = cap * GAP_TICK_SPREAD;

  context.save();
  context.setLineDash([]);
  for (const offset of [-spread, spread]) {
    context.beginPath();
    if (axis === "x") {
      context.moveTo(cx + offset, cy - half);
      context.lineTo(cx + offset, cy + half);
    } else {
      context.moveTo(cx - half, cy + offset);
      context.lineTo(cx + half, cy + offset);
    }
    context.stroke();
  }
  context.restore();
};

// ---------------------------------------------------------------------------
// Anchor anvils
// ---------------------------------------------------------------------------

// Calculate the anvil's height given an element's shorter side.
export const getAnchorIconSize = (
  minDimension: number,
  zoom: number,
): number =>
  Math.min(
    Math.max(minDimension * ANCHOR_ICON_SIZE_RATIO, ANCHOR_ICON_MIN_SIZE / zoom),
    ANCHOR_ICON_MAX_SIZE / zoom,
  );

// An anvil centred on (cx, cy) and `size` tall
const drawAnvil = (
  context: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  size: number,
  color: string,
  lineWidth: number,
  filled: boolean,
) => {
  context.save();
  context.strokeStyle = color;
  context.fillStyle = color;
  context.lineWidth = lineWidth;
  context.lineJoin = "round";

  context.beginPath();
  ANVIL_PATH.forEach(([dx, dy], i) => {
    const x = cx + dx * size;
    const y = cy + dy * size;
    if (i === 0) {
      context.moveTo(x, y);
    } else {
      context.lineTo(x, y);
    }
  });
  context.closePath();

  // Cased first, so the anvil sits on top of its own outline rather than
  // being ringed by it.
  context.save();
  context.globalAlpha *= ANCHOR_CASING_OPACITY;
  context.strokeStyle = ANCHOR_CASING_COLOR;
  context.lineWidth =
    lineWidth + Math.max(size * ANCHOR_CASING_RATIO, 1) * 2;
  context.stroke();
  context.restore();

  if (filled) {
    context.fill();
    // stroke too, so the filled anvil reads at the same outer size as
    // the hollow one rather than shrinking by half a line width
    context.stroke();
  } else {
    context.stroke();
  }

  context.restore();
};

// A large, translucent anvil centred on and scaled to an element
const drawAnchorOverlay = (
  context: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  size: number,
  color: string,
  anchored: boolean,
  hovered: boolean,
) => {
  const ratio = hovered ? ANCHOR_LINE_RATIO_HOVER : ANCHOR_LINE_RATIO;
  context.save();
  context.globalAlpha = anchored
    ? ANCHOR_OVERLAY_OPACITY
    : ANCHOR_OVERLAY_OPACITY * INACTIVE_ICON_OPACITY;
  drawAnvil(context, cx, cy, size, color, Math.max(size * ratio, 1), anchored);
  context.restore();
};

// The anchor button which can be clicked
export const drawAnchorOverlayButton = (
  context: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  size: number,
  anchored: boolean,
  hovered: boolean,
) => {
  drawAnchorOverlay(
    context,
    cx,
    cy,
    size,
    ANCHOR_BUTTON_COLOR,
    anchored,
    hovered,
  );
};

// The anchor warning shown mid-gesture on an anchored element that is
// standing in the way of the drag or resize the user is attempting.
//
// Always filled and at full overlay strength, whether the anchor is
// refusing the gesture outright or merely the reason a partner had to
// stretch rather than move: the element is anchored in both cases, and
// that is what the anvil is reporting. The flashing border on the element
// (`drawAnchorWarningBorder`) is what marks a refusal.
//
// Hence this doesn't route through `drawAnchorOverlay`, whose `anchored`
// flag ties the fill to the opacity. That pairing is right for the
// button, where hollow means "not anchored"; here it would fade an anchor
// that is very much anchored.
//
// On a refusing anchor `flashRuntime` is set, and the anvil's outline pulses
// with that border, from the button's resting weight up to
// `ANCHOR_LINE_RATIO_FLASH`. Otherwise it holds the hovered weight.
export const drawAnchorOverlayWarning = (
  context: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  size: number,
  theme: AppState["theme"],
  zenModeEnabled: boolean,
  flashRuntime: number | null,
) => {
  const light = theme === THEME.LIGHT || zenModeEnabled;
  const ratio =
    flashRuntime === null
      ? ANCHOR_LINE_RATIO_HOVER
      : ANCHOR_LINE_RATIO +
        (ANCHOR_LINE_RATIO_FLASH - ANCHOR_LINE_RATIO) *
          flashPhase(flashRuntime);

  context.save();
  context.globalAlpha = ANCHOR_OVERLAY_OPACITY;
  drawAnvil(
    context,
    cx,
    cy,
    size,
    light ? ANCHOR_WARNING_COLOR_LIGHT : ANCHOR_WARNING_COLOR_DARK,
    Math.max(size * ratio, 1),
    true,
  );
  context.restore();
};
