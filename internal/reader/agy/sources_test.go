package agy

import (
	"path/filepath"
	"testing"

	"github.com/bbsteel/session-insight/internal/model"
	"github.com/bbsteel/session-insight/internal/reader/adaptertest"
)

func TestSourceInventoryKnownRolesAndExcludesGlobals(t *testing.T) {
	root := filepath.Join(t.TempDir(), "antigravity-cli")
	id := "11111111-2222-3333-4444-555555555555"

	fullPath := filepath.Join(root, "brain", id, ".system_generated", "logs", "transcript_full.jsonl")
	compactPath := filepath.Join(root, "brain", id, ".system_generated", "logs", "transcript.jsonl")
	convDB := filepath.Join(root, "conversations", id+".db")
	annPath := filepath.Join(root, "annotations", id+".pbtxt")
	lockPath := filepath.Join(root, "presence", id+".lock")
	globalDB := filepath.Join(root, "conversation_summaries.db")
	historyPath := filepath.Join(root, "history.jsonl")

	adaptertest.MustWrite(t, fullPath, readTestdata(t, "basic.jsonl"))
	adaptertest.MustWrite(t, compactPath, readTestdata(t, "compact.jsonl"))
	adaptertest.MustWrite(t, convDB, "sqlite-placeholder")
	adaptertest.MustWrite(t, annPath, `title:"Example Title"`)
	adaptertest.MustWrite(t, lockPath, "")
	adaptertest.MustWrite(t, globalDB, "global-db-placeholder")
	adaptertest.MustWrite(t, historyPath, "{}\n")

	r := New(root)
	detail, err := r.GetSession(id)
	if err != nil {
		t.Fatalf("GetSession: %v", err)
	}
	if detail.Provenance == nil {
		t.Fatal("missing provenance")
	}

	rolesByPath := map[string]string{}
	for _, s := range detail.Provenance.Sources {
		if s.Role == model.SourceRoleOther {
			t.Errorf("unexpected SourceRoleOther for %s", s.Path)
		}
		rolesByPath[s.Path] = s.Role
	}

	if rolesByPath[fullPath] != model.SourceRolePrimaryTranscript {
		t.Errorf("primary=%q want %q", rolesByPath[fullPath], model.SourceRolePrimaryTranscript)
	}
	if rolesByPath[compactPath] != model.SourceRoleSnapshot {
		t.Errorf("compact=%q want %q", rolesByPath[compactPath], model.SourceRoleSnapshot)
	}
	if rolesByPath[annPath] != model.SourceRoleMetadata {
		t.Errorf("annotation=%q want %q", rolesByPath[annPath], model.SourceRoleMetadata)
	}
	if rolesByPath[convDB] != model.SourceRoleMetadata {
		t.Errorf("convDB=%q want %q", rolesByPath[convDB], model.SourceRoleMetadata)
	}
	for _, excluded := range []string{lockPath, globalDB, historyPath} {
		if _, exists := rolesByPath[excluded]; exists {
			t.Errorf("global/runtime file must not appear in session sources: %s", excluded)
		}
	}
}
