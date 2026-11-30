package upstream

// Chrome's QUIC handshake. The ClientHello and transport parameters a
// Chrome 139 sends in its QUIC Initial, captured with cmd/qhdump (Linux,
// 2026-11-28; QUICHE builds them: net/third_party/quiche). Sent as
// quic-go's own, the handshake was Go's crypto/tls — Go's extensions and
// signature algorithms, no ECH or ALPS, quic-go's flow-control windows —
// and claude.ai's /edge-api answered every request routed by its
// routingHint cookie with a 500 over HTTP/3 while Chrome's passed.
//
// What Chrome sends, and the spec below:
//   - TLS 1.3 only: ciphers 1301 1302 1303, no TLS GREASE, no session
//     ticket, extended master secret, renegotiation info, status request
//     or SCT (the TCP hello's); extensions in a random order each time.
//   - server_name, alpn h3, application_settings (17613, the new code
//     point) h3, key_share X25519MLKEM768 + X25519, a GREASE
//     encrypted_client_hello, supported_versions 1.3, signature_algorithms
//     (9), compress_certificate brotli, supported_groups (4),
//     psk_key_exchange_modes psk_dhe_ke, quic_transport_parameters.
//   - transport parameters in a random order: google_version 1,
//     version_information (1; 1 and a GREASE version), a GREASE parameter,
//     the limits below, initial_source_connection_id empty (Chrome's source
//     connection ID is empty, as quic-go's).
// quic-go's own limits are set to what is advertised (newH3Transport).

import (
	"crypto/rand"
	"math/big"

	tls "github.com/bogdanfinn/utls"
)

// Chrome's QUIC limits (QUICHE's defaults for Chrome), advertised in the
// transport parameters and enforced by quic-go's config.
const (
	chromeQUICStreamWindow     = 6291456  // initial_max_stream_data_*
	chromeQUICConnWindow       = 15728640 // initial_max_data
	chromeQUICMaxStreamsBidi   = 100
	chromeQUICMaxStreamsUni    = 103
	chromeQUICIdleTimeoutMs    = 30000
	chromeQUICMaxUDPPayload    = 1472
	chromeQUICMaxDatagramFrame = 65536
	chromeQUICInitialPacket    = 1250 // each Initial datagram's size
)

func shuffled[T any](xs []T) []T {
	for i := len(xs) - 1; i > 0; i-- {
		j, err := rand.Int(rand.Reader, big.NewInt(int64(i+1)))
		if err != nil {
			continue
		}
		k := int(j.Int64())
		xs[i], xs[k] = xs[k], xs[i]
	}
	return xs
}

// greaseQUICVersion is a reserved version, 0x?a?a?a?a (RFC 9000 §15).
func greaseQUICVersion() uint32 {
	n, err := rand.Int(rand.Reader, big.NewInt(1<<32))
	if err != nil {
		return 0x1a2a3a4a
	}
	return uint32(n.Uint64())&0xf0f0f0f0 | 0x0a0a0a0a
}

func chromeQUICTransportParameters() tls.TransportParameters {
	greaseLen, _ := rand.Int(rand.Reader, big.NewInt(16))
	return shuffled(tls.TransportParameters{
		&tls.FakeQUICTransportParameter{Id: 0x4752, Val: []byte{0, 0, 0, 1}}, // google_version
		tls.InitialMaxStreamsBidi(chromeQUICMaxStreamsBidi),
		tls.MaxDatagramFrameSize(chromeQUICMaxDatagramFrame),
		tls.InitialMaxStreamDataUni(chromeQUICStreamWindow),
		tls.InitialMaxStreamsUni(chromeQUICMaxStreamsUni),
		tls.InitialMaxStreamDataBidiRemote(chromeQUICStreamWindow),
		// The GREASE version made here: uTLS's ORs 0x0a0a0a0a into a random
		// number, which is not of the form 0x?a?a?a?a (RFC 9000 §15).
		&tls.VersionInformation{ChoosenVersion: tls.VERSION_1, AvailableVersions: []uint32{tls.VERSION_1, greaseQUICVersion()}},
		tls.InitialMaxData(chromeQUICConnWindow),
		tls.InitialMaxStreamDataBidiLocal(chromeQUICStreamWindow),
		tls.MaxIdleTimeout(chromeQUICIdleTimeoutMs),
		tls.MaxUDPPayloadSize(chromeQUICMaxUDPPayload),
		&tls.GREASETransportParameter{Length: uint16(greaseLen.Int64()) + 1},
		tls.InitialSourceConnectionID([]byte{}),
	})
}

// chromeQUICHello is a fresh spec for one connection (its order, GREASE
// and key shares are per connection, as Chrome's).
func chromeQUICHello() (*tls.ClientHelloSpec, error) {
	exts := shuffled([]tls.TLSExtension{
		&tls.SNIExtension{},
		&tls.ALPNExtension{AlpnProtocols: []string{"h3"}},
		&tls.ApplicationSettingsExtensionNew{SupportedProtocols: []string{"h3"}},
		&tls.KeyShareExtension{KeyShares: []tls.KeyShare{{Group: tls.X25519MLKEM768}, {Group: tls.X25519}}},
		tls.BoringGREASEECH(),
		&tls.SupportedVersionsExtension{Versions: []uint16{tls.VersionTLS13}},
		&tls.SignatureAlgorithmsExtension{SupportedSignatureAlgorithms: []tls.SignatureScheme{
			tls.ECDSAWithP256AndSHA256, tls.PSSWithSHA256, tls.PKCS1WithSHA256,
			tls.ECDSAWithP384AndSHA384, tls.PSSWithSHA384, tls.PKCS1WithSHA384,
			tls.PSSWithSHA512, tls.PKCS1WithSHA512, tls.PKCS1WithSHA1,
		}},
		&tls.UtlsCompressCertExtension{Algorithms: []tls.CertCompressionAlgo{tls.CertCompressionBrotli}},
		&tls.SupportedCurvesExtension{Curves: []tls.CurveID{tls.X25519MLKEM768, tls.X25519, tls.CurveP256, tls.CurveP384}},
		&tls.PSKKeyExchangeModesExtension{Modes: []uint8{tls.PskModeDHE}},
		&tls.QUICTransportParametersExtension{TransportParameters: chromeQUICTransportParameters()},
	})
	return &tls.ClientHelloSpec{
		TLSVersMin:         tls.VersionTLS13,
		TLSVersMax:         tls.VersionTLS13,
		CipherSuites:       []uint16{tls.TLS_AES_128_GCM_SHA256, tls.TLS_AES_256_GCM_SHA384, tls.TLS_CHACHA20_POLY1305_SHA256},
		CompressionMethods: []uint8{0},
		Extensions:         exts,
	}, nil
}
