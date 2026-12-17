package db

import (
	"context"
	"database/sql"
	"fmt"
)

// v46SchemaObjects indexes the path and display-number columns that unified
// search reads. The tables themselves are owned by earlier versions; this
// migration only adds lookup indexes, so no table rebuild or trigger change is
// required and partially created objects are repaired idempotently.
var v46SchemaObjects = []v34SchemaObject{
	{kind: "index", name: "idx_session_git_files_display_path", ddl: `CREATE INDEX idx_session_git_files_display_path ON session_git_files(display_path)`},
	{kind: "index", name: "idx_change_request_files_display_path", ddl: `CREATE INDEX idx_change_request_files_display_path ON change_request_files(display_path)`},
	{kind: "index", name: "idx_change_request_snapshots_display_number", ddl: `CREATE INDEX idx_change_request_snapshots_display_number ON change_request_snapshots(change_id, display_number)`},
}

func migrateGitAssociationV46(conn *sql.DB) error {
	ctx := context.Background()
	complete, err := inspectV46Schema(ctx, conn)
	if err != nil {
		return err
	}
	versioned, err := schemaVersionExists(ctx, conn, 46)
	if err != nil {
		return fmt.Errorf("v46 inspect version: %w", err)
	}
	if complete && versioned {
		return nil
	}
	c, err := conn.Conn(ctx)
	if err != nil {
		return fmt.Errorf("v46 pin connection: %w", err)
	}
	defer c.Close()
	if _, err := c.ExecContext(ctx, `BEGIN IMMEDIATE`); err != nil {
		return fmt.Errorf("v46 begin immediate: %w", err)
	}
	committed := false
	defer func() {
		if !committed {
			_, _ = c.ExecContext(ctx, `ROLLBACK`)
		}
	}()
	for _, object := range v46SchemaObjects {
		exists, err := schemaObjectExists(ctx, c, object)
		if err != nil {
			return fmt.Errorf("v46 inspect %s: %w", object.name, err)
		}
		if !exists {
			if _, err := c.ExecContext(ctx, object.ddl); err != nil {
				return fmt.Errorf("v46 create %s: %w", object.name, err)
			}
		}
	}
	if complete, err = inspectV46Schema(ctx, c); err != nil {
		return err
	}
	if !complete {
		return fmt.Errorf("v46 physical schema remained incomplete after migration")
	}
	if _, err := c.ExecContext(ctx, `INSERT OR IGNORE INTO schema_migrations(version) VALUES (46)`); err != nil {
		return fmt.Errorf("v46 record version: %w", err)
	}
	if _, err := c.ExecContext(ctx, `COMMIT`); err != nil {
		return fmt.Errorf("v46 commit: %w", err)
	}
	committed = true
	return nil
}

func inspectV46Schema(ctx context.Context, q schemaQueryer) (bool, error) {
	for _, object := range v46SchemaObjects {
		exists, err := schemaObjectExists(ctx, q, object)
		if err != nil {
			return false, fmt.Errorf("v46 inspect %s: %w", object.name, err)
		}
		if !exists {
			return false, nil
		}
	}
	return true, nil
}
