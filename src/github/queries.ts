export const SUMMARY_QUERY = /* GraphQL */ `
  query YearReviewSummary($from: DateTime!, $to: DateTime!) {
    viewer {
      login
      name
      url
      createdAt
      avatarUrl
      contributionsCollection(from: $from, to: $to) {
        startedAt
        endedAt
        totalCommitContributions
        totalIssueContributions
        totalPullRequestContributions
        totalPullRequestReviewContributions
        totalRepositoriesWithContributedCommits
        totalRepositoriesWithContributedPullRequests
        totalRepositoriesWithContributedPullRequestReviews
        totalRepositoriesWithContributedIssues
        restrictedContributionsCount
        hasAnyRestrictedContributions
        contributionCalendar {
          totalContributions
          weeks {
            contributionDays { date contributionCount }
          }
        }
        commitContributionsByRepository(maxRepositories: 25) {
          repository { nameWithOwner url isPrivate primaryLanguage { name } }
          contributions(first: 100) {
            totalCount
            nodes { commitCount occurredAt }
          }
        }
      }
    }
    rateLimit { limit remaining used resetAt cost }
  }
`;

export const PULL_REQUESTS_QUERY = /* GraphQL */ `
  query YearReviewPullRequests($from: DateTime!, $to: DateTime!, $cursor: String) {
    viewer {
      pullRequestContributions: contributionsCollection(from: $from, to: $to) {
        totalPullRequestContributions
      }
      contributionsCollection(from: $from, to: $to) {
        pullRequestContributions(first: 25, after: $cursor) {
          totalCount
          pageInfo { hasNextPage endCursor }
          nodes {
            occurredAt
            isRestricted
            pullRequest {
              id
              number
              title
              url
              state
              merged
              createdAt
              closedAt
              mergedAt
              additions
              deletions
              changedFiles
              repository { nameWithOwner url isPrivate primaryLanguage { name } }
              labels(first: 20) { nodes { name } }
              reviews(first: 20) {
                totalCount
                nodes { author { login } state submittedAt }
              }
              reviewThreads(first: 20) {
                totalCount
                nodes {
                  isResolved
                  isOutdated
                  path
                  comments(first: 5) {
                    totalCount
                    nodes { author { login } bodyText createdAt }
                  }
                }
              }
              comments { totalCount }
            }
          }
        }
      }
    }
  }
`;

export const REVIEWS_QUERY = /* GraphQL */ `
  query YearReviewReviews($from: DateTime!, $to: DateTime!, $cursor: String) {
    viewer {
      contributionsCollection(from: $from, to: $to) {
        pullRequestReviewContributions(first: 50, after: $cursor) {
          totalCount
          pageInfo { hasNextPage endCursor }
          nodes {
            occurredAt
            isRestricted
            pullRequest {
              number
              title
              url
              additions
              deletions
              changedFiles
              repository { nameWithOwner url isPrivate primaryLanguage { name } }
            }
            pullRequestReview { id state submittedAt bodyText }
          }
        }
      }
    }
    rateLimit { limit remaining used resetAt cost }
  }
`;

export const ISSUES_QUERY = /* GraphQL */ `
  query YearReviewIssues($from: DateTime!, $to: DateTime!, $cursor: String) {
    viewer {
      contributionsCollection(from: $from, to: $to) {
        issueContributions(first: 50, after: $cursor) {
          totalCount
          pageInfo { hasNextPage endCursor }
          nodes {
            occurredAt
            isRestricted
            issue {
              id
              title
              url
              state
              createdAt
              closedAt
              repository { nameWithOwner url isPrivate }
            }
          }
        }
      }
    }
    rateLimit { limit remaining used resetAt cost }
  }
`;
