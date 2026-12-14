import type { PullRequestActivity, ShippedMatrix, ShippedMatrixRow } from "../models.js";
import { emptyShippedMatrix } from "../models.js";

/**
 * "What you shipped" matrix: merged PRs counted by merge month x repository.
 *
 * Deliberately deterministic and local: no LLM involvement, no summarization,
 * no privacy filtering needed (the matrix never leaves the machine — real
 * repository names appear only in the local report). "Shipped" == merged,
 * bucketed by the month of `mergedAt`; open and closed-unmerged PRs are
 * excluded.
 */
export function buildShippedMatrix(pullRequests: PullRequestActivity[]): ShippedMatrix {
  const monthsSet = new Set<string>();
  const byRepo = new Map<string, { repository: string; isPrivate: boolean; byMonth: Map<string, number> }>();

  for (const pr of pullRequests) {
    if (!pr.merged || !pr.mergedAt) continue;
    const month = pr.mergedAt.slice(0, 7);
    monthsSet.add(month);
    let row = byRepo.get(pr.repository);
    if (!row) {
      row = { repository: pr.repository, isPrivate: pr.isPrivate, byMonth: new Map() };
      byRepo.set(pr.repository, row);
    }
    row.isPrivate = row.isPrivate || pr.isPrivate;
    row.byMonth.set(month, (row.byMonth.get(month) ?? 0) + 1);
  }

  if (monthsSet.size === 0) return emptyShippedMatrix();

  const months = [...monthsSet].sort();
  const rows: ShippedMatrixRow[] = [...byRepo.values()].map((r) => {
    const counts = months.map((m) => r.byMonth.get(m) ?? 0);
    return {
      repository: r.repository,
      isPrivate: r.isPrivate,
      counts,
      total: counts.reduce((s, n) => s + n, 0),
    };
  });
  rows.sort((a, b) => b.total - a.total || a.repository.localeCompare(b.repository));

  const totals = months.map((_, i) => rows.reduce((s, r) => s + r.counts[i], 0));
  return { months, rows, totals, grandTotal: totals.reduce((s, n) => s + n, 0) };
}
