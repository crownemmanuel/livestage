import { useEffect, useMemo, useRef, useState } from "react";
import { useFrame } from "@react-three/fiber";
import * as THREE from "three";
import { clamp, easeOut, lerp, smootherstep } from "@/core/clock";
import { playableUrl } from "@/core/platform";
import { hash2 } from "@/core/noise";
import { mediaElapsed, mediaRate, videoAudioFade } from "@/core/runtime";
import { driverOf, layerDrive } from "@/core/drive";
import { mixLevel } from "@/store/show";
import type { BackgroundComponent, EntranceKind, ImageLayerComponent, KenBurns, MediaSettings, VideoLayerComponent } from "@/core/types";
import { setPlatePicture, useStage } from "../frame";
import { applyBlend, applyMediaSettings, makeMediaMaterial, missingTexture, setMap } from "./mediaMaterial";
import { isPackedTexture, mediaTime, syncVideo, useVideo, videoAlpha, videoDuration, videoHasPicture, type SyncWant, type VideoHandle, type VideoLike } from "./video";

export function useImageTexture(url: string | null) {
  const [tex, setTex] = useState<THREE.Texture | null>(null);
  useEffect(() => {
    if (!url) return setTex(null);
    let alive = true;
    new THREE.TextureLoader().load(
      url,
      (t) => {
        t.colorSpace = THREE.SRGBColorSpace;
        t.anisotropy = 8;
        const ready = () => {
          if (alive) setTex(t);
          else t.dispose();
        };
        // A loaded image is still compressed: the browser decodes it when it is first drawn, on the main
        // thread, in the middle of a frame (a wall-size plate is tens of milliseconds). Ask for the
        // decode now, off the main thread, and hand the texture over once it is done.
        const img = t.image as HTMLImageElement | undefined;
        if (img && typeof img.decode === "function") img.decode().then(ready, ready);
        else ready();
      },
      undefined,
      (e) => console.warn("image failed", url, e),
    );
    return () => {
      alive = false;
    };
  }, [url]);
  useEffect(() => () => tex?.dispose(), [tex]);
  return tex;
}

function texAspect(tex: THREE.Texture | null, video: VideoLike | null) {
  // An alpha-packed file is twice as tall as the picture it shows.
  if (video && video.videoWidth) return (video.videoWidth / video.videoHeight) * (isPackedTexture(tex) ? 2 : 1);
  const img = tex?.image as { width?: number; height?: number } | undefined;
  return img?.width && img.height ? img.width / img.height : 16 / 9;
}

/**
 * Entrance/exit animation factor and offsets. Anything unknown (a text-only name like "burn" or "rise") fades.
 * `off` = how far (canvas widths) the layer must travel to clear the left / right edge, for off-left / off-right.
 */
function entrance(kind: EntranceKind, k: number, off = { left: 1, right: 1 }) {
  const e = easeOut(k);
  switch (kind) {
    case "none":
      return { opacity: k >= 1 ? 1 : k > 0 ? 1 : 0, dx: 0, dy: 0, scale: 1 };
    default:
    case "fade":
      return { opacity: k, dx: 0, dy: 0, scale: 1 };
    case "slide-left":
      return { opacity: Math.min(1, k * 3), dx: (1 - e) * 0.35, dy: 0, scale: 1 };
    case "slide-right":
      return { opacity: Math.min(1, k * 3), dx: -(1 - e) * 0.35, dy: 0, scale: 1 };
    case "slide-up":
      return { opacity: Math.min(1, k * 3), dx: 0, dy: (1 - e) * 0.25, scale: 1 };
    case "scale":
      return { opacity: k, dx: 0, dy: 0, scale: 0.6 + 0.4 * e };
    // A set piece moving on or off the wall: full opacity the whole way, gone only once it is past the edge.
    case "off-left":
      return { opacity: k > 0 ? 1 : 0, dx: -(1 - smootherstep(k)) * off.left, dy: 0, scale: 1 };
    case "off-right":
      return { opacity: k > 0 ? 1 : 0, dx: (1 - smootherstep(k)) * off.right, dy: 0, scale: 1 };
  }
}

/** Ken Burns state at `elapsed` seconds: pan (canvas fractions) and scale. */
export function kenBurnsAt(kb: KenBurns | undefined, elapsed: number) {
  if (!kb?.enabled) return { x: 0, y: 0, scale: 1 };
  let k = kb.duration > 0 ? elapsed / kb.duration : 1;
  if (kb.loop === "loop") k = k - Math.floor(k);
  else if (kb.loop === "pingpong") {
    const c = k - Math.floor(k / 2) * 2;
    k = c <= 1 ? c : 2 - c;
  } else k = clamp(k, 0, 1);
  k = smootherstep(k);
  return { x: lerp(kb.from.x, kb.to.x, k), y: lerp(kb.from.y, kb.to.y, k), scale: lerp(kb.from.scale, kb.to.scale, k) };
}

type LayerComp = VideoLayerComponent | ImageLayerComponent;

/** Loop period when the element's own loop (whole file) is the wanted loop, so drift is judged on the circle. */
function nativeLoop(m: MediaSettings, video: VideoHandle): number | undefined {
  return m.loop && m.startTime === 0 && m.endTime == null ? videoDuration(video) || undefined : undefined;
}

/** An in/out-point loop's span (s), for the WebCodecs player (a whole-file loop is `nativeLoop`). */
function loopSegment(m: MediaSettings, video: VideoHandle): { from: number; to: number } | undefined {
  if (!m.loop || m.reverse || (m.startTime <= 0 && m.endTime == null)) return undefined;
  const end = m.endTime ?? videoDuration(video);
  return end > m.startTime + 0.05 ? { from: m.startTime, to: end } : undefined;
}

/** A video that is not on screen: silent, paused on `time` (the frame its next showing starts from). */
function parkedAt(time: number, once: boolean): SyncWant {
  return { play: false, time: Math.max(0, time), rate: 1, muted: true, volume: 0, once };
}

interface InstanceState {
  visible: boolean;
  x: number;
  y: number;
  scale: number;
  flip: boolean;
  /** seconds this instance's media has been playing */
  elapsed: number;
}

/** How long a hold-to-move walk cycle and its standing loop take to hand over (ms). */
const DRIVE_SWAP_MS = 200;

/** Deterministic walker instance placement (people crossing the frame). */
function walkerInstance(c: LayerComp, i: number, elapsed: number, out: InstanceState) {
  const w = c.walker;
  const span = Math.abs(w.toX - w.fromX);
  const travel = span / Math.max(0.001, w.speed);
  const cycle = travel + Math.max(w.delayMax, w.delayMin);
  const offset = (i / Math.max(1, w.instances)) * cycle * 0.61 + hash2(w.seed, i) * cycle * 0.3;
  const tl = elapsed + offset;
  const k = Math.floor(tl / cycle);
  const within = tl - k * cycle;
  const start = w.delayMin + hash2(k + w.seed, i * 7.1) * Math.max(0, w.delayMax - w.delayMin);
  if (within < start || within > start + travel) {
    out.visible = false;
    return;
  }
  const f = (within - start) / travel;
  const dir = w.direction;
  const from = dir > 0 ? w.fromX : w.toX;
  const to = dir > 0 ? w.toX : w.fromX;
  out.visible = true;
  out.x = from + (to - from) * f;
  out.y = (c.placement === "world" ? 0 : c.screen.y) + (hash2(k * 3.3 + i, w.seed) - 0.5) * 2 * w.yJitter;
  out.scale = 1 + (hash2(k + i * 13.7, w.seed * 0.3) - 0.5) * 2 * w.scaleJitter;
  out.flip = dir < 0;
  out.elapsed = within - start;
}

interface LayerProps {
  comp: LayerComp;
}

/** A video or image layer in back/front (screen) or world placement, with walkers. */
export function MediaLayer({ comp }: LayerProps) {
  const count = comp.walker.enabled ? Math.max(1, Math.min(12, comp.walker.instances)) : 1;
  return (
    <>
      {Array.from({ length: count }, (_, i) => (
        <MediaInstance key={i} comp={comp} index={i} />
      ))}
    </>
  );
}

function MediaInstance({ comp, index }: { comp: LayerComp; index: number }) {
  const { assets, getRt, frame, canvasW, canvasH, isOutput, audio, role } = useStage();
  const assetId = comp.kind === "video" ? comp.media.assetId : comp.assetId;
  const asset = assetId ? assets.find((a) => a.id === assetId) : undefined;
  const isVideo = comp.kind === "video";
  const video = useVideo(isVideo && asset ? playableUrl(asset) : null, { ...videoAlpha(asset), sound: audio && isVideo && !(comp as VideoLayerComponent).media.muted });
  const image = useImageTexture(!isVideo && asset ? asset.url : null);
  const mat = useMemo(makeMediaMaterial, []);
  const mesh = useMemo(() => {
    const m = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), mat);
    m.frustumCulled = false;
    return m;
  }, [mat]);
  const inst = useMemo<InstanceState>(() => ({ visible: true, x: 0, y: 0, scale: 1, flip: false, elapsed: 0 }), []);

  useEffect(() => {
    applyBlend(mat, comp.blend);
    applyMediaSettings(mat, { crop: comp.crop, chroma: comp.kind === "video" ? comp.chroma : undefined, mask: comp.mask });
    mat.needsUpdate = true;
  }, [mat, comp]);

  useFrame(({ camera }) => {
    const rt = getRt();
    const lr = rt?.layers[comp.id];
    const tex: THREE.Texture | null = video?.texture ?? image ?? (!isOutput && !asset ? missingTexture() : null);
    if (!rt || !lr || !tex) {
      mesh.visible = false;
      if (video) video.video.pause();
      return;
    }
    const t = frame.t;
    const a = comp.anim ?? { enter: "fade", exit: "fade", duration: 0.5 };
    const k = clamp((t - lr.changedAt) / (a.duration * 1000 || 1), 0, 1);
    // off-left / off-right travel exactly far enough for this layer to clear the wall's edge (a little more).
    const half = comp.placement === "world" ? 0 : comp.screen.width / 2;
    const off = { left: comp.screen.x + half + 0.02, right: 1 - comp.screen.x + half + 0.02 };
    const anim = lr.visible ? entrance(a.enter, k, off) : entrance(a.exit, 1 - k, off);
    const presence = anim.opacity;
    const elapsed = (t - lr.startAt) / 1000;

    if (comp.walker.enabled) walkerInstance(comp, index, elapsed, inst);
    else {
      inst.visible = true;
      inst.x = comp.placement === "world" ? comp.world.position[0] : comp.screen.x;
      inst.y = comp.placement === "world" ? 0 : comp.screen.y;
      inst.scale = 1;
      inst.flip = false;
      inst.elapsed = elapsed;
    }
    // Hold to move: carried along by the operator's arrow keys (its own drive or the one it follows).
    const dv = comp.drive && comp.placement !== "world" ? layerDrive(rt, comp, t) : null;
    let driveFade = 1;
    if (dv) {
      if (!comp.drive!.reveal) inst.x += dv.off;
      const showWhen = comp.drive!.show ?? "always";
      if (showWhen !== "always") {
        // The walk cycle and the standing loop hand over in a fifth of a second, at the same place.
        const k = clamp((t - dv.changedAt) / DRIVE_SWAP_MS, 0, 1);
        const on = showWhen === "moving" ? dv.moving : !dv.moving;
        driveFade = on ? k : 1 - k;
      }
    }
    const show = presence * driveFade > 0.001 && inst.visible;
    mesh.visible = show;

    if (video) {
      const m = (comp as VideoLayerComponent).media;
      if (!show) {
        // Hidden (not shown yet, faded out, a walker between crossings): wait on the frame the next
        // showing starts from. Showing a layer restarts it (startAt = the show), so that frame is
        // already decoded when its cue fires. It must not follow the scene clock while hidden: the
        // wanted time moved on every frame, and a paused element chasing it seeks ~25 times a second
        // (each a decode from the last keyframe, and for a cut-out a VideoFrame copy), for a picture
        // nobody sees, in every canvas that has the scene.
        syncVideo(video, parkedAt(mediaTime(m, comp.walker.enabled ? index * 1.37 * m.playbackRate : 0, videoDuration(video)), !m.loop), frame.wall);
      } else {
        // Walkers stagger their playback; a single layer follows the speed ramps; a walk cycle on a drive
        // plays by the distance walked (its feet keep pace with the ground: no skating, still when stopped).
        const walk = dv && comp.drive!.show === "moving" && dv.drive.speed > 0;
        const mediaSec = walk ? (dv.trav / dv.drive.speed) * m.playbackRate : comp.walker.enabled ? (inst.elapsed + index * 1.37) * m.playbackRate : mediaElapsed(rt, comp.id, lr.startAt, t, m.playbackRate);
        const time = mediaTime(m, mediaSec, videoDuration(video));
        const rate = walk ? m.playbackRate * Math.max(0.0625, Math.abs(rt.drives?.[driverOf(rt.scene, comp)!.id]?.v ?? 1)) : comp.walker.enabled ? m.playbackRate : mediaRate(rt, comp.id, t, m.playbackRate);
        syncVideo(video, { play: rt.clock.pausedAt === null && (!walk || dv.moving), time, rate: Math.abs(rate), muted: m.muted || !audio, local: role === "preview", meter: comp.id, volume: m.volume * presence * mixLevel(comp.id) * videoAudioFade(rt, comp.id, t), reverse: m.reverse || rate < 0, loop: nativeLoop(m, video), once: !m.loop, segment: loopSegment(m, video) }, frame.wall);
      }
    }
    if (!show) return;

    setMap(mat, tex);
    let opacity = comp.opacity * presence * driveFade;
    let rot = 0;
    let scale = inst.scale * anim.scale;
    let dy = anim.dy;
    if (comp.kind === "image" && comp.motion.type !== "none") {
      const mt = frame.ts * comp.motion.speed * Math.PI * 2;
      if (comp.motion.type === "float") dy += Math.sin(mt) * comp.motion.amount;
      if (comp.motion.type === "spin") rot += frame.ts * comp.motion.speed * Math.PI * 2;
      if (comp.motion.type === "pulse") {
        scale *= 1 + Math.sin(mt) * comp.motion.amount;
        opacity *= 1 - comp.motion.amount * 0.5 * (1 - Math.sin(mt));
      }
    }
    mat.uniforms.opacity.value = opacity;
    mat.uniforms.grade.value.copy(frame.mediaGrade);
    mat.uniforms.flipX.value = (comp.screen.flipX ? 1 : 0) ^ (inst.flip ? 1 : 0);
    const cw = 1 - comp.crop.left - comp.crop.right;
    const ch = 1 - comp.crop.top - comp.crop.bottom;
    const aspect = (texAspect(tex, video?.video ?? null) * Math.max(0.01, cw)) / Math.max(0.01, ch);

    if (comp.placement === "world") {
      const h = comp.world.height * scale;
      mesh.scale.set(h * aspect, h, 1);
      const [, py, pz] = comp.world.position;
      mesh.position.set(inst.x + anim.dx * 10, py + h / 2 + inst.y + dy * 4, pz);
      if (comp.world.billboard) mesh.rotation.set(0, Math.atan2(camera.position.x - mesh.position.x, camera.position.z - mesh.position.z), 0);
      else mesh.rotation.set(0, comp.world.rotationY, 0);
    } else {
      const wpx = comp.screen.width * canvasW * scale;
      mesh.scale.set(wpx, wpx / aspect, 1);
      if (dv && comp.drive!.reveal) {
        // Uncovered from the left up to the driven layer's centre + lead (in this layer's own u).
        const edge = dv.driverX + dv.off + comp.drive!.reveal.lead;
        mat.uniforms.maskShape.value = 3;
        mat.uniforms.revealX.value = (edge - (inst.x - comp.screen.width / 2)) / Math.max(0.0001, comp.screen.width);
      }
      // Front layers (closest to the audience) drift the most with the camera sway.
      const par = plateParallax(rt) * (comp.placement === "front" ? 1.6 : 0.6);
      mesh.position.set((inst.x + anim.dx - 0.5) * canvasW + frame.swayX * par * canvasW, (0.5 - inst.y - dy) * canvasH - frame.swayY * par * canvasH * 0.5, 0);
      mesh.rotation.set(0, 0, (-comp.screen.rotation * Math.PI) / 180 + rot);
    }
  });

  return <primitive object={mesh} />;
}

/** Parallax amount of the scene's current plate (0 when it has none). */
export function plateParallax(rt: import("@/core/types").SceneRuntime): number {
  const bg = rt.scene.components.find((c) => c.id === rt.background.current);
  return bg?.kind === "background" ? (bg.parallax ?? 0) : 0;
}

/** Ken Burns pan/zoom of the scene's current plate at `t` (ms), so what lies on the plate moves with it. */
export function plateKenBurns(rt: import("@/core/types").SceneRuntime, t: number) {
  const bg = rt.scene.components.find((c) => c.id === rt.background.current);
  if (bg?.kind !== "background") return kenBurnsAt(undefined, 0);
  const startAt = rt.background.changedAt > -1e8 ? rt.background.changedAt : 0;
  return kenBurnsAt(bg.kenBurns, (t - startAt) / 1000);
}

/** Fit a frame of `aspect` into the canvas with the given fit mode and vertical framing. */
export function fitFrame(fit: "cover" | "contain" | "stretch", aspect: number, canvasW: number, canvasH: number, anchorY = 0.5) {
  const canvasAspect = canvasW / canvasH;
  let w = canvasW;
  let h = canvasH;
  if (fit === "cover") {
    if (aspect > canvasAspect) w = canvasH * aspect;
    else h = canvasW / aspect;
  } else if (fit === "contain") {
    if (aspect > canvasAspect) h = canvasW / aspect;
    else w = canvasH * aspect;
  }
  return { w, h, cy: (anchorY - 0.5) * Math.max(0, h - canvasH) };
}

// ---------------------------------------------------------------- media backgrounds

/** Full-frame media background with fit/crop, crossfade on activation, Ken Burns and parallax. */
export function MediaBackground({ comp }: { comp: BackgroundComponent }) {
  const { assets, getRt, frame, canvasW, canvasH, isOutput, audio, role } = useStage();
  const asset = comp.media.assetId ? assets.find((a) => a.id === comp.media.assetId) : undefined;
  const isVideo = asset?.type === "video";
  const video = useVideo(isVideo ? playableUrl(asset) : null, { ...videoAlpha(asset), sound: audio && !comp.media.muted });
  const image = useImageTexture(asset && !isVideo ? asset.url : null);
  const mat = useMemo(makeMediaMaterial, []);
  const mesh = useMemo(() => new THREE.Mesh(new THREE.PlaneGeometry(1, 1), mat), [mat]);
  /** Scene time (ms) this plate last started at while it was the current one. */
  const startRef = useRef(0);
  useEffect(() => {
    applyMediaSettings(mat, { crop: comp.crop });
  }, [mat, comp.crop]);
  useEffect(
    () => () => {
      const rt = getRt();
      if (rt) setPlatePicture(rt.key, comp.id, false);
    },
    [getRt, comp.id],
  );

  useFrame(() => {
    const rt = getRt();
    if (!rt) return;
    const bg = rt.background;
    const isCur = bg.current === comp.id;
    const isPrev = bg.previous === comp.id;
    const k = bg.dur <= 0 ? 1 : clamp((frame.t - bg.changedAt) / bg.dur, 0, 1);
    const presence = isCur ? k : isPrev && k < 1 ? 1 : 0;
    const tex = (video?.texture ?? image) || (!isOutput && !asset ? missingTexture() : null);
    mesh.visible = presence > 0 && !!tex;
    mesh.renderOrder = isCur ? 1 : 0;
    // A new program scene waits for this plate's first frame before it draws (see picturePlates).
    if (role !== "preview") setPlatePicture(rt.key, comp.id, !!video && videoHasPicture(video));
    // The plate fading out keeps the start it had while it was up: the runtime only keeps the current
    // plate's, and falling back to 0 made the outgoing video (and its Ken Burns) jump at the change.
    const startAt = isCur ? (bg.changedAt > -1e8 ? bg.changedAt : 0) : isPrev ? startRef.current : 0;
    if (isCur) startRef.current = startAt;
    if (video) {
      if (presence <= 0) {
        // Not on screen: wait on the frame it comes up from (a plate starts from its top when it is
        // switched to), not on a time that moves with the clock, see MediaInstance.
        syncVideo(video, parkedAt(mediaTime(comp.media, 0, videoDuration(video)), !comp.media.loop), frame.wall);
      } else {
        const mediaSec = mediaElapsed(rt, comp.id, startAt, frame.t, comp.media.playbackRate);
        const rate = mediaRate(rt, comp.id, frame.t, comp.media.playbackRate);
        const time = mediaTime(comp.media, mediaSec, videoDuration(video));
        syncVideo(
          video,
          { play: rt.clock.pausedAt === null, time: Math.max(0, time), rate: Math.abs(rate), muted: comp.media.muted || !audio || !isCur, local: role === "preview", meter: comp.id, volume: comp.media.volume * mixLevel(comp.id) * videoAudioFade(rt, comp.id, frame.t), reverse: comp.media.reverse || rate < 0, loop: nativeLoop(comp.media, video), once: !comp.media.loop, segment: loopSegment(comp.media, video) },
          frame.wall,
        );
      }
    }
    if (!mesh.visible || !tex) return;
    setMap(mat, tex);
    mat.uniforms.opacity.value = comp.opacity * (isCur ? k : 1);
    mat.uniforms.grade.value.copy(frame.mediaGrade).multiplyScalar(Math.pow(Math.max(0, comp.brightness ?? 1), 2.2));
    const cw = 1 - comp.crop.left - comp.crop.right;
    const ch = 1 - comp.crop.top - comp.crop.bottom;
    const aspect = (texAspect(tex, (video as VideoHandle | null)?.video ?? null) * cw) / Math.max(0.01, ch);
    const { w, h, cy } = fitFrame(comp.fit, aspect, canvasW, canvasH, comp.anchorY ?? 0.5);
    // Ken Burns pan/zoom, then parallax (overscanned so the edges never show).
    const kb = kenBurnsAt(comp.kenBurns, (frame.t - startAt) / 1000);
    const par = comp.parallax ?? 0;
    const s = kb.scale * (1 + 2 * par);
    mesh.scale.set(w * s, h * s, 1);
    mesh.position.set(((comp.offsetX ?? 0) + kb.x) * canvasW + frame.swayX * par * canvasW, cy - kb.y * canvasH - frame.swayY * par * canvasH * 0.5, 0);
  });
  return <primitive object={mesh} />;
}
