import { describe, expect, it } from "vitest";
import { OpenRouterAnalyzer } from "../src/analysis/openrouter.js";
import type { EvidenceItem } from "../src/models.js";

const evidence: EvidenceItem[] = [
  { id: "EV-001", kind: "metric", title: "Merged 3 of 4 closed PRs", isPrivate: false, meta: { key: "pr-merge-rate" } },
];

describe("OpenRouterAnalyzer provider policy", () => {
  it("requires parameters and denies provider data collection", () => {
    const analyzer: any = new OpenRouterAnalyzer("sk-test", "deepseek/deepseek-v4.1-flash-1017");
    expect(analyzer.model.modelKwargs.provider).toEqual({
      require_parameters: true,
      data_collection: "deny",
    });
    expect(analyzer.model.modelKwargs.response_format.json_schema.strict).toBe(true);
  });
});

describe("OpenRouterAnalyzer retry", () => {
  it("feeds the validation error back into the retry prompt", async () => {
    const analyzer = new OpenRouterAnalyzer("sk-test", "deepseek/deepseek-v4.1-flash-1017") as any;
    const prompts: string[] = [];
    let calls = 0;
    analyzer.model = {
      async invoke(messages: any[]) {
        calls++;
        prompts.push(messages[1].content);
        if (calls === 1) return { content: "this is not json" };
        return {
          content: JSON.stringify({
            summary: "ok",
            strengths: [
              { title: "s", detail: "d", evidenceIds: ["EV-001"], confidence: "strong", suggestedAction: "a" },
            ],
            patternsToWatch: [],
            opportunities: [],
            risksAndCrutches: [],
          }),
        };
      },
    };
    const findings = await analyzer.analyze({}, evidence);
    expect(findings.strengths).toHaveLength(1);
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).not.toContain("Correction required");
    expect(prompts[1]).toContain("Correction required");
  });

  it("defense-in-depth: raw private metrics never reach the prompt", async () => {
    const analyzer: any = new OpenRouterAnalyzer("sk-test", "deepseek/deepseek-v4.1-flash-1017", () => {}, false);
    let prompt = "";
    analyzer.model = {
      async invoke(messages: any[]) {
        prompt = messages[1].content;
        return {
          content: JSON.stringify({
            summary: "ok", strengths: [], patternsToWatch: [], opportunities: [], risksAndCrutches: [],
          }),
        };
      },
    };
    const rawMetrics: any = {
      topRepositories: [
        { repository: "acme/payroll", pullRequests: 5, merged: 4, reviewsGiven: 1, commits: 9, language: "Go", isPrivate: true },
        { repository: "acme/public-thing", pullRequests: 2, merged: 2, reviewsGiven: 0, commits: 3, language: "Go", isPrivate: false },
      ],
      feedbackThemes: [
        { theme: "tests", count: 3, example: "secret payroll comment text", exampleIsPrivate: true },
        { theme: "docs", count: 2, example: "please document this public API", exampleIsPrivate: false },
      ],
    };
    await analyzer.analyze(rawMetrics, evidence);
    expect(prompt).not.toContain("acme/payroll");
    expect(prompt).not.toContain("secret payroll comment text");
    expect(prompt).toContain("private-repository");
    expect(prompt).toContain("please document this public API");
    expect(prompt).toContain("acme/public-thing");
  });
});
