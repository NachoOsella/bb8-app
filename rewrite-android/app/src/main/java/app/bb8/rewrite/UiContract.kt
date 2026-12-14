package app.bb8.rewrite

import app.bb8.rewrite.core.*

data class RobotDevice(val id: String, val name: String)
data class UiState(
    val map: MapView = MapView(), val pose: Pose? = null, val plan: Plan? = null,
    val message: String = "Conectá tu BB-8 o probá la demo",
    val connected: Boolean = false, val demo: Boolean = false,
    val busy: Boolean = false, val batteryLow: Boolean = false,
    val devices: List<RobotDevice> = emptyList(), val diagnostics: List<String> = emptyList(),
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
    fun aim()
    fun setManualMode(enabled: Boolean)
    fun manual(x: Float, y: Float, generation: Long, eventUptimeMs: Long? = null)
    fun setSoundEnabled(enabled: Boolean)
    fun saveMap()
    fun loadMap()
    fun reset()
}
