// Program audio: thunder for lightning strikes and sound cues (a re-fired sound replaces itself). Runs only in
// the window that is the audio host so sound is never doubled between operator and output.

import { now, sceneNow } from "@/core/clock";
import { num, str } from "@/core/effects";
import { firedAt, lifeAudible, panKeys, scheduleLevels, schedulePans, soundKey, soundLives, speakersOfKey } from "@/core/music";
import type { LightningStrike, SceneRuntime, SoundEvent, SoundLevel, SoundPan, SpeakerId } from "@/core/types";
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
  /** Its moves to other speakers as it plays (see the sound action), timed from its start. */
  pans?: SoundPan[];
  /** One gain per set of speakers it is on at some point (speakerSetKey), after `gain`: where its moves crossfade. */
  outs: Map<string, GainNode> | null;
  /** Scene time (ms) of its run when it started. */
  at: number;
  /** Seconds into the file at context time `ctx0` (less than `trim`: starts that much later). */
  pos: number;
  ctx0: number;
  /** A scheduled fade belongs to this scene clock. Keep its node reachable until it ends. */
  stop?: { from: number; seconds: number };
  /** Own gain, so a delayed fade never disables trim changes or cancels a fade-in. */
  release?: GainNode;
  src: AudioBufferSourceNode | null;
  gain: GainNode | null;
  /** Its level changes (`levels`), ahead of `gain` (volume × mixer trim, fade-in, fade-out). */
  env: GainNode | null;
}
const cueSounds = new Map<string, CueSound>();

/** Mixer key of a cue sound (see ProgramState.mix). */
export const soundMixKey = soundKey;

/**
 * The live mixer moved, or a new scene is live (levels are kept per scene): glide each playing cue sound to its
 * level. `glide` is the time constant in seconds: a fader move follows the hand, a scene change eases over ~1 s.
 */
function applyMix(glide = 0.05) {
  const ac = audio();
  for (const [key, s] of cueSounds) s.gain?.gain.setTargetAtTime(s.volume * mixLevel(soundMixKey(key)), ac.currentTime, glide);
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
  s.release = undefined;
  s.outs = null;
}

/**
 * Send the sound after its fader to its speakers: one gain per set of speakers it plays on at some point, glided
 * through its moves (core/music.ts schedulePans). `since`: seconds since it started, now. Sets missing from `outs`
 * (a move just added) are connected too.
 */
function routeOuts(s: CueSound, since: number) {
  if (!s.gain) return;
  const ac = audio();
  s.outs ??= new Map();
  for (const key of panKeys(s.speakers, s.pans)) {
    if (s.outs.has(key)) continue;
    const g = ac.createGain();
    g.gain.value = 0;
    s.gain.connect(g).connect(soundOut(ac, speakersOfKey(key)));
    s.outs.set(key, g);
  }
  schedulePans(new Map([...s.outs].map(([k, g]) => [k, g.gain])), s.speakers, s.pans, since, ac.currentTime);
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
  s.release = ac.createGain();
  src.connect(env).connect(s.release).connect(gain);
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
  s.outs = null;
  routeOuts(s, since);
  s.pos = pos;
  s.ctx0 = ac.currentTime;
}

/**
 * A sound action for a file already playing (SoundEvent.glide): the playing copy carries on where it is and glides
 * from the level heard now to the event's volume and levels; nothing restarts. False: it is not playing here.
 */
function glideCueSound(key: string, ev: SoundEvent, rt: SceneRuntime): boolean {
  const s = cueSounds.get(key);
  if (!s || s.evId !== ev.glide?.from || (s.stop && s.stop.from <= sceneNow(rt))) return false;
  s.evId = ev.id;
  s.runKey = rt.key;
  s.at = ev.at;
  s.speakers = ev.speakers;
  s.pans = ev.pans;
  if (s.src && s.gain) routeOuts(s, (sceneNow(rt) - ev.at) / 1000);
  // A move (the sound.move action) changes only where it plays: its level goes on as it was.
  if (ev.glide?.move) return true;
  s.volume = ev.volume;
  s.levels = ev.levels;
  s.keepPlaying = !!ev.keepPlaying;
  s.fadeOut = Math.max(0, ev.fadeOut ?? 0);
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

/** A delayed fade must still be interruptible by Hold, a seek, a TAKE or audio-host handoff. */
function scheduleStop(s: CueSound, t: number) {
  if (!s.stop || !s.src || !s.release) return;
  const ac = audio();
  const { from, seconds } = s.stop;
  const delay = (from - t) / 1000;
  const start = ac.currentTime + Math.max(0, delay);
  const end = ac.currentTime + Math.max(0, delay + seconds);
  const gain = s.release.gain;
  gain.cancelScheduledValues(start);
  gain.setValueAtTime(Math.max(0.0001, Math.min(1, (delay + seconds) / seconds)), start);
  gain.linearRampToValueAtTime(0.0001, end);
  s.src.stop(end + 0.02);
}

/**
 * A new scene run took the wall: the previous runs' sounds fade out, unless marked to keep playing.
 * A scene set to stop carried sounds (`stopCarriedSounds`) fades those out too, over `carriedFade` seconds;
 * a TAKE that does not carry the story on (a retake or a jump, see ProgramState.continues) fades them
 * out as quickly as the rest.
 */
function stopSoundsOfOtherRuns(rt: SceneRuntime | null, continues: boolean, seconds = 0.8, carriedFade = 3) {
  const runKey = rt?.key ?? null;
  const listed = new Map((rt?.sounds ?? []).map((ev) => [ev.id, ev]));
  for (const [key, s] of [...cueSounds]) {
    if (s.runKey === runKey) continue;
    const carried = listed.get(s.evId);
    if (carried && rt) {
      s.runKey = rt.key;
      s.at = carried.at;
      s.stop = carried.scheduledStop;
      continue;
    }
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
function followClock(rt: SceneRuntime | null, rebuilt: boolean) {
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
      } else if (!held && !s.src) {
        startNode(key, s, s.pos, 0.03);
        scheduleStop(s, sceneNow(rt));
      }
    }
    return;
  }
  // A rebuild replaces all nodes from its snapshot, except an explicit leave-audio-alone rewind.
  if (rebuilt || (prev.base === c.base && prev.pausedAt === c.pausedAt)) return;
  const t = now();
  for (const [key, s] of [...cueSounds]) {
    const pos = (sceneNow(rt, t) - s.at) / 1000 + s.trim;
    stopNode(s, 0.06);
    if (pos >= s.buf.duration && !s.loop) {
      cueSounds.delete(key);
      continue;
    }
    if (held) s.pos = pos;
    else {
      startNode(key, s, pos, s.stop ? 0 : 0.03);
      scheduleStop(s, sceneNow(rt, t));
    }
  }
}

/** Fade-in (s) of a sound that starts part-way through: the music chase, or music brought back after a restart. */
const RESUME_FADE = 0.5;

/** Resolve against the current snapshot *after* decoding. Even keepPlaying needs an
 * actual carry into the new scene. An older decode must never replace a newer copy. */
async function playCueSound(key: string, url: string, id: string, resume: boolean) {
  const buf = await loadBuffer(url);
  if (!isAudioHost()) return;
  const rt = useShow.getState().program.runtime;
  if (!rt || cueSounds.get(key)?.evId === id) return;
  const life = soundLives(rt.sounds ?? []).reverse().find((l) => l.ev.assetId === key);
  if (!life || life.ev.id !== id) return;
  const ev = life.ev;
  const t = sceneNow(rt);
  if (life.fadeFrom !== null && t >= life.fadeFrom + life.fadeSecs * 1000) return;
  const trim = Math.min(Math.max(0, ev.trimStart ?? 0), buf.duration);
  const since = (t - ev.at) / 1000;
  const pos = since + trim;
  const old = cueSounds.get(key);
  if (old) stopNode(old, 0.15, Math.max(0, -since));
  cueSounds.delete(key);
  if (pos >= buf.duration && !ev.loop) return;
  const s: CueSound = { evId: ev.id, buf, volume: ev.volume, runKey: rt.key, keepPlaying: !!ev.keepPlaying, loop: !!ev.loop, trim, fadeOut: Math.max(0, ev.fadeOut ?? 0), levels: ev.levels, speakers: ev.speakers, pans: ev.pans, outs: null, at: ev.at, pos, ctx0: 0, src: null, gain: null, env: null };
  cueSounds.set(key, s);
  if (life.fadeFrom !== null) s.stop = { from: life.fadeFrom, seconds: life.fadeSecs };
  let fadeIn = Math.max(0, (ev.fadeIn ?? 0) - Math.max(0, since));
  if (resume && since > 0) fadeIn = Math.max(fadeIn, RESUME_FADE);
  if (rt.clock.pausedAt == null) {
    startNode(key, s, pos, s.stop && s.stop.from <= t ? 0 : fadeIn);
    scheduleStop(s, t);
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
  const handleSounds = (sounds: SoundEvent[], rebuilt = false) => {
    const state = useShow.getState();
    const rt = state.program.runtime;
    if (!rt || !isHost()) return;
    const t = sceneNow(rt);
    const latest = new Map(soundLives(sounds).map((l) => [l.ev.assetId, l]));
    for (const [key, life] of latest) {
      const { ev, fadeFrom, fadeSecs } = life;
      const playing = cueSounds.get(key);
      if (playing?.evId === ev.id) {
        heard.add(ev.id);
        if (fadeFrom != null && (playing.stop?.from !== fadeFrom || playing.stop.seconds !== fadeSecs)) {
          playing.stop = { from: fadeFrom, seconds: fadeSecs };
          scheduleStop(playing, t);
        }
        continue;
      }
      if (heard.has(ev.id)) continue;
      const asset = state.assets.find((a) => a.id === key);
      if (!asset?.url) continue;
      heard.add(ev.id);
      if (fadeFrom != null && !lifeAudible(life, Math.max(t, ev.at))) continue;
      if (ev.glide && glideCueSound(key, ev, rt)) {
        if (playing && fadeFrom != null) {
          playing.stop = { from: fadeFrom, seconds: fadeSecs };
          scheduleStop(playing, t);
        }
        continue;
      }
      const resume = rebuilt || !!ev.chase || !!ev.glide || t - firedAt(ev) > 1500;
      void playCueSound(key, asset.url, ev.id, resume).catch((e) => {
        heard.delete(ev.id);
        console.warn("sound failed", e);
      });
    }
  };

  /** Stop old nodes before following a rebuilt clock. A carried sound may have ended or
   * been faded at the destination. A rewind with recall off explicitly retains its ids. */
  const resync = (rt: SceneRuntime) => {
    if (!isHost()) return;
    const t = sceneNow(rt);
    for (const [key, s] of [...cueSounds]) {
      const ev = rt.preserveAudio && rt.sounds?.find((x) => x.id === s.evId);
      if (ev) {
        s.at = ev.at;
        s.stop = ev.scheduledStop;
        if (!s.src && rt.clock.pausedAt === null) {
          startNode(key, s, (t - s.at) / 1000 + s.trim, 0.03);
          scheduleStop(s, t);
        }
      } else fadeOutCueSound(key, 0.06);
    }
    for (const ev of rt.sounds ?? []) heard.delete(ev.id);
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
    const rebuilt = s.program.runtime?.rebuiltAt;
    const changed = !!rebuilt && rebuilt !== prev.program.runtime?.rebuiltAt;
    if (changed && runKey === (prev.program.runtime?.key ?? null)) resync(s.program.runtime!);
    if (s.program.runtime !== prev.program.runtime) followClock(s.program.runtime, changed);
    const sceneChanged = (s.program.runtime?.scene.id ?? null) !== (prev.program.runtime?.scene.id ?? null);
    if (sceneChanged) applyMix(0.3);
    else if (s.program.mix !== prev.program.mix) applyMix();
    const a = s.program.runtime?.strikes;
    if (a && a !== prev.program.runtime?.strikes) handleStrikes(a);
    const b = s.program.runtime?.sounds;
    if (b && (b !== prev.program.runtime?.sounds || s.assets !== prev.assets || rebuilt !== prev.program.runtime?.rebuiltAt)) handleSounds(b, changed);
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
