import { describe, expect, it } from "vitest";
import { computeMetrics } from "../src/analysis/metrics.js";
import { buildEvidence } from "../src/analysis/evidence.js";
import { deterministicFindings } from "../src/analysis/openrouter.js";
import { renderMarkdown } from "../src/reporting/markdown.js";
import { fakeActivity } from "./fixtures.js";

describe("markdown report", () => {
  it("renders all required sections and coverage caveats", () => {
    const activity = fakeActivity();
    const metrics = computeMetrics(activity);
    const evidence = buildEvidence(activity, metrics);
    const findings = deterministicFindings(metrics, evidence);
    const md = renderMarkdown({ activity, metrics, evidence, findings, year: 2026, model: null });
    for (const heading of [
      "# Dev — GitHub Year in Review (2026)",
      "## Year at a glance",
      "## Trends",
      "## Strengths",
      "## Patterns to watch",
      "## Opportunities",
      "## Risks & crutches",
      "## Coverage, limits & privacy",
    ]) {
      expect(md).toContain(heading);
    }
    expect(md).toContain("most recently submitted review per PR");
    expect(md).toContain("EV-");
  });
});
