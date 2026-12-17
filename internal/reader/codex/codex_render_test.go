package codex

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/bbsteel/session-insight/internal/model"
	"github.com/bbsteel/session-insight/internal/render"
)

func TestCodexToRenderEventsCustomToolInputAndSingleResult(t *testing.T) {
	path := filepath.Join(t.TempDir(), "session.jsonl")
	lines := []string{
		`{"timestamp":"2026-06-20T01:00:00.000Z","type":"event_msg","payload":{"type":"task_started"}}`,
		`{"timestamp":"2026-06-20T01:00:01.000Z","type":"response_item","payload":{"type":"custom_tool_call","call_id":"call-1","name":"apply_patch","input":"*** Begin Patch\n*** End Patch"}}`,
		`{"timestamp":"2026-06-20T01:00:02.000Z","type":"event_msg","payload":{"type":"patch_apply_end","call_id":"call-1","stdout":"Success","success":true}}`,
		`{"timestamp":"2026-06-20T01:00:03.000Z","type":"response_item","payload":{"type":"custom_tool_call_output","call_id":"call-1","output":"Exit code: 0\nOutput:\nSuccess"}}`,
		`{"timestamp":"2026-06-20T01:00:04.000Z","type":"event_msg","payload":{"type":"task_started"}}`,
	}
	if err := os.WriteFile(path, []byte(strings.Join(lines, "\n")), 0o644); err != nil {
		t.Fatal(err)
	}

	events, err := codexToRenderEvents(path)
	if err != nil {
		t.Fatalf("codexToRenderEvents() failed: %v", err)
	}

	var invocationInput string
	var boundaries, results int
	for _, event := range events {
		if event.TurnIndex < 0 {
			t.Errorf("event %q has negative turn index %d", event.Type, event.TurnIndex)
		}
		switch event.Type {
		case "TurnBoundary":
			boundaries++
		case "ToolInvocation":
			invocationInput, _ = event.ToolInput["args"].(string)
		case "ToolResult":
			results++
			if event.ToolCallID != "call-1" || event.ParentEventID == "" {
				t.Errorf("tool result is not linked to its invocation: %#v", event)
			}
		}
	}
	if invocationInput != "*** Begin Patch\n*** End Patch" {
		t.Errorf("custom tool input not preserved, got %q", invocationInput)
	}
	if results != 1 {
		t.Fatalf("expected one tool result, got %d", results)
	}
	if boundaries != 1 {
		t.Fatalf("expected trailing empty turn to be dropped, got %d boundaries", boundaries)
	}
}

func TestIndexDetailFromEvents(t *testing.T) {
	detail := indexDetailFromEvents(model.Session{ID: "s1"}, []model.RenderEvent{
		{Type: "UserPrompt", TurnIndex: 0, Text: "question"},
		{Type: "TextChunk", TurnIndex: 0, Text: "answer"},
		{Type: "ToolInvocation", TurnIndex: 0, ToolName: "exec"},
		{Type: "ToolResult", TurnIndex: 0, ExitCode: 1, Stderr: "failed"},
	}, "", 0)
	if len(detail.Turns) != 1 {
		t.Fatalf("turns=%d, want 1", len(detail.Turns))
	}
	turn := detail.Turns[0]
	if turn.UserMessage != "question" || turn.AssistantMessage != "answer" || turn.ToolCallCount != 1 || turn.ErrorCount != 1 {
		t.Fatalf("unexpected index turn: %#v", turn)
	}
}

func TestIndexSnapshotDegradesWhenRenderParserSkipsMalformedRecord(t *testing.T) {
	path := filepath.Join(t.TempDir(), "session.jsonl")
	fixture := strings.Join([]string{
		`{"timestamp":"2026-06-20T01:00:00Z","type":"event_msg","payload":{"type":"task_started"}}`,
		`not-json`,
		`{"timestamp":"2026-06-20T01:00:01Z","type":"event_msg","payload":{"type":"user_message","message":"hello"}}`,
		`{"timestamp":"2026-06-20T01:00:02Z","type":"event_msg","payload":{"type":"agent_message","message":"world"}}`,
	}, "\n")
	if err := os.WriteFile(path, []byte(fixture), 0o600); err != nil {
		t.Fatal(err)
	}
	events, skipped, err := codexToRenderEventsDetailed(path)
	if err != nil {
		t.Fatal(err)
	}
	detail := indexDetailFromEvents(model.Session{ID: "session"}, events, path, skipped)
	if detail.Provenance == nil || detail.Provenance.State != model.RecordDegraded {
		t.Fatalf("provenance=%+v", detail.Provenance)
	}
	if len(detail.Provenance.Warnings) != 1 || detail.Provenance.Warnings[0].Code != model.WarnMalformedRecordSkipped {
		t.Fatalf("warnings=%+v", detail.Provenance.Warnings)
	}
}

func TestCodexToRenderEventsUnwrapsExecApplyPatch(t *testing.T) {
	path := filepath.Join(t.TempDir(), "session.jsonl")
	lines := []string{
		`{"timestamp":"2026-06-20T01:00:00.000Z","type":"event_msg","payload":{"type":"task_started"}}`,
		`{"timestamp":"2026-06-20T01:00:01.000Z","type":"response_item","payload":{"type":"custom_tool_call","call_id":"call-1","name":"exec","input":"const patch = \"*** Begin Patch\\n*** Update File: notes.md\\n@@\\n-old\\n+new\\n*** End Patch\";\\nconst r = await tools.apply_patch(patch);"}}`,
		`{"timestamp":"2026-06-20T01:00:02.000Z","type":"event_msg","payload":{"type":"patch_apply_end","call_id":"call-1","stdout":"Success","success":true}}`,
	}
	if err := os.WriteFile(path, []byte(strings.Join(lines, "\n")), 0o644); err != nil {
		t.Fatal(err)
	}

	events, err := codexToRenderEvents(path)
	if err != nil {
		t.Fatal(err)
	}
	for _, event := range events {
		if event.Type == "ToolInvocation" {
			if event.ToolName != "apply_patch" {
				t.Fatalf("tool name = %q, want apply_patch", event.ToolName)
			}
			if got, _ := event.ToolInput["args"].(string); !strings.Contains(got, "*** Update File: notes.md") {
				t.Fatalf("tool input = %q, want extracted patch", got)
			}
			return
		}
	}
	t.Fatal("apply_patch invocation not found")
}

func TestUnwrapApplyPatchExecRejectsTruncatedPatch(t *testing.T) {
	input := `const patch = "*** Begin Patch\n*** Update File: notes.md\n+new"; const r = await tools.apply_patch(patch);`
	name, got := unwrapApplyPatchExec("exec", input)
	if name != "exec" || got != input {
		t.Fatalf("truncated patch = (%q, %q), want original exec input", name, got)
	}
}

func TestCodexToRenderEventsIgnoresPreTaskUserMessage(t *testing.T) {
	fixture := strings.Join([]string{
		`{"timestamp":"2026-07-20T12:00:00Z","type":"event_msg","payload":{"type":"user_message","message":"before task"}}`,
		`{"timestamp":"2026-07-20T12:00:01Z","type":"event_msg","payload":{"type":"task_started"}}`,
		`{"timestamp":"2026-07-20T12:00:02Z","type":"event_msg","payload":{"type":"agent_message","message":"ready"}}`,
	}, "\n") + "\n"
	events, err := codexToRenderEvents(writeCodexFixture(t, fixture))
	if err != nil {
		t.Fatal(err)
	}
	for _, event := range events {
		if event.Type == "UserPrompt" && event.Text == "before task" {
			t.Fatalf("pre-task prompt must not be emitted: %#v", events)
		}
	}
}

func TestCodexToRenderEventsCoalescesCellWait(t *testing.T) {
	path := filepath.Join(t.TempDir(), "session.jsonl")
	lines := []string{
		`{"timestamp":"2026-07-20T12:00:00Z","type":"event_msg","payload":{"type":"task_started"}}`,
		`{"timestamp":"2026-07-20T12:00:01Z","type":"response_item","payload":{"type":"custom_tool_call","call_id":"exec-1","name":"exec","input":"const r = await tools.exec_command({\"cmd\":\"node frontend/scripts/validate-i18n.mjs\"});"}}`,
		`{"timestamp":"2026-07-20T12:00:11Z","type":"response_item","payload":{"type":"custom_tool_call_output","call_id":"exec-1","output":"Script running with cell ID 75\nWall time 10.0 seconds\nOutput:\n"}}`,
		`{"timestamp":"2026-07-20T12:00:12Z","type":"response_item","payload":{"type":"function_call","call_id":"wait-1","name":"wait","arguments":"{\"cell_id\":\"75\",\"yield_time_ms\":30000}"}}`,
		`{"timestamp":"2026-07-20T12:00:20Z","type":"response_item","payload":{"type":"function_call_output","call_id":"wait-1","output":[{"type":"input_text","text":"Script completed\nOutput:\nPASS: i18n\n"}]}}`,
	}
	if err := os.WriteFile(path, []byte(strings.Join(lines, "\n")), 0o644); err != nil {
		t.Fatal(err)
	}

	events, err := codexToRenderEvents(path)
	if err != nil {
		t.Fatal(err)
	}
	var invocations, results []model.RenderEvent
	for _, event := range events {
		switch event.Type {
		case "ToolInvocation":
			invocations = append(invocations, event)
		case "ToolResult":
			results = append(results, event)
		}
	}
	if len(invocations) != 1 || invocations[0].ToolName != "exec" {
		t.Fatalf("invocations = %#v, want one exec", invocations)
	}
	if got, _ := invocations[0].ToolInput["command"].(string); got != "node frontend/scripts/validate-i18n.mjs" {
		t.Fatalf("command summary = %q", got)
	}
	if len(results) != 1 || results[0].ToolCallID != "exec-1" || !strings.Contains(results[0].Stdout, "PASS: i18n") {
		t.Fatalf("results = %#v, want completed exec result", results)
	}
}

func TestCodexRenderRollbackCreatesFoldAndActivePath(t *testing.T) {
	path := writeCodexRollbackFixture(t,
		`{"timestamp":"2026-07-14T10:00:00Z","type":"event_msg","payload":{"type":"task_started","turn_id":"one"}}`,
		`{"timestamp":"2026-07-14T10:00:01Z","type":"event_msg","payload":{"type":"user_message","message":"active one"}}`,
		`{"timestamp":"2026-07-14T10:00:02Z","type":"event_msg","payload":{"type":"task_complete","turn_id":"one"}}`,
		`{"timestamp":"2026-07-14T10:01:00Z","type":"event_msg","payload":{"type":"task_started","turn_id":"old"}}`,
		`{"timestamp":"2026-07-14T10:01:01Z","type":"event_msg","payload":{"type":"user_message","message":"old branch"}}`,
		`{"timestamp":"2026-07-14T10:01:02Z","type":"event_msg","payload":{"type":"task_complete","turn_id":"old"}}`,
		`{"timestamp":"2026-07-14T10:02:00Z","type":"event_msg","payload":{"type":"thread_rolled_back","num_turns":1}}`,
		`{"timestamp":"2026-07-14T10:03:00Z","type":"event_msg","payload":{"type":"task_started","turn_id":"new"}}`,
		`{"timestamp":"2026-07-14T10:03:01Z","type":"event_msg","payload":{"type":"user_message","message":"new branch"}}`,
		`{"timestamp":"2026-07-14T10:03:02Z","type":"event_msg","payload":{"type":"task_complete","turn_id":"new"}}`,
	)

	events, err := codexToRenderEvents(path)
	if err != nil {
		t.Fatal(err)
	}
	var kinds []string
	for _, event := range events {
		kinds = append(kinds, event.Type)
	}
	joined := strings.Join(kinds, ",")
	if !strings.Contains(joined, "RollbackStart,TurnBoundary,UserPrompt,RollbackEnd,TurnBoundary,UserPrompt") {
		t.Fatalf("rollback segment order = %s", joined)
	}
	if got := events[len(events)-2].TurnIndex; got != 1 {
		t.Fatalf("new active branch index = %d, want 1", got)
	}

	ansi, positions := render.FormatEventsWithPositions(events, 100)
	if !strings.Contains(ansi, "已回滚 1 个 turn") || !strings.Contains(ansi, "old branch") {
		t.Fatalf("rollback transcript missing from render:\n%s", ansi)
	}
	var rollbackFold bool
	for _, position := range positions {
		if position.Kind == "fold" && position.Payload["level"] == "rollback" {
			rollbackFold = true
			if position.LineEnd == nil || *position.LineEnd <= position.LineStart {
				t.Errorf("invalid rollback fold extent: %+v", position)
			}
		}
	}
	if !rollbackFold {
		t.Fatalf("rollback fold position missing: %+v", positions)
	}
}

func TestCodexExecOutputUnwrapsEnvelopeAndSummarizes(t *testing.T) {
	envelope := `{"chunk_id":"abc123","wall_time_seconds":0.2,"exit_code":0,"original_token_count":42,"output":"line one\nline two\n"}`
	input := `text(await tools.exec_command({cmd:"sed -n '1,5p' clients/src/a.js; cat docs/spec.md","max_output_tokens":400}));`
	lines := []string{
		`{"timestamp":"2026-07-20T12:00:00Z","type":"event_msg","payload":{"type":"task_started"}}`,
		fmt.Sprintf(`{"timestamp":"2026-07-20T12:00:01Z","type":"response_item","payload":{"type":"custom_tool_call","call_id":"exec-1","name":"exec","input":%q}}`, input),
		fmt.Sprintf(`{"timestamp":"2026-07-20T12:00:02Z","type":"response_item","payload":{"type":"custom_tool_call_output","call_id":"exec-1","output":[{"type":"input_text","text":"Script completed\nWall time 0.2 seconds\nOutput:\n"},{"type":"input_text","text":%q}]}}`, envelope),
	}
	path := filepath.Join(t.TempDir(), "session.jsonl")
	if err := os.WriteFile(path, []byte(strings.Join(lines, "\n")), 0o644); err != nil {
		t.Fatal(err)
	}

	events, err := codexToRenderEvents(path)
	if err != nil {
		t.Fatal(err)
	}
	var inv, res *model.RenderEvent
	for i := range events {
		switch events[i].Type {
		case "ToolInvocation":
			inv = &events[i]
		case "ToolResult":
			res = &events[i]
		}
	}
	if inv == nil || res == nil {
		t.Fatalf("missing invocation/result: %#v", events)
	}
	if got := inv.ToolSummary; !strings.HasPrefix(got, "Explored · ") || !strings.Contains(got, "a.js") || !strings.Contains(got, "spec.md") {
		t.Fatalf("summary = %q, want Explored listing a.js and spec.md", got)
	}
	if got, _ := inv.ToolInput["command"].(string); !strings.Contains(got, "sed -n '1,5p'") {
		t.Fatalf("command = %q, want the real command", got)
	}
	if strings.Contains(res.Stdout, "chunk_id") || strings.Contains(res.Stdout, "Script completed") {
		t.Fatalf("stdout still wrapped in the exec wire format: %q", res.Stdout)
	}
	if res.Stdout != "line one\nline two\n" {
		t.Fatalf("stdout = %q, want the unwrapped output", res.Stdout)
	}
}

func TestCodexExecEnvelopeFailureCarriesExitCode(t *testing.T) {
	envelope := `{"chunk_id":"x","exit_code":2,"original_token_count":3,"output":"boom\n"}`
	if got := codexExecExitCode("Script completed\nOutput:\n" + envelope); got != 2 {
		t.Fatalf("exit code = %d, want 2 from envelope", got)
	}
	if got := normalizeCodexExecOutput("Script completed\nWall time 0.1 seconds\nOutput:\n" + envelope); got != "boom\n" {
		t.Fatalf("normalized output = %q, want boom", got)
	}
}

func TestSummarizeExecCommand(t *testing.T) {
	cases := []struct {
		name    string
		command string
		want    string
	}{
		{
			name:    "reads are explored",
			command: `sed -n '100,135p' clients/src/pages/sets/detail.uvue; sed -n '145,185p' clients/src/pages/parts/detail.uvue; cat docs/proposals/spec.md`,
			want:    "Explored · detail.uvue, spec.md",
		},
		{
			name:    "git inspection is explored",
			command: `git status -sb; git diff --check`,
			want:    "Explored",
		},
		{
			name:    "python heredoc is a run",
			command: "python3 - <<'PY'\nimport json\nprint(1)\nPY",
			want:    "Ran · python3 - <<'PY'",
		},
		{
			name:    "empty command has no summary",
			command: "   ",
			want:    "",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := summarizeExecCommand(tc.command); got != tc.want {
				t.Fatalf("summarizeExecCommand(%q) = %q, want %q", tc.command, got, tc.want)
			}
		})
	}
}

func TestSummarizeExecBridge(t *testing.T) {
	cases := []struct {
		name  string
		input string
		want  string
	}{
		{"web search", `text(await tools.web__run({search_query:[{q:"site:dev brickref"}],max_results:5}));`, "Searched web · site:dev brickref"},
		{"web open", `text(await tools.web__run({open:[{ref_id:"https://developer.mozilla.org/x/y"}]}));`, "Opened web · https://developer.mozilla.org/x/y"},
		{"apply patch", `text(await tools.apply_patch("*** Begin Patch\n*** End Patch"));`, "Applied patch"},
		{"unknown", `const x = 1`, ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := summarizeExecBridge(tc.input); got != tc.want {
				t.Fatalf("summarizeExecBridge(%q) = %q, want %q", tc.input, got, tc.want)
			}
		})
	}
}

// An exec script can emit text or another tool result before its final
// exec_command envelope. That leading content must survive normalization;
// previously parseCodexExecEnvelope skipped it and replaced the whole result
// with only the envelope's output, silently losing "important result".
func TestNormalizeCodexExecOutputPreservesPrefix(t *testing.T) {
	envelope := `{"chunk_id":"abc","exit_code":0,"output":"command output\n"}`
	text := "Script completed\nWall time 0.1 seconds\nOutput:\nimportant result\n" + envelope
	if got := normalizeCodexExecOutput(text); got != "important result\ncommand output\n" {
		t.Fatalf("normalized output = %q, want the preserved prefix plus the envelope output", got)
	}
}

func TestCodexExecPrefixPreservedInReplay(t *testing.T) {
	envelope := `{"chunk_id":"abc","exit_code":0,"output":"command output\n"}`
	output := []string{
		`{"type":"input_text","text":"Script completed\nWall time 0.1 seconds\nOutput:\n"}`,
		fmt.Sprintf(`{"type":"input_text","text":%q}`, "important result\n"),
		fmt.Sprintf(`{"type":"input_text","text":%q}`, envelope),
	}
	lines := []string{
		`{"timestamp":"2026-07-20T12:00:00Z","type":"event_msg","payload":{"type":"task_started"}}`,
		fmt.Sprintf(`{"timestamp":"2026-07-20T12:00:01Z","type":"response_item","payload":{"type":"custom_tool_call","call_id":"exec-1","name":"exec","input":%q}}`, `text(await tools.exec_command({cmd:"echo hi"}));`),
		fmt.Sprintf(`{"timestamp":"2026-07-20T12:00:02Z","type":"response_item","payload":{"type":"custom_tool_call_output","call_id":"exec-1","output":[%s]}}`, strings.Join(output, ",")),
	}
	path := filepath.Join(t.TempDir(), "session.jsonl")
	if err := os.WriteFile(path, []byte(strings.Join(lines, "\n")), 0o644); err != nil {
		t.Fatal(err)
	}
	events, err := codexToRenderEvents(path)
	if err != nil {
		t.Fatal(err)
	}
	var stdout string
	var found bool
	for _, event := range events {
		if event.Type == "ToolResult" {
			stdout, found = event.Stdout, true
		}
	}
	if !found {
		t.Fatalf("missing ToolResult: %#v", events)
	}
	if !strings.Contains(stdout, "important result") || !strings.Contains(stdout, "command output") {
		t.Fatalf("stdout = %q, want both the preserved prefix and the envelope output", stdout)
	}
}

func TestCodexCompletionSummaryBeforeFinalAnswer(t *testing.T) {
	const rollout = `{"type":"event_msg","payload":{"type":"task_started"}}
{"type":"event_msg","payload":{"type":"agent_message","message":"Checking"}}
{"timestamp":"2026-06-20T01:00:50Z","type":"event_msg","payload":{"type":"agent_message","message":"## Result\n1. **Done**"}}
{"type":"event_msg","payload":{"type":"task_complete","duration_ms":50000,"last_agent_message":"## Result\n1. **Done**"}}
`
	events, _, err := codexToRenderEventsDetailedReader("example.jsonl", strings.NewReader(rollout), nil)
	if err != nil {
		t.Fatal(err)
	}
	output := render.FormatEventsOpts(events, 120, render.Options{TimestampAssistant: true})
	summary := strings.Index(output, "Worked for 50s • ")
	if summary < 0 || strings.Count(output, "Worked for") != 1 || strings.Index(output, "Checking") >= summary || strings.Index(output, "## Result") <= summary || strings.Count(output, "Done") != 1 {
		t.Fatalf("unexpected completion summary: %q", output)
	}
}
