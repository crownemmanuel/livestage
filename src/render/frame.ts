import { createContext, useContext } from "react";
import * as THREE from "three";
import { clamp, lerp, sceneNow, smoothstep } from "@/core/clock";
import { num, str } from "@/core/effects";
import { effectLevel, envAt, evalFraming } from "@/core/runtime";
import type { ActorPoses, Asset, SceneRuntime, TransitionSpec } from "@/core/types";
import { hdriSun } from "./env/pbr/hdri";

export type SlotRole = "preview" | "live" | "outgoing";

export interface TransitionView {
  spec: TransitionSpec;
  /** 0..1 progress (can be <0 during pre-roll). */
  p: number;
  side: "in" | "out";
}

/**
 * Program slots (by runtime key) this window need not draw this frame: a slot at opacity 0 (the scene under a
 * video transition before it is uncovered, the outgoing one after), or every slot while an opaque transition
 * video that has a picture covers the whole wall. A canvas not drawn keeps showing its last frame, so nothing
 * changes on screen; its videos stay in sync (that is per-layer frame work) but nothing is uploaded or drawn.
 * Written by the program slots on every animation frame, read by the compositor.
 */
export const unseenSlots = new Set<string>();

/**
 * A program scene that comes up shows nothing until its background video has a frame: the slot's canvas would
 * otherwise clear to black and draw an empty plate, a black blink at the TAKE while the decoder starts. So:
 * - `picturePlates` (slot key → plate ids): video plates of a slot that have a frame to show, written by the
 *   plates (MediaBackground) on every frame;
 * - the slot's canvas does not draw its first frame until its current plate is listed (SceneCanvas,
 *   PICTURE_WAIT_MS at most), so it stays clear and the scene under it shows;
 * - `drawnSlots`: slots that have drawn; until the incoming one is listed the wall keeps the scene it came from
 *   up underneath (StageView ProgramSlots, HOLD_PREVIOUS_MS at most).
 */
export const picturePlates = new Map<string, Set<string>>();
export const drawnSlots = new Set<string>();
/** Longest a new program scene waits for its background's first frame before drawing anyway. */
export const PICTURE_WAIT_MS = 1500;
/** Longest the wall keeps the previous scene under a new one that has not drawn yet. */
export const HOLD_PREVIOUS_MS = 2500;

export function setPlatePicture(slot: string, plate: string, has: boolean) {
  let s = picturePlates.get(slot);
  if (has) {
    if (!s) picturePlates.set(slot, (s = new Set()));
    s.add(plate);
  } else if (s) {
    s.delete(plate);
    if (!s.size) picturePlates.delete(slot);
  }
}

/** Everything a scene renderer needs, shared via context across portals. */
export interface StageCtx {
  role: SlotRole;
  getRt: () => SceneRuntime | null;
  getPoses: () => { poses: ActorPoses; at: number };
  getTransition: () => TransitionView | null;
  assets: Asset[];
  canvasW: number;
  canvasH: number;
  /** Audience output window: never draw operator-only markers. */
  isOutput: boolean;
  /** This view is allowed to play sound (program view in the audio-host window). */
  audio: boolean;
  frame: FrameState;
}

export const StageContext = createContext<StageCtx | null>(null);

export function useStage(): StageCtx {
  const c = useContext(StageContext);
  if (!c) throw new Error("useStage outside StageContext");
  return c;
}

export interface FrameState {
  wall: number;
  /** Scene time ms / seconds. */
  t: number;
  ts: number;
  tod: number;
  storm: number;
  windStrength: number;
  windDir: number;
  /** Instantaneous wind including gusts (0..~1.5). */
  windNow: number;
  flash: number;
  fogLevel: number;
  hazeLevel: number;
  sceneFogDensity: number;
  sunDir: THREE.Vector3;
  moonDir: THREE.Vector3;
  sunColor: THREE.Color;
  sunIntensity: number;
  moonIntensity: number;
  zenith: THREE.Color;
  horizon: THREE.Color;
  fogColor: THREE.Color;
  hemiSky: THREE.Color;
  hemiGround: THREE.Color;
  hemiIntensity: number;
  /** Rough overall scene brightness for shading 2D overlays (0..1). */
  ambient: number;
  /** Multiply grade for flat media (video can't be relit, so it is graded). */
  mediaGrade: THREE.Color;
  /** Dominant key light (sun by day, moon by night) for custom shaders. */
  keyDir: THREE.Vector3;
  keyColor: THREE.Color;
  keyIntensity: number;
  /** Hand-held camera drift this frame (normalized, ±1 at full sway); plates use it for 2.5D parallax. */
  swayX: number;
  swayY: number;
  swayRoll: number;
  /** Digital framing of the whole picture. */
  frameZoom: number;
  frameX: number;
  frameY: number;
}

export function makeFrameState(): FrameState {
  return {
    wall: 0,
    t: 0,
    ts: 0,
    tod: 0,
    storm: 0,
    windStrength: 0.15,
    windDir: 0.5,
    windNow: 0.15,
    flash: 0,
    fogLevel: 0,
    hazeLevel: 0,
    sceneFogDensity: 0.002,
    sunDir: new THREE.Vector3(0.3, 0.6, -0.7).normalize(),
    moonDir: new THREE.Vector3(-0.4, 0.5, -0.7).normalize(),
    sunColor: new THREE.Color("#fff3e0"),
    sunIntensity: 3,
    moonIntensity: 0,
    zenith: new THREE.Color(),
    horizon: new THREE.Color(),
    fogColor: new THREE.Color(),
    hemiSky: new THREE.Color(),
    hemiGround: new THREE.Color(),
    hemiIntensity: 1,
    ambient: 1,
    mediaGrade: new THREE.Color(1, 1, 1),
    keyDir: new THREE.Vector3(0, 1, 0),
    keyColor: new THREE.Color(1, 1, 1),
    keyIntensity: 1,
    swayX: 0,
    swayY: 0,
    swayRoll: 0,
    frameZoom: 1,
    frameX: 0.5,
    frameY: 0.5,
  };
}

// Sky palette keyed by time of day: 0 day, ~0.5 golden hour/dusk, 1 night.
const STOPS = [0, 0.42, 0.62, 1];
const ZENITH = ["#2c5c9c", "#4a6596", "#26304f", "#060a16"].map((c) => new THREE.Color(c));
const HORIZON = ["#aac3dc", "#f0b47a", "#b0614a", "#18233a"].map((c) => new THREE.Color(c));
const SUNCOL = ["#fff4e2", "#ffc788", "#ff8a4a", "#ff8a4a"].map((c) => new THREE.Color(c));
const HEMI_SKY = ["#c4d8f0", "#e8c6a0", "#7a6a8a", "#2c3c63"].map((c) => new THREE.Color(c));
const HEMI_GROUND = ["#8a7350", "#7a5a3c", "#3a2c2a", "#0f1118"].map((c) => new THREE.Color(c));
const STORM_Z = new THREE.Color("#3b4048");
const STORM_H = new THREE.Color("#6a707a");
const tmp = new THREE.Color();
const MOON = new THREE.Color("#9fb4ff");
const FOG_GREY = new THREE.Color("#9aa0a8");

const colorCache = new Map<string, THREE.Color>();
/**
 * A colour string parsed once and cached, for per-frame code. The result is shared:
 * copy it (`x.copy(parsedColor(s))`), never modify it.
 */
export function parsedColor(s: string): THREE.Color {
  let c = colorCache.get(s);
  if (!c) {
    if (colorCache.size > 256) colorCache.clear(); // edits can type many values; keep it bounded
    c = new THREE.Color(s);
    colorCache.set(s, c);
  }
  return c;
}

function sampleStops(arr: THREE.Color[], tod: number, out: THREE.Color) {
  for (let i = 0; i < STOPS.length - 1; i++) {
    if (tod <= STOPS[i + 1]) {
      const k = (tod - STOPS[i]) / (STOPS[i + 1] - STOPS[i]);
      return out.copy(arr[i]).lerp(arr[i + 1], clamp(k, 0, 1));
    }
  }
  return out.copy(arr[arr.length - 1]);
}

/** Lightning flicker: a main flash and two re-strikes, scaled to the strike duration. */
export function flashCurve(dtSec: number, duration: number): number {
  if (!(duration > 0) || dtSec < 0 || dtSec > duration * 1.6) return 0; // zero duration: 0 / 0 below
  const k = duration / 0.55;
  const pulse = (at: number, amp: number, decay: number) => {
    const x = dtSec - at * k;
    return x < 0 ? 0 : amp * Math.exp(-x / (decay * k));
  };
  return Math.min(1.4, pulse(0, 1, 0.06) + pulse(0.11, 0.75, 0.05) + pulse(0.27, 0.9, 0.09));
}

/** Update the per-frame environment state from the runtime. */
export function updateFrame(f: FrameState, rt: SceneRuntime, wall: number) {
  const t = sceneNow(rt, wall);
  f.wall = wall;
  f.t = t;
  f.ts = t / 1000;
  const env = envAt(rt, t);
  f.tod = clamp(env.timeOfDay, 0, 1);
  f.storm = clamp(env.storm, 0, 1);

  let windS = 0.12 + f.storm * 0.35;
  let windD = 0.5;
  let gust = 0.3;
  let fog = 0;
  let haze = 0;
  let gradeColor = "#5d6f9e";
  let gradeAmount = 0.75;
  for (const c of rt.scene.components) {
    if (c.kind !== "effect") continue;
    const e = rt.effects[c.id];
    if (!e) continue;
    const lvl = effectLevel(c.effect, e.active, e.changedAt, e.params, t);
    if (c.effect === "wind" && lvl > 0) {
      windS = Math.max(windS, lerp(windS, num(e.params, "strength", 0.7), lvl));
      windD = lerp(windD, num(e.params, "direction", 0.5), lvl);
      gust = num(e.params, "gust", 0.5);
    } else if (c.effect === "fog") fog = Math.max(fog, lvl * num(e.params, "density", 0.6));
    else if (c.effect === "haze") haze = Math.max(haze, lvl * num(e.params, "density", 0.4));
    else if (c.effect === "daynight") {
      gradeColor = str(e.params, "gradeColor", gradeColor);
      gradeAmount = num(e.params, "gradeAmount", gradeAmount);
    }
  }
  f.windStrength = windS;
  f.windDir = windD;
  const s = f.ts;
  f.windNow = windS * (1 + gust * 0.6 * (Math.sin(s * 0.7) * 0.5 + Math.sin(s * 1.9 + 1.3) * 0.3 + Math.sin(s * 4.1) * 0.2));
  f.fogLevel = fog;
  f.hazeLevel = haze;

  let flash = 0;
  for (const st of rt.strikes) flash += flashCurve((t - st.at) / 1000, st.duration) * st.brightness;
  f.flash = flash;

  // Sun / moon path.
  // Day: key light from the right, slightly behind the audience so actors are lit.
  // Toward dusk the sun swings into frame so the sunset glow is visible.
  const sunElev = lerp(0.72, -0.25, smoothstep(0, 0.85, f.tod));
  const az = lerp(0.35, -0.9, smoothstep(0.15, 0.55, f.tod));
  const ce = Math.cos(sunElev);
  f.sunDir.set(ce * Math.cos(az) * 0.9, Math.sin(sunElev), ce * Math.sin(az)).normalize();
  // Photographic environments: the sun must sit where it is in the photo (low, front-left).
  if (rt.scene.environment === "shepherd-photoreal") f.sunDir.set(-0.62 * ce, Math.sin(sunElev), -0.78 * ce).normalize();
  // HDRI-lit valley: the sun's azimuth is read from the sky image itself (its brightest texel).
  if (rt.scene.environment === "shepherd-pbr") f.sunDir.set(hdriSun.x * ce, Math.sin(sunElev), hdriSun.z * ce).normalize();
  f.moonDir.set(-0.5, 0.42, -0.8).normalize();

  sampleStops(ZENITH, f.tod, f.zenith).lerp(tmp.copy(STORM_Z).multiplyScalar(1 - f.tod * 0.85), f.storm * 0.85);
  sampleStops(HORIZON, f.tod, f.horizon).lerp(tmp.copy(STORM_H).multiplyScalar(1 - f.tod * 0.85), f.storm * 0.8);
  sampleStops(SUNCOL, f.tod, f.sunColor);
  sampleStops(HEMI_SKY, f.tod, f.hemiSky);
  sampleStops(HEMI_GROUND, f.tod, f.hemiGround);

  const day = 1 - smoothstep(0.55, 0.85, f.tod);
  f.sunIntensity = 3.2 * day * (1 - 0.82 * f.storm) * smoothstep(-0.05, 0.12, f.sunDir.y);
  f.moonIntensity = 0.5 * smoothstep(0.65, 1, f.tod) * (1 - 0.6 * f.storm);
  f.hemiIntensity = lerp(1.15, 0.32, smoothstep(0.3, 1, f.tod)) * (1 - 0.3 * f.storm) + flash * 2.2;
  f.ambient = clamp(lerp(1, 0.18, smoothstep(0.3, 1, f.tod)) * (1 - 0.35 * f.storm) + flash * 0.6, 0, 1.5);

  const total = f.sunIntensity + f.moonIntensity + 1e-4;
  const ws = f.sunIntensity / total;
  f.keyColor.copy(MOON).lerp(f.sunColor, ws);
  f.keyDir.copy(f.moonDir).lerp(f.sunDir, ws).normalize();
  f.keyIntensity = f.sunIntensity + f.moonIntensity;

  const nightK = smoothstep(0.25, 1, f.tod) * gradeAmount;
  f.mediaGrade
    .set(1, 1, 1)
    .lerp(parsedColor(gradeColor), nightK)
    .multiplyScalar((1 - 0.35 * f.storm) * (1 - 0.35 * nightK))
    .addScalar(flash * 0.5);
  f.fogColor.copy(f.horizon).lerp(tmp.copy(FOG_GREY).multiplyScalar(f.ambient), 0.25 + f.storm * 0.3);
  f.sceneFogDensity = 0.0016 + haze * 0.0045 + fog * 0.012 + f.storm * 0.0035;

  const fr = evalFraming(rt.framing, t);
  f.frameZoom = fr.zoom;
  f.frameX = fr.x;
  f.frameY = fr.y;

  // Hand-held drift: three incommensurate sines so it never visibly repeats.
  const cm = rt.scene.cameraMotion;
  if (cm && cm.sway > 0) {
    const w = s * Math.max(0.005, cm.speed) * Math.PI * 2;
    f.swayX = cm.sway * (Math.sin(w) * 0.6 + Math.sin(w * 2.3 + 1.7) * 0.3 + Math.sin(w * 5.1 + 0.4) * 0.1);
    f.swayY = cm.sway * (Math.sin(w * 1.3 + 2.1) * 0.5 + Math.sin(w * 3.7) * 0.25);
    f.swayRoll = cm.sway * Math.sin(w * 0.7 + 1) * 0.3;
  } else f.swayX = f.swayY = f.swayRoll = 0;
}
