import { chmod, mkdir, writeFile } from "node:fs/promises";

/**
 * Reports can contain private repository names, PR titles, reviewer
 * comments, and commit messages — treat them like the sensitive data they
 * are. Default umask would otherwise create 0755 dirs / 0644 files, readable
 * by other local users on shared machines.
 *
 * `mode` on mkdir/writeFile only applies at creation time, so we chmod
 * afterwards as well to tighten pre-existing files/dirs from earlier runs.
 */
export async function ensurePrivateDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700).catch(() => {
    // best-effort (e.g. platforms without POSIX modes)
  });
}

export async function writePrivateFile(path: string, content: string): Promise<void> {
  await writeFile(path, content, { encoding: "utf8", mode: 0o600 });
  await chmod(path, 0o600).catch(() => {});
}
