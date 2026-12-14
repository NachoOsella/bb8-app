package app.bb8.rewrite.navigation

import app.bb8.rewrite.core.CellKnowledge
import app.bb8.rewrite.core.Motion
import app.bb8.rewrite.core.MotionFrame
import app.bb8.rewrite.core.NavOutput
import app.bb8.rewrite.core.NavStatus
import app.bb8.rewrite.core.Order
import app.bb8.rewrite.core.OrderKind
import app.bb8.rewrite.core.Plan
import app.bb8.rewrite.core.Point
import app.bb8.rewrite.core.Pose
import app.bb8.rewrite.core.World
import java.util.ArrayDeque
import kotlin.math.PI
import kotlin.math.atan2
import kotlin.math.min
import kotlin.math.roundToInt

/**
 * One navigator per room/connection. Call on one control thread after the map
 * has consumed this frame. No hidden clock, no retained motor callbacks.
 * Preview has no motion side effect; the latest accepted preview can be
 * started once. Every exit returns STOP. Loss of a guard cancels, never
 * pauses, so a late packet cannot resume a failed or cancelled order.
 */
class Navigator {
    private data class Route(
        val plan: Plan,
        val epoch: Long,
        val floor: ApprovedFloor,
    ) {
        val points get() = plan.waypoints
        val probeLast get() = plan.probeLast
        fun probes(i: Int) = probeLast && i == points.lastIndex
    }

    private class Run(val route: Route) {
        var index = 1
        var previousTime: Long? = null
        var previousSample: Long? = null
        var previousPoint: Point? = null
        var startedAt: Long? = null
        var lastProgress = 0L
        var closest = Double.POSITIVE_INFINITY
        var validatedRevision: Long? = null
        var validatedMargin = 0.0
        var brakeUntil = 0L
        var brakedAt = -1
        var velocity = 0.0
        var probeStartedAt: Long? = null
        var probeOrigin: Point? = null
        var sent = Motion.STOP
    }

    private var pending: Route? = null
    private var active: Run? = null
    private val failures = ArrayDeque<Pocket>()

    /**
     * A short-term geometric exclusion, NOT map evidence. An unresponsive
     * robot might have never moved. Don't keep testing that same approach;
     * the operator can still drive away and inspect the floor manually.
     */
    private class Pocket(val origin: Point, toward: Point, val epoch: Long) {
        private val dx = toward.x - origin.x
        private val dy = toward.y - origin.y
        private val length = origin.distance(toward)
        fun rejects(from: Point, to: Point): Boolean {
            val forward = (to.x - from.x) * dx + (to.y - from.y) * dy
            if (forward <= 0.45 * length * from.distance(to)) return false
            return offset(origin, from, to) < 0.085
        }
    }

    fun preview(world: World, pose: Pose, order: Order): Plan {
        pending = null
        fun denied(reason: String) = Plan(order, emptyList(), reason, false)
        if (active != null) return denied("Frená antes de cambiar de ruta")
        if (!pose.trustworthy()) return denied("Posición incierta. Volvé a la marca de inicio")
        if (!order.target.valid() || order.via.size > 8 || order.via.any { !it.valid() }) {
            return denied("Revisá el destino o reducí las paradas")
        }
        if (world.classify(pose.point) != CellKnowledge.MEASURED) {
            return denied("Ubicá el robot sobre piso ya recorrido")
        }
        if (!world.permitsSegment(pose.point, pose.point, pose.marginM())) {
            return denied("Poco margen para salir. Alejalo en manual y revisá la posición")
        }
        val targetState = world.classify(order.target)
        if (targetState == CellKnowledge.BLOCKED) return denied("Destino bloqueado o en zona prohibida")
        val explore = targetState == CellKnowledge.UNKNOWN
        if (explore && order.kind != OrderKind.EXPLORE) {
            return denied("Piso sin comprobar. Elegí Explorar primero")
        }
        if (explore && !world.mayProbe(order.target)) {
            return denied("Posible obstáculo. Señalá un hueco al costado")
        }
        if (order.via.any { world.classify(it) != CellKnowledge.MEASURED }) {
            return denied("Las paradas intermedias deben estar en piso recorrido")
        }

        val revision = world.revision()
        val points = arrayListOf(pose.point)
        val search = Corridors(world, pose.marginM())
        val excluded = { a: Point, b: Point -> failures.any { it.epoch == pose.epoch && it.rejects(a, b) } }
        val stops = order.via + order.target
        var length = 0.0
        var probeLast = false
        for ((i, stop) in stops.withIndex()) {
            val probe = explore && i == stops.lastIndex
            val leg = search.find(points.last(), stop, probe, excluded)
                ?: return denied(if (probe) {
                    "Sin acceso a un borde libre. Marcá otro sector"
                } else {
                    "No hay una ruta por piso comprobado"
                })
            for (p in leg.points.drop(1)) {
                if (p == points.last()) continue
                length += points.last().distance(p)
                if (length > MAX_PATH_M) return denied("Ruta demasiado larga. Elegí una parada más cerca")
                points.add(p)
            }
            probeLast = leg.probing
        }
        if (points.size < 2 || length < CELL_M) return denied("Ya está en ese punto")
        val approved = ApprovedFloor(world, points, probeLast)
        if (world.revision() != revision) return denied("El mapa cambió. Revisá la ruta")
        val description = if (probeLast) {
            val last = points.last()
            val cm = (100 * last.distance(points[points.lastIndex - 1])).roundToInt()
            val prefix = if (points.size > 2) "Hasta el borde y " else ""
            val label = if (last == order.target) "comprobar" else "explorar solo"
            "$prefix$label $cm cm y frenar".replaceFirstChar { it.uppercase() }
        } else {
            val cm = (length * 100).roundToInt()
            val via = if (order.via.isEmpty()) "" else " · paradas: ${order.via.size}"
            "Por piso recorrido · $cm cm$via"
        }
        // A UI list supplied by a caller must not be able to edit the route
        // between approval and execution.
        val plan = Plan(order.copy(via = order.via.toList()), points.toList(), description, true, probeLast)
        pending = Route(plan.copy(order = order.copy(via = order.via.toList()), waypoints = points.toList()),
            pose.epoch, approved)
        return plan
    }

    fun start(plan: Plan): Boolean {
        val candidate = pending ?: return false
        pending = null
        if (active != null || !plan.allowed || candidate.plan != plan) return false
        active = Run(candidate)
        return true
    }

    /** Caller must also send an immediate transport STOP on user/lifecycle cancellation. */
    fun stop() {
        pending = null
        active = null
    }

    fun update(world: World, frame: MotionFrame, nowMs: Long): NavOutput {
        val run = active ?: return NavOutput(Motion.STOP, NavStatus.IDLE, "En espera")
        val route = run.route
        val points = route.points
        val pose = frame.pose
        when {
            !frame.ready -> return blocked("Conexión no disponible")
            frame.batteryLow -> return blocked("Batería baja")
            frame.lifted -> return blocked("Robot levantado. Revisá el origen")
            frame.receivedMs < 0 || frame.receivedMs > nowMs || nowMs - frame.receivedMs >= STALE_MS ->
                return blocked("Sin telemetría reciente")
            pose == null || !pose.trustworthy() || pose.epoch != route.epoch ->
                return blocked("Referencia perdida. Volvé a la marca de inicio")
        }
        val p = pose.point
        if (frame.collision) {
            return failedAttempt(run, p, "Contacto. Frené para no insistir en ese tramo")
        }
        val prevTime = run.previousTime
        val prevSample = run.previousSample
        if (prevTime != null && (nowMs < prevTime || nowMs - prevTime >= STALE_MS)) {
            return blocked("Se interrumpió el control. Revisá la ruta")
        }
        if (prevSample != null && frame.receivedMs < prevSample) return blocked("Telemetría fuera de orden")
        val previous = run.previousPoint
        if (previous == null) {
            if (p.distance(points.first()) > CELL_M || world.classify(p) != CellKnowledge.MEASURED) {
                return blocked("Cambió el punto de partida. Volvé a marcar el destino")
            }
            run.startedAt = nowMs
        } else {
            val dt = (frame.receivedMs - checkNotNull(prevSample)) / 1000.0
            // A jump across the room must never become an instantaneous arrival.
            if (p.distance(previous) > 0.035 + 1.1 * dt) return blocked("La posición saltó. Revisá el origen")
            if (dt > 0) run.velocity = 0.5 * (run.velocity + p.distance(previous) / dt)
        }
        if (nowMs - checkNotNull(run.startedAt) > 120_000L) return blocked("Tiempo de recorrido agotado")
        run.previousTime = nowMs
        run.previousPoint = p
        run.previousSample = frame.receivedMs

        val revision = world.revision()
        val margin = pose.marginM()
        val measured = route.floor.Current(world, p)
        if (run.validatedRevision != revision || margin > run.validatedMargin) {
            // Validate future legs, even beyond the next turn, after changes
            // to either the map or the estimated localization error.
            for (i in run.index + 1..points.lastIndex) {
                if (!clearLine(measured, points[i - 1], points[i], route.probes(i), margin)) {
                    return blocked("Cambió el paso. Revisá el mapa")
                }
            }
            run.validatedRevision = revision
            run.validatedMargin = margin
        }
        while (true) {
            val index = run.index
            val previousWaypoint = points[index - 1]
            val goal = points[index]
            val probing = route.probes(index)
            val floor = if (probing) world else measured
            val distance = p.distance(goal)
            val last = index == points.lastIndex
            val projection = project(p, previousWaypoint, goal)
            val tolerance = if (!probing && measured.rejoining) 0.032 else 0.04
            val onPath = p.distance(projection) <= tolerance
            if (!onPath) return blocked("Me desvié de la ruta. Revisá la posición")
            if (probing && run.probeOrigin != null) {
                if (nowMs - checkNotNull(run.probeStartedAt) >= 7_000L ||
                    p.distance(checkNotNull(run.probeOrigin)) > MAX_PROBE_M + 1e-8) {
                    return blocked("Fin del límite de exploración")
                }
            }
            val destinationMeasured = floor.classify(goal) == CellKnowledge.MEASURED
            if (last && probing && !destinationMeasured && distance <= 0.008) {
                return blocked("Frené cerca del borde. El destino aún no está comprobado")
            }
            val arrived = distance <= if (probing) 0.017 else 0.032
            if (last && destinationMeasured && arrived) {
                if (!world.permitsSegment(p, goal, margin) ||
                    steer(floor, p, projection, goal, probing, margin) == null) {
                    return blocked("El destino ya no está libre")
                }
                val message = when {
                    probing && goal != route.plan.order.target ->
                        "Tramo explorado. Tocá el mapa para seguir"
                    probing -> "Paso comprobado hasta la marca"
                    else -> "En destino según el mapa"
                }
                stop()
                return NavOutput(Motion.STOP, NavStatus.ARRIVED, message)
            }
            // The locator trails a rolling body. On a fast or low-friction
            // floor, wait for braking *before* committing to the next turn.
            // This is a bounded estimate from measured motion, not a model
            // of the motor curve. Re-check the actual pose after settling.
            // Even a leg just one grid cell long needs a settling tick:
            // the first sensor sample can still be at the previous bend.
            val braking = (run.velocity * 0.24).coerceIn(0.030, 0.048)
            if (!last && run.sent.speed > 0.0 && run.brakedAt != index && distance <= braking) {
                run.brakedAt = index
                run.brakeUntil = nowMs + 350L
            }
            if (nowMs < run.brakeUntil) {
                run.sent = Motion.STOP
                return NavOutput(Motion.STOP, NavStatus.RUNNING, "Frenando para girar")
            }
            if (!last && distance <= 0.022) {
                val next = points[index + 1]
                val nextProbe = route.probes(index + 1)
                if (clearLine(measured, projection, goal, false, margin) &&
                    steer(measured, p, goal, next, nextProbe, margin) != null &&
                    (!nextProbe || !measured.rejoining && p.distance(next) <= MAX_PROBE_M + 1e-8)) {
                    run.index++
                    run.closest = Double.POSITIVE_INFINITY
                    // Settle at bends before changing heading on a rolling body.
                    if (run.sent.speed > 0.0) run.brakeUntil = nowMs + 350L
                    continue
                }
                if (distance < 0.005) return blocked("No puedo girar sin salir del paso")
            }
            val aim = steer(floor, p, projection, goal, probing, margin)
                ?: return blocked("La trayectoria ya no está libre")

            if (probing && run.probeOrigin == null) {
                if (world.classify(p) != CellKnowledge.MEASURED || distance > MAX_PROBE_M + 1e-8) {
                    return blocked("No estoy en el borde comprobado")
                }
                run.probeOrigin = p
                run.probeStartedAt = nowMs
            }
            if (distance < run.closest - 0.012) {
                run.closest = distance
                run.lastProgress = nowMs
            }
            if (nowMs - run.lastProgress >= 1_500L) {
                return failedAttempt(run, p, "No detecté avance. Revisá el piso y la conexión")
            }
            if (distance - run.closest > 0.07) return blocked("El robot se aleja del destino")
            val angle = atan2(aim.x - p.x, aim.y - p.y)
            val heading = if (angle < 0.0) angle + 2 * PI else angle
            val cap = if (probing) 0.34 else 0.68
            val speed = min(cap, 0.19 + min(distance, 2 * p.distance(aim)) * 2.0)
            run.sent = Motion(heading, speed)
            val reason = when {
                probing -> "Comprobando el paso elegido"
                route.probeLast -> "Yendo al borde por piso conocido"
                else -> "Siguiendo la ruta comprobada"
            }
            return NavOutput(run.sent, NavStatus.RUNNING, reason)
        }
    }

    private fun failedAttempt(run: Run, p: Point, reason: String): NavOutput {
        val toward = run.route.points[run.index]
        if (toward.distance(p) > 0.001) {
            if (failures.size == 16) failures.removeFirst()
            failures.addLast(Pocket(p, toward, run.route.epoch))
        }
        return blocked(reason)
    }

    private fun blocked(reason: String): NavOutput {
        stop()
        return NavOutput(Motion.STOP, NavStatus.BLOCKED, reason)
    }

    private companion object {
        const val STALE_MS = 500L
        fun Pose.trustworthy() =
            point.valid() && headingRad.isFinite() && uncertaintyM in 0.0..0.12

        // Account for growing uncertainty, not a second robot radius.
        fun Pose.marginM() = (uncertaintyM - 0.01).coerceAtLeast(0.0)

        /**
         * A centimetre of locator quantization can invalidate a long chord
         * from the current pose to a bend. Rejoin the approved centreline
         * locally. Both parts must still pass the full clearance tests.
         * Probes never detour: the entire remaining ray must stay admissible.
         */
        fun steer(world: World, p: Point, foot: Point, goal: Point, probing: Boolean, margin: Double): Point? {
            if (probing) return goal.takeIf { clearLine(world, p, goal, true, margin) }
            if (!clearLine(world, foot, goal, false, margin)) return null
            val remaining = foot.distance(goal)
            var lead = min(0.15, remaining)
            do {
                val aim = if (lead == remaining) goal else {
                    val t = lead / remaining
                    Point(foot.x + t * (goal.x - foot.x), foot.y + t * (goal.y - foot.y))
                }
                if (clearLine(world, p, aim, false, margin)) return aim
                // The grid edge may lie between the rounded locator and
                // the true centre. Try a steering point just across that
                // edge, checking the connector back to the line as well.
                if (remaining > 1e-6) {
                    for (offset in OFFSETS) {
                        val q = Point(
                            aim.x + offset * (goal.y - foot.y) / remaining,
                            aim.y - offset * (goal.x - foot.x) / remaining,
                        )
                        if (world is ApprovedFloor.Current && !world.approved(q)) continue
                        if (clearLine(world, p, q, false, margin) &&
                            clearLine(world, q, aim, false, margin)) return q
                    }
                }
                lead *= 0.5
            } while (lead >= CELL_M / 4)
            return foot.takeIf { p.distance(it) >= 0.01 && clearLine(world, p, it, false, margin) }
        }

        val OFFSETS = doubleArrayOf(-0.005, 0.005, -0.010, 0.010, -0.015, 0.015, -0.020, 0.020)

        fun offset(p: Point, start: Point, end: Point) = p.distance(project(p, start, end))

        fun project(p: Point, start: Point, end: Point): Point {
            val x = end.x - start.x
            val y = end.y - start.y
            val length2 = x * x + y * y
            if (length2 < 1e-12) return start
            val t = (((p.x - start.x) * x + (p.y - start.y) * y) / length2).coerceIn(0.0, 1.0)
            return Point(start.x + t * x, start.y + t * y)
        }
    }
}
