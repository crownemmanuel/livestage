// Show Mode's live mixer: one fader per audio source sounding on the wall (cue sounds, and video
// with its sound on). The faders trim the designed volume; the trims are the show's sound levels, saved
// in the show file (Project.mix).

import { useEffect, useRef, useState } from "react";
import { AudioLines, ChevronDown, ChevronRight, Clapperboard, Film, Mic, Mountain, Music, RotateCcw, SlidersVertical, Sparkles, Speaker, Trees, Volume2, VolumeX } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Slider } from "@/components/ui/slider";
import { cn } from "@/lib/utils";
import { liveAudioSources, type MixSource } from "@/engine/mixer";
import { METER_FLOOR_DB, meterLevel, requestMeters, useMeters } from "@/engine/meters";
import { useShow } from "@/store/show";
import { useProject } from "@/store/project";
import { SPEAKERS, speakerMixKey } from "@/engine/speakers";
import type { SpeakerId } from "@/core/types";
import { InfoTip } from "../kit";
import { ControllerViewButton } from "../io/ControllerView";

/** Icon, colour and label for each kind of source: cue sounds by what they are, video sound in amber. */
const LOOKS: Record<string, { icon: typeof Music; color: string; label: string }> = {
  music: { icon: Music, color: "text-violet-400", label: "Music" },
  voice: { icon: Mic, color: "text-sky-400", label: "Voice / narration" },
  ambience: { icon: Trees, color: "text-emerald-400", label: "Ambience" },
  sfx: { icon: Sparkles, color: "text-orange-400", label: "Sound effect" },
  sound: { icon: AudioLines, color: "text-muted-foreground", label: "Cue sound" },
  video: { icon: Film, color: "text-armed", label: "Video sound" },
  background: { icon: Mountain, color: "text-armed", label: "Background video sound" },
  videoActor: { icon: Clapperboard, color: "text-armed", label: "Video actor sound" },
};
// A role or kind this build does not know (a newer show file, a hand edit) shows as a plain cue sound.
const lookOf = (src: MixSource) => LOOKS[src.kind === "sound" ? (src.role ?? "sound") : src.kind] ?? LOOKS.sound;

export function MixerPanel() {
  const [open, setOpen] = useState(true);
  const [, tick] = useState(0);
  useEffect(() => {
    const h = setInterval(() => tick((n) => n + 1), 400);
    return () => clearInterval(h);
  }, []);
  // Re-render on a fader move straight away, not on the next tick.
  useShow((s) => s.program.mix);
  const lastLevel = useRef(new Map<string, number>());
  // Reset wipes the rehearsed sound design: it takes a second click.
  const [confirmReset, setConfirmReset] = useState(false);
  useEffect(() => {
    if (!confirmReset) return;
    const h = setTimeout(() => setConfirmReset(false), 3000);
    return () => clearTimeout(h);
  }, [confirmReset]);
  const sources = liveAudioSources();
  // Meters run only while this panel is open with something playing (engine/meters.ts).
  const metering = open && sources.length > 0;
  useEffect(() => {
    if (!metering) return;
    requestMeters();
    const h = setInterval(requestMeters, 1500);
    return () => clearInterval(h);
  }, [metering]);
  const trimmed = Object.keys(useShow.getState().program.mix ?? {}).length > 0;
  const setMix = useShow.getState().setMix;
  const chase = useProject((s) => s.project.chaseMusic !== false);
  const liveId = useShow((s) => s.program.runtime?.scene.id);
  const enabledHere = useProject((s) => s.project.scenes.some((x) => x.id === liveId && x.chaseMusic));

  return (
    <section className="border-b border-border">
      <div className="flex items-center gap-1.5 px-3 py-2">
        <button type="button" className="flex min-w-0 items-center gap-1.5 text-left" onClick={() => setOpen(!open)}>
          {open ? <ChevronDown className="size-3.5 text-muted-foreground" /> : <ChevronRight className="size-3.5 text-muted-foreground" />}
          <SlidersVertical className="size-3.5 text-live" />
          <h3 className="text-[12.5px] font-semibold text-foreground/90">Live audio</h3>
          <span className="text-[12px] text-muted-foreground">{sources.length ? `${sources.length} playing` : "nothing playing"}</span>
        </button>
        <InfoTip side="left">
          Every sound on the live wall right now: music (violet), voice (blue), ambience (green), effects (orange) and video with its sound on (amber). The speakers it plays on are chosen under Settings → Audio output. Each fader trims that source on the speakers (100% = as designed). A fader move is kept for the scene that is live: a sound that carries into the next scene glides to that scene's own level, or to the show-wide level where the scene has none of its own ("this scene" marks a scene level; click it to drop it). Surround speaker levels are under Settings → Audio output. The levels are saved in the show file, so they stay through takes and reloads,
          come back the next time the same sound or video plays, and travel with show packages and cloud sync (taking in a version whose levels differ from the ones set here asks which to keep).
        </InfoTip>
        <ControllerViewButton className="ml-auto" />
        <Button
          variant="ghost"
          size="sm"
          className={cn("h-6 gap-1 px-1.5 text-[12px]", chase && enabledHere ? "text-violet-400" : "text-muted-foreground")}
          title={
            chase
              ? "Music recall is enabled for selected scenes. Click to disable everywhere. Choose scenes in Settings → Audio output."
              : "Chase music on jumps is off: a jump leaves the music to the cues. Click to turn on."
          }
          onClick={() => useProject.getState().update((p) => void (p.chaseMusic = !chase))}
        >
          <Music className="size-3" /> Recall {!chase ? "off" : enabledHere ? "on" : "off here"}
        </Button>
        {trimmed && (
          <Button
            variant="ghost"
            size="sm"
            className={cn("h-6 gap-1 px-1.5 text-[12px] text-muted-foreground", confirmReset && "text-live")}
            title="Put every source back to its designed volume in every scene (clears the levels saved in the show)"
            onClick={() => {
              if (!confirmReset) return setConfirmReset(true);
              setConfirmReset(false);
              for (const k of Object.keys(useShow.getState().program.mix ?? {})) setMix(k, null, { exact: true });
            }}
          >
            <RotateCcw className="size-3" /> {confirmReset ? "Reset all levels?" : "Reset"}
          </Button>
        )}
      </div>
      {open && sources.length > 0 && (
        <div className="max-h-56 space-y-1.5 overflow-y-auto px-3 pb-3">
          {sources.map((src) => {
            const look = lookOf(src);
            const Icon = look.icon;
            const muted = src.level <= 0.001;
            return (
              <div key={src.key} className="grid grid-cols-[1.5rem_minmax(0,1fr)_2.6rem] items-center gap-x-2">
                <Button
                  variant="ghost"
                  size="icon"
                  className={cn("size-6", muted && "text-live")}
                  title={muted ? "Unmute" : "Mute"}
                  onClick={() => {
                    if (muted) setMix(src.key, lastLevel.current.get(src.key) ?? 1);
                    else {
                      lastLevel.current.set(src.key, src.level);
                      setMix(src.key, 0);
                    }
                  }}
                >
                  {muted ? <VolumeX className="size-3.5" /> : <Volume2 className="size-3.5" />}
                </Button>
                <div className="min-w-0">
                  <div className="flex items-center gap-1 text-[12px] text-foreground/85">
                    <span title={look.label} className="flex shrink-0">
                      <Icon className={cn("size-3.5", look.color)} />
                    </span>
                    <span className="truncate" title={src.name}>{src.name}</span>
                    {src.sceneLevel && (
                      <button
                        type="button"
                        className="ml-auto shrink-0 rounded bg-violet-500/15 px-1 text-[10.5px] text-violet-300 hover:bg-violet-500/30"
                        title="This scene has its own level for this sound. Click to use the show-wide level here."
                        onClick={() => setMix(src.key, null)}
                      >
                        this scene
                      </button>
                    )}
                  </div>
                  <Slider className="mt-1" value={[src.level]} min={0} max={1} step={0.01} onValueChange={(v) => setMix(src.key, v[0])} />
                  <SignalMeter sourceKey={src.key} />
                </div>
                <span className={cn("text-right text-[12px] tabular", src.level < 1 ? "text-foreground" : "text-muted-foreground")}>{Math.round(src.level * 100)}%</span>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

/** One fader per surround speaker: the level of everything sent to it (engine/speakers.ts). Always shown, playing or not. */
export function SpeakerFaders() {
  const mix = useShow((s) => s.program.mix);
  const setMix = useShow.getState().setMix;
  const last = useRef(new Map<SpeakerId, number>());
  return (
    <div className="space-y-1 rounded-lg border border-border/70 p-3">
      <div className="text-[12.5px] font-semibold">Speaker levels</div>
      <p className="text-[12px] text-muted-foreground">Everything sent to each surround speaker. Sound on Main is not touched. Saved in the show file.</p>
      {SPEAKERS.map(({ id, label }) => {
        const key = speakerMixKey(id);
        const level = mix?.[key] ?? 1;
        const muted = level <= 0.001;
        return (
          <div key={id} className="grid grid-cols-[1.5rem_3.6rem_minmax(0,1fr)_2.6rem] items-center gap-x-2">
            <Button
              variant="ghost"
              size="icon"
              className={cn("size-6", muted && "text-live")}
              title={muted ? `Unmute ${label}` : `Mute ${label}`}
              onClick={() => {
                if (muted) setMix(key, last.current.get(id) ?? 1);
                else {
                  last.current.set(id, level);
                  setMix(key, 0);
                }
              }}
            >
              {muted ? <VolumeX className="size-3.5" /> : <Speaker className="size-3.5 text-cyan-400" />}
            </Button>
            <span className="truncate text-[12px] text-foreground/85">{label}</span>
            <Slider value={[level]} min={0} max={1} step={0.01} onValueChange={(v) => setMix(key, v[0])} aria-label={`${label} speaker level`} />
            <span className={cn("text-right text-[12px] tabular", level < 1 ? "text-foreground" : "text-muted-foreground")}>{Math.round(level * 100)}%</span>
          </div>
        );
      })}
    </div>
  );
}

/** Where a level sits on the meter: −60 dBFS at the left, 0 dBFS at the right, even in dB. */
const meterPos = (db: number) => Math.min(1, Math.max(0, (db - METER_FLOOR_DB) / -METER_FLOOR_DB));
/** How long the peak mark stays before it falls back to the signal (ms). */
const PEAK_HOLD_MS = 1500;

/**
 * The signal of one source as it leaves its fader: green, amber from −12 dBFS, red from −3 dBFS, with the
 * loudest moment of the last second and a half marked. Nothing is drawn for a source that is not metered
 * (video on the platform player), so silence is never shown for a sound that is in fact playing.
 */
function SignalMeter({ sourceKey }: { sourceKey: string }) {
  const db = useMeters((m) => meterLevel(m, sourceKey));
  const peak = useRef<{ db: number; at: number } | null>(null);
  if (db === null) return null;
  const t = Date.now();
  if (!peak.current || db >= peak.current.db || t - peak.current.at > PEAK_HOLD_MS) peak.current = { db, at: t };
  const level = meterPos(db);
  const hold = meterPos(peak.current.db);
  const label = db <= METER_FLOOR_DB ? "Signal: silent" : `Signal: ${db.toFixed(1)} dBFS (peak ${peak.current.db.toFixed(1)}), after the fader`;
  return (
    <div className="relative mt-1 h-1.5 overflow-hidden rounded-full bg-black/40" title={label} role="meter" aria-label={label} aria-valuemin={METER_FLOOR_DB} aria-valuemax={0} aria-valuenow={Math.max(METER_FLOOR_DB, db)}>
      <div
        className="absolute inset-0 bg-[linear-gradient(to_right,#22c55e_0%,#22c55e_80%,#f59e0b_80%,#f59e0b_95%,#ef4444_95%)] transition-[clip-path] duration-75 ease-linear"
        style={{ clipPath: `inset(0 ${(1 - level) * 100}% 0 0)` }}
      />
      {hold > 0 && <div className="absolute inset-y-0 w-0.5 bg-white/80" style={{ left: `calc(${hold * 100}% - 2px)` }} />}
    </div>
  );
}
