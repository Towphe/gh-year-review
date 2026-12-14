import type {
  CollectedActivity,
  CommitActivity,
  ContributionSummary,
  IssueActivity,
  PullRequestActivity,
  ReviewGiven,
  ViewerProfile,
} from "../models.js";
import type { GitHubClientLike } from "./client.js";
import { ISSUES_QUERY, PULL_REQUESTS_QUERY, REVIEWS_QUERY, SUMMARY_QUERY } from "./queries.js";

export type ProgressFn = (message: string) => void;

/** Hard caps so a prolific year cannot exhaust points/time/memory. */
export const CAPS = {
  maxPullRequests: 1000,
  maxReviews: 1000,
  maxIssues: 1000,
  maxCommitsPerRepo: 1000,
  maxCommitsTotal: 5000,
} as const;

interface PageInfo {
  hasNextPage: boolean;
  endCursor: string | null;
}

function snippet(text: string | null | undefined, max = 400): string {
  if (!text) return "";
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

export class GitHubCollector {
  constructor(
    private readonly client: GitHubClientLike,
    private readonly progress: ProgressFn = () => {},
  ) {}

  private async paginate<T>(
    label: string,
    fetchPage: (cursor: string | null) => Promise<{ nodes: T[]; pageInfo: PageInfo; totalCount: number }>,
    cap: number,
    warnings: string[],
  ): Promise<T[]> {
    const out: T[] = [];
    let cursor: string | null = null;
    for (;;) {
      const page = await fetchPage(cursor);
      out.push(...page.nodes);
      if (out.length >= cap) {
        warnings.push(`${label}: fetched ${out.length} items, capped at ${cap} (reported total ${page.totalCount}). Detail sample is truncated.`);
        break;
      }
      if (!page.pageInfo.hasNextPage || !page.pageInfo.endCursor) break;
      cursor = page.pageInfo.endCursor;
      this.progress(`${label}: fetched ${out.length}/${page.totalCount}…`);
    }
    return out;
  }

  async collect(from: string, to: string): Promise<CollectedActivity> {
    const warnings: string[] = [];
    let truncated = false;

    // 1) Identity + annual summary (also yields commit repos for REST detail).
    this.progress("Fetching your GitHub profile and annual totals…");
    const summaryData: any = await this.client.graphql(SUMMARY_QUERY, { from, to }, "summary");
    const viewer = summaryData.viewer;
    if (!viewer) throw new Error("GitHub GraphQL response had no viewer — is the token valid?");
    const profile: ViewerProfile = {
      login: viewer.login,
      name: viewer.name ?? null,
      url: viewer.url,
      createdAt: viewer.createdAt,
      avatarUrl: viewer.avatarUrl ?? undefined,
    };
    const cc = viewer.contributionsCollection;
    const calendarDays = (cc.contributionCalendar?.weeks ?? []).flatMap((w: any) =>
      (w.contributionDays ?? []).map((d: any) => ({
        date: d.date as string,
        contributionCount: d.contributionCount as number,
      })),
    );
    const commitRepos = (cc.commitContributionsByRepository ?? []).map((c: any) => ({
      nameWithOwner: c.repository.nameWithOwner as string,
      url: c.repository.url as string,
      isPrivate: Boolean(c.repository.isPrivate),
      language: (c.repository.primaryLanguage?.name as string) ?? null,
    }));
    const dailyCommitRepos = (cc.commitContributionsByRepository ?? []).map((c: any) => ({
      nameWithOwner: c.repository.nameWithOwner as string,
      days: (c.contributions?.nodes ?? []).map((n: any) => ({
        occurredAt: n.occurredAt as string,
        commitCount: n.commitCount as number,
      })),
    }));
    const summary: ContributionSummary = {
      from: cc.startedAt ?? from,
      to: cc.endedAt ?? to,
      totalCommitContributions: cc.totalCommitContributions ?? 0,
      totalIssueContributions: cc.totalIssueContributions ?? 0,
      totalPullRequestContributions: cc.totalPullRequestContributions ?? 0,
      totalPullRequestReviewContributions: cc.totalPullRequestReviewContributions ?? 0,
      totalRepositoriesWithContributedCommits: cc.totalRepositoriesWithContributedCommits ?? 0,
      totalRepositoriesWithContributedPullRequests: cc.totalRepositoriesWithContributedPullRequests ?? 0,
      totalRepositoriesWithContributedPullRequestReviews: cc.totalRepositoriesWithContributedPullRequestReviews ?? 0,
      totalRepositoriesWithContributedIssues: cc.totalRepositoriesWithContributedIssues ?? 0,
      restrictedContributionsCount: cc.restrictedContributionsCount ?? 0,
      hasAnyRestrictedContributions: Boolean(cc.hasAnyRestrictedContributions),
      calendarDays: calendarDays.filter((d: { date: string }) => d.date >= from.slice(0, 10) && d.date <= to.slice(0, 10)),
      totalCalendarContributions: cc.contributionCalendar?.totalContributions ?? 0,
      commitRepos,
      dailyCommitRepos,
    };
    if (summary.hasAnyRestrictedContributions) {
      warnings.push(
        `${summary.restrictedContributionsCount} contribution(s) are in repositories this token cannot access (restricted). Totals include them on your profile only when private counts are enabled; detail below excludes them.`,
      );
    }
    // commitContributionsByRepository is capped at 25 repos and its daily
    // contributions connection at 100 days per repo (newest first). Surface
    // truncation instead of presenting partial trend buckets as complete.
    if (summary.totalRepositoriesWithContributedCommits > commitRepos.length) {
      warnings.push(
        `Commit detail covers ${commitRepos.length} of ${summary.totalRepositoriesWithContributedCommits} repositories with commits (top 25 by GitHub's ordering); per-repo trends exclude the rest.`,
      );
      truncated = true;
    }
    const reposWithTruncatedDays = (cc.commitContributionsByRepository ?? []).filter(
      (c: any) => (c.contributions?.totalCount ?? 0) > (c.contributions?.nodes?.length ?? 0),
    );
    if (reposWithTruncatedDays.length > 0) {
      warnings.push(
        `Daily commit counts are truncated for ${reposWithTruncatedDays.length} repo(s) active on more than 100 days (newest 100 days fetched). Monthly commit trends and the first/second-half comparison undercount the earliest period for those repos; annual commit totals are unaffected.`,
      );
      truncated = true;
    }

    // 2) Authored PRs (with received reviews/threads), reviews given, issues.
    //    Promise.allSettled so one failing stream doesn't lose the whole report.
    const [prsResult, reviewsResult, issuesResult] = await Promise.allSettled([
      this.fetchPullRequests(from, to, warnings),
      this.fetchReviewsGiven(from, to, warnings),
      this.fetchIssues(from, to, warnings),
    ]);

    const pullRequests: PullRequestActivity[] =
      prsResult.status === "fulfilled" ? prsResult.value : [];
    if (prsResult.status === "rejected") warnings.push(`Pull request detail fetch failed: ${errMsg(prsResult.reason)}`);

    const reviewsGiven: ReviewGiven[] =
      reviewsResult.status === "fulfilled" ? reviewsResult.value : [];
    if (reviewsResult.status === "rejected") warnings.push(`Review fetch failed: ${errMsg(reviewsResult.reason)}`);

    const issues: IssueActivity[] =
      issuesResult.status === "fulfilled" ? issuesResult.value : [];
    if (issuesResult.status === "rejected") warnings.push(`Issue fetch failed: ${errMsg(issuesResult.reason)}`);

    // 3) Commit messages per repo via REST (default branch only).
    this.progress("Fetching commit messages per repository (REST, default branch)…");
    const commits = await this.fetchCommits(from, to, profile.login, commitRepos, summary, warnings);
    if (commits.length >= CAPS.maxCommitsTotal) truncated = true;

    truncated =
      truncated ||
      pullRequests.length >= CAPS.maxPullRequests ||
      reviewsGiven.length >= CAPS.maxReviews ||
      issues.length >= CAPS.maxIssues;

    return {
      profile,
      summary,
      pullRequests,
      reviewsGiven,
      issues,
      commits,
      warnings,
      coverage: {
        prContributionsReported: summary.totalPullRequestContributions,
        prDetailsFetched: pullRequests.length,
        reviewContributionsReported: summary.totalPullRequestReviewContributions,
        reviewsFetched: reviewsGiven.length,
        commitContributionsReported: summary.totalCommitContributions,
        commitDetailsFetched: commits.length,
        truncated,
      },
    };
  }

  private async fetchPullRequests(from: string, to: string, warnings: string[]): Promise<PullRequestActivity[]> {
    const nodes = await this.paginate<any>(
      "pull requests",
      async (cursor) => {
        const data: any = await this.client.graphql(PULL_REQUESTS_QUERY, { from, to, cursor }, `prs:${cursor ?? ""}`);
        const conn = data.viewer.contributionsCollection.pullRequestContributions;
        return { nodes: conn.nodes ?? [], pageInfo: conn.pageInfo, totalCount: conn.totalCount ?? 0 };
      },
      CAPS.maxPullRequests,
      warnings,
    );
    const out: PullRequestActivity[] = [];
    let threadsWithTruncatedComments = 0;
    for (const n of nodes) {
      if (n.isRestricted || !n.pullRequest) continue;
      const pr = n.pullRequest;
      for (const t of pr.reviewThreads?.nodes ?? []) {
        if ((t.comments?.totalCount ?? 0) > (t.comments?.nodes?.length ?? 0)) threadsWithTruncatedComments++;
      }
      out.push({
        id: pr.id,
        number: pr.number,
        title: pr.title,
        url: pr.url,
        state: pr.state,
        merged: Boolean(pr.merged),
        createdAt: pr.createdAt,
        closedAt: pr.closedAt ?? null,
        mergedAt: pr.mergedAt ?? null,
        additions: pr.additions ?? 0,
        deletions: pr.deletions ?? 0,
        changedFiles: pr.changedFiles ?? 0,
        isPrivate: Boolean(pr.repository?.isPrivate),
        repository: pr.repository?.nameWithOwner ?? "unknown",
        language: pr.repository?.primaryLanguage?.name ?? null,
        labels: (pr.labels?.nodes ?? []).map((l: any) => l.name),
        reviewsReceived: (pr.reviews?.nodes ?? []).map((r: any) => ({
          authorLogin: r.author?.login ?? null,
          state: r.state,
          submittedAt: r.submittedAt ?? null,
        })),
        reviewThreadsReceived: (pr.reviewThreads?.nodes ?? []).map((t: any) => ({
          path: t.path ?? null,
          isResolved: Boolean(t.isResolved),
          isOutdated: Boolean(t.isOutdated),
          comments: (t.comments?.nodes ?? []).map((c: any) => ({
            authorLogin: c.author?.login ?? null,
            bodyText: snippet(c.bodyText, 500),
            createdAt: c.createdAt,
          })),
        })),
        commentCount: pr.comments?.totalCount ?? 0,
        reviewsReceivedTotal: pr.reviews?.totalCount ?? undefined,
        reviewThreadsReceivedTotal: pr.reviewThreads?.totalCount ?? undefined,
      });
    }
    // Nested connections are capped in the query (reviews/threads 20, comments 5/thread).
    // Surface that instead of silently presenting truncated counts as totals.
    const truncatedPrs = out.filter(
      (p) =>
        (p.reviewsReceivedTotal ?? p.reviewsReceived.length) > p.reviewsReceived.length ||
        (p.reviewThreadsReceivedTotal ?? p.reviewThreadsReceived.length) > p.reviewThreadsReceived.length,
    );
    if (truncatedPrs.length > 0) {
      warnings.push(
        `Feedback detail is truncated for ${truncatedPrs.length} PR(s) (reviews/threads capped at 20 per PR in the query). Thread/review counts use connection totals where available; unresolved-thread and theme counts are lower bounds for those PRs.`,
      );
    }
    if (threadsWithTruncatedComments > 0) {
      warnings.push(
        `${threadsWithTruncatedComments} review thread(s) have more than 5 comments; only the first 5 per thread were fetched, so comment counts and feedback themes are lower bounds there.`,
      );
    }
    return out;
  }

  private async fetchReviewsGiven(from: string, to: string, warnings: string[]): Promise<ReviewGiven[]> {
    // NOTE: this connection returns only the most recently submitted review
    // per PR — metrics keep "review contributions" and "unique PRs reviewed" separate.
    const nodes = await this.paginate<any>(
      "reviews given",
      async (cursor) => {
        const data: any = await this.client.graphql(REVIEWS_QUERY, { from, to, cursor }, `reviews:${cursor ?? ""}`);
        const conn = data.viewer.contributionsCollection.pullRequestReviewContributions;
        return { nodes: conn.nodes ?? [], pageInfo: conn.pageInfo, totalCount: conn.totalCount ?? 0 };
      },
      CAPS.maxReviews,
      warnings,
    );
    const out: ReviewGiven[] = [];
    for (const n of nodes) {
      if (n.isRestricted || !n.pullRequest) continue;
      const pr = n.pullRequest;
      out.push({
        id: n.pullRequestReview?.id ?? `${pr.url}#review`,
        occurredAt: n.occurredAt,
        state: n.pullRequestReview?.state ?? null,
        bodySnippet: snippet(n.pullRequestReview?.bodyText, 400),
        pullRequestTitle: pr.title,
        pullRequestUrl: pr.url,
        pullRequestNumber: pr.number,
        additions: pr.additions ?? 0,
        deletions: pr.deletions ?? 0,
        changedFiles: pr.changedFiles ?? 0,
        isPrivate: Boolean(pr.repository?.isPrivate),
        repository: pr.repository?.nameWithOwner ?? "unknown",
        language: pr.repository?.primaryLanguage?.name ?? null,
      });
    }
    return out;
  }

  private async fetchIssues(from: string, to: string, warnings: string[]): Promise<IssueActivity[]> {
    const nodes = await this.paginate<any>(
      "issues",
      async (cursor) => {
        const data: any = await this.client.graphql(ISSUES_QUERY, { from, to, cursor }, `issues:${cursor ?? ""}`);
        const conn = data.viewer.contributionsCollection.issueContributions;
        return { nodes: conn.nodes ?? [], pageInfo: conn.pageInfo, totalCount: conn.totalCount ?? 0 };
      },
      CAPS.maxIssues,
      warnings,
    );
    const out: IssueActivity[] = [];
    for (const n of nodes) {
      if (n.isRestricted || !n.issue) continue;
      const issue = n.issue;
      out.push({
        id: issue.id,
        title: issue.title,
        url: issue.url,
        state: issue.state,
        createdAt: issue.createdAt,
        closedAt: issue.closedAt ?? null,
        isPrivate: Boolean(issue.repository?.isPrivate),
        repository: issue.repository?.nameWithOwner ?? "unknown",
      });
    }
    return out;
  }

  private async fetchCommits(
    from: string,
    to: string,
    login: string,
    repos: ContributionSummary["commitRepos"],
    summary: ContributionSummary,
    warnings: string[],
  ): Promise<CommitActivity[]> {
    const commits: CommitActivity[] = [];
    for (const repo of repos) {
      if (commits.length >= CAPS.maxCommitsTotal) break;
      const [owner, name] = repo.nameWithOwner.split("/");
      if (!owner || !name) continue;
      let page = 1;
      let fetchedForRepo = 0;
      try {
        for (;;) {
          const qs = new URLSearchParams({
            author: login,
            since: from,
            until: to,
            per_page: "100",
            page: String(page),
          });
          const items: any[] = await this.client.rest(
            `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/commits?${qs}`,
            // `private:` prefix = never persist these responses to the on-disk cache.
            `${repo.isPrivate ? "private:" : ""}commits:${repo.nameWithOwner}:${page}`,
          );
          if (!Array.isArray(items) || items.length === 0) break;
          for (const c of items) {
            const headline = snippet((c.commit?.message ?? "").split("\n")[0], 200);
            commits.push({
              sha: c.sha,
              messageHeadline: headline,
              date: c.commit?.author?.date ?? c.commit?.committer?.date ?? from,
              repository: repo.nameWithOwner,
              isPrivate: repo.isPrivate,
              url: c.html_url ?? "",
            });
            fetchedForRepo++;
          }
          if (items.length < 100 || fetchedForRepo >= CAPS.maxCommitsPerRepo) break;
          page++;
        }
      } catch (err: any) {
        if (err?.status === 404) {
          warnings.push(`Commits for ${repo.nameWithOwner} unavailable to this token (404) — skipped.`);
        } else {
          warnings.push(`Commits for ${repo.nameWithOwner} failed: ${errMsg(err)}`);
        }
      }
      if (fetchedForRepo >= CAPS.maxCommitsPerRepo) {
        warnings.push(`Commits for ${repo.nameWithOwner} capped at ${CAPS.maxCommitsPerRepo} messages.`);
      }
    }
    if (summary.totalCommitContributions > 0 && commits.length === 0 && repos.length > 0) {
      warnings.push(
        "No commit messages could be linked by GitHub username. Commits authored with an email not connected to the account, or on non-default branches, won't appear here (daily commit counts above still come from GitHub's contribution totals).",
      );
    }
    return commits;
  }
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
