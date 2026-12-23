# Third-party notices

This project is MIT-licensed (see `LICENSE`). It uses the following third-party
software. License identifiers and version information below are taken from each
package's metadata; the corresponding license texts are distributed with the
packages in `node_modules/` (or in the vendored directory noted below) where
provided. Nothing in this file changes those licenses.

## Vendored code

`vendor/vexyl-sip/` is a modified copy of `@vexyl.ai/sip` 1.0.4 (MIT License,
copyright its contributors; local package metadata version `1.0.4-dsh.4`). The original license text is kept in
`vendor/vexyl-sip/LICENSE`. Local modifications are described in
`vendor/vexyl-sip/README.md` and are marked with `dsh-sip-notify patch`
comments where practical. In summary, the local copy adds:

- outbound-only TLS client support for the SIP transport;
- SDES-SRTP offer generation and an optional RTP packet-protection hook;
- multi-codec SDP offer construction;
- inbound codec and SDES-SRTP negotiation in SDP answers (PCMU/PCMA/Opus);
- RTP timestamp advancement using the negotiated codec's RTP clock.
- configurable outbound stream idle handling / TCP keepalive, plus outbound
  stream-close callbacks with the original target host for registration flow
  tracking.

The vendored code is used for SIP signalling, digest authentication, SDP/RTP
packet handling, and the G.711 PCMU codec.

## Runtime dependencies

| Package | Version | License | Used for |
|---|---|---|---|
| `@deepseek-ai/schemastery` | 3.18.5 | MIT | DSH `Config` schema and volatile config declaration |
| `@deepseek-ai/cosmokit` | 1.8.6 | MIT | Transitive dependency of `schemastery` |
| `@standard-schema/spec` | 1.1.0 | MIT | Transitive dependency of `schemastery` |
| `opusscript` | 0.1.1 | MIT (copyright abalabahaha) | Opus 24 kHz encoding and 8 kHz decoding; embeds libopus 1.4 compiled with Emscripten |
| `rtp-packet` | 0.6.0 | Apache-2.0 | RFC 3711 SRTP packet protection (`SrtpSession`) |
| `cryptographic-primitives` | 0.1.0 | Apache-2.0 | Transitive dependency of `rtp-packet` |
| `flat-ranges` | 2.3.0 | MIT | Transitive dependency of `rtp-packet` |
| `ws` | 8.23.3 | MIT | WebSocket server for the authenticated browser audio bridge (`/api/sip-notify/media`) |

## Dev-only dependencies

These packages are used only for building and testing the client form and are
not loaded by the Host plugin at runtime: `react` 19.3.1, `react-dom` 19.3.1,
`react-test-renderer` 19.3.1, `scheduler` 0.28.0, `react-is` 19.3.1 (all MIT;
the React packages are Copyright Meta Platforms, Inc. and affiliates).

## External tools and services

- **FFmpeg** is invoked at runtime for G.722 encoding/decoding when a system
  `ffmpeg` executable with the `g722` codec is available (path overridable with
  `DSH_SIP_NOTIFY_FFMPEG`). The plugin does not redistribute FFmpeg. Standard
  FFmpeg builds are LGPL-2.1-or-later (some builds include GPL components); the
  license of your installed build applies. If FFmpeg or its G.722 encoder is
  not available, G.722 is omitted from the SDP offer.
- **Xiaomi MiMo TTS** is an optional external service invoked only when the
  user selects `ttsProvider: xiaomi` and supplies their own API key. The plugin
  sends the target speech text (and optional style instruction, voice design
  description, or Base64 voice sample) to `https://api.xiaomimimo.com`; its
  terms and data handling policies apply separately. No Xiaomi code is
  redistributed or bundled.
- **DSH services** (`textToSpeech` when `ttsProvider` is `dsh`,
  `speechToText`, `llm`) and the configured SIP server/PBX are provided by the
  user's environment; their terms and data handling policies apply separately.
