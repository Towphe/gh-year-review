import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Tiny on-disk cache for GitHub API responses.
 *
 * IMPORTANT: entries contain raw activity data (PR titles, review/comment
 * text, commit messages). The client layer refuses to persist responses that
 * contain private repositories, but public activity is still sensitive-ish
 * local data. Files are 0600 in a 0700 directory; entries expire after the
 * TTL and are *deleted* on access/sweep (expiry alone previously left files
 * on disk forever). Keys are hashes of (token fingerprint + query +
 * variables) — the token itself is never written.
 */
export class FileCache {
  readonly enabled: boolean;
  private readonly dir: string;
  private readonly ttlMs: number;

  constructor(opts: { enabled?: boolean; dir?: string; ttlMs?: number } = {}) {
    this.enabled = opts.enabled ?? true;
    this.ttlMs = opts.ttlMs ?? 24 * 60 * 60 * 1000;
    this.dir = opts.dir ?? join(homedir(), ".cache", "gh-year-review");
  }

  private keyFor(seed: string): string {
    return createHash("sha256").update(seed).digest("hex").slice(0, 32);
  }

  private pathFor(seed: string): string {
    return join(this.dir, `${this.keyFor(seed)}.json`);
  }

  private isExpired(savedAt: number): boolean {
    return Date.now() - savedAt > this.ttlMs;
  }

  async get<T>(seed: string): Promise<T | null> {
    if (!this.enabled) return null;
    const path = this.pathFor(seed);
    try {
      const raw = await readFile(path, "utf8");
      const parsed = JSON.parse(raw) as { savedAt: number; value: T };
      if (typeof parsed.savedAt !== "number" || this.isExpired(parsed.savedAt)) {
        // Delete, don't just ignore: expired private-ish data must not linger.
        await unlink(path).catch(() => {});
        return null;
      }
      return parsed.value;
    } catch {
      return null;
    }
  }

  async set(seed: string, value: unknown): Promise<void> {
    if (!this.enabled) return;
    try {
      await mkdir(this.dir, { recursive: true, mode: 0o700 });
      await writeFile(
        this.pathFor(seed),
        JSON.stringify({ savedAt: Date.now(), value }),
        { mode: 0o600 },
      );
    } catch {
      // cache is best-effort
    }
  }

  /** Delete expired (or corrupt) entries. Bounded scan for startup safety. */
  async cleanupExpired(maxScan = 1000): Promise<number> {
    let removed = 0;
    let names: string[];
    try {
      names = await readdir(this.dir);
    } catch {
      return 0;
    }
    for (const name of names.slice(0, maxScan)) {
      if (!name.endsWith(".json")) continue;
      const path = join(this.dir, name);
      try {
        const parsed = JSON.parse(await readFile(path, "utf8")) as { savedAt?: unknown };
        if (typeof parsed.savedAt !== "number" || this.isExpired(parsed.savedAt)) {
          await unlink(path);
          removed++;
        }
      } catch {
        await unlink(path).catch(() => {});
        removed++;
      }
    }
    return removed;
  }

  /** Delete every cache entry. Returns the number removed. */
  async clear(): Promise<number> {
    let removed = 0;
    let names: string[];
    try {
      names = await readdir(this.dir);
    } catch {
      return 0;
    }
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      try {
        await unlink(join(this.dir, name));
        removed++;
      } catch {
        // best-effort
      }
    }
    return removed;
  }
}

export function hashSeed(...parts: string[]): string {
  return createHash("sha256").update(parts.join("\0")).digest("hex");
}
