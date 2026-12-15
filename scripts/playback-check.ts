// Run with node scripts/playback-check.ts. No app, audio devices or network.
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import type { Cue, CueAction, Scene, SoundEvent } from "../src/core/types.ts";
import type { TimelineEnv } from "../src/core/timeline.ts";

// The app uses Vite's extensionless relative imports.
registerHooks({
  resolve(spec, ctx, next) {
    return next(spec.startsWith(".") && !/\.[a-z]+$/.test(spec) ? spec + ".ts" : spec, ctx);
  },
});
const { runCuePins, sceneTimeline } = await import("../src/core/timeline.ts");
const { makeCue, makeScene, defaultIo } = await import("../src/core/factories.ts");
const { musicPlan, nominalMusic, recallEnabled } = await import("../src/core/musicPlan.ts");
const { carriedSounds, filePos, lifePlaying, soundLives } = await import("../src/core/music.ts");
const { applyCommand, createRuntime } = await import("../src/core/runtime.ts");
const { lightAnchorAfter, pageFollowsClock, stageLightTimecode, parseStageLightReply } = await import("../src/core/stageLight.ts");
const env: TimelineEnv = {
  duration: (id) => id === "loop" ? 12 : 160, assetName: (id) => id,
  audioRole: (id) => id === "line" ? "voice" : id === "bang" ? "sfx" : "music",
};
const sound = (assetId: string, delay = 0): Extract<CueAction, { type: "sound" }> => ({ type: "sound", volume: 1, assetId, delay });
const go = (hold?: number, ...actions: CueAction[]): Cue => ({ ...makeCue("GO", actions), hold });
const scene = (...cues: Cue[]): Scene => makeScene(1, "Test", { cues, transition: { kind: "cut", duration: 0 } });
const score = (scenes: Scene[], index: number | null) => nominalMusic({ scenes }, scenes.at(-1)!.id, index, env)!;

test("rehearsal timing is a fallback, scripted waits win, automatic cues keep their times", () => {
  const s = scene(go(0), go(10), go(), { ...go(), fire: { mode: "follow", after: 4 } }, go());
  const times = { [s.cues[1].id]: 2, [s.cues[2].id]: 25, [s.cues[4].id]: 2 };
  assert.deepEqual(musicPlan(s, env, times).starts, [0, 10, 25, 29, 32]);
  assert.deepEqual(musicPlan(s, env).starts, [0, 10, 13, 17, 20]);
});

test("normal carry crosses skipped scenes, jump seeks trimmed and looped tracks, no voice or effect", () => {
  const a = scene(go(0, { ...sound("score", 3), trimStart: 2, keepPlaying: true }), go(45));
  const skip = { ...scene(go(0), go(99)), skip: true, stopCarriedSounds: true };
  const b = scene(go(0, { ...sound("loop"), loop: true, trimStart: 2 }), go(4, sound("line"), sound("bang")), go(21));
  const m = score([a, skip, b], 2);
  assert.equal(m.sceneTime, 25);
  assert.deepEqual(m.sounds.map((s) => [s.assetId, s.offset]), [["score", 69], ["loop", 7]]);
  assert.equal(m.initial.length, 1);
  assert.equal(score([a, { ...b, stopCarriedSounds: true }], null).sounds.length, 0);
  assert.equal(score([scene(go(0, sound("score")), go(5)), b], null).sounds.length, 0);
});

test("a delayed stop and a later restart are evaluated in firing order", () => {
  const fade = { type: "audio.fade", delay: 10, which: ["sound:score"], fade: 1 } as const;
  const s = scene(go(0, { ...fade, which: [...fade.which] }), go(2, sound("score")), go(3), go(8), go(2, sound("score")), go(7));
  assert.equal(score([s], 2).sounds[0].offset, 3);
  assert.equal(score([s], 3).sounds.length, 0);
  assert.equal(score([s], 5).sounds[0].offset, 7);
});

test("glides retain the actual position, speaker moves and natural ends", () => {
  const a = scene(go(0, { ...sound("score"), keepPlaying: true }), go(30));
  const b = scene(go(0, sound("score")), go(10, { type: "sound.move", assetId: "score", speakers: ["back1"], fade: 3, delay: 0 }), go(4), go(150));
  const carried = score([a, b], 2).sounds[0];
  assert.equal(carried.offset, 44);
  assert.equal(carried.pans?.[0].at, 40);
  assert.equal(score([a, b], 3).sounds.length, 0);
});

test("a scene opts in and the master always wins", () => {
  const s = scene(go());
  assert.equal(recallEnabled({ scenes: [s] }, s.id), false);
  s.chaseMusic = true;
  assert.equal(recallEnabled({ scenes: [s] }, s.id), true);
  assert.equal(recallEnabled({ scenes: [s], chaseMusic: false }, s.id), false);
});

test("long-lived beds survive history trimming and carry only while playing", () => {
  let rt = createRuntime(scene(), 0);
  const act = (cmd: Parameters<typeof applyCommand>[2], t: number) => { rt = applyCommand(rt, {}, cmd, t).rt; };
  act({ ...sound("loop"), loop: true, keepPlaying: true, trimStart: 2 }, 0);
  for (let i = 1; i < 25; i++) act(sound("bang"), i * 100);
  act({ type: "audio.fade", which: ["sound:bang"], fade: 1, delay: 0 }, 3000);
  const [carry] = carriedSounds(rt, 25100, 25000);
  assert.ok(Math.abs(filePos(carry, 0, 12) - 7.1) < 1e-6);
  act({ type: "audio.fade", which: "all", fade: 1, delay: 0 }, 26000);
  assert.equal(carriedSounds(rt, 26100, 26000).length, 0);
});

test("delayed fades honor the scene clock", () => {
  const evs: SoundEvent[] = [{ id: "a", assetId: "score", at: 0, volume: 1 },
    { id: "b", assetId: "new", at: 1000, volume: 1, fadeOthers: { which: "all", delay: 10, fade: 3 } }];
  const [track] = soundLives(evs);
  assert.equal(lifePlaying(track, 10999), true);
  assert.equal(lifePlaying(track, 11000), false);
});

test("a pending stop follows its own bed through TAKE, a speaker move and a second TAKE", () => {
  const a = scene(go(0, { ...sound("score"), keepPlaying: true }),
    go(1, { ...sound("bang"), fadeOthers: { which: "all", delay: 10, fade: 1 } }), go(3));
  const b = scene(go(0, { ...sound("loop"), loop: true, keepPlaying: true }),
    go(2, { type: "sound.move", assetId: "score", speakers: ["back1"], fade: 1, delay: 0 }), go(1));
  const c = scene(go(0), go(3), go(3));
  const result = score([a, b, c], 1);
  assert.equal(result.initial.find((s) => s.assetId === "score")?.scheduledStop?.from, 4000);
  assert.deepEqual(result.sounds.map((s) => s.assetId).sort(), ["loop", "score"]);
  assert.deepEqual(score([a, b, c], 2).sounds.map((s) => s.assetId), ["loop"]);
});

test("a direct GO after skipped cues keeps its song and follow times through scrubs", () => {
  const s = scene(go(0), go(10), go(10, sound("score")), { ...go(), fire: { mode: "follow", after: 31.3 } });
  const rt = applyCommand(createRuntime(s, 0), {}, { type: "cueFired", index: 2, jumped: true, rewind: true }, 500).rt;
  const pin = runCuePins(rt, s);
  assert.deepEqual(sceneTimeline(s, env, pin).cues.map((c) => c.start), [null, null, 0.5, 31.8]);
  const back = applyCommand(rt, {}, { type: "cueFired", index: 1, jumped: true, rewind: true }, 700).rt;
  assert.equal(runCuePins(back, s)[2], null);
});

test("only explicit lighting pages with a capable desk are eligible, seek uses last entry time", () => {
  const link = defaultIo().stagelight;
  assert.equal(pageFollowsClock(link, "dance"), false);
  link.timecodePages = ["dance"];
  assert.equal(pageFollowsClock(link, "dance"), true);
  const hello = (tail: string[]) => {
    const r = parseStageLightReply("/stagelight/hello", ["StageLight", "1", 0, "", "", 17, 0, ...tail]);
    assert.ok(r?.kind === "hello");
    return r;
  };
  assert.equal(hello([])?.timecode, false);
  assert.equal(hello(["timecode-v1"])?.timecode, true);
  const go = (cue: string) => ({ type: "stagelight", op: "goCue", page: "dance", cue }) as const;
  const first = lightAnchorAfter(null, go("first"), 5000);
  const second = lightAnchorAfter(first, go("second"), 27000)!;
  const wire = stageLightTimecode(second, 32750, 0, "test", 9, true);
  assert.equal(wire.address, "/stagelight/timecode");
  assert.deepEqual(wire.args.map((a) => a.v), ["dance", "second", 5.75, 0, "test", 9, 1]);
  assert.equal(lightAnchorAfter(second, { type: "stagelight", op: "stop", fade: null }, 35000), null);
});
