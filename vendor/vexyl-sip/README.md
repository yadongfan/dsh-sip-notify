# Vendored `@vexyl.ai/sip` (patched)

This directory is a local CommonJS copy of [`@vexyl.ai/sip`](https://www.npmjs.com/package/@vexyl.ai/sip) **1.0.4** used by `dsh-sip-notify`. It is not installed from npm and is loaded directly through `createRequire()` from `lib/telephony/sip/client.js`, `lib/telephony/sip/transactions.js` and `lib/telephony/media/codecs.js` (plus the offline SIP test server).

- Upstream license: MIT. The original license text is in [`LICENSE`](LICENSE).
- Local package metadata (not published): `package.json` version `1.0.4-dsh.5`.
- The local changes are deliberately small and marked with `dsh-sip-notify patch` comments where practical.

## Local changes

1. **Outbound-only TLS transport** (`sip.js`, `makeStreamTransport` / `makeTlsTransport`):
   - accepts `tlsClient` options and uses `tls.connect` for outbound connections;
   - when `tlsServer === false`, does not open an inbound TLS listener and does not require a server certificate;
   - destroys reused TLS/TCP streams when the transport is destroyed so plugin reloads do not hold sockets until the stream timeout.
2. **SDES-SRTP offer and hooks** (`stack.js`, `rtp.js`):
   - the stack generates a per-call 16-byte master key and 14-byte salt when `srtp` is enabled, offers `RTP/SAVP` plus `a=crypto:1 AES_CM_128_HMAC_SHA1_80 inline:...`, and exposes the local material as `dialog.srtpLocal`;
   - `RtpSession.sendPayload()` calls an optional `srtpProtector(packet)` before sending and counts the protected packet in byte statistics.
3. **Multi-codec SDP offer** (`stack.js`):
   - `stack.call()` accepts `offerCodecs` (from `lib/telephony/media/codecs.js`: Opus 24 kHz, G.722 16 kHz, PCMU 8 kHz) and builds the `rtpmap`/`fmtp` lines, payload type list, and optional `a=crypto` for them instead of a single PCMU/PCMA codec.
4. **Codec-aware RTP timestamp clock** (`rtp.js`, `sendPayload`):
- the timestamp advances by `codec.rtpFrameSize` when provided, falling back to `frameSize`; G.722 uses 160 samples at its 8 kHz RTP clock while its PCM frame has 320 samples at 16 kHz, and Opus uses 960 samples at its 48 kHz RTP clock.
5. **Inbound codec and SDES-SRTP negotiation** (`dialog.js`, `accept`):
- `accept()` accepts `answerCodec`, `rtpCodec`, `srtp`, `answerProto` and `onBeforeAnswer` options so the 200 OK can answer with the negotiated PCMU/PCMA/Opus payload type (including `rtpmap`/`fmtp`), an `RTP/SAVP(F)` protocol and `a=crypto` line, and install SRTP hooks before sending 200 OK.
6. **Persistent outbound stream lifecycle** (`sip.js` `resolve` / `makeTransport` / `makeStreamTransport`):
   - resolved transport targets carry the original URI `host`, and `sip.create()` accepts `streamIdleTimeoutMs` (`0` disables idle destruction and enables TCP keepalive for outbound streams) and `onTransportClose(info)`;
   - only the current outbound stream's `close` removes its `remotes` entry and invokes `onTransportClose({ protocol, host, address, port })`; stale streams closing after a replacement cannot delete the new map entry or emit a close event for it.
7. **Provisional-safe REFER response handling** (`dialog.js`, `refer`):
   - the transaction send callback also receives provisional responses such as `100 Trying`; `refer()` now ignores responses below 200 and guards settlement so the REFER is not rejected prematurely and only the final response resolves or rejects the promise.

Everything else (SIP message parsing/building, Digest authentication, dialog state, RTP framing, the PCMU/PCMA codecs, DTMF) comes from upstream and is not maintained here.

## Directory layout and cleanup boundary

This directory intentionally keeps the upstream flat file layout as one isolated third-party package: every `.js` file is part of the upstream CommonJS module graph and must stay together for upgrade diffing. All vendored modules are reachable from the plugin's `createRequire()` entry points; `scripts/check-architecture.mjs` fails if an unreachable vendored module is left behind. Project-internal layering (`lib/<分类>/<子类>/<文件>.js`) does not apply inside `vendor/`.

Local cleanup therefore means: remove stale patch/path comments (for example the old `lib/sip/` paths), keep the patch markers accurate, and do not delete upstream capabilities (DTMF, transfer, hold, etc.) unless the surrounding patch and upgrade notes are explicitly updated. `dtmf.js`, `dialog.js` and `sdp.js` are required transitively by `stack.js` / `dialog.js` and are not dead files.

## Upgrading

1. Replace the files from the desired upstream release, keeping the upstream `LICENSE`.
2. Re-apply the seven changes above, or rebase them onto the new upstream code. Keep the `dsh-sip-notify patch` markers accurate.
3. Verify `vendor/vexyl-sip/package.json` metadata and update this file plus [`../../THIRD_PARTY_NOTICES.md`](../../THIRD_PARTY_NOTICES.md) with the new version.
4. Run the complete test suite (`npm run check && npm test`), especially the TLS/SRTP, multi-codec, reply-capture, and two-round conversation tests in `test/notify.test.js`.
