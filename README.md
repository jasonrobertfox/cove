# Cove

A private group chat for a few friends. Each person runs one app on their computer. Cove opens in the default browser, keeps an encrypted copy of the conversation locally and connects to the other members.

**Desktop preview · v0.2.0** · [Downloads and checksums](https://github.com/jasonrobertfox/cove/releases/tag/v0.2.0-preview.1) · [Security and limits](SECURITY.md)

| Computer | Download | Open it |
| --- | --- | --- |
| Windows 10 or 11, 64-bit | [Cove for Windows](https://github.com/jasonrobertfox/cove/releases/download/v0.2.0-preview.1/Cove-Windows-x64.exe) | Double-click the downloaded file. |
| Mac, Apple silicon or Intel | [Cove for Mac](https://github.com/jasonrobertfox/cove/releases/download/v0.2.0-preview.1/Cove-Mac.zip) | Unzip, move Cove to Applications and open it. |
| Linux, 64-bit Intel or AMD | [Cove for Linux](https://github.com/jasonrobertfox/cove/releases/download/v0.2.0-preview.1/Cove-Linux-x64.tar.gz) | Extract the archive and run Cove. |

Other processors · [Windows ARM64](https://github.com/jasonrobertfox/cove/releases/download/v0.2.0-preview.1/Cove-Windows-arm64.exe) · [Linux ARM64](https://github.com/jasonrobertfox/cove/releases/download/v0.2.0-preview.1/Cove-Linux-arm64.tar.gz)

Use a current desktop browser. Chrome and Edge are the primary test browsers. The Linux builds target glibc distributions such as Ubuntu 22.04 or newer. Some file managers require selecting **Run** or using `./Cove` from the extracted folder.

These preview builds have no verified publisher signature. Windows may show SmartScreen. macOS may block the app because it is ad hoc signed and unnotarized. Verify the source and the release checksum before deciding to open it. Apple documents its [per-app review process](https://support.apple.com/en-us/102445). Leave system security protections enabled.

## Connect with a friend

1. **Both of you** open Cove. No account, server address, VPN, runtime installation or router configuration is required.
2. **One of you** selects **Create a group**, enters two names, then selects **Invite a friend → Copy invite**. Send that code privately to one friend.
3. **Your friend** pastes it on the first screen, enters a display name and clicks **Join group**.
4. **The creator** clicks **Review request**, checks that the fingerprint matches the one their friend reads over a trusted call, and clicks **Approve**.

Keep both apps open for the first connection. Each code is good for one request and expires after 15 minutes. Send a fresh one to the next person. Reopen the app anytime to reconnect with the same identity. Never share the local browser address.

![Three friends chatting in Cove](assets/conversation.png)

Send text, drag in a GIF or file up to 2 MiB, react, reply in a thread, or use Ctrl/⌘ K to search locally. **Join voice** asks your browser for microphone access. **Settings → Quit Cove** closes the local service. Closing all tabs lets the service wind down after about three minutes.

## What happens when someone goes offline?

An open app pulls missing messages from any available group member. The creator handles invitations and removals. Existing members can talk while the creator is away. A single check means the message is saved on one device. Double checks indicate at least two copies were observed.

If everyone else is away, keep Cove open or reopen it when someone is back. At least two devices must overlap online for a message to leave its original computer. There is no cloud mailbox. A new member can read messages sent after joining. A removed member keeps past copies. Offline members must learn of a removal before their new messages will exclude that device.

## Protect your copy

- This preview has one group per profile, up to 16 devices, 1 GiB of stored packets per profile and a 128 MiB limit on exported backup files. It loads synced history into memory. Use it for small groups and modest archives.
- By default anyone with access to your signed-in computer can open Cove. Choose **Require a passphrase** at setup on a shared computer. There is no account recovery.
- Use **Settings → Export backup** and keep the file and its passphrase separate. The backup includes your identity, group membership and synced history. For a replacement computer, close the original, use **Restore from backup** on the first screen, then reopen Cove. Never run two copies of the same identity. Keep the creator’s backup especially current.
- The browser shows the group locally. Other devices connect through [iroh](https://github.com/n0-computer/iroh) with public discovery and relay fallback. Relayed transfers can be slow. Allow a few minutes for a large attachment. Restricted networks and outages can prevent connections. The app and its protocol have not had an independent security audit. Read [SECURITY.md](SECURITY.md) before sharing sensitive material.

## Building the preview

Release builds embed the web interface and bundled SQLite. A current Rust toolchain and a native C build toolchain are needed only for development. The manual [preview workflow](.github/workflows/preview.yml) pins the release compiler and tests native builds.

```sh
cargo test --locked
cargo build --release --locked
```

The executable is `target/release/cove` or `target/release/cove.exe`. Run it as your normal desktop user. The Windows build uses the MSVC toolchain and Windows SDK. See [developer notes](DEVELOPMENT.md) for repeatable browser, recovery and network tests.

## Rights

Copyright © 2026 Jason Fox. All rights reserved. This repository is public for inspection. No project license is granted. Dependencies retain their respective terms in [browser notices](THIRD-PARTY.txt) and [Rust notices](THIRD-PARTY-RUST.txt).
