// qhdump (a development aid): listens on UDP and prints what a QUIC client's
// first flight is — the Initial packets decrypted with the keys anyone can
// derive from the destination connection ID (RFC 9001 §5.2), their frames,
// the TLS ClientHello they carry extension by extension, and its QUIC
// transport parameters. It never answers: a client's first flight is all it
// needs. For comparing cyrano's QUIC handshake with Chrome's:
//
//	qhdump -listen 127.0.0.1:4443
//	google-chrome --headless=new --origin-to-force-quic-on=localhost:4443 https://localhost:4443/
package main

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"flag"
	"fmt"
	"log"
	"net"
	"sort"
	"strings"

	"golang.org/x/crypto/hkdf"
)

var initialSaltV1 = []byte{0x38, 0x76, 0x2c, 0xf7, 0xf5, 0x59, 0x34, 0xb3, 0x4d, 0x17, 0x9a, 0xe6, 0xa4, 0xc8, 0x0c, 0xad, 0xcc, 0xbb, 0x7f, 0x0a}

func expandLabel(secret []byte, label string, n int) []byte {
	full := "tls13 " + label
	info := []byte{byte(n >> 8), byte(n), byte(len(full))}
	info = append(info, full...)
	info = append(info, 0)
	out := make([]byte, n)
	r := hkdf.Expand(sha256.New, secret, info)
	if _, err := r.Read(out); err != nil {
		panic(err)
	}
	return out
}

func varint(b []byte) (uint64, int) {
	if len(b) == 0 {
		return 0, 0
	}
	l := 1 << (b[0] >> 6)
	if len(b) < l {
		return 0, 0
	}
	v := uint64(b[0] & 0x3f)
	for i := 1; i < l; i++ {
		v = v<<8 | uint64(b[i])
	}
	return v, l
}

type conn struct {
	crypto  map[uint64][]byte
	packets []string
	frames  []string
}

var conns = map[string]*conn{}

func main() {
	listen := flag.String("listen", "127.0.0.1:4443", "UDP address")
	flag.Parse()
	pc, err := net.ListenPacket("udp", *listen)
	if err != nil {
		log.Fatal(err)
	}
	log.Printf("listening on %s", *listen)
	buf := make([]byte, 65536)
	for {
		n, from, err := pc.ReadFrom(buf)
		if err != nil {
			log.Fatal(err)
		}
		datagram(append([]byte(nil), buf[:n]...), from.String())
	}
}

func datagram(d []byte, from string) {
	total := len(d)
	for len(d) > 0 {
		if d[0]&0x80 == 0 {
			fmt.Printf("%s: short header packet, %d bytes\n", from, len(d))
			return
		}
		version := binary.BigEndian.Uint32(d[1:5])
		ptype := (d[0] >> 4) & 3
		p := 5
		dcidLen := int(d[p])
		dcid := d[p+1 : p+1+dcidLen]
		p += 1 + dcidLen
		scidLen := int(d[p])
		_ = d[p+1 : p+1+scidLen]
		p += 1 + scidLen
		if ptype != 0 || version != 1 {
			fmt.Printf("%s: long header type %d version %#x, %d bytes (not decoded)\n", from, ptype, version, len(d))
			return
		}
		tokLen, l := varint(d[p:])
		p += l
		token := d[p : p+int(tokLen)]
		p += int(tokLen)
		length, l := varint(d[p:])
		p += l
		pnOffset := p
		pkt := d[:pnOffset+int(length)]
		rest := d[pnOffset+int(length):]

		initial := hkdf.Extract(sha256.New, dcid, initialSaltV1)
		client := expandLabel(initial, "client in", 32)
		key := expandLabel(client, "quic key", 16)
		iv := expandLabel(client, "quic iv", 12)
		hp := expandLabel(client, "quic hp", 16)

		block, _ := aes.NewCipher(hp)
		mask := make([]byte, 16)
		block.Encrypt(mask, pkt[pnOffset+4:pnOffset+20])
		hdr := append([]byte(nil), pkt[:pnOffset]...)
		hdr[0] ^= mask[0] & 0x0f
		pnLen := int(hdr[0]&3) + 1
		pnBytes := make([]byte, pnLen)
		for i := 0; i < pnLen; i++ {
			pnBytes[i] = pkt[pnOffset+i] ^ mask[1+i]
		}
		hdr = append(hdr, pnBytes...)
		var pn uint64
		for _, b := range pnBytes {
			pn = pn<<8 | uint64(b)
		}
		nonce := append([]byte(nil), iv...)
		for i := 0; i < 8; i++ {
			nonce[len(nonce)-1-i] ^= byte(pn >> (8 * i))
		}
		ab, _ := aes.NewCipher(key)
		aead, _ := cipher.NewGCM(ab)
		plain, err := aead.Open(nil, nonce, pkt[pnOffset+pnLen:], hdr)
		if err != nil {
			fmt.Printf("%s: Initial decrypt failed: %v\n", from, err)
			return
		}
		c := conns[string(dcid)]
		first := c == nil
		if first {
			c = &conn{crypto: map[uint64][]byte{}}
			conns[string(dcid)] = c
		}
		c.packets = append(c.packets, fmt.Sprintf("datagram %d B: Initial pn=%d pnlen=%d dcid=%d B scid=%d B token=%d B payload=%d B",
			total, pn, pnLen, dcidLen, scidLen, len(token), len(plain)))
		frames(c, plain)
		d = rest
		if len(rest) > 0 {
			c.packets = append(c.packets, fmt.Sprintf("  coalesced: %d more bytes", len(rest)))
		}
	}
	report(from)
}

func frames(c *conn, b []byte) {
	var seq []string
	pad := 0
	flush := func() {
		if pad > 0 {
			seq = append(seq, fmt.Sprintf("PADDING×%d", pad))
			pad = 0
		}
	}
	for len(b) > 0 {
		t, l := varint(b)
		b = b[l:]
		switch {
		case t == 0x00:
			pad++
		case t == 0x01:
			flush()
			seq = append(seq, "PING")
		case t == 0x06:
			flush()
			off, l1 := varint(b)
			n, l2 := varint(b[l1:])
			data := b[l1+l2 : l1+l2+int(n)]
			c.crypto[off] = append([]byte(nil), data...)
			seq = append(seq, fmt.Sprintf("CRYPTO[%d+%d]", off, n))
			b = b[l1+l2+int(n):]
		case t == 0x02 || t == 0x03:
			flush()
			seq = append(seq, "ACK")
			return
		default:
			flush()
			seq = append(seq, fmt.Sprintf("frame %#x (stopped)", t))
			c.frames = append(c.frames, strings.Join(seq, " "))
			return
		}
	}
	flush()
	c.frames = append(c.frames, strings.Join(seq, " "))
}

func report(from string) {
	for _, c := range conns {
		var offs []uint64
		for o := range c.crypto {
			offs = append(offs, o)
		}
		sort.Slice(offs, func(i, j int) bool { return offs[i] < offs[j] })
		var hello []byte
		for _, o := range offs {
			if int(o) > len(hello) {
				return // a gap: not complete yet
			}
			d := c.crypto[o]
			if int(o)+len(d) > len(hello) {
				hello = append(hello[:o], d...)
			}
		}
		if len(hello) < 4 || hello[0] != 1 {
			return
		}
		need := int(hello[1])<<16 | int(hello[2])<<8 | int(hello[3])
		if len(hello) < 4+need {
			return
		}
		fmt.Printf("==== %s\n", from)
		for i, p := range c.packets {
			fmt.Println(p)
			if i < len(c.frames) {
				fmt.Println("   frames:", c.frames[i])
			}
		}
		clientHello(hello[4 : 4+need])
		delete(conns, string(keyOf(c)))
		conns = map[string]*conn{}
		return
	}
}

func keyOf(c *conn) string { return "" }

var extNames = map[uint16]string{0: "server_name", 5: "status_request", 10: "supported_groups", 13: "signature_algorithms", 16: "alpn",
	18: "signed_cert_timestamp", 27: "compress_certificate", 41: "pre_shared_key", 42: "early_data", 43: "supported_versions",
	45: "psk_key_exchange_modes", 51: "key_share", 57: "quic_transport_parameters", 17513: "application_settings(old)",
	17613: "application_settings", 65037: "encrypted_client_hello", 65281: "renegotiation_info", 23: "extended_master_secret", 35: "session_ticket"}

var tpNames = map[uint64]string{0x00: "original_destination_connection_id", 0x01: "max_idle_timeout", 0x03: "max_udp_payload_size",
	0x04: "initial_max_data", 0x05: "initial_max_stream_data_bidi_local", 0x06: "initial_max_stream_data_bidi_remote",
	0x07: "initial_max_stream_data_uni", 0x08: "initial_max_streams_bidi", 0x09: "initial_max_streams_uni", 0x0a: "ack_delay_exponent",
	0x0b: "max_ack_delay", 0x0c: "disable_active_migration", 0x0e: "active_connection_id_limit", 0x0f: "initial_source_connection_id",
	0x20: "max_datagram_frame_size", 0x2ab2: "grease_quic_bit", 0x11: "version_information", 0x3127: "google_connection_options",
	0x4752: "google_version", 0x71277: "?", 0xff73db: "version_information(draft)", 0x173e: "discard?"}

func clientHello(b []byte) {
	fmt.Printf("ClientHello %d B, legacy_version %#04x\n", len(b), binary.BigEndian.Uint16(b))
	p := 2 + 32
	sid := int(b[p])
	p += 1 + sid
	cl := int(binary.BigEndian.Uint16(b[p:]))
	var cs []string
	for i := 0; i < cl; i += 2 {
		cs = append(cs, fmt.Sprintf("%04x", binary.BigEndian.Uint16(b[p+2+i:])))
	}
	p += 2 + cl
	fmt.Printf("session_id %d B; ciphers %s\n", sid, strings.Join(cs, " "))
	cm := int(b[p])
	p += 1 + cm
	el := int(binary.BigEndian.Uint16(b[p:]))
	p += 2
	end := p + el
	for p < end {
		t := binary.BigEndian.Uint16(b[p:])
		n := int(binary.BigEndian.Uint16(b[p+2:]))
		data := b[p+4 : p+4+n]
		name := extNames[t]
		if t&0x0f0f == 0x0a0a {
			name = "GREASE"
		}
		show := ""
		switch t {
		case 0, 16, 43, 45, 10, 13, 27, 17513, 17613, 5, 18:
			show = hex.EncodeToString(data)
		case 51:
			show = keyShares(data)
		}
		fmt.Printf("  ext %5d %-26s %4d B %s\n", t, name, n, show)
		if t == 57 {
			transportParams(data)
		}
		p += 4 + n
	}
}

func keyShares(d []byte) string {
	var out []string
	p := 2
	for p+4 <= len(d) {
		g := binary.BigEndian.Uint16(d[p:])
		n := int(binary.BigEndian.Uint16(d[p+2:]))
		out = append(out, fmt.Sprintf("group %04x/%dB", g, n))
		p += 4 + n
	}
	return strings.Join(out, ", ")
}

func transportParams(d []byte) {
	for len(d) > 0 {
		id, l := varint(d)
		d = d[l:]
		n, l2 := varint(d)
		d = d[l2:]
		v := d[:n]
		d = d[n:]
		name := tpNames[id]
		if (id-27)%31 == 0 {
			name = "GREASE"
		}
		val := hex.EncodeToString(v)
		if x, l := varint(v); l == len(v) && l > 0 && id != 0x0f && id != 0x3127 && id != 0x4752 && id != 0x11 {
			val = fmt.Sprintf("%d", x)
		}
		if id == 0x0f {
			val = fmt.Sprintf("<%d B>", len(v))
		}
		if id == 0x3127 {
			val = fmt.Sprintf("%q", string(v))
		}
		fmt.Printf("      tp %#x %-36s %s\n", id, name, val)
	}
}
