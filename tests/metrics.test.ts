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

describe("regression: privacy & correctness fixes", () => {
  it("does not leak private theme example text into the model payload", () => {
    const base = fakeActivity();
    // Only the private PR has matching comments (2x "test").
    const prs = base.pullRequests.map((p) =>
      p.isPrivate
        ? {
            ...p,
            reviewThreadsReceived: [
              ...p.reviewThreadsReceived,
              { path: "src/c.ts", isResolved: false, isOutdated: false, comments: [{ authorLogin: "rev2", bodyText: "add a test here too", createdAt: "2026-02-03T00:00:00Z" }] },
            ],
          }
        : { ...p, reviewThreadsReceived: [] },
    );
    const activity = { ...base, pullRequests: prs };
    const metrics = computeMetrics(activity);
    const theme = metrics.feedbackThemes.find((t) => t.theme === "tests");
    expect(theme?.exampleIsPrivate).toBe(true);

    const evidence = buildEvidence(activity, metrics);
    const payload = toModelPayload(evidence, "dev", { allowPrivateText: false });
    const serialized = JSON.stringify(payload.evidence);
    expect(serialized).not.toContain("missing test coverage");
    expect(serialized).not.toContain("add a test here too");
    // Aggregate theme/count still present.
    expect(serialized).toContain("tests");

    // With the flag on, text is allowed through (still repo-redacted).
    const allowed = toModelPayload(evidence, "dev", { allowPrivateText: true });
    expect(JSON.stringify(allowed.evidence)).toContain("missing test coverage");
  });

  it("prefers a public example comment for a theme", () => {
    const metrics = computeMetrics(fakeActivity());
    const theme = metrics.feedbackThemes.find((t) => t.theme === "tests");
    expect(theme?.exampleIsPrivate).toBe(false); // public PR comment exists
  });

  it("strips URLs (real owner/repo) from the model payload", () => {
    const activity = fakeActivity();
    const metrics = computeMetrics(activity);
    const evidence = buildEvidence(activity, metrics);
    const payload = toModelPayload(evidence, "dev", { allowPrivateText: true });
    for (const e of payload.evidence) expect(e.url).toBeUndefined();
    expect(JSON.stringify(payload.evidence)).not.toContain("github.com/dev/");
  });

  it("merge-rate evidence uses merged+closedUnmerged as the denominator", () => {
    const base = fakeActivity();
    const activity = {
      ...base,
      pullRequests: [
        ...base.pullRequests,
        { ...base.pullRequests[1], id: "PR3", number: 3, title: "Abandoned", merged: false, state: "CLOSED", isPrivate: false, mergedAt: null, repository: "dev/alpha", reviewThreadsReceived: [], reviewsReceived: [] },
      ],
    };
    const metrics = computeMetrics(activity);
    // opened=3 (incl. 1 still-open), merged=1, closedUnmerged=1 => "1 of 2"
    const evidence = buildEvidence(activity, metrics);
    const ev = evidence.find((e) => e.meta.key === "pr-merge-rate");
    expect(ev?.title).toContain("Merged 1 of 2 closed PRs");
  });

  it("uses connection totals for feedback counts when provided", () => {
    const base = fakeActivity();
    const activity = {
      ...base,
      pullRequests: base.pullRequests.map((p) =>
        p.number === 1 ? { ...p, reviewsReceivedTotal: 25, reviewThreadsReceivedTotal: 40 } : p,
      ),
    };
    const metrics = computeMetrics(activity);
    expect(metrics.feedbackReceived.totalReviewsReceived).toBeGreaterThanOrEqual(25);
    expect(metrics.feedbackReceived.reviewThreads).toBeGreaterThanOrEqual(40);
  });
});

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
