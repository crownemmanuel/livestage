// What the LiveStage Bridge projector (behind the set) should show, from the live program alone (docs/BRIDGE.md).
// Pure: the bridge link (engine/bridge.ts) calls it on every program change and at the moments it names.

import type { ProgramState, Project, Scene } from "./types";
import { sceneCodes } from "./groups";
import type { BridgeScene } from "../../shared/bridgeProtocol";

export interface BridgeTarget {
  /** Image asset to show, or null for black. */
  assetId: string | null;
  /** Seconds to fade into it from what is up. */
  fade: number;
  /** The live scene. */
  sceneId: string | null;
  /** Why ("Transition video", "Blackout", the scene's name). */
  label: string;
  /** Wall ms when this target may change by itself (a transition's midpoint or end), else null. */
  until: number | null;
  /**
   * For a video: the wall ms it starts playing from the top (a bridge cue's moment, or when the scene's picture comes
   * up), so a video put up late starts at the right second; and whether it loops (a scene's own video does).
   */
  start?: number;
  loop?: boolean;
}

const BLACK_FADE = 1;

/** The scene's own picture: the show file's copy (so a new bridge image applies at once), else the live copy. */
export function sceneBridgeImage(project: Project, scene: Scene): string | null {
  return project.scenes.find((s) => s.id === scene.id)?.bridgeImage ?? scene.bridgeImage ?? null;
}

export function bridgeTarget(program: ProgramState, project: Project, now: number): BridgeTarget {
  const rt = program.runtime;
  const black = (label: string, fade = BLACK_FADE, until: number | null = null): BridgeTarget => ({ assetId: null, fade, sceneId: rt?.scene.id ?? null, label, until });
  if (!rt) return black("Nothing live");
  if (program.standby) return black("Standby");
  if (program.blackout?.on) return black("Blackout", Math.max(0, program.blackout.fade));

  // The scene's picture, or what its last bridge cue put up.
  const own = sceneBridgeImage(project, rt.scene);
  const b = rt.bridge;
  const assetId = !b ? own : b.op === "image" ? b.assetId : b.op === "scene" ? own : null;
  const label = rt.scene.name;
  // Without a transition or a cue to say how: a gentle fade.
  let fade = 1;
  // When the picture (if it is a video) starts: the bridge cue's moment, else the take (moved below past a transition's black).
  let start = b && b.op !== "black" ? rt.clock.base + b.at : rt.clock.base;
  const loop = b && b.op === "image" ? !!b.loop : true;

  const tr = program.transition;
  if (tr) {
    const t0 = tr.startedAt;
    const dur = Math.max(0, tr.spec.duration) * 1000;
    const kind = tr.spec.kind;
    if (kind === "video") {
      // Black under a transition video; the sky comes up as the scene does.
      if (now < t0 + dur) return black("Transition video", 0.5, t0 + dur);
      fade = Math.max(1.5, tr.spec.fadeOut ?? 0);
      if (!b) start = Math.max(start, tr.startedAt + dur);
    } else if (kind === "fadeblack") {
      if (now < t0 + dur / 2) return black("Fade to black", dur / 2000, t0 + dur / 2);
      fade = dur / 2000;
      if (!b) start = Math.max(start, tr.startedAt + dur / 2);
    } else if (kind === "cut") {
      fade = 0;
    } else {
      // Crossfade, dissolve, travel, wipe, burn: the sky crossfades with the wall.
      fade = dur / 1000;
    }
  }
  // A bridge cue's own fade wins over the take's.
  if (b) fade = b.fade;
  // Coming back from a blackout without a transition: fade up gently.
  const bo = program.blackout;
  if (!b && bo && !bo.on && now - bo.at < bo.fade * 1000 + 500) fade = Math.max(fade, bo.fade);
  return { assetId, fade, sceneId: rt.scene.id, label: assetId ? label : `${label} (no sky)`, until: null, start, loop };
}

/** Every image asset the bridge needs: scene pictures and bridge cue actions. */
export function bridgeAssetIds(project: Project): string[] {
  const ids = new Set<string>();
  for (const s of project.scenes) {
    if (s.bridgeImage) ids.add(s.bridgeImage);
    for (const c of s.cues) for (const a of c.actions) if (a.type === "bridge" && a.op === "image" && a.assetId) ids.add(a.assetId);
  }
  return [...ids];
}

/** The scene list the bridge shows, with each picture as its sha256 (from the last push). */
export function bridgeScenes(project: Project, shaOf: (assetId: string) => string | null): BridgeScene[] {
  const codes = sceneCodes(project);
  const groups = new Map((project.groups ?? []).map((g) => [g.id, g.name]));
  return project.scenes.map((s) => ({
    id: s.id,
    code: codes.get(s.id) ?? String(s.number),
    name: s.name,
    group: (s.groupId && groups.get(s.groupId)) || null,
    image: s.bridgeImage ? shaOf(s.bridgeImage) : null,
  }));
}
