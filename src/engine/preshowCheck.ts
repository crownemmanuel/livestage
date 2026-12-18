// Pre-show check: the whole show plays itself on the LIVE wall, top to bottom, so the crew can see every cue
// fire (wall, sound, lights, mics) without anyone pressing GO.
//
// Cues that fire by themselves (scene time, follow, video marker) are left to fire as they would in the show.
// A GO cue is pressed once what the cues before it started has played out (clips, non-looping videos, voice
// and effect sounds, camera moves, the transition in; not loops, music or ambience beds) plus the operator's
// gap. A scene whose cues are all done hands over the same way: the next scene in running order is taken
// after the gap. The check ends after the last scene, leaving it on the wall, and reports the cues that never
// fired and the automatic ones it had to press GO for. Nothing is saved with the show.

import { create } from "zustand";
import { now, sceneNow } from "@/core/clock";
import { steadyInterval } from "@/core/steadyTimer";
import { playable, nextPlayable, sceneCodes } from "@/core/groups";
import { runCuePins, sceneTimeline, type TimelineItem } from "@/core/timeline";
import type { Scene, SceneRuntime } from "@/core/types";
import { useProject } from "@/store/project";
import { useShow } from "@/store/show";
import { ioLog } from "./io";
import { cueControl, followCount, pendingCount, takeScene } from "./operator";
import { timelineAssetIds, timelineEnv } from "./timeline";
import { probeDurations } from "./transport";

const GAP_KEY = "livestage.preshowCheck.gap";
export const DEFAULT_GAP = 3;
/** An automatic cue this long (s) past its planned moment, on top of the gap, is pressed with GO. */
const AUTO_GRACE = 5;
const TICK_MS = 100;

export interface PreshowCheckState {
  on: boolean;
  /** Seconds between the end of what plays and the next GO / TAKE. */
  gap: number;
  /** What the check waits for now, for the banner. */
  status: string;
  /** Wall ms the next GO / TAKE goes (null: waiting on something with no known end). */
  nextAt: number | null;
  startedAt: number | null;
  finishedAt: number | null;
  /** Cues that never fired, and automatic cues the check had to press GO for. */
  issues: string[];
  /** GOs and TAKEs the check pressed. */
  presses: number;
}

function savedGap(): number {
  try {
    const v = Number(localStorage.getItem(GAP_KEY));
    return Number.isFinite(v) && v >= 0 && localStorage.getItem(GAP_KEY) !== null ? v : DEFAULT_GAP;
  } catch {
    return DEFAULT_GAP;
  }
}

export const usePreshowCheck = create<PreshowCheckState>(() => ({
  on: false,
  gap: savedGap(),
  status: "",
  nextAt: null,
  startedAt: null,
  finishedAt: null,
  issues: [],
  presses: 0,
}));

export function setPreshowGap(seconds: number) {
  const gap = Math.max(0, Math.min(600, Number.isFinite(seconds) ? seconds : DEFAULT_GAP));
  usePreshowCheck.setState({ gap });
  try {
    localStorage.setItem(GAP_KEY, String(gap));
  } catch {
    /* private mode: kept for this session */
  }
}

/** Stops the check's tick (a worker timer, so a covered operator window does not slow it). */
let timer: (() => void) | null = null;
/** A take the check started that has not finished yet. */
let taking = false;
/** The run (scene runtime key) and cue state last seen, and when it last changed (wall ms). */
let seen = { key: "", state: "", at: 0 };
/** The run's plan, recomputed when its cue state changes and twice a second (media lengths arrive late). */
let plan: { key: string; state: string; at: number; readyAt: number; autoAt: number | null } | null = null;
/** Wall ms delayed actions or follow cues were last waiting: the gap counts from there too. */
let busyAt = 0;
/** Runs already reported, so a scene's unfired cues are listed once. */
const reported = new Set<string>();
/** Scenes whose media lengths have been asked for. */
const probed = new Set<string>();

const code = (s: Scene) => sceneCodes(useProject.getState().project).get(s.id) ?? String(s.number);

/** Start the check at `fromSceneId` (default: the top of the running order, the pre-show scene included). */
export async function startPreshowCheck(opts: { fromSceneId?: string | null; gap?: number } = {}): Promise<{ sceneId: string }> {
  if (typeof opts.gap === "number") setPreshowGap(opts.gap);
  const p = useProject.getState().project;
  const first = opts.fromSceneId ? playable(p, opts.fromSceneId) : p.scenes.length ? playable(p, p.scenes[0].id) : null;
  if (!first) throw new Error("No scene to start the pre-show check from");
  stopTimer();
  reported.clear();
  probed.clear();
  plan = null;
  seen = { key: "", state: "", at: now() };
  busyAt = 0;
  usePreshowCheck.setState({ on: true, status: `Taking ${code(first)} ${first.name}`, nextAt: null, startedAt: Date.now(), finishedAt: null, issues: [], presses: 0 });
  ioLog("info", `Pre-show check started at ${code(first)} ${first.name} (${usePreshowCheck.getState().gap} s between cues)`);
  timer = steadyInterval(tick, TICK_MS);
  await take(first.id);
  return { sceneId: first.id };
}

/** Stop the check. The wall stays where it is; the operator carries on by hand. */
export function stopPreshowCheck(reason = "stopped") {
  if (!usePreshowCheck.getState().on) return;
  stopTimer();
  const s = usePreshowCheck.getState();
  usePreshowCheck.setState({ on: false, nextAt: null, status: reason, finishedAt: Date.now() });
  ioLog("info", `Pre-show check ${reason}: ${s.presses} GO / TAKE pressed${s.issues.length ? `, ${s.issues.length} to look at: ${s.issues.join("; ")}` : reason === "finished" ? ", every cue fired" : ", no problems so far"}`);
}

function stopTimer() {
  timer?.();
  timer = null;
}

async function take(sceneId: string) {
  taking = true;
  try {
    await takeScene(sceneId);
  } finally {
    taking = false;
  }
}

function press(what: string) {
  usePreshowCheck.setState((s) => ({ presses: s.presses + 1, status: what, nextAt: null }));
}

function issue(text: string) {
  usePreshowCheck.setState((s) => ({ issues: [...s.issues, text] }));
  ioLog("error", `Pre-show check: ${text}`);
}

/** List the cues of a run that never fired (once per run). */
function reportUnfired(rt: SceneRuntime) {
  if (reported.has(rt.key)) return;
  reported.add(rt.key);
  const missed = rt.scene.cues.filter((c) => !rt.fired?.includes(c.id));
  if (missed.length) issue(`${code(rt.scene)} ${rt.scene.name}: ${missed.length === 1 ? "cue" : "cues"} never fired: ${missed.map((c) => c.name || "unnamed").join(", ")}`);
}

function tick() {
  if (!usePreshowCheck.getState().on || taking) return;
  const show = useShow.getState();
  const prog = show.program;
  const rt = prog.runtime;
  if (!rt) return void usePreshowCheck.setState({ status: "Nothing is live", nextAt: null });
  if (prog.standby) return void usePreshowCheck.setState({ status: "Paused: the wall is on standby", nextAt: null });
  if (prog.transition) return void usePreshowCheck.setState({ status: `Transition into ${code(rt.scene)} ${rt.scene.name}`, nextAt: null });
  const wall = now();
  const state = `${rt.cuePointer}|${rt.fired?.length ?? 0}`;
  if (seen.key !== rt.key || seen.state !== state) seen = { key: rt.key, state, at: wall };
  // Delayed actions and armed follow cues are part of what the cues before started: let them play, then the gap.
  if (pendingCount("program") || followCount("program")) {
    busyAt = wall;
    return void usePreshowCheck.setState({ status: `${code(rt.scene)}: waiting for delayed actions and follow cues`, nextAt: null });
  }

  if (!probed.has(rt.scene.id)) {
    probed.add(rt.scene.id);
    void probeDurations(show.assets, timelineAssetIds(rt.scene));
  }
  if (!plan || plan.key !== rt.key || plan.state !== state || wall - plan.at > 500) plan = { key: rt.key, state, at: wall, ...planFor(rt) };

  const held = rt.clock.pausedAt !== null;
  const t = sceneNow(rt, wall) / 1000;
  const gap = usePreshowCheck.getState().gap;
  const i = rt.cuePointer;
  const cue = rt.scene.cues[i];
  // The scene clock is held (a freeze cue): count the gap in wall time from the last thing that happened.
  const due = (sceneAt: number) => Math.max(busyAt + gap * 1000, held ? seen.at + gap * 1000 : wall + (sceneAt - t) * 1000);

  if (cue && (cue.fire?.mode ?? "go") !== "go") {
    // An automatic cue fires by itself; one that has not by well after its moment gets a GO.
    const at = plan.autoAt == null ? null : plan.autoAt + gap + AUTO_GRACE;
    const goAt = at == null ? seen.at + (gap + AUTO_GRACE) * 1000 : due(at);
    usePreshowCheck.setState({ status: `${code(rt.scene)}: waiting for automatic cue ${i + 1} ${cue.name}`, nextAt: null });
    if (wall >= goAt) {
      issue(`${code(rt.scene)} ${rt.scene.name}: automatic cue ${i + 1} ${cue.name} did not fire by itself, pressed GO`);
      press(`GO ${code(rt.scene)} cue ${i + 1} ${cue.name}`);
      cueControl.go("program");
    }
    return;
  }

  const goAt = due(plan.readyAt + gap);
  if (cue) {
    usePreshowCheck.setState({ status: `${code(rt.scene)}: GO cue ${i + 1} ${cue.name}`, nextAt: goAt });
    if (wall >= goAt) {
      press(`GO ${code(rt.scene)} cue ${i + 1} ${cue.name}`);
      cueControl.go("program");
    }
    return;
  }

  // Every cue of the scene is done: on to the next scene (the end of the show ends the check).
  const next = nextPlayable(useProject.getState().project, rt.scene.id);
  usePreshowCheck.setState({ status: next ? `${code(rt.scene)} done: TAKE ${code(next)} ${next.name}` : `${code(rt.scene)} done: end of the show`, nextAt: goAt });
  if (wall < goAt) return;
  reportUnfired(rt);
  if (!next) return stopPreshowCheck("finished");
  press(`TAKE ${code(next)} ${next.name}`);
  void take(next.id);
}

/**
 * When the cues fired so far (and what the scene starts with) have played out, in scene seconds; and when the
 * next cue, if it fires by itself, is planned to.
 */
function planFor(rt: SceneRuntime): { readyAt: number; autoAt: number | null } {
  const scene = rt.scene;
  const env = timelineEnv(useShow.getState().assets, useProject.getState().project.scenes);
  const tl = sceneTimeline(scene, env, runCuePins(rt, scene));
  const before = rt.cuePointer;
  let ready = 0;
  for (const c of scene.cues) {
    const at = rt.firedAt?.[c.id];
    if (at != null && rt.fired?.includes(c.id)) ready = Math.max(ready, at / 1000);
  }
  for (const it of tl.items) {
    if (it.cue != null && it.cue >= before) continue;
    const end = playsUntil(scene, it as TimelineItem & { clipId?: string }, env.duration);
    if (end != null && Number.isFinite(end)) ready = Math.max(ready, end);
  }
  const next = tl.cues[before];
  return { readyAt: ready, autoAt: next && next.mode !== "go" ? next.start : null };
}

/** Where an item of the timeline stops playing by itself, or null when it runs on (loops, beds, stills, effects). */
function playsUntil(scene: Scene, it: TimelineItem & { clipId?: string }, duration: (id: string | null | undefined) => number | undefined): number | null {
  if (it.carriedIn || it.loop) return null;
  if (it.track.startsWith("sound:")) {
    // Voice, effects and other one-shot sounds; music and ambience are beds the scene plays over.
    if (it.tone === "music" || it.tone === "ambience" || it.naturalEnd == null) return null;
    return Math.min(it.end, it.naturalEnd);
  }
  if (it.tone === "camera" || (it.tone === "show" && it.track === "show" && it.end > it.start)) return it.end;
  if (it.tone !== "picture") return null;
  // A clip of a video actor (non-looping: it runs its length, or until the next clip takes over).
  if (it.clipId) return it.end;
  const c = scene.components.find((x) => x.id === it.componentId);
  const media = c?.kind === "video" ? c.media : c?.kind === "background" && c.source === "media" ? c.media : null;
  if (!media || media.loop) return null;
  const file = duration(media.assetId);
  // A still (no length) is on until something hides it.
  if (!file) return null;
  const length = Math.max(0, (media.endTime ?? file) - (media.startTime ?? 0)) / (media.playbackRate || 1);
  return Math.min(it.end, it.start + length);
}
