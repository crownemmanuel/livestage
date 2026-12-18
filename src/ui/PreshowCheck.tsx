// Pre-show check: the dialog that starts it (More → Pre-show check…) and the top-bar banner while it runs.

import { useEffect, useState } from "react";
import { ListChecks, Square } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { now } from "@/core/clock";
import { sceneCodes } from "@/core/groups";
import { useProject } from "@/store/project";
import { setPreshowGap, startPreshowCheck, stopPreshowCheck, usePreshowCheck } from "@/engine/preshowCheck";
import { NumberField, SelectField } from "./fields";
import { Tip } from "./kit";

const TOP = "__top";

export function PreshowCheckDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (v: boolean) => void }) {
  const gap = usePreshowCheck((s) => s.gap);
  const running = usePreshowCheck((s) => s.on);
  const project = useProject((s) => s.project);
  const [from, setFrom] = useState(TOP);
  const codes = sceneCodes(project);
  const options = [{ value: TOP, label: "Top of the show" }, ...project.scenes.filter((s) => !s.skip).map((s) => ({ value: s.id, label: `${codes.get(s.id) ?? s.number} ${s.name}` }))];
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Pre-show check</DialogTitle>
          <DialogDescription>
            Plays the show on the live wall by itself, top to bottom. Automatic cues fire as they would in the show; each GO cue and each next scene goes once what is playing has finished, plus the wait below. Lights, sound and mics get their cues too.
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-3">
          <NumberField label="Wait before GO (s)" value={gap} min={0} max={600} step={0.5} onChange={setPreshowGap} />
          <SelectField label="Start at" value={from} onChange={setFrom} options={options} />
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            variant="destructive"
            onClick={() => {
              onOpenChange(false);
              void startPreshowCheck({ fromSceneId: from === TOP ? null : from });
            }}
          >
            <ListChecks /> {running ? "Restart check" : "Start check"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Shown in the top bar while the check runs, and for a minute after it ends. */
export function PreshowCheckBanner() {
  const s = usePreshowCheck();
  const [, force] = useState(0);
  const recent = !s.on && s.finishedAt != null && Date.now() - s.finishedAt < 60000;
  useEffect(() => {
    if (!s.on && !recent) return;
    const h = setInterval(() => force((n) => n + 1), 250);
    return () => clearInterval(h);
  }, [s.on, recent]);
  if (!s.on && !recent) return null;
  const left = s.nextAt != null ? Math.max(0, (s.nextAt - now()) / 1000) : null;
  const tip = s.issues.length ? `To look at:\n${s.issues.join("\n")}` : s.on || s.status !== "finished" ? "No problems so far" : "Every cue fired";
  return (
    <Tip label={tip} side="bottom">
      <span className={`flex max-w-[460px] items-center gap-2 rounded-full border px-2.5 py-1 text-[12px] font-semibold ${s.on ? "border-live/60 text-live" : "border-border text-muted-foreground"}`}>
        <ListChecks className="size-3.5 shrink-0" />
        <span className="min-w-0 truncate">{s.on ? s.status : `Pre-show check ${s.status}`}</span>
        {s.on && left != null && <span className="font-key shrink-0 whitespace-nowrap tabular">{left.toFixed(1)} s</span>}
        {s.issues.length > 0 && <span className="rounded-full bg-armed px-1.5 text-black">{s.issues.length}</span>}
        {s.on && (
          <button type="button" onClick={() => stopPreshowCheck()} className="flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full bg-live px-2 text-white">
            <Square className="size-3" /> Stop
          </button>
        )}
      </span>
    </Tip>
  );
}
