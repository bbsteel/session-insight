package codex

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/bbsteel/session-insight/internal/model"
)

func writeCodexReasoningJSONL(t *testing.T, lines []string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "session.jsonl")
	if err := os.WriteFile(path, []byte(strings.Join(lines, "\n")+"\n"), 0o644); err != nil {
		t.Fatalf("write temp JSONL: %v", err)
	}
	return path
}

func collectThinkingEvents(events []model.RenderEvent) (starts, ends []model.RenderEvent) {
	for _, ev := range events {
		switch ev.Type {
		case "ThinkingStart":
			starts = append(starts, ev)
		case "ThinkingEnd":
			ends = append(ends, ev)
		}
	}
	return starts, ends
}

func TestCodexReasoningItemCompleted(t *testing.T) {
	path := writeCodexReasoningJSONL(t, []string{
		`{"timestamp":"2026-12-22T01:00:00Z","type":"event_msg","payload":{"type":"task_started"}}`,
		`{"timestamp":"2026-12-22T01:00:01Z","type":"event_msg","payload":{"type":"item_completed","item":{"type":"Reasoning","id":"rs_1","summary_text":["**Step 1**","Check files"],"raw_content":[]}}}`,
	})
	events, err := codexToRenderEvents(path)
	if err != nil {
		t.Fatalf("codexToRenderEvents: %v", err)
	}
	starts, ends := collectThinkingEvents(events)
	if len(starts) != 1 || len(ends) != 1 {
		t.Fatalf("got %d ThinkingStart and %d ThinkingEnd, want 1 and 1", len(starts), len(ends))
	}
	want := "**Step 1**\n\nCheck files"
	if starts[0].Text != want {
		t.Fatalf("ThinkingStart.Text = %q, want %q", starts[0].Text, want)
	}
}

func TestCodexReasoningDedupItemCompletedAndResponseItem(t *testing.T) {
	path := writeCodexReasoningJSONL(t, []string{
		`{"timestamp":"2026-12-22T01:00:00Z","type":"event_msg","payload":{"type":"task_started"}}`,
		`{"timestamp":"2026-12-22T01:00:01Z","type":"event_msg","payload":{"type":"item_completed","item":{"type":"Reasoning","id":"rs_1","summary_text":["**Step 1**"],"raw_content":[]}}}`,
		`{"timestamp":"2026-12-22T01:00:02Z","type":"response_item","payload":{"type":"reasoning","id":"rs_1","summary":[{"type":"summary_text","text":"**Step 1**"}],"encrypted_content":"gAAAAABr123456789012345678901234567890=="}}`,
	})
	events, err := codexToRenderEvents(path)
	if err != nil {
		t.Fatalf("codexToRenderEvents: %v", err)
	}
	starts, ends := collectThinkingEvents(events)
	if len(starts) != 1 || len(ends) != 1 {
		t.Fatalf("got %d ThinkingStart and %d ThinkingEnd after dedup, want 1 and 1", len(starts), len(ends))
	}
	if starts[0].Text != "**Step 1**" {
		t.Fatalf("ThinkingStart.Text = %q, want %q", starts[0].Text, "**Step 1**")
	}
}

func TestCodexReasoningResponseItemAlone(t *testing.T) {
	path := writeCodexReasoningJSONL(t, []string{
		`{"timestamp":"2026-12-22T01:00:00Z","type":"event_msg","payload":{"type":"task_started"}}`,
		`{"timestamp":"2026-12-22T01:00:01Z","type":"response_item","payload":{"type":"reasoning","id":"rs_2","summary":[{"type":"summary_text","text":"Solo summary"}]}}`,
	})
	events, err := codexToRenderEvents(path)
	if err != nil {
		t.Fatalf("codexToRenderEvents: %v", err)
	}
	starts, ends := collectThinkingEvents(events)
	if len(starts) != 1 || len(ends) != 1 {
		t.Fatalf("got %d ThinkingStart and %d ThinkingEnd, want 1 and 1", len(starts), len(ends))
	}
	if starts[0].Text != "Solo summary" {
		t.Fatalf("ThinkingStart.Text = %q, want %q", starts[0].Text, "Solo summary")
	}
}

func TestCodexReasoningDedupLegacyAndResponse(t *testing.T) {
	path := writeCodexReasoningJSONL(t, []string{
		`{"timestamp":"2026-12-22T01:00:00Z","type":"event_msg","payload":{"type":"task_started"}}`,
		`{"timestamp":"2026-12-22T01:00:01Z","type":"event_msg","payload":{"type":"agent_reasoning","text":"Legacy thought"}}`,
		`{"timestamp":"2026-12-22T01:00:02Z","type":"response_item","payload":{"type":"reasoning","id":"rs_3","summary":[{"type":"summary_text","text":"Legacy thought"}]}}`,
	})
	events, err := codexToRenderEvents(path)
	if err != nil {
		t.Fatalf("codexToRenderEvents: %v", err)
	}
	starts, ends := collectThinkingEvents(events)
	if len(starts) != 1 || len(ends) != 1 {
		t.Fatalf("got %d ThinkingStart and %d ThinkingEnd, want 1 and 1", len(starts), len(ends))
	}
	if starts[0].Text != "Legacy thought" {
		t.Fatalf("ThinkingStart.Text = %q, want %q", starts[0].Text, "Legacy thought")
	}
}

func TestCodexReasoningEncryptedOnlySkipped(t *testing.T) {
	path := writeCodexReasoningJSONL(t, []string{
		`{"timestamp":"2026-12-22T01:00:00Z","type":"event_msg","payload":{"type":"task_started"}}`,
		`{"timestamp":"2026-12-22T01:00:01Z","type":"response_item","payload":{"type":"reasoning","id":"rs_enc","summary":[],"encrypted_content":"gAAAAABr123456789012345678901234567890=="}}`,
	})
	events, err := codexToRenderEvents(path)
	if err != nil {
		t.Fatalf("codexToRenderEvents: %v", err)
	}
	starts, ends := collectThinkingEvents(events)
	if len(starts) != 0 || len(ends) != 0 {
		t.Fatalf("encrypted-only reasoning emitted %d starts / %d ends, want 0", len(starts), len(ends))
	}
}

func TestCodexReasoningRawContentFallbackSkipsEncrypted(t *testing.T) {
	path := writeCodexReasoningJSONL(t, []string{
		`{"timestamp":"2026-12-22T01:00:00Z","type":"event_msg","payload":{"type":"task_started"}}`,
		`{"timestamp":"2026-12-22T01:00:01Z","type":"event_msg","payload":{"type":"item_completed","item":{"type":"Reasoning","id":"rs_raw","summary_text":[],"raw_content":["gAAAAABr123456789012345678901234567890==","Plaintext fallback"]}}}`,
	})
	events, err := codexToRenderEvents(path)
	if err != nil {
		t.Fatalf("codexToRenderEvents: %v", err)
	}
	starts, ends := collectThinkingEvents(events)
	if len(starts) != 1 || len(ends) != 1 {
		t.Fatalf("got %d ThinkingStart and %d ThinkingEnd, want 1 and 1", len(starts), len(ends))
	}
	if starts[0].Text != "Plaintext fallback" {
		t.Fatalf("ThinkingStart.Text = %q, want %q", starts[0].Text, "Plaintext fallback")
	}
}

func TestCodexReasoningDedupSameTextWithinTurn(t *testing.T) {
	path := writeCodexReasoningJSONL(t, []string{
		`{"timestamp":"2026-12-22T01:00:00Z","type":"event_msg","payload":{"type":"task_started"}}`,
		`{"timestamp":"2026-12-22T01:00:01Z","type":"response_item","payload":{"type":"reasoning","id":"rs_a","summary":[{"type":"summary_text","text":"Repeated summary"}]}}`,
		`{"timestamp":"2026-12-22T01:00:02Z","type":"response_item","payload":{"type":"reasoning","id":"rs_b","summary":[{"type":"summary_text","text":"Repeated summary"}]}}`,
		`{"timestamp":"2026-12-22T01:00:03Z","type":"event_msg","payload":{"type":"agent_reasoning","text":"Repeated summary"}}`,
		`{"timestamp":"2026-12-22T01:00:04Z","type":"event_msg","payload":{"type":"agent_reasoning","text":"Repeated summary"}}`,
		`{"timestamp":"2026-12-22T01:00:05Z","type":"event_msg","payload":{"type":"task_complete"}}`,
		`{"timestamp":"2026-12-22T01:00:10Z","type":"event_msg","payload":{"type":"task_started"}}`,
		`{"timestamp":"2026-12-22T01:00:11Z","type":"response_item","payload":{"type":"reasoning","id":"rs_c","summary":[{"type":"summary_text","text":"Repeated summary"}]}}`,
	})
	events, err := codexToRenderEvents(path)
	if err != nil {
		t.Fatalf("codexToRenderEvents: %v", err)
	}
	starts, ends := collectThinkingEvents(events)
	if len(starts) != 2 || len(ends) != 2 {
		t.Fatalf("got %d ThinkingStart and %d ThinkingEnd across 2 turns, want 2 and 2", len(starts), len(ends))
	}
	if starts[0].TurnIndex != 0 || starts[1].TurnIndex != 1 {
		t.Fatalf("got turn indices %d and %d, want 0 and 1", starts[0].TurnIndex, starts[1].TurnIndex)
	}
}
