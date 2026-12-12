// Preview sound, for rehearsing in Build mode: the preview scene's cue sounds, played on this
// computer's own speakers (the system default output, never the show's audio device), so the
// timeline plays back with its music. Nothing is kept per frame: whenever the preview's clock or
// its sounds change, what should be sounding is worked out again from the sound events and the
// scene clock (core/music.ts soundLives, the rules the wall plays by), so a scrub, hold or resume
// puts every sound where the clock says it is.

import { sceneNow } from "@/core/clock";
import { filePos, scheduleLevels, soundLives, type SoundLife } from "@/core/music";
import type { SoundEvent } from "@/core/types";
import { useSyncExternalStore } from "react";
import { soloParts, useShow } from "@/store/show";

let ctx: AudioContext | null = null;
function audio(): AudioContext {
  // Not registered with the output router: it stays on the computer's default output.
  ctx ??= new AudioContext();
  if (ctx.state === "suspended") void ctx.resume();
  return ctx;
}

/** The preview's audio context (this computer's own default output): preview clip sound on the WebCodecs player. */
export function previewAudioContext(): AudioContext {
  return audio();
}

const buffers = new Map<string, AudioBuffer>();
const loading = new Map<string, Promise<AudioBuffer | null>>();
function load(url: string): Promise<AudioBuffer | null> {
  if (!loading.has(url)) {
    const p = fetch(url)
      .then((r) => r.arrayBuffer())
      .then((b) => audio().decodeAudioData(b))
      .then((buf) => (buffers.set(url, buf), buf))
      .catch((e) => (console.warn("preview sound failed", url, e), null));
    loading.set(url, p);
  }
  return loading.get(url)!;
}

interface Voice {
  evId: string;
  src: AudioBufferSourceNode;
  gain: GainNode;
  /** Its level changes, ahead of `gain` (a glide reschedules them). */
  env: GainNode;
  fadeFrom: number | null;
}
/** Playing now, one per sound file (as on the wall). */
const voices = new Map<string, Voice>();

function silence(key: string, seconds = 0.05) {
  const v = voices.get(key);
  if (!v) return;
  voices.delete(key);
  const ac = audio();
  v.gain.gain.cancelScheduledValues(ac.currentTime);
  v.gain.gain.setValueAtTime(v.gain.gain.value, ac.currentTime);
  v.gain.gain.linearRampToValueAtTime(0.0001, ac.currentTime + seconds);
  v.src.stop(ac.currentTime + seconds + 0.02);
}

function silenceAll() {
  for (const key of [...voices.keys()]) silence(key);
}

/** Ramp a voice down from its life's fade, given the scene is at `t` (ms) now. */
function scheduleFade(v: Voice, l: SoundLife, t: number) {
  if (l.fadeFrom === null || v.fadeFrom === l.fadeFrom) return;
  const ac = audio();
  const into = (t - l.fadeFrom) / 1000;
  const from = ac.currentTime + Math.max(0, -into);
  const left = Math.max(0.02, l.fadeSecs - Math.max(0, into));
  const level = into > 0 ? Math.max(0.0001, l.ev.volume * (1 - into / l.fadeSecs)) : l.ev.volume;
  v.gain.gain.cancelScheduledValues(ac.currentTime);
  v.gain.gain.setValueAtTime(level, from);
  v.gain.gain.linearRampToValueAtTime(0.0001, from + left);
  v.src.stop(from + left + 0.05);
  v.fadeFrom = l.fadeFrom;
}

/** Its own fade-out into the end of the file: the file plays `from` s in at context time `at`, at `volume`. */
function scheduleTail(param: AudioParam, ev: SoundEvent, duration: number, volume: number, at: number, from: number, notBefore: number) {
  const fadeOut = ev.loop ? 0 : (ev.fadeOut ?? 0);
  if (!(fadeOut > 0)) return;
  const left = duration - from;
  const into = fadeOut - left;
  param.setValueAtTime(into > 0 ? Math.max(0.0001, volume * (1 - into / fadeOut)) : volume, Math.max(at + Math.max(0, -into), notBefore));
  param.linearRampToValueAtTime(0.0001, at + left);
}

/** A sound action for a file already playing (SoundEvent.glide): the voice carries on and glides to the new level. */
function glideVoice(v: Voice, l: SoundLife, t: number) {
  const ac = audio();
  const now = ac.currentTime;
  const ev = l.ev;
  const heard = v.gain.gain.value * v.env.gain.value;
  v.gain.gain.cancelScheduledValues(now);
  v.gain.gain.setValueAtTime(ev.volume, now);
  const d = v.src.buffer?.duration ?? 0;
  if (d) scheduleTail(v.gain.gain, ev, d, ev.volume, now, filePos(ev, t, d), now);
  scheduleLevels(v.env.gain, ev.levels, (t - ev.at) / 1000, now, ev.volume > 1e-6 ? heard / ev.volume : undefined);
  v.evId = ev.id;
  v.fadeFrom = null;
}

let enabled = true;
/** Build mode is open (startPreviewAudio is following the preview). */
let active = false;
const heardListeners = new Set<() => void>();
const heardChanged = () => heardListeners.forEach((f) => f());

/**
 * The preview is heard: Build mode is open and its speaker is on. The preview canvas then plays its
 * videos' and clips' own sound too (Goliath's lines), on this computer's default output like the cue sounds.
 */
export function usePreviewHeard(): boolean {
  return useSyncExternalStore(
    (f) => (heardListeners.add(f), () => heardListeners.delete(f)),
    () => active && enabled,
  );
}
let last: { key: string; base: number; paused: boolean } | null = null;
let generation = 0;

function sync() {
  const rt = useShow.getState().preview;
  const gen = ++generation;
  // Only while Build mode follows the preview: nothing else would ever stop these sounds.
  if (!active || !enabled || !rt || rt.clock.pausedAt !== null) {
    silenceAll();
    last = rt ? { key: rt.key, base: rt.clock.base, paused: rt.clock.pausedAt !== null } : null;
    return;
  }
  // A scrub or a resume moves the clock: every sound starts again where it now is. A new run (the
  // next scene) keeps what it carries on with: the same events, already in step (core/music.ts carriedSounds).
  const moved = !last || (last.key === rt.key && (last.base !== rt.clock.base || last.paused)) || (last.key !== rt.key && last.paused);
  last = { key: rt.key, base: rt.clock.base, paused: false };
  if (moved) silenceAll();
  const assets = useShow.getState().assets;
  const t = sceneNow(rt);
  // Each file's latest start (a later copy replaces it); a fade already over is nothing to play.
  const want = new Map<string, SoundLife>();
  for (const l of soundLives(rt.sounds ?? [])) want.set(l.ev.assetId, l);
  // Solo: only soloed sounds are heard (soloed components bring only their own video sound).
  const { solo } = useShow.getState();
  const sounds = soloParts(solo).sounds;
  if (solo.length) for (const key of [...want.keys()]) if (!sounds.includes(key)) want.delete(key);
  for (const key of useShow.getState().muted) want.delete(key.slice(6));
  for (const [key, l] of [...want]) if (l.fadeFrom !== null && t >= l.fadeFrom + l.fadeSecs * 1000) want.delete(key);
  // A glide carries the voice on (whichever copy it is); anything else new for the file replaces it.
  for (const [key, v] of [...voices]) if (want.get(key)?.ev.id !== v.evId && !want.get(key)?.ev.glide) silence(key, 0.15);
  for (const [key, l] of want) {
    const have = voices.get(key);
    if (have) {
      if (have.evId !== l.ev.id) glideVoice(have, l, t);
      scheduleFade(have, l, t);
      continue;
    }
    const url = assets.find((a) => a.id === key)?.url;
    if (!url) continue;
    const buf = buffers.get(url);
    if (!buf) {
      // Decode first, then work it out again (the clock has moved on by then).
      void load(url).then((b) => b && gen === generation && sync());
      continue;
    }
    const pos = filePos(l.ev, t, buf.duration);
    if (pos >= buf.duration && !l.ev.loop) continue;
    const trim = Math.min(Math.max(0, l.ev.trimStart ?? 0), buf.duration);
    const ac = audio();
    const src = ac.createBufferSource();
    src.buffer = buf;
    src.loop = !!l.ev.loop;
    if (l.ev.loop && trim > 0) {
      src.loopStart = trim;
      src.loopEnd = buf.duration;
    }
    const gain = ac.createGain();
    const at = ac.currentTime + Math.max(0, trim - pos);
    const from = Math.max(trim, pos);
    // A fade-in that is still under way carries on from where it is.
    const fadeIn = l.ev.fadeIn ?? 0;
    const inLeft = fadeIn - Math.max(0, pos - trim);
    if (fadeIn > 0 && inLeft > 0) {
      gain.gain.setValueAtTime(Math.max(0.0001, l.ev.volume * (1 - inLeft / fadeIn)), at);
      gain.gain.linearRampToValueAtTime(l.ev.volume, at + inLeft);
    } else gain.gain.value = l.ev.volume;
    // Its own fade-out into the end of the file.
    scheduleTail(gain.gain, l.ev, buf.duration, l.ev.volume, at, from, at + Math.max(0, inLeft));
    const env = ac.createGain();
    scheduleLevels(env.gain, l.ev.levels, (t - l.ev.at) / 1000, ac.currentTime);
    src.connect(env).connect(gain).connect(ac.destination);
    src.start(at, from);
    const v: Voice = { evId: l.ev.id, src, gain, env, fadeFrom: null };
    src.onended = () => {
      if (voices.get(key) === v) voices.delete(key);
    };
    voices.set(key, v);
    scheduleFade(v, l, t);
  }
}

/** Hear the preview's sounds or not (the timeline's speaker button). */
export function setPreviewSound(on: boolean) {
  enabled = on;
  heardChanged();
  sync();
}

/** Follow the preview while Build mode is open; returns the stop function. */
export function startPreviewAudio(): () => void {
  active = true;
  heardChanged();
  sync();
  // Coalesced: a take sets the new run and then its carried sounds, and should be heard as one change.
  let queued = false;
  const off = useShow.subscribe((s, prev) => {
    const a = s.preview;
    const b = prev.preview;
    if ((a === b && s.solo === prev.solo && s.muted === prev.muted) || queued) return;
    if (!a || !b || a.key !== b.key || a.clock !== b.clock || a.sounds !== b.sounds || s.solo !== prev.solo || s.muted !== prev.muted) {
      queued = true;
      queueMicrotask(() => {
        queued = false;
        sync();
      });
    }
  });
  return () => {
    off();
    active = false;
    heardChanged();
    generation++;
    silenceAll();
    last = null;
  };
}
