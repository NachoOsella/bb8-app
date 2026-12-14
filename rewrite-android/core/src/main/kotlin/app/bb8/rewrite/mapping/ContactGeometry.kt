package app.bb8.rewrite.mapping

import app.bb8.rewrite.core.Point
import app.bb8.rewrite.core.Pose
import app.bb8.rewrite.core.Segment
import kotlin.math.abs
import kotlin.math.ceil
import kotlin.math.cos
import kotlin.math.floor
import kotlin.math.max
import kotlin.math.min
import kotlin.math.sin

// Meter-based starting priors. Verify with a taped straight run and wall / doorway / chair
// comparisons on the target floor. Never interpret event frequency as independent evidence.
internal const val STEP = 0.025
internal const val HALF_DIAGONAL = 0.01767766952966369 // STEP / sqrt(2)
internal const val BODY = 0.035
internal const val LOCATOR_QUANTUM = 0.01
internal const val MAX_ERROR_M = 0.12 // navigation interlock, not a claim about sensor accuracy
internal const val SAME_APPROACH = 0.7660444431 // cos 40°, coarse independent direction check
internal const val MAX_BRIDGE_MS = 350L
internal const val SETTLE_MS = 250L
internal const val EXPIRY_CHECK_MS = 1000L
internal const val TOUCH_TTL_MS = 600_000L
internal const val FLOOR_TTL_MS = 1_200_000L
internal const val MAX_VISITS = 32_768
internal const val MAX_TOUCHES = 256
internal const val MAX_ZONES = 64
internal const val MAX_TIME = Long.MAX_VALUE / 2
internal val ORIGIN = Point(0.0, 0.0)
private const val LIMIT_M = 25.0
private const val HALF_GRID = 1000 // LIMIT_M / STEP
private const val SIDE = 2 * HALF_GRID + 1

internal class Visit(var observed: Long, var sigmaM: Double)
internal class Touch(
    val at: Point, val heading: Double, val sigmaM: Double, var observed: Long,
    val survey: Int = 0, val first: Long = observed,
) {
    val nx = sin(heading)
    val ny = cos(heading)
    val exclusionM = BODY + min(LOCATOR_QUANTUM / 2, sigmaM / 3)

    // Ephemeral evidence only; never resume a half-crossing from an archive or after a gap.
    private var approach: Point? = null
    private var enteredMs = 0L
    private var crossed = false

    fun breakSweep() { approach = null }

    /**
     * A moved chair is possible. Do not erase a contact just because odometry drifted on top
     * of it, or if the robot bobbled and backed off. Require a recent continuous crossing
     * near its center AND an exit on the other side of the uncertainty band.
     */
    fun refutedBy(line: Segment, errorM: Double, nowMs: Long): Boolean {
        if (nowMs - observed <= SETTLE_MS) return false
        val margin = max(BODY, max(errorM, sigmaM) + LOCATOR_QUANTUM)
        if (!within(at, line, margin)) {
            breakSweep()
            return false
        }
        if (approach == null && !within(at, line.a, margin - 1e-6)) {
            approach = line.a
            enteredMs = nowMs
            crossed = false
        }
        val start = approach ?: return false
        if (within(at, line, HALF_DIAGONAL)) crossed = true
        if (within(at, line.b, margin)) return false
        breakSweep()
        if (!crossed || nowMs - enteredMs > 5_000L) return false
        val dot = (start.x - at.x) * (line.b.x - at.x) + (start.y - at.y) * (line.b.y - at.y)
        return dot < -0.25 * start.distance(at) * line.b.distance(at)
    }
}
internal fun inside(p: Point) = abs(p.x) <= LIMIT_M && abs(p.y) <= LIMIT_M
internal fun validSigma(sigmaM: Double) = sigmaM in 0.0..MAX_ERROR_M
internal fun validPose(p: Pose) = inside(p.point) && p.headingRad.isFinite() && validSigma(p.uncertaintyM)
internal fun validRadius(r: Double) = r in 0.01..LIMIT_M
// An odd, room-width stride avoids the huge hash collision buckets caused by the JVM's
// (hash xor hash.ushr(16)) spreader when x and y occupy the two halves of an Int.
internal fun pack(i: Int, j: Int): Int = (i + HALF_GRID) * SIDE + j + HALF_GRID
internal fun key(p: Point): Int = pack(floor(p.x / STEP + 0.5).toInt(), floor(p.y / STEP + 0.5).toInt())
internal fun position(key: Int): Point = Point((key / SIDE - HALF_GRID) * STEP, (key % SIDE - HALF_GRID) * STEP)

internal fun within(p: Point, q: Point, r: Double): Boolean {
    val x = p.x - q.x
    val y = p.y - q.y
    return x * x + y * y <= r * r + 1e-12
}

private fun distanceSquared(x: Double, y: Double, line: Segment): Double {
    val a = line.a
    val dx = line.b.x - a.x
    val dy = line.b.y - a.y
    val norm = dx * dx + dy * dy
    val t = if (norm < 1e-16) 0.0 else (((x - a.x) * dx + (y - a.y) * dy) / norm).coerceIn(0.0, 1.0)
    val rx = x - a.x - dx * t
    val ry = y - a.y - dy * t
    return rx * rx + ry * ry
}

internal fun within(p: Point, line: Segment, r: Double) = distanceSquared(p.x, p.y, line) <= r * r + 1e-12

/** Test center-to-capsule distance, not just the two disc endpoints. Handles negative coordinates. */
internal inline fun cellsNear(line: Segment, radius: Double, visit: (Int) -> Unit) {
    val loX = floor((min(line.a.x, line.b.x) - radius) / STEP).toInt()
    val hiX = ceil((max(line.a.x, line.b.x) + radius) / STEP).toInt()
    val loY = floor((min(line.a.y, line.b.y) - radius) / STEP).toInt()
    val hiY = ceil((max(line.a.y, line.b.y) + radius) / STEP).toInt()
    for (i in loX..hiX) for (j in loY..hiY) {
        val x = i * STEP
        val y = j * STEP
        if (abs(x) <= LIMIT_M && abs(y) <= LIMIT_M && distanceSquared(x, y, line) <= radius * radius + 1e-12) {
            visit(pack(i, j))
        }
    }
}

/**
 * Project a short ambiguous span between independent supports, never an infinite wall. Choose
 * only the closest compatible neighbor on either side of a touch, so a third support refines the
 * geometry instead of creating a triangle. An observed crossing defeats the hypothesis.
 * These segments are suggestions for probe suppression only, never collision or free-space data.
 */
internal fun proposeLinks(touches: List<Touch>, floor: Map<Int, Visit>): List<Segment> {
    val out = linkedSetOf<Segment>()
    // Opposing approaches around one small spot suggest a leg or a corner. Do not bridge
    // that ambiguous spot to a second chair leg merely because one pair lines up.
    val ambiguous = BooleanArray(touches.size)
    for (i in touches.indices) for (j in 0 until i) {
        val t = touches[i]
        val u = touches[j]
        if (t.nx * u.nx + t.ny * u.ny < 0.5 && within(t.at, u.at, 2 * BODY)) {
            ambiguous[i] = true
            ambiguous[j] = true
        }
    }
    for ((i, t) in touches.withIndex()) {
        if (ambiguous[i]) continue
        val nx = t.nx
        val ny = t.ny
        var left = -1
        var right = -1
        var leftDist = Double.POSITIVE_INFINITY
        var rightDist = Double.POSITIVE_INFINITY
        for ((j, u) in touches.withIndex()) {
            if (i == j || ambiguous[j]) continue
            val dx = u.at.x - t.at.x
            val dy = u.at.y - t.at.y
            // Distant pairs can bracket doors or unrelated objects; never close such spans.
            val dist2 = dx * dx + dy * dy
            if (dist2 > (8 * BODY) * (8 * BODY) || dist2 < (2 * BODY) * (2 * BODY)) continue
            if (nx * u.nx + ny * u.ny < SAME_APPROACH) continue
            // During one short survey much of the absolute odometry drift is shared.
            // Only this tentative association may exploit that correlation. A changed
            // anchor or long pause forfeits the discount; never use it for safe clearance.
            val gap = abs(t.first - u.first)
            if (t.survey == u.survey && gap < SETTLE_MS) continue
            val absolute = max(t.sigmaM, u.sigmaM)
            val local = 2 * LOCATOR_QUANTUM + abs(t.sigmaM - u.sigmaM)
            val error = if (t.survey == u.survey && gap <= 30_000L) min(absolute, local) else absolute
            if (dist2 < (2.5 * error) * (2.5 * error)) continue
            // The measured approach isn't a surface normal. Disagree conservatively on a
            // glancing hit or an end-on row of points, even if the headings match each other.
            val side1 = nx * dx + ny * dy
            val side2 = u.nx * dx + u.ny * dy
            if (side1 * side1 > 0.16 * dist2 || side2 * side2 > 0.16 * dist2) continue
            if (ny * dx - nx * dy < 0) {
                if (dist2 < leftDist) { left = j; leftDist = dist2 }
            } else if (dist2 < rightDist) {
                right = j
                rightDist = dist2
            }
        }
        for (j in intArrayOf(left, right)) {
            if (j < 0) continue
            val span = Segment(touches[min(i, j)].at, touches[max(i, j)].at)
            if (span in out) continue
            var crossing = false
            cellsNear(span, HALF_DIAGONAL) {
                if (floor.containsKey(it)) crossing = true
            }
            if (!crossing) out.add(span)
        }
    }
    return out.toList()
}
