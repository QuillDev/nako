package bot.nako.rune

import android.Manifest
import android.content.pm.PackageManager
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import android.os.Bundle
import android.os.FileObserver
import android.system.Os
import dev.rune.RuneActivity
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

class NakoActivity : RuneActivity() {
    private var audioBridge: AndroidAudioBridge? = null
    private var settings: FileObserver? = null
    private var updates: AppUpdate? = null
    private lateinit var html: HtmlPreview

    override fun onCreate(savedInstanceState: Bundle?) {
        // Point Rust config/temp lookups at Android's private app storage before Rune loads the cdylib.
        Os.setenv("NAKO_CONFIG_DIR", filesDir.absolutePath, true)
        Os.setenv("TMPDIR", cacheDir.absolutePath, true)
        audioBridge = runCatching { AndroidAudioBridge(this) }.getOrNull()?.also { bridge ->
            Os.setenv("NAKO_ANDROID_AUDIO_PORT", bridge.port.toString(), true)
            Os.setenv("NAKO_ANDROID_AUDIO_TOKEN", bridge.token, true)
        }
        super.onCreate(savedInstanceState)
        html = HtmlPreview(this)
        updates = AppUpdate(this).apply { startWatching() }
    }

    override fun onResume() {
        super.onResume()
        WakeService.sync(this)
        // Signing in or out, or flipping the switch, saves the settings file.
        @Suppress("DEPRECATION")
        settings = object : FileObserver(WakeAccount.settings(this).parentFile!!.apply { mkdirs() }.path, CLOSE_WRITE) {
            override fun onEvent(event: Int, path: String?) {
                runOnUiThread { if (settings === this) WakeService.sync(this@NakoActivity) }
            }
        }.apply { startWatching() }
        if (WakeService.ringing != null) startActivity(WakeActivity.intent(this)) else WakeSetup.ask(this)
    }

    override fun onPause() {
        settings?.stopWatching()
        settings = null
        WakeService.sync(this)
        super.onPause()
    }

    @Suppress("DEPRECATION")
    override fun onRequestPermissionsResult(
        requestCode: Int,
        permissions: Array<out String>,
        grantResults: IntArray,
    ) {
        if (requestCode == REQUEST_CODE_RECORD_AUDIO) {
            val granted = grantResults.isNotEmpty() &&
                grantResults[0] == PackageManager.PERMISSION_GRANTED
            audioBridge?.onPermissionResult(granted)
            return
        }
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
    }

    override fun onDestroy() {
        html.close()
        updates?.stopWatching()
        updates = null
        audioBridge?.close()
        audioBridge = null
        super.onDestroy()
    }

    companion object {
        private const val REQUEST_CODE_RECORD_AUDIO: Int = 0x5261
    }

    /**
     * Authenticated localhost bridge that handles Android runtime RECORD_AUDIO permission and
     * streams 16 kHz mono PCM16 audio from [AudioRecord] to the Rust dictation recorder.
     */
    private class AndroidAudioBridge(private val activity: NakoActivity) {
        private val closed = AtomicBoolean(false)
        private val recordingLock = Any()
        private val permissionLock = Any()

        @Volatile
        private var activeStop: AtomicBoolean? = null
        private var pendingPermission: PendingPermission? = null

        private val serverSocket = ServerSocket(0, 4, InetAddress.getByName("127.0.0.1"))
        val port: Int = serverSocket.localPort
        val token: String = generateToken()
        private val tokenBytes: ByteArray = token.toByteArray(Charsets.UTF_8)

        init {
            Thread(
                { acceptLoop() },
                "nako-android-audio-accept",
            ).apply {
                isDaemon = true
                start()
            }
        }

        fun onPermissionResult(granted: Boolean) {
            synchronized(permissionLock) {
                pendingPermission?.resolve(granted)
                pendingPermission = null
            }
        }

        fun close() {
            if (!closed.compareAndSet(false, true)) return
            activeStop?.set(true)
            synchronized(permissionLock) {
                pendingPermission?.resolve(false)
                pendingPermission = null
            }
            runCatching { serverSocket.close() }
        }

        private fun acceptLoop() {
            while (!closed.get()) {
                val socket = try {
                    serverSocket.accept()
                } catch (_: IOException) {
                    break
                }
                Thread(
                    { handleClient(socket) },
                    "nako-android-audio-client",
                ).apply {
                    isDaemon = true
                    start()
                }
            }
        }

        private fun handleClient(socket: Socket) {
            try {
                socket.tcpNoDelay = true
                socket.soTimeout = 5_000
                val input = socket.getInputStream()
                val output = socket.getOutputStream()

                val authLine = readLineBounded(input, 256) ?: return
                if (!MessageDigest.isEqual(authLine.toByteArray(Charsets.UTF_8), tokenBytes)) {
                    return
                }
                socket.soTimeout = 0

                if (!ensureMicrophonePermission()) {
                    writeLine(output, "ERR Microphone permission was denied")
                    return
                }

                // If a previous recording is still winding down, nudge it to release AudioRecord.
                activeStop?.set(true)

                synchronized(recordingLock) {
                    if (closed.get()) return
                    val recorderResult = openRecorder()
                    val recorder = recorderResult.getOrElse { err ->
                        writeLine(output, "ERR ${err.message ?: "Could not open microphone"}")
                        return
                    }

                    val stopFlag = AtomicBoolean(false)
                    activeStop = stopFlag
                    try {
                        writeLine(output, "OK")

                        val watcher = Thread(
                            {
                                try {
                                    readLineBounded(input, 64)
                                } catch (_: IOException) {
                                    // Peer closed or cancelled.
                                } finally {
                                    stopFlag.set(true)
                                }
                            },
                            "nako-android-audio-stop",
                        ).apply {
                            isDaemon = true
                            start()
                        }

                        // 1600 bytes = 800 samples = 50 ms at 16 kHz mono PCM16.
                        val chunk = ByteArray(1600)
                        while (!closed.get() && !stopFlag.get()) {
                            val n = recorder.read(chunk, 0, chunk.size)
                            if (n > 0) {
                                output.write(chunk, 0, n)
                                output.flush()
                            } else if (n < 0) {
                                break
                            }
                        }
                        watcher.interrupt()
                    } catch (_: IOException) {
                        // Peer disconnected during capture.
                    } finally {
                        if (activeStop === stopFlag) activeStop = null
                        runCatching {
                            if (recorder.recordingState == AudioRecord.RECORDSTATE_RECORDING) {
                                recorder.stop()
                            }
                        }
                        runCatching { recorder.release() }
                    }
                }
            } catch (_: IOException) {
                // Socket closed early.
            } finally {
                runCatching { socket.close() }
            }
        }

        private fun ensureMicrophonePermission(): Boolean {
            if (activity.checkSelfPermission(Manifest.permission.RECORD_AUDIO) ==
                PackageManager.PERMISSION_GRANTED
            ) {
                return true
            }
            val pending = PendingPermission()
            synchronized(permissionLock) {
                pendingPermission?.resolve(false)
                if (closed.get()) return false
                pendingPermission = pending
            }
            activity.runOnUiThread {
                if (closed.get() || activity.isFinishing || activity.isDestroyed) {
                    onPermissionResult(false)
                    return@runOnUiThread
                }
                try {
                    activity.requestPermissions(
                        arrayOf(Manifest.permission.RECORD_AUDIO),
                        REQUEST_CODE_RECORD_AUDIO,
                    )
                } catch (_: Exception) {
                    onPermissionResult(false)
                }
            }
            pending.latch.await(120, TimeUnit.SECONDS)
            synchronized(permissionLock) {
                if (pendingPermission === pending) pendingPermission = null
            }
            return pending.granted.get() ||
                activity.checkSelfPermission(Manifest.permission.RECORD_AUDIO) ==
                PackageManager.PERMISSION_GRANTED
        }

        private fun openRecorder(): Result<AudioRecord> {
            val minBuf = AudioRecord.getMinBufferSize(
                SAMPLE_RATE,
                AudioFormat.CHANNEL_IN_MONO,
                AudioFormat.ENCODING_PCM_16BIT,
            )
            if (minBuf <= 0) {
                return Result.failure(
                    IllegalStateException("Microphone audio format is not supported on this device"),
                )
            }
            val bufferSize = maxOf(minBuf * 2, 6400)
            val sources = intArrayOf(
                MediaRecorder.AudioSource.VOICE_RECOGNITION,
                MediaRecorder.AudioSource.MIC,
            )
            var lastError = "Could not open microphone"
            for (source in sources) {
                var candidate: AudioRecord? = null
                try {
                    candidate = AudioRecord(
                        source,
                        SAMPLE_RATE,
                        AudioFormat.CHANNEL_IN_MONO,
                        AudioFormat.ENCODING_PCM_16BIT,
                        bufferSize,
                    )
                    if (candidate.state != AudioRecord.STATE_INITIALIZED) {
                        candidate.release()
                        lastError = "Could not initialize microphone"
                        continue
                    }
                    candidate.startRecording()
                    if (candidate.recordingState != AudioRecord.RECORDSTATE_RECORDING) {
                        candidate.release()
                        lastError = "Microphone is already in use"
                        continue
                    }
                    return Result.success(candidate)
                } catch (_: SecurityException) {
                    runCatching { candidate?.release() }
                    return Result.failure(SecurityException("Microphone permission was denied"))
                } catch (e: Exception) {
                    runCatching { candidate?.release() }
                    lastError = e.message?.takeIf { it.isNotBlank() } ?: "Could not open microphone"
                }
            }
            return Result.failure(IllegalStateException(lastError))
        }

        private class PendingPermission {
            val latch = CountDownLatch(1)
            val granted = AtomicBoolean(false)

            fun resolve(allow: Boolean) {
                granted.set(allow)
                latch.countDown()
            }
        }

        companion object {
            private const val SAMPLE_RATE = 16_000

            private fun generateToken(): String {
                val bytes = ByteArray(32)
                SecureRandom().nextBytes(bytes)
                val out = StringBuilder(bytes.size * 2)
                for (b in bytes) {
                    out.append(String.format("%02x", b.toInt() and 0xff))
                }
                return out.toString()
            }

            private fun readLineBounded(input: InputStream, maxBytes: Int): String? {
                val buf = ByteArray(maxBytes)
                var len = 0
                while (len < maxBytes) {
                    val b = input.read()
                    if (b < 0) {
                        return if (len == 0) null else String(buf, 0, len, Charsets.UTF_8)
                    }
                    if (b == '\n'.code) {
                        val end = if (len > 0 && buf[len - 1] == '\r'.code.toByte()) len - 1 else len
                        return String(buf, 0, end, Charsets.UTF_8)
                    }
                    buf[len++] = b.toByte()
                }
                return null
            }

            private fun writeLine(output: OutputStream, line: String) {
                output.write((line + "\n").toByteArray(Charsets.UTF_8))
                output.flush()
            }
        }
    }
}
