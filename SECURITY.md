# Security and privacy

Cove is a desktop preview for a small group of people who know each other. The application protocol is new and unaudited. Use test data until you are comfortable with the risks. There is no guarantee of permanent storage or uninterrupted access.

## Trust and keys

Each profile has three key pairs. The iroh transport key authenticates a device on the network. Ed25519 authenticates message envelopes and the membership log. X25519 receives per-message content keys. Random credentials come from the OS and the browser’s Web Crypto API.

The creator signs a linked membership history. Every change adds or removes one device. Invitations pin the creator’s signing key and device address and carry 256 random bits. The creator stores an expiring digest. The first valid request binds it to one transport identity. The requester sees a fingerprint covering all three public keys. Compare that fingerprint separately before approval. A stolen invitation can be consumed or substituted. Treat the channel used to deliver the creator’s invitation as trusted.

The creator controls admission and removal, and can sign conflicting histories. Devices check signatures, sequence and the previous signature. A fork is rejected when encountered. There is no global consensus or automatic resolution of forks. The limit is 512 roster entries, including the initial entry. Do not use concurrent copies of a restored identity, especially the creator’s.

## Message protection

- Each post, reply, reaction and attachment uses a fresh 256-bit AES-GCM key with a random 96-bit nonce. Encrypted bodies contain filenames, content and reply targets.
- Each device in the current signed roster gets a separate [RFC 9180](https://www.rfc-editor.org/rfc/rfc9180) HPKE base-mode wrapper for that key using DHKEM(X25519, HKDF-SHA256), HKDF-SHA256 and AES-256-GCM. An Ed25519 signature covers the entire envelope. The browser checks it before decryption and the local service verifies it before storage.
- Devices replicate encrypted packets by signature. This allows further copying when the original author is offline. A newly added device cannot decrypt past messages. An authorized recipient can always save or disclose plaintext.
- The long-lived recipient key can decrypt retained messages addressed to it. There is no message ratchet, forward secrecy for stored messages or post-compromise recovery. Replacing a compromised group with fresh identities is the safest response.
- Removal takes effect for each sender when it receives the update. A stale sender can still include an old recipient. Historical packets remain valid under their original roster. Timestamps come from senders and cannot establish a trusted order or prevent backdating.

## Network and metadata

A Rust process embeds the interface, stores signed packets in SQLite and uses authenticated [iroh](https://github.com/n0-computer/iroh) connections. The browser sends local commands to a random IPv4 loopback port with a fresh, per-launch capability. The API checks host, origin and the capability. The fragment is removed from browser history on load. Voice uses an origin-checked loopback WebSocket with a capability handshake. No interface or management API is exposed on a LAN port. A compromised browser, extension or operating system can access displayed messages.

The iroh N0 preset uses public discovery and relays operated by n0. Direct paths are attempted when possible. Relays carry encrypted traffic. Service operators and observers can learn network addresses, identifiers, timing and traffic volume. Direct connections can reveal IP addresses to peers. Members can see names, public keys, retained membership records, message senders, sizes, recipient lists and times, including metadata about history they cannot decrypt. This design provides no anonymity. Network availability, service rules and traffic limits can change.

Voice sends 16 kHz mono PCM in short QUIC datagrams only to participating devices. Its protection is the authenticated, encrypted transport between devices. A relay does not terminate that encryption. Voice is excluded from the message archive. Participants can record calls. Microphone permissions are managed by your browser and may be requested again when the loopback port changes.

## Local storage and recovery

Cove uses a per-user profile under the operating system’s local application data folder. SQLite holds ciphertext, membership and indexing metadata, invitation digests, the transport secret and an encrypted vault. Automatic unlocking stores a random unlocking secret alongside the vault. Anyone with that profile can read it. An optional passphrase protects the signing and recipient keys with PBKDF2-HMAC-SHA256 (600,000 iterations), a fresh random salt and AES-256-GCM. It leaves the networking secret and metadata available to the service. Use a private OS account, disk encryption and a strong unique passphrase. The passphrase does not defend against active malware or someone modifying the program.

Export creates a separately passphrase-encrypted snapshot of all three private keys, the group history and local packets. Treat the backup as highly sensitive. There is no recovery service. Restore on a new, empty profile with the original closed. An old backup may have stale membership or lack messages. Wait for other peers to sync before changing membership or posting. Losing the creator’s identity makes further membership changes impossible. A backup does not recall copies stored elsewhere.

## Reporting

Avoid posting keys, invite codes, chat history, local launch links or exploitable security details in public issues. Ask the repository owner for a private contact channel if one is needed.
