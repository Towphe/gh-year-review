import type { EvidenceItem, Findings, Finding, ShippedMatrix } from "../models.js";
import { emptyShippedMatrix } from "../models.js";
import type { ChartFormat } from "../config.js";
import type { YearMetrics } from "../analysis/metrics.js";
import type { CollectedActivity } from "../models.js";

const pct = (v: number | null) => (v === null ? "n/a" : `${Math.round(v * 100)}%`);
const num = (v: number | null, suffix = "") => (v === null ? "n/a" : `${v}${suffix}`);

function formatHours(h: number | null): string {
  if (h === null) return "n/a";
  return h < 24 ? `${h.toFixed(1)}h` : `${(h / 24).toFixed(1)}d`;
}

function timeToMergeChartLines(metrics: YearMetrics, chartFormat: ChartFormat): string[] {
  const t = metrics.timeToMerge;
  const lines: string[] = [];
  lines.push("## Time to merge distribution");
  lines.push("");
  lines.push(
    `_Elapsed time from PR creation to merge (n=${t.sample} merged PRs with valid timestamps). Median ${formatHours(t.medianHours)} · p90 ${formatHours(t.p90Hours)}. Buckets: <1h, 1–<4h, 4–<24h, 1–<3d, 3–<7d, 7–<15d, 15–<30d, ≥30d._`,
  );
  lines.push("");
  if (t.sample === 0 || t.buckets.length === 0) {
    lines.push("_No merged pull requests with valid timestamps in this period._");
    lines.push("");
    return lines;
  }
  if (chartFormat === "plain-text") {
    const max = Math.max(1, ...t.buckets.map((b) => b.count));
    const labelW = Math.max(...t.buckets.map((b) => b.label.length));
    const barW = 32;
    lines.push("```text");
    for (const b of t.buckets) {
      const barLen = b.count > 0 ? Math.max(1, Math.round((b.count / max) * barW)) : 0;
      const bar = "█".repeat(barLen).padEnd(barW);
      const share = t.sample > 0 ? ((b.count / t.sample) * 100).toFixed(1) : "0.0";
      lines.push(`${b.label.padEnd(labelW)} ${bar} ${b.count} (${share}%)`);
    }
    lines.push("```");
    lines.push("");
  } else {
    const max = Math.max(1, ...t.buckets.map((b) => b.count));
    lines.push("```mermaid");
    lines.push("xychart-beta");
    lines.push('    title "Merged pull requests by time to merge"');
    lines.push(`    x-axis [${t.buckets.map((b) => `"${b.mermaidLabel}"`).join(", ")}]`);
    lines.push(`    y-axis "Merged PRs" 0 --> ${max}`);
    lines.push(`    bar [${t.buckets.map((b) => b.count).join(", ")}]`);
    lines.push("```");
    lines.push("");
  }
  return lines;
}

function findingList(findings: Finding[], evidenceById: Map<string, EvidenceItem>): string[] {
  if (findings.length === 0) return ["_Insufficient evidence this year — no confident finding._", ""];
  const lines: string[] = [];
  for (const f of findings) {
    lines.push(`### ${f.title}`);
    lines.push("");
    lines.push(f.detail);
    lines.push("");
    lines.push(`- **Confidence:** ${f.confidence}`);
    if (f.metric) lines.push(`- **Metric:** ${f.metric}`);
    if (f.suggestedAction) lines.push(`- **Next step:** ${f.suggestedAction}`);
    if (f.evidenceIds.length) {
      const links = f.evidenceIds
        .map((id) => {
          const e = evidenceById.get(id);
          return e?.url ? `[${id}](${e.url})` : id;
        })
        .join(", ");
      lines.push(`- **Evidence:** ${links}`);
    }
    lines.push("");
  }
  return lines;
}

export function renderMarkdown(args: {
  activity: CollectedActivity;
  metrics: YearMetrics;
  evidence: EvidenceItem[];
  findings: Findings;
  year: number;
  model: string | null;
  generatedAt?: Date;
  shipped?: ShippedMatrix;
  chartFormat?: ChartFormat;
}): string {
  const { activity, metrics, findings, evidenceByIdFallback } = {
    activity: args.activity,
    metrics: args.metrics,
    findings: args.findings,
    evidenceByIdFallback: undefined as unknown as Map<string, EvidenceItem>,
  };
  void evidenceByIdFallback;
  const evidenceById = new Map(args.evidence.map((e) => [e.id, e]));
  const m = metrics;
  const p = activity.profile;
  const when = (args.generatedAt ?? new Date()).toISOString();
  const lines: string[] = [];

  lines.push(`# ${p.name ?? p.login} — GitHub Year in Review (${args.year})`);
  lines.push("");
  lines.push(`[@${p.login}](${p.url}) · Generated ${when.slice(0, 10)} · ${args.model ? `Model: \`${args.model}\` (OpenRouter)` : "Deterministic analysis (no AI)"}`);
  lines.push("");
  if (findings.summary) {
    lines.push(`> ${findings.summary}`);
    lines.push("");
  }

  lines.push("## Year at a glance");
  lines.push("");
  lines.push("| | |");
  lines.push("|---|---|");
  lines.push(`| Commits (reported) | ${m.totals.commitsReported} (${m.totals.commitMessagesFetched} messages sampled) |`);
  lines.push(`| Pull requests opened / merged | ${m.totals.pullRequestsOpened} / ${m.totals.pullRequestsMerged} (merge rate ${pct(m.totals.mergeRate)}) |`);
  lines.push(`| Still open / closed unmerged | ${m.totals.pullRequestsStillOpen} / ${m.totals.pullRequestsClosedUnmerged} |`);
  lines.push(`| Reviews given | ${m.totals.reviewsFetched} fetched · ${m.totals.uniquePrsReviewed} unique PRs · ${m.totals.reviewContributionsReported} reported contributions |`);
  lines.push(`| Issues opened | ${m.totals.issuesOpened} |`);
  lines.push(`| Active days | ${m.totals.activeDays} (longest streak ${m.totals.longestActiveStreakDays}d) |`);
  lines.push(`| Calendar contributions | ${m.totals.totalCalendarContributions} |`);
  lines.push(`| Median PR size | ${num(m.pullRequestSize.medianLines, " lines")} (p90 ${num(m.pullRequestSize.p90Lines)}) · ≥500 lines: ${pct(m.pullRequestSize.largeOrXlShare)} |`);
  lines.push(`| Median time-to-merge | ${m.timeToMerge.medianHours !== null ? `${m.timeToMerge.medianHours.toFixed(1)}h` : "n/a"} (n=${m.timeToMerge.sample}) |`);
  lines.push(`| Feedback received | ${m.feedbackReceived.reviewThreads} threads · ${m.feedbackReceived.unresolvedThreads} unresolved · ${m.feedbackReceived.changesRequested} change-requests from ${m.feedbackReceived.distinctReviewers} reviewers |`);
  lines.push(`| Commit hygiene (sampled) | conventional ${pct(m.commitHygiene.conventionalShare)} · fix ${pct(m.commitHygiene.fixMentionShare)} · WIP ${pct(m.commitHygiene.wipShare)} · revert ${pct(m.commitHygiene.revertShare)} |`);
  lines.push("");

  lines.push("## Trends");
  lines.push("");
  lines.push(`- **First → second half:** merged PRs ${m.halves.first.pullRequestsMerged} → ${m.halves.second.pullRequestsMerged}; reviews given ${m.halves.first.reviewsGiven} → ${m.halves.second.reviewsGiven}; commit contributions ${m.halves.first.commitContributions} → ${m.halves.second.commitContributions}.`);
  if (m.languages.length) {
    lines.push(`- **Languages (by PRs + reviews):** ${m.languages.slice(0, 5).map((l) => `${l.language} (${l.pullRequests + l.reviewsGiven})`).join(", ")}.`);
  }
  if (m.topRepositories.length) {
    lines.push(`- **Top repositories:** ${m.topRepositories.slice(0, 5).map((r) => `\`${r.repository}\``).join(", ")}.`);
  }
  lines.push("");
  lines.push("| Month | PRs opened | Merged | Reviews given | Issues | Commits | Threads received |");
  lines.push("|---|---:|---:|---:|---:|---:|---:|");
  for (const b of m.monthly) {
    lines.push(`| ${b.month} | ${b.pullRequestsOpened} | ${b.pullRequestsMerged} | ${b.reviewsGiven} | ${b.issuesOpened} | ${b.commitContributions} | ${b.reviewThreadsReceived} |`);
  }
  lines.push("");

  {
    const shipped: ShippedMatrix = args.shipped ?? emptyShippedMatrix();
    lines.push("## What you shipped");
    lines.push("");
    lines.push(
      "_Number of pull requests merged per repository and month (by merged date); open and closed-unmerged PRs are excluded._",
    );
    lines.push("");
    if (shipped.grandTotal === 0 || shipped.months.length === 0) {
      lines.push("_No pull requests were merged in this period._");
      lines.push("");
    } else {
      lines.push(`| Repository | ${shipped.months.join(" | ")} |`);
      lines.push(`| --- | ${shipped.months.map(() => "---:").join(" | ")} |`);
      for (const row of shipped.rows) {
        lines.push(`| \`${row.repository}\` | ${row.counts.join(" | ")} |`);
      }
      lines.push(`| **Total** | ${shipped.totals.map((n) => `**${n}**`).join(" | ")} |`);
      lines.push("");
    }
  }

  lines.push(...timeToMergeChartLines(m, args.chartFormat ?? "mermaid"));

  lines.push("## Strengths");
  lines.push("");
  lines.push(...findingList(findings.strengths, evidenceById));

  lines.push("## Patterns to watch");
  lines.push("");
  lines.push("_Reviewer feedback themes describe what reviewers raised — not proven repeated errors._");
  lines.push("");
  lines.push(...findingList(findings.patternsToWatch, evidenceById));

  lines.push("## Opportunities");
  lines.push("");
  lines.push(...findingList(findings.opportunities, evidenceById));

  lines.push("## Risks & crutches");
  lines.push("");
  lines.push(...findingList(findings.risksAndCrutches, evidenceById));

  if (m.feedbackThemes.length) {
    lines.push("## Recurring reviewer feedback themes");
    lines.push("");
    for (const t of m.feedbackThemes) {
      lines.push(`- **${t.theme}** — ${t.count} mentions. _“${t.example.slice(0, 200)}”_`);
    }
    lines.push("");
  }

  lines.push("## Coverage, limits & privacy");
  lines.push("");
  lines.push(`- PR details fetched: ${m.coverage.prDetailsFetched} of ${m.coverage.prContributionsReported} reported.`);
  lines.push(`- Reviews fetched: ${m.coverage.reviewsFetched} of ${m.coverage.reviewContributionsReported} reported contributions (GitHub returns only the most recently submitted review per PR in this connection).`);
  lines.push(`- Commit messages fetched: ${m.coverage.commitDetailsFetched} of ${m.coverage.commitContributionsReported} reported (default branch, username-linked authorship only).`);
  if (m.coverage.truncated) lines.push("- ⚠️ Detail collection hit a safety cap and is truncated; percentages use the fetched sample.");
  lines.push("- GitHub contribution counts exclude some commits (unlinked email, non-default branches, forks) and may show restricted counts for private repos this token can't access.");
  lines.push("- Time-to-merge and size stats are descriptive, not performance scores. CI status is a current snapshot on GitHub and is not used as a historical failure rate.");
  lines.push("- The AI step receives aggregate metrics and redacted, bounded evidence samples — no source diffs, and no private free text unless `--allow-private-text` is set. Your GitHub token is never sent to the model provider.");
  for (const w of m.warnings) lines.push(`- ⚠️ ${w}`);
  lines.push("");
  lines.push("---");
  lines.push("");
  lines.push(`Generated by [gh-year-review](https://github.com/) · ${when}`);
  lines.push("");
  return lines.join("\n");
}

export function toReportJson(args: {
  activity: CollectedActivity;
  metrics: YearMetrics;
  evidence: EvidenceItem[];
  findings: Findings;
  year: number;
  model: string | null;
  aiUsed: boolean;
  shipped?: ShippedMatrix;
  chartFormat?: ChartFormat;
}): Record<string, unknown> {
  return {
    year: args.year,
    profile: args.activity.profile,
    coverage: args.activity.coverage,
    warnings: args.activity.warnings,
    metrics: args.metrics,
    findings: args.findings,
    evidence: args.evidence,
    aiUsed: args.aiUsed,
    model: args.model,
    shipped: args.shipped ?? emptyShippedMatrix(),
    chartFormat: args.chartFormat ?? "mermaid",
    generatedAt: new Date().toISOString(),
  };
}
