# 多模型协作插件：后端技术路线与使用说明

实现状态：**已实现（0.7.0）**。完整 DSH 插件位于 [frontend](../frontend/README.md)，Host 后端在 [frontend/index.js](../frontend/index.js)，前端页面在 [frontend/client.js](../frontend/client.js)。

> 0.5.1：`test/activity-ledger` 的「协作记录」已合入 main；同时修复模型别名匹配误判与 CLI 发现范围过窄，并让初始化接口返回分层诊断。
>
> 0.6.0：协作记录支持单条删除与清空历史（运行中保护、JSONL 原子重写、汇总重算）；输入框多模态协作图标改为单色线性节点图标；初始化弹窗支持插件托管一键安装 Kimi Code CLI / MiniMax Code CLI，链接入查找路径且不改系统 PATH。
>
> 0.6.1：修复 Kimi reviewer 的受管模型别名（`kimi-code/k3.2-flash`）；CLI 就绪判定加入“已安装但未登录 / 未配置模型”诊断；Kimi reviewer 的 `reasoningEffort` 通过 `KIMI_MODEL_THINKING_EFFORT` 透传；新增按角色调思考强度的工作流 API 与 UI，覆盖持久化到 `effortOverrides`。
>
> 0.7.0：修复 CLI 超时与残留——默认 CLI 时限提高到 60 分钟，MiniMax 提前 30 秒通过 `--timeout` 自行中止、收尾并返回结构化 timeout；硬截止 / 取消 / 插件停用优先在 Windows 上向隔离的控制台发送 Ctrl+C 让 mcode 收尾，10 秒后才回退进程树回收，并清理本次新增的失效 Runtime owner 租约；`cli_call` 记录 `workerPid` / `timeoutMs` / `finishReason:"timeout"`；新增会话级协作开关、快捷工作流选择、用户模型基线持久化与失败回滚；支持插件开启时当前会话仍按普通对话运行。

## 默认工作流：标准协作

默认工作流不是“Kimi 一上来就做总指挥”，而是先澄清、再规划、再并行实施、最后独立审核：

| 阶段 | 角色（Agent） | 传输 | 默认行为 |
| --- | --- | --- | --- |
| 需求澄清 | DeepSeek V4.1 Flash（`executor`） | DSH 模型路由，同一主会话 | 只和用户讨论需求；用户确认后调用 `confirm_requirements`，提交需求确认单并交棒 |
| 规划与管理 | Kimi K3.1 Pro（`commander`） | DSH 模型路由，同一主会话 | 接手规划、拆解任务、用 `team_delegate` 收发任务、验收交付 |
| 后端实现 | DeepSeek V4.1 Flash（`executor`） | DSH 原生子会话（`spawn`） | 与前端在同一轮并行开工 |
| 前端实现 | MiniMax M4（`designer`） | MiniMax Code CLI | 与后端在同一轮并行开工 |
| 独立审查 | Kimi K3.2 Flash（`reviewer`） | Kimi Code CLI | 审核结果只直接回到 K3.1 Pro 总指挥，由总指挥派修/复审 |
| 视频生成 | 默认关闭；可在预设/自定义中启用 | MiniMax Code CLI | 可选扩展，不阻塞默认链路 |

实现要点：

- 新会话在 `agent/created` 时先选择需求澄清 Agent 的模型；宿主在需求阶段注册 `confirm_requirements` 与受保护的 `team_delegate`，后者调用会报错。
- `confirm_requirements(summary)` 验收需求摘要后：记录确认单、移除交接工具、把同一会话的模型切到 K3.1 Pro，并把系统提示词换成总指挥阶段。K3.1 Pro 可在对话历史里看到确认单，不再重复提问。
- 总指挥提示词要求：确认、规划后，在同一轮同时派发 `executor`（后端）和 `designer`（前端）；审核员把意见交回总指挥；修完复审后才能交付。
- 若需求澄清 Agent 暂不可用，会由总指挥先以最少问题确认需求并在提示词中注明该缺口；若总指挥不可用，插件不会强行接管会话。
- 需求阶段、确认单、当前工作流和会话阶段会持久化，插件重载或 DSH 重启后从保存点继续，不会因为重启重新回到需求阶段。
- 没有独立需求阶段的工作流（如“直接开工”）会跳过 `confirm_requirements`，总指挥直接开始规划。
- **输入框协作进度**：Host 提供只读 `GET /plugins/chllm-sota/session-status?sessionId=…`，按会话返回当前阶段、下一步与后续步骤；客户端在 DSH 输入框工具行注册「多模态协作 · 已开启」小窗，点击展开进度卡（详见下文）。
- 关闭插件会恢复被接管会话的原始模型，并卸载提示词、工具与界面接口；工作流与会话阶段数据仍保留。

## 工作流模型与扩展

工作流是一个可编辑的 JSON 定义，所有预设与自定义工作流共用同一套结构：

| 字段 | 含义 |
| --- | --- |
| `manager` | 项目总指挥；只能选 DSH 原生 Agent（当前 `commander` / `executor`） |
| `requirements` | 需求澄清；DSH 原生 Agent、`"self"`（总指挥兼任）或 `null`（跳过） |
| `backend` / `frontend` | 后端/前端 worker；五个 Agent 之一、`"self"`（总指挥兼任）或 `null`（未启用） |
| `reviewer` / `video` | 独立审查/视频 worker；同上，可设为 `null` 或 `"self"` |
| `parallel` | 前后端是否在同一轮并行开工，默认 `true` |
| `customPrompt` | 追加到两种阶段提示词中的自定义调度指令（最多 6000 字符） |
| `name` / `tagline` / `description` | 名称、简介与说明；内置预设另有英文版本 |

基础 Agent 池固定为五个：`commander`（Kimi K3.1 Pro）、`executor`（DeepSeek V4.1 Flash）、`reviewer`（Kimi K3.2 Flash · CLI）、`designer`（MiniMax M4 前端 · CLI）、`video`（MiniMax M4 视频 · CLI）。`executor`、`designer`、`reviewer`、`video` 是稳定的 `team_delegate` worker 槽位；`backend` 映射到 `executor`，`frontend` 映射到 `designer`，其余同名。可把任意基础 Agent 指派到任意 worker 槽位；该 Agent 使用自己的原生传输方式，所以例如把 `frontend` 指派给 `commander` 会启动 Kimi DSH 子会话，指派给 `designer` 则走 MiniMax CLI。CLI provider 以基础 Agent 为单位注册，因此跨槽位指派仍能找到正确 provider。

内置预设（`BUILTIN_WORKFLOWS`）：

- `standard`：标准协作（默认）；`requirements=executor`, `manager=commander`, `backend=executor`, `frontend=designer`, `reviewer=reviewer`, `video=null`。
- `ds-lead`：DeepSeek 主理；`manager=executor`, `requirements=self`, `backend=self`, `frontend=designer`, 无独立审核/视频。
- `rapid`：快速双线；关闭独立审核。
- `cinema`：全栈影像；标准协作 + 视频。
- `direct`：直接开工；`requirements=null`。
- `swap`：Kimi 设计互换；`frontend=commander`，由 K3.1 Pro 作为 DSH worker 做前端。

当前边界：UI 与校验只支持这五个基础 Agent；不能在页面里凭空新增一个 DSH provider 或新的 CLI 命令。`config.roles` 仍可覆盖各 Agent 的 provider/model/CLI 模型/权限等参数；自定义指令与工作流名称有服务端长度限制，最多保存 50 个自定义工作流。

## 工作流 API 与持久化

- `GET /plugins/chllm-sota/workflows`：返回 `activeWorkflowId`、`defaultWorkflowId`、工作流列表（每项带 `readiness` 与环境就绪问题）、`agents`（含 `available` / `reason` / `native` / `kind` / `reasoningEffort`）、`efforts`（按角色的 `current` / `default` / `options` / `overridden` 与 `hasOverrides`）、`slots`、`cli` 与 `integrations`。不调用模型，不读取密钥。
- `POST /plugins/chllm-sota/workflows`：JSON 体按 `action` 分支：
  - `apply`：`{ action: "apply", workflowId }` 把内置/自定义工作流设为后续新会话的默认（同时重绑尚未收到用户消息的空白会话）。
  - `save`：`{ action: "save", workflow, activate? }` 新建或更新自定义工作流；内置工作流只读，新建时自动生成 `custom-xxxxxxxx` id；响应含 `savedWorkflowId`。若 `activate: true` 或更新的是当前活动自定义工作流，会立即生效。
  - `delete`：`{ action: "delete", workflowId }` 删除自定义工作流；若它为当前活动工作流则回退到 `standard`。
  - `reset`：`{ action: "reset" }` 清空自定义工作流并把活动工作流重置为 `standard`。
  - `preview`：`{ action: "preview", workflow }` 只校验并返回 `readiness` 与 `prompts`（`requirements` / `manager` 两份原始系统提示词），不保存。
  - `set-effort`（0.6.1）：`{ action: "set-effort", roleId, effort }` 调整单个角色的思考强度；`effort` 必须在该角色允许档位内（commander / reviewer：`low` `high` `max`；executor：`low` `medium` `high` `max`；designer / video：`low` `medium` `high` `xhigh` `max`）；传 `null` / `"default"` 或设回角色默认值会移除该项覆盖。未知角色 400 `invalid-role`，不支持的档位 400 `invalid-effort`。
  - `reset-effort`（0.6.1）：`{ action: "reset-effort" }` 清空全部强度覆盖，恢复配置默认档位。
  - `set-collaboration`（0.7.0）：`{ action: "set-collaboration", sessionId, enabled }` 打开/关闭当前会话的协作。`enabled:false` 时写入会话快照 `collaboration:false`，卸载该会话的协作提示词与工具（`team_delegate` / `confirm_requirements`）并恢复用户模型；`enabled:true` 时按保存的 workflow / phase 续接（无快照则按默认工作流初始化），总指挥未就绪 409 `workflow-not-ready`，无法接入当前会话 409 `workflow-attach-failed`。成功返回完整工作流目录 + `collaborationEnabled`、`attached` 与最新 `session`。缺 sessionId 400 `missing-session-id`；`enabled` 非布尔 400 `invalid-enabled`；保存失败 500 `collaboration-save-failed`。
  - `select-workflow`（0.7.0）：`{ action: "select-workflow", sessionId, workflowId }` 供输入框小窗快捷选择。把所选工作流设为新会话默认（`activeWorkflowId`），同时切换当前会话：尚未收到用户消息的会话按所选工作流从需求澄清 / 规划初始化；已开始会话直接进入新总指挥的规划阶段，不重走需求确认且不清空对话历史；原用户模型仍作为关闭协作时的恢复目标。协作已关闭时只更新会话选择与新会话默认，不接入，待开启后生效。成功返回完整工作流目录 + `session`；缺 sessionId 400 `missing-session-id`；缺 workflowId 400 `missing-workflow-id`；未知 404 `workflow-not-found`；总指挥未就绪 409 `workflow-not-ready`。
  - 错误统一为 `{ ok: false, error, message }`；未知动作 `400 unknown-action`，未知 id `404 workflow-not-found`，存储失败 `500 workflow-save-failed`。
- `GET /plugins/chllm-sota/status` 额外返回 `workflow: { id, name, builtin }`；`roles.*` 在可用的 DSH 角色上带 `matchedBy` / `matchedSpecModel`，`cli.*` 带 `source`（见下文）。
- `POST /plugins/chllm-sota/initialize` 的检测仍是只读（不读取 API Key），返回 `roles`、`guides`、`diagnostics.cliSearchDirs`（见下文）；自动安装由单独的 `POST /plugins/chllm-sota/cli/install` 显式触发。

持久化文件默认位于 `$DSH_HOME/plugin-data/chllm-sota/workflows-<profile>.json`（未设置 `DSH_HOME` 时退回 `~/.dsh`；profile 来自 `DSH_PROFILE`，默认 `default`）。文件包含 `activeWorkflowId`、`customWorkflows`、每个会话的 `workflow` 快照、阶段（`requirements` / `manager`）、需求确认单摘要、`hasUserInput` 标记、关闭协作时的 `collaboration:false`、用户模型基线 `baseline`（只含 `provider` / `model` / `reasoningEffort`）与 `effortOverrides`（仅保存与默认不同的档位）；采用临时文件 + 原子重命名的串行写入。它不包含聊天正文、命令输出或任何密钥。测试与嵌入式使用可通过 `apply(ctx, config, { workflowStore })` 注入存储；传 `workflowStore: false` 可仅使用内存状态。

会话归属规则：在工作流选择页执行 `apply` 时，已开始（收到过用户消息）的会话保留启动时的工作流快照；尚未开始的空白会话会跟随当前默认工作流重新绑定。输入框小窗的 `select-workflow` 是显式例外：它同时切换当前会话并设为新默认，已开始会话由新总指挥直接接管。被关闭协作的会话（`collaboration:false`）不会在 `agent/created` / 收到用户消息时自动接回，必须显式 `set-collaboration { enabled: true }`。

## 输入框协作进度（session-status）

`GET /plugins/chllm-sota/session-status?sessionId=<id>` 是只读的小接口，不调用模型、不返回聊天内容或任务书原文。`sessionId` 必填（缺失返回 400 `missing-session-id`），其他方法返回 405。成功响应包含：

- `sessionId`、`known`（有已保存或活动的会话快照）、`managed`（当前进程里仍有被接管的 Agent）、`collaborationEnabled`（当前会话是否参与协作；关闭后 `managed=false` 而 `known=true`）、`phase`、`requirementsOutcome`、`hasUserInput`、`updatedAt`；
- `workflow`（当前会话的完整规范化定义）、`activeWorkflowId`（新会话默认）、`workflows`（小窗快捷选择用的轻量目录：`id` / `name` / `nameEn` / `tagline` / `taglineEn` / `builtin` / `readiness`）、`agents`（含 `family` / `name` / `available` 的 Agent 目录）与 `workflowStageKeys` 生成的 `steps`；
- `step`（当前阶段；未接入会话为 `null`）、`nextStep`（下一个启用阶段；无下一步为 `null`）、`inferred`（`step` 是否由活动记录推断）、`completed`（总指挥在最后阶段收尾完成时为 `true`）；
- `running`（本会话是否有任意 `running` 活动记录）与 `stepRunning`（是否真的有当前阶段的负责者在跑；总指挥在中间阶段处理收尾时 `running=true` 但 `stepRunning=false`，小窗显示“总指挥处理中”而不是把上一位 worker 标成“进行中”）；
- `activity: { records, calls, delegations, running, totalTokens, durationMs }` 会话级摘要（`calls` = `model_call` + `cli_call`，不含 `delegation`，与全局汇总口径一致）。

阶段键固定为 `requirements`（需求启用时）、`plan`、`build`（后端或前端启用时）、`review`（启用审核时）、`video`（启用视频时）、`deliver`。判定规则（`inferWorkflowStage`）：

1. `phase=requirements` → `requirements`；
2. `phase=manager` 且该 `sessionId` 没有 `delegation` / `cli_call` 记录 → `plan`；
3. 有 worker 记录：优先取状态为 `running` 的记录，否则取 `startedAt` 最新的一条，按 `role` 映射：`executor` / `designer` → `build`，`reviewer` → `review`，`video` → `video`；
4. 当前步骤之后的下一个 `steps` 元素即 `nextStep`；若当前记录已到最后一个阶段则为 `null`。
5. 当 `nextStep=deliver` 且没有 running worker 时，若在最后一批 worker 的结束时间之后出现新的根级 `commander` `model_call`（以 `activity.list()` 的新→旧顺序处理同毫秒并列），就进入 `deliver`、`nextStep=null`；该 `model_call` 完成且无任何 running 记录时 `completed=true`。没有这个信号时仍保留最后已到达的 worker 阶段，不臆测“已验收”。

这只是当前可观察记录下的“最近进展”推断（不额外写入会话日志，不改阶段状态）；若一个阶段没有 worker 记录（例如总指挥兼任实现或自我审查），会继续显示规划阶段与下一步。客户端在弹窗底部明确标注“按工作流与最近记录推断 · 3 秒刷新”。客户端在弹窗打开时立即刷新，打开期间每 3 秒刷新；`step` 为空且 `known=false` 时显示“当前会话尚未接入”，`nextStep` 取默认工作流首步。

客户端在 `conversation.input.left` 注册 `chllm-sota-pulse`（order 20），小窗展开所需的样式随组件自身挂载（`pulseCss`）；「打开工作流选择」通过 `layout.selectPanel('chllm-sota')` 切到主页面，并用 `requestedView` 让 Page 在挂载时选中「工作流选择」。`conversation.input.left` 位于权限/计划控件的 `.modes` 之后，因此实际顺序是「权限 → 计划（若常显）→ 多模态协作小窗」；没有更靠近权限控件的独立 slot。

## 环境检测、CLI 发现、模型别名匹配与自动安装（0.5.1 → 0.6.1）

`POST /plugins/chllm-sota/initialize` 的响应新增：

- `roles`：刚刷新过的 `commander` / `executor` / `reviewer` / `designer` / `video` 解析结果（同 `/status`）；弹窗据此展示 DSH 模型路由是否可用及具体原因。
- `guides: { kimi, minimax }`：`name`、`command`、`docsUrl`、`install`（PowerShell 官方安装命令）、`npm` 备用命令与 `note` / `noteEn`；CLI 缺失时由弹窗展示。
- `diagnostics.cliSearchDirs`：本次 CLI 搜索额外覆盖的常见目录（`PATH` 之外），便于排查“新终端可用、DSH 里找不到”。

### 模型别名匹配

旧 `pickModel` 只接受 `spec.models` 的精确 ID；实际 DSH 自定义 provider 常写成 `kimi-coding / k3.1-pro` 或只把显示名写成 `Kimi K3.1 Pro`，于是 API 已配置仍报“未就绪”。现在：

1. 先按 spec 的 provider 偏好顺序（`moonshotai-cn`、`moonshotai`、`kimi-coding`，然后其他 provider）查找；
2. 同一 provider 内，精确 ID（忽略大小写）或精确显示名优先；
3. 其次按规范化别名匹配：去掉 `kimi` / `moonshot` / `moonshotai` / `deepseek` / `minimax` 供应商前缀，把 `_ / 空格` 统一为 `-`，去掉标点后比较；模型 `id` 与显示 `name` 都会参与；
4. 返回 `{ provider, model, matchedBy: "exact" | "alias", matchedSpecModel }`，写进 `roles.*`；不会把 `kimi-k2.5` 等无关模型误配为 K3.1 Pro。

### CLI 发现

`findExecutable(command, { platform, env, exists, extraDirs })` 保持原来的 PATH + PATHEXT 语义，同时默认追加 `commonCliDirectories()`：优先包含插件托管目录 `$DSH_HOME/plugin-data/chllm-sota/cli/kimi/bin`、`.../cli/kimi`、`.../cli/minimax`、`.../cli/minimax/bin`；Windows 上还包括 `%APPDATA%\npm`、`%LOCALAPPDATA%\pnpm`、Yarn、WinGet Links、`%USERPROFILE%\.kimi-code\bin`、`%USERPROFILE%\.kimi-code`、`%USERPROFILE%\.minimax-code\bin`、`%USERPROFILE%\.minimax-code`、`.bun\bin`、`.local\bin`、`.volta\bin`、scoop / chocolatey，以及 `NPM_CONFIG_PREFIX`、`PNPM_HOME`、`BUN_INSTALL`、`VOLTA_HOME`、`KIMI_INSTALL_DIR`、`MCODE_INSTALL_DIR` 指到的目录；非 Windows 则包含 `~/.local/bin` 与官方安装目录。`detectCliAgents()` 返回每项的 `source: "path" | "common" | "explicit" | null`；`createCliSubagentProvider` 的默认命令查找也走同一逻辑，所以安装 CLI 后无需重启 DSH。

初始化检测本身**不安装任何东西、不修改 PATH、不读取凭据**；自动安装是单独的显式动作。桌面客户端与 CLI 是两套入口：`Kimi.exe` / `MiniMax Code.exe` 被识别为已安装，不代表 `kimi` / `mcode` 命令存在。CLI 缺失时，`resolveCliRole` 的 `reason` 会明确提示“桌面客户端不能替代 CLI”，弹窗给出官方安装命令、文档链接与“一键配齐 CLI”。

### 插件托管 CLI 自动安装（0.6.0）

- `POST /plugins/chllm-sota/cli/install`：JSON 体可为 `{}`（安装当前缺失的 CLI；都就绪时返回 400 `cli-already-ready`）、`{ force: true }`（重装两项）或 `{ tools: ["kimi"] }`（指定 kimi / minimax 非空子集，未知项 400 `invalid-tools`）。成功返回 `202` `{ ok, job }`；已有任务运行中返回 `409 install-in-progress` 并带当前 `job`；非 Windows 返回 400 `unsupported-platform`。
- `GET /plugins/chllm-sota/cli/install?id=<job>`：返回 `{ ok, job }`，不存在为 404 `install-job-not-found`，缺 id 为 400 `missing-job-id`；其他方法 405。`job` 含 `id`、`status`（`running` / `completed` / `failed`）、`message`、`error`、`startedAt`、`finishedAt`、`steps[]`（每项 `id`、`name`、`status`、`message`、`path`、`error`、`logTail`）。任务保存在 Host 进程内，最多保留最近 8 个；完成后会刷新 `state.roles`，弹窗再调用 `/initialize` 刷新展示。
- 安装器由 `installManagedCliTools({ tools, root, env, onEvent })` 实现，可注入 `spawnImpl` / `exists` 测试。Windows 下启动系统 Windows PowerShell 获取并执行官方安装脚本：Kimi 用 `https://code.kimi.com/kimi-code/install.ps1`，MiniMax 用 `https://filecdn.minimax.chat/public/install.ps1`；分别设置 `KIMI_INSTALL_DIR=<root>/kimi`、`KIMI_NO_MODIFY_PATH=1`、`MCODE_INSTALL_DIR=<root>/minimax`、`MCODE_NO_MODIFY_PATH=1`。子进程 PATH 只在当次安装中前置托管目录，**不写用户或系统 PATH**；安装后通过 `findExecutable` 确认命令存在并记录 `path`。
- MiniMax 安装前用带超时的 `HEAD` 探测 `registry.npmjs.org` 是否可达：可达则官方源优先、失败时镜像重试；不可达则直接走镜像（`CHLLM_NPM_MIRROR`，默认 `https://registry.npmmirror.com`），镜像失败回退官方源。安装失败保留日志尾与错误原因，前端可重试。实际验证：Windows 下两工具自动安装成功、命令可找到且用户 PATH 未被修改；MiniMax 实际 CLI 调用通过，Kimi 在未登录时按 0.6.1 的判定如实显示“待登录”，完成 `kimi login` 后 `reviewer` 才会就绪。

### CLI 就绪判定、Kimi 别名与思考强度（0.6.1）

- **命令可用 ≠ 就绪**：`detectCliAgents()` 仍保留原来的纯命令查找形状；运行时的 `detectCliAgentsWithReadiness()` 在命令存在时追加 `ready`、`configured`、`configPath`、`loginCommand` 等字段。Kimi 读取 `~/.kimi-code/config.toml`（或 `KIMI_CODE_HOME`）：要求同时存在 `default_model` 与至少一个 `[models."别名"]`；`kimi login` 之后才会有这些内容。MiniMax 检查 `~/.minimax/auth` 或 `config.yaml`（兼容 `~/.minimax-code`）。未就绪时 `resolveCliRole` 返回 `available:false` 并携带可操作的 `reason`（含完整路径登录命令，如 `& "…\\kimi.exe" login`），不会被 `workflowReadiness` / 初始化弹窗当作可用。
- **Kimi 别名**：`DEFAULT_KIMI_CLI_MODEL = "kimi-code/k3.2-flash"`。Kimi Code CLI 2.11.0 的 `--model` 读取 `config.toml` 的模型别名，`kimi login` 写入的是 `kimi-code/<modelId>`；旧默认裸 `k3.2-flash` 会报 `not configured`。Kimi 若已配置但没有 reviewer 所需别名，`reviewer.available=false` 并提示确认别名或覆盖 `config.roles.reviewer.cliModel`（可兼容旧的自定义裸别名）。
- **Kimi effort 透传**：`DEFAULT_ROLES.reviewer.reasoningEffort = "high"`；`runCliAgent` 对它设置子进程环境变量 `KIMI_MODEL_THINKING_EFFORT`。Kimi CLI 没有 `--effort` 参数；MiniMax 仍使用 `--effort`；DSH 角色使用原生 `reasoningEffort`。
- **强度调节**：`handleWorkflowAction` 的 `set-effort` / `reset-effort` 更新 `state.effortOverrides`、修改 `state.definitions` 中的 `reasoningEffort` 并刷新 `state.roles`；CLI provider 持有同一份 spec 对象，因此新的 reviewer env / MiniMax `--effort` 会对下一次调用生效。已挂载且仍由插件持有模型选择的 DSH 会话会通过 `syncManagedRoutesToEffort()` 更新下一次请求；用户手动换过模型的会话不动。`efforts` 会随 `GET /workflows` 返回；初始 `hasOverrides=false`，无覆盖时默认总指挥 `max`、其余 `high`。
- **兼容**：旧的 workflow 文件没有 `effortOverrides` 时按空对象读取；`detectCliAgents` / `resolveRoles` 的既有测试注入（缺少 ready 字段）按可用处理。

## CLI 超时、进程回收与协作开关（0.7.0）

### 超时与残留进程

`TASK_REPORT.md` 记录的事故链路是：MiniMax CLI 跑到旧默认的 1800 秒硬截止，`runCliAgent` 直接用 `taskkill /pid <cmd> /t /f` 强杀；mcode 没有机会执行自己的收尾，Runtime 留下的后台 renderer 继续挂在已运行的 MiniMax 主进程下；同时插件停用只卸载提示词与 provider，不会收尾仍在跑的 CLI。修复如下：

1. **给任务更合理的时限**：`CLI_DEFAULT_TIMEOUT_MS` 从 30 分钟改为 **60 分钟**；`config.roles.<id>.timeoutMs` 仍可覆盖。达到硬截止的 CLI 不再被当成“可以继续写入文件”的后台任务。
2. **先让 MiniMax 自己收尾**：`buildCliInvocation(spec, task, { timeoutMs })` 对 MiniMax 追加 `--timeout <timeoutMs − 30s>`（默认 `3570s`；短于 31 秒的测试/极短上限不追加）。mcode 到达内置时限会中止 Run、返回 `status:"timeout"`（退出码 6）并执行 shutdown；`parseMinimaxJsonOutput` 对 timeout 结果标记 `timedOut:true`。`runCliAgent` 把它记为 `failed` / `finishReason:"timeout"`，保留 `usage` / `model`，诊断写明「MiniMax CLI 执行超时（上限 … 秒）；已按内置超时自行停止并退出」，不再笼统报“退出码 6”。
3. **硬截止 / 取消 / 停用先礼后兵**：`timeoutMs` 的硬定时器仍在；若 CLI 仍未退出、用户中止或插件停用，优先让 mcode 走自己的取消收尾。Windows 下 `signalWindowsConsoleTree()` 运行 `frontend/scripts/console-signal.ps1`：只有目标控制台的进程列表全部属于该 CLI 进程树（不含宿主或无关进程）时才发送 `CTRL_C_EVENT`，随后等待最多 10 秒（`WINDOWS_GRACEFUL_STOP_GRACE_MS`），mcode 未退出或 helper 无法附着 / 控制台共享时再回退 `taskkill /pid <pid> /t /f`。POSIX 将 CLI 放入独立进程组，先 `SIGTERM`，5 秒后 `SIGKILL`。`dispose()` 会等待子进程 `close` 后再结束；插件 effect 的清理会遍历 `activeCliRuns` 逐一 `dispose()`。
4. **记录 worker PID、租约清理与超时**：`cli_call.startRecord` 写入 `timeoutMs`，spawn 后补写 `workerPid`；超时/取消的记录带诊断。MiniMax 启动前 `snapshotMinimaxOwnerLeases(env)` 快照 `runtime-owner-leases/*.owner`，结束后 `cleanupMinimaxStaleOwnerLeases(before, env)` 只清理本次新增且 owner PID 已死亡的 `.owner` 文件（旧租约、活进程租约不动；显式 `MINIMAX_DATA_DIR` 时只检查该目录）。真实 0.9.2 验证：45 秒上限对应的 15 秒内置超时约 21.1 秒退出并保留 `finishReason:"timeout"`、`workerPid` 与 19,702 token 的 `usage`；12 秒硬超时由 Ctrl+C 取消、abort 与 dispose（各约 7 秒触发）也都能收尾——四条路径均无新增 owner 租约、无 mcode 残留，MiniMax renderer 数量未增加；后两条记录为 `cancelled`，`workerPid` 保留。
5. **宿主崩溃后的启动回收**：Windows 下 `apply` 异步调用 `cleanupStaleCliWorkers(activity)`，只检查上次加载被标为 `interrupted` 且有 `workerPid` 的 `cli_call`。它通过 CIM 读取该 PID 的命令行与创建时间；只有命令行仍像对应 CLI（MiniMax 含 `mcode…exec`，Kimi 含 `kimi…--prompt/--stdin/stream-json`）且创建时间落在记录开始时间 −2 分钟 ~ +5 分钟内才 `taskkill /T /F`，成功后写入 `staleWorkerReaped:true` 并追加错误说明；已回收记录不会重复杀。命令行 / 时间不匹配（PID 被复用）或非 Windows 时不做处理，避免误杀。

### 会话级协作开关与快捷工作流

- 会话快照新增可选 `collaboration:false`（旧记录没有该字段按参与协作处理）。`ensureWorkflowSession` 看到它就直接返回，`agent/created` 与 `agent/inbox/inserted` 都不会把会话重新接回；`agent/inbox/inserted` 只更新 `hasUserInput`，以便关闭协作期间聊过天的会话在重新开启后进入总指挥阶段。
- `set-collaboration false` 先持久化状态，再 `disposeManagedAgent(agent, true)` 恢复用户模型；`true` 先确认工作流总指挥可用，再按保存的 phase / 需求摘要调用 `ensureWorkflowSession`；没有快照的空白会话从需求阶段（若启用且就绪）或规划阶段开始。
- `select-workflow` 仅在持久化/接入失败时回滚。开始过的会话切换工作流时，通过 `ensureWorkflowSession(agent, { baseline: previousBaseline })` 保留原用户模型作为恢复目标；随后 `rebindUnstartedSessions(sessionId)` 让其他空白会话跟随新默认，当前会话不重复重绑。
- **用户模型基线持久化**：会话快照可带 `baseline`（只含 `provider` / `model` / `reasoningEffort` 的模型选择，不含密钥）；`normalizeWorkflowSessions` 用 `normalizeSessionRoute` 清洗旧数据，`ensureWorkflowSession` 在当前选择仍属于插件路由（`ownedSelections`）时优先使用保存的 baseline，因此“协作保持开启时重载 Host，再关闭协作”仍恢复用户原来的模型。`effectiveSessionBaseline(agent, entry, saved)` 会把“用户手动选的非插件模型”视为更新的基线：协作关闭后手动换成 V，或协作中手动换成 V 再切换工作流 / 关闭，都会以 V 作为新的恢复目标，不会被旧快照覆盖；旧快照没有 baseline 时才回退到当前模型 / DSH 默认。
- **保存失败回滚**：`set-collaboration enabled:true` 的 `queuePersist()` 失败时，如果本次刚调用 `ensureWorkflowSession()` 接入了提示词 / 工具，会 `disposeManagedAgent(liveAgent, true)` 恢复模型，并把 `sessionStates` 回滚到先前快照、尽力重写旧状态后返回 500；客户端失败分支也会重新 `GET session-status` 对齐界面，避免出现“接口报错但仍显示已开启”。
- 会话状态响应新增 `collaborationEnabled`、`activeWorkflowId` 与轻量 `workflows` 目录，供小窗开关与下拉框使用，不返回提示词、聊天正文或密钥。

## 电脑上的配置

1. **DSH 模型**：在 **设置 → 模型** 配置 Kimi API（`kimi-coding / k3.1-pro`、`moonshotai-cn / kimi-k3.1-pro`、`moonshotai / kimi-k3.1-pro` 等别名均可自动匹配）和现有 DeepSeek（`deepseek-official / deepseek-flash` 等）。默认工作流需要 DeepSeek 做需求澄清/后端、Kimi K3.1 Pro 做规划管理。
2. **安装并登录 CLI Agent**：推荐在初始化弹窗点「一键配齐 CLI」，让插件按上文安装到托管目录并接入查找路径（Windows，不改系统 PATH）。也可以按 [Kimi Code CLI 开始使用](https://www.kimi.ai/zh-hans/help/kimi-code/cli-getting-started) 与 [MiniMax Code CLI 快速开始](https://code.minimax.cn/docs/cli/quick-start)，或使用初始化弹窗中的 PowerShell 命令手动安装 **Kimi Code CLI**（`kimi`）与 **MiniMax Code CLI**（`mcode`）。仅安装桌面客户端不够；若 CLI 仍要求登录，按官方提示在终端完成登录，再点「重新检测」。
3. **模型设置**：Kimi reviewer 默认使用 `--model kimi-code/k3.2-flash`（Kimi CLI 登录后的受管别名；旧手动配置可覆盖 `config.roles.reviewer.cliModel`）。MiniMax 默认使用 CLI 已登录的默认模型；可设 `config.roles.designer.cliModel` / `video.cliModel`。`cliPermission`、`cliPromptMode`、`reasoningEffort`、`timeoutMs` 也可覆盖（`timeoutMs` 默认 60 分钟；MiniMax 会提前 30 秒通过 `--timeout` 自行收尾）；其中 reviewer 的 `reasoningEffort` 会写入 `KIMI_MODEL_THINKING_EFFORT`，designer/video 的会写成 `mcode --effort`。日常调档也可直接用工作流页的「模型思考强度」面板。
4. **图片与插件**：保留 `dsh-image-gen` 及其 DashScope/Qwen 凭据；在 DSH **Plugins** 页面启用/停用“多模型协作”。安装本地插件选择 `frontend/` 目录。

## 模型工作记录

记录文件默认是 `%DSH_HOME%\chllm-sota\activity.jsonl`（未设置 `DSH_HOME` 时是 `~/.dsh/chllm-sota/activity.jsonl`），每行是某条记录的最新 JSON 快照，按 `id` 取最后一条即可还原状态。文件不进仓库，也不记录 API Key、环境变量或工具输出；`prompt` 会保存总指挥写的完整任务书，可能包含工作区内容，请按内部资料保护。记录写入失败只记 warning，不影响模型调用。输入框小窗的阶段推断会读取当前会话的最近 `delegation` / `cli_call` 记录（只读）；完整查看页为「协作记录（测试版）」，由 `/records` 接口提供数据与删除操作。

每条记录都有 `id`、`kind`、`role`、`transport`、`model`、`status`、`startedAt`、`finishedAt`、`durationMs`、`usage`、`error`、`finishReason` 等字段。状态为 `running`（工作中）、`completed`、`failed`、`cancelled`（取消或中止）或 `interrupted`（插件禁用/进程结束时仍未收到结束事件）。

| kind | 何时产生 | 说明 |
| --- | --- | --- |
| `model_call` | DSH 每发起一次模型请求（总指挥的每个执行步骤、原生执行者的每次请求） | 从 `agent/assistant-stream` 的 start/usage/finish/end 帧采集模型、provider、状态、token 和开始到结束的实际时长；`attemptId`、`turn`、`step` 可用于排查。原生执行者的调用带 `delegationId`。 |
| `delegation` | `team_delegate` 委派给 DSH 原生 executor 时 | `prompt` 是总指挥写的任务书原文；`durationMs` 是整次子会话从派发到完成的时长，`usage` 是关联 `model_call` 的 token 合计，供查看任务用，**不重复计入**按模型汇总。 |
| `cli_call` | 调用 Kimi Code CLI 或 MiniMax Code CLI 时 | `prompt` 是总指挥写的任务书原文；`durationMs` 是整个 CLI 进程的实际工作用时；`usage` 是该次调用 token；`usageByModel` 保留 Kimi wire 日志按内部模型别名分组的明细，并按模型汇总时归到该角色的 `model`。失败、超时、取消、解析失败也有记录和诊断；0.7.0 起带 `workerPid`、`timeoutMs`，超时记录 `finishReason:"timeout"`。 |

`usage` 字段统一为 `{ inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, reasoningTokens, totalTokens }`。输入按 provider 口径分为未缓存、缓存读、缓存写；`reasoningTokens` 是输出中的细节计数，不重复加总；`totalTokens` 优先取 provider 返回值，否则为 `input + output + cacheRead + cacheWrite`。DSH 的 token 来自 `usage` 流帧；MiniMax 来自 `mcode exec` 的 JSON `usage`；Kimi Code CLI 退出后从其会话 `wire.jsonl` 的 `usage.record` 汇总（数据目录默认 `~/.kimi-code`，可用 `KIMI_CODE_HOME` 覆盖）。拿不到 token 时 `usage` 为 `null`，不会伪造数字。

### 读取接口

`GET /plugins/chllm-sota/records` 返回最新 JSON 和工作汇总，不调用模型。支持 `limit`（默认 100，最大 500）、`offset`、`kind`、`role`、`model`、`status`、`sessionId` 查询参数；`id=<记录id>` 返回单条记录（不存在为 404）。

```json
{
  "ok": true,
  "summary": {
    "totals": { "modelCalls": 1, "delegations": 1, "durationMs": 750, "usage": { "...": "token counts" } },
    "byModel": [
      { "model": "kimi-k3.1-pro", "roles": ["commander"], "calls": 1, "statuses": { "completed": 1 }, "durationMs": 500, "usage": {} }
    ],
    "byRole": []
  },
  "records": []
}
```

`byModel` / `byRole` 的 token、调用次数和时长只汇总 `model_call` 与 `cli_call`，`delegation` 只是任务及 prompt 记录，避免 DSH 原生执行者被计两次。需要看总指挥给其他 agent 的提示词时，读取 `records` 中带非空 `prompt` 的记录：原生 executor 在 `delegation`，Kimi/MiniMax 在 `cli_call`。

### 删除接口（0.6.0）

- `DELETE /plugins/chllm-sota/records?id=<记录id>`：单条永久删除。成功 200 `{ ok, deleted: true, id, summary, totalRecords }`；缺 id 400 `missing-record-id`；不存在 404 `record-not-found`；运行中 409 `record-running`（`ActivityLog.deleteRecord` 拒绝删除，避免进行中的流/任务丢失结束更新目标）；账本重写失败 500 `record-delete-failed`，内存状态回滚。
- `POST /plugins/chllm-sota/records`，JSON `{ "action": "clear-history" }`：删除全部非 `running` 记录、保留运行中记录；200 `{ ok, cleared, kept, summary, totalRecords }`，未知 action 返回 400 `unknown-action`，重写失败 500 `record-clear-failed`。
- 其他方法返回 405。删除不自动级联关联的 `delegation` / `model_call` / `cli_call`；没有批量选择或撤销。
- 持久化：JSONL 是快照追加日志，删除必须重写文件。`ActivityLog.#persistAll()` 只写当前最新快照（被删 id 的历史快照一并移除），先写同目录临时文件再原子重命名；失败时恢复删除前的 `order` / `records`。`summary()` 从当前记录即时重算，所以总览、按模型 / 角色统计、token 与耗时随删除立即更新。运行中的记录会在重新加载账本时按原有规则对账为 `interrupted`。

## 验证

`backend/test/plugin.test.mjs` 当前覆盖 53 项逻辑：默认工作流结构与 DeepSeek→Kimi 交接、`confirm_requirements` 的阶段与工具权限、需求确认单/阶段跨宿主重载、默认五 Agent 的 CLI/DSH 路由、跨槽位指派、自定义工作流保存与重载、空白会话重绑与已开始会话快照、`GET/POST /workflows` 预览/校验/回滚/删除/重置、状态与初始化接口（含 `roles`/`guides`/`cliSearchDirs` 与托管目录）、模型别名匹配（供应商前缀与显示名；无关模型不误配）、CLI 标准目录发现与登录 / 模型就绪判定、文件存储原子读写、禁用恢复，活动账本的 `model_call` / `delegation` / `cli_call` 记录、token/耗时汇总、`GET /records` 过滤、`GET /session-status` 的阶段推断和下一步，0.6.0 的 `DELETE /records` / 清空历史（运行中保护、JSONL 重写、重读、汇总重算）与 CLI 安装任务（进度、目标选择、就绪拒绝、强制重装、错误校验），0.6.1 的思考强度 API（设值 / 校验 / 回退 / 持久化 / 重载 / 重置 / 已挂载会话同步 / reviewer `KIMI_MODEL_THINKING_EFFORT` 透传），以及 0.7.0 的 CLI 协作超时 / 硬超时回收 / worker PID / 插件停用清退 / owner 租约清理 / 崩溃遗留 worker 校验回收、会话级协作开关 / 持久化 / 重载 / 恢复用户模型 / 基线跨重载 / 手动换模型 / 保存失败回滚，和快捷工作流切换当前会话与空白会话默认。

```powershell
node backend/test/plugin.test.mjs
```

0.7.0 额外做了本机联调（不计入 53 项逻辑测试）：真实 `mcode` 0.9.2 用 45 秒上限（传 `--timeout 15s`）运行故意睡眠的任务，约 21.1 秒后按内置超时退出，ledger 为 `failed` / `finishReason:"timeout"`、带 `workerPid` 与 usage；12 秒硬超时由 Ctrl+C 取消、`AbortController.abort()` 与 `dispose()` 三条路径分别在约 16.6s / 13.1s / 13.2s 收尾，均无残留 mcode 进程、无新增 Runtime owner 租约，MiniMax renderer 仍只有实验前的 24720、22412；本地 Host + Edge 无头浏览器验证了小窗键盘开关与焦点保持、关闭态重载持久、关闭时预选工作流、重新开启、切换工作流及中英文暗色布局，控制台无异常。

若未安装 `kimi` / `mcode`，工作流页面会把对应 Agent/角色标为未就绪，`team_delegate` 会返回明确的缺失命令原因；不会偷偷改用 DSH API 或其他模型。工作流选择页的“调度提示词”会实时展示后端真正生成的提示词。
