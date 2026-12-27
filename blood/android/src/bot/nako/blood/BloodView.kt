package bot.nako.blood

import android.content.Context
import android.icu.text.BreakIterator
import android.text.InputType
import android.view.Choreographer
import android.view.HapticFeedbackConstants
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.SurfaceHolder
import android.view.SurfaceView
import android.view.VelocityTracker
import android.view.ViewConfiguration
import android.view.inputmethod.BaseInputConnection
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputConnection
import android.view.inputmethod.InputMethodManager
import android.widget.OverScroller
import kotlin.math.abs
import kotlin.math.roundToInt

/** The app's window. Turns fingers and the keyboard into the mouse, wheel and keys the app knows. */
class BloodView(context: Context) : SurfaceView(context), SurfaceHolder.Callback, Choreographer.FrameCallback {
    /** The host reports password mode before field focus. The message box can take multiple lines. */
    var secret = false
    var field = false
    var box = false

    /** Pixels a point. The desktop's sizes are a little small on a phone. */
    private val scale get() = resources.displayMetrics.density * 1.15f

    init {
        holder.addCallback(this)
        isFocusable = true
        isFocusableInTouchMode = true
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
    private val press = Runnable {
        if (held != Held.Down) return@Runnable
        held = Held.Done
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

    // The keyboard.

    private val keyboard get() = context.getSystemService(InputMethodManager::class.java)
    private var shown = false
    private val inputType get() = InputType.TYPE_CLASS_TEXT or when {
        secret -> InputType.TYPE_TEXT_VARIATION_PASSWORD or InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS
        box -> InputType.TYPE_TEXT_FLAG_MULTI_LINE or InputType.TYPE_TEXT_FLAG_CAP_SENTENCES or InputType.TYPE_TEXT_FLAG_AUTO_CORRECT
        else -> InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS
    }
    private var activeType = 0

    /** Follows what the app has focused. Moving between two fields lands here twice, so it waits a moment. */
    fun syncKeyboard() { removeCallbacks(sync); postDelayed(sync, 40) }

    private val sync = Runnable {
        val want = field || box
        if (want && (!shown || activeType != inputType)) { activeType = inputType; keyboard.restartInput(this) }
        if (want && !shown) { requestFocus(); keyboard.showSoftInput(this, 0) }
        if (!want && shown) keyboard.hideSoftInputFromWindow(windowToken, 0)
        shown = want
    }

    /** The caret or the text may have changed under the keyboard, and it may have been put away with Back. */
    private fun tapped() = postDelayed({ if (shown) { keyboard.restartInput(this); keyboard.showSoftInput(this, 0) } }, 120)

    override fun onCheckIsTextEditor() = true

    override fun onCreateInputConnection(info: EditorInfo): InputConnection {
        info.inputType = inputType
        info.imeOptions = EditorInfo.IME_FLAG_NO_FULLSCREEN or EditorInfo.IME_FLAG_NO_EXTRACT_UI or when {
            secret -> EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING or EditorInfo.IME_ACTION_DONE
            box -> EditorInfo.IME_ACTION_NONE
            else -> EditorInfo.IME_ACTION_DONE
        }
        info.initialSelStart = 0
        info.initialSelEnd = 0
        return Typed()
    }

    private fun key(code: Int, mods: Int = 0) = Phone.event(Phone.KEY, mods, code, 0)

    private fun type(text: String) = text.codePoints().forEach {
        // Enter starts a line in the message box. The button sends.
        if (it == 10) key(ENTER, if (box) SHIFT else 0) else if (it >= 32) Phone.event(Phone.TEXT, 0, 0, it)
    }

    /**
     * Keeps a copy of what was typed since the last tap, lets Android edit that, and types the difference into the app.
     * That is what lets the keyboard correct a word it already typed.
     */
    private inner class Typed : BaseInputConnection(this, true) {
        private var was = ""
        private var caret = 0

        private inline fun edit(change: () -> Boolean): Boolean {
            val ok = change()
            val now = editable.toString()
            var head = was.commonPrefixWith(now).length
            var tail = was.substring(head).commonSuffixWith(now.substring(head)).length
            if (head > 0 && was[head - 1].isHighSurrogate()) head--
            if (tail > 0 && was[was.length - tail].isLowSurrogate()) tail--
            if (was != now) {
                walk(caret, was.length - tail)
                repeat(letters(was.substring(head, was.length - tail))) { key(BACKSPACE) }
                type(now.substring(head, now.length - tail))
                caret = now.length - tail
                was = now
            }
            val to = android.text.Selection.getSelectionEnd(editable)
            if (to >= 0) { walk(caret, to); caret = to }
            return ok
        }

        private fun walk(from: Int, to: Int) {
            val steps = letters(was.substring(minOf(from, to), maxOf(from, to)))
            repeat(steps) { key(if (to < from) LEFT_KEY else RIGHT_KEY) }
        }

        private fun letters(text: String): Int {
            if (text.isEmpty()) return 0
            val at = BreakIterator.getCharacterInstance().apply { setText(text) }
            var n = 0
            while (at.next() != BreakIterator.DONE) n++
            return n
        }

        private fun tell() = keyboard.updateSelection(this@BloodView, caret, caret, getComposingSpanStart(editable!!), getComposingSpanEnd(editable!!))

        override fun commitText(text: CharSequence, at: Int) = edit { super.commitText(text, at) }.also { tell() }
        override fun setComposingText(text: CharSequence, at: Int) = edit { super.setComposingText(text, at) }.also { tell() }
        override fun setComposingRegion(from: Int, to: Int) = super.setComposingRegion(from, to).also { tell() }
        override fun finishComposingText() = super.finishComposingText().also { tell() }
        override fun setSelection(from: Int, to: Int) = edit { super.setSelection(to, to) }.also { tell() }

        override fun deleteSurroundingTextInCodePoints(before: Int, after: Int): Boolean {
            if (before < 0 || after < 0) return false
            val left = minOf(before, was.codePointCount(0, caret))
            val right = minOf(after, was.codePointCount(caret, was.length))
            val start = was.offsetByCodePoints(caret, -left)
            val end = was.offsetByCodePoints(caret, right)
            return erase(start, end, before - left)
        }

        override fun deleteSurroundingText(before: Int, after: Int): Boolean {
            if (before < 0 || after < 0) return false
            return erase(caret - minOf(before, caret), caret + minOf(after, was.length - caret), maxOf(0, before - caret))
        }

        private fun erase(start: Int, end: Int, earlier: Int): Boolean {
            // Android otherwise deletes around the composing word, skipping the letters at the caret.
            super.finishComposingText()
            val chars = BreakIterator.getCharacterInstance().apply { setText(was) }
            val from = if (chars.isBoundary(start)) start else chars.preceding(start)
            val to = if (chars.isBoundary(end)) end else chars.following(end)
            val ok = edit { super.deleteSurroundingText(caret - from, to - caret) }
            // Text from before the last tap is in the app only.
            repeat(earlier) { key(BACKSPACE) }
            tell()
            return ok
        }

        override fun performEditorAction(action: Int): Boolean { key(ENTER); return true }

        override fun sendKeyEvent(e: KeyEvent): Boolean {
            if (e.action == KeyEvent.ACTION_DOWN && e.keyCode == KeyEvent.KEYCODE_DEL) return deleteSurroundingText(1, 0)
            if (e.keyCode == KeyEvent.KEYCODE_ENTER) { if (e.action == KeyEvent.ACTION_DOWN) commitText("\n", 1); return true }
            return super.sendKeyEvent(e)
        }
    }

    /** A real keyboard. */
    override fun onKeyDown(code: Int, e: KeyEvent): Boolean {
        val mods = (if (e.isCtrlPressed) 1 else 0) or (if (e.isShiftPressed) SHIFT else 0) or (if (e.isAltPressed) 4 else 0) or (if (e.repeatCount > 0) 16 else 0)
        val named = NAMED[code]
        if (named != null) { key(named, mods); return true }
        if (e.isCtrlPressed) { val c = e.getUnicodeChar(0); if (c >= 32) { key(c, mods); return true } }
        val c = e.unicodeChar
        if (c >= 32) { Phone.event(Phone.TEXT, mods, 0, c); return true }
        return super.onKeyDown(code, e)
    }

    private companion object {
        const val LEFT = 0
        const val RIGHT = 1 shl 16
        const val PRECISE = 1 shl 22
        const val CTRL = 1
        const val SHIFT = 2
        const val ENTER = 13
        const val BACKSPACE = 127
        const val LEFT_KEY = 0xF702
        const val RIGHT_KEY = 0xF703
        val NAMED = mapOf(
            KeyEvent.KEYCODE_TAB to 9, KeyEvent.KEYCODE_ENTER to ENTER, KeyEvent.KEYCODE_NUMPAD_ENTER to ENTER, KeyEvent.KEYCODE_ESCAPE to 27, KeyEvent.KEYCODE_SPACE to 32,
            KeyEvent.KEYCODE_DEL to BACKSPACE, KeyEvent.KEYCODE_FORWARD_DEL to 0xF728, KeyEvent.KEYCODE_DPAD_UP to 0xF700, KeyEvent.KEYCODE_DPAD_DOWN to 0xF701,
            KeyEvent.KEYCODE_DPAD_LEFT to LEFT_KEY, KeyEvent.KEYCODE_DPAD_RIGHT to RIGHT_KEY, KeyEvent.KEYCODE_MOVE_HOME to 0xF729, KeyEvent.KEYCODE_MOVE_END to 0xF72B,
            KeyEvent.KEYCODE_PAGE_UP to 0xF72C, KeyEvent.KEYCODE_PAGE_DOWN to 0xF72D,
        )
    }
}
