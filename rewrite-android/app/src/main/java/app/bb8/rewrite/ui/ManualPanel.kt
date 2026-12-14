package app.bb8.rewrite.ui

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.layout.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.rotate
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.*
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.bb8.rewrite.UiActions
import app.bb8.rewrite.UiState
import kotlinx.coroutines.delay

/** One physical finger owns the stick. A cancelled lease cannot be revived by a MOVE. */
internal class StickLease {
    private var id = 0L
    var vector: Offset? by mutableStateOf(null)
        private set

    fun acquire(): Long {
        cancel()
        return id
    }

    fun update(lease: Long, value: Offset): Boolean {
        if (lease != id) return false
        val magnitude = value.getDistance()
        if (!magnitude.isFinite() || magnitude < .1f) return false
        vector = value / magnitude.coerceAtLeast(1f)
        return true
    }

    fun cancel(lease: Long = id): Boolean {
        if (lease != id) return false
        ++id
        val held = vector != null
        vector = null
        return held
    }
}

@Composable
internal fun ManualPanel(state: UiState, actions: UiActions, stick: StickLease, manual: Boolean) {
    val enabled = manual && state.connected && state.motionReady && !state.batteryLow && state.pose != null
    val held by remember(stick) { derivedStateOf { stick.vector != null } }
    // A discarded route's description is not live drive feedback.
    val entryNotice = remember { state.message }

    // Reserve exactly the same space for the released and pressed legends. If either
    // changes the pad's centre between events a stationary finger would steer the droid.
    BoxWithConstraints(Modifier.fillMaxSize().padding(horizontal = 12.dp)) {
        val line = with(LocalDensity.current) { 20.sp.toDp() }
        val compact = maxHeight < 230.dp + line * 8
        val large = LocalDensity.current.fontScale > 1.25f
        val showDetail = !compact && !large
        val message = when {
            state.batteryLow -> "Cargá el BB-8 antes de manejar."
            !manual -> "Mando en pausa"
            !enabled -> "Mando bloqueado. Revisá Sistemas."
            held -> "Soltá para frenar."
            compact || large -> "Arrastrá y soltá para frenar."
            else -> "Arrastrá desde el centro. Soltá para frenar."
        }
        Column(
            Modifier.fillMaxSize(), horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            if (showDetail) {
                PanelStripe(Modifier.fillMaxWidth())
                StatusLamp("MANDO DIRECTO", enabled, Modifier.align(Alignment.Start))
            }
            Box(Modifier.height(line * 2 + 6.dp), contentAlignment = Alignment.Center) {
                Readout(message, color = if (enabled) White else Amber, lines = 2)
            }
            Box(
                Modifier.fillMaxWidth().weight(1f).clip(KeyShape).background(ConsoleFace),
                contentAlignment = Alignment.Center,
            ) {
                CircuitEtching(Modifier.fillMaxSize(), tint = Rail.copy(alpha = .8f))
                DriveStick(stick, enabled, state.stopGeneration, actions)
            }
            if (!compact) {
                val pose = state.originPose
                Box(Modifier.fillMaxWidth().height(line + 8.dp), contentAlignment = Alignment.Center) {
                    if (pose == null) {
                        InstrumentLabel("SIN ORIGEN", color = Amber)
                    } else {
                        InstrumentLabel(
                            coordinates(pose.point), color = if (enabled) Ice else Mist, cap = 1,
                        )
                    }
                }
                if (showDetail) {
                    Readout("PS4: palanca izquierda · ○ STOP", color = Mist, lines = 2)
                }
            }
            Readout("En manual no evita obstáculos.", Modifier.padding(vertical = 6.dp), Amber, lines = 2)
            if (!compact) {
                Box(
                    Modifier.fillMaxWidth().height(line * 2 + 12.dp).background(Bay).padding(horizontal = 10.dp),
                    contentAlignment = Alignment.CenterStart,
                ) {
                    val notice = when {
                        !enabled -> state.message
                        held -> "Soltá para frenar o tocá STOP con otro dedo."
                        state.message != entryNotice -> state.message
                        state.demo -> "Simulador. El BB-8 real no se mueve."
                        else -> "Mantené el BB-8 a la vista y lejos de escalones."
                    }
                    Readout(notice, color = if (notice == "STOP") Coral else Mist, lines = 2)
                }
            }
        }
    }
}

@Composable
internal fun DriveStick(
    stick: StickLease, enabled: Boolean, generation: Long, actions: UiActions,
    modifier: Modifier = Modifier, diameter: Dp = 328.dp,
) {
    val held by remember(stick) { derivedStateOf { stick.vector != null } }
    DisposableEffect(generation, enabled, actions) {
        onDispose { if (stick.cancel()) actions.manual(0f, 0f, generation) }
    }
    LaunchedEffect(held, enabled, generation, actions) {
        if (enabled && held) {
            while (stick.vector != null) {
                delay(90)
                val current = stick.vector ?: break
                actions.manual(current.x, -current.y, generation)
            }
        }
    }
    Canvas(
        modifier.sizeIn(maxWidth = diameter, maxHeight = diameter).aspectRatio(1f)
            .semantics {
                contentDescription = "Mando manual. Arrastrá desde el centro. Soltá para frenar."
                stateDescription = if (enabled) "Disponible" else "Bloqueado"
                if (!enabled) disabled()
            }
            .pointerInput(stick, actions, enabled, generation) {
                if (!enabled) return@pointerInput
                awaitEachGesture {
                    val down = awaitFirstDown()
                    val half = Offset(size.width / 2f, size.height / 2f)
                    val reach = minOf(half.x, half.y) * .72f
                    if (reach <= 0 || (down.position - half).getDistance() > reach * .52f) {
                        return@awaitEachGesture
                    }
                    down.consume()
                    val lease = stick.acquire()
                    try {
                        while (true) {
                            // Neither a second finger nor a new pointer id takes over.
                            val change = awaitPointerEvent().changes.singleOrNull() ?: break
                            val p = change.position
                            if (!change.pressed || change.id != down.id || change.isConsumed ||
                                p.x < 0f || p.x >= size.width || p.y < 0f || p.y >= size.height
                            ) break
                            change.consume()
                            val next = (p - half) / reach
                            if (stick.vector == null && (next.getDistance() < .1f ||
                                (p - down.position).getDistance() < viewConfiguration.touchSlop)
                            ) continue
                            if (!stick.update(lease, next)) break
                            stick.vector?.let {
                                actions.manual(it.x, -it.y, generation, change.uptimeMillis)
                            }
                        }
                    } finally {
                        // Release immediately, including pointer cancellation and view disposal.
                        if (stick.cancel(lease)) actions.manual(0f, 0f, generation)
                    }
                }
            },
    ) {
        val radius = size.minDimension * .465f
        val accent = if (enabled) Copper else Rail
        val knob = center + (stick.vector ?: Offset.Zero) * (size.minDimension * .36f)
        drawCircle(Hull, radius * 1.04f)
        drawCircle(KeyEdge, radius * 1.01f, style = Stroke(1.dp.toPx()))
        drawCircle(Brush.radialGradient(listOf(Steel, Bay), center, radius), radius)
        drawCircle(Rail, radius * .985f, style = Stroke(1.dp.toPx()))
        drawCircle(White.copy(alpha = .27f), radius * .58f, style = Stroke(1.dp.toPx()))
        repeat(8) { i ->
            drawArc(
                if (i % 2 == 0 && enabled) Oxide else Rail, 45f * i + 4, 37f, false,
                topLeft = center - Offset(radius * .95f, radius * .95f),
                size = Size(radius * 1.9f, radius * 1.9f),
                style = Stroke((if (i % 2 == 0) 1.5.dp else 1.dp).toPx()),
            )
        }
        // The forward bearing stays fixed while the grip follows the finger.
        val arrow = center - Offset(0f, radius * .73f)
        val flank = Offset(radius * .062f, radius * .069f)
        val arrowColor = if (enabled) Ice else Dim
        drawLine(arrowColor, arrow, arrow + flank, 2.dp.toPx(), cap = StrokeCap.Round)
        drawLine(arrowColor, arrow, arrow + flank.copy(x = -flank.x), 2.dp.toPx(), cap = StrokeCap.Round)
        repeat(48) { i ->
            rotate(7.5f * i) {
                val long = i % 12 == 0
                drawLine(
                    if (long) Ice else Rail,
                    center - Offset(0f, radius * .95f),
                    center - Offset(0f, radius * if (long) .79f else .90f),
                    (if (long) 3.dp else 1.dp).toPx(),
                )
            }
        }
        if (stick.vector != null) {
            drawLine(Ice, center, knob, 3.dp.toPx(), cap = StrokeCap.Round)
            drawCircle(Ice, 4.dp.toPx(), center)
        }
        val grip = radius * .285f
        drawCircle(Hull, grip * 1.19f, knob + Offset(0f, 2.dp.toPx()))
        drawCircle(if (enabled) White else KeyEdge, grip * 1.14f, knob)
        repeat(4) { i ->
            drawArc(
                accent, 90f * i + 8, 74f, true, topLeft = knob - Offset(grip, grip),
                size = Size(grip * 2f, grip * 2f),
            )
        }
        drawCircle(Hull, grip * .65f, knob)
        drawCircle(Brush.radialGradient(listOf(Steel, Hull), knob, grip), grip * .53f, knob)
        drawCircle(if (held) Ice else accent, grip * .24f, knob)
        drawCircle(White, grip * .063f, knob - Offset(grip * .075f, grip * .07f))
    }
}
