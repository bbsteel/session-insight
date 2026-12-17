package indexer

import (
	"strings"

	"github.com/bbsteel/session-insight/internal/db"
	"github.com/bbsteel/session-insight/internal/model"
)

// Tool-path operations recorded for one indexed session. They describe what a
// tool call declared it did to a path, not a verified filesystem effect.
const (
	toolPathCreate = "create"
	toolPathModify = "modify"
	toolPathDelete = "delete"
	toolPathRename = "rename"
)

// maxToolPathsPerSession bounds one session's contribution to the path index.
// A runaway transcript must not turn into an unbounded write.
const maxToolPathsPerSession = 5000

// writeToolNames are whole-file write tools that model.IsEditTool does not
// cover. Names are compared case-insensitively.
var writeToolNames = map[string]bool{
	"write":        true,
	"write_file":   true,
	"create_file":  true,
	"update_file":  true,
	"overwrite":    true,
	"multiedit":    true,
	"notebookedit": true,
	"str_replace":  true,
}

// shellToolNames are command runners whose input may carry an apply_patch
// payload instead of a dedicated patch tool call.
var shellToolNames = map[string]bool{
	"bash":         true,
	"shell":        true,
	"local_shell":  true,
	"exec":         true,
	"run_command":  true,
	"run_terminal": true,
}

// toolPathInputKeys are the input fields that carry a target path.
var toolPathInputKeys = []string{"file_path", "path", "target_file", "notebook_path", "filename", "filePath"}

// extractToolPaths collects the paths a session's tool calls declared they
// wrote, created, deleted, or renamed. Reads and free-text mentions are
// deliberately excluded: the path index answers "which session changed this
// file", and a read is not a change.
func buildSessionToolPaths(events []model.RenderEvent) []db.SessionToolPath {
	rows := make([]db.SessionToolPath, 0, 16)
	seen := make(map[string]bool)
	add := func(row db.SessionToolPath) {
		if len(rows) >= maxToolPathsPerSession {
			return
		}
		row.Path = normalizeToolPath(row.Path)
		row.PreviousPath = normalizeToolPath(row.PreviousPath)
		if row.Path == "" {
			return
		}
		if row.Operation == "" {
			row.Operation = toolPathModify
		}
		key := strings.Join([]string{
			row.Path, row.PreviousPath, row.Operation, row.ToolName, row.ToolCallID,
		}, "\x00")
		if seen[key] {
			return
		}
		seen[key] = true
		rows = append(rows, row)
	}

	failedCalls := make(map[string]bool)
	for _, event := range events {
		if event.Type == "ToolResult" && event.ToolCallID != "" &&
			(event.ExitCode != 0 || event.Rejected || event.TimedOut || event.ErrorKind != "") {
			failedCalls[event.ToolCallID] = true
		}
	}
	for _, event := range events {
		if !isToolInvocationEvent(event) || failedCalls[event.ToolCallID] {
			continue
		}
		editEvent := event
		if shellToolNames[strings.ToLower(event.ToolName)] {
			if patch := shellPatch(event.ToolInput); patch != "" {
				editEvent.ToolName = "apply_patch"
				editEvent.ToolInput = map[string]any{"patch": patch}
			}
		}
		if calls := model.ExtractEditCalls(editEvent); len(calls) > 0 && !(event.ToolName == "str_replace_editor" && event.ToolInput["command"] == "view") {
			for _, call := range calls {
				operation := toolPathModify
				switch call.Operation {
				case model.EditOperationCreate:
					operation = toolPathCreate
				case model.EditOperationDelete:
					operation = toolPathDelete
				}
				if call.PreviousPath != "" {
					operation = toolPathRename
				}
				add(db.SessionToolPath{
					Path:         call.FilePath,
					PreviousPath: call.PreviousPath,
					Operation:    operation,
					ToolName:     event.ToolName,
					ToolCallID:   call.ToolCallID,
					TurnIndex:    call.TurnIndex,
				})
			}
			continue
		}
		name := strings.ToLower(event.ToolName)
		operation := ""
		switch {
		case name == "read" || name == "read_file" || (name == "str_replace_editor" && event.ToolInput["command"] == "view"):
			operation = "read"
		case name == "create_file":
			operation = toolPathCreate
		case writeToolNames[name]:
			operation = toolPathModify
		}
		if operation != "" {
			if target := toolInputPath(event.ToolInput); target != "" {
				add(db.SessionToolPath{
					Path:       target,
					Operation:  operation,
					ToolName:   event.ToolName,
					ToolCallID: event.ToolCallID,
					TurnIndex:  event.TurnIndex,
				})
			}
			continue
		}
	}
	return rows
}

func isToolInvocationEvent(event model.RenderEvent) bool {
	switch event.Type {
	case "ToolInvocation", "tool_use", "tool_call", "function_call", "custom_tool_call":
		return true
	}
	return false
}

func toolInputPath(input map[string]any) string {
	return toolInputString(input, toolPathInputKeys...)
}

func toolInputString(input map[string]any, keys ...string) string {
	for _, key := range keys {
		if value, ok := input[key].(string); ok && strings.TrimSpace(value) != "" {
			return value
		}
	}
	return ""
}

// shellPatch extracts a literal apply_patch heredoc without interpreting shell code.
func shellPatch(input map[string]any) string {
	command := toolInputString(input, "command", "cmd", "args", "input", "script")
	header, body, _ := strings.Cut(strings.TrimSpace(command), "\n")
	if !strings.HasPrefix(header, "apply_patch ") || !strings.HasPrefix(strings.TrimSpace(strings.TrimPrefix(header, "apply_patch ")), "<<") {
		return ""
	}
	if !strings.HasPrefix(body, "*** Begin Patch\n") {
		return ""
	}
	patch, _, found := strings.Cut(body, "\n*** End Patch\n")
	if !found {
		return ""
	}
	return patch + "\n*** End Patch"
}

// normalizeToolPath trims quoting and whitespace and rejects values that are
// not filesystem paths.
func normalizeToolPath(value string) string {
	trimmed := strings.TrimSpace(value)
	trimmed = strings.Trim(trimmed, `"'`)
	trimmed = strings.TrimSpace(trimmed)
	if trimmed == "" || strings.Contains(trimmed, "://") {
		return ""
	}
	return trimmed
}
