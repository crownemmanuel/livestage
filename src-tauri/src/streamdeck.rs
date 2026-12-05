//! Elgato Stream Deck over USB HID (hidapi).
//!
//! The webview has no WebHID (WKWebView), so the shell owns the deck: one background thread watches for it
//! (every 2 s while none is open), opens it, reads key presses and writes key images. The webview
//! (engine/streamdeck.ts) decides what each key shows and does: it draws each key as an image already in the
//! deck's format (JPEG or BMP, at its key size, turned the way the deck wants) and sends it here.
//!
//! Events: `sls://streamdeck` {type: "connected", ...DeckInfo} | {type: "disconnected"} |
//! {type: "unsupported", product, name} | {type: "key", key, down}.
//!
//! Nothing runs until the operator window calls `streamdeck_watch(true)`; `streamdeck_watch(false)` lets go
//! of the deck and stops the thread. While watching with no deck, the only cost is one HID listing every 2 s
//! on that thread.

use hidapi::{HidApi, HidDevice};
use serde::Serialize;
use std::sync::mpsc::{self, Receiver, Sender, TryRecvError};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter, State};

const ELGATO: u16 = 0x0fd9;
const EVENT: &str = "sls://streamdeck";

#[derive(Clone, Copy, PartialEq)]
enum Gen {
    /// The first Stream Deck (2017): BMP images in two 8191-byte reports, keys numbered right to left.
    V1,
    /// Every later model (Original v2, MK.2, XL): JPEG images in 1024-byte reports.
    V2,
}

#[derive(Clone, Copy)]
struct Model {
    product: u16,
    name: &'static str,
    cols: u8,
    rows: u8,
    px: u16,
    kind: Gen,
}

const MODELS: &[Model] = &[
    Model { product: 0x0060, name: "Stream Deck", cols: 5, rows: 3, px: 72, kind: Gen::V1 },
    Model { product: 0x006d, name: "Stream Deck (v2)", cols: 5, rows: 3, px: 72, kind: Gen::V2 },
    Model { product: 0x0080, name: "Stream Deck MK.2", cols: 5, rows: 3, px: 72, kind: Gen::V2 },
    Model { product: 0x00a5, name: "Stream Deck MK.2", cols: 5, rows: 3, px: 72, kind: Gen::V2 },
    Model { product: 0x006c, name: "Stream Deck XL", cols: 8, rows: 4, px: 96, kind: Gen::V2 },
    Model { product: 0x008f, name: "Stream Deck XL", cols: 8, rows: 4, px: 96, kind: Gen::V2 },
];

/// What the webview needs to draw for the deck.
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct DeckInfo {
    model: String,
    product: u16,
    serial: String,
    cols: u8,
    rows: u8,
    /// Key image size in pixels (square).
    key_size: u16,
    /// "jpeg" or "bmp" (24-bit, bottom-up rows).
    image_format: &'static str,
    /// Mirror the picture left-right and top-bottom before encoding (both models want it turned 180°).
    flip_h: bool,
    flip_v: bool,
}

impl DeckInfo {
    fn new(m: &Model, serial: String) -> Self {
        DeckInfo {
            model: m.name.to_string(),
            product: m.product,
            serial,
            cols: m.cols,
            rows: m.rows,
            key_size: m.px,
            image_format: if m.kind == Gen::V1 { "bmp" } else { "jpeg" },
            flip_h: true,
            flip_v: true,
        }
    }
}

#[derive(Serialize, Clone)]
#[serde(tag = "type", rename_all = "camelCase")]
enum DeckEvent {
    Connected(DeckInfo),
    Disconnected,
    Unsupported { product: u16, name: String },
    Key { key: u8, down: bool },
}

enum Cmd {
    Image(u8, Vec<u8>),
    Brightness(u8),
    /// Watching switched off: let go of the deck and wait for Resume. The thread and its HidApi stay alive:
    /// on macOS, dropping HidApi and making a new one on another thread crashes inside IOKit.
    Pause,
    Resume,
    /// The app is quitting.
    Stop,
}

#[derive(Default)]
pub struct StreamDeckState {
    tx: Mutex<Option<Sender<Cmd>>>,
    /// The deck open now (for a webview that reloads and asks).
    info: Arc<Mutex<Option<DeckInfo>>>,
    brightness: Arc<Mutex<u8>>,
}

fn emit(app: &AppHandle, e: DeckEvent) {
    let _ = app.emit(EVENT, e);
}

/// Start (on = true) or stop watching for a Stream Deck. Returns the deck open now, if any.
#[tauri::command]
pub fn streamdeck_watch(app: AppHandle, state: State<StreamDeckState>, on: bool, brightness: Option<u8>) -> Option<DeckInfo> {
    if let Some(b) = brightness {
        *state.brightness.lock().unwrap() = b.min(100);
    }
    let mut tx = state.tx.lock().unwrap();
    if !on {
        if let Some(t) = tx.as_ref() {
            let _ = t.send(Cmd::Pause);
        }
        *state.info.lock().unwrap() = None;
        return None;
    }
    if tx.is_none() {
        let (t, rx) = mpsc::channel();
        let info = state.info.clone();
        let bright = state.brightness.clone();
        let handle = app.clone();
        std::thread::Builder::new()
            .name("sls-streamdeck".into())
            .spawn(move || run(handle, rx, info, bright))
            .ok();
        *tx = Some(t);
    } else {
        let t = tx.as_ref().unwrap();
        let _ = t.send(Cmd::Resume);
        if let Some(b) = brightness {
            let _ = t.send(Cmd::Brightness(b.min(100)));
        }
    }
    state.info.lock().unwrap().clone()
}

/// One key's image, already encoded for the deck (see DeckInfo). Raw body = the image bytes; header `key` = key index.
#[tauri::command]
pub fn streamdeck_image(state: State<StreamDeckState>, request: tauri::ipc::Request<'_>) -> Result<(), String> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("streamdeck_image: send the image as raw bytes".into());
    };
    let key: u8 = request
        .headers()
        .get("key")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse().ok())
        .ok_or("streamdeck_image: header 'key' missing")?;
    if let Some(tx) = state.tx.lock().unwrap().as_ref() {
        let _ = tx.send(Cmd::Image(key, bytes.clone()));
    }
    Ok(())
}

/// Brightness 0..100.
#[tauri::command]
pub fn streamdeck_brightness(state: State<StreamDeckState>, percent: u8) {
    *state.brightness.lock().unwrap() = percent.min(100);
    if let Some(tx) = state.tx.lock().unwrap().as_ref() {
        let _ = tx.send(Cmd::Brightness(percent.min(100)));
    }
}

/// The app is quitting: blank the deck (it shows its own logo) so no key is left looking as if it still works.
pub fn shutdown(app: &AppHandle) {
    use tauri::Manager;
    let state = app.state::<StreamDeckState>();
    let tx = state.tx.lock().unwrap().take();
    if let Some(tx) = tx {
        if tx.send(Cmd::Stop).is_ok() {
            std::thread::sleep(Duration::from_millis(150));
        }
    }
}

// ---------------------------------------------------------------- the deck thread

struct Open {
    dev: HidDevice,
    model: Model,
    keys: Vec<bool>,
}

fn run(app: AppHandle, rx: Receiver<Cmd>, info: Arc<Mutex<Option<DeckInfo>>>, bright: Arc<Mutex<u8>>) {
    let mut api: Option<HidApi> = None;
    let mut open: Option<Open> = None;
    let mut told_unsupported: Option<u16> = None;
    let mut paused = false;
    'outer: loop {
        if paused {
            match rx.recv() {
                Ok(Cmd::Resume) => paused = false,
                Ok(Cmd::Stop) | Err(_) => break 'outer,
                Ok(_) => {}
            }
            continue;
        }
        if open.is_none() {
            // Look for a deck, then wait 2 s (still answering Stop).
            if api.is_none() {
                api = HidApi::new().ok();
            } else if let Some(a) = api.as_mut() {
                let _ = a.refresh_devices();
            }
            if let Some(a) = api.as_ref() {
                match find(a) {
                    Found::Deck(m, path, serial) => match a.open_path(&path) {
                        Ok(dev) => {
                            let o = Open { dev, model: m, keys: vec![false; (m.cols * m.rows) as usize] };
                            reset(&o);
                            set_brightness(&o, *bright.lock().unwrap());
                            let di = DeckInfo::new(&m, serial);
                            *info.lock().unwrap() = Some(di.clone());
                            emit(&app, DeckEvent::Connected(di));
                            told_unsupported = None;
                            open = Some(o);
                        }
                        Err(e) => log::warn!("Stream Deck: could not open {}: {e}", m.name),
                    },
                    Found::Other(product, name) => {
                        if told_unsupported != Some(product) {
                            told_unsupported = Some(product);
                            emit(&app, DeckEvent::Unsupported { product, name });
                        }
                    }
                    Found::None => told_unsupported = None,
                }
            }
            if open.is_none() {
                for _ in 0..20 {
                    match rx.recv_timeout(Duration::from_millis(100)) {
                        Ok(Cmd::Stop) | Err(mpsc::RecvTimeoutError::Disconnected) => break 'outer,
                        Ok(Cmd::Pause) => {
                            paused = true;
                            break;
                        }
                        Ok(_) => {} // nothing to draw on
                        Err(mpsc::RecvTimeoutError::Timeout) => {}
                    }
                }
                continue;
            }
        }
        let o = open.as_mut().unwrap();
        // Writes first (images, brightness), then a short read for key presses.
        let mut lost = false;
        let mut stopped = false;
        let mut pause = false;
        loop {
            match rx.try_recv() {
                Ok(Cmd::Image(k, bytes)) => {
                    if write_image(o, k, &bytes).is_err() {
                        lost = true;
                        break;
                    }
                }
                Ok(Cmd::Brightness(b)) => set_brightness(o, b),
                Ok(Cmd::Resume) => {}
                Ok(Cmd::Pause) => {
                    pause = true;
                    break;
                }
                Ok(Cmd::Stop) | Err(TryRecvError::Disconnected) => {
                    stopped = true;
                    break;
                }
                Err(TryRecvError::Empty) => break,
            }
        }
        if stopped {
            reset(o);
            break;
        }
        if pause {
            reset(o);
            open = None;
            paused = true;
            *info.lock().unwrap() = None;
            emit(&app, DeckEvent::Disconnected);
            continue;
        }
        if !lost {
            lost = read_keys(&app, o).is_err();
        }
        if lost {
            open = None;
            *info.lock().unwrap() = None;
            emit(&app, DeckEvent::Disconnected);
        }
    }
    *info.lock().unwrap() = None;
}

enum Found {
    Deck(Model, std::ffi::CString, String),
    Other(u16, String),
    None,
}

fn find(api: &HidApi) -> Found {
    let mut other = None;
    for d in api.device_list() {
        if d.vendor_id() != ELGATO {
            continue;
        }
        if let Some(m) = MODELS.iter().find(|m| m.product == d.product_id()) {
            return Found::Deck(*m, d.path().to_owned(), d.serial_number().unwrap_or("").to_string());
        }
        other = Some((d.product_id(), d.product_string().unwrap_or("Elgato device").to_string()));
    }
    match other {
        Some((p, n)) => Found::Other(p, n),
        None => Found::None,
    }
}

fn feature(o: &Open, bytes: &[u8], len: usize) {
    let mut buf = vec![0u8; len];
    buf[..bytes.len()].copy_from_slice(bytes);
    let _ = o.dev.send_feature_report(&buf);
}

fn reset(o: &Open) {
    match o.model.kind {
        Gen::V1 => feature(o, &[0x0b, 0x63], 17),
        Gen::V2 => feature(o, &[0x03, 0x02], 32),
    }
}

fn set_brightness(o: &Open, percent: u8) {
    let p = percent.min(100);
    match o.model.kind {
        Gen::V1 => feature(o, &[0x05, 0x55, 0xaa, 0xd1, 0x01, p], 17),
        Gen::V2 => feature(o, &[0x03, 0x08, p], 32),
    }
}

/// The first deck numbers its keys right to left in each row; ours run left to right.
fn device_key(m: &Model, key: u8) -> u8 {
    match m.kind {
        Gen::V1 => {
            let col = key % m.cols;
            key - col + (m.cols - 1 - col)
        }
        Gen::V2 => key,
    }
}

fn write_image(o: &Open, key: u8, img: &[u8]) -> Result<(), hidapi::HidError> {
    let m = o.model;
    if key >= m.cols * m.rows {
        return Ok(());
    }
    let k = device_key(&m, key);
    match m.kind {
        Gen::V2 => {
            const LEN: usize = 1024;
            const HEAD: usize = 8;
            let mut page: u16 = 0;
            let mut sent = 0usize;
            loop {
                let n = (img.len() - sent).min(LEN - HEAD);
                let last = sent + n >= img.len();
                let mut buf = [0u8; LEN];
                buf[..HEAD].copy_from_slice(&[0x02, 0x07, k, last as u8, (n & 0xff) as u8, (n >> 8) as u8, (page & 0xff) as u8, (page >> 8) as u8]);
                buf[HEAD..HEAD + n].copy_from_slice(&img[sent..sent + n]);
                o.dev.write(&buf)?;
                sent += n;
                page += 1;
                if last {
                    break;
                }
            }
        }
        Gen::V1 => {
            const LEN: usize = 8191;
            const HEAD: usize = 16;
            let half = img.len().div_ceil(2).max(1);
            let mut page = 0usize;
            let mut sent = 0usize;
            while sent < img.len() || page == 0 {
                let n = (img.len() - sent).min(half);
                let last = sent + n >= img.len();
                let mut buf = vec![0u8; LEN];
                buf[..6].copy_from_slice(&[0x02, 0x01, (page + 1) as u8, 0, last as u8, k + 1]);
                buf[HEAD..HEAD + n].copy_from_slice(&img[sent..sent + n]);
                o.dev.write(&buf)?;
                sent += n;
                page += 1;
                if last {
                    break;
                }
            }
        }
    }
    Ok(())
}

fn read_keys(app: &AppHandle, o: &mut Open) -> Result<(), hidapi::HidError> {
    let m = o.model;
    let count = (m.cols * m.rows) as usize;
    let mut buf = [0u8; 512];
    // Wait a little for a press; images queued meanwhile go out on the next turn.
    let n = o.dev.read_timeout(&mut buf, 15)?;
    if n == 0 || buf[0] != 0x01 {
        return Ok(());
    }
    let start = if m.kind == Gen::V1 { 1 } else { 4 };
    if n < start + count {
        return Ok(());
    }
    for key in 0..count as u8 {
        let down = buf[start + device_key(&m, key) as usize] != 0;
        if o.keys[key as usize] != down {
            o.keys[key as usize] = down;
            emit(app, DeckEvent::Key { key, down });
        }
    }
    Ok(())
}
