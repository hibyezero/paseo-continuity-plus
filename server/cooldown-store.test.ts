import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CooldownStore, defaultPluginDataDir } from "./cooldown-store";
import { ContinuityState } from "./state";

const directories: string[] = [];
afterEach(async () => {
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "continuity-cooldowns-"));
  directories.push(dir);
  return dir;
}

describe("CooldownStore", () => {
  it("round-trips cooldowns through an atomic file write", async () => {
    const dir = join(await tempDir(), "nested", "continuity-plus");
    const store = new CooldownStore(dir);
    await store.save({ antigravity: 2_000_000_000_000 });
    await store.save({ antigravity: 2_000_000_000_000, codex: 2_000_000_100_000 });
    expect(await store.load()).toEqual({ antigravity: 2_000_000_000_000, codex: 2_000_000_100_000 });
    expect(JSON.parse(await readFile(store.path, "utf8")).version).toBe(1);
  });

  it("returns an empty record for a missing or corrupt file", async () => {
    const dir = await tempDir();
    const store = new CooldownStore(dir);
    expect(await store.load()).toEqual({});
    await writeFile(store.path, "{not json", "utf8");
    expect(await store.load()).toEqual({});
  });

  it("defaults under PASEO_HOME/plugin-data", () => {
    expect(defaultPluginDataDir({ PASEO_HOME: join("x", "home") })).toBe(
      join("x", "home", "plugin-data", "continuity-plus"),
    );
  });
});

describe("ContinuityState cooldown persistence", () => {
  it("restores only live, well-formed cooldowns and never shortens one", () => {
    const now = 1_800_000_000_000;
    const state = new ContinuityState(() => now);
    state.coolDown("codex", now + 10 * 60_000);
    state.restoreCooldowns({
      "antigravity/gemini": now + 49 * 3_600_000,
      codex: now + 60_000,
      claude: now - 1,
      pi: "soon",
    });
    expect(state.isCoolingDown("antigravity")).toBe(true);
    expect(state.isCoolingDown("claude")).toBe(false);
    expect(state.isCoolingDown("pi")).toBe(false);
    expect(state.cooldownSnapshot()).toEqual({
      codex: now + 10 * 60_000,
      antigravity: now + 49 * 3_600_000,
    });
  });

  it("notifies on change only when a cooldown actually moves", () => {
    const now = 1_800_000_000_000;
    const state = new ContinuityState(() => now);
    const seen: Array<Record<string, number>> = [];
    state.onCooldownsChanged = (snapshot) => seen.push(snapshot);
    state.coolDown("codex", now + 60_000);
    state.coolDown("codex", now + 30_000);
    state.coolDown("codex", now + 120_000);
    expect(seen).toEqual([{ codex: now + 60_000 }, { codex: now + 120_000 }]);
  });

  it("reports the earliest live cooldown among providers", () => {
    const now = 1_800_000_000_000;
    const state = new ContinuityState(() => now);
    state.coolDown("claude", now + 5_000);
    state.coolDown("pi", now + 1_000);
    expect(state.earliestCooldownEnd(["claude", "pi", "codex"])).toBe(now + 1_000);
    expect(state.earliestCooldownEnd(["codex"])).toBeUndefined();
  });
});
