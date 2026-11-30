package upstream

import (
	"context"
	"os"
	"testing"
	"time"

	fhttp "github.com/bogdanfinn/fhttp"
	"github.com/bogdanfinn/tls-client/profiles"
)

// CYRANO_QHDUMP=host:port: one request over cyrano's HTTP/3 transport (the
// Chrome 144 profile, a 139 browser's) to a qhdump listener, for comparing
// its first flight with Chrome's. Not part of the suite.
func TestQHDumpCapture(t *testing.T) {
	addr := os.Getenv("CYRANO_QHDUMP")
	if addr == "" {
		t.Skip("CYRANO_QHDUMP unset")
	}
	h := newH3Transport(profiles.Chrome_144, nil, true)
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	req, _ := fhttp.NewRequestWithContext(ctx, "GET", "https://"+addr+"/api/x", nil)
	req.Header.Set("Cookie", "sessionKey=a; routingHint=b; lastActiveOrg=c")
	req.Header.Set("Accept", "*/*")
	req.Header.Set("Priority", "u=1, i")
	req.Header.Set("User-Agent", "Mozilla/5.0 test")
	req.Header[fhttp.HeaderOrderKey] = []string{"user-agent", "accept", "cookie", "priority"}
	_, err := h3RoundTrip(h, req)
	t.Logf("result (no answer expected): %v", err)
}
