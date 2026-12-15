package db

import (
	"fmt"
	"strings"
)

// ChangedFileSessionMatch is one session whose recorded Git evidence changed a
// searched path. Evidence quality travels with the hit so callers never
// present an estimated attribution as an exact one.
type ChangedFileSessionMatch struct {
	AgentType          string `json:"agent_type"`
	SessionID          string `json:"session_id"`
	SessionName        string `json:"session_name"`
	Project            string `json:"project"`
	UpdatedAt          string `json:"updated_at"`
	RepositoryEntryKey string `json:"repository_entry_key"`
	Status             string `json:"status"`
	EvidenceState      string `json:"evidence_state"`
	Provisional        bool   `json:"provisional,omitempty"`
	Stale              bool   `json:"stale,omitempty"`
	// OldPath is set when the session renamed the file and only the previous
	// path matched the query.
	OldPath string `json:"old_path,omitempty"`
}

// ChangedFileChangeRequestMatch is one cached pull/merge request whose current
// file manifest contains the searched path.
type ChangedFileChangeRequestMatch struct {
	ChangeKey      string `json:"change_key"`
	Kind           string `json:"kind"`
	DisplayNumber  string `json:"display_number"`
	Title          string `json:"title"`
	LifecycleState string `json:"lifecycle_state"`
	WebURL         string `json:"web_url"`
	Status         string `json:"status"`
	CacheState     string `json:"cache_state"`
	OldPath        string `json:"old_path,omitempty"`
}

// ChangedFileSearchHit groups every session and change request that touched
// one path. MatchKind reports how the query matched: "path" (exact path),
// "basename" (path ends with /query), or "substring".
type ChangedFileSearchHit struct {
	Path           string                          `json:"path"`
	MatchKind      string                          `json:"match_kind"`
	Sessions       []ChangedFileSessionMatch       `json:"sessions"`
	ChangeRequests []ChangedFileChangeRequestMatch `json:"change_requests"`
}

const (
	changedFileMatchPath      = "path"
	changedFileMatchBasename  = "basename"
	changedFileMatchSubstring = "substring"
)

// maxChangedFileRows bounds the grouped scan. Path search is a developer
// lookup, not an export: enough rows to fill the requested paths with their
// sessions and change requests, never an unbounded read.
const maxChangedFileRows = 1000

// SearchChangedFiles resolves a path, basename, or path fragment to the
// sessions and cached change requests that changed it. It reads only indexed
// evidence and never touches the filesystem or a hosted provider.
//
// Matching is SQLite LIKE semantics (ASCII case-insensitive) and covers the
// recorded previous path of renames.
func (db *DB) SearchChangedFiles(needle string, limit int) ([]ChangedFileSearchHit, error) {
	needle = strings.TrimSpace(needle)
	if needle == "" {
		return nil, nil
	}
	if limit <= 0 || limit > 100 {
		limit = 20
	}
	rowLimit := limit * 20
	if rowLimit > maxChangedFileRows {
		rowLimit = maxChangedFileRows
	}

	escaped := escapeLikePattern(needle)
	basenamePattern := "%/" + escaped
	substringPattern := "%" + escaped + "%"

	sessionRows, err := db.conn.Query(`
		SELECT file.display_path, file.old_display_path, file.status,
		       evidence.state, evidence.provisional, evidence.stale,
		       binding.agent_type, binding.session_id, binding.repository_entry_key,
		       COALESCE(session.name, ''), COALESCE(session.project, ''), COALESCE(session.updated_at, ''),
		       CASE
		           WHEN file.display_path = ? THEN 0
		           WHEN file.display_path LIKE ? ESCAPE '\' THEN 1
		           ELSE 2
		       END AS match_rank
		FROM session_git_files file
		JOIN session_git_evidence evidence ON evidence.evidence_id = file.evidence_id
		JOIN session_git_bindings binding ON binding.binding_id = evidence.binding_id
		LEFT JOIN sessions session
		  ON session.agent_type = binding.agent_type AND session.id = binding.session_id
		WHERE file.display_path = ?
		   OR file.display_path LIKE ? ESCAPE '\'
		   OR file.display_path LIKE ? ESCAPE '\'
		   OR file.old_display_path LIKE ? ESCAPE '\'
		ORDER BY match_rank, file.display_path, binding.agent_type, binding.session_id
		LIMIT ?`,
		needle, basenamePattern,
		needle, basenamePattern, substringPattern, substringPattern,
		rowLimit,
	)
	if err != nil {
		return nil, fmt.Errorf("search changed files by session: %w", err)
	}
	defer sessionRows.Close()

	hits := make([]ChangedFileSearchHit, 0)
	indexByPath := make(map[string]int)
	sessionSeen := make(map[string]bool)
	for sessionRows.Next() {
		var (
			displayPath, oldPath, status, evidenceState string
			provisional, stale                          int
			agentType, sessionID, repositoryEntryKey    string
			sessionName, project, updatedAt             string
			matchRank                                   int
		)
		if err := sessionRows.Scan(
			&displayPath, &oldPath, &status,
			&evidenceState, &provisional, &stale,
			&agentType, &sessionID, &repositoryEntryKey,
			&sessionName, &project, &updatedAt,
			&matchRank,
		); err != nil {
			return nil, fmt.Errorf("scan changed file session hit: %w", err)
		}
		hitIndex, ok := indexByPath[displayPath]
		if !ok {
			hits = append(hits, ChangedFileSearchHit{
				Path:      displayPath,
				MatchKind: changedFileMatchKind(matchRank),
			})
			hitIndex = len(hits) - 1
			indexByPath[displayPath] = hitIndex
		}
		match := ChangedFileSessionMatch{
			AgentType:          agentType,
			SessionID:          sessionID,
			SessionName:        sessionName,
			Project:            project,
			UpdatedAt:          updatedAt,
			RepositoryEntryKey: repositoryEntryKey,
			Status:             status,
			EvidenceState:      evidenceState,
			Provisional:        provisional != 0,
			Stale:              stale != 0,
		}
		if oldPath != "" && !pathMatchesNeedle(displayPath, needle) {
			// Only the previous path of a rename matched; keep the current
			// path as the hit and surface the old one for display.
			match.OldPath = oldPath
		}
		key := displayPath + "\x00" + agentType + "\x00" + sessionID + "\x00" + repositoryEntryKey + "\x00" + status
		if sessionSeen[key] {
			continue
		}
		sessionSeen[key] = true
		hits[hitIndex].Sessions = append(hits[hitIndex].Sessions, match)
	}
	if err := sessionRows.Err(); err != nil {
		return nil, fmt.Errorf("read changed file session hits: %w", err)
	}

	changeRows, err := db.conn.Query(`
		SELECT file.display_path, file.old_display_path, file.status,
		       snapshot.change_id, snapshot.kind, snapshot.display_number,
		       snapshot.title, snapshot.lifecycle_state, snapshot.web_url, head.state,
		       CASE
		           WHEN file.display_path = ? THEN 0
		           WHEN file.display_path LIKE ? ESCAPE '\' THEN 1
		           ELSE 2
		       END AS match_rank
		FROM change_request_files file
		JOIN change_request_snapshots snapshot ON snapshot.snapshot_id = file.snapshot_id
		JOIN change_request_cache_heads head
		  ON head.change_id = snapshot.change_id AND head.snapshot_id = snapshot.snapshot_id
		WHERE file.display_path = ?
		   OR file.display_path LIKE ? ESCAPE '\'
		   OR file.display_path LIKE ? ESCAPE '\'
		   OR file.old_display_path LIKE ? ESCAPE '\'
		ORDER BY match_rank, file.display_path, snapshot.change_id
		LIMIT ?`,
		needle, basenamePattern,
		needle, basenamePattern, substringPattern, substringPattern,
		rowLimit,
	)
	if err != nil {
		return nil, fmt.Errorf("search changed files by change request: %w", err)
	}
	defer changeRows.Close()

	changeSeen := make(map[string]bool)
	for changeRows.Next() {
		var (
			displayPath, oldPath, status              string
			changeKey, kind, displayNumber            string
			title, lifecycleState, webURL, cacheState string
			matchRank                                 int
		)
		if err := changeRows.Scan(
			&displayPath, &oldPath, &status,
			&changeKey, &kind, &displayNumber,
			&title, &lifecycleState, &webURL, &cacheState,
			&matchRank,
		); err != nil {
			return nil, fmt.Errorf("scan changed file change request hit: %w", err)
		}
		hitIndex, ok := indexByPath[displayPath]
		if !ok {
			hits = append(hits, ChangedFileSearchHit{
				Path:      displayPath,
				MatchKind: changedFileMatchKind(matchRank),
			})
			hitIndex = len(hits) - 1
			indexByPath[displayPath] = hitIndex
		}
		key := displayPath + "\x00" + changeKey + "\x00" + status
		if changeSeen[key] {
			continue
		}
		changeSeen[key] = true
		match := ChangedFileChangeRequestMatch{
			ChangeKey:      changeKey,
			Kind:           kind,
			DisplayNumber:  displayNumber,
			Title:          title,
			LifecycleState: lifecycleState,
			WebURL:         webURL,
			Status:         status,
			CacheState:     cacheState,
		}
		if oldPath != "" && !pathMatchesNeedle(displayPath, needle) {
			match.OldPath = oldPath
		}
		hits[hitIndex].ChangeRequests = append(hits[hitIndex].ChangeRequests, match)
	}
	if err := changeRows.Err(); err != nil {
		return nil, fmt.Errorf("read changed file change request hits: %w", err)
	}

	// Order: exact path, then basename, then substring; alphabetical inside
	// each rank so repeated queries stay stable.
	ranked := make([]ChangedFileSearchHit, 0, len(hits))
	for _, rank := range []string{changedFileMatchPath, changedFileMatchBasename, changedFileMatchSubstring} {
		for _, hit := range hits {
			if hit.MatchKind == rank {
				ranked = append(ranked, hit)
			}
		}
	}
	if len(ranked) > limit {
		ranked = ranked[:limit]
	}
	return ranked, nil
}

func changedFileMatchKind(rank int) string {
	switch rank {
	case 0:
		return changedFileMatchPath
	case 1:
		return changedFileMatchBasename
	default:
		return changedFileMatchSubstring
	}
}

// escapeLikePattern escapes the LIKE wildcards so a path fragment is matched
// literally. Callers must pair it with ESCAPE '\'.
func escapeLikePattern(value string) string {
	replacer := strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`)
	return replacer.Replace(value)
}

// pathMatchesNeedle reports whether a stored path matches the query under the
// same exact/basename/substring rules the SQL applies.
func pathMatchesNeedle(path, needle string) bool {
	if path == needle {
		return true
	}
	lowerPath, lowerNeedle := strings.ToLower(path), strings.ToLower(needle)
	if strings.HasSuffix(lowerPath, "/"+lowerNeedle) {
		return true
	}
	return strings.Contains(lowerPath, lowerNeedle)
}
