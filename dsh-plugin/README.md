# Boost Connecter — DSH plugin

This directory is the Host/Client bundle implementing the DSH side of [the project protocol](../PROTOCOL.md). It was written for DSH `0.3.0-rc.5` and Node.js 22 or newer.

## Install

The repository is directly installable as a DSH bundle: install `github:Boost-AI-Team/Boost-Connecter` (Plugins → Add plugin), or install either the repository root or this `dsh-plugin` directory as a local bundle (or use the `plugin_manager` tool with that directory). The root `package.json` declares `dsh.bundle` and forwards its entry points, locales and docs to this directory, so Git installs resolve a valid bundle instead of failing with "declares no bundle". The bundle inserts one Host plugin, `boost-connecter`, and one Client contribution, which adds a **Boost Connecter** page to Settings.

Optional Host config:

```yaml
- id: boost-connecter
  name: boost-connecter
  config:
    lanPort: 18396
    controlPort: 28814
    hubName: DESKTOP-DEV
    workspaceRoots:
      - D:/Boost/Boost-Connecter
    discovery: true
    mdns: true
    udpDiscovery: true
```

`workspaceRoots` are host-side absolute paths. If omitted, the plugin uses DSH's default working directory (or its own process working directory as a last resort). Only the generated `rootId` and basename label are sent to the phone. Data (devices hashed tokens, upload offsets, idempotency records, per-session epochs) lives under the plugin's private data directory; permanent and pairing tokens are never written there in plaintext. The control token is kept in DSH's credentials store when available.

## Management panel

Open **Settings → Boost Connecter**. The page talks to this plugin through an owner-only route on the authenticated DSH Web origin; that route invokes the same control-plane implementation as TCP 28814 without forwarding DSH Remote traffic. It offers Add device with three connection methods (scan QR to connect directly, LAN discovery + 6-digit verification code, or manual temporary token + address), the active paired-device list with online state, revoke / revoke all / revoke-and-rotate, and the per-session approval-owner switch with the required offline warning. There is no separate sidebar-footer button.

When a phone starts a pairing from the LAN, the DSH client globally pops a verification-code window (via the `shell.overlay` slot) without requiring the Settings page to be open. Only currently successful active pairings are kept: revoked history is removed. Unpairing from either DSH (confirmed action) or the phone (`POST /remote/unpair`, after an in-app confirmation dialog) immediately revokes the device and synchronizes the other side through the SSE `revoked` frame / 401 invalid-token response.

## Floating "send file to phone" window

Every DSH main-UI page shows a small floating window in the bottom-right corner (the plugin's `shell.overlay` entry). It can be collapsed to a pill and remembers that choice in `localStorage`. Inside it the user can:

- choose **which paired phone** the file goes to (a device selector at the top; the choice is remembered per browser; no auto-pick when sending);
- click **选择文件** and pick one or more local files (any location, not only workspace roots);
- drag files from the desktop onto the drop area (multi-file drops are queued; dropping a folder is refused with a hint);
- watch **percentage and transfer speed** once the phone accepted: `x% · 1.2 MB/s · 3.0 MB / 8.0 MB` with a progress bar, then "传输完成 · 100%". Transfers received from the phone (accepted phone → PC offers) appear in the same window with the same percentage/speed readout.

Each file is streamed by the browser to the owner-only bridge endpoint `POST /boost-connecter/api/file-offer/upload?name=<name>&deviceId=<deviceId>` (raw `application/octet-stream`, capped by `maxUploadBytes`, default 2 GB). The host writes it into the private `outbox/` directory under the plugin data directory (a hidden root, `r_outbox`) and immediately creates the normal pending PC → phone offer addressed to that device (`targetDeviceId`; missing `deviceId` → 400, revoked/unknown → 404 `device/not_found`). The window shows per-file upload progress and then polls `GET /file-offer/outgoing` (every second while expanded) for live state: waiting for phone / accepted / rejected / expired / cancelled, plus the `transfer` snapshot (`transferred,total,percent,bytesPerSecond,state`) for accepted offers and `receiving` for phone → PC uploads. Failed or expired items can be retried. While a request is still unanswered, the `×` on its row withdraws it via `POST /file-offer/cancel {offerId}` and deletes the staged bytes. The phone side is unchanged: it still shows its own receive confirmation and saves to its Downloads folder on accept. Staged bytes are removed when the offer is rejected, cancelled or expires unanswered; after the phone accepts, the bytes are kept for the download-ticket lifetime (`downloadTicketTtlMs`, default 2 h) and then swept. Unreferenced staging directories from aborted uploads are swept after 6 h. The workspace picker in **Settings → Boost Connecter → 发送文件到手机** also requires choosing the target phone before sending.

## Agent questions on the phone (v2.2)

DSH `user-questions/request` requests without an `intent` (the model's `ask_user_question` tool) are routed to a paired phone whenever at least one active device exists — even if the session's approval owner is still "desktop" (permission/plan-review questions with an `intent` keep the per-session owner rule). Timed `ask_user_question` waits keep the question answerable after their foreground timeout: the bridge rejects the wait with DSH's abort reason, the tool returns its `pending` result, and a later phone answer is delivered through `ctx.userQuestions.answer(agent, callId, …)`. `POST /remote/rpc/questions.pending` (`questions.pending`) lists every still-answerable question for the calling device across sessions, which the Android app polls to show its app-level "智能体提问" dialog on any screen (option chips, optional custom text, multi-question batches, skip). See PROTOCOL.md §11.5.

## Desktop notifications & window raising (v2.3)

- **Incoming file prompts raise the desktop window**: whenever a phone → PC offer is pending, the plugin restores/shows the DSH window, brings it to the foreground (AttachThreadInput + SetForegroundWindow + SwitchToThisWindow) and pins it topmost (`src/window-focus.js`, Windows PowerShell + `user32` P/Invoke best-effort; no-op elsewhere). Accepting/rejecting, expiry or revoking the device releases the topmost state. This also runs for a still-pending offer after a restart.
- **Desktop toast**: a new phone → PC offer also shows a native Windows toast via WinRT `ToastNotificationManager` (AppUserModelID `com.deepseek.dsh`, so it appears as DeepSeek Harness): title "手机想发送文件到电脑", body with the file name/size and a hint to click 接收/拒绝 in the DSH window. Script verified with exit 0; the toast itself depends on Windows notifications being enabled for DeepSeek Harness.
- **Phone notifications**: `Notifier` (`src/notifications.js`) records short items per device — `file` (offers in both directions), `permission` (tool approval requests), `question` (agent questions) and `turn` (a finished DSH turn). A `turn` item's body is a one-sentence summary of the last assistant message produced by the DSH default model (`llm.stream` with a short Chinese system prompt; falls back to a trimmed plain extract if the model is unavailable). Phones pull with `POST /remote/rpc/notifications.pull {afterSeq?}` → `{items:[{seq,kind,title,body,createdAt,sessionId?}], cursor}`; the first call without `afterSeq` returns only the cursor so nothing old is replayed. Items are kept in memory for 12 h (max 200). Android polls while its process is alive when the new Settings → 通知 toggle is on, and posts system notifications.

## Phone home card & conversation follow (v2.4)

- **Computer system avatar**: `health` may include `hub.avatar: {version, dataUrl}` — the current Windows user's account picture, read best-effort by `src/avatar.js` (SID from `whoami /user`, then `HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\AccountPicture\Users\<SID>`, preferring the 192px image; default `Microsoft\User Account Pictures` entries are not treated as a personal avatar). JPEG/PNG/WebP up to 512 KB; cached for 20 s; any failure simply omits the field. Windows only — other platforms and `noAvatar: true` never report one. Android stores the data URL on the paired record and shows it on the home computer card, falling back to the initial-letter avatar. The field is display-only and never used for identity checks.
- **Connected / not connected**: the Android home card now shows a live 「已连接 / 未连接」 chip instead of the old 「已配对」 label and 「检查连接」 button (the 4 s health probe drives it; revoked devices are still removed automatically). 「打开」 and 「解除配对」 stay.
- **Follow tail in chat (Android)**: a bottom-right arrow button appears when newer content is below the viewport. Tapping it scrolls to the true bottom and resumes following — including streaming deltas. The moment the user drags the list upward, following stops; dragging back to the bottom, sending a message, or tapping the button resumes it. Prepending older history never moves the viewport.
- **Stop next to Send (Android 2.4.1)**: the stop button moved from the chat top bar to the composer row, left of the send button, and is rendered only while a turn is running. The Android chat view model now derives `runtime.running` live from durable `turn.started` / `turn.ended` events (with `ready`/`history` snapshots as the baseline), so the button disappears as soon as the turn ends.

## Security boundary

**v1 transport is plain HTTP.** It assumes the LAN and the host are trusted; it does not claim to resist sniffing or ARP/DNS spoofing. Use only a trusted private LAN (preferably an isolated SSID/VLAN). Do not forward 18396 or 28814 on a router and do not use on public Wi-Fi. TCP 18396 is the only LAN-facing port; TCP 28814 binds 127.0.0.1 only and also requires a 102-character random control token and Host/Origin validation. The DSH main port is never exposed or used as a reverse proxy for remote endpoints.

All `/remote/*` endpoints authenticate before routing. Non-pair endpoints accept only permanent device tokens; pair endpoints accept only pairing tickets. State-changing methods are a fixed whitelist; there is no generic invoke, eval or caller-supplied cwd. Workspace paths are checked segment by segment and with canonical real paths; symlinks are not followed for writing/deleting their targets. Uploads are staged inside the plugin data directory and atomically renamed only after checksum/conflict checks.

Logs contain only safe identifiers such as requestId, tokenId or error codes. Tokens, QR payloads, Authorization headers, message bodies and file bytes are never logged.

## Verification

`npm test` runs the pure contract/security tests (tokens and SAS vectors, canonical paths including Windows rules, upload offset persistence and range parsing, direct-offer device targeting, transfer progress snapshots, agent-question routing/continuation, control flow against the real localhost HTTP surfaces). `npm run check` syntax-checks the bundle entry points. Live DSH behavior depends on the installed 0.3.0-rc.5 Host APIs `sessionController`, `sessionQuery`, `agent/assistant-stream`, `session/event` and the `approval/request` waterfall.
