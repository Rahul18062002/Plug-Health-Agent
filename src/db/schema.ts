// Plug Health Agent schema, applied at startup (idempotent). Plain SQL types (TEXT, INTEGER, REAL) so a Postgres
// port is a type swap. No raw logs and no customer data: only counts, redacted text and the agent's own notes.
export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS plugs (
  plugin_id       TEXT PRIMARY KEY,
  name            TEXT NOT NULL,
  tier            INTEGER NOT NULL,
  owner_slack_id  TEXT,
  enabled         INTEGER NOT NULL DEFAULT 1,
  last_seen_runs  INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS version_daily (
  date           TEXT NOT NULL,
  plugin_id      TEXT NOT NULL,
  item_type      TEXT NOT NULL,
  item_name      TEXT NOT NULL,
  action_id      TEXT NOT NULL,
  version_id     TEXT NOT NULL,
  version_label  TEXT NOT NULL,
  is_current     INTEGER NOT NULL,
  runs           INTEGER NOT NULL,
  errors         INTEGER NOT NULL,
  error_rate     REAL NOT NULL,
  PRIMARY KEY (date, version_id)
);
CREATE INDEX IF NOT EXISTS version_daily_plugin ON version_daily (plugin_id, date);

CREATE TABLE IF NOT EXISTS memory (
  key         TEXT PRIMARY KEY,
  note        TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  run_id      INTEGER
);

CREATE TABLE IF NOT EXISTS agent_runs (
  id            INTEGER PRIMARY KEY,
  -- date is the LAST day checked; start_date is the first (NULL = the same day); period is the kind of run.
  date          TEXT NOT NULL,
  started_at    TEXT NOT NULL,
  finished_at   TEXT,
  status        TEXT NOT NULL DEFAULT 'running'
                CHECK (status IN ('running', 'completed', 'completed_no_report', 'incomplete', 'failed')),
  dry_run       INTEGER NOT NULL DEFAULT 0,
  fixture       TEXT,
  period        TEXT NOT NULL DEFAULT 'day' CHECK (period IN ('day', 'week', 'month')),
  start_date    TEXT,
  thread_id     TEXT NOT NULL,
  message_id    TEXT,
  followups     INTEGER NOT NULL DEFAULT 0,
  tool_calls    INTEGER NOT NULL DEFAULT 0,
  summary_ts    TEXT,
  red           INTEGER NOT NULL DEFAULT 0,
  orange        INTEGER NOT NULL DEFAULT 0,
  white         INTEGER NOT NULL DEFAULT 0,
  final_json    TEXT,
  error         TEXT
);

CREATE TABLE IF NOT EXISTS tool_calls (
  id            INTEGER PRIMARY KEY,
  run_id        INTEGER NOT NULL,
  seq           INTEGER NOT NULL,
  name          TEXT NOT NULL,
  args_json     TEXT NOT NULL,
  duration_ms   INTEGER NOT NULL,
  result_bytes  INTEGER NOT NULL,
  ok            INTEGER NOT NULL,
  error         TEXT,
  at            TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS tool_calls_run ON tool_calls (run_id, seq);

CREATE TABLE IF NOT EXISTS slack_posts (
  ts             TEXT PRIMARY KEY,
  run_id         INTEGER,
  kind           TEXT NOT NULL CHECK (kind IN ('alert', 'summary', 'reply', 'guard', 'dry_run')),
  intended_kind  TEXT,
  thread_ts      TEXT,
  text_redacted  TEXT NOT NULL,
  at             TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS slack_posts_run ON slack_posts (run_id);

-- The Slack connection's auth_id, the enabled app's script_id (a credential: never logged or shown) and the channel.
CREATE TABLE IF NOT EXISTS settings (
  key    TEXT PRIMARY KEY,
  value  TEXT NOT NULL
);
`
