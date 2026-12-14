package app.bb8.rewrite

import app.bb8.rewrite.core.*
import app.bb8.rewrite.personality.Dance
import app.bb8.rewrite.personality.DroidVoice

data class RobotDevice(val id: String, val name: String)
data class UiState(
    val map: MapView = MapView(), val pose: Pose? = null, val plan: Plan? = null,
    val message: String = "Conectá tu BB-8 o probá la demo",
    val connected: Boolean = false, val demo: Boolean = false,
    val busy: Boolean = false, val batteryLow: Boolean = false, val manualMoving: Boolean = false,
    val devices: List<RobotDevice> = emptyList(), val diagnostics: List<String> = emptyList(),
    val danceReady: Boolean = false,
    val dance: Dance? = null,
    val dancePhase: Int = 0,
    val home: Point? = null, val orderKind: OrderKind = OrderKind.EXPLORE,
    val autonomyEnabled: Boolean = false, val motionReady: Boolean = false, val stopTested: Boolean = false, val soundEnabled: Boolean = true, val stopGeneration: Long = 0,
)
interface UiActions {
    fun scan()
    fun connect(id: String)
    fun disconnect()
    fun demo()
    fun setOrderKind(kind: OrderKind)
    fun target(point: Point)
    fun addVia(point: Point)
    fun noGo(point: Point)
    fun clearNoGo(point: Point)
    fun start()
    fun enableAutonomy()
    fun stop()
    /** Pointer-down is an emergency stop; remain parked until this pointer is released/cancelled. */
    fun stopHeld(down: Boolean)
    fun aim()
    fun setManualMode(enabled: Boolean)
    /** Enable the physical sticks over an interactive map without exposing a touch drive surface. */
    fun setMapManualMode(enabled: Boolean)
    /** Park without recording a physical emergency STOP test. */
    fun pauseForPanel()
    fun manual(x: Float, y: Float, generation: Long, eventUptimeMs: Long? = null)
    fun speak(voice: DroidVoice) {}
    fun startDance(dance: Dance) {}
    fun setSoundEnabled(enabled: Boolean)
    fun saveMap()
    fun loadMap()
    fun reset()
}
