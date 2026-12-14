import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Tiny on-disk cache for sanitized GitHub API responses.
 * Keys are hashes of (token fingerprint + query + variables) — the token
 * itself is never written. Responses from private repos are only cached
 * when `enabled`, and callers may disable the cache entirely (`--no-cache`).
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

  async get<T>(seed: string): Promise<T | null> {
    if (!this.enabled) return null;
    try {
      const raw = await readFile(join(this.dir, `${this.keyFor(seed)}.json`), "utf8");
      const parsed = JSON.parse(raw) as { savedAt: number; value: T };
      if (Date.now() - parsed.savedAt > this.ttlMs) return null;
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
        join(this.dir, `${this.keyFor(seed)}.json`),
        JSON.stringify({ savedAt: Date.now(), value }),
        { mode: 0o600 },
      );
    } catch {
      // cache is best-effort
    }
  }
}

export function hashSeed(...parts: string[]): string {
  return createHash("sha256").update(parts.join("\0")).digest("hex");
}
