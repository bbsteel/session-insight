package db

import (
	"testing"
)

func setupChangeRequestSearchDB(t *testing.T) *DB {
	t.Helper()
	database, err := Open(t.TempDir())
	if err != nil {
		t.Fatalf("Open() failed: %v", err)
	}
	t.Cleanup(func() { database.Close() })

	insertChangeHost(t, database, "host-github-public", "github", "github.example")
	if _, err := database.StoreChangeRequestSnapshot(testChangeRequestSnapshotWrite()); err != nil {
		t.Fatalf("store change request snapshot: %v", err)
	}
	return database
}

func TestSearchChangeRequestsByURL(t *testing.T) {
	database := setupChangeRequestSearchDB(t)

	hits, err := database.SearchChangeRequests(ChangeRequestSearchQuery{
		NormalizedURL: "https://github.example/acme/widgets/pull/42",
		Limit:         10,
	})
	if err != nil {
		t.Fatalf("SearchChangeRequests: %v", err)
	}
	if len(hits) != 1 {
		t.Fatalf("hits = %+v, want exactly one", hits)
	}
	hit := hits[0]
	if hit.MatchedOn != changeRequestMatchURL {
		t.Fatalf("matched on = %q, want %q", hit.MatchedOn, changeRequestMatchURL)
	}
	if hit.DisplayNumber != "42" || hit.Title != "Add evidence" || hit.Provider != "github" {
		t.Fatalf("hit = %+v", hit)
	}
	if hit.RepositorySlug != "acme/widgets" {
		t.Fatalf("repository slug = %q", hit.RepositorySlug)
	}
	if hit.CacheState == "" {
		t.Fatal("hit carries no cache state")
	}
}

func TestSearchChangeRequestsByDisplayNumberAndSlug(t *testing.T) {
	database := setupChangeRequestSearchDB(t)

	hits, err := database.SearchChangeRequests(ChangeRequestSearchQuery{DisplayNumber: "42", Limit: 10})
	if err != nil {
		t.Fatalf("SearchChangeRequests: %v", err)
	}
	if len(hits) != 1 || hits[0].MatchedOn != changeRequestMatchDisplayNumber {
		t.Fatalf("number hits = %+v", hits)
	}

	scoped, err := database.SearchChangeRequests(ChangeRequestSearchQuery{
		DisplayNumber: "42", RepositorySlug: "acme/widgets", Limit: 10,
	})
	if err != nil {
		t.Fatalf("SearchChangeRequests scoped: %v", err)
	}
	if len(scoped) != 1 {
		t.Fatalf("scoped hits = %+v, want one", scoped)
	}

	other, err := database.SearchChangeRequests(ChangeRequestSearchQuery{
		DisplayNumber: "42", RepositorySlug: "acme/other", Limit: 10,
	})
	if err != nil {
		t.Fatalf("SearchChangeRequests other slug: %v", err)
	}
	if len(other) != 0 {
		t.Fatalf("foreign repository hits = %+v, want none", other)
	}
}

func TestSearchChangeRequestsByTitle(t *testing.T) {
	database := setupChangeRequestSearchDB(t)

	hits, err := database.SearchChangeRequests(ChangeRequestSearchQuery{Text: "evidence", Limit: 10})
	if err != nil {
		t.Fatalf("SearchChangeRequests: %v", err)
	}
	if len(hits) != 1 || hits[0].MatchedOn != changeRequestMatchTitle {
		t.Fatalf("title hits = %+v", hits)
	}

	none, err := database.SearchChangeRequests(ChangeRequestSearchQuery{Text: "no-such-title", Limit: 10})
	if err != nil {
		t.Fatalf("SearchChangeRequests miss: %v", err)
	}
	if len(none) != 0 {
		t.Fatalf("unmatched title hits = %+v", none)
	}
}

func TestSearchChangeRequestsCountsCreationSessions(t *testing.T) {
	database := setupChangeRequestSearchDB(t)
	insertTestSession(t, database, "codex", "creator-session")
	if _, err := database.Conn().Exec(`
		INSERT INTO session_change_request_creation_indexes(agent_type, session_id, source_revision, indexed_at)
		VALUES ('codex','creator-session','source-revision','2026-08-11T00:00:00Z')`); err != nil {
		t.Fatalf("insert creation index: %v", err)
	}
	if _, err := database.Conn().Exec(`
		INSERT INTO session_change_request_creation_evidence(
			evidence_id, agent_type, session_id, provider, display_origin,
			target_repository_slug, display_number, normalized_url, command_kind,
			tool_name, event_id, turn_index, recorded_at, source_revision
		) VALUES ('creation-1','codex','creator-session','github','https://github.example',
			'acme/widgets','42','https://github.example/acme/widgets/pull/42','github_cli_pr_create',
			'Bash','event-1',3,'2026-08-11T00:00:00Z','source-revision')`); err != nil {
		t.Fatalf("insert creation evidence: %v", err)
	}

	hits, err := database.SearchChangeRequests(ChangeRequestSearchQuery{DisplayNumber: "42", Limit: 10})
	if err != nil {
		t.Fatalf("SearchChangeRequests: %v", err)
	}
	if len(hits) != 1 {
		t.Fatalf("hits = %+v", hits)
	}
	if hits[0].CreationSessions != 1 {
		t.Fatalf("creation sessions = %d, want 1", hits[0].CreationSessions)
	}
	if hits[0].LinkedSessions != 0 {
		t.Fatalf("linked sessions = %d, want 0", hits[0].LinkedSessions)
	}
}

func TestSearchChangeRequestsIgnoresEmptyQuery(t *testing.T) {
	database := setupChangeRequestSearchDB(t)

	hits, err := database.SearchChangeRequests(ChangeRequestSearchQuery{Limit: 10})
	if err != nil {
		t.Fatalf("SearchChangeRequests: %v", err)
	}
	if hits != nil {
		t.Fatalf("empty query hits = %+v, want nil", hits)
	}
}
