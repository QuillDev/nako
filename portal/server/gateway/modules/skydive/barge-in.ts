const rate = 8000;
const step = 160; // 20 ms
const taps = 3600; // Network, speakers and room return her voice within 450 ms.
const size = 8192;

/** How strongly a sound repeats at the pitch of a voice. Coughs, keys and fans barely do. */
function pitch(x: Float32Array) {
  let best = 0;
  for (let lag = 20; lag <= 100; lag++) {
    let ab = 0, aa = 1e-9, bb = 1e-9;
    for (let i = lag; i < x.length; i++) {
      const a = x[i]!, b = x[i - lag]!;
      ab += a * b; aa += a * a; bb += b * b;
    }
    best = Math.max(best, ab / Math.sqrt(aa * bb));
  }
  return best;
}

/** 48 kHz PCM to 8 kHz, without the hum and thumps below a voice. */
function resample(push: (sample: number) => void) {
  let sum = 0, count = 0, last = 0, out = 0;
  return (pcm: Buffer) => {
    for (let i = 0; i + 1 < pcm.length; i += 2) {
      sum += pcm.readInt16LE(i);
      if (++count < 6) continue;
      const x = sum / 6 / 32768;
      out = 0.88 * (out + x - last);
      last = x;
      sum = count = 0;
      push(out);
    }
  };
}

/** Hears the owner over Nako's own voice coming back through their speakers. */
export function bargeIn() {
  const said = new Float32Array(size); // What she says, by the mic sample it plays at.
  const filter = new Float32Array(taps);
  const window = new Float32Array(step * 2);
  const loud: number[] = Array(24).fill(0);
  let clock = 0;
  let sent = 0;
  let spoken = -rate; // Where her last audio ends.
  let energy = 0;
  let heardPower = 0, leftPower = 0, saidPower = 0;
  let noise = 1e-6;
  let leak = 0.3; // How much of her is left after cancelling, against how loud she was.
  let hits: boolean[] = [];
  let owner = false;
  let muted = false;

  function decide() {
    loud.push(saidPower / step);
    loud.shift();
    const her = Math.max(...loud);
    const left = Math.min(leftPower, heardPower) / step;
    heardPower = leftPower = saidPower = 0;
    const clear = left > her * leak * 4 + noise * 6 + 1e-6;
    if (her > 1e-6) {
      const now = Math.max(0, left - noise) / her;
      if (now < leak) leak += (now - leak) * 0.15;
      else leak += (Math.min(now, leak * 4) - leak) * (clear ? 0.01 : 0.05);
    }
    noise += (left - noise) * (left < noise ? 0.2 : clear || her > 1e-6 ? 0.002 : 0.02);
    hits = [...hits.slice(-7), clear && pitch(window) > 0.6];
    if (hits.filter(Boolean).length >= 5) owner = true;
  }

  const listen = resample(mic => {
    const now = clock++;
    const x = said[now % size]!;
    const gone = said[(now - taps + size) % size]!;
    energy = Math.max(0, energy + x * x - gone * gone);
    let left = mic;
    if (energy > 1e-4) {
      let echo = 0;
      for (let k = 0; k < taps; k++) echo += filter[k]! * said[(now - k + size) & (size - 1)]!;
      left = mic - echo;
      // A loud leftover is probably the owner. Learning from it would unlearn the echo.
      const g = (Math.abs(left) > Math.abs(echo) * 2 + 0.01 ? 0.05 : 0.5) * left / (energy + 0.01);
      for (let k = 0; k < taps; k++) filter[k] = filter[k]! + g * said[(now - k + size) & (size - 1)]!;
    }
    window.copyWithin(0, 1);
    window[window.length - 1] = left;
    heardPower += mic * mic;
    leftPower += left * left;
    saidPower += x * x;
    if (clock % step === 0) decide();
  });
  const remember = resample(x => { said[sent++ % size] = x; });

  // Each line's echo comes back with its own delay, and what the owner said before it doesn't count.
  function begin() {
    filter.fill(0);
    leak = 0.3;
    hits = [];
  }

  // The mic was muted or lost audio. Skip ahead so what she says lines up with it again.
  function skip(samples: number) {
    clock += samples;
    energy = 0;
    for (let k = 1; k <= taps; k++) energy += said[(clock - k + size) % size]! ** 2;
  }

  return {
    /** Audio on its way to the owner, starting this many ms from now. */
    played(pcm: Buffer, ahead: number) {
      const behind = sent - clock - Math.round(ahead * rate / 1000);
      if (behind > (muted ? 0 : rate / 5)) skip(behind);
      const start = clock + Math.round(ahead * rate / 1000);
      if (start - spoken > rate / 5) begin();
      while (sent < start) said[sent++ % size] = 0;
      remember(pcm);
      spoken = sent;
    },
    /** True once the owner is talking. */
    heard(pcm: Buffer) {
      owner = muted = false;
      const end = clock + pcm.length / 12 + 1;
      while (sent < end) said[sent++ % size] = 0;
      listen(pcm);
      return owner;
    },
    mute() {
      muted = true;
      hits = [];
    },
  };
}
