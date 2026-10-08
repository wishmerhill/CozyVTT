// ============================================
// Dynamic lighting layer — opaque darkness with the coverage mask
// subtracted (offscreen compositing: bright 1.0, dim 0.5, dim + dim =
// bright), warm token/light glows, and the DM's light-source icons.
//
// Pure: no React. The two offscreen canvases persist between frames
// (allocating ~5MB per frame causes GC jank), so the caller passes
// mutable holders that this module fills/reuses.
// ============================================

import type { Token } from '@/types';
import type { LightSource } from '@/types/walls';
import type { EnvironmentType } from '@/types/ambientLighting';
import { DEFAULT_WINDOW_LIGHT_RADIUS_CELLS, OUTDOOR_HAZE_MIN_OPACITY, NIGHT_LIGHT_SPILL_RADIUS_CELLS, DEFAULT_DARKVISION_OPACITY, DARKVISION_OVERLAY_MAX_OPACITY } from '@/types/ambientLighting';
import { gridYToCentrePx } from '../coords';
import type { LightToolMode } from '@/components/campaign/DmLightControls';
import { mapSizePx, type Viewport } from './types';
import type { VisionSource, WindowLightSource } from '../vision';

/** Mutable holder for a persistent offscreen canvas (a React ref works). */
export interface CanvasHolder {
  current: HTMLCanvasElement | null;
}

/**
 * Resolved ambient settings for the current map, as MapCanvas derives them
 * from Map.environmentType/ambientLightPreset/ambientColor/ambientOpacity.
 * "indoor" ignores color/opacity entirely — see the outdoor branch below for
 * why only outdoor needs them.
 */
export interface AmbientDrawConfig {
  environmentType: EnvironmentType;
  /** Tint applied to the outdoor "in line-of-sight but unlit" zone. */
  color: string;
  /** 0 (day — no tint) .. 1 (moonless night) opacity of that tint. Indoor ignores this. */
  opacity: number;
}

const DEFAULT_AMBIENT: AmbientDrawConfig = { environmentType: 'indoor', color: '#000000', opacity: 1 };

function hexToRgb(hex: string): [number, number, number] {
  return [
    parseInt(hex.slice(1, 3), 16) || 0,
    parseInt(hex.slice(3, 5), 16) || 0,
    parseInt(hex.slice(5, 7), 16) || 0,
  ];
}

export interface LightingDrawState {
  /** Tokens whose vision contributes coverage (the viewer's tokens). */
  myTokens: readonly Token[];
  enabledLights: readonly LightSource[];
  /** Precomputed via computeVisionState — order must match inputs. */
  tokenVision: readonly VisionSource[];
  /**
   * Line of sight per viewer token, unbounded by sight radius. Light is only
   * allowed to reveal ground inside this — see the clip below.
   */
  tokenSight: readonly VisionSource[];
  lightVision: readonly VisionSource[];
  /** Darkvision polygons for tokens that have darkvisionRadius set.
   *  These reveal the area dim/desaturated when no light source covers it —
   *  see `darkvisionOpacity` below and the "Darkvision-only overlay" pass. */
  darkvision: readonly VisionSource[];
  /**
   * Global dial (0.0–1.0) for the flat gray wash painted over ground a token
   * can only make out via its own darkvisionRadius (no real light covering
   * it) — the map itself is always fully revealed there; this only controls
   * how strongly it reads as desaturated/dim rather than lit. Rescaled onto
   * 0..DARKVISION_OVERLAY_MAX_OPACITY for the actual alpha used, so even a
   * DM-set 100% keeps the map legible. Defaults to DEFAULT_DARKVISION_OPACITY
   * when omitted. Applies uniformly to every token in `darkvision` — the DM
   * sets one value for the whole map, not per-token.
   */
  darkvisionOpacity?: number;
  /**
   * Window/open-door ambient light sources (see VisionState.windowLight).
   * Only drawn outdoors — empty (or omitted) elsewhere.
   */
  windowLight?: readonly WindowLightSource[];
  /** Persistent offscreen canvases (fog composite + light coverage + sight mask). */
  lightingCanvas: CanvasHolder;
  coverageCanvas: CanvasHolder;
  lightCanvas: CanvasHolder;
  /**
   * Persistent raster of the LOS union (tokenSight), used to gate the
   * window/open-door beam below to what the viewer can actually see into —
   * it no longer widens the base fog reveal itself (see the window-light
   * pass's comment). Optional — omitting it (as the older unit tests do)
   * falls back to a throwaway canvas, which only costs a bit of GC pressure
   * on a path that no longer matters once the environment is "indoor".
   */
  sightMaskCanvas?: CanvasHolder;
  /**
   * Persistent raster of the window-light falloff mask, snapshotted before
   * `lightCanvas` is reused as tint-painting scratch. Optional, same
   * throwaway-canvas fallback as `sightMaskCanvas`.
   */
  windowLightMaskCanvas?: CanvasHolder;
  /**
   * Persistent raster of the night light-spill kill mask (see the "Night
   * light spill cap" pass). Optional, same throwaway-canvas fallback as
   * `sightMaskCanvas`.
   */
  nightSpillMaskCanvas?: CanvasHolder;
  /** Defaults to indoor/opaque-black when omitted — the pre-Phase-B behavior. */
  ambient?: AmbientDrawConfig;
  /**
   * Explored memory: one pixel per grid cell, alpha 1 where the viewer has
   * been, or null when there is nothing to remember. Remembered ground shows
   * as a grey, darker copy of the terrain until it is in sight again.
   */
  explored?: HTMLCanvasElement | null;
  /** The terrain canvas, the same size as the screen, copied for the memory pass. */
  terrainCanvas?: HTMLCanvasElement | null;
  /** Two screen-sized scratch canvases for the memory pass, allocated on first use. */
  memoryMaskCanvas?: CanvasHolder;
  memoryCanvas?: CanvasHolder;
}

function ensureCanvas(holder: CanvasHolder, w: number, h: number): HTMLCanvasElement {
  if (!holder.current || holder.current.width !== w || holder.current.height !== h) {
    holder.current = document.createElement('canvas');
    holder.current.width = w;
    holder.current.height = h;
  }
  return holder.current;
}

/**
 * Player-view darkness pass. Assumes the caller has already decided the
 * viewer should see fog (actual player, or DM in preview mode).
 */
export function drawDynamicLighting(
  ctx: CanvasRenderingContext2D,
  state: LightingDrawState,
  viewport: Viewport
): void {
  const { w: mapWidthPx, h: mapHeightPx } = mapSizePx(viewport);

  if (state.myTokens.length === 0 && state.enabledLights.length === 0) {
    // No tokens and no lights → full darkness
    ctx.save();
    ctx.fillStyle = 'rgba(15, 12, 25, 1)';
    ctx.fillRect(0, 0, mapWidthPx, mapHeightPx);
    ctx.restore();
    return;
  }

  const ambient = state.ambient ?? DEFAULT_AMBIENT;
  const isOutdoor = ambient.environmentType === 'outdoor';
  // Slider is 0..1; rescale onto 0..DARKVISION_OVERLAY_MAX_OPACITY so even a
  // DM-set 100% never paints the wash opaque enough to hide map detail.
  const darkvisionOpacity = (state.darkvisionOpacity ?? DEFAULT_DARKVISION_OPACITY) * DARKVISION_OVERLAY_MAX_OPACITY;

  const offscreen = ensureCanvas(state.lightingCanvas, mapWidthPx, mapHeightPx);
  const offCtx = offscreen.getContext('2d')!;
  // Must clear before reuse — persists between frames
  offCtx.clearRect(0, 0, mapWidthPx, mapHeightPx);

  // ── Light coverage offscreen ────────────────────────────────────
  // Per-pixel "light intensity" map: alpha 1.0 = bright, 0.5 = dim,
  // 0 = dark. Token vision and bright zones contribute alpha 1.0; dim
  // zones contribute 0.5. Alphas sum via 'lighter' compositing and are
  // clamped at 1.0 — so two overlapping dim zones (0.5 + 0.5) become
  // bright. This is the "dim overlap → bright" house rule.
  const coverage = ensureCanvas(state.coverageCanvas, mapWidthPx, mapHeightPx);
  const covCtx = coverage.getContext('2d')!;
  covCtx.clearRect(0, 0, mapWidthPx, mapHeightPx);
  covCtx.globalCompositeOperation = 'lighter';
  covCtx.fillStyle = 'rgba(255, 255, 255, 1)';

  /** Trace a visibility polygon as a path on the given context. */
  const tracePoly = (c: CanvasRenderingContext2D, poly: VisionSource['poly']) => {
    c.beginPath();
    c.moveTo(poly.points[0].x, poly.points[0].y);
    for (let i = 1; i < poly.points.length; i++) c.lineTo(poly.points[i].x, poly.points[i].y);
    c.closePath();
  };

  // ── Light coverage, on its own canvas ───────────────────────────
  // Built separately so it can be intersected with the viewer's line of sight
  // before it joins the coverage mask.
  //
  // Clipping a light to its OWN polygon gives it wall shadows, which is
  // necessary but not sufficient: it says where the light falls, not who can
  // see where it falls. Adding that straight to the coverage mask meant any lit
  // ground anywhere was subtracted from the fog, so a lamp inside a sealed room
  // lit that room for a player standing outside it. Light reveals what you
  // could already have seen; it never sees on your behalf.
  const lightLayer = ensureCanvas(state.lightCanvas, mapWidthPx, mapHeightPx);
  const lightCtx = lightLayer.getContext('2d')!;
  lightCtx.clearRect(0, 0, mapWidthPx, mapHeightPx);
  lightCtx.globalCompositeOperation = 'lighter';

  for (let li = 0; li < state.enabledLights.length; li++) {
    const light = state.enabledLights[li];
    const poly = state.lightVision[li]?.poly;
    if (!poly || poly.points.length < 3) continue;

    const dimRadiusPx = light.dimRadius * viewport.gridSize;
    const brightRadiusPx = light.brightRadius * viewport.gridSize;
    if (dimRadiusPx <= 0 && brightRadiusPx <= 0) continue;

    lightCtx.save();
    tracePoly(lightCtx, poly);
    lightCtx.clip();

    // Each zone adds half, so inside the bright radius the two make a whole.
    // Its edge fades over a band centred on the radius, so bright blends into
    // dim and dim into dark, where a hard circle read as a sticker on the map.
    // Only the picture is feathered: which tokens are seen is decided by the
    // radii themselves (visibilityRule).
    const zone = (radiusPx: number) => {
      const band = Math.min(viewport.gridSize * 0.6, radiusPx * 0.35);
      const inner = radiusPx - band / 2;
      const outer = radiusPx + band / 2;
      const fade = lightCtx.createRadialGradient(light.x, light.y, inner, light.x, light.y, outer);
      fade.addColorStop(0, 'rgba(255, 255, 255, 0.5)');
      fade.addColorStop(1, 'rgba(255, 255, 255, 0)');
      lightCtx.fillStyle = fade;
      lightCtx.beginPath();
      lightCtx.arc(light.x, light.y, outer, 0, Math.PI * 2);
      lightCtx.fill();
    };
    if (dimRadiusPx > 0) zone(dimRadiusPx);
    if (brightRadiusPx > 0) zone(brightRadiusPx);
    lightCtx.restore();
  }

  // ── Night light spill cap ────────────────────────────────────────
  // An indoor light source shining through a window/open-door gap would
  // otherwise reach as far outdoors as its own dimRadius allows — at night
  // that reads as a searchlight beam shooting out of the building rather
  // than a lit window seen from outside. Reuses `state.windowLight`'s
  // geometry (it's already exactly "every ambient-light-gap segment on this
  // outdoor map", computed once for the beam-in pass above) — cap each
  // gap's OUTWARD side (the negation of the beam-in pass's inward normal)
  // to NIGHT_LIGHT_SPILL_RADIUS_CELLS by cutting everything farther out
  // from the light layer before it can reveal any fog or be seen. Day is
  // unaffected: ambient.opacity is 0, the exterior's already lit, nothing
  // to cap.
  if (isOutdoor && ambient.opacity > 0 && state.windowLight && state.windowLight.length > 0) {
    const spillPx = NIGHT_LIGHT_SPILL_RADIUS_CELLS * viewport.gridSize;
    const farPx = mapWidthPx + mapHeightPx; // guaranteed past any map edge

    const killMask = ensureCanvas(state.nightSpillMaskCanvas ?? { current: null }, mapWidthPx, mapHeightPx);
    const killCtx = killMask.getContext('2d')!;
    killCtx.clearRect(0, 0, mapWidthPx, mapHeightPx);
    killCtx.fillStyle = 'rgba(255, 255, 255, 1)';
    for (const { x1, y1, x2, y2, nx, ny } of state.windowLight) {
      const ox = -nx, oy = -ny; // outward = opposite of the inward normal
      killCtx.beginPath();
      killCtx.moveTo(x1 + ox * spillPx, y1 + oy * spillPx);
      killCtx.lineTo(x2 + ox * spillPx, y2 + oy * spillPx);
      killCtx.lineTo(x2 + ox * farPx, y2 + oy * farPx);
      killCtx.lineTo(x1 + ox * farPx, y1 + oy * farPx);
      killCtx.closePath();
      killCtx.fill();
    }

    lightCtx.globalCompositeOperation = 'destination-out';
    lightCtx.drawImage(killMask, 0, 0);
    lightCtx.globalCompositeOperation = 'source-over';
  }

  // Keep only the lit ground the viewer actually has line of sight to.
  //
  // The union of the sight polygons is built on the coverage canvas first,
  // borrowed as scratch — it is about to be cleared and rebuilt anyway, and a
  // fourth full-map canvas would cost real memory on a large map. The union has
  // to be assembled before the intersection rather than applied polygon by
  // polygon: a second `destination-in` would erase what the first had kept,
  // leaving only the overlap of two tokens' views instead of their sum.
  covCtx.globalCompositeOperation = 'source-over';
  for (const { poly } of state.tokenSight) {
    if (poly.points.length >= 3) {
      tracePoly(covCtx, poly);
      covCtx.fill();
    }
  }

  // Snapshot the LOS union now, before `coverage` gets cleared and rebuilt as
  // the radius-limited mask below. The window/open-door beam (further down)
  // needs this wider boundary to gate its own reveal against what the viewer
  // can actually see into — not the narrower "coverage" that follows. Skipped
  // indoors: nothing downstream reads it, and allocating a canvas nobody uses
  // is pure waste on the common (indoor) path.
  let sightMask: HTMLCanvasElement | null = null;
  if (isOutdoor) {
    sightMask = ensureCanvas(state.sightMaskCanvas ?? { current: null }, mapWidthPx, mapHeightPx);
    const sightMaskCtx = sightMask.getContext('2d')!;
    sightMaskCtx.clearRect(0, 0, mapWidthPx, mapHeightPx);
    sightMaskCtx.drawImage(coverage, 0, 0);
  }

  lightCtx.globalCompositeOperation = 'destination-in';
  lightCtx.drawImage(coverage, 0, 0);
  lightCtx.globalCompositeOperation = 'source-over';

  // ── Coverage mask proper ────────────────────────────────────────
  covCtx.clearRect(0, 0, mapWidthPx, mapHeightPx);
  covCtx.globalCompositeOperation = 'lighter';

  // Token vision → bright (alpha 1.0) within the visibility polygon. This is
  // what a token makes out unaided, so it is not gated on light — EXCEPT for
  // a token with darkvisionRadius set: darkvision ground is a subset of this
  // same polygon (see vision.ts's clamp), so including it here would always
  // fully reveal it before the "Darkvision-only overlay" pass below ever got
  // a non-lit pixel to work with. Such a token's unconditional reveal comes
  // from real light only (`lightLayer`, added below); its darkvisionRadius
  // reach is handled dim/desaturated instead.
  for (let i = 0; i < state.tokenVision.length; i++) {
    if ((state.myTokens[i]?.darkvisionRadius ?? 0) > 0) continue;
    const { poly } = state.tokenVision[i];
    if (poly.points.length >= 3) {
      tracePoly(covCtx, poly);
      covCtx.fill();
    }
  }

  // ...then the light the viewer can see, added on top.
  covCtx.drawImage(lightLayer, 0, 0);
  covCtx.globalCompositeOperation = 'source-over';

  // ── Explored memory: remembered ground as a grey, darker copy ───
  // Canvas blend modes act within one canvas, and this overlay is transparent
  // where the map is, so the remembered tier is a desaturated, darkened copy
  // of the terrain canvas, kept only where the viewer has been and cannot
  // see now. Screen-sized, in screen space; skipped when nothing is
  // remembered, which is every DM view and every unlit map.
  // What the viewer sees right now, in this lighting model: the coverage mask
  // (dim areas are 0.5 alpha, so three subtractions leave 12.5%, visually
  // nothing), plus darkvision ground and, outdoors, the hazy line of sight.
  // None of that is memory.
  const subtractSeenNow = (target: CanvasRenderingContext2D) => {
    target.globalCompositeOperation = 'destination-out';
    for (let i = 0; i < 3; i++) target.drawImage(coverage, 0, 0);
    if (sightMask) target.drawImage(sightMask, 0, 0);
    target.fillStyle = 'rgba(255, 255, 255, 1)';
    for (const { poly } of state.darkvision) {
      if (poly.points.length >= 3) {
        tracePoly(target, poly);
        target.fill();
      }
    }
    target.globalCompositeOperation = 'source-over';
  };

  if (state.explored && state.terrainCanvas && state.memoryMaskCanvas && state.memoryCanvas) {
    const sw = state.terrainCanvas.width;
    const sh = state.terrainCanvas.height;

    const mask = ensureCanvas(state.memoryMaskCanvas, sw, sh);
    const maskCtx = mask.getContext('2d')!;
    maskCtx.setTransform(1, 0, 0, 1, 0, 0);
    maskCtx.clearRect(0, 0, sw, sh);
    maskCtx.imageSmoothingEnabled = false;
    maskCtx.translate(viewport.panOffset.x, viewport.panOffset.y);
    maskCtx.scale(viewport.zoom, viewport.zoom);
    maskCtx.drawImage(state.explored, 0, 0, mapWidthPx, mapHeightPx);
    subtractSeenNow(maskCtx);
    maskCtx.setTransform(1, 0, 0, 1, 0, 0);

    const memory = ensureCanvas(state.memoryCanvas, sw, sh);
    const memCtx = memory.getContext('2d')!;
    memCtx.setTransform(1, 0, 0, 1, 0, 0);
    memCtx.clearRect(0, 0, sw, sh);
    memCtx.drawImage(state.terrainCanvas, 0, 0);
    memCtx.globalCompositeOperation = 'saturation';
    memCtx.fillStyle = '#808080';
    memCtx.fillRect(0, 0, sw, sh);
    memCtx.globalCompositeOperation = 'source-over';
    memCtx.fillStyle = 'rgba(15, 12, 25, 0.65)';
    memCtx.fillRect(0, 0, sw, sh);
    memCtx.globalCompositeOperation = 'destination-in';
    memCtx.drawImage(mask, 0, 0);
    memCtx.globalCompositeOperation = 'source-over';

    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.drawImage(memory, 0, 0);
    ctx.restore();
  }

  // ── Build fog with coverage subtracted ──────────────────────────
  offCtx.fillStyle = 'rgba(15, 12, 25, 0.95)';
  offCtx.fillRect(0, 0, mapWidthPx, mapHeightPx);

  // ── Outdoor ambient reveal ──────────────────────────────────────
  // Outdoors, visibility isn't capped at a fixed sight radius the way a
  // dungeon corridor is — the sky itself is the light source, so open ground
  // is visible for as far as line of sight actually reaches (walls or the
  // map edge). Clear the whole LOS union first...
  if (isOutdoor && sightMask) {
    offCtx.globalCompositeOperation = 'destination-out';
    offCtx.drawImage(sightMask, 0, 0);
    offCtx.globalCompositeOperation = 'source-over';

    // ...then repaint the ambient tint back over the LOS area only, so it
    // reads as a soft haze rather than fully revealed. Uses
    // OUTDOOR_HAZE_MIN_OPACITY as a floor under the preset's own opacity —
    // the "day" preset's own opacity is 0, but painting literally nothing
    // would leave that LOS area fully crisp, including the far side of an
    // entire room the instant a token has LOS into it, rather than needing
    // the token to actually approach (within its own light/sight radius,
    // punched fully clear below) to make it out in detail.
    //
    // NOTE: this necessarily also reveals (now hazily, not fully) any
    // wall-enclosed outdoor pocket (a walled courtyard, a walled garden) the
    // instant a token can see into it, same as the open field around it —
    // the wall data model has no way to mark such a pocket as a roofed
    // interior that should stay pitch dark like a dungeon room instead. See
    // the memory this note replaces for the full back-and-forth; re-raised
    // and settled on the haze floor (rather than reverting to indoor-style
    // radius-only reveal) on 2026-09-08.
    //
    // Reuses `lightLayer` as scratch: its content was already copied into
    // `coverage` above and is not read again this frame.
    const [ar, ag, ab] = hexToRgb(ambient.color);
    const hazeOpacity = Math.max(ambient.opacity, OUTDOOR_HAZE_MIN_OPACITY);
    lightCtx.clearRect(0, 0, mapWidthPx, mapHeightPx);
    lightCtx.fillStyle = `rgba(${ar}, ${ag}, ${ab}, ${hazeOpacity})`;
    lightCtx.fillRect(0, 0, mapWidthPx, mapHeightPx);
    lightCtx.globalCompositeOperation = 'destination-in';
    lightCtx.drawImage(sightMask, 0, 0);
    lightCtx.globalCompositeOperation = 'source-over';
    offCtx.drawImage(lightLayer, 0, 0);
  }

  // ── Window/open-door ambient light beams ────────────────────────
  // Outdoor daylight/moonlight spilling through a window or open door into
  // a room. The beam's own shape/falloff is computed independent of any
  // token's position (a sunlit room reads as lit even with nobody in it),
  // but — unlike that computation — the fog reveal it produces is NOT
  // allowed to bypass the viewer's line of sight: a room across the map
  // must not pop out of the fog just because it happens to have a window.
  // The falloff mask is gated against `sightMask` (the same LOS union used
  // for the outdoor ambient tint above) before it ever touches the fog.
  // Placed before the token/light clarity punch below so a token standing
  // in the beam still reads as fully lit rather than re-dimmed by the
  // beam's own tint.
  if (isOutdoor && state.windowLight && state.windowLight.length > 0) {
    const radiusPx = DEFAULT_WINDOW_LIGHT_RADIUS_CELLS * viewport.gridSize;

    // Falloff mask: one soft rectangular beam per window, projected along
    // the segment's precomputed inward normal (perpendicular to the window,
    // already oriented toward the building interior by `pickInwardNormal` in
    // vision.ts) rather than a point-source circle radiating in every
    // direction — sunlight through a window falls across the floor as a
    // strip aimed into the room, not a spotlight disc splitting its glow
    // between the room and the already-lit yard outside. Each beam is
    // wall-clipped to that window's own raycasted polygon so it can't bleed
    // through a solid wall into an unrelated room. 'lighter' sums
    // overlapping beams.
    lightCtx.clearRect(0, 0, mapWidthPx, mapHeightPx);
    lightCtx.globalCompositeOperation = 'lighter';
    for (const { poly, x1, y1, x2, y2, nx, ny } of state.windowLight) {
      if (poly.points.length < 3) continue;

      lightCtx.save();
      tracePoly(lightCtx, poly);
      lightCtx.clip();

      // Rectangle starting at the window's own line and extending radiusPx
      // inward along the normal — width comes from the segment itself.
      lightCtx.beginPath();
      lightCtx.moveTo(x1, y1);
      lightCtx.lineTo(x2, y2);
      lightCtx.lineTo(x2 + nx * radiusPx, y2 + ny * radiusPx);
      lightCtx.lineTo(x1 + nx * radiusPx, y1 + ny * radiusPx);
      lightCtx.closePath();

      // Linear (not radial) falloff along the normal: brightest right at the
      // window's own line, fading to nothing radiusPx into the room. Softer
      // peak alpha than a light source's own glow — this is spill, not a
      // lamp.
      const grad = lightCtx.createLinearGradient(
        x1, y1,
        x1 + nx * radiusPx, y1 + ny * radiusPx
      );
      grad.addColorStop(0, 'rgba(255, 255, 255, 0.45)');
      grad.addColorStop(1, 'rgba(255, 255, 255, 0)');
      lightCtx.fillStyle = grad;
      lightCtx.fill();
      lightCtx.restore();
    }
    lightCtx.globalCompositeOperation = 'source-over';

    // Snapshot the falloff mask before `lightCtx` is cleared and reused
    // below for tint painting (same reason `sightMask` is snapshotted above).
    const windowMask = ensureCanvas(state.windowLightMaskCanvas ?? { current: null }, mapWidthPx, mapHeightPx);
    const windowMaskCtx = windowMask.getContext('2d')!;
    windowMaskCtx.clearRect(0, 0, mapWidthPx, mapHeightPx);
    windowMaskCtx.drawImage(lightLayer, 0, 0);

    // Gate the reveal to the viewer's line of sight. `sightMask` is always
    // set here — it's built above under the same `isOutdoor` condition this
    // whole block is nested in — but the null check keeps the type honest.
    if (sightMask) {
      windowMaskCtx.globalCompositeOperation = 'destination-in';
      windowMaskCtx.drawImage(sightMask, 0, 0);
      windowMaskCtx.globalCompositeOperation = 'source-over';
    }

    // Reveal the fog proportionally to the (now LOS-gated) falloff — full
    // clarity right at the window, fading back to darkness by the edge of
    // the radius, and never past what the viewer could already see.
    offCtx.globalCompositeOperation = 'destination-out';
    offCtx.drawImage(windowMask, 0, 0);
    offCtx.globalCompositeOperation = 'source-over';

    // Tint the revealed beam with the resolved ambient color/opacity so it
    // reads as sunlight/moonlight rather than a colorless hole in the fog.
    // Day's opacity is 0, so this paints nothing and the beam simply stays
    // fully clear.
    if (ambient.opacity > 0) {
      const [ar, ag, ab] = hexToRgb(ambient.color);
      lightCtx.clearRect(0, 0, mapWidthPx, mapHeightPx);
      lightCtx.fillStyle = `rgba(${ar}, ${ag}, ${ab}, ${ambient.opacity})`;
      lightCtx.fillRect(0, 0, mapWidthPx, mapHeightPx);
      lightCtx.globalCompositeOperation = 'destination-in';
      lightCtx.drawImage(windowMask, 0, 0);
      lightCtx.globalCompositeOperation = 'source-over';
      offCtx.drawImage(lightLayer, 0, 0);
    }
  }

  // Punch the crisp zone: token sight radius + light coverage the viewer can
  // see. This is the only fog subtraction there is, indoors or outdoors —
  // sightRadius/darkvisionRadius/lightEmit is the sole bound on what a token
  // reveals (the window/open-door beam above is the one exception, and it
  // carries its own fixed radius).
  offCtx.globalCompositeOperation = 'destination-out';
  offCtx.drawImage(coverage, 0, 0);
  if (state.explored && state.terrainCanvas && state.memoryMaskCanvas && state.memoryCanvas) {
    // Remembered ground out of sight is dimmed by the memory pass above, not
    // blacked out here. Only out of sight: ground in sight is remembered too,
    // and taking all of it out of the darkness left dim light as clear as
    // bright. The light layer is spent by now and serves as scratch: the
    // explored raster, less what is in sight, as the memory mask is built.
    lightCtx.globalCompositeOperation = 'source-over';
    lightCtx.clearRect(0, 0, mapWidthPx, mapHeightPx);
    lightCtx.imageSmoothingEnabled = false;
    lightCtx.drawImage(state.explored, 0, 0, mapWidthPx, mapHeightPx);
    lightCtx.imageSmoothingEnabled = true;
    subtractSeenNow(lightCtx);
    offCtx.drawImage(lightLayer, 0, 0);
  }
  offCtx.globalCompositeOperation = 'source-over';

  // ── Darkvision-only overlay (flat desaturation, no glow) ─────────
  // Ground revealed by darkvision but NOT covered by any real light source
  // is fully cleared (crisp, full detail — darkvision is a sense, not an
  // emitted light, so it never renders as a radial glow/gradient around the
  // token) and then covered by a flat, uniform gray wash. `darkvisionOpacity`
  // here is already rescaled onto 0..DARKVISION_OVERLAY_MAX_OPACITY (see
  // above), so even the DM's slider maxed out at 100% only ever paints a
  // light desaturating tint — the underlying map detail is always there,
  // never re-darkened by fog.
  if (state.darkvision.length > 0) {
    // Build mask: darkvision polygon(s) minus light-covered area (the
    // latter already reads full color from the crisp-zone punch above).
    const mask = document.createElement('canvas');
    mask.width = mapWidthPx;
    mask.height = mapHeightPx;
    const maskCtx = mask.getContext('2d')!;

    maskCtx.fillStyle = 'rgba(255, 255, 255, 1)';
    for (const { poly } of state.darkvision) {
      if (poly.points.length >= 3) {
        tracePoly(maskCtx, poly);
        maskCtx.fill();
      }
    }
    maskCtx.globalCompositeOperation = 'destination-out';
    maskCtx.drawImage(coverage, 0, 0);
    maskCtx.globalCompositeOperation = 'source-over';

    // Fully clear the fog within the mask — darkvision reveals the ground
    // itself (crisp, full detail), it does not merely dim the dark over it.
    // The obscured *reading* comes entirely from the flat gray wash below.
    offCtx.globalCompositeOperation = 'destination-out';
    offCtx.drawImage(mask, 0, 0);
    offCtx.globalCompositeOperation = 'source-over';

    // Recolor the same mask into a flat gray wash (alpha scaling with the
    // same dial) and lay it over the now-crisp ground, so it reads as
    // desaturated rather than fully lit — no radial falloff, uniform alpha
    // across the whole revealed area regardless of distance from the token.
    maskCtx.globalCompositeOperation = 'source-in';
    maskCtx.fillStyle = `rgba(140, 140, 150, ${darkvisionOpacity})`;
    maskCtx.fillRect(0, 0, mapWidthPx, mapHeightPx);
    maskCtx.globalCompositeOperation = 'source-over';
    offCtx.drawImage(mask, 0, 0);
  }

  // Composite onto main canvas with soft blur edge
  ctx.save();
  ctx.filter = 'blur(4px)';
  ctx.drawImage(offscreen, 0, 0);
  ctx.filter = 'none';
  ctx.restore();

  // Cozy torch-glow: warm radial gradient around each controlled token.
  // Skipped outdoors on the "day" preset (opacity 0) — the sun already lights
  // the whole field, so a warm torch-like halo around every token would read
  // as a light source that isn't there.
  const skipTorchGlow = isOutdoor && ambient.opacity <= 0;
  ctx.save();
  if (!skipTorchGlow) for (const token of state.myTokens) {
    const cx = (token.position.x + token.size.width / 2) * viewport.gridSize;
    const cy = gridYToCentrePx(token.position.y, token.size.height, viewport.mapHeight, viewport.gridSize);
    const glowR = Math.max(
      viewport.gridSize * 2,
      (token.sightRadius ?? 3) * viewport.gridSize * 0.25
    );
    const glow = ctx.createRadialGradient(cx, cy, 0, cx, cy, glowR);
    glow.addColorStop(0, 'rgba(255, 200, 100, 0.10)');
    glow.addColorStop(1, 'rgba(255, 200, 100, 0)');
    ctx.fillStyle = glow;
    ctx.beginPath();
    ctx.arc(cx, cy, glowR, 0, Math.PI * 2);
    ctx.fill();
  }

  // Two-zone light glow: bright inner + dim outer. Additive compositing
  // lets overlapping dim zones read as bright.
  //
  // Clipped to the viewer's line of sight for the same reason the coverage mask
  // is. Subtracting the lit ground from the fog was only half of it: this pass
  // paints the warm glow straight onto the canvas, so a lamp sealed in a room
  // still showed as a bright bloom hanging over the wall — telling a player
  // there was a light there, and roughly where, which is most of what the wall
  // was hiding. All the sight polygons go into ONE path so the clip is their
  // union rather than the last one.
  ctx.save();
  ctx.beginPath();
  let clipped = false;
  for (const { poly } of state.tokenSight) {
    if (poly.points.length < 3) continue;
    ctx.moveTo(poly.points[0].x, poly.points[0].y);
    for (let i = 1; i < poly.points.length; i++) ctx.lineTo(poly.points[i].x, poly.points[i].y);
    ctx.closePath();
    clipped = true;
  }
  // No viewer tokens means no line of sight at all, so no light is seen either.
  if (!clipped) ctx.rect(0, 0, 0, 0);
  ctx.clip();

  ctx.globalCompositeOperation = 'lighter';

  for (let li = 0; li < state.enabledLights.length; li++) {
    const light = state.enabledLights[li];
    const lightPoly = state.lightVision[li]?.poly;
    if (!lightPoly || lightPoly.points.length < 3) continue;

    const brightPx = light.brightRadius * viewport.gridSize;
    const dimPx = light.dimRadius * viewport.gridSize;
    if (brightPx <= 0 && dimPx <= brightPx) continue;
    const r = parseInt(light.color.slice(1, 3), 16);
    const g = parseInt(light.color.slice(3, 5), 16);
    const b = parseInt(light.color.slice(5, 7), 16);

    // Nested clip (inside the viewer-sight clip already on `ctx`) to the
    // light's own raycasted polygon — wall-shadows this light's bloom so
    // it can't bleed past a wall into an adjacent room the viewer also
    // happens to see, even though that room is within the outer clip.
    ctx.save();
    tracePoly(ctx, lightPoly);
    ctx.clip();

    if (brightPx > 0) {
      const brightGlow = ctx.createRadialGradient(
        light.x, light.y, 0, light.x, light.y, brightPx
      );
      brightGlow.addColorStop(0, `rgba(${r}, ${g}, ${b}, 0.12)`);
      brightGlow.addColorStop(0.7, `rgba(${r}, ${g}, ${b}, 0.06)`);
      brightGlow.addColorStop(1, `rgba(${r}, ${g}, ${b}, 0)`);
      ctx.fillStyle = brightGlow;
      ctx.beginPath();
      ctx.arc(light.x, light.y, brightPx, 0, Math.PI * 2);
      ctx.fill();
    }

    if (dimPx > brightPx) {
      const dimGlow = ctx.createRadialGradient(
        light.x, light.y, brightPx * 0.8, light.x, light.y, dimPx
      );
      dimGlow.addColorStop(0, `rgba(${r}, ${g}, ${b}, 0.05)`);
      dimGlow.addColorStop(1, `rgba(${r}, ${g}, ${b}, 0)`);
      ctx.fillStyle = dimGlow;
      ctx.beginPath();
      ctx.arc(light.x, light.y, dimPx, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }
  ctx.globalCompositeOperation = 'source-over';
  ctx.restore(); // the sight clip around the light glows
  ctx.restore(); // the token torch-glow save
}

export interface LightIconsDrawState {
  lights: readonly LightSource[];
  selectedLightId: string | null;
  lightMode: LightToolMode;
  /** False in a player preview, which draws nothing here. */
  isDM: boolean;
}

/**
 * The markers the DM selects and moves lights by. They are a DM tool, so they
 * are drawn in the DM's own view only. A player preview leaves them out: at a
 * table watching one projected screen, a marker would show where every light
 * on the map is, lit or not, which is exactly what the darkness is hiding.
 */
export function drawLightIcons(
  ctx: CanvasRenderingContext2D,
  state: LightIconsDrawState,
  viewport: Viewport
): void {
  if (!state.isDM) return;
  ctx.save();
  for (const light of state.lights) {
    const isSelected = state.selectedLightId === light.id;

    // Bright + dim radius circles when in select mode or selected
    if (isSelected || state.lightMode === 'light-select') {
      const enabledColor = light.enabled;
      ctx.save();
      ctx.lineWidth = 1 / viewport.zoom;
      // Dim radius (outer, dashed)
      ctx.setLineDash([4 / viewport.zoom, 4 / viewport.zoom]);
      ctx.beginPath();
      ctx.arc(light.x, light.y, light.dimRadius * viewport.gridSize, 0, Math.PI * 2);
      ctx.strokeStyle = enabledColor ? light.color + '33' : 'rgba(100, 100, 100, 0.2)';
      ctx.stroke();
      // Bright radius (inner, solid)
      ctx.setLineDash([]);
      ctx.beginPath();
      ctx.arc(light.x, light.y, light.brightRadius * viewport.gridSize, 0, Math.PI * 2);
      ctx.strokeStyle = enabledColor ? light.color + '55' : 'rgba(100, 100, 100, 0.3)';
      ctx.stroke();
      ctx.restore();
    }

    // Light icon circle
    const iconR = 8 / viewport.zoom;
    ctx.beginPath();
    ctx.arc(light.x, light.y, iconR, 0, Math.PI * 2);
    ctx.fillStyle = light.enabled ? light.color : '#666666';
    ctx.globalAlpha = light.enabled ? 0.85 : 0.5;
    ctx.fill();
    ctx.strokeStyle = isSelected ? '#ffffff' : 'rgba(0,0,0,0.6)';
    ctx.lineWidth = (isSelected ? 2 : 1) / viewport.zoom;
    ctx.stroke();
    ctx.globalAlpha = 1;

    // Small "disabled" X indicator
    if (!light.enabled) {
      const xLen = 4 / viewport.zoom;
      ctx.beginPath();
      ctx.moveTo(light.x - xLen, light.y - xLen);
      ctx.lineTo(light.x + xLen, light.y + xLen);
      ctx.moveTo(light.x + xLen, light.y - xLen);
      ctx.lineTo(light.x - xLen, light.y + xLen);
      ctx.strokeStyle = 'rgba(255,100,100,0.8)';
      ctx.lineWidth = 1.5 / viewport.zoom;
      ctx.stroke();
    }
  }
  ctx.restore();
}