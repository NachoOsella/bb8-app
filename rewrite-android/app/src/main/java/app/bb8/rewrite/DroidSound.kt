package app.bb8.rewrite

import android.content.Context
import android.media.AudioAttributes
import android.media.SoundPool

/** Phone UI effects only; audio availability is never used as motion or safety evidence. */
internal class DroidSound(context: Context) : AutoCloseable {
    enum class Cue { LAUNCH, ARRIVED, STOPPED }

    private val loaded = java.util.concurrent.ConcurrentHashMap.newKeySet<Int>()
    private val pool = SoundPool.Builder().setMaxStreams(1)
        .setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_ASSISTANCE_SONIFICATION)
            .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION).build()).build().also {
            it.setOnLoadCompleteListener { _, id, status -> if (status == 0) loaded.add(id) }
        }
    private val keys = mapOf(
        Cue.LAUNCH to pool.load(context, R.raw.survey_launch, 1),
        Cue.ARRIVED to pool.load(context, R.raw.survey_arrived, 1),
        Cue.STOPPED to pool.load(context, R.raw.survey_stop, 1),
    )
    fun play(cue: Cue) {
        val id = keys[cue] ?: return
        if (id in loaded) pool.play(id, 0.55f, 0.55f, 1, 0, 1f)
    }
    override fun close() { pool.release() }
}
