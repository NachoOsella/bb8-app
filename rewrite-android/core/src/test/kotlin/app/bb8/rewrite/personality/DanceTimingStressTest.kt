package app.bb8.rewrite.personality

import app.bb8.rewrite.core.Motion
import app.bb8.rewrite.mapping.EvidenceMap
import app.bb8.rewrite.sim.RoomSimulator
import app.bb8.rewrite.sim.SimConfig
import app.bb8.rewrite.sim.SimRoom
import java.util.Random
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

class DanceTimingStressTest {
    @Test fun jitterDoesNotDistortTheRoutineAndControlLossDoesNotResume() {
        var completed = 0
        var interrupted = 0
        var radius = 0.0
        var travelled = 0.0
        val room = SimRoom(SimRoom.rectangle(-1.15, -1.15, 1.15, 1.15))
        for ((index, dance) in Dance.entries.withIndex()) for (seed in 1..160) {
            val rng = Random(9382201L + seed + 200 * index)
            val config = SimConfig(
                seed = 39993200L + seed,
                topSpeedMps = 0.25 + 0.15 * rng.nextDouble(),
                breakawayMps = 0.14 * rng.nextDouble(),
                accelerationMps2 = 0.55 + 0.65 * rng.nextDouble(),
                brakingMps2 = 0.55 + 1.05 * rng.nextDouble(),
                sampleMs = 42 + rng.nextInt(69).toLong(),
                delayMs = 40 + rng.nextInt(91).toLong(),
                steeringBiasRad = 0.030 * (2 * rng.nextDouble() - 1.0),
                slipMPerRootMeter = 0.008 * rng.nextDouble(),
            )
            val sim = RoomSimulator(room, config)
            val map = EvidenceMap()
            val controller = DanceController()
            val start = 160_000L
            var at = start
            var r = sim.step(at, Motion.STOP)
            val origin = r.truth
            assertTrue(map.confirmHome(assertNotNull(r.frame.pose), r.frame.receivedMs))
            assertTrue(controller.start(dance, r.frame, at))
            while (at - start <= 6_500) {
                val tag = "$dance at ${at - start}ms seed=$seed"
                map.observe(assertNotNull(r.frame.pose), r.frame.receivedMs)
                radius = maxOf(radius, r.truth.distance(origin))
                travelled = maxOf(travelled, r.travelM)
                assertEquals(0, r.contacts, tag)
                val out = controller.update(map, r.frame, at)
                if (out.status == DanceStatus.DONE) {
                    assertEquals(Motion.STOP, out.motion, tag)
                    completed++
                    break
                }
                assertEquals(DanceStatus.RUNNING, out.status, "$tag: ${out.reason}")
                val cutoff = out.validUntilMs
                if (seed % 7 == 0 && cutoff != null) {
                    // Apply the worker's independent stop at lease expiry,
                    // then deliver healthy telemetry to a delayed controller.
                    sim.step(cutoff, out.motion)
                    at = cutoff + 280
                    r = sim.step(at, Motion.STOP)
                    val blocked = controller.update(map, r.frame, at)
                    assertEquals(DanceStatus.BLOCKED, blocked.status, tag)
                    assertEquals(Motion.STOP, blocked.motion, tag)
                    assertFalse(controller.running, tag)
                    assertEquals(DanceStatus.IDLE, controller.update(map, r.frame, at).status, tag)
                    interrupted++
                    break
                }
                val nextTick = at + 50 + rng.nextInt(101).toLong()
                r = if (cutoff != null && cutoff < nextTick) {
                    sim.step(cutoff, out.motion)
                    sim.step(nextTick, Motion.STOP)
                } else sim.step(nextTick, out.motion)
                at = nextTick
            }
        }
        assertEquals(414, completed)
        assertEquals(66, interrupted)
        assertTrue(radius < 0.15, "Worst observed radius: $radius")
        assertTrue(travelled < 0.45, "Worst observed travel: $travelled")
    }
}
