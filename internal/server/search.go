package server

import (
	"encoding/json"
	"log"
	"net/http"

	"github.com/bbsteel/session-insight/internal/db"
	"github.com/bbsteel/session-insight/internal/model"
)

type sessionSearchResult struct {
	SessionID string `json:"session_id"`
	AgentType string `json:"agent_type"`
	Project   string `json:"project"`
	Name      string `json:"name"`
	UpdatedAt string `json:"updated_at"`
	Match     string `json:"match"`
	// MatchKind is the hit source: db.SearchHitTurnText or db.SearchHitMetadata.
	MatchKind     string `json:"match_kind"`
	SourceMissing bool   `json:"source_missing,omitempty"`
	// Stale is an alias signal for historical-index hits (source missing).
	Stale bool `json:"stale,omitempty"`
	// Subagent lineage: the sidebar lists root sessions only, so a
	// subagent hit redirects its landing target to the root ancestor.
	IsSubagent      bool   `json:"is_subagent,omitempty"`
	RootSessionID   string `json:"root_session_id,omitempty"`
	RootAgentType   string `json:"root_agent_type,omitempty"`
	RootSessionName string `json:"root_session_name,omitempty"`
}

// searchSessions runs the transcript/metadata search and enriches every hit
// with session metadata, historical-index state, and subagent root lineage.
// Both the plain search endpoint and unified search share this one contract.
func (s *Server) searchSessions(q string, limit int) ([]sessionSearchResult, error) {
	results, err := s.DB.SearchTurns(q, limit)
	if err != nil {
		return nil, err
	}

	// Resolve session metadata from the sessions table (populated by the
	// indexer). Falls back to ListSessions for any session not yet indexed.
	metas := make(map[string]db.SessionMeta)
	if s.DB != nil && len(results) > 0 {
		keys := make([]struct{ AgentType, SessionID string }, 0, len(results))
		seen := make(map[string]bool, len(results))
		for _, r := range results {
			k := r.AgentType + "\x00" + r.SessionID
			if seen[k] {
				continue
			}
			seen[k] = true
			keys = append(keys, struct{ AgentType, SessionID string }{r.AgentType, r.SessionID})
		}
		metas, err = s.DB.GetSessionMetas(keys)
		if err != nil {
			log.Printf("search: GetSessionMetas: %v", err)
		}
		if metas == nil {
			metas = make(map[string]db.SessionMeta)
		}

		// Fallback: any keys not found in DB, load from readers.
		missing := false
		for _, k := range keys {
			if _, ok := metas[k.AgentType+"\x00"+k.SessionID]; !ok {
				missing = true
				break
			}
		}
		if missing {
			for _, reader := range s.Readers {
				list, err := reader.ListSessions()
				if err != nil {
					continue
				}
				for _, sess := range list {
					key := sess.AgentType + "\x00" + sess.ID
					if _, ok := metas[key]; ok {
						continue
					}
					if seen[key] {
						metas[key] = db.SessionMeta{
							Project:         sess.Project,
							Name:            sess.Name,
							UpdatedAt:       sess.UpdatedAt,
							ResumeID:        sess.ResumeID,
							ParentSessionID: sess.ParentSessionID,
							IsSubagent:      sess.IsSubagent,
						}
					}
				}
			}
		}
	}

	// Mark historical index hits for non-replayable provenance states.
	staleKeys := map[string]bool{}
	if s.DB != nil && len(results) > 0 {
		if statuses, err := s.DB.ListProvenanceStatusByAgent(""); err == nil {
			for k, st := range statuses {
				if st == nil {
					continue
				}
				switch st.State {
				case model.RecordSourceMissing, model.RecordMetadataOnly, model.RecordParserUnsupported:
					staleKeys[k] = true
				}
			}
		}
	}

	// Resolve root ancestors for subagent hits. Roots, unknown sessions, and
	// broken chains stay absent — the frontend then keeps current behavior.
	var rootRefs map[string]db.RootSessionRef
	if s.DB != nil && len(results) > 0 {
		keys := make([]struct{ AgentType, SessionID string }, 0, len(results))
		seenKeys := make(map[string]bool, len(results))
		for _, r := range results {
			k := r.AgentType + "\x00" + r.SessionID
			if seenKeys[k] {
				continue
			}
			seenKeys[k] = true
			keys = append(keys, struct{ AgentType, SessionID string }{r.AgentType, r.SessionID})
		}
		rootRefs, err = s.DB.ResolveRootSessions(keys)
		if err != nil {
			log.Printf("search: ResolveRootSessions: %v", err)
			rootRefs = nil
		}
	}
	out := make([]sessionSearchResult, 0, len(results))
	for _, r := range results {
		meta := metas[r.AgentType+"\x00"+r.SessionID]
		updatedAt := ""
		if !meta.UpdatedAt.IsZero() {
			updatedAt = model.FormatTime(meta.UpdatedAt)
		}
		key := r.AgentType + "\x00" + r.SessionID
		stale := staleKeys[key]
		entry := sessionSearchResult{
			SessionID:     r.SessionID,
			AgentType:     r.AgentType,
			Project:       meta.Project,
			Name:          meta.Name,
			UpdatedAt:     updatedAt,
			Match:         r.Match,
			MatchKind:     r.Source,
			SourceMissing: stale,
			Stale:         stale,
		}
		if meta.IsSubagent {
			entry.IsSubagent = true
			if root, ok := rootRefs[key]; ok {
				entry.RootSessionID = root.SessionID
				entry.RootAgentType = root.AgentType
				entry.RootSessionName = root.Name
			}
		}
		out = append(out, entry)
	}

	return out, nil
}

// handleSearch keeps the original flat full-text contract: one query, one
// ranked list of sessions. Unified search lives in search_unified.go.
func (s *Server) handleSearch(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query().Get("q")
	if q == "" {
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode([]map[string]string{})
		return
	}
	out, err := s.searchSessions(q, 30)
	if err != nil {
		http.Error(w, "search error", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(out)
}
