package ch.madtreasures.mold3d

import android.annotation.SuppressLint
import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.ClipData
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.provider.DocumentsContract
import android.provider.OpenableColumns
import android.util.Log
import android.util.TypedValue
import android.view.Gravity
import android.view.HapticFeedbackConstants
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.webkit.ConsoleMessage
import android.webkit.GeolocationPermissions
import android.webkit.PermissionRequest
import android.webkit.RenderProcessGoneDetail
import android.webkit.ServiceWorkerClient
import android.webkit.ServiceWorkerController
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContract
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.FileProvider
import androidx.core.content.IntentCompat
import androidx.core.graphics.createBitmap
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.webkit.WebSettingsCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import org.json.JSONObject
import java.io.File
import java.io.FileInputStream
import java.io.IOException
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import kotlin.math.max

/**
 * The whole native app: one activity hosting the bundled web app in a WebView.
 *
 * - content is served offline from the APK by [LocalContentServer]
 * - `window.AndroidBridge` ([AndroidBridge]) gives the page file export, haptics etc.
 * - files arriving through "Open with" / "Share" are queued in [ImportRegistry]
 *
 * The activity handles all configuration changes itself (see the manifest), so the WebView -
 * and with it a possibly long-running mold computation - survives rotation, resizing and
 * keyboard changes.
 */
class MainActivity : ComponentActivity(), AndroidBridge.Host {

    private val mainHandler = Handler(Looper.getMainLooper())
    private val io: ExecutorService = Executors.newSingleThreadExecutor { runnable ->
        Thread(runnable, "mold3d-io").apply { isDaemon = true }
    }

    private val imports = ImportRegistry()
    private lateinit var exports: ExportManager
    private lateinit var contentServer: LocalContentServer

    private lateinit var container: FrameLayout
    private var webView: WebView? = null
    private var errorPanel: View? = null

    @Volatile
    private var webViewVersion: String = ""

    /** Callback of the `<input type=file>` chooser currently on screen, if any. */
    private var fileChooserCallback: ValueCallback<Array<Uri>>? = null

    /** Exports waiting for their turn at the "Save as" dialog, and the one currently in it. */
    private val saveQueue = ArrayDeque<String>()
    private var activeSaveId: String? = null

    /** True if [activeSaveId] was restored after the activity had been recreated. */
    private var activeSaveRestored = false

    private val rendererCrashTimes = ArrayDeque<Long>()

    private val openDocument =
        registerForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
            deliverFileChooserResult(uri?.let { arrayOf(it) })
        }

    private val openDocuments =
        registerForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { uris ->
            deliverFileChooserResult(uris.takeIf { it.isNotEmpty() }?.toTypedArray())
        }

    private val createDocument =
        registerForActivityResult(CreateDocument()) { uri -> onSaveTargetChosen(uri) }

    private val backCallback = object : OnBackPressedCallback(true) {
        override fun handleOnBackPressed() = askPageToHandleBack()
    }

    // ---------------------------------------------------------------------------------------
    // Lifecycle
    // ---------------------------------------------------------------------------------------

    /**
     * True when the page is loaded again for a session the user never left: Android rebuilt
     * the activity, or the WebView renderer was restarted. The page then reopens its model.
     */
    @Volatile
    private var sessionRestored = false

    override fun onCreate(savedInstanceState: Bundle?) {
        sessionRestored = savedInstanceState != null
        enableEdgeToEdge(
            statusBarStyle = SystemBarStyle.dark(Color.TRANSPARENT),
            navigationBarStyle = SystemBarStyle.dark(Color.TRANSPARENT),
        )
        super.onCreate(savedInstanceState)

        exports = ExportManager(this)
        contentServer = LocalContentServer(this, imports)

        // A "Save as" dialog that was open while the activity got recreated still delivers
        // its result; keep the staged file for it and throw away everything else.
        savedInstanceState?.getStringArray(STATE_ACTIVE_SAVE)?.takeIf { it.size == 3 }?.let { saved ->
            if (exports.restore(saved[0], saved[1], saved[2]) != null) {
                activeSaveId = saved[0]
                activeSaveRestored = true
            }
        }
        val keepExport = activeSaveId
        io.execute { exports.deleteLeftovers(keepExport) }

        container = FrameLayout(this).apply {
            setBackgroundColor(BACKGROUND_COLOR)
        }
        setContentView(
            container,
            ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            ),
        )
        // Edge-to-edge: keep the page clear of status bar, navigation bar, display cutout and
        // the on-screen keyboard by padding its container.
        ViewCompat.setOnApplyWindowInsetsListener(container) { view, windowInsets ->
            val bars = windowInsets.getInsets(
                WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout(),
            )
            val ime = windowInsets.getInsets(WindowInsetsCompat.Type.ime())
            view.setPadding(bars.left, bars.top, bars.right, max(bars.bottom, ime.bottom))
            WindowInsetsCompat.CONSUMED
        }

        onBackPressedDispatcher.addCallback(this, backCallback)

        if (prepareWebViewRuntime()) {
            createWebView()
        } else {
            showErrorPanel(
                getString(R.string.error_no_webview_title),
                getString(R.string.error_no_webview_body),
                retry = false,
            )
        }

        // After a recreation the page starts from scratch and the original intent is stale.
        val fromHistory = intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY != 0
        if (savedInstanceState == null && !fromHistory) handleIntent(intent)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleIntent(intent)
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        val id = activeSaveId ?: return
        val export = exports[id] ?: return
        outState.putStringArray(STATE_ACTIVE_SAVE, arrayOf(id, export.fileName, export.mime))
    }

    override fun onDestroy() {
        mainHandler.removeCallbacksAndMessages(null)
        fileChooserCallback = null
        destroyWebView()
        io.shutdown()
        super.onDestroy()
    }

    // ---------------------------------------------------------------------------------------
    // WebView
    // ---------------------------------------------------------------------------------------

    /** One-time, process-wide WebView setup. Returns false if no WebView is installed. */
    private fun prepareWebViewRuntime(): Boolean = try {
        WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG)
        webViewVersion = WebViewCompat.getCurrentWebViewPackage(this)?.versionName.orEmpty()
        // Service workers fetch outside of WebViewClient; route them through the same server.
        ServiceWorkerController.getInstance().apply {
            serviceWorkerWebSettings.allowFileAccess = false
            serviceWorkerWebSettings.allowContentAccess = false
            setServiceWorkerClient(object : ServiceWorkerClient() {
                override fun shouldInterceptRequest(request: WebResourceRequest): WebResourceResponse? =
                    contentServer.handle(request)
            })
        }
        true
    } catch (e: Throwable) {
        Log.e(TAG, "WebView is not available", e)
        false
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun createWebView() {
        removeErrorPanel()
        val view = try {
            WebView(this)
        } catch (e: Throwable) {
            Log.e(TAG, "Cannot create WebView", e)
            showErrorPanel(
                getString(R.string.error_no_webview_title),
                getString(R.string.error_no_webview_body),
                retry = false,
            )
            return
        }

        view.setBackgroundColor(BACKGROUND_COLOR)
        view.overScrollMode = View.OVER_SCROLL_NEVER
        view.isVerticalScrollBarEnabled = false
        view.isHorizontalScrollBarEnabled = false
        view.isFocusable = true
        view.isFocusableInTouchMode = true
        // Keep the renderer (and the model it holds) alive while a picker or another app
        // covers the activity.
        view.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, false)

        view.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = false
            allowContentAccess = true
            setSupportZoom(false)
            builtInZoomControls = false
            displayZoomControls = false
            textZoom = 100
            setSupportMultipleWindows(false)
            javaScriptCanOpenWindowsAutomatically = false
            setGeolocationEnabled(false)
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            cacheMode = WebSettings.LOAD_DEFAULT
            safeBrowsingEnabled = false
            if (WebViewFeature.isFeatureSupported(WebViewFeature.ALGORITHMIC_DARKENING)) {
                // The page ships its own dark design; never let the WebView recolour it.
                WebSettingsCompat.setAlgorithmicDarkeningAllowed(this, false)
            }
        }

        view.webViewClient = AppWebViewClient()
        view.webChromeClient = AppWebChromeClient()
        view.addJavascriptInterface(AndroidBridge(this), AndroidBridge.JS_NAME)

        container.addView(
            view,
            FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT,
            ),
        )
        webView = view
        view.loadUrl(LocalContentServer.START_URL)
        view.requestFocus()
    }

    private fun destroyWebView() {
        val view = webView ?: return
        webView = null
        container.removeView(view)
        view.removeJavascriptInterface(AndroidBridge.JS_NAME)
        view.stopLoading()
        view.destroy()
    }

    private fun evaluate(script: String, callback: ((String?) -> Unit)? = null) {
        val view = webView
        if (view == null) {
            callback?.invoke(null)
            return
        }
        view.evaluateJavascript(script) { result -> callback?.invoke(result) }
    }

    private inner class AppWebViewClient : WebViewClient() {

        override fun shouldInterceptRequest(
            view: WebView,
            request: WebResourceRequest,
        ): WebResourceResponse? = contentServer.handle(request)

        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            val url = request.url
            val scheme = url.scheme?.lowercase()
            if (scheme == "https" && LocalContentServer.HOST.equals(url.host, ignoreCase = true)) {
                return false // the app itself
            }
            if (scheme == "about") return false
            // Everything else leaves the app (or is dropped): the WebView stays on the bundle.
            if (scheme in EXTERNAL_SCHEMES && (request.isForMainFrame || request.hasGesture())) {
                openExternally(url)
            } else {
                Log.w(TAG, "Blocked navigation to $url")
            }
            return true
        }

        override fun onPageFinished(view: WebView, url: String?) {
            deliverPendingImports(0)
        }

        override fun onReceivedError(
            view: WebView,
            request: WebResourceRequest,
            error: WebResourceError,
        ) {
            Log.w(TAG, "Load error ${error.errorCode} (${error.description}) for ${request.url}")
        }

        override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
            Log.e(TAG, "WebView renderer gone (crashed=${detail.didCrash()})")
            if (view === webView) onRendererGone() else view.destroy()
            return true // handled: do not take the whole app down
        }
    }

    private inner class AppWebChromeClient : WebChromeClient() {

        override fun onConsoleMessage(message: ConsoleMessage): Boolean {
            logConsoleMessage(message)
            return true
        }

        override fun onShowFileChooser(
            webView: WebView,
            filePathCallback: ValueCallback<Array<Uri>>,
            fileChooserParams: FileChooserParams,
        ): Boolean {
            // A chooser that never reported back must not leave its <input> dead.
            fileChooserCallback?.onReceiveValue(null)
            fileChooserCallback = filePathCallback
            return try {
                // STL/OBJ/3MF have no dependable MIME types, so offer every file.
                if (fileChooserParams.mode == FileChooserParams.MODE_OPEN_MULTIPLE) {
                    openDocuments.launch(ANY_FILE)
                } else {
                    openDocument.launch(ANY_FILE)
                }
                true
            } catch (e: ActivityNotFoundException) {
                Log.e(TAG, "No document picker available", e)
                fileChooserCallback = null
                false
            }
        }

        override fun onPermissionRequest(request: PermissionRequest) = request.deny()

        override fun onGeolocationPermissionsShowPrompt(
            origin: String,
            callback: GeolocationPermissions.Callback,
        ) = callback.invoke(origin, false, false)

        override fun getDefaultVideoPoster(): Bitmap = createBitmap(1, 1)
    }

    private fun deliverFileChooserResult(uris: Array<Uri>?) {
        val callback = fileChooserCallback ?: return
        fileChooserCallback = null
        callback.onReceiveValue(uris)
    }

    private fun logConsoleMessage(message: ConsoleMessage) {
        val level = message.messageLevel()
        val isProblem = level == ConsoleMessage.MessageLevel.ERROR ||
            level == ConsoleMessage.MessageLevel.WARNING
        val text = if (isProblem) {
            val source = message.sourceId().orEmpty().substringAfterLast('/')
            "${message.message()} [$source:${message.lineNumber()}]"
        } else {
            message.message().orEmpty()
        }
        val priority = when (level) {
            ConsoleMessage.MessageLevel.ERROR -> Log.ERROR
            ConsoleMessage.MessageLevel.WARNING -> Log.WARN
            ConsoleMessage.MessageLevel.DEBUG, ConsoleMessage.MessageLevel.TIP -> Log.DEBUG
            else -> Log.INFO
        }
        // Logcat truncates long lines; split instead.
        var start = 0
        do {
            val end = minOf(text.length, start + LOG_CHUNK)
            Log.println(priority, TAG, text.substring(start, end))
            start = end
        } while (start < text.length)
    }

    private fun openExternally(url: Uri) {
        try {
            startActivity(Intent(Intent.ACTION_VIEW, url).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        } catch (e: ActivityNotFoundException) {
            toast(getString(R.string.toast_no_app_for_link))
        } catch (e: SecurityException) {
            toast(getString(R.string.toast_no_app_for_link))
        }
    }

    // ---------------------------------------------------------------------------------------
    // Renderer loss (out of memory, crash)
    // ---------------------------------------------------------------------------------------

    private fun onRendererGone() {
        // Everything the lost page had in flight is void now.
        fileChooserCallback = null
        exports.abortUnfinished()
        window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        destroyWebView()

        val now = System.currentTimeMillis()
        rendererCrashTimes.addLast(now)
        while (rendererCrashTimes.isNotEmpty() && now - rendererCrashTimes.first() > CRASH_WINDOW_MS) {
            rendererCrashTimes.removeFirst()
        }
        if (rendererCrashTimes.size >= CRASH_LIMIT) {
            // Restarting again would only loop; let the user decide when to retry.
            rendererCrashTimes.clear()
            showErrorPanel(
                getString(R.string.error_renderer_title),
                getString(R.string.error_renderer_body),
                retry = true,
            )
        } else {
            toast(getString(R.string.toast_renderer_restarted))
            sessionRestored = true
            mainHandler.post { if (webView == null && !isFinishing && !isDestroyed) createWebView() }
        }
    }

    private fun showErrorPanel(heading: String, message: String, retry: Boolean) {
        removeErrorPanel()
        val padding = dp(24)
        val panel = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setPadding(padding, padding, padding, padding)
            addView(TextView(context).apply {
                text = heading
                gravity = Gravity.CENTER
                setTextColor(context.getColor(R.color.app_text))
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 20f)
            })
            addView(TextView(context).apply {
                text = message
                gravity = Gravity.CENTER
                setTextColor(context.getColor(R.color.app_text_muted))
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f)
                setPadding(0, dp(12), 0, dp(20))
            })
            if (retry) {
                addView(
                    Button(context).apply {
                        text = getString(R.string.error_renderer_retry)
                        setOnClickListener { createWebView() }
                    },
                    LinearLayout.LayoutParams(
                        LinearLayout.LayoutParams.WRAP_CONTENT,
                        LinearLayout.LayoutParams.WRAP_CONTENT,
                    ),
                )
            }
        }
        container.addView(
            panel,
            FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT,
            ),
        )
        errorPanel = panel
    }

    private fun removeErrorPanel() {
        errorPanel?.let { container.removeView(it) }
        errorPanel = null
    }

    // ---------------------------------------------------------------------------------------
    // Back button
    // ---------------------------------------------------------------------------------------

    private fun askPageToHandleBack() {
        if (webView == null) {
            systemBack()
            return
        }
        var settled = false
        // A page that is too busy to answer must not trap the user in the app.
        val timeout = Runnable {
            if (!settled) {
                settled = true
                systemBack()
            }
        }
        mainHandler.postDelayed(timeout, BACK_TIMEOUT_MS)
        evaluate(BACK_SCRIPT) { result ->
            if (!settled) {
                settled = true
                mainHandler.removeCallbacks(timeout)
                if (result != "\"handled\"") systemBack()
            }
        }
    }

    /** The system's default back behaviour (leave the app). */
    private fun systemBack() {
        if (isFinishing || isDestroyed) return
        backCallback.isEnabled = false
        try {
            onBackPressedDispatcher.onBackPressed()
        } finally {
            backCallback.isEnabled = true
        }
    }

    // ---------------------------------------------------------------------------------------
    // Import: "Open with" / "Share"
    // ---------------------------------------------------------------------------------------

    private fun handleIntent(intent: Intent?) {
        intent ?: return
        val uri: Uri = when (intent.action) {
            Intent.ACTION_VIEW -> intent.data
            Intent.ACTION_SEND ->
                IntentCompat.getParcelableExtra(intent, Intent.EXTRA_STREAM, Uri::class.java)
                    ?: intent.clipData?.takeIf { it.itemCount > 0 }?.getItemAt(0)?.uri
            else -> null
        } ?: return
        val scheme = uri.scheme?.lowercase()
        if (scheme != "content" && scheme != "file") return

        io.execute {
            val described = describeImport(uri)
            mainHandler.post {
                if (isDestroyed) return@post
                if (described == null) {
                    toast(getString(R.string.toast_import_failed))
                } else {
                    val entry = imports.register(uri, described.first, described.second)
                    Log.i(TAG, "Import queued: ${entry.name} (${entry.size} bytes)")
                    deliverPendingImports(0)
                }
            }
        }
    }

    /** Display name and size (-1 if unknown) of [uri], or null if it cannot be read. */
    private fun describeImport(uri: Uri): Pair<String, Long>? {
        var name: String? = null
        var size = -1L
        try {
            if (uri.scheme.equals("file", ignoreCase = true)) {
                val file = File(uri.path ?: return null).canonicalFile
                // Never let another app point us at our own private storage.
                val ownData = File(applicationInfo.dataDir).canonicalPath
                if (file.path == ownData || file.path.startsWith("$ownData/")) return null
                name = file.name
                size = file.length()
            } else {
                contentResolver.query(uri, null, null, null, null)?.use { cursor ->
                    if (cursor.moveToFirst()) {
                        val nameColumn = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                        if (nameColumn >= 0 && !cursor.isNull(nameColumn)) {
                            name = cursor.getString(nameColumn)
                        }
                        val sizeColumn = cursor.getColumnIndex(OpenableColumns.SIZE)
                        if (sizeColumn >= 0 && !cursor.isNull(sizeColumn)) {
                            size = cursor.getLong(sizeColumn)
                        }
                    }
                }
            }
        } catch (e: Exception) {
            Log.w(TAG, "Cannot query metadata of $uri", e)
        }
        // Make sure the file can really be opened before announcing it to the page.
        try {
            val descriptor = contentResolver.openAssetFileDescriptor(uri, "r") ?: return null
            descriptor.use {
                if (size < 0 && it.length >= 0) size = it.length
            }
        } catch (e: Exception) {
            Log.w(TAG, "Cannot open $uri", e)
            return null
        }
        val displayName = name?.takeIf { it.isNotBlank() }
            ?: uri.lastPathSegment?.substringAfterLast('/')?.takeIf { it.isNotBlank() }
            ?: "model"
        return displayName to size
    }

    /**
     * Hands queued imports to the page through `window.__nativeImport`. The page claims them
     * via `getPendingImport()`, exactly like its own start-up code does, so an import can
     * neither get lost nor arrive twice. While the page is not ready yet (cold start) the
     * imports simply stay queued; a few retries cover pages that install their handler late.
     */
    private fun deliverPendingImports(attempt: Int) {
        if (!imports.hasPending() || webView == null) return
        evaluate(IMPORT_SCRIPT) { result ->
            if (result != "true" && imports.hasPending() && attempt < IMPORT_RETRY_DELAYS_MS.size) {
                mainHandler.postDelayed(
                    { deliverPendingImports(attempt + 1) },
                    IMPORT_RETRY_DELAYS_MS[attempt],
                )
            }
        }
    }

    // ---------------------------------------------------------------------------------------
    // AndroidBridge.Host - called on the JS-bridge thread
    // ---------------------------------------------------------------------------------------

    override fun appInfoJson(): String = JSONObject()
        .put("versionName", BuildConfig.VERSION_NAME)
        .put("versionCode", BuildConfig.VERSION_CODE)
        .put("sdkInt", Build.VERSION.SDK_INT)
        .put("device", "${Build.MANUFACTURER} ${Build.MODEL}".trim())
        .put("webview", webViewVersion)
        .put("restored", sessionRestored)
        .toString()

    override fun takePendingImportJson(): String = imports.takePending()?.toJson().orEmpty()

    override fun exportBegin(fileName: String, mime: String): String = exports.begin(fileName, mime)

    override fun exportChunk(id: String, base64: String): Boolean = exports.append(id, base64)

    override fun exportEnd(id: String, action: String) {
        val export = exports.finishWriting(id)
        if (export == null) {
            postSaveResult(id, false, "unknown export id")
            return
        }
        val error = export.error
        if (error != null) {
            exports.remove(id)
            postSaveResult(id, false, error)
            return
        }
        when (action) {
            "save" -> runOnUiThread {
                saveQueue.addLast(id)
                launchNextSave()
            }
            "share" -> runOnUiThread { share(export) }
            else -> postSaveResult(id, false, "unknown action: $action")
        }
    }

    override fun exportAbort(id: String) {
        exports.remove(id)
        runOnUiThread { saveQueue.remove(id) }
    }

    override fun performHaptic(kind: String) = runOnUiThread {
        val feedback = when (kind) {
            "success" ->
                if (Build.VERSION.SDK_INT >= 30) HapticFeedbackConstants.CONFIRM
                else HapticFeedbackConstants.CONTEXT_CLICK
            "error" ->
                if (Build.VERSION.SDK_INT >= 30) HapticFeedbackConstants.REJECT
                else HapticFeedbackConstants.LONG_PRESS
            else -> HapticFeedbackConstants.CLOCK_TICK
        }
        (webView ?: container).performHapticFeedback(feedback)
    }

    override fun setKeepScreenOn(on: Boolean) = runOnUiThread {
        if (on) {
            window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        } else {
            window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        }
    }

    // ---------------------------------------------------------------------------------------
    // Export: "Save as" and share
    // ---------------------------------------------------------------------------------------

    /** Opens the "Save as" dialog for the next queued export; one dialog at a time. */
    private fun launchNextSave() {
        while (activeSaveId == null) {
            val id = saveQueue.removeFirstOrNull() ?: return
            val export = exports[id]
            if (export == null) {
                postSaveResult(id, false, "unknown export id")
                continue
            }
            try {
                export.busy = true
                activeSaveId = id
                activeSaveRestored = false
                createDocument.launch(
                    SaveTarget(
                        fileName = export.fileName,
                        mime = ExportManager.documentMimeFor(export.fileName, export.mime),
                    ),
                )
            } catch (e: ActivityNotFoundException) {
                Log.e(TAG, "No document picker available", e)
                export.busy = false
                activeSaveId = null
                postSaveResult(id, false, "no file picker available on this device")
            }
        }
    }

    private fun onSaveTargetChosen(target: Uri?) {
        val id = activeSaveId
        val restored = activeSaveRestored
        activeSaveId = null
        activeSaveRestored = false
        val export = id?.let { exports[it] }
        if (id == null || export == null) {
            if (id != null) postSaveResult(id, false, "export no longer available")
            launchNextSave()
            return
        }
        if (target == null) {
            // Keep the staged file: the page may call saveEnd(id, ..) again to retry.
            export.busy = false
            postSaveResult(id, false, "cancelled")
            launchNextSave()
            return
        }
        io.execute {
            val failure: String? = try {
                copyToDocument(export.file, target)
                null
            } catch (e: Exception) {
                Log.e(TAG, "Saving ${export.fileName} failed", e)
                deleteDocumentQuietly(target)
                e.message ?: e.javaClass.simpleName
            }
            val savedName = if (failure == null) displayNameOf(target) ?: export.fileName else null
            if (failure == null) exports.remove(id) else export.busy = false
            mainHandler.post {
                if (failure == null) {
                    postSaveResult(id, true, savedName.orEmpty())
                    // The page that asked for this save is gone; tell the user directly.
                    if (restored) toast(getString(R.string.toast_saved, savedName))
                } else {
                    postSaveResult(id, false, failure)
                    if (restored) toast(getString(R.string.toast_save_failed, failure))
                }
            }
        }
        launchNextSave()
    }

    @Throws(IOException::class)
    private fun copyToDocument(source: File, target: Uri) {
        val output = contentResolver.openOutputStream(target, "w")
            ?: throw IOException("cannot open the chosen location")
        output.use { out ->
            FileInputStream(source).use { input -> input.copyTo(out, COPY_BUFFER) }
            out.flush()
        }
    }

    private fun deleteDocumentQuietly(target: Uri) {
        try {
            DocumentsContract.deleteDocument(contentResolver, target)
        } catch (_: Exception) {
        }
    }

    private fun displayNameOf(uri: Uri): String? = try {
        contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor ->
            if (cursor.moveToFirst() && !cursor.isNull(0)) cursor.getString(0) else null
        }
    } catch (_: Exception) {
        null
    }

    private fun share(export: ExportManager.Export) {
        try {
            val uri = FileProvider.getUriForFile(this, "$packageName.files", export.file)
            val send = Intent(Intent.ACTION_SEND)
                .setType(export.mime)
                .putExtra(Intent.EXTRA_STREAM, uri)
                .putExtra(Intent.EXTRA_TITLE, export.fileName)
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            send.clipData = ClipData.newRawUri(export.fileName, uri)
            startActivity(Intent.createChooser(send, getString(R.string.share_chooser_title)))
            // The receiving app reads the file later; it is cleaned up by ExportManager.
            export.sharedAt = System.currentTimeMillis()
            postSaveResult(export.id, true, "shared")
        } catch (e: Exception) {
            Log.e(TAG, "Sharing ${export.fileName} failed", e)
            postSaveResult(export.id, false, e.message ?: e.javaClass.simpleName)
        }
    }

    /** `window.__nativeSaveResult({id, ok, message})`; safe to call from any thread. */
    private fun postSaveResult(id: String, ok: Boolean, message: String) {
        val payload = JSONObject().put("id", id).put("ok", ok).put("message", message).toString()
        runOnUiThread {
            evaluate("window.__nativeSaveResult && window.__nativeSaveResult($payload)")
        }
    }

    // ---------------------------------------------------------------------------------------
    // Helpers
    // ---------------------------------------------------------------------------------------

    private fun toast(text: String) {
        Toast.makeText(this, text, Toast.LENGTH_LONG).show()
    }

    private fun dp(value: Int): Int = (value * resources.displayMetrics.density + 0.5f).toInt()

    private class SaveTarget(val fileName: String, val mime: String)

    /** ACTION_CREATE_DOCUMENT with a MIME type chosen per file. */
    private class CreateDocument : ActivityResultContract<SaveTarget, Uri?>() {
        override fun createIntent(context: Context, input: SaveTarget): Intent =
            Intent(Intent.ACTION_CREATE_DOCUMENT)
                .addCategory(Intent.CATEGORY_OPENABLE)
                .setType(input.mime)
                .putExtra(Intent.EXTRA_TITLE, input.fileName)

        override fun parseResult(resultCode: Int, intent: Intent?): Uri? =
            if (resultCode == Activity.RESULT_OK) intent?.data else null
    }

    private companion object {
        const val TAG = "Mold3D"
        const val BACKGROUND_COLOR = 0xFF0F1216.toInt()
        const val STATE_ACTIVE_SAVE = "mold3d.activeSave"

        const val BACK_TIMEOUT_MS = 1000L
        const val CRASH_WINDOW_MS = 60_000L
        const val CRASH_LIMIT = 3
        const val COPY_BUFFER = 256 * 1024
        const val LOG_CHUNK = 3500

        val ANY_FILE = arrayOf("*/*")
        val EXTERNAL_SCHEMES = setOf("http", "https", "mailto", "tel")
        val IMPORT_RETRY_DELAYS_MS = longArrayOf(250, 500, 1000, 2000, 4000, 8000)

        const val BACK_SCRIPT =
            "(window.__nativeBack && window.__nativeBack()) ? 'handled' : 'exit'"

        /** Returns true once the page has a handler and every queued import was passed to it. */
        const val IMPORT_SCRIPT =
            "(function(){" +
                "if(typeof window.__nativeImport!=='function'||!window.AndroidBridge)return false;" +
                "for(;;){" +
                "var s=window.AndroidBridge.getPendingImport();" +
                "if(!s)break;" +
                "window.__nativeImport(JSON.parse(s));" +
                "}" +
                "return true;" +
                "})()"
    }
}
