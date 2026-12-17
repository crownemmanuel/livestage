// Operator-side services: authoritative simulation loop, cue runner, keyboard control,
// broadcasting state to the audience output window, output watchdog, live-state
// persistence and show-control I/O (incoming triggers, outgoing notifications, media markers).

import { now, sceneNow } from "@/core/clock";
import { uid } from "@/core/ids";
import { onBus, packProgram, send } from "@/core/bus";
import { clipStateAt } from "@/core/clipActor";
import { LION_KEYMAP, LION_MOVE_KEYS } from "@/core/lion";
import { destroyOutputWindow, isOutputOpen, openOutputWindow, outputClosedByUs } from "@/core/platform";
import { applyCommand, createPoses, createRuntime, mediaElapsed, type Command } from "@/core/runtime";
import { stepActors, type ActorInput } from "@/core/sim";
import { steadyInterval } from "@/core/steadyTimer";
import type { ActorPoses, Cue, CueAction, IoAction, IoMessage, MediaMarker, MediaSettings, Scene, SceneRuntime, SoundEvent, TimerOp, TransitionSpec } from "@/core/types";
import { flowNext, nextPlayable, playable, sceneCodes } from "@/core/groups";
import { carriedSounds, carryInto, isSoundAction, lifePlaying, soundLives } from "@/core/music";
import { runCuePins } from "@/core/timeline";
import { isBed, jumpStarts } from "@/core/musicPlan";
import { create } from "zustand";
import { cueStarts, layoutScene, timelineAssetIds, timelineEnv } from "./timeline";
import { useProject } from "@/store/project";
import { useShow, type Target } from "@/store/show";
import { describeMessage, ioLog, sendMessage, setIoActionHandler, startIo } from "./io";
import { startSurface } from "./surface";
import { startStreamDeck } from "./streamdeck";
import { isSoundMicMessage, micMoveVerdict, type MicMove } from "@/core/soundControl";
// transport.ts imports this module too; only functions cross, at run time, so the cycle is safe.
import { knownDuration, probeDurations } from "./transport";
import { lightAnchorAfter, pageFollowsClock, type LightAnchor } from "@/core/stageLight";
import { clockStageLight, mirrorToStageLight, pollStageLightClock } from "./stageLight";
import { previewLightsAllowed } from "./wallVideoLink";
import { chaseSeed, chaseMusicOn, learnSoundLengths, musicAt, soundDuration } from "./musicChase";
import { armLiveState, flushLiveState, loadLiveState, setFollowSource, setPendingSource, startLiveStatePersistence, type PendingRecord } from "./persist";
import { warmSounds } from "./audio";
import { mp4Duration } from "@/render/video/mp4";
import { notePlayback, watchOperatorStalls } from "./playbackLog";

// ---------------------------------------------------------------- take

/**
 * Length (s) of a media file. An MP4 / MOV file's is read from its index (render/video/mp4.ts): on the Mac a
 * <video> is an AVPlayer in the GPU process both windows share, and opening one just to read a length can hold
 * that process (docs/PERFORMANCE.md). Anything else, or a file the index reader cannot read, opens a <video>.
 */
export async function probeDuration(url: string): Promise<number | null> {
  let path = url.split(/[?#]/)[0];
  try {
    path = decodeURIComponent(path);
  } catch {
    /* keep it */
  }
  if (/\.(mp4|m4v|mov|m4a)$/i.test(path)) {
    const d = await mp4Duration(url);
    if (d) return d;
  }
  return probeWithElement(url);
}

function probeWithElement(url: string): Promise<number | null> {
  return new Promise((resolve) => {
    const v = document.createElement("video");
    let settled = false;
    const done = (d: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      v.onloadedmetadata = v.onerror = null;
      v.removeAttribute("src");
      v.load();
      resolve(d);
    };
    v.preload = "metadata";
    v.muted = true;
    v.onloadedmetadata = () => done(Number.isFinite(v.duration) ? v.duration : null);
    v.onerror = () => done(null);
    const timer = setTimeout(() => done(null), 4000);
    v.src = url;
  });
}

/** Resolve the transition for a take, filling in video length and falling back safely. */
export async function resolveTransition(spec: TransitionSpec): Promise<TransitionSpec> {
  if (spec.kind !== "video") return spec;
  const asset = useProject.getState().project.assets.find((a) => a.id === spec.videoAssetId);
  if (!asset) return { ...spec, kind: "crossfade", duration: Math.max(spec.duration, 1) };
  // The length is known from the import probe or from the warm-up (warmShowMedia): the TAKE does not wait
  // for the file to be opened. Only a file never seen before is probed here, and then not for long.
  let d: number | null = asset.probe?.duration_s || knownDuration(asset.id) || null;
  if (!d) {
    await Promise.race([probeDurations(useProject.getState().project.assets, [asset.id]), new Promise<void>((r) => setTimeout(r, TAKE_WAIT_MS))]);
    d = knownDuration(asset.id) ?? null;
  }
  return { ...spec, duration: d ?? spec.duration };
}

/** The longest a TAKE waits for a file's length it does not know yet (a transition video, the music chase's sounds). */
const TAKE_WAIT_MS = 150;

/**
 * Learn, ahead of the show, the lengths a TAKE needs: the transition videos and the cue sounds (for the
 * music chase), again whenever the show changes. A TAKE used to open its transition video first, every
 * time, and a TAKE out of running order waited up to 1.5 s for any sound whose length was still unknown
 * (one added since start-up, or one whose file is missing: that one cost 1.5 s at every such TAKE).
 */
function warmShowMedia() {
  const { project } = useProject.getState();
  const ids = new Set<string>();
  for (const s of project.scenes) if (s.transition?.kind === "video" && s.transition.videoAssetId) ids.add(s.transition.videoAssetId);
  const known = (id: string) => !!project.assets.find((a) => a.id === id)?.probe?.duration_s || knownDuration(id) !== undefined;
  const missing = [...ids].filter((id) => !known(id));
  if (missing.length) void probeDurations(project.assets, missing);
  if (chaseMusicOn()) void learnSoundLengths(Infinity);
}


let taking = false;

/**
 * TAKE a scene live. `fromCue` (0-based): start it at that cue instead of the top (takeAtCue); a cue the scene
 * does not have is a normal TAKE.
 */
export async function takeScene(sceneId: string, override?: TransitionSpec | null, opts: { fromCue?: number | null } = {}): Promise<void> {
  const scene = useProject.getState().project.scenes.find((s) => s.id === sceneId);
  if (!scene || taking) return;
  const from = opts.fromCue != null && scene.cues[opts.fromCue] ? opts.fromCue : null;
  let atCue: Awaited<ReturnType<typeof takeAtCue>> = null;
  taking = true;
  try {
    const show = useShow.getState();
    const spec = await resolveTransition(override ?? show.nextTransition ?? scene.transition);
    const live = show.program.standby ? null : show.program.runtime?.scene;
    const wasLive = live?.id ?? null;
    // The story goes on (carried music plays on) when the next scene in the running order is taken, or one
    // the live scene's own cues take; a retake or a jump is a fresh start.
    const order = useProject.getState().project;
    const continues =
      !!live &&
      live.id !== scene.id &&
      (nextPlayable(order, live.id)?.id === scene.id || live.cues.some((c) => c.actions.some((a) => a.type === "takeScene" && playable(order, a.sceneId)?.id === scene.id)));
    const rt = show.program.runtime;
    // A run that went in sequence teaches when its scene hands over (for scenes that end on a GO or a TAKE).
    if (continues && rt && !rt.jumped && rt.cuePointer >= rt.scene.cues.length) useProject.getState().setCueTiming(rt.scene.id, "@end", sceneNow(rt) / 1000);
    // Out of running order: the music the story would have reached by now comes in where it would be.
    // (Lengths are learned ahead by warmShowMedia; this only waits for ones that are still missing.)
    if ((!continues || from !== null) && chaseMusicOn(scene.id)) await learnSoundLengths(TAKE_WAIT_MS);
    if (from === null) {
      const chase = continues || !chaseMusicOn(scene.id) ? [] : chaseSeed(musicAt(scene.id, null, scene));
      cancelPending("program");
      useShow.getState().take(scene, spec, continues, chase);
    } else {
      atCue = await takeAtCue(scene, spec, from);
      // It could not be built: the wall is left as it was (the status bar says why).
      if (!atCue) return;
    }
    // A cue picked to take this scene from has been used (or this scene went live some other way): it is done.
    if (useTakeFrom.getState().pick?.sceneId === scene.id) useTakeFrom.setState({ pick: null });
    // The operator was following the live scene (its cues on screen): follow it to the new one, so a cue
    // that takes the next scene brings that scene's cues up. A scene picked for rehearsal stays put.
    const proj = useProject.getState();
    if (wasLive && proj.selectedSceneId === wasLive) proj.selectScene(scene.id);
    notifyTake(scene);
  } finally {
    taking = false;
  }
  // After the take is done, so a take-scene action of the picked cue can take the next scene, as firing it would.
  if (atCue) await atCue.sendOut();
}

// ---------------------------------------------------------------- take from a cue

/**
 * Show mode: the PREVIEW cue the operator picked for TAKE to start from (null = from the top). A choice made in
 * this window only, never saved with the show; a TAKE of its scene clears it.
 */
export const useTakeFrom = create<{ pick: { sceneId: string; cueId: string } | null }>(() => ({ pick: null }));

/** Pick cue `cueId` of `sceneId` for the next TAKE of that scene to start from; null clears the pick. */
export function pickTakeFrom(sceneId: string, cueId: string | null) {
  useTakeFrom.setState({ pick: cueId ? { sceneId, cueId } : null });
}

/** The cue (0-based) a TAKE of `sceneId` starts from: the operator's pick, while that cue still exists. */
export function takeFromIndex(sceneId: string | null | undefined): number | null {
  const pick = useTakeFrom.getState().pick;
  if (!sceneId || pick?.sceneId !== sceneId) return null;
  const i = useProject.getState().project.scenes.find((s) => s.id === sceneId)?.cues.findIndex((c) => c.id === pick.cueId) ?? -1;
  return i >= 0 ? i : null;
}

/** The TAKE button (and its keyboard and console twins): from the picked cue when there is one, else from the top. */
export function takeLive(sceneId: string, override?: TransitionSpec | null): Promise<void> {
  return takeScene(sceneId, override, { fromCue: takeFromIndex(sceneId) });
}

/**
 * Put `scene` on the wall starting at cue `index`: the scene as it would be having played up to that cue (every
 * cue before it fired at its Build-timeline time, GO cues at their planned holds, their actions applied at their
 * own times, so backgrounds, layers, clips and sounds are in place), then cue `index` fires as the scene comes
 * up and GO points at the cue after it. The cues before it count as passed: their time, follow and marker cues
 * never fire after the take. Music from earlier scenes is chased in as for any out-of-order take; the scene's
 * earlier music and ambience come in only if the scene and master enable recall. Of the lights / mics / MIDI / OSC the skipped cues would
 * have sent, only the state they leave is sent (lightAndMicState); timers, announcements, blackout and holds
 * of skipped cues are not replayed. Returns what goes out once the take has been announced.
 */
async function takeAtCue(scene: Scene, spec: TransitionSpec, index: number) {
  // The layout needs media lengths: give a cold one a moment (a normal TAKE waits as long for sound lengths).
  await Promise.race([probeDurations(useShow.getState().assets, timelineAssetIds(scene)), new Promise<void>((r) => setTimeout(r, TAKE_WAIT_MS))]);
  const recall = chaseMusicOn(scene.id) ? musicAt(scene.id, index, scene) : null;
  const { time: T, starts } = jumpStarts(recall?.starts ?? cueStarts(scene), index);
  const chase = chaseSeed(recall);
  let built: RunAt | null = null;
  try {
    useShow.getState().take(scene, spec, false, chase, (fresh) => {
      // The fresh run's scene time 0 is the TAKE (after its preroll): T seconds earlier, so it comes up at T.
      const base = fresh.clock.base - T * 1000;
      const b = buildRunAt("program", scene, fresh.key, base, T, starts, fresh.sounds ?? [], index, recall ? "beds" : "none");
      built = b;
      return { rt: { ...b.rt, jumped: true, rebuiltAt: now(), clock: { base, pausedAt: null, reached: T * 1000 } }, poses: b.poses };
    });
  } catch (e) {
    ioLog("error", `Take from cue ${index + 1} failed, nothing changed: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
  const rt = useShow.getState().program.runtime;
  const b = built as RunAt | null;
  if (!b || !rt || rt.scene.id !== scene.id) return null;
  lastPoll.program = null;
  cancelPending("program");
  pending.program = b.later;
  for (const f of b.follows) armFollow("program", rt, f.i, f.at);
  const catchUp = lightAndMicState(b.pastOut, b.nowOut);
  const cue = scene.cues[index];
  ioLog("info", `Taken from cue ${index + 1} (${cue.name}) at ${Math.floor(T / 60)}:${String(Math.floor(T % 60)).padStart(2, "0")}${catchUp.length ? `; lights / mics set to it: ${catchUp.map((m) => describeMessage(m, { sceneId: scene.id })).join(", ")}` : ""}`);
  return {
    async sendOut() {
      // In order, so the scene a mic cue belongs to is active before the cue, then the picked cue's own sends.
      for (const m of catchUp) {
        if (useShow.getState().program.runtime?.key !== rt.key) return;
        if (m.type === "stagelight" && m.op === "goCue") {
          // A relative step or release after this GO invalidates the old anchor.
          if (!b.light || clockStageLight(rt, b.light, true)) continue;
        }
        await sendMessage(m, { sceneId: scene.id });
      }
      if (useShow.getState().program.runtime?.key !== rt.key) return;
      for (const a of b.nowOut) execAction("program", a);
      notifyCue(rt, index, cue);
    },
  };
}

/** Which state a message sets, for lightAndMicState (null: a moment or a step, not a state). */
function stateSlot(m: IoMessage): string | null {
  if (m.type === "stagelight") {
    if (m.op === "goCue" || m.op === "stop") return "lights:look";
    if (m.op === "blackout" || m.op === "master" || m.op === "ledwall") return `lights:${m.op}`;
    return null;
  }
  if (m.type === "sound") {
    if (m.op === "sceneSelect" || m.op === "sceneActivate") return "mics:scene";
    if (m.op === "cueGo") return "mics:cue";
    if (m.op === "mic" || m.op === "fx") return `mics:${m.op}:${m.who}`;
    return null;
  }
  if (m.type === "hog" && (m.op === "release" || (m.op === "go" && m.cue !== ""))) return `hog:${m.item ?? `${m.kind}:${m.number}`}`;
  return null;
}

/**
 * Taking a scene from a cue skips the cues before it. Their sends are not all fired; the lights and mics are
 * brought to the state they leave instead: the last StageLight look (goCue / stop) and blackout, master and LED
 * wall settings, the last StageMics scene and cue (and mic or voice-effect changes made after that cue), and a
 * Hog list's last GO to a set cue or release. Steps and moments (GO next, back, triggers, library cues, raw
 * OSC / MIDI / MSC) are not sent: replaying them would flash the rig through every skipped cue. A state the
 * picked cue sets itself is left to it. In the order the skipped cues sent them.
 */
export function lightAndMicState(past: CueAction[], own: CueAction[]): IoMessage[] {
  const kept = new Map<string, IoMessage>();
  for (const a of past) {
    if (a.type !== "send") continue;
    const slot = stateSlot(a.message);
    if (!slot) continue;
    // A new mic scene or cue sets every mic: earlier mic changes are part of the past.
    if (slot === "mics:scene" || slot === "mics:cue") for (const k of [...kept.keys()]) if (k.startsWith("mics:") && k !== "mics:scene" && (slot === "mics:scene" || k !== "mics:cue")) kept.delete(k);
    kept.delete(slot);
    kept.set(slot, a.message);
  }
  const ownSlots = new Set(own.flatMap((a) => (a.type === "send" ? [stateSlot(a.message)] : [])).filter((x): x is string => !!x));
  return [...kept].filter(([k]) => {
    if (ownSlots.has(k)) return false;
    if (ownSlots.has("mics:scene") && k.startsWith("mics:")) return false;
    if (ownSlots.has("mics:cue") && k.startsWith("mics:") && k !== "mics:scene") return false;
    return true;
  }).map(([, m]) => m);
}

export function sceneForPreview(sceneId: string): Scene | null {
  return useProject.getState().project.scenes.find((s) => s.id === sceneId) ?? null;
}

/** The scene after the live one (by running order, skipped scenes passed over). */
export function nextSceneId(): string | null {
  const p = useProject.getState().project;
  const live = useShow.getState().program.runtime?.scene.id;
  const i = p.scenes.findIndex((s) => s.id === live);
  return (i < 0 ? p.scenes.find((s) => !s.skip) : nextPlayable(p, p.scenes[i].id))?.id ?? null;
}

// ---------------------------------------------------------------- cues

/**
 * Delayed actions waiting for their moment. They wait on the scene clock of the run that scheduled
 * them (`runKey`, `sceneAt`), so a hold holds them too and a seek moves them with the picture; a
 * record from an older live state has only its wall-clock `fireAt`.
 */
const pending: Record<Target, PendingRecord[]> = { program: [], preview: [] };

/** Follow cues waiting on the scene clock for their previous cue's delay. */
interface Follow {
  runKey: string;
  sceneAt: number;
  /** The cue that set it going: re-firing that cue replaces it. */
  cueId: string;
  /** The cue it fires. */
  index: number;
  run: () => void;
}
const follows: Record<Target, Follow[]> = { program: [], preview: [] };

/** Drop everything still waiting: delayed actions and armed follow cues (a take, a seek, an agent's cancel). */
export function cancelPending(target: Target) {
  pending[target] = [];
  follows[target] = [];
}

/**
 * The operator's cancel (Esc, the counter's ✕): delayed actions only. Follow cues stay armed, so an
 * automatic chain (the glow, then Goliath walks) cannot be stopped by a stray key without anyone seeing it.
 */
export function cancelDelayed(target: Target) {
  const n = pending[target].length;
  pending[target] = [];
  if (n) ioLog("info", `Cancelled ${n} delayed action${n === 1 ? "" : "s"}${follows[target].length ? `; ${follows[target].length} follow cue${follows[target].length === 1 ? "" : "s"} still armed` : ""}`);
}

/** Follow cues armed on `target`, waiting for their moment. */
export function followCount(target: Target) {
  return follows[target].length;
}

/** Whether a wait is due at wall time `wall`; null when the run it waits on is gone (drop it). */
function isDue(rt: SceneRuntime | null, w: { runKey?: string; sceneAt?: number; fireAt?: number }, wall: number): boolean | null {
  if (w.runKey == null || w.sceneAt == null) return (w.fireAt ?? 0) <= wall;
  if (!rt || rt.key !== w.runKey) return null;
  return sceneNow(rt, wall) >= w.sceneAt;
}

/**
 * Run the delayed actions and follow cues whose moment has come. Called by the 60 Hz service tick,
 * which runs from a worker, so a hidden or covered window cannot slow it down.
 */
function fireOverdue(target: Target, wall: number) {
  if (!pending[target].length && !follows[target].length) return;
  const rt = rtFor(target);
  const ready: PendingRecord[] = [];
  pending[target] = pending[target].filter((p) => {
    const d = isDue(rt, p, wall);
    if (d) ready.push(p);
    return d === false;
  });
  const readyFollows: Follow[] = [];
  follows[target] = follows[target].filter((f) => {
    const d = isDue(rt, f, wall);
    if (d) readyFollows.push(f);
    return d === false;
  });
  // An action that swaps the run (a take) ends the rest of this batch.
  const same = () => rtFor(target)?.key === rt?.key;
  ready.sort((a, b) => (a.sceneAt ?? a.fireAt) - (b.sceneAt ?? b.fireAt));
  for (const p of ready) if (same()) execAction(target, p.action, p.sceneAt);
  for (const f of readyFollows) if (same()) f.run();
}

export function pendingCount(target: Target) {
  return pending[target].length;
}

function execAction(target: Target, a: CueAction, sceneAt?: number) {
  if (a.type === "blackout") {
    // Lights-out is a live-output control; rehearsing in preview leaves the wall alone.
    if (target === "program") useShow.getState().setBlackout(a.on, a.fade);
    return;
  }
  if (a.type === "takeScene") {
    // A skipped scene hands on to the next one that is not skipped.
    const to = playable(useProject.getState().project, a.sceneId)?.id;
    if (!to) return;
    if (target === "program") void takeScene(to, a.transition);
    else previewTake(to);
    return;
  }
  if (a.type === "send") {
    // Messages leave the building only from the live show. While rehearsing with the wall video link on,
    // a preview cue's StageLight message goes too, to an unarmed StageLight only (docs/WALL_VIDEO_LINK.md).
    if (target === "program") {
      const rt = useShow.getState().program.runtime;
      if (rt && a.message.type === "stagelight" && a.message.op === "goCue" &&
          clockStageLight(rt, lightAnchorAfter(null, a.message, sceneAt ?? sceneNow(rt)), false)) return;
      void sendMessage(a.message, { sceneId: rt?.scene.id ?? null });
    } else if (a.message.type === "stagelight" && previewLightsAllowed()) void sendMessage(a.message, { sceneId: useShow.getState().preview?.scene.id ?? null });
    return;
  }
  if (a.type === "timer") {
    // Timers are show-wide; rehearsing a cue in the preview leaves them alone.
    if (target === "program") runTimer(a.timerId, a.op);
    return;
  }
  if (a.type === "announce") {
    if (target === "program") playAnnouncement(a.announcementId);
    return;
  }
  useShow.getState().dispatch(target, a);
}

function scheduleAction(target: Target, a: CueAction, rt: SceneRuntime, sceneAt: number, cueId?: string) {
  pending[target].push({ target, fireAt: rt.clock.base + sceneAt, action: a, cueId, runKey: rt.key, sceneAt });
}

export function runCue(target: Target, cue: Cue) {
  // Re-firing a cue replaces its earlier run: what it still had waiting is dropped.
  pending[target] = pending[target].filter((p) => p.cueId !== cue.id);
  follows[target] = follows[target].filter((f) => f.cueId !== cue.id);
  const rt = rtFor(target);
  const t0 = rt ? sceneNow(rt) : 0;
  for (const a of cue.actions) {
    if (a.delay > 0 && rt) scheduleAction(target, a, rt, t0 + a.delay * 1000, cue.id);
    else execAction(target, a, t0);
  }
}

function rtFor(target: Target) {
  const s = useShow.getState();
  return target === "program" ? s.program.runtime : s.preview;
}

/** Follow cue `index + 1` once `after` seconds of scene time have played from `sceneAt` (ms). */
function armFollow(target: Target, rt: SceneRuntime, index: number, sceneAt: number) {
  const cue = rt.scene.cues[index];
  const next = rt.scene.cues[index + 1];
  if (!cue || next?.fire?.mode !== "follow") return;
  follows[target].push(makeFollow(target, rt.key, sceneAt + Math.max(0, next.fire.after) * 1000, cue.id, index + 1));
}

function makeFollow(target: Target, key: string, sceneAt: number, cueId: string, index: number): Follow {
  return {
    runKey: key,
    sceneAt,
    cueId,
    index,
    run: () => {
      // Only if the same run of the scene is still up and the follow hasn't fired some other way.
      const cur = rtFor(target);
      const next = cur?.scene.cues[index];
      if (cur?.key === key && next && !cur.fired?.includes(next.id)) fireCue(target, index, true);
    },
  };
}

/**
 * Fire cue `index` of the scene running on `target`: its actions, the GO pointer, and any
 * follow cues chained after it. Every way a cue fires (GO, scene time, follow, video marker) ends here.
 */
export function fireCue(target: Target, index: number, auto = false, rewind = false) {
  const rt = rtFor(target);
  const cue = rt?.scene.cues[index];
  if (!rt || !cue) return;
  // The operator fired a cue while a video transition is still covering the wall: end the transition so
  // the cue is seen now, instead of under the video until it finishes. Cues that fire by themselves
  // (scene time 0 and the like) leave the transition alone.
  const prog = useShow.getState().program;
  if (target === "program" && !auto && prog.transition?.spec.kind === "video") useShow.getState().finishTransition(prog.takeCount);
  // The pointer can be moved by Skip/Back/Set. Compare against the last cue actually
  // reached, so one Skip is one jump, and an AUTO that ran early never chases the next GO.
  const jump = target === "program" && !auto && (index !== rt.cuePointer || rt.fired?.includes(cue.id) ||
    (index > 0 && !rt.fired?.includes(rt.scene.cues[index - 1].id)));
  if (jump && chaseMusicOn(rt.scene.id)) {
    const plan = musicAt(rt.scene.id, index, rt.scene);
    if (plan) {
      const { time, starts } = jumpStarts(plan.starts, index);
      seekScene(target, time, starts, { hold: false, fire: index, recall: chaseSeed(plan) });
      return;
    }
  }
  if (target === "program" && !jump && !rt.jumped && cue.fire?.mode !== "time" && cue.fire?.mode !== "follow") {
    useProject.getState().setCueTiming(rt.scene.id, cue.id, sceneNow(rt) / 1000);
  }
  useShow.getState().dispatch(target, { type: "cueFired", index, rewind: rewind || jump, jumped: !!jump });
  // A cue firing by itself while rehearsing must not swap the scene out from under the editor.
  // (A rehearsal run follows the show's takes on purpose.)
  runCue(target, auto && target === "preview" && !useRun.getState().on ? { ...cue, actions: cue.actions.filter((a) => a.type !== "takeScene") } : cue);
  if (target === "program") notifyCue(rt, index, cue);
  const cur = rtFor(target);
  if (cur?.key === rt.key) armFollow(target, cur, index, sceneNow(cur));
}

/** Scene-time cues whose moment has come. Called from the 60 Hz loop. */
function pollTimedCues(target: Target, rt: SceneRuntime, wall: number) {
  const t = sceneNow(rt, wall) / 1000;
  rt.scene.cues.forEach((c, i) => {
    // A seek counts as passing everything up to where it reached: a cue jumped over waits for GO.
    const passed = (rt.clock.reached ?? -1) / 1000;
    if (c.fire?.mode === "time" && t >= c.fire.at && c.fire.at > passed && !rt.fired?.includes(c.id)) fireCue(target, i, true);
  });
}

/** Take the next scene of a flowing group in place of a GO past the last cue. */
function goIntoNextScene(target: Target, rt: SceneRuntime): boolean {
  const next = flowNext(useProject.getState().project, rt.scene.id);
  if (!next) return false;
  if (target === "program") void takeScene(next.id);
  else {
    useProject.getState().selectScene(next.id);
    useShow.getState().setPreview(next);
  }
  return true;
}

/**
 * Show the preview as the scene looks after its first `step` cues: restart it, then apply those
 * cues at once (delays dropped, follow chains not run). Nothing is sent out.
 */
export function previewAtStep(step: number) {
  const show = useShow.getState();
  const cur = show.preview;
  if (!cur) return;
  cancelPending("preview");
  const scene = useProject.getState().project.scenes.find((s) => s.id === cur.scene.id) ?? cur.scene;
  show.setPreview(scene);
  scene.cues.slice(0, step).forEach((cue, i) => {
    for (const a of cue.actions) if (a.type !== "takeScene") execAction("preview", a);
    useShow.getState().dispatch("preview", { type: "cueFired", index: i });
  });
  useShow.getState().dispatch("preview", { type: "cuePointer", index: step });
}

// ---------------------------------------------------------------- seek: a run at any moment

/** Replayed by a seek: what changes the scene's own state (not lights / MIDI / OSC, timers, announcements, blackout, takes, holds). */
type Replayed = Exclude<CueAction, { type: "takeScene" | "send" | "timer" | "announce" | "blackout" | "clock" }>;
const replayed = (a: CueAction): a is Replayed => !["takeScene", "send", "timer", "announce", "blackout", "clock"].includes(a.type);

/** The scene a seek rebuilds: the preview rehearses the scene as edited; the live wall keeps its copy until update_live_scene or the next take. */
function seekSceneOf(target: Target, rt: SceneRuntime): Scene {
  return target === "preview" ? (useProject.getState().project.scenes.find((s) => s.id === rt.scene.id) ?? rt.scene) : rt.scene;
}

/**
 * Where each cue of this run starts (scene seconds; null = it does not fire): a GO where it was pressed in
 * this run (remembered across seeks, so scrubbing back and forth replays the run as it happened) and not at
 * all if it never was; a cue that fires by itself where it fired, else where it will (the Build timeline's
 * layout from those GO times).
 */
function runStarts(rt: SceneRuntime, scene: Scene, planGo = false): (number | null)[] {
  return cueStarts(scene, runCuePins(rt, scene, planGo));
}

/**
 * Put the run on `target` at `seconds` of scene time as if it had played to there, like scrubbing a
 * video: rebuilt from the top with every cue action up to that moment applied at its own scene time
 * (the reducer is pure and takes the time), cue i starting at `starts[i]` (null = not fired). What
 * those cues still have to do, and follow cues due later, wait on the scene clock. Every cue after the
 * moment is up again: GO points at the first, and markers and time cues fire again when playback gets
 * there. Lights / MIDI / OSC, timers, announcements, blackout and takes are never replayed for the
 * past; on the live wall the ones still ahead go out at their moment (never in the preview). The run
 * keeps its key, so canvases and video decoders stay mounted. `hold`: held on that frame (default: as
 * it was). `fire`: the cue the operator fired at this moment, whose own outward actions go out now.
 */
export function seekScene(target: Target, seconds: number, starts: (number | null)[], opts: { hold?: boolean; fire?: number; recall?: SoundEvent[] } = {}) {
  const cur = rtFor(target);
  if (!cur || (target === "program" && useShow.getState().program.standby)) return;
  const scene = seekSceneOf(target, cur);
  const live = target === "program";
  const T = Math.max(0, seconds);
  const wall = now();
  const base = wall - T * 1000;
  // Explicit transport always scrubs the actual run. With recall off, a cue rewind
  // moves the picture but leaves current audio at its real position, on the new clock.
  const preserve = live && opts.fire != null && !opts.recall;
  const initial = opts.recall ?? cur.initialSounds ?? (cur.sounds ?? []).filter((ev) => ev.chase && ev.at <= 0);
  const t = sceneNow(cur, wall);
  const sounds = preserve ? soundLives(cur.sounds ?? [], soundDuration).filter((l) => lifePlaying(l, t))
    .map((life) => carryInto(life, t - T * 1000, !!life.ev.chase)) : initial;
  const built = buildRunAt(target, scene, cur.key, base, T, starts, sounds, opts.fire, preserve ? "none" : opts.recall ? "beds" : "all", cur.audioJump);
  cancelPending(target);
  const rt = { ...built.rt, preserveAudio: preserve, jumped: true,
    firedAt: { ...(opts.fire == null ? cur.firedAt : {}), ...built.rt.firedAt },
    clock: { base, pausedAt: (opts.hold ?? cur.clock.pausedAt !== null) ? wall : null, reached: T * 1000 }, rebuiltAt: wall };
  useShow.getState().replaceRun(target, rt, built.poses);
  lastPoll[target] = null;
  pending[target] = built.later;
  for (const f of built.follows) armFollow(target, rt, f.i, f.at);
  if (live) {
    // Never retransmit skipped sends. Only an opted-in absolute lighting state can be located.
    if (!built.nowOut.some((a) => a.type === "send" && stateSlot(a.message) === "lights:look")) {
      clockStageLight(rt, built.light, true);
    }
    const fired = opts.fire != null ? scene.cues[opts.fire] : undefined;
    if (fired) {
      const prog = useShow.getState().program;
      if (prog.transition?.spec.kind === "video") useShow.getState().finishTransition(prog.takeCount);
      for (const a of built.nowOut) execAction(target, a);
      notifyCue(rt, opts.fire!, fired);
    }
  }
}

/** A run rebuilt at a moment (buildRunAt): the state, and what is still to come or to go out. */
interface RunAt {
  rt: SceneRuntime;
  poses: ActorPoses;
  /** Actions of the cues fired so far still waiting for their moment (after T). */
  later: PendingRecord[];
  /** Follow cues to arm: cue `i` started at `at` (scene ms) and the next one follows it. */
  follows: { i: number; at: number }[];
  /** The outward actions (lights, mics, MIDI / OSC, timers…) of cue `fire` that go out now (no delay). */
  nowOut: CueAction[];
  /** The outward actions of the other cues that would have gone out up to T, in order: never sent by a seek. */
  pastOut: CueAction[];
  light: LightAnchor | null;
}

/**
 * The run of `scene` (keeping run key `key`) at `T` scene seconds with its clock at `base` (wall ms of scene
 * time 0), as if it had played to there: cue i fired at `starts[i]` (null = not fired), every replayed action up
 * to T applied at its own scene time on top of `sounds`. Pure apart from reading `target` (on the live wall,
 * outward actions still ahead wait too; in the preview only what it replays and holds).
 */
function buildRunAt(target: Target, scene: Scene, key: string, base: number, T: number, starts: (number | null)[], sounds: SoundEvent[], fire?: number, priorAudio: "all" | "none" | "beds" = "all", previousJump?: SceneRuntime["audioJump"]): RunAt {
  const live = target === "program";
  let rt: SceneRuntime = { ...createRuntime(scene, base), key };
  rt.sounds = sounds;
  rt.initialSounds = sounds;
  const p = useProject.getState().project;
  const jump = fire != null && priorAudio !== "all" ? { cueId: scene.cues[fire].id, beds: priorAudio === "beds" } : previousJump;
  rt.audioJump = jump;
  const before = jump ? scene.cues.findIndex((c) => c.id === jump.cueId) : -1;
  const env = jump?.beds ? timelineEnv(p.assets, p.scenes) : null;
  let poses = createPoses(scene);
  const steps: { t: number; i: number; j: number; cmd: Command }[] = [];
  const later: PendingRecord[] = [];
  const nowOut: CueAction[] = [];
  const past: { t: number; i: number; j: number; a: CueAction }[] = [];
  const follows: { i: number; at: number }[] = [];
  scene.cues.forEach((cue, i) => {
    const s = starts[i];
    if (s == null || s > T) return;
    steps.push({ t: s, i, j: -1, cmd: { type: "cueFired", index: i } });
    cue.actions.forEach((a, j) => {
      const at = s + Math.max(0, a.delay || 0);
      if (i < before && isSoundAction(a)) {
        if (!env) return;
        if (a.type === "sound" && a.assetId && !isBed({ ...a, assetId: a.assetId }, env)) {
          // Keep the original fade timestamp and delay, without playing the skipped line.
          // A later restart of the same bed must not inherit an earlier line's fade.
          if (a.fadeOthers && at <= T) {
            const fade = { id: uid("snd"), assetId: "", volume: 0, at: at * 1000, fadeOthers: a.fadeOthers };
            steps.push({ t: at, i, j, cmd: { type: "sounds", events: [fade] } });
          }
          return;
        }
      }
      if (at <= T) {
        if (replayed(a)) steps.push({ t: at, i, j, cmd: a });
        else if (live && i === fire && !(a.delay > 0)) nowOut.push(a);
        else past.push({ t: at, i, j, a });
      } else if (live || (replayed(a) || a.type === "clock")) {
        // A skipped cue must not schedule a future blackout, TAKE, raw send or timer.
        // Absolute light entries on the media timeline are still due at their programmed time.
        if (i < before && !replayed(a)) {
          if (a.type !== "send" || a.message.type !== "stagelight" || a.message.op !== "goCue" ||
              !p.io?.stagelight || !pageFollowsClock(p.io.stagelight, a.message.page)) return;
        }
        later.push({ target, fireAt: base + at * 1000, action: a, cueId: cue.id, runKey: key, sceneAt: at * 1000 });
      }
    });
    const next = scene.cues[i + 1];
    const ns = starts[i + 1];
    if (next?.fire?.mode === "follow" && !(ns != null && ns <= T)) follows.push({ i, at: s * 1000 });
  });
  steps.sort((a, b) => a.t - b.t || a.i - b.i || a.j - b.j);
  for (const st of steps) ({ rt, poses } = applyCommand(rt, poses, st.cmd, base + st.t * 1000));
  past.sort((a, b) => a.t - b.t || a.i - b.i || a.j - b.j);
  let light: LightAnchor | null = null;
  for (const { a, t } of past) {
    if (a.type === "send" && a.message.type === "stagelight") light = lightAnchorAfter(light, a.message, t * 1000);
  }
  return { rt, poses, later, follows, nowOut, pastOut: past.map((p) => p.a), light };
}

/** Scrub the run on `target` to `seconds` of scene time, replaying it as it happened (seekScene). */
export function seekRun(target: Target, seconds: number, hold?: boolean) {
  const rt = rtFor(target);
  if (rt) seekScene(target, seconds, runStarts(rt, seekSceneOf(target, rt)), { hold });
}

/**
 * Fire now on a cue already passed (or skipped): the scene goes back to that cue's moment as the run
 * had it (cues before it applied, skipped GO cues at their planned holds) and plays on from there, with
 * this cue firing again. What later cues put on the wall is gone, and they are up again.
 */
function rewindTo(target: Target, index: number) {
  const rt = rtFor(target);
  if (!rt?.scene.cues[index]) return;
  const scene = seekSceneOf(target, rt);
  const starts = runStarts(rt, scene);
  const plan = runStarts(rt, scene, true);
  const at = starts[index] ?? plan[index] ?? sceneNow(rt) / 1000;
  const s = scene.cues.map((_, j) => (j < index ? Math.min(starts[j] ?? plan[j] ?? at, at) : j === index ? at : null));
  seekScene(target, at, s, { hold: false, fire: index });
}

/**
 * Show the preview as the scene looks `seconds` in, with cue i fired at `starts[i]` scene seconds
 * (the Build timeline's plan: GO cues at their planned holds; null = not fired), held there; Play
 * carries on from that frame. Nothing is sent out.
 */
export function previewAtTime(seconds: number, starts: (number | null)[]) {
  seekScene("preview", seconds, starts, { hold: true });
}

// ---------------------------------------------------------------- rehearsal run (Build)

/**
 * The preview takes another scene (a take-scene action, or a rehearsal run moving on): Build follows
 * it, and music that keeps playing carries on into it, as it does on the wall.
 */
function previewTake(sceneId: string) {
  const s = sceneForPreview(sceneId);
  if (!s) return;
  const old = useShow.getState().preview;
  cancelPending("preview");
  useProject.getState().selectScene(s.id);
  useShow.getState().setPreview(s);
  const nu = useShow.getState().preview;
  if (old && nu && old.clock.pausedAt === null) {
    const events = carriedSounds(old, nu.clock.base, now());
    if (events.length) useShow.getState().dispatch("preview", { type: "sounds", events });
  }
}

/**
 * A run of the show in the Build preview, as if the operator were pressing GO: each scene from its
 * TAKE, its GO cues fired at their planned holds on the timeline (core/timeline.ts), take-scene
 * actions followed into the next scene, and a scene that ends without one followed by the next in
 * running order. Nothing is sent out, as in any preview; holding the preview holds the run.
 */
export const useRun = create<{ on: boolean }>(() => ({ on: false }));
/** The timeline of the scene the run is in: when each cue starts and where the scene ends (seconds). */
let runPlan: { key: string; starts: (number | null)[]; end: number } | null = null;
let runLoading: string | null = null;

/** Start a run from the top of the scene in the preview (as TAKE does), or of `sceneId`. */
export function startRun(sceneId?: string) {
  const id = sceneId ?? useShow.getState().preview?.scene.id;
  const scene = id ? sceneForPreview(id) : null;
  if (!scene) return;
  cancelPending("preview");
  runPlan = null;
  runLoading = null;
  useProject.getState().selectScene(scene.id);
  useShow.getState().setPreview(scene);
  useRun.setState({ on: true });
}

export function stopRun() {
  runPlan = null;
  runLoading = null;
  useRun.setState({ on: false });
}

function pollRun(rt: SceneRuntime, wall: number) {
  if (!useRun.getState().on) return;
  if (runPlan?.key !== rt.key) {
    // A new scene (or run of it): lay out its timeline first.
    if (runLoading === rt.key) return;
    runLoading = rt.key;
    runPlan = null;
    const key = rt.key;
    const scene = sceneForPreview(rt.scene.id) ?? rt.scene;
    void layoutScene(scene).then((tl) => {
      if (runLoading === key) runPlan = { key, starts: tl.cues.map((c) => c.start), end: tl.end };
    });
    return;
  }
  if (rt.clock.pausedAt !== null) return;
  const t = sceneNow(rt, wall) / 1000;
  // The next cue in line is a GO whose planned hold is up: press it.
  const i = rt.cuePointer;
  const cue = rt.scene.cues[i];
  const at = runPlan.starts[i];
  if (cue && (cue.fire?.mode ?? "go") === "go" && at != null && t >= at) {
    fireCue("preview", i, true);
    return;
  }
  // The scene ran out without taking another: the next one in running order (the end of the show stops the run).
  if (t >= runPlan.end + 0.5) {
    const next = nextPlayable(useProject.getState().project, rt.scene.id);
    runPlan = null;
    runLoading = null;
    if (next) previewTake(next.id);
    else stopRun();
  }
}

export const cueControl = {
  go(target: Target) {
    const rt = rtFor(target);
    if (!rt) return;
    // A cue that fires by itself (AUTO) still goes on GO: the operator fires it early.
    if (!rt.scene.cues[rt.cuePointer]) {
      goIntoNextScene(target, rt);
      return;
    }
    fireCue(target, rt.cuePointer);
  },
  /**
   * Fire now: fire cue `index` and rewind the list to it, so the cues after it are up again. A cue already
   * passed rewinds the scene. With music recall enabled, fireCue handles jumps in both directions.
   */
  fire(target: Target, index: number) {
    const rt = rtFor(target);
    const cue = rt?.scene.cues[index];
    if (!rt || !cue) return;
    if ((index < rt.cuePointer || rt.fired?.includes(cue.id)) && !(target === "program" && chaseMusicOn(rt.scene.id))) rewindTo(target, index);
    else fireCue(target, index, false, true);
  },
  repeat(target: Target) {
    const rt = rtFor(target);
    if (!rt || rt.cuePointer === 0) return;
    const cue = rt.scene.cues[rt.cuePointer - 1];
    if (cue) runCue(target, cue);
  },
  back(target: Target) {
    const rt = rtFor(target);
    if (rt) useShow.getState().dispatch(target, { type: "cuePointer", index: rt.cuePointer - 1 });
  },
  skip(target: Target) {
    const rt = rtFor(target);
    if (rt) useShow.getState().dispatch(target, { type: "cuePointer", index: rt.cuePointer + 1 });
  },
  set(target: Target, index: number) {
    useShow.getState().dispatch(target, { type: "cuePointer", index });
  },
};

// ---------------------------------------------------------------- timers and announcements

export function runTimer(id: string, op: TimerOp | "add", seconds?: number) {
  const def = useProject.getState().project.timers?.find((t) => t.id === id);
  if (!def) return ioLog("error", "A cue points at a timer that no longer exists");
  useShow.getState().timer(id, op, { duration: def.duration, seconds });
}

export function playAnnouncement(id: string) {
  const a = useProject.getState().project.announcements?.find((x) => x.id === id);
  if (!a?.assetId) return ioLog("error", `Announcement ${a ? `"${a.name}" has no audio` : "no longer exists"}`);
  useShow.getState().announce({ id: a.id, assetId: a.assetId, volume: a.volume, speakers: a.speakers });
}

export function stopAnnouncement() {
  useShow.getState().announce(null);
}

/** Timers that just reached 0:00: stop them there and play their end announcement. */
function pollTimers(wall: number) {
  const s = useShow.getState();
  const runs = s.program.timers;
  if (!runs) return;
  for (const [id, r] of Object.entries(runs)) {
    if (!r.running || r.endsAt > wall) continue;
    s.timer(id, "pause", { duration: 0 });
    const def = useProject.getState().project.timers?.find((t) => t.id === id);
    ioLog("info", `Timer "${def?.name ?? id}" reached 0:00`);
    if (def?.endAnnouncementId) playAnnouncement(def.endAnnouncementId);
  }
}

// ---------------------------------------------------------------- outgoing notifications

function notifyTarget() {
  const io = useProject.getState().project.io;
  if (!io?.osc.notify || !io.osc.enabled) return null;
  return io.osc.notifyTarget ?? io.osc.targets[0]?.id ?? null;
}

/** A scene's running-order code ("12", "1.2"), as the operator sees it. */
const codeOf = (scene: Scene) => sceneCodes(useProject.getState().project).get(scene.id) ?? String(scene.number);

function notifyTake(scene: Scene) {
  const target = notifyTarget();
  if (target) void sendMessage({ type: "osc", target, address: "/sls/scene", args: [scene.number, scene.name] });
  mirrorToStageLight({ take: codeOf(scene) }, (m) => void sendMessage(m));
}

function notifyCue(rt: SceneRuntime, index: number, cue: Cue) {
  const target = notifyTarget();
  if (target) void sendMessage({ type: "osc", target, address: "/sls/cue", args: [rt.scene.number, index + 1, cue.name] });
  mirrorToStageLight({ cue: codeOf(rt.scene), number: index + 1 }, (m) => void sendMessage(m));
}

// ---------------------------------------------------------------- incoming show-control actions

function runIoAction(a: IoAction, source: string) {
  const show = useShow.getState();
  const proj = useProject.getState();
  const scenes = proj.project.scenes;
  ioLog("info", `${source} → ${describeIoAction(a)}`);
  switch (a.type) {
    case "go":
      cueControl.go("program");
      break;
    case "back":
      cueControl.back("program");
      break;
    case "take":
      if (!show.program.transition) void takeScene(a.sceneId);
      break;
    case "takeSelected": {
      // Like the Take live button: from the cue picked in the preview, if any.
      const id = proj.selectedSceneId;
      if (id && !show.program.transition) void takeLive(id);
      break;
    }
    case "takeNext": {
      const id = nextSceneId();
      if (id && !show.program.transition) void takeScene(id);
      break;
    }
    case "fireCue": {
      const live = show.program.runtime;
      if (live && live.scene.id === a.sceneId && !show.program.standby) cueControl.fire("program", a.index);
      else {
        // Not live yet: take it, then fire the cue once the take has landed.
        void takeScene(a.sceneId).then(() => {
          const rt = useShow.getState().program.runtime;
          if (rt?.scene.id === a.sceneId) cueControl.fire("program", a.index);
        });
      }
      break;
    }
    case "blackout":
      show.setBlackout(a.on === "toggle" ? !show.program.blackout?.on : a.on);
      break;
    case "standby":
      show.setStandby(a.on === "toggle" ? !show.program.standby : a.on);
      break;
    case "freeze":
      show.dispatch("program", { type: "clock", op: a.op });
      break;
    case "select":
      proj.selectScene(a.sceneId);
      break;
    case "selectNext":
    case "selectPrev": {
      const i = scenes.findIndex((s) => s.id === proj.selectedSceneId);
      const n = scenes[Math.max(0, Math.min(scenes.length - 1, i + (a.type === "selectNext" ? 1 : -1)))];
      if (n) proj.selectScene(n.id);
      break;
    }
  }
}

export function describeIoAction(a: IoAction): string {
  const scenes = useProject.getState().project.scenes;
  const name = (id: string) => {
    const s = scenes.find((x) => x.id === id);
    return s ? `${s.number}. ${s.name}` : "missing scene";
  };
  switch (a.type) {
    case "go":
      return "GO (next live cue)";
    case "back":
      return "Back one cue";
    case "take":
      return `Take ${name(a.sceneId)}`;
    case "takeNext":
      return "Take the next scene";
    case "takeSelected":
      return "Take live (the scene in preview)";
    case "fireCue":
      return `Fire cue ${a.index + 1} of ${name(a.sceneId)}`;
    case "blackout":
      return a.on === "toggle" ? "Toggle blackout" : a.on ? "Blackout" : "Lights up";
    case "standby":
      return a.on === "toggle" ? "Toggle standby" : a.on ? "Standby" : "Leave standby";
    case "freeze":
      return a.op === "toggle" ? "Toggle freeze" : a.op === "pause" ? "Freeze" : "Resume";
    case "select":
      return `Preview ${name(a.sceneId)}`;
    case "selectNext":
      return "Preview next scene";
    case "selectPrev":
      return "Preview previous scene";
  }
}

// ---------------------------------------------------------------- media markers
//
// Markers fire only during normal playback, for media time played past since the last scrub.
// Scrubbing is a jump: markers in the stretch jumped across do not fire. A seekScene scrub back
// re-arms what comes after the new moment, so markers fire again as playback reaches them (a
// clip.seek still counts its clip's stretch as passed). Holding (freeze) fires nothing. The "already passed" point is stored in the
// runtime (clock.reached, a clip segment's skip), so a reload of the operator window agrees.
// Natural loops and fresh starts (new clip, layer restart, background change) fire again.

/** Scene time (ms) of the previous marker poll, per target, for the run it belongs to. */
const lastPoll: Record<Target, { key: string; t: number } | null> = { program: null, preview: null };

/** After a reload, look back this far for markers (the first frames of a fresh clip still fire). */
const CATCH_UP_MS = 500;

interface HostState {
  /** Identity of this playthrough of the media: a change means it (re)started. */
  run: string;
  /** Media time (s) for marker purposes. */
  pos: number;
  loop: boolean;
  /** Media seconds that count as passed in this playthrough. */
  skip: number;
  markers: MediaMarker[] | undefined;
  /** Media seconds where this playthrough ends by itself (null = loops or unknown). */
  end: number | null;
}

/** Where a media component is at scene time `t` (ms), or null when it is not playing then. */
function hostState(rt: SceneRuntime, c: Scene["components"][number], t: number): HostState | null {
  if (c.kind === "clipActor") {
    const st = clipStateAt(c, rt.clipActors?.[c.id], t);
    if (!st.clip || !st.segment) return null;
    return { run: `${st.clip.id}@${st.segment.at}`, pos: st.localT, loop: !!st.clip.loop, skip: st.segment.skip ?? -1, markers: st.clip.markers, end: st.clip.loop ? null : st.clip.duration || null };
  }
  if (c.kind === "background" && c.source === "media") {
    if (rt.background.current !== c.id) return null;
    const startAt = Math.max(0, rt.background.changedAt);
    if (t < startAt) return null;
    const el = mediaElapsed(rt, c.id, startAt, t, c.media.playbackRate);
    return { run: `${c.media.assetId}@${startAt}`, pos: markerTime(c.media, el), loop: c.media.loop, skip: -1, markers: c.media.markers, end: c.media.loop ? null : (c.media.endTime ?? knownDuration(c.media.assetId) ?? null) };
  }
  if (c.kind === "video") {
    const l = rt.layers[c.id];
    if (!l?.visible || t < l.startAt) return null;
    const el = mediaElapsed(rt, c.id, l.startAt, t, c.media.playbackRate);
    return { run: `${c.media.assetId}@${l.startAt}`, pos: markerTime(c.media, el), loop: c.media.loop, skip: -1, markers: c.media.markers, end: c.media.loop ? null : (c.media.endTime ?? knownDuration(c.media.assetId) ?? null) };
  }
  return null;
}

/** Markers crossed going from state `a` to state `b` by normal playback. */
function crossed(a: HostState | null, b: HostState): MediaMarker[] {
  const ms = b.markers ?? [];
  if (!ms.length) return [];
  const live = (m: MediaMarker) => m.at > b.skip;
  // Fresh playthrough: anything between its start and now (a marker at 0 fires on the first frame).
  if (!a || a.run !== b.run) return ms.filter((m) => m.at >= 0 && m.at <= b.pos && live(m));
  if (b.pos >= a.pos) return ms.filter((m) => m.at > a.pos && m.at <= b.pos && live(m));
  // Wrapped around the loop boundary: a new pass, so a clip's scrub skip no longer applies after the wrap.
  if (b.loop) return ms.filter((m) => (m.at > a.pos && live(m)) || m.at <= b.pos);
  return [];
}

function pollMarkers(target: Target, rt: SceneRuntime, wall: number) {
  const t = sceneNow(rt, wall);
  const last = lastPoll[target];
  lastPoll[target] = { key: rt.key, t };
  const prev = last?.key === rt.key ? last.t : t - CATCH_UP_MS;
  if (target === "program") watchMicMoves(rt, t, wall);
  // Only scene time played for the first time in this run counts.
  const from = Math.max(prev, rt.clock.reached ?? -Infinity);
  if (!(t > from)) return;
  const fire = (m: MediaMarker, c: Scene["components"][number], b: HostState) => {
    if (!m.cueId) {
      // Messages leave the building only from the live show.
      if (target === "program") {
        if (isSoundMicMessage(m.message)) noteMicMoved(rt, c, b, t, wall);
        void sendMessage(m.message, { sceneId: rt.scene.id });
      } else if (m.message.type === "stagelight" && previewLightsAllowed()) void sendMessage(m.message, { sceneId: rt.scene.id });
      return;
    }
    const i = rt.scene.cues.findIndex((c) => c.id === m.cueId);
    if (i >= 0) {
      if (target === "program" && rt.scene.cues[i].actions.some((a) => a.type === "send" && isSoundMicMessage(a.message))) noteMicMoved(rt, c, b, t, wall);
      fireCue(target, i, true);
    } else if (target === "program") ioLog("error", `Marker "${m.name}" points at a cue that no longer exists`);
  };
  for (const c of rt.scene.components) {
    const b = hostState(rt, c, t);
    if (!b?.markers?.length) continue;
    for (const m of crossed(hostState(rt, c, from), b)) fire(m, c, b);
  }
}

// ---------------------------------------------------------------- StageMics restore
//
// A marker that sets a mic or a voice effect through StageMics (op mic / fx) changes it outside
// StageMics' cue list: e.g. Joseph muted while his recorded vocal plays, unmuted by a later
// marker. If the media that sent it stops, restarts or jumps (a scrub either way, another scene
// taken), that later marker may never run, so LiveStage sends /sound/restore once and StageMics
// puts every mic back to its active cue. Playing to the natural end needs nothing (docs/SHOW_CONTROL.md).

/** Live media (component id) that moved a mic through StageMics, and where it was. */
const micMoves = new Map<string, MicMove & { name: string }>();

function noteMicMoved(rt: SceneRuntime, c: Scene["components"][number], b: HostState, t: number, wall: number) {
  // Learn the video's length (once), so playing to its end is not mistaken for a stop.
  if ((c.kind === "video" || c.kind === "background") && "media" in c && c.media.assetId && b.end === null && !c.media.loop) void probeDurations(useShow.getState().assets, [c.media.assetId]);
  micMoves.set(c.id, { rtKey: rt.key, run: b.run, pos: b.pos, end: b.end, name: c.name, t, wall, paused: rt.clock.pausedAt != null });
}

function watchMicMoves(rt: SceneRuntime, t: number, wall: number) {
  if (!micMoves.size) return;
  let why: string | null = null;
  const paused = rt.clock.pausedAt != null;
  for (const [id, w] of micMoves) {
    const c = rt.key === w.rtKey ? rt.scene.components.find((x) => x.id === id) : undefined;
    const b = c ? hostState(rt, c, t) : null;
    const v = micMoveVerdict(w, { rtKey: rt.key, run: b?.run ?? null, pos: b?.pos ?? 0, end: b?.end ?? null, t, wall, paused });
    if (v === "keep") Object.assign(w, { pos: b!.pos, end: b!.end, t, wall, paused });
    else {
      micMoves.delete(id);
      if (v !== "finished") why ??= `${w.name} ${v}`;
    }
  }
  if (why) {
    ioLog("info", `StageMics restore: ${why} after moving a mic`);
    void sendMessage({ type: "sound", op: "restore" }, { sceneId: rt.scene.id });
  }
}

/** Media time for marker purposes: loops only when an end time is known. */
function markerTime(m: MediaSettings, elapsed: number) {
  const end = m.endTime;
  if (m.loop && end && end > m.startTime) return m.startTime + (elapsed % (end - m.startTime));
  return m.startTime + elapsed;
}

// ---------------------------------------------------------------- keyboard

const held = new Set<string>();

function typingInField(e: KeyboardEvent) {
  const el = e.target as HTMLElement | null;
  if (!el) return false;
  const tag = el.tagName;
  // A slider keeps the focus after a drag (a mixer fader): it only takes its own keys, the rest stay shortcuts.
  if (el.getAttribute("role") === "slider") return /^(Arrow|Home|End|Page)/.test(e.key);
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || el.isContentEditable;
}

function currentInput(): ActorInput {
  return {
    moveX: (held.has("KeyD") ? 1 : 0) - (held.has("KeyA") ? 1 : 0),
    moveZ: (held.has("KeyS") ? 1 : 0) - (held.has("KeyW") ? 1 : 0),
    turn: (held.has("KeyQ") ? 1 : 0) - (held.has("KeyE") ? 1 : 0),
    run: held.has("ShiftLeft") || held.has("ShiftRight"),
  };
}

function onKeyDown(e: KeyboardEvent) {
  if (typingInField(e) || e.metaKey || e.ctrlKey || e.altKey) return;
  const { lionControl, dispatch } = useShow.getState();
  if (!lionControl.armed || !lionControl.actorId) return;
  const actorId = lionControl.actorId;
  if (LION_MOVE_KEYS.includes(e.code) || e.code.startsWith("Shift")) {
    held.add(e.code);
    e.preventDefault();
    return;
  }
  const action = LION_KEYMAP[e.code];
  if (!action || e.repeat) return;
  e.preventDefault();
  dispatch(lionControl.target, { type: "lion", actorId, action: action === "stop" ? "idle" : action, delay: 0 });
}

function onKeyUp(e: KeyboardEvent) {
  held.delete(e.code);
}

function onBlur() {
  held.clear();
}

// ---------------------------------------------------------------- recovery

/**
 * After the project has loaded: bring back whatever was on the wall when the operator
 * window last ran, and re-arm delayed actions that were still pending.
 */
export async function restoreLiveState(): Promise<boolean> {
  const st = await loadLiveState();
  // From here on the live state may be written; before this point a write would clobber the saved show.
  armLiveState();
  // A show file from before sound levels were saved in it: adopt the mixer trims the live state still has.
  const P = useProject.getState();
  if (P.project.mix === undefined && st?.program?.mix && Object.keys(st.program.mix).length) P.setMix(st.program.mix);
  // Nothing on the wall when we went down: a fresh start is the honest state.
  if (!st?.program?.runtime) return false;
  const p = st.program;
  const scenes = useProject.getState().project.scenes;
  // The saved runtime carries its own copy of the scene, so it works even if the scene was edited since.
  if (p.runtime && !scenes.some((s) => s.id === p.runtime!.scene.id)) return false;
  // The show file's sound levels win over the copy in the live state (a show taken in since, say).
  useShow.getState().restoreProgram({ ...p, mix: { ...(useProject.getState().project.mix ?? {}) } }, st!.poses ?? {});
  const t = now();
  const rt = useShow.getState().program.runtime;
  let rearmed = 0;
  for (const rec of st!.pending ?? []) {
    if (rec.target !== "program") continue;
    // Late by less than two seconds: still fire it (the audience is waiting for it); later than that it is stale.
    if (rec.runKey != null && rec.sceneAt != null) {
      if (!rt || rt.key !== rec.runKey || sceneNow(rt, t) - rec.sceneAt > 2000) continue;
      pending.program.push(rec);
    } else {
      if (rec.fireAt < t - 2000) continue;
      pending.program.push({ ...rec, fireAt: Math.max(t + 50, rec.fireAt) });
    }
    rearmed++;
  }
  // Follow cues armed when the window went down come back too (an automatic chain must not stop on a reload).
  let refollowed = 0;
  for (const f of st!.follows ?? []) {
    const next = rt?.scene.cues[f.index];
    if (!rt || rt.key !== f.runKey || !next || rt.fired?.includes(next.id) || sceneNow(rt, t) - f.sceneAt > 2000) continue;
    follows.program.push(makeFollow("program", f.runKey, f.sceneAt, f.cueId, f.index));
    refollowed++;
  }
  ioLog("info", `Resumed live state: ${p.runtime ? `${p.runtime.scene.name}, next cue ${p.runtime.cuePointer + 1}` : "standby"}${rearmed ? `, ${rearmed} delayed action(s) re-armed` : ""}${refollowed ? `, ${refollowed} follow cue(s) re-armed` : ""}`);
  return true;
}

// ---------------------------------------------------------------- sound levels

const sameMix = (a: Record<string, number> = {}, b: Record<string, number> = {}) => {
  const ka = Object.keys(a);
  return ka.length === Object.keys(b).length && ka.every((k) => a[k] === b[k]);
};

/**
 * The live mixer's trims (ProgramState.mix) and the show file's sound levels (Project.mix) are one thing:
 * a fader move is saved with the show, and a show taken in (or edited by an agent) brings its levels to the
 * mixer. Only the operator window runs this.
 */
function startSoundLevels(): () => void {
  const toProject = useShow.subscribe((s, prev) => {
    if (s.program.mix === prev.program.mix) return;
    const P = useProject.getState();
    if (P.loaded && !sameMix(s.program.mix, P.project.mix)) P.setMix(s.program.mix ?? {});
  });
  const toMixer = () => {
    const { loaded, project } = useProject.getState();
    const program = useShow.getState().program;
    if (loaded && project.mix && !sameMix(project.mix, program.mix)) useShow.setState({ program: { ...program, mix: { ...project.mix } } });
  };
  const offProject = useProject.subscribe((s, prev) => (s.project.mix !== prev.project.mix || s.loaded !== prev.loaded) && toMixer());
  toMixer();
  return () => {
    toProject();
    offProject();
  };
}

// ---------------------------------------------------------------- sounds kept ready
//
// The audio host decodes a sound file before it can play it. The files the show is about to need (the
// live scene's, the next scene's, the previewed scene's, the announcements) are named to it ahead, so a
// cue's sound starts on the beat, and it lets go of the rest (engine/audio.ts warmSounds).

function soundsToWarm(): string[] {
  const { project, selectedSceneId } = useProject.getState();
  const live = useShow.getState().program.runtime;
  const scenes = project.scenes;
  const ids = new Set<string>();
  const addScene = (s: Scene | null | undefined) => {
    if (!s) return;
    for (const c of s.cues) for (const a of c.actions) if (a.type === "sound" && a.assetId) ids.add(a.assetId);
    for (const c of s.components) {
      const thunder = c.kind === "effect" && c.effect === "lightning" ? c.params?.thunderAssetId : null;
      if (typeof thunder === "string" && thunder) ids.add(thunder);
    }
  };
  if (live) {
    addScene(live.scene);
    // What is sounding now, music carried in from earlier scenes included.
    for (const ev of live.sounds ?? []) if (ev.assetId) ids.add(ev.assetId);
    addScene(nextPlayable({ scenes }, live.scene.id) ?? undefined);
    for (const c of live.scene.cues) for (const a of c.actions) if (a.type === "takeScene") addScene(playable({ scenes }, a.sceneId) ?? undefined);
  } else addScene(scenes[0]);
  addScene(scenes.find((s) => s.id === selectedSceneId));
  for (const a of project.announcements ?? []) if (a.assetId) ids.add(a.assetId);
  return [...ids].sort();
}

// ---------------------------------------------------------------- services

/** No heartbeat for this long while the window still exists: its page is hung, not slow. */
const OUTPUT_HUNG_MS = 8000;
/** A reopened output gets this long to report in before the watchdog tries again. */
const REOPEN_GRACE_MS = 15000;

/** Poll `cond` every 100 ms until it holds or `timeoutMs` passes. */
async function waitUntil(cond: () => Promise<boolean>, timeoutMs: number) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** Trailing-edge throttle: at most one call per `ms`, always ending with the latest. */
function throttle(fn: () => void, ms: number) {
  let last = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  return () => {
    const dt = now() - last;
    if (dt >= ms && !timer) {
      last = now();
      fn();
      return;
    }
    if (!timer) {
      timer = setTimeout(
        () => {
          timer = null;
          last = now();
          fn();
        },
        Math.max(0, ms - dt),
      );
    }
  };
}

export function startOperatorServices(): () => void {
  const cleanups: (() => void)[] = [];
  cleanups.push(watchOperatorStalls());

  // Authoritative actor simulation at 60 Hz; the same tick watches media markers and fires overdue
  // delayed actions. Driven from a worker, so a covered operator window cannot slow the show down.
  let last = now();
  const stopSim = steadyInterval(() => {
    const t = now();
    const dt = Math.min(0.1, (t - last) / 1000);
    last = t;
    fireOverdue("program", t);
    pollStageLightClock(t);
    fireOverdue("preview", t);
    const s = useShow.getState();
    // A transition that is over is ended here too: the timer that normally ends it (store/show.ts take) is a
    // plain page timer, which a covered window may run late, and until it runs a TAKE from the console is refused.
    const tr = s.program.transition;
    if (tr && t > tr.startedAt + tr.spec.duration * 1000 + 100) s.finishTransition(s.program.takeCount);
    pollTimers(t);
    const input = currentInput();
    const lc = s.lionControl;
    const inputsFor = (target: Target) => (lc.armed && lc.actorId && lc.target === target ? { [lc.actorId]: input } : {});
    if (s.program.runtime) {
      const p = stepActors(s.program.runtime, s.programPoses, inputsFor("program"), dt, t);
      if (p !== s.programPoses) s.setPoses("program", p, t);
      if (!s.program.standby) {
        pollMarkers("program", s.program.runtime, t);
        pollTimedCues("program", s.program.runtime, t);
      }
    }
    if (s.preview) {
      const p = stepActors(s.preview, s.previewPoses, inputsFor("preview"), dt, t);
      if (p !== s.previewPoses) s.setPoses("preview", p, t);
      // Rehearsal: video markers and timed cues run in the preview too (nothing is sent out).
      const pv = useShow.getState().preview;
      if (pv) {
        pollMarkers("preview", pv, t);
        pollTimedCues("preview", pv, t);
        pollRun(pv, t);
      }
    }
  }, 1000 / 60);
  cleanups.push(stopSim);

  window.addEventListener("keydown", onKeyDown);
  window.addEventListener("keyup", onKeyUp);
  window.addEventListener("blur", onBlur);
  cleanups.push(() => {
    window.removeEventListener("keydown", onKeyDown);
    window.removeEventListener("keyup", onKeyUp);
    window.removeEventListener("blur", onBlur);
  });

  // Mirror project assets/output settings into the show store (shared with output).
  // Every edit hands out a fresh copy of the whole show (store/project.ts update), so the library and the
  // output settings change identity on each one, a slider drag included, though they hardly ever change.
  // Passing that on rebuilt the stage context of every canvas here and sent the whole library (over 100 KB
  // for a full show) to the output on every edit, unthrottled, where it re-rendered the live scene. So the
  // views keep the objects they have until the contents really differ.
  let seenAssets: unknown = null;
  let seenOutput: unknown = null;
  let assetsJson = "";
  let outputJson = "";
  const syncProject = () => {
    const { project } = useProject.getState();
    if (project.assets === seenAssets && project.output === seenOutput) return;
    const patch: { assets?: typeof project.assets; output?: typeof project.output } = {};
    if (project.assets !== seenAssets) {
      seenAssets = project.assets;
      const json = JSON.stringify(project.assets);
      if (json !== assetsJson) {
        assetsJson = json;
        patch.assets = project.assets;
      }
    }
    if (project.output !== seenOutput) {
      seenOutput = project.output;
      const json = JSON.stringify(project.output);
      if (json !== outputJson) {
        outputJson = json;
        patch.output = project.output;
      }
    }
    if (patch.assets || patch.output) useShow.setState(patch);
  };
  syncProject();
  cleanups.push(useProject.subscribe(syncProject));
  cleanups.push(startSoundLevels());
  const syncTimers = () => useShow.getState().syncTimers(useProject.getState().project.timers ?? []);
  syncTimers();
  cleanups.push(useProject.subscribe((p, prev) => p.project.timers !== prev.project.timers && syncTimers()));

  // Broadcast program state on change (coalesced to ~30 Hz so a live slider cannot flood IPC), poses at ≤30 Hz.
  const sendProjectNow = () => {
    const s = useShow.getState();
    void send({ type: "project", assets: s.assets, output: s.output });
  };
  // An output setting dragged in Settings must not send the library thirty times a second.
  const sendProject = throttle(sendProjectNow, 200);
  // Live state goes on every change; the scene definition inside each runtime goes once per run
  // (and whenever the output asks for a full resync), see packProgram.
  const sentScenes = new Map<string, Scene>();
  const sendProgramNow = (full = false) => void send(packProgram(useShow.getState().program, sentScenes, full));
  const sendProgram = throttle(() => sendProgramNow(), 33);
  let poseTimer: ReturnType<typeof setTimeout> | null = null;
  const sendPoses = () => {
    poseTimer = null;
    const s = useShow.getState();
    void send({ type: "poses", program: s.programPoses, from: s.fromPoses });
  };
  cleanups.push(
    useShow.subscribe((s, prev) => {
      if (s.assets !== prev.assets || s.output !== prev.output) sendProject();
      if (s.program !== prev.program) {
        // A TAKE must not wait behind the throttle: the pre-roll budget is for IPC, not for us.
        if (s.program.takeCount !== prev.program.takeCount) sendProgramNow();
        else sendProgram();
      }
      if ((s.programPoses !== prev.programPoses || s.fromPoses !== prev.fromPoses) && !poseTimer) {
        poseTimer = setTimeout(sendPoses, 33);
      }
    }),
  );

  // The sounds to keep decoded, to this window (the audio host when the output is down) and to the output.
  let warmSent = "";
  const sendWarm = (force = false) => {
    // Before the show file is in, the list would be empty and the audio host would drop what it holds.
    if (!useProject.getState().loaded) return;
    const ids = soundsToWarm();
    const key = ids.join(",");
    if (!force && key === warmSent) return;
    warmSent = key;
    warmSounds(ids);
    void send({ type: "warm", sounds: ids });
  };
  // Edits arrive in bursts while building, and the operator may step through several scenes to reach
  // one: wait until it settles, so the audio host does not decode a scene's songs only to drop them again.
  let warmTimer: ReturnType<typeof setTimeout> | null = null;
  const warmSoon = () => {
    if (warmTimer) clearTimeout(warmTimer);
    warmTimer = setTimeout(() => {
      warmTimer = null;
      sendWarm();
      warmShowMedia();
    }, 700);
  };
  cleanups.push(() => warmTimer && clearTimeout(warmTimer));
  cleanups.push(
    useProject.subscribe((p, prev) => {
      if (p.project.scenes !== prev.project.scenes || p.project.assets !== prev.project.assets || p.project.announcements !== prev.project.announcements || p.selectedSceneId !== prev.selectedSceneId || p.loaded !== prev.loaded) warmSoon();
    }),
  );
  cleanups.push(
    useShow.subscribe((s, prev) => {
      // A TAKE: the scene after the new one is wanted at once (its first cue may be seconds away).
      if (s.program.runtime?.key !== prev.program.runtime?.key) sendWarm();
      else if (s.program.runtime?.sounds !== prev.program.runtime?.sounds) warmSoon();
    }),
  );
  warmSoon();

  cleanups.push(
    onBus((msg) => {
      if (msg.type === "hello") {
        sendProjectNow();
        sendProgramNow(true);
        sendPoses();
        sendWarm(true);
        useShow.setState({ outputSeenAt: Date.now(), outputLostAt: null });
      } else if (msg.type === "output-status") {
        useShow.setState({ outputStatus: msg.status, outputSeenAt: Date.now(), outputLostAt: null });
        notePlayback(msg.status);
      } else if (msg.type === "output-bye") {
        useShow.setState({ outputStatus: null, outputSeenAt: 0, outputLostAt: null });
      }
    }),
  );

  // Belt and braces: re-send the live state every few seconds so a missed message never sticks. Not the
  // scenes: the output keeps the scene object it has, and asks (hello) for a full resync if it lacks one.
  const resend = setInterval(() => sendProgramNow(), 5000);
  cleanups.push(() => clearInterval(resend));

  // Output watchdog: a heartbeat that stops without a goodbye means the output window died, or its
  // page hung. WebKit can wait forever handing a video frame to WebGL (seen 2026-10-27: the output's
  // WebContent process stuck in a sync call to the GPU process, the window still up, the wall black),
  // and a hung page never recovers by itself, so after OUTPUT_HUNG_MS without a heartbeat the window
  // is torn down and built again even though it still exists. A window we reopened gets
  // REOPEN_GRACE_MS to report in before the next attempt.
  let reopenAt = 0;
  let recreating = false;
  const recover = async (silentMs: number) => {
    recreating = true;
    try {
      const open = await isOutputOpen();
      // Alive but slow (a cold TAKE compiles shaders for a second or two): give it a moment longer.
      if (open && silentMs < OUTPUT_HUNG_MS) return;
      // A heartbeat that came in while we were asking: it was this window that was held up, not the output.
      if (open && Date.now() - useShow.getState().outputSeenAt < 4000) return;
      if (open) {
        ioLog("error", `Output window is not responding (no heartbeat for ${Math.round(silentMs / 1000)} s): recreating it`);
        await destroyOutputWindow();
        await waitUntil(async () => !(await isOutputOpen()), 3000);
      } else ioLog("info", "Reopening the output window");
      useShow.setState({ outputStatus: null, outputSeenAt: 0 });
      await openOutputWindow(useProject.getState().project.output);
    } catch (e) {
      ioLog("error", `Reopen failed: ${String(e)}`);
    } finally {
      recreating = false;
    }
  };
  let watchdogAt = Date.now();
  let graceUntil = 0;
  const watchdog = setInterval(() => {
    const s = useShow.getState();
    // This check itself ran late (this window was stalled, the computer slept) or the computer's clock was
    // stepped: the silence measured is ours, not the output's. Its heartbeats are queued behind us; let
    // them land before judging, or a healthy output is torn down and the wall goes to the desktop.
    const tickGap = Date.now() - watchdogAt;
    watchdogAt = Date.now();
    if (tickGap > 3000 || tickGap < 0) graceUntil = Date.now() + 4000;
    if (Date.now() < graceUntil) return;
    const silentMs = Date.now() - s.outputSeenAt;
    if (s.outputStatus && silentMs < 4000) return; // healthy
    if (outputClosedByUs) {
      if (s.outputStatus || s.outputLostAt) useShow.setState({ outputStatus: null, outputSeenAt: 0, outputLostAt: null });
      return;
    }
    // Never opened, or closed with a goodbye: nothing to recover.
    if (!s.outputStatus && !s.outputLostAt) return;
    if (!s.outputLostAt) {
      useShow.setState({ outputLostAt: Date.now() });
      ioLog("error", "Output window stopped responding");
    }
    if (recreating || Date.now() - reopenAt < (s.outputStatus ? 4000 : REOPEN_GRACE_MS)) return;
    reopenAt = Date.now();
    void recover(s.outputStatus ? silentMs : Infinity);
  }, 1000);
  cleanups.push(() => clearInterval(watchdog));

  // Live-state persistence (crash / reload recovery) and show-control I/O.
  setPendingSource(() => pending.program.map((p) => ({ ...p })));
  setFollowSource(() => follows.program.map(({ runKey, sceneAt, cueId, index }) => ({ runKey, sceneAt, cueId, index })));
  cleanups.push(startLiveStatePersistence());
  setIoActionHandler(runIoAction);
  cleanups.push(startIo());
  cleanups.push(startSurface());
  cleanups.push(startStreamDeck());

  return () => {
    void flushLiveState();
    cleanups.forEach((c) => c());
  };
}

export function useOutputConnected() {
  // Output sends a status heartbeat every second.
  return useShow((s) => s.outputSeenAt > 0 && Date.now() - s.outputSeenAt < 3500 && !!s.outputStatus);
}
