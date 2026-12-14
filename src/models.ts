import { z } from "zod";

// ---------- GitHub activity (normalized) ----------

export interface ViewerProfile {
  login: string;
  name: string | null;
  url: string;
  createdAt: string;
  avatarUrl?: string;
}

export interface ContributionSummary {
  from: string;
  to: string;
  totalCommitContributions: number;
  totalIssueContributions: number;
  totalPullRequestContributions: number;
  totalPullRequestReviewContributions: number;
  totalRepositoriesWithContributedCommits: number;
  totalRepositoriesWithContributedPullRequests: number;
  totalRepositoriesWithContributedPullRequestReviews: number;
  totalRepositoriesWithContributedIssues: number;
  restrictedContributionsCount: number;
  hasAnyRestrictedContributions: boolean;
  calendarDays: { date: string; contributionCount: number }[];
  totalCalendarContributions: number;
  commitRepos: { nameWithOwner: string; url: string; isPrivate: boolean; language: string | null }[];
  // daily per-repo commit counts, for trend bucketing
  dailyCommitRepos: { nameWithOwner: string; days: { occurredAt: string; commitCount: number }[] }[];
}

export interface ReviewReceived {
  authorLogin: string | null;
  state: string; // APPROVED, CHANGES_REQUESTED, COMMENTED, DISMISSED, PENDING
  submittedAt: string | null;
}

export interface ReviewThreadReceived {
  path: string | null;
  isResolved: boolean;
  isOutdated: boolean;
  comments: { authorLogin: string | null; bodyText: string; createdAt: string }[];
}

export interface PullRequestActivity {
  id: string;
  number: number;
  title: string;
  url: string;
  state: string; // OPEN | CLOSED | MERGED (GraphQL `state` is OPEN/CLOSED; `merged` is authoritative)
  merged: boolean;
  createdAt: string;
  closedAt: string | null;
  mergedAt: string | null;
  additions: number;
  deletions: number;
  changedFiles: number;
  isPrivate: boolean;
  repository: string; // nameWithOwner
  language: string | null;
  labels: string[];
  reviewsReceived: ReviewReceived[];
  reviewThreadsReceived: ReviewThreadReceived[];
  commentCount: number;
  /** Connection totals when they exceed fetched nodes (nested caps). Optional for fixtures/back-compat. */
  reviewsReceivedTotal?: number;
  reviewThreadsReceivedTotal?: number;
}

export interface ReviewGiven {
  id: string;
  occurredAt: string;
  state: string | null; // APPROVED, CHANGES_REQUESTED, COMMENTED...
  bodySnippet: string;
  pullRequestTitle: string;
  pullRequestUrl: string;
  pullRequestNumber: number;
  additions: number;
  deletions: number;
  changedFiles: number;
  isPrivate: boolean;
  repository: string;
  language: string | null;
}

export interface IssueActivity {
  id: string;
  title: string;
  url: string;
  state: string;
  createdAt: string;
  closedAt: string | null;
  isPrivate: boolean;
  repository: string;
}

export interface CommitActivity {
  sha: string;
  messageHeadline: string;
  date: string;
  repository: string;
  isPrivate: boolean;
  url: string;
}

export interface CollectedActivity {
  profile: ViewerProfile;
  summary: ContributionSummary;
  pullRequests: PullRequestActivity[];
  reviewsGiven: ReviewGiven[];
  issues: IssueActivity[];
  commits: CommitActivity[];
  /** Human-readable caveats: truncated pagination, restricted repos, partial failures. */
  warnings: string[];
  coverage: {
    prContributionsReported: number;
    prDetailsFetched: number;
    reviewContributionsReported: number;
    reviewsFetched: number;
    commitContributionsReported: number;
    commitDetailsFetched: number;
    /** true when a detail fetch was capped / truncated */
    truncated: boolean;
  };
}

// ---------- Shipped timeline (--verbose) ----------

/** A merged PR, projected for the shipped timeline. */
export interface ShippedPr {
  /** GraphQL node id — the stable local reference the model never sees. */
  id: string;
  number: number;
  title: string;
  url: string;
  mergedAt: string;
  lines: number;
  changedFiles: number;
  isPrivate: boolean;
}

/** Merged PRs for one repository in one merge month. Month/repo are always local facts. */
export interface ShippedGroup {
  month: string; // YYYY-MM of mergedAt
  repository: string; // real nameWithOwner (local only)
  isPrivate: boolean;
  prs: ShippedPr[];
}

export interface ShippedEntry {
  month: string;
  repository: string;
  isPrivate: boolean;
  description: string;
  /** Node ids of the PRs this entry summarizes. */
  prIds: string[];
  source: "ai" | "deterministic";
}

export interface ShippedTimeline {
  entries: ShippedEntry[];
  /**
   * Why some/all groups used deterministic summaries despite AI being
   * configured (private exclusion, thin data, oversized input, provider or
   * validation failure). Surfaced in the report's coverage section.
   */
  diagnostics?: {
    aiAttempted: boolean;
    reasons: string[];
  };
}

/** What the model is allowed to see for one group: aliases + refs, no URLs/node ids. */
export interface ShippedModelGroup {
  month: string;
  repository: string; // alias (repo-N)
  prs: { ref: string; number: number; title: string; lines: number; changedFiles: number; mergedAt: string }[];
}

export const ShippedSummaryEntrySchema = z.object({
  month: z.string(),
  repository: z.string(),
  description: z.string().min(1).max(600),
  // Aligned with the prompt budget in buildModelGroups (≤300 eligible PRs):
  // a single theme entry may legitimately cover a whole large group.
  prIds: z.array(z.string()).min(1).max(300),
});
export type ShippedSummaryEntry = z.infer<typeof ShippedSummaryEntrySchema>;

export const ShippedSummarySchema = z.object({
  entries: z.array(ShippedSummaryEntrySchema).max(200).default([]),
});
export type ShippedSummary = z.infer<typeof ShippedSummarySchema>;

// ---------- Findings (LLM output, Zod-validated) ----------

export const ConfidenceSchema = z.enum(["strong", "emerging", "insufficient"]);
export type Confidence = z.infer<typeof ConfidenceSchema>;

export const FindingSchema = z.object({
  title: z.string().min(1).max(200),
  detail: z.string().min(1).max(1200),
  evidenceIds: z.array(z.string()).max(10).default([]),
  confidence: ConfidenceSchema.default("emerging"),
  suggestedAction: z.string().max(600).default(""),
  metric: z.string().max(300).optional(),
});
export type Finding = z.infer<typeof FindingSchema>;

export const FindingsSchema = z.object({
  summary: z.string().max(2000).default(""),
  strengths: z.array(FindingSchema).max(3).default([]),
  patternsToWatch: z.array(FindingSchema).max(3).default([]),
  opportunities: z.array(FindingSchema).max(3).default([]),
  risksAndCrutches: z.array(FindingSchema).max(3).default([]),
});
export type Findings = z.infer<typeof FindingsSchema>;

// ---------- Evidence ----------

export type EvidenceKind =
  | "pull-request"
  | "review-given"
  | "issue"
  | "commit"
  | "feedback-theme"
  | "metric";

export interface EvidenceItem {
  id: string;
  kind: EvidenceKind;
  title: string;
  url?: string;
  snippet?: string;
  isPrivate: boolean;
  meta: Record<string, unknown>;
}
