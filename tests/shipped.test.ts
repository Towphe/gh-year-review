import { describe, expect, it } from "vitest";
import { buildShippedMatrix } from "../src/analysis/shipped.js";
import { computeMetrics } from "../src/analysis/metrics.js";
import { buildEvidence } from "../src/analysis/evidence.js";
import { deterministicFindings } from "../src/analysis/openrouter.js";
import { renderMarkdown, toReportJson } from "../src/reporting/markdown.js";
import { buildGraph } from "../src/graph.js";
import { buildConfig } from "../src/config.js";
import { GitHubCollector } from "../src/github/collector.js";
import { fakeActivity } from "./fixtures.js";
import { emptyShippedMatrix, type PullRequestActivity } from "../src/models.js";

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

describe("buildShippedMatrix", () => {
  it("buckets by mergedAt month (not createdAt) and excludes unmerged PRs", () => {
    const m = buildShippedMatrix([
      pr({ id: "A", number: 1, createdAt: "2025-12-20T00:00:00Z", mergedAt: "2026-01-03T00:00:00Z" }),
      pr({ id: "B", number: 2, merged: false, state: "OPEN", mergedAt: null }),
      pr({ id: "C", number: 3, merged: false, state: "CLOSED", mergedAt: null }),
      pr({ id: "D", number: 4, merged: true, mergedAt: null }),
    ]);
    expect(m.months).toEqual(["2026-01"]);
    expect(m.rows).toHaveLength(1);
    expect(m.rows[0].counts).toEqual([1]);
    expect(m.totals).toEqual([1]);
    expect(m.grandTotal).toBe(1);
  });

  it("counts per month x repository with totals, rows sorted by total desc then name", () => {
    const m = buildShippedMatrix([
      pr({ id: "A1", number: 1, repository: "dev/alpha", mergedAt: "2026-01-05T00:00:00Z" }),
      pr({ id: "A2", number: 2, repository: "dev/alpha", mergedAt: "2026-01-20T00:00:00Z" }),
      pr({ id: "A3", number: 3, repository: "dev/alpha", mergedAt: "2026-03-02T00:00:00Z" }),
      pr({ id: "B1", number: 4, repository: "dev/beta", mergedAt: "2026-02-01T00:00:00Z" }),
      pr({ id: "B2", number: 5, repository: "dev/beta", mergedAt: "2026-01-09T00:00:00Z" }),
    ]);
    expect(m.months).toEqual(["2026-01", "2026-02", "2026-03"]);
    expect(m.rows.map((r) => r.repository)).toEqual(["dev/alpha", "dev/beta"]); // 3 > 2
    expect(m.rows[0].counts).toEqual([2, 0, 1]);
    expect(m.rows[0].total).toBe(3);
    expect(m.rows[1].counts).toEqual([1, 1, 0]);
    expect(m.totals).toEqual([3, 1, 1]);
    expect(m.grandTotal).toBe(5);
  });

  it("marks rows private when any of their PRs are private, and handles empty input", () => {
    const m = buildShippedMatrix([
      pr({ id: "S1", number: 9, repository: "acme/secret", isPrivate: true }),
    ]);
    expect(m.rows[0].isPrivate).toBe(true);
    expect(buildShippedMatrix([])).toEqual(emptyShippedMatrix());
    expect(buildShippedMatrix([pr({ id: "X", number: 1, merged: false, mergedAt: null })])).toEqual(emptyShippedMatrix());
  });
});

function collectorFor(activity = fakeActivity()) {
  const collector = new GitHubCollector({
    lastRateLimit: null,
    async graphql() { throw new Error("stub"); },
    async rest() { throw new Error("stub"); },
  } as never);
  collector.collect = async () => activity;
  return collector;
}

describe("graph integration", () => {
  it("always produces the shipped matrix (no flag needed), merged PRs only", async () => {
    const config = buildConfig({ githubToken: "x", year: 2026, noAi: true });
    const graph = buildGraph({ collector: collectorFor() });
    const result = await graph.invoke({ config, aiUsed: false, warnings: [] });
    // Fixture: PR1 merged Jan 2026 in dev/alpha; PR2 is open (excluded).
    expect(result.shipped?.grandTotal).toBe(1);
    expect(result.shipped?.months).toEqual(["2026-01"]);
    expect(result.shipped?.rows[0]).toMatchObject({ repository: "dev/alpha", counts: [1], total: 1 });
  });
});

describe("report rendering", () => {
  function render(shipped = buildShippedMatrix(fakeActivity().pullRequests)) {
    const activity = fakeActivity();
    const metrics = computeMetrics(activity);
    const evidence = buildEvidence(activity, metrics);
    const findings = deterministicFindings(metrics, evidence);
    return {
      md: renderMarkdown({ activity, metrics, evidence, findings, year: 2026, model: null, shipped }),
      json: toReportJson({ activity, metrics, evidence, findings, year: 2026, model: null, aiUsed: false, shipped }),
    };
  }

  it("always includes the matrix section between Trends and Strengths, with disclaimer", () => {
    const { md, json } = render();
    expect(md).toContain("## What you shipped");
    expect(md).toContain(
      "Number of pull requests merged per repository and month (by merged date); open and closed-unmerged PRs are excluded.",
    );
    expect(md).toContain("| Repository | 2026-01 |");
    expect(md).toContain("| `dev/alpha` | 1 |");
    expect(md).toContain("| **Total** | **1** |");
    expect(md.indexOf("## What you shipped")).toBeGreaterThan(md.indexOf("## Trends"));
    expect(md.indexOf("## What you shipped")).toBeLessThan(md.indexOf("## Strengths"));
    expect((json.shipped as any).grandTotal).toBe(1);
    expect((json as any).verbose).toBeUndefined();
  });

  it("shows the empty message when nothing merged", () => {
    const { md, json } = render(emptyShippedMatrix());
    expect(md).toContain("## What you shipped");
    expect(md).toContain("_No pull requests were merged in this period._");
    expect((json.shipped as any).grandTotal).toBe(0);
  });
});
