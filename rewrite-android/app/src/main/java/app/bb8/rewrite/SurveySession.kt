package app.bb8.rewrite

import android.content.Context
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.AtomicFile
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import app.bb8.rewrite.ble.Bb8Ble
import app.bb8.rewrite.ble.BleListener
import app.bb8.rewrite.core.*
import app.bb8.rewrite.mapping.EvidenceMap
import app.bb8.rewrite.navigation.Navigator
import app.bb8.rewrite.personality.Dance
import app.bb8.rewrite.personality.DanceController
import app.bb8.rewrite.personality.DanceStatus
import app.bb8.rewrite.personality.DroidVoice
import app.bb8.rewrite.sim.RoomSimulator
import app.bb8.rewrite.sim.buildPracticeRoute
import java.io.File

/** Android UI state is main-thread confined. Transport callbacks are queued as inputs. */
internal class SurveySession(context: Context, private val requestScan: () -> Unit) : UiActions {
    private val handler = Handler(Looper.getMainLooper())
    private val preferences = context.getSharedPreferences("survey-ui", Context.MODE_PRIVATE)
    private val audio = runCatching { DroidSound(context) }.getOrNull()
    private val safety = DriveSafety()
    private val pilot = ManualDrive(safety)
    private var simulatedResponse = ManualResponse()
    private var simulatedSpeed = 0.0
    private val storage = AtomicFile(File(context.filesDir, "survey-room-v1"))
    private val demoStorage = AtomicFile(File(context.filesDir, "survey-demo-v1"))
    private val links = Bb8Ble(context, object : BleListener {
        override fun onState(connected: Boolean, message: String) = onMain { linkState(connected, message) }
        override fun onDevice(id: String, name: String) = onMain {
            if (sim == null) state = state.copy(devices = (state.devices.filter { it.id != id } + RobotDevice(id, name)).takeLast(32))
        }
        override fun onFrame(frame: MotionFrame) = onMain { if (sim == null && transportWanted) receive(frame) }
        override fun onManualProgress(epoch: Long) = onMain {
            if (sim == null && transportWanted && state.connected && epoch == latestEpoch) {
                droveSinceLink = true
                log("El localizador registró al menos 3 cm tras el mando. Verificá el freno con STOP.")
            }
        }
        override fun onImpact(impact: Impact) = onMain { if (sim == null && transportWanted) hit(impact) }
        override fun onDiagnostic(message: String) = onMain { log(message) }
        override fun onBattery(state: Int, voltage: Double) = onMain {
            if (sim == null && transportWanted) {
                val label = when (state) { 1 -> "en carga"; 2 -> "OK"; 3 -> "baja"; 4 -> "crítica"; else -> "sin confirmar" }
                log("Batería: $label · ${"%.2f".format(java.util.Locale.ROOT, voltage)} V")
            }
        }
        override fun onDrivePermission(allowed: Boolean, reason: String) = onMain {
            if (sim == null && transportWanted) {
                driveAllowed = allowed
                driveReason = reason
                if (!allowed) {
                    safety.clear()
                    if (active || isPerforming || pilot.active) halt("Manejo bloqueado: $reason")
                    state = state.copy(autonomyEnabled = false, motionReady = false)
                }
                publish(frame?.pose, frame?.batteryLow ?: false)
                log(if (allowed) "Manejo habilitado: $reason" else "Manejo bloqueado: $reason")
            }
        }
    })
    var state by mutableStateOf(UiState(soundEnabled = preferences.getBoolean("sounds", true)))
        private set
    private var map = EvidenceMap()
    private var navigator = Navigator()
    private val dances = DanceController()
    private val isPerforming: Boolean get() = dances.running
    private var sim: RoomSimulator? = null
    private var transportWanted = false
    private var driveAllowed = false
    private var driveReason = "Esperando confirmación de la protección del robot"
    private var frame: MotionFrame? = null
    private var closed = false
    private var active = false
    private val stopKeys = mutableSetOf<Int>()
    private var screenStopHeld = false
    private val stopInterlock get() = screenStopHeld || stopKeys.isNotEmpty()
    private var manualMode = false
    private var mapManualMode = false
    private var windowFocused = false
    private var droveSinceLink = false
    private var lastOutput = Motion.STOP
    private var lastRequestedDriveAt: Long? = null
    private var latestEpoch: Long? = null
    private var anchorRequested = false
    private var anchorReady = false
    private var lastImpactMs: Long? = null
    private var lastContactGuardMs: Long? = null
    private var mapForEpoch = 0L
    private var lastPublishedRevision: Long? = null
    private var selected: Point? = null
    private var via = emptyList<Point>()
    private val timer = object : Runnable {
        override fun run() {
            if (closed) return
            tick()
            // The simulator needs frequent steering feedback; a real drive is
            // event-driven on its own BLE worker, never dependent on this timer.
            handler.postDelayed(this, if (manualMode || pilot.active) 40L else 100L)
        }
    }

    private fun now() = SystemClock.elapsedRealtime()
    private fun onMain(block: () -> Unit) {
        handler.post { if (!closed) block() }
    }
    fun resume() {
        safety.foreground(true)
        updateManualSources()
        handler.removeCallbacks(timer)
        handler.post(timer)
    }
    fun suspendMotion() {
        windowFocused = false
        safety.foreground(false)
        state = state.copy(motionReady = false, autonomyEnabled = false)
        stopKeys.clear()
        screenStopHeld = false
        halt("Aplicación en pausa")
        updateManualSources()
        audio?.silence()
        handler.removeCallbacks(timer)
    }
    fun closePhysicalLinkInBackground() {
        if (sim == null && transportWanted) disconnect()
    }
    fun close() {
        halt()
        closed = true
        handler.removeCallbacksAndMessages(null)
        links.close()
        audio?.close()
    }
    fun notice(message: String) { state = state.copy(message = message); log(message) }
    private fun log(message: String) {
        state = state.copy(diagnostics = (state.diagnostics + message.take(240)).takeLast(30))
    }

    override fun scan() {
        if (sim != null) disconnect()
        requestScan()
    }
    fun doScan() {
        state = state.copy(devices = emptyList(), message = "Buscando BB-8 por Bluetooth…")
        links.scan()
    }
    override fun connect(id: String) {
        if (state.devices.none { it.id == id }) return
        halt()
        safety.clear()
        if (sim != null) clearWorld()
        sim = null
        transportWanted = true
        forgetFrame()
        state = state.copy(demo = false, connected = false, message = "Conectando…")
        links.connect(id)
    }
    override fun disconnect() {
        halt()
        transportWanted = false
        links.disconnect()
        if (sim != null) clearWorld()
        sim = null
        forgetFrame()
        state = state.copy(connected = false, demo = false, message = "Desconectado")
    }
    private fun forgetFrame() {
        simulatedResponse = ManualResponse()
        simulatedSpeed = 0.0
        droveSinceLink = false
        driveAllowed = false
        driveReason = "Esperando confirmación de la protección del robot"
        frame = null
        latestEpoch = null
        lastImpactMs = null
        lastContactGuardMs = null
        anchorRequested = false
        anchorReady = false
        safety.clear()
        state = state.copy(pose = null, plan = null, home = null, autonomyEnabled = false, motionReady = false, stopTested = false)
    }
    private fun clearWorld() {
        map = EvidenceMap()
        navigator = Navigator()
        mapForEpoch++
        lastPublishedRevision = null
        selected = null
        via = emptyList()
        state = state.copy(map = MapView(), plan = null)
    }
    private fun linkState(connected: Boolean, message: String) {
        if (sim != null) return
        if (!transportWanted) {
            if (!connected) notice(message)
            return
        }
        if (!connected && state.connected) {
            halt()
            forgetFrame()
        }
        state = state.copy(connected = connected, message = message)
        log(message)
    }
    override fun demo() {
        disconnect()
        clearWorld()
        val practice = buildPracticeRoute(now())
        sim = practice.sim
        anchorRequested = true
        state = state.copy(demo = true, connected = true, message = "Simulación. El robot real no se mueve.")
        // Reconstruct practice evidence once, without exposing intermediate Compose state.
        val first = practice.readings.firstOrNull()?.frame
        val last = practice.readings.lastOrNull()?.frame
        val firstPose = first?.pose
        if (first != null && firstPose != null) {
            latestEpoch = firstPose.epoch
            mapForEpoch++
            anchorReady = map.confirmHome(firstPose.copy(epoch = mapForEpoch), first.receivedMs)
            anchorRequested = !anchorReady
            if (anchorReady) {
                for (sample in practice.readings) {
                    val p = sample.frame.pose ?: continue
                    map.observe(p.copy(epoch = mapForEpoch), sample.frame.receivedMs)
                    sample.impact?.let { map.impact(it.copy(pose = it.pose.copy(epoch = mapForEpoch))) }
                }
                val end = last?.pose?.copy(epoch = mapForEpoch)
                frame = last?.copy(pose = end)
                state = state.copy(home = Point(0.0,0.0),
                    message = "Mapa de práctica. El BB-8 real no se mueve.")
                publish(end, false)
            }
        }
    }
    private fun receive(new: MotionFrame) {
        if (new.receivedMs < (frame?.receivedMs ?: 0L)) return
        val pose = new.pose
        if (pose == null || !new.ready) {
            frame = new
            state = state.copy(motionReady = false)
            if (!new.ready) lastContactGuardMs = now()
            if (pilot.active || active || isPerforming) halt("Esperando posición del robot")
            return
        }
        val newEpoch = latestEpoch != pose.epoch
        if (newEpoch) {
            if (latestEpoch != null && !anchorRequested) {
                droveSinceLink = false
                state = state.copy(home = null, stopTested = false, autonomyEnabled = false)
            }
            if (latestEpoch != null || anchorRequested) {
                halt()
                safety.clear()
                anchorReady = false
            }
            latestEpoch = pose.epoch
            mapForEpoch++
        }
        val p = pose.copy(epoch = mapForEpoch)
        val previous = frame
        if (sim != null && previous != null && new.receivedMs > previous.receivedMs) {
            // Only use delivered odometry, never the simulator's hidden velocity.
            val from = previous.pose?.point
            simulatedSpeed = if (from == null) Double.POSITIVE_INFINITY
                else from.distance(p.point) * 1_000 / (new.receivedMs - previous.receivedMs)
        }
        frame = new.copy(pose = p)
        if (anchorRequested && (newEpoch || sim != null)) {
            anchorRequested = false
            anchorReady = map.confirmHome(p, new.receivedMs)
            if (anchorReady) {
                state = state.copy(home = Point(0.0, 0.0))
                notice(if (sim != null) "Inicio simulado. Manejalo para registrar piso." else "Origen registrado. Probá el joystick y STOP antes de habilitar rutas.")
            } else notice("Origen no confirmado. Repetí la alineación sobre tu marca.")
        }
        if (anchorReady) {
            map.observe(p, new.receivedMs)
            if (map.needsAnchor) {
                anchorReady = false
                state = state.copy(home = null, autonomyEnabled = false)
                safety.clear()
                halt("La referencia de posición cambió. Volvé a la marca y alineá.")
            }
        }
        if (new.collision) {
            lastContactGuardMs = now()
            if (active || isPerforming || pilot.active) halt("Contacto. Frené; esperando evidencia de posición.")
        }
        if ((!safety.mayMove(frame, now()) || !new.ready) && (active || isPerforming || pilot.active)) halt("Pausa por seguridad: revisá telemetría y batería")
        publish(p, new.batteryLow)
    }
    private fun hit(event: Impact) {
        if (event.nowMs <= (lastImpactMs ?: -1L)) return
        lastImpactMs = event.nowMs
        if (anchorReady && latestEpoch == event.pose.epoch) {
            map.impact(event.copy(pose = event.pose.copy(epoch = mapForEpoch)))
            publish(frame?.pose, frame?.batteryLow ?: false)
        }
        if (active || isPerforming || pilot.active) halt("Contacto. Frené y marqué el punto.")
    }
    private fun publish(p: Pose?, batteryLow: Boolean) {
        val revision = map.revision()
        val snapshot = if (lastPublishedRevision != revision) map.snapshot() else state.map
        lastPublishedRevision = revision
        state = state.copy(pose = p, map = snapshot, batteryLow = batteryLow,
            autonomyEnabled = anchorReady && (sim != null || safety.autonomyArmed),
            motionReady = robotReady(now()), danceReady = canDance(now()))
    }

    override fun setOrderKind(kind: OrderKind) {
        if (active || isPerforming || pilot.active) return
        via = emptyList()
        state = state.copy(orderKind = kind, plan = null)
        selected?.let(::target)
    }
    override fun target(point: Point) {
        if (active || isPerforming || pilot.active) return
        val pose = frame?.pose
        if (pose == null || !anchorReady) {
            notice("Marcá y alineá el origen antes de elegir un destino.")
            return
        }
        invalidateManualInput()
        selected = point
        val plan = navigator.preview(map, pose, Order(state.orderKind, point, via))
        state = state.copy(plan = plan, message = plan.description)
    }
    override fun addVia(point: Point) {
        if (active || isPerforming || pilot.active || via.size >= 4) return
        via = via + point
        selected?.let(::target) ?: notice("Parada añadida. Elegí el destino.")
    }
    override fun noGo(point: Point) {
        halt()
        map.setNoGo(point, 0.16)
        publish(frame?.pose, frame?.batteryLow ?: false)
    }
    override fun clearNoGo(point: Point) {
        halt()
        map.clearNoGo(point)
        publish(frame?.pose, frame?.batteryLow ?: false)
    }
    override fun enableAutonomy() {
        if (sim == null && !driveAllowed) { notice(driveReason); return }
        if (sim == null && !state.stopTested) { notice("Probá el manejo y pulsá STOP antes de habilitar rutas."); return }
        if (!anchorReady || !safety.armAuto(frame, now())) {
            notice("Alineá el origen y revisá el estado del robot antes de habilitar rutas."); return
        }
        state = state.copy(autonomyEnabled = true, message = "Rutas permitidas para esta conexión")
    }
    override fun start() {
        val plan = state.plan ?: return
        if (active || isPerforming || pilot.active || !anchorReady || !plan.allowed || !robotReady(now()) ||
            (sim == null && (!driveAllowed || !safety.autoValid(frame, now())))) {
            notice("Todavía no se puede iniciar esta ruta."); return
        }
        // Re-plan against the latest observed floor and show any material change for confirmation.
        val pose = frame?.pose ?: return
        val updated = navigator.preview(map, pose, plan.order)
        val equivalent = updated.waypoints.size == plan.waypoints.size &&
            updated.waypoints.zip(plan.waypoints).all { (a, b) -> a.distance(b) < 0.04 }
        if (!updated.allowed || !equivalent) {
            state = state.copy(plan = updated, message = "La ruta cambió. Revisala antes de iniciar.")
            return
        }
        invalidateManualInput()
        active = navigator.start(updated)
        if (active) cue(DroidSound.Cue.LAUNCH)
        state = state.copy(busy = active, message = if (active) updated.description else "No se pudo iniciar")
    }
    override fun stop() {
        // A manual intent or even a successful GATT write is not movement.
        // The operator must still attest actual braking before enabling routes.
        val tested = droveSinceLink && robotReady(now())
        halt("STOP")
        if (tested) state = state.copy(stopTested = true)
        cue(DroidSound.Cue.STOPPED)
    }
    private fun halt(message: String? = null, centeredDevice: Int? = null) {
        // Cancel queued motion before navigation, UI or audio work. An
        // in-flight ATT write can't be unsent; STOP must go immediately next.
        if (sim == null && transportWanted) links.stop()
        pilot.cancel(SystemClock.uptimeMillis(), centeredDevice)
        simulatedResponse.sent(Motion.STOP, now())
        lastOutput = Motion.STOP
        navigator.stop()
        if (isPerforming || state.dance != null) audio?.silence()
        dances.stop()
        active = false
        selected = null
        via = emptyList()
        state = state.copy(plan = null, busy = false, manualMoving = false, dance = null, dancePhase = 0, message = message ?: state.message, stopGeneration = pilot.generation)
        if (message != null) log(message)
    }
    override fun setManualMode(enabled: Boolean) {
        if (manualMode == enabled) return
        manualMode = enabled
        updateManualSources()
    }
    override fun setMapManualMode(enabled: Boolean) {
        if (mapManualMode == enabled) return
        mapManualMode = enabled
        updateManualSources()
    }
    private fun updateManualSources() {
        val available = !closed && windowFocused && safety.foreground
        val interrupted = pilot.setSources(
            touch = available && manualMode,
            gamepad = available && (manualMode || mapManualMode),
            uptime = SystemClock.uptimeMillis(),
        )
        if (interrupted) halt()
        else if (state.stopGeneration != pilot.generation) state = state.copy(stopGeneration = pilot.generation)
    }
    private fun invalidateManualInput() {
        pilot.cancel(SystemClock.uptimeMillis())
        state = state.copy(stopGeneration = pilot.generation, manualMoving = false)
    }
    override fun pauseForPanel() {
        halt()
    }
    override fun stopHeld(down: Boolean) {
        if (closed || screenStopHeld == down) return
        if (down) {
            if (!stopInterlock) stop()
            screenStopHeld = windowFocused
        } else {
            screenStopHeld = false
            if (!stopInterlock) invalidateManualInput()
        }
    }
    fun setWindowFocused(focused: Boolean) {
        if (windowFocused == focused) return
        windowFocused = focused
        if (!focused) {
            stopKeys.clear()
            screenStopHeld = false
            if (active || isPerforming || pilot.active) halt("Manejo en pausa")
            state = state.copy(motionReady = false, danceReady = false)
        }
        updateManualSources()
    }
    fun onGamepadLost(deviceId: Int) {
        if (stopKeys.remove(deviceId) || pilot.usesDevice(deviceId)) halt("Se desconectó el mando")
    }
    fun stopKey(deviceId: Int, down: Boolean) {
        if (closed) return
        if (down) {
            if (!stopInterlock) stop()
            if (windowFocused) stopKeys.add(deviceId)
        } else if (stopKeys.remove(deviceId) && !stopInterlock) invalidateManualInput()
    }
    fun gamepad(x: Float, y: Float, deviceId: Int, eventUptimeMs: Long, axisFlat: Double = 0.0) =
        steer(x, y, deviceId, pilot.generation, eventUptimeMs, axisFlat)

    override fun manual(x: Float, y: Float, generation: Long, eventUptimeMs: Long?) =
        steer(x, y, null, generation, eventUptimeMs)

    private fun steer(x: Float, y: Float, device: Int?, token: Long, eventUptimeMs: Long?, axisFlat: Double = 0.0) {
        val otherOwner = active || isPerforming
        // A preview has no movement owner and is never implicitly dismissed by
        // stick noise. A deliberate new gesture can interrupt a running action.
        if (closed || !windowFocused || stopInterlock || state.plan != null && !otherOwner) return
        val at = now()
        when (val action = pilot.input(x, y, device, token, eventUptimeMs,
            SystemClock.uptimeMillis(), at, frame, robotReady(at), otherOwner, axisFlat)) {
            null -> Unit
            is ManualDrive.Change.Stop -> halt(centeredDevice = action.centeredDevice)
            ManualDrive.Change.Takeover -> halt(
                if (device == null) "Frené. Soltá y volvé a tocar para manejar."
                else "Frené. Centrá la palanca para manejar."
            )
            is ManualDrive.Change.Roll -> {
                if (!state.manualMoving) state = state.copy(manualMoving = true)
                if (sim != null) {
                    val shaped = simulatedResponse.shape(action.target, at, frame?.receivedMs ?: 0L, simulatedSpeed)
                    simulatedResponse.sent(shaped, at)
                    setOutput(shaped)
                } else setOutput(action.target, action.expiresAt)
            }
        }
    }
    override fun aim() {
        halt()
        if (!state.connected) { notice("Conectá el BB-8 para alinear el origen."); return }
        anchorReady = false
        anchorRequested = true
        safety.clear()
        state = state.copy(autonomyEnabled = false, home = null)
        if (sim != null) {
            simulatedResponse = ManualResponse()
            simulatedSpeed = 0.0
            sim = RoomSimulator()
            latestEpoch = null
            frame = null
        } else {
            links.aim()
        }
        notice("Esperando posición nueva en la marca de inicio…")
    }
    override fun reset() {
        halt()
        clearWorld()
        aim()
    }
    override fun speak(voice: DroidVoice) {
        if (state.soundEnabled && safety.foreground && !isPerforming) audio?.play(voice)
    }
    private fun canDance(at: Long): Boolean =
        anchorReady && !map.needsAnchor &&
            (sim != null || state.stopTested && safety.autoValid(frame, at)) &&
            !active && !manualMode && !pilot.active && !isPerforming && robotReady(at) &&
            lastRequestedDriveAt?.let { at - it < 500L } != true && DanceController.canStart(frame, at)

    override fun startDance(dance: Dance) {
        val at = now()
        val current = frame
        if (!canDance(at) || current == null) {
            notice("Para bailar, alineá el origen, probá mando y STOP y habilitá la autonomía en Sistemas.")
            return
        }
        halt()
        invalidateManualInput()
        if (!dances.start(dance, current, at)) {
            notice("El droide todavía no está listo para bailar.")
            return
        }
        state = state.copy(dance = dance, danceReady = false, busy = true,
            message = if (sim != null) "Baile en simulación. El BB-8 físico no se mueve." else "Baile en curso. STOP siempre disponible.")
    }
    override fun setSoundEnabled(enabled: Boolean) {
        if (!enabled) audio?.silence()
        state = state.copy(soundEnabled = enabled)
        preferences.edit().putBoolean("sounds", enabled).apply()
    }
    private fun cue(cue: DroidSound.Cue) {
        if (state.soundEnabled && safety.foreground) audio?.play(cue)
    }
    private fun storeFile(): AtomicFile = if (sim != null) demoStorage else storage
    override fun saveMap() {
        if (map.needsAnchor || state.map.visited.isEmpty()) { notice("Primero registrá algo de piso."); return }
        try {
            val file = storeFile()
            val out = file.startWrite()
            try { out.write(map.encode()); file.finishWrite(out) } catch (e: Exception) { file.failWrite(out); throw e }
            notice("Mapa guardado en el teléfono.")
        } catch (_: Exception) { notice("No se pudo guardar el mapa.") }
    }
    override fun loadMap() {
        halt()
        val restored = EvidenceMap()
        val ok = try { storeFile().openRead().use {
            val out = java.io.ByteArrayOutputStream()
            val buffer = ByteArray(8192)
            var count = it.read(buffer)
            while (count > 0 && out.size() + count <= 2 * 1024 * 1024) {
                out.write(buffer, 0, count)
                count = it.read(buffer)
            }
            count == -1 && restored.restore(out.toByteArray())
        } } catch (_: Exception) { false }
        if (!ok) { notice("No se encontró un mapa compatible."); return }
        map = restored
        lastPublishedRevision = null
        anchorReady = false
        anchorRequested = false
        safety.clear()
        state = state.copy(plan = null, home = null, autonomyEnabled = false)
        publish(frame?.pose, frame?.batteryLow ?: false)
        notice("Mapa en vista previa. Ubicalo en la misma marca y orientación y tocá Alinear.")
    }
    private fun setOutput(motion: Motion, manualUntil: Long? = null, beatUntil: Long? = null) {
        if (sim == null && !driveAllowed && motion.speed > 0.0) return
        val bounded = if (motion.headingRad.isFinite() && motion.speed.isFinite() && motion.speed > 0.0)
            motion.copy(speed = motion.speed.coerceAtMost(0.6)) else Motion.STOP
        val wasMoving = lastOutput.speed > 0
        lastOutput = bounded
        if (bounded.speed > 0.0) lastRequestedDriveAt = now()
        if (sim == null && transportWanted) {
            if (bounded.speed > 0) links.roll(bounded, manualUntil, beatUntil) else if (wasMoving) links.stop()
        }
    }
    private fun robotReady(now: Long) = windowFocused && !stopInterlock && !anchorRequested && state.connected &&
        (sim != null || driveAllowed) && safety.mayMove(frame, now) &&
        lastContactGuardMs?.let { now - it < 650 } != true &&
        lastImpactMs?.let { now - it < 650 } != true

    private fun tick() {
        val at = now()
        sim?.let { simulator ->
            val reading = simulator.step(at, lastOutput)
            receive(reading.frame)
            reading.impact?.let(::hit)
        }
        val ready = robotReady(at)
        val danceReady = canDance(at)
        if (state.motionReady != ready || state.danceReady != danceReady)
            state = state.copy(motionReady = ready, danceReady = danceReady)
        if (isPerforming) {
            val current = frame
            if (!ready || current == null || !anchorReady || map.needsAnchor ||
                (sim == null && !safety.autoValid(current, at))) {
                halt("Baile cancelado por seguridad")
                return
            }
            val act = dances.update(map, current, at)
            if (act.status != DanceStatus.RUNNING) {
                halt(act.reason)
                return
            }
            setOutput(act.motion, beatUntil = act.validUntilMs)
            if (state.soundEnabled && safety.foreground) act.cue?.let { audio?.play(it) }
            if (state.dancePhase != act.phase || state.message != act.reason)
                state = state.copy(dancePhase = act.phase, message = act.reason)
            return
        }
        if (pilot.active) {
            if (!ready || !safety.manualValid(frame, at)) halt("Solté el mando por seguridad")
            // Never renew from this clock: a still finger has a real heartbeat;
            // a silent or disconnected physical stick does not.
            return
        }
        if (!active) return
        val current = frame
        if (current == null || !ready || !anchorReady ||
            (sim == null && (!driveAllowed || !safety.autoValid(current, at)))) {
            halt("Pausa de navegación: conexión, telemetría o batería")
            return
        }
        val out = navigator.update(map, current, at)
        if (out.status != NavStatus.RUNNING) {
            halt(out.reason)
            if (out.status == NavStatus.ARRIVED) cue(DroidSound.Cue.ARRIVED)
            return
        }
        setOutput(out.motion)
        if (state.message != out.reason) state = state.copy(message = out.reason)
    }
}
