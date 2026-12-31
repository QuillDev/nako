package bot.nako.blood

import android.Manifest
import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.graphics.Color
import android.os.Build
import android.os.Bundle
import android.view.WindowInsets
import android.view.WindowInsetsController
import android.view.WindowManager
import android.widget.FrameLayout
import android.window.OnBackInvokedDispatcher
import java.io.File

class BloodActivity : Activity() {
    lateinit var view: BloodView
    internal lateinit var frame: FrameLayout
        private set

    override fun onCreate(state: Bundle?) {
        super.onCreate(state)
        Phone.activity = this
        val things = unpack()
        System.loadLibrary("nako_host")
        view = BloodView(this)
        frame = FrameLayout(this).apply { addView(view) }
        setContentView(frame)
        room()
        val light = !dark(resources.configuration)
        Phone.light(light)
        dress(light)
        if (Build.VERSION.SDK_INT >= 33) onBackInvokedDispatcher.registerOnBackInvokedCallback(OnBackInvokedDispatcher.PRIORITY_DEFAULT) { Phone.back() }
        view.requestFocus()
        Phone.start(filesDir.path, cacheDir.path, File(things, "fonts").path, packageManager.getPackageInfo(packageName, 0).versionName.orEmpty())
    }

    /** Keeps the app clear of the status bar, the navigation bar and the keyboard. */
    @Suppress("DEPRECATION")
    private fun room() {
        if (Build.VERSION.SDK_INT < 30) { window.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE); return }
        window.setDecorFitsSystemWindows(false)
        window.statusBarColor = Color.TRANSPARENT
        window.navigationBarColor = Color.TRANSPARENT
        frame.setOnApplyWindowInsetsListener { _, all ->
            val at = all.getInsets(WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout() or WindowInsets.Type.ime())
            frame.setPadding(at.left, at.top, at.right, at.bottom)
            WindowInsets.CONSUMED
        }
    }

    /** Paints the bars around the app in its own background. */
    fun dress(light: Boolean) {
        frame.setBackgroundColor(if (light) Color.rgb(251, 251, 252) else Color.rgb(9, 9, 11))
        if (Build.VERSION.SDK_INT < 30) return
        val bars = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS or WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS
        window.insetsController?.setSystemBarsAppearance(if (light) bars else 0, bars)
    }

    private fun dark(c: Configuration) = c.uiMode and Configuration.UI_MODE_NIGHT_MASK == Configuration.UI_MODE_NIGHT_YES

    override fun onConfigurationChanged(c: Configuration) {
        super.onConfigurationChanged(c)
        Phone.light(!dark(c))
    }

    override fun onResume() {
        super.onResume()
        Phone.front(true)
    }

    override fun onStop() {
        Movie.stop(this)
        Phone.front(false)
        super.onStop()
    }

    override fun onDestroy() {
        if (Phone.activity === this) Phone.activity = null
        super.onDestroy()
    }

    /** The app decides what Back leaves. */
    @Suppress("OVERRIDE_DEPRECATION")
    override fun onBackPressed() = Phone.back()

    fun pick(picture: Boolean) {
        val ask = Intent(Intent.ACTION_GET_CONTENT).addCategory(Intent.CATEGORY_OPENABLE).setType(if (picture) "image/*" else "*/*").putExtra(Intent.EXTRA_ALLOW_MULTIPLE, !picture)
        @Suppress("DEPRECATION")
        runCatching { startActivityForResult(ask, PICK) }.onFailure { Phone.chosen(emptyList()) }
    }

    @Suppress("OVERRIDE_DEPRECATION")
    override fun onActivityResult(code: Int, result: Int, data: Intent?) {
        if (code != PICK) return
        val many = data?.clipData
        Phone.chosen(if (result != RESULT_OK) emptyList() else if (many != null) List(many.itemCount) { many.getItemAt(it).uri } else listOfNotNull(data?.data))
    }

    fun askMicrophone() = requestPermissions(arrayOf(Manifest.permission.RECORD_AUDIO), MICROPHONE)

    override fun onRequestPermissionsResult(code: Int, names: Array<out String>, results: IntArray) {
        if (code == MICROPHONE) Phone.allowed(results.firstOrNull() == PackageManager.PERMISSION_GRANTED)
    }

    /** Fonts and pictures are read by path, so they are copied out once for each installed version. */
    private fun unpack(): File {
        val to = File(filesDir, "things")
        val mark = File(to, "version")
        val version = packageManager.getPackageInfo(packageName, 0).lastUpdateTime.toString()
        if (mark.exists() && mark.readText() == version) return to
        for (folder in listOf("", "fonts")) for (name in assets.list("things/$folder".trimEnd('/')).orEmpty()) {
            val out = File(File(to, folder).apply { mkdirs() }, name)
            if (name != "fonts") assets.open("things/$folder/$name".replace("//", "/")).use { from -> out.outputStream().use { from.copyTo(it) } }
        }
        mark.writeText(version)
        return to
    }

    private companion object { const val PICK = 1; const val MICROPHONE = 2 }
}
