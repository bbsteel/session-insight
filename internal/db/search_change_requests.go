package db

import (
	"database/sql"
	"fmt"
	"strings"
	"time"

	"github.com/bbsteel/session-insight/internal/model"
)

// ChangeRequestSearchQuery describes one cache-only pull/merge request lookup.
// Any combination of fields may be set; empty fields are ignored. Text matches
// the cached title, NormalizedURL and DisplayNumber match stored aliases.
type ChangeRequestSearchQuery struct {
	Text           string
	NormalizedURL  string
	DisplayNumber  string
	RepositorySlug string
	Limit          int
}

// ChangeRequestSearchHit is one cached change request plus how it matched.
// CacheState reports whether the cached snapshot is current, stale, or absent
// (an offline generic identity that was never fetched).
type ChangeRequestSearchHit struct {
	ChangeKey        string `json:"change_key"`
	Provider         string `json:"provider"`
	Kind             string `json:"kind"`
	DisplayNumber    string `json:"display_number"`
	Title            string `json:"title"`
	LifecycleState   string `json:"lifecycle_state"`
	WebURL           string `json:"web_url"`
	RepositorySlug   string `json:"repository_slug"`
	CacheState       string `json:"cache_state"`
	MatchedOn        string `json:"matched_on"`
	LinkedSessions   int    `json:"linked_sessions"`
	CreationSessions int    `json:"creation_sessions"`
}

const (
	changeRequestMatchURL           = "url"
	changeRequestMatchDisplayNumber = "display_number"
	changeRequestMatchProviderID    = "provider_native"
	changeRequestMatchTitle         = "title"
)

// SearchChangeRequests resolves cached pull/merge requests without network
// access. Results are ordered by match strength (URL, then number/provider id,
// then title) and carry the number of sessions linked to and known to have
// created the change.
func (db *DB) SearchChangeRequests(query ChangeRequestSearchQuery) ([]ChangeRequestSearchHit, error) {
	text := strings.TrimSpace(query.Text)
	normalizedURL := strings.TrimSpace(query.NormalizedURL)
	displayNumber := strings.TrimSpace(query.DisplayNumber)
	repositorySlug := strings.TrimSpace(query.RepositorySlug)
	if text == "" && normalizedURL == "" && displayNumber == "" {
		return nil, nil
	}
	limit := query.Limit
	if limit <= 0 || limit > 100 {
		limit = 10
	}
	now := model.FormatTime(time.Now().UTC())

	candidates, err := db.changeRequestSearchCandidates(text, normalizedURL, displayNumber, now)
	if err != nil {
		return nil, err
	}

	hits := make([]ChangeRequestSearchHit, 0, len(candidates))
	for _, candidate := range candidates {
		hit, ok, err := db.readChangeRequestSearchHit(candidate.changeID)
		if err != nil {
			return nil, err
		}
		if !ok {
			continue
		}
		if repositorySlug != "" && !strings.EqualFold(hit.RepositorySlug, repositorySlug) {
			continue
		}
		hit.MatchedOn = candidate.matchedOn
		linked, err := db.countLinkedSessions(candidate.changeID)
		if err != nil {
			return nil, err
		}
		hit.LinkedSessions = linked
		if hit.WebURL != "" {
			created, err := db.countCreationSessions(hit.WebURL)
			if err != nil {
				return nil, err
			}
			hit.CreationSessions = created
		}
		hits = append(hits, hit)
		if len(hits) == limit {
			break
		}
	}
	return hits, nil
}

type changeRequestSearchCandidate struct {
	changeID  string
	matchedOn string
	rank      int
}

func (db *DB) changeRequestSearchCandidates(text, normalizedURL, displayNumber, now string) ([]changeRequestSearchCandidate, error) {
	best := make(map[string]changeRequestSearchCandidate)
	record := func(changeID, matchedOn string, rank int) {
		if changeID == "" {
			return
		}
		existing, ok := best[changeID]
		if ok && existing.rank <= rank {
			return
		}
		best[changeID] = changeRequestSearchCandidate{changeID: changeID, matchedOn: matchedOn, rank: rank}
	}

	if normalizedURL != "" {
		rows, err := db.conn.Query(`
			SELECT change_id FROM change_request_aliases
			WHERE alias_kind = 'url' AND alias_value = ?
			  AND (expires_at IS NULL OR expires_at > ?)
			ORDER BY change_id`, normalizedURL, now)
		if err != nil {
			return nil, fmt.Errorf("search Change Request URL aliases: %w", err)
		}
		if err := scanChangeIDs(rows, func(changeID string) { record(changeID, changeRequestMatchURL, 0) }); err != nil {
			return nil, err
		}
	}

	if displayNumber != "" {
		rows, err := db.conn.Query(`
			SELECT change_id, alias_kind FROM change_request_aliases
			WHERE alias_kind IN ('display_number', 'provider_native') AND alias_value = ?
			  AND (expires_at IS NULL OR expires_at > ?)
			ORDER BY change_id`, displayNumber, now)
		if err != nil {
			return nil, fmt.Errorf("search Change Request number aliases: %w", err)
		}
		for rows.Next() {
			var changeID, aliasKind string
			if err := rows.Scan(&changeID, &aliasKind); err != nil {
				rows.Close()
				return nil, fmt.Errorf("scan Change Request number alias: %w", err)
			}
			matchedOn := changeRequestMatchDisplayNumber
			if aliasKind == "provider_native" {
				matchedOn = changeRequestMatchProviderID
			}
			record(changeID, matchedOn, 1)
		}
		if err := rows.Err(); err != nil {
			rows.Close()
			return nil, fmt.Errorf("read Change Request number aliases: %w", err)
		}
		rows.Close()
	}

	if text != "" {
		rows, err := db.conn.Query(`
			SELECT snapshot.change_id FROM change_request_snapshots snapshot
			JOIN change_request_cache_heads head
			  ON head.change_id = snapshot.change_id AND head.snapshot_id = snapshot.snapshot_id
			WHERE snapshot.title LIKE ? ESCAPE '\'
			ORDER BY snapshot.change_id`, "%"+escapeLikePattern(text)+"%")
		if err != nil {
			return nil, fmt.Errorf("search Change Request titles: %w", err)
		}
		if err := scanChangeIDs(rows, func(changeID string) { record(changeID, changeRequestMatchTitle, 2) }); err != nil {
			return nil, err
		}
	}

	ordered := make([]changeRequestSearchCandidate, 0, len(best))
	for _, candidate := range best {
		ordered = append(ordered, candidate)
	}
	// Deterministic order: strongest match first, then change key.
	for i := 1; i < len(ordered); i++ {
		for j := i; j > 0; j-- {
			left, right := ordered[j-1], ordered[j]
			if left.rank < right.rank || (left.rank == right.rank && left.changeID <= right.changeID) {
				break
			}
			ordered[j-1], ordered[j] = ordered[j], ordered[j-1]
		}
	}
	return ordered, nil
}

func scanChangeIDs(rows *sql.Rows, visit func(string)) error {
	defer rows.Close()
	for rows.Next() {
		var changeID string
		if err := rows.Scan(&changeID); err != nil {
			return fmt.Errorf("scan Change Request candidate: %w", err)
		}
		visit(changeID)
	}
	if err := rows.Err(); err != nil {
		return fmt.Errorf("read Change Request candidates: %w", err)
	}
	return nil
}

// readChangeRequestSearchHit reads display fields for one change key from the
// cached current snapshot, falling back to the identity and URL alias when no
// snapshot was ever fetched.
func (db *DB) readChangeRequestSearchHit(changeKey string) (ChangeRequestSearchHit, bool, error) {
	var (
		provider                                                       string
		repositorySlug                                                 sql.NullString
		kind, displayNumber, title, lifecycleState, webURL, cacheState sql.NullString
	)
	err := db.conn.QueryRow(`
		SELECT identity.provider, repository.slug,
		       snapshot.kind, snapshot.display_number, snapshot.title,
		       snapshot.lifecycle_state, snapshot.web_url, head.state
		FROM change_request_identities identity
		LEFT JOIN hosted_repositories repository
		  ON repository.repository_id = identity.target_repository_id
		LEFT JOIN change_request_cache_heads head ON head.change_id = identity.change_id
		LEFT JOIN change_request_snapshots snapshot
		  ON snapshot.change_id = identity.change_id AND snapshot.snapshot_id = head.snapshot_id
		WHERE identity.change_id = ?`, changeKey,
	).Scan(&provider, &repositorySlug, &kind, &displayNumber, &title, &lifecycleState, &webURL, &cacheState)
	if err == sql.ErrNoRows {
		return ChangeRequestSearchHit{}, false, nil
	}
	if err != nil {
		return ChangeRequestSearchHit{}, false, fmt.Errorf("read Change Request search hit: %w", err)
	}

	hit := ChangeRequestSearchHit{ChangeKey: changeKey, Provider: provider}
	if repositorySlug.Valid {
		hit.RepositorySlug = repositorySlug.String
	}
	if kind.Valid {
		hit.Kind = kind.String
	}
	if displayNumber.Valid {
		hit.DisplayNumber = displayNumber.String
	}
	if title.Valid {
		hit.Title = title.String
	}
	if lifecycleState.Valid {
		hit.LifecycleState = lifecycleState.String
	}
	if webURL.Valid {
		hit.WebURL = webURL.String
	}
	if cacheState.Valid {
		hit.CacheState = cacheState.String
	} else {
		hit.CacheState = "offline"
	}
	if hit.WebURL == "" {
		var alias string
		err := db.conn.QueryRow(`
			SELECT alias_value FROM change_request_aliases
			WHERE change_id = ? AND alias_kind = 'url'
			  AND (expires_at IS NULL OR expires_at > ?)
			ORDER BY alias_value LIMIT 1`, changeKey, model.FormatTime(time.Now().UTC()),
		).Scan(&alias)
		if err != nil && err != sql.ErrNoRows {
			return ChangeRequestSearchHit{}, false, fmt.Errorf("read Change Request URL alias: %w", err)
		}
		if err == nil {
			hit.WebURL = alias
		}
	}
	return hit, true, nil
}

func (db *DB) countLinkedSessions(changeKey string) (int, error) {
	var count int
	if err := db.conn.QueryRow(`
		SELECT COUNT(DISTINCT root_agent_type || char(0) || root_session_id)
		FROM session_change_requests WHERE change_id = ?`, changeKey,
	).Scan(&count); err != nil {
		return 0, fmt.Errorf("count linked Change Request sessions: %w", err)
	}
	return count, nil
}

func (db *DB) countCreationSessions(normalizedURL string) (int, error) {
	var count int
	if err := db.conn.QueryRow(`
		SELECT COUNT(DISTINCT agent_type || char(0) || session_id)
		FROM session_change_request_creation_evidence WHERE normalized_url = ?`, normalizedURL,
	).Scan(&count); err != nil {
		return 0, fmt.Errorf("count Change Request creation sessions: %w", err)
	}
	return count, nil
}
