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
import androidx.compose.ui.graphics.Color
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

private enum class Area { MAP, MANUAL, SYSTEMS }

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
            Modifier.fillMaxWidth().padding(horizontal = 22.dp, vertical = 16.dp),
            horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                "BB-8", color = White, fontSize = 20.sp, lineHeight = 24.sp,
                letterSpacing = 1.sp, fontWeight = FontWeight.Black,
            )
            InstrumentLabel("SURVEY", color = Copper)
            Registration(Modifier.weight(1f))
            if (!bigText) Glyph(Mark.LINK, Mist)
        }
        if (state.devices.isEmpty()) {
            Box(Modifier.fillMaxWidth().aspectRatio(390f / if (tall) 304f else 210f).clipToBounds()) {
                Image(
                    painterResource(R.drawable.binary_sunset), null,
                    Modifier.fillMaxSize(), contentScale = ContentScale.Crop, alignment = Alignment.BottomCenter,
                )
                Image(
                    painterResource(R.drawable.ic_droid), "BB-8",
                    Modifier.align(Alignment.BottomStart).padding(start = 22.dp, bottom = 12.dp)
                        .fillMaxHeight(if (tall) .68f else .83f).aspectRatio(1f),
                )
            }
        }
        Column(Modifier.padding(horizontal = 22.dp, vertical = 18.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Text(
                if (state.devices.isEmpty()) "Conectá tu BB-8" else "Elegí tu BB-8",
                modifier = Modifier.semantics { heading() },
                color = White, fontWeight = FontWeight.Bold, fontSize = 31.sp, lineHeight = 36.sp,
            )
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
        if (area == Area.MANUAL) {
            // A tab switch stops motion but isn't a successful physical STOP test.
            screenStick.cancel()
            actions.setManualMode(false)
        } else if (state.busy) emergencyStop()
        area = next
    }

    val manual = area == Area.MANUAL && focus
    DisposableEffect(manual, actions) {
        actions.setManualMode(manual)
        onDispose {
            screenStick.cancel()
            if (manual) actions.setManualMode(false)
        }
    }
    BackHandler(enabled = area != Area.MAP || state.busy || state.plan != null) {
        if (area != Area.MAP) switch(Area.MAP) else emergencyStop()
    }

    Column(Modifier.widthIn(max = 780.dp).fillMaxSize()) {
        Row(
            Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            if (!bigText) {
                Image(painterResource(R.drawable.ic_droid), null, Modifier.size(46.dp))
                Spacer(Modifier.width(7.dp))
            }
            Column(Modifier.weight(1f)) {
                Text(
                    when (area) {
                        Area.MAP -> "Mapa"
                        Area.MANUAL -> "Manejo"
                        Area.SYSTEMS -> "Sistemas"
                    }, modifier = Modifier.semantics { heading() },
                    color = White, fontSize = 21.sp, lineHeight = 24.sp, fontWeight = FontWeight.Bold,
                )
                InstrumentLabel(
                    if (state.demo) "SIMULADOR" else if (bigText) "BLUETOOTH" else "BB-8  /  BLUETOOTH",
                    color = if (state.demo) Amber else Ice,
                )
            }
            if (state.batteryLow) InstrumentLabel("BATERÍA\nBAJA", Modifier.padding(end = 10.dp), Coral)
            if (area == Area.SYSTEMS) {
                Punch(Mark.CLOSE, "Volver al mapa") { switch(Area.MAP) }
            } else {
                Punch(Mark.MENU, "Sistemas, conexión y diagnóstico") { switch(Area.SYSTEMS) }
            }
        }
        Box(Modifier.weight(1f).fillMaxWidth()) {
            when (area) {
                Area.MAP -> MapPanel(state, actions, camera, openSetup = { switch(Area.SYSTEMS) })
                Area.MANUAL -> ManualPanel(state, actions, screenStick, manual)
                Area.SYSTEMS -> Systems(state, actions, backToMap = { switch(Area.MAP) })
            }
        }
        Row(
            Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 9.dp),
            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(7.dp),
        ) {
            DeckTab("Mapa", Mark.MAP, area == Area.MAP, if (bigText) .9f else 1f) { switch(Area.MAP) }
            DeckTab("Manejar", Mark.STICK, area == Area.MANUAL, if (bigText) 1.25f else 1f) { switch(Area.MANUAL) }
            Emergency(Modifier.weight(1.45f), ::emergencyStop)
        }
    }
}

@Composable
private fun RowScope.DeckTab(label: String, mark: Mark, current: Boolean, width: Float, choose: () -> Unit) {
    val tint = if (current) Ice else Mist
    Column(
        Modifier.weight(width).clip(KeyShape).background(if (current) Steel else Hull).keyNotch(current)
            .semantics { selected = current }
            .clickable(role = Role.Tab, onClick = choose)
            .heightIn(min = 56.dp).padding(vertical = 5.dp),
        horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.Center,
    ) {
        Glyph(mark, tint)
        Text(
            label, fontSize = if (LocalDensity.current.fontScale > 1.5f) 12.sp else 13.sp,
            lineHeight = 17.sp, maxLines = 1, fontWeight = FontWeight.SemiBold,
            color = tint, textAlign = TextAlign.Center,
        )
    }
}

@Composable
private fun Emergency(modifier: Modifier, stop: () -> Unit) {
    val latest by rememberUpdatedState(stop)
    var pressed by remember { mutableStateOf(false) }
    var focused by remember { mutableStateOf(false) }
    val bigText = LocalDensity.current.fontScale > 1.25f
    // Do not wait for ACTION_UP. Other fingers may still be steering.
    Row(
        modifier.heightIn(min = 56.dp).clip(KeyShape).background(if (pressed) White else Coral)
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
                        latest()
                        do {
                            val pointers = awaitPointerEvent(PointerEventPass.Initial).changes
                        } while (pointers.any { it.id == down.id && it.pressed })
                    } finally { pressed = false }
                }
            },
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.Center,
    ) {
        if (!bigText) {
            Canvas(Modifier.size(13.dp)) { drawRect(Color(0xFF2E100D), Offset.Zero, Size(size.width, size.height)) }
            Spacer(Modifier.width(7.dp))
        }
        Text("STOP", color = Color(0xFF2E100D), fontWeight = FontWeight.Black,
            fontSize = 18.sp, lineHeight = 22.sp, maxLines = 1, letterSpacing = 1.sp)
    }
}
