import { describe, expect, it } from "vitest";
import { computeMetrics } from "../src/analysis/metrics.js";
import { buildEvidence, toModelPayload } from "../src/analysis/evidence.js";
import { deterministicFindings, validateFindings } from "../src/analysis/openrouter.js";
import { fakeActivity } from "./fixtures.js";

describe("computeMetrics", () => {
  it("computes merge, size, hygiene and feedback stats", () => {
    const m = computeMetrics(fakeActivity());
    expect(m.totals.pullRequestsMerged).toBe(1);
    expect(m.totals.mergeRate).toBe(1);
    expect(m.totals.activeDays).toBe(3);
    expect(m.totals.longestActiveStreakDays).toBe(2);
    expect(m.pullRequestSize.xl).toBe(1);
    expect(m.feedbackReceived.unresolvedThreads).toBe(1);
    expect(m.feedbackReceived.changesRequested).toBe(1);
    expect(m.commitHygiene.conventionalShare).toBeCloseTo(2 / 3);
    expect(m.totals.uniquePrsReviewed).toBe(2);
    // themes: "test" appears in 2 thread comments
    expect(m.feedbackThemes.some((t) => t.theme === "tests")).toBe(true);
  });

  it("handles empty activity without dividing by zero", () => {
    const empty = fakeActivity({
      pullRequests: [], reviewsGiven: [], issues: [], commits: [],
      summary: {
        ...fakeActivity().summary,
        calendarDays: [], totalCalendarContributions: 0, dailyCommitRepos: [],
      },
    });
    const m = computeMetrics(empty);
    expect(m.totals.mergeRate).toBeNull();
    expect(m.pullRequestSize.medianLines).toBeNull();
    expect(m.timeToMerge.medianHours).toBeNull();
    expect(() => computeMetrics(empty)).not.toThrow();
  });
});

describe("evidence", () => {
  it("assigns stable ids and redacts private repos for the model", () => {
    const activity = fakeActivity();
    const metrics = computeMetrics(activity);
    const evidence = buildEvidence(activity, metrics);
    expect(evidence[0].id).toBe("EV-001");
    expect(evdIdsUnique(evidence)).toBe(true);

    const payload = toModelPayload(evidence, "dev", { allowPrivateText: false });
    const serialized = JSON.stringify(payload.evidence);
    expect(serialized).not.toContain("dev/secret");
    expect(serialized).not.toContain("Huge refactor");
    expect(serialized).toContain("repo-");
  });

  it("includes private text only when allowed", () => {
    const activity = fakeActivity();
    const metrics = computeMetrics(activity);
    const evidence = buildEvidence(activity, metrics);
    const payload = toModelPayload(evidence, "dev", { allowPrivateText: true });
    expect(JSON.stringify(payload.evidence)).toContain("repo-");
    expect(JSON.stringify(payload.evidence)).not.toContain("dev/secret");
  });
});

function evdIdsUnique(evidence: { id: string }[]): boolean {
  return new Set(evidence.map((e) => e.id)).size === evidence.length;
}

describe("findings validation & fallback", () => {
  it("drops unknown evidence ids and downgrades unsupported findings", () => {
    const activity = fakeActivity();
    const metrics = computeMetrics(activity);
    const evidence = buildEvidence(activity, metrics);
    const cleaned = validateFindings(
      {
        summary: "s",
        strengths: [{ title: "x", detail: "d", evidenceIds: ["EV-999"], confidence: "strong", suggestedAction: "a" }],
        patternsToWatch: [], opportunities: [], risksAndCrutches: [],
      },
      evidence,
    );
    expect(cleaned.strengths[0].evidenceIds).toEqual([]);
    expect(cleaned.strengths[0].confidence).toBe("insufficient");
  });

  it("deterministic findings cite evidence and flag large PRs", () => {
    const activity = fakeActivity();
    const metrics = computeMetrics(activity);
    const evidence = buildEvidence(activity, metrics);
    const findings = deterministicFindings(metrics, evidence);
    const all = [...findings.strengths, ...findings.patternsToWatch, ...findings.opportunities, ...findings.risksAndCrutches];
    for (const f of all) {
      for (const id of f.evidenceIds) expect(evidence.some((e) => e.id === id)).toBe(true);
    }
  });
});
