pub(super) struct Device;

impl Device {
    pub(super) fn open() -> Result<Self, String> {
        Err("Voice calls aren't available on iOS yet.".into())
    }

    pub(super) fn exchange(&mut self, _playback: &[i16], _muted: bool) -> Result<Vec<i16>, String> {
        Ok(Vec::new())
    }
}
