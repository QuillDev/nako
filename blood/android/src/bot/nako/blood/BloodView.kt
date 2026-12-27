package bot.nako.blood

import android.content.Context
import android.view.Choreographer
import android.view.HapticFeedbackConstants
import android.view.MotionEvent
import android.view.SurfaceHolder
import android.view.VelocityTracker
import android.view.ViewConfiguration
import android.widget.OverScroller
import kotlin.math.abs
import kotlin.math.roundToInt
import moe.quill.nativeui.FieldMenu
import nako.android.KeyboardSurfaceView

/** The app's window. Turns fingers and the keyboard into the mouse, wheel and keys the app knows. */
class BloodView(context: Context) : KeyboardSurfaceView(context, Phone::event, shiftForNewline = true), SurfaceHolder.Callback, Choreographer.FrameCallback {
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

    // Fingers.

    private enum class Held { None, Down, Scroll, Done }

    private val slop = ViewConfiguration.get(context).scaledTouchSlop
    private val scroller = OverScroller(context)
    private var speed: VelocityTracker? = null
    private var held = Held.None
    private var fromX = 0f
    private var fromY = 0f
    private var lastX = 0f
    private var lastY = 0f
    private var sideways = false
    private var undecided = false
    private var swipes = 0
    private var flungX = 0
    private var flungY = 0
    val menu = FieldMenu(this, Phone.fields, Phone::event) { tapped() }
    private val press = Runnable {
        if (held != Held.Down) return@Runnable
        held = Held.Done
        if (menu.hold(fromX, fromY, scale)) return@Runnable
        performHapticFeedback(HapticFeedbackConstants.LONG_PRESS)
        click(RIGHT)
    }

    private fun wire(px: Float) = (px / scale * 16f).roundToInt()
    private fun point(kind: Int, mods: Int, x: Float, y: Float) = Phone.event(kind, mods, wire(x), wire(y))
    private fun click(button: Int) { point(Phone.DOWN, button, fromX, fromY); point(Phone.UP, button, fromX, fromY) }
    private fun scroll(dx: Float, dy: Float) = Phone.event(Phone.SCROLL, PRECISE, if (sideways) wire(dx) else 0, if (sideways) 0 else wire(dy))

    /** Tells the app of a sideways swipe, which slides the chat list. 0 while it goes on, 1 once lifted, 2 when Android took it. */
    private fun swipe(phase: Int, e: MotionEvent) = Phone.swipe(swipes, phase, wire(e.x - fromX), (e.eventTime and 0x3fffffff).toInt())

    private var direct = false
    private var span = 0f

    /** Follow one finger or the center of two. Changing fingers cancels the tap, not the drag. */
    private fun manipulate(e: MotionEvent) {
        when (e.actionMasked) {
            MotionEvent.ACTION_DOWN -> {
                scroller.forceFinished(true)
                point(Phone.MOVE, 0, e.x, e.y)
                point(Phone.DOWN, LEFT, e.x, e.y)
                return
            }
            MotionEvent.ACTION_CANCEL -> { Phone.event(Phone.CANCEL, 0, 0, 0); direct = false; return }
            MotionEvent.ACTION_UP -> { point(Phone.UP, LEFT, e.x, e.y); direct = false; return }
        }
        val skip = if (e.actionMasked == MotionEvent.ACTION_POINTER_UP) e.actionIndex else -1
        val count = e.pointerCount - if (skip >= 0) 1 else 0
        if (count > 2) return
        val a = if (skip == 0) 1 else 0
        val b = if (count == 1) a else if (skip in 0..1) 2 else 1
        val x = (e.getX(a) + e.getX(b)) / 2
        val y = (e.getY(a) + e.getY(b)) / 2
        val distance = kotlin.math.hypot(e.getX(a) - e.getX(b), e.getY(a) - e.getY(b)).coerceAtLeast(1f)
        if (e.actionMasked == MotionEvent.ACTION_MOVE) {
            point(Phone.MOVE, 0, x, y)
            if (count == 2) Phone.event(Phone.SCROLL, PRECISE or CTRL, 0, (1600 * kotlin.math.ln(distance / span)).roundToInt())
        } else {
            Phone.event(Phone.CANCEL, 0, 0, 0)
            point(Phone.DOWN, CTRL, x, y)
        }
        span = distance
    }

    @Suppress("ClickableViewAccessibility")
    override fun onTouchEvent(e: MotionEvent): Boolean {
        if (e.actionMasked == MotionEvent.ACTION_DOWN) direct = Phone.directTouch
        if (direct) { manipulate(e); return true }
        speed?.addMovement(e)
        when (e.actionMasked) {
            MotionEvent.ACTION_DOWN -> {
                val moving = !scroller.isFinished
                menu.press(e.x, e.y, scale)
                scroller.forceFinished(true)
                speed = VelocityTracker.obtain().apply { addMovement(e) }
                fromX = e.x; fromY = e.y; lastX = e.x; lastY = e.y
                // A finger that catches a moving list drags it at once, and doesn't press what is under it.
                held = if (moving) Held.Scroll else Held.Down
                sideways = false
                undecided = true
                point(Phone.MOVE, 0, e.x, e.y)
                if (!moving) postDelayed(press, ViewConfiguration.getLongPressTimeout().toLong())
            }
            MotionEvent.ACTION_MOVE -> {
                if (undecided && held != Held.Done && maxOf(abs(e.x - fromX), abs(e.y - fromY)) > slop) {
                    undecided = false
                    sideways = abs(e.x - fromX) > abs(e.y - fromY)
                    if (sideways) swipes++
                    if (held == Held.Down) {
                        removeCallbacks(press)
                        held = Held.Scroll
                        // What it took to tell a swipe from a tap doesn't count, or the list would jump.
                        lastX += (e.x - fromX).coerceIn(-slop.toFloat(), slop.toFloat())
                        lastY += (e.y - fromY).coerceIn(-slop.toFloat(), slop.toFloat())
                    }
                }
                if (held == Held.Scroll) { if (sideways) swipe(0, e); scroll(e.x - lastX, e.y - lastY); lastX = e.x; lastY = e.y }
            }
            MotionEvent.ACTION_UP -> {
                removeCallbacks(press)
                if (held == Held.Down) { click(LEFT); tapped() }
                if (held == Held.Scroll) { if (sideways) swipe(1, e); fling() }
                release()
            }
            MotionEvent.ACTION_CANCEL -> { removeCallbacks(press); if (held == Held.Scroll && sideways) swipe(2, e); release() }
        }
        return true
    }

    private fun release() { held = Held.None; speed?.recycle(); speed = null }

    private fun fling() {
        val v = speed ?: return
        v.computeCurrentVelocity(1000, ViewConfiguration.get(context).scaledMaximumFlingVelocity.toFloat())
        flungX = 0; flungY = 0
        scroller.fling(0, 0, v.xVelocity.toInt(), v.yVelocity.toInt(), Int.MIN_VALUE, Int.MAX_VALUE, Int.MIN_VALUE, Int.MAX_VALUE)
        Choreographer.getInstance().postFrameCallback(this)
    }

    override fun doFrame(ns: Long) {
        if (!scroller.computeScrollOffset()) return
        scroll((scroller.currX - flungX).toFloat(), (scroller.currY - flungY).toFloat())
        flungX = scroller.currX; flungY = scroller.currY
        Choreographer.getInstance().postFrameCallback(this)
    }

    private companion object {
        const val LEFT = 0
        const val RIGHT = 1 shl 16
        const val PRECISE = 1 shl 22
        const val CTRL = 1
    }
}
