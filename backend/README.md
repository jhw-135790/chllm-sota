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
- **开关**：`agent/created` 与 `agent/inbox/inserted` 在捕获模型前完成切换。禁用插件会卸载总指挥提示词、`team_delegate`、三个 CLI provider、状态/初始化接口，并恢复被接管的当前会话；DSH 全局默认模型配置不变。无第二个开关。
- **接口**：`GET /plugins/chllm-sota/status` 返回角色就绪状态、CLI 路径、模型名和已安装的生图/视频工具，不调用模型。`POST /plugins/chllm-sota/initialize` 只读检测桌面客户端及 `kimi` / `mcode` 命令。

## 电脑上的配置

1. **DSH 模型**：在 **设置 → 模型** 配置 Kimi API（`moonshotai-cn` 或 `moonshotai`，模型 `kimi-k3.1-pro`）。DeepSeek 执行者沿用现有 `deepseek-account / deepseek-flash`。总指挥仍是 DSH 主会话，Kimi 原生 API 之外现在不需要再给 MiniMax 配 DSH 模型路由。
2. **安装并登录 CLI Agent**：按 Kimi Code 与 MiniMax Code 官方文档安装 **Kimi Code CLI**（主命令 `kimi`）和 **MiniMax Code CLI**（主命令 `mcode`），并完成各自登录。确认新开的终端中 `where kimi`、`where mcode` 能返回路径；**安装后重启 DSH**（或在启动 DSH 的终端中刷新 PATH），页面的配置检测应显示两个 CLI 命令可用。
3. **模型设置**：Kimi reviewer 默认使用 `--model k3.2-flash`（Kimi Code 的模型 ID）；需要覆盖时可在插件行 `config.roles.reviewer.cliModel` 指定。MiniMax 默认使用 CLI 已登录/配置的默认模型；如需固定，设 `config.roles.designer.cliModel` / `video.cliModel` 为 `mcode` 接受的 `provider/model[#variant]`。MiniMax 默认 `cliPermission: full`，可用 `cliPermission`、`cliPromptMode`、`reasoningEffort`、`timeoutMs` 覆盖。
4. **图片与插件**：保留 `dsh-image-gen` 及其 DashScope/Qwen 凭据；在 DSH **Plugins** 页面启用/停用“多模型协作”即可切换分工，安装本地插件时选择 `frontend/` 目录。

## 验证

`backend/test/plugin.test.mjs` 覆盖 19 项后端逻辑：角色运输方式、PATH 检测、命令构造、Kimi/MiniMax 输出解析、真实子进程输入输出、委派参数、缺少 CLI 的报错、状态/初始化接口和禁用恢复等。运行：

```powershell
node backend/test/plugin.test.mjs
```

若未安装 `kimi` / `mcode`，页面会明确显示对应角色“未就绪”；`team_delegate` 不会偷偷改用 DSH API 或别的模型。当前这台测试机尚未安装两个 CLI。
