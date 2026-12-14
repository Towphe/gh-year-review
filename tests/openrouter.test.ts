import { describe, expect, it } from "vitest";
import { OpenRouterAnalyzer } from "../src/analysis/openrouter.js";
import type { EvidenceItem } from "../src/models.js";

const evidence: EvidenceItem[] = [
  { id: "EV-001", kind: "metric", title: "Merged 3 of 4 closed PRs", isPrivate: false, meta: { key: "pr-merge-rate" } },
];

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
});
