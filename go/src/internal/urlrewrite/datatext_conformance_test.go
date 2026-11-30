package urlrewrite

import (
	"testing"

	"github.com/yovico/cyrano/internal/specoracle"
)

// spec Attrs.dataText, for every destination and none.
func TestSpecConformance_DataText(t *testing.T) {
	oracle := specoracle.Need(t)
	for _, d := range []Dest{"", DestScript, DestStyle, DestFrame, DestInert, DestImageSet, DestModuleWorker, DestCred, DestScriptCred, DestStyleCred, DestAnon} {
		name := string(d)
		if name == "" {
			name = "-"
		}
		want, _, err := oracle.Ask("datatext", name)
		if err != nil {
			t.Fatalf("oracle: %v", err)
		}
		got := DataText(d)
		if got == "" {
			got = "-"
		}
		if got != want {
			t.Errorf("DataText(%q) = %s, spec %s", name, got, want)
		}
	}
}
