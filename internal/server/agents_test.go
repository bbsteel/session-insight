package server

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/bbsteel/session-insight/internal/model"
	"github.com/bbsteel/session-insight/internal/presentation"
	"github.com/bbsteel/session-insight/internal/reader"
	"github.com/bbsteel/session-insight/internal/reader/capability"
)

func TestHandleListAgentsReturnsFullCatalog(t *testing.T) {
	// No discovered readers: every catalog Agent must still appear.
	srv := New(nil, nil)

	req := httptest.NewRequest("GET", "/api/agents", nil)
	w := httptest.NewRecorder()
	srv.Mux.ServeHTTP(w, req)

	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, body %s", w.Code, w.Body.String())
	}

	var agents []AgentInfo
	if err := json.NewDecoder(w.Body).Decode(&agents); err != nil {
		t.Fatalf("decode: %v", err)
	}

	defs := reader.AgentDefinitions()
	if len(agents) != len(defs) {
		t.Fatalf("agents = %d, want %d catalog entries", len(agents), len(defs))
	}
	if len(agents) != 12 {
		t.Fatalf("want 12 agents, got %d", len(agents))
	}

	byType := map[string]AgentInfo{}
	for _, a := range agents {
		byType[a.Type] = a
		if a.Discovered {
			t.Errorf("%s: discovered=true with no readers", a.Type)
		}
		if a.SessionCount != 0 {
			t.Errorf("%s: session_count=%d want 0 when not discovered", a.Type, a.SessionCount)
		}
		if a.DisplayName == "" {
			t.Errorf("%s: empty display_name", a.Type)
		}
		if a.AdapterRevision < 1 {
			t.Errorf("%s: adapter_revision=%d", a.Type, a.AdapterRevision)
		}
		if len(a.Capabilities) != 10 {
			t.Errorf("%s: capabilities=%d want 10", a.Type, len(a.Capabilities))
		}
		// can_delete / can_terminate must match the declaration, not discovery.
		wantDel := a.Capabilities[capability.CapabilityDelete].State == capability.CapabilityExact
		if a.CanDelete != wantDel {
			t.Errorf("%s: can_delete=%v want %v", a.Type, a.CanDelete, wantDel)
		}
		wantTerm := a.Capabilities[capability.CapabilityTerminate].State == capability.CapabilityExact
		if a.CanTerminate != wantTerm {
			t.Errorf("%s: can_terminate=%v want %v", a.Type, a.CanTerminate, wantTerm)
		}
		// Static declarations must not use missing.
		for id, decl := range a.Capabilities {
			if decl.State == capability.CapabilityMissing {
				t.Errorf("%s.%s: static missing forbidden", a.Type, id)
			}
			if decl.State != capability.CapabilityExact && decl.ReasonCode == "" {
				t.Errorf("%s.%s: non-exact needs reason_code", a.Type, id)
			}
		}
	}

	// Spot-check known non-exact declarations.
	if got := byType["copilot"].Capabilities[capability.CapabilityResume]; got.State != capability.CapabilityUnsupported {
		t.Errorf("copilot.resume state = %s", got.State)
	}
	if got := byType["chrys"].Capabilities[capability.CapabilityTerminate]; got.State != capability.CapabilityUnsupported {
		t.Errorf("chrys.terminate state = %s", got.State)
	}
	if got := byType["grok"].Capabilities[capability.CapabilitySubtasks]; got.State != capability.CapabilityExact {
		t.Errorf("grok.subtasks state = %s, want exact", got.State)
	}
	if got := byType["pi"].Capabilities[capability.CapabilitySubtasks]; got.State != capability.CapabilityNotApplicable {
		t.Errorf("pi.subtasks state = %s, want not_applicable", got.State)
	}
	// Pi exposes no exact PID: its transcript descriptor is closed between
	// writes, so terminate cannot be offered (delete stays exact, guarded by
	// SessionRunning).
	if got := byType["pi"].Capabilities[capability.CapabilityTerminate]; got.State != capability.CapabilityUnsupported {
		t.Errorf("pi.terminate state = %s, want unsupported", got.State)
	}
	if byType["pi"].CanTerminate {
		t.Error("pi.can_terminate = true, want false")
	}
	if !byType["pi"].CanDelete {
		t.Error("pi.can_delete = false, want true")
	}
	if got := byType["agy"].Capabilities[capability.CapabilityResume]; got.State != capability.CapabilityExact {
		t.Errorf("agy.resume state = %s, want exact", got.State)
	}
	if got := byType["agy"].Capabilities[capability.CapabilityDelete]; got.State != capability.CapabilityUnsupported {
		t.Errorf("agy.delete state = %s, want unsupported", got.State)
	}
	if byType["agy"].CanDelete || byType["agy"].CanTerminate {
		t.Errorf("agy can_delete=%v can_terminate=%v, want both false", byType["agy"].CanDelete, byType["agy"].CanTerminate)
	}
	// Imported copies are read-only bundle snapshots: no delete, no terminate.
	if imp, ok := byType["imported"]; !ok {
		t.Error("imported missing from catalog")
	} else if imp.CanDelete || imp.CanTerminate {
		t.Errorf("imported can_delete=%v can_terminate=%v, want both false", imp.CanDelete, imp.CanTerminate)
	}

	for _, a := range agents {
		if a.TerminalPresentation.State != presentation.StateNeutral {
			t.Errorf("%s: terminal_presentation.state=%s want neutral", a.Type, a.TerminalPresentation.State)
		}
		if a.TerminalPresentation.SchemaVersion != presentation.SchemaVersion {
			t.Errorf("%s: schema_version=%d", a.Type, a.TerminalPresentation.SchemaVersion)
		}
		if a.TerminalPresentation.ApplicableFeatureCount != 20 {
			t.Errorf("%s: applicable_feature_count=%d want 20", a.Type, a.TerminalPresentation.ApplicableFeatureCount)
		}
		if a.TerminalPresentation.VerifiedFeatureCount != 0 {
			t.Errorf("%s: verified_feature_count=%d want 0 in Slice B", a.Type, a.TerminalPresentation.VerifiedFeatureCount)
		}
		switch a.Type {
		case "claude", "chrys", "grok":
			if a.MigrationState != presentation.MigrationLegacyUnverified {
				t.Errorf("%s: migration_state=%q want legacy_unverified", a.Type, a.MigrationState)
			}
		case "imported":
			if a.MigrationState != "" {
				t.Errorf("imported migration_state=%q", a.MigrationState)
			}
			if a.TerminalPresentation.FallbackReasonCode != presentation.ReasonNonNativeSource {
				t.Errorf("imported fallback reason=%s", a.TerminalPresentation.FallbackReasonCode)
			}
			if a.TerminalPresentation.ProfileID != presentation.ProfileNeutralV1 {
				t.Errorf("imported profile_id=%s", a.TerminalPresentation.ProfileID)
			}
		default:
			if a.MigrationState != "" {
				t.Errorf("%s: unexpected migration_state %q", a.Type, a.MigrationState)
			}
		}
	}
}

func TestHandleListAgentsMarksDiscoveredAndCountsSessions(t *testing.T) {
	rd := &stubReader{
		agentType: "claude",
		sessions: []model.Session{
			{ID: "a", AgentType: "claude"},
			{ID: "b", AgentType: "claude"},
			{ID: "child", AgentType: "claude", IsSubagent: true},
		},
	}
	srv := New(nil, []reader.BaseSessionReader{rd})

	req := httptest.NewRequest("GET", "/api/agents", nil)
	w := httptest.NewRecorder()
	srv.Mux.ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d", w.Code)
	}

	var agents []AgentInfo
	if err := json.NewDecoder(w.Body).Decode(&agents); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(agents) != 12 {
		t.Fatalf("catalog length = %d, want 12", len(agents))
	}

	var claude *AgentInfo
	var othersDiscovered int
	for i := range agents {
		a := &agents[i]
		if a.Type == "claude" {
			claude = a
			continue
		}
		if a.Discovered {
			othersDiscovered++
		}
	}
	if claude == nil {
		t.Fatal("claude missing from catalog")
		return
	}
	if !claude.Discovered {
		t.Error("claude should be discovered")
	}
	if claude.SessionCount != 2 {
		t.Errorf("claude session_count = %d, want 2 (subagent excluded)", claude.SessionCount)
	}
	if othersDiscovered != 0 {
		t.Errorf("only claude reader registered; other discovered count = %d", othersDiscovered)
	}
	if !claude.CanDelete {
		t.Error("claude can_delete should be true from declaration")
	}
}

// listErrReader is discovered but fails ListSessions — catalog must still
// return the Agent as discovered with session_count 0 (not invent data).
type listErrReader struct {
	stubReader
	err error
}

func (r *listErrReader) ListSessions() ([]model.Session, error) {
	return nil, r.err
}

func TestHandleListAgentsListSessionsErrorKeepsDiscovered(t *testing.T) {
	rd := &listErrReader{
		stubReader: stubReader{agentType: "claude"},
		err:        fmt.Errorf("boom"),
	}
	srv := New(nil, []reader.BaseSessionReader{rd})

	req := httptest.NewRequest("GET", "/api/agents", nil)
	w := httptest.NewRecorder()
	srv.Mux.ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d", w.Code)
	}
	var agents []AgentInfo
	if err := json.NewDecoder(w.Body).Decode(&agents); err != nil {
		t.Fatal(err)
	}
	for _, a := range agents {
		if a.Type != "claude" {
			continue
		}
		if !a.Discovered {
			t.Error("claude should remain discovered after ListSessions error")
		}
		if a.SessionCount != 0 {
			t.Errorf("session_count = %d after list error, want 0", a.SessionCount)
		}
		return
	}
	t.Fatal("claude missing")
}

func TestHandleListAgentsStableOrder(t *testing.T) {
	srv := New(nil, nil)
	req := httptest.NewRequest("GET", "/api/agents", nil)

	w1 := httptest.NewRecorder()
	srv.Mux.ServeHTTP(w1, req)
	w2 := httptest.NewRecorder()
	srv.Mux.ServeHTTP(w2, req)

	var a, b []AgentInfo
	if err := json.NewDecoder(w1.Body).Decode(&a); err != nil {
		t.Fatal(err)
	}
	if err := json.NewDecoder(w2.Body).Decode(&b); err != nil {
		t.Fatal(err)
	}
	if len(a) != len(b) {
		t.Fatalf("length mismatch")
	}
	for i := range a {
		if a[i].Type != b[i].Type {
			t.Fatalf("order not stable at %d: %s vs %s", i, a[i].Type, b[i].Type)
		}
	}
	// Sorted by agent type ascending (matches AgentDefinitions).
	for i := 1; i < len(a); i++ {
		if a[i-1].Type > a[i].Type {
			t.Fatalf("not sorted: %s before %s", a[i-1].Type, a[i].Type)
		}
	}
}
