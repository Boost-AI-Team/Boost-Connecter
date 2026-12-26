# Boost Connecter · DSH 插件端 → Android 端交接单

| 项目 | 值 |
|---|---|
| 交接日期 | 2026-12-26（Asia/Shanghai） |
| 协议 | `PROTOCOL.md` 1.0.0，`X-Boost-Protocol: 1` |
| DSH 插件端 | `boost-connecter` 0.1.0，DSH 0.3.0-rc.5，当前已安装并启用 |
| Android 端 | `D:\Boost\Boost-Android`，app 0.1.0 |

> **v1.1.0 更新（2026-12-26）**：连接方式已按产品要求改为三种并且端到端实现：①扫码直接连接（`pair/request` 直接 `confirmed`，不再需要桌面点确认）；②局域网 mDNS/UDP 搜索，手机输入桌面 6 位验证码，调用 `POST /remote/pair/code`（`Authorization: Bearer dshv1.<hubId>.<code>`，顶层 `{device}`）；③手动复制临时 Token（控制面新增 `pairingToken/hosts/code`）+ 填写地址（`host:port`、`http(s)://host[:port]`，可公网反代）。Android 端新增三方法连接页（扫码 / 局域网验证码 / 手动 Token）、TXT `deviceId` 解析、`ServerAddressParser`、`pairByCode`；协议文档已升为 1.1.0，详见 `PROTOCOL.md §6.8`。旧 `confirm/reject` 仅兼容保留。下方 §1 中“pair/request 返回 pending、桌面 confirm 后 status 才有 token”的描述已被 v1.1.0 取代。

> **v1.2.0 更新（2026-12-26）**：① 配对历史清空：DSH 启动时删除旧 revoked 记录，撤销即删除设备记录，控制面只返回当前 active 成功配对，设置页移除“历史记录”统计；② 手机局域网连接先调用 `POST /remote/pair/initiate`（Bearer `dshinit.<hubId>`，顶层 `{device}`），DSH 全局 `shell.overlay` 每 800ms 查 owner-only `/boost-connecter/api/pairing-alert`，直接弹出 6 位验证码窗口（无需先开设置页点“添加设备”）；扫码/手动直连也会在 DSH 弹出已连接提醒；③ 手机侧 `POST /remote/unpair`（永久 token，body `{}`）与 DSH 控制面撤销走同一清理逻辑并关闭 SSE；Android 首页解除配对增加二级 `AlertDialog`，首页每 4 秒 health 校准 DSH 侧撤销；DSH 侧各解除操作已有二次确认。协议详见 `PROTOCOL.md §6.9`。

> **v1.3.0 更新（2026-12-26）**：① 新增 `session.options` / `session.selectModel` RPC：从 DSH 真实 `llm.listProviders/listModels/resolveModelInfo` 取模型与思考强度，调用 `sessionController.selectModel` 切换当前会话模型；Android 聊天页顶部新增“模型与思考”面板。② 修复 DSH 注入消息泄漏：`user/message` 仅 `data.source.kind=="user"` 的真实用户输入作为 `message.user` 下发；`runtime-context`、`skill-catalog`、`time-context`、`agent-message`、`subagent-settled`、`ptc-mode`、`retry` 等全部过滤。③ Android 设置页新增「对话详细折叠」（默认开启，折叠推理/工具/中间草稿为可展开执行过程）与「主题色」（黑白默认，另有琥珀橙/青绿/靛蓝），并修复首页刷新按钮。详见 `PROTOCOL.md §8.13–8.14`。

> **v1.4.0 更新（2026-12-26）**：`session.list` 现在严格过滤 DSH `workspaceRegistry.archivedSessionIds`（归档会话不下发），并新增 `projectId` / `projectLabel` 来自 `workspaceRegistry.list()` 的 DSH 项目归属（未归属 cwd 用短哈希 key，不泄露路径）；Android 会话页按项目分组显示标题+数量，聊天页支持向左滑动并带位移/回弹动画进入会话页，返回时会话页自动刷新。详见 `PROTOCOL.md §8.2`。

> **v1.4.1 修复（2026-12-26）**：① 会话页大量不明“新会话”：`session.list` 过滤标题为 `"新会话"` 且无任何 durable 事件的空壳；Android 新建会话成功后直接进入该会话并防重复点击，不再反复停留在列表制造空白会话。② 历史被截断：Android 聊天页初始只取 50 条 durable 事件，现改为 200 条，并在顶部提供「加载更早消息」按 `beforeSeq` 分页回补；加载旧页不会把列表滚回底部。实测主会话 `headSeq=1933`，单页最多 200 条，需分页才能看到完整历史；短会话（如 `headSeq=4`）不受影响。

> **v1.5.0 更新（2026-12-26）**：① 新增 `session.workspaces`（DSH workspaceRegistry 项目列表）与 `session.create.workspaceId`（调用 DSH `controller.create({workspaceId})` 归属所选项目并复用该工作区空白会话）；Android 新建会话必须先选工作区（BottomSheet 列表），不再自动用默认根创建。② 插件启动 2 秒后自动调用 `cleanupEmptySessions()`：归档标题为 `"新会话"`、非运行中、无任何 durable 用户/助手/工具事件的历史空壳会话（归档可恢复，不删日志；有消息的会话绝不动），并打日志 `empty_sessions_archived`。③ Android 聊天页模型/思考强度入口已从右上角移到标题栏下方模型工具栏。注意：若 DSH 插件 HMR 阻塞，以上服务端逻辑需重启 DSH 后生效。

> **v1.7.0 更新（2026-12-26）**：新增 `session.queue` / `session.updateQueue`（DSH `sessionController.state().queue` 与 `updateQueue`，action=steer/remove）；`SessionRuntimeView` 增加 `queue`，SSE 新增 ephemeral `queue.updated`（队列变化时广播）；Android 聊天页在模型栏下显示排队面板，支持「立即发送」(steer)、「移除」，发送后自动刷新队列并隐藏与队列重复的乐观气泡。详见 `PROTOCOL.md §8.5.1`。

> **v1.8.0 更新（2026-12-26）**：桥接 DSH `user-questions/request` waterfall，覆盖电脑控制（`dsh-cua` 应用访问/系统键鼠授权）、计划审阅、`ask_user`；远程归属会话的权限问题通过 `pendingQuestions` + SSE `question.requested/resolved` 到达手机，`session.answerQuestion` 回传所选标签（同意=`intent.approve`、拒绝=`intent.reject`、可持久化选项=`intent.remember.*`）；Android 聊天页显示「权限申请」卡片（优先中文 display），也渲染通用选项问题。桌面归属的会话不接管，继续由 DSH 原 UI 处理。详见 `PROTOCOL.md §11.5`。

> **v2.0.0 更新（2026-12-26）**：新增双向直传文件：`file.offer` / `file.offers` / `file.offerStatus` / `file.acceptOffer` / `file.rejectOffer` / `file.cancelOffer`；手机→电脑在 DSH 设置页「发送文件到手机」或手机首页上传按钮发起；电脑→手机在 DSH 设置页「发送文件到手机」选工作区文件。双方都必须接收方点「接收」；默认保存到 Downloads（PC 隐藏 `r_downloads` 根、手机 MediaStore Downloads），可勾选「保持原目录」并记住默认（Android 设置页 `file_keep_directory`、PC `fileKeepDirectory`）；PC 接收用 `shell.overlay` 置顶模态，手机用 app 级 `AlertDialog`。详见 `PROTOCOL.md §12.5`。

> **v2.1.0 更新（2026-12-26，仅 DSH 插件端）**：DSH 主界面新增右下角「发送文件到手机」悬浮小窗（`shell.overlay`，可收起并记住状态）：用户可以在小窗内点击「选择文件」多选任意本地文件，或直接把文件从桌面拖到小窗的拖放区。浏览器用 `POST /boost-connecter/api/file-offer/upload?name=<name>`（`application/octet-stream`，上限 `maxUploadBytes`）把文件流式上传到插件私有 `outbox/`（隐藏根 `r_outbox`），服务端随即创建与 v2.0.0 完全相同的 PC→手机 `file.offer`；小窗通过 `GET /file-offer/outgoing` 轮询 offer 状态（等待接收/已接收/拒绝/过期），失败可重试；手机尚未应答时点小窗里的 `×` 可 `POST /file-offer/cancel {offerId}` 撤回并清除暂存。**Android 端无需改动**：仍收到 `file.offers.incoming`，仍由用户点「接收」后走既有 `file.acceptOffer` + `workspace.download`。安全加固：手机侧的 `workspace.list/delete/rename` 现在只接受 `workspace.list` 公开列出的根，隐藏的 `r_downloads` 与 `r_outbox` 一律 404 `workspace/root_not_found`。内部桥接端点仅供 DSH 同源 owner 使用，不属于 LAN 协议。

> **v2.2.0 更新（2026-12-26，DSH 插件端 + Android 端）**：① **智能体提问手机显示**：无 `intent` 的 `ask_user_question` 在存在 active 配对设备时一律路由到手机（不再要求先开启该会话的手机审批；带 `intent` 的电脑控制/计划审阅权限请求仍按会话 `approvalOwner` 规则）。新增 RPC `questions.pending`（永久 token，`{}` → `{items:[PendingQuestion...]}`，含 `continued:true`）；定时（带 `wait.timed`）提问前台超时后，插件以 DSH 的 abort reason 拒绝 waterfall，DSH 返回 `pending` 并保留问题，插件把记录转为 `continued` 再保留 30 分钟；此后 `session.answerQuestion` 经 DSH `ctx.userQuestions.answer(agent, callId, {answers})` 投递迟到回答（新增 ephemeral 帧 `question.continued`）。Android：`DirectFileHost` 每 1.2s 轮询各 hub 的 `questions.pending`，在任意页面弹出「智能体提问」对话框（选项 FilterChip、多选、自由文本 `custom`、多题批量、跳过）。② **文件直传必须指定设备**：电脑→手机 `/file-offer/upload?name&deviceId` 与 `/file-offer/send {rootId,path,deviceId}` 的 `deviceId` 必填（缺失 400，非 active 404 `device/not_found`），`outgoing.items[]` 新增 `targetDeviceId`；手机→电脑由手机显式选择目标电脑（Android 选文件后先弹出「发送到哪台电脑？」列表，向所选 hub 发 `file.offer`）。③ **速度与百分比**：内部 `/file-offer/outgoing` 的 `accepted` 项附 `transfer:{transferred,total,percent,bytesPerSecond,state}`，并新增 `receiving:[...]`（手机→电脑上传进度）；Android 直传被接受后弹出进度对话框（百分比、速度、已传/总量，完成后显示完成），工作区传输卡片每 800ms 刷新并显示 `百分比 · 已传/总量 · 速度`。Android `versionCode=3`、`versionName=2.2.0`。

> **v2.2.0 追加（Android，`Open with Boost`）**：`AndroidManifest.xml` 的 `MainActivity` 新增 `ACTION_VIEW`（`content`/`file` scheme，`*/*`）与 `ACTION_SEND`（`*/*`，单文件）intent-filter，并设 `launchMode=singleTop`。系统文件管理器「打开方式 → Boost」或其他应用「分享 → Boost」传入的文件 URI 经 `MainActivity`（`onCreate`/`onNewIntent`）→ `BoostApp(externalFileUri, externalFileToken, ...)` → 与首页上传按钮相同的 `phoneFileUri` → 先弹「发送到哪台电脑？」→ 向所选电脑 `file.offer`。仅接受 `content://` 与 `file://`，纯文本分享忽略；`DirectFileHost.fileInfo` 对 `file://` 用 `lastPathSegment` 作文件名。APK 已重新构建（`app/build/outputs/apk/debug/app-debug.apk`）。

> **v2.3.1 追加（DSH 插件端）**：手机→电脑的 `file.offer` 使 `to_pc` offer 进入 pending 时，除恢复/前台/置顶 DSH 窗口（加强：`AttachThreadInput`+`SetForegroundWindow`+`SetFocus`+`SwitchToThisWindow`）外，还通过 WinRT `ToastNotificationManager` 以 AppUserModelID `com.deepseek.dsh` 发送原生 Windows Toast：「手机想发送文件到电脑」+ 文件名/大小 + 在 DSH 窗口点击接收/拒绝。Android 端无需改动。

> **v2.3.0 更新（2026-12-26，DSH 插件端 + Android 端）**：① **电脑接收文件置顶显示窗口**：有 `to_pc`+`pending` offer 时，插件用 Windows `user32`（PowerShell helper，`src/window-focus.js`）恢复/显示 DSH 窗口、`SetForegroundWindow` 并 `HWND_TOPMOST`；接收/拒绝/过期/撤销后 `HWND_NOTOPMOST`；重启时仍 pending 也会触发。② **手机通知**：新增 RPC `notifications.pull {afterSeq?}` → `{items:[{seq,kind,title,body,createdAt,sessionId?}],cursor}`（`kind`: `turn|permission|file|question`；首次无 `afterSeq` 只返回 cursor；按 deviceId 隔离；内存 12h/200 条）。`turn/end` 时插件取最后一条 `assistant/message` 文本，用 DSH 默认模型 `llm.stream` 生成 ≤60 字中文摘要（失败则截取 80 字）；`approval/request`、`user-questions/request`、双向文件 offer 也会产生通知。Android：`SettingsStore.notificationsEnabled`（默认 true，按 hub 持久化 `notificationCursor`）；设置页新增「通知 · 是否通知」开关（Android 13+ 申请 `POST_NOTIFICATIONS`）；`DirectFileHost` 轮询循环内对每个 hub `pullNotifications`，以系统通知（渠道 `boost_notifications`，BigTextStyle，点击打开 App）显示。`versionCode=4`、`versionName=2.3.0`。

> **v2.4.0 更新（2026-12-26，DSH 插件端 + Android 端）**：① **电脑系统头像**：`health` 的 `hub` 新增可选 `avatar:{version,dataUrl}`（`src/avatar.js` 用 `whoami /user` 取 SID → 注册表 `HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\AccountPicture\Users\<SID>` 的 `Image192/Image240/...` → 读取 JPEG/PNG/WebP；默认的 `Microsoft\User Account Pictures` 不算个人头像；20s 缓存，单张 ≤512KB，读取失败静默缺省）。Android `HubIdentity.avatar: HubAvatar?`，`HubRecord.avatar` 存 data URL（配对 health、首页 4s 探测、会话页 health 时更新），`HubAvatar` 在 IO 线程 Base64 解码并裁剪显示，失败回退 `NameAvatar`。② **手机首页**：已配对电脑卡片不再显示「已配对」标签与「检查连接」按钮，右上角改为实时「已连接/未连接」徽标（`HomeViewModel.probeHubs` 每 4 秒 health 一次；身份不符/401 仍自动清除配对；手动刷新提示在线数量）；保留「打开」「解除配对」；`HomeViewModel.verify` 已移除。③ **对话跟随**：`ChatScreen` 右下角新增 `SmallFloatingActionButton`（`ic_arrow_down`，仅当 `canScrollForward` 且列表非空时显示）；点击后 `animateScrollToItem` + `animateScrollBy` 到真实页脚并恢复跟随；`tailStamp`（最后一项及其文本/推理长度、待回答卡片数量）驱动单一 `MutableSharedFlow` 消费者，流式 delta 增长也会跟随；`collectIsDraggedAsState` 检测用户上滑立即 `followTail=false`，拖拽停止且回到底部时恢复；打开键盘仅在跟随状态滚动；发送消息恢复跟随；加载更早历史不影响（尾部签名不变）；用户拖拽可取消跟随动画但不会取消消费者协程。`versionCode=5`、`versionName=2.4.0`；插件 `2.4.0`。

> **v2.4.1 追加（Android）**：① 终止按钮（`ic_stop`）从对话顶栏移到输入栏底部、发送键左侧：`FilledIconButton` 48dp，`errorContainer/onErrorContainer` 配色，仅在 `state.runtime.running == true` 时渲染；顶栏只保留「工作区」。② 运行状态实时化：`ChatViewModel.applyDurable` 根据 durable `turn.started`（→ true）/ `turn.ended`（→ false）更新 `runtime.running`（之前只在 ready/history 快照里取得，直播期间不更新）；`ready.state`、`history.state`、resync 快照仍为权威，重连补放按事件顺序收敛。`versionCode=6`、`versionName=2.4.1`（插件/协议仍为 2.4.0）。

## 1. 给 Android 端的网络契约

- 手机只访问 **LAN 数据面**：`http://<host>:18396`（实际 host/port 以 QR `hosts`、mDNS、UDP announce 或 `health` 为准）。
- **不要访问 `28814`**：那是 DSH 主机的 loopback 控制面，手机不可达也不应尝试。
- 配对三个接口是独立 LAN 路由，**不是** `/remote/rpc/*`：
  - `POST /remote/pair/request`，JSON 顶层 `{pairId, device}`，`device` 含 `deviceId/name/platform:"android"/appVersion/protocolVersion:1`，`model` 可选。
  - `POST /remote/pair/status`，JSON 顶层 `{pairId}`；`confirmed` 时才返回 `token/tokenId/hub/device`。
  - `POST /remote/pair/ack`，JSON 顶层 `{pairId, tokenId}`。
  - 三者都用 `Authorization: Bearer <配对票据>`，不是永久 token；请求体**不要**包在 `params` 中。
- 其他 RPC：`POST /remote/rpc/<白名单方法>`，JSON 为 `{"params":{...}}`，`Authorization: Bearer <永久 token>`。
- 事件流：`GET /remote/events?sessionId=<id>`，`Accept: text/event-stream`，重连带 `Last-Event-ID`，不要求 `X-Request-Id`。
- 文件：`GET /remote/transfers/{id}/content`；上传为 `PUT/GET/DELETE /remote/uploads/{id}` 与 `POST /remote/uploads/{id}/complete`。
- 错误以 JSON 信封的 `error.code` 为准；`401` 停止重试并清本地 hub token，`426` 提示协议不兼容，`429` 尊重 `Retry-After`。

## 2. 本次交接发现并已修复的 Android 阻塞项

这些是真正联调会失败的问题，均已在 `D:\Boost\Boost-Android` 修复：

1. **配对路由错误**（阻塞）
   - 原实现：`BoostClient.pairRequest/pairStatus/pairAck` 走 `http.rpc("pair.request" ...)`，实际请求 `POST /remote/rpc/pair.request`，并且 body 被包成 `{"params":{...}}`。
   - 插件端：`/remote/rpc/pair.*` 不在白名单，固定返回 `404 request/unknown_method`；即使路径对了，`/remote/pair/*` 也不接受 `params` 包装。
   - 修复：改为 `http.request("POST", "/remote/pair/request|status|ack", ticket, ..., body=顶层JSON)`。相关文件：`net/BoostClient.kt`。
2. **设备报名 JSON 丢失必填字段**（阻塞）
   - 原实现：`BoostJson.encodeDefaults = false`，而 `PairDeviceRequest.platform` 默认 `"android"`、`protocolVersion` 默认 `1`；用 `encodeToJsonElement` 序列化时这两个等于默认值的字段被省略，插件端返回 `400 request/validation_failed: device.platform must be android`。
   - 修复：`PairDeviceRequest` 的 `deviceId/name/platform/appVersion/protocolVersion` 改为无默认值的必填字段（`model` 仍可选），并在契约测试中断言 `platform` 与 `protocolVersion` 确实出现在 JSON 中。相关文件：`protocol/Dto.kt`。
3. **配对完成后没有 ack**（协议清理步骤缺失）
   - 原实现：`PairViewModel.storeHub()` 只保存 token 并调 `health`，从未调用 `pairAck`。
   - 修复：`health` 校验 `hub.deviceId` 通过后，用配对票据客户端调用 `pair/ack`；ack 失败按协议 §6.4.3 忽略，不影响已保存的配对。相关文件：`ui/pair/PairViewModel.kt`。
4. 新增 Android 契约回归测试：`ProtocolContractTest.pairingUsesTheLanPairRoutesAndTopLevelBodies`，覆盖三个真实路径、顶层 body、无 `params` 包装、`platform/protocolVersion` 序列化。

## 3. 已完成的验证

### 3.1 真机级联调（Android JVM 网络层 → 正在运行的 DSH 插件）

用 `BoostAndroid` 的 `BoostHttp` / `BoostClient`（与手机相同的 JVM 代码，临时测试运行后已删除）对 `127.0.0.1:18396` 的真实插件走完：

- `POST /remote/pair/request` → `200 pending_confirmation`，SAS 与本地计算一致；
- 控制面确认（`/control/pairings/{id}/confirm`）后 `pair/status` → `confirmed`，返回 114 字符永久 token；
- `pair/ack` → `completed`；
- 永久 token 调 `health` → `200`，`hub.deviceId` 与 QR `dev` 一致；
- `session.list` → `200` 且返回真实 DSH 会话；
- 撤销后旧 token 调 `health` → `401 auth/invalid_token`。

测试设备与临时控制令牌文件均已清理，插件 `state.json` 中无遗留测试设备。

### 3.2 构建与测试

- DSH 插件端：`npm test`，13/13 通过；当前监听 `127.0.0.1:28814` 与 `0.0.0.0:18396`，DSH 插件项 `application: applied`。
- Android 端：`.\gradlew.bat --offline :app:testDebugUnitTest :app:assembleDebug`，**BUILD SUCCESSFUL**；
  - `ExampleUnitTest` 1 项通过，`ProtocolContractTest` 13 项通过（共 14 项 JVM 测试），0 failure；
  - APK：`D:\Boost\Boost-Android\app\build\outputs\apk\debug\app-debug.apk`（本次构建产物 49,482,186 字节）。

### 3.3 环境限制

- 本机 `adb` 不在 PATH，Android SDK 目录也没有 `platform-tools\adb.exe`，因此**未做实体手机/模拟器安装与 UI 验证**。
- 因此 CameraX 扫码、Android Keystore/EncryptedSharedPreferences、WorkManager 前台通知、SAF 文件选择器、Compose 页面交互仍需在设备上验收。

## 4. 端上验收步骤（给 Android 端测试者）

1. 确认电脑上 DSH 的 `boost-connecter` 插件处于启用状态（设置 → Boost Connecter 可见）。
2. 手机与电脑同一可信私有 LAN；安装最新 debug APK：
   `D:\Boost\Boost-Android> .\gradlew.bat --offline :app:assembleDebug`，然后 `adb install -r app\build\outputs\apk\debug\app-debug.apk`（装 adb 后）。
3. 电脑打开 DSH → **设置 → Boost Connecter → 添加设备**，显示 QR、倒计时和 SAS。
4. 手机首页 → **扫码添加电脑** → 扫 QR → 手机显示 6 位 SAS → 与电脑核对后电脑点击“确认这台设备”。
5. 手机轮询取回 permanent token、保存到 Keystore、health 核对 hubId、ack；首页应出现该电脑。
6. 打开电脑 → 会话列表 → 新会话/打开会话 → 发送消息 → 观察 `assistant.delta` 与最终 `assistant.message`。
7. 电脑设置页“手机审批”为某会话选择该设备 → 触发一次需要审批的工具调用 → 手机出现审批卡片 → 允许一次 / 拒绝，确认只能决定一次。
8. 文件页：下载中断后重试应命中 206 续传；上传分块 offset 应递增，完成后回复“已完成/落盘成功”。

## 5. 尚未解决但不阻塞 MVP 的观察项

1. `UploadWorker` 在 WorkManager 重试/新 Worker 中会为同一逻辑分块生成新的 `X-Request-Id`；插件端能用 `409 offset_mismatch + GET status` 正确校准，但更严格的做法是按协议 §12.4.2 为“同一块的重试”复用同一个请求 ID直到得到确定结果。
2. `ChatViewModel.applyEvent` 对 `assistant.message` 的 `interrupted` 字段目前始终写入 `false`（未读取 `data["interrupted"]`），不影响结果正确性，仅影响中断气泡样式。
3. mDNS 候选通过 `NsdServiceInfo` 解析时未填充 TXT `deviceId`（`deviceId = null`）；二维码/UDP 有 deviceId，且连接后仍由 `health.hub.deviceId` 做权威校验，因此目前不阻塞，但可按协议 §5.1 补齐 TXT 解析。
4. 未实测真机端到端；“已通过运行插件联调”的范围是 Android 网络层（JVM）+ 真实 DSH 插件，不包含 Android UI 层。

## 6. 相关文件

- 协议：[PROTOCOL.md](</D:/Boost/Boost-Connecter/PROTOCOL.md>)
- DSH 插件说明：[dsh-plugin/README.md](</D:/Boost/Boost-Connecter/dsh-plugin/README.md>)
- Android 说明：[README.md](</D:/Boost/Boost-Android/README.md>)
- Android 修改文件：
  - [BoostClient.kt](</D:/Boost/Boost-Android/app/src/main/java/nanbin/boost/net/BoostClient.kt>)
  - [Dto.kt](</D:/Boost/Boost-Android/app/src/main/java/nanbin/boost/protocol/Dto.kt>)
  - [PairViewModel.kt](</D:/Boost/Boost-Android/app/src/main/java/nanbin/boost/ui/pair/PairViewModel.kt>)
  - [ProtocolContractTest.kt](</D:/Boost/Boost-Android/app/src/test/java/nanbin/boost/ProtocolContractTest.kt>)
