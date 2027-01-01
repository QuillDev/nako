package bot.nako.blood

import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.view.Gravity
import android.view.SurfaceView
import android.view.View
import android.widget.FrameLayout
import androidx.media3.common.C
import androidx.media3.common.PlaybackException
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.BaseDataSource
import androidx.media3.datasource.DataSource
import androidx.media3.datasource.DataSourceException
import androidx.media3.datasource.DataSpec
import java.io.IOException
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.function.Consumer
import kotlin.math.roundToInt
import moe.quill.platform.StreamHost
import org.json.JSONObject

/** The player gets a seekable attachment, never the server URL or login. */
@UnstableApi
private class Source(private val key: Long, private val size: Long) : BaseDataSource(true) {
    private var uri: Uri? = null
    private var position = 0L
    private var remaining = 0L
    // The extractor sometimes reads just a few bytes. Don't cross into the range worker for each one.
    private val chunk = ByteBuffer.allocate(64 * 1024)

    override fun getUri() = uri

    override fun open(spec: DataSpec): Long {
        transferInitializing(spec)
        if (spec.position > size) throw DataSourceException(PlaybackException.ERROR_CODE_IO_READ_POSITION_OUT_OF_RANGE)
        uri = spec.uri
        position = spec.position
        remaining = size - position
        chunk.limit(0)
        if (spec.length != C.LENGTH_UNSET.toLong()) remaining = minOf(remaining, spec.length)
        transferStarted(spec)
        return if (spec.length == C.LENGTH_UNSET.toLong()) remaining else spec.length
    }

    override fun read(buffer: ByteArray, offset: Int, length: Int): Int {
        if (length == 0) return 0
        if (!chunk.hasRemaining()) {
            if (remaining == 0L) return C.RESULT_END_OF_INPUT
            val count = minOf(remaining, chunk.capacity().toLong()).toInt()
            if (Phone.readMovie(key, position, chunk.array(), 0, count) != count) throw IOException("Attachment read failed")
            chunk.rewind().limit(count)
            position += count
            remaining -= count
            bytesTransferred(count)
        }
        val n = minOf(length, chunk.remaining())
        chunk.get(buffer, offset, n)
        return n
    }

    override fun close() {
        if (uri != null) transferEnded()
        uri = null
    }
}

/** Each open has its own status, so late events can't reach the next attachment. */
@UnstableApi
private class Playback(private val key: Long, private val size: Long) : DataSource.Factory {
    override fun createDataSource(): DataSource = Source(key, size)

    @Volatile var status = ByteArray(12)
        private set

    fun report(state: Int, at: Int = 0, duration: Int = 0) {
        status = ByteBuffer.allocate(12).order(ByteOrder.LITTLE_ENDIAN)
            .putInt(state).putInt(at).putInt(duration).array()
    }
}

/** One StreamHost per open attachment. The existing Blood controls own the window. */
@UnstableApi
private class Attachment(val activity: BloodActivity, val playback: Playback) : StreamHost.App {
    private val surface = SurfaceView(activity).apply { setZOrderMediaOverlay(true) }
    val player = StreamHost(surface, this, ::event)
    private var duration = 0
    private var aspect = 0f
    private val resize = View.OnLayoutChangeListener { _, _, _, _, _, _, _, _, _ -> fit() }

    override fun data(): DataSource.Factory = playback
    override fun resolve(source: String, positionMs: Long, answer: StreamHost.Answer): Runnable {
        answer.found(StreamHost.Found(Uri.parse(source), false, 0, true, null))
        return Runnable {}
    }
    override fun captions(source: String, track: String, answer: Consumer<ByteArray?>): Runnable {
        answer.accept(null)
        return Runnable {}
    }
    override fun retry(problem: StreamHost.Problem) = -1L
    override fun explain(problem: StreamHost.Problem) = "Can't play attachment"
    override fun fullscreen() {}
    override fun aspect(ratio: Float) { aspect = ratio; fit() }

    // Leave the header and shared controls uncovered. Touches go through to BloodView.
    private fun fit() {
        val window = activity.view
        if (aspect <= 0 || window.width == 0 || surface.parent == null) return
        val scale = activity.resources.displayMetrics.density * 1.15f
        val room = (window.height - 82 * scale).coerceAtLeast(1f)
        val w = minOf(window.width, (room * aspect).roundToInt())
        val h = minOf(room.roundToInt(), (window.width / aspect).roundToInt())
        surface.layoutParams = FrameLayout.LayoutParams(w, h, Gravity.TOP or Gravity.CENTER_HORIZONTAL).apply {
            topMargin = (40 * scale + (room - h) / 2).roundToInt()
        }
    }

    fun open(audio: Boolean) {
        if (!audio) {
            activity.frame.addView(surface, FrameLayout.LayoutParams(1, 1))
            activity.view.addOnLayoutChangeListener(resize)
        }
        // The range probe can finish after the user has left the activity.
        if (!activity.started) player.stop()
        player.order("""{"op":"open","id":1,"source":"attachment:/media","playing":false}""")
    }

    fun close() {
        activity.view.removeOnLayoutChangeListener(resize)
        player.close()
        activity.frame.removeView(surface)
    }

    fun order(op: String, value: Double = 0.0) {
        player.order("""{"op":"$op","id":1,"value":$value}""")
    }

    private fun event(message: String) {
        val event = JSONObject(message)
        val state = when {
            event.has("error") -> 4
            event.optBoolean("ended") -> 3
            event.optBoolean("buffering") -> 0
            event.optBoolean("playing") -> 2
            else -> 1
        }
        // StreamHost releases the decoder at the end and stops reporting duration.
        if (event.has("duration")) duration = (event.getDouble("duration") * 1000).roundToInt()
        val at = (event.optDouble("position", 0.0) * 1000).roundToInt()
        playback.report(state, at, duration)
    }
}

/** The playback worker sends orders and polls status. Only the UI thread touches the player. */
@UnstableApi
internal object Movie {
    private val ui = Handler(Looper.getMainLooper())
    private var current: Attachment? = null
    @Volatile private var requested = Playback(0, 0)
    val status get() = requested.status

    fun start(activity: BloodActivity) { current?.takeIf { it.activity === activity }?.player?.start() }
    fun stop(activity: BloodActivity) { current?.takeIf { it.activity === activity }?.player?.stop() }
    fun destroy(activity: BloodActivity) {
        val old = current ?: return
        if (old.activity === activity) {
            close()
            old.playback.report(4)
        }
    }

    private fun close() {
        current?.close()
        current = null
    }

    fun command(code: Int, a: Long, b: Long) {
        if (code == 5 || code == 6) requested = Playback(a, b)
        val playback = requested
        ui.post {
            try {
                when (code) {
                    0 -> close()
                    1 -> current?.order(if (a != 0L) "play" else "pause")
                    2 -> current?.order("seek", a / 1e9)
                    3 -> current?.order("rate", a / 1000.0)
                    4 -> current?.order("volume", a / 1000.0)
                    5, 6 -> {
                        close()
                        val activity = Phone.activity ?: return@post playback.report(4)
                        val next = Attachment(activity, playback)
                        current = next
                        next.open(code == 6)
                    }
                }
            } catch (_: Exception) {
                close()
                playback.report(4)
            }
        }
    }
}
