const Database = require('better-sqlite3');
const fs = require('fs');
const path = require('path');

// In production we mount the file from a persistent volume (Railway etc.) at a
// path like /data/data.db. Create the parent dir on boot so first-deploy on an
// empty volume doesn't crash with ENOENT.
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'data.db');
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

// Schema version tracking: every irreversible structural change registers a row
// in `schema_migrations`. Skip if already applied. Lets us evolve safely
// without sprinkling more PRAGMA introspection calls across the file.
db.exec(`
  CREATE TABLE IF NOT EXISTS schema_migrations (
    id          INTEGER PRIMARY KEY,
    name        TEXT NOT NULL UNIQUE,
    applied_at  TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

function runMigration(id, name, sqlText) {
  const applied = db.prepare('SELECT 1 FROM schema_migrations WHERE id = ?').get(id);
  if (applied) return;
  db.transaction(() => {
    db.exec(sqlText);
    db.prepare('INSERT INTO schema_migrations (id, name) VALUES (?, ?)').run(id, name);
  })();
}

// ─── Schema ────────────────────────────────────────────────
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    email           TEXT UNIQUE NOT NULL COLLATE NOCASE,
    password_hash   TEXT NOT NULL,
    name            TEXT,
    role            TEXT NOT NULL DEFAULT 'owner',
    failed_logins   INTEGER DEFAULT 0,
    locked_until    TEXT,
    last_login_at   TEXT,
    created_at      TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS sessions (
    id           TEXT PRIMARY KEY,
    user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at   TEXT DEFAULT (datetime('now')),
    expires_at   TEXT NOT NULL,
    last_seen_at TEXT,
    user_agent   TEXT,
    ip           TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

  CREATE TABLE IF NOT EXISTS auth_events (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id    INTEGER REFERENCES users(id) ON DELETE SET NULL,
    email      TEXT,
    event_type TEXT NOT NULL,
    ip         TEXT,
    user_agent TEXT,
    created_at TEXT DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_auth_events_user ON auth_events(user_id);

  CREATE TABLE IF NOT EXISTS companies (
    id              TEXT PRIMARY KEY,
    user_id         INTEGER REFERENCES users(id) ON DELETE SET NULL,
    name            TEXT NOT NULL,
    language        TEXT DEFAULT 'ar-SA',
    voice_id        TEXT,
    phone_number    TEXT,
    assistant_id    TEXT,
    system_prompt   TEXT NOT NULL,
    kb_text         TEXT,
    created_at      TEXT DEFAULT (datetime('now')),
    updated_at      TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS chats (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    company_id    TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    session_id    TEXT NOT NULL,
    user_message  TEXT NOT NULL,
    assistant_reply TEXT,
    channel       TEXT DEFAULT 'text',        -- text | voice
    latency_ms    INTEGER,
    summary       TEXT,
    created_at    TEXT DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_chats_company  ON chats(company_id);
  CREATE INDEX IF NOT EXISTS idx_chats_session  ON chats(session_id);

  CREATE TABLE IF NOT EXISTS calls (
    id              TEXT PRIMARY KEY,           -- the provider's call id
    company_id      TEXT REFERENCES companies(id) ON DELETE SET NULL,
    assistant_id    TEXT,
    caller_number   TEXT,
    duration_sec    INTEGER,
    started_at      TEXT,
    ended_at        TEXT,
    ended_reason    TEXT,
    transcript      TEXT,
    summary         TEXT,
    cost_usd        REAL,
    created_at      TEXT DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_calls_company ON calls(company_id);

  CREATE TABLE IF NOT EXISTS kb_documents (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    company_id   TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    filename     TEXT NOT NULL,
    mime_type    TEXT,
    size_bytes   INTEGER,
    raw_text     TEXT,
    metadata     TEXT,
    version_group TEXT,
    version      INTEGER,
    is_active    INTEGER,
    status       TEXT,
    updated_at   TEXT,
    created_at   TEXT DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_kbdocs_company ON kb_documents(company_id);

  CREATE TABLE IF NOT EXISTS kb_chunks (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    company_id    TEXT NOT NULL,
    document_id   INTEGER NOT NULL REFERENCES kb_documents(id) ON DELETE CASCADE,
    chunk_index   INTEGER NOT NULL,
    text          TEXT NOT NULL,
    embedding     BLOB NOT NULL,
    token_count   INTEGER,
    created_at    TEXT DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_kbchunks_company ON kb_chunks(company_id);
  CREATE INDEX IF NOT EXISTS idx_kbchunks_doc     ON kb_chunks(document_id);

  -- Audit log for security/compliance-relevant actions beyond auth.
  CREATE TABLE IF NOT EXISTS audit_events (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    actor_id     INTEGER REFERENCES users(id) ON DELETE SET NULL,
    actor_email  TEXT,
    action       TEXT NOT NULL,           -- e.g. company.create, client.delete, voice.phone_bind
    resource     TEXT,                    -- e.g. companies/acme
    metadata     TEXT,                    -- JSON blob with before/after if applicable
    ip           TEXT,
    user_agent   TEXT,
    created_at   TEXT DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_audit_actor  ON audit_events(actor_id);
  CREATE INDEX IF NOT EXISTS idx_audit_action ON audit_events(action);

  -- Per-tenant per-day usage counters for cost control (TTS, embeddings).
  CREATE TABLE IF NOT EXISTS usage_counters (
    company_id   TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    day          TEXT NOT NULL,           -- YYYY-MM-DD
    kind         TEXT NOT NULL,           -- tts_chars | embed_tokens | chat_tokens
    amount       INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (company_id, day, kind)
  );
`);

// ─── Migrations (idempotent, tracked in schema_migrations) ─────
// Older databases may have CREATE TABLE without these columns. CREATE TABLE
// IF NOT EXISTS above won't add them — these named migrations do.
function hasColumn(table, col) {
  return db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === col);
}

if (!hasColumn('companies', 'user_id')) {
  runMigration(1, 'companies_add_user_id',
    `ALTER TABLE companies ADD COLUMN user_id INTEGER REFERENCES users(id);
     CREATE INDEX IF NOT EXISTS idx_companies_user ON companies(user_id);`);
} else {
  db.exec(`CREATE INDEX IF NOT EXISTS idx_companies_user ON companies(user_id)`);
}

if (!hasColumn('users', 'company_id')) {
  runMigration(2, 'users_add_company_id',
    `ALTER TABLE users ADD COLUMN company_id TEXT REFERENCES companies(id) ON DELETE CASCADE;
     CREATE INDEX IF NOT EXISTS idx_users_company ON users(company_id);`);
} else {
  db.exec(`CREATE INDEX IF NOT EXISTS idx_users_company ON users(company_id)`);
}

if (!hasColumn('chats', 'user_id')) {
  runMigration(3, 'chats_add_user_id',
    `ALTER TABLE chats ADD COLUMN user_id INTEGER REFERENCES users(id) ON DELETE SET NULL`);
}

// Migration 4: add soft-delete to kb_documents (added in security hardening).
if (!hasColumn('kb_documents', 'deleted_at')) {
  runMigration(4, 'kb_documents_add_deleted_at',
    `ALTER TABLE kb_documents ADD COLUMN deleted_at TEXT`);
}

// Migration 5: webhook inbox for idempotent processing + retry.
// Note: in SQLite, NULL values are considered distinct in a UNIQUE constraint,
// so events without a vendor id will coexist without artificial deduplication.
runMigration(5, 'create_webhook_events', `
  CREATE TABLE IF NOT EXISTS webhook_events (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    provider      TEXT NOT NULL,
    event_id      TEXT,
    event_type    TEXT,
    raw_body      TEXT NOT NULL,
    status        TEXT NOT NULL DEFAULT 'pending',
    attempts      INTEGER NOT NULL DEFAULT 0,
    last_error    TEXT,
    received_at   TEXT NOT NULL DEFAULT (datetime('now')),
    processed_at  TEXT,
    UNIQUE (provider, event_id)
  );
  CREATE INDEX IF NOT EXISTS idx_webhook_events_status ON webhook_events(status);
`);

// Migration 6: rebuild webhook_events with a full UNIQUE constraint instead
// of the partial index that earlier shipped (SQLite ON CONFLICT can't target
// partial indexes). Safe: any existing rows are an empty inbox in dev.
runMigration(6, 'webhook_events_full_unique', `
  DROP TABLE IF EXISTS webhook_events;
  CREATE TABLE webhook_events (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    provider      TEXT NOT NULL,
    event_id      TEXT,
    event_type    TEXT,
    raw_body      TEXT NOT NULL,
    status        TEXT NOT NULL DEFAULT 'pending',
    attempts      INTEGER NOT NULL DEFAULT 0,
    last_error    TEXT,
    received_at   TEXT NOT NULL DEFAULT (datetime('now')),
    processed_at  TEXT,
    UNIQUE (provider, event_id)
  );
  CREATE INDEX idx_webhook_events_status ON webhook_events(status);
`);

// Migration 8: track the last successful publish so the UI can show an
// "unpublished changes" badge when the active scenario was edited after sync.
if (!hasColumn('companies', 'last_synced_at')) {
  runMigration(8, 'companies_add_last_synced_at',
    `ALTER TABLE companies ADD COLUMN last_synced_at TEXT`);
}

// Migration 7: scenarios — each company can author multiple AI agent scenarios
// (Customer Service / Booking / Sales / etc). At chat time the *active*
// scenario for the company replaces the legacy company.system_prompt.
runMigration(7, 'create_scenarios', `
  CREATE TABLE IF NOT EXISTS scenarios (
    id                  INTEGER PRIMARY KEY AUTOINCREMENT,
    company_id          TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    name                TEXT NOT NULL,
    description         TEXT,
    first_message       TEXT,
    instruction_prompt  TEXT NOT NULL,
    success_criteria    TEXT,
    variables           TEXT,
    is_active           INTEGER NOT NULL DEFAULT 1,
    language            TEXT DEFAULT 'ar',
    knowledge_base_ids  TEXT,
    created_at          TEXT DEFAULT (datetime('now')),
    updated_at          TEXT DEFAULT (datetime('now')),
    deleted_at          TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_scenarios_company ON scenarios(company_id);
  CREATE INDEX IF NOT EXISTS idx_scenarios_active  ON scenarios(company_id, is_active, deleted_at);
`);

// Migration 9: a scenario now has two opening lines — one for inbound calls
// (no customer name available) and one for outbound (we know who we're
// calling). The agent's default first message is the inbound one;
// outbound calls override per-call with the personalized version.
// MUST run after migration 7 (which creates the scenarios table).
if (!hasColumn('scenarios', 'first_message_inbound')) {
  runMigration(9, 'scenarios_add_first_message_inbound',
    `ALTER TABLE scenarios ADD COLUMN first_message_inbound TEXT`);
}

// Migration 11: drop the qa_runs table. It was created by migration 10 for
// the (since-removed) Assistant Test page; the feature was rolled back, so
// the table is dead weight. IF EXISTS makes this safe on fresh databases
// where migration 10 never ran.
runMigration(11, 'drop_qa_runs', `
  DROP TABLE IF EXISTS qa_runs;
`);

// Migration 12: WhatsApp conversation continuity. The previous voice provider
// issued a chat id per text thread, which we stored here so a returning
// customer resumed where they left off. That provider is gone and its
// successor has no synchronous text endpoint, so the text channel now rebuilds
// history from the `chats` table instead. This table is RETAINED and no longer
// written — dropping it would destroy historical rows for no benefit.
runMigration(12, 'create_whatsapp_sessions', `
  CREATE TABLE IF NOT EXISTS whatsapp_sessions (
    company_id     TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    customer_phone TEXT NOT NULL,
    vapi_chat_id   TEXT,
    updated_at     TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (company_id, customer_phone)
  );
`);

// Migration 13: track call direction (inbound vs outbound). Old rows default
// to 'inbound' since that was the only path supported when they were created.
// Outbound rows are inserted as stubs when the Playground initiates a call,
// then upserted with full data when the provider's post-call event arrives.
if (!hasColumn('calls', 'direction')) {
  runMigration(13, 'calls_add_direction',
    `ALTER TABLE calls ADD COLUMN direction TEXT NOT NULL DEFAULT 'inbound'`
  );
  db.exec(`CREATE INDEX IF NOT EXISTS idx_calls_direction ON calls(direction);`);
}

if (!hasColumn('kb_documents', 'raw_data')) {
  runMigration(14, 'kb_documents_add_raw_data',
    `ALTER TABLE kb_documents ADD COLUMN raw_data BLOB`
  );
}

// Migration 15: scenario version history. Every edit snapshots the PREVIOUS
// state here first, so a company can roll back a bad edit — the safety net
// that lets non-technical users edit scenarios without fear.
runMigration(15, 'create_scenario_versions', `
  CREATE TABLE IF NOT EXISTS scenario_versions (
    id                     INTEGER PRIMARY KEY AUTOINCREMENT,
    scenario_id            INTEGER NOT NULL REFERENCES scenarios(id) ON DELETE CASCADE,
    name                   TEXT,
    first_message          TEXT,
    first_message_inbound  TEXT,
    instruction_prompt     TEXT,
    edited_by              TEXT,
    created_at             TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_scenario_versions_sc ON scenario_versions(scenario_id, created_at DESC);
`);

// Migration 16: per-company settings (voice + model overrides) as JSON, so a
// company can tune its agent without code/env changes. NULL = use defaults.
if (!hasColumn('companies', 'settings')) {
  runMigration(16, 'companies_add_settings',
    `ALTER TABLE companies ADD COLUMN settings TEXT`);
}

// Migration 17: optional per-direction inbound assistant. When a scenario has
// a non-empty instruction_prompt_inbound, publishing builds a SECOND agent so
// inbound calls behave differently from outbound. Fully opt-in — empty means
// inbound uses the primary agent, so existing companies are unchanged.
// (The live column is now elevenlabs_agent_id_inbound — migration 29. This one
// is retained so historical calls stay attributable.)
if (!hasColumn('companies', 'assistant_id_inbound')) {
  runMigration(17, 'companies_add_assistant_id_inbound',
    `ALTER TABLE companies ADD COLUMN assistant_id_inbound TEXT`);
}
if (!hasColumn('scenarios', 'instruction_prompt_inbound')) {
  runMigration(18, 'scenarios_add_instruction_prompt_inbound',
    `ALTER TABLE scenarios ADD COLUMN instruction_prompt_inbound TEXT`);
}

// Migration 19: time-range indexes. Every dashboard aggregation filters on
// created_at BETWEEN @from AND @to (optionally per company) — without these
// each dashboard load was a full table scan on calls + chats.
runMigration(19, 'add_created_at_indexes', `
  CREATE INDEX IF NOT EXISTS idx_calls_created          ON calls(created_at);
  CREATE INDEX IF NOT EXISTS idx_chats_created          ON chats(created_at);
  CREATE INDEX IF NOT EXISTS idx_calls_company_created  ON calls(company_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_chats_company_created  ON chats(company_id, created_at);
`);

// Migration 20: call recording URL. The post-call event has always carried a
// recording reference — we were discarding it.
if (!hasColumn('calls', 'recording_url')) {
  runMigration(20, 'calls_add_recording_url',
    `ALTER TABLE calls ADD COLUMN recording_url TEXT`);
}

// Migration 21: per-company API keys for the public Agent API. Replaces the
// single global AGENT_API_KEY (which let any holder talk to EVERY company's
// agent). Only the SHA-256 hash is stored; the plaintext is shown once at
// creation. Revocation is a soft flag so audit history survives.
runMigration(21, 'create_api_keys', `
  CREATE TABLE IF NOT EXISTS api_keys (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    company_id   TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    name         TEXT,
    key_hash     TEXT NOT NULL UNIQUE,
    prefix       TEXT NOT NULL,
    created_at   TEXT NOT NULL DEFAULT (datetime('now')),
    last_used_at TEXT,
    revoked_at   TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_api_keys_company ON api_keys(company_id);
`);

// Migration 22: structured lead-qualification data extracted by the provider's
// post-call analysis (interest level, budget, area, callbacks...). JSON text.
if (!hasColumn('calls', 'structured_data')) {
  runMigration(22, 'calls_add_structured_data',
    `ALTER TABLE calls ADD COLUMN structured_data TEXT`);
}

// Migration 23: outbound campaigns. A campaign is a list of contacts the
// worker dials through the company's assistant inside a daily time window,
// with bounded concurrency and retries.
runMigration(23, 'create_campaigns', `
  CREATE TABLE IF NOT EXISTS campaigns (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    company_id      TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    name            TEXT NOT NULL,
    status          TEXT NOT NULL DEFAULT 'draft',  -- draft|running|paused|completed|cancelled
    start_hour      INTEGER NOT NULL DEFAULT 10,    -- Saudi time (UTC+3)
    end_hour        INTEGER NOT NULL DEFAULT 21,
    max_concurrent  INTEGER NOT NULL DEFAULT 2,
    max_attempts    INTEGER NOT NULL DEFAULT 2,
    retry_delay_min INTEGER NOT NULL DEFAULT 60,
    created_at      TEXT DEFAULT (datetime('now')),
    updated_at      TEXT DEFAULT (datetime('now')),
    started_at      TEXT,
    completed_at    TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_campaigns_company ON campaigns(company_id);
  CREATE INDEX IF NOT EXISTS idx_campaigns_status  ON campaigns(status);

  CREATE TABLE IF NOT EXISTS campaign_contacts (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    campaign_id     INTEGER NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
    phone           TEXT NOT NULL,
    name            TEXT,
    variables       TEXT,                            -- JSON prompt vars
    status          TEXT NOT NULL DEFAULT 'pending', -- pending|calling|completed|no_answer|failed|cancelled
    attempts        INTEGER NOT NULL DEFAULT 0,
    last_attempt_at TEXT,
    call_id         TEXT,
    last_error      TEXT,
    not_before      TEXT,
    created_at      TEXT DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_cc_campaign_status ON campaign_contacts(campaign_id, status);
  CREATE INDEX IF NOT EXISTS idx_cc_call ON campaign_contacts(call_id);
`);

// Migration 24: eval harness. Golden questions per company + run history so
// prompt edits get a measurable score instead of vibes.
runMigration(24, 'create_evals', `
  CREATE TABLE IF NOT EXISTS eval_questions (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    company_id  TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    question    TEXT NOT NULL,
    expected    TEXT NOT NULL,
    created_at  TEXT DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_evalq_company ON eval_questions(company_id);

  CREATE TABLE IF NOT EXISTS eval_runs (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    company_id    TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    label         TEXT,                    -- 'active' or 'draft' or scenario name
    score         REAL,
    total         INTEGER,
    correct       INTEGER,
    partial       INTEGER,
    results       TEXT,                    -- JSON per-question verdicts
    created_at    TEXT DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_evalr_company ON eval_runs(company_id);
`);

// Migration 25: denormalized company_id on campaign_contacts and
// scenario_versions. Both were reachable only through their parent, so a query
// that forgot to join was unprotected — and campaign_contacts stores customer
// phone numbers. The column lets Postgres RLS police them directly (audit
// F-05); on SQLite it keeps the two drivers structurally identical.
// Backfilled from the parent so existing rows are covered too.
if (!hasColumn('campaign_contacts', 'company_id')) {
  runMigration(25, 'campaign_contacts_add_company_id', `
    ALTER TABLE campaign_contacts ADD COLUMN company_id TEXT REFERENCES companies(id) ON DELETE CASCADE;
    UPDATE campaign_contacts
       SET company_id = (SELECT c.company_id FROM campaigns c WHERE c.id = campaign_contacts.campaign_id)
     WHERE company_id IS NULL;
    CREATE INDEX IF NOT EXISTS idx_cc_company ON campaign_contacts(company_id);
  `);
}

if (!hasColumn('scenario_versions', 'company_id')) {
  runMigration(26, 'scenario_versions_add_company_id', `
    ALTER TABLE scenario_versions ADD COLUMN company_id TEXT REFERENCES companies(id) ON DELETE CASCADE;
    UPDATE scenario_versions
       SET company_id = (SELECT s.company_id FROM scenarios s WHERE s.id = scenario_versions.scenario_id)
     WHERE company_id IS NULL;
    CREATE INDEX IF NOT EXISTS idx_scenario_versions_company ON scenario_versions(company_id);
  `);
}

// Migration 27: who created a campaign. The campaign report shows an owner
// ("Created by") and this was the ONLY report field with no existing source —
// everything else derives from campaigns / campaign_contacts / calls /
// structured_data. Nullable, so historical campaigns simply show "—".
if (!hasColumn('campaigns', 'created_by')) {
  runMigration(27, 'campaigns_add_created_by',
    `ALTER TABLE campaigns ADD COLUMN created_by TEXT`);
}

// Migration 28: minute-precision call window. Campaigns stored only whole
// hours (start_hour/end_hour); the operator wants HH:MM. Nullable-with-default
// so every existing campaign keeps its exact behaviour (minute 0 = on the hour).
if (!hasColumn('campaigns', 'start_minute')) {
  runMigration(28, 'campaigns_add_window_minutes', `
    ALTER TABLE campaigns ADD COLUMN start_minute INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE campaigns ADD COLUMN end_minute   INTEGER NOT NULL DEFAULT 0;
  `);
}

// Migration 29: ElevenLabs Agents identifiers, one set per company. The
// platform is multi-tenant, so NOTHING here may be a platform-wide constant:
// company A's 3CX number maps to company A's imported ElevenLabs phone number,
// which maps to company A's agent. voice_provider records which provider a row
// is wired to (it exists so a future provider swap is a column, not a rewrite);
// the legacy assistant_id / assistant_id_inbound columns are deliberately LEFT
// IN PLACE so historical calls keep resolving to their company.
if (!hasColumn('companies', 'elevenlabs_agent_id')) {
  runMigration(29, 'companies_add_elevenlabs', `
    ALTER TABLE companies ADD COLUMN voice_provider              TEXT;
    ALTER TABLE companies ADD COLUMN elevenlabs_agent_id         TEXT;
    ALTER TABLE companies ADD COLUMN elevenlabs_agent_id_inbound TEXT;
    ALTER TABLE companies ADD COLUMN elevenlabs_phone_number_id  TEXT;
    ALTER TABLE companies ADD COLUMN elevenlabs_kb_tool_id       TEXT;
    ALTER TABLE companies ADD COLUMN elevenlabs_synced_at        TEXT;
    CREATE INDEX IF NOT EXISTS idx_companies_el_agent ON companies(elevenlabs_agent_id);
    CREATE INDEX IF NOT EXISTS idx_companies_el_phone ON companies(elevenlabs_phone_number_id);
    CREATE INDEX IF NOT EXISTS idx_companies_phone    ON companies(phone_number);
  `);
}

// Migration 30: which provider produced a call row. Every row that exists when
// this runs came from Vapi, so backfill it explicitly rather than leaving NULL
// — the dashboard and the campaign report read historical rows and must keep
// interpreting their ended_reason/structured_data with the right vocabulary.
// provider_call_ref holds the provider's SECONDARY id (ElevenLabs sip_call_id),
// which is what 3CX logs, so an operator can correlate a call across systems.
if (!hasColumn('calls', 'provider')) {
  runMigration(30, 'calls_add_provider', `
    ALTER TABLE calls ADD COLUMN provider          TEXT;
    ALTER TABLE calls ADD COLUMN provider_call_ref TEXT;
    UPDATE calls SET provider = 'vapi' WHERE provider IS NULL;
    CREATE INDEX IF NOT EXISTS idx_calls_provider ON calls(provider);
  `);
}

// Migration 31: whether a recording EXISTS, as a flag separate from the public
// recording_url. The provider serves call audio from an authenticated API
// rather than a shareable link, so there is no URL we can hand to a customer's
// system — and inventing one (a provider-scoped identifier dressed up as a URL)
// would leak an internal token into outgoing webhooks and CSV exports. So
// recording_url stays NULL when no fetchable URL exists, and this flag carries
// the "there is audio" signal the UI needs. Historical rows that hold a real
// URL are backfilled to 1 so nothing loses its player.
if (!hasColumn('calls', 'has_recording')) {
  runMigration(31, 'calls_add_has_recording', `
    ALTER TABLE calls ADD COLUMN has_recording INTEGER NOT NULL DEFAULT 0;
    UPDATE calls SET has_recording = 1 WHERE recording_url IS NOT NULL AND recording_url <> '';
  `);
}

// Migration 32: the provider reports spend in billing CREDITS, not currency.
// Verified against the live API: a conversation's metadata carries `cost`
// (credits) and a `charging` object, and there is no fiat amount anywhere — the
// `cost_fiat` this code used to read never existed, so cost_usd was silently
// null on every ElevenLabs call. Credits are kept in their own column rather
// than written into cost_usd, because what a credit is worth depends on the
// workspace's plan and mixing the two units in one column would quietly corrupt
// any future spend report. cost_usd is still populated when (and only when) the
// operator states a rate via ELEVENLABS_USD_PER_CREDIT.
// Nullable with no backfill: historical rows genuinely have no credit figure,
// and 0 would be a claim we cannot make.
if (!hasColumn('calls', 'cost_credits')) {
  runMigration(32, 'calls_add_cost_credits',
    `ALTER TABLE calls ADD COLUMN cost_credits REAL`);
}

// Migration 33: publishing a company is a multi-step deployment against a
// remote provider, and any step can fail on its own. Storing the per-step
// outcome is what turns "publish failed" into "publish failed at tools.sync,
// [422] api_schema.url: invalid" — the difference between an operator fixing
// it and an operator guessing. Rows are append-only history: a retry writes a
// NEW run so the sequence of attempts stays readable.
runMigration(33, 'create_company_publish_runs', `
  CREATE TABLE IF NOT EXISTS company_publish_runs (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    company_id  TEXT NOT NULL,
    status      TEXT NOT NULL DEFAULT 'running',   -- running | published | failed
    steps       TEXT,                              -- JSON [{key,status,detail,ms}]
    error       TEXT,
    failed_step TEXT,
    agent_id    TEXT,
    scenario_id INTEGER,
    actor_email TEXT,
    started_at  TEXT NOT NULL DEFAULT (datetime('now')),
    finished_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_publish_runs_company
    ON company_publish_runs(company_id, id DESC);
`);

// Migration 34: an explicit publish state. `last_synced_at` only ever recorded
// that a sync was ATTEMPTED — a company whose publish died halfway still looked
// synced. These two columns say whether the last attempt actually completed,
// so the UI can show "published" versus "failed" instead of inferring it.
if (!hasColumn('companies', 'publish_status')) {
  runMigration(34, 'companies_add_publish_state', `
    ALTER TABLE companies ADD COLUMN publish_status TEXT;
    ALTER TABLE companies ADD COLUMN published_at TEXT;
  `);
}

// Migration 35: the company's FACTS — description, working hours, services,
// business rules — as JSON. A column of its own rather than a key inside
// `settings` because the two have different audiences and different
// authorization: `settings` is the voice/cost tuning surface whose endpoint
// gates the daily caps and the phone binding as superadmin-only, while these
// are client-editable business content. Nullable, no backfill: a company that
// has not filled anything in renders no facts block at all, which is
// byte-identical to the behaviour before this column existed.
if (!hasColumn('companies', 'business_profile')) {
  runMigration(35, 'companies_add_business_profile',
    `ALTER TABLE companies ADD COLUMN business_profile TEXT`);
}

// Migration 36: the capability layer. Which capabilities a company has, and
// which provider resources currently back them.
//
// Tables rather than more columns on `companies`: capabilities are a growing
// list, each carries its own config, and each needs its own provider tool id.
// The composite primary keys are the anti-duplicate constraint — publishing
// twice cannot produce two tools for one capability, because the second write
// collides with the first.
runMigration(36, 'create_capability_tables', `
  CREATE TABLE IF NOT EXISTS company_features (
    company_id  TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    feature_key TEXT NOT NULL,
    enabled     INTEGER NOT NULL DEFAULT 0,
    config      TEXT,
    updated_at  TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (company_id, feature_key)
  );
  CREATE TABLE IF NOT EXISTS company_tools (
    company_id         TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    feature_key        TEXT NOT NULL,
    elevenlabs_tool_id TEXT NOT NULL,
    config_hash        TEXT,
    synced_at          TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (company_id, feature_key)
  );
`);

// Migration 37: adopt the knowledge-base tool that already exists.
//
// Without this, the first publish after the capability layer ships would find
// no row for knowledge_base, create a SECOND tool at the provider, and orphan
// the one the agent is already using. The tool id moves into company_tools,
// which is from here on the source of truth; companies.elevenlabs_kb_tool_id
// stays populated but is no longer read.
runMigration(37, 'adopt_existing_kb_tools', `
  INSERT OR IGNORE INTO company_tools (company_id, feature_key, elevenlabs_tool_id)
  SELECT id, 'knowledge_base', elevenlabs_kb_tool_id
    FROM companies
   WHERE elevenlabs_kb_tool_id IS NOT NULL AND elevenlabs_kb_tool_id <> '';
`);

// Migration 38: requests an agent files during a call. Mirrors the Postgres
// DDL — see db-pg-schema.js for why the customer's number lives on the call
// rather than here, and why the triple is unique.
runMigration(38, 'create_customer_requests', `
  CREATE TABLE IF NOT EXISTS customer_requests (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    company_id      TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    conversation_id TEXT,
    request_type    TEXT NOT NULL,
    status          TEXT NOT NULL DEFAULT 'new',
    customer_name   TEXT,
    fields          TEXT,
    staff_notes     TEXT,
    created_at      TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at      TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE UNIQUE INDEX IF NOT EXISTS uq_customer_requests_conversation
    ON customer_requests(company_id, conversation_id, request_type);
  CREATE INDEX IF NOT EXISTS idx_customer_requests_company
    ON customer_requests(company_id, created_at);
`);

// Migration 39: the reference agent became every company's default. Tuning
// stored before then would outrank it on every publish, so it is removed once;
// voice, transfer number, webhook and caps stay. JSON is edited in JS, not SQL,
// so both drivers share stripTuning -- see lib/migrations-pg.js for Postgres.
if (!db.prepare('SELECT 1 FROM schema_migrations WHERE id = 39').get()) {
  const { stripTuning } = require('./lib/agent-defaults');
  const update = db.prepare('UPDATE companies SET settings = ? WHERE id = ?');
  db.transaction(() => {
    for (const r of db.prepare('SELECT id, settings FROM companies').all()) {
      const { settings, removed } = stripTuning(r.settings);
      if (removed) update.run(settings, r.id);
    }
    db.prepare('INSERT INTO schema_migrations (id, name) VALUES (39, ?)')
      .run('reset_agent_tuning_to_reference');
  })();
}

// Migration 40: ناصر becomes {{agent_name}} in every scenario, at the
// operator's request (templateAgentName, lib/voices.js), so the name follows
// the company's voice. Each scenario's text as it was goes into its history
// first, so السجل can bring it back. Postgres: lib/migrations-pg.js.
if (!db.prepare('SELECT 1 FROM schema_migrations WHERE id = 40').get()) {
  const { templateAgentName } = require('./lib/voices');
  const FIELDS = ['first_message', 'first_message_inbound', 'instruction_prompt', 'instruction_prompt_inbound'];
  const snapshot = db.prepare(`
    INSERT INTO scenario_versions
      (scenario_id, company_id, name, first_message, first_message_inbound, instruction_prompt, edited_by)
    VALUES (?, ?, ?, ?, ?, ?, ?)`);
  const update = db.prepare(`
    UPDATE scenarios SET first_message = ?, first_message_inbound = ?, instruction_prompt = ?,
                         instruction_prompt_inbound = ?, updated_at = datetime('now')
     WHERE id = ?`);
  db.transaction(() => {
    for (const s of db.prepare(`SELECT id, company_id, name, ${FIELDS.join(', ')} FROM scenarios`).all()) {
      const next = FIELDS.map((k) => templateAgentName(s[k]));
      if (!next.some((f) => f.count)) continue;
      snapshot.run(s.id, s.company_id, s.name, s.first_message, s.first_message_inbound || '',
        s.instruction_prompt, 'النظام: ناصر ← {{agent_name}}');
      update.run(...next.map((f) => f.text), s.id);
    }
    db.prepare('INSERT INTO schema_migrations (id, name) VALUES (40, ?)')
      .run('replace_nasser_with_agent_name');
  })();
}

// Migration 41: one client account may work in several companies (a group
// that owns more than one). users.company_id stays the HOME company; the
// others are granted here by a superadmin. A session works in exactly one
// company at a time — sessions.active_company_id, checked against these
// grants on every request — so every query, and Postgres RLS, still sees a
// single tenant. Mirrors db-pg-schema.js + lib/migrations-pg.js.
runMigration(41, 'create_user_companies', `
  CREATE TABLE IF NOT EXISTS user_companies (
    user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    company_id  TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    created_by  TEXT,
    created_at  TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (user_id, company_id)
  );
  CREATE INDEX IF NOT EXISTS idx_user_companies_company ON user_companies(company_id);
  ALTER TABLE sessions ADD COLUMN active_company_id TEXT;
`);

// Migration 42: WhatsApp through the client's provider (LoopChat).
// whatsapp_messages is every message in and out -- the usage count, and the
// record of why a reply or a follow-up did or did not go out. event_id makes a
// redelivered webhook a no-op; (company_id, call_id) makes the after-call
// template go out once per call. whatsapp_threads remembers which
// conversations an employee has taken over from the assistant.
runMigration(42, 'create_whatsapp_tables', `
  CREATE TABLE IF NOT EXISTS whatsapp_messages (
    id                  INTEGER PRIMARY KEY AUTOINCREMENT,
    company_id          TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    channel_id          INTEGER,
    contact_phone       TEXT,
    direction           TEXT NOT NULL,
    kind                TEXT NOT NULL,
    body                TEXT,
    status              TEXT NOT NULL,
    detail              TEXT,
    event_id            TEXT,
    provider_message_id TEXT,
    call_id             TEXT,
    created_at          TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE UNIQUE INDEX IF NOT EXISTS uq_whatsapp_messages_event ON whatsapp_messages(event_id);
  CREATE UNIQUE INDEX IF NOT EXISTS uq_whatsapp_messages_call ON whatsapp_messages(company_id, call_id);
  CREATE INDEX IF NOT EXISTS idx_whatsapp_messages_company ON whatsapp_messages(company_id, created_at);
  CREATE TABLE IF NOT EXISTS whatsapp_threads (
    company_id     TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    channel_id     INTEGER NOT NULL,
    contact_phone  TEXT NOT NULL,
    ai_paused      INTEGER NOT NULL DEFAULT 0,
    paused_by      TEXT,
    updated_at     TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (channel_id, contact_phone)
  );
`);

// Migration 43: monthly invoices, and the platform's own settings (the
// seller's details printed on them). An invoice is a snapshot taken when it
// is issued -- lines, counts, contract terms, seller and buyer -- so changing
// a contract later never rewrites one already sent. One per company per
// month. Deliberately no foreign key to companies: an invoice is a financial
// record and outlives the company row.
runMigration(43, 'create_invoices', `
  CREATE TABLE IF NOT EXISTS invoices (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    company_id  TEXT NOT NULL,
    number      TEXT NOT NULL UNIQUE,
    month       TEXT NOT NULL,
    subtotal    INTEGER NOT NULL,
    vat         INTEGER NOT NULL,
    total       INTEGER NOT NULL,
    data        TEXT NOT NULL,
    status      TEXT NOT NULL,
    sent_to     TEXT,
    sent_at     TEXT,
    error       TEXT,
    created_by  TEXT,
    created_at  TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at  TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (company_id, month)
  );
  CREATE INDEX IF NOT EXISTS idx_invoices_company ON invoices(company_id, month);
  CREATE TABLE IF NOT EXISTS platform_settings (
    key         TEXT PRIMARY KEY,
    value       TEXT,
    updated_by  TEXT,
    updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

// Migration 44: password-reset and sign-in links sent by e-mail. Only the
// SHA-256 of a token is stored, so the table cannot be used to sign in; a
// token works once (used_at) and only until expires_at. purpose: 'reset'
// (the user asked) or 'invite' (an operator sent a sign-in link).
runMigration(44, 'create_password_resets', `
  CREATE TABLE IF NOT EXISTS password_resets (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash  TEXT NOT NULL UNIQUE,
    purpose     TEXT NOT NULL DEFAULT 'reset',
    expires_at  TEXT NOT NULL,
    used_at     TEXT,
    created_ip  TEXT,
    created_at  TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_password_resets_user ON password_resets(user_id, created_at);
`);

// Migration 45: the male voice is called ناصر now, so a scenario that wrote
// جداوي (or جدواي) out gets {{agent_name}} in its place -- the same treatment
// migration 40 gave ناصر -- and the agent says the voice's current name. The
// text as it was goes into the scenario's history first. Postgres:
// lib/migrations-pg.js.
if (!db.prepare('SELECT 1 FROM schema_migrations WHERE id = 45').get()) {
  const { templateJeddawi } = require('./lib/voices');
  const FIELDS = ['first_message', 'first_message_inbound', 'instruction_prompt', 'instruction_prompt_inbound'];
  const snapshot = db.prepare(`
    INSERT INTO scenario_versions
      (scenario_id, company_id, name, first_message, first_message_inbound, instruction_prompt, edited_by)
    VALUES (?, ?, ?, ?, ?, ?, ?)`);
  const update = db.prepare(`
    UPDATE scenarios SET first_message = ?, first_message_inbound = ?, instruction_prompt = ?,
                         instruction_prompt_inbound = ?, updated_at = datetime('now')
     WHERE id = ?`);
  db.transaction(() => {
    for (const s of db.prepare(`SELECT id, company_id, name, ${FIELDS.join(', ')} FROM scenarios`).all()) {
      const next = FIELDS.map((k) => templateJeddawi(s[k]));
      if (!next.some((f) => f.count)) continue;
      snapshot.run(s.id, s.company_id, s.name, s.first_message, s.first_message_inbound || '',
        s.instruction_prompt, 'النظام: جداوي ← {{agent_name}}');
      update.run(...next.map((f) => f.text), s.id);
    }
    db.prepare('INSERT INTO schema_migrations (id, name) VALUES (45, ?)')
      .run('replace_jeddawi_with_agent_name');
  })();
}

// Migration 46: each company's own LoopChat Integration Token. One token
// reaches one LoopChat account, and companies keep separate accounts. A column
// rather than a settings key, because settings are sent to the browser.
// Postgres: db-pg-schema.js + lib/migrations-pg.js.
if (!hasColumn('companies', 'loopchat_token')) {
  runMigration(46, 'companies_add_loopchat_token', 'ALTER TABLE companies ADD COLUMN loopchat_token TEXT');
}

// Migration 47: requests go on to the company's own Estate (its ERP). The key
// is a column for the same reason as loopchat_token; each request keeps what
// became of its sending, shown beside it on the requests page.
// Postgres: db-pg-schema.js + lib/migrations-pg.js.
if (!hasColumn('companies', 'estate_token')) {
  runMigration(47, 'estate_integration', `
    ALTER TABLE companies ADD COLUMN estate_token TEXT;
    ALTER TABLE customer_requests ADD COLUMN estate_status TEXT;
    ALTER TABLE customer_requests ADD COLUMN estate_detail TEXT;
    ALTER TABLE customer_requests ADD COLUMN estate_at TEXT;
  `);
}

// Migration 51: Estate's "system" endpoints -- rental interest and
// maintenance -- take a secret key beside the API key (x-api-key and
// x-secret-key). Kept like the API key: its own column, encrypted, write-only.
// Postgres: db-pg-schema.js + lib/migrations-pg.js.
if (!hasColumn('companies', 'estate_secret')) {
  runMigration(51, 'companies_add_estate_secret', 'ALTER TABLE companies ADD COLUMN estate_secret TEXT');
}
// Migration 52: the x-api-key Estate issued for those endpoints, where it is
// not the Make endpoint's api-key (the two were refused for each other).
if (!hasColumn('companies', 'estate_system_key')) {
  runMigration(52, 'companies_add_estate_system_key', 'ALTER TABLE companies ADD COLUMN estate_system_key TEXT');
}
// Migration 53: what was sent to Estate for a request, field by field, and
// what Estate answered -- to put before Estate, or replay in Postman. No key
// is in it; encrypted like the phone it carries.
if (!hasColumn('customer_requests', 'estate_trace')) {
  runMigration(53, 'customer_requests_add_estate_trace', 'ALTER TABLE customer_requests ADD COLUMN estate_trace TEXT');
}

// Migration 54: knowledge-management metadata (category, tags, region, ...) as a
// JSON string on each document. One extensible column so new descriptive fields
// need no further migration. Postgres: lib/migrations-pg.js.
if (!hasColumn('kb_documents', 'metadata')) {
  runMigration(54, 'kb_documents_add_metadata', 'ALTER TABLE kb_documents ADD COLUMN metadata TEXT');
}

// Migration 55: document versioning. Versions of one document share a
// version_group; only is_active=1 is searched; the rest are history/revert.
// Existing rows become version 1, active, each its own group. Postgres:
// lib/migrations-pg.js (ADD_COLUMNS + BACKFILLS).
if (!hasColumn('kb_documents', 'is_active')) {
  runMigration(55, 'kb_documents_add_versioning', `
    ALTER TABLE kb_documents ADD COLUMN version_group TEXT;
    ALTER TABLE kb_documents ADD COLUMN version INTEGER;
    ALTER TABLE kb_documents ADD COLUMN is_active INTEGER;
    UPDATE kb_documents SET is_active = 1, version = 1,
           version_group = CAST(id AS TEXT) WHERE is_active IS NULL;
  `);
}

// Migration 56: review state (optional approval). 'published' is searchable,
// 'draft' is held out for review. Existing documents are published. Postgres:
// lib/migrations-pg.js.
if (!hasColumn('kb_documents', 'status')) {
  runMigration(56, 'kb_documents_add_status', `
    ALTER TABLE kb_documents ADD COLUMN status TEXT;
    UPDATE kb_documents SET status = 'published' WHERE status IS NULL;
  `);
}

// Migration 57: last-modified time, shown as "آخر تعديل" and bumped on every
// status/version change. Existing rows start equal to created_at. Postgres:
// lib/migrations-pg.js.
if (!hasColumn('kb_documents', 'updated_at')) {
  runMigration(57, 'kb_documents_add_updated_at', `
    ALTER TABLE kb_documents ADD COLUMN updated_at TEXT;
    UPDATE kb_documents SET updated_at = created_at WHERE updated_at IS NULL;
  `);
}

// Migration 48: the LoopChat conversation a WhatsApp pause belongs to, so a
// new message in that same conversation keeps the assistant out while one in
// a new conversation (the old one closed) brings it back. Postgres:
// db-pg-schema.js + lib/migrations-pg.js.
if (!hasColumn('whatsapp_threads', 'conversation_id')) {
  runMigration(48, 'whatsapp_threads_add_conversation',
    'ALTER TABLE whatsapp_threads ADD COLUMN conversation_id TEXT');
}

// Migration 49: a request filed on WhatsApp has no call to take the customer's
// number from, so it keeps its own -- the WhatsApp number, encrypted like
// calls.caller_number -- and the channel it came on. NULL channel: a call.
// Postgres: db-pg-schema.js + lib/migrations-pg.js.
if (!hasColumn('customer_requests', 'channel')) {
  runMigration(49, 'customer_requests_add_channel', `
    ALTER TABLE customer_requests ADD COLUMN channel TEXT;
    ALTER TABLE customer_requests ADD COLUMN contact_phone TEXT;
  `);
}

// Migration 50: a company's knowledge base splits in two -- what its inbound
// agent (and WhatsApp) knows, and what its outbound agent knows; see
// lib/kb-audience.js. A document uploaded before served both, so it becomes
// two: the original for outbound calls and a copy, chunks and embeddings
// included, for inbound -- nothing any agent knows changes until the
// operator removes one. Postgres: lib/migrations-pg.js (split_kb_by_direction).
if (!hasColumn('kb_documents', 'audience')) {
  db.transaction(() => {
    db.exec('ALTER TABLE kb_documents ADD COLUMN audience TEXT');
    const copyDoc = db.prepare(`
      INSERT INTO kb_documents (company_id, filename, mime_type, size_bytes, raw_text, raw_data, created_at, audience)
      SELECT company_id, filename, mime_type, size_bytes, raw_text, raw_data, created_at, 'inbound'
        FROM kb_documents WHERE id = ?`);
    const copyChunks = db.prepare(`
      INSERT INTO kb_chunks (company_id, document_id, chunk_index, text, embedding, token_count, created_at)
      SELECT company_id, ?, chunk_index, text, embedding, token_count, created_at
        FROM kb_chunks WHERE document_id = ? ORDER BY chunk_index`);
    for (const d of db.prepare('SELECT id FROM kb_documents WHERE deleted_at IS NULL ORDER BY id').all()) {
      const copy = copyDoc.run(d.id).lastInsertRowid;
      copyChunks.run(copy, d.id);
    }
    db.prepare("UPDATE kb_documents SET audience = 'outbound' WHERE audience IS NULL").run();
    db.prepare('INSERT INTO schema_migrations (id, name) VALUES (50, ?)').run('split_kb_by_direction');
  })();
}

// ─── Tenant-safety: one company per phone number ──────────────────
// A DID and an imported provider number each identify exactly ONE tenant.
// Inbound calls are attributed by those values (services/voice resolves a call
// back to its company through them), so a duplicate does not merely look
// untidy — it sends one company's calls into another company's records.
//
// Deliberately NOT a one-shot runMigration: if the table already contains
// duplicates the index cannot be created, and we must not fail the boot or
// silently delete a tenant's number. Instead this runs on EVERY boot, reports
// the exact conflict, and creates the index as soon as the data is clean —
// so an operator fixes the rows and the constraint appears by itself.
function ensureUniquePhoneOwnership() {
  const guards = [
    ['uq_companies_phone_number', 'phone_number'],
    ['uq_companies_el_phone_id',  'elevenlabs_phone_number_id'],
  ];
  for (const [indexName, column] of guards) {
    try {
      const dupes = db.prepare(
        `SELECT ${column} AS value, COUNT(*) AS n, GROUP_CONCAT(id) AS ids
           FROM companies
          WHERE ${column} IS NOT NULL AND ${column} <> ''
          GROUP BY ${column} HAVING COUNT(*) > 1`,
      ).all();
      if (dupes.length) {
        for (const d of dupes) {
          console.error(
            `[tenant-safety] ${dupes.length} duplicate ${column} value(s): companies ${d.ids} share one number. ` +
            'Calls on it CANNOT be attributed until exactly one company owns it. ' +
            `Clear it from the wrong company, then restart to install ${indexName}.`,
          );
        }
        continue;                      // leave the index off until it's fixable
      }
      db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS ${indexName}
                 ON companies(${column}) WHERE ${column} IS NOT NULL`);
    } catch (e) {
      console.error(`[tenant-safety] could not install ${indexName}: ${e.message}`);
    }
  }
}
ensureUniquePhoneOwnership();

// ─── Prepared statements ──────────────────────────────────
const sql = {
  // users
  insertUser         : db.prepare(`
    INSERT INTO users (email, password_hash, name, role, company_id)
    VALUES (@email, @password_hash, @name, @role, @company_id)
  `),
  listClientsForCompany: db.prepare(`
    SELECT id, email, name, created_at, last_login_at
      FROM users
     WHERE role = 'client' AND company_id = ?
     ORDER BY created_at DESC
  `),
  deleteUser         : db.prepare('DELETE FROM users WHERE id = ?'),
  getUserByEmail     : db.prepare('SELECT * FROM users WHERE email = ?'),
  getUserById        : db.prepare('SELECT id, email, name, role, company_id, created_at, last_login_at FROM users WHERE id = ?'),
  countUsers         : db.prepare('SELECT COUNT(*) AS n FROM users'),
  bumpFailedLogin    : db.prepare(`
    UPDATE users
       SET failed_logins = failed_logins + 1,
           locked_until  = CASE
             WHEN failed_logins + 1 = 3 THEN datetime('now', '+30 seconds')
             WHEN failed_logins + 1 = 4 THEN datetime('now', '+2 minutes')
             WHEN failed_logins + 1 = 5 THEN datetime('now', '+15 minutes')
             WHEN failed_logins + 1 >= 6 THEN datetime('now', '+1 hour')
             ELSE locked_until
           END
     WHERE id = ?
  `),
  clearFailedLogins  : db.prepare(`
    UPDATE users SET failed_logins = 0, locked_until = NULL, last_login_at = datetime('now') WHERE id = ?
  `),
  updatePassword     : db.prepare('UPDATE users SET password_hash = ? WHERE id = ?'),
  // The name the account shows (the sidebar, invitations); set by its owner.
  updateUserName     : db.prepare('UPDATE users SET name = ? WHERE id = ?'),
  // Lift a lockout WITHOUT claiming the user just signed in. clearFailedLogins
  // also stamps last_login_at, which is correct after a successful login and
  // wrong after an administrative reset — the client list would show someone
  // as freshly active when they have not been back at all.
  unlockUser         : db.prepare(
    'UPDATE users SET failed_logins = 0, locked_until = NULL WHERE id = ?'
  ),

  // sessions
  insertSession      : db.prepare(`
    INSERT INTO sessions (id, user_id, expires_at, user_agent, ip, last_seen_at)
    VALUES (@id, @user_id, @expires_at, @user_agent, @ip, datetime('now'))
  `),
  // company_id is the company this session works in: the one it switched to,
  // while the user still holds that grant, else the user's home company. A
  // revoked grant therefore takes effect on the very next request.
  getSessionById     : db.prepare(`
    SELECT s.*, u.id AS uid, u.email, u.name AS user_name, u.role, u.locked_until,
           u.company_id AS home_company_id,
           CASE WHEN s.active_company_id IS NOT NULL
                 AND (s.active_company_id = u.company_id
                      OR EXISTS (SELECT 1 FROM user_companies uc
                                  WHERE uc.user_id = u.id AND uc.company_id = s.active_company_id))
                THEN s.active_company_id ELSE u.company_id END AS company_id
      FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.id = ? AND datetime(s.expires_at) > datetime('now')
  `),
  setSessionCompany  : db.prepare('UPDATE sessions SET active_company_id = ? WHERE id = ?'),
  // Every company a user may work in: home first, then the granted ones.
  listAccessibleCompanies: db.prepare(`
    SELECT c.id, c.name, CASE WHEN c.id = u.company_id THEN 1 ELSE 0 END AS is_home
      FROM users u JOIN companies c
        ON c.id = u.company_id
        OR c.id IN (SELECT company_id FROM user_companies WHERE user_id = u.id)
     WHERE u.id = ?
     ORDER BY is_home DESC, c.name
  `),
  listGrantedCompanies: db.prepare(`
    SELECT c.id, c.name FROM user_companies uc JOIN companies c ON c.id = uc.company_id
     WHERE uc.user_id = ? ORDER BY c.name
  `),
  deleteUserCompany  : db.prepare('DELETE FROM user_companies WHERE user_id = ? AND company_id = ?'),
  // ─── Password-reset / sign-in links ──────────────────────────────
  insertPasswordReset: db.prepare(`
    INSERT INTO password_resets (user_id, token_hash, purpose, expires_at, created_ip)
    VALUES (@user_id, @token_hash, @purpose, @expires_at, @created_ip)
  `),
  getPasswordReset   : db.prepare(`
    SELECT r.*, u.email, u.name AS user_name, u.role, u.company_id
      FROM password_resets r JOIN users u ON u.id = r.user_id
     WHERE r.token_hash = ?
  `),
  // Claims the token: only the first caller gets changes = 1.
  usePasswordReset   : db.prepare("UPDATE password_resets SET used_at = datetime('now') WHERE id = ? AND used_at IS NULL"),
  // A new link retires every earlier one, so only the newest e-mail works.
  retireUserResets   : db.prepare("UPDATE password_resets SET used_at = datetime('now') WHERE user_id = ? AND used_at IS NULL"),
  countRecentResets  : db.prepare('SELECT COUNT(*) AS n FROM password_resets WHERE user_id = ? AND created_at >= ?'),
  insertUserCompany  : db.prepare(`
    INSERT INTO user_companies (user_id, company_id, created_by)
    VALUES (@user_id, @company_id, @created_by)
    ON CONFLICT (user_id, company_id) DO NOTHING
  `),
  touchSession       : db.prepare("UPDATE sessions SET last_seen_at = datetime('now') WHERE id = ?"),
  touchAndExtendSession: db.prepare(
    "UPDATE sessions SET last_seen_at = datetime('now'), expires_at = ? WHERE id = ?"
  ),
  deleteSession      : db.prepare('DELETE FROM sessions WHERE id = ?'),
  deleteUserSessions : db.prepare('DELETE FROM sessions WHERE user_id = ?'),
  purgeExpired       : db.prepare("DELETE FROM sessions WHERE datetime(expires_at) <= datetime('now')"),

  // auth events
  logAuthEvent       : db.prepare(`
    INSERT INTO auth_events (user_id, email, event_type, ip, user_agent)
    VALUES (@user_id, @email, @event_type, @ip, @user_agent)
  `),

  // audit log (non-auth actions)
  logAuditEvent      : db.prepare(`
    INSERT INTO audit_events (actor_id, actor_email, action, resource, metadata, ip, user_agent)
    VALUES (@actor_id, @actor_email, @action, @resource, @metadata, @ip, @user_agent)
  `),

  // usage counters
  bumpUsage          : db.prepare(`
    INSERT INTO usage_counters (company_id, day, kind, amount) VALUES (@company_id, @day, @kind, @amount)
    ON CONFLICT(company_id, day, kind) DO UPDATE SET amount = amount + excluded.amount
  `),
  getUsage           : db.prepare(`
    SELECT amount FROM usage_counters WHERE company_id = ? AND day = ? AND kind = ?
  `),

  // superadmin headcount (to block deleting the last admin)
  countSuperadmins   : db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'superadmin'"),

  // ─── Named statements that used to be inline db.prepare() calls ──
  // (centralized so the postgres driver can implement the same catalog)
  getUserPasswordHash: db.prepare('SELECT password_hash FROM users WHERE id = ?'),
  companyExists      : db.prepare('SELECT 1 AS one FROM companies WHERE id = ?'),
  // Single positional param matched against two columns (better-sqlite3's
  // numbered ?1 params need object binding, so use `? IN (...)` instead).
  // A company may run two agents (outbound + optional inbound), so an event's
  // agent id has to be matched against both.
  companyByAgentId   : db.prepare(
    'SELECT id FROM companies WHERE ? IN (elevenlabs_agent_id, elevenlabs_agent_id_inbound)'
  ),
  // Agent ids change whenever an agent is recreated, which would orphan calls
  // placed by the previous one. The imported phone number id is stable, so it
  // is the fallback.
  companyByProviderPhoneNumberId: db.prepare(
    'SELECT id FROM companies WHERE elevenlabs_phone_number_id = ?'
  ),
  // Last resort: the E.164 number the call was placed to/from. This is the
  // 3CX DID, which outlives every provider-side identifier.
  companyByPhoneNumber: db.prepare('SELECT id FROM companies WHERE phone_number = ?'),
  setCompanySynced   : db.prepare(`
    UPDATE companies
       SET elevenlabs_agent_id  = ?,
           voice_provider       = 'elevenlabs',
           elevenlabs_synced_at = datetime('now'),
           last_synced_at       = datetime('now'),
           updated_at           = datetime('now')
     WHERE id = ?
  `),
  setCompanyElevenLabsPhone: db.prepare(`
    UPDATE companies
       SET elevenlabs_phone_number_id = @phone_number_id,
           phone_number               = COALESCE(@phone_number, phone_number),
           updated_at                 = datetime('now')
     WHERE id = @id
  `),
  // Moving a number to a new company must first release it from the old one,
  // or both rows claim it and no inbound call on that number can be attributed.
  // Scoped to THIS number and excluding the new owner — the whole point is not
  // to touch any other company's row. (The previous provider's bind-phone flow
  // did the same thing; it is preserved here because the reason still holds.)
  clearPhoneNumberOwner: db.prepare(`
    UPDATE companies SET phone_number = NULL, updated_at = datetime('now')
     WHERE phone_number = @value AND id <> @keep
  `),
  clearElevenLabsPhoneOwner: db.prepare(`
    UPDATE companies SET elevenlabs_phone_number_id = NULL, updated_at = datetime('now')
     WHERE elevenlabs_phone_number_id = @value AND id <> @keep
  `),
  setCompanyKbTool   : db.prepare(`
    UPDATE companies SET elevenlabs_kb_tool_id = @tool_id, updated_at = datetime('now') WHERE id = @id
  `),
  setCompanyBusinessProfile: db.prepare(`
    UPDATE companies SET business_profile = @business_profile, updated_at = datetime('now') WHERE id = @id
  `),

  // ─── Capabilities ───────────────────────────────────────────────
  listCompanyFeatures: db.prepare(
    'SELECT feature_key, enabled, config FROM company_features WHERE company_id = ?'
  ),
  getCompanyFeature  : db.prepare(
    'SELECT feature_key, enabled, config FROM company_features WHERE company_id = ? AND feature_key = ?'
  ),
  upsertCompanyFeature: db.prepare(`
    INSERT INTO company_features (company_id, feature_key, enabled, config)
    VALUES (@company_id, @feature_key, @enabled, @config)
    ON CONFLICT(company_id, feature_key) DO UPDATE SET
      enabled    = excluded.enabled,
      config     = excluded.config,
      updated_at = datetime('now')
  `),
  // Provider tool ids, one row per capability. The composite key is what makes
  // re-publishing update rather than duplicate.
  listCompanyTools   : db.prepare(
    'SELECT feature_key, elevenlabs_tool_id, config_hash FROM company_tools WHERE company_id = ?'
  ),
  upsertCompanyTool  : db.prepare(`
    INSERT INTO company_tools (company_id, feature_key, elevenlabs_tool_id, config_hash)
    VALUES (@company_id, @feature_key, @elevenlabs_tool_id, @config_hash)
    ON CONFLICT(company_id, feature_key) DO UPDATE SET
      elevenlabs_tool_id = excluded.elevenlabs_tool_id,
      config_hash        = excluded.config_hash,
      synced_at          = datetime('now')
  `),
  deleteCompanyTool  : db.prepare(
    'DELETE FROM company_tools WHERE company_id = @company_id AND feature_key = @feature_key'
  ),

  // ─── Customer requests ──────────────────────────────────────────
  // Every statement here is scoped by company_id in its WHERE clause, the
  // join included: a request must never surface another tenant's call, even
  // if a conversation id were ever shared or guessed.
  getCustomerRequestByConversation: db.prepare(`
    SELECT id, fields, estate_status FROM customer_requests
     WHERE company_id = ?1
       AND (conversation_id = ?2 OR conversation_id LIKE ?2 || '#%')
       AND request_type = ?3
     ORDER BY id DESC LIMIT 1
  `),
  insertCustomerRequest: db.prepare(`
    INSERT INTO customer_requests (company_id, conversation_id, request_type, customer_name, fields, channel, contact_phone)
    VALUES (@company_id, @conversation_id, @request_type, @customer_name, @fields, @channel, @contact_phone)
  `),
  updateCustomerRequestFields: db.prepare(`
    UPDATE customer_requests
       SET customer_name = @customer_name, fields = @fields, updated_at = datetime('now')
     WHERE id = @id AND company_id = @company_id
  `),
  listCustomerRequests: db.prepare(`
    SELECT r.id, r.conversation_id, r.request_type, r.status, r.customer_name,
           r.fields, r.staff_notes, r.created_at, r.updated_at,
           r.estate_status, r.estate_detail, r.estate_at, r.channel,
           COALESCE(r.contact_phone, c.caller_number) AS caller_number
      FROM customer_requests r
      LEFT JOIN calls c ON c.id = r.conversation_id AND c.company_id = r.company_id
     WHERE r.company_id = ?
     ORDER BY r.created_at DESC, r.id DESC
     LIMIT 500
  `),
  getCustomerRequest: db.prepare(
    'SELECT id, status, staff_notes FROM customer_requests WHERE id = ? AND company_id = ?'
  ),
  updateCustomerRequestStatus: db.prepare(`
    UPDATE customer_requests
       SET status = @status, staff_notes = @staff_notes, updated_at = datetime('now')
     WHERE id = @id AND company_id = @company_id
  `),
  // Sending requests on to the company's Estate (services/estate.js). The
  // customer's number comes from the call, as on the requests page -- or, for
  // one filed on WhatsApp, from the WhatsApp number it keeps.
  listRequestsForEstate: db.prepare(`
    SELECT r.id, r.request_type, r.customer_name, r.fields, r.estate_status, r.channel, c.direction AS call_direction,
           COALESCE(r.contact_phone, c.caller_number) AS caller_number
      FROM customer_requests r
      LEFT JOIN calls c ON c.id = r.conversation_id AND c.company_id = r.company_id
     WHERE r.company_id = ? AND r.conversation_id = ? ORDER BY r.id
  `),
  getRequestForEstate: db.prepare(`
    SELECT r.id, r.request_type, r.customer_name, r.fields, r.estate_status, r.channel, c.direction AS call_direction,
           r.estate_trace, COALESCE(r.contact_phone, c.caller_number) AS caller_number
      FROM customer_requests r
      LEFT JOIN calls c ON c.id = r.conversation_id AND c.company_id = r.company_id
     WHERE r.id = ? AND r.company_id = ?
  `),
  // Claimed before sending, so a replayed call or a second click sends nothing
  // twice. A retry may take one back that failed or was skipped -- never one
  // sent, nor one in flight.
  claimRequestEstate: db.prepare(`
    UPDATE customer_requests
       SET estate_status = 'pending', estate_detail = NULL, estate_trace = NULL, estate_at = datetime('now')
     WHERE id = @id AND company_id = @company_id
       AND (estate_status IS NULL OR (@retry = 1 AND estate_status IN ('failed', 'skipped')))
  `),
  finishRequestEstate: db.prepare(`
    UPDATE customer_requests
       SET estate_status = @status, estate_detail = @detail, estate_at = datetime('now')
     WHERE id = @id AND company_id = @company_id
  `),
  traceRequestEstate: db.prepare(`
    UPDATE customer_requests SET estate_trace = @trace WHERE id = @id AND company_id = @company_id
  `),

  // ─── Publish pipeline ───────────────────────────────────────────
  // A run is opened BEFORE any provider call so a process that dies mid-publish
  // still leaves evidence of what was attempted.
  insertPublishRun   : db.prepare(`
    INSERT INTO company_publish_runs (company_id, status, scenario_id, actor_email)
    VALUES (@company_id, 'running', @scenario_id, @actor_email)
  `),
  finishPublishRun   : db.prepare(`
    UPDATE company_publish_runs
       SET status = @status, steps = @steps, error = @error,
           failed_step = @failed_step, agent_id = @agent_id,
           finished_at = datetime('now')
     WHERE id = @id
  `),
  getLastPublishRun  : db.prepare(`
    SELECT * FROM company_publish_runs WHERE company_id = ? ORDER BY id DESC LIMIT 1
  `),
  // Mirrors the run's outcome onto the company so the UI can badge it without
  // joining the history table on every list render.
  setCompanyPublishStatus: db.prepare(`
    UPDATE companies
       SET publish_status = @status,
           published_at   = CASE WHEN @status = 'published' THEN datetime('now') ELSE published_at END,
           updated_at     = datetime('now')
     WHERE id = @id
  `),
  countWebhooksByStatus: db.prepare('SELECT COUNT(*) AS n FROM webhook_events WHERE status = ?'),
  listCompanyIdNames : db.prepare('SELECT id, name FROM companies'),
  getCompanyIdName   : db.prepare('SELECT id, name FROM companies WHERE id = ?'),
  companiesStats     : db.prepare(`
    SELECT c.id AS company_id,
      (SELECT COUNT(DISTINCT session_id) FROM chats WHERE company_id = c.id) AS chats,
      (SELECT COUNT(*) FROM calls WHERE company_id = c.id) AS calls,
      (SELECT MAX(ts) FROM (
        SELECT MAX(created_at) AS ts FROM chats WHERE company_id = c.id
        UNION ALL
        SELECT MAX(created_at) AS ts FROM calls WHERE company_id = c.id
      )) AS last_activity
    FROM companies c
  `),

  // webhook inbox — store-first-then-process for at-least-once delivery
  insertWebhookEvent : db.prepare(`
    INSERT INTO webhook_events (provider, event_id, event_type, raw_body, status)
    VALUES (@provider, @event_id, @event_type, @raw_body, 'pending')
    ON CONFLICT(provider, event_id) DO NOTHING
  `),
  markWebhookProcessed: db.prepare(`
    UPDATE webhook_events SET status = 'processed', processed_at = datetime('now') WHERE id = ?
  `),
  markWebhookFailed  : db.prepare(`
    UPDATE webhook_events
       SET status = CASE WHEN attempts + 1 >= 5 THEN 'failed' ELSE 'pending' END,
           attempts = attempts + 1,
           last_error = ?
     WHERE id = ?
  `),
  listPendingWebhooks: db.prepare(`
    SELECT * FROM webhook_events
     WHERE status = 'pending' AND attempts < 5
     ORDER BY received_at ASC LIMIT ?
  `),
  // Park an event we can no longer process (e.g. a Vapi event still pending in
  // the inbox when the Vapi driver was removed). The raw body is preserved —
  // only the status changes, so nothing is lost and the drain stops retrying
  // forever. 'skipped' is deliberately neither 'pending' nor 'failed', so it
  // drops out of the /health backlog counters instead of alerting.
  markWebhookSkipped : db.prepare(`
    UPDATE webhook_events
       SET status = 'skipped', last_error = ?, processed_at = datetime('now')
     WHERE id = ?
  `),


  // companies
  listCompanies      : db.prepare('SELECT * FROM companies ORDER BY created_at DESC'),
  getCompany         : db.prepare('SELECT * FROM companies WHERE id = ?'),
  claimOrphanCompanies: db.prepare('UPDATE companies SET user_id = ? WHERE user_id IS NULL'),
  // The provider's agent id is NOT settable through company CRUD — it is owned
  // by the voice sync (setCompanySynced), so a stray PUT can never point a
  // company at another tenant's agent.
  insertCompany      : db.prepare(`
    INSERT INTO companies (id, user_id, name, language, voice_id, phone_number, system_prompt, kb_text)
    VALUES (@id, @user_id, @name, @language, @voice_id, @phone_number, @system_prompt, @kb_text)
  `),
  updateCompanySettings: db.prepare(
    `UPDATE companies SET settings = @settings, updated_at = datetime('now') WHERE id = @id`
  ),
  getCompanyLoopchatToken: db.prepare('SELECT loopchat_token FROM companies WHERE id = ?'),
  setCompanyLoopchatToken: db.prepare(
    `UPDATE companies SET loopchat_token = @token, updated_at = datetime('now') WHERE id = @id`
  ),
  getCompanyEstateToken: db.prepare('SELECT estate_token, estate_secret, estate_system_key FROM companies WHERE id = ?'),
  setCompanyEstateSystemKey: db.prepare(
    `UPDATE companies SET estate_system_key = @key, updated_at = datetime('now') WHERE id = @id`
  ),
  setCompanyEstateSecret: db.prepare(
    `UPDATE companies SET estate_secret = @secret, updated_at = datetime('now') WHERE id = @id`
  ),
  setCompanyEstateToken: db.prepare(
    `UPDATE companies SET estate_token = @token, updated_at = datetime('now') WHERE id = @id`
  ),
  updateCompany      : db.prepare(`
    UPDATE companies SET
      name           = @name,
      language       = @language,
      voice_id       = @voice_id,
      phone_number   = @phone_number,
      system_prompt  = @system_prompt,
      kb_text        = @kb_text,
      updated_at     = datetime('now')
    WHERE id = @id
  `),
  deleteCompany      : db.prepare('DELETE FROM companies WHERE id = ?'),

  // chats
  insertChat         : db.prepare(`
    INSERT INTO chats (company_id, session_id, user_message, assistant_reply, channel, latency_ms, user_id)
    VALUES (@company_id, @session_id, @user_message, @assistant_reply, @channel, @latency_ms, @user_id)
  `),
  listChatsForCompany: db.prepare(`
    SELECT * FROM chats WHERE company_id = ? ORDER BY created_at DESC LIMIT ?
  `),
  listSessionsForCompany: db.prepare(`
    SELECT session_id,
           COUNT(*)               AS messages,
           MAX(created_at)        AS last_at,
           MAX(summary)           AS summary
    FROM chats
    WHERE company_id = ?
    GROUP BY session_id
    ORDER BY last_at DESC
    LIMIT ?
  `),
  // Company-scoped: session_id alone is guessable, so the tenant is always
  // part of the predicate (belt to the route guard's braces).
  getSession         : db.prepare('SELECT * FROM chats WHERE session_id = ? AND company_id = ? ORDER BY created_at ASC'),
  // Bounded variant for the LLM prompt path. getSession above stays unbounded
  // because the admin transcript viewer legitimately shows a whole session; this
  // one exists so a months-old WhatsApp thread does not read every row on every
  // single turn just to throw all but the last few away. `id` breaks ties
  // because created_at has second resolution and two messages can share one.
  // Caller reverses the rows back into chronological order.
  getSessionRecent   : db.prepare('SELECT * FROM chats WHERE session_id = ? AND company_id = ? ORDER BY created_at DESC, id DESC LIMIT ?'),
  setSessionSummary  : db.prepare('UPDATE chats SET summary = ? WHERE session_id = ? AND company_id = ?'),

  // calls
  // `assistant_id` holds the provider's agent identifier (ElevenLabs agent_id
  // today, a Vapi assistant id on historical rows). The column name predates
  // the provider migration and is kept so no historical row has to be rewritten.
  // WRITE RULE: a later event may FILL a field or CORRECT it, but must never
  // blank one. Provider events are partial and unordered — a
  // call_initiation_failure carries no caller number, start time or duration,
  // and may carry no agent id to resolve a company from. Assigning those
  // straight from `excluded` let one sparse event erase what an earlier
  // complete event (or the outbound stub) had already established: the
  // customer's number, the call's start time, even its company_id — which
  // under row-level security makes the row vanish from the tenant that owns
  // it. So EVERY column coalesces onto its current value.
  upsertCall         : db.prepare(`
    INSERT INTO calls (id, company_id, assistant_id, caller_number, duration_sec, started_at, ended_at, ended_reason, transcript, summary, cost_usd, direction, recording_url, structured_data, provider, provider_call_ref, has_recording, cost_credits)
    VALUES (@id, @company_id, @assistant_id, @caller_number, @duration_sec, @started_at, @ended_at, @ended_reason, @transcript, @summary, @cost_usd, COALESCE(@direction, 'inbound'), @recording_url, @structured_data, @provider, @provider_call_ref, COALESCE(@has_recording, 0), @cost_credits)
    ON CONFLICT(id) DO UPDATE SET
      company_id    = COALESCE(excluded.company_id, calls.company_id),
      assistant_id  = COALESCE(excluded.assistant_id, calls.assistant_id),
      caller_number = COALESCE(excluded.caller_number, calls.caller_number),
      duration_sec  = COALESCE(excluded.duration_sec, calls.duration_sec),
      started_at    = COALESCE(excluded.started_at, calls.started_at),
      ended_at      = COALESCE(excluded.ended_at, calls.ended_at),
      ended_reason  = COALESCE(excluded.ended_reason, calls.ended_reason),
      transcript    = COALESCE(excluded.transcript, calls.transcript),
      summary       = COALESCE(excluded.summary, calls.summary),
      cost_usd      = COALESCE(excluded.cost_usd, calls.cost_usd),
      cost_credits  = COALESCE(excluded.cost_credits, calls.cost_credits),
      -- direction is NOT NULL, so a "provider did not say" event cannot be
      -- expressed through excluded.direction (the INSERT would have had to
      -- bind NULL into a NOT NULL column). Read the PARAMETER instead: NULL
      -- means keep what the row already has, which is what stops an outbound
      -- stub being relabelled inbound by a late event that omits direction.
      direction     = CASE WHEN @direction IS NULL THEN calls.direction ELSE @direction END,
      recording_url = COALESCE(excluded.recording_url, calls.recording_url),
      structured_data = COALESCE(excluded.structured_data, calls.structured_data),
      provider      = COALESCE(excluded.provider, calls.provider),
      provider_call_ref = COALESCE(excluded.provider_call_ref, calls.provider_call_ref),
      -- Latches on: audio appearing is news, its absence in a partial event is not.
      has_recording = CASE WHEN @has_recording = 1 THEN 1 ELSE calls.has_recording END
  `),
  // Stub row written when we initiate an outbound call so the attempt is
  // visible in the Conversations table even before the provider's post-call
  // webhook arrives (or if it never does). Idempotent on call id — the later
  // upsert from the webhook fills in transcript/duration/etc.
  insertOutboundCallStub: db.prepare(`
    INSERT INTO calls (id, company_id, assistant_id, caller_number, started_at, direction, provider, provider_call_ref)
    VALUES (@id, @company_id, @assistant_id, @caller_number, datetime('now'), 'outbound', @provider, @provider_call_ref)
    ON CONFLICT(id) DO NOTHING
  `),
  setCallSummary     : db.prepare('UPDATE calls SET summary = ? WHERE id = ?'),
  listCallsForCompany: db.prepare('SELECT * FROM calls WHERE company_id = ? ORDER BY created_at DESC LIMIT ?'),
  listAllCalls       : db.prepare('SELECT * FROM calls ORDER BY created_at DESC LIMIT ?'),
  getCall            : db.prepare('SELECT * FROM calls WHERE id = ?'),

  // ─── RAG: KB documents + chunks ──────────────────────────
  insertDocument     : db.prepare(`
    INSERT INTO kb_documents (company_id, filename, mime_type, size_bytes, raw_text, raw_data, audience, metadata, version_group, version, is_active, status, updated_at)
    VALUES (@company_id, @filename, @mime_type, @size_bytes, @raw_text, @raw_data, @audience, @metadata, @version_group, @version, @is_active, @status, datetime('now'))
  `),
  setDocStatus       : db.prepare(`
    UPDATE kb_documents SET status = @status, updated_at = datetime('now') WHERE company_id = @company_id AND id = @id AND deleted_at IS NULL
  `),
  maxVersionInGroup  : db.prepare(`
    SELECT COALESCE(MAX(version), 0) AS max_version FROM kb_documents
     WHERE company_id = @company_id AND version_group = @version_group AND deleted_at IS NULL
  `),
  deactivateOtherVersions: db.prepare(`
    UPDATE kb_documents SET is_active = 0, updated_at = datetime('now')
     WHERE company_id = @company_id AND version_group = @version_group AND id <> @keep_id AND deleted_at IS NULL
  `),
  listVersionsInGroup: db.prepare(`
    SELECT id, filename, version, is_active, created_at, size_bytes,
           (SELECT COUNT(*) FROM kb_chunks WHERE document_id = kb_documents.id) AS chunk_count
      FROM kb_documents
     WHERE company_id = @company_id AND version_group = @version_group AND deleted_at IS NULL
     ORDER BY version DESC
  `),
  setVersionActive   : db.prepare(`
    UPDATE kb_documents SET is_active = @is_active, updated_at = datetime('now')
     WHERE company_id = @company_id AND id = @id AND deleted_at IS NULL
  `),
  insertChunk        : db.prepare(`
    INSERT INTO kb_chunks (company_id, document_id, chunk_index, text, embedding, token_count)
    VALUES (@company_id, @document_id, @chunk_index, @text, @embedding, @token_count)
  `),
  listDocuments      : db.prepare(`
    SELECT d.id, d.filename, d.mime_type, d.size_bytes, d.created_at, d.updated_at, d.audience, d.metadata,
           d.version_group, d.version, d.is_active, d.status,
           (SELECT COUNT(*) FROM kb_chunks WHERE document_id = d.id) AS chunk_count
    FROM kb_documents d
    WHERE d.company_id = ? AND d.deleted_at IS NULL
    ORDER BY d.created_at DESC
  `),
  getDocument        : db.prepare('SELECT * FROM kb_documents WHERE id = ? AND deleted_at IS NULL'),
  // Searchable documents' text, for the conflict scan. Matches retrieve's
  // "searchable" definition: active (NULL legacy counts as active) AND published.
  listCompanyDocTexts: db.prepare(`
    SELECT id, filename, raw_text FROM kb_documents
     WHERE company_id = ? AND deleted_at IS NULL
       AND (is_active = 1 OR is_active IS NULL)
       AND (status IS NULL OR status = 'published')
  `),
  // Soft-delete: mark + drop the searchable chunks so it won't be retrieved.
  // Audit log captures the operation; restoration is a manual SQL update.
  deleteDocument     : db.prepare("UPDATE kb_documents SET deleted_at = datetime('now') WHERE id = ? AND deleted_at IS NULL"),
  purgeDocumentChunks: db.prepare('DELETE FROM kb_chunks WHERE document_id = ?'),
  countCompanyChunks : db.prepare('SELECT COUNT(*) AS n FROM kb_chunks WHERE company_id = ?'),
  listCompanyChunks  : db.prepare(`
    SELECT id, document_id, chunk_index, text, embedding
    FROM kb_chunks WHERE company_id = ?
  `),
  listChunksForDoc   : db.prepare(`
    SELECT id, chunk_index, text, token_count
    FROM kb_chunks WHERE document_id = ? ORDER BY chunk_index ASC
  `),
  // Texts only (no embedding blobs) — keyword leg of the hybrid search — with
  // the audience of the document each belongs to (lib/kb-audience.js).
  listCompanyChunkTexts: db.prepare(`
    SELECT c.id, c.document_id, c.text, d.audience, d.is_active, d.status
      FROM kb_chunks c JOIN kb_documents d ON d.id = c.document_id
     WHERE c.company_id = ?
  `),
  updateChunkEmbedding: db.prepare(`
    UPDATE kb_chunks SET embedding = @embedding WHERE id = @id
  `),
  // All chunks for a company, ordered for stable concatenation. Used at
  // publish time to bake the KB into the agent's system prompt (the agent
  // cannot reach our DB while composing a reply, so we inline it once; the
  // in-call KB tool covers what the size cap had to truncate).
  listAllChunksForCompany: db.prepare(`
    SELECT c.id, c.document_id, c.chunk_index, c.text, d.filename, d.audience
      FROM kb_chunks c
      JOIN kb_documents d ON d.id = c.document_id
     WHERE c.company_id = ?
       AND d.deleted_at IS NULL
     ORDER BY d.id ASC, c.chunk_index ASC
  `),

  // ─── Scenarios (per-company AI agent configurations) ─────
  // Soft-deletes via deleted_at so we can show a "Recently Deleted" tab
  // without losing history. listScenarios excludes deleted rows by default.
  insertScenario     : db.prepare(`
    INSERT INTO scenarios (
      company_id, name, description, first_message, first_message_inbound,
      instruction_prompt, success_criteria, variables, is_active, language,
      knowledge_base_ids
    ) VALUES (
      @company_id, @name, @description, @first_message, @first_message_inbound,
      @instruction_prompt, @success_criteria, @variables, @is_active, @language,
      @knowledge_base_ids
    )
  `),
  updateScenario     : db.prepare(`
    UPDATE scenarios SET
      name                    = @name,
      description             = @description,
      first_message           = @first_message,
      first_message_inbound   = @first_message_inbound,
      instruction_prompt      = @instruction_prompt,
      success_criteria        = @success_criteria,
      variables               = @variables,
      is_active               = @is_active,
      language                = @language,
      knowledge_base_ids      = @knowledge_base_ids,
      updated_at              = datetime('now')
    WHERE id = @id AND deleted_at IS NULL
  `),
  // Set only the optional inbound prompt (additive — avoids touching the main
  // insert/update statements and their many call sites).
  setScenarioInboundPrompt: db.prepare(`
    UPDATE scenarios SET instruction_prompt_inbound = @v, updated_at = datetime('now')
     WHERE id = @id AND deleted_at IS NULL
  `),
  setCompanyInboundAssistant: db.prepare(
    `UPDATE companies SET elevenlabs_agent_id_inbound = @aid, updated_at = datetime('now') WHERE id = @id`
  ),
  listScenarios      : db.prepare(`
    SELECT id, company_id, name, description, language, is_active,
           created_at, updated_at,
           success_criteria
      FROM scenarios
     WHERE company_id = ? AND deleted_at IS NULL
     ORDER BY updated_at DESC
  `),
  listDeletedScenarios: db.prepare(`
    SELECT id, name, language, deleted_at
      FROM scenarios
     WHERE company_id = ? AND deleted_at IS NOT NULL
     ORDER BY deleted_at DESC
  `),
  getScenario        : db.prepare(`
    SELECT * FROM scenarios WHERE id = ? AND deleted_at IS NULL
  `),
  // Pick the scenario the chat handler will use. Latest active wins; if none
  // is active the platform falls back to company.system_prompt.
  getActiveScenarioForCompany: db.prepare(`
    SELECT * FROM scenarios
     WHERE company_id = ? AND is_active = 1 AND deleted_at IS NULL
     ORDER BY updated_at DESC LIMIT 1
  `),
  setScenarioActive  : db.prepare(`
    UPDATE scenarios SET is_active = @is_active, updated_at = datetime('now')
     WHERE id = @id AND deleted_at IS NULL
  `),
  // Used by the "exclusive activate" transaction below — clears all active
  // flags inside a company before we set the new winner. Optionally excludes
  // a scenario id we're about to flip ON so we don't toggle it twice.
  deactivateAllScenariosForCompany: db.prepare(`
    UPDATE scenarios
       SET is_active = 0, updated_at = datetime('now')
     WHERE company_id = @company_id
       AND id != @except_id
       AND is_active = 1
       AND deleted_at IS NULL
  `),
  softDeleteScenario : db.prepare(`
    UPDATE scenarios SET deleted_at = datetime('now'), is_active = 0
     WHERE id = ? AND deleted_at IS NULL
  `),
  // Helper used by the post-migration backfill to find every company that
  // currently has more than one active scenario.
  listCompaniesWithMultipleActives: db.prepare(`
    SELECT company_id, COUNT(*) AS n
      FROM scenarios
     WHERE is_active = 1 AND deleted_at IS NULL
     GROUP BY company_id
     HAVING n > 1
  `),
  pickNewestActiveScenarioId: db.prepare(`
    SELECT id FROM scenarios
     WHERE company_id = ? AND is_active = 1 AND deleted_at IS NULL
     ORDER BY updated_at DESC LIMIT 1
  `),
  restoreScenario    : db.prepare(`
    UPDATE scenarios SET deleted_at = NULL WHERE id = ?
  `),

  // ─── Scenario version history (rollback) ────────────────────
  insertScenarioVersion: db.prepare(`
    INSERT INTO scenario_versions
      (scenario_id, company_id, name, first_message, first_message_inbound, instruction_prompt, edited_by)
    VALUES
      (@scenario_id, @company_id, @name, @first_message, @first_message_inbound, @instruction_prompt, @edited_by)
  `),
  listScenarioVersions : db.prepare(`
    SELECT id, name, edited_by, created_at,
           length(instruction_prompt) AS prompt_len
      FROM scenario_versions
     WHERE scenario_id = ?
     ORDER BY created_at DESC, id DESC
     LIMIT 30
  `),
  getScenarioVersion   : db.prepare(`SELECT * FROM scenario_versions WHERE id = ?`),
  pruneScenarioVersions: db.prepare(`
    DELETE FROM scenario_versions
     WHERE scenario_id = ?
       AND id NOT IN (
         SELECT id FROM scenario_versions
          WHERE scenario_id = ?
          ORDER BY created_at DESC, id DESC
          LIMIT 30
       )
  `),

  // ─── API keys (public Agent API, per company) ───────────────
  insertApiKey       : db.prepare(`
    INSERT INTO api_keys (company_id, name, key_hash, prefix)
    VALUES (@company_id, @name, @key_hash, @prefix)
  `),
  listApiKeysForCompany: db.prepare(`
    SELECT id, name, prefix, created_at, last_used_at, revoked_at
      FROM api_keys WHERE company_id = ? ORDER BY created_at DESC
  `),
  getApiKeyByHash    : db.prepare(`
    SELECT k.*, c.id AS company_exists
      FROM api_keys k JOIN companies c ON c.id = k.company_id
     WHERE k.key_hash = ? AND k.revoked_at IS NULL
  `),
  touchApiKey        : db.prepare(`
    UPDATE api_keys SET last_used_at = datetime('now') WHERE id = ?
  `),
  revokeApiKey       : db.prepare(`
    UPDATE api_keys SET revoked_at = datetime('now')
     WHERE id = ? AND company_id = ? AND revoked_at IS NULL
  `),

  // ─── Campaigns (outbound dialer) ─────────────────────────────
  insertCampaign     : db.prepare(`
    INSERT INTO campaigns (company_id, name, status, start_hour, start_minute, end_hour, end_minute, max_concurrent, max_attempts, retry_delay_min, created_by)
    VALUES (@company_id, @name, 'draft', @start_hour, @start_minute, @end_hour, @end_minute, @max_concurrent, @max_attempts, @retry_delay_min, @created_by)
  `),
  // Campaign report: one round trip joining every contact to its call row.
  // LEFT JOIN because a contact may not have been dialled yet, or the
  // end-of-call webhook may not have landed. All report fields come from
  // here — no second query, no AI pass.
  campaignReportRows : db.prepare(`
    SELECT cc.id, cc.phone, cc.name, cc.status, cc.attempts, cc.last_attempt_at,
           cc.call_id, cc.last_error, cc.created_at,
           c.duration_sec, c.started_at AS call_started_at, c.ended_at AS call_ended_at,
           c.ended_reason, c.summary, c.structured_data, c.recording_url
      FROM campaign_contacts cc
      LEFT JOIN calls c ON c.id = cc.call_id
     WHERE cc.campaign_id = ?
     ORDER BY cc.id ASC
  `),
  getCampaign        : db.prepare('SELECT * FROM campaigns WHERE id = ?'),
  listCampaignsForCompany: db.prepare('SELECT * FROM campaigns WHERE company_id = ? ORDER BY created_at DESC'),
  listRunningCampaigns: db.prepare("SELECT * FROM campaigns WHERE status = 'running'"),
  setCampaignStatus  : db.prepare(`
    UPDATE campaigns SET status = @status, updated_at = datetime('now') WHERE id = @id
  `),
  startCampaign      : db.prepare(`
    UPDATE campaigns SET status = 'running', started_at = COALESCE(started_at, datetime('now')), updated_at = datetime('now')
     WHERE id = ? AND status IN ('draft','paused')
  `),
  completeCampaign   : db.prepare(`
    UPDATE campaigns SET status = 'completed', completed_at = datetime('now'), updated_at = datetime('now') WHERE id = ?
  `),
  insertCampaignContact: db.prepare(`
    INSERT INTO campaign_contacts (campaign_id, company_id, phone, name, variables)
    VALUES (@campaign_id, @company_id, @phone, @name, @variables)
  `),
  setContactNotBefore: db.prepare(`
    UPDATE campaign_contacts SET not_before = @not_before WHERE id = @id
  `),
  listCampaignContacts: db.prepare(`
    SELECT * FROM campaign_contacts WHERE campaign_id = ? ORDER BY id ASC LIMIT ?
  `),
  campaignContactStats: db.prepare(`
    SELECT status, COUNT(*) AS n FROM campaign_contacts WHERE campaign_id = ? GROUP BY status
  `),
  pickPendingContacts: db.prepare(`
    SELECT * FROM campaign_contacts WHERE campaign_id = ? AND status = 'pending'
       AND (not_before IS NULL OR not_before <= ?) ORDER BY id ASC LIMIT ?
  `),
  countCallingContacts: db.prepare(`
    SELECT COUNT(*) AS n FROM campaign_contacts WHERE campaign_id = ? AND status = 'calling'
  `),
  countRemainingContacts: db.prepare(`
    SELECT COUNT(*) AS n FROM campaign_contacts
     WHERE campaign_id = ? AND (status IN ('pending','calling')
        OR (status IN ('failed','no_answer') AND attempts < ?))
  `),
  // Atomic claim: only flips a *pending* row, so an overlapping tick (or a
  // second instance) can never double-dial the same contact.
  claimContact       : db.prepare(`
    UPDATE campaign_contacts
       SET status = 'calling', attempts = attempts + 1,
           last_attempt_at = @at, last_error = NULL
     WHERE id = @id AND status = 'pending'
  `),
  setContactCallId   : db.prepare('UPDATE campaign_contacts SET call_id = @call_id WHERE id = @id'),
  markContactError   : db.prepare(`
    UPDATE campaign_contacts SET status = 'failed', last_error = @err WHERE id = @id
  `),
  updateContactByCallId: db.prepare(`
    UPDATE campaign_contacts SET status = @status, last_error = @err
     WHERE call_id = @call_id AND status = 'calling'
  `),
  requeueRetryContacts: db.prepare(`
    UPDATE campaign_contacts SET status = 'pending'
     WHERE campaign_id = ? AND status IN ('failed','no_answer')
       AND attempts < ? AND (last_attempt_at IS NULL OR last_attempt_at <= ?)
  `),
  requeueStaleCalling: db.prepare(`
    UPDATE campaign_contacts SET status = 'failed', last_error = 'timeout: no end-of-call report'
     WHERE campaign_id = ? AND status = 'calling' AND last_attempt_at <= ?
  `),
  cancelCampaignContacts: db.prepare(`
    UPDATE campaign_contacts SET status = 'cancelled'
     WHERE campaign_id = ? AND status IN ('pending','calling')
  `),
  estateCalls: db.prepare(`
    SELECT cc.id, cc.name, cc.phone, cc.variables, cc.status, cc.attempts,
           cc.not_before, cc.last_attempt_at, cc.call_id, cc.last_error, cc.created_at,
           c.id AS campaign_id, c.name AS campaign_name, c.status AS campaign_status
      FROM campaign_contacts cc
      JOIN campaigns c ON c.id = cc.campaign_id
     WHERE cc.company_id = ? AND c.created_by = 'estate-webhook'
     ORDER BY cc.created_at DESC, cc.id DESC
     LIMIT ?
  `),

  // ─── Evals (golden questions + runs) ─────────────────────────
  insertEvalQuestion : db.prepare(`
    INSERT INTO eval_questions (company_id, question, expected) VALUES (@company_id, @question, @expected)
  `),
  listEvalQuestions  : db.prepare('SELECT * FROM eval_questions WHERE company_id = ? ORDER BY id ASC'),
  deleteEvalQuestion : db.prepare('DELETE FROM eval_questions WHERE id = ? AND company_id = ?'),
  insertEvalRun      : db.prepare(`
    INSERT INTO eval_runs (company_id, label, score, total, correct, partial, results)
    VALUES (@company_id, @label, @score, @total, @correct, @partial, @results)
  `),
  listEvalRuns       : db.prepare('SELECT id, label, score, total, correct, partial, created_at FROM eval_runs WHERE company_id = ? ORDER BY id DESC LIMIT 20'),
  getEvalRun         : db.prepare('SELECT * FROM eval_runs WHERE id = ? AND company_id = ?'),

  // ─── Audit log (read side) ───────────────────────────────────
  listAuditEvents    : db.prepare(`
    SELECT id, actor_email, action, resource, metadata, ip, created_at
      FROM audit_events ORDER BY id DESC LIMIT ?
  `),

  // ─── WhatsApp sessions ──────────────────────────────────────
  // Read-only, and nothing reads it today. The public Agent API used to resume
  // a text thread through a provider-issued chat id stored here; it now rebuilds
  // history from `chats` (sql.getSession), which cannot expire. The table and
  // this accessor are kept so historical rows remain inspectable — there is no
  // writer any more, deliberately.
  getWhatsappSession   : db.prepare(`
    SELECT vapi_chat_id FROM whatsapp_sessions
     WHERE company_id = ? AND customer_phone = ?
  `),

  // ─── Dashboard analytics ─────────────────────────────────
  // All aggregations accept @from/@to (ISO timestamps) and optional @company_id
  // (pass NULL for platform-wide stats). Keeping them as raw COUNT/AVG so the
  // dashboard doesn't have to scan whole tables in JS.
  countCallsInRange    : db.prepare(`
    SELECT COUNT(*) AS n FROM calls
     WHERE created_at BETWEEN @from AND @to
       AND (@company_id IS NULL OR company_id = @company_id)
  `),
  avgCallDurationInRange: db.prepare(`
    SELECT AVG(duration_sec) AS avg_dur FROM calls
     WHERE created_at BETWEEN @from AND @to
       AND duration_sec IS NOT NULL AND duration_sec > 0
       AND (@company_id IS NULL OR company_id = @company_id)
  `),
  // "Successful" call = lasted ≥10s and didn't end with an error reason.
  // Crude proxy until we add an explicit outcome column.
  callSuccessRateInRange: db.prepare(`
    SELECT
      SUM(CASE
            WHEN duration_sec >= 10
             AND COALESCE(ended_reason,'') NOT IN ('error','failed','no-answer','silence-timed-out','customer-did-not-give-microphone-permission')
          THEN 1 ELSE 0 END) AS ok,
      COUNT(*) AS total
    FROM calls
    WHERE created_at BETWEEN @from AND @to
      AND (@company_id IS NULL OR company_id = @company_id)
  `),
  countChatSessionsInRange: db.prepare(`
    SELECT COUNT(DISTINCT session_id) AS n FROM chats
     WHERE created_at BETWEEN @from AND @to
       AND (@company_id IS NULL OR company_id = @company_id)
  `),
  countActiveCompanies: db.prepare(`
    SELECT COUNT(DISTINCT id) AS n FROM companies
     WHERE elevenlabs_agent_id IS NOT NULL
       AND (@company_id IS NULL OR id = @company_id)
  `),
  // Hourly bucket — used for the inbound/outbound chart. SQLite uses substr
  // because strftime against TEXT created_at with trailing fractional seconds
  // sometimes returns NULL on Windows builds.
  callsPerHourInRange : db.prepare(`
    SELECT substr(created_at, 12, 2) AS hour,
           COALESCE(direction, 'inbound') AS direction,
           COUNT(*) AS n
      FROM calls
     WHERE created_at BETWEEN @from AND @to
       AND (@company_id IS NULL OR company_id = @company_id)
     GROUP BY hour, COALESCE(direction, 'inbound')
  `),
  // Per-company consumption, inbound and outbound apart. A row with no
  // direction is inbound, as everywhere else; a call that never connected
  // counts as a call with zero seconds. Calls not yet tied to a company are
  // left out: there is no one to attribute them to. `to` is EXCLUSIVE (the
  // start of the next period): created_at can carry fractional seconds, which
  // an inclusive "23:59:59" bound would silently drop.
  usageByCompanyInRange: db.prepare(`
    SELECT company_id,
           SUM(CASE WHEN COALESCE(direction, 'inbound') = 'outbound' THEN 0 ELSE 1 END) AS inbound_calls,
           SUM(CASE WHEN COALESCE(direction, 'inbound') = 'outbound' THEN 0 ELSE COALESCE(duration_sec, 0) END) AS inbound_sec,
           SUM(CASE WHEN COALESCE(direction, 'inbound') = 'outbound' THEN 0 ELSE COALESCE(cost_credits, 0) END) AS inbound_credits,
           SUM(CASE WHEN COALESCE(direction, 'inbound') = 'outbound' THEN 1 ELSE 0 END) AS outbound_calls,
           SUM(CASE WHEN COALESCE(direction, 'inbound') = 'outbound' THEN COALESCE(duration_sec, 0) ELSE 0 END) AS outbound_sec,
           SUM(CASE WHEN COALESCE(direction, 'inbound') = 'outbound' THEN COALESCE(cost_credits, 0) ELSE 0 END) AS outbound_credits
      FROM calls
     WHERE created_at >= @from AND created_at < @to
       AND company_id IS NOT NULL
       AND (@company_id IS NULL OR company_id = @company_id)
     GROUP BY company_id
  `),
  // ─── WhatsApp (LoopChat) ────────────────────────────────────────
  // ON CONFLICT DO NOTHING: a redelivered event, or a second attempt at a
  // call's follow-up, inserts nothing (changes = 0) and is skipped.
  insertWhatsappMessage: db.prepare(`
    INSERT INTO whatsapp_messages
      (company_id, channel_id, contact_phone, direction, kind, body, status, detail, event_id, provider_message_id, call_id)
    VALUES (@company_id, @channel_id, @contact_phone, @direction, @kind, @body, @status, @detail, @event_id, @provider_message_id, @call_id)
    ON CONFLICT DO NOTHING
  `),
  updateWhatsappMessage: db.prepare(`
    UPDATE whatsapp_messages SET status = @status, detail = @detail, provider_message_id = @provider_message_id, body = COALESCE(@body, body)
     WHERE id = @id
  `),
  listWhatsappMessages: db.prepare(`
    SELECT id, channel_id, contact_phone, direction, kind, body, status, detail, call_id, created_at
      FROM whatsapp_messages WHERE company_id = ? ORDER BY id DESC LIMIT ?
  `),
  getWhatsappThread: db.prepare('SELECT * FROM whatsapp_threads WHERE channel_id = ? AND contact_phone = ?'),
  upsertWhatsappThread: db.prepare(`
    INSERT INTO whatsapp_threads (company_id, channel_id, contact_phone, ai_paused, paused_by, conversation_id, updated_at)
    VALUES (@company_id, @channel_id, @contact_phone, @ai_paused, @paused_by, @conversation_id, datetime('now'))
    ON CONFLICT (channel_id, contact_phone) DO UPDATE SET
      company_id = excluded.company_id, ai_paused = excluded.ai_paused,
      paused_by = excluded.paused_by, conversation_id = excluded.conversation_id,
      updated_at = excluded.updated_at
  `),
  whatsappUsageByCompanyInRange: db.prepare(`
    SELECT company_id,
           SUM(CASE WHEN direction = 'in' THEN 1 ELSE 0 END) AS received,
           SUM(CASE WHEN direction = 'out' AND kind = 'text' AND status = 'sent' THEN 1 ELSE 0 END) AS replies,
           SUM(CASE WHEN direction = 'out' AND kind = 'template' AND status = 'sent' THEN 1 ELSE 0 END) AS templates,
           SUM(CASE WHEN direction = 'out' AND status = 'failed' THEN 1 ELSE 0 END) AS failed
      FROM whatsapp_messages
     WHERE created_at >= @from AND created_at < @to
       AND (@company_id IS NULL OR company_id = @company_id)
     GROUP BY company_id
  `),
  // The messages that count towards a WhatsApp package (lib/whatsapp-billing.js):
  // received, or sent and taken by LoopChat. Every number active in the
  // period, with its earlier messages too, so a conversation already open when
  // the period starts is seen whole and never counted twice.
  listWhatsappForBilling: db.prepare(`
    SELECT contact_phone, created_at, direction FROM whatsapp_messages
     WHERE company_id = @company_id AND created_at < @to AND contact_phone IS NOT NULL
       AND (direction = 'in' OR status = 'sent')
       AND contact_phone IN (SELECT contact_phone FROM whatsapp_messages
                              WHERE company_id = @company_id AND created_at >= @from AND created_at < @to)
     ORDER BY contact_phone, created_at, id
  `),
  listRequestsForConversation: db.prepare(`
    SELECT request_type, customer_name FROM customer_requests
     WHERE company_id = ? AND conversation_id = ? ORDER BY id
  `),

  // ─── Invoices ────────────────────────────────────────────────────
  listOutboundDurations: db.prepare(`
    SELECT COALESCE(duration_sec, 0) AS duration_sec FROM calls
     WHERE company_id = ? AND direction = 'outbound' AND created_at >= ? AND created_at < ?
  `),
  inboundTotals: db.prepare(`
    SELECT COUNT(*) AS calls, COALESCE(SUM(duration_sec), 0) AS seconds FROM calls
     WHERE company_id = ? AND COALESCE(direction, 'inbound') <> 'outbound' AND created_at >= ? AND created_at < ?
  `),
  insertInvoice: db.prepare(`
    INSERT INTO invoices (company_id, number, month, subtotal, vat, total, data, status, created_by)
    VALUES (@company_id, @number, @month, @subtotal, @vat, @total, @data, @status, @created_by)
    ON CONFLICT DO NOTHING
  `),
  getInvoice: db.prepare('SELECT * FROM invoices WHERE id = ?'),
  updateInvoiceSnapshot: db.prepare(`
    UPDATE invoices SET subtotal = @subtotal, vat = @vat, total = @total, data = @data, status = @status, updated_at = datetime('now')
     WHERE id = @id
  `),
  getInvoiceForMonth: db.prepare('SELECT * FROM invoices WHERE company_id = ? AND month = ?'),
  listInvoicesForCompany: db.prepare(`
    SELECT id, company_id, number, month, subtotal, vat, total, status, sent_to, sent_at, error, created_at, updated_at
      FROM invoices WHERE company_id = ? ORDER BY month DESC
  `),
  lastInvoiceNumber: db.prepare('SELECT number FROM invoices WHERE number LIKE ? ORDER BY number DESC LIMIT 1'),
  updateInvoiceDelivery: db.prepare(`
    UPDATE invoices SET status = @status, sent_to = @sent_to, sent_at = COALESCE(@sent_at, sent_at),
                        error = @error, updated_at = datetime('now')
     WHERE id = @id
  `),
  getPlatformSetting: db.prepare('SELECT value FROM platform_settings WHERE key = ?'),
  setPlatformSetting: db.prepare(`
    INSERT INTO platform_settings (key, value, updated_by, updated_at) VALUES (@key, @value, @updated_by, datetime('now'))
    ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = excluded.updated_at
  `),

  chatsPerHourInRange : db.prepare(`
    SELECT substr(created_at, 12, 2) AS hour, COUNT(*) AS n
      FROM chats
     WHERE created_at BETWEEN @from AND @to
       AND (@company_id IS NULL OR company_id = @company_id)
     GROUP BY hour
  `),
};

// Auto-seed companies from local JSON files if the database is completely empty.
// This is extremely helpful on a fresh Railway Persistent Volume deployment.
try {
  const count = db.prepare('SELECT COUNT(*) AS n FROM companies').get().n;
  if (count === 0) {
    const fs = require('fs');
    const path = require('path');
    const dir = path.join(__dirname, 'companies');
    if (fs.existsSync(dir)) {
      const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
      console.log(`[Auto-Seed] Empty database detected. Seeding from ${files.length} company files...`);
      for (const f of files) {
        const cfg = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
        const kbPath = path.join(dir, `${cfg.id}.kb.md`);
        const kb = fs.existsSync(kbPath) ? fs.readFileSync(kbPath, 'utf8') : null;
        db.prepare(`
          INSERT INTO companies (id, name, language, voice_id, phone_number, system_prompt, kb_text)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(
          cfg.id,
          cfg.name,
          cfg.language || 'ar-SA',
          cfg.voice_id || process.env.ELEVENLABS_VOICE_ID || null,
          cfg.phone_number || null,
          cfg.systemPrompt,
          kb
        );
        console.log(`[Auto-Seed] Created company: ${cfg.id} (${cfg.name})`);
      }
    }
  }
} catch (e) {
  console.error('[Auto-Seed] Failed to auto-seed database:', e.message);
}

// One-time cleanup: drop the legacy demo seed companies if they're still
// around. The seed JSON files have been deleted from disk, but volumes
// created when the files still existed will already have these rows.
// Idempotent — a no-op once the rows are gone.
try {
  const r = db.prepare("DELETE FROM companies WHERE id IN ('acme', 'techstore')").run();
  if (r.changes) console.log(`[Cleanup] Removed ${r.changes} demo seed companies`);
} catch (e) {
  console.error('[Cleanup] demo companies failed:', e.message);
}

// ─── Startup backfill: enforce one-active-scenario per company ─────
// Older databases let several scenarios stay flagged is_active=1 at once.
// The new policy is single-active per company; pick the most recently
// edited one as the winner and clear the rest.
try {
  const dupes = sql.listCompaniesWithMultipleActives.all();
  for (const { company_id } of dupes) {
    const winner = sql.pickNewestActiveScenarioId.get(company_id);
    if (!winner) continue;
    sql.deactivateAllScenariosForCompany.run({ company_id, except_id: winner.id });
    console.log(`[Backfill] company=${company_id} → kept scenario ${winner.id} active`);
  }
} catch (e) {
  console.error('[Backfill] one-active-scenario failed:', e.message);
}

// ─── Driver-agnostic helpers (same API shape as db-postgres.js) ────
// Dynamic SQL with ?-placeholders; named statements live in sql above.
const get = (text, params = []) => db.prepare(text).get(...params);
const all = (text, params = []) => db.prepare(text).all(...params);
const run = (text, params = []) => db.prepare(text).run(...params);

// Async-friendly transaction wrapper. better-sqlite3 db.transaction()
// requires a sync fn, but the pg driver is async — so both drivers expose
// withTransaction(asyncFn). Under sqlite the BEGIN/COMMIT pair is manual;
// Node is single-threaded and every statement inside is sync, so nothing
// interleaves as long as callers do not await external I/O mid-transaction
// (the existing call sites do not).
async function withTransaction(fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const r = await fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch {}
    throw e;
  }
}

async function initDb() { /* schema applied synchronously at require */ }
async function healthCheck() { db.prepare('SELECT 1').get(); return true; }
async function close() { try { db.close(); } catch {} }

// ensureUniquePhoneOwnership is exported so the regression suite can re-run it
// against a database that already holds a duplicate — the branch that must
// report the conflict instead of taking the process down.
module.exports = {
  db, sql, get, all, run, withTransaction, initDb, healthCheck, close, isPg: false,
  ensureUniquePhoneOwnership,
};
