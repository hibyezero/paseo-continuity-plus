import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const FILE = "cooldowns.json";

/** `$PASEO_HOME/plugin-data/continuity-plus` (defaults to `~/.paseo`). */
export function defaultPluginDataDir(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.PASEO_HOME?.trim() || join(homedir(), ".paseo");
  return join(home, "plugin-data", "continuity-plus");
}

/**
 * Persists provider cooldowns so a multi-hour quota reset survives plugin reloads and
 * daemon restarts. Reads never throw; writes are atomic (temp file + rename) and serialized.
 */
export class CooldownStore {
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly dir: string = defaultPluginDataDir()) {}

  get path(): string {
    return join(this.dir, FILE);
  }

  async load(): Promise<Record<string, unknown>> {
    try {
      const parsed: unknown = JSON.parse(await readFile(this.path, "utf8"));
      const cooldowns = (parsed as { cooldowns?: unknown } | null)?.cooldowns;
      return cooldowns && typeof cooldowns === "object" && !Array.isArray(cooldowns)
        ? (cooldowns as Record<string, unknown>)
        : {};
    } catch {
      return {};
    }
  }

  save(cooldowns: Readonly<Record<string, number>>): Promise<void> {
    const body = `${JSON.stringify({ version: 1, cooldowns }, null, 2)}\n`;
    this.queue = this.queue
      .catch(() => undefined)
      .then(async () => {
        await mkdir(this.dir, { recursive: true });
        const tmp = join(this.dir, `${FILE}.${randomUUID()}.tmp`);
        try {
          await writeFile(tmp, body, { encoding: "utf8", mode: 0o600 });
          await rename(tmp, this.path);
        } catch (error) {
          await unlink(tmp).catch(() => undefined);
          throw error;
        }
      });
    return this.queue;
  }
}
