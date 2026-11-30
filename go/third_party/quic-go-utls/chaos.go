package quic

// Chrome's first-flight Initial packets (cyrano): QUICHE's chaos protector
// (net/third_party/quiche/src/quiche/quic/core/quic_chaos_protector.cc),
// which Chrome applies to a client's Initial packets carrying CRYPTO data and
// padding. Per packet:
//   - the CRYPTO frames are split 2–10 more times, each at a random point
//     of a random frame of more than one byte, the extra framing paid for
//     from the padding (stopping when it cannot be);
//   - 2–10 PING frames are added (as many as the padding pays for);
//   - before each frame a random part of the remaining padding is put, the
//     rest at the end;
//   - the frames, padding runs among them, are shuffled.
// An ACK frame stays first (QUICHE never moves one). The packet's size and
// the data it carries are unchanged; only its shape differs.

import (
	"fmt"

	"github.com/bogdanfinn/quic-go-utls/internal/ackhandler"
	"github.com/bogdanfinn/quic-go-utls/internal/protocol"
	"github.com/bogdanfinn/quic-go-utls/internal/wire"
)

const (
	chaosMinAddedCrypto = 2
	chaosMaxAddedCrypto = 10
	chaosMinAddedPings  = 2
	chaosMaxAddedPings  = 10
)

func hasCrypto(frames []ackhandler.Frame) bool {
	for _, f := range frames {
		if _, ok := f.Frame.(*wire.CryptoFrame); ok {
			return true
		}
	}
	return false
}

// chaosItem is a frame, or a run of padding bytes (frame nil).
type chaosItem struct {
	frame   ackhandler.Frame
	padding protocol.ByteCount
}

// randIn is a uniform number in [lo, hi].
func (p *packetPacker) randIn(lo, hi int) int {
	if hi <= lo {
		return lo
	}
	return lo + p.rand.IntN(hi-lo+1)
}

// appendChaosPayload writes the payload of a Chrome-shaped Initial packet:
// what appendPacketPayload writes (pl and paddingLen bytes of padding), its
// frames rearranged as QUICHE's chaos protector does. It returns the frames
// the packet carries (split CRYPTO frames, the PINGs) for loss recovery.
func (p *packetPacker) appendChaosPayload(raw []byte, pl payload, paddingLen protocol.ByteCount, v protocol.Version) ([]byte, []ackhandler.Frame, error) {
	payloadOffset := len(raw)
	if pl.ack != nil {
		var err error
		raw, err = pl.ack.Append(raw, v)
		if err != nil {
			return nil, nil, err
		}
	}
	frames := append([]ackhandler.Frame(nil), pl.frames...)
	remaining := paddingLen

	// Split the CRYPTO frames.
	for n := p.randIn(chaosMinAddedCrypto, chaosMaxAddedCrypto); n > 0; n-- {
		i := p.rand.IntN(len(frames))
		cf, ok := frames[i].Frame.(*wire.CryptoFrame)
		if !ok || len(cf.Data) <= 1 {
			continue
		}
		at := 1 + p.rand.IntN(len(cf.Data)-1)
		first := &wire.CryptoFrame{Offset: cf.Offset, Data: cf.Data[:at]}
		second := &wire.CryptoFrame{Offset: cf.Offset + protocol.ByteCount(at), Data: cf.Data[at:]}
		extra := first.Length(v) + second.Length(v) - cf.Length(v)
		if extra > remaining {
			break
		}
		remaining -= extra
		frames[i] = ackhandler.Frame{Frame: first, Handler: frames[i].Handler}
		frames = append(frames, ackhandler.Frame{Frame: second, Handler: frames[i].Handler})
	}

	// Add PINGs, a byte of padding each.
	pings := min(p.randIn(chaosMinAddedPings, chaosMaxAddedPings), int(remaining))
	for range pings {
		frames = append(frames, ackhandler.Frame{Frame: &wire.PingFrame{}, Handler: emptyHandler{}})
	}
	remaining -= protocol.ByteCount(pings)

	// Spread the padding before the frames, the rest at the end.
	items := make([]chaosItem, 0, 2*len(frames)+1)
	for _, f := range frames {
		if r := protocol.ByteCount(p.rand.Int64N(int64(remaining) + 1)); r > 0 {
			items = append(items, chaosItem{padding: r})
			remaining -= r
		}
		items = append(items, chaosItem{frame: f})
	}
	if remaining > 0 {
		items = append(items, chaosItem{padding: remaining})
	}

	// Shuffle (QUICHE: each from the last swapped with a random earlier one).
	for i := len(items) - 1; i > 0; i-- {
		j := p.rand.IntN(i + 1)
		items[i], items[j] = items[j], items[i]
	}

	for _, it := range items {
		if it.frame.Frame == nil {
			raw = append(raw, make([]byte, it.padding)...)
			continue
		}
		var err error
		raw, err = it.frame.Frame.Append(raw, v)
		if err != nil {
			return nil, nil, err
		}
	}
	if size := protocol.ByteCount(len(raw) - payloadOffset); size != pl.length+paddingLen {
		return nil, nil, fmt.Errorf("PacketPacker BUG: chaos payload size inconsistent (expected %d, got %d bytes)", pl.length+paddingLen, size)
	}
	return raw, frames, nil
}
