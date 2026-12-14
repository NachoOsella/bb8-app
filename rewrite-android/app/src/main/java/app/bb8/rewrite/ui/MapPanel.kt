package app.bb8.rewrite.ui

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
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
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.bb8.rewrite.R
import app.bb8.rewrite.UiActions
import app.bb8.rewrite.UiState
import app.bb8.rewrite.core.OrderKind
import app.bb8.rewrite.core.Point

internal enum class MapTool { PICK, VIA, EXCLUDE, ERASE }

internal data class MapInputs(val touchStick: Boolean, val pad: Boolean, val edit: Boolean)

/** A pending preview/zone tool and a running route are deliberately different input states. */
internal fun mapInputs(
    state: UiState, tool: MapTool, focus: Boolean, showStick: Boolean,
): MapInputs {
    val idlePick = tool == MapTool.PICK
    val listening = focus && state.home != null && state.motionReady && !state.batteryLow &&
        idlePick && (state.plan == null || state.busy) && state.dance == null
    val edit = focus && state.home != null && !state.busy && !state.manualMoving &&
        state.dance == null && !showStick
    return MapInputs(touchStick = listening && showStick, pad = listening, edit = edit)
}

@Composable
internal fun MapPanel(
    state: UiState, actions: UiActions, camera: PlotCamera, stick: StickLease, focus: Boolean, openSetup: () -> Unit,
) {
    var selected by remember(state.home) { mutableStateOf(MapTool.PICK) }
    var showStick by remember(state.home) { mutableStateOf(false) }
    val anchored = state.home != null
    val plan = state.plan
    val tool = when {
        state.busy -> MapTool.PICK
        selected == MapTool.VIA && plan == null -> MapTool.PICK
        selected == MapTool.ERASE && state.map.noGo.isEmpty() -> MapTool.EXCLUDE
        else -> selected
    }
    LaunchedEffect(tool, selected) { if (tool != selected) selected = tool }
    val zones = tool == MapTool.EXCLUDE || tool == MapTool.ERASE
    val explore = state.orderKind == OrderKind.EXPLORE
    val ready = state.motionReady && !state.batteryLow
    val input = mapInputs(state, tool, focus, showStick)

    fun suspendInput() {
        stick.cancel()
        actions.setManualMode(false)
        actions.setMapManualMode(false)
    }

    fun closeStick() {
        // The gamepad remains available on the map after closing the touch overlay.
        stick.cancel()
        actions.setManualMode(false)
        showStick = false
    }

    fun mode(kind: OrderKind) {
        if (showStick) closeStick()
        selected = MapTool.PICK
        if (kind != state.orderKind) actions.setOrderKind(kind)
    }

    DisposableEffect(input.touchStick, actions) {
        actions.setManualMode(input.touchStick)
        onDispose {
            stick.cancel()
            if (input.touchStick) actions.setManualMode(false)
        }
    }
    DisposableEffect(input.pad, actions) {
        actions.setMapManualMode(input.pad)
        onDispose { if (input.pad) actions.setMapManualMode(false) }
    }
    // Back closes the overlay first; it does not acknowledge a successful STOP test.
    BackHandler(enabled = showStick) { closeStick() }

    // Keep the selected tool explicit at the map-to-action boundary. Reusing a captured
    // callback after a mode change could otherwise turn a zone edit into a destination.
    val pick: (Point) -> Unit = remember(tool, input.edit, state.home, actions) {
        { point ->
            if (input.edit) {
                if (tool != MapTool.PICK) suspendInput()
                when (tool) {
                    MapTool.PICK -> actions.target(point)
                    MapTool.VIA -> {
                        selected = MapTool.PICK
                        actions.addVia(point)
                    }
                    MapTool.EXCLUDE -> actions.noGo(point)
                    MapTool.ERASE -> actions.clearNoGo(point)
                }
            }
        }
    }
    val instruction = when {
        !anchored && state.map.visited.isNotEmpty() -> "Mapa guardado. Alineá el BB-8 en la marca original."
        !anchored -> "Marcá el punto de partida y una flecha en el piso."
        showStick && state.busy -> "El primer movimiento de palanca cancela la ruta."
        showStick && plan != null -> "Descartá la ruta para recuperar ambos mandos."
        showStick && !ready -> "Mando en pausa. Revisá Sistemas."
        showStick && state.manualMoving -> "En manual no evita obstáculos. Soltá para frenar."
        showStick -> "Arrastrá desde el centro. Soltá para frenar."
        state.manualMoving -> "Manejo manual. No evita obstáculos."
        state.busy -> state.message
        tool == MapTool.EXCLUDE -> "Tocá para excluir un radio de 16 cm. Solo afecta las rutas."
        tool == MapTool.ERASE -> "Tocá la zona que querés quitar."
        tool == MapTool.VIA -> "Tocá el piso recorrido para sumar una parada."
        !ready -> if (state.batteryLow) "Batería baja. Cargá el BB-8." else "Manejo en pausa. Revisá Sistemas."
        plan != null -> state.message
        explore -> "Tocá un borde y revisá el tramo antes de iniciar."
        else -> "Elegí un destino en el piso recorrido."
    }

    BoxWithConstraints(Modifier.fillMaxSize()) {
        val large = LocalDensity.current.fontScale > 1.25f
        val compact = maxHeight < 425.dp || large && maxHeight < 550.dp
        val inset = 10.dp
        val roomForIcons = !large && maxWidth >= 376.dp
        val floatStick = showStick && maxHeight >= (if (large) 438.dp else 352.dp) && maxWidth >= 306.dp
        val stickDiameter = minOf((maxWidth - inset * 2) * .46f, maxHeight * .38f, 168.dp)
        Column(Modifier.fillMaxSize()) {
            if (anchored) {
                Row(
                    Modifier.fillMaxWidth().padding(horizontal = inset).padding(bottom = 5.dp).selectableGroup(),
                    horizontalArrangement = Arrangement.spacedBy(4.dp), verticalAlignment = Alignment.CenterVertically,
                ) {
                    ModeKey("Explorar", Modifier.weight(1.19f), !showStick && !zones && explore, !state.busy && !state.manualMoving) {
                        mode(OrderKind.EXPLORE)
                    }
                    ModeKey("Ir a", Modifier.weight(.77f), !showStick && !zones && !explore, !state.busy && !state.manualMoving) {
                        mode(OrderKind.GOTO)
                    }
                    ModeKey("Zonas", Modifier.weight(.91f), !showStick && zones, !state.busy && !state.manualMoving) {
                        suspendInput()
                        showStick = false
                        selected = MapTool.EXCLUDE
                    }
                    Control(
                        if (showStick) "Cerrar" else "Mando",
                        Modifier.weight(if (large) 1.05f else 1.25f), selected = showStick,
                        icon = if (!roomForIcons) null else if (showStick) Mark.CLOSE else Mark.STICK,
                        tint = Copper, compactLabel = true,
                    ) {
                        if (showStick) closeStick() else {
                            selected = MapTool.PICK
                            showStick = true
                        }
                    }
                }
            }

            BoxWithConstraints(
                Modifier.weight(1f).fillMaxWidth().padding(horizontal = inset).clip(KeyShape)
                    .background(Phosphor).border(1.dp, KeyEdge, KeyShape),
            ) {
                val roomHeight = maxHeight
                RoomPlot(
                    Modifier.fillMaxSize(), camera, state.map, state.originPose,
                    plan.takeUnless { zones }, state.stopGeneration, instruction,
                    centerAction = when {
                        !input.edit -> null
                        tool == MapTool.EXCLUDE -> "Excluir zona en el centro"
                        tool == MapTool.ERASE -> "Quitar zona en el centro"
                        tool == MapTool.VIA -> "Sumar parada en el centro"
                        else -> "Previsualizar viaje al centro"
                    },
                    pick = pick,
                    topRecenter = floatStick,
                    pickKey = tool,
                )
                CircuitEtching(Modifier.fillMaxSize(), tint = Ice.copy(alpha = .35f))
                if (!anchored && state.map.visited.isEmpty()) {
                    Column(
                        Modifier.align(Alignment.Center).clip(KeyShape).background(Hull).padding(12.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                    ) {
                        if (roomHeight > 158.dp) {
                            Image(painterResource(R.drawable.ic_droid), null, Modifier.size(if (compact) 54.dp else 82.dp))
                        }
                        InstrumentLabel("SIN ORIGEN", color = Amber)
                    }
                }
                if (anchored) {
                    val (label, tone) = when {
                        state.manualMoving -> "MANDO MANUAL" to Copper
                        state.busy -> "EN RUTA" to Ice
                        !ready -> "EN PAUSA" to Amber
                        zones -> "ZONAS: " + state.map.noGo.size to if (state.map.noGo.isEmpty()) Mist else Coral
                        plan != null && !plan.allowed -> "SIN PASO" to Coral
                        plan?.probeLast == true -> "TRAMO DE PRUEBA" to Amber
                        plan != null -> "VISTA PREVIA" to Ice
                        showStick -> "MANDO EN MAPA" to Copper
                        !state.demo && state.message == "STOP" -> "FRENO SOLICITADO" to Coral
                        else -> "CARTOGRAFÍA" to Ice
                    }
                    StatusLamp(
                        label, true, Modifier.align(Alignment.TopStart)
                            .padding(start = 8.dp, top = 9.dp, end = if (floatStick) 60.dp else 8.dp),
                        lampColor = tone,
                    )
                }
                if (floatStick) {
                    DriveStick(
                        stick, input.touchStick, state.stopGeneration, actions,
                        Modifier.align(Alignment.BottomEnd).padding(9.dp), stickDiameter,
                    )
                }
            }

            Column(Modifier.fillMaxWidth().padding(horizontal = inset)) {
                if (!compact && !large && anchored && !showStick) Legend()
                if (showStick && !floatStick) {
                    // At short-window or very large-text sizes, keep the same hit area
                    // immediately below the plot instead of obscuring its entire surface.
                    Row(Modifier.fillMaxWidth().height(116.dp).clip(KeyShape).background(Bay),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Column(Modifier.weight(1f).padding(start = 9.dp, end = 3.dp)) {
                            InstrumentLabel("MANDO", color = Copper)
                            Readout("Soltá para frenar.", color = White, lines = 2)
                        }
                        DriveStick(stick, input.touchStick, state.stopGeneration, actions,
                            Modifier.size(116.dp), diameter = 116.dp)
                    }
                }
                val lines = if (large && !showStick) 3 else 2
                val reserved = with(LocalDensity.current) { 19.sp.toDp() } * lines
                Box(
                    Modifier.fillMaxWidth().heightIn(min = reserved + if (compact) 4.dp else 8.dp)
                        .semantics { if (!state.busy && !state.manualMoving) liveRegion = LiveRegionMode.Polite },
                    contentAlignment = Alignment.CenterStart,
                ) {
                    Readout(
                        instruction, lines = lines,
                        color = when {
                            !anchored -> White
                            state.busy || tool == MapTool.VIA -> Ice
                            !zones && !showStick && plan?.allowed == false -> Coral
                            zones || plan?.probeLast == true || !ready -> Amber
                            else -> White
                        },
                    )
                }
                when {
                    !anchored -> Control("Preparar origen", Modifier.fillMaxWidth(), primary = true, icon = Mark.HOME, onClick = openSetup)
                    showStick -> {
                        if (plan != null && !state.busy) {
                            Control("Descartar ruta", Modifier.fillMaxWidth(), icon = Mark.CLOSE) { actions.pauseForPanel() }
                        } else {
                            InstrumentLabel("PS4: PALANCA IZQ. · ○ STOP",
                                Modifier.fillMaxWidth().padding(bottom = 6.dp), color = Mist, cap = 2)
                        }
                    }
                    zones -> Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        Control("Excluir", Modifier.weight(1f), selected = tool == MapTool.EXCLUDE, icon = if (large) null else Mark.BLOCK) {
                            selected = MapTool.EXCLUDE
                        }
                        Control(
                            "Quitar", Modifier.weight(1f), selected = tool == MapTool.ERASE,
                            enabled = state.map.noGo.isNotEmpty(), icon = if (large) null else Mark.CLOSE,
                        ) { selected = MapTool.ERASE }
                    }
                    else -> RouteControls(
                        state, actions, tool == MapTool.VIA, openSetup,
                        beforeAction = ::suspendInput,
                        onVia = { selected = if (tool == MapTool.VIA) MapTool.PICK else MapTool.VIA },
                        onHome = {
                            selected = MapTool.PICK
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
        modifier.heightIn(min = 48.dp).clip(KeyShape)
            .background(if (current) Steel else Bay)
            .drawBehind {
                if (current) {
                    val y = size.height - 2.dp.toPx()
                    drawLine(color, Offset(11.dp.toPx(), y), Offset(size.width - 5.dp.toPx(), y), 2.dp.toPx())
                }
            }
            .selectable(selected = current, enabled = enabled, role = Role.Tab, onClick = select),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            label, fontFamily = DisplayFont, fontSize = if (LocalDensity.current.fontScale > 1.5f) 13.sp else 16.sp,
            color = color, fontWeight = if (current) FontWeight.Bold else FontWeight.Medium, textAlign = TextAlign.Center,
        )
    }
}

@Composable
private fun RouteControls(
    state: UiState, actions: UiActions, adding: Boolean,
    setup: () -> Unit, beforeAction: () -> Unit, onVia: () -> Unit, onHome: () -> Unit,
) {
    val plan = state.plan
    val count = plan?.order?.via?.size ?: 0
    val edit = !state.busy && !state.manualMoving
    val safe = edit && !state.batteryLow && state.motionReady && state.autonomyEnabled
    val large = LocalDensity.current.fontScale > 1.25f
    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(5.dp)) {
        if (count == 0) {
            Punch(Mark.HOME, "Previsualizar regreso al origen", enabled = edit) {
                onHome()
            }
        } else {
            Punch(Mark.CLOSE, "Quitar todas las paradas", tint = Amber, enabled = edit) {
                actions.setOrderKind(state.orderKind)
            }
        }
        Control(
            if (adding) "Cancelar" else if (count > 0) "Parada " + count else "Parada",
            Modifier.weight(1f), selected = adding, icon = if (large) null else Mark.VIA,
            enabled = edit && plan != null && count < 4,
        ) {
            beforeAction()
            onVia()
        }
        if (state.autonomyEnabled || state.busy) {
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
