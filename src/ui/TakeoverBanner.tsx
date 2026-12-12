// Manual takeover on StageMics or StageLight: their operator runs the show by hand and they ignore every
// remote show command, LiveStage's cues included, until that operator turns it off there. The link still
// answers, so without this the operator would think cues still land. Read from their hello (/sound/hello's
// 5th value, /stagelight/hello's 7th) and, when that is not heard, from their StageNet announcement.

import { TriangleAlert } from "lucide-react";
import { cn } from "@/lib/utils";
import { SOUND_ALIVE_MS, useSoundApp } from "@/engine/soundApp";
import { STAGELIGHT_ALIVE_MS, useStageLight } from "@/engine/stageLight";
import { useStageNet } from "@/engine/stageNet";
import { useProject } from "@/store/project";
import type { StageNetPeer } from "../../shared/stagenet";

type App = "stagemics" | "stagelight";
const NAME: Record<App, string> = { stagemics: "StageMics", stagelight: "StageLight" };

const announces = (peers: StageNetPeer[], app: App, host: string | undefined) =>
  !!host && peers.some((p) => p.app === app && p.takeover === true && (p.ip === host || p.addrs.includes(host)));

/** Which linked apps are in Manual takeover right now. */
export function useTakeovers(): App[] {
  const io = useProject((s) => s.project.io);
  const sound = useSoundApp((s) => s.hello);
  const light = useStageLight((s) => s.hello);
  const peers = useStageNet((s) => s.peers);
  const out: App[] = [];
  if (io?.sound?.enabled && ((sound && Date.now() - sound.at < SOUND_ALIVE_MS && sound.manualTakeover) || announces(peers, "stagemics", io.sound.host))) out.push("stagemics");
  const sl = io?.stagelight;
  if (sl?.enabled && ((light && Date.now() - light.at < STAGELIGHT_ALIVE_MS && light.manualTakeover) || announces(peers, "stagelight", sl.host))) out.push("stagelight");
  return out;
}

/** The amber line: everything in Manual takeover (only = just that app), or nothing. */
export function TakeoverBanner({ only, className }: { only?: App; className?: string }) {
  const apps = useTakeovers().filter((a) => !only || a === only);
  if (!apps.length) return null;
  return (
    <div role="alert" className={cn("flex items-center gap-2 rounded-md bg-armed px-2.5 py-1.5 text-[12px] font-bold text-black", className)}>
      <TriangleAlert className="size-4 shrink-0" />
      <span>
        MANUAL TAKEOVER on {apps.map((a) => NAME[a]).join(" and ")}: your cues {apps.length === 1 ? "for it" : "for them"} are ignored until {apps.length === 1 ? "its" : "their"} operator turns it off there.
      </span>
    </div>
  );
}
