package app.bb8.rewrite.core

import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.atan2
import kotlin.math.hypot

/**
 * Exactly one owner per gesture. Touch coordinates and Android gamepad axes
 * are in the room frame (+Y forward); the screen code already inverted Y.
 *
 * The UI supplies uptime for native events. Telemetry and leases use elapsed
 * realtime, which, unlike uptime, includes deep sleep. Never compare the two.
 */
class ManualDrive(private val safety: DriveSafety) {
    sealed interface Change {
        /** Only a fresh neutral axis release can re-arm the same physical pad. */
        data class Stop(val centeredDevice: Int? = null) : Change
        data class Roll(val target: Motion, val expiresAt: Long) : Change
    }

    var active = false
        private set
    var generation = 0L
        private set
    private var pad: Int? = null
    private var lastEvent = -1L
    private var stoppedAt = -1L

    fun usesDevice(id: Int) = pad == id

    /** Called on *all* stops, including cancellation, focus loss and lost telemetry. */
    fun cancel(uptime: Long, centeredDevice: Int? = null) {
        generation++
        safety.stopInput()
        active = false
        pad = centeredDevice
        stoppedAt = uptime
        lastEvent = uptime
    }

    /** null means no change. The owner must apply Stop through its central halt path. */
    fun input(
        x: Float, y: Float, device: Int?, token: Long, eventUptime: Long?,
        uptime: Long, now: Long, frame: MotionFrame?, enabled: Boolean,
    ): Change? {
        if (token != generation) return null
        val touch = device == null
        if (!enabled && !touch && !active && pad == null) return null
        if (!x.isFinite() || !y.isFinite()) return Change.Stop()
        val radius = hypot(x.toDouble(), y.toDouble())
        if (touch && radius < DEAD_ZONE) return if (active && pad == null) Change.Stop() else null

        // A touch heartbeat can renew a live pointer, never create or restore one.
        if (eventUptime == null && (!touch || !active || pad != null)) return null
        val age = if (eventUptime == null) 0L else uptime - eventUptime
        if (eventUptime != null && (age !in 0..MAX_EVENT_AGE_MS ||
                eventUptime <= stoppedAt || eventUptime < lastEvent)) return Change.Stop()

        // Reject the whole gesture after a stall. A delayed MOVE must not renew
        // an expired lease before the next periodic UI check gets a chance.
        if (!enabled || active && !safety.manualValid(frame, now)) return Change.Stop()
        if (!touch && radius < DEAD_ZONE) {
            if (active) return if (device == pad) Change.Stop(device) else null
            pad = device
            lastEvent = checkNotNull(eventUptime)
            return null
        }
        if (active && device != pad) return Change.Stop() // No implicit takeover.
        if (!touch && pad != device) return null // First observe this pad at rest.
        if (!safety.manualInput(frame, now, now - age)) return Change.Stop()
        if (eventUptime != null) lastEvent = eventUptime
        active = true
        pad = device
        val fraction = ((radius - DEAD_ZONE) / (1.0 - DEAD_ZONE)).coerceIn(0.0, 1.0)
        // Radial gain: finer small movements, no diagonal bonus, no launch kick.
        val gain = fraction * (.66 + .34 * fraction)
        return Change.Roll(
            Motion(atan2(x.toDouble(), y.toDouble()), .20 + .40 * gain),
            checkNotNull(safety.manualUntilMs),
        )
    }

    companion object {
        const val DEAD_ZONE = 0.10
        const val MAX_EVENT_AGE_MS = 120L
    }
}

/**
 * Shape speed only when a command can actually leave the queue. The reference
 * is the last transmitted vector, not a cloud of intermediate finger positions.
 * No timer can manufacture the next step of the ramp or resume after braking.
 */
class ManualResponse {
    private var previous: Motion? = null
    private var previousAt = 0L
    private var brakeAt: Long? = null
    private var reversing = false

    fun sent(command: Motion, at: Long) {
        if (command.speed > 0) {
            previous = command
            previousAt = at
            brakeAt = null
            reversing = false
        } else if (previous != null && brakeAt == null) {
            brakeAt = at
        }
    }

    fun shape(target: Motion, at: Long, sampleAt: Long, speedMps: Double): Motion {
        if (!target.headingRad.isFinite() || !target.speed.isFinite() || target.speed <= 0) return Motion.STOP
        val last = previous
        val brake = brakeAt
        val difference = if (last == null) 0.0 else abs(Math.IEEEremainder(target.headingRad - last.headingRad, 2 * PI))
        if (difference >= 2 * PI / 3) reversing = true
        if (reversing) {
            // Wiggling across the angle threshold must not defeat the dwell.
            // Require a fresh, slow locator sample after STOP completion too.
            if (brake == null || at - brake < BRAKE_MS || sampleAt <= brake ||
                at - sampleAt !in 0 until 500L || speedMps !in 0.0..0.05) return Motion.STOP
        }
        val limit = if (last == null || brake != null) .22 else {
            val rise = .19 * (at - previousAt).coerceIn(0L, 90L) / 90.0
            minOf(last.speed + rise, if (difference >= PI / 3) .28 else .60)
        }
        return Motion(target.headingRad, minOf(target.speed, limit))
    }

    companion object { const val BRAKE_MS = 120L }
}
