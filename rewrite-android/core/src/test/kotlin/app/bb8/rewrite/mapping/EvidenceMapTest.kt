package app.bb8.rewrite.mapping

import app.bb8.rewrite.core.CellKnowledge.BLOCKED
import app.bb8.rewrite.core.CellKnowledge.MEASURED
import app.bb8.rewrite.core.CellKnowledge.UNKNOWN
import app.bb8.rewrite.core.Impact
import app.bb8.rewrite.core.Point
import app.bb8.rewrite.core.Pose
import java.util.zip.CRC32
import kotlin.math.PI
import kotlin.math.abs
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertSame
import kotlin.test.assertTrue

class EvidenceMapTest {
    private fun pose(x: Double, y: Double = 0.0, error: Double = 0.01, epoch: Long = 0L) =
        Pose(Point(x, y), 0.0, error, epoch)

    @Test
    fun continuousSweepsCoverNegativeDiagonalsButNeverBridgeLostSamplesOrDrift() {
        val map = EvidenceMap()
        map.observe(pose(0.0), 0)
        map.observe(pose(-0.1, -0.1), 150)
        for (i in 1..4) {
            val c = -i * map.cellSizeM
            assertEquals(MEASURED, map.classify(Point(c, c)))
            assertEquals(MEASURED, map.classify(Point(c + map.cellSizeM, c)))
            assertEquals(MEASURED, map.classify(Point(c, c + map.cellSizeM)))
        }
        assertEquals(UNKNOWN, map.classify(Point(-0.10, 0.0)))
        val before = map.snapshot()
        map.observe(pose(-0.3, -0.1), 1_200)
        map.observe(pose(-0.4, -0.1, error = Double.NaN), 1_300)
        map.observe(pose(-0.5, -0.1), 1_400)
        map.observe(pose(-0.2, -0.1), 800) // late callback
        assertEquals(UNKNOWN, map.classify(Point(-0.2, -0.1)))
        assertEquals(UNKNOWN, map.classify(Point(-0.4, -0.1)))
        assertEquals(MEASURED, map.classify(Point(-0.5, -0.1)))
        assertTrue(before.visited.none { it.x < -0.2 })
        map.observe(pose(2.5), 1_450)
        assertTrue(map.needsAnchor)
        assertEquals(UNKNOWN, map.classify(Point(0.0, 0.0)))
        assertFalse(map.mayProbe(Point(0.1, 0.0)))
    }

    @Test
    fun noWallFromAnImpossibleBurstOrTwoLegsOfAChair() {
        val burst = EvidenceMap()
        burst.impact(Impact(pose(-0.06), 0.0, 1_000))
        burst.impact(Impact(pose(0.06), 0.0, 1_020))
        assertTrue(burst.snapshot().hypotheses.isEmpty())

        val map = EvidenceMap()
        map.impact(Impact(pose(-0.11), 0.0, 1_000))
        map.impact(Impact(pose(0.11), 0.0, 2_000))
        assertEquals(1, map.snapshot().hypotheses.size)
        // Different side of the first leg: retract the former wall guess, not the contacts.
        map.impact(Impact(pose(-0.16, 0.05), PI / 2, 2_800))
        assertEquals(3, map.snapshot().contacts.size)
        assertTrue(map.snapshot().hypotheses.isEmpty())
        assertTrue(map.mayProbe(Point(0.0, 0.035)))
        assertEquals(UNKNOWN, map.classify(Point(0.0, 0.035)))
    }

    @Test
    fun aPreviouslyCrossedNarrowDoorStaysOpenOnEitherSideOfAReanchor() {
        val map = EvidenceMap()
        repeat(9) { map.observe(pose(0.0, -0.1 + it * 0.035), it * 100L) }
        // A short profile on each side. One geometric span across the door is tempting.
        for ((i, x) in listOf(-0.21, -0.08, 0.08, 0.21).withIndex()) {
            map.impact(Impact(pose(x), 0.0, 1_000L + i * 1_000L))
        }
        val saved = map.snapshot()
        assertEquals(2, saved.hypotheses.size)
        assertTrue(saved.hypotheses.none { it.a.x * it.b.x < 0 })
        val back = EvidenceMap()
        assertTrue(back.restore(map.encode()))
        assertTrue(back.confirmHome(pose(0.0, epoch = 7), 1_000))
        assertEquals(saved.hypotheses, back.snapshot().hypotheses)
        for (m in listOf(map, back)) {
            val center = Point(0.0, 0.035)
            assertEquals(MEASURED, m.classify(center))
            assertTrue(m.mayProbe(center))
            val a = Point(0.0, -0.1)
            val b = Point(0.0, 0.15)
            assertTrue(m.permitsSegment(a, b, 0.015))
            assertFalse(m.permitsSegment(a, b, 0.050))
        }
    }

    @Test
    fun aSingleSampleAfterAGapCanRefuteASpanButNotEraseAnActualHit() {
        val m = EvidenceMap()
        m.impact(Impact(pose(-0.09), 0.0, 300))
        m.impact(Impact(pose(0.09), 0.0, 900))
        assertEquals(1, m.snapshot().hypotheses.size)
        m.observe(pose(0.0, 0.035), 5_000)
        assertTrue(m.snapshot().hypotheses.isEmpty())
        assertEquals(2, m.snapshot().contacts.size)
        m.observe(pose(0.09, 0.035), 6_000) // gap, not a crossing
        assertEquals(BLOCKED, m.classify(Point(0.09, 0.035)))
        val saved = EvidenceMap()
        assertTrue(saved.restore(m.encode()))
        assertTrue(saved.snapshot().hypotheses.isEmpty())
        assertEquals(2, saved.snapshot().contacts.size)
        m.observe(pose(0.2), 608_000) // stale evidence near a hard contact is not suddenly safe
        assertEquals(UNKNOWN, m.classify(Point(0.09, 0.035)))
    }

    @Test
    fun uncertaintyMayRaiseAClearanceVetoButCanNeverWidenTheMeasuredLane() {
        fun survey(error: Double): EvidenceMap {
            val map = EvidenceMap()
            repeat(7) { map.observe(pose(0.0, it * 0.025, error), (100 + it * 100).toLong()) }
            return map
        }
        val small = survey(0.0)
        val large = survey(0.11)
        assertTrue(large.snapshot().visited.all { it in small.snapshot().visited })
        assertEquals(UNKNOWN, large.classify(Point(0.025, 0.1)))
        large.impact(Impact(pose(0.11, 0.24, 0.10), 0.0, 1_000))
        large.impact(Impact(pose(0.32, 0.24, 0.115), 0.0, 2_000))
        assertEquals(1, large.snapshot().hypotheses.size) // correlated drift only for a guess
        assertEquals(UNKNOWN, large.classify(Point(0.21, 0.275)))
        val bytes = large.encode()
        val saved = EvidenceMap()
        assertTrue(saved.restore(bytes))
        assertFalse(saved.confirmHome(pose(0.0, error = 0.04), 3_000))
        assertTrue(saved.confirmHome(pose(0.0, error = 0.02), 3_000))
        assertEquals(large.snapshot().hypotheses, saved.snapshot().hypotheses)
        saved.observe(pose(0.05, error = 0.121), 3_100)
        assertTrue(saved.needsAnchor)
        assertEquals(UNKNOWN, saved.classify(Point(0.0, 0.0)))
        assertFalse(saved.permitsSegment(Point(0.0, 0.0), Point(0.0, 0.1), 0.0))
    }

    @Test
    fun noGoTangencyEvenBetweenSamplesIsAVeto() {
        val m = EvidenceMap()
        m.observe(pose(0.0), 100)
        m.setNoGo(Point(0.006, 0.075), 0.04)
        val a = Point(0.0, 0.0)
        val b = Point(0.012, 0.0)
        assertEquals(MEASURED, m.classify(a))
        assertEquals(MEASURED, m.classify(b))
        assertFalse(m.permitsSegment(a, b, 0.0))
        assertTrue(m.permitsSegment(a.copy(y = -0.001), b.copy(y = -0.001), 0.0))
        assertFalse(m.permitsSegment(a, b, Double.NaN))
        assertFalse(m.permitsSegment(a, b, -0.001))
        assertFalse(m.permitsSegment(a, b.copy(y = Double.POSITIVE_INFINITY), 0.0))
    }

    @Test
    fun backingOffFromAContactAfterAPositionWobbleIsNotACrossing() {
        val m = EvidenceMap()
        m.impact(Impact(pose(0.0), 0.0, 100))
        for ((i, y) in listOf(-0.05, 0.0, 0.02, 0.04, 0.02, 0.0, -0.05).withIndex()) {
            m.observe(pose(0.0, y), 500L + i * 100L)
        }
        assertEquals(1, m.snapshot().contacts.size)
        repeat(16) { m.observe(pose(0.0, -0.05 + it * 0.01), 1_200L + it * 100L) }
        assertTrue(m.snapshot().contacts.isEmpty())
        assertEquals(MEASURED, m.classify(Point(0.0, 0.035)))
    }

    @Test
    fun projectionIsStableDuringAppendsEditsDeletesAndResets() {
        val m = EvidenceMap()
        m.observe(pose(0.0), 1_000)
        val original = m.snapshot()
        assertSame(original, m.snapshot())
        val hold = original.visited.toList()
        repeat(120) {
            m.observe(pose(it * 0.025), 1_100L + it * 100L)
            m.snapshot()
        }
        val current = m.snapshot()
        assertEquals(120, current.visited.size)
        m.setNoGo(Point(0.0, 1.0), 0.1)
        assertSame(current.visited, m.snapshot().visited)
        m.impact(Impact(pose(1.00, -0.035), 0.0, 14_000))
        assertTrue(current.visited.size > m.snapshot().visited.size)
        m.reset()
        assertEquals(hold, original.visited)
        assertEquals(120, current.visited.size)
        assertTrue(m.snapshot().visited.isEmpty())
    }

    @Test
    fun onlyIndependentAlignedTouchesSuggestAWallAndTheHypothesisCannotBlockKnownFloor() {
        val map = EvidenceMap()
        // A packet burst at the same point adds no spurious extent.
        repeat(14) { map.impact(Impact(pose(-0.11 + (it % 3) * 0.01), 0.02 * (it % 2), it * 50L)) }
        assertEquals(1, map.snapshot().contacts.size)
        assertTrue(map.snapshot().hypotheses.isEmpty())
        map.impact(Impact(pose(0.11), 0.0, 1_000))
        val mid = Point(0.0, 0.035)
        assertEquals(1, map.snapshot().hypotheses.size)
        assertEquals(UNKNOWN, map.classify(mid))
        assertFalse(map.mayProbe(mid)) // don't keep poking a plausible span
        assertEquals(BLOCKED, map.classify(Point(-0.11, 0.035)))
        assertTrue(map.mayProbe(Point(0.35, 0.035))) // no extrapolation beyond supports

        // A measured manual crossing refutes the hypothesis, without erasing the two contacts.
        map.observe(pose(0.0), 1_200)
        map.observe(pose(0.0, 0.10), 1_300)
        assertTrue(map.snapshot().hypotheses.isEmpty())
        assertEquals(MEASURED, map.classify(mid))
        assertTrue(map.mayProbe(mid))
        assertEquals(2, map.snapshot().contacts.size)
        map.impact(Impact(pose(0.26), 0.0, 1_500)) // regenerate hypotheses
        assertTrue(map.snapshot().hypotheses.none { it.a.x * it.b.x < 0.0 })
        // Crossing where a movable item *used* to be retires its local contact.
        map.observe(pose(-0.11), 1_800)
        map.observe(pose(-0.11, 0.1), 1_900)
        assertEquals(MEASURED, map.classify(Point(-0.11, 0.035)))
        assertTrue(map.snapshot().contacts.none { it.x < 0 })
    }

    @Test
    fun distinctSurfacesOrLargeGapsDoNotInventContinuousWalls() {
        val map = EvidenceMap()
        map.impact(Impact(pose(-0.25), 0.0, 1_000))
        map.impact(Impact(pose(0.25), 0.0, 1_050))
        map.impact(Impact(pose(0.15), PI / 2, 1_100))
        map.impact(Impact(pose(-0.25, 0.18), 0.0, 1_150))
        assertTrue(map.snapshot().hypotheses.isEmpty())
        assertTrue(map.mayProbe(Point(0.0, 0.035)))
        assertTrue(map.snapshot().contacts.any { abs(it.x - 0.185) < 1e-9 && abs(it.y) < 1e-9 })
        assertEquals(BLOCKED, map.classify(Point(0.185, 0.0)))
        assertFalse(map.mayProbe(Point(Double.NaN, 0.0)))
    }

    @Test
    fun ageAndExplicitEditsHaveDifferentAuthority() {
        val map = EvidenceMap()
        val mid = Point(0.0, 0.035)
        map.impact(Impact(pose(-0.11), 0.0, 100))
        map.impact(Impact(pose(0.11), 0.0, 500))
        map.observe(pose(0.0, -0.1), 600)
        map.setNoGo(Point(0.0, -0.1), 0.05)
        assertEquals(BLOCKED, map.classify(Point(0.0, -0.18))) // body can't clip zone
        map.observe(pose(0.0, -0.1), 650)
        assertEquals(BLOCKED, map.classify(Point(0.0, -0.1)))
        assertFalse(map.mayProbe(mid))
        map.observe(pose(0.2, 0.5), 700_000)
        assertTrue(map.mayProbe(mid))
        assertTrue(map.snapshot().hypotheses.isEmpty())
        assertEquals(1, map.snapshot().noGo.size)
        map.clearNoGo(Point(0.0, -0.105))
        assertEquals(MEASURED, map.classify(Point(0.0, -0.1)))
        map.observe(pose(0.2, 0.5), 1_500_000)
        assertEquals(UNKNOWN, map.classify(Point(0.0, -0.1)))
    }

    @Test
    fun loadedMapRequiresDeliberateReanchorAndDamagedInputIsAtomic() {
        val m = EvidenceMap()
        repeat(12) { m.observe(pose(it * 0.02), 2_000L + it * 100) }
        m.impact(Impact(pose(0.22), 0.0, 3_200))
        m.impact(Impact(pose(0.38), 0.0, 3_900))
        m.setNoGo(Point(-0.2, 0.2), 0.2)
        val bytes = m.encode()
        val loaded = EvidenceMap()
        assertTrue(loaded.restore(bytes))
        assertContentEquals(bytes, loaded.encode())
        val saved = loaded.snapshot()
        assertEquals(m.snapshot().copy(revision = saved.revision), saved)
        assertTrue(loaded.needsAnchor)
        assertFalse(loaded.mayProbe(Point(0.2, 0.0)))
        assertEquals(UNKNOWN, loaded.classify(Point(0.2, 0.0)))
        assertEquals(BLOCKED, loaded.classify(Point(-0.2, 0.2)))
        assertFalse(loaded.restore(bytes.copyOf(17)))
        assertFalse(loaded.restore(bytes.clone().apply { this[10] = (-1).toByte() }))
        val oversizedCount = bytes.clone().apply {
            this[8] = 0x7f
            val checksum = CRC32().also { it.update(this, 0, size - 4) }.value.toInt()
            for (i in 0..3) this[size - 4 + i] = (checksum ushr (24 - i * 8)).toByte()
        }
        assertFalse(loaded.restore(oversizedCount))
        assertEquals(saved, loaded.snapshot())
        loaded.observe(pose(0.3), 50_000_000)
        assertFalse(loaded.confirmHome(pose(0.3), 50_000_000))
        assertTrue(loaded.confirmHome(pose(0.0, epoch = 7), 50_000_001))
        assertEquals(MEASURED, loaded.classify(Point(0.2, 0.0)))
        assertEquals(2, loaded.snapshot().contacts.size)
        loaded.observe(pose(0.0, epoch = 8), 50_000_100)
        assertTrue(loaded.needsAnchor)
        assertFalse(loaded.mayProbe(Point(0.0, 0.0)))
        loaded.reset()
        assertFalse(loaded.needsAnchor)
        assertTrue(loaded.snapshot().visited.isEmpty())
    }
}
