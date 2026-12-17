package db

import (
	"database/sql"
	"fmt"
	"path"
	"strings"
)

// sqlExecutor is the subset shared by *sql.DB and *sql.Tx.
type sqlExecutor interface {
	Exec(query string, args ...any) (sql.Result, error)
}

// SessionToolPath is one indexed tool-call path row: a path a session's tool
// calls declared they wrote, created, deleted, or renamed.
type SessionToolPath struct {
	Path         string
	PreviousPath string
	Operation    string
	ToolName     string
	ToolCallID   string
	TurnIndex    int
}

// ToolPathSessionMatch is one session whose tool calls changed a searched path.
// Operations and Tools are distinct values across that session's matching rows.
type ToolPathSessionMatch struct {
	AgentType    string   `json:"agent_type"`
	SessionID    string   `json:"session_id"`
	SessionName  string   `json:"session_name"`
	Project      string   `json:"project"`
	UpdatedAt    string   `json:"updated_at"`
	Operations   []string `json:"operations"`
	Tools        []string `json:"tools"`
	PreviousPath string   `json:"previous_path,omitempty"`
}

// ToolPathSearchHit groups every session whose tool calls changed one path.
type ToolPathSearchHit struct {
	Path      string                 `json:"path"`
	MatchKind string                 `json:"match_kind"`
	Sessions  []ToolPathSessionMatch `json:"sessions"`
}

// maxToolPathRows bounds the grouped scan for one query.
const maxToolPathRows = 2000

// SearchToolPaths resolves a path, basename, or fragment to the sessions whose
// tool calls declared a change to it. It reads the indexed tool-path table
// only: no transcript scan, no filesystem, no code host.
//
// Matching is SQLite LIKE semantics (ASCII case-insensitive) and covers the
// previous path of a rename.
func (db *DB) SearchToolPaths(needle string, limit int) ([]ToolPathSearchHit, error) {
	needle = strings.TrimSpace(needle)
	if needle == "" {
		return nil, nil
	}
	if limit <= 0 || limit > 100 {
		limit = 20
	}
	rowLimit := limit * 40
	if rowLimit > maxToolPathRows {
		rowLimit = maxToolPathRows
	}

	escaped := escapeLikePattern(needle)
	basenamePattern := "%/" + escaped
	substringPattern := "%" + escaped + "%"
	lowerBasename := strings.ToLower(needle)

	rows, err := db.conn.Query(`
		SELECT tool_path.path, tool_path.previous_path, tool_path.operation, tool_path.tool_name,
		       session.agent_type, session.id, COALESCE(session.name, ''),
		       COALESCE(session.project, ''), COALESCE(session.updated_at, ''),
		       CASE
		           WHEN tool_path.path = ? THEN 0
		           WHEN tool_path.basename = ? THEN 1
		           WHEN tool_path.path LIKE ? ESCAPE '\' THEN 2
		           ELSE 3
		       END AS match_rank
		FROM session_tool_paths tool_path
		JOIN sessions session
		  ON session.agent_type = tool_path.agent_type AND session.id = tool_path.session_id
		WHERE tool_path.path = ?
		   OR tool_path.basename = ?
		   OR tool_path.path LIKE ? ESCAPE '\'
		   OR tool_path.path LIKE ? ESCAPE '\'
		   OR tool_path.previous_path LIKE ? ESCAPE '\'
		ORDER BY match_rank, tool_path.path, session.agent_type, session.id
		LIMIT ?`,
		needle, lowerBasename, basenamePattern,
		needle, lowerBasename, basenamePattern, substringPattern, substringPattern,
		rowLimit,
	)
	if err != nil {
		return nil, fmt.Errorf("search tool paths: %w", err)
	}
	defer rows.Close()

	hits := make([]ToolPathSearchHit, 0)
	indexByPath := make(map[string]int)
	sessionIndex := make(map[string]int)
	for rows.Next() {
		var (
			toolPath, previousPath, operation, toolName string
			agentType, sessionID, sessionName           string
			project, updatedAt                          string
			matchRank                                   int
		)
		if err := rows.Scan(
			&toolPath, &previousPath, &operation, &toolName,
			&agentType, &sessionID, &sessionName, &project, &updatedAt,
			&matchRank,
		); err != nil {
			return nil, fmt.Errorf("scan tool path hit: %w", err)
		}
		hitIndex, ok := indexByPath[toolPath]
		if !ok {
			hits = append(hits, ToolPathSearchHit{Path: toolPath, MatchKind: toolPathMatchKind(matchRank)})
			hitIndex = len(hits) - 1
			indexByPath[toolPath] = hitIndex
		}
		sessionKey := toolPath + "\x00" + agentType + "\x00" + sessionID
		matchIndex, ok := sessionIndex[sessionKey]
		if !ok {
			hits[hitIndex].Sessions = append(hits[hitIndex].Sessions, ToolPathSessionMatch{
				AgentType:   agentType,
				SessionID:   sessionID,
				SessionName: sessionName,
				Project:     project,
				UpdatedAt:   updatedAt,
				Operations:  []string{},
				Tools:       []string{},
			})
			matchIndex = len(hits[hitIndex].Sessions) - 1
			sessionIndex[sessionKey] = matchIndex
		}
		match := &hits[hitIndex].Sessions[matchIndex]
		match.Operations = appendDistinct(match.Operations, operation)
		if toolName != "" {
			match.Tools = appendDistinct(match.Tools, toolName)
		}
		if previousPath != "" && !pathMatchesNeedle(toolPath, needle) {
			match.PreviousPath = previousPath
		}
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("read tool path hits: %w", err)
	}

	ranked := make([]ToolPathSearchHit, 0, len(hits))
	for _, rank := range []string{changedFileMatchPath, changedFileMatchBasename, changedFileMatchSubstring} {
		for _, hit := range hits {
			if hit.MatchKind == rank {
				ranked = append(ranked, hit)
			}
		}
	}
	if len(ranked) > limit {
		ranked = ranked[:limit]
	}
	return ranked, nil
}

func toolPathMatchKind(rank int) string {
	switch rank {
	case 0:
		return changedFileMatchPath
	case 1:
		return changedFileMatchBasename
	default:
		return changedFileMatchSubstring
	}
}

func appendDistinct(values []string, value string) []string {
	for _, existing := range values {
		if existing == value {
			return values
		}
	}
	return append(values, value)
}

// toolPathBasename returns the lowercased final segment of a path, accepting
// both separators so Windows-style tool input still matches.
func toolPathBasename(value string) string {
	normalized := strings.ReplaceAll(value, `\`, "/")
	base := path.Base(normalized)
	if base == "." || base == "/" {
		return ""
	}
	return strings.ToLower(base)
}

// replaceSessionToolPathsTx rewrites one session's tool-path rows.
func replaceSessionToolPathsTx(tx sqlExecutor, agentType, sessionID string, rows []SessionToolPath) error {
	if _, err := tx.Exec(
		`DELETE FROM session_tool_paths WHERE agent_type = ? AND session_id = ?`,
		agentType, sessionID,
	); err != nil {
		return fmt.Errorf("clear session tool paths: %w", err)
	}
	for ordinal, row := range rows {
		if _, err := tx.Exec(`
			INSERT INTO session_tool_paths(
				agent_type, session_id, ordinal, path, basename, previous_path,
				operation, tool_name, tool_call_id, turn_index
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			agentType, sessionID, ordinal, row.Path, toolPathBasename(row.Path), row.PreviousPath,
			row.Operation, row.ToolName, row.ToolCallID, row.TurnIndex,
		); err != nil {
			return fmt.Errorf("insert session tool path %q: %w", row.Path, err)
		}
	}
	return nil
}
