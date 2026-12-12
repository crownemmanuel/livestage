// Program audio: thunder for lightning strikes and sound cues (a re-fired sound replaces itself). Runs only in
// the window that is the audio host so sound is never doubled between operator and output.

import { now, sceneNow } from "@/core/clock";
import { num, str } from "@/core/effects";
import { firedAt, lifeAudible, scheduleLevels, soundKey, soundLives, type SoundLife } from "@/core/music";
import type { LightningStrike, SceneRuntime, SoundEvent, SoundLevel, SpeakerId } from "@/core/types";
import { mixLevel, useShow } from "@/store/show";
import { registerAudioContext } from "./audioOutput";
import { attachSpeakers, isSpeakerId, refreshSpeakers, soundOut, startSpeakers } from "./speakers";
import { meterSource, unmeterSource } from "./meters";

let ctx: AudioContext | null = null;
function audio(): AudioContext {
  if (!ctx) {
    ctx = new AudioContext();
    registerAudioContext(ctx);
    attachSpeakers(ctx, () => isAudioHost());
  }
  if (ctx.state === "suspended") void ctx.resume();
  return ctx;
}

/** The program audio context (the show's outputs and speakers): clip sound on the WebCodecs player plays through it. */
export function programAudioContext(): AudioContext {
  return audio();
}

function noiseBuffer(ac: AudioContext, seconds: number) {
  const len = Math.floor(ac.sampleRate * seconds);
  const buf = ac.createBuffer(2, len, ac.sampleRate);
  for (let ch = 0; ch < 2; ch++) {
    const d = buf.getChannelData(ch);
    let b = 0;
    for (let i = 0; i < len; i++) {
      // brown-ish noise: integrate white noise for a low rumble
      b = (b + (Math.random() * 2 - 1) * 0.08) * 0.985;
      d[i] = b * 3 + (Math.random() * 2 - 1) * 0.15;
    }
  }
  return buf;
}

/**
 * The rumble every synthesised thunder is cut from. Filling seconds of noise sample by sample takes
 * 5-15 ms, and doing it at the strike (as it used to) is a dropped frame on the wall at the very moment
 * the lightning flashes, because the audio host is the output window. So it is made once, a little at a
 * time between frames, soon after the window starts.
 */
const NOISE_SECONDS = 9;
let thunderNoise: AudioBuffer | null = null;
let noiseStarted = false;
function prepareThunderNoise() {
  if (noiseStarted) return;
  noiseStarted = true;
  const ac = audio();
  const len = Math.floor(ac.sampleRate * NOISE_SECONDS);
  const buf = ac.createBuffer(2, len, ac.sampleRate);
  const data = [buf.getChannelData(0), buf.getChannelData(1)];
  const state = [0, 0];
  let i = 0;
  const CHUNK = 24000; // about a millisecond of work
  const step = () => {
    const end = Math.min(len, i + CHUNK);
    for (let ch = 0; ch < 2; ch++) {
      const d = data[ch];
      let b = state[ch];
      for (let k = i; k < end; k++) {
        b = (b + (Math.random() * 2 - 1) * 0.08) * 0.985;
        d[k] = b * 3 + (Math.random() * 2 - 1) * 0.15;
      }
      state[ch] = b;
    }
    i = end;
    if (i < len) setTimeout(step, 4);
    else thunderNoise = buf;
  };
  setTimeout(step, 1500);
}

/** Synthesised thunder: a sharp crack (when close) followed by a rolling rumble. */
function synthThunder(when: number, volume: number, close: boolean, speakers?: SpeakerId[]) {
  const ac = audio();
  const dur = 4.5 + Math.random() * 2.5;
  const src = ac.createBufferSource();
  // A different stretch of the prepared rumble each time; made on the spot only if a strike comes before it is ready.
  const ready = thunderNoise && thunderNoise.sampleRate === ac.sampleRate ? thunderNoise : null;
  src.buffer = ready ?? noiseBuffer(ac, dur);
  const offset = ready ? Math.random() * Math.max(0, NOISE_SECONDS - dur - 0.2) : 0;
  const lp = ac.createBiquadFilter();
  lp.type = "lowpass";
  lp.frequency.setValueAtTime(close ? 1800 : 600, when);
  lp.frequency.exponentialRampToValueAtTime(120, when + dur * 0.6);
  const g = ac.createGain();
  g.gain.setValueAtTime(0.0001, when);
  g.gain.exponentialRampToValueAtTime(volume * (close ? 1 : 0.7), when + (close ? 0.02 : 0.35));
  // rolling: a few swells as the sound reflects off the hills
  let t = when + 0.4;
  while (t < when + dur * 0.8) {
    g.gain.exponentialRampToValueAtTime(volume * (0.25 + Math.random() * 0.55), t);
    t += 0.3 + Math.random() * 0.7;
  }
  g.gain.exponentialRampToValueAtTime(0.0001, when + dur);
  src.connect(lp).connect(g).connect(soundOut(ac, speakers));
  src.start(when, offset);
  src.stop(when + dur + 0.1);
}

const fileCache = new Map<string, Promise<AudioBuffer>>();
function loadBuffer(url: string) {
  if (!fileCache.has(url)) {
    const p = fetch(url)
      .then((r) => r.arrayBuffer())
      .then((b) => audio().decodeAudioData(b));
    p.catch(() => fileCache.delete(url));
    fileCache.set(url, p);
  }
  return fileCache.get(url)!;
}

/** Decode ahead of time so a cue's sound starts on the beat. */
export function preloadAudio(url: string) {
  void loadBuffer(url).catch(() => {});
}

/**
 * The sounds to keep decoded (asset ids): what the live scene plays, what the next scenes will, the
 * announcements. The operator works the list out (it has the whole show) and sends it to the audio host.
 *
 * Without it a cue's sound was fetched and decoded when the cue fired: a four-minute song takes a good
 * part of a second, so its first play started late (and was then moved later still, to keep its first
 * words), out of step with the picture. And every file ever played stayed decoded: a four-minute stereo
 * song is ~90 MB of samples, a whole show several gigabytes in the window that draws the wall. Now the
 * files on the list are decoded ahead and the rest are let go (one still playing keeps its own samples
 * until it ends).
 */
let warmIds: string[] | null = null;
let isAudioHost: () => boolean = () => false;

export function warmSounds(ids: string[]) {
  warmIds = ids;
  applyWarm();
}

function applyWarm() {
  // Only the window that plays the sound holds the samples; until a list arrives nothing is dropped.
  if (!warmIds || !isAudioHost()) return;
  const assets = useShow.getState().assets;
  // The media library not here yet (a window just opened): try again when it comes.
  if (!assets.length) return;
  const keep = new Set<string>();
  for (const id of warmIds) {
    const a = assets.find((x) => x.id === id);
    if (a?.url) keep.add(a.url);
  }
  for (const url of [...fileCache.keys()]) if (!keep.has(url)) fileCache.delete(url);
  for (const url of keep) preloadAudio(url);
}

/** Decoded files held now (diagnostics). */
export function warmSoundCount(): number {
  return fileCache.size;
}

async function playFile(url: string, when: number, volume: number, speakers?: SpeakerId[]) {
  const ac = audio();
  const buf = await loadBuffer(url);
  if (!isAudioHost()) return;
  const src = ac.createBufferSource();
  src.buffer = buf;
  const g = ac.createGain();
  g.gain.value = volume;
  src.connect(g).connect(soundOut(ac, speakers));
  src.start(Math.max(ac.currentTime, when));
}

/**
 * Cue sounds playing now, one per sound file. Firing the same sound again (re-firing its cue or
 * re-taking the scene) replaces the copy already playing instead of stacking another on top.
 *
 * A cue sound follows the live scene's clock like its videos do: Hold silences it where it is,
 * resume carries on from there, and a scrub moves it with the picture. Held, it has no source
 * node; `pos` is where it will carry on from.
 */
interface CueSound {
  /** The sound event it plays now (a glide hands it on to the event that carries it on). */
  evId: string;
  buf: AudioBuffer;
  volume: number;
  runKey: string;
  keepPlaying: boolean;
  /** Starts again from the top (its trimStart) when it ends (a music bed). */
  loop: boolean;
  /** Seconds cut off the top of the file: it plays from here (see the sound action). */
  trim: number;
  /** Seconds it fades out over before the file ends (0 = none). */
  fadeOut: number;
  /** Its level changes as it plays (a duck), on a gain of their own ahead of `gain`. */
  levels?: SoundLevel[];
  /** Surround speakers it plays on (none: the main output). */
  speakers?: SpeakerId[];
  /** Scene time (ms) of its run when it started. */
  at: number;
  /** Seconds into the file at context time `ctx0` (less than `trim`: starts that much later). */
  pos: number;
  ctx0: number;
  src: AudioBufferSourceNode | null;
  gain: GainNode | null;
  /** Its level changes (`levels`), ahead of `gain` (volume × mixer trim, fade-in, fade-out). */
  env: GainNode | null;
}
const cueSounds = new Map<string, CueSound>();

/** Mixer key of a cue sound (see ProgramState.mix). */
export const soundMixKey = soundKey;

/** The live mixer moved: glide each playing cue sound to its new level. */
function applyMix() {
  const ac = audio();
  for (const [key, s] of cueSounds) s.gain?.gain.setTargetAtTime(s.volume * mixLevel(soundMixKey(key)), ac.currentTime, 0.05);
}

/** A position past the end of a looping sound, wrapped back to where its loop starts. */
const wrap = (s: CueSound, pos: number) => (s.loop && pos > s.trim && s.buf.duration > s.trim ? s.trim + ((pos - s.trim) % (s.buf.duration - s.trim)) : pos);

/** Seconds into the file now. */
function soundPos(s: CueSound, ac: AudioContext) {
  return wrap(s, s.src ? s.pos + (ac.currentTime - s.ctx0) : s.pos);
}

/** Fade the playing node out over `seconds` from `delay` seconds on; the sound itself is kept. */
function stopNode(s: CueSound, seconds: number, delay = 0) {
  if (!s.src || !s.gain) return;
  const ac = audio();
  const from = ac.currentTime + delay;
  s.gain.gain.cancelScheduledValues(ac.currentTime);
  s.gain.gain.setValueAtTime(s.gain.gain.value, from);
  s.gain.gain.linearRampToValueAtTime(0.0001, from + seconds);
  s.src.stop(from + seconds + 0.05);
  s.src = s.gain = s.env = null;
}

/** Its own fade-out into the end of the file, on `param` at `level`: the file plays `from` s in at context time `at`. */
function scheduleTail(s: CueSound, param: AudioParam, level: number, at: number, from: number, notBefore: number) {
  if (!(s.fadeOut > 0) || s.loop) return;
  const left = s.buf.duration - from;
  const into = s.fadeOut - left;
  const start = at + Math.max(0, -into);
  // A fade already under way picks up where it is.
  param.setValueAtTime(into > 0 ? Math.max(0.0001, level * (1 - into / s.fadeOut)) : level, Math.max(start, notBefore));
  param.linearRampToValueAtTime(0.0001, at + left);
}

/** Play the sound from `pos` seconds into the file (less than its trim: from the trim, after that many seconds). */
function startNode(key: string, s: CueSound, pos: number, fadeIn = 0) {
  const ac = audio();
  const src = ac.createBufferSource();
  src.buffer = s.buf;
  src.loop = s.loop;
  if (s.loop && s.trim > 0) {
    src.loopStart = s.trim;
    src.loopEnd = s.buf.duration;
  }
  // Seconds since it started (before wrapping a loop): its level changes are timed from there.
  const since = pos - s.trim;
  pos = wrap(s, pos);
  const gain = ac.createGain();
  const level = s.volume * mixLevel(soundMixKey(key));
  const at = ac.currentTime + Math.max(0, s.trim - pos);
  const from = Math.max(s.trim, pos);
  if (fadeIn > 0) {
    gain.gain.setValueAtTime(0.0001, at);
    gain.gain.linearRampToValueAtTime(level, at + fadeIn);
  } else gain.gain.value = level;
  scheduleTail(s, gain.gain, level, at, from, at + Math.max(0, fadeIn));
  // Always its own node, so a glide can change the level changes while it plays.
  const env = ac.createGain();
  scheduleLevels(env.gain, s.levels, since, ac.currentTime);
  src.connect(env).connect(gain).connect(soundOut(ac, s.speakers));
  // The live mixer's meter reads it after its fader (engine/meters.ts; nothing is tapped unless it is shown).
  meterSource(soundMixKey(key), gain);
  src.onended = () => {
    unmeterSource(gain);
    if (cueSounds.get(key)?.src === src) cueSounds.delete(key);
  };
  src.start(at, from);
  s.src = src;
  s.gain = gain;
  s.env = env;
  s.pos = pos;
  s.ctx0 = ac.currentTime;
}

/**
 * A sound action for a file already playing (SoundEvent.glide): the playing copy carries on where it is and glides
 * from the level heard now to the event's volume and levels; nothing restarts. False: it is not playing here.
 */
function glideCueSound(key: string, ev: SoundEvent, rt: SceneRuntime): boolean {
  const s = cueSounds.get(key);
  if (!s) return false;
  s.evId = ev.id;
  s.volume = ev.volume;
  s.levels = ev.levels;
  s.keepPlaying = !!ev.keepPlaying;
  s.fadeOut = Math.max(0, ev.fadeOut ?? 0);
  // Its runKey stays: it keeps following the clock as carried music (followClock), and a seek leaves it be.
  if (!s.src || !s.gain || !s.env) return true; // held: it resumes at the new level (startNode)
  const ac = audio();
  const t = ac.currentTime;
  const level = s.volume * mixLevel(soundMixKey(key));
  // What is heard now, as a share of the new volume (the mixer trim is on both sides).
  const heard = s.gain.gain.value * s.env.gain.value;
  s.gain.gain.cancelScheduledValues(t);
  s.gain.gain.setValueAtTime(level, t);
  scheduleTail(s, s.gain.gain, level, t, soundPos(s, ac), t);
  scheduleLevels(s.env.gain, s.levels, (sceneNow(rt) - ev.at) / 1000, t, level > 1e-6 ? heard / level : undefined);
  return true;
}

function fadeOutCueSound(key: string, seconds: number) {
  const s = cueSounds.get(key);
  if (!s) return;
  cueSounds.delete(key);
  stopNode(s, seconds);
}

/** A sound cue with `fadeOthers` started: fade the other cue sounds it names (or all of them) from `when`. */
function fadeOthersFor(ev: SoundEvent, when: number, runKey: string) {
  const f = ev.fadeOthers;
  if (!f) return;
  const ac = audio();
  const delay = Math.max(0, when - ac.currentTime) + Math.max(0, f.delay ?? 0);
  const secs = Math.max(0.05, f.fade);
  for (const [key, s] of [...cueSounds]) {
    if (key === ev.assetId || (f.which !== "all" && !f.which.includes(soundMixKey(key)))) continue;
    // Only sound already playing when the fade begins (one queued to start after it plays on).
    if (s.runKey === runKey && s.at > firedAt(ev) + Math.max(0, f.delay ?? 0) * 1000) continue;
    cueSounds.delete(key);
    stopNode(s, secs, delay);
  }
}

/**
 * A new scene run took the wall: the previous runs' sounds fade out, unless marked to keep playing.
 * A scene set to stop carried sounds (`stopCarriedSounds`) fades those out too, over `carriedFade` seconds;
 * a TAKE that does not carry the story on (a retake or a jump, see ProgramState.continues) fades them
 * out as quickly as the rest.
 */
function stopSoundsOfOtherRuns(rt: SceneRuntime | null, continues: boolean, seconds = 0.8, carriedFade = 3) {
  const runKey = rt?.key ?? null;
  // The new run lists what plays on (core/music.ts carriedSounds, or chaseOverPlaying out of order), by event id.
  const listed = new Set((rt?.sounds ?? []).map((ev) => ev.id));
  for (const [key, s] of [...cueSounds]) {
    if (s.runKey === runKey || listed.has(s.evId)) continue;
    fadeOutCueSound(key, s.keepPlaying && continues ? carriedFade : seconds);
  }
}

/** The live clock as last seen (it arrives over the bus, so it is compared by value). */
let lastClock: { key: string; base: number; pausedAt: number | null } | null = null;

/**
 * The live scene was held, resumed or scrubbed: hold, resume or move its sounds with it. A sound
 * of its own run sits where the scene clock says; one carried over from an earlier scene
 * (keepPlaying) holds and resumes with the wall and moves by as much as the scrub moved it.
 */
function followClock(rt: SceneRuntime | null) {
  if (!rt) {
    lastClock = null;
    return;
  }
  const c = rt.clock;
  const prev = lastClock;
  lastClock = { key: rt.key, base: c.base, pausedAt: c.pausedAt };
  const held = c.pausedAt !== null;
  const ac = audio();
  if (prev?.key !== rt.key) {
    // A new run took the wall: carried-over sounds go on with it (or stay held if it starts held).
    for (const [key, s] of cueSounds) {
      if (held && s.src) {
        s.pos = soundPos(s, ac);
        stopNode(s, 0.06);
      } else if (!held && !s.src) startNode(key, s, s.pos, 0.03);
    }
    return;
  }
  if (prev.base === c.base && prev.pausedAt === c.pausedAt) return;
  const t = now();
  // How far the scene jumped (a scrub); a hold or a resume alone moves it by nothing.
  const jump = (c.pausedAt ?? t) - c.base - ((prev.pausedAt ?? t) - prev.base);
  for (const [key, s] of [...cueSounds]) {
    const pos = s.runKey === rt.key ? (sceneNow(rt, t) - s.at) / 1000 + s.trim : soundPos(s, ac) + jump / 1000;
    stopNode(s, 0.06);
    if (pos >= s.buf.duration && !s.loop) {
      cueSounds.delete(key);
      continue;
    }
    if (held) s.pos = pos;
    else startNode(key, s, pos, 0.03);
  }
}

/** Fade-in (s) of a sound that starts part-way through: the music chase, or music brought back after a restart. */
const RESUME_FADE = 0.5;

/**
 * Start a cue sound. `resume` (a chased or carried sound, or one this host missed: it restarted, or took over):
 * start where the scene clock says it is, however late, with a short fade-in, and carry out a fade-out that is
 * already due (`resume.fadeFrom`, scene ms).
 */
async function playCueSound(key: string, url: string, ev: SoundEvent, runKey: string, wallAt: number, resume?: SoundLife) {
  const buf = await loadBuffer(url);
  // This window handed the sound over (the output window came up) while the file loaded: the new host plays it.
  if (!isAudioHost()) return;
  const rt = useShow.getState().program.runtime;
  const own = rt?.key === runKey;
  // Its scene was replaced while the file loaded.
  if (!own && !ev.keepPlaying) return;
  const trim = Math.min(Math.max(0, ev.trimStart ?? 0), buf.duration);
  // Seconds since it started; the file is `trim` further in.
  let since = own ? (sceneNow(rt!) - ev.at) / 1000 : (now() - wallAt) / 1000;
  let at = ev.at;
  // A little late (still decoding): start from the top rather than cut its first words.
  if (!resume && since > 0 && since < 1.5) {
    at += since * 1000;
    since = 0;
  }
  const pos = since + trim;
  const old = cueSounds.get(key);
  if (old) stopNode(old, 0.15, Math.max(0, -since));
  cueSounds.delete(key);
  if (pos >= buf.duration && !ev.loop) return;
  const s: CueSound = { evId: ev.id, buf, volume: ev.volume, runKey, keepPlaying: !!ev.keepPlaying, loop: !!ev.loop, trim, fadeOut: Math.max(0, ev.fadeOut ?? 0), levels: ev.levels, speakers: ev.speakers, at, pos, ctx0: 0, src: null, gain: null, env: null };
  cueSounds.set(key, s);
  // A fade-in already under way when the file is ready picks up where it should be.
  let fadeIn = ev.fadeIn ? Math.max(0, ev.fadeIn - Math.max(0, since)) : 0;
  if (resume && since > 0) fadeIn = Math.max(fadeIn, RESUME_FADE);
  if (rt?.clock.pausedAt == null) startNode(key, s, pos, fadeIn);
  if (resume?.fadeFrom != null && own) {
    const t = sceneNow(rt!);
    const left = resume.fadeFrom + resume.fadeSecs * 1000 - Math.max(t, resume.fadeFrom);
    cueSounds.delete(key);
    stopNode(s, Math.max(0.05, left / 1000), Math.max(0, (resume.fadeFrom - t) / 1000));
  }
}

/** Asset ids of the cue sounds playing now (diagnostics for the output heartbeat). */
export function playingCueSounds(): string[] {
  return [...cueSounds.keys()];
}

/** Seconds into each playing cue sound's file, as the speakers have it (diagnostics). */
export function cueSoundPositions(): Record<string, number> {
  const ac = audio();
  return Object.fromEntries([...cueSounds].map(([k, s]) => [k, Math.round(soundPos(s, ac) * 100) / 100]));
}

/** Of those, the ones silent while the live scene is held. */
export function heldCueSounds(): string[] {
  return [...cueSounds].filter(([, s]) => !s.src).map(([k]) => k);
}

/** The announcement on the speakers now (one at a time). */
let announcing: { key: string; src: AudioBufferSourceNode; gain: GainNode } | null = null;

function fadeOutAnnouncement(seconds = 0.8) {
  const a = announcing;
  if (!a) return;
  announcing = null;
  const ac = audio();
  a.gain.gain.cancelScheduledValues(ac.currentTime);
  a.gain.gain.setValueAtTime(a.gain.gain.value, ac.currentTime);
  a.gain.gain.linearRampToValueAtTime(0.0001, ac.currentTime + seconds);
  a.src.stop(ac.currentTime + seconds + 0.05);
}

async function startAnnouncement(key: string, url: string, volume: number, speakers?: SpeakerId[]) {
  fadeOutAnnouncement(0.3);
  const ac = audio();
  const buf = await loadBuffer(url);
  if (!isAudioHost()) return;
  const src = ac.createBufferSource();
  src.buffer = buf;
  const gain = ac.createGain();
  gain.gain.value = volume;
  src.connect(gain).connect(soundOut(ac, speakers));
  src.onended = () => {
    if (announcing?.src === src) announcing = null;
  };
  src.start();
  announcing = { key, src, gain };
}

export function startProgramAudio(isHost: () => boolean): () => void {
  isAudioHost = isHost;
  const heard = new Set<string>();
  // Thunder that struck before this window started is history.
  const rt0 = useShow.getState().program.runtime;
  for (const s of rt0?.strikes ?? []) heard.add(s.id);

  const handleStrikes = (strikes: LightningStrike[]) => {
    const s = useShow.getState();
    const rt = s.program.runtime;
    if (!rt) return;
    for (const st of strikes) {
      if (heard.has(st.id)) continue;
      heard.add(st.id);
      if (!isHost() || !st.thunder) continue;
      const fx = rt.scene.components.find((c) => c.kind === "effect" && c.effect === "lightning");
      const params = (fx && rt.effects[fx.id]?.params) || {};
      const ac = audio();
      const wallAt = rt.clock.base + st.at + st.thunderDelay * 1000;
      const when = ac.currentTime + Math.max(0, (wallAt - now()) / 1000);
      if (now() - wallAt > 1500) continue; // too late to be believable
      const vol = num(params, "thunderVolume", 0.9) * Math.min(1.2, st.brightness);
      const file = str(params, "thunderAssetId");
      const asset = file ? s.assets.find((a) => a.id === file) : undefined;
      const speakers = parseSpeakers(str(params, "thunderSpeakers"));
      if (asset) void playFile(asset.url, when, vol, speakers);
      else synthThunder(when, vol, st.thunderDelay < 0.6, speakers);
    }
  };

  /**
   * Cue sounds this host has not played yet. One fired a moment ago starts as designed. One from before (this
   * window restarted, the live state was restored, or this window just became the audio host), or one the music
   * chase or a TAKE handed over part-way, comes back where it would be now if it is still sounding: music resumes
   * at the right second rather than being lost or starting over.
   */
  const handleSounds = (sounds: SoundEvent[]) => {
    const s = useShow.getState();
    const rt = s.program.runtime;
    if (!rt || !isHost()) return;
    const t = sceneNow(rt);
    let lives: Map<SoundEvent, SoundLife> | null = null;
    for (const ev of sounds) {
      if (heard.has(ev.id)) continue;
      // A window just (re)opened may have the live state before the media library: try again when it comes.
      if (ev.assetId && !s.assets.some((a) => a.id === ev.assetId)) continue;
      heard.add(ev.id);
      // Judged on the scene clock: a sound fired while the scene is held waits for the resume.
      const fired = firedAt(ev);
      const late = t - fired > 1500;
      // When its file began (a glide carries on a file that began earlier).
      const wallAt = rt.clock.base + ev.at;
      // Fades others as it starts (a chase's stop has no file and only does this); one from before has done so.
      if (!late && !ev.chase) fadeOthersFor(ev, audio().currentTime + Math.max(0, (rt.clock.base + fired - now()) / 1000), rt.key);
      const asset = ev.assetId ? s.assets.find((a) => a.id === ev.assetId) : undefined;
      // A planned sound (not downloaded yet) has no file: its fades still happen, nothing plays.
      if (!asset || !asset.url) continue;
      // Carries on the copy playing here; not playing here (this host just came up): it comes back below.
      if (ev.glide && glideCueSound(asset.id, ev, rt)) continue;
      if (!late && !ev.chase && !ev.glide) {
        void playCueSound(asset.id, asset.url, ev, rt.key, wallAt).catch((e) => console.warn("sound failed", e));
        continue;
      }
      lives ??= new Map(soundLives(rt.sounds ?? []).map((l) => [l.ev, l]));
      const life = lives.get(ev);
      if (!life || !lifeAudible(life, t)) continue;
      void playCueSound(asset.id, asset.url, ev, rt.key, wallAt, life).catch((e) => console.warn("sound failed", e));
    }
  };

  /**
   * A seek rebuilt the live run (seekScene): its sounds are now the ones of the moment it went to. Sounds this
   * run started are let go and the rebuilt ones come back where the clock says (handleSounds, as after a
   * restart); music carried in from earlier scenes moves with the clock (followClock), and comes back if a
   * cue of this scene had faded it before the seek went back.
   */
  const resync = (rt: SceneRuntime) => {
    if (!isHost()) return;
    for (const [key, s] of [...cueSounds]) if (s.runKey === rt.key) fadeOutCueSound(key, 0.08);
    for (const ev of rt.sounds ?? []) if (ev.assetId && !cueSounds.has(ev.assetId)) heard.delete(ev.id);
  };

  /** Hand over: a window that stops being the audio host lets its sounds go, so they are never doubled. */
  let wasHost = isHost();
  const checkHost = () => {
    const host = isHost();
    if (host === wasHost) return;
    wasHost = host;
    // Sound cards of other speakers are opened only in the window that plays the sound.
    refreshSpeakers();
    const rt = useShow.getState().program.runtime;
    if (host) {
      prepareThunderNoise();
      applyWarm();
      if (rt?.sounds) handleSounds(rt.sounds);
      return;
    }
    for (const key of [...cueSounds.keys()]) fadeOutCueSound(key, 0.5);
    for (const ev of rt?.sounds ?? []) heard.delete(ev.id);
    // No longer playing anything: let the decoded files go (the new host has its own).
    fileCache.clear();
  };
  if (wasHost) {
    prepareThunderNoise();
    applyWarm();
  }
  const hostTick = setInterval(checkHost, 500);
  const stopSpeakers = startSpeakers();
  // Whatever is already playing when this window starts comes back now.
  if (rt0?.sounds) handleSounds(rt0.sounds);

  // An announcement already under way when this window started is not replayed.
  const ann0 = useShow.getState().program.announce;
  if (ann0) heard.add(ann0.key);

  const handleAnnounce = (a: NonNullable<ReturnType<typeof useShow.getState>["program"]["announce"]>) => {
    if (a.stoppedAt) {
      if (announcing?.key === a.key) fadeOutAnnouncement();
      return;
    }
    if (heard.has(a.key)) return;
    heard.add(a.key);
    if (!isHost() || now() - a.at > 2000) return;
    const asset = useShow.getState().assets.find((x) => x.id === a.assetId);
    if (asset) void startAnnouncement(a.key, asset.url, a.volume, a.speakers).catch((e) => console.warn("announcement failed", e));
  };

  const unsub = useShow.subscribe((s, prev) => {
    checkHost();
    if (s.assets !== prev.assets) applyWarm();
    const ann = s.program.announce;
    if (ann && ann !== prev.program.announce) handleAnnounce(ann);
    const runKey = s.program.runtime?.key ?? null;
    if (runKey !== (prev.program.runtime?.key ?? null)) {
      stopSoundsOfOtherRuns(s.program.runtime, !!s.program.continues);
      // Back from nothing live (the operator window reloaded and restored the wall): its sounds were faded out
      // with the gap, so let handleSounds bring back the ones still sounding, where the clock says.
      if (!prev.program.runtime && s.program.runtime) for (const ev of s.program.runtime.sounds ?? []) if (ev.assetId && !cueSounds.has(ev.assetId)) heard.delete(ev.id);
    }
    if (s.program.runtime !== prev.program.runtime) followClock(s.program.runtime);
    const rebuilt = s.program.runtime?.rebuiltAt;
    if (rebuilt && rebuilt !== prev.program.runtime?.rebuiltAt && runKey === (prev.program.runtime?.key ?? null)) resync(s.program.runtime!);
    if (s.program.mix !== prev.program.mix) applyMix();
    const a = s.program.runtime?.strikes;
    if (a && a !== prev.program.runtime?.strikes) handleStrikes(a);
    const b = s.program.runtime?.sounds;
    if (b && (b !== prev.program.runtime?.sounds || s.assets !== prev.assets || rebuilt !== prev.program.runtime?.rebuiltAt)) handleSounds(b);
  });
  return () => {
    unsub();
    clearInterval(hostTick);
    stopSpeakers();
  };
}

/** Thunder's speakers: an effect param holds them as "left,right" ("" = the main output). */
export function parseSpeakers(v: string): SpeakerId[] | undefined {
  const ids = v.split(",").map((x) => x.trim()).filter(isSpeakerId);
  return ids.length ? ids : undefined;
}

/** Browsers need a user gesture before audio can start. */
export function unlockAudio() {
  try {
    audio();
  } catch {
    /* ignore */
  }
}
