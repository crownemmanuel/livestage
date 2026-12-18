import { useEffect, useState } from "react";
import {
  AlertTriangle,
  Bot,
  Check,
  CircleArrowUp,
  Cloud,
  FileDown,
  FileUp,
  History,
  ListChecks,
  Loader2,
  MonitorCog,
  MonitorPlay,
  MonitorX,
  Moon,
  MoreHorizontal,
  PackageOpen,
  PackagePlus,
  PencilRuler,
  Power,
  RotateCcw,
  Save,
  Settings as SettingsIcon,
  TvMinimalPlay,
  Timer,
  Armchair,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import { closeOutputWindow, exportProject, importProject, openOutputWindow } from "@/core/platform";
import { useProject, NO_ITEMS } from "@/store/project";
import { useShow } from "@/store/show";
import { useIo } from "@/engine/io";
import { clearLiveState } from "@/engine/persist";
import { OutputSettingsDialog } from "./OutputSettings";
import { SettingsDialog } from "./io/IoDialog";
import { ShowPackageDialog, startPackageExport, startPackageImport, startShowFileImport } from "./ShowPackage";
import { CloudSyncDialog } from "./CloudSync";
import { PreshowCheckBanner, PreshowCheckDialog } from "./PreshowCheck";
import { getErrors, onErrors } from "./ErrorBoundary";
import { RoundToggle, Tip, ToolbarButton } from "./kit";
import { now } from "@/core/clock";
import { formatClock, timerLeft } from "@/core/timers";
import { useAgent } from "@/agent/bridge";
import { openUpdates, useUpdater } from "@/engine/updater";
import { UpdateDialog } from "./Updates";
import { QuickActionsButton } from "./show/QuickActionsButton";

export function TopBar() {
  const mode = useProject((s) => s.mode);
  const name = useProject((s) => s.project.name);
  const dirty = useProject((s) => s.dirty);
  const savedAt = useProject((s) => s.savedAt);
  const saveProblem = useProject((s) => s.saveError);
  const loadProblem = useProject((s) => s.loadProblem);
  const saveError = saveProblem ?? loadProblem;
  const blackout = useShow((s) => !!s.program.blackout?.on);
  const standby = useShow((s) => s.program.standby);
  const outputLost = useShow((s) => !!s.outputLostAt);
  const midiStatus = useIo((s) => s.midiStatus);
  const oscStatus = useIo((s) => s.oscStatus);
  const ioErr = useIo((s) => s.midiStatus === "error" || s.oscStatus === "error");
  const [settings, setSettings] = useState(false);
  const [io, setIo] = useState(false);
  const [cloud, setCloud] = useState(false);
  const [check, setCheck] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);
  const [errCount, setErrCount] = useState(() => getErrors().length);
  useEffect(() => onErrors(() => setErrCount(getErrors().length)), []);
  const ioOn = midiStatus === "open" || oscStatus === "listening";
  const updateVersion = useUpdater((s) => s.available?.version ?? null);

  return (
    <header className="flex h-[60px] shrink-0 items-center gap-2 border-b border-border bg-card px-2">
      <div className="flex items-center gap-2 pl-1 pr-2">
        <img src="/branding/app-icon.png" alt="LiveStage" className="size-8 shrink-0 object-contain" width={32} height={32} />
        <div className="hidden leading-tight xl:block">
          <div className="font-key text-[14px] font-bold">LiveStage</div>
          <div className="max-w-[180px] truncate text-[11px] text-muted-foreground">{name}</div>
        </div>
      </div>

      <div className="flex items-center gap-0.5 border-l border-border pl-2">
        <ToolbarButton icon={<TvMinimalPlay />} label="Show" active={mode === "show"} onClick={() => useProject.getState().setMode("show")} tip="Run the show: preview, take live, fire cues" />
        <ToolbarButton icon={<PencilRuler />} label="Build" active={mode === "builder"} onClick={() => useProject.getState().setMode("builder")} tip="Build scenes: components, cues, camera. Edits only touch the preview." />
        <ToolbarButton icon={<Armchair />} label="Room" active={mode === "room"} onClick={() => useProject.getState().setMode("room")} tip="See a scene or an image on the wall in a photo of the room (preview only)" />
      </div>

      {/* Wall warnings only (what is on air shows on the Program monitor). */}
      <div className="mx-auto flex min-w-0 items-center gap-2">
        {blackout && (
          <Tip label="The wall is blacked out" side="bottom">
            <span className="grid size-7 place-items-center rounded-full bg-armed text-black">
              <Moon className="size-3.5" />
            </span>
          </Tip>
        )}
        <RestoredBadge />
        <PreshowCheckBanner />
        {outputLost && (
          <span className="flex items-center gap-1.5 rounded-full bg-destructive px-2.5 py-1 text-[12px] font-semibold text-white">
            <AlertTriangle className="size-3.5" /> Output lost, reopening
          </span>
        )}
      </div>

      <div className="flex items-center gap-0.5">
        <ToolbarButton icon={<MonitorCog />} label="Screens" onClick={() => setSettings(true)} tip="Wall size, output display, standby picture, safe area" />
        <ToolbarButton
          icon={<SettingsIcon className={cn(ioErr ? "text-destructive" : ioOn && "text-preview")} />}
          label="Settings"
          onClick={() => setIo(true)}
          tip={`Lighting console, MIDI / OSC, audio output${ioOn ? `: ${[midiStatus === "open" && "MIDI", oscStatus === "listening" && "OSC"].filter(Boolean).join(" + ")} on` : ""}`}
        />
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button type="button" className="relative flex h-12 min-w-[50px] flex-col items-center justify-center gap-0.5 rounded-md px-2 text-[11px] font-medium text-muted-foreground hover:bg-accent hover:text-foreground [&_svg]:size-[18px]">
              <MoreHorizontal />
              <span className="leading-none">More</span>
              {updateVersion && <span className="absolute right-2.5 top-2 size-2 rounded-full bg-preview" aria-label={`Version ${updateVersion} is available`} />}
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onClick={() => void useProject.getState().save()}>
              <Save /> Save now
            </DropdownMenuItem>
            <DropdownMenuItem onClick={() => void exportProject(useProject.getState().project)}>
              <FileDown /> Export show file…
            </DropdownMenuItem>
            <DropdownMenuItem
              onClick={async () => {
                const p = await importProject();
                if (p) await startShowFileImport(p);
              }}
            >
              <FileUp /> Import show file…
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem onClick={() => void startPackageExport()}>
              <PackagePlus /> Export show package (with media)…
            </DropdownMenuItem>
            <DropdownMenuItem onClick={() => void startPackageImport()}>
              <PackageOpen /> Import show package…
            </DropdownMenuItem>
            <DropdownMenuItem onClick={() => setCloud(true)}>
              <Cloud /> Cloud sync…
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem onClick={() => setCheck(true)}>
              <ListChecks /> Pre-show check…
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              onClick={() => {
                useShow.getState().setStandby(true);
                clearLiveState();
              }}
            >
              <MonitorX /> Forget live state (fresh start)
            </DropdownMenuItem>
            <DropdownMenuItem onClick={() => setConfirmReset(true)}>
              <RotateCcw /> Reset to demo show…
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem onClick={openUpdates}>
              <CircleArrowUp className={cn(updateVersion && "text-preview")} /> {updateVersion ? `Update to version ${updateVersion}…` : "Check for updates…"}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      <div className="flex items-center gap-1.5 border-l border-border pl-2.5">
        <OutputToggle />
        <RoundToggle on={blackout} tone="armed" label="Blackout" icon={<Moon />} tip="Fade the whole wall to black, and back (Shift+B)" onClick={() => useShow.getState().setBlackout(!blackout)} />
        <RoundToggle on={standby} tone="armed" label="Standby" icon={<Power />} tip="Fade the wall to the safe standby picture, and back" onClick={() => useShow.getState().setStandby(!standby)} />
        <QuickActionsButton />
      </div>

      <div className="flex items-center gap-2 border-l border-border pl-2.5 pr-1">
        {errCount > 0 && (
          <Tip label={getErrors().slice(-5).map((e) => e.text).join("\n") || "Errors"} side="bottom">
            <span className="flex items-center gap-1 text-[12px] text-armed">
              <AlertTriangle className="size-4" /> {errCount}
            </span>
          </Tip>
        )}
        <AgentBadge />
        <Tip label={loadProblem ? loadProblem : saveProblem ? `Save failed: ${saveProblem}` : dirty ? "Saving…" : savedAt ? `Saved ${new Date(savedAt).toLocaleTimeString()}` : "Saved"} side="bottom">
          <span className={cn("grid size-6 place-items-center", saveError ? "text-destructive" : "text-muted-foreground")}>
            {saveError ? <AlertTriangle className="size-4" /> : dirty ? <Loader2 className="size-4 animate-spin" /> : <Check className="size-4" />}
          </span>
        </Tip>
        <RunningTimers />
        <WallClock />
      </div>

      <OutputSettingsDialog open={settings} onOpenChange={setSettings} />
      <SettingsDialog open={io} onOpenChange={setIo} />
      <ShowPackageDialog />
      <CloudSyncDialog open={cloud} onOpenChange={setCloud} />
      <UpdateDialog />
      <PreshowCheckDialog open={check} onOpenChange={setCheck} />
      <Dialog open={confirmReset} onOpenChange={setConfirmReset}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Replace the show with the demo?</DialogTitle>
            <DialogDescription>All current scenes and cues are replaced by the built-in show. Export the show file first if you want to keep it.</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setConfirmReset(false)}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              onClick={() => {
                useProject.getState().resetToDemo();
                setConfirmReset(false);
              }}
            >
              Replace show
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </header>
  );
}

/** Time of day. Its own component so only it re-renders every second. */
function WallClock() {
  const [clock, setClock] = useState(() => new Date());
  useEffect(() => {
    const h = setInterval(() => setClock(new Date()), 1000);
    return () => clearInterval(h);
  }, []);
  return <span className="font-key w-[70px] text-right text-[15px] font-semibold tabular text-foreground/80">{clock.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false })}</span>;
}

/** "The app restarted" badge, shown for a minute after a restore. */
function RestoredBadge() {
  const restoredAt = useShow((s) => s.restoredAt);
  const [, force] = useState(0);
  useEffect(() => {
    const left = restoredAt ? restoredAt + 60000 - Date.now() : 0;
    if (left <= 0) return;
    const h = setTimeout(() => force((n) => n + 1), left + 50);
    return () => clearTimeout(h);
  }, [restoredAt]);
  if (!restoredAt || Date.now() - restoredAt >= 60000) return null;
  return (
    <Tip label="The app restarted and picked the show up where it was" side="bottom">
      <span className="grid size-7 place-items-center rounded-full border border-preview/50 text-preview">
        <History className="size-3.5" />
      </span>
    </Tip>
  );
}

const CLOSE_ARM_MS = 3000;

/** Opens / closes the audience output. Closing it while a scene is live takes a second click. */
function OutputToggle() {
  const status = useShow((s) => s.outputStatus);
  const connected = useShow((s) => !!s.outputStatus && Date.now() - s.outputSeenAt < 3500);
  const live = useShow((s) => !s.program.standby && !!s.program.runtime);
  const [armed, setArmed] = useState(false);
  const mustConfirm = connected && live;
  useEffect(() => {
    if (!armed) return;
    if (!mustConfirm) {
      setArmed(false);
      return;
    }
    const h = setTimeout(() => setArmed(false), CLOSE_ARM_MS);
    return () => clearTimeout(h);
  }, [armed, mustConfirm]);
  const close = async () => {
    setArmed(false);
    await closeOutputWindow();
    useShow.setState({ outputStatus: null, outputSeenAt: 0 });
  };
  return (
    <RoundToggle
      on={connected && !armed}
      tone={armed ? "live" : "preview"}
      label={armed ? "Close?" : "Output"}
      icon={<MonitorPlay />}
      tip={
        armed
          ? "A scene is live on the wall: click again to close the audience output"
          : connected && status
            ? `Audience output open: ${status.width}×${status.height}, ${status.fps} fps. Click to close it${mustConfirm ? " (asks again while a scene is live)" : ""}.`
            : "Open the audience output on the LED wall's display"
      }
      onClick={() => {
        if (!connected) return void openOutputWindow(useProject.getState().project.output);
        if (mustConfirm && !armed) return setArmed(true);
        void close();
      }}
    />
  );
}

/** An AI agent (MCP) is connected, or agent control is switched off. Click to switch it on/off. */
function AgentBadge() {
  const { enabled, connected, last, commands } = useAgent();
  if (enabled && !connected) return null;
  const tip = !enabled
    ? "Agent control is off: AI agents cannot connect. Click to allow."
    : `An AI agent is connected and can control the app (${commands} change${commands === 1 ? "" : "s"}${last ? `, last: ${last.method}${last.ok ? "" : " (failed)"}` : ""}). Click to disconnect it and switch agent control off.`;
  return (
    <Tip label={tip} side="bottom">
      <button
        type="button"
        onClick={() => useAgent.getState().setEnabled(!enabled)}
        className={cn("flex items-center gap-1 rounded-full border px-2 py-0.5 text-[12px] font-semibold", enabled ? "border-preview/60 text-preview" : "border-border text-muted-foreground line-through")}
      >
        <Bot className="size-3.5" /> Agent
      </button>
    </Tip>
  );
}

/** Running show timers, readable from anywhere in the app. */
function RunningTimers() {
  const runs = useShow((s) => s.program.timers);
  const defs = useProject((s) => s.project.timers ?? NO_ITEMS);
  const [, force] = useState(0);
  const running = defs.filter((d) => runs?.[d.id]?.running);
  useEffect(() => {
    if (!running.length) return;
    const h = setInterval(() => force((n) => n + 1), 250);
    return () => clearInterval(h);
  }, [running.length]);
  if (!running.length) return null;
  return (
    <>
      {running.map((d) => {
        const left = timerLeft(runs?.[d.id], d.duration, now());
        return (
          <Tip key={d.id} label={`${d.name} timer (Quick actions → Timers)`} side="bottom">
            <span className={cn("flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[12px]", left <= 60 ? "border-armed/60 text-armed" : "border-preview/50 text-preview")}>
              <Timer className="size-3.5" />
              <span className="max-w-[90px] truncate">{d.name}</span>
              <span className="font-key font-bold tabular">{formatClock(left)}</span>
            </span>
          </Tip>
        );
      })}
    </>
  );
}
