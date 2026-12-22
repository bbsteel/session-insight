package codex

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/bbsteel/session-insight/internal/model"
	"github.com/bbsteel/session-insight/internal/reader/shared"
	"github.com/bbsteel/session-insight/internal/render"
)

// RenderANSI implements reader.BaseSessionReader.
func (r *CodexReader) GetRenderEvents(id string) ([]model.RenderEvent, error) {
	path := r.findSessionFile(id)
	if path == "" {
		return nil, fmt.Errorf("codex session not found: %s", id)
	}
	events, err := codexToRenderEvents(path)
	if err != nil {
		return nil, err
	}
	events = shared.InterleaveToolResults(events)
	// A subagent rollout rendered through its backing Session carries the
	// child invocation ID on every event; root events stay unmarked (absent
	// InvocationID means the root invocation).
	if invID := r.childInvocationID(id); invID != "" {
		for i := range events {
			events[i].InvocationID = invID
		}
	}
	return events, nil
}

func (r *CodexReader) RenderANSI(id string, cols int) (string, error) {
	// Delegate to GetRenderEvents so this path gets the same tool-result
	// interleaving and child invocation IDs as the server's render path.
	events, err := r.GetRenderEvents(id)
	if err != nil {
		return "", err
	}
	return render.FormatEvents(events, cols), nil
}

// ---- JSONL shapes ----

func cellIDFromText(text string) string {
	m := cellIDRe.FindStringSubmatch(text)
	if len(m) == 2 {
		return m[1]
	}
	return ""
}

// summarizeExecInput removes Codex's JavaScript bridge from the replay while
// retaining the actual command the agent asked to run.
func summarizeExecInput(name, input string) (string, map[string]any) {
	if name != "exec" {
		return name, parseArguments(input)
	}
	m := execCommandRe.FindStringSubmatch(input)
	if len(m) != 2 {
		return name, parseArguments(input)
	}
	var command string
	if json.Unmarshal([]byte(m[1]), &command) != nil || command == "" {
		return name, parseArguments(input)
	}
	return name, map[string]any{"command": command}
}

// readOnlyCommands are shell programs that only inspect files, so a run of
// them reads as an exploration ("Explored · a, b") rather than a command with
// side effects ("Ran · …"), mirroring Codex's own collapsed summary.
var readOnlyCommands = map[string]bool{
	"cat": true, "head": true, "tail": true, "sed": true, "wc": true,
	"file": true, "stat": true, "ls": true, "tree": true, "bat": true,
	"nl": true, "du": true, "realpath": true, "readlink": true,
}

var exploreGitSubcommands = map[string]bool{
	"status": true, "diff": true, "log": true, "show": true, "blame": true,
	"ls-files": true, "rev-parse": true, "grep": true, "shortlog": true,
	"describe": true, "show-ref": true, "cat-file": true,
}

func splitCommandSegments(command string) []string {
	normalized := strings.ReplaceAll(command, "&&", "\n")
	normalized = strings.ReplaceAll(normalized, "||", "\n")
	// Split only on statement separators. Do NOT split on "|": a pipeline is a
	// single logical command here, and "|" is extremely common inside rg/grep
	// alternation patterns (rg 'a|b|c'), which would otherwise fragment one
	// search into meaningless pseudo-commands.
	return strings.FieldsFunc(normalized, func(r rune) bool { return r == ';' || r == '\n' })
}

func commandFileArgs(base string, args []string) []string {
	var out []string
	firstNonFlag := true
	for i := 0; i < len(args); i++ {
		a := args[i]
		if a == "" {
			continue
		}
		if strings.HasPrefix(a, "-") {
			if (base == "head" || base == "tail") && (a == "-n" || a == "-c") {
				i++ // -n N / -c N consume a value
			} else if base == "sed" && a == "-e" {
				i++ // -e SCRIPT consumes a value
			}
			continue
		}
		if base == "sed" && firstNonFlag {
			firstNonFlag = false
			continue // sed's first non-flag argument is the script expression
		}
		firstNonFlag = false
		out = append(out, a)
	}
	return out
}

func gitSubcommandIsExplore(args []string) bool {
	for i := 0; i < len(args); i++ {
		a := args[i]
		switch a {
		case "-C", "--git-dir", "--work-tree":
			i++
			continue
		}
		if strings.HasPrefix(a, "-") {
			continue
		}
		return exploreGitSubcommands[a]
	}
	return false
}

func clipSummary(s string, max int) string {
	r := []rune(s)
	if len(r) <= max {
		return s
	}
	if max < 1 {
		return ""
	}
	return string(r[:max-1]) + "…"
}

// summarizeExecCommand produces the compact collapsed-fold summary for a
// Codex exec_command: "Explored · fileA, fileB" when every segment only
// inspects files, otherwise "Ran · <first command>" so the collapsed row reads
// as intent instead of a raw multi-line shell script.
func summarizeExecCommand(command string) string {
	cmd := strings.TrimSpace(command)
	if cmd == "" {
		return ""
	}
	segments := splitCommandSegments(cmd)
	firstSegment := ""
	for _, seg := range segments {
		if t := strings.TrimSpace(seg); t != "" {
			firstSegment = t
			break
		}
	}
	if firstSegment == "" {
		return ""
	}
	allExplore := true
	var files []string
	seen := make(map[string]bool)
	for _, seg := range segments {
		fields := strings.Fields(seg)
		if len(fields) == 0 {
			continue
		}
		base := filepath.Base(fields[0])
		switch {
		case readOnlyCommands[base]:
			for _, f := range commandFileArgs(base, fields[1:]) {
				name := filepath.Base(f)
				if name != "" && name != "." && !seen[name] {
					seen[name] = true
					files = append(files, name)
				}
			}
		case base == "git":
			allExplore = gitSubcommandIsExplore(fields[1:])
		case base == "rg" || base == "grep" || base == "find" || base == "which" ||
			base == "pwd" || base == "echo" || base == "printf" || base == "type" ||
			base == "true" || base == "test":
			// Read-only inspection that has no single clear file target.
		default:
			allExplore = false
		}
		if !allExplore {
			break
		}
	}
	if allExplore {
		if len(files) > 0 {
			return "Explored · " + strings.Join(files, ", ")
		}
		return "Explored"
	}
	return "Ran · " + clipSummary(firstSegment, 60)
}

var (
	webSearchRe = regexp.MustCompile(`search_query:\s*\[\s*\{\s*q:\s*("(?:\\.|[^"\\])*")`)
	webOpenRe   = regexp.MustCompile(`open:\s*\[\s*\{\s*ref_id:\s*("(?:\\.|[^"\\])*")`)
)

// summarizeExecBridge recognises the non-shell helpers Codex also routes
// through the `exec` tool (web search/open, apply_patch) so the collapsed row
// reads as intent instead of "args: text(await tools.web__run(...))".
// It returns "" for anything it does not recognise.
func summarizeExecBridge(input string) string {
	if m := webSearchRe.FindStringSubmatch(input); len(m) == 2 {
		var query string
		if json.Unmarshal([]byte(m[1]), &query) == nil && query != "" {
			return "Searched web · " + clipSummary(query, 50)
		}
	}
	if m := webOpenRe.FindStringSubmatch(input); len(m) == 2 {
		var ref string
		if json.Unmarshal([]byte(m[1]), &ref) == nil && ref != "" {
			return "Opened web · " + clipSummary(ref, 50)
		}
	}
	if strings.Contains(input, "tools.apply_patch(") {
		return "Applied patch"
	}
	return ""
}

type codexRenderAttempt struct {
	events          []model.RenderEvent
	groups          []*codexRenderRollback
	originalIndex   int
	goalPromptEvent int
}

type codexRenderRollback struct {
	timestamp time.Time
	removed   []*codexRenderAttempt
}

type codexCellTask struct {
	toolCallID    string
	parentEventID string
}

func codexRenderAttemptVisible(a *codexRenderAttempt) bool {
	if a == nil {
		return false
	}
	for _, evt := range a.events {
		switch evt.Type {
		case "TurnBoundary":
		case "UserPrompt":
			if strings.TrimSpace(evt.Text) != "" {
				return true
			}
		case "AgentSpecific":
			if evt.Subtype != "turn_duration" {
				return true
			}
		default:
			return true
		}
	}
	return false
}

// renderAttemptHasText reports whether the attempt already carries assistant
// text, so the task_complete last_agent_message fallback only fires when no
// AgentMessage item was seen.
func renderAttemptHasText(a *codexRenderAttempt) bool {
	for _, evt := range a.events {
		if evt.Type == "TextChunk" && evt.Text != "" {
			return true
		}
	}
	return false
}

// codexToRenderEvents parses a Codex JSONL session file into a flat
// []model.RenderEvent stream suitable for render.FormatEvents.
func codexToRenderEvents(path string) ([]model.RenderEvent, error) {
	events, _, err := codexToRenderEventsDetailed(path)
	return events, err
}

func codexToRenderEventsDetailed(path string) ([]model.RenderEvent, int, error) {
	source, err := os.Open(path)
	if err != nil {
		return nil, 0, err
	}
	defer source.Close()
	var modTime *time.Time
	if info, statErr := os.Stat(path); statErr == nil {
		value := info.ModTime()
		modTime = &value
	}
	return codexToRenderEventsDetailedReader(path, source, modTime)
}

func codexToRenderEventsSnapshot(path, snapshotPath string) ([]model.RenderEvent, int, error) {
	snapshot, err := os.Open(snapshotPath)
	if err != nil {
		return nil, 0, err
	}
	defer snapshot.Close()
	return codexToRenderEventsDetailedReader(path, snapshot, nil)
}

func codexToRenderEventsDetailedReader(path string, source io.Reader, sourceModTime *time.Time) ([]model.RenderEvent, int, error) {

	var (
		attempts     []*codexRenderAttempt
		active       []*codexRenderAttempt
		rootGroups   []*codexRenderRollback
		current      *codexRenderAttempt
		fileTag      = strings.TrimSuffix(filepath.Base(path), ".jsonl")
		eventCtr     int
		pendingTools = make(map[string]string) // callID -> ToolInvocation EventID
		completed    = make(map[string]bool)   // patch_apply_end already emitted the result
		cellTasks    = make(map[string]codexCellTask)
		waitTasks    = make(map[string]codexCellTask)
		skipped      int

		// Codex rollouts carry explicit turn brackets: task_started opens a
		// turn, task_complete / turn_aborted closes it. An open bracket at
		// EOF means the CLI is still working (or died mid-turn — the
		// LiveWindow guard in shared.TrailingInProgress bounds that case).
		turnOpen      bool
		pendingGoal   string
		pendingGoalTS time.Time
		lastGoal      string

		reasoningTurns = make(map[int]*codexReasoningTurnState)
	)

	emit := func(evt model.RenderEvent) string {
		if current == nil {
			return ""
		}
		if evt.EventID == "" {
			evt.EventID = fmt.Sprintf("evt-%s-%04d", fileTag, eventCtr)
			eventCtr++
		}
		if evt.AgentType == "" {
			evt.AgentType = "codex"
		}
		current.events = append(current.events, evt)
		return evt.EventID
	}

	emitReasoning := func(ts time.Time, id, text, source string) {
		if current == nil {
			return
		}
		text = strings.TrimSpace(text)
		if text == "" || codexEncryptedValueRe.MatchString(text) {
			return
		}
		turn := len(attempts) - 1
		state := reasoningTurns[turn]
		if state == nil {
			state = &codexReasoningTurnState{
				ids:           make(map[string]struct{}),
				legacyTexts:   make(map[string]struct{}),
				responseTexts: make(map[string]struct{}),
			}
			reasoningTurns[turn] = state
		}
		if id != "" {
			if _, exists := state.ids[id]; exists {
				return
			}
			state.ids[id] = struct{}{}
		}
		switch source {
		case "legacy":
			if _, exists := state.responseTexts[text]; exists {
				return
			}
			state.legacyTexts[text] = struct{}{}
		case "response", "item":
			state.responseTexts[text] = struct{}{}
			if _, exists := state.legacyTexts[text]; exists {
				return
			}
		}
		emit(model.RenderEvent{
			Type:      "ThinkingStart",
			Timestamp: ts,
			TurnIndex: turn,
			Text:      text,
		})
		emit(model.RenderEvent{
			Type:      "ThinkingEnd",
			Timestamp: ts,
			TurnIndex: turn,
		})
	}

	scanner := bufio.NewScanner(source)
	scanner.Buffer(make([]byte, 0, 1024*1024), 10*1024*1024)

	for scanner.Scan() {
		var evt codexEvent
		if err := json.Unmarshal(scanner.Bytes(), &evt); err != nil {
			skipped++
			continue
		}

		ts := parseTimestamp(evt.Timestamp)

		switch evt.Type {
		case "event_msg":
			var p codexPayload
			if json.Unmarshal(evt.Payload, &p) != nil {
				skipped++
				continue
			}
			switch p.Type {
			case "thread_goal_updated":
				if p.Goal != nil {
					if objective := strings.TrimSpace(p.Goal.Objective); objective != "" && objective != lastGoal {
						pendingGoal = objective
						pendingGoalTS = ts
						lastGoal = objective
					}
				}
			case "task_started":
				turnOpen = true
				current = &codexRenderAttempt{goalPromptEvent: -1}
				attempts = append(attempts, current)
				active = append(active, current)
				emit(model.RenderEvent{
					Type:      "TurnBoundary",
					Timestamp: ts,
					TurnIndex: len(attempts) - 1,
				})
				if pendingGoal != "" {
					current.goalPromptEvent = len(current.events)
					emit(model.RenderEvent{
						Type:      "UserPrompt",
						Timestamp: pendingGoalTS,
						TurnIndex: len(attempts) - 1,
						Text:      pendingGoal,
					})
					pendingGoal = ""
					pendingGoalTS = time.Time{}
				}

			case "task_complete":
				turnOpen = false
				// Defensive fallback: paginated history mode carries the final
				// assistant text on task_complete. When no AgentMessage item
				// arrived (aborted stream, partial flush), keep the text
				// visible instead of dropping the turn.
				if current != nil && p.LastAgentMessage != "" && !renderAttemptHasText(current) {
					emit(model.RenderEvent{
						Type:      "TextChunk",
						Timestamp: ts,
						TurnIndex: len(attempts) - 1,
						Text:      p.LastAgentMessage,
					})
				}

			case "turn_aborted":
				turnOpen = false

			case "thread_rolled_back":
				n := p.NumTurns
				if n < 0 {
					n = 0
				}
				if n > len(active) {
					n = len(active)
				}
				if n > 0 {
					group := &codexRenderRollback{
						timestamp: ts,
						removed:   append([]*codexRenderAttempt(nil), active[len(active)-n:]...),
					}
					active = active[:len(active)-n]
					if len(active) == 0 {
						rootGroups = append(rootGroups, group)
					} else {
						target := active[len(active)-1]
						target.groups = append(target.groups, group)
					}
				}
				current = nil
				turnOpen = false

			case "user_message":
				if current == nil || p.Message == "" {
					continue
				}
				// A direct user message in the same turn supersedes a goal
				// update that was queued just before task_started.
				if current.goalPromptEvent >= 0 {
					current.events = append(current.events[:current.goalPromptEvent], current.events[current.goalPromptEvent+1:]...)
					current.goalPromptEvent = -1
				}
				emit(model.RenderEvent{
					Type:      "UserPrompt",
					Timestamp: ts,
					TurnIndex: len(attempts) - 1,
					Text:      p.Message,
				})

			case "agent_message":
				if p.Message != "" {
					emit(model.RenderEvent{
						Type:      "TextChunk",
						Timestamp: ts,
						TurnIndex: len(attempts) - 1,
						Text:      p.Message,
					})
				}

			case "agent_reasoning":
				emitReasoning(ts, p.ID, p.Text, "legacy")

			case "item_completed":
				// Paginated history mode (Codex CLI ~0.147+): text arrives as
				// application-layer items instead of user_message/agent_message
				// events. Only message items carry text; CommandExecution /
				// FileChange items duplicate response_item tool records and are
				// ignored here.
				if current == nil || p.Item == nil {
					continue
				}
				switch p.Item.Type {
				case "UserMessage":
					text := codexItemText(p.Item)
					if text == "" {
						continue
					}
					// Same goal-prompt supersession as the user_message branch.
					if current.goalPromptEvent >= 0 {
						current.events = append(current.events[:current.goalPromptEvent], current.events[current.goalPromptEvent+1:]...)
						current.goalPromptEvent = -1
					}
					emit(model.RenderEvent{
						Type:      "UserPrompt",
						Timestamp: ts,
						TurnIndex: len(attempts) - 1,
						Text:      text,
					})
				case "AgentMessage":
					if text := codexItemText(p.Item); text != "" {
						emit(model.RenderEvent{
							Type:      "TextChunk",
							Timestamp: ts,
							TurnIndex: len(attempts) - 1,
							Text:      text,
						})
					}
				case "Reasoning":
					emitReasoning(ts, p.Item.ID, itemReasoningText(p.Item), "item")
				}

			case "patch_apply_end":
				parentEventID := ""
				if p.CallID != "" {
					parentEventID = pendingTools[p.CallID]
					delete(pendingTools, p.CallID)
					completed[p.CallID] = true
				}
				exitCode := 0
				if !p.Success {
					exitCode = 1
				}
				emit(model.RenderEvent{
					Type:          "ToolResult",
					Timestamp:     ts,
					TurnIndex:     len(attempts) - 1,
					ToolCallID:    p.CallID,
					Stdout:        p.Stdout,
					Stderr:        p.Stderr,
					ExitCode:      exitCode,
					ParentEventID: parentEventID,
				})
			}

		case "response_item":
			var p codexPayload
			if json.Unmarshal(evt.Payload, &p) != nil {
				continue
			}
			switch p.Type {
			case "message":
				// agent_message already covers assistant text; response_item
				// assistant blocks would duplicate it.
			case "reasoning":
				emitReasoning(ts, p.ID, responseReasoningText(p), "response")
			case "function_call":
				input := maskEncryptedArgumentValues(parseArguments(p.Arguments))
				if p.Name == "wait" {
					if cellID, _ := input["cell_id"].(string); cellID != "" {
						if task, ok := cellTasks[cellID]; ok {
							waitTasks[p.CallID] = task
							continue
						}
					}
				}
				invID := emit(model.RenderEvent{
					Type:       "ToolInvocation",
					Timestamp:  ts,
					TurnIndex:  len(attempts) - 1,
					ToolName:   p.Name,
					ToolCallID: p.CallID,
					ToolInput:  input,
				})
				if p.CallID != "" {
					pendingTools[p.CallID] = invID
				}

			case "function_call_output":
				output := outputText(p.Output)
				stdout := normalizeCodexExecOutput(output)
				if task, ok := waitTasks[p.CallID]; ok {
					delete(waitTasks, p.CallID)
					if cellIDFromText(output) != "" {
						continue
					}
					emit(model.RenderEvent{
						Type:          "ToolResult",
						Timestamp:     ts,
						TurnIndex:     len(attempts) - 1,
						ToolCallID:    task.toolCallID,
						Stdout:        stdout,
						ExitCode:      codexExecExitCode(output),
						ParentEventID: task.parentEventID,
					})
					for cellID, active := range cellTasks {
						if active == task {
							delete(cellTasks, cellID)
						}
					}
					continue
				}
				parentEventID := ""
				if p.CallID != "" {
					parentEventID = pendingTools[p.CallID]
					delete(pendingTools, p.CallID)
				}
				emit(model.RenderEvent{
					Type:          "ToolResult",
					Timestamp:     ts,
					TurnIndex:     len(attempts) - 1,
					ToolCallID:    p.CallID,
					Stdout:        stdout,
					ExitCode:      codexExecExitCode(output),
					ParentEventID: parentEventID,
				})

			case "custom_tool_call":
				name := p.Name
				if name == "" {
					name = p.CustomToolName
				}
				input := p.Input
				if input == "" {
					input = p.Arguments
				}
				name, input = unwrapApplyPatchExec(name, input)
				name, toolInput := summarizeExecInput(name, input)
				toolInput = maskEncryptedArgumentValues(toolInput)
				summary := ""
				if name == "exec" {
					if cmd, ok := toolInput["command"].(string); ok {
						summary = summarizeExecCommand(cmd)
					}
					if summary == "" {
						summary = summarizeExecBridge(input)
					}
				}
				invID := emit(model.RenderEvent{
					Type:        "ToolInvocation",
					Timestamp:   ts,
					TurnIndex:   len(attempts) - 1,
					ToolName:    name,
					ToolCallID:  p.CallID,
					ToolInput:   toolInput,
					ToolSummary: summary,
				})
				if p.CallID != "" {
					pendingTools[p.CallID] = invID
				}

			case "custom_tool_call_output":
				output := outputText(p.Output)
				stdout := normalizeCodexExecOutput(output)
				if cellID := cellIDFromText(output); cellID != "" {
					if parentEventID := pendingTools[p.CallID]; parentEventID != "" {
						cellTasks[cellID] = codexCellTask{toolCallID: p.CallID, parentEventID: parentEventID}
						delete(pendingTools, p.CallID)
						continue
					}
				}
				if p.CallID != "" && completed[p.CallID] {
					delete(completed, p.CallID)
					continue
				}
				parentEventID := ""
				if p.CallID != "" {
					parentEventID = pendingTools[p.CallID]
					delete(pendingTools, p.CallID)
				}
				emit(model.RenderEvent{
					Type:          "ToolResult",
					Timestamp:     ts,
					TurnIndex:     len(attempts) - 1,
					ToolCallID:    p.CallID,
					Stdout:        stdout,
					ExitCode:      codexExecExitCode(output),
					ParentEventID: parentEventID,
				})
			}

		case "compacted":
			// Emit a CompactionBoundary so the formatter records a
			// minimap compaction marker (blue "C") and the terminal
			// view can show a context-compression indicator.
			if current != nil {
				emit(model.RenderEvent{
					Type:      "CompactionBoundary",
					Timestamp: ts,
					TurnIndex: len(attempts) - 1,
				})
			}
		}
	}

	// Trailing "推理中…" row for a turn still bracket-open at EOF. Runs
	// only when the trailing turn already has visible content: a bare
	// task_started must not be resurrected by the progress marker.
	if turnOpen && current != nil && codexRenderAttemptVisible(current) {
		if sourceModTime != nil {
			if evt, ok := shared.TrailingInProgress(true, *sourceModTime, len(attempts)-1); ok {
				emit(evt)
			}
		}
	}
	if err := scanner.Err(); err != nil {
		return nil, skipped, err
	}

	visible := make(map[*codexRenderAttempt]bool, len(attempts))
	original := 0
	for _, attempt := range attempts {
		if !codexRenderAttemptVisible(attempt) {
			continue
		}
		attempt.originalIndex = original
		original++
		visible[attempt] = true
	}
	activeIndex := make(map[*codexRenderAttempt]int, len(active))
	for _, attempt := range active {
		if visible[attempt] {
			activeIndex[attempt] = len(activeIndex)
		}
	}

	var events []model.RenderEvent
	var appendAttempt func(*codexRenderAttempt, bool)
	appendGroup := func(group *codexRenderRollback, target *codexRenderAttempt, rolledBackTarget bool) {}
	appendAttempt = func(attempt *codexRenderAttempt, rolledBack bool) {
		if !visible[attempt] {
			return
		}
		idx := activeIndex[attempt]
		if rolledBack {
			idx = -(attempt.originalIndex + 1)
		}
		for i, evt := range attempt.events {
			evt.TurnIndex = idx
			if i == 0 && evt.Type == "TurnBoundary" {
				if evt.Metadata == nil {
					evt.Metadata = map[string]any{}
				}
				evt.Metadata["original_turn_index"] = attempt.originalIndex
				if rolledBack {
					evt.Metadata["rolled_back"] = true
				}
			}
			events = append(events, evt)
		}
		for _, group := range attempt.groups {
			appendGroup(group, attempt, rolledBack)
		}
	}
	appendGroup = func(group *codexRenderRollback, target *codexRenderAttempt, rolledBackTarget bool) {
		visibleRemoved := make([]*codexRenderAttempt, 0, len(group.removed))
		for _, attempt := range group.removed {
			if visible[attempt] {
				visibleRemoved = append(visibleRemoved, attempt)
			}
		}
		if len(visibleRemoved) == 0 {
			return
		}
		targetIndex := -1
		resumeTurn := 0
		if target != nil {
			resumeTurn = target.originalIndex + 1
			if rolledBackTarget {
				targetIndex = -(target.originalIndex + 1)
			} else {
				targetIndex = activeIndex[target]
			}
		}
		meta := map[string]any{
			"count":       len(visibleRemoved),
			"resume_turn": resumeTurn,
		}
		events = append(events, model.RenderEvent{
			Type:      "RollbackStart",
			Timestamp: group.timestamp,
			TurnIndex: targetIndex,
			AgentType: "codex",
			Metadata:  meta,
		})
		for _, attempt := range visibleRemoved {
			appendAttempt(attempt, true)
		}
		events = append(events, model.RenderEvent{
			Type:      "RollbackEnd",
			Timestamp: group.timestamp,
			TurnIndex: targetIndex,
			AgentType: "codex",
			Metadata:  meta,
		})
	}

	for _, group := range rootGroups {
		appendGroup(group, nil, false)
	}
	for _, attempt := range active {
		appendAttempt(attempt, false)
	}

	return events, skipped, nil
}

// parseArguments attempts to unmarshal a JSON string into map[string]any.
// On failure, it wraps the raw string as {"args": args}.
func parseArguments(args string) map[string]any {
	if args == "" {
		return nil
	}
	var result map[string]any
	if err := json.Unmarshal([]byte(args), &result); err != nil {
		return map[string]any{"args": args}
	}
	return result
}

// codexEncryptedValueRe matches the opaque encrypted payloads Codex records in
// rollout files (collaboration message bodies, reasoning content). They are
// Fernet tokens produced by the model provider: the key never exists on this
// machine, so the ciphertext is unreadable and only clutters the replay.
var codexEncryptedValueRe = regexp.MustCompile(`^gAAAAA[A-Za-z0-9_-]{20,}={0,2}$`)

// codexEncryptedValuePlaceholder stands in for an encrypted payload Codex
// recorded but did not write in plaintext.
const codexEncryptedValuePlaceholder = "[encrypted content]"

// maskEncryptedArgumentValues replaces encrypted string values in tool
// arguments with a readable placeholder so tool summaries, input boxes, and
// the search index never surface raw ciphertext.
func maskEncryptedArgumentValues(input map[string]any) map[string]any {
	for key, value := range input {
		input[key] = maskEncryptedValue(value)
	}
	return input
}

func maskEncryptedValue(value any) any {
	switch typed := value.(type) {
	case string:
		if codexEncryptedValueRe.MatchString(typed) {
			return codexEncryptedValuePlaceholder
		}
		return typed
	case map[string]any:
		for key, child := range typed {
			typed[key] = maskEncryptedValue(child)
		}
		return typed
	case []any:
		for i, child := range typed {
			typed[i] = maskEncryptedValue(child)
		}
		return typed
	}
	return value
}

type codexReasoningTurnState struct {
	ids           map[string]struct{}
	legacyTexts   map[string]struct{}
	responseTexts map[string]struct{}
}

// reasoningParts extracts plaintext reasoning fragments from strings, arrays,
// or text-bearing objects while ignoring encrypted Fernet payloads.
func reasoningParts(raw json.RawMessage) []string {
	if len(raw) == 0 {
		return nil
	}
	var value any
	if err := json.Unmarshal(raw, &value); err != nil {
		return nil
	}
	var parts []string
	var visit func(any)
	visit = func(v any) {
		switch v := v.(type) {
		case string:
			text := strings.TrimSpace(v)
			if text != "" && !codexEncryptedValueRe.MatchString(text) {
				parts = append(parts, text)
			}
		case []any:
			for _, part := range v {
				visit(part)
			}
		case map[string]any:
			if text, ok := v["text"]; ok {
				visit(text)
			} else if content, ok := v["content"]; ok {
				visit(content)
			}
		}
	}
	visit(value)
	return parts
}

func itemReasoningText(item *codexItem) string {
	if item == nil {
		return ""
	}
	parts := reasoningParts(item.SummaryText)
	if len(parts) == 0 {
		parts = reasoningParts(item.RawContent)
	}
	return strings.Join(parts, "\n\n")
}

func responseReasoningText(payload codexPayload) string {
	parts := reasoningParts(payload.Summary)
	if len(parts) == 0 {
		parts = reasoningParts(payload.Content)
	}
	return strings.Join(parts, "\n\n")
}
