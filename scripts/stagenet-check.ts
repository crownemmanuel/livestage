// StageNet check (no network, no app needed): LiveStage's `outline` answer from a sample show, its split into
// datagrams and the join back, plus encode/decode and the peer table. `node scripts/stagenet-check.ts`.

import { decodeStageNet, encodeStageNet, joinOutline, splitOutline, stageNetBroadcast, StageNetTable, STAGENET_MAX_BYTES, type StageNetHere } from "../shared/stagenet.ts";
import { stageNetOutline } from "../src/core/stageNetOutline.ts";

let failed = 0;
const ok = (name: string, pass: boolean, detail = "") => {
  if (!pass) failed++;
  console.log(`${pass ? "ok  " : "FAIL"} ${name}${detail ? `  (${detail})` : ""}`);
};

// A show the way LiveStage stores it: groups in no particular order, scenes in running order.
const groups = [
  { id: "g_b", name: "Act Two", color: "blue", flow: false },
  { id: "g_a", name: "Prologue", color: "amber", flow: true },
  { id: "g_empty", name: "Unused", color: "red", flow: false },
];
const scenes: { id: string; name: string; groupId?: string }[] = [{ id: "s_pre", name: "Walk-in" }];
for (let i = 1; i <= 6; i++) scenes.push({ id: `s_a${i}`, name: `Prologue scene ${i}`, groupId: "g_a" });
scenes.push({ id: "s_loose", name: "Interval" });
for (let i = 1; i <= 120; i++) scenes.push({ id: `s_b${i}`, name: `A rather long scene name for scene number ${i} of act two, to force several parts`, groupId: "g_b" });
scenes.push({ id: "s_orphan", name: "Group gone", groupId: "g_missing" });
const project = { name: "Sample show", scenes, groups } as unknown as Parameters<typeof stageNetOutline>[0];

const o = stageNetOutline(project);
ok("outline keeps every scene in running order", o.scenes.length === scenes.length && o.scenes.every((s, i) => s.id === scenes[i].id));
ok("groups in the order their first scene comes, empty ones left out", JSON.stringify(o.groups) === JSON.stringify([{ id: "g_a", name: "Prologue" }, { id: "g_b", name: "Act Two" }]));
ok("scene carries its group as g, loose and orphaned scenes none", o.scenes[1].g === "g_a" && !("g" in o.scenes[0]) && !("g" in o.scenes[o.scenes.length - 1]));

const parts = splitOutline("ls-test", 7, o.show, o.groups, o.scenes);
const sizes = parts.map((p) => new TextEncoder().encode(encodeStageNet(p)).length);
ok("split into several datagrams, each within the limit", parts.length > 1 && sizes.every((n) => n <= STAGENET_MAX_BYTES), `${parts.length} parts, largest ${Math.max(...sizes)} bytes`);

// Over the wire and back, out of order.
const decoded = parts.map((p) => decodeStageNet(encodeStageNet(p))).reverse();
ok("every part decodes", decoded.every((d) => d?.t === "outline"));
const joined = joinOutline(decoded.filter((d): d is Extract<typeof d, { t: "outline" }> & object => d?.t === "outline"));
ok("join gives back the same running order", !!joined && joined.show === "Sample show" && JSON.stringify(joined.groups) === JSON.stringify(o.groups) && JSON.stringify(joined.scenes) === JSON.stringify(o.scenes));
ok("join waits for a missing part", joinOutline(parts.slice(1)) === null);

// What StageMics' importer builds from it matches what it reads from project.json (scenes id/name/groupId, groups id/name).
const asFile = { name: joined!.show, groups: joined!.groups, scenes: joined!.scenes.map((s) => ({ id: s.id, name: s.name, groupId: s.g })) };
ok("outline reads like a project.json", asFile.scenes.filter((s) => s.groupId === "g_b").length === 120 && asFile.scenes[0].groupId === undefined);

// Empty show still answers with one part.
const empty = splitOutline("ls-test", 1, "Empty", [], []);
ok("an empty show answers one part", empty.length === 1 && joinOutline(empty)?.scenes.length === 0);

// here / table
const here: StageNetHere = {
  t: "here", id: "sm-1", app: "stagemics", name: "Sound Mac", version: "0.2.4", host: "Sound Mac", addrs: ["192.168.1.20"], ctl: 50123,
  ports: { http: 1450, osc: 1451 }, protocols: { stagenet: 1, sound: 2 }, show: "Salvation", showMachine: true, busy: null, status: "Desk connected", links: [],
};
const back = decodeStageNet(encodeStageNet(here));
ok("here round trip", JSON.stringify(back) === JSON.stringify(here));
const sos = decodeStageNet(encodeStageNet({ ...here, takeover: true, status: "MANUAL TAKEOVER · Desk connected" }));
ok("Manual takeover survives the round trip, and is left out when off", sos?.t === "here" && sos.takeover === true && back?.t === "here" && back.takeover === undefined);
ok("junk is ignored", decodeStageNet("hello") === null && decodeStageNet("StageNet/1\n{nope") === null);
const t = new StageNetTable("ls-self");
ok("table adds a peer", t.heard(here, "192.168.1.20", 1000) && t.list().length === 1);
ok("table ignores itself", !t.heard({ ...here, id: "ls-self" }, "192.168.1.5", 1000));
ok("table expires a silent peer", t.expire(9000) && t.list().length === 0);
ok("broadcast address", stageNetBroadcast("192.168.1.20", "255.255.255.0") === "192.168.1.255" && stageNetBroadcast("10.0.0.1", "255.255.255.255") === null);

console.log(failed ? `\n${failed} failed` : "\nall passed");
process.exit(failed ? 1 : 0);
