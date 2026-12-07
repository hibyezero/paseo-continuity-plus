import { lstat, mkdir, realpath, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";

export const CONTINUITY_DIR_SEGMENTS = [".paseo", "continuity-plus"] as const;

function isWithinDirectory(rootReal: string, candidateReal: string): boolean {
  const rel = relative(rootReal, candidateReal);
  if (!rel) return true;
  return !rel.startsWith("..") && !isAbsolute(rel);
}

/**
 * Ensures `<cwd>/.paseo/continuity-plus[/...subSegments]` exists as real directories
 * strictly inside `<cwd>`, rejecting any symlink/junction component or non-directory.
 */
export async function ensureSafeStorageDir(
  cwd: string,
  subSegments: readonly string[] = [],
): Promise<string> {
  const cwdReal = await realpath(cwd);
  let current = cwdReal;

  for (const segment of [...CONTINUITY_DIR_SEGMENTS, ...subSegments]) {
    if (!segment || segment === "." || segment === ".." || segment.includes("/") || segment.includes("\\")) {
      throw new Error(`Invalid storage path segment: ${segment}`);
    }
    const next = join(current, segment);
    let info = await lstat(next).catch((err: unknown) => {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return null;
      throw err;
    });

    if (!info) {
      try {
        await mkdir(next);
      } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") throw err;
      }
      info = await lstat(next);
    }

    if (info.isSymbolicLink()) {
      throw new Error(`Refusing to write through symbolic link: ${next}`);
    }
    if (!info.isDirectory()) {
      throw new Error(`Refusing to use non-directory storage path: ${next}`);
    }

    const nextReal = await realpath(next);
    if (!isWithinDirectory(cwdReal, nextReal)) {
      throw new Error(`Refusing to write outside workspace storage: ${next}`);
    }
    current = nextReal;
  }

  return current;
}

/**
 * Creates `.gitignore` with `*` only if it does not already exist, preserving
 * any existing ignore rules and refusing to follow a linked file.
 */
export async function ensureStorageGitignore(baseDir: string): Promise<void> {
  const gitignorePath = join(baseDir, ".gitignore");
  const existing = await lstat(gitignorePath).catch((err: unknown) => {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw err;
  });
  if (existing) {
    if (existing.isSymbolicLink()) {
      throw new Error(`Refusing to use symbolic link ignore file: ${gitignorePath}`);
    }
    return;
  }
  await writeFile(gitignorePath, "*\n", { encoding: "utf8", flag: "wx" }).catch((err: unknown) => {
    if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") throw err;
  });
}

/**
 * Verifies that `targetPath`, if it already exists, is a regular file and not a symlink.
 */
export async function assertSafeTargetFile(targetPath: string): Promise<void> {
  const info = await lstat(targetPath).catch((err: unknown) => {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw err;
  });
  if (!info) return;
  if (info.isSymbolicLink()) {
    throw new Error(`Refusing to write through symbolic link file: ${targetPath}`);
  }
  if (!info.isFile()) {
    throw new Error(`Refusing to overwrite non-file path: ${targetPath}`);
  }
}
