package indexer

import (
	"testing"

	"github.com/bbsteel/session-insight/internal/db"

	"github.com/bbsteel/session-insight/internal/model"
)

func toolEvent(name string, input map[string]any) model.RenderEvent {
	return model.RenderEvent{
		Type: "ToolInvocation", ToolName: name, ToolInput: input, ToolCallID: "call-" + name, TurnIndex: 3,
	}
}

func pathsOf(rows []db.SessionToolPath) []string {
	paths := make([]string, 0, len(rows))
	for _, row := range rows {
		paths = append(paths, row.Path+"|"+row.Operation)
	}
	return paths
}

func TestExtractToolPathsFromEditTools(t *testing.T) {
	rows := buildSessionToolPaths([]model.RenderEvent{
		toolEvent("Edit", map[string]any{
			"file_path": "internal/server/handlers.go", "old_string": "a", "new_string": "b",
		}),
		toolEvent("edit", map[string]any{
			"path": "frontend/src/App.tsx", "oldText": "a", "newText": "b",
		}),
	})
	got := pathsOf(rows)
	want := []string{"internal/server/handlers.go|modify", "frontend/src/App.tsx|modify"}
	if len(got) != len(want) {
		t.Fatalf("paths = %v, want %v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("paths = %v, want %v", got, want)
		}
	}
}

func TestExtractToolPathsFromApplyPatchToolAndShell(t *testing.T) {
	patch := "*** Begin Patch\n*** Update File: internal/a.go\n@@\n-x\n+y\n*** Add File: internal/b.go\n+z\n*** Delete File: internal/c.go\n*** End Patch"
	rows := buildSessionToolPaths([]model.RenderEvent{
		toolEvent("apply_patch", map[string]any{"input": patch}),
		toolEvent("shell", map[string]any{"command": "apply_patch <<'EOF'\n" + patch + "\nEOF"}),
	})
	seen := map[string]string{}
	for _, row := range rows {
		seen[row.Path] = row.Operation
	}
	if seen["internal/a.go"] != toolPathModify || seen["internal/b.go"] != toolPathCreate || seen["internal/c.go"] != toolPathDelete {
		t.Fatalf("patch operations = %v", seen)
	}
}

func TestExtractToolPathsFromWriteTools(t *testing.T) {
	rows := buildSessionToolPaths([]model.RenderEvent{
		toolEvent("Write", map[string]any{"file_path": "scripts/run.sh", "content": "#!/bin/sh"}),
		toolEvent("write_file", map[string]any{"path": "docs/readme.md", "content": "x"}),
	})
	if len(rows) != 2 {
		t.Fatalf("rows = %+v, want two", rows)
	}
	for _, row := range rows {
		if row.Operation != toolPathModify {
			t.Fatalf("row %+v must be recorded as a write", row)
		}
	}
}

func TestExtractToolPathsRecordsRenamePreviousPath(t *testing.T) {
	patch := "*** Begin Patch\n*** Update File: old/name.go\n*** Move to: new/name.go\n@@\n-x\n+y\n*** End Patch"
	rows := buildSessionToolPaths([]model.RenderEvent{toolEvent("apply_patch", map[string]any{"patch": patch})})
	if len(rows) != 1 {
		t.Fatalf("rows = %+v, want one", rows)
	}
	if rows[0].Path != "new/name.go" || rows[0].PreviousPath != "old/name.go" || rows[0].Operation != toolPathRename {
		t.Fatalf("rename row = %+v", rows[0])
	}
}

func TestExtractToolPathsDistinguishesReadsAndSkipsNonPaths(t *testing.T) {
	rows := buildSessionToolPaths([]model.RenderEvent{
		toolEvent("Read", map[string]any{"file_path": "internal/server/handlers.go"}),
		toolEvent("Grep", map[string]any{"pattern": "handlers", "path": "internal"}),
		toolEvent("Bash", map[string]any{"command": "ls -la"}),
		toolEvent("Write", map[string]any{"file_path": "   ", "content": "x"}),
		toolEvent("Write", map[string]any{"file_path": "https://example.com/x", "content": "x"}),
	})
	if len(rows) != 1 || rows[0].Operation != "read" {
		t.Fatalf("only the explicit read should be indexed: %+v", rows)
	}
}

func TestExtractToolPathsDeduplicatesRepeatedCalls(t *testing.T) {
	event := toolEvent("Edit", map[string]any{
		"file_path": "internal/a.go", "old_string": "a", "new_string": "b",
	})
	rows := buildSessionToolPaths([]model.RenderEvent{event, event})
	if len(rows) != 1 {
		t.Fatalf("rows = %+v, want one deduplicated row", rows)
	}
}

func TestBuildSessionToolPathsConvertsRows(t *testing.T) {
	rows := buildSessionToolPaths([]model.RenderEvent{
		toolEvent("Edit", map[string]any{"file_path": "internal/a.go", "old_string": "a", "new_string": "b"}),
	})
	if len(rows) != 1 || rows[0].Path != "internal/a.go" || rows[0].ToolName != "Edit" || rows[0].TurnIndex != 3 {
		t.Fatalf("rows = %+v", rows)
	}
	if len(buildSessionToolPaths(nil)) != 0 {
		t.Fatal("no events must produce no rows")
	}
}

func TestExtractToolPathsSkipsFailedWrite(t *testing.T) {
	invocation := toolEvent("Write", map[string]any{"file_path": "failed.go"})
	result := model.RenderEvent{Type: "ToolResult", ToolCallID: invocation.ToolCallID, ExitCode: 1}
	if rows := buildSessionToolPaths([]model.RenderEvent{invocation, result}); len(rows) != 0 {
		t.Fatalf("failed write was indexed: %+v", rows)
	}
}
