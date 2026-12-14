package app.bb8.rewrite.ui

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.unit.IntSize
import app.bb8.rewrite.core.MapView
import app.bb8.rewrite.core.Point
import kotlin.math.roundToInt

internal fun coordinates(point: Point): String =
    "X ${(point.x * 100).roundToInt()} cm    Y ${(point.y * 100).roundToInt()} cm"

/** World +Y is forward. It appears towards the top of the portrait display. */
internal data class ViewBounds(
    val center: Point = Point(0.0, 0.0),
    val spanM: Double = 2.0,
) {
    fun world(screen: Offset, size: IntSize) = Point(
        center.x + (screen.x - size.width / 2.0) * spanM / size.width,
        center.y - (screen.y - size.height / 2.0) * spanM / size.width,
    )

    fun gesture(size: IntSize, pivot: Offset, pan: Offset, zoom: Float): ViewBounds {
        if (size.width < 1 || size.height < 1 || !zoom.isFinite() || zoom <= 0f ||
            !pivot.x.isFinite() || !pivot.y.isFinite() || !pan.x.isFinite() || !pan.y.isFinite()
        ) return this
        val anchor = world(pivot, size)
        val span = (spanM / zoom).coerceIn(.40, 30.0)
        val x = anchor.x - (pivot.x + pan.x - size.width / 2.0) * span / size.width
        val y = anchor.y + (pivot.y + pan.y - size.height / 2.0) * span / size.width
        return ViewBounds(Point(x.coerceIn(-30.0, 30.0), y.coerceIn(-30.0, 30.0)), span)
    }

    companion object {
        fun fit(map: MapView, robot: Point?, size: IntSize): ViewBounds {
            if (size.width < 1 || size.height < 1) return ViewBounds()
            var left = 0.0
            var right = 0.0
            var top = 0.0
            var bottom = 0.0
            fun include(point: Point, padding: Double = 0.0) {
                left = minOf(left, point.x - padding)
                right = maxOf(right, point.x + padding)
                top = maxOf(top, point.y + padding)
                bottom = minOf(bottom, point.y - padding)
            }
            map.visited.forEach { include(it) }
            map.contacts.forEach { include(it) }
            map.noGo.forEach { include(it.center, it.radiusM) }
            robot?.let { include(it) }
            val span = maxOf(1.6, (right - left) / .72, (top - bottom) * size.width / size.height / .72)
            return ViewBounds(Point((left + right) / 2, (top + bottom) / 2), span.coerceAtMost(30.0))
        }
    }
}

/** Snapshot the world bounds on entry, not every frame. Touch targets must not drift. */
internal class PlotCamera {
    var view by mutableStateOf(ViewBounds())
    private var initialized = false
    private var previousEpoch: Long? = null

    fun prepare(size: IntSize, epoch: Long?, map: MapView, robot: Point?) {
        if (size.width < 1 || size.height < 1) return
        if (initialized && epoch == previousEpoch) return
        initialized = true
        previousEpoch = epoch
        // Opening the joystick or editing tray may change viewport height. Retain the
        // user's pan/zoom in that case; only a new coordinate frame fits automatically.
        view = ViewBounds.fit(map, robot, size)
    }
}
