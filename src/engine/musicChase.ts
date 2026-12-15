// Read the operator's project only on a jump. The running scene retains its TAKE snapshot.
import { uid } from "@/core/ids";
import { setSoundLengths } from "@/core/music";
import { nominalMusic, recallEnabled, type NominalMusic } from "@/core/musicPlan";
import type { Scene } from "@/core/types";
import { useProject } from "@/store/project";
import { ioLog } from "./io";
import { timelineEnv } from "./timeline";
import { knownDuration, probeDurations } from "./transport";

export const chaseMusicOn = (sceneId?: string) => {
  const p = useProject.getState().project;
  return sceneId ? recallEnabled(p, sceneId) : p.chaseMusic !== false && p.scenes.some((s) => s.chaseMusic);
};

/** Length (s) of a sound file, when known. */
export function soundDuration(assetId: string): number | undefined {
  const a = useProject.getState().project.assets.find((x) => x.id === assetId);
  return a?.probe?.duration_s || knownDuration(assetId) || a?.planned?.duration;
}

// The reducer asks whether a carried sound is still playing (a sound action then carries it on, core/runtime.ts).
setSoundLengths(soundDuration);

/** Learn the lengths of the show's cue sounds (once each), waiting at most `waitMs`. */
export function learnSoundLengths(waitMs = 1500): Promise<void> {
  const p = useProject.getState().project;
  const ids = new Set<string>();
  for (const s of p.scenes) for (const c of s.cues) for (const a of c.actions) if (a.type === "sound" && a.assetId && !soundDuration(a.assetId)) ids.add(a.assetId);
  if (!ids.size) return Promise.resolve();
  return Promise.race([probeDurations(p.assets, [...ids]), new Promise<void>((r) => setTimeout(r, waitMs))]);
}

const assetName = (id: string) => useProject.getState().project.assets.find((a) => a.id === id)?.name ?? id;
const clock = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;

export function musicAt(sceneId: string, cueIndex: number | null, live?: Scene) {
  const p = useProject.getState().project;
  const scenes = live ? p.scenes.map((s) => s.id === live.id ? live : s) : p.scenes;
  return nominalMusic({ scenes, cueTimings: p.cueTimings }, sceneId, cueIndex, timelineEnv(p.assets, scenes));
}

export function chaseSeed(m: NominalMusic | null) {
  if (!m) return [];
  if (m.sounds.length) ioLog("info", "Music chased: " + m.sounds.map((s) => assetName(s.assetId) + " → " + clock(s.offset)).join(", "));
  return m.initial.map((s) => ({ ...s, id: uid("snd") }));
}
