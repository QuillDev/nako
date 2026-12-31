// Starts the app and carries what it asks for: requests, the live connection, files and what it keeps between visits.
import { settle } from './auth.js'
import { createWindow } from './native.js'
import { canWatch, createScreen } from './screen.js'
import { createSound } from './sound.js'

const FONTS = ['InstrumentSerif-normal', 'InstrumentSerif-italic', 'Inter-Regular', 'Inter-Medium', 'Inter-SemiBold', 'Inter-Oblique', 'Inter-SemiBoldOblique'], ASSETS = ['nako.png', 'antigravity.png'], KEEP = 'nako-blood:'
const canvas = document.querySelector('canvas'), typed = document.querySelector('textarea'), note = document.querySelector('body > p')
const encoder = new TextEncoder(), decoder = new TextDecoder()
const say = text => { note.textContent = text; note.hidden = false; canvas.hidden = true }
const load = async path => { const r = await fetch(path); if (!r.ok) throw Error(`${path}: ${r.status}`); return r }

let host, wasm, app = 0n, over = false, socket = null, watching = '', leaving = false
const toolDots = []
const assets = new Map(), files = new Map(), jobs = new Map()
let job = null, reply = new Uint8Array(0), fileCount = 0

const bytes = (p, n) => new Uint8Array(wasm.memory.buffer, p >>> 0, n >>> 0), words = (p, n) => decoder.decode(bytes(p, n))
/** Gives the size of `data`, and copies it when there is room. */
const hand = (data, p, n) => { if (!data) return -1; if (n >>> 0 >= data.length) bytes(p, data.length).set(data); return data.length }
function pass(data, go) {
  const length = data.length || 1, p = wasm.blood_alloc(length, 16) >>> 0
  bytes(p, data.length).set(data)
  const result = go(p, data.length)
  // A trapped export retires the instance. Free only after a successful return.
  if (!host.signal.aborted) wasm.blood_free(p, length)
  return result
}
function guard(go) {
  if (over || host.signal.aborted) return
  try { return go() } catch (e) {
    over = true; host.stop(); console.error(e)
    const at = wasm.__blood_last_trap_ptr() >>> 0, v = new DataView(wasm.memory.buffer), n = v.getUint32(at + 12, true)
    if (at && n) console.error('stopped in', words(v.getUint32(at + 8, true), n), v.getUint32(at, true), v.getUint32(at + 4, true))
    say('Nako stopped working. Reload to start again.')
  }
}

/** The files a person chose, under made-up paths the app can name. */
async function addFiles(chosen) {
  return chosen.map(f => { const path = `/chosen/${++fileCount}/${f.name.replace(/[\n\r/]/g, ' ')}`; files.set(path, f); return path })
}

/**
 * An ask runs from its start each time one more of its replies is here. `replies` holds them in the order they were asked for,
 * so a request is made once however often the ask runs.
 */
function step(start) {
  if (!job || job.waiting) return null
  const ix = job.at++, mine = job
  if (ix < mine.replies.length) return mine.replies[ix]
  mine.waiting = true
  start().catch(() => ({ status: -1, body: new Uint8Array(0) })).then(got => { mine.replies.push(got); guard(() => wasm.nako_web_ready(app, mine.id)); wake() })
  return null
}

const js = {
  // An ask that runs again sees the time it first ran at, so it asks for the same things.
  nako_web_now: () => job?.now ?? performance.now(), nako_web_wall: () => Date.now(),
  nako_web_zone: ms => -new Date(ms).getTimezoneOffset() * 60,
  nako_web_begin(id) { job = jobs.get(id) ?? { id, replies: [], now: performance.now() }; job.at = 0; job.waiting = false; jobs.set(id, job) },
  nako_web_end() { const again = job.waiting; if (!again) jobs.delete(job.id); job = null; return again ? 1 : 0 },
  nako_web_send(mp, mn, up, un, kp, kn, bp, bn) {
    const method = words(mp, mn), url = words(up, un), kind = words(kp, kn), body = method !== 'POST' ? undefined : bytes(bp, bn).slice()
    if (!url.startsWith(`${location.origin}/`)) return -1
    const got = step(async () => {
      const r = await fetch(url, { method, body, headers: kind ? { 'Content-Type': kind } : {}, redirect: 'error', cache: 'no-store' })
      // A HEAD reply has no body, so its length stands in for one.
      return { status: r.status, body: method === 'HEAD' ? encoder.encode(r.headers.get('Content-Length') ?? '') : new Uint8Array(await r.arrayBuffer()) }
    })
    if (!got) return 0
    reply = got.body
    return got.status
  },
  nako_web_reply: (p, n) => hand(reply, p, n),
  nako_web_kept: (p, n, out, room) => { const text = localStorage.getItem(KEEP + words(p, n)); return hand(text === null ? null : encoder.encode(text), out, room) },
  nako_web_keep: (p, n, bp, bn) => { try { localStorage.setItem(KEEP + words(p, n), words(bp, bn)); return 1 } catch { return 0 } },
  nako_web_asset: (p, n, out, room) => hand(assets.get(words(p, n)), out, room),
  nako_web_size: (p, n) => files.get(words(p, n))?.size ?? -1,
  nako_web_file(p, n, out, room) {
    const file = files.get(words(p, n))
    const got = step(async () => ({ body: new Uint8Array(await file.arrayBuffer()) }))
    return hand(got?.body, out, room)
  },
  // One step per file, not per piece: replay keeps only the small ticket, and never copies a large file into Wasm.
  nako_web_upload(p, n, piece) {
    const file = files.get(words(p, n))
    const got = step(async () => {
      let id = '', result
      for (let at = 0; at < file.size; at += piece) {
        const url = '/api/upload?' + new URLSearchParams({ size: file.size, at, id })
        const send = () => fetch(url, { method: 'POST', body: file.slice(at, at + piece), redirect: 'error', cache: 'no-store' })
        let r = await send().catch(() => null)
        if (!r || r.status >= 500) r = await send()
        result = { status: r.status, body: new Uint8Array(await r.arrayBuffer()) }
        if (!r.ok) break
        const next = decoder.decode(result.body)
        if (!next || (id && next !== id)) throw Error('Upload failed')
        id = next
      }
      return result
    })
    if (!got) return 0
    reply = got.body
    return got.status
  },
  nako_web_pick(picture, out, room) {
    if (room) return hand(reply, out, room)
    const got = step(() => new Promise(done => {
      const input = Object.assign(document.createElement('input'), { type: 'file', multiple: !picture, accept: picture ? 'image/png,image/jpeg,image/gif,image/webp' : '' })
      const end = async () => done({ body: encoder.encode((await addFiles([...input.files])).join('\n')) })
      input.onchange = end; input.oncancel = end; input.click()
    }))
    if (!got) return -1
    reply = got.body
    return reply.length
  },
  nako_web_direct_touch(on) { host.held.directTouch = !!on },
  nako_web_grip(top, bottom) { host.held.grip = [top, bottom] },
  nako_web_tool_dot(index, x, y, size, color) {
    let dot = toolDots[index]
    if (!dot) {
      dot = document.createElement('span')
      dot.className = 'tool-dot'
      dot.setAttribute('aria-hidden', 'true')
      dot.style.background = `#${color.toString(16).padStart(6, '0')}`
      document.body.append(dot)
      toolDots.push(dot)
    }
    Object.assign(dot.style, { left: `${x}px`, top: `${y}px`, width: `${size}px`, height: `${size}px` })
  },
  nako_web_tool_dots_done(count) { while (toolDots.length > count) toolDots.pop().remove() },
  nako_web_typing(on) {
    typed.inputMode = on ? 'text' : 'none'
    if (on) typed.focus({ preventScroll: true })
    else if (document.activeElement === typed) typed.blur()
  },
  nako_web_pasted: (out, room) => hand(encoder.encode(host.held.files.join('\n')), out, room),
  nako_web_download(p, n, np, nn) { Object.assign(document.createElement('a'), { href: words(p, n), download: words(np, nn) }).click() },
  nako_web_link(p, n) {
    const url = words(p, n), chosen = /\.pdf$/i.test(url) && files.get(url)
    if (!chosen && !/^https?:\/\//.test(url)) return 0
    const href = chosen ? URL.createObjectURL(new Blob([chosen], { type: 'application/pdf' })) : url
    Object.assign(document.createElement('a'), { href, target: '_blank', rel: 'noopener noreferrer' }).click()
    if (chosen) setTimeout(() => URL.revokeObjectURL(href), 60_000)
    return 1
  },
  nako_web_watch(p, n) { watching = words(p, n); if (socket?.readyState === 1) socket.send(watching) },
  nako_web_sign_in() { location.assign('/') },
  nako_web_page(p, n, top) {
    document.querySelector('iframe, #animation')?.remove()
    const url = words(p, n)
    if (!url.startsWith(`${location.origin}/api/file?`)) return
    const path = new URL(url).searchParams.get('path') ?? ''
    if (/\.gif$/i.test(path)) {
      const image = new Image()
      image.id = 'animation'; image.alt = 'GIF preview'; image.src = url
      image.style.top = `${top}px`; image.style.height = `calc(100% - ${top}px)`
      document.body.append(image)
      return
    }
    const frame = document.createElement('iframe'), pdf = /\.pdf$/i.test(path)
    if (pdf && !navigator.pdfViewerEnabled) return
    // The file's own scripts run, but never as this site: no cookies, storage or requests with the login.
    // Chrome's PDF viewer won't start in such a frame. It runs a PDF's scripts apart from the page, with no document, cookies or requests.
    if (!pdf) frame.setAttribute('sandbox', 'allow-scripts')
    frame.referrerPolicy = 'no-referrer'; frame.title = pdf ? 'PDF preview' : 'HTML preview'
    frame.style.top = `${top}px`; frame.style.height = `calc(100% - ${top}px)`; frame.src = url
    document.body.append(frame)
  },
  nako_web_signed_out() { host.clearImages(); leaving = true; socket?.close(); sound.close(); sound.record(false); sound.call(0, false); screen.open('', '', false) },
  nako_web_alert(sp, sn, tp, tn, bp, bn) {
    const session = words(sp, sn), title = words(tp, tn), body = words(bp, bn)
    const show = async () => {
      // Some browsers only let a click ask. There, turning the alerts switch on does.
      if (!window.Notification || (Notification.permission === 'default' ? await Notification.requestPermission() : Notification.permission) !== 'granted') return
      const note = new Notification(title, { body, icon: 'nako.png', tag: session })
      note.onclick = () => {
        window.focus(); note.close()
        guard(() => pass(encoder.encode(session), (p, n) => wasm.nako_web_alerted(app, p, n)))
        wake()
      }
    }
    // Chrome on Android only shows notifications from a service worker, and throws here.
    show().catch(() => {})
  },
  nako_web_ask_alerts() { if (window.Notification?.permission === 'default') Notification.requestPermission().catch(() => {}) },
  nako_web_play_open: (id, p, n, video) => sound.open(id, words(p, n), video === 1), nako_web_play_close: () => sound.close(), nako_web_play: on => sound.play(on === 1),
  nako_web_play_seek: at => sound.seek(at), nako_web_play_rate: rate => sound.rate(rate), nako_web_play_loud: (at, muted) => sound.loud(at, muted === 1),
  nako_web_record(on) { sound.record(on === 1) },
  nako_web_can_watch: () => canWatch() ? 1 : 0, nako_web_screen_open: (up, un, tp, tn, jpeg) => screen.open(words(up, un), words(tp, tn), jpeg === 1),
  nako_web_call: (id, on) => sound.call(id, on === 1), nako_web_call_play: (p, n) => sound.call_play(bytes(p, n).slice()),
}

const sound = createSound(
  (...now) => { guard(() => wasm.nako_web_playing(app, ...now)); wake() },
  (id, w, h, rgba) => { guard(() => pass(rgba, (p, n) => wasm.nako_web_film(app, id, w, h, p, n))); wake() },
  pcm => { guard(() => pass(pcm, (p, n) => wasm.nako_web_sound(app, p, n))); wake() },
  (id, pcm) => { guard(() => pass(pcm, (p, n) => wasm.nako_web_call_sound(app, id, p, n))); wake() })

const screen = createScreen(
  (w, h, rgba) => { guard(() => pass(rgba, (p, n) => wasm.nako_web_screen(app, w, h, p, n))); wake() },
  bad => { guard(() => wasm.nako_web_screen_lost(app, bad ? 1 : 0)); wake() })

function connect() {
  if (leaving || over) return
  let was = false
  const s = socket = new WebSocket(`${location.origin.replace(/^http/, 'ws')}/ws`)
  s.onopen = () => { if (leaving) return; was = true; guard(() => wasm.nako_web_linked(app, 1)); if (watching) s.send(watching); wake() }
  s.onmessage = e => { if (!leaving && typeof e.data === 'string') { guard(() => pass(encoder.encode(e.data), (p, n) => wasm.nako_web_heard(app, p, n))); wake() } }
  s.onclose = () => { if (leaving) return; guard(() => wasm.nako_web_linked(app, 0)); wake(); setTimeout(connect, was ? 1000 : 2000) }
}

/** Pastes through the browser's own prompt, for a phone with no paste key. */
async function pasteHeld(field) {
  const data = new DataTransfer()
  for (const item of await navigator.clipboard.read()) for (const type of item.types) {
    const blob = await item.getType(type)
    if (type === 'text/plain') data.setData(type, await blob.text())
    else if (type.startsWith('image/')) data.items.add(new File([blob], `pasted.${type.slice(6)}`, { type }))
  }
  field.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }))
}

/** A phone opens its keyboard only for a focus made during a tap, even when the box has the cursor already. */
function watchTouch() {
  let from = null
  canvas.addEventListener('touchstart', e => { const t = e.touches[0]; from = e.touches.length === 1 ? { x: t.clientX, y: t.clientY, at: e.timeStamp } : null }, { passive: true })
  canvas.addEventListener('touchend', e => {
    const t = e.changedTouches[0], field = document.activeElement
    if (!from || Math.hypot(t.clientX - from.x, t.clientY - from.y) >= 8 || !field.matches('textarea, input')) return
    field.focus({ preventScroll: true })
    if (e.timeStamp - from.at >= 500) pasteHeld(field).catch(() => {})
  })
}

function wake() { host?.wake() }

/** Opens what the address names, then clears it so the same link works again. */
function follow() {
  if (!location.hash.startsWith('#/')) return
  guard(() => pass(encoder.encode(location.hash), (p, n) => wasm.nako_web_follow(app, p, n)))
  history.replaceState(null, '', location.pathname + location.search)
  wake()
}

async function start() {
  await settle()
  const ready = Promise.all([
    ...FONTS.map(async name => document.fonts.add(await new FontFace(name, `url(fonts/${name}.ttf)`).load())),
    ...ASSETS.map(async name => assets.set(name, new Uint8Array(await (await load(name)).arrayBuffer())))])
  host = await createWindow({
    file: 'nako.wasm', canvas, typed, imports: js, addFiles, ready,
    onError(error) { over = true; say(error.message) },
  })
  wasm = host.wasm
  app = guard(() => pass(encoder.encode(location.origin), (p, n) => wasm.nako_web_open(p, n))) ?? 0n
  if (!app) { host.stop(); return }
  watchTouch()
  const light = matchMedia('(prefers-color-scheme: light)'), tell = () => { guard(() => wasm.nako_web_light(app, light.matches ? 1 : 0)); wake() }
  light.addEventListener('change', tell); tell()
  // Someone may have signed in on the Portal's own page, in this tab or another.
  const back = async () => { if (leaving && !document.hidden && (await fetch('/api/me', { cache: 'no-store' }).then(r => r.json()).catch(() => null))?.signed_in) location.reload() }
  addEventListener('focus', back); addEventListener('visibilitychange', back)
  addEventListener('pageshow', e => { if (e.persisted) location.reload() })
  connect()
  let first = true
  host.run(() => {
    const on = guard(() => wasm.nako_web_turn(app))
    // The first turn drops any news from before it.
    if (first) { first = false; follow(); addEventListener('hashchange', follow) }
    if (on === 0) { over = true; say('Nako is closed. Reload to open it again.') }
    return on
  })
}
start().catch(e => {
  host?.stop(); console.error(e)
  say('Nako could not start. Reload to try again.')
})
