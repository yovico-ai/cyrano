package proxy

// Ads off (spec/AdsOff.agda): a session setting under which the proxy
// answers ad auctions as an auction answers when nothing sold. Nothing is
// refused by URL and nothing hidden, so an ad-block detector sees the ad
// libraries and its decoys load and the page's slots come back unfilled,
// which is what unsold inventory looks like.

import (
	"bytes"
	"encoding/json"
	"strings"
)

// AdKind is which auction a request is (spec AdsOff.AdKind).
type AdKind int

const (
	NotAnAd AdKind = iota
	GamAds
	PrebidServer
	TamBid
)

// AdKindOf classifies a request by its host (lowercase) and path (no
// query): spec AdsOff.kindOf.
func AdKindOf(host, path string) AdKind {
	switch {
	case (host == "securepubads.g.doubleclick.net" || host == "pubads.g.doubleclick.net") && path == "/gampad/ads":
		return GamAds
	case path == "/openrtb2/auction":
		return PrebidServer
	case host == "aax.amazon-adsystem.com" && strings.HasPrefix(path, "/e/dtb/bid"):
		return TamBid
	}
	return NotAnAd
}

// AdAction is what the proxy does with a request (spec AdsOff.Action).
type AdAction int

const (
	AsDirect      AdAction = iota // sent, answered as the origin answers
	SlotsUnfilled                 // sent; each slot made empty, creatives dropped
)

// AdActionFor is spec AdsOff.action: with the setting off, as directly.
func AdActionFor(adsOff bool, k AdKind) AdAction {
	if !adsOff {
		return AsDirect
	}
	if k == GamAds {
		return SlotsUnfilled
	}
	// Prebid Server and TAM: as directly for now (spec AdsOff: a winning bid
	// reaches the page as an Ad Manager line item, unfilled with the slot).
	return AsDirect
}

// Fields of a GPT slot header ("html" response mode, measured against Ad
// Manager's own empty slots, 2026-11): what a filled slot carries that an
// empty one does not.
const (
	gamHeight     = 5
	gamWidth      = 6
	gamEmpty      = 7
	gamFilledMark = 12 // 1 when filled
	gamIDsFrom    = 14 // creative, line item, advertiser, campaign IDs: 14..17
	gamIDsTo      = 17
	gamFillKind   = 48 // "3" for an empty slot
	gamSignal     = 60 // a token only a filled slot has
)

// GamUnfilled turns an Ad Manager ad response into the one it gives when
// none of its slots sold: per slot a header line and a creative line; the
// header's size zeroed, its empty flag set, the filled slot's IDs and
// tokens taken out, the creative line left empty — Ad Manager's own empty
// form. Nothing in it reports an impression. A body it cannot read is
// returned as it came (ok false).
func GamUnfilled(body []byte) (out []byte, ok bool) {
	lines := bytes.Split(body, []byte("\n"))
	var b bytes.Buffer
	sawSlot := false
	for i := 0; i < len(lines); i++ {
		l := lines[i]
		if len(bytes.TrimSpace(l)) == 0 {
			continue
		}
		if l[0] != '{' {
			return body, false // a creative with no header before it: not this format
		}
		var slot map[string][]json.RawMessage
		dec := json.NewDecoder(bytes.NewReader(l))
		dec.UseNumber()
		if err := dec.Decode(&slot); err != nil || len(slot) == 0 {
			return body, false
		}
		for name, f := range slot {
			if len(f) <= gamSignal {
				return body, false
			}
			set := func(i int, v string) { f[i] = json.RawMessage(v) }
			set(gamHeight, "0")
			set(gamWidth, "0")
			set(gamEmpty, "1")
			set(gamFilledMark, "null")
			for j := gamIDsFrom; j <= gamIDsTo; j++ {
				set(j, "null")
			}
			set(gamFillKind, `"3"`)
			set(gamSignal, "null")
			slot[name] = f
		}
		enc := json.NewEncoder(&b)
		enc.SetEscapeHTML(false)
		if err := enc.Encode(slot); err != nil { // writes the header and its newline
			return body, false
		}
		b.WriteByte('\n') // the creative line, empty
		sawSlot = true
		if i+1 < len(lines) && (len(lines[i+1]) == 0 || lines[i+1][0] != '{') {
			i++ // this slot's creative: dropped
		}
	}
	if !sawSlot {
		return body, false
	}
	return b.Bytes(), true
}
