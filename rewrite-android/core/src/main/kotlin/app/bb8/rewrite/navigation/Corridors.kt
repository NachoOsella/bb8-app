package app.bb8.rewrite.navigation

import app.bb8.rewrite.core.CellKnowledge
import app.bb8.rewrite.core.Point
import app.bb8.rewrite.core.World
import java.util.PriorityQueue
import kotlin.math.abs
import kotlin.math.ceil
import kotlin.math.floor
import kotlin.math.min

/** Same nearest-cell, origin-centred lattice as EvidenceMap. Units throughout are metres. */
internal const val CELL_M = 0.025
internal const val MAX_PROBE_M = 0.42
// Reserve 3 cm of steering margin for a real (quantized) staging pose.
private const val PREVIEW_PROBE_M = MAX_PROBE_M - 0.03
private const val KNOWN_COST = 0.20
internal const val MAX_PATH_M = 20.0

internal fun Point.valid() = x in -50.0..50.0 && y in -50.0..50.0

private data class Cell(val x: Int, val y: Int) {
    constructor(p: Point) : this(index(p.x), index(p.y))
    fun center() = Point(x * CELL_M, y * CELL_M)

    companion object {
        private fun index(m: Double) = floor(m / CELL_M + 0.5).toInt()
    }
}

/**
 * Freeze a thin strip of measured ground at approval time. The map receives
 * new telemetry *before* each controller update. It must not be possible to
 * drift into fresh cells, paint them as measured, and use them as shortcuts.
 * Memory is bounded by the approved path length, not the size of the room.
 */
internal class ApprovedFloor(world: World, points: List<Point>, probeLast: Boolean) {
    private val known = HashSet<Cell>()

    init {
        val end = if (probeLast) points.lastIndex - 1 else points.lastIndex
        for (i in 1..end) {
            val a = points[i - 1]
            val b = points[i]
            val steps = ceil(a.distance(b) / (CELL_M * 0.5)).toInt().coerceAtLeast(1)
            for (j in 0..steps) {
                val t = j.toDouble() / steps
                val cell = Cell(Point(a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t))
                for (x in cell.x - 1..cell.x + 1) for (y in cell.y - 1..cell.y + 1) {
                    val c = Cell(x, y)
                    if (c !in known && world.classify(c.center()) == CellKnowledge.MEASURED) known.add(c)
                }
            }
        }
    }

    // Quantization or coasting can put a sample just across the cell edge.
    // Allow this *already occupied* cell only for a correction back into the
    // original strip. It does not become a new permitted steering target.
    inner class Current(private val world: World, p: Point) : World by world {
        private val occupied = Cell(p)
        val rejoining = occupied !in known
        fun approved(target: Point) = Cell(target) in known
        override fun classify(center: Point): CellKnowledge {
            val live = world.classify(center)
            return if (live == CellKnowledge.MEASURED && Cell(center) != occupied && !approved(center)) {
                CellKnowledge.UNKNOWN
            } else live
        }
    }
}

/**
 * Validate the segment, not just its ends. Cover every crossed cell on the
 * evidence grid. At a vertex also test both side cells: a line between two
 * diagonally touching pixels is not a verified passage. The intermediate
 * samples additionally cover continuous masks (e.g. a user exclusion disc).
 * World already inflates obstacles, so do not shrink a swept lane a second time.
 */
internal fun clearLine(
    world: World, a: Point, b: Point, probe: Boolean = false, marginM: Double = 0.0,
): Boolean {
    if (!a.valid() || !b.valid() || !world.permitsSegment(a, b, marginM)) return false
    fun admits(p: Point): Boolean = if (probe) {
        world.classify(p) != CellKnowledge.BLOCKED && world.mayProbe(p)
    } else {
        world.classify(p) == CellKnowledge.MEASURED
    }
    if (!admits(a) || !admits(b)) return false
    val dx = b.x - a.x
    val dy = b.y - a.y
    val first = Cell(a)
    val last = Cell(b)
    var x = first.x
    var y = first.y
    val sx = last.x.compareTo(first.x)
    val sy = last.y.compareTo(first.y)
    if (!admits(first.center())) return false
    while (x != last.x || y != last.y) {
        val tx = if (x == last.x) Double.POSITIVE_INFINITY else ((x + sx * 0.5) * CELL_M - a.x) / dx
        val ty = if (y == last.y) Double.POSITIVE_INFINITY else ((y + sy * 0.5) * CELL_M - a.y) / dy
        when {
            abs(tx - ty) < 1e-9 -> {
                if (!admits(Cell(x + sx, y).center()) || !admits(Cell(x, y + sy).center())) return false
                x += sx
                y += sy
            }
            tx < ty -> x += sx
            else -> y += sy
        }
        if (!admits(Cell(x, y).center())) return false
    }
    val steps = ceil(a.distance(b) / (0.5 * CELL_M)).toInt()
    for (i in 1 until steps) {
        val t = i.toDouble() / steps
        if (!admits(Point(a.x + t * dx, a.y + t * dy))) return false
    }
    return true
}

internal data class Leg(val points: List<Point>, val probing: Boolean)

/**
 * A bounded search over measured robot centres. For a measured destination
 * this is A*. For exploration we minimize the length of the uncertain gap,
 * plus a smaller cost for getting there along familiar ground. No edge of
 * the search graph goes through unknown cells. Only the final, labelled,
 * short straight test can leave that graph.
 */
internal class Corridors(private val world: World, private val marginM: Double) {
    private class Node(val cell: Cell, val previous: Node?, val cost: Double, val priority: Double)

    private val evidence = HashMap<Cell, CellKnowledge>()
    private var remainingNodes = 16_000 // shared by all legs of one preview
    private var smoothingBudget = 512
    private fun known(cell: Cell) =
        evidence.getOrPut(cell) {
            val p = cell.center()
            if (world.permitsSegment(p, p, marginM)) world.classify(p) else CellKnowledge.BLOCKED
        } == CellKnowledge.MEASURED

    private fun clear(a: Point, b: Point, probe: Boolean = false) =
        clearLine(world, a, b, probe, marginM)

    fun find(
        start: Point,
        goal: Point,
        probing: Boolean,
        excluded: (Point, Point) -> Boolean,
    ): Leg? {
        if (start.distance(goal) > MAX_PATH_M) return null
        if (!probing && clear(start, goal) && !excluded(start, goal)) {
            return Leg(listOf(start, goal), false)
        }
        val source = Cell(start)
        val destination = Cell(goal)
        if (!known(source) || !clear(start, source.center())) return null
        if (!probing && (!known(destination) || !clear(destination.center(), goal))) return null

        val todo = PriorityQueue(compareBy<Node>({ it.priority }, { it.cost }, { it.cell.x }, { it.cell.y }))
        val best = HashMap<Cell, Node>()
        fun offer(cell: Cell, parent: Node?, cost: Double) {
            if (cost > MAX_PATH_M || cost >= (best[cell]?.cost ?: Double.POSITIVE_INFINITY) - 1e-9) return
            val priority = cell.center().distance(goal) + cost
            val node = Node(cell, parent, cost, priority)
            best[cell] = node
            todo.add(node)
        }

        var candidate: Node? = null
        var probeEnd: Point? = null
        var bestScore = Double.POSITIVE_INFINITY
        offer(source, null, 0.0)
        while (todo.isNotEmpty() && remainingNodes > 0) {
            val node = todo.remove()
            val cell = node.cell
            if (best[cell] !== node) continue
            // Every possible successor scores at least KNOWN_COST times
            // this A* priority by triangle inequality. Do not take the
            // first valid ray: a measured detour can get much closer.
            if (probing && node.priority * KNOWN_COST >= bestScore) break
            remainingNodes--
            if (!probing && cell == destination) {
                val route = simplify(start, node, goal, excluded) ?: return null
                return Leg(route, false)
            }
            if (probing) {
                val stage = if (cell == source) start else cell.center()
                val score = stage.distance(goal) + node.cost * KNOWN_COST
                if (score < bestScore) {
                    val end = testRay(stage, goal)
                    if (end != null && !excluded(stage, end)) {
                        candidate = node
                        probeEnd = end
                        bestScore = score
                    }
                }
            }
            for (ix in -1..1) for (iy in -1..1) {
                if (ix == 0 && iy == 0) continue
                val other = Cell(cell.x + ix, cell.y + iy)
                if (!known(other)) continue
                val diagonal = ix != 0 && iy != 0
                if (diagonal && (!known(Cell(cell.x + ix, cell.y)) || !known(Cell(cell.x, cell.y + iy)))) {
                    continue
                }
                val cost = node.cost + if (diagonal) 1.4142135623730951 * CELL_M else CELL_M
                if (cost >= (best[other]?.cost ?: Double.POSITIVE_INFINITY) - 1e-9) continue
                if (excluded(cell.center(), other.center()) ||
                    !world.permitsSegment(cell.center(), other.center(), marginM)) continue
                offer(other, node, cost)
            }
        }
        val staging = candidate ?: return null
        val knownPath = if (staging.cell == source) listOf(start) else {
            simplify(start, staging, staging.cell.center(), excluded) ?: return null
        }
        return Leg(knownPath + checkNotNull(probeEnd), true)
    }

    private fun testRay(stage: Point, target: Point): Point? {
        val gap = stage.distance(target)
        if (gap < CELL_M) return null
        val scale = min(gap, PREVIEW_PROBE_M) / gap
        fun at(t: Double) = Point(stage.x + (target.x - stage.x) * t, stage.y + (target.y - stage.y) * t)
        // Begin at the frontier facing the user's mark, never the far side
        // of a room, or a random direction selected just to keep rolling.
        if (world.classify(at(min(scale, CELL_M / gap))) != CellKnowledge.UNKNOWN) return null
        val end = if (scale >= 1.0) target else at(scale)
        if (world.classify(end) != CellKnowledge.UNKNOWN || !clear(stage, end, true)) return null
        return end
    }

    /** String-pull within each via leg separately, with bounded lookahead. */
    private fun simplify(
        start: Point, last: Node, goal: Point, excluded: (Point, Point) -> Boolean,
    ): List<Point>? {
        val raw = ArrayList<Point>()
        var node: Node? = last
        while (node != null) {
            raw.add(node.cell.center())
            node = node.previous
        }
        raw.reverse()
        raw.add(goal)
        val result = arrayListOf(start)
        var i = 0
        while (i < raw.size) {
            val a = result.last()
            var j = min(raw.lastIndex, i + 32)
            while (j >= i && (!clear(a, raw[j]) || excluded(a, raw[j]))) j--
            if (j < i) return null
            if (raw[j] != a) {
                // Do not force a stop solely because we bounded lookahead.
                if (result.size >= 2) {
                    val before = result[result.lastIndex - 1]
                    if (clear(before, raw[j]) && !excluded(before, raw[j])) {
                        result.removeAt(result.lastIndex)
                    }
                }
                result.add(raw[j])
            }
            i = j + 1
        }
        return removeStairSteps(result, excluded)
    }

    /**
     * A single taught diagonal can turn into a staircase of cell centres.
     * Replace pairs of corners with one point between them when BOTH
     * resulting segments remain measured. This is per leg, so it can never
     * erase a via point or move the agreed launch point of a probe.
     */
    private fun removeStairSteps(
        path: MutableList<Point>, excluded: (Point, Point) -> Boolean,
    ): List<Point> {
        var i = 1
        while (i + 2 <= path.lastIndex && smoothingBudget > 0) {
            val a = path[i - 1]
            val b = path[i]
            val c = path[i + 1]
            val d = path[i + 2]
            var merged = false
            for (t in doubleArrayOf(0.5, 0.25, 0.75, 0.125, 0.375, 0.625, 0.875)) {
                if (--smoothingBudget < 0) break
                val q = Point(b.x + t * (c.x - b.x), b.y + t * (c.y - b.y))
                if (clear(a, q) && clear(q, d) && !excluded(a, q) && !excluded(q, d)) {
                    path[i] = q
                    path.removeAt(i + 1)
                    merged = true
                    break
                }
            }
            if (merged) i = maxOf(1, i - 1) else i++
        }
        return path
    }
}
