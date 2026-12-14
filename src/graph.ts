import { Annotation, END, START, StateGraph } from "@langchain/langgraph";
import type { AppConfig } from "./config.js";
import type {
  CollectedActivity,
  EvidenceItem,
  Findings,
  ShippedModelGroup,
  ShippedSummary,
  ShippedTimeline,
} from "./models.js";
import {
  applyAiEntries,
  buildModelGroups,
  buildShippedGroups,
  deterministicTimeline,
} from "./analysis/shipped.js";
import type { YearMetrics } from "./analysis/metrics.js";
import { computeMetrics } from "./analysis/metrics.js";
import { buildEvidence, sanitizeMetricsForModel, toModelPayload } from "./analysis/evidence.js";
import { deterministicFindings, validateFindings } from "./analysis/openrouter.js";
import { GitHubCollector } from "./github/collector.js";
import type { GitHubClientLike } from "./github/client.js";
import type { GitHubClient } from "./github/client.js";

export const GraphState = Annotation.Root({
  config: Annotation<AppConfig>,
  activity: Annotation<CollectedActivity | undefined>,
  metrics: Annotation<YearMetrics | undefined>,
  evidence: Annotation<EvidenceItem[] | undefined>,
  findings: Annotation<Findings | undefined>,
  shipped: Annotation<ShippedTimeline | undefined>,
  aiUsed: Annotation<boolean>,
  warnings: Annotation<string[]>({
    reducer: (a, b) => [...a, ...b],
    default: () => [],
  }),
});

export type GraphStateType = typeof GraphState.State;

export interface AnalyzerLike {
  analyze(m: YearMetrics, e: EvidenceItem[]): Promise<Findings>;
  summarizeShipped?(groups: ShippedModelGroup[], opts?: { correction?: string }): Promise<ShippedSummary>;
}

export interface GraphDeps {
  collector: GitHubCollector;
  createAnalyzer?: (config: AppConfig) => AnalyzerLike | null;
  progress?: (m: string) => void;
}

/**
 * Deterministic LangGraph pipeline (not an autonomous multi-agent system):
 *
 * authenticate/identity is folded into collection (the summary query
 * resolves `viewer`), then:
 *   collect → metrics → evidence → (AI | deterministic fallback) → validate
 *
 * Secrets live in the collector/analyzer clients, never in graph state.
 */
/** Thin-data guard shared by findings analysis and shipped summarization. */
export function hasSufficientActivity(metrics: YearMetrics | undefined): boolean {
  if (!metrics) return false;
  const total =
    metrics.totals.pullRequestsOpened +
    metrics.totals.reviewsFetched +
    metrics.totals.commitMessagesFetched +
    metrics.totals.issuesOpened;
  return total >= 10;
}

export function buildGraph(deps: GraphDeps) {
  const progress = deps.progress ?? (() => {});

  async function collectNode(state: GraphStateType) {
    progress(`Collecting your ${state.config.year} GitHub activity…`);
    const activity = await deps.collector.collect(state.config.from, state.config.to);
    progress(
      `Collected ${activity.pullRequests.length} PRs, ${activity.reviewsGiven.length} reviews, ${activity.commits.length} commit messages.`,
    );
    return { activity };
  }

  async function metricsNode(state: GraphStateType) {
    progress("Computing metrics…");
    const metrics = computeMetrics(state.activity!);
    const evidence = buildEvidence(state.activity!, metrics);
    return { metrics, evidence };
  }

  async function shippedNode(state: GraphStateType) {
    const cfg = state.config;
    if (!cfg.verbose) return { shipped: { entries: [] } as ShippedTimeline };
    const groups = buildShippedGroups(state.activity!.pullRequests);
    if (groups.length === 0) return { shipped: { entries: [] } as ShippedTimeline };

    // AI summarization is best-effort per group: private groups (by default),
    // oversized inputs, invalid model output, or any failure fall back to
    // deterministic local summaries — never dropped. Crucially, *why* a group
    // fell back is recorded in timeline.diagnostics (and surfaced as warnings
    // / report coverage lines), so "deterministic wording despite AI being
    // enabled" is explainable rather than silent.
    const reasons: string[] = [];
    const terminalWarnings: string[] = [];
    let aiAttempted = false;
    const addReason = (r: string) => {
      if (!reasons.includes(r)) reasons.push(r);
    };
    const finish = (timeline: ShippedTimeline) => ({
      shipped: {
        entries: timeline.entries,
        diagnostics: { aiAttempted, reasons },
      } as ShippedTimeline,
      ...(terminalWarnings.length ? { warnings: terminalWarnings } : {}),
    });
    const errText = (err: unknown) =>
      err instanceof Error ? err.message.slice(0, 200) : String(err).slice(0, 200);

    if (!cfg.useAi) return finish(deterministicTimeline(groups));

    if (!hasSufficientActivity(state.metrics)) {
      addReason("activity below the AI threshold (<10 items); shipped summaries are deterministic");
      terminalWarnings.push(
        "Shipped summaries are deterministic: activity below the AI threshold (<10 items).",
      );
      return finish(deterministicTimeline(groups));
    }

    const privateGroups = groups.filter((g) => g.isPrivate && !cfg.allowPrivateText);
    if (privateGroups.length > 0) {
      addReason(
        `${privateGroups.length} private repositor${privateGroups.length === 1 ? "y group" : "y groups"} summarized locally — private text is excluded from AI unless --allow-private-text is passed`,
      );
      terminalWarnings.push(
        `Shipped: ${privateGroups.length} private group(s) used deterministic summaries (private text excluded from AI; pass --allow-private-text to include them).`,
      );
    }

    const eligible = groups.filter((g) => !g.isPrivate || cfg.allowPrivateText);
    const eligiblePrs = eligible.reduce((s, g) => s + g.prs.length, 0);
    if (eligible.length > 60 || eligiblePrs > 300) {
      addReason("shipped input exceeds the AI budget (>60 groups or >300 PRs); deterministic summaries used");
      terminalWarnings.push(
        "Shipped summaries are deterministic: shipped input exceeds the AI budget (>60 groups or >300 PRs).",
      );
      return finish(deterministicTimeline(groups));
    }
    if (eligible.length === 0) {
      // Everything shipped was private and excluded above — reason recorded.
      return finish(deterministicTimeline(groups));
    }

    try {
      const analyzer = deps.createAnalyzer ? deps.createAnalyzer(cfg) : null;
      if (!analyzer?.summarizeShipped) {
        addReason("AI analyzer unavailable for shipped summarization; deterministic summaries used");
        return finish(deterministicTimeline(groups));
      }
      const { modelGroups, refMap } = buildModelGroups(groups, {
        allowPrivateText: cfg.allowPrivateText,
      });
      if (modelGroups.length === 0) return finish(deterministicTimeline(groups));

      aiAttempted = true;
      let summary = await analyzer.summarizeShipped(modelGroups);
      let timeline = applyAiEntries(groups, modelGroups, summary, refMap);

      // If the model produced no usable entries — either an empty entries
      // list, or every entry failed ref/group validation — retry once with
      // that fact fed back before giving up. (An empty-but-valid response
      // previously fell through silently with no diagnostic reason.)
      const hasAiEntries = (t: ShippedTimeline) => t.entries.some((e) => e.source === "ai");
      if (!hasAiEntries(timeline)) {
        const firstWasEmpty = summary.entries.length === 0;
        try {
          const retrySummary = await analyzer.summarizeShipped(modelGroups, {
            correction: firstWasEmpty
              ? "Your previous response returned no entries. Return at least one entry per month/repository group, using only refs from the supplied groups (each ref at most once, only within its own group)."
              : "Your previous response's prIds did not validate: every ref must exist in the input groups, belong to the entry's own month/repository group, and be used at most once. Return corrected entries using only valid refs from the matching group.",
          });
          const retryTimeline = applyAiEntries(groups, modelGroups, retrySummary, refMap);
          if (hasAiEntries(retryTimeline)) {
            timeline = retryTimeline;
            summary = retrySummary;
          } else if (retrySummary.entries.length === 0) {
            addReason("AI returned no shipped entries after retry; deterministic summaries used");
            terminalWarnings.push(
              "Shipped: AI returned no shipped entries after retry; deterministic summaries used.",
            );
          } else {
            addReason("AI shipped response did not validate after retry; deterministic summaries used for uncovered PRs");
            terminalWarnings.push(
              "Shipped: AI grouping response failed validation after retry; deterministic summaries used where uncovered.",
            );
          }
        } catch (retryErr) {
          addReason(`AI shipped summarization failed: ${errText(retryErr)}`);
          terminalWarnings.push(
            `Shipped summarization fell back to deterministic summaries: ${errText(retryErr)}`,
          );
          return finish(deterministicTimeline(groups));
        }
      }

      // Partial coverage: eligible groups with deterministic entries that the
      // model simply didn't cover (or whose entries were rejected).
      const eligibleKeys = new Set(eligible.map((g) => `${g.month}\u0000${g.repository}`));
      const partialDeterministic = timeline.entries.some(
        (e) => e.source === "deterministic" && eligibleKeys.has(`${e.month}\u0000${e.repository}`),
      );
      if (partialDeterministic && hasAiEntries(timeline)) {
        addReason("some PRs were not covered by valid AI entries and used deterministic summaries");
      }
      return finish(timeline);
    } catch (err) {
      progress(`Shipped summarization unavailable (${errText(err)}). Using deterministic summaries.`);
      addReason(`AI shipped summarization failed: ${errText(err)}`);
      terminalWarnings.push(`Shipped summarization fell back to deterministic summaries: ${errText(err)}`);
      return finish(deterministicTimeline(groups));
    }
  }

  function routeAfterMetrics(state: GraphStateType): "analyze" | "deterministic" {
    if (!state.config.useAi) return "deterministic";
    // too thin for meaningful AI commentary
    return hasSufficientActivity(state.metrics) ? "analyze" : "deterministic";
  }

  async function analyzeNode(state: GraphStateType) {
    const cfg = state.config;
    const metrics = state.metrics!;
    const evidence = state.evidence!;
    try {
      // The analyzer (and its API key) is constructed by the caller and
      // injected here — credentials never enter graph state. See GraphDeps.
      const analyzer = deps.createAnalyzer ? deps.createAnalyzer(cfg) : null;
      if (!analyzer) throw new Error("OpenRouter analyzer unavailable");
      const payload = toModelPayload(evidence, state.activity!.profile.login, {
        allowPrivateText: cfg.allowPrivateText,
      });
      // CRITICAL: the prompt also serializes parts of `metrics` verbatim
      // (topRepositories, feedbackThemes). Only the sanitized projection may
      // reach the model — raw metrics still go to deterministic findings
      // below, which stay local.
      const modelMetrics = sanitizeMetricsForModel(metrics, payload.repoMap, {
        allowPrivateText: cfg.allowPrivateText,
      });
      const raw = await analyzer.analyze(modelMetrics, payload.evidence);
      const findings = validateFindings(raw, payload.evidence);
      return { findings, aiUsed: true };
    } catch (err) {
      progress(
        `AI analysis unavailable (${err instanceof Error ? err.message.slice(0, 160) : String(err)}). Falling back to deterministic findings.`,
      );
      return {
        findings: deterministicFindings(metrics, evidence),
        aiUsed: false,
        warnings: [`AI analysis fell back to deterministic findings: ${err instanceof Error ? err.message.slice(0, 200) : String(err)}`],
      };
    }
  }

  async function deterministicNode(state: GraphStateType) {
    return { findings: deterministicFindings(state.metrics!, state.evidence!), aiUsed: false };
  }

  const graph = new StateGraph(GraphState)
    .addNode("collect", collectNode)
    .addNode("computeMetrics", metricsNode)
    .addNode("summarizeShipped", shippedNode)
    .addNode("analyze", analyzeNode)
    .addNode("deterministic", deterministicNode)
    .addEdge(START, "collect")
    .addEdge("collect", "computeMetrics")
    .addEdge("computeMetrics", "summarizeShipped")
    .addConditionalEdges("summarizeShipped", routeAfterMetrics, {
      analyze: "analyze",
      deterministic: "deterministic",
    })
    .addEdge("analyze", END)
    .addEdge("deterministic", END);

  return graph.compile();
}

export type { GitHubClient, GitHubClientLike };
