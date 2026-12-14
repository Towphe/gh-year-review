import type { CollectedActivity, EvidenceItem } from "../models.js";
import type { YearMetrics } from "./metrics.js";

/**
 * Builds stable, citable evidence items. The LLM may only cite IDs that
 * exist here; validation drops anything else.
 *
 * Privacy: `toModelPayload` pseudonymizes repository names, strips URLs
 * (which contain real repo names), truncates snippets, and (unless
 * allowPrivateText) excludes free text from private repositories entirely,
 * including private example comments attached to feedback themes.
 */
export function buildEvidence(input: CollectedActivity, metrics: YearMetrics): EvidenceItem[] {
  const items: EvidenceItem[] = [];
  let n = 0;
  const nextId = () => `EV-${String(++n).padStart(3, "0")}`;

  const pct = (v: number | null) => (v === null ? "n/a" : `${Math.round(v * 100)}%`);

  // Metric-level evidence (always available, citable by findings)
  const metricEvidence: [string, string][] = [
    [`Merged ${metrics.totals.pullRequestsMerged} of ${metrics.totals.pullRequestsMerged + metrics.totals.pullRequestsClosedUnmerged} closed PRs (merge rate ${pct(metrics.totals.mergeRate)}).`,
      "pr-merge-rate"],
    [`Large/XL PRs (≥500 changed lines): ${metrics.pullRequestSize.large + metrics.pullRequestSize.xl} (${pct(metrics.pullRequestSize.largeOrXlShare)}), median ${metrics.pullRequestSize.medianLines ?? "n/a"} lines.`, "pr-size"],
    [`Median time-to-merge ${metrics.timeToMerge.medianHours !== null ? `${metrics.timeToMerge.medianHours.toFixed(1)}h` : "n/a"} over ${metrics.timeToMerge.sample} merged PRs.`, "time-to-merge"],
    [`Reviews given: ${metrics.totals.reviewsFetched} fetched (${metrics.totals.reviewContributionsReported} reported contributions) across ${metrics.totals.uniquePrsReviewed} unique PRs.`, "reviews-given"],
    [`Feedback received: ${metrics.feedbackReceived.reviewThreads} review threads, ${metrics.feedbackReceived.unresolvedThreads} unresolved, ${metrics.feedbackReceived.changesRequested} change requests across ${metrics.feedbackReceived.distinctReviewers} reviewers.`, "feedback-received"],
    [`Commit messages sampled: ${metrics.commitHygiene.sampled}; conventional-commit share ${pct(metrics.commitHygiene.conventionalShare)}, WIP/tmp share ${pct(metrics.commitHygiene.wipShare)}, revert share ${pct(metrics.commitHygiene.revertShare)}.`, "commit-hygiene"],
    [`Active on ${metrics.totals.activeDays} days; longest streak ${metrics.totals.longestActiveStreakDays} days; ${metrics.totals.totalCalendarContributions} calendar contributions.`, "activity-cadence"],
    [`Second-half vs first-half: merged ${metrics.halves.second.pullRequestsMerged} vs ${metrics.halves.first.pullRequestsMerged}, reviews ${metrics.halves.second.reviewsGiven} vs ${metrics.halves.first.reviewsGiven}, commits ${metrics.halves.second.commitContributions} vs ${metrics.halves.first.commitContributions}.`, "trend-halves"],
  ];
  for (const [title, key] of metricEvidence) {
    items.push({ id: nextId(), kind: "metric", title, isPrivate: false, meta: { key } });
  }

  // Feedback themes (recurring reviewer feedback received)
  for (const theme of metrics.feedbackThemes) {
    items.push({
      id: nextId(),
      kind: "feedback-theme",
      title: `Reviewers raised "${theme.theme}" ${theme.count} times on your PRs`,
      // Aggregate title/count are safe; the example comment text is only
      // included when it came from a public PR. (The full example still
      // appears in the *local* report via metrics.feedbackThemes.)
      snippet: theme.exampleIsPrivate ? undefined : theme.example,
      isPrivate: false,
      meta: { theme: theme.theme, count: theme.count },
    });
  }

  // Top PRs by size (for large-PR discussions) — bounded, deterministic order.
  const bySize = [...input.pullRequests].sort(
    (a, b) => b.additions + b.deletions - (a.additions + a.deletions),
  );
  for (const pr of bySize.slice(0, 15)) {
    items.push({
      id: nextId(),
      kind: "pull-request",
      title: `PR #${pr.number}: ${pr.title}`,
      url: pr.url,
      snippet: `${pr.merged ? "merged" : pr.state} · ${pr.additions + pr.deletions} changed lines · ${pr.changedFiles} files · ${pr.reviewThreadsReceived.length} review threads${pr.reviewThreadsReceived.some((t) => !t.isResolved) ? " · has unresolved threads" : ""}`,
      isPrivate: pr.isPrivate,
      meta: { repository: pr.repository, number: pr.number, lines: pr.additions + pr.deletions, merged: pr.merged },
    });
  }

  // PRs with the most unresolved feedback
  const unresolved = input.pullRequests
    .filter((p) => p.reviewThreadsReceived.some((t) => !t.isResolved && !t.isOutdated))
    .sort(
      (a, b) =>
        b.reviewThreadsReceived.filter((t) => !t.isResolved).length -
        a.reviewThreadsReceived.filter((t) => !t.isResolved).length,
    );
  for (const pr of unresolved.slice(0, 10)) {
    const openThreads = pr.reviewThreadsReceived.filter((t) => !t.isResolved && !t.isOutdated);
    items.push({
      id: nextId(),
      kind: "pull-request",
      title: `PR #${pr.number}: ${pr.title} — ${openThreads.length} unresolved thread(s)`,
      url: pr.url,
      snippet: openThreads[0]?.comments[0]?.bodyText?.slice(0, 280),
      isPrivate: pr.isPrivate,
      meta: { repository: pr.repository, number: pr.number, unresolved: openThreads.length },
    });
  }

  // Reviews given (sample — deterministic spread, not just the newest)
  const reviewSample = spreadSample(input.reviewsGiven, 15);
  for (const r of reviewSample) {
    items.push({
      id: nextId(),
      kind: "review-given",
      title: `Review on PR #${r.pullRequestNumber}: ${r.pullRequestTitle}`,
      url: r.pullRequestUrl,
      snippet: r.bodySnippet || "(no body — state-only review)",
      isPrivate: r.isPrivate,
      meta: { repository: r.repository, state: r.state, number: r.pullRequestNumber },
    });
  }

  // A few commit headlines illustrating hygiene patterns
  const commitSample = spreadSample(input.commits, 15);
  for (const c of commitSample) {
    items.push({
      id: nextId(),
      kind: "commit",
      title: c.messageHeadline || "(empty message)",
      url: c.url || undefined,
      isPrivate: c.isPrivate,
      meta: { repository: c.repository, sha: c.sha.slice(0, 10), date: c.date },
    });
  }

  return items;
}

function spreadSample<T>(arr: T[], max: number): T[] {
  if (arr.length <= max) return arr;
  const step = arr.length / max;
  const out: T[] = [];
  for (let i = 0; i < max; i++) out.push(arr[Math.floor(i * step)]);
  return out;
}

export interface ModelEvidencePayload {
  evidence: EvidenceItem[];
  repoMap: Record<string, string>;
}

/**
 * Redacted, size-bounded evidence for the LLM.
 * - Private free text excluded unless allowPrivateText.
 * - Repo names -> repo-1…; URLs stripped entirely (they embed real
 *   owner/repo names and would defeat the aliasing). URLs remain in the
 *   local report/JSON — they just never reach the model.
 * - Note: usernames inside public comment snippets are NOT pseudonymized;
 *   snippets come from public threads by default.
 */
export function toModelPayload(
  evidence: EvidenceItem[],
  viewerLogin: string,
  opts: { allowPrivateText: boolean; maxItems?: number },
): ModelEvidencePayload {
  void viewerLogin; // kept in the signature for call-site clarity/back-compat
  const maxItems = opts.maxItems ?? 80;
  const repoMap: Record<string, string> = {};
  const repoAlias = (name: string) => {
    if (!repoMap[name]) repoMap[name] = `repo-${Object.keys(repoMap).length + 1}`;
    return repoMap[name];
  };
  const redact = (text: string): string => {
    let out = text;
    for (const [real, alias] of Object.entries(repoMap)) out = out.split(real).join(alias);
    return out;
  };

  const selected: EvidenceItem[] = [];
  // Metric evidence first (always kept), then the rest up to the cap.
  const metrics = evidence.filter((e) => e.kind === "metric" || e.kind === "feedback-theme");
  const rest = evidence.filter((e) => e.kind !== "metric" && e.kind !== "feedback-theme");
  for (const e of [...metrics, ...rest]) {
    if (selected.length >= maxItems) break;
    if (e.isPrivate && !opts.allowPrivateText && e.kind !== "metric") {
      // Keep a stub so counts/structure remain honest, without free text.
      selected.push({
        ...e,
        title: e.kind === "pull-request" ? "Private pull request" : "Private activity",
        snippet: undefined,
        url: undefined,
      });
      continue;
    }
    selected.push({ ...e });
  }

  // Second pass: build alias maps from everything selected, then redact strings.
  for (const e of selected) {
    const repo = e.meta.repository;
    if (typeof repo === "string") repoAlias(repo);
  }
  const redacted = selected.map((e) => ({
    ...e,
    url: undefined, // URLs embed real owner/repo — never send them to the model
    title: redact(e.title),
    snippet: e.snippet ? redact(e.snippet).slice(0, 300) : e.snippet,
    meta: {
      ...e.meta,
      ...(typeof e.meta.repository === "string" ? { repository: repoMap[e.meta.repository] } : {}),
    },
  }));

  return { evidence: redacted, repoMap };
}

/**
 * Sanitize the *metrics* object before it reaches the model prompt.
 *
 * `buildPrompt` serializes selected metric fields verbatim, so fields that
 * carry raw GitHub strings must be projected here:
 * - `topRepositories[].repository`: aliased to repo-N (same alias space as
 *   the evidence payload, so the model sees consistent names).
 * - `feedbackThemes[].example`: blanked when the example comment came from
 *   a private PR (unless allowPrivateText), and repo-name-redacted otherwise.
 *
 * Returns a structurally complete YearMetrics (counts untouched) so the
 * analyzer signature stays simple, but callers must pass THIS object — never
 * raw metrics — to the model. The graph enforces this; buildPrompt also
 * applies a defense-in-depth projection (see openrouter.ts).
 */
export function sanitizeMetricsForModel(
  metrics: YearMetrics,
  repoMap: Record<string, string>,
  opts: { allowPrivateText: boolean },
): YearMetrics {
  const alias = (name: string) => {
    if (!repoMap[name]) repoMap[name] = `repo-${Object.keys(repoMap).length + 1}`;
    return repoMap[name];
  };
  // Pre-alias every repo that appears in metrics so text redaction below
  // (and the evidence aliases already handed out) stay consistent.
  for (const r of metrics.topRepositories) alias(r.repository);
  const redact = (text: string): string => {
    let out = text;
    for (const [real, a] of Object.entries(repoMap)) out = out.split(real).join(a);
    return out;
  };
  return {
    ...metrics,
    topRepositories: metrics.topRepositories.map((r) => ({ ...r, repository: alias(r.repository) })),
    feedbackThemes: metrics.feedbackThemes.map((t) => ({
      ...t,
      example: t.exampleIsPrivate && !opts.allowPrivateText ? "" : redact(t.example),
    })),
  };
}
