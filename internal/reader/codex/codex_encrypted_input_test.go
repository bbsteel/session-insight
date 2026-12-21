package codex

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/bbsteel/session-insight/internal/render"
)

const testCodexEncryptedMessage = "gAAAAABrKKuhLJ519IEUqNOHUA161qiBdplFAf50bEF4ztBS-T_U6tUcFnzlymgn7HKExlZCsDZC70ceV3lsiqzo48tQxqf72qBSH7JCqS74W3E25reibqelXHhGhReu0DKKROaAcMfIZtC9eEoewogEEMi-4H2aqnT60aecOo4gVy_WRP1SnIo55trxPT_8z2k6I3x-IovmnrFw_SZ3sdPsYAIN1GtoPiGBjfN_IEP1b-9ex9fvkZI="

func TestCodexToRenderEventsMasksEncryptedToolArguments(t *testing.T) {
	path := filepath.Join(t.TempDir(), "session.jsonl")
	lines := []string{
		`{"timestamp":"2026-12-21T04:30:00.000Z","type":"event_msg","payload":{"type":"task_started"}}`,
		`{"timestamp":"2026-12-21T04:31:30.000Z","type":"response_item","payload":{"type":"function_call","name":"send_message","namespace":"collaboration","arguments":"{\"target\":\"tags_second\",\"message\":\"` + testCodexEncryptedMessage + `\"}","call_id":"call-1"}}`,
		`{"timestamp":"2026-12-21T04:31:31.000Z","type":"response_item","payload":{"type":"function_call_output","call_id":"call-1","output":"aborted before dispatch"}}`,
		`{"timestamp":"2026-12-21T04:31:32.000Z","type":"response_item","payload":{"type":"function_call","name":"spawn_agent","namespace":"collaboration","arguments":"{\"message\":\"` + testCodexEncryptedMessage + `\",\"task_name\":\"tags_second\"}","call_id":"call-2"}}`,
		`{"timestamp":"2026-12-21T04:31:33.000Z","type":"response_item","payload":{"type":"function_call","name":"send_message","namespace":"collaboration","arguments":"{\"target\":\"tags_second\",\"message\":\"plain text stays readable\"}","call_id":"call-3"}}`,
	}
	if err := os.WriteFile(path, []byte(strings.Join(lines, "\n")), 0o644); err != nil {
		t.Fatal(err)
	}

	events, err := codexToRenderEvents(path)
	if err != nil {
		t.Fatalf("codexToRenderEvents() failed: %v", err)
	}

	var messages []string
	var targets []string
	var taskNames []string
	for _, event := range events {
		if event.Type != "ToolInvocation" {
			continue
		}
		message, _ := event.ToolInput["message"].(string)
		messages = append(messages, message)
		if target, ok := event.ToolInput["target"].(string); ok {
			targets = append(targets, target)
		}
		if taskName, ok := event.ToolInput["task_name"].(string); ok {
			taskNames = append(taskNames, taskName)
		}
	}
	want := []string{codexEncryptedValuePlaceholder, codexEncryptedValuePlaceholder, "plain text stays readable"}
	if len(messages) != len(want) {
		t.Fatalf("got %d tool invocations, want %d", len(messages), len(want))
	}
	for i := range want {
		if messages[i] != want[i] {
			t.Errorf("invocation %d message = %q, want %q", i, messages[i], want[i])
		}
	}
	if len(targets) != 2 || targets[0] != "tags_second" || targets[1] != "tags_second" {
		t.Errorf("target argument not preserved: %v", targets)
	}
	if len(taskNames) != 1 || taskNames[0] != "tags_second" {
		t.Errorf("task_name argument not preserved: %v", taskNames)
	}

	formatted := render.FormatEvents(events, 120)
	if strings.Contains(formatted, "gAAAAA") {
		t.Errorf("rendered replay still contains raw ciphertext:\n%s", formatted)
	}
	if !strings.Contains(formatted, codexEncryptedValuePlaceholder) {
		t.Errorf("rendered replay does not show the encrypted placeholder:\n%s", formatted)
	}
}
