import { describe, expect, it } from "vitest";
import {
  applyAiEntries,
  buildModelGroups,
  buildShippedGroups,
  deterministicEntry,
  deterministicTimeline,
  timelineMode,
} from "../src/analysis/shipped.js";
import { computeMetrics } from "../src/analysis/metrics.js";
import { buildEvidence } from "../src/analysis/evidence.js";
import { deterministicFindings } from "../src/analysis/openrouter.js";
import { renderMarkdown, toReportJson } from "../src/reporting/markdown.js";
import { buildGraph } from "../src/graph.js";
import { buildConfig } from "../src/config.js";
import { GitHubCollector } from "../src/github/collector.js";
import { fakeActivity } from "./fixtures.js";
import type { PullRequestActivity } from "../src/models.js";

function pr(overrides: Partial<PullRequestActivity> & { id: string; number: number }): PullRequestActivity {
  return {
    title: `PR ${overrides.number}`,
    url: `https://example.com/pr/${overrides.number}`,
    state: "CLOSED",
    merged: true,
    createdAt: "2026-01-01T00:00:00Z",
    closedAt: "2026-01-05T00:00:00Z",
    mergedAt: "2026-01-05T00:00:00Z",
    additions: 10,
    deletions: 5,
    changedFiles: 2,
    isPrivate: false,
    repository: "dev/alpha",
    language: "TypeScript",
    labels: [],
    reviewsReceived: [],
    reviewThreadsReceived: [],
    commentCount: 0,
    ...overrides,
  };
}

describe("buildShippedGroups", () => {
  it("buckets by mergedAt month (not createdAt) and excludes unmerged PRs", () => {
    const groups = buildShippedGroups([
      pr({ id: "A", number: 1, title: "Created Dec, merged Jan", createdAt: "2025-12-20T00:00:00Z", mergedAt: "2026-01-03T00:00:00Z" }),
      pr({ id: "B", number: 2, merged: false, state: "OPEN", mergedAt: null }),
      pr({ id: "C", number: 3, merged: false, state: "CLOSED", mergedAt: null }),
      pr({ id: "D", number: 4, merged: true, mergedAt: null }),
    ]);
    expect(groups).toHaveLength(1);
    expect(groups[0].month).toBe("2026-01");
    expect(groups[0].prs.map((p) => p.id)).toEqual(["A"]);
  });

  it("separates repositories within a month and sorts deterministically", () => {
    const groups = buildShippedGroups([
      pr({ id: "B", number: 2, repository: "dev/beta", mergedAt: "2026-02-01T00:00:00Z" }),
      pr({ id: "A", number: 1, repository: "dev/alpha", mergedAt: "2026-02-10T00:00:00Z" }),
      pr({ id: "C", number: 3, repository: "dev/alpha", mergedAt: "2026-01-15T00:00:00Z" }),
    ]);
    expect(groups.map((g) => `${g.month}/${g.repository}`)).toEqual([
      "2026-01/dev/alpha",
      "2026-02/dev/alpha",
      "2026-02/dev/beta",
    ]);
  });
});

describe("deterministic entries", () => {
  it("summarizes a group without listing every PR", () => {
    const groups = buildShippedGroups([
      pr({ id: "A", number: 1, title: "Add retries" }),
      pr({ id: "B", number: 2, title: "Fix backoff" }),
      pr({ id: "C", number: 3, title: "Tighten timeouts" }),
      pr({ id: "D", number: 4, title: "Log attempts" }),
    ]);
    const entry = deterministicEntry(groups[0]);
    expect(entry.source).toBe("deterministic");
    expect(entry.description).toContain("Merged 4 PRs");
    expect(entry.description).toContain("plus 2 related changes");
    expect(entry.prIds).toEqual(["A", "B", "C", "D"]);
  });
});

describe("AI entries validation", () => {
  it("groups related PRs into one entry and deterministically covers the rest", () => {
    const groups = buildShippedGroups([
      pr({ id: "A", number: 1, title: "Retry work 1" }),
      pr({ id: "B", number: 2, title: "Retry work 2" }),
      pr({ id: "C", number: 3, title: "Docs tidy" }),
    ]);
    const { modelGroups, refMap } = buildModelGroups(groups, { allowPrivateText: false });
    const refs = modelGroups[0].prs.map((p) => p.ref);
    const timeline = applyAiEntries(groups, modelGroups, {
      entries: [
        { month: "2026-01", repository: modelGroups[0].repository, description: "Hardened retries across two PRs.", prIds: [refs[0], refs[1]] },
      ],
    }, refMap);
    expect(timeline.entries).toHaveLength(2);
    expect(timeline.entries[0].source).toBe("ai");
    expect(timeline.entries[0].prIds).toEqual(["A", "B"]);
    expect(timeline.entries[1].source).toBe("deterministic");
    expect(timeline.entries[1].prIds).toEqual(["C"]);
    expect(timelineMode(timeline)).toBe("mixed");
  });

  it("rejects wrong-month, cross-group, duplicate, and unknown refs", () => {
    const groups = buildShippedGroups([
      pr({ id: "A", number: 1, repository: "dev/alpha" }),
      pr({ id: "B", number: 2, repository: "dev/beta" }),
    ]);
    const { modelGroups, refMap } = buildModelGroups(groups, { allowPrivateText: false });
    const alphaRefs = modelGroups.find((g) => g.repository === "repo-1")!.prs.map((p) => p.ref);
    const timeline = applyAiEntries(groups, modelGroups, {
      entries: [
        // wrong month for alpha's ref
        { month: "2026-02", repository: "repo-1", description: "bad month", prIds: alphaRefs },
        // unknown ref
        { month: "2026-01", repository: "repo-1", description: "bad ref", prIds: ["p999"] },
        // valid alpha entry, with a duplicate ref listed twice
        { month: "2026-01", repository: "repo-1", description: "good", prIds: [alphaRefs[0], alphaRefs[0]] },
      ],
    }, refMap);
    const allIds = timeline.entries.flatMap((e) => e.prIds);
    // Every PR accounted for exactly once.
    expect([...allIds].sort()).toEqual(["A", "B"]);
    expect(timeline.entries.find((e) => e.prIds.includes("A"))?.source).toBe("ai");
    expect(timeline.entries.filter((e) => e.source === "ai")).toHaveLength(1);
  });

  it("excludes private groups from model input by default, includes them when allowed", () => {
    const groups = buildShippedGroups([
      pr({ id: "P", number: 9, repository: "acme/secret", isPrivate: true, title: "Secret payroll launch" }),
      pr({ id: "Q", number: 10, repository: "dev/alpha", title: "Public work" }),
    ]);
    const def = buildModelGroups(groups, { allowPrivateText: false });
    expect(JSON.stringify(def.modelGroups)).not.toContain("Secret payroll launch");
    expect(JSON.stringify(def.modelGroups)).not.toContain("acme/secret");
    // Deterministic fallback still summarizes the private group locally.
    const timeline = deterministicTimeline(groups);
    expect(timeline.entries.find((e) => e.repository === "acme/secret")?.description).toContain("Secret payroll launch");

    const allowed = buildModelGroups(groups, { allowPrivateText: false });
    void allowed;
    const withPrivate = buildModelGroups(groups, { allowPrivateText: true });
    expect(JSON.stringify(withPrivate.modelGroups)).toContain("Secret payroll launch");
    expect(JSON.stringify(withPrivate.modelGroups)).not.toContain("acme/secret"); // aliased
  });
});

function collectorFor(activity = fakeActivity()) {
  const collector = new GitHubCollector({
    lastRateLimit: null,
    async graphql() { throw new Error("stub"); },
    async rest() { throw new Error("stub"); },
  } as never);
  // Rich activity: fixture has 1 merged PR; add commits so AI route threshold is met where needed.
  collector.collect = async () => activity;
  return collector;
}

describe("graph integration (--verbose)", () => {
  it("produces deterministic shipped entries with --no-ai", async () => {
    const config = buildConfig({ githubToken: "x", year: 2026, noAi: true, verbose: true });
    const graph = buildGraph({ collector: collectorFor() });
    const result = await graph.invoke({ config, aiUsed: false, warnings: [] });
    // Fixture PR1 merged in dev/alpha in Jan 2026; PR2 is open (excluded).
    expect(result.shipped?.entries).toHaveLength(1);
    expect(result.shipped?.entries[0]).toMatchObject({ month: "2026-01", repository: "dev/alpha", source: "deterministic" });
    expect(timelineMode(result.shipped!)).toBe("deterministic");
  });

  it("uses stubbed AI summaries and keeps private groups deterministic", async () => {
    const base = fakeActivity();
    const activity = {
      ...base,
      commits: Array.from({ length: 12 }, (_, i) => ({ ...base.commits[0], sha: `s${i}`, messageHeadline: `feat: ${i}` })),
      pullRequests: [
        ...base.pullRequests,
        pr({ id: "S1", number: 42, repository: "acme/secret", isPrivate: true, title: "Secret launch", mergedAt: "2026-03-02T00:00:00Z", createdAt: "2026-03-01T00:00:00Z" }),
      ],
    };
    const config = buildConfig({ githubToken: "x", openrouterApiKey: "sk-test", year: 2026, verbose: true });
    let capturedGroups: any;
    const graph = buildGraph({
      collector: collectorFor(activity as any),
      createAnalyzer: () => ({
        async analyze() {
          return { summary: "s", strengths: [], patternsToWatch: [], opportunities: [], risksAndCrutches: [] };
        },
        async summarizeShipped(groups: any) {
          capturedGroups = groups;
          return {
            entries: groups.map((g: any) => ({
              month: g.month,
              repository: g.repository,
              description: "Shipped a cohesive chunk of work.",
              prIds: g.prs.map((p: any) => p.ref),
            })),
          };
        },
      }),
    });
    const result = await graph.invoke({ config, aiUsed: false, warnings: [] });
    // Private group never reached the model.
    expect(JSON.stringify(capturedGroups)).not.toContain("Secret launch");
    expect(JSON.stringify(capturedGroups)).not.toContain("acme/secret");
    // Public group via AI, private group deterministic locally (real repo restored).
    expect(result.shipped?.entries.find((e) => e.repository === "dev/alpha")?.source).toBe("ai");
    const secret = result.shipped?.entries.find((e) => e.repository === "acme/secret");
    expect(secret?.source).toBe("deterministic");
    expect(secret?.description).toContain("Secret launch");
    expect(timelineMode(result.shipped!)).toBe("mixed");
  });
});

describe("report rendering (--verbose)", () => {
  function render(verbose: boolean, shipped: any) {
    const activity = fakeActivity();
    const metrics = computeMetrics(activity);
    const evidence = buildEvidence(activity, metrics);
    const findings = deterministicFindings(metrics, evidence);
    return {
      md: renderMarkdown({ activity, metrics, evidence, findings, year: 2026, model: null, verbose, shipped }),
      json: toReportJson({ activity, metrics, evidence, findings, year: 2026, model: null, aiUsed: false, verbose, shipped }),
    };
  }

  it("omits the section entirely without --verbose", () => {
    const { md, json } = render(false, { entries: [] });
    expect(md).not.toContain("## What you shipped");
    expect(json.shipped).toBeUndefined();
    expect(json.verbose).toBe(false);
  });

  it("shows section, disclaimer (deterministic wording), months and repos with --verbose", () => {
    const timeline = deterministicTimeline(buildShippedGroups(fakeActivity().pullRequests));
    const { md, json } = render(true, timeline);
    expect(md).toContain("## What you shipped");
    expect(md).toContain("Shipped means pull requests merged during each month (by merged date); open and closed-unmerged PRs are excluded.");
    expect(md).toContain("deterministic summaries (AI grouping unavailable or disabled)");
    expect(md).toContain("### 2026-01");
    expect(md).toContain("**dev/alpha**");
    // Section sits after Trends and before Strengths.
    expect(md.indexOf("## What you shipped")).toBeGreaterThan(md.indexOf("## Trends"));
    expect(md.indexOf("## What you shipped")).toBeLessThan(md.indexOf("## Strengths"));
    expect((json.shipped as any).entries).toHaveLength(1);
  });

  it("uses AI wording when all entries are AI-sourced", () => {
    const timeline = {
      entries: [
        { month: "2026-01", repository: "dev/alpha", isPrivate: false, description: "AI summary here.", prIds: ["PR1"], source: "ai" as const },
      ],
    };
    const { md } = render(true, timeline);
    expect(md).toContain("Related PRs are grouped and summarized by AI.");
    expect(md).toContain("AI summary here.");
  });

  it("uses mixed wording when sources are mixed", () => {
    const timeline = {
      entries: [
        { month: "2026-01", repository: "dev/alpha", isPrivate: false, description: "AI part.", prIds: ["PR1"], source: "ai" as const },
        { month: "2026-02", repository: "acme/secret", isPrivate: true, description: "Local part.", prIds: ["S1"], source: "deterministic" as const },
      ],
    };
    const { md } = render(true, timeline);
    expect(md).toContain("summaries are AI-generated where available, with deterministic summaries used otherwise");
  });
});
