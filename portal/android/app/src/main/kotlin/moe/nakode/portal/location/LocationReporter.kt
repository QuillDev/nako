package moe.nakode.portal.location

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.pm.PackageManager
import android.location.Location
import android.location.LocationListener
import android.location.LocationManager
import android.location.LocationRequest
import android.os.Build
import android.os.CancellationSignal
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.webkit.CookieManager
import androidx.core.content.ContextCompat
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import moe.nakode.portal.shell.ServerOrigin
import okhttp3.Call
import okhttp3.Callback
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import java.io.IOException

/**
 * Reports low-power periodic phone location updates (and on-demand refreshes requested over the
 * portal socket) straight to `/api/location` using the WebView's session cookie.
 */
class LocationReporter(
    private val context: Context,
    private val client: OkHttpClient,
) {
    private val manager = context.getSystemService(LocationManager::class.java)
    private val handler = Handler(Looper.getMainLooper())
    private var activeOrigin: ServerOrigin? = null
    private var listening = false
    private var pendingFreshCancel: CancellationSignal? = null
    private var lastPosted: Location? = null
    private var lastPostedAtMs = 0L

    private val listener = LocationListener { location ->
        val origin = activeOrigin ?: return@LocationListener
        if (shouldSkipPeriodic(location)) return@LocationListener
        post(origin, location)
    }

    @SuppressLint("MissingPermission")
    fun start(origin: ServerOrigin) {
        if (!enabled(context) || manager == null) {
            stop()
            return
        }
        if (listening && activeOrigin?.value == origin.value) return
        stop()
        activeOrigin = origin
        val provider = pickProvider(manager) ?: return
        val started = runCatching {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                val request = LocationRequest.Builder(PERIODIC_INTERVAL_MS)
                    .setQuality(LocationRequest.QUALITY_BALANCED_POWER_ACCURACY)
                    .setMinUpdateIntervalMillis(MIN_UPDATE_INTERVAL_MS)
                    .setMinUpdateDistanceMeters(MIN_DISTANCE_METERS)
                    .build()
                manager.requestLocationUpdates(provider, request, context.mainExecutor, listener)
            } else {
                @Suppress("DEPRECATION")
                manager.requestLocationUpdates(provider, PERIODIC_INTERVAL_MS, MIN_DISTANCE_METERS, listener, Looper.getMainLooper())
            }
            true
        }.getOrElse { error ->
            Log.w(TAG, "Unable to subscribe to location updates ($provider)", error)
            false
        }
        listening = started
        if (started) {
            // Seed the portal immediately so turning the switch on populates a fix right away.
            requestFresh(origin)
        }
    }

    fun stop() {
        pendingFreshCancel?.cancel()
        pendingFreshCancel = null
        handler.removeCallbacksAndMessages(null)
        if (listening && manager != null) {
            runCatching { manager.removeUpdates(listener) }
        }
        listening = false
        activeOrigin = null
    }

    /** Called when the portal sends `location.request` over the WebSocket, or right after enabling. */
    @SuppressLint("MissingPermission")
    fun requestFresh(origin: ServerOrigin) {
        if (!enabled(context) || manager == null) return
        val provider = pickProvider(manager)
        if (provider == null) {
            bestLastKnown(manager)?.let { post(origin, it) }
            return
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            pendingFreshCancel?.cancel()
            handler.removeCallbacksAndMessages(null)
            val cancel = CancellationSignal()
            pendingFreshCancel = cancel
            var finished = false
            val timeout = Runnable {
                if (!finished) {
                    finished = true
                    if (pendingFreshCancel === cancel) pendingFreshCancel = null
                    cancel.cancel()
                    bestLastKnown(manager)?.let { post(origin, it) }
                }
            }
            handler.postDelayed(timeout, FRESH_TIMEOUT_MS)
            val callback: (Location?) -> Unit = { fix ->
                if (!finished) {
                    finished = true
                    if (pendingFreshCancel === cancel) pendingFreshCancel = null
                    handler.removeCallbacks(timeout)
                    val chosen = fix ?: bestLastKnown(manager)
                    if (chosen != null) post(origin, chosen)
                }
            }
            val started = runCatching {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                    val request = LocationRequest.Builder(0L)
                        .setQuality(LocationRequest.QUALITY_BALANCED_POWER_ACCURACY)
                        .setDurationMillis(FRESH_TIMEOUT_MS)
                        .setMaxUpdates(1)
                        .build()
                    manager.getCurrentLocation(provider, request, cancel, context.mainExecutor, callback)
                } else {
                    manager.getCurrentLocation(provider, cancel, context.mainExecutor, callback)
                }
                true
            }.getOrElse { error ->
                Log.w(TAG, "Fresh location request failed ($provider)", error)
                false
            }
            if (!started) {
                finished = true
                handler.removeCallbacks(timeout)
                bestLastKnown(manager)?.let { post(origin, it) }
            }
        } else {
            bestLastKnown(manager)?.let { post(origin, it) }
        }
    }

    private fun shouldSkipPeriodic(next: Location): Boolean {
        val prev = lastPosted ?: return false
        val elapsed = System.currentTimeMillis() - lastPostedAtMs
        return elapsed < DEDUPE_WINDOW_MS && prev.distanceTo(next) < DEDUPE_DISTANCE_METERS
    }

    private fun post(origin: ServerOrigin, location: Location) {
        val cookie = CookieManager.getInstance().getCookie(origin.value)
        if (cookie.isNullOrEmpty()) return
        lastPosted = location
        lastPostedAtMs = System.currentTimeMillis()
        val capturedAt = if (location.time > 0L) location.time / 1000L else System.currentTimeMillis() / 1000L
        val payload = buildJsonObject {
            put("lat", location.latitude)
            put("lon", location.longitude)
            if (location.hasAccuracy()) put("accuracy", location.accuracy.toDouble())
            put("captured_at", capturedAt)
            location.provider?.takeIf { it.isNotBlank() }?.let { put("provider", it) }
        }.toString()
        val request = Request.Builder()
            .url(origin.locationUrl)
            .header("Cookie", cookie)
            .header("Origin", origin.value)
            .post(payload.toRequestBody(JSON))
            .build()
        client.newCall(request).enqueue(object : Callback {
            override fun onFailure(call: Call, e: IOException) {
                Log.w(TAG, "Location post failed", e)
            }

            override fun onResponse(call: Call, response: Response) {
                response.close()
            }
        })
    }

    @SuppressLint("MissingPermission")
    private fun bestLastKnown(manager: LocationManager): Location? {
        val candidates = buildList {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) add(LocationManager.FUSED_PROVIDER)
            add(LocationManager.NETWORK_PROVIDER)
            add(LocationManager.GPS_PROVIDER)
            add(LocationManager.PASSIVE_PROVIDER)
        }
        var best: Location? = null
        for (provider in candidates) {
            val fix = runCatching { manager.getLastKnownLocation(provider) }.getOrNull() ?: continue
            if (best == null || fix.time > best.time) best = fix
        }
        return best
    }

    private fun pickProvider(manager: LocationManager): String? {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && manager.allProviders.contains(LocationManager.FUSED_PROVIDER)) {
            return LocationManager.FUSED_PROVIDER
        }
        for (provider in listOf(LocationManager.NETWORK_PROVIDER, LocationManager.GPS_PROVIDER, LocationManager.PASSIVE_PROVIDER)) {
            if (runCatching { manager.isProviderEnabled(provider) }.getOrDefault(false)) return provider
        }
        return null
    }

    companion object {
        const val KEY_ON = "location_sharing"
        private const val TAG = "NakoLocation"
        private const val PERIODIC_INTERVAL_MS = 5 * 60_000L
        private const val MIN_UPDATE_INTERVAL_MS = 60_000L
        private const val MIN_DISTANCE_METERS = 100f
        private const val FRESH_TIMEOUT_MS = 3_000L
        private const val DEDUPE_WINDOW_MS = 30_000L
        private const val DEDUPE_DISTANCE_METERS = 25f
        private val JSON = "application/json; charset=utf-8".toMediaType()

        fun hasForegroundPermission(context: Context): Boolean =
            ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED ||
                ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED

        fun hasBackgroundPermission(context: Context): Boolean =
            ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_BACKGROUND_LOCATION) == PackageManager.PERMISSION_GRANTED

        fun enabled(context: Context): Boolean =
            context.getSharedPreferences("shell", Context.MODE_PRIVATE).getBoolean(KEY_ON, false) && hasForegroundPermission(context)

        /** Wipes the server's cached location when the user switches sharing off. */
        fun clearRemote(origin: ServerOrigin, client: OkHttpClient = OkHttpClient()) {
            val cookie = CookieManager.getInstance().getCookie(origin.value)
            if (cookie.isNullOrEmpty()) return
            val request = Request.Builder()
                .url(origin.locationUrl)
                .header("Cookie", cookie)
                .header("Origin", origin.value)
                .delete()
                .build()
            client.newCall(request).enqueue(object : Callback {
                override fun onFailure(call: Call, e: IOException) {
                    Log.w(TAG, "Clearing remote location failed", e)
                }

                override fun onResponse(call: Call, response: Response) {
                    response.close()
                }
            })
        }
    }
}
