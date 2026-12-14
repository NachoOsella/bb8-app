package app.bb8.rewrite.core

import kotlin.test.Test
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class DriveSafetyTest {
    private val frame = MotionFrame(Pose(Point(0.0,0.0),0.0,0.02),1000)
    @Test fun noMotionOnRestartAndStaleFailsClosed() {
        val gate = DriveSafety()
        gate.foreground(true)
        assertFalse(gate.autoValid(frame,1000))
        assertTrue(gate.armAuto(frame,1000))
        assertFalse(gate.autoValid(frame,1501))
        gate.foreground(false)
        gate.foreground(true)
        assertFalse(gate.autoValid(frame,1001))
    }
    @Test fun joystickExpiresEvenWithFreshRobotTelemetry() {
        val gate = DriveSafety()
        gate.foreground(true)
        assertTrue(gate.manualInput(frame,1000))
        assertTrue(gate.manualValid(frame,1250))
        assertFalse(gate.manualValid(frame.copy(receivedMs=1270),1281))
        assertFalse(gate.manualInput(frame.copy(lifted=true),1001))
        assertFalse(gate.armAuto(frame.copy(batteryLow=true),1001))
        assertFalse(gate.manualInput(frame.copy(ready=false),1001))
    }
}
