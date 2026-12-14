package app.bb8.rewrite.mapping

import app.bb8.rewrite.core.CellKnowledge
import app.bb8.rewrite.core.Impact
import app.bb8.rewrite.core.MapView
import app.bb8.rewrite.core.Point
import app.bb8.rewrite.core.Pose
import app.bb8.rewrite.core.Segment
import app.bb8.rewrite.core.World
import app.bb8.rewrite.core.Zone
import kotlin.math.cos
import kotlin.math.max
import kotlin.math.min
import kotlin.math.sin

/**
 * Evidence for a contact-only robot. No rays of free space, guessed odometry, or synthetic
 * walls enter the set of traversed centers. Single-writer: feed timestamped events in order.
 * The position prior is the BB-8 shell (~35 mm radius, docs/07); the remaining tolerances
 * are conservative starting points for a floor trial, not measurements of this device.
 *
 * The lattice is centered on home (0,0). A visited center means that the robot passed there
 * to grid precision, not that every part of the square is clear for a second robot. Controller
 * guards must still reject stale telemetry and stop when position uncertainty grows too high.
 */
class EvidenceMap : World {
    val cellSizeM: Double get() = STEP
    val robotRadiusM: Double get() = BODY
    var needsAnchor: Boolean = false
        private set

    private val floor = linkedMapOf<Int, Visit>()
    private val touches = mutableListOf<Touch>()
    private val zones = mutableListOf<Zone>()
    private val links = mutableListOf<Segment>()
    private val nearby = HashMap<Int, MutableList<Touch>>()
    private val tentative = hashSetOf<Int>()
    private val linkCells = hashSetOf<Int>()

    private var epoch: Long? = null
    private var survey = 0
    private var last: Pose? = null
    private var lastSampleMs = 0L
    private var now = 0L
    private var lastExpiry = 0L
    private var version = 0L
    private var cached: MapView? = null
    private var projected: TrailView? = null

    override fun revision(): Long = version

    override fun classify(center: Point): CellKnowledge {
        if (!inside(center)) return CellKnowledge.BLOCKED
        val cell = key(center)
        // Zones are operator decisions, not observations. They survive contradictory sweeps.
        for (zone in zones) {
            if (within(zone.center, center, zone.radiusM + BODY)) return CellKnowledge.BLOCKED
        }
        nearby[cell]?.let { local ->
            for (touch in local) {
                if (within(touch.at, center, touch.exclusionM)) {
                    return CellKnowledge.BLOCKED
                }
            }
        }
        return if (!needsAnchor && floor.containsKey(cell)) CellKnowledge.MEASURED else CellKnowledge.UNKNOWN
    }

    /**
     * Exact capsule-vs-disc veto in addition to the planner's lattice walk. A segment can
     * graze a corner of an exclusion between two clear samples. The margin is EXTRA
     * localization error, never a second body radius. Hypotheses still only veto probes.
     */
    override fun permitsSegment(a: Point, b: Point, marginM: Double): Boolean {
        if (needsAnchor || epoch == null || !inside(a) || !inside(b) || !marginM.isFinite() || marginM < 0.0) return false
        if (touches.isEmpty() && zones.isEmpty()) return true
        val segment = Segment(a, b)
        for (zone in zones) {
            if (within(zone.center, segment, zone.radiusM + BODY + marginM)) return false
        }
        for (touch in touches) {
            if (within(touch.at, segment, touch.exclusionM + marginM)) return false
        }
        return true
    }

    override fun mayProbe(center: Point): Boolean {
        if (needsAnchor || epoch == null) return false
        return when (classify(center)) {
            CellKnowledge.BLOCKED -> false
            CellKnowledge.MEASURED -> true
            CellKnowledge.UNKNOWN -> key(center) !in tentative
        }
    }

    /** A collision is *not* a request to drive again. Its effect on planning is purely local. */
    fun impact(event: Impact) {
        if (!accept(event.pose, event.nowMs) || !event.headingRad.isFinite()) return
        // The only available bearing is the direction of approach. Project to the shell,
        // not another cell ahead; this is not a measured range or a surface normal.
        val d = BODY
        val at = Point(
            event.pose.point.x + d * sin(event.headingRad),
            event.pose.point.y + d * cos(event.headingRad),
        )
        if (!inside(at)) return
        val sigma = event.pose.uncertaintyM
        // A packet burst or repeated pokes at the same place are NOT independent support.
        // Keep the first position as anchor: a rolling average would let a noisy cluster walk.
        val existing = touches.firstOrNull {
            at.distance(it.at) <= max(BODY, 1.5 * max(sigma, it.sigmaM)) &&
                cos(event.headingRad - it.heading) > SAME_APPROACH
        }
        if (existing != null) {
            existing.observed = now
        } else {
            if (touches.size >= MAX_TOUCHES) {
                val dropped = touches.removeAt(touches.indices.minBy { touches[it].observed })
                removeObsoleteFloor(dropped.at)
            }
            touches.add(Touch(at, event.headingRad, sigma, now, survey))
        }
        // A newly blocked cell cannot turn free just because the contact expires later.
        val obstacle = existing?.at ?: at
        val removed = removeObsoleteFloor(obstacle)
        if (existing == null || removed) {
            rebuild()
            invalidate()
        }
        // Don't imply the unseen part of the bounce was a straight, verified traversal.
        last = null
    }

    /** Feed actual locator samples only. A missing, implausible or uncertain interval is a break. */
    fun observe(pose: Pose, nowMs: Long) {
        if (!accept(pose, nowMs)) return
        val prev = last
        val gap = nowMs - lastSampleMs
        val p = pose.point
        // A degree of discontinuity even a very quick short roll cannot explain.
        if (prev != null && p.distance(prev.point) > 0.35 + 1.5 * gap / 1000.0) {
            suspendAnchor()
            return
        }
        val connected = prev != null && gap in 1L..MAX_BRIDGE_MS &&
            p.distance(prev.point) <= min(0.20, 1.2 * gap / 1000.0 + 2 * LOCATOR_QUANTUM)
        val a = if (connected) prev!!.point else p
        val sigma = if (connected) max(pose.uncertaintyM, prev!!.uncertaintyM) else pose.uncertaintyM
        last = pose
        lastSampleMs = now
        // Retain a supercover of the actual centerline. As uncertainty grows the additional
        // trusted strip shrinks to zero. One diagonal must not fragment into disconnected dots.
        val support = max(HALF_DIAGONAL, BODY - sigma - LOCATOR_QUANTUM)
        var changed = false
        var crossed = false
        val segment = Segment(a, p)
        cellsNear(segment, support) { id ->
            val previous = floor[id]
            if (previous == null) {
                if (floor.size < MAX_VISITS) {
                    floor[id] = Visit(now, sigma)
                    projected = projected?.append(id)
                    changed = true
                    if (id in linkCells) crossed = true
                }
            } else {
                previous.observed = now
                previous.sigmaM = sigma
            }
        }
        // Clear only on an actual later pass through the contact itself. A stationary robot
        // against a wall, a telemetry jump and a low-confidence trace are not counterexamples.
        if (!connected) for (touch in touches) touch.breakSweep()
        val lost = connected && touches.removeAll { it.refutedBy(segment, sigma, now) }
        if (lost || crossed) rebuild()
        if (changed || lost || crossed) invalidate()
    }

    /** Mark a circular area in physical meters; footprint inflation is separate from the UI radius. */
    fun setNoGo(point: Point, radiusM: Double) {
        if (!inside(point) || !validRadius(radiusM)) return
        val zone = Zone(point, radiusM)
        val at = zones.indexOfFirst { it.center == point }
        if (at >= 0) {
            if (zones[at] == zone) return
            zones[at] = zone
        } else {
            if (zones.size >= MAX_ZONES) return
            zones.add(zone)
        }
        invalidate()
    }

    fun clearNoGo(point: Point) {
        if (!inside(point)) return
        val match = zones.filter { it.center.distance(point) <= it.radiusM + HALF_DIAGONAL }
            .minByOrNull { it.center.distance(point) } ?: return
        zones.remove(match)
        invalidate()
    }

    /** Lists are independent of subsequent sensor updates. Visited is an unordered set of centers. */
    fun snapshot(): MapView = cached ?: MapView(
        visited = projected ?: TrailView.from(floor.keys).also { projected = it },
        contacts = touches.map { it.at },
        hypotheses = links.toList(),
        noGo = zones.toList(),
        revision = version,
    ).also { cached = it }

    fun reset() {
        floor.clear()
        projected = null
        touches.clear()
        zones.clear()
        epoch = null
        survey = 0
        last = null
        now = 0L
        lastExpiry = 0L
        needsAnchor = false
        rebuild()
        invalidate()
    }

    /** No pose, motion command, plan, or clock origin is saved. */
    fun encode(): ByteArray = MapArchive.encode(floor, touches, zones, now)

    /** CRC / version / range failures leave the old map intact. A valid file is preview-only. */
    fun restore(bytes: ByteArray): Boolean {
        val data = MapArchive.decode(bytes) ?: return false
        reset()
        floor.putAll(data.floor)
        touches.addAll(data.touches)
        survey = touches.maxOfOrNull { it.survey } ?: 0
        zones.addAll(data.zones)
        needsAnchor = true
        rebuild()
        return true
    }

    /**
     * Only call after the operator confirms the physical origin AND marked forward direction,
     * and the runtime has rebased fresh locator coordinates to that known frame. A file or
     * reconnect alone cannot establish a pose. The next segment never bridges the old epoch.
     */
    fun confirmHome(pose: Pose, nowMs: Long): Boolean {
        if (!validPose(pose) || pose.uncertaintyM > BODY || pose.point.distance(ORIGIN) > 0.08 ||
            nowMs < 0 || nowMs > MAX_TIME || nowMs < now) return false
        // An archive has negative relative stamps and no live epoch; rebase those exactly once.
        if (needsAnchor && epoch == null) {
            for (v in floor.values) v.observed += nowMs
            for (t in touches) t.observed += nowMs
        }
        epoch = pose.epoch
        survey++
        needsAnchor = false
        last = null
        invalidate()
        observe(pose, nowMs)
        return !needsAnchor
    }

    private fun accept(pose: Pose, time: Long): Boolean {
        if (needsAnchor || time < now || time > MAX_TIME) return false
        if (epoch != null && epoch != pose.epoch) {
            suspendAnchor()
            return false
        }
        if (pose.uncertaintyM > MAX_ERROR_M) {
            suspendAnchor()
            return false
        }
        if (!validPose(pose)) {
            last = null
            return false
        }
        epoch = pose.epoch
        now = time
        if (now - lastExpiry >= EXPIRY_CHECK_MS) {
            lastExpiry = now
            val expired = touches.removeAll {
                if (now - it.observed < TOUCH_TTL_MS) return@removeAll false
                // Expiry can make the site unknown, but cannot authorize a route through it.
                removeObsoleteFloor(it.at)
                true
            }
            val stale = floor.entries.removeAll { now - it.value.observed >= FLOOR_TTL_MS }
            if (stale) projected = null
            if (expired) rebuild()
            if (expired || stale) invalidate()
        }
        return true
    }

    private fun suspendAnchor() {
        needsAnchor = true
        last = null
        invalidate()
    }

    private fun invalidate() {
        cached = null
        version++
    }

    private fun removeObsoleteFloor(p: Point): Boolean {
        var removed = false
        cellsNear(Segment(p, p), BODY + LOCATOR_QUANTUM / 2) { if (floor.remove(it) != null) removed = true }
        if (removed) projected = null
        return removed
    }

    private fun rebuild() {
        nearby.clear()
        tentative.clear()
        linkCells.clear()
        links.clear()
        for (touch in touches) {
            cellsNear(Segment(touch.at, touch.at), BODY + 0.005 + HALF_DIAGONAL) {
                nearby.getOrPut(it) { mutableListOf() }.add(touch)
            }
        }
        links.addAll(proposeLinks(touches, floor))
        for (link in links) {
            cellsNear(link, BODY + HALF_DIAGONAL) { tentative.add(it) }
            cellsNear(link, HALF_DIAGONAL) { linkCells.add(it) }
        }
    }
}

/**
 * Published lists are immutable prefixes. Sensor updates only write the next slot and create
 * a view with a new length. Deletion, expiry and reset detach the entire buffer. Thus adding
 * a cell doesn't allocate a Point for every square the robot has ever visited, and editing a
 * no-go zone doesn't force Compose to regenerate the floor layer.
 */
private class TrailView private constructor(
    private val points: Array<Point?>,
    override val size: Int,
) : AbstractList<Point>(), RandomAccess {
    override fun get(index: Int): Point {
        if (index !in 0 until size) throw IndexOutOfBoundsException()
        return checkNotNull(points[index])
    }

    fun append(id: Int): TrailView {
        val buffer = if (size == points.size) points.copyOf(size * 2) else points
        buffer[size] = position(id)
        return TrailView(buffer, size + 1)
    }

    companion object {
        fun from(keys: Set<Int>): TrailView {
            val buffer = arrayOfNulls<Point>(max(32, keys.size))
            var i = 0
            for (id in keys) buffer[i++] = position(id)
            return TrailView(buffer, i)
        }
    }
}
