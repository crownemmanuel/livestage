import { useEffect, useMemo, useRef, useState } from "react";
import { Armchair, AudioLines, Box, Check, ChevronDown, Film, FolderOpen, Image as ImageIcon, Maximize2, Pause, Play, Search, Trash2, Upload, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { ScrollArea } from "@/components/ui/scroll-area";
import { cn } from "@/lib/utils";
import { fileManagerName, importAssets, isTauri, playableUrl, revealAsset } from "@/core/platform";
import type { Asset, AssetType, RoomView, Scene } from "@/core/types";
import { useProject } from "@/store/project";
import { useAssetInfo } from "../assetThumbs";
import { MediaBadge } from "./MediaBadge";
import { ingestAssets } from "@/engine/media";
import { startAssetDrag, useMediaDrop } from "../mediaDrop";

const TYPE_ICON: Record<AssetType, typeof Film> = { video: Film, image: ImageIcon, audio: AudioLines, model: Box };

const fmtDur = (s?: number) => (s ? `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, "0")}` : "");

// One scan per show edit, shared by every open browser (the scan stringifies the whole show).
let usedMemo: { scenes: Scene[]; assets: Asset[]; rooms: RoomView[]; set: Set<string> } | null = null;
function usedAssetIds(scenes: Scene[], assets: Asset[], rooms: RoomView[] = []): Set<string> {
  if (usedMemo && usedMemo.scenes === scenes && usedMemo.assets === assets && usedMemo.rooms === rooms) return usedMemo.set;
  // Ids come in more than one shape (imported vs built-in), so look each one up as a quoted value. Room photos count as used.
  const json = JSON.stringify([scenes.map((s) => ({ ...s, thumbnail: null })), rooms]);
  const set = new Set(assets.filter((a) => json.includes(`"${a.id}"`)).map((a) => a.id));
  usedMemo = { scenes, assets, rooms, set };
  return set;
}

/** Asset ids referenced anywhere in the show. */
function useUsedAssets() {
  const scenes = useProject((s) => s.project.scenes);
  const assets = useProject((s) => s.project.assets);
  const rooms = useProject((s) => s.project.roomViews);
  return useMemo(() => usedAssetIds(scenes, assets, rooms), [scenes, assets, rooms]);
}

function useImport() {
  const [busy, setBusy] = useState(false);
  const run = async () => {
    setBusy(true);
    try {
      const a = await importAssets();
      // Lands in the library at once; videos are probed and, when the wall would not play them well, re-encoded.
      if (a.length) await ingestAssets(a);
    } finally {
      setBusy(false);
    }
  };
  return [busy, run] as const;
}

/** Open the Room view with this image or video on the wall (Room's own store loads with it, on demand). */
function RoomButton({ asset, className }: { asset: Asset; className?: string }) {
  if (asset.type !== "image" && (asset.type !== "video" || asset.alphaPacked)) return null;
  return (
    <button
      type="button"
      className={cn("text-muted-foreground hover:text-foreground", className)}
      title="See it on the wall in the room"
      aria-label="See it on the wall in the room"
      onClick={(e) => {
        e.stopPropagation();
        void import("../room/roomStore").then(({ useRoom }) => {
          useRoom.setState({ assetId: asset.id });
          useProject.getState().setMode("room");
        });
      }}
    >
      <Armchair className="size-3.5" />
    </button>
  );
}

/** Small picture of an asset: its frame / image, or a type icon. Videos play while hovered (large only). */
export function AssetThumb({ asset, className, playOnHover = false }: { asset: Asset; className?: string; playOnHover?: boolean }) {
  const info = useAssetInfo(asset);
  const [hover, setHover] = useState(false);
  const Icon = TYPE_ICON[asset.type];
  return (
    <div className={cn("relative grid shrink-0 place-items-center overflow-hidden rounded bg-black/60 text-muted-foreground", className)} onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)}>
      {playOnHover && hover && asset.type === "video" && !asset.alphaPacked ? (
        <video src={playableUrl(asset) ?? undefined} className="h-full w-full object-contain" autoPlay muted loop playsInline />
      ) : info?.src ? (
        <img src={info.src} alt="" className="h-full w-full object-contain" draggable={false} />
      ) : (
        <Icon className="size-4 opacity-60" />
      )}
      {asset.type === "video" && info?.duration ? <span className="absolute bottom-0.5 right-0.5 rounded bg-black/75 px-1 text-[9.5px] tabular text-white">{fmtDur(info.duration)}</span> : null}
    </div>
  );
}

/**
 * Listening to sounds in the browser: one at a time, on this computer's speakers (like auditioning a voice), stopped
 * when the browser closes. Never part of the show: no cue, no sound event, nothing reaches the program run.
 */
function useSoundPreview(open: boolean) {
  const ref = useRef<HTMLAudioElement | null>(null);
  const [state, setState] = useState<{ id: string; t: number; dur: number } | null>(null);
  const stop = () => {
    const el = ref.current;
    // Pausing fires a last timeupdate: unhook first, or it marks the sound as playing again.
    if (el) el.ontimeupdate = el.onloadedmetadata = el.onended = el.onerror = null;
    el?.pause();
    ref.current = null;
    setState(null);
  };
  const toggle = (a: Asset) => {
    const was = state?.id;
    stop();
    const url = playableUrl(a);
    if (was === a.id || !url) return;
    const el = new Audio(url);
    const tick = () => setState({ id: a.id, t: el.currentTime, dur: Number.isFinite(el.duration) ? el.duration : 0 });
    el.ontimeupdate = tick;
    el.onloadedmetadata = tick;
    el.onended = stop;
    el.onerror = stop;
    ref.current = el;
    setState({ id: a.id, t: 0, dur: 0 });
    void el.play().catch(stop);
  };
  useEffect(() => {
    if (!open) stop();
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => ref.current?.pause(), []);
  return { playing: state, toggle };
}

/** The picture area of a sound card: play / stop, with how far it has got. */
function SoundPreview({ asset, playing, onToggle }: { asset: Asset; playing: { t: number; dur: number } | null; onToggle: () => void }) {
  const info = useAssetInfo(asset);
  const dur = playing?.dur || info?.duration || 0;
  return (
    <button
      type="button"
      className="group/snd relative grid aspect-video w-full place-items-center bg-black/60 text-muted-foreground hover:text-foreground"
      title={playing ? "Stop" : "Listen (on this computer's speakers)"}
      onClick={(e) => {
        e.stopPropagation();
        onToggle();
      }}
    >
      <span className={cn("grid size-11 place-items-center rounded-full border", playing ? "border-preview bg-preview/20 text-preview" : "border-white/20 bg-white/5")}>
        {playing ? <Pause className="size-5" /> : <Play className="size-5 translate-x-px" />}
      </span>
      {(playing || dur > 0) && (
        <span className="absolute bottom-1 right-1.5 rounded bg-black/75 px-1 text-[9.5px] tabular text-white">
          {playing ? `${fmtDur(playing.t) || "0:00"} / ` : ""}
          {fmtDur(dur)}
        </span>
      )}
      {playing && dur > 0 && <span className="absolute bottom-0 left-0 h-0.5 bg-preview" style={{ width: `${Math.min(100, (playing.t / dur) * 100)}%` }} />}
    </button>
  );
}

/** Sidebar library: thumbnails, import, and a button that opens the big browser. */
export function AssetLibrary() {
  const assets = useProject((s) => s.project.assets);
  const used = useUsedAssets();
  const [busy, doImport] = useImport();
  const [big, setBig] = useState(false);
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex items-center gap-1 px-3 py-2">
        <h2 className="text-[10px] font-semibold uppercase tracking-[0.14em] text-muted-foreground">Asset library</h2>
        <span className="text-[10.5px] text-muted-foreground">{assets.length}</span>
        <Button size="icon-xs" variant="ghost" className="ml-auto" title="Open the library large" aria-label="Expand library" onClick={() => setBig(true)}>
          <Maximize2 />
        </Button>
        <Button size="xs" variant="outline" disabled={busy} onClick={() => void doImport()}>
          <Upload /> {busy ? "Importing…" : "Import"}
        </Button>
      </div>
      <ScrollArea className="min-h-0 flex-1">
        <ul className="space-y-px px-2 pb-2">
          {assets.map((a) => (
            <li key={a.id} draggable onDragStart={(e) => startAssetDrag(e, a)} title="Drag onto a component or a media field" className="group flex cursor-grab items-center gap-2 rounded px-1.5 py-1 text-[12px] hover:bg-accent/50 active:cursor-grabbing">
              <AssetThumb asset={a} className="h-7 w-12" />
              <span className="min-w-0 flex-1 truncate" title={a.path ?? a.name}>
                {a.name} {a.planned && !a.url && <PlannedTag planned={a.planned} />}
              </span>
              {a.ephemeral && <span className="text-[9.5px] text-armed" title="Imported in the browser: available until reload">session</span>}
              <MediaBadge asset={a} />
              <RoomButton asset={a} className="hidden group-hover:block" />
              {!used.has(a.id) && !a.builtIn && (
                <button className="hidden text-muted-foreground hover:text-destructive group-hover:block" onClick={() => useProject.getState().removeAsset(a.id)} aria-label="Remove asset">
                  <Trash2 className="size-3.5" />
                </button>
              )}
            </li>
          ))}
          {assets.length === 0 && (
            <li className="px-2 py-3 text-[11.5px] leading-snug text-muted-foreground">
              Import images, videos (MP4, WebM with alpha, HEVC alpha .mov), GLB/glTF models and audio. Files are copied into the show library; a video the wall would not play well is re-encoded for it.
            </li>
          )}
        </ul>
      </ScrollArea>
      {big && <AssetBrowser open={big} onOpenChange={setBig} />}
    </div>
  );
}

const FILTERS: { value: AssetType | "all"; label: string }[] = [
  { value: "all", label: "All" },
  { value: "video", label: "Videos" },
  { value: "image", label: "Images" },
  { value: "audio", label: "Audio" },
  { value: "model", label: "3D models" },
];

/** Choosing media for a field: which kinds fit, what is chosen now, and where the choice goes. */
/**
 * Open the asset's own file in Finder / Explorer. Hidden in the browser (no file manager to open) and
 * on a file that lives inside the app bundle; a failure shows as a red button with the reason.
 */
export function RevealButton({ asset, className }: { asset: Asset; className?: string }) {
  const [err, setErr] = useState<string | null>(null);
  if (!isTauri) return null;
  const go = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setErr(null);
    void revealAsset(asset).catch((x) => setErr(x instanceof Error ? x.message : String(x)));
  };
  return (
    <Button
      size="icon-xs"
      variant="ghost"
      className={cn("shrink-0", err ? "text-destructive" : "text-muted-foreground hover:text-foreground", className)}
      aria-label={`Show the file in ${fileManagerName}`}
      title={err ?? `Show \u201c${asset.name}\u201d in ${fileManagerName}`}
      onClick={go}
    >
      <FolderOpen />
    </Button>
  );
}

export interface AssetPick {
  types: AssetType[];
  value: string | null;
  onPick: (id: string | null) => void;
  title?: string;
}

/**
 * The library large: a searchable grid of thumbnails; videos play while hovered. With `pick`
 * it is a chooser: only fitting kinds show, a click picks and closes, "None" clears.
 */
export function AssetBrowser({ open, onOpenChange, pick }: { open: boolean; onOpenChange: (o: boolean) => void; pick?: AssetPick }) {
  const assets = useProject((s) => s.project.assets);
  const used = useUsedAssets();
  const [busy, doImport] = useImport();
  const [q, setQ] = useState("");
  const [type, setType] = useState<AssetType | "all">("all");
  const [unusedOnly, setUnusedOnly] = useState(false);
  const sound = useSoundPreview(open);
  const query = q.trim().toLowerCase();
  const allowed = (a: Asset) => !pick || pick.types.includes(a.type);
  const shown = assets.filter((a) => allowed(a) && (type === "all" || a.type === type) && (!query || a.name.toLowerCase().includes(query)) && (!unusedOnly || !used.has(a.id)));
  const filters = pick ? FILTERS.filter((f) => f.value === "all" || pick.types.includes(f.value)) : FILTERS;
  const choose = (id: string | null) => {
    pick?.onPick(id);
    onOpenChange(false);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex h-[84vh] flex-col sm:max-w-[min(1200px,94vw)]">
        <DialogHeader>
          <DialogTitle>{pick ? (pick.title ?? "Choose media") : "Asset library"}</DialogTitle>
          <DialogDescription>{pick ? "Click to choose. Hover a video to play it; press ▶ on a sound to hear it." : "Every picture, video, sound and model in the show. Hover a video to play it; press ▶ on a sound to hear it."}</DialogDescription>
        </DialogHeader>
        <div className="flex flex-wrap items-center gap-2">
          <label className="flex h-8 w-[260px] items-center gap-2 rounded-md border border-border bg-well px-2 text-muted-foreground focus-within:border-ring">
            <Search className="size-3.5 shrink-0" />
            <input className="min-w-0 flex-1 bg-transparent text-[13px] text-foreground outline-none placeholder:text-muted-foreground/70" placeholder="Find an asset" value={q} onChange={(e) => setQ(e.target.value)} />
            {q && (
              <button type="button" onClick={() => setQ("")} aria-label="Clear search">
                <X className="size-3.5" />
              </button>
            )}
          </label>
          <div className="flex gap-1">
            {filters.length > 2 && filters.map((f) => (
              <Button key={f.value} size="xs" variant={type === f.value ? "secondary" : "ghost"} className="h-7" onClick={() => setType(f.value)}>
                {f.label}
              </Button>
            ))}
          </div>
          <Button size="xs" variant={unusedOnly ? "secondary" : "ghost"} className="h-7" onClick={() => setUnusedOnly(!unusedOnly)}>
            Not used yet
          </Button>
          <span className="text-[11.5px] text-muted-foreground">{shown.length} shown</span>
          {pick && (
            <Button size="sm" variant="ghost" className="ml-auto" onClick={() => choose(null)}>
              <X /> None
            </Button>
          )}
          <Button size="sm" variant="outline" className={pick ? "" : "ml-auto"} disabled={busy} onClick={() => void doImport()}>
            <Upload /> {busy ? "Importing…" : "Import"}
          </Button>
        </div>
        <ScrollArea className="min-h-0 flex-1">
          <div className="grid gap-3 pb-2 pr-3" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(190px, 1fr))" }}>
            {shown.map((a) => {
              const Icon = TYPE_ICON[a.type];
              const isUsed = used.has(a.id);
              return (
                <div
                  key={a.id}
                  className={cn("group overflow-hidden rounded-lg border bg-card/50", pick ? "cursor-pointer hover:border-preview/70" : "", pick?.value === a.id ? "border-preview ring-2 ring-preview/60" : "border-border")}
                  onClick={pick ? () => choose(a.id) : undefined}
                >
                  {a.type === "audio" ? (
                    <SoundPreview asset={a} playing={sound.playing?.id === a.id ? sound.playing : null} onToggle={() => sound.toggle(a)} />
                  ) : (
                    <AssetThumb asset={a} className="aspect-video w-full rounded-none" playOnHover />
                  )}
                  <div className="flex items-start gap-1.5 p-2">
                    <Icon className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
                    <div className="min-w-0 flex-1">
                      <div className="line-clamp-2 text-[12px] font-medium leading-snug" title={a.path ?? a.name}>
                        {a.name} {a.planned && !a.url && <PlannedTag planned={a.planned} />}
                      </div>
                      <div className="mt-0.5 flex items-center gap-1.5 text-[10.5px] text-muted-foreground">
                        <span className={isUsed ? "text-preview" : ""}>{isUsed ? "in the show" : "not used"}</span>
                        {a.builtIn && <span>· built-in</span>}
                        {a.ephemeral && <span className="text-armed">· until reload</span>}
                        <MediaBadge asset={a} detail />
                      </div>
                    </div>
                    {pick?.value === a.id && <Check className="mt-0.5 size-4 shrink-0 text-preview" />}
                    {!pick && <RoomButton asset={a} className="mt-0.5 opacity-0 group-hover:opacity-100" />}
                    {!pick && <RevealButton asset={a} className="opacity-0 group-hover:opacity-100" />}
                    {!pick && !isUsed && !a.builtIn && (
                      <Button size="icon-xs" variant="ghost" className="opacity-0 hover:text-destructive group-hover:opacity-100" aria-label="Remove asset" title="Remove from the library" onClick={() => useProject.getState().removeAsset(a.id)}>
                        <Trash2 />
                      </Button>
                    )}
                  </div>
                </div>
              );
            })}
            {shown.length === 0 && <p className="col-span-full py-10 text-center text-[12px] text-muted-foreground">Nothing matches.</p>}
          </div>
        </ScrollArea>
      </DialogContent>
    </Dialog>
  );
}

/** A media field: shows the chosen asset's thumbnail and name; click opens the library to choose. */
/** A planned asset (picked, not downloaded yet): nothing plays until its file arrives. */
function PlannedTag({ planned }: { planned: NonNullable<Asset["planned"]> }) {
  const tip = ["Planned, not downloaded yet: nothing plays until the file arrives.", planned.note, planned.link].filter(Boolean).join("\n");
  return (
    <span title={tip} className="ml-1 shrink-0 rounded bg-amber-500/20 px-1 py-px text-[9.5px] font-semibold uppercase tracking-wide text-amber-300">
      planned
    </span>
  );
}

export function AssetPickerButton({ types, value, onChange, placeholder = "Choose media…", className, title }: { types: AssetType[]; value: string | null; onChange: (id: string | null) => void; placeholder?: string; className?: string; title?: string }) {
  const asset = useProject((s) => (value ? s.project.assets.find((a) => a.id === value) : undefined));
  const [open, setOpen] = useState(false);
  const { over, dropProps } = useMediaDrop(types, (list) => onChange(list[0].id));
  return (
    <>
      <div
        {...dropProps}
        className={cn("flex h-8 w-full min-w-0 items-center rounded-md border border-input bg-transparent text-[12px]", over && "border-preview bg-preview/10 ring-2 ring-preview/50", className)}
      >
        <button type="button" onClick={() => setOpen(true)} className="flex h-full min-w-0 flex-1 items-center gap-2 rounded-l-md px-1.5 text-left hover:bg-accent/40">
          {asset ? <AssetThumb asset={asset} className="h-6 w-10" /> : <span className="grid h-6 w-10 place-items-center rounded bg-black/40 text-muted-foreground">{types.length === 1 ? (() => { const I = TYPE_ICON[types[0]]; return <I className="size-3.5" />; })() : <Film className="size-3.5" />}</span>}
          <span className={cn("min-w-0 flex-1 truncate", !asset && "text-muted-foreground")}>{asset ? asset.name : value ? "missing asset" : placeholder}</span>
          {asset?.planned && !asset.url && <PlannedTag planned={asset.planned} />}
          <ChevronDown className="size-3.5 shrink-0 opacity-60" />
        </button>
        {asset && <RevealButton asset={asset} className="mr-0.5" />}
      </div>
      {/* Mounted only while open: a closed browser still subscribed to the show and scanned it on every edit. */}
      {open && <AssetBrowser open={open} onOpenChange={setOpen} pick={{ types, value, onPick: onChange, title }} />}
    </>
  );
}
