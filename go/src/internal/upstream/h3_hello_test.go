package upstream

import (
	"context"
	"io"
	"net"
	"net/http/httptest"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"

	fhttp "github.com/bogdanfinn/fhttp"
	quic "github.com/bogdanfinn/quic-go-utls"
	"github.com/bogdanfinn/quic-go-utls/http3"
	"github.com/bogdanfinn/quic-go-utls/qlog"
	"github.com/bogdanfinn/quic-go-utls/qlogwriter"
	"github.com/bogdanfinn/tls-client/profiles"
	utls "github.com/bogdanfinn/utls"
)

// initialPacket is what a server saw of one client Initial packet that
// carried ClientHello bytes.
type initialPacket struct {
	length, dcidLen, pings int
	dcid                   string
	crypto                 []qlog.CryptoFrame
}

type initials struct {
	mu sync.Mutex
	ps []initialPacket
}

type helloTrace struct{ s *initials }

func (t helloTrace) AddProducer() qlogwriter.Recorder { return helloRecorder(t) }
func (helloTrace) SupportsSchemas(string) bool        { return true }

type helloRecorder struct{ s *initials }

func (r helloRecorder) RecordEvent(e qlogwriter.Event) {
	p, ok := e.(qlog.PacketReceived)
	if !ok || p.Header.PacketType != qlog.PacketTypeInitial {
		return
	}
	ip := initialPacket{length: p.Raw.Length, dcidLen: p.Header.DestConnectionID.Len(), dcid: p.Header.DestConnectionID.String()}
	for _, f := range p.Frames {
		switch fr := f.Frame.(type) {
		case *qlog.CryptoFrame:
			ip.crypto = append(ip.crypto, *fr)
		case *qlog.PingFrame:
			ip.pings++
		}
	}
	if len(ip.crypto) == 0 {
		return // an ACK-only Initial, after the first flight
	}
	r.s.mu.Lock()
	r.s.ps = append(r.s.ps, ip)
	r.s.mu.Unlock()
}
func (helloRecorder) Close() error { return nil }

// The first flight is shaped as Chrome's (QUICHE; compared with a real
// Chrome's by cmd/qhdump): Initial datagrams of 1250 bytes, an 8-byte
// destination connection ID, the ClientHello (with its ML-KEM key share)
// shared among two or more packets, and in each the chaos protector's work —
// its CRYPTO data cut into several frames, PING frames added — while the
// bytes carried are the hello's, whole and once. quic-go sent one 1280-byte
// Initial per 1200 bytes of hello, in one CRYPTO frame, and a connection ID
// of a random length up to 20.
func TestH3_FirstFlightShape(t *testing.T) {
	cert := httptest.NewTLSServer(nil)
	cert.Close()
	c := cert.TLS.Certificates[0]
	udp, err := net.ListenPacket("udp", "127.0.0.1:0")
	if err != nil {
		t.Skipf("udp: %v", err)
	}
	seen := &initials{}
	h3s := &http3.Server{
		TLSConfig: http3.ConfigureTLSConfig(&utls.Config{Certificates: []utls.Certificate{{Certificate: c.Certificate, PrivateKey: c.PrivateKey}}}),
		QUICConfig: &quic.Config{Tracer: func(context.Context, bool, quic.ConnectionID) qlogwriter.Trace {
			return helloTrace{seen}
		}},
		Handler: fhttp.HandlerFunc(func(w fhttp.ResponseWriter, r *fhttp.Request) { io.WriteString(w, "ok") }),
	}
	go h3s.Serve(udp)
	t.Cleanup(func() { h3s.Close(); udp.Close() })

	addr := "localhost:" + strings.Split(udp.LocalAddr().String(), ":")[1]
	const conns = 5
	for i := range conns {
		h := newH3Transport(profiles.Chrome_144, nil, true) // a new connection each time
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		req, _ := fhttp.NewRequestWithContext(ctx, "GET", "https://"+addr+"/", nil)
		r, err := h3RoundTrip(h, req)
		if err != nil {
			cancel()
			t.Fatalf("connection %d: %v", i, err)
		}
		io.Copy(io.Discard, r.Body)
		r.Body.Close()
		cancel()
	}
	time.Sleep(100 * time.Millisecond)

	seen.mu.Lock()
	defer seen.mu.Unlock()
	if len(seen.ps) < 2*conns {
		t.Fatalf("%d hello-carrying Initials for %d connections; want 2 or more each", len(seen.ps), conns)
	}
	byConn := map[string][]qlog.CryptoFrame{}
	for i, p := range seen.ps {
		if p.length != chromeQUICInitialPacket {
			t.Errorf("Initial %d: %d bytes, want %d", i, p.length, chromeQUICInitialPacket)
		}
		if p.dcidLen != 8 {
			t.Errorf("Initial %d: destination connection ID of %d bytes, want 8", i, p.dcidLen)
		}
		if len(p.crypto) < 2 || p.pings < 1 {
			t.Errorf("Initial %d: %d CRYPTO frames, %d PINGs; want the chaos protector's cuts and PINGs", i, len(p.crypto), p.pings)
		}
		byConn[p.dcid] = append(byConn[p.dcid], p.crypto...)
	}
	if len(byConn) != conns {
		t.Fatalf("%d connections seen, want %d", len(byConn), conns)
	}
	// Each connection's CRYPTO frames cover its hello from 0, no gap, no
	// overlap: the hello's bytes, whole and once.
	for id, fs := range byConn {
		sort.Slice(fs, func(i, j int) bool { return fs[i].Offset < fs[j].Offset })
		var next int64
		for _, f := range fs {
			if f.Offset != next {
				t.Errorf("connection %s: CRYPTO frame at %d, want %d", id, f.Offset, next)
				break
			}
			next += f.Length
		}
		if next < 1300 {
			t.Errorf("connection %s: a %d-byte hello; Chrome's, with its ML-KEM share, is larger than one packet", id, next)
		}
	}
}

// Over HTTP/3 Chrome sends each cookie as its own field (RFC 9114 §4.2.1;
// captured with cmd/h3dump), not one Cookie line.
func TestH3_CookieCrumbs(t *testing.T) {
	h := fhttp.Header{"Cookie": {"a=1; b=2;c=3", " d=4 "}, "Accept": {"*/*"}}
	crumbleCookies(h)
	if got := strings.Join(h["Cookie"], "|"); got != "a=1|b=2|c=3|d=4" {
		t.Fatalf("cookie fields %q", got)
	}
	if got := h["Accept"]; len(got) != 1 || got[0] != "*/*" {
		t.Fatalf("other fields touched: %q", got)
	}
	empty := fhttp.Header{}
	crumbleCookies(empty)
	if _, ok := empty["Cookie"]; ok {
		t.Fatal("a Cookie field made from none")
	}
}
