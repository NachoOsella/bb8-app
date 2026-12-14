package app.bb8.rewrite.ui

import android.graphics.Paint
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.*
import androidx.compose.foundation.layout.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.geometry.isSpecified
import androidx.compose.ui.graphics.*
import androidx.compose.ui.graphics.drawscope.*
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import app.bb8.rewrite.core.*
import kotlin.math.ceil
import kotlin.math.floor
import kotlin.math.roundToInt

internal val FloorInk = Color(0xFF50AAA9)
private val GridInk = Color(0xFF244B51)

internal fun MapView.spokenSummary(): String {
    fun Int.items(one: String, many: String) = "$this " + if (this == 1) one else many
    return "Mapa de la habitación. " + contacts.size.items("contacto", "contactos") + ", " +
        hypotheses.size.items("posible pared", "posibles paredes") + ", " +
        noGo.size.items("zona excluida", "zonas excluidas") + "."
}

@Composable
internal fun RoomPlot(
    modifier: Modifier, camera: PlotCamera, map: MapView, pose: Pose?, plan: Plan?,
    generation: Long, intent: String, centerAction: String?, pick: (Point) -> Unit,
    topRecenter: Boolean = false, pickKey: Any? = null,
) {
    var extent by remember { mutableStateOf(IntSize.Zero) }
    val density = LocalDensity.current.density
    val latestPick by rememberUpdatedState(pick)
    LaunchedEffect(extent, pose?.epoch) {
        camera.prepare(extent, pose?.epoch, map, pose?.point)
    }
    // A set of cell centres, NOT a trajectory. Cache one batch per floor revision.
    val floor = remember(map.visited) {
        FloatArray(map.visited.size * 2).also { buffer ->
            map.visited.forEachIndexed { i, p ->
                buffer[2 * i] = p.x.toFloat()
                buffer[2 * i + 1] = -p.y.toFloat()
            }
        }
    }
    val brush = remember {
        Paint().apply {
            color = FloorInk.toArgb()
            strokeWidth = .025f
            strokeCap = Paint.Cap.SQUARE
        }
    }
    Box(modifier.clipToBounds().drawWithCache {
        val scan = Brush.verticalGradient(listOf(Color(0xFF12313A), Phosphor, Color(0xFF0B2028)))
        onDrawBehind { drawRect(scan) }
    }) {
        Canvas(
            Modifier.fillMaxSize().onSizeChanged { extent = it }
                .semantics {
                    contentDescription = map.spokenSummary() + " " + intent
                    // These operate the *view*, never the robot. Selecting its centre goes
                    // through exactly the same guarded preview/edit path as a sighted tap.
                    if (extent.width > 0 && extent.height > 0) {
                        val view = camera.view
                        val ppm = (extent.width / view.spanM).toFloat()
                        val step = gridStep(ppm / density)
                        val pivot = Offset(extent.width / 2f, extent.height / 2f)
                        fun shift(text: String, x: Int = 0, y: Int = 0, zoom: Float = 1f) =
                            CustomAccessibilityAction(text) {
                                camera.view = camera.view.gesture(extent, pivot, Offset(-x * step * ppm, y * step * ppm), zoom)
                                true
                            }
                        stateDescription = "Centro: " + coordinates(view.center) +
                            ". Paso de ${(step * 100).roundToInt()} centímetros."
                        customActions = buildList {
                            if (centerAction != null) add(CustomAccessibilityAction(centerAction) {
                                latestPick(camera.view.center)
                                true
                            })
                            add(shift("Mover el centro hacia adelante", y = 1))
                            add(shift("Mover el centro hacia atrás", y = -1))
                            add(shift("Mover el centro a la izquierda", x = -1))
                            add(shift("Mover el centro a la derecha", x = 1))
                            add(shift("Acercar el mapa", zoom = 2f))
                            add(shift("Alejar el mapa", zoom = .5f))
                        }
                    }
                }
                .pointerInput(camera, generation, centerAction, pickKey) {
                    awaitEachGesture {
                        val down = awaitFirstDown()
                        down.consume()
                        var transform = false
                        while (true) {
                            val event = awaitPointerEvent()
                            val first = event.changes.firstOrNull { it.id == down.id }
                            if (event.changes.any { it.isConsumed }) break
                            if (event.changes.size > 1 || first == null ||
                                (first.position - down.position).getDistance() > viewConfiguration.touchSlop
                            ) transform = true
                            if (event.changes.none { it.pressed }) {
                                if (!transform && first != null && size.width > 0 && centerAction != null) {
                                    first.consume()
                                    latestPick(camera.view.world(first.position, size))
                                }
                                break
                            }
                            if (transform) {
                                val pivot = event.calculateCentroid(useCurrent = false)
                                if (pivot.isSpecified) {
                                    camera.view = camera.view.gesture(size, pivot, event.calculatePan(), event.calculateZoom())
                                }
                                event.changes.forEach { it.consume() }
                            }
                        }
                    }
                },
        ) {
            val view = camera.view
            val ppm = (size.width / view.spanM).toFloat()
            val origin = center + Offset(-view.center.x.toFloat(), view.center.y.toFloat()) * ppm
            fun screen(p: Point) = origin + Offset(p.x.toFloat(), -p.y.toFloat()) * ppm
            drawRect(Ice.copy(alpha = .03f), topLeft = Offset(0f, size.height * .54f), size = Size(size.width, 2.dp.toPx()))
            grid(origin, ppm)
            if (floor.isNotEmpty()) {
                val canvas = drawContext.canvas.nativeCanvas
                val save = canvas.save()
                canvas.translate(origin.x, origin.y)
                canvas.scale(ppm, ppm)
                canvas.drawPoints(floor, brush)
                canvas.restoreToCount(save)
            }
            for (zone in map.noGo) {
                val point = screen(zone.center)
                val radius = zone.radiusM.toFloat() * ppm
                drawCircle(Coral.copy(alpha = .16f), radius, point)
                drawCircle(Coral, radius, point, style = Stroke(1.5.dp.toPx()))
                for (i in -2..2) {
                    // Hatching makes exclusions distinguishable without red color.
                    val shift = i * radius * .25f
                    val edge = Offset(radius, radius) * (.68f - kotlin.math.abs(i) * .12f)
                    val at = point + Offset(shift, -shift)
                    drawLine(Coral.copy(alpha = .7f), at - edge, at + edge, 1.dp.toPx())
                }
            }
            if (map.hypotheses.isNotEmpty()) {
                val dash = PathEffect.dashPathEffect(floatArrayOf(5.dp.toPx(), 4.dp.toPx()))
                for (edge in map.hypotheses) {
                    drawLine(Amber, screen(edge.a), screen(edge.b), 2.dp.toPx(), pathEffect = dash)
                }
            }
            for (contact in map.contacts) {
                val point = screen(contact)
                drawCircle(Hull, 4.4.dp.toPx(), point)
                drawCircle(Coral, 3.25.dp.toPx(), point)
            }
            if (map.visited.isNotEmpty() || pose != null) homeBeacon(origin)
            if (plan != null) preview(plan, ::screen)
            if (pose != null) {
                droid(screen(pose.point), pose.headingRad, pose.uncertaintyM.toFloat() * ppm)
            }
        }
        Scale(camera.view, extent, Modifier.align(Alignment.BottomStart).padding(8.dp))
        Punch(
            Mark.CENTER, "Centrar todo el mapa", Ice,
            Modifier.align(if (topRecenter) Alignment.TopEnd else Alignment.BottomEnd).padding(7.dp),
        ) { camera.view = ViewBounds.fit(map, pose?.point, extent) }
    }
}

private fun DrawScope.grid(origin: Offset, ppm: Float) {
    val spacing = gridStep(ppm / density) * ppm
    fun rail(axis: Float, max: Float, at: (Float) -> Offset, shift: Offset) {
        val left = floor(-axis / spacing).toInt()
        val right = ceil((max - axis) / spacing).toInt()
        for (tick in left..right) {
            val a = at(axis + tick * spacing)
            val axisZero = tick == 0
            drawLine(if (axisZero) Rail else GridInk, a, a + shift, if (axisZero) 1.5f else 1f)
            if (shift.x == 0f) {
                drawLine(KeyEdge.copy(alpha = .45f), a, a + Offset(0f, (if (axisZero) 11.dp else 4.dp).toPx()), 1f)
            } else {
                drawLine(KeyEdge.copy(alpha = .45f), a, a + Offset((if (axisZero) 11.dp else 4.dp).toPx(), 0f), 1f)
            }
        }
    }
    rail(origin.x, size.width, { Offset(it, 0f) }, Offset(0f, size.height))
    rail(origin.y, size.height, { Offset(0f, it) }, Offset(size.width, 0f))
}

// SI steps: keep the scale bar and the actual grid in agreement at every zoom.
internal fun gridStep(dpPerMeter: Float): Float = when {
    dpPerMeter >= 800f -> .05f
    dpPerMeter >= 400f -> .1f
    dpPerMeter >= 160f -> .25f
    dpPerMeter >= 80f -> .5f
    dpPerMeter >= 40f -> 1f
    dpPerMeter >= 20f -> 2f
    else -> 5f
}

@Composable
private fun Scale(view: ViewBounds, extent: IntSize, modifier: Modifier) {
    if (extent.width < 1) return
    val resolution = (extent.width / view.spanM).toFloat() / LocalDensity.current.density
    val step = gridStep(resolution)
    Row(
        modifier.background(Hull.copy(alpha = .9f)).padding(horizontal = 6.dp, vertical = 3.dp),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(5.dp),
    ) {
        Canvas(Modifier.width((resolution * step).dp).height(7.dp)) {
            drawLine(White, Offset(0f, center.y), Offset(size.width, center.y), 1.dp.toPx())
            drawLine(White, Offset.Zero, Offset(0f, size.height), 2.dp.toPx())
            drawLine(White, Offset(size.width, 0f), Offset(size.width, size.height), 2.dp.toPx())
        }
        InstrumentLabel(if (step < 1f) (100 * step).roundToInt().toString() + " cm" else step.toInt().toString() + " m", color = White)
    }
}

internal fun DrawScope.homeBeacon(point: Offset) {
    val r = 6.dp.toPx()
    val rect = Size(2 * r, 2 * r)
    val top = point - Offset(r, r)
    rotate(45f, point) {
        drawRect(Hull, top, rect)
        drawRect(White, top, rect, style = Stroke(1.5.dp.toPx()))
    }
}

private fun DrawScope.preview(plan: Plan, screen: (Point) -> Offset) {
    val path = plan.waypoints
    val stroke = 2.5.dp.toPx()
    if (plan.allowed && path.size > 1) {
        for (i in 1..path.lastIndex) {
            val previous = screen(path[i - 1])
            val next = screen(path[i])
            val probe = plan.probeLast && i == path.lastIndex
            drawLine(Hull, previous, next, stroke * 1.9f, StrokeCap.Round)
            drawLine(
                if (probe) Copper else Ice, previous, next, stroke, StrokeCap.Round,
                pathEffect = if (probe) PathEffect.dashPathEffect(floatArrayOf(7.dp.toPx(), 3.dp.toPx())) else null,
            )
        }
        if (path.last() != plan.order.target) {
            drawCircle(Hull, 5.dp.toPx(), screen(path.last()))
            drawCircle(Copper, 3.5.dp.toPx(), screen(path.last()))
        }
    }
    for (stop in plan.order.via) {
        val via = screen(stop)
        drawCircle(Hull, 6.dp.toPx(), via)
        drawCircle(Ice, 5.dp.toPx(), via, style = Stroke(2.dp.toPx()))
    }
    val target = screen(plan.order.target)
    val tint = if (plan.allowed) White else Coral
    val r = 9.dp.toPx()
    drawCircle(Hull, r, target, style = Stroke(4.dp.toPx()))
    drawCircle(tint, r, target, style = Stroke(2.dp.toPx()))
    if (!plan.allowed) {
        val offset = r * .43f
        drawCircle(Hull, r * .82f, target)
        for (sign in listOf(-1, 1)) {
            val arm = Offset(sign * offset, offset)
            drawLine(Coral, target - arm, target + arm, 2.dp.toPx(), StrokeCap.Round)
        }
        return
    }
    repeat(4) { i ->
        rotate(90f * i, target) {
            drawLine(tint, target + Offset(0f, .7f * r), target + Offset(0f, 1.6f * r), 2.dp.toPx())
        }
    }
}

internal fun DrawScope.droid(at: Offset, heading: Double, uncertainty: Float) {
    val r = 10.dp.toPx()
    if (uncertainty > r) {
        drawCircle(Ice.copy(alpha = .1f), uncertainty, at)
        drawCircle(Ice.copy(alpha = .55f), uncertainty, at, style = Stroke(1.dp.toPx()))
    }
    rotate(Math.toDegrees(heading).toFloat(), at) {
        val nose = Path().apply {
            moveTo(at.x, at.y - 2.1f * r)
            lineTo(at.x + .9f * r, at.y - .85f * r)
            lineTo(at.x - .9f * r, at.y - .85f * r)
            close()
        }
        drawPath(nose, Hull, style = Stroke(2.dp.toPx()))
        drawPath(nose, White)
    }
    drawCircle(Hull, r * 1.18f, at)
    drawCircle(White, r, at)
    drawCircle(Copper, r * .79f, at)
    drawCircle(Hull, r * .46f, at)
    drawCircle(White, r * .18f, at)
}
