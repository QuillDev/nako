package bot.nako.rune

import android.app.Activity
import android.app.Dialog
import android.graphics.Bitmap
import android.graphics.Canvas
import android.os.Handler
import android.os.Looper
import android.view.View
import android.view.ViewGroup
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import java.io.ByteArrayOutputStream
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit

class HtmlPreview(private val activity: Activity) {
    private val main = Handler(Looper.getMainLooper())
    private var viewer: Dialog? = null
    private var capture: WebView? = null
    private external fun bind()

    init { bind() }

    fun close() {
        viewer?.dismiss()
        capture?.let { dispose(it) }
    }

    // Only the authenticated Rune client fetches the attachment. The page gets the
    // bytes under an opaque origin, not the Portal URL, cookies or a native bridge.
    private fun page(html: ByteArray, ready: ((WebView) -> Unit)? = null): WebView {
        val view = WebView(activity)
        view.settings.apply {
            allowFileAccess = false
            allowContentAccess = false
            javaScriptEnabled = true
            mediaPlaybackRequiresUserGesture = true
            blockNetworkLoads = ready != null
        }
        view.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest) = true

            override fun onRenderProcessGone(view: WebView, detail: android.webkit.RenderProcessGoneDetail): Boolean {
                if (capture === view) dispose(view) else viewer?.dismiss()
                return true
            }

            override fun onPageFinished(view: WebView, url: String) {
                ready?.invoke(view)
            }
        }
        // loadData turns the entire page into a URL, which Chromium rejects past 2 MiB.
        view.loadDataWithBaseURL(null, html.toString(Charsets.UTF_8), "text/html", "UTF-8", null)
        return view
    }

    fun show(html: ByteArray, name: String): Boolean {
        if (activity.isFinishing || activity.isDestroyed || !activity.hasWindowFocus()) return false
        val dialog = Dialog(activity, android.R.style.Theme_DeviceDefault_NoActionBar)
        val web = page(html)
        web.contentDescription = name
        val root = FrameLayout(activity)
        root.addView(web)
        root.setOnApplyWindowInsetsListener { view, insets ->
            @Suppress("DEPRECATION")
            view.setPadding(insets.systemWindowInsetLeft, insets.systemWindowInsetTop,
                insets.systemWindowInsetRight, insets.systemWindowInsetBottom)
            insets
        }
        dialog.setContentView(root)
        dialog.setOnDismissListener {
            if (viewer === dialog) viewer = null
            dispose(web)
        }
        viewer = dialog
        dialog.show()
        return true
    }

    // Called on Rune's thumbnail worker, never the UI thread. Keep only a still
    // in the chat cache; a hidden page must not keep playing after the snapshot.
    fun thumbnail(html: ByteArray): ByteArray? {
        val result = CompletableFuture<Bitmap>()
        main.post {
            if (activity.isFinishing || activity.isDestroyed || result.isDone) return@post
            val width = (600 * activity.resources.displayMetrics.density).toInt()
            val height = width * 2 / 3
            val web = page(html) { view ->
                main.postDelayed({
                    if (capture !== view || result.isDone) return@postDelayed
                    val bitmap = Bitmap.createBitmap(480, 320, Bitmap.Config.ARGB_8888)
                    val canvas = Canvas(bitmap)
                    canvas.scale(480f / width, 320f / height)
                    view.draw(canvas)
                    result.complete(bitmap)
                }, 350)
            }
            capture = web
            web.isClickable = false
            web.isFocusable = false
            web.importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
            web.translationX = -width.toFloat()
            activity.addContentView(web, FrameLayout.LayoutParams(width, height))
            result.whenComplete { _, _ -> main.post { if (capture === web) dispose(web) } }
        }
        return try {
            val bitmap = result.get(5, TimeUnit.SECONDS)
            ByteArrayOutputStream().use {
                bitmap.compress(Bitmap.CompressFormat.PNG, 100, it)
                it.toByteArray()
            }
        } catch (_: Exception) {
            result.cancel(false)
            null
        }
    }

    private fun dispose(web: WebView) {
        if (capture === web) capture = null
        (web.parent as? ViewGroup)?.removeView(web)
        web.destroy()
    }
}
