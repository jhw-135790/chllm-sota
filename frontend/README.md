# 多模型协作插件 `@local/chllm-sota`

这是可直接安装的 DSH 完整插件。`index.js` 是 Host 后端，`client.js` 是模型娘介绍页，`cordis.patch.yml` 声明插件行。

## 已实现行为

- 开启插件后，新会话会自动交给 **Kimi K3.1 Pro** 总指挥；已打开的主会话在用户下一次发消息时也会接入。子代理、分叉会话不会被误切换。
- Kimi 保留 DSH 原有全部工具，并新增 `team_delegate`，可按角色派出独立子会话：
  `executor` = DeepSeek V4.1 Flash，`reviewer` = Kimi K3.2 Flash，`designer` / `video` = MiniMax。
- 子代理只收到总指挥写的任务书，不继承父对话；完成后结果送回报文。需要千问生图时由 worker 调用已安装 `dsh-image-gen` 的 `generate_image`、`generate_images`、`edit_image`。
- 关闭插件会卸载总指挥提示词、`team_delegate`、状态接口并恢复被接管的会话；新会话回到 DSH 默认模型。只需在 DSH Plugins 页面切换一次。
- 页面右侧“配置检测”已接真实数据：总指挥、执行者、审核、前端设计、视频、千问生图就绪状态；点“重新检测”即时刷新。
- 左侧导航底部新增“初始化”按钮。点击后调用 `POST /plugins/chllm-sota/initialize`，只读检测本机 Windows 是否已安装 Kimi 与 MiniMax 桌面客户端，并在弹窗中显示安装/运行状态；不会自动安装客户端，也不读取 API Key。

## 安装和使用

1. 在 DSH **设置 → 模型** 中配置 Kimi API（`moonshotai-cn` 或 `moonshotai`，模型 `kimi-k3.1-pro`）。若账号支持 `kimi-k3.2-flash`，也在该 provider 的模型列表中加上它（内置目录尚未包含）。
2. 配好 DeepSeek 和 MiniMax 模型路由；MiniMax 对应 `MiniMax-M4`。`dsh-image-gen` 沿用现有千问配置。
3. 在 DSH **Plugins → Add plugin** 选择本目录 `frontend/`。安装后保持“多模型协作”为开启。
4. **新建对话**并直接输入总任务。Kimi 会先写计划/任务书，再按角色调用 `team_delegate`；页面左侧“模型娘”可查看各角色配置是否就绪。
5. 要关闭分工，在 Plugins 页面关闭该插件即可；不需要删除模型配置或改任何代码。

状态接口：`GET /plugins/chllm-sota/status`（仅只读元数据，无 API Key）。角色路由默认会从当前 DSH 模型目录自动发现；特殊 provider 可在插件行的 `config.roles` 中指定 `provider/model/reasoningEffort`。

初始化接口：`POST /plugins/chllm-sota/initialize`。目前仅 Windows 支持本机客户端检测；未安装客户端的后续处理与 API 配置接口尚未实现。

## 素材与开发

- 原始素材在 `photo/`，只读；`scripts/make-assets.ps1` 生成 `assets/`，`scripts/inline-assets.mjs` 将图片内联到 `client.js` 的 ASSETS 块。
- Host 后端不依赖额外 npm 包，也不需要构建；通过本地目录 `link:` 安装后，DSH HMR 可热重载修改。
- 后端逻辑测试位于 [backend/test/plugin.test.mjs](../backend/test/plugin.test.mjs)，技术路线和配置说明见 [backend/README.md](../backend/README.md)。
