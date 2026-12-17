package db

import (
	"testing"

	"github.com/bbsteel/session-insight/internal/model"
)

func setupChangedFileSearchDB(t *testing.T) *DB {
	t.Helper()
	database, err := Open(t.TempDir())
	if err != nil {
		t.Fatalf("Open() failed: %v", err)
	}
	t.Cleanup(func() { database.Close() })

	insertTestSession(t, database, "codex", "session-handlers")
	insertTestSession(t, database, "codex", "session-search")
	insertTestSession(t, database, "codex", "session-rename")

	if err := database.ReplaceSessionGitEvidence(
		testSessionGitEvidence("session-handlers", "entry-handlers", "internal/server/handlers.go"),
	); err != nil {
		t.Fatalf("store handlers evidence: %v", err)
	}
	if err := database.ReplaceSessionGitEvidence(
		testSessionGitEvidence("session-search", "entry-search", "internal/db/search.go"),
	); err != nil {
		t.Fatalf("store search evidence: %v", err)
	}

	renamed := testSessionGitEvidence("session-rename", "entry-rename", "internal/server/handlers.go")
	renamed.Files[0].Status = model.GitFileRenamed
	renamed.Files[0].OldDisplayPath = "legacy/handlers.go"
	// Local renames can never be exact; the stored assessment must say so.
	renamed.Files[0].StatusAssessment = model.NonExactGitEvidence(model.GitEvidenceEstimated, model.ReasonBaselineNotCaptured)
	if err := database.ReplaceSessionGitEvidence(renamed); err != nil {
		t.Fatalf("store rename evidence: %v", err)
	}

	insertChangeHost(t, database, "host-github-public", "github", "github.example")
	if _, err := database.StoreChangeRequestSnapshot(testChangeRequestSnapshotWrite()); err != nil {
		t.Fatalf("store change request snapshot: %v", err)
	}
	return database
}

func findChangedFileHit(t *testing.T, hits []ChangedFileSearchHit, path string) ChangedFileSearchHit {
	t.Helper()
	for _, hit := range hits {
		if hit.Path == path {
			return hit
		}
	}
	t.Fatalf("path %q missing from %+v", path, hits)
	return ChangedFileSearchHit{}
}

func TestSearchChangedFilesMatchesBasenameAcrossSessions(t *testing.T) {
	database := setupChangedFileSearchDB(t)

	hits, err := database.SearchChangedFiles("handlers.go", 20)
	if err != nil {
		t.Fatalf("SearchChangedFiles: %v", err)
	}
	hit := findChangedFileHit(t, hits, "internal/server/handlers.go")
	if hit.MatchKind != changedFileMatchBasename {
		t.Fatalf("match kind = %q, want %q", hit.MatchKind, changedFileMatchBasename)
	}
	sessions := map[string]bool{}
	for _, session := range hit.Sessions {
		sessions[session.AgentType+"/"+session.SessionID] = true
		if session.EvidenceState == "" {
			t.Fatalf("session %s carries no evidence state", session.SessionID)
		}
	}
	if !sessions["codex/session-handlers"] || !sessions["codex/session-rename"] {
		t.Fatalf("sessions = %v, want both handlers sessions", sessions)
	}
	if len(hit.ChangeRequests) != 0 {
		t.Fatalf("unexpected change requests on a session-only path: %+v", hit.ChangeRequests)
	}
}

func TestSearchChangedFilesRanksExactPathBeforeSubstring(t *testing.T) {
	database := setupChangedFileSearchDB(t)

	hits, err := database.SearchChangedFiles("internal/db/search.go", 20)
	if err != nil {
		t.Fatalf("SearchChangedFiles: %v", err)
	}
	if len(hits) == 0 || hits[0].Path != "internal/db/search.go" || hits[0].MatchKind != changedFileMatchPath {
		t.Fatalf("exact path was not ranked first: %+v", hits)
	}

	substring, err := database.SearchChangedFiles("server/hand", 20)
	if err != nil {
		t.Fatalf("SearchChangedFiles substring: %v", err)
	}
	hit := findChangedFileHit(t, substring, "internal/server/handlers.go")
	if hit.MatchKind != changedFileMatchSubstring {
		t.Fatalf("match kind = %q, want %q", hit.MatchKind, changedFileMatchSubstring)
	}
}

func TestSearchChangedFilesMatchesRenamedPreviousPath(t *testing.T) {
	database := setupChangedFileSearchDB(t)

	hits, err := database.SearchChangedFiles("legacy/handlers.go", 20)
	if err != nil {
		t.Fatalf("SearchChangedFiles: %v", err)
	}
	hit := findChangedFileHit(t, hits, "internal/server/handlers.go")
	var renameSession *ChangedFileSessionMatch
	for index := range hit.Sessions {
		if hit.Sessions[index].SessionID == "session-rename" {
			renameSession = &hit.Sessions[index]
		}
	}
	if renameSession == nil {
		t.Fatalf("rename session missing from %+v", hit.Sessions)
	}
	if renameSession.OldPath != "legacy/handlers.go" {
		t.Fatalf("old path = %q, want legacy/handlers.go", renameSession.OldPath)
	}
	if renameSession.Status != string(model.GitFileRenamed) {
		t.Fatalf("status = %q, want renamed", renameSession.Status)
	}
}

func TestSearchChangedFilesReturnsCachedChangeRequests(t *testing.T) {
	database := setupChangedFileSearchDB(t)

	hits, err := database.SearchChangedFiles("evidence.go", 20)
	if err != nil {
		t.Fatalf("SearchChangedFiles: %v", err)
	}
	hit := findChangedFileHit(t, hits, "internal/evidence.go")
	if len(hit.ChangeRequests) != 1 {
		t.Fatalf("change requests = %+v, want exactly one", hit.ChangeRequests)
	}
	change := hit.ChangeRequests[0]
	if change.DisplayNumber != "42" || change.Title != "Add evidence" {
		t.Fatalf("change request = %+v", change)
	}
	if change.WebURL != "https://github.example/acme/widgets/pull/42" {
		t.Fatalf("web url = %q", change.WebURL)
	}
	if change.CacheState == "" {
		t.Fatal("change request hit carries no cache state")
	}
}

func TestSearchChangedFilesIgnoresBlankNeedleAndHonorsLimit(t *testing.T) {
	database := setupChangedFileSearchDB(t)

	if hits, err := database.SearchChangedFiles("   ", 20); err != nil || hits != nil {
		t.Fatalf("blank needle = (%+v, %v), want (nil, nil)", hits, err)
	}
	hits, err := database.SearchChangedFiles(".go", 1)
	if err != nil {
		t.Fatalf("SearchChangedFiles: %v", err)
	}
	if len(hits) != 1 {
		t.Fatalf("hits = %d, want limit 1", len(hits))
	}
}

func TestSearchChangedFilesTreatsWildcardsLiterally(t *testing.T) {
	database := setupChangedFileSearchDB(t)

	hits, err := database.SearchChangedFiles("%", 20)
	if err != nil {
		t.Fatalf("SearchChangedFiles: %v", err)
	}
	if len(hits) != 0 {
		t.Fatalf("LIKE wildcard matched literally: %+v", hits)
	}
}

func TestUnifiedSearchIndexesExistAfterOpen(t *testing.T) {
	database := setupChangedFileSearchDB(t)

	complete, err := inspectV46Schema(t.Context(), database.Conn())
	if err != nil {
		t.Fatalf("inspect v46 schema: %v", err)
	}
	if !complete {
		t.Fatal("v46 search indexes missing after Open")
	}
	if err := migrateGitAssociationV46(database.Conn()); err != nil {
		t.Fatalf("re-running v46 migration: %v", err)
	}
}
