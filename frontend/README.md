# 多模型协作插件 `@local/chllm-sota`

这是可直接安装的 DSH 完整插件（0.5.0）。`index.js` 是 Host 后端，`client.js` 是模型娘介绍页、工作流编排工作台与输入框里的协作进度小窗，`cordis.patch.yml` 声明插件行。当前 `test/activity-ledger` 测试版分支在此基础上新增「协作记录」前端。

## 默认工作流：标准协作

开启插件后，新的普通 DSH 会话默认先进入 **标准协作**：

1. **需求澄清**：先由 **DeepSeek V4.1 Flash**（DSH 模型路由）与用户讨论、确认需求。页面上的“初始化”与本工作流无关，初始化仍是只读环境检测。需求阶段只提供 `confirm_requirements` 交接工具；`team_delegate` 在此时调用会被拒绝。
2. **规划与管理**：用户确认后，DeepSeek 提交需求确认单；同一个会话自动切到 **Kimi K3.1 Pro** 总指挥，并立刻进入规划阶段。确认单随交接结果留在对话中，K3.1 Pro 不重复询问已确认内容。
3. **并行实施**：K3.1 Pro 在同一轮里用 `team_delegate` 同时派发 `executor` 后端（**DeepSeek V4.1 Flash**，DSH 原生子会话）与 `designer` 前端（**MiniMax M4**，MiniMax Code CLI），前后端一起开工。
4. **独立审查**：`reviewer`（**Kimi K3.2 Flash**，Kimi Code CLI）审核实现、测试证据与风险。审核意见只会直接回到 K3.1 Pro；由总指挥分类、派给对应执行者修复并复审，直到关键问题关闭再交付。
5. **验收交付**：K3.1 Pro 汇总产物、验证情况与未解决风险。

视频生成不在默认链路中；“全栈影像”预设和自定义工作流可以启用它。已经开始的会话保留各自启动时的工作流；切换默认工作流会重新绑定尚未收到用户消息的空白会话，新会话使用新选择。

## 工作流选择页

左侧导航新增“工作流选择”，对应 `GET/POST /plugins/chllm-sota/workflows`。页面会读取 Host 实时状态并显示 Agent、DSH 模型路由、CLI 的可用性。内置预设：

- **标准协作**（默认）：DeepSeek 需求 → K3.1 Pro 规划 → DeepSeek 后端 + MiniMax 前端并行 → K3.2 审核。
- **DeepSeek 主理**：DeepSeek 先确认需求，再兼任总指挥与后端；MiniMax M4 做前端；无独立审核与视频。
- **快速双线**：保留需求澄清与前后端并行，关闭独立审核与视频。
- **全栈影像**：标准协作加 MiniMax 视频生成。
- **直接开工**：跳过独立需求澄清，K3.1 Pro 直接规划，前后端并行，K3.2 审核。
- **Kimi 设计互换**：K3.1 Pro 既当总指挥，也作为 DSH 原生前端 worker；DeepSeek 做后端。

还可以从预设复制编辑，或从零编排自定义工作流：

- 总指挥、需求澄清、后端、前端、独立审查、视频生成六类角色都可改派；总指挥与需求澄清只能选 DSH 原生 Agent，worker 可在当前五个 Agent 中任选，或设为“总指挥兼任”/“未启用”。
- 前后端同时开工可以开关；需求澄清可以关闭；独立审查和视频可以自由启用或关闭。
- 可填写自定义调度指令，实时查看“调度提示词”预览；缺少 CLI 或模型路由时会给出明确的未就绪警告。
- 支持保存/仅保存/应用、编辑、删除、恢复默认；“应用并新建对话”会先应用工作流，再调用 DSH 的新会话入口。
- 自定义工作流与当前选择保存在 `$DSH_HOME/plugin-data/chllm-sota/workflows-<profile>.json`（可由 Host 的 `workflowStore` 选项覆盖；文件只含工作流与阶段状态，不含对话或任何密钥）。

工作流的完整字段、API 动作、当前限制见 [backend/README.md](../backend/README.md)。

## 输入框里的「多模态协作」小窗

DSH 输入框左下工具行（权限控制 / 可选计划控件之后）新增一个小胶囊「多模态协作 · 已开启」，注册在 `conversation.input.left` 槽位；它的数据来自只读接口 `GET /plugins/chllm-sota/session-status?sessionId=…`。组件自带所需样式（`pulseCss`，随组件挂载，离开页面也生效），不依赖工作流页面先打开。

点击后弹出进度卡（通过宿主的 `useDocumentPortal` 挂到文档体、在输入框上方展开；支持点外关闭、Escape 关闭并把焦点还给入口，关闭按钮也可用）：

- **现在处于**：第 N / M 步、阶段名、阶段说明与负责模型（带模型娘小头像）。在需求阶段显示 DeepSeek V4.1 Flash；规划阶段显示 Kimi K3.1 Pro；并行实施同时显示 DeepSeek 与 MiniMax M4；独立审查显示 Kimi K3.2 Flash；最后一步是验收交付（总指挥完成收尾后显示“已完成”）。
- **下一步**：下一个启用阶段和负责模型；**接下来**：后续还启用的 2–3 个阶段一览。
- 状态：只有当前阶段真正有对应负责者在跑时才显示“进行中”（`stepRunning`）；若只是总指挥的根级模型调用在跑（如阶段间的整理），显示“总指挥处理中”，不会把上一位 worker 误标为进行中；最后交付完成后显示“已完成”。未接入工作流的会话显示“当前会话尚未接入”，并提示下一条消息后接入；未知会话会展示当前默认工作流首步；接口失败可重试。
- 数据会在弹窗打开时立刻读取，并在打开期间每 3 秒自动刷新；弹窗底部明确标注“按工作流与最近记录推断 · 3 秒刷新”。阶段判定：`phase=requirements` 是需求澄清；`phase=manager` 且还没有本会话的 `delegation` / `cli_call` 记录时为规划管理；之后按最新一条 worker 记录推断到并行实施 / 独立审查 / 视频。若 `nextStep=deliver` 且最后一批 worker 都已完成，之后又出现新的根级 `commander` `model_call`，推进到验收交付；该调用完成且没有 running 记录时 `completed=true`（显示“已完成”）。没有收尾信号时保留最后已到达的 worker 阶段，不臆测已验收。
- 弹窗底部「打开工作流选择」通过 `layout.selectPanel('chllm-sota')` 切到工作流编排页；`apply` 注册了 `conversation.input.left` 列表项（id `chllm-sota-pulse`，order 20）。该 slot 在 `InputBar` 的权限/计划 `.modes` 之后（它没有更靠前的独立 slot），所以现实顺序是“完全权限 → 计划控件（如显示）→ 多模态协作小窗”。

## 协作记录（测试版分支）

`test/activity-ledger` 分支新增左侧导航「协作记录」及活动账本展示页，数据来自 Host 的只读 `GET /plugins/chllm-sota/records`（主版本已有该接口与 `activity.js` 记录后端，但没有独立查看页）。

- **总览**：模型 / CLI 调用数、完成 / 失败状态、委派任务数、Token 总量与总量拆分、累计耗时、运行中数量；统计来自完整账本，不受明细筛选影响。
- **按模型用量**：每个模型的调用数、角色、token 占比条与耗时。
- **记录明细**：默认最多显示最近 200 条；可按类型（`model_call` / `cli_call` / `delegation`）、角色、状态筛选；显示“当前显示 / 账本总数”。
- **展开记录**：查看 Provider、通道、会话、父子会话、Agent、关联委派、attempt、轮次 / 步骤、起止时间、结束原因；`usage` 的输入 / 输出 / 缓存读 / 缓存写 / 推理 / 合计；失败 `error`；以及 `prompt` 任务书原文。没有任务书的记录不显示原文区。
- **从输入框进入**：多模态协作弹窗底部新增「查看协作记录」，点击后切到「协作记录」并自动带上当前 `sessionId` 筛选（chip 可清除）。该路径同时验证 `pendingActivitySession` 与 `requestView('activity')` / `layout.selectPanel('chllm-sota')`。
- **演示数据**：没有可展示的真实记录时（或任何时候），点「查看示例数据」可以查看 5 条本地示例（明确标为 DEMO，不写入账本）；「查看真实记录」回到真实接口。演示模式对应 4 个模型、12,600 token 的样例，用于展示数值、占比条、token 明细与任务书。
- **健壮性**：初始加载、读取失败 / 重试、空账本、筛选无结果、刷新中（不反复闪 `aria-busy`）、每 6 秒自动刷新（隐藏页不刷）、筛选后请求竞态保护都有处理；`prefers-color-scheme: dark` 与窄屏均有样式；按钮、筛选控件有键盘焦点样式。

新增组件：`ActivityView`、`activityFormat*`、`createActivityDemoPayload`、`activityMatchesFilters`；新增常量 `RECORDS_URL`；`openActivityStudio(sessionId)` 与 `ComposerPulse` 的 `openActivityStudio` 可选 prop 仅在此测试分支存在。后端逻辑测试仍为 36 项（本分支未改 Host 接口）；额外用本地 Host + Edge 自动化验证了筛选、展开、演示、从弹窗进入按会话过滤、英文与暗色。

## 简介、作者的话与配图

- 简介文案更新为新的默认流程：DeepSeek V4.1 Flash 需求澄清 → K3.1 Pro 规划管理 → DeepSeek 后端 / MiniMax M4 前端并行 → K3.2 独立审核；并提示可从「工作流选择」自由编排。
- 简介头像排里的「工作流选择」不再使用未绑定的图片，而是用与侧栏一致的紫色节点图标圆形头像；Kimi / DeepSeek / MiniMax 三个角色头像保持不变。
- 简介下方新增「作者的话」卡片：三段原文、`— 周末轩` 署名与 `作者：周末轩，Jhw` 作者行；卡片下方是原始红色海报配图（`assets/author-cover.jpg`，由 `photo/作者的话配图.jpg` 内联，4:3 原比例展示）。图片 alt 文本位于 `author.imageAlt`，中英文都可用。

## 其他已实现行为

- 角色调用通道：
  - 总指挥、需求澄清、DSH 原生 worker：走 DSH 模型路由；当前内置 Agent 池为 Kimi K3.1 Pro 与 DeepSeek V4.1 Flash。
  - `reviewer`（Kimi K3.2 Flash）与 `designer`/`video`（MiniMax M4）：外部 CLI Agent，通过各自 CLI 的只读 stdin 任务书运行，使用它们自己的文件、终端等工具。
  - 一个工作流的 worker 槽可以指派任意内置 Agent；被指派为 worker 的 Agent 沿用它的原生传输方式（DSH 子会话或 CLI）。
- 子代理只收到总指挥的任务书；DSH 原生 worker 可通过 `send_message` 继续沟通，CLI worker 是一次性进程，返工时重新派发完整任务书。需要千问生图时由总指挥或 DSH worker 调用已安装 `dsh-image-gen` 的 `generate_image`、`generate_images`、`edit_image`，再把产物路径写进 CLI 任务书。
- 页面“配置检测”读取 `GET /plugins/chllm-sota/status`，显示基础 Agent/模型路由、CLI 和生图/视频工具状态；“重新检测”即时刷新。
- 模型工作记录：`activity.js` 把 DSH `model_call`、原生 `delegation`、Kimi/MiniMax 的 `cli_call`（状态、token、耗时与任务书原文）写入 `$DSH_HOME/chllm-sota/activity.jsonl`；`GET /plugins/chllm-sota/records` 提供汇总、筛选与单条查询。主版本由输入框进度小窗读取其最近记录，完整记录查看页在测试版分支。
- 左侧导航底部“初始化”按钮调用 `POST /plugins/chllm-sota/initialize`，检测 Windows 上的 Kimi/MiniMax 桌面客户端与 `kimi` / `mcode` 命令，在弹窗中逐项显示状态；只读，不安装、不读取 API Key。
- 关闭插件会卸载总指挥提示词、`team_delegate`、三个 CLI 外部子代理 provider、状态/初始化/工作流接口，并恢复被接管会话的模型；只需在 DSH Plugins 页面切换一次。工作流及会话阶段状态保留，重新开启后会继续读取。

## 安装和使用

1. 在 DSH **设置 → 模型** 中配置 Kimi API（`moonshotai-cn` 或 `moonshotai`，模型 `kimi-k3.1-pro`）和现有 DeepSeek 执行者。总指挥与需求澄清通过 DSH API 调用，不依赖本机 Kimi 客户端。
2. 安装并登录官方 [Kimi Code CLI](https://www.kimi.com/code/docs/kimi-code-cli/guides/getting-started.html)（命令 `kimi`）与 [MiniMax Code CLI](https://code.minimax.cn/docs/cli/quick-start)（命令 `mcode`）。在终端确认 `where kimi`、`where mcode` 有路径；安装完成后重启 DSH，使其继承新的 PATH。
3. 配好 `dsh-image-gen` 的千问凭据（继续使用现有配置）。在 DSH **Plugins → Add plugin** 选择本目录 `frontend/`，保持“多模型协作”开启。
4. 打开“工作流选择”：保持默认的“标准协作”，或选择/编排自己的团队；点“应用并新建对话”或直接到 DSH 新建会话。
5. 第一轮先用 DeepSeek 确认需求。需求明确后，DeepSeek 调 `confirm_requirements` 交棒给 K3.1 Pro；之后 K3.1 Pro 会按工作流规划、并行派发、审核与验收。

角色路由默认从 DSH 模型目录与本机 PATH 自动发现。需要自定义 CLI 模型或权限时，在插件行 `config.roles` 中设置 `cliModel` / `cliPermission` / `cliPromptMode` / `reasoningEffort` / `timeoutMs`；模型路由可用 `provider/model/reasoningEffort` 覆盖。当前 UI 的工作流编排只使用已有五个 Agent，不会凭空创建新的 provider 或 CLI 命令。

## 素材与开发

- 原始素材在 `photo/`，只读；`scripts/make-assets.ps1` 生成 `assets/`，`scripts/inline-assets.mjs` 将图片内联到 `client.js` 的 ASSETS 块。
- Host 后端不依赖额外 npm 包，也不需要构建；通过本地目录 `link:` 安装后，DSH HMR 可热重载修改。
- 后端逻辑测试位于 [backend/test/plugin.test.mjs](../backend/test/plugin.test.mjs)，技术路线和配置说明见 [backend/README.md](../backend/README.md)。当前 `node backend/test/plugin.test.mjs` 覆盖 36 项测试（含活动记录与输入框状态接口）。
