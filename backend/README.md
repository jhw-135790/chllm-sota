# 多模型协作插件：后端技术路线与使用说明

实现状态：**已实现（0.4.0）**。完整 DSH 插件位于 [frontend](../frontend/README.md)，Host 后端在 [frontend/index.js](../frontend/index.js)，前端页面在 [frontend/client.js](../frontend/client.js)。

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

- `GET /plugins/chllm-sota/workflows`：返回 `activeWorkflowId`、`defaultWorkflowId`、工作流列表（每项带 `readiness` 与环境就绪问题）、`agents`（含 `available` / `reason` / `native` / `kind`）、`slots`、`cli` 与 `integrations`。不调用模型，不读取密钥。
- `POST /plugins/chllm-sota/workflows`：JSON 体按 `action` 分支：
  - `apply`：`{ action: "apply", workflowId }` 把内置/自定义工作流设为后续新会话的默认（同时重绑尚未收到用户消息的空白会话）。
  - `save`：`{ action: "save", workflow, activate? }` 新建或更新自定义工作流；内置工作流只读，新建时自动生成 `custom-xxxxxxxx` id；响应含 `savedWorkflowId`。若 `activate: true` 或更新的是当前活动自定义工作流，会立即生效。
  - `delete`：`{ action: "delete", workflowId }` 删除自定义工作流；若它为当前活动工作流则回退到 `standard`。
  - `reset`：`{ action: "reset" }` 清空自定义工作流并把活动工作流重置为 `standard`。
  - `preview`：`{ action: "preview", workflow }` 只校验并返回 `readiness` 与 `prompts`（`requirements` / `manager` 两份原始系统提示词），不保存。
  - 错误统一为 `{ ok: false, error, message }`；未知动作 `400 unknown-action`，未知 id `404 workflow-not-found`，存储失败 `500 workflow-save-failed`。
- `GET /plugins/chllm-sota/status` 现在额外返回 `workflow: { id, name, builtin }`，原有角色/CLI/生图字段保持不变。
- `POST /plugins/chllm-sota/initialize` 仍是只读本地环境检测（桌面客户端、CLI 命令），不安装、不读取 API Key。

持久化文件默认位于 `$DSH_HOME/plugin-data/chllm-sota/workflows-<profile>.json`（未设置 `DSH_HOME` 时退回 `~/.dsh`；profile 来自 `DSH_PROFILE`，默认 `default`）。文件包含 `activeWorkflowId`、`customWorkflows`、每个会话的 `workflow` 快照、阶段（`requirements` / `manager`）、需求确认单摘要与 `hasUserInput` 标记；采用临时文件 + 原子重命名的串行写入。它不包含聊天正文、命令输出或任何密钥。测试与嵌入式使用可通过 `apply(ctx, config, { workflowStore })` 注入存储；传 `workflowStore: false` 可仅使用内存状态。

会话归属规则：已开始（收到过用户消息）的会话保留启动时的工作流快照；尚未开始的空白会话会跟随当前默认工作流重新绑定。工作流选择页提示了这一点，新会话则总是使用当前默认工作流。

## 电脑上的配置

1. **DSH 模型**：在 **设置 → 模型** 配置 Kimi API（`moonshotai-cn` 或 `moonshotai`，模型 `kimi-k3.1-pro`）和现有 DeepSeek（`deepseek-account / deepseek-flash`）。默认工作流需要 DeepSeek 做需求澄清/后端、Kimi K3.1 Pro 做规划管理。
2. **安装并登录 CLI Agent**：按 Kimi Code 与 MiniMax Code 官方文档安装 **Kimi Code CLI**（`kimi`）和 **MiniMax Code CLI**（`mcode`），并完成各自登录。确认新终端里 `where kimi`、`where mcode` 有路径；**安装后重启 DSH**（或刷新启动 DSH 终端的 PATH），工作流页面的 Agent 检测应显示 CLI 可用。
3. **模型设置**：Kimi reviewer 默认使用 `--model k3.2-flash`；可在 `config.roles.reviewer.cliModel` 覆盖。MiniMax 默认使用 CLI 已登录的默认模型；可设 `config.roles.designer.cliModel` / `video.cliModel`。`cliPermission`、`cliPromptMode`、`reasoningEffort`、`timeoutMs` 也可覆盖。
4. **图片与插件**：保留 `dsh-image-gen` 及其 DashScope/Qwen 凭据；在 DSH **Plugins** 页面启用/停用“多模型协作”。安装本地插件选择 `frontend/` 目录。

## 验证

`backend/test/plugin.test.mjs` 当前覆盖 28 项逻辑：默认工作流结构与 DeepSeek→Kimi 交接、`confirm_requirements` 的阶段与工具权限、需求确认单/阶段跨宿主重载、默认五 Agent 的 CLI/DSH 路由、跨槽位指派、自定义工作流保存与重载、空白会话重绑与已开始会话快照、`GET/POST /workflows` 预览/校验/回滚/删除/重置、状态与初始化接口、文件存储原子读写、禁用恢复等。

```powershell
node backend/test/plugin.test.mjs
```

若未安装 `kimi` / `mcode`，工作流页面会把对应 Agent/角色标为未就绪，`team_delegate` 会返回明确的缺失命令原因；不会偷偷改用 DSH API 或其他模型。工作流选择页的“调度提示词”会实时展示后端真正生成的提示词。
