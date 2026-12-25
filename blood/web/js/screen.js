// Plays a desktop's video: records of a 4-byte length and a frame, H.264 for hosted desktops and JPEG for personal ones.
export const canWatch = () => typeof VideoDecoder === 'function'

/** Where each NAL unit of an Annex B frame starts. */
function* units(frame) {
  for (let i = 0; i + 3 < frame.length; i++) if (!frame[i] && !frame[i + 1] && frame[i + 2] === 1) { yield i + 3; i += 3 }
}

/** `show` gets the newest picture, once a frame. `lost` hears when the video ends, and whether it couldn't be played. */
export function createScreen(show, lost) {
  let now = null
  const canvas = new OffscreenCanvas(1, 1), ctx = canvas.getContext('2d', { willReadFrequently: true })
  function close() { const old = now; now = null; old?.stop.abort(); old?.latest?.close(); if (old?.decoder && old.decoder.state !== 'closed') old.decoder.close() }
  function take(mine, picture) {
    if (now !== mine) return picture.close()
    const waiting = !!mine.latest
    mine.latest?.close(); mine.latest = picture
    if (!waiting) requestAnimationFrame(() => {
      if (now !== mine) return
      const p = mine.latest, w = p.displayWidth ?? p.width, h = p.displayHeight ?? p.height
      mine.latest = null
      if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h }
      ctx.drawImage(p, 0, 0, w, h); p.close()
      show(w, h, new Uint8Array(ctx.getImageData(0, 0, w, h).data.buffer))
    })
  }
  const end = (mine, bad) => { if (now === mine) { close(); lost(bad) } }
  function decode(mine, frame) {
    let key = false, codec = ''
    for (const at of units(frame)) {
      const kind = frame[at] & 31
      if (kind === 5) key = true
      if (kind === 7) codec = 'avc1.' + [1, 2, 3].map(i => frame[at + i].toString(16).padStart(2, '0')).join('')
    }
    if (codec && codec !== mine.codec) {
      mine.decoder ??= new VideoDecoder({ output: f => take(mine, f), error: () => end(mine, true) })
      mine.decoder.configure({ codec, optimizeForLatency: true }); mine.codec = codec; mine.keyed = false
    }
    if (!mine.decoder || !(mine.keyed ||= key)) return
    mine.decoder.decode(new EncodedVideoChunk({ type: key ? 'key' : 'delta', timestamp: mine.count++ * 16667, data: frame }))
  }
  async function play(mine, url, ticket, jpeg) {
    const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ticket }), signal: mine.stop.signal, redirect: 'error', cache: 'no-store' })
    if (!r.ok) return end(mine, false)
    const reader = r.body.getReader(), most = (jpeg ? 3 : 4) * 1024 * 1024
    let held = new Uint8Array(0)
    for (;;) {
      const { value, done } = await reader.read()
      if (done || now !== mine) return end(mine, false)
      const all = new Uint8Array(held.length + value.length)
      all.set(held); all.set(value, held.length)
      let at = 0, last = null
      while (all.length - at >= 4) {
        const size = new DataView(all.buffer, at).getUint32(0, true)
        if (!size || size > most) return end(mine, true)
        if (all.length - at < size + 4) break
        const frame = all.subarray(at + 4, at + 4 + size)
        at += size + 4
        if (jpeg) last = frame; else try { decode(mine, frame) } catch { return end(mine, true) }
      }
      held = all.slice(at)
      // Each JPEG stands alone, so only the newest is worth decoding.
      if (last) { let p; try { p = await createImageBitmap(new Blob([last], { type: 'image/jpeg' })) } catch { return end(mine, true) } take(mine, p) }
    }
  }
  return {
    open(url, ticket, jpeg) {
      close()
      if (!ticket) return
      const mine = now = { stop: new AbortController(), count: 0, codec: '', keyed: false, decoder: null, latest: null }
      play(mine, url, ticket, jpeg).catch(() => end(mine, false))
    },
  }
}
