// Text for the window: measures runs, and draws their glyphs into one atlas the way nako-native/ui/kit/ui/linux/text_linux.c lays them out.
export const ATLAS = 2048, COLORS = 1024
const EMOJI = /\p{Extended_Pictographic}|\p{Regional_Indicator}|\u20e3/u
const MONO = 'ui-monospace, "DejaVu Sans Mono", Menlo, Consolas, monospace'
const REST = 'system-ui, sans-serif'
const NAMES = { 0: ['Inter-Regular'], 1: ['Inter-Medium'], 2: ['Inter-SemiBold'], 3: ['Inter-SemiBold'], 4: [], 5: ['Inter-Regular'], 6: [] }

const f32 = new Float32Array(1), u32 = new Uint32Array(f32.buffer)
export function half(x) {
  f32[0] = x
  const b = u32[0], sign = (b >>> 16) & 0x8000, e = ((b >>> 23) & 255) - 112, m = b & 0x7fffff
  if (e <= 0) return e < -10 ? sign : sign | (((m | 0x800000) >> (1 - e)) + 0x1000 >> 13)
  return e >= 31 ? sign | 0x7c00 : sign + (e << 10) + (m + 0x1000 >> 13)
}
const linear = c => (c /= 255) <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4

export function createText() {
  const canvas = new OffscreenCanvas(256, 256), ctx = canvas.getContext('2d', { willReadFrequently: true })
  const segments = new Intl.Segmenter(undefined, { granularity: 'grapheme' }), decoder = new TextDecoder()
  const faces = new Map(Object.entries(NAMES).map(([k, v]) => [+k, v[0]]))
  // Glyphs that are one ink keep only how much of each pixel they cover. Emoji keep their colors, in a sheet of their own.
  const sheet = (side, depth) => ({ side, depth, pixels: new Uint8Array(side * side * depth), x: 1, y: 1, row: 0, dirty: [side, 0] })
  const inks = sheet(ATLAS, 1), colors = sheet(COLORS, 4)
  let glyphs = new Map(), widths = new Map(), shapes = new Map(), metrics = new Map(), scale = 1
  let full = false

  const use = (face, px) => {
    const name = faces.get(face)
    ctx.font = `${px}px ${name ? `"${name}", ${REST}` : face === 4 || face === 6 ? MONO : `"Inter-Regular", ${REST}`}`
    ctx.textRendering = 'geometricPrecision'
  }
  // Runs arrive with their size in sixteenths of a point, so measuring rounds to those first. Otherwise a run can be drawn wider than its box.
  const sized = pt => Math.max(24, Math.round(Math.max(Math.round(pt * 16) / 16, 6) * scale * 4)) / 4
  function wide(face, px, text) {
    const key = `${face} ${px} ${text}`
    let w = widths.get(key)
    if (w === undefined) {
      if (widths.size > 60000) widths.clear()
      use(face, px); widths.set(key, w = ctx.measureText(text).width)
    }
    return w
  }
  // Each cluster and how far the next one is from it, kerning included.
  function shape(face, px, text) {
    const key = `${face} ${px} ${text}`
    let out = shapes.get(key)
    if (out) return out
    const parts = /^[\x20-\x7e]*$/.test(text) ? [...text] : [...segments.segment(text)].map(s => s.segment)
    let sum = 0
    out = { parts, steps: parts.map((c, i) => { const w = i + 1 < parts.length ? wide(face, px, c + parts[i + 1]) - wide(face, px, parts[i + 1]) : wide(face, px, c); sum += w; return w }) }
    out.width = sum
    if (shapes.size > 8000) shapes.clear()
    shapes.set(key, out)
    return out
  }
  function lines(face, px) {
    let m = metrics.get(face)
    if (!m) {
      use(face, 1000)
      const box = ctx.measureText('H')
      metrics.set(face, m = [box.fontBoundingBoxAscent / 1000, box.fontBoundingBoxDescent / 1000, box.actualBoundingBoxAscent / 1000])
    }
    // FreeType rounds a face's height out to whole pixels.
    return { up: Math.ceil(m[0] * px - 0.01), down: Math.ceil(m[1] * px - 0.01), cap: m[2] * px }
  }
  function raster(face, px, part, bin) {
    const key = `${face} ${px} ${bin} ${part}`
    let g = glyphs.get(key)
    if (g) return g
    use(face, px)
    const m = ctx.measureText(part)
    const left = Math.floor(-m.actualBoundingBoxLeft) - 1, top = Math.ceil(m.actualBoundingBoxAscent) + 1
    const w = Math.min(256, Math.ceil(m.actualBoundingBoxRight) + 2 - left), h = Math.min(256, Math.ceil(m.actualBoundingBoxDescent) + 1 + top)
    g = { w: 0, h: 0 }
    if (part.trim() && w > 0 && h > 0) {
      ctx.clearRect(0, 0, w, h)
      ctx.fillStyle = '#fff'
      ctx.fillText(part, bin / 4 - left, top)
      const rgba = ctx.getImageData(0, 0, w, h).data
      let own = false
      // An emoji looks the same whatever the ink.
      if (EMOJI.test(part)) {
        ctx.clearRect(0, 0, w, h)
        ctx.fillStyle = '#000'
        ctx.fillText(part, bin / 4 - left, top)
        const black = ctx.getImageData(0, 0, w, h).data
        own = rgba.some(Boolean) && rgba.every((v, i) => v === black[i])
      }
      const s = own ? colors : inks
      if (s.x + w + 1 >= s.side) { s.x = 1; s.y += s.row + 1; s.row = 0 }
      if (s.y + h + 1 >= s.side) { full = true; return g }
      for (let r = 0; r < h; r++) {
        const to = (s.y + r) * s.side + s.x
        if (own) s.pixels.set(rgba.subarray(r * w * 4, (r + 1) * w * 4), to * 4)
        else for (let c = 0; c < w; c++) s.pixels[to + c] = rgba[(r * w + c) * 4 + 3]
      }
      g = { x: s.x, y: s.y, w, h, left, top, own, side: s.side }
      s.x += w + 1; s.row = Math.max(s.row, h)
      s.dirty = [Math.min(s.dirty[0], g.y), Math.max(s.dirty[1], g.y + h)]
    }
    glyphs.set(key, g)
    return g
  }
  function forget() { glyphs = new Map(); full = false; for (const s of [inks, colors]) { s.pixels.fill(0); s.x = s.y = 1; s.row = 0; s.dirty = [0, s.side] } }

  return {
    inks, colors,
    scale(to) { if (to !== scale) { scale = to; shapes.clear(); widths.clear(); forget() } },
    face(slot, file) { faces.set(slot, file); metrics.delete(slot); shapes.clear(); widths.clear(); forget() },
    measure(face, pt, text) { return pt > 0 ? shape(face, sized(pt), text).width / scale : 0 },
    metrics(face, pt) { const m = lines(face, sized(pt)); return [m.up / scale, m.down / scale, 0, m.cap / scale] },
    get full() { return full },
    forget,

    // Writes the glyphs of `run` through `out`, clipped to a new slot in `clips`.
    run(mem, at, text, textLen, clips, frameClips, out) {
      const f = o => mem.getFloat32(at + o, true)
      const off = mem.getUint32(at + 32, true), len = mem.getUint32(at + 36, true), milli = mem.getUint16(at + 40, true)
      const face = mem.getUint8(at + 42), align = mem.getUint8(at + 43), alpha = mem.getUint8(at + 47) / 255
      const [bx, by, bw, bh] = [f(0), f(4), f(8), f(12)]
      if (!milli || !len || off + len > textLen || !(bw > 1) || !(bh > 1) || !alpha) return
      const sx = f(48) || 0, sy = f(52) || 0, loose = Math.min(1, Math.max(0, f(56) || 0)), fade = f(60)
      let area = [bx + sx, by + sy, bw, bh], cut = null
      if (align & 0x40) {
        const ix = mem.getUint32(at + 16, true)
        if (!((align & 8) && ix === 0xffffffff)) { if (ix >= frameClips) return; cut = clips.slice(ix * 8, ix * 8 + 8) }
      } else cut = [f(16), f(20), f(24), f(28), 0, 0, 0, 0]
      if (cut && !(cut[0] || cut[1] || cut[2] || cut[3])) cut = null
      const meet = (a, b) => { const l = Math.max(a[0], b[0]), t = Math.max(a[1], b[1]); return [l, t, Math.max(0, Math.min(a[0] + a[2], b[0] + b[2]) - l), Math.max(0, Math.min(a[1] + a[3], b[1] + b[3]) - t)] }
      if (cut) area = meet(area, cut)
      if (!(area[2] > 0.5) || !(area[3] > 0.5)) return
      let clip = clips.length / 8
      if (cut && fade > 0) { clip |= (Math.round(Math.min(255, fade) * 64) & 0x3fff) << 16; area[1] = cut[1]; area[3] = cut[3] }
      // Only corners the box still reaches stay round.
      const r = cut ? cut.slice(4) : [0, 0, 0, 0]
      if (cut && r.some(Boolean)) {
        const l = area[0] <= cut[0], t = area[1] <= cut[1], rt = area[0] + area[2] >= cut[0] + cut[2], b = area[1] + area[3] >= cut[1] + cut[3]
        if (!(l && t)) r[0] = 0; if (!(rt && t)) r[1] = 0; if (!(rt && b)) r[2] = 0; if (!(l && b)) r[3] = 0
      }
      clips.push(...area, ...r)
      clip = (clip | (align & 0x10 ? 1 : align & 0x20 ? 2 : 0) << 30) >>> 0
      const ink = [0, 1, 2].map(i => half(linear(mem.getUint8(at + 44 + i)) * alpha)); ink.push(half(alpha))
      const said = decoder.decode(new Uint8Array(mem.buffer, text + off, len)), pt = milli / 16, px = sized(pt), m = lines(face, px)
      const put = (part, gx, base) => {
        const fl = Math.floor(gx), bin = Math.floor((gx - fl) * 4) & 3, g = raster(face, px, part, bin)
        if (!g.w) return
        const snap = Math.round(base)
        out(fl + g.left + sx * scale + loose * (gx - fl - bin / 4), snap - g.top + sy * scale + loose * (base - snap), g, ink, clip)
      }
      const range = (s, i, end, pen, base) => { for (; i < end; i++) { put(s.parts[i], pen, base); pen += s.steps[i] } return pen }
      const left = bx * scale, room = bw * scale
      if ((align & 4) || bh <= pt * 2.2) {
        const s = shape(face, px, said)
        let keep = s.parts.length, w = s.width, more = false
        if (w > (bw + 1) * scale && bw > 20) {
          const dots = wide(face, px, '…')
          for (w = 0, keep = 0; keep < s.parts.length && w + s.steps[keep] <= room - dots; keep++) w += s.steps[keep]
          w += dots; more = true
        }
        const from = left + (w < room ? (align & 3) === 1 ? (room - w) / 2 : (align & 3) === 2 ? room - w : 0 : 0)
        const base = by * scale + (align & 4 && m.cap ? (bh * scale + m.cap) / 2 : (bh * scale + m.up - m.down) / 2)
        const pen = range(s, 0, keep, from, base)
        if (more) put('…', pen, base)
        return
      }
      const pitch = m.up + m.down
      let base = by * scale + m.up
      for (const line of said.split('\n')) {
        const s = shape(face, px, line)
        let start = 0
        do {
          if (base + m.down > (by + bh) * scale + 0.5) return
          let w = 0, i = start, gap = -1
          for (; i < s.parts.length && !(w + s.steps[i] > room && i > start); i++) { if (s.parts[i] === ' ') gap = i; w += s.steps[i] }
          let end = i, next = i
          if (i < s.parts.length && gap > start) { end = gap; next = gap + 1 }
          range(s, start, end, left, base)
          base += pitch; start = next
        } while (start < s.parts.length)
      }
    },
  }
}
