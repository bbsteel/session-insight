package server

import (
	"encoding/json"
	"net/http"
	"sync"
	"time"

	"github.com/bbsteel/session-insight/internal/db"
	"github.com/bbsteel/session-insight/internal/model"
	"github.com/bbsteel/session-insight/internal/reader"
	"github.com/bbsteel/session-insight/internal/render"
)

// Sub-session metadata batch.
//
// The sub-session list needs each child's navigation counts (interactions,
// tool calls, key events) the moment the list is obtained, so switching to a
// child never shows the navigation buttons without numbers. One request
// returns that metadata for every backed child of a root session — the
// frontend never issues a request per child.
//
// Counts come from the position index (the same position set the toolbar
// derives its numbers from, so the batch and the toolbar always agree). A
// child whose positions were never built is computed here once at a canonical
// layout and stored in the position cache, so later batches are pure index
// reads. Work is bounded: a small worker pool and a wall-clock budget, after
// which the remaining children are reported as pending instead of holding the
// response.

const (
	// collaborationSummaryWorkers bounds concurrent position builds inside one
	// batch so a root with dozens of children cannot monopolize the server.
	collaborationSummaryWorkers = 4
	// collaborationSummaryBudget caps the synchronous build time of one batch.
	// Children not finished within it are reported as pending; their positions
	// are built by the regular per-session flow when the child is opened.
	collaborationSummaryBudget = 3 * time.Second
)

// collaborationSummaryTarget identifies one backed child session.
type collaborationSummaryTarget struct {
	agentType string
	sessionID string
}

// collaborationBackingSummary is one backed child's navigation metadata.
type collaborationBackingSummary struct {
	AgentType        string `json:"agent_type"`
	SessionID        string `json:"session_id"`
	InteractionCount int    `json:"interaction_count"`
	ToolCount        int    `json:"tool_count"`
	OutlineCount     int    `json:"outline_count"`
	TotalLines       int    `json:"total_lines"`
}

type collaborationSummariesResponse struct {
	RootAgentType string                        `json:"root_agent_type"`
	RootSessionID string                        `json:"root_session_id"`
	Revision      int64                         `json:"revision"`
	Summaries     []collaborationBackingSummary `json:"summaries"`
	// Pending counts children whose metadata was not ready within the budget.
	Pending int `json:"pending"`
}

// positionSummaryCounts maps a position set to the navigation counts the
// toolbar shows: interactions are user + assistant positions, tool calls are
// tool positions, key events are outline positions. Kept next to the batch so
// the numbers cannot drift from the positions endpoint.
func positionSummaryCounts(counts map[string]int) (interaction, tool, outline int) {
	return counts["user"] + counts["assistant"], counts["tool"], counts["outline"]
}

func positionSummaryCountsFromEntries(entries []db.PositionEntry) (interaction, tool, outline int) {
	counts := make(map[string]int, 8)
	for _, entry := range entries {
		counts[entry.Kind]++
	}
	return positionSummaryCounts(counts)
}

// handleGetCollaborationSummaries serves the navigation metadata for every
// backed child of one root session in a single response.
func (s *Server) handleGetCollaborationSummaries(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if id == "" {
		writeAPIError(w, http.StatusBadRequest, "missing_session_id")
		return
	}
	agentType := r.URL.Query().Get("agent")
	if agentType == "" {
		writeAPIError(w, http.StatusBadRequest, "missing_agent")
		return
	}
	if s.DB == nil {
		writeAPIError(w, http.StatusInternalServerError, "internal", "database unavailable")
		return
	}

	indexed, err := s.DB.SessionIndexed(agentType, id)
	if err != nil {
		writeAPIError(w, http.StatusInternalServerError, "internal", err.Error())
		return
	}
	if !indexed {
		writeAPIError(w, http.StatusNotFound, "session_not_found")
		return
	}
	stored, err := s.DB.GetCollaboration(agentType, id)
	if err != nil {
		writeAPIError(w, http.StatusInternalServerError, "internal", err.Error())
		return
	}
	if stored == nil {
		if s.collaborationSupported(agentType) {
			writeAPIError(w, http.StatusNotFound, "collaboration_not_indexed")
		} else {
			writeAPIError(w, http.StatusNotFound, "collaboration_unsupported")
		}
		return
	}

	seen := make(map[collaborationSummaryTarget]bool)
	var targets []collaborationSummaryTarget
	for _, invocation := range stored.Graph.Invocations {
		backing := invocation.BackingSession
		if backing == nil || backing.SessionID == "" {
			continue
		}
		if backing.SessionID == id && backing.AgentType == agentType {
			continue // the root's own counts come from its positions response
		}
		key := collaborationSummaryTarget{agentType: backing.AgentType, sessionID: backing.SessionID}
		if seen[key] {
			continue
		}
		seen[key] = true
		targets = append(targets, key)
	}

	summaries := make([]collaborationBackingSummary, len(targets))
	ready := make([]bool, len(targets))
	var pending []int
	for i, t := range targets {
		counts, totalLines, ok, err := s.DB.PositionKindCounts(t.agentType, t.sessionID)
		if err == nil && ok {
			interaction, tool, outline := positionSummaryCounts(counts)
			summaries[i] = collaborationBackingSummary{
				AgentType:        t.agentType,
				SessionID:        t.sessionID,
				InteractionCount: interaction,
				ToolCount:        tool,
				OutlineCount:     outline,
				TotalLines:       totalLines,
			}
			ready[i] = true
			continue
		}
		pending = append(pending, i)
	}

	if len(pending) > 0 {
		s.buildBackingSummaries(r, targets, pending, summaries, ready)
	}

	out := make([]collaborationBackingSummary, 0, len(targets))
	pendingCount := 0
	for i := range targets {
		if ready[i] {
			out = append(out, summaries[i])
		} else {
			pendingCount++
		}
	}

	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(collaborationSummariesResponse{ //nolint:errcheck
		RootAgentType: stored.Graph.RootAgentType,
		RootSessionID: stored.Graph.RootSessionID,
		Revision:      stored.Graph.Revision,
		Summaries:     out,
		Pending:       pendingCount,
	})
}

// buildBackingSummaries fills the missing entries within the batch budget.
// Each worker computes one child at a time; a child that fails or does not
// finish in time stays not-ready and is reported as pending.
func (s *Server) buildBackingSummaries(
	r *http.Request,
	targets []collaborationSummaryTarget,
	pending []int,
	summaries []collaborationBackingSummary,
	ready []bool,
) {
	deadline := time.Now().Add(collaborationSummaryBudget)
	queue := make(chan int)
	var mu sync.Mutex
	var wg sync.WaitGroup

	workers := collaborationSummaryWorkers
	if len(pending) < workers {
		workers = len(pending)
	}
	for w := 0; w < workers; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := range queue {
				if time.Now().After(deadline) || r.Context().Err() != nil {
					return
				}
				summary, ok := s.computeBackingSummary(targets[i].agentType, targets[i].sessionID)
				if !ok {
					continue
				}
				mu.Lock()
				summaries[i] = summary
				ready[i] = true
				mu.Unlock()
			}
		}()
	}
	for _, i := range pending {
		if time.Now().After(deadline) {
			break
		}
		queue <- i
	}
	close(queue)
	wg.Wait()
}

// computeBackingSummary builds (or reads) one child's canonical-layout
// positions and returns its navigation counts.
func (s *Server) computeBackingSummary(agentType, sessionID string) (collaborationBackingSummary, bool) {
	var rd reader.BaseSessionReader
	for _, candidate := range s.Readers {
		if candidate.AgentType() == agentType {
			rd = candidate
			break
		}
	}
	if rd == nil {
		return collaborationBackingSummary{}, false
	}

	var sess *model.Session
	var detail *model.SessionDetail
	if mp, ok := rd.(reader.SessionMetaProvider); ok {
		if meta, err := mp.GetSessionMeta(sessionID); err == nil && meta != nil {
			sess = meta
		}
	}
	if sess == nil {
		d, err := rd.GetSession(sessionID)
		if err != nil || d == nil {
			return collaborationBackingSummary{}, false
		}
		session := d.Session
		sess = &session
		detail = d
	}

	opts := render.ParseTimestampKinds("")
	revision := positionsRevision(*sess, opts)
	const cols = render.TermWidth
	cached, err := s.DB.GetPositionCache(agentType, sessionID, revision, cols)
	if err != nil || cached == nil {
		cached, err = s.buildPositionCache(rd, sess, detail, sessionID, cols, opts, revision)
		if err != nil || cached == nil {
			return collaborationBackingSummary{}, false
		}
	}
	interaction, tool, outline := positionSummaryCountsFromEntries(cached.Positions)
	return collaborationBackingSummary{
		AgentType:        agentType,
		SessionID:        sessionID,
		InteractionCount: interaction,
		ToolCount:        tool,
		OutlineCount:     outline,
		TotalLines:       cached.TotalLines,
	}, true
}
