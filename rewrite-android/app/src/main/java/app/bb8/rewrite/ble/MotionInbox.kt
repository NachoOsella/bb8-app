package app.bb8.rewrite.ble

import app.bb8.rewrite.core.Motion

/**
 * At most one queued input and one pending worker callback per control generation.
 * Invalidation is synchronous on the caller's thread. A late timer or GATT callback
 * cannot replay a retained GO while a STOP is still in the Handler's message queue.
 */
internal class MotionInbox {
    data class Control(val motion: Motion, val issued: Long, val manualUntil: Long?, val beatUntil: Long?)
    private var latest: Control? = null
    private var generation = 0L

    /** Non-null means the caller must schedule a drain for this generation. */
    @Synchronized fun offer(motion: Motion, issued: Long, manualUntil: Long? = null, beatUntil: Long? = null): Long? {
        val schedule = latest == null
        latest = Control(motion, issued, manualUntil, beatUntil)
        return if (schedule) generation else null
    }

    @Synchronized fun take(token: Long): Control? {
        if (token != generation) return null
        return latest.also { latest = null }
    }

    @Synchronized fun isCurrent(token: Long) = token == generation

    @Synchronized fun cancel() {
        generation++
        latest = null
    }
}
