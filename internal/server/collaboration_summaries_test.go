package server

import (
	"net/http"
	"testing"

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

// The sub-session metadata batch must return every backed child's navigation
// counts in one response: index-only for a child whose positions were already
// built, computed once for a child without a cache, and nothing for children
// without a backing session or for the root itself.
func TestGetCollaborationSummariesReturnsEveryBackedChild(t *testing.T) {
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

	// One child already has positions in the index: its counts must come from
	// the index without touching the reader.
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
	if got := body["pending"]; got != float64(0) {
		t.Errorf("pending = %v, want 0 (every child resolved in one batch)", got)
	}
	rawSummaries, _ := body["summaries"].([]any)
	if len(rawSummaries) != 2 {
		t.Fatalf("summaries = %d, want 2 (backed children only): %s", len(rawSummaries), w.Body.String())
	}
	bySession := map[string]map[string]any{}
	for _, raw := range rawSummaries {
		entry, _ := raw.(map[string]any)
		bySession[entry["session_id"].(string)] = entry
	}
	if _, ok := bySession["root"]; ok {
		t.Error("root session must not appear in its own child summaries")
	}
	if _, ok := bySession["embedded"]; ok {
		t.Error("child without a backing session must not appear")
	}

	cached := bySession["child-cached"]
	if cached == nil {
		t.Fatal("index-backed child missing from the batch")
	}
	if cached["interaction_count"] != float64(3) || cached["tool_count"] != float64(1) || cached["outline_count"] != float64(1) {
		t.Errorf("cached child counts = %v, want interaction=3 tool=1 outline=1", cached)
	}
	if cached["total_lines"] != float64(500) {
		t.Errorf("cached child total_lines = %v, want 500", cached["total_lines"])
	}

	fresh := bySession["child-fresh"]
	if fresh == nil {
		t.Fatal("child without a position cache was not computed in the batch")
	}
	if fresh["interaction_count"].(float64) < 2 || fresh["tool_count"].(float64) < 1 {
		t.Errorf("computed child counts = %v, want at least interaction=2 tool=1", fresh)
	}

	// The computed child's positions are now in the index, so a second batch
	// is index-only (same numbers, no rebuild).
	w2, body2 := getJSON(t, srv, "/api/sessions/root/collaboration/summaries?agent=codex", nil)
	if w2.Code != http.StatusOK {
		t.Fatalf("second batch status = %d: %s", w2.Code, w2.Body.String())
	}
	rawSummaries2, _ := body2["summaries"].([]any)
	if len(rawSummaries2) != 2 {
		t.Fatalf("second batch summaries = %d, want 2", len(rawSummaries2))
	}
	for _, raw := range rawSummaries2 {
		entry, _ := raw.(map[string]any)
		if entry["session_id"] == "child-fresh" && entry["tool_count"] != fresh["tool_count"] {
			t.Errorf("second batch tool_count = %v, want stable %v", entry["tool_count"], fresh["tool_count"])
		}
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
