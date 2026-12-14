import { describe, expect, it } from "vitest";
import { buildGraph } from "../src/graph.js";
import { buildConfig } from "../src/config.js";
import { GitHubCollector } from "../src/github/collector.js";
import { fakeActivity } from "./fixtures.js";
import type { CollectedActivity } from "../src/models.js";

/** Activity where every "tests" theme match lives on the private PR (dev/secret). */
function privateThemeActivity(): CollectedActivity {
  const base = fakeActivity();
  const pullRequests = base.pullRequests.map((p) =>
    p.isPrivate
      ? {
          ...p,
          reviewThreadsReceived: [
            ...p.reviewThreadsReceived, // contains "...missing test coverage."
            {
              path: "src/c.ts",
              isResolved: false,
              isOutdated: false,
              comments: [{ authorLogin: "rev2", bodyText: "add a test here too", createdAt: "2026-02-03T00:00:00Z" }],
            },
          ],
        }
      : { ...p, reviewThreadsReceived: [] },
  );
  // Rich enough to pass the AI thin-data threshold (>=10 items).
  const commits = Array.from({ length: 12 }, (_, i) => ({
    ...base.commits[0],
    sha: `sha${i}`,
    messageHeadline: `feat: commit ${i}`,
  }));
  return { ...base, pullRequests, commits };
}

function collectorFor(activity: CollectedActivity) {
  const collector = new GitHubCollector({
    lastRateLimit: null,
    async graphql() { throw new Error("stub"); },
    async rest() { throw new Error("stub"); },
  } as never);
  collector.collect = async () => activity;
  return collector;
}

describe("full OpenRouter prompt sanitization (graph level)", () => {
  it("never sends raw private repo names or private theme examples to the analyzer", async () => {
    const captured: any = {};
    const config = buildConfig({ githubToken: "x", openrouterApiKey: "sk-test", year: 2026 });
    const graph = buildGraph({
      collector: collectorFor(privateThemeActivity()),
      createAnalyzer: () => ({
        async analyze(metrics: any, evidence: any) {
          captured.metrics = metrics;
          captured.evidence = evidence;
          return { summary: "s", strengths: [], patternsToWatch: [], opportunities: [], risksAndCrutches: [] };
        },
      }),
    });
    const result = await graph.invoke({ config, aiUsed: false, warnings: [] });
    expect(result.aiUsed).toBe(true);

    const metricsJson = JSON.stringify(captured.metrics);
    expect(metricsJson).not.toContain("dev/secret");
    expect(metricsJson).not.toContain("missing test coverage");
    expect(metricsJson).not.toContain("add a test here too");
    expect(metricsJson).toContain("repo-");
    const theme = captured.metrics.feedbackThemes.find((t: any) => t.theme === "tests");
    expect(theme).toBeDefined();
    expect(theme.example).toBe("");
    expect(theme.count).toBeGreaterThanOrEqual(2);

    const evidenceJson = JSON.stringify(captured.evidence);
    expect(evidenceJson).not.toContain("dev/secret");
  });

  it("still aliases repo names when private text is explicitly allowed", async () => {
    const captured: any = {};
    const config = buildConfig({
      githubToken: "x",
      openrouterApiKey: "sk-test",
      year: 2026,
      allowPrivateText: true,
    });
    const graph = buildGraph({
      collector: collectorFor(privateThemeActivity()),
      createAnalyzer: () => ({
        async analyze(metrics: any) {
          captured.metrics = metrics;
          return { summary: "s", strengths: [], patternsToWatch: [], opportunities: [], risksAndCrutches: [] };
        },
      }),
    });
    await graph.invoke({ config, aiUsed: false, warnings: [] });
    expect(JSON.stringify(captured.metrics)).not.toContain("dev/secret");
    const theme = captured.metrics.feedbackThemes.find((t: any) => t.theme === "tests");
    expect(theme.example).toContain("test coverage"); // private text allowed through
  });
});
