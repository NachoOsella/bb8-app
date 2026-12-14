package app.bb8.rewrite.sim

import app.bb8.rewrite.core.Motion
import kotlin.math.PI
import kotlin.math.roundToInt

data class PracticeSession(val sim: RoomSimulator, val readings: List<SimReading>)

/**
 * Replay a deliberately labelled, scripted **manual** survey. Two separate approaches to
 * the table and a slow circuit. No map, polygons or known-free shortcuts are injected.
 * Send only frame/impact to EvidenceMap in list order. Subsequent navigation uses the
 * same simulator, at rest near the start mark. This script never targets a BLE transport.
 */
fun buildPracticeRoute(nowMs: Long): PracticeSession {
    val config = SimConfig(scaleError = 0.001, steeringBiasRad = 0.0015, slipMPerRootMeter = 0.001)
    val sim = RoomSimulator(config = config)
    val commands = mutableListOf<Motion>()
    val dt = 50L

    fun leg(heading: Double, metres: Double) {
        val input = 0.56
        val v = config.topSpeedMps * input
        // Approximate distance under the nominal ramp, including a braking tail.
        val duration = metres / v + v * (1 / config.accelerationMps2 - 1 / config.brakingMps2) * 0.5
        repeat((duration * 1000 / dt).roundToInt()) { commands.add(Motion(heading, input)) }
        repeat(14) { commands.add(Motion.STOP) }
    }
    fun touchAndReturn() {
        leg(0.0, 0.60)
        leg(PI, 0.565)
    }
    touchAndReturn()
    leg(PI / 2, 0.25)
    touchAndReturn()
    leg(PI / 2, 0.35)
    leg(0.0, 1.40)
    leg(-PI / 2, 1.20)
    leg(PI, 1.40)
    leg(PI / 2, 0.60)

    val start = nowMs - commands.size * dt
    // Very recent Android boot: do not invent time or deliver future readings.
    if (start <= 0) return PracticeSession(sim, listOf(sim.step(nowMs, Motion.STOP)))
    val trace = ArrayList<SimReading>(commands.size + 1)
    trace.add(sim.step(start, Motion.STOP))
    commands.forEachIndexed { i, motion -> trace.add(sim.step(start + (i + 1) * dt, motion)) }
    return PracticeSession(sim, trace)
}
