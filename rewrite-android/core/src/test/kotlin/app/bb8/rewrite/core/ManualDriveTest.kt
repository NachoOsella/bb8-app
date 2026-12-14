package app.bb8.rewrite.core

import app.bb8.rewrite.core.ManualDrive.Change.Roll
import app.bb8.rewrite.core.ManualDrive.Change.Stop
import app.bb8.rewrite.core.ManualDrive.Change.Takeover
import kotlin.math.PI
import kotlin.test.*

class ManualDriveTest {
    private val safety = DriveSafety().apply { foreground(true) }
    private val pilot = ManualDrive(safety).apply { setSources(touch = true, gamepad = true, uptime = 999L) }
    private val pose = Pose(Point(0.0, 0.0), 0.0, .02, 24)
    private var t = 1_000L
    // Distinct clocks: elapsed time includes 15 seconds of sleep since boot.
    private val now get() = t + 15_000
    private fun send(
        x: Float = 0f, y: Float = 1f, id: Int? = null, event: Long? = t,
        token: Long = pilot.generation, frame: MotionFrame? = MotionFrame(pose, now),
        enabled: Boolean = true,
        otherOwner: Boolean = false, flat: Double = 0.0,
    ) = pilot.input(x, y, id, token, event, t, now, frame, enabled, otherOwner, flat)
        .also { if (it is Stop) pilot.cancel(t, it.centeredDevice) }

    @Test fun gestureGenerationAndPhysicalTimestampsBothInvalidateAQueuedFinger() {
        val token = pilot.generation
        assertNull(send(event = null))
        assertIs<Roll>(send())
        t += 90
        assertIs<Roll>(send(event = null))
        pilot.cancel(t)
        t += 1
        assertNull(send(token = token))
        assertNull(send(event = null, token = token))
        assertNull(send(event = null))
        assertIs<Stop>(send(event = t - 2))
        assertFalse(safety.manualValid(MotionFrame(pose, now), now))
        t++
        assertIs<Roll>(send())
        assertIs<Stop>(send(y = 0f, event = null))
        assertFalse(pilot.active)
    }

    @Test fun delayedFirstDragOrStaleHeartbeatCannotReanimateMotion() {
        assertIs<Stop>(send(event = t - 121))
        t += 90
        assertNull(send(event = null))
        assertIs<Stop>(send(event = t + 1))
        t += 2
        val move = assertIs<Roll>(send(event = t - 1))
        assertEquals(now + 279, move.expiresAt)
        t += 279
        assertIs<Stop>(send(event = null))
        assertFalse(pilot.active)
        t += 10
        assertIs<Roll>(send())
        t += 282
        assertIs<Stop>(send()) // late MOVE won the race with the UI tick
    }

    @Test fun everyEmergencyStopAndSilentPadRequireFreshCenterFromThatDevice() {
        assertNull(send(id = 7))
        assertNull(send(id = 2, y = .03f))
        assertNull(send(id = 7))
        assertIs<Roll>(send(id = 2))
        t++
        pilot.cancel(t)
        t++
        assertIs<Stop>(send(id = 2, y = 0f, event = t - 2))
        t++
        assertNull(send(id = 2))
        assertNull(send(id = 2, y = 0f))
        assertIs<Roll>(send(id = 2))
        t += 280
        assertIs<Stop>(send(id = 2))
        t++
        assertNull(send(id = 2))
        assertNull(send(id = 2, y = 0f))
        assertIs<Roll>(send(id = 2))
        assertTrue(pilot.usesDevice(2))
        assertIs<Stop>(send(id = 2, y = 0f))
        t++
        assertIs<Roll>(send(id = 2)) // legitimate neutral release rearmed it
    }

    @Test fun defaultOffAndOnlyThePhysicalPadCanDriveOnAMapWithOverlayClosed() {
        val disconnected = ManualDrive(safety)
        val fresh = MotionFrame(pose, now)
        assertNull(disconnected.input(0f, 1f, null, 0L, t, t, now, fresh, enabled = true))
        assertNull(disconnected.input(0f, 1f, 1, 0L, t, t, now, fresh, enabled = true))
        pilot.setSources(touch = false, gamepad = true, uptime = t++)
        assertNull(send()) // canvas taps or drags never manufacture a touch drive
        assertNull(send(id = 1, y = 0f))
        assertIs<Roll>(send(id = 1))
        assertTrue(pilot.active)
    }

    @Test fun openingAndClosingOverlayDoesNotChangePadOwnershipOrItsLatestLease() {
        pilot.setSources(touch = false, gamepad = true, uptime = t++)
        assertNull(send(id = 3, y = 0f))
        assertIs<Roll>(send(id = 3))
        val deadline = safety.manualUntilMs
        assertFalse(pilot.setSources(touch = true, gamepad = true, uptime = t++))
        assertFalse(pilot.setSources(touch = false, gamepad = true, uptime = t++))
        assertEquals(deadline, safety.manualUntilMs)
        assertTrue(pilot.active)
        assertIs<Roll>(send(id = 3, x = .2f))
        assertTrue(pilot.setSources(touch = false, gamepad = false, uptime = t++))
        assertNull(send(id = 3))
        assertFalse(pilot.active)
    }

    @Test fun togglingToolOrSheetRequiresANewTouchAndFreshPhysicalCenter() {
        assertIs<Roll>(send())
        val oldTouch = pilot.generation
        assertTrue(pilot.setSources(touch = false, gamepad = false, uptime = t++))
        assertNull(send(token = oldTouch, event = null))
        assertNull(send(id = 6, y = 0f)) // centered while inside Zonas
        val entered = t
        t += 5
        assertFalse(pilot.setSources(touch = true, gamepad = true, uptime = t++))
        assertNull(send(token = oldTouch)) // MOVE from a replaced overlay
        assertNull(send(event = null))
        assertIs<Stop>(send(id = 6, y = 0f, event = entered))
        t++
        assertNull(send(id = 6))
        assertNull(send(id = 6, y = 0f))
        assertIs<Roll>(send(id = 6))
    }

    @Test fun disablingPadOnlyPreservesTouchAndClosingTouchDoesNotArmPad() {
        assertIs<Roll>(send())
        val token = pilot.generation
        assertFalse(pilot.setSources(touch = true, gamepad = false, uptime = t++))
        assertEquals(token, pilot.generation)
        assertIs<Roll>(send(event = null))
        assertTrue(pilot.setSources(touch = false, gamepad = true, uptime = t++))
        assertNull(send(id = 8))
        assertNull(send())
        assertFalse(pilot.active)
    }

    @Test fun onlyFreshDeliberateSteeringInterruptsRouteOrDanceAndTheNextGestureOwnsTheRobot() {
        assertNull(send(event = t - 121, otherOwner = true))
        assertNull(send(x = Float.NaN, otherOwner = true))
        assertNull(send(event = null, otherOwner = true))
        assertNull(send(id = 7, otherOwner = true))
        assertNull(send(id = 7, y = 0f, otherOwner = true))
        assertNull(send(id = 9, otherOwner = true))
        assertIs<Takeover>(send(id = 7, otherOwner = true))
        assertFalse(pilot.active)
        assertNull(safety.manualUntilMs)
        pilot.cancel(t++) // coordinator sends STOP, disarms both sources
        assertNull(send(id = 7))
        assertNull(send(id = 7, y = 0f))
        assertIs<Roll>(send(id = 7))
        pilot.cancel(t++)
        val token = pilot.generation
        assertIs<Takeover>(send(otherOwner = true))
        assertFalse(pilot.active)
        pilot.cancel(t++)
        assertNull(send(token = token))
        assertIs<Roll>(send())
    }

    @Test fun leftStickUsesARadialDeadZoneWithoutFlatteningTheHeading() {
        assertNull(send(id = 3, x = .08f, y = .08f))
        assertNull(send(id = 3, x = .19f, y = 0f, flat = .20))
        val steer = assertIs<Roll>(send(id = 3, x = .06f, y = .8f, flat = .20))
        assertTrue(steer.target.headingRad in .07 .. .08)
        assertIs<Stop>(send(id = 3, x = .05f, y = .05f, flat = .20))
    }

    @Test fun sourceCannotStealAnActiveGestureOrKeepItAlive() {
        assertIs<Roll>(send())
        assertNull(send(id = 5, y = 0f))
        assertIs<Stop>(send(id = 5))
        t++
        assertNull(send(event = null))
        assertNull(send(id = 5))
        assertNull(send(id = 5, y = 0f))
        assertIs<Roll>(send(id = 5))
        assertNull(send(event = null))
        assertIs<Stop>(send())
        assertFalse(pilot.active)
    }

    @Test fun eachSafetyFaultKillsTheLeaseEvenWhenTheNextSampleRecovers() {
        val ok = MotionFrame(pose, now)
        for (frame in listOf(
            null, ok.copy(ready = false), ok.copy(lifted = true), ok.copy(collision = true),
            ok.copy(batteryLow = true), ok.copy(receivedMs = now - 500),
            ok.copy(pose = null), ok.copy(pose = pose.copy(uncertaintyM = .121)),
            ok.copy(pose = pose.copy(headingRad = Double.NaN)),
            ok.copy(pose = pose.copy(point = Point(Double.POSITIVE_INFINITY, 0.0))),
            ok.copy(pose = pose.copy(epoch = 25)),
        )) {
            t++
            assertIs<Roll>(send())
            assertIs<Stop>(send(frame = frame))
            assertNull(send(event = null))
        }
        t++
        assertIs<Stop>(send(x = Float.NaN))
        t++
        assertIs<Stop>(send(enabled = false))
        t++
        safety.foreground(false)
        assertIs<Stop>(send())
        safety.foreground(true)
        assertNull(send(event = null))
    }

    @Test fun radialProgressionHasNoDiagonalBoostOrHeadingFilter() {
        assertNull(send(.05f, .05f))
        val speeds = (11..100).map { assertIs<Roll>(send(y = it / 100f)).target.speed }
        assertTrue(speeds.zipWithNext().all { it.first < it.second })
        assertEquals(.60, speeds.last(), 1e-10)
        assertEquals(0.0, assertIs<Roll>(send()).target.headingRad)
        assertEquals(PI / 2, assertIs<Roll>(send(1f, 0f)).target.headingRad)
        assertEquals(-PI / 2, assertIs<Roll>(send(-1f, 0f)).target.headingRad)
        val corner = assertIs<Roll>(send(1f, 1f)).target
        assertEquals(PI / 4, corner.headingRad)
        assertEquals(.60, corner.speed, 1e-10)
    }

    @Test fun throttleIsBoundedByActualDispatchesNotEventRateAndCutsImmediately() {
        val response = ManualResponse()
        fun issue(angle: Double = 0.0, speed: Double = .6): Motion =
            response.shape(Motion(angle, speed), t, t, .1).also { response.sent(it, t) }
        assertEquals(.22, issue().speed)
        repeat(1_000) { assertEquals(.22, issue().speed) }
        t += 90
        assertEquals(.41, issue().speed, 1e-10)
        t += 90
        assertEquals(.60, issue().speed, 1e-10)
        t += 5
        assertEquals(Motion(PI / 2, .28), issue(PI / 2))
        assertEquals(.20, issue(PI / 2, .20).speed)
        t += 2_000
        assertEquals(.39, issue(PI / 2).speed, 1e-10) // no catch-up burst
        assertEquals(Motion.STOP, issue(PI / 2, 0.0))
        assertEquals(.22, issue(PI / 2).speed)
    }

    @Test fun reversalRequiresBothBrakeDwellAndFreshSlowObservation() {
        val response = ManualResponse()
        response.sent(Motion(Math.toRadians(359.0), .55), t)
        val north = response.shape(Motion(Math.toRadians(1.0), .6), t + 90, t, .2)
        assertEquals(.6, north.speed)
        val target = Motion(PI, .6)
        assertEquals(Motion.STOP, response.shape(target, t + 100, t, .01))
        t += 100
        response.sent(Motion.STOP, t)
        assertEquals(Motion.STOP, response.shape(target, t + 119, t + 110, 0.0))
        assertEquals(Motion.STOP, response.shape(target, t + 120, t, 0.0))
        assertEquals(Motion.STOP, response.shape(target, t + 120, t + 100, .06))
        assertEquals(Motion.STOP, response.shape(target, t + 120, t + 100, Double.NaN))
        assertEquals(Motion.STOP, response.shape(target, t + 700, t + 100, 0.0))
        assertEquals(Motion(PI, .22), response.shape(target, t + 120, t + 100, .04))
    }
}
