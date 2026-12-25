# Boost Connecter — DSH plugin

This directory is the Host/Client bundle implementing the DSH side of [the project protocol](../PROTOCOL.md). It was written for DSH `0.3.0-rc.5` and Node.js 22 or newer.

## Install

Install this directory as a local DSH bundle (Plugins → Add plugin, or the `plugin_manager` tool with this directory). The bundle inserts one Host plugin, `boost-connecter`, and one Client contribution, which adds a **Boost Connecter** page to Settings.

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

## Security boundary

**v1 transport is plain HTTP.** It assumes the LAN and the host are trusted; it does not claim to resist sniffing or ARP/DNS spoofing. Use only a trusted private LAN (preferably an isolated SSID/VLAN). Do not forward 18396 or 28814 on a router and do not use on public Wi-Fi. TCP 18396 is the only LAN-facing port; TCP 28814 binds 127.0.0.1 only and also requires a 102-character random control token and Host/Origin validation. The DSH main port is never exposed or used as a reverse proxy for remote endpoints.

All `/remote/*` endpoints authenticate before routing. Non-pair endpoints accept only permanent device tokens; pair endpoints accept only pairing tickets. State-changing methods are a fixed whitelist; there is no generic invoke, eval or caller-supplied cwd. Workspace paths are checked segment by segment and with canonical real paths; symlinks are not followed for writing/deleting their targets. Uploads are staged inside the plugin data directory and atomically renamed only after checksum/conflict checks.

Logs contain only safe identifiers such as requestId, tokenId or error codes. Tokens, QR payloads, Authorization headers, message bodies and file bytes are never logged.

## Verification

`npm test` runs the pure contract/security tests (tokens and SAS vectors, canonical paths including Windows rules, upload offset persistence and range parsing, control flow against the real localhost HTTP surfaces). `npm run check` syntax-checks the bundle entry points. Live DSH behavior depends on the installed 0.3.0-rc.5 Host APIs `sessionController`, `sessionQuery`, `agent/assistant-stream`, `session/event` and the `approval/request` waterfall.
