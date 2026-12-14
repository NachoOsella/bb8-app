package app.bb8.rewrite.personality

import app.bb8.rewrite.core.Motion
import app.bb8.rewrite.core.MotionFrame
import app.bb8.rewrite.core.Point
import app.bb8.rewrite.core.Pose
import app.bb8.rewrite.core.World
import app.bb8.rewrite.navigation.clearLine
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.cos
import kotlin.math.sin

enum class DanceStatus { IDLE, RUNNING, DONE, BLOCKED }

data class DanceOutput(
    val motion: Motion,
    val status: DanceStatus,
    val reason: String,
    val cue: DroidVoice? = null,
    /** One-based beat index while running; zero when no performance is active. */
    val phase: Int = 0,
    /** Absolute monotonic deadline for a positive command, not a lease on future beats. */
    val validUntilMs: Long? = null,
)

/**
 * Short operator-started performances, separate from navigation. Call on one
 * control thread. The host must require deliberate clear-floor consent, its own
 * tested-drive gates, and an independent immediate STOP on lifecycle loss.
 * No motor command, timing, or map mutation occurs until update returns it.
 */
class DanceController {
    private class Run(
        val dance: Dance,
        val origin: Pose,
        val startedMs: Long,
        firstFrameMs: Long,
    ) {
        var previousTime = startedMs
        var previousFrameTime = firstFrameMs
        var previousPoint = origin.point
        var travelledM = 0.0
        var phase = -1
        var phaseStart = startedMs
        var moveStart: Point? = null
        var moveHeading = 0.0
        var moveProgress = 0.0
    }

    private var active: Run? = null
    val running: Boolean get() = active != null

    fun start(dance: Dance, frame: MotionFrame, nowMs: Long): Boolean {
        if (active != null || !canStart(frame, nowMs)) return false
        val origin = checkNotNull(frame.pose)
        active = Run(dance, origin.copy(headingRad = normalized(origin.headingRad)), nowMs, frame.receivedMs)
        return true
    }

    fun stop() { active = null }

    fun update(world: World, frame: MotionFrame, nowMs: Long): DanceOutput {
        val run = active ?: return idle()
        val pose = frame.pose
        when {
            !frame.ready -> return blocked("Baile cancelado: conexión interrumpida")
            frame.batteryLow -> return blocked("Baile cancelado: batería baja")
            frame.lifted -> return blocked("Baile cancelado: robot levantado")
            frame.collision -> return blocked("Contacto. Frené el baile")
            !fresh(frame, nowMs) || nowMs - run.previousTime !in 0 until CONTROL_WINDOW_MS ->
                return blocked("Baile cancelado: control o telemetría interrumpidos")
            pose == null || !trusted(pose) || pose.epoch != run.origin.epoch ->
                return blocked("Baile cancelado: posición incierta")
        }
        val p = pose.point
        val deltaMs = frame.receivedMs - run.previousFrameTime
        val delta = p.distance(run.previousPoint)
        if (deltaMs < 0 || (deltaMs == 0L && delta > 1e-8) ||
            delta > 0.025 + 0.65 * deltaMs / 1000.0) {
            return blocked("Baile cancelado: posición fuera de secuencia")
        }
        run.previousTime = nowMs
        run.previousFrameTime = frame.receivedMs
        run.previousPoint = p
        run.travelledM += delta
        if (p.distance(run.origin.point) > MAX_RADIUS_M || run.travelledM > MAX_TRAVEL_M) {
            return blocked("Frené al límite del espacio de baile")
        }

        // New no-go zones and uncertainty immediately constrain every beat,
        // including rests; do not wait for the next movement.
        val margin = (pose.uncertaintyM - 0.010).coerceAtLeast(0.0)
        if (!clearLine(world, p, p, probe = true, marginM = margin)) {
            return blocked("Baile cancelado: hay una zona bloqueada cerca")
        }
        run.moveStart?.let { from ->
            val dx = p.x - from.x
            val dy = p.y - from.y
            val forward = dx * sin(run.moveHeading) + dy * cos(run.moveHeading)
            val sideways = abs(dx * cos(run.moveHeading) - dy * sin(run.moveHeading))
            if (forward < -0.045 || sideways > 0.065) {
                return blocked("Frené por un desvío durante el baile")
            }
            run.moveProgress = maxOf(run.moveProgress, forward)
        }

        // Always preserve stationary intervals. Never catch up by skipping a
        // stop or truncating a settling pause. Bound total elapsed time as well.
        if (nowMs - run.startedMs >= run.dance.durationMs + 1_600L) {
            return blocked("Baile cancelado: pasó el tiempo de la rutina")
        }
        val beats = run.dance.beats
        val previous = beats.getOrNull(run.phase)
        val advancing = previous == null || nowMs - run.phaseStart >= previous.durationMs
        if (advancing) {
            val next = run.phase + 1
            if (previous?.speed == 0.0 && run.moveStart != null) {
                if (run.moveProgress < 0.012) {
                    return blocked("No detecté avance. Revisá el piso antes de reintentar")
                }
                run.moveStart = null
            }
            if (next == beats.size) {
                stop()
                return DanceOutput(Motion.STOP, DanceStatus.DONE, "Baile terminado")
            }
            if (next == 1 && p.distance(run.origin.point) > 0.022) {
                return blocked("El robot no estaba quieto. Frenalo antes de bailar")
            }
            run.phase = next
            run.phaseStart = nowMs
        }
        val beat = beats[run.phase]
        val cue = if (advancing) beat.voice else null
        if (beat.speed == 0.0) {
            return DanceOutput(Motion.STOP, DanceStatus.RUNNING, "Pausa de " + run.dance.label.lowercase(), cue, run.phase + 1)
        }
        val heading = normalized(run.origin.headingRad + beat.headingOffsetDeg * PI / 180.0)
        val ahead = Point(p.x + GUARD_AHEAD_M * sin(heading), p.y + GUARD_AHEAD_M * cos(heading))
        // Deliberate cleared-floor consent permits non-classified floor, but
        // no known/credible obstacle or user exclusion (including tangency).
        if (!clearLine(world, p, ahead, probe = true, marginM = margin)) {
            return blocked("Sin espacio para el próximo paso. Frené el baile")
        }
        if (run.moveStart == null) {
            run.moveStart = p
            run.moveHeading = heading
            run.moveProgress = 0.0
        }
        val until = minOf(run.phaseStart + beat.durationMs, nowMs + COMMAND_WINDOW_MS)
        return DanceOutput(
            Motion(heading, beat.speed), DanceStatus.RUNNING, run.dance.label, cue, run.phase + 1, until,
        )
    }

    private fun idle() = DanceOutput(Motion.STOP, DanceStatus.IDLE, "En espera")

    private fun blocked(reason: String): DanceOutput {
        stop()
        return DanceOutput(Motion.STOP, DanceStatus.BLOCKED, reason)
    }

    companion object {
        private const val MAX_RADIUS_M = 0.24
        private const val MAX_TRAVEL_M = 0.60
        private const val GUARD_AHEAD_M = 0.17
        private const val CONTROL_WINDOW_MS = 275L
        private const val COMMAND_WINDOW_MS = 220L
        private const val SAMPLE_WINDOW_MS = 350L

        fun canStart(frame: MotionFrame?, nowMs: Long): Boolean =
            frame != null && frame.ready && !frame.batteryLow && !frame.lifted && !frame.collision &&
                fresh(frame, nowMs) && frame.pose?.let(::trusted) == true

        private fun fresh(frame: MotionFrame, nowMs: Long) =
            nowMs in 0..Long.MAX_VALUE / 2 && frame.receivedMs in 0..nowMs &&
                nowMs - frame.receivedMs < SAMPLE_WINDOW_MS

        private fun trusted(pose: Pose) =
            pose.point.x in -50.0..50.0 && pose.point.y in -50.0..50.0 &&
                pose.uncertaintyM in 0.0..0.060 && pose.headingRad.isFinite()

        private fun normalized(rad: Double): Double {
            val turn = 2 * PI
            val modulo = rad % turn
            return if (modulo < 0.0) modulo + turn else modulo
        }
    }
}
