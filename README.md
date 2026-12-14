# gh-year-review

A CLI that turns your GitHub year into an evidence-linked review: what you shipped,
how you collaborated, your strengths, patterns to watch, opportunities, and risks —
computed from deterministic metrics first, then interpreted by an LLM that must cite
the evidence it used.

```mermaid
flowchart TD
    A["Developer runs gh-year-review [year]"] --> B{"--clear-cache?"}
    B -- "Yes" --> C["Delete cached responses"] --> Z["Exit"]
    B -- "No" --> D["Read GITHUB_TOKEN or hidden prompt<br/>Read OPENROUTER_API_KEY"]
    D --> E["Build config and API clients<br/>Tokens stay outside LangGraph state"]
    E --> F["Sweep expired cache entries"]
    F --> G["Collect GitHub activity<br/>GraphQL contributions + REST commits"]
    G --> H["Compute deterministic metrics<br/>Build evidence pack"]
    H --> S{"--verbose?"}
    S -- "Yes" --> S2["Summarize shipped PRs by merge month + repo<br/>AI grouping where eligible, deterministic otherwise"]
    S -- "No" --> I
    S2 --> I
    I{"AI enabled and sufficient activity?"}
    I -- "No" --> J["Generate deterministic findings"]
    I -- "Yes" --> K["Sanitize metrics and evidence<br/>Alias repos, strip URLs, exclude private text"]
    K --> L["OpenRouter / DeepSeek<br/>Structured JSON findings"]
    L --> M{"Valid schema and evidence IDs?"}
    M -- "No: first attempt" --> N["Retry with validation error"]
    N --> L
    M -- "No: second attempt" --> J
    M -- "Yes" --> O["Validated AI findings"]
    J --> P["Render Markdown and JSON"]
    O --> P
    P --> Q["Write reports<br/>0700 directories / 0600 files"]
    Q --> R["Print summary and report paths"]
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
| `--verbose` | Add a “What you shipped” section: merged PRs grouped by month and repository, with related PRs summarized together |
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

With `--verbose`, the report gains a **“What you shipped”** section: PRs merged in
each month, grouped by repository, with related PRs summarized together rather than
listed individually. Month and repository are decided locally; the model only
describes the groups (referencing PRs by opaque refs that are validated back to the
local groups). Private repositories are summarized locally by default and only sent
to the model with `--allow-private-text`; any failure falls back to deterministic
local summaries. The section carries a disclaimer defining “shipped” as merged
(by merged date) and stating how the grouping was produced, and the coverage
section explains why any group used deterministic summaries instead of AI
(private-content exclusion, thin activity, a single over-budget group, or provider/validation
failure — invalid AI responses get one corrective retry first). Large years are
summarized in multiple under-budget chunks rather than losing AI entirely.

## FAQ

### Does it pass repository-level information to the LLM?

Yes — but minimized and redacted. The model receives deterministic metrics plus a
bounded evidence sample, **not** your repositories wholesale:

- Repository names are replaced with aliases (`repo-1`, `repo-2`, …) and URLs are
  stripped from everything sent to the model.
- Public PR titles, commit headlines, and short review-comment snippets may be included.
- Private-repository text is excluded unless you pass `--allow-private-text`.
- No source code, diffs, or complete repository history is ever sent.
- Requests are routed only to OpenRouter providers that do not collect prompt data
  (`data_collection: deny`).

Real repository names appear only in your local report files.

### Does it upload my credentials anywhere?

No — credentials are used only to authenticate with the service that issued them:

- Your **GitHub token** is sent only to GitHub's API (`api.github.com`).
- Your **OpenRouter key** is sent only to OpenRouter to authenticate analysis requests.
- Neither credential is sent to the other service, written into reports or logs, or
  stored in graph/cache state (cache keys use a one-way hash fingerprint only).
- The GitHub token is read from `GITHUB_TOKEN` or a hidden, non-echoing prompt;
  the OpenRouter key from `OPENROUTER_API_KEY`.

### How does it work?

1. Resolve your account and the requested year from the GitHub token.
2. Collect contributions, pull requests, reviews, issues, and commit messages.
3. Compute all metrics locally (the LLM never does arithmetic or data collection).
4. Build a bounded, redacted evidence pack with stable IDs.
5. Generate findings — with OpenRouter when available, deterministic local rules otherwise.
6. Write Markdown and JSON reports to your machine only.

```mermaid
flowchart LR
    A["Run gh-year-review"] --> B["Collect GitHub activity"]
    B --> C["Compute metrics locally"]
    C --> D{"AI available?"}
    D -- "Yes" --> E["Sanitize and analyze with OpenRouter"]
    D -- "No" --> F["Use deterministic analysis"]
    E --> G["Validate findings"]
    F --> H["Write local reports"]
    G --> H
```

See the full pipeline diagram at the top of this README.

### Do I need an OpenRouter key?

No. Without `OPENROUTER_API_KEY` (or with `--no-ai`) the tool uses deterministic
findings only. With a key, DeepSeek V4.1 Flash 1017 (default) provides the narrative
analysis, subject to your OpenRouter balance/plan pricing.

### Can I review an earlier year?

Yes: `gh-year-review 2024` (or `--year 2024`). The current year is reviewed up to today.

### Does it modify my GitHub account?

No. Only read-only API operations are used — nothing is created, commented on, or changed.

### Where are reports and cached data stored?

Reports go to `reports/<year>/` in the output directory you choose, with owner-only
permissions (dirs `0700`, files `0600`) because they can contain private activity
detail — don't commit or share them without review. API responses are cached for
24 hours in `~/.cache/gh-year-review` (owner-only; expired entries are deleted;
responses containing private repositories are never persisted). Delete the cache
anytime with `gh-year-review --clear-cache`.

### What does “shipped” mean in `--verbose` mode?

Pull requests **merged** during each month (by merged date), grouped by month and
repository, with related PRs summarized together instead of listed individually.
Open and closed-unmerged PRs are excluded.

### Why is some of my activity missing?

GitHub's contribution rules apply: commits need an account-linked email and a
default/`gh-pages` branch to count, fork commits may be excluded, and activity in
repositories your token can't access appears only as restricted counts. Very large
years are also sampled under safety caps. The report's coverage section states
exactly what was fetched versus reported.

### Does it support GitHub Enterprise Server?

Not currently — the tool targets `api.github.com` (github.com accounts).

### Can I suggest a feature or report a problem?

Yes! Please open an issue at
<https://github.com/Towphe/gh-year-review/issues>. Include reproduction steps,
expected vs. actual behavior, and your OS/Bun/Node versions. **Never paste tokens
or unredacted private reports/logs into an issue.**

### Can I contribute?

Yes — contributions are welcome via
[fork](https://github.com/Towphe/gh-year-review/fork):

1. Fork and clone the repository, then `bun install`.
2. Create a feature branch and make your change (tests and docs appreciated).
3. Run `bun run typecheck`, `bun run test`, and `bun run build`.
4. Open a pull request against `Towphe/gh-year-review`.

## Development

```bash
bun install
bun run typecheck
bun run test
bun run build
```

TypeScript (strict, ESM), Bun as package manager/runtime for development, Node ≥22
for the built CLI. CI runs on GitHub Actions with Bun.
