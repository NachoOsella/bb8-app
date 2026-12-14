package app.bb8.rewrite.sim

import app.bb8.rewrite.core.Motion
import app.bb8.rewrite.core.Point
import app.bb8.rewrite.core.Segment
import kotlin.math.PI
import kotlin.math.sqrt
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class RoomSimulatorTest {
    private val north = Motion(0.0, 0.6)
    private val home = Point(0.0, 0.0)

    @Test fun touchingTheSameSurfaceContinuouslyIsOneImpactButReturningCountsAsARepeat() {
        val sim = RoomSimulator()
        sim.step(0, Motion.STOP)
        var hits = 0
        for (i in 1L..50L) {
            val r = sim.step(i * 100, north)
            if (r.impact != null) hits++
            assertEquals(r.impact != null, r.frame.collision)
            assertTrue(r.truth.y <= 0.60 - sim.config.radiusM)
        }
        assertEquals(1, hits)
        for (i in 51L..60L) sim.step(i * 100, Motion(PI, 0.6))
        for (i in 61L..90L) sim.step(i * 100, north)
        val end = sim.step(9200L, Motion.STOP)
        assertEquals(2, end.contacts)
        assertEquals(1, end.repeats)
        assertEquals(0.0, end.speedMps)
    }

    @Test fun discSweepCatchesAThinWallAndGlancingContactAtItsEnd() {
        val room = SimRoom(listOf(Segment(Point(0.0, 0.3), Point(1.0, 0.3))))
        assertEquals(0.265, assertNotNull(room.sweep(Point(0.5, 0.0), 0.0, 1.0, 0.035)), 1e-9)
        val corner = 0.30 - sqrt(0.035 * 0.035 - 0.03 * 0.03)
        assertEquals(corner, assertNotNull(room.sweep(Point(-0.03, 0.0), 0.0, 1.0, 0.035)), 1e-9)
        assertNull(room.sweep(Point(-0.04, 0.0), 0.0, 1.0, 0.035))
    }

    @Test fun finiteBrakingDelayedOdometryAndLongPauseDoNotPretendAnInstantStopOrFullSessionOfMotion() {
        val sim = RoomSimulator()
        sim.step(0, Motion.STOP)
        val early = sim.step(70, north)
        assertEquals(home, early.frame.pose?.point)
        assertTrue(early.truth.y > 0.0)
        val beforeBrake = sim.step(500, north)
        assertTrue(beforeBrake.speedMps > 0.0)
        val afterBrake = sim.step(800, Motion.STOP)
        assertTrue(afterBrake.truth.y > beforeBrake.truth.y)
        assertEquals(0.0, afterBrake.speedMps)
        val resumed = sim.step(86_400_000, north)
        assertFalse(resumed.frame.ready)
        assertEquals(0.0, resumed.speedMps)
        assertTrue(resumed.truth.y - afterBrake.truth.y < 0.25)
        assertFailsWith<IllegalArgumentException> { sim.step(1000L, Motion.STOP) }
    }

    @Test fun malformedCommandOrClockDoesNotPoisonTheNextSample() {
        val sim = RoomSimulator()
        assertFailsWith<IllegalArgumentException> { sim.step(Long.MAX_VALUE, north) }
        assertFailsWith<IllegalArgumentException> { sim.step(-1L, north) }
        assertFailsWith<IllegalArgumentException> { sim.step(500L, Motion(Double.NaN, 0.6)) }
        assertFailsWith<IllegalArgumentException> { sim.step(500L, Motion(0.0, 1.1)) }
        assertEquals(RoomSimulator().step(0, Motion.STOP), sim.step(0, Motion.STOP))
    }

    @Test fun identicalInputsReplayExactlyAndSensorNoiseDoesNotChangeWorldTruth() {
        fun run(seed: Long): List<SimReading> {
            val sim = RoomSimulator(config = SimConfig(seed = seed, slipMPerRootMeter = 0.01))
            return List(50) { i -> sim.step(50L * i, Motion(PI / 2, 0.55)) }
        }
        val a = run(8911001L)
        val b = run(8911002L)
        assertEquals(a, run(8911001L))
        assertEquals(a.map { it.truth }, b.map { it.truth })
        assertNotEquals(a.map { it.frame }, b.map { it.frame })
    }

    @Test fun preRecordedPracticeIsStationaryHasNoFutureTimestampsAndExposesOnlyTwoSeparateHits() {
        val trace = buildPracticeRoute(100000L).readings
        assertTrue(trace.first().frame.receivedMs >= 0L)
        assertTrue(trace.last().frame.receivedMs <= 100000L)
        assertEquals(2, trace.count { it.impact != null })
        assertEquals(0, trace.last().repeats)
        assertTrue(trace.last().truth.distance(home) <= 0.025)
        assertEquals(0.0, trace.last().speedMps)
        assertEquals(home, buildPracticeRoute(5L).readings.single().truth)
    }
}
