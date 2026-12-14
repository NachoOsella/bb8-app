package app.bb8.rewrite.ui

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CutCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.selected as semanticsSelected
import androidx.compose.ui.text.font.DeviceFontFamilyName
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.Font
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

// Porcelain and oxide details on a graphite flight-console shell; only the plot uses phosphor.
internal val Hull = Color(0xFF10191E)
internal val Bay = Color(0xFF182830)
internal val Steel = Color(0xFF253941)
internal val Rail = Color(0xFF42575C)
internal val KeyEdge = Color(0xFF72898B)
internal val Dim = Color(0xFF9CA8A3)
internal val White = Color(0xFFF8F0DB)
internal val Mist = Color(0xFFC4CEC9)
internal val Copper = Color(0xFFFFAA62)
internal val Oxide = Color(0xFFD36E38)
internal val Ice = Color(0xFF92EFE2)
internal val Coral = Color(0xFFFF8170)
internal val Amber = Color(0xFFFFD383)
internal val KeyShape = CutCornerShape(topStart = 2.dp, topEnd = 12.dp, bottomEnd = 2.dp, bottomStart = 12.dp)
internal val DisplayFont = FontFamily(Font(DeviceFontFamilyName("sans-serif-condensed")))

@Composable
internal fun InstrumentLabel(
    text: String, modifier: Modifier = Modifier, color: Color = Mist, cap: Int = 2,
) {
    Text(
        text, modifier, color = color, fontSize = 12.sp, lineHeight = 16.sp,
        fontFamily = FontFamily.Monospace, fontWeight = FontWeight.Medium,
        letterSpacing = 0.45.sp, maxLines = cap, overflow = TextOverflow.Ellipsis,
    )
}

@Composable
internal fun Readout(
    text: String, modifier: Modifier = Modifier, color: Color = White,
    lines: Int = Int.MAX_VALUE, minLines: Int = 1,
) {
    Text(
        text, modifier, color = color, fontSize = 15.sp, lineHeight = 20.sp,
        minLines = minLines, maxLines = lines, overflow = TextOverflow.Ellipsis,
    )
}

@Composable
internal fun Control(
    label: String, modifier: Modifier = Modifier,
    primary: Boolean = false, enabled: Boolean = true, selected: Boolean = false,
    icon: Mark? = null, tint: Color = White, compactLabel: Boolean = false, onClick: () -> Unit,
) {
    val surface = when {
        !enabled -> Bay
        primary -> Copper
        selected -> Steel
        else -> Bay
    }
    val ink = when {
        !enabled -> Dim
        primary -> Hull
        selected -> Ice
        else -> tint
    }
    val edge = when {
        !enabled -> Steel
        primary -> Copper
        selected -> Ice
        else -> KeyEdge
    }
    Row(
        modifier.clip(KeyShape)
            .background(if (primary && enabled) Brush.verticalGradient(listOf(Copper, Color(0xFFFF9B50))) else Brush.verticalGradient(listOf(surface, surface)))
            .border(1.dp, edge, KeyShape)
            .semantics { if (selected) this.semanticsSelected = true }
            .clickable(enabled = enabled, role = Role.Button, onClick = onClick)
            .drawBehind { if (primary && enabled) {
                drawLine(White.copy(alpha = .75f), Offset(10.dp.toPx(), 1.dp.toPx()),
                    Offset(size.width - 16.dp.toPx(), 1.dp.toPx()), 1.dp.toPx())
            } }
            .heightIn(min = 48.dp).padding(horizontal = if (compactLabel) 3.dp else 9.dp, vertical = 8.dp),
        horizontalArrangement = Arrangement.Center, verticalAlignment = Alignment.CenterVertically,
    ) {
        if (icon != null && LocalDensity.current.fontScale <= 1.45f) {
            Glyph(icon, ink, 18.dp)
            Spacer(Modifier.width(7.dp))
        }
        Text(
            label, color = ink, fontSize = if (compactLabel && LocalDensity.current.fontScale > 1.25f) 13.sp else 15.sp,
            lineHeight = 18.sp, textAlign = TextAlign.Center,
            fontFamily = if (compactLabel) DisplayFont else FontFamily.SansSerif, fontWeight = FontWeight.Bold,
        )
    }
}

@Composable
internal fun Punch(
    mark: Mark, title: String, tint: Color = White,
    modifier: Modifier = Modifier, enabled: Boolean = true, onClick: () -> Unit,
) {
    Box(
        modifier.size(48.dp).clip(KeyShape).background(Bay)
            .border(1.dp, if (enabled) KeyEdge else Steel, KeyShape)
            .semantics { contentDescription = title }
            .clickable(enabled = enabled, role = Role.Button, onClick = onClick),
        contentAlignment = Alignment.Center,
    ) { Glyph(mark, if (enabled) tint else Dim, 23.dp) }
}

/** Underline is also the selection cue when the panel is viewed in grayscale. */
internal fun Modifier.keyNotch(active: Boolean) = drawBehind {
    if (active) {
        val cut = 12.dp.toPx()
        val top = 2.5.dp.toPx()
        drawLine(Ice, Offset(cut, top / 2), Offset(size.width - cut, top / 2), top)
    }
}

internal enum class Mark { MENU, MAP, STICK, CLOSE, CENTER, HOME, LINK, PLAY, BLOCK, VIA, DROID, VOICE, DANCE, PAD, INFO, CHEVRON }

@Composable
internal fun Glyph(mark: Mark, tint: Color, extent: Dp = 21.dp) {
    Canvas(Modifier.size(extent)) {
        val k = size.minDimension / 24f
        val stroke = 1.8f * k
        fun p(x: Int, y: Int) = Offset(x * k, y * k)
        fun line(x: Int, y: Int, a: Int, b: Int) =
            drawLine(tint, p(x, y), p(a, b), stroke, cap = StrokeCap.Round)
        fun ring(x: Int, y: Int, radius: Int) =
            drawCircle(tint, radius * k, p(x, y), style = Stroke(stroke))
        when (mark) {
            Mark.MENU -> {
                line(3, 6, 21, 6); line(3, 12, 17, 12); line(3, 18, 21, 18)
            }
            Mark.CLOSE -> {
                line(5, 5, 19, 19); line(19, 5, 5, 19)
            }
            Mark.MAP -> {
                line(2, 6, 9, 3); line(9, 3, 15, 6); line(15, 6, 22, 3)
                line(2, 6, 2, 21); line(9, 3, 9, 18); line(15, 6, 15, 21); line(22, 3, 22, 18)
                line(2, 21, 9, 18); line(9, 18, 15, 21); line(15, 21, 22, 18)
            }
            Mark.STICK -> {
                ring(12, 7, 4); line(12, 11, 12, 17)
                line(4, 19, 20, 19); line(4, 19, 6, 15); line(20, 19, 18, 15)
            }
            Mark.CENTER -> {
                ring(12, 12, 7)
                line(12, 1, 12, 5); line(12, 19, 12, 23)
                line(1, 12, 5, 12); line(19, 12, 23, 12)
                drawCircle(tint, 1.8f * k)
            }
            Mark.HOME -> {
                line(2, 11, 12, 3); line(12, 3, 22, 11)
                line(5, 9, 5, 20); line(19, 9, 19, 20)
                line(5, 20, 19, 20); line(12, 14, 12, 20)
            }
            Mark.LINK -> {
                line(6, 6, 18, 16); line(18, 16, 11, 22); line(11, 22, 11, 2)
                line(11, 2, 18, 8); line(18, 8, 6, 18)
            }
            Mark.PLAY -> drawPath(Path().apply {
                moveTo(6 * k, 3 * k); lineTo(20 * k, 12 * k); lineTo(6 * k, 21 * k); close()
            }, tint)
            Mark.BLOCK -> { ring(12, 12, 9); line(6, 6, 18, 18) }
            Mark.DROID -> {
                ring(12, 14, 8); ring(12, 14, 3)
                line(6, 8, 7, 5); line(7, 5, 11, 3); line(11, 3, 16, 4)
                line(16, 4, 18, 8); line(14, 3, 13, 0)
                line(4, 14, 8, 14); line(16, 14, 20, 14)
            }
            Mark.VOICE -> {
                line(2, 10, 2, 14); line(7, 6, 7, 18); line(12, 2, 12, 22)
                line(17, 7, 17, 17); line(22, 10, 22, 14)
            }
            Mark.DANCE -> {
                line(2, 16, 5, 16); line(5, 16, 9, 8); line(9, 8, 14, 18)
                line(14, 18, 18, 5); line(18, 5, 22, 5)
                ring(5, 6, 1); ring(21, 17, 1)
            }
            Mark.PAD -> {
                line(4, 7, 20, 7); line(4, 7, 1, 17); line(20, 7, 23, 17)
                line(1, 17, 4, 20); line(20, 20, 23, 17); line(4, 20, 8, 16)
                line(8, 16, 16, 16); line(16, 16, 20, 20)
                line(6, 11, 10, 11); line(8, 9, 8, 13)
                drawCircle(tint, 1.25f * k, p(17, 11))
            }
            Mark.INFO -> {
                ring(12, 12, 9); line(12, 11, 12, 17)
                drawCircle(tint, 1.3f * k, p(12, 7))
            }
            Mark.CHEVRON -> { line(9, 6, 15, 12); line(15, 12, 9, 18) }
            Mark.VIA -> {
                ring(5, 17, 3); ring(19, 7, 3); line(8, 17, 14, 17); line(14, 17, 14, 7)
                line(14, 7, 16, 7)
            }
        }
    }
}

@Composable
internal fun Registration(modifier: Modifier = Modifier) {
    Canvas(modifier.height(8.dp)) {
        val unit = size.height / 8f
        for (i in 0..4) {
            val x = i * 5 * unit
            drawRect(if (i < 2) Copper else Rail, Offset(x, 0f), Size(3 * unit, size.height))
        }
        if (size.width > 32 * unit) {
            drawLine(Rail, Offset(32 * unit, center.y), Offset(size.width, center.y), unit)
        }
    }
}

@Composable
internal fun DeckTitle(
    text: String, modifier: Modifier = Modifier, compact: Boolean = false, color: Color = White,
) {
    Text(
        text, modifier.semantics { heading() }, color = color, fontFamily = DisplayFont,
        fontSize = if (compact) 24.sp else 34.sp, lineHeight = if (compact) 26.sp else 36.sp,
        fontWeight = FontWeight.Black, letterSpacing = .2.sp,
    )
}

@Composable
internal fun StatusLamp(text: String, active: Boolean, modifier: Modifier = Modifier, lampColor: Color = Ice) {
    Row(
        modifier.clip(KeyShape).background(Hull).padding(horizontal = 8.dp, vertical = 5.dp),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Canvas(Modifier.size(8.dp)) {
            val radius = size.minDimension * .43f
            drawCircle(if (active) lampColor else Rail, radius)
            if (active) drawCircle(White.copy(alpha = .67f), radius * .29f, center - Offset(1f, 1f))
            else drawCircle(Hull, radius * .57f)
        }
        InstrumentLabel(text, color = if (active) lampColor else Mist, cap = 1)
    }
}

@Composable
internal fun PanelStripe(modifier: Modifier = Modifier, accent: Color = Oxide) {
    Canvas(modifier.height(5.dp)) {
        val u = size.height
        val run = minOf(size.width * .28f, u * 8f)
        drawPath(Path().apply {
            moveTo(0f, 0f); lineTo(run, 0f); lineTo(run - u, u); lineTo(0f, u); close()
        }, accent)
        drawLine(Rail, Offset(run + 4f, u * .28f), Offset(size.width, u * .28f), 1.dp.toPx())
    }
}

@Composable
internal fun Section(label: String, index: String? = null) {
    Row(
        Modifier.fillMaxWidth().padding(top = 4.dp),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        if (index != null) InstrumentLabel(index, color = Copper, cap = 1)
        Text(
            label, Modifier.semantics { heading() }, color = White, fontFamily = DisplayFont,
            fontWeight = FontWeight.Bold, fontSize = 23.sp, lineHeight = 25.sp,
        )
        Registration(Modifier.weight(1f))
    }
}
