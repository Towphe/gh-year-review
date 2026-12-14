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
  summarizeShipped?(groups: ShippedModelGroup[]): Promise<ShippedSummary>;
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
    // deterministic local summaries — never dropped.
    if (cfg.useAi && hasSufficientActivity(state.metrics)) {
      try {
        const analyzer = deps.createAnalyzer ? deps.createAnalyzer(cfg) : null;
        if (analyzer?.summarizeShipped) {
          const { modelGroups, refMap } = buildModelGroups(groups, {
            allowPrivateText: cfg.allowPrivateText,
          });
          if (modelGroups.length > 0) {
            const summary = await analyzer.summarizeShipped(modelGroups);
            return { shipped: applyAiEntries(groups, modelGroups, summary, refMap) };
          }
        }
      } catch (err) {
        progress(
          `Shipped summarization unavailable (${err instanceof Error ? err.message.slice(0, 160) : String(err)}). Using deterministic summaries.`,
        );
        return {
          shipped: deterministicTimeline(groups),
          warnings: [`Shipped summarization fell back to deterministic summaries: ${err instanceof Error ? err.message.slice(0, 200) : String(err)}`],
        };
      }
    }
    return { shipped: deterministicTimeline(groups) };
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
