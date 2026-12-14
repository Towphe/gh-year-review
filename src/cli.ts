#!/usr/bin/env node
import { Command, Option } from "commander";
import { createInterface } from "node:readline";
import { join } from "node:path";
import { ensurePrivateDir, writePrivateFile } from "./reporting/writePrivate.js";
import { emptyShippedMatrix } from "./models.js";
import { buildConfig, DEFAULT_MODEL } from "./config.js";
import { FileCache } from "./cache.js";
import { GitHubClient } from "./github/client.js";
import { GitHubCollector } from "./github/collector.js";
import { buildGraph } from "./graph.js";
import { OpenRouterAnalyzer } from "./analysis/openrouter.js";
import { renderMarkdown, toReportJson } from "./reporting/markdown.js";
import { GitHubApiError } from "./github/client.js";

/** Masked line prompt on TTYs; plain line read otherwise (pipes/tests). */
async function promptHidden(prompt: string): Promise<string> {
  const input = process.stdin;
  const output = process.stdout;
  output.write(prompt);
  if (!input.isTTY) {
    const rl = createInterface({ input, output: undefined as never });
    const line = await new Promise<string>((resolve) => {
      rl.once("line", (l) => resolve(l));
      rl.once("close", () => resolve(""));
    });
    rl.close();
    return line.trim();
  }
  // TTY: raw mode only — deliberately NO readline interface here, because a
  // readline created with `output` echoes the typed characters in plaintext,
  // which would defeat the hidden prompt.
  return await new Promise<string>((resolve) => {
    let value = "";
    let settled = false;
    const cleanup = () => {
      input.removeListener("data", onData);
      input.setRawMode?.(false);
      input.pause();
    };
    const onData = (buf: Buffer) => {
      if (settled) return;
      // Iterate per character so a pasted token arriving as one chunk works.
      for (const ch of buf.toString()) {
        if (ch === "\x1b") break; // swallow escape sequences (arrow keys etc.)
        if (ch === "\r" || ch === "\n" || ch === "\x04") {
          settled = true;
          cleanup();
          output.write("\n");
          resolve(value);
          return;
        } else if (ch === "\x03") {
          settled = true;
          cleanup();
          output.write("\n");
          process.exit(130);
        } else if (ch === "\x7f" || ch === "\b") {
          if (value.length) {
            value = value.slice(0, -1);
            output.write("\b \b");
          }
        } else if (ch >= " " && ch <= "~") {
          value += ch;
          output.write("*");
        }
        // Ignore other control/escape sequences (also swallows escape
        // sequences for arrow keys etc., which arrive as multi-char chunks).
      }
    };
    input.setRawMode?.(true);
    input.resume();
    input.on("data", onData);
  });
}

async function main() {
  const program = new Command();
  program
    .name("gh-year-review")
    .description(
      "Your GitHub year in review: pull commits, PRs, reviews and issues for a year, " +
        "compute trends locally, and get evidence-linked strengths, patterns to watch, " +
        "opportunities and risks — with LangGraph + OpenRouter (DeepSeek V4.1 Flash 1017).",
    )
    .argument("[year]", "Year to review (default: current year)", (v: string) => {
      const n = Number(v);
      if (!Number.isInteger(n)) throw new Error(`Invalid year: ${v}`);
      return n;
    })
    .option("--year <year>", "Year to review (overrides positional)", (v: string) => Number(v))
    .option("--output <dir>", "Output directory for reports", "reports")
    .option("--model <id>", `OpenRouter model id (default: ${DEFAULT_MODEL})`)
    .option("--no-ai", "Skip OpenRouter analysis; use deterministic findings only")
    .option("--allow-private-text", "Allow private-repo free text (snippets) in the AI payload. By default only metrics + public/redacted samples are sent.")
    .option("--no-cache", "Do not read or write the local API-response cache")
    .option("--refresh", "Ignore cached responses for this run")
    .option("--clear-cache", "Delete all cached GitHub API responses and exit (no token needed)")
    .addOption(
      new Option("--chart-format <format>", "Chart format for report charts (time-to-merge distribution)")
        .choices(["mermaid", "plain-text"])
        .default("mermaid"),
    )
    .action(async (positionalYear: number | undefined, opts: Record<string, any>) => {
      const year = opts.year ?? positionalYear ?? new Date().getUTCFullYear();

      if (opts.clearCache) {
        const cacheDir = new FileCache({ enabled: true });
        const removed = await cacheDir.clear();
        console.log(`Cleared ${removed} cached response(s).`);
        return;
      }

      let token = process.env.GITHUB_TOKEN ?? "";
      if (!token) {
        token = await promptHidden("GitHub personal access token (hidden): ");
      }
      if (!token) {
        console.error(
          "No GitHub token provided. Set GITHUB_TOKEN, or paste one at the prompt.\n" +
            "A read-only fine-grained token works for public + selected repos; " +
            "for full private history use a classic token with repo + read:user scopes.",
        );
        process.exitCode = 2;
        return;
      }

      const cacheEnabled = opts.cache !== false;
      const openrouterApiKey = process.env.OPENROUTER_API_KEY ?? null;
      const config = buildConfig({
        githubToken: token,
        openrouterApiKey,
        model: opts.model,
        year,
        outputDir: opts.output,
        noAi: opts.ai === false,
        allowPrivateText: Boolean(opts.allowPrivateText),
        noCache: !cacheEnabled || Boolean(opts.refresh),
        chartFormat: opts.chartFormat,
      });

      if (!opts.refresh && cacheEnabled) {
        // cache is on by default; --refresh only skips reads this run (config.useCache false when set)
      }

      const progress = (m: string) => console.error(`  · ${m}`);
      if (config.useAi) {
        console.error(`gh-year-review ${config.year} · model ${config.model}`);
      } else if (opts.ai !== false && !process.env.OPENROUTER_API_KEY) {
        console.error("No OPENROUTER_API_KEY set — using deterministic analysis only (set the key or pass --no-ai to silence this).");
      }

      const cache = new FileCache({ enabled: config.useCache });
      if (config.useCache) await cache.cleanupExpired(); // sweep stale entries at startup
      const client = new GitHubClient(token, { cache, fingerprint: config.tokenFingerprint });
      const collector = new GitHubCollector(client, progress);
      // Analyzer + key are constructed here, outside graph state.
      const graph = buildGraph({
        collector,
        progress,
        createAnalyzer: (cfg) =>
          cfg.useAi && openrouterApiKey
            ? new OpenRouterAnalyzer(openrouterApiKey, cfg.model, progress, cfg.allowPrivateText)
            : null,
      });

      let final;
      try {
        final = await graph.invoke({ config, aiUsed: false, warnings: [] });
      } catch (err) {
        if (err instanceof GitHubApiError) {
          console.error(`\n✗ ${err.message}`);
        } else {
          console.error(`\n✗ Failed: ${err instanceof Error ? err.message : String(err)}`);
        }
        process.exitCode = 1;
        return;
      }

      const { activity, metrics, evidence, findings, shipped } = final;
      if (!activity || !metrics || !evidence || !findings) {
        console.error("✗ Analysis produced no result.");
        process.exitCode = 1;
        return;
      }

      const markdown = renderMarkdown({
        activity,
        metrics,
        evidence,
        findings,
        year,
        model: final.aiUsed ? config.model : null,
        shipped: shipped ?? emptyShippedMatrix(),
        chartFormat: config.chartFormat,
      });
      const json = toReportJson({
        activity,
        metrics,
        evidence,
        findings,
        year,
        model: final.aiUsed ? config.model : null,
        aiUsed: final.aiUsed,
        shipped: shipped ?? emptyShippedMatrix(),
        chartFormat: config.chartFormat,
      });

      const outDir = join(config.outputDir, String(year));
      // Reports contain private activity detail — owner-only permissions.
      await ensurePrivateDir(config.outputDir);
      await ensurePrivateDir(outDir);
      const mdPath = join(outDir, "gh-year-review.md");
      const jsonPath = join(outDir, "gh-year-review.json");
      await writePrivateFile(mdPath, markdown);
      await writePrivateFile(jsonPath, `${JSON.stringify(json, null, 2)}\n`);

      const t = metrics.totals;
      console.log("");
      console.log(`@${activity.profile.login} — ${year}`);
      console.log(`  PRs ${t.pullRequestsOpened} opened · ${t.pullRequestsMerged} merged · ${t.reviewsFetched} reviews given · ${t.issuesOpened} issues · active ${t.activeDays} days`);
      if (findings.summary) console.log(`  ${findings.summary}`);
      console.log("");
      console.log(`  Report:  ${mdPath}`);
      console.log(`  Data:    ${jsonPath}`);
      if (client.lastRateLimit) {
        console.log(`  GitHub rate limit: ${client.lastRateLimit.remaining}/${client.lastRateLimit.limit} remaining`);
      }
      if (final.warnings?.length) {
        console.log("");
        console.log("  Warnings:");
        for (const w of final.warnings) console.log(`    - ${w}`);
      }
    });

  await program.parseAsync(process.argv);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
