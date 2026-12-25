# 多模型协作插件 `@local/chllm-sota`

这是可直接安装的 DSH 完整插件。`index.js` 是 Host 后端，`client.js` 是模型娘介绍页，`cordis.patch.yml` 声明插件行。

## 已实现行为

- 开启插件后，新会话自动交给 **Kimi K3.1 Pro** 总指挥（由 DSH 模型路由调用）；已打开的主会话在下一次用户输入时也会接入。子代理、分叉会话不会被误切换。总指挥保留 DSH 原有全部工具，并能通过 `team_delegate` 分工。
- 角色执行方式：
  - `executor`：DeepSeek V4.1 Flash，DSH 原生 `spawn` 子会话；
  - `reviewer`：Kimi K3.2 Flash，交给本机 **Kimi Code CLI**（`kimi --model k3.2-flash --prompt --stdin --output-format stream-json`），使用它自己的工具；
  - `designer` / `video`：**MiniMax Code CLI**（`mcode exec`，stdin 任务书，JSON 结果），使用它自己的文件、终端等工具。默认 `--permission full --prompt-mode coding --effort high`，模型用 CLI 默认值，可通过 `config.roles` 覆盖。
- 子代理只收到总指挥的任务书；DSH 原生 worker 通过 `send_message` 继续沟通，CLI worker 是一次性进程，返工时重新派发完整任务书。需要千问生图时由总指挥或 DSH worker 调用已安装 `dsh-image-gen` 的 `generate_image`、`generate_images`、`edit_image`，再把产物路径写进 CLI 任务书。
- 页面“配置检测”读取 `GET /plugins/chllm-sota/status`：总指挥/执行者看 DSH 模型路由，审核与 MiniMax 看本机 CLI 命令是否存在，同时显示生图/视频工具状态。“重新检测”即时刷新。
- 左侧导航底部“初始化”按钮调用 `POST /plugins/chllm-sota/initialize`，同时检测 Windows 上的 Kimi/MiniMax 桌面客户端与 `kimi` / `mcode` 命令，在弹窗中逐项显示状态；只读，不安装、不读取 API Key。
- 关闭插件会卸载总指挥提示词、`team_delegate`、三个 CLI 外部子代理 provider、状态与初始化接口，并恢复被接管的当前会话；新会话回到 DSH 默认模型。只需在 DSH Plugins 页面切换一次。
- 后端新增模型工作记录（0.4.0）：写入 `%DSH_HOME%/chllm-sota/activity.jsonl`，记录 DSH 模型调用状态/token/时长、CLI Agent 调用状态/token/时长，以及总指挥发给 executor/reviewer/designer/video 的任务书原文；通过 `GET /plugins/chllm-sota/records` 读取和筛选。暂不包含前端查看页面，字段和用法见 [backend/README.md](../backend/README.md)。

## 安装和使用

1. 在 DSH **设置 → 模型** 中配置 Kimi API（`moonshotai-cn` 或 `moonshotai`，模型 `kimi-k3.1-pro`）和现有 DeepSeek 执行者。总指挥通过 DSH API 调用，不依赖本机 Kimi 客户端。
2. 安装并登录官方 [Kimi Code CLI](https://www.kimi.com/code/docs/kimi-code-cli/guides/getting-started.html)（命令 `kimi`）与 [MiniMax Code CLI](https://code.minimax.cn/docs/cli/quick-start)（命令 `mcode`）。在终端确认 `where kimi`、`where mcode` 有路径；安装完成后重启 DSH，使其继承新的 PATH。
3. 配好 `dsh-image-gen` 的千问凭据（继续使用现有配置）。在 DSH **Plugins → Add plugin** 选择本目录 `frontend/`，保持“多模型协作”开启。
4. **新建对话**输入总任务。Kimi 先写计划和自包含任务书，再调用 `team_delegate`：`executor` 进入 DSH 原生子会话，`reviewer` / `designer` / `video` 交给对应 CLI Agent 进程；完成后结果以 DSH 完成通知回到总指挥。
5. 关闭分工只需在 Plugins 页面停用插件，不需要改模型配置或代码。

角色路由默认从 DSH 模型目录与本机 PATH 自动发现。需要自定义 CLI 模型或权限时，在插件行 `config.roles` 中设置 `cliModel` / `cliPermission` / `cliPromptMode` / `reasoningEffort` / `timeoutMs`；模型路由可用 `provider/model/reasoningEffort` 覆盖。

## 素材与开发

- 原始素材在 `photo/`，只读；`scripts/make-assets.ps1` 生成 `assets/`，`scripts/inline-assets.mjs` 将图片内联到 `client.js` 的 ASSETS 块。
- Host 后端不依赖额外 npm 包，也不需要构建；通过本地目录 `link:` 安装后，DSH HMR 可热重载修改。
- 后端逻辑测试位于 [backend/test/plugin.test.mjs](../backend/test/plugin.test.mjs)，技术路线和配置说明见 [backend/README.md](../backend/README.md)。
