package ch.madtreasures.mold3d

import android.content.ContentResolver
import android.content.Context
import android.content.res.AssetManager
import android.util.Log
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import java.io.ByteArrayInputStream
import java.io.FileNotFoundException
import java.io.InputStream

/**
 * Serves the bundled web app at `https://appassets.androidplatform.net/` straight from the
 * APK assets (`assets/www/`), plus files handed to the app by other apps under
 * `/__import/<id>`. Every http(s) request the WebView makes is answered here; nothing is
 * ever passed on to the network.
 *
 * Called on WebView worker threads, so everything in here is thread-safe.
 */
internal class LocalContentServer(
    context: Context,
    private val imports: ImportRegistry,
) {
    private val assets: AssetManager = context.applicationContext.assets
    private val resolver: ContentResolver = context.applicationContext.contentResolver

    /**
     * @return the response for [request], or `null` for schemes the WebView resolves on its
     * own (`blob:`, `data:`, `about:`).
     */
    fun handle(request: WebResourceRequest): WebResourceResponse? {
        val uri = request.url
        val scheme = uri.scheme?.lowercase()
        if (scheme != "https" && scheme != "http") return null
        if (scheme != "https" || !HOST.equals(uri.host, ignoreCase = true)) {
            Log.w(TAG, "Blocked request to foreign origin: ${uri.scheme}://${uri.host}")
            return error(403, "Forbidden", "This app is offline; only bundled content is available.")
        }
        val method = request.method?.uppercase() ?: "GET"
        if (method != "GET" && method != "HEAD") {
            return error(405, "Method Not Allowed", "Only GET is supported.")
        }
        val headOnly = method == "HEAD"
        val path = uri.path.orEmpty()
        return if (path.startsWith(IMPORT_PREFIX)) {
            serveImport(path.substring(IMPORT_PREFIX.length), headOnly)
        } else {
            serveAsset(path, headOnly)
        }
    }

    private fun serveAsset(urlPath: String, headOnly: Boolean): WebResourceResponse {
        val assetPath = assetPathFor(urlPath)
            ?: return error(404, "Not Found", "Invalid path.")
        val stream: InputStream = try {
            assets.open(assetPath, AssetManager.ACCESS_STREAMING)
        } catch (_: FileNotFoundException) {
            return notFound(urlPath)
        } catch (e: Exception) {
            // Directories and unreadable entries end up here as well.
            Log.w(TAG, "Cannot open asset $assetPath", e)
            return notFound(urlPath)
        }

        val extension = assetPath.substringAfterLast('/').substringAfterLast('.', "").lowercase()
        val mime = MIME_TYPES[extension] ?: "application/octet-stream"
        val encoding = if (extension in TEXT_EXTENSIONS) "utf-8" else null
        val headers = baseHeaders("no-cache")
        // For APK assets available() is the exact remaining length of the entry.
        val length = try { stream.available() } catch (_: Exception) { -1 }
        if (length in 0 until Int.MAX_VALUE) headers["Content-Length"] = length.toString()

        val body = if (headOnly) {
            closeQuietly(stream)
            EMPTY.inputStream()
        } else {
            stream
        }
        return WebResourceResponse(mime, encoding, 200, "OK", headers, body)
    }

    private fun serveImport(id: String, headOnly: Boolean): WebResourceResponse {
        val entry = imports[id]
            ?: return error(404, "Not Found", "Unknown import.")
        return try {
            val descriptor = resolver.openAssetFileDescriptor(entry.uri, "r")
                ?: return error(404, "Not Found", "The file is no longer available.")
            val headers = baseHeaders("no-store")
            val length = descriptor.declaredLength
            if (length >= 0) headers["Content-Length"] = length.toString()
            val body: InputStream = if (headOnly) {
                descriptor.close()
                EMPTY.inputStream()
            } else {
                descriptor.createInputStream()
            }
            WebResourceResponse("application/octet-stream", null, 200, "OK", headers, body)
        } catch (e: SecurityException) {
            Log.w(TAG, "No permission to read import ${entry.uri}", e)
            error(403, "Forbidden", "Access to the file was revoked.")
        } catch (e: FileNotFoundException) {
            Log.w(TAG, "Import vanished: ${entry.uri}", e)
            error(404, "Not Found", "The file is no longer available.")
        } catch (e: Exception) {
            Log.w(TAG, "Cannot read import ${entry.uri}", e)
            error(500, "Internal Error", "The file could not be read.")
        }
    }

    /** Maps a URL path to an asset path below `www/`, or `null` if it tries to escape it. */
    private fun assetPathFor(urlPath: String): String? {
        val segments = urlPath.split('/').filter { it.isNotEmpty() }
        for (segment in segments) {
            if (segment == "." || segment == ".." || segment.contains('\\') || segment.contains('\u0000')) {
                return null
            }
        }
        val relative = segments.joinToString("/")
        return when {
            relative.isEmpty() -> "$ASSET_ROOT/index.html"
            urlPath.endsWith("/") -> "$ASSET_ROOT/$relative/index.html"
            else -> "$ASSET_ROOT/$relative"
        }
    }

    private fun notFound(urlPath: String): WebResourceResponse =
        error(404, "Not Found", "Not found: $urlPath")

    private fun error(status: Int, reason: String, message: String): WebResourceResponse =
        WebResourceResponse(
            "text/plain",
            "utf-8",
            status,
            reason,
            baseHeaders("no-store"),
            ByteArrayInputStream(message.toByteArray(Charsets.UTF_8)),
        )

    private fun baseHeaders(cacheControl: String): MutableMap<String, String> = hashMapOf(
        "Cache-Control" to cacheControl,
        // Cross-origin isolation (SharedArrayBuffer / wasm threads) where the WebView supports it.
        "Cross-Origin-Opener-Policy" to "same-origin",
        "Cross-Origin-Embedder-Policy" to "require-corp",
        "Cross-Origin-Resource-Policy" to "same-origin",
        // Lets blob:/data: workers and sandboxed frames of the app fetch local content too.
        "Access-Control-Allow-Origin" to "*",
    )

    private fun closeQuietly(stream: InputStream) {
        try {
            stream.close()
        } catch (_: Exception) {
        }
    }

    companion object {
        private const val TAG = "Mold3D"

        const val HOST = "appassets.androidplatform.net"
        const val ORIGIN = "https://$HOST"
        const val START_URL = "$ORIGIN/"
        const val IMPORT_PREFIX = "/__import/"

        private const val ASSET_ROOT = "www"
        private val EMPTY = ByteArray(0)

        private val MIME_TYPES: Map<String, String> = mapOf(
            // Documents, scripts, styles
            "html" to "text/html",
            "htm" to "text/html",
            "js" to "text/javascript",
            "mjs" to "text/javascript",
            "css" to "text/css",
            "json" to "application/json",
            "map" to "application/json",
            "webmanifest" to "application/manifest+json",
            "xml" to "application/xml",
            "txt" to "text/plain",
            "csv" to "text/csv",
            "wasm" to "application/wasm",
            // Images
            "svg" to "image/svg+xml",
            "png" to "image/png",
            "jpg" to "image/jpeg",
            "jpeg" to "image/jpeg",
            "gif" to "image/gif",
            "webp" to "image/webp",
            "avif" to "image/avif",
            "ico" to "image/x-icon",
            "hdr" to "image/vnd.radiance",
            "ktx2" to "image/ktx2",
            // Fonts
            "woff2" to "font/woff2",
            "woff" to "font/woff",
            "ttf" to "font/ttf",
            "otf" to "font/otf",
            // 3D models
            "stl" to "model/stl",
            "obj" to "model/obj",
            "3mf" to "model/3mf",
            "glb" to "model/gltf-binary",
            "gltf" to "model/gltf+json",
            // Misc
            "bin" to "application/octet-stream",
            "zip" to "application/zip",
            "pdf" to "application/pdf",
            "mp3" to "audio/mpeg",
            "ogg" to "audio/ogg",
            "wav" to "audio/wav",
            "mp4" to "video/mp4",
            "webm" to "video/webm",
        )

        private val TEXT_EXTENSIONS: Set<String> = setOf(
            "html", "htm", "js", "mjs", "css", "json", "map", "webmanifest", "xml", "txt", "csv",
            "svg", "gltf", "obj",
        )
    }
}
