package agy

import (
	"context"
	"database/sql"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/bbsteel/session-insight/internal/changeevidence"
	"github.com/bbsteel/session-insight/internal/model"
	"github.com/bbsteel/session-insight/internal/reader/adaptertest"
	"github.com/bbsteel/session-insight/internal/reader/capability"
	"github.com/bbsteel/session-insight/internal/reader/readerr"
	_ "github.com/mattn/go-sqlite3"
)

const (
	basicID = "aaaaaaaa-1111-2222-3333-444444444444"
	toolsID = "bbbbbbbb-1111-2222-3333-444444444444"
)

func readTestdata(t *testing.T, name string) string {
	t.Helper()
	b, err := os.ReadFile(filepath.Join("testdata", name))
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func installTranscript(t *testing.T, root, id, filename, body string) string {
	t.Helper()
	path := filepath.Join(root, "brain", id, ".system_generated", "logs", filename)
	adaptertest.MustWrite(t, path, body)
	return path
}

func writeSummariesDB(t *testing.T, root string, rows []summaryRecord) {
	t.Helper()
	dbPath := filepath.Join(root, "conversation_summaries.db")
	db, err := sql.Open("sqlite3", dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	_, err = db.Exec(`
		CREATE TABLE conversation_summaries (
			conversation_id text PRIMARY KEY,
			title text NOT NULL DEFAULT "",
			preview text NOT NULL DEFAULT "",
			step_count integer NOT NULL DEFAULT 0,
			last_modified_time datetime NOT NULL DEFAULT "",
			workspace_uris text NOT NULL DEFAULT "",
			status text NOT NULL DEFAULT "",
			source text NOT NULL DEFAULT "",
			parent_conversation_id text NOT NULL DEFAULT "",
			app_data_dir text NOT NULL DEFAULT ""
		);
	`)
	if err != nil {
		t.Fatal(err)
	}
	for _, r := range rows {
		mod := ""
		if !r.LastModifiedTime.IsZero() {
			mod = r.LastModifiedTime.UTC().Format("2006-01-02T15:04:05Z")
		}
		_, err := db.Exec(`
			INSERT INTO conversation_summaries (
				conversation_id, title, preview, step_count, last_modified_time,
				workspace_uris, status, source, parent_conversation_id, app_data_dir
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`, r.ConversationID, r.Title, r.Preview, r.StepCount, mod,
			r.WorkspaceURIs, r.Status, r.Source, r.ParentConversationID, r.AppDataDir)
		if err != nil {
			t.Fatal(err)
		}
	}
}

func TestAgyConformanceAndEvidence(t *testing.T) {
	newBasicReader := func(t *testing.T) adaptertest.Reader {
		root := filepath.Join(t.TempDir(), "antigravity-cli")
		installTranscript(t, root, basicID, "transcript_full.jsonl", readTestdata(t, "basic.jsonl"))
		return New(root)
	}
	newToolsReader := func(t *testing.T) adaptertest.Reader {
		root := filepath.Join(t.TempDir(), "antigravity-cli")
		installTranscript(t, root, toolsID, "transcript_full.jsonl", readTestdata(t, "tools.jsonl"))
		adaptertest.MustWrite(t, filepath.Join(root, "annotations", toolsID+".pbtxt"), `title:"Update a.go"`)
		return New(root)
	}

	adaptertest.RunFull(t, adaptertest.FullConfig{
		Config: adaptertest.Config{
			Capabilities: Capabilities(),
			NewReader:    newBasicReader,
			Expect: adaptertest.Expectations{
				SessionCount: 1,
				SessionIDs:   []string{basicID},
			},
		},
		Evidence: []adaptertest.EvidenceCase{
			{
				Scenario:  "tokens-tools-diff-resume",
				Synthetic: true,
				Sanitized: true,
				Covers: []capability.CapabilityID{
					capability.CapabilityTokens,
					capability.CapabilityToolResults,
					capability.CapabilityDiff,
					capability.CapabilityResume,
				},
				NewReader: newToolsReader,
				Assert: func(t *testing.T, r adaptertest.Reader) {
					// Step 1: 120 in, 0 cache, 45 out
					// Step 6: 50 in, 160 cache, 35 out
					// Step 8: 30 in, 210 cache, 20 out
					// Totals: prompt=200, cache_read=370, completion=100; peak context=240.
					adaptertest.AssertTokens(t, r, adaptertest.TokenExpect{
						SessionID:             toolsID,
						RequireNonNilBilling:  true,
						RequireExactPrecision: true,
						ExactPrompt:           adaptertest.Int64(200),
						ExactCompletion:       adaptertest.Int64(100),
						ExactCacheRead:        adaptertest.Int64(370),
						PresentInput:          model.PresenceExact,
						PresentOutput:         model.PresenceExact,
						PresentCacheRead:      model.PresenceExact,
					})
					adaptertest.AssertToolResults(t, r, adaptertest.ToolResultsExpect{
						SessionID:      toolsID,
						MinPairs:       3,
						RequireSuccess: true,
						RequireFailure: true,
					})
					adaptertest.AssertDiff(t, r, adaptertest.DiffExpect{
						SessionID:   toolsID,
						FilePathSub: "a.go",
						OldSub:      "func foo() {}",
						NewSub:      "func bar() {}",
					})
					adaptertest.AssertResume(t, r, adaptertest.ResumeExpect{
						SessionID: toolsID,
						ExactID:   toolsID,
					})

					detail, err := r.GetSession(toolsID)
					if err != nil {
						t.Fatal(err)
					}
					adaptertest.AssertProvenanceComplete(t, detail, Capabilities())
					if detail.Name != "Update a.go" {
						t.Errorf("name=%q want %q", detail.Name, "Update a.go")
					}
					if detail.PeakContextTokens != 240 {
						t.Errorf("peak_context=%d want 240", detail.PeakContextTokens)
					}
					if detail.Turns[0].UserMessage != "Update a.go and run tests" {
						t.Errorf("user_message=%q", detail.Turns[0].UserMessage)
					}

					// Verify shared PR creation evidence extraction works on run_command.
					events, err := r.GetRenderEvents(toolsID)
					if err != nil {
						t.Fatal(err)
					}
					prs := changeevidence.ExtractCreationEvidence(events, "sha256:test")
					if len(prs) != 1 || prs[0].Reference.NormalizedURL != "https://github.com/example/demo/pull/42" || prs[0].CommandKind != changeevidence.CommandGitHubCLI {
						t.Fatalf("PR creation evidence=%+v", prs)
					}

					ansi, err := r.RenderANSI(toolsID, 100)
					if err != nil {
						t.Fatal(err)
					}
					for _, want := range []string{"Update a.go and run tests", "FAIL: example test", "Updated a.go and opened PR #42."} {
						if !strings.Contains(ansi, want) {
							t.Errorf("RenderANSI missing %q", want)
						}
					}
				},
			},
			{
				Scenario:  "realtime-append",
				Synthetic: true,
				Sanitized: true,
				Covers:    []capability.CapabilityID{capability.CapabilityRealtime},
				NewReader: newBasicReader,
				Assert: func(t *testing.T, r adaptertest.Reader) {
					ar := r.(*Reader)
					loc, _, err := ar.sessionLocation(basicID)
					if err != nil {
						t.Fatal(err)
					}
					marker := "realtime-agy-follow-up"
					adaptertest.AssertRealtimeStableThenMutate(t, r, basicID, func(t *testing.T) {
						f, err := os.OpenFile(loc.primaryPath, os.O_APPEND|os.O_WRONLY, 0)
						if err != nil {
							t.Fatal(err)
						}
						defer f.Close()
						_, _ = f.WriteString(`{"step_index":4,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","created_at":"2026-01-10T10:01:00Z","content":"<USER_REQUEST>\n` + marker + `\n</USER_REQUEST>"}` + "\n")
					}, adaptertest.RealtimeExpect{ContentMarker: marker})
				},
			},
		},
	})
}

func TestMultiRootDesktopCLIAndIDESharedIndexDeduplication(t *testing.T) {
	base := t.TempDir()
	desktopRoot := filepath.Join(base, "antigravity")
	cliRoot := filepath.Join(base, "antigravity-cli")
	ideRoot := filepath.Join(base, "antigravity-ide")

	desktopID := "dddddddd-1111-2222-3333-444444444444"
	cliID := "cccccccc-1111-2222-3333-444444444444"
	ideID := "eeeeeeee-1111-2222-3333-444444444444"
	emptyCLIID := "00000000-1111-2222-3333-444444444444"

	installTranscript(t, desktopRoot, desktopID, "transcript_full.jsonl", readTestdata(t, "basic.jsonl"))
	installTranscript(t, cliRoot, cliID, "transcript_full.jsonl", readTestdata(t, "basic.jsonl"))
	installTranscript(t, ideRoot, ideID, "transcript_full.jsonl", readTestdata(t, "basic.jsonl"))
	// 0-step CLI session with only conversations/<id>.db (no transcript yet).
	adaptertest.MustWrite(t, filepath.Join(cliRoot, "conversations", emptyCLIID+".db"), "empty-db")

	// Desktop's conversation_summaries.db indexes BOTH desktop and CLI sessions,
	// matching real Antigravity behavior. CLI's summary DB indexes only CLI sessions.
	writeSummariesDB(t, desktopRoot, []summaryRecord{
		{
			ConversationID: desktopID,
			Title:          "Desktop Task",
			WorkspaceURIs:  `["file:///workspace/desktop-proj/"]`,
			AppDataDir:     "antigravity",
		},
		{
			ConversationID: cliID,
			Title:          "CLI Task Indexed By Desktop",
			WorkspaceURIs:  `["file:///workspace/cli-proj"]`,
			Source:         "CORTEX_TRAJECTORY_SOURCE_CLI",
			AppDataDir:     "antigravity",
		},
	})
	writeSummariesDB(t, cliRoot, []summaryRecord{
		{
			ConversationID: cliID,
			Title:          "CLI Task",
			WorkspaceURIs:  `["file:///workspace/cli-proj"]`,
			AppDataDir:     "antigravity-cli",
		},
		{
			ConversationID: emptyCLIID,
			Title:          "Empty CLI Session",
			WorkspaceURIs:  `["file:///workspace/empty-proj"]`,
			AppDataDir:     "antigravity-cli",
		},
	})

	r := New(desktopRoot, cliRoot, ideRoot)
	sessions, complete, err := r.ListSessionsDetailed()
	if err != nil {
		t.Fatal(err)
	}
	if !complete {
		t.Fatal("expected complete listing")
	}
	if len(sessions) != 4 {
		t.Fatalf("sessions=%d want 4: %+v", len(sessions), sessions)
	}

	// Desktop session: no CLI ResumeID, CWD decoded from workspace_uris.
	desktopDetail, err := r.GetSession(desktopID)
	if err != nil {
		t.Fatal(err)
	}
	if desktopDetail.ResumeID != "" {
		t.Errorf("desktop ResumeID=%q want empty", desktopDetail.ResumeID)
	}
	if desktopDetail.Name != "Desktop Task" || desktopDetail.Project != "desktop-proj" {
		t.Errorf("desktop meta name=%q project=%q cwd=%q", desktopDetail.Name, desktopDetail.Project, desktopDetail.CWD)
	}

	// CLI session: CLI root summary wins, ResumeID == cliID.
	cliDetail, err := r.GetSession(cliID)
	if err != nil {
		t.Fatal(err)
	}
	if cliDetail.ResumeID != cliID {
		t.Errorf("cli ResumeID=%q want %q", cliDetail.ResumeID, cliID)
	}
	if cliDetail.Name != "CLI Task" || cliDetail.Project != "cli-proj" {
		t.Errorf("cli meta name=%q project=%q", cliDetail.Name, cliDetail.Project)
	}

	// IDE session: no CLI ResumeID.
	ideDetail, err := r.GetSession(ideID)
	if err != nil {
		t.Fatal(err)
	}
	if ideDetail.ResumeID != "" {
		t.Errorf("ide ResumeID=%q want empty", ideDetail.ResumeID)
	}

	// 0-step CLI session: metadata_only, 0 turns, nil billing.
	emptyDetail, err := r.GetSession(emptyCLIID)
	if err != nil {
		t.Fatal(err)
	}
	adaptertest.AssertProvenanceDegradedOrUnsupported(t, emptyDetail, Capabilities())
	if emptyDetail.Provenance.State != model.RecordMetadataOnly {
		t.Errorf("empty state=%s want metadata_only", emptyDetail.Provenance.State)
	}
	if len(emptyDetail.Turns) != 0 || emptyDetail.Billing != nil {
		t.Errorf("empty session fabricated turns/billing: %+v", emptyDetail)
	}
}

func TestInterruptedMalformedAndCompactFallback(t *testing.T) {
	t.Run("interrupted", func(t *testing.T) {
		root := filepath.Join(t.TempDir(), "antigravity")
		installTranscript(t, root, basicID, "transcript_full.jsonl", readTestdata(t, "interrupted.jsonl"))
		detail, err := New(root).GetSession(basicID)
		if err != nil {
			t.Fatal(err)
		}
		adaptertest.AssertProvenanceDegradedOrUnsupported(t, detail, Capabilities())
		if detail.Provenance.State != model.RecordDegraded {
			t.Fatalf("state=%s want degraded", detail.Provenance.State)
		}
		if detail.Billing != nil {
			t.Fatalf("interrupted session without tokens should have nil billing, got %+v", detail.Billing)
		}
	})

	t.Run("malformed-tail", func(t *testing.T) {
		root := filepath.Join(t.TempDir(), "antigravity")
		installTranscript(t, root, basicID, "transcript_full.jsonl", readTestdata(t, "basic.jsonl")+`{"step_index":99,"type":`)
		detail, err := New(root).GetSession(basicID)
		if err != nil {
			t.Fatal(err)
		}
		adaptertest.AssertProvenanceDegradedOrUnsupported(t, detail, Capabilities())
		if detail.Provenance.State != model.RecordDegraded {
			t.Fatalf("state=%s want degraded", detail.Provenance.State)
		}
		if detail.Billing == nil || detail.Billing.Precision != model.PrecisionMissing {
			t.Fatalf("degraded billing precision=%+v want missing", detail.Billing)
		}
	})

	t.Run("compact-fallback-truncated", func(t *testing.T) {
		root := filepath.Join(t.TempDir(), "antigravity")
		installTranscript(t, root, basicID, "transcript.jsonl", readTestdata(t, "compact.jsonl"))
		detail, err := New(root).GetSession(basicID)
		if err != nil {
			t.Fatal(err)
		}
		adaptertest.AssertProvenanceDegradedOrUnsupported(t, detail, Capabilities())
		if detail.Provenance.State != model.RecordDegraded {
			t.Fatalf("state=%s want degraded", detail.Provenance.State)
		}
	})

	t.Run("source-missing-retains-path", func(t *testing.T) {
		root := filepath.Join(t.TempDir(), "antigravity")
		path := installTranscript(t, root, basicID, "transcript_full.jsonl", readTestdata(t, "basic.jsonl"))
		r := New(root)
		if _, err := r.ListSessions(); err != nil {
			t.Fatal(err)
		}
		if err := os.Remove(path); err != nil {
			t.Fatal(err)
		}
		_, err := r.GetSession(basicID)
		if err == nil {
			t.Fatal("expected error after removal")
		}
		sre, ok := readerr.As(err)
		if !ok || sre.Kind != readerr.SourceMissing {
			t.Fatalf("expected SourceMissing readerr, got %v", err)
		}
		if len(sre.Sources) == 0 || sre.Sources[0].Path != path {
			t.Fatalf("expected missing source path %s, got %+v", path, sre.Sources)
		}
	})
}

func TestIndexSnapshotEnvelope(t *testing.T) {
	root := filepath.Join(t.TempDir(), "antigravity-cli")
	installTranscript(t, root, toolsID, "transcript_full.jsonl", readTestdata(t, "tools.jsonl"))
	r := New(root)
	sessions, err := r.ListSessions()
	if err != nil || len(sessions) != 1 {
		t.Fatalf("ListSessions err=%v count=%d", err, len(sessions))
	}
	env, err := r.ReadIndexSnapshotEnvelope(context.Background(), sessions[0])
	if err != nil {
		t.Fatalf("ReadIndexSnapshotEnvelope: %v", err)
	}
	if env.Detail == nil || len(env.RenderEvents) == 0 {
		t.Fatalf("empty envelope: %+v", env)
	}
	if env.SourceFingerprint.Algorithm != model.SourceFingerprintSHA256 || env.SourceFingerprint.Digest == "" {
		t.Fatalf("bad fingerprint: %+v", env.SourceFingerprint)
	}
	if env.SourceRevision != "sha256:"+env.SourceFingerprint.Digest {
		t.Fatalf("revision=%q mismatch", env.SourceRevision)
	}
}

func TestResolveAppDataDirsOverrides(t *testing.T) {
	d1 := filepath.Join(t.TempDir(), "antigravity")
	d2 := filepath.Join(t.TempDir(), "antigravity-cli")
	if err := os.MkdirAll(d1, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(d2, 0o755); err != nil {
		t.Fatal(err)
	}

	t.Setenv("AGY_DATA_DIRS", strings.Join([]string{d1, d2, filepath.Join(t.TempDir(), "missing")}, string(os.PathListSeparator)))
	t.Setenv("AGY_HOME", "")
	t.Setenv("HOME", "")
	roots, ok := ResolveAppDataDirs()
	if !ok || len(roots) != 2 || roots[0] != d1 || roots[1] != d2 {
		t.Fatalf("AGY_DATA_DIRS roots=%v ok=%v", roots, ok)
	}

	t.Setenv("AGY_DATA_DIRS", "")
	t.Setenv("AGY_HOME", d2)
	roots, ok = ResolveAppDataDirs()
	if !ok || len(roots) != 1 || roots[0] != d2 {
		t.Fatalf("AGY_HOME roots=%v ok=%v", roots, ok)
	}
}

func TestExtractUserPromptResolvesAdditionalMetadataMentions(t *testing.T) {
	t.Run("single-quote", func(t *testing.T) {
		raw := "<USER_REQUEST>\n@[Quote] what does this stand for?\n</USER_REQUEST>\n" +
			"<ADDITIONAL_METADATA>\nThe current local time is: 2026-01-10T10:00:00+08:00.\n\n" +
			"The user has mentioned some items in the form @[ITEM]. Here is extra information about the items that were mentioned by the user, in the order that they appear:\n\n" +
			"@[Quote] is a [Text Block]:\nNDCG@5\n</ADDITIONAL_METADATA>"
		got := extractUserPrompt(raw, nil)
		want := "“NDCG@5” what does this stand for?"
		if got != want {
			t.Fatalf("got %q, want %q", got, want)
		}
	})

	t.Run("multiple-ordered-and-adjacent-quotes", func(t *testing.T) {
		raw := "<USER_REQUEST>\n@[Quote] first reply.@[Quote] second reply.\n</USER_REQUEST>\n" +
			"<ADDITIONAL_METADATA>\nThe user has mentioned some items in the form @[ITEM]. Here is extra information about the items that were mentioned by the user, in the order that they appear:\n\n" +
			"@[Quote] is a [Text Block]:\nalpha\n" +
			"@[Quote] is a [Text Block]:\nbeta\n" +
			"The user's current state is as follows:\nActive Document: tab\n" +
			"</ADDITIONAL_METADATA>"
		got := extractUserPrompt(raw, nil)
		want := "“alpha” first reply. “beta” second reply."
		if got != want {
			t.Fatalf("got %q, want %q", got, want)
		}
	})

	t.Run("multiline-quote-and-file-mention", func(t *testing.T) {
		raw := "<USER_REQUEST>\nReview @[docs/spec.md]\n@[Quote] please simplify\n</USER_REQUEST>\n" +
			"<ADDITIONAL_METADATA>\n" +
			"@[docs/spec.md] is a [File]:\n/workspace/demo/docs/spec.md\n" +
			"@[Quote] is a [Text Block]:\nline one\nline two\n" +
			"</ADDITIONAL_METADATA>"
		got := extractUserPrompt(raw, nil)
		want := "Review /workspace/demo/docs/spec.md\n> line one\n> line two\nplease simplify"
		if got != want {
			t.Fatalf("got %q, want %q", got, want)
		}
	})

	t.Run("resolved-prompt-overrides-raw-summary-preview-for-untitled-session", func(t *testing.T) {
		root := filepath.Join(t.TempDir(), "antigravity")
		id := "52cb042b-0000-0000-0000-000000000001"
		line0 := `{"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","created_at":"2026-01-10T10:00:00Z","content":"<USER_REQUEST>\n@[Quote] explain\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\n@[Quote] is a [Text Block]:\nNDCG@5\n</ADDITIONAL_METADATA>"}` + "\n"
		line1 := `{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-01-10T10:00:01Z","model":"gemini-example-pro","input_tokens":10,"cache_read_tokens":0,"output_tokens":5,"content":"Normalized Discounted Cumulative Gain."}` + "\n"
		installTranscript(t, root, id, "transcript_full.jsonl", line0+line1)
		writeSummariesDB(t, root, []summaryRecord{
			{
				ConversationID: id,
				Title:          "",
				Preview:        "@[Quote] explain",
				AppDataDir:     "antigravity",
			},
		})
		detail, err := New(root).GetSession(id)
		if err != nil {
			t.Fatal(err)
		}
		if detail.Turns[0].UserMessage != "“NDCG@5” explain" {
			t.Fatalf("UserMessage=%q", detail.Turns[0].UserMessage)
		}
		if detail.Name != "“NDCG@5” explain" {
			t.Fatalf("Name=%q want resolved quote", detail.Name)
		}
	})
}

func TestRejectsPathTraversalSessionIDs(t *testing.T) {
	root := filepath.Join(t.TempDir(), "antigravity")
	installTranscript(t, root, basicID, "transcript_full.jsonl", readTestdata(t, "basic.jsonl"))
	r := New(root)

	for _, badID := range []string{"", ".", "..", "../outside", "../../etc/passwd", "nested/id", `nested\id`, "bad\x00id"} {
		_, err := r.GetSession(badID)
		if err == nil {
			t.Fatalf("GetSession(%q) succeeded, want error", badID)
		}
		sre, ok := readerr.As(err)
		if !ok || sre.Kind != readerr.SourceMissing {
			t.Fatalf("GetSession(%q) err=%v, want SourceMissing", badID, err)
		}
	}
}
