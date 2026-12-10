// Package agy reads Antigravity (Desktop / IDE / agy CLI) session storage read-only.
package agy

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/bbsteel/session-insight/internal/model"
	"github.com/bbsteel/session-insight/internal/reader/readerr"
	"github.com/bbsteel/session-insight/internal/render"
)

type metadataSnapshot struct {
	primaryPath   string
	size          int64
	modified      time.Time
	annotationMod time.Time
	summaryKey    string
	session       model.Session
}

// Reader reads Antigravity sessions across one or more appDataDir roots
// (e.g. ~/.gemini/antigravity, ~/.gemini/antigravity-cli, ~/.gemini/antigravity-ide).
// Listing metadata is cached per primary source stat; GetSession and render
// always read fresh bytes.
type Reader struct {
	roots          []string
	mutex          sync.RWMutex
	locations      map[string]sessionLocation
	summaries      map[string]summaryRecord
	metadata       map[string]metadataSnapshot
	inventoryBuilt bool
}

// New constructs a Reader over one or more Antigravity appDataDir roots.
func New(roots ...string) *Reader {
	cleaned := make([]string, 0, len(roots))
	seen := make(map[string]bool, len(roots))
	for _, r := range roots {
		r = strings.TrimSpace(r)
		if r == "" {
			continue
		}
		c := filepath.Clean(r)
		if seen[c] {
			continue
		}
		seen[c] = true
		cleaned = append(cleaned, c)
	}
	return &Reader{
		roots:     cleaned,
		locations: map[string]sessionLocation{},
		summaries: map[string]summaryRecord{},
		metadata:  map[string]metadataSnapshot{},
	}
}

func (*Reader) AgentType() string   { return agentType }
func (*Reader) DisplayName() string { return displayName }

// WatchRoots returns per-root brain/ and conversations/ directories (or the
// root itself if those subdirectories do not exist yet) so live sidebar refresh
// reacts to new or updated sessions across desktop, CLI, and IDE roots.
func (r *Reader) WatchRoots() []string {
	var roots []string
	for _, root := range r.roots {
		added := false
		for _, sub := range []string{"brain", "conversations"} {
			p := filepath.Join(root, sub)
			if info, err := os.Stat(p); err == nil && info.IsDir() {
				roots = append(roots, p)
				added = true
			}
		}
		if !added {
			roots = append(roots, root)
		}
	}
	return roots
}

func (r *Reader) ListSessions() ([]model.Session, error) {
	sessions, _, err := r.ListSessionsDetailed()
	return sessions, err
}

func (r *Reader) ListSessionsDetailed() ([]model.Session, bool, error) {
	if len(r.roots) == 0 {
		return []model.Session{}, true, nil
	}

	discovered := map[string]sessionLocation{}
	mergedSummaries := map[string]summaryRecord{}
	complete := true
	anyRootAccessible := false

	// Load summaries across all roots first; root-owned summaries win over
	// cross-surface index rows (for example, desktop's conversation_summaries.db
	// also indexes CLI sessions whose files live under antigravity-cli).
	perRootSummaries := make([]map[string]summaryRecord, len(r.roots))
	for i, root := range r.roots {
		perRootSummaries[i] = loadSummaryMap(root)
		for id, rec := range perRootSummaries[i] {
			if _, exists := mergedSummaries[id]; !exists {
				mergedSummaries[id] = rec
			}
		}
	}

	for i, root := range r.roots {
		info, err := os.Stat(root)
		if err != nil {
			if !os.IsNotExist(err) {
				complete = false
			}
			continue
		}
		if !info.IsDir() {
			complete = false
			continue
		}
		anyRootAccessible = true

		rootLocs, rootComplete := scanRoot(root)
		if !rootComplete {
			complete = false
		}
		for id, loc := range rootLocs {
			// Prefer a summary from the owning root when available.
			if rec, ok := perRootSummaries[i][id]; ok {
				mergedSummaries[id] = rec
			}
			prev, exists := discovered[id]
			if !exists || preferLocation(loc, prev) {
				discovered[id] = loc
			}
		}
	}

	if !anyRootAccessible && !complete {
		return nil, false, fmt.Errorf("no accessible agy data directory")
	}

	r.mutex.Lock()
	r.inventoryBuilt = true
	for id := range r.metadata {
		if _, exists := discovered[id]; !exists {
			delete(r.metadata, id)
		}
	}
	r.locations = discovered
	r.summaries = mergedSummaries
	r.mutex.Unlock()

	sessions := make([]model.Session, 0, len(discovered))
	for id, loc := range discovered {
		info, err := os.Stat(loc.primaryPath)
		if err != nil {
			complete = false
			continue
		}
		var annMod time.Time
		if loc.annotationPath != "" {
			if annInfo, annErr := os.Stat(loc.annotationPath); annErr == nil {
				annMod = annInfo.ModTime()
			}
		}
		var sumPtr *summaryRecord
		sumKey := ""
		if rec, ok := mergedSummaries[id]; ok {
			copyRec := rec
			sumPtr = &copyRec
			sumKey = rec.Title + "\x00" + rec.WorkspaceURIs + "\x00" + rec.ParentConversationID + "\x00" + rec.Source + "\x00" + rec.AppDataDir
		}

		r.mutex.RLock()
		cached, exists := r.metadata[id]
		r.mutex.RUnlock()
		if exists &&
			cached.primaryPath == loc.primaryPath &&
			cached.size == info.Size() &&
			cached.modified.Equal(info.ModTime()) &&
			cached.annotationMod.Equal(annMod) &&
			cached.summaryKey == sumKey {
			sessions = append(sessions, cached.session)
			continue
		}

		detail, _, err := readSession(loc, sumPtr)
		if err != nil {
			complete = false
			continue
		}
		sessions = append(sessions, detail.Session)

		r.mutex.Lock()
		r.metadata[id] = metadataSnapshot{
			primaryPath:   loc.primaryPath,
			size:          info.Size(),
			modified:      info.ModTime(),
			annotationMod: annMod,
			summaryKey:    sumKey,
			session:       detail.Session,
		}
		r.mutex.Unlock()
	}

	sort.Slice(sessions, func(i, j int) bool {
		if sessions[i].UpdatedAt.Equal(sessions[j].UpdatedAt) {
			return sessions[i].ID < sessions[j].ID
		}
		return sessions[i].UpdatedAt.After(sessions[j].UpdatedAt)
	})
	return sessions, complete, nil
}

func isValidSessionID(id string) bool {
	if id == "" || id == "." || id == ".." || strings.HasPrefix(id, ".") {
		return false
	}
	if strings.ContainsAny(id, "/\\\x00") {
		return false
	}
	return filepath.Base(id) == id
}

func confinedPath(root string, elems ...string) (string, bool) {
	cleanRoot := filepath.Clean(root)
	parts := make([]string, 0, len(elems)+1)
	parts = append(parts, cleanRoot)
	parts = append(parts, elems...)
	candidate := filepath.Clean(filepath.Join(parts...))
	rel, err := filepath.Rel(cleanRoot, candidate)
	if err != nil || rel == "." || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) || filepath.IsAbs(rel) {
		return "", false
	}
	return candidate, true
}

// scanRoot discovers per-session files physically owned by one appDataDir root.
func scanRoot(root string) (map[string]sessionLocation, bool) {
	found := map[string]sessionLocation{}
	complete := true
	candidateIDs := map[string]bool{}

	brainDir := filepath.Join(root, "brain")
	if entries, err := os.ReadDir(brainDir); err == nil {
		for _, entry := range entries {
			if !entry.IsDir() || entry.Type()&os.ModeSymlink != 0 {
				continue
			}
			id := entry.Name()
			if !isValidSessionID(id) {
				continue
			}
			candidateIDs[id] = true
		}
	} else if !os.IsNotExist(err) {
		complete = false
	}

	convDir := filepath.Join(root, "conversations")
	if entries, err := os.ReadDir(convDir); err == nil {
		for _, entry := range entries {
			if entry.IsDir() || entry.Type()&os.ModeSymlink != 0 {
				continue
			}
			name := entry.Name()
			if !strings.HasSuffix(name, ".db") {
				continue
			}
			id := strings.TrimSuffix(name, ".db")
			if !isValidSessionID(id) {
				continue
			}
			candidateIDs[id] = true
		}
	} else if !os.IsNotExist(err) {
		complete = false
	}

	for id := range candidateIDs {
		loc, ok := resolveLocationInRoot(root, id)
		if ok {
			found[id] = loc
		}
	}
	return found, complete
}

func resolveLocationInRoot(root, id string) (sessionLocation, bool) {
	if !isValidSessionID(id) {
		return sessionLocation{}, false
	}
	fullPath, ok := confinedPath(root, "brain", id, ".system_generated", "logs", "transcript_full.jsonl")
	if !ok {
		return sessionLocation{}, false
	}
	compactPath, ok := confinedPath(root, "brain", id, ".system_generated", "logs", "transcript.jsonl")
	if !ok {
		return sessionLocation{}, false
	}
	convDB, ok := confinedPath(root, "conversations", id+".db")
	if !ok {
		return sessionLocation{}, false
	}
	annPath, ok := confinedPath(root, "annotations", id+".pbtxt")
	if !ok {
		return sessionLocation{}, false
	}

	loc := sessionLocation{
		id:             id,
		root:           filepath.Clean(root),
		conversationDB: convDB,
		annotationPath: annPath,
	}

	switch {
	case isRegularFile(fullPath):
		loc.primaryPath = fullPath
		loc.primaryKind = primaryTranscriptFull
		if isRegularFile(compactPath) {
			loc.compactPath = compactPath
		}
		return loc, true
	case isRegularFile(compactPath):
		loc.primaryPath = compactPath
		loc.primaryKind = primaryTranscriptCompact
		return loc, true
	case isRegularFile(convDB):
		loc.primaryPath = convDB
		loc.primaryKind = primaryConversationDBOnly
		return loc, true
	default:
		return sessionLocation{}, false
	}
}

func preferLocation(candidate, existing sessionLocation) bool {
	if candidate.primaryKind != existing.primaryKind {
		return candidate.primaryKind < existing.primaryKind
	}
	cInfo, cErr := os.Stat(candidate.primaryPath)
	eInfo, eErr := os.Stat(existing.primaryPath)
	if cErr == nil && eErr == nil && !cInfo.ModTime().Equal(eInfo.ModTime()) {
		return cInfo.ModTime().After(eInfo.ModTime())
	}
	return false
}

func (r *Reader) sessionLocation(id string) (sessionLocation, *summaryRecord, error) {
	if !isValidSessionID(id) {
		return sessionLocation{}, nil, readerr.New(readerr.SourceMissing, "source_missing", fmt.Errorf("agy session %q not found", id))
	}
	r.mutex.RLock()
	loc, ok := r.locations[id]
	sum, hasSum := r.summaries[id]
	initialized := r.inventoryBuilt
	r.mutex.RUnlock()

	if !ok && !initialized {
		if _, _, err := r.ListSessionsDetailed(); err != nil {
			return sessionLocation{}, nil, err
		}
		r.mutex.RLock()
		loc, ok = r.locations[id]
		sum, hasSum = r.summaries[id]
		r.mutex.RUnlock()
	}
	if !ok {
		return sessionLocation{}, nil, readerr.New(readerr.SourceMissing, "source_missing", fmt.Errorf("agy session %q not found", id))
	}

	// Re-resolve in the owning root using the disk-enumerated loc.id (never the
	// caller-provided id) in case a 0-step session later gained a
	// transcript_full.jsonl, while preserving the previously discovered path
	// when the primary file has been removed so SourceMissing reports it.
	if refreshed, exists := resolveLocationInRoot(loc.root, loc.id); exists {
		loc = refreshed
	}

	if !hasSum {
		return loc, nil, nil
	}
	copySum := sum
	return loc, &copySum, nil
}

func (r *Reader) GetSession(id string) (*model.SessionDetail, error) {
	loc, sum, err := r.sessionLocation(id)
	if err != nil {
		return nil, err
	}
	detail, _, err := readSession(loc, sum)
	return detail, err
}

func (r *Reader) GetRenderEvents(id string) ([]model.RenderEvent, error) {
	loc, sum, err := r.sessionLocation(id)
	if err != nil {
		return nil, err
	}
	_, events, err := readSession(loc, sum)
	return events, err
}

func (r *Reader) RenderANSI(id string, cols int) (string, error) {
	events, err := r.GetRenderEvents(id)
	if err != nil {
		return "", err
	}
	return render.FormatEvents(events, cols), nil
}

func (r *Reader) LiveRevision(id string) (int64, error) {
	loc, _, err := r.sessionLocation(id)
	if err != nil {
		return 0, err
	}
	info, err := os.Stat(loc.primaryPath)
	if err != nil {
		return 0, err
	}
	return info.ModTime().UnixNano() + info.Size(), nil
}

func (r *Reader) ReadIndexSnapshot(ctx context.Context, session model.Session) (*model.SessionDetail, []model.RenderEvent, error) {
	if err := ctx.Err(); err != nil {
		return nil, nil, err
	}
	loc, sum, err := r.sessionLocation(session.ID)
	if err != nil {
		return nil, nil, err
	}
	return readSession(loc, sum)
}
