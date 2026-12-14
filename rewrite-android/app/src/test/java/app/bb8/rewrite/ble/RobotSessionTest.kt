package app.bb8.rewrite.ble

import app.bb8.rewrite.core.DriveSafety
import app.bb8.rewrite.core.Impact
import app.bb8.rewrite.core.Motion
import app.bb8.rewrite.core.MotionFrame
import org.junit.Assert.*
import org.junit.Test
import kotlin.math.PI

/** Trace the actual bytes offered to Android, not just requested UI motions. */
class RobotSessionTest {
    private data class Tx(val at: Long, val bytes: ByteArray) {
        val op get() = ((bytes[2].toInt() and 255) shl 8) or (bytes[3].toInt() and 255)
        val seq get() = bytes[4].toInt() and 255
        val body get() = bytes.copyOfRange(6, bytes.lastIndex)
        val go get() = op == 0x0230 && bytes[9].toInt() == 1
        val stop get() = op == 0x0230 && bytes[9].toInt() == 0
        val heading get() = ((bytes[7].toInt() and 255) shl 8) or (bytes[8].toInt() and 255)
    }

    private class Rig : BleListener {
        val writes = mutableListOf<Tx>()
        val frames = mutableListOf<MotionFrame>()
        val hits = mutableListOf<Impact>()
        val manualProgress = mutableListOf<Long>()
        val state = mutableListOf<Pair<Boolean, String>>()
        val diagnostics = mutableListOf<String>()
        val batteries = mutableListOf<Pair<Int, Double>>()
        val motionPermissions = mutableListOf<Pair<Boolean, String>>()
        var current = true
        var ended: String? = null
        var at = 10_000L
        var failWrite = false
        var invalidations = 0
        var inFlight: Tx? = null
        val session = RobotSession(
            this,
            write = { bytes ->
                assertNull("more than one GATT write in flight", inFlight)
                assertTrue(bytes.size <= 20)
                assertEquals(0xff, bytes.drop(2).sumOf { it.toInt() } and 0xff)
                assertEquals(bytes.size, bytes[5].toInt() + 6)
                inFlight = Tx(at, bytes).also { writes.add(it) }
                !failWrite
            },
            invalidateMotion = { invalidations++ },
            controlCurrent = { current },
            end = { reason -> assertNull("duplicate close", ended); ended = reason },
        )
        override fun onState(connected: Boolean, message: String) { state.add(connected to message) }
        override fun onDevice(id: String, name: String) = Unit
        override fun onManualProgress(epoch: Long) { manualProgress.add(epoch) }
        override fun onFrame(frame: MotionFrame) { frames.add(frame) }
        override fun onImpact(impact: Impact) { hits.add(impact) }
        override fun onDiagnostic(message: String) { diagnostics.add(message) }
        override fun onBattery(state: Int, voltage: Double) { batteries.add(state to voltage) }
        override fun onDrivePermission(allowed: Boolean, reason: String) { motionPermissions.add(allowed to reason) }

        fun timer(ms: Int) { at += ms; session.tick(at) }
        fun read(bytes: ByteArray, captured: Long = at) = session.receive(bytes, captured, at)
        fun stream(x: Int = 0, y: Int = 0, vx: Int = 0, vy: Int = 0, az: Int = 4096) =
            read(SpheroPeer.sample(x, y, vx, vy, az))
        fun writeFinished(latency: Int = 0): Tx {
            val tx = checkNotNull(inFlight) { "No GATT write pending: ${diagnostics.takeLast(5)}" }
            at += latency
            inFlight = null
            session.written(at)
            return tx
        }
        fun reply(tx: Tx, body: ByteArray = byteArrayOf(), status: Int = 0) =
            read(SpheroPeer.reply(tx.seq, status, body))
        fun drive(degrees: Double = 90.0, speed: Double = .5, issuedAt: Long = at) =
            session.roll(Motion(Math.toRadians(degrees), speed), issuedAt, at)
        fun manual(degrees: Double = 0.0, until: Long = at + DriveSafety.MANUAL_MS) =
            session.roll(Motion(Math.toRadians(degrees), .6), at, at, until)
        fun start() {
            session.wakeCompleted(at)
            timer(349)
            assertTrue(writes.isEmpty())
            timer(1)
        }
        fun configure(temp: Int = 0, flags: Int = 0, refused: Set<Int> = emptySet(), power: Int = 2) {
            start()
            repeat(25) {
                val tx = writeFinished(8)
                assertFalse(tx.go)
                val body = when (tx.op) {
                    0x0020 -> byteArrayOf(1, power.toByte(), 2, 0xe8.toByte(), 0, 1, 0, 3)
                    0x0238 -> byteArrayOf(-128, 2, 3, temp.toByte())
                    0x0236 -> byteArrayOf(0, 0, 0, flags.toByte())
                    else -> byteArrayOf()
                }
                if (tx.op in refused) reply(tx, status = 6) else reply(tx, body)
                if (tx.op == 0x0211) return
                timer(52)
            }
            fail("Configuration did not complete")
        }
        fun live() {
            configure()
            stream()
            timer(52)
            assertTrue(session.ready)
            assertFalse(writes.any { it.go })
        }
    }

    @Test fun lateGattCompletionCannotStartAnExpiredDanceBeat() = with(Rig()) {
        live()
        drive(0.0)
        assertTrue(writes.last().go)
        val before = writes.count { it.go }
        session.roll(Motion(Math.PI / 2.0, .35), at, at, beatUntil = at + 100)
        writeFinished(110)
        assertEquals(before, writes.count { it.go })
        assertTrue(writes.last().op == 0x0230 && !writes.last().go)
        assertTrue(diagnostics.any { it.contains("pulso del baile") })
    }

    @Test fun aDanceBeatStopsEvenIfAppTickerNeverRenews() = with(Rig()) {
        live()
        session.roll(Motion(0.0, .35), at, at, beatUntil = at + 160)
        assertTrue(writes.last().go)
        writeFinished()
        stream(y = 2, vy = 14)
        timer(159)
        assertTrue(writes.last().go)
        timer(1)
        assertTrue(writes.last().op == 0x0230 && !writes.last().go)
        assertTrue(manualProgress.isEmpty())
    }

    @Test fun pendingStopNeverStartsADanceRollWithoutAnotherBeatUpdate() = with(Rig()) {
        live()
        session.stop(at)
        assertTrue(writes.last().op == 0x0230 && !writes.last().go)
        session.roll(Motion(0.0, .35), at, at, beatUntil = at + 220)
        writeFinished(30)
        timer(70)
        assertTrue(writes.none { it.go })
    }

    @Test fun noDrivingBeforeFullHandshakeAndAFreshPose() = with(Rig()) {
        drive()
        configure()
        drive()
        assertFalse(session.ready)
        assertTrue(writes.none { it.go })
        assertEquals(listOf(1, 0x20, 0x25, 0x238, 0x237, 0x236, 0x234, 0x21, 0x212,
            0x201, 0x213, 0x221, 0x211), writes.map { it.op })
        assertEquals(writes.indices.toList(), writes.map { it.seq })
        assertArrayEquals(byteArrayOf(-128, 2, 3, 1), writes.first { it.op == 0x237 }.body)
        assertArrayEquals(byteArrayOf(5, -36), writes.first { it.op == 0x234 }.body)
        assertArrayEquals(ByteArray(7), writes.first { it.op == 0x213 }.body)
        assertEquals(2 to 7.44, batteries.single())
        stream(x = 20) // Not a valid origin.
        assertFalse(session.ready)
        stream()
        assertTrue(session.ready)
        assertTrue(state.last().first)
        assertEquals(at, frames.single().receivedMs)
        assertEquals(.02, frames.single().pose!!.uncertaintyM, 0.0)
        assertFalse(writes.any { it.go })
    }

    @Test fun lateMismatchedReplyDoesNotAdvanceAndRetryHasANewSequence() = with(Rig()) {
        start()
        val ping = writeFinished()
        read(SpheroPeer.reply(55))
        timer(999)
        assertEquals(1, writes.size)
        timer(1)
        val retry = writeFinished()
        assertNotEquals(ping.seq, retry.seq)
        assertEquals(ping.op, retry.op)
        reply(ping)
        timer(90)
        assertEquals(2, writes.size)
        reply(retry)
        assertEquals(0x20, inFlight!!.op)
    }

    @Test fun protocolReplyCanPrecedeNativeWriteSuccessButCannotStartAnotherWrite() = with(Rig()) {
        start()
        val ping = inFlight!!
        reply(ping)
        timer(150)
        assertEquals(1, writes.size)
        writeFinished()
        assertEquals(0x20, inFlight!!.op)
        assertEquals(2, writes.size)
    }

    @Test fun fastCommandsBoundHeadingAndCoalesceToLatest() = with(Rig()) {
        live()
        drive(-90.0, 900.0)
        val first = writeFinished()
        assertTrue(first.go)
        assertEquals(270, first.heading)
        assertEquals(50, first.body.first().toInt())
        repeat(1000) { drive(it.toDouble(), .05) }
        assertEquals(first, writes.last())
        timer(59)
        assertNull(inFlight)
        timer(1)
        val last = writeFinished()
        assertEquals(279, last.heading)
        assertEquals(25, last.body.first().toInt())
        assertEquals(2, writes.count { it.go })
        drive(Double.NaN)
        assertTrue(writeFinished().stop)
    }

    @Test fun stopWinsAgainstSlowGattAndThenDropsAllOldInput() = with(Rig()) {
        live()
        drive()
        repeat(400) { drive(it.toDouble()) }
        timer(140)
        session.stop(at)
        session.stop(at)
        assertTrue(inFlight!!.go)
        val go = writeFinished(25)
        val brake = writeFinished()
        assertTrue(brake.stop)
        assertEquals(go.heading, brake.heading)
        assertEquals(165L, brake.at - go.at)
        repeat(10) { timer(60); stream() }
        assertEquals(1, writes.count { it.go })
        assertEquals(1, writes.count { it.stop })
    }

    @Test fun stopDoesNotWaitForPendingRobotReplyOrSixtyMsSpacing() = with(Rig()) {
        live()
        read(SpheroPeer.event(5))
        val ping = writeFinished(1)
        assertEquals(1, ping.op)
        session.stop(at)
        assertTrue(inFlight!!.stop)
        assertEquals(1L, inFlight!!.at - ping.at)
        writeFinished(3)
        reply(ping)
        timer(100)
        assertNull(inFlight)
    }

    @Test fun stuckWriteEventuallyReleasesEvenIfStopsAndSamplesKeepArriving() = with(Rig()) {
        live()
        drive()
        repeat(10) {
            timer(100)
            session.stop(at)
            stream()
        }
        assertTrue(session.closed)
        assertTrue(ended!!.contains("escritura"))
        val n = writes.size
        writeFinished()
        drive()
        session.shutdown(at, "user")
        assertEquals(n, writes.size)
    }

    @Test fun staleOrdersBrakeEvenWithLiveSensorStream() = with(Rig()) {
        live()
        drive()
        writeFinished()
        repeat(4) {
            timer(100)
            stream(y = it + 1)
            if (inFlight != null) writeFinished()
        }
        assertEquals(2, writes.count { it.go }) // 350 ms keepalive
        timer(100)
        assertTrue(writeFinished().stop)
        timer(100)
        drive(issuedAt = at - 500)
        assertFalse(writes.last().go)
    }

    @Test fun sensorLossForcesStopThenCloses() = with(Rig()) {
        live()
        stream()
        drive()
        writeFinished()
        timer(300)
        drive()
        timer(200)
        assertFalse(frames.last().ready)
        assertTrue(writeFinished().stop)
        timer(60)
        assertArrayEquals(SpheroV1.streamOff, writeFinished().body)
        assertTrue(session.closed)
        assertTrue(ended!!.contains("telemetría"))
    }

    @Test fun firstSampleAfterDeadlineCannotReanimateOldCommands() = with(Rig()) {
        live()
        stream()
        drive()
        writeFinished()
        at += 501
        stream(y = 3)
        assertTrue(inFlight!!.stop)
        assertFalse(session.ready)
    }

    @Test fun contactUsesMeasuredCourseStopsAndDeduplicatesByRobotClock() = with(Rig()) {
        live()
        drive(0.0)
        writeFinished()
        stream(vx = 100)
        val sampleTime = at
        at += 12
        val hit = SpheroPeer.hit(123)
        read(hit.copyOfRange(0, 20))
        assertTrue(hits.isEmpty())
        read(hit.copyOfRange(20, hit.size))
        assertTrue(writeFinished().stop)
        assertEquals(PI / 2, hits.single().headingRad, .00001)
        assertTrue(frames.last().collision)
        assertEquals(sampleTime, frames.last().receivedMs)
        read(hit)
        assertEquals(1, hits.size)
        assertNull(inFlight)
    }

    @Test fun stopAndCloseNeverPassAQueuedMotion() = with(Rig()) {
        live()
        drive()
        drive(35.0)
        session.shutdown(at, "user")
        drive(45.0)
        writeFinished()
        assertTrue(writeFinished().stop)
        timer(60)
        assertArrayEquals(SpheroV1.streamOff, writeFinished().body)
        assertEquals("user", ended)
        assertEquals(1, writes.count { it.go })
    }

    @Test fun criticalBatteryEventStopsAndBlocksUntilPowerIsOkAgain() = with(Rig()) {
        live()
        drive()
        writeFinished()
        read(SpheroPeer.event(1, byteArrayOf(4)))
        assertTrue(writeFinished().stop)
        assertTrue(frames.last().batteryLow)
        repeat(2) { timer(100); stream(); drive(); if (inFlight != null) writeFinished() }
        assertEquals(1, writes.count { it.go })
        assertEquals(4, batteries.last().first)
    }

    @Test fun liftRequiresSustainedAnomalyNotOneDip() = with(Rig()) {
        live()
        stream(az = 10)
        timer(100)
        stream()
        assertTrue(session.ready)
        repeat(4) { timer(100); stream(az = 25) }
        assertTrue(frames.last().lifted)
        assertTrue(inFlight!!.stop)
        assertFalse(session.ready)
    }

    @Test fun aimBrakesThenWaitsForNewOriginAndOnlyThenChangesEpoch() = with(Rig()) {
        live()
        val e1 = frames.last().pose!!.epoch
        drive()
        writeFinished()
        session.aim(at)
        assertTrue(writeFinished().stop)
        assertFalse(session.ready)
        for (op in listOf(0x211, 0x201, 0x213, 0x221, 0x211)) {
            timer(60)
            drive()
            val tx = writeFinished()
            assertEquals(op, tx.op)
            stream()
            assertEquals(e1, frames.last().pose!!.epoch)
            reply(tx)
        }
        assertFalse(session.ready)
        stream(y = 35)
        assertFalse(session.ready)
        stream()
        assertTrue(session.ready)
        assertNotEquals(e1, frames.last().pose!!.epoch)
        assertTrue(diagnostics.any { it.startsWith("Origen confirmado") })
        assertEquals(1, writes.count { it.go })
    }

    @Test fun rejectedGattWriteInvalidatesSessionWithoutRetryingMovement() = with(Rig()) {
        live()
        failWrite = true
        drive()
        drive()
        timer(200)
        assertTrue(session.closed)
        assertEquals(1, writes.count { it.go })
        assertTrue(ended!!.contains("ROLL"))
    }

    @Test fun delayedGattAckMayNotSendExpiredMotionAfterStop() = with(Rig()) {
        live()
        drive()
        drive(10.0)
        at += 501
        writeFinished()
        assertTrue(writeFinished().stop)
        assertFalse(session.ready)
    }

    @Test fun preHandshakeStopCannotSendCommandsBeforeWakeAndPing() = with(Rig()) {
        session.wakeCompleted(at)
        session.stop(at)
        assertEquals(0, writes.size)
        timer(350)
        assertEquals(1, writes.single().op)
    }

    @Test fun telemetryRemainsAvailableWithoutAcknowledgedFirmwareProtection() = with(Rig()) {
        configure(refused = setOf(0x0237))
        stream()
        timer(90)
        drive()
        assertTrue(session.ready)
        assertFalse(motionPermissions.single().first)
        assertTrue(motionPermissions.single().second.contains("0x01: MRSP 06"))
        assertTrue(motionPermissions.single().second.contains("0x10 inactivo"))
        assertTrue(state.single().second.startsWith("Sólo telemetría"))
        assertNotNull(frames.last().pose)
        assertFalse(writes.any { it.go })
        assertFalse(writes.any { it.op == 0x235 }) // No persistent flag writes.
    }

    @Test fun enabledTimeoutWithAcknowledgedDurationAlsoProvidesProtection() = with(Rig()) {
        configure(flags = 0x10, refused = setOf(0x238))
        stream()
        timer(90)
        drive()
        assertTrue(motionPermissions.single().first)
        assertTrue(motionPermissions.single().second.contains("1500 ms confirmado"))
        assertTrue(inFlight!!.go)
        assertFalse(writes.any { it.op == 0x237 || it.op == 0x235 })
    }

    @Test fun timeoutFlagAloneDoesNotProveTheDurationWasAccepted() = with(Rig()) {
        configure(flags = 0x10, refused = setOf(0x238, 0x234))
        stream()
        timer(90)
        drive()
        assertFalse(motionPermissions.single().first)
        assertTrue(motionPermissions.single().second.contains("1500 ms: MRSP 06"))
        assertFalse(writes.any { it.go })
    }

    @Test fun chargingAndCriticalAndLowPowerPreventMotionBeforeFirstCommand() {
        for (power in listOf(1, 3, 4)) with(Rig()) {
            configure(temp = 1, power = power)
            stream()
            timer(90)
            drive()
            assertTrue(frames.last().batteryLow)
            assertFalse(writes.any { it.go || it.op == 0x237 })
        }
    }

    @Test fun aPositionJumpDropsTheLinkWithoutPaintingAFakeTrail() = with(Rig()) {
        live()
        stream(x = 250)
        assertFalse(session.ready)
        assertEquals(0.0, frames.last().pose!!.point.x, 0.0)
        assertTrue(writeFinished().stop)
        timer(60)
        writeFinished()
        assertTrue(ended!!.contains("Salto de posición"))
    }

    @Test fun idleCentimeterJitterDoesNotConsumeTheEntireDistanceBudget() = with(Rig()) {
        live()
        repeat(150) { i ->
            timer(100)
            val d = if (i % 2 == 0) -1 else 1
            stream(x = d, y = d)
        }
        assertTrue(frames.last().pose!!.uncertaintyM < .021)
        repeat(25) { i -> timer(100); stream(y = (i + 1) * 4) }
        assertEquals(.045, frames.last().pose!!.uncertaintyM, .00001)
    }

    @Test fun motionWithoutMeasuredProgressStopsWithoutAnInventedImpact() = with(Rig()) {
        live()
        drive()
        writeFinished()
        repeat(20) {
            timer(100)
            stream()
            drive()
            if (inFlight != null) writeFinished()
        }
        assertTrue(writes.last().stop)
        assertFalse(frames.last().ready)
        assertTrue(hits.isEmpty())
        assertTrue(diagnostics.any { it.contains("menos de 3 cm") })
        timer(100)
        stream()
        drive()
        assertNull(inFlight) // User needs to let go, not fight the brake.
    }

    @Test fun delayedAckOverOneSecondIsNotRescuedByLateSuccess() = with(Rig()) {
        live()
        drive()
        writeFinished(1_001)
        assertTrue(session.closed)
        assertTrue(ended!!.contains("tarde"))
    }

    @Test fun contactClockWrapAndReplayDoNotDoubleCountOrResume() = with(Rig()) {
        live()
        stream(vy = 200)
        read(SpheroPeer.hit(-200))
        writeFinished()
        timer(100)
        stream(vy = 200)
        read(SpheroPeer.hit(5))
        read(SpheroPeer.hit(-200))
        assertEquals(2, hits.size)
        drive()
        assertFalse(writes.any { it.go })
    }

    @Test fun oldSamplesCapturedBeforeStreamAckAreNotANewAnchor() = with(Rig()) {
        configure()
        read(SpheroPeer.sample(), captured = at - 40)
        assertFalse(session.ready)
        assertTrue(frames.isEmpty())
        timer(100)
        stream()
        assertTrue(session.ready)
    }

    @Test fun sequenceWrapAndSustainedTenHzMovementNeverCauseConcurrentWrites() = with(Rig()) {
        live()
        repeat(350) { n ->
            // Exercise the same 350 sequence numbers inside the 12 cm
            // odometry budget; a separate test deliberately crosses it.
            stream(x = n, vx = 100)
            drive(n.toDouble())
            val command = writeFinished(7)
            assertTrue(command.go)
            assertEquals(n, command.heading)
            timer(93)
        }
        assertTrue(session.ready)
        assertEquals(350, writes.count { it.go })
        for ((a, b) in writes.zipWithNext()) {
            assertEquals((a.seq + 1) and 255, b.seq)
            assertTrue(b.at - a.at >= 60)
        }
    }

    @Test fun cancelledQueuedControlBlocksNextRollEvenBeforeStopRunnableIsDrained() = with(Rig()) {
        live()
        drive()
        drive(140.0)
        current = false
        writeFinished(120)
        assertTrue(writeFinished().stop)
        assertEquals(1, writes.count { it.go })
    }

    @Test fun aHundredThousandInputsUseASinglePendingDrainAndNoStaleCrossGeneration() {
        val inbox = MotionInbox()
        val initial = inbox.offer(Motion(0.0, 1.0), 0L)!!
        repeat(100_000) { i -> assertNull(inbox.offer(Motion(i.toDouble(), .4), i.toLong())) }
        assertEquals(99_999L, inbox.take(initial)!!.issued)
        assertNull(inbox.take(initial))
        val old = inbox.offer(Motion(1.0, 1.0), 100_000)!!
        inbox.cancel()
        val new = inbox.offer(Motion(2.0, 1.0), 200_000)!!
        assertFalse(inbox.isCurrent(old))
        assertNull(inbox.take(old))
        assertEquals(2.0, inbox.take(new)!!.motion.headingRad, 0.0)
    }

    @Test fun rapidChangesAndRandomSlowGattKeepStopAheadOfAnySupersededCommand() {
        val random = java.util.Random(18)
        repeat(200) {
            with(Rig()) {
                live()
                val angle = random.nextInt(360)
                drive(angle.toDouble())
                val sentAt = at
                repeat(200) { drive(random.nextInt(360).toDouble(), random.nextDouble()) }
                val latency = 60 + random.nextInt(840)
                val stopAt = random.nextInt(latency)
                for (i in 0 until latency) {
                    if (i == stopAt) session.stop(at)
                    if (i % 100 == 0) stream()
                    timer(1)
                }
                assertEquals(1, writes.count { it.go })
                writeFinished()
                val brake = writeFinished()
                assertTrue(brake.stop)
                assertEquals(angle, brake.heading)
                assertEquals(sentAt + latency, brake.at)
                timer(100)
                assertNull(inFlight)
            }
        }
    }

    @Test fun fingerInputNeverBoostsOnItsOwnAndCornersCutSpeedWithoutDelayingHeading() = with(Rig()) {
        live()
        manual()
        assertEquals(30, writeFinished(8).body[0].toInt())
        timer(82)
        assertNull(inFlight)
        manual()
        assertEquals(35, writeFinished(8).body[0].toInt())
        timer(82)
        manual()
        assertEquals(40, writeFinished(8).body[0].toInt())
        manual(90.0)
        timer(51)
        assertNull(inFlight)
        timer(1)
        val corner = writeFinished()
        assertEquals(90, corner.heading)
        assertEquals(31, corner.body[0].toInt())
        timer(100)
        assertNull(inFlight)
        session.stop(at)
        assertTrue(writeFinished().stop)
    }

    @Test fun rapidReversalComparesAgainstTheTransmittedHeadingNotIntermediateFingerSamples() = with(Rig()) {
        live()
        manual()
        for (turn in 10..180 step 10) {
            timer(1)
            manual(turn.toDouble())
        }
        // The opposite request may not skip a still-pending write or become
        // a cached GO. At completion, brake in the original heading first.
        val forward = writeFinished(12)
        assertTrue(forward.go)
        val brake = writeFinished(5)
        assertTrue(brake.stop)
        assertEquals(0, brake.heading)
        assertEquals(30L, brake.at - forward.at)
        timer(100)
        stream(vy = 12)
        manual(180.0)
        assertNull(inFlight)
        timer(20)
        stream(vy = 170)
        manual(180.0)
        assertNull(inFlight)
        timer(40)
        stream(vy = 12)
        timer(30)
        assertNull(inFlight) // The locator cannot initiate movement.
        manual(180.0)
        val reverse = writeFinished()
        assertEquals(180, reverse.heading)
        assertEquals(30, reverse.body[0].toInt())
        timer(2)
        manual()
        assertTrue(writeFinished().stop)
        assertEquals(listOf(true, false, true, false), writes.filter { it.go || it.stop }.map { it.go })
    }

    @Test fun delayedBrakeAckAndDirectionWiggleCannotShortenAReversal() = with(Rig()) {
        live()
        manual()
        writeFinished(8)
        manual(180.0)
        assertTrue(inFlight!!.stop)
        timer(140)
        stream(vy = 12)
        manual(95.0)
        writeFinished(10)
        // The slow sample arrived before the ACK and cannot authorize a restart.
        manual(90.0)
        timer(120)
        manual(90.0)
        assertNull(inFlight)
        stream(vy = 70)
        manual(90.0)
        assertNull(inFlight)
        timer(40)
        stream(vy = 12)
        assertNull(inFlight)
        manual(90.0)
        val first = writeFinished()
        assertEquals(90, first.heading)
        assertEquals(30, first.body[0].toInt())
    }

    @Test fun queueCannotSkipAccelerationStepsOrLoseASameMillisecondSteer() = with(Rig()) {
        live()
        manual()
        manual(30.0)
        writeFinished(60)
        assertEquals(30, inFlight!!.heading)
        repeat(100) {
            timer(2)
            manual(32.0 + it % 5)
        }
        val second = writeFinished(10)
        val third = writeFinished()
        assertEquals(36, third.heading)
        assertTrue(third.body[0] - second.body[0] <= 5)
        assertTrue(third.body[0] < 40)
        assertEquals(3, writes.count { it.go })
    }

    @Test fun radioEnforcesTheOriginalFingerDeadlineWhenTheUiStopsScheduling() = with(Rig()) {
        live()
        val start = at
        manual(until = at + 180) // A pointer event already waited 100 ms.
        writeFinished(8)
        timer(171)
        stream()
        assertNull(inFlight)
        timer(1)
        assertEquals(start + 180, writeFinished().at)
        assertTrue(writes.last().stop)
        timer(300)
        manual(until = at - 1)
        assertFalse(inFlight?.go == true)
        assertEquals(1, writes.count { it.go })
    }

    @Test fun manualCannotOutliveTheLeaseOrResumeFromAnInFlightWrite() = with(Rig()) {
        live()
        manual()
        timer(80)
        manual(30.0)
        timer(200)
        stream()
        timer(80)
        writeFinished(10)
        assertTrue(writeFinished().stop)
        timer(100)
        assertNull(inFlight)
        assertEquals(1, writes.count { it.go })
    }

    @Test fun stopTestNeedsProgressAfterARealRollNotJustAnIntentOrAcknowledgement() = with(Rig()) {
        live()
        stream(y = 4)
        manual()
        writeFinished(8)
        stream(y = 6)
        assertTrue(manualProgress.isEmpty())
        timer(100)
        stream(y = 8)
        assertEquals(listOf(frames.last().pose!!.epoch), manualProgress)
        timer(100)
        stream(y = 12)
        assertEquals(1, manualProgress.size)
    }

    @Test fun driftOverBudgetBrakesInsideTheWorkerEvenWithFreshPhoneCommands() = with(Rig()) {
        live()
        for (n in 0..42) {
            stream(x = n * 10, vx = 1000)
            manual()
            if (inFlight != null) writeFinished()
            timer(100)
        }
        assertTrue(frames.last().pose!!.uncertaintyM > DriveSafety.MAX_UNCERTAINTY_M)
        assertTrue(writes.last().stop)
        assertTrue(diagnostics.any { it.contains("imprecisa") })
        assertFalse(writes.dropWhile { !it.stop }.any { it.go })
    }

    /**
     * Virtual clock, not a handset benchmark. Vary every whole-ms phase
     * of one 90 ms heartbeat period. Report the first byte-accurate offer
     * to write(), not a radio round trip or a physical response time.
     */
    @Test fun controlLatencyAcrossInputPhases() {
        data class Sample(val eventToWrite: Int, val queue: Int)
        fun sample(phase: Int, ack: Int, polling: Boolean, release: Boolean): Sample = with(Rig()) {
            live()
            val start = at
            if (polling) drive(0.0, .60) else manual()
            val request = if (polling && !release) 90 else phase
            for (elapsed in 1..250) {
                at++
                if (elapsed == ack) writeFinished()
                if (elapsed == request) when {
                    release -> session.stop(at)
                    polling -> drive(90.0, .60)
                    else -> manual(90.0)
                }
                if (elapsed % 20 == 0) session.tick(at)
                val tx = writes.last()
                if (tx.at > start && (tx.stop || tx.go)) {
                    if (release) assertTrue(tx.stop) else {
                        assertTrue(tx.go)
                        assertEquals(90, tx.heading)
                    }
                    return Sample(elapsed - phase, elapsed - request)
                }
            }
            error("Missing offer")
        }
        fun percentiles(values: List<Int>): String {
            val sorted = values.sorted()
            fun p(percent: Int) = sorted[(values.size * percent + 99) / 100 - 1]
            return "${p(50)}/${p(95)}/${p(100)}"
        }
        val phases = 1..90
        for (ack in listOf(8, 24, 36, 96, 180)) {
            val old = phases.map { sample(it, ack, polling = true, release = false) }
            val turn = phases.map { sample(it, ack, polling = false, release = false) }
            val stop = phases.map { sample(it, ack, polling = false, release = true) }
            assertTrue(turn.zip(old).all { (fresh, previous) -> fresh.eventToWrite <= previous.eventToWrite })
            assertEquals(phases.map { maxOf(60, ack, it) - it }, turn.map { it.eventToWrite })
            assertEquals(phases.map { (ack - it).coerceAtLeast(0) }, stop.map { it.eventToWrite })
            println("ACK=$ack ms p50/p95/max turnBefore=" + percentiles(old.map { it.eventToWrite }) +
                " turnAfter=" + percentiles(turn.map { it.eventToWrite }) +
                " queueAfter=" + percentiles(turn.map { it.queue }) +
                " stop=" + percentiles(stop.map { it.eventToWrite }))
        }
    }
}
