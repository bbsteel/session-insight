# Antigravity (`agy`) storage research

Validated against local Google Antigravity Desktop (Antigravity 2.0),
Antigravity CLI (`agy`), and Antigravity IDE installations on Linux, plus
synthetic fixtures shaped from their persisted session files.

## Persistence and identity

Antigravity surfaces store session data in **separate `appDataDir` roots** under
`~/.gemini/` using the same on-disk schema:

- Antigravity Desktop (2.0): `~/.gemini/antigravity/`
- Antigravity CLI (`agy`): `~/.gemini/antigravity-cli/`
- Antigravity IDE: `~/.gemini/antigravity-ide/`

Environment overrides for discovery:

- `AGY_DATA_DIRS`: OS path-list separated list of `appDataDir` directories
- `AGY_HOME`: single `appDataDir` override

Each `appDataDir` contains:

- `brain/<conversation-id>/.system_generated/logs/transcript_full.jsonl` —
  primary plaintext JSONL transcript with full step payloads, thinking,
  `tool_calls`, `model`, and disjoint token counters.
- `brain/<conversation-id>/.system_generated/logs/transcript.jsonl` — compact
  companion transcript that may record `truncated_fields`.
- `conversations/<conversation-id>.db` (+ `-wal`/`-shm`) — per-conversation
  SQLite/protobuf trajectory store (present even for 0-step sessions before a
  JSONL transcript exists).
- `annotations/<conversation-id>.pbtxt` — per-conversation text-proto metadata
  (e.g. `title:"..."`).
- `conversation_summaries.db` — root-level SQLite summary index (`title`,
  `preview`, `workspace_uris`, `status`, `source`, `parent_conversation_id`,
  `last_modified_time`, `app_data_dir`) plus FTS5 tables.
- `presence/<conversation-id>.lock` — 0-byte `flock` rendezvous file.

### Cross-surface indexing behavior

Desktop and CLI do **not** share physical session directories: `agy conversations list`
only lists sessions under `~/.gemini/antigravity-cli/`, and `agy --conversation <id>`
resumes CLI sessions. However, Desktop's `~/.gemini/antigravity/conversation_summaries.db`
indexes CLI conversations (`source = CORTEX_TRAJECTORY_SOURCE_CLI`) while their
actual `brain/<id>/` and `conversations/<id>.db` files remain in
`~/.gemini/antigravity-cli/`.

The `agy` adapter scans all discovered roots, attributes each conversation to
the root physically owning its `brain/<id>` or `conversations/<id>.db` files,
and never fabricates phantom sessions from cross-surface summary rows alone.

## Event mapping

Each JSONL line in `transcript_full.jsonl` is a step object with `step_index`,
`source` (`USER_EXPLICIT`, `MODEL`, `SYSTEM`), `type`, `status`, `created_at`,
and type-specific fields:

- `USER_INPUT`: starts a turn (`TurnBoundary` + `UserPrompt`). Prompt text is
  extracted from `<USER_REQUEST>...</USER_REQUEST>` when present so metadata
  wrappers (`<ADDITIONAL_METADATA>`, `<USER_SETTINGS_CHANGE>`) do not pollute
  sidebar previews or user-message navigation. Referenced `@[ITEM]` mentions
  declared in `<ADDITIONAL_METADATA>` (`@[Quote] is a [Text Block]:`,
  `@[path] is a [File]:`, etc.) are expanded in order into the prompt text so
  quoted blocks and file paths remain readable and searchable.
- `PLANNER_RESPONSE`: records `model`, optional `thinking`, optional `content`,
  optional `tool_calls` (`[{name, args}]`), and token counters.
  - Observed token progression confirms `input_tokens` (uncached input) and
    `cache_read_tokens` are disjoint (`input_tokens + cache_read_tokens` of
    step N matches `cache_read_tokens` of step N+1). Both plus `output_tokens`
    map directly onto SessionInsight's canonical disjoint `TokenUsage` buckets
    and `PeakContextTokens`.
  - Missing `input_tokens` or `output_tokens` marks billing precision as
    `missing` rather than inventing zeros.
  - `run_command` arguments copy `CommandLine` onto `ToolInput["command"]` so
    shared PR/MR creation extraction works without agent-type special cases.
  - `edit_file` arguments copy `Path`/`Target`/`Replacement` onto
    `file_path`/`old_string`/`new_string` so shared `model.ExtractEditCalls`
    renders diffs.
- `GENERIC`: pairs FIFO with pending `PLANNER_RESPONSE.tool_calls` via
  `ParentEventID`/`ToolCallID`. Leading `Created At:` / `Completed At:` lines
  yield exact `DurationMs` and are stripped from `Stdout`. `run_command` output
  matching `Command exited with code N.` sets `ExitCode` and `command_failed`
  for nonzero exits.
- `SYSTEM_MESSAGE` / `ERROR_MESSAGE`: emitted as `SystemMessage` events (never
  as `UserPrompt`); `ERROR_MESSAGE` increments turn `ErrorCount`.

Sessions with only `conversations/<id>.db` (0 steps, no JSONL yet) load as
`metadata_only` with zero turns and `nil` billing. Malformed/truncated tails,
compact `transcript.jsonl` records carrying `truncated_fields`, or unmatched
tool calls produce completeness warnings and `degraded` provenance.

## Sources, privacy, and operation boundaries

- Per-session provenance (`sources.go`) lists `transcript_full.jsonl` as
  `primary_transcript` (falling back to `transcript.jsonl`, or
  `conversations/<id>.db` for 0-step metadata-only sessions), companion
  `transcript.jsonl` as `snapshot`, and per-session `annotations/<id>.pbtxt` /
  `conversations/<id>.db` as `metadata`.
- Global stores (`conversation_summaries.db`, `agyhub_summaries_proto.pb`,
  `jetbox_summaries_proto.pb`, `history.jsonl`, `settings.json`) and runtime
  locks (`presence/<id>.lock`) are excluded from per-session source lists.
- **Resume**: `agy --conversation {id}` (with `--model` and unsafe
  `--dangerously-skip-permissions`) is enabled via `ResumeID` for CLI-owned
  sessions (`antigravity-cli`). Desktop and IDE sessions leave `ResumeID` empty
  so session-level capability resolution reports `missing (resume_id_missing)`.
- **Subtasks**: marked `unsupported` (`adapter_not_implemented`) until verified
  subagent parent/child transcript fixtures are captured.
- **Delete / Terminate**: marked `unsupported` — safe deletion requires
  reconciling `conversation_summaries.db`, FTS5 indexes, cross-surface summary
  rows, and desktop/daemon locks; `presence/<id>.lock` does not store a PID.

## Platform verification

- Verified on Linux against live Antigravity Desktop and `agy` CLI stores plus
  portable synthetic fixtures (`testdata/`).
- macOS and Windows default paths and `file://` workspace URI handling are
  implemented via Go path/URL APIs (`os.UserHomeDir`, `filepath.FromSlash`) but
  have not been verified on native macOS/Windows hosts yet.
