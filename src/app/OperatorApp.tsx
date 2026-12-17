import { lazy, Suspense, useEffect } from "react";
import { TooltipProvider } from "@/components/ui/tooltip";
import { startProgramAudio, unlockAudio } from "@/engine/audio";
import { startMeters } from "@/engine/meters";
import { learnSoundLengths } from "@/engine/musicChase";
import { startAudioRouting } from "@/engine/audioOutput";
import { cancelDelayed, cueControl, restoreLiveState, startOperatorServices, takeLive } from "@/engine/operator";
import { toggleHoldFor } from "@/engine/transport";
import { useProject } from "@/store/project";
import { useShow } from "@/store/show";
import { driveKey, driveRelease } from "@/engine/drive";
import { TopBar } from "@/ui/TopBar";
import { ShowMode } from "@/ui/show/ShowMode";
import { BuilderMode } from "@/ui/builder/BuilderMode";
import { ErrorBoundary, installGlobalErrorLog } from "@/ui/ErrorBoundary";
import { preloadPhotoAssets } from "@/render/env/photoreal/shared";
import { startAgentBridge } from "@/agent/bridge";
import { startUpdateChecks } from "@/engine/updater";
import { startStageNet } from "@/engine/stageNet";
import { startBridgeWhenOn } from "@/engine/bridge";
import { guardWindowDrops } from "@/ui/mediaDrop";

// Room (see a scene in a photo of the room) loads only when opened: nothing of it runs during a show.
const RoomMode = lazy(() => import("@/ui/room/RoomMode"));

function syncPreview() {
  const { project, selectedSceneId } = useProject.getState();
  const scene = project.scenes.find((s) => s.id === selectedSceneId) ?? null;
  useShow.getState().setPreview(scene, { keepState: true });
}

/** What G, P and the arrow keys act on: the live scene when it is the selected one, otherwise the preview. */
function keyTarget(): "program" | "preview" {
  const s = useShow.getState();
  const live = s.program.runtime;
  return live && !s.program.standby && live.scene.id === useProject.getState().selectedSceneId ? "program" : "preview";
}

function isTyping(e: KeyboardEvent) {
  const el = e.target as HTMLElement | null;
  // A scrub bar or fader keeps focus after a drag: it owns only its arrow keys, so G, P, ⌘↵ and Esc still work.
  if ((el instanceof HTMLInputElement && el.type === "range") || el?.getAttribute?.("role") === "slider") return /^(Arrow|Home|End|Page)/.test(e.key);
  return !!el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable);
}

/** An open dialog, popover, menu or select list: Esc is theirs. (A tooltip also takes Esc, but must not eat the cancel.) */
const OPEN_LAYER = ['[role="dialog"]', '[role="alertdialog"]', '[role="menu"]', '[role="listbox"]'].map((s) => `${s}[data-state="open"]`).join(",");

export function OperatorApp() {
  const loaded = useProject((s) => s.loaded);
  const mode = useProject((s) => s.mode);

  useEffect(() => {
    installGlobalErrorLog();
    preloadPhotoAssets();
    // Services first, so the restored program is broadcast and persisted from the first moment.
    const stopServices = startOperatorServices();
    // AI agents (MCP) drive the app through the same stores and engine as the operator.
    const stopAgent = startAgentBridge();
    // Installed app only: look for a new version on GitHub (never downloads or installs by itself).
    const stopUpdates = startUpdateChecks();
    // StageNet: announce LiveStage on the show network and find StageMics / StageLight (read-only).
    const stopStageNet = startStageNet();
    // LiveStage Bridge: the projector behind the set follows the live show (only while switched on).
    const stopBridge = startBridgeWhenOn();
    void useProject
      .getState()
      .load()
      .then(async () => {
        const resumed = await restoreLiveState();
        const st = useShow.getState();
        // Open on the live scene after a reload, otherwise on the first scene.
        if (resumed && st.program.runtime) useProject.getState().selectScene(st.program.runtime.scene.id);
        syncPreview();
        // The music chase needs the lengths of the show's sounds; learn them in the background.
        void learnSoundLengths(15000);
        if (import.meta.env.DEV && import.meta.env.VITE_SLS_SELFTEST) (await import("@/dev/selftest")).runSelfTest();
      });
    const stopRouting = startAudioRouting();
    // Just started, the output window may be up and playing without having been heard from yet: wait for its
    // heartbeat before playing (and bringing back) the show's sound here.
    const audioFrom = Date.now() + 4000;
    const stopMeters = startMeters();
    const stopAudio = startProgramAudio(() => {
      const s = useShow.getState();
      const outputUp = !!s.outputStatus && Date.now() - s.outputSeenAt < 3500;
      return !outputUp && Date.now() > audioFrom;
    });

    // Selecting a scene only changes the PREVIEW; edits refresh it without restarting.
    const unsub = useProject.subscribe((s, prev) => {
      if (s.selectedSceneId !== prev.selectedSceneId) {
        const scene = s.project.scenes.find((x) => x.id === s.selectedSceneId) ?? null;
        useShow.getState().setPreview(scene);
      } else if (s.project !== prev.project) {
        const a = s.project.scenes.find((x) => x.id === s.selectedSceneId);
        const b = prev.project.scenes.find((x) => x.id === s.selectedSceneId);
        if (a && a !== b && stripThumb(a) !== stripThumb(b)) syncPreview();
      }
    });

    // Seen before any layer handles the key, since closing one may take it out of the page before onKey runs.
    let escForLayer = false;
    const onKeyCapture = (e: KeyboardEvent) => {
      if (e.code === "Escape") escForLayer = !!document.querySelector(OPEN_LAYER);
    };
    const onKey = (e: KeyboardEvent) => {
      // A menu, select, tab strip or dialog already used this key: arrows moved in it (Radix prevents their
      // default), Esc closed it (judged by what was open, as an open tooltip also prevents Esc). Not applied to
      // ⌘↵, G, P, ⇧B: a focused Select trigger prevents Enter too (it opens), and TAKE must still go.
      const arrow = e.code === "ArrowDown" || e.code === "ArrowUp";
      if (e.code === "Escape" ? escForLayer : arrow && e.defaultPrevented) return;
      if (isTyping(e)) return;
      const proj = useProject.getState();
      const show = useShow.getState();
      // A crowd on a hold-to-move drive is on screen: the arrow keys walk it (→ / ←, ↑ / ↓ speed).
      if (driveKey(e, keyTarget())) return;
      if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
        e.preventDefault();
        // A held key repeats: one press, one take.
        if (e.repeat) return;
        const id = proj.selectedSceneId;
        if (id && !show.program.transition) void takeLive(id);
      } else if (e.code === "KeyG" && !e.ctrlKey && !e.metaKey && !e.altKey && !e.repeat) {
        // Same as the cue list's GO next: the live scene when it is selected, otherwise the preview.
        const live = show.program.runtime;
        cueControl.go(live && !show.program.standby && live.scene.id === proj.selectedSceneId ? "program" : "preview");
      } else if (e.code === "KeyP" && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && !e.repeat) {
        // Hold / resume, with the same target rule as G.
        toggleHoldFor(proj.selectedSceneId);
      } else if (e.code === "KeyB" && e.shiftKey && !e.ctrlKey && !e.metaKey && !e.repeat) {
        show.setBlackout(!show.program.blackout?.on);
      } else if (e.code === "Escape") {
        cancelDelayed("program");
      } else if ((e.code === "ArrowDown" || e.code === "ArrowUp") && !e.ctrlKey && !e.metaKey && !e.altKey && proj.mode === "show") {
        e.preventDefault();
        // One scene per press: each step mounts a new preview, so a held key would stack them up.
        if (e.repeat) return;
        const scenes = proj.project.scenes;
        const i = scenes.findIndex((s) => s.id === proj.selectedSceneId);
        const n = scenes[Math.max(0, Math.min(scenes.length - 1, i + (e.code === "ArrowDown" ? 1 : -1)))];
        if (n) proj.selectScene(n.id);
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (!isTyping(e)) driveKey(e, keyTarget());
    };
    window.addEventListener("keydown", onKeyCapture, true);
    window.addEventListener("keydown", onKey);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", driveRelease);
    window.addEventListener("pointerdown", unlockAudio, { once: true });
    const stopDropGuard = guardWindowDrops();

    return () => {
      stopDropGuard();
      stopServices();
      stopAgent();
      stopUpdates();
      stopStageNet();
      stopBridge();
      stopAudio();
      stopMeters();
      stopRouting();
      unsub();
      window.removeEventListener("keydown", onKeyCapture, true);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", driveRelease);
    };
  }, []);

  return (
    <TooltipProvider delayDuration={400}>
      <div className="flex h-full flex-col">
        <ErrorBoundary name="top bar">
          <TopBar />
        </ErrorBoundary>
        <div className="min-h-0 flex-1">
          {!loaded ? (
            <div className="grid h-full place-items-center text-muted-foreground">Loading show…</div>
          ) : mode === "show" ? (
            <ErrorBoundary name="show mode">
              <ShowMode />
            </ErrorBoundary>
          ) : mode === "room" ? (
            <ErrorBoundary name="room view">
              <Suspense fallback={<div className="grid h-full place-items-center text-muted-foreground">Loading room…</div>}>
                <RoomMode />
              </Suspense>
            </ErrorBoundary>
          ) : (
            <ErrorBoundary name="scene builder">
              <BuilderMode />
            </ErrorBoundary>
          )}
        </div>
      </div>
    </TooltipProvider>
  );
}

/** Thumbnail updates alone should not refresh the preview. */
function stripThumb(s: { thumbnail: string | null } | undefined) {
  if (!s) return "";
  return JSON.stringify({ ...s, thumbnail: null });
}
