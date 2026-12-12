// StageNet: a dumb UDP pipe for the discovery protocol in shared/stagenet.ts.
//
// Two sockets: the beacon socket on 0.0.0.0:1449 (shared with the other show apps on this computer through
// SO_REUSEADDR / SO_REUSEPORT, so every one of them hears the broadcasts) and the `ctl` socket on a port of
// its own, which sends everything (broadcasts, answers, pings) so answers come back to it. Every datagram
// that starts with the StageNet magic is handed to the operator window as a `stagenet://msg` event; the
// protocol itself (who answers what) lives in src/engine/stageNet.ts. Nothing here changes a show.

use serde::Serialize;
use socket2::{Domain, Protocol, Socket, Type};
use std::net::{Ipv4Addr, SocketAddr, SocketAddrV4, ToSocketAddrs, UdpSocket};
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, State};

const MAGIC: &[u8] = b"StageNet/1\n";
const DEFAULT_PORT: u16 = 1449;
/** Far over the protocol's 1400 bytes: anything bigger is not ours. */
const MAX_SEND: usize = 8192;

#[derive(Default)]
pub struct StageNetState {
    net: Mutex<Option<Net>>,
}

struct Net {
    ctl: UdpSocket,
    ctl_port: u16,
    port: u16,
    error: Option<String>,
    host: String,
}

#[derive(Serialize, Clone)]
pub struct StageNetStart {
    /** The sending socket's port (answers and pings come back here). */
    ctl: u16,
    /** The beacon port it listens on (1449). */
    port: u16,
    /** Why the beacon port could not be opened (broadcasts are then not heard; unicast still works). */
    error: Option<String>,
    /** This computer's name. */
    host: String,
}

#[derive(Serialize, Clone)]
struct StageNetEvent {
    text: String,
    from: String,
    port: u16,
    /** "beacon" (the shared 1449 socket) or "ctl" (our own port). */
    via: &'static str,
}

#[derive(Serialize, Clone)]
pub struct StageNetInterface {
    name: String,
    address: String,
    netmask: String,
}

fn beacon_socket(port: u16) -> std::io::Result<UdpSocket> {
    let s = Socket::new(Domain::IPV4, Type::DGRAM, Some(Protocol::UDP))?;
    s.set_reuse_address(true)?;
    #[cfg(all(unix, not(any(target_os = "solaris", target_os = "illumos", target_os = "cygwin"))))]
    s.set_reuse_port(true)?;
    s.set_broadcast(true)?;
    s.bind(&SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::UNSPECIFIED, port)).into())?;
    Ok(s.into())
}

fn listen(app: AppHandle, socket: UdpSocket, via: &'static str) {
    std::thread::Builder::new()
        .name(format!("stagenet-{via}"))
        .spawn(move || {
            let mut buf = vec![0u8; 65536];
            loop {
                match socket.recv_from(&mut buf) {
                    Ok((n, from)) => {
                        let data = &buf[..n];
                        if !data.starts_with(MAGIC) {
                            continue;
                        }
                        let Ok(text) = std::str::from_utf8(data) else { continue };
                        let _ = app.emit("stagenet://msg", StageNetEvent { text: text.to_string(), from: from.ip().to_string(), port: from.port(), via });
                    }
                    // A Windows UDP socket reports an ICMP "port unreachable" from an earlier send as an error
                    // on the next receive: keep listening.
                    Err(_) => std::thread::sleep(std::time::Duration::from_millis(5)),
                }
            }
        })
        .ok();
}

/** The computer's name as people know it ("Show Mac"), not its network host name where the system has one. */
fn computer_name() -> String {
    #[cfg(target_os = "macos")]
    {
        if let Ok(o) = std::process::Command::new("scutil").args(["--get", "ComputerName"]).output() {
            let s = String::from_utf8_lossy(&o.stdout).trim().to_string();
            if o.status.success() && !s.is_empty() {
                return s;
            }
        }
    }
    #[cfg(windows)]
    {
        if let Ok(s) = std::env::var("COMPUTERNAME") {
            if !s.is_empty() {
                return s;
            }
        }
    }
    #[cfg(not(windows))]
    {
        if let Ok(o) = std::process::Command::new("hostname").output() {
            let s = String::from_utf8_lossy(&o.stdout).trim().trim_end_matches(".local").to_string();
            if !s.is_empty() {
                return s;
            }
        }
    }
    "Computer".to_string()
}

/** Open the sockets (once; later calls return the same answer). Never fails: a beacon port that cannot be opened is reported in `error`. */
#[tauri::command]
pub fn stagenet_start(app: AppHandle, state: State<StageNetState>, port: Option<u16>) -> Result<StageNetStart, String> {
    let mut slot = state.net.lock().map_err(|e| e.to_string())?;
    if let Some(n) = slot.as_ref() {
        return Ok(StageNetStart { ctl: n.ctl_port, port: n.port, error: n.error.clone(), host: n.host.clone() });
    }
    let port = port.unwrap_or(DEFAULT_PORT);
    let ctl = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0)).map_err(|e| format!("StageNet sending socket: {e}"))?;
    let _ = ctl.set_broadcast(true);
    let ctl_port = ctl.local_addr().map(|a| a.port()).unwrap_or(0);
    let error = match beacon_socket(port) {
        Ok(b) => {
            listen(app.clone(), b, "beacon");
            None
        }
        Err(e) => Some(format!("StageNet port {port}: {e}")),
    };
    match ctl.try_clone() {
        Ok(c) => listen(app, c, "ctl"),
        Err(e) => return Err(format!("StageNet sending socket: {e}")),
    }
    let host = computer_name();
    let answer = StageNetStart { ctl: ctl_port, port, error: error.clone(), host: host.clone() };
    *slot = Some(Net { ctl, ctl_port, port, error, host });
    Ok(answer)
}

fn with_ctl<T>(state: &State<StageNetState>, f: impl FnOnce(&Net) -> Result<T, String>) -> Result<T, String> {
    let slot = state.net.lock().map_err(|e| e.to_string())?;
    match slot.as_ref() {
        Some(n) => f(n),
        None => Err("StageNet is not started".into()),
    }
}

/** Send one datagram from the ctl socket to host:port (unicast). */
#[tauri::command]
pub fn stagenet_send(state: State<StageNetState>, text: String, host: String, port: u16) -> Result<(), String> {
    if text.len() > MAX_SEND || !text.as_bytes().starts_with(MAGIC) {
        return Err("not a StageNet message".into());
    }
    let addr = (host.as_str(), port)
        .to_socket_addrs()
        .map_err(|e| format!("{host}: {e}"))?
        .find(|a| a.is_ipv4())
        .ok_or_else(|| format!("{host}: no IPv4 address"))?;
    with_ctl(&state, |n| n.ctl.send_to(text.as_bytes(), addr).map(|_| ()).map_err(|e| format!("{addr}: {e}")))
}

fn networks() -> Vec<(String, Ipv4Addr, Ipv4Addr)> {
    let mut out = Vec::new();
    if let Ok(list) = if_addrs::get_if_addrs() {
        for i in list {
            if let if_addrs::IfAddr::V4(v4) = &i.addr {
                if v4.ip.is_loopback() || v4.ip.is_unspecified() {
                    continue;
                }
                out.push((i.name.clone(), v4.ip, v4.netmask));
            }
        }
    }
    out
}

/** Broadcast address of a network, or None for /31 and /32 (no broadcast). */
fn broadcast_of(ip: Ipv4Addr, mask: Ipv4Addr) -> Option<Ipv4Addr> {
    let m = u32::from(mask);
    if m >= 0xffff_fffe {
        return None;
    }
    Some(Ipv4Addr::from((u32::from(ip) & m) | !m))
}

/** Send one datagram to port 1449 on every IPv4 network's broadcast address and 255.255.255.255. Returns how many went. */
#[tauri::command]
pub fn stagenet_broadcast(state: State<StageNetState>, text: String) -> Result<usize, String> {
    if text.len() > MAX_SEND || !text.as_bytes().starts_with(MAGIC) {
        return Err("not a StageNet message".into());
    }
    let mut targets: Vec<Ipv4Addr> = networks().into_iter().filter_map(|(_, ip, mask)| broadcast_of(ip, mask)).collect();
    targets.push(Ipv4Addr::BROADCAST);
    targets.sort();
    targets.dedup();
    with_ctl(&state, |n| {
        let mut sent = 0;
        let mut last_err = None;
        for t in targets {
            match n.ctl.send_to(text.as_bytes(), SocketAddrV4::new(t, n.port)) {
                Ok(_) => sent += 1,
                Err(e) => last_err = Some(format!("{t}: {e}")),
            }
        }
        match (sent, last_err) {
            (0, Some(e)) => Err(e),
            _ => Ok(sent),
        }
    })
}

/** This computer's IPv4 networks (loopback left out). */
#[tauri::command]
pub fn stagenet_interfaces() -> Vec<StageNetInterface> {
    networks().into_iter().map(|(name, ip, mask)| StageNetInterface { name, address: ip.to_string(), netmask: mask.to_string() }).collect()
}
