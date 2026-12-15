// StageNet in Settings: pick StageMics / StageLight from the apps found on the show network instead of typing
// an IP, test a link, and see every app that answers (the one place to debug who talks to whom).
// Read-only: picking fills in the host and port; tests use StageNet ping and the links' own hello pings.

import { useEffect, useState } from "react";
import { Monitor, Plus, RefreshCw, Trash2, Wifi } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { isTauri } from "@/core/platform";
import { addManualPeer, peersOf, refreshPeers, removeManualPeer, testPeer, useStageNet } from "@/engine/stageNet";
import { pingSoundApp, useSoundApp } from "@/engine/soundApp";
import { pingStageLight, useStageLight } from "@/engine/stageLight";
import { useProject } from "@/store/project";
import { STAGENET_APPS, type StageNetPeer } from "../../../shared/stagenet";

type LinkApp = "stagemics" | "stagelight" | "bridge";
const DEFAULT_OSC: Record<LinkApp, number> = { stagemics: 1451, stagelight: 1461, bridge: 1465 };
/** The port a link uses: OSC for StageMics / StageLight, HTTP for LiveStage Bridge. */
const linkPort = (p: StageNetPeer, app: LinkApp) => (app === "bridge" ? p.ports.http : p.ports.osc) ?? DEFAULT_OSC[app];
/** Heard within two beats: shown as online. */
const FRESH_MS = 4500;

const LOCAL = new Set(["127.0.0.1", "localhost", "::1"]);

/** The peer a link's host:port points at, if StageNet has heard it. */
export function peerForLink(peers: StageNetPeer[], ownAddrs: string[], app: LinkApp, host: string, port: number): StageNetPeer | undefined {
  const of = peersOf(peers, app);
  const portOk = (p: StageNetPeer) => linkPort(p, app) === port;
  const at = (p: StageNetPeer) => p.ip === host || p.addrs.includes(host) || (LOCAL.has(host) && (ownAddrs.includes(p.ip) || LOCAL.has(p.ip)));
  return of.find((p) => at(p) && portOk(p)) ?? of.find(at);
}

function Dot({ on }: { on: boolean }) {
  return <span className={cn("inline-block size-2 shrink-0 rounded-full", on ? "bg-preview" : "bg-muted-foreground/40")} title={on ? "online" : "not heard for a few seconds"} />;
}

function useTick(ms = 2000) {
  const [, tick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), ms);
    return () => clearInterval(t);
  }, [ms]);
}

function PeerLine({ p }: { p: StageNetPeer }) {
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-[12px]">
      <Dot on={Date.now() - p.seen < FRESH_MS} />
      <span className="font-medium text-foreground">{p.name}</span>
      {p.host && p.host !== p.name && <span className="text-muted-foreground">{p.host}</span>}
      <span className="font-mono text-muted-foreground">{p.ip}</span>
      {p.version && <span className="text-muted-foreground">v{p.version}</span>}
      {p.show && <span className="truncate text-muted-foreground">· {p.show}</span>}
      {p.showMachine && <span className="rounded-md bg-live/15 px-1.5 py-0.5 text-[10.5px] font-medium text-live">show machine</span>}
      {p.takeover && <span className="rounded-md bg-armed px-1.5 py-0.5 text-[10.5px] font-bold text-black">MANUAL TAKEOVER</span>}
      {p.manual && <span className="rounded-md bg-muted px-1.5 py-0.5 text-[10.5px] text-muted-foreground">by address</span>}
      {p.busy && <span className="text-armed">{p.busy}</span>}
    </div>
  );
}

/** The StageMics (or StageLight) instances on the network; choosing one fills in host and port. */
export function StageNetPicker({ app, host, port, onPick }: { app: LinkApp; host: string; port: number; onPick: (host: string, port: number) => void }) {
  const running = useStageNet((s) => s.running);
  const all = useStageNet((s) => s.peers);
  const addrs = useStageNet((s) => s.addrs);
  useTick();
  if (!isTauri) return null;
  const peers = peersOf(all, app);
  const current = peerForLink(all, addrs, app, host, port);
  return (
    <div className="space-y-1.5 rounded-lg border border-border/70 bg-card/40 px-4 py-3">
      <div className="flex items-center gap-2 text-[12px] font-medium text-muted-foreground">
        <Wifi className="size-3.5" /> {STAGENET_APPS[app]} on the network
        <Button size="xs" variant="ghost" className="ml-auto" disabled={!running} onClick={refreshPeers} title="Ask every app again">
          <RefreshCw /> Look again
        </Button>
      </div>
      {!running ? (
        <p className="text-[12px] text-muted-foreground">Network discovery is starting…</p>
      ) : peers.length === 0 ? (
        <p className="text-[12px] text-muted-foreground">None found. Is {STAGENET_APPS[app]} running and on the same network? Type its address below, or add it under Show network.</p>
      ) : (
        peers.map((p) => {
          const osc = linkPort(p, app);
          const inUse = current?.id === p.id;
          return (
            <div key={p.id} className="flex items-center gap-3">
              <div className="min-w-0 flex-1">
                <PeerLine p={p} />
              </div>
              {inUse ? (
                <span className="text-[11px] font-medium text-preview">in use</span>
              ) : (
                <Button size="xs" variant="outline" className="rounded-md" onClick={() => onPick(p.ip, osc)} title={`Send to ${p.ip}:${osc}`}>
                  Use
                </Button>
              )}
            </div>
          );
        })
      )}
    </div>
  );
}

/** StageNet ping to the app the link points at, then the link's own hello (read-only pings only). */
export function LinkTest({ app, host, port, enabled }: { app: LinkApp; host: string; port: number; enabled: boolean }) {
  const [busy, setBusy] = useState(false);
  const [lines, setLines] = useState<{ ok: boolean; text: string }[]>([]);
  const run = async () => {
    setBusy(true);
    const out: { ok: boolean; text: string }[] = [];
    const st = useStageNet.getState();
    const peer = peerForLink(st.peers, st.addrs, app, host, port);
    if (!st.running) out.push({ ok: false, text: "StageNet is not running (desktop app only)." });
    else if (!peer) out.push({ ok: false, text: `StageNet: no ${STAGENET_APPS[app]} heard at ${host}. It may be older than StageNet, on another subnet, or blocked by a firewall.` });
    else {
      try {
        const r = await testPeer(peer.id);
        out.push({ ok: true, text: `StageNet: ${peer.name} answered in ${r.ms} ms (v${r.version}, ${r.target}).` });
      } catch (e) {
        out.push({ ok: false, text: `StageNet: ${e instanceof Error ? e.message : String(e)}` });
      }
    }
    setLines([...out]);
    if (!enabled) out.push({ ok: false, text: `The ${STAGENET_APPS[app]} link is off: switch it on to check its own reply.` });
    else if (!useProject.getState().project.io?.osc?.enabled) out.push({ ok: false, text: "Link reply not checked: Receive from console → Listen for OSC is off, so replies cannot come back." });
    else {
      const since = Date.now();
      const helloAt = () => (app === "stagemics" ? useSoundApp.getState().hello?.at : useStageLight.getState().hello?.at) ?? 0;
      await (app === "stagemics" ? pingSoundApp() : pingStageLight());
      let ok = false;
      for (let i = 0; i < 15 && !ok; i++) {
        await new Promise((r) => setTimeout(r, 100));
        ok = helloAt() >= since;
      }
      const ms = ok ? helloAt() - since : 0;
      out.push(
        ok
          ? { ok: true, text: `${app === "stagemics" ? "/sound/ping → /sound/hello" : "/stagelight/ping → hello"}: answered in about ${ms} ms from ${host}:${port}.` }
          : { ok: false, text: `${app === "stagemics" ? "/sound/ping" : "/stagelight/ping"} to ${host}:${port}: no hello within 1.5 s.` },
      );
    }
    setLines(out);
    setBusy(false);
  };
  if (!isTauri) return null;
  return (
    <div className="space-y-1">
      <Button size="sm" variant="outline" className="h-8 rounded-lg" disabled={busy} onClick={() => void run()}>
        <Wifi /> {busy ? "Testing…" : "Test the link"}
      </Button>
      {lines.map((l, i) => (
        <p key={i} className={cn("text-[12px]", l.ok ? "text-preview" : "text-muted-foreground")}>
          {l.text}
        </p>
      ))}
    </div>
  );
}

/** Every app StageNet hears, with versions, shows and links: the one place to see who answers. */
export function StageNetOverview() {
  const st = useStageNet();
  const [addr, setAddr] = useState("");
  const [tests, setTests] = useState<Record<string, string>>({});
  useTick();
  if (!isTauri) return <p className="text-[12px] text-armed">Network discovery needs the desktop app.</p>;
  const ping = async (id: string) => {
    setTests((t) => ({ ...t, [id]: "…" }));
    try {
      const r = await testPeer(id);
      setTests((t) => ({ ...t, [id]: `${r.ms} ms` }));
    } catch (e) {
      setTests((t) => ({ ...t, [id]: e instanceof Error ? e.message : String(e) }));
    }
  };
  const self = st.self;
  return (
    <div className="space-y-4">
      <div className="space-y-1 rounded-lg border border-border/70 bg-card/40 px-4 py-3 text-[12px] text-muted-foreground">
        <div className="flex items-center gap-2">
          <Dot on={st.running && !st.error} />
          <span className="font-medium text-foreground">This computer</span>
          <span>{st.host}</span>
          <span className="font-mono">{st.addrs.join(", ")}</span>
          {useProject.getState().project.io?.osc?.enabled && <span className="font-mono">· OSC in {useProject.getState().project.io!.osc.listenPort}</span>}
          {st.running && <span className="font-mono">· StageNet {st.port}</span>}
          <Button size="xs" variant="ghost" className="ml-auto" disabled={!st.running} onClick={refreshPeers}>
            <RefreshCw /> Look again
          </Button>
        </div>
        <div>
          {st.running ? `Listening on UDP ${st.port}, answering on ${st.ctl}.` : "Not running yet."} {self && `Announcing: ${self.status}${self.show ? ` · ${self.show}` : ""}.`}
        </div>
        {st.outlineAsked && (
          <div>
            Running order sent to {st.outlineAsked.app ? STAGENET_APPS[st.outlineAsked.app as keyof typeof STAGENET_APPS] : "an app"} at {st.outlineAsked.from} ({st.outlineAsked.scenes} scenes, {new Date(st.outlineAsked.at).toLocaleTimeString([], { hour12: false })}).
          </div>
        )}
        {st.error && <div className="text-destructive">{st.error}</div>}
      </div>

      {st.peers.length === 0 ? (
        <p className="text-[12px] text-muted-foreground">No other app heard yet. StageMics and StageLight show up here within a few seconds once they run a version with StageNet on this network.</p>
      ) : (
        <div className="divide-y divide-border/60 rounded-lg border border-border/70 bg-card/40">
          {st.peers.map((p) => (
            <div key={p.id} className="space-y-1 px-4 py-2.5">
              <div className="flex items-center gap-2">
                <span className="w-20 shrink-0 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">{STAGENET_APPS[p.app]}</span>
                <div className="min-w-0 flex-1">
                  <PeerLine p={p} />
                </div>
                <span className="max-w-48 truncate text-[11px] text-muted-foreground" title={tests[p.id]}>
                  {tests[p.id]}
                </span>
                <Button size="xs" variant="ghost" onClick={() => void ping(p.id)}>
                  Ping
                </Button>
              </div>
              <div className="flex flex-wrap gap-x-3 gap-y-0.5 pl-22 text-[11px] text-muted-foreground">
                {p.status && <span>{p.status}</span>}
                {p.links.map((l, i) => (
                  <span key={i} className={cn(l.ok === true ? "text-preview" : l.ok === false ? "text-destructive" : "")}>
                    → {STAGENET_APPS[l.to as keyof typeof STAGENET_APPS] ?? l.to} {l.target} {l.ok === true ? "ok" : l.ok === false ? "not answering" : "?"}
                  </span>
                ))}
                {Object.keys(p.ports).length > 0 && <span className="font-mono">{Object.entries(p.ports).map(([k, v]) => `${k} ${v}`).join(" · ")}</span>}
              </div>
            </div>
          ))}
        </div>
      )}

      <div className="space-y-2 rounded-lg border border-border/70 bg-card/40 px-4 py-3">
        <div className="flex items-center gap-2 text-[12px] font-medium text-muted-foreground">
          <Monitor className="size-3.5" /> Ask an address directly
        </div>
        <p className="text-[12px] text-muted-foreground">For a computer on another subnet, or a network that drops broadcasts. Kept on this computer.</p>
        <div className="flex gap-2">
          <input
            className="h-8 flex-1 rounded-lg border border-input bg-transparent px-3 font-mono text-[13px]"
            placeholder="192.168.1.20"
            value={addr}
            onChange={(e) => setAddr(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && addr.trim()) {
                addManualPeer(addr);
                setAddr("");
              }
            }}
          />
          <Button
            size="sm"
            variant="outline"
            className="h-8 rounded-lg"
            disabled={!addr.trim()}
            onClick={() => {
              addManualPeer(addr);
              setAddr("");
            }}
          >
            <Plus /> Add
          </Button>
        </div>
        {st.manual.map((h) => (
          <div key={h} className="flex items-center gap-2 text-[12px]">
            <span className="font-mono">{h}</span>
            <span className="text-muted-foreground">{st.peers.some((p) => p.ip === h) ? "answering" : "no answer yet"}</span>
            <Button size="icon-xs" variant="ghost" className="ml-auto hover:text-destructive" aria-label="Remove address" onClick={() => removeManualPeer(h)}>
              <Trash2 />
            </Button>
          </div>
        ))}
      </div>
      <p className="text-[12px] leading-relaxed text-muted-foreground">
        StageNet: each app announces itself on UDP port 1449 every 2 seconds. It only finds and tests; nothing here changes a show, the desk or the lights. StageMics also reads LiveStage's running order through it (Import from LiveStage) without the agent bridge.
      </p>
    </div>
  );
}

/** This computer's own addresses (show network first) and the ports others need: what to type on the other end. */
export function ThisComputerLine({ className }: { className?: string }) {
  const addrs = useStageNet((s) => s.addrs);
  const running = useStageNet((s) => s.running);
  const port = useStageNet((s) => s.port);
  const osc = useProject((s) => s.project.io?.osc);
  const parts = [osc?.enabled ? `OSC in ${osc.listenPort}` : "OSC in off", running ? `StageNet ${port}` : null].filter(Boolean);
  const [first, ...rest] = addrs;
  return (
    <div className={cn("rounded-lg border border-border/70 bg-card/40 px-3 py-2 text-[12px] text-muted-foreground", className)}>
      <span className="font-medium text-foreground">This computer:</span> <span className="font-mono text-foreground">{first ?? "no network"}</span>
      <span className="font-mono"> · {parts.join(" · ")}</span>
      {rest.length > 0 && <span className="block font-mono text-[11px]">also {rest.join(", ")}</span>}
    </div>
  );
}
