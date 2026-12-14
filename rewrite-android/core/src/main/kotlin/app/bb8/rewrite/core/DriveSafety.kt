package app.bb8.rewrite.core

/**
 * Local permissions to move are leases, not robot state. The phone losing BLE just means
 * the lease on the *phone* ends; firmware braking must be verified for the actual device.
 */
class DriveSafety {
    var foreground: Boolean = false
        private set
    var autonomyArmed: Boolean = false
        private set
    var manualUntilMs: Long? = null
        private set
    private var inputEpoch: Long? = null

    fun foreground(value: Boolean) {
        foreground = value
        if (!value) clear()
    }
    fun clear() { autonomyArmed = false; stopInput() }
    fun stopInput() { manualUntilMs = null; inputEpoch = null }
    fun armAuto(frame: MotionFrame?, nowMs: Long): Boolean {
        autonomyArmed = mayMove(frame, nowMs)
        return autonomyArmed
    }
    fun manualInput(frame: MotionFrame?, nowMs: Long, issuedMs: Long = nowMs): Boolean {
        if (!mayMove(frame, nowMs) || nowMs - issuedMs !in 0 until MANUAL_MS) {
            stopInput()
            return false
        }
        inputEpoch = frame?.pose?.epoch
        manualUntilMs = issuedMs + MANUAL_MS
        return true
    }
    fun manualValid(frame: MotionFrame?, nowMs: Long): Boolean =
        (manualUntilMs?.let { nowMs < it } ?: false) &&
            frame?.pose?.epoch == inputEpoch && mayMove(frame, nowMs)

    fun autoValid(frame: MotionFrame?, nowMs: Long): Boolean =
        autonomyArmed && mayMove(frame, nowMs)

    fun mayMove(frame: MotionFrame?, nowMs: Long): Boolean =
        foreground && frame != null && frame.ready && frame.pose != null &&
            frame.receivedMs > nowMs - 500 && frame.receivedMs <= nowMs && !frame.batteryLow && !frame.lifted && !frame.collision &&
            frame.pose.point.x.isFinite() && frame.pose.point.y.isFinite() && frame.pose.headingRad.isFinite() &&
            frame.pose.uncertaintyM in 0.0..MAX_UNCERTAINTY_M

    companion object {
        const val MAX_UNCERTAINTY_M = 0.12
        const val MANUAL_MS = 280L
    }
}
