// Fader controller ("control surface"): a MIDI box with faders, knobs and buttons that rides the live
// mixer's levels (ProgramState.mix, the same trims as Show Mode's Live audio panel). Built for the Donner
// STARRYCTRL (a Mackie Control style box: faders send pitch bend on channels 1-8, knobs relative CC 16-23,
// strip buttons notes), and any controller can be learned instead.
//
// Each strip drives one target: a kind of sound (music, voice, ambience, effects, other sounds, video
// sound), every source (master), one surround speaker (everything sent to it), the Nth source playing (in the order Live audio lists them) or one named
// source. A strip over several sources moves them together and keeps their balance (like a VCA): the
// strip's level is the loudest of them.
//
// Pickup (soft takeover): after the level changed elsewhere (a new sound with its own saved level, the
// on-screen fader, an agent, the master), a fader only takes over once it reaches or crosses the level,
// so the sound never jumps. The controller has no motors; its fader lights show where the level is (we
// send each strip's level back on the fader's own message), and the Mute / Solo lights follow the state.
//
// Mute and solo work through the trims, like the Live audio panel's mute: muted sources sit at 0 until
// unmuted. Solo mutes everything outside the soloed strips and gives it back when released (a source that
// stops playing meanwhile gets its level back at once, so no saved level stays at 0 by mistake).
//
// The setup belongs to this computer (localStorage), never to the show file. Only the operator window runs
// the engine (startSurface); the Settings dialog and the agent change the setup through setSurfaceSettings.
// Its own MIDI ports (Rust: midi_surface_open), apart from show-control MIDI (engine/io.ts).

import { create } from "zustand";
import { isTauri } from "@/core/platform";
import type { IoAction, SpeakerId } from "@/core/types";
import { sceneNow } from "@/core/clock";
import { nextCueIsAuto } from "@/core/runtime";
import { mixLevel, useShow } from "@/store/show";
import { liveAudioSources, type MixSource } from "./mixer";
import { isSpeakerId, SPEAKER_IDS, speakerLabel, speakerLevel, speakerMixKey } from "./speakers";
import { dispatchIoAction, ioLog, useIo } from "./io";

// ---------------------------------------------------------------- setup

export const SURFACE_GROUPS = ["music", "voice", "ambience", "sfx", "other", "video"] as const;
export type SurfaceGroup = (typeof SURFACE_GROUPS)[number];

/** What a strip rides. */
export type SurfaceTarget =
  /** Every playing source of these kinds. */
  | { type: "group"; groups: SurfaceGroup[] }
  | { type: "master" }
  /** One surround speaker's level: everything sent to it (Settings → Audio → Surround speakers). */
  | { type: "speaker"; speaker: SpeakerId }
  /** The Nth source playing (0-based), in the order the Live audio panel lists them. */
  | { type: "slot"; index: number }
  /** One source by mixer key ("sound:<assetId>" or a component id), when it plays. */
  | { type: "source"; key: string; name?: string };

/** One hardware control. Channels are 0-based (MIDI channel 1 = 0). */
export type SurfaceControl =
  | { type: "pitchbend"; channel: number }
  | { type: "cc"; channel: number; cc: number; mode: "absolute" | "relative" }
  | { type: "note"; channel: number; note: number };

export interface SurfaceStrip {
  id: string;
  /** Shown in Settings; unset = named after the target. */
  label?: string;
  target: SurfaceTarget | null;
  /** The fader or knob that sets the level. */
  level: SurfaceControl | null;
  mute: SurfaceControl | null;
  solo: SurfaceControl | null;
  /** A light that is on while the strip has sound playing (the STARRYCTRL's □ select button). */
  active: SurfaceControl | null;
}

/** A button that runs a show action (GO, take live, previous / next scene...). */
export interface SurfaceButton {
  id: string;
  control: SurfaceControl | null;
  action: IoAction;
}

export interface SurfaceSettings {
  enabled: boolean;
  /** MIDI port names (the STARRYCTRL shows two, "-Master" and "-Private", that send the same: open one). */
  input: string | null;
  output: string | null;
  /** Soft takeover: a fader only takes over once it reaches the level. */
  pickup: boolean;
  /** Send levels and button states back to the controller's lights. */
  feedback: boolean;
  strips: SurfaceStrip[];
  buttons: SurfaceButton[];
  /** A light that is on while the next cue waits for GO (a manual cue): R on strip 1 by default. */
  goLight: SurfaceControl | null;
}

export const GROUP_LABEL: Record<SurfaceGroup, string> = {
  music: "Music",
  voice: "Voice",
  ambience: "Ambience",
  sfx: "Effects",
  other: "Other sounds",
  video: "Video sound",
};

const KEY = "sls.surface";

/** The STARRYCTRL's controls in DAW mode (Mackie Control numbers, channel 1 unless said). */
export const STARRYCTRL = {
  /** Strip i: fader = pitch bend on channel i; knob = relative CC 16+i; buttons = notes. */
  knobCc: 16,
  rec: 0,
  solo: 8,
  mute: 16,
  select: 24,
  /** Bottom row, left to right, and SHIFT. */
  keys: [
    { note: 94, name: "Play" },
    { note: 93, name: "Stop" },
    { note: 95, name: "Record" },
    { note: 91, name: "Rewind" },
    { note: 92, name: "Fast forward" },
    { note: 46, name: "Previous 8" },
    { note: 47, name: "Next 8" },
    { note: 96, name: "Up" },
    { note: 97, name: "Down" },
    { note: 98, name: "Left" },
    { note: 99, name: "Right" },
  ],
  /** SHIFT sends nothing: the controller keeps it for its own combinations (Shift + ◀ / ▶ = mode). */
  shift: null,
};

/** STARRYCTRL layout: faders 1-5 = music, ambience, voice + video sound, effects, other; 6 = Back 1 (back left) speaker, 7 = Back 2 (back right), 8 = master; knobs = each source playing; □ lights while a strip has sound. */
export function defaultSurfaceStrips(): SurfaceStrip[] {
  const faders: (SurfaceTarget | null)[] = [
    { type: "group", groups: ["music"] },
    { type: "group", groups: ["ambience"] },
    { type: "group", groups: ["voice", "video"] },
    { type: "group", groups: ["sfx"] },
    { type: "group", groups: ["other"] },
    { type: "speaker", speaker: "back1" },
    { type: "speaker", speaker: "back2" },
    { type: "master" },
  ];
  const strips: SurfaceStrip[] = faders.map((target, i) => ({
    id: `fader${i + 1}`,
    target,
    level: { type: "pitchbend", channel: i },
    mute: { type: "note", channel: 0, note: STARRYCTRL.mute + i },
    solo: { type: "note", channel: 0, note: STARRYCTRL.solo + i },
    active: { type: "note", channel: 0, note: STARRYCTRL.select + i },
  }));
  for (let i = 0; i < 8; i++)
    strips.push({ id: `knob${i + 1}`, target: { type: "slot", index: i }, level: { type: "cc", channel: 0, cc: STARRYCTRL.knobCc + i, mode: "relative" }, mute: null, solo: null, active: null });
  return strips;
}

/** Play = GO, Record (●, red) = take live, Up / Down = previous / next scene in preview. (SHIFT sends no MIDI.) */
export function defaultSurfaceButtons(): SurfaceButton[] {
  const note = (n: number): SurfaceControl => ({ type: "note", channel: 0, note: n });
  return [
    { id: "play", control: note(94), action: { type: "go" } },
    { id: "take", control: note(95), action: { type: "takeSelected" } },
    { id: "up", control: note(96), action: { type: "selectPrev" } },
    { id: "down", control: note(97), action: { type: "selectNext" } },
  ];
}

export function defaultSurfaceSettings(): SurfaceSettings {
  return { enabled: false, input: null, output: null, pickup: true, feedback: true, strips: defaultSurfaceStrips(), buttons: defaultSurfaceButtons(), goLight: { type: "note", channel: 0, note: STARRYCTRL.rec } };
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const int7 = (v: unknown, max = 127) => (Number.isInteger(v) && (v as number) >= 0 && (v as number) <= max ? (v as number) : null);

export function normalizeTarget(v: unknown): SurfaceTarget | null {
  if (!isObj(v)) return null;
  if (v.type === "master") return { type: "master" };
  if (v.type === "speaker") {
    if (isSpeakerId(v.speaker)) return { type: "speaker", speaker: v.speaker };
    throw new Error(`Bad speaker ${JSON.stringify(v.speaker)}: ${SPEAKER_IDS.join(", ")}.`);
  }
  if (v.type === "group") {
    const list = Array.isArray(v.groups) ? v.groups : [v.group];
    const groups = SURFACE_GROUPS.filter((g) => list.includes(g));
    if (groups.length && groups.length === new Set(list).size) return { type: "group", groups };
  }
  if (v.type === "slot" && int7(v.index, 63) !== null) return { type: "slot", index: v.index as number };
  if (v.type === "source" && typeof v.key === "string" && v.key) return { type: "source", key: v.key, ...(typeof v.name === "string" ? { name: v.name } : {}) };
  throw new Error(`Bad strip target ${JSON.stringify(v)}: {type:"group",groups:[${SURFACE_GROUPS.map((g) => `"${g}"`).join("|")}, ...]}, {type:"master"}, {type:"speaker",speaker:"back1"}, {type:"slot",index} or {type:"source",key}.`);
}

export function normalizeControl(v: unknown): SurfaceControl | null {
  if (!isObj(v)) return null;
  const channel = int7(v.channel, 15);
  if (channel === null) throw new Error(`Bad control ${JSON.stringify(v)}: channel 0..15 (0 = MIDI channel 1).`);
  if (v.type === "pitchbend") return { type: "pitchbend", channel };
  if (v.type === "cc" && int7(v.cc) !== null) return { type: "cc", channel, cc: v.cc as number, mode: v.mode === "relative" ? "relative" : "absolute" };
  if (v.type === "note" && int7(v.note) !== null) return { type: "note", channel, note: v.note as number };
  throw new Error(`Bad control ${JSON.stringify(v)}: {type:"pitchbend",channel}, {type:"cc",channel,cc,mode:"absolute"|"relative"} or {type:"note",channel,note}.`);
}

function normalizeStrip(v: unknown, i: number): SurfaceStrip {
  if (!isObj(v)) throw new Error(`Strip ${i + 1} is not an object.`);
  return {
    id: typeof v.id === "string" && v.id ? v.id : `strip${i + 1}`,
    ...(typeof v.label === "string" && v.label.trim() ? { label: v.label.trim() } : {}),
    target: normalizeTarget(v.target),
    level: normalizeControl(v.level),
    mute: normalizeControl(v.mute),
    solo: normalizeControl(v.solo),
    active: normalizeControl(v.active),
  };
}

const ACTION_TYPES: IoAction["type"][] = ["go", "back", "take", "takeNext", "takeSelected", "fireCue", "blackout", "standby", "freeze", "select", "selectNext", "selectPrev"];

export function normalizeAction(v: unknown): IoAction {
  if (!isObj(v) || !ACTION_TYPES.includes(v.type as IoAction["type"])) throw new Error(`Bad button action ${JSON.stringify(v)}: {type: ${ACTION_TYPES.join("|")}} (take/select: sceneId; fireCue: sceneId, index; blackout/standby: on; freeze: op).`);
  const t = v.type as IoAction["type"];
  if ((t === "take" || t === "select" || t === "fireCue") && typeof v.sceneId !== "string") throw new Error(`Button action ${t} needs sceneId.`);
  if (t === "take" || t === "select") return { type: t, sceneId: v.sceneId as string };
  if (t === "fireCue") return { type: t, sceneId: v.sceneId as string, index: Number.isInteger(v.index) ? (v.index as number) : 0 };
  if (t === "blackout" || t === "standby") return { type: t, on: v.on === true || v.on === false ? v.on : "toggle" };
  if (t === "freeze") return { type: t, op: v.op === "pause" || v.op === "resume" ? v.op : "toggle" };
  return { type: t } as IoAction;
}

function normalizeButton(v: unknown, i: number): SurfaceButton {
  if (!isObj(v)) throw new Error(`Button ${i + 1} is not an object.`);
  return { id: typeof v.id === "string" && v.id ? v.id : `button${i + 1}`, control: normalizeControl(v.control), action: normalizeAction(v.action) };
}

/** A whole setup from stored or agent JSON (throws on a bad strip). */
export function normalizeSurfaceSettings(v: unknown): SurfaceSettings {
  const d = defaultSurfaceSettings();
  if (!isObj(v)) return d;
  const strips = Array.isArray(v.strips) ? v.strips.map(normalizeStrip) : d.strips;
  const ids = new Set<string>();
  const buttons = Array.isArray(v.buttons) ? v.buttons : [];
  for (const s of [...strips, ...buttons.map((b, i) => ({ id: isObj(b) && typeof b.id === "string" ? b.id : `button${i + 1}` }))]) {
    if (ids.has(s.id)) throw new Error(`Two strips have the id "${s.id}".`);
    ids.add(s.id);
  }
  return {
    enabled: typeof v.enabled === "boolean" ? v.enabled : d.enabled,
    input: typeof v.input === "string" && v.input ? v.input : null,
    output: typeof v.output === "string" && v.output ? v.output : null,
    pickup: typeof v.pickup === "boolean" ? v.pickup : d.pickup,
    feedback: typeof v.feedback === "boolean" ? v.feedback : d.feedback,
    strips,
    buttons: Array.isArray(v.buttons) ? v.buttons.map(normalizeButton) : d.buttons,
    goLight: "goLight" in v ? normalizeControl(v.goLight) : d.goLight,
  };
}

const SPEAKERS_ADDED = "sls.surface.speakers";

function loadSettings(): SurfaceSettings {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return defaultSurfaceSettings();
    const s = normalizeSurfaceSettings(JSON.parse(raw));
    // Setups saved before speaker faders: faders 6 and 7, when unused, become Back 1 and Back 2 (once).
    if (!localStorage.getItem(SPEAKERS_ADDED)) {
      localStorage.setItem(SPEAKERS_ADDED, "1");
      const fill = (id: string, speaker: SpeakerId) => {
        const st = s.strips.find((x) => x.id === id);
        if (st && !st.target) st.target = { type: "speaker", speaker };
      };
      fill("fader6", "back1");
      fill("fader7", "back2");
      localStorage.setItem(KEY, JSON.stringify(s));
    }
    return s;
  } catch {
    return defaultSurfaceSettings();
  }
}

export type SurfaceSlot = "level" | "mute" | "solo" | "active";

interface SurfaceStore {
  settings: SurfaceSettings;
  status: "off" | "open" | "error";
  error: string | null;
  /** The control being learned: the next message from the controller is assigned to it (slot "button": a button's id). */
  learning: { stripId: string; slot: SurfaceSlot | "button" } | null;
  /** The last message from the controller (for Settings). */
  lastIn: { text: string; at: number } | null;
}

export const useSurface = create<SurfaceStore>(() => ({ settings: loadSettings(), status: "off", error: null, learning: null, lastIn: null }));

export const getSurfaceSettings = () => useSurface.getState().settings;

export function setSurfaceSettings(next: SurfaceSettings) {
  const settings = normalizeSurfaceSettings(next);
  try {
    localStorage.setItem(KEY, JSON.stringify(settings));
  } catch {
    /* private window: kept for this session */
  }
  useSurface.setState({ settings });
}

/** Change the setup in place (a draft copy). */
export function updateSurfaceSettings(fn: (s: SurfaceSettings) => void) {
  const draft = structuredClone(getSurfaceSettings());
  fn(draft);
  setSurfaceSettings(draft);
}

// Another window (Settings opened there) changed the setup.
if (typeof window !== "undefined") {
  window.addEventListener("storage", (e) => {
    if (e.key === KEY) useSurface.setState({ settings: loadSettings() });
  });
}

/** The controller's ports among the ones listed: a STARRYCTRL / SMC-Mixer (its "Master" port first). */
export function suggestSurfacePort(names: string[]): string | null {
  const hits = names.filter((n) => /starryctrl|smc-mixer/i.test(n));
  return hits.find((n) => /master/i.test(n)) ?? hits[0] ?? null;
}

// ---------------------------------------------------------------- describing

export function targetLabel(t: SurfaceTarget | null): string {
  if (!t) return "Not used";
  if (t.type === "master") return "Master (everything)";
  if (t.type === "speaker") return `${speakerLabel(t.speaker)} speaker`;
  if (t.type === "group") return t.groups.map((g) => GROUP_LABEL[g]).join(" + ");
  if (t.type === "slot") return `Playing #${t.index + 1}`;
  return t.name ?? t.key;
}

export const stripLabel = (s: SurfaceStrip) => s.label ?? targetLabel(s.target);

export function controlLabel(c: SurfaceControl | null): string {
  if (!c) return "—";
  const ch = `ch ${c.channel + 1}`;
  if (c.type === "pitchbend") return `Fader ${ch}`;
  if (c.type === "cc") return `${c.mode === "relative" ? "Knob " : ""}CC ${c.cc} ${ch}`;
  return `Note ${c.note} ${ch}`;
}

// ---------------------------------------------------------------- the mixing

const EPS = 0.0005;
/** How close a fader must come to the level to take over without crossing it. */
const PICKUP_NEAR = 0.02;
/** Relative knob: level change per click. */
const KNOB_STEP = 0.02;

const groupOf = (s: MixSource): SurfaceGroup => (s.kind !== "sound" ? "video" : ((s.role as SurfaceGroup | null) ?? "other"));
const knownGroup = (s: MixSource): SurfaceGroup => {
  const g = groupOf(s);
  return (SURFACE_GROUPS as readonly string[]).includes(g) ? g : "other";
};

function membersOf(t: SurfaceTarget | null, sources: MixSource[]): MixSource[] {
  if (!t) return [];
  if (t.type === "master") return sources;
  // A speaker is always there, playing or not: its fader works at any time.
  if (t.type === "speaker") {
    const key = speakerMixKey(t.speaker);
    return [{ key, kind: "speaker", name: `${speakerLabel(t.speaker)} speaker`, level: speakerLevel(t.speaker), designed: 1 }];
  }
  if (t.type === "group") return sources.filter((s) => t.groups.includes(knownGroup(s)));
  if (t.type === "slot") return sources[t.index] ? [sources[t.index]] : [];
  return sources.filter((s) => s.key === t.key);
}

const levelOf = (members: MixSource[]) => members.reduce((m, s) => Math.max(m, s.level), 0);
const clamp01 = (v: number) => Math.min(1, Math.max(0, v));

interface StripState {
  /** Where the hardware fader is (0..1), when it has moved since start. */
  phys: number | null;
  /** The fader has taken over (pickup). */
  picked: boolean;
  /** The level this strip left it at: a different level means it was changed elsewhere. */
  expected: number | null;
  /** Each member's share of the loudest, kept while the strip is at 0 so the balance comes back. */
  ratios: Map<string, number>;
}
const strips = new Map<string, StripState>();
const stripState = (id: string) => {
  let s = strips.get(id);
  if (!s) strips.set(id, (s = { phys: null, picked: false, expected: null, ratios: new Map() }));
  return s;
};

/** Levels before a mute, per mixer key (so unmute brings each back). */
const beforeMute = new Map<string, number>();
/** Soloed strip ids, and the levels solo took away (mixer key → level). */
const soloed = new Set<string>();
const soloTaken = new Map<string, number>();

const setMix = (key: string, level: number | null) => useShow.getState().setMix(key, level);

/** Set the strip's sources so the loudest is at `v`, keeping their balance. Returns the new strip level. */
function applyLevel(st: StripState, members: MixSource[], v: number): number {
  const L = levelOf(members);
  if (L > EPS) {
    st.ratios = new Map(members.map((m) => [m.key, m.level / L]));
  }
  let top = 0;
  for (const m of members) {
    const r = st.ratios.get(m.key) ?? 1;
    const next = clamp01(v * r);
    top = Math.max(top, next);
    if (Math.abs(next - m.level) > EPS) setMix(m.key, next);
    // A source raised by hand is no longer held by solo.
    if (next > EPS) soloTaken.delete(m.key);
  }
  return top;
}

/** A level control moved: absolute value 0..1, or a relative step. */
function levelMoved(strip: SurfaceStrip, value: { abs: number } | { rel: number }) {
  const st = stripState(strip.id);
  const sources = liveAudioSources();
  const members = membersOf(strip.target, sources);
  const settings = getSurfaceSettings();
  if ("rel" in value) {
    if (!members.length) return;
    st.expected = applyLevel(st, members, clamp01(levelOf(members) + value.rel));
    st.picked = true;
    return;
  }
  const v = value.abs;
  const prev = st.phys;
  st.phys = v;
  if (!members.length) {
    st.picked = false;
    return;
  }
  const L = levelOf(members);
  if (settings.pickup && !st.picked) {
    const crossed = prev !== null && (prev - L) * (v - L) <= 0;
    if (!crossed && Math.abs(v - L) > PICKUP_NEAR) return;
    st.picked = true;
  }
  st.expected = applyLevel(st, members, v);
}

function mutePressed(strip: SurfaceStrip) {
  const members = membersOf(strip.target, liveAudioSources());
  if (!members.length) return;
  const allMuted = members.every((m) => m.level <= EPS);
  for (const m of members) {
    if (allMuted) {
      setMix(m.key, beforeMute.get(m.key) ?? soloTaken.get(m.key) ?? 1);
      beforeMute.delete(m.key);
    } else if (m.level > EPS) {
      beforeMute.set(m.key, m.level);
      setMix(m.key, 0);
    }
    soloTaken.delete(m.key);
  }
}

function soloPressed(strip: SurfaceStrip) {
  // Solo picks sources; a speaker is a bus over them, so its Solo does nothing.
  if (strip.target?.type === "speaker") return;
  if (soloed.has(strip.id)) soloed.delete(strip.id);
  else soloed.add(strip.id);
  enforceSolo(liveAudioSources());
}

/** Keep solo true: mute what is outside the soloed strips, give back what is inside or no longer playing. */
function enforceSolo(sources: MixSource[]) {
  const byId = new Map(getSurfaceSettings().strips.map((s) => [s.id, s]));
  for (const id of soloed) if (!byId.get(id)?.target) soloed.delete(id);
  const keep = new Set<string>();
  for (const id of soloed) for (const m of membersOf(byId.get(id)!.target, sources)) keep.add(m.key);
  const playing = new Set(sources.map((s) => s.key));
  for (const [key, level] of soloTaken) {
    if (!soloed.size || keep.has(key) || !playing.has(key)) {
      const now = mixLevel(key);
      // Changed by someone meanwhile: leave theirs.
      if (now <= EPS) setMix(key, level);
      soloTaken.delete(key);
    }
  }
  if (!soloed.size) return;
  for (const s of sources) {
    if (keep.has(s.key) || s.level <= EPS) continue;
    soloTaken.set(s.key, s.level);
    setMix(s.key, 0);
  }
}

// ---------------------------------------------------------------- incoming

type Parsed = { kind: "pitchbend"; channel: number; value: number } | { kind: "cc"; channel: number; cc: number; value: number } | { kind: "note"; channel: number; note: number; on: boolean };

function parse(b: number[]): Parsed | null {
  if (b.length < 2 || b[0] >= 0xf0) return null;
  const st = b[0] & 0xf0;
  const channel = b[0] & 0x0f;
  if (st === 0xe0 && b.length >= 3) return { kind: "pitchbend", channel, value: b[1] | (b[2] << 7) };
  if (st === 0xb0 && b.length >= 3) return { kind: "cc", channel, cc: b[1], value: b[2] };
  if (st === 0x90 && b.length >= 3) return { kind: "note", channel, note: b[1], on: b[2] > 0 };
  if (st === 0x80) return { kind: "note", channel, note: b[1], on: false };
  return null;
}

function describe(p: Parsed): string {
  if (p.kind === "pitchbend") return `fader ch ${p.channel + 1} = ${Math.round((p.value / 16256) * 100)}%`;
  if (p.kind === "cc") return `CC ${p.cc} = ${p.value} ch ${p.channel + 1}`;
  return `note ${p.note} ${p.on ? "on" : "off"} ch ${p.channel + 1}`;
}

/** Pitch bend 0..16256 (127 << 7: the STARRYCTRL's top; others reach 16383) → 0..1. */
const bendLevel = (v: number) => clamp01(v / 16256);
/** Mackie style relative knob: 1..63 = that many clicks right, 65..127 = left. */
const relClicks = (v: number) => (v === 0 || v === 64 ? 0 : v < 64 ? v : -(v - 64));

const matchesControl = (c: SurfaceControl | null, p: Parsed) => {
  if (!c || c.channel !== p.channel) return false;
  if (c.type === "pitchbend") return p.kind === "pitchbend";
  if (c.type === "cc") return p.kind === "cc" && p.cc === c.cc;
  return p.kind === "note" && p.note === c.note;
};

/** Learning a CC: the first few values tell a knob (the same small step again and again) from a fader. */
let learnCc: { channel: number; cc: number; values: number[]; timer: ReturnType<typeof setTimeout> } | null = null;

function finishLearn(control: SurfaceControl) {
  const l = useSurface.getState().learning;
  if (!l) return;
  updateSurfaceSettings((s) => {
    if (l.slot === "button") {
      const b = s.buttons.find((x) => x.id === l.stripId);
      if (b) b.control = control;
      return;
    }
    const strip = s.strips.find((x) => x.id === l.stripId);
    if (strip) strip[l.slot] = control;
  });
  useSurface.setState({ learning: null });
  const strip = getSurfaceSettings().strips.find((x) => x.id === l.stripId);
  ioLog("info", `Fader controller: ${strip ? stripLabel(strip) : l.stripId} ${l.slot} = ${controlLabel(control)}`);
  sent.clear();
}

function learnFrom(p: Parsed) {
  if (p.kind === "pitchbend") return finishLearn({ type: "pitchbend", channel: p.channel });
  if (p.kind === "note") {
    if (p.on) finishLearn({ type: "note", channel: p.channel, note: p.note });
    return;
  }
  if (learnCc && (learnCc.cc !== p.cc || learnCc.channel !== p.channel)) {
    clearTimeout(learnCc.timer);
    learnCc = null;
  }
  const decide = () => {
    if (!learnCc) return;
    const v = learnCc.values;
    const repeats = v.some((x, i) => i > 0 && x === v[i - 1]);
    const small = v.every((x) => (x >= 1 && x <= 15) || (x >= 65 && x <= 79));
    const c: SurfaceControl = { type: "cc", channel: learnCc.channel, cc: learnCc.cc, mode: repeats && small ? "relative" : "absolute" };
    clearTimeout(learnCc.timer);
    learnCc = null;
    finishLearn(c);
  };
  if (!learnCc) learnCc = { channel: p.channel, cc: p.cc, values: [], timer: setTimeout(decide, 700) };
  learnCc.values.push(p.value);
  if (learnCc.values.length >= 3) decide();
}

/** Start learning one control of a strip (null stops). The next control moved on the controller is assigned. */
export function learnSurfaceControl(stripId: string | null, slot: SurfaceSlot | "button" = "level") {
  if (learnCc) clearTimeout(learnCc.timer);
  learnCc = null;
  useSurface.setState({ learning: stripId ? { stripId, slot } : null });
}

/**
 * GO from the controller only fires a cue the operator is meant to fire: the live scene's next cue waits
 * for GO (a GO cue, or a timed / follow cue left waiting). When the next cue will fire by itself (AUTO),
 * a knock on the button does nothing. The screen's GO is not held back.
 */
export function surfaceGoReady(): boolean {
  const prog = useShow.getState().program;
  const rt = prog.runtime;
  if (!rt || prog.standby) return false;
  const cue = rt.scene.cues[rt.cuePointer];
  if (!cue || rt.fired?.includes(cue.id)) return false;
  const t = sceneNow(rt);
  if (nextCueIsAuto(rt, t)) return false;
  // A timed cue whose moment has just come (or comes during the take's transition) is about to fire by
  // itself: only one left behind for a while (scrubbed past, rewound) waits for GO.
  if (cue.fire?.mode === "time" && (prog.transition || t - cue.fire.at < 1.5)) return false;
  return true;
}

let lastInAt = 0;
const lastPress = new Map<string, number>();
function handleSurface(bytes: number[]) {
  const p = parse(bytes);
  if (!p) return;
  const now = Date.now();
  // A fader sends dozens of messages a second: tell Settings at most a few times a second.
  if (now - lastInAt > 120) {
    lastInAt = now;
    useSurface.setState({ lastIn: { text: describe(p), at: now } });
  }
  if (useSurface.getState().learning) return learnFrom(p);
  const settings = getSurfaceSettings();
  if (!settings.enabled) return;
  for (const strip of settings.strips) {
    if (matchesControl(strip.level, p)) {
      const c = strip.level!;
      if (p.kind === "pitchbend") levelMoved(strip, { abs: bendLevel(p.value) });
      else if (p.kind === "cc") levelMoved(strip, c.type === "cc" && c.mode === "relative" ? { rel: relClicks(p.value) * KNOB_STEP } : { abs: p.value / 127 });
    }
    const pressed = p.kind === "note" ? p.on : p.kind === "cc" ? p.value >= 64 : false;
    if (pressed && matchesControl(strip.mute, p)) mutePressed(strip);
    if (pressed && matchesControl(strip.solo, p)) soloPressed(strip);
  }
  const pressed = p.kind === "note" ? p.on : p.kind === "cc" ? p.value >= 64 : false;
  if (pressed) {
    for (const b of settings.buttons) {
      if (!matchesControl(b.control, p)) continue;
      // A bouncing key or a double press must not GO twice (same guard as the screen's buttons).
      const last = lastPress.get(b.id) ?? 0;
      lastPress.set(b.id, now);
      if (now - last < 350) continue;
      if (b.action.type === "go" && !surfaceGoReady()) {
        ioLog("info", `Fader controller ${b.id}: GO held back (the next cue fires by itself, or none waits for GO)`);
        continue;
      }
      dispatchIoAction(b.action, `Fader controller ${b.id}`);
    }
  }
  scheduleFeedback();
}

/** Act on bytes as if they came from the controller (agent, tests). */
export function injectSurface(bytes: number[]) {
  handleSurface(bytes);
}

// ---------------------------------------------------------------- feedback (the controller's lights)

/** The last bytes sent per control, so only changes go out. */
const sent = new Map<string, string>();
let feedbackTimer: ReturnType<typeof setTimeout> | null = null;

function scheduleFeedback() {
  if (feedbackTimer) return;
  feedbackTimer = setTimeout(() => {
    feedbackTimer = null;
    tick();
  }, 15);
}

function controlBytes(c: SurfaceControl, v: number): number[] | null {
  if (c.type === "pitchbend") {
    const raw = Math.round(clamp01(v) * 127) << 7;
    return [0xe0 | c.channel, raw & 0x7f, (raw >> 7) & 0x7f];
  }
  if (c.type === "cc") return c.mode === "relative" ? null : [0xb0 | c.channel, c.cc, Math.round(clamp01(v) * 127)];
  return [0x90 | c.channel, c.note, v > 0.5 ? 127 : 0];
}

const controlKey = (c: SurfaceControl) => (c.type === "pitchbend" ? `pb${c.channel}` : c.type === "cc" ? `cc${c.channel}.${c.cc}` : `n${c.channel}.${c.note}`);

let output: ((bytes: number[]) => Promise<void> | void) | null = null;

/** What each strip shows now, for Settings and the agent. */
export interface SurfaceStripView {
  id: string;
  label: string;
  target: string;
  /** Sources the strip rides now. */
  sources: { key: string; name: string; level: number }[];
  /** The strip's level (its loudest source), null when nothing of it plays. */
  level: number | null;
  /** Where the hardware control is, when it has moved. */
  fader: number | null;
  /** The fader has taken over; false = move it to `level` first (pickup). */
  pickedUp: boolean;
  muted: boolean;
  soloed: boolean;
}

/** Follow changes made elsewhere (pickup), keep solo true, and send the lights. */
function tick() {
  const settings = getSurfaceSettings();
  const sources = liveAudioSources();
  if (soloed.size || soloTaken.size) enforceSolo(sources);
  const fresh = soloTaken.size ? liveAudioSources() : sources;
  const out: number[][] = [];
  for (const strip of settings.strips) {
    const st = stripState(strip.id);
    const members = membersOf(strip.target, fresh);
    const L = members.length ? levelOf(members) : null;
    if (L === null) st.expected = null;
    else if (st.expected === null || Math.abs(L - st.expected) > 0.006) {
      // Changed elsewhere (or a new source): the fader must find it again.
      if (settings.pickup) st.picked = false;
      st.expected = L;
    }
    // A fader resting on the level already has it: nothing would jump.
    if (settings.pickup && !st.picked && L !== null && st.phys !== null && Math.abs(st.phys - L) <= PICKUP_NEAR) st.picked = true;
    if (!settings.feedback || !output) continue;
    const push = (c: SurfaceControl | null, v: number) => {
      if (!c) return;
      const b = controlBytes(c, v);
      if (!b) return;
      const k = controlKey(c);
      const s = b.join(",");
      if (sent.get(k) === s) return;
      sent.set(k, s);
      out.push(b);
    };
    // Nothing of it playing: show the fader where it is, so its light does not ask to move it.
    push(strip.level, L ?? st.phys ?? 0);
    push(strip.mute, members.length && members.every((m) => m.level <= EPS) ? 1 : 0);
    push(strip.solo, soloed.has(strip.id) ? 1 : 0);
    push(strip.active, strip.target?.type === "speaker" ? ((L ?? 0) > EPS ? 1 : 0) : members.length ? 1 : 0);
  }
  if (settings.feedback && output) {
    // GO's light: on while the next cue waits for GO (the button only works then). Other buttons' lights are left to the controller.
    const ready = surfaceGoReady();
    const lights = [...settings.buttons.filter((b) => b.action.type === "go").map((b) => b.control), settings.goLight];
    for (const c of lights) {
      if (!c) continue;
      const by = controlBytes(c, ready ? 1 : 0);
      const k = controlKey(c);
      if (by && sent.get(k) !== by.join(",")) {
        sent.set(k, by.join(","));
        out.push(by);
      }
    }
  }
  if (out.length && output) {
    const send = output;
    for (const b of out) void Promise.resolve(send(b)).catch(() => {});
  }
}

export function surfaceView(): SurfaceStripView[] {
  const settings = getSurfaceSettings();
  const sources = liveAudioSources();
  return settings.strips.map((strip) => {
    const st = stripState(strip.id);
    const members = membersOf(strip.target, sources);
    const relative = strip.level?.type === "cc" && strip.level.mode === "relative";
    return {
      id: strip.id,
      label: stripLabel(strip),
      target: targetLabel(strip.target),
      sources: members.map((m) => ({ key: m.key, name: m.name, level: Math.round(m.level * 100) / 100 })),
      level: members.length ? Math.round(levelOf(members) * 100) / 100 : null,
      fader: st.phys === null ? null : Math.round(st.phys * 100) / 100,
      pickedUp: relative || !settings.pickup || st.picked,
      muted: members.length > 0 && members.every((m) => m.level <= EPS),
      soloed: soloed.has(strip.id),
    };
  });
}

// ---------------------------------------------------------------- ports

/** Bumped on every (re)open, so a watcher left over from an older setup gives up. */
let gen = 0;
let open = { input: false, output: false };
let watch: ReturnType<typeof setTimeout> | null = null;
let webInput: MIDIInput | null = null;
let webAccess: MIDIAccess | null = null;
let logged = "";

function logOnce(dir: "info" | "error", text: string) {
  if (text === logged) return;
  logged = text;
  ioLog(dir, text);
}

async function invokeTauri<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<T>(cmd, args);
}

function setOpenState(s: SurfaceSettings, err: string | null) {
  output = open.output ? (bytes) => invokeTauri<void>("midi_surface_send", { bytes }) : null;
  sent.clear();
  if (err) {
    useSurface.setState({ status: "error", error: err });
    logOnce("error", `Fader controller: ${err}`);
  } else {
    useSurface.setState({ status: "open", error: null });
    logOnce("info", `Fader controller open: in ${s.input ?? "—"}, out ${s.output ?? "—"}`);
  }
}

async function tryOpen(s: SurfaceSettings, g: number) {
  let err: string | null = null;
  try {
    await invokeTauri("midi_surface_open", { input: s.input, output: s.output });
  } catch (e) {
    err = String(e);
  }
  if (g !== gen) return;
  const parts = err ? err.split("; ") : [];
  const all = !!err && !parts.some((p) => p.startsWith("MIDI input") || p.startsWith("MIDI output"));
  open = { input: !!s.input && !all && !parts.some((p) => p.startsWith("MIDI input")), output: !!s.output && !all && !parts.some((p) => p.startsWith("MIDI output")) };
  setOpenState(s, err);
}

/** Desktop app: reopen a port that was missing (switched on late) or unplugged and plugged back in. */
function scheduleWatch(s: SurfaceSettings, g: number) {
  if (watch) clearTimeout(watch);
  watch = null;
  if (g !== gen || !s.enabled || (!s.input && !s.output)) return;
  const missing = (!!s.input && !open.input) || (!!s.output && !open.output);
  watch = setTimeout(() => void check(s, g), missing ? 2000 : 5000);
}

async function check(s: SurfaceSettings, g: number) {
  watch = null;
  if (g !== gen) return;
  try {
    const ports = await invokeTauri<{ inputs: string[]; outputs: string[] }>("midi_ports");
    if (g !== gen) return;
    const io = useIo.getState();
    if (io.midiInputs.join("\n") !== ports.inputs.join("\n") || io.midiOutputs.join("\n") !== ports.outputs.join("\n")) useIo.setState({ midiInputs: ports.inputs, midiOutputs: ports.outputs });
    const inHere = !s.input || ports.inputs.includes(s.input);
    const outHere = !s.output || ports.outputs.includes(s.output);
    const lostIn = open.input && !inHere;
    const lostOut = open.output && !outHere;
    if (lostIn || lostOut) {
      open = { input: open.input && !lostIn, output: open.output && !lostOut };
      await invokeTauri("midi_surface_open", { input: open.input ? s.input : null, output: open.output ? s.output : null }).catch(() => {});
      if (g !== gen) return;
      setOpenState(s, [lostIn && `MIDI input '${s.input}' lost`, lostOut && `MIDI output '${s.output}' lost`].filter(Boolean).join("; "));
    } else if ((s.input && !open.input && inHere) || (s.output && !open.output && outHere)) {
      await tryOpen(s, g);
    }
  } catch {
    // Listing failed this time; try again on the next check.
  }
  scheduleWatch(s, g);
}

async function openPorts(s: SurfaceSettings) {
  const g = ++gen;
  if (watch) clearTimeout(watch);
  watch = null;
  logged = "";
  if (!s.enabled) {
    open = { input: false, output: false };
    output = null;
    if (isTauri) await invokeTauri("midi_surface_open", { input: null, output: null }).catch(() => {});
    else if (webInput) {
      webInput.onmidimessage = null;
      webInput = null;
    }
    if (g === gen) useSurface.setState({ status: "off", error: null });
    return;
  }
  if (isTauri) {
    await tryOpen(s, g);
    scheduleWatch(s, g);
    return;
  }
  // Browser (development): Web MIDI.
  try {
    webAccess ??= await navigator.requestMIDIAccess();
    if (g !== gen) return;
    if (webInput) webInput.onmidimessage = null;
    webInput = s.input ? ([...webAccess.inputs.values()].find((i) => i.name === s.input) ?? null) : null;
    if (webInput) webInput.onmidimessage = (e) => e.data && handleSurface(Array.from(e.data));
    const out = s.output ? [...webAccess.outputs.values()].find((o) => o.name === s.output) : undefined;
    open = { input: !!webInput, output: !!out };
    output = out ? (bytes) => out.send(bytes) : null;
    sent.clear();
    const missing = [s.input && !webInput && `MIDI input '${s.input}' not found`, s.output && !out && `MIDI output '${s.output}' not found`].filter(Boolean).join("; ");
    useSurface.setState(missing ? { status: "error", error: missing } : { status: "open", error: null });
  } catch (e) {
    useSurface.setState({ status: "error", error: String(e) });
  }
}

/** Run the fader controller (operator window only): follows the setup, listens, keeps the lights current. */
export function startSurface(): () => void {
  let last: SurfaceSettings | null = null;
  let ticker: ReturnType<typeof setInterval> | null = null;
  let resend: ReturnType<typeof setInterval> | null = null;
  const apply = () => {
    const s = getSurfaceSettings();
    if (s === last) return;
    const prev = last;
    last = s;
    if (!prev || prev.enabled !== s.enabled || prev.input !== s.input || prev.output !== s.output) void openPorts(s);
    sent.clear();
    // Nothing runs while it is off.
    if (s.enabled && !ticker) {
      ticker = setInterval(tick, 150);
      // A controller switched off and on forgets its lights: send them all again now and then.
      resend = setInterval(() => sent.clear(), 10_000);
    } else if (!s.enabled && ticker) {
      clearInterval(ticker);
      if (resend) clearInterval(resend);
      ticker = resend = null;
      soloed.clear();
      enforceSolo(liveAudioSources());
    }
  };
  const off = useSurface.subscribe(apply);
  // Levels changed elsewhere: lights follow at once, not on the next tick.
  const offMix = useShow.subscribe((s, p) => {
    // A take changes levels too: they are kept per scene.
    const scene = s.program.runtime?.scene.id !== p.program.runtime?.scene.id;
    if ((s.program.mix !== p.program.mix || scene) && last?.enabled) scheduleFeedback();
  });
  apply();
  let alive = true;
  const unlisten: (() => void)[] = [];
  if (isTauri) {
    void import("@tauri-apps/api/event").then(async ({ listen }) => {
      const u = await listen<{ bytes: number[] }>("sls://midi-surface", (e) => handleSurface(e.payload.bytes));
      if (alive) unlisten.push(u);
      else u();
    });
  }
  return () => {
    alive = false;
    off();
    offMix();
    unlisten.forEach((u) => u());
    if (ticker) clearInterval(ticker);
    if (resend) clearInterval(resend);
    if (watch) clearTimeout(watch);
    gen++;
    // Solo must not leave sources at 0 when the window goes.
    soloed.clear();
    enforceSolo(liveAudioSources());
  };
}
