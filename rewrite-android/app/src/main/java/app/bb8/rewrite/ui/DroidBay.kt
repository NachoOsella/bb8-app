package app.bb8.rewrite.ui

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.relocation.BringIntoViewRequester
import androidx.compose.foundation.relocation.bringIntoViewRequester
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Checkbox
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.bb8.rewrite.R
import app.bb8.rewrite.UiActions
import app.bb8.rewrite.UiState
import app.bb8.rewrite.personality.Dance
import app.bb8.rewrite.personality.DroidVoice
import kotlinx.coroutines.delay

internal val ConsoleFace = Color(0xFF132229)
internal val Phosphor = Color(0xFF0D272F)

/** Engraved terminal corners; labels and hit targets are Compose, not part of the artwork. */
@Composable
internal fun CircuitEtching(modifier: Modifier = Modifier, tint: Color = Rail) {
    Canvas(modifier) {
        val u = 1.dp.toPx()
        val chamfer = 11 * u
        if (size.minDimension < 56 * u) return@Canvas
        drawPath(Path().apply {
            moveTo(6 * u, chamfer * 2); lineTo(6 * u, chamfer)
            lineTo(chamfer, 6 * u); lineTo(chamfer * 4, 6 * u)
            moveTo(size.width - chamfer * 4, size.height - 6 * u)
            lineTo(size.width - chamfer, size.height - 6 * u)
            lineTo(size.width - 6 * u, size.height - chamfer)
            lineTo(size.width - 6 * u, size.height - chamfer * 2)
        }, tint, style = Stroke(u))
        repeat(4) { i ->
            val shift = i * 5 * u
            drawLine(
                if (i == 0) Oxide else tint,
                Offset(size.width - 11 * u - shift, 8 * u),
                Offset(size.width - 15 * u - shift, 16 * u), 2 * u,
            )
        }
    }
}

@Composable
internal fun DroidBay(state: UiState, actions: UiActions, focused: Boolean, openSetup: () -> Unit) {
    var selection by remember(state.stopGeneration, state.danceReady, focused) { mutableStateOf<Dance?>(null) }
    var cleared by remember(selection, state.stopGeneration, state.danceReady, focused) { mutableStateOf(false) }
    var playing by remember { mutableStateOf<DroidVoice?>(null) }
    var cueNonce by remember { mutableLongStateOf(0L) }
    val active = state.dance
    LaunchedEffect(cueNonce) {
        if (playing != null) {
            delay(780)
            playing = null
        }
    }
    Column(
        Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(horizontal = 12.dp, vertical = 6.dp),
        verticalArrangement = Arrangement.spacedBy(11.dp),
    ) {
        SignalBay(playing.takeIf { active == null }, active != null)
        Section("Voces", "01")
        Readout(
            if (state.soundEnabled) "Suenan en el teléfono. No mueven al BB-8."
            else "El audio está apagado en Sistemas.",
            color = Mist,
        )
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            listOf(DroidVoice.HELLO to "Hola", DroidVoice.CURIOUS to "¿Eh?", DroidVoice.HAPPY to "¡Bien!").forEach { (voice, label) ->
                Control(
                    label, Modifier.weight(1f), icon = Mark.VOICE, enabled = state.soundEnabled && focused && active == null,
                    selected = playing == voice,
                ) {
                    playing = voice
                    ++cueNonce
                    actions.speak(voice)
                }
            }
        }
        Section("Bailes", "02")
        when {
            active != null -> {
                val phases = active.phases.coerceAtLeast(1)
                val phase = state.dancePhase.coerceIn(1, phases)
                Column(
                    Modifier.fillMaxWidth().clip(KeyShape).background(Steel).padding(12.dp)
                        .semantics { liveRegion = LiveRegionMode.Polite },
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    InstrumentLabel(if (state.demo) "BAILE SIMULADO" else "BAILE EN CURSO", color = Copper)
                    Readout(active.label + " · paso " + phase + " de " + phases)
                    Canvas(Modifier.fillMaxWidth().height(6.dp)) {
                        val slots = phases.coerceAtMost(24)
                        val step = size.width / slots
                        repeat(slots) { index ->
                            drawRect(
                                if (index < phase) Copper else Rail,
                                Offset(index * step, 0f), Size((step - 3.dp.toPx()).coerceAtLeast(1f), size.height),
                            )
                        }
                    }
                    Readout("Tocá STOP para cortar.", color = Mist)
                }
            }
            selection != null -> {
                val dance = checkNotNull(selection)
                val confirmation = remember { BringIntoViewRequester() }
                LaunchedEffect(dance) { confirmation.bringIntoView() }
                Column(
                    Modifier.fillMaxWidth().bringIntoViewRequester(confirmation).clip(KeyShape)
                        .background(Bay).border(1.dp, KeyEdge, KeyShape).padding(12.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    InstrumentLabel("CONFIRMAR MOVIMIENTO", color = Amber)
                    Readout(dance.label + " · " + dance.description)
                    if (!state.demo) {
                        Readout(
                            "Ponelo quieto con un metro libre alrededor, en piso plano. Alejá mascotas y evitá bordes, escalones y alfombras sueltas.",
                            color = Amber,
                        )
                    } else {
                        Readout("Solo se mueve el BB-8 simulado.", color = Mist)
                    }
                    Row(
                        Modifier.fillMaxWidth().heightIn(min = 48.dp).toggleable(
                            value = cleared, enabled = state.danceReady && focused,
                            role = Role.Checkbox, onValueChange = { cleared = it },
                        ),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Checkbox(checked = cleared, onCheckedChange = null, enabled = state.danceReady && focused)
                        Readout(if (state.demo) "Quiero probar el baile en el simulador." else "Está quieto y el piso está libre.")
                    }
                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(7.dp)) {
                        Control("Cancelar", Modifier.weight(.94f)) { selection = null }
                        Control(
                            "Iniciar baile", Modifier.weight(1.06f), primary = true,
                            enabled = cleared && state.danceReady && focused && !state.busy && !state.manualMoving,
                        ) {
                            selection = null
                            actions.startDance(dance)
                        }
                    }
                }
            }
            else -> {
                val ready = state.danceReady && focused && !state.busy && !state.manualMoving
                Readout(
                    when {
                        state.demo -> "Rutinas de movimiento. Primero elegí una para ver qué hace."
                        ready -> "El droide se mueve. Primero elegí una rutina para ver qué hace."
                        state.batteryLow -> "Cargá el BB-8 antes de bailar."
                        !state.motionReady -> "Mando en pausa. Mirá el enlace en Sistemas."
                        !state.autonomyEnabled -> "Alineá el BB-8, probá STOP y habilitá el movimiento en Sistemas."
                        else -> "Dejá el BB-8 quieto para bailar."
                    },
                    color = if (ready || state.demo) Mist else Amber,
                )
                for (dance in Dance.entries) {
                    Row(
                        Modifier.fillMaxWidth().clip(KeyShape).background(Bay)
                            .border(1.dp, if (ready) KeyEdge else Steel, KeyShape)
                            .heightIn(min = 54.dp)
                            .clickable(enabled = ready, role = Role.Button,
                                onClickLabel = "Preparar baile: " + dance.label) { selection = dance }
                            .padding(horizontal = 9.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Glyph(Mark.DANCE, if (ready) Copper else Dim, 18.dp)
                        Column(Modifier.weight(1f).padding(vertical = 6.dp)) {
                            Readout(dance.label)
                            Readout(dance.description, color = Mist, lines = 2)
                        }
                        Glyph(Mark.CHEVRON, if (ready) Mist else Dim, 19.dp)
                    }
                }
                if (!ready && !state.demo && !state.batteryLow) {
                    Control("Abrir Sistemas", Modifier.fillMaxWidth(), icon = Mark.MENU, onClick = openSetup)
                }
            }
        }
        if (active != null || state.message.startsWith("Baile")) {
            Readout(state.message, Modifier.padding(bottom = 8.dp), color = Mist, lines = 3)
        }
    }
}

@Composable
private fun SignalBay(voice: DroidVoice?, dancing: Boolean) {
    val large = LocalDensity.current.fontScale > 1.35f
    Box(
        Modifier.fillMaxWidth().height(if (large) 138.dp else 171.dp)
            .clip(KeyShape).background(Brush.horizontalGradient(listOf(Bay, Hull))),
    ) {
        CircuitEtching(Modifier.fillMaxSize())
        Canvas(Modifier.fillMaxSize().padding(horizontal = 12.dp, vertical = 18.dp)) {
            val radius = size.height * .36f
            val anchor = Offset(size.width * .22f, center.y)
            repeat(3) { index ->
                drawCircle(
                    if (index == 0) KeyEdge else Rail, radius * (1f + index * .22f), anchor,
                    style = Stroke(1.dp.toPx()),
                )
            }
            val base = size.width * .52f
            val dx = (size.width - base - 6.dp.toPx()) / 16f
            val levels = when (voice) {
                DroidVoice.HELLO -> listOf(2, 5, 8, 2, 6, 8, 3, 0, 1, 6, 9, 3, 6, 5, 1, 0)
                DroidVoice.CURIOUS -> listOf(1, 2, 3, 5, 8, 6, 4, 2, 1, 4, 5, 3, 2, 5, 7, 1)
                DroidVoice.HAPPY -> listOf(1, 5, 9, 1, 7, 9, 3, 8, 10, 7, 2, 7, 9, 3, 2, 1)
                null -> listOf(0, 1, 2, 2, 5, 3, 1, 0, 2, 3, 4, 2, 1, 1, 0, 0)
            }
            val middle = size.height * .66f
            drawLine(Rail, Offset(base - dx, middle), Offset(size.width, middle), 1.dp.toPx())
            levels.forEachIndexed { index, level ->
                val x = base + (index + .5f) * dx
                val amplitude = level * size.height * .021f + 1.dp.toPx()
                drawLine(
                    if (voice != null) Ice else KeyEdge, Offset(x, middle - amplitude), Offset(x, middle + amplitude),
                    (2.2.dp).toPx(), cap = StrokeCap.Square,
                )
            }
        }
        Image(
            painterResource(R.drawable.ic_droid), "BB-8",
            modifier = Modifier.fillMaxWidth(.47f).fillMaxHeight(.88f).align(Alignment.CenterStart).padding(start = 5.dp),
        )
        Column(
            Modifier.fillMaxWidth(.49f).align(Alignment.TopEnd).padding(top = 19.dp, end = 9.dp),
            horizontalAlignment = Alignment.Start,
        ) {
            if (!large) InstrumentLabel("CANAL DE AUDIO", color = Copper, cap = 1)
            Text("BB-8", fontFamily = DisplayFont, fontSize = 29.sp, lineHeight = 31.sp, color = White,
                fontWeight = FontWeight.Black)
            if (!large) InstrumentLabel(if (voice != null) "SEÑAL DE VOZ" else if (dancing) "BAILANDO" else "LISTO",
                color = if (voice != null) Ice else Mist, cap = 1)
        }
    }
}
