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
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.selected as semanticsSelected
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

internal val Hull = Color(0xFF09151D)
internal val Bay = Color(0xFF10232D)
internal val Steel = Color(0xFF1B3540)
internal val Rail = Color(0xFF37545E)
internal val KeyEdge = Color(0xFF587A85)
internal val Dim = Color(0xFF829399)
internal val White = Color(0xFFFAF5E9)
internal val Mist = Color(0xFFAFBFC3)
internal val Copper = Color(0xFFFF994F)
internal val Ice = Color(0xFF75E2E0)
internal val Coral = Color(0xFFFF7768)
internal val Amber = Color(0xFFFFCD76)
internal val KeyShape = CutCornerShape(topStart = 3.dp, topEnd = 9.dp, bottomEnd = 3.dp, bottomStart = 9.dp)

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
    icon: Mark? = null, tint: Color = White, onClick: () -> Unit,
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
        modifier.clip(KeyShape).background(surface).border(1.dp, edge, KeyShape)
            .semantics { if (selected) this.semanticsSelected = true }
            .clickable(enabled = enabled, role = Role.Button, onClick = onClick)
            .heightIn(min = 48.dp).padding(horizontal = 9.dp, vertical = 8.dp),
        horizontalArrangement = Arrangement.Center, verticalAlignment = Alignment.CenterVertically,
    ) {
        if (icon != null) {
            Glyph(icon, ink, 18.dp)
            Spacer(Modifier.width(7.dp))
        }
        Text(
            label, color = ink, fontSize = 15.sp, lineHeight = 18.sp, textAlign = TextAlign.Center,
            fontWeight = FontWeight.Bold,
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

internal enum class Mark { MENU, MAP, STICK, CLOSE, CENTER, HOME, LINK, PLAY, BLOCK, VIA }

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
