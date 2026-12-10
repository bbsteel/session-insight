package agy

import (
	"bufio"
	"bytes"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"fmt"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/bbsteel/session-insight/internal/model"
	"github.com/bbsteel/session-insight/internal/reader/provenance"
	"github.com/bbsteel/session-insight/internal/reader/readerr"
	"github.com/bbsteel/session-insight/internal/reader/shared"
	_ "github.com/mattn/go-sqlite3"
)

type transcriptStep struct {
	StepIndex       int             `json:"step_index"`
	Source          string          `json:"source"`
	Type            string          `json:"type"`
	Status          string          `json:"status"`
	CreatedAt       string          `json:"created_at"`
	Model           string          `json:"model"`
	InputTokens     *int64          `json:"input_tokens"`
	CacheReadTokens *int64          `json:"cache_read_tokens"`
	OutputTokens    *int64          `json:"output_tokens"`
	Thinking        string          `json:"thinking"`
	Content         string          `json:"content"`
	Error           string          `json:"error"`
	ToolCalls       []toolCallEntry `json:"tool_calls"`
	Media           []mediaEntry    `json:"media"`
	TruncatedFields []string        `json:"truncated_fields"`
}

type toolCallEntry struct {
	Name string         `json:"name"`
	Args map[string]any `json:"args"`
}

type mediaEntry struct {
	MimeType string `json:"mime_type"`
	URI      string `json:"uri"`
}

type summaryRecord struct {
	ConversationID       string
	Title                string
	Preview              string
	StepCount            int
	LastModifiedTime     time.Time
	WorkspaceURIs        string
	Status               string
	Source               string
	ParentConversationID string
	AppDataDir           string
}

var (
	userRequestRe        = regexp.MustCompile(`(?s)<USER_REQUEST>\s*(.*?)\s*</USER_REQUEST>`)
	additionalMetadataRe = regexp.MustCompile(`(?s)<ADDITIONAL_METADATA>\s*(.*?)\s*</ADDITIONAL_METADATA>`)
	mentionHeaderRe      = regexp.MustCompile(`^@\[(.+?)\] is a \[([^\]]+)\]:\s*$`)
	mentionTokenRe       = regexp.MustCompile(`@\[([^\[\]\r\n]+)\]`)
	systemMessageRe      = regexp.MustCompile(`(?s)<SYSTEM_MESSAGE>\s*(.*?)\s*</SYSTEM_MESSAGE>`)
	annotationTitleRe    = regexp.MustCompile(`title:\s*"((?:\\.|[^"\\])*)"`)
	cmdExitCodeRe        = regexp.MustCompile(`(?m)^Command exited with code (-?[0-9]+)\.$`)
)

type mentionedItem struct {
	item string
	kind string
	body string
}

func readSession(loc sessionLocation, summary *summaryRecord) (*model.SessionDetail, []model.RenderEvent, error) {
	return readSessionWithFingerprint(loc, summary, nil)
}

func readSessionWithFingerprint(loc sessionLocation, summary *summaryRecord, fingerprint *model.SourceFingerprint) (*model.SessionDetail, []model.RenderEvent, error) {
	sources := sourceInventory(loc)
	fail := func(kind readerr.Kind, err error) (*model.SessionDetail, []model.RenderEvent, error) {
		return nil, nil, readerr.New(kind, string(kind), err).WithSources(sources)
	}

	detail := &model.SessionDetail{
		Session: model.Session{
			ID:        loc.id,
			AgentType: agentType,
		},
		Turns: []model.TurnVM{},
	}
	if loc.isCLIRoot() || (summary != nil && isCLISummary(summary)) {
		detail.ResumeID = loc.id
	}
	applyMetadataEnrichment(detail, loc, summary)

	events := []model.RenderEvent{}
	warnings := []model.ParseWarning{}
	missingUsage := false

	warn := func(code string, impacts ...string) {
		for _, impact := range impacts {
			if impact == model.ImpactTokens {
				missingUsage = true
			}
		}
		warnings = append(warnings, provenance.Warning(code, model.WarningSeverityWarning, true, impacts, model.SourceRolePrimaryTranscript, nil, 1))
	}

	attach := func(state model.RecordCompletenessState) {
		if detail.Billing != nil && missingUsage {
			detail.Billing.Precision = model.PrecisionMissing
		}
		facts := provenance.Input{
			AdapterRevision:   Capabilities().AdapterRevision,
			Sources:           sources,
			Warnings:          warnings,
			HasReplayableBody: len(detail.Turns) > 0,
			StateOverride:     state,
		}
		res := provenance.Build(facts)
		detail.Provenance = &res
	}

	// Metadata-only session: conversations/<id>.db exists (typically 0 steps) but
	// no JSONL transcript file has been written yet.
	if loc.primaryKind == primaryConversationDBOnly {
		info, err := os.Stat(loc.primaryPath)
		if err != nil {
			if os.IsNotExist(err) {
				return fail(readerr.SourceMissing, err)
			}
			return fail(readerr.SourceUnreadable, err)
		}
		if fingerprint != nil {
			sum := sha256.Sum256([]byte(fmt.Sprintf("db-only:%s:%d:%d", loc.id, info.Size(), info.ModTime().UnixNano())))
			*fingerprint = model.SourceFingerprint{
				Algorithm: model.SourceFingerprintSHA256,
				Digest:    fmt.Sprintf("%x", sum),
				SizeBytes: info.Size(),
			}
		}
		if detail.UpdatedAt.IsZero() {
			detail.UpdatedAt = info.ModTime().UTC()
		}
		if detail.CreatedAt.IsZero() {
			detail.CreatedAt = detail.UpdatedAt
		}
		attach(model.RecordMetadataOnly)
		return detail, events, nil
	}

	file, err := os.Open(loc.primaryPath)
	if err != nil {
		if os.IsNotExist(err) {
			return fail(readerr.SourceMissing, err)
		}
		return fail(readerr.SourceUnreadable, err)
	}
	defer file.Close()

	before, err := file.Stat()
	if err != nil {
		return fail(readerr.SourceUnreadable, err)
	}

	var transcript io.Reader = io.LimitReader(file, before.Size())
	if fingerprint != nil {
		sourceBytes, readErr := io.ReadAll(transcript)
		if readErr != nil {
			return fail(readerr.SourceUnreadable, readErr)
		}
		digest := sha256.Sum256(sourceBytes)
		*fingerprint = model.SourceFingerprint{
			Algorithm: model.SourceFingerprintSHA256,
			Digest:    fmt.Sprintf("%x", digest),
			SizeBytes: int64(len(sourceBytes)),
		}
		transcript = bytes.NewReader(sourceBytes)
	}

	reader := bufio.NewReaderSize(transcript, 64<<10)
	var (
		currentTurn        = -1
		seq                = 0
		pendingTools       []model.RenderEvent
		modelUsage         = map[string]*model.ModelUsage{}
		hasTruncated       = false
		sawAnyStep         = false
		previewFromContent = false
	)

	ensureTurn := func() int {
		if currentTurn >= 0 {
			return currentTurn
		}
		currentTurn = len(detail.Turns)
		detail.Turns = append(detail.Turns, model.TurnVM{TurnIndex: currentTurn})
		return currentTurn
	}

	for {
		line, lineErr := reader.ReadBytes('\n')
		if lineErr != nil {
			if lineErr != io.EOF {
				warn(model.WarnTruncatedRecord, model.ImpactReplay, model.ImpactTokens, model.ImpactTools)
				break
			}
			// EOF reached: if there is trailing data without a terminating newline,
			// try parsing it; if invalid JSON, record a truncated tail warning.
			if len(bytes.TrimSpace(line)) == 0 {
				break
			}
			var trailing transcriptStep
			if err := json.Unmarshal(line, &trailing); err != nil || trailing.Type == "" {
				warn(model.WarnTruncatedRecord, model.ImpactReplay, model.ImpactTokens, model.ImpactTools)
				break
			}
			// Complete JSON object at EOF without trailing newline: fall through to process,
			// then break after loop body.
		}

		trimmed := bytes.TrimSpace(line)
		if len(trimmed) == 0 {
			if lineErr == io.EOF {
				break
			}
			continue
		}

		var step transcriptStep
		if err := json.Unmarshal(trimmed, &step); err != nil || step.Type == "" {
			warn(model.WarnMalformedRecordSkipped, model.ImpactReplay, model.ImpactTokens, model.ImpactTools)
			if lineErr == io.EOF {
				break
			}
			continue
		}
		sawAnyStep = true

		if len(step.TruncatedFields) > 0 {
			hasTruncated = true
		}

		ts, tsValid := parseTimestamp(step.CreatedAt)
		if step.CreatedAt != "" && !tsValid {
			warn(model.WarnTimestampInvalid, model.ImpactMetadata)
		}
		if !ts.IsZero() {
			if detail.CreatedAt.IsZero() || ts.Before(detail.CreatedAt) {
				detail.CreatedAt = ts
			}
			if ts.After(detail.UpdatedAt) {
				detail.UpdatedAt = ts
			}
		}

		baseEvent := func(suffix string) model.RenderEvent {
			seq++
			id := fmt.Sprintf("%s:%d", loc.id, step.StepIndex)
			if suffix != "" {
				id += ":" + suffix
			}
			return model.RenderEvent{
				EventID:   id,
				Seq:       seq,
				AgentType: agentType,
				Timestamp: ts,
				TurnIndex: currentTurn,
			}
		}

		switch step.Type {
		case "USER_INPUT":
			// Flush any unresolved tools from a previous turn? Keep tracking in
			// pendingTools so EOF warning accurately surfaces interrupted calls.
			currentTurn = len(detail.Turns)
			detail.Turns = append(detail.Turns, model.TurnVM{TurnIndex: currentTurn})

			boundary := baseEvent("turn")
			boundary.Type = "TurnBoundary"
			boundary.TurnIndex = currentTurn
			events = append(events, boundary)

			promptText := extractUserPrompt(step.Content, step.Media)
			evt := baseEvent("user")
			evt.Type = "UserPrompt"
			evt.TurnIndex = currentTurn
			evt.Text = promptText
			events = append(events, evt)

			detail.Turns[currentTurn].UserMessage = joinText(detail.Turns[currentTurn].UserMessage, promptText)
			detail.MessageCount++
			if !previewFromContent && promptText != "" {
				detail.PreviewText = promptText
				previewFromContent = true
			}

		case "PLANNER_RESPONSE":
			turnIdx := ensureTurn()
			if step.Model != "" {
				detail.ModelName = step.Model
			}
			detail.MessageCount++
			detail.Turns[turnIdx].RequestCount++

			if step.InputTokens != nil || step.OutputTokens != nil || step.CacheReadTokens != nil {
				usage := canonicalUsage(step.InputTokens, step.OutputTokens, step.CacheReadTokens)
				if usage.Present.Input != model.PresenceExact || usage.Present.Output != model.PresenceExact {
					missingUsage = true
				}
				if contextTokens := usage.TotalInputTokens(); contextTokens > detail.PeakContextTokens {
					detail.PeakContextTokens = contextTokens
				}
				detail.Turns[turnIdx].TokenUsage.AddUsage(usage)
				if detail.Billing == nil {
					detail.Billing = &model.SessionBilling{Precision: model.PrecisionExact}
				}
				detail.Billing.Totals.AddUsage(usage)
				bucket := modelUsage[detail.ModelName]
				if bucket == nil {
					bucket = &model.ModelUsage{Model: detail.ModelName}
					modelUsage[detail.ModelName] = bucket
				}
				bucket.Requests++
				bucket.Usage.AddUsage(usage)
			} else {
				missingUsage = true
			}

			if strings.TrimSpace(step.Thinking) != "" {
				thought := baseEvent("thinking")
				thought.Type = "ThinkingStart"
				thought.TurnIndex = turnIdx
				thought.Text = step.Thinking
				events = append(events, thought)
			}

			if step.Content != "" {
				chunk := baseEvent("text")
				chunk.Type = "TextChunk"
				chunk.TurnIndex = turnIdx
				chunk.Text = step.Content
				events = append(events, chunk)
				detail.Turns[turnIdx].AssistantMessage = joinText(detail.Turns[turnIdx].AssistantMessage, step.Content)
			}

			for j, tc := range step.ToolCalls {
				if tc.Name == "" {
					warn(model.WarnPartialToolResult, model.ImpactTools)
					continue
				}
				inv := baseEvent(fmt.Sprintf("tc:%d", j))
				inv.Type = "ToolInvocation"
				inv.TurnIndex = turnIdx
				inv.ToolCallID = inv.EventID
				inv.ToolName = tc.Name
				inv.ToolInput = normalizeToolInput(tc.Name, tc.Args)
				events = append(events, inv)
				pendingTools = append(pendingTools, inv)

				turn := &detail.Turns[turnIdx]
				turn.ToolCallCount++
				turn.ToolNames = append(turn.ToolNames, tc.Name)
			}

		case "GENERIC":
			turnIdx := ensureTurn()
			if len(pendingTools) > 0 {
				inv := pendingTools[0]
				pendingTools = pendingTools[1:]

				cleanedOut, parsedDur := parseToolOutput(step.Content)
				res := baseEvent("tool_result")
				res.Type = "ToolResult"
				res.TurnIndex = inv.TurnIndex
				res.ParentEventID = inv.EventID
				res.ToolCallID = inv.ToolCallID
				res.ToolName = inv.ToolName
				res.Stdout = cleanedOut

				if parsedDur >= 0 {
					res.DurationMs = parsedDur
				} else if !ts.IsZero() && !inv.Timestamp.IsZero() && !ts.Before(inv.Timestamp) {
					res.DurationMs = ts.Sub(inv.Timestamp).Milliseconds()
				}

				if step.Error != "" {
					res.Stderr = step.Error
					res.ExitCode = 1
					res.ErrorKind = "tool_error"
				} else if inv.ToolName == "run_command" {
					if code, ok := parseCommandExitCode(cleanedOut); ok && code != 0 {
						res.ExitCode = code
						res.ErrorKind = "command_failed"
					}
				}

				if res.ErrorKind != "" {
					detail.Turns[inv.TurnIndex].ErrorCount++
				}
				detail.Turns[inv.TurnIndex].ToolDetails = append(detail.Turns[inv.TurnIndex].ToolDetails, model.ToolCallVM{
					Name:         res.ToolName,
					ExitCode:     res.ExitCode,
					ErrorKind:    res.ErrorKind,
					ErrorMessage: res.Stderr,
					Duration:     res.DurationMs,
				})
				events = append(events, res)
			} else if text := strings.TrimSpace(step.Content); text != "" {
				evt := baseEvent("generic")
				evt.Type = "SystemMessage"
				evt.Subtype = "generic"
				evt.TurnIndex = turnIdx
				evt.Text = text
				events = append(events, evt)
			}

		case "ERROR_MESSAGE":
			turnIdx := currentTurn
			if turnIdx < 0 {
				turnIdx = 0
			}
			msg := strings.TrimSpace(step.Error)
			if msg == "" {
				msg = strings.TrimSpace(step.Content)
			}
			if msg != "" {
				evt := baseEvent("error")
				evt.Type = "SystemMessage"
				evt.Subtype = "error"
				evt.TurnIndex = turnIdx
				evt.Text = msg
				evt.ErrorKind = "error"
				events = append(events, evt)
			}
			if currentTurn >= 0 && currentTurn < len(detail.Turns) {
				detail.Turns[currentTurn].ErrorCount++
			}

		case "SYSTEM_MESSAGE":
			turnIdx := currentTurn
			if turnIdx < 0 {
				turnIdx = 0
			}
			text := extractSystemMessage(step.Content)
			if text != "" {
				evt := baseEvent("system")
				evt.Type = "SystemMessage"
				evt.Subtype = "system"
				evt.TurnIndex = turnIdx
				evt.Text = text
				events = append(events, evt)
			}
		}

		if lineErr == io.EOF {
			break
		}
	}

	if hasTruncated {
		warn(model.WarnTruncatedRecord, model.ImpactReplay)
	}
	for range pendingTools {
		warn(model.WarnPartialToolResult, model.ImpactTools)
	}

	detail.TurnCount = len(detail.Turns)
	if detail.Name == "" && detail.PreviewText != "" {
		detail.Name = shared.TruncateRunes(strings.Join(strings.Fields(detail.PreviewText), " "), 60)
	}
	if detail.Billing != nil {
		for _, bucket := range modelUsage {
			detail.Billing.ByModel = append(detail.Billing.ByModel, *bucket)
		}
		sort.Slice(detail.Billing.ByModel, func(i, j int) bool {
			return detail.Billing.ByModel[i].Model < detail.Billing.ByModel[j].Model
		})
	}

	if detail.UpdatedAt.IsZero() {
		detail.UpdatedAt = before.ModTime().UTC()
	}
	if detail.CreatedAt.IsZero() {
		detail.CreatedAt = detail.UpdatedAt
	}
	if detail.CreatedAt.After(detail.UpdatedAt) {
		detail.UpdatedAt = detail.CreatedAt
	}

	if after, statErr := file.Stat(); statErr == nil && (after.Size() != before.Size() || !after.ModTime().Equal(before.ModTime())) {
		warn(model.WarnSourceChangedDuringRead, model.ImpactReplay, model.ImpactTokens)
	}

	stateOverride := model.RecordCompletenessState("")
	if !sawAnyStep && len(warnings) == 0 {
		stateOverride = model.RecordMetadataOnly
	}
	attach(stateOverride)
	return detail, events, nil
}

func isCLISummary(s *summaryRecord) bool {
	return s.AppDataDir == "antigravity-cli" || s.Source == "CORTEX_TRAJECTORY_SOURCE_CLI"
}

func applyMetadataEnrichment(detail *model.SessionDetail, loc sessionLocation, summary *summaryRecord) {
	if summary != nil {
		if summary.Title != "" {
			detail.Name = summary.Title
		}
		if summary.Preview != "" && detail.PreviewText == "" {
			detail.PreviewText = summary.Preview
		}
		if summary.ParentConversationID != "" {
			detail.ParentSessionID = summary.ParentConversationID
			detail.IsSubagent = true
		}
		if cwd := firstWorkspacePath(summary.WorkspaceURIs); cwd != "" {
			detail.CWD = cwd
			detail.Project = filepath.Base(cwd)
		}
		if !summary.LastModifiedTime.IsZero() {
			detail.UpdatedAt = summary.LastModifiedTime.UTC()
		}
	}
	if detail.Name == "" && loc.annotationPath != "" {
		if title := readAnnotationTitle(loc.annotationPath); title != "" {
			detail.Name = title
		}
	}
}

func canonicalUsage(in, out, cacheRead *int64) model.TokenUsage {
	var u model.TokenUsage
	if in != nil && *in >= 0 {
		u.PromptTokens = *in
		u.Present.Input = model.PresenceExact
	}
	if out != nil && *out >= 0 {
		u.CompletionTokens = *out
		u.Present.Output = model.PresenceExact
	}
	if cacheRead != nil && *cacheRead >= 0 {
		u.CacheReadTokens = *cacheRead
		u.Present.CacheRead = model.PresenceExact
	}
	return u
}

func extractUserPrompt(raw string, media []mediaEntry) string {
	mentions := parseAdditionalMetadataMentions(raw)
	if match := userRequestRe.FindStringSubmatch(raw); match != nil {
		text := strings.TrimSpace(match[1])
		if text != "" {
			if len(mentions) > 0 {
				return resolvePromptMentions(text, mentions)
			}
			return text
		}
	}
	text := strings.TrimSpace(raw)
	if text != "" {
		if len(mentions) > 0 {
			return resolvePromptMentions(text, mentions)
		}
		return text
	}
	if len(media) > 0 {
		return fmt.Sprintf("[%d media attachment(s)]", len(media))
	}
	return ""
}

func parseAdditionalMetadataMentions(raw string) []mentionedItem {
	metaMatch := additionalMetadataRe.FindStringSubmatch(raw)
	if metaMatch == nil {
		return nil
	}
	lines := strings.Split(strings.ReplaceAll(metaMatch[1], "\r\n", "\n"), "\n")
	var (
		out      []mentionedItem
		current  *mentionedItem
		bodyBuf  []string
		flushCur = func() {
			if current == nil {
				return
			}
			current.body = strings.Trim(strings.Join(bodyBuf, "\n"), "\r\n")
			out = append(out, *current)
			current = nil
			bodyBuf = nil
		}
	)
	for _, line := range lines {
		if m := mentionHeaderRe.FindStringSubmatch(line); m != nil {
			flushCur()
			current = &mentionedItem{item: m[1], kind: m[2]}
			continue
		}
		if current == nil {
			continue
		}
		if isTrailingMetadataBoundary(line) {
			flushCur()
			continue
		}
		bodyBuf = append(bodyBuf, line)
	}
	flushCur()
	return out
}

func isTrailingMetadataBoundary(line string) bool {
	trimmed := strings.TrimSpace(line)
	return strings.HasPrefix(trimmed, "The user's current state is as follows:") ||
		strings.HasPrefix(trimmed, "The user has uploaded ") ||
		strings.HasPrefix(trimmed, "The current local time is:") ||
		strings.HasPrefix(trimmed, "You can embed this image ")
}

func resolvePromptMentions(prompt string, mentions []mentionedItem) string {
	matches := mentionTokenRe.FindAllStringSubmatchIndex(prompt, -1)
	used := make([]bool, len(mentions))

	var b strings.Builder
	cursor := 0
	for _, m := range matches {
		start, end := m[0], m[1]
		item := prompt[m[2]:m[3]]
		b.WriteString(prompt[cursor:start])

		idx := -1
		for k, cand := range mentions {
			if !used[k] && cand.item == item {
				idx = k
				break
			}
		}
		if idx < 0 || mentions[idx].body == "" {
			b.WriteString(prompt[start:end])
			cursor = end
			continue
		}
		used[idx] = true
		advance := writeResolvedMention(&b, mentions[idx], prompt, start, end)
		cursor = end + advance
	}
	b.WriteString(prompt[cursor:])

	for k, m := range mentions {
		if used[k] || m.body == "" {
			continue
		}
		if b.Len() > 0 && !strings.HasSuffix(b.String(), "\n") {
			b.WriteString("\n")
		}
		b.WriteString(formatBlockQuote(m.body))
	}
	return strings.TrimSpace(b.String())
}

func writeResolvedMention(b *strings.Builder, m mentionedItem, prompt string, start, end int) int {
	body := m.body
	kindLower := strings.ToLower(strings.TrimSpace(m.kind))
	singleLine := !strings.Contains(body, "\n")

	skipTrailingHorizontalSpace := func() int {
		adv := 0
		for end+adv < len(prompt) && (prompt[end+adv] == ' ' || prompt[end+adv] == '\t') {
			adv++
		}
		return adv
	}

	switch {
	case (kindLower == "file" || kindLower == "folder" || kindLower == "directory") && singleLine:
		b.WriteString(body)
		return 0
	case kindLower == "text block" || strings.EqualFold(m.item, "quote"):
		if singleLine {
			if needsLeadingSpace(b.String()) {
				b.WriteByte(' ')
			}
			b.WriteString("“")
			b.WriteString(body)
			b.WriteString("”")
			return 0
		}
		if b.Len() > 0 && !strings.HasSuffix(b.String(), "\n") {
			b.WriteByte('\n')
		}
		b.WriteString(formatBlockQuote(body))
		if end < len(prompt) && prompt[end] != '\n' && prompt[end] != '\r' {
			b.WriteByte('\n')
			return skipTrailingHorizontalSpace()
		}
		return 0
	default:
		if singleLine {
			if strings.EqualFold(body, m.item) {
				b.WriteString(m.item)
			} else {
				b.WriteString(m.item)
				b.WriteString(" (“")
				b.WriteString(body)
				b.WriteString("”)")
			}
			return 0
		}
		if b.Len() > 0 && !strings.HasSuffix(b.String(), "\n") {
			b.WriteByte('\n')
		}
		b.WriteString(m.item)
		b.WriteByte('\n')
		b.WriteString(formatBlockQuote(body))
		if end < len(prompt) && prompt[end] != '\n' && prompt[end] != '\r' {
			b.WriteByte('\n')
			return skipTrailingHorizontalSpace()
		}
		return 0
	}
}

func needsLeadingSpace(prefix string) bool {
	if prefix == "" {
		return false
	}
	last := prefix[len(prefix)-1]
	return last != ' ' && last != '\t' && last != '\n' && last != '\r'
}

func formatBlockQuote(body string) string {
	lines := strings.Split(body, "\n")
	for i, line := range lines {
		lines[i] = "> " + line
	}
	return strings.Join(lines, "\n")
}

func extractSystemMessage(raw string) string {
	if match := systemMessageRe.FindStringSubmatch(raw); match != nil {
		return strings.TrimSpace(match[1])
	}
	return strings.TrimSpace(raw)
}

// normalizeToolInput preserves native tool arguments while adding shared
// SessionInsight contract keys:
//   - run_command: CommandLine -> command (for shared PR/MR creation extraction)
//   - edit_file: Path/Target/Replacement -> file_path/old_string/new_string
//     (for shared model.ExtractEditCalls diff rendering)
func normalizeToolInput(name string, raw map[string]any) map[string]any {
	if len(raw) == 0 {
		return nil
	}
	out := make(map[string]any, len(raw)+3)
	for k, v := range raw {
		out[k] = v
	}
	switch name {
	case "run_command":
		if _, has := out["command"]; !has {
			if cmd, ok := out["CommandLine"].(string); ok && cmd != "" {
				out["command"] = cmd
			}
		}
	case "edit_file":
		if _, has := out["file_path"]; !has {
			if p, ok := out["Path"].(string); ok && p != "" {
				out["file_path"] = p
			}
		}
		if _, has := out["old_string"]; !has {
			if target, ok := out["Target"].(string); ok {
				out["old_string"] = target
			}
		}
		if _, has := out["new_string"]; !has {
			if rep, ok := out["Replacement"].(string); ok {
				out["new_string"] = rep
			}
		}
	}
	return out
}

// parseToolOutput strips Antigravity's leading Created At / Completed At header
// lines (which may appear duplicated) and returns the cleaned body plus exact
// duration in milliseconds when both timestamps parse cleanly (-1 otherwise).
func parseToolOutput(raw string) (string, int64) {
	lines := strings.Split(raw, "\n")
	var created, completed time.Time
	idx := 0
	for idx < len(lines) {
		line := strings.TrimSpace(lines[idx])
		if strings.HasPrefix(line, "Created At:") {
			if t, ok := parseTimestamp(strings.TrimSpace(strings.TrimPrefix(line, "Created At:"))); ok && created.IsZero() {
				created = t
			}
			idx++
			continue
		}
		if strings.HasPrefix(line, "Completed At:") {
			if t, ok := parseTimestamp(strings.TrimSpace(strings.TrimPrefix(line, "Completed At:"))); ok && completed.IsZero() {
				completed = t
			}
			idx++
			continue
		}
		break
	}
	durationMs := int64(-1)
	if !created.IsZero() && !completed.IsZero() && !completed.Before(created) {
		durationMs = completed.Sub(created).Milliseconds()
	}
	return strings.TrimLeft(strings.Join(lines[idx:], "\n"), "\n"), durationMs
}

func parseCommandExitCode(output string) (int, bool) {
	match := cmdExitCodeRe.FindStringSubmatch(output)
	if match == nil {
		return 0, false
	}
	code, err := strconv.Atoi(match[1])
	return code, err == nil
}

func parseTimestamp(raw string) (time.Time, bool) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return time.Time{}, false
	}
	for _, layout := range []string{
		time.RFC3339Nano,
		time.RFC3339,
		"2006-01-02 15:04:05.999999999-07:00",
		"2006-01-02 15:04:05-07:00",
		"2006-01-02 15:04:05.999999999Z07:00",
		"2006-01-02 15:04:05",
	} {
		if t, err := time.Parse(layout, s); err == nil {
			return t.UTC(), true
		}
	}
	return time.Time{}, false
}

func joinText(previous, next string) string {
	if previous == "" {
		return next
	}
	if next == "" {
		return previous
	}
	return previous + "\n" + next
}

func readAnnotationTitle(path string) string {
	data, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	match := annotationTitleRe.FindSubmatch(data)
	if match == nil {
		return ""
	}
	unquoted, err := strconv.Unquote(`"` + string(match[1]) + `"`)
	if err != nil {
		return string(match[1])
	}
	return strings.TrimSpace(unquoted)
}

func firstWorkspacePath(rawJSON string) string {
	s := strings.TrimSpace(rawJSON)
	if s == "" {
		return ""
	}
	var uris []string
	if err := json.Unmarshal([]byte(s), &uris); err != nil {
		return ""
	}
	for _, rawURI := range uris {
		if p := fileURIToPath(rawURI); p != "" {
			return p
		}
	}
	return ""
}

func fileURIToPath(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return ""
	}
	if !strings.HasPrefix(s, "file://") {
		return filepath.Clean(s)
	}
	parsed, err := url.Parse(s)
	if err != nil {
		return ""
	}
	p, err := url.PathUnescape(parsed.Path)
	if err != nil {
		p = parsed.Path
	}
	// On Windows, file:///C:/foo parses to /C:/foo.
	if runtime.GOOS == "windows" && len(p) >= 3 && p[0] == '/' && p[2] == ':' {
		p = p[1:]
	}
	if p == "" {
		return ""
	}
	return filepath.Clean(filepath.FromSlash(p))
}

func loadSummaryMap(root string) map[string]summaryRecord {
	dbPath := filepath.Join(root, "conversation_summaries.db")
	info, err := os.Stat(dbPath)
	if err != nil || info.IsDir() {
		return nil
	}
	dsn := sqliteReadOnlyDSN(dbPath)
	db, err := sql.Open("sqlite3", dsn)
	if err != nil {
		return nil
	}
	defer db.Close()
	db.SetMaxOpenConns(1)

	rows, err := db.Query(`
		SELECT conversation_id, title, preview, step_count, last_modified_time,
		       workspace_uris, status, source, parent_conversation_id, app_data_dir
		FROM conversation_summaries
	`)
	if err != nil {
		return nil
	}
	defer rows.Close()

	out := make(map[string]summaryRecord)
	for rows.Next() {
		var (
			rec        summaryRecord
			rawModTime any
		)
		if err := rows.Scan(
			&rec.ConversationID,
			&rec.Title,
			&rec.Preview,
			&rec.StepCount,
			&rawModTime,
			&rec.WorkspaceURIs,
			&rec.Status,
			&rec.Source,
			&rec.ParentConversationID,
			&rec.AppDataDir,
		); err != nil {
			continue
		}
		rec.LastModifiedTime = parseSQLiteTime(rawModTime)
		if rec.ConversationID != "" {
			out[rec.ConversationID] = rec
		}
	}
	return out
}

func parseSQLiteTime(v any) time.Time {
	switch tv := v.(type) {
	case time.Time:
		return tv.UTC()
	case string:
		if t, ok := parseTimestamp(tv); ok {
			return t
		}
	case []byte:
		if t, ok := parseTimestamp(string(tv)); ok {
			return t
		}
	}
	return time.Time{}
}

func sqliteReadOnlyDSN(path string) string {
	slashed := filepath.ToSlash(path)
	if !strings.HasPrefix(slashed, "/") {
		slashed = "/" + slashed
	}
	u := url.URL{
		Scheme:   "file",
		Path:     slashed,
		RawQuery: "mode=ro&_busy_timeout=2000",
	}
	return u.String()
}
