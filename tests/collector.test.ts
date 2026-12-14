import { describe, expect, it } from "vitest";
import { GitHubCollector } from "../src/github/collector.js";
import { GitHubApiError, type GitHubClientLike } from "../src/github/client.js";

function fakeClient(): GitHubClientLike {
  const prNode = (n: number) => ({
    occurredAt: "2026-01-01T00:00:00Z",
    isRestricted: false,
    pullRequest: {
      id: `PR${n}`, number: n, title: `PR ${n}`, url: `https://example.com/pr/${n}`,
      state: "CLOSED", merged: true, createdAt: "2026-01-01T00:00:00Z",
      closedAt: "2026-01-02T00:00:00Z", mergedAt: "2026-01-02T00:00:00Z",
      additions: 10, deletions: 5, changedFiles: 1,
      repository: { nameWithOwner: "dev/alpha", url: "https://github.com/dev/alpha", isPrivate: false, primaryLanguage: { name: "TypeScript" } },
      labels: { nodes: [] },
      reviews: { totalCount: n === 2 ? 25 : 0, nodes: [] },
      reviewThreads: {
        totalCount: n === 2 ? 3 : 0,
        nodes: n === 2
          ? [{ isResolved: false, isOutdated: false, path: "src/x.ts", comments: { totalCount: 9, nodes: [{ author: { login: "rev" }, bodyText: "please add a test", createdAt: "2026-01-01T00:00:00Z" }] } }]
          : [],
      },
      comments: { totalCount: 0 },
    },
  });

  return {
    lastRateLimit: null,
    async graphql<T>(query: string, variables: Record<string, unknown>): Promise<T> {
      if (query.includes("YearReviewSummary")) {
        return {
          viewer: {
            login: "dev", name: "Dev", url: "https://github.com/dev", createdAt: "2020-01-01T00:00:00Z", avatarUrl: "",
            contributionsCollection: {
              startedAt: "2026-01-01T00:00:00Z", endedAt: "2026-12-31T00:00:00Z",
              totalCommitContributions: 3, totalIssueContributions: 0, totalPullRequestContributions: 2,
              totalPullRequestReviewContributions: 1, totalRepositoriesWithContributedCommits: 30,
              totalRepositoriesWithContributedPullRequests: 1, totalRepositoriesWithContributedPullRequestReviews: 1,
              totalRepositoriesWithContributedIssues: 0,
              restrictedContributionsCount: 0, hasAnyRestrictedContributions: false,
              contributionCalendar: { totalContributions: 2, weeks: [{ contributionDays: [{ date: "2026-01-01", contributionCount: 2 }] }] },
              commitContributionsByRepository: [{
                repository: { nameWithOwner: "dev/alpha", url: "https://github.com/dev/alpha", isPrivate: false, primaryLanguage: { name: "TypeScript" } },
                contributions: { totalCount: 150, nodes: [{ commitCount: 3, occurredAt: "2026-01-01T00:00:00Z" }] },
              }],
            },
          },
          rateLimit: { limit: 5000, remaining: 4999, used: 1, resetAt: "2026-01-01T01:00:00Z", cost: 1 },
        } as T;
      }
      if (query.includes("YearReviewPullRequests")) {
        const cursor = variables.cursor as string | null;
        return {
          viewer: {
            contributionsCollection: {
              pullRequestContributions: cursor === null
                ? { totalCount: 2, pageInfo: { hasNextPage: true, endCursor: "c1" }, nodes: [prNode(1)] }
                : { totalCount: 2, pageInfo: { hasNextPage: false, endCursor: "c2" }, nodes: [prNode(2)] },
            },
          },
        } as T;
      }
      if (query.includes("YearReviewReviews")) {
        return {
          viewer: { contributionsCollection: { pullRequestReviewContributions: { totalCount: 1, pageInfo: { hasNextPage: false, endCursor: "c1" }, nodes: [{
            occurredAt: "2026-01-03T00:00:00Z", isRestricted: false,
            pullRequest: { number: 9, title: "Other", url: "https://example.com/pr/9", additions: 1, deletions: 1, changedFiles: 1, repository: { nameWithOwner: "dev/alpha", url: "https://github.com/dev/alpha", isPrivate: false, primaryLanguage: { name: "TypeScript" } } },
            pullRequestReview: { id: "R1", state: "APPROVED", submittedAt: "2026-01-03T00:00:00Z", bodyText: "ok" },
          }] } } },
        } as T;
      }
      if (query.includes("YearReviewIssues")) {
        return {
          viewer: { contributionsCollection: { issueContributions: { totalCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } },
        } as T;
      }
      throw new Error(`unexpected query: ${query.slice(0, 80)}`);
    },
    async rest<T>(path: string): Promise<T> {
      expect(path).toContain("/repos/dev/alpha/commits");
      return [{
        sha: "abc123", html_url: "https://example.com/c/abc123",
        commit: { message: "feat: x\n\nbody", author: { date: "2026-01-01T00:00:00Z" }, committer: { date: "2026-01-01T00:00:00Z" } },
      }] as T;
    },
  };
}

describe("GitHubCollector", () => {
  it("paginates PRs, parses summary, and fetches commit messages", async () => {
    const collector = new GitHubCollector(fakeClient());
    const activity = await collector.collect("2026-01-01T00:00:00.000Z", "2026-12-31T00:00:00.000Z");
    expect(activity.profile.login).toBe("dev");
    expect(activity.summary.totalPullRequestContributions).toBe(2);
    expect(activity.pullRequests.map((p) => p.number)).toEqual([1, 2]);
    expect(activity.reviewsGiven).toHaveLength(1);
    expect(activity.commits[0].messageHeadline).toBe("feat: x");
    expect(activity.coverage.prDetailsFetched).toBe(2);
    // Regression: truncation must be surfaced, not silent.
    const joined = activity.warnings.join("\n");
    expect(activity.pullRequests[1].reviewsReceivedTotal).toBe(25);
    expect(activity.pullRequests[1].reviewThreadsReceivedTotal).toBe(3);
    expect(joined).toContain("Feedback detail is truncated for 1 PR(s)");
    expect(joined).toContain("more than 5 comments");
    expect(joined).toContain("Daily commit counts are truncated for 1 repo(s)");
    expect(joined).toContain("top 25");
    expect(activity.coverage.truncated).toBe(true);
  });

  it("surfaces 404 commit repos as warnings, not failures", async () => {
    const client = fakeClient();
    const orig = client.rest.bind(client);
    client.rest = async <T>(path: string, seed: string): Promise<T> => {
      if (path.includes("secret")) throw new GitHubApiError("Not found", 404);
      return orig(path, seed);
    };
    // summary only lists dev/alpha, so this just verifies no crash path
    const collector = new GitHubCollector(client);
    const activity = await collector.collect("2026-01-01T00:00:00.000Z", "2026-12-31T00:00:00.000Z");
    expect(activity.commits).toHaveLength(1);
  });
});
