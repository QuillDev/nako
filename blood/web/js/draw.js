// Draws a frame with WebGPU, in the order nako-blood-ui/kit/ui/linux/wgpu_linux.c does and with its shaders.
import { ATLAS, COLORS, createText, half } from './text.js'

const QUAD = 80, TRI = 64, RUN = 64, STROKE = 64, IMAGE = 64, CLIP = 32, GLYPH = 32, NO_CLIP = 0xffffffff
const linear = c => (c /= 255) <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4

export async function createDraw(canvas, shaders, lost) {
  const adapter = await navigator.gpu?.requestAdapter()
  if (!adapter) return null
  const device = await adapter.requestDevice()
  device.lost.then(lost)
  device.onuncapturederror = e => console.error(e.error.message)
  const context = canvas.getContext('webgpu'), format = navigator.gpu.getPreferredCanvasFormat(), view = `${format}-srgb`
  context.configure({ device, format, viewFormats: [view], alphaMode: 'opaque' })
  const module = device.createShaderModule({ code: shaders }), text = createText()
  const both = GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, seen = GPUShaderStage.FRAGMENT
  const store = binding => ({ binding, visibility: both, buffer: { type: 'read-only-storage' } })
  const frameLayout = device.createBindGroupLayout({ entries: [{ binding: 0, visibility: both, buffer: {} }, store(1), store(2), store(3), store(4), store(5), { binding: 6, visibility: seen, texture: {} }, { binding: 7, visibility: seen, sampler: {} }, store(8), { binding: 9, visibility: seen, texture: {} }] })
  const imageLayout = device.createBindGroupLayout({ entries: [{ binding: 0, visibility: seen, texture: {} }, { binding: 1, visibility: seen, sampler: {} }] })
  const pipe = (name, groups, src = 'one', fragment = `${name}_fs`) => {
    const blend = { srcFactor: src, dstFactor: 'one-minus-src-alpha' }
    return device.createRenderPipeline({ layout: device.createPipelineLayout({ bindGroupLayouts: groups }), vertex: { module, entryPoint: `${name}_vs` }, fragment: { module, entryPoint: fragment, targets: [{ format: view, blend: { color: blend, alpha: blend } }] } })
  }
  const pipes = { quad: pipe('quad', [frameLayout]), hole: pipe('quad', [frameLayout], 'zero', 'vibrancy_fs'), glyph: pipe('glyph', [frameLayout]), emoji: pipe('glyph', [frameLayout], 'one', 'emoji_fs'), tri: pipe('tri', [frameLayout]), stroke: pipe('stroke', [frameLayout]), image: pipe('image', [frameLayout, imageLayout]) }
  const atlas = device.createTexture({ size: [ATLAS, ATLAS], format: 'r8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
  const colors = device.createTexture({ size: [COLORS, COLORS], format: 'rgba8unorm-srgb', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
  const nearest = device.createSampler(), smooth = device.createSampler({ magFilter: 'linear', minFilter: 'linear' })
  const uniforms = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
  const buffers = {}, images = new Map()
  let group = null, nextImage = 1, count = 0, waiting = 0
  function upload(name, bytes) {
    if (!buffers[name] || buffers[name].size < bytes.byteLength) {
      buffers[name]?.destroy()
      buffers[name] = device.createBuffer({ size: Math.max(4096, Math.ceil(bytes.byteLength * 1.5 / 16) * 16), usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
      group = null
    }
    if (bytes.byteLength) device.queue.writeBuffer(buffers[name], 0, bytes)
  }
  // Sorts a lane by layer and band, and says where each one starts.
  function lane(mem, at, n, size, keyOf) {
    const keys = [], order = []
    let sorted = true
    for (let i = 0; i < n; i++) { const k = keyOf(at + i * size); if (k < 0) { sorted = false; continue } if (keys.length && k < keys[order[order.length - 1]]) sorted = false; keys[i] = k; order.push(i) }
    if (!sorted) order.sort((a, b) => keys[a] - keys[b] || a - b)
    const bytes = new Uint8Array(order.length * size), from = new Uint8Array(mem.buffer, at, n * size), parts = new Map()
    if (sorted) bytes.set(from)
    order.forEach((i, to) => { if (!sorted) bytes.set(from.subarray(i * size, (i + 1) * size), to * size); const p = parts.get(keys[i]); if (p) p[1]++; else parts.set(keys[i], [to, 1]) })
    return { bytes, parts, mem: new DataView(bytes.buffer) }
  }

  return {
    text,
    image(id, bytes, w, h) {
      if (!w || !h || w * h * 4 > bytes.length || Math.max(w, h) > device.limits.maxTextureDimension2D) return 0
      const texture = device.createTexture({ size: [w, h], format: 'rgba8unorm-srgb', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
      device.queue.writeTexture({ texture }, bytes, { bytesPerRow: w * 4 }, [w, h])
      id ||= nextImage++
      images.get(id)?.texture.destroy()
      images.set(id, { texture, group: device.createBindGroup({ layout: imageLayout, entries: [{ binding: 0, resource: texture.createView() }, { binding: 1, resource: smooth }] }) })
      return id
    },
    release(id) { images.get(id)?.texture.destroy(); images.delete(id) },

    /** Draws a frame, or returns false while the graphics are still busy with earlier ones. `done` runs when this one is finished. */
    frame(buffer, f, w, h, scale, done) {
      if (waiting > 1) return false
      const mem = new DataView(buffer), u = p => mem.getUint32(p, true)
      const inFrame = ix => ix === NO_CLIP || ix < f.clips[1]
      const flagged = o => p => { const v = u(p + o); return (v & 32) && v >>> 16 >= f.clips[1] ? -1 : (v & 4 ? 256 : 0) | (v >>> 8 & 255) }
      const meta = o => p => { const v = u(p + o); return inFrame(u(p + 48)) ? (v & 4 ? 256 : 0) | (v >>> 8 & 255) : -1 }
      const quads = lane(mem, f.quads[0], f.quads[1], QUAD, flagged(36)), pictures = lane(mem, f.images[0], f.images[1], IMAGE, flagged(60))
      const tris = lane(mem, f.tris[0], f.tris[1], TRI, meta(52)), strokes = lane(mem, f.strokes[0], f.strokes[1], STROKE, meta(56))
      const runs = []
      for (let i = 0; i < f.runs[1]; i++) { const p = f.runs[0] + i * RUN, a = mem.getUint8(p + 43); runs.push([(a & 128 ? 256 : 0) | ((a & 0x48) === 0x48 ? u(p + 20) & 255 : 0), p]) }
      runs.sort((a, b) => a[0] - b[0])
      text.scale(scale)
      let clips, words, letters, own, n
      // A full atlas starts over once, with only what this frame shows.
      for (let tries = 0; tries < 2; tries++) {
        if (text.full) text.forget()
        clips = Array.from(new Float32Array(buffer.slice(f.clips[0], f.clips[0] + f.clips[1] * CLIP))); letters = new Map(); own = []; n = 0; words = new DataView(new ArrayBuffer(4096 * GLYPH))
        for (const [key, p] of runs) {
          const first = n
          text.run(mem, p, f.text[0], f.text[1], clips, f.clips[1], (x, y, g, ink, clip) => {
            if ((n + 1) * GLYPH > words.byteLength) { const more = new Uint8Array(words.byteLength * 2); more.set(new Uint8Array(words.buffer)); words = new DataView(more.buffer) }
            own.push(g.own); const o = n++ * GLYPH
            words.setFloat32(o, x, true); words.setFloat32(o + 4, y, true)
            ink.forEach((v, i) => words.setUint16(o + 8 + i * 2, v, true));
            [g.w, g.h, g.x / g.side, g.y / g.side, g.w / g.side, g.h / g.side].forEach((v, i) => words.setUint16(o + 16 + i * 2, half(v), true))
            words.setUint32(o + 28, clip, true)
          })
          const had = letters.get(key)
          if (n > first) { if (had) had[1] = n - had[0]; else letters.set(key, [first, n - first]) }
        }
        if (!text.full) break
      }
      for (const [texture, { side, depth, pixels, dirty }] of [[atlas, text.inks], [colors, text.colors]]) {
        const [from, to] = dirty.splice(0, 2, side, 0)
        if (to > from) device.queue.writeTexture({ texture, origin: [0, from] }, pixels, { offset: from * side * depth, bytesPerRow: side * depth }, [side, to - from])
      }
      upload('quads', quads.bytes); upload('glyphs', new Uint8Array(words.buffer, 0, n * GLYPH)); upload('clips', new Float32Array(clips)); upload('strokes', strokes.bytes); upload('images', pictures.bytes); upload('tris', tris.bytes)
      const about = new DataView(new ArrayBuffer(16))
      about.setFloat32(0, w, true); about.setFloat32(4, h, true); about.setFloat32(8, scale, true); about.setUint32(12, count++, true)
      device.queue.writeBuffer(uniforms, 0, about)
      group ??= device.createBindGroup({ layout: frameLayout, entries: [uniforms, buffers.quads, buffers.glyphs, buffers.clips, buffers.strokes, buffers.images].map((b, binding) => ({ binding, resource: { buffer: b } })).concat({ binding: 6, resource: atlas.createView() }, { binding: 7, resource: nearest }, { binding: 8, resource: { buffer: buffers.tris } }, { binding: 9, resource: colors.createView() }) })
      const encoder = device.createCommandEncoder(), back = linear(22)
      const pass = encoder.beginRenderPass({ colorAttachments: [{ view: context.getCurrentTexture().createView({ format: view }), loadOp: 'clear', storeOp: 'store', clearValue: [back, back, linear(24), 1] }] })
      pass.setBindGroup(0, group)
      const plain = (name, part, corners = 6) => { if (part) { pass.setPipeline(pipes[name]); pass.draw(corners, part[1], 0, part[0]) } }
      // Draws neighbours that `same` puts together in one go.
      const grouped = (part, same, go) => { if (!part) return; const end = part[0] + part[1]; for (let i = part[0], j; i < end; i = j) { const k = same(i); for (j = i + 1; j < end && same(j) === k; j++); go(k, i, j - i) } }
      for (const key of [...new Set([quads, tris, pictures, strokes, { parts: letters }].flatMap(l => [...l.parts.keys()]))].sort((a, b) => a - b)) {
        grouped(quads.parts.get(key), i => quads.mem.getUint32(i * QUAD + 32, true) === 1, (hole, i, many) => plain(hole ? 'hole' : 'quad', [i, many]))
        plain('tri', tris.parts.get(key), 3)
        grouped(pictures.parts.get(key), i => pictures.mem.getUint32(i * IMAGE + 56, true), (id, i, many) => { const im = images.get(id); if (im) { pass.setBindGroup(1, im.group); plain('image', [i, many]) } })
        plain('stroke', strokes.parts.get(key))
        grouped(letters.get(key), i => own[i] === true, (emoji, i, many) => plain(emoji ? 'emoji' : 'glyph', [i, many]))
      }
      pass.end()
      device.queue.submit([encoder.finish()])
      waiting++
      const end = () => { waiting--; done() }
      device.queue.onSubmittedWorkDone().then(end, end)
      return true
    },
  }
}
