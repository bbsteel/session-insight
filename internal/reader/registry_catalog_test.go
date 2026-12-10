package reader_test

import (
	"database/sql"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"

	"github.com/bbsteel/session-insight/internal/presentation"
	"github.com/bbsteel/session-insight/internal/reader"
	"github.com/bbsteel/session-insight/internal/reader/agy"
	"github.com/bbsteel/session-insight/internal/reader/capability"
	"github.com/bbsteel/session-insight/internal/reader/chrys"
	"github.com/bbsteel/session-insight/internal/reader/claude"
	"github.com/bbsteel/session-insight/internal/reader/codex"
	"github.com/bbsteel/session-insight/internal/reader/copilot"
	"github.com/bbsteel/session-insight/internal/reader/dsh"
	"github.com/bbsteel/session-insight/internal/reader/grok"
	"github.com/bbsteel/session-insight/internal/reader/hermes"
	"github.com/bbsteel/session-insight/internal/reader/imported"
	"github.com/bbsteel/session-insight/internal/reader/opencode"
	"github.com/bbsteel/session-insight/internal/reader/pi"
	"github.com/bbsteel/session-insight/internal/reader/worktreereview"

	_ "github.com/mattn/go-sqlite3"
)

// expectedAgentTypes is the closed set of supported Agents for phase 1.
var expectedAgentTypes = []string{
	"agy", "chrys", "claude", "codex", "copilot", "dsh", "grok", "hermes", "imported", "opencode", "pi", "worktree-review",
}

func TestAgentDefinitionsCatalog(t *testing.T) {
	defs := reader.AgentDefinitions()
	if len(defs) != 12 {
		t.Fatalf("catalog length = %d, want 12: %v", len(defs), agentTypes(defs))
	}

	got := agentTypes(defs)
	sort.Strings(got)
	want := append([]string(nil), expectedAgentTypes...)
	sort.Strings(want)
	if strings.Join(got, ",") != strings.Join(want, ",") {
		t.Fatalf("agent types = %v, want %v", got, want)
	}
}

func TestAgentDefinitionsValidateAndAreComplete(t *testing.T) {
	defs := reader.AgentDefinitions()
	for _, d := range defs {
		if d.DisplayName == "" {
			t.Errorf("%s: empty DisplayName", d.AgentType)
		}
		if d.AdapterRevision < 1 {
			t.Errorf("%s: AdapterRevision=%d", d.AgentType, d.AdapterRevision)
		}
		if errs := capability.ValidateStatic(d); len(errs) != 0 {
			t.Errorf("%s: validation failed: %v", d.AgentType, errs)
		}
		// Exactly ten baseline capabilities.
		if len(d.Capabilities) != 10 {
			t.Errorf("%s: capability count = %d, want 10", d.AgentType, len(d.Capabilities))
		}
		for _, id := range capability.BaselineIDs() {
			if _, ok := d.Capabilities[id]; !ok {
				t.Errorf("%s: missing capability %s", d.AgentType, id)
			}
		}
	}
}

func TestAgentDefinitionLookup(t *testing.T) {
	for _, typ := range expectedAgentTypes {
		d, ok := reader.AgentDefinition(typ)
		if !ok {
			t.Fatalf("AgentDefinition(%q) not found", typ)
		}
		if d.AgentType != typ {
			t.Fatalf("AgentDefinition(%q).AgentType = %q", typ, d.AgentType)
		}
	}
	if _, ok := reader.AgentDefinition("nope"); ok {
		t.Fatal("unknown agent should not be found")
	}
}

func TestResumeCommandDeclarationsBuildNativeIdentity(t *testing.T) {
	tests := []struct {
		agent      string
		executable string
		standard   []string
		unsafe     []string
		model      string
	}{
		{agent: "agy", executable: "agy", standard: []string{"--conversation", "native-id", "--model", "recorded-model"}, unsafe: []string{"--dangerously-skip-permissions", "--conversation", "native-id", "--model", "recorded-model"}, model: "recorded-model"},
		{agent: "claude", executable: "claude", standard: []string{"--resume", "native-id", "--model", "recorded-model"}, unsafe: []string{"--dangerously-skip-permissions", "--resume", "native-id", "--model", "recorded-model"}, model: "recorded-model"},
		{agent: "codex", executable: "codex", standard: []string{"resume", "native-id", "-m", "recorded-model"}, unsafe: []string{"--dangerously-bypass-approvals-and-sandbox", "resume", "native-id", "-m", "recorded-model"}, model: "recorded-model"},
		{agent: "opencode", executable: "opencode", standard: []string{"-s", "native-id"}, unsafe: []string{"--auto", "-s", "native-id"}},
		{agent: "chrys", executable: "chrys", standard: []string{"-s", "native-id"}},
		{agent: "grok", executable: "grok", standard: []string{"--resume", "native-id"}, unsafe: []string{"--always-approve", "--resume", "native-id"}},
		{agent: "hermes", executable: "hermes", standard: []string{"--resume", "native-id"}},
		{agent: "pi", executable: "pi", standard: []string{"--session", "native-id", "--model", "recorded-model"}, model: "recorded-model"},
	}
	for _, tt := range tests {
		t.Run(tt.agent, func(t *testing.T) {
			definition, ok := reader.AgentDefinition(tt.agent)
			if !ok || definition.ResumeCommand == nil {
				t.Fatalf("missing resume declaration for %s", tt.agent)
			}
			if definition.ResumeCommand.Executable != tt.executable {
				t.Fatalf("executable=%q want %q", definition.ResumeCommand.Executable, tt.executable)
			}
			standard, ok := definition.ResumeCommand.BuildResumeArgs("native-id", tt.model, false)
			if !ok || strings.Join(standard, "\x00") != strings.Join(tt.standard, "\x00") {
				t.Fatalf("standard=%q want %q", standard, tt.standard)
			}
			unsafe, supported := definition.ResumeCommand.BuildResumeArgs("native-id", tt.model, true)
			if len(tt.unsafe) == 0 {
				if supported {
					t.Fatalf("unexpected unsafe args %q", unsafe)
				}
				return
			}
			if !supported || strings.Join(unsafe, "\x00") != strings.Join(tt.unsafe, "\x00") {
				t.Fatalf("unsafe=%q want %q", unsafe, tt.unsafe)
			}
		})
	}
}

func TestAgentDefinitionsStableOrder(t *testing.T) {
	a := agentTypes(reader.AgentDefinitions())
	b := agentTypes(reader.AgentDefinitions())
	if strings.Join(a, ",") != strings.Join(b, ",") {
		t.Fatalf("order not stable: %v vs %v", a, b)
	}
	// Sorted by AgentType.
	sorted := append([]string(nil), a...)
	sort.Strings(sorted)
	if strings.Join(a, ",") != strings.Join(sorted, ",") {
		t.Fatalf("catalog not sorted by AgentType: %v", a)
	}
}

func TestDiscoverUsesHermesOverrideWithoutHome(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state.db")
	if err := writeMinimalHermesDB(path); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HERMES_STATE_DB", path)
	t.Setenv("HERMES_DB", "")
	t.Setenv("HERMES_HOME", "")
	t.Setenv("HOME", "")

	for _, source := range reader.Discover() {
		if source.AgentType() == "hermes" {
			return
		}
	}
	t.Fatal("Discover did not initialize Hermes from HERMES_STATE_DB without HOME")
}

func TestDiscoverUsesPiOverrideWithoutHome(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("PI_CODING_AGENT_SESSION_DIR", dir)
	t.Setenv("PI_CODING_AGENT_DIR", "")
	t.Setenv("HOME", "")

	for _, source := range reader.Discover() {
		if source.AgentType() == "pi" {
			return
		}
	}
	t.Fatal("Discover did not initialize Pi from PI_CODING_AGENT_SESSION_DIR without HOME")
}

func TestAgentDefinitionsMatchReaderIdentity(t *testing.T) {
	// Catalog AgentType/DisplayName must match what a constructed reader reports.
	// Paths need not exist for identity methods.
	tmp := t.TempDir()
	type pair struct {
		decl   capability.AgentCapabilities
		reader reader.BaseSessionReader
	}
	// opencode.New needs a real sqlite file; skip construction and only
	// check exported Capabilities vs AgentType constants via other adapters.
	ocDB := filepath.Join(tmp, "opencode-identity.db")
	if err := writeMinimalOpenCodeDB(ocDB); err != nil {
		t.Fatalf("seed opencode db: %v", err)
	}
	ocReader, err := opencode.New(ocDB)
	if err != nil {
		t.Fatalf("opencode.New: %v", err)
	}
	hermesDB := filepath.Join(tmp, "hermes-identity.db")
	if err := writeMinimalHermesDB(hermesDB); err != nil {
		t.Fatalf("seed hermes db: %v", err)
	}
	hermesReader, err := hermes.New(hermesDB)
	if err != nil {
		t.Fatalf("hermes.New: %v", err)
	}

	pairs := []pair{
		{agy.Capabilities(), agy.New(tmp)},
		{claude.Capabilities(), claude.New(tmp)},
		{codex.Capabilities(), codex.New(tmp)},
		{copilot.Capabilities(), copilot.New(tmp)},
		{chrys.Capabilities(), chrys.New(tmp)},
		{grok.Capabilities(), grok.New(tmp)},
		{hermes.Capabilities(), hermesReader},
		{imported.Capabilities(), imported.New(tmp)},
		{opencode.Capabilities(), ocReader},
		{pi.Capabilities(), pi.New(tmp)},
		{dsh.Capabilities(), dsh.New(tmp)},
		{worktreereview.Capabilities(), worktreereview.New(tmp)},
	}
	for _, p := range pairs {
		if p.decl.AgentType != p.reader.AgentType() {
			t.Errorf("decl AgentType %q != reader %q", p.decl.AgentType, p.reader.AgentType())
		}
		if p.decl.DisplayName != p.reader.DisplayName() {
			t.Errorf("%s: decl DisplayName %q != reader %q",
				p.decl.AgentType, p.decl.DisplayName, p.reader.DisplayName())
		}
	}
}

// TestOperationDeclarationsMatchOptionalInterfaces checks delete/terminate/realtime
// claims against optional Go interfaces. Lives outside the leaf capability package
// to avoid import cycles.
func TestOperationDeclarationsMatchOptionalInterfaces(t *testing.T) {
	tmp := t.TempDir()
	// Build one reader per adapter. OpenCode needs a minimal sqlite file.
	ocDB := filepath.Join(tmp, "opencode.db")
	if err := writeMinimalOpenCodeDB(ocDB); err != nil {
		t.Fatalf("seed opencode db: %v", err)
	}
	ocReader, err := opencode.New(ocDB)
	if err != nil {
		t.Fatalf("opencode.New: %v", err)
	}

	readers := map[string]reader.BaseSessionReader{
		"agy":             agy.New(tmp),
		"claude":          claude.New(tmp),
		"codex":           codex.New(tmp),
		"copilot":         copilot.New(tmp),
		"chrys":           chrys.New(tmp),
		"grok":            grok.New(tmp),
		"imported":        imported.New(tmp),
		"opencode":        ocReader,
		"pi":              pi.New(tmp),
		"dsh":             dsh.New(tmp),
		"worktree-review": worktreereview.New(tmp),
	}
	hermesDB := filepath.Join(tmp, "hermes-operation.db")
	if err := writeMinimalHermesDB(hermesDB); err != nil {
		t.Fatalf("seed hermes operation db: %v", err)
	}
	hermesReader, err := hermes.New(hermesDB)
	if err != nil {
		t.Fatalf("hermes.New: %v", err)
	}
	readers["hermes"] = hermesReader

	for _, def := range reader.AgentDefinitions() {
		r, ok := readers[def.AgentType]
		if !ok {
			t.Fatalf("no test reader for %s", def.AgentType)
		}

		del := def.Capabilities[capability.CapabilityDelete]
		if del.State == capability.CapabilityExact {
			if _, ok := r.(reader.SessionDeleter); !ok {
				t.Errorf("%s: delete=exact but reader does not implement SessionDeleter", def.AgentType)
			}
		}

		term := def.Capabilities[capability.CapabilityTerminate]
		if term.State == capability.CapabilityExact {
			if _, ok := r.(reader.SessionProcessFinder); !ok {
				t.Errorf("%s: terminate=exact but reader does not implement SessionProcessFinder", def.AgentType)
			}
		}
		if term.State == capability.CapabilityEstimated {
			t.Errorf("%s: terminate=estimated is forbidden", def.AgentType)
		}

		rt := def.Capabilities[capability.CapabilityRealtime]
		if rt.State == capability.CapabilityExact || rt.State == capability.CapabilityEstimated {
			if _, ok := r.(reader.LiveRevisionProvider); !ok {
				t.Errorf("%s: realtime=%s but reader does not implement LiveRevisionProvider",
					def.AgentType, rt.State)
			}
		}
	}
}

// TestCatalogMatrixDump prints the catalog capability matrix for evidence capture.
// Always asserts; also writes a human-readable dump when CAPABILITY_MATRIX_OUT is set.
func TestCatalogMatrixDump(t *testing.T) {
	var b strings.Builder
	b.WriteString("agent_type\tcapability\tstate\treason_code\n")
	for _, def := range reader.AgentDefinitions() {
		for _, id := range capability.BaselineIDs() {
			d := def.Capabilities[id]
			fmt.Fprintf(&b, "%s\t%s\t%s\t%s\n", def.AgentType, id, d.State, d.ReasonCode)
		}
	}
	matrix := b.String()
	// Structural proof of catalog content.
	lines := strings.Split(strings.TrimSpace(matrix), "\n")
	// Header plus every declared capability for every registered Agent.
	expectedLines := 1 + len(reader.AgentDefinitions())*len(capability.BaselineIDs())
	if len(lines) != expectedLines {
		t.Fatalf("matrix lines = %d, want %d", len(lines), expectedLines)
	}
	if out := os.Getenv("CAPABILITY_MATRIX_OUT"); out != "" {
		if err := os.WriteFile(out, []byte(matrix), 0o644); err != nil {
			t.Fatalf("write matrix: %v", err)
		}
		t.Logf("wrote capability matrix to %s", out)
	}
	t.Log("\n" + matrix)
}

func TestRegisteredAgentDefinitionsPresentationsConform(t *testing.T) {
	defs := reader.RegisteredAgentDefinitions()
	if len(defs) != 12 {
		t.Fatalf("registered catalog length=%d want 12", len(defs))
	}
	legacy := map[string]bool{"claude": true, "chrys": true, "grok": true}
	for _, def := range defs {
		def := def
		agentType := def.Capabilities.AgentType
		t.Run(agentType, func(t *testing.T) {
			if def.Presentation.AgentType != agentType {
				t.Errorf("presentation AgentType=%q", def.Presentation.AgentType)
			}
			presentation.AssertConformance(t, def.Presentation)
			if reader.UsesDeclarationResolver(agentType) {
				t.Error("Slice B must keep UsesDeclarationResolver false")
			}
			if legacy[agentType] {
				if def.MigrationState != presentation.MigrationLegacyUnverified {
					t.Errorf("migration_state=%q want legacy_unverified", def.MigrationState)
				}
				resolved := presentation.Resolve(def.Presentation)
				if resolved.State != presentation.StateNeutral {
					t.Errorf("Slice B declaration state=%s; legacy styles stay on profileFor", resolved.State)
				}
				return
			}
			if def.MigrationState != "" {
				t.Errorf("unexpected migration_state %q", def.MigrationState)
			}
			if agentType == "imported" {
				if def.Presentation.ProfileID != presentation.ProfileNeutralV1 {
					t.Errorf("profile_id=%s want %s", def.Presentation.ProfileID, presentation.ProfileNeutralV1)
				}
				resolved := presentation.Resolve(def.Presentation)
				if resolved.FallbackReasonCode != presentation.ReasonNonNativeSource {
					t.Errorf("fallback reason=%s", resolved.FallbackReasonCode)
				}
			}
		})
	}
}

func TestAgentDefinitionsProjectsRegisteredCapabilities(t *testing.T) {
	caps := reader.AgentDefinitions()
	registered := reader.RegisteredAgentDefinitions()
	if len(caps) != len(registered) {
		t.Fatalf("AgentDefinitions=%d Registered=%d", len(caps), len(registered))
	}
	for i := range caps {
		if caps[i].AgentType != registered[i].Capabilities.AgentType {
			t.Fatalf("projection mismatch at %d: %s vs %s", i, caps[i].AgentType, registered[i].Capabilities.AgentType)
		}
	}
}

func agentTypes(defs []capability.AgentCapabilities) []string {
	out := make([]string, len(defs))
	for i, d := range defs {
		out[i] = d.AgentType
	}
	return out
}

func writeMinimalOpenCodeDB(path string) error {
	// Minimal schema so opencode.New can open and Ping the file.
	db, err := sql.Open("sqlite3", path)
	if err != nil {
		return err
	}
	defer db.Close()
	_, err = db.Exec(`
CREATE TABLE IF NOT EXISTS session (
  id text PRIMARY KEY,
  directory text NOT NULL DEFAULT '',
  title text NOT NULL DEFAULT '',
  time_created integer NOT NULL DEFAULT 0,
  time_updated integer NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS message (
  id text PRIMARY KEY,
  session_id text NOT NULL,
  time_created integer NOT NULL DEFAULT 0,
  data text NOT NULL DEFAULT ''
);
`)
	return err
}

func writeMinimalHermesDB(path string) error {
	db, err := sql.Open("sqlite3", path)
	if err != nil {
		return err
	}
	defer db.Close()
	_, err = db.Exec(`
CREATE TABLE IF NOT EXISTS sessions (id text PRIMARY KEY);
CREATE TABLE IF NOT EXISTS messages (id integer PRIMARY KEY, session_id text, role text, content text);
`)
	return err
}
