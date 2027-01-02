package bot.nako.blood

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build

/** Shows notifications that open their chat. */
class Alerts(private val context: Context) {
    private val notifications = context.getSystemService(NotificationManager::class.java)

    init { notifications.createNotificationChannel(NotificationChannel(CHANNEL, "Chats", NotificationManager.IMPORTANCE_HIGH)) }

    fun show(session: String, title: String, body: String) {
        val open = Intent(context, BloodActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        // The address keeps each chat's intent its own. The extra is what the app reads.
        if (session.isNotEmpty()) open.setData(Uri.fromParts("nako-chat", session, null)).putExtra(CHAT, session)
        val tap = PendingIntent.getActivity(context, 0, open, PendingIntent.FLAG_IMMUTABLE)
        // One per chat: a newer alert replaces the older one.
        notifications.notify(session, ID, builder(title, body, tap).setStyle(Notification.BigTextStyle().bigText(body)).build())
        // Android bundles several by itself, and tapping its bundle opens no chat. This one opens the newest.
        notifications.notify(BUNDLE_ID, builder(title, body, tap).setGroupSummary(true).setGroupAlertBehavior(Notification.GROUP_ALERT_CHILDREN).build())
    }

    /** Stays up during a call or Live Voice. */
    fun talking(): Notification {
        notifications.createNotificationChannel(NotificationChannel(CALLS, "Calls", NotificationManager.IMPORTANCE_LOW))
        val open = PendingIntent.getActivity(context, 0, Intent(context, BloodActivity::class.java), PendingIntent.FLAG_IMMUTABLE)
        return Notification.Builder(context, CALLS).setSmallIcon(icon(context)).setContentTitle("Talking with Nako").setContentText("The microphone is on")
            .setContentIntent(open).setOngoing(true).setCategory(Notification.CATEGORY_CALL).build()
    }

    private fun builder(title: String, body: String, tap: PendingIntent) = Notification.Builder(context, CHANNEL)
        .setSmallIcon(icon(context)).setContentTitle(title).setContentText(body).setContentIntent(tap)
        .setAutoCancel(true).setCategory(Notification.CATEGORY_MESSAGE).setGroup(CHANNEL)

    companion object {
        const val CHAT = "chat"
        private const val CHANNEL = "chats"
        private const val CALLS = "calls"
        private const val ID = 3
        private const val BUNDLE_ID = 4

        fun allowed(context: Context) = Build.VERSION.SDK_INT < 33 || context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED

        /** The build makes no R class, so the icon is looked up by name. */
        fun icon(context: Context) = context.resources.getIdentifier("ic_notification", "drawable", context.packageName)
    }
}
