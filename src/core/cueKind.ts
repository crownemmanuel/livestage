import type { Cue, CueAction, CueBadge } from "./types";

/**
 * What a cue does, read from its actions, so the cue lists can say so at a glance: a cue that only sends light or
 * mic cues to the sister apps changes nothing on the wall, and the operator should see that before pressing it.
 * Pure and cheap: computed when a cue list renders, never per frame.
 */

/** Where a cue's send actions go. lights = StageLight or a Hog console, mics = StageMics, signal = plain MIDI / MSC / OSC. */
export type CueDestination = "lights" | "mics" | "signal";

export interface CueKind {
  /** Changes the picture: backgrounds, layers, clips, effects, camera, takes, blackout… */
  wall: boolean;
  /** Plays or fades sound (cue sounds, audio fades, announcements). */
  sound: boolean;
  /** Destinations of its send actions, in a fixed order (lights, mics, signal). */
  sends: CueDestination[];
  /** Sends to the sister apps or the network and does nothing on the wall or the speakers. */
  externalOnly: boolean;
  /** The big badge to show, the manual override first; null = none. */
  badge: CueBadge | null;
  /** True when the badge comes from the cue's own `badge` field. */
  manual: boolean;
}

const WALL: ReadonlySet<CueAction["type"]> = new Set<CueAction["type"]>([
  "lion",
  "lion.moveTo",
  "lion.place",
  "actor.visible",
  "effect",
  "effect.param",
  "background",
  "layer",
  "camera",
  "framing",
  "timeOfDay",
  "takeScene",
  "clip",
  "blackout",
  "clock",
  "names",
  "route",
  "media.speed",
  "drive",
]);
const SOUND: ReadonlySet<CueAction["type"]> = new Set<CueAction["type"]>(["sound", "audio.fade", "announce"]);
const ORDER: CueDestination[] = ["lights", "mics", "signal"];

/** Where one send action goes. */
export function sendDestination(a: Extract<CueAction, { type: "send" }>): CueDestination {
  const t = a.message?.type;
  return t === "stagelight" || t === "hog" ? "lights" : t === "sound" ? "mics" : "signal";
}

export const CUE_BADGES: CueBadge[] = ["lights", "mics", "signal", "sound", "note", "warning", "none"];

export function cueKind(cue: Pick<Cue, "actions" | "badge">): CueKind {
  let wall = false;
  let sound = false;
  const dests = new Set<CueDestination>();
  for (const a of cue.actions ?? []) {
    if (a.type === "send") dests.add(sendDestination(a));
    else if (WALL.has(a.type)) wall = true;
    else if (SOUND.has(a.type)) sound = true;
    // timer (and any type this build does not know) counts as neither.
  }
  const sends = ORDER.filter((d) => dests.has(d));
  const externalOnly = sends.length > 0 && !wall && !sound;
  const manual = !!cue.badge && CUE_BADGES.includes(cue.badge);
  // The big badge: one per cue, the first destination of an external-only cue (the list draws the others beside it).
  const auto: CueBadge | null = externalOnly ? sends[0] : null;
  const badge = manual ? (cue.badge === "none" ? null : cue.badge!) : auto;
  return { wall, sound, sends, externalOnly, badge, manual };
}

/** One short line for the operator and for agents: what firing this cue changes. */
export function cueKindLabel(k: CueKind, short = false): string {
  const name: Record<CueDestination, string> = { lights: "lights", mics: "mics", signal: "MIDI / OSC" };
  const to = k.sends.map((d) => name[d]).join(" + ");
  if (k.externalOnly) return short ? `${to[0].toUpperCase()}${to.slice(1)} only · nothing on the wall` : `Sends ${to} only: nothing changes on the wall`;
  const parts = [k.wall && "wall", k.sound && "sound", to].filter(Boolean);
  return parts.length ? `Changes ${parts.join(" + ")}` : "Changes nothing on the wall";
}
