import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { writeHandoffFile } from "./handoff-file";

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
});
