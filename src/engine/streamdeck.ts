// Elgato Stream Deck: plug it in and it maps itself, no setup.
//
// Pages (key 0, top left, is always Back on every page but Home):
//   Home      Show mode · Sounds · Timers
//   Show mode the LIVE scene's video character clips (Show Mode's "Video characters" panel), its effects on
//             the bottom row when there is room. Follows the live scene.
//   Sounds    every sound file in the show (running order of first use); press plays it on the live wall,
//             press again while it plays fades it out.
//   Timers    the show timers; press starts one (a running timer is left alone).
// Pages that do not fit get ◀ / ▶ on the bottom corners.
//
// Every action goes to PROGRAM, exactly as the Show Mode buttons do. Nothing here fires GO, takes a scene,
// blacks out or touches standby. A key ignores a second press within 350 ms (a bounce or a double tap).
//
// The Rust shell owns the deck (src-tauri/src/streamdeck.rs): it reports the model and key presses, and we
// send each key as an image already in the deck's format (drawn on a canvas here). The setup (on/off,
// brightness) belongs to this computer (localStorage "sls.streamdeck"), never the show file. Only the
// operator window runs it (startStreamDeck). While no deck is plugged in nothing runs here: the shell
// looks for one every 2 s on its own thread.

import { create } from "zustand";
import { isTauri } from "@/core/platform";
import { sceneNow, now } from "@/core/clock";
import { clipLabel, clipStateAt } from "@/core/clipActor";
import { EFFECT_DEFS } from "@/core/effects";
import { effectLevel } from "@/core/runtime";
import { sceneCodes } from "@/core/groups";
import type { Asset, AudioRole, ClipActorComponent, ClipDef, CueAction, EffectComponent } from "@/core/types";
import { useShow } from "@/store/show";
import { useProject } from "@/store/project";
import { audioRoleOf, liveAudioSources } from "./mixer";
import { ioLog } from "./io";
import { runCue, runTimer } from "./operator";

// ---------------------------------------------------------------- setup and state

export interface StreamDeckSettings {
  enabled: boolean;
  /** Key brightness, 0..100. */
  brightness: number;
}

/** What the shell reports about the deck plugged in. */
export interface DeckInfo {
  model: string;
  product: number;
  serial: string;
  cols: number;
  rows: number;
  keySize: number;
  imageFormat: "jpeg" | "bmp";
  flipH: boolean;
  flipV: boolean;
}

export type DeckPage = "home" | "show" | "sounds" | "timers";
export const DECK_PAGES: DeckPage[] = ["home", "show", "sounds", "timers"];

/** One key as drawn (and as the agent reads it). */
export interface DeckKey {
  label: string;
  /** Small line above the label (scene code, character, kind). */
  sub?: string;
  /** Large line under the label (a timer's time). */
  big?: string;
  /** A glyph drawn large above the label (home and navigation keys). */
  icon?: string;
  bg: string;
  fg?: string;
  /** Outline (playing, queued). */
  ring?: string;
  /** 0..1 bar along the bottom (a clip playing). */
  progress?: number;
  dim?: boolean;
  /** What the agent sees as the key's state: "playing", "on", "queued", "running"... */
  state?: string;
  press?: () => void;
}

const KEY = "sls.streamdeck";
const DEFAULTS: StreamDeckSettings = { enabled: true, brightness: 70 };
/** Without a deck (agent, tests): the 15-key layout. */
const VIRTUAL: DeckInfo = { model: "virtual", product: 0, serial: "", cols: 5, rows: 3, keySize: 72, imageFormat: "jpeg", flipH: false, flipV: false };

function loadSettings(): StreamDeckSettings {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "null");
    if (v && typeof v === "object") return { enabled: v.enabled !== false, brightness: Number.isFinite(v.brightness) ? Math.max(0, Math.min(100, Math.round(v.brightness))) : DEFAULTS.brightness };
  } catch {
    // fall through
  }
  return { ...DEFAULTS };
}

interface DeckStore {
  settings: StreamDeckSettings;
  status: "off" | "waiting" | "connected" | "unsupported";
  device: DeckInfo | null;
  /** An Elgato device we cannot drive (Mini, Plus, Pedal...). */
  unsupported: string | null;
  page: DeckPage;
  /** First item shown on a paged page. */
  offset: number;
}

export const useStreamDeck = create<DeckStore>(() => ({ settings: loadSettings(), status: "off", device: null, unsupported: null, page: "home", offset: 0 }));

export function setStreamDeckSettings(patch: Partial<StreamDeckSettings>) {
  const cur = useStreamDeck.getState().settings;
  const next: StreamDeckSettings = {
    enabled: patch.enabled ?? cur.enabled,
    brightness: patch.brightness !== undefined ? Math.max(0, Math.min(100, Math.round(patch.brightness))) : cur.brightness,
  };
  localStorage.setItem(KEY, JSON.stringify(next));
  useStreamDeck.setState({ settings: next });
}

const layout = () => useStreamDeck.getState().device ?? VIRTUAL;

function go(page: DeckPage) {
  useStreamDeck.setState({ page, offset: 0 });
}

// ---------------------------------------------------------------- colours (dark keys, light text, like Show Mode)

const C = {
  back: "#27272a",
  nav: "#1f1f23",
  show: "#7f1d1d",
  sounds: "#4c1d95",
  timers: "#0c4a6e",
  empty: "#000000",
  info: "#18181b",
  amber: "#f59e0b",
  white: "#ffffff",
};

const ROLE_BG: Record<AudioRole | "none", { bg: string; on: string }> = {
  music: { bg: "#3b1f6e", on: "#7c3aed" },
  voice: { bg: "#0c3a5a", on: "#0284c7" },
  ambience: { bg: "#0d3b2e", on: "#059669" },
  sfx: { bg: "#5a2a0c", on: "#ea580c" },
  none: { bg: "#2a2a30", on: "#52525b" },
};

/** Same roles and colours as the Video characters panel (clipRole). */
function clipColors(comp: ClipActorComponent, c: ClipDef): { bg: string; on: string } {
  const rest = comp.restPose;
  if (c.loop) return { bg: "#0f3d3a", on: "#0d9488" };
  if (c.startPose === rest && c.endPose === rest) return { bg: "#0c3a5a", on: "#0284c7" };
  if (c.startPose === rest) return { bg: "#0d3b2e", on: "#059669" };
  if (c.endPose === rest) return { bg: "#4c1424", on: "#e11d48" };
  return { bg: "#2e1a5e", on: "#7c3aed" };
}

// ---------------------------------------------------------------- pages

const back = (): DeckKey => ({ label: "Back", icon: "←", bg: C.back, press: () => go("home") });

function liveRt() {
  const p = useShow.getState().program;
  return p.runtime && !p.standby ? p.runtime : null;
}

function fmtTime(sec: number) {
  const s = Math.max(0, Math.ceil(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}` : `${m}:${String(r).padStart(2, "0")}`;
}

function timerLeft(id: string, duration: number) {
  const r = useShow.getState().program.timers?.[id];
  if (!r) return { running: false, left: duration };
  return { running: r.running, left: r.running ? (r.endsAt - now()) / 1000 : r.remaining };
}

function homePage(): (DeckKey | null)[] {
  const rt = liveRt();
  const code = rt ? sceneCodes(useProject.getState().project).get(rt.scene.id) : null;
  const playing = liveAudioSources().filter((s) => s.kind === "sound").length;
  const timers = useProject.getState().project.timers ?? [];
  const running = timers.map((t) => ({ t, ...timerLeft(t.id, t.duration) })).find((x) => x.running);
  return [
    { label: "Show mode", icon: "▶", sub: rt ? `LIVE ${code ?? ""}`.trim() : "nothing live", bg: rt ? C.show : C.info, state: rt ? "live" : undefined, press: () => go("show") },
    { label: "Sounds", icon: "♫", sub: playing ? `${playing} playing` : undefined, bg: C.sounds, press: () => go("sounds") },
    { label: "Timers", icon: running ? undefined : "◷", sub: running ? running.t.name : undefined, big: running ? fmtTime(running.left) : undefined, bg: C.timers, state: running ? "running" : undefined, press: () => go("timers") },
  ];
}

/** Every sound file in the show, in running order of first use (then the rest), with the cue action that first plays it. */
export function deckSounds(): { asset: Asset; code: string | null; action: Extract<CueAction, { type: "sound" }> | null }[] {
  const project = useProject.getState().project;
  const codes = sceneCodes(project);
  const assets = useShow.getState().assets.filter((a) => a.type === "audio" && !a.planned);
  const first = new Map<string, { code: string | null; action: Extract<CueAction, { type: "sound" }> }>();
  for (const s of project.scenes)
    for (const q of s.cues)
      for (const a of q.actions) if (a.type === "sound" && a.assetId && !first.has(a.assetId)) first.set(a.assetId, { code: codes.get(s.id) ?? null, action: a });
  const used = [...first.keys()].flatMap((id) => {
    const asset = assets.find((a) => a.id === id);
    return asset ? [{ asset, ...first.get(id)! }] : [];
  });
  const rest = assets.filter((a) => !first.has(a.id)).map((asset) => ({ asset, code: null, action: null }));
  return [...used, ...rest];
}

/** A file name made short enough for a key: no extension, no "Kind · " prefix, no bracketed notes. */
function shortSound(name: string): { label: string; kind: string | null } {
  let n = name.replace(/\.(mp3|wav|flac|aiff?|m4a|ogg|aac|opus)$/i, "").trim();
  let kind: string | null = null;
  const parts = n.split(" · ");
  if (parts.length > 1) {
    kind = parts[0].trim();
    n = parts.slice(1).join(" · ");
  }
  let label = n.split(/\s[([]/)[0].trim() || n;
  // "Prologue field · ambience loop": a bare word or two says little without where it is from.
  if (kind && label.split(/\s+/).length <= 2 && !/^\d/.test(label)) label = `${kind} ${label}`;
  return { label, kind };
}

function playSound(item: ReturnType<typeof deckSounds>[number]) {
  if (!useShow.getState().program.runtime) return ioLog("info", "Stream Deck: nothing is live, so no sound plays (take a scene first)");
  const key = `sound:${item.asset.id}`;
  if (liveAudioSources().some((s) => s.key === key)) {
    runCue("program", { id: "streamdeck", name: "Stream Deck", notes: "", actions: [{ type: "audio.fade", which: [key], fade: 1.5, delay: 0 }] });
    return;
  }
  const a = item.action;
  // The way its cue plays it (level, loop, trim, speakers), without the cue's ducks or fading other sound.
  const action: CueAction = a
    ? { type: "sound", assetId: item.asset.id, volume: a.volume, delay: 0, keepPlaying: a.keepPlaying, loop: a.loop, fadeIn: a.fadeIn, trimStart: a.trimStart, fadeOut: a.fadeOut, speakers: a.speakers, pans: a.pans }
    : { type: "sound", assetId: item.asset.id, volume: 1, delay: 0 };
  runCue("program", { id: "streamdeck", name: "Stream Deck", notes: "", actions: [action] });
}

function soundItems(): DeckKey[] {
  const live = !!useShow.getState().program.runtime;
  const playing = new Set(liveAudioSources().map((s) => s.key));
  return deckSounds().map((item) => {
    const { label, kind } = shortSound(item.asset.name);
    const col = ROLE_BG[audioRoleOf(item.asset) ?? "none"];
    const on = playing.has(`sound:${item.asset.id}`);
    return {
      label,
      sub: on ? "▶ playing" : (item.code ?? kind ?? undefined),
      bg: on ? col.on : col.bg,
      ring: on ? C.white : undefined,
      dim: !live,
      state: on ? "playing" : undefined,
      press: () => playSound(item),
    };
  });
}

function timerItems(): DeckKey[] {
  return (useProject.getState().project.timers ?? []).map((t) => {
    const { running, left } = timerLeft(t.id, t.duration);
    const done = left <= 0;
    return {
      label: t.name,
      big: fmtTime(left),
      sub: running ? (done ? "time up" : "running") : left < t.duration && !done ? "paused" : done ? "time up" : "press to start",
      bg: running ? (done ? "#7f1d1d" : "#065f46") : left < t.duration ? "#78350f" : C.timers,
      ring: running ? C.white : undefined,
      state: running ? "running" : left < t.duration ? "paused" : "stopped",
      press: () => {
        if (timerLeft(t.id, t.duration).running) return ioLog("info", `Stream Deck: ${t.name} is already running`);
        runTimer(t.id, "start");
      },
    };
  });
}

function showItems(): { clips: DeckKey[]; effects: DeckKey[] } {
  const rt = liveRt();
  if (!rt) return { clips: [], effects: [] };
  const t = sceneNow(rt);
  const dispatch = useShow.getState().dispatch;
  const actors = rt.scene.components.filter((c): c is ClipActorComponent => c.kind === "clipActor");
  const clips: DeckKey[] = [];
  for (const comp of actors) {
    const st = clipStateAt(comp, rt.clipActors?.[comp.id], t);
    for (const c of comp.clips) {
      const col = clipColors(comp, c);
      const on = st.clip?.id === c.id;
      const queued = st.queued?.clip.id === c.id;
      clips.push({
        label: clipLabel(c),
        sub: queued ? `in ${Math.max(0, (st.queued!.at - t) / 1000).toFixed(0)} s` : actors.length > 1 ? comp.name.split(" (")[0] : undefined,
        bg: on ? col.on : col.bg,
        ring: queued ? C.amber : on ? C.white : undefined,
        progress: on && st.playing ? Math.min(1, Math.round((st.localT / Math.max(0.05, c.duration)) * 20) / 20) : undefined,
        dim: !on && !queued && st.pose !== c.startPose,
        state: on ? "playing" : queued ? "queued" : undefined,
        press: () => dispatch("program", { type: "clip", actorId: comp.id, clipId: c.id, delay: 0 }),
      });
    }
  }
  const effects: DeckKey[] = rt.scene.components
    .filter((c): c is EffectComponent => c.kind === "effect")
    .flatMap((comp): DeckKey[] => {
      const def = EFFECT_DEFS[comp.effect];
      const e = rt.effects[comp.id];
      if (!def || !e) return [];
      if (def.mode === "trigger") return [{ label: comp.name, icon: "⚡", bg: "#713f12", press: () => dispatch("program", { type: "effect", effectId: comp.id, op: "trigger", delay: 0 }) }];
      const lvl = comp.effect === "daynight" ? null : Math.round(effectLevel(comp.effect, e.active, e.changedAt, e.params, t) * 100);
      return [
        {
          label: comp.name,
          sub: e.active ? (lvl != null ? `on ${lvl}%` : "on") : "off",
          bg: e.active ? "#b45309" : "#3a2a10",
          ring: e.active ? C.white : undefined,
          state: e.active ? "on" : "off",
          press: () => dispatch("program", { type: "effect", effectId: comp.id, op: "toggle", delay: 0 }),
        },
      ];
    });
  return { clips, effects };
}

/** Lay items out after Back; ◀ / ▶ on the bottom corners when they do not fit. */
function paged(items: DeckKey[], fixed: Map<number, DeckKey> = new Map()): (DeckKey | null)[] {
  const { cols, rows } = layout();
  const n = cols * rows;
  const keys: (DeckKey | null)[] = Array(n).fill(null);
  keys[0] = back();
  for (const [k, v] of fixed) keys[k] = v;
  const free = () => keys.map((k, i) => (k ? -1 : i)).filter((i) => i >= 0);
  let slots = free();
  if (items.length <= slots.length) {
    items.forEach((it, i) => (keys[slots[i]] = it));
    return keys;
  }
  const prevKey = (rows - 1) * cols;
  const nextKey = n - 1;
  keys[prevKey] = keys[nextKey] = { label: "", bg: C.empty }; // reserve
  slots = free();
  const per = slots.length;
  const pages = Math.ceil(items.length / per);
  let offset = useStreamDeck.getState().offset;
  if (offset >= items.length || offset % per) {
    offset = Math.min(Math.floor(offset / per) * per, (pages - 1) * per);
    useStreamDeck.setState({ offset });
  }
  const page = offset / per;
  items.slice(offset, offset + per).forEach((it, i) => (keys[slots[i]] = it));
  keys[prevKey] = page > 0 ? { label: `${page} / ${pages}`, icon: "◀", bg: C.nav, press: () => useStreamDeck.setState({ offset: offset - per }) } : null;
  keys[nextKey] = page < pages - 1 ? { label: `${page + 2} / ${pages}`, icon: "▶", bg: C.nav, press: () => useStreamDeck.setState({ offset: offset + per }) } : null;
  return keys;
}

/** The keys of the page shown now, left to right, top to bottom (null = dark). */
export function deckKeys(): (DeckKey | null)[] {
  const { cols, rows } = layout();
  const n = cols * rows;
  const page = useStreamDeck.getState().page;
  let keys: (DeckKey | null)[];
  if (page === "home") keys = homePage();
  else if (page === "sounds") {
    const items = soundItems();
    keys = items.length ? paged(items) : paged([], new Map([[2, { label: "No sounds in the show", bg: C.info }]]));
  } else if (page === "timers") {
    const items = timerItems();
    keys = items.length ? paged(items) : paged([], new Map([[2, { label: "No show timers", bg: C.info }]]));
  } else {
    const { clips, effects } = showItems();
    if (!liveRt()) keys = paged([], new Map([[2, { label: "Nothing live", sub: "take a scene", bg: C.info }]]));
    else if (!clips.length && !effects.length) keys = paged([], new Map([[2, { label: "No characters or effects in this scene", bg: C.info }]]));
    else if (effects.length && effects.length <= cols && clips.length <= n - cols - 1) {
      // Clips above, effects on the bottom row.
      keys = Array(n).fill(null);
      keys[0] = back();
      clips.forEach((c, i) => (keys[i + 1] = c));
      effects.forEach((e, i) => (keys[(rows - 1) * cols + i] = e));
    } else keys = paged([...clips, ...effects]);
  }
  while (keys.length < n) keys.push(null);
  return keys.slice(0, n);
}

// ---------------------------------------------------------------- presses

const lastPress = new Map<number, number>();

/** A key went down (the deck or the agent). Returns what it did. */
export function pressDeckKey(k: number, source = "Stream Deck"): string {
  const keys = deckKeys();
  const key = keys[k];
  const t = Date.now();
  const last = lastPress.get(k) ?? 0;
  lastPress.set(k, t);
  if (t - last < 350) return "ignored (pressed again within 350 ms)";
  if (!key?.press) return "nothing on that key";
  const page = useStreamDeck.getState().page;
  key.press();
  ioLog("info", `${source}: ${page} → ${key.label || key.icon}`);
  void refresh();
  return `pressed ${key.label || key.icon} on ${page}`;
}

// ---------------------------------------------------------------- drawing

let canvas: HTMLCanvasElement | null = null;

function wrap(ctx: CanvasRenderingContext2D, text: string, width: number, maxLines: number): string[] | null {
  const words = text.split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let line = "";
  for (const w of words) {
    const tryLine = line ? `${line} ${w}` : w;
    if (ctx.measureText(tryLine).width <= width) line = tryLine;
    else {
      if (line) lines.push(line);
      line = w;
      if (ctx.measureText(w).width > width) return null;
    }
  }
  if (line) lines.push(line);
  return lines.length <= maxLines ? lines : null;
}

/** Fit text into the width in at most maxLines, shrinking the font; last resort: cut with an ellipsis. */
function fit(ctx: CanvasRenderingContext2D, text: string, width: number, maxLines: number, big: number, small: number, weight = 700, height = Infinity) {
  for (let fs = big; fs >= small; fs--) {
    ctx.font = `${weight} ${fs}px -apple-system, "Segoe UI", system-ui, sans-serif`;
    const lines = wrap(ctx, text, width, Math.min(maxLines, Math.max(1, Math.floor(height / (fs * 1.12)))));
    if (lines) return { fs, lines };
  }
  maxLines = Math.min(maxLines, Math.max(1, Math.floor(height / (small * 1.12))));
  ctx.font = `${weight} ${small}px -apple-system, "Segoe UI", system-ui, sans-serif`;
  const words = text.split(/\s+/);
  const lines: string[] = [];
  let line = "";
  for (const w of words) {
    const tryLine = line ? `${line} ${w}` : w;
    if (ctx.measureText(tryLine).width <= width) line = tryLine;
    else {
      lines.push(line || w);
      line = line ? w : "";
      if (lines.length === maxLines) break;
    }
  }
  if (lines.length < maxLines && line) lines.push(line);
  let lastLine = lines[maxLines - 1] ?? lines[lines.length - 1] ?? "";
  if (lines.length >= maxLines || ctx.measureText(lastLine).width > width) {
    while (lastLine.length > 1 && ctx.measureText(`${lastLine}…`).width > width) lastLine = lastLine.slice(0, -1);
    lines[Math.min(lines.length, maxLines) - 1] = `${lastLine.trimEnd()}…`;
  }
  return { fs: small, lines: lines.slice(0, maxLines) };
}

function drawKey(key: DeckKey | null, d: DeckInfo, forDeck: boolean): HTMLCanvasElement {
  const size = d.keySize;
  canvas ??= document.createElement("canvas");
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext("2d")!;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalAlpha = 1;
  ctx.fillStyle = "#000";
  ctx.fillRect(0, 0, size, size);
  if (!key) return canvas;
  if (forDeck) ctx.setTransform(d.flipH ? -1 : 1, 0, 0, d.flipV ? -1 : 1, d.flipH ? size : 0, d.flipV ? size : 0);
  const u = size / 72;
  if (key.dim) ctx.globalAlpha = 0.45;
  ctx.fillStyle = key.bg;
  ctx.fillRect(0, 0, size, size);
  if (key.ring) {
    ctx.strokeStyle = key.ring;
    ctx.lineWidth = 3 * u;
    ctx.strokeRect(1.5 * u, 1.5 * u, size - 3 * u, size - 3 * u);
  }
  ctx.fillStyle = key.fg ?? "#fff";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  const pad = 5 * u;
  const width = size - pad * 2;
  let top = pad;
  if (key.sub) {
    ctx.globalAlpha = key.dim ? 0.35 : 0.8;
    const s = fit(ctx, key.sub, width, 1, Math.round(11 * u), Math.round(9 * u), 600);
    ctx.fillText(s.lines[0], size / 2, top + s.fs / 2);
    top += s.fs + 2 * u;
    ctx.globalAlpha = key.dim ? 0.45 : 1;
  }
  let bottom = size - pad - (key.progress != null ? 4 * u : 0);
  if (key.big) {
    ctx.font = `800 ${Math.round(17 * u)}px -apple-system, "Segoe UI", system-ui, sans-serif`;
    const fs = Math.round(17 * u);
    ctx.fillText(key.big, size / 2, bottom - fs / 2);
    bottom -= fs + 2 * u;
  }
  if (key.icon) {
    const fs = Math.round((key.label ? 24 : 34) * u);
    ctx.font = `700 ${fs}px -apple-system, "Segoe UI Symbol", system-ui, sans-serif`;
    const iconY = key.label ? top + fs / 2 + 2 * u : size / 2;
    ctx.fillText(key.icon, size / 2, iconY);
    top = iconY + fs / 2 + 2 * u;
  }
  if (key.label) {
    const room = Math.max(10 * u, bottom - top);
    const maxLines = Math.max(1, Math.min(4, Math.floor(room / (11 * u))));
    const f = fit(ctx, key.label, width, maxLines, Math.round(15 * u), Math.round(10 * u), 700, room);
    const lh = f.fs * 1.12;
    const y0 = top + (room - lh * f.lines.length) / 2 + lh / 2;
    f.lines.forEach((l, i) => ctx.fillText(l, size / 2, y0 + i * lh));
  }
  if (key.progress != null) {
    ctx.globalAlpha = 1;
    ctx.fillStyle = "rgba(255,255,255,0.25)";
    ctx.fillRect(0, size - 4 * u, size, 4 * u);
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, size - 4 * u, size * key.progress, 4 * u);
  }
  return canvas;
}

function toBmp(c: HTMLCanvasElement): Uint8Array {
  const w = c.width;
  const h = c.height;
  const px = c.getContext("2d")!.getImageData(0, 0, w, h).data;
  const row = Math.ceil((w * 3) / 4) * 4;
  const out = new Uint8Array(54 + row * h);
  const v = new DataView(out.buffer);
  out[0] = 0x42;
  out[1] = 0x4d;
  v.setUint32(2, out.length, true);
  v.setUint32(10, 54, true);
  v.setUint32(14, 40, true);
  v.setInt32(18, w, true);
  v.setInt32(22, h, true);
  v.setUint16(26, 1, true);
  v.setUint16(28, 24, true);
  v.setUint32(34, row * h, true);
  v.setInt32(38, 2835, true);
  v.setInt32(42, 2835, true);
  for (let y = 0; y < h; y++) {
    const dst = 54 + (h - 1 - y) * row;
    for (let x = 0; x < w; x++) {
      const s = (y * w + x) * 4;
      out[dst + x * 3] = px[s + 2];
      out[dst + x * 3 + 1] = px[s + 1];
      out[dst + x * 3 + 2] = px[s];
    }
  }
  return out;
}

async function encode(key: DeckKey | null, d: DeckInfo): Promise<Uint8Array> {
  const c = drawKey(key, d, true);
  if (d.imageFormat === "bmp") return toBmp(c);
  const blob = await new Promise<Blob | null>((res) => c.toBlob(res, "image/jpeg", 0.92));
  return new Uint8Array(await blob!.arrayBuffer());
}

/** A key as a PNG data URL, upright (for an on-screen picture of the deck). */
export function deckKeyImage(key: DeckKey | null, size = 72): string {
  return drawKey(key, { ...layout(), keySize: size }, false).toDataURL("image/png");
}

// ---------------------------------------------------------------- sending to the deck

const signature = (k: DeckKey | null) => (k ? JSON.stringify({ ...k, press: undefined }) : "");
const sent: string[] = [];
let sending = false;
let again = false;

async function invokeTauri<T>(cmd: string, args?: Parameters<typeof import("@tauri-apps/api/core").invoke>[1], options?: Parameters<typeof import("@tauri-apps/api/core").invoke>[2]): Promise<T> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<T>(cmd, args, options);
}

/** Rebuild the page and send the keys that changed (one batch at a time, in order). */
async function refresh() {
  const d = useStreamDeck.getState().device;
  if (!d || !isTauri) return;
  if (sending) {
    again = true;
    return;
  }
  sending = true;
  try {
    do {
      again = false;
      const keys = deckKeys();
      for (let i = 0; i < keys.length; i++) {
        const sig = signature(keys[i]);
        if (sent[i] === sig) continue;
        const bytes = await encode(keys[i], d);
        if (useStreamDeck.getState().device !== d) return;
        await invokeTauri("streamdeck_image", bytes, { headers: { key: String(i) } });
        sent[i] = sig;
      }
    } while (again);
  } catch (e) {
    ioLog("error", `Stream Deck: ${String(e)}`);
  } finally {
    sending = false;
  }
}

/** The page as the agent sees it. */
export function streamDeckView() {
  const st = useStreamDeck.getState();
  const d = layout();
  const keys = deckKeys();
  return {
    status: st.status,
    device: st.device ? { model: st.device.model, serial: st.device.serial, cols: st.device.cols, rows: st.device.rows } : null,
    unsupported: st.unsupported,
    settings: st.settings,
    layout: { cols: d.cols, rows: d.rows },
    page: st.page,
    keys: keys.map((k, i) => (k ? { key: i, row: Math.floor(i / d.cols), col: i % d.cols, label: k.label || k.icon, sub: k.sub, big: k.big, state: k.state, dim: k.dim || undefined, pressable: !!k.press } : null)).filter(Boolean),
  };
}

// ---------------------------------------------------------------- running it (operator window only)

/** Watch for a Stream Deck and drive it. Costs nothing until one is plugged in. */
export function startStreamDeck(): () => void {
  if (!isTauri) return () => {};
  let alive = true;
  let ticker: ReturnType<typeof setInterval> | null = null;
  let offShow: (() => void) | null = null;
  let unlisten: (() => void) | null = null;
  let lastScene: string | null = null;

  const connected = (d: DeckInfo | null) => {
    sent.length = 0;
    if (d) {
      useStreamDeck.setState({ device: d, status: "connected", unsupported: null, page: "home", offset: 0 });
      ioLog("info", `Stream Deck connected: ${d.model}`);
      ticker ??= setInterval(() => void refresh(), 250);
      // A new live scene: the Show mode page starts from its first key.
      offShow ??= useShow.subscribe((s) => {
        const id = s.program.runtime?.scene.id ?? null;
        if (id !== lastScene) {
          lastScene = id;
          if (useStreamDeck.getState().page === "show") useStreamDeck.setState({ offset: 0 });
          void refresh();
        }
      });
      void refresh();
    } else {
      if (ticker) clearInterval(ticker);
      offShow?.();
      ticker = null;
      offShow = null;
      useStreamDeck.setState({ device: null, status: useStreamDeck.getState().settings.enabled ? "waiting" : "off" });
    }
  };

  const watch = async (on: boolean) => {
    const s = useStreamDeck.getState().settings;
    const d = await invokeTauri<DeckInfo | null>("streamdeck_watch", { on, brightness: s.brightness }).catch((e) => {
      ioLog("error", `Stream Deck: ${String(e)}`);
      return null;
    });
    if (!alive) return;
    if (on) {
      if (d) connected(d);
      else useStreamDeck.setState({ status: "waiting" });
    } else {
      connected(null);
      useStreamDeck.setState({ status: "off", unsupported: null });
    }
  };

  void import("@tauri-apps/api/event").then(async ({ listen }) => {
    const u = await listen<{ type: string; key?: number; down?: boolean; product?: number; name?: string } & Partial<DeckInfo>>("sls://streamdeck", (e) => {
      const p = e.payload;
      if (p.type === "connected") connected(p as unknown as DeckInfo);
      else if (p.type === "disconnected") {
        ioLog("info", "Stream Deck unplugged");
        connected(null);
      } else if (p.type === "unsupported") {
        useStreamDeck.setState({ status: "unsupported", unsupported: `${p.name} (product 0x${(p.product ?? 0).toString(16)})` });
        ioLog("error", `Stream Deck: ${p.name} is not supported (the 15-key and XL decks are)`);
      } else if (p.type === "key" && p.down && typeof p.key === "number") pressDeckKey(p.key);
    });
    if (alive) unlisten = u;
    else u();
  });

  let prev = useStreamDeck.getState().settings;
  const offSettings = useStreamDeck.subscribe((s) => {
    if (s.settings === prev) return;
    const was = prev;
    prev = s.settings;
    if (was.enabled !== s.settings.enabled) void watch(s.settings.enabled);
    else if (was.brightness !== s.settings.brightness && s.settings.enabled) void invokeTauri("streamdeck_brightness", { percent: s.settings.brightness }).catch(() => {});
  });
  // A page change (a key, the agent) shows at once.
  const offPage = useStreamDeck.subscribe((s, p) => {
    if (s.page !== p.page || s.offset !== p.offset) void refresh();
  });

  if (prev.enabled) void watch(true);
  return () => {
    alive = false;
    unlisten?.();
    offSettings();
    offPage();
    if (ticker) clearInterval(ticker);
    offShow?.();
    void invokeTauri("streamdeck_watch", { on: false }).catch(() => {});
    useStreamDeck.setState({ device: null, status: "off" });
  };
}
