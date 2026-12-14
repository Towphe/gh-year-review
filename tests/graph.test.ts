import { describe, expect, it } from "vitest";
import { buildGraph } from "../src/graph.js";
import { buildConfig } from "../src/config.js";
import { GitHubCollector } from "../src/github/collector.js";
import { fakeActivity } from "./fixtures.js";

/** Fake collector: bypasses network entirely. */
function fakeCollector(activity = fakeActivity()) {
  const collector = new GitHubCollector({
    lastRateLimit: null,
    async graphql() { throw new Error("network stub"); },
    async rest() { throw new Error("network stub"); },
  } as never);
  collector.collect = async () => activity;
  return collector;
}

/** Activity rich enough to pass the AI thin-data threshold (>=10 items). */
function richActivity() {
  const base = fakeActivity();
  const commits = Array.from({ length: 12 }, (_, i) => ({
    ...base.commits[0],
    sha: `sha${i}`,
    messageHeadline: `feat: commit ${i}`,
  }));
  return { ...base, commits };
}

describe("config secrets", () => {
  it("keeps tokens out of AppConfig (graph state)", () => {
    const config = buildConfig({ githubToken: "gh-secret", openrouterApiKey: "sk-secret", year: 2026 });
    expect((config as any).githubToken).toBeUndefined();
    expect((config as any).openrouterApiKey).toBeUndefined();
    expect(JSON.stringify(config)).not.toContain("gh-secret");
    expect(JSON.stringify(config)).not.toContain("sk-secret");
    expect(config.useAi).toBe(true); // derived from key presence, key itself not stored
  });
});

describe("LangGraph pipeline", () => {
  it("runs deterministically with --no-ai semantics (useAi=false)", async () => {
    const config = buildConfig({ githubToken: "x", year: 2026, noAi: true });
    const graph = buildGraph({ collector: fakeCollector() });
    const result = await graph.invoke({ config, aiUsed: false, warnings: [] });
    expect(result.aiUsed).toBe(false);
    expect(result.findings).toBeDefined();
    expect(result.metrics?.totals.pullRequestsOpened).toBe(2);
    expect(result.evidence?.length).toBeGreaterThan(0);
  });

  it("falls back to deterministic findings when the analyzer throws", async () => {
    const config = buildConfig({ githubToken: "x", openrouterApiKey: "sk-test", year: 2026 });
    const graph = buildGraph({
      collector: fakeCollector(richActivity()),
      createAnalyzer: () => ({ async analyze() { throw new Error("model unavailable"); } }),
    });
    const result = await graph.invoke({ config, aiUsed: false, warnings: [] });
    expect(result.aiUsed).toBe(false);
    expect(result.findings?.summary).toContain("PRs opened");
    expect(result.warnings.join(" ")).toContain("deterministic");
  });

  it("uses AI findings when analyzer succeeds and strips bad evidence ids", async () => {
    const config = buildConfig({ githubToken: "x", openrouterApiKey: "sk-test", year: 2026 });
    let seenEvidence = 0;
    const graph = buildGraph({
      collector: fakeCollector(richActivity()),
      createAnalyzer: () => ({
        async analyze(_m, evidence) {
          seenEvidence = evidence.length;
          return {
            summary: "AI summary",
            strengths: [{ title: "s", detail: "d", evidenceIds: [evidence[0].id, "EV-999"], confidence: "strong" as const, suggestedAction: "a" }],
            patternsToWatch: [], opportunities: [], risksAndCrutches: [],
          };
        },
      }),
    });
    const result = await graph.invoke({ config, aiUsed: false, warnings: [] });
    expect(result.aiUsed).toBe(true);
    expect(seenEvidence).toBeGreaterThan(0);
    expect(result.findings?.strengths[0].evidenceIds).not.toContain("EV-999");
  });
});
