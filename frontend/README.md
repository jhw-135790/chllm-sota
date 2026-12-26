# 多模型协作插件 `@local/chllm-sota`

这是可直接安装的 DSH 完整插件（0.8.0）。`index.js` 是 Host 后端，`client.js` 是模型娘介绍页、工作流编排工作台、输入框里的协作进度小窗与「协作记录（测试版）」页，`cordis.patch.yml` 声明插件行。

> 0.6.0：协作记录支持单条删除与清空历史（运行中保护、二次确认、重写账本并重算汇总）；输入框「多模态协作」图标改为与原生控件一致的单色线性图标（不改胶囊样式）；初始化弹窗可一键把 Kimi Code CLI / MiniMax Code CLI 安装到插件托管目录并自动接入查找路径，不改系统 PATH。
>
> 0.6.1：修复 Kimi reviewer 默认模型别名（`kimi-code/k3.2-flash`）；CLI 就绪判定区分“已安装”与“已登录 / 已配置模型”，Kimi 未登录时明确显示待登录；Kimi reviewer 的思考强度通过 `KIMI_MODEL_THINKING_EFFORT` 透传；工作流选择页新增「模型思考强度」面板，可按角色调档、持久保存并恢复默认。
>
> 0.7.0：修复 CLI 超时造成的强制中断与委派残留——默认 CLI 时限从 30 分钟提高到 60 分钟，MiniMax 在硬截止前 30 秒通过 `--timeout` 自行停止并收尾 Runtime 租约；硬超时/取消/插件停用会优先向 Windows CLI 发送 Ctrl+C 让其收尾，再回退回收进程树，同时记录 worker PID 并清理失效 Runtime 租约；输入框「多模态协作」小窗新增**会话级协作开关**（插件保持开启也可以当前会话不协作）与**快捷工作流选择**（小窗内直接切换当前会话并设为新会话默认）。
>
> 0.8.0：内置工作流精简为四个——**标准协作**（按图一：Kimi K3.1 Pro 规划、DeepSeek V4.1 Flash 后端 + MiniMax M4 前端并行、DeepSeek V4.1 Flash 独立审查，保留 DeepSeek 需求澄清）、**DeepSeek 主理**、**视频生成**（与 DeepSeek 讨论视频内容，交给 MiniMax 具体制作）、**MiniMax 主导**（MiniMax 规划，DeepSeek 生成）。工作流页支持把总指挥改为 CLI Agent（由 DSH 执行主持驱动会话）；同一 id 的工作流修订后，在小窗再次选择会替换旧会话快照。

## 默认工作流：标准协作

开启插件后，新的普通 DSH 会话默认先进入 **标准协作**（按图一调整：总指挥 Kimi K3.1 Pro，后端 DeepSeek V4.1 Flash，前端 MiniMax M4，独立审查改为 DeepSeek V4.1 Flash）：

1. **需求澄清**：先由 **DeepSeek V4.1 Flash**（DSH 模型路由）与用户讨论、确认需求。页面上的“初始化”与本工作流无关，环境检测本身不读取 API Key；缺失 CLI 时可显式点“一键配齐 CLI”。需求阶段只提供 `confirm_requirements` 交接工具；`team_delegate` 在此时调用会被拒绝。
2. **规划与管理**：用户确认后，DeepSeek 提交需求确认单；同一个会话自动切到 **Kimi K3.1 Pro** 总指挥，并立刻进入规划阶段。确认单随交接结果留在对话中，K3.1 Pro 不重复询问已确认内容。
3. **并行实施**：K3.1 Pro 在同一轮里用 `team_delegate` 同时派发 `executor` 后端（**DeepSeek V4.1 Flash**，DSH 原生子会话）与 `designer` 前端（**MiniMax M4**，MiniMax Code CLI），前后端一起开工。
4. **独立审查**：`reviewer` 槽位的 **DeepSeek V4.1 Flash**（DSH 原生子会话；角色键仍是 `reviewer`）审核实现、测试证据与风险。审核意见只会直接回到 K3.1 Pro；由总指挥分类、派给对应执行者修复并复审，直到关键问题关闭再交付。
5. **验收交付**：K3.1 Pro 汇总产物、验证情况与未解决风险。

标准协作不再使用 Kimi K3.2 Flash 审核（Kimi CLI 仅留给自定义工作流）；「视频生成」内置工作流专门走 DeepSeek 讨论 → MiniMax 制作。已经开始的会话保留各自启动时的工作流；切换默认工作流会重新绑定尚未收到用户消息的空白会话，新会话使用新选择。输入框小窗的快捷选择是例外：它会立即切换当前会话并同时设为新会话默认，已开始的会话由新总指挥（或执行主持）直接接管，不再重复需求确认；若同一 id 的工作流结构已修订（如新版标准协作），小窗再次选择会替换旧快照。

## 工作流选择页

左侧导航新增“工作流选择”，对应 `GET/POST /plugins/chllm-sota/workflows`。页面会读取 Host 实时状态并显示 Agent、DSH 模型路由、CLI 的可用性。内置预设：

- **标准协作**（默认）：DeepSeek 需求 → K3.1 Pro 规划 → DeepSeek 后端 + MiniMax 前端并行 → **DeepSeek 独立审查**。
- **DeepSeek 主理**：DeepSeek 先确认需求，再兼任总指挥与后端；MiniMax M4 做前端；无独立审核与视频。
- **视频生成**：先由 DeepSeek 与用户讨论并确认视频内容、制作要求和验收标准，再派发 `role="video"` 交给 MiniMax M4 · 视频通过 MiniMax Code CLI 具体制作与产出；无独立前后端/审查。
- **MiniMax 主导**：MiniMax M4 通过 CLI 担任规划主导（`manager=designer`），DSH 原生 DeepSeek 作为执行主持驱动会话，接收规划后把生成交给 `executor` DeepSeek worker；跳过独立需求澄清。

还可以从预设复制编辑，或从零编排自定义工作流：

- 总指挥、需求澄清、后端、前端、独立审查、视频生成六类角色都可改派；总指挥可选 DSH 原生 Agent（Kimi / DeepSeek）或 CLI Agent（Kimi K3.2 / MiniMax 前端 / MiniMax 视频）；需求澄清仍只能选 DSH 原生 Agent。worker 可在当前五个 Agent 中任选，或设为“总指挥兼任”/“未启用”。
- **CLI 担任总指挥（0.8.0）**：选了 CLI 总指挥后，页面会自动清空不再合法的“总指挥兼任”槽位（需求澄清、后端、前端、审查、视频），并显示说明“MiniMax 主导规划，DeepSeek 作为执行主持按规划委派生成并验收”。根会话由该工作流中已分配的 DSH 原生角色（`backend` / `reviewer` 等，缺省为 DeepSeek）驱动；若执行主持不可用，工作流卡/预览会提示未就绪，小窗切换也会返回 `workflow-not-ready`。提示词要求执行主持先派发 `role="manager"` 获取规划，再交给对应 worker 生成；调度提示词预览的页签标为「执行主持阶段」。
- **更换总指挥的编辑保护**：任何 manager 变更都会清空从旧预设复制的 tagline / description（它们通常写着旧总指挥的职责），并在页面提示“旧简介与团队说明已清空，请按新分工改写名称与说明”；被清空的 `self` 槽位会逐项列在警告提示里，不会静默丢失。这样旧的“DeepSeek 确认需求/兼任后端”不会再进入新的 CLI 主导提示词。
- **单线与无实现阶段**：只有后端或只有前端时，阶段标题用「生成与实施」，隐藏无效的前后端并行开关；两条 lane 都未启用时显示「未安排实现阶段」与说明，不再误写成“分步实施 / 前后端按依赖顺序”。CLI 主导时阶段说明与角色副标题改用规划主导语义，执行主持（DeepSeek）负责验收交付；小窗“验收交付 / 下一步”和“执行主持处理中”也按执行主持显示。
- 总指挥为 CLI 时，`self`（总指挥兼任）不再允许用于任何槽位；服务端校验返回明确错误，UI 也不再提供该选项。
- 前后端同时开工可以开关；需求澄清可以关闭；独立审查和视频可以自由启用或关闭。
- 可填写自定义调度指令，实时查看“调度提示词”预览；缺少 CLI 或模型路由时会给出明确的未就绪警告。
- **模型思考强度（0.6.1，0.8.0 扩展）**：流程下方新增面板，可按角色调整 `low` / `high` / `max`（DeepSeek 另有 `medium`，MiniMax M4 另有 `medium` / `xhigh`）；修改立即保存并用于后续调用，角色卡同步显示当前档位；有自定义时可点「恢复默认强度」。总指挥 / 执行主持 / 执行者走 DSH 原生 `reasoningEffort`，Kimi CLI 审核经 `KIMI_MODEL_THINKING_EFFORT` 传给 Kimi CLI，前端 / 视频 / CLI 主导规划经 `mcode --effort` 传入（调 designer 档位同时影响 MiniMax 前端与 MiniMax 主导规划，规划 provider 读取实时档位）。
- 支持保存/仅保存/应用、编辑、删除、恢复默认；“应用并新建对话”会先应用工作流，再调用 DSH 的新会话入口。
- 自定义工作流、当前选择与思考强度覆盖保存在 `$DSH_HOME/plugin-data/chllm-sota/workflows-<profile>.json`（可由 Host 的 `workflowStore` 选项覆盖；文件只含工作流、阶段状态与 `effortOverrides`，不含对话或任何密钥）。

工作流的完整字段、API 动作、当前限制见 [backend/README.md](../backend/README.md)。

## 输入框里的「多模态协作」小窗

DSH 输入框左下工具行（权限控制 / 可选计划控件之后）新增一个小胶囊「多模态协作 · 已开启 / 未开启」，注册在 `conversation.input.left` 槽位；它的数据来自只读接口 `GET /plugins/chllm-sota/session-status?sessionId=…`。组件自带所需样式（`pulseCss`，随组件挂载，离开页面也生效），不依赖工作流页面先打开。

点击后弹出进度卡（通过宿主的 `useDocumentPortal` 挂到文档体、在输入框上方展开；支持点外关闭、Escape 关闭并把焦点还给入口，关闭按钮也可用）：

- **协作开关（0.7.0）**：小窗顶部是 `role="switch"` 的「协作」开关。关闭后本会话立即恢复用户原来的模型（若仍由插件托管），移除总指挥提示词、`team_delegate` 与 `confirm_requirements`；插件本身和默认工作流仍保持开启，但当前会话按普通对话继续，下一条用户消息也不会自动接回。关闭状态写入会话快照（`collaboration: false`），刷新 / 重载插件后仍保持；再开启会续接之前保存的阶段与需求确认单摘要。正在运行的步骤不会被打断，开关从下一步生效。入口胶囊和弹窗标题会同步显示「已开启 / 未开启」并使用中性色。
- **快捷工作流（0.7.0）**：小窗内新增工作流下拉框（内置与自定义分组；未就绪的工作流带「未就绪」标记），无需先跳到完整工作流页。选择后会立即切换当前会话，并同时作为新会话默认：空白会话按所选工作流从需求澄清（若启用）或规划开始；已开始会话切到新总指挥后直接进入规划/管理，不再次要求需求确认；原用户模型仍作为关闭协作时的恢复目标。关闭协作时也可以先预选，开启后生效。保存中的开关和下拉会互斥禁用，避免重复提交；失败时显示行内错误并保留原状态。
- 切换提示统一为“已切换到「X」并设为新会话默认；当前会话从下一轮起按新工作流执行”（正在跑的工作不中断），不再同时出现“立即切换”和“下一步生效”的矛盾表述。
- **现在处于**：第 N / M 步、阶段名、阶段说明与负责模型（带模型娘小头像）。标准协作的需求阶段显示 DeepSeek V4.1 Flash，规划阶段显示 Kimi K3.1 Pro，并行实施同时显示 DeepSeek 与 MiniMax M4，独立审查显示 DeepSeek V4.1 Flash；视频生成的计划阶段显示 DeepSeek、视频阶段显示 MiniMax M4 · 视频；MiniMax 主导的规划阶段显示 MiniMax M4，生成与实施阶段显示 DeepSeek V4.1 Flash；最后一步是验收交付（总指挥完成收尾后显示“已完成”）。
- **下一步**：下一个启用阶段和负责模型；**接下来**：后续还启用的 2–3 个阶段一览。
- 状态：只有当前阶段真正有对应负责者在跑时才显示“进行中”（`stepRunning`）；若只是总指挥的根级模型调用在跑（如阶段间的整理），显示“总指挥处理中”，不会把上一位 worker 误标为进行中；最后交付完成后显示“已完成”。未接入工作流的会话显示“当前会话尚未接入”，并提示下一条消息后接入；已关闭协作的会话显示「协作已关闭」说明，不显示进度卡；未知会话会展示当前默认工作流首步；接口失败可重试。
- 数据会在弹窗打开时立刻读取，并在打开期间每 3 秒自动刷新；弹窗底部明确标注“按工作流与最近记录推断 · 3 秒刷新”。阶段判定：`phase=requirements` 是需求澄清；`phase=manager` 且还没有本会话的 `delegation` / `cli_call` 记录时为规划管理；之后按最新一条 worker 记录推断到并行实施 / 独立审查 / 视频。若 `nextStep=deliver` 且最后一批 worker 都已完成，之后又出现新的根级 `commander` `model_call`，推进到验收交付；该调用完成且没有 running 记录时 `completed=true`（显示“已完成”）。没有收尾信号时保留最后已到达的 worker 阶段，不臆测已验收。
- 弹窗底部「打开完整工作流页」通过 `layout.selectPanel('chllm-sota')` 切到工作流编排页（复杂编排 / 思考强度仍在那里）；`apply` 注册了 `conversation.input.left` 列表项（id `chllm-sota-pulse`，order 20）。该 slot 在 `InputBar` 的权限/计划 `.modes` 之后（它没有更靠前的独立 slot），所以现实顺序是“完全权限 → 计划控件（如显示）→ 多模态协作小窗”。
- 0.6.0 图标：入口与弹窗标题统一改用 `ICONS.pulse` 的 `currentColor` 多节点汇聚线性图标（15px，与相邻原生线框控件同风格），去掉紫色渐变底、圆形底和投影；0.7.0 在此基础上加入关闭态中性色、开关与快捷工作流控件。

## 协作记录（测试版）

左侧导航新增「协作记录」及活动账本展示页，读取 Host 的 `GET /plugins/chllm-sota/records`（`activity.js` 记录后端由 main 的模型工作记录功能提供，这里补上独立查看页）。该功能已随 `test/activity-ledger` 合入 main；0.6.0 起支持删除记录。

- **总览**：模型 / CLI 调用数、完成 / 失败状态、委派任务数、Token 总量与总量拆分、累计耗时、运行中数量；统计来自完整账本，不受明细筛选影响。
- **按模型用量**：每个模型的调用数、角色、token 占比条与耗时。
- **记录明细**：默认最多显示最近 200 条；可按类型（`model_call` / `cli_call` / `delegation`）、角色、状态筛选；显示“当前显示 / 账本总数”。
- **展开记录**：查看 Provider、通道、会话、父子会话、Agent、关联委派、attempt、轮次 / 步骤、起止时间、结束原因；`usage` 的输入 / 输出 / 缓存读 / 缓存写 / 推理 / 合计；失败 `error`；以及 `prompt` 任务书原文。没有任务书的记录不显示原文区。
- **从输入框进入**：多模态协作弹窗底部新增「查看协作记录」，点击后切到「协作记录」并自动带上当前 `sessionId` 筛选（chip 可清除）。该路径同时验证 `pendingActivitySession` 与 `requestView('activity')` / `layout.selectPanel('chllm-sota')`。
- **演示数据**：没有可展示的真实记录时（或任何时候），点「查看示例数据」可以查看 5 条本地示例（明确标为 DEMO，不写入账本）；「查看真实记录」回到真实接口。演示模式对应 4 个模型、12,600 token 的样例，用于展示数值、占比条、token 明细与任务书。
- **删除记录（0.6.0）**：每条记录右侧有垃圾桶按钮，点击弹出二次确认；运行中记录按钮置灰且接口返回 409，不能删除。确认后真正从账本移除（`DELETE /records?id=…`），并重算总览 / 按模型用量 / token / 耗时，刷新后仍删除。顶部「清空历史记录」在二次确认后清空所有非运行中记录、保留运行中记录（`POST /records { action: "clear-history" }`）。默认只删当前一条，不连带关联的 `delegation` / `model_call`；无批量勾选、撤销或回收站；演示数据不提供删除。弹窗支持取消、Escape / 点遮罩关闭，默认焦点在“取消”。
- **健壮性**：初始加载、读取失败 / 重试、空账本、筛选无结果、刷新中（不反复闪 `aria-busy`）、每 6 秒自动刷新（隐藏页不刷）、筛选后请求竞态保护都有处理；`prefers-color-scheme: dark` 与窄屏均有样式；按钮、筛选控件有键盘焦点样式。

新增组件：`ActivityView`、`activityFormat*`、`createActivityDemoPayload`、`activityMatchesFilters`；新增常量 `RECORDS_URL`；`openActivityStudio(sessionId)` 与 `ComposerPulse` 的 `openActivityStudio` 可选 prop。额外用本地 Host + Edge 自动化验证了筛选、展开、演示、从弹窗进入按会话过滤、英文与暗色；0.6.0 还验证了运行中录制保护、取消 / Escape、单条删除、清空历史、重载保留与统计重算。

## 环境监测、CLI 发现、模型别名匹配、超时与协作开关（0.5.1 → 0.7.0）

**为什么“Kimi API 已配置 / 桌面客户端已安装”仍可能显示未就绪？**

- **模型路由（Kimi API）**：旧版 `pickModel` 只按精确模型 ID 查 `kimi-k3.1-pro`。DSH 自定义 provider 常常把模型暴露为 `kimi-coding / k3.1-pro`，或只在显示名里写 `Kimi K3.1 Pro`；供应商前缀/连字符不同就会误报未就绪。这是本次修复的插件 bug。
- **工作流 CLI**：`reviewer` / `designer` / `video` 实际执行的是独立命令 `kimi` / `mcode`。Kimi 桌面客户端（`Kimi.exe`）和 MiniMax Code 桌面客户端不会自动提供这两个命令：Kimi 安装目录自带的 `kimiim-cli.exe` 是群聊 CLI，MiniMax 的 `mcode-tools` 是 Connector 工具，都不是 Kimi Code CLI / MiniMax Code CLI。旧版初始化又没有把“客户端 ≠ CLI”说清楚，容易让人以为已安装客户端就应为就绪。
- **PATH 快照**：DSH 常驻进程保留启动时的 PATH。用户在 DSH 启动后通过官方脚本或 npm 安装 CLI，新终端能用 `kimi` / `mcode`，DSH 进程却可能仍找不到。

**通用修复**

- **模型别名匹配**：`pickModel` 保持精确 ID 优先，随后按规范化别名匹配（去掉 `kimi` / `deepseek` / `minimax` 等供应商前缀、统一 `- _ / 空格`、去掉标点、对模型 id 与显示名都尝试）；`kimi-k3.1-pro` 可匹配 `kimi-coding / k3.1-pro` 与 `Kimi K3.1 Pro`，`DeepSeek V4.1 Flash` 同理。可用角色 `roles.*` 增加 `matchedBy: "exact" | "alias"` 与 `matchedSpecModel`，不会把 `kimi-k2.5` 之类无关模型当成 K3.1 Pro。
- **CLI 发现**：`findExecutable` / `detectCliAgents` 除当前 PATH 外，还枚举官方安装目录与常见位置：`~/.kimi-code/bin`、`~/.minimax-code`、`%APPDATA%\npm`、`%LOCALAPPDATA%\pnpm`、`~/.bun/bin`、`~/.volta/bin`、`winget\Links`、scoop、chocolatey 等；结果带 `source: "path" | "common" | "explicit"`。`createCliSubagentProvider` 使用同一套发现逻辑，因此安装后不必重启 DSH 即可点「重新检测」使用。
- **分层初始化**：`POST /plugins/chllm-sota/initialize` 现在会刷新并返回 `roles`（模型路由）、`guides`（CLI 安装命令与官方文档链接）、`diagnostics.cliSearchDirs`。弹窗分「桌面客户端 / 工作流 CLI / DSH 模型路由」三层展示；CLI 缺失时直接展示 PowerShell 安装命令、npm 备用命令与官方文档链接，并提供「重新检测」。
- **角色页诊断**：Kimi / MiniMax 角色页的「配置检测」会在下方列出未就绪原因（如“审核: 未找到 Kimi Code CLI…”），不再只有一个红色“未就绪”。工作流页的问题列表也复用同一原因。
- 初始化检测本身仍**只读**：不读取 API Key、不改系统 PATH；只是把“缺什么、为什么、怎么装”说清楚，并在安装后重新扫描。自动安装是单独的显式动作（见下）。

对应 Windows PowerShell 安装命令：

- Kimi Code CLI：`irm https://code.kimi.com/kimi-code/install.ps1 | iex`；npm：`npm install -g @moonshot-ai/kimi-code`（首次使用还需 Git for Windows）。文档：[Kimi Code CLI 开始使用](https://www.kimi.ai/zh-hans/help/kimi-code/cli-getting-started)。
- MiniMax Code CLI：`irm https://filecdn.minimax.chat/public/install.ps1 | iex`；npm：`npm install -g @minimax-ai/code`。文档：[MiniMax Code CLI 快速开始](https://code.minimax.cn/docs/cli/quick-start)。

### 0.6.0：插件托管自动配齐 CLI

- 初始化弹窗在缺失 CLI 时显示「一键配齐 CLI」，命令行工具都安装后改为「重新安装 CLI」；点击后显示两个工具的阶段、进度日志与失败原因，完成后自动重新检测。首次启用时不会静默下载。
- `POST /plugins/chllm-sota/cli/install`（`{}` 自动安装缺失项，`{ force: true }` 重装两项，也可 `{ tools: ["kimi"] }` 指定）返回 202 与 job id；`GET /plugins/chllm-sota/cli/install?id=<job>` 轮询进度。已有任务运行时重复 POST 返回 409 `install-in-progress`。
- 只支持 Windows 自动安装；下载官方安装脚本并设置 `KIMI_INSTALL_DIR` / `KIMI_NO_MODIFY_PATH=1` 与 `MCODE_INSTALL_DIR` / `MCODE_NO_MODIFY_PATH=1`，安装到 `$DSH_HOME/plugin-data/chllm-sota/cli/kimi` 与 `.../cli/minimax`。`commonCliDirectories()` 会优先搜索这两个插件托管目录，因此安装完无需改 PATH、也无需重启 DSH 即可生效（检测结果的 `source` 为 `common`）。
- MiniMax 会先探测 npm 官方源是否可达；不可达时优先改用镜像（默认 `https://registry.npmmirror.com`，可用 `CHLLM_NPM_MIRROR` 覆盖），镜像也失败则回退官方源重试。Kimi 官方 CDN 直接下载。
- 只安装 CLI 二进制与本机运行依赖，不保存登录凭据、不修改系统环境变量；若官方 CLI 仍要求登录，弹窗会明确提示在终端按官方文档完成登录。

### 0.6.1：CLI 就绪判定、Kimi 别名与思考强度

- **Kimi reviewer 别名修正**：Kimi Code CLI 2.11.0 的 `--model` 取 `config.toml` 中的模型别名；`kimi login` 写入的受管别名是 `kimi-code/<modelId>`。默认 `reviewer.cliModel` 从裸 `k3.2-flash` 改为 `kimi-code/k3.2-flash`；已有手动配置的用户仍可通过 `config.roles.reviewer.cliModel` 覆盖。
- **就绪判定**：运行时改用 `detectCliAgentsWithReadiness()`。在命令存在之外，Kimi 读取 `~/.kimi-code/config.toml`（或 `KIMI_CODE_HOME`）的 `default_model` 与 `[models."别名"]`，未登录 / 未配置模型 / 缺少 reviewer 所需别名时 `reviewer.available=false` 且给出 `kimi login` 或别名修复提示；检查到 `~/.minimax/auth`（或 `~/.minimax-code`）与 `config.yaml` 判断 MiniMax 是否已登录 / 配置。`detectCliAgents()` 保留原来的纯命令查找形状供嵌入与测试使用。
- **初始化与工作流提示**：CLI 已安装但未就绪时，初始化弹窗显示琥珀色「已安装 · 待登录 / 配置」，给出原因与可直接在 PowerShell 运行的**完整路径登录命令**（例如 `& "…\\kimi.exe" login`，不依赖系统 PATH）；工作流页的 reviewer 角色卡与就绪列表显示未就绪原因，不再误报全绿。
- **Kimi 强度透传**：`reviewer.reasoningEffort` 默认 `high`，`runCliAgent` 将其写入子进程环境变量 `KIMI_MODEL_THINKING_EFFORT`；Kimi CLI 不接受 `--effort` 参数，所以不走命令行参数。MiniMax 仍通过 `--effort`；DSH 角色通过原生 `reasoningEffort`。
- **强度调节 API**：`POST /plugins/chllm-sota/workflows` 新增 `{ action: "set-effort", roleId, effort }` 与 `{ action: "reset-effort" }`。`effort` 需在该角色允许列表内；传 `null` / `"default"` 或设回默认值会移除单项覆盖。成功返回完整工作流目录（含 `efforts`、`agents[].reasoningEffort`）；变更写入 `effortOverrides`，已挂载且仍由插件托管模型选择的会话会同步到下一次请求；已由用户手动换过模型的会话不被覆盖。
- **可选档位**：commander / reviewer → `low` / `high` / `max`；executor → `low` / `medium` / `high` / `max`；designer / video → `low` / `medium` / `high` / `xhigh` / `max`。默认值为总指挥 `max`、其余 `high`。

### 0.7.0：CLI 超时收尾、进程回收与协作开关

对照《芙莉莲》任务的 `TASK_REPORT.md`，此前的 1800 秒超时有三处缺陷：默认时限偏短；Windows 直接 `taskkill /F` 不给 MiniMax CLI 机会收尾 Runtime；插件停用时没有主动收尾活跃 CLI。本版修改：

- **更长的默认时限**：CLI 默认时限从 30 分钟提高到 **60 分钟**；仍可用 `config.roles.<id>.timeoutMs` 按角色覆盖。超时后不会再静默留下可继续写入文件的 worker。
- **MiniMax 先自行收尾**：`mcode exec` 会收到 `--timeout <timeoutMs - 30s>`（默认 `3570s`；30 秒留给 Runtime 收尾）。到达内置时限后 mcode 自行中止并返回 `status: "timeout"`（退出码 6）；`parseMinimaxJsonOutput` 把它标记为 `timedOut`，`runCliAgent` 记录 `failed` + `finishReason: "timeout"`，保留 usage 与 model，并给出「MiniMax CLI 执行超时…已按内置超时自行停止并退出」诊断。真实 0.9.2 CLI 验证：45 秒上限会传 `--timeout 15s`，约 21 秒内自行退出，记录中保留 19,702 token 用量。
- **硬截止 / 取消 / 停用先礼后兵**：Windows 下先运行 `scripts/console-signal.ps1`，仅当目标控制台的进程列表都属于该 CLI 进程树（不与宿主或无关进程共享）时发送 `CTRL_C_EVENT`；mcode 收到后输出 `cancelled`、收尾并退出，10 秒宽限后才回退 `taskkill /pid <pid> /t /f`。POSIX 使用独立进程组 `SIGTERM`，5 秒后 `SIGKILL`。`dispose()` 会等到子进程 `close` 才结束；插件 effect 清理会逐个 `dispose()` 当前活跃的 CLI 运行。
- **可追踪的 worker 与租约**：`cli_call` 记录新增 `workerPid`、`timeoutMs`，超时/取消仍有诊断；MiniMax 启动前会快照 `runtime-owner-leases/*.owner`，结束后只删除本次新增且 owner PID 已死亡的租约（旧租约和活进程租约不动）。插件下次启动时还会检查上次被记为 `interrupted` 的 `cli_call`，仅在 PID 仍存活且命令行 / 创建时间与记录匹配时回收遗留 worker（防 PID 复用误杀）。真实 0.9.2 验证：45 秒上限的内置超时、12 秒硬超时（Ctrl+C 后取消）、abort 与 dispose（各约 7 秒时触发）四条路径均无新增 owner 租约、无 mcode 残留、renderer 数量不变；后两条的 `workerPid` 已写入记录，退出记录为 `cancelled`。
- **小窗新能力**：会话级协作开关与快捷工作流选择，详见上文「输入框里的『多模态协作』小窗」与 [backend/README.md](../backend/README.md) 的 API 说明。用户原始模型基线 `baseline` 写入会话快照，协作保持开启时重载主机后再关闭也能恢复原模型；用户在协作关闭后或协作期间手动换成的新模型会更新为最新基线（不会被旧快照覆盖）。开启保存失败会回滚提示词 / 工具 / 模型，不会“接口报错但界面又跳回开启”。
- **界面验证（0.7.0）**：本地 Host + Edge 无头 E2E 覆盖初始开启状态、键盘 Enter 关闭、刷新后仍关闭、关闭时预选当时预设、重新开启、切换回「标准协作」、Escape 关闭，以及英文暗色布局；动作期间控件用 `aria-disabled` 而非 `disabled`，键盘焦点在开关和下拉上均保持，控制台异常为 0。
- **界面验证（0.8.0）**：本地 Host + Edge 无头 E2E 覆盖四个内置卡片的名称/顺序/就绪、标准协作新版（DeepSeek 独立审查）、视频生成（DeepSeek 需求 → MiniMax 视频）、MiniMax 主导（MiniMax 规划 → DeepSeek 执行主持/生成）、提示词预览、应用并新建对话、复制编辑时把 manager 改为 MiniMax M4（自动清空 `self` 的 requirements/backend、预览无告警），以及小窗列出四个内置、切到 MiniMax 主导/视频生成后的阶段、负责人、下一步与重载持久；全程 0 console error、0 未捕获异常。截图位于 `%TEMP%\chllm-ui-test\v08-*.png`。

## 简介、作者的话与配图

- 简介文案更新为新的默认流程：DeepSeek V4.1 Flash 需求澄清 → K3.1 Pro 规划管理 → DeepSeek 后端 / MiniMax M4 前端并行 → DeepSeek V4.1 Flash 独立审查；并介绍「DeepSeek 主理」「视频生成」「MiniMax 主导」三个其他内置工作流与自由编排入口。
- 简介头像排里的「工作流选择」不再使用未绑定的图片，而是用与侧栏一致的紫色节点图标圆形头像；Kimi / DeepSeek / MiniMax 三个角色头像保持不变。
- 简介下方新增「作者的话」卡片：三段原文、`— 周末轩` 署名与 `作者：周末轩，Jhw` 作者行；卡片下方是原始红色海报配图（`assets/author-cover.jpg`，由 `photo/作者的话配图.jpg` 内联，4:3 原比例展示）。图片 alt 文本位于 `author.imageAlt`，中英文都可用。

## 其他已实现行为

- 角色调用通道：
  - 总指挥、需求澄清、DSH 原生 worker：走 DSH 模型路由；当前内置 Agent 池为 Kimi K3.1 Pro 与 DeepSeek V4.1 Flash。CLI Agent 也可以担任 `manager`：根会话由该工作流的 DSH 原生执行主持驱动（MiniMax 主导为 DeepSeek），CLI 通过独立 `role="manager"` provider 返回规划，再由执行主持派发 worker。
  - `reviewer`（Kimi K3.2 Flash，仅当工作流把它指派给审查槽位时）与 `designer`/`video`（MiniMax M4）：外部 CLI Agent，通过各自 CLI 的只读 stdin 任务书运行，使用它们自己的文件、终端等工具。标准协作的独立审查已改用 DSH 原生 DeepSeek，不再调用 Kimi CLI。
  - 一个工作流的 worker 槽可以指派任意内置 Agent；被指派为 worker 的 Agent 沿用它的原生传输方式（DSH 子会话或 CLI）。
- 子代理只收到总指挥的任务书；DSH 原生 worker 可通过 `send_message` 继续沟通，CLI worker 是一次性进程，返工时重新派发完整任务书。需要千问生图时由总指挥或 DSH worker 调用已安装 `dsh-image-gen` 的 `generate_image`、`generate_images`、`edit_image`，再把产物路径写进 CLI 任务书。
- 页面“配置检测”读取 `GET /plugins/chllm-sota/status`，显示基础 Agent/模型路由、CLI 和生图/视频工具状态；角色页还会展开未就绪原因。“重新检测”即时刷新。
- 模型工作记录：`activity.js` 把 DSH `model_call`、原生 `delegation`、Kimi/MiniMax 的 `cli_call`（状态、token、耗时与任务书原文）写入 `$DSH_HOME/chllm-sota/activity.jsonl`；`GET /plugins/chllm-sota/records` 提供汇总、筛选与单条查询。输入框进度小窗读取其最近记录，完整查看页为「协作记录（测试版）」。
- 左侧导航底部“初始化”按钮调用 `POST /plugins/chllm-sota/initialize`，分层检测桌面客户端、`kimi` / `mcode` CLI 与 DSH 模型路由，给出安装/修复提示；检测本身只读、不读取 API Key，缺失 CLI 时可显式点“一键配齐 CLI”。
- 关闭插件会卸载总指挥提示词、`team_delegate`、三个 CLI 外部子代理 provider、状态/初始化/工作流接口，并恢复被接管会话的模型；只需在 DSH Plugins 页面切换一次。工作流及会话阶段状态保留，重新开启后会继续读取。

## 安装和使用

1. 在 DSH **设置 → 模型** 中配置 Kimi API（例如自定义 provider `kimi-coding` + 模型 `k3.1-pro`，或 `moonshotai-cn` + `kimi-k3.1-pro`）和现有 DeepSeek 执行者。模型 ID 的供应商前缀、分隔符与显示名差异会自动匹配；总指挥与需求澄清通过 DSH API 调用，不依赖本机 Kimi 客户端。
2. 安装并登录官方 [Kimi Code CLI](https://www.kimi.ai/zh-hans/help/kimi-code/cli-getting-started)（命令 `kimi`）与 [MiniMax Code CLI](https://code.minimax.cn/docs/cli/quick-start)（命令 `mcode`）。推荐在「初始化」里点「一键配齐 CLI」，让插件自动安装到托管目录并接入查找路径（Windows；不改系统 PATH）；也可以按上面的官方命令手动安装。只安装桌面客户端不够。无论哪种方式，若 CLI 仍要求登录，请按官方提示在终端完成登录；之后点「重新检测」。
3. 配好 `dsh-image-gen` 的千问凭据（继续使用现有配置）。在 DSH **Plugins → Add plugin** 选择本目录 `frontend/`，保持“多模型协作”开启。
4. 打开“工作流选择”：保持默认的“标准协作”，或选择「DeepSeek 主理」「视频生成」「MiniMax 主导」，也可编排自己的团队；点“应用并新建对话”或直接到 DSH 新建会话。
5. 标准协作第一轮先用 DeepSeek 确认需求。需求明确后，DeepSeek 调 `confirm_requirements` 交棒给 K3.1 Pro；之后 K3.1 Pro 会按工作流规划、并行派发、由 DeepSeek 独立审查并验收。视频生成则先由 DeepSeek 聊清视频内容，确认后交给 MiniMax M4 · 视频具体制作；MiniMax 主导会由 DeepSeek 执行主持先派发 `role="manager"` 请 MiniMax 规划，再把生成交给 DeepSeek worker。

角色路由默认从 DSH 模型目录与本机 PATH/常见 CLI 安装目录自动发现。需要自定义 CLI 模型或权限时，在插件行 `config.roles` 中设置 `cliModel` / `cliPermission` / `cliPromptMode` / `reasoningEffort` / `timeoutMs`（默认 60 分钟，MiniMax 会提前 30 秒自行收尾）；模型路由可用 `provider/model/reasoningEffort` 覆盖。当前 UI 的工作流编排只使用已有五个 Agent，不会凭空创建新的 provider 或 CLI 命令。

## 素材与开发

- 原始素材在 `photo/`，只读；`scripts/make-assets.ps1` 生成 `assets/`，`scripts/inline-assets.mjs` 将图片内联到 `client.js` 的 ASSETS 块。
- Host 后端不依赖额外 npm 包，也不需要构建；通过本地目录 `link:` 安装后，DSH HMR 可热重载修改。
- 后端逻辑测试位于 [backend/test/plugin.test.mjs](../backend/test/plugin.test.mjs)，技术路线和配置说明见 [backend/README.md](../backend/README.md)。当前 `node backend/test/plugin.test.mjs` 覆盖 66 项测试（含四个内置工作流、新版标准协作的 DeepSeek 独立审查、视频生成与 MiniMax 主导的提示词/委派/阶段/调档，以及模型别名匹配、CLI 标准目录发现与登录 / 模型就绪判定、活动记录与输入框状态接口、账本删除 / 清空历史、CLI 安装任务进度与目标选择、思考强度 API / 持久化 / 会话同步 / reviewer env 透传、CLI 协作超时与进程回收、owner 租约清理、崩溃遗留 worker 校验回收、会话级协作开关 / 基线持久化 / 手动换模型 / 失败回滚、快捷工作流与同 id 修订快照替换、切换/普通聊天后的阶段历史隔离（含 lead 暂不可用期间）、旧空白快照迁移、apply/激活/删除/仅保存的就绪保护）。
