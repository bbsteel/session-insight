package server

import (
	"encoding/json"
	"log"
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
// frontend never issues a request per child — and it is answered from the
// index only.
//
// A child whose positions were never built is NOT computed inside the
// request: it is queued to a background builder (bounded workers) that
// computes the canonical-layout positions in memory — no SQLite write, so
// background work never contends with the indexer or the positions endpoint —
// and keeps the resulting counts. When the queue drains the server pings SSE
// clients with collaboration_summaries_ready so they refetch the batch. The
// response therefore never waits on a position build, and opening a session
// is never slowed down by the other children's metadata.

// collaborationSummaryWorkers bounds the background position builds so a
// root with dozens of children cannot monopolize the server. The builds run
// off the request path, so this only paces background work.
const collaborationSummaryWorkers = 3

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
	// Pending counts children whose metadata is not in the index yet and was
	// queued to the background builder.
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

// collaborationSummaryBuilder computes missing children's positions in the
// background. Targets are deduplicated while queued or running, so repeated
// batch requests never start duplicate work.
type collaborationSummaryBuilder struct {
	mu       sync.Mutex
	cond     *sync.Cond
	queue    []collaborationSummaryTarget
	pending  map[collaborationSummaryTarget]struct{}
	results  map[collaborationSummaryTarget]collaborationBackingSummary
	inFlight int
	started  bool
	workers  int
	compute  func(collaborationSummaryTarget) (collaborationBackingSummary, bool)
	onIdle   func()
}

func newCollaborationSummaryBuilder(
	workers int,
	compute func(collaborationSummaryTarget) (collaborationBackingSummary, bool),
	onIdle func(),
) *collaborationSummaryBuilder {
	b := &collaborationSummaryBuilder{
		pending: make(map[collaborationSummaryTarget]struct{}),
		results: make(map[collaborationSummaryTarget]collaborationBackingSummary),
		workers: workers,
		compute: compute,
		onIdle:  onIdle,
	}
	b.cond = sync.NewCond(&b.mu)
	return b
}

// result returns a previously computed summary, if any.
func (b *collaborationSummaryBuilder) result(target collaborationSummaryTarget) (collaborationBackingSummary, bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	summary, ok := b.results[target]
	return summary, ok
}

// submit queues targets that are not already queued or running. It never
// blocks the caller on position builds.
func (b *collaborationSummaryBuilder) submit(targets []collaborationSummaryTarget) {
	b.mu.Lock()
	defer b.mu.Unlock()
	added := false
	for _, target := range targets {
		if _, exists := b.pending[target]; exists {
			continue
		}
		b.pending[target] = struct{}{}
		b.queue = append(b.queue, target)
		added = true
	}
	if !added {
		return
	}
	if !b.started {
		b.started = true
		for i := 0; i < b.workers; i++ {
			go b.worker()
		}
	}
	b.cond.Broadcast()
}

func (b *collaborationSummaryBuilder) worker() {
	for {
		b.mu.Lock()
		for len(b.queue) == 0 {
			b.cond.Wait()
		}
		target := b.queue[0]
		b.queue = b.queue[1:]
		b.inFlight++
		b.mu.Unlock()

		summary, ok := b.compute(target)

		b.mu.Lock()
		b.inFlight--
		delete(b.pending, target)
		if ok {
			b.results[target] = summary
		}
		idle := len(b.pending) == 0
		b.mu.Unlock()
		if idle && b.onIdle != nil {
			b.onIdle()
		}
	}
}

// idle reports whether nothing is queued or running (test helper).
func (b *collaborationSummaryBuilder) idle() bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	return len(b.pending) == 0
}

// handleGetCollaborationSummaries serves the navigation metadata for every
// backed child of one root session in a single index-only response. Children
// without indexed positions are queued for background computation and
// reported as pending.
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

	summaries := make([]collaborationBackingSummary, 0, len(targets))
	var missing []collaborationSummaryTarget
	for _, target := range targets {
		if counts, totalLines, ok, err := s.DB.PositionKindCounts(target.agentType, target.sessionID); err == nil && ok {
			interaction, tool, outline := positionSummaryCounts(counts)
			summaries = append(summaries, collaborationBackingSummary{
				AgentType:        target.agentType,
				SessionID:        target.sessionID,
				InteractionCount: interaction,
				ToolCount:        tool,
				OutlineCount:     outline,
				TotalLines:       totalLines,
			})
			continue
		}
		if summary, ok := s.summaries.result(target); ok {
			summaries = append(summaries, summary)
			continue
		}
		missing = append(missing, target)
	}

	// Queue the rest for background computation and answer immediately: the
	// response never waits on a position build.
	if len(missing) > 0 {
		s.summaries.submit(missing)
	}

	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(collaborationSummariesResponse{ //nolint:errcheck
		RootAgentType: stored.Graph.RootAgentType,
		RootSessionID: stored.Graph.RootSessionID,
		Revision:      stored.Graph.Revision,
		Summaries:     summaries,
		Pending:       len(missing),
	})
}

// computeBackingSummary computes one child's navigation counts from a
// canonical-layout position build held in memory only.
func (s *Server) computeBackingSummary(target collaborationSummaryTarget) (collaborationBackingSummary, bool) {
	agentType, sessionID := target.agentType, target.sessionID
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

	var detail *model.SessionDetail
	if _, ok := rd.(reader.SessionMetaProvider); !ok {
		d, err := rd.GetSession(sessionID)
		if err != nil || d == nil {
			return collaborationBackingSummary{}, false
		}
		detail = d
	}

	started := time.Now()
	entries, totalLines, err := s.buildPositions(rd, detail, sessionID, render.TermWidth, render.ParseTimestampKinds(""))
	if err != nil {
		log.Printf("sub-session summary build %s/%s failed after %dms: %v", agentType, sessionID, time.Since(started).Milliseconds(), err)
		return collaborationBackingSummary{}, false
	}
	interaction, tool, outline := positionSummaryCountsFromEntries(entries)
	log.Printf("sub-session summary build %s/%s: %d positions in %dms", agentType, sessionID, len(entries), time.Since(started).Milliseconds())
	return collaborationBackingSummary{
		AgentType:        agentType,
		SessionID:        sessionID,
		InteractionCount: interaction,
		ToolCount:        tool,
		OutlineCount:     outline,
		TotalLines:       totalLines,
	}, true
}
