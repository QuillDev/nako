use base64::{Engine, engine::general_purpose::STANDARD};

#[cfg_attr(target_arch = "wasm32", path = "skydive_audio/web.rs")]
#[cfg_attr(target_os = "android", path = "skydive_audio/android.rs")]
#[cfg_attr(target_os = "ios", path = "skydive_audio/ios.rs")]
#[cfg_attr(target_os = "linux", path = "skydive_audio/linux.rs")]
#[cfg_attr(
    any(target_os = "macos", target_os = "windows"),
    path = "skydive_audio/cpal.rs"
)]
mod platform;

pub struct Call {
    device: platform::Device,
    pub muted: bool,
    pub started: bool,
    pub ready: bool,
    /// Loudness of the latest mic samples, 0 to 1.
    pub level: f32,
    voice: Voice,
    /// What is left of a sound to play.
    sound: Vec<i16>,
    deadline: f64,
}

impl Call {
    pub fn open(now: f64) -> Result<Self, String> {
        Ok(Self {
            device: platform::Device::open()?,
            muted: false,
            started: false,
            ready: false,
            level: 0.,
            voice: Voice::default(),
            sound: Vec::new(),
            deadline: now + 45.,
        })
    }

    /// The owner is talking, or stopped a moment ago.
    pub fn speaking(&self, now: f64) -> bool {
        !self.muted && now < self.voice.until
    }

    pub fn play(&mut self, sound: Sound) {
        self.sound = sound.samples();
    }

    pub fn toggle_mute(&mut self) -> Result<(), String> {
        self.device.exchange(&[], true)?;
        self.muted = !self.muted;
        Ok(())
    }

    pub fn exchange(&mut self, now: f64, audio: Option<String>) -> Result<Option<String>, String> {
        if !self.ready && now >= self.deadline {
            return Err("Call timed out. Check your microphone and connection.".into());
        }
        let mut samples = Vec::new();
        if let Some(pcm) = audio {
            let bytes = STANDARD.decode(pcm).map_err(|_| "Invalid Dive audio.")?;
            samples.extend(
                bytes
                    .chunks_exact(2)
                    .map(|s| i16::from_le_bytes([s[0], s[1]])),
            );
            self.ready = true;
        }
        if samples.is_empty() {
            samples = std::mem::take(&mut self.sound);
        } else {
            let take = self.sound.len().min(samples.len());
            for (sample, sound) in samples.iter_mut().zip(self.sound.drain(..take)) {
                *sample = sample.saturating_add(sound);
            }
        }
        let mic = self.device.exchange(&samples, self.muted)?;
        if !self.started && mic.is_empty() {
            // Permission may still be pending. Don't start sharing the screen yet.
            return Ok(None);
        }
        if !mic.is_empty() {
            self.level = loudness(&mic);
            self.voice.hear(now, self.level);
        }
        if self.muted || !self.ready {
            return Ok(Some(String::new()));
        }
        let bytes: Vec<_> = mic
            .iter()
            .rev()
            .take(16800)
            .rev()
            .flat_map(|s| s.to_le_bytes())
            .collect();
        Ok(Some(STANDARD.encode(bytes)))
    }
}

#[derive(Clone, Copy, Debug)]
pub enum Sound {
    /// Nako needs the owner.
    Need,
    Yes,
    No,
}

impl Sound {
    /// Soft, low pops at 48 kHz: pitch, start, length and volume of each.
    fn samples(self) -> Vec<i16> {
        let pops: &[(f32, f32, f32, f32)] = match self {
            Self::Need => &[(294., 0., 0.24, 0.24)],
            Self::Yes => &[(294., 0., 0.14, 0.13), (392., 0.07, 0.2, 0.13)],
            Self::No => &[(294., 0., 0.14, 0.13), (233., 0.07, 0.2, 0.14)],
        };
        let mut out = vec![0f32; 14_400];
        for &(pitch, start, length, volume) in pops {
            let mut phase = 0f32;
            for (i, sample) in out.iter_mut().skip((start * 48_000.) as usize).take((length * 48_000.) as usize).enumerate() {
                let t = i as f32 / 48_000.;
                phase += std::f32::consts::TAU * pitch * (1. - 0.22 * (-t * 30.).exp()) / 48_000.;
                // Eased at both ends, so it never clicks.
                let ease = |x: f32| 0.5 - 0.5 * (std::f32::consts::PI * x.clamp(0., 1.)).cos();
                let shape = ease(t / 0.016) * ease((length - t) / 0.05) * (-t * 4.5 / length).exp();
                *sample += volume * shape * phase.sin();
            }
        }
        out.into_iter().map(|s| (s * 32_767.) as i16).collect()
    }
}

/// Tells a voice from the steady noise of the room. Only drives the overlay.
#[derive(Default)]
struct Voice {
    room: Option<f32>,
    until: f64,
}

impl Voice {
    fn hear(&mut self, now: f64, level: f32) {
        let room = self.room.get_or_insert(level);
        // Drops at once in a pause and climbs slowly, so a fan fades out but a sentence doesn't.
        *room = if level < *room { level } else { *room + (level - *room) * 0.01 };
        if level > *room + 0.18 {
            self.until = now + 0.7;
        }
    }
}

/// Maps -50 dB..-10 dB, the range of speech into a desk mic, onto 0..1.
fn loudness(samples: &[i16]) -> f32 {
    if samples.is_empty() {
        return 0.;
    }
    let power: f32 = samples.iter().map(|s| (f32::from(*s) / 32768.).powi(2)).sum();
    let db = 10. * (power / samples.len() as f32).max(1e-10).log10();
    ((db + 50.) / 40.).clamp(0., 1.)
}
