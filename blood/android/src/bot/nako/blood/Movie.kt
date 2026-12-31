package bot.nako.blood

import android.graphics.SurfaceTexture
import android.media.MediaDataSource
import android.media.MediaPlayer
import android.os.Handler
import android.os.Looper
import android.view.Gravity
import android.view.Surface
import android.view.TextureView
import android.view.ViewGroup
import android.widget.FrameLayout
import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.math.roundToInt

/** The system player sees only this read-only source, not the server URL or login. */
private class Source(private val key: Long, private val length: Long) : MediaDataSource() {
    override fun getSize() = length
    override fun close() {}
    override fun readAt(position: Long, buffer: ByteArray, offset: Int, size: Int): Int {
        if (position !in 0 until length) return -1
        if (size == 0) return 0
        return Phone.readMovie(key, position, buffer, offset, minOf(size, 262144, (length - position).coerceAtMost(Int.MAX_VALUE.toLong()).toInt()))
    }
}

/** UI thread only, except the status snapshot polled by the app's playback worker. */
internal object Movie {
    private val ui = Handler(Looper.getMainLooper())
    private var player: MediaPlayer? = null
    private var texture: TextureView? = null
    private var ready = false
    private var playing = false
    private var buffering = true
    private var rendered = false
    private var ended = false
    @Volatile var status = report(0)
        private set

    private fun report(state: Int, at: Int = 0, duration: Int = 0) = ByteBuffer.allocate(12)
        .order(ByteOrder.LITTLE_ENDIAN).putInt(state).putInt(at).putInt(duration).array()

    private fun update(p: MediaPlayer) {
        if (player !== p || !ready) return
        val state = when {
            ended -> 3
            !playing -> 1
            buffering || !rendered -> 0
            else -> 2
        }
        texture?.alpha = if (state == 0) 0f else 1f
        status = report(state, p.currentPosition.coerceAtLeast(0), p.duration.coerceAtLeast(0))
    }

    private val tick = object : Runnable {
        override fun run() {
            val p = player ?: return
            update(p)
            if (playing && !ended) ui.postDelayed(this, 80)
        }
    }

    private fun close() {
        ui.removeCallbacks(tick)
        val old = player
        player = null
        old?.release()
        texture?.let { (it.parent as? ViewGroup)?.removeView(it) }
        texture = null
        ready = false; playing = false; rendered = false; buffering = true; ended = false
    }

    fun stop(activity: BloodActivity) {
        if (texture?.context === activity) fail() else if (texture == null) command(1, 0, 0)
    }

    private fun fail() { close(); status = report(4) }

    // Leave the header and shared controls uncovered. The view ignores touches, which go to BloodView.
    private fun fit(activity: BloodActivity, p: MediaPlayer, view: TextureView) {
        if (p.videoWidth <= 0 || p.videoHeight <= 0) return
        val window = activity.view
        val scale = activity.resources.displayMetrics.density * 1.15f
        val height = (window.height - 82 * scale).coerceAtLeast(1f)
        val by = minOf(window.width.toFloat() / p.videoWidth, height / p.videoHeight)
        view.layoutParams = FrameLayout.LayoutParams((p.videoWidth * by).roundToInt(), (p.videoHeight * by).roundToInt(), Gravity.TOP or Gravity.CENTER_HORIZONTAL).apply {
            topMargin = (40 * scale + (height - p.videoHeight * by) / 2).roundToInt()
        }
    }

    private fun open(key: Long, size: Long, sound: Boolean) {
        close()
        val p = MediaPlayer()
        player = p
        p.setOnErrorListener { _, _, _ -> if (player === p) fail(); true }
        p.setOnPreparedListener {
            if (player === p) {
                ready = true; buffering = false
                if (playing) p.start()
                update(p)
            }
        }
        p.setOnInfoListener { _, code, _ ->
            if (player === p) {
                when (code) {
                    MediaPlayer.MEDIA_INFO_BUFFERING_START -> buffering = true
                    MediaPlayer.MEDIA_INFO_BUFFERING_END -> buffering = false
                    MediaPlayer.MEDIA_INFO_VIDEO_RENDERING_START -> { rendered = true; buffering = false }
                }
                update(p)
            }
            false
        }
        p.setOnCompletionListener { if (player === p) { ended = true; playing = false; update(p) } }
        if (sound) {
            rendered = true
            p.setDataSource(Source(key, size))
            p.prepareAsync()
        } else show(key, size, p)
    }

    private fun show(key: Long, size: Long, p: MediaPlayer) {
        val activity = Phone.activity ?: return fail()
        val view = TextureView(activity)
        texture = view
        view.alpha = 0f
        view.surfaceTextureListener = object : TextureView.SurfaceTextureListener {
            override fun onSurfaceTextureAvailable(texture: SurfaceTexture, w: Int, h: Int) {
                if (player !== p) return
                val surface = Surface(texture)
                try {
                    p.setSurface(surface)
                    p.setDataSource(Source(key, size))
                    p.prepareAsync()
                } catch (_: Exception) { fail() } finally { surface.release() }
            }
            override fun onSurfaceTextureSizeChanged(texture: SurfaceTexture, w: Int, h: Int) {}
            override fun onSurfaceTextureUpdated(texture: SurfaceTexture) {
                if (player === p && !rendered) { rendered = true; update(p) }
            }
            override fun onSurfaceTextureDestroyed(texture: SurfaceTexture): Boolean {
                if (player === p) ui.post { if (player === p) fail() }
                return true
            }
        }
        p.setOnVideoSizeChangedListener { _, _, _ -> if (player === p) fit(activity, p, view) }
        activity.frame.addView(view)
        val resize = android.view.View.OnLayoutChangeListener { _, _, _, _, _, _, _, _, _ ->
            if (player === p && ready) fit(activity, p, view)
        }
        activity.view.addOnLayoutChangeListener(resize)
        view.addOnAttachStateChangeListener(object : android.view.View.OnAttachStateChangeListener {
            override fun onViewAttachedToWindow(v: android.view.View) {}
            override fun onViewDetachedFromWindow(v: android.view.View) { activity.view.removeOnLayoutChangeListener(resize) }
        })
    }

    fun command(code: Int, a: Long, b: Long) {
        if (code >= 5) status = report(0)
        ui.post {
            try {
                if (code == 0) { close(); return@post }
                if (code >= 5) { open(a, b, code == 6); return@post }
                val p = player ?: return@post
                when (code) {
                    1 -> {
                        playing = a != 0L
                        ui.removeCallbacks(tick)
                        if (playing) { ended = false; if (ready) p.start(); ui.post(tick) }
                        else if (ready) p.pause()
                    }
                    2 -> if (ready) { ended = false; p.seekTo(a / 1000000, MediaPlayer.SEEK_CLOSEST) }
                    3 -> if (ready) { p.playbackParams = p.playbackParams.setSpeed(a / 1000f); if (!playing) p.pause() }
                    4 -> p.setVolume(a / 1000f, a / 1000f)
                }
                update(p)
            } catch (_: Exception) { fail() }
        }
    }
}
