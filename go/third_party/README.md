# Vendored modules

Two upstream modules are kept here, changed, and used through `replace` in
`go/src/go.mod`. Each change is marked `cyrano` in the source; each keeps
its upstream LICENSE. Left out: upstream CI configuration, and quic-go-utls's
docs, examples, fuzzing and integration tests.

## utls (github.com/bogdanfinn/utls v1.7.7-barnius)

- `handshake_client_tls13.go`: a HelloRetryRequest to a resuming hello.
  uTLS refused it ("uTLS does not support reprocessing of PSK key
  triggered by HelloRetryRequest") and the request failed (bat.bing.com,
  after its first connection). Now, as Chrome and crypto/tls do: the
  second hello keeps the ticket, its obfuscated age made again, and the
  binder computed over the retry's transcript — message_hash of the first
  hello, the HelloRetryRequest, the second hello up to its binders (RFC
  8446 §4.1.4, §4.2.11.2); a cipher suite the ticket cannot go with drops
  the extension. Test: `internal/upstream` TestSessionResumptionAfterHelloRetryRequest.

## quic-go-utls (github.com/bogdanfinn/quic-go-utls v1.0.9-utls)

Chrome's QUIC as Chrome sends it (compared with a real Chrome's by
`cmd/qhdump` for the first flight and `cmd/h3dump` for HTTP/3 requests):

- `interface.go`, `config.go`, `internal/handshake/crypto_setup.go`:
  `ClientHelloSpec` — the TLS ClientHello built from a uTLS spec
  (`internal/upstream/h3hello.go`: Chrome's extensions, transport
  parameters, key shares), not by crypto/tls.
- `chaos.go`, `packet_packer.go`, `crypto_stream.go`:
  `ChromeInitialPackets` — QUICHE's chaos protector on the first flight:
  Initial datagrams of 1250 bytes sharing the hello evenly, its CRYPTO
  data cut into several frames, PING frames added, padding scattered, the
  frames shuffled (an ACK first). A hello with ECH but no SNI (Chrome's to
  an IP address) had its SNI cut at -1: fixed.
- `internal/protocol/connection_id.go`: 8-byte connection IDs, as Chrome's
  (quic-go drew 8 to 20).
- `internal/protocol/protocol.go`: a 1500-byte packet buffer (Chrome
  advertises max_udp_payload_size 1472; quic-go's 1452 buffer truncated a
  full-size packet).
- `send_stream.go`, `http3/request_writer.go`, `http3/stream.go`,
  `http3/state_tracking_stream.go`, `http3/client.go`: `WriteAndClose` —
  a bodiless request's FIN goes on the STREAM frame with the last bytes of
  its HEADERS, as Chrome sends it. quic-go closed the stream after the
  header write, and a field section larger than a packet left the FIN to
  an empty frame later; claude.ai's edge answered every such GET with a
  500. The request writer also orders fields by the request's
  `http.HeaderOrderKey`.
- `http3/transport.go`: keeps the header order key for the writer.
- `connection.go`: the hooks above wired in.

Tests: `internal/upstream` TestH3_FirstFlightShape,
TestH3_BodilessRequestFinWithHeaders, TestH3_CookieCrumbs.
