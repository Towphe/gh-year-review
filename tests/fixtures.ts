import type { CollectedActivity } from "../src/models.js";

export function fakeActivity(overrides: Partial<CollectedActivity> = {}): CollectedActivity {
  const base: CollectedActivity = {
    profile: { login: "dev", name: "Dev", url: "https://github.com/dev", createdAt: "2020-01-01T00:00:00Z" },
    summary: {
      from: "2026-01-01T00:00:00.000Z",
      to: "2026-12-31T00:00:00.000Z",
      totalCommitContributions: 120,
      totalIssueContributions: 4,
      totalPullRequestContributions: 12,
      totalPullRequestReviewContributions: 20,
      totalRepositoriesWithContributedCommits: 2,
      totalRepositoriesWithContributedPullRequests: 2,
      totalRepositoriesWithContributedPullRequestReviews: 3,
      totalRepositoriesWithContributedIssues: 1,
      restrictedContributionsCount: 0,
      hasAnyRestrictedContributions: false,
      calendarDays: [
        { date: "2026-01-01", contributionCount: 3 },
        { date: "2026-01-02", contributionCount: 1 },
        { date: "2026-01-04", contributionCount: 2 },
      ],
      totalCalendarContributions: 6,
      commitRepos: [
        { nameWithOwner: "dev/alpha", url: "https://github.com/dev/alpha", isPrivate: false, language: "TypeScript" },
        { nameWithOwner: "dev/secret", url: "https://github.com/dev/secret", isPrivate: true, language: "TypeScript" },
      ],
      dailyCommitRepos: [
        {
          nameWithOwner: "dev/alpha",
          days: [
            { occurredAt: "2026-02-01T00:00:00Z", commitCount: 5 },
            { occurredAt: "2026-08-01T00:00:00Z", commitCount: 7 },
          ],
        },
      ],
    },
    pullRequests: [
      {
        id: "PR1", number: 1, title: "Small fix", url: "https://example.com/pr/1", state: "CLOSED", merged: true,
        createdAt: "2026-01-01T00:00:00Z", closedAt: "2026-01-02T00:00:00Z", mergedAt: "2026-01-02T00:00:00Z",
        additions: 20, deletions: 10, changedFiles: 2, isPrivate: false, repository: "dev/alpha", language: "TypeScript",
        labels: [], reviewsReceived: [{ authorLogin: "rev1", state: "APPROVED", submittedAt: "2026-01-01T12:00:00Z" }],
        reviewThreadsReceived: [
          { path: "src/a.ts", isResolved: true, isOutdated: false, comments: [{ authorLogin: "rev1", bodyText: "Please add a test for this edge case", createdAt: "2026-01-01T10:00:00Z" }] },
        ],
        commentCount: 1,
      },
      {
        id: "PR2", number: 2, title: "Huge refactor", url: "https://example.com/pr/2", state: "OPEN", merged: false,
        createdAt: "2026-02-01T00:00:00Z", closedAt: null, mergedAt: null,
        additions: 900, deletions: 400, changedFiles: 40, isPrivate: true, repository: "dev/secret", language: "TypeScript",
        labels: [], reviewsReceived: [{ authorLogin: "rev2", state: "CHANGES_REQUESTED", submittedAt: "2026-02-02T00:00:00Z" }],
        reviewThreadsReceived: [
          { path: "src/b.ts", isResolved: false, isOutdated: false, comments: [{ authorLogin: "rev2", bodyText: "This is too big, please split it. Also missing test coverage.", createdAt: "2026-02-02T00:00:00Z" }] },
        ],
        commentCount: 3,
      },
    ],
    reviewsGiven: [
      {
        id: "R1", occurredAt: "2026-03-01T00:00:00Z", state: "APPROVED", bodySnippet: "LGTM",
        pullRequestTitle: "Other PR", pullRequestUrl: "https://example.com/pr/9", pullRequestNumber: 9,
        additions: 10, deletions: 2, changedFiles: 1, isPrivate: false, repository: "dev/alpha", language: "TypeScript",
      },
      {
        id: "R2", occurredAt: "2026-09-01T00:00:00Z", state: "COMMENTED", bodySnippet: "",
        pullRequestTitle: "Other PR 2", pullRequestUrl: "https://example.com/pr/10", pullRequestNumber: 10,
        additions: 10, deletions: 2, changedFiles: 1, isPrivate: false, repository: "org/beta", language: "Go",
      },
    ],
    issues: [
      { id: "I1", title: "Bug", url: "https://example.com/i/1", state: "OPEN", createdAt: "2026-04-01T00:00:00Z", closedAt: null, isPrivate: false, repository: "dev/alpha" },
    ],
    commits: [
      { sha: "aaa111", messageHeadline: "feat: add thing", date: "2026-01-01T00:00:00Z", repository: "dev/alpha", isPrivate: false, url: "https://example.com/c/aaa111" },
      { sha: "bbb222", messageHeadline: "wip stuff", date: "2026-01-02T00:00:00Z", repository: "dev/alpha", isPrivate: false, url: "https://example.com/c/bbb222" },
      { sha: "ccc333", messageHeadline: "fix: broken test", date: "2026-01-03T00:00:00Z", repository: "dev/alpha", isPrivate: false, url: "https://example.com/c/ccc333" },
    ],
    warnings: [],
    coverage: {
      prContributionsReported: 12,
      prDetailsFetched: 2,
      reviewContributionsReported: 20,
      reviewsFetched: 2,
      commitContributionsReported: 120,
      commitDetailsFetched: 3,
      truncated: false,
    },
  };
  return { ...base, ...overrides };
}
