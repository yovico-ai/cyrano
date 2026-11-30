package upstream

import (
	"context"
	"io"
	"net"
	"net/http/httptest"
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

// streamFrames records, per request stream, the STREAM frames a server
// received: their data length and FIN bit.
type streamFrames struct {
	mu sync.Mutex
	by map[int64][]qlog.StreamFrame
}

type finTrace struct{ s *streamFrames }

func (t finTrace) AddProducer() qlogwriter.Recorder { return finRecorder(t) }
func (finTrace) SupportsSchemas(string) bool        { return true }

type finRecorder struct{ s *streamFrames }

func (r finRecorder) RecordEvent(e qlogwriter.Event) {
	p, ok := e.(qlog.PacketReceived)
	if !ok {
		return
	}
	r.s.mu.Lock()
	defer r.s.mu.Unlock()
	for _, f := range p.Frames {
		if sf, ok := f.Frame.(*qlog.StreamFrame); ok && sf.StreamID%4 == 0 {
			r.s.by[int64(sf.StreamID)] = append(r.s.by[int64(sf.StreamID)], *sf)
		}
	}
}
func (finRecorder) Close() error { return nil }

// A bodiless request's FIN travels with its HEADERS — on the STREAM frame
// carrying their last bytes — never in an empty frame after them, as Chrome
// sends it. quic-go closed the stream after the header write returned, and
// for a field section larger than a packet the header bytes had already
// gone: the FIN followed alone, in a later packet. claude.ai's edge then took
// every such GET (its 600-byte routingHint cookie makes the section ~2.3 KB)
// for a request with a body and answered 500; the same request over HTTP/2
// (END_STREAM on HEADERS) passed.
func TestH3_BodilessRequestFinWithHeaders(t *testing.T) {
	cert := httptest.NewTLSServer(nil)
	cert.Close()
	c := cert.TLS.Certificates[0]
	udp, err := net.ListenPacket("udp", "127.0.0.1:0")
	if err != nil {
		t.Skipf("udp: %v", err)
	}
	frames := &streamFrames{by: map[int64][]qlog.StreamFrame{}}
	h3s := &http3.Server{
		TLSConfig: http3.ConfigureTLSConfig(&utls.Config{Certificates: []utls.Certificate{{Certificate: c.Certificate, PrivateKey: c.PrivateKey}}}),
		QUICConfig: &quic.Config{Tracer: func(context.Context, bool, quic.ConnectionID) qlogwriter.Trace {
			return finTrace{frames}
		}},
		Handler: fhttp.HandlerFunc(func(w fhttp.ResponseWriter, r *fhttp.Request) {
			io.Copy(io.Discard, r.Body)
			io.WriteString(w, "ok")
		}),
	}
	go h3s.Serve(udp)
	t.Cleanup(func() { h3s.Close(); udp.Close() })

	h := newH3Transport(profiles.Chrome_144, nil, true)
	addr := "localhost:" + strings.Split(udp.LocalAddr().String(), ":")[1]
	const n = 8
	for i := range n {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		req, _ := fhttp.NewRequestWithContext(ctx, "GET", "https://"+addr+"/edge-api/bootstrap", nil)
		// A field section larger than one packet: the header write cannot
		// be buffered whole for Close to mark.
		req.Header.Set("Cookie", "sessionKey="+strings.Repeat("a", 130)+"; routingHint="+strings.Repeat("b", 2500)+"; cf_clearance="+strings.Repeat("c", 330))
		req.Header.Set("Accept", "*/*")
		r, err := h3RoundTrip(h, req)
		if err != nil {
			cancel()
			t.Fatalf("request %d: %v", i, err)
		}
		io.Copy(io.Discard, r.Body)
		r.Body.Close()
		cancel()
	}
	time.Sleep(100 * time.Millisecond)

	frames.mu.Lock()
	defer frames.mu.Unlock()
	if len(frames.by) != n {
		t.Fatalf("server saw %d request streams, want %d", len(frames.by), n)
	}
	for id, fs := range frames.by {
		last := fs[len(fs)-1]
		var withFin int
		for _, f := range fs {
			if f.Fin {
				withFin++
			}
		}
		if withFin != 1 || !last.Fin || last.Length == 0 {
			t.Errorf("stream %d: frames %+v; want the FIN on the frame with the headers' last bytes", id, fs)
		}
	}
}
