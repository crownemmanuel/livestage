// Settings → Fader controller: a MIDI box (Donner STARRYCTRL or any controller) that rides the live
// mixer from physical faders. Ports, pickup, lights, and one row per strip with its target and its
// learned controls (engine/surface.ts). The setup belongs to this computer.

import { useEffect, useState, type ReactNode } from "react";
import { Plus, RotateCcw, Trash2, Wand2, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import { refreshMidiPorts, useIo } from "@/engine/io";
import { describeIoAction } from "@/engine/operator";
import type { IoAction } from "@/core/types";
import { liveAudioSources } from "@/engine/mixer";
import {
  controlLabel,
  defaultSurfaceButtons,
  defaultSurfaceStrips,
  GROUP_LABEL,
  learnSurfaceControl,
  normalizeTarget,
  SURFACE_GROUPS,
  suggestSurfacePort,
  surfaceView,
  targetLabel,
  updateSurfaceSettings,
  useSurface,
  type SurfaceButton,
  type SurfaceSlot,
  type SurfaceStrip,
  type SurfaceStripView,
  type SurfaceTarget,
} from "@/engine/surface";
import { SPEAKERS } from "@/engine/speakers";
import { SelectBox } from "../fields";
import { ControllerViewButton } from "./ControllerView";

const NONE = "__none__";

const targetValue = (t: SurfaceTarget | null) => (!t ? NONE : JSON.stringify(t));

function targetOptions(strip: SurfaceStrip) {
  const opts: { value: string; label: string }[] = [{ value: NONE, label: "Not used" }];
  for (const g of SURFACE_GROUPS) opts.push({ value: targetValue({ type: "group", groups: [g] }), label: `${GROUP_LABEL[g]} (all playing)` });
  opts.push({ value: targetValue({ type: "group", groups: ["voice", "video"] }), label: "Voice + Video sound (all playing)" });
  opts.push({ value: targetValue({ type: "group", groups: ["sfx", "other"] }), label: "Effects + Other sounds (all playing)" });
  opts.push({ value: targetValue({ type: "master" }), label: "Master (everything)" });
  for (const sp of SPEAKERS) opts.push({ value: targetValue({ type: "speaker", speaker: sp.id }), label: `${sp.label} speaker (everything sent to it)` });
  for (let i = 0; i < 8; i++) opts.push({ value: targetValue({ type: "slot", index: i }), label: `Playing #${i + 1}` });
  const playing = liveAudioSources();
  for (const s of playing) opts.push({ value: targetValue({ type: "source", key: s.key, name: s.name }), label: `Only: ${s.name}` });
  const cur = targetValue(strip.target);
  if (!opts.some((o) => o.value === cur)) opts.push({ value: cur, label: targetLabel(strip.target) });
  return opts;
}

function uniq(a: string[]) {
  return [...new Set(a.filter(Boolean))];
}

export function FaderControllerPanel() {
  const { settings, status, error, learning, lastIn } = useSurface();
  const io = useIo();
  const [view, setView] = useState<SurfaceStripView[]>(() => surfaceView());
  useEffect(() => {
    const h = setInterval(() => setView(surfaceView()), 250);
    return () => clearInterval(h);
  }, []);
  // Leaving the page stops a learn that was waiting.
  useEffect(() => () => learnSurfaceControl(null), []);
  const suggestedIn = suggestSurfacePort(io.midiInputs);
  const suggestedOut = suggestSurfacePort(io.midiOutputs);
  const byId = new Map(view.map((v) => [v.id, v]));
  const ok = status === "open";

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2">
        <span className={cn("flex w-fit items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium", ok ? "bg-preview/15 text-preview" : status === "error" ? "bg-destructive/15 text-destructive" : "bg-muted text-muted-foreground")}>
          <span className={cn("inline-block size-2 rounded-full", ok ? "bg-preview" : status === "error" ? "bg-destructive" : "bg-muted-foreground/40")} /> {status}
        </span>
        {lastIn && Date.now() - lastIn.at < 5000 && <span className="font-mono text-[11.5px] text-muted-foreground">in: {lastIn.text}</span>}
        <ControllerViewButton className="ml-auto" withLabel />
        <Button size="sm" variant="ghost" className="rounded-lg" onClick={() => void refreshMidiPorts()}>
          Refresh ports
        </Button>
      </div>

      <Row
        label="Fader controller on"
        hint="Ride the levels of what is playing on the live wall from a MIDI controller's faders: the same levels as Show Mode → Live audio, saved with the show."
        checked={settings.enabled}
        onChange={(v) =>
          updateSurfaceSettings((s) => {
            s.enabled = v;
            // First time on with a STARRYCTRL plugged in: pick its port.
            if (v && !s.input && suggestedIn) s.input = suggestedIn;
            if (v && !s.output && suggestedOut) s.output = suggestedOut;
          })
        }
      />

      <div className="grid gap-3 sm:grid-cols-2">
        <label className="flex min-w-0 flex-col gap-1.5">
          <span className="text-[12px] font-medium text-muted-foreground">Controller input</span>
          <SelectBox
            className="h-9 rounded-lg text-[13px]"
            value={settings.input ?? NONE}
            onChange={(v) => updateSurfaceSettings((s) => void (s.input = v === NONE ? null : v))}
            options={[{ value: NONE, label: "— none —" }, ...uniq([...io.midiInputs, ...(settings.input ? [settings.input] : [])]).map((n) => ({ value: n, label: n }))]}
          />
        </label>
        <label className="flex min-w-0 flex-col gap-1.5">
          <span className="text-[12px] font-medium text-muted-foreground">Controller output (lights)</span>
          <SelectBox
            className="h-9 rounded-lg text-[13px]"
            value={settings.output ?? NONE}
            onChange={(v) => updateSurfaceSettings((s) => void (s.output = v === NONE ? null : v))}
            options={[{ value: NONE, label: "— none —" }, ...uniq([...io.midiOutputs, ...(settings.output ? [settings.output] : [])]).map((n) => ({ value: n, label: n }))]}
          />
        </label>
      </div>
      {error && <p className="text-[12px] text-destructive">{error}</p>}

      <div className="grid gap-3 sm:grid-cols-2">
        <Row
          label="Pickup"
          hint="After the level changed elsewhere (a new sound, the screen, the master), a fader takes over only once it reaches the level, so the sound never jumps. Its light shows it is not there yet."
          checked={settings.pickup}
          onChange={(v) => updateSurfaceSettings((s) => void (s.pickup = v))}
        />
        <Row label="Lights follow the levels" hint="Send each strip's level and its Mute / Solo state back to the controller." checked={settings.feedback} onChange={(v) => updateSurfaceSettings((s) => void (s.feedback = v))} />
      </div>

      <div className="rounded-lg border border-border/70">
        <div className="grid grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)_minmax(0,1fr)_minmax(0,0.9fr)_minmax(0,0.9fr)_minmax(0,0.9fr)_1.5rem] items-center gap-2 border-b border-border/70 px-3 py-2 text-[11.5px] font-medium text-muted-foreground">
          <span>Rides</span>
          <span>Now</span>
          <span>Level</span>
          <span>Mute</span>
          <span>Solo</span>
          <span title="Lit while the strip has sound playing">Light</span>
          <span />
        </div>
        {settings.strips.map((strip) => (
          <StripRow key={strip.id} strip={strip} view={byId.get(strip.id)} learning={learning?.stripId === strip.id && learning.slot !== "button" ? learning.slot : null} />
        ))}
        <div className="flex items-center gap-2 px-3 py-2">
          <Button
            size="sm"
            variant="ghost"
            className="h-7 gap-1 rounded-lg text-[12px]"
            onClick={() =>
              updateSurfaceSettings((s) => {
                let n = s.strips.length + 1;
                while (s.strips.some((x) => x.id === `strip${n}`)) n++;
                s.strips.push({ id: `strip${n}`, target: null, level: null, mute: null, solo: null, active: null });
              })
            }
          >
            <Plus className="size-3.5" /> Add strip
          </Button>
          <Button
            size="sm"
            variant="ghost"
            className="ml-auto h-7 gap-1 rounded-lg text-[12px] text-muted-foreground"
            title="Faders 1-5 = music, ambience, voice + video sound, effects, other sounds; fader 8 = master; knobs 1-8 = each source playing; Mute, Solo and a light (□) per fader; Play = GO, Record (●) = take live, Up / Down = scenes (SHIFT sends nothing)."
            onClick={() =>
              updateSurfaceSettings((s) => {
                s.strips = defaultSurfaceStrips();
                s.buttons = defaultSurfaceButtons();
              })
            }
          >
            <RotateCcw className="size-3.5" /> STARRYCTRL layout
          </Button>
        </div>
      </div>

      <ButtonsTable buttons={settings.buttons} learning={learning?.slot === "button" ? learning.stripId : null} />

      <p className="text-[12px] leading-relaxed text-muted-foreground">
        Donner STARRYCTRL: keep it in DAW mode (Shift + ◀ / ▶ switches modes). It shows two ports that send the same thing; choose one of them for both input and output. A strip over several sounds moves them together and keeps their balance; its level is the loudest of them. Knobs nudge a level (no pickup needed). A GO button only fires when the next cue waits for GO, never an AUTO cue, and its light (and R on strip 1) shows when it would (GO on screen is not held back). Learn: click it, then move or press the control. Mute and solo set levels to 0, like the mute on the Live audio panel; solo gives the others back when released. This setup belongs to this computer, not the show.
      </p>
    </div>
  );
}

function Row({ label, hint, checked, onChange }: { label: string; hint?: ReactNode; checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <div className="flex items-center justify-between gap-4 rounded-lg border border-border/70 bg-card/40 px-4 py-3">
      <div className="min-w-0">
        <div className="text-[13px] font-medium">{label}</div>
        {hint && <div className="mt-0.5 text-[12px] text-muted-foreground">{hint}</div>}
      </div>
      <Switch checked={checked} onCheckedChange={onChange} />
    </div>
  );
}

function StripRow({ strip, view, learning }: { strip: SurfaceStrip; view: SurfaceStripView | undefined; learning: SurfaceSlot | null }) {
  const now = !view || view.level === null ? "—" : `${Math.round(view.level * 100)}%${view.sources.length > 1 ? ` · ${view.sources.length} sounds` : ""}`;
  const waiting = view && view.level !== null && !view.pickedUp;
  return (
    <div className="grid grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)_minmax(0,1fr)_minmax(0,0.9fr)_minmax(0,0.9fr)_minmax(0,0.9fr)_1.5rem] items-center gap-2 border-b border-border/40 px-3 py-1.5">
      <SelectBox
        className="h-7 rounded-md text-[12px]"
        value={targetValue(strip.target)}
        onChange={(v) => updateSurfaceSettings((s) => void (s.strips.find((x) => x.id === strip.id)!.target = v === NONE ? null : normalizeTarget(JSON.parse(v))))}
        options={targetOptions(strip)}
      />
      <div className="min-w-0 text-[12px] leading-tight">
        <div className={cn("truncate tabular", view?.muted ? "text-live" : view?.level === null ? "text-muted-foreground" : "text-foreground")} title={view?.sources.map((s) => `${s.name}: ${Math.round(s.level * 100)}%`).join("\n")}>
          {view?.muted ? "muted" : now}
          {view?.soloed && <span className="ml-1 text-armed">solo</span>}
        </div>
        {waiting && view.fader !== null && <div className="truncate text-[11px] text-armed">fader {Math.round(view.fader * 100)}%: move to {Math.round(view.level! * 100)}%</div>}
      </div>
      <ControlCell strip={strip} slot="level" learning={learning === "level"} />
      <ControlCell strip={strip} slot="mute" learning={learning === "mute"} />
      <ControlCell strip={strip} slot="solo" learning={learning === "solo"} />
      <ControlCell strip={strip} slot="active" learning={learning === "active"} />
      <Button
        size="icon"
        variant="ghost"
        className="size-6 text-muted-foreground"
        title="Remove this strip"
        onClick={() => updateSurfaceSettings((s) => void (s.strips = s.strips.filter((x) => x.id !== strip.id)))}
      >
        <Trash2 className="size-3.5" />
      </Button>
    </div>
  );
}

function ControlCell({ strip, slot, learning }: { strip: SurfaceStrip; slot: SurfaceSlot; learning: boolean }) {
  const c = strip[slot];
  return (
    <div className="flex min-w-0 items-center gap-0.5">
      <Button
        size="sm"
        variant={learning ? "default" : "ghost"}
        className={cn("h-7 min-w-0 flex-1 justify-start gap-1 rounded-md px-1.5 text-[11.5px]", !c && !learning && "text-muted-foreground")}
        title={learning ? "Move or press the control on the controller (click to stop)" : "Learn: click, then move or press the control"}
        onClick={() => learnSurfaceControl(learning ? null : strip.id, slot)}
      >
        <Wand2 className="size-3 shrink-0" />
        <span className="truncate">{learning ? "Move it…" : controlLabel(c)}</span>
      </Button>
      {c && !learning && (
        <Button size="icon" variant="ghost" className="size-6 shrink-0 text-muted-foreground" title="Clear" onClick={() => updateSurfaceSettings((s) => void (s.strips.find((x) => x.id === strip.id)![slot] = null))}>
          <X className="size-3" />
        </Button>
      )}
    </div>
  );
}

/** Show actions a button can run (the ones that need no scene). */
const BUTTON_ACTIONS: IoAction[] = [
  { type: "go" },
  { type: "back" },
  { type: "takeSelected" },
  { type: "takeNext" },
  { type: "selectNext" },
  { type: "selectPrev" },
  { type: "blackout", on: "toggle" },
  { type: "standby", on: "toggle" },
  { type: "freeze", op: "toggle" },
];

function ButtonsTable({ buttons, learning }: { buttons: SurfaceButton[]; learning: string | null }) {
  const options = BUTTON_ACTIONS.map((a) => ({ value: JSON.stringify(a), label: describeIoAction(a) }));
  return (
    <div className="rounded-lg border border-border/70">
      <div className="grid grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)_1.5rem] items-center gap-2 border-b border-border/70 px-3 py-2 text-[11.5px] font-medium text-muted-foreground">
        <span>Button runs</span>
        <span>Button</span>
        <span />
      </div>
      {buttons.map((b) => {
        const value = JSON.stringify(b.action);
        const opts = options.some((o) => o.value === value) ? options : [...options, { value, label: describeIoAction(b.action) }];
        const isLearning = learning === b.id;
        return (
          <div key={b.id} className="grid grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)_1.5rem] items-center gap-2 border-b border-border/40 px-3 py-1.5">
            <SelectBox className="h-7 rounded-md text-[12px]" value={value} onChange={(v) => updateSurfaceSettings((s) => void (s.buttons.find((x) => x.id === b.id)!.action = JSON.parse(v)))} options={opts} />
            <Button
              size="sm"
              variant={isLearning ? "default" : "ghost"}
              className={cn("h-7 min-w-0 justify-start gap-1 rounded-md px-1.5 text-[11.5px]", !b.control && !isLearning && "text-muted-foreground")}
              title={isLearning ? "Press the button on the controller (click to stop)" : "Learn: click, then press the button"}
              onClick={() => learnSurfaceControl(isLearning ? null : b.id, "button")}
            >
              <Wand2 className="size-3 shrink-0" />
              <span className="truncate">{isLearning ? "Press it…" : controlLabel(b.control)}</span>
            </Button>
            <Button size="icon" variant="ghost" className="size-6 text-muted-foreground" title="Remove this button" onClick={() => updateSurfaceSettings((s) => void (s.buttons = s.buttons.filter((x) => x.id !== b.id)))}>
              <Trash2 className="size-3.5" />
            </Button>
          </div>
        );
      })}
      <div className="px-3 py-2">
        <Button
          size="sm"
          variant="ghost"
          className="h-7 gap-1 rounded-lg text-[12px]"
          onClick={() =>
            updateSurfaceSettings((s) => {
              let n = s.buttons.length + 1;
              while (s.buttons.some((x) => x.id === `button${n}`)) n++;
              s.buttons.push({ id: `button${n}`, control: null, action: { type: "go" } });
            })
          }
        >
          <Plus className="size-3.5" /> Add button
        </Button>
      </div>
    </div>
  );
}
