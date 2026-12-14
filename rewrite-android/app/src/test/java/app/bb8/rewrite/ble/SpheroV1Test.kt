package app.bb8.rewrite.ble

import app.bb8.rewrite.ble.SpheroV1.Op
import app.bb8.rewrite.ble.SpheroV1.Rx
import org.junit.Assert.*
import org.junit.Test
import java.nio.ByteBuffer
import java.util.Random

/** Independent test peer; never uses the production encoder for notifications or replies. */
internal object SpheroPeer {
    fun hex(value: String): ByteArray = value.split(" ").map { it.toInt(16).toByte() }.toByteArray()

    private fun packet(bytes: ByteArray): ByteArray {
        val crc = 255 - bytes.drop(2).sumOf { it.toInt() and 255 }
        return bytes + crc.toByte()
    }

    fun reply(seq: Int, status: Int = 0, body: ByteArray = byteArrayOf()) =
        packet(byteArrayOf(-1, -1, status.toByte(), seq.toByte(), (1 + body.size).toByte()) + body)

    fun event(id: Int, body: ByteArray = byteArrayOf()) =
        packet(byteArrayOf(-1, -2, id.toByte(), 0, (1 + body.size).toByte()) + body)

    fun sample(x: Int = 0, y: Int = 0, vx: Int = 0, vy: Int = 0, az: Int = 4096, yaw: Int = 0): ByteArray {
        val buf = ByteBuffer.allocate(16)
        for (n in listOf(yaw, 0, 0, az, x, y, vx, vy)) buf.putShort(n.toShort())
        return event(3, buf.array())
    }

    fun hit(clock: Int = 56) = event(7, ByteBuffer.allocate(16)
        .putShort(500).putShort(-400).putShort(0).put(3).putShort(117).putShort(188).put(29).putInt(clock).array())
}

class SpheroV1Test {
    @Test fun wireVectorsFromProtocol04() {
        fun expected(hex: String, actual: ByteArray) = assertArrayEquals(SpheroPeer.hex(hex), actual)
        expected("FF FF 00 01 02 01 FB", SpheroV1.command(Op.PING, 2))
        expected("FF FF 02 20 00 04 FF 00 00 DA", SpheroV1.command(Op.MAIN_LED, 0, byteArrayOf(-1, 0, 0)))
        expected("FF FE 02 30 01 06 80 00 5A 01 00 EB", SpheroV1.roll(1, 128, 90, true))
        expected("FF FE 02 30 03 06 00 00 5A 00 00 6A", SpheroV1.roll(3, 0, 90, false))
        expected("FF FF 02 01 06 03 00 5A 99", SpheroV1.command(Op.ZERO_HEADING, 6, byteArrayOf(0, 90)))
        expected("FF FF 02 21 07 02 FF D4", SpheroV1.command(Op.TAIL, 7, byteArrayOf(-1)))
        expected("FF FF 02 12 0A 07 01 32 46 32 46 1E CB",
            SpheroV1.command(Op.COLLISIONS, 10, byteArrayOf(1, 50, 70, 50, 70, 30)))
        expected("00 28 00 01 00 01 E0 00 00 0D 80 00 00", SpheroV1.stream)
        assertEquals(20, SpheroV1.command(Op.STREAM, 0, SpheroV1.stream).size)
        val options = SpheroPeer.hex("82 FF 30 C0")
        expected("82 FF 30 C1", SpheroV1.stopOnDisconnect(SpheroV1.flags(options)))
    }

    @Test fun sensorAndImpactUnitsAndSignedValues() {
        val decoder = SpheroV1.Decoder()
        val stream = SpheroPeer.sample(-12, 177, 305, -115, 4040, -90)
        decoder.feed(stream) {
            val sample = SpheroV1.sample((it as Rx.Event).body)!!
            assertEquals(-0.12, sample.x, 0.00001)
            assertEquals(1.77, sample.y, 0.00001)
            assertEquals(0.305, sample.vx, 0.00001)
            assertEquals(-0.115, sample.vy, 0.00001)
            assertEquals(90.0, sample.heading, 0.00001)
            assertEquals(4040.0 / 4096, sample.az, 0.00001)
        }
        decoder.feed(SpheroPeer.hit(-1)) {
            val hit = SpheroV1.contact((it as Rx.Event).body)!!
            assertEquals(4294967295L, hit.robotMs)
            assertEquals(3, hit.axes)
            assertEquals(29, hit.speed)
            assertEquals(-400.0 / 4096, hit.ay, 0.00001)
        }
        assertEquals(270.0, SpheroV1.sample(SpheroPeer.sample(yaw = 90).copyOfRange(5, 21))!!.heading, 0.0)
        assertNull(SpheroV1.sample(SpheroPeer.sample(yaw = 181).copyOfRange(5, 21)))
        assertNull(SpheroV1.sample(ByteArray(15)))
        assertNull(SpheroV1.contact(ByteArray(17)))
        assertNull(SpheroV1.battery(ByteArray(8)))
        assertEquals(SpheroV1.Battery(2, 7.44), SpheroV1.battery(SpheroPeer.hex("01 02 02 E8 00 07 00 00")))
    }

    @Test fun coalescedSplitAndOneByteNotifications() {
        val packet = SpheroPeer.hex("75 3E FF FF 00 00 01 FE") + SpheroPeer.sample(x = -1) + SpheroPeer.hit()
        for (split in 1..packet.size) {
            val decoder = SpheroV1.Decoder()
            val frames = mutableListOf<Rx>()
            for (offset in packet.indices step split)
                decoder.feed(packet.copyOfRange(offset, minOf(offset + split, packet.size)), frames::add)
            assertEquals(3, frames.size)
            assertEquals(0, (frames[0] as Rx.Reply).seq)
            assertEquals(3, (frames[1] as Rx.Event).id)
            assertEquals(7, (frames[2] as Rx.Event).id)
            assertEquals(0, decoder.badFrames)
        }
    }

    @Test fun corruptionCannotPublishPoseAndTheNextPacketResynchronizes() {
        val decoder = SpheroV1.Decoder()
        val frames = mutableListOf<Rx>()
        val bad = SpheroPeer.sample().also { it[6] = 17 }
        val malformed = SpheroPeer.hex("FF FE 03 00 00 FF FE 07 AA 00 FF FF 00 06 00")
        decoder.feed(malformed + bad + SpheroPeer.reply(204), frames::add)
        assertEquals(1, frames.size)
        assertEquals(204, (frames.single() as Rx.Reply).seq)
        assertEquals(4, decoder.badFrames)
    }

    @Test fun highBitNoiseBeforeKnownGoodHeaderCannotSwallowIt() {
        val decoder = SpheroV1.Decoder()
        val frames = mutableListOf<Rx>()
        val noise = SpheroPeer.hex("75 FF FF FE 04 17")
        decoder.feed(noise + SpheroPeer.reply(7), frames::add)
        assertEquals(7, (frames.single() as Rx.Reply).seq)
    }

    @Test fun boundedParserSurvivesLongRandomInputAndFramesAfterNoise() {
        val random = Random(42)
        val decoder = SpheroV1.Decoder()
        val frames = mutableListOf<Rx>()
        repeat(100) {
            val noise = ByteArray(1000).also { random.nextBytes(it) }
            decoder.feed(noise, frames::add)
        }
        decoder.feed(ByteArray(300) + SpheroPeer.reply(239), frames::add)
        assertEquals(239, (frames.last() as Rx.Reply).seq)
    }

    @Test fun archivedNonmovingProbeTranscriptDecodesCriticalBatteryNotAPercentage() {
        // BB-533B, 2026-12-09, repository Phase 0.1 BLE probe. Not a new hardware test.
        val raw = SpheroPeer.hex("75 3E FF FF 00 02 01 FC FF FF 00 04 09 01 04 01 72 00 5F 00 01 1A")
        val decoder = SpheroV1.Decoder()
        val replies = mutableListOf<Rx.Reply>()
        raw.forEach { byte -> decoder.feed(byteArrayOf(byte)) { replies.add(it as Rx.Reply) } }
        assertEquals(listOf(2, 4), replies.map { it.seq })
        assertEquals(SpheroV1.Battery(4, 3.70), SpheroV1.battery(replies.last().body))
    }
}
