//! The screen without Dive's own overlay, which the owner's screenshots still show.
//! Only the Magnification API can leave out chosen windows for one reader.

use super::{Display, Dpi};
use std::cell::RefCell;
use std::ffi::c_void;
use std::ptr::{null, null_mut};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, mpsc};
use std::time::Duration;
use windows_sys::Win32::{
    Foundation::*,
    Graphics::{Dwm::DwmFlush, Gdi::HRGN},
    System::{LibraryLoader::GetModuleHandleW, Threading::GetCurrentProcessId},
    UI::{Magnification::*, WindowsAndMessaging::*},
};
use windows_sys::core::{BOOL, PCWSTR, w};

/// The overlay windows' titles, from their specs in `ui-desktops`. The drawings aren't
/// here, because Dive checks its own marks.
const OVERLAY: [PCWSTR; 3] = [w!("local-dive"), w!("local-dive-pointer"), w!("local-dive-need")];

type Job = (Display, mpsc::Sender<Option<Vec<u8>>>);

static READER: Mutex<Option<mpsc::Sender<Job>>> = Mutex::new(None);
static BROKEN: AtomicBool = AtomicBool::new(false);

/// Full-size BGRA pixels without the overlay. `None` means a plain screen blit is safe:
/// no overlay is up, or it is now hidden from every capture.
pub fn grab(d: Display) -> Option<Vec<u8>> {
    let windows = overlay();
    if !windows.iter().any(|&hwnd| unsafe { IsWindowVisible(hwnd) } != 0) {
        return None;
    }
    if !BROKEN.load(Ordering::Relaxed) {
        // The reader may have just stopped for being idle, so ask twice.
        if let Some(pixels) = read(d).or_else(|| read(d)) {
            return Some(pixels);
        }
        BROKEN.store(true, Ordering::Relaxed);
    }
    let mut changed = false;
    for hwnd in windows {
        let mut affinity = 0;
        unsafe {
            if GetWindowDisplayAffinity(hwnd, &mut affinity) == 0 || affinity != WDA_EXCLUDEFROMCAPTURE {
                changed |= SetWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE) != 0;
            }
        }
    }
    if changed {
        // Until the next composition the screen still has them.
        unsafe {
            DwmFlush();
            DwmFlush();
        }
    }
    None
}

fn overlay() -> Vec<HWND> {
    let mut found = Vec::new();
    for title in OVERLAY {
        let mut hwnd = null_mut();
        loop {
            hwnd = unsafe { FindWindowExW(null_mut(), hwnd, null(), title) };
            if hwnd.is_null() {
                break;
            }
            let mut process = 0;
            unsafe { GetWindowThreadProcessId(hwnd, &mut process) };
            if process == unsafe { GetCurrentProcessId() } {
                found.push(hwnd);
            }
        }
    }
    found
}

fn read(d: Display) -> Option<Vec<u8>> {
    let (done, pixels) = mpsc::channel();
    {
        let mut reader = READER.lock().ok()?;
        let job = match reader.as_ref().map(|jobs| jobs.send((d, done.clone()))) {
            Some(Ok(())) => None,
            Some(Err(mpsc::SendError(job))) => Some(job),
            None => Some((d, done)),
        };
        if let Some(job) = job {
            let (jobs, queue) = mpsc::channel();
            jobs.send(job).ok()?;
            std::thread::Builder::new()
                .name("nako-screen".into())
                .spawn(move || serve(queue))
                .ok()?;
            *reader = Some(jobs);
        }
    }
    pixels.recv_timeout(Duration::from_secs(1)).ok()?
}

/// The magnifier belongs to the thread that made it, which also has to answer its messages.
fn serve(queue: mpsc::Receiver<Job>) {
    let _dpi = Dpi::physical();
    let Some(magnifier) = Magnifier::new() else {
        return;
    };
    let mut idle = 0;
    // About two seconds without a frame means sharing stopped.
    while idle < 130 {
        match queue.recv_timeout(Duration::from_millis(15)) {
            Ok((d, done)) => {
                idle = 0;
                let _ = done.send(magnifier.read(d));
            }
            Err(mpsc::RecvTimeoutError::Timeout) => idle += 1,
            Err(mpsc::RecvTimeoutError::Disconnected) => return,
        }
        unsafe {
            let mut message = MSG::default();
            while PeekMessageW(&mut message, null_mut(), 0, 0, PM_REMOVE) != 0 {
                DispatchMessageW(&message);
            }
        }
    }
}

thread_local! {
    static FRAME: RefCell<Option<(MAGIMAGEHEADER, Vec<u8>)>> = const { RefCell::new(None) };
}

unsafe extern "system" fn receive(
    _: HWND,
    source: *mut c_void,
    header: MAGIMAGEHEADER,
    _: *mut c_void,
    _: MAGIMAGEHEADER,
    _: RECT,
    _: RECT,
    _: HRGN,
) -> BOOL {
    if !source.is_null() {
        let bytes = unsafe { std::slice::from_raw_parts(source.cast::<u8>(), header.cbSize) };
        FRAME.set(Some((header, bytes.to_vec())));
    }
    1
}

struct Magnifier {
    host: HWND,
    view: HWND,
}

impl Magnifier {
    fn new() -> Option<Self> {
        unsafe {
            if MagInitialize() == 0 {
                return None;
            }
            let module = GetModuleHandleW(null());
            // Never shown, so it takes no clicks and is in no capture.
            let host = CreateWindowExW(
                WS_EX_LAYERED | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE,
                w!("Static"),
                null(),
                WS_POPUP,
                0,
                0,
                0,
                0,
                null_mut(),
                null_mut(),
                module,
                null(),
            );
            let mut magnifier = Self { host, view: null_mut() };
            if host.is_null() {
                return None;
            }
            magnifier.view = CreateWindowExW(
                0,
                WC_MAGNIFIER,
                null(),
                WS_CHILD | WS_VISIBLE,
                0,
                0,
                0,
                0,
                host,
                null_mut(),
                module,
                null(),
            );
            (!magnifier.view.is_null() && MagSetImageScalingCallback(magnifier.view, Some(receive)) != 0)
                .then_some(magnifier)
        }
    }

    fn read(&self, d: Display) -> Option<Vec<u8>> {
        let mut skip = overlay();
        let area = RECT { left: 0, top: 0, right: d.width, bottom: d.height };
        FRAME.set(None);
        unsafe {
            if MagSetWindowFilterList(self.view, MW_FILTERMODE_EXCLUDE, skip.len() as i32, skip.as_mut_ptr()) == 0
                || SetWindowPos(self.view, null_mut(), 0, 0, d.width, d.height, SWP_NOZORDER | SWP_NOACTIVATE) == 0
                || MagSetWindowSource(self.view, area) == 0
            {
                return None;
            }
        }
        let (header, pixels) = FRAME.take()?;
        let (w, h) = (d.width as usize, d.height as usize);
        (header.width as usize == w
            && header.height as usize == h
            && header.stride as usize == w * 4
            && header.offset == 0
            && pixels.len() == w * h * 4)
            .then_some(pixels)
    }
}

impl Drop for Magnifier {
    fn drop(&mut self) {
        unsafe {
            if !self.host.is_null() {
                DestroyWindow(self.host);
            }
            MagUninitialize();
        }
    }
}
