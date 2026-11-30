package proxy

import (
	"bytes"
	"encoding/json"
	"os"
	"testing"

	"github.com/yovico/cyrano/internal/specoracle"
)

// The Go classification and actions are spec/AdsOff.agda's.
func TestSpecConformance_AdsOff(t *testing.T) {
	oracle := specoracle.Need(t)
	hosts := []string{"securepubads.g.doubleclick.net", "pubads.g.doubleclick.net", "aax.amazon-adsystem.com", "prebid-server.rubiconproject.com", "www.example.com", "pagead2.googlesyndication.com"}
	paths := []string{"/gampad/ads", "/openrtb2/auction", "/e/dtb/bid", "/e/dtb/bid/x", "/gampad/ads/x", "/", "/tag/js/gpt.js", "/e/dtb"}
	names := map[AdAction]string{AsDirect: "asDirect", SlotsUnfilled: "slotsUnfilled"}
	for _, on := range []string{"0", "1"} {
		for _, h := range hosts {
			for _, p := range paths {
				want, _, err := oracle.Ask("adsaction", on, h, p)
				if err != nil {
					t.Fatal(err)
				}
				if got := names[AdActionFor(on == "1", AdKindOf(h, p))]; got != want {
					t.Errorf("adsaction %s %s %s: got %s, want %s", on, h, p, got, want)
				}
			}
		}
	}
}

func gamSlots(t *testing.T, body []byte) (headers []map[string][]any, creatives []string) {
	t.Helper()
	lines := bytes.Split(body, []byte("\n"))
	for i := 0; i < len(lines); i++ {
		if len(lines[i]) == 0 || lines[i][0] != '{' {
			continue
		}
		var h map[string][]any
		if err := json.Unmarshal(lines[i], &h); err != nil {
			t.Fatalf("header %d: %v", i, err)
		}
		headers = append(headers, h)
		c := ""
		if i+1 < len(lines) {
			c = string(lines[i+1])
		}
		creatives = append(creatives, c)
	}
	return
}

// A filled slot becomes Ad Manager's own empty form (testdata: one filled
// and one empty response, captured 2026-11 and sanitized): no size, the
// empty flag, none of the filled slot's IDs or tokens, no creative.
func TestGamUnfilled(t *testing.T) {
	filled, err := os.ReadFile("testdata/gam-filled.txt")
	if err != nil {
		t.Fatal(err)
	}
	empty, err := os.ReadFile("testdata/gam-empty.txt")
	if err != nil {
		t.Fatal(err)
	}
	out, ok := GamUnfilled(filled)
	if !ok {
		t.Fatal("not read")
	}
	hs, cs := gamSlots(t, out)
	eh, _ := gamSlots(t, empty)
	if len(hs) != 1 || cs[0] != "" {
		t.Fatalf("slots %d, creative %q", len(hs), cs[0])
	}
	var got, ref []any
	for _, v := range hs[0] {
		got = v
	}
	for _, v := range eh[0] {
		ref = v
	}
	if len(got) != len(ref) {
		t.Fatalf("fields %d, empty form has %d", len(got), len(ref))
	}
	for _, i := range []int{gamHeight, gamWidth, gamEmpty, gamFilledMark, 14, 15, 16, 17, gamFillKind, gamSignal} {
		g, _ := json.Marshal(got[i])
		r, _ := json.Marshal(ref[i])
		if !bytes.Equal(g, r) {
			t.Errorf("field %d: %s, the empty form has %s", i, g, r)
		}
	}
	// An empty response stays what it is; another format is left alone.
	again, ok := GamUnfilled(empty)
	if !ok {
		t.Fatal("the empty form not read")
	}
	ah, ac := gamSlots(t, again)
	if len(ah) != 1 || ac[0] != "" {
		t.Fatalf("the empty form changed shape: %d slots, creative %q", len(ah), ac[0])
	}
	for _, b := range [][]byte{[]byte("<html>not this</html>"), []byte(""), []byte("{\"a\":[1,2]}\n")} {
		if out, ok := GamUnfilled(b); ok || !bytes.Equal(out, b) {
			t.Errorf("%q: changed (ok %v)", b, ok)
		}
	}
}
