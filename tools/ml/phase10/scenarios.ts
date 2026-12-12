import { createRng, type Rng } from '../../../app/src/shared/rng';
import { roomInMapFrame } from '../../../app/src/sim/geometry';
import type { Obstacle, Room, Vec2 } from '../../../app/src/sim/types';
import { generateRoom, layoutSeed, mixSeed, randomDynamicsForSeed, type RoomCategory, type Split } from '../common/rooms';

export type Point = Vec2;
export type RotationDeg = 0 | 90 | 180 | 270;

export type Phase12CFamily =
  | 't-house-central'
  | 'two-doors'
  | 'symmetric-rooms'
  | 'hallway-niche'
  | 'table-chairs'
  | 'displaced-obstacle'
  | 'closing-door'
  | 'oblique-wall';

export const PHASE12C_FAMILIES: readonly Phase12CFamily[] = [
  't-house-central',
  'two-doors',
  'symmetric-rooms',
  'hallway-niche',
  'table-chairs',
  'displaced-obstacle',
  'closing-door',
  'oblique-wall',
];

export const PHASE12C_STAGE_OFFSET = 11;
export const MAX_SCENARIO_STAGE = PHASE12C_STAGE_OFFSET + PHASE12C_FAMILIES.length - 1; // 18

export type TruthPortal = {
  readonly id: number;
  readonly from: number;
  readonly to: number;
  readonly endpoints: [Point, Point];
  readonly openIntervalsMs?: readonly [number, number][];
};

export type TruthRoom = {
  readonly id: number;
  readonly polygon: readonly Point[];
};

export type TruthLayout = {
  readonly rooms: readonly TruthRoom[];
  readonly portals: readonly TruthPortal[];
  readonly homeZone: number;
  readonly familyId: string;
  readonly canonicalSignature: string;
  readonly rotationDeg: RotationDeg;
  readonly reflected: boolean;
};

export type ScenarioSeeds = {
  readonly geometrySeed: number;
  readonly dynamicsSeed: number;
  readonly faultSeed: number;
  readonly policySeed: number;
};

export type Scenario = {
  seed: number;
  stage: number;
  split: Split;
  /** Optional explicit Phase 12C family override (maps cleanly without affecting stages 1-10). */
  family?: Phase12CFamily;
  /** Optional coherent transform overrides (defaults to 0/false for stages 1-10 for bit-compatibility). */
  rotationDeg?: RotationDeg;
  reflected?: boolean;
  /** Optional separated seed overrides for evaluating the same geometry under multiple dynamics/fault profiles. */
  dynamicsSeed?: number;
  faultSeed?: number;
  policySeed?: number;
};

export type Layout = Room & { category: RoomCategory };

const GEOMETRY_STREAM = 101;
const DYNAMICS_STREAM = 102;
const FAULT_STREAM = 103;
const POLICY_STREAM = 104;
const ROTATIONS: readonly RotationDeg[] = [0, 90, 180, 270];

/** Deterministic separated seeds so one geometry can be evaluated under multiple dynamics/fault/policy profiles. */
export function deriveScenarioSeeds(baseSeed: number): ScenarioSeeds {
  return {
    geometrySeed: mixSeed(baseSeed, GEOMETRY_STREAM),
    dynamicsSeed: mixSeed(baseSeed, DYNAMICS_STREAM),
    faultSeed: mixSeed(baseSeed, FAULT_STREAM),
    policySeed: mixSeed(baseSeed, POLICY_STREAM),
  };
}

function hashSignature(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

function canonicalSignatureFor(familyId: string, geometrySeed: number, dims: readonly number[]): string {
  const quantized = dims.map(v => Math.round(v * 100)).join(',');
  return `${familyId}:${hashSignature(`${familyId}|${geometrySeed}|${quantized}`)}`;
}

/** Apply coherent reflection (across Y axis) followed by CCW rotation by 0/90/180/270 deg around origin. */
export function transformPoint(point: Point, rotationDeg: RotationDeg, reflected: boolean): Point {
  const rx = reflected ? -point[0] : point[0];
  const ry = point[1];
  switch (rotationDeg) {
    case 0: return [rx, ry];
    case 90: return [-ry, rx];
    case 180: return [-rx, -ry];
    case 270: return [ry, -rx];
  }
}

function transformPolygon(vertices: readonly Point[], rotationDeg: RotationDeg, reflected: boolean): Point[] {
  const mapped = vertices.map(p => transformPoint(p, rotationDeg, reflected));
  return reflected ? mapped.reverse() : mapped;
}

function transformObstacle(obstacle: Obstacle, rotationDeg: RotationDeg, reflected: boolean): Obstacle {
  if (obstacle.type === 'circle') {
    const [x, y] = transformPoint([obstacle.x, obstacle.y], rotationDeg, reflected);
    return { type: 'circle', x, y, r: obstacle.r };
  }
  if (obstacle.type === 'rect') {
    const rawCorners: readonly Point[] = [
      [obstacle.x, obstacle.y],
      [obstacle.x + obstacle.w, obstacle.y],
      [obstacle.x + obstacle.w, obstacle.y + obstacle.h],
      [obstacle.x, obstacle.y + obstacle.h],
    ];
    const corners = rawCorners.map(p => transformPoint(p, rotationDeg, reflected));
    const xs = corners.map(p => p[0]);
    const ys = corners.map(p => p[1]);
    const minX = Math.min(...xs);
    const minY = Math.min(...ys);
    return { type: 'rect', x: minX, y: minY, w: Math.max(...xs) - minX, h: Math.max(...ys) - minY };
  }
  return { type: 'polygon', vertices: transformPolygon(obstacle.vertices, rotationDeg, reflected) };
}

/** Coherently rotate & reflect a map-frame room and its TruthLayout while preserving canonicalSignature. */
export function applyCoherentTransform(
  room: Layout,
  truthLayout: TruthLayout,
  rotationDeg: RotationDeg,
  reflected: boolean,
): { room: Layout; truthLayout: TruthLayout; passages: { x: number; y: number; gap: number }[] } {
  const normalized = room.home.x === 0 && room.home.y === 0 && room.home.headingDeg === 0
    ? room
    : { ...roomInMapFrame(room), category: room.category };
  const isIdentity = rotationDeg === 0 && !reflected;
  const nextRoom: Layout = isIdentity ? room : {
    ...normalized,
    bounds: transformPolygon(normalized.bounds, rotationDeg, reflected),
    obstacles: normalized.obstacles.map(o => transformObstacle(o, rotationDeg, reflected)),
    home: { x: 0, y: 0, headingDeg: 0 },
  };
  const nextRooms: TruthRoom[] = isIdentity ? [...truthLayout.rooms] : truthLayout.rooms.map(r => ({
    id: r.id,
    polygon: transformPolygon(r.polygon, rotationDeg, reflected),
  }));
  const nextPortals: TruthPortal[] = isIdentity ? [...truthLayout.portals] : truthLayout.portals.map(p => ({
    ...p,
    endpoints: [
      transformPoint(p.endpoints[0], rotationDeg, reflected),
      transformPoint(p.endpoints[1], rotationDeg, reflected),
    ],
  }));
  const nextTruth: TruthLayout = {
    ...truthLayout,
    rooms: nextRooms,
    portals: nextPortals,
    rotationDeg,
    reflected,
  };
  const passages = nextPortals.map(p => ({
    x: (p.endpoints[0][0] + p.endpoints[1][0]) / 2,
    y: (p.endpoints[0][1] + p.endpoints[1][1]) / 2,
    gap: Math.hypot(p.endpoints[1][0] - p.endpoints[0][0], p.endpoints[1][1] - p.endpoints[0][1]),
  }));
  return { room: nextRoom, truthLayout: nextTruth, passages };
}

function rectPoly(x0: number, y0: number, x1: number, y1: number): Point[] {
  return [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
}

function legCircle(x: number, y: number, r: number): Obstacle {
  return { type: 'circle', x, y, r };
}

function chairLegs(cx: number, cy: number, size: number, r: number): Obstacle[] {
  const h = size / 2 - 0.025;
  return [
    legCircle(cx - h, cy - h, r),
    legCircle(cx + h, cy - h, r),
    legCircle(cx + h, cy + h, r),
    legCircle(cx - h, cy + h, r),
  ];
}

function orientedStripPolygon(a: Point, b: Point, halfThickness: number): Obstacle {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const len = Math.hypot(dx, dy);
  const nx = (-dy / len) * halfThickness;
  const ny = (dx / len) * halfThickness;
  return {
    type: 'polygon',
    vertices: [
      [a[0] + nx, a[1] + ny],
      [b[0] + nx, b[1] + ny],
      [b[0] - nx, b[1] - ny],
      [a[0] - nx, a[1] - ny],
    ],
  };
}

type FamilyDraft = {
  room: Layout;
  truthLayout: TruthLayout;
  width: number;
  faults?: { blackoutMs: number; missingEvery: number; changeAtMs: number };
};

function buildPhase12CFamily(
  family: Phase12CFamily,
  base: number,
  geometrySeed: number,
  faultSeed: number,
): FamilyDraft {
  const rng: Rng = createRng(geometrySeed);
  const faultRng: Rng = createRng(faultSeed);

  switch (family) {
    case 't-house-central': {
      const wC = 2.0 + rng() * 0.5;
      const hTop = 0.95 + rng() * 0.35;
      const hArmBot = 0.85 + rng() * 0.3;
      const hStem = hArmBot + 1.0 + rng() * 0.5;
      const wArm = 1.85 + rng() * 0.55;
      const hArm = hTop + hArmBot;
      const gap1 = 0.46 + rng() * 0.24;
      const y1 = (-hArmBot + hTop) / 2 + (rng() - 0.5) * Math.max(0.1, hArm - gap1 - 0.6);
      const gap2 = 0.46 + rng() * 0.24;
      const y2 = (-hArmBot + hTop) / 2 + (rng() - 0.5) * Math.max(0.1, hArm - gap2 - 0.6);
      const t = 0.1;
      const obstacles: Obstacle[] = [
        // West divider at x = -wC/2
        { type: 'rect', x: -wC / 2 - t / 2, y: -hArmBot, w: t, h: (y1 - gap1 / 2) - (-hArmBot) },
        { type: 'rect', x: -wC / 2 - t / 2, y: y1 + gap1 / 2, w: t, h: hTop - (y1 + gap1 / 2) },
        // East divider at x = +wC/2
        { type: 'rect', x: wC / 2 - t / 2, y: -hArmBot, w: t, h: (y2 - gap2 / 2) - (-hArmBot) },
        { type: 'rect', x: wC / 2 - t / 2, y: y2 + gap2 / 2, w: t, h: hTop - (y2 + gap2 / 2) },
      ];
      const bounds: Point[] = [
        [-wC / 2, -hStem],
        [wC / 2, -hStem],
        [wC / 2, -hArmBot],
        [wC / 2 + wArm, -hArmBot],
        [wC / 2 + wArm, hTop],
        [-wC / 2 - wArm, hTop],
        [-wC / 2 - wArm, -hArmBot],
        [-wC / 2, -hArmBot],
      ];
      const rooms: TruthRoom[] = [
        { id: 1, polygon: rectPoly(-wC / 2, -hStem, wC / 2, hTop) },
        { id: 2, polygon: rectPoly(-wC / 2 - wArm, -hArmBot, -wC / 2, hTop) },
        { id: 3, polygon: rectPoly(wC / 2, -hArmBot, wC / 2 + wArm, hTop) },
      ];
      const portals: TruthPortal[] = [
        { id: 1, from: 1, to: 2, endpoints: [[-wC / 2, y1 - gap1 / 2], [-wC / 2, y1 + gap1 / 2]] },
        { id: 2, from: 1, to: 3, endpoints: [[wC / 2, y2 - gap2 / 2], [wC / 2, y2 + gap2 / 2]] },
      ];
      return {
        room: { name: `${family}-${base}`, category: 'corridor', home: { x: 0, y: 0, headingDeg: 0 }, bounds, obstacles },
        truthLayout: {
          rooms, portals, homeZone: 1, familyId: family,
          canonicalSignature: canonicalSignatureFor(family, geometrySeed, [wC, hTop, hArmBot, hStem, wArm, y1, gap1, y2, gap2]),
          rotationDeg: 0, reflected: false,
        },
        width: wC,
      };
    }

    case 'two-doors':
    case 'closing-door': {
      const w1 = 2.2 + rng() * 0.6;
      const w2 = 2.2 + rng() * 0.6;
      const h = 3.2 + rng() * 0.8;
      const gap1 = 0.46 + rng() * 0.2;
      const gap2 = 0.46 + rng() * 0.2;
      const y1 = -h * 0.26 + (rng() - 0.5) * 0.2;
      const y2 = h * 0.26 + (rng() - 0.5) * 0.2;
      const divX = w1 / 2;
      const t = 0.1;
      const obstacles: Obstacle[] = [
        { type: 'rect', x: divX - t / 2, y: -h / 2, w: t, h: (y1 - gap1 / 2) - (-h / 2) },
        { type: 'rect', x: divX - t / 2, y: y1 + gap1 / 2, w: t, h: (y2 - gap2 / 2) - (y1 + gap1 / 2) },
        { type: 'rect', x: divX - t / 2, y: y2 + gap2 / 2, w: t, h: h / 2 - (y2 + gap2 / 2) },
      ];
      const bounds = rectPoly(-w1 / 2, -h / 2, w1 / 2 + w2, h / 2);
      const rooms: TruthRoom[] = [
        { id: 1, polygon: rectPoly(-w1 / 2, -h / 2, divX, h / 2) },
        { id: 2, polygon: rectPoly(divX, -h / 2, divX + w2, h / 2) },
      ];
      const closeAtMs = family === 'closing-door' ? 40_000 + Math.floor(faultRng() * 25_000) : undefined;
      const portals: TruthPortal[] = [
        {
          id: 1, from: 1, to: 2,
          endpoints: [[divX, y1 - gap1 / 2], [divX, y1 + gap1 / 2]],
          ...(closeAtMs !== undefined ? { openIntervalsMs: [[0, closeAtMs]] as const } : {}),
        },
        {
          id: 2, from: 1, to: 2,
          endpoints: [[divX, y2 - gap2 / 2], [divX, y2 + gap2 / 2]],
        },
      ];
      return {
        room: { name: `${family}-${base}`, category: 'corridor', home: { x: 0, y: 0, headingDeg: 0 }, bounds, obstacles },
        truthLayout: {
          rooms, portals, homeZone: 1, familyId: family,
          canonicalSignature: canonicalSignatureFor(family, geometrySeed, [w1, w2, h, y1, gap1, y2, gap2]),
          rotationDeg: 0, reflected: false,
        },
        width: w1,
      };
    }

    case 'symmetric-rooms': {
      const rw = 2.2 + rng() * 0.5;
      const rh = 2.4 + rng() * 0.5;
      const cw = 1.4 + rng() * 0.5;
      const ch = 0.95 + rng() * 0.25;
      const jamb = 0.14;
      const gap = ch - 2 * jamb;
      const x1 = rw / 2;
      const x2 = rw / 2 + cw;
      const t = 0.1;
      const boxSize = 0.28;
      const obstacles: Obstacle[] = [
        // Symmetric jambs on corridor entrance 1
        { type: 'rect', x: x1 - t / 2, y: -ch / 2, w: t, h: jamb },
        { type: 'rect', x: x1 - t / 2, y: ch / 2 - jamb, w: t, h: jamb },
        // Symmetric jambs on corridor entrance 2
        { type: 'rect', x: x2 - t / 2, y: -ch / 2, w: t, h: jamb },
        { type: 'rect', x: x2 - t / 2, y: ch / 2 - jamb, w: t, h: jamb },
        // Identical corner box in Room 1 and Room 3 to create adversarial geometric symmetry
        { type: 'rect', x: -rw / 2 + 0.15, y: rh / 2 - 0.15 - boxSize, w: boxSize, h: boxSize },
        { type: 'rect', x: x2 + 0.15, y: rh / 2 - 0.15 - boxSize, w: boxSize, h: boxSize },
      ];
      const bounds: Point[] = [
        [-rw / 2, -rh / 2],
        [x1, -rh / 2],
        [x1, -ch / 2],
        [x2, -ch / 2],
        [x2, -rh / 2],
        [x2 + rw, -rh / 2],
        [x2 + rw, rh / 2],
        [x2, rh / 2],
        [x2, ch / 2],
        [x1, ch / 2],
        [x1, rh / 2],
        [-rw / 2, rh / 2],
      ];
      const rooms: TruthRoom[] = [
        { id: 1, polygon: rectPoly(-rw / 2, -rh / 2, x1, rh / 2) },
        { id: 2, polygon: rectPoly(x1, -ch / 2, x2, ch / 2) },
        { id: 3, polygon: rectPoly(x2, -rh / 2, x2 + rw, rh / 2) },
      ];
      const portals: TruthPortal[] = [
        { id: 1, from: 1, to: 2, endpoints: [[x1, -gap / 2], [x1, gap / 2]] },
        { id: 2, from: 2, to: 3, endpoints: [[x2, -gap / 2], [x2, gap / 2]] },
      ];
      return {
        room: { name: `${family}-${base}`, category: 'corridor', home: { x: 0, y: 0, headingDeg: 0 }, bounds, obstacles },
        truthLayout: {
          rooms, portals, homeZone: 1, familyId: family,
          canonicalSignature: canonicalSignatureFor(family, geometrySeed, [rw, rh, cw, ch, gap]),
          rotationDeg: 0, reflected: false,
        },
        width: rw,
      };
    }

    case 'hallway-niche': {
      const corrLen = 2.8 + rng() * 0.7;
      const corrH = 1.15 + rng() * 0.25;
      const xWest = -1.0;
      const xEast = xWest + corrLen;
      const nw = 0.52 + rng() * 0.18;
      const nd = 0.52 + rng() * 0.22;
      const nx0 = 0.25 + rng() * Math.max(0.1, xEast - 0.6 - nw - 0.25);
      const rw = 2.2 + rng() * 0.6;
      const rh = 2.4 + rng() * 0.6;
      const gap = Math.min(corrH - 0.24, 0.50 + rng() * 0.22);
      const yDoor = (rng() - 0.5) * Math.max(0.05, corrH - gap - 0.26);
      const t = 0.1;
      const obstacles: Obstacle[] = [
        { type: 'rect', x: xEast - t / 2, y: -corrH / 2, w: t, h: (yDoor - gap / 2) - (-corrH / 2) },
        { type: 'rect', x: xEast - t / 2, y: yDoor + gap / 2, w: t, h: corrH / 2 - (yDoor + gap / 2) },
      ];
      const bounds: Point[] = [
        [xWest, -corrH / 2],
        [xEast, -corrH / 2],
        [xEast, -rh / 2],
        [xEast + rw, -rh / 2],
        [xEast + rw, rh / 2],
        [xEast, rh / 2],
        [xEast, corrH / 2],
        [nx0 + nw, corrH / 2],
        [nx0 + nw, corrH / 2 + nd],
        [nx0, corrH / 2 + nd],
        [nx0, corrH / 2],
        [xWest, corrH / 2],
      ];
      const rooms: TruthRoom[] = [
        {
          id: 1,
          polygon: [
            [xWest, -corrH / 2],
            [xEast, -corrH / 2],
            [xEast, corrH / 2],
            [nx0 + nw, corrH / 2],
            [nx0 + nw, corrH / 2 + nd],
            [nx0, corrH / 2 + nd],
            [nx0, corrH / 2],
            [xWest, corrH / 2],
          ],
        },
        { id: 2, polygon: rectPoly(xEast, -rh / 2, xEast + rw, rh / 2) },
      ];
      const portals: TruthPortal[] = [
        { id: 1, from: 1, to: 2, endpoints: [[xEast, yDoor - gap / 2], [xEast, yDoor + gap / 2]] },
      ];
      return {
        room: { name: `${family}-${base}`, category: 'corridor', home: { x: 0, y: 0, headingDeg: 0 }, bounds, obstacles },
        truthLayout: {
          rooms, portals, homeZone: 1, familyId: family,
          canonicalSignature: canonicalSignatureFor(family, geometrySeed, [corrLen, corrH, nx0, nw, nd, rw, rh, yDoor, gap]),
          rotationDeg: 0, reflected: false,
        },
        width: corrLen,
      };
    }

    case 'table-chairs': {
      const w = 3.8 + rng() * 0.7;
      const h = 3.2 + rng() * 0.6;
      const xMin = -1.1;
      const xMax = xMin + w;
      const tx = 1.2 + rng() * 0.25;
      const ty = (rng() - 0.5) * 0.25;
      const tw = 1.2 + rng() * 0.25;
      const th = 0.8 + rng() * 0.16;
      const legR = 0.032;
      const chairR = 0.02;
      const chairSize = 0.38;
      const gap = 0.16 + rng() * 0.06;
      const obstacles: Obstacle[] = [
        // 4 table legs
        legCircle(tx - tw / 2 + 0.06, ty - th / 2 + 0.06, legR),
        legCircle(tx + tw / 2 - 0.06, ty - th / 2 + 0.06, legR),
        legCircle(tx + tw / 2 - 0.06, ty + th / 2 - 0.06, legR),
        legCircle(tx - tw / 2 + 0.06, ty + th / 2 - 0.06, legR),
        // 4 chairs (2 north, 2 south)
        ...chairLegs(tx - tw * 0.26, ty + th / 2 + gap + chairSize / 2, chairSize, chairR),
        ...chairLegs(tx + tw * 0.26, ty + th / 2 + gap + chairSize / 2, chairSize, chairR),
        ...chairLegs(tx - tw * 0.26, ty - th / 2 - gap - chairSize / 2, chairSize, chairR),
        ...chairLegs(tx + tw * 0.26, ty - th / 2 - gap - chairSize / 2, chairSize, chairR),
      ];
      const bounds = rectPoly(xMin, -h / 2, xMax, h / 2);
      const rooms: TruthRoom[] = [{ id: 1, polygon: bounds }];
      return {
        room: { name: `${family}-${base}`, category: 'table-legs', home: { x: 0, y: 0, headingDeg: 0 }, bounds, obstacles },
        truthLayout: {
          rooms, portals: [], homeZone: 1, familyId: family,
          canonicalSignature: canonicalSignatureFor(family, geometrySeed, [w, h, tx, ty, tw, th, gap]),
          rotationDeg: 0, reflected: false,
        },
        width: w,
      };
    }

    case 'displaced-obstacle': {
      const w1 = 2.4 + rng() * 0.5;
      const w2 = 2.4 + rng() * 0.5;
      const h = 2.8 + rng() * 0.6;
      const divX = w1 / 2;
      const gap = 0.5 + rng() * 0.22;
      const yDoor = (rng() - 0.5) * (h - gap - 0.9);
      const t = 0.1;
      const shiftX = -0.35 + rng() * 0.55;
      const shiftY = -0.75 - rng() * 0.35;
      const shiftX2 = divX + w2 * 0.45 + (rng() - 0.5) * 0.35;
      const shiftY2 = (rng() - 0.5) * 0.7;
      const obstacles: Obstacle[] = [
        { type: 'rect', x: divX - t / 2, y: -h / 2, w: t, h: (yDoor - gap / 2) - (-h / 2) },
        { type: 'rect', x: divX - t / 2, y: yDoor + gap / 2, w: t, h: h / 2 - (yDoor + gap / 2) },
        // Shifted obstacles off nominal room centers
        { type: 'rect', x: shiftX, y: shiftY, w: 0.42, h: 0.32 },
        { type: 'rect', x: shiftX2, y: shiftY2, w: 0.38, h: 0.38 },
      ];
      const bounds = rectPoly(-w1 / 2, -h / 2, divX + w2, h / 2);
      const rooms: TruthRoom[] = [
        { id: 1, polygon: rectPoly(-w1 / 2, -h / 2, divX, h / 2) },
        { id: 2, polygon: rectPoly(divX, -h / 2, divX + w2, h / 2) },
      ];
      const portals: TruthPortal[] = [
        { id: 1, from: 1, to: 2, endpoints: [[divX, yDoor - gap / 2], [divX, yDoor + gap / 2]] },
      ];
      return {
        room: { name: `${family}-${base}`, category: 'cluttered', home: { x: 0, y: 0, headingDeg: 0 }, bounds, obstacles },
        truthLayout: {
          rooms, portals, homeZone: 1, familyId: family,
          canonicalSignature: canonicalSignatureFor(family, geometrySeed, [w1, w2, h, yDoor, gap, shiftX, shiftY, shiftX2, shiftY2]),
          rotationDeg: 0, reflected: false,
        },
        width: w1,
        faults: {
          blackoutMs: 1_000_000,
          missingEvery: 1_000_000,
          changeAtMs: 35_000 + Math.floor(faultRng() * 25_000),
        },
      };
    }

    case 'oblique-wall': {
      const h = 2.8 + rng() * 0.5;
      const left = -(1.4 + rng() * 0.4);
      const right = 3.5 + rng() * 0.5;
      const chamfer = 0.7 + rng() * 0.25;
      const xMid = 1.25 + rng() * 0.25;
      const sign = rng() < 0.5 ? 1 : -1;
      const slope = sign * (0.30 + rng() * 0.18);
      const xBot = xMid - slope * (h / 2);
      const xTop = xMid + slope * (h / 2);
      const p0: Point = [xBot, -h / 2];
      const p1: Point = [xTop, h / 2];
      const len = Math.hypot(p1[0] - p0[0], p1[1] - p0[1]);
      const ux = (p1[0] - p0[0]) / len;
      const uy = (p1[1] - p0[1]) / len;
      const gap = 0.52 + rng() * 0.22;
      const sMid = len * (0.35 + rng() * 0.30);
      const e0: Point = [p0[0] + ux * (sMid - gap / 2), p0[1] + uy * (sMid - gap / 2)];
      const e1: Point = [p0[0] + ux * (sMid + gap / 2), p0[1] + uy * (sMid + gap / 2)];
      const obstacles: Obstacle[] = [
        orientedStripPolygon(p0, e0, 0.05),
        orientedStripPolygon(e1, p1, 0.05),
      ];
      const bounds: Point[] = [
        [left, -h / 2],
        [right, -h / 2],
        [right, h / 2 - chamfer],
        [right - chamfer, h / 2],
        [left, h / 2],
      ];
      const rooms: TruthRoom[] = [
        { id: 1, polygon: [[left, -h / 2], [xBot, -h / 2], [xTop, h / 2], [left, h / 2]] },
        { id: 2, polygon: [[xBot, -h / 2], [right, -h / 2], [right, h / 2 - chamfer], [right - chamfer, h / 2], [xTop, h / 2]] },
      ];
      const portals: TruthPortal[] = [
        { id: 1, from: 1, to: 2, endpoints: [e0, e1] },
      ];
      return {
        room: { name: `${family}-${base}`, category: 'l-shape', home: { x: 0, y: 0, headingDeg: 0 }, bounds, obstacles },
        truthLayout: {
          rooms, portals, homeZone: 1, familyId: family,
          canonicalSignature: canonicalSignatureFor(family, geometrySeed, [h, left, right, chamfer, xMid, slope, sMid, gap]),
          rotationDeg: 0, reflected: false,
        },
        width: xMid - left,
      };
    }
  }
}

/** Separate layout ranges, even when selecting a particular Phase 9 room family.
 * Stages 1-10 preserve exact existing geometry & seeds for backward compatibility;
 * stages 11-18 (or explicit `family`) select Phase 12C layouts without X-axis bias. */
export function scenario({
  seed, stage, split, family: explicitFamily, rotationDeg: explicitRot, reflected: explicitRef,
  dynamicsSeed: explicitDynSeed, faultSeed: explicitFaultSeed, policySeed: explicitPolicySeed,
}: Scenario) {
  if (!Number.isSafeInteger(stage) || stage < 1 || stage > MAX_SCENARIO_STAGE ||
      !Number.isSafeInteger(seed) || seed < 0 || seed >= 1_000_000) throw new Error('Invalid stage or seed');

  const base = layoutSeed(split, seed);
  const episodeSeed = mixSeed(base, stage);
  const derived = deriveScenarioSeeds(episodeSeed);
  const seeds: ScenarioSeeds = {
    geometrySeed: derived.geometrySeed,
    dynamicsSeed: explicitDynSeed ?? derived.dynamicsSeed,
    faultSeed: explicitFaultSeed ?? derived.faultSeed,
    policySeed: explicitPolicySeed ?? derived.policySeed,
  };

  // Phase 12C families (stages 11-18 or explicit family override)
  const phase12Family = explicitFamily ?? (stage >= PHASE12C_STAGE_OFFSET
    ? PHASE12C_FAMILIES[stage - PHASE12C_STAGE_OFFSET]
    : undefined);
  if (phase12Family) {
    const draft = buildPhase12CFamily(phase12Family, base, seeds.geometrySeed, seeds.faultSeed);
    const rotRng = createRng(mixSeed(seeds.geometrySeed, 777));
    const rotationDeg = explicitRot ?? ROTATIONS[Math.floor(rotRng() * ROTATIONS.length)]!;
    const reflected = explicitRef ?? (rotRng() < 0.5);
    const transformed = applyCoherentTransform(draft.room, draft.truthLayout, rotationDeg, reflected);
    const noiseRng = createRng(seeds.faultSeed);
    return {
      layoutSeed: base,
      episodeSeed,
      seeds,
      room: transformed.room,
      truthLayout: transformed.truthLayout,
      zones: transformed.truthLayout.rooms.length,
      width: draft.width,
      passages: transformed.passages,
      dynamics: randomDynamicsForSeed(seeds.dynamicsSeed),
      noise: { impactDirectionNoiseDeg: 5 * noiseRng() },
      faults: draft.faults,
    };
  }

  // Legacy stages 1-10: exact bit-identical draws and room geometry
  const random = createRng(episodeSeed);
  const family = stage <= 3 ? 0 : stage === 4 ? 1 : stage === 5 ? 2 : 4 + seed % 2;
  // Preserve the split when aligning the seed to a family. Keep the original id for custom rooms.
  const splitBase = layoutSeed(split, 0);
  const aligned = splitBase + 6 * (seed % 166_666) + (family - splitBase % 6 + 6) % 6;
  const id = stage < 7 ? aligned : base;
  const width = 2.2 + random() * 1.1;
  const height = 2.4 + random() * 1.8;
  const zones = stage < 7 ? 1 : stage === 7 ? 2 : 3;
  const passages: { x: number; y: number; gap: number }[] = [];
  const obstacles: Obstacle[] = [];
  for (let z = 1; z < zones; z++) {
    const x = (z - 0.5) * width;
    const gap = 0.38 + random() * 0.48;
    const y = (random() - 0.5) * (height - gap - 0.8);
    passages.push({ x, y, gap });
    obstacles.push(
      { type: 'rect', x, y: -height / 2, w: 0.1, h: height / 2 + y - gap / 2 },
      { type: 'rect', x, y: y + gap / 2, w: 0.1, h: height / 2 - y - gap / 2 },
    );
  }
  if (stage >= 9) {
    // A concave furniture footprint leaves a three-sided trap with a navigable exit.
    obstacles.push({
      type: 'polygon',
      vertices: [
        [width - 0.4, -0.4], [width + 0.4, -0.4], [width + 0.4, 0.4],
        [width + 0.25, 0.4], [width + 0.25, -0.25], [width - 0.25, -0.25],
        [width - 0.25, 0.4], [width - 0.4, 0.4],
      ],
    });
  }
  const left = -width / 2;
  const right = left + zones * width;
  const room: Layout = stage < 7 ? generateRoom(id) : {
    name: 'connected-' + zones + '-' + base, category: 'corridor',
    home: { x: 0, y: 0, headingDeg: 0 }, obstacles,
    bounds: [[left, -height / 2], [right, -height / 2], [right, height / 2], [left, height / 2]],
  };

  // Build explicit polygon TruthLayout in map frame (matching Simulator's roomInMapFrame coordinates)
  let baseTruthLayout: TruthLayout;
  if (stage < 7) {
    const inMap = roomInMapFrame(room);
    baseTruthLayout = {
      rooms: [{ id: 1, polygon: inMap.bounds }],
      portals: [],
      homeZone: 1,
      familyId: `phase9-${room.category}`,
      canonicalSignature: canonicalSignatureFor(`phase9-${room.category}`, id, [inMap.bounds.length]),
      rotationDeg: 0,
      reflected: false,
    };
  } else {
    const truthRooms: TruthRoom[] = [];
    const truthPortals: TruthPortal[] = [];
    for (let z = 1; z <= zones; z++) {
      const x0 = z === 1 ? left : passages[z - 2]!.x + 0.05;
      const x1 = z === zones ? right : passages[z - 1]!.x + 0.05;
      truthRooms.push({ id: z, polygon: rectPoly(x0, -height / 2, x1, height / 2) });
    }
    for (let z = 1; z < zones; z++) {
      const p = passages[z - 1]!;
      truthPortals.push({
        id: z,
        from: z,
        to: z + 1,
        endpoints: [[p.x + 0.05, p.y - p.gap / 2], [p.x + 0.05, p.y + p.gap / 2]],
      });
    }
    baseTruthLayout = {
      rooms: truthRooms,
      portals: truthPortals,
      homeZone: 1,
      familyId: `connected-${zones}`,
      canonicalSignature: canonicalSignatureFor(
        `connected-${zones}`,
        base,
        [width, height, ...passages.flatMap(p => [p.x, p.y, p.gap])],
      ),
      rotationDeg: 0,
      reflected: false,
    };
  }

  const rotationDeg: RotationDeg = explicitRot ?? 0;
  const reflected = explicitRef ?? false;
  const isRotated = rotationDeg !== 0 || reflected;
  const transformed = isRotated ? applyCoherentTransform(room, baseTruthLayout, rotationDeg, reflected) : null;

  const dynamics = stage >= 9
    ? randomDynamicsForSeed(explicitDynSeed ?? episodeSeed)
    : undefined;
  const noise = stage === 1
    ? { scaleError: 0, turnBias: 0, locatorNoise: 0, wallSlip: 0, headCollisionRate: 0 }
    : { impactDirectionNoiseDeg: stage >= 10 ? 5 + 10 * random() : stage >= 6 ? 5 * random() : 0 };
  const faults = stage === 10
    ? {
      blackoutMs: 20_000 + Math.floor(random() * 30_000),
      missingEvery: 6 + Math.floor(random() * 8),
      changeAtMs: 70_000,
    }
    : undefined;

  return {
    layoutSeed: id,
    episodeSeed,
    seeds,
    room: transformed ? transformed.room : room,
    truthLayout: transformed ? transformed.truthLayout : baseTruthLayout,
    zones,
    width,
    passages: transformed ? transformed.passages : passages,
    dynamics,
    noise,
    faults,
  };
}

// ---------------------------------------------------------------------------
// Pure polygon & portal geometry helpers (simulator truth evaluation only)
// ---------------------------------------------------------------------------

function pointOnSegment(p: Point, a: Point, b: Point, eps = 1e-9): boolean {
  const cross = (p[0] - a[0]) * (b[1] - a[1]) - (p[1] - a[1]) * (b[0] - a[0]);
  if (Math.abs(cross) > eps * Math.max(1, Math.hypot(b[0] - a[0], b[1] - a[1]))) return false;
  return p[0] >= Math.min(a[0], b[0]) - eps && p[0] <= Math.max(a[0], b[0]) + eps
    && p[1] >= Math.min(a[1], b[1]) - eps && p[1] <= Math.max(a[1], b[1]) + eps;
}

/** Ray-casting point-in-polygon test (inclusive of boundary edges). */
export function pointInPolygon(point: Point, polygon: readonly Point[]): boolean {
  if (polygon.length < 3) return false;
  const [px, py] = point;
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const a = polygon[i]!;
    const b = polygon[j]!;
    if (pointOnSegment(point, a, b)) return true;
    const [ax, ay] = a;
    const [bx, by] = b;
    if ((ay > py) !== (by > py) && px < ax + ((py - ay) * (bx - ax)) / (by - ay)) {
      inside = !inside;
    }
  }
  return inside;
}

/** Distance from point p to line segment [a, b]. */
export function pointToSegmentDistance(p: Point, a: Point, b: Point): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const len2 = dx * dx + dy * dy;
  if (len2 <= 1e-12) return Math.hypot(p[0] - a[0], p[1] - a[1]);
  const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2));
  return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy));
}

/** Check whether a portal is open at timestamp tMs (always open when openIntervalsMs is unset). */
export function isPortalOpenAt(portal: Pick<TruthPortal, 'openIntervalsMs'>, tMs: number): boolean {
  if (!portal.openIntervalsMs || portal.openIntervalsMs.length === 0) return true;
  return portal.openIntervalsMs.some(([start, end]) => tMs >= start && tMs <= end);
}

function orient2d(a: Point, b: Point, c: Point): number {
  return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
}

/** Pure 2D segment-portal intersection test. If `tMs` is provided, also checks `openIntervalsMs`. */
export function segmentIntersectsPortal(
  a: Point,
  b: Point,
  portal: Pick<TruthPortal, 'endpoints' | 'openIntervalsMs'>,
  tMs?: number,
): boolean {
  if (tMs !== undefined && !isPortalOpenAt(portal, tMs)) return false;
  const [c, d] = portal.endpoints;
  const eps = 1e-9;
  const o1 = orient2d(a, b, c);
  const o2 = orient2d(a, b, d);
  const o3 = orient2d(c, d, a);
  const o4 = orient2d(c, d, b);
  if (((o1 > eps && o2 < -eps) || (o1 < -eps && o2 > eps)) &&
      ((o3 > eps && o4 < -eps) || (o3 < -eps && o4 > eps))) {
    return true;
  }
  if (Math.abs(o1) <= eps && pointOnSegment(c, a, b)) return true;
  if (Math.abs(o2) <= eps && pointOnSegment(d, a, b)) return true;
  if (Math.abs(o3) <= eps && pointOnSegment(a, c, d)) return true;
  if (Math.abs(o4) <= eps && pointOnSegment(b, c, d)) return true;
  return false;
}

export type TrajectorySample = { readonly x: number; readonly y: number; readonly t?: number };

export type ZoneVisitOptions = {
  /** Minimum penetration distance past a crossed portal into the target room (m). Default 0.08 m. */
  minPenetrationM?: number;
  /** Minimum dwell time inside a non-home room when timestamps exist (ms). Default 200 ms. */
  minDwellMs?: number;
  /** Minimum distinct spatial sectors (out of 4 quadrants) required for useful work. Default 2. */
  minDistinctSectors?: number;
  /** Minimum visited interior cell fraction required for useful work. Default 0.12. */
  minInteriorFraction?: number;
  /** Grid cell size for interior fraction discretization (m). Default 0.25 m. */
  interiorCellSizeM?: number;
  /** Robot sweep radius around trajectory samples when marking interior cells (m). Default 0.25 m. */
  sweepRadiusM?: number;
};

export type TruthZoneMetric = {
  readonly id: number;
  readonly visited: boolean;
  readonly firstEntryMs: number | null;
  readonly dwellMs: number;
  readonly distinctSectors: number;
  readonly visitedInteriorFraction: number;
  readonly usefulWork: boolean;
};

export type TruthZoneVisitEvaluation = {
  readonly visitedZones: Set<number>;
  readonly usefulZones: Set<number>;
  readonly crossedPortals: Set<number>;
  readonly portalFirstCrossMs: ReadonlyMap<number, number>;
  readonly perZone: readonly TruthZoneMetric[];
  readonly allZonesVisited: boolean;
  readonly allZonesUseful: boolean;
};

type RoomGeomCache = {
  id: number;
  polygon: readonly Point[];
  midX: number;
  midY: number;
  interiorCells: readonly Point[];
  portals: readonly TruthPortal[];
};

function buildRoomCache(truthLayout: TruthLayout, cellSize: number): RoomGeomCache[] {
  return truthLayout.rooms.map(room => {
    const xs = room.polygon.map(p => p[0]);
    const ys = room.polygon.map(p => p[1]);
    const minX = Math.min(...xs);
    const maxX = Math.max(...xs);
    const minY = Math.min(...ys);
    const maxY = Math.max(...ys);
    const interiorCells: Point[] = [];
    for (let y = minY + cellSize / 2; y < maxY; y += cellSize) {
      for (let x = minX + cellSize / 2; x < maxX; x += cellSize) {
        if (pointInPolygon([x, y], room.polygon)) interiorCells.push([x, y]);
      }
    }
    return {
      id: room.id,
      polygon: room.polygon,
      midX: (minX + maxX) / 2,
      midY: (minY + maxY) / 2,
      interiorCells,
      portals: truthLayout.portals.filter(p => p.from === room.id || p.to === room.id),
    };
  });
}

function locateRoom(pt: Point, rooms: readonly RoomGeomCache[], preferredId?: number): RoomGeomCache | undefined {
  if (preferredId !== undefined) {
    const pref = rooms.find(r => r.id === preferredId);
    if (pref && pointInPolygon(pt, pref.polygon)) return pref;
  }
  return rooms.find(r => pointInPolygon(pt, r.polygon));
}

/**
 * Polygon-based ground-truth room visit & useful work evaluator.
 * Maintains an explicit Set<number> of genuinely visited room IDs (NEVER inferring intermediate IDs from maxZoneId):
 * crossing directly from room 1 to room 5 marks {1, 5} and never marks rooms 2, 3, or 4.
 */
export function evaluateTruthZoneVisits(
  trajectory: readonly TrajectorySample[],
  truthLayout: TruthLayout,
  options: ZoneVisitOptions = {},
): TruthZoneVisitEvaluation {
  const minPenetrationM = options.minPenetrationM ?? 0.08;
  const minDwellMs = options.minDwellMs ?? 200;
  const minDistinctSectors = options.minDistinctSectors ?? 2;
  const minInteriorFraction = options.minInteriorFraction ?? 0.12;
  const cellSize = options.interiorCellSizeM ?? 0.25;
  const sweepRadiusM = options.sweepRadiusM ?? 0.25;
  const sweepR2 = sweepRadiusM * sweepRadiusM;

  const caches = buildRoomCache(truthLayout, cellSize);
  const visitedZones = new Set<number>();
  const crossedPortals = new Set<number>();
  const portalFirstCrossMs = new Map<number, number>();
  // Track which non-home rooms were reached via a genuine portal crossing
  const enteredViaPortal = new Set<number>([truthLayout.homeZone]);
  const penetratedRooms = new Set<number>([truthLayout.homeZone]);
  const firstEntryMs = new Map<number, number>();
  const dwellMs = new Map<number, number>();
  const sectorsByRoom = new Map<number, Set<number>>();
  const visitedCellsByRoom = new Map<number, Uint8Array>();

  for (const r of caches) {
    dwellMs.set(r.id, 0);
    sectorsByRoom.set(r.id, new Set<number>());
    visitedCellsByRoom.set(r.id, new Uint8Array(r.interiorCells.length));
  }

  const hasTimestamps = trajectory.length >= 2 && trajectory[0]?.t !== undefined && trajectory[trajectory.length - 1]?.t !== undefined;
  let currentRoomId: number | undefined;

  for (let i = 0; i < trajectory.length; i++) {
    const sample = trajectory[i]!;
    const pt: Point = [sample.x, sample.y];
    const tMs = sample.t;

    if (i > 0) {
      const prev = trajectory[i - 1]!;
      const prevPt: Point = [prev.x, prev.y];
      for (const portal of truthLayout.portals) {
        if (segmentIntersectsPortal(prevPt, pt, portal, tMs)) {
          crossedPortals.add(portal.id);
          if (tMs !== undefined && !portalFirstCrossMs.has(portal.id)) portalFirstCrossMs.set(portal.id, tMs);
          if (currentRoomId === portal.from || enteredViaPortal.has(portal.from)) enteredViaPortal.add(portal.to);
          if (currentRoomId === portal.to || enteredViaPortal.has(portal.to)) enteredViaPortal.add(portal.from);
        }
      }
    }

    // Prefer a room that is NOT the previous room if we just crossed a portal into it
    const room = locateRoom(pt, caches, undefined);
    if (!room) continue;
    currentRoomId = room.id;

    if (i === 0 && room.id === truthLayout.homeZone) {
      visitedZones.add(room.id);
      if (tMs !== undefined && !firstEntryMs.has(room.id)) firstEntryMs.set(room.id, tMs);
    }

    if (i > 0 && hasTimestamps && trajectory[i - 1]!.t !== undefined && tMs !== undefined) {
      const dt = Math.max(0, tMs - trajectory[i - 1]!.t!);
      dwellMs.set(room.id, (dwellMs.get(room.id) ?? 0) + dt);
    }

    // Check penetration past room portals (for rooms with portals)
    const minPortalDist = room.portals.length === 0
      ? Infinity
      : Math.min(...room.portals.map(p => pointToSegmentDistance(pt, p.endpoints[0], p.endpoints[1])));

    if (minPortalDist >= minPenetrationM) {
      penetratedRooms.add(room.id);
      // Record spatial quadrant sector only when clear of portal thresholds
      const sx = pt[0] >= room.midX ? 1 : 0;
      const sy = pt[1] >= room.midY ? 2 : 0;
      sectorsByRoom.get(room.id)!.add(sx + sy);
    }

    // Mark swept interior cells in this room
    const visitedArr = visitedCellsByRoom.get(room.id)!;
    for (let c = 0; c < room.interiorCells.length; c++) {
      if (visitedArr[c]) continue;
      const cell = room.interiorCells[c]!;
      const dx = pt[0] - cell[0];
      const dy = pt[1] - cell[1];
      if (dx * dx + dy * dy <= sweepR2) visitedArr[c] = 1;
    }

    // Commit genuine visit for room
    const portalOk = truthLayout.portals.length === 0 || enteredViaPortal.has(room.id);
    const dwellOk = room.id === truthLayout.homeZone || !hasTimestamps || (dwellMs.get(room.id) ?? 0) >= minDwellMs;
    if (portalOk && penetratedRooms.has(room.id) && dwellOk) {
      visitedZones.add(room.id);
      if (tMs !== undefined && !firstEntryMs.has(room.id)) firstEntryMs.set(room.id, tMs);
    }
  }

  const usefulZones = new Set<number>();
  const perZone: TruthZoneMetric[] = caches.map(room => {
    const visited = visitedZones.has(room.id);
    const visitedArr = visitedCellsByRoom.get(room.id)!;
    let coveredCells = 0;
    for (let c = 0; c < visitedArr.length; c++) coveredCells += visitedArr[c]!;
    const visitedInteriorFraction = room.interiorCells.length > 0 ? coveredCells / room.interiorCells.length : 0;
    const distinctSectors = sectorsByRoom.get(room.id)!.size;
    const usefulWork = visited && distinctSectors >= minDistinctSectors && visitedInteriorFraction >= minInteriorFraction;
    if (usefulWork) usefulZones.add(room.id);
    return {
      id: room.id,
      visited,
      firstEntryMs: firstEntryMs.get(room.id) ?? null,
      dwellMs: dwellMs.get(room.id) ?? 0,
      distinctSectors,
      visitedInteriorFraction,
      usefulWork,
    };
  });

  return {
    visitedZones,
    usefulZones,
    crossedPortals,
    portalFirstCrossMs,
    perZone,
    allZonesVisited: truthLayout.rooms.every(r => visitedZones.has(r.id)),
    allZonesUseful: truthLayout.rooms.every(r => usefulZones.has(r.id)),
  };
}
