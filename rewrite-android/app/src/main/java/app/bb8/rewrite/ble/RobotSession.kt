package app.bb8.rewrite.ble

import app.bb8.rewrite.ble.SpheroV1.Op
import app.bb8.rewrite.ble.SpheroV1.Rx
import app.bb8.rewrite.core.DriveSafety
import app.bb8.rewrite.core.Impact
import app.bb8.rewrite.core.ManualResponse
import app.bb8.rewrite.core.Motion
import app.bb8.rewrite.core.MotionFrame
import app.bb8.rewrite.core.Point
import app.bb8.rewrite.core.Pose
import java.util.ArrayDeque
import java.util.Locale
import kotlin.math.abs
import kotlin.math.atan2
import kotlin.math.hypot
import kotlin.math.roundToInt

/** All callbacks originate on the BLE thread; callers post UI changes to the main thread. */
interface BleListener {
    fun onState(connected: Boolean, message: String)
    fun onDevice(id: String, name: String)
    fun onFrame(frame: MotionFrame)
    fun onImpact(impact: Impact)
    /** Locator progress after a transmitted manual ROLL, not proof of traction or braking. */
    fun onManualProgress(epoch: Long) {}
    fun onDiagnostic(message: String)
    /** Voltage is the last measured value. State notifications do not carry their own voltage. */
    fun onBattery(state: Int, voltage: Double) {}
    /** Firmware acknowledgement only. Battery, lift and pose interlocks are independent. */
    fun onDrivePermission(allowed: Boolean, reason: String) {}
}

/**
 * Serialized protocol state machine after the BLE wake sequence. Times are monotonic ms.
 * The scheduler, GATT and the display are deliberately separate: even if UI stops sending
 * intents, the BLE thread can still issue STOP and expire a wedged write.
 */
internal class RobotSession(
    private val listener: BleListener,
    private val write: (ByteArray) -> Boolean,
    private val invalidateMotion: () -> Unit,
    private val end: (String) -> Unit,
    private val controlCurrent: () -> Boolean = { true },
) {
    private data class Request(
        val op: Op,
        val body: ByteArray = byteArrayOf(),
        val optional: Boolean = false,
        val retry: Boolean = true,
    )
    private data class Pending(val request: Request, val seq: Int, val since: Long)
    private data class Drive(val target: Motion, val issued: Long, val manualUntil: Long?, val beatUntil: Long?) {
        val speed: Int = (MIN_ROLL + (MAX_ROLL - MIN_ROLL) * target.speed.coerceAtMost(1.0)).roundToInt()
        val heading: Int = Math.floorMod(Math.toDegrees(target.headingRad % (2 * Math.PI)).roundToInt(), 360)
    }
    private enum class Phase { WAKING, CONFIGURING, WAITING_FOR_SAMPLE, LIVE, CLOSING, CLOSED }
    private val queue = ArrayDeque<Request>()
    private val decoder = SpheroV1.Decoder()
    private var phase = Phase.WAKING
    private var nextSeq = 0
    private var pending: Pending? = null
    private var startedWrite: Long? = null
    private var writingStop = false
    private var writingOff = false
    private var writeLabel = ""
    private var pingReceived = false
    private var lastStopAt: Long? = null
    private var nextWriteAt = 0L
    private var needStop = false
    private var intent: Drive? = null
    private var sent: Drive? = null
    private var lastManualSent: Drive? = null
    private var response = ManualResponse()
    private var measuredSpeed = 0.0
    private var observedManualProgress = false
    private var heading = 0
    private var lastRadioMs = 0L
    private var streamAcknowledgedAt = 0L
    private var sampleDeadline = 0L
    private var lastSampleAt = 0L
    private var lastPose: Pose? = null
    private var epoch = 0L
    private var lastCourse: Double? = null
    private var courseAt = 0L
    private var lastImpactMs: Long? = null
    private var controlBlockedUntil = 0L
    private var integratedFrom: Point? = null
    private var travel = 0.0
    private var progressFrom: Point? = null
    private var progressAt = 0L
    private val lift = LiftGuard()
    private var battery = 0
    private var voltage = 0.0
    private var disconnectStop = false
    private var persistentTimeout = false
    private var activeTimeout = false
    private var tempReport = "temporal 0x01 sin confirmar"
    private var timeoutReport = "persistente 0x10 sin confirmar"
    private val hasProtection get() = disconnectStop || activeTimeout
    private var closingReason = ""
    private var closingAt = 0L
    private var anchored = false
    private var rxCount = 0
    private var txCount = 0
    private var lastSampleLog = 0L

    val ready: Boolean get() = phase == Phase.LIVE
    val closed: Boolean get() = phase == Phase.CLOSED

    private fun diagnostic(message: String) = listener.onDiagnostic(message)

    fun wakeCompleted(now: Long) {
        check(phase == Phase.WAKING)
        phase = Phase.CONFIGURING
        nextWriteAt = now + 350
        queue.add(Request(Op.PING))
        queue.add(Request(Op.READ_POWER))
        queue.add(Request(Op.INACTIVITY, byteArrayOf(0, 60), optional = true))
        queue.add(Request(Op.READ_TEMP, optional = true))
        queue.add(Request(Op.READ_FLAGS, optional = true))
        queue.add(Request(Op.MOTION_TIMEOUT, byteArrayOf(5, 0xdc.toByte()), optional = true))
        queue.add(Request(Op.POWER_EVENTS, byteArrayOf(1)))
        queue.add(Request(Op.COLLISIONS, byteArrayOf(1, 50, 70, 50, 70, 30)))
        enqueueOrigin()
        diagnostic("Despertando · ping en 350 ms")
    }

    private fun enqueueOrigin() {
        queue.add(Request(Op.ZERO_HEADING, byteArrayOf(0, 0)))
        queue.add(Request(Op.LOCATOR, ByteArray(7)))
        queue.add(Request(Op.TAIL, byteArrayOf(0xff.toByte()), optional = true))
        queue.add(Request(Op.STREAM, SpheroV1.stream))
    }

    /** Intentional epoch change only. Never rotate a live map or treat a reconnect as relocalization. */
    fun aim(now: Long) {
        if (!ready) return
        stop(now)
        if (!ready) return
        phase = Phase.CONFIGURING
        anchored = true
        response = ManualResponse()
        observedManualProgress = false
        queue.clear()
        queue.add(Request(Op.STREAM, SpheroV1.streamOff))
        enqueueOrigin()
        lastPose = null
        lastCourse = null
        lastImpactMs = null
        integratedFrom = null
        travel = 0.0
        lift.reset()
        diagnostic("Alineando · esperá la confirmación del localizador")
    }

    fun roll(motion: Motion, issued: Long, now: Long, manualUntil: Long? = null, beatUntil: Long? = null) {
        if (!ready) return
        if (!motion.speed.isFinite() || !motion.headingRad.isFinite() || motion.speed <= 0.0) {
            stop(now)
            return
        }
        if (!hasProtection || issued < controlBlockedUntil) return
        if (now - issued !in 0 until INTENT_MS || now - lastSampleAt !in 0 until SAMPLE_MS ||
            battery != 2 || lift.triggered || !usablePose() ||
            manualUntil != null && (manualUntil <= now || manualUntil - issued > DriveSafety.MANUAL_MS) ||
            beatUntil != null && (manualUntil != null || beatUntil <= now || beatUntil - issued > 230L)
        ) {
            diagnostic("Movimiento bloqueado · revisá la batería, la postura y la señal")
            stop(now)
            return
        }
        if ((manualUntil != null || beatUntil != null) && (needStop || writingStop)) return
        if (manualUntil != null && response.shape(motion, now, lastSampleAt, measuredSpeed).speed == 0.0) {
            // A reversal preempts spacing exactly like release. Do not cache a
            // GO while braking: after the hold only another live input can start.
            if (sent != null) stop(now) else intent = null
            return
        }
        intent = Drive(motion, issued, manualUntil, beatUntil)
        tick(now)
    }

    private fun usablePose() =
        lastPose?.uncertaintyM?.let { it in 0.0..DriveSafety.MAX_UNCERTAINTY_M } == true

    fun stop(now: Long) {
        intent = null
        sent = null
        lastManualSent = null
        progressFrom = null
        invalidateMotion()
        // A STOP during setup cancels queued intent but must not precede the wake/ping.
        if (!ready) return
        if (!writingStop && lastStopAt?.let { now - it < 250 } != true) needStop = true
        tick(now)
    }

    fun shutdown(now: Long, reason: String) {
        if (closed || phase == Phase.CLOSING) return
        if (!pingReceived) {
            terminate(reason)
            return
        }
        closingReason = reason
        closingAt = now
        invalidateMotion()
        pending = null
        intent = null
        sent = null
        queue.clear()
        phase = Phase.CLOSING
        needStop = !writingStop && lastStopAt?.let { now - it < 250 } != true
        tick(now)
    }

    private fun terminate(reason: String) {
        if (closed) return
        phase = Phase.CLOSED
        invalidateMotion()
        end(reason)
    }

    fun written(now: Long) {
        if (closed || startedWrite == null) return
        val elapsed = now - checkNotNull(startedWrite)
        if (elapsed >= 1_000) {
            terminate("Llegó tarde la confirmación GATT de $writeLabel. Conexión cerrada.")
            return
        }
        startedWrite = null
        txCount++
        if (writingStop || txCount % 10 == 1 || elapsed > 100) {
            diagnostic("GATT OK #$txCount · $writeLabel · $elapsed ms")
        }
        // Start a reversal dwell on successful write completion, not when
        // an ATT slot was requested, which can be much earlier on a slow link.
        if (writingStop) response.sent(Motion.STOP, now)
        writingStop = false
        if (writingOff) {
            terminate(closingReason)
            return
        }
        tick(now)
    }

    private fun transmit(packet: ByteArray, now: Long, label: String) {
        check(startedWrite == null && packet.size <= 20)
        startedWrite = now
        writeLabel = label
        lastRadioMs = now
        nextWriteAt = now + 60
        if (!write(packet)) {
            terminate("Error al escribir $label por Bluetooth")
            return
        }
        diagnostic("TX $label")
    }

    /** STOP bypasses packet spacing and protocol replies, never another in-flight ATT write. */
    fun tick(now: Long) {
        if (closed || phase == Phase.WAKING) return
        if (phase == Phase.CLOSING && now - closingAt >= 1_000) {
            terminate("$closingReason · cierre sin confirmar")
            return
        }
        if (phase == Phase.WAITING_FOR_SAMPLE && now >= sampleDeadline) {
            shutdown(now, "BB-8 no envía la posición. Revisá la conexión.")
            return
        }
        if (ready && now - lastSampleAt >= SAMPLE_MS) {
            listener.onFrame(MotionFrame(null, lastSampleAt, ready = false))
            shutdown(now, "STOP · sin telemetría durante 500 ms")
            return
        }
        if (intent != null && !controlCurrent()) {
            // A UI STOP may already have invalidated an intent when this callback runs.
            stop(now)
            return
        }
        // An active UI ticker or a delayed Android callback cannot extend
        // the finger/pad deadline. The independent transport lease still applies.
        if (intent?.manualUntil?.let { now >= it } == true) {
            diagnostic("STOP · mando sin entrada reciente")
            stop(now)
            return
        }
        if (intent?.beatUntil?.let { now >= it } == true) {
            diagnostic("STOP · terminó el pulso del baile")
            stop(now)
            return
        }
        if (intent?.let { now - it.issued >= INTENT_MS } == true) {
            diagnostic("STOP · sin órdenes durante 500 ms")
            stop(now)
            return
        }
        startedWrite?.let {
            if (now - it >= 1_000) terminate("Bluetooth no confirmó la escritura; conexión cerrada")
            return
        }
        if (needStop) {
            needStop = false
            writingStop = true
            lastStopAt = now
            transmit(SpheroV1.roll(seq(), 0, heading, false), now, "STOP")
            return
        }
        if (now < nextWriteAt) return
        if (phase == Phase.CLOSING) {
            writingOff = true
            transmit(SpheroV1.command(Op.STREAM, seq(), SpheroV1.streamOff), now, "fin de telemetría")
            return
        }
        pending?.let {
            if (now - it.since >= 1_000) {
                pending = null
                failure(it.request, "sin respuesta", now)
            }
        }
        if (closed || phase == Phase.CLOSING) return
        // A pending LED/ping acknowledgement must not block a fresh motion or a STOP.
        if (ready) {
            // Do not send another keepalive at the stall boundary while waiting
            // for the next measurement. That sample either shows progress or brakes.
            intent?.takeUnless { progressFrom != null && now - progressAt >= STALL_MS }?.let { desired ->
                val previous = sent
                val drive = if (desired.manualUntil == null) desired else {
                    // Rising speed requires new input. A late GATT completion
                    // must not skip steps, nor may ticker pulses add throttle.
                    if (desired === lastManualSent) return@let
                    val shaped = response.shape(desired.target, now, lastSampleAt, measuredSpeed)
                    if (shaped.speed == 0.0) {
                        intent = null
                        if (sent != null) stop(now)
                        return
                    }
                    desired.copy(target = shaped)
                }
                if (drive.heading != previous?.heading || drive.speed != previous.speed ||
                    now - previous.issued >= 350
                ) {
                    if (previous == null) {
                        progressFrom = lastPose?.point
                        progressAt = now
                    }
                    lastStopAt = null
                    sent = drive.copy(issued = now)
                    lastManualSent = if (desired.manualUntil == null) null else desired
                    response.sent(drive.target, now)
                    heading = drive.heading
                    transmit(SpheroV1.roll(seq(), drive.speed, heading, true), now, "ROLL ${drive.speed} · $heading°")
                    return
                }
            }
            if (now - lastRadioMs >= 30_000 && pending == null && queue.isEmpty()) {
                queue.add(Request(Op.PING))
            }
        }
        if (pending != null || queue.isEmpty()) return
        val cmd = queue.removeFirst()
        val seq = seq()
        pending = Pending(cmd, seq, now)
        transmit(SpheroV1.command(cmd.op, seq, cmd.body), now, "${cmd.op.label} #$seq")
    }

    private fun seq(): Int {
        val id = nextSeq
        nextSeq = (nextSeq + 1) and 0xff
        return id
    }

    fun receive(fragment: ByteArray, received: Long, now: Long) {
        if (closed || phase == Phase.CLOSING) return
        // A newly arrived sample cannot hide a gap. Process the deadline first, but
        // otherwise parse incoming STOP conditions before considering another drive.
        if ((ready && now - lastSampleAt >= SAMPLE_MS) ||
            (phase == Phase.WAITING_FOR_SAMPLE && now >= sampleDeadline)
        ) {
            tick(now)
            return
        }
        rxCount++
        val errors = decoder.badFrames
        decoder.feed(fragment) { packet ->
            if (!closed && phase != Phase.CLOSING) when (packet) {
                is Rx.Reply -> reply(packet, now)
                is Rx.Event -> event(packet, received, now)
            }
        }
        if (decoder.badFrames != errors) diagnostic("RX · tramas inválidas: ${decoder.badFrames}")
        tick(now)
    }

    private fun failure(request: Request, error: String, now: Long) {
        val label = request.op.label
        when (request.op) {
            Op.READ_TEMP, Op.SET_TEMP -> tempReport = "temporal 0x01: $error"
            Op.READ_FLAGS -> timeoutReport = "persistente 0x10: $error"
            Op.MOTION_TIMEOUT -> timeoutReport = "timeout 1500 ms: $error"
            else -> Unit
        }
        when {
            request.retry && !request.optional -> {
                diagnostic("$label: $error · reintentando")
                queue.addFirst(request.copy(retry = false))
            }
            request.optional -> diagnostic("No confirmado: $label · $error")
            else -> shutdown(now, "No se pudo configurar $label: $error")
        }
    }

    private fun reply(frame: Rx.Reply, now: Long) {
        val ack = pending?.takeIf { it.seq == frame.seq } ?: return
        pending = null
        val cmd = ack.request
        if (now - ack.since >= 1_000) {
            failure(cmd, "respuesta tardía", now)
            return
        }
        if (frame.status != 0) {
            failure(cmd, "MRSP ${frame.status.toString(16).padStart(2, '0')}", now)
            return
        }
        if (cmd.op != Op.READ_TEMP && cmd.op != Op.READ_FLAGS && cmd.op != Op.READ_POWER &&
            frame.body.isNotEmpty()
        ) {
            failure(cmd, "respuesta de longitud inesperada", now)
            return
        }
        diagnostic("RX ${cmd.op.label} #${frame.seq} · ${now - ack.since} ms")
        when (cmd.op) {
            Op.PING -> pingReceived = true
            Op.READ_POWER -> {
                val b = SpheroV1.battery(frame.body)
                if (b == null) failure(cmd, "respuesta de batería inválida", now)
                else {
                    voltage = b.voltage
                    updateBattery(b.state, now)
                }
            }
            Op.READ_TEMP -> {
                if (frame.body.size == 4) {
                    val previous = SpheroV1.flags(frame.body)
                    if (previous and 1 != 0) disconnectStop = true
                    else queue.addFirst(Request(Op.SET_TEMP, SpheroV1.stopOnDisconnect(previous), optional = true))
                } else diagnostic("No se pudo leer el freno al desconectar")
            }
            Op.SET_TEMP -> disconnectStop = true
            Op.READ_FLAGS -> {
                persistentTimeout = frame.body.size == 4 && SpheroV1.flags(frame.body) and 0x10 != 0
                timeoutReport = if (frame.body.size != 4) "respuesta 0x10 inválida" else "bit 0x10 inactivo"
            }
            Op.MOTION_TIMEOUT -> activeTimeout = persistentTimeout
            Op.ZERO_HEADING -> heading = 0
            Op.STREAM -> if (cmd.body.contentEquals(SpheroV1.stream)) {
                val reason = listOf(
                    if (disconnectStop) "corte BLE 0x01 confirmado" else tempReport,
                    if (activeTimeout) "timeout 1500 ms confirmado" else timeoutReport,
                ).joinToString(" · ")
                diagnostic("Protecciones: $reason")
                listener.onDrivePermission(hasProtection, reason)
                phase = Phase.WAITING_FOR_SAMPLE
                streamAcknowledgedAt = now
                sampleDeadline = now + 2_000
            }
            else -> Unit
        }
    }

    private fun updateBattery(state: Int, now: Long) {
        battery = state
        listener.onBattery(state, voltage)
        diagnostic(when (state) {
            1 -> "En el cargador · movimiento bloqueado"
            2 -> "Batería OK"
            3 -> "Batería baja · movimiento bloqueado"
            4 -> "Batería crítica · movimiento bloqueado"
            else -> "Batería desconocida · movimiento bloqueado"
        })
        if (ready && state != 2) {
            stop(now)
            listener.onFrame(MotionFrame(lastPose, lastSampleAt, batteryLow = true))
        }
    }

    private fun event(frame: Rx.Event, received: Long, now: Long) {
        when (frame.id) {
            SpheroV1.POWER -> {
                updateBattery(frame.body.firstOrNull()?.toInt() ?: 0, now)
                if (ready && pending?.request?.op != Op.READ_POWER && queue.none { it.op == Op.READ_POWER })
                    queue.add(Request(Op.READ_POWER, optional = true))
            }
            SpheroV1.WILL_SLEEP -> if (ready && queue.none { it.op == Op.PING }) queue.add(Request(Op.PING))
            SpheroV1.DID_SLEEP -> terminate("BB-8 entró en reposo")
            SpheroV1.COLLISION -> {
                val contact = SpheroV1.contact(frame.body) ?: return
                if (!ready) return
                val previousClock = lastImpactMs
                // Unsigned 32-bit clock wraps; duplicate and out-of-order contacts are not new evidence.
                if (previousClock != null && ((contact.robotMs - previousClock) and 0xffffffffL) !in 1L..0x7fffffffL)
                    return
                lastImpactMs = contact.robotMs
                controlBlockedUntil = now + 650
                val pose = lastPose
                // Never guess contact direction from an uncalibrated accelerometer sign.
                val course = if (received - courseAt in 0..350) lastCourse else null
                val fallback = sent?.let { Math.toRadians(it.heading.toDouble()) }
                stop(now)
                if (pose != null && received - lastSampleAt in 0..300 && (course ?: fallback) != null) {
                    listener.onImpact(Impact(pose, course ?: checkNotNull(fallback), received))
                }
                diagnostic("Contacto · reloj robot ${contact.robotMs} ms")
                listener.onFrame(MotionFrame(pose, lastSampleAt, batteryLow = battery != 2, collision = true))
            }
            SpheroV1.SENSORS -> {
                if (!ready && phase != Phase.WAITING_FOR_SAMPLE) return
                if (received < streamAcknowledgedAt || now - received !in 0 until SAMPLE_MS) return
                val s = SpheroV1.sample(frame.body) ?: return
                val point = Point(s.x, s.y)
                val previous = lastPose
                if (previous != null && received < lastSampleAt) return
                val distance = previous?.point?.distance(point) ?: 0.0
                if (distance > 0.12 + 1.5 * (received - lastSampleAt) / 1_000.0) {
                    shutdown(now, "Salto de posición. Volvé a alinear BB-8.")
                    return
                }
                if (phase == Phase.WAITING_FOR_SAMPLE) {
                    if (hypot(s.x, s.y) > 0.10) return
                    invalidateMotion()
                    phase = Phase.LIVE
                    epoch = maxOf(epoch + 1, received)
                    if (anchored) diagnostic("Origen confirmado · $epoch")
                    listener.onState(true, when {
                        !hasProtection -> "Sólo telemetría: $tempReport · $timeoutReport"
                        battery != 2 -> "Revisá batería y cargador"
                        else -> "BB-8 listo"
                    })
                }
                measuredSpeed = hypot(s.vx, s.vy)
                if (measuredSpeed > 0.04) {
                    lastCourse = atan2(s.vx, s.vy)
                    courseAt = received
                }
                // Provisional drift budget, not a covariance. Do not integrate ±1 cm idle
                // locator jitter as an endless trip, or discount a commanded movement.
                val from = integratedFrom
                val span = from?.distance(point) ?: 0.0
                val sigma = maxOf(previous?.uncertaintyM ?: 0.02, 0.02 + 0.025 * (travel + span))
                if (from == null || sent != null || span >= 0.03) {
                    integratedFrom = point
                    travel += span
                }
                val pose = Pose(point, Math.toRadians(s.heading), sigma, epoch)
                lastSampleAt = received
                lastPose = pose
                if (lift.update(s, sent != null, received)) {
                    stop(now)
                    listener.onFrame(MotionFrame(pose, received, batteryLow = battery != 2, lifted = true))
                    shutdown(now, "BB-8 levantado o inclinado. Volvé a alinear.")
                    return
                }
                if (!usablePose() && (intent != null || sent != null)) {
                    stop(now)
                    diagnostic("STOP · posición imprecisa. Volvé a alinear en la marca.")
                }
                val start = progressFrom
                if (start != null) {
                    if (start.distance(point) >= 0.03) {
                        if (!observedManualProgress && sent?.manualUntil != null && received > progressAt) {
                            observedManualProgress = true
                            listener.onManualProgress(epoch)
                        }
                        progressFrom = point
                        progressAt = now
                    } else if (now - progressAt >= STALL_MS) {
                        // A successful GATT write is not evidence that the wheels moved.
                        // Stop without inventing a wall or increasing the speed.
                        controlBlockedUntil = now + 650
                        stop(now)
                        listener.onFrame(MotionFrame(pose, received, ready = false))
                        diagnostic("STOP · menos de 3 cm en 2 s pese a ROLL. Revisá piso, carga y orientación.")
                        return
                    }
                }
                if (now - lastSampleLog >= 1_000) {
                    lastSampleLog = now
                    diagnostic(String.format(Locale.ROOT, "RX #%d · X %.2f Y %.2f · %.2f m/s",
                        rxCount, s.x, s.y, hypot(s.vx, s.vy)))
                }
                listener.onFrame(MotionFrame(pose, received, batteryLow = battery != 2))
            }
        }
    }

    companion object {
        const val MIN_ROLL = 24
        const val MAX_ROLL = 50
        const val INTENT_MS = 500L
        const val SAMPLE_MS = 500L
        private const val STALL_MS = 2_000L
    }
}

/** Use sustained IMU signals, not isolated jolts (doc 08 §6, calibrated on BB-533B). */
private class LiftGuard {
    private var falling: Long? = null
    private var tipping: Long? = null
    private var spinning: Long? = null
    var triggered = false
        private set

    fun reset() {
        falling = null
        tipping = null
        spinning = null
        triggered = false
    }

    fun update(s: SpheroV1.Sample, driving: Boolean, now: Long): Boolean {
        val xy = hypot(s.ax, s.ay)
        falling = if (hypot(xy, s.az) < 0.45) falling ?: now else null
        tipping = if (s.az < 0.5) tipping ?: now else null
        spinning = if (driving && hypot(s.vx, s.vy) > 0.1 && xy < 0.05 && abs(s.az) !in 0.85..1.15)
            spinning ?: now else null
        triggered = listOfNotNull(
            falling?.let { now - it >= 250 }, tipping?.let { now - it >= 800 },
            spinning?.let { now - it >= 300 },
        ).any { it }
        return triggered
    }
}
