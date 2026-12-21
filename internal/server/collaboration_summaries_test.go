package server

import (
	"net/http"
	"testing"
	"time"

	"github.com/bbsteel/session-insight/internal/collaboration"
	"github.com/bbsteel/session-insight/internal/db"
	"github.com/bbsteel/session-insight/internal/model"
	"github.com/bbsteel/session-insight/internal/reader"
)

// backedChild is a child invocation with a standalone backing session.
func backedChild(agentType, sessionID, nativeID, backingSessionID string) collaboration.AgentInvocation {
	inv := apiChild(agentType, sessionID, nativeID, collaboration.StatusCompleted)
	inv.BackingSession = &collaboration.BackingSessionRef{AgentType: agentType, SessionID: backingSessionID}
	return inv
}

func waitForSummaryBuilder(t *testing.T, srv *Server) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if srv.summaries.idle() {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("background summary builder did not become idle")
}

func summariesBySession(t *testing.T, body map[string]any) map[string]map[string]any {
	t.Helper()
	raw, _ := body["summaries"].([]any)
	bySession := map[string]map[string]any{}
	for _, item := range raw {
		entry, _ := item.(map[string]any)
		bySession[entry["session_id"].(string)] = entry
	}
	return bySession
}

// The batch is index-only and asynchronous: the first response carries the
// children already in the index and reports the rest as pending (queued to
// the background builder, never built inside the request). After the builder
// drains, the same batch returns every backed child.
func TestGetCollaborationSummariesIsIndexOnlyThenCompletes(t *testing.T) {
	database := openCollabAPIDB(t)
	seedCollabSession(t, database, "codex", "root", false)
	seedCollabSession(t, database, "codex", "child-cached", true)
	seedCollabSession(t, database, "codex", "child-fresh", true)

	graph := apiCollabGraph("codex", "root", 100,
		backedChild("codex", "root", "cached", "child-cached"),
		backedChild("codex", "root", "fresh", "child-fresh"),
		apiChild("codex", "root", "embedded", collaboration.StatusCompleted),
	)
	if err := database.ReplaceCollaborationGraph(graph); err != nil {
		t.Fatal(err)
	}

	// One child already has positions in the index: its counts come from the
	// index without touching the reader.
	if err := database.SavePositionCache("codex", "child-cached", 7, 80, 500, []db.PositionEntry{
		{PositionKey: "user:0", Kind: "user", TurnIndex: 0, LineStart: 1},
		{PositionKey: "assistant:0", Kind: "assistant", TurnIndex: 0, LineStart: 2},
		{PositionKey: "assistant:1", Kind: "assistant", TurnIndex: 0, LineStart: 3},
		{PositionKey: "tool:0:4", Kind: "tool", TurnIndex: 0, LineStart: 4},
		{PositionKey: "outline:0", Kind: "outline", TurnIndex: 0, LineStart: 5},
		{PositionKey: "fold:0", Kind: "fold", TurnIndex: 0, LineStart: 4},
	}); err != nil {
		t.Fatal(err)
	}

	stub := &collabStubReader{agentType: "codex", eventsByID: map[string][]model.RenderEvent{
		"child-fresh": {
			{Type: "UserPrompt", TurnIndex: 0, Text: "do the thing"},
			{Type: "TextChunk", TurnIndex: 0, Text: "working on it"},
			{Type: "ToolInvocation", TurnIndex: 0, ToolName: "exec", ToolCallID: "call-1", ToolInput: map[string]any{"command": "ls"}},
			{Type: "ToolResult", TurnIndex: 0, ToolCallID: "call-1", Stdout: "ok", ExitCode: 0},
		},
	}}
	srv := New(database, []reader.BaseSessionReader{stub})

	w, body := getJSON(t, srv, "/api/sessions/root/collaboration/summaries?agent=codex", nil)
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d: %s", w.Code, w.Body.String())
	}
	if got := body["pending"]; got != float64(1) {
		t.Fatalf("pending = %v, want 1 (the child without indexed positions)", got)
	}
	first := summariesBySession(t, body)
	if _, ok := first["child-fresh"]; ok {
		t.Error("child without indexed positions must not be built inside the request")
	}
	if _, ok := first["root"]; ok {
		t.Error("root session must not appear in its own child summaries")
	}
	if _, ok := first["embedded"]; ok {
		t.Error("child without a backing session must not appear")
	}
	cached := first["child-cached"]
	if cached == nil {
		t.Fatal("index-backed child missing from the batch")
	}
	if cached["interaction_count"] != float64(3) || cached["tool_count"] != float64(1) || cached["outline_count"] != float64(1) {
		t.Errorf("cached child counts = %v, want interaction=3 tool=1 outline=1", cached)
	}
	if cached["total_lines"] != float64(500) {
		t.Errorf("cached child total_lines = %v, want 500", cached["total_lines"])
	}

	// The background builder computes the missing child; the next batch is
	// index-only and complete.
	waitForSummaryBuilder(t, srv)
	w2, body2 := getJSON(t, srv, "/api/sessions/root/collaboration/summaries?agent=codex", nil)
	if w2.Code != http.StatusOK {
		t.Fatalf("second batch status = %d: %s", w2.Code, w2.Body.String())
	}
	if got := body2["pending"]; got != float64(0) {
		t.Fatalf("second batch pending = %v, want 0", got)
	}
	second := summariesBySession(t, body2)
	fresh := second["child-fresh"]
	if fresh == nil {
		t.Fatal("background-built child missing from the second batch")
	}
	if fresh["interaction_count"].(float64) < 2 || fresh["tool_count"].(float64) < 1 {
		t.Errorf("computed child counts = %v, want at least interaction=2 tool=1", fresh)
	}
}

// A root without a stored graph keeps the typed failures of the detail
// endpoint: no batch is invented for unindexed / unsupported sessions.
func TestGetCollaborationSummariesTypedFailures(t *testing.T) {
	database := openCollabAPIDB(t)
	seedCollabSession(t, database, "codex", "plain", false)
	srv := New(database, []reader.BaseSessionReader{&collabStubReader{agentType: "codex"}})

	w, body := getJSON(t, srv, "/api/sessions/plain/collaboration/summaries?agent=codex", nil)
	if w.Code != http.StatusNotFound || body["code"] != "collaboration_not_indexed" {
		t.Fatalf("unindexed root: status=%d body=%v, want 404 collaboration_not_indexed", w.Code, body)
	}

	w, body = getJSON(t, srv, "/api/sessions/missing/collaboration/summaries?agent=codex", nil)
	if w.Code != http.StatusNotFound || body["code"] != "session_not_found" {
		t.Fatalf("unknown session: status=%d body=%v, want 404 session_not_found", w.Code, body)
	}
}
