package app.bb8.rewrite.sim

import app.bb8.rewrite.core.NavStatus
import app.bb8.rewrite.core.Order
import app.bb8.rewrite.core.OrderKind
import app.bb8.rewrite.core.Point
import app.bb8.rewrite.core.Segment
import java.util.Random
import kotlin.math.PI
import kotlin.math.ceil
import kotlin.math.cos
import kotlin.math.roundToInt
import kotlin.math.sin
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * A second fixture, independent of the practice script. Teach one side of a
 * cupboard by timed manual motion, then ask the navigator to repeat it both
 * ways. Rotate the whole scene relative to the grid; never rotate the grid.
 * Timings are diagnostics only. Assertions are on the physical trajectory.
 */
class SurveyStressTest {
    private data class TrialCase(
        val yaw: Double, val side: Int, val tick: Long, val config: SimConfig,
        val width: Double = 0.46, val depth: Double = 0.98,
    )

    @Test fun turningAndReturningOnTaughtFloor() {
        val cases = mutableListOf<TrialCase>()
        for (yaw in listOf(0.0, 0.23, -0.46, 0.79)) for (side in listOf(1, -1)) {
            for (tick in listOf(100L, 130L)) for (floor in 0..1) {
                val seed = 8391001L + cases.size
                val config = if (floor == 0) SimConfig(seed = seed) else SimConfig(
                    seed = seed, topSpeedMps = 0.26, breakawayMps = 0.12,
                    brakingMps2 = 0.65, delayMs = 90,
                )
                cases.add(TrialCase(yaw, side, tick, config))
            }
        }
        checkTrips("turns", cases, minReturns = 30)
    }

    @Test fun offAxisVaryingLegsAndDelayedObservations() {
        val cases = List(24) { i ->
            val seed = 8403201L + i
            val random = Random(seed)
            val config = SimConfig(
                seed = seed, topSpeedMps = 0.24 + 0.07 * random.nextDouble(),
                breakawayMps = 0.10, brakingMps2 = 0.7 + 0.35 * random.nextDouble(),
                sampleMs = 80, delayMs = 40L + random.nextInt(71),
                steeringBiasRad = 0.012 * (random.nextDouble() - 0.5),
            )
            TrialCase(
                yaw = PI * (2 * random.nextDouble() - 1), side = if (i % 2 == 0) 1 else -1,
                tick = 95L + random.nextInt(41), config = config,
                width = 0.40 + 0.16 * random.nextDouble(), depth = 0.86 + 0.32 * random.nextDouble(),
            )
        }
        checkTrips("mixed", cases, minReturns = 18)
    }

    private fun checkTrips(label: String, cases: List<TrialCase>, minReturns: Int) {
        var reached = 0
        var returned = 0
        var cornerGates = 0
        var contacts = 0
        var repeats = 0
        var falseArrivals = 0
        var worstError = 0.0
        var worstStretch = 0.0
        val timings = mutableListOf<Long>()
        val plans = mutableListOf<Long>()
        val home = Point(0.0, 0.0)
        for ((yaw, side, tick, config, width, depth) in cases) {
            fun local(x: Double, y: Double) = Point(x * cos(yaw) + y * sin(yaw), y * cos(yaw) - x * sin(yaw))
            val cupboard = SimRoom.rectangle(-0.19, 0.28, 0.19, 0.65).map {
                Segment(local(it.a.x, it.a.y), local(it.b.x, it.b.y))
            }
            val room = SimRoom(SimRoom.rectangle(-1.5, -1.5, 1.5, 1.5), cupboard)
            val t = Trial(RoomSimulator(room, config), tick)
            val corners = listOf(local(width * side, 0.0), local(width * side, depth))
            // Neither map nor navigator gets the scripted corners or the geometry.
            val east = side * PI / 2
            t.teachLeg(yaw + east, width)
            t.teachLeg(yaw, depth)
            t.teachLeg(yaw - east, width)
            val target = t.pose.point
            val trueTarget = t.last.truth
            t.teachLeg(yaw + east, width)
            t.teachLeg(yaw + PI, depth)
            t.teachLeg(yaw - east, width)
            assertTrue(t.last.truth.distance(home) < 0.03)
            assertEquals(0, t.last.contacts)
            for (back in listOf(false, true)) {
                val before = t.last.travelM
                val plan = t.preview(Order(OrderKind.GOTO, if (back) home else target))
                val result = if (plan.allowed) t.run(plan) else null
                if (plan.allowed) {
                    cornerGates += corners.count { corner -> t.path.any { it.distance(corner) <= 0.12 } }
                }
                if (result?.status != NavStatus.ARRIVED) {
                    println("Stopped seed=${config.seed} back=$back at=${t.pose.point} " +
                        "reason=${result?.reason ?: plan.description}")
                    break
                }
                val trueError = t.last.truth.distance(if (back) home else trueTarget)
                if (trueError > 0.10) falseArrivals++
                worstError = maxOf(worstError, trueError)
                worstStretch = maxOf(worstStretch, (t.last.travelM - before) / (width * 2 + depth))
                if (back) returned++ else reached++
            }
            timings.addAll(t.updateNs)
            plans.addAll(t.planNs)
            contacts += t.last.contacts
            repeats += t.last.repeats
        }
        fun p95(values: List<Long>) = if (values.isEmpty()) -1L else
            values.sorted()[ceil(values.size * 0.95).toInt() - 1] / 1000
        println("$label trials=${cases.size} out=$reached home=$returned corners=$cornerGates " +
            "contacts=$contacts repeats=$repeats falseArrivals=$falseArrivals " +
            "worstArrivalCm=${(worstError * 1000).roundToInt() / 10.0} " +
            "worstPathPercent=${(worstStretch * 100).roundToInt()} " +
            "previewP95us=${p95(plans)} updateP95us=${p95(timings)}")
        assertEquals(0, contacts)
        assertEquals(0, repeats)
        assertEquals(0, falseArrivals)
        // A robot that simply stays put cannot pass. Count against all starts, not just arrivals.
        assertTrue(returned >= minReturns, "Only $returned/${cases.size} complete trips")
        assertTrue(cornerGates >= 4 * minReturns)
        assertTrue(worstStretch <= 1.30)
    }
}
