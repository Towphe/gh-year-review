import { describe, expect, it } from "vitest";
import { computeMetrics } from "../src/analysis/metrics.js";
import { buildEvidence } from "../src/analysis/evidence.js";
import { deterministicFindings } from "../src/analysis/openrouter.js";
import { renderMarkdown, toReportJson } from "../src/reporting/markdown.js";
import { buildConfig } from "../src/config.js";
import { fakeActivity } from "./fixtures.js";
import type { ChartFormat } from "../src/config.js";
import type { PullRequestActivity } from "../src/models.js";

function pr(overrides: Partial<PullRequestActivity> & { id: string; number: number }): PullRequestActivity {
  return {
    title: `PR ${overrides.number}`,
    url: `https://example.com/pr/${overrides.number}`,
    state: "CLOSED",
    merged: true,
    createdAt: "2026-01-01T00:00:00Z",
    closedAt: "2026-01-02T00:00:00Z",
    mergedAt: "2026-01-02T00:00:00Z",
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

function mergedAfterHours(id: string, n: number, hours: number): PullRequestActivity {
  const merged = new Date(new Date("2026-01-01T00:00:00Z").getTime() + hours * 3_600_000).toISOString();
  return pr({ id, number: n, mergedAt: merged, closedAt: merged });
}

describe("time-to-merge buckets", () => {
  it("assigns exact boundary hours to the upper bucket", () => {
    // 0.5h -> <1h; 1h,3.9h -> 1-<4h; 4h,23h -> 4-<24h; 24h,71h -> 1-<3d;
    // 72h,167h -> 3-<7d; 168h,359h -> 7-<15d; 360h,719h -> 15-<30d; 720h -> >=30d
    const hours = [0.5, 1, 3.9, 4, 23, 24, 71, 72, 167, 168, 359, 360, 719, 720];
    const activity = fakeActivity({
      pullRequests: hours.map((h, i) => mergedAfterHours(`P${i}`, i + 1, h)),
    });
    const m = computeMetrics(activity);
    expect(m.timeToMerge.sample).toBe(hours.length);
    expect(m.timeToMerge.buckets.map((b) => b.count)).toEqual([1, 2, 2, 2, 2, 2, 2, 1]);
    expect(m.timeToMerge.buckets.reduce((s, b) => s + b.count, 0)).toBe(m.timeToMerge.sample);
    expect(m.timeToMerge.buckets.map((b) => b.label)).toEqual([
      "<1h",
      "1–<4h",
      "4–<24h",
      "1–<3d",
      "3–<7d",
      "7–<15d",
      "15–<30d",
      "≥30d",
    ]);
  });

  it("excludes unmerged, missing-timestamp, and negative-duration PRs", () => {
    const activity = fakeActivity({
      pullRequests: [
        mergedAfterHours("OK", 1, 2),
        pr({ id: "OPEN", number: 2, merged: false, state: "OPEN", mergedAt: null }),
        pr({ id: "CLOSED", number: 3, merged: false, state: "CLOSED", mergedAt: null }),
        pr({ id: "NOTS", number: 4, merged: true, mergedAt: null }),
        pr({ id: "NEG", number: 5, mergedAt: "2025-12-31T00:00:00Z", closedAt: "2025-12-31T00:00:00Z" }),
      ],
    });
    const m = computeMetrics(activity);
    expect(m.timeToMerge.sample).toBe(1);
    expect(m.timeToMerge.buckets.map((b) => b.count)).toEqual([0, 1, 0, 0, 0, 0, 0, 0]);
  });

  it("returns zero buckets for empty activity", () => {
    const m = computeMetrics(fakeActivity({ pullRequests: [] }));
    expect(m.timeToMerge.sample).toBe(0);
    expect(m.timeToMerge.buckets).toHaveLength(8);
    expect(m.timeToMerge.buckets.every((b) => b.count === 0)).toBe(true);
  });
});

describe("chart rendering", () => {
  function render(chartFormat?: ChartFormat, activity = fakeActivity()) {
    const metrics = computeMetrics(activity);
    const evidence = buildEvidence(activity, metrics);
    const findings = deterministicFindings(metrics, evidence);
    return {
      metrics,
      md: renderMarkdown({ activity, metrics, evidence, findings, year: 2026, model: null, chartFormat }),
      json: toReportJson({ activity, metrics, evidence, findings, year: 2026, model: null, aiUsed: false, chartFormat }),
    };
  }

  it("defaults to Mermaid between What you shipped and Strengths", () => {
    const { md } = render();
    expect(md).toContain("## Time to merge distribution");
    expect(md).toContain("```mermaid");
    expect(md).toContain("xychart-beta");
    // Fixture PR1 merged exactly 24h after creation -> 1-<3d bucket (index 3).
    expect(md).toContain("bar [0, 0, 0, 1, 0, 0, 0, 0]");
    expect(md).toContain('"7-15d"');
    expect(md).toContain('"15-30d"');
    expect(md).toContain('y-axis "Merged PRs" 0 --> 1');
    expect(md).not.toContain("█");
    expect(md.indexOf("## Time to merge distribution")).toBeGreaterThan(md.indexOf("## What you shipped"));
    expect(md.indexOf("## Time to merge distribution")).toBeLessThan(md.indexOf("## Strengths"));
  });

  it("renders plain-text bars with counts and percentages when requested", () => {
    const { md } = render("plain-text");
    expect(md).not.toContain("```mermaid");
    expect(md).toContain("█");
    expect(md).toContain("1–<3d");
    expect(md).toContain("7–<15d");
    expect(md).toContain("15–<30d");
    expect(md).toContain("1 (100.0%)");
    expect(md).toContain("0 (0.0%)");
  });

  it("gives a non-empty small bucket a visible bar in plain text", () => {
    const activity = fakeActivity({
      pullRequests: [
        ...Array.from({ length: 20 }, (_, i) => mergedAfterHours(`BIG${i}`, 100 + i, 2)),
        mergedAfterHours("SMALL", 200, 800),
      ],
    });
    const { md } = render("plain-text", activity);
    const line = md.split("\n").find((l) => l.startsWith("≥30d"))!;
    expect(line).toContain("█");
    expect(line).toContain("1 (4.8%)");
  });

  it("shows the empty message in both formats when nothing merged", () => {
    const empty = fakeActivity({ pullRequests: [] });
    for (const fmt of [undefined, "mermaid", "plain-text"] as (ChartFormat | undefined)[]) {
      const { md } = render(fmt, empty);
      expect(md).toContain("_No merged pull requests with valid timestamps in this period._");
      expect(md).not.toContain("xychart-beta");
    }
  });

  it("includes identical distribution data in JSON under either format", () => {
    const a = render("mermaid");
    const b = render("plain-text");
    expect((a.json.metrics as any).timeToMerge.buckets).toEqual((b.json.metrics as any).timeToMerge.buckets);
    expect(a.json.chartFormat).toBe("mermaid");
    expect(b.json.chartFormat).toBe("plain-text");
    const buckets = (a.json.metrics as any).timeToMerge.buckets as { count: number }[];
    expect(buckets.reduce((s, x) => s + x.count, 0)).toBe((a.json.metrics as any).timeToMerge.sample);
  });
});

describe("chartFormat config", () => {
  it("defaults to mermaid and accepts plain-text", () => {
    expect(buildConfig({ githubToken: "x" }).chartFormat).toBe("mermaid");
    expect(buildConfig({ githubToken: "x", chartFormat: "plain-text" }).chartFormat).toBe("plain-text");
  });

  it("rejects unsupported formats", () => {
    expect(() => buildConfig({ githubToken: "x", chartFormat: "svg" as never })).toThrow(/--chart-format/);
  });
});
