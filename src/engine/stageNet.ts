// StageNet in LiveStage: finding StageMics and StageLight on the show network, and being found by them.
// The protocol is shared/stagenet.ts (the same file in all three apps); the Rust shell (src-tauri/src/stagenet.rs)
// is only the UDP pipe. This file announces LiveStage (`here` every beat), answers `who`, `ping` and
// `outline?` (the running order StageMics imports scenes from), and keeps the list of apps it has heard.
//
// Read-only: nothing here sends to the desk, the lighting console or the wall. Choosing a peer in Settings only
// fills in the host and port the existing StageMics / StageLight links already use.
// Runs in the desktop app's operator window only; in a plain browser it stays inert.

import { create } from "zustand";
import { isOutputOpen, isTauri, windowRole } from "@/core/platform";
import { stageNetOutline } from "@/core/stageNetOutline";
import { useProject } from "@/store/project";
import { soundAppReach } from "./soundApp";
import { stageLightReach } from "./stageLight";
import { bridgeAlive, useBridge } from "./bridge";
import { SOUND_PROTOCOL_VERSION } from "../../shared/soundProtocol";
import { AGENT_SPEC_VERSION } from "@/agent/spec";
import {
  decodeStageNet,
  encodeStageNet,
  splitOutline,
  stageNetRank,
  StageNetTable,
  STAGENET_BEAT_MS,
  STAGENET_PORT,
  STAGENET_VERSION,
  type StageNetApp,
  type StageNetHere,
  type StageNetLink,
  type StageNetMessage,
  type StageNetPeer,
} from "../../shared/stagenet";

interface StageNetStore {
  /** The sockets are open (desktop app, operator window). */
  running: boolean;
  /** Why discovery is limited or off (the beacon port could not be opened, a send failed…). */
  error: string | null;
  ctl: number;
  port: number;
  /** This computer's name and IPv4 addresses (show network first). */
  host: string;
  addrs: string[];
  /** What LiveStage announces right now. */
  self: StageNetHere | null;
  /** Apps heard, show machines first. */
  peers: StageNetPeer[];
  /** Addresses added by hand (asked with `who` every beat; for a computer on another subnet). */
  manual: string[];
  /** The last time another app asked for the running order. */
  outlineAsked: { from: string; app: string | null; at: number; scenes: number } | null;
}

const MANUAL_KEY = "livestage.stagenet.manual";
const ID_KEY = "livestage.stagenet.id";

function loadManual(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(MANUAL_KEY) ?? "[]");
    return Array.isArray(v) ? v.filter((x) => typeof x === "string") : [];
  } catch {
    return [];
  }
}

export const useStageNet = create<StageNetStore>(() => ({
  running: false,
  error: null,
  ctl: 0,
  port: STAGENET_PORT,
  host: "",
  addrs: [],
  self: null,
  peers: [],
  manual: typeof localStorage !== "undefined" ? loadManual() : [],
  outlineAsked: null,
}));

/** Random per install, kept across restarts (tells two apps on one computer apart). */
function installId(): string {
  try {
    let id = localStorage.getItem(ID_KEY);
    if (!id) {
      id = `ls-${crypto.randomUUID()}`;
      localStorage.setItem(ID_KEY, id);
    }
    return id;
  } catch {
    return `ls-${Math.random().toString(36).slice(2)}`;
  }
}

const selfId = typeof localStorage !== "undefined" ? installId() : "ls-browser";
const table = new StageNetTable(selfId);
let version = "";
let showMachine = false;
let started = false;

async function invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<T>(cmd, args);
}

const send = (m: StageNetMessage, host: string, port: number) => invoke<void>("stagenet_send", { text: encodeStageNet(m), host, port });
const broadcast = (m: StageNetMessage) => invoke<number>("stagenet_broadcast", { text: encodeStageNet(m) });

function setError(e: unknown) {
  const msg = e === null ? null : String(e);
  if (useStageNet.getState().error !== msg) useStageNet.setState({ error: msg });
}

/** ok for a link LiveStage keeps: answering = true, no answer while it could hear one = false, else unknown. */
function linkOk(reach: "off" | "answering" | "sent" | "error"): boolean | null {
  if (reach === "answering") return true;
  if (reach === "error") return false;
  return useProject.getState().project.io?.osc?.enabled ? false : null;
}

/** LiveStage's own `here`. */
export function selfHere(): StageNetHere {
  const st = useStageNet.getState();
  const p = useProject.getState().project;
  const io = p.io;
  const links: StageNetLink[] = [];
  if (io?.sound?.enabled) links.push({ to: "stagemics", target: `${io.sound.host}:${io.sound.port}`, ok: linkOk(soundAppReach()) });
  if (io?.stagelight?.enabled) links.push({ to: "stagelight", target: `${io.stagelight.host}:${io.stagelight.port}`, ok: linkOk(stageLightReach()) });
  if (io?.bridge?.enabled) links.push({ to: "bridge", target: `${io.bridge.host}:${io.bridge.port}`, ok: useBridge.getState().on ? bridgeAlive() : null });
  return {
    t: "here",
    id: selfId,
    app: "livestage",
    name: st.host || "LiveStage",
    version,
    host: st.host,
    addrs: st.addrs.slice(0, 8),
    ctl: st.ctl,
    ports: {},
    protocols: { stagenet: STAGENET_VERSION, sound: SOUND_PROTOCOL_VERSION, agent: AGENT_SPEC_VERSION },
    show: useProject.getState().loaded ? p.name : null,
    showMachine,
    busy: null,
    status: `${showMachine ? "Output on the wall" : "Building"} · ${p.scenes.length} scenes`,
    links,
  };
}

function publish() {
  useStageNet.setState({ peers: table.list() });
}

async function refreshAddrs() {
  try {
    const list = await invoke<{ name: string; address: string; netmask: string }[]>("stagenet_interfaces");
    const addrs = [...new Set(list.map((i) => i.address))].sort((a, b) => stageNetRank(a) - stageNetRank(b));
    if (JSON.stringify(addrs) !== JSON.stringify(useStageNet.getState().addrs)) useStageNet.setState({ addrs });
  } catch {
    /* keep the last list */
  }
}

async function beat() {
  showMachine = await isOutputOpen().catch(() => false);
  const here = selfHere();
  useStageNet.setState({ self: here });
  try {
    await broadcast(here);
    if (useStageNet.getState().error?.startsWith("Broadcast")) setError(null);
  } catch (e) {
    setError(`Broadcast: ${String(e)}`);
  }
  for (const host of useStageNet.getState().manual) void send({ t: "who", id: selfId, app: "livestage" }, host, STAGENET_PORT).catch(() => {});
  if (table.expire(Date.now())) publish();
}

// ---------------------------------------------------------------- incoming

const pending = new Map<number, (m: { app: StageNetApp; version: string; from: string }) => void>();
let pingN = 0;
let outlineCount = 0;

function onDatagram(text: string, from: string, port: number) {
  const m = decodeStageNet(text);
  if (!m || m.id === selfId) return;
  const now = Date.now();
  const manual = useStageNet.getState().manual.includes(from);
  if (table.heard(m, from, now, manual)) publish();
  switch (m.t) {
    case "who":
      void send(selfHere(), from, port).catch(() => {});
      break;
    case "ping":
      void send({ t: "pong", id: selfId, n: m.n, app: "livestage", version }, from, port).catch(() => {});
      break;
    case "pong": {
      const done = pending.get(m.n);
      if (done) done({ app: m.app, version: m.version, from });
      break;
    }
    case "outline?": {
      const o = stageNetOutline(useProject.getState().project);
      const parts = splitOutline(selfId, m.req, o.show, o.groups, o.scenes);
      // Spaced a little so a burst of parts does not overrun the asker's receive buffer.
      parts.forEach((part, i) => setTimeout(() => void send(part, from, port).catch(() => {}), i * 3));
      outlineCount++;
      useStageNet.setState({ outlineAsked: { from, app: table.peers.get(m.id)?.app ?? null, at: now, scenes: o.scenes.length } });
      break;
    }
    default:
      break;
  }
}

// ---------------------------------------------------------------- operations

/** Ping an app StageNet has seen (its ctl port): the round trip in ms. Read-only. */
export async function testPeer(peerId: string, timeoutMs = 1500): Promise<{ ms: number; app: StageNetApp; version: string; target: string }> {
  if (!useStageNet.getState().running) throw new Error("StageNet is not running (desktop app only)");
  const p = table.peers.get(peerId) ?? [...table.peers.values()].find((x) => x.name === peerId || x.ip === peerId || `${x.ip}:${x.ctl}` === peerId);
  if (!p) throw new Error(`No app "${peerId}" on StageNet (network_peers lists them)`);
  if (!p.ctl) throw new Error(`${p.name} announced no ctl port`);
  const n = ++pingN;
  const t0 = performance.now();
  const target = `${p.ip}:${p.ctl}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(n);
      reject(new Error(`No pong from ${p.name} (${target}) within ${timeoutMs} ms`));
    }, timeoutMs);
    pending.set(n, (r) => {
      clearTimeout(timer);
      pending.delete(n);
      resolve({ ms: Math.round((performance.now() - t0) * 10) / 10, app: r.app, version: r.version, target });
    });
    send({ t: "ping", id: selfId, n }, p.ip, p.ctl).catch((e) => {
      clearTimeout(timer);
      pending.delete(n);
      reject(e instanceof Error ? e : new Error(String(e)));
    });
  });
}

/** Ask an address by hand (another subnet, or broadcasts blocked); kept on this computer. */
export function addManualPeer(host: string) {
  const h = host.trim();
  if (!h) return;
  const manual = [...new Set([...useStageNet.getState().manual, h])];
  useStageNet.setState({ manual });
  try {
    localStorage.setItem(MANUAL_KEY, JSON.stringify(manual));
  } catch {
    /* not kept */
  }
  if (useStageNet.getState().running) void send({ t: "who", id: selfId, app: "livestage" }, h, STAGENET_PORT).catch((e) => setError(`${h}: ${String(e)}`));
}

export function removeManualPeer(host: string) {
  const manual = useStageNet.getState().manual.filter((x) => x !== host);
  useStageNet.setState({ manual });
  try {
    localStorage.setItem(MANUAL_KEY, JSON.stringify(manual));
  } catch {
    /* not kept */
  }
}

/** Ask everyone again now (broadcast `who`). */
export function refreshPeers() {
  if (!useStageNet.getState().running) return;
  void broadcast({ t: "who", id: selfId, app: "livestage" }).catch((e) => setError(`Broadcast: ${String(e)}`));
  for (const host of useStageNet.getState().manual) void send({ t: "who", id: selfId, app: "livestage" }, host, STAGENET_PORT).catch(() => {});
}

/** Peers of one app (for the Settings pickers). */
export const peersOf = (peers: StageNetPeer[], app: StageNetApp) => peers.filter((p) => p.app === app);

/** For network_peers: this app's announce and every app heard. */
export function stageNetView() {
  const st = useStageNet.getState();
  const now = Date.now();
  return {
    running: st.running,
    error: st.error,
    ctl: st.ctl,
    port: st.port,
    manual: st.manual,
    outlineAnswered: outlineCount,
    outlineAsked: st.outlineAsked ? { ...st.outlineAsked, secondsAgo: Math.round((now - st.outlineAsked.at) / 1000) } : null,
    self: st.running ? selfHere() : null,
    peers: st.peers.map((p) => ({
      id: p.id,
      app: p.app,
      name: p.name,
      host: p.host,
      ip: p.ip,
      version: p.version,
      ctl: p.ctl,
      ports: p.ports,
      protocols: p.protocols,
      show: p.show,
      showMachine: p.showMachine,
      busy: p.busy,
      status: p.status,
      links: p.links,
      manual: !!p.manual,
      secondsAgo: Math.round((now - p.seen) / 1000),
    })),
  };
}

/** Start StageNet (operator window of the desktop app). Returns the stop function. */
export function startStageNet(): () => void {
  if (!isTauri || windowRole !== "operator" || started) return () => {};
  started = true;
  let alive = true;
  let unlisten: (() => void) | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  let addrTimer: ReturnType<typeof setInterval> | null = null;
  const bye = () => void broadcast({ t: "bye", id: selfId }).catch(() => {});
  void (async () => {
    try {
      version = await import("@tauri-apps/api/app").then((m) => m.getVersion()).catch(() => "");
      const { listen } = await import("@tauri-apps/api/event");
      const u = await listen<{ text: string; from: string; port: number; via: string }>("stagenet://msg", (e) => onDatagram(e.payload.text, e.payload.from, e.payload.port));
      if (!alive) return u();
      unlisten = u;
      const r = await invoke<{ ctl: number; port: number; error: string | null; host: string }>("stagenet_start", {});
      if (!alive) return;
      useStageNet.setState({ running: true, ctl: r.ctl, port: r.port, host: r.host, error: r.error });
      await refreshAddrs();
      void broadcast({ t: "who", id: selfId, app: "livestage" }).catch(() => {});
      await beat();
      timer = setInterval(() => void beat(), STAGENET_BEAT_MS);
      addrTimer = setInterval(() => void refreshAddrs(), 30_000);
      window.addEventListener("beforeunload", bye);
    } catch (e) {
      setError(`StageNet: ${String(e)}`);
    }
  })();
  return () => {
    alive = false;
    started = false;
    if (timer) clearInterval(timer);
    if (addrTimer) clearInterval(addrTimer);
    window.removeEventListener("beforeunload", bye);
    if (useStageNet.getState().running) bye();
    unlisten?.();
    useStageNet.setState({ running: false });
  };
}
