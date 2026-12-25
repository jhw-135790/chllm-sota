# 多模型协作插件：后端技术路线与使用说明

实现状态：**已实现**。完整 DSH 插件位于 [frontend](../frontend/README.md)，Host 后端在 [frontend/index.js](../frontend/index.js)，前端页面在 [frontend/client.js](../frontend/client.js)。

## 技术路线

| 角色 | 调用通道 | 模型 / 命令 |
| --- | --- | --- |
| commander | DSH 模型路由（API） | Kimi K3.1 Pro（`kimi-k3.1-pro`），`max` |
| executor | DSH 原生 `spawn` 子会话 | DeepSeek V4.1 Flash（`deepseek-account/deepseek-flash`） |
| reviewer | 外部 CLI Agent（Kimi Code CLI） | `kimi --model k3.2-flash --prompt --stdin --output-format stream-json` |
| designer | 外部 CLI Agent（MiniMax Code CLI） | `mcode exec --input - --output-format json --permission full --prompt-mode coding --effort high` |
| video | 外部 CLI Agent（MiniMax Code CLI） | 同 designer，独立注册为 `video` 角色 |

- **总指挥**：启用插件后，新建普通 DSH 会话在第一步前自动切到 Kimi K3.1 Pro；已有普通会话的下一次用户输入也会接入。Kimi 使用 DSH 全部原生工具，并额外获得 `team_delegate`。
- **角色委派**：`executor` 仍通过 `ctx.subagents.startActivation({ provider: 'spawn', agentOptions })` 启动 DSH 子会话。`reviewer`、`designer`、`video` 由插件注册为 DSH 外部子代理 provider；`team_delegate` 把任务书通过 stdin 交给子进程，使用各自 CLI Agent 的文件、终端等工具（同一工作目录），读回最终结果后走 DSH 的完成通知。外部 CLI 不继承 DSH 对话，也不能调用 DSH 的 `send_message` 或 `dsh-image-gen` 工具。
- **千问生图**：继续由已安装的 `dsh-image-gen` 完成，由总指挥或 DSH 原生 worker 调用 `generate_image` / `generate_images` / `edit_image`，再把图片路径/链接写进给 CLI worker 的任务书。不重复实现千问接口、不读取密钥。
- **可用性检测**：`detectCliAgents()` 按 PATH/PATHEXT 查找 `kimi` 与 `mcode`，`status` 和页面实时返回 CLI 就绪状态。K3.2 和 MiniMax 不再需要出现在 DSH 的模型目录里；总指挥仍需配好 Kimi K3.1 Pro 的 DSH API 路由。初始化接口同时保留 Windows 桌面客户端检测，并新增 CLI 检测结果。
- **工作记录（0.4.0）**：后端在 `%DSH_HOME%/chllm-sota/activity.jsonl` 持久化每次模型工作状态、时长、token，以及总指挥交给其他 agent 的任务书。没有新增前端查看页面，但已经提供只读记录接口（见下文）。
- **开关**：`agent/created` 与 `agent/inbox/inserted` 在捕获模型前完成切换。禁用插件会卸载总指挥提示词、`team_delegate`、三个 CLI provider、状态/初始化接口，并恢复被接管的当前会话；DSH 全局默认模型配置不变。无第二个开关。
- **接口**：`GET /plugins/chllm-sota/status` 返回角色就绪状态、CLI 路径、模型名和已安装的生图/视频工具，不调用模型。`POST /plugins/chllm-sota/initialize` 只读检测桌面客户端及 `kimi` / `mcode` 命令。

## 电脑上的配置

1. **DSH 模型**：在 **设置 → 模型** 配置 Kimi API（`moonshotai-cn` 或 `moonshotai`，模型 `kimi-k3.1-pro`）。DeepSeek 执行者沿用现有 `deepseek-account / deepseek-flash`。总指挥仍是 DSH 主会话，Kimi 原生 API 之外现在不需要再给 MiniMax 配 DSH 模型路由。
2. **安装并登录 CLI Agent**：按 Kimi Code 与 MiniMax Code 官方文档安装 **Kimi Code CLI**（主命令 `kimi`）和 **MiniMax Code CLI**（主命令 `mcode`），并完成各自登录。确认新开的终端中 `where kimi`、`where mcode` 能返回路径；**安装后重启 DSH**（或在启动 DSH 的终端中刷新 PATH），页面的配置检测应显示两个 CLI 命令可用。
3. **模型设置**：Kimi reviewer 默认使用 `--model k3.2-flash`（Kimi Code 的模型 ID）；需要覆盖时可在插件行 `config.roles.reviewer.cliModel` 指定。MiniMax 默认使用 CLI 已登录/配置的默认模型；如需固定，设 `config.roles.designer.cliModel` / `video.cliModel` 为 `mcode` 接受的 `provider/model[#variant]`。MiniMax 默认 `cliPermission: full`，可用 `cliPermission`、`cliPromptMode`、`reasoningEffort`、`timeoutMs` 覆盖。
4. **图片与插件**：保留 `dsh-image-gen` 及其 DashScope/Qwen 凭据；在 DSH **Plugins** 页面启用/停用“多模型协作”即可切换分工，安装本地插件时选择 `frontend/` 目录。

## 模型工作记录

记录文件默认是 `%DSH_HOME%\chllm-sota\activity.jsonl`（未设置 `DSH_HOME` 时是 `~/.dsh/chllm-sota/activity.jsonl`），每行是某条记录的最新 JSON 快照，按 `id` 取最后一条即可还原状态。文件不进仓库，也不记录 API Key、环境变量或工具输出；`prompt` 会保存总指挥写的完整任务书，可能包含工作区内容，请按内部资料保护。记录写入失败只记 warning，不影响模型调用。

每条记录都有 `id`、`kind`、`role`、`transport`、`model`、`status`、`startedAt`、`finishedAt`、`durationMs`、`usage`、`error`、`finishReason` 等字段。状态为 `running`（工作中）、`completed`、`failed`、`cancelled`（取消或中止）或 `interrupted`（插件禁用/进程结束时仍未收到结束事件）。

| kind | 何时产生 | 说明 |
| --- | --- | --- |
| `model_call` | DSH 每发起一次模型请求（总指挥的每个执行步骤、原生执行者的每次请求） | 从 `agent/assistant-stream` 的 start/usage/finish/end 帧采集模型、provider、状态、token 和开始到结束的实际时长；`attemptId`、`turn`、`step` 可用于排查。原生执行者的调用带 `delegationId`。 |
| `delegation` | `team_delegate` 委派给 DSH 原生 executor 时 | `prompt` 是总指挥写的任务书原文；`durationMs` 是整次子会话从派发到完成的时长，`usage` 是关联 `model_call` 的 token 合计，供查看任务用，**不重复计入**按模型汇总。 |
| `cli_call` | 调用 Kimi Code CLI 或 MiniMax Code CLI 时 | `prompt` 是总指挥写的任务书原文；`durationMs` 是整个 CLI 进程的实际工作用时；`usage` 是该次调用 token；`usageByModel` 保留 Kimi wire 日志按内部模型别名分组的明细，并按模型汇总时归到该角色的 `model`。失败、超时、取消、解析失败也有记录和诊断。 |

`usage` 字段统一为 `{ inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, reasoningTokens, totalTokens }`。输入按 provider 口径分为未缓存、缓存读、缓存写；`reasoningTokens` 是输出中的细节计数，不重复加总；`totalTokens` 优先取 provider 返回值，否则为 `input + output + cacheRead + cacheWrite`。DSH 的 token 来自 `usage` 流帧；MiniMax 来自 `mcode exec` 的 JSON `usage`；Kimi Code CLI 退出后从其会话 `wire.jsonl` 的 `usage.record` 汇总（数据目录默认 `~/.kimi-code`，可用 `KIMI_CODE_HOME` 覆盖）。拿不到 token 时 `usage` 为 `null`，不会伪造数字。

### 读取接口

`GET /plugins/chllm-sota/records` 返回最新 JSON 和工作汇总，不调用模型。支持 `limit`（默认 100，最大 500）、`offset`、`kind`、`role`、`model`、`status`、`sessionId` 查询参数；`id=<记录id>` 返回单条记录（不存在为 404）。其他方法返回 405。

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

## 验证

`backend/test/plugin.test.mjs` 覆盖 26 项后端逻辑：角色运输方式、PATH 检测、命令构造、Kimi/MiniMax 输出解析、真实子进程输入输出、委派参数、缺少 CLI 的报错、状态/初始化接口、禁用恢复，以及 JSONL 持久化/中断恢复、DSH 流帧计时与 token、原生 executor 汇总去重、Kimi wire 日志读取、MiniMax JSON token、prompt 关联和记录接口过滤。运行：

```powershell
node backend/test/plugin.test.mjs
```

若未安装 `kimi` / `mcode`，页面会明确显示对应角色“未就绪”；`team_delegate` 不会偷偷改用 DSH API 或别的模型。当前这台测试机尚未安装两个 CLI。
