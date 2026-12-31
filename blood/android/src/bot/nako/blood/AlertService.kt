package bot.nako.blood

import android.app.AlarmManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.ConnectivityManager
import android.net.Network
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import android.util.Log
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Semaphore
import java.util.concurrent.TimeUnit
import org.json.JSONObject

/** The portal this phone is signed in to, read from the settings the app saves. */
class Account private constructor(val origin: String, val cookie: String) {
    companion object {
        /** Null when signed out or when notifications are switched off. */
        fun load(context: Context): Account? = runCatching {
            val saved = JSONObject(File(context.filesDir, "nako-desktop-blood/config.json").readText())
            val origin = saved.optString("origin")
            val cookie = saved.optString("cookie")
            if (!saved.optBoolean("alerts", true) || origin.isEmpty() || cookie.isEmpty()) null else Account(origin, cookie)
        }.getOrNull()
    }
}

/** Holds a connection to the portal open for chat alerts, also while the app is closed. */
class AlertService : Service() {
    private val main = Handler(Looper.getMainLooper())
    private val retryNow = Semaphore(0)
    private lateinit var alerts: Alerts
    private lateinit var awake: PowerManager.WakeLock
    private var network: Network? = null
    @Volatile private var closed = false
    @Volatile private var connection: HttpURLConnection? = null
    @Volatile private var heardAt = 0L

    private val networks = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(now: Network) {
            if (network == now) return
            network = now
            reconnect()
        }
        override fun onLost(gone: Network) { if (network == gone) network = null }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        alerts = Alerts(this)
        awake = getSystemService(PowerManager::class.java).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "nako:alerts").apply { setReferenceCounted(false) }
        getSystemService(NotificationManager::class.java).createNotificationChannel(NotificationChannel(CHANNEL, "Connection", NotificationManager.IMPORTANCE_MIN))
        getSystemService(ConnectivityManager::class.java).registerDefaultNetworkCallback(networks)
        Thread({ listen() }, "nako-alerts").start()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        try {
            stayInForeground()
        } catch (e: IllegalStateException) {
            // Android won't let it start from the background here. Opening the app starts it.
            Log.w(TAG, "Could not keep listening", e)
            stopSelf()
            return START_NOT_STICKY
        }
        if (SystemClock.elapsedRealtime() - heardAt > SILENT_MS) {
            // A sleeping phone would doze off again before it connects.
            awake.acquire(10_000)
            reconnect()
        }
        // Reading timeouts don't run while the phone sleeps, so an alarm wakes it to check the connection.
        getSystemService(AlarmManager::class.java).setAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, SystemClock.elapsedRealtime() + CHECK_MS, check())
        return START_STICKY
    }

    override fun onDestroy() {
        closed = true
        getSystemService(ConnectivityManager::class.java).unregisterNetworkCallback(networks)
        getSystemService(AlarmManager::class.java).cancel(check())
        reconnect()
        if (awake.isHeld) awake.release()
        super.onDestroy()
    }

    private fun check() = PendingIntent.getForegroundService(this, 1, Intent(this, AlertService::class.java), PendingIntent.FLAG_IMMUTABLE)

    private fun stayInForeground() {
        val open = PendingIntent.getActivity(this, 0, Intent(this, BloodActivity::class.java), PendingIntent.FLAG_IMMUTABLE)
        val note = Notification.Builder(this, CHANNEL).setSmallIcon(Alerts.icon(this)).setContentTitle("Listening for Nako").setContentIntent(open).setOngoing(true).build()
        if (Build.VERSION.SDK_INT >= 34) startForeground(ID, note, ServiceInfo.FOREGROUND_SERVICE_TYPE_REMOTE_MESSAGING) else startForeground(ID, note)
    }

    private fun listen() {
        var failures = 0
        while (!closed) {
            val started = SystemClock.elapsedRealtime()
            val account = Account.load(this)
            val going = account != null && runCatching { stream(account) }.getOrElse { Log.i(TAG, "Disconnected: $it"); true }
            if (!going) { main.post { stopSelf() }; return }
            if (heardAt >= started) failures = 0
            val wait = minOf(60L, 2L shl minOf(failures++, 5))
            if (!closed && retryNow.tryAcquire(wait, TimeUnit.SECONDS)) failures = 0
            retryNow.drainPermits()
        }
    }

    /** Reads alerts until the connection drops. False when the portal doesn't accept this sign-in. */
    private fun stream(account: Account): Boolean {
        val kept = getSharedPreferences("alerts", MODE_PRIVATE)
        // The portal sends what came after the last alert this phone got.
        val http = URL("${account.origin}/api/wake/stream?alerts=${kept.getLong("last", 0)}").openConnection() as HttpURLConnection
        connection = http
        try {
            http.connectTimeout = 15_000
            http.readTimeout = SILENT_MS.toInt()
            http.instanceFollowRedirects = false
            http.setRequestProperty("Cookie", account.cookie)
            http.setRequestProperty("Origin", account.origin)
            http.setRequestProperty("Accept", "text/event-stream")
            // Compressed, an alert could sit in a buffer.
            http.setRequestProperty("Accept-Encoding", "identity")
            if (http.responseCode == 401 || http.responseCode == 403) return false
            http.inputStream.bufferedReader().use { reader ->
                while (!closed) {
                    val line = reader.readLine() ?: break
                    heardAt = SystemClock.elapsedRealtime()
                    if (!line.startsWith("data: ")) continue
                    val event = JSONObject(line.substring(6))
                    if (event.optString("kind") != "alert") continue
                    // The switch may have been flipped since connecting.
                    if (Account.load(this)?.cookie != account.cookie) return true
                    alerts.show(event.getString("session"), event.getString("title"), event.getString("body"))
                    kept.edit().putLong("last", event.getLong("id")).apply()
                }
            }
            return true
        } finally {
            connection = null
            http.disconnect()
        }
    }

    /** Drops the connection, if there is one, and connects again now. */
    private fun reconnect() {
        val stale = connection
        Thread { runCatching { stale?.disconnect() }; retryNow.release() }.start()
    }

    companion object {
        private const val TAG = "NakoAlerts"
        private const val CHANNEL = "connection"
        private const val ID = 1
        /** The portal sends something every 45 seconds. Longer than this means the connection is dead. */
        private const val SILENT_MS = 120_000L
        private const val CHECK_MS = 10 * 60_000L

        /** Listens while signed in with notifications on, and stops otherwise. */
        fun sync(context: Context) {
            val intent = Intent(context, AlertService::class.java)
            runCatching { if (Account.load(context) != null) context.startForegroundService(intent) else context.stopService(intent) }
                .onFailure { Log.w(TAG, "Could not start listening", it) }
        }
    }
}

/** Listens again after a reboot or an app update. */
class AlertStart : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) = AlertService.sync(context)
}
