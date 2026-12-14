package app.bb8.rewrite.ui

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.Image
import androidx.compose.foundation.border
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Checkbox
import androidx.compose.material3.Switch
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import app.bb8.rewrite.R
import app.bb8.rewrite.UiActions
import app.bb8.rewrite.UiState
import kotlin.math.roundToInt

/** Inline confirmation: the STOP key is never hidden under a sheet or a dialog. */
@Composable
internal fun Systems(state: UiState, actions: UiActions, backToMap: () -> Unit) {
    Column(Modifier.fillMaxSize()) {
        val ready = state.motionReady && !state.batteryLow
        Column(
            Modifier.fillMaxWidth().weight(1f).verticalScroll(rememberScrollState())
                .padding(horizontal = 16.dp, vertical = 12.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            val p = state.originPose
            val (status, statusColor) = when {
                state.demo -> "SIMULADOR" to Amber
                state.batteryLow -> "BATERÍA BAJA" to Coral
                !ready -> "MANDO EN PAUSA" to Amber
                state.autonomyEnabled -> "RUTAS HABILITADAS" to Ice
                else -> "MANDO DISPONIBLE" to Ice
            }
            Box(
                Modifier.fillMaxWidth().clip(KeyShape).background(ConsoleFace).border(1.dp, Rail, KeyShape),
            ) {
                CircuitEtching(Modifier.matchParentSize())
                Row(
                    Modifier.fillMaxWidth().padding(horizontal = 11.dp, vertical = 11.dp),
                    verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Image(painterResource(R.drawable.ic_droid), null, Modifier.size(56.dp))
                    Column(Modifier.weight(1f)) {
                        InstrumentLabel(status, color = statusColor, cap = 2)
                        Readout(
                            if (state.message == "STOP") "Freno solicitado." else state.message,
                            Modifier.semantics { liveRegion = LiveRegionMode.Polite }, lines = 3,
                        )
                    }
                }
            }
            if (!state.demo || state.home == null) {
                Section("Origen del mapa", "01")
                if (state.demo) {
                    Readout("El simulador vuelve al punto y rumbo de inicio. No se mueve ningún robot real.", color = Mist)
                } else {
                    Readout("Elegí un piso plano y libre, lejos de escalones.", color = Amber)
                    Readout("Marcá una cruz y una flecha con cinta. Poné el BB-8 en la cruz, con la luz trasera hacia vos y la flecha hacia adelante.", color = Mist)
                }
                Control(
                    if (state.home != null) "Volver a alinear en la marca" else "Alinear en la marca",
                    Modifier.fillMaxWidth(), primary = state.home == null, enabled = !state.batteryLow,
                    icon = Mark.HOME, onClick = actions::aim,
                )
            }
            if (!state.demo && !state.autonomyEnabled) {
                ArmRoutes(state, actions)
            } else if (!state.demo && state.home != null) {
                Control("Volver al mapa", Modifier.fillMaxWidth(), primary = true, icon = Mark.MAP, onClick = backToMap)
            }
            Section("Mapa local", "03")
            Readout(
                if (state.demo) "La práctica se guarda aparte. No se mezcla con tu habitación."
                else "Se guarda un solo mapa en el teléfono. Para volver a usarlo, alineá el BB-8 en la misma marca y dirección.",
                color = Mist,
            )
            MapStorage(state, actions)
            Row(
                Modifier.fillMaxWidth().toggleable(
                    value = state.soundEnabled, role = Role.Switch, onValueChange = actions::setSoundEnabled,
                ).heightIn(min = 48.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Readout("Sonidos del droide en el teléfono", Modifier.weight(1f).padding(end = 8.dp))
                Switch(checked = state.soundEnabled, onCheckedChange = null)
            }
            Section("Mando y mapa", "04")
            Readout(
                "PS4: emparejá tu DualShock en los ajustes de Bluetooth de Android. Usá la palanca izquierda para manejar y círculo para STOP. Si previsualizás una ruta o editás zonas, el mando queda en pausa.",
                color = Mist,
            )
            Reference("BB-8 y rumbo. El halo estima el error de posición.") {
                droid(center + Offset(0f, 4.dp.toPx()), 0.0, 14.dp.toPx())
            }
            Reference("Origen para volver a alinear.") { homeBeacon(center) }
            Reference("Piso recorrido. El resto sigue sin medir.") {
                drawRect(FloorInk, Offset(2.dp.toPx(), center.y - 4.dp.toPx()), Size(size.width - 4.dp.toPx(), 8.dp.toPx()))
            }
            Reference("Contactos y pared probable. Podrían ser dos muebles.") {
                val unit = 1.dp.toPx()
                repeat(2) {
                    drawCircle(Coral, unit * 3.5f, Offset(unit * 4 + it * (size.width - unit * 8), center.y))
                    val start = Offset(unit * (9 + 8 * it), center.y)
                    drawLine(Amber, start, start + Offset(5 * unit, 0f), unit * 2)
                }
            }
            Reference("Ruta celeste por piso conocido. Tramo naranja para probar un borde y frenar.") {
                drawLine(Ice, Offset(0f, center.y), center, 3.dp.toPx())
                drawLine(Copper, center, Offset(size.width, center.y), 3.dp.toPx())
            }
            Readout("Arrastrá el mapa. Acercá con dos dedos y tocá la mira para volver a centrar.", color = Mist)
            Section("Diagnóstico", "05")
            if (p != null) {
                InstrumentLabel(
                    coordinates(p.point) + "    Error est. " + (p.uncertaintyM * 100).roundToInt() + " cm",
                    color = Ice,
                )
            } else {
                Readout("Sin posición alineada.", color = Amber)
            }
            InstrumentLabel(
                "Contactos: " + state.map.contacts.size + " · Hipótesis: " + state.map.hypotheses.size +
                    " · Zonas: " + state.map.noGo.size,
            )
            Control(
                if (state.demo) "Salir del simulador" else "Desconectar BB-8",
                Modifier.fillMaxWidth(), tint = Coral, onClick = actions::disconnect,
            )
            if (state.diagnostics.isNotEmpty()) {
                var open by remember { mutableStateOf(false) }
                Control(if (open) "Ocultar registro" else "Ver registro de conexión",
                    Modifier.fillMaxWidth(), icon = Mark.INFO) { open = !open }
                if (open) SelectionContainer {
                    Column(Modifier.fillMaxWidth().background(Bay).padding(12.dp)) {
                        for (event in state.diagnostics.asReversed()) {
                            InstrumentLabel(event, Modifier.padding(vertical = 4.dp), cap = Int.MAX_VALUE)
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun Reference(label: String, symbol: DrawScope.() -> Unit) {
    Row(
        Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Canvas(Modifier.size(34.dp), onDraw = symbol)
        Readout(label, Modifier.weight(1f), color = Mist)
    }
}

@Composable
private fun ArmRoutes(state: UiState, actions: UiActions) {
    val ready = state.home != null && state.motionReady && state.stopTested && !state.batteryLow
    var checked by remember(ready, state.stopGeneration) { mutableStateOf(false) }
    Section("Antes de salir", "02")
    Readout(
        "Después de alinear, abrí Manejar. Movelo apenas y tocá STOP. Verificá que se haya detenido y no lo pierdas de vista durante el recorrido.",
        color = Mist,
    )
    Row(
        Modifier.fillMaxWidth().toggleable(
            value = checked, enabled = ready, role = Role.Checkbox, onValueChange = { checked = it },
        ).heightIn(min = 48.dp),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(9.dp),
    ) {
        Checkbox(checked = checked, onCheckedChange = null, enabled = ready)
        Readout("Probé el mando y vi que STOP lo frenó.", color = if (ready) White else Mist)
    }
    Control(
        "Habilitar rutas para esta conexión", Modifier.fillMaxWidth(),
        primary = true, enabled = ready && checked, onClick = actions::enableAutonomy,
    )
}

private enum class MapChange { SAVE, LOAD, RESET }

@Composable
private fun MapStorage(state: UiState, actions: UiActions) {
    var change by remember(state.stopGeneration) { mutableStateOf<MapChange?>(null) }
    val pending = change
    if (pending == null) {
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Control("Guardar", Modifier.weight(1f), enabled = state.home != null && state.map.visited.isNotEmpty()) {
                change = MapChange.SAVE
            }
            Control("Cargar", Modifier.weight(1f)) { change = MapChange.LOAD }
        }
        Control("Nuevo mapa", Modifier.fillMaxWidth(), tint = Amber) { change = MapChange.RESET }
    } else {
        val detail = when (pending) {
            MapChange.SAVE -> "Vas a reemplazar el mapa guardado en el teléfono."
            MapChange.LOAD -> "Vas a reemplazar el mapa actual. Se pierden los cambios sin guardar."
            MapChange.RESET -> if (state.demo) "El simulador volverá al origen con el mapa vacío."
                else "Se perderán los cambios sin guardar. Antes de empezar, ubicá el BB-8 en la marca y alinealo con la flecha."
        }
        Readout(detail, color = Amber)
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Control("Cancelar", Modifier.weight(1f)) { change = null }
            val action = when (pending) {
                MapChange.SAVE -> "Guardar"
                MapChange.LOAD -> "Cargar"
                MapChange.RESET -> "Reiniciar"
            }
            Control(action, Modifier.weight(1f), primary = true) {
                change = null
                when (pending) {
                    MapChange.SAVE -> actions.saveMap()
                    MapChange.LOAD -> actions.loadMap()
                    MapChange.RESET -> actions.reset()
                }
            }
        }
    }
}
