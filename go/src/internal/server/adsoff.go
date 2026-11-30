package server

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"net/http"

	"github.com/yovico/cyrano/internal/proxy"
)

// AdsOffPath is where the toolbar's "ads" control sets the session's ads-off
// setting (spec/AdsOff.agda; proxy.AdActionFor).
const AdsOffPath = "/cyrano-ads"

// adsKey signs a session's ads token. Pages share the proxy's origin with
// the toolbar, so the endpoint takes a write only with the token the
// document's runtime was given (config "ads"), which page code never sees:
// a page (an ad script) cannot turn the user's setting back. A new key at
// each start: a page from before a restart reloads to get a working toggle.
var adsKey = func() []byte {
	k := make([]byte, 32)
	_, _ = rand.Read(k)
	return k
}()

func adsToken(session string) string {
	m := hmac.New(sha256.New, adsKey)
	m.Write([]byte("ads\x00" + session))
	return base64.RawURLEncoding.EncodeToString(m.Sum(nil)[:18])
}

// adsConfig puts the session's setting and its token in a document's
// runtime config ("ads": {"off": bool, "t": token}).
func adsConfig(cp map[string]any, jar *proxy.SessionJar, session string) {
	if jar == nil || session == "" {
		return
	}
	cp["ads"] = map[string]any{"off": jar.AdsOff(session), "t": adsToken(session)}
}

// adsOffHandler: POST with form values off (0|1) and t (the token).
func adsOffHandler(jar *proxy.SessionJar, sessName string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", "POST")
			http.Error(w, "POST only", http.StatusMethodNotAllowed)
			return
		}
		c, err := r.Cookie(sessName)
		if err != nil || c.Value == "" || jar == nil {
			http.Error(w, "no session", http.StatusForbidden)
			return
		}
		_ = r.ParseForm()
		if !hmac.Equal([]byte(r.PostForm.Get("t")), []byte(adsToken(c.Value))) {
			http.Error(w, "bad token", http.StatusForbidden)
			return
		}
		switch r.PostForm.Get("off") {
		case "1":
			jar.SetAdsOff(c.Value, true)
		case "0":
			jar.SetAdsOff(c.Value, false)
		default:
			http.Error(w, "off must be 0 or 1", http.StatusBadRequest)
			return
		}
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(http.StatusNoContent)
	})
}
