package agy

import (
	"os"
	"path/filepath"
	"strings"

	"github.com/bbsteel/session-insight/internal/presentation"
	"github.com/bbsteel/session-insight/internal/reader/capability"
)

const (
	agentType   = "agy"
	displayName = "Antigravity"
)

// Capabilities returns the static Agent capability declaration for Antigravity
// (Antigravity Desktop / IDE / agy CLI).
//
// Evidence (implementation + tests; not product guesswork):
//   - discovery/replay: multi-root scan of ~/.gemini/{antigravity,antigravity-cli,antigravity-ide}
//     and JSONL replay of brain/<id>/.system_generated/logs/transcript_full.jsonl
//     (falling back to transcript.jsonl).
//   - realtime: WatchRoots + stat-level LiveRevision on the session transcript.
//   - tokens: PLANNER_RESPONSE records disjoint input_tokens, cache_read_tokens,
//     output_tokens and model -> exclusive SessionBilling + ByModel.
//   - tool_results: PLANNER_RESPONSE.tool_calls paired FIFO with subsequent
//     GENERIC steps via ParentEventID/ToolCallID, including run_command exit codes.
//   - diff: native edit_file (Path/Target/Replacement) normalized onto the shared
//     ExtractEditCalls contract.
//   - subtasks: unsupported — Antigravity persists subagent conversations, but
//     child-to-parent transcript fixtures have not yet been verified.
//   - resume: exact — CLI-owned sessions (~/.gemini/antigravity-cli) populate
//     ResumeID for `agy --conversation {id}` (with `--model` and unsafe flag
//     `--dangerously-skip-permissions`). Desktop/IDE sessions live in separate
//     appDataDirs not loaded by `agy`, so they omit ResumeID and resolve as
//     missing (resume_id_missing) at the session level.
//   - delete: unsupported — deletion must reconcile conversation_summaries.db,
//     FTS5 rows, cross-surface summary entries, and active desktop/daemon locks.
//   - terminate: unsupported — presence/<id>.lock carries no PID and the desktop
//     app shares processes across conversations.
func Capabilities() capability.AgentCapabilities {
	return capability.AgentCapabilities{
		AgentType:       agentType,
		DisplayName:     displayName,
		AdapterRevision: 1,
		ResumeCommand: &capability.ResumeCommandDeclaration{
			Executable:   "agy",
			StandardArgs: []string{"--conversation", "{id}"},
			UnsafeArgs:   []string{"--dangerously-skip-permissions", "--conversation", "{id}"},
			ModelFlag:    "--model",
		},
		Capabilities: map[capability.CapabilityID]capability.CapabilityDeclaration{
			capability.CapabilityDiscovery:   capability.Exact(),
			capability.CapabilityReplay:      capability.Exact(),
			capability.CapabilityRealtime:    capability.Exact(),
			capability.CapabilityTokens:      capability.Exact(),
			capability.CapabilityToolResults: capability.Exact(),
			capability.CapabilityDiff:        capability.Exact(),
			capability.CapabilitySubtasks:    capability.Unsupported("adapter_not_implemented"),
			capability.CapabilityResume:      capability.Exact(),
			capability.CapabilityDelete:      capability.Unsupported("adapter_not_implemented"),
			capability.CapabilityTerminate:   capability.Unsupported("exact_pid_unavailable"),
		},
	}
}

func Presentation() presentation.Declaration                  { return presentation.NativeNeutralDeclaration(agentType) }
func PresentationMigrationState() presentation.MigrationState { return "" }

var defaultAppDataDirNames = []string{
	"antigravity",
	"antigravity-cli",
	"antigravity-ide",
}

// ResolveAppDataDirs resolves Antigravity appDataDir roots.
//
// Precedence:
//  1. AGY_DATA_DIRS (OS path-list separated directories, e.g. a:b on Unix or a;b on Windows)
//  2. AGY_HOME (single appDataDir override)
//  3. Default ~/.gemini/{antigravity,antigravity-cli,antigravity-ide}
//
// Only existing directories are returned, preserving deterministic order and
// deduplicating cleaned paths.
func ResolveAppDataDirs() ([]string, bool) {
	if raw := strings.TrimSpace(os.Getenv("AGY_DATA_DIRS")); raw != "" {
		roots := filterExistingDirs(filepath.SplitList(raw))
		return roots, len(roots) > 0
	}
	if raw := strings.TrimSpace(os.Getenv("AGY_HOME")); raw != "" {
		roots := filterExistingDirs([]string{raw})
		return roots, len(roots) > 0
	}
	home, err := os.UserHomeDir()
	if err != nil || strings.TrimSpace(home) == "" {
		return nil, false
	}
	candidates := make([]string, 0, len(defaultAppDataDirNames))
	for _, name := range defaultAppDataDirNames {
		candidates = append(candidates, filepath.Join(home, ".gemini", name))
	}
	roots := filterExistingDirs(candidates)
	return roots, len(roots) > 0
}

func filterExistingDirs(candidates []string) []string {
	seen := make(map[string]bool, len(candidates))
	var out []string
	for _, c := range candidates {
		expanded := expandHomePath(strings.TrimSpace(c))
		if expanded == "" {
			continue
		}
		cleaned := filepath.Clean(expanded)
		if seen[cleaned] {
			continue
		}
		info, err := os.Stat(cleaned)
		if err != nil || !info.IsDir() {
			continue
		}
		seen[cleaned] = true
		out = append(out, cleaned)
	}
	return out
}

func expandHomePath(p string) string {
	if p == "" {
		return ""
	}
	if p == "~" || strings.HasPrefix(p, "~/") || strings.HasPrefix(p, `~\`) {
		home, err := os.UserHomeDir()
		if err != nil || home == "" {
			return ""
		}
		return filepath.Join(home, strings.TrimLeft(p[1:], `/\`))
	}
	return p
}
