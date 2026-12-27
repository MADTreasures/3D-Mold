package ch.madtreasures.mold3d

import android.content.Context
import android.util.Base64
import android.util.Log
import android.webkit.MimeTypeMap
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap

/**
 * Stages files produced by the page on disk (`cacheDir/exports/<id>/<file name>`) so that
 * exports of any size can be handed to the system document picker or the share sheet without
 * ever being held in memory.
 *
 * Thread-safe: the page writes from the WebView's JS-bridge thread while the activity reads
 * from the UI and I/O threads.
 */
internal class ExportManager(context: Context) {

    class Export internal constructor(
        val id: String,
        val fileName: String,
        val mime: String,
        val file: File,
    ) {
        internal var output: FileOutputStream? = null

        /** First write error, if any; reported to the page when it finishes the export. */
        @Volatile
        var error: String? = null
            internal set

        /** True once the page has finished writing (the file is complete and closed). */
        @Volatile
        var complete: Boolean = false
            internal set

        /** Set when the file was handed to the share sheet; kept on disk for the receiver. */
        @Volatile
        var sharedAt: Long = 0L

        /** True while a document picker / copy for this export is in flight. */
        @Volatile
        var busy: Boolean = false
    }

    private val root = File(context.applicationContext.cacheDir, DIRECTORY)
    private val exports = ConcurrentHashMap<String, Export>()

    operator fun get(id: String): Export? = exports[id]

    /** Starts a new export and returns its id, or "" if the staging file cannot be created. */
    fun begin(fileName: String, mime: String): String {
        pruneFinished()
        val id = UUID.randomUUID().toString()
        val directory = File(root, id)
        val export = Export(
            id = id,
            fileName = sanitizeFileName(fileName),
            mime = mime.trim().ifEmpty { DEFAULT_MIME },
            file = File(directory, sanitizeFileName(fileName)),
        )
        return try {
            if (!directory.mkdirs() && !directory.isDirectory) {
                throw IOException("cannot create ${directory.path}")
            }
            export.output = FileOutputStream(export.file, false)
            exports[id] = export
            id
        } catch (e: Exception) {
            Log.e(TAG, "saveBegin failed for $fileName", e)
            directory.deleteRecursively()
            ""
        }
    }

    /** Appends one base64 chunk. Returns false (and remembers the error) if that fails. */
    fun append(id: String, base64: String): Boolean {
        val export = exports[id] ?: return false
        synchronized(export) {
            if (export.error != null) return false
            val output = export.output
            if (output == null) {
                export.error = "export already finished"
                return false
            }
            return try {
                output.write(Base64.decode(base64, Base64.DEFAULT))
                true
            } catch (e: IllegalArgumentException) {
                export.error = "invalid base64 data"
                false
            } catch (e: IOException) {
                Log.e(TAG, "saveChunk failed for ${export.fileName}", e)
                export.error = e.message ?: "write failed"
                false
            } catch (e: OutOfMemoryError) {
                export.error = "out of memory"
                false
            }
        }
    }

    /** Flushes and closes the staging file. Returns the export, or null for an unknown id. */
    fun finishWriting(id: String): Export? {
        val export = exports[id] ?: return null
        synchronized(export) {
            val output = export.output
            if (output != null) {
                export.output = null
                try {
                    output.fd.sync()
                } catch (_: IOException) {
                }
                try {
                    output.close()
                } catch (e: IOException) {
                    if (export.error == null) export.error = e.message ?: "write failed"
                }
            }
            export.complete = true
        }
        return export
    }

    /** Drops an export and its staging file. */
    fun remove(id: String) {
        val export = exports.remove(id) ?: return
        synchronized(export) {
            try {
                export.output?.close()
            } catch (_: IOException) {
            }
            export.output = null
        }
        export.file.parentFile?.deleteRecursively()
    }

    /** Drops every export the page was still writing (used when the page itself is gone). */
    fun abortUnfinished() {
        for (export in exports.values.toList()) {
            if (!export.complete) remove(export.id)
        }
    }

    /**
     * Re-attaches a staged file after the activity was recreated while the document picker
     * was open. Returns null if the file did not survive.
     */
    fun restore(id: String, fileName: String, mime: String): Export? {
        exports[id]?.let { return it }
        if (!ID_PATTERN.matches(id)) return null
        val safeName = sanitizeFileName(fileName)
        val file = File(File(root, id), safeName)
        if (!file.isFile) return null
        val export = Export(id, safeName, mime, file).apply { complete = true }
        exports[id] = export
        return export
    }

    /** Deletes staged files left behind by earlier runs. Call once per cold start. */
    fun deleteLeftovers(keepId: String?) {
        val directories = root.listFiles() ?: return
        for (directory in directories) {
            val name = directory.name
            if (name == keepId || exports.containsKey(name)) continue
            directory.deleteRecursively()
        }
    }

    /**
     * Frees finished exports nobody needs any more: cancelled saves immediately, shared
     * files once the receiving app has had ample time to read them.
     */
    private fun pruneFinished() {
        val now = System.currentTimeMillis()
        for (export in exports.values.toList()) {
            if (!export.complete || export.busy) continue
            val shared = export.sharedAt
            if (shared == 0L || now - shared > SHARED_FILE_LIFETIME_MS) remove(export.id)
        }
    }

    companion object {
        private const val TAG = "Mold3D"
        private const val DIRECTORY = "exports"
        private const val DEFAULT_MIME = "application/octet-stream"
        private const val MAX_FILE_NAME_LENGTH = 120
        private const val SHARED_FILE_LIFETIME_MS = 60L * 60L * 1000L

        private val ID_PATTERN = Regex("[0-9a-fA-F-]{36}")
        private val FORBIDDEN_CHARS = Regex("[\\\\/:*?\"<>|\\p{Cntrl}]")

        /** Reduces a page-supplied name to a single safe path segment. */
        fun sanitizeFileName(raw: String): String {
            var name = FORBIDDEN_CHARS.replace(raw, "_").trim().trimStart('.').trimEnd('.', ' ')
            if (name.isEmpty()) name = "export.bin"
            if (name.length > MAX_FILE_NAME_LENGTH) {
                val extension = name.substringAfterLast('.', "").take(10)
                val stem = name.substringBeforeLast('.')
                name = if (extension.isEmpty()) {
                    name.take(MAX_FILE_NAME_LENGTH)
                } else {
                    stem.take(MAX_FILE_NAME_LENGTH - extension.length - 1) + "." + extension
                }
            }
            return name
        }

        /**
         * MIME type to request from the document picker so that the provider keeps
         * [fileName] exactly as given. Storage providers append the extension they associate
         * with the requested type whenever it disagrees with the name ("mold.stl" saved as
         * application/octet-stream becomes "mold.stl.bin" on devices that know .stl), so the
         * platform's own mapping for the extension wins over what the page asked for.
         */
        fun documentMimeFor(fileName: String, requested: String): String {
            val wanted = requested.trim().ifEmpty { DEFAULT_MIME }
            val extension = fileName.substringAfterLast('.', "").lowercase()
            if (extension.isEmpty()) return wanted
            val map = MimeTypeMap.getSingleton()
            map.getMimeTypeFromExtension(extension)?.let { return it }
            val extensionOfWanted = map.getExtensionFromMimeType(wanted)
            return if (extensionOfWanted == null || extensionOfWanted == extension) wanted else DEFAULT_MIME
        }
    }
}
