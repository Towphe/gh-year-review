import type {
  PullRequestActivity,
  ShippedEntry,
  ShippedGroup,
  ShippedModelGroup,
  ShippedSummary,
  ShippedTimeline,
} from "../models.js";

/**
 * "What you shipped" timeline (--verbose).
 *
 * "Shipped" = merged, bucketed by the month of `mergedAt` and repository.
 * Those two dimensions are decided locally and never taken from the model.
 * The LLM may only *describe* groups of PRs inside a local month/repo
 * bucket, referencing PRs by opaque refs (p1, p2, …) that we map back to
 * node ids and validate. Anything invalid, ineligible (private by default),
 * or simply unreferenced falls back to a deterministic local summary, so
 * every merged PR is accounted for exactly once.
 */

export function buildShippedGroups(pullRequests: PullRequestActivity[]): ShippedGroup[] {
  const byKey = new Map<string, ShippedGroup>();
  for (const pr of pullRequests) {
    if (!pr.merged || !pr.mergedAt) continue; // shipped == merged only
    const month = pr.mergedAt.slice(0, 7);
    const key = `${month}\u0000${pr.repository}`;
    let group = byKey.get(key);
    if (!group) {
      group = { month, repository: pr.repository, isPrivate: pr.isPrivate, prs: [] };
      byKey.set(key, group);
    }
    group.prs.push({
      id: pr.id,
      number: pr.number,
      title: pr.title,
      url: pr.url,
      mergedAt: pr.mergedAt,
      lines: pr.additions + pr.deletions,
      changedFiles: pr.changedFiles,
      isPrivate: pr.isPrivate,
    });
  }
  const groups = [...byKey.values()];
  for (const g of groups) {
    g.prs.sort((a, b) => a.mergedAt.localeCompare(b.mergedAt) || a.number - b.number);
    // A repo's privacy is consistent across its PRs in practice; if any PR
    // in the group is private, treat the group as private.
    g.isPrivate = g.prs.some((p) => p.isPrivate);
  }
  groups.sort((a, b) => a.month.localeCompare(b.month) || a.repository.localeCompare(b.repository));
  return groups;
}

/** Local, no-model summary for a set of PRs in one group. */
export function deterministicEntry(group: ShippedGroup, prs?: ShippedGroup["prs"]): ShippedEntry {
  const list = prs ?? group.prs;
  const quoted = (t: string) => `“${t.length > 80 ? `${t.slice(0, 77)}…` : t}”`;
  let description: string;
  if (list.length === 1) {
    description = `Merged #${list[0].number} ${quoted(list[0].title)}.`;
  } else if (list.length === 2) {
    description = `Merged #${list[0].number} ${quoted(list[0].title)} and #${list[1].number} ${quoted(list[1].title)}.`;
  } else {
    description =
      `Merged ${list.length} PRs, including #${list[0].number} ${quoted(list[0].title)} and ` +
      `#${list[1].number} ${quoted(list[1].title)}, plus ${list.length - 2} related change${list.length - 2 === 1 ? "" : "s"}.`;
  }
  return {
    month: group.month,
    repository: group.repository,
    isPrivate: group.isPrivate,
    description,
    prIds: list.map((p) => p.id),
    source: "deterministic",
  };
}

export function deterministicTimeline(groups: ShippedGroup[]): ShippedTimeline {
  return { entries: groups.map((g) => deterministicEntry(g)) };
}

export interface ModelGroupsResult {
  /** Groups the model may see (public, or private when explicitly allowed), aliased + ref'd. */
  modelGroups: ShippedModelGroup[];
  /** ref -> local PR identity, for validating model output. */
  refMap: Map<string, { group: ShippedGroup; prId: string }>;
  /** Real repository -> alias, shared with the evidence sanitizer if desired. */
  repoMap: Record<string, string>;
}

/**
 * Project groups for the model. Private groups are excluded entirely unless
 * allowPrivateText — they get deterministic local summaries instead.
 * Oversized inputs (too many groups/PRs for one prompt) are also excluded
 * and handled deterministically, never dropped.
 */
export function buildModelGroups(
  groups: ShippedGroup[],
  opts: { allowPrivateText: boolean },
): ModelGroupsResult {
  const repoMap: Record<string, string> = {};
  const alias = (name: string) => {
    if (!repoMap[name]) repoMap[name] = `repo-${Object.keys(repoMap).length + 1}`;
    return repoMap[name];
  };

  const eligible = groups.filter((g) => !g.isPrivate || opts.allowPrivateText);
  const totalEligiblePrs = eligible.reduce((s, g) => s + g.prs.length, 0);
  const withinBudget = eligible.length <= 60 && totalEligiblePrs <= 300;
  const chosen = withinBudget ? eligible : [];

  const refMap = new Map<string, { group: ShippedGroup; prId: string }>();
  const modelGroups: ShippedModelGroup[] = chosen.map((group) => {
    const repoAlias = alias(group.repository);
    return {
      month: group.month,
      repository: repoAlias,
      prs: group.prs.map((pr) => {
        const ref = `p${refMap.size + 1}`;
        refMap.set(ref, { group, prId: pr.id });
        return {
          ref,
          number: pr.number,
          // Redact the real repo name if a title happens to contain it.
          title: pr.title.split(group.repository).join(repoAlias),
          lines: pr.lines,
          changedFiles: pr.changedFiles,
          mergedAt: pr.mergedAt,
        };
      }),
    };
  });
  return { modelGroups, refMap, repoMap };
}

export const SHIPPED_AI_BUDGET = { maxGroups: 60, maxPrs: 300 } as const;

/**
 * Partition groups (in their existing month/repo order) into chunks that each
 * fit one AI prompt under the budget. A single group larger than maxPrs
 * cannot be chunked further — callers exclude those (deterministic) before
 * calling, so every returned chunk is within budget. This replaces the old
 * all-or-nothing budget check that disabled AI for the whole year whenever
 * totals exceeded the budget (e.g. >300 merged PRs across many months/repos).
 */
export function chunkShippedGroups(
  groups: ShippedGroup[],
  budget: { maxGroups: number; maxPrs: number } = SHIPPED_AI_BUDGET,
): ShippedGroup[][] {
  const chunks: ShippedGroup[][] = [];
  let current: ShippedGroup[] = [];
  let currentPrs = 0;
  for (const g of groups) {
    if (current.length > 0 && (current.length >= budget.maxGroups || currentPrs + g.prs.length > budget.maxPrs)) {
      chunks.push(current);
      current = [];
      currentPrs = 0;
    }
    current.push(g);
    currentPrs += g.prs.length;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

/**
 * Merge model entries with local groups. Month/repository come from the
 * local group (model values are only used to *match* a group); every ref
 * must resolve to a PR in that group and be used at most once. PRs the
 * model didn't cover get deterministic entries.
 */
export function applyAiEntries(
  groups: ShippedGroup[],
  modelGroups: ShippedModelGroup[],
  summary: ShippedSummary,
  refMap: ModelGroupsResult["refMap"],
): ShippedTimeline {
  void modelGroups; // matching is by ref->group identity; month is re-checked below
  const usedRefs = new Set<string>();
  const entries: ShippedEntry[] = [];

  for (const group of groups) {
    const covered = new Set<string>();
    for (const e of summary.entries) {
      if (e.month !== group.month) continue;
      // Atomic validation: EVERY ref must resolve to this group and be
      // unused, otherwise the whole entry is rejected (its PRs fall back
      // to deterministic entries). Partial/cross-group acceptance would
      // attach a description written for other work to this subset.
      // Duplicate refs within an otherwise-valid entry are deduped.
      const seenInEntry = new Set<string>();
      const validRefs: string[] = [];
      let entryValid = e.prIds.length > 0;
      for (const ref of e.prIds) {
        if (seenInEntry.has(ref)) continue;
        seenInEntry.add(ref);
        const hit = refMap.get(ref);
        if (!hit || hit.group !== group || usedRefs.has(ref)) {
          entryValid = false;
          break;
        }
        validRefs.push(ref);
      }
      if (!entryValid || validRefs.length === 0) continue;
      validRefs.forEach((r) => usedRefs.add(r));
      const prIds = validRefs.map((r) => refMap.get(r)!.prId);
      prIds.forEach((id) => covered.add(id));
      entries.push({
        month: group.month,
        repository: group.repository,
        isPrivate: group.isPrivate,
        description: e.description,
        prIds,
        source: "ai",
      });
    }

    const uncovered = group.prs.filter((p) => !covered.has(p.id));
    if (uncovered.length > 0) {
      // If nothing was covered, this is just the full deterministic entry.
      entries.push(deterministicEntry(group, uncovered));
    }
  }

  entries.sort((a, b) => a.month.localeCompare(b.month) || a.repository.localeCompare(b.repository));
  return { entries };
}

/** "ai" only when every entry came from the model; "mixed" when some did. */
export function timelineMode(timeline: ShippedTimeline): "ai" | "mixed" | "deterministic" | "none" {
  if (timeline.entries.length === 0) return "none";
  const ai = timeline.entries.some((e) => e.source === "ai");
  const det = timeline.entries.some((e) => e.source === "deterministic");
  return ai && det ? "mixed" : ai ? "ai" : "deterministic";
}
