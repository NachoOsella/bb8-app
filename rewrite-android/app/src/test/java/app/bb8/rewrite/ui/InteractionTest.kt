package app.bb8.rewrite.ui

import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.unit.IntSize
import app.bb8.rewrite.UiState
import app.bb8.rewrite.core.MapView
import app.bb8.rewrite.core.Order
import app.bb8.rewrite.core.OrderKind
import app.bb8.rewrite.core.Point
import app.bb8.rewrite.core.Pose
import app.bb8.rewrite.core.Segment
import app.bb8.rewrite.core.Zone
import app.bb8.rewrite.mapping.EvidenceMap
import app.bb8.rewrite.navigation.Navigator
import app.bb8.rewrite.sim.buildPracticeRoute
import kotlin.math.abs
import kotlin.random.Random
import org.junit.Assert.*
import org.junit.Test

class InteractionTest {
    @Test fun spokenMapSummarySeparatesContactsFromPossibleWalls() {
        val a = Point(.2, .3)
        val b = Point(.4, .3)
        val map = MapView(contacts = listOf(a, b), hypotheses = listOf(Segment(a, b)), noGo = listOf(Zone(a, .16)))
        assertEquals("Mapa de la habitación. 2 contactos, 1 posible pared, 1 zona excluida.", map.spokenSummary())
        assertEquals("Mapa de la habitación. 0 contactos, 0 posibles paredes, 0 zonas excluidas.", MapView().spokenSummary())
    }

    @Test fun visibleLabelsKeepContrastOnTheActualButtonAndInstrumentSurfaces() {
        fun ratio(a: Color, b: Color): Float {
            val l = a.luminance()
            val r = b.luminance()
            return (maxOf(l, r) + .05f) / (minOf(l, r) + .05f)
        }
        for (ink in listOf(White, Mist, Ice, Amber, Coral, Copper)) {
            for (plate in listOf(Hull, Bay, Steel)) {
                assertTrue("Low contrast: $ink / $plate", ratio(ink, plate) >= 4.5f)
            }
        }
        assertTrue(ratio(Dim, Bay) >= 4.5f)
        assertTrue(ratio(Color(0xFF2E100D), Coral) >= 4.5f)
        assertTrue(ratio(FloorInk, Bay) >= 3f)
        assertTrue(ratio(KeyEdge, Bay) >= 3f)
    }

    @Test fun nonTouchStepsTrackTheSameScaleBarAtEveryZoom() {
        val size = IntSize(1080, 1092)
        val pivot = Offset(540f, 546f)
        for (span in listOf(.4, 1.0, 2.0, 4.0, 6.0, 12.0, 30.0)) {
            val view = ViewBounds(Point(-.3, .4), span)
            val ppm = (size.width / span).toFloat()
            val step = gridStep(ppm / 3f)
            val next = view.gesture(size, pivot, Offset(-step * ppm, step * ppm), 1f)
            assertEquals(view.center.x + step, next.center.x, .00001)
            assertEquals(view.center.y + step, next.center.y, .00001)
            val zoomed = next.gesture(size, pivot, Offset.Zero, 2f)
            assertTrue(next.center.distance(zoomed.center) < .00001)
            assertEquals("X -30 cm    Y 40 cm", coordinates(view.center))
        }
    }

    @Test fun panAndPinchKeepTheGroundUnderTheFingers() {
        val random = Random(206)
        repeat(25_000) {
            val size = IntSize(random.nextInt(240, 1600), random.nextInt(140, 2200))
            val center = Point(random.nextDouble(-1.0, 1.0), random.nextDouble(-1.0, 1.0))
            val view = ViewBounds(center, random.nextDouble(.4, 2.8))
            val pivot = Offset(random.nextFloat() * size.width, random.nextFloat() * size.height)
            val pan = Offset(random.nextFloat() * 40 - 20, random.nextFloat() * 40 - 20)
            val next = view.gesture(size, pivot, pan, .45f + random.nextFloat() * 2f)
            assertTrue(view.world(pivot, size).distance(next.world(pivot + pan, size)) < 1e-5)
            assertTrue(next.spanM in .4..30.0)
            assertTrue(view.world(Offset.Zero, size).y > center.y)
            assertTrue(view.world(Offset.Zero, size).x < center.x)
        }
    }

    @Test fun invalidTransformIsIgnored() {
        val v = ViewBounds()
        assertEquals(v, v.gesture(IntSize.Zero, Offset.Zero, Offset.Zero, 1f))
        assertEquals(v, v.gesture(IntSize(360, 480), Offset.Zero, Offset.Zero, Float.NaN))
        assertEquals(v, v.gesture(IntSize(360, 480), Offset(Float.NaN, 0f), Offset.Zero, 2f))
    }

    @Test fun cameraFitsTheFloorButDoesNotDriftAsNewMeasurementsArrive() {
        for (size in listOf(IntSize(320, 216), IntSize(360, 395), IntSize(1080, 1400), IntSize(540, 400))) {
            val floor = listOf(Point(-.6, 1.4), Point(.6, .0), Point(.0, .0), Point(.5, .435))
            val camera = PlotCamera()
            camera.prepare(size, 9, MapView(visited = floor), floor.first())
            val view = camera.view
            for (p in floor) {
                assertTrue(abs(p.x - view.center.x) < view.spanM * .37)
                assertTrue(abs(p.y - view.center.y) < view.spanM * .37 * size.height / size.width)
            }
            val far = Point(2.0, 3.0)
            val updated = MapView(visited = floor + far)
            camera.prepare(size, 9, updated, far)
            assertEquals(view, camera.view)
            camera.prepare(IntSize(size.width, size.height - 30), 9, updated, far)
            assertEquals(view, camera.view) // an overlay may resize the viewport
            camera.prepare(size, 10, updated, far)
            assertNotEquals(view, camera.view)
        }
    }

    @Test fun stopInvalidatesTheHeldFingerEvenIfItMovesAgain() {
        val stick = StickLease()
        val old = stick.acquire()
        assertFalse(stick.update(old, Offset.Zero))
        assertTrue(stick.update(old, Offset(1.2f, -1f)))
        assertEquals(1f, stick.vector!!.getDistance(), 1e-5f)
        assertTrue(stick.cancel())
        assertFalse(stick.update(old, Offset(.2f, -.8f)))
        assertNull(stick.vector)
        val next = stick.acquire()
        assertTrue(stick.update(next, Offset(.8f, .0f)))
        assertFalse(stick.cancel(old))
        assertEquals(Offset(.8f, .0f), stick.vector)
        assertTrue(stick.cancel(next))
        assertFalse(stick.update(next, Offset(.8f, .0f)))
    }

    @Test fun aSavedMapDoesNotLocateAnUnalignedDroid() {
        val home = Point(.0, .0)
        val state = UiState(home = home, pose = Pose(home, .0, .03))
        assertNotNull(state.originPose)
        assertNull(state.copy(home = null).originPose)
        assertNull(state.copy(pose = Pose(home, Double.NaN, .01)).originPose)
        assertNull(state.copy(pose = Pose(home, .0, Double.NaN)).originPose)
    }

    @Test fun practiceMapSupportsSelectingMeasuredFloorAndProbingAnUnmeasuredEdge() {
        val practice = buildPracticeRoute(100_000)
        val first = practice.readings.first().frame
        val map = EvidenceMap()
        assertTrue(map.confirmHome(first.pose!!, first.receivedMs))
        for (sample in practice.readings) {
            val pose = sample.frame.pose ?: continue
            map.observe(pose, sample.frame.receivedMs)
            sample.impact?.let(map::impact)
        }
        val pose = practice.readings.last().frame.pose!!
        val size = IntSize(360, 384)
        val view = ViewBounds.fit(map.snapshot(), pose.point, size)
        val nav = Navigator()
        val floor = view.world(Offset(180f, 281f), size)
        val edge = view.world(Offset(180f, 175f), size)
        val byFloor = nav.preview(map, pose, Order(OrderKind.GOTO, floor))
        assertTrue(byFloor.allowed)
        assertFalse(byFloor.probeLast)
        assertFalse(nav.preview(map, pose, Order(OrderKind.GOTO, edge)).allowed)
        val byProbe = nav.preview(map, pose, Order(OrderKind.EXPLORE, edge))
        assertTrue(byProbe.allowed && byProbe.probeLast)
    }
}

class MapInputsTest {
    private val sim = UiState(
        connected = true, demo = true, motionReady = true, home = Point(.0, .0),
        pose = Pose(Point(.0, .0), 0.0, .02),
    )
    private val plan = app.bb8.rewrite.core.Plan(
        Order(OrderKind.GOTO, Point(.3, .2)), listOf(Point(.0, .0), Point(.3, .2)), "Ruta", true,
    )

    @Test fun physicalPadHasIndependentAccessWhenVirtualMandoIsHidden() {
        assertEquals(MapInputs(false, true, true), mapInputs(sim, MapTool.PICK, true, false))
        assertEquals(MapInputs(true, true, false), mapInputs(sim, MapTool.PICK, true, true))
        assertEquals(MapInputs(false, true, true), mapInputs(sim, MapTool.PICK, true, false))
    }

    @Test fun previewAndMapEditingNeverAllowPadOrOverlayMovement() {
        val preview = sim.copy(plan = plan)
        assertEquals(MapInputs(false, false, false), mapInputs(preview, MapTool.PICK, true, true))
        for (tool in listOf(MapTool.VIA, MapTool.EXCLUDE, MapTool.ERASE)) {
            assertEquals(MapInputs(false, false, true), mapInputs(preview, tool, true, false))
        }
    }

    @Test fun activeRouteAllowsAnExplicitManualOverrideButNotCoordinateEdits() {
        val active = sim.copy(plan = plan, busy = true)
        assertEquals(MapInputs(true, true, false), mapInputs(active, MapTool.PICK, true, true))
        assertEquals(MapInputs(false, true, false), mapInputs(sim.copy(manualMoving = true), MapTool.PICK, true, false))
    }

    @Test fun lackOfOriginOrFocusDisablesBothDriveSurfacesAndMapEdits() {
        assertEquals(MapInputs(false, false, false), mapInputs(sim.copy(home = null), MapTool.PICK, true, true))
        assertEquals(MapInputs(false, false, false), mapInputs(sim, MapTool.PICK, false, true))
        assertFalse(mapInputs(sim.copy(batteryLow = true), MapTool.PICK, true, true).touchStick)
        assertFalse(mapInputs(sim.copy(motionReady = false), MapTool.PICK, true, false).pad)
    }
}
