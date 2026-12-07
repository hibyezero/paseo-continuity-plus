import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { writeHandoffFile } from "./handoff-file";

const DIR_LINK_TYPE = process.platform === "win32" ? "junction" : "dir";

const directories: string[] = [];
afterEach(async () => {
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});

describe("writeHandoffFile", () => {
  it("writes the handoff and points at it without backslashes", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "continuity-handoff-"));
    directories.push(cwd);
    const prompt = await writeHandoffFile(cwd, "abcdef1234567890", "transcript");
    const shown = prompt.split("\n").find((line) => line.startsWith("Read the handoff file first: "))?.slice("Read the handoff file first: ".length);
    expect(shown).toMatch(/\/\.paseo\/continuity-plus\/handoff-abcdef12-\d+\.md$/);
    expect(shown).not.toContain("\\");
    const native = sep === "\\" ? shown!.replace(/\//g, "\\") : shown!;
    expect(await readFile(native, "utf8")).toBe("transcript\n");
    expect(await readFile(join(cwd, ".paseo", "continuity-plus", ".gitignore"), "utf8")).toBe("*\n");
  });

  it("preserves an existing .paseo/continuity-plus/.gitignore", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "continuity-handoff-ignore-"));
    directories.push(cwd);
    const storageDir = join(cwd, ".paseo", "continuity-plus");
    await mkdir(storageDir, { recursive: true });
    const existingIgnore = "# custom rules\n!LATEST.md\n";
    await writeFile(join(storageDir, ".gitignore"), existingIgnore, "utf8");

    await writeHandoffFile(cwd, "abcdef1234567890", "transcript");

    expect(await readFile(join(storageDir, ".gitignore"), "utf8")).toBe(existingIgnore);
  });

  it("rejects linked .paseo or continuity-plus directories redirecting outside workspace", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "continuity-handoff-ws-"));
    const outside = await mkdtemp(join(tmpdir(), "continuity-handoff-out-"));
    directories.push(cwd, outside);

    await mkdir(join(cwd, ".paseo"), { recursive: true });
    await symlink(outside, join(cwd, ".paseo", "continuity-plus"), DIR_LINK_TYPE);

    await expect(writeHandoffFile(cwd, "abcdef1234567890", "secret transcript")).rejects.toThrow(/symbolic link/i);
    expect(await readdir(outside)).toEqual([]);
  });

  it("rejects linked .paseo parent directory redirecting outside workspace", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "continuity-handoff-parent-ws-"));
    const outside = await mkdtemp(join(tmpdir(), "continuity-handoff-parent-out-"));
    directories.push(cwd, outside);

    await symlink(outside, join(cwd, ".paseo"), DIR_LINK_TYPE);

    await expect(writeHandoffFile(cwd, "abcdef1234567890", "secret transcript")).rejects.toThrow(/symbolic link/i);
    expect(await readdir(outside)).toEqual([]);
  });
});
