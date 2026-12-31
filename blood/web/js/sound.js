/** Passes on the microphone until stopped. Nothing at all means it couldn't be opened, or went away. */
function listen(rate, hear) {
  let stream, audio, over = false
  const stop = () => { over = true; stream?.getTracks().forEach(t => t.stop()); if (audio?.state !== 'closed') audio?.close() }
  const lost = () => { if (!over) { stop(); hear(new Uint8Array(0)) } }
  const open = async () => {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } })
    // It was stopped while the browser asked for permission.
    if (over) return stop()
    audio = new AudioContext({ sampleRate: rate })
    await audio.audioWorklet.addModule('mic.js')
    if (over) return
    const node = new AudioWorkletNode(audio, 'mic', { numberOfOutputs: 0 })
    node.port.onmessage = e => { if (!over) hear(new Uint8Array(e.data.buffer)) }
    audio.createMediaStreamSource(stream).connect(node)
    stream.getTracks()[0].onended = lost
  }
  open().catch(lost)
  return { stop }
}

// Plays one sound or video at a time, and records the microphone. `tell` and `film` report on the player, `hear` on dictation and `heard` on a call.
export function createSound(tell, film, hear, heard) {
  let el = null, id = 0, timer = 0, loud = 1, muted = false, rate = 1, mic = null, call = null
  const canvas = new OffscreenCanvas(1, 1), ctx = canvas.getContext('2d', { willReadFrequently: true })
  // 0 loading, 1 paused, 2 playing, 3 ended, 4 failed.
  const state = () => el.error ? 4 : el.ended ? 3 : el.seeking || el.readyState < (el.paused ? 2 : 3) ? 0 : el.paused ? 1 : 2
  const report = () => { if (el) tell(id, state(), el.currentTime, Number.isFinite(el.duration) ? el.duration : -1) }
  function draw() {
    if (!el?.videoWidth) return
    const fit = Math.min(1, 1600 / Math.max(el.videoWidth, el.videoHeight)), w = Math.round(el.videoWidth * fit), h = Math.round(el.videoHeight * fit)
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h }
    ctx.drawImage(el, 0, 0, w, h)
    film(id, w, h, new Uint8Array(ctx.getImageData(0, 0, w, h).data.buffer))
  }
  const follow = (video, mine) => video.requestVideoFrameCallback(() => { if (el === video && id === mine) { draw(); follow(video, mine) } })
  function close() {
    clearInterval(timer)
    if (!el) return
    const old = el; el = null
    old.pause(); old.removeAttribute('src'); old.load()
  }
  // The person may have stopped it, or the browser may want a click first. Either way it shows as paused.
  const start = () => el.play().catch(report)
  return {
    open(as, url, video) {
      close()
      el = document.createElement(video ? 'video' : 'audio'); id = as; rate = 1; loud = 1; muted = false
      el.playsInline = true; el.preload = 'auto'; el.src = url
      for (const name of ['loadeddata', 'waiting', 'seeking', 'canplay', 'play', 'playing', 'pause', 'ended', 'error', 'seeked', 'durationchange']) el.addEventListener(name, report)
      if (video && el.requestVideoFrameCallback) follow(el, as)
      else if (video) for (const name of ['loadeddata', 'timeupdate', 'seeked']) el.addEventListener(name, draw)
      timer = setInterval(() => { if (el && !el.paused) report() }, 100)
      start()
    },
    close,
    play(on) { if (!el) return; if (on) start(); else el.pause() },
    seek(at) { if (el) el.currentTime = at },
    rate(to) { rate = to; if (el) el.playbackRate = rate },
    loud(at, off) { loud = at; muted = off; if (el) { el.volume = Math.min(1, loud); el.muted = muted } },
    record(on) {
      mic?.stop(); mic = null
      if (on) { const mine = mic = listen(16000, pcm => { if (mic === mine) hear(pcm) }) }
    },
    /** A call's microphone and speaker. */
    call(as, on) {
      call?.stop(); call = null
      if (!on) return
      let next = 0
      const audio = new AudioContext({ sampleRate: 48000 }), ear = listen(48000, pcm => { if (call === mine) heard(as, pcm) })
      const mine = call = {
        stop() { ear.stop(); audio.close() },
        play(pcm) {
          // Like the desktop app, drop sound rather than fall behind.
          if (next - audio.currentTime > 1) return
          const from = new Int16Array(pcm.buffer, 0, pcm.length >> 1)
          if (!from.length) return
          const piece = audio.createBuffer(1, from.length, 48000), to = piece.getChannelData(0), node = audio.createBufferSource()
          for (let i = 0; i < from.length; i++) to[i] = from[i] / 32768
          node.buffer = piece; node.connect(audio.destination)
          next = Math.max(next, audio.currentTime + 0.03); node.start(next); next += piece.duration
        },
      }
    },
    call_play(pcm) { call?.play(pcm) },
  }
}
