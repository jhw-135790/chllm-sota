# 多模型协作插件

模型娘介绍页面的前端实现，作为当前 DSH 的客户端插件加载。

## 打开方式

安装本目录后，在 DSH 左侧导航点击「多模型协作」。

## 页面结构

- 左侧导航：简介、Kimi 娘、DeepSeek 娘、MiniMax 娘（角色项带头像，可点击切换）
- 右侧信息：角色大图、使用的模型、角色介绍（角色口吻）、配置检测
- 简介页保持占位；模型列表与配置检测为演示数据，未接入后端

## 素材

- 原始素材在 `photo/`，只读，不修改
- 处理后的图片在 `assets/`（立绘、头像、封面各三张），由 `scripts/make-assets.ps1` 从 `photo/` 裁剪缩放生成
- `scripts/inline-assets.mjs` 把 `assets/*.jpg` 内联为 data URI 写回 `client.js` 的 ASSETS 块，插件因此不依赖宿主静态资源路由
- 改了素材后依次执行：`powershell -File scripts/make-assets.ps1`、`node scripts/inline-assets.mjs`
