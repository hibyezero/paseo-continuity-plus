import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { displayPath } from "./serialize";
import { ensureSafeStorageDir, ensureStorageGitignore } from "./storage-guard";

function safeIdPrefix(agentId: string): string {
  const cleaned = agentId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 8);
  return cleaned || "unknown";
}

/**
 * Writes the compacted handoff next to the project and returns a short prompt
 * that points the successor at it. The directory ignores itself so the handoff
 * never shows up in `git status`, while preserving any existing `.gitignore`.
 */
export async function writeHandoffFile(cwd: string, agentId: string, handoff: string): Promise<string> {
  const dir = await ensureSafeStorageDir(cwd);
  await ensureStorageGitignore(dir);
  const file = join(dir, `handoff-${safeIdPrefix(agentId)}-${Date.now()}.md`);
  const content = handoff.endsWith("\n") ? handoff : `${handoff}\n`;
  await writeFile(file, content, { encoding: "utf8", flag: "wx" });
  return [
    "You are continuing a task that a previous agent started in this workspace.",
    `Read the handoff file first: ${displayPath(file)}`,
    "It holds the original task, the latest request, and a condensed transcript. Then inspect the working tree (`git status`, `git diff`) and continue from where the previous agent stopped. Do not redo completed work.",
  ].join("\n");
}
