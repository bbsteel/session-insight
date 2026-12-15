//go:build sqlite_fts5

package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/bbsteel/session-insight/internal/changehost"
	"github.com/bbsteel/session-insight/internal/db"
)

func TestClassifyUnifiedQueryDetectsScopes(t *testing.T) {
	registry := changehost.NewDefaultRegistry()
	cases := []struct {
		name           string
		query          string
		scope          string
		wantScopes     []string
		wantNeedle     string
		wantNumber     string
		wantSlug       string
		wantNormalized string
	}{
		{
			name:       "plain text runs every source",
			query:      "performance regression",
			wantScopes: []string{unifiedScopeText, unifiedScopeFile, unifiedScopeChange},
			wantNeedle: "performance regression",
		},
		{
			name:       "basename runs every source",
			query:      "handlers.go",
			wantScopes: []string{unifiedScopeText, unifiedScopeFile, unifiedScopeChange},
			wantNeedle: "handlers.go",
		},
		{
			name:       "path with separator runs every source",
			query:      "internal/server",
			wantScopes: []string{unifiedScopeText, unifiedScopeFile, unifiedScopeChange},
			wantNeedle: "internal/server",
		},
		{
			name:       "bare number addresses a change request",
			query:      "42",
			wantScopes: []string{unifiedScopeText, unifiedScopeFile, unifiedScopeChange},
			wantNeedle: "42",
			wantNumber: "42",
		},
		{
			name:       "hash number addresses a change request",
			query:      "#42",
			wantScopes: []string{unifiedScopeText, unifiedScopeFile, unifiedScopeChange},
			wantNeedle: "#42",
			wantNumber: "42",
		},
		{
			name:       "gitlab bang number addresses a change request",
			query:      "!17",
			wantScopes: []string{unifiedScopeText, unifiedScopeFile, unifiedScopeChange},
			wantNeedle: "!17",
			wantNumber: "17",
		},
		{
			name:       "slug and number scopes the repository",
			query:      "acme/widgets#42",
			wantScopes: []string{unifiedScopeText, unifiedScopeFile, unifiedScopeChange},
			wantNeedle: "acme/widgets#42",
			wantNumber: "42",
			wantSlug:   "acme/widgets",
		},
		{
			name:           "hosted url normalizes through the registry",
			query:          "https://github.com/acme/widgets/pull/42",
			wantScopes:     []string{unifiedScopeText, unifiedScopeFile, unifiedScopeChange},
			wantNeedle:     "https://github.com/acme/widgets/pull/42",
			wantNumber:     "42",
			wantSlug:       "acme/widgets",
			wantNormalized: "https://github.com/acme/widgets/pull/42",
		},
		{
			name:       "file prefix forces file search only",
			query:      "file:42",
			wantScopes: []string{unifiedScopeFile},
			wantNeedle: "42",
		},
		{
			name:       "pr prefix forces change search only",
			query:      "pr:handlers",
			wantScopes: []string{unifiedScopeChange},
			wantNeedle: "handlers",
		},
		{
			name:       "text prefix forces full-text only",
			query:      "text:handlers.go",
			wantScopes: []string{unifiedScopeText},
			wantNeedle: "handlers.go",
		},
		{
			name:       "explicit scope parameter wins",
			query:      "handlers.go",
			scope:      unifiedScopeFile,
			wantScopes: []string{unifiedScopeFile},
			wantNeedle: "handlers.go",
		},
		{
			name:       "unknown scope degrades to all",
			query:      "handlers.go",
			scope:      "nonsense",
			wantScopes: []string{unifiedScopeText, unifiedScopeFile, unifiedScopeChange},
			wantNeedle: "handlers.go",
		},
	}

	for _, test := range cases {
		t.Run(test.name, func(t *testing.T) {
			intent := classifyUnifiedQuery(test.query, test.scope, registry)
			if len(intent.Scopes) != len(test.wantScopes) {
				t.Fatalf("scopes = %v, want %v", intent.Scopes, test.wantScopes)
			}
			for index, want := range test.wantScopes {
				if intent.Scopes[index] != want {
					t.Fatalf("scopes = %v, want %v", intent.Scopes, test.wantScopes)
				}
			}
			if intent.Needle != test.wantNeedle {
				t.Fatalf("needle = %q, want %q", intent.Needle, test.wantNeedle)
			}
			if intent.DisplayNumber != test.wantNumber {
				t.Fatalf("display number = %q, want %q", intent.DisplayNumber, test.wantNumber)
			}
			if intent.RepositorySlug != test.wantSlug {
				t.Fatalf("repository slug = %q, want %q", intent.RepositorySlug, test.wantSlug)
			}
			if intent.NormalizedURL != test.wantNormalized {
				t.Fatalf("normalized url = %q, want %q", intent.NormalizedURL, test.wantNormalized)
			}
		})
	}
}

func TestHandleUnifiedSearchReturnsGroupedEmptyResponse(t *testing.T) {
	database, err := db.Open(t.TempDir())
	if err != nil {
		t.Fatalf("Open db: %v", err)
	}
	defer database.Close()
	srv := New(database, nil)

	req := httptest.NewRequest("GET", "/api/search/unified?q=", nil)
	w := httptest.NewRecorder()
	srv.Mux.ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", w.Code)
	}
	var response unifiedSearchResponse
	if err := json.NewDecoder(w.Body).Decode(&response); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if response.Sessions == nil || response.Files == nil || response.Changes == nil {
		t.Fatalf("groups must be empty arrays, got %+v", response)
	}
	if len(response.Sessions) != 0 || len(response.Files) != 0 || len(response.Changes) != 0 {
		t.Fatalf("expected empty groups, got %+v", response)
	}
}

func TestHandleUnifiedSearchIncludesSessionHits(t *testing.T) {
	database, err := db.Open(t.TempDir())
	if err != nil {
		t.Fatalf("Open db: %v", err)
	}
	defer database.Close()
	if err := database.UpsertTurns("claude", "session-1", []db.TurnText{
		{TurnIndex: 0, Role: "user", Content: "please refactor the unified search handler"},
	}, 1); err != nil {
		t.Fatalf("UpsertTurns: %v", err)
	}
	srv := New(database, nil)

	req := httptest.NewRequest("GET", "/api/search/unified?q=unified+search", nil)
	w := httptest.NewRecorder()
	srv.Mux.ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", w.Code)
	}
	var response unifiedSearchResponse
	if err := json.NewDecoder(w.Body).Decode(&response); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(response.Sessions) != 1 || response.Sessions[0].SessionID != "session-1" {
		t.Fatalf("sessions = %+v, want session-1", response.Sessions)
	}
	if len(response.Scopes) != 3 {
		t.Fatalf("scopes = %v, want every source for an unscoped query", response.Scopes)
	}
}

func TestHandleUnifiedSearchReportsChangeReferenceForUncachedChange(t *testing.T) {
	database, err := db.Open(t.TempDir())
	if err != nil {
		t.Fatalf("Open db: %v", err)
	}
	defer database.Close()
	srv := New(database, nil)

	req := httptest.NewRequest("GET", "/api/search/unified?q=https%3A%2F%2Fgithub.com%2Facme%2Fwidgets%2Fpull%2F4242", nil)
	w := httptest.NewRecorder()
	srv.Mux.ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", w.Code)
	}
	var response unifiedSearchResponse
	if err := json.NewDecoder(w.Body).Decode(&response); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if response.ChangeReference != "https://github.com/acme/widgets/pull/4242" {
		t.Fatalf("change reference = %q, want the query text", response.ChangeReference)
	}
	if len(response.Changes) != 0 {
		t.Fatalf("changes = %+v, want none for an empty cache", response.Changes)
	}

	textReq := httptest.NewRequest("GET", "/api/search/unified?q=performance", nil)
	textResponse := httptest.NewRecorder()
	srv.Mux.ServeHTTP(textResponse, textReq)
	var plain unifiedSearchResponse
	if err := json.NewDecoder(textResponse.Body).Decode(&plain); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if plain.ChangeReference != "" {
		t.Fatalf("free-text query reported change reference %q", plain.ChangeReference)
	}

	// Number-only references are cache-only: the lookup dialog resolves URLs.
	numberReq := httptest.NewRequest("GET", "/api/search/unified?q=acme%2Fwidgets%234242", nil)
	numberResponse := httptest.NewRecorder()
	srv.Mux.ServeHTTP(numberResponse, numberReq)
	var numbered unifiedSearchResponse
	if err := json.NewDecoder(numberResponse.Body).Decode(&numbered); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if numbered.ChangeReference != "" {
		t.Fatalf("number reference offered a resolve action: %q", numbered.ChangeReference)
	}
}

func TestSortSessionsByRecencyPutsMetadataFirstThenNewest(t *testing.T) {
	sessions := []sessionSearchResult{
		{SessionID: "old-text", MatchKind: db.SearchHitTurnText, UpdatedAt: "2026-01-01T00:00:00Z"},
		{SessionID: "new-text", MatchKind: db.SearchHitTurnText, UpdatedAt: "2026-12-01T00:00:00Z"},
		{SessionID: "metadata", MatchKind: db.SearchHitMetadata, UpdatedAt: "2026-02-01T00:00:00Z"},
	}
	sorted := sortSessionsByRecency(sessions)
	if sorted[0].SessionID != "metadata" {
		t.Fatalf("first = %q, want the metadata hit", sorted[0].SessionID)
	}
	if sorted[1].SessionID != "new-text" || sorted[2].SessionID != "old-text" {
		t.Fatalf("transcript hits = %q, %q; want newest first", sorted[1].SessionID, sorted[2].SessionID)
	}
	if sessions[0].SessionID != "old-text" {
		t.Fatal("sorting must not mutate the search order")
	}
}

func TestHandleUnifiedSearchReportsHitSourceAndReferenceQuery(t *testing.T) {
	database, err := db.Open(t.TempDir())
	if err != nil {
		t.Fatalf("Open db: %v", err)
	}
	defer database.Close()
	if err := database.UpsertTurns("claude", "session-1", []db.TurnText{
		{TurnIndex: 0, Role: "user", Content: "please refactor the unified search handler"},
	}, 1); err != nil {
		t.Fatalf("UpsertTurns: %v", err)
	}
	srv := New(database, nil)

	req := httptest.NewRequest("GET", "/api/search/unified?q=unified+search", nil)
	w := httptest.NewRecorder()
	srv.Mux.ServeHTTP(w, req)
	var response unifiedSearchResponse
	if err := json.NewDecoder(w.Body).Decode(&response); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(response.Sessions) != 1 {
		t.Fatalf("sessions = %+v, want one", response.Sessions)
	}
	if response.Sessions[0].MatchKind != db.SearchHitTurnText {
		t.Fatalf("match kind = %q, want %q", response.Sessions[0].MatchKind, db.SearchHitTurnText)
	}
	if response.ReferenceQuery {
		t.Fatal("free-text query must not report a change reference")
	}
}

func TestHandleUnifiedSearchFileScopeSkipsSessionSearch(t *testing.T) {
	database, err := db.Open(t.TempDir())
	if err != nil {
		t.Fatalf("Open db: %v", err)
	}
	defer database.Close()
	if err := database.UpsertTurns("claude", "session-1", []db.TurnText{
		{TurnIndex: 0, Role: "user", Content: "touched handlers.go today"},
	}, 1); err != nil {
		t.Fatalf("UpsertTurns: %v", err)
	}
	srv := New(database, nil)

	req := httptest.NewRequest("GET", "/api/search/unified?q=file:handlers.go", nil)
	w := httptest.NewRecorder()
	srv.Mux.ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", w.Code)
	}
	var response unifiedSearchResponse
	if err := json.NewDecoder(w.Body).Decode(&response); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(response.Scopes) != 1 || response.Scopes[0] != unifiedScopeFile {
		t.Fatalf("scopes = %v, want [%s]", response.Scopes, unifiedScopeFile)
	}
	if len(response.Sessions) != 0 {
		t.Fatalf("sessions = %+v, want none for an explicit file scope", response.Sessions)
	}
}
