//! Native audio outputs: every output device the operating system knows (Dante Virtual
//! Soundcard, USB and Thunderbolt interfaces, HDMI, virtual devices), read straight from
//! CoreAudio, and routing the app's sound to one of them.
//!
//! The webview (WKWebView) plays all of the app's sound, and it cannot be pointed at a device of
//! its own: it plays on the Mac's default output. So routing sets the Mac's default output to
//! the chosen device, and puts the previous default back when the app quits.
//!
//! Surround speakers on other sound cards (a Focusrite, headphones) need one device too, so when a
//! speaker uses another card the app joins the main output and those cards into a combined
//! (aggregate) device, "LiveStage Speakers": the main output's channels first, then each card's,
//! clocked by the main output with drift correction on the others. That device becomes the default
//! output while the app runs, and is removed on quit. engine/speakers.ts maps each speaker to its
//! channel there.
//!
//! On Windows the webview (WebView2) lists every playback device and plays to the chosen one
//! itself (setSinkId, see engine/audioOutput.ts); this side only lets it see them.

use serde::Serialize;

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct AudioOutputDevice {
    /// CoreAudio's persistent device UID (stable across reboots and replugs).
    pub uid: String,
    pub name: String,
    pub manufacturer: String,
    /// builtIn | usb | thunderbolt | pci | firewire | hdmi | displayPort | bluetooth | airplay | avb | virtual | aggregate | unknown
    pub transport: String,
    /// Output channels.
    pub channels: u32,
    pub sample_rate: f64,
    /// The Mac's default output now (where the app's sound goes).
    pub is_default: bool,
    /// A Dante device (Dante Virtual Soundcard, Dante Via, or Audinate hardware).
    pub dante: bool,
    /// Some process is playing through it right now.
    pub running: bool,
}

#[cfg(target_os = "macos")]
mod mac {
    use super::AudioOutputDevice;
    use core_foundation::array::{CFArray, CFArrayRef};
    use core_foundation::base::{CFType, TCFType};
    use core_foundation::dictionary::{CFDictionary, CFDictionaryRef};
    use core_foundation::number::CFNumber;
    use core_foundation::string::{CFString, CFStringRef};
    use std::ffi::c_void;
    use std::sync::Mutex;

    type ObjectId = u32;

    #[repr(C)]
    struct Address {
        selector: u32,
        scope: u32,
        element: u32,
    }

    #[link(name = "CoreAudio", kind = "framework")]
    unsafe extern "C" {
        fn AudioObjectGetPropertyDataSize(id: ObjectId, addr: *const Address, qsize: u32, qdata: *const c_void, size: *mut u32) -> i32;
        fn AudioObjectGetPropertyData(id: ObjectId, addr: *const Address, qsize: u32, qdata: *const c_void, size: *mut u32, data: *mut c_void) -> i32;
        fn AudioObjectSetPropertyData(id: ObjectId, addr: *const Address, qsize: u32, qdata: *const c_void, size: u32, data: *const c_void) -> i32;
        fn AudioHardwareCreateAggregateDevice(description: CFDictionaryRef, out: *mut ObjectId) -> i32;
        fn AudioHardwareDestroyAggregateDevice(id: ObjectId) -> i32;
    }

    const fn fourcc(s: &[u8; 4]) -> u32 {
        ((s[0] as u32) << 24) | ((s[1] as u32) << 16) | ((s[2] as u32) << 8) | (s[3] as u32)
    }

    const SYSTEM: ObjectId = 1;
    const GLOBAL: u32 = fourcc(b"glob");
    const OUTPUT: u32 = fourcc(b"outp");
    const DEVICES: u32 = fourcc(b"dev#");
    const DEFAULT_OUTPUT: u32 = fourcc(b"dOut");
    const NAME: u32 = fourcc(b"lnam");
    const MANUFACTURER: u32 = fourcc(b"lmak");
    const UID: u32 = fourcc(b"uid ");
    const STREAM_CONFIG: u32 = fourcc(b"slay");
    const TRANSPORT: u32 = fourcc(b"tran");
    const SAMPLE_RATE: u32 = fourcc(b"nsrt");
    const RUNNING_SOMEWHERE: u32 = fourcc(b"gone");
    /// kAudioAggregateDevicePropertyFullSubDeviceList: the UIDs an aggregate is made of.
    const SUB_DEVICES: u32 = fourcc(b"grup");

    fn addr(selector: u32, scope: u32) -> Address {
        Address { selector, scope, element: 0 }
    }

    fn get_bytes(id: ObjectId, selector: u32, scope: u32) -> Option<Vec<u8>> {
        let a = addr(selector, scope);
        let mut size = 0u32;
        if unsafe { AudioObjectGetPropertyDataSize(id, &a, 0, std::ptr::null(), &mut size) } != 0 || size == 0 {
            return None;
        }
        // u64 storage keeps the buffer 8-byte aligned for the structs CoreAudio writes.
        let mut buf = vec![0u64; (size as usize).div_ceil(8)];
        if unsafe { AudioObjectGetPropertyData(id, &a, 0, std::ptr::null(), &mut size, buf.as_mut_ptr() as *mut c_void) } != 0 {
            return None;
        }
        let bytes = unsafe { std::slice::from_raw_parts(buf.as_ptr() as *const u8, size as usize) };
        Some(bytes.to_vec())
    }

    fn get_u32(id: ObjectId, selector: u32, scope: u32) -> Option<u32> {
        let b = get_bytes(id, selector, scope)?;
        Some(u32::from_ne_bytes(b.get(..4)?.try_into().ok()?))
    }

    fn get_f64(id: ObjectId, selector: u32, scope: u32) -> Option<f64> {
        let b = get_bytes(id, selector, scope)?;
        Some(f64::from_ne_bytes(b.get(..8)?.try_into().ok()?))
    }

    fn get_string(id: ObjectId, selector: u32) -> Option<String> {
        let a = addr(selector, GLOBAL);
        let mut s: CFStringRef = std::ptr::null();
        let mut size = std::mem::size_of::<CFStringRef>() as u32;
        let err = unsafe { AudioObjectGetPropertyData(id, &a, 0, std::ptr::null(), &mut size, &mut s as *mut CFStringRef as *mut c_void) };
        if err != 0 || s.is_null() {
            return None;
        }
        // The property hands over a retained string (create rule).
        Some(unsafe { CFString::wrap_under_create_rule(s) }.to_string())
    }

    /// Output channels: the sum over the device's output streams (an AudioBufferList).
    fn output_channels(id: ObjectId) -> u32 {
        let Some(b) = get_bytes(id, STREAM_CONFIG, OUTPUT) else { return 0 };
        let n = b.get(..4).map(|x| u32::from_ne_bytes(x.try_into().unwrap())).unwrap_or(0) as usize;
        // AudioBufferList { u32 count; (pad); AudioBuffer[count] { u32 channels; u32 bytes; void* data } }
        let stride = 8 + std::mem::size_of::<usize>();
        (0..n)
            .filter_map(|i| b.get(8 + i * stride..8 + i * stride + 4))
            .map(|x| u32::from_ne_bytes(x.try_into().unwrap()))
            .sum()
    }

    fn transport_name(t: u32) -> &'static str {
        match &t.to_be_bytes() {
            b"bltn" => "builtIn",
            b"usb " => "usb",
            b"thun" => "thunderbolt",
            b"pci " => "pci",
            b"1394" => "firewire",
            b"hdmi" => "hdmi",
            b"dprt" => "displayPort",
            b"blue" | b"blea" => "bluetooth",
            b"airp" => "airplay",
            b"eavb" | b"eave" => "avb",
            b"virt" => "virtual",
            b"grup" | b"agrp" => "aggregate",
            _ => "unknown",
        }
    }

    fn device_ids() -> Vec<ObjectId> {
        get_bytes(SYSTEM, DEVICES, GLOBAL)
            .map(|b| b.chunks_exact(4).map(|c| u32::from_ne_bytes(c.try_into().unwrap())).collect())
            .unwrap_or_default()
    }

    fn default_output() -> Option<ObjectId> {
        get_u32(SYSTEM, DEFAULT_OUTPUT, GLOBAL).filter(|&d| d != 0)
    }

    fn set_default_output(id: ObjectId) -> Result<(), String> {
        let a = addr(DEFAULT_OUTPUT, GLOBAL);
        let err = unsafe { AudioObjectSetPropertyData(SYSTEM, &a, 0, std::ptr::null(), 4, &id as *const u32 as *const c_void) };
        if err != 0 { Err(format!("CoreAudio refused the output (error {err})")) } else { Ok(()) }
    }

    pub fn outputs() -> Vec<AudioOutputDevice> {
        // While the speakers' combined device is the default, the main output inside it is what the app plays to.
        let def = default_output().map(|d| combined_main(d).and_then(|uid| id_for_uid(&uid)).unwrap_or(d));
        device_ids()
            .into_iter()
            .filter_map(|id| {
                let channels = output_channels(id);
                if channels == 0 {
                    return None;
                }
                let uid = get_string(id, UID)?;
                if uid == COMBINED_UID {
                    return None;
                }
                let name = get_string(id, NAME).unwrap_or_else(|| format!("Device {id}"));
                let manufacturer = get_string(id, MANUFACTURER).unwrap_or_default();
                let lower = format!("{name} {manufacturer}").to_lowercase();
                Some(AudioOutputDevice {
                    uid,
                    dante: lower.contains("dante") || lower.contains("audinate"),
                    transport: transport_name(get_u32(id, TRANSPORT, GLOBAL).unwrap_or(0)).into(),
                    sample_rate: get_f64(id, SAMPLE_RATE, GLOBAL).unwrap_or(0.0),
                    is_default: Some(id) == def,
                    running: get_u32(id, RUNNING_SOMEWHERE, GLOBAL).unwrap_or(0) != 0,
                    name,
                    manufacturer,
                    channels,
                })
            })
            .collect()
    }

    /// The Mac's default output before the app first changed it (put back on quit).
    static ORIGINAL: Mutex<Option<String>> = Mutex::new(None);
    /// The device the app's main sound goes to (chosen in Settings → Audio); None = the Mac's default.
    static MAIN: Mutex<Option<String>> = Mutex::new(None);
    /// Other cards the surround speakers use (UIDs).
    static EXTRAS: Mutex<Vec<String>> = Mutex::new(Vec::new());

    pub const COMBINED_UID: &str = "org.salvation.livestudio.speakers";
    const COMBINED_NAME: &str = "LiveStage Speakers";

    fn id_for_uid(uid: &str) -> Option<ObjectId> {
        device_ids().into_iter().find(|&id| get_string(id, UID).as_deref() == Some(uid))
    }

    /// The UIDs an aggregate device is made of, in channel order.
    fn sub_uids(id: ObjectId) -> Vec<String> {
        let a = addr(SUB_DEVICES, GLOBAL);
        let mut arr: CFArrayRef = std::ptr::null();
        let mut size = std::mem::size_of::<CFArrayRef>() as u32;
        let err = unsafe { AudioObjectGetPropertyData(id, &a, 0, std::ptr::null(), &mut size, &mut arr as *mut CFArrayRef as *mut c_void) };
        if err != 0 || arr.is_null() {
            return Vec::new();
        }
        let arr: CFArray<CFType> = unsafe { CFArray::wrap_under_create_rule(arr) };
        arr.iter().filter_map(|v| v.downcast::<CFString>().map(|s| s.to_string())).collect()
    }

    /// When `id` is the speakers' combined device: the main output inside it (its first device).
    fn combined_main(id: ObjectId) -> Option<String> {
        if get_string(id, UID).as_deref() != Some(COMBINED_UID) {
            return None;
        }
        sub_uids(id).into_iter().next()
    }

    /// The Mac's default output, seen through the combined device (its main output).
    fn default_uid() -> Option<String> {
        let d = default_output()?;
        combined_main(d).or_else(|| get_string(d, UID))
    }

    fn remember_original() {
        let mut orig = ORIGINAL.lock().unwrap();
        if orig.is_none() {
            *orig = default_uid();
        }
    }

    fn cf_str(s: &str) -> CFType {
        CFString::new(s).as_CFType()
    }

    fn create_combined(subs: &[String]) -> Result<ObjectId, String> {
        let list: Vec<CFType> = subs
            .iter()
            .enumerate()
            .map(|(i, uid)| {
                // Drift correction on every card but the clock (the main output).
                let pairs: Vec<(CFString, CFType)> = vec![(CFString::new("uid"), cf_str(uid)), (CFString::new("drift"), CFNumber::from(if i == 0 { 0 } else { 1 }).as_CFType())];
                CFDictionary::from_CFType_pairs(&pairs).as_CFType()
            })
            .collect();
        let pairs: Vec<(CFString, CFType)> = vec![
            (CFString::new("uid"), cf_str(COMBINED_UID)),
            (CFString::new("name"), cf_str(COMBINED_NAME)),
            // Public: the webview plays from another process, which must see it.
            (CFString::new("private"), CFNumber::from(0).as_CFType()),
            // Channels side by side (not a multi-output device that mirrors them).
            (CFString::new("stacked"), CFNumber::from(0).as_CFType()),
            (CFString::new("subdevices"), CFArray::from_CFTypes(&list).as_CFType()),
            (CFString::new("master"), cf_str(&subs[0])),
            (CFString::new("clock"), cf_str(&subs[0])),
        ];
        let desc = CFDictionary::from_CFType_pairs(&pairs);
        let mut id: ObjectId = 0;
        let err = unsafe { AudioHardwareCreateAggregateDevice(desc.as_concrete_TypeRef(), &mut id) };
        if err != 0 || id == 0 {
            return Err(format!("CoreAudio could not combine the sound cards (error {err})"));
        }
        // The device settles a moment after it is made.
        let want: u32 = subs.iter().filter_map(|u| id_for_uid(u)).map(output_channels).sum();
        for _ in 0..40 {
            if output_channels(id) >= want {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(25));
        }
        Ok(id)
    }

    fn destroy_combined() {
        // A crash can leave one behind: remove every device with our UID.
        for id in device_ids() {
            if get_string(id, UID).as_deref() == Some(COMBINED_UID) {
                let err = unsafe { AudioHardwareDestroyAggregateDevice(id) };
                if err != 0 {
                    log::warn!("speakers: could not remove the combined device (error {err})");
                }
            }
        }
    }

    /// One card in the speakers' layout: where its channels start on the default output.
    #[derive(serde::Serialize, Clone)]
    #[serde(rename_all = "camelCase")]
    pub struct LayoutDevice {
        pub uid: String,
        pub name: String,
        pub offset: u32,
        pub channels: u32,
    }

    #[derive(serde::Serialize, Clone)]
    #[serde(rename_all = "camelCase")]
    pub struct SpeakerLayout {
        /// The main output first (offset 0), then every other card reached, in channel order.
        pub devices: Vec<LayoutDevice>,
        /// The combined device is the default output now.
        pub combined: bool,
    }

    /// Make the default output what the app needs: the main output alone, or it combined with the speakers' cards.
    fn apply() -> Result<SpeakerLayout, String> {
        let main = MAIN.lock().unwrap().clone().or_else(default_uid).ok_or("No audio output.")?;
        let main_id = id_for_uid(&main).ok_or_else(|| "That audio device is not connected.".to_string())?;
        let mut subs = vec![main.clone()];
        for uid in EXTRAS.lock().unwrap().iter() {
            if !subs.contains(uid) && id_for_uid(uid).is_some() {
                subs.push(uid.clone());
            }
        }
        let current = device_ids().into_iter().find(|&id| get_string(id, UID).as_deref() == Some(COMBINED_UID));
        let combined = if subs.len() > 1 {
            remember_original();
            let id = match current {
                Some(id) if sub_uids(id) == subs => id,
                _ => {
                    destroy_combined();
                    // Every card on the main output's rate, so the combined device runs at one rate.
                    if let Some(rate) = get_f64(main_id, SAMPLE_RATE, GLOBAL) {
                        let a = addr(SAMPLE_RATE, GLOBAL);
                        for uid in &subs[1..] {
                            if let Some(id) = id_for_uid(uid) {
                                if get_f64(id, SAMPLE_RATE, GLOBAL) != Some(rate) {
                                    unsafe { AudioObjectSetPropertyData(id, &a, 0, std::ptr::null(), 8, &rate as *const f64 as *const c_void) };
                                }
                            }
                        }
                    }
                    create_combined(&subs)?
                }
            };
            if default_output() != Some(id) {
                set_default_output(id)?;
            }
            true
        } else {
            let was_default = current.is_some_and(|c| default_output() == Some(c));
            if MAIN.lock().unwrap().is_some() || was_default {
                remember_original();
                if default_output() != Some(main_id) {
                    set_default_output(main_id)?;
                }
            }
            if current.is_some() {
                destroy_combined();
            }
            false
        };
        let mut offset = 0;
        let devices = subs
            .iter()
            .filter_map(|uid| {
                let id = id_for_uid(uid)?;
                let channels = output_channels(id);
                let d = LayoutDevice { uid: uid.clone(), name: get_string(id, NAME).unwrap_or_default(), offset, channels };
                offset += channels;
                Some(d)
            })
            .collect();
        Ok(SpeakerLayout { devices, combined })
    }

    pub fn route(uid: &str) -> Result<(), String> {
        id_for_uid(uid).ok_or_else(|| "That audio device is not connected.".to_string())?;
        *MAIN.lock().unwrap() = Some(uid.to_string());
        apply().map(|_| ())
    }

    /// The speakers use these cards besides the main output: combine them (or stop combining).
    pub fn speaker_devices(uids: Vec<String>) -> Result<SpeakerLayout, String> {
        *EXTRAS.lock().unwrap() = uids;
        apply()
    }

    /// Put the Mac's default output back to what it was before the app routed it, and remove the combined device.
    pub fn restore() -> Result<(), String> {
        *MAIN.lock().unwrap() = None;
        let orig = ORIGINAL.lock().unwrap().take();
        let res = match orig.as_deref().and_then(id_for_uid) {
            Some(id) => set_default_output(id),
            None => Ok(()),
        };
        destroy_combined();
        res
    }
}

/// Windows: the app's own pages may use the microphone without a prompt. WebView2 names its audio
/// outputs (Dante Virtual Soundcard among them), and lets a page play to one of them, only once the
/// page may use a microphone. The app asks for it only to see and pick outputs; it never records.
#[cfg(windows)]
mod windows_mic {
    use webview2_com::{take_pwstr, Microsoft::Web::WebView2::Win32::*, PermissionRequestedEventHandler};
    use windows::core::PWSTR;

    /// The app's pages: the bundled app, and the dev server (and test profiles) on localhost.
    fn is_app_page(uri: &str) -> bool {
        ["http://tauri.localhost/", "https://tauri.localhost/", "http://localhost:", "http://127.0.0.1:"].iter().any(|p| uri.starts_with(p))
    }

    pub fn grant<R: tauri::Runtime>(webview: &tauri::Webview<R>) {
        let result = webview.with_webview(|pw| unsafe {
            let Ok(core) = pw.controller().CoreWebView2() else { return };
            let handler = PermissionRequestedEventHandler::create(Box::new(|_, args| {
                let Some(args) = args else { return Ok(()) };
                let mut kind = COREWEBVIEW2_PERMISSION_KIND::default();
                args.PermissionKind(&mut kind)?;
                let uri = {
                    let mut uri = PWSTR::null();
                    args.Uri(&mut uri)?;
                    take_pwstr(uri)
                };
                if kind == COREWEBVIEW2_PERMISSION_KIND_MICROPHONE && is_app_page(&uri) {
                    args.SetState(COREWEBVIEW2_PERMISSION_STATE_ALLOW)?;
                }
                Ok(())
            }));
            let mut token = 0i64;
            if let Err(e) = core.add_PermissionRequested(&handler, &mut token) {
                log::warn!("audio outputs: could not watch microphone requests: {e}");
            }
        });
        if let Err(e) = result {
            log::warn!("audio outputs: no WebView2 handle: {e}");
        }
    }
}

/// Windows: the ASIO drivers installed (HKLM\SOFTWARE\ASIO), e.g. "Dante Virtual Soundcard (x64)".
/// The app cannot play to them (the webview reaches only Windows' own outputs), but knowing Dante
/// Virtual Soundcard is installed lets it say how to make it visible: run it in WDM mode.
#[cfg(windows)]
fn asio_drivers() -> Vec<String> {
    use windows::core::{w, PWSTR};
    use windows::Win32::System::Registry::*;
    let mut names = Vec::new();
    unsafe {
        let mut key = HKEY::default();
        if RegOpenKeyExW(HKEY_LOCAL_MACHINE, w!("SOFTWARE\\ASIO"), None, KEY_READ, &mut key).0 != 0 {
            return names;
        }
        let mut buf = [0u16; 256];
        for i in 0.. {
            let mut len = buf.len() as u32;
            if RegEnumKeyExW(key, i, Some(PWSTR(buf.as_mut_ptr())), &mut len, None, None, None, None).0 != 0 {
                break;
            }
            names.push(String::from_utf16_lossy(&buf[..len as usize]));
        }
        let _ = RegCloseKey(key);
    }
    names
}

/// The ASIO drivers installed on this computer (Windows; empty elsewhere).
#[tauri::command]
pub async fn audio_asio_drivers() -> Vec<String> {
    #[cfg(windows)]
    return tauri::async_runtime::spawn_blocking(asio_drivers).await.unwrap_or_default();
    #[cfg(not(windows))]
    Vec::new()
}

/// Sets up every webview to see the computer's audio outputs (Windows; nothing to do elsewhere).
pub fn plugin<R: tauri::Runtime>() -> tauri::plugin::TauriPlugin<R> {
    tauri::plugin::Builder::new("audio-outputs")
        .on_webview_ready(|_webview| {
            #[cfg(windows)]
            windows_mic::grant(&_webview);
        })
        .build()
}

// The commands below talk to CoreAudio, whose property reads and writes can block for a while
// when a device reconfigures (Dante Virtual Soundcard restarting, an interface replugged). They run
// on a worker thread, never the main thread, which carries every window's IPC and events.

async fn off_main<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(|e| e.to_string())
}

/// Every audio output device of this computer. Empty where native listing is not supported.
#[tauri::command]
pub async fn audio_outputs() -> Vec<AudioOutputDevice> {
    #[cfg(target_os = "macos")]
    return off_main(mac::outputs).await.unwrap_or_default();
    #[cfg(not(target_os = "macos"))]
    Vec::new()
}

/// Send the app's sound to this device (by UID).
#[tauri::command]
pub async fn audio_output_route(uid: String) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    return off_main(move || mac::route(&uid)).await?;
    #[cfg(not(target_os = "macos"))]
    {
        let _ = uid;
        Err("Native audio routing is only available on macOS; use a web engine output.".into())
    }
}

/// macOS: the surround speakers use these cards (UIDs) besides the main output. Returns where each
/// card's channels start on the default output. Elsewhere: an error (speakers reach other cards there
/// through the webview).
#[tauri::command]
pub async fn audio_speaker_devices(uids: Vec<String>) -> Result<serde_json::Value, String> {
    #[cfg(target_os = "macos")]
    return off_main(move || mac::speaker_devices(uids).map(|l| serde_json::to_value(l).unwrap_or_default())).await?;
    #[cfg(not(target_os = "macos"))]
    {
        let _ = uids;
        Err("Only the macOS app combines sound cards.".into())
    }
}

/// Give the computer back its own default output.
#[tauri::command]
pub async fn audio_output_restore() -> Result<(), String> {
    off_main(restore_default_output).await?
}

/// Put the default output back (also called directly when the app quits).
pub fn restore_default_output() -> Result<(), String> {
    #[cfg(target_os = "macos")]
    return mac::restore();
    #[cfg(not(target_os = "macos"))]
    Ok(())
}
