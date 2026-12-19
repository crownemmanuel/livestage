// Serializable data model for LiveStage.
// Everything here must survive JSON round-trips: it is saved to disk and
// broadcast between the operator and output windows.

import type { SoundFxAmount } from "../../shared/soundProtocol";
export type { SoundFxAmount } from "../../shared/soundProtocol";
import type { StageLightMessage, StageLightSettings } from "./stageLight";
export type { StageLightMessage, StageLightOp, StageLightSettings } from "./stageLight";

export type Vec2 = [number, number];
export type Vec3 = [number, number, number];

// ---------------------------------------------------------------- assets

export type AssetType = "image" | "video" | "model" | "audio";

export interface Asset {
  id: string;
  name: string;
  type: AssetType;
  /** URL the webview can load (asset protocol URL in Tauri, blob URL in browser dev). */
  url: string;
  /** Absolute path on disk when stored in the app library (Tauri only). Derived from `file` on load. */
  path?: string;
  /**
   * Portable location: a key relative to the show's media folder (the app data folder on the desktop),
   * e.g. "assets/asset_x_take.mp4" or "media/prologue/p1.mp4". Set for library files and for media that
   * arrived in a show package or sync; when that file is there, it is played instead of `url`.
   */
  file?: string;
  /**
   * Place in this computer's workspace: `<scene folder>/<images|audio|video|other>/<file>`, relative to the
   * show's folder `<workspace>/<show>/` (see docs/SHOW_PACKAGE.md). When that file is there it is played
   * instead of `file` / `url`; shows without it keep working as before.
   */
  rel?: string;
  /** Portable key of the HEVC-alpha twin (see `macUrl`). */
  macFile?: string;
  /** Workspace place of the HEVC-alpha twin (see `rel`). */
  macRel?: string;
  /** Blob URLs disappear when the app reloads. */
  ephemeral?: boolean;
  /** Video/image declares an alpha channel (WebM VP9 alpha, HEVC alpha, PNG). */
  hasAlpha?: boolean;
  /** HEVC-with-alpha twin of a transparent WebM, played on WebKit (macOS), which cannot decode VP9 alpha. */
  macUrl?: string;
  /**
   * Alpha-packed video: one ordinary opaque H.264 file at twice the picture's height, the colour
   * (premultiplied by the matte) in the top half and the matte (alpha as greyscale) in the bottom half.
   * The shader puts the two together, so a cut-out plays on the GPU path on every platform from one
   * file: no HEVC-alpha / VP9-alpha twins and no per-frame CPU copy on WebKit (docs/ARCHITECTURE.md,
   * "Media formats"). `hasAlpha` stays true (the picture is transparent); `macUrl` is not used.
   */
  alphaPacked?: boolean;
  /** Ships with the app (served from /media); never deleted from disk. */
  builtIn?: boolean;
  /** What the file is (codec, size, frame rate, keyframes), read when it was imported or optimised. */
  probe?: import("./mediaCheck").MediaProbe;
  /** Why the wall may not play it well (empty or missing: fine). Recomputed from `probe` on load. */
  problems?: import("./mediaCheck").MediaProblem[];
  /** The file was re-encoded into the wall format on import (the original's name and probe are kept here). */
  optimised?: { from: string; at: number; source?: import("./mediaCheck").MediaProbe };
  /** Audio only: what kind of sound it is, for its icon and colour on the live mixer. Unset: guessed from the name. */
  audioRole?: AudioRole;
  /**
   * Media picked but not here yet (a generated song not downloaded). The asset has no file (`url` ""): cues
   * may use it and the timeline shows it at `duration`, but nothing plays until the file arrives. Bringing the
   * file in (setting `rel` or importing over it) and removing `planned` makes it an ordinary asset.
   */
  planned?: PlannedMedia;
}

export interface PlannedMedia {
  /** Where it comes from, e.g. "suno". */
  source: string;
  /** The source's own id (a Suno song id), to download it later. */
  ref?: string;
  /** A page to hear it before it is downloaded. */
  link?: string;
  /** Expected length in seconds, for the timeline and the music chase. */
  duration?: number;
  /** One line for the operator: what it is for. */
  note?: string;
}

export type AudioRole = "music" | "voice" | "ambience" | "sfx";

// ---------------------------------------------------------------- output

export type ScalingMode = "fit" | "fill" | "stretch" | "native";

export interface OutputSettings {
  canvasWidth: number;
  canvasHeight: number;
  monitorName: string | null;
  fullscreen: boolean;
  windowWidth: number;
  windowHeight: number;
  scaling: ScalingMode;
  targetFps: number;
  backgroundColor: string;
  safeArea: { enabled: boolean; marginPct: number; showOnOutput: boolean };
  testPattern: boolean;
  standby: { text: string; subtext: string; assetId: string | null; color: string };
  /** How a show timer looks when it is put on screen over everything. */
  timerOverlay: TimerOverlayStyle;
  /** What plays the wall's videos (render/layers/video.ts playsWithCodecs). Unset = "auto". */
  videoEngine?: VideoEngine;
}

/**
 * auto: WebCodecs on the Mac (its platform player can hold the GPU process for seconds), the platform player
 * elsewhere; webcodecs: WebCodecs wherever it is available; element: the platform's <video> everywhere.
 * Transparent cut-outs and files WebCodecs cannot play use the platform player in every case.
 */
export type VideoEngine = "auto" | "webcodecs" | "element";

export type OverlayPosition = "top-left" | "top" | "top-right" | "left" | "center" | "right" | "bottom-left" | "bottom" | "bottom-right";

export interface TimerOverlayStyle {
  position: OverlayPosition;
  /** Clock height as a fraction of the wall's height. */
  size: number;
  font: TextFont;
  color: string;
  /** Box behind the clock (opacity 0 = none). */
  background: string;
  backgroundOpacity: number;
  /** Show the timer's name above the clock. */
  showLabel: boolean;
  /** Distance from the edge, fraction of the wall's height. */
  margin: number;
}

// ---------------------------------------------------------------- scene

export type EnvironmentPreset = "lion-hills" | "shepherd-valley" | "shepherd-photoreal" | "shepherd-pbr" | "none";

/** Camera "look": HDR render with bloom and a filmic grade, like a cinema camera. */
export interface LookSettings {
  enabled: boolean;
  exposure: number;
  bloom: number;
  bloomThreshold: number;
  contrast: number;
  saturation: number;
  /** -1 cool … +1 warm */
  warmth: number;
  vignette: number;
  grain: number;
}

export type FitMode = "cover" | "contain" | "stretch";

export interface Crop {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

export interface MediaSettings {
  assetId: string | null;
  loop: boolean;
  playbackRate: number;
  startTime: number;
  endTime: number | null;
  muted: boolean;
  volume: number;
  /** Play backwards (scrubbed by seeking; a pre-reversed clip is smoother). */
  reverse?: boolean;
  /** Fire MIDI/OSC when playback passes these times. */
  markers?: MediaMarker[];
}

/** A point in a clip's timeline that sends a message to the outside world (console, sound, lights). */
export interface MediaMarker {
  id: string;
  name: string;
  /** Seconds into the clip. */
  at: number;
  message: IoMessage;
  /** When set, the marker runs this cue of the scene (all its actions) instead of sending `message`. */
  cueId?: string | null;
}

/** Slow pan/zoom over a still or plate (storybook art, maps). Offsets are canvas fractions, scale ≥ 1. */
export interface KenBurns {
  enabled: boolean;
  from: { x: number; y: number; scale: number };
  to: { x: number; y: number; scale: number };
  duration: number;
  loop: "none" | "pingpong" | "loop";
}

/** Screen-space layers use normalized canvas coordinates (0..1, y down). */
export interface ScreenTransform {
  x: number;
  y: number;
  /** Width as a fraction of canvas width. Height follows the media aspect. */
  width: number;
  rotation: number;
  flipX: boolean;
}

/** World-space layers are billboards standing in the 3D environment. */
export interface WorldTransform {
  position: Vec3;
  /** Height in metres; width follows the media aspect. */
  height: number;
  rotationY: number;
  billboard: boolean;
}

export type LayerPlacement = "back" | "front" | "world";

export interface ChromaKey {
  enabled: boolean;
  color: string;
  similarity: number;
  smoothness: number;
  spill: number;
}

export interface LayerMask {
  shape: "none" | "rect" | "ellipse";
  feather: number;
}

/**
 * How a layer comes on or goes off. slide-* move a little and fade; off-left / off-right move a set piece all the way
 * past that edge of the wall (or in from it) at full opacity, never fading.
 */
export type EntranceKind = "none" | "fade" | "slide-left" | "slide-right" | "slide-up" | "scale" | "off-left" | "off-right";

export interface EntranceExit {
  enter: EntranceKind;
  exit: EntranceKind;
  duration: number;
}

/** Independent looping walkers ("people crossing the market"). */
export interface WalkerSettings {
  enabled: boolean;
  direction: 1 | -1;
  /** Fraction of canvas width per second (screen) or metres per second (world). */
  speed: number;
  fromX: number;
  toX: number;
  yJitter: number;
  scaleJitter: number;
  delayMin: number;
  delayMax: number;
  instances: number;
  seed: number;
}

export type BlendMode = "normal" | "add" | "screen" | "multiply";

interface ComponentBase {
  id: string;
  name: string;
  /** Visible/active when the scene is taken live. */
  initiallyVisible: boolean;
}

export interface BackgroundComponent extends ComponentBase {
  kind: "background";
  source: "environment" | "media";
  /** For environment backgrounds: the look this background selects. */
  env: { timeOfDay: number; storm: number };
  media: MediaSettings;
  fit: FitMode;
  crop: Crop;
  /** Vertical framing when the plate is taller than the wall: 0 shows the top, 1 the bottom. */
  anchorY?: number;
  /** Horizontal position: slides the picture left (-) or right (+) by this share of the wall's width, same size. */
  offsetX?: number;
  opacity: number;
  /** Picture brightness, 0..2 (1 = as the file is): 0.5 halves the picture signal, as on a clip actor (match a plate to its actor). */
  brightness?: number;
  /** Crossfade / relight duration when this background is activated. */
  transitionDuration: number;
  /** Slow pan/zoom (Ken Burns) starting when the background is activated. */
  kenBurns?: KenBurns;
  /** 2.5D depth: how much the plate drifts with the camera sway (0 = locked). Cut-out actors drift 1.6× more. */
  parallax?: number;
}

/**
 * Hold to move: the operator moves this layer by holding an arrow key (→ forward, ← back, ↑ / ↓ faster / slower),
 * so a crowd on the wall keeps pace with the cast. It travels from where it stands (screen.x) up to `distance`
 * further on, and stops there. Other layers can follow it: a walk cycle shown only while it moves, a standing
 * loop shown only while it stops, a lit plate uncovered up to the crowd as it goes (`reveal`).
 */
export interface LayerDrive {
  /** Follow this layer's drive instead of having one of its own (same travel, same moving / stopped). */
  follow?: string;
  /** How far it travels, in wall widths (negative = to the left). */
  distance: number;
  /** Wall widths per second at normal speed: the speed its feet walk at, so they never skate. */
  speed: number;
  /** When it shows: always (default), only while moving (a walk cycle), only while stopped (standing still). */
  show?: "always" | "moving" | "stopped";
  /** Do not move: uncover the layer from the left up to the driven layer's centre + `lead` (wall widths), feathered by mask.feather. */
  reveal?: { lead: number };
}

export interface MediaLayerCommon {
  placement: LayerPlacement;
  screen: ScreenTransform;
  world: WorldTransform;
  opacity: number;
  crop: Crop;
  mask: LayerMask;
  blend: BlendMode;
  anim: EntranceExit;
  walker: WalkerSettings;
  /** Hold to move (see LayerDrive). Absent: the layer stays where it is. */
  drive?: LayerDrive;
}

export interface VideoLayerComponent extends ComponentBase, MediaLayerCommon {
  kind: "video";
  media: MediaSettings;
  chroma: ChromaKey;
}

export interface ImageLayerComponent extends ComponentBase, MediaLayerCommon {
  kind: "image";
  assetId: string | null;
  motion: { type: "none" | "float" | "spin" | "pulse"; amount: number; speed: number };
}

export interface ModelComponent extends ComponentBase {
  kind: "model";
  assetId: string | null;
  position: Vec3;
  rotation: Vec3;
  scale: number;
  clip: string | null;
  loop: boolean;
  castShadow: boolean;
  material: { tint: string; roughness: number | null; metalness: number | null; emissive: number };
}

export type LionAction = "idle" | "walk" | "run" | "turn" | "roar" | "attack" | "hit" | "fall";

export const LION_ACTIONS: LionAction[] = ["idle", "walk", "run", "turn", "roar", "attack", "hit", "fall"];

export interface ActorComponent extends ComponentBase {
  kind: "actor";
  actorType: "lion";
  /** GLB/glTF asset. When null, the clearly labelled procedural placeholder is used. */
  assetId: string | null;
  /** Map semantic actions to clip names inside the GLB. */
  clipMap: Partial<Record<LionAction, string>>;
  start: { marker: string; heading: number };
  scale: number;
  /** Model forward axis correction (radians) for GLBs authored facing another way. */
  modelYaw: number;
  speeds: { walk: number; run: number; turnRate: number };
  /** Distance covered by one full clip cycle — keeps feet planted. */
  stride: { walk: number; run: number };
  bounds: { xMin: number; xMax: number; zMin: number; zMax: number };
}

export type EffectType =
  | "rain"
  | "snow"
  | "lightning"
  | "fog"
  | "haze"
  | "wind"
  | "daynight"
  | "shake"
  | "projectile"
  | "stars"
  | "glow"
  | "heat"
  | "lights";

export type EffectParams = Record<string, number | string | boolean>;

export interface EffectComponent extends ComponentBase {
  kind: "effect";
  effect: EffectType;
  presetId: string | null;
  params: EffectParams;
}

/** Built-in procedural elements of the 3D environments (flocks, fires, lights). */
export type ProceduralElement = "birds" | "sheep" | "campfire" | "town-lights";

export interface ProceduralComponent extends ComponentBase {
  kind: "procedural";
  element: ProceduralElement;
  count: number;
  /** Centre of the element's area in world metres (x, z). */
  center: Vec2;
  radius: number;
  fade: number;
  /**
   * Birds only: flight height band in metres [low, high] (default 25-70, for the 3D environments).
   * Over a flat media plate the camera is at eye level and a 4:1 wall sees only ~±10° vertically,
   * so birds there fly lower and further out, e.g. [4, 14] with the centre ~60 m away.
   */
  altitude?: [number, number];
  /** Birds only: silhouette colour (default #1b1a1d) and how far it blends toward the sky colour, 0-1 (default 0.35). */
  color?: string;
  haze?: number;
  /**
   * Birds only: how they arrive when shown (and leave when hidden), over `fade` seconds.
   * "fade" (default) fades them in where they fly; "fly" brings them down from above the frame (and sends them up and out).
   */
  enter?: "fade" | "fly";
  /** Birds only: flight and wingbeat speed, 1 = normal (default), 0.3 = slow and gliding. */
  speed?: number;
  /** Birds only: wingspan multiplier, 1 = normal (default). */
  size?: number;
}

/** One AI/pre-rendered clip of a video actor, tagged with the pose it starts and ends on. */
export interface ClipDef {
  id: string;
  name: string;
  /** Short button text in show mode ("Open door", "Walk in"); empty = the name's first phrase. */
  label?: string;
  assetId: string | null;
  /** Same clip with the background removed (transparent WebM); used when the actor is in cut-out mode. */
  cutoutAssetId?: string | null;
  /** Pose names, e.g. "empty" (no lion), "hero" (standing pose). Clips chain when end pose = next start pose. */
  startPose: string;
  endPose: string;
  /** Seconds. Needed so every window agrees when a queued clip begins. */
  duration: number;
  loop: boolean;
  /**
   * Looping clip that plays automatically whenever another clip finishes on its pose. Several
   * auto-idle loops on one pose take turns in list order (each plays once, then the next).
   */
  autoIdle?: boolean;
  /**
   * Start at once instead of waiting for the current clip or loop to reach its
   * end (a hard cut). Use for urgent beats out of gentle idle loops.
   */
  interrupt?: boolean;
  /** Fire MIDI/OSC when this clip passes these times. */
  markers?: MediaMarker[];
}

/**
 * A photoreal character made of pre-rendered full-frame clips (AI video).
 * Clips are cut only where poses match, so the sequence plays as one take.
 */
export interface ClipActorComponent extends ComponentBase {
  kind: "clipActor";
  clips: ClipDef[];
  /** Pose before any clip has played ("empty" = nothing drawn, the plate shows). */
  restPose: string;
  /** Aspect of the matching background plate; clips are fitted to the same rectangle so frames line up. */
  frameAspect: number;
  fit: FitMode;
  /** Must match the plate's anchorY so clip frames line up with it. */
  anchorY?: number;
  /**
   * Clips have a transparent background (cut-out), so the actor can be scaled,
   * moved and mirrored over the plate. Layout values are in frame-normalized units.
   */
  matted?: boolean;
  layout?: ActorLayout;
  /** Seconds the next clip fades in over the one it replaces (0 or absent = hard cut). */
  crossfade?: number;
  /** Picture brightness, 0..2 (1 = as the file is): 0.5 halves the picture signal, like dimming the render. */
  brightness?: number;
  muted: boolean;
  volume: number;
}

export interface ActorLayout {
  scale: number;
  /** Offsets as a fraction of frame width / height. */
  x: number;
  y: number;
  mirror: boolean;
  /** The character's ground contact point in the source frame (0..1, y down); scaling pivots here. */
  pivotX: number;
  pivotY: number;
  /** Shrinking moves the feet toward the horizon so the actor reads as further away. */
  depthLink: boolean;
  horizonY: number;
  /** Soft contact shadow under the feet (cut-outs lose their original shadow). */
  shadow: number;
}

/** The show's own font stacks. */
export type BuiltInFont = "serif" | "sans" | "display" | "mono";
/** A built-in stack, or the family name of a font installed on the show computer. */
export type TextFont = BuiltInFont | (string & {});
export type TextAnim = "cut" | "fade" | "rise" | "letters" | "words" | "burn" | "typewriter";

/** Titles, captions and verses drawn on the wall ("A FEW WEEKS LATER", FOREVER, Romans 10:13). */
export interface TextComponent extends ComponentBase {
  kind: "text";
  /** Use \n for line breaks. */
  text: string;
  font: TextFont;
  weight: number;
  italic: boolean;
  uppercase: boolean;
  /** Countdown: show this show timer; "{time}" in the text is replaced by its mm:ss. */
  timerId?: string | null;
  /** Line height as a fraction of canvas height. */
  size: number;
  color: string;
  glow: number;
  glowColor: string;
  /** In em. */
  letterSpacing: number;
  lineHeight: number;
  align: "left" | "center" | "right";
  /** Normalized centre of the text block (0..1, y down). */
  x: number;
  y: number;
  /** Wrap width as a fraction of canvas width (0 = no wrapping). */
  width: number;
  shadow: number;
  blend: BlendMode;
  /** stagger: seconds between letters/words for the staggered animations. */
  anim: { enter: TextAnim; exit: TextAnim; duration: number; stagger: number };
}

export type NamesStyle = "tree" | "line" | "roll" | "fly";

/**
 * The genealogy: a list of names revealed one GO at a time. "tree" grows gold branches up
 * from a root (David → Josiah), can burn down to a stump (Babylon) and bloom again (Scene 16);
 * "line" is the thin shoot with small plain letters; "roll" shows one big name at a time;
 * "fly" lifts each name up and out like an ember.
 */
export interface NamesComponent extends ComponentBase {
  kind: "names";
  names: string[];
  style: NamesStyle;
  font: TextFont;
  color: string;
  glow: number;
  /** Text size as a fraction of canvas height. */
  size: number;
  /** Root position (normalized). */
  x: number;
  y: number;
  /** Vertical extent (fraction of canvas height) and horizontal spread (fraction of width). */
  height: number;
  spread: number;
  /** Seconds a name takes to bloom. */
  reveal: number;
  branchColor: string;
  seed: number;
  /** Crown/top ornament text for the tree (e.g. "FOREVER" or "JESUS"); empty = none. */
  crown: string;
}

/** A glowing line tracing a journey across a map (Bethlehem → Nazareth). */
export interface RouteComponent extends ComponentBase {
  kind: "route";
  /** Map image (optional: the line can be drawn over any background). */
  assetId: string | null;
  fit: FitMode;
  anchorY?: number;
  /** Normalized over the map frame (0..1, y down). */
  points: Vec2[];
  color: string;
  /** Line width as a fraction of canvas height. */
  width: number;
  glow: number;
  /** Seconds to draw the whole line. */
  duration: number;
  label: string;
  labelColor: string;
  labelSize: number;
  /** Ken Burns move on the map during the draw (or on show when there is no line). */
  zoom: KenBurns;
  opacity: number;
}

export type SceneComponent =
  | BackgroundComponent
  | TextComponent
  | NamesComponent
  | RouteComponent
  | ClipActorComponent
  | ProceduralComponent
  | VideoLayerComponent
  | ImageLayerComponent
  | ModelComponent
  | ActorComponent
  | EffectComponent;

export type ComponentKind = SceneComponent["kind"];

export type CameraEase = "linear" | "inOut" | "out" | "smooth";

/** Digital framing of the whole picture (zoom into the wall). x, y: centre of the view, 0..1 of the canvas. */
export interface Framing {
  zoom: number;
  x: number;
  y: number;
}

export interface CameraPose {
  position: Vec3;
  target: Vec3;
  /** Horizontal field of view in degrees (works for any wall aspect). */
  hfov: number;
}

export interface CameraShot {
  id: string;
  name: string;
  pose: CameraPose;
  duration: number;
  ease: CameraEase;
  /** When set, the camera keeps following this actor (target and an offset position) after the move. */
  followActorId: string | null;
  followOffset: Vec3;
}

export type TransitionKind = "cut" | "crossfade" | "fadeblack" | "dissolve" | "video" | "travel" | "wipe" | "burn";

export interface TransitionSpec {
  kind: TransitionKind;
  duration: number;
  videoAssetId: string | null;
  audioAssetId: string | null;
  /** For travel: how far the virtual camera flies (metres). */
  travelDistance: number;
  /** For wipe: where the new picture comes from. */
  direction?: "left" | "right" | "up" | "down";
  /** For wipe/burn: edge softness (0..1). */
  softness?: number;
  /** For video: seconds it fades into the scene at its end. Unset or 0: a cut. */
  fadeOut?: number;
}

export type CueAction =
  | { type: "lion"; actorId: string; action: LionAction; delay: number }
  | { type: "lion.moveTo"; actorId: string; marker: string; gait: "walk" | "run"; delay: number }
  | { type: "lion.place"; actorId: string; marker: string; heading: number; delay: number }
  | { type: "actor.visible"; actorId: string; visible: boolean; delay: number }
  | { type: "effect"; effectId: string; op: "start" | "stop" | "toggle" | "trigger"; delay: number }
  | { type: "background"; backgroundId: string; delay: number }
  | { type: "layer"; layerId: string; op: "show" | "hide" | "toggle" | "restart"; delay: number }
  | { type: "camera"; shotId: string; delay: number }
  | { type: "timeOfDay"; value: number; duration: number; delay: number }
  | { type: "takeScene"; sceneId: string; transition: TransitionSpec | null; delay: number }
  /** Play a clip on a video actor (queued to the next matching cut point); clipId null clears the actor. */
  | { type: "clip"; actorId: string; clipId: string | null; delay: number }
  /** Fade the whole wall to black (lights out) or back. Acts on the live output. */
  | { type: "blackout"; on: boolean; fade: number; delay: number }
  /** Freeze / unfreeze every moving thing in the scene. */
  | { type: "clock"; op: "pause" | "resume" | "toggle"; delay: number }
  /** Play a sound once (on the audio host). */
  | {
      type: "sound";
      assetId: string | null;
      volume: number;
      delay: number;
      /**
       * Keep playing when the story carries on into another scene (the next scene in the running order, or one
       * this scene's cues take). A retake or a jump fades it out. Default: the sound fades out when the scene changes.
       * A later scene's sound action for the same file, while it is still playing, does not restart it: the sound
       * carries on where it is and glides to the new volume (and level changes) over that action's fadeIn, or 2 s.
       */
      keepPlaying?: boolean;
      /** Start again from the top when it ends, until it is faded out (a music bed under a scene of any length). */
      loop?: boolean;
      /** Seconds to fade this sound in from silence (absent/0 = starts at full level). */
      fadeIn?: number;
      /** Seconds cut off the top of the file: it starts that far in (a loop goes back to there). Absent/0 = from the top. */
      trimStart?: number;
      /** Seconds it fades out over before its file ends (absent/0 = plays to the last sample). */
      fadeOut?: number;
      /** Level changes as it plays (a duck under a voice), timed from its start; they go with it into the next scene. */
      levels?: SoundLevel[];
      /** When this sound starts, fade other audio out (null/absent = leave it). See AudioFadeOut. */
      fadeOthers?: AudioFadeOut | null;
      /** Surround speakers it plays on (absent/empty = the main output). See SpeakerId. */
      speakers?: SpeakerId[];
      /** Moves to other speakers as it plays (a crowd that walks from back right to back left), timed from its start. See SoundPan. */
      pans?: SoundPan[];
    }
  /**
   * Move a sound that is playing to other speakers, gliding over `fade` seconds (the crowd arrives: from the
   * back speakers into the main output). It carries on where it is, at its level; nothing restarts. A sound
   * that is not playing is left alone.
   */
  | { type: "sound.move"; assetId: string | null; speakers: SpeakerId[]; fade: number; delay: number }
  /**
   * Fade audio out at this moment: cue sounds and video sound named by mixer key (`sound:<assetId>`,
   * a component id), or "all". Where a music bed stops (the Build timeline drags it).
   */
  | { type: "audio.fade"; which: "all" | string[]; fade: number; delay: number }
  /** Send MIDI / OSC to a console or another machine. */
  | { type: "send"; message: IoMessage; delay: number }
  /** Show timers are global (the Timers tab); a cue can start, pause or reset one. */
  | { type: "timer"; timerId: string; op: TimerOp; delay: number }
  /** Play a front-of-house announcement (the Announcements tab). */
  | { type: "announce"; announcementId: string; delay: number }
  /** Drive a names component: reveal the next name, burn the tree, bloom it… */
  | { type: "names"; layerId: string; op: "next" | "prev" | "reset" | "all" | "set" | "burn" | "restore" | "bloom"; value: number; duration: number; delay: number }
  /** Draw / reset a map route. */
  | { type: "route"; layerId: string; op: "play" | "reset" | "complete"; delay: number }
  /** Ramp a video's playback speed (time-lapse stings, the rewind, the run). */
  | { type: "media.speed"; layerId: string; rate: number; duration: number; delay: number }
  /** Hold to move, from a cue: walk the drive layer to `to` (share of its distance, 0 = where it stands, 1 = the end) at its own speed, then stop. */
  | { type: "drive"; layerId: string; to: number; delay: number }
  /** Glide the picture's framing (zoom / reposition), e.g. a slow push-in on a video plate. */
  | { type: "framing"; zoom: number; x: number; y: number; duration: number; delay: number }
  /** Change one live parameter of an effect (stars turn red, snow gets heavier…). */
  | { type: "effect.param"; effectId: string; key: string; value: number | string | boolean; delay: number }
  /**
   * The LiveStage Bridge projector (behind the set): "image" puts an image or video asset up (a video plays once and
   * holds its last frame, or loops with `loop`), "black" fades it to black, "scene" goes back to the scene's own
   * bridge picture. `fade` in seconds. Scene state (SceneRuntime.bridge), so a
   * seek or reload keeps it; the bridge link (engine/bridge.ts) follows the live run. See docs/BRIDGE.md.
   */
  | { type: "bridge"; op: "image" | "black" | "scene"; assetId: string | null; fade: number; loop?: boolean; delay: number };

export type CueActionType = CueAction["type"];

/**
 * What makes a cue fire. GO always works too (it fires the next cue early); the other modes
 * also fire it on their own. "video" cues are fired by time markers on a clip or video whose
 * `cueId` points at the cue.
 */
export type CueFire = { mode: "go" } | { mode: "time"; /** scene seconds after TAKE */ at: number } | { mode: "follow"; /** seconds after the previous cue fires */ after: number } | { mode: "video" };

export interface Cue {
  id: string;
  name: string;
  notes: string;
  actions: CueAction[];
  /** Absent = on GO. */
  fire?: CueFire;
  /**
   * GO cues: planned seconds from the cue before to this GO, for Build and music recall.
   * Overrides rehearsal timing. GO still fires only when pressed.
   */
  hold?: number;
  /**
   * Big badge in the cue lists, overriding the one read from the actions (core/cueKind.ts): lights / mics / signal
   * for a cue that only sends to StageLight, StageMics or MIDI / OSC, sound, note, warning; "none" hides it.
   * Absent = automatic.
   */
  badge?: CueBadge;
}

export type CueBadge = "lights" | "mics" | "signal" | "sound" | "note" | "warning" | "none";

/** A coloured, collapsible run of scenes in the scene list (e.g. the Prologue's places). */
export interface SceneGroup {
  id: string;
  name: string;
  color: GroupColor;
  collapsed?: boolean;
  /** GO after a scene's last cue takes the next scene of the group, so the group plays as one sequence. */
  flow: boolean;
}

export type GroupColor = "amber" | "red" | "orange" | "green" | "teal" | "blue" | "violet" | "pink" | "gray";

export interface Scene {
  id: string;
  /** Running-order number (1..n over the whole show); what MSC and /sls/take address. */
  number: number;
  /** Group this scene belongs to; grouped scenes sit next to each other in `Project.scenes`. */
  groupId?: string | null;
  /**
   * Skipped in the show (like a hidden slide): GO, take-next, a group's flow, the show run and any take-scene
   * action aimed at it go on to the next scene that is not skipped. It can still be taken by hand.
   */
  skip?: boolean;
  /**
   * Pre-show (a black or holding scene taken before the show starts): at the very top of the running
   * order, outside any group, it is numbered 0 and the scenes after it keep their codes.
   */
  preshow?: boolean;
  name: string;
  notes: string;
  /** Planned duration in seconds (informational). */
  duration: number | null;
  environment: EnvironmentPreset;
  components: SceneComponent[];
  cameraShots: CameraShot[];
  defaultShotId: string | null;
  markers: Record<string, Vec2>;
  cues: Cue[];
  transition: TransitionSpec;
  /**
   * Taking this scene fades out the cue sounds still playing from earlier scenes, music marked "keep playing"
   * included. Off (default): that music carries on into this scene.
   */
  stopCarriedSounds?: boolean;
  /** Opt in to music recall on a jump into or within this scene. The show master can disable it. */
  chaseMusic?: boolean;
  thumbnail: string | null;
  look?: LookSettings;
  /** Subtle hand-held drift of the virtual camera (and 2.5D parallax on plates). */
  cameraMotion?: CameraMotion;
  /** Lighting for 3D objects composited over a flat plate (environment "none"). */
  plateLight?: PlateLight;
  /** Starting framing (zoom + position) the scene goes live with. Set from the preview monitor. */
  framing?: Framing;
  /**
   * The picture the LiveStage Bridge projector (behind the set) shows while this scene is up: an image asset
   * (a night sky) or a video (looped), or unset / null for black. Cue actions of type "bridge" change it during the scene.
   */
  bridgeImage?: string | null;
}

export interface CameraMotion {
  /** 0 = locked off, 1 = noticeable hand-held. */
  sway: number;
  /** Cycles per second of the slowest drift. */
  speed: number;
}

export interface PlateLight {
  /** Key light direction: azimuth (degrees, 0 = from the audience, 90 = from the right) and elevation. */
  azimuth: number;
  elevation: number;
  color: string;
  intensity: number;
  ambient: string;
  ambientIntensity: number;
  /** Contact shadow strength on the invisible ground. */
  shadow: number;
}

export interface EffectPreset {
  id: string;
  name: string;
  effect: EffectType;
  params: EffectParams;
}

export interface Project {
  version: 1;
  name: string;
  scenes: Scene[];
  assets: Asset[];
  effectPresets: EffectPreset[];
  output: OutputSettings;
  /** Built-in demo content already merged into this show file (so deletions stick). */
  demoAdditions?: string[];
  /** MIDI / OSC integration (lighting console, sound). */
  io?: IoSettings;
  /** Scene groups, in no particular order (their scenes' order sets the running order). */
  groups?: SceneGroup[];
  /** Show timers (pre-show, intermission …), run from the Timers tab or by cues. */
  timers?: ShowTimer[];
  /** Front-of-house announcements ("the show will begin in 5 minutes"). */
  announcements?: Announcement[];
  /**
   * Sound levels: the live mixer's trims, saved with the show so the balance set in rehearsal comes back on
   * show day and travels with packages and cloud sync (same keys and values as ProgramState.mix, which
   * follows it). Untouched sources are left out.
   */
  mix?: Record<string, number>;
  /**
   * Master for scenes with chaseMusic enabled (absent = on): when the operator fires a cue out of order or takes a scene out of
   * running order, the music that would be playing there had the show run in sequence starts at the second
   * it would have reached, with a short fade-in (core/musicPlan.ts).
   */
  chaseMusic?: boolean;
  /**
   * Learned cue timings for the music chase: scene id → cue id → seconds after the scene's TAKE that the cue
   * fired the last time the scene ran in sequence on the wall (GO and video-marker cues, which have no time
   * of their own). "@end" = when the next scene was taken, for a scene that ends without a takeScene cue.
   */
  cueTimings?: Record<string, Record<string, number>>;
  /** Where this copy of the show came from, so a show package or sync can tell local edits from incoming ones. */
  lineage?: ShowLineage;
  /**
   * Photos of the room the wall stands in (one per lighting state: house lights, warm, night...), for the Room
   * view: a scene or an image is drawn onto the photo's LED wall to see how it looks to the audience. Show data,
   * so a show's own photos (with its sets) travel with it and never with the app.
   */
  roomViews?: RoomView[];
}

/** A photo of the room with the LED wall's corners marked on it (ui/room/RoomMode.tsx). */
export interface RoomView {
  id: string;
  name: string;
  /** An image asset: the photo. */
  assetId: string;
  /** The wall's corners on the photo, top-left, top-right, bottom-right, bottom-left, as fractions of its width and height. */
  wall: [number, number][];
}

/**
 * Version history between machines (see docs/SHOW_PACKAGE.md). Every package or cloud push is a version with
 * a unique id and the ids it descends from. Each machine keeps the content hashes of the versions it sent or
 * took in; taking a version in compares against the newest version both sides share (the merge base), so only
 * what was changed on both sides is asked about.
 */
export interface ShowLineage {
  /** The same show on every machine. */
  showId: string;
  /** Number of the last version this machine sent out (package export or cloud push). */
  sent?: number;
  /** Last version this machine took in. */
  received?: { version: number; id?: string; at: number; via: "package" | "cloud"; from: string };
  /** Ids of the versions this show's content descends from, oldest first. */
  history?: string[];
  /** Version id → unit key ("scene:<id>", "order", "output" …) → content hash, for versions sent or taken in here. */
  bases?: Record<string, Record<string, string>>;
}

export type TimerOp = "start" | "pause" | "reset" | "restart";

export interface ShowTimer {
  id: string;
  name: string;
  /** Seconds it counts down from. */
  duration: number;
  /** Announcement played when it reaches 0:00 (null = none). */
  endAnnouncementId: string | null;
}

export interface Announcement {
  id: string;
  name: string;
  /** An audio asset. */
  assetId: string | null;
  volume: number;
  /** Kept at the top of the Announce tab. */
  pinned?: boolean;
  /** Shown in red (for "technical difficulties" and other emergencies). */
  urgent?: boolean;
  /** Surround speakers it plays on (absent/empty = the main output). */
  speakers?: SpeakerId[];
}

/** A timer's live state: counting toward `endsAt` (wall ms), or paused with `remaining` seconds. */
export interface TimerRun {
  running: boolean;
  endsAt: number;
  remaining: number;
}

// ---------------------------------------------------------------- show control I/O


export type IoMessage =
  | { type: "midi.note"; channel: number; note: number; velocity: number; /** ms until note-off; 0 = note-on only */ hold: number }
  | { type: "midi.cc"; channel: number; cc: number; value: number }
  | { type: "midi.pc"; channel: number; program: number }
  /** MIDI Show Control (what lighting consoles listen for). */
  | { type: "msc"; deviceId: number; command: "go" | "stop" | "resume"; cue: string; list: string }
  | { type: "osc"; target: string | null; address: string; args: (number | string)[] }
  /**
   * A Hog 4 playback command, sent over OSC to the console target. With `item` set, kind and
   * number come from the lighting library at send time (so renumbering a list updates every cue);
   * kind/number here are the fallback and what a custom command uses.
   */
  | { type: "hog"; op: HogOp; item: string | null; kind: HogKind; number: string; /** GO only, cuelists only; "" = next cue */ cue: string; /** GO only: push this master's fader to full first, so a list parked on a lowered fader still shows ("" or missing = leave faders alone) */ master?: string }
  | SoundAppMessage
  /** A command to StageLight, the lighting desk (OSC, settings under io.stagelight; see core/stageLight.ts). */
  | StageLightMessage;

/**
 * A command to StageMics (OSC, settings under io.sound; see shared/soundProtocol.ts).
 * sceneId null = the LiveStage scene the cue or marker belongs to. `who` = mic number or character name.
 */
export type SoundAppMessage =
  /**
   * sceneId: a StageMics scene id from its catalog, a LiveStage scene id (StageMics maps it through its aliases) or null. label = names as picked.
   * always (sceneActivate only): activate even when io.sound.activateOnScene is off (music scenes whose mic cues follow the track).
   */
  | { type: "sound"; op: "sceneSelect" | "sceneActivate"; sceneId: string | null; label?: string; always?: boolean }
  /**
   * Apply exactly one cue of the scene in StageMics: `cueId` from its catalog when picked there (stays right
   * when StageMics adds or moves cues; StageMics 2+), else `cue` (1-based). `cue` is kept as the fallback.
   */
  | { type: "sound"; op: "cueGo"; sceneId: string | null; cue: number; cueId?: string; label?: string }
  | { type: "sound"; op: "sceneEnd" | "cueNext" | "restore" | "panic" }
  | { type: "sound"; op: "mic"; who: string; live: boolean }
  /** Voice effect preset on a mic ("none" clears it). */
  | { type: "sound"; op: "fx"; who: string; preset: string; amount?: SoundFxAmount };
export type SoundAppOp = SoundAppMessage["op"];

/** What StageMics has, read with /sound/catalog (protocol 2). */
export interface SoundCatalog {
  /** StageMics' show revision; its hello carries the current one. */
  revision: number;
  /** host:port it was read from. */
  from?: string;
  /** Running order. aliases = the LiveStage scene ids this StageMics scene stands for. */
  scenes: { id: string; code: string; name: string; aliases: string[]; cues: { number: number; id: string; label: string }[] }[];
}

export type HogKind = "cuelist" | "scene" | "macro";
export type HogOp = "go" | "release" | "halt" | "resume";

/** A named lighting item on the Hog 4, so cues read "Rain lights" instead of "515". */
export interface HogItem {
  id: string;
  name: string;
  kind: HogKind;
  number: string;
}

export type IoMatch =
  | { type: "midi.note"; channel: number | null; note: number }
  | { type: "midi.cc"; channel: number | null; cc: number; value: number | null }
  | { type: "midi.pc"; channel: number | null; program: number }
  | { type: "msc"; cue: string | null; list: string | null }
  | { type: "osc"; address: string; arg: number | string | null };

/** What an incoming trigger does to the show. */
export type IoAction =
  | { type: "go" }
  | { type: "back" }
  | { type: "take"; sceneId: string }
  | { type: "takeNext" }
  /** TAKE the scene in preview (the selected one), like the Take live button. */
  | { type: "takeSelected" }
  | { type: "fireCue"; sceneId: string; index: number }
  | { type: "blackout"; on: boolean | "toggle" }
  | { type: "standby"; on: boolean | "toggle" }
  | { type: "freeze"; op: "pause" | "resume" | "toggle" }
  | { type: "select"; sceneId: string }
  | { type: "selectNext" }
  | { type: "selectPrev" };

export interface IoTrigger {
  id: string;
  name: string;
  enabled: boolean;
  match: IoMatch;
  action: IoAction;
}

export interface OscTarget {
  id: string;
  name: string;
  host: string;
  port: number;
}

export interface IoSettings {
  midi: {
    enabled: boolean;
    input: string | null;
    output: string | null;
    /** MSC device id this show answers to (0–111, 127 = all). */
    mscDeviceId: number;
    /**
     * Follow MSC GO automatically: cue "12" takes scene 12, cue "12.3" fires cue 3 of scene 12
     * (taking the scene first if needed).
     */
    mscAuto: boolean;
  };
  osc: {
    enabled: boolean;
    listenPort: number;
    targets: OscTarget[];
    /** Send /sls/scene and /sls/cue to this target on every TAKE and GO. */
    notifyTarget: string | null;
    notify: boolean;
  };
  triggers: IoTrigger[];
  /** Named Hog cuelists / scenes / macros that cues pick from. */
  hogItems: HogItem[];
  /** StageMics (mics, voice effects, desk owner), driven over OSC. */
  sound: {
    /** Send to StageMics (this computer only: never taken from another machine's show file). */
    enabled: boolean;
    host: string;
    /** Its OSC port (1451). */
    port: number;
    /** StageMics' scenes and cues as last read from it (protocol 2), so cues can be picked while it is off. */
    catalog?: SoundCatalog | null;
    /**
     * Activate mics on scene change (default on). Off: an "Activate scene" message goes out as "Select scene"
     * (StageMics switches to the scene without applying its first cue; the operator activates it there when
     * the actors are on stage). Messages marked `always` (music scenes) still activate.
     */
    activateOnScene?: boolean;
  };
  /** StageLight, the lighting desk, driven over OSC. */
  stagelight: StageLightSettings;
  /** LiveStage Bridge, the projector behind the set (HTTP, docs/BRIDGE.md). This computer only. */
  bridge?: BridgeSettings;
}

export interface BridgeSettings {
  /** Drive the bridge (this computer only: never taken from another machine's show file). */
  enabled: boolean;
  host: string;
  /** Its HTTP port (1465). */
  port: number;
}

// ---------------------------------------------------------------- runtime

/** A value animated between two states, evaluated from a shared clock. */
export interface Tween {
  from: number;
  to: number;
  /** Scene time (ms) the tween started. */
  at: number;
  dur: number;
}

export interface LayerRuntime {
  visible: boolean;
  changedAt: number;
  /** Scene time media playback (re)started. */
  startAt: number;
}

/** Linear playback-speed ramp; media time is its integral so a ramp never jumps. */
export interface SpeedRamp {
  from: number;
  to: number;
  /** Scene time ms the ramp started and the media-elapsed seconds at that moment. */
  at: number;
  dur: number;
  elapsedAt: number;
}

export interface NamesRuntime {
  /** Names revealed so far; the last one blooms from `shownAt`. */
  shown: number;
  shownAt: number;
  /** 0 = whole, 1 = burned to the stump. */
  burn: Tween;
  /** 0 = gold branches, 1 = full blossom (Scene 16). */
  bloom: Tween;
}

export interface RouteRuntime {
  progress: Tween;
}

/**
 * A surround speaker. Which sound card and channel each one is lives on this computer (Settings → Audio,
 * engine/speakers.ts), not in the show file. A sound sent to both of a pair (left + right, back1 + back2)
 * plays its left channel on the first and its right channel on the second; sent to one alone it plays in mono.
 */
export type SpeakerId = "left" | "right" | "back1" | "back2";

export interface SoundEvent {
  id: string;
  /** Empty for a fade alone (the audio.fade action): nothing starts, `fadeOthers` fades what it names. */
  assetId: string;
  at: number;
  volume: number;
  /** Carries on when another scene is taken (see the sound action). */
  keepPlaying?: boolean;
  /** Loops until faded out (see the sound action). */
  loop?: boolean;
  /** Seconds it fades in over (see the sound action). */
  fadeIn?: number;
  /** Seconds into the file it starts from (see the sound action): at time t it is at (t - at) / 1000 + trimStart. */
  trimStart?: number;
  /** Seconds it fades out over before its file ends (see the sound action). */
  fadeOut?: number;
  /** Level changes as it plays (see the sound action). */
  levels?: SoundLevel[];
  /** Other audio this sound fades out as it starts (see the sound action). */
  fadeOthers?: AudioFadeOut;
  /** Pending fade inherited across a carry or speaker move. Scene milliseconds, duration in seconds. */
  scheduledStop?: { from: number; seconds: number };
  /** Surround speakers it plays on (see the sound action); absent = the main output. */
  speakers?: SpeakerId[];
  /** Moves to other speakers as it plays, timed from `at` (its file's start). See SoundPan. */
  pans?: SoundPan[];
  /**
   * Started part-way through by the music chase or carried in from an earlier scene: it starts where the clock
   * says it is (however late) with a short fade-in, instead of from the top. `at` is when its file began, so it
   * may be long before now (or before the run). An event with no assetId only fades others (a chase's stop).
   */
  chase?: boolean;
  /**
   * A sound action for a file already playing (carried in from an earlier scene or chased in): it does not start
   * again but carries that sound on (`from`, the event it continues) at the same place in the file, gliding over
   * `fade` seconds from the level it was at to this event's volume and levels. `at` here is still when the file
   * began (as in `from`); `glide.at` is when the action fired (same clock). See core/music.ts glideSound.
   * `move`: only its speakers change (the sound.move action, core/music.ts moveSound); its level is left as it is.
   */
  glide?: { from: string; at: number; fade: number; move?: boolean };
}

/**
 * A sound's level changing as it plays: `at` seconds after it starts it glides over `fade` seconds to `level`
 * (a share of its volume: 0.6 = 40% down) and stays there until the next change.
 */
export interface SoundLevel {
  at: number;
  level: number;
  fade?: number;
}

/**
 * A sound moving to other speakers as it plays: `at` seconds after it starts it crossfades over `fade` seconds
 * from where it is to `speakers` (empty = the main output) and stays there until the next move.
 */
export interface SoundPan {
  at: number;
  speakers: SpeakerId[];
  fade?: number;
}

/**
 * A sound cue that clears the air as it starts: `which` = "all" fades every other cue sound and the
 * sound of every video on the wall; a list names mixer keys (`sound:<assetId>` for a cue sound, a
 * component id for a video's sound). `fade` is in seconds; `delay` holds them that many seconds
 * before the fade starts (a crossfade: the new sound fades in while the old one holds, then goes).
 */
export interface AudioFadeOut {
  which: "all" | string[];
  fade: number;
  delay?: number;
}

export interface EffectRuntime {
  active: boolean;
  changedAt: number;
  params: EffectParams;
}

export interface LightningStrike {
  id: string;
  at: number;
  seed: number;
  brightness: number;
  duration: number;
  /** Horizontal position of the bolt, 0..1 across the canvas. */
  x: number;
  thunder: boolean;
  thunderDelay: number;
}

export interface CameraRuntime {
  from: CameraPose;
  to: CameraPose;
  at: number;
  dur: number;
  ease: CameraEase;
  /** Velocity at the start of the move (units/s); lets a new move continue smoothly out of the old one. */
  fromVel?: CameraPose;
  /** Keep tracking this actor after the move. */
  follow?: { actorId: string; offset: Vec3 } | null;
}

/**
 * Playback state of one scene instance. Times are "scene time" in ms,
 * measured from the scene clock so a paused scene freezes everything.
 */
export interface SceneRuntime {
  key: string;
  scene: Scene;
  /**
   * Scene clock. `reached` is the furthest scene time (ms) this run had played before its last
   * seek: markers and timed cues up to it count as passed, so scrubbing back and replaying, or
   * jumping forward over them, never fires them (see docs/VIDEO_TRANSPORT.md).
   */
  clock: { base: number; pausedAt: number | null; reached?: number };
  background: { current: string | null; previous: string | null; changedAt: number; dur: number };
  env: { timeOfDay: Tween; storm: Tween };
  layers: Record<string, LayerRuntime>;
  effects: Record<string, EffectRuntime>;
  strikes: LightningStrike[];
  camera: CameraRuntime;
  cuePointer: number;
  /** Cues already fired in this run of the scene (GO, scene time, follow or a video marker). */
  fired?: string[];
  /**
   * Scene time (ms) each cue last fired in this run, kept when a seek un-fires it: a scrub back and
   * forth replays the run as it happened (see seekScene in engine/operator.ts).
   */
  firedAt?: Record<string, number>;
  /** Wall ms of the last seek that rebuilt this run's state (seekScene): audio hosts resync their sounds to it. */
  rebuiltAt?: number;
  /** This rebuild explicitly retained the playing nodes at their current offset. */
  preserveAudio?: boolean;
  /** Video actors: the clips scheduled so far (scene time ms). */
  clipActors: Record<string, ClipActorRuntime>;
  /** One-shot effect events (shake, projectile): scene time they fired. */
  triggers?: { id: string; effectId: string; at: number }[];
  names?: Record<string, NamesRuntime>;
  routes?: Record<string, RouteRuntime>;
  /** Playback speed ramps by media component id. */
  speed?: Record<string, SpeedRamp>;
  /** One-shot sounds (scene time). */
  sounds?: SoundEvent[];
  /** Sound seed for reconstructing the run, including rebased audio kept on a cue rewind. */
  initialSounds?: SoundEvent[];
  /** A subsequent scrub must not restore dialogue or sounds omitted on a cue jump. */
  audioJump?: { cueId: string; beds: boolean };
  /** A jump or scrub makes the rest of this run unsuitable for learning GO times, including after reload. */
  jumped?: boolean;
  framing?: { from: Framing; to: Framing; at: number; dur: number };
  /** Hold-to-move layers (by the id of the layer the keys move): where each was at `at` and how fast it goes since. */
  drives?: Record<string, DriveRuntime>;
  /** Operator speed for hold-to-move (1 = the layer's own speed); ↑ / ↓ change it. */
  driveRate?: number;
  /** The last bridge cue action of this run (scene time ms); absent = the scene's own bridge image. */
  bridge?: { op: "image" | "black" | "scene"; assetId: string | null; at: number; fade: number; loop?: boolean };
}

/** A hold-to-move layer since its last change: `off` (wall widths travelled from its start) and `trav` (distance walked, both ways) at scene time `at`, moving at `v` × its speed since. */
export interface DriveRuntime {
  at: number;
  off: number;
  trav: number;
  v: number;
  /** Stop when `off` reaches this (a cue's walk to a point); absent = go until the key is let go or the end. */
  to?: number;
}

export interface ClipSegment {
  clipId: string;
  at: number;
  /** Clip seconds already passed or jumped over by a scrub (clip.seek): markers up to here do not fire. */
  skip?: number;
}

export interface ClipActorRuntime {
  segments: ClipSegment[];
}

export interface ActorState {
  pos: Vec2;
  heading: number;
  action: LionAction;
  actionAt: number;
  prevAction: LionAction;
  prevActionAt: number;
  /** Monotonic stride counter; drives the gait cycle so feet do not slide. */
  gaitPhase: number;
  speed: number;
  visible: boolean;
  visibleChangedAt: number;
  /** Continuous locomotion requested by keys 2/3 (forward along heading). */
  cruise: "walk" | "run" | null;
  target: Vec2 | null;
  targetGait: "walk" | "run";
}

export type ActorPoses = Record<string, ActorState>;

export interface ProgramTransition {
  spec: TransitionSpec;
  /** Wall-clock ms. */
  startedAt: number;
  from: SceneRuntime | null;
  fromPoses: ActorPoses;
  fromStandby: boolean;
}

export interface ProgramState {
  runtime: SceneRuntime | null;
  standby: boolean;
  standbyChangedAt: number;
  transition: ProgramTransition | null;
  /** Bumped on each TAKE so views can remount cleanly. */
  takeCount: number;
  /**
   * This TAKE carries the story on from the scene before it (the next scene in the running order, or one
   * the live scene's own cue took): music marked "keep playing" plays on. Any other TAKE (a retake, a jump
   * back or ahead while rehearsing) fades that music out, so the scene's own cue starts it from the top.
   */
  continues?: boolean;
  /** Lights-out: the whole wall fades to black (wall-clock ms of the change). */
  blackout?: { on: boolean; at: number; fade: number };
  /** Show timers by id (kept here so the wall shows them and they survive a reload). */
  timers?: Record<string, TimerRun>;
  /** A show timer put on screen over everything (the label travels with it for the output window). */
  timerOverlay?: { timerId: string; label: string } | null;
  /** The announcement playing (or last played); `stoppedAt` set when it was stopped early. */
  announce?: { key: string; id: string; assetId: string; volume: number; at: number; stoppedAt?: number; speakers?: SpeakerId[] };
  /**
   * Live mixer: the operator's volume trim per audio source, multiplied into the designed volume
   * (1 = as designed, 0 = silent). Keys: `sound:<assetId>` for cue sounds, a component id for the sound
   * of a video layer, video background or video actor. A key alone is the show-wide level; `<sceneId>/<key>`
   * is that source's level while that scene is live, and wins over the show-wide one there (`mixLevel`,
   * store/show.ts). Surround speakers (`speaker:<id>`) are show-wide only. It survives takes and reloads. A copy
   * of the show file's `Project.mix`, kept in step with it by the operator window (`engine/operator.ts`).
   */
  mix?: Record<string, number>;
}
