package app.bb8.rewrite.sim

import app.bb8.rewrite.core.CellKnowledge
import app.bb8.rewrite.core.Motion
import app.bb8.rewrite.core.NavOutput
import app.bb8.rewrite.core.NavStatus
import app.bb8.rewrite.core.Order
import app.bb8.rewrite.core.OrderKind
import app.bb8.rewrite.core.Plan
import app.bb8.rewrite.core.Point
import app.bb8.rewrite.core.Segment
import app.bb8.rewrite.mapping.EvidenceMap
import app.bb8.rewrite.navigation.Navigator
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.roundToInt
import kotlin.math.cos
import kotlin.math.sin
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

private const val START = 120000L
private val HOME = Point(0.0, 0.0)

/**
 * Feed only position packets and contacts to production mapping and navigation.
 * The simulator's geometry, physical location and counts are scoring oracles,
 * never inputs to either algorithm. Each motion is held until the next tick.
 */
internal class Trial(
    private val sim: RoomSimulator,
    private val tickMs: Long = 100L,
    initial: List<SimReading> = listOf(sim.step(START, Motion.STOP)),
    val map: EvidenceMap = EvidenceMap(),
) {
    private val nav = Navigator()
    var nowMs = START
        private set
    var last = initial.last()
        private set
    val pose get() = checkNotNull(last.frame.pose)
    val path = mutableListOf<Point>()
    val planNs = mutableListOf<Long>()
    val updateNs = mutableListOf<Long>()

    init {
        val first = initial.first().frame
        check(map.confirmHome(checkNotNull(first.pose), first.receivedMs))
        initial.forEach(::observe)
    }

    private fun observe(r: SimReading) {
        map.observe(checkNotNull(r.frame.pose), r.frame.receivedMs)
        r.impact?.let(map::impact)
    }

    fun hold(motion: Motion, ms: Long = tickMs) {
        nowMs += ms
        last = sim.step(nowMs, motion)
        observe(last)
        path.add(last.truth)
    }

    /** Hold the joystick for a fixed duration, then brake. No true pose feedback. */
    fun teachLeg(angle: Double, metres: Double) {
        val cfg = sim.config
        val v = cfg.breakawayMps + 0.56 * (cfg.topSpeedMps - cfg.breakawayMps)
        val seconds = metres / v + v * (1 / cfg.accelerationMps2 - 1 / cfg.brakingMps2) * 0.5
        repeat((seconds * 20).roundToInt()) { hold(Motion(angle, 0.56), 50L) }
        repeat(14) { hold(Motion.STOP, 50L) }
    }

    fun preview(order: Order): Plan {
        val start = System.nanoTime()
        val plan = nav.preview(map, pose, order)
        planNs.add(System.nanoTime() - start)
        return plan
    }

    fun run(plan: Plan): NavOutput {
        check(plan.allowed && nav.start(plan)) { plan.description }
        path.clear()
        val deadline = nowMs + 121000
        while (nowMs < deadline) {
            val start = System.nanoTime()
            val out = nav.update(map, last.frame, nowMs)
            updateNs.add(System.nanoTime() - start)
            if (out.status != NavStatus.RUNNING) {
                assertEquals(Motion.STOP, out.motion)
                // Score the resting centre, not the pose when the controller requested STOP.
                repeat(8) { hold(Motion.STOP) }
                assertEquals(0.0, last.speedMps)
                assertEquals(NavStatus.IDLE, nav.update(map, last.frame, nowMs).status)
                return out
            }
            hold(out.motion.copy(speed = out.motion.speed.coerceAtMost(0.6)))
        }
        error("Controller failed to terminate: $plan")
    }
}

class SurveyIntegrationTest {
    @Test fun surveyMustUseTheTaughtPathNotTheApparentShortcutAndReturnHome() {
        val farSide = Point(0.0, 1.40)
        for (side in listOf(-1, 1)) {
            val practice = buildPracticeRoute(START)
            val t = Trial(practice.sim, initial = practice.readings)
            val view = t.map.snapshot()
            assertEquals(2, view.contacts.size)
            assertEquals(1, view.hypotheses.size)
            assertEquals(CellKnowledge.UNKNOWN, t.map.classify(Point(0.0, 0.85)))
            // An inferred wall isn't a measured obstacle or an invitation to test the gap.
            val gap = Point(0.125, 0.61)
            assertEquals(CellKnowledge.UNKNOWN, t.map.classify(gap))
            assertFalse(t.map.mayProbe(gap))
            assertFalse(t.preview(Order(OrderKind.EXPLORE, gap)).allowed)

            t.map.setNoGo(Point(-side * 0.60, 0.80), 0.16)
            for (target in listOf(farSide, HOME)) {
                val plan = t.preview(Order(OrderKind.GOTO, target))
                assertTrue(plan.allowed, plan.description)
                assertTrue(plan.waypoints.any { it.x * side > 0.50 })
                val result = t.run(plan)
                assertEquals(NavStatus.ARRIVED, result.status, "side=$side target=$target: ${result.reason}")
                assertTrue(t.path.any { it.x * side > 0.50 && it.y in 0.7..1.0 })
                assertTrue(t.last.truth.distance(target) <= 0.10)
                assertEquals(2, t.last.contacts)
                assertEquals(0, t.last.repeats)
            }
        }
    }

    @Test fun identicalFirstProbeThroughAnUnseenOpeningOrAgainstAnUnseenPartition() {
        for ((index, angle) in listOf(0.0, 0.36, -0.91, 1.57).withIndex()) {
            fun p(x: Double, y: Double) = Point(x * cos(angle) + y * sin(angle), y * cos(angle) - x * sin(angle))
            val order = Order(OrderKind.EXPLORE, p(0.0, 0.38))
            fun attempt(closed: Boolean): Trial {
                val barrier = if (closed) listOf(Segment(p(-1.0, 0.28), p(1.0, 0.28))) else listOf(
                    Segment(p(-1.0, 0.28), p(-0.11, 0.28)), Segment(p(0.11, 0.28), p(1.0, 0.28)),
                )
                val room = SimRoom(SimRoom.rectangle(-1.1, -1.1, 1.1, 1.1), barrier)
                return Trial(RoomSimulator(room, SimConfig(seed = 8341001L + index)))
            }

            val open = attempt(false)
            val closed = attempt(true)
            assertFalse(open.preview(order.copy(kind = OrderKind.GOTO)).allowed)
            val a = open.preview(order)
            val b = closed.preview(order)
            assertEquals(a, b)
            assertTrue(a.allowed)
            assertTrue(a.waypoints.last().distance(HOME) <= 0.42)
            assertEquals(NavStatus.ARRIVED, open.run(a).status, "angle=$angle")
            assertTrue(open.last.truth.distance(order.target) <= 0.06)
            val back = open.preview(Order(OrderKind.GOTO, HOME))
            assertTrue(back.allowed, "angle=$angle: ${back.description}")
            val result = open.run(back)
            assertEquals(NavStatus.ARRIVED, result.status, "angle=$angle: ${result.reason}")
            assertTrue(open.last.truth.distance(HOME) <= 0.08)
            assertEquals(0, open.last.contacts)

            assertEquals(NavStatus.BLOCKED, closed.run(b).status)
            assertEquals(1, closed.last.contacts)
            assertEquals(0, closed.last.repeats)
            assertEquals(1, closed.map.snapshot().contacts.size)
            assertFalse(closed.preview(order).allowed)
            assertEquals(CellKnowledge.UNKNOWN, closed.map.classify(order.target))
            val stop = closed.last.truth
            // A glancing approach can move sideways. Only the component normal to the
            // partition must stay clear by the body radius.
            assertTrue(stop.x * sin(angle) + stop.y * cos(angle) <= 0.28 - 0.035 + 1e-8)
        }
    }

    @Test fun reloadedRouteRequiresAnAnchorThenMustHandleBothBendsWithDrift() {
        // Conservative drift profile: 2 cm at rest + 2.5 cm/m. Not a BLE recording.
        val profile = SimConfig(
            initialUncertaintyM = 0.020, scaleError = 0.020, steeringBiasRad = 0.015,
            slipMPerRootMeter = 0.0, seed = 8341102L,
            sampleMs = 100, delayMs = 60, topSpeedMps = 0.26, breakawayMps = 0.12,
        )
        val room = SimRoom(
            SimRoom.rectangle(-1.0, -1.0, 1.0, 1.0),
            SimRoom.rectangle(-0.16, 0.22, 0.16, 0.50),
        )
        val lesson = Trial(RoomSimulator(room, profile))
        lesson.teachLeg(PI / 2, 0.36)
        lesson.teachLeg(0.0, 0.72)
        lesson.teachLeg(-PI / 2, 0.36)
        val order = Order(OrderKind.GOTO, lesson.pose.point)
        val endpoint = lesson.last.truth
        lesson.teachLeg(PI / 2, 0.36)
        lesson.teachLeg(PI, 0.72)
        lesson.teachLeg(-PI / 2, 0.36)
        assertEquals(0, lesson.last.contacts)
        val saved = EvidenceMap()
        assertTrue(saved.restore(lesson.map.encode()))
        assertTrue(saved.needsAnchor)
        assertFalse(Navigator().preview(saved, lesson.pose, order).allowed)
        // Only now put the simulator back on the physical start mark and confirm it.
        val robot = Trial(RoomSimulator(room, profile), map = saved)
        assertFalse(robot.map.needsAnchor)
        for ((request, target) in listOf(order to endpoint, Order(OrderKind.GOTO, HOME) to HOME)) {
            val plan = robot.preview(request)
            assertTrue(plan.allowed, plan.description)
            val result = robot.run(plan)
            assertEquals(NavStatus.ARRIVED, result.status, result.reason)
            assertTrue(robot.last.truth.distance(target) <= 0.10)
            assertEquals(0, robot.last.contacts)
        }
    }

    @Test fun obstaclePlacedOnAPreviouslyClearRouteStopsItAndRevokesTheShortcut() {
        val room = SimRoom(SimRoom.rectangle(-1.0, -1.0, 1.0, 1.0))
        val lesson = Trial(RoomSimulator(room))
        lesson.teachLeg(0.0, 0.78)
        val order = Order(OrderKind.GOTO, lesson.pose.point)
        lesson.teachLeg(PI, 0.78)
        val map = EvidenceMap()
        assertTrue(map.restore(lesson.map.encode()))
        val movedChair = room.copy(obstacles = listOf(Segment(Point(-0.14, 0.42), Point(0.14, 0.42))))
        val t = Trial(RoomSimulator(movedChair), map = map)
        val prior = t.preview(order)
        assertTrue(prior.allowed) // The controller cannot see a chair before first contact.
        assertEquals(NavStatus.BLOCKED, t.run(prior).status)
        assertEquals(1, t.last.contacts)
        assertEquals(0, t.last.repeats)
        assertTrue(t.last.truth.y <= 0.42 - 0.035 + 1e-8)
        assertEquals(1, map.snapshot().contacts.size)
        // Even a new navigator, without memory of the failed attempt, must see the obstruction.
        assertFalse(Navigator().preview(map, t.pose, order).allowed)
    }

    @Test fun energisedButStationaryRobotCannotPaintARouteOrTriggerARetry() {
        val t = Trial(RoomSimulator(config = SimConfig(topSpeedMps = 0.0)))
        val order = Order(OrderKind.EXPLORE, Point(0.30, 0.0))
        val result = t.run(t.preview(order))
        assertEquals(NavStatus.BLOCKED, result.status)
        assertTrue(t.nowMs - START < 3000L)
        assertEquals(0.0, t.last.travelM)
        assertTrue(t.map.snapshot().visited.all { abs(it.x) < 0.03 })
        assertFalse(t.preview(order).allowed)
        assertEquals(0, t.last.contacts)
    }
}
