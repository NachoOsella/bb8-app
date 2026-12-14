package app.bb8.rewrite.personality

import app.bb8.rewrite.core.Motion
import app.bb8.rewrite.core.MotionFrame
import app.bb8.rewrite.core.Point
import app.bb8.rewrite.core.Pose
import app.bb8.rewrite.core.Segment
import app.bb8.rewrite.mapping.EvidenceMap
import app.bb8.rewrite.sim.RoomSimulator
import app.bb8.rewrite.sim.SimConfig
import app.bb8.rewrite.sim.SimRoom
import kotlin.math.PI
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class DanceControllerTest {
    private val home = Point(0.0, 0.0)
    private val at = 120_000L
    private val origin = Pose(home, 0.0, 0.012, epoch = 2)

    private fun world() = EvidenceMap().also { assertTrue(it.confirmHome(origin, at)) }

    private fun frame(dt: Long = 0L, pose: Pose? = origin) = MotionFrame(pose, at + dt)

    private fun stopped(o: DanceOutput, expected: DanceStatus) {
        assertEquals(expected, o.status, o.reason)
        assertEquals(Motion.STOP, o.motion)
        assertNull(o.validUntilMs)
        assertNull(o.cue)
    }

    @Test fun noVoiceOrMotionBeforeExplicitStartAndStopNeverResumes() {
        val world = world()
        val dance = DanceController()
        stopped(dance.update(world, frame(), at), DanceStatus.IDLE)
        assertTrue(dance.start(Dance.CELEBRATE, frame(), at))
        assertFalse(dance.start(Dance.HELLO, frame(), at))
        val intro = dance.update(world, frame(), at)
        assertEquals(DanceStatus.RUNNING, intro.status)
        assertEquals(Motion.STOP, intro.motion)
        assertEquals(DroidVoice.HAPPY, intro.cue)
        assertEquals(1, intro.phase)
        assertNull(intro.validUntilMs)
        assertNull(dance.update(world, frame(100), at + 100).cue)
        dance.stop()
        stopped(dance.update(world, frame(199), at + 199), DanceStatus.IDLE)
        stopped(dance.update(world, frame(600), at + 600), DanceStatus.IDLE)
    }

    @Test fun badFramesDoNotAuthorizeStart() {
        for (bad in listOf(
            null,
            frame(pose = null),
            frame().copy(ready = false),
            frame().copy(batteryLow = true),
            frame().copy(lifted = true),
            frame().copy(collision = true),
            frame(-350),
            frame(1),
            frame(pose = origin.copy(uncertaintyM = 0.061)),
            frame(pose = origin.copy(uncertaintyM = Double.NaN)),
            frame(pose = origin.copy(headingRad = Double.NaN)),
            frame(pose = origin.copy(point = Point(Double.POSITIVE_INFINITY, 0.0))),
        )) {
            assertFalse(DanceController.canStart(bad, at))
            if (bad != null) assertFalse(DanceController().start(Dance.HELLO, bad, at))
        }
    }

    @Test fun restDoesNotConcealRobotAlreadyRolling() {
        val d = DanceController()
        val world = world()
        assertTrue(d.start(Dance.HELLO, frame(), at))
        for (dt in listOf(0L, 100L, 200L, 300L)) {
            assertEquals(Motion.STOP, d.update(world, frame(dt), at + dt).motion)
        }
        val moved = origin.copy(point = Point(0.03, 0.0))
        stopped(d.update(world, frame(400, moved), at + 400), DanceStatus.BLOCKED)
    }

    @Test fun freshTelemetryIsNotEnoughAfterControlPauseAndGuardsCannotSelfResume() {
        for ((bad, now) in listOf(
            frame(500).copy(ready = false) to 500L,
            frame(500).copy(batteryLow = true) to 500L,
            frame(500).copy(lifted = true) to 500L,
            frame(500).copy(collision = true) to 500L,
            frame(150) to 500L,
            frame(501) to 500L,
            frame(399) to 500L,
            frame(399) to 399L,
            frame(675) to 675L,
            frame(500, origin.copy(epoch = 3)) to 500L,
            frame(500, origin.copy(uncertaintyM = 0.061)) to 500L,
            frame(400, origin.copy(point = Point(0.0, 0.01))) to 500L,
            frame(500, origin.copy(point = Point(0.0, 0.15))) to 500L,
        )) {
            val d = DanceController()
            val world = world()
            assertTrue(d.start(Dance.HELLO, frame(), at))
            repeat(4) { i ->
                val dt = 100L * i
                val out = d.update(world, frame(dt), at + dt)
                assertEquals(Motion.STOP, out.motion)
            }
            val firstMove = d.update(world, frame(400), at + 400)
            assertEquals(DanceStatus.RUNNING, firstMove.status)
            assertTrue(firstMove.motion.speed > 0.0)
            stopped(d.update(world, bad, at + now), DanceStatus.BLOCKED)
            stopped(d.update(world, frame(800), at + 800), DanceStatus.IDLE)
            assertFalse(d.running)
        }
    }

    @Test fun directionUsesTheInitialReferenceAndNoCommandOutlivesItsBeat() {
        val world = world()
        val initial = origin.copy(headingRad = -PI / 2)
        val d = DanceController()
        assertTrue(d.start(Dance.CELEBRATE, frame(pose = initial), at))
        repeat(4) { i ->
            val dt = 100L * i
            assertEquals(Motion.STOP, d.update(world, frame(dt, initial), at + dt).motion)
        }
        val headingChanged = initial.copy(headingRad = PI / 2)
        val step = d.update(world, frame(400, headingChanged), at + 400)
        assertEquals(0.0, step.motion.headingRad, 1e-8)
        assertEquals(2, step.phase)
        assertEquals(at + 620, step.validUntilMs)
        for (dt in listOf(500L, 600L, 700L)) {
            val shifted = headingChanged.copy(point = Point(0.0, (dt - 400) / 10_000.0))
            val o = d.update(world, frame(dt, shifted), at + dt)
            assertTrue(o.motion.speed in 0.01..0.27)
            assertEquals(0.0, o.motion.headingRad, 1e-8)
            assertTrue(assertNotNull(o.validUntilMs) <= at + 760)
        }
        val brake = d.update(world, frame(760, headingChanged.copy(point = Point(0.0, 0.038))), at + 760)
        assertEquals(3, brake.phase)
        assertEquals(Motion.STOP, brake.motion)
        assertNull(brake.validUntilMs)
    }

    @Test fun hardAndInferredZonesStopMovementWithoutTeachingOrRetrying() {
        val evidence = world()
        evidence.setNoGo(Point(0.0, 0.125), 0.045)
        val visits = evidence.snapshot().visited
        val d = DanceController()
        assertTrue(d.start(Dance.HELLO, frame(), at))
        repeat(4) { i ->
            val dt = 100L * i
            assertEquals(Motion.STOP, d.update(evidence, frame(dt), at + dt).motion)
        }
        stopped(d.update(evidence, frame(400), at + 400), DanceStatus.BLOCKED)
        assertEquals(visits, evidence.snapshot().visited)
        assertEquals(1, evidence.snapshot().noGo.size)

        val original = world()
        val tentative = object : app.bb8.rewrite.core.World by original {
            override fun mayProbe(center: Point) = center.y < 0.08
        }
        assertTrue(d.start(Dance.HELLO, frame(), at))
        repeat(4) { i ->
            val dt = i * 100L
            assertEquals(Motion.STOP, d.update(tentative, frame(dt), at + dt).motion)
        }
        stopped(d.update(tentative, frame(400), at + 400), DanceStatus.BLOCKED)
    }

    @Test fun clearanceIsContinuousAndTightensWithDriftEvenWithoutMapRevision() {
        val d = DanceController()
        val evidence = world()
        evidence.setNoGo(Point(0.125, 0.085), 0.060)
        val revision = evidence.revision()
        assertTrue(d.start(Dance.HELLO, frame(), at))
        repeat(5) { i ->
            val dt = i * 100L
            assertEquals(DanceStatus.RUNNING, d.update(evidence, frame(dt), at + dt).status)
        }
        val drift = origin.copy(point = Point(0.0, 0.01), uncertaintyM = 0.06)
        stopped(d.update(evidence, frame(500, drift), at + 500), DanceStatus.BLOCKED)
        assertEquals(revision, evidence.revision())
    }

    @Test fun telemetryReportsARealTravelLimitEvenOnAnEmptyMap() {
        val d = DanceController()
        val evidence = world()
        assertTrue(d.start(Dance.HELLO, frame(), at))
        repeat(5) { i ->
            val dt = i * 100L
            d.update(evidence, frame(dt), at + dt)
        }
        for (j in 1..6) {
            val dt = 400L + 100L * j
            val p = origin.copy(point = Point(0.0, 0.04 * j))
            assertEquals(DanceStatus.RUNNING, d.update(evidence, frame(dt, p), at + dt).status)
        }
        val tooFar = origin.copy(point = Point(0.0, 0.28))
        stopped(d.update(evidence, frame(1100, tooFar), at + 1100), DanceStatus.BLOCKED)
    }

    @Test fun eachRoutineRunsDistinctPulsesAndRestsOnSeveralSimulatedFloors() {
        val ticks = listOf(50L, 100L, 135L)
        val variants = listOf(
            SimConfig(),
            SimConfig(topSpeedMps = 0.27, breakawayMps = 0.12, brakingMps2 = 0.62, delayMs = 96),
            SimConfig(topSpeedMps = 0.30, accelerationMps2 = 0.62, sampleMs = 80, delayMs = 78),
        )
        val shots = mapOf(Dance.HELLO to 2, Dance.DOUBLE_TAKE to 3, Dance.CELEBRATE to 4)
        val voices = mapOf(
            Dance.HELLO to listOf(DroidVoice.HELLO),
            Dance.DOUBLE_TAKE to listOf(DroidVoice.CURIOUS, DroidVoice.CURIOUS),
            Dance.CELEBRATE to listOf(DroidVoice.HAPPY, DroidVoice.HAPPY),
        )
        for (routine in Dance.entries) for ((i, config) in variants.withIndex()) for (stepMs in ticks) {
            val case = "$routine config=$i tick=$stepMs"
            val room = SimRoom(SimRoom.rectangle(-1.1, -1.1, 1.1, 1.1))
            val sim = RoomSimulator(room, config)
            val rig = run(sim, routine, stepMs)
            stopped(rig.out, DanceStatus.DONE)
            assertTrue(rig.elapsedMs in routine.durationMs..routine.durationMs + 1_450, case)
            assertEquals(shots[routine], rig.rolls, case)
            assertEquals(rig.rolls, rig.uniqueHeadings, case)
            assertEquals(voices[routine], rig.cues, case)
            assertEquals(0, rig.contacts, case)
            assertTrue(rig.maxRadius < 0.15, "$case ${rig.maxRadius}")
            assertTrue(rig.maxTravel < 0.45, "$case ${rig.maxTravel}")
        }
    }

    @Test fun unknownObstacleOrStalledWheelsCannotTriggerTheNextPulse() {
        // Fault injection: an obstruction neither app nor operator mapped is
        // physically too close. The simulator truth is only a test assertion.
        val blocked = SimRoom(
            SimRoom.rectangle(-1.1, -1.1, 1.1, 1.1),
            listOf(Segment(Point(-0.6, 0.063), Point(0.6, 0.063))),
        )
        val hit = run(RoomSimulator(blocked), Dance.HELLO, 100L)
        stopped(hit.out, DanceStatus.BLOCKED)
        assertEquals(1, hit.contacts)
        assertEquals(1, hit.rolls)

        val stalled = run(RoomSimulator(config = SimConfig(topSpeedMps = 0.0)), Dance.CELEBRATE, 100L)
        stopped(stalled.out, DanceStatus.BLOCKED)
        assertEquals(1, stalled.rolls)
        assertEquals(0, stalled.contacts)
        assertEquals(0.0, stalled.maxTravel)
        assertTrue(stalled.elapsedMs <= 1400L)
    }

    private data class Result(
        val out: DanceOutput,
        val elapsedMs: Long,
        val cues: List<DroidVoice>,
        val rolls: Int,
        val uniqueHeadings: Int,
        val contacts: Int,
        val maxRadius: Double,
        val maxTravel: Double,
    )

    private fun run(sim: RoomSimulator, routine: Dance, step: Long): Result {
        val d = DanceController()
        val map = EvidenceMap()
        var now = at
        val first = sim.step(now, Motion.STOP)
        assertTrue(d.start(routine, first.frame, now))
        var cmd = Motion.STOP
        var rolls = 0
        var lastRolling = 0L
        var radius = 0.0
        var phases = 0
        val cues = mutableListOf<DroidVoice>()
        val headings = hashSetOf<Double>()
        while (now - at < 6_500) {
            val r = sim.step(now, cmd)
            map.observe(assertNotNull(r.frame.pose), r.frame.receivedMs)
            r.impact?.let(map::impact)
            radius = maxOf(radius, r.truth.distance(home))
            val out = d.update(map, r.frame, now)
            out.cue?.let(cues::add)
            if (out.status != DanceStatus.RUNNING) {
                assertFalse(d.running)
                stopped(d.update(map, r.frame, now), DanceStatus.IDLE)
                return Result(out, now - at, cues, rolls, headings.size, r.contacts, radius, r.travelM)
            }
            assertTrue(out.phase in maxOf(1, phases)..phases + 1)
            phases = out.phase
            assertTrue(out.motion.speed in 0.0..0.27)
            if (out.motion.speed > 0.0) {
                val claimedLease = assertNotNull(out.validUntilMs)
                assertTrue(claimedLease in now + 1..now + 220)
                if (cmd.speed == 0.0) {
                    rolls++
                    assertTrue(now - lastRolling >= 350L)
                } else {
                    assertEquals(cmd.headingRad, out.motion.headingRad)
                }
                lastRolling = now
                headings.add(out.motion.headingRad)
            } else {
                assertNull(out.validUntilMs)
            }
            cmd = out.motion
            now += step
        }
        error("No terminó la rutina $routine")
    }
}
