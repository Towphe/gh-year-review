import { hashSeed } from "./cache.js";

export const DEFAULT_MODEL = "deepseek/deepseek-v4.1-flash-1017";

/** Markdown chart rendering format for report charts. */
export type ChartFormat = "mermaid" | "plain-text";

export const CHART_FORMATS: ChartFormat[] = ["mermaid", "plain-text"];
export const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";
export const GITHUB_API_URL = "https://api.github.com";

export interface AppConfig {
  // Deliberately NO secret tokens here: this object travels in LangGraph
  // state, so credentials must never be fields of it. The GitHub token and
  // OpenRouter key live only in the collector/analyzer clients constructed
  // in cli.ts (outside graph state/checkpoints).
  model: string;
  year: number;
  from: string; // ISO
  to: string; // ISO
  outputDir: string;
  useAi: boolean;
  allowPrivateText: boolean;
  useCache: boolean;
  chartFormat: ChartFormat;
  /** short fingerprint so cache keys differ per token without storing it */
  tokenFingerprint: string;
}

export function yearRange(year: number, now = new Date()): { from: string; to: string } {
  const from = new Date(Date.UTC(year, 0, 1));
  const isCurrentYear = year === now.getUTCFullYear();
  const to = isCurrentYear ? now : new Date(Date.UTC(year + 1, 0, 1));
  return { from: from.toISOString(), to: to.toISOString() };
}

export function validateYear(year: number, now = new Date()): void {
  const current = now.getUTCFullYear();
  if (!Number.isInteger(year) || year < 2008 || year > current) {
    throw new Error(`--year must be between 2008 and ${current} (got ${year}).`);
  }
}

export function buildConfig(opts: {
  githubToken: string;
  openrouterApiKey?: string | null;
  model?: string;
  year?: number;
  outputDir?: string;
  noAi?: boolean;
  allowPrivateText?: boolean;
  noCache?: boolean;
  chartFormat?: ChartFormat;
}): AppConfig {
  const year = opts.year ?? new Date().getUTCFullYear();
  validateYear(year);
  const chartFormat = opts.chartFormat ?? "mermaid";
  if (!CHART_FORMATS.includes(chartFormat)) {
    throw new Error(`--chart-format must be one of: ${CHART_FORMATS.join(", ")} (got ${chartFormat}).`);
  }
  const { from, to } = yearRange(year);
  const useAi = !opts.noAi && Boolean(opts.openrouterApiKey);
  return {
    model: opts.model ?? process.env.OPENROUTER_MODEL ?? DEFAULT_MODEL,
    year,
    from,
    to,
    outputDir: opts.outputDir ?? "reports",
    useAi,
    allowPrivateText: opts.allowPrivateText ?? false,
    useCache: !opts.noCache,
    chartFormat,
    tokenFingerprint: hashSeed("gh-token", opts.githubToken).slice(0, 16),
  };
}
