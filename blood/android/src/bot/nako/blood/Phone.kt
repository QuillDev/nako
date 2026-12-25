package bot.nako.blood

import android.content.ClipData
import android.content.ClipboardManager
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.provider.MediaStore
import android.view.Surface
import java.io.File
import java.util.concurrent.SynchronousQueue
import java.util.concurrent.TimeUnit

/** What the app asks of the phone, from its own threads, and what the phone tells the app. */
object Phone {
    const val MOVE = 3
    const val DOWN = 4
    const val UP = 5
    const val SCROLL = 6
    const val KEY = 7
    const val TEXT = 8

    @JvmStatic external fun start(home: String, temp: String, fonts: String)
    @JvmStatic external fun window(surface: Surface?, w: Int, h: Int, scale: Float)
    @JvmStatic external fun event(kind: Int, mods: Int, a: Int, b: Int)
    @JvmStatic external fun light(on: Boolean)
    @JvmStatic external fun front(on: Boolean)
    @JvmStatic external fun back()

    @Volatile var activity: BloodActivity? = null
    private val ui = Handler(Looper.getMainLooper())
    private val picked = SynchronousQueue<List<Uri>>()

    private fun onScreen(what: (BloodActivity) -> Unit) { ui.post { activity?.let(what) } }

    @JvmStatic fun onField(on: Boolean) = onScreen { it.view.field = on; it.view.syncKeyboard() }
    @JvmStatic fun onTyping(on: Boolean) = onScreen { it.view.box = on; it.view.syncKeyboard() }
    @JvmStatic fun onTheme(light: Boolean) = onScreen { it.dress(light) }
    @JvmStatic fun leave(@Suppress("UNUSED_PARAMETER") on: Boolean) = onScreen { it.moveTaskToBack(true) }

    @JvmStatic fun open(url: ByteArray): Boolean {
        val at = activity ?: return false
        return runCatching { at.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(String(url)))) }.isSuccess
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
