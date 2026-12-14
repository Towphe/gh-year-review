import { describe, expect, it } from "vitest";
import { chmod, mkdtemp, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensurePrivateDir, writePrivateFile } from "../src/reporting/writePrivate.js";

const isWindows = process.platform === "win32";

describe.skipIf(isWindows)("private report file permissions", () => {
  it("creates dirs 0700 and files 0600, tightening pre-existing ones", async () => {
    const root = await mkdtemp(join(tmpdir(), "ghyr-perms-"));
    const dir = join(root, "reports", "2026");
    await ensurePrivateDir(dir);
    expect((await stat(dir)).mode & 0o777).toBe(0o700);
    expect((await stat(join(root, "reports"))).mode & 0o777).toBe(0o700);

    const file = join(dir, "gh-year-review.md");
    await writeFile(file, "old", { mode: 0o644 });
    await chmod(file, 0o644);
    expect((await stat(file)).mode & 0o777).toBe(0o644);

    await writePrivateFile(file, "new secret-ish content");
    expect((await stat(file)).mode & 0o777).toBe(0o600);
  });
});
