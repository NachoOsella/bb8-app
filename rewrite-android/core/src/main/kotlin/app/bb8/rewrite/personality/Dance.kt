package app.bb8.rewrite.personality

/**
 * The names describe figurative movement, not a promise that this drive can
 * turn its head, pivot in place or reproduce an exact shape on every floor.
 */
enum class Dance(
    val label: String,
    val description: String,
    internal val beats: List<Beat>,
) {
    HELLO(
        "Saludo",
        "Un pasito hacia adelante y otro de vuelta.",
        listOf(
            Beat(350, voice = DroidVoice.HELLO),
            Beat(360, 0.0, 0.26),
            Beat(440),
            Beat(360, 180.0, 0.26),
            Beat(500),
        ),
    ),
    DOUBLE_TAKE(
        "Curiosidad",
        "Dos pasitos en ángulo, una pausa de duda y un amague de vuelta.",
        listOf(
            Beat(350, voice = DroidVoice.CURIOUS),
            Beat(350, -50.0, 0.22),
            Beat(510),
            Beat(380, 80.0, 0.25),
            Beat(440, voice = DroidVoice.CURIOUS),
            Beat(390, 205.0, 0.23),
            Beat(500),
        ),
    ),
    CELEBRATE(
        "Festejo",
        "Cuatro pasitos cortos con ritmo de festejo.",
        listOf(
            Beat(350, voice = DroidVoice.HAPPY),
            Beat(360, 90.0, 0.27),
            Beat(390),
            Beat(360, 0.0, 0.27),
            Beat(420, voice = DroidVoice.HAPPY),
            Beat(360, -90.0, 0.27),
            Beat(390),
            Beat(360, 180.0, 0.27),
            Beat(525),
        ),
    ),
    ;

    val durationMs: Long = beats.sumOf { it.durationMs }
    val phases: Int = beats.size
}

/** One acoustic accent is emitted on entry to an explicitly marked rest. */
internal data class Beat(
    val durationMs: Long,
    val headingOffsetDeg: Double = 0.0,
    val speed: Double = 0.0,
    val voice: DroidVoice? = null,
)

enum class DroidVoice {
    HELLO,
    CURIOUS,
    HAPPY,
}
