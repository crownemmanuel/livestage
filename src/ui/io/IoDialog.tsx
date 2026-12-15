import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Activity, BookMarked, Projector, Cable, FolderOpen, LampCeiling, Lightbulb, Network, Play, Plus, Radio, RefreshCw, SlidersHorizontal, SlidersVertical, Speaker, Square, Trash2, Wand2, Zap } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import { uid } from "@/core/ids";
import { isTauri, pickWorkspace, workspaceGet, workspaceSet, type WorkspaceInfo } from "@/core/platform";
import { defaultIo, HOG_DEFAULT_HOST } from "@/core/factories";
import { pingSoundApp, SOUND_ALIVE_MS, useSoundApp } from "@/engine/soundApp";
import type { HogItem, HogKind, IoAction, IoMatch, IoSettings, IoTrigger } from "@/core/types";
import { describeIncoming, describeMatch, HOG_KIND_LABEL, hogTarget, injectIncoming, matchFromIncoming, refreshMidiPorts, sendMessage, useIo, type IoLogEntry } from "@/engine/io";
import { describeIoAction } from "@/engine/operator";
import { pingStageLight, requestStageLightCatalog, STAGELIGHT_ALIVE_MS, timecodeStatus, useStageLight } from "@/engine/stageLight";
import { findCatalogPage, STAGELIGHT_DEFAULT_PORT } from "@/core/stageLight";
import { useProject } from "@/store/project";
import { NumberInput, Section, SelectBox } from "../fields";
import { InfoTip } from "../kit";
import { MessageFields, defaultMessage } from "./MessageFields";
import { AudioOutputPicker } from "../show/AudioOutputPicker";
import { SpeakerSetupPanel } from "../show/SpeakerPicker";
import { SpeakerFaders } from "../show/MixerPanel";
import { WallVideoPanel } from "./WallVideoPanel";
import { LinkTest, StageNetOverview, StageNetPicker, ThisComputerLine } from "./StageNetPanel";
import { TakeoverBanner } from "../TakeoverBanner";
import { BRIDGE_ALIVE_MS, keyAsset, syncNow as syncBridge, useBridge } from "@/engine/bridge";
import { BRIDGE_PORT } from "../../../shared/bridgeProtocol";
import { FaderControllerPanel } from "./FaderControllerPanel";
import { useSurface } from "@/engine/surface";
import { SidebarDialog, type SidebarSection } from "../SidebarDialog";

const NONE = "__none__";

/** Settings with the sections added later filled in (a show loaded before them may not have them yet). */
function withDefaults(io: IoSettings | undefined): IoSettings {
  const d = defaultIo();
  if (!io) return d;
  return io.sound ? io : { ...io, sound: d.sound };
}

function useIoSettings(): [IoSettings, (fn: (io: IoSettings) => void) => void] {
  const io = withDefaults(useProject((s) => s.project.io));
  const set = (fn: (io: IoSettings) => void) =>
    useProject.getState().update((p) => {
      p.io ??= defaultIo();
      p.io.sound ??= defaultIo().sound;
      p.io.stagelight ??= defaultIo().stagelight;
      p.io.bridge ??= defaultIo().bridge;
      fn(p.io);
    });
  return [io, set];
}

export type SettingsSection = "console" | "library" | "stagelight" | "bridge" | "receive" | "triggers" | "midi" | "surface" | "osc" | "soundApp" | "audio" | "workspace" | "monitor" | "network";

const SECTIONS: SidebarSection<SettingsSection>[] = [
  { id: "console", group: "Lighting", label: "Lighting console", icon: <Lightbulb />, blurb: "Where cues and clip markers send GO / release / halt: the Hog 4 on HogNet." },
  { id: "library", group: "Lighting", label: "Lighting library", icon: <BookMarked />, blurb: "Name each Hog cuelist, scene or macro once; cues point at the name." },
  { id: "stagelight", group: "Lighting", label: "StageLight", icon: <LampCeiling />, blurb: "The StageLight lighting desk: cues and clip markers GO its cue lists or fire its named triggers." },
  { id: "bridge", group: "Projector", label: "LiveStage Bridge", icon: <Projector />, blurb: "The projector behind the set: each scene's night sky goes up as the scene does, black under transition videos and blackouts." },
  { id: "receive", group: "Show control", label: "Receive from console", icon: <Radio />, blurb: "Let the console or another OSC device drive the show." },
  { id: "triggers", group: "Show control", label: "Incoming triggers", icon: <Zap />, blurb: "Map incoming MIDI / OSC messages to show actions." },
  { id: "midi", group: "Show control", label: "MIDI", icon: <Cable />, blurb: "MIDI Show Control from the console, or MIDI notes from sound." },
  { id: "surface", group: "Show control", label: "Fader controller", icon: <SlidersHorizontal />, blurb: "Ride the levels of what is playing from a MIDI controller's faders (Donner STARRYCTRL). This computer only." },
  { id: "osc", group: "Show control", label: "Other OSC devices", icon: <Network />, blurb: "More OSC targets (a logger, another app) and announcing every TAKE and GO." },
  { id: "soundApp", group: "Sound", label: "StageMics (dLive)", icon: <SlidersVertical />, blurb: "Mics, voice effects and the dLive: cues and clip markers tell StageMics what to do." },
  { id: "audio", group: "Sound", label: "Audio output", icon: <Speaker />, blurb: "The speakers all of the app's sound plays on, on this computer." },
  { id: "workspace", group: "Sound", label: "Workspace folder", icon: <FolderOpen />, blurb: "Where this computer keeps each show's media: one folder per show, one per scene." },
  { id: "monitor", group: "Diagnostics", label: "Monitor", icon: <Activity />, blurb: "Every message in and out, with a test sender." },
  { id: "network", group: "Diagnostics", label: "Show network", icon: <Network />, blurb: "Every StageMics, StageLight and LiveStage found on the network (StageNet), with versions, shows and links." },
];

/** The newest log entry about the Hog (a stored entry, so the selector result is stable). */
function lastHogEntry(log: IoLogEntry[]) {
  for (let i = log.length - 1; i >= 0; i--) if (log[i].text.startsWith("Hog ") || log[i].text.includes("/hog/")) return log[i];
  return undefined;
}

/** Settings: show control, MIDI, sound and diagnostics, one section at a time (list on the left). */
export function SettingsDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const [section, setSection] = useState<SettingsSection>("console");
  // Only what the status lights read, and nothing while closed: every MIDI / OSC message changes the I/O store.
  const midiStatus = useIo((s) => (open ? s.midiStatus : null));
  const oscStatus = useIo((s) => (open ? s.oscStatus : null));
  const lastHog = useIo((s) => (open ? lastHogEntry(s.log) : undefined));
  const io = withDefaults(useProject((s) => s.project.io));
  useEffect(() => {
    if (open) void refreshMidiPorts();
  }, [open]);
  const soundHello = useSoundApp((s) => (open ? (s.hello?.at ?? 0) : 0));
  const stageLightHello = useStageLight((s) => (open ? (s.hello?.at ?? 0) : 0));
  const bridgeHello = useBridge((s) => (open ? (s.hello?.at ?? 0) : 0));
  const surface = useSurface((s) => (open && s.settings.enabled ? s.status : null));
  const [, tick] = useState(0);
  useEffect(() => {
    if (!open) return;
    const t = setInterval(() => tick((n) => n + 1), 2000);
    return () => clearInterval(t);
  }, [open]);
  // A small status light per section, where there is something to report.
  const status: Partial<Record<SettingsSection, ReactNode>> = {
    soundApp: io.sound.enabled && <StatusDot ok={Date.now() - soundHello < SOUND_ALIVE_MS} />,
    console: lastHog && <StatusDot ok={lastHog.dir === "out"} warn={lastHog.dir === "error"} />,
    receive: io.osc.enabled && <StatusDot ok={oscStatus === "listening"} warn={oscStatus === "error"} />,
    midi: io.midi.enabled && <StatusDot ok={midiStatus === "open"} warn={midiStatus === "error"} />,
    surface: surface && <StatusDot ok={surface === "open"} warn={surface === "error"} />,
    stagelight: io.stagelight?.enabled && <StatusDot ok={Date.now() - stageLightHello < STAGELIGHT_ALIVE_MS} />,
    bridge: io.bridge?.enabled && <StatusDot ok={Date.now() - bridgeHello < BRIDGE_ALIVE_MS} />,
  };
  return (
    <SidebarDialog open={open} onOpenChange={onOpenChange} title="Settings" sections={SECTIONS.map((x) => ({ ...x, status: status[x.id] }))} section={section} onSection={setSection}>
      {section === "console" && <ConsoleSection />}
      {section === "library" && <LibraryTab />}
      {section === "stagelight" && <StageLightSection />}
      {section === "bridge" && <BridgeSection />}
      {section === "receive" && <ReceiveSection />}
      {section === "triggers" && <TriggersTab />}
      {section === "midi" && <MidiSection />}
      {section === "surface" && <FaderControllerPanel />}
      {section === "osc" && <OtherOscSection />}
      {section === "soundApp" && <SoundAppSection />}
      {section === "audio" && (
        <div className="space-y-3">
          <MusicRecallSettings />
          <AudioOutputPicker inCard />
          <p className="text-[12px] leading-relaxed text-muted-foreground">Cue sounds, thunder, announcements and video sound all play here. Dante Virtual Soundcard shows in the list, at the top, when it is running (on Windows the app asks Windows once to name its outputs; it never records). The choice belongs to this computer, not the show file.</p>
          <SpeakerSetupPanel />
          <SpeakerFaders />
        </div>
      )}
      {section === "workspace" && <WorkspaceSection />}
      {section === "monitor" && <LogTab />}
      {section === "network" && <StageNetOverview />}
    </SidebarDialog>
  );
}

function MusicRecallSettings() {
  const enabled = useProject((s) => s.project.chaseMusic !== false);
  const scenes = useProject((s) => s.project.scenes);
  return (
    <div className="space-y-2 rounded-lg border border-border/70 p-3">
      <SwitchRow label="Recall music on jumps" checked={enabled}
        hint="Master switch for all scenes. Turning it off leaves current playback and scene selections intact. Hold and scrub always work."
        onChange={(v) => useProject.getState().update((p) => { p.chaseMusic = v; })} />
      <details className="text-[12px]">
        <summary className="cursor-pointer">Choose scenes · {scenes.filter((s) => s.chaseMusic).length} selected</summary>
        <div className="mt-2 max-h-52 space-y-2 overflow-y-auto">
          {scenes.map((s) => (
            <label key={s.id} className="flex items-center gap-2">
              <input type="checkbox" checked={!!s.chaseMusic} onChange={(e) => useProject.getState().updateScene(s.id, (x) => { x.chaseMusic = e.target.checked; })} />
              {s.name}
            </label>
          ))}
        </div>
      </details>
    </div>
  );
}

function WorkspaceSection() {
  const [ws, setWs] = useState<WorkspaceInfo | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const name = useProject((s) => s.project.name);
  useEffect(() => {
    void workspaceGet().then(setWs).catch((e) => setErr(String(e)));
  }, []);
  if (!isTauri) return <p className="text-[13px] text-muted-foreground">The workspace folder is a desktop app setting.</p>;
  const pick = () => pickWorkspace().then((w) => w && setWs(w)).catch((e) => setErr(String(e)));
  return (
    <div className="space-y-3">
      <Labeled label="Workspace folder (this computer)">
        <div className="flex items-center gap-2">
          <code className="min-w-0 flex-1 truncate rounded-lg border border-input px-3 py-2 text-[13px]">{ws?.root ?? "…"}</code>
          <Button size="sm" variant="outline" onClick={pick}>Choose…</Button>
          {ws && !ws.isDefault && (
            <Button size="sm" variant="ghost" onClick={() => void workspaceSet(null).then(setWs).catch((e) => setErr(String(e)))}>Use default</Button>
          )}
        </div>
      </Labeled>
      {err && <p className="text-[12px] text-destructive">{err}</p>}
      <p className="text-[12px] leading-relaxed text-muted-foreground">
        Each show gets a folder here (<span className="font-mono">{name}</span>) with one folder per scene and <span className="font-mono">images</span>, <span className="font-mono">audio</span>, <span className="font-mono">video</span> and <span className="font-mono">other</span> inside it: the finals the show plays. Editable work stays outside the show. The choice belongs to this computer, not the show file. Changing it moves nothing.
      </p>
    </div>
  );
}

function StatusDot({ ok, warn }: { ok: boolean; warn?: boolean }) {
  return <span className={cn("inline-block size-2 shrink-0 rounded-full", ok ? "bg-preview" : warn ? "bg-destructive" : "bg-muted-foreground/40")} />;
}

function Pill({ ok, warn, children }: { ok: boolean; warn?: boolean; children: ReactNode }) {
  return (
    <span className={cn("flex w-fit items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium", ok ? "bg-preview/15 text-preview" : warn ? "bg-destructive/15 text-destructive" : "bg-muted text-muted-foreground")}>
      <StatusDot ok={ok} warn={warn} /> {children}
    </span>
  );
}

/** A labelled field in a settings section: caption above, control below. */
function Labeled({ label, hint, children, className }: { label: string; hint?: string; children: ReactNode; className?: string }) {
  return (
    <label className={cn("flex min-w-0 flex-col gap-1.5", className)} title={hint}>
      <span className="text-[12px] font-medium text-muted-foreground">{label}</span>
      {children}
    </label>
  );
}

/** A switch with its label, one row. */
function SwitchRow({ label, hint, checked, onChange }: { label: string; hint?: ReactNode; checked: boolean; onChange: (v: boolean) => void }) {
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

const INPUT = "h-9 rounded-lg border border-input bg-transparent px-3 font-mono text-[13px]";

function ConsoleSection() {
  const [io, set] = useIoSettings();
  const st = useIo();
  const hog = hogTarget(io);
  const lastHog = [...st.log].reverse().find((e) => e.text.startsWith("Hog ") || e.text.includes("/hog/"));
  const setHog = (fn: (t: IoSettings["osc"]["targets"][number]) => void) =>
    set((x) => {
      let t = hogTarget(x);
      if (!t) x.osc.targets.unshift((t = { id: "osc_hog", name: "Hog 4", host: HOG_DEFAULT_HOST, port: 7001 }));
      fn(t);
    });
  return (
    <div className="space-y-5">
      {lastHog ? <Pill ok={lastHog.dir === "out"} warn={lastHog.dir === "error"}>{lastHog.dir === "error" ? "last send failed" : "sending"}</Pill> : <Pill ok={false}>nothing sent yet</Pill>}
      <div className="grid grid-cols-[1fr_120px] gap-3">
        <Labeled label="Console IP address">
          <input className={cn(INPUT, "w-full")} defaultValue={hog?.host ?? HOG_DEFAULT_HOST} key={hog?.host} placeholder={HOG_DEFAULT_HOST} onBlur={(e) => setHog((t) => (t.host = e.target.value.trim()))} />
        </Labeled>
        <Labeled label="OSC In port">
          <NumberInput className="h-9 rounded-lg text-[13px]" value={hog?.port ?? 7001} min={1} max={65535} step={1} onChange={(v) => setHog((t) => (t.port = Math.round(v)))} />
        </Labeled>
      </div>
      {lastHog && (
        <p className={cn("truncate rounded-lg bg-black/25 px-3 py-2 font-mono text-[12px]", lastHog.dir === "error" ? "text-destructive" : "text-muted-foreground")} title={lastHog.text}>
          {new Date(lastHog.at).toLocaleTimeString([], { hour12: false })} · {lastHog.text}
        </p>
      )}
      <div className="space-y-1.5 rounded-lg border border-border/70 bg-card/40 px-4 py-3 text-[12.5px] leading-relaxed text-muted-foreground">
        <p>
          On the Hog: Setup → Network → console Settings → Open Sound Control → tick <span className="text-foreground/85">OSC In</span> (port 7001). This computer needs an address on HogNet, e.g. 172.31.0.3 / 255.255.0.0.
        </p>
        <p>
          Name your cuelists under <span className="text-foreground/85">Lighting library</span>, then add a <span className="text-armed">Lighting</span> action to any cue.
        </p>
      </div>
    </div>
  );
}

function TimecodePages() {
  const [io, set] = useIoSettings();
  const scenes = useProject((s) => s.project.scenes);
  const link = io.stagelight;
  const { pages, available, active, error } = timecodeStatus();
  const linked = new Set<string>();
  for (const s of scenes) for (const cue of s.cues) for (const a of cue.actions) {
    if (a.type !== "send" || a.message.type !== "stagelight" || a.message.op !== "goCue" || !a.message.page) continue;
    linked.add(findCatalogPage(link.catalog, a.message.page)?.id ?? a.message.page);
  }
  const choices = new Set([...pages, ...linked, ...(link.catalog?.pages.map((p) => p.id) ?? [])]);
  return (
    <div className="space-y-2 rounded-lg border border-border/70 p-3 text-[12px]">
      <div className="flex items-center justify-between gap-2">
        <strong>Follow media timecode</strong>
        <span className={available ? "text-preview" : "text-muted-foreground"}>
          {active ? active.page + " · " + active.entry + " · " + active.seconds.toFixed(1) + " s" + (active.paused ? " · held" : "") : available ? "Desk ready" : "Standard GO only"}
        </span>
      </div>
      <p className="text-muted-foreground">Select pages that follow a song or video. Hold, scrub and resume move the lights with Program. Requires a StageLight desk that supports timecode.</p>
      {error && <p className="text-destructive">{error}</p>}
      {choices.size ? (
        <details>
          <summary className="cursor-pointer">Choose pages · {pages.length} selected</summary>
          <div className="mt-2 grid max-h-48 grid-cols-2 gap-2 overflow-y-auto">
            {[...choices].map((id) => (
              <label key={id} className="flex items-center gap-2">
                <input type="checkbox" checked={pages.includes(id)} onChange={(e) => set((x) => {
                  x.stagelight.timecodePages = e.target.checked ? [...pages, id] : pages.filter((p) => p !== id);
                })} />
                <span>{findCatalogPage(link.catalog, id)?.name ?? id}
                  {!linked.has(id) && <span className="text-muted-foreground"> · no cue linked</span>}
                </span>
              </label>
            ))}
          </div>
        </details>
      ) : <p>Add a StageLight GO to a specific cue to list its page here.</p>}
    </div>
  );
}

function StageLightSection() {
  const [io, set] = useIoSettings();
  const st = useIo();
  const sl = useStageLight();
  const link = io.stagelight ?? defaultIo().stagelight;
  const alive = !!sl.hello && Date.now() - sl.hello.at < STAGELIGHT_ALIVE_MS;
  const time = (at: number) => new Date(at).toLocaleTimeString([], { hour12: false });
  return (
    <div className="space-y-4">
      <ThisComputerLine />
      {!link.enabled ? (
        <Pill ok={false}>off</Pill>
      ) : alive ? (
        <Pill ok>
          answering · v{sl.hello!.version}
          {sl.hello!.armed !== null && ` · ${sl.hello!.armed ? "output armed" : "preview only"}`}
          {sl.hello!.manualTakeover && " · manual takeover"}
        </Pill>
      ) : (
        <Pill ok={false} warn={!!sl.pingError}>{sl.pingError ? "cannot send" : io.osc.enabled ? "no answer yet" : "sent (no replies: listen for OSC is off)"}</Pill>
      )}
      <TakeoverBanner only="stagelight" />
      {!st.available.osc && <p className="text-[12px] text-armed">Needs the desktop app.</p>}
      <SwitchRow
        label="Send to StageLight"
        hint="Cues and clip markers with a StageLight message go here. Switching it on also switches on Listen for OSC, which StageLight's answers and lists need. This computer only."
        checked={link.enabled}
        onChange={(v) =>
          set((x) => {
            x.stagelight.enabled = v;
            if (v) x.osc.enabled = true;
          })
        }
      />
      <StageNetPicker app="stagelight" host={link.host} port={link.port} onPick={(h, p) => set((x) => ((x.stagelight.host = h), (x.stagelight.port = p)))} />
      <div className="grid grid-cols-[1fr_120px_auto] items-end gap-3">
        <Labeled label="StageLight IP address" hint="127.0.0.1 when it runs on this computer">
          <input className={cn(INPUT, "w-full")} defaultValue={link.host} key={link.host} placeholder="127.0.0.1" onBlur={(e) => e.target.value.trim() && set((x) => (x.stagelight.host = e.target.value.trim()))} />
        </Labeled>
        <Labeled label="OSC port" hint={`StageLight's OSC listen port (${STAGELIGHT_DEFAULT_PORT}; dev desks use others)`}>
          <NumberInput className="h-9 rounded-lg text-[13px]" value={link.port} min={1} max={65535} step={1} onChange={(v) => set((x) => (x.stagelight.port = Math.round(v)))} />
        </Labeled>
        <Button size="sm" variant="outline" className="h-9 rounded-lg" disabled={!link.enabled} onClick={() => void pingStageLight()}>
          <RefreshCw /> Ping
        </Button>
      </div>
      <Labeled label="Code (optional)" hint="Only if StageLight has one (Settings → Other computers there). Leave empty when it has none.">
        <input
          className={cn(INPUT, "w-40")}
          defaultValue={link.code ?? ""}
          key={link.code ?? ""}
          inputMode="numeric"
          autoComplete="off"
          spellCheck={false}
          maxLength={12}
          placeholder="No code"
          onBlur={(e) => {
            const c = e.target.value.replace(/\D/g, "");
            if (c !== (link.code ?? "")) set((x) => (x.stagelight.code = c || undefined));
          }}
        />
      </Labeled>
      {sl.pingError && <p className="text-[12px] text-destructive">{sl.pingError}</p>}
      <LinkTest app="stagelight" host={link.host} port={link.port} enabled={link.enabled} />
      {link.enabled && (alive || sl.live || sl.error) && (
        <div className="space-y-1 rounded-lg border border-border/70 bg-card/40 px-4 py-3 text-[12px] text-muted-foreground">
          {alive && <div>Running: {sl.hello!.page ? `${sl.hello!.page}${sl.hello!.cue ? ` · ${sl.hello!.cue}` : ""}` : "nothing"}</div>}
          {sl.live && (
            <div className="text-preview">
              Last GO {time(sl.live.at)}: {sl.live.pageName} · cue {sl.live.cueNumber} {sl.live.cueName}
            </div>
          )}
          {sl.error && (
            <div className="text-destructive">
              Refused {time(sl.error.at)}: {sl.error.address} · {sl.error.message}
            </div>
          )}
        </div>
      )}
      {link.enabled && (
        <div className="flex items-center gap-3 rounded-lg border border-border/70 bg-card/40 px-4 py-2.5 text-[12px]">
          <div className="min-w-0 flex-1 text-muted-foreground">
            {sl.catalogState === "unsupported"
              ? "This StageLight has no catalog (before 0.3): type page, cue and trigger names."
              : sl.catalogState === "loading"
                ? "Reading StageLight's pages, cues and triggers…"
                : sl.catalogState === "failed"
                  ? "StageLight's catalog kept arriving incomplete. Refresh to try again."
                  : link.catalog
                    ? `Pick from: ${link.catalog.pages.length} pages, ${link.catalog.pages.reduce((n, p) => n + p.cues.length, 0)} cues, ${link.catalog.triggers.length} triggers, ${link.catalog.library.length} library cues${alive && sl.catalogState === "ok" ? "" : " (as last read)"}`
                    : "Cues pick StageLight's pages, cues and triggers from its catalog once it answers."}
          </div>
          <Button size="sm" variant="ghost" className="h-7 rounded-lg" disabled={!alive || sl.catalogState === "unsupported"} onClick={() => void requestStageLightCatalog()}>
            <RefreshCw /> Refresh
          </Button>
        </div>
      )}
      <TimecodePages />
      <WallVideoPanel />
      <SwitchRow
        label="Mirror TAKE and GO as named triggers"
        hint={'Every live TAKE also sends trigger "scene.<code>" (scene.12, scene.1.2) and every GO "cue.<code>.<n>" (cue.12.3). Map the ones you need in StageLight; the rest are ignored.'}
        checked={link.mirror}
        onChange={(v) => set((x) => (x.stagelight.mirror = v))}
      />
      <div className="space-y-1.5 rounded-lg border border-border/70 bg-card/40 px-4 py-3 text-[12.5px] leading-relaxed text-muted-foreground">
        <p>
          Add a <span className="text-armed">StageLight</span> action to a cue, or a time marker on a video: GO a page's next cue, GO a given cue (its auto-follow chain runs on in StageLight), or fire a <span className="text-foreground/85">named trigger</span> such as lion.leap. Named triggers are mapped in StageLight (☰ → Network & triggers), so cue numbers can change there without touching the show here.
        </p>
        <p>Replies (answering, refusals, and the GO announcements of a StageLight target pointed at this computer's listen port) need Receive from console → Listen for OSC on.</p>
      </div>
    </div>
  );
}

function BridgeSection() {
  const [io, set] = useIoSettings();
  const b = useBridge();
  const link = io.bridge ?? defaultIo().bridge!;
  const alive = !!b.hello && Date.now() - b.hello.at < BRIDGE_ALIVE_MS;
  const time = (at: number) => new Date(at).toLocaleTimeString([], { hour12: false });
  const assets = useProject((s) => s.project.assets);
  const scenes = useProject((s) => s.project.scenes);
  const withSky = scenes.filter((s) => s.bridgeImage).length;
  const name = (id: string | null | undefined) => (id ? (assets.find((a) => a.id === id)?.name ?? "missing picture") : "black");
  return (
    <div className="space-y-4">
      <ThisComputerLine />
      {!link.enabled ? (
        <Pill ok={false}>off</Pill>
      ) : alive ? (
        <Pill ok warn={!b.hello!.follow}>
          answering · {b.hello!.name} · v{b.hello!.version}
          {b.hello!.output.open ? ` · projector on ${b.hello!.output.monitor ?? "its screen"}` : " · projector window closed"}
          {!b.hello!.follow && " · MANUAL TAKEOVER"}
        </Pill>
      ) : (
        <Pill ok={false} warn={!!b.error}>{b.on ? "no answer yet" : "starting…"}</Pill>
      )}
      {!isTauri && <p className="text-[12px] text-armed">Needs the desktop app.</p>}
      <SwitchRow
        label="Drive the LiveStage Bridge"
        hint="Each scene's bridge picture goes up on the projector as the scene does; black under transition videos, fades to black and blackouts. This computer only: another computer with this show does not drive it."
        checked={link.enabled}
        onChange={(v) => set((x) => (x.bridge!.enabled = v))}
      />
      <StageNetPicker app="bridge" host={link.host} port={link.port} onPick={(h, p) => set((x) => ((x.bridge!.host = h), (x.bridge!.port = p)))} />
      <div className="grid grid-cols-[1fr_120px] items-end gap-3">
        <Labeled label="Bridge IP address" hint="The projector computer's address (shown in the bridge's Settings). 127.0.0.1 when it runs on this computer.">
          <input className={cn(INPUT, "w-full")} defaultValue={link.host} key={link.host} placeholder="192.168.1.50" onBlur={(e) => e.target.value.trim() && set((x) => (x.bridge!.host = e.target.value.trim()))} />
        </Labeled>
        <Labeled label="Port" hint={`The bridge's HTTP port (${BRIDGE_PORT})`}>
          <NumberInput className="h-9 rounded-lg text-[13px]" value={link.port} min={1} max={65535} step={1} onChange={(v) => set((x) => (x.bridge!.port = Math.round(v)))} />
        </Labeled>
      </div>
      {link.enabled && b.error && !alive && <p className="text-[12px] text-destructive">{b.error}</p>}
      {link.enabled && (
        <div className="space-y-1 rounded-lg border border-border/70 bg-card/40 px-4 py-3 text-[12px] text-muted-foreground">
          <div className="flex items-center gap-3">
            <div className="min-w-0 flex-1">
              {b.sync.state === "syncing"
                ? "Sending pictures and scenes…"
                : b.sync.at
                  ? `Synced ${time(b.sync.at)}: ${b.sync.images} picture${b.sync.images === 1 ? "" : "s"} for ${withSky} of ${scenes.length} scenes${b.sync.uploaded ? `, ${b.sync.uploaded} sent now` : ", all already there"}`
                  : `${withSky} of ${scenes.length} scenes have a bridge picture. They are sent when the bridge answers.`}
            </div>
            <Button size="sm" variant="ghost" className="h-7 rounded-lg" disabled={!alive || b.sync.state === "syncing"} onClick={() => void syncBridge(true)}>
              <RefreshCw /> Sync now
            </Button>
          </div>
          {b.sync.error && <div className="text-destructive">{b.sync.error}</div>}
          {b.sync.failed.slice(0, 4).map((f) => (
            <div key={f} className="truncate text-destructive">{f}</div>
          ))}
          {b.target && (
            <div>
              Wanted now: <span className="text-foreground/85">{b.target.assetId ? name(b.target.assetId) : "black"}</span> · {b.target.label}
            </div>
          )}
          {b.sent && (
            <div className={b.sent.ok ? "text-preview" : "text-destructive"}>
              Sent {time(b.sent.at)}: {b.sent.key === "black" ? "black" : name(keyAsset(b.sent.key))}
              {b.sent.error && ` · ${b.sent.error}`}
            </div>
          )}
        </div>
      )}
      <div className="space-y-1.5 rounded-lg border border-border/70 bg-card/40 px-4 py-3 text-[12.5px] leading-relaxed text-muted-foreground">
        <p>
          A picture is a 16:9 image or a video (H.264 MP4; a scene's own video loops, a cue's plays once and holds its last frame unless set to loop, started in step with the show). Give a scene its picture in the scene's settings (<span className="text-foreground/85">Bridge picture</span>), or change it during a scene with a <span className="text-foreground/85">Bridge (projector)</span> cue action. The pictures are image assets of the show, so they travel with show packages and cloud sync; the bridge gets them over the network, only the ones it does not have yet.
        </p>
        <p>The bridge app is found on the show network by itself (StageNet). On another subnet, type its address above.</p>
      </div>
    </div>
  );
}

function ReceiveSection() {
  const [io, set] = useIoSettings();
  const st = useIo();
  return (
    <div className="space-y-4">
      <Pill ok={st.oscStatus === "listening"} warn={st.oscStatus === "error"}>{st.oscStatus}</Pill>
      {!st.available.osc && <p className="text-[12px] text-armed">Needs the desktop app.</p>}
      <SwitchRow label="Listen for OSC" hint="Only needed to receive; sending to the console works without it." checked={io.osc.enabled} onChange={(v) => set((x) => (x.osc.enabled = v))} />
      <Labeled label="Listen port" hint="UDP port this computer receives OSC on (set the Hog's OSC Out to this)" className="w-40">
        <NumberInput className="h-9 rounded-lg text-[13px]" value={io.osc.listenPort} min={1024} max={65535} step={1} onChange={(v) => set((x) => (x.osc.listenPort = Math.round(v)))} />
      </Labeled>
      {st.oscError && <p className="text-[12px] text-destructive">{st.oscError}</p>}
      <p className="rounded-lg border border-border/70 bg-card/40 px-4 py-3 text-[12.5px] leading-relaxed text-muted-foreground">
        Built-in commands, no mapping needed: /sls/go, /sls/back, /sls/take n, /sls/cue scene cue, /sls/next, /sls/select n, /sls/blackout 0|1, /sls/standby 0|1, /sls/freeze 0|1. Map anything else under Incoming triggers.
      </p>
    </div>
  );
}

function MidiSection() {
  const [io, set] = useIoSettings();
  const st = useIo();
  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2">
        <Pill ok={st.midiStatus === "open"} warn={st.midiStatus === "error"}>{st.midiStatus}</Pill>
        <Button size="sm" variant="ghost" className="ml-auto rounded-lg" onClick={() => void refreshMidiPorts()}>
          <RefreshCw /> Refresh ports
        </Button>
      </div>
      {!st.available.midi && <p className="text-[12px] text-armed">MIDI needs the desktop app (or Chrome for development).</p>}
      <SwitchRow label="MIDI on" checked={io.midi.enabled} onChange={(v) => set((x) => (x.midi.enabled = v))} />
      <div className="grid gap-3 sm:grid-cols-2">
        <Labeled label="Input">
          <SelectBox className="h-9 rounded-lg text-[13px]" value={io.midi.input ?? NONE} onChange={(v) => set((x) => (x.midi.input = v === NONE ? null : v))} options={[{ value: NONE, label: "— none —" }, ...uniq([...st.midiInputs, ...(io.midi.input ? [io.midi.input] : [])]).map((n) => ({ value: n, label: n }))]} />
        </Labeled>
        <Labeled label="Output">
          <SelectBox className="h-9 rounded-lg text-[13px]" value={io.midi.output ?? NONE} onChange={(v) => set((x) => (x.midi.output = v === NONE ? null : v))} options={[{ value: NONE, label: "— none —" }, ...uniq([...st.midiOutputs, ...(io.midi.output ? [io.midi.output] : [])]).map((n) => ({ value: n, label: n }))]} />
        </Labeled>
      </div>
      <Labeled label="MSC device" hint="MIDI Show Control device this show answers to (127 = all)" className="w-40">
        <NumberInput className="h-9 rounded-lg text-[13px]" value={io.midi.mscDeviceId} min={0} max={127} step={1} onChange={(v) => set((x) => (x.midi.mscDeviceId = Math.round(v)))} />
      </Labeled>
      <SwitchRow label="Follow MSC cues" hint={'MSC GO cue "12" takes scene 12; cue "12.3" fires cue 3 of scene 12.'} checked={io.midi.mscAuto} onChange={(v) => set((x) => (x.midi.mscAuto = v))} />
      {st.midiError && <p className="text-[12px] text-destructive">{st.midiError}</p>}
      <p className="text-[12px] leading-relaxed text-muted-foreground">On the Hog: Setup → Network → console → MIDI, enable MSC out.</p>
      <p className="text-[12px] leading-relaxed text-muted-foreground">A fader controller for the sound levels has its own page (Fader controller) and its own ports: do not choose it here too.</p>
    </div>
  );
}

function OtherOscSection() {
  const [io, set] = useIoSettings();
  const hog = hogTarget(io);
  const others = io.osc.targets.filter((t) => t.id !== hog?.id);
  return (
    <div className="space-y-4">
      {others.length > 0 && (
        <div className="space-y-2">
          <div className="grid grid-cols-[1fr_1fr_100px_32px] gap-2 px-0.5 text-[12px] font-medium text-muted-foreground">
            <span>Name</span>
            <span>IP address</span>
            <span>Port</span>
          </div>
          {others.map((t) => (
            <div key={t.id} className="grid grid-cols-[1fr_1fr_100px_32px] items-center gap-2">
              <input className={cn(INPUT, "font-sans")} defaultValue={t.name} key={t.id + t.name} onBlur={(e) => set((x) => ((x.osc.targets.find((y) => y.id === t.id) ?? t).name = e.target.value))} />
              <input className={INPUT} defaultValue={t.host} key={t.id + t.host} onBlur={(e) => set((x) => ((x.osc.targets.find((y) => y.id === t.id) ?? t).host = e.target.value.trim()))} />
              <NumberInput className="h-9 rounded-lg text-[13px]" value={t.port} min={1} max={65535} step={1} onChange={(v) => set((x) => ((x.osc.targets.find((y) => y.id === t.id) ?? t).port = Math.round(v)))} />
              <Button size="icon-sm" variant="ghost" className="rounded-lg hover:text-destructive" aria-label="Remove target" onClick={() => set((x) => (x.osc.targets = x.osc.targets.filter((y) => y.id !== t.id)))}>
                <Trash2 />
              </Button>
            </div>
          ))}
        </div>
      )}
      <Button size="sm" variant="outline" className="rounded-lg" onClick={() => set((x) => x.osc.targets.push({ id: uid("osc"), name: "Sound / other", host: "172.31.0.20", port: 8000 }))}>
        <Plus /> Add OSC device
      </Button>
      <SwitchRow
        label="Announce every TAKE and GO"
        hint="Sends /sls/scene <number> <name> on every TAKE and /sls/cue <scene> <cue> <name> on every GO, so another system always knows where the wall is."
        checked={io.osc.notify}
        onChange={(v) => set((x) => (x.osc.notify = v))}
      />
      {io.osc.notify && (
        <Labeled label="Announce to" className="w-64">
          <SelectBox className="h-9 rounded-lg text-[13px]" value={io.osc.notifyTarget ?? io.osc.targets[0]?.id ?? NONE} onChange={(v) => set((x) => (x.osc.notifyTarget = v === NONE ? null : v))} options={io.osc.targets.length ? io.osc.targets.map((t) => ({ value: t.id, label: t.name })) : [{ value: NONE, label: "no targets" }]} />
        </Labeled>
      )}
    </div>
  );
}

function SoundAppSection() {
  const [io, set] = useIoSettings();
  const st = useIo();
  const sa = useSoundApp();
  const alive = !!sa.hello && Date.now() - sa.hello.at < SOUND_ALIVE_MS;
  const mics = Object.entries(sa.mics);
  return (
    <div className="space-y-4">
      <ThisComputerLine />
      {!io.sound.enabled ? (
        <Pill ok={false}>off</Pill>
      ) : alive ? (
        <Pill ok>answering · v{sa.hello!.appVersion} · desk {sa.hello!.deskConnected ? "connected" : "not connected"}{sa.hello!.manualTakeover && " · manual takeover"}</Pill>
      ) : (
        <Pill ok={false} warn={!!sa.pingError}>{sa.pingError ? "cannot send" : io.osc.enabled ? "no answer yet" : "sent (no replies: listen for OSC is off)"}</Pill>
      )}
      <TakeoverBanner only="stagemics" />
      {!st.available.osc && <p className="text-[12px] text-armed">Needs the desktop app.</p>}
      <SwitchRow label="Send to StageMics" hint="Cues and clip markers with StageMics message go here. This computer only." checked={io.sound.enabled} onChange={(v) => set((x) => (x.sound.enabled = v))} />
      <SwitchRow
        label="Activate mics on scene change"
        hint="Off: a scene change only switches StageMics to the scene, without applying its first cue; activate it in StageMics once the actors are on stage. Scene changes marked Always (music scenes, whose mic cues follow the track) still activate. Saved in the show."
        checked={io.sound.activateOnScene !== false}
        onChange={(v) => set((x) => (x.sound.activateOnScene = v))}
      />
      <StageNetPicker app="stagemics" host={io.sound.host} port={io.sound.port} onPick={(h, p) => set((x) => ((x.sound.host = h), (x.sound.port = p)))} />
      <div className="grid grid-cols-[1fr_120px_auto] items-end gap-3">
        <Labeled label="StageMics IP address" hint="127.0.0.1 when it runs on this computer">
          <input className={cn(INPUT, "w-full")} defaultValue={io.sound.host} key={io.sound.host} placeholder="127.0.0.1" onBlur={(e) => e.target.value.trim() && set((x) => (x.sound.host = e.target.value.trim()))} />
        </Labeled>
        <Labeled label="OSC port">
          <NumberInput className="h-9 rounded-lg text-[13px]" value={io.sound.port} min={1} max={65535} step={1} onChange={(v) => set((x) => (x.sound.port = Math.round(v)))} />
        </Labeled>
        <Button size="sm" variant="outline" className="h-9 rounded-lg" disabled={!io.sound.enabled} onClick={() => void pingSoundApp()}>
          <RefreshCw /> Ping
        </Button>
      </div>
      {sa.pingError && <p className="text-[12px] text-destructive">{sa.pingError}</p>}
      <LinkTest app="stagemics" host={io.sound.host} port={io.sound.port} enabled={io.sound.enabled} />
      {alive && (sa.cue || mics.length > 0) && (
        <div className="rounded-lg border border-border/70 bg-card/40 px-4 py-3 text-[12px]">
          {sa.cue && <div className="text-muted-foreground">Active: cue {sa.cue.cue} of {useProject.getState().project.scenes.find((x) => x.id === sa.cue!.sceneId)?.name ?? sa.cue.sceneId}</div>}
          {mics.length > 0 && (
            <div className="mt-1.5 flex flex-wrap gap-1">
              {mics.map(([n, m]) => (
                <span key={n} className={cn("rounded-md border px-1.5 py-0.5 text-[11px]", m.live ? "border-preview/50 text-preview" : "border-border text-muted-foreground")}>
                  {n} {m.name} · {m.live ? "live" : "muted"}
                </span>
              ))}
            </div>
          )}
        </div>
      )}
      <div className="space-y-1.5 rounded-lg border border-border/70 bg-card/40 px-4 py-3 text-[12.5px] leading-relaxed text-muted-foreground">
        <p>
          StageMics owns the mics and the desk. Add a <span className="text-foreground/85">StageMics</span> action to a cue (activate the scene, go to a cue, a mic live or muted, a voice effect), or a time marker on a track: mute Joseph exactly when his recorded vocal starts, unmute him when it ends.
        </p>
        <p>If a track that moved a mic stops, restarts or is scrubbed before its end, LiveStage sends Restore once and StageMics puts every mic back to its current cue. Replies (answering, mic states) need Receive from console → Listen for OSC on.</p>
      </div>
    </div>
  );
}

const KIND_OPTIONS = (["cuelist", "scene", "macro"] as HogKind[]).map((k) => ({ value: k, label: HOG_KIND_LABEL[k] }));

/** Named Hog cuelists / scenes / macros. Cues point at these by id, so renumbering here updates every cue. */
function LibraryTab() {
  const [io, set] = useIoSettings();
  const scenes = useProject((s) => s.project.scenes);
  // The show stringified once per edit, not once per row per render.
  const json = useMemo(() => JSON.stringify(scenes), [scenes]);
  const uses = (id: string) => json.split(`"item":"${id}"`).length - 1;
  const upd = (id: string, fn: (h: HogItem) => void) =>
    set((x) => {
      const h = x.hogItems.find((y) => y.id === id);
      if (h) fn(h);
    });
  const fire = (h: HogItem, op: "go" | "release") => void sendMessage({ type: "hog", op, item: h.id, kind: h.kind, number: h.number, cue: "" });

  return (
    <div className="space-y-2 pt-1">
      <div className="flex items-center gap-2">
        <p className="flex-1 text-[11.5px] text-muted-foreground">Give each Hog cuelist, scene or macro a name. Cues then read “GO Rain lights” instead of “515”, and if a number changes on the console you fix it once here.</p>
        <Button size="xs" variant="outline" onClick={() => set((x) => x.hogItems.push({ id: uid("hog"), name: "New lighting cue", kind: "cuelist", number: "" }))}>
          <Plus /> Add
        </Button>
      </div>
      <div className="overflow-hidden rounded-lg border border-border">
        <div className="grid grid-cols-[1fr_110px_80px_56px_96px] items-center gap-2 border-b border-border bg-muted/40 px-3 py-1.5 text-[10.5px] font-medium uppercase tracking-wide text-muted-foreground">
          <span>Name</span>
          <span>Type</span>
          <span>Number</span>
          <span className="text-center">Used</span>
          <span className="text-right">Test on console</span>
        </div>
        {io.hogItems.map((h) => {
          const n = uses(h.id);
          return (
            <div key={h.id} className="group grid grid-cols-[1fr_110px_80px_56px_96px] items-center gap-2 border-b border-border/60 px-3 py-1.5 last:border-b-0 hover:bg-accent/30">
              <span className="flex min-w-0 items-center gap-2">
                <Lightbulb className="size-3.5 shrink-0 text-armed" />
                <input className="h-7 min-w-0 flex-1 rounded-md border border-transparent bg-transparent px-1.5 text-[12.5px] font-medium hover:border-input focus:border-input" defaultValue={h.name} key={h.id + h.name} onBlur={(e) => e.target.value.trim() && e.target.value !== h.name && upd(h.id, (x) => (x.name = e.target.value.trim()))} />
              </span>
              <SelectBox className="h-7" value={h.kind} onChange={(v) => upd(h.id, (x) => (x.kind = v))} options={KIND_OPTIONS} />
              <input className="h-7 w-full rounded-md border border-input bg-transparent px-2 font-mono text-[12.5px] tabular" defaultValue={h.number} key={h.id + h.number} placeholder="#" onBlur={(e) => e.target.value.trim() !== h.number && upd(h.id, (x) => (x.number = e.target.value.trim()))} />
              <span className={cn("text-center text-[11px] tabular", n ? "text-foreground/80" : "text-muted-foreground/50")} title={n ? `Used by ${n} cue action${n > 1 ? "s" : ""} / marker${n > 1 ? "s" : ""}` : "Not used yet"}>
                {n || "—"}
              </span>
              <span className="flex items-center justify-end gap-0.5">
                <Button size="icon-xs" variant="ghost" className="text-preview" title="GO on the console" disabled={!h.number} onClick={() => fire(h, "go")}>
                  <Play />
                </Button>
                <Button size="icon-xs" variant="ghost" className="text-live" title="Release on the console" disabled={!h.number} onClick={() => fire(h, "release")}>
                  <Square />
                </Button>
                <Button
                  size="icon-xs"
                  variant="ghost"
                  className="opacity-0 group-hover:opacity-100 hover:text-destructive focus-visible:opacity-100"
                  title={n ? "Delete (cues using it keep the number they had)" : "Delete"}
                  aria-label="Delete"
                  onClick={() => set((x) => (x.hogItems = x.hogItems.filter((y) => y.id !== h.id)))}
                >
                  <Trash2 />
                </Button>
              </span>
            </div>
          );
        })}
        {io.hogItems.length === 0 && <p className="px-3 py-6 text-center text-[11.5px] text-muted-foreground">No lighting cues yet. Add the cuelists you fire from the show.</p>}
      </div>
      <p className="text-[10.5px] text-muted-foreground">Tip: in a cue’s Lighting action, choose “Cuelist #…”, type a number and press the bookmark to save it here by name.</p>
    </div>
  );
}

function uniq(a: string[]) {
  return [...new Set(a)];
}

const ACTIONS: { value: IoAction["type"]; label: string }[] = [
  { value: "go", label: "GO (next live cue)" },
  { value: "back", label: "Back one cue" },
  { value: "take", label: "Take scene…" },
  { value: "takeNext", label: "Take next scene" },
  { value: "takeSelected", label: "Take live (scene in preview)" },
  { value: "fireCue", label: "Fire cue… of scene…" },
  { value: "blackout", label: "Blackout" },
  { value: "standby", label: "Standby" },
  { value: "freeze", label: "Freeze / resume" },
  { value: "select", label: "Preview scene…" },
  { value: "selectNext", label: "Preview next scene" },
  { value: "selectPrev", label: "Preview previous scene" },
];

function defaultAction(type: IoAction["type"], firstScene: string): IoAction {
  switch (type) {
    case "take":
    case "select":
      return { type, sceneId: firstScene };
    case "fireCue":
      return { type, sceneId: firstScene, index: 0 };
    case "blackout":
    case "standby":
      return { type, on: "toggle" };
    case "freeze":
      return { type, op: "toggle" };
    default:
      return { type } as IoAction;
  }
}

const MATCHES: { value: IoMatch["type"]; label: string }[] = [
  { value: "osc", label: "OSC address" },
  { value: "msc", label: "MSC GO" },
  { value: "midi.note", label: "MIDI note" },
  { value: "midi.cc", label: "MIDI CC" },
  { value: "midi.pc", label: "MIDI program" },
];

function defaultMatch(type: IoMatch["type"]): IoMatch {
  switch (type) {
    case "osc":
      return { type, address: "/hog/status/led/go/1", arg: 1 };
    case "msc":
      return { type, cue: "1", list: null };
    case "midi.note":
      return { type, channel: null, note: 60 };
    case "midi.cc":
      return { type, channel: null, cc: 1, value: null };
    case "midi.pc":
      return { type, channel: null, program: 0 };
  }
}

function TriggersTab() {
  const [io, set] = useIoSettings();
  const scenes = useProject((s) => s.project.scenes);
  const learn = useIo((s) => s.learn);
  const [learning, setLearning] = useState<string | null>(null);
  const upd = (id: string, fn: (t: IoTrigger) => void) =>
    set((x) => {
      const t = x.triggers.find((y) => y.id === id);
      if (t) fn(t);
    });
  const sceneOpts = scenes.map((s) => ({ value: s.id, label: `${s.number}. ${s.name}` }));
  const startLearn = (id: string) => {
    setLearning(id);
    useIo.setState({
      learn: (m) => {
        const match = matchFromIncoming(m);
        if (match) upd(id, (t) => (t.match = match));
        setLearning(null);
      },
    });
  };
  useEffect(() => {
    if (!learn) setLearning(null);
  }, [learn]);

  return (
    <div className="space-y-2 p-1">
      <div className="flex items-center gap-2">
        <p className="flex flex-1 items-center gap-1.5 text-[11.5px] text-muted-foreground">
          Let the console drive the show.
          <InfoTip>When a matching message arrives, the action runs on the live show. Press Learn, then press the button on the console to fill the match in.</InfoTip>
        </p>
        <Button size="xs" variant="outline" onClick={() => set((x) => x.triggers.push({ id: uid("trig"), name: `Trigger ${x.triggers.length + 1}`, enabled: true, match: defaultMatch("osc"), action: { type: "go" } }))}>
          <Plus /> Add trigger
        </Button>
      </div>
      {io.triggers.map((t) => (
        <div key={t.id} className={cn("space-y-1.5 rounded-lg border bg-card/50 p-2.5", t.enabled ? "border-border" : "border-border/50 opacity-60")}>
          <div className="flex items-center gap-1.5">
            <input className="h-7 flex-1 rounded-md border border-transparent bg-transparent px-1.5 text-[12.5px] font-medium hover:border-input focus:border-input" defaultValue={t.name} key={t.id + t.name} onBlur={(e) => e.target.value !== t.name && upd(t.id, (x) => (x.name = e.target.value))} />
            <Button size="xs" variant={learning === t.id ? "default" : "outline"} className={cn(learning === t.id && "animate-pulse bg-armed text-black")} onClick={() => (learning === t.id ? useIo.setState({ learn: null }) : startLearn(t.id))}>
              <Wand2 /> {learning === t.id ? "Waiting…" : "Learn"}
            </Button>
            <Button size="xs" variant={t.enabled ? "secondary" : "outline"} onClick={() => upd(t.id, (x) => (x.enabled = !x.enabled))}>
              {t.enabled ? "On" : "Off"}
            </Button>
            <Button size="icon-xs" variant="ghost" aria-label="Delete trigger" onClick={() => set((x) => (x.triggers = x.triggers.filter((y) => y.id !== t.id)))}>
              <Trash2 />
            </Button>
          </div>
          <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
            <span className="w-10 text-muted-foreground">When</span>
            <SelectBox className="h-6 w-[130px] text-[11px]" value={t.match.type} onChange={(v) => upd(t.id, (x) => (x.match = defaultMatch(v as IoMatch["type"])))} options={MATCHES} />
            <MatchFields m={t.match} onChange={(m) => upd(t.id, (x) => (x.match = m))} />
          </div>
          <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
            <span className="w-10 text-muted-foreground">Do</span>
            <SelectBox className="h-6 w-[190px] text-[11px]" value={t.action.type} onChange={(v) => upd(t.id, (x) => (x.action = defaultAction(v as IoAction["type"], scenes[0]?.id ?? "")))} options={ACTIONS} />
            {(t.action.type === "take" || t.action.type === "select" || t.action.type === "fireCue") && (
              <SelectBox className="h-6 w-[200px] text-[11px]" value={t.action.sceneId} onChange={(v) => upd(t.id, (x) => ((x.action as { sceneId: string }).sceneId = v))} options={sceneOpts} />
            )}
            {t.action.type === "fireCue" && (
              <>
                <span className="text-muted-foreground">cue #</span>
                <NumberInput className="h-6 w-14" value={t.action.index + 1} min={1} step={1} onChange={(v) => upd(t.id, (x) => ((x.action as { index: number }).index = Math.max(0, Math.round(v) - 1)))} />
              </>
            )}
            {(t.action.type === "blackout" || t.action.type === "standby") && (
              <SelectBox className="h-6 w-[100px] text-[11px]" value={String(t.action.on)} onChange={(v) => upd(t.id, (x) => ((x.action as { on: boolean | "toggle" }).on = v === "toggle" ? "toggle" : v === "true"))} options={[{ value: "toggle", label: "toggle" }, { value: "true", label: "on" }, { value: "false", label: "off" }]} />
            )}
            {t.action.type === "freeze" && (
              <SelectBox className="h-6 w-[100px] text-[11px]" value={t.action.op} onChange={(v) => upd(t.id, (x) => ((x.action as { op: string }).op = v))} options={[{ value: "toggle", label: "toggle" }, { value: "pause", label: "freeze" }, { value: "resume", label: "resume" }]} />
            )}
            <span className="ml-auto text-muted-foreground">{describeMatch(t.match)} → {describeIoAction(t.action)}</span>
          </div>
        </div>
      ))}
      {io.triggers.length === 0 && <p className="px-2 py-4 text-center text-[11px] text-muted-foreground">No custom triggers. MSC cue-following and the built-in /sls OSC commands work without any.</p>}
      <Section title="Test without hardware">
        <div className="flex flex-wrap gap-1.5">
          <Button size="xs" variant="outline" onClick={() => injectIncoming({ kind: "osc", address: "/sls/go", args: [] })}>Simulate /sls/go</Button>
          <Button size="xs" variant="outline" onClick={() => injectIncoming({ kind: "midi", bytes: [0x90, 60, 100] })}>Simulate note 60</Button>
          <Button size="xs" variant="outline" onClick={() => injectIncoming({ kind: "midi", bytes: [0xf0, 0x7f, io.midi.mscDeviceId, 0x02, 0x01, 0x01, 0x31, 0xf7] })}>Simulate MSC GO cue 1</Button>
        </div>
      </Section>
    </div>
  );
}

function MatchFields({ m, onChange }: { m: IoMatch; onChange: (m: IoMatch) => void }) {
  const lbl = (s: string) => <span className="text-muted-foreground">{s}</span>;
  const ch = (channel: number | null, set: (c: number | null) => void) => (
    <>
      {lbl("ch")}
      <SelectBox className="h-6 w-[70px] text-[11px]" value={channel === null ? "any" : String(channel)} onChange={(v) => set(v === "any" ? null : +v)} options={[{ value: "any", label: "any" }, ...Array.from({ length: 16 }, (_, i) => ({ value: String(i), label: String(i + 1) }))]} />
    </>
  );
  switch (m.type) {
    case "osc":
      return (
        <>
          <input className="h-6 w-[200px] rounded-md border border-input bg-transparent px-2 font-mono text-[11px]" defaultValue={m.address} key={m.address} onBlur={(e) => e.target.value.trim() !== m.address && onChange({ ...m, address: e.target.value.trim() })} />
          {lbl("arg")}
          <input
            className="h-6 w-16 rounded-md border border-input bg-transparent px-2 font-mono text-[11px]"
            defaultValue={m.arg === null ? "" : String(m.arg)}
            key={String(m.arg)}
            placeholder="any"
            onBlur={(e) => {
              const v = e.target.value.trim();
              onChange({ ...m, arg: v === "" ? null : Number.isFinite(+v) ? +v : v });
            }}
          />
        </>
      );
    case "msc":
      return (
        <>
          {lbl("cue")}
          <input className="h-6 w-16 rounded-md border border-input bg-transparent px-2 font-mono text-[11px]" defaultValue={m.cue ?? ""} key={m.cue ?? ""} placeholder="any" onBlur={(e) => onChange({ ...m, cue: e.target.value.trim() || null })} />
          {lbl("list")}
          <input className="h-6 w-14 rounded-md border border-input bg-transparent px-2 font-mono text-[11px]" defaultValue={m.list ?? ""} key={m.list ?? ""} placeholder="any" onBlur={(e) => onChange({ ...m, list: e.target.value.trim() || null })} />
        </>
      );
    case "midi.note":
      return (
        <>
          {lbl("note")}
          <NumberInput className="h-6 w-14" value={m.note} min={0} max={127} step={1} onChange={(v) => onChange({ ...m, note: Math.round(v) })} />
          {ch(m.channel, (c) => onChange({ ...m, channel: c }))}
        </>
      );
    case "midi.cc":
      return (
        <>
          {lbl("CC")}
          <NumberInput className="h-6 w-14" value={m.cc} min={0} max={127} step={1} onChange={(v) => onChange({ ...m, cc: Math.round(v) })} />
          {lbl("value")}
          <input className="h-6 w-14 rounded-md border border-input bg-transparent px-2 font-mono text-[11px]" defaultValue={m.value === null ? "" : String(m.value)} key={String(m.value)} placeholder="any" onBlur={(e) => onChange({ ...m, value: e.target.value.trim() === "" ? null : Math.round(+e.target.value) })} />
          {ch(m.channel, (c) => onChange({ ...m, channel: c }))}
        </>
      );
    case "midi.pc":
      return (
        <>
          {lbl("program")}
          <NumberInput className="h-6 w-14" value={m.program} min={0} max={127} step={1} onChange={(v) => onChange({ ...m, program: Math.round(v) })} />
          {ch(m.channel, (c) => onChange({ ...m, channel: c }))}
        </>
      );
  }
}

function LogTab() {
  const log = useIo((s) => s.log);
  const counters = useIo((s) => s.counters);
  const lastIn = useIo((s) => s.lastIn);
  const [msg, setMsg] = useState(() => defaultMessage("osc"));
  return (
    <div className="space-y-2 p-1">
      <div className="flex items-center gap-3 text-[11px] text-muted-foreground">
        <Activity className="size-3.5" /> in {counters.in} · out {counters.out}
        {lastIn && (
          <span className="ml-auto flex items-center gap-1.5">
            <Radio className="size-3.5 text-preview" /> last: {describeIncoming(lastIn.msg)}
          </span>
        )}
        <Button size="xs" variant="ghost" onClick={() => useIo.setState({ log: [] })}>
          Clear
        </Button>
      </div>
      <div className="h-[240px] overflow-y-auto rounded-md border border-border bg-black/30 p-1.5 font-mono text-[11px]">
        {log.length === 0 && <p className="p-2 text-muted-foreground">Nothing yet. Incoming and outgoing messages, port changes and errors appear here.</p>}
        {[...log].reverse().map((e) => (
          <div key={e.id} className={cn("flex gap-2 px-1 py-px", e.dir === "error" && "text-destructive", e.dir === "in" && "text-preview", e.dir === "out" && "text-armed", e.dir === "info" && "text-muted-foreground")}>
            <span className="w-[72px] shrink-0 tabular text-muted-foreground">{new Date(e.at).toLocaleTimeString([], { hour12: false })}</span>
            <span className="w-8 shrink-0 uppercase">{e.dir === "in" ? "←" : e.dir === "out" ? "→" : e.dir === "error" ? "!" : "·"}</span>
            <span className="break-all">{e.text}</span>
          </div>
        ))}
      </div>
      <Section title="Send a test message">
        <MessageFields m={msg} onChange={setMsg} />
      </Section>
      <p className="text-[10.5px] leading-snug text-muted-foreground">Cues send with a Lighting, StageMics, Sound desk or MIDI / OSC action; clips send at a time with Time markers (Build → select the clip or video).</p>
    </div>
  );
}
