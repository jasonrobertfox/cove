# Development and verification

The build uses Rust 1.100.1, a native C compiler for bundled SQLite and ring, and the standard platform SDK. On Windows select MSVC. On macOS install Xcode command line tools. The application has no Node, Python or Rust runtime requirement. Browser assets are already checked in.

## Local tests

Run the following from the repository root. The example uses a Unix shell. On Windows use `target/release/cove.exe` and the Python launcher for your installation. Node 22.15+ and Python 3.11+ are test tools.

```sh
cargo test --locked
cargo build --release --locked
python3 test/startup.py
npm ci --ignore-scripts
npm test
npx --no-install playwright-core install chromium
node test/desktop.mjs target/release/cove
```

The desktop test launches three isolated processes, drives their local interfaces with Chromium, simulates microphone input, checks a binary attachment byte for byte and migrates a backup into a fourth profile. It uses loopback-only endpoints by default. Set `COVE_BROWSER` to an installed Chrome or Edge executable to skip the Chromium download. Set `COVE_PUBLIC_TEST=1` to exercise public discovery with disposable keys. Add `COVE_RELAY_ONLY=1` to require the relay path. Those two modes contact third-party services.

The manually dispatched preview workflow builds the native targets, checks real launches, runs browser tests on the three main systems and assembles a universal, ad hoc signed Mac app. Its last network test starts separate machines with direct paths disabled, exchanges disposable public records only, and checks encrypted delivery and replication both ways. The test owner preauthorizes its test peer. Browser tests separately cover the interactive invitation and approval flow. The workflow produces artifacts and cannot publish a release.

## Local controls

- `--data-dir PATH` chooses an isolated private profile. Create it with mode 0700 on Unix or let Cove create it. Profiles default to the local application data directory for CoveChat.
- `--headless` skips browser launch and automatic idle shutdown. Treat the `session` file and printed launch link as secrets. Windows GUI builds may have no console. The link rotates at each process start.
- `--local-port N` requires a custom profile and restricts the transport to loopback for tests. Each peer needs a unique port above 1023. Keep that port stable for the test identity.
- `--relay-only` disables direct IP transports and still uses public discovery. It is mutually exclusive with loopback testing.

## Source map

| Area | Files |
| --- | --- |
| Startup, profile lock, browser and loopback access checks | `src/main.rs`, `src/ui.rs` |
| Encrypted QUIC streams, voice datagrams, connection tracking | `src/network.rs` |
| SQLite transactions, private commands and restricted peer commands | `src/store.rs` |
| Signed membership and envelope verification | `src/protocol.rs`, `public/protocol.mjs` |
| Key vault, HPKE and content encryption | `public/crypto.mjs` |
| Replication, local browser API and UI | `public/sync.mjs`, `public/store.mjs`, `public/app.mjs` |
| Microphone, playback and capture worklet | `public/voice.mjs`, `public/audio.js` |

To refresh vendored browser assets after changing npm dependencies, run `npm run assets` and commit the updated notices. To refresh Rust notices, fetch the target dependencies referenced in `scripts/notices.py` using `cargo fetch --locked` and run `python3 scripts/notices.py`. Check unusual license changes manually. The release branch includes the generated notices so ordinary builds need no registry access beyond normal Cargo dependency downloads.
