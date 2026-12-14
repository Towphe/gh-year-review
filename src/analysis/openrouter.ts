import { ChatOpenAI } from "@langchain/openai";
import {
  FindingsSchema,
  ShippedSummarySchema,
  type EvidenceItem,
  type Findings,
  type ShippedModelGroup,
  type ShippedSummary,
} from "../models.js";
import { OPENROUTER_BASE_URL } from "../config.js";
import type { YearMetrics } from "./metrics.js";

const FINDINGS_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["summary", "strengths", "patternsToWatch", "opportunities", "risksAndCrutches"],
  properties: {
    summary: { type: "string" },
    strengths: { type: "array", items: { $ref: "#/$defs/finding" }, maxItems: 3 },
    patternsToWatch: { type: "array", items: { $ref: "#/$defs/finding" }, maxItems: 3 },
    opportunities: { type: "array", items: { $ref: "#/$defs/finding" }, maxItems: 3 },
    risksAndCrutches: { type: "array", items: { $ref: "#/$defs/finding" }, maxItems: 3 },
  },
  $defs: {
    finding: {
      type: "object",
      additionalProperties: false,
      required: ["title", "detail", "evidenceIds", "confidence", "suggestedAction"],
      properties: {
        title: { type: "string" },
        detail: { type: "string" },
        evidenceIds: { type: "array", items: { type: "string" } },
        confidence: { type: "string", enum: ["strong", "emerging", "insufficient"] },
        suggestedAction: { type: "string" },
        metric: { type: "string" },
      },
    },
  },
} as const;

/**
 * OpenRouter-backed analysis with DeepSeek V4.1 Flash 1017 by default.
 * The model receives ONLY deterministic metrics + redacted, bounded
 * evidence — never the GitHub token, never diffs, never private free text
 * (unless explicitly allowed). Output is parsed and Zod-validated, evidence
 * IDs are checked against the pack, and failures fall back to deterministic
 * findings in the caller.
 */
const SHIPPED_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["entries"],
  properties: {
    entries: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["month", "repository", "description", "prIds"],
        properties: {
          month: { type: "string" },
          repository: { type: "string" },
          description: { type: "string" },
          prIds: { type: "array", items: { type: "string" } },
        },
      },
    },
  },
} as const;

export class OpenRouterAnalyzer {
  private readonly model;

  constructor(
    private readonly apiKey: string,
    private readonly modelId: string,
    private readonly progress: (m: string) => void = () => {},
    private readonly allowPrivateText: boolean = false,
  ) {
    this.model = new ChatOpenAI({
      apiKey,
      model: modelId,
      temperature: 0.2,
      maxTokens: 4000,
      configuration: { baseURL: OPENROUTER_BASE_URL },
      modelKwargs: {
        response_format: {
          type: "json_schema",
          json_schema: { name: "year_review_findings", strict: true, schema: FINDINGS_JSON_SCHEMA },
        },
        // Route only to providers that honour ALL requested parameters
        // (structured outputs included) AND do not collect/retain prompt
        // data. If no provider qualifies, the request fails and the caller
        // falls back to deterministic findings — we never silently weaken
        // this policy and send prompts to a retaining provider.
        provider: { require_parameters: true, data_collection: "deny" },
      },
    });
  }

  async analyze(metrics: YearMetrics, evidence: EvidenceItem[]): Promise<Findings> {
    const basePrompt = buildPrompt(metrics, evidence, this.allowPrivateText);
    let prompt = basePrompt;
    let lastError: unknown = null;

    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        this.progress(
          attempt === 0 ? "Analyzing with OpenRouter (DeepSeek V4.1 Flash 1017)…" : "Retrying analysis with the validation error included…",
        );
        const res = await this.model.invoke([
          {
            role: "system",
            content:
              "You are a careful engineering coach writing a GitHub year-in-review. " +
              "Use ONLY the numbers and evidence provided. Cite evidence by its EV id. " +
              "Never invent facts, never claim a reviewer theme proves the developer made an error, " +
              "and prefer 'insufficient' confidence over a stretch. Keep each category to at most 3 findings. " +
              "Return ONLY JSON matching the schema.",
          },
          { role: "user", content: prompt },
        ]);
        const text = typeof res.content === "string" ? res.content : JSON.stringify(res.content);
        const parsed = FindingsSchema.parse(JSON.parse(extractJson(text)));
        return validateFindings(parsed, evidence);
      } catch (err) {
        lastError = err;
        const msg = err instanceof Error ? err.message.slice(0, 600) : String(err);
        this.progress(`Analysis attempt ${attempt + 1} failed: ${msg.slice(0, 200)}`);
        // Feed the failure back so a retry can actually self-correct
        // (invalid JSON, schema mismatch, unknown evidence ids, …).
        prompt =
          `${basePrompt}\n\n## Correction required\n` +
          `Your previous response failed validation with this error:\n${msg}\n` +
          `Return ONLY corrected JSON matching the schema, citing only evidence ids from the EV list above.`;
      }
    }
    throw lastError instanceof Error ? lastError : new Error("OpenRouter analysis failed");
  }

  /**
   * Summarize related shipped PRs per month/repo group (--verbose only).
   * Input groups are already aliased/ref'd by buildModelGroups(); the model
   * returns descriptions + refs, and the caller validates refs against the
   * local groups before anything reaches the report. Parse/schema failures
   * get one corrective retry with the error appended; the caller additionally
   * retries once when every returned entry fails ref validation, and falls
   * back to deterministic summaries on any ultimate failure.
   */
  async summarizeShipped(
    groups: ShippedModelGroup[],
    opts: { correction?: string } = {},
  ): Promise<ShippedSummary> {
    const model = new ChatOpenAI({
      apiKey: this.apiKey,
      model: this.modelId,
      temperature: 0.2,
      maxTokens: 4000,
      configuration: { baseURL: OPENROUTER_BASE_URL },
      modelKwargs: {
        response_format: {
          type: "json_schema",
          json_schema: { name: "shipped_summary", strict: true, schema: SHIPPED_JSON_SCHEMA },
        },
        provider: { require_parameters: true, data_collection: "deny" },
      },
    });
    this.progress("Summarizing what you shipped (OpenRouter)…");
    const basePrompt = [
      "Summarize what was shipped, grouping related pull requests into themes.",
      "Input is grouped by merge month and repository (repo-N aliases). Each PR has a ref like p12.",
      "",
      JSON.stringify(groups, null, 2),
      "",
      "Instructions:",
      "- One entry per theme. Related PRs (same feature/fix/thread of work) SHOULD be combined into a single entry instead of one entry per PR.",
      "- description: one or two general sentences on what shipped in this theme; mention roughly how many PRs it covers.",
      "- month and repository must exactly match the group each PR belongs to.",
      "- prIds: the refs of the PRs in this theme. Use each ref at most once across all entries, and only refs from the same month/repository group. Split a large group into several theme entries rather than one entry with hundreds of refs.",
      "- Return ONLY JSON matching the schema.",
      ...(opts.correction ? ["", "## Correction required", opts.correction] : []),
    ].join("\n");

    let prompt = basePrompt;
    let lastError: unknown = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await model.invoke([
          {
            role: "system",
            content:
              "You summarize merged pull requests into a concise shipped-work timeline. " +
              "Use only the PRs provided, group related ones, and reference them by their ref ids.",
          },
          { role: "user", content: prompt },
        ]);
        const text = typeof res.content === "string" ? res.content : JSON.stringify(res.content);
        return ShippedSummarySchema.parse(JSON.parse(extractJson(text)));
      } catch (err) {
        lastError = err;
        const msg = err instanceof Error ? err.message.slice(0, 600) : String(err);
        this.progress(`Shipped summarization attempt ${attempt + 1} failed: ${msg.slice(0, 200)}`);
        prompt =
          `${basePrompt}\n\n## Correction required\n` +
          `Your previous response failed validation with this error:\n${msg}\n` +
          `Return ONLY corrected JSON matching the schema, using only refs from the input groups.`;
      }
    }
    throw lastError instanceof Error ? lastError : new Error("Shipped summarization failed");
  }
}

function extractJson(text: string): string {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fenced) return fenced[1];
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  return start >= 0 && end > start ? text.slice(start, end + 1) : text;
}

/** Drop findings citing unknown evidence; downgrade findings left with no evidence. */
export function validateFindings(findings: Findings, evidence: EvidenceItem[]): Findings {
  const known = new Set(evidence.map((e) => e.id));
  const cleanList = (list: Findings["strengths"]) =>
    list
      .map((f) => {
        const evidenceIds = (f.evidenceIds ?? []).filter((id) => known.has(id));
        return {
          ...f,
          evidenceIds,
          confidence: evidenceIds.length === 0 ? ("insufficient" as const) : f.confidence,
        };
      })
      .filter((f) => f.title.trim().length > 0)
      .slice(0, 3);
  return {
    summary: findings.summary,
    strengths: cleanList(findings.strengths),
    patternsToWatch: cleanList(findings.patternsToWatch),
    opportunities: cleanList(findings.opportunities),
    risksAndCrutches: cleanList(findings.risksAndCrutches),
  };
}

function buildPrompt(
  metrics: YearMetrics,
  evidence: EvidenceItem[],
  allowPrivateText: boolean,
): string {
  // Defense in depth: the graph already passes sanitizeMetricsForModel()
  // output, but if raw metrics ever reach this function, private free text
  // must still not be serialized into the prompt. Aliased names (repo-N, no
  // slash) pass through untouched; a real owner/repo name on a private repo
  // is replaced generically unless private text was explicitly allowed.
  const safeTopRepositories = metrics.topRepositories?.map((r) =>
    r.isPrivate && !allowPrivateText && r.repository.includes("/")
      ? { ...r, repository: "private-repository" }
      : r,
  );
  const safeFeedbackThemes = metrics.feedbackThemes?.map((t) =>
    t.exampleIsPrivate && !allowPrivateText ? { ...t, example: "" } : t,
  );
  const evidenceLines = evidence
    .map(
      (e) =>
        `- ${e.id} [${e.kind}] ${e.title}${e.snippet ? ` — "${e.snippet}"` : ""}${e.url ? ` (${e.url})` : ""}`,
    )
    .join("\n");

  return [
    "Write an evidence-linked year-in-review from the data below.",
    "",
    "## Deterministic metrics (computed locally — trust these numbers)",
    JSON.stringify(
      {
        totals: metrics.totals,
        pullRequestSize: metrics.pullRequestSize,
        timeToMerge: metrics.timeToMerge,
        feedbackReceived: metrics.feedbackReceived,
        reviewStyle: metrics.reviewStyle,
        commitHygiene: metrics.commitHygiene,
        monthly: metrics.monthly,
        halves: metrics.halves,
        topRepositories: safeTopRepositories,
        languages: metrics.languages,
        feedbackThemes: safeFeedbackThemes,
        coverage: metrics.coverage,
      },
      null,
      2,
    ),
    "",
    "## Evidence (cite these EV ids; repo names are pseudonymized and URLs omitted)",
    evidenceLines || "(none)",
    "",
    "## Instructions",
    "- summary: 2-4 sentences on the year, grounded in the totals.",
    "- strengths: up to 3, each citing evidence.",
    "- patternsToWatch: recurring feedback themes and process patterns. Frame as 'reviewers frequently raised X', NOT 'you repeatedly make X errors'.",
    "- opportunities: concrete, measurable next steps tied to evidence (e.g. target median PR size).",
    "- risksAndCrutches: habits that may compound (oversized PRs, unresolved threads, review bottlenecks) — only if evidenced.",
    "- If evidence is thin in a category, return an empty array or one 'insufficient confidence' finding. Do not pad.",
    "- Every finding needs at least one evidenceId from the list above.",
  ].join("\n");
}

/** Deterministic findings used when AI is disabled/unavailable/thin. */
export function deterministicFindings(metrics: YearMetrics, evidence: EvidenceItem[]): Findings {
  const find = (key: string) => evidence.find((e) => e.kind === "metric" && e.meta.key === key)?.id;
  const ev = (key: string) => (find(key) ? [find(key)!] : []);
  const pct = (v: number | null) => (v === null ? "n/a" : `${Math.round(v * 100)}%`);

  const strengths: Findings["strengths"] = [];
  const patterns: Findings["patternsToWatch"] = [];
  const opportunities: Findings["opportunities"] = [];
  const risks: Findings["risksAndCrutches"] = [];

  if (metrics.totals.pullRequestsMerged >= 5) {
    strengths.push({
      title: `${metrics.totals.pullRequestsMerged} PRs merged`,
      detail: `You merged ${metrics.totals.pullRequestsMerged} pull requests${metrics.totals.mergeRate !== null ? ` (merge rate ${pct(metrics.totals.mergeRate)})` : ""} and were active on ${metrics.totals.activeDays} days.`,
      evidenceIds: ev("pr-merge-rate"),
      confidence: "strong",
      suggestedAction: "Keep opting into reviews on other people's PRs to widen this further.",
    });
  }
  if (metrics.totals.reviewsFetched >= 10) {
    strengths.push({
      title: "Active reviewer",
      detail: `You reviewed PRs across ${metrics.totals.uniquePrsReviewed} unique pull requests (${metrics.totals.reviewsFetched} review contributions fetched).`,
      evidenceIds: ev("reviews-given"),
      confidence: "strong",
      suggestedAction: "Continue — review breadth is a force multiplier for the team.",
    });
  }
  if ((metrics.pullRequestSize.largeOrXlShare ?? 0) < 0.25 && metrics.totals.pullRequestsOpened >= 10) {
    strengths.push({
      title: "PRs stay a manageable size",
      detail: `Only ${pct(metrics.pullRequestSize.largeOrXlShare)} of your PRs are ≥500 changed lines; median is ${metrics.pullRequestSize.medianLines} lines.`,
      evidenceIds: ev("pr-size"),
      confidence: "emerging",
      suggestedAction: "Hold this line — small PRs review faster.",
    });
  }

  for (const theme of metrics.feedbackThemes.slice(0, 2)) {
    const themeEvidence = evidence.find(
      (e) => e.kind === "feedback-theme" && e.meta.theme === theme.theme,
    );
    patterns.push({
      title: `Reviewers often raised “${theme.theme}”`,
      detail: `Review comments on your PRs mentioned ${theme.theme} at least ${theme.count} times. Example: “${theme.example.slice(0, 180)}”. This describes reviewer feedback, not proven repeated errors.`,
      evidenceIds: themeEvidence ? [themeEvidence.id] : [],
      confidence: theme.count >= 5 ? "strong" : "emerging",
      suggestedAction: `Add a personal checklist item for ${theme.theme} before requesting review.`,
    });
  }

  if ((metrics.pullRequestSize.largeOrXlShare ?? 0) >= 0.3 && metrics.totals.pullRequestsOpened >= 10) {
    patterns.push({
      title: "Many large PRs",
      detail: `${pct(metrics.pullRequestSize.largeOrXlShare)} of your PRs change ≥500 lines (median ${metrics.pullRequestSize.medianLines}, p90 ${metrics.pullRequestSize.p90Lines}). Large PRs tend to get slower, shallower reviews.`,
      evidenceIds: ev("pr-size"),
      confidence: "strong",
      suggestedAction: "Split the next few large PRs into stacked, independently reviewable pieces; aim median < 300 lines.",
    });
    risks.push({
      title: "Large PRs as a crutch",
      detail: "Reaching for one big PR works until review latency and rework compound — especially when feedback threads stay unresolved.",
      evidenceIds: ev("pr-size"),
      confidence: "emerging",
      suggestedAction: "Track your ≥500-line share monthly; treat >30% as a smell.",
    });
  }

  if (metrics.feedbackReceived.unresolvedThreads >= 5) {
    patterns.push({
      title: "Unresolved review threads",
      detail: `${metrics.feedbackReceived.unresolvedThreads} review threads on your PRs are neither resolved nor outdated.`,
      evidenceIds: ev("feedback-received"),
      confidence: "emerging",
      suggestedAction: "Sweep unresolved threads weekly; resolve with a reply even when fixed in a later commit.",
    });
  }

  if (metrics.commitHygiene.sampled >= 20 && (metrics.commitHygiene.wipShare ?? 0) >= 0.05) {
    patterns.push({
      title: "WIP-style commit messages",
      detail: `${pct(metrics.commitHygiene.wipShare)} of sampled commit messages look like WIP/tmp placeholders (${metrics.commitHygiene.sampled} sampled).`,
      evidenceIds: ev("commit-hygiene"),
      confidence: "emerging",
      suggestedAction: "Squash or reword before merge so history explains itself.",
    });
  }

  if (metrics.totals.pullRequestsOpened >= 10 && metrics.totals.reviewsFetched < metrics.totals.pullRequestsOpened / 2) {
    opportunities.push({
      title: "Review more than you ship",
      detail: `You opened ${metrics.totals.pullRequestsOpened} PRs but fetched reviews are about ${metrics.totals.reviewsFetched}. Reviewing others' PRs spreads knowledge and reduces bus-factor risk.`,
      evidenceIds: ev("reviews-given"),
      confidence: "emerging",
      suggestedAction: "Aim for roughly one review per PR you open.",
    });
  }
  if (metrics.timeToMerge.medianHours !== null && metrics.timeToMerge.medianHours > 72 && metrics.timeToMerge.sample >= 10) {
    opportunities.push({
      title: "Long time-to-merge",
      detail: `Median time-to-merge is ${metrics.timeToMerge.medianHours.toFixed(1)}h (p90 ${metrics.timeToMerge.p90Hours?.toFixed(1)}h) over ${metrics.timeToMerge.sample} PRs.`,
      evidenceIds: ev("time-to-merge"),
      confidence: "emerging",
      suggestedAction: "Shrink PR size and add a draft→ready checklist; long cycles often start with oversized diffs.",
    });
  }
  if (strengths.length === 0 && metrics.totals.pullRequestsOpened > 0) {
    opportunities.push({
      title: "More signal needed",
      detail: "There wasn't enough volume this year for strong qualitative conclusions. The metrics above still describe your activity accurately.",
      evidenceIds: ev("pr-merge-rate"),
      confidence: "insufficient",
      suggestedAction: "Re-run after a busier quarter.",
    });
  }

  const summaryParts = [
    `${metrics.totals.pullRequestsOpened} PRs opened (${metrics.totals.pullRequestsMerged} merged), ${metrics.totals.reviewsFetched} reviews given, ${metrics.totals.issuesOpened} issues, active on ${metrics.totals.activeDays} days.`,
  ];
  if (metrics.halves.second.pullRequestsMerged > metrics.halves.first.pullRequestsMerged) {
    summaryParts.push("Merged PRs were higher in the second half than the first.");
  } else if (metrics.halves.first.pullRequestsMerged > metrics.halves.second.pullRequestsMerged) {
    summaryParts.push("Merged PRs were higher in the first half than the second.");
  }

  return {
    summary: summaryParts.join(" "),
    strengths: strengths.slice(0, 3),
    patternsToWatch: patterns.slice(0, 3),
    opportunities: opportunities.slice(0, 3),
    risksAndCrutches: risks.slice(0, 3),
  };
}
