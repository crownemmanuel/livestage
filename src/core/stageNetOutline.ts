// LiveStage's running order as StageNet's `outline` answer carries it (shared/stagenet.ts): scenes in running
// order with their group, and the groups in the order their first scene comes. The same fields StageMics'
// importer reads from a project.json (scenes[].id/name/groupId, groups[].id/name), so a show taken over the
// network matches one read from the file.
//
// Pure, and only a type import: scripts/stagenet-check.ts loads it in Node directly.

import type { Project } from "./types";

export interface StageNetOutlineData {
  show: string;
  groups: { id: string; name: string }[];
  scenes: { id: string; name: string; g?: string }[];
}

export function stageNetOutline(p: Pick<Project, "name" | "scenes" | "groups">): StageNetOutlineData {
  const known = new Map((p.groups ?? []).map((g) => [g.id, g]));
  const groups: { id: string; name: string }[] = [];
  const seen = new Set<string>();
  const scenes = p.scenes.map((s) => {
    const g = s.groupId ? known.get(s.groupId) : undefined;
    if (g && !seen.has(g.id)) {
      seen.add(g.id);
      groups.push({ id: g.id, name: g.name });
    }
    return { id: s.id, name: s.name, ...(g ? { g: g.id } : {}) };
  });
  return { show: p.name, groups, scenes };
}
