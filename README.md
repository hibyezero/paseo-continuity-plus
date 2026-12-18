# Paseo Continuity Plus

> Forked and extended from [keefeere/paseo-continuity](https://github.com/keefeere/paseo-continuity) (MIT).

Session-health guardrails, zero-cold-read same-model handoffs, automatic zero-token turn checkpoints, one-click in-place `/compact`, and cross-provider automatic failover for [Paseo](https://paseo.sh).

## What's new over upstream `paseo-continuity`

1. **20-minute idle cache-expiry warnings + authoritative context tracking**  
   Prompt caches typically expire after brief idle breaks, turning the next message into a full cold-read of your entire context window. Continuity Plus defaults to warning after **20 minutes idle** (once a chat reaches **4+ turns**), tracks authoritative host-reported `contextWindowUsedTokens` (falling back to transcript estimates when unavailable), and flags critical red alerts at **250k tokens** so you never accidentally snowball a massive cold context.
2. **Zero-cold-read same-model fresh chat handoffs**  
   One click on **New chat on same model** opens a fresh chat in the same workspace preserving your live provider, model, mode, and thinking level — carrying over a compact redacted handoff instead of replaying a bloated cold history. Works even with a single provider configured and does not consume your automatic failover circuit-breaker budget.
3. **10-tier structured low-noise extraction**  
   Instead of dumping raw tool logs, the handoff builder lifts lifelines into dedicated sections: original & latest user requests, modified files (including batch edit tools), latest task list (`todo` / `update_steps`), deduplicated failed or hook-blocked actions, sub-agent/review verdicts, and awaiting-user-choice menus (so the successor never redoes already-answered work). In automatic mode, it degrades across 10 tiers to guarantee single-read caps (`<= 30,000` chars, `<= 44,000` UTF-8 bytes, `<= 600` lines).
4. **Optional 120k adaptive LLM summary + 28k verbatim tail**  
   Enable **Use LLM summary** with a fast/cheap or local helper model to condense up to **120,000 characters** (configurable up to 400k) without dropping key numbers, file paths, or rejected approaches, placed right above a generous **28,000-character verbatim tail**. Any timeout or error transparently falls back to the structured transcript.
5. **Zero-token automatic per-turn checkpoints (`LATEST.md`)**  
   After every substantive turn (large sessions over ~200k chars: every 5 turns, every 10 minutes, or on a failed turn), Continuity Plus writes a redacted Markdown checkpoint under `.paseo/continuity-plus/checkpoints/` and refreshes `.paseo/continuity-plus/LATEST.md` (rolling 7-day window, up to 15 sessions, self-ignored via `.gitignore`). Resume seamlessly after disconnects, restarts, or manual chat switches at **0 LLM token cost**.
6. **One-click in-place `/compact` + model-scoped quota & cross-provider failover**  
   A dedicated composer toolbar action triggers `/compact` in place with active-turn collision guards (`running` / `initializing` / `closed`). Multi-family providers match quota windows to the active model family (preventing false 0% alarms from unrelated buckets), while quota/rate-limit failures still trigger automatic cross-provider failover with cooldowns, circuit breakers, transition cards, and the **Continuity Plus chain** panel.

## Coexistence with upstream `paseo-continuity`

Continuity Plus is fully isolated (`id: "continuity-plus"`) so it can coexist alongside upstream `paseo-continuity` without collisions:

- Separate RPC namespace (`continuity-plus.*`), labels (`continuity-plus.*`), timeline item kind (`continuity-plus-transition`), slash command (`/continuity-plus`), workspace panel (`continuity-plus-chain`), composer items, and query keys.
- Separate workspace storage directory (`.paseo/continuity-plus/`).

## Install

Requires Paseo `>=0.18.0`. Enable plugins under **Settings → Plugins**, then:

```bash
# From GitHub
paseo plugin install github:hibyezero/paseo-continuity-plus

# Or from a local checkout
paseo plugin install /absolute/path/to/paseo-continuity-plus
```

> Plugins are trusted, unsandboxed code. Continuity Plus runs in the Paseo daemon to read timelines, write redacted files under `<workspace>/.paseo/continuity-plus/`, and create successor agents in the same workspace.

## Configuration

Open **Settings → Plugins → Continuity Plus**. The UI supports **English** and **Simplified Chinese** (`Auto (follow Paseo)` by default, or pinned manually at the top of the settings page).

| Setting | Default | Description |
| --- | --- | --- |
| `language` | `auto` | Interface language: `auto` (follow Paseo app locale), `en` (English), or `zh-CN` (Simplified Chinese) |
| `enabled` | `true` | Enable automatic failover and composer pill |
| `triggers.quota` / `rateLimit` / `overloaded` | `true` / `true` / `false` | Failure classes that trigger automatic cross-provider failover |
| `chain` | `codex:auto`, `claude:default` | Ordered fallback provider chain with optional model/mode/thinking overrides |
| `showComposerPill` | `true` | Show session health, quota, and handoff pill in the composer |
| `warnAtRemainingPct` | `15` | Warn in the pill when tightest model-scoped quota drops to or below this percentage |
| `warnIdleMinutes` | `20` | Warn after this many idle minutes (helps avoid expired prompt-cache cold reads) |
| `warnIdleMinTurns` | `4` | Minimum user turns before the idle warning activates |
| `warnTurnCount` | `30` | Warn when turn count reaches this threshold |
| `warnTimelineChars` | `120000` | Warn when transcript size (or equivalent tokens) reaches this threshold |
| `warnCriticalTokens` | `250000` | Red critical alert urging immediate compact or new chat |
| `contextMode` | `automatic` | `automatic` (30k single-read cap) or `full` (up to 200k chars) |
| `autoCheckpoint` | `true` | Auto-save redacted per-turn checkpoints and `LATEST.md` (0 LLM tokens) |
| `summary.enabled` | `false` | Use a separate helper model to summarize before handoff |
| `summary.inputChars` | `120000` | Max transcript characters passed to the summarizer |
| `summary.timeoutSeconds` | `180` | Timeout before falling back to structured plain transcript |
| `maxSwitchesPerChain` | `3` | Circuit breaker: max automatic switches per chain |
| `maxConsecutiveFailovers` | `2` | Circuit breaker: max consecutive switches without user progress |
| `cooldownMinutes.quota` / `rateLimit` | `60` / `5` | Provider cooldown after automatic failover when the provider states no reset time (a stated reset such as `Resets in 49h49m16s` wins). Cooldowns persist in `$PASEO_HOME/plugin-data/continuity-plus/cooldowns.json` across reloads |

### Optional debug shadow log

By default Continuity Plus does not write any debug logs to user repositories. To record legacy-vs-v2 character-counting diagnostics to `.paseo/continuity-plus/shadow-health.jsonl`, set `PASEO_CONTINUITY_DEBUG_SHADOW=1` in the daemon environment.

## Develop

```bash
npm install --ignore-scripts
npm run typecheck
npm test
paseo plugin install "$PWD"
paseo plugin reload continuity-plus
paseo plugin logs continuity-plus
```

## License

MIT — see [LICENSE](./LICENSE). Original upstream work by Chechulin Serhii ([keefeere/paseo-continuity](https://github.com/keefeere/paseo-continuity)), extended by Continuity Plus contributors.
