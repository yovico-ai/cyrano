package server

import (
	"bytes"
	"compress/gzip"
	"context"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"testing"

	"github.com/yovico/cyrano/internal/config"
	"github.com/yovico/cyrano/internal/proxy"
	"github.com/yovico/cyrano/internal/urlrewrite"
)

// The toolbar's control: POST with the session's token sets the setting;
// a page's own request (no token, a wrong one, a GET) changes nothing.
func TestAdsOffEndpoint(t *testing.T) {
	jar := proxy.NewSessionJar()
	h := adsOffHandler(jar, "crnsct")
	post := func(form string, cookie bool) int {
		r := httptest.NewRequest("POST", AdsOffPath, strings.NewReader(form))
		r.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		if cookie {
			r.AddCookie(&http.Cookie{Name: "crnsct", Value: "s1"})
		}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		return w.Code
	}
	tok := adsToken("s1")
	if c := post("off=1&t=wrong", true); c != http.StatusForbidden || jar.AdsOff("s1") {
		t.Fatalf("a wrong token: %d, off %v", c, jar.AdsOff("s1"))
	}
	if c := post("off=1&t="+tok, false); c != http.StatusForbidden {
		t.Fatalf("no session: %d", c)
	}
	if c := post("off=1&t="+tok, true); c != http.StatusNoContent || !jar.AdsOff("s1") {
		t.Fatalf("set: %d, off %v", c, jar.AdsOff("s1"))
	}
	if jar.AdsOff("s2") {
		t.Fatal("another session's setting changed")
	}
	g := httptest.NewRequest("GET", AdsOffPath+"?off=0&t="+tok, nil)
	g.AddCookie(&http.Cookie{Name: "crnsct", Value: "s1"})
	w := httptest.NewRecorder()
	h.ServeHTTP(w, g)
	if w.Code != http.StatusMethodNotAllowed || !jar.AdsOff("s1") {
		t.Fatalf("a GET: %d, off %v", w.Code, jar.AdsOff("s1"))
	}
	if c := post("off=0&t="+tok, true); c != http.StatusNoContent || jar.AdsOff("s1") {
		t.Fatalf("unset: %d, off %v", c, jar.AdsOff("s1"))
	}
}

// With the session's ads off, an Ad Manager ad response (gzip, as served)
// comes back unfilled; with the setting off, byte for byte as the origin's.
func TestAdsOffUnfillsAdManager(t *testing.T) {
	filled, err := os.ReadFile("../proxy/testdata/gam-filled.txt")
	if err != nil {
		t.Fatal(err)
	}
	var gz bytes.Buffer
	zw := gzip.NewWriter(&gz)
	_, _ = zw.Write(filled)
	_ = zw.Close()
	pub, _ := url.Parse("https://localhost:9443")
	jar := proxy.NewSessionJar()
	rw := makeBodyRewriter(&config.VHost{}, urlrewrite.ProxyConfig{PublicURL: pub}, slog.New(slog.NewTextHandler(io.Discard, nil)), jar, "crnsct", false)
	target, _ := url.Parse("https://securepubads.g.doubleclick.net/gampad/ads?iu_parts=4145%2Cfnc&sz=970x250")
	run := func() []byte {
		// As the proxy hands it on: the upstream request, the site's Cookie
		// header, the session in its context (the director's).
		req := httptest.NewRequest("GET", "https://securepubads.g.doubleclick.net/gampad/ads", nil)
		req.Header.Set("Cookie", "__gads=x")
		req = req.WithContext(context.WithValue(req.Context(), proxy.SessionContextKey{}, "s1"))
		req.Header.Set("Sec-Fetch-Dest", "empty")
		req.Header.Set("Sec-Fetch-Mode", "cors")
		resp := &http.Response{StatusCode: 200, Header: http.Header{"Content-Type": {"text/plain; charset=UTF-8"}, "Content-Encoding": {"gzip"}},
			Body: io.NopCloser(bytes.NewReader(gz.Bytes())), Request: req}
		if err := rw(resp, target); err != nil {
			t.Fatal(err)
		}
		b, _ := io.ReadAll(resp.Body)
		if resp.Header.Get("Content-Encoding") == "gzip" {
			r, err := gzip.NewReader(bytes.NewReader(b))
			if err != nil {
				t.Fatal(err)
			}
			b, _ = io.ReadAll(r)
		}
		return b
	}
	if got := run(); !bytes.Equal(got, filled) {
		t.Fatalf("ads on: the response changed (%d bytes, origin's %d)", len(got), len(filled))
	}
	jar.SetAdsOff("s1", true)
	got := run()
	want, _ := proxy.GamUnfilled(filled)
	if !bytes.Equal(got, want) {
		t.Fatalf("ads off: not the unfilled form:\n%.300s", got)
	}
	if bytes.Contains(got, []byte("a creative")) {
		t.Fatal("the creative is still there")
	}
}
