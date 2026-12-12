// StageMics link: OSC commands to StageMics (it owns the mics and the desk), and its
// replies. Pings leave from LiveStage's OSC listen port (when listening), so StageMics'
// /sound/hello and mic/cue state come back to that port and show here.

import { create } from "zustand";
import { isTauri } from "@/core/platform";
import { formatOsc, soundCatalogRequest, soundCatalogStep, soundForSetting, soundOsc, soundPing, type OscWireArg, type SoundCatalogAssembly } from "@/core/soundControl";
import type { IoSettings, SoundAppMessage, SoundCatalog } from "@/core/types";
import { useProject } from "@/store/project";
import { SOUND_OSC_REPLY } from "../../shared/soundProtocol";

interface SoundAppStore {
  /** Last ping sent (ms), or 0. */
  pingedAt: number;
  pingError: string | null;
  /** Last /sound/hello. catalogRevision null = a StageMics without the catalog (protocol 1). */
  hello: { at: number; protocol: number; appVersion: string; deskConnected: boolean; from: string; catalogRevision: number | null; /** 5th value: StageMics' operator took over by hand and it ignores remote show commands (ours too). */ manualTakeover: boolean } | null;
  /** Mic states StageMics reported (/sound/state/mic), by mic number. */
  mics: Record<number, { name: string; live: boolean }>;
  /** Its active scene and cue (/sound/state/cue). */
  cue: { sceneId: string; cue: number } | null;
  /** The catalog (scenes and cues): "loading" while it arrives, "unsupported" for a StageMics before protocol 2. */
  catalogState: "none" | "loading" | "ok" | "unsupported" | "failed";
  catalogAt: number;
}

export const useSoundApp = create<SoundAppStore>(() => ({ pingedAt: 0, pingError: null, hello: null, mics: {}, cue: null, catalogState: "none", catalogAt: 0 }));

/** The catalog cues pick from: the one last read from StageMics, kept in the show file. */
export const soundCatalog = (): SoundCatalog | null => useProject.getState().project.io?.sound?.catalog ?? null;

type Log = (dir: "in" | "out" | "info" | "error", text: string) => void;
let log: Log = () => {};

const PING_EVERY_MS = 5000;
/** StageMics counts as answering when its hello is younger than this. */
export const SOUND_ALIVE_MS = 12_000;

const settings = () => useProject.getState().project.io;

async function oscSend(s: IoSettings["sound"], address: string, args: OscWireArg[], fromListener = false) {
  if (!isTauri) throw new Error("OSC needs the desktop app");
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("osc_send", { host: s.host, port: s.port, address, args, fromListener });
}

/** Ask StageMics to say hello (quietly: pings are not logged). */
export async function pingSoundApp(): Promise<void> {
  const io = settings();
  if (!io?.sound?.enabled) return;
  const { address, args } = soundPing();
  try {
    await oscSend(io.sound, address, args, io.osc.enabled);
    useSoundApp.setState({ pingedAt: Date.now(), pingError: null });
  } catch (e) {
    if (useSoundApp.getState().pingError !== String(e)) log("error", `StageMics ping: ${String(e)}`);
    useSoundApp.setState({ pingError: String(e) });
  }
}

/** Whether StageMics answered recently: "answering", "sent" (no reply seen; OSC listen may be off), "off". */
export function soundAppReach(): "off" | "answering" | "sent" | "error" {
  const io = settings();
  if (!io?.sound?.enabled) return "off";
  const s = useSoundApp.getState();
  if (s.hello && Date.now() - s.hello.at < SOUND_ALIVE_MS) return "answering";
  if (s.pingError) return "error";
  return "sent";
}

/** StageMics' protocol from its last hello (null = not heard from). */
export const soundProtocol = (): number | null => useSoundApp.getState().hello?.protocol ?? null;

/** Send a command to StageMics. `sceneId` is the scene the cue or marker belongs to. Returns what went out. */
export async function sendSoundApp(m: SoundAppMessage, sceneId: string | null): Promise<string> {
  const io = settings();
  if (!io?.sound?.enabled) throw new Error("StageMics link is off (Settings → StageMics)");
  // "Activate mics on scene change" off: a scene change only selects the scene (music scenes are marked always).
  const sent = soundForSetting(m, io.sound.activateOnScene);
  const { address, args } = soundOsc(sent, sceneId, soundProtocol());
  await oscSend(io.sound, address, args, io.osc.enabled);
  const note = sent !== m ? " (select only: Activate mics on scene change is off)" : "";
  return `${formatOsc(address, args)} → ${io.sound.host}:${io.sound.port}${note}`;
}

// ---------------------------------------------------------------- catalog

const linkKey = () => {
  const io = settings();
  return io?.sound ? `${io.sound.host}:${io.sound.port}` : "";
};
let assembly: SoundCatalogAssembly | null = null;
/** Retries for the revision being fetched (a lost UDP packet makes a catalog incomplete). */
let attempts = { revision: -1, n: 0 };
const CATALOG_RETRIES = 3;
const CATALOG_TIMEOUT_MS = 3000;

/** Ask StageMics for its catalog (quietly). Answers come back to the OSC listen port. */
export async function requestSoundCatalog(): Promise<void> {
  const io = settings();
  if (!io?.sound?.enabled) return;
  const { address, args } = soundCatalogRequest(io.osc.enabled ? io.osc.listenPort : null);
  assembly = null;
  useSoundApp.setState({ catalogState: "loading", catalogAt: Date.now() });
  try {
    await oscSend(io.sound, address, args, io.osc.enabled);
  } catch (e) {
    useSoundApp.setState({ catalogState: "failed" });
    log("error", `StageMics catalog: ${String(e)}`);
  }
}

/** On every hello: fetch the catalog when StageMics' revision is not the one held (or a fetch stalled). */
function followCatalog(revision: number | null) {
  const s = useSoundApp.getState();
  if (revision === null) {
    if (s.catalogState !== "unsupported") useSoundApp.setState({ catalogState: "unsupported" });
    return;
  }
  const held = soundCatalog();
  if (held?.revision === revision && held.from === linkKey()) {
    if (s.catalogState !== "ok") useSoundApp.setState({ catalogState: "ok" });
    return;
  }
  if (s.catalogState === "loading" && Date.now() - s.catalogAt < CATALOG_TIMEOUT_MS) return;
  if (attempts.revision !== revision) attempts = { revision, n: 0 };
  if (attempts.n >= CATALOG_RETRIES) {
    if (s.catalogState !== "failed") useSoundApp.setState({ catalogState: "failed" });
    return;
  }
  attempts.n++;
  void requestSoundCatalog();
}

function catalogReply(address: string, args: (number | string | boolean)[]) {
  const step = soundCatalogStep(assembly, address, args);
  assembly = step.assembly;
  if (step.incomplete) {
    log("info", `StageMics catalog came back incomplete (${step.incomplete}); asking again`);
    useSoundApp.setState({ catalogState: "none" });
    if (attempts.n < CATALOG_RETRIES) {
      attempts.n++;
      void requestSoundCatalog();
    } else useSoundApp.setState({ catalogState: "failed" });
    return;
  }
  if (!step.done) return;
  const c = { ...step.done, from: linkKey() };
  // Kept in the show file so cues can be picked while StageMics is off; written only when it changed.
  const changed = JSON.stringify(soundCatalog()) !== JSON.stringify(c);
  if (changed)
    useProject.getState().update((p) => {
      if (p.io?.sound) p.io.sound.catalog = c;
    });
  attempts = { revision: c.revision, n: 0 };
  useSoundApp.setState({ catalogState: "ok", catalogAt: Date.now() });
  if (changed) log("info", `StageMics catalog: ${c.scenes.length} scenes, ${c.scenes.reduce((n, x) => n + x.cues.length, 0)} cues (revision ${c.revision})`);
}

/** Handle an incoming OSC message if it is one of StageMics' replies. */
export function handleSoundReply(address: string, args: (number | string | boolean)[], from?: string): boolean {
  if (!address.startsWith("/sound/")) return false;
  const num = (v: unknown) => (typeof v === "number" ? v : typeof v === "boolean" ? Number(v) : Number(v ?? NaN));
  if (address === SOUND_OSC_REPLY.hello) {
    const first = !useSoundApp.getState().hello || Date.now() - useSoundApp.getState().hello!.at > SOUND_ALIVE_MS;
    const catalogRevision = args.length > 3 && Number.isFinite(num(args[3])) ? num(args[3]) : null;
    useSoundApp.setState({ hello: { at: Date.now(), protocol: num(args[0]), appVersion: String(args[1] ?? ""), deskConnected: num(args[2]) === 1, from: from ?? "", catalogRevision, manualTakeover: args.length > 4 && num(args[4]) === 1 } });
    if (first) log("info", `StageMics answered (v${String(args[1] ?? "?")}, desk ${num(args[2]) === 1 ? "connected" : "not connected"})`);
    followCatalog(catalogRevision);
    return true;
  }
  if (address.startsWith("/sound/catalog/")) {
    catalogReply(address, args);
    return true;
  }
  if (address === SOUND_OSC_REPLY.mic) {
    const mic = num(args[0]);
    if (Number.isFinite(mic)) useSoundApp.setState((s) => ({ mics: { ...s.mics, [mic]: { name: String(args[1] ?? ""), live: num(args[2]) === 1 } } }));
    return true;
  }
  if (address === SOUND_OSC_REPLY.cue) {
    const cue = num(args[1]);
    useSoundApp.setState({ cue: cue > 0 ? { sceneId: String(args[0] ?? ""), cue } : null });
    return true;
  }
  return false;
}

/** Ping StageMics while it is switched on. Returns a cleanup. */
export function startSoundApp(logger: Log): () => void {
  log = logger;
  let lastKey = "";
  const follow = () => {
    const st = useProject.getState();
    if (!st.loaded) return;
    const io = st.project.io;
    const key = io?.sound?.enabled ? `${io.sound.host}:${io.sound.port}:${io.osc.enabled}` : "";
    if (key === lastKey) return;
    lastKey = key;
    useSoundApp.setState({ hello: null, pingError: null, mics: {}, cue: null, catalogState: "none", catalogAt: 0 });
    attempts = { revision: -1, n: 0 };
    if (key) void pingSoundApp();
  };
  const unsub = useProject.subscribe(follow);
  follow();
  const timer = setInterval(() => void pingSoundApp(), PING_EVERY_MS);
  return () => {
    unsub();
    clearInterval(timer);
  };
}
