package server

import (
	"bytes"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"

	"github.com/yovico/cyrano/internal/config"
	"github.com/yovico/cyrano/internal/proxy"
	"github.com/yovico/cyrano/internal/specoracle"
	"github.com/yovico/cyrano/internal/urlrewrite"
)

// followed is spec/Disposition.agda's.
func TestSpecConformance_FollowedRedirect(t *testing.T) {
	oracle := specoracle.Need(t)
	for _, st := range []string{"200", "300", "301", "302", "303", "304", "305", "306", "307", "308", "309", "404", "3020", "30"} {
		for _, loc := range []string{"0", "1"} {
			want, _, err := oracle.Ask("followed", st, loc)
			if err != nil {
				t.Fatal(err)
			}
			got := "no"
			if followed(st, loc == "1") {
				got = "yes"
			}
			if got != want {
				t.Errorf("followed %s %s: got %s, want %s", st, loc, got, want)
			}
		}
	}
}

// A redirect Chromium follows is passed as sent: a 302 labelled gzip with
// a plain HTML body (secure.therapservices.net) failed as a 502 when the
// proxy tried to decode it. A 3xx with no Location is rewritten as any
// document is.
func TestFollowedRedirectBodyAsSent(t *testing.T) {
	pub, _ := url.Parse("https://localhost:9443")
	rw := makeBodyRewriter(&config.VHost{}, urlrewrite.ProxyConfig{PublicURL: pub}, slog.New(slog.NewTextHandler(io.Discard, nil)), proxy.NewSessionJar(), "crnsct", false)
	target, _ := url.Parse("https://secure.example/")
	body := []byte("<html><head><title>302 Moved Temporarily</title></head><body><a href=\"https://secure.example/login\">here</a></body></html>")
	run := func(status int, loc string) (*http.Response, error) {
		req := httptest.NewRequest("GET", "https://secure.example/", nil)
		req.Header.Set("Sec-Fetch-Dest", "document")
		req.Header.Set("Sec-Fetch-Mode", "navigate")
		h := http.Header{"Content-Type": {"text/html;charset=UTF-8"}, "Content-Encoding": {"gzip"}}
		if loc != "" {
			h.Set("Location", loc)
		}
		resp := &http.Response{StatusCode: status, Header: h, Body: io.NopCloser(bytes.NewReader(body)), Request: req}
		return resp, rw(resp, target)
	}
	for _, st := range []int{301, 302, 303, 307, 308} {
		resp, err := run(st, "/login")
		if err != nil {
			t.Fatalf("%d: %v", st, err)
		}
		got, _ := io.ReadAll(resp.Body)
		if !bytes.Equal(got, body) || resp.Header.Get("Content-Encoding") != "gzip" {
			t.Fatalf("%d: not as sent (%q, %q)", st, got, resp.Header.Get("Content-Encoding"))
		}
	}
	// Not followed (no Location): a document like any other — here one that
	// does not decode as its encoding says, as before.
	if _, err := run(302, ""); err == nil {
		t.Fatal("a 302 without a Location was not read as a document")
	}
}
