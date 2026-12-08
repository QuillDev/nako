package bot.nako.rune

import android.os.Bundle
import android.system.Os
import dev.rune.RuneActivity

class NakoActivity : RuneActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        // Point Rust config/temp lookups at Android's private app storage before Rune loads the cdylib.
        Os.setenv("NAKO_CONFIG_DIR", filesDir.absolutePath, true)
        Os.setenv("TMPDIR", cacheDir.absolutePath, true)
        super.onCreate(savedInstanceState)
    }
}
