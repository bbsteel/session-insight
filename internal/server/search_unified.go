package server

import (
	"encoding/json"
	"log"
	"net/http"
	"regexp"
	"sort"
	"strings"

	"github.com/bbsteel/session-insight/internal/changehost"
	"github.com/bbsteel/session-insight/internal/db"
)

// Unified search result caps. Each group is ranked independently, so one
// noisy group can never crowd out the others.
const (
	unifiedSessionLimit = 20
	unifiedFileLimit    = 20
	unifiedChangeLimit  = 10
)

// Unified search scopes. "all" runs every applicable source for one query.
const (
	unifiedScopeAll    = "all"
	unifiedScopeText   = "text"
	unifiedScopeFile   = "file"
	unifiedScopeChange = "change"
)

// unifiedSearchResponse is the grouped payload behind the single search box.
// Sessions come from transcript/metadata search, Files from recorded Git
// evidence and cached change-request manifests, Changes from the local
// pull/merge request cache. Every group is cache-only: no source here performs
// network access.
type unifiedSearchResponse struct {
	Query  string   `json:"query"`
	Scopes []string `json:"scopes"`
	// ReferenceQuery reports whether the query carries a pull/merge request
	// reference (URL, number, or owner/repo#number), so the UI can lead with
	// the change-request group instead of path evidence.
	ReferenceQuery bool `json:"reference_query"`
	// ChangeReference is the query text when it is a hosted pull/merge request
	// URL and "" otherwise. The UI offers an explicit "look this up" action
	// when no cached change matched, which is the only path that may contact a
	// code host. Bare numbers and owner/repo#number references are cache-only:
	// the lookup dialog resolves URLs, so it cannot be offered for them.
	ChangeReference string                      `json:"change_reference"`
	Sessions        []sessionSearchResult       `json:"sessions"`
	Files           []db.ChangedFileSearchHit   `json:"files"`
	ToolPaths       []db.ToolPathSearchHit      `json:"tool_paths"`
	Changes         []db.ChangeRequestSearchHit `json:"changes"`
}

var (
	// owner/repo#123 — a repository-scoped change number.
	changeSlugNumberPattern = regexp.MustCompile(`^([^\s#]+)#(\d{1,9})$`)
	// #123, !123 (GitLab), or a bare number.
	changeBareNumberPattern = regexp.MustCompile(`^[#!]?(\d{1,9})$`)
)

// unifiedSearchIntent is the classified query: which sources to run and the
// normalized change-request reference fields recovered from the raw text.
type unifiedSearchIntent struct {
	// Needle is the query with any explicit scope prefix removed.
	Needle         string
	Scopes         []string
	NormalizedURL  string
	DisplayNumber  string
	RepositorySlug string
}

// resolvableChangeReference reports whether the query is a hosted URL the
// lookup dialog can resolve. Number-only references stay cache-only.
func (intent unifiedSearchIntent) resolvableChangeReference() bool {
	return strings.Contains(intent.Needle, "://")
}

// carriesChangeReference reports whether the query addresses a pull/merge
// request by reference rather than by free text.
func (intent unifiedSearchIntent) carriesChangeReference() bool {
	return intent.NormalizedURL != "" || intent.DisplayNumber != "" || intent.RepositorySlug != ""
}

func (intent unifiedSearchIntent) includes(scope string) bool {
	for _, candidate := range intent.Scopes {
		if candidate == scope {
			return true
		}
	}
	return false
}

// classifyUnifiedQuery decides which sources a query addresses. Every source
// runs for an unscoped query — one box covers transcripts, changed paths, and
// cached pull/merge requests — while an explicit scope (query param or
// `text:` / `file:` / `pr:` prefix) narrows it to a single source. Reference
// fields (URL, number, repository slug) are recovered from the query text so
// alias lookups stay exact even inside a free-text query.
func classifyUnifiedQuery(raw, scope string, registry *changehost.Registry) unifiedSearchIntent {
	needle := strings.TrimSpace(raw)
	intent := unifiedSearchIntent{Needle: needle}

	explicit := strings.TrimSpace(scope)
	if prefix, rest, ok := splitScopePrefix(needle); ok {
		explicit = prefix
		needle = strings.TrimSpace(rest)
		intent.Needle = needle
	}

	switch explicit {
	case unifiedScopeText, unifiedScopeFile:
		intent.Scopes = []string{explicit}
		return intent
	case unifiedScopeChange:
		intent.Scopes = []string{explicit}
		applyChangeReference(&intent, registry)
		return intent
	default:
		// Empty and unknown scope values run every source rather than
		// silently returning an empty result.
		intent.Scopes = []string{unifiedScopeText, unifiedScopeFile, unifiedScopeChange}
		applyChangeReference(&intent, registry)
		return intent
	}
}

// splitScopePrefix recognizes the optional `text:`, `file:`, `pr:`, `mr:`, and
// `change:` prefixes that let a user force one source.
func splitScopePrefix(query string) (scope, rest string, ok bool) {
	for _, prefix := range []struct{ token, scope string }{
		{"text:", unifiedScopeText},
		{"file:", unifiedScopeFile},
		{"pr:", unifiedScopeChange},
		{"mr:", unifiedScopeChange},
		{"change:", unifiedScopeChange},
	} {
		if len(query) > len(prefix.token) && strings.EqualFold(query[:len(prefix.token)], prefix.token) {
			return prefix.scope, query[len(prefix.token):], true
		}
	}
	return "", query, false
}

// applyChangeReference recovers change-request reference fields from a query.
// It reports nothing: a query that carries no reference simply matches change
// requests by cached title instead.
func applyChangeReference(intent *unifiedSearchIntent, registry *changehost.Registry) {
	needle := intent.Needle
	if needle == "" {
		return
	}
	if strings.Contains(needle, "://") {
		if registry != nil {
			if reference, err := registry.ResolveReference(needle); err == nil {
				intent.NormalizedURL = reference.NormalizedURL
				intent.DisplayNumber = reference.DisplayNumber
				intent.RepositorySlug = reference.TargetRepositorySlug
				return
			}
		}
		// An unrecognized hosted URL still addresses a change request; fall
		// back to the trailing path number when it looks like one.
		intent.DisplayNumber = trailingPathNumber(needle)
		return
	}
	if match := changeSlugNumberPattern.FindStringSubmatch(needle); match != nil {
		intent.RepositorySlug = match[1]
		intent.DisplayNumber = match[2]
		return
	}
	if match := changeBareNumberPattern.FindStringSubmatch(needle); match != nil {
		intent.DisplayNumber = match[1]
	}
}

// trailingPathNumber returns the final path segment when it is a bare positive
// number, e.g. .../pull/42 or .../merge_requests/17.
func trailingPathNumber(raw string) string {
	trimmed := strings.TrimSuffix(strings.TrimSpace(raw), "/")
	index := strings.LastIndex(trimmed, "/")
	if index < 0 {
		return ""
	}
	candidate := trimmed[index+1:]
	if match := changeBareNumberPattern.FindStringSubmatch(candidate); match != nil {
		return match[1]
	}
	return ""
}

func (s *Server) handleUnifiedSearch(w http.ResponseWriter, r *http.Request) {
	query := strings.TrimSpace(r.URL.Query().Get("q"))
	response := unifiedSearchResponse{
		Query:     query,
		Scopes:    []string{},
		Sessions:  []sessionSearchResult{},
		Files:     []db.ChangedFileSearchHit{},
		ToolPaths: []db.ToolPathSearchHit{},
		Changes:   []db.ChangeRequestSearchHit{},
	}
	if query == "" || s.DB == nil {
		writeUnifiedSearch(w, response)
		return
	}

	intent := classifyUnifiedQuery(query, r.URL.Query().Get("scope"), s.changeRegistry)
	response.Scopes = intent.Scopes
	response.ReferenceQuery = intent.carriesChangeReference()
	if intent.resolvableChangeReference() {
		response.ChangeReference = intent.Needle
	}

	if intent.includes(unifiedScopeText) {
		sessions, err := s.searchSessions(intent.Needle, unifiedSessionLimit)
		if err != nil {
			log.Printf("unified search: sessions: %v", err)
		} else if sessions != nil {
			// FTS5 bm25 over trigram phrase hits carries no usable ordering
			// for this box, so unified search sorts by recency instead. The
			// plain /api/search endpoint keeps its relevance order.
			response.Sessions = sortSessionsByRecency(sessions)
		}
	}
	if intent.includes(unifiedScopeFile) {
		files, err := s.DB.SearchChangedFiles(intent.Needle, unifiedFileLimit)
		if err != nil {
			log.Printf("unified search: files: %v", err)
		} else if files != nil {
			response.Files = files
		}
	}
	if intent.includes(unifiedScopeFile) {
		// Tool-call paths are the only change record for sessions whose Git
		// baseline was never captured, so they run alongside Git evidence.
		toolPaths, err := s.DB.SearchToolPaths(intent.Needle, unifiedFileLimit)
		if err != nil {
			log.Printf("unified search: tool paths: %v", err)
		} else if toolPaths != nil {
			response.ToolPaths = toolPaths
		}
	}
	if intent.includes(unifiedScopeChange) {
		changes, err := s.DB.SearchChangeRequests(db.ChangeRequestSearchQuery{
			Text:           intent.Needle,
			NormalizedURL:  intent.NormalizedURL,
			DisplayNumber:  intent.DisplayNumber,
			RepositorySlug: intent.RepositorySlug,
			Limit:          unifiedChangeLimit,
		})
		if err != nil {
			log.Printf("unified search: changes: %v", err)
		} else if changes != nil {
			response.Changes = changes
		}
	}
	writeUnifiedSearch(w, response)
}

func writeUnifiedSearch(w http.ResponseWriter, response unifiedSearchResponse) {
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(response)
}

// sortSessionsByRecency orders session hits newest first while keeping
// session-metadata hits (identifier and name lookups) ahead of transcript
// mentions. The sort is stable, so equal timestamps keep search order.
func sortSessionsByRecency(sessions []sessionSearchResult) []sessionSearchResult {
	sorted := make([]sessionSearchResult, len(sessions))
	copy(sorted, sessions)
	sort.SliceStable(sorted, func(i, j int) bool {
		left, right := sorted[i], sorted[j]
		leftMetadata := left.MatchKind == db.SearchHitMetadata
		rightMetadata := right.MatchKind == db.SearchHitMetadata
		if leftMetadata != rightMetadata {
			return leftMetadata
		}
		if left.UpdatedAt != right.UpdatedAt {
			return left.UpdatedAt > right.UpdatedAt
		}
		return false
	})
	return sorted
}
