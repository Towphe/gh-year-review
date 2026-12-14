import { describe, expect, it, vi } from "vitest";
import { ChatOpenAI } from "@langchain/openai";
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

describe("OpenRouterAnalyzer.summarizeShipped retry", () => {
  it("retries once with the parse error fed back, then succeeds", async () => {
    const analyzer = new OpenRouterAnalyzer("sk-test", "deepseek/deepseek-v4.1-flash-1017");
    const prompts: string[] = [];
    let calls = 0;
    const spy = vi.spyOn(ChatOpenAI.prototype as any, "invoke").mockImplementation(async (...args: any[]) => {
      const messages = args[0] as any[];
      calls++;
      prompts.push(messages[1].content);
      if (calls === 1) return { content: "not json at all" };
      return {
        content: JSON.stringify({
          entries: [
            { month: "2026-11", repository: "repo-1", description: "Equipment ledger fixes.", prIds: ["p1", "p2"] },
          ],
        }),
      };
    });
    try {
      const summary = await analyzer.summarizeShipped([
        {
          month: "2026-11",
          repository: "repo-1",
          prs: [
            { ref: "p1", number: 1, title: "Fix equipment ledger totals", lines: 40, changedFiles: 3, mergedAt: "2026-11-02T00:00:00Z" },
            { ref: "p2", number: 2, title: "Fix ledger export", lines: 25, changedFiles: 2, mergedAt: "2026-11-09T00:00:00Z" },
          ],
        },
      ]);
      expect(summary.entries).toHaveLength(1);
      expect(summary.entries[0].description).toBe("Equipment ledger fixes.");
      expect(calls).toBe(2);
      expect(prompts[0]).not.toContain("Correction required");
      expect(prompts[1]).toContain("Correction required");
    } finally {
      spy.mockRestore();
    }
  });
});
