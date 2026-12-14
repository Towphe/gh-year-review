import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileCache } from "../src/cache.js";
import { GitHubClient } from "../src/github/client.js";

async function tempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "ghyr-cache-"));
}

describe("FileCache expiry & clearing", () => {
  it("deletes expired entries on get instead of just ignoring them", async () => {
    const dir = await tempDir();
    const cache = new FileCache({ dir, ttlMs: 5 });
    await cache.set("seed-1", { ok: true });
    expect(await readdir(dir)).toHaveLength(1);
    await new Promise((r) => setTimeout(r, 15));
    expect(await cache.get("seed-1")).toBeNull();
    expect(await readdir(dir)).toHaveLength(0); // file actually deleted
  });

  it("cleanupExpired removes expired and corrupt files, keeps fresh ones", async () => {
    const dir = await tempDir();
    const cache = new FileCache({ dir });
    await cache.set("fresh", { v: 1 });
    await cache.set("stale", { v: 2 });
    // Backdate the stale entry beyond the TTL.
    const names = await readdir(dir);
    const contents = new Map<string, string>();
    for (const n of names) contents.set(n, await readFile(join(dir, n), "utf8"));
    for (const [n, c] of contents) {
      const parsed = JSON.parse(c);
      if (parsed.value?.v === 2) {
        await writeFile(join(dir, n), JSON.stringify({ savedAt: Date.now() - 100_000_000, value: parsed.value }));
      }
    }
    await writeFile(join(dir, "corrupt.json"), "not json{{{");

    const removed = await cache.cleanupExpired();
    expect(removed).toBe(2);
    expect(await cache.get("fresh")).toEqual({ v: 1 });
    expect(await cache.get("stale")).toBeNull();
  });

  it("clear() deletes every entry and returns the count", async () => {
    const dir = await tempDir();
    const cache = new FileCache({ dir });
    await cache.set("a", 1);
    await cache.set("b", 2);
    expect(await cache.clear()).toBe(2);
    expect(await readdir(dir)).toHaveLength(0);
    expect(await cache.clear()).toBe(0);
  });
});

function mockFetch(payload: unknown) {
  const fn = vi.fn(async () => ({
    status: 200,
    ok: true,
    headers: { get: () => null },
    text: async () => JSON.stringify(payload),
    json: async () => payload,
  }));
  vi.stubGlobal("fetch", fn);
  return fn;
}

describe("GitHubClient cache privacy", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("does not persist GraphQL responses containing private repos", async () => {
    const dir = await tempDir();
    const cache = new FileCache({ dir });
    const client = new GitHubClient("tok", { cache, fingerprint: "fp" });
    const fetchFn = mockFetch({ data: { viewer: { repository: { isPrivate: true } } } });

    await client.graphql("q", {}, "s1");
    await client.graphql("q", {}, "s1");
    expect(fetchFn).toHaveBeenCalledTimes(2); // never cached
    expect(await readdir(dir).catch(() => [])).toHaveLength(0);
  });

  it("caches public GraphQL responses (second call is a hit)", async () => {
    const dir = await tempDir();
    const cache = new FileCache({ dir });
    const client = new GitHubClient("tok", { cache, fingerprint: "fp" });
    const fetchFn = mockFetch({ data: { viewer: { login: "dev" } } });

    await client.graphql("q", {}, "s1");
    await client.graphql("q", {}, "s1");
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("never caches REST calls with a private: seed, caches public ones", async () => {
    const dir = await tempDir();
    const cache = new FileCache({ dir });
    const client = new GitHubClient("tok", { cache, fingerprint: "fp" });
    const fetchFn = mockFetch([{ sha: "x" }]);

    await client.rest("/repos/a/b/commits", "private:commits:a/b:1");
    await client.rest("/repos/a/b/commits", "private:commits:a/b:1");
    expect(fetchFn).toHaveBeenCalledTimes(2);

    await client.rest("/repos/a/b/commits", "commits:a/b:1");
    await client.rest("/repos/a/b/commits", "commits:a/b:1");
    expect(fetchFn).toHaveBeenCalledTimes(3); // public: one extra fetch, then hit
  });
});
