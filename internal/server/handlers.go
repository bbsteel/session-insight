package server

import (
	"compress/gzip"
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/bbsteel/session-insight/internal/analytics"
	"github.com/bbsteel/session-insight/internal/db"
	"github.com/bbsteel/session-insight/internal/llm"
	"github.com/bbsteel/session-insight/internal/model"
	"github.com/bbsteel/session-insight/internal/presentation"
	"github.com/bbsteel/session-insight/internal/reader"
	"github.com/bbsteel/session-insight/internal/reader/capability"
	"github.com/bbsteel/session-insight/internal/render"
)

// handleListSessions serves the sidebar list straight from the SQLite index
// (populated by the background indexer) — no per-request disk scan. Freshness
// lags at most one index round; the indexer bumps the list revision and pings
// SSE after each round that changed data, so clients refetch right after new
// data lands.
func (s *Server) handleListSessions(w http.ResponseWriter, r *http.Request) {
	agentFilter := r.URL.Query().Get("agent")

	// 内容修订没变的重拉直接 304（浏览器 HTTP 缓存自动带 If-None-Match）。
	etag := fmt.Sprintf(`"sessions-%d-%d"`, s.startNano, s.listRev.Load())
	w.Header().Set("ETag", etag)
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Vary", "Accept-Encoding")
	if r.Header.Get("If-None-Match") == etag {
		w.WriteHeader(http.StatusNotModified)
		return
	}

	if s.DB == nil {
		http.Error(w, "database unavailable", http.StatusInternalServerError)
		return
	}
	// Root filtering lives in exactly one place — the session-store predicate
	// (frozen collaboration contract); the handler must not re-filter lineage.
	// Backing child Sessions remain indexed and searchable but are not roots.
	list, err := s.DB.ListRootSessionSummaries(agentFilter)
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	bookmarkNotes, err := s.bookmarkNotes()
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}

	// One grouped query for every root's collaboration aggregate — never a
	// per-row query or filesystem read. A failure degrades to omitted
	// summaries (the same shape as unsupported/not-indexed), never a list
	// outage.
	collabSummaries, err := s.DB.CollaborationSummaries(agentFilter)
	if err != nil {
		log.Printf("GET /api/sessions: CollaborationSummaries: %v", err)
		collabSummaries = nil
	}

	// Compact record status (no paths). Missing rows stay omitted (unavailable).
	recordStatuses, err := s.DB.ListProvenanceStatusByAgent(agentFilter)
	if err != nil {
		log.Printf("GET /api/sessions: ListProvenanceStatusByAgent: %v", err)
		recordStatuses = nil
	}

	// Import provenance for migrated sessions. Same degrade-to-omitted
	// contract as collaboration summaries on failure.
	importSummaries, err := s.DB.ImportSummaries()
	if err != nil {
		log.Printf("GET /api/sessions: ImportSummaries: %v", err)
		importSummaries = nil
	}

	overrides := s.titleOverrides()
	sessions := make([]SessionSummary, 0, len(list))
	for _, sess := range list {
		// AI generations drive local agent CLIs from a scratch temp dir;
		// those CLIs log their own sessions, which are noise in this list.
		if llm.IsScratchCWD(sess.CWD) {
			continue
		}
		key := db.BookmarkKey(sess.AgentType, sess.ID)
		bookmarkNote, bookmarked := bookmarkNotes[key]
		sess.Bookmarked = bookmarked
		if t, ok := overrides[key]; ok {
			sess.Name = t
		}
		summary := s.sessionToSummary(sess)
		if bookmarked {
			summary.BookmarkNote = bookmarkNote
		}
		if agg, ok := collabSummaries[db.CollaborationKey(sess.AgentType, sess.ID)]; ok {
			summary.Collaboration = &CollaborationSummary{
				ChildCount:   agg.ChildCount,
				ActiveCount:  agg.ActiveCount,
				ProblemCount: agg.ProblemCount,
				Precision:    agg.Precision,
				ReasonCode:   agg.ReasonCode,
			}
		}
		if st, ok := recordStatuses[sess.AgentType+"\x00"+sess.ID]; ok {
			summary.RecordStatus = st
		}
		if rec, ok := importSummaries[sess.AgentType+"\x00"+sess.ID]; ok {
			summary.Imported = true
			summary.OriginHost = rec.OriginHost
			summary.OriginalAgentType = rec.OriginalAgentType
			summary.CaseLabel = rec.CaseLabel
		}
		sessions = append(sessions, summary)
	}

	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("X-Total-Count", fmt.Sprintf("%d", len(sessions)))
	writeJSONMaybeGzip(w, r, sessions)
}

// writeJSONMaybeGzip 编码 JSON；客户端支持时 gzip 压缩（几百 KB 的列表
// payload 压到几十 KB）。
func writeJSONMaybeGzip(w http.ResponseWriter, r *http.Request, v any) {
	if strings.Contains(r.Header.Get("Accept-Encoding"), "gzip") {
		w.Header().Set("Content-Encoding", "gzip")
		gz := gzip.NewWriter(w)
		defer gz.Close()
		json.NewEncoder(gz).Encode(v) //nolint:errcheck // 网络写失败无从补救
		return
	}
	json.NewEncoder(w).Encode(v) //nolint:errcheck
}

// sessionDetailResponse embeds SessionDetail so existing top-level session
// fields remain backward compatible, and nests resolved Agent capability
// status under agent_capabilities (Phase 4).
type sessionDetailResponse struct {
	*model.SessionDetail
	AgentCapabilities capability.SessionCapabilities `json:"agent_capabilities"`
}

func (s *Server) handleGetSession(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if id == "" {
		http.Error(w, "missing session id", http.StatusBadRequest)
		return
	}

	for _, rd := range s.Readers {
		detail, err := rd.GetSession(id)
		if err != nil {
			continue
		}
		if detail == nil {
			continue
		}

		if s.DB != nil {
			note, bookmarked, err := s.DB.GetBookmark(detail.AgentType, detail.ID)
			if err != nil {
				http.Error(w, err.Error(), http.StatusInternalServerError)
				return
			}
			detail.Bookmarked = bookmarked
			if bookmarked {
				detail.BookmarkNote = note
			}
			if t, _ := s.DB.TitleOverride(detail.AgentType, detail.ID); t != "" {
				detail.Name = t
			}
			// Prefer live reader provenance; if absent, hydrate stored snapshot.
			if detail.Provenance == nil {
				if p, ok, _ := s.DB.GetProvenance(detail.AgentType, detail.ID); ok {
					detail.Provenance = p
				}
			}
		}

		static, ok := reader.AgentDefinition(detail.AgentType)
		if !ok {
			// A discovered reader must always have a catalog entry; inventing
			// capabilities would hide the invariant failure.
			log.Printf("GET /api/sessions/%s: no catalog declaration for agent_type=%q", id, detail.AgentType)
			http.Error(w, "internal: unknown agent type", http.StatusInternalServerError)
			return
		}
		// ResolveSessionCapabilities already computes liveness once (provider
		// or timestamp heuristic). Reuse that result so top-level is_live and
		// agent_capabilities.liveness.is_live cannot diverge in one response.
		resolved, err := reader.ResolveSessionCapabilities(rd, detail, static)
		if err != nil {
			log.Printf("GET /api/sessions/%s: resolve capabilities: %v", id, err)
			http.Error(w, "internal: capability resolution failed", http.StatusInternalServerError)
			return
		}
		detail.IsLive = resolved.Liveness.IsLive

		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(sessionDetailResponse{
			SessionDetail:     detail,
			AgentCapabilities: resolved,
		})
		return
	}

	// Reader could not produce a body: if the session is indexed, return a
	// 200 metadata/provenance envelope instead of 404 (never-indexed stays 404).
	if s.DB != nil {
		if envelope, ok := s.metadataEnvelope(id); ok {
			w.Header().Set("Content-Type", "application/json")
			json.NewEncoder(w).Encode(envelope)
			return
		}
	}

	http.Error(w, "session not found", http.StatusNotFound)
}

// metadataEnvelope builds a 200 detail payload for indexed sessions whose
// live source is missing, metadata-only, or parser-unsupported.
func (s *Server) metadataEnvelope(id string) (sessionDetailResponse, bool) {
	sess, ok, err := s.DB.FindSessionRowByID(id)
	if err != nil || !ok {
		return sessionDetailResponse{}, false
	}
	detail := &model.SessionDetail{
		Session: sess,
		Turns:   []model.TurnVM{},
	}
	falseVal := false
	detail.RecordAvailable = &falseVal
	if p, ok, _ := s.DB.GetProvenance(sess.AgentType, sess.ID); ok {
		detail.Provenance = p
	}
	// Never invent complete when no provenance row exists.
	if note, bookmarked, err := s.DB.GetBookmark(sess.AgentType, sess.ID); err == nil {
		detail.Bookmarked = bookmarked
		if bookmarked {
			detail.BookmarkNote = note
		}
	}
	if t, _ := s.DB.TitleOverride(sess.AgentType, sess.ID); t != "" {
		detail.Name = t
	}

	var resolved capability.SessionCapabilities
	static, hasStatic := reader.AgentDefinition(sess.AgentType)
	if hasStatic {
		// Find matching reader if present for capability resolution; otherwise
		// resolve from static declaration only via a nil-reader-safe path.
		var rd reader.BaseSessionReader
		for _, r := range s.Readers {
			if r.AgentType() == sess.AgentType {
				rd = r
				break
			}
		}
		if rd != nil {
			if caps, err := reader.ResolveSessionCapabilities(rd, detail, static); err == nil {
				resolved = caps
				detail.IsLive = resolved.Liveness.IsLive
			}
		} else {
			resolved = capability.SessionCapabilities{
				AgentType:       static.AgentType,
				AdapterRevision: static.AdapterRevision,
			}
		}
	}
	return sessionDetailResponse{SessionDetail: detail, AgentCapabilities: resolved}, true
}

// handleRemoveFromIndex deletes SI index data for a source_missing tombstone
// without touching the agent source (which is already gone).
func (s *Server) handleRemoveFromIndex(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if id == "" {
		http.Error(w, "missing session id", http.StatusBadRequest)
		return
	}
	agentType := strings.TrimSpace(r.URL.Query().Get("agent"))
	if agentType == "" {
		http.Error(w, "missing agent type", http.StatusBadRequest)
		return
	}
	if s.DB == nil {
		http.Error(w, "database unavailable", http.StatusInternalServerError)
		return
	}
	sess, ok, err := s.DB.GetSessionRow(agentType, id)
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	if !ok {
		http.Error(w, "session not found", http.StatusNotFound)
		return
	}
	missing, err := s.DB.IsSourceMissing(sess.AgentType, sess.ID)
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	if !missing {
		http.Error(w, "only source_missing records can be removed from the index via this endpoint", http.StatusConflict)
		return
	}
	if err := s.DB.DeleteSessionData(sess.AgentType, sess.ID); err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	// Broadcast so every client (including the actor) drops the row from the sidebar.
	s.NotifySessionsChanged()
	w.WriteHeader(http.StatusNoContent)
}

// titleOverrides returns the display-title override map keyed by
// db.BookmarkKey, or nil when unavailable — callers treat nil as "no
// overrides" so a DB hiccup degrades to original names, never an error.
func (s *Server) titleOverrides() map[string]string {
	if s.DB == nil {
		return nil
	}
	m, err := s.DB.TitleOverrides()
	if err != nil {
		return nil
	}
	return m
}

func (s *Server) sessionToSummary(session model.Session) SessionSummary {
	isLive := model.IsSessionLive(session.UpdatedAt)
	for _, rd := range s.Readers {
		if rd.AgentType() == session.AgentType {
			isLive = reader.IsSessionLive(rd, session)
			break
		}
	}
	return SessionSummary{
		ID:                  session.ID,
		AgentType:           session.AgentType,
		Name:                session.Name,
		ModelName:           session.ModelName,
		ModelProvider:       session.ModelProvider,
		Repository:          session.Repository,
		Branch:              session.Branch,
		Project:             session.Project,
		CWD:                 session.CWD,
		ResumeID:            session.ResumeID,
		TurnCount:           session.TurnCount,
		HistoricalTurnCount: session.HistoricalTurnCount,
		RolledBackTurnCount: session.RolledBackTurnCount,
		MessageCount:        session.MessageCount,
		IsLive:              isLive,
		Bookmarked:          session.Bookmarked,
		CreatedAt:           model.FormatTime(session.CreatedAt),
		UpdatedAt:           model.FormatTime(session.UpdatedAt),
	}
}

// handleLiveRevision returns a cheap stat-level change marker for live-tail
// polling. 404 when no reader owns the session or its reader lacks the
// LiveRevisionProvider capability — the frontend then simply skips live tail.
func (s *Server) handleLiveRevision(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	for _, rd := range s.Readers {
		provider, ok := rd.(reader.LiveRevisionProvider)
		if !ok {
			continue
		}
		rev, err := provider.LiveRevision(id)
		if err != nil {
			continue
		}
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(map[string]int64{"revision": rev})
		return
	}
	http.Error(w, "live revision unavailable", http.StatusNotFound)
}

func (s *Server) bookmarkNotes() (map[string]string, error) {
	if s.DB == nil {
		return map[string]string{}, nil
	}
	return s.DB.BookmarkNotes()
}

func (s *Server) handleListBookmarks(w http.ResponseWriter, r *http.Request) {
	if s.DB == nil {
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode([]SessionSummary{})
		return
	}
	sessions, err := s.DB.ListBookmarkedSessions()
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}

	overrides := s.titleOverrides()
	summaries := make([]SessionSummary, 0, len(sessions))
	for _, bm := range sessions {
		if t, ok := overrides[db.BookmarkKey(bm.AgentType, bm.SessionID)]; ok {
			bm.Name = t
		}
		ss := SessionSummary{
			ID:            bm.SessionID,
			AgentType:     bm.AgentType,
			BookmarkNote:  bm.Note,
			Name:          bm.Name,
			ModelName:     bm.ModelName,
			ModelProvider: bm.ModelProvider,
			Repository:    bm.Repository,
			Project:       bm.Project,
			CWD:           bm.CWD,
			TurnCount:     bm.TurnCount,
			MessageCount:  bm.MessageCount,
			Branch:        bm.Branch,
			IsLive:        false,
			Bookmarked:    true,
			CreatedAt:     bm.BookmarkCreatedAt,
			UpdatedAt:     bm.SessionUpdatedAt,
		}
		// Legacy bookmark without metadata: hydrate from reader once and
		// backfill so subsequent requests are pure SQL.
		if bm.Name == "" {
			for _, rd := range s.Readers {
				if rd.AgentType() != bm.AgentType {
					continue
				}
				if detail, e := rd.GetSession(bm.SessionID); e == nil && detail != nil {
					ss = s.sessionToSummary(detail.Session)
					ss.Bookmarked = true
					ss.BookmarkNote = bm.Note
					s.DB.UpdateBookmarkMeta(db.BookmarkedSession{
						AgentType:        bm.AgentType,
						SessionID:        bm.SessionID,
						Name:             ss.Name,
						ModelName:        ss.ModelName,
						ModelProvider:    ss.ModelProvider,
						Repository:       ss.Repository,
						Project:          ss.Project,
						CWD:              ss.CWD,
						PreviewText:      detail.PreviewText,
						TurnCount:        ss.TurnCount,
						MessageCount:     ss.MessageCount,
						Branch:           ss.Branch,
						SessionUpdatedAt: ss.UpdatedAt,
					})
				}
				break
			}
		}
		summaries = append(summaries, ss)
	}
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(summaries)
}

func (s *Server) handleAddBookmark(w http.ResponseWriter, r *http.Request) {
	s.handleBookmarkWrite(w, r, true)
}

func (s *Server) handleRemoveBookmark(w http.ResponseWriter, r *http.Request) {
	s.handleBookmarkWrite(w, r, false)
}

func (s *Server) handleBookmarkWrite(w http.ResponseWriter, r *http.Request, add bool) {
	if s.DB == nil {
		http.Error(w, "database unavailable", http.StatusInternalServerError)
		return
	}
	id := r.PathValue("id")
	agentType := r.URL.Query().Get("agent")
	if id == "" {
		http.Error(w, "missing session id", http.StatusBadRequest)
		return
	}
	if agentType == "" {
		http.Error(w, "missing agent", http.StatusBadRequest)
		return
	}

	var err error
	if add {
		err = s.DB.AddBookmark(agentType, id)
		// Store session metadata so listing bookmarks is a pure SQL query.
		if err == nil {
			for _, rd := range s.Readers {
				if rd.AgentType() != agentType {
					continue
				}
				if detail, e := rd.GetSession(id); e == nil && detail != nil {
					ss := s.sessionToSummary(detail.Session)
					s.DB.UpdateBookmarkMeta(db.BookmarkedSession{
						AgentType:        agentType,
						SessionID:        id,
						Name:             ss.Name,
						ModelName:        ss.ModelName,
						ModelProvider:    ss.ModelProvider,
						Repository:       ss.Repository,
						Project:          ss.Project,
						CWD:              ss.CWD,
						PreviewText:      detail.PreviewText,
						TurnCount:        ss.TurnCount,
						MessageCount:     ss.MessageCount,
						Branch:           ss.Branch,
						SessionUpdatedAt: ss.UpdatedAt,
					})
				}
				break
			}
		}
	} else {
		err = s.DB.RemoveBookmark(agentType, id)
	}
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	s.bumpListRev()
	w.WriteHeader(http.StatusNoContent)
}

type bookmarkNoteRequest struct {
	Note string `json:"note"`
}

func (s *Server) handleUpdateBookmarkNote(w http.ResponseWriter, r *http.Request) {
	if rejectUnsafeWrite(w, r) || !s.requireDB(w) {
		return
	}
	id := r.PathValue("id")
	agentType := r.URL.Query().Get("agent")
	if id == "" {
		http.Error(w, "missing session id", http.StatusBadRequest)
		return
	}
	if agentType == "" {
		http.Error(w, "missing agent", http.StatusBadRequest)
		return
	}
	bookmarked, err := s.DB.IsBookmarked(agentType, id)
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	if !bookmarked {
		http.Error(w, "bookmark not found", http.StatusNotFound)
		return
	}
	var req bookmarkNoteRequest
	r.Body = http.MaxBytesReader(w, r.Body, 8192)
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		http.Error(w, "invalid json", http.StatusBadRequest)
		return
	}
	note := strings.TrimSpace(req.Note)
	if len([]rune(note)) > 2000 {
		http.Error(w, "note is too long", http.StatusBadRequest)
		return
	}
	if err := s.DB.UpdateBookmarkNote(agentType, id, note); err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	s.bumpListRev()
	w.WriteHeader(http.StatusNoContent)
}

// handleRenderSession returns the Phase 2 ANSI terminal text for a session,
// for xterm.js to write() directly once the frontend TerminalPanel exists.
//
// Goes through the shared reader.BaseSessionReader.RenderANSI interface
// method rather than a concrete-type assertion — Codex/Copilot return a
// clear "not yet implemented" error from their stub implementations, so
// this loop just tries each reader in turn the same way handleGetSession
// already does, with no special-casing for which agent type is involved.
func (s *Server) handleRenderSession(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if id == "" {
		http.Error(w, "missing session id", http.StatusBadRequest)
		return
	}

	cols, _ := strconv.Atoi(r.URL.Query().Get("cols"))
	opts := render.ParseTimestampKinds(r.URL.Query().Get("ts"))

	// Optional invocation dimension (collaboration contract): embedded and
	// backed invocations route through the stored graph; the root invocation
	// and legacy no-invocation requests keep the current behavior.
	if invocationID := r.URL.Query().Get("invocation"); invocationID != "" {
		if s.routeInvocationRender(w, r, id, invocationID, cols, opts) {
			return
		}
	}

	var lastErr error
	for _, rd := range s.Readers {
		ansi, err := s.renderANSIFor(rd, id, cols, opts)
		if err != nil {
			lastErr = err
			continue
		}
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.Write([]byte(ansi))
		return
	}

	msg := "session not found or rendering not supported for its agent type"
	if lastErr != nil {
		msg = lastErr.Error()
	}
	http.Error(w, msg, http.StatusNotFound)
}

func (s *Server) handleSessionEdits(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if id == "" {
		http.Error(w, "missing session id", http.StatusBadRequest)
		return
	}
	for _, rd := range s.Readers {
		events, err := s.renderEventsFor(rd, id)
		if err != nil {
			continue
		}
		var edits []model.EditCall
		for _, evt := range events {
			if evt.Type != "ToolInvocation" {
				continue
			}
			edits = append(edits, model.ExtractEditCalls(evt)...)
		}
		if edits == nil {
			edits = []model.EditCall{}
		}
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(edits)
		return
	}
	http.Error(w, "session not found", http.StatusNotFound)
}

// handleSessionToolOutputs returns the full content of every tool output
// segment the terminal render truncates, in document order. The frontend's
// "点击展开" affordance indexes into this array via the "trunc" positions'
// payload.output_index (both sides enumerate segments identically).
func (s *Server) handleSessionToolOutputs(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if id == "" {
		http.Error(w, "missing session id", http.StatusBadRequest)
		return
	}
	for _, rd := range s.Readers {
		events, err := s.renderEventsFor(rd, id)
		if err != nil {
			continue
		}
		outputs := render.CollectTruncatedOutputs(events)
		if outputs == nil {
			outputs = []render.TruncatedOutput{}
		}
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(outputs)
		return
	}
	http.Error(w, "session not found", http.StatusNotFound)
}

type positionsResponse struct {
	SessionID  string              `json:"session_id"`
	AgentType  string              `json:"agent_type"`
	Revision   int64               `json:"revision"`
	Cols       int                 `json:"cols"`
	TotalLines int                 `json:"total_lines"`
	Positions  []positionEntryJSON `json:"positions"`
}

type positionEntryJSON struct {
	PositionKey string         `json:"position_key"`
	Kind        string         `json:"kind"`
	TurnIndex   int            `json:"turn_index"`
	LineStart   int            `json:"line_start"`
	LineEnd     *int           `json:"line_end,omitempty"`
	Label       string         `json:"label"`
	Severity    string         `json:"severity,omitempty"`
	Payload     map[string]any `json:"payload,omitempty"`
}

func positionCacheToResponse(c *db.PositionCache) positionsResponse {
	entries := make([]positionEntryJSON, 0, len(c.Positions))
	for _, p := range c.Positions {
		entries = append(entries, positionEntryJSON{
			PositionKey: p.PositionKey,
			Kind:        p.Kind,
			TurnIndex:   p.TurnIndex,
			LineStart:   p.LineStart,
			LineEnd:     p.LineEnd,
			Label:       p.Label,
			Severity:    p.Severity,
			Payload:     p.Payload,
		})
	}
	return positionsResponse{
		SessionID:  c.SessionID,
		AgentType:  c.AgentType,
		Revision:   c.Revision,
		Cols:       c.Cols,
		TotalLines: c.TotalLines,
		Positions:  entries,
	}
}

// positionsRevision derives the position-cache key from session content,
// renderer layout version, and render options. Hashed rather than additive:
// SessionRevision is a UnixNano timestamp, so adding a small option mask
// could collide with a genuinely newer revision of the same session.
func positionsRevision(sess model.Session, opts render.Options) int64 {
	return render.PositionsRevision(sess, opts)
}

// buildPositionCache generates and stores one layout's positions for a
// session: render events → formatter positions → semantic key-event outline,
// merged and ordered with the shared tie-breaker, then persisted so later
// requests at the same (revision, cols) are pure cache reads. Shared by the
// positions endpoint and anything else that needs a stored layout.
func (s *Server) buildPositionCache(
	rd reader.BaseSessionReader,
	sess *model.Session,
	sessDetail *model.SessionDetail,
	id string,
	cols int,
	opts render.Options,
	revision int64,
) (*db.PositionCache, error) {
	if s.DB == nil {
		return nil, fmt.Errorf("database unavailable")
	}
	entries, totalLines, err := s.buildPositions(rd, sessDetail, id, cols, opts)
	if err != nil {
		return nil, err
	}
	if err := s.DB.SavePositionCache(sess.AgentType, id, revision, cols, totalLines, entries); err != nil {
		return nil, err
	}
	return &db.PositionCache{
		AgentType:  sess.AgentType,
		SessionID:  id,
		Revision:   revision,
		Cols:       cols,
		TotalLines: totalLines,
		Positions:  entries,
	}, nil
}

// buildPositions generates one layout's positions for a session without
// storing them: render events → formatter positions → semantic key-event
// outline, merged and ordered with the shared tie-breaker. Callers that only
// need derived metadata (the sub-session summary builder) use this directly so
// background work never takes the SQLite write lock and never prunes another
// layout's cache.
func (s *Server) buildPositions(
	rd reader.BaseSessionReader,
	sessDetail *model.SessionDetail,
	id string,
	cols int,
	opts render.Options,
) ([]db.PositionEntry, int, error) {
	events, err := s.renderEventsFor(rd, id)
	if err != nil {
		return nil, 0, err
	}
	fr := render.FormatEventsResultOpts(events, cols, opts)

	// The semantic outline also uses session-detail facts; when the
	// meta fast path was taken above, fetch the detail lazily — only
	// the cache-miss build path pays for it. A failure here means the
	// session became unreadable mid-request; fail the build rather
	// than degrade to a detail-less outline.
	detail := sessDetail
	if detail == nil {
		d, derr := rd.GetSession(id)
		if derr != nil || d == nil {
			if derr == nil {
				derr = fmt.Errorf("session detail unavailable: %s", id)
			}
			return nil, 0, derr
		}
		detail = d
	}

	// Merge the sparse key-event outline into the core positions and order
	// the combined set with the shared tie-breaker.
	outline, ostats := render.BuildSemanticOutline(render.SemanticOutlineInput{
		Events:        events,
		Detail:        detail,
		CorePositions: fr.Positions,
	})
	rpositions := append(fr.Positions, outline...)
	render.SortPositions(rpositions)
	if ostats.Emitted > 0 || ostats.SkippedNoLanding > 0 {
		log.Printf("positions build %s: outline candidates=%d emitted=%d skipped_no_landing=%d by_category=%v",
			id, ostats.Candidates, ostats.Emitted, ostats.SkippedNoLanding, ostats.ByCategory)
	}

	// TotalLines is the formatter's exact line-tracker result — output
	// after the last marker counts too.
	totalLines := fr.TotalLines
	entries := make([]db.PositionEntry, 0, len(rpositions))
	for _, rp := range rpositions {
		entries = append(entries, db.PositionEntry{
			PositionKey: rp.PositionKey,
			Kind:        rp.Kind,
			TurnIndex:   rp.TurnIndex,
			LineStart:   rp.LineStart,
			LineEnd:     rp.LineEnd,
			Label:       rp.Label,
			Severity:    rp.Severity,
			Payload:     rp.Payload,
		})
	}
	return entries, totalLines, nil
}

func (s *Server) handleSessionPositions(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if id == "" {
		http.Error(w, "missing session id", http.StatusBadRequest)
		return
	}

	cols, _ := strconv.Atoi(r.URL.Query().Get("cols"))
	if cols <= 0 {
		cols = render.TermWidth
	}

	// Find session and its reader. Prefer the cheap head/tail meta scan when
	// the reader offers it: the revision below only needs UpdatedAt, and a
	// full GetSession parse of a long session costs seconds even when the
	// position cache then hits.
	var sess *model.Session
	var sessDetail *model.SessionDetail
	var foundReader reader.BaseSessionReader
	for _, rd := range s.Readers {
		if mp, ok := rd.(reader.SessionMetaProvider); ok {
			meta, err := mp.GetSessionMeta(id)
			if err != nil || meta == nil {
				continue
			}
			sess = meta
			foundReader = rd
			break
		}
		detail, err := rd.GetSession(id)
		if err != nil || detail == nil {
			continue
		}
		s := detail.Session
		sess = &s
		sessDetail = detail
		foundReader = rd
		break
	}
	if sess == nil {
		http.Error(w, "session not found", http.StatusNotFound)
		return
	}

	opts := render.ParseTimestampKinds(r.URL.Query().Get("ts"))

	// Renderer layout changes shift line numbers, so the cache key must
	// change with FormatVersion and render options as well as with session
	// content.
	revision := positionsRevision(*sess, opts)

	// Cache hit: return immediately.
	if cached, err := s.DB.GetPositionCache(sess.AgentType, id, revision, cols); err == nil && cached != nil {
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(positionCacheToResponse(cached))
		return
	}

	// Cache miss: generate, timeout after 1500ms.
	type buildResult struct {
		cache *db.PositionCache
		err   error
	}
	ch := make(chan buildResult, 1)

	go func() {
		cached, err := s.buildPositionCache(foundReader, sess, sessDetail, id, cols, opts, revision)
		ch <- buildResult{cache: cached, err: err}
	}()

	timer := time.NewTimer(1500 * time.Millisecond)
	defer timer.Stop()

	select {
	case res := <-ch:
		if res.err != nil {
			http.Error(w, res.err.Error(), http.StatusInternalServerError)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(positionCacheToResponse(res.cache))
	case <-timer.C:
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusAccepted)
		json.NewEncoder(w).Encode(map[string]string{"status": "building"})
	}
}

func (s *Server) handleSessionAnalytics(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	for _, reader := range s.Readers {
		detail, err := reader.GetSession(id)
		if err != nil || detail == nil {
			continue
		}

		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(analytics.Compute(detail))
		return
	}
	http.Error(w, "session not found", http.StatusNotFound)
}

// AgentInfo is the GET /api/agents entry for one supported Agent.
//
// The catalog always includes every registered Agent (even when local storage
// is absent). SessionCount is zero for undiscovered Agents — the API does not
// invent counts. CanDelete / CanTerminate are derived from the adapter-owned
// capability declaration so the UI does not hard-code agent types.
type AgentInfo struct {
	Type                 string                                                       `json:"type"`
	DisplayName          string                                                       `json:"display_name"`
	AdapterRevision      int                                                          `json:"adapter_revision"`
	Discovered           bool                                                         `json:"discovered"`
	SessionCount         int                                                          `json:"session_count"`
	CanDelete            bool                                                         `json:"can_delete"`
	CanTerminate         bool                                                         `json:"can_terminate"`
	Capabilities         map[capability.CapabilityID]capability.CapabilityDeclaration `json:"capabilities"`
	TerminalPresentation presentation.PublicSummary                                   `json:"terminal_presentation"`
	MigrationState       presentation.MigrationState                                  `json:"migration_state,omitempty"`
}

func (s *Server) handleListAgents(w http.ResponseWriter, r *http.Request) {
	// Index discovered readers by AgentType for the discovered flag. Catalog
	// definitions remain the outer loop so Agents without local storage still
	// appear. Session counts prefer the index DB (cheap GROUP BY) over per-
	// Agent ListSessions disk scans, which can take tens of seconds.
	byType := make(map[string]reader.BaseSessionReader, len(s.Readers))
	for _, rd := range s.Readers {
		byType[rd.AgentType()] = rd
	}

	var dbCounts map[string]int
	if s.DB != nil {
		counts, err := s.DB.CountRootSessionsByAgent()
		if err != nil {
			log.Printf("GET /api/agents: CountRootSessionsByAgent: %v", err)
		} else {
			dbCounts = counts
		}
	}

	defs := reader.RegisteredAgentDefinitions()
	agents := make([]AgentInfo, 0, len(defs))
	for _, def := range defs {
		caps := def.Capabilities
		info := AgentInfo{
			Type:                 caps.AgentType,
			DisplayName:          caps.DisplayName,
			AdapterRevision:      caps.AdapterRevision,
			Capabilities:         caps.Capabilities,
			CanDelete:            caps.Capabilities[capability.CapabilityDelete].State == capability.CapabilityExact,
			CanTerminate:         caps.Capabilities[capability.CapabilityTerminate].State == capability.CapabilityExact,
			TerminalPresentation: presentation.NewPublicSummary(presentation.Resolve(def.Presentation)),
			MigrationState:       def.MigrationState,
		}
		if rd, ok := byType[caps.AgentType]; ok {
			info.Discovered = true
			if dbCounts != nil {
				info.SessionCount = dbCounts[caps.AgentType]
			} else {
				// No DB (or count query failed): fall back to reader ListSessions
				// so tests without a database and degraded runtimes still work.
				sessions, err := rd.ListSessions()
				if err != nil {
					// Keep the Agent in the catalog as discovered; do not invent a
					// count. Surface the failure in logs so a stuck reader is visible.
					log.Printf("GET /api/agents: ListSessions(%s): %v", caps.AgentType, err)
				} else {
					for _, sess := range sessions {
						if !sess.IsSubagent {
							info.SessionCount++
						}
					}
				}
			}
		}
		agents = append(agents, info)
	}

	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(agents)
}

func (s *Server) handleIndexStatus(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	if s.indexStatus == nil {
		json.NewEncoder(w).Encode(IndexProgress{State: "idle", Percent: 100, Message: "unavailable"})
		return
	}
	json.NewEncoder(w).Encode(s.indexStatus.SnapshotProgress())
}

// handleVersion 返回构建期注入的版本信息。release 构建 Commit 为空，
// 前端据此区分「关于」页是否展示开发构建信息。
func (s *Server) handleVersion(w http.ResponseWriter, r *http.Request) {
	version := s.Version
	if version == "" {
		version = "dev"
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	json.NewEncoder(w).Encode(map[string]interface{}{
		"version": version,
		"commit":  s.Commit,
		"appMode": s.AppMode,
	})
}

// handleOpenURL 在 --app 桌面窗口模式下把新窗口/外链请求转发给系统浏览器：
// 内嵌 webview 不处理 window.open / target=_blank，由前端检测到 appMode 后
// 改调本端点。只接受 http/https 绝对链接，其余 400；未注入打开器时 503。
func (s *Server) handleOpenURL(w http.ResponseWriter, r *http.Request) {
	if s.openURL == nil {
		http.Error(w, "external opener unavailable", http.StatusServiceUnavailable)
		return
	}
	var body struct {
		URL string `json:"url"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 8192)).Decode(&body); err != nil || body.URL == "" {
		http.Error(w, "invalid request body", http.StatusBadRequest)
		return
	}
	parsed, err := url.Parse(body.URL)
	if err != nil || parsed.Host == "" || (parsed.Scheme != "http" && parsed.Scheme != "https") {
		http.Error(w, "only absolute http/https URLs are supported", http.StatusBadRequest)
		return
	}
	// 失败只记录日志：UI 已经给出点击反馈，不必让前端感知打开器不可用。
	s.openURL(body.URL)
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handleSearch(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query().Get("q")
	if q == "" {
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode([]map[string]string{})
		return
	}

	agentType, sessionID := r.URL.Query().Get("agent_type"), r.URL.Query().Get("session_id")
	if agentType != "" && sessionID != "" {
		offset, _ := strconv.Atoi(r.URL.Query().Get("offset"))
		matches, err := s.DB.SearchSessionMatches(r.Context(), agentType, sessionID, q, max(0, offset))
		if err != nil {
			http.Error(w, "search error", http.StatusInternalServerError)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(matches)
		return
	}

	results, err := s.DB.SearchTurns(q, 30)
	if err != nil {
		http.Error(w, "search error", http.StatusInternalServerError)
		return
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

	type result struct {
		SessionID     string `json:"session_id"`
		AgentType     string `json:"agent_type"`
		Project       string `json:"project"`
		Name          string `json:"name"`
		UpdatedAt     string `json:"updated_at"`
		Match         string `json:"match"`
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
	out := make([]result, 0, len(results))
	for _, r := range results {
		meta := metas[r.AgentType+"\x00"+r.SessionID]
		updatedAt := ""
		if !meta.UpdatedAt.IsZero() {
			updatedAt = model.FormatTime(meta.UpdatedAt)
		}
		key := r.AgentType + "\x00" + r.SessionID
		stale := staleKeys[key]
		entry := result{
			SessionID:     r.SessionID,
			AgentType:     r.AgentType,
			Project:       meta.Project,
			Name:          meta.Name,
			UpdatedAt:     updatedAt,
			Match:         r.Match,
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

	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(out)
}

func countDone(todos []model.Todo) int {
	n := 0
	for _, t := range todos {
		if t.Status == "done" {
			n++
		}
	}
	return n
}

func (s *Server) handleExportSession(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	for _, reader := range s.Readers {
		detail, err := reader.GetSession(id)
		if err != nil || detail == nil {
			continue
		}

		var md strings.Builder
		fmt.Fprintf(&md, "# %s\n\n", detail.Name)
		if detail.Repository != "" {
			fmt.Fprintf(&md, "**Repo:** %s", detail.Repository)
			if detail.Branch != "" {
				fmt.Fprintf(&md, " @%s", detail.Branch)
			}
			md.WriteString("\n")
		}
		fmt.Fprintf(&md, "**Model:** %s | **Turns:** %d | **Todos:** %d/%d done\n\n",
			detail.ModelName, len(detail.Turns),
			countDone(detail.Todos), len(detail.Todos))
		md.WriteString("---\n\n")

		for _, t := range detail.Turns {
			fmt.Fprintf(&md, "## Turn %d\n\n", t.TurnIndex)
			if t.UserMessage != "" {
				fmt.Fprintf(&md, "**User:** %s\n\n", t.UserMessage)
			}
			if t.AssistantMessage != "" {
				fmt.Fprintf(&md, "**Assistant:** %s\n\n", t.AssistantMessage)
			}
			if len(t.ToolNames) > 0 {
				fmt.Fprintf(&md, "*Tools: %s*\n\n", strings.Join(t.ToolNames, ", "))
			}
			fmt.Fprintf(&md, "*%d tokens | %s*\n\n---\n\n",
				t.TokenUsage.TotalTokens(),
				formatDur(t.DurationMs))
		}

		filename := fmt.Sprintf("session-%s.md", id[:8])
		w.Header().Set("Content-Type", "text/markdown; charset=utf-8")
		w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="%s"`, filename))
		w.Write([]byte(md.String()))
		return
	}
	http.Error(w, "session not found", http.StatusNotFound)
}

func formatDur(ms int64) string {
	if ms < 1000 {
		return fmt.Sprintf("%dms", ms)
	}
	if ms < 60000 {
		return fmt.Sprintf("%.1fs", float64(ms)/1000)
	}
	return fmt.Sprintf("%dm%ds", ms/60000, (ms%60000)/1000)
}
