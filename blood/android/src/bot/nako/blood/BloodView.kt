package bot.nako.blood

import android.content.Context
import android.view.MotionEvent
import android.view.SurfaceHolder
import kotlin.math.roundToInt
import moe.quill.nativeui.FieldMenu
import moe.quill.nativeui.Fingers
import nako.android.KeyboardSurfaceView

/** The app's window. Turns fingers and the keyboard into the mouse, wheel and keys the app knows. */
class BloodView(context: Context) : KeyboardSurfaceView(context, Phone::event, shiftForNewline = true), SurfaceHolder.Callback {
    /** Pixels a point. The desktop's sizes are a little small on a phone. */
    private val scale get() = resources.displayMetrics.density * 1.15f

    init {
        holder.addCallback(this)
        defaultFocusHighlightEnabled = false
    }

    /** A whole number of points tall, or the renderer would stretch the picture. The frame shows in what is left. */
    override fun onMeasure(w: Int, h: Int) {
        super.onMeasure(w, h)
        if (measuredWidth == 0) return
        val point = measuredWidth / (measuredWidth / scale).roundToInt().coerceAtLeast(1).toFloat()
        setMeasuredDimension(measuredWidth, ((measuredHeight / point).toInt() * point).roundToInt())
    }

    override fun surfaceCreated(h: SurfaceHolder) {}
    override fun surfaceChanged(h: SurfaceHolder, format: Int, w: Int, height: Int) = Phone.window(h.surface, w, height, scale)
    override fun surfaceDestroyed(h: SurfaceHolder) = Phone.window(null, 0, 0, 1f)

    /** Hiding the view gives up its surface, and showing it makes another. */
    fun renew() { visibility = INVISIBLE; post { visibility = VISIBLE; requestFocus() } }

    val menu = FieldMenu(this, Phone.fields, Phone::event) { tapped() }
    private val fingers = Fingers(this, menu, Phone::event, object : Fingers.Host {
        override fun scale() = this@BloodView.scale
        override fun tapped() = this@BloodView.edited()
        override fun pressesOnLift() = true
        override fun direct() = Phone.directTouch || onGrip
        /** Slides the chat list. */
        override fun swiped(serial: Int, phase: Int, dx: Int, at: Int) = Phone.swipe(serial, phase, dx, at)
    })
    private var onGrip = false
    private fun edited() { tapped() }

    @Suppress("ClickableViewAccessibility")
    override fun onTouchEvent(e: MotionEvent): Boolean {
        if (e.actionMasked == MotionEvent.ACTION_DOWN) onGrip = Phone.grip.last > 0 && (e.y / scale).toInt() in Phone.grip
        return fingers.touch(e)
    }
}
