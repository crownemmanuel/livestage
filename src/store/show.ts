import { create } from "zustand";
import { now } from "@/core/clock";
import { carriedSounds } from "@/core/music";
import { applyCommand, createPoses, createRuntime, reconcileRuntime, type Command } from "@/core/runtime";
import type { OutputStatus } from "@/core/bus";
import { defaultOutput } from "@/core/factories";
import type {
  ActorPoses,
  Asset,
  OutputSettings,
  ProgramState,
  Scene,
  SceneRuntime,
  SoundEvent,
  SpeakerId,
  TimerOp,
  TimerRun,
  TransitionSpec,
} from "@/core/types";

export type Target = "program" | "preview";

/** Lead time so every window receives a TAKE before its transition begins. */
export const TAKE_PREROLL_MS = 120;

interface ShowStore {
  program: ProgramState;
  programPoses: ActorPoses;
  fromPoses: ActorPoses | null;
  /** Wall-clock time the poses were simulated (for extrapolation in views). */
  posesAt: number;

  preview: SceneRuntime | null;
  previewPoses: ActorPoses;
  previewPosesAt: number;
  /**
   * What the preview plays on its own (Build's isolate / the timeline's solo), any number of them: component
   * ids (only they are seen, and only their own sound heard) and sounds, `sound:<assetId>` (only they are
   * heard; with no component soloed the picture stays whole). Empty = the whole scene.
   */
  solo: string[];
  /** Cue sounds silenced in the preview while building (`sound:<assetId>`); the show itself is unchanged. */
  muted: string[];
  /** Components hidden from the preview while building (the show itself is unchanged). */
  hidden: string[];

  assets: Asset[];
  output: OutputSettings;
  outputStatus: OutputStatus | null;
  outputSeenAt: number;
  /** Wall-clock ms the output heartbeat was lost unexpectedly (null = fine or closed on purpose). */
  outputLostAt: number | null;
  /** Wall-clock ms the program state was restored after a reload (for the "resumed" notice). */
  restoredAt: number | null;

  /** Transition chosen in the operator UI for the next TAKE (null = scene default). */
  nextTransition: TransitionSpec | null;
  lionControl: { armed: boolean; actorId: string | null; target: Target };

  setPreview(scene: Scene | null, opts?: { keepState?: boolean }): void;
  setSolo(ids: string[]): void;
  /** Mute this sound in the preview, or unmute it. */
  toggleMute(key: string): void;
  setMuted(keys: string[]): void;
  /** Solo this too, or stop soloing it. */
  toggleSolo(id: string): void;
  toggleHidden(id: string): void;
  restartPreview(): void;
  /**
   * Put a scene on the wall. `continues`: see ProgramState.continues (music marked keep playing is carried into
   * the new run's sound list). `chase`: sound events the new run starts with (the music chase, scene-time `at`).
   * `rebuild`: turns the fresh run (clock, key and sounds set) into the one that goes on the wall, e.g. the scene
   * already played up to a cue (engine/operator.ts takeScene with fromCue).
   */
  take(scene: Scene, spec: TransitionSpec, continues?: boolean, chase?: SoundEvent[], rebuild?: (rt: SceneRuntime) => { rt: SceneRuntime; poses: ActorPoses }): void;
  finishTransition(takeCount: number): void;
  setStandby(on: boolean): void;
  setBlackout(on: boolean, fade?: number): void;
  dispatch(target: Target, cmd: Command): void;
  /** Replace the run on `target` with a rebuilt state of the same run (a seek, engine/operator.ts seekScene). */
  replaceRun(target: Target, rt: SceneRuntime, poses: ActorPoses): void;
  setPoses(target: Target, poses: ActorPoses, at: number): void;
  setNextTransition(t: TransitionSpec | null): void;
  setLionControl(p: Partial<ShowStore["lionControl"]>): void;
  /** Show timers (global, not per scene). `duration` is the timer's full length, for reset. */
  timer(id: string, op: TimerOp | "add", opts: { duration: number; seconds?: number }): void;
  /** Make sure every defined timer has a live state, and drop ones that were deleted. */
  syncTimers(defs: { id: string; duration: number }[]): void;
  announce(a: { id: string; assetId: string; volume: number; speakers?: SpeakerId[] } | null): void;
  /** Put a show timer on screen over everything (null takes it off). */
  setTimerOverlay(o: { timerId: string; label: string } | null): void;
  /**
   * Live mixer: set one source's volume trim (0..1; null = back to what applies without it). See ProgramState.mix.
   * A source key is saved for the scene that is live (`<sceneId>/<key>`); `opts.exact` (or a key that is already
   * scene-scoped, or a speaker) sets that key as given, e.g. a show-wide level.
   */
  setMix(key: string, level: number | null, opts?: { exact?: boolean }): void;
  /** Bring a saved program back after a reload/crash; the scene clock keeps running from where it was. */
  restoreProgram(program: ProgramState, poses: ActorPoses): void;
  /** The live scene was edited and saved: push the new definition without restarting it. */
  refreshProgramScene(scene: Scene): void;
}

const emptyProgram = (): ProgramState => ({
  runtime: null,
  standby: true,
  standbyChangedAt: 0,
  transition: null,
  takeCount: 0,
});

export const useShow = create<ShowStore>((set, get) => ({
  program: emptyProgram(),
  programPoses: {},
  fromPoses: null,
  posesAt: 0,
  preview: null,
  previewPoses: {},
  previewPosesAt: 0,
  solo: [],
  muted: [],
  hidden: [],
  assets: [],
  output: defaultOutput(),
  outputStatus: null,
  outputSeenAt: 0,
  outputLostAt: null,
  restoredAt: null,
  nextTransition: null,
  lionControl: { armed: false, actorId: null, target: "program" },

  setSolo: (ids) => set({ solo: ids }),
  setMuted: (keys) => set({ muted: keys }),
  toggleMute: (key) => set({ muted: get().muted.includes(key) ? get().muted.filter((x) => x !== key) : [...get().muted, key] }),
  toggleSolo: (id) => set({ solo: get().solo.includes(id) ? get().solo.filter((x) => x !== id) : [...get().solo, id] }),
  toggleHidden: (id) => set({ hidden: get().hidden.includes(id) ? get().hidden.filter((x) => x !== id) : [...get().hidden, id] }),

  setPreview(scene, opts) {
    const cur = get().preview;
    // Isolating and hiding are per scene: another scene comes up whole.
    if ((get().solo.length || get().muted.length || get().hidden.length) && cur?.scene.id !== scene?.id) set({ solo: [], muted: [], hidden: [] });
    if (!scene) return set({ preview: null, previewPoses: {} });
    if (opts?.keepState && cur && cur.scene.id === scene.id) {
      const rt = reconcileRuntime(cur, scene);
      const poses = { ...get().previewPoses };
      const fresh = createPoses(scene);
      for (const id of Object.keys(fresh)) if (!poses[id]) poses[id] = fresh[id];
      for (const id of Object.keys(poses)) if (!fresh[id]) delete poses[id];
      return set({ preview: rt, previewPoses: poses });
    }
    set({ preview: createRuntime(scene), previewPoses: createPoses(scene), previewPosesAt: now() });
  },

  restartPreview() {
    const cur = get().preview;
    if (cur) set({ preview: createRuntime(cur.scene), previewPoses: createPoses(cur.scene), previewPosesAt: now() });
  },

  take(scene, spec, continues = false, chase = [], rebuild) {
    const { program, programPoses } = get();
    const wall = now();
    const startedAt = wall + TAKE_PREROLL_MS;
    let runtime = createRuntime(scene, startedAt);
    const carried = continues && !program.standby && !scene.stopCarriedSounds && program.runtime ? carriedSounds(program.runtime, startedAt, wall) : [];
    runtime.sounds = [...carried, ...chase];
    runtime.initialSounds = runtime.sounds;
    let poses = createPoses(scene);
    if (rebuild) ({ rt: runtime, poses } = rebuild(runtime));
    const instant = spec.kind === "cut" || spec.duration <= 0;
    set({
      program: {
        runtime,
        standby: false,
        standbyChangedAt: program.standby ? startedAt : program.standbyChangedAt,
        transition: instant
          ? null
          : { spec, startedAt, from: program.runtime, fromPoses: programPoses, fromStandby: program.standby },
        takeCount: program.takeCount + 1,
        continues,
        // a TAKE in the dark stays dark until the operator brings the lights up
        blackout: program.blackout,
        // show timers and the announcement playing are show-wide: a TAKE must not reset them
        timers: program.timers,
        announce: program.announce,
        timerOverlay: program.timerOverlay,
        mix: program.mix,
      },
      programPoses: poses,
      fromPoses: instant ? null : programPoses,
      posesAt: now(),
      nextTransition: null,
    });
    if (!instant) {
      const takeCount = get().program.takeCount;
      setTimeout(() => get().finishTransition(takeCount), TAKE_PREROLL_MS + spec.duration * 1000 + 50);
    }
  },

  finishTransition(takeCount) {
    const { program } = get();
    if (program.takeCount !== takeCount || !program.transition) return;
    set({ program: { ...program, transition: null }, fromPoses: null });
  },

  setBlackout(on, fade = 0.6) {
    const { program } = get();
    if (!!program.blackout?.on === on) return;
    set({ program: { ...program, blackout: { on, at: now(), fade } } });
  },

  setStandby(on) {
    const { program } = get();
    if (program.standby === on) return;
    set({ program: { ...program, standby: on, standbyChangedAt: now() } });
  },

  dispatch(target, cmd) {
    const s = get();
    if (target === "program") {
      const rt = s.program.runtime;
      if (!rt) return;
      const r = applyCommand(rt, s.programPoses, cmd);
      set({
        program: r.rt === rt ? s.program : { ...s.program, runtime: r.rt },
        programPoses: r.poses,
        posesAt: r.poses === s.programPoses ? s.posesAt : now(),
      });
    } else {
      const rt = s.preview;
      if (!rt) return;
      const r = applyCommand(rt, s.previewPoses, cmd);
      set({ preview: r.rt, previewPoses: r.poses, previewPosesAt: r.poses === s.previewPoses ? s.previewPosesAt : now() });
    }
  },

  replaceRun(target, rt, poses) {
    const s = get();
    if (target === "program") {
      if (s.program.runtime?.key !== rt.key) return;
      set({ program: { ...s.program, runtime: rt }, programPoses: poses, posesAt: now() });
    } else {
      if (s.preview?.key !== rt.key) return;
      set({ preview: rt, previewPoses: poses, previewPosesAt: now() });
    }
  },

  setPoses(target, poses, at) {
    if (target === "program") set({ programPoses: poses, posesAt: at });
    else set({ previewPoses: poses, previewPosesAt: at });
  },

  setNextTransition: (t) => set({ nextTransition: t }),
  setLionControl: (p) => set({ lionControl: { ...get().lionControl, ...p } }),

  timer(id, op, { duration, seconds = 60 }) {
    const { program } = get();
    const cur = program.timers?.[id] ?? { running: false, endsAt: 0, remaining: duration };
    const t = now();
    const left = cur.running ? Math.max(0, (cur.endsAt - t) / 1000) : cur.remaining;
    let next: TimerRun;
    switch (op) {
      case "start":
        // Starting a finished timer starts it over.
        next = cur.running ? cur : { running: true, endsAt: t + (left > 0 ? left : duration) * 1000, remaining: left > 0 ? left : duration };
        break;
      case "pause":
        next = { running: false, endsAt: 0, remaining: left };
        break;
      case "reset":
        next = { running: false, endsAt: 0, remaining: duration };
        break;
      case "restart":
        next = { running: true, endsAt: t + duration * 1000, remaining: duration };
        break;
      case "add":
        next = cur.running ? { ...cur, endsAt: Math.max(t, cur.endsAt + seconds * 1000) } : { ...cur, remaining: Math.max(0, cur.remaining + seconds) };
        break;
    }
    set({ program: { ...program, timers: { ...(program.timers ?? {}), [id]: next } } });
  },

  syncTimers(defs) {
    const { program } = get();
    const cur = program.timers ?? {};
    const ids = new Set(defs.map((d) => d.id));
    let changed = Object.keys(cur).some((id) => !ids.has(id));
    const next: Record<string, TimerRun> = {};
    for (const d of defs) {
      next[d.id] = cur[d.id] ?? { running: false, endsAt: 0, remaining: d.duration };
      if (!cur[d.id]) changed = true;
    }
    if (changed) set({ program: { ...program, timers: next } });
  },

  announce(a) {
    const { program } = get();
    if (!a) {
      if (program.announce && !program.announce.stoppedAt) set({ program: { ...program, announce: { ...program.announce, stoppedAt: now() } } });
      return;
    }
    set({ program: { ...program, announce: { key: `${a.id}:${now()}`, id: a.id, assetId: a.assetId, volume: a.volume, at: now(), ...(a.speakers?.length ? { speakers: a.speakers } : {}) } } });
  },

  setTimerOverlay(o) {
    set({ program: { ...get().program, timerOverlay: o } });
  },

  setMix(key, level, opts) {
    const { program } = get();
    const mix = { ...(program.mix ?? {}) };
    const sceneId = program.runtime?.scene.id;
    if (!opts?.exact && !isScopedMixKey(key) && sceneId) {
      // This scene's own level. Kept even at 100% when the show-wide level differs, so the scene can undo a cut
      // made elsewhere; dropped when it equals the show-wide one (nothing of its own left).
      const k = sceneMixKey(sceneId, key);
      const fallback = mix[key] ?? 1;
      if (level === null || Math.abs(level - fallback) < 1e-4) delete mix[k];
      else mix[k] = Math.min(1, Math.max(0, level));
    } else if (level === null || Math.abs(level - 1) < 1e-4) delete mix[key];
    else mix[key] = Math.min(1, Math.max(0, level));
    set({ program: { ...program, mix } });
  },

  restoreProgram(program, poses) {
    // A transition that was running when we went down is over by now.
    set({ program: { ...program, transition: null }, programPoses: poses, fromPoses: null, posesAt: now(), restoredAt: now() });
  },

  refreshProgramScene(scene) {
    const { program } = get();
    if (!program.runtime || program.runtime.scene.id !== scene.id) return;
    set({ program: { ...program, runtime: reconcileRuntime(program.runtime, scene) } });
  },
}));

/** Mixer key of a source's level in one scene (see ProgramState.mix). */
export const sceneMixKey = (sceneId: string, key: string) => `${sceneId}/${key}`;

/** A key that is already scene-scoped, or a surround speaker's (show-wide only): used as given. */
export const isScopedMixKey = (key: string) => key.includes("/") || key.startsWith("speaker:");

/** A source's trim while `sceneId` is live: that scene's own level, else the show-wide one, else 1. */
export function mixLevelIn(mix: Record<string, number> | undefined, sceneId: string | null | undefined, key: string): number {
  if (sceneId && !isScopedMixKey(key)) {
    const own = mix?.[sceneMixKey(sceneId, key)];
    if (own !== undefined) return own;
  }
  return mix?.[key] ?? 1;
}

/** The live mixer's trim for an audio source in the live scene (see ProgramState.mix); 1 when untouched. */
export const mixLevel = (key: string) => {
  const p = useShow.getState().program;
  return mixLevelIn(p.mix, p.runtime?.scene.id, key);
};

export const runtimeFor = (target: Target) => {
  const s = useShow.getState();
  return target === "program" ? s.program.runtime : s.preview;
};

/** What the preview solos, split: the components shown alone and the sound files heard alone. */
export function soloParts(solo: string[]): { components: string[]; sounds: string[] } {
  return { components: solo.filter((x) => !x.startsWith("sound:")), sounds: solo.filter((x) => x.startsWith("sound:")).map((x) => x.slice(6)) };
}
