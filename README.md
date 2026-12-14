# gh-year-review

A CLI that turns your GitHub year into an evidence-linked review: what you shipped,
how you collaborated, your strengths, patterns to watch, opportunities, and risks —
computed from deterministic metrics first, then interpreted by an LLM that must cite
the evidence it used.

```
collect (GitHub GraphQL + REST)
  → compute metrics (local, deterministic)
  → build evidence pack (stable EV ids, redacted, bounded)
  → LangGraph: analyze via OpenRouter → validate → render
                     └─ fallback: deterministic findings
```

Powered by **LangGraph** (`@langchain/langgraph`) and **OpenRouter** with
**DeepSeek V4.1 Flash 1017** (`deepseek/deepseek-v4.1-flash-1017`) by default.

## Quick start

```bash
# 1. Get a GitHub token (read-only is enough — see below)
export GITHUB_TOKEN=ghp_...           # or paste it at the prompt

# 2. Get an OpenRouter key
export OPENROUTER_API_KEY=sk-or-...

# 3. Run it — your username is resolved from the token, no other input needed
bunx gh-year-review                   # current year
bunx gh-year-review 2025              # a specific year
```

For local development:

```bash
bun install
bun run dev -- 2026
bun run test
bun run build
```

Outputs land in `reports/<year>/gh-year-review.md` and `.json`, written with owner-only permissions (dirs `0700`, files `0600`) because they can contain private activity detail — don't commit or share them without review.

### Options

| Flag | Effect |
|---|---|
| `--year <year>` | Year to review (also accepted positionally) |
| `--output <dir>` | Report directory (default `reports`) |
| `--model <id>` | OpenRouter model override |
| `--no-ai` | Deterministic findings only, no OpenRouter call |
| `--allow-private-text` | Also send private-repo text snippets to the model (default: metrics + public/redacted samples only) |
| `--no-cache` / `--refresh` | Skip the local response cache |
| `--clear-cache` | Delete all cached API responses and exit |

## How data is collected (GitHub API assessment)

- **Totals & calendar:** GraphQL `viewer.contributionsCollection(from, to)` — annual
  commit/PR/review/issue totals, active days, daily commit counts per repo.
- **Authored PRs:** `pullRequestContributions` (paginated, 25/page because each PR
  carries nested reviews/threads) with additions/deletions, merge state, received
  reviews, and review threads for feedback analysis.
- **Reviews given:** `pullRequestReviewContributions`. ⚠️ This connection returns only
  the **most recently submitted review per PR**, so reports keep "review contributions"
  and "unique PRs reviewed" as separate numbers.
- **Issues:** `issueContributions`.
- **Commit messages:** REST `GET /repos/{owner}/{repo}/commits` per contributed repo
  (default branch, `author` = token user), paginated with hard caps. Commit search
  was rejected as the primary source (1,000-result cap, default-branch only, stricter
  rate limits), as was the Events API (300 events / 30 days).

Limits handled deliberately: GraphQL's 100-per-page and ~10s timeout, node/resource
limits, primary (5,000 pts/hr) and secondary rate limits, and `Retry-After`.

GitHub counts are not a complete Git history: commits need an account-linked email
and a default/`gh-pages` branch to count as contributions, fork commits may be
excluded, and private activity may be *restricted* (counted on your profile, but
detail unavailable to the token). The report states its coverage explicitly.

## Token guidance

- **Fine-grained PAT:** read access to public repos is always included; select the
  repos/owner you want private detail from. Most secure option.
- **Classic PAT:** `repo` + `read:user` scopes for the broadest private history
  across organizations. Only the token owner can grant more than they can already see.

Either way: the token is never sent to OpenRouter, never written to cache keys
(hash fingerprint only), and never logged.

## Analysis & privacy

All numbers (merge rate, PR size distribution, time-to-merge percentiles, monthly
trends, commit-message hygiene, feedback-thread counts and keyword themes) are
computed locally. The LLM receives only those metrics plus a bounded, redacted
evidence pack: repository names are pseudonymized and URLs are stripped,
snippets are truncated, and private-repo free text is excluded unless
`--allow-private-text` is passed. Findings are JSON-Schema structured output,
Zod-validated, and any finding citing an unknown evidence ID is dropped/downgraded.
If the model call fails twice, deterministic findings are used instead.

AI requests also restrict OpenRouter routing to providers that do not collect prompt data (`data_collection: deny`); if no such provider is available, analysis falls back to deterministic findings rather than sending prompts to a retaining provider.

GitHub API responses are cached locally for 24 hours (`~/.cache/gh-year-review`, owner-only permissions; expired entries are deleted, and `--clear-cache` removes everything). Responses containing private repositories are never persisted to the cache.

Reviewer-feedback themes (tests, error handling, naming, docs…) are labelled as
*what reviewers raised*, not as proven repeated errors.

## Development

```bash
bun install
bun run typecheck
bun run test
bun run build
```

TypeScript (strict, ESM), Bun as package manager/runtime for development, Node ≥22
for the built CLI. CI runs on GitHub Actions with Bun.
