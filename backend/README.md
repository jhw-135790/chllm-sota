# 多模型协作插件：后端技术路线与使用说明

实现状态：**已实现并安装验证**。完整 DSH 插件位于 [frontend](../frontend/README.md)，Host 后端在 [frontend/index.js](../frontend/index.js)，前端页面在 [frontend/client.js](../frontend/client.js)。

## 技术路线

- **总指挥**：启用插件后，新建的普通 DSH 会话会在第一步之前自动切到 `Kimi K3.1 Pro`。总指挥继续使用 DSH 原生文件、PowerShell、搜索、网页、待办等全部工具，并额外获得 `team_delegate` 角色委派工具。
- **角色分工**：

| 角色 | 默认模型 | 职责 |
| --- | --- | --- |
| commander | Kimi K3.1 Pro | 拆解、写任务书、调度、验收、汇总 |
| executor | DeepSeek V4.1 Flash（`deepseek-account/deepseek-flash`） | 后端实现与测试 |
| reviewer | Kimi K3.2 Flash（`kimi-k3.2-flash`） | 独立审核与返工建议 |
| designer | MiniMax M4 | 前端设计、界面实现、视觉验收 |
| video | MiniMax M4 | 视频生成、剪辑/动效与成片 |

- **委派**：`team_delegate` 调用 `ctx.subagents.startActivation()` 的 `spawn` 后端，子代理是全新的 DSH 会话，只收到总指挥写的 `task` 文本和自身系统提示/工具，不继承主会话历史。完成后 DSH 的完成通知会自动唤醒总指挥；可用 `send_message` 返工。子代理不能再调用 `team_delegate`。
- **千问生图**：不重复实现，不读取密钥。需要图片的 worker 直接调用已安装 `dsh-image-gen` 的 `generate_image` / `generate_images` / `edit_image`。视频工具与 DSH 原生工具一样由 worker 继承。
- **状态与开关**：`agent/created` 与 `agent/inbox/inserted` 事件在步骤捕获模型前完成切换。禁用插件会移除提示词、工具与状态接口，并恢复由插件接管的当前会话模型；DSH 的全局默认模型配置不被修改，因此禁用后的新会话回到默认模型。插件没有另外的开关。
- **状态接口**：`GET /plugins/chllm-sota/status` 只读返回角色路由是否就绪、模型名以及已安装的生图/视频工具；页面“重新检测”读取它，不调用模型、不消耗 token。
- **初始化**：前端左侧导航的“初始化”按钮调用 `POST /plugins/chllm-sota/initialize`。Host 只读检测本机 Windows 的 Kimi、MiniMax 桌面客户端（运行进程、开始菜单快捷方式、卸载注册表项和常见安装路径），返回 `installed`、`running`、安装路径和版本等信息；不安装软件，也不读取 API Key。未安装客户端的处理与 API 配置接口尚未实现。

## 电脑上的配置

1. 在 DSH 的 **设置 → 模型** 中配置 Kimi API。当前内置目录已有 `moonshotai-cn`（国内）或 `moonshotai`（国际）的 `kimi-k3.1-pro`。填 API Key 后先新建一个 Kimi 会话；开启插件后新会话会自动选中它。
2. 在同一个 Kimi provider 中确保模型目录包含 `kimi-k3.2-flash`。`0.3.0-rc.4` 的内置目录尚未收录它；若账号已开通，可在 Moonshot provider 的模型列表中手动添加，页面会显示“审核未就绪”直到该路由可用。
3. 补齐 worker：现有 `deepseek-account / deepseek-flash` 可直接用；在 **设置 → 模型** 中加入 MiniMax（`minimax-cn` / `minimax`）并选择 `MiniMax-M4`。若使用其他 provider ID，插件会按模型目录自动识别，也可在插件行 `config.roles` 里覆盖。
4. 保留已安装的 `dsh-image-gen` 及其 DashScope/Qwen 凭据；需要视频产出时确保对应视频工具已安装且对 worker 可用。
5. 在 DSH 的 **Plugins** 页面启用或停用“多模型协作”即可切换分工模式，无需再打开任何第二开关。安装本地插件时选择 `frontend/` 目录。

## 验证

`backend/test/plugin.test.mjs` 覆盖角色解析、根会话识别、Kimi 模型注入、角色委派参数、仅总指挥可委派、关闭恢复默认模型、状态接口等 8 项逻辑。运行：

```powershell
node backend/test/plugin.test.mjs
```

当前机器运行时只检测到 DeepSeek 路由（`deepseek-account/deepseek-flash` 可执行者就绪）；在 Models 页补齐 Kimi 与 MiniMax 路由前，页面会准确显示其余角色“未就绪”。模型目录缺失时不会伪造成功，也不会悄悄换回错误的模型。
