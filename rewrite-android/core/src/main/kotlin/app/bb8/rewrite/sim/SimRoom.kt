package app.bb8.rewrite.sim

import app.bb8.rewrite.core.Point
import app.bb8.rewrite.core.Segment
import kotlin.math.hypot
import kotlin.math.sqrt

/** Geometry belongs to the test oracle, not to the navigator. All coordinates are in metres. */
data class SimRoom(val boundary: List<Segment>, val obstacles: List<Segment> = emptyList()) {
    internal val edges = boundary + obstacles

    init {
        require(edges.all {
            it.a.x.isFinite() && it.a.y.isFinite() && it.b.x.isFinite() && it.b.y.isFinite() &&
                it.a.distance(it.b) > 1e-9
        })
    }

    companion object {
        fun rectangle(left: Double, bottom: Double, right: Double, top: Double): List<Segment> {
            require(left < right && bottom < top)
            val sw = Point(left, bottom)
            val se = Point(right, bottom)
            val ne = Point(right, top)
            val nw = Point(left, top)
            return listOf(Segment(sw, se), Segment(se, ne), Segment(ne, nw), Segment(nw, sw))
        }

        fun table() = SimRoom(
            rectangle(-1.7, -0.9, 1.7, 2.3),
            rectangle(-0.35, 0.60, 0.35, 1.10),
        )
    }
}

/**
 * Earliest intersection of a translating disc with the capsule around a wall.
 * Each capsule has two straight faces and two round ends. Testing only the centre
 * or the destination of a step would let a grazing pass clip a table corner.
 */
internal fun SimRoom.sweep(p: Point, dx: Double, dy: Double, radius: Double): Double? {
    val moveSq = dx * dx + dy * dy
    if (moveSq < 1e-20) return null
    var hit = Double.POSITIVE_INFINITY
    for (edge in edges) {
        val ex = edge.b.x - edge.a.x
        val ey = edge.b.y - edge.a.y
        val length = hypot(ex, ey)
        val ux = ex / length
        val uy = ey / length
        val ax = p.x - edge.a.x
        val ay = p.y - edge.a.y
        val signed = ax * uy - ay * ux
        val normalDelta = dx * uy - dy * ux
        if (signed * normalDelta < 0.0) {
            val time = ((if (signed > 0.0) radius else -radius) - signed) / normalDelta
            if (time in -1e-9..1.0 && time < hit) {
                val along = (ax + dx * time) * ux + (ay + dy * time) * uy
                if (along in 0.0..length) hit = time.coerceAtLeast(0.0)
            }
        }
        for (end in 0..1) {
            val x = if (end == 0) ax else p.x - edge.b.x
            val y = if (end == 0) ay else p.y - edge.b.y
            val toward = -(x * dx + y * dy)
            if (toward <= 0.0) continue
            val discriminant = toward * toward - moveSq * (x * x + y * y - radius * radius)
            if (discriminant <= 0.0) continue
            val time = (toward - sqrt(discriminant)) / moveSq
            if (time in -1e-9..1.0 && time < hit) hit = time.coerceAtLeast(0.0)
        }
    }
    return hit.takeIf { it.isFinite() }
}
