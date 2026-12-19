use base64::{Engine, engine::general_purpose::STANDARD};

#[cfg_attr(target_arch = "wasm32", path = "skydive_audio/web.rs")]
#[cfg_attr(target_os = "android", path = "skydive_audio/android.rs")]
#[cfg_attr(target_os = "linux", path = "skydive_audio/linux.rs")]
#[cfg_attr(
    any(target_os = "macos", target_os = "windows"),
    path = "skydive_audio/cpal.rs"
)]
mod platform;

pub(crate) struct Call {
    device: platform::Device,
    pub muted: bool,
    pub started: bool,
    pub ready: bool,
    deadline: f64,
}

impl Call {
    pub fn open(now: f64) -> Result<Self, String> {
        Ok(Self {
            device: platform::Device::open()?,
            muted: false,
            started: false,
            ready: false,
            deadline: now + 45.,
        })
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
            let bytes = STANDARD.decode(pcm).map_err(|_| "Invalid Skydive audio.")?;
            samples.extend(
                bytes
                    .chunks_exact(2)
                    .map(|s| i16::from_le_bytes([s[0], s[1]])),
            );
            self.ready = true;
        }
        let mic = self.device.exchange(&samples, self.muted)?;
        if !self.started && mic.is_empty() {
            // Permission may still be pending. Don't start sharing the screen yet.
            return Ok(None);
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
