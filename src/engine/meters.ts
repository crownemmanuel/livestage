// Signal meters for the live mixer: how loud each source on the wall is right now, after its fader.
//
// Every program sound registers the gain node it plays through (cue sounds in engine/audio.ts, clip sound on
// the WebCodecs player in render/video/codecVideo.ts), keyed like the mixer (`sound:<assetId>` or a component
// id). That is all that happens while no one looks: no node is tapped and nothing runs. While an operator's
// Live audio panel is open it asks for meters every couple of seconds (`requestMeters`); the window that plays
// the sound (the audio host: the output window when it is up) then taps each node with an AnalyserNode, reads
// the peak about 12 times a second and hands the levels to the operator (over the bus from the output). With no
// ask for a few seconds the taps come off again. Video on the platform <video> player is not metered.

import { create } from "zustand";
import { onBus, send } from "@/core/bus";
import { windowRole } from "@/core/platform";

/** Operator: peak level of each metered source in dBFS (after its fader), as read here and in the output window, and when. */
export const useMeters = create<{ here: Record<string, number>; hereAt: number; output: Record<string, number>; outputAt: number }>(() => ({ here: {}, hereAt: 0, output: {}, outputAt: 0 }));

/** Below this a source reads as silent. */
export const METER_FLOOR_DB = -60;
const TICK_MS = 80;
const WANT_MS = 4000;

const sources = new Map<AudioNode, string>();
const taps = new Map<string, { an: AnalyserNode; buf: Float32Array<ArrayBuffer> }>();
let metering = false;
let wantedUntil = 0;
let timer: ReturnType<typeof setInterval> | null = null;

function tap(key: string, node: AudioNode) {
  let t = taps.get(key);
  if (!t || t.an.context !== node.context) {
    const an = node.context.createAnalyser();
    an.fftSize = 2048;
    t = { an, buf: new Float32Array(new ArrayBuffer(an.fftSize * 4)) };
    taps.set(key, t);
  }
  try {
    node.connect(t.an);
  } catch {
    /* a node of another context, or already gone */
  }
}

function untap(key: string, node: AudioNode) {
  const t = taps.get(key);
  if (!t) return;
  try {
    node.disconnect(t.an);
  } catch {
    /* not connected */
  }
}

/** A program sound starts: `node` is what it plays through, after its fader (mixer key `key`). */
export function meterSource(key: string, node: AudioNode) {
  sources.set(node, key);
  if (metering) tap(key, node);
}

/** That sound has ended. */
export function unmeterSource(node: AudioNode) {
  const key = sources.get(node);
  if (key === undefined) return;
  sources.delete(node);
  if (metering) untap(key, node);
}

function stop() {
  metering = false;
  if (timer) clearInterval(timer);
  timer = null;
  for (const [node, key] of sources) untap(key, node);
  taps.clear();
}

function tick() {
  if (Date.now() > wantedUntil) {
    stop();
    return;
  }
  const playing = new Set(sources.values());
  const levels: Record<string, number> = {};
  for (const [key, t] of taps) {
    if (!playing.has(key)) {
      taps.delete(key);
      continue;
    }
    t.an.getFloatTimeDomainData(t.buf);
    let peak = 0;
    for (let i = 0; i < t.buf.length; i++) {
      const v = Math.abs(t.buf[i]);
      if (v > peak) peak = v;
    }
    levels[key] = peak > 1e-6 ? Math.max(-120, Math.round(40 * Math.log10(peak)) / 2) : -120;
  }
  if (windowRole === "operator") useMeters.setState({ here: levels, hereAt: Date.now() });
  else if (Object.keys(levels).length || taps.size === 0) void send({ type: "meters", levels });
}

/** This window should meter what it plays for the next few seconds. */
function meterHere() {
  wantedUntil = Date.now() + WANT_MS;
  if (metering) return;
  metering = true;
  for (const [node, key] of sources) tap(key, node);
  timer = setInterval(tick, TICK_MS);
}

/** Operator: the Live audio panel is open. Call every couple of seconds while it is. */
export function requestMeters() {
  meterHere();
  void send({ type: "meters-want" });
}

/** Both windows: answer the other side's meter messages. */
export function startMeters(): () => void {
  const off = onBus((msg) => {
    if (msg.type === "meters-want" && windowRole !== "operator") meterHere();
    else if (msg.type === "meters" && windowRole === "operator") useMeters.setState({ output: msg.levels, outputAt: Date.now() });
  });
  return () => {
    off();
    stop();
  };
}

/**
 * A source's level now (dBFS), or null when it is not metered (not playing, a <video> sound, no reading yet).
 * maxAgeMs: how old a reading may be (a covered output window reads only about once a second).
 */
export function meterLevel(m: ReturnType<typeof useMeters.getState>, key: string, maxAgeMs = 600): number | null {
  const t = Date.now();
  const a = t - m.hereAt < maxAgeMs ? m.here[key] : undefined;
  const b = t - m.outputAt < maxAgeMs ? m.output[key] : undefined;
  if (a === undefined && b === undefined) return null;
  return Math.max(a ?? -120, b ?? -120);
}
