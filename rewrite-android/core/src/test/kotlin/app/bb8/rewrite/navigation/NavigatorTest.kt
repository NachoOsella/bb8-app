package app.bb8.rewrite.navigation

import app.bb8.rewrite.core.CellKnowledge
import app.bb8.rewrite.core.Motion
import app.bb8.rewrite.core.MotionFrame
import app.bb8.rewrite.core.NavOutput
import app.bb8.rewrite.core.NavStatus
import app.bb8.rewrite.core.Order
import app.bb8.rewrite.core.OrderKind
import app.bb8.rewrite.core.Point
import app.bb8.rewrite.core.Pose
import app.bb8.rewrite.core.World
import app.bb8.rewrite.mapping.EvidenceMap
import kotlin.math.PI
import kotlin.math.abs
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class NavigatorTest {
    private val home = Point(0.0, 0.0)
    private val pose = Pose(home, 0.0, 0.01)
    private val frame = MotionFrame(pose, 1000)
    private val east = Order(OrderKind.GOTO, Point(0.8, 0.0))
    private val north = Order(OrderKind.EXPLORE, Point(0.0, 1.0))

    private class Floor(private val measured: (Point) -> Boolean) : World {
        var blocked: (Point) -> Boolean = { false }
        var suspected: (Point) -> Boolean = { false }
        var version = 0L
        override fun classify(center: Point): CellKnowledge = when {
            blocked(center) -> CellKnowledge.BLOCKED
            measured(center) -> CellKnowledge.MEASURED
            else -> CellKnowledge.UNKNOWN
        }
        override fun mayProbe(center: Point) = !blocked(center) && !suspected(center)
        override fun revision() = version
    }

    private val lane = Floor { abs(it.y) < 0.0125 && abs(it.x) <= 1.0 }
    private val blank = Floor { it.distance(home) < 0.0125 }

    private fun start(world: World = lane, order: Order = east): Navigator {
        val nav = Navigator()
        val plan = nav.preview(world, pose, order)
        assertTrue(nav.start(plan), plan.description)
        return nav
    }

    private fun stopped(out: NavOutput, status: NavStatus = NavStatus.BLOCKED) {
        assertEquals(status, out.status, out.reason)
        assertEquals(Motion.STOP, out.motion)
        assertTrue(out.reason.isNotBlank())
    }

    @Test fun oneShotConsentAndManualStopCannotBeReplayed() {
        val nav = Navigator()
        val a = nav.preview(lane, pose, east)
        stopped(nav.update(lane, frame, 1000), NavStatus.IDLE)
        assertFalse(nav.start(a.copy(waypoints = listOf(home, north.target))))
        assertFalse(nav.start(a))
        val b = nav.preview(lane, pose, east)
        nav.stop()
        assertFalse(nav.start(b))
        val c = nav.preview(lane, pose, east)
        assertTrue(nav.start(c))
        assertFalse(nav.preview(lane, pose, north).allowed)
        val out = nav.update(lane, frame, 1000)
        assertEquals(PI / 2, out.motion.headingRad, 1e-10)
        assertTrue(out.motion.speed in 0.01..0.68)
        nav.stop()
        stopped(nav.update(lane, frame, 1000), NavStatus.IDLE)
        assertFalse(nav.start(c))
    }

    @Test fun badInputsNeverArm() {
        val nav = Navigator()
        for (bad in listOf(
            pose.copy(uncertaintyM = Double.NaN), pose.copy(uncertaintyM = -0.01),
            pose.copy(uncertaintyM = 0.121), pose.copy(headingRad = Double.POSITIVE_INFINITY),
            pose.copy(point = Point(Double.NaN, 0.0)),
        )) assertFalse(nav.preview(lane, bad, east).allowed)
        for (bad in listOf(
            east.copy(target = Point(Double.NaN, 0.0)), east.copy(target = Point(1000.0, 0.0)),
            east.copy(via = List(9) { home }), east.copy(via = listOf(north.target)),
            east.copy(target = home),
        )) assertFalse(nav.preview(lane, pose, bad).allowed)
    }

    @Test fun lossOfAnyGuardCancelsRatherThanPausesTheRoute() {
        for (bad in listOf(
            frame.copy(ready = false), frame.copy(batteryLow = true), frame.copy(lifted = true),
            frame.copy(collision = true), frame.copy(receivedMs = 500), frame.copy(receivedMs = 1001),
            frame.copy(pose = null), frame.copy(pose = pose.copy(epoch = 1)),
            frame.copy(pose = pose.copy(uncertaintyM = 0.13)),
            frame.copy(pose = pose.copy(point = Point(0.05, 0.0))),
        )) {
            val nav = start()
            stopped(nav.update(lane, bad, 1000))
            stopped(nav.update(lane, frame, 1000), NavStatus.IDLE)
        }
    }

    @Test fun outOfOrderSamplesJumpAndLongControlPauseAreNotArrivals() {
        for ((bad, now) in listOf(
            frame.copy(receivedMs = 990) to 1100L,
            frame.copy(receivedMs = 1500) to 1500L,
            frame.copy(receivedMs = 1100, pose = pose.copy(point = east.target)) to 1100L,
        )) {
            val nav = start()
            assertEquals(NavStatus.RUNNING, nav.update(lane, frame, 1000).status)
            stopped(nav.update(lane, bad, now))
        }
    }

    @Test fun cornerTouchIsNotACorridorAndOneMissingCellBreaksAWalk() {
        val diagonal = Floor { abs(it.x - it.y) < 0.0125 && it.x in 0.0..0.5 }
        val far = Point(0.5, 0.5)
        assertFalse(clearLine(diagonal, home, far))
        assertFalse(clearLine(diagonal, far, home))
        assertFalse(Navigator().preview(diagonal, pose, east.copy(target = far)).allowed)
        val gap = Floor { lane.classify(it) == CellKnowledge.MEASURED && abs(it.x - 0.4) > 0.0125 }
        assertFalse(Navigator().preview(gap, pose, east).allowed)
        assertTrue(Navigator().preview(lane, pose, east).allowed)
    }

    @Test fun neverIgnoresNewExclusionsEvenBeyondTheCurrentBend() {
        val bend = Point(0.8, 0.6)
        val path = Floor {
            (abs(it.y) < 0.0125 && it.x in 0.0..0.81) ||
                (abs(it.x - 0.8) < 0.0125 && it.y in 0.0..0.61)
        }
        val nav = Navigator()
        val plan = nav.preview(path, pose, Order(OrderKind.GOTO, bend, listOf(east.target)))
        assertEquals(listOf(home, east.target, bend), plan.waypoints)
        assertTrue(nav.start(plan))
        assertTrue(nav.update(path, frame, 1000).motion.speed > 0.0)
        path.blocked = { it.distance(Point(0.8, 0.45)) < 0.06 }
        path.version++
        stopped(nav.update(path, frame.copy(receivedMs = 1100), 1100))
    }

    @Test fun uncertaintyCanCloseARealMeasuredCorridorWithoutChangingTheMap() {
        val world = EvidenceMap()
        repeat(17) { world.observe(pose.copy(point = Point(it * 0.05, 0.0)), it * 50L) }
        world.setNoGo(Point(0.4, 0.16), 0.10)
        val nav = start(world)
        assertTrue(nav.update(world, frame, 1000).motion.speed > 0.0)
        val drift = pose.copy(uncertaintyM = 0.05)
        stopped(nav.update(world, MotionFrame(drift, 1100), 1100))
        assertFalse(nav.preview(world, drift, east).allowed)
    }

    @Test fun grazingTheForbiddenDiscBetweenSamplesStillClosesTheStraightPath() {
        val world = EvidenceMap()
        repeat(17) { world.observe(pose.copy(point = Point(it * 0.05, 0.0)), it * 50L) }
        assertTrue(clearLine(world, home, east.target))
        // Disc + body radius is 0.135 m. Neither adjacent sample intersects.
        world.setNoGo(Point(0.40625, 0.13499), 0.10)
        assertEquals(CellKnowledge.MEASURED, world.classify(Point(0.4, 0.0)))
        assertEquals(CellKnowledge.MEASURED, world.classify(Point(0.4125, 0.0)))
        assertFalse(clearLine(world, home, east.target))
        assertFalse(clearLine(world, home, east.target, probe = true))
    }

    @Test fun goToCannotAuthorizeAFreshCellByRollingIntoIt() {
        var widened = false
        val world = Floor { abs(it.y) <= if (widened) 0.10 else 0.012 }
        val nav = start(world)
        assertTrue(nav.update(world, frame, 1000).motion.speed > 0.0)
        widened = true
        world.version++
        val off = pose.copy(point = Point(0.01, 0.04))
        stopped(nav.update(world, MotionFrame(off, 1100), 1100))
    }

    @Test fun exploreChoosesTheCloserReachableFrontierNotAShortcutFromHome() {
        val world = Floor {
            (abs(it.y) < 0.0125 && it.x in 0.0..0.51) ||
                (abs(it.x - 0.5) < 0.0125 && it.y in 0.0..0.81) ||
                (abs(it.y - 0.8) < 0.0125 && it.x in 0.0..0.51)
        }
        val nav = Navigator()
        assertFalse(nav.preview(world, pose, north.copy(kind = OrderKind.GOTO)).allowed)
        val plan = nav.preview(world, pose, north)
        assertTrue(plan.probeLast)
        assertEquals(north.target, plan.waypoints.last())
        val legs = plan.waypoints.zipWithNext()
        assertTrue(legs.last().first.y >= 0.79)
        assertTrue(legs.dropLast(1).all { (a, b) -> clearLine(world, a, b) })
        assertTrue(nav.start(plan))
        assertEquals(PI / 2, nav.update(world, frame, 1000).motion.headingRad, 1e-10)
    }

    @Test fun boundedProbeDoesNotTreatASuspectedGapAsFree() {
        val nav = Navigator()
        val plan = nav.preview(blank, pose, north)
        assertTrue(plan.probeLast)
        assertTrue(plan.waypoints.last().distance(home) <= 0.42)
        assertTrue(nav.start(plan))
        val out = nav.update(blank, frame, 1000)
        assertEquals(0.0, out.motion.headingRad)
        assertTrue(out.motion.speed in 0.01..0.34)
        blank.suspected = { it.y in 0.15..0.18 }
        blank.version++
        stopped(nav.update(blank, frame.copy(receivedMs = 1100), 1100))
        assertFalse(nav.preview(blank, pose, north).allowed)
    }

    @Test fun contactAndNoMotionBothRetireTheApproachWithoutBlindlyBackingUp() {
        for (hit in listOf(false, true)) {
            val nav = start(blank, north)
            repeat(if (hit) 1 else 15) { tick ->
                val now = 1000L + tick * 100
                assertEquals(NavStatus.RUNNING, nav.update(blank, frame.copy(receivedMs = now), now).status)
            }
            val now = if (hit) 1100L else 2500L
            stopped(nav.update(blank, frame.copy(receivedMs = now, collision = hit), now))
            stopped(nav.update(blank, frame.copy(receivedMs = now + 100), now + 100), NavStatus.IDLE)
            assertFalse(nav.preview(blank, pose, north).allowed)
            assertTrue(nav.preview(blank, pose, north.copy(target = Point(0.0, -0.3))).allowed)
        }
    }
}
