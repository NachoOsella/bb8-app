package app.bb8.rewrite.mapping

import app.bb8.rewrite.core.Point
import app.bb8.rewrite.core.Zone
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.DataInputStream
import java.io.DataOutputStream
import java.io.IOException
import java.util.zip.CRC32

/** Local storage only. This checksum detects torn/corrupt writes; it is not authentication. */
internal object MapArchive {
    private const val MAGIC = 0x454D4150 // EMAP
    private const val FORMAT = 1
    private const val MAX_BYTES = 1_000_000

    class Data(
        val floor: LinkedHashMap<Int, Visit>,
        val touches: List<Touch>,
        val zones: List<Zone>,
    )

    fun encode(floor: Map<Int, Visit>, touches: List<Touch>, zones: List<Zone>, now: Long): ByteArray {
        val buffer = ByteArrayOutputStream(24 + floor.size * 16 + 48 * touches.size + zones.size * 24)
        val out = DataOutputStream(buffer)
        out.writeInt(MAGIC)
        out.writeInt(FORMAT)
        out.writeInt(floor.size)
        for ((cell, v) in floor) {
            out.writeInt(cell)
            out.writeInt((now - v.observed).toInt())
            out.writeDouble(v.sigmaM)
        }
        out.writeInt(touches.size)
        for (t in touches) {
            out.writeDouble(t.at.x)
            out.writeDouble(t.at.y)
            out.writeDouble(t.heading)
            out.writeDouble(t.sigmaM)
            out.writeInt((now - t.observed).toInt())
            // Preserve pair independence, not an absolute boot clock or connection ID.
            out.writeInt(t.survey)
            out.writeLong(now - t.first)
        }
        out.writeInt(zones.size)
        for (z in zones) {
            out.writeDouble(z.center.x)
            out.writeDouble(z.center.y)
            out.writeDouble(z.radiusM)
        }
        val crc = CRC32().apply { update(buffer.toByteArray()) }
        out.writeInt(crc.value.toInt())
        return buffer.toByteArray()
    }

    fun decode(bytes: ByteArray): Data? {
        if (bytes.size !in 24..MAX_BYTES) return null
        val end = bytes.size - 4
        val expected = DataInputStream(ByteArrayInputStream(bytes, end, 4)).readInt()
        if (CRC32().apply { update(bytes, 0, end) }.value.toInt() != expected) return null
        val input = DataInputStream(ByteArrayInputStream(bytes, 0, end))
        return try {
            require(input.readInt() == MAGIC && input.readInt() == FORMAT)
            fun point() = Point(input.readDouble(), input.readDouble()).also { require(inside(it)) }
            fun age(ttl: Long) = input.readInt().toLong().also { require(it in 0..(ttl + EXPIRY_CHECK_MS)) }
            fun sigma() = input.readDouble().also { require(validSigma(it)) }
            fun size(max: Int) = input.readInt().also { require(it in 0..max) }
            val visits = linkedMapOf<Int, Visit>()
            repeat(size(MAX_VISITS)) {
                val cell = input.readInt()
                require(inside(position(cell)) && cell !in visits)
                visits[cell] = Visit(-age(FLOOR_TTL_MS), sigma())
            }
            val touches = List(size(MAX_TOUCHES)) {
                val at = point()
                val heading = input.readDouble().also { require(it.isFinite()) }
                val error = sigma()
                val lastAge = age(TOUCH_TTL_MS)
                val survey = input.readInt().also { require(it in 0 until Int.MAX_VALUE - 1) }
                val firstAge = input.readLong().also { require(it in lastAge..MAX_TIME) }
                Touch(at, heading, error, -lastAge, survey, -firstAge)
            }
            val zones = List(size(MAX_ZONES)) {
                Zone(point(), input.readDouble().also { require(validRadius(it)) })
            }
            require(input.available() == 0)
            Data(visits, touches, zones)
        } catch (_: IOException) {
            null
        } catch (_: IllegalArgumentException) {
            null
        }
    }
}
