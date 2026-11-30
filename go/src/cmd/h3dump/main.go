// h3dump (a development aid): an HTTP/3 server that prints what a client
// sends — its control stream's SETTINGS (and any other frames), and each
// request's header fields in the order and form they came (QPACK-decoded,
// a crumbled cookie as its crumbs) — then answers 200 with an empty body.
// For comparing cyrano's HTTP/3 requests with Chrome's:
//
//	h3dump -listen 127.0.0.1:4443 -cert cert.pem -key key.pem
//	google-chrome --headless=new --origin-to-force-quic-on=localhost:4443 \
//	  --ignore-certificate-errors https://localhost:4443/
package main

import (
	"bufio"
	"context"
	"flag"
	"fmt"
	"io"
	"log"
	"strings"
	"sync"

	"github.com/bogdanfinn/quic-go-utls"
	tls "github.com/bogdanfinn/utls"
	"github.com/quic-go/qpack"
)

var mu sync.Mutex

func say(format string, a ...any) {
	mu.Lock()
	defer mu.Unlock()
	fmt.Printf(format+"\n", a...)
}

func varint(r *bufio.Reader) (uint64, error) {
	b, err := r.ReadByte()
	if err != nil {
		return 0, err
	}
	l := 1 << (b >> 6)
	v := uint64(b & 0x3f)
	for i := 1; i < l; i++ {
		c, err := r.ReadByte()
		if err != nil {
			return 0, err
		}
		v = v<<8 | uint64(c)
	}
	return v, nil
}

func appendVarint(b []byte, v uint64) []byte {
	switch {
	case v < 1<<6:
		return append(b, byte(v))
	case v < 1<<14:
		return append(b, byte(v>>8)|0x40, byte(v))
	case v < 1<<30:
		return append(b, byte(v>>24)|0x80, byte(v>>16), byte(v>>8), byte(v))
	}
	return append(b, byte(v>>56)|0xc0, byte(v>>48), byte(v>>40), byte(v>>32), byte(v>>24), byte(v>>16), byte(v>>8), byte(v))
}

var settingNames = map[uint64]string{0x1: "QPACK_MAX_TABLE_CAPACITY", 0x6: "MAX_FIELD_SECTION_SIZE", 0x7: "QPACK_BLOCKED_STREAMS",
	0x8: "ENABLE_CONNECT_PROTOCOL", 0x33: "H3_DATAGRAM", 0xffd277: "H3_DATAGRAM(draft)", 0x2b603742: "ENABLE_WEBTRANSPORT"}

func main() {
	listen := flag.String("listen", "127.0.0.1:4443", "UDP address")
	certFile := flag.String("cert", "", "certificate")
	keyFile := flag.String("key", "", "its key")
	flag.Parse()
	cert, err := tls.LoadX509KeyPair(*certFile, *keyFile)
	if err != nil {
		log.Fatal(err)
	}
	ln, err := quic.ListenAddr(*listen, &tls.Config{Certificates: []tls.Certificate{cert}, NextProtos: []string{"h3"}},
		&quic.Config{EnableDatagrams: true})
	if err != nil {
		log.Fatal(err)
	}
	log.Printf("listening on %s", *listen)
	for {
		c, err := ln.Accept(context.Background())
		if err != nil {
			log.Fatal(err)
		}
		go serve(c)
	}
}

func serve(c *quic.Conn) {
	id := c.RemoteAddr().String()
	say("==== connection %s", id)
	// Our own control stream: an empty SETTINGS.
	if ctl, err := c.OpenUniStream(); err == nil {
		ctl.Write([]byte{0x00, 0x04, 0x00})
	}
	go func() {
		for {
			s, err := c.AcceptUniStream(context.Background())
			if err != nil {
				return
			}
			go uni(id, s)
		}
	}()
	for {
		s, err := c.AcceptStream(context.Background())
		if err != nil {
			return
		}
		go request(id, s)
	}
}

func uni(id string, s *quic.ReceiveStream) {
	r := bufio.NewReader(s)
	typ, err := varint(r)
	if err != nil {
		return
	}
	if typ != 0 {
		say("%s uni stream type %#x", id, typ)
		io.Copy(io.Discard, r)
		return
	}
	for {
		ft, err := varint(r)
		if err != nil {
			return
		}
		n, _ := varint(r)
		body := make([]byte, n)
		io.ReadFull(r, body)
		if ft == 0x4 {
			br := bufio.NewReader(strings.NewReader(string(body)))
			var out []string
			for {
				k, err := varint(br)
				if err != nil {
					break
				}
				v, _ := varint(br)
				name := settingNames[k]
				if name == "" {
					if k >= 0x21 && (k-0x21)%0x1f == 0 {
						name = "GREASE"
					} else {
						name = fmt.Sprintf("%#x", k)
					}
				}
				out = append(out, fmt.Sprintf("%s=%d", name, v))
			}
			say("%s control SETTINGS: %s", id, strings.Join(out, " "))
		} else {
			say("%s control frame %#x (%d B)", id, ft, n)
		}
	}
}

func request(id string, s *quic.Stream) {
	r := bufio.NewReader(s)
	for {
		ft, err := varint(r)
		if err != nil {
			return
		}
		n, _ := varint(r)
		body := make([]byte, n)
		if _, err := io.ReadFull(r, body); err != nil {
			return
		}
		if ft != 0x1 {
			say("%s stream %d frame %#x (%d B)", id, s.StreamID(), ft, n)
			continue
		}
		var lines []string
		next := qpack.NewDecoder().Decode(body)
		for {
			hf, err := next()
			if err != nil {
				if err != io.EOF {
					lines = append(lines, "  (decode error: "+err.Error()+")")
				}
				break
			}
			v := hf.Value
			if strings.EqualFold(hf.Name, "cookie") {
				var names []string
				for _, c := range strings.Split(v, ";") {
					names = append(names, strings.TrimSpace(strings.SplitN(c, "=", 2)[0]))
				}
				v = fmt.Sprintf("<%d cookies: %s>", len(names), strings.Join(names, ","))
			}
			lines = append(lines, fmt.Sprintf("  %s: %s", hf.Name, v))
		}
		say("%s stream %d HEADERS (%d B):\n%s", id, s.StreamID(), n, strings.Join(lines, "\n"))
		// The document: cookies set, and a page that asks again with them
		// (a request carrying cookies, as an app's API call does).
		page := ""
		var hb strings.Builder
		enc := qpack.NewEncoder(&hb)
		enc.WriteField(qpack.HeaderField{Name: ":status", Value: "200"})
		if strings.Contains(strings.Join(lines, "\n"), ":path: /\n") || strings.HasSuffix(strings.Join(lines, "\n"), ":path: /") {
			for _, c := range []string{"sessionKey=sk-ant-sid02-" + strings.Repeat("a", 110), "routingHint=sk-ant-rh-" + strings.Repeat("b", 590),
				"lastActiveOrg=9b1984df-b525-4fa1-9892-7de560bcd1e9", "anthropic-device-id=878cc8f5-52b1-4fc8-b784-0b65078a33bc", "short=1"} {
				enc.WriteField(qpack.HeaderField{Name: "set-cookie", Value: c + "; Path=/; Secure; SameSite=Lax"})
			}
			page = "<!doctype html><script>fetch('/api/x',{credentials:'include'})</script>"
			enc.WriteField(qpack.HeaderField{Name: "content-type", Value: "text/html"})
		}
		enc.WriteField(qpack.HeaderField{Name: "content-length", Value: fmt.Sprint(len(page))})
		enc.Close()
		out := appendVarint(nil, 0x1)
		out = appendVarint(out, uint64(hb.Len()))
		out = append(out, hb.String()...)
		if page != "" {
			out = appendVarint(out, 0x0)
			out = appendVarint(out, uint64(len(page)))
			out = append(out, page...)
		}
		s.Write(out)
		s.Close()
		return
	}
}
