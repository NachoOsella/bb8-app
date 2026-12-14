package app.bb8.rewrite.ui

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.bb8.rewrite.R
import app.bb8.rewrite.UiActions
import app.bb8.rewrite.UiState
import app.bb8.rewrite.core.OrderKind
import app.bb8.rewrite.core.Point

private enum class Tool { PICK, VIA, EXCLUDE, ERASE }

@Composable
internal fun MapPanel(state: UiState, actions: UiActions, camera: PlotCamera, openSetup: () -> Unit) {
    var selected by remember(state.home) { mutableStateOf(Tool.PICK) }
    val anchored = state.home != null
    val plan = state.plan
    val tool = when {
        state.busy -> Tool.PICK
        selected == Tool.VIA && plan == null -> Tool.PICK
        selected == Tool.ERASE && state.map.noGo.isEmpty() -> Tool.EXCLUDE
        else -> selected
    }
    LaunchedEffect(tool, selected) { if (tool != selected) selected = tool }
    val zones = tool == Tool.EXCLUDE || tool == Tool.ERASE
    val explore = state.orderKind == OrderKind.EXPLORE
    val ready = state.motionReady && !state.batteryLow
    fun mode(kind: OrderKind) {
        selected = Tool.PICK
        if (kind != state.orderKind) actions.setOrderKind(kind)
    }
    // Make the selected tool an explicit key: Compose can reuse a local ::pick
    // reference when only a captured local changes. A zone edit must never become
    // a destination preview (or vice versa) after a mode change.
    val acceptsTap = anchored && !state.busy
    val pick: (Point) -> Unit = remember(tool, acceptsTap, state.home, actions) {
        { point ->
            if (acceptsTap) when (tool) {
                Tool.PICK -> actions.target(point)
                Tool.VIA -> {
                    selected = Tool.PICK
                    actions.addVia(point)
                }
                Tool.EXCLUDE -> actions.noGo(point)
                Tool.ERASE -> actions.clearNoGo(point)
            }
        }
    }
    val instruction = when {
        !anchored && state.map.visited.isNotEmpty() -> "Vista previa. Alineá el BB-8 en la marca original."
        !anchored -> "Marcá un punto de partida y una flecha en el piso."
        state.busy -> state.message
        tool == Tool.EXCLUDE -> "Tocá para excluir 16 cm de radio. Solo afecta las rutas."
        tool == Tool.ERASE -> "Tocá la zona roja que querés quitar."
        tool == Tool.VIA -> "Tocá el piso recorrido para sumar una parada."
        !ready -> if (state.batteryLow) "Batería baja. Cargá el BB-8." else "Manejo en pausa. Revisá los datos en Sistemas."
        plan != null -> state.message
        explore -> "Tocá un borde. Revisá el tramo antes de iniciar."
        else -> "Tocá el piso recorrido para elegir un destino."
    }

    BoxWithConstraints(Modifier.fillMaxSize()) {
        val large = LocalDensity.current.fontScale > 1.25f
        val narrow = maxWidth < 360.dp
        val compact = maxHeight < 385.dp || large && maxHeight < 515.dp
        val inset = 12.dp
        Column(Modifier.fillMaxSize()) {
            if (anchored) {
                Row(
                    Modifier.fillMaxWidth().selectableGroup(),
                ) {
                    ModeKey("Explorar", Modifier.weight(1.22f), !zones && explore, !state.busy) {
                        mode(OrderKind.EXPLORE)
                    }
                    ModeKey("Ir a", Modifier.weight(.78f), !zones && !explore, !state.busy) {
                        mode(OrderKind.GOTO)
                    }
                    ModeKey("Zonas", Modifier.weight(1f), zones, !state.busy) {
                        selected = Tool.EXCLUDE
                    }
                }
            }

            Box(Modifier.weight(1f).fillMaxWidth()) {
                RoomPlot(
                    Modifier.fillMaxSize(), camera, state.map, state.originPose,
                    plan.takeUnless { zones }, state.stopGeneration, instruction,
                    centerAction = when {
                        !anchored || state.busy -> null
                        tool == Tool.EXCLUDE -> "Excluir zona en el centro"
                        tool == Tool.ERASE -> "Quitar zona en el centro"
                        tool == Tool.VIA -> "Sumar parada en el centro"
                        else -> "Previsualizar viaje al centro"
                    },
                    pick = pick,
                )
                if (!anchored && state.map.visited.isEmpty()) {
                    Column(
                        Modifier.align(Alignment.Center).clip(KeyShape).background(Hull).padding(14.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                    ) {
                        Image(painterResource(R.drawable.ic_droid), null, Modifier.size(if (compact) 54.dp else 94.dp))
                        InstrumentLabel("SIN ORIGEN", color = Amber)
                    }
                }
                if (anchored && (state.busy || !ready || zones || plan != null)) {
                    val (label, tone) = when {
                        state.busy -> "EN RUTA" to Ice
                        !ready -> "EN PAUSA" to Amber
                        zones -> "ZONAS: ${state.map.noGo.size}" to if (state.map.noGo.isEmpty()) Mist else Coral
                        plan?.allowed != true -> "SIN PASO" to Coral
                        plan.probeLast -> "TRAMO DE PRUEBA" to Amber
                        else -> "VISTA PREVIA" to Ice
                    }
                    InstrumentLabel(
                        label, Modifier.align(Alignment.TopStart).padding(8.dp).background(Hull).padding(6.dp),
                        tone,
                    )
                } else if (anchored && !zones && plan == null && (state.stopGeneration > 0 || !state.demo) &&
                    !(state.demo && state.diagnostics.isEmpty() && (large || narrow))
                ) {
                    // A new status must not resize or recenter the touch surface under the user's finger.
                    InstrumentLabel(
                        state.message, Modifier.align(Alignment.TopStart).padding(8.dp)
                            .background(Hull.copy(alpha = .92f)).padding(6.dp),
                        color = if (state.message == "STOP") Coral else Mist, cap = if (compact) 1 else 2,
                    )
                }
            }

            Column(Modifier.fillMaxWidth().padding(horizontal = inset)) {
                if (!compact && !large && anchored) Legend()
                val lines = if (large) 3 else 2
                // Let Android measure glyphs at the user's actual text scale. At 180%
                // a hard-coded dp height can fit only one line instead of two.
                val reserved = with(LocalDensity.current) { 20.sp.toDp() } * lines
                Box(
                    Modifier.fillMaxWidth().heightIn(min = reserved + if (compact) 6.dp else 14.dp)
                        .semantics { if (!state.busy) liveRegion = LiveRegionMode.Polite },
                    contentAlignment = Alignment.CenterStart,
                ) {
                    Readout(
                        instruction, lines = lines, minLines = if (large) lines else 1,
                        color = when {
                            !anchored -> White
                            state.busy || tool == Tool.VIA -> Ice
                            !zones && plan?.allowed == false -> Coral
                            zones || plan?.probeLast == true || !ready -> Amber
                            else -> White
                        },
                    )
                }
                when {
                    !anchored -> Control("Preparar origen", Modifier.fillMaxWidth(), primary = true, icon = Mark.HOME, onClick = openSetup)
                    zones -> Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        Control("Excluir", Modifier.weight(1f), selected = tool == Tool.EXCLUDE, icon = if (large) null else Mark.BLOCK) {
                            selected = Tool.EXCLUDE
                        }
                        Control(
                            "Quitar", Modifier.weight(1f), selected = tool == Tool.ERASE,
                            enabled = state.map.noGo.isNotEmpty(), icon = if (large) null else Mark.CLOSE,
                        ) { selected = Tool.ERASE }
                    }
                    else -> RouteControls(
                        state, actions, tool == Tool.VIA, openSetup,
                        onVia = { selected = if (tool == Tool.VIA) Tool.PICK else Tool.VIA },
                        onHome = {
                            selected = Tool.PICK
                            actions.setOrderKind(OrderKind.GOTO)
                            state.home?.let(actions::target)
                        },
                    )
                }
            }
        }
    }
}

@Composable
private fun ModeKey(label: String, modifier: Modifier, current: Boolean, enabled: Boolean, select: () -> Unit) {
    val color = when {
        !enabled -> Dim
        current -> Ice
        else -> Mist
    }
    Box(
        modifier.heightIn(min = 48.dp)
            .background(if (current) Bay else Hull)
            .drawBehind {
                if (current) {
                    val y = size.height - 1.25.dp.toPx()
                    drawLine(color, Offset(0f, y), Offset(size.width, y), 2.5.dp.toPx())
                }
            }
            .selectable(selected = current, enabled = enabled, role = Role.Tab, onClick = select),
        contentAlignment = Alignment.Center,
    ) {
        Text(label, fontSize = if (LocalDensity.current.fontScale > 1.5f) 13.sp else 15.sp,
            color = color, fontWeight = if (current) FontWeight.Bold else FontWeight.Medium)
    }
}

@Composable
private fun RouteControls(
    state: UiState, actions: UiActions, adding: Boolean,
    setup: () -> Unit, onVia: () -> Unit, onHome: () -> Unit,
) {
    val plan = state.plan
    val count = plan?.order?.via?.size ?: 0
    val safe = !state.busy && !state.batteryLow && state.motionReady && state.autonomyEnabled
    val large = LocalDensity.current.fontScale > 1.25f
    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
        if (count == 0) {
            Punch(Mark.HOME, "Previsualizar regreso al origen", enabled = !state.busy, onClick = onHome)
        } else {
            Punch(Mark.CLOSE, "Quitar todas las paradas", tint = Amber, enabled = !state.busy) {
                actions.setOrderKind(state.orderKind)
            }
        }
        Control(
            if (adding) "Cancelar" else if (count > 0) "Parada $count" else "Parada",
            Modifier.weight(1f), selected = adding, icon = if (large) null else Mark.VIA,
            enabled = !state.busy && plan != null && count < 4,
            onClick = onVia,
        )
        if (safe || state.busy) {
            val startable = safe && plan?.allowed == true && !adding
            Control(
                if (state.busy) "En ruta" else "Iniciar", Modifier.weight(1f), primary = startable,
                enabled = startable, icon = if (large) null else Mark.PLAY, onClick = actions::start,
            )
        } else {
            Control("Preparar", Modifier.weight(1f), primary = true, onClick = setup)
        }
    }
}

@Composable
private fun Legend() {
    Row(
        Modifier.fillMaxWidth().padding(top = 9.dp),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween,
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Spacer(Modifier.size(10.dp).background(FloorInk))
            InstrumentLabel("Piso", Modifier.padding(start = 4.dp), cap = 1)
        }
        Row(verticalAlignment = Alignment.CenterVertically) {
            Canvas(Modifier.size(10.dp)) { drawCircle(Coral, 4.dp.toPx()) }
            InstrumentLabel("Contacto", Modifier.padding(start = 4.dp), cap = 1)
        }
        Row(verticalAlignment = Alignment.CenterVertically) {
            Canvas(Modifier.width(18.dp).height(10.dp)) {
                repeat(2) {
                    val x = it * 10.dp.toPx()
                    drawLine(Amber, Offset(x, center.y), Offset(x + 7.dp.toPx(), center.y), 2.dp.toPx())
                }
            }
            InstrumentLabel("Pared probable", Modifier.padding(start = 4.dp), cap = 1)
        }
    }
}
