package agy

import (
	"os"
	"path/filepath"

	"github.com/bbsteel/session-insight/internal/model"
	"github.com/bbsteel/session-insight/internal/reader/provenance"
)

// sessionLocation identifies all per-session persisted files owned by one
// Antigravity appDataDir root.
type sessionLocation struct {
	id             string
	root           string
	primaryPath    string // transcript_full.jsonl, transcript.jsonl, or conversations/<id>.db when metadata-only
	primaryKind    primarySourceKind
	compactPath    string // transcript.jsonl companion when transcript_full.jsonl is primary
	conversationDB string // conversations/<id>.db
	annotationPath string // annotations/<id>.pbtxt
}

type primarySourceKind int

const (
	primaryTranscriptFull primarySourceKind = iota
	primaryTranscriptCompact
	primaryConversationDBOnly
)

func (loc sessionLocation) isCLIRoot() bool {
	return filepath.Base(filepath.Clean(loc.root)) == "antigravity-cli"
}

// sourceInventory builds the provenance source list for one Antigravity session.
//
// Included per-session files only:
//   - primary_transcript: brain/<id>/.system_generated/logs/transcript_full.jsonl
//     (or transcript.jsonl when full is absent; or conversations/<id>.db for a
//     metadata-only 0-step session with no JSONL log yet).
//   - snapshot: companion transcript.jsonl when transcript_full.jsonl is primary.
//   - metadata: per-session annotations/<id>.pbtxt and conversations/<id>.db
//     (when not already listed as primary).
//
// Excluded global or runtime-only files:
//   - conversation_summaries.db (+ -wal/-shm): shared across all sessions in a root
//     (and desktop's summary DB also indexes CLI sessions).
//   - agyhub_summaries_proto.pb / jetbox_summaries_proto.pb / antigravity_state.pbtxt
//   - presence/<id>.lock: kernel flock lease rendezvous, not transcript data.
//   - history.jsonl, settings.json, crashes/, cache/, logs/.
func sourceInventory(loc sessionLocation) []model.SessionSourceFile {
	sources := make([]model.SessionSourceFile, 0, 4)
	if loc.primaryPath != "" {
		sources = append(sources, provenance.StatSource(model.SourceRolePrimaryTranscript, loc.primaryPath))
	}
	if loc.compactPath != "" && loc.compactPath != loc.primaryPath && isRegularFile(loc.compactPath) {
		sources = append(sources, provenance.StatSource(model.SourceRoleSnapshot, loc.compactPath))
	}
	if loc.annotationPath != "" && isRegularFile(loc.annotationPath) {
		sources = append(sources, provenance.StatSource(model.SourceRoleMetadata, loc.annotationPath))
	}
	if loc.conversationDB != "" && loc.conversationDB != loc.primaryPath && isRegularFile(loc.conversationDB) {
		sources = append(sources, provenance.StatSource(model.SourceRoleMetadata, loc.conversationDB))
	}
	return sources
}

func isRegularFile(path string) bool {
	info, err := os.Lstat(path)
	if err != nil {
		return false
	}
	return info.Mode().IsRegular()
}
