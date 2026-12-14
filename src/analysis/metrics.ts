import type { CollectedActivity } from "../models.js";

export interface MonthlyBucket {
  month: string; // YYYY-MM
  pullRequestsOpened: number;
  pullRequestsMerged: number;
  reviewsGiven: number;
  issuesOpened: number;
  commitContributions: number;
  reviewThreadsReceived: number;
}

export interface RepoStat {
  repository: string;
  pullRequests: number;
  merged: number;
  reviewsGiven: number;
  commits: number; // detailed messages fetched (may undercount)
  language: string | null;
  isPrivate: boolean;
}

export interface YearMetrics {
  totals: {
    commitsReported: number;
    commitMessagesFetched: number;
    pullRequestsOpened: number;
    pullRequestsMerged: number;
    pullRequestsClosedUnmerged: number;
    pullRequestsStillOpen: number;
    mergeRate: number | null;
    issuesOpened: number;
    reviewContributionsReported: number;
    reviewsFetched: number;
    uniquePrsReviewed: number;
    repositoriesTouched: number;
    activeDays: number;
    totalCalendarContributions: number;
    longestActiveStreakDays: number;
  };
  pullRequestSize: {
    medianLines: number | null;
    p90Lines: number | null;
    small: number;
    medium: number;
    large: number;
    xl: number;
    largeOrXlShare: number | null;
  };
  timeToMerge: {
    sample: number;
    medianHours: number | null;
    p90Hours: number | null;
    buckets: TimeToMergeBucket[];
  };
  feedbackReceived: {
    totalReviewsReceived: number;
    changesRequested: number;
    approvals: number;
    reviewThreads: number;
    unresolvedThreads: number;
    outdatedThreads: number;
    distinctReviewers: number;
    commentsTotal: number;
    threadsPerPr: number | null;
  };
  reviewStyle: {
    approvalsGiven: number;
    changesRequestedGiven: number;
    commentedGiven: number;
    bodylessShare: number | null;
  };
  commitHygiene: {
    sampled: number;
    conventionalShare: number | null;
    fixMentionShare: number | null;
    wipShare: number | null;
    revertShare: number | null;
    mergeCommitShare: number | null;
  };
  monthly: MonthlyBucket[];
  halves: {
    first: { pullRequestsMerged: number; reviewsGiven: number; commitContributions: number };
    second: { pullRequestsMerged: number; reviewsGiven: number; commitContributions: number };
  };
  topRepositories: RepoStat[];
  languages: { language: string; pullRequests: number; reviewsGiven: number }[];
  /** Keyword themes in feedback received — reviewer comments, not proven errors. */
  feedbackThemes: { theme: string; count: number; example: string; exampleIsPrivate: boolean }[];
  coverage: CollectedActivity["coverage"];
  warnings: string[];
}

/** One fixed time-to-merge distribution bucket (elapsed hours). */
export interface TimeToMergeBucket {
  label: string; // human-readable, e.g. "1–<3d"
  mermaidLabel: string; // parser-safe axis label, e.g. "1-3d"
  count: number;
}

const TIME_TO_MERGE_BUCKET_DEFS: { label: string; mermaidLabel: string; maxHours: number | null }[] = [
  { label: "<1h", mermaidLabel: "Under 1h", maxHours: 1 },
  { label: "1–<4h", mermaidLabel: "1-4h", maxHours: 4 },
  { label: "4–<24h", mermaidLabel: "4-24h", maxHours: 24 },
  { label: "1–<3d", mermaidLabel: "1-3d", maxHours: 72 },
  { label: "3–<7d", mermaidLabel: "3-7d", maxHours: 168 },
  { label: "7–<15d", mermaidLabel: "7-15d", maxHours: 360 },
  { label: "15–<30d", mermaidLabel: "15-30d", maxHours: 720 },
  { label: "≥30d", mermaidLabel: "30d+", maxHours: null },
];

export function bucketTimeToMerge(mergeHours: number[]): TimeToMergeBucket[] {
  const buckets: TimeToMergeBucket[] = TIME_TO_MERGE_BUCKET_DEFS.map((d) => ({
    label: d.label,
    mermaidLabel: d.mermaidLabel,
    count: 0,
  }));
  for (const h of mergeHours) {
    const idx = TIME_TO_MERGE_BUCKET_DEFS.findIndex((d) => d.maxHours === null || h < d.maxHours);
    buckets[idx === -1 ? buckets.length - 1 : idx].count++;
  }
  return buckets;
}

const FEEDBACK_THEMES: { theme: string; patterns: RegExp[] }[] = [
  { theme: "tests", patterns: [/\btest(s|ing)?\b/, /\bcoverage\b/, /\bassert/] },
  { theme: "error handling", patterns: [/\berror\b/, /\bexception\b/, /\bnull\b/, /\bundefined\b/, /\bthrow\b/] },
  { theme: "naming / clarity", patterns: [/\bname\b/, /\brename\b/, /\bconfusing\b/, /\bunclear\b/, /\bmagic\b/] },
  { theme: "documentation", patterns: [/\bdoc(s|umentation)?\b/, /\bcomment\b/, /\breadme\b/] },
  { theme: "performance", patterns: [/\bperformance\b/, /\bperf\b/, /\boptimi[sz]/, /\bO\(n\)/, /\bexpensive\b/] },
  { theme: "security", patterns: [/\bsecur/, /\bsecret/, /\btoken\b/, /\binjection\b/, /\bpermission/] },
  { theme: "style / formatting", patterns: [/\blint\b/, /\bformat/, /\bstyle\b/, /\bprettier\b/] },
  { theme: "API / interface design", patterns: [/\bapi\b/, /\binterface\b/, /\bsignature\b/, /\bparameter\b/, /\bdeprecat/] },
  { theme: "scope of change", patterns: [/\bsplit\b/, /\btoo (big|large)\b/, /\bunrelated\b/, /\bscope\b/] },
  { theme: "edge cases", patterns: [/\bedge case\b/, /\bwhat if\b/, /\bempty\b/, /\bboundary\b/] },
];

function monthKey(iso: string): string {
  return iso.slice(0, 7);
}

function percentile(sortedAsc: number[], p: number): number | null {
  if (sortedAsc.length === 0) return null;
  const idx = Math.min(sortedAsc.length - 1, Math.ceil((p / 100) * sortedAsc.length) - 1);
  return sortedAsc[Math.max(0, idx)];
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function share(part: number, total: number): number | null {
  return total > 0 ? part / total : null;
}

function longestStreak(days: { date: string; contributionCount: number }[]): number {
  const active = days
    .filter((d) => d.contributionCount > 0)
    .map((d) => d.date)
    .sort();
  let best = 0;
  let cur = 0;
  let prev: Date | null = null;
  for (const d of active) {
    const date = new Date(`${d}T00:00:00Z`);
    if (prev) {
      const diffDays = (date.getTime() - prev.getTime()) / 86_400_000;
      cur = diffDays === 1 ? cur + 1 : 1;
    } else {
      cur = 1;
    }
    best = Math.max(best, cur);
    prev = date;
  }
  return best;
}

export function computeMetrics(input: CollectedActivity): YearMetrics {
  const { summary, pullRequests, reviewsGiven, issues, commits } = input;

  const merged = pullRequests.filter((p) => p.merged);
  const closedUnmerged = pullRequests.filter((p) => !p.merged && p.state === "CLOSED");
  const stillOpen = pullRequests.filter((p) => !p.merged && p.state === "OPEN");

  const lines = pullRequests.map((p) => p.additions + p.deletions).sort((a, b) => a - b);
  const sizeOf = (p: (typeof pullRequests)[number]) => p.additions + p.deletions;
  const largeOrXl = pullRequests.filter((p) => sizeOf(p) >= 500).length;

  const mergeHours = merged
    .filter((p) => p.mergedAt)
    .map((p) => (new Date(p.mergedAt!).getTime() - new Date(p.createdAt).getTime()) / 3_600_000)
    .filter((h) => h >= 0)
    .sort((a, b) => a - b);

  // Feedback received
  const allReviewsReceived = pullRequests.flatMap((p) => p.reviewsReceived);
  const allThreads = pullRequests.flatMap((p) => p.reviewThreadsReceived);
  const threadComments = allThreads.flatMap((t) => t.comments);

  // Feedback themes (on comment text received). Privacy-aware: prefer a
  // public example comment; only fall back to a private one (flagged via
  // exampleIsPrivate) when no public match exists.
  const commentsWithPrivacy = pullRequests.flatMap((p) =>
    p.reviewThreadsReceived.flatMap((t) => t.comments.map((c) => ({ ...c, isPrivate: p.isPrivate }))),
  );
  const feedbackThemes: YearMetrics["feedbackThemes"] = [];
  for (const { theme, patterns } of FEEDBACK_THEMES) {
    let count = 0;
    let example = "";
    let exampleIsPrivate = true;
    for (const c of commentsWithPrivacy) {
      if (patterns.some((re) => re.test(c.bodyText))) {
        count++;
        if (!example) {
          example = c.bodyText.slice(0, 220);
          exampleIsPrivate = c.isPrivate;
        } else if (exampleIsPrivate && !c.isPrivate) {
          // Upgrade to a public example when one appears.
          example = c.bodyText.slice(0, 220);
          exampleIsPrivate = false;
        }
      }
    }
    if (count >= 2) feedbackThemes.push({ theme, count, example, exampleIsPrivate });
  }
  feedbackThemes.sort((a, b) => b.count - a.count);

  // Commit hygiene (on fetched messages only)
  const sampled = commits.length;
  const conventional = commits.filter((c) => /^[a-z]+(\([^)]*\))?!?:\s/.test(c.messageHeadline)).length;
  const fixMentions = commits.filter((c) => /\bfix\b|hotfix|bugfix/i.test(c.messageHeadline)).length;
  const wip = commits.filter((c) => /\bwip\b|work in progress|tmp\b|temp\b|asdf|foo\b/i.test(c.messageHeadline)).length;
  const revert = commits.filter((c) => /^revert\b/i.test(c.messageHeadline)).length;
  const mergeCommits = commits.filter((c) => /^merge\b/i.test(c.messageHeadline)).length;

  // Monthly buckets
  const monthlyMap = new Map<string, MonthlyBucket>();
  const bucket = (month: string): MonthlyBucket => {
    let b = monthlyMap.get(month);
    if (!b) {
      b = {
        month,
        pullRequestsOpened: 0,
        pullRequestsMerged: 0,
        reviewsGiven: 0,
        issuesOpened: 0,
        commitContributions: 0,
        reviewThreadsReceived: 0,
      };
      monthlyMap.set(month, b);
    }
    return b;
  };
  for (const p of pullRequests) {
    bucket(monthKey(p.createdAt)).pullRequestsOpened++;
    if (p.mergedAt) bucket(monthKey(p.mergedAt)).pullRequestsMerged++;
    bucket(monthKey(p.createdAt)).reviewThreadsReceived += p.reviewThreadsReceived.length;
  }
  for (const r of reviewsGiven) bucket(monthKey(r.occurredAt)).reviewsGiven++;
  for (const i of issues) bucket(monthKey(i.createdAt)).issuesOpened++;
  for (const repo of summary.dailyCommitRepos) {
    for (const d of repo.days) bucket(monthKey(d.occurredAt)).commitContributions += d.commitCount;
  }
  const monthly = [...monthlyMap.values()].sort((a, b) => a.month.localeCompare(b.month));

  // Halves (by month index within the year span)
  const fromDate = new Date(summary.from);
  const midTime = fromDate.getTime() + (new Date(summary.to).getTime() - fromDate.getTime()) / 2;
  const half = (iso: string) => (new Date(iso).getTime() < midTime ? "first" : "second") as "first" | "second";
  const halves: YearMetrics["halves"] = {
    first: { pullRequestsMerged: 0, reviewsGiven: 0, commitContributions: 0 },
    second: { pullRequestsMerged: 0, reviewsGiven: 0, commitContributions: 0 },
  };
  for (const p of merged) if (p.mergedAt) halves[half(p.mergedAt)].pullRequestsMerged++;
  for (const r of reviewsGiven) halves[half(r.occurredAt)].reviewsGiven++;
  for (const repo of summary.dailyCommitRepos)
    for (const d of repo.days) halves[half(d.occurredAt)].commitContributions += d.commitCount;

  // Repos & languages
  const repoMap = new Map<string, RepoStat>();
  const repoStat = (name: string, language: string | null, isPrivate: boolean): RepoStat => {
    let s = repoMap.get(name);
    if (!s) {
      s = { repository: name, pullRequests: 0, merged: 0, reviewsGiven: 0, commits: 0, language, isPrivate };
      repoMap.set(name, s);
    }
    return s;
  };
  for (const p of pullRequests) {
    const s = repoStat(p.repository, p.language, p.isPrivate);
    s.pullRequests++;
    if (p.merged) s.merged++;
  }
  for (const r of reviewsGiven) repoStat(r.repository, r.language, r.isPrivate).reviewsGiven++;
  for (const c of commits) {
    const known = summary.commitRepos.find((r) => r.nameWithOwner === c.repository);
    repoStat(c.repository, known?.language ?? null, c.isPrivate).commits++;
  }
  const topRepositories = [...repoMap.values()]
    .sort((a, b) => b.pullRequests + b.reviewsGiven + b.commits - (a.pullRequests + a.reviewsGiven + a.commits))
    .slice(0, 10);

  const langMap = new Map<string, { language: string; pullRequests: number; reviewsGiven: number }>();
  const bumpLang = (lang: string | null, kind: "pullRequests" | "reviewsGiven") => {
    if (!lang) return;
    const e = langMap.get(lang) ?? { language: lang, pullRequests: 0, reviewsGiven: 0 };
    e[kind]++;
    langMap.set(lang, e);
  };
  for (const p of pullRequests) bumpLang(p.language, "pullRequests");
  for (const r of reviewsGiven) bumpLang(r.language, "reviewsGiven");

  const uniquePrsReviewed = new Set(reviewsGiven.map((r) => r.pullRequestUrl)).size;

  return {
    totals: {
      commitsReported: summary.totalCommitContributions,
      commitMessagesFetched: commits.length,
      pullRequestsOpened: pullRequests.length,
      pullRequestsMerged: merged.length,
      pullRequestsClosedUnmerged: closedUnmerged.length,
      pullRequestsStillOpen: stillOpen.length,
      mergeRate: share(merged.length, merged.length + closedUnmerged.length),
      issuesOpened: issues.length,
      reviewContributionsReported: summary.totalPullRequestReviewContributions,
      reviewsFetched: reviewsGiven.length,
      uniquePrsReviewed,
      repositoriesTouched: summary.totalRepositoriesWithContributedPullRequests,
      activeDays: summary.calendarDays.filter((d) => d.contributionCount > 0).length,
      totalCalendarContributions: summary.totalCalendarContributions,
      longestActiveStreakDays: longestStreak(summary.calendarDays),
    },
    pullRequestSize: {
      medianLines: median(lines),
      p90Lines: percentile(lines, 90),
      small: pullRequests.filter((p) => sizeOf(p) < 100).length,
      medium: pullRequests.filter((p) => sizeOf(p) >= 100 && sizeOf(p) < 500).length,
      large: pullRequests.filter((p) => sizeOf(p) >= 500 && sizeOf(p) < 1000).length,
      xl: pullRequests.filter((p) => sizeOf(p) >= 1000).length,
      largeOrXlShare: share(largeOrXl, pullRequests.length),
    },
    timeToMerge: {
      sample: mergeHours.length,
      medianHours: median(mergeHours),
      p90Hours: percentile(mergeHours, 90),
      buckets: bucketTimeToMerge(mergeHours),
    },
    feedbackReceived: {
      // Connection totals where the collector captured them (nested caps mean
      // fetched-node counts can be lower); state/thread breakdowns below
      // remain fetched-node based and are lower bounds when truncated.
      totalReviewsReceived: pullRequests.reduce(
        (s, p) => s + (p.reviewsReceivedTotal ?? p.reviewsReceived.length),
        0,
      ),
      changesRequested: allReviewsReceived.filter((r) => r.state === "CHANGES_REQUESTED").length,
      approvals: allReviewsReceived.filter((r) => r.state === "APPROVED").length,
      reviewThreads: pullRequests.reduce(
        (s, p) => s + (p.reviewThreadsReceivedTotal ?? p.reviewThreadsReceived.length),
        0,
      ),
      unresolvedThreads: allThreads.filter((t) => !t.isResolved && !t.isOutdated).length,
      outdatedThreads: allThreads.filter((t) => t.isOutdated).length,
      distinctReviewers: new Set(
        allReviewsReceived.map((r) => r.authorLogin).filter(Boolean),
      ).size,
      commentsTotal: threadComments.length,
      threadsPerPr: share(
        pullRequests.reduce((s, p) => s + (p.reviewThreadsReceivedTotal ?? p.reviewThreadsReceived.length), 0),
        pullRequests.length,
      ),
    },
    reviewStyle: {
      approvalsGiven: reviewsGiven.filter((r) => r.state === "APPROVED").length,
      changesRequestedGiven: reviewsGiven.filter((r) => r.state === "CHANGES_REQUESTED").length,
      commentedGiven: reviewsGiven.filter((r) => r.state === "COMMENTED").length,
      bodylessShare: share(
        reviewsGiven.filter((r) => !r.bodySnippet).length,
        reviewsGiven.length,
      ),
    },
    commitHygiene: {
      sampled: sampled,
      conventionalShare: share(conventional, sampled),
      fixMentionShare: share(fixMentions, sampled),
      wipShare: share(wip, sampled),
      revertShare: share(revert, sampled),
      mergeCommitShare: share(mergeCommits, sampled),
    },
    monthly,
    halves,
    topRepositories,
    languages: [...langMap.values()].sort((a, b) => b.pullRequests + b.reviewsGiven - (a.pullRequests + a.reviewsGiven)),
    feedbackThemes,
    coverage: input.coverage,
    warnings: input.warnings,
  };
}
