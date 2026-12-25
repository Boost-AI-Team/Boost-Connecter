# Boost Connecter

Boost Connecter makes a DeepSeek Harness Host controllable from an Android client on the **same trusted private LAN**. The DSH Agent loop, model calls, tools and session history stay on the computer.

## What it provides

- A LAN data plane on TCP 18396: ticket pairing with a short verification code, a fixed whitelist of RPC methods, an SSE event stream and resumable workspace downloads/uploads.
- A desktop-only control plane bound to 127.0.0.1:28814, protected by a generated control token, Host/Origin checks and an owner-only DSH bridge used by the management page in Settings.
- A management panel for adding a device (QR + SAS), confirming or rejecting it, viewing current and revoked pairings, revoking one or all devices, revoking and rotating a pairing, and choosing the per-session approval owner.
- File operations constrained to configured workspace roots with canonical-path checks, symlink refusal for writes and per-chunk durable upload offsets.

## Usage

Open **Settings → Boost Connecter**, choose **Add device**, and connect from the phone in one of three ways: scan the QR to connect directly; on the same LAN, discover the computer and enter the six-digit code shown on the page; or copy the temporary token and address into the phone's manual connection form (which also works through a public relay/reverse proxy). Use the Phone approval tab to choose **Phone approval** for a session and a paired device. While that choice is active the desktop approval prompt is bypassed for new requests; if the phone is offline, approval fails after its timeout rather than being granted automatically.

When the phone initiates a LAN connection, DSH directly pops a global verification-code window. The device list keeps only successful active pairings; revoked history is discarded. Unpairing from DSH (with a confirmation dialog) or from the phone (with its own confirmation dialog) revokes the pairing immediately, closes/revokes the phone's session and synchronizes the other side automatically.

## Security and limitations

**v1 is plain HTTP, not TLS.** It assumes the LAN and the computer are trusted. A passive sniffer on the same network can read tokens, messages and files; an active attacker can impersonate either endpoint. Use only a trusted private network (preferably a separate SSID/VLAN). Never forward 18396 or 28814 on a router, never expose either port to the Internet, and do not enable this on public Wi-Fi. Firewall rules should permit 18396 only from private networks and the control plane is reachable only from loopback. The DSH main Web port is never exposed or proxied to the LAN.
