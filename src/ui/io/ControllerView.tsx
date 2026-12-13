// The fader controller on screen: a picture of the STARRYCTRL with what every knob, fader and button does
// right now, the level each strip rides, where the hardware fader sits (pickup) and which lights are on.
// View only; it floats over the app (not modal) so the show can run while it is open.

import { useEffect, useState } from "react";
import { SlidersHorizontal } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import { describeIoAction } from "@/engine/operator";
import { STARRYCTRL, stripLabel, surfaceGoReady, surfaceView, useSurface, type SurfaceControl, type SurfaceSettings, type SurfaceStrip, type SurfaceStripView } from "@/engine/surface";
import { useShow } from "@/store/show";

/** Open the picture: an icon button (Live audio panel, Settings). */
export function ControllerViewButton({ className, withLabel }: { className?: string; withLabel?: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        variant="ghost"
        size="sm"
        className={cn("h-6 gap-1 px-1.5 text-[12px] text-muted-foreground", className)}
        title="Fader controller: what each knob, fader and button does"
        onClick={() => setOpen(true)}
      >
        <SlidersHorizontal className="size-3.5" />
        {withLabel && "Show controller"}
      </Button>
      <ControllerView open={open} onOpenChange={setOpen} />
    </>
  );
}

const same = (c: SurfaceControl | null, type: SurfaceControl["type"], channel: number, n?: number) =>
  !!c && c.type === type && c.channel === channel && (c.type === "pitchbend" || (c.type === "cc" ? c.cc === n : c.note === n));

type Binding = { kind: "level" | "mute" | "solo" | "active"; strip: SurfaceStrip } | { kind: "button"; label: string; go: boolean } | { kind: "goLight" } | null;

function bindingOf(s: SurfaceSettings, type: SurfaceControl["type"], channel: number, n?: number): Binding {
  for (const strip of s.strips) for (const kind of ["level", "mute", "solo", "active"] as const) if (same(strip[kind], type, channel, n)) return { kind, strip };
  const b = s.buttons.find((x) => same(x.control, type, channel, n));
  if (b) return { kind: "button", label: describeIoAction(b.action), go: b.action.type === "go" };
  return same(s.goLight, type, channel, n) ? { kind: "goLight" } : null;
}

/** Colour of what a strip rides (the Live audio panel's colours). */
function tone(strip: SurfaceStrip | undefined): string {
  const t = strip?.target;
  if (!t) return "text-muted-foreground";
  if (t.type === "master") return "text-live";
  if (t.type === "speaker") return "text-cyan-400";
  if (t.type === "group") {
    const g = t.groups[0];
    return g === "music" ? "text-violet-400" : g === "voice" ? "text-sky-400" : g === "ambience" ? "text-emerald-400" : g === "sfx" ? "text-orange-400" : g === "video" ? "text-armed" : "text-foreground/80";
  }
  return "text-foreground/80";
}

const pct = (v: number | null | undefined) => (v === null || v === undefined ? "—" : `${Math.round(v * 100)}%`);

export function ControllerView({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const { settings, status, lastIn } = useSurface();
  const [view, setView] = useState<SurfaceStripView[]>([]);
  useEffect(() => {
    if (!open) return;
    setView(surfaceView());
    const h = setInterval(() => setView(surfaceView()), 150);
    return () => clearInterval(h);
  }, [open]);
  // Re-read with the 150 ms view refresh: an AUTO cue becomes a GO cue as time passes.
  useShow((s) => s.program.runtime?.cuePointer);
  const goReady = open && surfaceGoReady();
  const byId = new Map(view.map((v) => [v.id, v]));
  const vOf = (b: Binding) => (b && b.kind !== "button" && b.kind !== "goLight" ? byId.get(b.strip.id) : undefined);

  return (
    <Dialog open={open} onOpenChange={onOpenChange} modal={false}>
      <DialogContent
        className="top-auto bottom-4 translate-y-0 gap-3 border-border bg-[#141416] p-4 sm:max-w-[960px]"
        onInteractOutside={(e) => e.preventDefault()}
        onOpenAutoFocus={(e) => e.preventDefault()}
      >
        <div className="flex items-center gap-2 pr-8">
          <DialogTitle className="text-[13px] font-semibold tracking-wide">Fader controller</DialogTitle>
          <span className={cn("rounded-full px-2 py-0.5 text-[11px]", !settings.enabled ? "bg-muted text-muted-foreground" : status === "open" ? "bg-preview/15 text-preview" : "bg-destructive/15 text-destructive")}>
            {!settings.enabled ? "off" : status}
          </span>
          <span className="text-[11.5px] text-muted-foreground">{settings.pickup ? "Pickup on: a fader moves the sound once it reaches the level (amber = not there yet)." : "Pickup off: faders move the sound at once."}</span>
          {lastIn && Date.now() - lastIn.at < 3000 && <span className="ml-auto font-mono text-[11px] text-muted-foreground">{lastIn.text}</span>}
        </div>

        <div className="grid grid-cols-[repeat(8,minmax(0,1fr))_4.5rem] gap-2 rounded-xl border border-white/5 bg-black/40 p-3">
          {Array.from({ length: 8 }, (_, i) => {
            const fader = bindingOf(settings, "pitchbend", i);
            const knob = bindingOf(settings, "cc", 0, STARRYCTRL.knobCc + i);
            const fv = vOf(fader);
            const kv = vOf(knob);
            const fStrip = fader && fader.kind !== "button" && fader.kind !== "goLight" ? fader.strip : undefined;
            const kStrip = knob && knob.kind !== "button" && knob.kind !== "goLight" ? knob.strip : undefined;
            const waiting = !!fv && fv.level !== null && !fv.pickedUp;
            const keys = [
              { tag: "M", n: STARRYCTRL.mute + i, lit: "bg-amber-400 text-black" },
              { tag: "S", n: STARRYCTRL.solo + i, lit: "bg-sky-500 text-white" },
              { tag: "R", n: STARRYCTRL.rec + i, lit: "bg-red-500 text-white" },
              { tag: "□", n: STARRYCTRL.select + i, lit: "bg-white text-black" },
            ];
            return (
              <div key={i} className="flex min-w-0 flex-col items-center gap-1.5">
                {/* Knob */}
                <div className="relative size-9 rounded-full border border-white/15 bg-neutral-800" title={kStrip ? `Knob ${i + 1}: ${stripLabel(kStrip)}${kv?.sources[0] ? ` — ${kv.sources[0].name}` : ""}` : `Knob ${i + 1}: not used`}>
                  {kv?.level !== null && kv?.level !== undefined && (
                    <div className="absolute inset-0 rounded-full" style={{ background: `conic-gradient(from 225deg, rgb(167 139 250) ${kv.level * 270}deg, transparent 0)`, mask: "radial-gradient(circle, transparent 55%, black 56%)", WebkitMask: "radial-gradient(circle, transparent 55%, black 56%)" }} />
                  )}
                </div>
                <div className="h-7 w-full text-center text-[10px] leading-tight">
                  <div className={cn("truncate", kv?.sources.length ? "text-foreground/85" : "text-muted-foreground/60")}>{kStrip ? (kv?.sources[0]?.name ?? stripLabel(kStrip)) : "—"}</div>
                  <div className="tabular text-muted-foreground">{kv?.level !== null && kv ? pct(kv.level) : ""}</div>
                </div>
                {/* Fader light: green = the fader is on the level, amber = move it there first */}
                <div className={cn("h-1.5 w-8 rounded-full", !fv || fv.level === null ? "bg-white/10" : waiting ? "animate-pulse bg-amber-400" : "bg-emerald-400")} />
                <div className="flex w-full items-stretch justify-center gap-1.5">
                  {/* Fader */}
                  <div className="relative h-36 w-7 rounded-md bg-neutral-900 ring-1 ring-white/10" title={fStrip ? `Fader ${i + 1}: ${stripLabel(fStrip)}` : `Fader ${i + 1}: not used`}>
                    {fv?.level !== null && fv && <div className={cn("absolute inset-x-1 bottom-1 rounded-sm opacity-60", fv.muted ? "bg-live" : "bg-current", tone(fStrip))} style={{ height: `calc(${fv.level * 100}% - 0.5rem)` }} />}
                    {fv?.fader !== null && fv && <div className="absolute inset-x-0 h-2 rounded-sm bg-neutral-200 shadow" style={{ bottom: `calc(${fv.fader * 100}% - 0.25rem)`, transform: "translateY(50%)" }} />}
                  </div>
                  <div className="flex flex-col justify-between">
                    {keys.map((k) => {
                      const b = bindingOf(settings, "note", 0, k.n);
                      const v = vOf(b);
                      const lit = !!b && (b.kind === "goLight" ? goReady : b.kind === "mute" ? !!v?.muted : b.kind === "solo" ? !!v?.soloed : b.kind === "active" ? !!v?.sources.length : false);
                      const what = !b ? "not used" : b.kind === "button" ? b.label : b.kind === "goLight" ? "lit while the next cue waits for GO" : `${b.kind === "active" ? "lit while it plays" : b.kind} · ${stripLabel(b.strip)}`;
                      return (
                        <div key={k.tag} title={`${k.tag} ${i + 1}: ${what}`} className={cn("flex size-6 items-center justify-center rounded text-[10px] font-bold", lit ? k.lit : b ? "bg-neutral-700 text-neutral-300" : "bg-neutral-800 text-neutral-600")}>
                          {k.tag}
                        </div>
                      );
                    })}
                  </div>
                </div>
                <div className="w-full text-center text-[11px] leading-tight">
                  <div className={cn("truncate font-semibold", tone(fStrip))}>{fStrip ? stripLabel(fStrip) : "—"}</div>
                  <div className="tabular text-muted-foreground">{fv?.muted ? "muted" : fv?.level !== null && fv ? pct(fv.level) : "no sound"}</div>
                  {waiting && fv?.fader !== null && fv && <div className="truncate text-[10px] text-amber-400">fader {pct(fv.fader)}</div>}
                </div>
              </div>
            );
          })}
          {/* SHIFT */}
          <div className="flex flex-col items-center justify-start gap-1 pt-1">
            <div className="flex min-w-0 flex-col items-center gap-0.5 rounded-md border border-white/5 bg-neutral-900 px-1 py-1 text-center" title="SHIFT sends nothing to the app: the controller keeps it for its own combinations (Shift + ◀ / ▶ switches modes).">
              <span className="text-[9.5px] uppercase tracking-wide text-muted-foreground">Shift</span>
              <span className="w-full truncate text-[11px] text-muted-foreground/50">controller's own</span>
            </div>
          </div>
        </div>

        <div className="grid grid-cols-11 gap-1.5">
          {STARRYCTRL.keys.map((k) => (
            <KeyCap key={k.note} name={k.name} binding={bindingOf(settings, "note", 0, k.note)} goReady={goReady} />
          ))}
        </div>
      </DialogContent>
    </Dialog>
  );
}

function KeyCap({ name, binding, goReady }: { name: string; binding: Binding; goReady: boolean }) {
  const label = !binding ? "—" : binding.kind === "button" ? binding.label : binding.kind === "goLight" ? "GO ready light" : `${binding.kind} · ${stripLabel(binding.strip)}`;
  const lit = (binding?.kind === "button" && binding.go && goReady) || (binding?.kind === "goLight" && goReady);
  return (
    <div className={cn("flex min-w-0 flex-col items-center gap-0.5 rounded-md border px-1 py-1 text-center", lit ? "border-emerald-400/70 bg-emerald-500/15" : binding ? "border-white/15 bg-neutral-800" : "border-white/5 bg-neutral-900")} title={`${name}: ${label}`}>
      <span className="text-[9.5px] uppercase tracking-wide text-muted-foreground">{name}</span>
      <span className={cn("w-full truncate text-[11px] font-medium", binding ? "text-foreground" : "text-muted-foreground/50")}>{label}</span>
    </div>
  );
}
