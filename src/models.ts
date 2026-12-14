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

// ---------- Shipped matrix (merged PRs by month x repository) ----------

/** One repository row: counts[i] is merged PRs in months[i]. */
export interface ShippedMatrixRow {
  repository: string; // nameWithOwner (local report only)
  isPrivate: boolean;
  counts: number[];
  total: number;
}

/** Deterministic merged-PR counts. Always built locally; never sent to the LLM. */
export interface ShippedMatrix {
  months: string[]; // YYYY-MM, ascending, only months with >=1 merged PR
  rows: ShippedMatrixRow[]; // sorted by total desc, then repository asc
  totals: number[]; // per-month totals, aligned with months
  grandTotal: number;
}

export function emptyShippedMatrix(): ShippedMatrix {
  return { months: [], rows: [], totals: [], grandTotal: 0 };
}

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
