//! What this app floats over the desktop, for the code that shares this computer.

use std::sync::OnceLock;

/// Lets shared input reach the windows under the overlay instead of the overlay itself.
pub trait Overlay: Send + Sync {
    /// Passes every click through, then calls `done`. A closed overlay drops it.
    fn let_go(&self, done: Box<dyn FnOnce() + Send>);
    /// A card the owner answers is up, so shared clicks must never land on it.
    fn guarded(&self) -> bool;
    /// The owner is typing in the overlay, so shared keys must wait.
    fn typing(&self) -> bool;
    /// Takes clicks again.
    fn take_back(&self);
}

pub static OVERLAY: OnceLock<Box<dyn Overlay>> = OnceLock::new();
