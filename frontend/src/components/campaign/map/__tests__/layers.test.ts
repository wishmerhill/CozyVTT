/**
 * Pure draw-layer tests.
 *
 * The layers are `(ctx, state, viewport) => void` with no React — so
 * they can be exercised with a recording mock context. These tests
 * assert call shape (what got drawn), not pixels: enough to catch a
 * broken guard (players seeing hidden tokens, fog filling revealed
 * cells) without being brittle about styling.
 */

import { describe, it, expect, vi } from 'vitest';
import { drawGrid } from '../layers/drawGrid';
import { drawFog } from '../layers/drawFog';
import { drawTokens, type TokenDrawState } from '../layers/drawTokens';
import { drawWalls } from '../layers/drawWalls';
import { drawFogSelection, type FogSelectionState } from '../layers/drawOverlays';
import { drawPings, PING_DURATION_MS, type ActivePing, type PingDrawState } from '../layers/drawPings';
import { drawSpiritLayer } from '../layers/drawBackground';
import { drawDynamicLighting, type AmbientDrawConfig } from '../layers/drawLights';
import { computeVisionState } from '../vision';
import type { Viewport } from '../layers/types';
import type { Token } from '@/types';
import { TokenLayer, TokenType } from '@/types';
import type { FogState, WallSegment } from '@/types/walls';
import { OUTDOOR_HAZE_MIN_OPACITY, DEFAULT_DARKVISION_OPACITY, DARKVISION_OVERLAY_MAX_OPACITY } from '@/types/ambientLighting';

// ── Recording mock 2D context ────────────────────────────────────────────────

interface RecordedCall {
  method: string;
  args: unknown[];
}

type MockCtx = CanvasRenderingContext2D & { calls: RecordedCall[] };

function makeMockCtx(): MockCtx {
  const calls: RecordedCall[] = [];
  const record = (method: string) => (...args: unknown[]) => {
    calls.push({ method, args });
  };
  const gradient = { addColorStop: () => {} };
  return {
    calls,
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 0,
    font: '',
    textAlign: 'start',
    textBaseline: 'alphabetic',
    globalAlpha: 1,
    globalCompositeOperation: 'source-over',
    lineCap: 'butt',
    lineJoin: 'miter',
    filter: 'none',
    save: record('save'),
    restore: record('restore'),
    beginPath: record('beginPath'),
    closePath: record('closePath'),
    moveTo: record('moveTo'),
    lineTo: record('lineTo'),
    arc: record('arc'),
    rect: record('rect'),
    roundRect: record('roundRect'),
    stroke: record('stroke'),
    fill: record('fill'),
    clip: record('clip'),
    fillRect: record('fillRect'),
    strokeRect: record('strokeRect'),
    clearRect: record('clearRect'),
    drawImage: record('drawImage'),
    fillText: record('fillText'),
    setLineDash: record('setLineDash'),
    setTransform: record('setTransform'),
    translate: record('translate'),
    scale: record('scale'),
    measureText: (text: string) => ({ width: text.length * 6 }),
    createRadialGradient: () => gradient,
  } as unknown as MockCtx;
}

function count(ctx: MockCtx, method: string): number {
  return ctx.calls.filter((c) => c.method === method).length;
}

function methods(ctx: MockCtx): string[] {
  return ctx.calls.map((c) => c.method);
}

// ── Fixtures ─────────────────────────────────────────────────────────────────

const viewport3x3: Viewport = {
  zoom: 1,
  panOffset: { x: 0, y: 0 },
  gridSize: 50,
  mapWidth: 3,
  mapHeight: 3,
};

function makeToken(id: string, overrides: Partial<Token> = {}): Token {
  return {
    id,
    characterId: null,
    name: `Token ${id}`,
    imageUrl: '',
    position: { x: 0, y: 0 },
    size: { width: 1, height: 1 },
    layer: TokenLayer.TOKEN,
    visible: true,
    controlledBy: null,
    rotation: 0,
    conditions: [],
    metadata: {},
    type: TokenType.NPC,
    disposition: null,
    hp: null,
    showHpBar: false,
    ...overrides,
  } as Token;
}

function baseTokenState(overrides: Partial<TokenDrawState> = {}): TokenDrawState {
  return {
    tokens: [],
    tokenImages: new Map(),
    animatingTokens: new Map(),
    now: Date.now(),
    draggedToken: null,
    dragOffset: null,
    hoverCoords: null,
    hoverTokenId: null,
    revealedCells: null,
    isDM: false,
    dmShowSpiritTokens: true,
    dmViewBothPlanes: true,
    spiritAccentColor: '#9370DB',
    characterHpCache: {},
    isOwnToken: () => false,
    currentTurnTokenId: null,
    pulsePhase: 0.5,
    peekTokenId: null,
    ...overrides,
  };
}

const fakeImage = {} as HTMLImageElement;

// ── Tests ────────────────────────────────────────────────────────────────────

describe('drawGrid', () => {
  it('draws one line per grid boundary (N+1 vertical + N+1 horizontal)', () => {
    const ctx = makeMockCtx();
    drawGrid(ctx, { gridColor: 'black' }, viewport3x3);
    // 3×3 map → 4 vertical + 4 horizontal lines
    expect(count(ctx, 'moveTo')).toBe(8);
    expect(count(ctx, 'lineTo')).toBe(8);
    expect(count(ctx, 'stroke')).toBe(8);
  });
});

describe('drawFog', () => {
  it('player fog fills only unrevealed cells', () => {
    const ctx = makeMockCtx();
    drawFog(ctx, {
      isDM: false,
      fogState: null,
      revealedCells: new Set([0, 4]), // 2 of 9 cells revealed
      revealOpacity: new Map(),
    }, viewport3x3);
    expect(count(ctx, 'fillRect')).toBe(7);
  });

  it('skips player fog entirely until fog data arrives (revealedCells null)', () => {
    const ctx = makeMockCtx();
    drawFog(ctx, { isDM: false, fogState: null, revealedCells: null, revealOpacity: new Map() }, viewport3x3);
    expect(ctx.calls).toHaveLength(0);
  });

  it('DM fog uses the full fog grid, not revealedCells', () => {
    const ctx = makeMockCtx();
    drawFog(ctx, {
      isDM: true,
      fogState: { fogCols: 3, fogRows: 3, cellPx: 50, revealed: [true, false, false, false, false, false, false, false, true] },
      revealedCells: null,
      revealOpacity: new Map(),
    }, viewport3x3);
    expect(count(ctx, 'fillRect')).toBe(7);
  });
});

describe('drawTokens', () => {
  it('pog tokens clip to a circle before drawing the image', () => {
    const ctx = makeMockCtx();
    drawTokens(ctx, baseTokenState({
      tokens: [makeToken('a')],
      tokenImages: new Map([['a', fakeImage]]),
    }), viewport3x3);

    const seq = methods(ctx);
    const arcIdx = seq.indexOf('arc');
    const clipIdx = seq.indexOf('clip');
    const drawIdx = seq.indexOf('drawImage');
    expect(arcIdx).toBeGreaterThanOrEqual(0);
    expect(clipIdx).toBeGreaterThan(arcIdx);
    expect(drawIdx).toBeGreaterThan(clipIdx);
  });

  it('full-art tokens clip to a rounded rect, not a circle', () => {
    const ctx = makeMockCtx();
    drawTokens(ctx, baseTokenState({
      tokens: [makeToken('a', { displayMode: 'full-art' } as Partial<Token>)],
      tokenImages: new Map([['a', fakeImage]]),
    }), viewport3x3);

    const seq = methods(ctx);
    expect(seq.indexOf('roundRect')).toBeGreaterThanOrEqual(0);
    expect(seq.indexOf('clip')).toBeGreaterThan(seq.indexOf('roundRect'));
    expect(count(ctx, 'drawImage')).toBe(1);
  });

  it('players never see hidden tokens; the DM sees them', () => {
    const hidden = makeToken('h', { visible: false });
    const images = new Map([['h', fakeImage]]);

    const playerCtx = makeMockCtx();
    drawTokens(playerCtx, baseTokenState({ tokens: [hidden], tokenImages: images, isDM: false }), viewport3x3);
    expect(count(playerCtx, 'drawImage')).toBe(0);

    const dmCtx = makeMockCtx();
    drawTokens(dmCtx, baseTokenState({ tokens: [hidden], tokenImages: images, isDM: true }), viewport3x3);
    expect(count(dmCtx, 'drawImage')).toBe(1);
  });

  it('fog hides other tokens from players but never their own', () => {
    // Token at (0,0) on a 3×3 map → fog row 2, col 0 → index 6. Not revealed.
    const token = makeToken('a');
    const images = new Map([['a', fakeImage]]);
    const revealedCells = new Set<number>(); // nothing revealed

    const strangerCtx = makeMockCtx();
    drawTokens(strangerCtx, baseTokenState({
      tokens: [token], tokenImages: images, revealedCells, isOwnToken: () => false,
    }), viewport3x3);
    expect(count(strangerCtx, 'drawImage')).toBe(0);

    const ownerCtx = makeMockCtx();
    drawTokens(ownerCtx, baseTokenState({
      tokens: [token], tokenImages: images, revealedCells, isOwnToken: () => true,
    }), viewport3x3);
    expect(count(ownerCtx, 'drawImage')).toBe(1);
  });

  it('tokens without images get a lettered placeholder circle', () => {
    const ctx = makeMockCtx();
    drawTokens(ctx, baseTokenState({ tokens: [makeToken('a', { name: 'Goblin' })] }), viewport3x3);
    expect(count(ctx, 'fillText')).toBe(1);
    expect(ctx.calls.find((c) => c.method === 'fillText')?.args[0]).toBe('G');
  });

  // ── Turn highlight ───────────────────────────────────────────────────────
  // A plain NPC token with no disposition, HP, conditions or hover draws no
  // strokes at all, so stroke count isolates the turn ring: 2 (casing + core).

  describe('turn highlight', () => {
    /** Radii of every arc drawn, in call order. */
    function arcRadii(ctx: MockCtx): number[] {
      return ctx.calls.filter((c) => c.method === 'arc').map((c) => c.args[2] as number);
    }

    it('rings only the token whose turn it is', () => {
      const ctx = makeMockCtx();
      drawTokens(ctx, baseTokenState({
        tokens: [makeToken('a'), makeToken('b'), makeToken('c')],
        currentTurnTokenId: 'b',
      }), viewport3x3);

      expect(count(ctx, 'stroke')).toBe(2);
    });

    it('draws no ring when combat is inactive', () => {
      const ctx = makeMockCtx();
      drawTokens(ctx, baseTokenState({
        tokens: [makeToken('a'), makeToken('b')],
        currentTurnTokenId: null,
      }), viewport3x3);

      expect(count(ctx, 'stroke')).toBe(0);
    });

    it('draws no ring when the acting token is not on this map', () => {
      // Combat is keyed by campaign, not map — after a map switch the id can
      // reference a token that is no longer drawn.
      const ctx = makeMockCtx();
      drawTokens(ctx, baseTokenState({
        tokens: [makeToken('a')],
        currentTurnTokenId: 'gone',
      }), viewport3x3);

      expect(count(ctx, 'stroke')).toBe(0);
    });

    it('never reveals an acting token the player cannot see', () => {
      // The leak case: a DM-hidden ambusher takes its turn. The ring must be
      // skipped by the same guard that skips the token, or it betrays them.
      const hidden = makeToken('h', { visible: false });

      const playerCtx = makeMockCtx();
      drawTokens(playerCtx, baseTokenState({
        tokens: [hidden], currentTurnTokenId: 'h', isDM: false,
      }), viewport3x3);
      expect(count(playerCtx, 'stroke')).toBe(0);

      const dmCtx = makeMockCtx();
      drawTokens(dmCtx, baseTokenState({
        tokens: [hidden], currentTurnTokenId: 'h', isDM: true,
      }), viewport3x3);
      expect(count(dmCtx, 'stroke')).toBe(2);
    });

    it('never reveals an acting token hidden by fog', () => {
      // Token at (0,0) on a 3×3 map → fog index 6, unrevealed.
      const ctx = makeMockCtx();
      drawTokens(ctx, baseTokenState({
        tokens: [makeToken('a')],
        currentTurnTokenId: 'a',
        revealedCells: new Set<number>(),
        isOwnToken: () => false,
      }), viewport3x3);

      expect(count(ctx, 'stroke')).toBe(0);
    });

    it('sits outside the token edge, clear of the disposition ring', () => {
      const ctx = makeMockCtx();
      drawTokens(ctx, baseTokenState({
        tokens: [makeToken('a')],
        currentTurnTokenId: 'a',
        pulsePhase: 0,
      }), viewport3x3);

      // 1×1 token on a 50px grid → radius 25. The disposition ring reaches
      // radius + 4.5; the turn ring starts 8px out at the tightest breath.
      const ringRadii = arcRadii(ctx).filter((r) => r > 25);
      expect(ringRadii).toEqual([33, 33]);
    });

    it('breathes outward as the pulse advances', () => {
      const tight = makeMockCtx();
      drawTokens(tight, baseTokenState({
        tokens: [makeToken('a')], currentTurnTokenId: 'a', pulsePhase: 0,
      }), viewport3x3);

      const wide = makeMockCtx();
      drawTokens(wide, baseTokenState({
        tokens: [makeToken('a')], currentTurnTokenId: 'a', pulsePhase: 1,
      }), viewport3x3);

      expect(Math.max(...arcRadii(wide))).toBeGreaterThan(Math.max(...arcRadii(tight)));
    });

    it('follows the token shape — rounded rect for full-art', () => {
      const ctx = makeMockCtx();
      drawTokens(ctx, baseTokenState({
        tokens: [makeToken('a', { displayMode: 'full-art' } as Partial<Token>)],
        currentTurnTokenId: 'a',
      }), viewport3x3);

      // No image, so the placeholder still draws its circle; the ring itself
      // must be the two rounded rects, not arcs.
      expect(count(ctx, 'roundRect')).toBe(2);
      expect(count(ctx, 'stroke')).toBe(2);
    });
  });

  // ── Tracker-hover highlight ──────────────────────────────────────────────

  describe('tracker-hover highlight', () => {
    function arcRadii(ctx: MockCtx): number[] {
      return ctx.calls.filter((c) => c.method === 'arc').map((c) => c.args[2] as number);
    }

    it('rings and washes only the pointed-at token', () => {
      const peeked = makeMockCtx();
      drawTokens(peeked, baseTokenState({
        tokens: [makeToken('a'), makeToken('b')],
        peekTokenId: 'b',
      }), viewport3x3);

      const plain = makeMockCtx();
      drawTokens(plain, baseTokenState({
        tokens: [makeToken('a'), makeToken('b')],
      }), viewport3x3);

      expect(count(peeked, 'stroke')).toBe(2); // casing + core
      // Exactly one extra fill: the wash over the pointed-at token
      expect(count(peeked, 'fill')).toBe(count(plain, 'fill') + 1);
    });

    it('draws nothing when no row is hovered', () => {
      const ctx = makeMockCtx();
      drawTokens(ctx, baseTokenState({
        tokens: [makeToken('a')], peekTokenId: null,
      }), viewport3x3);

      expect(count(ctx, 'stroke')).toBe(0);
    });

    it('never reveals a token the player cannot see', () => {
      // Hovering a hidden ambusher's row must not give its position away.
      const hidden = makeToken('h', { visible: false });

      const playerCtx = makeMockCtx();
      drawTokens(playerCtx, baseTokenState({
        tokens: [hidden], peekTokenId: 'h', isDM: false,
      }), viewport3x3);
      expect(count(playerCtx, 'stroke')).toBe(0);

      const dmCtx = makeMockCtx();
      drawTokens(dmCtx, baseTokenState({
        tokens: [hidden], peekTokenId: 'h', isDM: true,
      }), viewport3x3);
      expect(count(dmCtx, 'stroke')).toBe(2);
    });

    it('sits outside the turn ring so both can show at once', () => {
      const ctx = makeMockCtx();
      drawTokens(ctx, baseTokenState({
        tokens: [makeToken('a')],
        currentTurnTokenId: 'a',
        peekTokenId: 'a',
        pulsePhase: 1, // turn ring at its widest — the tightest case
      }), viewport3x3);

      // Four strokes: turn casing + core, then peek casing + core
      expect(count(ctx, 'stroke')).toBe(4);

      // radius 25. Turn ring at its widest reaches 25+11+3 = 39 outer edge;
      // the peek ring's casing starts at 25+17-2 = 40. No overlap.
      const rings = arcRadii(ctx).filter((r) => r > 25);
      expect(rings).toEqual([36, 36, 42, 42]);
    });
  });
});

describe('drawWalls', () => {
  const wall: WallSegment = { id: 'w1', x1: 0, y1: 0, x2: 100, y2: 0, type: 'wall' };
  const door: WallSegment = { id: 'd1', x1: 100, y1: 0, x2: 150, y2: 0, type: 'door-closed' };

  function wallsState(overrides: Record<string, unknown> = {}) {
    return {
      wallSegments: [wall, door],
      isDM: false,
      wallColor: '#ff6600',
      hoveredWallId: null,
      selectedWallIds: new Set<string>(),
      hoveredDoorId: null,
      showEndpoints: false,
      dragEndpoint: null,
      selectedEndpoint: null,
      lightingEnabled: false,
      visPolygons: [],
      ...overrides,
    };
  }

  it('players with lighting OFF see doors AND wall outlines', () => {
    const ctx = makeMockCtx();
    drawWalls(ctx, wallsState(), viewport3x3);
    // Two segments drawn: one moveTo/lineTo pair each, plus the door indicator arc
    expect(count(ctx, 'moveTo')).toBe(2);
    expect(count(ctx, 'arc')).toBe(1); // closed-door center dot
  });

  it('players with lighting ON and no vision see no doors (LOS filtered)', () => {
    const ctx = makeMockCtx();
    drawWalls(ctx, wallsState({
      lightingEnabled: true,
      visPolygons: [{ poly: { points: [] }, cx: 0, cy: 0 }],
    }), viewport3x3);
    // Door filtered by empty polygon; walls not drawn under lighting
    expect(count(ctx, 'moveTo')).toBe(0);
  });

  it('DM sees all segments and endpoint nodes while a wall tool is active', () => {
    const ctx = makeMockCtx();
    drawWalls(ctx, wallsState({ isDM: true, showEndpoints: true }), viewport3x3);
    // 2 segments + 3 unique endpoints (100,0 shared junction)
    expect(count(ctx, 'moveTo')).toBeGreaterThanOrEqual(2);
    expect(count(ctx, 'arc')).toBe(1 + 3); // door dot + 3 endpoint nodes
  });
});

describe('drawWalls — secret doors', () => {
  const plainWall: WallSegment = { id: 'w1', x1: 0, y1: 0, x2: 100, y2: 0, type: 'wall' };
  const secretDoor: WallSegment = { id: 'sd1', x1: 100, y1: 0, x2: 150, y2: 0, type: 'door-secret-closed' };

  function wallsState(overrides: Record<string, unknown> = {}) {
    return {
      wallSegments: [plainWall, secretDoor],
      isDM: false,
      wallColor: '#ff6600',
      hoveredWallId: null,
      selectedWallIds: new Set<string>(),
      hoveredDoorId: null,
      showEndpoints: false,
      dragEndpoint: null,
      selectedEndpoint: null,
      lightingEnabled: false,
      visPolygons: [],
      ...overrides,
    };
  }

  it('players with lighting OFF see a secret door blended in as a plain wall — no door indicator', () => {
    const ctx = makeMockCtx();
    drawWalls(ctx, wallsState(), viewport3x3);
    // Both segments drawn as plain lines; no door-style indicator of any kind
    expect(count(ctx, 'moveTo')).toBe(2);
    expect(count(ctx, 'arc')).toBe(0);
  });

  it('players with lighting ON never see a secret door (excluded from the LOS door loop)', () => {
    const ctx = makeMockCtx();
    drawWalls(ctx, wallsState({
      lightingEnabled: true,
      visPolygons: [{ poly: { points: [{ x: 0, y: -10 }, { x: 200, y: -10 }, { x: 200, y: 10 }, { x: 0, y: 10 }] }, cx: 100, cy: 0 }],
    }), viewport3x3);
    // Under lighting, plain walls (and the blended secret door) aren't drawn —
    // darkness is the indicator — and the door loop already excludes secret doors.
    expect(count(ctx, 'moveTo')).toBe(0);
  });

  it('DM sees the secret door with its own diamond marker, distinct from every other door type', () => {
    const ctx = makeMockCtx();
    drawWalls(ctx, wallsState({ isDM: true }), viewport3x3);
    // 2 segment lines, plus the diamond marker's own closed sub-path — and
    // never the circle/arc used by ordinary closed/locked/open doors.
    expect(count(ctx, 'moveTo')).toBe(2 + 1);
    expect(count(ctx, 'arc')).toBe(0);
    expect(count(ctx, 'closePath')).toBeGreaterThanOrEqual(1);
  });
});

describe('drawSpiritLayer', () => {
  const base = {
    spiritLayerImage: fakeImage,
    spiritLayerOpacity: 1,
    spiritActive: true,
    isInSpiritRealm: true,
    isDM: false,
    dmViewBothPlanes: true,
  };

  it('draws for a player in the spirit realm', () => {
    const ctx = makeMockCtx();
    drawSpiritLayer(ctx, base, viewport3x3);
    expect(count(ctx, 'drawImage')).toBe(1);
  });

  it('does not draw for a player outside the spirit realm', () => {
    const ctx = makeMockCtx();
    drawSpiritLayer(ctx, { ...base, spiritActive: false, isInSpiritRealm: false }, viewport3x3);
    expect(count(ctx, 'drawImage')).toBe(0);
  });

  it('DM in dual-plane mode sees a ghost hint even when spirit is inactive', () => {
    const ctx = makeMockCtx();
    drawSpiritLayer(ctx, { ...base, isDM: true, spiritActive: false, isInSpiritRealm: false }, viewport3x3);
    expect(count(ctx, 'drawImage')).toBe(1);
  });
});

describe('computeVisionState', () => {
  it('computes token centers in canvas coordinates (grid-Y flipped)', () => {
    const token = makeToken('a', { position: { x: 0, y: 0 }, sightRadius: 2 } as Partial<Token>);
    const vision = computeVisionState([token], [], [], viewport3x3);
    expect(vision.tokenVision).toHaveLength(1);
    // Token at bottom-left cell → center (25, (3 - 0 - 0.5) * 50 = 125)
    expect(vision.tokenVision[0].cx).toBe(25);
    expect(vision.tokenVision[0].cy).toBe(125);
    expect(vision.tokenVision[0].poly.points.length).toBeGreaterThan(2);
  });

  it('orders sources tokens-first (the door LOS filter relies on it)', () => {
    const token = makeToken('a', { sightRadius: 2 } as Partial<Token>);
    const light = { id: 'l1', x: 75, y: 75, brightRadius: 1, dimRadius: 2, color: '#ffaa00', enabled: true };
    const vision = computeVisionState([token], [light], [], viewport3x3);
    expect(vision.all).toHaveLength(2);
    expect(vision.all[0]).toBe(vision.tokenVision[0]);
    expect(vision.all[1]).toBe(vision.lightVision[0]);
  });

  describe('windowLight', () => {
    const windowSeg: WallSegment = { id: 'win1', x1: 100, y1: 0, x2: 100, y2: 50, type: 'window' };
    const wallSeg: WallSegment = { id: 'w1', x1: 50, y1: 0, x2: 50, y2: 150, type: 'wall' };

    it('is empty by default — the radius parameter defaults to 0', () => {
      const vision = computeVisionState([], [], [windowSeg], viewport3x3);
      expect(vision.windowLight).toEqual([]);
    });

    it('raycasts one polygon per window, centered on its midpoint, when a radius is given', () => {
      const vision = computeVisionState([], [], [windowSeg, wallSeg], viewport3x3, 3);
      expect(vision.windowLight).toHaveLength(1);
      expect(vision.windowLight[0].cx).toBe(100);
      expect(vision.windowLight[0].cy).toBe(25);
      // Stopped by the normal wall a bit further in — not an unbounded polygon.
      expect(vision.windowLight[0].poly.points.length).toBeGreaterThan(2);
    });

    it('ignores solid walls and closed doors as light sources', () => {
      const closedDoor: WallSegment = { id: 'd1', x1: 0, y1: 0, x2: 0, y2: 50, type: 'door-closed' };
      const vision = computeVisionState([], [], [wallSeg, closedDoor], viewport3x3, 3);
      expect(vision.windowLight).toEqual([]);
    });

    it('orients the beam normal toward the enclosed room, not the open side', () => {
      // Window at x=100 (vertical, y 0..50). A room wall sits close by at
      // x=120 (the +x side) — nothing bounds the -x side within probe range,
      // so that reads as the open exterior. The beam must point +x, into
      // the room, not -x into the open field.
      const roomWall: WallSegment = { id: 'room', x1: 120, y1: -50, x2: 120, y2: 100, type: 'wall' };
      const vision = computeVisionState([], [], [windowSeg, roomWall], viewport3x3, 3);
      expect(vision.windowLight).toHaveLength(1);
      expect(vision.windowLight[0].nx).toBeCloseTo(1);
      expect(vision.windowLight[0].ny).toBeCloseTo(0);
    });

    it('flips the beam normal when the room is on the other side', () => {
      const roomWall: WallSegment = { id: 'room', x1: 80, y1: -50, x2: 80, y2: 100, type: 'wall' };
      const vision = computeVisionState([], [], [windowSeg, roomWall], viewport3x3, 3);
      expect(vision.windowLight[0].nx).toBeCloseTo(-1);
      expect(vision.windowLight[0].ny).toBeCloseTo(0);
    });
  });
});

/**
 * Dynamic lighting: what a light is allowed to reveal.
 *
 * Each light is clipped to its own visibility polygon, which gives it wall
 * shadows — but that only says where the light falls, not who can see where it
 * falls. Adding it straight to the coverage mask meant every lit patch anywhere
 * was subtracted from the fog, so a lamp inside a sealed room lit that room for
 * a player standing outside it, and the server sent them the creatures in it.
 *
 * The light layer is therefore intersected with the viewer's line of sight
 * before it joins the mask. These pin that the intersection happens at all,
 * which a refactor could otherwise drop in silence.
 */
describe('drawDynamicLighting', () => {
  interface OpCall { method: string; op: string; fillStyle?: string }

  /** A context that records the composite operation in force at each call. */
  function makeOpRecorder(): { ctx: CanvasRenderingContext2D; ops: OpCall[] } {
    const ops: OpCall[] = [];
    const gradient = { addColorStop: () => {} };
    const ctx = {
      globalCompositeOperation: 'source-over',
      fillStyle: '', filter: 'none', globalAlpha: 1,
      createRadialGradient: () => gradient,
      createLinearGradient: () => gradient,
    } as unknown as CanvasRenderingContext2D & { globalCompositeOperation: string };
    for (const m of ['save', 'restore', 'beginPath', 'closePath', 'moveTo', 'lineTo',
      'arc', 'fill', 'clip', 'fillRect', 'clearRect', 'drawImage']) {
      (ctx as unknown as Record<string, unknown>)[m] = () =>
        ops.push({
          method: m,
          op: ctx.globalCompositeOperation,
          fillStyle: m === 'fillRect' ? String(ctx.fillStyle) : undefined,
        });
    }
    return { ctx, ops };
  }

  /** A holder whose canvas is already the right size, so ensureCanvas reuses it. */
  const holderFor = (ctx: CanvasRenderingContext2D, w: number, h: number) => ({
    current: { width: w, height: h, getContext: () => ctx } as unknown as HTMLCanvasElement,
  });

  const viewport = { zoom: 1, panOffset: { x: 0, y: 0 }, gridSize: 50, mapWidth: 3, mapHeight: 3 };
  const W = 150, H = 150;
  const light = { id: 'l1', x: 75, y: 75, brightRadius: 1, dimRadius: 2, color: '#ffaa00', enabled: true };

  function run(opts: { withLight: boolean }) {
    const main = makeOpRecorder();
    const lighting = makeOpRecorder();
    const coverage = makeOpRecorder();
    const lightOnly = makeOpRecorder();

    const token = makeToken('a', { sightRadius: 0 } as Partial<Token>);
    const vision = computeVisionState([token], opts.withLight ? [light] : [], [], viewport);

    drawDynamicLighting(main.ctx, {
      myTokens: [token],
      enabledLights: opts.withLight ? [light] : [],
      tokenVision: vision.tokenVision,
      tokenSight: vision.tokenSight,
      lightVision: vision.lightVision,
      darkvision: vision.darkvision,
      lightingCanvas: holderFor(lighting.ctx, W, H),
      coverageCanvas: holderFor(coverage.ctx, W, H),
      lightCanvas: holderFor(lightOnly.ctx, W, H),
    }, viewport);

    return { lightOnly, coverage };
  }

  it('intersects the light layer with the viewer line of sight', () => {
    const { lightOnly } = run({ withLight: true });
    // The sight-mask union is composited in with the intersection operator.
    expect(lightOnly.ops.some((c) => c.method === 'drawImage' && c.op === 'destination-in')).toBe(true);
  });

  it('composites the clipped light layer into the coverage mask', () => {
    const { coverage } = run({ withLight: true });
    expect(coverage.ops.some((c) => c.method === 'drawImage')).toBe(true);
  });

  it('leaves the light layer alone when there are no lights', () => {
    const { lightOnly } = run({ withLight: false });
    expect(lightOnly.ops.some((c) => c.method === 'arc')).toBe(false);
  });

  /**
   * Ambient overlay: outdoors, visibility isn't capped at a fixed sight
   * radius the way a dungeon corridor is — the sky is the light source, so
   * the fog clears for the whole LOS union (walls/map edge), tinted by the
   * ambient preset (day's opacity 0 leaves it fully clear). This does mean a
   * wall-enclosed outdoor pocket (a walled courtyard) also pops fully into
   * view the moment a token can see into it, same as the open field around
   * it — accepted tradeoff, confirmed with the user 2026-09-08, since the
   * wall data model has no way to mark such a pocket as a roofed interior
   * that should stay dark like a dungeon room instead.
   */
  describe('ambient overlay', () => {
    function runAmbient(ambient?: AmbientDrawConfig) {
      const main = makeOpRecorder();
      const lighting = makeOpRecorder();
      const coverage = makeOpRecorder();
      const lightOnly = makeOpRecorder();
      const sightMask = makeOpRecorder();

      const token = makeToken('a', { sightRadius: 1 } as Partial<Token>);
      const vision = computeVisionState([token], [], [], viewport);

      drawDynamicLighting(main.ctx, {
        myTokens: [token],
        enabledLights: [],
        tokenVision: vision.tokenVision,
        tokenSight: vision.tokenSight,
        lightVision: vision.lightVision,
        darkvision: vision.darkvision,
        lightingCanvas: holderFor(lighting.ctx, W, H),
        coverageCanvas: holderFor(coverage.ctx, W, H),
        lightCanvas: holderFor(lightOnly.ctx, W, H),
        sightMaskCanvas: holderFor(sightMask.ctx, W, H),
        ambient,
      }, viewport);

      return { lighting, lightOnly, sightMask };
    }

    const destinationOutDrawImages = (rec: { ops: OpCall[] }) =>
      rec.ops.filter((c) => c.method === 'drawImage' && c.op === 'destination-out').length;

    it('indoors never paints a tint, and only ever clears the fog once (the coverage subtraction)', () => {
      const { lighting, lightOnly } = runAmbient(undefined); // no ambient config → indoor default
      expect(lightOnly.ops.some((c) => c.method === 'fillRect')).toBe(false);
      expect(destinationOutDrawImages(lighting)).toBe(1);
    });

    it('indoors ignores an outdoor-shaped ambient config too — environmentType alone decides', () => {
      // Sanity: the branch keys off environmentType, not "ambient present at all".
      const { lightOnly, lighting } = runAmbient({ environmentType: 'indoor', color: '#0b1d3a', opacity: 0.65 });
      expect(lightOnly.ops.some((c) => c.method === 'fillRect')).toBe(false);
      expect(destinationOutDrawImages(lighting)).toBe(1);
    });

    it('outdoors clears the whole LOS union, then punches the crisp zone — two clears, not one', () => {
      const { lighting } = runAmbient({ environmentType: 'outdoor', color: '#0b1d3a', opacity: 0.65 });
      expect(destinationOutDrawImages(lighting)).toBe(2);
    });

    it('outdoors paints the ambient tint onto the light-layer scratch, masked by the LOS union', () => {
      const { lightOnly } = runAmbient({ environmentType: 'outdoor', color: '#0b1d3a', opacity: 0.65 });
      const fillIdx = lightOnly.ops.findIndex((c) => c.method === 'fillRect');
      expect(fillIdx).toBeGreaterThanOrEqual(0);
      // The tint fill must be clipped to the LOS union via destination-in before
      // it reaches the fog canvas — an unclipped tint would leak past LOS.
      const maskIdx = lightOnly.ops.findIndex(
        (c, i) => i > fillIdx && c.method === 'drawImage' && c.op === 'destination-in'
      );
      expect(maskIdx).toBeGreaterThan(fillIdx);
    });

    it('the "day" preset (opacity 0) still runs the outdoor LOS-clear path, and still paints a tint', () => {
      // Day has no special case in the implementation — the tint step always
      // runs. This pins that no day-only shortcut skips it (which would
      // silently break dusk/night if someone "simplified" it away).
      const { lightOnly, lighting } = runAmbient({ environmentType: 'outdoor', color: '#ffffff', opacity: 0 });
      expect(lightOnly.ops.some((c) => c.method === 'fillRect')).toBe(true);
      expect(destinationOutDrawImages(lighting)).toBe(2);
    });

    it('floors the day preset\'s zero opacity to a minimum haze, so a room does not read as fully revealed on LOS alone', () => {
      const { lightOnly } = runAmbient({ environmentType: 'outdoor', color: '#ffffff', opacity: 0 });
      const fill = lightOnly.ops.find((c) => c.method === 'fillRect');
      expect(fill?.fillStyle).toContain(String(OUTDOOR_HAZE_MIN_OPACITY));
    });

    it('leaves a preset whose own opacity already exceeds the haze floor untouched', () => {
      const { lightOnly } = runAmbient({ environmentType: 'outdoor', color: '#0b1d3a', opacity: 0.65 });
      const fill = lightOnly.ops.find((c) => c.method === 'fillRect');
      expect(fill?.fillStyle).toContain('0.65');
    });
  });

  /**
   * Window/open-door ambient beams: outdoor daylight/moonlight spilling into a
   * room through a window. The beam's own shape/falloff is computed
   * independent of any token's position — a closed room with a window shows
   * a fading light strip even with nobody standing in it — but the fog
   * reveal it produces is still gated by the viewer's line of sight (see the
   * `destination-in` against `sightMask` below), so a lit room the viewer
   * cannot see into must stay hidden.
   */
  describe('window-light beams', () => {
    const windowSeg: WallSegment = { id: 'win1', x1: 100, y1: 0, x2: 100, y2: 50, type: 'window' };
    // Token far from the window, with a wall between them, so its own
    // tokenSight cannot be what reveals the window's room.
    const separatingWall: WallSegment = { id: 'sep', x1: 60, y1: 0, x2: 60, y2: 150, type: 'wall' };

    function runWindow(ambient: AmbientDrawConfig | undefined, withWindow: boolean) {
      const main = makeOpRecorder();
      const lighting = makeOpRecorder();
      const coverage = makeOpRecorder();
      const lightOnly = makeOpRecorder();
      const sightMask = makeOpRecorder();
      const windowMask = makeOpRecorder();
      const nightSpillMask = makeOpRecorder();

      const walls = withWindow ? [windowSeg, separatingWall] : [separatingWall];
      const token = makeToken('a', { position: { x: 0, y: 0 }, sightRadius: 1 } as Partial<Token>);
      const vision = computeVisionState([token], [], walls, viewport, withWindow ? 3 : 0);

      drawDynamicLighting(main.ctx, {
        myTokens: [token],
        enabledLights: [],
        tokenVision: vision.tokenVision,
        tokenSight: vision.tokenSight,
        lightVision: vision.lightVision,
        darkvision: vision.darkvision,
        windowLight: vision.windowLight,
        lightingCanvas: holderFor(lighting.ctx, W, H),
        coverageCanvas: holderFor(coverage.ctx, W, H),
        nightSpillMaskCanvas: holderFor(nightSpillMask.ctx, W, H),
        lightCanvas: holderFor(lightOnly.ctx, W, H),
        sightMaskCanvas: holderFor(sightMask.ctx, W, H),
        windowLightMaskCanvas: holderFor(windowMask.ctx, W, H),
        ambient,
      }, viewport);

      return { lighting, lightOnly, windowMask };
    }

    const destinationOutDrawImages = (rec: { ops: OpCall[] }) =>
      rec.ops.filter((c) => c.method === 'drawImage' && c.op === 'destination-out').length;

    it('does nothing indoors even when a window is present', () => {
      const { windowMask } = runWindow({ environmentType: 'indoor', color: '#0b1d3a', opacity: 0.65 }, true);
      expect(windowMask.ops.some((c) => c.method === 'drawImage')).toBe(false);
    });

    it('does nothing outdoors when there is no window/open-door segment', () => {
      const { windowMask } = runWindow({ environmentType: 'outdoor', color: '#0b1d3a', opacity: 0.65 }, false);
      expect(windowMask.ops.some((c) => c.method === 'drawImage')).toBe(false);
    });

    it('outdoors with a window, reveals the fog an extra time beyond the token/light punch', () => {
      const withWindow = runWindow({ environmentType: 'outdoor', color: '#0b1d3a', opacity: 0.65 }, true);
      const withoutWindow = runWindow({ environmentType: 'outdoor', color: '#0b1d3a', opacity: 0.65 }, false);
      expect(destinationOutDrawImages(withWindow.lighting)).toBeGreaterThan(destinationOutDrawImages(withoutWindow.lighting));
    });

    it('snapshots the beam falloff mask before tinting it with the ambient color', () => {
      const { windowMask } = runWindow({ environmentType: 'outdoor', color: '#0b1d3a', opacity: 0.65 }, true);
      expect(windowMask.ops.some((c) => c.method === 'drawImage')).toBe(true);
    });

    it("day's opacity-0 tint still reveals the beam (no color paint needed to see it)", () => {
      const withWindow = runWindow({ environmentType: 'outdoor', color: '#ffffff', opacity: 0 }, true);
      const withoutWindow = runWindow({ environmentType: 'outdoor', color: '#ffffff', opacity: 0 }, false);
      expect(destinationOutDrawImages(withWindow.lighting)).toBeGreaterThan(destinationOutDrawImages(withoutWindow.lighting));
    });

    it('gates the beam falloff mask against the viewer line-of-sight union before it reaches the fog', () => {
      // This is the fog-of-war fix: a window must not reveal its room to a
      // player whose token has no line of sight into it.
      const { windowMask } = runWindow({ environmentType: 'outdoor', color: '#0b1d3a', opacity: 0.65 }, true);
      expect(windowMask.ops.some((c) => c.method === 'drawImage' && c.op === 'destination-in')).toBe(true);
    });

    it('draws the beam as a normal-aligned rectangle, not a point-source circle', () => {
      const { lightOnly } = runWindow({ environmentType: 'outdoor', color: '#0b1d3a', opacity: 0.65 }, true);
      // No enabled lights in this scenario, so any arc on the light-only
      // canvas would have to come from the old radial-gradient beam.
      expect(lightOnly.ops.some((c) => c.method === 'arc')).toBe(false);
      expect(lightOnly.ops.some((c) => c.method === 'lineTo')).toBe(true);
    });

    /**
     * Night light spill cap: an indoor light source shining through the
     * same gap the window-light-beam-in pass uses would otherwise reach as
     * far outdoors as its own radius allows. At night that reach is capped;
     * during the day it isn't (the exterior's already lit, nothing to cap).
     */
    describe('night light spill cap', () => {
      const destinationOutDrawImages = (rec: { ops: OpCall[] }) =>
        rec.ops.filter((c) => c.method === 'drawImage' && c.op === 'destination-out').length;

      it('subtracts an extra kill mask from the light layer at night when a gap is present', () => {
        const night = runWindow({ environmentType: 'outdoor', color: '#0b1d3a', opacity: 0.65 }, true);
        const nightNoGap = runWindow({ environmentType: 'outdoor', color: '#0b1d3a', opacity: 0.65 }, false);
        expect(destinationOutDrawImages(night.lightOnly)).toBeGreaterThan(destinationOutDrawImages(nightNoGap.lightOnly));
      });

      it('does not cap during the day (opacity 0)', () => {
        const day = runWindow({ environmentType: 'outdoor', color: '#ffffff', opacity: 0 }, true);
        const dayNoGap = runWindow({ environmentType: 'outdoor', color: '#ffffff', opacity: 0 }, false);
        expect(destinationOutDrawImages(day.lightOnly)).toBe(destinationOutDrawImages(dayNoGap.lightOnly));
      });
    });
  });

  /**
   * Darkvision-only overlay: ground revealed by a token's darkvisionRadius
   * but not by any real light is fully cleared (crisp, full detail — no
   * radial glow, darkvision is a sense not a light source) and then
   * covered by a flat gray wash, with `darkvisionOpacity` as the single
   * dial for how strong that wash reads. The mask this pass uses is
   * allocated internally via `document.createElement('canvas')` rather
   * than an injected holder, so it's intercepted here the same way the
   * other layers inject theirs.
   */
  describe('darkvision-only overlay', () => {
    interface AlphaCall extends OpCall { alpha: number }

    /** Same as makeOpRecorder, plus the globalAlpha in force at each call. */
    function makeAlphaRecorder(): { ctx: CanvasRenderingContext2D; ops: AlphaCall[] } {
      const ops: AlphaCall[] = [];
      const gradient = { addColorStop: () => {} };
      const ctx = {
        globalCompositeOperation: 'source-over',
        fillStyle: '', filter: 'none', globalAlpha: 1,
        createRadialGradient: () => gradient,
        createLinearGradient: () => gradient,
      } as unknown as CanvasRenderingContext2D & { globalCompositeOperation: string; globalAlpha: number };
      for (const m of ['save', 'restore', 'beginPath', 'closePath', 'moveTo', 'lineTo',
        'arc', 'fill', 'clip', 'fillRect', 'clearRect', 'drawImage']) {
        (ctx as unknown as Record<string, unknown>)[m] = () =>
          ops.push({
            method: m,
            op: ctx.globalCompositeOperation,
            fillStyle: m === 'fillRect' ? String(ctx.fillStyle) : undefined,
            alpha: ctx.globalAlpha,
          });
      }
      return { ctx, ops };
    }

    function runDarkvision(darkvisionOpacity: number | undefined) {
      const main = makeOpRecorder();
      const lighting = makeAlphaRecorder();
      const coverage = makeOpRecorder();
      const lightOnly = makeOpRecorder();
      const masks: ReturnType<typeof makeAlphaRecorder>[] = [];

      const realCreateElement = document.createElement.bind(document);
      const spy = vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
        if (tag !== 'canvas') return realCreateElement(tag);
        const rec = makeAlphaRecorder();
        masks.push(rec);
        return { getContext: () => rec.ctx } as unknown as HTMLCanvasElement;
      }) as typeof document.createElement);

      try {
        const token = makeToken('a', { sightRadius: 0, darkvisionRadius: 3 } as Partial<Token>);
        const vision = computeVisionState([token], [], [], viewport);

        drawDynamicLighting(main.ctx, {
          myTokens: [token],
          enabledLights: [],
          tokenVision: vision.tokenVision,
          tokenSight: vision.tokenSight,
          lightVision: vision.lightVision,
          darkvision: vision.darkvision,
          darkvisionOpacity,
          lightingCanvas: holderFor(lighting.ctx, W, H),
          coverageCanvas: holderFor(coverage.ctx, W, H),
          lightCanvas: holderFor(lightOnly.ctx, W, H),
        }, viewport);
      } finally {
        spy.mockRestore();
      }

      // The only canvas this scenario allocates ad hoc is the darkvision mask
      // (indoor, no window-light, sightMaskCanvas untouched) — one recorder.
      return { lighting, mask: masks[0] };
    }

    it('fully clears the fog within the darkvision mask, regardless of darkvisionOpacity', () => {
      const low = runDarkvision(0.1);
      const high = runDarkvision(0.9);
      const destinationOutDraws = (rec: { ops: AlphaCall[] }) =>
        rec.ops.filter((c) => c.method === 'drawImage' && c.op === 'destination-out');

      // Two destination-out draws on the fog: the always-present crisp-zone
      // punch (coverage) plus the darkvision mask itself — both at full
      // alpha now that darkvision reveals the ground crisply and leaves all
      // the dimming to the gray wash below, independent of the opacity dial.
      for (const rec of [low.lighting, high.lighting]) {
        const draws = destinationOutDraws(rec);
        expect(draws).toHaveLength(2);
        expect(draws.every((c) => c.alpha === 1)).toBe(true);
      }
    });

    it('recolors the mask with a gray wash rescaled onto 0..DARKVISION_OVERLAY_MAX_OPACITY', () => {
      const { mask } = runDarkvision(0.5);
      const fill = mask.ops.find((c) => c.method === 'fillRect');
      expect(fill?.fillStyle).toBe(`rgba(140, 140, 150, ${0.5 * DARKVISION_OVERLAY_MAX_OPACITY})`);
    });

    it('never exceeds DARKVISION_OVERLAY_MAX_OPACITY even at a maxed-out slider', () => {
      const { mask } = runDarkvision(1);
      const fill = mask.ops.find((c) => c.method === 'fillRect');
      expect(fill?.fillStyle).toBe(`rgba(140, 140, 150, ${DARKVISION_OVERLAY_MAX_OPACITY})`);
    });

    it('recolors the mask with source-in, after erasing light-covered ground with destination-out', () => {
      const { mask } = runDarkvision(0.5);
      const eraseIndex = mask.ops.findIndex((c) => c.method === 'drawImage' && c.op === 'destination-out');
      const recolorIndex = mask.ops.findIndex((c) => c.method === 'fillRect' && c.op === 'source-in');
      // source-in keeps the new gray fill only where the mask already has
      // alpha (the darkvision-but-unlit polygon) — anything else would leak
      // the tint outside the mask's own shape.
      expect(eraseIndex).toBeGreaterThanOrEqual(0);
      expect(recolorIndex).toBeGreaterThan(eraseIndex);
    });

    it('falls back to DEFAULT_DARKVISION_OPACITY (rescaled) when the caller omits it', () => {
      const { mask } = runDarkvision(undefined);
      const fill = mask.ops.find((c) => c.method === 'fillRect');
      expect(fill?.fillStyle).toBe(`rgba(140, 140, 150, ${DEFAULT_DARKVISION_OPACITY * DARKVISION_OVERLAY_MAX_OPACITY})`);
    });

    it('does not add a darkvision punch to the fog when no token has darkvisionRadius set', () => {
      const main = makeOpRecorder();
      const lighting = makeAlphaRecorder();
      const coverage = makeOpRecorder();
      const lightOnly = makeOpRecorder();
      const spy = vi.spyOn(document, 'createElement');

      try {
        const token = makeToken('a', { sightRadius: 0 } as Partial<Token>);
        const vision = computeVisionState([token], [], [], viewport);

        drawDynamicLighting(main.ctx, {
          myTokens: [token],
          enabledLights: [],
          tokenVision: vision.tokenVision,
          tokenSight: vision.tokenSight,
          lightVision: vision.lightVision,
          darkvision: vision.darkvision,
          darkvisionOpacity: 0.9,
          lightingCanvas: holderFor(lighting.ctx, W, H),
          coverageCanvas: holderFor(coverage.ctx, W, H),
          lightCanvas: holderFor(lightOnly.ctx, W, H),
        }, viewport);
      } finally {
        spy.mockRestore();
      }

      // Only the always-present crisp-zone punch (coverage) remains — no
      // second destination-out draw for a darkvision mask that was never built.
      const destinationOutDraws = lighting.ops.filter((c) => c.method === 'drawImage' && c.op === 'destination-out');
      expect(destinationOutDraws).toHaveLength(1);
    });
  });
});

describe('drawPings', () => {
  const NOW = 1_000_000;

  function makePing(overrides: Partial<ActivePing> = {}): ActivePing {
    return {
      id: 'p1',
      x: 100,
      y: 100,
      name: 'Sarah',
      color: '#45a8e0',
      startedAt: NOW,
      ...overrides,
    };
  }

  function pingState(overrides: Partial<PingDrawState> = {}): PingDrawState {
    return { pings: [], now: NOW, reducedMotion: false, ...overrides };
  }

  /** Radii of every arc drawn, in call order. */
  function arcRadii(ctx: MockCtx): number[] {
    return ctx.calls.filter((c) => c.method === 'arc').map((c) => c.args[2] as number);
  }

  it('draws nothing when there are no pings', () => {
    const ctx = makeMockCtx();
    drawPings(ctx, pingState(), viewport3x3);
    expect(ctx.calls).toHaveLength(0);
  });

  it('draws nothing for a ping that has already expired', () => {
    const ctx = makeMockCtx();
    drawPings(ctx, pingState({
      pings: [makePing()],
      now: NOW + PING_DURATION_MS + 1,
    }), viewport3x3);
    expect(ctx.calls).toHaveLength(0);
  });

  it('draws nothing for a ping timestamped in the future', () => {
    const ctx = makeMockCtx();
    drawPings(ctx, pingState({
      pings: [makePing({ startedAt: NOW + 500 })],
    }), viewport3x3);
    expect(ctx.calls).toHaveLength(0);
  });

  it('strokes each ring twice — dark casing then coloured core', () => {
    const ctx = makeMockCtx();
    // Mid-life, so all three rings are in flight
    drawPings(ctx, pingState({
      pings: [makePing()],
      now: NOW + PING_DURATION_MS * 0.5,
    }), viewport3x3);

    // Rings come in casing/core pairs, plus one stroke outlining the centre dot
    const strokes = count(ctx, 'stroke');
    expect(strokes % 2).toBe(1);
    expect(strokes).toBeGreaterThanOrEqual(3);
  });

  it('expands the rings outward over the ping lifetime', () => {
    const early = makeMockCtx();
    drawPings(early, pingState({ pings: [makePing()], now: NOW + 100 }), viewport3x3);

    const late = makeMockCtx();
    drawPings(late, pingState({ pings: [makePing()], now: NOW + 900 }), viewport3x3);

    expect(Math.max(...arcRadii(late))).toBeGreaterThan(Math.max(...arcRadii(early)));
  });

  it('holds the rings still under reduced motion', () => {
    const early = makeMockCtx();
    drawPings(early, pingState({
      pings: [makePing()], now: NOW + 100, reducedMotion: true,
    }), viewport3x3);

    const late = makeMockCtx();
    drawPings(late, pingState({
      pings: [makePing()], now: NOW + 900, reducedMotion: true,
    }), viewport3x3);

    // Same radius at both times — only the alpha changes
    expect(Math.max(...arcRadii(late))).toBe(Math.max(...arcRadii(early)));
    // Still drawn, not skipped
    expect(count(late, 'stroke')).toBeGreaterThan(0);
  });

  it('puts the name on a filled pill before writing the text', () => {
    const ctx = makeMockCtx();
    drawPings(ctx, pingState({ pings: [makePing({ name: 'Sarah' })] }), viewport3x3);

    const seq = methods(ctx);
    const pillIdx = seq.lastIndexOf('fill');
    const textIdx = seq.indexOf('fillText');
    expect(textIdx).toBeGreaterThan(pillIdx);
    expect(ctx.calls.find((c) => c.method === 'fillText')?.args[0]).toBe('Sarah');
  });

  it('omits the label when the sender could not be named', () => {
    const ctx = makeMockCtx();
    drawPings(ctx, pingState({ pings: [makePing({ name: '' })] }), viewport3x3);
    expect(count(ctx, 'fillText')).toBe(0);
    // The ping itself still draws
    expect(count(ctx, 'stroke')).toBeGreaterThan(0);
  });

  it('draws every live ping in the list', () => {
    const one = makeMockCtx();
    drawPings(one, pingState({ pings: [makePing({ id: 'a' })] }), viewport3x3);

    const three = makeMockCtx();
    drawPings(three, pingState({
      pings: [makePing({ id: 'a' }), makePing({ id: 'b', x: 200 }), makePing({ id: 'c', x: 300 })],
    }), viewport3x3);

    expect(count(three, 'stroke')).toBe(count(one, 'stroke') * 3);
  });
});

describe('drawFogSelection', () => {
  const fog: FogState = {
    fogCols: 20, fogRows: 15, cellPx: 50, revealed: new Array(300).fill(false),
  };

  function fogState(overrides: Partial<FogSelectionState> = {}): FogSelectionState {
    return { mode: 'fog-reveal', fog, anchor: null, cursor: null, ...overrides };
  }

  /** Args of every strokeRect / fillRect call. */
  function rects(ctx: MockCtx, method: 'strokeRect' | 'fillRect'): unknown[][] {
    return ctx.calls.filter((c) => c.method === method).map((c) => c.args);
  }

  it('draws nothing before the cursor is over the map', () => {
    const ctx = makeMockCtx();
    drawFogSelection(ctx, fogState(), viewport3x3);
    expect(ctx.calls).toHaveLength(0);
  });

  it('outlines just the hovered cell when no drag is in progress', () => {
    const ctx = makeMockCtx();
    drawFogSelection(ctx, fogState({ cursor: { x: 137, y: 88 } }), viewport3x3);

    // Snapped to the containing cell (col 2, row 1), not the raw cursor
    expect(rects(ctx, 'strokeRect')).toEqual([[100, 50, 50, 50]]);
    // No fill and no size readout until a drag starts
    expect(count(ctx, 'fillRect')).toBe(0);
    expect(count(ctx, 'fillText')).toBe(0);
  });

  it('draws nothing when the cursor is off the map', () => {
    const ctx = makeMockCtx();
    drawFogSelection(ctx, fogState({ cursor: { x: -10, y: -10 } }), viewport3x3);
    expect(ctx.calls).toHaveLength(0);
  });

  it('snaps the dragged box to cell boundaries, not the raw cursor', () => {
    const ctx = makeMockCtx();
    drawFogSelection(ctx, fogState({
      anchor: { x: 137, y: 88 },   // inside col 2, row 1
      cursor: { x: 233, y: 191 },  // inside col 4, row 3
    }), viewport3x3);

    expect(rects(ctx, 'fillRect')).toEqual([[100, 50, 150, 150]]);
    expect(rects(ctx, 'strokeRect')).toEqual([[100, 50, 150, 150]]);
  });

  it('reports the size in whole squares', () => {
    const ctx = makeMockCtx();
    drawFogSelection(ctx, fogState({
      anchor: { x: 125, y: 175 },  // col 2, row 3
      cursor: { x: 275, y: 475 },  // col 5, row 9  -> 4 x 7
    }), viewport3x3);

    expect(ctx.calls.find((c) => c.method === 'fillText')?.args[0]).toBe('4 × 7');
  });

  it('puts the readout on a filled pill before writing the text', () => {
    const ctx = makeMockCtx();
    drawFogSelection(ctx, fogState({
      anchor: { x: 125, y: 175 }, cursor: { x: 275, y: 475 },
    }), viewport3x3);

    const seq = methods(ctx);
    expect(seq.indexOf('fill')).toBeGreaterThan(-1);
    expect(seq.indexOf('fillText')).toBeGreaterThan(seq.indexOf('fill'));
  });

  it('draws nothing for a drag entirely off the map', () => {
    const ctx = makeMockCtx();
    drawFogSelection(ctx, fogState({
      anchor: { x: -400, y: -400 }, cursor: { x: -200, y: -200 },
    }), viewport3x3);
    expect(count(ctx, 'fillRect')).toBe(0);
    expect(count(ctx, 'strokeRect')).toBe(0);
  });
});
