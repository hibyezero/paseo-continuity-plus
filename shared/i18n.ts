export type Locale = "en" | "zh-CN";
export type LanguageSetting = "auto" | Locale;

/**
 * Resolves the active UI locale from the user's plugin language setting and
 * the host app's locale (e.g. `client.i18n?.locale`).
 */
export function resolveLocale(
  setting: LanguageSetting | null | undefined,
  hostLocale?: string | null,
): Locale {
  if (setting === "en" || setting === "zh-CN") {
    return setting;
  }
  const normalized = (hostLocale ?? "").trim().toLowerCase();
  if (normalized === "zh" || normalized.startsWith("zh-") || normalized.startsWith("zh_")) {
    return "zh-CN";
  }
  return "en";
}

export const MESSAGES = {
  en: {
    // Brand & general
    "brand.name": "Continuity Plus",
    "brand.pillFallback": "Continuity+",
    "common.loading": "Loading…",
    "common.default": "Default",
    "common.defaultModel": "Default model",
    "common.defaultMode": "Default mode",
    "common.open": "Open",
    "common.noMatches": "No matches",
    "common.filterOptions": "Filter {{count}} options…",

    // Pill tooltip
    "pill.title.critical":
      "Context at {{tokens}} (over {{criticalK}}k threshold) — compact or open a new chat now",
    "pill.title.warn":
      "Context at {{tokens}} — compact in place or open a new chat to avoid resending full history",
    "pill.title.normal": "Context {{tokens}} · Compact context or switch provider",
    "pill.title.default": "Compact context or switch provider",

    // Pill popover
    "popover.sessionSummary": "{{turns}} turns · {{tokens}} · {{idle}}",
    "popover.sessionContextOnly": "Context {{tokens}}",
    "popover.readingSize": "Reading session size…",
    "popover.sizeUnavailable": "Session size unavailable (you can still open a new chat)",
    "popover.criticalWarnExact":
      "Context exceeds {{criticalK}}k tokens. Continuing here will snowball full-context cost — compact in place or open a new chat now.",
    "popover.criticalWarnEst":
      "Context exceeds {{criticalK}}k tokens (est.). Continuing here will snowball full-context cost — compact in place or open a new chat now.",
    "popover.suggestNewWarn":
      "Long or idle session. Compact in place or open a new chat to avoid resending the full history.",
    "popover.compactBtn": "Compact context (/compact)",
    "popover.compactSubtext": "Stay in this chat · compress history in place",
    "popover.sameBtn": "New chat on same model",
    "popover.sameSubtext": "Fresh context · carry over structured handoff",
    "popover.quotaLeft": "{{provider}}: {{pct}} left ({{window}})",
    "popover.quotaUnknown": "{{provider}}: quota unknown",
    "popover.lowQuotaWarn":
      "Quota is running low. Compact the context and continue on another provider?",
    "popover.runningHint":
      "The agent is working right now. Wait for this turn to finish before compacting in place; opening a new chat leaves this one running.",
    "popover.noOtherProvider":
      "No other provider is in the fallback chain. The buttons above stay on this model.",
    "popover.targetQuotaLeft": "{{pct}} left ({{window}})",
    "popover.targetQuotaUnknown": "quota unknown",
    "popover.compactAndMove": "Compact & move",
    "popover.handoffInProgress": "Summarizing & opening new chat…",

    // Compact action & guards
    "compact.actionTitle": "Compact context",
    "compact.actionRunning": "Compact context (session running)",
    "compact.actionInitializing": "Compact context (initializing)",
    "compact.actionClosed": "Compact context (session closed)",
    "compact.insertedToast": "Inserted /compact — press Enter to compact context",
    "compact.errRunning":
      "This session is currently running. Wait for the current turn to finish before compacting.",
    "compact.errInitializing":
      "This session is still initializing. Try compacting again in a moment.",
    "compact.errClosed": "This session is closed and cannot be compacted in place.",
    "compact.errNoAgent": "Could not identify the active session to compact.",
    "compact.errNotFound": "This session no longer exists or has been archived.",
    "compact.sentToast": "Sent /compact to compact this session's context in place.",

    // Session health formatting
    "health.chars": "{{count}} chars",
    "health.charsK": "{{count}}k chars",
    "health.estTokens": "~{{value}} tokens (est.)",
    "health.estTokensShort": "~{{value}} tok",
    "health.exactTokens": "{{used}} tokens",
    "health.exactTokensWithMax": "{{used}} / {{max}} tokens",
    "health.exactTokensShort": "{{used}} tok",
    "health.postCompact": "post-compact {{est}}",
    "health.idleUnknown": "idle unknown",
    "health.activeJustNow": "active just now",
    "health.idleMinutes": "idle {{minutes}}m",
    "health.idleHours": "idle {{hours}}h",
    "health.idleHoursMinutes": "idle {{hours}}h {{minutes}}m",
    "health.warnTurns": "{{turns}} turns",
    "health.warnCritical": "{{tokens}} · new chat",
    "health.warnIdleHours": "idle {{hours}}h",
    "health.warnIdleMinutes": "idle {{minutes}}m",

    // Chain panel
    "chainPanel.heading": "Continuity Plus chain",
    "chainPanel.switchNow": "⇄ Switch to next provider now",
    "chainPanel.empty": "This agent has not been handed over to another provider.",
    "chainPanel.thisChat": " · this chat",
    "chainPanel.archived": " · archived",
    "chainPanel.openLabel": "Open {{title}}",

    // Chain editor
    "chainEditor.loading": "Loading providers...",
    "chainEditor.loadError": "Failed to load providers.",
    "chainEditor.shortWarning":
      "Warning: A fallback chain needs at least 2 providers for automatic cross-provider failover.",
    "chainEditor.empty": "No providers available.",
    "chainEditor.unknownProvider": "Unknown or unavailable provider",

    // Transition card
    "transition.reason.quota": "usage quota exhausted",
    "transition.reason.rate_limit": "rate limited",
    "transition.reason.overloaded": "provider overloaded",
    "transition.reason.manual": "manual handoff",
    "transition.headline.creating": "Continuity Plus: switching {{from}} → {{to}}…",
    "transition.headline.created": "Continued in {{target}}",
    "transition.headline.failed": "Continuity Plus: could not create the fallback agent",
    "transition.headline.exhausted": "Continuity Plus: no fallback provider available",
    "transition.headline.halted": "Continuity Plus: automatic switching stopped",
    "transition.fallbackLabel": "fallback",
    "transition.newAgentLabel": "a new agent",
    "transition.stoppedBody": "{{from}} stopped: {{reason}}",
    "transition.newAgentHint": "New agent {{shortId}} is in this workspace's agent list.",
    "transition.openSuccessor": "Open successor chat",
    "transition.retry": "Retry on next provider",

    // Settings screen
    "settings.unreadable": "Stored settings are unreadable",
    "settings.reset": "Reset to defaults",
    "settings.section.language": "Language / 界面语言",
    "settings.language.label": "Interface language",
    "settings.language.hint": "Follow Paseo's app language or pin English / Simplified Chinese.",
    "settings.language.auto": "Auto (follow Paseo)",
    "settings.language.en": "English",
    "settings.language.zhCN": "简体中文",
    "settings.section.failover": "Automatic failover",
    "settings.enable.label": "Enable Continuity Plus",
    "settings.enable.hint":
      "When a turn fails on quota or rate limits, continue in a new agent on the next provider.",
    "settings.trigger.quota": "Usage quota exhausted",
    "settings.trigger.rateLimit": "Rate limited",
    "settings.trigger.overloaded": "Provider overloaded",
    "settings.trigger.overloadedHint": "Usually transient; off by default.",
    "settings.section.chain": "Fallback chain",
    "settings.chain.info":
      "Select and order providers to use when the active provider runs out of quota or hits rate limits.",
    "settings.showPill.label": "Show Continuity Plus pill in composer",
    "settings.showPill.hint":
      "Display a quick session health, compact, and handoff pill in the chat composer bar.",
    "settings.warnQuota.label": "Warn when remaining quota drops to",
    "settings.warnQuota.option": "{{pct}}% left",
    "settings.titleBadges.label": "Provider badge in new chat titles",
    "settings.section.session": "Long session warning",
    "settings.session.info":
      "The composer pill warns when a chat stays idle past the cache window with enough turns, or when turn count or context size crosses the limit. Compact in place or open a fresh chat on the same model before resending the full history.",
    "settings.warnIdle.label": "Warn after idle",
    "settings.warnIdle.hint":
      "Also requires the minimum turns below, so a short chat left open does not warn.",
    "settings.warnIdle.option": "{{minutes}} min",
    "settings.warnIdleTurns.label": "Minimum turns before an idle warning",
    "settings.warnTurns.label": "Warn at conversation turns",
    "settings.turns.option": "{{turns}} turns",
    "settings.warnChars.label": "Warn at transcript size",
    "settings.warnChars.option": "{{charsK}}k chars (~{{tokensK}}k tok)",
    "settings.warnCritical.label": "Critical alert at context tokens",
    "settings.warnCritical.hint":
      "Highlights the pill in red and strongly urges compacting or opening a new chat to prevent high-watermark snowballing.",
    "settings.warnCritical.option": "{{tokensK}}k tokens",
    "settings.section.context": "Context transfer",
    "settings.contextMode.label": "Mode",
    "settings.contextMode.hint":
      "Automatic sends a bounded structured handoff; Full sends up to the full budget.",
    "settings.contextMode.automatic": "Automatic",
    "settings.contextMode.full": "Full transcript",
    "settings.autoBudget.label": "Automatic budget",
    "settings.charsK.option": "{{charsK}}k chars",
    "settings.autoCheckpoint.label": "Auto-save turn checkpoints",
    "settings.autoCheckpoint.hint":
      "Write a redacted progress snapshot and LATEST.md index under .paseo/continuity-plus/ after each substantive turn (0 LLM tokens).",
    "settings.summary.enableLabel": "Use LLM summary",
    "settings.summary.enableHint":
      "Condense the transcript with a separate model before handing over. Pick something cheap or local. Falls back to the plain transcript if it fails.",
    "settings.summary.providerLabel": "Summary provider",
    "settings.summary.selectProvider": "Select provider…",
    "settings.summary.modelLabel": "Summary model",
    "settings.summary.inputSizeLabel": "Transcript size sent to summarizer",
    "settings.summary.missingProvider":
      "Choose a provider, otherwise the plain transcript is used.",
    "settings.section.loop": "Loop protection",
    "settings.maxSwitches.label": "Maximum switches per chain",
    "settings.maxConsecutive.label": "Maximum consecutive switches without progress",
  },
  "zh-CN": {
    // Brand & general
    "brand.name": "Continuity Plus 续棒",
    "brand.pillFallback": "续棒+",
    "common.loading": "正在加载…",
    "common.default": "默认",
    "common.defaultModel": "默认模型",
    "common.defaultMode": "默认模式",
    "common.open": "打开",
    "common.noMatches": "无匹配项",
    "common.filterOptions": "筛选 {{count}} 个选项…",

    // Pill tooltip
    "pill.title.critical":
      "当前上下文 {{tokens}}（已超 {{criticalK}}k 阈值），强烈建议立刻原地压缩或换新窗止血",
    "pill.title.warn":
      "当前上下文 {{tokens}}，建议原地压缩或换新窗，避免冷缓存整段重算",
    "pill.title.normal": "当前上下文 {{tokens}} · 压缩上下文或切换通道",
    "pill.title.default": "压缩上下文或切换通道",

    // Pill popover
    "popover.sessionSummary": "当前会话 {{turns}} 轮 · {{tokens}} · {{idle}}",
    "popover.sessionContextOnly": "当前上下文 {{tokens}}",
    "popover.readingSize": "正在读取当前会话体量…",
    "popover.sizeUnavailable": "暂无法读取会话体量（仍可直接开新窗续棒）",
    "popover.criticalWarnExact":
      "上下文已超 {{criticalK}}k token，继续发送将按高水位滚雪球，强烈建议立刻原地压缩或换新窗！",
    "popover.criticalWarnEst":
      "上下文已超 {{criticalK}}k token（估），继续发送将按高水位滚雪球，强烈建议立刻原地压缩或换新窗！",
    "popover.suggestNewWarn":
      "会话偏长或已久置，缓存可能已过期。建议先原地压缩或开新窗续棒，避免整段原价重算。",
    "popover.compactBtn": "原地压缩上下文（/compact）",
    "popover.compactSubtext": "留在当前窗口 · 原地压缩历史上下文",
    "popover.sameBtn": "同模型开新窗续棒",
    "popover.sameSubtext": "清空上下文 · 携带结构化交接单零冷读续跑",
    "popover.quotaLeft": "{{provider}}：剩余 {{pct}}（{{window}}）",
    "popover.quotaUnknown": "{{provider}}：额度未知",
    "popover.lowQuotaWarn": "当前通道额度告急，要压缩上下文并切换到备用通道吗？",
    "popover.runningHint":
      "当前会话正在运行中。原地压缩需等本轮结束；直接开新窗续棒不会打断当前窗口。",
    "popover.noOtherProvider": "备用链路中没有其他通道，上方按钮均保持当前模型。",
    "popover.targetQuotaLeft": "剩余 {{pct}}（{{window}}）",
    "popover.targetQuotaUnknown": "额度未知",
    "popover.compactAndMove": "压缩并切换",
    "popover.handoffInProgress": "正在摘要并创建新窗，请稍候…",

    // Compact action & guards
    "compact.actionTitle": "压缩上下文",
    "compact.actionRunning": "压缩上下文（会话运行中）",
    "compact.actionInitializing": "压缩上下文（初始化中）",
    "compact.actionClosed": "压缩上下文（会话已关闭）",
    "compact.insertedToast": "已填入 /compact，请按回车确认压缩上下文",
    "compact.errRunning": "当前会话正在运行中，请等待本轮结束后再压缩上下文。",
    "compact.errInitializing": "当前会话仍在初始化，请稍后再试。",
    "compact.errClosed": "当前会话已关闭，无法原地压缩上下文。",
    "compact.errNoAgent": "未找到当前活动会话，无法压缩上下文。",
    "compact.errNotFound": "当前会话不存在或已归档，无法压缩上下文。",
    "compact.sentToast": "已发送 /compact，正在当前窗口原地压缩上下文。",

    // Session health formatting
    "health.chars": "{{count}} 字",
    "health.charsK": "{{count}}k 字",
    "health.estTokens": "约 {{value}} token（估）",
    "health.estTokensShort": "~{{value}} tok",
    "health.exactTokens": "{{used}} token",
    "health.exactTokensWithMax": "{{used}} / {{max}} token",
    "health.exactTokensShort": "{{used}} tok",
    "health.postCompact": "压缩后{{est}}",
    "health.idleUnknown": "闲置未知",
    "health.activeJustNow": "刚刚活跃",
    "health.idleMinutes": "闲置 {{minutes}} 分钟",
    "health.idleHours": "闲置 {{hours}} 小时",
    "health.idleHoursMinutes": "闲置 {{hours}} 小时 {{minutes}} 分",
    "health.warnTurns": "{{turns}} 轮",
    "health.warnCritical": "{{tokens}} · 建议换窗",
    "health.warnIdleHours": "闲置 {{hours}}h",
    "health.warnIdleMinutes": "闲置 {{minutes}}m",

    // Chain panel
    "chainPanel.heading": "Continuity Plus 续棒链路",
    "chainPanel.switchNow": "⇄ 立即切换到下一个通道",
    "chainPanel.empty": "当前会话尚未交接给其他通道。",
    "chainPanel.thisChat": " · 当前窗口",
    "chainPanel.archived": " · 已归档",
    "chainPanel.openLabel": "打开 {{title}}",

    // Chain editor
    "chainEditor.loading": "正在加载通道列表…",
    "chainEditor.loadError": "加载通道列表失败。",
    "chainEditor.shortWarning": "提示：自动跨通道接力至少需要在备用链路中启用 2 个通道。",
    "chainEditor.empty": "暂无可用通道。",
    "chainEditor.unknownProvider": "未知或不可用的通道",

    // Transition card
    "transition.reason.quota": "额度已耗尽",
    "transition.reason.rate_limit": "触发限流",
    "transition.reason.overloaded": "服务过载",
    "transition.reason.manual": "手动续棒",
    "transition.headline.creating": "Continuity Plus：正在切换 {{from}} → {{to}}…",
    "transition.headline.created": "已续棒至 {{target}}",
    "transition.headline.failed": "Continuity Plus：创建接力会话失败",
    "transition.headline.exhausted": "Continuity Plus：无可用备用通道",
    "transition.headline.halted": "Continuity Plus：已停止自动切换",
    "transition.fallbackLabel": "备用通道",
    "transition.newAgentLabel": "新会话",
    "transition.stoppedBody": "{{from}} 已停止：{{reason}}",
    "transition.newAgentHint": "新会话 {{shortId}} 已加入当前工作区的会话列表。",
    "transition.openSuccessor": "打开接力会话",
    "transition.retry": "重试下一个通道",

    // Settings screen
    "settings.unreadable": "已保存的设置无法读取",
    "settings.reset": "恢复默认设置",
    "settings.section.language": "Language / 界面语言",
    "settings.language.label": "界面语言",
    "settings.language.hint": "自动跟随 Paseo 语言，或手动锁定英文 / 简体中文。",
    "settings.language.auto": "自动跟随 Paseo",
    "settings.language.en": "English",
    "settings.language.zhCN": "简体中文",
    "settings.section.failover": "自动接力",
    "settings.enable.label": "启用 Continuity Plus",
    "settings.enable.hint": "当回合因额度耗尽或限流失败时，自动用下一个备用通道开新会话续跑。",
    "settings.trigger.quota": "额度耗尽时触发",
    "settings.trigger.rateLimit": "触发限流时触发",
    "settings.trigger.overloaded": "服务过载时触发",
    "settings.trigger.overloadedHint": "通常为瞬时波动，默认关闭。",
    "settings.section.chain": "备用链路",
    "settings.chain.info": "勾选并排序当前通道耗尽或限流时的备用接力顺序。",
    "settings.showPill.label": "在输入框显示 Continuity Plus 胶囊条",
    "settings.showPill.hint": "在输入框上方显示会话体量预警、原地压缩与一键续棒入口。",
    "settings.warnQuota.label": "剩余额度预警阈值",
    "settings.warnQuota.option": "剩余 {{pct}}%",
    "settings.titleBadges.label": "新会话标题附带通道徽标",
    "settings.section.session": "长会话与冷缓存预警",
    "settings.session.info":
      "当会话闲置超过缓存窗口且达到一定轮次，或轮次与体量触达阈值时，胶囊条会高亮提醒。发下一条前先原地压缩或同模型换新窗，避免整段冷读重算。",
    "settings.warnIdle.label": "闲置预警时长",
    "settings.warnIdle.hint": "需同时满足下方最少轮次，避免刚开不久的短对话误报。",
    "settings.warnIdle.option": "{{minutes}} 分钟",
    "settings.warnIdleTurns.label": "闲置预警最少轮次",
    "settings.warnTurns.label": "对话轮次预警阈值",
    "settings.turns.option": "{{turns}} 轮",
    "settings.warnChars.label": "对话体量预警阈值",
    "settings.warnChars.option": "{{charsK}}k 字（约 {{tokensK}}k tok）",
    "settings.warnCritical.label": "高水位红灯预警（Token）",
    "settings.warnCritical.hint":
      "达到后胶囊条标红，强烈建议立刻压缩或开新窗，防止高水位滚雪球烧额度。",
    "settings.warnCritical.option": "{{tokensK}}k token",
    "settings.section.context": "上下文交接",
    "settings.contextMode.label": "交接模式",
    "settings.contextMode.hint":
      "自动模式输出单次可读的结构化交接单；完整模式按完整预算发送。",
    "settings.contextMode.automatic": "自动（低噪精简）",
    "settings.contextMode.full": "完整转录",
    "settings.autoBudget.label": "自动模式字符预算",
    "settings.charsK.option": "{{charsK}}k 字",
    "settings.autoCheckpoint.label": "每轮自动保存进度快照",
    "settings.autoCheckpoint.hint":
      "每轮实质性交互后 0 Token 自动落盘脱敏快照与 LATEST.md 索引至 .paseo/continuity-plus/。",
    "settings.summary.enableLabel": "启用独立模型长总结",
    "settings.summary.enableHint":
      "交接前用单独的轻量或本地模型先做摘要，失败或超时自动回退纯结构化转录。",
    "settings.summary.providerLabel": "摘要通道",
    "settings.summary.selectProvider": "选择通道…",
    "settings.summary.modelLabel": "摘要模型",
    "settings.summary.inputSizeLabel": "送给摘要模型的最大字符数",
    "settings.summary.missingProvider": "请先选择摘要通道，否则将自动回退为纯结构化转录。",
    "settings.section.loop": "防死循环保护",
    "settings.maxSwitches.label": "单条链路最大自动切换次数",
    "settings.maxConsecutive.label": "无进展连续切换上限",
  },
} as const;

export type MessageKey = keyof typeof MESSAGES.en;

export function t(
  locale: Locale,
  key: MessageKey,
  params?: Readonly<Record<string, string | number>>,
): string {
  const table = MESSAGES[locale] ?? MESSAGES.en;
  let text: string = table[key] ?? MESSAGES.en[key];
  if (params) {
    for (const [name, value] of Object.entries(params)) {
      text = text.replaceAll(`{{${name}}}`, String(value));
    }
  }
  return text;
}
