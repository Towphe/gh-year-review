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
import { ShippedSummarySchema, type PullRequestActivity } from "../src/models.js";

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

  it("rejects a mixed cross-group entry atomically (no partial acceptance)", () => {
    const groups = buildShippedGroups([
      pr({ id: "A", number: 1, repository: "dev/alpha" }),
      pr({ id: "B", number: 2, repository: "dev/beta" }),
    ]);
    const { modelGroups, refMap } = buildModelGroups(groups, { allowPrivateText: false });
    const alphaRef = modelGroups.find((g) => g.repository === "repo-1")!.prs[0].ref;
    const betaRef = modelGroups.find((g) => g.repository === "repo-2")!.prs[0].ref;
    const timeline = applyAiEntries(groups, modelGroups, {
      entries: [
        // Month matches alpha, but the entry mixes in beta's ref.
        { month: "2026-01", repository: "repo-1", description: "mixed entry", prIds: [betaRef, alphaRef] },
      ],
    }, refMap);
    expect(timeline.entries.every((e) => e.source === "deterministic")).toBe(true);
    expect(timeline.entries.flatMap((e) => e.prIds).sort()).toEqual(["A", "B"]);
  });

  it("accepts a >100-ref entry (cap aligned to the 300-PR budget)", () => {
    const many = Array.from({ length: 120 }, (_, i) =>
      pr({ id: `P${i}`, number: i + 1, title: `Change ${i}` }),
    );
    const groups = buildShippedGroups(many);
    expect(groups[0].prs).toHaveLength(120);
    const { modelGroups, refMap } = buildModelGroups(groups, { allowPrivateText: false });
    const refs = modelGroups[0].prs.map((p) => p.ref);
    // Schema itself must accept the large entry.
    const parsed = ShippedSummarySchema.parse({
      entries: [{ month: "2026-01", repository: "repo-1", description: "big theme", prIds: refs }],
    });
    expect(parsed.entries[0].prIds).toHaveLength(120);
    const timeline = applyAiEntries(groups, modelGroups, parsed, refMap);
    expect(timeline.entries).toHaveLength(1);
    expect(timeline.entries[0].source).toBe("ai");
    expect(timeline.entries[0].prIds).toHaveLength(120);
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

  it("does not call shipped AI below the shared thin-data threshold, does at exactly 10", async () => {
    let shippedCalls = 0;
    let analyzeCalls = 0;
    const stubAnalyzer = () => ({
      async analyze() {
        analyzeCalls++;
        return { summary: "s", strengths: [], patternsToWatch: [], opportunities: [], risksAndCrutches: [] };
      },
      async summarizeShipped(groups: any) {
        shippedCalls++;
        return { entries: groups.map((g: any) => ({ month: g.month, repository: g.repository, description: "ai", prIds: g.prs.map((p: any) => p.ref) })) };
      },
    });

    // Sparse fixture: 2 PRs + 2 reviews + 3 commits + 1 issue = 8 (< 10).
    const sparseCfg = buildConfig({ githubToken: "x", openrouterApiKey: "sk-test", year: 2026, verbose: true });
    const sparseGraph = buildGraph({ collector: collectorFor(), createAnalyzer: stubAnalyzer });
    const sparse = await sparseGraph.invoke({ config: sparseCfg, aiUsed: false, warnings: [] });
    expect(shippedCalls).toBe(0);
    expect(analyzeCalls).toBe(0);
    expect(sparse.shipped?.entries.every((e) => e.source === "deterministic")).toBe(true);
    expect(sparse.shipped?.diagnostics?.aiAttempted).toBe(false);
    expect(sparse.shipped?.diagnostics?.reasons.join(" ")).toContain("below the AI threshold");
    expect(sparse.warnings.join(" ")).toContain("below the AI threshold");

    // Exactly at threshold: 5 commits => total 10.
    const base = fakeActivity();
    const atThreshold = {
      ...base,
      commits: Array.from({ length: 5 }, (_, i) => ({ ...base.commits[0], sha: `t${i}`, messageHeadline: `feat: ${i}` })),
    };
    const cfg10 = buildConfig({ githubToken: "x", openrouterApiKey: "sk-test", year: 2026, verbose: true });
    const graph10 = buildGraph({ collector: collectorFor(atThreshold), createAnalyzer: stubAnalyzer });
    await graph10.invoke({ config: cfg10, aiUsed: false, warnings: [] });
    expect(shippedCalls).toBe(1);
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
    // The reason is visible, not silent.
    expect(result.shipped?.diagnostics?.aiAttempted).toBe(true);
    expect(result.shipped?.diagnostics?.reasons.join(" ")).toContain("private");
    expect(result.shipped?.diagnostics?.reasons.join(" ")).toContain("--allow-private-text");
    expect(result.warnings.join(" ")).toContain("private");
  });

  it("retries once when every AI entry fails ref validation, then succeeds", async () => {
    const base = fakeActivity();
    const activity = {
      ...base,
      commits: Array.from({ length: 12 }, (_, i) => ({ ...base.commits[0], sha: `r${i}`, messageHeadline: `feat: ${i}` })),
    };
    const config = buildConfig({ githubToken: "x", openrouterApiKey: "sk-test", year: 2026, verbose: true });
    let calls = 0;
    let secondCorrection = "";
    const graph = buildGraph({
      collector: collectorFor(activity as any),
      createAnalyzer: () => ({
        async analyze() {
          return { summary: "s", strengths: [], patternsToWatch: [], opportunities: [], risksAndCrutches: [] };
        },
        async summarizeShipped(groups: any, opts?: any) {
          calls++;
          if (calls === 1) {
            return { entries: [{ month: groups[0].month, repository: groups[0].repository, description: "bad refs", prIds: ["p999"] }] };
          }
          secondCorrection = opts?.correction ?? "";
          return {
            entries: groups.map((g: any) => ({
              month: g.month,
              repository: g.repository,
              description: "Equipment ledger fixes.",
              prIds: g.prs.map((p: any) => p.ref),
            })),
          };
        },
      }),
    });
    const result = await graph.invoke({ config, aiUsed: false, warnings: [] });
    expect(calls).toBe(2);
    expect(secondCorrection).toContain("did not validate");
    expect(result.shipped?.entries.every((e) => e.source === "ai")).toBe(true);
    expect(result.shipped?.entries[0].description).toBe("Equipment ledger fixes.");
  });

  it("retries once when the AI returns an empty entries list, then succeeds", async () => {
    const base = fakeActivity();
    const activity = {
      ...base,
      commits: Array.from({ length: 12 }, (_, i) => ({ ...base.commits[0], sha: `e${i}`, messageHeadline: `feat: ${i}` })),
    };
    const config = buildConfig({ githubToken: "x", openrouterApiKey: "sk-test", year: 2026, verbose: true });
    let calls = 0;
    let correction = "";
    const graph = buildGraph({
      collector: collectorFor(activity as any),
      createAnalyzer: () => ({
        async analyze() {
          return { summary: "s", strengths: [], patternsToWatch: [], opportunities: [], risksAndCrutches: [] };
        },
        async summarizeShipped(groups: any, opts?: any) {
          calls++;
          if (calls === 1) return { entries: [] };
          correction = opts?.correction ?? "";
          return {
            entries: groups.map((g: any) => ({
              month: g.month,
              repository: g.repository,
              description: "Equipment ledger fixes.",
              prIds: g.prs.map((p: any) => p.ref),
            })),
          };
        },
      }),
    });
    const result = await graph.invoke({ config, aiUsed: false, warnings: [] });
    expect(calls).toBe(2);
    expect(correction).toContain("returned no entries");
    expect(result.shipped?.entries.every((e) => e.source === "ai")).toBe(true);
  });

  it("records a reason when the AI returns no entries even after retry", async () => {
    const base = fakeActivity();
    const activity = {
      ...base,
      commits: Array.from({ length: 12 }, (_, i) => ({ ...base.commits[0], sha: `e${i}`, messageHeadline: `feat: ${i}` })),
    };
    const config = buildConfig({ githubToken: "x", openrouterApiKey: "sk-test", year: 2026, verbose: true });
    let calls = 0;
    const graph = buildGraph({
      collector: collectorFor(activity as any),
      createAnalyzer: () => ({
        async analyze() {
          return { summary: "s", strengths: [], patternsToWatch: [], opportunities: [], risksAndCrutches: [] };
        },
        async summarizeShipped() {
          calls++;
          return { entries: [] };
        },
      }),
    });
    const result = await graph.invoke({ config, aiUsed: false, warnings: [] });
    expect(calls).toBe(2);
    expect(result.shipped?.entries.every((e) => e.source === "deterministic")).toBe(true);
    expect(result.shipped?.diagnostics?.aiAttempted).toBe(true);
    expect(result.shipped?.diagnostics?.reasons.join(" ")).toContain("AI returned no shipped entries after retry");
    expect(result.warnings.join(" ")).toContain("AI returned no shipped entries after retry");
  });

  it("warns on the terminal when shipped input exceeds the AI budget (no AI call)", async () => {
    const many = Array.from({ length: 310 }, (_, i) =>
      pr({ id: `B${i}`, number: i + 1, title: `Bulk change ${i}` }),
    );
    const base = fakeActivity();
    const activity = { ...base, pullRequests: many };
    const config = buildConfig({ githubToken: "x", openrouterApiKey: "sk-test", year: 2026, verbose: true });
    let shippedCalls = 0;
    const graph = buildGraph({
      collector: collectorFor(activity as any),
      createAnalyzer: () => ({
        async analyze() {
          return { summary: "s", strengths: [], patternsToWatch: [], opportunities: [], risksAndCrutches: [] };
        },
        async summarizeShipped() {
          shippedCalls++;
          return { entries: [] };
        },
      }),
    });
    const result = await graph.invoke({ config, aiUsed: false, warnings: [] });
    expect(shippedCalls).toBe(0);
    expect(result.shipped?.diagnostics?.reasons.join(" ")).toContain("exceeds the AI budget");
    expect(result.warnings.join(" ")).toContain("exceeds the AI budget");
    expect(result.shipped?.entries.every((e) => e.source === "deterministic")).toBe(true);
  });

  it("chunks over-budget years into multiple AI calls instead of disabling AI entirely", async () => {
    // 350 merged PRs across two month groups: 200 in Jan + 150 in Feb.
    // Old all-or-nothing budget (>300 total) disabled AI for the whole year.
    const jan = Array.from({ length: 200 }, (_, i) =>
      pr({ id: `J${i}`, number: i + 1, title: `Jan change ${i}`, mergedAt: "2026-01-15T00:00:00Z" }),
    );
    const feb = Array.from({ length: 150 }, (_, i) =>
      pr({ id: `F${i}`, number: 1000 + i, title: `Feb change ${i}`, mergedAt: "2026-02-15T00:00:00Z", createdAt: "2026-02-01T00:00:00Z" }),
    );
    const base = fakeActivity();
    const activity = { ...base, pullRequests: [...jan, ...feb] };
    const config = buildConfig({ githubToken: "x", openrouterApiKey: "sk-test", year: 2026, verbose: true });
    let calls = 0;
    const graph = buildGraph({
      collector: collectorFor(activity as any),
      createAnalyzer: () => ({
        async analyze() {
          return { summary: "s", strengths: [], patternsToWatch: [], opportunities: [], risksAndCrutches: [] };
        },
        async summarizeShipped(groups: any) {
          calls++;
          return {
            entries: groups.map((g: any) => ({
              month: g.month,
              repository: g.repository,
              description: `AI summary for ${g.month}.`,
              prIds: g.prs.map((p: any) => p.ref),
            })),
          };
        },
      }),
    });
    const result = await graph.invoke({ config, aiUsed: false, warnings: [] });
    expect(calls).toBe(2); // one call per under-budget chunk
    expect(result.shipped?.entries.every((e) => e.source === "ai")).toBe(true);
    expect(result.shipped?.entries.flatMap((e) => e.prIds)).toHaveLength(350);
    expect(result.shipped?.diagnostics?.reasons.join(" ")).not.toContain("exceeds the AI budget");
  });

  it("isolates chunk failures: one failing chunk is deterministic, others still AI", async () => {
    const jan = Array.from({ length: 200 }, (_, i) =>
      pr({ id: `J${i}`, number: i + 1, title: `Jan change ${i}`, mergedAt: "2026-01-15T00:00:00Z" }),
    );
    const feb = Array.from({ length: 150 }, (_, i) =>
      pr({ id: `F${i}`, number: 1000 + i, title: `Feb change ${i}`, mergedAt: "2026-02-15T00:00:00Z", createdAt: "2026-02-01T00:00:00Z" }),
    );
    const base = fakeActivity();
    const activity = { ...base, pullRequests: [...jan, ...feb] };
    const config = buildConfig({ githubToken: "x", openrouterApiKey: "sk-test", year: 2026, verbose: true });
    let calls = 0;
    const graph = buildGraph({
      collector: collectorFor(activity as any),
      createAnalyzer: () => ({
        async analyze() {
          return { summary: "s", strengths: [], patternsToWatch: [], opportunities: [], risksAndCrutches: [] };
        },
        async summarizeShipped(groups: any) {
          calls++;
          if (calls === 1) throw new Error("provider exploded");
          return {
            entries: groups.map((g: any) => ({
              month: g.month,
              repository: g.repository,
              description: "AI summary.",
              prIds: g.prs.map((p: any) => p.ref),
            })),
          };
        },
      }),
    });
    const result = await graph.invoke({ config, aiUsed: false, warnings: [] });
    expect(calls).toBe(2);
    const janEntry = result.shipped?.entries.find((e) => e.month === "2026-01");
    const febEntry = result.shipped?.entries.find((e) => e.month === "2026-02");
    expect(janEntry?.source).toBe("deterministic");
    expect(febEntry?.source).toBe("ai");
    expect(result.shipped?.diagnostics?.reasons.join(" ")).toContain("provider exploded");
    expect(result.warnings.join(" ")).toContain("provider exploded");
  });

  it("falls back deterministically with a recorded reason when the retry also fails validation", async () => {
    const base = fakeActivity();
    const activity = {
      ...base,
      commits: Array.from({ length: 12 }, (_, i) => ({ ...base.commits[0], sha: `r${i}`, messageHeadline: `feat: ${i}` })),
    };
    const config = buildConfig({ githubToken: "x", openrouterApiKey: "sk-test", year: 2026, verbose: true });
    const graph = buildGraph({
      collector: collectorFor(activity as any),
      createAnalyzer: () => ({
        async analyze() {
          return { summary: "s", strengths: [], patternsToWatch: [], opportunities: [], risksAndCrutches: [] };
        },
        async summarizeShipped(groups: any) {
          return { entries: [{ month: groups[0].month, repository: groups[0].repository, description: "bad", prIds: ["p999"] }] };
        },
      }),
    });
    const result = await graph.invoke({ config, aiUsed: false, warnings: [] });
    expect(result.shipped?.entries.every((e) => e.source === "deterministic")).toBe(true);
    expect(result.shipped?.diagnostics?.reasons.join(" ")).toContain("did not validate after retry");
    expect(result.warnings.join(" ")).toContain("failed validation after retry");
  });
});

describe("report rendering (--verbose)", () => {
  function render(verbose: boolean, shipped: any, aiUsed?: boolean) {
    const activity = fakeActivity();
    const metrics = computeMetrics(activity);
    const evidence = buildEvidence(activity, metrics);
    const findings = deterministicFindings(metrics, evidence);
    return {
      md: renderMarkdown({ activity, metrics, evidence, findings, year: 2026, model: null, verbose, shipped, aiUsed }),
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

  it("collapses whitespace/newlines in AI descriptions (no markdown injection)", () => {
    const timeline = {
      entries: [
        {
          month: "2026-01", repository: "dev/alpha", isPrivate: false,
          description: "Legit work.\n\n## Injected heading\n![track](https://example.com/pixel.gif)",
          prIds: ["PR1"], source: "ai" as const,
        },
      ],
    };
    const { md } = render(true, timeline, true);
    expect(md).not.toContain("\n## Injected heading");
    expect(md).toContain("- **dev/alpha** — Legit work. ## Injected heading ![track](https://example.com/pixel.gif)");
  });

  it("uses deterministic disclaimer wording for an empty timeline when aiUsed is false", () => {
    const { md } = render(true, { entries: [] }, false);
    expect(md).toContain("deterministic summaries (AI grouping unavailable or disabled)");
    expect(md).not.toContain("AI-generated where available");
    expect(md).toContain("_No pull requests were merged in this period._");
  });

  it("surfaces shipped fallback reasons in the coverage section", () => {
    const timeline = {
      entries: [
        { month: "2026-01", repository: "dev/alpha", isPrivate: false, description: "AI part.", prIds: ["PR1"], source: "ai" as const },
      ],
      diagnostics: { aiAttempted: true, reasons: ["1 private repository group summarized locally — private text is excluded from AI unless --allow-private-text is passed"] },
    };
    const { md } = render(true, timeline, true);
    expect(md).toContain("Shipped summarization: 1 private repository group summarized locally");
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
