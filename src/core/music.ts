// Cue sound lifetimes and envelopes, shared by the runtime, the audio host and the jump planner.
import { sceneNow } from "./clock";
import type { CueAction, SceneRuntime, SoundEvent, SoundLevel, SoundPan, SpeakerId } from "./types";

/** Mixer key of a cue sound (see ProgramState.mix). */
export const soundKey = (assetId: string) => `sound:${assetId}`;

/** How long (s) a sound replaced by a new copy of itself takes to go (engine/audio.ts). */
const REPLACE_FADE = 0.15;
/** How long (s) a sound already playing takes to reach the level a new sound action for it asks for (no fadeIn). */
export const GLIDE_FADE = 2;
/** A copy carried on by a glide hands over at once: it is the same sound. */
const GLIDE_HANDOVER = 0.02;

/** When a sound event was fired (a glide keeps `at` where its file began). */
export const firedAt = (ev: SoundEvent) => ev.glide?.at ?? ev.at;

/**
 * Lengths of sound files (s) as the app knows them: the engine registers its lookup (engine/musicChase.ts), so the
 * reducer can tell whether a sound carried in is still playing. Unknown = assumed still playing.
 */
let knownLength: (assetId: string) => number | undefined = () => undefined;
export function setSoundLengths(fn: (assetId: string) => number | undefined) {
  knownLength = fn;
}

export interface SoundLife {
  ev: SoundEvent;
  /** Time (ms, the events' clock) its fade-out starts; null = nothing stops it (it may still end by itself). */
  fadeFrom: number | null;
  /** Seconds that fade takes. */
  fadeSecs: number;
  /** Time (ms) it ends by itself (a sound that does not loop, length known); null = loops or unknown. */
  endsAt: number | null;
}

/**
 * When each sound event stops: replaced by a later copy of the same file, faded by a later sound's fadeOthers
 * (or a chase's stop) when it was already playing as that fade began, or at the end of its file. Events are in the order they were fired. Stop-only events
 * (no assetId) are left out of the result.
 */
export function soundLives(events: SoundEvent[], duration?: (assetId: string) => number | undefined): SoundLife[] {
  const out: SoundLife[] = [];
  events.forEach((ev, i) => {
    if (!ev.assetId) return;
    let fadeFrom: number | null = null;
    let fadeSecs = 0;
    const kill = (from: number, secs: number) => {
      if (fadeFrom === null || from < fadeFrom) {
        fadeFrom = from;
        fadeSecs = secs;
      }
    };
    if (ev.scheduledStop) kill(ev.scheduledStop.from, ev.scheduledStop.seconds);
    for (const k of events.slice(i + 1)) {
      if (k.assetId === ev.assetId) kill(firedAt(k), k.glide ? GLIDE_HANDOVER : REPLACE_FADE);
      else if (k.fadeOthers && (k.fadeOthers.which === "all" || k.fadeOthers.which.includes(soundKey(ev.assetId)))) {
        // A fade stops sound already playing when it begins, never one that starts afterwards.
        const from = firedAt(k) + Math.max(0, k.fadeOthers.delay ?? 0) * 1000;
        if (ev.at <= from) kill(from, Math.max(0.05, k.fadeOthers.fade));
      }
    }
    const d = ev.loop ? undefined : duration?.(ev.assetId);
    const endsAt = d ? ev.at + Math.max(0, d - (ev.trimStart ?? 0)) * 1000 : null;
    // Its own fade-out before the file ends.
    if (endsAt !== null && ev.fadeOut && ev.fadeOut > 0) kill(Math.max(ev.at, endsAt - ev.fadeOut * 1000), ev.fadeOut);
    out.push({ ev, fadeFrom, fadeSecs, endsAt });
  });
  return out;
}

/** Still heard at time t (ms), a fade-out under way included. */
export function lifeAudible(l: SoundLife, t: number): boolean {
  return l.ev.at <= t && (l.fadeFrom === null || l.fadeFrom + l.fadeSecs * 1000 > t) && (l.endsAt === null || l.endsAt > t);
}

/** Playing at time t (ms) and not being faded out. */
export function lifePlaying(l: SoundLife, t: number): boolean {
  return lifeAudible(l, t) && (l.fadeFrom === null || l.fadeFrom > t);
}

/** A sound's level (share of its volume) `since` seconds after it started, from its level changes. */
export function levelAt(levels: SoundLevel[] | undefined, since: number): number {
  let level = 1;
  for (const p of [...(levels ?? [])].sort((a, b) => a.at - b.at)) {
    if (since <= p.at) break;
    const fade = Math.max(0, p.fade ?? 0);
    level = fade > 0 && since < p.at + fade ? level + (p.level - level) * ((since - p.at) / fade) : p.level;
  }
  return level;
}

/**
 * Glide a gain node through a sound's level changes: `since` seconds after it started is now (context
 * time `ctxNow`); a change already under way picks up where it is.
 */
export function scheduleLevels(param: AudioParam, levels: SoundLevel[] | undefined, since: number, ctxNow: number, startLevel?: number) {
  param.cancelScheduledValues(ctxNow);
  // `startLevel`: the level it is at now (a glide picks up from what is heard, not from what was designed).
  param.setValueAtTime(Math.max(0.0001, startLevel ?? levelAt(levels, since)), ctxNow);
  for (const p of [...(levels ?? [])].sort((a, b) => a.at - b.at)) {
    const end = p.at + Math.max(0, p.fade ?? 0);
    if (end <= since) continue;
    const from = Math.max(since, p.at);
    if (startLevel === undefined || from > since) param.setValueAtTime(Math.max(0.0001, levelAt(levels, from)), ctxNow + (from - since));
    param.linearRampToValueAtTime(Math.max(0.0001, p.level), ctxNow + (end - since));
  }
}

/** One key per set of speakers ("" = the main output), so a move can tell where it is going from where it is. */
export const speakerSetKey = (speakers: SpeakerId[] | undefined) => [...new Set(speakers ?? [])].sort().join(",");
/** The speakers of a speakerSetKey (empty = the main output). */
export const speakersOfKey = (key: string) => (key ? (key.split(",") as SpeakerId[]) : []);

/** Every set of speakers a sound plays on at some point: where it starts, then each move. */
export function panKeys(speakers: SpeakerId[] | undefined, pans: SoundPan[] | undefined): string[] {
  return [...new Set([speakerSetKey(speakers), ...(pans ?? []).map((p) => speakerSetKey(p.speakers))])];
}

/**
 * How much of a sound goes to each set of speakers `since` seconds after it started (shares adding up to 1): it
 * starts all on `speakers`; a move crossfades from wherever it is then to the move's speakers over its fade.
 */
export function panMix(speakers: SpeakerId[] | undefined, pans: SoundPan[] | undefined, since: number): Map<string, number> {
  let w = new Map<string, number>([[speakerSetKey(speakers), 1]]);
  for (const p of [...(pans ?? [])].sort((a, b) => a.at - b.at)) {
    if (since <= p.at) break;
    const fade = Math.max(0, p.fade ?? 0);
    const x = fade > 0 && since < p.at + fade ? (since - p.at) / fade : 1;
    const to = speakerSetKey(p.speakers);
    const next = new Map<string, number>();
    for (const [k, v] of w) next.set(k, v * (1 - x));
    next.set(to, (next.get(to) ?? 0) + x);
    w = next;
  }
  return w;
}

/**
 * Glide one gain per set of speakers through a sound's moves (equal power: the gain is the square root of the
 * share, so a crossfade keeps its loudness). `since` seconds after it started is now, at context time `ctxNow`.
 */
export function schedulePans(params: Map<string, AudioParam>, speakers: SpeakerId[] | undefined, pans: SoundPan[] | undefined, since: number, ctxNow: number) {
  const at = (t: number, ramp: boolean) => {
    const w = panMix(speakers, pans, t);
    for (const [k, param] of params) {
      const v = Math.sqrt(w.get(k) ?? 0);
      if (ramp) param.linearRampToValueAtTime(v, ctxNow + (t - since));
      else param.setValueAtTime(v, ctxNow + (t - since));
    }
  };
  for (const param of params.values()) param.cancelScheduledValues(ctxNow);
  at(since, false);
  for (const p of [...(pans ?? [])].sort((a, b) => a.at - b.at)) {
    const fade = Math.max(0, p.fade ?? 0);
    const end = p.at + fade;
    if (end <= since) continue;
    const from = Math.max(since, p.at);
    // Hold until the move starts, then crossfade in short straight pieces along the equal-power curve.
    if (from > since) at(from, false);
    const steps = fade > 0 ? Math.max(2, Math.ceil(((end - from) / fade) * 16)) : 1;
    for (let i = 1; i <= steps; i++) at(from + ((end - from) * i) / steps, true);
  }
}

/**
 * Move the playing sound `from` to other speakers from time t (ms), gliding over `fade` seconds: the same place,
 * level and level changes; its later automatic moves give way to this one. See the sound.move action.
 */
export function moveSound(from: SoundEvent, speakers: SpeakerId[], t: number, fade: number, id: string): SoundEvent {
  const since = (t - from.at) / 1000;
  const pans: SoundPan[] = [...(from.pans ?? []).filter((p) => p.at < since), { at: since, speakers: [...speakers], fade: Math.max(0, fade) }];
  const ev: SoundEvent = { ...from, id, pans, glide: { from: from.id, at: t, fade: Math.max(0.05, fade), move: true } };
  delete ev.chase;
  delete ev.fadeOthers;
  return ev;
}

/** Share of its volume a sound is at `since` s after it started: its level changes and a fade-in under way. */
export function shareAt(ev: SoundEvent, since: number): number {
  const fi = ev.fadeIn ?? 0;
  return levelAt(ev.levels, since) * (fi > 0 && since < fi ? Math.max(0, since) / fi : 1);
}

/**
 * The sound of `assetId` playing at time t (ms) that a new sound event for that file should carry on instead of
 * starting again: by default only one carried in from an earlier scene or chased in (or carried on so before).
 */
export function playingToCarryOn(events: SoundEvent[], assetId: string, t: number, carriedOnly = true, duration: (assetId: string) => number | undefined = knownLength): SoundEvent | null {
  let found: SoundEvent | null = null;
  for (const l of soundLives(events, duration)) if (l.ev.assetId === assetId && (!carriedOnly || l.ev.chase || l.ev.glide) && lifePlaying(l, t)) found = withPendingStop(l);
  return found;
}

/**
 * Carry `from` on with what `to` asks for, from time t (ms): the same place in the same file (start, trim, loop
 * and speakers stay `from`'s), gliding over `fade` seconds from the level it is at to `to`'s volume and level, then
 * following `to`'s later level changes. `to.at` is where `to`'s own clock starts (its levels are timed from there).
 */
export function glideSound(from: SoundEvent, to: SoundEvent, t: number, fade: number, id: string): SoundEvent {
  const since = (t - from.at) / 1000;
  const cur = from.volume * shareAt(from, since);
  const toSince = (t - to.at) / 1000;
  fade = Math.max(0.05, fade);
  const quiet = !(to.volume > 1e-4);
  // Level changes are shares of the volume: a glide down to silence keeps a volume to be a share of.
  const volume = quiet ? Math.max(cur, 1e-4) : to.volume;
  const target = quiet ? 0 : levelAt(to.levels, toSince + fade);
  const shift = (to.at - from.at) / 1000;
  const levels: SoundLevel[] = [
    { at: 0, level: cur / volume },
    { at: since, level: target, fade },
    ...(to.levels ?? []).filter((p) => p.at >= toSince + fade).map((p) => ({ ...p, at: p.at + shift })),
  ];
  const ev: SoundEvent = { id, assetId: from.assetId, at: from.at, volume, keepPlaying: !!to.keepPlaying, levels, glide: { from: from.id, at: t, fade } };
  if (from.scheduledStop) ev.scheduledStop = from.scheduledStop;
  if (from.loop) ev.loop = true;
  if (from.trimStart) ev.trimStart = from.trimStart;
  const fadeOut = to.fadeOut ?? from.fadeOut;
  if (fadeOut) ev.fadeOut = fadeOut;
  if (from.speakers?.length) ev.speakers = from.speakers;
  // Its moves so far go on; moves of the action that carries it on follow, timed from that action.
  const pans = [...(from.pans ?? []).filter((p) => p.at < since), ...(to.pans ?? []).filter((p) => p.at >= toSince).map((p) => ({ ...p, at: p.at + shift }))];
  if (pans.length) ev.pans = pans;
  if (to.fadeOthers) ev.fadeOthers = to.fadeOthers;
  return ev;
}

/**
 * Seconds into its file at time t (ms), wrapped for a loop when the length is known. A trimmed sound starts at
 * its trimStart (and loops back to it); less than that means it has not started yet.
 */
export function filePos(ev: SoundEvent, t: number, duration?: number): number {
  const trim = ev.trimStart ?? 0;
  const pos = (t - ev.at) / 1000 + trim;
  return ev.loop && duration && duration > trim && pos > trim ? trim + ((pos - trim) % (duration - trim)) : pos;
}

/**
 * A TAKE that carries the story on: the sounds of the run going off that keep playing, as events of the new run
 * (scene clock starting at `startedAt`, wall ms), so the new run's list says what is playing and a restarted
 * audio host can bring them back. Same ids (the audio host already plays them); their fades of other audio
 * are done and are left behind.
 */
export function carriedSounds(rt: SceneRuntime, startedAt: number, wall: number): SoundEvent[] {
  const t = sceneNow(rt, wall);
  // The file keeps playing between the TAKE and the new run's scene time 0.
  const shift = t + (startedAt - wall);
  return soundLives(rt.sounds ?? [], knownLength)
    .filter((l) => l.ev.keepPlaying && lifePlaying(l, t))
    .map((life) => carryInto(life, shift));
}

/** Keep a scheduled external fade on this file only. The file's own tail is already in fadeOut. */
function withPendingStop({ ev, fadeFrom, fadeSecs, endsAt }: SoundLife): SoundEvent {
  if (fadeFrom === null || (endsAt !== null && ev.fadeOut && fadeFrom === Math.max(ev.at, endsAt - ev.fadeOut * 1000))) return ev;
  return { ...ev, scheduledStop: { from: fadeFrom, seconds: fadeSecs } };
}

/** Rebase without bringing along an instruction to stop unrelated audio in the next scene. */
export function carryInto(life: SoundLife, shift: number, chase = true): SoundEvent {
  const { fadeOthers: _f, glide: _g, scheduledStop, ...rest } = withPendingStop(life);
  const stop = scheduledStop && { ...scheduledStop, from: scheduledStop.from - shift };
  return { ...rest, at: rest.at - shift, chase, ...(stop && { scheduledStop: stop }) };
}

export type SoundAction = Extract<CueAction, { type: "sound" | "sound.move" | "audio.fade" }>;
export function isSoundAction(a: CueAction): a is SoundAction {
  return a.type === "sound" || a.type === "sound.move" || a.type === "audio.fade";
}

/** Use the same stop, trim, carry, move and level rules for playback and nominal time. */
export function soundAction(sounds: SoundEvent[], cmd: SoundAction, t: number, id: string, duration = knownLength): SoundEvent | null {
  if (cmd.type === "audio.fade") {
    if (cmd.which !== "all" && !cmd.which.length) return null;
    return { id, assetId: "", at: t, volume: 0, fadeOthers: { which: cmd.which, fade: Math.max(0, cmd.fade) } };
  }
  if (cmd.type === "sound.move") {
    const prev = cmd.assetId && playingToCarryOn(sounds, cmd.assetId, t, false, duration);
    return prev ? moveSound(prev, cmd.speakers ?? [], t, cmd.fade, id) : null;
  }
  if (!cmd.assetId) return null;
  const ev: SoundEvent = { id, assetId: cmd.assetId, at: t, volume: cmd.volume, keepPlaying: !!cmd.keepPlaying };
  if (cmd.loop) ev.loop = true;
  if (cmd.fadeIn && cmd.fadeIn > 0) ev.fadeIn = cmd.fadeIn;
  if (cmd.trimStart && cmd.trimStart > 0) ev.trimStart = cmd.trimStart;
  if (cmd.fadeOut && cmd.fadeOut > 0) ev.fadeOut = cmd.fadeOut;
  if (cmd.levels?.length) ev.levels = cmd.levels;
  if (cmd.fadeOthers && (cmd.fadeOthers.which === "all" || cmd.fadeOthers.which.length)) ev.fadeOthers = cmd.fadeOthers;
  if (cmd.speakers?.length) ev.speakers = cmd.speakers;
  if (cmd.pans?.length) ev.pans = cmd.pans;
  // The file is already playing, carried in from an earlier scene: it carries on and glides to this level.
  const prev = playingToCarryOn(sounds, cmd.assetId, t, true, duration);
  return prev ? glideSound(prev, ev, t, cmd.fadeIn && cmd.fadeIn > 0 ? cmd.fadeIn : GLIDE_FADE, ev.id) : ev;
}
