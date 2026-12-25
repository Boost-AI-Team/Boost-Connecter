# Boost Connecter

Boost Connecter 让手机成为 DeepSeek Harness（DSH）的局域网遥控端：在可信私有网络中配对 Android 手机，查看会话并对话、选择模型/思考强度、审批工具与电脑控制权限、管理排队消息、浏览工作区，以及双端直传文件。

## 仓库结构

- [`dsh-plugin/`](dsh-plugin/README.md) — DSH Host 插件 `boost-connecter`（Node ESM，无额外运行时依赖）
- [`PROTOCOL.md`](PROTOCOL.md) — Boost LAN / 控制面协议规范（当前 **v2.0.0**）
- [`HANDOFF-ANDROID.md`](HANDOFF-ANDROID.md) — 与 Android 端的对接、变更记录和交接说明
- `logo.svg` — Boost 标志

Android 客户端仓库：[Boost-AI-Team/Boost-Android](https://github.com/Boost-AI-Team/Boost-Android)

## 主要能力

- 三种配对方式：二维码、局域网验证码、手动临时 Token；配对撤销双端自动同步
- DSH 真实会话列表（隐藏归档与空壳会话）、按 DSH 项目分组、历史分页加载
- 会话聊天、Markdown 渲染、模型与思考强度切换、队列显示/立即发送/移除
- 手机审批工具调用与电脑控制/权限申请（`approval/request` + `user-questions/request`）
- 工作区浏览与双向直传文件：接收方必须确认，默认保存到 Downloads，可选保持原目录
- 仅转发真实用户消息；系统提示、技能目录、Agent 注入不会显示为手机用户输入

## 快速开始

1. 将 `dsh-plugin` 作为本地 DSH 插件包安装并在 DSH 设置中启用 `boost-connecter`。
2. 确认电脑与手机在同一可信局域网；DSH 监听 LAN 数据面 `0.0.0.0:18396`，控制面仅监听 `127.0.0.1:28814`。
3. 在 Android 客户端首页点击右上角 `+`，选择配对方式。
4. 详细说明与限制见 [`dsh-plugin/README.md`](dsh-plugin/README.md) 与 [`PROTOCOL.md`](PROTOCOL.md)。

## 测试

```powershell
cd dsh-plugin
node --test test/*.test.mjs
```

公开仓库不包含任何真实配对 Token、控制凭据或用户数据。

## 版本

- DSH 插件：`2.0.0`
- Android 客户端：`2.0.0`
- 协议：`2.0.0`

## License

MIT
