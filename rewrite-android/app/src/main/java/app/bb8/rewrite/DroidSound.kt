package app.bb8.rewrite

import android.content.Context
import android.media.AudioAttributes
import android.media.SoundPool
import app.bb8.rewrite.personality.DroidVoice

/** One effect at a time, from the phone. Neither audio start nor end signals robot movement. */
internal class DroidSound(context: Context) : AutoCloseable {
    enum class Cue { LAUNCH, ARRIVED, STOPPED }

    private val loaded = java.util.concurrent.ConcurrentHashMap.newKeySet<Int>()
    private val pool = SoundPool.Builder().setMaxStreams(1)
        .setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_ASSISTANCE_SONIFICATION)
            .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION).build()).build().also {
            it.setOnLoadCompleteListener { _, id, status -> if (status == 0) loaded.add(id) }
        }
    private val cues = mapOf(
        Cue.LAUNCH to load(context, R.raw.survey_launch),
        Cue.ARRIVED to load(context, R.raw.survey_arrived),
        Cue.STOPPED to load(context, R.raw.survey_stop),
    )
    private val voices = mapOf(
        DroidVoice.HELLO to load(context, R.raw.droid_voice_hello),
        DroidVoice.CURIOUS to load(context, R.raw.droid_voice_curious),
        DroidVoice.HAPPY to load(context, R.raw.droid_voice_happy),
    )
    private var stream = 0
    private var closed = false

    fun play(cue: Cue) = playId(cues[cue])
    fun play(voice: DroidVoice) = playId(voices[voice])

    fun silence() {
        if (!closed && stream != 0) pool.stop(stream)
        stream = 0
    }

    override fun close() {
        if (closed) return
        silence()
        closed = true
        pool.release()
    }

    private fun load(context: Context, id: Int) = pool.load(context, id, 1)

    private fun playId(id: Int?) {
        if (closed || id == null || id !in loaded) return
        silence()
        stream = pool.play(id, 0.55f, 0.55f, 1, 0, 1f)
    }
}
