package app.bb8.rewrite.sim

import app.bb8.rewrite.core.Impact
import app.bb8.rewrite.core.Motion
import app.bb8.rewrite.core.MotionFrame
import app.bb8.rewrite.core.Point
import app.bb8.rewrite.core.Pose
import java.util.ArrayDeque
import java.util.Random
import kotlin.math.atan2
import kotlin.math.cos
import kotlin.math.hypot
import kotlin.math.min
import kotlin.math.round
import kotlin.math.sin
import kotlin.math.sqrt

/**
 * Illustrative low-speed parameters, not calibration for a particular floor.
 * At full input 0.37 m/s is a reference from the earlier BB-533B run (docs/03).
 * Other speeds, accelerations, noise and delays remain assumptions.
 */
data class SimConfig(
    val radiusM: Double = 0.035,
    val topSpeedMps: Double = 0.37,
    val accelerationMps2: Double = 0.9,
    val brakingMps2: Double = 1.2,
    val sampleMs: Long = 50,
    val delayMs: Long = 40,
    val scaleError: Double = 0.004,
    val steeringBiasRad: Double = 0.004,
    val slipMPerRootMeter: Double = 0.002,
    val seed: Long = 202612141L,
    // Optional floor for nonzero commands. Useful for sensitivity checks on motors
    // with a breakaway speed. Neither the floor nor the slope is a measured BLE curve.
    val breakawayMps: Double = 0.0,
    val initialUncertaintyM: Double = 0.008,
) {
    init {
        require(radiusM in 0.01..0.1 && topSpeedMps in 0.0..1.0)
        require(breakawayMps in 0.0..topSpeedMps && initialUncertaintyM in 0.008..0.5)
        require(accelerationMps2 in 0.1..5.0 && brakingMps2 in 0.1..5.0)
        require(sampleMs in 10L..500L && delayMs in 0L..500L)
        require(scaleError in -0.5..0.5 && steeringBiasRad in -0.5..0.5 && slipMPerRootMeter in 0.0..0.3)
    }
}

/** Only frame and impact are observations. All remaining fields are for validation. */
data class SimReading(
    val frame: MotionFrame,
    val impact: Impact?,
    val truth: Point,
    val speedMps: Double,
    val travelM: Double,
    val contacts: Int,
    val repeats: Int,
)

/**
 * Manual, deterministic clock. Pass the motion held *since* the previous call.
 * A gap over 500 ms simulates loss of command refresh, never an unbounded drive.
 * A software stop in this model is not evidence that the hardware stops on BLE loss.
 */
class RoomSimulator(
    val room: SimRoom = SimRoom.table(),
    val config: SimConfig = SimConfig(),
) {
    private val random = Random(config.seed)
    private var time: Long? = null
    private var nextSample = 0L
    private var center = Point(0.0, 0.0)
    private var vx = 0.0
    private var vy = 0.0
    private var heading = 0.0
    private var odoX = 0.0
    private var odoY = 0.0
    private var travel = 0.0
    private var contacts = 0
    private var repeats = 0
    private var latched: Point? = null
    private val recentHits = ArrayDeque<Point>()
    private val samples = ArrayDeque<MotionFrame>()
    private val impacts = ArrayDeque<Impact>()
    private var delivered = MotionFrame(null, 0L, ready = false)

    fun step(nowMs: Long, motion: Motion): SimReading {
        require(nowMs in 0L..Long.MAX_VALUE / 2) { "Invalid clock" }
        require(motion.speed in 0.0..1.0 && motion.headingRad.isFinite())
        val from = time ?: nowMs.also {
            delivered = MotionFrame(measure(), it)
            nextSample = it + config.sampleMs
        }
        require(nowMs >= from) { "Simulation timestamps must be monotonic" }
        var cursor = from
        // Bound work on app resume. Simulate the last command, braking and the sensor pipeline,
        // then skip the remaining fully stationary interval without filling the queue.
        val stopAt = from + 500L
        val limit = min(nowMs, stopAt + (1000 * config.topSpeedMps / config.brakingMps2).toLong() + 1200L)
        while (cursor < limit) {
            val end = minOf(cursor + 10L, limit, nextSample, if (cursor < stopAt) stopAt else limit)
            advance((end - cursor) / 1000.0, if (cursor < stopAt) motion else Motion.STOP, end)
            cursor = end
            if (end == nextSample) {
                samples.addLast(MotionFrame(measure(), end + config.delayMs))
                nextSample += config.sampleMs
            }
        }
        while (samples.isNotEmpty() && samples.first.receivedMs <= nowMs) delivered = samples.removeFirst()
        if (nowMs > limit) {
            samples.clear()
            nextSample = nowMs + config.sampleMs
            delivered = MotionFrame(measure(), nowMs)
        }
        time = nowMs
        val impact = if (impacts.isNotEmpty() && impacts.first.nowMs <= nowMs) impacts.removeFirst().copy(nowMs = nowMs) else null
        val frame = delivered.copy(collision = impact != null, ready = nowMs - from <= 500L)
        return SimReading(frame, impact, center, hypot(vx, vy), travel, contacts, repeats)
    }

    private fun advance(seconds: Double, motion: Motion, at: Long) {
        val requested = if (motion.speed == 0.0) 0.0 else
            config.breakawayMps + motion.speed * (config.topSpeedMps - config.breakawayMps)
        if (requested == 0.0 && vx == 0.0 && vy == 0.0) return
        val changeX = sin(motion.headingRad) * requested - vx
        val changeY = cos(motion.headingRad) * requested - vy
        val delta = hypot(changeX, changeY)
        val rate = if (requested < hypot(vx, vy)) config.brakingMps2 else config.accelerationMps2
        val ratio = if (delta > 0) min(1.0, seconds * rate / delta) else 1.0
        val dx = (vx + 0.5 * changeX * ratio) * seconds
        val dy = (vy + 0.5 * changeY * ratio) * seconds
        vx += changeX * ratio
        vy += changeY * ratio
        val distance = hypot(dx, dy)
        if (distance < 1e-10) return

        heading = atan2(dx, dy)
        val hit = room.sweep(center, dx, dy, config.radiusM)
        // Keep the disc just outside the closed surface to avoid a rounding-induced penetration.
        val fraction = hit?.let { (it - 1e-9 / distance).coerceAtLeast(0.0) } ?: 1.0
        center = Point(center.x + dx * fraction, center.y + dy * fraction)
        val moved = distance * fraction
        travel += moved
        if (moved > 0.0) {
            val bias = config.steeringBiasRad
            val slip = config.slipMPerRootMeter * sqrt(moved)
            odoX += (1.0 + config.scaleError) * moved * sin(heading + bias) + slip * random.nextGaussian()
            odoY += (1.0 + config.scaleError) * moved * cos(heading + bias) + slip * random.nextGaussian()
        }

        if (latched?.let { it.distance(center) > config.radiusM * 0.5 } == true) latched = null
        if (hit == null) return
        if (latched == null) {
            contacts++
            // Metric only, never fed to the planner: a new, separated impact within one body
            // diameter of one of the most recent contacts, not a second sample of the same hit.
            if (recentHits.any { it.distance(center) <= 2 * config.radiusM }) repeats++
            if (recentHits.size == 32) recentHits.removeFirst()
            recentHits.addLast(center)
            latched = center
            val pose = measure()
            // Approach direction, *not* the ground-truth wall normal.
            impacts.addLast(Impact(pose, pose.headingRad, at + config.delayMs))
        }
        // Inelastic low-speed contact. No fake odometry from repeatedly pushing one obstacle.
        vx = 0.0
        vy = 0.0
    }

    private fun measure(): Pose {
        val margin = config.initialUncertaintyM + 2.0 * config.slipMPerRootMeter * sqrt(travel) +
            travel * hypot(config.scaleError, config.steeringBiasRad)
        return Pose(
            Point(round(odoX * 100) / 100.0, round(odoY * 100) / 100.0),
            heading + config.steeringBiasRad,
            margin,
        )
    }
}
