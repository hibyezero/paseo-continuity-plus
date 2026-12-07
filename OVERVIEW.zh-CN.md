# Continuity Plus 续棒

Continuity Plus 持续监测 Paseo 会话的上下文体量与闲置时长，在提示词缓存即将过期或上下文膨胀前发出提醒，提供一键原地 `/compact`、同模型零冷读开新窗续棒、零 Token 自动进度快照，并在触发额度耗尽或限流错误时自动切换到备用通道继续任务。

## 工作原理

Continuity Plus 由 Paseo 客户端界面扩展与守护进程（daemon）后台处理器两部分组成。

- **会话健康度与输入框控件**：输入框胶囊条实时显示当前通道对应模型家族的最紧额度窗口、宿主上报的上下文窗口占用量（宿主未上报时自动回退为对话字符估算）、对话轮次与自上轮结束后的闲置时长。当闲置时间、轮次、对话体量或高水位 Token 阈值被触发时，胶囊条会高亮提醒，帮助你在再次发送消息导致整段冷缓存重算前及时止损。输入框工具栏还提供极简压缩按钮，在会话空闲时一键向当前对话发送 `/compact`。
- **同模型开新窗续棒**：在胶囊条弹层中点击 **New chat on same model** 后，插件会从当前时间线中提取结构化、已脱敏的交接文稿，写入工作区 `<workspace>/.paseo/continuity-plus/`（目录内置 `*` 的 `.gitignore` 防止污染 Git 状态），并在同一工作区使用相同 Provider、模型、模式与思考级别启动一个全新会话承接后续工作。
- **结构化低噪提取与可选长总结**：交接提取器会优先保留原始任务与最新用户指令、修改过的文件清单、最新任务列表、去重后的失败或被拦截操作、子代理或外审结论以及等待用户拍板的编号选项菜单，同时剥离大量中间工具噪声。在自动模式下，输出会按 10 级渐进降级策略严格控制在单次可读上限内（30,000 字符、44,000 UTF-8 字节、600 行）。若开启 **Use LLM summary**，插件会调用你单独指定的轻量模型对最多 120,000 字符（可配）的历史做自适应总结，并将其置于最多 28,000 字符的原文尾部之前；若摘要模型超时或失败，自动回退到纯结构化转录。
- **每轮零 Token 自动进度快照**：每当实质性回合结束，后台会在不消耗任何 LLM Token 的前提下，自动在 `.paseo/continuity-plus/checkpoints/` 写入脱敏后的 Markdown 快照，并刷新 `.paseo/continuity-plus/LATEST.md` 索引（仅保留近 7 天、最多 15 条会话）。
- **跨厂商自动接力**：当某个回合因额度耗尽或限流失败（或用户主动开启过载触发）结束时，插件会将失败通道置入冷却期，从备用链路中选择下一个就绪的 Provider，在同一工作区创建接力会话，在 **Continuity Plus chain** 面板中串联历史链路，并在原对话时间线追加状态卡片。

## 配置与环境要求

- **Paseo 版本**：需要 Paseo `>=0.18.0`。
- **支持系统**：支持 macOS、Linux 与 Windows。
- **账号与通道**：直接复用你已在 Paseo 中配置并登录的 Provider。跨厂商自动接力需要备用链路中至少配置 2 个就绪的 Provider；同模型开新窗续棒、一键原地 `/compact`、会话健康预警与自动进度快照仅需 1 个 Provider 即可使用。
- **设置入口**：在 **Settings → Plugins → Continuity Plus** 中配置界面语言（`auto` 自动跟随 Paseo、`en` 英文、`zh-CN` 简体中文）、备用链路、闲置/体量/高水位阈值、自动进度快照以及可选摘要模型。
- **手动触发入口**：可通过输入框胶囊条、输入框一键压缩按钮、`/continuity-plus` 斜杠命令，或命令面板中的 `Continuity Plus: show chain`、`Continuity Plus: switch to next provider now`、`Continuity Plus: settings` 触发。

## 能力、设置、数据访问、权限与限制

### 核心能力

- 输入框胶囊条：展示按模型家族分桶的剩余额度、会话健康度、原地压缩与续棒操作。
- 输入框工具栏按钮：安全触发原地 `/compact`（在会话运行中、初始化中或已关闭时自动禁用防碰撞）。
- 工作区面板（**Continuity Plus chain**）：集中展示并跳转同一任务链路的关联会话。
- 时间线交接卡片：展示接力状态、目标会话跳转与失败重试按钮。
- 斜杠命令（`/continuity-plus`）与命令面板快捷项。
- 守护进程 `agent.turn.after` 钩子：负责健康度记录、零 Token 自动快照与额度/限流自动接力。

### 主要设置项

- `language`（`auto`、`en` 或 `zh-CN`，默认 `auto`）：界面语言。`auto` 模式下自动跟随 Paseo 宿主语言，也可手动锁定英文或简体中文。
- `enabled`（默认 `true`）：自动接力与输入框胶囊条总开关。
- `triggers`（`quota: true`、`rateLimit: true`、`overloaded: false`）：触发自动接力的错误类型。
- `chain`：按优先级排列的备用 Provider 列表，可为每项单独指定模型、模式与思考级别。
- `contextMode`（`automatic` 或 `full`，默认 `automatic`）与 `budgets`（`automaticChars: 30000`、`fullChars: 200000`）。
- `summary`（`enabled: false`、`provider: null`、`model: null`、`inputChars: 120000`、`timeoutSeconds: 180`）：可选独立摘要模型配置。
- `autoCheckpoint`（默认 `true`）：是否在每轮结束后向 `.paseo/continuity-plus/` 自动落盘进度快照与 `LATEST.md`。
- `warnAtRemainingPct`（默认 `15`）、`warnIdleMinutes`（默认 `20`）、`warnIdleMinTurns`（默认 `4`）、`warnTurnCount`（默认 `30`）、`warnTimelineChars`（默认 `120000`）、`warnCriticalTokens`（默认 `250000`）。
- `maxSwitchesPerChain`（默认 `3`）、`maxConsecutiveFailovers`（默认 `2`）、`cooldownMinutes`（`quota: 60`、`rateLimit: 5`）、`includeSubagents`（默认 `false`）、`titleBadges`（默认 `true`）、`showComposerPill`（默认 `true`）。

### 数据访问与外发去向

- **本地读取**：仅从本地 Paseo 守护进程读取会话元数据、宿主上报的 `lastUsage`、Provider 列表与额度快照、以及规范化会话时间线。
- **本地写入**：在当前工作区 `<workspace>/.paseo/continuity-plus/` 目录写入已脱敏的交接文件、进度快照、`LATEST.md` 以及内容为 `*` 的 `.gitignore`。调试用的 `shadow-health.jsonl` 默认完全关闭，仅当守护进程环境变量显式设置 `PASEO_CONTINUITY_DEBUG_SHADOW=1` 时才会写入。
- **数据外发**：本插件不连接任何自有第三方服务器。脱敏后的对话摘录仅会发送到你在 Paseo 中主动配置的模型通道：（1）当你开启 **Use LLM summary** 时，发往你指定的摘要模型；（2）当你手动触发续棒或发生自动接力时，发往目标接力模型。
- **密钥脱敏**：写入快照、交接文件或提交摘要前，会自动将常见 API Key、Token 及 `Bearer` 凭证替换为 `[REDACTED]`。

### 权限与限制

- Paseo 插件属于非沙箱受信任代码，可访问守护进程所在机器的文件系统与 Paseo API。
- 续棒与跨厂商接力会在同一工作区创建一个新会话，因为 Paseo 插件 API 无法原地替换已有运行中会话的底层 Provider。
- 一键原地 `/compact` 依赖当前底层 Provider 本身支持 `/compact` 指令。
- 上下文窗口占用量优先采用宿主上报的精确 `lastUsage`，若后端未上报则回退至字符数估算。
- 内存中的冷却计时器与健康度缓存会在守护进程重启或插件重载后清空；会话链路关系持久化保存在会话标签（`continuity-plus.*`）中。
