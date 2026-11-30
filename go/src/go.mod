module github.com/yovico/cyrano

go 1.25.0

require (
	github.com/andybalholm/brotli v1.2.1
	github.com/bogdanfinn/fhttp v0.6.8
	github.com/bogdanfinn/tls-client v1.15.1
	github.com/bogdanfinn/utls v1.7.7-barnius
	github.com/klauspost/compress v1.18.2
	github.com/refraction-networking/utls v1.8.2
	github.com/tdewolff/parse/v2 v2.8.12
	golang.org/x/net v0.53.0
	golang.org/x/text v0.36.0
	pgregory.net/rapid v1.2.0
)

require (
	github.com/bdandy/go-errors v1.2.2 // indirect
	github.com/bdandy/go-socks4 v1.2.3 // indirect
	github.com/bogdanfinn/quic-go-utls v1.0.9-utls // indirect
	github.com/bogdanfinn/websocket v1.5.5-barnius // indirect
	github.com/pion/dtls/v3 v3.0.7 // indirect
	github.com/pion/logging v0.2.4 // indirect
	github.com/pion/randutil v0.1.0 // indirect
	github.com/pion/stun/v3 v3.0.1 // indirect
	github.com/pion/transport/v3 v3.0.8 // indirect
	github.com/pion/transport/v4 v4.0.1 // indirect
	github.com/pion/turn/v4 v4.1.4 // indirect
	github.com/quic-go/qpack v0.6.0 // indirect
	github.com/tam7t/hpkp v0.0.0-20160821193359-2b70b4024ed5 // indirect
	github.com/wlynxg/anet v0.0.5 // indirect
	golang.org/x/crypto v0.50.0 // indirect
	golang.org/x/sys v0.43.0 // indirect
)

replace github.com/bogdanfinn/quic-go-utls => ../third_party/quic-go-utls

replace github.com/bogdanfinn/utls => ../third_party/utls
