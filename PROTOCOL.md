# Boost Connecter 协议规范（PROTOCOL）

| 项目 | 内容 |
|---|---|
| 文档版本 | 2.4.0 |
| 协议主版本 | `1`（请求头 `X-Boost-Protocol: 1`） |
| 状态 | 2.4.0：health 可选系统头像；手机首页连接状态与系统头像；聊天页回到底部并跟随 |
| 目标运行时 | DSH `0.3.0-rc.5`（已在该版本运行时核对相关 Host API） |
| 工作目录 | `D:\Boost\Boost-Connecter` |
| 对应计划 | `C:\Users\Sadli\OneDrive\Desktop\plan.md` |

本文是两侧唯一需要共同遵守的线协议。字段名、状态码、枚举值、时序、持久化语义均为约束；实现内部结构可以不同。文中 **MUST / MUST NOT / SHOULD / MAY** 按 RFC 2119 解释（中文分别对应 必须 / 禁止 / 应当 / 可以）。凡未写明“可选”的字段均为必填。两侧不得依据本文之外的假设对接；需要变更协议时走第 19 节的版本演进流程。

> **v1.1.0 连接方式（优先于 §6.3/§6.5 中旧的“桌面人工确认”描述）**：产品要求手机连接电脑有三种入口——**扫码直接连接**、**局域网搜索 + 手机输入验证码**、**用户手动复制临时 Token + 填写地址（可公网转发/反代）**。配对票据/验证码一经有效使用即由服务端直接签发永久 token，不再要求桌面再点一次确认。完整线协议见 §6.8；旧的 `pending_confirmation`/`confirm` 字段仅作为兼容路径保留。

> **v1.2.0（优先于历史设备墓碑与 §7 的旧描述）**：① DSH 不再保留已撤销/历史配对记录，只保留当前成功配对的 active 设备；撤销即删除记录。② 手机经由局域网搜索发起连接时，电脑 DSH 全局直接弹出验证码窗口（§6.9），无需先打开设置页点“添加设备”；扫码/手动直连也会在桌面弹窗提示手机已连接。③ 解除配对可从 DSH 或手机任意一侧发起，双方均需二次确认；任一侧成功后另一端通过 SSE `revoked` / HTTP 401 / 在线健康校验自动同步并清除本地记录。完整说明见 §6.9。

> **v1.3.0（重要修正）**：① `/remote/rpc/session.options` 读取 DSH 真实模型目录与思考强度，`/remote/rpc/session.selectModel` 让手机切换当前会话模型（与桌面 DSH 同一 `llm` 注册表与 `sessionController.selectModel`）。② `message.user` / durable 事件只允许 `user/message` 且 `data.source.kind === "user"` 的真实用户输入；DSH 持久化的 `runtime-context`、`skill-catalog`、`time-context`、`agent-message`、`subagent-settled`、`ptc-mode`、`retry`、`system-prompt` 等注入消息一律不暴露给手机，不再伪装成用户输入。

---

## 0. 关键决策（先读）

| 编号 | 决策 | 原因 |
|---|---|---|
| D1 | **TCP 18396 = LAN 数据面**（给手机）；**TCP 28814 = 桌面控制面，只绑 loopback**。 | 同时满足“两个独立端口、与 DSH 主端口隔离”和“配对管理面只绑 DSH loopback”。 |
| D2 | 事件流 v1 **只用 SSE**（`GET /remote/events`），不实现 WebSocket。 | 计划写明“SSE 优先”；只保留一种传输避免两侧分叉。WS 仅作未来版本的绑定说明（附录 B）。 |
| D3 | 手机只能调用**固定白名单 RPC 方法**，没有 `invoke` / 转发 / 主机端口参数。 | 安全基线 4。 |
| D4 | 在计划的最小方法集之外**唯一新增** `session.history`。 | 冷启动、环形缓冲被逐出后的重建、断线后“由会话历史确认结果”都必须读取 DSH 持久会话历史，仅靠 SSE 环形缓冲不够。 |
| D5 | 事件分三类：**durable**（有 `seq` 与 SSE `id`，可重放）、**ephemeral**（无 `id`、不重放，如思考增量和审批提示）、**control**（`ready` 等流控制帧）。 | DSH 的流式增量是进程内瞬态；审批待决是运行时状态；只有 DSH 会话日志里的持久事件可以按序号重放。 |
| D6 | 手机审批**不是**和桌面审批同时抢答。审批归属是**会话级、由桌面显式设置的 `approvalOwner`**：默认 `desktop`，设为 `remote:<deviceId>` 后只由该设备审批。 | DSH 规定 `approval/request` 是 waterfall，一个请求只能由一个 answerer 认领（第 18 节）；两侧同时挂 answerer 会互相抢答或永久挂起。 |
| D7 | 下载：`workspace.download` 申请 ticket → `GET` 文件内容 + `Range`（206 追加、200 重下、416 视为已完整、其余按规则）。上传：`workspace.upload` 开始 → `PUT` 分块（`Content-Range` 携带服务端已确认偏移）→ `complete` 原子落盘；服务端 `.part` 暂存并持久化 offset。 | 计划“断点续传要求”。 |
| D8 | v1 传输是**明文 HTTP**（计划指定），没有 TLS。仅可在可信私有局域网使用。 | 见第 2.4 节信任边界与残余风险；协议不把明文链路宣称为防窃听。 |

规范中的“手机”“客户端”“Android”同义；“插件”“服务端”“Host”“桌面端服务”同义；“桌面 UI”指 DSH 内嵌的 Boost Connecter 管理页面。

---

## 1. 角色、术语与拓扑

```
┌──────────────────────────── 电脑（DSH Host 进程内） ────────────────────────────┐
│  DSH 主 Web 端口（loopback，例如 127.0.0.1:55287）——绝不对外开放、绝不代理         │
│                                                                                  │
│   boost-connecter 插件（Node.js）                                                │
│   ├─ LAN Gateway: TCP 0.0.0.0:18396（+ 同端口 UDP 18396 可选广播发现）             │
│   │    /remote/pair/*（配对票据）   /remote/rpc/<白名单方法>（永久 token）          │
│   │    /remote/events（SSE）        /remote/transfers/*、/remote/uploads/*（文件）  │
│   ├─ Control Plane: TCP 127.0.0.1:28814（只回环）                                  │
│   │    /control/pairings/* /control/devices/* /control/sessions/*/approval-owner    │
│   ├─ 会话适配层：sessionController / session/event / agent/assistant-stream         │
│   ├─ 审批桥：approval/request waterfall answerer（prepend）                         │
│   └─ 传输存储：tickets、上传会话、.part、设备表、hash(token)                        │
│                                                                                  │
│   DSH 会话日志（唯一的结果权威） / Agent 循环 / 工具执行（全部留在电脑）             │
└──────────────────────────────────────────────────────────────────────────────────┘
            ▲ mDNS / UDP 广播发现（仅非敏感元数据）
            ▲ HTTP：Bearer 永久 token 或配对票据（LAN 18396）
            │
┌───────────┴──────────── Android（Kotlin + Compose） ─────────────────────────────┐
│  OkHttp RPC / SSE 解析器 / ZXing 扫码 / Keystore + EncryptedSharedPreferences      │
│  Room：事件游标表、下载状态表、上传状态表（三张表分开）                             │
│  WorkManager：下载 Worker、上传 Worker（只带 transfer id，字节偏移自己从 Room 读）  │
│  UI：会话列表、聊天流式渲染、工具调用卡片、审批、工作区文件浏览                    │
└──────────────────────────────────────────────────────────────────────────────────┘
```

| 术语 | 含义 |
|---|---|
| hub（主机） | 运行 DSH + 插件的电脑实例；`hubId` 是安装时生成的 UUID，重装/更换数据目录才会改变。 |
| device（设备） | 一台已配对 Android；`deviceId` 是手机首次启动随机生成的 UUID v4，存在应用私有存储，卸载重装会改变。 |
| tokenId | 永久 token 中的公开查找段（12 字符 base64url）。不是秘密，但也不放进 mDNS。 |
| durable event | 来自 DSH 持久会话日志、经规范化后的事件；有每会话连续递增的 `seq`。 |
| ephemeral frame | 进程内瞬态帧（流式增量、审批待决/已决）；无 `seq`、无 SSE `id`、不重放。 |
| cursor | SSE `id` 值，格式 `<epoch>:<seq>`；是会话内事件定位符，不是 token。 |
| ticket / transfer | 下载票据 `dl_…`、上传会话 `upl_…`；均绑定创建它的设备。 |
| word “必须” | 可测试的约束；不符合即为不兼容实现。 |

**职责边界**：Agent 循环、模型调用、工具执行、审批策略、会话持久化全部在电脑端。Android 不调用任何模型、不执行工具、不缓存完整推理结果作为权威。手机上的聊天记录只是由 durable 事件/历史构建的视图缓存；断线后以 `session.history` 为准重建。

---

## 2. 端口、绑定与传输矩阵

### 2.1 监听清单

| 协议 | 端口 | 绑定 | 用途 | 说明 |
|---|---|---|---|---|
| TCP | **18396** | 所有已启用的私有 LAN 接口（等价 `0.0.0.0`，必须包含手机可达的局域网 IPv4；不得只绑 loopback） | LAN Gateway：配对、RPC、SSE、文件 | 唯一对手机开放的端口。防火墙只允许“专用网络/局域网”入站。 |
| TCP | **28814** | **仅回环** `127.0.0.1`（可选同时 `::1`，不得任何非回环地址） | Control Plane：桌面管理 | 不可从手机、局域网、公网访问。发现服务不得通告此端口。 |
| UDP | 18396 | 同 LAN 接口 | 可选的广播发现兜底 | 与 TCP 18396 同一数字端口，不是管理面；可在配置中关闭。 |
| UDP | 5353 | 系统 mDNS | `_dsh-remote._tcp.` 注册 | 由 bonjour-service/multicast-dns 使用；只通告 18396。 |

端口可配置（默认值如上），但两侧实现必须以 `health` / mDNS / QR 返回的实际端口为准；默认值之外的端口不在兼容性承诺内。**禁止**把 28814 或 DSH 主 Web 端口写进 mDNS SRV、QR 的 `hosts`、健康响应或任何手机可达端点。

### 2.2 LAN Gateway 路由全表（18396）

| 方法与路径 | 凭证作用域 | 说明 |
|---|---|---|
| `POST /remote/pair/request` | pairing ticket | 手机提交设备信息，认领配对票据 |
| `POST /remote/pair/status` | pairing ticket | 轮询待确认 / 取永久 token（仅一次配对过程可重复取，见 6.4） |
| `POST /remote/pair/ack` | pairing ticket | 手机确认已保存永久 token |
| `POST /remote/rpc/health` | permanent token | 能力、限制、工作区根列表、hub 身份 |
| `POST /remote/rpc/session.list` | permanent token | 会话列表 |
| `POST /remote/rpc/session.create` | permanent token | 新建会话 |
| `POST /remote/rpc/session.history` | permanent token | 持久历史 + 运行时状态快照 |
| `POST /remote/rpc/session.sendMessage` | permanent token | 发送用户消息（幂等） |
| `POST /remote/rpc/session.approveToolCall` | permanent token | 允许一次 / 拒绝（仅归属本设备的待决审批） |
| `POST /remote/rpc/session.cancel` | permanent token | 取消当前轮次 |
| `GET /remote/events` | permanent token | SSE 事件流（`events.subscribe` 的传输实现） |
| `POST /remote/rpc/workspace.list` | permanent token | 根列表或目录列举 |
| `POST /remote/rpc/workspace.download` | permanent token | 创建下载 ticket（`workspace.download` 方法本体） |
| `POST /remote/rpc/workspace.upload` | permanent token | 开始上传会话（`workspace.upload` 方法本体） |
| `POST /remote/rpc/workspace.delete` | permanent token | 删除文件/目录 |
| `POST /remote/rpc/workspace.rename` | permanent token | 重命名/移动（根内） |
| `POST /remote/pair/code` | 验证凭据 `dshv1.<hubId>.<code>` | v1.1 局域网 6 位验证码配对 |
| `POST /remote/pair/initiate` | 发起凭据 `dshinit.<hubId>` | v1.2 手机发起连接，电脑 DSH 弹验证码窗 |
| `POST /remote/unpair` | permanent token | v1.2 手机侧解除自己的配对，电脑立即同步移除 |
| `GET /remote/transfers/{transferId}/content` | permanent token | 下载内容（Range） |
| `GET /remote/uploads/{transferId}` | permanent token | 上传状态（恢复用） |
| `PUT /remote/uploads/{transferId}` | permanent token | 上传一个分块 |
| `POST /remote/uploads/{transferId}/complete` | permanent token | 校验并原子落盘 |
| `DELETE /remote/uploads/{transferId}` | permanent token | 取消上传并清理 `.part` |

其他任何路径与方法组合一律 404/405。**`/remote/rpc/<method>` 的 `<method>` 必须与上表逐字匹配**（含点号）；不得有大小写折叠、别名、前缀匹配或“在 body 里放方法名再分发”。不存在 `/remote/invoke`、`/remote/proxy`、`/remote/dsh`。

### 2.3 Control Plane 路由全表（28814，loopback）

所有 `/control/*` 需 `X-Boost-Control: <controlToken>`；详见第 7 节。

| 方法与路径 | 说明 |
|---|---|
| `GET /control/health` | 存活/版本/当前时间 |
| `POST /control/pairings` | 创建配对票据并得到 QR 负载 |
| `GET /control/pairings/{pairId}` | 查看单个配对票据状态（含待确认设备与 SAS） |
| `POST /control/pairings/{pairId}/confirm` | 桌面用户显式确认设备，签发永久 token |
| `POST /control/pairings/{pairId}/reject` | 拒绝待确认设备 |
| `DELETE /control/pairings/{pairId}` | 取消尚未确认的票据 |
| `GET /control/devices` | 已配对/已撤销设备列表（在线状态、历史） |
| `POST /control/devices/{deviceId}/revoke` | 解除该设备配对并立即轮换（旧 token 永久失效，需重新扫码配对） |
| `POST /control/devices/revoke-all` | 解除全部设备（全部 token 失效；新配对产生全新 token） |
| `GET /control/sessions/{sessionId}/approval-owner` | 读取某会话的审批归属 |
| `PUT /control/sessions/{sessionId}/approval-owner` | 设置某会话的审批归属（`desktop` / `remote:<deviceId>`） |

### 2.4 信任边界（必须写进两侧的 README 与 UI 提示）

- v1 使用明文 HTTP，**假设 LAN 与主机可信**。同一个二层网络上的被动嗅探者可读到 token、消息和文件；能 ARP/DNS 欺骗的主动攻击者可以冒充主机或手机。协议不声称抵抗这类攻击。
- 部署要求：仅绑定可信私有局域网（建议独立 SSID/VLAN）；**禁止**在路由器做 18396/28814 端口转发，禁止暴露到公网；主机防火墙把 18396 限制为专用网络入站，28814 仅回环。不要在公共 Wi-Fi/咖啡厅/酒店网络上开启。
- 管理面（28814）虽然只绑回环，仍必须要求 `controlToken`（防本机其他用户/浏览器跨站请求/恶意网页的 DNS rebinding），并做 Origin 与 Host 校验（第 7 节）。
- 后续版本可增加 TLS + 证书固定（需要重新协商 QR 信任锚）；v1 没有该能力，客户端不得假装已加密。
- 所有秘密只出现在 `Authorization` / `X-Boost-Control` 头、QR 字符串、配对响应体中；**禁止**放进 URL 查询串、路径、日志、崩溃报告、mDNS TXT、UI 文案。

---

## 3. 通用约定

### 3.1 媒体类型、编码与 JSON

- 所有 JSON 文本使用 UTF-8（不写 BOM），RFC 8259 对象；JSON 响应 `Content-Type: application/json; charset=utf-8`。
- 字段名一律 `lowerCamelCase`；枚举值一律小写 `snake_case` 或已指定的字符串（如 `allowed-once`）。实现按字面值比较，不做大小写折叠。
- 所有**请求体**和**响应体**的顶层必须是对象。未知字段接收方 **MUST 忽略**（前向兼容）；不能因为多了未知字段而拒绝。未知的 durable/ephemeral 事件类型：仍推进游标（若有 `id`），UI 忽略渲染。未知枚举值按“未知”显示，不得崩溃。
- 可选字段在无值时**省略**，不要写 `null`，除非本文明确标注可为 `null`。数组无内容时写 `[]`。
- 整数范围 `0 .. 2^53-1`；字节数、时间戳、序号都是 JSON number（非字符串）。
- 字符串长度限制除特别说明外按 Unicode 码点计；字节上限按 UTF-8 编码计。
- 客户端 **MUST NOT** 依赖对象字段顺序；服务端 **MUST NOT** 依赖客户端字段顺序。
- JSON 请求体上限 `1,048,576` 字节（`limits.maxJsonBodyBytes`）。超限 413 `request/too_large`；Content-Type 不是 `application/json`（允许带 `; charset=utf-8` 参数）→ 415 `request/unsupported_media_type`。

### 3.2 时间、ID、大小

- 所有时间戳是 UTC Unix 毫秒（整数，如 `1770000000000`）。设备间时钟可能偏差；**过期判断以服务端的时钟为准**，客户端只用 `expiresAt` 做倒计时 UI，并在收到 410 时以服务端为准。客户端应视觉提示“请校准系统时间”当本机时间与服务端 `health.time` 差超过 5 分钟。
- 服务端生成的 ID 均为不透明字符串：`pairId`（16 字符 base64url，12 随机字节）、`tokenId`（12 字符，9 随机字节）、`approvalId`（`apr_` + 16 字节 base64url）、`transferId`（`dl_` / `upl_` + 16 字节 base64url）、`requestId`（客户端 UUID v4）、`eventCursor`（`<sessionId>` 的 epoch + 序号，见第 10 节）。除格式明确的以外，客户端 MUST 当作不透明字符串原样回传，不得从中解析业务含义。
- `deviceId`、`clientRequestId`、`clientMessageId`、`clientUploadId`、`X-Request-Id` 由客户端生成，使用 UUID v4（小写带连字符）。服务端只校验形状/长度，不解析版本位。
- 文件大小 `size`、偏移 `offset` 为非负整数；`offset ∈ [0, size]`。

### 3.3 请求头

除特别说明外，所有 `/remote/*` 请求（含 SSE、上传块、下载、配对）**必须**带：

| 头 | 值 / 约束 |
|---|---|
| `Authorization` | `Bearer <token>`。scheme 大小写不敏感，token 原样无引号。缺失 → 401 `auth/missing_token`。 |
| `X-Boost-Protocol` | `1`。缺失/非支持版本 → 426 `protocol/unsupported_version`，响应头亦带 `X-Boost-Protocol: 1`。**先认证还是先校验版本**：服务端 MUST 先完成认证（除 `/control/*`），再做版本/路由/参数校验，避免未认证探测。 |
| `X-Request-Id` | 每个非 SSE 请求必须带 UUID v4。同一逻辑请求的重试（超时/断网/响应丢失）MUST 复用同一个 ID；新逻辑请求用新 ID。ID 用于关联、去重（第 8.4 节）与日志；响应必须回显 `X-Request-Id` 与 JSON `requestId`。 |
| `X-Boost-Client`（可选） | 例如 `android/0.1.0`，仅遥测/排障，不参与鉴权。 |

响应必须带 `X-Boost-Protocol: 1`；JSON 响应带 `Cache-Control: no-store`、`X-Content-Type-Options: nosniff`。不发送 CORS 允许头；LAN 端点若收到 `Origin` 头 → 403 `request/forbidden_origin`（手机原生 OkHttp 不应发送 Origin）。

**SSE 例外**：`GET /remote/events` 不要求 `X-Request-Id`（不是一次性 RPC），用 `Last-Event-ID` 携带游标。其余头必须带。

**`events.subscribe` 的端点**：计划方法名 `events.subscribe` 在 v1 对应 `GET /remote/events?sessionId=<id>`，不是 `/remote/rpc/events.subscribe`。对 `/remote/rpc/events.subscribe` 的请求返回 404 `request/unknown_method`。

### 3.4 JSON 响应信封

成功（JSON 端点）：

```json
{
  "ok": true,
  "requestId": "5b0f64a5-6f83-4c2e-a0ef-0e6f1a9d7f22",
  "result": { }
}
```

失败（任何 JSON 端点，包括文件/上传/控制面）：

```json
{
  "ok": false,
  "requestId": "5b0f64a5-6f83-4c2e-a0ef-0e6f1a9d7f22",
  "error": {
    "code": "session/not_found",
    "message": "session not found",
    "retryable": false,
    "details": { "sessionId": "sess_x" }
  }
}
```

- `error.code` 是唯一可编程判断依据；`message` 仅用于日志/兜底展示，可能为英文，客户端不得依赖其文本。`details` 可缺省。
- HTTP 状态码与错误码对应关系见第 14 节；同一错误在两侧必须使用表中规定的 HTTP 状态。SSE 已在流中时错误以断流/控制帧体现（第 10.4 节），不再写 JSON 信封。
- 失败响应一律 `Cache-Control: no-store`；401 响应还应带 `WWW-Authenticate: Bearer realm="boost-connecter"`。
- 二进制成功响应（下载 200/206）不使用 JSON 信封，但仍带 `X-Boost-Protocol`、`X-Request-Id` 回显（响应头）等头；二进制端点的错误用 JSON 信封（`Content-Type: application/json`），除 416 需带 `Content-Range: bytes */<size>`。

### 3.5 幂等与重试基础

- 客户端对非 SSE 请求的超时/网络错误可以重试：**同一 `X-Request-Id` + 完全相同的请求体**。服务端按 `(deviceId, method, X-Request-Id)` 缓存响应（至少 10 分钟）：相同请求体哈希返回首次结果（含首次错误）；不同请求体哈希 → 409 `request/idempotency_conflict`。
- 首次结果在缓存前就崩溃/进程重启导致缓存丢失时，下列持久幂等仍必须成立：`session.sendMessage`（`clientMessageId` 被 DSH 持久回执识别，第 8.4 节）、`session.create`（`clientRequestId`，24 小时）、上传（`clientUploadId` + 服务端 offset）、`workspace.delete`（天然幂等）、`workspace.upload.complete`（完成态重发返回同一结果）。`workspace.rename` 在进程重启后重试可能得到 404，客户端应以新的列表结果进行核对（第 8.9 节）。
- `approval` 的重复决策由首次结果永久决定，不存在“重试成功第二次”（第 11 节）。
- 流式/事件断点续传不属于请求幂等，见第 10、12 节。

---

## 4. 令牌与认证

### 4.1 令牌格式与熵

所有 token 由服务端使用密码学安全随机源生成（Node `crypto.randomBytes`；控制 token 同一规则），**base64url 无填充**（字母表 `A-Z a-z 0-9 - _`，RFC 4648 §5）。禁止使用 `Math.random`、时间戳、设备信息派生可预测值。永久 token 每次签发必须全新 `tokenId` + 全新 72 字节随机 secret，禁止复用、禁止顺序编号。

| 类型 | 格式（正则） | 长度 | 熵 | 用途与作用域 |
|---|---|---|---|---|
| 永久设备 token | `^dsh1\.[A-Za-z0-9_-]{12}\.[A-Za-z0-9_-]{96}$` | **114** 字符 | 576 bit（secret 72 字节） | `/remote/rpc/*`、`/remote/events`、`/remote/transfers/*`、`/remote/uploads/*`。一个设备一个 token。 |
| 配对票据 | `^dshp1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{96}$` | **119** 字符 | 576 bit（secret 72 字节） | 只用于 `/remote/pair/*`；`pairId` 段必须等于票据绑定的 `pairId`。只对一个配对会话、一个设备有效，TTL 180 秒。 |
| 控制 token | `^dshc1\.[A-Za-z0-9_-]{96}$` | **102** 字符 | 576 bit（secret 72 字节） | 仅桌面 UI → `http://127.0.0.1:28814/control/*`，头 `X-Boost-Control`。 |

- 三类 token 都满足“不少于 100 个字符、密码学随机”。**永久 token ≥ 100 字符是硬性验收点**（示例见附录 A.1）。
- 每个 token 的 `tokenId` = 第二个点段（永久）；配对票据的 `pairId` 段 = 第三段前的 16 字符，由创建票据时随机生成；控制 token 无公开 ID。
- 服务端只持久化 `SHA-256(UTF-8(整个 token))` 的哈希（hex 或 base64 均可，内部约定）与公开的 `tokenId`；**不持久化明文永久 token / 控制 token**。比对使用常量时间 (`crypto.timingSafeEqual`)。用 `tokenId` 查记录，记录不存在也执行一次常量时间比较，避免计时侧信道。
- 永久 token 明文仅在内存中：签发后放在配对会话缓冲区供 `pair/status` 取回，直到手机 `pair/ack` 或配对会话 TTL 到期即清零/丢弃；进程重启会丢弃所有未完成配对（父进程/客户端按第 6 节重试或重新扫码）。绝不写入磁盘、日志、分析事件。
- 手机端把永久 token 存于 Android Keystore 支撑的 `EncryptedSharedPreferences`（应用私有；`android:allowBackup="false"`，并排除自动备份/设备迁移），键按 `hubId` 存储。配对票据只在本次配对流程内存中使用，不落盘、不写日志。token 不进 URL、不进 Intent extras、不打印。

### 4.2 每条请求的认证流程（LAN）

服务端对每个 `/remote/*` 请求按以下顺序检查（顺序影响错误码，必须一致）：

1. 解析 `Authorization`：不是 `Bearer <token>` 或缺头 → 401 `auth/missing_token` / `auth/invalid_token`（缺头用 missing_token；scheme/格式错误用 invalid_token）。
2. 对 `/remote/pair/*`：token 必须是配对票据格式且未过期、记录存在、`params.pairId` 与票据 `pairId` 段相等；永久 token 或控制 token 一律 401 `auth/wrong_scope`。票据错误/被篡改/不存在用 401 `pair/invalid_ticket`；已过期 410 `pair/expired`（由对应端点规定）。
3. 对其他 `/remote/*`：token 必须是永久格式；`tokenId` 对应设备记录存在、未 `revoked`、哈希常量时间匹配、且属于当前 hub 生成代（hub 重启不改变代；清空数据/重置 hub 才改变）。任一失败 → 401 `auth/invalid_token`（不区分 revoked/错 token/伪造）。配对票据、控制 token 用在这里 → 401 `auth/wrong_scope`。**永久 token 用在 `/remote/pair/*` 也是 401 `auth/wrong_scope`。**
4. 通过认证后校验 `X-Boost-Protocol`（426），再做路由（404/405）、Content-Type（415）、大小（413）、参数（400）。
5. 对 `/remote/pair/*` 的未知子路径：先票据校验，再 404。对 `/remote/*` 的其他未知路径：先永久 token 校验，再 404。
6. 认证失败响应不得泄露“token 是否存在/哪个设备/是否撤销过”等区别；都是 401 `auth/invalid_token`。可在 `details.reason` 给出粗粒度 `missing | malformed | mismatch | revoked | scope`，但仅当不构成额外枚举面；客户端不需要它。
7. 每次成功认证 `lastSeenAt` 最多每 30 秒写一次盘；`connected` 不由 lastSeen 决定（第 7.3 节）。

**限流与滥用防护**（默认值，配置可调；客户端遇 429 MUST 尊重 `Retry-After` 秒数）：

| 维度 | 默认 | 超限结果 |
|---|---|---|
| 每 IP 认证失败（任一 `/remote/*` 401/403） | 20 次 / 5 分钟 | 该 IP 后续请求 429 `request/rate_limited`，`Retry-After` 至少 60；成功认证不清空计数 |
| 每设备已认证普通 RPC（非 SSE） | 令牌桶 20 req/s，突发 40 | 429 `request/rate_limited`，`Retry-After: 1` |
| 配对端点（每 IP） | 30 次 / 分钟（status 轮询建议 1 次/s） | 429 |
| 每设备并发 SSE 流 | 4 | 429 `server/too_many_streams`，`Retry-After: 5` |
| 每设备并发下载/上传活动 | 4 个 | 新传输请求 429 `request/rate_limited` 或拒绝创建新会话 |
| 配对票据 | 每 hub 同时最多 3 个未终结票据；创建新票据时弃最早的 `awaiting_scan` | 控制面 429 `control/rate_limited` |

这些是默认值；客户端必须从 `health.limits` 读取数值型限制（若有变化），不得把默认值写死为永久常量。

### 4.3 吊销与轮换（“一键解除并更改为新 token”）

- 设备记录字段（服务端持久化）：`deviceId, name, platform, model?, appVersion, tokenId, tokenHash, pairedAt, lastSeenAt, revokedAt?`。撤销后保留墓碑记录（`revokedAt` 非空）用于“历史配对设备”展示；绝不再用旧 `tokenId` 重新签发。记录以 `(deviceId, tokenId)` 为键：同一 `deviceId` 重新配对时新增一条 active 记录（全新 `tokenId`/secret），旧记录保留为已撤销历史，不覆盖。
- `POST /control/devices/{deviceId}/revoke` 语义（同一原子操作）：
  1. 给设备写 `revokedAt = now`；
  2. 清除该设备一切认证缓存/待分发 token；
3. 立即关闭该设备的所有 SSE 流（先发 `event: revoked`，见 10.4，然后结束）；使其后的任何请求在步骤 3 返回 401 `auth/invalid_token`；
  4. 取消该设备名下的配对票据（`confirmed` 未 ack 的转为 `cancelled`，之后 `pair/status` 不再返回 token）；
  5. 该设备拥有的所有尚未决定的审批立即以 `unavailable` 终结（`resolvedBy:"revoked"`，fail-closed），不得执行工具；
  6. 该设备创建的未完成下载 ticket / 上传会话一律作废（后续请求 404 `transfer/not_found`；上传的 `.part` 删除）。
- 撤销是幂等的：已撤销设备再次 revoke 返回 200 同样结果。**轮换 = 撤销旧 token + 重新配对生成全新永久 token**；控制面没有“把同一 token 再给回来”或“查看旧 token”的端点。UI 的“解除并更换 token”按钮可组合为：revoke → 自动创建新 pairing → 展示新 QR。重新配对会得到新 `tokenId`、新 secret；新记录使用同一 `deviceId` 但为新 active 记录，旧记录保留为已撤销历史，设备列表按 `pairedAt` 倒序返回。
- `POST /control/devices/revoke-all`：对当前所有 active 设备执行上述步骤；并递增 hub 的 `AuthGeneration`（内存+持久化）。该代参与认证校验，因此即使某设备记录未来被错误恢复，旧 token 也不再有效。新配对签发的 token 属于新代。返回 `{revokedCount, revokedAt}`。
- 撤销/轮换不删除 DSH 会话历史、不在手机端自动抹除聊天缓存（但手机一收到 401 `auth/invalid_token` 或 `revoked` 帧 MUST 立即停止重试并删除该 hub 的永久 token；是否清聊天缓存由用户选择，默认保留只读并提示重新配对）。手机重新配对同一 hub 后可从 `session.history` 重新同步。

---

## 5. 设备发现（mDNS + UDP 广播兜底）

发现只用于“找到可能的 hub 地址”，不是认证，也绝不用于传输秘密。发现结果中的任何字段都可能被局域网伪造；**唯一可信入口是 QR 中的 `hosts/hubId` 与认证后的 `health.hub.deviceId` 校验**。

### 5.1 mDNS（首选）

- 服务类型：`_dsh-remote._tcp.local.`（DNS-SD，`_dsh-remote._tcp`）。
- SRV：端口 = LAN Gateway 的 TCP 端口（默认 18396）；target 为主机 mDNS 名（建议 `<hubId 前 8 位>.local.`）。
- TXT **只能**包含非敏感元数据，且只有这些键：

| 键 | 值 |
|---|---|
| `deviceId` | hub 的 UUID（同 QR `dev`） |
| `name` | 用户可见主机名（截断到 63 UTF-8 字节） |
| `version` | 插件版本，如 `0.1.0` |

**禁止**在 TXT/服务实例名中出现 token、`pairId`、用户名、路径、会话信息、端口 28814。TXT 记录总长必须 < 400 字节。TTL 120 秒；插件生命周期内持续应答；退出时发 goodbye（TTL 0）。
- Android 侧：优先 `NsdManager`/mDNS 浏览 3 秒；解析到 host+port 后请求 `health`（带已保存 token）或等待扫码。发现结果按 `deviceId` 去重；名称变化更新显示。
- 服务端不得把控制面端口注册进任何 SRV。

### 5.2 UDP 广播兜底（可选，默认启用）

- 使用 **UDP 18396**（与数据面 TCP 同数字端口）。手机向 `255.255.255.255:18396` 及当前各子网广播地址发送一个数据报（UTF-8 JSON，≤ 512 字节）：

```json
{ "v": 1, "t": "dsh.discover", "nonce": "MDEyMzQ1Njc4OWFiY2RlZg" }
```

`nonce` 为手机生成的 16 字节随机数的 base64url（22 字符），每次扫描新生成。

- 插件 UDP socket 收到合法 `dsh.discover` 后，向**源地址:源端口**单播回复（≤ 1024 字节）：

```json
{ "v": 1, "t": "dsh.announce", "deviceId": "0f3f6e8e-6a0c-4b8c-9d1e-7b2f4a6c8d10",
  "name": "DESKTOP-DEV", "version": "0.1.0", "port": 18396,
  "nonce": "MDEyMzQ1Njc4OWFiY2RlZg" }
```

- 手机只接受 `nonce` 与自己刚发的一致、`port` 为合法端口的 announce；每轮扫描生成新 nonce，旧 announce 丢弃。没有 nonce 的包忽略。服务端对同源限速 ≤ 5 次/秒，忽略非广播目标/格式错误包。此通道不返回 token、不做认证、不改变状态。
- 手机发现顺序：QR 里的 `hosts`（优先，按顺序尝试）→ mDNS → UDP 广播 → 手动输入 `IP:端口`。任何来源得到的 hub 都必须与已保存的配对记录 `hub.deviceId` 一致才能使用已保存 token（见 8.1 `health`）；不一致则停止自动重试并提示“该地址不是已配对的电脑”。

---

## 6. 配对协议

### 6.1 QR 负载

桌面端（经控制面 `POST /control/pairings`）生成配对票据并展示二维码。二维码内容是**紧凑 UTF-8 JSON**（无多余空白），≤ 1024 字节；ZXing `QRCodeWriter` 用 ECC level M 或 Q 渲染。字段：

| 字段 | 类型 | 说明 |
|---|---|---|
| `v` | number | QR 负载版本，固定 `1` |
| `t` | string | 固定 `"dsh.pair"` |
| `dev` | string | hub UUID（同 mDNS `deviceId` / `health.hub.deviceId`） |
| `name` | string | 主机显示名（1..64 字符） |
| `id` | string | `pairId`（16 字符 base64url） |
| `hosts` | string[] | 手机可直达的候选基址 `IPv4:port`（局域网 IPv4 字面量:端口），按优先级排序，不得含 `127.*`/`169.254.*`/`0.0.0.0`/loopback/控制端口；没有可用 LAN 地址时控制面创建票据失败（409 `control/no_lan_address`）。允许为空数组 `[]`（此时依赖 mDNS/广播），但实现应当优先给出至少一个地址。 |
| `exp` | number | 票据过期时间（UTC ms）。服务端强制，QR 内仅用于提前提示。 |
| `tok` | string | 配对票据（`dshp1.…`，119 字符）。**永久 token 绝不出现在 QR 里。** |

示例见附录 A.2。手机扫码后必须校验：`t=="dsh.pair"`、`v==1`、`tok` 匹配配对票据正则、`tok` 的 `pairId` 段等于 `id`、`exp` 晚于当前时间（容忍时钟偏差但最终以服务端为准）、`hosts` 每个元素形如 `IPv4:port` 且端口在 1..65535。任何校验失败 → 拒绝该码，不发起请求。手机 MAY 给用户“二维码已过期/无效”提示。

**QR 安全**：桌面 UI 只在用户主动点击“添加设备”后展示；倒计时显示；不写入日志/截图缓存；票据单次配对且 180 秒过期。能拍到屏幕的人可在有效期内尝试认领，但桌面确认时显示的设备名与 SAS 会让用户发现异常（第 6.2、6.3 节）。手机端扫码结果不保存到相册/剪切板。

### 6.2 SAS（短验证码）

为了让桌面用户确认“正在确认的就是眼前这台手机持有的票据”，两侧都用同一公式计算 6 位短码：

```
input = UTF8("dsh-boost-pair-v1") || 0x00 || UTF8(pairId) || 0x00 || UTF8(pairingToken)
digest = SHA-256(input)
sas = decimal( readUInt32BE(digest, 0) % 1_000_000 )   // 左补零到 6 位
```

- 手机在 `pair/request` 响应里收到 `sas`，必须校验它等于自己用 QR 中 `id`+`tok` 计算出的值；不等说明中间有代理/错误，立即中止并提示。手机扫码后即可在配对界面显示该 SAS。
- 桌面配对弹窗在设备请求进来后显示手机上报的 `device.name`、`platform/model`、`appVersion` **和计算出的 SAS**；桌面用户 MUST 人工核对手机屏幕上显示的 SAS 与电脑上的一致后才可点“确认这台设备”。控制面 `confirm` 请求必须带 `sas` 与桌面 UI 展示的一致（服务端再次校验），防止 UI 构造错误。
- SAS 不是认证凭据（拿到配对票据的人也能算出），它是人对同一配对上下文的核对手段；不能替代桌面点击确认。禁止把 token 本身显示出来充当 SAS。

### 6.3 配对状态机

```
              phone pair/request (首台设备)
 awaiting_scan ─────────────────────────────▶ pending_confirmation
      │                                             │
      │ TTL到期/桌面取消                              ├─ 桌面 confirm ─▶ confirmed ── phone pair/ack ─▶ completed
      ▼                                             ├─ 桌面 reject  ─▶ rejected
   expired / cancelled                              └─ TTL到期       ─▶ expired
 confirmed 期间：pair/status 可反复取回同一个永久 token（响应丢失/手机崩溃可重试）
 ack 或 TTL 到期后：清除明文 token；completed 后 status 不再返回 token
```

- 状态值：`awaiting_scan`、`pending_confirmation`、`confirmed`、`completed`、`rejected`、`expired`、`cancelled`。终态：`completed / rejected / expired / cancelled`。`confirmed` 不是终态，但已可算配对成功（设备记录已生效）。
- 票据单次使用、单设备：第一个成功 `pair/request` 的 `deviceId` 绑定该票据；之后来自其他 `deviceId` 的请求 → 409 `pair/already_claimed`。同一 `deviceId` 在 `pending_confirmation` 或 `confirmed` 重发 `pair/request` 是幂等的（返回同状态与 `sas`，confirmed 时不带 token）。
- TTL：自票据创建起 `180,000 ms`（`expiresAt`）。到期即 `expired`，任何票据端点返回 410 `pair/expired`（`pair/status` 也可返回 state 为 `expired` 的 200，见 6.4）。桌面 `reject` 后票据终态 `rejected`；桌面 `DELETE` 未确认票据 → `cancelled`。
- `confirmed` 状态下桌面撤销该设备 → 票据转 `cancelled`，不再下发 token。
- **任何状态下永久 token 都不得出现在 QR、mDNS、控制面设备列表、日志里**；只由 `pair/status` 在 `confirmed` 状态下经 LAN 返回给持有配对票据的手机。

### 6.4 LAN 配对端点

共同要求：`Authorization: Bearer <pairingToken>`、`X-Boost-Protocol: 1`、`X-Request-Id`、`Content-Type: application/json`。凭证只对路径中的配对有效；响应均 `Cache-Control: no-store`。字段 `pairId` 必填且必须等于票据内的 pairId，否则 401 `pair/invalid_ticket`（不区分来源）。

#### 6.4.1 `POST /remote/pair/request`

请求体：

```json
{
  "pairId": "ERITFBUWFxgZGhsc",
  "device": {
    "deviceId": "9b2fd1a4-1d2e-4c37-9a55-6f0e8b3a7c11",
    "name": "Pixel 9",
    "platform": "android",
    "model": "Pixel 9",
    "appVersion": "0.1.0",
    "protocolVersion": 1
  }
}
```

- `device.deviceId`：UUID v4（小写，36 字符）。`name`：1..64 字符，去除首尾空白后不得为空；只用于展示，服务端会转义/限制控制字符。`platform`：v1 固定 `"android"`。`model`：可选 0..64 字符。`appVersion`：1..32 字符。`protocolVersion`：number，必须为 `1`（不兼容 → 400 `pair/invalid_state` 的 details.reason=`protocol`? 简化：400 `request/validation_failed`）。
- 处理与响应：
  - 票据 `awaiting_scan` → 绑定该设备，转 `pending_confirmation`，生成并记住 SAS。200：`{pairId, state:"pending_confirmation", expiresAt, sas:"393671"}`。
  - 票据已是 `pending_confirmation` 且 `deviceId` 相同 → 200 同上（返回同一 SAS，幂等）。
  - 票据 `pending_confirmation`/`confirmed` 且 `deviceId` 不同 → 409 `pair/already_claimed`。
  - `confirmed` 且同一设备 → 200 `{pairId, state:"confirmed", expiresAt, sas}`（**不含 token**；token 只经 status 取）。
  - `completed` → 409 `pair/already_completed`；`rejected` → 403 `pair/rejected`；`expired` → 410 `pair/expired`；`cancelled` → 410 `pair/cancelled`。
- 服务端只把 `device` 信息记入该票据的待确认记录；此时**不创建**有效设备记录，不签发永久 token。桌面 UI 通过控制面看到待确认设备并决定。

#### 6.4.2 `POST /remote/pair/status`

请求体 `{ "pairId": "..." }`。用同一配对票据轮询（建议间隔 1000 ms，可退避到 1500 ms；可用长轮询参数 `waitMs` 可选 0..25000，服务端可在状态变化或超时后返回；v1 客户端简单轮询即可）。响应 200 `result` 形状按 `state`：

| state | 附加字段 | 说明 |
|---|---|---|
| `awaiting_scan` | `expiresAt` | 尚未有设备请求 |
| `pending_confirmation` | `expiresAt, sas, device`（脱敏后的展示字段） | 等桌面确认 |
| `confirmed` | `expiresAt, token, hub:{deviceId,name}, device:{deviceId,name,platform,model?,appVersion}, tokenId` | **手机取回永久 token 的唯一位置**。`token` 是 `dsh1.…`。在 ack 或 TTL 之前重复轮询返回同一个 token（进程重启会使票据丢失 → 视为过期/无效，见 6.6）。客户端 MUST 立即把它写入 Keystore 存储，绝不打印。 |
| `completed` | 无 token | 已 ack；停止轮询 |
| `rejected` | 无 | 桌面拒绝；停止轮询并提示 |
| `expired` / `cancelled` | 无 | 停止轮询，提示重新生成二维码 |

- 若票据不存在/已随进程重启丢失 → 401 `pair/invalid_ticket` 或 410 `pair/expired`（客户端两者都按“配对已失效”处理，重新扫码）。
- `pair/status` 在 `confirmed` 后返回 token 前必须再次确认设备记录仍 active（未被 revoke）。若已被撤销 → 返回 `state:"cancelled"`。
- 响应头必须 `Cache-Control: no-store`、`Pragma: no-cache`；响应体绝不缓存。

#### 6.4.3 `POST /remote/pair/ack`

请求体 `{ "pairId": "...", "tokenId": "<从 token 第二段复制的 12 字符>" }`（`tokenId` 用于确认手机拿到的是同一 token；若缺失按 400 `request/validation_failed`）。

- 仅 `confirmed` 且 `tokenId` 匹配 → 转 `completed`，清零配对会话中的明文 token 缓冲，返回 `{pairId, state:"completed"}`。
- 已是 `completed` → 200 幂等返回 `{pairId, state:"completed"}`。
- 其他状态 → 409 `pair/invalid_state`。错误 `tokenId` → 409 `pair/invalid_state`（或 400；统一 409）。
- 手机若在保存 token 后 ack 时断网：可直接使用已保存的永久 token 调 `health` 验证（配对成功已确定，ack 只负责清理);之后补发 ack 也可（票据过期后 ack 可能失败，可忽略）。桌面 UI 的“已完成”状态可由手机首次成功认证推断（服务端把设备记录标记 paired，控制面在线/已配对展示不依赖 ack）。

### 6.5 控制面配对端点

详见第 7 节统一格式；与配对相关的形状：

- `POST /control/pairings` 请求 `{}`（可选 `ttlMs` 不开放给客户端；服务端固定/配置）。200 `result`：

```json
{
  "pairId": "ERITFBUWFxgZGhsc",
  "state": "awaiting_scan",
  "expiresAt": 1770000180000,
  "sas": "393671",
  "qrPayload": "{\"v\":1,\"t\":\"dsh.pair\",...}"
}
```

`qrPayload` 是第 6.1 节字符串（桌面 UI 直接交给 QR 渲染器）。**这是整个流程中唯一一次控制面响应包含配对票据**；桌面 UI 不得记录日志。若此前存在 `awaiting_scan` 票据，服务端 MAY 将其转为 `cancelled`（同时最多 3 个活跃票据）。
- `GET /control/pairings/{pairId}` → `{pairId, state, expiresAt, sas?, device?:{...}, canConfirm:boolean, tokenId?（仅 confirmed 后给出公开段）}`。**任何情况都不返回永久 token 明文。**
- `POST /control/pairings/{pairId}/confirm` 请求 `{ "deviceId": "...", "sas": "393671" }`：
  - 仅 `pending_confirmation`、`deviceId` 匹配、`sas` 一致 → 生成永久 token（新 `tokenId` + 72 字节随机 secret），持久化设备记录（active）与哈希，把明文 token 放入配对会话缓冲区，转 `confirmed`。返回 `{pairId, state:"confirmed", device:{...}, tokenId}`。
  - 同参数重放且已 `confirmed`（未被撤销）→ 200 同一结果；`sas` 错 → 409 `pair/invalid_state`（details.reason=`sas_mismatch`）；设备不匹配 → 409；其他状态 → 409 `pair/invalid_state`（过期则 410 `pair/expired`）。
  - **确认必须是用户在桌面 UI 上的显式动作**（点击按钮），禁止自动确认或“手机一请求就默认同意”。桌面 UI 确认前必须展示设备名、SAS 并让用户核对（第 6.2 节）。
- `POST /control/pairings/{pairId}/reject` 请求 `{ "deviceId"?: "..." }`：仅 `awaiting_scan`/`pending_confirmation` 可拒；转 `rejected`，清除该票据的设备信息；返回状态。不签发 token。
- `DELETE /control/pairings/{pairId}`：仅 `awaiting_scan`/`pending_confirmation` 可取消（`confirmed` 之后要解除请 revoke 设备）；转 `cancelled`。

### 6.6 时序示例（合法路径）

```
桌面 UI                  Control(28814，回环)         LAN(18396)                    手机
  │ 点击“添加设备”          │                            │                           │
  │──POST /control/pairings▶│ 生成 pairId/票据，TTL 180s   │                           │
  │◀─qrPayload──────────────│                            │                           │
  │ 显示二维码 + SAS         │                            │                           │
  │                         │                            │◀──扫码；校验字段/计算 SAS───│
  │                         │                            │◀─POST /remote/pair/request─│（Bearer 配对票据）
  │                         │            绑定设备，转 pending_confirmation             │
  │                         │◀（轮询 GET /control/pairings/{id}）                       │
  │                         │            返回 pending + 设备名 + SAS                    │
  │ 用户核对 SAS 后点“确认”   │                            │                           │
  │──POST .../confirm{sas}─▶│ 生成永久 token，存哈希；设备 active；转 confirmed           │
  │◀─confirmed──────────────│                            │                           │
  │                         │                            │◀─POST /remote/pair/status──│（Bearer 配对票据）
  │                         │                            │──200 {state:confirmed,token}▶│
  │                         │                            │                    存 Keystore│
  │                         │                            │◀─POST /remote/pair/ack{tokenId}─
  │                         │                            │──{state:completed}─────────▶│
  │                         │                            │ 清零明文缓冲                │
  │                         │                            │◀─POST /remote/rpc/health───│（Bearer 永久 token）
  │                         │                            │──200 {hub.deviceId 校验}───▶│
```

**失败/边界路径**：手机在 `pending_confirmation` 放弃 → 票据到期自动 `expired`；桌面拒绝 → `rejected`；桌面确认后手机不轮询 → TTL 到期，设备 token 已生效但手机没拿到，该设备成为“已配对但未完成”的孤立记录，桌面可在设备列表中 revoke（这种情况用户重新配对即可）；服务端进程重启 → 所有未完成配对会话丢失，手机下次轮询收到 401/410 提示重新扫码，已生成的设备 token 记录仍有效（若手机已拿到）。

### 6.7 配对安全不变量（验收必测）

1. QR `tok` 只能在 `/remote/pair/*` 使用；拿到它不能调用任何 RPC/文件/SSE。
2. 未桌面确认前，任何响应（LAN 或控制面）都不出现永久 token。
3. 永久 token 只在 `pair/status` 的 `confirmed` 响应出现；控制面、mDNS、UDP、错误消息中永不出现。
4. 票据过期/拒绝/取消/完成后 `pair/status` 不再返回 token；确认后的票据绑定设备不可被第二个设备冒领。
5. 同一票据的 `pair/request` 来自不同 `deviceId` 被拒；无法通过重复请求产生多个 token。
6. 桌面确认必须带正确 SAS 与 `deviceId`；服务端校验，不只是 UI 摆样子。
7. 撤销后旧 token 下一个请求即 401，已打开的 SSE 收到 `revoked` 后关闭。

### 6.8 三种连接方式（v1.1.0）

桌面端 `POST /control/pairings` 创建一个短期配对会话（默认 180 秒、每 hub 同时最多 3 个未终结票据）。其控制面响应除 `pairId/state/expiresAt/sas/qrPayload/qrSvg` 外，**额外返回**：

- `pairingToken`：配对票据 `dshp1.<pairId>.<secret>`，供「手动 Token」方式复制。仅控制面鉴权后可取，永不进入 mDNS/UDP，不写日志。
- `hosts`：LAN 数据面候选基址 `IPv4:port` 数组（同 QR `hosts`；不包含 28814/DSH 主端口）。
- `code`：桌面显示的 6 位验证码，值等于 `sas`。

`GET /control/pairings/{pairId}` 在 `awaiting_scan` 阶段也返回 `sas/pairingToken/code/hosts`，供管理页刷新后继续展示。

#### 方式一：扫码直接连接

1. 手机扫描 QR，校验 `t=="dsh.pair"`, `v==1`, `exp/tok/id/dev/hosts` 合法（§6.1）。
2. 手机对 `qr.tok` 调用 `POST /remote/pair/request`（Bearer 配对票据，顶层 `{pairId, device}`）。
3. 服务端在首次收到**合法 device** 时绑定该设备、签发永久 token、状态直接进入 `confirmed`；响应 `result` 为 `{pairId,state:"confirmed",expiresAt,sas}`，**不含永久 token**。
4. 手机立即调用 `POST /remote/pair/status {pairId}` 取回 `token/tokenId/hub/device`（仍只在 `confirmed` 的 status 响应里出现），再发 `pair/ack {pairId,tokenId}` 清零票据明文缓冲。
5. 同一设备重发 `pair/request` 幂等；不同 `deviceId` 仍返回 `409 pair/already_claimed`。桌面端无需再点确认；可在设备列表中撤销误连设备。

#### 方式二：局域网搜索 + 手机填验证码

1. 手机通过 mDNS `_dsh-remote._tcp`（TXT 含 `deviceId/name/version`）或 UDP 18396 announce 发现候选电脑，得到 `hubId`（announce/mDNS deviceId）、`name`、`host`、`port`。
2. 桌面管理页在「添加设备」中显示 6 位验证码（`code/sas`）。用户把它告诉手机。
3. 手机构造**验证凭据** `dshv1.<hubId>.<code>`，调用 `POST /remote/pair/code`：
   - `Authorization: Bearer dshv1.<hubId>.<code>`
   - `X-Boost-Protocol: 1`、`X-Request-Id: <UUID>`、`Content-Type: application/json`
   - 顶层 body：`{ "device": { "deviceId","name","platform":"android","model?","appVersion","protocolVersion":1 } }`（**不是** `params` 包装，也不需要 `pairId`）
4. 服务端校验：`hubId` 等于当前 hub、`code` 匹配当前未过期且仍是 `awaiting_scan` 的桌面配对票据、device 合法，然后**直接签发**。`200 result` 形状为 `confirmed` 状态，并额外包含 `pairingToken`（用于 ack）：
   `{pairId,state:"confirmed",expiresAt,sas,token,tokenId,hub:{deviceId,name},device:{...},pairingToken}`。
   同一 `deviceId` 在 ack 前用同一 code 重试返回同一 token；不同设备抢同一 code 返回 `409 pair/already_claimed`；code 错误/过期/已使用返回 `401 pair/invalid_code`。
5. 手机保存永久 token，调用 `health` 校验 `hub.deviceId`，再用返回的 `pairingToken` 发 `POST /remote/pair/ack {pairId,tokenId}`。若响应丢失重试 `pair/code` 可取回同一结果直到 ack 或 TTL 到期。
6. 安全：`dshv1` 凭据只能用于 `/remote/pair/code`，用于 RPC/SSE/文件/其它 pair 端点均 401；`pairingToken`/永久 token/控制 token 也不能冒充验证凭据。错误 code 计入每 IP 认证失败限流（默认 20 次/5 分钟），配对端点另受 30 次/分钟限流；每个验证码只来自桌面已主动创建的票据，TTL 180 秒。

#### 方式三：手动复制临时 Token + 填写地址

1. 用户在桌面管理页复制 `pairingToken`（临时 Token）和 `hosts` 中的地址（或自己填可到达的地址，例如对公网反向代理后的 `https://your-domain`、`http://公网IP:端口`）。
2. 手机校验临时 Token 形如 `dshp1.<pairId>.<secret>`，从中取 `pairId`；地址支持 `host:port`（默认 `http`）、`http://host[:port]`、`https://host[:port]`（默认 443；TLS 可由外部反向代理终止，插件本身仍只讲明文 HTTP）。
3. 手机对用户填写的地址调用 `POST /remote/pair/request {pairId,device}`（Bearer 为该临时 Token），随后 `pair/status` 取 token、`pair/ack` 清零——与方式一相同。
4. 公网部署只转发/反代数据面 18396（或给定一个可直达的地址）；**绝不暴露控制面 28814、绝不暴露 DSH 主端口**。公网链路请自行用 HTTPS 反向代理或可信隧道；明文直连时仍受 §2.4 信任边界约束（不抗窃听/中间人）。

#### 兼容说明

- 旧 `pending_confirmation`、控制面 `confirm/reject`、`pair/request` 返回 `pending_confirmation` 的流程不再由新版桌面 UI/手机端使用。服务端保留 `confirm/reject` 路由用于旧客户端兼容与幂等；直达配对已 `confirmed` 后向 `confirm` 传错 SAS 仍返回 `409 pair/invalid_state`，传正确 `deviceId+sas` 幂等返回 `tokenId`。
- 三种方式最终都得到同一设备记录（`deviceId/tokenId/tokenHash/pairedAt/...`），旧 token 撤销、轮换、审批归属、SSE 撤销帧等后续语义不变。

### 6.9 桌面验证码弹窗、双向解除与历史清理（v1.2.0）

#### 6.9.1 仅保留成功配对的设备记录

- 插件启动/重载时丢弃 `state.json` 中带 `revokedAt` 的旧历史设备记录；`POST /control/devices/{id}/revoke`、`POST /control/devices/revoke-all` 与手机会话解除都直接删除设备记录，不再写墓碑。
- `GET /control/devices`（无论 `includeRevoked` 参数为何）只返回当前 active、已成功配对的设备；控制面/UI 不再显示“历史记录”计数或已撤销行。
- 旧 token 因记录被删除而立即 `401 auth/invalid_token`；`authGeneration` 仍保留并用于 `revoke-all` 的轮换防护。重复撤销已删除设备返回 `404 device/not_found`。

#### 6.9.2 手机发起连接 → 电脑 DSH 直接弹出验证码窗口

1. 手机在局域网发现某电脑后，点击“连接并在电脑上显示验证码”，调用：
   - `POST /remote/pair/initiate`
   - `Authorization: Bearer dshinit.<hubId>`（`hubId` 来自 mDNS TXT / UDP announce；不是永久/配对票据 token）
   - `X-Boost-Protocol: 1`、`X-Request-Id: UUID`、`Content-Type: application/json`
   - 顶层 body：`{ "device": {deviceId,name,platform:"android",model?,appVersion,protocolVersion:1} }`
   - `200 result`：`{pairId,state:"awaiting_code",expiresAt}`；**不返回验证码或 token**。同一 `deviceId` 重试复用同一未终结票据；不同设备/hubId 不匹配返回 401 `pair/invalid_ticket`。
2. 服务端自动创建配对票据（TTL 180s，`initiatorDevice` 绑定该手机），标记 `notifyDesktop=true`。手机在电脑屏幕上读取 6 位验证码，然后调用 §6.8 的 `POST /remote/pair/code`（同一 `deviceId` 才可认领，其他设备得到 `401 pair/invalid_code`）。
3. DSH Client 全局 `shell.overlay` 组件每 800ms 轮询 owner-only 桥接 `GET /boost-connecter/api/pairing-alert`（DSH 主认证通道，无需打开设置页）。该桥接内部调用 `devices.pairingAlert()`，返回 `result.ticket`：
   - 无活动提醒时为 `null`。
   - `awaiting_scan`（手机发起）：`{pairId,state,code,sas,expiresAt,device:{...},notifiedAt}`；桌面立即弹出验证码窗口，显示 6 位 `code` 与发起设备名。
   - `confirmed`（手机已用扫码/手动票据直连，或已输入验证码）：窗口切换为“手机已连接/配对成功”，显示设备名；手机 `pair/ack` 后票据 `completed`，轮询返回 `null`，弹窗自动关闭。
   - `code/sas` 是桌面显示的配对验证码，不是永久 token；永久 token/票据明文绝不出现在弹窗接口。用户可关闭弹窗（仅本机忽略该 `pairId` 的后续提醒；票据仍按 TTL/手机操作结束）。
4. 扫码/手动直连在 `pair/request` 首次成功时也设置 `notifyDesktop=true`，因此即使桌面当前不在设置页，手机连接时 DSH 也会直接弹出验证码/已连接窗口。

#### 6.9.3 解除配对：任意一侧取消，另一端自动同步

- **DSH 侧解除**：设置页对“解除配对 / 解除全部 / 解除并更换 token”使用二次确认弹窗（浏览器 confirm 或等价模态）；确认后调用控制面 revoke。服务端先以 `revoked` SSE 帧关闭该设备全部流（随后结束），未决审批 fail-closed、上传/下载作废、审批归属回 desktop，并删除设备记录。手机端收到 `revoked` 或任意 HTTP 401 `auth/invalid_token` 立即删除本地该 hub 的 token/配对记录并停止重试（ChatViewModel `onAuthInvalid`）；停留在首页时每 4 秒对已配对 hub 调 `health` 校验，发现 401 自动移除本地记录并提示“检测到电脑端已解除配对”。
- **手机侧解除**：首页“解除配对”先弹二次确认 `AlertDialog`，确认后调用 `POST /remote/unpair`：
  - 永久 token 认证；`X-Boost-Protocol: 1`、`X-Request-Id`、`Content-Type: application/json`，body `{}`。
  - 成功 `200 result: {deviceId,revoked:true}`；服务端与 DSH 侧撤销走同一原子逻辑，删除设备记录并关闭该设备 SSE。
  - 手机成功后删除本地 hub 记录与事件缓存；若返回 401（电脑端已先行解除）也视为已同步并删除本地记录；纯网络失败时保留本地记录并提示重试（不虚报已同步）。
  - DSH 设置页设备列表每 4 秒轮询控制面，电脑端立即可见设备消失；任何已打开的会话 SSE 也会断开/撤销。
- 两端任何解除动作都不可通过重试恢复旧 token；重新连接需重新配对生成新 token。

---

## 7. 桌面控制面（loopback，28814）

### 7.1 认证与防浏览器攻击

- 监听：只绑 `127.0.0.1`（如同时支持 IPv6 再单独绑 `::1`；不得绑 `0.0.0.0`/`::`）。每个请求 additionally 校验 socket 远端地址属于 loopback（`127.0.0.0/8` 或 `::1`）；不信任 `X-Forwarded-For` 等代理头。
- 要求头 `X-Boost-Control: <controlToken>`，常量时间比较；缺失/错误 → 401 `control/invalid_token`。
- `Host` 头必须属于允许的回环主机名+端口集合：`127.0.0.1:28814`、`localhost:28814`、`[::1]:28814`（实际监听端口）；否则 403 `control/forbidden`。防 DNS rebinding。
- 若请求带 `Origin`：必须属于配置的 DSH Web 来源白名单（默认仅 `http://127.0.0.1:<DSH 主端口>` 与 `http://localhost:<DSH 主端口>`，在插件初始化时从 DSH web 状态读取/配置）；否则 403 `control/forbidden`。不带 Origin（桌面 UI 经宿主代调、原生进程、curl）允许但必须有 token。
- **不发送** `Access-Control-Allow-Origin`/`Access-Control-Allow-Headers`；`OPTIONS` 一律 405（预检失败）。
- `controlToken` 由插件生成并存入 DSH 自己的凭据存储/插件私有状态；桌面 UI（DSH Client 插件）通过 DSH 主进程的宿主 RPC（DSH 自身的认证通道）从插件取得它，**绝不经过 LAN 端口或二维码**。手机端永远不知道它。桌面 UI 不得把 controlToken 写进 URL/日志。
- 所有响应 `Cache-Control: no-store`。错误信封同 3.4（`requestId` 可省略/为本地生成）。

**桌面 UI 的实现边界**：管理页面作为 DSH 客户端插件挂在 DSH 主 Web 上（主端口仍只听 loopback，绝不对外）；页面 ↔ 控制面的调用属于 DSH 侧内部实现。Android 只依赖第 6、9、10、12 节中手机端可见的契约。

### 7.2 通用控制响应

`{ok:true, requestId?, result:{...}}` / `{ok:false, requestId?, error:{code,message,retryable,details?}}`。控制面错误码：`control/invalid_token`(401)、`control/forbidden`(403)、`control/rate_limited`(429)、`control/not_found`(404)、`control/invalid_state`(409)、`control/no_lan_address`(409)、`pair/expired`(410)、`pair/invalid_state`(409)、`pair/not_found`(404)、`session/not_found`(404)、`device/not_found`(404)、`request/validation_failed`(400)。

### 7.3 端点定义

#### `GET /control/health`
`result`: `{version, protocol:1, hub:{deviceId,name}, time}`（`time` 为服务端 UTC ms）。

#### `POST /control/pairings`
见 6.5。无 body 字段（发送 `{}`）。

#### `GET /control/pairings/{pairId}`
见 6.5。`pairId` 未知 → 404 `pair/not_found`。

#### `POST /control/pairings/{pairId}/confirm` / `reject` / `DELETE`
见 6.5。

#### `GET /control/devices?includeRevoked=true|false`

`includeRevoked` 默认 `false`；为 `true` 时包含已撤销的历史配对记录。`result`：

```json
{
  "devices": [
    {
      "deviceId": "9b2fd1a4-1d2e-4c37-9a55-6f0e8b3a7c11",
      "tokenId": "AQIDBAUGBwgJ",
      "name": "Pixel 9",
      "platform": "android",
      "model": "Pixel 9",
      "appVersion": "0.1.0",
      "pairedAt": 1770000000000,
      "lastSeenAt": 1770000050123,
      "connected": true,
      "revokedAt": null
    }
  ]
}
```

- 排序：active 设备在前，其后历史撤销设备；各自按 `pairedAt` 倒序。`revokedAt` 为 `null` 表示 active（JSON 中也可以省略该字段；active 时建议显式 `null` 以区分）。**不返回 token/tokenHash。** `tokenId` 只展示公开段，便于用户对照。
- `connected`：该设备当前有至少一条已认证的 SSE 流；`lastSeenAt`：最近一次成功认证请求时间（写入可节流到 30 秒）。刚完成配对未开始 SSE 时 `connected:false` 但 `lastSeenAt` 可为本机配对 ack 时间。
- 历史记录：已撤销记录保留；若同一 `deviceId` 重新配对，其新 active 记录与旧已撤销记录可同时出现（按 `tokenId` 区分），展示“当前/历史”。旧 token 永不复活。

#### `POST /control/devices/{deviceId}/revoke`
body `{}`。按 4.3 原子执行。`deviceId` 无匹配 → 404 `device/not_found`。重复 revoke 已撤销设备 → 200 `{deviceId, revoked:true, revokedAt:<原值>}`。`result`: `{deviceId, revoked:true, revokedAt}`。

#### `POST /control/devices/revoke-all`
body `{}`。`result`: `{revokedCount, revokedAt}`。见 4.3。

#### `GET /control/sessions/{sessionId}/approval-owner`

`result`: `{sessionId, approvalOwner:{"mode":"desktop"} | {"mode":"remote","deviceId":"..."}}`。默认新建/重启后为 desktop。会话不存在 → 404 `session/not_found`。

#### `PUT /control/sessions/{sessionId}/approval-owner`

请求体二选一：

```json
{ "mode": "desktop" }
```
```json
{ "mode": "remote", "deviceId": "9b2fd1a4-1d2e-4c37-9a55-6f0e8b3a7c11" }
```

- 校验 `deviceId` 存在、active（未撤销）；否则 409 `control/invalid_state`（details.reason=`device_not_paired`）。
- 会话不存在 → 404 `session/not_found`。`mode` 只允许 `desktop`/`remote`（remote 必须带 deviceId）→ 否则 400 `request/validation_failed`。
- 切换**只影响此后新到达的 `approval/request`**；已经在等待的审批保持创建时的归属直到终结（桌面切换到手机不会让在途桌面审批“转移”；手机切回桌面也不会让手机在途审批改由桌面弹窗）。要终止在途审批，桌面可在 DSH 自己的界面停止/取消该轮次，或撤销设备（fail-closed）。详见第 11 节。
- 返回值同 GET。插件进程重启后该设置一律重置为 `desktop`（不得持久化为 remote 后无人值守等待）。

### 7.4 桌面 UI 行为要求（最小）

- 设备页：列表（名称、平台、模型、appVersion、配对时间、最近活动、当前/历史/已撤销、在线指示）；每行“解除配对”；顶部“解除全部”；“解除并更换 token”= revoke + 生成新 pairing QR。
- 配对弹窗：显示 QR、倒计时、当前状态；当手机请求进来时显示待确认设备信息与 SAS，提供“确认这台设备 / 拒绝”按钮；确认必须由用户点击；关闭弹窗取消/让票据过期。
- 会话页（或在 DSH 聊天界面内通过插件入口）：每会话一个“手机审批”开关；打开时选择一台已配对 active 设备 → 调 `PUT approval-owner {mode:"remote",deviceId}`；关闭 → `{mode:"desktop"}`。界面必须明确显示“手机审批开启时，桌面不会弹出审批确认；若手机离线，审批将在超时后失败（不会自动允许）”。

---

## 8. 数据面 RPC 通用规则

### 8.1 `health` 与 hub 身份校验

`POST /remote/rpc/health`，params `{}`。`result`：

```json
{
  "server": { "name": "boost-connecter", "version": "0.1.0", "dshVersion": "0.3.0-rc.5" },
  "protocol": { "version": 1, "minSupported": 1 },
  "hub": { "deviceId": "0f3f6e8e-6a0c-4b8c-9d1e-7b2f4a6c8d10", "name": "DESKTOP-DEV",
           "avatar": { "version": "e6ac68e8aac36c6b", "dataUrl": "data:image/jpeg;base64,…" } },
  "time": 1770000000123,
  "capabilities": ["session.history", "sse", "upload.sha256", "approval-owner"],
  "workspaceRoots": [ { "rootId": "r_7f3a1c2e", "label": "Boost-Connecter" } ],
  "limits": {
    "maxJsonBodyBytes": 1048576,
    "maxMessageUtf8Bytes": 65536,
    "maxHistoryLimit": 200,
    "defaultHistoryLimit": 50,
    "maxSessionListLimit": 200,
    "defaultSessionListLimit": 50,
    "maxListLimit": 500,
    "defaultListLimit": 100,
    "maxUploadBytes": 2147483648,
    "defaultChunkBytes": 1048576,
    "maxChunkBytes": 4194304,
    "eventRingSize": 1024,
    "eventRingTtlMs": 1800000,
    "heartbeatMs": 15000,
    "streamIdleTimeoutMs": 45000,
    "approvalTtlMs": 120000,
    "pairingTtlMs": 180000,
    "downloadTicketTtlMs": 7200000,
    "uploadIdleTtlMs": 86400000
  }
}
```

- `health` 需要永久 token（安全基线 2），不暴露给未配对设备。
- 手机每次建连/重连成功后（打开会话前）可调 `health`：**必须**比较 `result.hub.deviceId` 与本地保存的配对记录 `hub.deviceId`；不一致 → 立即清除本地该地址的 token、断开、提示“不是已配对的电脑，请重新扫码”。这条检查只能发现“连错/被替换的显式身份”，不能替代 TLS（明文环境下主动中间人可伪造响应；属于第 2.4 节残余风险）。
- `limits` 为本次服务端当前生效值，客户端必须以返回值为准；缺失字段用文档默认值。
- v2.4.0 起 `hub` 可带可选字段 `avatar: {version, dataUrl}`：已配对电脑当前 Windows 用户的系统账户头像（`dataUrl` 为 `image/jpeg`、`image/png` 或 `image/webp` 的 data URL；`version` 为图片内容 SHA-256 前 16 位十六进制）。仅当电脑能读到自定义账户图片时才出现，未设置头像、非 Windows 主机或旧版插件不返回该字段。客户端把它作为“已配对电脑”卡片头像的缓存（按 `version`/内容更新），字段缺失、data URL 无法解码或加载失败 MUST 回退到名称首字母头像；它属于可忽略的展示性字段，不参与身份校验（身份校验仍只看 `hub.deviceId`）。旧客户端 MUST 忽略未知的 `avatar` 字段。

### 8.2 `session.list`

params：

```json
{ "cursor": null, "limit": 50 }
```

（`cursor` 省略或 `null` 表示第一页；`limit` 可省略，默认 50，范围 1..200 超出 400 `request/validation_failed`。）

`result`：

```json
{
  "items": [
    {
      "sessionId": "s_01J...",
      "title": "修复登录问题",
      "running": false,
      "waitingForInput": false,
      "updatedAt": 1770000000000,
      "workspaceLabel": "Boost-Connecter",
      "preview": "已定位到 ...",
      "agentPreset": "default"
    }
  ],
  "nextCursor": null
}
```

字段：`sessionId` 必填字符串，不透明；`title` 必填，DSH 标题投影为 null/空时用 `"新会话"`；`running` bool；`waitingForInput` bool（当前有待审批/待回答问题/其他等待输入）；`updatedAt` number；`preview` 可选最近用户/助手纯文本摘要（≤ 160 字符，去掉换行压缩空格）；`workspaceLabel` 可选根 basename（不返回主机绝对路径）；`agentPreset` 可选。**v1.4.0 分组字段**：`projectId` 必填字符串（DSH workspaceRegistry 的 workspace id；未归属 workspace 的 cwd 用 `cwd_<sha256前12位>`，无 cwd 用 `"unfiled"`）；`projectLabel` 必填字符串（DSH workspace title；未归属时 cwd basename，最后 `"未分组"`）。手机按 `projectId` 分组、按 `projectLabel` 显示项目标题；不返回主机绝对路径。**不返回**系统提示、模型内部信息、宿主机绝对路径、token/任何密钥。

- 只列**顶层普通用户会话**：不包含 `origin === "subagent"` 的子会话、不包含归档会话（读取 DSH `workspaceRegistry.archivedSessionIds` 全集并过滤，归档成员不能以任何形式出现在 items/分页中）。标题为 `"新会话"` 且没有任何 durable 用户/助手/工具事件的空壳会话也不下发（避免手机新建会话按钮反复生成空白“新对话”）；一旦它有真实用户/助手/工具事件就以标题 `"新会话"` 正常出现。按 `updatedAt` 降序、`sessionId` 字典序升序作为稳定次序。分页 `nextCursor` 为不透明字符串，`null` 表示结束；对同一列表状态重复用同 cursor 得到相同页。`session.list` 不得恢复冷会话 Agent（DSH `sessionController.list` 是冷读）。
- 无会话时 `{items:[], nextCursor:null}`。

### 8.3 `session.create`

params：

```json
{ "clientRequestId": "1f2c8e0a-6a6f-4d2b-9a31-a8a6c4bc5d11", "workspaceId": "b6617981-fb9e-4d82-8ebe-beb4f0e02f18", "agentPreset": "default" }
```

- `clientRequestId` 必填 UUIDv4：幂等键，服务端持久去重至少 24 小时；同 ID 不同参数 → 409 `request/idempotency_conflict`；同 ID 同参数重试 → 返回首次的 `sessionId`。**v1.5：** `workspaceId` 可选（DSH `workspaceRegistry` 项目 id；通过 `session.workspaces` 获取）；不存在 → 404 `workspace/root_not_found`。`rootId` 旧字段仍兼容（插件配置的访问根），与 `workspaceId` 互斥；缺省用默认根。`agentPreset` 可选（必须为 DSH 已安装预设；未知 → 400 `session/preset_unknown`）。
- 协议**不接受**手机传宿主机绝对 `cwd`。优先传 `workspaceId`：服务端调用 DSH `sessionController.create({workspaceId, agentPreset?})`，让会话归属于所选 DSH 项目，并由 DSH 复用该工作区中可复用的空白会话（不产生重复“新会话”）。仅兼容旧客户端时用 `rootId` 映射插件根调用 `{cwd: rootReal}`。
- `result`: `{ "sessionId": "...", "agentPreset": "default"?, "createdAt": 1770... }`（`agentPreset` 若 DSH 返回则带回；`createdAt` 为服务端时间）。新会话初始无消息；手机随后打开它调用 `session.history`（返回空 events、headSeq 0、state.running=false）。

### 8.3.1 `session.workspaces`（v1.5.0）

- params `{}`，永久 token；`result: { "items": [{ "workspaceId": "b661...", "label": "Boost-Connecter" }] }`。来源为 DSH `workspaceRegistry.list()` 的 `id/title`（不返回绝对路径）；如果 DSH 注册表不可用，回退返回插件配置根的 `{rootId,label}` 兼容选项。
- 手机新建会话前必须展示该工作区选择器；用户选定后才调用 `session.create`。`session.workspaces` 返回空时手机不得自动创建会话。

### 8.3.2 历史空白“新会话”清理（v1.5.0）

- 插件启动后自动执行一次性清理：遍历 DSH 顶层会话，仅归档（DSH `workspaceRegistry.archiveSession(id,{stopActivity:true})`）标题为 `"新会话"`、非运行中、且没有任何 durable 用户/助手/工具事件的空壳会话；有真实消息的会话绝不归档。归档后它们对桌面与手机均隐藏，文件/日志保留，可在 DSH 取消归档。`session.list` 同时过滤空白“新会话”。清理数量只写日志 `empty_sessions_archived`，不产生手机推送。

### 8.4 `session.sendMessage`

params：

```json
{ "sessionId": "s_01J...", "clientMessageId": "3e6a9b0a-4a90-4f11-8a6c-0c9d1b8f7e22", "text": "帮我看看登录失败的日志", "mode": "queue" }
```

- `sessionId` 必填；不存在 → 404 `session/not_found`。
- `clientMessageId` 必填 UUIDv4，**所属会话内的持久幂等键**（幂等作用域是 `(sessionId, clientMessageId)`；同一 UUID 用在另一个会话是独立消息）；重试（响应丢失、进程重启、WorkManager 重发）必须复用同一个。服务端把它作为 DSH `SessionPromptRequest.requestId` 传递（第 18 节），DSH 自身按 rpcId 在会话日志回执中去重；服务端同时记录 `(sessionId, clientMessageId) → 参数哈希`：同会话内同 ID 不同 `text`/`mode` → 409 `request/idempotency_conflict`；同 ID 同参数 → 200 `{accepted:true, clientMessageId}`（即使原消息已在、已处理甚至已被用户取消，也返回同一 accepted 结果，不再入队）。
- `text` 必填字符串，含至少一个非空白字符，UTF-8 字节数 ≤ `limits.maxMessageUtf8Bytes`（65536）且字符数 ≤ 65536；超出 → 400 `request/validation_failed` 或 413 `request/too_large`（按大小）。v1 不支持附件/图片（无对应字段；未知字段被忽略，因此传了也不会被当作附件处理——手机不应发送）。`mode` 可选：`"queue"`（默认，排队到下一轮/下一轮次）或 `"steer"`（在当前运行中转向注入）。其他值 400。
- `result`: `{ "accepted": true, "clientMessageId": "3e6a9b0a-..." }`。**accepted 只表示 DSH Agent 已接收入队**，不表示模型已回复或消息已写入历史；手机可立即本地乐观显示用户气泡（标记 sending），以 durable `message.user` 事件/历史为准把它替换为已提交消息（`data.clientMessageId` 匹配时关联；缺失时按会话顺序/内容对齐）。
- 服务端错误映射：DSH `session/agent-busy`（队列/转向不可用等）→ 409 `session/busy`，`retryable:true`（details 可带原因）；`session/not-found` → 404 `session/not_found`；DSH prompt 校验错误 → 400 `request/validation_failed`；内部错误 500 `server/internal`。
- 会话是冷会话时 `sendMessage` 可恢复/唤醒它（DSH `sessionController.prompt` 会显式 resume）。恢复失败按 DSH 错误映射（`session/agent-busy`→409 `session/busy`，`session/writer-held`→409 `session/busy` retryable，`session/not-found`→404）。

### 8.5 `session.cancel`

params `{ "sessionId": "s_01J..." }`。`result`: `{ "accepted": true }`。

- 语义：请求取消该会话当前活动轮次；**不丢弃已排队的 inbox 消息**（同 DSH `sessionController.cancel`）。对已空闲会话幂等返回 `{accepted:true}`。会话不存在 → 404。
- 手机调用后不得立即假定空闲；等 durable `turn.ended`（`reason:"aborted"`）或 `session.history.state.running == false`。取消可能使 pending 审批以 `cancelled` 终结（第 11 节）。若当前轮次正在等待手机审批，取消会通过 DSH signal abort 让审批返回 `cancelled`；手机端 pending 卡片随 `approval.resolved`/重连快照消失。

### 8.5.1 队列状态与操作（v1.7.0）

- `session.queue`（永久 token）：params `{sessionId}` → `result: { "queue": [ { "itemId": "...", "placement": "queued" | "steering", "clientMessageId": "rpcId"?, "text": "..." } ] }`。来源于 DSH `sessionController.state().queue`；无 live Agent（冷会话）为空数组。`placement:"context"` 的系统上下文注入不暴露。`text` 由文本内容块拼接（非文本块以 `[图片]`/`[附件]` 占位，最长 4000 字符）；不返回附件二进制、绝对路径。
- `session.updateQueue`（永久 token）：params `{sessionId, itemId, action}`；`action` 只能是 `"steer"`（立即发送，插入当前回合）或 `"remove"`（撤回仍在排队的消息）。调用 DSH `sessionController.updateQueue({sessionId,itemId,action:{kind}})`；`result: {accepted:true, queue?: QueueSnapshot}`。找不到该项（已被消费/移除）→ 409 `session/queue_item_not_found`；非法 action/缺字段 400；会话不存在 404。
- `session.history` 返回的 `state.queue` 与 SSE `ready.state.queue` 使用同一队列快照；队列因 `agent/inbox/spliced`/`turn/start`/`turn/end`/`user/message` 变化时，服务端向该会话 SSE 订阅者广播 ephemeral 帧 `{type:"queue.updated", sessionId, queue:[...]}`（签名未变化/首次为空时不广播）。手机据此实时更新，并在 `sendMessage` 与队列操作成功后主动拉取 `session.queue` 校准。
- Android 聊天页在模型工具栏下方显示“排队中 · N 条”面板：每条显示排队/立即发送中徽标、文本，以及「立即发送」（仅 queued）和「移除」按钮；已被队列确认的乐观用户气泡隐藏在队列面板中，避免重复显示。

### 8.6 `session.approveToolCall`

params：

```json
{ "sessionId": "s_01J...", "approvalId": "apr_3Jk...", "decision": "allow" }
```

- `decision` 仅 `"allow"` 或 `"reject"`（分别映射 DSH `allowed-once` / `rejected`）。**没有** `always`/`allow-session`/策略修改；批准永远只对当前一次请求有效（DSH `allowed-once` 是一次性授权）。
- 仅当 `approvalId` 当前 pending、属于 `sessionId`、且该审批的 owner 是**发起请求的这台设备**时可决定。其他情况见 11.3 的错误表（404/403/409）。
- 成功：`result`: `{ "approvalId": "apr_3Jk...", "outcome": "allowed-once" }` 或 `"rejected"`。服务端在返回前原子记录结果、更新运行时状态并唤醒等待中的 DSH answerer；随后向订阅该会话的流发 ephemeral `approval.resolved`。若响应丢失，重发同一 `X-Request-Id` 得到首次结果；换新请求 ID 再决定 → 409 `approval/already_resolved`（details 带原 `outcome`）。**第一票生效、永不反转。**
- 该请求不携带工具参数或策略；手机不能修改工具名/参数/工作目录/会话策略。批不批只看服务端已捕获的待决请求。

### 8.7 `workspace.list`

params：

```json
{ "rootId": "r_7f3a1c2e", "path": "docs", "cursor": null, "limit": 100 }
```

- `rootId` 省略/`null` → `result` 为根列表：`{ "roots": [ { "rootId": "r_7f3a1c2e", "label": "Boost-Connecter" } ] }`（此时忽略 `path/cursor/limit`）。`health.workspaceRoots` 也给出同一列表。
- 给了 `rootId`：`rootId` 不存在 → 404 `workspace/root_not_found`；`path` 省略为 `""`（根目录本身）；`path` 必须指向一个存在的目录（否则 404 `workspace/path_not_found` / 409 `workspace/not_directory`）；`limit` 默认 100 范围 1..500；`cursor` 是上一页返回的 `nextCursor`。`result`：

```json
{
  "rootId": "r_7f3a1c2e",
  "path": "docs",
  "entries": [
    { "name": "guide", "path": "docs/guide", "type": "dir", "mtimeMs": 1770000000000 },
    { "name": "readme.md", "path": "docs/readme.md", "type": "file", "size": 12345, "mtimeMs": 1770000000000, "etag": "\"bc1-...\"" }
  ],
  "nextCursor": null
}
```

- `entries` 按 `type`（dir 在前）再按 `name` 的 Unicode 码点升序；`.`/`..` 永不返回。条目字段：`name`（不含 `/`）、`path`（根内相对规范路径）、`type` `"dir"|"file"`、`mtimeMs`；file 额外 `size` 与可选 `etag`（同下载 etag 生成规则，仅文件）。指向根外的 symlink **不得跟随**：可以不列出，或按 `type:"dir"|"file"` 的 lstat 外观列出；点击/操作时由 canonical 校验拒绝（403 `workspace/path_forbidden`）。不得泄露根的真实绝对路径（不返回宿主机路径/盘符）。`nextCursor` 为不透明字符串，`null` 表示最后一页。空目录 `entries:[]`。

### 8.8 `workspace.delete`

params：

```json
{ "rootId": "r_7f3a1c2e", "path": "tmp/old.log", "recursive": false }
```

- `path` 不得为 `""`（不能删根）；不能删配置根本身。`recursive` 省略默认 `false`；目标是目录且非空而 `recursive=false` → 409 `workspace/not_empty`；`recursive=true` 递归删除。对符号链接：只删除链接本身（不跟随目标）；若最终路径经 realpath 解析到根外且是读取型语义的操作则拒绝，但 delete 按第 12.1 节 lstat 规则删链接本身，不触碰目标。
- **幂等**：路径不存在（父目录存在的规范路径内）→ 200 `{ "deleted": false }`；确实删除了 → 200 `{ "deleted": true, "path": "tmp/old.log" }`。路径非法/越界 → 400 `workspace/invalid_path` / 403 `workspace/path_forbidden`。根不存在 404。
- 删除不可恢复；手机 UI 必须二次确认（尤其 `recursive=true`）。重试同一请求安全（首次删了第二次返回 deleted:false）。

### 8.9 `workspace.rename`

params：

```json
{ "rootId": "r_7f3a1c2e", "from": "docs/old.md", "to": "docs/new.md", "overwrite": false }
```

- 同一根内重命名/移动；`from` 必须存在（404 `workspace/path_not_found`）；`from==""` 或 `to==""` 拒绝（400）。`overwrite` 省略默认 `false`：`to` 已存在 → 409 `workspace/already_exists`；`overwrite=true`：仅当 `to` 是普通文件且 `from` 是普通文件时原子替换；目标为目录、或 `from` 为目录且目标存在 → 409 `workspace/already_exists`/`workspace/is_directory`。`from` 是符号链接 → 403 `workspace/path_forbidden`（不允许借重命名搬动链接目标之外的路径）。`from == to` → 200 `{ "from": "...", "to": "...", "renamed": false }`。
- 成功 200 `{ "from": "docs/old.md", "to": "docs/new.md", "renamed": true }`。跨根（不同 `rootId`）不支持；`to` 的父目录必须已存在且是目录（404/409），不会自动创建目录。规范化失败 → 400/403。
- 原子性：server 使用同文件系统 rename；`from` 与 `to` 都在同一根（同一文件系统）内，失败不得留下半改名状态。重试语义：若上次成功但响应丢失，重试会因 `from` 不存在得 404；客户端收到 404 后 SHOULD 调 `workspace.list` 检查 `to` 是否已存在并视为成功（或提示用户）。这就是 3.5 所说“进程重启后 rename 可能需靠列表核对”的体现。

### 8.10 `workspace.download`（仅创建 ticket）

见第 12.3 节。此方法返回描述而非文件字节；文件字节走 `GET /remote/transfers/{transferId}/content`。

### 8.11 `workspace.upload`（仅开始上传会话）

见第 12.4 节。`POST /remote/rpc/workspace.upload` 创建/恢复上传会话；分块与完成走 `/remote/uploads/{transferId}…`。

### 8.12 `session.history`（唯一新增于最小集之外的方法）

params：

```json
{ "sessionId": "s_01J...", "limit": 50, "beforeSeq": 101, "afterSeq": 250, "epoch": "ep_7Qp3s9Kd2LmXa1Vb" }
```

| 字段 | 说明 |
|---|---|
| `sessionId` | 必填；不存在 → 404 `session/not_found` |
| `limit` | 可选，1..200，默认 50（>200 → 400 `request/validation_failed`；不静默截断） |
| `beforeSeq` | 可选，≥1：取 `seq < beforeSeq` 的事件（向旧翻页） |
| `afterSeq` | 可选，≥0：取 `seq > afterSeq` 的事件（向新追赶/断线对账）。`afterSeq` 与 `beforeSeq` 互斥，同时出现 → 400；使用 `afterSeq` 时 **`epoch` 必填** |
| `epoch` | 仅与 `afterSeq` 搭配：客户端当前 epoch。与服务端当前 epoch 不同或缺失 → 409 `session/epoch_mismatch`，`details:{ "currentEpoch": "ep_..." }`；客户端按 10.9 用无 cursor 的最新页重建 |

三种模式（互斥）：

1. **无 `beforeSeq`/`afterSeq` —— 最新页（冷启动/重建用）**：返回当前最新 `limit` 条 durable 事件，按 `seq` 升序；`headSeq` 为当前规范化头（可能为 0）。这是 `resync` 时使用的模式。
2. **`beforeSeq` —— 向旧翻页**：返回 `seq < beforeSeq` 中最大的 `limit` 条，仍按升序返回。`events` 可能为空。
3. **`afterSeq` + 匹配的 `epoch` —— 向新追赶**：返回 `seq > afterSeq` 中最小的 `limit` 条，按升序。`events` 可能为空（已到 head）。

`result`：

```json
{
  "sessionId": "s_01J...",
  "epoch": "ep_7Qp3s9Kd2LmXa1Vb",
  "headSeq": 320,
  "headCursor": "ep_7Qp3s9Kd2LmXa1Vb:320",
  "events": [
    { "seq": 271, "sessionId": "s_01J...", "type": "assistant.message", "ts": 1770000100000, "data": { } }
  ],
  "hasMoreOlder": true,
  "hasMoreNewer": false,
  "state": { "active": true, "running": false, "waitingForInput": false,
             "approvalOwner": {"mode":"desktop"}, "pendingApprovals": [], "recentApprovalOutcomes": [] }
}
```

- `events` 一律 `seq` 升序、连续的已暴露 durable 事件（DurableEvent，形状/规范化/截断与 SSE 完全一致，第 10.4 节）；不含 ephemeral/审批事件。
- `headSeq` / `headCursor` 始终是**当前**规范化头（不是本页末条），客户端用它作为 SSE `Last-Event-ID`。
- `hasMoreOlder`：`events` 非空时表示是否存在 `seq < events[0].seq` 的已暴露 durable 事件；`events` 为空时为 `false`。`hasMoreNewer`：`events` 非空时表示是否存在 `seq > events[last].seq` 的已暴露 durable 事件；为空时为 `false`。向旧翻页：把 `beforeSeq` 设为已加载最早事件的 `seq`，循环直到 `hasMoreOlder=false`。向新追赶：把 `afterSeq` 设为已加载最后一条的 `seq`（`epoch` 不变），循环直到 `hasMoreNewer=false`；若 `events` 为空且 `hasMoreNewer=false` 说明已到 head。
- `state`：响应生成时刻的 `SessionRuntimeView`（第 11.4 节），含调用设备可见的 `pendingApprovals`/`recentApprovalOutcomes`；与 `ready.state` 同形同义。
- 语义：`session.history` 是**冷安全**的，只读 DSH 持久会话日志与投影，不得为读取历史而恢复/唤醒冷会话的 Agent（不得改变 `running`/`active`）。这是“由会话历史确认结果”的权威来源。
- 错误：`session/not_found` 404；`request/validation_failed` 400；`session/epoch_mismatch` 409（仅 afterSeq）；内部错误 500 `server/internal`。

---

### 8.13 模型与思考强度（v1.3.0）

- `session.options`（需永久 token）：params `{sessionId}`；`result`：
  ```json
  {
    "current": { "provider": "deepseek-account", "model": "deepseek-flash", "reasoningEffort": "high" },
    "models": [
      { "provider": "deepseek-account", "model": "deepseek-flash", "name": "deepseek-flash",
        "reasoningEfforts": [{ "id": "off", "name": "off" }, { "id": "high", "name": "high" }],
        "defaultReasoningEffort": "high" }
    ]
  }
  ```
  - `models` 来自 DSH `llm.listProviders()` + `llm.listModels(provider)` + `llm.resolveModelInfo(provider, model).reasoning.efforts`，只暴露模型 id/name/description/inputModalities 与思考强度元数据，不返回密钥、baseURL、headers 等主机配置。
  - `current` 取会话 `modelSelection` 投影的 `next ?? lastUsed`，缺失时回退 `agentDefaultModel.currentSelection()`（可为 `null`）。`reasoningEffort` 可省略。
  - 该方法是只读冷读，不恢复冷会话 Agent；会话不存在返回 `404 session/not_found`。
- `session.selectModel`（需永久 token）：params `{sessionId, provider, model, reasoningEffort?}`；调用 DSH `sessionController.selectModel`，与桌面模型选择完全同一能力与校验，仅作用于该会话（DSH 自行保存默认模型）。`result: {selected:{provider,model,reasoningEffort?}}`。未知/不可用模型或思考强度返回 `409 session/model_unavailable`；缺字段/类型错返回 `400 request/validation_failed`；会话不存在 `404 session/not_found`。
- 手机端在聊天页顶部打开“模型与思考”面板，模型列表与思考强度 chips 全部由 `session.options` 动态生成；切换即调用 `session.selectModel`，下一条消息生效；不提供自由输入 provider/model 的透传。

### 8.14 用户消息过滤（v1.3.0）

- DSH 将运行时上下文、技能目录、时间提醒、Agent/子代理消息、PTC 模式提示、重试空消息等也以 `user/message` 事件持久化，`data.source.kind` 分别为 `runtime-context`、`skill-catalog`、`time-context`、`agent-message`、`subagent-settled`、`ptc-mode`、`retry` 等。
- 插件 MUST 仅在 `data.source.kind === "user"` 时映射为 durable `message.user`；其他来源一律过滤，不出现在 `session.history`、SSE 重放、实时流或手机聊天记录中（也不能计入 durable `seq`）。
- `clientMessageId` 仍只取 `source.rpcId`；真实用户在桌面端输入的消息（`source.kind=="user"` 无 rpcId）正常显示但无 `clientMessageId`。

## 9. 客户端调用、超时与重试总则

本节约束 Android 侧所有 HTTP 调用（RPC、上传块、下载、SSE 建连）。服务端行为见各端点。

### 9.1 OkHttp 配置基线

- 禁止自动跟随重定向：`followRedirects(false)`、`followSslRedirects(false)`。任何 3xx 视为错误 `request/redirect_not_supported`（不要发出第二次带 token 的请求）。
- 不对 `/remote/*` 启用 HTTP 缓存（`cache(null)` 或 `CacheControl(noCache, noStore)`）；token 不进 OkHttp 日志拦截器；发布版禁用 `HttpLoggingInterceptor` 的 `BODY`/`HEADERS` 级别（或至少对 `Authorization`/`X-Boost-Control` 做 `redactHeader`）。
- `retryOnConnectionFailure(false)`：由本协议的显式重试策略接管（避免 OkHttp 在无幂等键的请求上静默重发）。每个逻辑请求的 `X-Request-Id` 由客户端显式生成并保持到逻辑请求结束。
- 最大并发：同一会话只保持 1 条 SSE（切换会话先关旧的再开新的；最多按服务端 `limits`/`server/too_many_streams`），每个传输同一时刻只发 1 个上传块/下载流。RPC 可并发但推荐单飞（single-flight）。
- 读超时：SSE 采用 45 秒无任何字节即判定死链（`streamIdleTimeoutMs`；服务端每 15 秒发心跳）。若用 OkHttp 的 `readTimeout`，设为 45 秒或使用 `readTimeout(0)` 并在独立协程做看门狗。上传块读超时 60 秒；RPC 读超时 30 秒；连接超时 10 秒；下载流读超时 60 秒（无字节 60 秒判定断流后重试）。调用方取消（如离开页面）应 `call.cancel()` 并释放。
- 请求体一律 `application/json; charset=utf-8`（上传块除外，`application/octet-stream`）。
- `Accept-Encoding: identity`：下载、上传、SSE 必须显式发送，防止透明压缩破坏 Range/Content-Length 字节语义。

### 9.2 重试分类

| 结果 | 行动 |
|---|---|
| 网络 IO 错误 / 超时 / 连接被重置 / SSE 断流 | 可按同一 `X-Request-Id` 重试（所有列出的 RPC 都有幂等语义/持久幂等键）。SSE 走第 10.8 节重连。 |
| HTTP 408、429、500、502、503、504 | 可重试。429/503 优先遵守 `Retry-After`（秒或 HTTP-date；不能解析则用退避）。`retryable` 字段为 `false` 时不重试。 |
| HTTP 400、403、404、405、406、409、410、412、413、415、416、426 | 默认不重试，按错误码与用户交互处理（下载/上传的 412/410/416 例外见第 12 节；rename 404 例外见 8.9）。 |
| HTTP 401 | 停止所有重试。永久 token 作用域：立即删除本地该 hub 的 token 与配对记录（保留只读缓存），关闭该 hub 的 SSE 与活动传输，提示“已解除配对/凭证失效，请重新扫码”。配对票据作用域：按“配对已失效”处理，重新扫码。控制面：提示桌面 UI 重新取得 controlToken（不属于手机）。 |
| HTTP 426 | 停止；提示升级 App / 插件协议不兼容。 |
| 响应 JSON 无法解析 / 信封字段不符 / `requestId` 与请求不一致 | 视为服务端协议错误，不无限重试；记日志并展示错误（可重试一次，仍失败则停止）。 |

**退避公式**（RPC/上传/下载重试与 SSE 重连通用）：`delay_ms = min(cap, base × 2^(attempt−1)) + jitter`，`jitter` 为 `[0, min(1000, 0.2 × delay)]` 内的均匀随机毫秒。RPC/上传/下载：`base=1000, cap=30000`；SSE 建连：`base=1000, cap=30000`。`attempt` 在成功收到合法响应/`ready` 后清零。服务端返回 `Retry-After` 时取 `max(delay, Retry-After)`。无限重试须有用户可见的“正在重试/离线”状态与“取消”按钮；退避等待不得阻塞主线程。WorkManager 后台重试沿用其退避配置，但字节续传位置必须来自 Room/文件（第 13 节）。

**禁止**：换新的 `X-Request-Id` 重发同一个 `clientMessageId` 的 `sendMessage`（制造重复消息）；对同一个审批换 ID 重发不同决定；对 401 循环自动重试。

---

## 10. 事件流（SSE，`events.subscribe`）

### 10.1 端点与请求

```http
GET /remote/events?sessionId=<sessionId>
Authorization: Bearer <permanent token>
X-Boost-Protocol: 1
Accept: text/event-stream
Cache-Control: no-cache
Last-Event-ID: <cursor>            （首连可省略；重连必须带）
Accept-Encoding: identity
```

- 每条 SSE 订阅只针对**一个会话**。`sessionId` 必须出现在查询串（URL 编码）；不存在 → 认证通过后返回 HTTP 404 JSON `session/not_found`；`Accept` 不含 `text/event-stream` → 406 `request/not_acceptable`；认证失败/版本不符/流数超限按通用规则（401/426/429）。
- **禁止**把 token 放到查询串。`Last-Event-ID` 是 SSE 标准头；手机重连时必须自己设置它。`Last-Event-ID` 缺失表示“不带游标，从此刻开始只收实时帧”（首次连接前的历史由 `session.history` 提供）。
- 连接成功：HTTP 200，`Content-Type: text/event-stream; charset=utf-8`，`Cache-Control: no-cache, no-transform`，`Connection: keep-alive`，`X-Accel-Buffering: no`，`X-Boost-Protocol: 1`；立即发送响应头并 flush，不缓冲整块。流无 `Content-Length`。

### 10.2 SSE 线格式

每个帧以空行结束；服务端使用 `\n` 行尾。`event:` 名即帧类型；`data:` 为单行 JSON（未来若需多行，按 SSE 规范多行 `data:` 以 `\n` 连接，v1 客户端必须支持该解析规则）。`id:` 只出现在 durable 事件上，值为 `<epoch>:<seq>`。

```text
id: ep_7Qp3s9Kd2LmXa1Vb:42
event: assistant.message
data: {"seq":42,"sessionId":"s_01J...","type":"assistant.message","ts":1770000100000,"data":{"messageId":"m_...","turn":1,"step":1,"content":[{"type":"text","text":"登录失败是因为..."}]}}

event: assistant.delta
data: {"type":"assistant.delta","sessionId":"s_01J...","attemptId":"att_...","turn":2,"step":1,"channel":"text","index":0,"delta":"好的，","ts":1770000101000}

: hb

event: approval.requested
data: {"type":"approval.requested","sessionId":"s_01J...","approvalId":"apr_9F...","toolName":"pwsh","callId":"call_abc","reason":"Run PowerShell command","requestedAt":1770000110000,"expiresAt":1770000230000}
```

解析规则（客户端 MUST 遵守）：忽略空行与注释；`:` 开头为注释（心跳）；`retry:` 可忽略（客户端自己的退避）；一个帧的 `data` 累积到空行才派发；`event` 缺省视为 `message`（本协议服务端总是发 `event`）；首行 UTF-8 BOM 丢弃；LF/CRLF 都接受。**只有带 `id` 的 durable 帧才更新本地游标**；ephemeral/control 帧即使紧跟在 durable 之后也不得改变 `Last-Event-ID`。

### 10.3 三类帧

| 类别 | 带 `id`？ | 有 `seq`？ | 可重放？ | 何时发送 |
|---|---|---|---|---|
| durable | 是：`<epoch>:<seq>` | 是，连续正整数 | 是（环形缓冲内） | 日志提交后的实时投递；重连时从 `id` 之后补发 |
| ephemeral | 否 | 否 | 否 | 仅在线实时；不进入环形缓冲，重连不补发 |
| control | 否 | 否 | 否 | 建连握手、恢复失败、服务端排空、撤销等流生命周期 |

`event:` 值与 JSON 顶层 `type` 相同。durable 的 `data` 是一个完整的 **DurableEvent** 对象（含 `seq/sessionId/type/ts/data`）；ephemeral/control 的 `data` 就是 **Frame** 对象本身（`type` 与字段在顶层）。

### 10.4 durable 事件（有序、可重放）

**公共信封**（也是 `session.history.events` 的元素形状）：

```json
{
  "seq": 42,
  "sessionId": "s_01J...",
  "type": "assistant.message",
  "ts": 1770000100000,
  "data": { }
}
```

| 字段 | 说明 |
|---|---|
| `seq` | 每会话从 1 开始的连续正整数，只在暴露的 durable 事件上递增（无空洞）。重放/历史中相同事件 `seq` 不变。 |
| `sessionId` | 会话 ID，与订阅/历史一致 |
| `type` | 下列之一；未知类型客户端必须忽略渲染但推进游标 |
| `ts` | 源 DSH 持久事件时间（UTC ms）；同一事件的 `ts` 稳定 |
| `data` | 按类型的对象（见下） |

**事件类型总表**

| `type` | 何时产生 | `data` |
|---|---|---|
| `turn.started` | 一轮开始（DSH `turn/start`） | `{ "turn": number }` |
| `turn.ended` | 一轮结束（DSH `turn/end`） | `{ "turn": number, "reason": "completed"\|"aborted"\|"blocked"\|"error"\|"max-tokens"\|"interrupted"\|"forked", "abortCause"?: "user"\|"parent"\|"hook"\|"disposed"\|"legacy", "error"?: { "message": string, "code"?: string } }`。`abortCause` 仅在 `reason="aborted"` 时可有；`error` 仅在 `reason="error"` 时可有。 |
| `message.user` | 用户消息提交（DSH `user/message`）；来自手机的消息也经此确认 | `{ "messageId": string, "content": ContentPart[], "clientMessageId"?: string }`；`clientMessageId` 仅当该消息由本插件的 `sendMessage` 接受时回填（取 DSH 持久化的 `source.rpcId`）；桌面或其他来源的消息没有此字段。 |
| `assistant.message` | 某一 step 的助手消息持久提交（DSH `assistant/message`） | `{ "messageId": string, "turn": number, "step": number, "content": AssistantPart[], "interrupted"?: true, "usage"?: Usage }`。`content` 可为空数组（纯工具调用 step 可能只有 tool.call 事件）。 |
| `assistant.attempt_abandoned` | 一次助手尝试被记录但没有形成最终消息（DSH `assistant/attempt`） | `{ "turn": number, "step": number }`。客户端丢弃该 `(turn,step)` 的流式草稿（若有）。 |
| `tool.call` | 模型发起工具调用（DSH `tool/call`） | `{ "callId": string, "name": string, "arguments": string, "argumentsTruncated"?: true, "turn": number, "step": number }`。`arguments` 是模型生成的原始 JSON 文本（不保证可解析），最多 65536 UTF-8 字节，超出截断并置 `argumentsTruncated:true`。 |
| `tool.result` | 工具结果写入日志（DSH `tool/result`） | `{ "callId": string, "turn": number, "step": number, "isError": boolean, "content": [{ "type": "text", "text": string }], "truncated"?: true, "error"?: { "name"?: string, "code"?: string, "reason"?: string } }`。只保留文本块；图片/文件块以文本占位（如 `[image result]`）。文本合计最多 32768 UTF-8 字节，超出截断并置 `truncated:true`。`error` 来自 DSH `tool/result.data.error`（若存在）。 |

**ContentPart / AssistantPart**（`message.user.content` 与 `assistant.message.content` 共用规则）：

```json
{"type":"text","text":"普通文本"}
```
```json
{"type":"attachment","kind":"image","name":"photo.png","mediaType":"image/png","bytes":12345}
```
```json
{"type":"attachment","kind":"file","name":"report.pdf"}
```
- 纯文本消息为 `[{"type":"text","text":"..."}]`。
- 桌面端发出的非文本块归一化为 `attachment` 摘要（不传输二进制内容）；手机显示占位（图片/文件图标+名称）。`kind` 只能 `image`/`file`。
- `AssistantPart`：`{"type":"text","text":string}` 或 `{"type":"reasoning","text":string}`。工具调用块、工具增删块、图片等**不进入** `assistant.message.content`（工具调用由 `tool.call` 表达）。`reasoning` 是否出现取决于 DSH 与模型；可能为空或没有。
- 截断规则是服务端规范化的一部分，对 live、replay、history 一致；客户端不得期待拿到被截断的原文。

**补充**

- `message.user.content` 规范化后至少 1 项（空内容块跳过；若全空，兜底为 `[{"type":"text","text":""}]`）。`assistant.message.content` 可为空数组。
- `Usage` 各字段均可选、非负整数：`inputTokens, outputTokens, totalTokens, cacheReadTokens, cacheWriteTokens, reasoningTokens`；只输出 DSH 提供的字段。
- `assistant.message.interrupted:true` 是 DSH 原始标志（中断产生的持久助手消息）；它仍是一条已提交的最终消息，可与 `turn.ended.reason="aborted"` 并存。
- **只有以上 7 种 durable 类型。** DSH 的 `step/start`、`step/end`、`request/header`、`request/context`、`system/message`、`developer/message`、`approval/asked`、`approval/decided`、压缩/标题等日志事件**绝不**暴露，也不占 `seq`。

### 10.5 ephemeral 帧（无 `id`、不重放）

#### `assistant.delta`

```json
{ "type": "assistant.delta", "sessionId": "s_01J...", "attemptId": "att_...",
  "turn": 2, "step": 1, "channel": "text", "index": 0, "delta": "好的，", "ts": 1770000101000 }
```

| 字段 | 说明 |
|---|---|
| `attemptId` | DSH 这次模型调用尝试的 ID；重试/下一 step 会不同 |
| `turn`,`step` | 所属轮次/步骤；用于与最终 durable `assistant.message` / `assistant.attempt_abandoned` 对账 |
| `channel` | `"text"` 或 `"reasoning"`（分别来自 DSH `text-delta` / `reasoning-delta`） |
| `index` | DSH chunk 的块索引（≥0）；客户端按 `(attemptId, channel, index)` 分别累积 |
| `delta` | 文本增量；服务端可合并连续小增量后发送，但同一 attempt/channel/index 内的 `delta` 按发送顺序拼接必须等于模型产出的文本前缀（不保证等于最终提交文本——最终以 durable `assistant.message` 为准） |
| `ts` | 源帧时间（UTC ms） |

- 只转发 `text-delta` 与 `reasoning-delta`；`block-start/block-end/tool-call-delta/usage/finish` 等不转发。
- 服务端 MAY 对增量的发送做合并/节流（例如每 50–100 ms 或每 1–4 KiB 合并一次），但 MUST 保持顺序与文本内容；MUST NOT 把不同 `attemptId`/`channel`/`index` 的增量合并成一帧。
- 手机端渲染：收到某 `(turn,step)` 的第一条 delta 时建立“流式中”气泡；`assistant.message` 到达后用提交内容替换该气泡（无论来自哪个 attempt）；`assistant.attempt_abandoned` 到达时丢弃该 `(turn,step)` 的流式草稿并标记该次尝试未产出结果。

#### `approval.requested`

```json
{ "type": "approval.requested", "sessionId": "s_01J...", "approvalId": "apr_9F...",
  "toolName": "pwsh", "callId": "call_abc", "reason": "Run PowerShell command",
  "displayReason": {"en": "Run a PowerShell command", "zh": "运行 PowerShell 命令"},
  "requestedAt": 1770000110000, "expiresAt": 1770000230000 }
```

- 只在审批归属为 `remote:<本设备>` 时下发给该设备；`callId`、`reason`、`displayReason` 可能缺失（DSH 请求中为可选）。`displayReason` 是 DSH 提供的多语言文案 map；手机按系统语言取，缺失回退 `reason`，再回退工具名。其余字段同 11.1 的 `ApprovalRequested`。仅在线实时发送一次；重连后由 `ready.state.pendingApprovals` 恢复。

#### `approval.resolved`

```json
{ "type": "approval.resolved", "sessionId": "s_01J...", "approvalId": "apr_9F...",
  "outcome": "allowed-once", "resolvedBy": "device", "resolvedAt": 1770000115000 }
```

- 任何来源使该待决审批终结时，向当前订阅该会话且为该审批所属设备的流发送（实时）；重连后由 `ready.state.recentApprovalOutcomes` 补账。`outcome/resolvedBy` 取值见 11.2。可能重复（例如 RPC 响应与流帧时间差），客户端按 `approvalId` 幂等处理。

### 10.6 control 帧

| `type` | 何时 | 字段 / 行为 |
|---|---|---|
| `ready` | 每次 SSE 建连成功后、重放任何 durable 事件之前 | `{"type":"ready","v":1,"sessionId":"s_...","epoch":"ep_...","headSeq":123,"resuming":true,"replayFromSeq":101,"state":SessionRuntimeView}`。`headSeq` 为订阅捕获时刻的会话最新 durable 序号（无事件为 0）；`resuming`：请求带合法 `Last-Event-ID` 且未触发 resync 时为 true，否则 false；`replayFromSeq`：随后要补放的第一条 durable 的 `seq`，没有补放为 `null`；`state` 是订阅捕获时刻的运行时视图（第 11.4 节），此后以实时帧为准。**首帧必须是 `ready`（或 `resync_required`）。** |
| `resync_required` | 游标不可重放/不合法/epoch 不匹配/游标超前 | `{"type":"resync_required","sessionId":"s_...","reason":"cursor_evicted"\|"epoch_mismatch"\|"cursor_invalid"\|"cursor_ahead","headSeq":number,"earliestAvailableSeq":number\|null}`；发送后服务端结束该流（HTTP 200 流结束）。客户端不得再期待事件；走 10.9。 |
| `server_draining` | 插件即将关闭/重启（尽力而为） | `{"type":"server_draining","reason":"restart"\|"shutdown","retryAfterMs":number}`；随后结束流。客户端保留游标，按 `max(retryAfterMs, 退避)` 重连。崩溃时可能没有此帧，客户端按普通断流处理。 |
| `revoked` | 该设备 token 被撤销/全部撤销，流即将被关闭 | `{"type":"revoked","reason":"device_revoked"\|"all_revoked"}`；随后服务端结束流。客户端：停止重连、删除本地永久 token 与配对记录、清活动传输、提示重新配对；不要再以同一 token 重连（会得 HTTP 401）。 |

心跳为 SSE 注释 `: hb\n\n`，每 `limits.heartbeatMs`（默认 15000 ms）至少一次，无 `id/event/data`。客户端每收到任意字节（含注释）即重置 45 秒空闲看门狗。心跳不得早于 `ready`。

### 10.7 `seq`、`epoch` 与环形缓冲

- **`seq` 分配**：每个会话的 durable 事件流按 DSH 持久日志提交顺序规范化后，从 1 开始逐条递增；只有第 10.4 节 7 种事件占号，被过滤的 DSH 事件不占号。同一 DSH 会话、同一规范化器版本下，`seq ↔ 事件` 映射是确定的：服务端重启后 MUST 重新得到相同的 `seq` 映射，不得重排/重编号。
- **`epoch`**：形如 `ep_` + 16 字符 base64url 的不透明字符串，每个会话生成一次并持久化；仅当服务端确实无法保持该会话 `seq` 映射（例如用户清空了插件数据重新开始编号）时才 MUST 更换。服务端在 `ready`、`resync_required` 与 `session.history` 中携带它，并把它作为 SSE `id` 前缀：`<epoch>:<seq>`（例 `ep_7Qp3s9Kd2LmXa1Vb:42`）。`seq=0` 的 cursor `<epoch>:0` 表示“会话开头之前，无已收事件”。
- **环形缓冲**：服务端为每个会话保留最近的 durable 事件（规范化后的完整 DurableEvent）用于重放。默认容量 `limits.eventRingSize = 1024` 条/会话、`limits.eventRingTtlMs = 1800000`（30 分钟）；可配置，以 `health.limits` 为准。缓冲可按 LRU/总内存上限驱逐更旧的会话缓冲，但**同一会话内被保留的一定是连续尾部**：存在 `oldestRetainedSeq..headSeq` 全量可重放，不得有中间空洞。durable 事实源是 DSH 会话日志（`session.history`）；缓冲只是快速重放缓存。
- 服务端可在订阅时从 DSH 持久日志即时规范化补齐缓冲；但协议对客户端保证的只有：`health.limits.eventRingSize/Ttl` 下保留的能重放，驱逐/过期则走 `resync_required`。不保证跨插件重启仍有内存缓冲（重启后可重建，或客户端 resync；`session.history` 永远可用）。
- 客户端必须在本地保存每个会话的 `lastEventId`（cursor）连同 `epoch` 与 `lastSeq`（第 13 节）；不得用全局单游标混用多会话。

### 10.8 建连、重放与 `resync_required`

**服务端在订阅时原子执行**（同一个事件循环临界段，防止“刚重放完就漏掉实时事件”）：

1. 认证、协议头、会话存在性校验；分配订阅缓冲并把该设备登记为该会话的订阅者。
2. 读取 `Last-Event-ID`（无则 cursor=null）：解析 `<epoch>:<seq>`。格式非法 → resync(`cursor_invalid`)；epoch 与当前会话不符 → resync(`epoch_mismatch`)；`seq > headSeq` → resync(`cursor_ahead`)。
3. 捕获 `headSeq`、运行时 `state`、要补放的 durable 事件切片（若有）的快照（之后才允许新事件进入该订阅的待发队列）。
4. 若 cursor 为 null：发送 `ready{resuming:false, replayFromSeq:null, headSeq, state}`，之后实时。
5. 若 cursor.seq == headSeq：发送 `ready{resuming:true, replayFromSeq:null,...}`，之后实时。
6. 若 cursor.seq < headSeq：检查缓冲是否保留从 `cursor.seq+1` 到 `headSeq` 的全部事件（即 `earliestRetained ≤ cursor.seq+1`）。是 → 发送 `ready{resuming:true, replayFromSeq:cursor.seq+1,...}`，然后按序发送所有 `seq ∈ [cursor.seq+1, headSeq]` 的 durable 帧（带原 `id`，`event`），再转入实时；否（缓冲为空/已逐出/从未构建）→ 发送 `resync_required{reason:"cursor_evicted", headSeq, earliestAvailableSeq}` 并结束响应流。

**客户端首连（打开一个会话）**：

1. 用户点开会话 → 调 `session.history({sessionId, limit:50})`（最新一页）。保存 `epoch`、`headCursor`（`<epoch>:<headSeq>`）、事件、`state`。若 `hasMoreOlder` 为 true，后续滚动用 `beforeSeq=最早已加载的 seq` 向旧翻页。
2. 打开 SSE `GET /remote/events?sessionId=...`，`Last-Event-ID: <headCursor>`。收到 `ready`：核对 `epoch` 与本地相同、`headSeq ≥ 本地 lastSeq`；用 `ready.state` 替换运行时状态（`ready.state` 比刚取过的 `history.state` 更新，以更晚者为准，二者格式相同）。
3. 若 `ready.replayFromSeq != null`：逐条应用补放的 durable 事件（校验首条 `seq == replayFromSeq`，此后连续 +1，直到 `ready.headSeq`），再处理实时。若 `replayFromSeq == null` 且本地 lastSeq == headSeq → 直接实时。若服务端发的是 `resync_required` 而非 `ready`：走 10.9。
4. 进入 live 后，每个 durable 帧必须满足 `seq == lastAppliedSeq+1`；一旦不连续 → 立即关闭流并 resync（`session.history` 最新页重建）。ephemeral 帧不参与连续性检查。

**客户端重连（断网/熄屏/服务端重启后）**：

1. 网络恢复或重试定时到 → 新 `GET /remote/events?sessionId=...`，带本地保存的 `Last-Event-ID: <cursor>`；无需先调 history。
2. 收到 `ready` → 用 `ready.state` 替换本地运行时状态；校验 `epoch` 相同。若 `replayFromSeq != null`，按序应用补放 durable（从 `lastSeq+1` 起连续）再实时；若 `replayFromSeq == null`：正常表示游标已在 head，转实时。
3. 若 `ready.epoch != 本地 epoch`：按 resync 处理（服务端对合法旧 epoch cursor 通常不会发 ready，而是 `resync_required`）。
4. 收到 `resync_required`：见 10.9。收到 `server_draining`：保留游标，按 `retryAfterMs/退避` 重连。收到 `revoked` 或 HTTP 401：按 9.2 停止并清 token。
5. 若重连时服务端是 `cursor_evicted`：不补放，直接转 10.9。此时不能继续把本地流式草稿当作实时增量接收者。

**服务端关闭流的情形**：客户端断开、认证过期/撤销、device revoke、插件关闭（尽力 `server_draining`）、会话被删除（后续重连 404）、流空闲超时（客户端未读）等。一条 ephemeral 事件发送失败不得影响其他订阅者。

### 10.9 不可回放与“连接中断”对账（核心要求）

`resync_required` 触发条件：`cursor_evicted`（本地 cursor 之后有事件已被逐出缓冲）、`epoch_mismatch`、`cursor_invalid`、`cursor_ahead`；客户端自己发现 `seq` 不连续或 `epoch` 不一致也按本节处理。**任何情况下不得把只看到一半的 ephemeral 推理增量当作最终结果。**

客户端处理步骤：

1. **标记中断**：把该会话的流状态置为“连接中断/重建中”（UI 顶部 banner：“连接中断，正在从会话历史确认结果…”）。对所有尚未被 durable `assistant.message`/`assistant.attempt_abandoned` 关闭的流式气泡（草稿）标记 `interrupted`：保留已显示文本但灰显并加“连接中断，结果待确认”标记；停止“正在输入”动画；**冻结**这些草稿，不再向其中追加任何新 delta。关闭当前 SSE。
2. **以历史为权威重建**：调用 `session.history({sessionId})`（无 beforeSeq/afterSeq = 最新页，`limit` 可提高到 200）。用返回的 `events` **替换**本地可见的权威事件窗口（或至少合并并丢弃与权威冲突的乐观/草稿消息）；设置 `epoch = result.epoch`、`lastAppliedSeq = result.headSeq`、`cursor = result.headCursor`，用 `result.state` 更新运行时状态（pendingApprovals、approvalOwner 等）。若用户此前翻过更早的历史，可保留已加载的更早页面（其 `seq < 返回窗口` 且来自同一 epoch），或直接重载；以重建后的窗口为准。
3. **对账草稿**：对每个被标记中断的草稿 `(turn, step)` 查重建后的 durable 事件窗口：
   - 有对应 `assistant.message`（同 turn/step，或 DSH 的 interrupted 消息）→ 用该消息的 `content` 替换草稿、清除中断标记（这是最终结果）；若其后有 `turn.ended` 则按结束状态显示。
   - 有 `assistant.attempt_abandoned` 且无最终消息 → 丢弃草稿或显示“本次尝试未产出最终消息”；草稿为空直接移除。
   - 均没有且 `state.running == true`：保留灰显草稿/“连接中断，等待结果确认”占位；本轮仍在电脑端继续。**不得把旧草稿与新连接后收到的 delta 拼接**：新连接后同一 turn/step 的新 delta 应开启新的流式气泡（旧草稿独立保留为中断记录），直到最终 durable `assistant.message` 替换为权威内容。
   - 都没有且 `state.running == false`：说明本轮在断线期间结束但没有可见最终消息（错误/取消/无输出）。把草稿标记为“中断，未收到最终回复”；可显示对应 `turn.ended.reason`（若窗口内有）。
4. **恢复实时**：用第 2 步得到的 `headCursor` 作为 `Last-Event-ID` 打开新的 SSE（通常 `replayFromSeq` 为 null，因为 headCursor 就是当前 head）；收到 `ready` 后用其 `state` 再校准一次（重建与建连之间可能发生新审批），此后进入实时。若立刻又 resync（缓冲极端小/服务端在重建期间重启），重复步骤 1–4，但 UI 保持“连接中断”，自动重建最多 3 轮；仍失败则停止自动重建，提示用户手动刷新/重连。
5. 处理中断期间的审批：`result.state`/`ready.state` 的 `pendingApprovals` 是权威待决列表；原草稿关联的审批若不在其中，在 `recentApprovalOutcomes` 有记录则显示对应结果，否则显示“结果未知，以工具结果为准”，不得重复提交决定（第 11.4 节）。

**明确语义**：ephemeral `assistant.delta`（包括 reasoning 增量）在断线后**不可回放**；手机 MUST 把它们视为可丢弃的显示层草稿。最终结果只以 durable `assistant.message`（实时补放或 `session.history`）为准；若历史中没有最终消息，则展示“连接中断/未完成”，而不是猜测或继续拼接。`turn.ended.reason="aborted"/"error"/"interrupted"` 同样是权威结束信号。**推理/思考内容若 DSH 没提供或断线丢失，就不显示；不得声称拿到了完整推理。**

### 10.10 订阅生命周期与客户端状态机

```
        open session                connected+ready                 replay applied
IDLE ──session.history──▶ SYNCING ──open SSE──▶ REPLAYING ───────────────────────▶ LIVE
                              ▲                    │ ready.replayFromSeq==null       │
                              │                    └────────────────────────────────▶│
                              │ resync_required / seq gap / epoch mismatch               │
                              │                                                          │ network drop / timeout
                              ▼                                                          ▼
                            RESYNCING ◀──────────────────────────────────────────── INTERRUPTED
                              │ history latest + new SSE with headCursor                    │
                              └───────────────────────────────────────────────────────────▶ SYNCING
  任何状态：401/invalid_token 或 revoked → AUTH_INVALID（清 token，停止）；用户关闭页面 → IDLE（关 SSE）
```

- 切换会话：关闭旧 SSE（本地先存好 cursor），打开新会话按“首连”。后台可以保留别的会话 SSE（≤4 条/设备），但 MVP 只需当前会话；不保留时离开即关，返回时用本地 cursor 重连补放。
- 不存在单独的 `session.status` 状态流；运行状态由 `ready.state`/`history.state` 与 durable `turn.started`/`turn.ended` 推导。UI 的“连接状态指示器”（Compose Canvas 自绘或 connection-indicator）可映射：LIVE=在线，SYNCING/REPLAYING/RESYNCING=同步中，INTERRUPTED=重连中（带重试倒计时），AUTH_INVALID=需重新配对，IDLE=未连接。
- 后台/前台切换：Android 进程被系统回收后，回前台重新走“首连”（从 Room 读 cursor → 为保证视图一致推荐先 `session.history` 最新页再开 SSE，见 10.8）。SSE 不交给 WorkManager；只有文件续传由 WorkManager 驱动（第 13 节）。

### 10.11 事件与历史的一致性

- `session.history.events` 的每一条必须与同一 `seq` 的 live/replay 帧完全等价（同一信封、同一 `data` 规范化与截断）。
- 历史页可能因 `limit` 不包含全部事件；`headSeq/headCursor` 始终指向当前规范化头。客户端不得假设第一页包含全部历史；向上滚动加载更旧页。
- `session.history` 与 SSE 实时帧之间没有“事务快照”承诺：`ready.state` 为订阅捕获时刻；`history` 返回的事件窗口与 `state` 在各自响应生成时刻有效。客户端连接后以更晚的 `ready.state` 与实时帧收敛。

---

## 11. 审批（工具调用批准/拒绝）

### 11.1 归属模型与对象

- 每个会话有且只有一个 `approvalOwner`：

```json
{ "mode": "desktop" }
```
```json
{ "mode": "remote", "deviceId": "9b2fd1a4-1d2e-4c37-9a55-6f0e8b3a7c11" }
```

  - `desktop`（默认，也是插件每次启动后的值）：插件**不认领** `approval/request`，调用 `next()` 交回 DSH 原有链路（桌面 Web 审批 UI 或部署配置的其它 answerer）。手机既不会收到 `approval.requested`，也不能对这类审批做决定；`approveToolCall` 对桌面归属的请求返回 403 `approval/not_owned`（若请求仍 pending 且被猜到 ID；实际上手机不会拿到该 approvalId）。
  - `remote` + `deviceId`：仅该 active 设备的 `approveToolCall` 有效。归属只由桌面经 `PUT /control/sessions/{sessionId}/approval-owner` 显式设置（第 7.3 节）；**手机不能在 RPC 中更改归属、策略、工具或参数**。设备被撤销时，它拥有的会话 `approvalOwner` 自动重置为 `desktop`（后续请求回到桌面），未决审批立即终结（见 11.2）。
- `approvalId` 是插件为每次 DSH 审批请求新建的随机 ID（`apr_` + 16 字节 base64url）；同一 DSH 请求即使被重复通知也不会换 ID；不同请求绝不复用。客户端把它当作不透明字符串。
- **`ApprovalRequested`** 对象（ephemeral `approval.requested` 帧与 `SessionRuntimeView.pendingApprovals` 元素共用）：

```json
{
  "approvalId": "apr_9F2x...",
  "sessionId": "s_01J...",
  "toolName": "pwsh",
  "callId": "call_abc",
  "reason": "Run PowerShell command",
  "displayReason": { "en": "Run a PowerShell command", "zh": "运行 PowerShell 命令" },
  "requestedAt": 1770000110000,
  "expiresAt": 1770000230000
}
```

| 字段 | 必填 | 说明 |
|---|---|---|
| `approvalId` | 是 | 插件生成的待决审批 ID |
| `sessionId` | 是 | 所属会话 |
| `toolName` | 是 | DSH 请求中的工具名（只读展示） |
| `callId` | 否 | DSH 请求中的工具调用 ID（若存在）；可用于与 durable `tool.call` 卡片关联 |
| `reason` | 否 | DSH `reason` 原文（技术性） |
| `displayReason` | 否 | DSH `displayReason` 多语言 map；手机按 locale 回退到 `reason` 再到 `toolName` |
| `requestedAt` | 是 | 插件捕获该请求的时间（UTC ms） |
| `expiresAt` | 是 | 服务端超时截止（UTC ms）；`expiresAt − requestedAt = limits.approvalTtlMs`（默认 120000，允许 15000–600000，以 health 为准） |

- **`ApprovalOutcomeRecord`**（`recentApprovalOutcomes` 元素与 `approval.resolved` 帧共用）：

```json
{ "approvalId": "apr_9F2x...", "sessionId": "s_01J...", "outcome": "allowed-once",
  "resolvedBy": "device", "resolvedAt": 1770000115000 }
```

- **`approval.resolved` 帧** = `{ "type": "approval.resolved", "sessionId": "...", "approvalId": "...", "outcome": "...", "resolvedBy": "...", "resolvedAt": number }`（即 OutcomeRecord + type）。
- **`ApprovalOutcome`**（DSH 闭集，原样）：`"allowed-once" | "rejected" | "cancelled" | "unavailable"`。只有 `allowed-once` 是授予，且仅对应当前这一个请求一次；**没有** session 级或永久允许。
- **`resolvedBy`**：`"device" | "timeout" | "aborted" | "revoked" | "system"`。

### 11.2 生命周期、超时与 fail-closed

服务端处理一次 DSH `approval/request`（waterfall；DSH 调用参数 `req` 含 `agent`、`toolName`、可选 `callId/reason/displayReason/signal`）：

1. 读取该 `agent.id`（会话）当前的 `approvalOwner`。
   - `desktop` → **立即 `return next()`**，不做任何记录/事件/等待。绝不能同时再返回自己的结果；认领与委派二选一。
   - `remote:D` 且设备 D 仍 active → 认领（不调用 `next()`），进入第 2 步。
   - `remote:D` 但设备 D 已不可用（理论上撤销时应已重置；防御性处理）→ 返回 `"unavailable"`（fail-closed）。
2. 生成 `approvalId`，登记 pending 记录 `{approvalId, sessionId, ownerDeviceId:D, toolName, callId?, reason?, displayReason?, requestedAt, expiresAt, signal, resolve}`，设置服务端定时器（TTL = `limits.approvalTtlMs`，从 `requestedAt` 起算）。向会话的当前订阅者广播 ephemeral `approval.requested`（**只有设备 D 的流收到**；其他已配对设备即使订阅同一会话也不会收到，也不可决定）。
3. 返回一个 Promise 等待以下**任一**首个终态（原子 compare-and-set；先到者生效，后者全部作废）：
   - 设备 D 调 `POST /remote/rpc/session.approveToolCall`，`decision="allow"` → 返回 DSH `"allowed-once"`，`resolvedBy:"device"`；
   - 设备 D 调 …`decision="reject"` → 返回 `"rejected"`，`resolvedBy:"device"`；
   - DSH 请求的 `signal` abort（用户取消轮次、桌面停止、父级取消、插件卸载等）→ `"cancelled"`，`resolvedBy:"aborted"`；
   - 定时器到 `expiresAt` → `"unavailable"`，`resolvedBy:"timeout"`；
   - 设备 D 被撤销 → `"unavailable"`，`resolvedBy:"revoked"`；
   - 插件卸载/进程关闭 → `"unavailable"`，`resolvedBy:"system"`。
4. 记入该会话/设备可见的 `recentApprovalOutcomes`（`resolvedAt`=终结时刻；同 `approvalId` 只保留最终结果），从 `pendingApprovals` 移除，向设备 D 的当前订阅流发送 `approval.resolved`（实时；无订阅者则跳过，靠重连快照补账）。唤醒第 3 步的 Promise，把上表对应的 DSH `ApprovalOutcome` 返回给 DSH 审批服务。
5. 超时/撤销/关闭都**不会自动允许**；手机离线、App 被杀、不点按钮 → 到期 `"unavailable"`，DSH 工具调用失败关闭（不会执行）。手机不响应不是同意。
- **取消轮次**（DSH `session.cancel`/桌面停止）会 abort 上述 signal → 终态 `"cancelled"`（`resolvedBy:"aborted"`），不是 unavailable。
- **不抢答**：插件作为 `approval/request` waterfall 的 answerer，必须在 DSH 的桌面转发 answerer 之前被调用（DSH 侧用 prepend 注册，见 18.4）；对 `desktop` 归属调用 `next()`，对 `remote` 归属认领并等待，不再调 `next()`。DSH 策略为 `never` 时审批服务在进入 waterfall 前就确定性拒绝（`rejected`），不会到达插件，也不会产生 `approval.requested`；`ask` 策略才会进入 answerer 链路。
- **在途归属不可迁移**：切换 `approvalOwner` 只影响之后新到达的 `approval/request`。已登记 pending 的审批保持 `ownerDeviceId` 到终结；桌面切回 `desktop` 不会让在途手机审批改由桌面确认，反之亦然。若要提前终止在途审批，桌面可停止/取消该轮次（→ `cancelled`）或撤销设备（→ `unavailable`）。
- **结果权威**：手机看到 `approval.requested` 后才有可决定的 ID。手机允许/拒绝的响应只影响这一次请求；工具是否真正执行、执行结果以 durable `tool.call`/`tool.result` 与 `turn.ended` 为准。审批被拒绝或超时后，DSH 会继续模型轮次（工具失败结果），因此应看到对应 `tool.result`（`isError` 通常为 true），手机显示之。

### 11.3 `session.approveToolCall` 行为与错误

params：`{ "sessionId": "...", "approvalId": "apr_...", "decision": "allow" | "reject" }`。

| 情形 | HTTP | 错误码 / 结果 |
|---|---|---|
| `decision` 不是 `allow`/`reject`、字段缺失/类型错 | 400 | `request/validation_failed` |
| `approvalId` 从未存在，或属于别的 `sessionId`，或已超出保留期 | 404 | `approval/not_found` |
| 仍 pending，但归属不是本设备（桌面归属或别的设备） | 403 | `approval/not_owned`，`details:{ownerMode:"desktop"\|"remote"}` |
| 已终结（本设备刚决定过、被超时/取消/撤销等）且结果仍在保留期 | 409 | `approval/already_resolved`，`details:{outcome, resolvedBy}` |
| 仍 pending 且归属本设备，决定被接受 | 200 | `result:{approvalId, outcome:"allowed-once"}`（allow）或 `"rejected"`（reject） |
| 与已成功请求相同的 `X-Request-Id` + 相同请求体重试 | 200（缓存） | 返回首次结果；不得重复结算 |
| 同 `X-Request-Id` 不同 body | 409 | `request/idempotency_conflict` |

- 并发/竞态：只允许一次状态转换。即使两个请求几乎同时到达（同一设备重试或与超时/abort 竞争），只有一个赢得 CAS；失败方按上表得到 409 并可在 `details` 中读到最终 `outcome/resolvedBy`。`allowed-once` 与 `rejected` 互相竞争时先到者生效，绝不反转。
- 返回 200 后立刻（同一事件循环顺序内）`pendingApprovals` 不再包含该审批；实时流会收到 `approval.resolved`。手机可据 RPC 结果立即更新卡片；若响应丢失，重试同一 `X-Request-Id` 取回原结果。
- **手机不可做的事**：改工具名/参数/命令/路径；改 `approvalOwner`；审批别的会话/别的设备的请求；把 `rejected` 改成 `allowed-once`；给已终结审批再次决定；创建审批请求；把超时/撤销结果改成允许。客户端 UI 不得提供“总是允许/本会话允许”开关（协议无对应语义）。

### 11.4 `SessionRuntimeView`（`ready.state` 与 `history.state`）

```json
{
  "active": true,
  "running": true,
  "waitingForInput": true,
  "approvalOwner": { "mode": "remote", "deviceId": "9b2fd1a4-1d2e-4c37-9a55-6f0e8b3a7c11" },
  "pendingApprovals": [
    { "approvalId": "apr_9F2x...", "sessionId": "s_01J...", "toolName": "pwsh",
      "callId": "call_abc", "reason": "Run PowerShell command",
      "requestedAt": 1770000110000, "expiresAt": 1770000230000 }
  ],
  "recentApprovalOutcomes": [
    { "approvalId": "apr_7Ab...", "sessionId": "s_01J...", "outcome": "rejected",
      "resolvedBy": "device", "resolvedAt": 1770000055000 }
  ]
}
```

| 字段 | 说明 |
|---|---|
| `active` | DSH 会话当前是否有 live Agent（来自 `sessionController.state.active`）；冷会话为 false |
| `running` | 是否正在运行一轮（`state.running`） |
| `waitingForInput` | 是否有待审批/待回答/其他等待输入（DSH `state.pendingInput.length > 0`） |
| `approvalOwner` | 当前对新请求生效的审批归属（同 11.1） |
| `pendingApprovals` | 仅返回**归属为调用本响应的设备**的当前未决审批（`ApprovalRequested` 数组，按 `requestedAt` 升序、approvalId 次序稳定）；桌面归属或别的设备的待决不出现。若此设备不是该会话的审批所有者则为 `[]`。 |
| `recentApprovalOutcomes` | 仅返回**该设备曾拥有**的最近已终结审批结果：保留最近 20 条且 `resolvedAt` 在最近 10 分钟内（两者先到为准），按 `resolvedAt` 升序（旧→新）。`ApprovalOutcomeRecord` 数组。桌面归属的审批不出现。 |

- 运行时视图是“快照”；它在 `session.history` / `ready` 响应生成时刻有效。接收方以更新的快照或后续实时帧为准。
- **客户端对账规则（MUST）**：
  1. 收到 `ready.state` / `history.state` 时，把本地该会话的 `pendingApprovals` 集合**替换**为快照数组（不保留旧 pending）；`recentApprovalOutcomes` 也以快照为准（或合并同 approvalId 最新记录）。
  2. 快照中已有、本地也有的 pending 视为同一 approvalId（幂等，不重复弹卡片）。
  3. 本地原有 pending 不在快照中：若在 `recentApprovalOutcomes` 中找到同 approvalId → 显示对应 `outcome/resolvedBy` 并从待办移除；否则（例如服务端重启导致内存结果丢失）→ 从待办移除并标记“结果未知，以工具结果/历史为准”，**不得再次发送决定**。用 durable `tool.result`/`turn.ended` 或重新打开会话后的 `history.state` 确认。
  4. 实时 `approval.requested`：按 approvalId 去重后加入本地 pending（它只对拥有设备发送）。实时 `approval.resolved`：若该 approvalId 在本地 pending，移除并按 outcome 更新/提示；若不在本地 pending（重连竞态），只更新最近结果，不新建待办。
  5. 手机在等待 RPC 响应期间按钮禁用/显示提交中；收到 404/403/409/410 时按 9.2 与上表处理并重新同步 `session.history`（或等待下一次 ready）以获取权威状态。
- 审批归属是会话级的：同一设备可同时拥有多个会话的审批；手机切换会话不应丢掉别的会话的待办计数（可从 `session.list.waitingForInput` 或各会话 cursor/缓存得知；MVP 可只显示当前会话卡片）。

### 11.5 用户问题 / 电脑控制等权限审批（v1.8.0）

- 除 `approval/request` 工具审批外，插件还桥接 DSH `user-questions/request` waterfall。DSH 电脑控制（`dsh-cua`）的应用访问/系统键鼠控制授权、计划审阅、`ask_user` 等请求都通过此通道到达手机。
- 带 `intent` 的权限类请求（电脑控制同意、计划审阅）仅当该会话的 `approvalOwner` 是 `remote:<当前设备>` 且设备有效时才接管；`desktop` 归属、无会话归属或当前设备无效时调用 `next()`，由桌面原有 UI 正常处理。
- **v2.2 智能体提问**：不带 `intent` 的普通问题（DSH `ask_user_question`）是给"人"的提问，不再要求先开启该会话的手机审批：只要存在有效的已配对设备就由手机接管（优先当前有 SSE 连接的设备，否则第一台 active 设备）；没有任何设备时回退 `next()` 走桌面 UI。因此桌面归属会话的智能体提问也会显示在手机上。
- **v2.2 定时提问**：`ask_user_question` 默认带超时（`req.wait.timed === true`）。前台等待超时时插件以 DSH 传入的 abort reason（`ASK_TIMED_OUT`）拒绝 waterfall，DSH 工具因此得到 `{pending:true, callId}` 并把问题保留为可继续回答；插件把该问题标记为 `continued:true` 并在手机上再保留 30 分钟。期间 `session.answerQuestion` 通过 DSH `ctx.userQuestions.answer(agent, callId, {answers})` 投递迟到回答（agent steer），成功后照常广播 `question.resolved`。等待期内回答仍走原 waterfall 返回值。
- 接管的请求快照加入 `SessionRuntimeView.pendingQuestions`，同时向拥有设备发送 ephemeral 帧：
  - `question.requested`：`{type, questionId, sessionId, questions:[{id, question, detail?, header?, options?:[{label,description?}], multiSelect?, intent?}], requestedAt, expiresAt}`。`intent` 原样安全裁剪自 DSH，例如 `{kind:"approval", approve:"Allow", reject:"Deny", remember?, subject?, display:{question:{en,zh}, detail?, approve?}}`；`display.question/detail` 用于本地化标题与说明，`approve/reject/remember` 是必须原样回传的选项标签，不是自行生成的文案。
  - `question.resolved`：`{type, questionId, sessionId, outcome, resolvedBy, resolvedAt}`；收到后移除该卡片，不再次提交。
- `session.answerQuestion`（永久 token）：params `{sessionId, questionId, answers:[{id, selected:[label...], custom?:string}]}`。`answers` 必须按问题原顺序每个问题恰好一条；`selected` 中的标签必须属于该问题 `options`；单选（`multiSelect !== true`）最多一个标签；至少一个标签或 `custom` 非空。`result: {questionId, answered:true}`。成功后以所给标签作为 DSH `AskUserQuestionAnswer` 返回，CUA 只在批准标签精确匹配时才授权；拒绝/超时/撤销返回空选择让调用者失败关闭（不授予）。
- **v2.2** `questions.pending`（永久 token，params `{}`）：返回 `{items:[PendingQuestion...]}`，即当前设备仍可回答的全部问题（跨会话、含 `continued:true` 的定时提问），供 Android 在任意页面全局轮询弹窗显示。
- 错误：`404 question/not_found`；`409 question/already_resolved`；`409 question/not_owned`；非法答案 400 `request/validation_failed`。非定时/权限类请求超时、设备撤销或关机时以空选择结束并从 pending 移除；定时提问超时后进入 `continued`（见上），30 分钟后或 DSH 报告问题已不可回答时从 pending 移除。
- Android 聊天页在审批/系统卡片区域显示 `pendingQuestions`：
  - `intent.kind=="approval"` 且含唯一问题时显示「权限申请」卡片：优先中文 `display.question/detail`，有 `subject.name` 时显示对象；主按钮「同意」回传 `intent.approve`，次按钮「拒绝」回传 `intent.reject`；`intent.remember.approve/reject` 存在时额外提供「始终允许」「始终拒绝」。
  - 其他问题按 `options` 渲染单选/多选 FilterChip，并提交所选标签；没有选项时不显示空提交。
  - **v2.2** App 级全局弹窗（不再局限于聊天页）：Android 每 1.2s 对各 hub 调 `questions.pending`，在任何页面显示「智能体提问」对话框：选项 FilterChip（支持多选）、每题可选自由文本 `custom`（无选项的题必须填写）、多题一批提交，另有「跳过」（全部 `selected:[]` 且不带 custom）；提交后调 `session.answerQuestion`。
  - 提交中禁用按钮显示进度；错误通过聊天横幅提示；`question.resolved` 或 `history.state.pendingQuestions` 对账后移除。

### 11.6 安全验收点

- `desktop` 归属时：手机 `approveToolCall` 无法批准；桌面原有审批 UI/answerer 行为不变（插件只是 `next()`）。
- `remote:D1` 归属时：D2 和桌面都不能代批；D1 的 allow 只产生 `allowed-once`；D1 的 reject 产生 `rejected`；超时/撤销/abort 分别为 `unavailable`/`unavailable`/`cancelled`。
- 手机断网时 CPU 端审批在 TTL 到期后失败关闭，不执行工具；即使手机随后重连也不能“补批”已超时请求。
- 工具参数/命令/策略不被手机请求改变；重放/并发决定不会二次执行。
- 插件重启后所有残留远程归属重置为 desktop，且不会留下无人认领的挂起审批（旧 answerer Promise 以 unavailable 结束）。

---

## 12. 工作区与文件传输

所有文件操作都经 `health.workspaceRoots` 中配置的**允许根**进行；手机只能看到 `rootId` + `label`，永远看不到宿主机绝对路径、盘符或 DSH 主目录结构。

### 12.1 工作区根与 canonical path 校验（安全基线第 6 条的协议化）

- 插件配置 `workspaceRoots: string[]`（宿主机绝对路径，插件启动时解析为真实路径并缓存 `realpath`）；为空时使用配置的默认工作目录。每个根分配稳定 `rootId`（不透明，如 `r_7f3a1c2e`），`label` 为其 basename（同名根加区分后缀）。`rootId` 仅供手机选择根，**绝不把 rootId 反解为路径**；服务端用自己的映射。根的真实路径不出现在任何 LAN 响应、错误 message、日志之外的手机负载里（错误 `details` 也不带宿主机路径）。`health.workspaceRoots` 与 `workspace.list`（无 rootId）返回同一列表。
- **线路径（wire path）**：UTF-8 字符串，以 `/` 分隔的相对路径。规则（服务端 MUST 在每次操作前校验；客户端 MUST 生成规范路径）：
  1. 不得以 `/` 开头或结尾（根目录本身只允许 `workspace.list` 用 `""` 表达）；不得含空段（`a//b`）；不得含反斜杠 `\`；不得含 NUL 或其他 C0 控制字符（U+0000–U+001F）。
  2. 任何段不得是 `.` 或 `..`；服务端**不得**先规范化再接受（`a/../b`、`%2e%2e` 解码后、`..\\` 等一律 400 `workspace/invalid_path`）。
  3. 整个路径 UTF-8 ≤ 1024 字节，单段 ≤ 255 字节。保留原样 Unicode（不做 NFC/NFD 归一化）；服务端返回的 `path` 就是原样相对路径，客户端原样用于后续请求。
  4. 在 Windows 主机上额外拒绝：冒号 `:`（盘符/备用数据流）、`< > " | ? *`、段尾的点或空格、保留设备名（`CON PRN AUX NUL COM1..COM9 LPT1..LPT9`，大小写不敏感，带扩展名同样拒绝）。跨平台客户端不必预判这些（由服务端返回 400），但不得绕过拒绝。
  5. 不接受绝对路径（`/etc/passwd`、`C:\...`、`\\server\share`）；不接受手机指定的宿主机 `cwd`。
- **规范化与越界防护（服务端实现必须逐步做）**：
  1. 用请求的 `rootId` 查配置根，取该根初始化时缓存的 `rootReal`；`rootId` 未知 → 404 `workspace/root_not_found`。
  2. 按 12.1 线路径规则词法校验；`path.split('/')` 逐段检查；不通过 → 400 `workspace/invalid_path`。`workspace.list` 的 `path==""` 视为根目录。
  3. 候选路径 = `path.resolve(rootReal, ...segments)`；用 `path.relative(rootReal, candidate)` 判断包含关系：结果不得以 `..` 开头、不得是绝对路径、不得含不同盘符。**禁止用 `startsWith(rootPath)` 做前缀判断**（`C:\root-evil` 绕过）。
  4. 对已存在的目标：`fs.realpath.native(candidate)` 必须仍在 `realpath(rootReal)` 之内；解析结果越界 → 403 `workspace/path_forbidden`。对尚不存在的目标：从最深已存在祖先做 `realpath`，再把剩余段按字面拼上，结果必须在根内；父目录不存在/不是目录按 404/409。
  5. 读/列举型操作（`workspace.list` 的目录、`workspace.download`、`workspace.rename` 的源检查等）：若目标或祖先含 symlink，仅当最终 realpath 在根内才允许；解析到根外 → 403 `workspace/path_forbidden`。`workspace.list` 的条目列表 **v1 不列出任何 symlink**（直接按路径访问时仍执行上述校验）。
  6. 写/删除/改名型操作：`workspace.download` 只读；`workspace.delete` 对最终项使用 `lstat`，若为 symlink 只删除链接本身、绝不跟随目标（其所在目录仍须通过父目录 canonical 校验）；`workspace.rename` 的 `from` 若为 symlink → 403 `workspace/symlink_not_allowed`；`workspace.rename` 的 `to`、上传最终目标若已存在且为 symlink → 403 `workspace/symlink_not_allowed`（不得覆盖链接指向的内容）。上传/改名的目标父目录 realpath 必须在根内。
  7. **TOCTOU**：校验后立即执行，不要在“校验”与“open/rename/unlink”之间用未经校验的字符串重新解析路径；读取用已打开的文件描述符；无法保证时宁可失败关闭（403/409/500），不得放行。写临时文件/最终 rename 的临时文件必须位于目标目录（同文件系统）且经同样校验。
  8. 特殊文件（FIFO/socket/device/目录）不得作为下载或上传目标：`workspace.download` 目标是目录或非常规文件 → 409 `workspace/is_directory` / 403 `workspace/path_forbidden`。
- 任何工作区错误都不得在 `message/details` 返回宿主机绝对路径或根外信息；`details` 最多包含请求中的相对字段、`expectedOffset`、`size` 等。
- 服务端真实路径校验代码与测试用例是 DSH 侧交付的硬性安全要求（第 16、17 节）；测试必须覆盖：`../` 各种编码、绝对路径、Windows 盘符/ADS、UNC、symlink 目标在根外、祖先 symlink 越界、前缀相同兄弟目录（`root-evil`）、`to` 为 symlink、`delete` 链接不删目标、目标父目录 symlink 越界、路径中 `.`/`..` 混合。

### 12.2 文件 ETag 与总体错误

- 文件 `etag` 为带双引号的强校验器字符串（HTTP 语义，例 `"bc1-9fK2..."`），由服务端根据文件身份/大小/修改时间（如 `size + mtimeNs + fileId/inode`，或内容哈希）生成；客户端 MUST 当作不透明值。要求：同一文件内容与元数据未变 → 同一 etag；文件被改写/替换（大小或 mtime 变化）→ MUST 得到不同 etag（生成规则必须保证变化可检测，不能只取 mtime 秒级）。`workspace.list` 的 file 条目可带同一 `etag`。
- 工作区/传输常见错误（HTTP 状态与 code 详见第 14 节）：`workspace/root_not_found`(404)、`workspace/invalid_path`(400)、`workspace/path_not_found`(404)、`workspace/path_forbidden`(403)、`workspace/symlink_not_allowed`(403)、`workspace/not_directory`(409)、`workspace/is_directory`(409)、`workspace/already_exists`(409)、`workspace/not_empty`(409)、`workspace/too_large`(413)、`transfer/not_found`(404)、`transfer/expired`(410)、`transfer/source_changed`(412)、`transfer/invalid_range`(400)、`transfer/range_not_satisfiable`(416)、`transfer/offset_mismatch`(409)、`transfer/checksum_mismatch`(409)、`transfer/incomplete`(409)、`transfer/state_conflict`(409)。

### 12.3 下载（ticket + HTTP Range）

#### 12.3.1 创建 ticket：`POST /remote/rpc/workspace.download`

params：`{ "rootId": "r_7f3a1c2e", "path": "docs/readme.md" }`。

- 服务端按 12.1 校验；目标必须是存在的普通文件。结果 `result`（DownloadTicket）：

```json
{
  "transferId": "dl_3vN0kR1s6C2x8QaB2mF7gA",
  "rootId": "r_7f3a1c2e",
  "path": "docs/readme.md",
  "name": "readme.md",
  "size": 12345,
  "mtimeMs": 1770000000000,
  "etag": "\"bc1-9fK2zQ...\"",
  "sha256": "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
  "expiresAt": 1770007200000,
  "contentUrl": "/remote/transfers/dl_3vN0kR1s6C2x8QaB2mF7gA/content"
}
```

| 字段 | 说明 |
|---|---|
| `transferId` | `dl_` + 16 字节 base64url；绑定创建它的设备（`ownerDeviceId`）与请求路径/文件版本。不是 token，但只有 owner 设备能用（其他配对设备得到 404 `transfer/not_found`）。 |
| `rootId`,`path`,`name` | 根与根内规范相对路径；`name` 为最后一段（仅展示/保存建议）。 |
| `size` | 字节数（≥0，≤ 2^53−1）；≤ `limits.maxUploadBytes`？下载不受上传上限约束；超大可配置上限 `limits.maxDownloadBytes`（若提供）。sparse/超大文件不受限由部署决定。 |
| `mtimeMs` | 文件修改时间（信息展示）。 |
| `etag` | 强校验器；见 12.2 |
| `sha256` | 可选；服务端若提供则为整个文件的 SHA-256 小写 hex，手机下载完成后必须校验；若省略/`null` 则不校验（仍校验长度）。 |
| `expiresAt` | ticket 过期时间；默认 `createdAt + limits.downloadTicketTtlMs`（7200000 = 2 小时）；不续期 |
| `contentUrl` | 相对路径；手机用 `baseUrl + contentUrl` 请求（不得自己拼路径）。 |

- ticket 在 `expiresAt` 前可重复用于多个 Range 请求（完成后续传也复用同一 ticket）；过期后返回 410 `transfer/expired`。创建新 ticket 重新计算 etag（文件变了就变）。
- 下载期间文件被改写/替换：服务端在每次内容请求响应前校验当前文件与 ticket 的 `size/etag` 是否一致；不一致 → 412 `transfer/source_changed`（JSON 错误，不带文件字节）。客户端按 13.2 重新申请 ticket 并对齐 `.part`。

#### 12.3.2 读取内容：`GET /remote/transfers/{transferId}/content`

请求头：`Authorization: Bearer …`、`X-Boost-Protocol: 1`、`X-Request-Id`、`Accept-Encoding: identity`、可选 `Range`。

- ticket 不存在 / 不属于本设备 → 404 `transfer/not_found`。ticket 过期 → 410 `transfer/expired`。源文件变化 → 412 `transfer/source_changed`。以上都是 JSON 错误信封（不是文件内容）。
- **不带 `Range`**（或 Range 不受支持/多段）→ `200 OK` 完整文件（服务端 MAY 对多段 Range 忽略 Range 返回 200；v1 客户端不发送多段）。响应头必须：
  - `Accept-Ranges: bytes`
  - `Content-Type: application/octet-stream`
  - `Content-Length: <size>`
  - `Content-Disposition: attachment; filename="<ascii-safe-fallback>"; filename*=UTF-8''<percent-encoded name>`（RFC 6266/5987；`name` 先经 UTF-8 百分号编码，不能注入换行/引号）
  - `ETag: <ticket.etag>`
  - `Cache-Control: no-store`、`X-Content-Type-Options: nosniff`
  - `X-Boost-Protocol: 1`、`X-Request-Id: <回显>`
  - 不发送 `Content-Encoding`（即使请求带压缩也按 identity 处理；`Accept-Encoding: identity` 是客户端义务）
- **单段 `Range: bytes=<start>-`（open-ended）**：要求 `0 ≤ start`。
  - `start < size` → `206 Partial Content`，`Content-Range: bytes <start>-<size-1>/<size>`，`Content-Length: <size-start>`，body 为从 `start` 到文件末尾（**服务端必须给整个剩余段直到 EOF**；客户端只用 open-ended 做续传）。`Accept-Ranges: bytes`、`ETag`、`Content-Disposition` 等头同 200。
  - `start ≥ size`（含 `start == size`）→ `416 Range Not Satisfiable`，头 `Content-Range: bytes */<size>`，JSON 错误 `transfer/range_not_satisfiable`。**这就是“416 视为已完整”的协议来源**：当且仅当 `.part` 实际长度 == `size` 且 Content-Range 的总长 == ticket.size 时，客户端把 416 当作已完成并走最终校验/原子重命名；若本地长度不等于 size，则不是“已完整”，按 13.2 重置本地临时文件后重试（见下）。
  - 也支持 `Range: bytes=<start>-<end>`（`0 ≤ start ≤ end < size`，返回 `206`，`Content-Range: bytes start-end/size`、`Content-Length: end-start+1`）；`end ≥ size` 时服务端 MUST 截断到 `size-1`（RFC 9110）；`start > end` 或非法语法 → 400 `transfer/invalid_range`（或忽略 Range 返回 200；v1 客户端不使用此形式）。suffix-range `bytes=-N` 不是必需；服务端可以忽略（返回 200）；客户端不依赖。
- **状态分流是强制的**（手机下载器）：`206` → 校验 `Content-Range` 起点等于当前本地偏移、总长等于 ticket.size → 追加写 `.part`；`200` → 忽略已有本地内容，把 `.part` 截断为 0 并用整个响应体重写；`416` → 仅按上面条件视为已完整，否则重置本地内容；`3xx` → 错误（不跟随）；`≥400` → 读错误信封并按 9.2/13.2 处理，**绝不挂死**。任何响应若 `Content-Length` 与 Content-Range/预期不符、或流提前 EOF → 视为该次传输中断：保留已落盘的字节数，下一次从 `.part` 实际长度续传（或 200 重写规则）。
- 响应一旦开始流式发送，若中途文件被外部改变导致无法保证一致：服务端应尽快中止连接（不写错误 JSON 到字节流中）；客户端以“少收到字节”处理并重试/重新申请 ticket。服务端必须从与校验时一致的文件快照（fd）读出，避免同一次响应混合两个版本。

### 12.4 上传（`workspace.upload` 会话 + 分块 + 服务端持久 offset）

#### 12.4.1 开始/恢复：`POST /remote/rpc/workspace.upload`

params：

```json
{
  "clientUploadId": "a3f1c6e2-7e5d-4d8f-9a40-0e1b2c3d4e5f",
  "rootId": "r_7f3a1c2e",
  "path": "incoming/report.pdf",
  "size": 10485760,
  "sha256": "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
  "conflictPolicy": "fail"
}
```

| 字段 | 说明 |
|---|---|
| `clientUploadId` | 必填 UUIDv4；手机生成并持久化；同一上传尝试的所有重试/进程重启复用；服务端持久去重（见下）。新的上传尝试必须用新 UUID。 |
| `rootId` | 必填；允许根之一。 |
| `path` | 必填；目标根内规范相对路径（12.1）；`""` 非法；父目录必须存在（不自动建目录）。 |
| `size` | 必填整数 `0 ≤ size ≤ limits.maxUploadBytes`（默认 2 GiB）；超限 413 `workspace/too_large`。 |
| `sha256` | 可选：整个文件 SHA-256 小写 hex（64 字符）。提供则服务端在 `complete` 时全量校验；不提供则服务端计算并在完成结果返回。 |
| `conflictPolicy` | 可选：`"fail"`（默认，目标已存在则最终冲突报 409）、`"overwrite"`（完成后原子替换现有普通文件）、`"rename"`（完成后自动选不冲突的新名字，例如 `report (1).pdf`）。其他值 400。 |

`result`（UploadDescriptor，也用于 status 响应）：

```json
{
  "transferId": "upl_6Gz1mQ9oT3r8x2VbN4cK0wA",
  "state": "uploading",
  "rootId": "r_7f3a1c2e",
  "path": "incoming/report.pdf",
  "size": 10485760,
  "offset": 0,
  "chunkSize": 1048576,
  "maxChunkBytes": 4194304,
  "conflictPolicy": "fail",
  "sha256": "9f86d081...",
  "expiresAt": 1770086400000
}
```

- `transferId`：`upl_` + 16 字节 base64url；绑定 `ownerDeviceId`（创建/去重依据 `(ownerDeviceId, clientUploadId)`）。`offset` 是服务端**已经持久确认**的字节数（`0..size`）。`chunkSize` 为建议分块（默认 1 MiB）；`maxChunkBytes`（默认 4 MiB）为单块上限；客户端每次可发 `1..min(chunkSize, remaining)` 字节（推荐恰好 `chunkSize`，最后一块为余数）。`expiresAt` 为滑动过期（默认每次 accepted chunk 后 `now + limits.uploadIdleTtlMs`=24h；无 chunk 时自 begin 起算）。
- `size == 0` 的特殊情形：begin 成功后 `offset=0` 且状态直接为 `received`（`0 == size`），没有分块请求，客户端直接调 `complete`；若 begin 因去重返回已有零字节会话，同样处理。
- **幂等/恢复**：若 `(ownerDeviceId, clientUploadId)` 已有未过期的上传会话：
  - 参数（rootId/path/size/sha256/conflictPolicy）完全相同 → 返回该会话当前描述（`offset` 为当前已确认偏移、`state` 为当前状态），200；这就是“响应丢失后用同一 clientUploadId 再 begin”的恢复路径。
  - 参数不同 → 409 `request/idempotency_conflict`。
  - 若该 `clientUploadId` 的会话已 `completed` → 返回其完成结果/描述（state completed + finalPath），200；已 `cancelled`/`expired` → 409 `transfer/state_conflict`，手机换新 `clientUploadId` 重新上传。
  - 若用了新 `clientUploadId` 但同一路径正在被另一个上传占用且未完成 → 允许（各自独立 `.part`），最终完成时按 `conflictPolicy` 与磁盘实况判定；手机 UI 应避免同文件并发上传。
- **服务端上传状态**（持久化在插件数据目录，不放进工作区）：`transferId, ownerDeviceId, rootId, path, size, sha256?, conflictPolicy, offset, chunkSize, maxChunkBytes, state, createdAt, updatedAt, expiresAt, partPath`。`.part` 是插件私有暂存文件（**不是**工作区里的 `目标.part`；不会出现在 `workspace.list`）。“临时文件用 `.part`”在客户端指下载落盘的 `<name>.part`；服务端上传暂存同样以 `.part` 结尾但位于插件数据目录。所有上传元数据与 offset 必须**逐块持久化**（写入磁盘/事务提交后才向客户端确认）；`.part` 已写字节只要多于已提交 offset，恢复时截断到已提交 offset（未确认字节作废）。进程重启后从持久化存储重建会话并恢复 offset；`.part` 长度必须等于 offset（恢复时以 offset 为准截断）。
- 状态机（服务端）：`uploading`（`offset < size`）→ 收满最后一块后 `received`（`offset == size`，字节齐但未落盘）→ `complete` 成功 `completed`；任一时刻 `cancelled`；空闲过期 `expired`。`completed`/`cancelled`/`expired` 为终态（`completed` 的记录可保留供幂等查询；`.part` 已清除）。

#### 12.4.2 上传分块：`PUT /remote/uploads/{transferId}`

```http
PUT /remote/uploads/upl_6Gz1mQ9oT3r8x2VbN4cK0wA
Authorization: Bearer <permanent token>
X-Boost-Protocol: 1
X-Request-Id: <uuid>
Content-Type: application/octet-stream
Content-Range: bytes 0-1048575/10485760
Content-Length: 1048576
X-Boost-Chunk-Sha256: <可选，64 hex，本块 body 的 SHA-256>
Accept-Encoding: identity

<raw bytes...>
```

- `Content-Range` 格式严格为 `bytes <start>-<end>/<total>`：`start` 必须等于服务端当前**已确认 offset**（这是“客户端每块携带已确认偏移”）；`end = start + bodyBytes − 1`；`total` 必须等于会话 `size`；`bodyBytes = end − start + 1` 必须等于实际请求体字节数（`Content-Length`），`1 ≤ bodyBytes ≤ maxChunkBytes`，`end < size`（最后一块正好到 `size-1`）。除最后一块外不强制必须满 `chunkSize`，但客户端应尽量按 `chunkSize`。若 `size==0`：没有分块请求，直接 `complete`。
- 校验顺序与结果（服务端原子化：一个 transfer 同一时刻只处理一个块；并发同 offset 只有第一个成功，其余 409）：
  1. transferId 不存在/不属于本设备 → 404 `transfer/not_found`。
  2. 状态 `expired` → 410 `transfer/expired`；`cancelled`/`completed`/`received`（已收满再发块）→ 409 `transfer/state_conflict`（其中 `received` 应去 `complete`）。
  3. `Content-Range/Content-Length` 语法非法或 `end/start` 不自洽 → 400 `transfer/invalid_range`；`total != size` → 409 `transfer/size_mismatch`；body 长度与范围不符 → 400 `transfer/invalid_range`；块超过 `maxChunkBytes` 或 `end ≥ size` → 413 `request/too_large` / 400 `transfer/invalid_range`。
  4. **偏移严格校验**：`start !== persistedOffset`（无论大于还是小于）→ 409 `transfer/offset_mismatch`，`details:{ expectedOffset: <当前已确认 offset>, size }`，**不写入任何字节、不推进 offset**。服务端不把重复块当成功（客户端须用 GET status / expectedOffset 校准后从正确偏移续传）。
  5. 若带 `X-Boost-Chunk-Sha256`：对收到的 body 计算 SHA-256 并常量时间比较；不匹配 → 409 `transfer/checksum_mismatch`（details `{expectedOffset}` = 原 offset），不推进 offset。
  6. 写入 `.part` 从 `start`：先写到 `offset` 位置，若写/刷盘失败，截断回 `start` 并返回 500 `server/internal`（或 503 可重试），**offset 保持 start**；成功后把 `offset = end+1` 持久化提交（顺序：数据落盘 → 元数据提交 → 才响应）。若 `offset == size` 状态转 `received`。
- 成功 200 JSON 信封：

```json
{ "ok": true, "requestId": "…",
  "result": { "transferId": "upl_6Gz...", "state": "uploading", "offset": 1048576, "size": 10485760, "allBytesReceived": false } }
```

  当这一块使 offset 达到 size：`state:"received"`、`allBytesReceived:true`；否则 `"uploading"`、`false`。`offset` 永远是服务端已确认偏移。
- **重复/丢失响应**：如果服务端已接受但响应丢失，客户端重发同一块（同 start）会得到 409 `offset_mismatch` + `expectedOffset = start + chunkLen`；客户端随后调 `GET /remote/uploads/{transferId}` 取权威 offset 并继续（不要直接把 `expectedOffset` 当作成功而不更新本地持久化——必须更新 Room 后才发下一块）。若客户端发现 `expectedOffset < 自己记录的 offset`（服务端丢数据/重启回滚——协议要求不应发生，发生即服务端故障），客户端以服务端为准回退并继续，同时在 UI 显示重同步；不得跳过校验。
- 分块是单纯的字节范围传输；**不做 JSON/base64 包装**。响应一律 JSON 信封；若响应 `Content-Type` 不是 JSON 或状态码意外，按 9.2 处理。

#### 12.4.3 状态查询：`GET /remote/uploads/{transferId}`

`result` = UploadDescriptor 当前值（`state`、`offset`、`expiresAt`、`chunkSize`、`maxChunkBytes`、`conflictPolicy`、`sha256`…）；完成后再查可含 `finalPath`、`completedAt`、`mtimeMs`、`finalSha256`（或 `sha256` 为最终文件哈希）。非 owner → 404 `transfer/not_found`；过期 → 410 `transfer/expired`。用于进程重启/409 校准/未知完成态时恢复。

#### 12.4.4 完成（原子落盘）：`POST /remote/uploads/{transferId}/complete`

请求体 `{}`（必须带 JSON Content-Type 与通用头）。行为：
- transferId 非 owner → 404；过期 → 410；`cancelled` → 409 `transfer/state_conflict`；已是 `completed` → 200 幂等返回首次完成结果（相同 `finalPath` 等）。
- `offset < size` → 409 `transfer/incomplete`，`details:{ offset, size }`，不落盘。
- 校验 `offset == size` 且 `.part` 长度 == size；若 begin 提供了 `sha256`，对 `.part` 全量计算并比较，不匹配 → 409 `transfer/checksum_mismatch`（可保留会话由用户取消/重试上传；不得覆盖目标）；不匹配也可将状态保持 `received` 不终结，由客户端 `DELETE` 取消后重来（默认保持 received，允许重复 complete 得到同错）。
- 按 12.1 重新校验目标（父目录仍存在、canonical、根内、非 symlink；`overwrite` 时目标若变成目录 → 409 `workspace/is_directory`）。若 `conflictPolicy="fail"` 且目标已存在 → 409 `workspace/already_exists`（`details:{path}`）；会话保持 `received`，客户端可取消或用同一数据换策略重新上传（策略不可在会话中修改）。`"rename"` 在此刻选择不冲突名（`name (1).ext`、`name (2).ext`…），返回实际 `finalPath`；`"overwrite"` 若目标为普通文件则原子替换，若目标为目录 → 409 `workspace/is_directory`。
- **原子可见性**：目标路径在完成前不得出现新文件/半内容。实现：把 `.part` 复制/硬移动到目标目录下的临时文件（同文件系统、随机名，如 `.bc-tmp-<random>`）→ fsync → 原子 `rename` 到最终名（`overwrite` 时替换）；清理临时文件。任何步骤失败不得留下半成品；原目标（overwrite 场景）在成功 rename 前保持原样。成功后删除上传暂存 `.part`，状态 `completed` 并持久化。
- 成功 200 `result`：

```json
{ "transferId": "upl_6Gz...", "state": "completed",
  "rootId": "r_7f3a1c2e", "path": "incoming/report.pdf", "finalPath": "incoming/report.pdf",
  "size": 10485760, "mtimeMs": 1770000200000,
  "sha256": "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08" }
```

  （`path` 为请求路径；`finalPath` 为实际落盘路径，`rename` 策略下可能不同；`sha256` 始终返回最终文件哈希，若 begin 已提供则一致。）`expiresAt` 对 completed 无意义。

#### 12.4.5 取消：`DELETE /remote/uploads/{transferId}`

- 非 owner → 404；`completed` → 409 `transfer/state_conflict`（已落盘不可取消；要删除请用 `workspace.delete`）；`cancelled`/`expired` → 200 幂等 `{transferId, state:"cancelled"}`（expired 保留 expired 状态返回？统一：已 expired 返回 `{state:"expired"}` 或 410；为避免歧义：取消已 expired → 200 `{transferId, state:"cancelled"}`，清理记录）；其他状态 → 删除 `.part`、状态 `cancelled`、返回 `{transferId, state:"cancelled"}`。
- 客户端在永久失败/用户取消/上传过期后应 DELETE 清理；服务端定时清理过期 `.part`。

---

### 12.5 直传文件（定向 offer + 接收确认，v2.0.0）

手机↔电脑互发独立文件，不经过工作区浏览；接收方必须明确「接收」或「拒绝」。offer 由服务端持久化（`fileOffers`，10 分钟过期），不复用 workspace 浏览权限。

**手机 → 电脑**

1. 手机选文件后 `POST /remote/rpc/file.offer`（永久 token）params `{clientOfferId, direction:"to_pc"?, name, size, relativeDir?}`；`clientOfferId` UUID 幂等键。`result: {offer:{offerId:"off_...",direction:"to_pc",name,size,relativeDir,state:"pending",fromDeviceName,...}}`。
2. DSH 全局置顶 overlay（`shell.overlay`，与配对弹窗同一 owner-only 轮询）通过内部 `GET /boost-connecter/api/file-offer` 发现 pending offer，显示发送者、文件名、大小；默认保存到电脑 `~/Downloads`（不传目录名），可选「保持原目录结构」并记住此默认（`POST /file-settings {keepDirectory}`，存 `fileKeepDirectory`）。点「接收」→ `POST /file-offer/accept {offerId, keepDirectory}`；「拒绝」→ `/file-offer/reject`。`acceptPc` 只计算并锁定一个唯一的下载目标（冲突自动加 ` (n)`，防路径穿越），不写业务文件；目标位于 `~/Downloads/<relativeDir?>/<name>`。
3. 手机轮询 `file.offerStatus {offerId}`（或 `file.offers` 的 `pendingOutgoing`）：`state:"accepted"` 时返回 `upload:{rootId:"r_downloads",path,conflictPolicy:"rename"}`；手机随后走 §12.4 的 `workspace.upload`（同一 rootId/path）分块上传。`r_downloads` 是服务端隐藏的 Downloads 根，不出现在 `workspace.list/health.workspaceRoots` 列表，只用于已接收的直传。`state` 可为 `pending|accepted|rejected|expired|cancelled`。手机取消 `file.cancelOffer {offerId}`。

**电脑 → 手机**

1. DSH 设置页「发送文件到手机」面板通过内部 `GET /file-offer/roots`、`GET /file-offer/files?rootId&path` 浏览工作区，选文件 `POST /file-offer/send {rootId,path}`；服务端只接受工作区普通文件（拒绝隐藏 downloads 根/目录/符号链接），创建 `{direction:"to_phone", targetDeviceId, sourceRootId, sourcePath, name,size,relativeDir,state:"pending"}`。
   - **v2.1 电脑端小窗（仅内部桥接，不改变手机侧契约）**：DSH 主界面 `shell.overlay` 悬浮小窗可选择或拖入任意本地文件，经 owner-only `POST /boost-connecter/api/file-offer/upload?name=<name>`（`application/octet-stream`，≤ `maxUploadBytes`）流式写入插件私有 `outbox/`（隐藏根 `r_outbox`），随即生成同样的 `to_phone` offer（`relativeDir:""`，`name` 已清洗，`size` 为实际字节数）；`GET /boost-connecter/api/file-offer/outgoing` 返回最近 PC→手机 offer（`offerId,name,size,state,targetDeviceId,...`）与 `maxUploadBytes` 供小窗显示状态；手机尚未应答时，电脑端可 `POST /file-offer/cancel {offerId}` 撤回为 `cancelled` 并删除暂存字节。手机只看到与工作区文件完全相同的 `incoming` offer。
   - **v2.2 指定设备与传输进度（内部桥接）**：电脑必须先指定要发送到的手机——`/file-offer/upload?name=<name>&deviceId=<设备id>` 与 `/file-offer/send {rootId,path,deviceId}` 中的 `deviceId` 必填（缺失 400 `request/validation_failed`，非当前 active 设备 404 `device/not_found`），offer 的 `targetDeviceId` 即该设备，只有它能在 `file.offers.incoming` 看到；手机端每个 App 实例只访问所选电脑的 hub 地址（显式选择目标电脑）。`/file-offer/outgoing` 对已接受（`accepted`）的 PC→手机 offer 追加 `transfer:{transferred,total,percent,bytesPerSecond,state:"starting"|"active"|"done"}`（由 LAN 内容的实际发送字节统计得出，完成后 `state:"done"`、`percent:100`、`bytesPerSecond:0`）；`receiving:[{offerId,name,fromDeviceName,transferred,total,percent,bytesPerSecond,state}]` 表示手机→电脑已被接收的上传进度（完成后保留约 2 分钟）。这些字段只用于电脑端悬浮窗。
2. 手机全局 `DirectFileHost` 轮询 `POST /remote/rpc/file.offers`（约 1.2s），`incoming` 为发给当前设备的 pending offer；屏顶 `AlertDialog` 显示发送方、文件名、大小，默认保存到手机系统 Downloads，`relativeDir` 非空时可选「保持原目录」复选框（默认取手机设置 `file_keep_directory`，默认关=平铺 Downloads）。点「接收」→ `file.acceptOffer {offerId}`；服务端校验 offer 属于当前设备且仍 pending，创建既有 `workspace.download` ticket，返回 `{offer,download:DownloadTicket}`；手机用既有 DownloadWorker 下载，完成后写入 MediaStore `Downloads`（`RELATIVE_PATH=Download[/relativeDir]`）；API 28 及以下写公共 Downloads 目录（需存储权限）。点「拒绝」→ `file.rejectOffer {offerId}`。
3. 手机接受 PC→手机 offer 时不接受调用方传任意保存路径；`keepDirectory` 仅影响是否保留 `relativeDir`（服务端 `cleanRelativeDir` 过滤 `..`/绝对路径/盘符，仍局限于系统 Downloads）。

**通用**

- 所有 offer RPC 都要求永久 token 并绑定设备；设备撤销时未决 offer 置 `cancelled`。错误：`404 file/offer_not_found`、`409 file/offer_not_pending`、`410 file/offer_expired`；非法字段 400 `request/validation_failed`。
- 接收方窗口为置顶模态询问：电脑用 `shell.overlay`（最顶层 mask + dialog，所有 DSH 页面可见，800ms 轮询）；手机用 app 级 `AlertDialog`（位于 NavHost 之上，任何页面可见）。未决时不得自动接收；过期/取消后提示并关闭。
- 设置页 `fileKeepDirectory`（手机侧）与内部 `/file-settings`（电脑侧）只是每个新 offer 的默认值；每次接收窗口都可临时勾选覆盖。两处默认均为 false → 文件平铺保存到 `Downloads`。

### 12.6 桌面通知与接收窗口置顶（v2.3.0）

- **电脑接收文件置顶 + Toast**：当存在 `direction:"to_pc"` 且 `state:"pending"` 的 offer 时，电脑端恢复并显示 DSH 窗口、切到前台并临时设为置顶（Windows，`src/window-focus.js`），同时以 AppUserModelID `com.deepseek.dsh` 发送原生 Windows Toast（标题「手机想发送文件到电脑」，正文含文件名、大小与「在 DSH 窗口中点击接收或拒绝」）；接收/拒绝/过期/设备撤销后取消置顶。重启时仍 pending 的 offer 同样触发。
- **`notifications.pull`（永久 token）**：params `{afterSeq?:number}` → `result:{items:[{seq,kind,title,body,createdAt,sessionId?}],cursor}`。`kind ∈ {turn, permission, file, question}`；不含 `afterSeq` 的首次调用只返回 `cursor`（不重放旧通知）。每个设备只能拉取发给自己的通知；内存保留 12 小时、最多 200 条；`seq` 全局递增，`cursor` 为服务端当前最大 seq。
- 产生时机：`turn/end` → 取最近一条 `assistant/message` 的文本，用 DSH 默认模型（`llm.stream`，短中文 system prompt）生成一句 ≤60 字摘要作为 `body`（模型不可用时退化为纯文本截取 80 字），`title` 为 `对话已完成 · <会话标题>`（aborted→对话已中断，error→对话出错）；`approval/request` → `kind:permission`，`title:"申请权限"`，`body` 为工具名+原因；`user-questions/request`（被接管）→ `kind:question`，`title:"智能体提问"`，`body` 为首个问题文本；文件 offer（双向）→ `kind:file`。
- 手机端设置项「通知 · 是否通知」（默认开；Android 13+ 开启时申请 `POST_NOTIFICATIONS`）：开启后每 1.2s 对各 hub 调 `notifications.pull`（游标按 hub 持久化；首次 `afterSeq` 省略用于 bootstrap），把新条目发为系统通知（渠道 `boost_notifications`，BigTextStyle，点击打开 App）。关闭后不再拉取/提醒。

## 13. 客户端持久化、断点续传与进程被杀恢复

### 13.1 三个独立持久化域

手机实现 MUST 把“事件续传状态”与“文件续传状态”分开持久化，至少分三个独立域（推荐两个 Room 数据库 + DataStore，或三个表但不得互相读写/共用事务）：

| 域 | 存储（推荐） | 内容 | 谁写 |
|---|---|---|---|
| 事件流 | Room `events.db`：`event_cursors` 表 + 可选 `messages` 缓存 | 每 `(hubId, sessionId)` 的 `epoch`、`lastSeq`、`cursor`（`<epoch>:<seq>`）、`updatedAt`；可选持久化已应用消息用于冷启动 UI | SSE 控制器（前台协程）；不经过 WorkManager |
| 下载 | Room `transfers.db`：`downloads` 表 | 下载 ticket 元数据、`.part` 路径、目标 URI、已写字节检查点、状态、重试计数 | Download Worker / 前台下载器 |
| 上传 | Room `transfers.db`：`uploads` 表 | `clientUploadId`、`transferId`、源 URI、大小/哈希、服务端已确认 offset、状态、重试计数 | Upload Worker |
| 设置/密钥 | DataStore（非敏感）+ Keystore `EncryptedSharedPreferences` | 设备显示偏好；永久 token、配对记录（`hubId`, `hubName`, `hosts`, `deviceId`） | 配对/设置流程 |

- **禁止**把 SSE 游标写进 `uploads/downloads` 行，也禁止把文件 offset 写进 `event_cursors`。下载与上传 worker 不得触碰事件表；SSE 代码不读写传输表。
- 行主键包含 `hubId`（多 hub 时互不干扰）：`(hubId, sessionId)`、`localDownloadId`/`localUploadId`（并带 `hubId`）。永久 token 只以 `hubId` 为键存 Keystore，不写入 Room。
- 所有状态更新用事务/串行化（Room `@Transaction` 或单写协程）；写盘与 DB 更新的顺序：**先落盘/刷盘，再提交 DB 游标；只有 DB 确认后才发下一个依赖该偏移的请求**。DB 中 `bytesCommitted`/`confirmedOffset` 允许落后于磁盘/服务端（崩溃窗口），恢复时以“实际文件长度/服务端 GET status”校正，见下。

### 13.2 下载客户端：字段、算法、状态分流

**`downloads` 行（建议字段，命名可本地化但语义必须覆盖）**：

| 字段 | 说明 |
|---|---|
| `localId` (PK) | 本地 UUID；WorkManager 只带它 |
| `hubId` | 所属 hub |
| `rootId`, `path`, `name` | 要下载的文件 |
| `destUri` | 最终保存位置（用户选择；持有持久 URI 权限或应用私有路径） |
| `partPath` | 临时文件绝对路径，**文件名以 `.part` 结尾**，位于最终目标同一文件系统/目录（保证原子 rename） |
| `transferId?`, `etag?`, `totalBytes?`, `sha256?`, `expiresAt?` | 当前 ticket 元数据；首次申请前可为空 |
| `bytesCommitted` | 已持久确认写入 `.part` 的字节检查点（非唯一真相；恢复时与文件 length 取校正） |
| `state` | `QUEUED` / `ACTIVE` / `RETRY_WAIT` / `COMPLETING` / `COMPLETED` / `PAUSED_AUTH` / `FAILED` / `CANCELLED` |
| `attempt`, `lastErrorCode?`, `createdAt`, `updatedAt` | 重试计数与诊断 |

**算法（Worker 每次启动/被调度时从 Room 读取后执行；对应计划“Worker 内读取状态后自行发起 Range 请求”）**：

1. **申请票据**：若 `transferId` 为空或 `now ≥ expiresAt`（或收到 410），调 `POST /remote/rpc/workspace.download {rootId, path}`。先把 ticket（`transferId, etag, totalBytes, sha256, expiresAt, name`）存入 Room 再把 `state=ACTIVE`，**然后**才发 content GET。Ticket 过期重申请后：若新 `etag` 与 `size` 都与旧的一致且 `.part` 仍在 → 可继续用新 ticket 从现有长度 Range 续传；若任一不同 → 把 `.part` 截断为 0、`bytesCommitted=0`、更新 ticket，从 0 重下。若用户重试而本地已有同 `localId` 的 `.part`，一律按此规则对齐，不盲信旧 DB 的进度。
2. **对账本地长度**：`actual = stat(partPath).size`（不存在视为 0）。
   - `actual > totalBytes` → 本地损坏，截断为 0 并重下（`bytesCommitted=0`）。
   - `actual == totalBytes` → 不再发请求，进入第 4 步最终校验/原子重命名。
   - 否则 `offset = actual`；把 `bytesCommitted=offset` 写回 Room（覆盖可能落后的检查点）。
3. **发起续传请求**：`GET {contentUrl}`，头 `Range: bytes=<offset>-`、`Accept-Encoding: identity` 及通用头；`X-Request-Id` 每次网络尝试新生成（GET 无副作用，响应可重发；不需要按 requestId 去重）。按状态分流：

   | 状态 | 处理 |
   |---|---|
   | `206` | 解析 `Content-Range`：必须是 `bytes <start>-<end>/<total>` 且 `start == offset`、`total == totalBytes`、`end == totalBytes-1`（open-ended 必须给到 EOF）；`Content-Length` 必须等于 `end-start+1`。否则视为协议错误/源已变，重新申请 ticket 并重下。通过后以追加方式把 body 写入 `.part`；每写 ≤1 MiB 或 ≤1 秒把已写字节数写回 Room 检查点（`bytesCommitted`）；流结束若实际长度 == `totalBytes` → 第 4 步；若少于（断流/超时）→ 保留已写字节，记录 `ACTUAL length`，退避后从新 offset 续传（不要回滚已落盘的完整前缀）。 |
   | `200` | **覆盖重下**：先 `truncate(partPath, 0)` 并提交 `bytesCommitted=0`；校验 `Content-Length == totalBytes`（不匹配/缺失即协议错误，停止重试并报错）并写整个 body（同样周期更新检查点）。响应 `ETag` 若存在且不等于 ticket.etag → 视为源变化，重申请 ticket 并按规则对齐。结束后按实际长度进入第 4 步或从实际长度续传。 |
   | `416` | 读 `Content-Range: bytes */<total>`。**仅当 `total == totalBytes` 且 `stat(partPath).size == totalBytes`** 时视为“已完整”→ 第 4 步（这是计划“416 视为已完整”的完整条件）。否则本地内容与声明不一致：截断 `.part` 为 0、`bytesCommitted=0`、丢弃当前 ticket 重新申请，并从 0 重下（计入自动重启次数）。若响应没有 `Content-Range` → 错误，不挂死。 |
   | `3xx` | 不跟随（第 9.1 节）；报错 `request/redirect_not_supported`。 |
   | `401` | `state=PAUSED_AUTH`，停 Worker，按 9.2 清 token/提示重新配对；保留 `.part`（同一设备重新配对后可能继续；ticket 过期则重申请对齐）。 |
   | `403` | 永久错误（根/路径无权限）；`state=FAILED`，显示错误，不自动重试（用户可重选路径后新建任务）。 |
   | `404` | 若 `transfer/not_found`：ticket 丢失/非本设备 → 清空 ticket、重申请并重试一次；若 `workspace/path_not_found`/`root_not_found` → 永久失败。 |
   | `410 transfer/expired` | 重新申请 ticket，按第 1 步对齐 etag/size 后继续（同尺寸同版本可续传，否则从 0）。 |
   | `412 transfer/source_changed` | 清 ticket → 重新 `workspace.download` → 新 ticket 的 etag/size 与旧比较：若 etag 相同且 size 相同 → 保留 `.part` 继续 Range；否则截断 `.part` 并更新 ticket 从 0 重下。单次任务自动重启最多 2 次（随后 `FAILED` 并显示“文件在下载期间发生变化，请重试”）。 |
   | `408`/`429`/`500`/`502`/`503`/`504` 或网络 IO 异常 | 保留 `.part` 与实际进度，`state=RETRY_WAIT`，按 9.2 退避 / WorkManager `Result.retry()`；429/503 遵守 `Retry-After`。 |
   | 其他 ≥400 | 解析错误信封；按不可重试失败处理（`state=FAILED`，UI 显示 `error.code/message`），**不得等待挂死**。 |

4. **最终校验与原子重命名**：此时 `stat(partPath).size == totalBytes`。`fsync` `.part`；若 ticket 提供 `sha256`，流式计算并比较（不匹配 → 删除/截断 `.part`，按一次自动重启重下，再失败 `FAILED` 报 `download/integrity_failed` 并记录；服务端 `sha256` 可省略）；`state=COMPLETING`；用原子 `rename(partPath, finalPath)` 把 `.part` 改名为最终文件（`destUri` 已选择覆盖时，同文件系统原子替换；**目标名在完成前不得出现半文件**）。若最终目标在 SAF/外部提供方无法同卷 rename：先把 `.part` 放在该提供方的同一文档树下并使用其原子重命名/平台等价临时文档机制，完成后才暴露最终名；无法保证时在开始前拒绝该目标，而不是非原子复制。重命名成功后 `state=COMPLETED`（可保留历史行或删临时行），释放 Worker。**绝不允许**把 `.part` 当最终文件展示为完成。
5. **取消**：用户取消 → `call.cancel()`，`state=CANCELLED`，删除 `.part`，`cancelUniqueWork`；不影响服务端 ticket（自然过期）。重启 App 时对所有非终态（`ACTIVE/RETRY_WAIT/COMPLETING/PAUSED_AUTH?`）行重新入队（`PAUSED_AUTH` 等重新配对后由用户/登录广播触发）。`FAILED` 需用户手动重试（重新入队时从当前 `.part` 对账继续）。
6. **并发/唯一性**：每个 `localId` 使用唯一 WorkManager 工作名（如 `boost-download-<localId>`，`ExistingWorkPolicy.KEEP`）；同一行不允许并发两个 Worker（Room 状态 CAS 或进程内 Mutex）。取消发生在写盘期间必须让正在写的流停止并删除 `.part`。

### 13.3 上传客户端：字段、算法、WorkManager

**`uploads` 行（建议字段）**：

| 字段 | 说明 |
|---|---|
| `localId` (PK) | 本地 UUID；WorkManager 只带它 |
| `hubId` | 所属 hub |
| `clientUploadId` | 本次上传尝试的 UUIDv4（服务端幂等键）；过期/取消后重传要换新值 |
| `transferId?` | 服务端返回的 `upl_…`；begin 成功后持久化 |
| `sourceUri` | 本地源文件（SAF/文件 URI，持有可读权限；每次 Worker 重新打开校验） |
| `rootId`, `targetPath`, `size`, `sha256?`, `conflictPolicy` | begin 参数（与 `clientUploadId` 对应不变；改了就是新尝试） |
| `chunkSize`, `maxChunkBytes` | begin 响应协商值 |
| `confirmedOffset` | 服务端最后已确认的字节数（上块 200 的 `result.offset`）；**发下一块前必须已写入 Room** |
| `state` | `NEW` / `ACTIVE` / `RETRY_WAIT` / `COMPLETING` / `COMPLETED` / `PAUSED_AUTH` / `FAILED` / `CANCELLED` |
| `attempt`, `lastErrorCode?`, `createdAt`, `updatedAt` | 诊断/退避 |

**算法**：

1. **开始/恢复**：Worker 读行。若 `state=NEW` 或 `transferId` 为空：调 `POST /remote/rpc/workspace.upload`（params 见 12.4.1），成功后把 `transferId, chunkSize, maxChunkBytes, confirmedOffset=offset, expiresAt` 与 `state=ACTIVE` 持久化。若已有 `transferId`：可先 `GET /remote/uploads/{transferId}` 取权威状态（进程被杀后每次 Worker 启动都 SHOULD 先做），处理：
   - 200：`confirmedOffset = result.offset`（以服务端为准，可能比本地旧值大或小）；若 `state=completed` → 更新完成信息；若 `expired`/404 → 换新 `clientUploadId`（持久化）并重新 begin（从 0 开始）；若 `received` → 转第 3 步直接 complete。
   - 410 → 换新 `clientUploadId` 重新 begin；404 → 视为会话丢失，重新 begin（同一 `clientUploadId` 若服务端记录仍在会幂等返回；若返回 409 state_conflict 则换新 ID）。
2. **发送分块（循环）**：只要 `confirmedOffset < size`：
   - 打开 `sourceUri`（每次 Worker 启动校验长度==`size`；若源文件被改大小/不可读 → `FAILED` 提示重新选择；不中途静默发送错位字节）。从偏移 `confirmedOffset` 读取至多 `n = min(chunkSize, size - confirmedOffset)` 字节到缓冲区（或直接流式 RequestBody 固定长度）；建议再计算本块 `SHA-256` 放 `X-Boost-Chunk-Sha256`。
   - `PUT /remote/uploads/{transferId}`：`Content-Range: bytes <confirmedOffset>-<confirmedOffset+n-1>/<size>`、`Content-Length: n`、`Content-Type: application/octet-stream`、`Accept-Encoding: identity`、全新 `X-Request-Id`（该块逻辑请求的重试复用同一 ID）。**不要**使用本地 `bytes` 或猜测的 offset；只用 Room 里已确认的 `confirmedOffset`。
   - 处理响应：
     - `200`：校验 `result.offset == confirmedOffset + n` 且 `transferId` 一致；**先把 `confirmedOffset = result.offset`（以及 `state=received` 若 `allBytesReceived=true`）事务写回 Room**，然后才允许下一轮/下一块。若 `allBytesReceived` → 跳出循环转第 3 步。
     - `409 transfer/offset_mismatch`：不推进；调用 `GET /remote/uploads/{transferId}` 读取权威 `offset`/`state` 并写回 Room；若 `state=received/completed` → 第 3 步/完成；否则从服务端 offset 继续。若连续多次 offset_mismatch（如 >3）显示协议错误并退避，避免死循环。**不得**把 mismatch 当作成功。
     - `409 transfer/checksum_mismatch`：服务端未推进 offset；重新读取同一段字节并重算本块哈希重试一次；仍失败 → `FAILED`（保留会话可取消）。
     - `410 transfer/expired`：服务端已丢弃 `.part`；换新 `clientUploadId`（新 UUID 写回 Room）、`transferId=null`、`confirmedOffset=0`、`state=NEW`，本轮返回 retry 重新 begin 从 0 上传（若剩余重试次数允许）。
     - `401`：`PAUSED_AUTH`，停 Worker，清 token/提示重新配对（保留行；重新配对后同 `clientUploadId` 会话若仍在 TTL 内可续传）。
     - `429/5xx/408/网络错误`：`RETRY_WAIT`，保留 `confirmedOffset`，按退避 / `Result.retry()` 重试同一块（可复用同一 `X-Request-Id`；由于服务端按请求 ID 缓存，响应丢失后重试可直接得首次成功结果；若缓存丢失则由 offset_mismatch 路径校准）。
     - `404`：会话丢失/非本设备 → 若为本设备记录过期清理则重新 begin（新 transfer 或同 clientUploadId 视服务端返回）；其他 4xx → `FAILED`（解析错误信封）。
3. **完成落盘**：当 `confirmedOffset == size`（含 `size==0` 的 begin 之后）：`state=COMPLETING`；`POST /remote/uploads/{transferId}/complete` body `{}`，`X-Request-Id` 新生成（complete 幂等，重试可复用）。成功 200 → 写 `finalPath`、`state=COMPLETED`、释放 Worker；`409 transfer/incomplete` → 回到第 2 步（以 `details.offset` 或 GET status 校准后再发）；`409 workspace/already_exists`/`workspace/is_directory` → 显示冲突，`state=FAILED` 或允许用户取消后换策略重新建行上传（不要自动无限重试）；`409 transfer/checksum_mismatch` → 整文件哈希不符：`FAILED`，DELETE 取消会话，提示用户重试；`404/410` → 按会话丢失/过期处理（新建尝试从 0）；`401` → `PAUSED_AUTH`；`408/429/5xx/网络` → 保留 `COMPLETING` 退避重试同一 complete（幂等）。**只有 complete 200 才可把 UI 显示为已上传**（`allBytesReceived` 只是字节齐全，不等于落盘成功）。
4. **取消/失败清理**：用户取消 → cancel HTTP 调用、`DELETE /remote/uploads/{transferId}`（尽力；失败忽略），Room `state=CANCELLED`；`FAILED` 后可提供“取消并清理”按钮。重新上传失败任务应生成新 `clientUploadId`。
5. **WorkManager**：
   - 每个 `localId` 唯一工作名 `boost-upload-<localId>`（下载用 `boost-download-<localId>`），`ExistingWorkPolicy.KEEP`；`Constraints(NetworkType.CONNECTED)`；`inputData` **只放 `localId`**（不要放 offset/transferId/size）。
   - Worker 每次执行都从 Room 重读行（不是从上一次内存状态继续）；transient 错误在持久化最新状态后返回 `Result.retry()`（WorkManager 指数退避，最小约 10s，上限默认）；永久错误返回 `Result.failure()` 并已把行置 `FAILED`；只有终态成功才 `Result.success()`。如用 `CoroutineWorker`，被停止时保存状态后尽快返回；长传输在 Android 14+ 用 `setForeground`（`dataSync` 类型通知）避免 10 分钟限制，确保通知渠道声明。
   - 应用启动/网络恢复回调时，扫描 `downloads/uploads` 中非终态行并重新入队 `ExistingWorkPolicy.KEEP`（WorkManager 自身也会在其进程存活时重试，但主动恢复保证进程被杀/重启后继续）。**WorkManager 不会恢复字节偏移**：不要依赖它的 `inputData`/自动重试来记 offset；offset 永远来自 Room（上传）或 `.part` 文件实际长度 + ticket（下载）。
6. **进程被杀恢复验收**：上传：第 3 块被服务端接受但响应丢失/进程被杀 → 重启后 GET status 得 offset=3×chunk 或发第 3 块得 offset_mismatch + expectedOffset → 校准 Room → 从第 4 块继续；最终 complete 成功且仅一个文件。下载：写到第 3 块一半时被杀 → `.part` 保留实际长度 → Worker 从实际长度发 Range → 206 追加；若服务端认为 416 且长度==size → 最终校验+rename。所有阶段不得重新从 0 开始（除非源变化/协议要求重置）。

### 13.4 SSE 事件游标持久化与恢复

- `event_cursors`：主键 `(hubId, sessionId)`；字段 `epoch`、`lastSeq`、`cursor`（`<epoch>:<seq>`）、`updatedAt`。仅在 durable 事件被应用到本地消息缓存/UI 模型后提交（与消息缓存写入同一 Room 事务）；ephemeral/control 帧不写此表。若本地不缓存消息，则游标仍需持久化以支持重连（重连成功后可由补放填充 UI）。
- 冷启动打开会话：可直接用 Room 的 cursor 发起 SSE 重连（10.8）以补齐离线事件；但 UI 的持久化消息若不可靠，推荐先 `session.history` 最新页重建再以 `headCursor` 连（10.8 首连）。两种路径都不得把本地草稿当权威。
- `resync_required`/seq 断裂：按 10.9 用 `session.history` 最新页重建并**覆盖**该会话的 `epoch/lastSeq/cursor`；旧草稿标记中断，不参与后续拼接。若 `history` 请求失败（网络），保持“连接中断”，退避重试，不无限重放旧流。
- 切换会话/退出登录/解除配对：token 清理不清除 `event_cursors`；重新配对同一 hub（`hubId` 相同）可继续用 cursor（若服务端 epoch 改变会 resync）。不同 hub 的游标互不影响。

---

## 14. 错误码目录与 HTTP 状态

失败响应一律为 3.4 的 JSON 信封（SSE 已开始后的控制帧/断流除外）。客户端只按 `error.code`（以及 `details`）分支；`message` 仅兜底展示。`retryable` 表示“在原因可能瞬态恢复时，原样重试（同 `X-Request-Id`/同 body 或按该码明示的修正）可能成功”，不表示客户端必须自动重试。

### 14.1 通用、认证、配对、控制面

| code | HTTP | retryable | 场合 / 说明 |
|---|---|---|---|
| `request/malformed` | 400 | false | body 不是合法 JSON / 顶层不是对象 / 缺少必填字段类型错（类型错也可归 validation_failed） |
| `request/validation_failed` | 400 | false | 参数取值非法、枚举非法、limit 越界、`pairId`/`deviceId` 等格式错 |
| `request/too_large` | 413 | false | JSON body > maxJsonBodyBytes、消息超长、上传块超 maxChunkBytes |
| `request/unsupported_media_type` | 415 | false | Content-Type 不符（RPC 需 application/json；分块需 application/octet-stream） |
| `request/not_acceptable` | 406 | false | SSE 的 Accept 不含 text/event-stream |
| `request/unknown_method` | 404 | false | `/remote/rpc/<不在白名单>`（认证通过后） |
| `request/method_not_allowed` | 405 | false | 已知路径用了错误的 HTTP 方法；响应带 `Allow` |
| `request/forbidden_origin` | 403 | false | LAN 端点收到 Origin 头（浏览器跨源调用） |
| `request/idempotency_conflict` | 409 | false | 同一幂等键（X-Request-Id / clientMessageId / clientRequestId / clientUploadId）配了不同请求参数 |
| `request/rate_limited` | 429 | true | LAN 普通 RPC 限流；带 `Retry-After` |
| `request/redirect_not_supported` | —（客户端本地） | false | 客户端收到 3xx 不跟随，本地记此错误 |
| `protocol/unsupported_version` | 426 | false | `X-Boost-Protocol` 缺失或不支持；响应头 `X-Boost-Protocol: 1` |
| `auth/missing_token` | 401 | false | 无 Authorization 头 / 非 Bearer |
| `auth/invalid_token` | 401 | false | 永久 token 格式错/不存在/哈希不匹配/已撤销；带 `WWW-Authenticate` |
| `auth/wrong_scope` | 401 | false | 配对票据用于非配对端点，或永久/控制 token 用于配对端点 |
| `control/invalid_token` | 401 | false | 控制面 `X-Boost-Control` 缺失/错误 |
| `control/forbidden` | 403 | false | 控制面 Host/Origin 不在允许集，或来源非回环（防御性） |
| `control/rate_limited` | 429 | true | 控制面操作过频（如创建配对票据过多） |
| `control/not_found` | 404 | false | 控制面资源不存在（未细分时） |
| `control/invalid_state` | 409 | false | 控制面状态冲突（如设备未配对） |
| `control/no_lan_address` | 409 | false | 没有可放进 QR 的 LAN IPv4 地址（未联网/仅回环） |
| `pair/invalid_ticket` | 401 | false | 配对票据缺失/格式错/被篡改/不存在/与 body.pairId 不符 |
| `pair/not_found` | 404 | false | 控制面查不到 pairId |
| `pair/already_claimed` | 409 | false | 配对票据已被另一 deviceId 认领 |
| `pair/already_completed` | 409 | false | pair/request 时票据已 completed |
| `pair/invalid_code` | 401 | false | v1.1 局域网验证码错误、已过期、已使用或 hubId 不匹配 |
| `pair/invalid_state` | 409 | false | 该操作不允许当前配对状态；`confirm` 的 SAS 错也归此码（details.reason） |
| `pair/rejected` | 403 | false | 桌面已拒绝该配对 |
| `pair/expired` | 410 | false | 配对票据/配对过程已过期（服务端重启丢失也按此或 invalid_ticket 处理） |
| `pair/cancelled` | 410 | false | 票据被桌面取消或因设备撤销而取消 |
| `device/not_found` | 404 | false | 控制面按 deviceId 找不到设备记录 |

### 14.2 会话、审批

| code | HTTP | retryable | 场合 / 说明 |
|---|---|---|---|
| `session/not_found` | 404 | false | 会话不存在/对当前插件不可见 |
| `session/busy` | 409 | true | DSH `session/agent-busy` / `session/writer-held`：Agent 忙/写者占用，稍后重试（可带 details.reason） |
| `session/preset_unknown` | 400 | false | `session.create` 的 agentPreset 不存在 |
| `session/epoch_mismatch` | 409 | false | `session.history` 用 `afterSeq` 时 epoch 缺失/不符；details.currentEpoch；须重建而非重试 |
| `session/model_unavailable` | 409 | false | v1.3 选中的模型或思考强度在当前 DSH 不可用 |
| `approval/not_found` | 404 | false | approvalId 从未存在 / 已超出保留期 / 不属于该 sessionId |
| `approval/not_owned` | 403 | false | 审批仍 pending 但归属不是调用设备（details.ownerMode） |
| `approval/already_resolved` | 409 | false | 已终结；details.outcome/resolvedBy；无重试意义 |

### 14.3 工作区与文件传输

| code | HTTP | retryable | 场合 / 说明 |
|---|---|---|---|
| `workspace/root_not_found` | 404 | false | rootId 不存在/未配置 |
| `workspace/invalid_path` | 400 | false | 线路径非法（空段、`.`/`..`、绝对、控制字符、Windows 非法字符等） |
| `workspace/path_not_found` | 404 | false | 根内规范路径不存在 |
| `workspace/path_forbidden` | 403 | false | canonical 校验失败/越出根/特殊文件等 |
| `workspace/symlink_not_allowed` | 403 | false | 对 symlink 执行不允许的写/改名/上传/覆盖 |
| `workspace/not_directory` | 409 | false | 期望目录但目标是文件（list/父目录） |
| `workspace/is_directory` | 409 | false | 期望文件但目标是目录（download/上传目标等） |
| `workspace/already_exists` | 409 | false | rename/上传最终冲突（conflictPolicy=fail） |
| `workspace/not_empty` | 409 | false | delete 目录非空且 recursive=false |
| `workspace/too_large` | 413 | false | size > limits.maxUploadBytes 等 |
| `transfer/not_found` | 404 | false | ticket/上传会话不存在、不属于本设备（统一 404，防枚举） |
| `transfer/expired` | 410 | false | 下载 ticket 或上传会话过期/被清理 |
| `transfer/source_changed` | 412 | false | 下载源文件在 ticket 之后变化（size/etag 不符） |
| `transfer/invalid_range` | 400 | false | 上传 Content-Range 语法非法/与长度不自洽；下载 Range 非法（v1 客户端不会发） |
| `transfer/range_not_satisfiable` | 416 | false | 下载 Range 不可满足；响应带 `Content-Range: bytes */<size>`；客户端按 13.2 处理（不一定报错） |
| `transfer/offset_mismatch` | 409 | false | 上传块 start ≠ 服务端持久 offset；details.expectedOffset/size；客户端须校准后再发 |
| `transfer/size_mismatch` | 409 | false | 上传 Content-Range 的 total ≠ 会话 size |
| `transfer/checksum_mismatch` | 409 | false | 上传块 `X-Boost-Chunk-Sha256` 或 complete 整文件 `sha256` 校验失败；offset 不推进/不落盘 |
| `transfer/incomplete` | 409 | false | complete 时 offset < size；details.offset/size |
| `transfer/state_conflict` | 409 | false | 状态不允许该操作（如对 received 发块、对 completed 再 complete 以外操作、cancel completed、复用已过期 clientUploadId） |

### 14.4 服务端

| code | HTTP | retryable | 场合 / 说明 |
|---|---|---|---|
| `server/internal` | 500 | true | 未预期内部错误（客户端有限重试并展示；不得无限循环） |
| `server/busy` | 503 | true | 服务端暂时繁忙/DSH 未就绪；带 `Retry-After`（若已知） |
| `server/draining` | 503 | true | 即将重启/关闭（SSE 流内用同名 control 帧 `server_draining`）；带 `Retry-After` |
| `server/not_ready` | 503 | true | 插件启动完成前的临时状态（若端口已监听） |
| `server/too_many_streams` | 429 | true | 超过每设备 SSE 并发流上限；带 `Retry-After` |

### 14.5 客户端本地错误码（不上送/非服务端保证）

| code | 说明 |
|---|---|
| `download/integrity_failed` | 本地最终长度/SHA-256 校验失败或重置次数超限 |
| `download/protocol_error` | 响应头/分块字节数/Content-Range 不自洽 |
| `upload/source_changed` | 源文件在制作过程中大小/哈希不再符合（上传最终哈希失败亦归此或服务端 checksum_mismatch） |
| `client/cancelled` | 用户取消 |
| `request/redirect_not_supported` | 收到 3xx 未跟随（见上） |

---

## 15. 限制、超时与默认值汇总

以下默认值同时出现在 `health.limits`；服务端可以配置得不同，客户端 MUST 以 `health` 实际返回为准并合理限制 UI/内存。

| 项目 | 默认 | 约束/备注 |
|---|---|---|
| TCP LAN 端口 | 18396 | 可配置；实际以发现结果为准 |
| TCP 控制面端口 | 28814，仅 127.0.0.1 | 不可配置为 LAN 地址 |
| JSON 请求体 | 1,048,576 字节 | 超限 413 |
| 用户消息 `text` | 65,536 字节 UTF-8 / 65,536 字符 | 必须含非空白；v1 无附件 |
| `session.list` limit | 默认 50，最大 200 | |
| `session.history` limit | 默认 50，最大 200 | beforeSeq/afterSeq 互斥 |
| `workspace.list` limit | 默认 100，最大 500 | |
| durable 事件环形缓冲 | 1024 条/会话，30 分钟 | 可配置；驱逐即 resync |
| `assistant.delta` 节流 | 建议 50–100 ms / 1–4 KiB 合并 | 必须保持顺序与内容 |
| SSE 心跳 | 15000 ms（注释） | 空闲 45000 ms 判死链 |
| SSE 重连退避 | 1s × 2^(n-1)，封顶 30s，jitter 见 9.2 | 成功 ready 后清零 |
| RPC / 上传块 / 下载流 超时 | 30s / 60s / 60s（读）；连接 10s | 见 9.1 |
| 审批 TTL | 120000 ms（允许配置 15000–600000） | 服务端权威；超时 → unavailable |
| 配对 TTL | 180000 ms | 从创建起 |
| 下载 ticket TTL | 7200000 ms（2h） | 不续期；过期重申请对齐 |
| 上传空闲 TTL | 86400000 ms（24h，滑动） | 每次 accepted chunk 延长；过期删除 `.part` |
| 上传大小上限 | 2,147,483,648 字节（2 GiB） | 超出 413 |
| 推荐分块 / 单块上限 | 1,048,576 / 4,194,304 字节 | 以 begin/status 返回为准 |
| 每设备并发 SSE / 活动传输 | 4 / 4 | 超出 429 / 拒绝新会话（实现应限制） |
| 认证失败限流 | 20 次/5 分钟/IP | 之后 429 至少 60s |
| 设备普通 RPC 限流 | 20 req/s，突发 40 | 429 |
| 配对端点限流 | 30 次/分钟/IP | 429 |
| 同一 hub 活跃未终结配对票据 | 最多 3 | 新票据可取消最旧 awaiting_scan |
| 设备列表历史保留 | 全部撤销记录保留（墓碑） | 仅展示公开元数据 |
| 每设备 recentApprovalOutcomes | 20 条 / 10 分钟 | 按会话返回该设备所有 |
| 事件 payload 截断 | tool.call.arguments 64 KiB；tool.result 文本 32 KiB；message 文本 256 KiB（assistant/user 均适用） | 超出置 `truncated`/`argumentsTruncated` |

**SSE 连接被服务端关闭的上限行为**：客户端长时间不读（写缓冲满）或心跳发送失败 → 服务端可关闭该订阅；不影响其他流。客户端处理为普通断流并重连（带 cursor）。服务端不得因为一条慢流阻塞其他会话/其他设备。

---

## 16. 安全基线映射（可验收条款）

计划 `plan.md` 的 8 条安全基线在协议中的落点与 MUST 条款：

| # | 基线 | 协议条款 | 验收（第 17 节用例） |
|---|---|---|---|
| 1 | 绝不暴露 DSH 主端口；插件独立端口是唯一对外入口 | 2.1–2.2：插件只开 18396（LAN）与 28814（回环）；不转发 DSH 主端口/不注册主端口路由；无主机/端口参数；18.5 | SEC-1, SEC-2, SEC-3 |
| 2 | 所有 `/remote/*`（除配对）校验 `Authorization: Bearer <token>` | 更强：**所有** `/remote/*` 都必须带 Bearer；非配对端点只接受永久 token，配对端点只接受配对票据；先认证后路由；无匿名 health（4.2、8.1） | SEC-4, SEC-5, SEC-6 |
| 3 | 配对把临时 token 内置 QR，手机返回设备信息，桌面用户确认后下发永久 token | 第 6 节：QR 含 `dshp1.…` 配对票据；`pair/request` 只登记设备信息；桌面 `confirm`（带设备 ID + SAS）后才签发；`pair/status` 唯一取回永久 token；ack 清零；永久 token 不进 QR/日志/控制面 | SEC-7..SEC-14 |
| 4 | 方法白名单；禁止通用 invoke 透传 | 2.2 路由全表 + 8 节每个方法固定参数/语义；`/remote/rpc/<unknown>` → 404；无 `/invoke`/`/proxy`/`cwd`/任意服务名；不把请求转发给 DSH 主端口或 `typertGateway.invoke` | SEC-15..SEC-18 |
| 5 | 配对管理面只绑 DSH loopback；token 存 Android Keystore 加密的 EncryptedSharedPreferences | 2.1/第 7 节：28814 仅回环 + `controlToken` + Host/Origin 校验 + 无 CORS；4.1：手机永久 token 存 Keystore-backed `EncryptedSharedPreferences`，禁备份，不落日志；服务端只存哈希 | SEC-1, SEC-19..SEC-22 |
| 6 | 文件路径参数 canonical path 校验，拒绝越出工作区根目录 | 12.1 全部 1–8 步：rootId 映射、线路径词法、`path.relative` 包含、realpath 祖先/最终检查、symlink 规则、TOCTOU、特殊文件拒绝、不泄露绝对路径 | SEC-23..SEC-31 |
| 7 | 可查看历史配对设备与已连接设备，一键解除配对并更换新 token | 7.3 `GET /control/devices?includeRevoked=true`（历史墓碑 + connected/lastSeenAt）；`POST .../revoke`、`revoke-all`；4.3 原子撤销并轮换；7.4 桌面 UI 行为 | SEC-32..SEC-36 |
| 8 | token 不少于 100 字符，密码学随机 | 4.1 三类 token：永久 114 字符 / 配对 119 / 控制 102；72 字节 CSPRNG secret；正则与测试向量附录 A.1；常量时间校验 | SEC-37, SEC-38 |

**附加必须条款（来自威胁分析，不是可选项）**

- 审批 fail-closed：手机离线/超时/撤销/服务端关闭都不得自动允许；只有归属设备显式 `allow` 才产生 `allowed-once`（第 11 节）。
- 明文 HTTP 信任边界必须在 README 与配对 UI 明示；不得转发公网/不得宣称加密（2.4）。
- 403/401 不泄露资源存在性或宿主机路径；`transfer/not_found` 对非 owner 统一 404；错误 message 不含 token。
- 日志只记 requestId/tokenId（非 token）/错误码；禁止 Authorization、X-Boost-Control、QR 字符串、pairing token、永久 token、消息正文、审批参数全文、文件内容进日志（调试构建也要脱敏）。
- 服务端对客户端提供的所有字符串做长度/类型/枚举校验；不 `eval` 参数；工具参数不被手机修改。
- 服务端 URL 解析不接受路径穿越到其余路由；`transferId`/`pairId` 严格 `[A-Za-z0-9_-]+` 匹配路由后才查表。

---

## 17. MVP 验收与测试矩阵

### 17.1 MVP 端到端闭环（计划验收路径）

**E2E-01 扫码配对 → 健康检查**

1. 桌面在 DSH 中打开 Boost Connecter 管理页，点击“添加设备”；显示 QR、SAS、倒计时。
2. Android 扫码（ZXing）：校验 QR 字段、`tok` 形状、SAS（本地计算 == 后续服务端返回）；按 `hosts` 顺序调用 `POST /remote/pair/request`（Bearer 配对票据）；界面显示“等待电脑确认”与 SAS。
3. 桌面弹窗显示手机名称/平台/SAS；用户核对一致并点击“确认”；服务端签发永久 token，转 `confirmed`。
4. 手机轮询 `pair/status` 得 `state=confirmed, token`；写入 Keystore-backed EncryptedSharedPreferences；发 `pair/ack`；界面进入“已配对”。
5. 手机调 `health` 得 `hub.deviceId` 与 QR `dev` 一致；设备页显示该设备在线/最近活动。

**通过标准**：以上全部成功；全程 token 不出现在日志/二维码以外的任何地方；未确认前手机拿不到永久 token。

**E2E-02 发现 → 会话列表 → 打开 → 发消息 → 流式回复 → 批准一次工具调用 → 断线自动重连补事件**

1. 已配对手机打开 App：mDNS/UDP 发现（或直连保存的 host）找到 hub；连上后显示在线。
2. `session.list` 展示会话（含已有会话与 `session.create` 新建的会话）；分页/空列表正常；标题/运行/等待状态正确。
3. 新建会话（`session.create`，带 `clientRequestId`）→ 打开 → `session.history` 返回空 events、headSeq=0、state；随后建立 SSE，`ready` 到达。
4. `session.sendMessage` 发送一条普通消息 → 收到 `accepted:true`；SSE 收到 durable `message.user`（`clientMessageId` 匹配）、`turn.started`、若干 `assistant.delta`（`channel:"text"`）；最后收到 durable `assistant.message`，流式气泡被替换为最终内容；`turn.ended reason:"completed"`。手机 UI 不重复显示用户消息。
5. **审批准备**：桌面在会话页把“手机审批”打开并选择该设备（`PUT /control/sessions/{id}/approval-owner {mode:"remote",deviceId}`），返回 remote。
6. 手机发一条会触发需要审批的工具调用的消息（如让 DSH 执行需 `ask` 的 PowerShell 命令）。SSE 收到 `tool.call` 与 ephemeral `approval.requested`（含 `approvalId/expiresAt` 等字段）；桌面不弹原审批框（由插件认领）。手机点“允许” → `POST /remote/rpc/session.approveToolCall {sessionId, approvalId, decision:"allow"}` → 200 `outcome:"allowed-once"`；SSE 收到 `approval.resolved`（allowed-once/device）、工具执行后的 durable `tool.result`、助手后续 `assistant.message`、`turn.ended completed`。
7. **拒绝路径**（可选但应测）：再来一次需要审批的调用，手机点“拒绝” → 200 outcome rejected → `tool.result`（isError）→ 助手继续解释；无工具副作用。
8. **断线重连**：在下一轮流式回复中途关闭手机 Wi‑Fi/杀网络 10 秒后恢复。手机 UI 标记当前流式草稿“连接中断”，自动用存储的 `Last-Event-ID` 重连；服务端在环形缓冲内补放断线期间的 durable 事件（`seq` 连续）；最终 `assistant.message` 替换/确认草稿；`session.history` 可用且一致。消息无重复、无丢失。
9. **不可回放路径**（验收要求明确覆盖）：将环形缓冲调小（如 4 条）或在断线期间产生超过缓冲的事件；重连得到 `resync_required` → 手机显示“连接中断”，调用 `session.history` 最新页重建视图、草稿灰显/在最终消息到达后替换；恢复实时并继续下一轮消息正常。

**通过标准**：步骤 1–9 全部通过，且第 11 节审批语义（手机回答前桌面不弹窗、超时/离线不自动允许）已验证。

### 17.2 安全基线用例（与第 16 节编号对应）

| ID | 用例 | 期望 |
|---|---|---|
| SEC-1 | 从手机/另一台 LAN 主机探测电脑的 DSH 主 Web 端口；检查插件是否代理/暴露该端口 | 主端口在 LAN 不可达（仅 loopback）；插件任何响应/路由都不代理它；插件代码不向主端口转发 |
| SEC-2 | 从另一台 LAN 主机连接 28814；本机 `netstat` 检查监听地址 | LAN 拒绝；监听仅为 127.0.0.1（可选 ::1）；无 0.0.0.0/:: |
| SEC-3 | 解析 mDNS TXT/SRV、UDP announce、QR、`health` | 均只暴露 18396 数据面（QR hosts 无 28814/主端口）；TXT 只有 `deviceId/name/version`，无 token/路径 |
| SEC-4 | 对 2.2 每个 `/remote/*` 路由（含 health、events、transfers、uploads、未知路径）不带 Authorization | 全部 401 `auth/missing_token`（未知路径也是先认证的 401，而非 404） |
| SEC-5 | 用配对票据访问 RPC、SSE、下载、上传 | 401 `auth/wrong_scope` |
| SEC-6 | 用永久 token 调 `/remote/pair/request`；用控制 token 调 LAN 任意路由；用乱码 token 调未知路由 | 401 `auth/wrong_scope` / `auth/invalid_token`（不是 404 或 200） |
| SEC-7 | 解码 QR 文本与所有控制面/发现响应 | QR 含 `tok` 为 `dshp1.…`、无 `dsh1.` 永久 token；无永久 token |
| SEC-8 | 未 confirm 时反复 `pair/status`、看 `GET /control/devices`、看控制面票据详情 | 无任何 `token`/`tokenHash`/secret；设备未激活 |
| SEC-9 | 手机请求后，桌面 `confirm` 用错误 SAS；再用正确 SAS | 错 SAS 409 且不签发；正确后 confirmed 且设备记录 active（仅此一次） |
| SEC-10 | 同一票据用第二个 `deviceId` 发 `pair/request`；同设备重复 request | 前者 409 `pair/already_claimed`；后者幂等 200；不产生第二个 token |
| SEC-11 | 票据过期/桌面拒绝/取消/完成后 `pair/status`、`pair/request::confirm` | 不再返回 token；对应 410/403/409；TTL 由服务端强制（改手机时间无效） |
| SEC-12 | 撤销设备（含持有一条活动 SSE 与挂起审批、活动上传）后立即请求 | 旧 token 下一请求 401；SSE 收到 `revoked` 或被关闭；挂起审批 unavailable；上传/下载 owned 失效；无自动重试循环 |
| SEC-13 | 服务端持久化文件/日志中搜索明文永久 token、控制 token、配对票据 | 只有哈希与公开 `tokenId`；明文永久 token 不持久化（内存缓冲随 ack/TTL 清理）；日志搜索无 token |
| SEC-14 | 抓包/检查 URL 与日志 | token 只在 Authorization 头（或 HTTP 头内）；任何 URL/query/日志无 token；无 CORS 允许头 |
| SEC-15 | 认证后调用 `/remote/rpc/session.deleteAll`、`/remote/rpc/dsh.eval`、`/remote/rpc/events.subscribe`（POST）、`/remote/invoke` | 404 `request/unknown_method` / 404；不执行任何 DSH 操作 |
| SEC-16 | 在合法请求体加 `method:"tools.execute"`、`service:"..."`、`cwd:"C:\\"` 等未知字段 | 被忽略（前向兼容），但不会触发分发/改 cwd；固定方法语义不变 |
| SEC-17 | OPTIONS/GET 到 `/remote/rpc/...`、对 events 发 POST | 405 `request/method_not_allowed`（带 Allow）；无 CORS |
| SEC-18 | 静态审查/模糊测试：是否有 `typertGateway.invoke`、向 `127.0.0.1:<mainPort>` 的 HTTP 转发、`eval`、方法名拼路径 | 不存在；每个 handler 只调用固定 DSH 服务方法 |
| SEC-19 | 控制面各端点缺/错 `X-Boost-Control` | 401 `control/invalid_token` |
| SEC-20 | 控制面带 `Host: evil.example:28814` 或 `Origin: http://evil.example`；发 OPTIONS | 403 `control/forbidden`；OPTIONS 405；响应无 ACAO |
| SEC-21 | 检查 28814 绑定与来源 IP；尝试从 LAN 连接 | 只回环；LAN 连接失败；服务端额外校验 remoteAddress 为 loopback |
| SEC-22 | 检查 Android 应用：`allowBackup=false`、备份排除；`adb`/root 查私有 prefs 原始文件无明文 token；logcat 搜索 token | token 只在 Keystore 加密的 ESP 中，可解密但无明文落盘；无日志泄露;备份不含 |
| SEC-23 | 路径 `../secret`、`a/../b`、`..%2f`、`%2e%2e%2f`、`a\\..\\b`、带 NUL | 400 `workspace/invalid_path`；无向上一级访问；不先规范化接受 |
| SEC-24 | 绝对 `/etc/passwd`、`C:\\Windows\\win.ini`、UNC `\\\\srv\\share`、`C:foo` | 400/403（invalid_path），不访问根外 |
| SEC-25 | 在根同级建 `root-evil/secret` 与根内 `root`；用各后缀/前缀尝试路径 | 403/404；不因字符串前缀把兄弟目录当根内 |
| SEC-26 | 根内 symlink → 根外文件/目录；download/list/rename 该 symlink | 403 path_forbidden 或 list 不列出；绝不读出/改根外；`workspace.list` 不列出 symlink |
| SEC-27 | 根内目录是 symlink 指向根外目录；list/download/upload 经该目录 | 403 path_forbidden / list 路径拒绝；不穿越 |
| SEC-28 | rename 目标为 symlink（指向根外已有文件）；upload overwrite 目标为 symlink；delete 同型 symlink | rename/upload 403 symlink_not_allowed 且目标文件内容不变；delete 只删链接（见 SEC-29） |
| SEC-29 | 删除根内指向根外文件的 symlink | 只删链接本身；根外文件仍存在且内容不变 |
| SEC-30 | Windows：`CON`、`NUL.txt`、段尾点/空格、`foo:stream`、`< > \| ? *` | 400/403；错误 message/details 不含宿主机绝对路径 |
| SEC-31 | `workspace.delete path:""`、`workspace.rename from:""`、rename 到 `to:""`；rename/overwrite 目录 | 全部拒绝（400/409），根与目录不被破坏 |
| SEC-32 | 控制面 `GET /control/devices?includeRevoked=true` | 显示 active + 历史撤销设备及 revokedAt/pairedAt/lastSeenAt/connected；无 token/hash；connected 随 SSE 连接变化 |
| SEC-33 | 撤销设备后检查设备列表、旧 token、SSE、审批归属、上传下载 | 4.3 全部原子生效；设备显示 revokedAt；会话归属回 desktop（新请求）；旧未决审批 unavailable；设备行保留历史 |
| SEC-34 | `revoke-all` 后所有旧 token；重新配对 | 全部 401 `auth/invalid_token`；新配对签发新 tokenId/secret（generation 递增）；旧 token 永不复活 |
| SEC-35 | 桌面“解除并更换 token”：观察新 QR/新 token | 新永久 token 与旧不同（至少 secret 不同；tokenId 新）；旧 token 无效；新 token 需 desktop 再确认 |
| SEC-36 | 对同一设备重复 revoke；重复 `POST /control/devices/{id}/revoke` | 第二次 200 且 revokedAt 不变；不产生新 token |
| SEC-37 | 生成 100+ 次 token：校验正则、长度、唯一 tokenId、secret 分布；检查随机来源 | 永久 114 字符、配对 119、控制 102（均 ≥100）；`tokenId` 不重复；secret 72 随机字节（CSPRNG 源）；非时间/设备信息派生 |
| SEC-38 | 代码审查+存储检查：服务端仅存 SHA-256(token) 且 timingSafeEqual；匹配失败/不存在同路径 | 成立；明文只在内存缓冲、ack/TTL 即清；无 Math.random 生成 token |

### 17.3 协议功能用例

| ID | 用例 | 期望 |
|---|---|---|
| PRT-1 | `health` 成功/未知版本/缺协议头 | 200 结构完整；版本不符 426；`hub.deviceId` 可与本地配对记录比较并拒绝错 hub |
| PRT-2 | `session.list` 多页、归档/子会话、空列表、非法 limit | 只返回顶层普通会话；稳定排序；cursor 正确；非法 limit 400 |
| PRT-3 | `session.create` 重试同 `clientRequestId`；同 ID 不同参数；未知 root/preset | 同 ID 同参返回同一 sessionId（不重复建）；不同参 409；未知 root 404/preset 400 |
| PRT-4 | `sendMessage` 并发/超时重发同 `clientMessageId`；同 ID 改文本；空白文本；超长 | 只提交一条消息且 `message.user.clientMessageId` 回填；不同文本 409 idempotency_conflict；空白 400；超长 413/400 |
| PRT-5 | 正常流式：多个 delta（text/reasoning/多 index）→ `assistant.message`；`assistant.attempt_abandoned`；interrupted 消息 | 气泡按 attempt 累积；最终用 durable 消息替换；abandoned 丢弃草稿；interrupted 正确显示 |
| PRT-6 | 手机 allow / reject / 不响应超时 / 取消轮次 abort / 撤销设备时 pending | 分别 allowed-once(device) / rejected(device) / unavailable(timeout) / cancelled(aborted) / unavailable(revoked)；执行结果与工具副作用一致；无自动允许 |
| PRT-7 | 桌面归属时产生审批；手机审批；remote:D1 时 D2 审批；切换归属时已有 pending | 桌面归属手机无事件且 403；remote 只 D1 收事件/D2 403；切换只影响新请求，在途归属不变 |
| PRT-8 | 手机离线期间发起审批、TTL 内重连；离线超过 TTL 后重连；服务端重启后查 `recentApprovalOutcomes` | 重连 `ready.state.pendingApprovals` 含待办且可决定；超时后为 unavailable 且不可补批；结果丢失时客户端显示未知、不重发 |
| PRT-9 | `session.cancel` 运行中/空闲/审批等待中 | 返回 accepted；`turn.ended aborted`；队列不丢（按 DSH 行为）；审批 cancelled；空闲幂等 |
| PRT-10 | SSE 断线补放：在收到 seq N 后断开，期间产生事件 N+1..N+k（缓冲内），用 Last-Event-ID 重连 | `ready` 后按序补发 N+1..head；无重复无缺失；之后 live 连续；cursor 只随带 id 帧前进 |
| PRT-11 | 缓冲逐出（调小 ringSize/等 TTL）：cursor 早于最早保留 | 收到 `resync_required reason=cursor_evicted`；客户端按 10.9 调 history 重建草稿/视图；最终消息以历史为准显示；恢复实时 |
| PRT-12 | 断线后改游标为非法/旧 epoch/超前 seq；客户端人为制造 seq 跳跃 | 服务端发对应 resync 帧并关流；客户端发现不连续主动 resync；不挂死 |
| PRT-13 | SSE 心跳/无字节 45s/心跳注释；429/503 Retry-After；`server_draining`；`revoked` | 心跳保活；死链判定并退避；尊重 Retry-After；draining 保留游标重连；revoked 清 token 停连 |
| PRT-14 | `session.history` 最新页/`beforeSeq` 翻页/`afterSeq` 追赶/epoch 缺失或不符/limit 边界 | 各自正确排序、hasMore flags；epoch mismatch 409 currentEpoch；事件与 live/replay 字节等价；不唤醒冷会话 |
| PRT-15 | 下载状态分流：206/200/416(长度==size)/416(长度!=size)/412/410/404/401/500/3xx | 206 追加；200 截断重写；416 仅完整时 finalize 否则重置重下；412/410 重申请按 etag 对齐；401 停清 token；500 退避；3xx 不跟随不挂死 |
| PRT-16 | 下载进行中杀进程/断网：`.part` 部分字节；重启 Worker；`.part` 大于 size；提供 sha256 时损坏 | 从实际长度 Range 续传；不重下已完成字节；超长重置；校验失败重下/失败提示；完成后原子重命名，无半成品目标 |
| PRT-17 | 上传：顺序多块；发送错位（少发/多发/重发已接受块）；并发同 offset；响应丢失重发；最后一块 | 顺序块 offset 递增；错位 409 `offset_mismatch` + expectedOffset 且不写入；GET status 校准后继续；并发仅一个成功；不重复写入 |
| PRT-18 | 上传中途重启服务端（已确认 N 块 + 可能未确认尾字节）；重启手机进程；继续 | offset 持久不丢；`.part` 截断到 committed offset；GET status 得 offset；从该 offset 续传；最终完成哈希正确 |
| PRT-19 | complete 未收满/哈希不符/冲突策略 fail/overwrite/rename/目标目录；成功后目标可见性；取消/过期 | 未满 409 incomplete；哈希不符 409 且不覆盖；fail 409；overwrite 原子替换；rename 返回新 finalPath；完成前目标不可见半内容；cancel/expire 清 `.part` |
| PRT-20 | `workspace.list` 分页/类型/空目录/根列表；`workspace.delete` 幂等/recursive；`workspace.rename` 冲突/覆盖/同路径 | 结构/排序正确；delete 二次 deleted:false；非空目录需 recursive；rename 冲突 409，overwrite 仅文件替换，from==to renamed:false |
| PRT-21 | 通用幂等：同 X-Request-Id 同体重发（响应丢失）、同 ID 不同体、跨进程重启后的 create/send/upload | 首次响应/结果重放；不同体 409；持久幂等键仍生效；不会二次入队/执行 |
| PRT-22 | 发现：mDNS TXT 字段、UDP discover/announce nonce、旧 nonce、错误包 | TXT 仅 3 键，SRV 18396；announce 仅匹配 nonce 且单播回复；无秘密；错误包被忽略不全网刷屏 |
| PRT-23 | 前向兼容：给合法响应/帧加未知字段；服务端加未知 durable/ephemeral 事件类型；未知枚举值 | 不崩溃；durable 未知事件仍推进 cursor；UI 忽略未知 |
| PRT-24 | 失效 token 的持续重试；429 与 Retry-After；`retryable:false` | 401/426 停止自动重试并提示；429 等待；false 不盲目重试；无死循环/挂死 |
| PRT-25 | 大小/限流：超长 JSON、超长消息、超多 SSE 流；上传超限 size；chunk 超 maxChunkBytes | 413/400/429/413/413 与文档一致；不会 OOM/崩溃 |

### 17.4 两侧联调 Definition of Done

- DSH 侧：上述安全用例与功能用例通过；服务端单元测试覆盖 canonical path / token hash / 审批状态机 / 上传 offset 持久化；提供 `health`、`session.history` 与 SSE 帧的可复现集成测试（真 DSH 0.3.0-rc.5）。
- Android 侧：MockWebServer（或等价）契约测试覆盖 206/200/416/412/410/401/500/3xx 与上传 409 校准；Room 迁移与进程重启模拟测试；安全用例 SEC-22 通过。
- 双端：用同一组 JSON fixture（附录 A）验证字段/枚举/长度；任何字段歧义以本文为准并回写修订号。

---

## 18. DSH 侧实现映射（已核对运行时）

以下为在运行中的 DSH `0.3.0-rc.5`（Desktop profile，安装目录 `…\app.asar\dsh\node_modules\@deepseek-ai`）通过 Host Inspect 与包源码核对到的能力，供插件实现者直接落点。协议层与 DSH 内部类型解耦；DSH 升级时只需维护适配层。

### 18.1 已核对的 Host API

| DSH 能力 | 形态 | 用途 / 协议落点 |
|---|---|---|
| `ctx.sessionController`（服务 `dsh-api-session-controller`） | `list(_request, signal)` 冷读可见会话；`create({workspaceId?, cwd?, sessionId?, agentPreset?})`；`prompt({requestId, sessionId, mode, content, clientTimeZone?}, signal)`；`cancel({sessionId})`；`state({sessionId}, signal)`；`events(...)` / `follow(...)` 流式读日志；`resolveAgent(sessionId)` 等 | `session.list` / `session.create` / `session.sendMessage` / `session.cancel` / `session.history` / `session.history.state` 的数据来源。`prompt` 要求内容至少含非空白文本或附件；原文 content part `{type:"text", text}` 即可满足本协议纯文本消息 |
| 会话持久日志事件 `session/event`（emit，post-commit） | `(session: Session, event: SessionEvent)`；`event.type` 包含 `turn/start`、`turn/end`、`user/message`、`assistant/message`、`assistant/attempt`、`tool/call`、`tool/result` 等；`event.seq` 为 DSH 日志序号 | durable 事件的唯一来源（经规范化后映射，第 18.2 节）。不得把 DSH 原始事件/隐藏事件直接透传给手机 |
| 流式增量 `agent/assistant-stream`（emit，进程内，瞬态） | `{agent, frame}`；frame `start/chunk/end`；chunk 的 `StreamChunk` 有 `text-delta`/`reasoning-delta` 等；`end` 的 committed 结果指向 durable `assistant/message` 或 `assistant/attempt` | ephemeral `assistant.delta` 的来源。**不可回放**；不写环形缓冲。最终结果以持久日志事件/history 为准 |
| 审批 waterfall `approval/request` | `'approval/request'(this: Scoped<Agent>, req: ApprovalRequestEvent, next): Promise<ApprovalOutcome>`；`req` 含 `agent, toolName, callId?, reason?, displayReason?, signal?`；返回闭集 `allowed-once \| rejected \| cancelled \| unavailable` | 第 11 节审批桥。插件注册 answerer；`desktop` 归属调用 `next()`；`remote` 归属认领并返回等待结果 |
| `ctx.approval`（`dsh-user-approval`） | `request(req)` 先应用会话策略再 waterfall；`never` 在 dispatch 前直接 `rejected`；`ask` 交给 answerer；`allowed-once` 是唯一授予 | 解释为什么 `never` 不产生手机审批；超时/失败必须返回 `unavailable`（fail closed） |
| 远程事件转发（`dsh-api-remotes`） | 以普通 listener 把 `approval/request` 转发给 Web 客户端；客户端（`dsh-client-ui-approval`）在用户点击后返回结果；客户端可 `next()` 委派 | 插件 answerer 必须排在此转发 listener 之前（`prepend`），否则手机归属的请求会先被桌面 UI 接走。`desktop` 归属必须 `next()` 让桌面流程照常工作 |
| `ctx.agents` / `agent/status` | 实时 Agent 状态 | `SessionRuntimeView.running/active/waitingForInput` 的刷新依据；`sessionController.state` 的 `pendingInput` 含 `approval/question/other` |
| 附件/工具事件 | `assistant.message.data.message.content` 的块类型含 `text/reasoning/tool-call/...`；`UserMessage.source.rpcId` | 规范化时仅映射本协议规定的块；不要把 `replayState`、系统提示、工具 schema、provider 元数据发给手机 |

核实到的 DSH 行为要点：

- `sessionController.prompt` 通过 `source.rpcId = request.requestId` 记录在用户消息，并用 `hasPromptRequest` 回执集合持久去重。因此把 `clientMessageId` 原样用作 DSH `requestId` 可同时获得 DSH 的持久幂等与 `message.user.clientMessageId` 回填；DSH 的去重对“同 rpcId 不同内容”也会直接返回 accepted，所以插件的 `clientMessageId → 参数哈希` 必须自己先拦截冲突（409）。
- `sessionController.create` 接受的 `cwd` 是宿主机路径；协议禁止手机直接提供 cwd，插件只能从 `rootId` 映射后填入。
- `approval/request` 的 `next()` 之后才走链上的下一个 answerer；认领后必须返回一个 Promise，且不能既返回结果又调用 next。DSH 对 answerer 的抛错/非法返回统一视为 `unavailable`（失败关闭）；插件仍应主动处理超时/abort 以免拖住工具执行。
- DSH `dsh-api-session-controller` 的 `list` 返回 `SessionSummary`（含 `sessionId/running/updatedAt/blank/agentAvailable/projections?` 等，标题投影键为 `title`，值可为 null）；`changed`/`agentAvailable` 等仅为内部细节，按第 8.2 节字段映射，缺标题用 `"新会话"`。
- DSH 的 `session.seq` 与协议 `seq` 不是同一个概念：协议 `seq` 是仅对 7 类暴露事件重编号的连续序号。实现必须维护确定的规范化映射，不能直接透传 DSH 原始序号（原始序号含被过滤事件会造成空洞）。

### 18.2 规范化映射表

| DSH 来源（`session/event` durable） | 协议 durable |
|---|---|
| `turn/start` | `turn.started {turn: event.data.turn}` |
| `turn/end` | `turn.ended {turn, reason: data.reason.kind, abortCause?: data.reason.reason?.kind（仅 aborted）, error?: {message, code}（仅 error）}` |
| `user/message`（`data` 是 `UserMessage`） | `message.user {messageId: message.id, content: mapContent(message.content), clientMessageId?: message.source.kind==="user" ? message.source.rpcId : 缺失}` |
| `assistant/message` | `assistant.message {messageId: message.id, turn, step, content: mapAssistantContent(message.content), interrupted?: data.interrupted===true, usage?: 取 data.usage}` |
| `assistant/attempt` | `assistant.attempt_abandoned {turn, step}` |
| `tool/call` | `tool.call {callId: data.callId, name: data.name, arguments: data.arguments, argumentsTruncated?, turn, step}`（按 10.4 截断） |
| `tool/result` | `tool.result {callId: data.message.toolCallId, turn, step, isError: data.message.isError===true, content: 仅文本块（非文本变占位文本）, truncated?, error?: data.error}` |
| 其他所有类型（`step/*`、`request/*`、`system/message`、`developer/message`、`approval/asked`、`approval/decided`、压缩/标题/seed 等） | 不输出、不占 `seq` |

| DSH 来源（瞬态/运行时） | 协议 ephemeral |
|---|---|
| `agent/assistant-stream` `frame.type=="chunk"` 且 `frame.chunk.type=="text-delta"` | `assistant.delta {attemptId: frame.attemptId, turn, step, channel:"text", index: frame.chunk.index, delta: frame.chunk.text, ts: frame.chunk.time 或 frame.time 可用值, sessionId}` |
| 同上 `reasoning-delta` | `channel:"reasoning"`；其余同 |
| 同上 `start/end` 或其他 chunk（`block-start/block-end/tool-call-delta/usage/finish`） | 不转发；`end` 后客户端靠 durable `assistant.message`/`assistant.attempt_abandoned` 收敛 |
| 插件认领的 `approval/request` | `approval.requested`（仅 owner 设备）；终态时 `approval.resolved`（仅 owner 设备） |
| `agent/status`、`sessionController.state` | 不单独发事件；更新 `SessionRuntimeView`（`ready.state`/`history.state`），实时段可只在快照中体现 |

**规范化实现要求**：规范化函数必须纯确定（同输入同输出），截断与过滤规则写进版本；建议维护 `normalizerVersion` 并在插件升级改变映射时按第 19 节评估是否需要更换 `epoch`。规范化可由 `session/event` 实时追加 + 启动时从 DSH 持久日志回放重建；环形缓冲仅缓存最近 durable 事件。

### 18.3 历史与状态读取

- `session.history` 必须读 DSH 持久会话日志/投影，保持冷读语义（不得为了历史恢复 Agent）；`state.active/running/waitingForInput` 来自 `sessionController.state` 等冷安全投影。历史页按 8.12 组装，不复用 SSE 缓冲作为唯一数据源（缓冲被逐出后仍需能给出最新页）。
- `ready.state` 与 `history.state` 的 `pendingApprovals/recentApprovalOutcomes` 必须按调用设备过滤（第 11.4 节）；`approvalOwner` 默认 `desktop`，重启重置。
- 审批 owner 状态与运行时 pending 表都在插件内存中；`approvalOwner` 变更不需写入 DSH 会话日志；设备撤销/插件重启的清理见第 11.2 节。

### 18.4 审批桥建议写法（供 DSH 侧实现核对）

```js
// 概念示意：实际按插件框架的 apply(ctx) 与生命周期注册/释放。
// prepend 必须在 DSH 的远程客户端转发 answerer 之前运行。
ctx.on('approval/request', async function (req, next) {
  const sessionId = req.agent.id
  const owner = approvalOwners.get(sessionId) ?? { mode: 'desktop' }
  if (owner.mode !== 'remote') return next()          // 桌面流程原样保留
  const device = devices.get(owner.deviceId)
  if (!device || device.revokedAt) return 'unavailable' // fail-closed
  return await bridge.request(owner.deviceId, sessionId, {
    toolName: req.toolName, callId: req.callId, reason: req.reason,
    displayReason: req.displayReason, signal: req.signal,
  }) // resolve 为 allowed-once | rejected | cancelled | unavailable（第 11.2 节）
}, { prepend: true })
```

实际实现必须保证：`bridge.request` 登记 pending 后才发 `approval.requested`；超时/abort/撤销/插件卸载都结算 Promise（返回对应 DSH 闭集值）并从 pending 删除；不调用 `next()`；插件卸载 effect 的 disposer 要把所有 waiter 结算为 `unavailable`。若插件在 DSH 的远程转发 listener 之后才加载，`prepend:true` 仍把本 listener 放到最前；上线前用真实 DSH 跑一次“桌面归属仍由桌面弹窗、手机归属桌面不弹窗”的联调验证（这是本协议唯一需要真机确认的 DSH 内部顺序点）。

### 18.5 传输、存储与桌面 UI 的实现落点

- **双 HTTP server**：用 Node `http.createServer` 分别监听；LAN server 绑定所有 LAN 接口（或显式列出接口地址）；control server 只 `listen(28814, '127.0.0.1')`。不要用 `ctx.webServer.register` 把远程路由挂到 DSH 主端口（那会违反基线 1）；桌面 UI 是 DSH 客户端插件，其页面通过 DSH 宿主认证通道取 controlToken 后调回环控制面。手机端从不接触控制面。
- **mDNS**：bonjour-service（或 multicast-dns）注册 `dsh-remote` `tcp` 服务，port=18396，txt 仅 `{deviceId,name,version}`；UDP 18396 可复用同端口另建 `dgram` socket 监听广播发现。
- **传输存储**：插件数据目录下保存 `devices`（tokenId, hash, metadata, revokedAt）、`uploads` 元数据（每块落盘后提交 offset）、`tickets`（内存即可 + 必要元数据）、上传 `.part` 暂存；不把任何密钥/`.part` 放进工作区列表可见位置；finalize 在目标目录建临时文件后原子 rename（第 12.4.4 节）。
- **Token**：`crypto.randomBytes(72)` base64url、`randomBytes(9/12)` tokenId/pairId；`crypto.createHash('sha256')` + `timingSafeEqual`；配对票据只在内存；控制 token 存 DSH 凭据/插件私有状态，不写日志。
- **控制面 UI**：设备列表/历史、在线、解除/轮换、配对 QR 弹窗与确认（带 SAS 核对）、会话级“手机审批”开关（选择设备 → PUT approval-owner）；实现见 7.3/7.4。
- **错误**：所有 handler 统一捕获并映射到第 14 节 code；不得把 DSH 内部错误对象/堆栈/绝对路径序列化给手机；`message` 可记录服务端日志（仍不得含 token）。
- **并发/生命周期**：SSE 订阅者按设备+会话管理；设备撤销/插件卸载关闭全部流；`server_draining` 尽力发送；关闭时结算审批可用 `unavailable`。

### 18.6 两侧工作边界与建议目录

协议文档（本文件）是唯一接口契约；可以据此拆成两边并行工作：

```
Boost-Connecter/
├─ PROTOCOL.md                         ← 本文件（共同契约，双方只读；变更走第 19 节）
├─ dsh-plugin/                         ← DSH 侧（Node.js；计划中的包名 boost-connecter）
│  ├─ package.json / cordis.patch.yml  ← Host 插件声明、可选 Client UI
│  ├─ src/
│  │  ├─ lan-server.js  control-server.js  auth.js  pairing.js
│  │  ├─ rpc/            {/* 白名单 handlers：health, session.*, workspace.* */}
│  │  ├─ events/         {/* dsh 规范化器、ring buffer、SSE 编码 */}
│  │  ├─ approval-bridge.js
│  │  ├─ transfers/      {/* download tickets, upload sessions, finalize */}
│  │  ├─ paths.js        {/* canonical path 校验（12.1） */}
│  │  ├─ discovery.js    {/* mDNS + UDP */}
│  │  └─ store.js        {/* devices/token hash/uploads 持久化 */}
│  ├─ client/           ← DSH 桌面管理页（QR / 设备列表 / 手机审批开关）
│  └─ test/             ← 契约、安全基线、canonical path、审批、offset 持久化测试
└─ android/                            ← Android 侧（Kotlin + Compose）
   ├─ app/src/main/java/…/protocol/    ← DTO、枚举、错误码、信封
   ├─ …/net/                            ← OkHttp RPC 客户端、SSE 解析/重连、Range/分块传输
   ├─ …/pairing/                        ← ZXing 扫码、SAS、Keystore/ESP 存储
   ├─ …/data/                           ← Room events.db / transfers.db、DataStore
   ├─ …/work/                           ← DownloadWorker、UploadWorker（只带 localId）
   ├─ …/ui/                             ← Compose 会话列表、聊天流式渲染、审批卡片、文件浏览/传输
   └─ app/src/test/…                    ← MockWebServer 契约测试（206/200/416/409/…）
```

目录名/包名可调整，但协议端点的路径、字段与语义不得偏离本文件。

---

## 19. 版本演进

- **协议主版本**：`X-Boost-Protocol: 1`。不兼容变更（删除/重命名字段、改变枚举含义、改变 HTTP 状态/重试语义、改变 SSE 恢复语义、改变认证作用域）必须升主版本（`2`），并在 `health.protocol.version/minSupported` 中声明。服务端可并行支持多主版本端点（如 `/remote/v2/...` 或按 header 分流）；客户端按 426 + `health` 提示升级。v1 不支持任何不兼容变体。
- **向后兼容的新增**（可不升主版本、递增文档次版本）：响应/帧中新增可选字段；新增 durable 事件类型（客户端必须容忍未知类型并按 `id` 推进游标）；新增 ephemeral 帧/控制帧类型（客户端忽略未知控制帧，但需保留未知 durable 游标推进）；新增错误码（客户端把未知 code 当作不可重试错误，展示通用消息/记录）；新增能力在 `health.capabilities` 中标注（如未来 `upload.sha256` 已是 v1 能力），客户端不请求未声明能力。
- **降级/未知枚举**：客户端遇到未知枚举值不得崩溃或把它当 `allowed`；显示“未知”；审批未知结果按“未知，以工具结果为准”。
- **规范化器版本**：若改变 `seq ↔ durable 事件` 的映射、截断规则或过滤集合，必须保证同一会话已有事件可继续重放；不能保证时更换该会话 `epoch` 并通过 `resync_required epoch_mismatch` 强制客户端重新 `session.history`。客户端存 `epoch`，遇变化按 10.9 重建。
- **文档变更流程**：每次协议变更更新本文件头部“文档版本”、在文末新增 Changelog 摘要与影响面（DSH/Android），由双方确认；附录 A 的 fixture/向量必须同步更新并在两侧测试中使用同一份。
- **未纳入 v1**（不得作为隐藏依赖）：WebSocket 事件传输（见附录 B 备注）、TLS/证书固定、多用户/多租户、手机发起任意命令/代码执行/模型切换、文件流式边下边改、多段 Range、附件上传发送给模型、通知推送、远程新增配对（只有桌面可发起/确认）、手机修改审批归属/策略、`session.fork/rename/delete` 等额外会话操作。确有需要按下一主版本评审。

---

## 附录 A：示例与固定测试向量

> 以下 secret/token 均为**公开测试向量**（确定性字节生成），不是真实部署凭据。测试向量用 Node `base64url` 计算；SAS 用 SHA-256 大端首 4 字节取模 1,000,000。

### A.1 Token 格式与 SAS 向量

```
secret  = base64url(bytes 0x00..0x47)               // 72 字节
        = AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8gISIjJCUmJygpKissLS4vMDEyMzQ1Njc4OTo7PD0-P0BBQkNERUZH   // 96 字符
tokenId = base64url(bytes 0x01..0x09) = AQIDBAUGBwgJ                 // 12 字符
pairId  = base64url(bytes 0x11..0x1C) = ERITFBUWFxgZGhsc             // 16 字符

永久 token（114 字符）：
dsh1.AQIDBAUGBwgJ.AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8gISIjJCUmJygpKissLS4vMDEyMzQ1Njc4OTo7PD0-P0BBQkNERUZH

配对票据（119 字符）：
dshp1.ERITFBUWFxgZGhsc.AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8gISIjJCUmJygpKissLS4vMDEyMzQ1Njc4OTo7PD0-P0BBQkNERUZH

控制 token（102 字符）：
dshc1.AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8gISIjJCUmJygpKissLS4vMDEyMzQ1Njc4OTo7PD0-P0BBQkNERUZH

SAS：pairId=ERITFBUWFxgZGhsc、pairingToken=上面的配对票据
  input = UTF8("dsh-boost-pair-v1") + 0x00 + UTF8("ERITFBUWFxgZGhsc") + 0x00 + UTF8(配对票据)
  SHA-256(input) 首 4 字节大端 mod 1000000 = 393671 → sas = "393671"
```

测试断言：永久长度 114、配对 119、控制 102；三正则匹配；SAS 六位左补零。

### A.2 QR 负载示例（紧凑 JSON 一行；此处为便于阅读换行，实际二维码中是单行）

```json
{"v":1,"t":"dsh.pair","dev":"0f3f6e8e-6a0c-4b8c-9d1e-7b2f4a6c8d10","name":"DESKTOP-DEV","id":"ERITFBUWFxgZGhsc","hosts":["192.168.1.23:18396"],"exp":1770000180000,"tok":"dshp1.ERITFBUWFxgZGhsc.AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8gISIjJCUmJygpKissLS4vMDEyMzQ1Njc4OTo7PD0-P0BBQkNERUZH"}
```

手机校验：`tok` 的 pairId 段 = `id`；`tok` 匹配配对正则；`dev` 合法 UUID；`t=="dsh.pair"`；`v==1`；`hosts` 均 `IPv4:port` 且无回环；`exp` 未过（最终以服务端为准）。

### A.3 `pair/request` 请求与响应示例

```http
POST /remote/pair/request HTTP/1.1
Host: 192.168.1.23:18396
Authorization: Bearer dshp1.ERITFBUWFxgZGhsc.AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8gISIjJCUmJygpKissLS4vMDEyMzQ1Njc4OTo7PD0-P0BBQkNERUZH
X-Boost-Protocol: 1
X-Request-Id: 7a1e5f30-2c4b-4eaa-9f0b-1d2c3e4f5a6b
Content-Type: application/json; charset=utf-8

{"pairId":"ERITFBUWFxgZGhsc","device":{"deviceId":"9b2fd1a4-1d2e-4c37-9a55-6f0e8b3a7c11","name":"Pixel 9","platform":"android","model":"Pixel 9","appVersion":"0.1.0","protocolVersion":1}}
```

```json
{ "ok": true, "requestId": "7a1e5f30-2c4b-4eaa-9f0b-1d2c3e4f5a6b",
  "result": { "pairId": "ERITFBUWFxgZGhsc", "state": "pending_confirmation", "expiresAt": 1770000180000, "sas": "393671" } }
```

确认后 `pair/status` 的 `result`（示例）：

```json
{ "pairId": "ERITFBUWFxgZGhsc", "state": "confirmed", "expiresAt": 1770000180000,
  "token": "dsh1.AQIDBAUGBwgJ.AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8gISIjJCUmJygpKissLS4vMDEyMzQ1Njc4OTo7PD0-P0BBQkNERUZH",
  "tokenId": "AQIDBAUGBwgJ",
  "hub": { "deviceId": "0f3f6e8e-6a0c-4b8c-9d1e-7b2f4a6c8d10", "name": "DESKTOP-DEV" },
  "device": { "deviceId": "9b2fd1a4-1d2e-4c37-9a55-6f0e8b3a7c11", "name": "Pixel 9", "platform": "android", "model": "Pixel 9", "appVersion": "0.1.0" } }
```

### A.4 RPC 请求/响应示例（sendMessage）

```http
POST /remote/rpc/session.sendMessage HTTP/1.1
Host: 192.168.1.23:18396
Authorization: Bearer <永久 token>
X-Boost-Protocol: 1
X-Request-Id: 3e6a9b0a-4a90-4f11-8a6c-0c9d1b8f7e22
Content-Type: application/json; charset=utf-8

{"params":{"sessionId":"s_01Jdemo","clientMessageId":"3e6a9b0a-4a90-4f11-8a6c-0c9d1b8f7e22","text":"帮我看看登录失败的日志","mode":"queue"}}
```

```json
{ "ok": true, "requestId": "3e6a9b0a-4a90-4f11-8a6c-0c9d1b8f7e22",
  "result": { "accepted": true, "clientMessageId": "3e6a9b0a-4a90-4f11-8a6c-0c9d1b8f7e22" } }
```

错误示例（审批已终结）：

```json
{ "ok": false, "requestId": "b0d1f0a2-5c3e-4f6a-8b7c-9d0e1f2a3b4c",
  "error": { "code": "approval/already_resolved", "message": "approval already resolved", "retryable": false,
             "details": { "outcome": "unavailable", "resolvedBy": "timeout" } } }
```

### A.5 SSE 会话片段（连接中实时，`epoch = ep_7Qp3s9Kd2LmXa1Vb`）

客户端先从 `session.history` 得到 `headSeq=40, headCursor="ep_7Qp3s9Kd2LmXa1Vb:40"` 并带该 `Last-Event-ID` 连接（本例无待补放，ready 的 `replayFromSeq:null`）：

```text
event: ready
data: {"type":"ready","v":1,"sessionId":"s_01Jdemo","epoch":"ep_7Qp3s9Kd2LmXa1Vb","headSeq":40,"resuming":true,"replayFromSeq":null,"state":{"active":true,"running":true,"waitingForInput":false,"approvalOwner":{"mode":"remote","deviceId":"9b2fd1a4-1d2e-4c37-9a55-6f0e8b3a7c11"},"pendingApprovals":[],"recentApprovalOutcomes":[]}}

event: assistant.delta
data: {"type":"assistant.delta","sessionId":"s_01Jdemo","attemptId":"att_1","turn":2,"step":1,"channel":"text","index":0,"delta":"好的，我来检查。","ts":1770000101000}

event: tool.call
id: ep_7Qp3s9Kd2LmXa1Vb:41
data: {"seq":41,"sessionId":"s_01Jdemo","type":"tool.call","ts":1770000101200,"data":{"callId":"call_abc","name":"pwsh","arguments":"{\"command\":\"Get-Content login.log -Tail 50\"}","turn":2,"step":1}}

event: approval.requested
data: {"type":"approval.requested","sessionId":"s_01Jdemo","approvalId":"apr_9F2xQ7kL1mN0pR3sT5uV7w","toolName":"pwsh","callId":"call_abc","reason":"Run PowerShell command","requestedAt":1770000110000,"expiresAt":1770000230000}

: hb

event: approval.resolved
data: {"type":"approval.resolved","sessionId":"s_01Jdemo","approvalId":"apr_9F2xQ7kL1mN0pR3sT5uV7w","outcome":"allowed-once","resolvedBy":"device","resolvedAt":1770000115000}

event: tool.result
id: ep_7Qp3s9Kd2LmXa1Vb:42
data: {"seq":42,"sessionId":"s_01Jdemo","type":"tool.result","ts":1770000116000,"data":{"callId":"call_abc","turn":2,"step":1,"isError":false,"content":[{"type":"text","text":"2026-12-25 ERROR invalid credentials ..."}]}}

event: assistant.delta
data: {"type":"assistant.delta","sessionId":"s_01Jdemo","attemptId":"att_2","turn":2,"step":2,"channel":"text","index":0,"delta":"日志显示凭证失效，","ts":1770000117000}

event: assistant.message
id: ep_7Qp3s9Kd2LmXa1Vb:43
data: {"seq":43,"sessionId":"s_01Jdemo","type":"assistant.message","ts":1770000118000,"data":{"messageId":"m_asm2","turn":2,"step":2,"content":[{"type":"text","text":"日志显示凭证失效，请更新环境变量后重试。"}]}}

event: turn.ended
id: ep_7Qp3s9Kd2LmXa1Vb:44
data: {"seq":44,"sessionId":"s_01Jdemo","type":"turn.ended","ts":1770000119000,"data":{"turn":2,"reason":"completed"}}
```

（实际顺序由 DSH 日志决定：`turn.started`/`message.user` 等同样按 10.4 发出；上面的 live 示例假设这两条已在历史/早先帧中；`approval` 帧的 `callId` 可能没有。所有 id 帧序号必须连续。）

### A.6 下载 Range 响应片段

请求：`GET /remote/transfers/dl_3vN0kR1s6C2x8QaB2mF7gA/content`，`Range: bytes=1048576-`，`Accept-Encoding: identity`。

```http
HTTP/1.1 206 Partial Content
Content-Type: application/octet-stream
Accept-Ranges: bytes
Content-Range: bytes 1048576-12344/12345
Content-Length: 1769
ETag: "bc1-9fK2zQ..."
X-Boost-Protocol: 1
X-Request-Id: 0e5b...
Cache-Control: no-store

<1769 raw bytes>
```

本地 `.part` 已经有 12345 字节（已完整）但仍发了 `Range: bytes=12345-` 的恢复请求：

```http
HTTP/1.1 416 Range Not Satisfiable
Content-Range: bytes */12345
Content-Type: application/json; charset=utf-8

{"ok":false,"requestId":"…","error":{"code":"transfer/range_not_satisfiable","message":"range not satisfiable","retryable":false,"details":{"size":12345}}}
```

客户端：total==12345 且 `.part` 长度==12345 → 视为已完整 → 校验/原子重命名。若 `.part` 长度是 10000 而收到 `bytes */12345` → 不是完整，按 13.2 截断重置从 0 重下。

### A.7 上传偏移冲突示例

已确认 offset=2097152 后手机发：

```http
PUT /remote/uploads/upl_6Gz1mQ9oT3r8x2VbN4cK0wA
Content-Range: bytes 1048576-2097151/10485760
Content-Length: 1048576
```

（重复发送旧块）→

```http
HTTP/1.1 409 Conflict
Content-Type: application/json; charset=utf-8

{"ok":false,"requestId":"…","error":{"code":"transfer/offset_mismatch","message":"chunk offset does not match confirmed offset","retryable":false,"details":{"expectedOffset":2097152,"size":10485760}}}
```

手机：GET `/remote/uploads/upl_…`（或使用 details.expectedOffset 并校验）→ 写回 Room `confirmedOffset=2097152` → 从 2097152 发下一块。

---

## 附录 B：参考标准与运行时来源

### B.1 外部标准

- HTML Living Standard — Server-sent events（`text/event-stream`、`Last-Event-ID`、事件/注释/重连语义）：<https://html.spec.whatwg.org/multipage/server-sent-events.html>
- RFC 9110 — HTTP Semantics（Range/Content-Range/206/416、Content-Type、状态码语义）：<https://www.rfc-editor.org/rfc/rfc9110>
- RFC 6266 — Use of the Content-Disposition Header Field in HTTP（`filename*` UTF-8 编码引用 RFC 5987）：<https://www.rfc-editor.org/rfc/rfc6266>
- RFC 6750 — The OAuth 2.0 Authorization Framework: Bearer Token Usage（`WWW-Authenticate: Bearer`、Bearer 头语义；本项目不是 OAuth 授权服务器，仅借用 bearer 语法与“不放 query”的安全实践）：<https://www.rfc-editor.org/rfc/rfc6750>
- RFC 9700 — Best Current Practice for OAuth 2.0 Security（高熵不透明 bearer token、不放进 URL、限流与撤销实践）：<https://www.rfc-editor.org/rfc/rfc9700>
- RFC 6762 / RFC 6763 — Multicast DNS / DNS-Based Service Discovery（mDNS/DNS-SD、TXT 记录）：<https://www.rfc-editor.org/rfc/rfc6762>、<https://www.rfc-editor.org/rfc/rfc6763>
- RFC 4648 §5 — Base64url Encoding：<https://www.rfc-editor.org/rfc/rfc4648>
- RFC 2119 / RFC 8174 — 规范用语
- RFC 8259 — JSON
- Android Keystore / Jetpack Security `EncryptedSharedPreferences`（Keystore 托管的加密偏好存储）；Android WorkManager 持久化约束与退避文档。

### B.2 DSH 运行时核对来源（0.3.0-rc.5，只读）

- `@deepseek-ai/dsh-api-session-controller`：`src/index.ts`（`list/create/prompt/cancel/state/events/follow` remote 注册）、`src/commands.ts`（`prompt`、`hasPromptRequest` rpcId 去重）、`src/types.ts`（`SessionPromptRequest/ContentPart/SessionState/SessionSummary/Queue` 等）。
- `@deepseek-ai/dsh-user-approval`：`src/index.ts`（`decide` 的 waterfall、策略 `never` 提前拒绝、结果闭集、异常归 `unavailable`、审计事件）；`README.md`（“一个请求由一个 answerer 认领；缺失/失败 fail closed；`allowed-once` 唯一授予”）。
- `@deepseek-ai/dsh-client-ui-approval`：`src/client/index.ts`（桌面 `ctx.remote.$on('approval/request', …)` 流程）。
- `@deepseek-ai/dsh-api-remotes`：`src/index.ts`、`src/remote-events.ts`（`approval/request` 作为远程 waterfall 转发给 Web 客户端；因此插件 answerer 需 `prepend` 提前）。
- `@deepseek-ai/dsh-api-session-controller` 的类型：`SessionEventMap`（`turn/start`、`turn/end`、`user/message`、`assistant/message`、`assistant/attempt`、`tool/call`、`tool/result` 等）、`AssistantStreamFrame`/`StreamChunk`（`text-delta`/`reasoning-delta` 等）、`SessionWireEvent`。
- `@deepseek-ai/cordis`：`ctx.on(name, listener, { prepend: true })` 支持。
- Host Inspect（运行中）：`Service.listService` 的 `sessionController`、`approval`、`sessionProjections` 等；`Event.listEvents` 的 `session/event`、`agent/assistant-stream`、`approval/request` 精确签名；`Runtime.getVersion = 0.3.0-rc.5`。

### B.3 WebSocket 说明（v1 不实现，非一致性要求）

计划把 WebSocket 列为 SSE 的备选（“SSE 优先或 WebSocket”）。v1 只实现 SSE，手机必须只走 SSE。若未来主版本改用 WebSocket，必须复用本文同一套 durable/ephemeral/control 事件与 `session.history` 语义，并补齐：连接帧带客户端订阅 `{sessionId, resumeFromSeq, epoch}`；每个下行事件带帧序号（与 durable `seq` 对齐）；双向心跳（ping/pong）与 45 秒超时；断线后按 `resumeFromSeq` 重放（逐出同样触发 `resync_required`）；429/撤销/关闭码语义与 SSE 等价。该绑定在本版**不是**可选项或隐含要求。

---

## Changelog

| 版本 | 日期 | 说明 |
|---|---|---|
| 1.0.0 | 2026-12-25 | 首版定稿：双端口、三类 token、配对（QR + SAS + 桌面确认）、13 个白名单 RPC（含新增 `session.history`）、SSE 事件模型（durable/ephemeral/control、Last-Event-ID 重放、resync 历史对账）、会话级审批归属与 fail-closed 状态机、Range 下载与持久 offset 分块上传、Room/WorkManager 恢复、错误码目录与验收矩阵、DSH 0.3.0-rc.5 映射。 |
| 1.1.0 | 2026-12-26 | 连接方式修订：新增三种连接入口（①扫码直接连接；②局域网搜索+mDNS/UDP+6 位验证码 `POST /remote/pair/code`；③手动临时 Token+地址，可公网反代）；`pair/request` 对合法配对票据直接进入 `confirmed` 并签发 token；控制面新增 `pairingToken/hosts/code`；新增验证凭据 `dshv1.<hubId>.<code>` 与 `pair/invalid_code`。旧 `confirm/reject` 仅兼容保留。 |
| 1.2.0 | 2026-12-26 | 历史设备清理：只保留当前成功配对 active 设备，撤销即删除墓碑；手机局域网发起 `POST /remote/pair/initiate`（`dshinit.<hubId>`）→ DSH 全局 `shell.overlay` 直接弹出验证码窗口（owner-only `/boost-connecter/api/pairing-alert`）；手机自解除 `POST /remote/unpair`，DSH/手机任意一方二次确认后另一端自动同步（SSE revoked/401/Home 4s health 校准）；设置页移除历史记录统计。 |
| 1.3.0 | 2026-12-26 | 新增 `session.options` / `session.selectModel`，手机可读取真实 DSH 模型目录、选择模型与思考强度；新增 `session/model_unavailable`；修正 durable 用户消息过滤：仅 `user/message` 且 `source.kind=="user"` 的真实用户输入可下发手机，过滤 runtime-context/skill-catalog/time-context/agent-message/subagent-settled/ptc-mode/retry 等系统或 Agent 注入。 |
| 1.4.0 | 2026-12-26 | `session.list` 新增 `projectId` / `projectLabel`（来自 DSH workspaceRegistry 项目归属；不泄漏真实路径），并严格过滤 `archivedSessionIds` 归档会话；手机会话页按项目分组、显示项目标题与数量，并从聊天页支持左滑返回会话页。 |
| 1.4.1 | 2026-12-26 | `session.list` 额外过滤无任何 durable 事件且标题为 `"新会话"` 的空壳会话；Android 新建会话成功后直接进入该会话（防止重复点“新建会话”产生空白会话）；聊天页首次加载 200 条 durable 事件并支持「加载更早消息」按 `beforeSeq` 分页回补完整历史。 |
| 1.5.0 | 2026-12-26 | 新增 `session.workspaces` 与 `session.create.workspaceId`；手机新建会话必须选择 DSH 工作区，DSH 复用所选工作区空白会话；插件启动自动归档历史空壳“新会话”（仅无任何 durable 事件的标题为“新会话”的顶层会话）；聊天页模型/思考强度入口移到标题栏下方工具栏。 |
| 1.7.0 | 2026-12-26 | 新增 `session.queue` / `session.updateQueue`；`SessionRuntimeView.state.queue` 与 SSE `queue.updated` 实时下发 DSH 队列；Android 聊天页显示排队面板，支持「立即发送」（steer）和「移除」，发送后自动校准队列并隐藏重复的乐观气泡。 |
| 1.8.0 | 2026-12-26 | 桥接 DSH `user-questions/request`（电脑控制应用访问/系统键鼠授权、计划审阅、ask_user）；新增 `question.requested` / `question.resolved` ephemeral 帧、`SessionRuntimeView.pendingQuestions`、`session.answerQuestion`；Android 聊天页显示「权限申请」卡片，支持同意、拒绝、始终允许/拒绝及通用选项问题。 |
| 2.0.0 | 2026-12-26 | 新增双向直传文件 offer：`file.offer` / `file.offers` / `file.offerStatus` / `file.acceptOffer` / `file.rejectOffer` / `file.cancelOffer` 与内部 `/boost-connecter/api/file-offer*`；电脑与手机接收方都必须点「接收」；默认保存到 Downloads，可勾选/设置默认保持原目录；电脑用全局置顶 `shell.overlay`，手机用 app 级 `AlertDialog`；电脑设置页增加「发送文件到手机」工作区文件选择面板。 |
| 2.3.0 | 2026-12-26 | 新增 `notifications.pull`（电脑活动通知：对话结束 AI 摘要、申请权限、文件、智能体提问）；手机设置新增「是否通知」开关与系统通知；电脑接收文件申请时恢复/前台显示并临时置顶 DSH 窗口。 |
| 2.4.0 | 2026-12-26 | `health` 新增可选 `hub.avatar{version,dataUrl}`（电脑 Windows 系统账户头像，读不到则缺省）；Android 首页已配对电脑卡片改为显示系统头像（回退首字母）与实时「已连接/未连接」状态徽标，移除「已配对」标签与「检查连接」按钮；聊天页新增右下角「回到底部并跟随对话」按钮，流式输出自动跟随，用户上滑后暂停跟随。 |
| 2.2.0 | 2026-12-26 | ① 智能体提问手机显示：无 `intent` 的 `ask_user_question` 在存在配对设备时一律路由到手机（无需先开手机审批）；新增 `questions.pending` RPC；定时提问超时后进入 `continued` 并支持 `userQuestions.answer` 迟到回答；`question.continued` ephemeral 帧。② 文件直传必须指定目标设备：`file.offer` 由手机经所选电脑的 hub 发送（App 内显式选择电脑）；电脑→手机的内部 `/file-offer/upload?name&deviceId` 与 `/file-offer/send {rootId,path,deviceId}` 必须带 `deviceId`，缺失 400、非 active 404 `device/not_found`。③ 传输建立后显示速度与百分比：内部 `/file-offer/outgoing` 为已接受的 `to_phone` offer 附 `transfer:{transferred,total,percent,bytesPerSecond,state}`，并新增 `receiving:[...]` 表示手机→电脑的上传进度；Android 接收/发送对话框与工作区传输卡片实时显示百分比、速度与字节数。 |
