// Passes the microphone's sound to the page, in pieces of 1280 samples.
registerProcessor('mic', class extends AudioWorkletProcessor {
  constructor() { super(); this.held = new Int16Array(1280); this.n = 0 }
  process([[sound]]) {
    for (const x of sound ?? []) {
      this.held[this.n++] = Math.max(-1, Math.min(1, x)) * 32767
      if (this.n === this.held.length) { this.port.postMessage(this.held.slice()); this.n = 0 }
    }
    return true
  }
})
