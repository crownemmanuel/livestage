//! The LiveStage Bridge link's network side (docs/BRIDGE.md, shared/bridgeProtocol.ts): small JSON requests to
//! the projector computer, and pushing image files to it by their sha256 (only those it does not hold yet).
//! Everything runs off the main thread with short timeouts, so a missing bridge never holds up the show.

use serde::Serialize;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::io::Read;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime};

fn agent(timeout: Duration) -> ureq::Agent {
    ureq::Agent::config_builder()
        .http_status_as_error(false)
        .timeout_connect(Some(Duration::from_millis(1500)))
        .timeout_global(Some(timeout))
        .build()
        .into()
}

#[derive(Serialize)]
pub struct BridgeRes {
    status: u16,
    body: String,
}

fn read(res: Result<http::Response<ureq::Body>, ureq::Error>) -> Result<BridgeRes, String> {
    let mut res = res.map_err(|e| e.to_string())?;
    let status = res.status().as_u16();
    let body = res.body_mut().with_config().limit(4 * 1024 * 1024).lossy_utf8(true).read_to_string().map_err(|e| e.to_string())?;
    Ok(BridgeRes { status, body })
}

/// One JSON request to the bridge: `base` is "http://host:port", `path` starts with "/bridge/".
#[tauri::command]
pub async fn bridge_http(base: String, method: String, path: String, body: Option<String>, timeout_ms: Option<u64>) -> Result<BridgeRes, String> {
    let url = format!("{}{}", base.trim_end_matches('/'), path);
    let timeout = Duration::from_millis(timeout_ms.unwrap_or(2500).clamp(200, 30_000));
    tauri::async_runtime::spawn_blocking(move || {
        let a = agent(timeout);
        match method.as_str() {
            "GET" => read(a.get(&url).call()),
            "POST" => read(a.post(&url).header("Content-Type", "application/json").send(body.unwrap_or_default())),
            m => Err(format!("unsupported method {m}")),
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

/// sha256 of a file, remembered by (path, size, modified) so a push of an unchanged show hashes nothing.
fn sha_of(path: &str) -> Result<String, String> {
    static CACHE: OnceLock<Mutex<HashMap<(String, u64, SystemTime), String>>> = OnceLock::new();
    let meta = std::fs::metadata(path).map_err(|e| format!("{path}: {e}"))?;
    let key = (path.to_string(), meta.len(), meta.modified().unwrap_or(SystemTime::UNIX_EPOCH));
    let cache = CACHE.get_or_init(Default::default);
    if let Some(h) = cache.lock().unwrap().get(&key) {
        return Ok(h.clone());
    }
    let mut f = std::fs::File::open(path).map_err(|e| format!("{path}: {e}"))?;
    let mut h = Sha256::new();
    let mut buf = vec![0u8; 1 << 20];
    loop {
        let n = f.read(&mut buf).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        h.update(&buf[..n]);
    }
    let hex: String = h.finalize().iter().map(|b| format!("{b:02x}")).collect();
    cache.lock().unwrap().insert(key, hex.clone());
    Ok(hex)
}

fn mime_of(path: &str) -> &'static str {
    let p = path.to_ascii_lowercase();
    if p.ends_with(".png") {
        "image/png"
    } else if p.ends_with(".webp") {
        "image/webp"
    } else if p.ends_with(".mp4") || p.ends_with(".m4v") {
        "video/mp4"
    } else if p.ends_with(".webm") {
        "video/webm"
    } else if p.ends_with(".mov") {
        "video/quicktime"
    } else {
        "image/jpeg"
    }
}

#[derive(Serialize)]
pub struct PushedImage {
    path: String,
    sha: Option<String>,
    /// Sent now (false: the bridge already held it, or it failed).
    uploaded: bool,
    error: Option<String>,
}

/// Hash each file, ask the bridge which images it holds, and send the ones it lacks. `base` = "http://host:port".
#[tauri::command]
pub async fn bridge_push_images(base: String, paths: Vec<String>) -> Result<Vec<PushedImage>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let base = base.trim_end_matches('/').to_string();
        let held: std::collections::HashSet<String> = {
            let r = read(agent(Duration::from_secs(5)).get(&format!("{base}/bridge/images")).call())?;
            if r.status != 200 {
                return Err(format!("the bridge answered {} to /bridge/images", r.status));
            }
            let v: serde_json::Value = serde_json::from_str(&r.body).map_err(|e| e.to_string())?;
            v["images"].as_array().map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect()).unwrap_or_default()
        };
        let mut out = Vec::new();
        let mut sent: std::collections::HashSet<String> = Default::default();
        for path in paths {
            let sha = match sha_of(&path) {
                Ok(s) => s,
                Err(e) => {
                    out.push(PushedImage { path, sha: None, uploaded: false, error: Some(e) });
                    continue;
                }
            };
            if held.contains(&sha) || sent.contains(&sha) {
                out.push(PushedImage { path, sha: Some(sha), uploaded: false, error: None });
                continue;
            }
            let res = std::fs::File::open(&path).map_err(|e| e.to_string()).and_then(|f| {
                // Big pictures and videos on a slow network: a generous budget, still bounded.
                let len = f.metadata().map(|m| m.len()).unwrap_or(0);
                let secs = 10 + (len / (1024 * 1024)) * 2;
                read(
                    agent(Duration::from_secs(secs))
                        .put(&format!("{base}/bridge/images/{sha}"))
                        .header("Content-Type", mime_of(&path))
                        .header("Content-Length", &len.to_string())
                        .send(ureq::SendBody::from_owned_reader(f)),
                )
            });
            match res {
                Ok(r) if r.status == 200 => {
                    sent.insert(sha.clone());
                    out.push(PushedImage { path, sha: Some(sha), uploaded: true, error: None })
                }
                Ok(r) => out.push(PushedImage { path, sha: Some(sha), uploaded: false, error: Some(format!("{}: {}", r.status, r.body.chars().take(200).collect::<String>())) }),
                Err(e) => out.push(PushedImage { path, sha: Some(sha), uploaded: false, error: Some(e) }),
            }
        }
        Ok(out)
    })
    .await
    .map_err(|e| e.to_string())?
}
