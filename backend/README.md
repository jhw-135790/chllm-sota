# 多模型协作插件：后端技术路线与使用说明

> 草案：后端插件尚未实现。

## 技术路线

- DSH 主会话直接使用 **Kimi K3.1 Pro 当总指挥**，负责拆任务、写自包含任务书、验收和汇总。
- 总指挥通过 DSH 原生 `subagent`（只用 `spawn`，禁用 `subagent_fork`）异步派发。worker 不继承主会话历史，只拿自己的任务书；完成后按固定结构回报改动、测试和阻塞，总指挥用 `send_message` 要求返工。
- 角色固定路由：DeepSeek V4.1 Flash 负责后端实现与测试，MiniMax 负责前端设计和视频输出；生图调用已安装的 `dsh-image-gen`（千问）。角色、模型和任务状态由后端插件配置和维护，复用 DSH 的完成通知、并发及会话持久化。
- `spawn` 只隔离对话历史，不隐藏 DSH 系统提示、工作区指令或共享文件；需要文件隔离时使用独立 preset、目录或 worktree。

## 电脑配置

1. **确认 DSH 版本**：当前 `0.3.0-rc.4` 已自带 Kimi 路由和子代理。
2. **接入 Kimi**：设置 → 模型 → 添加模型提供方 → 第三方模型提供方，选择 `moonshotai-cn`（国内）或 `moonshotai`（国际），填入 API Key，选择 `kimi-k3.1-pro`；总指挥推理强度建议设为 `max`。
3. **用 Kimi 开新会话**：在模型选择器选 Kimi K3.1 Pro 后下发总任务；不要把默认 DeepSeek 会话当总指挥。
4. **配置 worker**：保留 `deepseek-account / deepseek-flash`；在模型设置中补齐 MiniMax 路由和 API Key。到 Plugins → Subagent 开放这些子代理路由，否则 worker 默认继承总指挥的 Kimi。
5. **图片与安装**：`dsh-image-gen` 和 DashScope/Qwen 凭据沿用现状。后端插件完成后通过 Plugins → Add plugin 安装。所有 API Key 只保存在 DSH 凭据中，不提交仓库。

**验收顺序**：先跑通“Kimi 派一个 DeepSeek worker 并收回结果”，再接 MiniMax 和生图。
