import type { Point } from '../map/params';
import { markWallSegment } from '../map/raster';
import type { Particle, SlamCollisionInput, SlamParams } from './params';

export function maybeAddWallSegment(
  particle: Particle, contact: Point, collision: SlamCollisionInput, params: SlamParams,
): void {
  const { side } = collision;
  if (!collision.fromWallFollow || side === undefined) {
    particle.wallTrace = undefined;
    return;
  }
  const prev = particle.wallTrace;
  if (prev && prev.side === side) {
    // Rasterization enforces the maximum segment length.
    markWallSegment(particle.map, prev.contact, contact, params);
  }
  particle.wallTrace = { contact, side };
}
