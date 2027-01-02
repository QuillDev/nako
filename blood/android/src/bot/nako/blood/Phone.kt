package bot.nako.blood

import android.Manifest
import android.content.ClipData
import android.content.ClipboardManager
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.provider.MediaStore
import android.view.Surface
import java.io.File
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.SynchronousQueue
import java.util.concurrent.TimeUnit
import moe.quill.nativeui.Fields
import moe.quill.platform.VoiceCall

/** What the app asks of the phone, from its own threads, and what the phone tells the app. */
object Phone {
    const val CANCEL = 12
    const val MOVE = 3
    const val DOWN = 4
    const val UP = 5
    const val SCROLL = 6

    @JvmStatic external fun readMovie(key: Long, at: Long, out: ByteArray, offset: Int, count: Int): Int
    @JvmStatic fun movie(code: Int, a: Long, b: Long) = Movie.command(code, a, b)
    @JvmStatic fun movieStatus(@Suppress("UNUSED_PARAMETER") on: Boolean): ByteArray = Movie.status

    @JvmStatic external fun start(home: String, temp: String, fonts: String, version: String)
    @JvmStatic external fun window(surface: Surface?, w: Int, h: Int, scale: Float)
    @JvmStatic external fun event(kind: Int, mods: Int, a: Int, b: Int)
    @JvmStatic external fun light(on: Boolean)
    @JvmStatic external fun front(on: Boolean)
    @JvmStatic external fun back()
    @JvmStatic external fun swipe(serial: Int, phase: Int, dx: Int, at: Int)

    @Volatile var directTouch = false
    @JvmStatic fun onDirectTouch(on: Boolean) { directTouch = on }
    /** The heights, in points, where a finger drags what it is on. */
    @Volatile var grip = 0..0
    @JvmStatic fun onGrip(top: Int, bottom: Int) { grip = top..bottom }
    @Volatile var activity: BloodActivity? = null
    private val ui = Handler(Looper.getMainLooper())
    private val picked = SynchronousQueue<List<Uri>>()

    private fun onScreen(what: (BloodActivity) -> Unit) { ui.post { activity?.let(what) } }

    @JvmStatic fun onSecret(on: Boolean) = onScreen { it.view.secret = on }
    @JvmStatic fun onField(on: Boolean) = onScreen { it.view.field = on }
    @JvmStatic fun onTyping(on: Boolean) = onScreen { it.view.multiline = on }
    /** The text fields on screen. Only for the UI thread. */
    val fields = Fields()
    @JvmStatic fun onTree(change: ByteArray): Boolean = ui.post { fields.apply(change); activity?.view?.menu?.moved() }
    @JvmStatic fun onTheme(light: Boolean) = onScreen { it.dress(light) }
    @JvmStatic fun renew(@Suppress("UNUSED_PARAMETER") on: Boolean) = onScreen { it.view.renew() }
    @JvmStatic fun leave(@Suppress("UNUSED_PARAMETER") on: Boolean) = onScreen { it.moveTaskToBack(true) }

    @JvmStatic fun open(url: ByteArray): Boolean {
        val at = activity ?: return false
        return runCatching { at.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(String(url)))) }.isSuccess
    }

    /** Android asks the owner, and refuses a build signed by anyone else. */
    @JvmStatic fun install(path: ByteArray): Boolean {
        val at = activity ?: return false
        return runCatching {
            File(String(path)).copyTo(UpdateProvider.file(at), overwrite = true)
            at.startActivity(Intent(Intent.ACTION_VIEW).setDataAndType(UpdateProvider.uri, UpdateProvider.TYPE).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION))
        }.isSuccess
    }

    @JvmStatic fun copy(text: ByteArray): Boolean {
        val at = activity ?: return false
        at.getSystemService(ClipboardManager::class.java).setPrimaryClip(ClipData.newPlainText("Nako", String(text)))
        return true
    }

    @JvmStatic fun pasted(@Suppress("UNUSED_PARAMETER") on: Boolean): ByteArray {
        val at = activity ?: return ByteArray(0)
        val clip = at.getSystemService(ClipboardManager::class.java).primaryClip ?: return ByteArray(0)
        return if (clip.itemCount == 0) ByteArray(0) else clip.getItemAt(0).coerceToText(at).toString().toByteArray()
    }

    /** Copies what was chosen into the app's own folder, since the app reads files by path. */
    @JvmStatic fun pick(picture: Boolean): ByteArray {
        val at = activity ?: return ByteArray(0)
        while (picked.poll() != null) { /* An answer nobody waited for. */ }
        at.runOnUiThread { at.pick(picture) }
        val chosen = picked.poll(10, TimeUnit.MINUTES) ?: return ByteArray(0)
        val folder = File(at.cacheDir, "picked/${System.currentTimeMillis()}").apply { mkdirs() }
        val paths = chosen.mapIndexedNotNull { i, uri ->
            runCatching {
                val to = File(folder, name(at, uri) ?: "file-$i")
                at.contentResolver.openInputStream(uri)!!.use { from -> to.outputStream().use { from.copyTo(it) } }
                to.path
            }.getOrNull()
        }
        return paths.joinToString("\n").toByteArray()
    }

    fun chosen(uris: List<Uri>) { Thread { picked.offer(uris, 5, TimeUnit.SECONDS) }.start() }

    private val taps = ConcurrentLinkedQueue<String>()

    fun tap(key: String) { taps.add(key) }

    /** The chat of an alert that was tapped, or nothing. */
    @JvmStatic fun tapped(@Suppress("UNUSED_PARAMETER") on: Boolean): ByteArray = taps.poll()?.toByteArray() ?: ByteArray(0)

    /** Shows one alert, once the owner allows notifications. */
    @JvmStatic fun alert(words: ByteArray): Boolean {
        val at = activity ?: return false
        if (!Alerts.allowed(at)) {
            while (answered.poll() != null) { /* An answer nobody waited for. */ }
            at.runOnUiThread { at.askAlerts() }
            if (answered.poll(2, TimeUnit.MINUTES) != true) return false
        }
        val (key, title, body) = String(words).split('\u0000', limit = 3)
        Alerts(at).show(key, title, body)
        return true
    }

    private const val RATE = 16_000
    private const val PIECE = RATE * 2 * 80 / 1000
    private val answered = SynchronousQueue<Boolean>()
    private var recorder: AudioRecord? = null

    /** Turns the microphone on or off. 1 when it did, -1 when the owner said no. */
    @JvmStatic fun microphone(on: Boolean): Int {
        recorder?.release()
        recorder = null
        if (!on) return 1
        val at = activity ?: return 0
        if (!mayRecord(at)) return -1
        val least = AudioRecord.getMinBufferSize(RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
        val mic = AudioRecord(MediaRecorder.AudioSource.VOICE_RECOGNITION, RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, maxOf(least * 2, PIECE * 4))
        val started = mic.state == AudioRecord.STATE_INITIALIZED && runCatching { mic.startRecording() }.isSuccess && mic.recordingState == AudioRecord.RECORDSTATE_RECORDING
        if (!started) { mic.release(); return 0 }
        recorder = mic
        return 1
    }

    /** Asks the owner for the microphone if needed, and waits. */
    private fun mayRecord(at: BloodActivity): Boolean {
        if (at.checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) return true
        while (answered.poll() != null) { /* An answer nobody waited for. */ }
        at.runOnUiThread { at.askMicrophone() }
        return answered.poll(2, TimeUnit.MINUTES) == true
    }

    private var talking: VoiceCall? = null

    /** Turns the microphone and speaker on together, or off. 1 when it did, -1 when the owner said no. */
    @JvmStatic fun talk(on: Boolean): Int {
        talking?.close()
        talking = null
        if (!on) return 1
        val at = activity ?: return 0
        if (!mayRecord(at)) return -1
        talking = VoiceCall.open(at, Alerts(at).talking())
        return if (talking != null) 1 else 0
    }

    @JvmStatic fun talkHear(@Suppress("UNUSED_PARAMETER") on: Boolean): ByteArray = talking?.read() ?: ByteArray(0)
    @JvmStatic fun talkSay(pcm: ByteArray): Int = talking?.write(pcm) ?: 0

    fun allowed(yes: Boolean) { Thread { answered.offer(yes, 5, TimeUnit.SECONDS) }.start() }

    /** The next 80 ms of sound, or nothing once the microphone stopped. */
    @JvmStatic fun hear(@Suppress("UNUSED_PARAMETER") on: Boolean): ByteArray {
        val piece = ByteArray(PIECE)
        val n = recorder?.read(piece, 0, PIECE) ?: 0
        return if (n > 0) piece.copyOf(n) else ByteArray(0)
    }

    private fun name(at: Context, uri: Uri): String? =
        at.contentResolver.query(uri, arrayOf(MediaStore.MediaColumns.DISPLAY_NAME), null, null, null)?.use {
            if (it.moveToFirst()) it.getString(0)?.substringAfterLast('/')?.replace("\n", " ")?.takeIf { n -> n.isNotEmpty() && n != "." && n != ".." } else null
        }

    @JvmStatic fun save(name: ByteArray, bytes: ByteArray): Boolean {
        val files = activity?.contentResolver ?: return false
        return runCatching {
            val uri = files.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, ContentValues().apply { put(MediaStore.MediaColumns.DISPLAY_NAME, String(name)) })!!
            files.openOutputStream(uri)!!.use { it.write(bytes) }
        }.isSuccess
    }
}
