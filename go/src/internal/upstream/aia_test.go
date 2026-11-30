package upstream

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"math/big"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

type testCA struct {
	cert *x509.Certificate
	key  *ecdsa.PrivateKey
}

func mkCert(t *testing.T, tmpl *x509.Certificate, parent *testCA) *testCA {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	signer, parentCert := key, tmpl
	if parent != nil {
		signer, parentCert = parent.key, parent.cert
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, parentCert, &key.PublicKey, signer)
	if err != nil {
		t.Fatal(err)
	}
	c, err := x509.ParseCertificate(der)
	if err != nil {
		t.Fatal(err)
	}
	return &testCA{cert: c, key: key}
}

func caTmpl(serial int64, cn string) *x509.Certificate {
	return &x509.Certificate{
		SerialNumber: big.NewInt(serial), Subject: pkix.Name{CommonName: cn},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour),
		IsCA: true, BasicConstraintsValid: true, KeyUsage: x509.KeyUsageCertSign,
	}
}

// A leaf whose server left out the intermediate: its AIA names it, the
// intermediate is fetched, accepted (it chains to a root) and the leaf then
// verifies with the pool. An issuer that does not chain to a root is
// refused; a URL is fetched once.
func TestAIA_CompletesAShortChain(t *testing.T) {
	root := mkCert(t, caTmpl(1, "root"), nil)
	inter := mkCert(t, caTmpl(2, "inter"), root)
	stray := mkCert(t, caTmpl(3, "stray"), nil) // self-signed, no root knows it

	fetches := map[string]int{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fetches[r.URL.Path]++
		switch r.URL.Path {
		case "/inter.crt":
			_, _ = w.Write(inter.cert.Raw)
		case "/stray.crt":
			_, _ = w.Write(stray.cert.Raw)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	leafTmpl := func(serial int64, aia string) *x509.Certificate {
		return &x509.Certificate{
			SerialNumber: big.NewInt(serial), Subject: pkix.Name{CommonName: "site.example"}, DNSNames: []string{"site.example"},
			NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour),
			KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
			IssuingCertificateURL: []string{srv.URL + aia},
		}
	}
	leaf := mkCert(t, leafTmpl(10, "/inter.crt"), inter)
	strayLeaf := mkCert(t, leafTmpl(11, "/stray.crt"), stray)

	roots := x509.NewCertPool()
	roots.AddCert(root.cert)
	a := newAIAState()
	a.sysPool = func() (*x509.CertPool, error) { return roots.Clone(), nil }

	failure := func(c *x509.Certificate) error {
		_, err := c.Verify(x509.VerifyOptions{Roots: roots, DNSName: "site.example"})
		return err
	}
	if failure(leaf.cert) == nil {
		t.Fatal("the short chain verified without the intermediate")
	}
	if !a.complete(failure(leaf.cert), "") {
		t.Fatal("the intermediate was not accepted")
	}
	if _, err := leaf.cert.Verify(x509.VerifyOptions{Roots: a.pool(), DNSName: "site.example"}); err != nil {
		t.Fatalf("the leaf does not verify with the completed pool: %v", err)
	}
	// A request that failed alongside the first: its issuer is already in
	// the pool (its URL already fetched) — it is told to try again too.
	if !a.complete(failure(leaf.cert), "") || fetches["/inter.crt"] != 1 {
		t.Fatalf("a parallel failure was not completed from the pool (fetches %d)", fetches["/inter.crt"])
	}
	if a.complete(failure(strayLeaf.cert), "") {
		t.Fatal("an issuer that chains to no root was accepted")
	}
	if a.complete(failure(strayLeaf.cert), "") || fetches["/stray.crt"] != 1 {
		t.Fatalf("a refused URL was fetched again: %d", fetches["/stray.crt"])
	}
	if a.complete(errFake{}, "") {
		t.Fatal("another error was taken for an unknown authority")
	}
}

type errFake struct{}

func (errFake) Error() string { return "fake" }

// Two certificates missing, as Let's Encrypt's Generation Y chains are
// served: leaf → YR1 (its AIA) → Root YR, whose AIA copy is cross-signed by
// a system root (ISRG Root X1). Both are fetched up the chain, and the leaf
// verifies with the pool; Chromium completes it the same way.
func TestAIA_CompletesTwoHops(t *testing.T) {
	x1 := mkCert(t, caTmpl(1, "ISRG Root X1"), nil)
	yrCross := mkCert(t, caTmpl(2, "Root YR"), x1)
	var srvURL string
	var yr1Raw []byte
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/yr.crt":
			_, _ = w.Write(yrCross.cert.Raw)
		case "/yr1.crt":
			_, _ = w.Write(yr1Raw)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	srvURL = srv.URL
	yr1T := caTmpl(3, "YR1")
	yr1T.IssuingCertificateURL = []string{srvURL + "/yr.crt"}
	yr1 := mkCert(t, yr1T, yrCross)
	yr1Raw = yr1.cert.Raw
	leaf := mkCert(t, &x509.Certificate{
		SerialNumber: big.NewInt(10), Subject: pkix.Name{CommonName: "site.example"}, DNSNames: []string{"site.example"},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour),
		KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		IssuingCertificateURL: []string{srvURL + "/yr1.crt"},
	}, yr1)

	roots := x509.NewCertPool()
	roots.AddCert(x1.cert)
	a := newAIAState()
	a.sysPool = func() (*x509.CertPool, error) { return roots.Clone(), nil }
	_, err := leaf.cert.Verify(x509.VerifyOptions{Roots: roots, DNSName: "site.example"})
	if err == nil {
		t.Fatal("the short chain verified without its intermediates")
	}
	if !a.complete(err, "") {
		t.Fatal("the two-hop chain was not completed")
	}
	if _, err := leaf.cert.Verify(x509.VerifyOptions{Roots: a.pool(), DNSName: "site.example"}); err != nil {
		t.Fatalf("the leaf does not verify with the completed pool: %v", err)
	}
}

// The server sends the wrong intermediates for its leaf, but one of them is
// on the path: pmkisan.gov.in sends GoDaddy's G2 chain and "GoDaddy TLS Root
// CA - R1" cross-signed by G2, for a leaf issued by "R1v1" (its AIA). R1v1's
// own AIA serves a self-signed R1 no root store has. The path is leaf → R1v1
// (fetched) → R1 (cross-signed, as the server sent it) → G2 (a root), which
// Chrome's path builder finds; completed from the fetched certificates
// alone, it was not, and every request failed "unknown authority".
func TestAIA_CompletesWithTheServersIntermediates(t *testing.T) {
	g2 := mkCert(t, caTmpl(1, "Go Daddy Root G2"), nil)
	r1Self := mkCert(t, caTmpl(2, "GoDaddy TLS Root CA - R1"), nil)
	r1Cross := &testCA{key: r1Self.key}
	{
		der, err := x509.CreateCertificate(rand.Reader, caTmpl(3, "GoDaddy TLS Root CA - R1"), g2.cert, &r1Self.key.PublicKey, g2.key)
		if err != nil {
			t.Fatal(err)
		}
		if r1Cross.cert, err = x509.ParseCertificate(der); err != nil {
			t.Fatal(err)
		}
	}
	var srvURL string
	var r1v1Raw []byte
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/r1v1.crt":
			_, _ = w.Write(r1v1Raw)
		case "/r1.crt":
			_, _ = w.Write(r1Self.cert.Raw) // self-signed: no root store has it
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	srvURL = srv.URL
	r1v1T := caTmpl(4, "R1v1")
	r1v1T.IssuingCertificateURL = []string{srvURL + "/r1.crt"}
	r1v1 := mkCert(t, r1v1T, r1Self) // signed by R1's key: verifies under the cross-signed R1 too
	r1v1Raw = r1v1.cert.Raw
	leaf := mkCert(t, &x509.Certificate{
		SerialNumber: big.NewInt(10), Subject: pkix.Name{CommonName: "site.example"}, DNSNames: []string{"site.example"},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour),
		KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		IssuingCertificateURL: []string{srvURL + "/r1v1.crt"},
	}, r1v1)

	roots := x509.NewCertPool()
	roots.AddCert(g2.cert)
	sent := []*x509.Certificate{r1Cross.cert} // what the server sent besides its leaf
	inters := x509.NewCertPool()
	for _, c := range sent {
		inters.AddCert(c)
	}
	_, err := leaf.cert.Verify(x509.VerifyOptions{Roots: roots, Intermediates: inters, DNSName: "site.example"})
	if err == nil {
		t.Fatal("verified without R1v1")
	}
	a := newAIAState()
	a.sysPool = func() (*x509.CertPool, error) { return roots.Clone(), nil }
	asked := ""
	a.sentChain = func(addr string) []*x509.Certificate { asked = addr; return sent }
	if !a.complete(err, "site.example:443") {
		t.Fatal("the chain through the server's cross-signed certificate was not completed")
	}
	if asked != "site.example:443" {
		t.Fatalf("the server's chain was asked of %q", asked)
	}
	if _, err := leaf.cert.Verify(x509.VerifyOptions{Roots: a.pool(), DNSName: "site.example"}); err != nil {
		t.Fatalf("the leaf does not verify with the completed pool: %v", err)
	}
}
