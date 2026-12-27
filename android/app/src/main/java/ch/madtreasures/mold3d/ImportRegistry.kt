package ch.madtreasures.mold3d

import android.net.Uri
import org.json.JSONObject
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap

/**
 * Files handed to the app by "Open with" / "Share". Each one is published to the page as
 * `https://appassets.androidplatform.net/__import/<id>` and queued until the page claims
 * it through `AndroidBridge.getPendingImport()`.
 *
 * In-memory only: the Uri permissions behind the entries die with the process anyway.
 */
internal class ImportRegistry {

    class Entry(val id: String, val uri: Uri, val name: String, val size: Long) {
        val url: String get() = LocalContentServer.ORIGIN + LocalContentServer.IMPORT_PREFIX + id

        /** `{"name":..,"url":..,"size":..}`; `size` is -1 when the source does not report one. */
        fun toJson(): String = JSONObject()
            .put("name", name)
            .put("url", url)
            .put("size", size)
            .toString()
    }

    private val entries = ConcurrentHashMap<String, Entry>()
    private val pending = ArrayDeque<Entry>()

    /** Registers [uri] and queues it for the page. */
    fun register(uri: Uri, name: String, size: Long): Entry {
        val entry = Entry(UUID.randomUUID().toString(), uri, name, size)
        entries[entry.id] = entry
        synchronized(pending) { pending.addLast(entry) }
        return entry
    }

    operator fun get(id: String): Entry? = entries[id]

    /** Oldest import the page has not claimed yet; each entry is returned exactly once. */
    fun takePending(): Entry? = synchronized(pending) { pending.removeFirstOrNull() }

    fun hasPending(): Boolean = synchronized(pending) { pending.isNotEmpty() }
}
