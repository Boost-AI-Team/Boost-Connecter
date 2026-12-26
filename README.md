# Boost Connecter

Boost Connecter 让手机成为 DeepSeek Harness（DSH）的局域网遥控端：在可信私有网络中配对 Android 手机，查看会话并对话、选择模型/思考强度、审批工具与电脑控制权限、管理排队消息、浏览工作区，以及双端直传文件。

## 仓库结构

- [`package.json`](package.json) + [`locale/`](locale) — 仓库根目录的 DSH 组合包清单（声明 `dsh.bundle`，入口与展示资源指向 `dsh-plugin/`），因此 GitHub 仓库地址可以直接被 DSH 识别和安装
- [`dsh-plugin/`](dsh-plugin/README.md) — DSH Host 插件 `boost-connecter` 的实现目录（Node ESM，无额外运行时依赖；该目录自身也保留了一份可独立安装的组合包清单）
- [`PROTOCOL.md`](PROTOCOL.md) — Boost LAN / 控制面协议规范（当前 **v2.4.0**）
- [`HANDOFF-ANDROID.md`](HANDOFF-ANDROID.md) — 与 Android 端的对接、变更记录和交接说明
- `logo.svg` — Boost 标志

Android 客户端仓库：[Boost-AI-Team/Boost-Android](https://github.com/Boost-AI-Team/Boost-Android)

## 主要能力

- 三种配对方式：二维码、局域网验证码、手动临时 Token；配对撤销双端自动同步
- DSH 真实会话列表（隐藏归档与空壳会话）、按 DSH 项目分组、历史分页加载
- 会话聊天、Markdown 渲染、模型与思考强度切换、队列显示/立即发送/移除
- 手机审批工具调用与电脑控制/权限申请（`approval/request` + `user-questions/request`）
- 工作区浏览与双向直传文件：接收方必须确认，默认保存到 Downloads，可选保持原目录
- 主界面右下角的「发送文件到手机」悬浮小窗：先选择目标手机，再选择任意本地文件或直接拖拽文件到窗口，可多选、显示上传进度与手机接收状态、失败可重试；传输建立后显示百分比、实时速度与进度条，手机→电脑的接收也显示同样信息
- 智能体提问（`ask_user_question`）在任意手机页面弹出可回答的「智能体提问」对话框：支持单选/多选、自由文本、批量提交与跳过；即使该会话未开启手机审批也会送达手机，超时后的定时提问仍可继续回答
- 文件直传必须明确选择设备：手机发送前选择目标电脑，电脑发送前选择目标手机
- 仅转发真实用户消息；系统提示、技能目录、Agent 注入不会显示为手机用户输入

## 快速开始

1. 在 DSH 的 **插件 → 添加插件** 中填入本仓库地址 `github:Boost-AI-Team/Boost-Connecter` 安装（会读取仓库根目录的 `package.json` 中的 `dsh.bundle` 声明）；也可以直接安装本地仓库根目录，或安装 `dsh-plugin` 子目录。安装后在 DSH 设置中启用 `boost-connecter`。
2. 确认电脑与手机在同一可信局域网；DSH 监听 LAN 数据面 `0.0.0.0:18396`，控制面仅监听 `127.0.0.1:28814`。
3. 在 Android 客户端首页点击右上角 `+`，选择配对方式。
4. 详细说明与限制见 [`dsh-plugin/README.md`](dsh-plugin/README.md) 与 [`PROTOCOL.md`](PROTOCOL.md)。

## 测试

```powershell
npm test
```

（也可以在 `dsh-plugin` 目录运行 `node --test test/*.test.mjs`；测试会校验仓库根目录与 `dsh-plugin` 两份组合包清单都可安装且保持一致。）

公开仓库不包含任何真实配对 Token、控制凭据或用户数据。

## 版本

- DSH 插件：`2.4.0`
- Android 客户端：`2.4.1`
- 协议：`2.4.0`

## v2.4 手机首页与对话跟随

- **已配对的电脑只显示「已连接 / 未连接」**：去掉「已配对」标签与「检查连接」按钮，电脑卡片右上角改为实时连接徽标（首页每 4 秒探测一次 health，手动刷新同样更新），保留「打开」与「解除配对」。
- **电脑卡片显示系统头像**：插件 `health` 新增可选 `hub.avatar{version,dataUrl}`，读取当前 Windows 用户的账户图片（`%PUBLIC%\AccountPictures` / 注册表 `AccountPicture\Users\<SID>`，192px 优先），Android 首次配对和每次 health 成功后缓存到本机；读不到（未设置头像、非 Windows、旧版插件）时回退为名称首字母头像。
- **对话跟随**：聊天页右下角新增「回到底部并跟随对话」悬浮按钮（仅在下方还有内容时出现），点击后滚到最新消息并继续跟随流式输出；手指上滑即暂停跟随，回到底部或发送消息后恢复。加载更早历史不会再把视图拉回底部。
- **停止按钮**：从对话右上角移到输入框底部、发送键左侧（红色圆角方钮），只在电脑上有一轮对话正在进行时显示；对话结束或空闲时自动隐藏（Android 按 durable `turn.started` / `turn.ended` 实时更新运行状态）。

## v2.3 提醒与通知

- **电脑接收文件时自动显示并置顶 DSH 窗口 + 系统 Toast**：手机发来文件接收申请后，即使 DSH 最小化或在后台，电脑端也会恢复/显示窗口、切到前台并临时置顶，同时弹出一条以 DeepSeek Harness 身份显示的 Windows 系统 Toast（「手机想发送文件到电脑」+ 文件名/大小）；接收或拒绝/过期后自动取消置顶。
- **手机通知设置**：设置 →「通知 · 是否通知」开关（默认开启，首次开启会申请系统通知权限）。开启后手机会收到系统通知：一轮对话结束（由电脑 AI 用一两句话概括最重要信息）、申请权限、发送文件、智能体提问。手机通过 `notifications.pull` 轮询，按设备隔离，游标持久化；关闭后不再提醒。

## License

MIT
