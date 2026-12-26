// The window the kit asks for: one canvas, its input, and the functions in nako-native/ui/kit/ui/host/abi.blood.
const EV = { tick: 1, resize: 2, move: 3, down: 4, up: 5, scroll: 6, key: 7, text: 8, blur: 12, focus: 13, mods: 14 }
const KEYS = { Tab: 9, Enter: 13, Escape: 27, Backspace: 127, ' ': 32, ArrowUp: 0xf700, ArrowDown: 0xf701, ArrowLeft: 0xf702, ArrowRight: 0xf703, Delete: 0xf728, Home: 0xf729, End: 0xf72b, PageUp: 0xf72c, PageDown: 0xf72d }
const MAC = /Mac|iPhone|iPad/.test(navigator.platform), decoder = new TextDecoder(), encoder = new TextEncoder()

export function createHost(canvas, typed, draw, memory, addFiles, wake) {
  const queue = [], held = { text: '', files: [], drop: '' }
  let animating = false, missed = false, pinch = 0, wait = 33, over = false, at = [0, 0], ratio = 0
  const size = () => [innerWidth, innerHeight], now = () => BigInt(Math.round(performance.now() * 1e6))
  const push = (kind, mods = 0, a = 0, b = 0) => {
    const last = queue[queue.length - 1]
    if (last && last.kind === kind && last.mods === mods && (kind === EV.move || kind === EV.resize)) queue.pop()
    queue.push({ kind, mods, a: Math.round(a), b: Math.round(b), at: now() }); wake()
  }
  // Control is the main key, or Command on a Mac.
  const mods = e => ((MAC ? e.metaKey : e.ctrlKey) ? 1 : 0) | (e.shiftKey ? 2 : 0) | (e.altKey ? 4 : 0) | ((MAC ? e.ctrlKey : e.metaKey) ? 8 : 0)
  const point = (kind, e, more = 0) => push(kind, mods(e) | more, e.clientX * 16, e.clientY * 16)
  const type = text => { for (const c of text) { const n = c.codePointAt(0); if (n >= 32 && n !== 127) push(EV.text, 0, 0, n) } }
  function fit() {
    ratio = devicePixelRatio
    canvas.width = Math.max(1, Math.round(innerWidth * devicePixelRatio)); canvas.height = Math.max(1, Math.round(innerHeight * devicePixelRatio))
    push(EV.resize, 0, innerWidth * 16, innerHeight * 16)
  }
  addEventListener('resize', fit)
  document.addEventListener('visibilitychange', () => { if (!document.hidden) fit() })
  canvas.addEventListener('pointermove', e => point(EV.move, e))
  canvas.addEventListener('pointerleave', () => push(EV.move, 0, -16, -16))
  canvas.addEventListener('pointerdown', e => { e.preventDefault(); typed.focus({ preventScroll: true }); canvas.setPointerCapture(e.pointerId); point(EV.down, e, [0, 2, 1][e.button] << 16) })
  canvas.addEventListener('pointerup', e => point(EV.up, e, [0, 2, 1][e.button] << 16))
  canvas.addEventListener('contextmenu', e => e.preventDefault())
  // Browsers send a trackpad pinch as a wheel with Control held.
  canvas.addEventListener('wheel', e => { e.preventDefault(); if (e.ctrlKey) { pinch -= e.deltaY * [1, 16, innerHeight][e.deltaMode] * 0.01; at = [e.clientX, e.clientY]; return wake() } push(EV.scroll, e.deltaMode || (e.wheelDeltaY && e.wheelDeltaY % 120 === 0) ? 0 : 1 << 22, 0, -e.deltaY * [1, 40, innerHeight * 0.875][e.deltaMode] * 16) }, { passive: false })
  addEventListener('focus', () => { typed.focus({ preventScroll: true }); push(EV.focus) })
  addEventListener('blur', () => push(EV.blur))
  addEventListener('keydown', e => {
    if (e.isComposing || e.key === 'Process') return
    const m = mods(e), chord = m & 9, key = e.key.toLowerCase()
    // These stay the browser's: reload, its own tools, the address bar, tabs, zoom and full screen.
    if (/^F\d+$/.test(e.key) || (chord && (/^[rltw+=\-0]$/.test(key) || (e.shiftKey && /^[ijcn]$/.test(key))))) return
    // The paste event that follows brings what is on the clipboard.
    if (chord && key === 'v') return
    const more = m | (e.repeat ? 16 : 0)
    if (KEYS[e.key]) push(EV.key, more, KEYS[e.key])
    else if ([...e.key].length !== 1) return void push(EV.mods, m)
    // AltGr reads as Control and Alt, but types.
    else if (chord && !e.getModifierState('AltGraph')) push(EV.key, more, key.codePointAt(0))
    else type(e.key)
    e.preventDefault()
  })
  addEventListener('keyup', e => push(EV.mods, mods(e)))
  // Input methods and on-screen keyboards type through the hidden box.
  typed.addEventListener('input', e => { if (!e.isComposing) { type(typed.value); typed.value = '' } })
  typed.addEventListener('compositionend', () => { type(typed.value); typed.value = '' })
  addEventListener('paste', async e => {
    e.preventDefault()
    held.text = e.clipboardData.getData('text/plain')
    held.files = await addFiles([...e.clipboardData.files])
    push(EV.key, 1, 'v'.codePointAt(0))
  })
  const drag = e => { if (e.dataTransfer?.types.includes('Files')) { e.preventDefault(); over = true; at = [e.clientX, e.clientY]; wake() } }
  addEventListener('dragenter', drag); addEventListener('dragover', drag)
  addEventListener('dragleave', e => { if (!e.relatedTarget) { over = false; wake() } })
  addEventListener('drop', async e => {
    e.preventDefault(); over = false; at = [e.clientX, e.clientY]
    held.drop = (await addFiles([...e.dataTransfer.files])).map(p => `file://${encodeURI(p).replace(/[#?]/g, encodeURIComponent)}`).join('\n'); wake()
  })
  fit(); if (document.hasFocus()) push(EV.focus)
  typed.focus({ preventScroll: true })

  const view = () => new DataView(memory().buffer), words = (p, n) => decoder.decode(new Uint8Array(memory().buffer, p >>> 0, n >>> 0))
  const fill = (text, p, n) => { const b = encoder.encode(text); if (n >>> 0 >= b.length) new Uint8Array(memory().buffer, p >>> 0, b.length).set(b); return BigInt(b.length) }
  const floats = (p, all) => all.forEach((v, i) => view().setFloat32((p >>> 0) + i * 4, v, true))
  function poll(host, ms, p, cap) {
    wait = Number(ms)
    // A window can move to a screen of another scale without a resize.
    if (ratio !== devicePixelRatio) fit()
    if (!queue.length && animating) queue.push({ kind: EV.tick, mods: 0, a: 0, b: 0, at: now() })
    const some = queue.splice(0, cap >>> 0), v = view()
    some.forEach((e, i) => { const o = (p >>> 0) + i * 24; v.setUint32(o, e.kind, true); v.setUint32(o + 4, e.mods, true); v.setInt32(o + 8, e.a, true); v.setInt32(o + 12, e.b, true); v.setBigUint64(o + 16, e.at, true) })
    return BigInt(some.length)
  }
  return {
    held,
    get busy() { return animating || queue.length > 0 },
    get wait() { return wait },
    imports: {
      blood_ui_capabilities: () => 0n, blood_ui_now_ns: now, blood_ui_open: () => 1n, blood_ui_adopt: h => h, blood_ui_set_visible: () => 1n,
      blood_ui_set_title: () => 1n, blood_ui_set_theme: () => 1n, blood_ui_set_logical_size() {}, blood_ui_wait() {},
      blood_ui_poll: poll, blood_ui_poll_live: poll,
      blood_ui_toggle_fullscreen: () => { document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen(); return 1n },
      blood_ui_window_state: () => document.fullscreenElement ? 2n : 0n,
      blood_ui_renderers: () => 0n, blood_ui_renderer: () => 0n, blood_ui_set_renderer: () => 1n,
      blood_ui_window_display(h, p) { const [w, t] = size(); floats(p, [0, 0, w, t, 0, 0, w, t, 0, 0, 0, 0, 0, 0, devicePixelRatio]); view().setUint32((p >>> 0) + 60, 0, true); return 1n },
      blood_ui_font: (h, face, p, n) => { draw.text.face(Number(face), words(p, n).split('/').pop().replace('.ttf', '')); return 1n },
      blood_ui_font_metrics: (h, pt, face, p, n) => { if (n < 4) return 0n; draw.text.scale(devicePixelRatio); floats(p, draw.text.metrics(Number(face), pt)); return 4n },
      blood_ui_measure_text: (h, p, n, pt, face) => { draw.text.scale(devicePixelRatio); return draw.text.measure(Number(face), pt, words(p, n)) },
      blood_ui_image: (h, id, p, n, w, t) => BigInt(draw.image(Number(id), new Uint8Array(memory().buffer, p >>> 0, n >>> 0), Number(w), Number(t))),
      blood_ui_image_release: (h, id) => { draw.release(Number(id)); return 1n },
      blood_ui_clipboard_read: (h, p, n) => fill(held.text, p, n),
      blood_ui_clipboard_write: (h, p, n) => { held.text = words(p, n); navigator.clipboard?.writeText(held.text).catch(() => {}); return 1n },
      blood_ui_drop_point: (h, p) => { floats(p, at); return over ? 1n : 0n },
      blood_ui_pinch(h, p) { if (!pinch) return 0n; floats(p, [Math.exp(Math.max(-1, Math.min(1, pinch))), ...at]); pinch = 0; return 1n },
      blood_ui_drop_read: (h, p, n) => { const size = fill(held.drop, p, n); if (n && size) held.drop = ''; return size },
      blood_ui_present_frame(h, ...a) {
        const lane = i => [a[i * 2] >>> 0, a[i * 2 + 1] >>> 0]
        animating = (a[16] & 1n) !== 0n
        const [w, t] = size()
        // 0 tells the app that nobody can see it.
        if (!w || !t || document.hidden) return 0n
        const took = draw.frame(memory().buffer, { quads: lane(0), tris: lane(1), runs: lane(3), text: lane(4), strokes: lane(5), images: lane(6), clips: lane(7) }, w, t, devicePixelRatio, () => {
          // The kit forgets a frame that wasn't taken, so ask it for a new one, as nako-native/ui/kit/ui/linux does.
          if (missed) { missed = false; push(EV.resize, 0, innerWidth * 16, innerHeight * 16) } else if (animating) wake()
        })
        if (!took) missed = true
        return 1n
      },
    },
  }
}
