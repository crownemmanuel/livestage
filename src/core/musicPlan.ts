// A jump is planned in scene seconds. No audio, simulated GO presses or external sends.
import { carryInto, filePos, isSoundAction, lifePlaying, soundAction, soundLives, type SoundAction } from "./music";
import { sceneTimeline, type TimelineEnv } from "./timeline";
import type { Project, Scene, SoundEvent } from "./types";

export function recallEnabled(project: Pick<Project, "chaseMusic" | "scenes">, id: string): boolean {
  return project.chaseMusic !== false && project.scenes.some((s) => s.id === id && s.chaseMusic === true);
}

/** Only beds. A skipped line or one-shot effect must never come back mid-word on a jump. */
export function isBed(sound: Pick<SoundEvent, "assetId" | "loop" | "keepPlaying">, env: TimelineEnv): boolean {
  const role = env.audioRole(sound.assetId);
  return role === "music" || role === "ambience" || (!role && !!(sound.loop || sound.keepPlaying));
}

export function musicPlan(scene: Scene, env: TimelineEnv, learned?: Record<string, number>) {
  const tl = sceneTimeline(scene, env, undefined, learned);
  const starts = tl.cues.map((c) => c.start);
  const last = Math.max(0, ...starts.map((t) => t ?? 0));
  const handoff = learned?.["@end"];
  // Using the full length of a carried song as the scene end would always
  // exhaust it before the next TAKE. The last action is the fallback handoff.
  const lastAction = scene.cues.reduce((end, cue, i) => {
    const at = starts[i];
    if (at == null) return end;
    return cue.actions.reduce((t, a) => Math.max(t, at + Math.max(0, a.delay || 0)), end);
  }, last);
  const end = tl.takeAt ?? (handoff != null && handoff >= last ? handoff : Math.max(lastAction, scene.duration ?? 0));
  return { starts, end };
}

/** A cue jump has a known destination, even when the marker of a preceding cue is missing. */
export function jumpStarts(plan: (number | null)[], index: number) {
  const time = Math.max(0, plan[index] ?? Math.max(0, ...plan.slice(0, index).map((v) => v ?? 0)));
  const starts = plan.map((t, i) => i < index ? Math.min(t ?? time, time) : i === index ? time : null);
  return { time, starts };
}

type Origin = { sceneId: string; cueId: string };
export interface NominalMusic {
  showTime: number;
  sceneTime: number;
  starts: (number | null)[];
  /** Scene time zero, before the first action. These events are the seed of a seek. */
  initial: SoundEvent[];
  sounds: (SoundEvent & Origin & { offset: number })[];
}

/** Fold each scene separately. Only surviving carries enter the next scene. This bounds the work
 * per sound to one scene and prevents old fades, one-shots and moves from leaking into a later run. */
export function nominalMusic(project: Pick<Project, "scenes" | "cueTimings">, sceneId: string, cueIndex: number | null, env: TimelineEnv): NominalMusic | null {
  let elapsed = 0;
  let sounds: SoundEvent[] = [];
  const origins = new Map<string, Origin>();
  const duration = (id: string) => env.duration(id);
  for (const scene of project.scenes) {
    const target = scene.id === sceneId;
    if (scene.skip && !target) continue;
    if (scene.stopCarriedSounds) sounds = [];
    const initial = sounds.filter((s) => isBed(s, env));
    const plan = musicPlan(scene, env, project.cueTimings?.[scene.id]);
    const jump = target && cueIndex !== null ? jumpStarts(plan.starts, cueIndex) : null;
    const cut = target ? jump?.time ?? 0 : plan.end;
    const starts = jump?.starts ?? plan.starts;
    const steps: { at: number; action: SoundAction; cueId: string }[] = [];
    scene.cues.forEach((cue, i) => {
      const start = starts[i];
      if (start == null || (target && (cueIndex === null || i >= cueIndex))) return;
      for (const action of cue.actions) {
        if (!isSoundAction(action)) continue;
        const at = start + Math.max(0, action.delay || 0);
        if (at <= cut) steps.push({ at, action, cueId: cue.id });
      }
    });
    for (const { at, action, cueId } of steps.sort((a, b) => a.at - b.at)) {
      const ev = soundAction(sounds, action, at * 1000, "n" + origins.size, duration);
      if (!ev) continue;
      origins.set(ev.id, { sceneId: scene.id, cueId });
      sounds.push(ev);
    }
    const t = cut * 1000;
    const playing = soundLives(sounds, duration).filter((l) => lifePlaying(l, t));
    if (target) {
      return {
        showTime: elapsed + cut, sceneTime: cut, starts: plan.starts, initial,
        sounds: playing.filter(({ ev }) => isBed(ev, env)).map(({ ev }) => ({
          ...ev, ...origins.get(ev.id)!, offset: filePos(ev, t, duration(ev.assetId)),
        })),
      };
    }
    sounds = playing.filter(({ ev }) => ev.keepPlaying).map((life) => carryInto(life, t));
    elapsed += cut;
  }
  return null;
}
