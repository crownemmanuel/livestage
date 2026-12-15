// The LiveStage Bridge link (docs/BRIDGE.md): the projector computer behind the set shows a picture (a night sky)
// (or a video, played in step with the show) that follows the live show. LiveStage pushes the show's bridge pictures and scene list to it (only images it does
// not hold travel, by sha256), and on every change of the live program puts the right picture up, or black under
// transition videos, fades to black and blackouts (core/bridge.ts decides which).
//
// Off (Settings → LiveStage Bridge) means nothing here runs: no polling, no subscriptions (the module is imported
// only when the link is switched on, see startBridgeWhenOn). Desktop app, operator window only. Requests run in
// the Rust shell (src-tauri/src/bridge.rs) with short timeouts and are never awaited by the show.

import { create } from "zustand";
import { isTauri } from "@/core/platform";
import { bridgeAssetIds, bridgeScenes, bridgeTarget, type BridgeTarget } from "@/core/bridge";
import type { BridgeSettings } from "@/core/types";
import { useProject } from "@/store/project";
import { useShow } from "@/store/show";
import { useStageNet } from "./stageNet";
import type { BridgeHello, BridgeScenesBody, BridgeShowBody } from "../../shared/bridgeProtocol";

/** The bridge counts as answering when its hello is younger than this. */
export const BRIDGE_ALIVE_MS = 8000;
const HELLO_EVERY_MS = 3000;
const SYNC_DEBOUNCE_MS = 1500;

export interface BridgeSyncState {
  state: "idle" | "syncing" | "ok" | "error";
  at: number;
  /** Pictures the show has for the bridge, sent now, and the ones that failed (asset name: why). */
  images: number;
  uploaded: number;
  failed: string[];
  error: string | null;
}

interface BridgeStore {
  on: boolean;
  /** Last /bridge/hello, with when it came. */
  hello: (BridgeHello & { at: number }) | null;
  /** Why the last hello failed (null while answering). */
  error: string | null;
  sync: BridgeSyncState;
  /** asset id → sha256, from the last push. */
  sha: Record<string, string>;
  /** What LiveStage wants up, and what it last sent. */
  target: BridgeTarget | null;
  sent: { key: string; label: string; at: number; ok: boolean; error: string | null } | null;
}

export const useBridge = create<BridgeStore>(() => ({
  on: false,
  hello: null,
  error: null,
  sync: { state: "idle", at: 0, images: 0, uploaded: 0, failed: [], error: null },
  sha: {},
  target: null,
  sent: null,
}));

const settings = (): BridgeSettings | undefined => useProject.getState().project.io?.bridge;
const base = (s = settings()) => (s ? `http://${s.host.trim() || "127.0.0.1"}:${s.port}` : "");
export const bridgeAlive = () => {
  const h = useBridge.getState().hello;
  return !!h && Date.now() - h.at < BRIDGE_ALIVE_MS;
};

async function http(method: "GET" | "POST", path: string, body?: unknown, timeoutMs = 2500): Promise<{ status: number; json: any }> {
  const { invoke } = await import("@tauri-apps/api/core");
  const r = await invoke<{ status: number; body: string }>("bridge_http", { base: base(), method, path, body: body === undefined ? null : JSON.stringify(body), timeoutMs });
  let json: any = null;
  try {
    json = r.body ? JSON.parse(r.body) : null;
  } catch {
    json = null;
  }
  return { status: r.status, json };
}

// ---------------------------------------------------------------- hello

async function hello() {
  if (!settings()?.enabled) return;
  const was = bridgeAlive();
  try {
    const r = await http("GET", "/bridge/hello", undefined, 1500);
    if (r.status !== 200 || r.json?.app !== "bridge") throw new Error(`not a LiveStage Bridge (answered ${r.status})`);
    useBridge.setState({ hello: { ...(r.json as BridgeHello), at: Date.now() }, error: null });
    // Just found (again): bring it up to date, then put up what the show wants.
    if (!was) {
      lastSyncKey = "";
      await syncNow();
      resend();
    } else {
      // It restarted or someone picked by hand while following: put the show's picture back.
      const want = useBridge.getState().target?.assetId ?? null;
      const showing = r.json.showing?.image ?? null;
      const wantSha = want ? (useBridge.getState().sha[want] ?? null) : null;
      if (r.json.follow && r.json.showing?.from !== "livestage" && showing !== wantSha) resend();
    }
  } catch (e) {
    useBridge.setState({ error: String(e) });
  }
}

// ---------------------------------------------------------------- sync (pictures + scene list)

let lastSyncKey = "";
let syncing: Promise<void> | null = null;
let syncTimer: ReturnType<typeof setTimeout> | null = null;

/** What a push depends on: the pictures (and their files) and the scene list. */
function syncKey(): string {
  const p = useProject.getState().project;
  const files = bridgeAssetIds(p).map((id) => `${id}=${p.assets.find((a) => a.id === id)?.path ?? ""}`);
  return JSON.stringify([base(), p.name, files, p.scenes.map((s) => [s.id, s.name, s.groupId, s.bridgeImage ?? null]), (p.groups ?? []).map((g) => [g.id, g.name])]);
}

/** Send the bridge the pictures it lacks and the show's scene list (`extra`: pictures no scene or cue uses yet). */
export function syncNow(force = false, extra: string[] = []): Promise<void> {
  if (syncing) return syncing;
  if (!settings()?.enabled || !isTauri) return Promise.resolve();
  const key = syncKey();
  if (!force && key === lastSyncKey && useBridge.getState().sync.state === "ok") return Promise.resolve();
  syncing = (async () => {
    const p = useProject.getState().project;
    const ids = [...new Set([...bridgeAssetIds(p), ...extra, ...Object.keys(useBridge.getState().sha)])].filter((id) => p.assets.some((a) => a.id === id));
    useBridge.setState((s) => ({ sync: { ...s.sync, state: "syncing", images: ids.length, error: null } }));
    try {
      const failed: string[] = [];
      const withFile = ids.map((id) => ({ id, a: p.assets.find((x) => x.id === id) })).filter(({ id, a }) => {
        if (!a?.path) failed.push(`${a?.name ?? id}: no file on this computer`);
        return !!a?.path;
      });
      const { invoke } = await import("@tauri-apps/api/core");
      const pushed = await invoke<{ path: string; sha: string | null; uploaded: boolean; error: string | null }[]>("bridge_push_images", { base: base(), paths: withFile.map((x) => x.a!.path!) });
      const sha: Record<string, string> = {};
      let uploaded = 0;
      withFile.forEach(({ id, a }, i) => {
        const r = pushed[i];
        if (r?.sha && !r.error) sha[id] = r.sha;
        if (r?.uploaded) uploaded++;
        if (r?.error) failed.push(`${a!.name}: ${r.error}`);
      });
      useBridge.setState({ sha });
      const body: BridgeScenesBody = { show: p.name, from: useStageNet.getState().host || "LiveStage", scenes: bridgeScenes(p, (id) => sha[id] ?? null) };
      const r = await http("POST", "/bridge/scenes", body, 8000);
      if (r.status !== 200) throw new Error(r.json?.missing ? `the bridge is missing ${r.json.missing.length} picture(s)` : `the bridge answered ${r.status}`);
      lastSyncKey = key;
      useBridge.setState({ sync: { state: failed.length ? "error" : "ok", at: Date.now(), images: ids.length, uploaded, failed, error: failed.length ? `${failed.length} picture(s) not sent` : null } });
    } catch (e) {
      useBridge.setState((s) => ({ sync: { ...s.sync, state: "error", at: Date.now(), error: String(e) } }));
    } finally {
      syncing = null;
    }
  })();
  return syncing;
}

function scheduleSync() {
  if (syncTimer) clearTimeout(syncTimer);
  syncTimer = setTimeout(() => {
    syncTimer = null;
    if (bridgeAlive() && syncKey() !== lastSyncKey) void syncNow().then(resend);
  }, SYNC_DEBOUNCE_MS);
}

// ---------------------------------------------------------------- following the show

const isVideo = (assetId: string | null) => !!assetId && useProject.getState().project.assets.find((a) => a.id === assetId)?.type === "video";
/** What is up: black, a still, or a video and when it started (a bridge cue fired again restarts it). */
const wantKey = (t: BridgeTarget | null) => (!t?.assetId ? "black" : isVideo(t.assetId) ? `${t.assetId}@${Math.round(t.start ?? 0)}` : t.assetId);
/** The asset a sent key names. */
export const keyAsset = (key: string) => (key === "black" ? null : key.split("@")[0]);
let lastSentKey: string | null = null;
let boundary: ReturnType<typeof setTimeout> | null = null;

/** Work out what the projector should show now; send it when it changed. */
function evaluate() {
  const t = bridgeTarget(useShow.getState().program, useProject.getState().project, Date.now());
  useBridge.setState({ target: t });
  if (boundary) clearTimeout(boundary);
  boundary = t.until ? setTimeout(evaluate, Math.max(0, t.until - Date.now()) + 30) : null;
  const key = wantKey(t);
  if (key !== lastSentKey) void send(t);
}

/** Put the current target up again (after a reconnect or a sync). */
function resend() {
  lastSentKey = null;
  evaluate();
}

async function send(t: BridgeTarget, retried = false) {
  const key = wantKey(t);
  lastSentKey = key;
  if (!settings()?.enabled) return;
  const video = isVideo(t.assetId);
  if (video && (useBridge.getState().hello?.protocol ?? 0) < 2) {
    // A bridge from before video support: black, and say why.
    useBridge.setState({ sent: { key, label: t.label, at: Date.now(), ok: false, error: "This bridge cannot play videos: update LiveStage Bridge" } });
    t = { ...t, assetId: null };
  }
  let sha = t.assetId ? (useBridge.getState().sha[t.assetId] ?? null) : null;
  if (t.assetId && !sha) {
    // A picture the bridge has not been given yet (just chosen): push, then show.
    await syncNow(true, [t.assetId]);
    sha = useBridge.getState().sha[t.assetId] ?? null;
    if (!sha) {
      useBridge.setState({ sent: { key, label: t.label, at: Date.now(), ok: false, error: "That picture could not be sent to the bridge" } });
      return;
    }
  }
  const body: BridgeShowBody = { image: sha, fade: Math.round(t.fade * 100) / 100, scene: t.sceneId, label: t.label };
  if (video && t.assetId) {
    // Put up late (a reconnect, a sync first): start where the show is.
    const offset = (Date.now() - (t.start ?? Date.now())) / 1000;
    body.offset = offset > 0.25 ? Math.round(offset * 100) / 100 : 0;
    body.loop = !!t.loop;
  }
  try {
    const r = await http("POST", "/bridge/show", body, 2000);
    if (r.status === 404 && r.json?.missing && !retried) {
      await syncNow(true, t.assetId ? [t.assetId] : []);
      return send(t, true);
    }
    const ok = r.status === 200;
    useBridge.setState({ sent: { key, label: t.label, at: Date.now(), ok, error: ok ? null : r.status === 423 ? "Manual takeover on the bridge: it ignores the show" : `the bridge answered ${r.status}` } });
  } catch (e) {
    // Not reachable: the next hello that answers puts it right.
    useBridge.setState({ sent: { key, label: t.label, at: Date.now(), ok: false, error: String(e) } });
  }
}

/** Show a picture (an image asset, or null for black) on the bridge now, outside the show's own logic (MCP, tests). */
export async function bridgeShowNow(assetId: string | null, fade = 1, label = "Sent by hand", video: { offset?: number; loop?: boolean } = {}): Promise<void> {
  await send({ assetId, fade, sceneId: useShow.getState().program.runtime?.scene.id ?? null, label, until: null, start: Date.now() - (video.offset ?? 0) * 1000, loop: video.loop ?? false });
}

// ---------------------------------------------------------------- start / stop

/** Start the link (it is on). Returns a cleanup. */
export function startBridge(): () => void {
  useBridge.setState({ on: true, hello: null, error: null, sent: null });
  lastSentKey = null;
  lastSyncKey = "";
  const unsubShow = useShow.subscribe((s, prev) => {
    if (s.program !== prev.program) evaluate();
  });
  let lastProject = useProject.getState().project;
  const unsubProject = useProject.subscribe((s) => {
    if (s.project === lastProject) return;
    lastProject = s.project;
    scheduleSync();
    evaluate();
  });
  const timer = setInterval(() => void hello(), HELLO_EVERY_MS);
  void hello();
  evaluate();
  return () => {
    unsubShow();
    unsubProject();
    clearInterval(timer);
    if (boundary) clearTimeout(boundary);
    if (syncTimer) clearTimeout(syncTimer);
    boundary = syncTimer = null;
    useBridge.setState({ on: false, hello: null, error: null, target: null, sent: null });
  };
}

/**
 * Run the link while Settings → LiveStage Bridge is on (desktop app, operator window), restarting it when the
 * address changes. Off: nothing polls or listens. Returns a cleanup.
 */
export function startBridgeWhenOn(): () => void {
  if (!isTauri) return () => {};
  let key = "";
  let stop: (() => void) | null = null;
  const follow = () => {
    const st = useProject.getState();
    if (!st.loaded) return;
    const s = st.project.io?.bridge;
    const k = s?.enabled ? base(s) : "";
    if (k === key) return;
    key = k;
    stop?.();
    stop = k ? startBridge() : null;
  };
  const unsub = useProject.subscribe(follow);
  follow();
  return () => {
    unsub();
    stop?.();
    stop = null;
  };
}
