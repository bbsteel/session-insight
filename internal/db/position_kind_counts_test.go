package db

import "testing"

// PositionKindCounts is the index-only source for the sub-session metadata
// batch: it must report the newest cached layout's per-kind counts and total
// lines, and report "no cache" (ok=false) for a session that was never built.
func TestPositionKindCountsUsesNewestCachedLayout(t *testing.T) {
	conn := openTestDB(t)

	if _, _, ok, err := conn.PositionKindCounts("codex", "never-built"); err != nil || ok {
		t.Fatalf("missing cache: ok=%v err=%v, want ok=false err=nil", ok, err)
	}

	entries := []PositionEntry{
		{PositionKey: "user:0", Kind: "user", TurnIndex: 0, LineStart: 1},
		{PositionKey: "assistant:0", Kind: "assistant", TurnIndex: 0, LineStart: 2},
		{PositionKey: "assistant:1", Kind: "assistant", TurnIndex: 0, LineStart: 3},
		{PositionKey: "tool:0:4", Kind: "tool", TurnIndex: 0, LineStart: 4},
		{PositionKey: "tool:0:5", Kind: "tool", TurnIndex: 0, LineStart: 5},
		{PositionKey: "fold:0", Kind: "fold", TurnIndex: 0, LineStart: 4},
		{PositionKey: "outline:0", Kind: "outline", TurnIndex: 0, LineStart: 6},
	}
	if err := conn.SavePositionCache("codex", "child-1", 100, 80, 1234, entries); err != nil {
		t.Fatalf("save cache: %v", err)
	}

	counts, totalLines, ok, err := conn.PositionKindCounts("codex", "child-1")
	if err != nil || !ok {
		t.Fatalf("counts: ok=%v err=%v, want ok=true err=nil", ok, err)
	}
	if totalLines != 1234 {
		t.Errorf("totalLines = %d, want 1234", totalLines)
	}
	want := map[string]int{"user": 1, "assistant": 2, "tool": 2, "fold": 1, "outline": 1}
	for kind, n := range want {
		if counts[kind] != n {
			t.Errorf("counts[%q] = %d, want %d", kind, counts[kind], n)
		}
	}

	// Another session's cache must not leak in.
	if _, _, ok, err := conn.PositionKindCounts("codex", "child-2"); err != nil || ok {
		t.Fatalf("other session: ok=%v err=%v, want ok=false err=nil", ok, err)
	}
}
