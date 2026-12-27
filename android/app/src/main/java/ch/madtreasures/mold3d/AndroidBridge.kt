package ch.madtreasures.mold3d

import android.util.Log
import android.webkit.JavascriptInterface

/**
 * The object the page sees as `window.AndroidBridge`.
 *
 * Every method runs on the WebView's JS-bridge thread, never on the UI thread, and must not
 * throw: an exception here would surface in the page as an opaque "Java exception" error.
 * The names and signatures are the contract with the web app (and are kept by
 * proguard-rules.pro) - do not rename them.
 */
internal class AndroidBridge(private val host: Host) {

    /** What the bridge needs from the activity. All methods are safe to call from any thread. */
    interface Host {
        fun appInfoJson(): String
        fun takePendingImportJson(): String
        fun exportBegin(fileName: String, mime: String): String
        fun exportChunk(id: String, base64: String): Boolean
        fun exportEnd(id: String, action: String)
        fun exportAbort(id: String)
        fun performHaptic(kind: String)
        fun setKeepScreenOn(on: Boolean)
    }

    /** `{"versionName":"1.3.0","versionCode":4,"sdkInt":34,"device":"..","webview":"..","restored":false}` */
    @JavascriptInterface
    fun getAppInfo(): String = guarded("getAppInfo", "{}") { host.appInfoJson() }

    /**
     * A file the app was opened with, as `{"name":..,"url":..,"size":..}`, or `""` if there is
     * none. Each import is returned exactly once.
     */
    @JavascriptInterface
    fun getPendingImport(): String = guarded("getPendingImport", "") { host.takePendingImportJson() }

    /** Starts an export; returns its id, or `""` if no staging file could be created. */
    @JavascriptInterface
    fun saveBegin(fileName: String?, mime: String?): String =
        guarded("saveBegin", "") { host.exportBegin(fileName.orEmpty(), mime.orEmpty()) }

    /** Appends one base64-encoded chunk. Returns false if the chunk could not be written. */
    @JavascriptInterface
    fun saveChunk(id: String?, base64: String?): Boolean =
        guarded("saveChunk", false) { host.exportChunk(id.orEmpty(), base64.orEmpty()) }

    /**
     * Finishes an export. [action] is `"save"` (system "Save as" dialog) or `"share"` (share
     * sheet). The outcome arrives at `window.__nativeSaveResult({id, ok, message})`.
     */
    @JavascriptInterface
    fun saveEnd(id: String?, action: String?) =
        guarded("saveEnd", Unit) { host.exportEnd(id.orEmpty(), action.orEmpty()) }

    /** Discards an export and its staging file. */
    @JavascriptInterface
    fun saveAbort(id: String?) = guarded("saveAbort", Unit) { host.exportAbort(id.orEmpty()) }

    /** Short haptic feedback: `"tick"`, `"success"` or `"error"`. */
    @JavascriptInterface
    fun haptic(kind: String?) = guarded("haptic", Unit) { host.performHaptic(kind.orEmpty()) }

    /** Keeps the display awake while a long computation is running. */
    @JavascriptInterface
    fun keepScreenOn(on: Boolean) = guarded("keepScreenOn", Unit) { host.setKeepScreenOn(on) }

    private inline fun <T> guarded(name: String, fallback: T, block: () -> T): T =
        try {
            block()
        } catch (e: Throwable) {
            Log.e(TAG, "AndroidBridge.$name failed", e)
            fallback
        }

    companion object {
        private const val TAG = "Mold3D"
        const val JS_NAME = "AndroidBridge"
    }
}
