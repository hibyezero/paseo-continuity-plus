# Continuity Plus

Continuity Plus monitors Paseo agent session health, warns before idle prompt caches expire or contexts grow large, provides one-click in-place `/compact` and fresh same-model handoffs, saves zero-token turn checkpoints to the workspace, and automatically continues work on a fallback provider after quota or rate-limit failures.

## How it works

Continuity Plus runs a client UI inside the Paseo app and a background handler in the Paseo daemon.

- **Session health and composer controls**: A composer pill tracks the active provider's tightest model-scoped quota window, host-reported context window occupancy (falling back to transcript character estimates when host usage is absent), turn count, and idle duration since the last completed turn. When idle time, turn count, transcript size, or critical token thresholds are exceeded, the pill highlights the warning so you can act before resending a cold full context. A minimalist composer toolbar action sends `/compact` in place when the session is idle.
- **Same-model fresh chat handoff**: From the composer pill popover, **New chat on same model** extracts a structured, secret-redacted handoff from the current timeline, writes it under `.paseo/continuity-plus/` (self-ignored by Git), and starts a new agent in the same workspace with the same provider, model, mode, and thinking setting.
- **Structured extraction and optional summary**: Handoffs lift original and latest user requests, modified files, the latest task list, deduplicated failed or blocked actions, sub-agent or review verdicts, and numbered choice menus awaiting user confirmation, while stripping intermediate tool noise. In automatic mode, handoffs degrade across ten tiers to stay within single-read caps (30,000 characters, 44,000 UTF-8 bytes, and 600 lines). If **Use LLM summary** is enabled, a separate configured provider condenses up to the configured input budget (default 120,000 characters) and places the summary ahead of up to 28,000 characters of verbatim tail; any summary failure falls back to the structured transcript.
- **Automatic turn checkpoints**: After each substantive turn, the daemon writes a redacted Markdown checkpoint under `.paseo/continuity-plus/checkpoints/` and updates `.paseo/continuity-plus/LATEST.md` (keeping up to 15 sessions from the last 7 days) without calling any LLM.
- **Cross-provider automatic failover**: When a turn ends with a quota or rate-limit failure (or provider overload if enabled), Continuity Plus puts the failed provider on cooldown, selects the next ready provider in the configured fallback chain, creates a successor agent in the same workspace, links both chats in the **Continuity Plus chain** panel, and appends a transition card to the previous chat.

## Setup

- **Paseo version**: Requires Paseo `>=0.18.0`.
- **Operating systems**: Works on macOS, Linux, and Windows.
- **Providers and accounts**: Uses providers already configured and authenticated in Paseo. Automatic cross-provider failover requires at least two ready providers in the fallback chain. Same-model fresh chat handoffs, in-place `/compact`, session health warnings, and automatic checkpoints work with a single provider.
- **Settings**: Open **Settings → Plugins → Continuity Plus** to configure the interface language (`auto`, `en`, or `zh-CN`), fallback chain, idle/size/critical thresholds, auto-checkpoints, and optional summarizer provider/model.
- **Manual triggers**: Use the composer pill, the in-place compact composer button, the `/continuity-plus` slash command, or Command Center actions (`Continuity Plus: show chain`, `Continuity Plus: switch to next provider now`, `Continuity Plus: settings`).

## Capabilities, settings, data access, permissions, and limitations

### Capabilities

- Composer pill showing model-scoped remaining quota, session health, and handoff/compact actions.
- Composer toolbar button to trigger in-place `/compact` safely (blocked while the session is running, initializing, or closed).
- Workspace panel (**Continuity Plus chain**) listing linked successor agents.
- Timeline transition cards with successor navigation and retry actions.
- Slash command (`/continuity-plus`) and Command Center items.
- Daemon `agent.turn.after` hook for health tracking, automatic checkpoints, and quota/rate-limit failover.

### Settings

- `language` (`auto`, `en`, or `zh-CN`, default `auto`): Interface language. Follows Paseo's locale in `auto` mode, or pins English or Simplified Chinese.
- `enabled` (default `true`): Master toggle for automatic failover and composer pill visibility.
- `triggers` (`quota: true`, `rateLimit: true`, `overloaded: false`): Failure classes that trigger automatic failover.
- `chain`: Ordered list of fallback providers with optional model, mode, and thinking overrides.
- `contextMode` (`automatic` or `full`, default `automatic`) and `budgets` (`automaticChars: 30000`, `fullChars: 200000`).
- `summary` (`enabled: false`, `provider: null`, `model: null`, `inputChars: 120000`, `timeoutSeconds: 180`): Optional helper model for condensing long handoffs.
- `autoCheckpoint` (default `true`): Automatically write turn checkpoints and `LATEST.md` under `.paseo/continuity-plus/`.
- `warnAtRemainingPct` (default `15`), `warnIdleMinutes` (default `20`), `warnIdleMinTurns` (default `4`), `warnTurnCount` (default `30`), `warnTimelineChars` (default `120000`), `warnCriticalTokens` (default `250000`).
- `maxSwitchesPerChain` (default `3`), `maxConsecutiveFailovers` (default `2`), `cooldownMinutes` (`quota: 60`, `rateLimit: 5`), `includeSubagents` (default `false`), `titleBadges` (default `true`), `showComposerPill` (default `true`).

### Data access and where data is sent

- **Local reads**: Reads agent metadata, host-reported `lastUsage`, provider catalog/usage snapshots, and canonical agent timelines from the local Paseo daemon.
- **Local writes**: Writes redacted handoff files, turn checkpoints, `LATEST.md`, and a self-ignoring `.gitignore` (`*`) inside `<workspace>/.paseo/continuity-plus/`. An optional diagnostic file (`shadow-health.jsonl`) is disabled by default and written only when `PASEO_CONTINUITY_DEBUG_SHADOW=1` is explicitly set in the daemon environment.
- **Outbound transmissions**: Continuity Plus does not contact any third-party service of its own. Redacted conversation excerpts are sent only to providers you configure in Paseo: (1) to your selected summarizer provider/model when **Use LLM summary** is enabled, and (2) to the target provider/model when you trigger a manual handoff or automatic failover creates a successor agent.
- **Secret redaction**: Common API key, token, and `Bearer` patterns are masked with `[REDACTED]` before writing checkpoints, handoffs, or summaries.

### Permissions and limitations

- Paseo plugins run as trusted, unsandboxed code with access to the daemon filesystem and Paseo API.
- Starting a handoff or failover creates a new agent chat in the same workspace because Paseo plugins cannot swap the provider of an existing running agent in place.
- In-place `/compact` relies on the active provider supporting the `/compact` command.
- Context window occupancy uses authoritative host `lastUsage` when provided by the backend and falls back to character-based estimation otherwise.
- Provider cooldowns persist in `$PASEO_HOME/plugin-data/continuity-plus/cooldowns.json` (default `~/.paseo`) and survive daemon restarts and plugin reloads. Session health caches still reset; durable chain links remain in agent labels (`continuity-plus.*`).
