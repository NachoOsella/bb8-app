package app.bb8.rewrite.core

import kotlin.math.hypot

data class Point(val x: Double, val y: Double) {
    fun distance(other: Point): Double = hypot(x - other.x, y - other.y)
}
data class Pose(val point: Point, val headingRad: Double, val uncertaintyM: Double, val epoch: Long = 0L)
data class Motion(val headingRad: Double = 0.0, val speed: Double = 0.0) {
    companion object { val STOP = Motion() }
}
data class MotionFrame(
    val pose: Pose?, val receivedMs: Long, val ready: Boolean = true,
    val batteryLow: Boolean = false, val lifted: Boolean = false, val collision: Boolean = false,
)
data class Impact(val pose: Pose, val headingRad: Double, val nowMs: Long)
data class Zone(val center: Point, val radiusM: Double)
data class Segment(val a: Point, val b: Point)
data class MapView(
    val visited: List<Point> = emptyList(), val contacts: List<Point> = emptyList(),
    val hypotheses: List<Segment> = emptyList(), val noGo: List<Zone> = emptyList(),
    val revision: Long = 0L,
)
enum class CellKnowledge { MEASURED, UNKNOWN, BLOCKED }
interface World {
    fun classify(center: Point): CellKnowledge
    fun mayProbe(center: Point): Boolean = classify(center) != CellKnowledge.BLOCKED
    fun permitsSegment(a: Point, b: Point, marginM: Double): Boolean = true
    fun revision(): Long
}
enum class OrderKind { EXPLORE, GOTO }
data class Order(val kind: OrderKind, val target: Point, val via: List<Point> = emptyList())
data class Plan(val order: Order, val waypoints: List<Point>, val description: String, val allowed: Boolean, val probeLast: Boolean = false)
enum class NavStatus { IDLE, RUNNING, ARRIVED, BLOCKED }
data class NavOutput(val motion: Motion, val status: NavStatus, val reason: String)
