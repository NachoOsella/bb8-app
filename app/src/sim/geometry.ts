import type { Obstacle, Room, TruthGrid, Vec2 } from './types';

type Edge = { ax: number; ay: number; dx: number; dy: number; length2: number; nx: number; ny: number };
type Polygon = { edges: Edge[] };
type Surface = { nx: number; ny: number; depth: number };
type Body = Polygon | Extract<Obstacle, { type: 'circle' }>;

function rectangle({ x, y, w, h }: Extract<Obstacle, { type: 'rect' }>): readonly Vec2[] {
  return [[x, y], [x + w, y], [x + w, y + h], [x, y + h]];
}

export function roomInMapFrame(room: Room): Room {
  const angle = room.home.headingDeg * Math.PI / 180;
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  const transform = ([x, y]: Vec2): Vec2 => [
    c * (x - room.home.x) - s * (y - room.home.y),
    s * (x - room.home.x) + c * (y - room.home.y),
  ];
  return {
    name: room.name,
    bounds: room.bounds.map(transform),
    obstacles: room.obstacles.map(obstacle => {
      if (obstacle.type === 'circle') {
        const [x, y] = transform([obstacle.x, obstacle.y]);
        return { ...obstacle, x, y };
      }
      return { type: 'polygon', vertices: (obstacle.type === 'rect' ? rectangle(obstacle) : obstacle.vertices).map(transform) };
    }),
    home: { x: 0, y: 0, headingDeg: 0 },
  };
}

function polygon(vertices: readonly Vec2[]): Polygon {
  const edges: Edge[] = [];
  let area2 = 0;
  for (let i = 0; i < vertices.length; i++) {
    const [ax, ay] = vertices[i]!;
    const [bx, by] = vertices[(i + 1) % vertices.length]!;
    area2 += ax * by - ay * bx;
  }
  const winding = Math.sign(area2);
  for (let i = 0; i < vertices.length; i++) {
    const [ax, ay] = vertices[i]!;
    const [bx, by] = vertices[(i + 1) % vertices.length]!;
    const dx = bx - ax;
    const dy = by - ay;
    const length2 = dx * dx + dy * dy;
    if (length2 !== 0) {
      const inv = winding / Math.sqrt(length2);
      edges.push({ ax, ay, dx, dy, length2, nx: dy * inv, ny: -dx * inv });
    }
  }
  return { edges };
}

function inside({ edges }: Polygon, x: number, y: number): boolean {
  let hit = false;
  for (const { ax, ay, dx, dy } of edges) {
    if ((ay > y) !== (ay + dy > y) && x < ax + (y - ay) * dx / dy) hit = !hit;
  }
  return hit;
}

function polygonSurface(poly: Polygon, x: number, y: number, radius: number, interiorFree: boolean): Surface | null {
  let nearest2 = Infinity;
  let vx = 0;
  let vy = 0;
  let nearest: Edge | undefined;
  for (const edge of poly.edges) {
    const { ax, ay, dx, dy, length2 } = edge;
    const along = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / length2));
    const ex = x - ax - along * dx;
    const ey = y - ay - along * dy;
    const d2 = ex * ex + ey * ey;
    if (d2 < nearest2) {
      nearest2 = d2;
      nearest = edge;
      vx = ex;
      vy = ey;
    }
  }
  if (!nearest) return null;
  const distance = Math.sqrt(nearest2);
  const free = inside(poly, x, y) === interiorFree;
  if (free && distance >= radius) return null;
  const sign = free ? 1 : -1;
  const fallback = interiorFree ? -1 : 1;
  return {
    depth: radius - sign * distance,
    nx: distance > 1e-9 ? sign * vx / distance : fallback * nearest.nx,
    ny: distance > 1e-9 ? sign * vy / distance : fallback * nearest.ny,
  };
}

export class RoomGeometry {
  private readonly boundary: Polygon;
  private readonly objects: Body[];

  constructor(private readonly room: Room) {
    this.boundary = polygon(room.bounds);
    this.objects = room.obstacles.map(o => o.type === 'circle' ? o : polygon(o.type === 'rect' ? rectangle(o) : o.vertices));
  }

  surface(x: number, y: number, radius: number): Surface | null {
    let contact = polygonSurface(this.boundary, x, y, radius, true);
    for (const object of this.objects) {
      const hit = 'edges' in object ? polygonSurface(object, x, y, radius, false) : circleSurface(object, x, y, radius);
      if (hit && (!contact || hit.depth > contact.depth)) contact = hit;
    }
    return contact;
  }

  rasterize(res = 0.05): TruthGrid {
    const xs = this.room.bounds.map(([x]) => x);
    const ys = this.room.bounds.map(([, y]) => y);
    const minI = Math.floor(Math.min(...xs) / res) - 1;
    const minJ = Math.floor(Math.min(...ys) / res) - 1;
    const width = Math.ceil(Math.max(...xs) / res) - minI + 1;
    const height = Math.ceil(Math.max(...ys) / res) - minJ + 1;
    const cells: number[] = [];
    for (let j = 0; j < height; j++) {
      const y = (minJ + j + 0.5) * res;
      for (let i = 0; i < width; i++) {
        const x = (minI + i + 0.5) * res;
        const solid = !inside(this.boundary, x, y) || this.objects.some(object =>
          'edges' in object ? inside(object, x, y) : (x - object.x) ** 2 + (y - object.y) ** 2 <= object.r ** 2);
        cells.push(Number(solid));
      }
    }
    return { res, minI, minJ, width, height, cells };
  }
}

function circleSurface(object: Extract<Obstacle, { type: 'circle' }>, x: number, y: number, radius: number): Surface | null {
  const dx = x - object.x;
  const dy = y - object.y;
  const distance = Math.hypot(dx, dy);
  const depth = object.r + radius - distance;
  return depth <= 0 ? null : { depth, nx: distance ? dx / distance : 1, ny: distance ? dy / distance : 0 };
}
