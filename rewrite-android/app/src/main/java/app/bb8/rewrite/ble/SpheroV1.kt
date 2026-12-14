package app.bb8.rewrite.ble

/**
 * Sphero v1 only. Byte order, masks and verified vectors: docs/04-sphero-v1-protocol.md.
 * BB-533B sends a split 22-byte sample on the default ATT MTU. GATT completion is
 * not the robot's protocol reply, and a roll has no protocol reply at all.
 */
internal object SpheroV1 {
    const val POWER = 0x01
    const val SENSORS = 0x03
    const val WILL_SLEEP = 0x05
    const val COLLISION = 0x07
    const val DID_SLEEP = 0x14

    // Int pairs are DID:CID. This adapter only emits packets which fit one 20-byte ATT payload.
    enum class Op(val code: Int, val label: String) {
        PING(0x0001, "ping"),
        READ_POWER(0x0020, "batería"),
        POWER_EVENTS(0x0021, "avisos de batería"),
        INACTIVITY(0x0025, "reposo"),
        ZERO_HEADING(0x0201, "orientación inicial"),
        STREAM(0x0211, "telemetría"),
        COLLISIONS(0x0212, "contactos"),
        LOCATOR(0x0213, "localizador"),
        MAIN_LED(0x0220, "luz"),
        TAIL(0x0221, "luz trasera"),
        ROLL(0x0230, "movimiento"),
        MOTION_TIMEOUT(0x0234, "tiempo de movimiento"),
        READ_FLAGS(0x0236, "protecciones"),
        SET_TEMP(0x0237, "freno al desconectar"),
        READ_TEMP(0x0238, "opciones de sesión"),
    }

    private fun Int.b() = toByte()
    private fun Byte.u() = toInt() and 255
    private fun ByteArray.s16(i: Int) = (this[i].toInt() shl 8) or this[i + 1].u()
    fun flags(data: ByteArray): Int = (data.s16(0) shl 16) or (data.s16(2) and 0xffff)

    // Doc 04 §6.5: 10 Hz, one sample, yaw, Ax Ay Az, x y vx vy.
    val stream get() = byteArrayOf(
        0, 40, 0, 1, 0, 1, 0xe0.toByte(), 0, 0, 0x0d, 0x80.toByte(), 0, 0,
    )
    val streamOff get() = byteArrayOf(0, 40, 0, 1) + ByteArray(9)

    // Keep persistent configuration untouched. Only change bit 0 of the temporary flags.
    fun stopOnDisconnect(previous: Int): ByteArray = byteArrayOf(
        (previous ushr 24).b(), (previous ushr 16).b(), (previous ushr 8).b(), (previous or 1).b(),
    )

    fun command(op: Op, seq: Int, data: ByteArray = byteArrayOf()): ByteArray {
        require(seq in 0..255 && data.size <= 13)
        val packet = ByteArray(7 + data.size)
        packet[0] = (-1).b()
        packet[1] = (if (op == Op.ROLL) 0xfe else 0xff).b()
        packet[2] = (op.code ushr 8).b()
        packet[3] = op.code.b()
        packet[4] = seq.b()
        packet[5] = (data.size + 1).b()
        data.copyInto(packet, 6)
        packet[packet.lastIndex] = checksum(packet, packet.lastIndex)
        return packet
    }

    fun roll(seq: Int, speed: Int, heading: Int, go: Boolean): ByteArray {
        require(speed in 0..255 && heading in 0..359 && (go || speed == 0))
        return command(Op.ROLL, seq, byteArrayOf(
            speed.b(), (heading ushr 8).b(), heading.b(), if (go) 1 else 0, 0,
        ))
    }

    private fun checksum(bytes: ByteArray, end: Int): Byte {
        var sum = 0
        for (i in 2 until end) sum += bytes[i].u()
        return sum.inv().b()
    }

    data class Sample(
        val x: Double, val y: Double, val vx: Double, val vy: Double,
        val heading: Double, val ax: Double, val ay: Double, val az: Double,
    )

    fun sample(data: ByteArray): Sample? {
        if (data.size != 16) return null
        val yaw = data.s16(0)
        if (yaw !in -180..180) return null
        // R9: yaw is CCW, heading is clockwise from +Y. No axis swap on BB-8.
        return Sample(
            x = data.s16(8) / 100.0, y = data.s16(10) / 100.0,
            vx = data.s16(12) / 1000.0, vy = data.s16(14) / 1000.0,
            heading = ((360 - yaw) % 360).toDouble(),
            ax = data.s16(2) / 4096.0, ay = data.s16(4) / 4096.0, az = data.s16(6) / 4096.0,
        )
    }

    data class Contact(
        val ax: Double, val ay: Double, val axes: Int, val speed: Int, val robotMs: Long,
    )

    fun contact(data: ByteArray): Contact? {
        if (data.size != 16) return null
        // The sign of the acceleration relative to the obstacle is not verified (doc 04 §8.3).
        return Contact(
            data.s16(0) / 4096.0, data.s16(2) / 4096.0, data[6].u(), data[11].u(),
            ((data.s16(12).toLong() and 0xffff) shl 16) or (data.s16(14).toLong() and 0xffff),
        )
    }

    data class Battery(val state: Int, val voltage: Double)
    fun battery(data: ByteArray): Battery? {
        if (data.size != 8 || data[1].u() !in 1..4) return null
        return Battery(data[1].u(), (data.s16(2) and 0xffff) / 100.0)
    }

    sealed class Rx {
        data class Reply(val seq: Int, val status: Int, val body: ByteArray) : Rx()
        data class Event(val id: Int, val body: ByteArray) : Rx()
    }

    /** Bounded, incremental parser. Resynchronize on corrupt frames, including overlapping FFs. */
    class Decoder {
        // Largest enabled event: 5-byte header + 16-byte body + checksum.
        private val buffer = ByteArray(22)
        private var size = 0
        var badFrames = 0
            private set

        private fun consume(count: Int) {
            if (count < size) buffer.copyInto(buffer, 0, count, size)
            size -= count
        }

        fun feed(fragment: ByteArray, emit: (Rx) -> Unit) {
            for (b in fragment) {
                buffer[size++] = b
                while (size > 0) {
                    if (buffer[0].u() != 0xff) {
                        consume(1)
                        continue
                    }
                    if (size < 2) break
                    val kind = buffer[1].u()
                    if (kind != 0xff && kind != 0xfe) {
                        consume(1)
                        continue
                    }
                    if (size < 5) break
                    val type = buffer[2].u()
                    val length = if (kind == 0xff) buffer[4].u() else buffer.s16(3) and 0xffff
                    // Don't wait on a bogus length after an overlapping FF or line noise.
                    // This session requests only empty ACKs, 4-byte flags and 8-byte power.
                    val valid = if (kind == 0xfe) when (type) {
                        SENSORS, COLLISION -> length == 17
                        POWER -> length == 2
                        WILL_SLEEP, DID_SLEEP -> length == 1
                        else -> false
                    } else {
                        (type in 0..9 || type in 0x31..0x35) && (length == 1 || length == 5 || length == 9)
                    }
                    if (!valid) {
                        badFrames++
                        consume(1)
                        continue
                    }
                    val total = length + 5
                    if (size < total) break
                    if (checksum(buffer, total - 1) != buffer[total - 1]) {
                        badFrames++
                        consume(1)
                        continue
                    }
                    val payload = buffer.copyOfRange(5, total - 1)
                    val frame = if (kind == 0xff) Rx.Reply(buffer[3].u(), type, payload)
                    else Rx.Event(type, payload)
                    consume(total)
                    emit(frame)
                }
            }
        }
    }
}
