import { AlertTriangle, Lightbulb, Mic, Radio, StickyNote, Volume2, type LucideIcon } from "lucide-react";
import type { CueBadge as Badge } from "@/core/types";
import { cueKindLabel, type CueDestination, type CueKind } from "@/core/cueKind";
import { cn } from "@/lib/utils";
import { Tip } from "./kit";

export const BADGE_INFO: Record<Exclude<Badge, "none">, { icon: LucideIcon; label: string }> = {
  lights: { icon: Lightbulb, label: "Lights" },
  mics: { icon: Mic, label: "Mics" },
  signal: { icon: Radio, label: "MIDI / OSC" },
  sound: { icon: Volume2, label: "Sound" },
  note: { icon: StickyNote, label: "Note" },
  warning: { icon: AlertTriangle, label: "Warning" },
};

export const DESTINATION_ICON: Record<CueDestination, LucideIcon> = { lights: Lightbulb, mics: Mic, signal: Radio };

/**
 * The big badge of a cue that changes nothing on the wall (only sends lights / mic cues), or one set by hand:
 * the size of the cue's play button, in the off-wall colour, one icon per destination.
 */
export function CueBadgeTile({ kind, size = "lg", className }: { kind: CueKind; size?: "lg" | "sm"; className?: string }) {
  if (!kind.badge) return null;
  // An automatic badge shows every destination (lights + mics); a hand-set one shows just its own icon.
  const icons: LucideIcon[] = !kind.manual && kind.externalOnly ? kind.sends.map((d) => DESTINATION_ICON[d]) : [BADGE_INFO[kind.badge as Exclude<Badge, "none">].icon];
  const warn = kind.badge === "warning";
  const tip = kind.manual ? `${BADGE_INFO[kind.badge as Exclude<Badge, "none">].label} (set on the cue). ${cueKindLabel(kind)}` : cueKindLabel(kind);
  return (
    <Tip label={tip}>
      <span
        aria-label={tip}
        className={cn(
          "flex shrink-0 items-center justify-center rounded-lg border",
          size === "lg" ? "h-9 min-w-9 gap-1 px-1.5" : "h-6 min-w-6 gap-0.5 px-1",
          warn ? "border-armed/60 bg-armed/15 text-armed" : "border-offwall/60 bg-offwall/15 text-offwall",
          className,
        )}
      >
        {icons.map((I, k) => (
          <I key={k} className={size === "lg" ? "size-5" : "size-3.5"} />
        ))}
      </span>
    </Tip>
  );
}
