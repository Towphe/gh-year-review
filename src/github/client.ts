import { GITHUB_API_URL } from "../config.js";
import { FileCache, hashSeed } from "../cache.js";

export interface RateLimitInfo {
  limit: number;
  remaining: number;
  used: number;
  resetAt: string;
}

export class GitHubApiError extends Error {
  readonly status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.name = "GitHubApiError";
    this.status = status;
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Responses containing private repositories must not be persisted to the
 * on-disk cache at all. All of our GraphQL queries select
 * `repository.isPrivate`, so a serialized `"isPrivate":true` anywhere in the
 * payload is a reliable (if blunt) detector. REST responses carry no such
 * flag — callers there mark the cache seed with a `private:` prefix instead
 * (see collector commit fetches).
 */
function containsPrivateRepo(value: unknown): boolean {
  try {
    return JSON.stringify(value)?.includes('"isPrivate":true') ?? false;
  } catch {
    return false;
  }
}

export interface GitHubClientLike {
  graphql<T>(query: string, variables: Record<string, unknown>, cacheSeed: string): Promise<T>;
  rest<T>(path: string, cacheSeed: string): Promise<T>;
  lastRateLimit: RateLimitInfo | null;
}

/**
 * Minimal GitHub transport built on fetch:
 * - bounded retries with backoff on 5xx / timeouts / secondary rate limits,
 * - honours `Retry-After`,
 * - optional on-disk cache of *public* responses only (private-repo payloads
 *   and `private:`-seeded REST calls are never persisted; no token persisted).
 *
 * Deliberately sequential/paginated rather than parallel-blasted: GraphQL
 * queries with nested connections are expensive and GitHub enforces
 * secondary rate limits + a ~10s execution timeout.
 */
export class GitHubClient implements GitHubClientLike {
  lastRateLimit: RateLimitInfo | null = null;

  constructor(
    private readonly token: string,
    private readonly opts: { cache?: FileCache; fingerprint?: string; fetchFn?: typeof fetch } = {},
  ) {}

  private async requestWithRetry(
    doFetch: () => Promise<Response>,
    label: string,
  ): Promise<Response> {
    let lastErr: unknown;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        const res = await doFetch();
        if (res.status === 403 || res.status === 429) {
          const retryAfter = res.headers.get("retry-after");
          const remaining = res.headers.get("x-ratelimit-remaining");
          const body = await res.text().catch(() => "");
          const isSecondary = /secondary rate/i.test(body) || retryAfter !== null;
          if ((isSecondary || retryAfter) && attempt < 3) {
            const waitMs = retryAfter ? Number(retryAfter) * 1000 : 2000 * 2 ** attempt;
            await sleep(Math.min(waitMs, 30_000));
            continue;
          }
          throw new GitHubApiError(
            `GitHub API rate limited (${label}). ${remaining === "0" ? "Primary limit exhausted — try again after the reset window." : body.slice(0, 200)}`,
            res.status,
          );
        }
        if (res.status === 502 || res.status === 504) {
          // GraphQL timeout — callers paginate; retry once with backoff.
          if (attempt < 2) {
            await sleep(1500 * 2 ** attempt);
            continue;
          }
        }
        if (res.status >= 500 && attempt < 3) {
          await sleep(1000 * 2 ** attempt);
          continue;
        }
        return res;
      } catch (err) {
        if (err instanceof GitHubApiError) throw err;
        lastErr = err;
        if (attempt < 3) await sleep(1000 * 2 ** attempt);
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(`GitHub request failed (${label})`);
  }

  private headers(): Record<string, string> {
    return {
      Authorization: `Bearer ${this.token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "gh-year-review",
    };
  }

  async graphql<T>(
    query: string,
    variables: Record<string, unknown>,
    cacheSeed: string,
  ): Promise<T> {
    const cache = this.opts.cache;
    const seed = hashSeed(this.opts.fingerprint ?? "", "graphql", query, JSON.stringify(variables), cacheSeed);
    if (cache?.enabled) {
      const hit = await cache.get<T>(seed);
      if (hit) return hit;
    }
    const res = await this.requestWithRetry(
      () =>
        fetch(`${GITHUB_API_URL}/graphql`, {
          method: "POST",
          headers: this.headers(),
          body: JSON.stringify({ query, variables }),
          signal: AbortSignal.timeout(30_000),
        }),
      "graphql",
    );
    const text = await res.text();
    let json: any;
    try {
      json = JSON.parse(text);
    } catch {
      throw new GitHubApiError(`GitHub GraphQL returned non-JSON (${res.status}): ${text.slice(0, 200)}`, res.status);
    }
    if (res.status === 401) {
      throw new GitHubApiError(
        "GitHub rejected the token (401). Check the token is valid, not expired, and authorized for SSO where required.",
        401,
      );
    }
    if (json?.data?.rateLimit) this.lastRateLimit = json.data.rateLimit;
    if (json?.errors?.length) {
      const messages = json.errors.map((e: any) => e.message).join("; ");
      // Partial data is still useful (e.g. one nested field timed out).
      if (json.data) {
        (json as any).__partialErrors = messages;
        if (cache?.enabled && !containsPrivateRepo(json.data)) await cache.set(seed, json.data);
        return json.data as T;
      }
      if (/Resource not accessible|permission|scope/i.test(messages)) {
        throw new GitHubApiError(
          `GitHub token lacks permission for this data: ${messages}. Fine-grained tokens only see their selected repos/resource owner; classic tokens need repo + read:user for private history.`,
          res.status,
        );
      }
      throw new GitHubApiError(`GitHub GraphQL error: ${messages.slice(0, 400)}`, res.status);
    }
    if (!res.ok) {
      throw new GitHubApiError(`GitHub GraphQL HTTP ${res.status}: ${text.slice(0, 300)}`, res.status);
    }
    if (cache?.enabled && !containsPrivateRepo(json.data)) await cache.set(seed, json.data);
    return json.data as T;
  }

  async rest<T>(path: string, cacheSeed: string): Promise<T> {
    const cache = this.opts.cache;
    // `private:`-prefixed seeds (known-private repos) bypass the cache entirely.
    const cacheable = cache?.enabled && !cacheSeed.startsWith("private:");
    const seed = hashSeed(this.opts.fingerprint ?? "", "rest", path, cacheSeed);
    if (cacheable) {
      const hit = await cache!.get<T>(seed);
      if (hit) return hit;
    }
    const res = await this.requestWithRetry(
      () =>
        fetch(`${GITHUB_API_URL}${path}`, {
          headers: this.headers(),
          signal: AbortSignal.timeout(30_000),
        }),
      path,
    );
    if (res.status === 401) {
      throw new GitHubApiError("GitHub rejected the token (401).", 401);
    }
    if (res.status === 404) {
      // e.g. repo inaccessible to a fine-grained token — caller decides.
      throw new GitHubApiError(`Not found: ${path}`, 404);
    }
    const json = (await res.json()) as T;
    if (!res.ok) throw new GitHubApiError(`GitHub REST HTTP ${res.status}: ${path}`, res.status);
    if (cacheable && !containsPrivateRepo(json)) await cache!.set(seed, json);
    return json;
  }
}
