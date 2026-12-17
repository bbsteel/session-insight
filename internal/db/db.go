package db

import (
	"context"
	"database/sql"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"strings"
	"sync"

	_ "github.com/mattn/go-sqlite3"
)

const currentSchemaVersion = 47

type DB struct {
	conn *sql.DB
}

// dbOpenLocks serializes Open calls for the same database path. Multiple
// goroutines opening the same SQLite file during migrations (DDL) can race and
// produce "database is locked"; the mutex lets one caller finish migrations and
// the others proceed against an already-initialized schema.
var dbOpenLocks sync.Map // map[string]*sync.Mutex

func openMutex(dbPath string) *sync.Mutex {
	mu, _ := dbOpenLocks.LoadOrStore(dbPath, &sync.Mutex{})
	return mu.(*sync.Mutex)
}

func Open(dataDir string) (*DB, error) {
	if err := os.MkdirAll(dataDir, 0755); err != nil {
		return nil, err
	}

	dbPath := filepath.Join(dataDir, "index.db")

	mu := openMutex(dbPath)
	mu.Lock()
	defer mu.Unlock()

	conn, err := sql.Open("sqlite3", dbPath+"?_journal_mode=WAL&_foreign_keys=on&_busy_timeout=5000")
	if err != nil {
		return nil, err
	}

	if err := migrate(conn); err != nil {
		conn.Close()
		return nil, err
	}

	log.Printf("SQLite database opened at %s", dbPath)
	return &DB{conn: conn}, nil
}

func (db *DB) Close() error {
	return db.conn.Close()
}

func (db *DB) Conn() *sql.DB {
	return db.conn
}

// RebuildFTS 重建 FTS5 内容索引，用于 tokenizer/schema 变更后强制同步。
func (db *DB) RebuildFTS() error {
	_, err := db.conn.Exec(`INSERT INTO turn_texts_fts(turn_texts_fts) VALUES ('rebuild')`)
	return err
}

// Maintain compacts the database after callers have stopped every application
// process using it. It checkpoints WAL state, merges FTS segments, then runs
// VACUUM; callers must not invoke it on the normal request path.
func (db *DB) Maintain() error {
	if _, err := db.conn.Exec(`PRAGMA wal_checkpoint(TRUNCATE)`); err != nil {
		return fmt.Errorf("checkpoint WAL: %w", err)
	}
	if _, err := db.conn.Exec(`INSERT INTO turn_texts_fts(turn_texts_fts) VALUES ('optimize')`); err != nil {
		return fmt.Errorf("optimize FTS: %w", err)
	}
	if _, err := db.conn.Exec(`VACUUM`); err != nil {
		return fmt.Errorf("vacuum database: %w", err)
	}
	return nil
}

func migrate(conn *sql.DB) error {
	query := `
	CREATE TABLE IF NOT EXISTS sessions (
		id TEXT PRIMARY KEY,
		agent_type TEXT NOT NULL DEFAULT 'copilot',
		cwd TEXT NOT NULL DEFAULT '',
		repository TEXT NOT NULL DEFAULT '',
			branch TEXT NOT NULL DEFAULT '',
			name TEXT NOT NULL DEFAULT '',
			model_name TEXT NOT NULL DEFAULT '',
			model_provider TEXT NOT NULL DEFAULT '',
			turn_count INTEGER NOT NULL DEFAULT 0,
		message_count INTEGER NOT NULL DEFAULT 0,
		created_at TEXT NOT NULL DEFAULT (datetime('now')),
		updated_at TEXT NOT NULL DEFAULT (datetime('now'))
	);

	CREATE INDEX IF NOT EXISTS idx_sessions_agent ON sessions(agent_type);
	CREATE INDEX IF NOT EXISTS idx_sessions_created ON sessions(created_at DESC);

	-- Schema version tracking（简单应用记录，非完整迁移框架）
	-- 当前行为：记录最近一次 schema 版本；不判断、不拒绝、不事务化回滚。
	CREATE TABLE IF NOT EXISTS schema_migrations (
	    version    INTEGER PRIMARY KEY,
	    applied_at TEXT NOT NULL DEFAULT (datetime('now'))
	);

	-- Turn 内容表（含 role='meta' 用于会话名称搜索）
	CREATE TABLE IF NOT EXISTS turn_texts (
	    id         INTEGER PRIMARY KEY AUTOINCREMENT,
	    agent_type TEXT    NOT NULL,
	    session_id TEXT    NOT NULL,
	    turn_index INTEGER NOT NULL,
	    role       TEXT    NOT NULL,   -- 'meta' | 'user' | 'assistant' | 'skill' | 'tool' | 'error'
	    content    TEXT    NOT NULL,
	    UNIQUE(agent_type, session_id, turn_index, role)
	);
	CREATE INDEX IF NOT EXISTS idx_turn_texts_agent_session
	    ON turn_texts(agent_type, session_id);

	-- FTS5 虚拟表（trigram tokenizer，与 LIKE 子串语义一致，中文友好）
	CREATE VIRTUAL TABLE IF NOT EXISTS turn_texts_fts
	    USING fts5(
	        content,
	        content="turn_texts",
	        content_rowid="id",
	        tokenize="trigram"
	    );

	-- 同步触发器
	CREATE TRIGGER IF NOT EXISTS turn_texts_ai
	    AFTER INSERT ON turn_texts BEGIN
	        INSERT INTO turn_texts_fts(rowid, content)
	            VALUES (new.id, new.content);
	    END;

	CREATE TRIGGER IF NOT EXISTS turn_texts_au
	    AFTER UPDATE ON turn_texts BEGIN
	        INSERT INTO turn_texts_fts(turn_texts_fts, rowid, content)
	            VALUES ('delete', old.id, old.content);
	        INSERT INTO turn_texts_fts(rowid, content)
	            VALUES (new.id, new.content);
	    END;

	CREATE TRIGGER IF NOT EXISTS turn_texts_ad
	    AFTER DELETE ON turn_texts BEGIN
	        INSERT INTO turn_texts_fts(turn_texts_fts, rowid, content)
	            VALUES ('delete', old.id, old.content);
	    END;

	-- Watermark：记录已索引会话的 revision（UpdatedAt.UnixNano）
	CREATE TABLE IF NOT EXISTS index_watermarks (
	    agent_type  TEXT    NOT NULL,
	    session_id  TEXT    NOT NULL,
	    revision    INTEGER NOT NULL DEFAULT 0,
	    indexed_at  TEXT    NOT NULL DEFAULT (datetime('now')),
	    PRIMARY KEY (agent_type, session_id)
	);

	-- MiniMap 位点缓存 header（每个 agent_type+session+revision+cols 一条）
	CREATE TABLE IF NOT EXISTS session_position_caches (
	    agent_type   TEXT    NOT NULL,
	    session_id   TEXT    NOT NULL,
	    revision     INTEGER NOT NULL,
	    cols         INTEGER NOT NULL,
	    total_lines  INTEGER NOT NULL,
	    generated_at TEXT    NOT NULL DEFAULT (datetime('now')),
	    PRIMARY KEY (agent_type, session_id, revision, cols)
	);

	-- MiniMap 关键位点（通过 FK 级联依赖 header）
	CREATE TABLE IF NOT EXISTS session_positions (
	    agent_type   TEXT    NOT NULL,
	    session_id   TEXT    NOT NULL,
	    revision     INTEGER NOT NULL,
	    cols         INTEGER NOT NULL,
	    position_key TEXT    NOT NULL,
	    kind         TEXT    NOT NULL CHECK (kind IN ('turn', 'user', 'assistant', 'compaction', 'error', 'edit', 'fold', 'trunc', 'tool', 'outline')),
	    turn_index   INTEGER NOT NULL,
	    line_start   INTEGER NOT NULL,
	    line_end     INTEGER,
	    label        TEXT    NOT NULL DEFAULT '',
	    severity     TEXT    NOT NULL DEFAULT '',
	    payload_json TEXT    NOT NULL DEFAULT '{}',
	    PRIMARY KEY (agent_type, session_id, revision, cols, position_key),
	    FOREIGN KEY (agent_type, session_id, revision, cols)
	        REFERENCES session_position_caches(agent_type, session_id, revision, cols)
	        ON DELETE CASCADE
	);

	CREATE INDEX IF NOT EXISTS idx_session_positions_lookup
	    ON session_positions(agent_type, session_id, revision, cols, line_start);

	CREATE TABLE IF NOT EXISTS bookmarked_sessions (
	    agent_type TEXT NOT NULL,
		    session_id TEXT NOT NULL,
		    note TEXT NOT NULL DEFAULT '',
		    model_provider TEXT NOT NULL DEFAULT '',
		    created_at TEXT NOT NULL DEFAULT (datetime('now')),
	    PRIMARY KEY (agent_type, session_id)
	);

	-- Snippets are immutable local copies of useful transcript excerpts.
	-- Source fields provide a best-effort path back to the originating session,
	-- but deliberately do not depend on the source still existing.
	CREATE TABLE IF NOT EXISTS snippets (
	    id          INTEGER PRIMARY KEY AUTOINCREMENT,
	    content     TEXT    NOT NULL,
	    agent_type  TEXT    NOT NULL,
	    session_id  TEXT    NOT NULL,
	    session_name TEXT   NOT NULL DEFAULT '',
	    project     TEXT    NOT NULL DEFAULT '',
	    source_kind TEXT    NOT NULL CHECK (source_kind IN ('selection', 'assistant')),
	    turn_index  INTEGER,
	    created_at  TEXT    NOT NULL DEFAULT (datetime('now'))
	);
	CREATE INDEX IF NOT EXISTS idx_snippets_created ON snippets(created_at DESC, id DESC);

	CREATE TABLE IF NOT EXISTS app_settings (
	    key TEXT PRIMARY KEY,
	    value TEXT NOT NULL
	);

	-- LLM provider 配置（api 型 = OpenAI 兼容 HTTP；acp 型 = 本地 CLI 走 ACP 协议）
	-- model_id 全局唯一索引在 v23 迁移里创建（需先对旧数据去重）
	CREATE TABLE IF NOT EXISTS llm_providers (
	    id          INTEGER PRIMARY KEY AUTOINCREMENT,
	    name        TEXT NOT NULL,
	    kind        TEXT NOT NULL CHECK (kind IN ('api', 'acp')),
	    base_url    TEXT NOT NULL DEFAULT '',
	    api_key     TEXT NOT NULL DEFAULT '',
	    headers     TEXT NOT NULL DEFAULT '',
	    agent       TEXT NOT NULL DEFAULT '',
	    model_id    TEXT NOT NULL,
	    model_label TEXT NOT NULL DEFAULT '',
	    created_at  TEXT NOT NULL DEFAULT (datetime('now'))
	);

	-- AI 生成历史（summary / title / handoff / insight 共用一张表）
	CREATE TABLE IF NOT EXISTS ai_generations (
	    id                 INTEGER PRIMARY KEY AUTOINCREMENT,
	    kind               TEXT NOT NULL CHECK (kind IN ('summary', 'title', 'handoff', 'insight')),
	    agent_type         TEXT NOT NULL,
	    session_id         TEXT NOT NULL,
	    provider_name      TEXT NOT NULL DEFAULT '',
	    model_id           TEXT NOT NULL DEFAULT '',
	    content            TEXT NOT NULL,
	    metadata           TEXT NOT NULL DEFAULT '',
	    source_revision    INTEGER NOT NULL DEFAULT 0,
	    prompt_version     TEXT NOT NULL DEFAULT '',
	    source_fingerprint TEXT NOT NULL DEFAULT '',
	    created_at         TEXT NOT NULL DEFAULT (datetime('now'))
	);
	CREATE INDEX IF NOT EXISTS idx_ai_generations_session
	    ON ai_generations(agent_type, session_id, kind);

	-- LLM 生成的标题覆盖：只影响本应用显示，不碰 agent 原始日志文件
	CREATE TABLE IF NOT EXISTS session_title_overrides (
	    agent_type TEXT NOT NULL,
	    session_id TEXT NOT NULL,
	    title      TEXT NOT NULL,
	    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
	    PRIMARY KEY (agent_type, session_id)
	);

	-- Terminal bindings let Resume report and revisit the exact terminal target
	-- that SessionInsight launched. They are observations, not ownership of the
	-- Agent process or terminal lifecycle.
	CREATE TABLE IF NOT EXISTS terminal_bindings (
	    agent_type       TEXT    NOT NULL,
	    session_id       TEXT    NOT NULL,
	    terminal_id      TEXT    NOT NULL,
	    terminal_name    TEXT    NOT NULL,
	    instance_id      TEXT    NOT NULL DEFAULT '',
	    window_id        TEXT    NOT NULL DEFAULT '',
	    tab_id           TEXT    NOT NULL DEFAULT '',
	    terminal_pid     INTEGER NOT NULL DEFAULT 0,
	    agent_pid        INTEGER NOT NULL DEFAULT 0,
	    confidence       TEXT    NOT NULL DEFAULT 'unknown',
	    focusable        INTEGER NOT NULL DEFAULT 0,
	    state            TEXT    NOT NULL DEFAULT 'launching',
	    launched_at      TEXT    NOT NULL,
	    last_verified_at TEXT    NOT NULL DEFAULT '',
	    PRIMARY KEY (agent_type, session_id)
	);
	`
	_, err := conn.Exec(query)
	if err != nil {
		return err
	}

	// Version 4: 'edit' kind added to position constraint.
	// Drop position cache tables so they're recreated with the new schema
	// on next positions request (they're pure caches, safe to discard).
	var maxVersion int
	conn.QueryRow(`SELECT COALESCE(MAX(version), 0) FROM schema_migrations`).Scan(&maxVersion)
	if maxVersion < 4 {
		conn.Exec(`DROP TABLE IF EXISTS session_positions`)
		conn.Exec(`DROP TABLE IF EXISTS session_position_caches`)
		conn.Exec(`
		CREATE TABLE IF NOT EXISTS session_position_caches (
		    agent_type   TEXT    NOT NULL,
		    session_id   TEXT    NOT NULL,
		    revision     INTEGER NOT NULL,
		    cols         INTEGER NOT NULL,
		    total_lines  INTEGER NOT NULL,
		    generated_at TEXT    NOT NULL DEFAULT (datetime('now')),
		    PRIMARY KEY (agent_type, session_id, revision, cols)
		)`)
		conn.Exec(`
		CREATE TABLE IF NOT EXISTS session_positions (
		    agent_type   TEXT    NOT NULL,
		    session_id   TEXT    NOT NULL,
		    revision     INTEGER NOT NULL,
		    cols         INTEGER NOT NULL,
		    position_key TEXT    NOT NULL,
		    kind         TEXT    NOT NULL CHECK (kind IN ('turn', 'user', 'compaction', 'error', 'edit')),
		    turn_index   INTEGER NOT NULL,
		    line_start   INTEGER NOT NULL,
		    line_end     INTEGER,
		    label        TEXT    NOT NULL DEFAULT '',
		    severity     TEXT    NOT NULL DEFAULT '',
		    payload_json TEXT    NOT NULL DEFAULT '{}',
		    PRIMARY KEY (agent_type, session_id, revision, cols, position_key),
		    FOREIGN KEY (agent_type, session_id, revision, cols)
		        REFERENCES session_position_caches(agent_type, session_id, revision, cols)
		        ON DELETE CASCADE
		)`)
		conn.Exec(`
		CREATE INDEX IF NOT EXISTS idx_session_positions_lookup
		    ON session_positions(agent_type, session_id, revision, cols, line_start)`)
	}

	// Version 6: 'fold' / 'trunc' kinds added to the position constraint
	// (collapsible tool groups + truncated-output expansion). Same pattern:
	// the tables are pure caches, drop and let the next request rebuild them
	// with the widened CHECK.
	if maxVersion < 6 {
		conn.Exec(`DROP TABLE IF EXISTS session_positions`)
		conn.Exec(`DROP TABLE IF EXISTS session_position_caches`)
		conn.Exec(`
		CREATE TABLE IF NOT EXISTS session_position_caches (
		    agent_type   TEXT    NOT NULL,
		    session_id   TEXT    NOT NULL,
		    revision     INTEGER NOT NULL,
		    cols         INTEGER NOT NULL,
		    total_lines  INTEGER NOT NULL,
		    generated_at TEXT    NOT NULL DEFAULT (datetime('now')),
		    PRIMARY KEY (agent_type, session_id, revision, cols)
		)`)
		conn.Exec(`
		CREATE TABLE IF NOT EXISTS session_positions (
		    agent_type   TEXT    NOT NULL,
		    session_id   TEXT    NOT NULL,
		    revision     INTEGER NOT NULL,
		    cols         INTEGER NOT NULL,
		    position_key TEXT    NOT NULL,
		    kind         TEXT    NOT NULL CHECK (kind IN ('turn', 'user', 'compaction', 'error', 'edit', 'fold', 'trunc')),
		    turn_index   INTEGER NOT NULL,
		    line_start   INTEGER NOT NULL,
		    line_end     INTEGER,
		    label        TEXT    NOT NULL DEFAULT '',
		    severity     TEXT    NOT NULL DEFAULT '',
		    payload_json TEXT    NOT NULL DEFAULT '{}',
		    PRIMARY KEY (agent_type, session_id, revision, cols, position_key),
		    FOREIGN KEY (agent_type, session_id, revision, cols)
		        REFERENCES session_position_caches(agent_type, session_id, revision, cols)
		        ON DELETE CASCADE
		)`)
		conn.Exec(`
		CREATE INDEX IF NOT EXISTS idx_session_positions_lookup
		    ON session_positions(agent_type, session_id, revision, cols, line_start)`)
	}

	// Version 9: 'tool' kind added to the position constraint (tool-call
	// panel entries). Same pattern: pure caches, drop and rebuild on the
	// next positions request with the widened CHECK. Runs after the v6
	// block so any older DB (including fresh ones the v4/v6 blocks just
	// rebuilt with the narrower CHECK) ends up with the current schema.
	if maxVersion < 9 {
		conn.Exec(`DROP TABLE IF EXISTS session_positions`)
		conn.Exec(`DROP TABLE IF EXISTS session_position_caches`)
		conn.Exec(`
		CREATE TABLE IF NOT EXISTS session_position_caches (
		    agent_type   TEXT    NOT NULL,
		    session_id   TEXT    NOT NULL,
		    revision     INTEGER NOT NULL,
		    cols         INTEGER NOT NULL,
		    total_lines  INTEGER NOT NULL,
		    generated_at TEXT    NOT NULL DEFAULT (datetime('now')),
		    PRIMARY KEY (agent_type, session_id, revision, cols)
		)`)
		conn.Exec(`
		CREATE TABLE IF NOT EXISTS session_positions (
		    agent_type   TEXT    NOT NULL,
		    session_id   TEXT    NOT NULL,
		    revision     INTEGER NOT NULL,
		    cols         INTEGER NOT NULL,
		    position_key TEXT    NOT NULL,
		    kind         TEXT    NOT NULL CHECK (kind IN ('turn', 'user', 'compaction', 'error', 'edit', 'fold', 'trunc', 'tool')),
		    turn_index   INTEGER NOT NULL,
		    line_start   INTEGER NOT NULL,
		    line_end     INTEGER,
		    label        TEXT    NOT NULL DEFAULT '',
		    severity     TEXT    NOT NULL DEFAULT '',
		    payload_json TEXT    NOT NULL DEFAULT '{}',
		    PRIMARY KEY (agent_type, session_id, revision, cols, position_key),
		    FOREIGN KEY (agent_type, session_id, revision, cols)
		        REFERENCES session_position_caches(agent_type, session_id, revision, cols)
		        ON DELETE CASCADE
		)`)
		conn.Exec(`
		CREATE INDEX IF NOT EXISTS idx_session_positions_lookup
		    ON session_positions(agent_type, session_id, revision, cols, line_start)`)
	}

	// Version 7: expand bookmarked_sessions with session metadata so
	// listing bookmarks is a pure SQL query (no per-session disk reads).
	if maxVersion < 7 {
		for _, col := range []string{
			`name TEXT NOT NULL DEFAULT ''`,
			`model_name TEXT NOT NULL DEFAULT ''`,
			`model_provider TEXT NOT NULL DEFAULT ''`,
			`repository TEXT NOT NULL DEFAULT ''`,
			`project TEXT NOT NULL DEFAULT ''`,
			`cwd TEXT NOT NULL DEFAULT ''`,
			`preview_text TEXT NOT NULL DEFAULT ''`,
			`turn_count INTEGER NOT NULL DEFAULT 0`,
			`message_count INTEGER NOT NULL DEFAULT 0`,
			`branch TEXT NOT NULL DEFAULT ''`,
			`session_updated_at TEXT NOT NULL DEFAULT ''`,
		} {
			conn.Exec(`ALTER TABLE bookmarked_sessions ADD COLUMN ` + col)
		}
	}

	// Version 14: structured metadata for AI generations (handoff difficulty
	// assessment + recommended executor list, JSON text). The CREATE TABLE
	// above already includes the column for fresh DBs. Gate on the actual
	// column, not schema_migrations: the DB is shared with other running
	// instances (main + worktree validation), and an ALTER can lose the lock
	// race on one startup while the version row still gets written — checking
	// the real schema makes the migration self-healing on the next start.
	hasMetadata := false
	if rows, err := conn.Query(`PRAGMA table_info(ai_generations)`); err == nil {
		for rows.Next() {
			var cid int
			var name, typ string
			var notnull, pk int
			var dflt any
			if rows.Scan(&cid, &name, &typ, &notnull, &dflt, &pk) == nil && name == "metadata" {
				hasMetadata = true
			}
		}
		rows.Close()
	}
	if !hasMetadata {
		if _, err := conn.Exec(`ALTER TABLE ai_generations ADD COLUMN metadata TEXT NOT NULL DEFAULT ''`); err != nil {
			return fmt.Errorf("add ai_generations.metadata column: %w", err)
		}
	}

	// Version 18: bookmark notes record why a session was saved.
	hasBookmarkNote := false
	if rows, err := conn.Query(`PRAGMA table_info(bookmarked_sessions)`); err == nil {
		for rows.Next() {
			var cid int
			var name, typ string
			var notnull, pk int
			var dflt any
			if rows.Scan(&cid, &name, &typ, &notnull, &dflt, &pk) == nil && name == "note" {
				hasBookmarkNote = true
			}
		}
		rows.Close()
	}
	if !hasBookmarkNote {
		if _, err := conn.Exec(`ALTER TABLE bookmarked_sessions ADD COLUMN note TEXT NOT NULL DEFAULT ''`); err != nil && !strings.Contains(err.Error(), "duplicate column name") {
			return fmt.Errorf("add bookmarked_sessions.note column: %w", err)
		}
	}

	// Version 8: rebuild sessions table with correct composite key and project
	// column. The old table was never populated (no code path wrote to it), so
	// DROP + CREATE is safe. Also clear index watermarks so the indexer
	// repopulates the sessions table on next startup.
	if maxVersion < 8 {
		conn.Exec(`DROP TABLE IF EXISTS sessions`)
		conn.Exec(`
		CREATE TABLE sessions (
		    agent_type TEXT NOT NULL DEFAULT 'copilot',
		    id TEXT NOT NULL,
		    cwd TEXT NOT NULL DEFAULT '',
		    repository TEXT NOT NULL DEFAULT '',
		    branch TEXT NOT NULL DEFAULT '',
			    project TEXT NOT NULL DEFAULT '',
			    name TEXT NOT NULL DEFAULT '',
			    model_name TEXT NOT NULL DEFAULT '',
			    model_provider TEXT NOT NULL DEFAULT '',
			    turn_count INTEGER NOT NULL DEFAULT 0,
		    message_count INTEGER NOT NULL DEFAULT 0,
		    created_at TEXT NOT NULL DEFAULT (datetime('now')),
		    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
		    PRIMARY KEY (agent_type, id)
		)`)
		conn.Exec(`CREATE INDEX IF NOT EXISTS idx_sessions_agent ON sessions(agent_type)`)
		conn.Exec(`CREATE INDEX IF NOT EXISTS idx_sessions_created ON sessions(created_at DESC)`)
		// Clear watermarks so the indexer backfills session metadata.
		conn.Exec(`DELETE FROM index_watermarks`)
	}

	// Version 10: sessions gains resume_id so /api/sessions can be served
	// entirely from SQLite. Clear codex watermarks to backfill the column
	// (codex is the only reader that populates ResumeID today).
	if maxVersion < 10 {
		conn.Exec(`ALTER TABLE sessions ADD COLUMN resume_id TEXT NOT NULL DEFAULT ''`)
		conn.Exec(`CREATE INDEX IF NOT EXISTS idx_sessions_updated ON sessions(updated_at DESC)`)
		conn.Exec(`DELETE FROM index_watermarks WHERE agent_type = 'codex'`)
	}

	// Version 15: distinguish the active resumable turn count from turns that
	// remain in an append-only transcript after an explicit rollback.
	if maxVersion < 15 {
		for _, col := range []string{
			`historical_turn_count INTEGER NOT NULL DEFAULT 0`,
			`rolled_back_turn_count INTEGER NOT NULL DEFAULT 0`,
		} {
			if _, err := conn.Exec(`ALTER TABLE sessions ADD COLUMN ` + col); err != nil && !strings.Contains(err.Error(), "duplicate column name") {
				return fmt.Errorf("add sessions rollback count: %w", err)
			}
		}
		conn.Exec(`DELETE FROM index_watermarks WHERE agent_type = 'codex'`)
	}

	// Version 16: preserve Codex collaborative-agent lineage. Child rollout
	// files remain indexed/searchable but no longer masquerade as duplicate
	// root sessions in the sidebar.
	if maxVersion < 16 {
		for _, col := range []string{
			`parent_session_id TEXT NOT NULL DEFAULT ''`,
			`agent_path TEXT NOT NULL DEFAULT ''`,
			`is_subagent INTEGER NOT NULL DEFAULT 0`,
		} {
			if _, err := conn.Exec(`ALTER TABLE sessions ADD COLUMN ` + col); err != nil && !strings.Contains(err.Error(), "duplicate column name") {
				return fmt.Errorf("add sessions lineage column: %w", err)
			}
		}
		conn.Exec(`DELETE FROM index_watermarks WHERE agent_type = 'codex'`)
	}

	// Version 17: Deep Insight generations. Add the 'insight' kind and three
	// freshness columns (source_revision, prompt_version, source_fingerprint).
	// SQLite cannot ALTER a CHECK constraint, so the kind widening needs a
	// table rebuild. This is gated on the real schema, not the version row: the
	// index.db is shared across running instances, so a concurrent Open must be
	// able to detect a rebuild another process already finished and skip it.
	if err := migrateAIGenerationsV17(conn); err != nil {
		return err
	}

	if err := migrateModelProviderV19(conn); err != nil {
		return err
	}

	// Version 20: model_provider is now the recorded runtime/provider, not a
	// value inferred from the model developer/name. Re-scan existing sessions so
	// providers exposed by source logs (for example OpenCode Go serving glm-5.1)
	// are backfilled into the sidebar filter data.
	if maxVersion < 20 {
		if _, err := conn.Exec(`DELETE FROM index_watermarks`); err != nil {
			return fmt.Errorf("v20 clear watermarks: %w", err)
		}
	}

	// Version 21: Codex stores the concrete selected model in turn_context.model.
	// Older indexing only derived broad family names such as "GPT-5" from
	// session_meta.base_instructions, so re-scan Codex sessions to backfill the
	// specific model IDs.
	if maxVersion < 21 {
		if _, err := conn.Exec(`DELETE FROM index_watermarks WHERE agent_type = 'codex'`); err != nil {
			return fmt.Errorf("v21 clear codex watermarks: %w", err)
		}
	}

	// Version 22: the indexer now persists richer metadata parsed from
	// GetSession, not only shallow ListSessions metadata. Re-scan Codex once more
	// so turn_context.model backfills even for sessions whose first turn_context
	// appears beyond the list scan window.
	if maxVersion < 22 {
		if _, err := conn.Exec(`DELETE FROM index_watermarks WHERE agent_type = 'codex'`); err != nil {
			return fmt.Errorf("v22 clear codex watermarks: %w", err)
		}
	}

	// Version 23: each configured model_id may appear only once across providers
	// so the picker and default selection stay unambiguous. Pre-existing
	// duplicates keep the lowest id and rewrite later rows to model_id~<id>
	// so the unique index can be applied without dropping user configs.
	if maxVersion < 23 {
		if err := dedupeLLMProviderModelIDs(conn); err != nil {
			return fmt.Errorf("v23 dedupe llm model_id: %w", err)
		}
		if _, err := conn.Exec(
			`CREATE UNIQUE INDEX IF NOT EXISTS idx_llm_providers_model_id ON llm_providers(model_id)`,
		); err != nil {
			return fmt.Errorf("v23 unique llm model_id index: %w", err)
		}
	}

	// Version 24: custom HTTP headers for OpenAI-compatible API model sources
	// (gateways, enterprise proxies, OpenRouter Referer/X-Title, etc.).
	// Gate on the real column so concurrent worktree startups remain safe.
	hasHeaders, err := tableHasColumn(context.Background(), conn, "llm_providers", "headers")
	if err != nil {
		// Fresh installs create the table with the column; missing table is fine.
		if !strings.Contains(err.Error(), "no such table") {
			return fmt.Errorf("v24 inspect llm_providers.headers: %w", err)
		}
	} else if !hasHeaders {
		if _, err := conn.Exec(`ALTER TABLE llm_providers ADD COLUMN headers TEXT NOT NULL DEFAULT ''`); err != nil {
			return fmt.Errorf("v24 add llm_providers.headers: %w", err)
		}
	}

	// Version 25: expand FTS content (assistant / skill / tool summary / error).
	// Clear watermarks so every session is re-indexed under the new shape.
	// Leave turn_texts in place; UpsertTurns replaces rows per session as the
	// indexer catches up (avoid a long exclusive wipe on startup).
	if maxVersion < 25 {
		if _, err := conn.Exec(`DELETE FROM index_watermarks`); err != nil {
			return fmt.Errorf("v25 clear index_watermarks: %w", err)
		}
	}

	// Version 26: 'assistant' kind added to the position constraint
	// (interaction panel lists assistant replies next to user messages).
	// Same pattern as v6/v9: pure caches, drop and let the next positions
	// request rebuild them with the widened CHECK. Runs in a transaction and
	// propagates every error: a failed rebuild must not be followed by the
	// version record below, or later startups would skip the migration with
	// the old constraint (or missing tables) still in place.
	if maxVersion < 26 {
		tx, err := conn.Begin()
		if err != nil {
			return fmt.Errorf("v26 begin: %w", err)
		}
		stmts := []string{
			`DROP TABLE IF EXISTS session_positions`,
			`DROP TABLE IF EXISTS session_position_caches`,
			`CREATE TABLE IF NOT EXISTS session_position_caches (
			    agent_type   TEXT    NOT NULL,
			    session_id   TEXT    NOT NULL,
			    revision     INTEGER NOT NULL,
			    cols         INTEGER NOT NULL,
			    total_lines  INTEGER NOT NULL,
			    generated_at TEXT    NOT NULL DEFAULT (datetime('now')),
			    PRIMARY KEY (agent_type, session_id, revision, cols)
			)`,
			`CREATE TABLE IF NOT EXISTS session_positions (
			    agent_type   TEXT    NOT NULL,
			    session_id   TEXT    NOT NULL,
			    revision     INTEGER NOT NULL,
			    cols         INTEGER NOT NULL,
			    position_key TEXT    NOT NULL,
			    kind         TEXT    NOT NULL CHECK (kind IN ('turn', 'user', 'assistant', 'compaction', 'error', 'edit', 'fold', 'trunc', 'tool')),
			    turn_index   INTEGER NOT NULL,
			    line_start   INTEGER NOT NULL,
			    line_end     INTEGER,
			    label        TEXT    NOT NULL DEFAULT '',
			    severity     TEXT    NOT NULL DEFAULT '',
			    payload_json TEXT    NOT NULL DEFAULT '{}',
			    PRIMARY KEY (agent_type, session_id, revision, cols, position_key),
			    FOREIGN KEY (agent_type, session_id, revision, cols)
			        REFERENCES session_position_caches(agent_type, session_id, revision, cols)
			        ON DELETE CASCADE
			)`,
			`CREATE INDEX IF NOT EXISTS idx_session_positions_lookup
			    ON session_positions(agent_type, session_id, revision, cols, line_start)`,
		}
		for _, stmt := range stmts {
			if _, err := tx.Exec(stmt); err != nil {
				_ = tx.Rollback()
				return fmt.Errorf("v26 rebuild position caches: %w", err)
			}
		}
		if err := tx.Commit(); err != nil {
			return fmt.Errorf("v26 commit: %w", err)
		}
	}

	// Version 27: preserve URLs from capped assistant messages as dedicated
	// search rows. Re-index every session so existing transcripts gain links
	// that appeared after the previous 8192-rune assistant cap.
	if maxVersion < 27 {
		if _, err := conn.Exec(`DELETE FROM index_watermarks`); err != nil {
			return fmt.Errorf("v27 clear index_watermarks: %w", err)
		}
	}

	// Version 28: collaboration metadata tables (normalized
	// internal/collaboration graphs, one root row per indexed root Session).
	// Queryable fields stay relational; sparse source identity, anchors, and
	// per-fact evidence are deterministic JSON. Invocations and delegations
	// cascade from the root row so a transactional replace starts clean.
	// Delegation endpoints deliberately have NO foreign key into invocations:
	// the contract preserves quarantined edges (missing parent, unknown
	// child) on the graph, and those endpoints may not resolve.
	// Watermarks are cleared once so existing sessions get one collaboration
	// parse on the next index cycle.
	if maxVersion < 28 {
		tx, err := conn.Begin()
		if err != nil {
			return fmt.Errorf("v28 begin: %w", err)
		}
		stmts := []string{
			`CREATE TABLE IF NOT EXISTS collaboration_roots (
			    root_agent_type     TEXT    NOT NULL,
			    root_session_id     TEXT    NOT NULL,
			    revision            INTEGER NOT NULL DEFAULT 0,
			    completeness_state  TEXT    NOT NULL DEFAULT 'missing',
			    completeness_reason TEXT    NOT NULL DEFAULT '',
			    graph_status        TEXT    NOT NULL DEFAULT 'ok' CHECK (graph_status IN ('ok', 'stale')),
			    status_detail       TEXT    NOT NULL DEFAULT '',
			    issues_json         TEXT    NOT NULL DEFAULT '[]',
			    -- Transactionally maintained list aggregate (design §8.4
			    -- "or an equivalent transactionally maintained summary"):
			    -- recomputed inside every ReplaceCollaborationGraph
			    -- transaction so the Session list reads one small table.
			    child_count         INTEGER NOT NULL DEFAULT 0,
			    active_count        INTEGER NOT NULL DEFAULT 0,
			    problem_count       INTEGER NOT NULL DEFAULT 0,
			    indexed_at          TEXT    NOT NULL DEFAULT (datetime('now')),
			    PRIMARY KEY (root_agent_type, root_session_id)
			)`,
			`CREATE TABLE IF NOT EXISTS collaboration_invocations (
			    root_agent_type         TEXT    NOT NULL,
			    root_session_id         TEXT    NOT NULL,
			    invocation_id           TEXT    NOT NULL,
			    ordinal                 INTEGER NOT NULL DEFAULT 0,
			    is_root                 INTEGER NOT NULL DEFAULT 0,
			    display_name            TEXT    NOT NULL DEFAULT '',
			    agent_type              TEXT    NOT NULL DEFAULT '',
			    model_name              TEXT    NOT NULL DEFAULT '',
			    role_label              TEXT    NOT NULL DEFAULT '',
			    status                  TEXT    NOT NULL DEFAULT 'unknown',
			    started_at              TEXT,
			    ended_at                TEXT,
			    time_precision_state    TEXT    NOT NULL DEFAULT 'missing',
			    time_precision_reason   TEXT    NOT NULL DEFAULT '',
			    content_precision_state TEXT    NOT NULL DEFAULT 'missing',
			    content_precision_reason TEXT   NOT NULL DEFAULT '',
			    backing_agent_type      TEXT    NOT NULL DEFAULT '',
			    backing_session_id      TEXT    NOT NULL DEFAULT '',
			    source_identity_json    TEXT    NOT NULL DEFAULT '{}',
			    PRIMARY KEY (root_agent_type, root_session_id, invocation_id),
			    FOREIGN KEY (root_agent_type, root_session_id)
			        REFERENCES collaboration_roots(root_agent_type, root_session_id)
			        ON DELETE CASCADE
			)`,
			`CREATE INDEX IF NOT EXISTS idx_collaboration_invocations_root_status
			    ON collaboration_invocations(root_agent_type, root_session_id, status)`,
			`CREATE TABLE IF NOT EXISTS collaboration_delegations (
			    root_agent_type       TEXT    NOT NULL,
			    root_session_id       TEXT    NOT NULL,
			    delegation_id         TEXT    NOT NULL,
			    ordinal               INTEGER NOT NULL DEFAULT 0,
			    parent_invocation_id  TEXT    NOT NULL,
			    child_invocation_id   TEXT    NOT NULL,
			    task_summary          TEXT    NOT NULL DEFAULT '',
			    execution_mode        TEXT    NOT NULL DEFAULT 'unknown',
			    trigger_json          TEXT,
			    result_json           TEXT,
			    evidence_json         TEXT    NOT NULL DEFAULT '{}',
			    PRIMARY KEY (root_agent_type, root_session_id, delegation_id),
			    FOREIGN KEY (root_agent_type, root_session_id)
			        REFERENCES collaboration_roots(root_agent_type, root_session_id)
			        ON DELETE CASCADE
			)`,
			`CREATE INDEX IF NOT EXISTS idx_collaboration_delegations_parent
			    ON collaboration_delegations(root_agent_type, root_session_id, parent_invocation_id)`,
			`DELETE FROM index_watermarks`,
		}
		for _, stmt := range stmts {
			if _, err := tx.Exec(stmt); err != nil {
				_ = tx.Rollback()
				return fmt.Errorf("v28 collaboration schema: %w", err)
			}
		}
		if err := tx.Commit(); err != nil {
			return fmt.Errorf("v28 commit: %w", err)
		}
	}

	// Version 29: backfill the collaboration_roots list-aggregate columns for
	// databases whose table predates them (created by a pre-merge collaboration
	// binary where the CREATE TABLE lacked the counts). The v28 CREATE TABLE IF
	// NOT EXISTS cannot add columns to an existing table, and a stray version
	// row cannot be trusted either — gate on the physical columns like v14 so
	// the migration is self-healing on every open.
	ctx := context.Background()
	var rootsTable string
	err = conn.QueryRow(
		`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'collaboration_roots'`,
	).Scan(&rootsTable)
	if err != nil && err != sql.ErrNoRows {
		return fmt.Errorf("v29 inspect collaboration_roots: %w", err)
	}
	if rootsTable != "" {
		for _, col := range []struct{ name, ddl string }{
			{"child_count", `child_count INTEGER NOT NULL DEFAULT 0`},
			{"active_count", `active_count INTEGER NOT NULL DEFAULT 0`},
			{"problem_count", `problem_count INTEGER NOT NULL DEFAULT 0`},
		} {
			has, err := tableHasColumn(ctx, conn, "collaboration_roots", col.name)
			if err != nil {
				return fmt.Errorf("v29 inspect collaboration_roots.%s: %w", col.name, err)
			}
			if has {
				continue
			}
			if _, err := conn.Exec(`ALTER TABLE collaboration_roots ADD COLUMN ` + col.ddl); err != nil &&
				!strings.Contains(err.Error(), "duplicate column name") {
				return fmt.Errorf("v29 add collaboration_roots.%s: %w", col.name, err)
			}
		}
	}

	// Version 44: persist the source-recorded model on each collaboration
	// invocation. The physical-column check makes this self-healing when a
	// pre-release process recorded the migration version before completing the
	// ALTER. Collaboration rows are derived data, so clear existing graphs once
	// when upgrading; the indexer will rebuild them even when the Session
	// watermark itself is unchanged.
	var invocationsTable string
	err = conn.QueryRow(
		`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'collaboration_invocations'`,
	).Scan(&invocationsTable)
	if err != nil && err != sql.ErrNoRows {
		return fmt.Errorf("v44 inspect collaboration_invocations: %w", err)
	}
	if invocationsTable != "" {
		hasModelName, err := tableHasColumn(ctx, conn, "collaboration_invocations", "model_name")
		if err != nil {
			return fmt.Errorf("v44 inspect collaboration_invocations.model_name: %w", err)
		}
		modelColumnAdded := false
		if !hasModelName {
			if _, err := conn.Exec(`ALTER TABLE collaboration_invocations ADD COLUMN model_name TEXT NOT NULL DEFAULT ''`); err != nil &&
				!strings.Contains(err.Error(), "duplicate column name") {
				return fmt.Errorf("v44 add collaboration_invocations.model_name: %w", err)
			}
			modelColumnAdded = true
		}
		if maxVersion < 44 || modelColumnAdded {
			if _, err := conn.Exec(`DELETE FROM collaboration_roots`); err != nil {
				return fmt.Errorf("v44 clear collaboration graphs: %w", err)
			}
		}
		hasActivity, err := tableHasColumn(ctx, conn, "collaboration_invocations", "activity_json")
		if err != nil {
			return fmt.Errorf("v45 inspect collaboration_invocations.activity_json: %w", err)
		}
		if !hasActivity {
			if _, err := conn.Exec(`ALTER TABLE collaboration_invocations ADD COLUMN activity_json TEXT NOT NULL DEFAULT 'null'`); err != nil &&
				!strings.Contains(err.Error(), "duplicate column name") {
				return fmt.Errorf("v45 add collaboration_invocations.activity_json: %w", err)
			}
		}
		if maxVersion < 45 || !hasActivity {
			if _, err := conn.Exec(`DELETE FROM collaboration_roots`); err != nil {
				return fmt.Errorf("v45 clear collaboration graphs: %w", err)
			}
		}
	}

	// Version 30: session_provenance — independent record-completeness snapshots
	// persisted with the session index so list/detail/source-missing fallbacks
	// do not require a successful re-parse of agent source files.
	var provenanceTable string
	err = conn.QueryRow(
		`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'session_provenance'`,
	).Scan(&provenanceTable)
	if err != nil && err != sql.ErrNoRows {
		return fmt.Errorf("v30 inspect session_provenance: %w", err)
	}
	// A later version row cannot prove that this physical table survived an
	// interrupted migration. Keep v30 self-healing when newer schemas exist.
	if maxVersion < 30 || provenanceTable == "" {
		if _, err := conn.Exec(`
			CREATE TABLE IF NOT EXISTS session_provenance (
				agent_type           TEXT NOT NULL,
				session_id           TEXT NOT NULL,
				state                TEXT NOT NULL,
				reason_code          TEXT NOT NULL DEFAULT '',
				captured_at          TEXT NOT NULL,
				source_updated_at    TEXT,
				adapter_revision     INTEGER NOT NULL,
				sources_json         TEXT NOT NULL DEFAULT '[]',
				warnings_json        TEXT NOT NULL DEFAULT '[]',
				warning_summary_json TEXT NOT NULL DEFAULT '{}',
				last_successful_at   TEXT,
				missing_since        TEXT,
				revision             INTEGER NOT NULL DEFAULT 0,
				PRIMARY KEY (agent_type, session_id)
			);
			CREATE INDEX IF NOT EXISTS idx_session_provenance_state
				ON session_provenance(agent_type, state);
		`); err != nil {
			return fmt.Errorf("v30 session_provenance: %w", err)
		}
		// Force a full re-index so every existing session gets a provenance row.
		// Leaving watermarks intact would let matching-revision shortcuts skip
		// the first provenance capture after upgrade.
		if _, err := conn.Exec(`DELETE FROM index_watermarks`); err != nil {
			return fmt.Errorf("v30 clear index_watermarks: %w", err)
		}
	}

	// Version 31: terminal bindings for direct Resume and terminal handoff.
	// CREATE TABLE IF NOT EXISTS above makes this self-healing even when an
	// interrupted migration wrote a version row before the physical table.

	// Version 32: import_records — per-session provenance for sessions that
	// arrived via a session-migration bundle (agent_type "imported"). Same
	// self-healing shape as v30: a version row cannot prove the physical
	// table exists, so gate on sqlite_master. No watermark clear: imported
	// sessions are indexed by the normal indexer pass.
	var importTable string
	err = conn.QueryRow(
		`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'import_records'`,
	).Scan(&importTable)
	if err != nil && err != sql.ErrNoRows {
		return fmt.Errorf("v32 inspect import_records: %w", err)
	}
	if maxVersion < 32 || importTable == "" {
		if _, err := conn.Exec(`
			CREATE TABLE IF NOT EXISTS import_records (
				agent_type           TEXT NOT NULL,
				session_id           TEXT NOT NULL,
				bundle_id            TEXT NOT NULL,
				origin_host          TEXT NOT NULL DEFAULT '',
				original_agent_type  TEXT NOT NULL DEFAULT '',
				original_session_id  TEXT NOT NULL DEFAULT '',
				case_label           TEXT NOT NULL DEFAULT '',
				redacted             INTEGER NOT NULL DEFAULT 0,
				imported_at          TEXT NOT NULL DEFAULT (datetime('now')),
				PRIMARY KEY (agent_type, session_id)
			);
			CREATE INDEX IF NOT EXISTS idx_import_records_bundle ON import_records(bundle_id);
		`); err != nil {
			return fmt.Errorf("v32 import_records: %w", err)
		}
	}

	// Version 33: normalize path-form session.project values left over from
	// pre-ResolveProject adapter bugs (notably Grok git_root_dir stored as
	// an absolute path with trailing slash). The reader already emits short
	// names, but the indexer skipped re-upsert when the content watermark
	// matched, so the project filter kept showing path duplicates next to
	// basenames. One-shot rewrite; ongoing fixes use RefreshSessionListMetadata.
	if maxVersion < 33 {
		if err := normalizePathFormProjects(conn); err != nil {
			return fmt.Errorf("v33 normalize path-form projects: %w", err)
		}
	}

	// Version 34: Git/session and hosted-change persistence. The helper owns
	// its version row and uses a pinned connection plus BEGIN IMMEDIATE so
	// independent SessionInsight processes cannot interleave partial schemas.
	// It deliberately leaves index_watermarks untouched: current worktree
	// state is not a trustworthy historical session-start baseline.
	//
	// The default index.db is shared across the primary checkout and any
	// process that opens ~/.session-insight. A newer binary may already have
	// rebuilt v34 objects (widened CHECKs, extra columns) and recorded a
	// version this binary does not own. The physical-schema audit would then
	// report "v34 incompatible table …" and refuse to start. Skip those
	// audits when the recorded schema is ahead; extra objects are unused. No
	// migration owned by this binary can be pending once its recorded version
	// is ahead, so leave migrate immediately.
	if maxVersion > currentSchemaVersion {
		log.Printf("database schema version %d is newer than this binary (supports %d); skipping git-association schema audits", maxVersion, currentSchemaVersion)
		return nil
	}
	if err := migrateGitAssociationV34(conn); err != nil {
		return err
	}
	// Version 35 adds Session↔Change Request links, repository-scoped reverse
	// lookup, sync ordering, and source-repository alias constraints. It is a
	// separate physical-schema audit so partially created pre-release v34
	// databases are repaired without pretending upstream v33 owned these rows.
	if err := migrateGitAssociationV35(conn); err != nil {
		return err
	}
	// Version 36 preserves explicitly unavailable special/missing worktree
	// entries instead of forcing the capture layer to drop or misclassify them.
	if err := migrateGitAssociationV36(conn); err != nil {
		return err
	}
	// Version 37 indexes exact, local PR/MR creation evidence independently
	// from optional hosted metadata and network approval.
	if err := migrateGitAssociationV37(conn); err != nil {
		return err
	}
	// Version 40 stores recognized PR/MR URLs from any session text, not only
	// GitHub/GitLab CLI create commands.
	if err := migrateGitAssociationV40(conn); err != nil {
		return err
	}
	// Version 43 widens the change-host provider constraints with 'openapi'
	// and adds change_host_profiles for immutable, revisioned OpenAPI adapter
	// configurations.
	if err := migrateGitAssociationV43(conn); err != nil {
		return err
	}
	// Version 46 indexes the path and display-number columns unified search
	// reads. Index-only: no table rebuild, no trigger change.
	if err := migrateGitAssociationV46(conn); err != nil {
		return err
	}

	// Version 47: indexed tool-call paths. Historical sessions carry no Git
	// file evidence (their baselines were never captured), so the paths a
	// session's edit/write tools declared are the only record of "this session
	// changed this file". Watermarks are cleared so every existing session is
	// re-indexed once and backfills the table.
	if err := migrateSessionToolPaths(conn); err != nil {
		return err
	}

	// Version 41: persistent local excerpts. The CREATE TABLE above safely
	// creates it for both fresh installs and existing databases.

	// Version 42: persist the source project alongside each snippet. Existing
	// excerpts are backfilled from the session index when the source session is
	// still available; historical rows remain valid with an empty project.
	if maxVersion < 42 {
		hasSnippetProject, err := tableHasColumn(context.Background(), conn, "snippets", "project")
		if err != nil {
			return fmt.Errorf("v42 inspect snippets.project: %w", err)
		}
		if !hasSnippetProject {
			if _, err := conn.Exec(`ALTER TABLE snippets ADD COLUMN project TEXT NOT NULL DEFAULT ''`); err != nil && !strings.Contains(err.Error(), "duplicate column name") {
				return fmt.Errorf("v42 add snippets.project: %w", err)
			}
		}
		if _, err := conn.Exec(`
			UPDATE snippets
			SET project = COALESCE((
				SELECT project FROM sessions
				WHERE sessions.agent_type = snippets.agent_type AND sessions.id = snippets.session_id
			), '')
			WHERE project = ''`); err != nil {
			return fmt.Errorf("v42 backfill snippets.project: %w", err)
		}
	}

	// Version 38: the Codex reader now parses paginated history mode
	// (event_msg/item_completed) for user/assistant text. Codex sessions
	// indexed under the legacy-only parser hold turns with empty message
	// fields and no user/assistant FTS rows, so re-scan all of them once.
	if maxVersion < 38 {
		if _, err := conn.Exec(`DELETE FROM index_watermarks WHERE agent_type = 'codex'`); err != nil {
			return fmt.Errorf("v38 clear codex watermarks: %w", err)
		}
	}

	// Version 39: 'outline' kind added to the position constraint (semantic
	// key-event outline, v0.6.1). Position tables are pure derived caches —
	// drop and rebuild them with the widened CHECK. Session index and user
	// data untouched. Transactional like v26: index.db is shared across
	// running instances, so a failed CREATE after a successful DROP must
	// abort migrate before the version row is written instead of leaving
	// the tables missing for other readers.
	if maxVersion < 39 {
		tx, err := conn.Begin()
		if err != nil {
			return fmt.Errorf("v39 begin: %w", err)
		}
		stmts := []string{
			`DROP TABLE IF EXISTS session_positions`,
			`DROP TABLE IF EXISTS session_position_caches`,
			`CREATE TABLE IF NOT EXISTS session_position_caches (
		    agent_type   TEXT    NOT NULL,
		    session_id   TEXT    NOT NULL,
		    revision     INTEGER NOT NULL,
		    cols         INTEGER NOT NULL,
		    total_lines  INTEGER NOT NULL,
		    generated_at TEXT    NOT NULL DEFAULT (datetime('now')),
		    PRIMARY KEY (agent_type, session_id, revision, cols)
		)`,
			`CREATE TABLE IF NOT EXISTS session_positions (
		    agent_type   TEXT    NOT NULL,
		    session_id   TEXT    NOT NULL,
		    revision     INTEGER NOT NULL,
		    cols         INTEGER NOT NULL,
		    position_key TEXT    NOT NULL,
		    kind         TEXT    NOT NULL CHECK (kind IN ('turn', 'user', 'assistant', 'compaction', 'error', 'edit', 'fold', 'trunc', 'tool', 'outline')),
		    turn_index   INTEGER NOT NULL,
		    line_start   INTEGER NOT NULL,
		    line_end     INTEGER,
		    label        TEXT    NOT NULL DEFAULT '',
		    severity     TEXT    NOT NULL DEFAULT '',
		    payload_json TEXT    NOT NULL DEFAULT '{}',
		    PRIMARY KEY (agent_type, session_id, revision, cols, position_key),
		    FOREIGN KEY (agent_type, session_id, revision, cols)
		        REFERENCES session_position_caches(agent_type, session_id, revision, cols)
		        ON DELETE CASCADE
		)`,
			`CREATE INDEX IF NOT EXISTS idx_session_positions_lookup
		    ON session_positions(agent_type, session_id, revision, cols, line_start)`,
		}
		for _, stmt := range stmts {
			if _, err := tx.Exec(stmt); err != nil {
				_ = tx.Rollback()
				return fmt.Errorf("v39 rebuild position caches: %w", err)
			}
		}
		if err := tx.Commit(); err != nil {
			return fmt.Errorf("v39 commit: %w", err)
		}
	}

	_, err = conn.Exec(
		`INSERT OR IGNORE INTO schema_migrations(version) VALUES (?)`,
		currentSchemaVersion,
	)
	return err
}

// normalizePathFormProjects rewrites sessions.project values that look like
// absolute filesystem paths into their last path component. Repository slugs
// (owner/repo) and already-short names are left alone.
//
// Partial-schema upgrade fixtures (and very old DBs mid-migration) may lack
// the project column; skip rather than failing Open for unrelated tables.
func normalizePathFormProjects(conn *sql.DB) error {
	hasProject, err := tableHasColumn(context.Background(), conn, "sessions", "project")
	if err != nil {
		return err
	}
	if !hasProject {
		return nil
	}

	rows, err := conn.Query(`
		SELECT agent_type, id, project FROM sessions
		 WHERE project LIKE '/%'
		    OR project LIKE '~/%'
		    OR project = '~'
		    OR project LIKE '_:\%'
		    OR project LIKE '_:/%'
		    OR project LIKE '\\%'
		    OR project LIKE '//%'`)
	if err != nil {
		return err
	}
	defer rows.Close()

	type hit struct {
		agent, id, project string
	}
	var hits []hit
	for rows.Next() {
		var h hit
		if err := rows.Scan(&h.agent, &h.id, &h.project); err != nil {
			return err
		}
		hits = append(hits, h)
	}
	if err := rows.Err(); err != nil {
		return err
	}

	updated := 0
	for _, h := range hits {
		base := pathFormProjectBasename(h.project)
		if base == "" || base == h.project {
			continue
		}
		res, err := conn.Exec(
			`UPDATE sessions SET project = ? WHERE agent_type = ? AND id = ? AND project = ?`,
			base, h.agent, h.id, h.project,
		)
		if err != nil {
			return err
		}
		n, _ := res.RowsAffected()
		updated += int(n)
	}
	if updated > 0 {
		log.Printf("[migrate] v33: normalized %d path-form project name(s)", updated)
	}
	return nil
}

// pathFormProjectBasename returns the last component of a filesystem-looking
// project string. Separators / and \ are both accepted so Windows-shaped
// values recorded on another host still reduce to a short name.
func pathFormProjectBasename(project string) string {
	s := strings.TrimSpace(project)
	if s == "" {
		return ""
	}
	s = strings.ReplaceAll(s, `\`, "/")
	s = strings.TrimRight(s, "/")
	if s == "" {
		return ""
	}
	if i := strings.LastIndex(s, "/"); i >= 0 {
		return s[i+1:]
	}
	return s
}

// hasInsightColumn reports whether the ai_generations rows from a
// PRAGMA table_info result include source_fingerprint. Gating on a real column
// (not the version row) makes the migration self-healing and concurrency-safe:
// a version number can be written even when an ALTER lost a lock race, but the
// physical column cannot lie.
func hasInsightColumn(rows *sql.Rows) bool {
	defer rows.Close()
	for rows.Next() {
		var cid int
		var name, typ string
		var notnull, pk int
		var dflt any
		if rows.Scan(&cid, &name, &typ, &notnull, &dflt, &pk) == nil && name == "source_fingerprint" {
			return true
		}
	}
	return false
}

func tableHasColumn(ctx context.Context, q interface {
	QueryContext(context.Context, string, ...any) (*sql.Rows, error)
}, table, column string) (bool, error) {
	rows, err := q.QueryContext(ctx, `PRAGMA table_info(`+table+`)`)
	if err != nil {
		return false, err
	}
	defer rows.Close()
	for rows.Next() {
		var cid int
		var name, typ string
		var notnull, pk int
		var dflt any
		if rows.Scan(&cid, &name, &typ, &notnull, &dflt, &pk) == nil && name == column {
			return true, nil
		}
	}
	return false, rows.Err()
}

// dedupeLLMProviderModelIDs rewrites every non-first row that shares a model_id
// so a UNIQUE index can be created. The lowest id for each model_id is kept.
func dedupeLLMProviderModelIDs(conn *sql.DB) error {
	rows, err := conn.Query(
		`SELECT id, model_id FROM llm_providers ORDER BY id`)
	if err != nil {
		// Table may not exist on very old DBs that never created providers.
		if strings.Contains(err.Error(), "no such table") {
			return nil
		}
		return err
	}
	defer rows.Close()

	type row struct {
		id      int64
		modelID string
	}
	var all []row
	for rows.Next() {
		var r row
		if err := rows.Scan(&r.id, &r.modelID); err != nil {
			return err
		}
		all = append(all, r)
	}
	if err := rows.Err(); err != nil {
		return err
	}

	seen := map[string]int64{} // model_id -> first id
	for _, r := range all {
		if first, ok := seen[r.modelID]; ok {
			// Disambiguate: keep original token visible, append ~id.
			newID := fmt.Sprintf("%s~%d", r.modelID, r.id)
			// Extremely unlikely collision with another rewritten id; loop-safe.
			for {
				if _, clash := seen[newID]; !clash {
					break
				}
				newID = fmt.Sprintf("%s~%d", newID, r.id)
			}
			if _, err := conn.Exec(
				`UPDATE llm_providers SET model_id = ? WHERE id = ?`, newID, r.id,
			); err != nil {
				return err
			}
			seen[newID] = r.id
			_ = first
		} else {
			seen[r.modelID] = r.id
		}
	}
	return nil
}

func migrateModelProviderV19(conn *sql.DB) (retErr error) {
	ctx := context.Background()
	sessionsOK, _ := tableHasColumn(ctx, conn, "sessions", "model_provider")
	bookmarksOK, _ := tableHasColumn(ctx, conn, "bookmarked_sessions", "model_provider")
	if sessionsOK && bookmarksOK {
		return nil
	}

	c, err := conn.Conn(ctx)
	if err != nil {
		return fmt.Errorf("v19 pin connection: %w", err)
	}
	defer c.Close()

	if _, err := c.ExecContext(ctx, `BEGIN IMMEDIATE`); err != nil {
		return fmt.Errorf("v19 begin immediate: %w", err)
	}
	committed := false
	defer func() {
		if !committed {
			c.ExecContext(ctx, `ROLLBACK`)
		}
	}()

	for _, table := range []string{"sessions", "bookmarked_sessions"} {
		hasColumn, err := tableHasColumn(ctx, c, table, "model_provider")
		if err != nil {
			return fmt.Errorf("v19 check %s.model_provider: %w", table, err)
		}
		if hasColumn {
			continue
		}
		if _, err := c.ExecContext(ctx, `ALTER TABLE `+table+` ADD COLUMN model_provider TEXT NOT NULL DEFAULT ''`); err != nil && !strings.Contains(err.Error(), "duplicate column name") {
			return fmt.Errorf("v19 add %s.model_provider: %w", table, err)
		}
		if table == "sessions" {
			if _, err := c.ExecContext(ctx, `DELETE FROM index_watermarks`); err != nil {
				return fmt.Errorf("v19 clear watermarks: %w", err)
			}
		}
	}

	if _, err := c.ExecContext(ctx, `COMMIT`); err != nil {
		return fmt.Errorf("v19 commit: %w", err)
	}
	committed = true
	return nil
}

// migrateAIGenerationsV17 rebuilds ai_generations to add the 'insight' kind and
// the freshness columns, preserving every existing row (id, content, metadata,
// provider/model, timestamps). The rebuild runs inside one BEGIN IMMEDIATE
// transaction on a single pinned connection: the immediate write lock (bounded
// by the DSN busy_timeout) serializes concurrent instances instead of
// dead-locking two deferred readers, a mid-way failure rolls the whole thing
// back to the working old table, and re-checking the real schema under the lock
// lets a process that lost the race no-op instead of rebuilding twice.
func migrateAIGenerationsV17(conn *sql.DB) (retErr error) {
	// Fast path: fresh DB or already migrated — no lock needed.
	if rows, err := conn.Query(`PRAGMA table_info(ai_generations)`); err == nil {
		if hasInsightColumn(rows) {
			return nil
		}
	}

	ctx := context.Background()
	c, err := conn.Conn(ctx)
	if err != nil {
		return fmt.Errorf("v17 pin connection: %w", err)
	}
	defer c.Close()

	if _, err := c.ExecContext(ctx, `BEGIN IMMEDIATE`); err != nil {
		return fmt.Errorf("v17 begin immediate: %w", err)
	}
	committed := false
	defer func() {
		if !committed {
			c.ExecContext(ctx, `ROLLBACK`)
		}
	}()

	// Re-check under the write lock: another instance may have rebuilt the
	// table between the fast-path check and acquiring the lock.
	rows, err := c.QueryContext(ctx, `PRAGMA table_info(ai_generations)`)
	if err != nil {
		return fmt.Errorf("v17 recheck schema: %w", err)
	}
	if hasInsightColumn(rows) {
		if _, err := c.ExecContext(ctx, `COMMIT`); err != nil {
			return fmt.Errorf("v17 commit noop: %w", err)
		}
		committed = true
		return nil
	}

	var before int
	if err := c.QueryRowContext(ctx, `SELECT COUNT(*) FROM ai_generations`).Scan(&before); err != nil {
		return fmt.Errorf("v17 count old rows: %w", err)
	}

	stmts := []string{
		`CREATE TABLE ai_generations_new (
		    id                 INTEGER PRIMARY KEY AUTOINCREMENT,
		    kind               TEXT NOT NULL CHECK (kind IN ('summary', 'title', 'handoff', 'insight')),
		    agent_type         TEXT NOT NULL,
		    session_id         TEXT NOT NULL,
		    provider_name      TEXT NOT NULL DEFAULT '',
		    model_id           TEXT NOT NULL DEFAULT '',
		    content            TEXT NOT NULL,
		    metadata           TEXT NOT NULL DEFAULT '',
		    source_revision    INTEGER NOT NULL DEFAULT 0,
		    prompt_version     TEXT NOT NULL DEFAULT '',
		    source_fingerprint TEXT NOT NULL DEFAULT '',
		    created_at         TEXT NOT NULL DEFAULT (datetime('now'))
		)`,
		// Explicit column list preserves ids and existing default semantics; the
		// three new columns take their table defaults for old rows.
		`INSERT INTO ai_generations_new
		    (id, kind, agent_type, session_id, provider_name, model_id, content, metadata, created_at)
		 SELECT id, kind, agent_type, session_id, provider_name, model_id, content, metadata, created_at
		 FROM ai_generations`,
		`DROP TABLE ai_generations`,
		`ALTER TABLE ai_generations_new RENAME TO ai_generations`,
		`CREATE INDEX IF NOT EXISTS idx_ai_generations_session
		    ON ai_generations(agent_type, session_id, kind)`,
	}
	for _, s := range stmts {
		if _, err := c.ExecContext(ctx, s); err != nil {
			return fmt.Errorf("v17 rebuild step failed (rolled back): %w", err)
		}
	}

	var after int
	if err := c.QueryRowContext(ctx, `SELECT COUNT(*) FROM ai_generations`).Scan(&after); err != nil {
		return fmt.Errorf("v17 count new rows: %w", err)
	}
	if after != before {
		return fmt.Errorf("v17 row count mismatch: before=%d after=%d (rolled back)", before, after)
	}
	if _, err := c.ExecContext(ctx, `COMMIT`); err != nil {
		return fmt.Errorf("v17 commit: %w", err)
	}
	committed = true
	return nil
}

func migrateSessionToolPaths(conn *sql.DB) error {
	tx, err := conn.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	versionResult, err := tx.Exec(`INSERT OR IGNORE INTO schema_migrations(version) VALUES (47)`)
	if err != nil {
		return fmt.Errorf("record tool-path migration: %w", err)
	}
	applied, err := versionResult.RowsAffected()
	if err != nil {
		return err
	}
	if _, err := tx.Exec(`
			CREATE TABLE IF NOT EXISTS session_tool_paths (
				agent_type TEXT NOT NULL,
				session_id TEXT NOT NULL,
				ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
				path TEXT NOT NULL,
				basename TEXT NOT NULL,
				previous_path TEXT NOT NULL DEFAULT '',
				operation TEXT NOT NULL CHECK (operation IN ('create','modify','delete','rename','read')),
				tool_name TEXT NOT NULL DEFAULT '',
				tool_call_id TEXT NOT NULL DEFAULT '',
				turn_index INTEGER NOT NULL DEFAULT 0,
				PRIMARY KEY (agent_type, session_id, ordinal),
				FOREIGN KEY (agent_type, session_id) REFERENCES sessions(agent_type, id) ON DELETE CASCADE,
				CHECK (path <> '')
			);
			CREATE INDEX IF NOT EXISTS idx_session_tool_paths_basename ON session_tool_paths(basename);
			CREATE INDEX IF NOT EXISTS idx_session_tool_paths_path ON session_tool_paths(path);
		`); err != nil {
		return fmt.Errorf("v47 session tool paths: %w", err)
	}
	if applied > 0 {
		if _, err := tx.Exec(`DELETE FROM index_watermarks WHERE EXISTS (
			SELECT 1 FROM sessions WHERE sessions.agent_type = index_watermarks.agent_type
			AND sessions.id = index_watermarks.session_id
		)`); err != nil {
			return fmt.Errorf("schedule tool-path backfill: %w", err)
		}
	}
	return tx.Commit()
}
