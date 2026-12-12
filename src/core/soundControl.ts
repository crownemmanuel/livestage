// StageMics messages → what goes on the wire, without touching any socket: OSC for StageMics
// (shared/soundProtocol.ts), every argument a string or int32. StageMics owns the sound desk.
// Pure and free of app imports (only erased type imports), so a Node script can check the mapping.

import type { SoundAppMessage, SoundCatalog } from "./types";
import { SOUND_OSC, SOUND_OSC_REPLY, SOUND_PROTOCOL_VERSION } from "../../shared/soundProtocol";

// ---------------------------------------------------------------- StageMics

export type OscWireArg = { t: "s"; v: string } | { t: "i"; v: number };

const s = (v: string): OscWireArg => ({ t: "s", v });
const i = (v: number): OscWireArg => ({ t: "i", v: Math.round(v) | 0 });

export const SOUND_OP_LABEL: Record<SoundAppMessage["op"], string> = {
  sceneSelect: "Select scene",
  sceneActivate: "Activate scene",
  sceneEnd: "End scene (mute its mics)",
  cueGo: "Go to cue",
  cueNext: "Next cue",
  mic: "Mic live / muted",
  fx: "Voice effect",
  restore: "Restore (re-apply cue)",
  panic: "Panic (mute every mic)",
};

/** Ops that change a single mic outside StageMics' cue list: a track that sent one sends /sound/restore when it stops or jumps. */
export const isSoundMicMessage = (m: { type: string; op?: string }) => m.type === "sound" && (m.op === "mic" || m.op === "fx");

/**
 * The OSC a Sound-app message becomes. `sceneId` fills in a message whose sceneId is null (the scene it
 * belongs to). `protocol` = StageMics' protocol from its hello: a cue id goes out unless it is known to be 1.
 */
export function soundOsc(m: SoundAppMessage, sceneId: string | null, protocol: number | null = null): { address: string; args: OscWireArg[] } {
  const scene = () => {
    const id = ("sceneId" in m && m.sceneId) || sceneId;
    if (!id) throw new Error("No scene for StageMics (pick one, or send it from a cue of a scene)");
    return s(id);
  };
  const who = () => {
    const w = "who" in m ? String(m.who ?? "").trim() : "";
    if (!w) throw new Error("No mic: give a mic number or a character name");
    return s(w);
  };
  switch (m.op) {
    case "sceneSelect":
      return { address: SOUND_OSC.sceneSelect, args: [scene()] };
    case "sceneActivate":
      return { address: SOUND_OSC.sceneActivate, args: [scene()] };
    case "sceneEnd":
      return { address: SOUND_OSC.sceneEnd, args: [] };
    case "cueGo": {
      if (m.cueId && protocol !== 1) return { address: SOUND_OSC.cueGo, args: [scene(), s(m.cueId)] };
      const cue = Math.round(Number(m.cue));
      if (!(cue >= 1)) throw new Error("StageMics cue numbers start at 1");
      return { address: SOUND_OSC.cueGo, args: [scene(), i(cue)] };
    }
    case "cueNext":
      return { address: SOUND_OSC.cueNext, args: [] };
    case "mic":
      return { address: SOUND_OSC.mic, args: [who(), i(m.live ? 1 : 0)] };
    case "fx": {
      const preset = String(m.preset ?? "").trim() || "none";
      return { address: SOUND_OSC.fx, args: [who(), s(preset), ...(m.amount && preset !== "none" ? [s(m.amount)] : [])] };
    }
    case "restore":
      return { address: SOUND_OSC.restore, args: [] };
    case "panic":
      return { address: SOUND_OSC.panic, args: [] };
  }
  throw new Error(`Unknown StageMics op ${(m as { op: string }).op}`);
}

/**
 * What a scene change really sends: with "Activate mics on scene change" off (`activateOnScene === false`), an
 * Activate scene not marked `always` becomes Select scene. Every other message goes out as it is.
 */
export function soundForSetting<T extends SoundAppMessage>(m: T, activateOnScene: boolean | undefined): T | SoundAppMessage {
  if (m.op !== "sceneActivate" || m.always || activateOnScene !== false) return m;
  return { type: "sound", op: "sceneSelect", sceneId: m.sceneId, ...(m.label ? { label: m.label } : {}) };
}

/** `/sound/mic "Joseph" 0`: strings quoted, ints bare. */
export const formatOsc = (address: string, args: OscWireArg[]) => [address, ...args.map((a) => (a.t === "s" ? `"${a.v}"` : String(a.v)))].join(" ");

export const soundPing = (): { address: string; args: OscWireArg[] } => ({ address: SOUND_OSC.ping, args: [i(SOUND_PROTOCOL_VERSION)] });

/**
 * One line for logs and cue lists. `sceneName` turns a scene id into something readable; with the catalog,
 * StageMics' own names ("StageMics: Q5 Interlude 1: Eli · 12 Scene 10 · The Law Stands").
 */
export function describeSound(m: SoundAppMessage, sceneName: (id: string | null) => string = (id) => id ?? "this scene", catalog?: SoundCatalog | null, ownerSceneId?: string | null): string {
  const t = m.op === "sceneSelect" || m.op === "sceneActivate" || m.op === "cueGo" ? soundTarget(m, catalog, ownerSceneId ?? null) : null;
  switch (m.op) {
    case "sceneSelect":
      return `StageMics: select ${t?.text ?? sceneName(m.sceneId)}`;
    case "sceneActivate":
      return `StageMics: activate ${t?.text ?? sceneName(m.sceneId)}${m.always ? " (always)" : ""}`;
    case "cueGo":
      return t?.text ? `StageMics: ${t.text}` : `StageMics: cue ${m.cue} of ${sceneName(m.sceneId)}`;
    case "sceneEnd":
      return "StageMics: end scene";
    case "cueNext":
      return "StageMics: next cue";
    case "mic":
      return `StageMics: ${m.who || "?"} mic ${m.live ? "live" : "muted"}`;
    case "fx":
      return `StageMics: ${m.who || "?"} voice effect ${!m.preset || m.preset === "none" ? "off" : `${m.preset}${m.amount ? ` (${m.amount})` : ""}`}`;
    case "restore":
      return "StageMics: restore";
    case "panic":
      return "StageMics: PANIC (all mics muted)";
  }
  return "StageMics: ?";
}

/** A Sound-app message in the stored shape, from looser input. */
export function normalizeSound(m: Record<string, unknown>): SoundAppMessage {
  const scene = (m.sceneId ?? null) as string | null;
  switch (m.op) {
    case "sceneSelect":
    case "sceneActivate":
      return {
        type: "sound",
        op: m.op,
        sceneId: scene,
        ...(typeof m.label === "string" && m.label ? { label: m.label } : {}),
        ...(m.op === "sceneActivate" && m.always === true ? { always: true } : {}),
      };
    case "cueGo": {
      // cue may be given as a catalog cue id instead of a number.
      const asId = typeof m.cue === "string" && !/^\d+$/.test(m.cue.trim()) ? m.cue.trim() : "";
      const cueId = typeof m.cueId === "string" && m.cueId.trim() ? m.cueId.trim() : asId;
      return { type: "sound", op: "cueGo", sceneId: scene, cue: asId ? 1 : Math.max(1, Math.round(Number(m.cue ?? 1)) || 1), ...(cueId ? { cueId } : {}), ...(typeof m.label === "string" && m.label ? { label: m.label } : {}) };
    }
    case "sceneEnd":
    case "cueNext":
    case "restore":
    case "panic":
      return { type: "sound", op: m.op };
    case "mic":
      return { type: "sound", op: "mic", who: String(m.who ?? ""), live: m.live === true || m.live === 1 || m.live === "1" || m.live === "live" };
    case "fx": {
      const amount = m.amount === "light" || m.amount === "medium" || m.amount === "full" ? m.amount : undefined;
      return { type: "sound", op: "fx", who: String(m.who ?? ""), preset: String(m.preset ?? "none"), ...(amount ? { amount } : {}) };
    }
  }
  throw new Error('sound op must be one of sceneSelect, sceneActivate, sceneEnd, cueGo, cueNext, mic, fx, restore, panic');
}

// ---------------------------------------------------------------- catalog (protocol 2)

/** Ask StageMics for its catalog, answered to `replyPort` (LiveStage's OSC listen port) when given. */
export const soundCatalogRequest = (replyPort: number | null): { address: string; args: OscWireArg[] } => ({ address: SOUND_OSC.catalog, args: replyPort ? [i(replyPort)] : [] });

/** A catalog being received: one UDP message per item, between begin and end. */
export interface SoundCatalogAssembly {
  expect: { revision: number; scenes: number; cues: number };
  catalog: SoundCatalog;
}

/**
 * Feed one catalog reply (an OSC address under /sound/catalog). Returns the assembly so far, and `done`
 * with the catalog when `end` arrives and everything announced came (`incomplete` says what is missing:
 * a UDP packet was lost or StageMics changed in between, so ask again).
 */
export function soundCatalogStep(a: SoundCatalogAssembly | null, address: string, args: (number | string | boolean)[]): { assembly: SoundCatalogAssembly | null; done?: SoundCatalog; incomplete?: string } {
  const t = (k: number) => String(args[k] ?? "");
  const n = (k: number) => Number(args[k]);
  if (address === SOUND_OSC_REPLY.catalogBegin) return { assembly: { expect: { revision: n(0), scenes: n(1), cues: n(2) }, catalog: { revision: n(0), scenes: [] } } };
  if (!a) return { assembly: null };
  const c = a.catalog;
  const scene = (id: string) => c.scenes.find((x) => x.id === id);
  switch (address) {
    case SOUND_OSC_REPLY.catalogScene:
      if (!scene(t(0))) c.scenes.push({ id: t(0), code: t(1), name: t(2), aliases: [], cues: [] });
      break;
    case SOUND_OSC_REPLY.catalogAlias: {
      const sc = scene(t(0));
      if (sc && t(1) && !sc.aliases.includes(t(1))) sc.aliases.push(t(1));
      break;
    }
    case SOUND_OSC_REPLY.catalogCue: {
      const sc = scene(t(0));
      if (sc && !sc.cues.some((x) => x.id === t(2))) sc.cues.push({ number: n(1), id: t(2), label: t(3) });
      break;
    }
    case SOUND_OSC_REPLY.catalogEnd: {
      const e = a.expect;
      const cues = c.scenes.reduce((k, x) => k + x.cues.length, 0);
      const short: string[] = [];
      if (n(0) !== e.revision) short.push(`revision changed (${e.revision} → ${n(0)})`);
      if (c.scenes.length !== e.scenes) short.push(`${c.scenes.length}/${e.scenes} scenes`);
      if (cues !== e.cues) short.push(`${cues}/${e.cues} cues`);
      if (short.length) return { assembly: null, incomplete: short.join(", ") };
      for (const x of c.scenes) x.cues.sort((p, q) => p.number - q.number);
      return { assembly: null, done: c };
    }
  }
  return { assembly: a };
}

type SoundScene = SoundCatalog["scenes"][number];
const lower = (x: string) => x.trim().toLowerCase();

/** A StageMics scene by its id, a LiveStage scene id it stands for (alias), its code or its name. */
export function findSoundScene(c: SoundCatalog | null | undefined, ref: string | null): SoundScene | null {
  const r = (ref ?? "").trim();
  if (!c || !r) return null;
  return c.scenes.find((x) => x.id === r) ?? c.scenes.find((x) => x.aliases.includes(r)) ?? c.scenes.find((x) => x.code === r) ?? c.scenes.find((x) => lower(x.name) === lower(r)) ?? null;
}

/** A cue of a StageMics scene by id, else by 1-based number. */
export function findSoundCue(sc: SoundScene | null, cueId: string | undefined, cue: number | undefined) {
  if (!sc) return null;
  if (cueId) return sc.cues.find((x) => x.id === cueId) ?? null;
  return cue ? (sc.cues.find((x) => x.number === cue) ?? null) : null;
}

/** "12 Scene 10 · The Law Stands" */
export const soundSceneLabel = (sc: SoundScene) => [sc.code, sc.name].filter(Boolean).join(" ");
/** "Q5 Interlude 1: Eli" */
export const soundCueLabel = (e: SoundScene["cues"][number]) => `Q${e.number} ${e.label}`.trim();

/**
 * What a scene / cue message points at in StageMics' words, and what is missing from the catalog.
 * A null sceneId is the scene the cue belongs to (`ownerSceneId`, a LiveStage scene id). Without a
 * catalog, the label kept when it was picked (if any).
 */
export function soundTarget(m: SoundAppMessage, c: SoundCatalog | null | undefined, ownerSceneId: string | null): { text: string | null; missing: string | null } {
  if (m.op !== "sceneSelect" && m.op !== "sceneActivate" && m.op !== "cueGo") return { text: null, missing: null };
  if (!c) return { text: m.label ?? null, missing: null };
  const ref = m.sceneId ?? ownerSceneId;
  if (!ref) return { text: m.label ?? null, missing: null };
  const sc = findSoundScene(c, ref);
  if (!sc) return { text: m.label ?? null, missing: m.sceneId ? `scene "${m.sceneId}" is not in StageMics` : "this scene has no StageMics scene" };
  if (m.op !== "cueGo") return { text: soundSceneLabel(sc), missing: null };
  const e = findSoundCue(sc, m.cueId, m.cue);
  if (!e) return { text: m.label ?? null, missing: m.cueId ? `cue "${m.cueId}" is not in StageMics' ${sc.name}` : `${sc.name} has no Q${m.cue}` };
  return { text: `${soundCueLabel(e)} · ${soundSceneLabel(sc)}`, missing: null };
}

/**
 * Point a scene / cue message at StageMics' own ids: its scene (a LiveStage id or a null sceneId goes
 * through the aliases, `ownerSceneId` being the scene the cue belongs to), its cue id (from the id or
 * the number), the number kept in step, and the names in `label`. What the catalog does not know stays.
 */
export function resolveSoundWithCatalog(m: SoundAppMessage, c: SoundCatalog | null | undefined, ownerSceneId: string | null = null): SoundAppMessage {
  if (!c || (m.op !== "sceneSelect" && m.op !== "sceneActivate" && m.op !== "cueGo")) return m;
  const sc = findSoundScene(c, m.sceneId ?? ownerSceneId);
  if (!sc) return m;
  if (m.op !== "cueGo") return { ...m, sceneId: sc.id, label: soundSceneLabel(sc) };
  const e = findSoundCue(sc, m.cueId, m.cue);
  if (!e) return { ...m, sceneId: sc.id };
  return { ...m, sceneId: sc.id, cue: e.number, cueId: e.id, label: `${soundCueLabel(e)} · ${soundSceneLabel(sc)}` };
}

// ---------------------------------------------------------------- restore after a track stops or jumps

/** Where live media that moved a mic through StageMics was at the last check (engine/operator.ts). */
export interface MicMove {
  /** The live scene run (SceneRuntime.key) and this playthrough of the media (changes on restart / new clip). */
  rtKey: string;
  run: string;
  /** Media seconds, and where it ends by itself (null = loops or unknown). */
  pos: number;
  end: number | null;
  /** Scene time and wall time (ms) of the check, to tell a scrub from playback; scene clock held? */
  t: number;
  wall: number;
  paused: boolean;
}

/** A scene-clock jump bigger than this between two checks is a scrub, not playback. */
export const MIC_JUMP_MS = 250;

/**
 * What became of media that moved a mic: "keep" (still playing normally), "finished" (played to its
 * natural end: nothing to undo), or why StageMics should restore its cue ("stopped", "restarted",
 * "jumped", "another scene was taken"). `now.run` is null when the media is not playing any more.
 */
export function micMoveVerdict(w: MicMove, now: Omit<MicMove, "run"> & { run: string | null }): "keep" | "finished" | "stopped" | "restarted" | "jumped" | "another scene was taken" {
  const ended = (pos: number) => w.end !== null && w.end > 0 && pos >= w.end - 0.05;
  const dt = now.t - w.t;
  const dw = now.wall - w.wall;
  let reason: "stopped" | "restarted" | "jumped" | "another scene was taken" | null = null;
  if (now.rtKey !== w.rtKey) reason = "another scene was taken";
  else if (now.run === null) reason = "stopped";
  else if (now.run !== w.run) reason = "restarted";
  // Scrubbing moves the scene clock backwards, or forwards by more than the time that passed. Holding
  // stops it (a hold and resume between two checks only makes it lag, which is not a jump).
  else if (dt < -1 || dt > dw + MIC_JUMP_MS) reason = "jumped";
  // Played to its natural end: nothing left to undo. For a stop or restart, project the last check to now
  // (it may have been a while ago); a jump is judged from where it jumped.
  const finished = !reason || reason === "jumped" ? ended(w.pos) : ended(w.pos + Math.max(0, dt) / 1000);
  if (finished) return "finished";
  return reason ?? "keep";
}
