package app.bb8.rewrite.ui

import android.view.KeyEvent
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.focusable
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.input.key.onKeyEvent
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.bb8.rewrite.R
import app.bb8.rewrite.UiActions
import app.bb8.rewrite.UiState
import app.bb8.rewrite.core.Pose

// No inferred position is drawn against a saved map before a fresh origin confirmation.
internal val UiState.originPose: Pose? get() = pose?.takeIf {
    home != null && it.point.x.isFinite() && it.point.y.isFinite() && it.headingRad.isFinite() &&
        it.uncertaintyM.isFinite() && it.uncertaintyM >= 0.0
}

private enum class Area { MAP, MANUAL, DROID, SYSTEMS }

private val deckColors = darkColorScheme(
    primary = Copper, onPrimary = Hull, secondary = Ice, background = Hull,
    surface = Bay, onSurface = White, onBackground = White, error = Coral,
)

/** Keep the emergency control outside all transient pages, never under a modal. */
@Composable
fun DroidApp(state: UiState, actions: UiActions) {
    MaterialTheme(colorScheme = deckColors) {
        Box(Modifier.fillMaxSize().background(Hull).safeDrawingPadding(), contentAlignment = Alignment.TopCenter) {
            if (state.connected || state.demo) {
                key(state.demo) { Cockpit(state, actions) }
            } else {
                Dock(state, actions)
            }
        }
    }
}

@Composable
private fun Dock(state: UiState, actions: UiActions) {
    val bigText = LocalDensity.current.fontScale > 1.25f
    val tall = !bigText && LocalConfiguration.current.screenHeightDp >= 710
    Column(
        Modifier.widthIn(max = 540.dp).fillMaxSize().verticalScroll(rememberScrollState()),
        verticalArrangement = Arrangement.Center,
    ) {
        Row(
            Modifier.fillMaxWidth().padding(horizontal = 18.dp, vertical = 12.dp),
            horizontalArrangement = Arrangement.spacedBy(11.dp), verticalAlignment = Alignment.CenterVertically,
        ) {
            ModelTag()
            Column(Modifier.weight(1f)) {
                InstrumentLabel("SURVEY", color = White, cap = 1)
                InstrumentLabel("TERMINAL DE CAMPO", color = Copper, cap = 1)
            }
            if (!bigText) Glyph(Mark.LINK, Mist)
        }
        if (state.devices.isEmpty()) {
            Box(Modifier.fillMaxWidth().aspectRatio(390f / if (tall) 302f else 217f).clipToBounds()) {
                Image(
                    painterResource(R.drawable.binary_sunset), null,
                    Modifier.fillMaxSize(), contentScale = ContentScale.Crop, alignment = Alignment.BottomCenter,
                )
                Canvas(Modifier.fillMaxSize()) {
                    val frame = Path().apply {
                        moveTo(0f, 0f); lineTo(size.width * .46f, 0f)
                        lineTo(size.width * .39f, 16.dp.toPx()); lineTo(0f, 16.dp.toPx())
                        close()
                    }
                    drawPath(frame, Hull)
                    drawLine(Oxide, Offset.Zero, Offset(size.width * .33f, 0f), 3.dp.toPx())
                }
                Image(
                    painterResource(R.drawable.ic_droid), "BB-8",
                    Modifier.align(Alignment.BottomStart).padding(start = if (tall) 20.dp else 10.dp, bottom = 6.dp)
                        .fillMaxHeight(if (tall) .84f else .96f).aspectRatio(1f),
                )
                if (!bigText) {
                    InstrumentLabel("TATOOINE", Modifier.align(Alignment.TopEnd).padding(13.dp)
                        .background(Hull).padding(horizontal = 7.dp, vertical = 4.dp), color = Amber, cap = 1)
                }
            }
        }
        Column(Modifier.padding(horizontal = 18.dp, vertical = 15.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            PanelStripe(Modifier.fillMaxWidth())
            DeckTitle(if (state.devices.isEmpty()) "Conectá tu BB-8" else "Elegí tu BB-8")
            if (state.devices.isEmpty() && state.diagnostics.isEmpty() && state.message == UiState().message) {
                Readout("Sacalo de la base y activá Bluetooth. Sin el robot, probá el mapa en el simulador.", color = Mist)
            } else {
                Readout(state.message, Modifier.semantics { liveRegion = LiveRegionMode.Polite })
            }
            state.devices.forEach { robot ->
                Row(
                    Modifier.fillMaxWidth().clip(KeyShape).background(Bay)
                        .clickable(role = Role.Button, onClickLabel = "Conectar") { actions.connect(robot.id) }
                        .padding(14.dp), verticalAlignment = Alignment.CenterVertically,
                ) {
                    Glyph(Mark.LINK, Ice)
                    Column(Modifier.weight(1f).padding(horizontal = 12.dp)) {
                        Readout(robot.name.ifBlank { "BB-8" })
                        InstrumentLabel(robot.id)
                    }
                    if (!bigText) InstrumentLabel("CONECTAR", color = Copper)
                }
            }
            Control(
                if (state.devices.isEmpty()) "Buscar BB-8" else "Volver a buscar",
                Modifier.fillMaxWidth().heightIn(min = 56.dp), primary = state.devices.isEmpty(),
                icon = Mark.LINK, onClick = actions::scan,
            )
            Control("Abrir simulador", Modifier.fillMaxWidth().heightIn(min = 54.dp), icon = Mark.MAP, onClick = actions::demo)
        }
    }
}

@Composable
private fun ModelTag(modifier: Modifier = Modifier) {
    Box(modifier.clip(KeyShape).background(White).padding(horizontal = 11.dp, vertical = 7.dp)) {
        Text(
            "BB-8", color = Hull, fontFamily = DisplayFont, fontWeight = FontWeight.Black,
            fontSize = 23.sp, lineHeight = 24.sp, letterSpacing = .5.sp, maxLines = 1,
        )
    }
}

@Composable
private fun Cockpit(state: UiState, actions: UiActions) {
    var area by remember { mutableStateOf(Area.MAP) }
    val focus = LocalWindowInfo.current.isWindowFocused
    val screenStick = remember { StickLease() }
    val camera = remember { PlotCamera() }
    val bigText = LocalDensity.current.fontScale > 1.25f

    fun emergencyStop() {
        screenStick.cancel()
        actions.stop()
    }

    fun switch(next: Area) {
        if (next == area) return
        screenStick.cancel()
        actions.setManualMode(false)
        actions.setMapManualMode(false)
        if (state.busy || state.dance != null) actions.pauseForPanel()
        area = next
    }

    val manual = area == Area.MANUAL && focus
    DisposableEffect(manual, actions) {
        if (manual) actions.setManualMode(true)
        onDispose {
            if (manual) {
                screenStick.cancel()
                actions.setManualMode(false)
            }
        }
    }
    BackHandler(enabled = area != Area.MAP || state.busy || state.plan != null) {
        if (area != Area.MAP) switch(Area.MAP) else actions.pauseForPanel()
    }

    Column(Modifier.widthIn(max = 780.dp).fillMaxSize()) {
        Row(
            Modifier.fillMaxWidth().padding(start = 12.dp, top = 5.dp, end = 12.dp, bottom = 7.dp),
            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(9.dp),
        ) {
            if (!bigText) ModelTag()
            Column(Modifier.weight(1f)) {
                val title = when (area) {
                    Area.MAP -> "Mapa"
                    Area.MANUAL -> "Manejo"
                    Area.DROID -> "Droide"
                    Area.SYSTEMS -> "Sistemas"
                }
                DeckTitle(title, compact = true)
                val signal = when {
                    state.batteryLow -> "BATERÍA BAJA" to Coral
                    state.demo -> "SIMULADOR" to Amber
                    !state.motionReady -> "MANDO EN PAUSA" to Amber
                    else -> "ENLACE BLUETOOTH" to Ice
                }
                InstrumentLabel(signal.first, color = signal.second)
            }
            if (area == Area.SYSTEMS) {
                Punch(Mark.CLOSE, "Volver al mapa") { switch(Area.MAP) }
            } else {
                Punch(Mark.MENU, "Sistemas, conexión y diagnóstico") { switch(Area.SYSTEMS) }
            }
        }

        Box(Modifier.weight(1f).fillMaxWidth()) {
            when (area) {
                Area.MAP -> MapPanel(state, actions, camera, screenStick, focus, openSetup = { switch(Area.SYSTEMS) })
                Area.MANUAL -> ManualPanel(state, actions, screenStick, manual)
                Area.DROID -> DroidBay(state, actions, focus, openSetup = { switch(Area.SYSTEMS) })
                Area.SYSTEMS -> Systems(state, actions, backToMap = { switch(Area.MAP) })
            }
        }

        Column(Modifier.fillMaxWidth().background(Bay)) {
            PanelStripe(Modifier.fillMaxWidth())
            Row(
                Modifier.fillMaxWidth().padding(start = 8.dp, end = 8.dp, top = 4.dp, bottom = 6.dp),
                verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(5.dp),
            ) {
                DeckTab("Mapa", Mark.MAP, area == Area.MAP, .88f) { switch(Area.MAP) }
                DeckTab("Manejar", Mark.STICK, area == Area.MANUAL, if (bigText) 1.22f else 1f) { switch(Area.MANUAL) }
                DeckTab("Droide", Mark.DROID, area == Area.DROID, if (bigText) 1.04f else .95f) { switch(Area.DROID) }
                Emergency(Modifier.weight(1.42f), stop = ::emergencyStop) { down ->
                    if (down) screenStick.cancel()
                    actions.stopHeld(down)
                }
            }
        }
    }
}

@Composable
private fun RowScope.DeckTab(label: String, mark: Mark, current: Boolean, width: Float, choose: () -> Unit) {
    val tint = if (current) Ice else Mist
    Column(
        Modifier.weight(width).clip(KeyShape).background(if (current) Steel else Bay).keyNotch(current)
            .semantics { selected = current }
            .clickable(role = Role.Tab, onClick = choose)
            .heightIn(min = 55.dp).padding(vertical = 5.dp),
        horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.Center,
    ) {
        Glyph(mark, tint, 18.dp)
        Text(
            label, fontFamily = DisplayFont, fontSize = if (LocalDensity.current.fontScale > 1.5f) 12.sp else 14.sp,
            lineHeight = 17.sp, fontWeight = FontWeight.SemiBold,
            color = tint, textAlign = TextAlign.Center,
        )
    }
}

@Composable
private fun Emergency(modifier: Modifier, stop: () -> Unit, hold: (Boolean) -> Unit) {
    val latest by rememberUpdatedState(stop)
    val latestHold by rememberUpdatedState(hold)
    var pressed by remember { mutableStateOf(false) }
    var focused by remember { mutableStateOf(false) }
    val bigText = LocalDensity.current.fontScale > 1.25f
    // Do not wait for ACTION_UP. Other fingers may still be steering.
    Row(
        modifier.heightIn(min = 56.dp).clip(KeyShape)
            .background(Brush.verticalGradient(if (pressed) listOf(White, White) else listOf(Coral, Color(0xFFFF715E))))
            .border(1.dp, if (pressed) White else Color(0xFFFFB8A7), KeyShape)
            .then(if (focused) Modifier.border(3.dp, White, KeyShape) else Modifier)
            .semantics(mergeDescendants = true) {
                role = Role.Button
                onClick(label = "Frenar el robot") { latest(); true }
            }
            .onKeyEvent {
                val event = it.nativeKeyEvent
                val activate = event.keyCode == KeyEvent.KEYCODE_DPAD_CENTER ||
                    event.keyCode == KeyEvent.KEYCODE_ENTER || event.keyCode == KeyEvent.KEYCODE_SPACE
                if (activate && event.action == KeyEvent.ACTION_DOWN && event.repeatCount == 0) latest()
                activate
            }
            .onFocusChanged { focused = it.isFocused }
            .focusable()
            .pointerInput(Unit) {
                awaitEachGesture {
                    val down = awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Initial)
                    down.consume()
                    pressed = true
                    try {
                        latestHold(true)
                        do {
                            val pointers = awaitPointerEvent(PointerEventPass.Initial).changes
                        } while (pointers.any { it.id == down.id && it.pressed })
                    } finally {
                        latestHold(false)
                        pressed = false
                    }
                }
            },
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.Center,
    ) {
        if (!bigText) {
            Canvas(Modifier.size(13.dp)) { drawRect(Color(0xFF2E100D), Offset.Zero, Size(size.width, size.height)) }
            Spacer(Modifier.width(7.dp))
        }
        Text("STOP", color = Color(0xFF2E100D), fontFamily = DisplayFont, fontWeight = FontWeight.Black,
            fontSize = 18.sp, lineHeight = 22.sp, maxLines = 1, letterSpacing = 1.sp)
    }
}
