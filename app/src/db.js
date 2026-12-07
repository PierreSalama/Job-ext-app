// JAT v11 — SQLite store (node-sqlite3-wasm).
// File: userData/jat.db. All access goes through this module; the extension
// and both dashboard hosts talk to it via the REST server only.
//
// Engine choice: node-sqlite3-wasm = real SQLite compiled to WASM with
// synchronous file-backed I/O and ZERO native compilation. better-sqlite3
// required the ClangCL MSVC toolset for Electron-ABI rebuilds (MSB8020 on
// this machine, and a per-Electron-version rebuild treadmill on CI). At
// personal-tracker scale the WASM engine is more than fast enough, and the
// entire native-build failure class disappears.
//
// Design notes:
//  • Versioned migrations via PRAGMA user_version; pre-upgrade backup copy.
//  • Dedup via normalized columns (norm_key, job_url_norm) with indexes.
//  • upsertJob is forward-only on status (pipeline); patchJob (manual) can
//    move anywhere and distinguishes null (clear) from undefined (keep).
//  • All SQL uses positional '?' params (wasm driver's safest binding mode).

const { Database } = require('node-sqlite3-wasm');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { DEFAULTS } = require('./config');
const { scope } = require('./logger');
const { score: fitScore } = require('./fit');   // P7: deterministic fit baseline for rankJob
const answerShape = require('./answer-shape');  // recall gates: same-company + sane answer shape

const log = scope('db');

// ---- Status FSM (mirror of extension/lib/status.js — keep in lockstep) ----
const STATUS_ORDER = {
  started: 10, submitted: 20, contacted: 30,
  assessment: 35,                                  // online assessment / coding challenge / take-home
  interview_1: 40, interview_2: 50, interview_final: 60,
  offer: 70, hired: 80,
  rejected: 90, withdrawn: 91, ghosted: 92,
};
const TERMINAL = new Set(['hired', 'rejected', 'withdrawn', 'ghosted']);

const QUEUE_STATES = new Set([
  'queued', 'scheduled', 'running', 'awaiting_review', 'awaiting_input',
  'parked', 'done', 'failed', 'skipped',
]);

function uid(prefix) { return `${prefix}_${crypto.randomUUID()}`; }
function now() { return new Date().toISOString(); }
function normKey(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

const KEEP_PARAMS = new Set(['currentjobid', 'jk', 'gh_jid', 'ashby_jid', 'jobid', 'job_id']);
function normJobUrl(raw) {
  if (!raw) return '';
  try {
    const u = new URL(raw);
    const keep = new URLSearchParams();
    for (const [k, v] of u.searchParams) {
      if (KEEP_PARAMS.has(k.toLowerCase())) keep.set(k.toLowerCase(), v);
    }
    const q = keep.toString();
    return (u.origin + u.pathname.replace(/\/+$/, '')).toLowerCase() + (q ? `?${q}` : '');
  } catch { return String(raw).toLowerCase(); }
}

function safeParse(json, fallback) {
  if (json == null || json === '') return fallback;
  try { return JSON.parse(json); } catch { return fallback; }
}

function deepMerge(base, over) {
  if (over === undefined) return base;
  if (base === null || typeof base !== 'object' || Array.isArray(base)) return over;
  if (over === null || typeof over !== 'object' || Array.isArray(over)) return over;
  const out = { ...base };
  for (const k of Object.keys(over)) out[k] = deepMerge(base[k], over[k]);
  return out;
}

// Work-mode words a user may have (wrongly) typed into `locations`. A location is
// ALWAYS a geography; remote/hybrid/onsite is a SEPARATE filter. Folding these out of
// `locations` fixes the borderless-"remote" bug (dad set "remote" → applied worldwide).
const WORK_MODE_BY_WORD = {
  'remote': 'remote', 'work from home': 'remote', 'wfh': 'remote', 'anywhere': 'remote',
  'hybrid': 'hybrid',
  'onsite': 'onsite', 'on-site': 'onsite', 'on site': 'onsite', 'in office': 'onsite', 'in-office': 'onsite',
};

// Pure, idempotent repair of an autoApply settings object: a location is always a
// geography; work-mode words are stripped from `locations` and folded into `workModes`;
// if `locations` ends up empty it defaults to [country] so EVERY search is geo-scoped
// (a search can never be borderless again). Runs on every load → auto-repairs bad
// stored configs (e.g. dad's "remote" location) without a one-shot migration. Safe to
// run twice: a clean config is returned unchanged.
function normalizeAutoApply(aa) {
  if (!aa || typeof aa !== 'object') return aa;
  const country = (typeof aa.country === 'string' && aa.country.trim()) ? aa.country.trim() : 'Canada';
  const rawLocations = Array.isArray(aa.locations) ? aa.locations : [];
  const rawModes = Array.isArray(aa.workModes) ? aa.workModes : [];
  const modes = new Set(rawModes.map((m) => String(m).trim().toLowerCase()).filter((m) => ['remote', 'hybrid', 'onsite'].includes(m)));
  const cleanLocations = [];
  const seen = new Set();
  for (const raw of rawLocations) {
    const loc = String(raw == null ? '' : raw).trim();
    if (!loc) continue;
    const mode = WORK_MODE_BY_WORD[loc.toLowerCase()];
    if (mode) { modes.add(mode); continue; }   // it was a work-mode masquerading as a location → fold out
    const key = loc.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    cleanLocations.push(loc);
  }
  // A search must ALWAYS be geo-scoped — never borderless.
  if (!cleanLocations.length) cleanLocations.push(country);
  const order = ['remote', 'hybrid', 'onsite'];
  const workModes = order.filter((m) => modes.has(m));
  return { ...aa, country, locations: cleanLocations, workModes };
}

let db = null;
let userDir = null;

// ---- thin driver helpers (positional params only) ----
// Guard against use after close() (e.g. an in-flight gmail tick racing
// will-quit) — fail loudly rather than dereferencing a null handle.
function run(sql, params = []) { if (!db) throw new Error('database is closed'); return db.run(sql, params); }
function get(sql, params = []) { if (!db) throw new Error('database is closed'); return db.get(sql, params); }
function all(sql, params = []) { if (!db) throw new Error('database is closed'); return db.all(sql, params); }
function exec(sql) { if (!db) throw new Error('database is closed'); return db.exec(sql); }

// Reentrant transaction: only the OUTERMOST call issues BEGIN/COMMIT/ROLLBACK.
// node-sqlite3-wasm throws on nested BEGIN, so this lets db helpers that each
// open a transaction (saveProfile, patchJob, …) be safely composed inside a
// larger one (server-side job+event atomicity, importAll, …).
let txDepth = 0;
function transaction(fn) {
  const outer = txDepth === 0;
  if (outer) exec('BEGIN');
  txDepth++;
  try {
    const r = fn();
    txDepth--;
    if (outer) exec('COMMIT');
    return r;
  } catch (e) {
    txDepth--;
    if (outer) { try { exec('ROLLBACK'); } catch {} }
    throw e;
  }
}

// ============================================================
// Migrations
// ============================================================
const MIGRATIONS = [
  // v1 — full v11 schema
  () => {
    exec(`
      CREATE TABLE jobs (
        id              TEXT PRIMARY KEY,
        external_id     TEXT,
        source          TEXT,
        status          TEXT NOT NULL,
        title           TEXT,
        company         TEXT,
        location        TEXT,
        job_url         TEXT,
        job_url_norm    TEXT,
        norm_key        TEXT,
        description     TEXT,
        compensation    TEXT,
        work_mode       TEXT,
        employment_type TEXT,
        attachments     TEXT,
        answers         TEXT,
        notes           TEXT,
        next_action     TEXT,
        due_at          TEXT,
        needs_review    INTEGER NOT NULL DEFAULT 0,
        fit_score       INTEGER,
        fit_data        TEXT,
        tags            TEXT,
        created_at      TEXT NOT NULL,
        updated_at      TEXT NOT NULL,
        submitted_at    TEXT
      );
      CREATE INDEX idx_jobs_status   ON jobs(status);
      CREATE INDEX idx_jobs_external ON jobs(source, external_id);
      CREATE INDEX idx_jobs_updated  ON jobs(updated_at DESC);
      CREATE INDEX idx_jobs_normkey  ON jobs(norm_key);
      CREATE INDEX idx_jobs_urlnorm  ON jobs(job_url_norm);

      CREATE TABLE events (
        id        TEXT PRIMARY KEY,
        job_id    TEXT NOT NULL,
        type      TEXT NOT NULL,
        source    TEXT,
        timestamp TEXT NOT NULL,
        summary   TEXT,
        data      TEXT,
        FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE CASCADE
      );
      CREATE INDEX idx_events_job ON events(job_id, timestamp DESC);
      CREATE INDEX idx_events_ts  ON events(timestamp DESC);

      CREATE TABLE settings (
        section TEXT PRIMARY KEY,
        value   TEXT NOT NULL
      );

      CREATE TABLE qa (
        id            TEXT PRIMARY KEY,
        question_norm TEXT NOT NULL UNIQUE,
        question      TEXT NOT NULL,
        answer        TEXT NOT NULL,
        seen_count    INTEGER NOT NULL DEFAULT 1,
        sources       TEXT,
        updated_at    TEXT NOT NULL
      );
      CREATE INDEX idx_qa_norm ON qa(question_norm);

      CREATE TABLE profiles (
        id                 TEXT PRIMARY KEY,
        name               TEXT NOT NULL,
        is_default         INTEGER NOT NULL DEFAULT 0,
        source_assignments TEXT,
        data               TEXT NOT NULL,
        updated_at         TEXT NOT NULL
      );

      CREATE TABLE documents (
        id           TEXT PRIMARY KEY,
        name         TEXT NOT NULL,
        role         TEXT NOT NULL DEFAULT 'resume',
        file_path    TEXT NOT NULL,
        text_content TEXT,
        size_bytes   INTEGER NOT NULL DEFAULT 0,
        mime         TEXT,
        is_default   INTEGER NOT NULL DEFAULT 0,
        created_at   TEXT NOT NULL
      );

      CREATE TABLE auto_apply_tasks (
        id           TEXT PRIMARY KEY,
        job_id       TEXT NOT NULL,
        state        TEXT NOT NULL DEFAULT 'queued',
        mode         TEXT NOT NULL DEFAULT 'review',
        scheduled_at TEXT,
        attempts     INTEGER NOT NULL DEFAULT 0,
        last_error   TEXT,
        transcript   TEXT,
        created_at   TEXT NOT NULL,
        updated_at   TEXT NOT NULL,
        FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE CASCADE
      );
      CREATE INDEX idx_queue_state ON auto_apply_tasks(state, scheduled_at);

      CREATE TABLE ai_log (
        id             TEXT PRIMARY KEY,
        ts             TEXT NOT NULL,
        provider       TEXT,
        model          TEXT,
        kind           TEXT,
        ms             INTEGER,
        ok             INTEGER NOT NULL DEFAULT 1,
        error          TEXT,
        prompt_chars   INTEGER,
        response_chars INTEGER
      );
      CREATE INDEX idx_ailog_ts ON ai_log(ts DESC);

      CREATE TABLE kv (
        key   TEXT PRIMARY KEY,
        value TEXT
      );
    `);
  },

  // v2 — dynamic profile store + document indexing/folders
  () => {
    exec(`
      CREATE TABLE profile_fields (
        id            TEXT PRIMARY KEY,
        key_norm      TEXT NOT NULL UNIQUE,   -- canonical (EN+FR-collapsed) question key
        label         TEXT NOT NULL,          -- human label, original language
        locale        TEXT NOT NULL DEFAULT 'en',
        value         TEXT,
        field_type    TEXT,                   -- text | select | checkbox | …
        source_job_id TEXT,                   -- last application this came from
        source        TEXT,                   -- host/board it was learned on
        confidence    REAL NOT NULL DEFAULT 0.5,
        locked        INTEGER NOT NULL DEFAULT 0,  -- user edited → harvest won't overwrite
        seen_count    INTEGER NOT NULL DEFAULT 1,
        updated_at    TEXT NOT NULL,
        created_at    TEXT NOT NULL
      );
      CREATE INDEX idx_pf_norm ON profile_fields(key_norm);

      CREATE TABLE document_folders (
        id            TEXT PRIMARY KEY,
        path          TEXT NOT NULL UNIQUE,
        label         TEXT,
        role_hint     TEXT,                   -- default role for files found here
        file_count    INTEGER NOT NULL DEFAULT 0,
        last_scan_at  TEXT,
        enabled       INTEGER NOT NULL DEFAULT 1,
        created_at    TEXT NOT NULL
      );

      ALTER TABLE documents ADD COLUMN keywords      TEXT;     -- JSON array
      ALTER TABLE documents ADD COLUMN last_modified TEXT;     -- source file mtime
      ALTER TABLE documents ADD COLUMN indexed_at    TEXT;     -- when text/keywords computed
      ALTER TABLE documents ADD COLUMN folder_id     TEXT;     -- → document_folders.id
      ALTER TABLE documents ADD COLUMN source        TEXT;     -- upload | application | folder

      UPDATE documents SET role = 'cover_letter' WHERE role = 'coverLetter';
      UPDATE documents SET source = 'upload' WHERE source IS NULL;
    `);
  },

  // v3 — document designations + index ranking
  () => {
    exec(`
      ALTER TABLE documents ADD COLUMN label      TEXT;                       -- user designation ("Master CV")
      ALTER TABLE documents ADD COLUMN importance INTEGER NOT NULL DEFAULT 0; -- index ranking (folder scan)
    `);
  },

  // v4 — auto-apply self-healing: park metadata on a task
  () => {
    exec(`
      ALTER TABLE auto_apply_tasks ADD COLUMN park_reason       TEXT;   -- why it didn't go through
      ALTER TABLE auto_apply_tasks ADD COLUMN pending_questions TEXT;   -- JSON [{question,fieldType,options,reason}]
    `);
  },

  // v5 — email integration: a synced-emails table associated to jobs.
  () => {
    exec(`
      CREATE TABLE emails (
        id            TEXT PRIMARY KEY,
        account_id    TEXT NOT NULL,                 -- which connected mailbox
        provider      TEXT,                          -- gmail | outlook | yahoo | imap
        uid           INTEGER,                        -- IMAP UID (per account+folder) — dedup key
        message_id    TEXT,                           -- RFC822 Message-ID (cross-account dedup)
        thread_id     TEXT,
        from_addr     TEXT,
        from_name     TEXT,
        to_addr       TEXT,
        subject       TEXT,
        snippet       TEXT,                           -- short preview
        body          TEXT,                           -- plain-text body (capped)
        sent_at       TEXT,                           -- ISO; the email's Date
        category      TEXT,                           -- application_confirmation|recruiter|interview|offer|rejection|other
        matched_job_id   TEXT,                        -- the job this email belongs to (NULL = unmatched)
        match_confidence REAL DEFAULT 0,              -- 0..1
        match_source     TEXT,                        -- 'auto' | 'suggested' | 'manual' | 'dismissed'
        created_at    TEXT NOT NULL,
        FOREIGN KEY (matched_job_id) REFERENCES jobs(id) ON DELETE SET NULL
      );
      CREATE UNIQUE INDEX idx_emails_acct_uid ON emails(account_id, uid);
      CREATE INDEX idx_emails_msgid  ON emails(message_id);
      CREATE INDEX idx_emails_job    ON emails(matched_job_id);
      CREATE INDEX idx_emails_sent   ON emails(sent_at DESC);
      CREATE INDEX idx_emails_match  ON emails(match_source);
    `);
  },

  // v6 — scope learned memory (profile_fields + qa) to a profile, so each profile
  // has its OWN memory. Rebuild both tables with a profile_id + composite uniqueness,
  // and adopt all existing (global) memory into the default profile.
  () => {
    let homeId = get('SELECT id FROM profiles WHERE is_default = 1 LIMIT 1')?.id
      || get('SELECT id FROM profiles LIMIT 1')?.id;
    if (!homeId) {
      homeId = uid('prof');
      run("INSERT INTO profiles (id, name, is_default, source_assignments, data, updated_at) VALUES (?, 'Main', 1, '[]', '{}', ?)", [homeId, now()]);
    }
    exec(`
      CREATE TABLE profile_fields_new (
        id            TEXT PRIMARY KEY,
        profile_id    TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
        key_norm      TEXT NOT NULL,
        label         TEXT NOT NULL,
        locale        TEXT NOT NULL DEFAULT 'en',
        value         TEXT,
        field_type    TEXT,
        source_job_id TEXT,
        source        TEXT,
        confidence    REAL NOT NULL DEFAULT 0.5,
        locked        INTEGER NOT NULL DEFAULT 0,
        seen_count    INTEGER NOT NULL DEFAULT 1,
        updated_at    TEXT NOT NULL,
        created_at    TEXT NOT NULL,
        UNIQUE(profile_id, key_norm)
      );
    `);
    run(`INSERT INTO profile_fields_new
         (id, profile_id, key_norm, label, locale, value, field_type, source_job_id, source, confidence, locked, seen_count, updated_at, created_at)
         SELECT id, ?, key_norm, label, locale, value, field_type, source_job_id, source, confidence, locked, seen_count, updated_at, created_at
         FROM profile_fields`, [homeId]);
    exec('DROP TABLE profile_fields');
    exec('ALTER TABLE profile_fields_new RENAME TO profile_fields');

    exec(`
      CREATE TABLE qa_new (
        id            TEXT PRIMARY KEY,
        profile_id    TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
        question_norm TEXT NOT NULL,
        question      TEXT NOT NULL,
        answer        TEXT NOT NULL,
        seen_count    INTEGER NOT NULL DEFAULT 1,
        sources       TEXT,
        updated_at    TEXT NOT NULL,
        UNIQUE(profile_id, question_norm)
      );
    `);
    run(`INSERT INTO qa_new (id, profile_id, question_norm, question, answer, seen_count, sources, updated_at)
         SELECT id, ?, question_norm, question, answer, seen_count, sources, updated_at FROM qa`, [homeId]);
    exec('DROP TABLE qa');
    exec('ALTER TABLE qa_new RENAME TO qa');
  },

  // v7 — record which route an auto-apply task took (easy-apply | external).
  () => {
    exec('ALTER TABLE auto_apply_tasks ADD COLUMN apply_route TEXT;');
  },

  // v8 — indexes for the auto-apply hot paths. queueRunStats (gates EVERY dispatch
  // + polled by the live panel every 2.5s), queueHistory/Breakdown/Live all filter
  // auto_apply_tasks by updated_at and JOIN on job_id; the table only had an index
  // on (state, scheduled_at). (profile_fields/qa already have composite indexes via
  // their v6 UNIQUE(profile_id, …) constraints, so they need nothing here.)
  () => {
    exec('CREATE INDEX IF NOT EXISTS idx_tasks_updated ON auto_apply_tasks(updated_at)');
    exec('CREATE INDEX IF NOT EXISTS idx_tasks_job ON auto_apply_tasks(job_id)');
  },

  // v9 — Apprenticeship Engine foundation. Recipe store (keyed independently by ATS and
  // by company), human navigation log, the reward ledger, user punishments, plus
  // per-answer lineage/reward columns. ALL ids are TEXT (uid), matching the existing
  // schema (the design doc's INTEGER sketch was wrong). New tables FK-cascade to
  // profiles, so per-profile isolation is structural.
  () => {
    exec(`
      CREATE TABLE ats_recipes (
        id            TEXT PRIMARY KEY,
        profile_id    TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
        scope         TEXT NOT NULL,            -- 'ats' | 'company'
        ats           TEXT NOT NULL,            -- workday|greenhouse|lever|icims|successfactors|taleo|bamboo|ashby|direct
        company_key   TEXT,                     -- normKey(company); NULL for scope='ats'
        site_domain   TEXT,
        confidence    REAL    DEFAULT 0.5,
        reward_score  REAL    DEFAULT 0,
        success_count INTEGER DEFAULT 0,
        fail_count    INTEGER DEFAULT 0,
        seen_count    INTEGER DEFAULT 1,
        created_at    TEXT,
        updated_at    TEXT,
        UNIQUE(profile_id, scope, ats, company_key)
      );
    `);
    exec(`
      CREATE TABLE recipe_steps (
        id                 TEXT PRIMARY KEY,
        recipe_id          TEXT NOT NULL REFERENCES ats_recipes(id) ON DELETE CASCADE,
        step_index         INTEGER NOT NULL,
        action             TEXT NOT NULL,       -- fill|select|combobox|upload|advance|wait|handoff
        label_pattern      TEXT,                -- normalized (normalizeQuestion)
        field_type         TEXT,
        strategy           TEXT,
        options            TEXT,                -- JSON
        validation_pattern TEXT,
        advance_text       TEXT,
        median_delay_ms    INTEGER,             -- learned human pacing (anti-detection floor)
        confidence         REAL,
        updated_at         TEXT
      );
    `);
    exec('CREATE INDEX idx_recipe_steps_recipe ON recipe_steps(recipe_id, step_index);');
    exec(`
      CREATE TABLE nav_events (
        id            TEXT PRIMARY KEY,
        profile_id    TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
        session_id    TEXT,
        url_norm      TEXT,
        host          TEXT,
        ats           TEXT,
        company_key   TEXT,
        referrer_norm TEXT,
        kind          TEXT,                     -- visit|apply_click|step_advance|handoff|submit
        ts            TEXT
      );
    `);
    exec('CREATE INDEX idx_nav_events_profile_ts ON nav_events(profile_id, ts);');
    exec(`
      CREATE TABLE application_outcomes (
        id          TEXT PRIMARY KEY,
        job_id      TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
        profile_id  TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
        recipe_id   TEXT REFERENCES ats_recipes(id) ON DELETE SET NULL,
        ats         TEXT,
        company_key TEXT,
        reward      REAL NOT NULL,              -- +interview/offer, mild-neg rejection, star delta, punish
        reward_kind TEXT NOT NULL,              -- email_reply|rejection|star|punish|submitted
        email_id    TEXT REFERENCES emails(id) ON DELETE SET NULL,
        credited    TEXT,                       -- JSON {qa_ids,step_indices}
        ts          TEXT
      );
    `);
    exec('CREATE INDEX idx_outcomes_job ON application_outcomes(job_id);');
    exec(`
      CREATE TABLE punishments (
        id          TEXT PRIMARY KEY,
        profile_id  TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
        kind        TEXT NOT NULL,              -- job | job_type | company
        pattern     TEXT NOT NULL,              -- company_key | title regex | job_id
        weight      REAL DEFAULT 1.0,
        decay_at    TEXT,                       -- NULL = permanent
        created_at  TEXT
      );
    `);
    exec('CREATE INDEX idx_punish_profile ON punishments(profile_id, kind);');
    // Additive columns: per-answer lineage + reward (credit assignment), light staleness.
    exec('ALTER TABLE qa ADD COLUMN answer_lineage TEXT;');
    exec('ALTER TABLE qa ADD COLUMN reward_score REAL DEFAULT 0;');
    exec('ALTER TABLE profile_fields ADD COLUMN reward_score REAL DEFAULT 0;');
    exec('ALTER TABLE profile_fields ADD COLUMN last_validated_at TEXT;');
    exec('ALTER TABLE auto_apply_tasks ADD COLUMN recipe_id TEXT;');   // nullable; no FK (avoid lock churn)
  },

  // v10 — Teach & Correct (Apprenticeship Engine v2). Full-fidelity demonstrations
  // (the user's real clicks/fills with the exact locator bundle + screenshot + timing),
  // a screenshots ledger (files on disk, referenced by id, pruned), and the real locator
  // bundle on recipe_steps so replay targets the exact element instead of a label guess.
  () => {
    exec(`
      CREATE TABLE demonstrations (
        id            TEXT PRIMARY KEY,
        profile_id    TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
        session_id    TEXT,
        job_id        TEXT,
        ats           TEXT,
        company_key   TEXT,
        step_index    INTEGER,
        action        TEXT,                     -- click|fill|select|upload|advance
        label         TEXT,
        label_norm    TEXT,
        field_type    TEXT,
        selector      TEXT,                     -- CSS selector
        xpath         TEXT,
        attrs         TEXT,                     -- JSON attribute signature
        html          TEXT,                     -- trimmed outerHTML snippet
        value         TEXT,                     -- rail-guarded (null for sensitive)
        screenshot_id TEXT,
        delay_ms      INTEGER,                  -- ms before the NEXT action (human pacing)
        source        TEXT,                     -- manual|teach|correction
        ts            TEXT
      );
    `);
    exec('CREATE INDEX idx_demos_key ON demonstrations(profile_id, ats, label_norm);');
    exec('CREATE INDEX idx_demos_session ON demonstrations(session_id, step_index);');
    exec(`
      CREATE TABLE teach_screenshots (
        id          TEXT PRIMARY KEY,
        profile_id  TEXT,
        path        TEXT,
        w           INTEGER,
        h           INTEGER,
        bytes       INTEGER,
        ts          TEXT
      );
    `);
    // The real locator bundle on each recipe step → selector-first replay (T3).
    exec('ALTER TABLE recipe_steps ADD COLUMN selector TEXT;');
    exec('ALTER TABLE recipe_steps ADD COLUMN xpath TEXT;');
    exec('ALTER TABLE recipe_steps ADD COLUMN attrs TEXT;');
    exec('ALTER TABLE recipe_steps ADD COLUMN html TEXT;');
    exec('ALTER TABLE recipe_steps ADD COLUMN screenshot_id TEXT;');
    exec('ALTER TABLE recipe_steps ADD COLUMN source TEXT;');
    exec('ALTER TABLE recipe_steps ADD COLUMN default_value TEXT;');
  },

  // v11 — durable discovery ledger + provider fallback queue. Discovery now runs in
  // the desktop app (JobSpy primary) and asks the extension to scrape only when a
  // provider reports a typed failure. Keeping batches makes zero-results, blocking,
  // parser drift and dedup visible instead of overwriting one opaque status value.
  () => {
    exec(`
      CREATE TABLE discovery_batches (
        id              TEXT PRIMARY KEY,
        provider        TEXT NOT NULL,
        source          TEXT NOT NULL,
        keyword         TEXT,
        location        TEXT,
        status          TEXT NOT NULL,
        found_count     INTEGER NOT NULL DEFAULT 0,
        accepted_count  INTEGER NOT NULL DEFAULT 0,
        duplicate_count INTEGER NOT NULL DEFAULT 0,
        rejected_count  INTEGER NOT NULL DEFAULT 0,
        error           TEXT,
        diagnostics     TEXT,
        fallback_of     TEXT,
        started_at      TEXT NOT NULL,
        completed_at    TEXT,
        FOREIGN KEY (fallback_of) REFERENCES discovery_batches(id) ON DELETE SET NULL
      );
      CREATE INDEX idx_discovery_batches_time ON discovery_batches(started_at DESC);
      CREATE INDEX idx_discovery_batches_source ON discovery_batches(source, started_at DESC);

      CREATE TABLE discovery_fallbacks (
        id          TEXT PRIMARY KEY,
        batch_id    TEXT NOT NULL REFERENCES discovery_batches(id) ON DELETE CASCADE,
        source      TEXT NOT NULL,
        keyword     TEXT,
        location    TEXT,
        state       TEXT NOT NULL DEFAULT 'queued',
        reason      TEXT,
        created_at  TEXT NOT NULL,
        claimed_at  TEXT,
        completed_at TEXT,
        UNIQUE(batch_id, source)
      );
      CREATE INDEX idx_discovery_fallback_state ON discovery_fallbacks(state, created_at);

      CREATE TABLE job_discovery_provenance (
        job_id           TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
        batch_id         TEXT NOT NULL REFERENCES discovery_batches(id) ON DELETE CASCADE,
        provider         TEXT NOT NULL,
        source           TEXT NOT NULL,
        raw_url          TEXT,
        apply_capability TEXT NOT NULL DEFAULT 'unknown',
        discovered_at    TEXT NOT NULL,
        PRIMARY KEY (job_id, batch_id)
      );
      CREATE INDEX idx_job_discovery_job ON job_discovery_provenance(job_id, discovered_at DESC);

      ALTER TABLE auto_apply_tasks ADD COLUMN route_state TEXT;
      ALTER TABLE auto_apply_tasks ADD COLUMN submission_evidence TEXT;
      ALTER TABLE auto_apply_tasks ADD COLUMN handoff_token TEXT;
    `);
  },

  // SUCCESS-TRUTH quarantine. Historical `done` rows were minted with evidence that
  // is not TRUSTWORTHY: either no submission_evidence at all, or the old static
  // `success-signal` type whose detail was "confirmation text"/"confirmation URL"
  // (regex-matched against pre-existing page text with no before/after baseline —
  // the Activision / Canada Job Bank false positives). Downgrade those to
  // awaiting_review so they are RE-VERIFIED by a human, not silently trusted. Rows
  // with trustworthy evidence (the new `verified` type, or the genuine `confirmed`
  // modal-close) are left untouched. Idempotent and append-only.
  () => { quarantineUntrustworthyDone(); },

  // Recover race-lost VERIFIED submissions that were downgraded to awaiting_review because the
  // executor's evidence-bearing PATCH was dropped on tab-teardown (only the state-only reconcile
  // landed). Promotes back to `done` ONLY rows whose transcript proves R1 post-click verification
  // (NOT the legacy static "(confirmation)" markers). Append-only + idempotent. See
  // recoverRaceLostSubmissions / recoverVerifiedEvidenceFromTranscript.
  () => { recoverRaceLostSubmissions(); },

  // PLATFORM TOUCH LEDGER — the counter that did not exist when LinkedIn restricted the account.
  // One row per outbound touch of a rate-limited platform, of either kind: a discovery search or an
  // apply dispatch. The safety governor (app/src/safety.js) reads rolling 24h/1h counts off this
  // table. Insert-only telemetry, pruned to a few days by the maintenance sweep — the ledger only
  // ever needs to answer "how much in the last day", never "what did we do last month".
  () => {
    exec(`
      CREATE TABLE platform_touches (
        id       INTEGER PRIMARY KEY AUTOINCREMENT,
        platform TEXT NOT NULL,
        kind     TEXT NOT NULL,
        at       TEXT NOT NULL
      );
      CREATE INDEX idx_platform_touches ON platform_touches(platform, kind, at DESC);
    `);
  },

  // EMAIL TRIAGE LEDGER — the record that makes "we considered every email" checkable.
  // One row per email per sweep decision: which route it took, why, and who decided (rules or the
  // model). Without this, an email the pipeline ignored and an email it examined and dismissed look
  // identical, which is precisely how employer rejections went unnoticed for weeks.
  () => {
    exec(`
      CREATE TABLE email_triage (
        email_id   TEXT PRIMARY KEY,
        route      TEXT NOT NULL,          -- settled | escalate | ignorable
        category   TEXT,                   -- the category settled on
        reason     TEXT,                   -- why this route, in words
        decided_by TEXT NOT NULL,          -- 'rules' | 'sonnet'
        confidence REAL DEFAULT 0,
        at         TEXT NOT NULL,
        FOREIGN KEY (email_id) REFERENCES emails(id) ON DELETE CASCADE
      );
      CREATE INDEX idx_email_triage_route ON email_triage(route, at DESC);
    `);
  },

  // RESCUE COUNTER — the bound that stops queueRetryParked looping forever.
  // The park-rescue watchdog requeues a parked task whenever memory *could* answer its questions,
  // and clears park_reason/pending_questions/attempts as it does. It never recorded having tried.
  // So a task that parks for a reason memory cannot actually fix comes straight back, parks again,
  // and is rescued again — every 60 seconds, indefinitely. Live 2026-08-11 on pierre-laptop:
  // 2-3 rescues/minute against the same three Tenstorrent Greenhouse jobs, each of which 401s with
  // "User is not logged in", for 24 hours. It burned the whole Indeed budget and submitted nothing.
  () => {
    exec('ALTER TABLE auto_apply_tasks ADD COLUMN rescue_count INTEGER NOT NULL DEFAULT 0');
  },

  // SELF-HEAL COUNTER — the second unbounded retry loop, on a different path from the park rescue.
  //
  // retryStaleQueue intends to bound itself two ways, and BOTH fail open for the one case that
  // matters — a task that keeps failing environmentally:
  //   1. `attemptsDelta: environmental ? 0 : 1` — an environmental failure charges no attempt, so
  //      `attempts` stays 0 forever and the maxAttempts cap can never fire.
  //   2. The maxAgeHours ceiling ("retires anything that has been failing for a full day, so
  //      nothing retries forever") filters on `t.updated_at >= ageFloor` — but every retry WRITES
  //      updated_at. A task retrying on a loop therefore always looks fresh and can never age out.
  //      The ceiling is measuring the clock that the retry itself resets.
  //
  // Live 2026-08-12: the laptop's single runner sat on ONE Greenhouse posting (elastic "Java
  // Developer II") for 14+ hours, cycling `Apply Now` → `self-heal retry after transient_page
  // (environmental — no attempt charged)` every ~29 minutes, monopolising the only runner. The node
  // reported dispatched=284, verified_done=0.
  () => {
    exec('ALTER TABLE auto_apply_tasks ADD COLUMN self_heal_count INTEGER NOT NULL DEFAULT 0');
  },

  // WHICH TASK DID THIS TOUCH BELONG TO. The apply budget is charged the instant a tab opens,
  // because that is the only moment we can honestly say "we are about to touch this platform".
  // But a good third of those tabs turn out to hold an EXTERNAL posting with no Easy Apply — we
  // read the page, we never fill a form, and we leave. Live 2026-08-21 the laptop spent 76 budget
  // units to produce 12 applications; the rest went on postings that were never applyable.
  //
  // Without a back-reference there is no way to undo one specific charge, so the ledger could only
  // ever grow. This column lets a terminated task point at its own row and have it reclassified
  // from 'apply' to 'visit' — kept for forensics, no longer counted as an application.
  () => {
    exec('ALTER TABLE platform_touches ADD COLUMN ref TEXT');
    exec('CREATE INDEX idx_platform_touches_ref ON platform_touches(ref)');
  },

  // PURGE URL-POISONED LEARNED ANSWERS. isMisattributedUrlAnswer now refuses these on write, but
  // the write guard cannot help rows already in the store — and recall matches profile_fields on
  // an EXACT key, so a poisoned row NEVER self-heals: the same wrong answer is served to the same
  // question forever. Live on pierre-laptop 2026-08-24, one BambooHR posting's "link to this job"
  // value had been mis-attributed onto reddit's consent checkbox, faire's "how familiar were you
  // with faire as a company", and "how did you find this job posting url". Sweep both halves of
  // memory (profile_fields + qa) with the same predicate the write boundary uses.
  () => { purgeMisattributedUrlAnswers(); },

  // CREDIT THE BACKLOG OF RACE-LOST SUBMISSIONS.
  // reconcileStaleRunning now stamps `probable` evidence as it files a race-loss, but it only ever
  // looks at rows still in 'running'/'scheduled' — the ones already sitting in awaiting_review were
  // filed by the old code and carry no evidence at all. They are the whole reason the ATS lane
  // looked like it had never submitted anything: the "0 of 137" figure was a `done` count, and
  // these rows are exactly what was missing from it.
  //
  // Same predicate as the live path, applied retroactively, and only where the transcript carries a
  // GROUNDED pre-click marker. Rows without one keep saying they do not know, because they do not.
  // Idempotent: it only fills evidence that is absent, and never changes state — `done` still
  // requires proof.
  () => { creditRaceLostBacklog(); },

  // AI APPLY — run transcript store (chunk 2).
  // The existing ai_log records ONE model call: provider, ms, ok. An agent run is a chain of
  // hundreds of calls where the interesting thing is the SEQUENCE — what it decided, which tool it
  // reached for, what came back, and where it went wrong. ai_log cannot express that, and widening
  // it would break every caller that treats a row as one call.
  //
  // ai_runs is the session; ai_steps is the ordered transcript. Steps carry their own token counts
  // so a run's cost is a SUM over the table rather than a number we have to trust someone to
  // maintain, and (run_id, seq) is UNIQUE so a resumed run can never double-write a step.
  () => {
    exec(`
      CREATE TABLE ai_runs (
        id             TEXT PRIMARY KEY,
        profile_id     TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
        goal           TEXT,
        autonomy       TEXT NOT NULL DEFAULT 'prepare',
        status         TEXT NOT NULL DEFAULT 'running',
        provider       TEXT,
        model          TEXT,
        steps          INTEGER NOT NULL DEFAULT 0,
        prompt_chars   INTEGER NOT NULL DEFAULT 0,
        response_chars INTEGER NOT NULL DEFAULT 0,
        max_steps      INTEGER,
        max_chars      INTEGER,
        started_at     TEXT NOT NULL,
        ended_at       TEXT,
        stop_reason    TEXT,
        error          TEXT,
        summary        TEXT
      );
      CREATE INDEX idx_airuns_started ON ai_runs(started_at DESC);
      CREATE INDEX idx_airuns_profile ON ai_runs(profile_id, started_at DESC);

      CREATE TABLE ai_steps (
        id             TEXT PRIMARY KEY,
        run_id         TEXT NOT NULL REFERENCES ai_runs(id) ON DELETE CASCADE,
        seq            INTEGER NOT NULL,
        ts             TEXT NOT NULL,
        thought        TEXT,
        tool           TEXT,
        args           TEXT,
        ok             INTEGER NOT NULL DEFAULT 1,
        result         TEXT,
        error          TEXT,
        refused        INTEGER NOT NULL DEFAULT 0,
        ms             INTEGER,
        provider       TEXT,
        model          TEXT,
        prompt_chars   INTEGER,
        response_chars INTEGER,
        UNIQUE(run_id, seq)
      );
      CREATE INDEX idx_aisteps_run ON ai_steps(run_id, seq);
    `);
  },

  // AI APPLY — escalation blocks (chunk 7).
  //
  // Everything the agent is not allowed to do alone: a CAPTCHA, an account wall, a password, a
  // demographic self-ID, a screening question nobody has ever answered, and — in Prepare mode — a
  // finished form waiting for a human to press Submit.
  //
  // Keyed by profile because Pierre's blocks belong on his page and Dad's on his. `job_id` is
  // nullable: a block can exist before there is a job row (a CAPTCHA on a search page), and a
  // block must never be lost because the row it belongs to has not been written yet.
  //
  // `answer` doubles as the record of what he said, so a resolved block is also the provenance for
  // the answer that later lands in the qa bank.
  () => {
    exec(`
      CREATE TABLE ai_blocks (
        id           TEXT PRIMARY KEY,
        run_id       TEXT REFERENCES ai_runs(id) ON DELETE SET NULL,
        profile_id   TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
        job_id       TEXT REFERENCES jobs(id) ON DELETE SET NULL,
        kind         TEXT NOT NULL,
        question     TEXT NOT NULL,
        detail       TEXT,
        company      TEXT,
        title        TEXT,
        url          TEXT,
        urgency      TEXT NOT NULL DEFAULT 'queue',
        status       TEXT NOT NULL DEFAULT 'open',
        answer       TEXT,
        created_at   TEXT NOT NULL,
        resolved_at  TEXT
      );
      CREATE INDEX idx_aiblocks_open ON ai_blocks(profile_id, status, created_at DESC);
      CREATE INDEX idx_aiblocks_run  ON ai_blocks(run_id);
    `);
  },

  // ---- v23: whose application is this? ------------------------------------
  //
  // The jobs table has never carried a person. Neither has auto_apply_tasks. Only `qa` does. That
  // was fine while JAT served one applicant: `profileForSource` maps a SOURCE to a profile, which
  // is for Pierre's own multiple accounts, not for two different people.
  //
  // It stops being fine the moment his dad uses it. Measured 2026-09-05: with a second profile
  // created, `check_duplicate` told DAD that a job PIERRE had submitted was "already engaged". On
  // the real ledger that is roughly five thousand jobs, so his dad would be refused almost
  // everywhere, and the refusal would look exactly like the system working.
  //
  // Every row that exists today predates his dad, so the backfill is not a guess: it all belongs to
  // the default profile. After this, a job is attributed to whoever created it, and the duplicate
  // check can finally ask "have I applied here" rather than "has anyone".
  () => {
    exec('ALTER TABLE jobs ADD COLUMN profile_id TEXT REFERENCES profiles(id) ON DELETE SET NULL;');
    // profiles has is_default and updated_at. It has NO created_at, and ordering by one that does
    // not exist throws inside the migration transaction, which takes the whole app down on launch.
    const def = get('SELECT id FROM profiles WHERE is_default = 1 LIMIT 1')
      || get('SELECT id FROM profiles ORDER BY rowid LIMIT 1');
    if (def && def.id) run('UPDATE jobs SET profile_id = ? WHERE profile_id IS NULL', [def.id]);
    exec('CREATE INDEX IF NOT EXISTS idx_jobs_profile ON jobs(profile_id);');
  },

  // WHICH JOB DID THE AGENT APPLY TO?
  //
  // ai_runs records the session — profile, goal, autonomy, provider, model, steps — and nothing at
  // all about the job. So there has never been a way to answer "did the AI agent submit this
  // application, or did the extension?", which is exactly the distinction Pierre asked for: the
  // Applications list can say Auto, Auto (assisted) or Manual, and every agent submission is
  // indistinguishable from an extension one.
  //
  // Nullable on purpose. A run with no job is legitimate — the sandbox goal, a login run, an
  // exploratory run — and backfilling the existing rows would be a guess, so they stay NULL and
  // simply never claim credit for an application.
  () => {
    exec('ALTER TABLE ai_runs ADD COLUMN job_id TEXT REFERENCES jobs(id) ON DELETE SET NULL;');
    exec('CREATE INDEX IF NOT EXISTS idx_airuns_job ON ai_runs(job_id);');
  },

  // WHAT DID THE AI ACTUALLY DO FOR THIS APPLICATION?
  //
  // ai_log records every model call - provider, model, kind, ms, ok - and nothing about which
  // application it served. So the one question worth asking of an individual application, "which
  // questions did it answer for this job, with which model, and did any of them fail", could not
  // be asked at all. The data was there; the join column was not.
  //
  // Nullable: plenty of calls legitimately have no job (email triage, a sandbox run), and
  // backfilling the existing rows would be a guess.
  () => {
    exec('ALTER TABLE ai_log ADD COLUMN job_id TEXT;');
    exec('CREATE INDEX IF NOT EXISTS idx_ailog_job ON ai_log(job_id, ts DESC);');
  },


  // PENDING CONFIRMATIONS FOR EMAILED APPLICATION CODES (Pierre, 30 Nov 2026).
  //
  // A held form with a pre-filled emailed code, waiting for Pierre's click in Nexus Pulse. One row
  // per hold, moving pending -> submitting -> submitted | failed, or pending -> expired, exactly
  // once: every transition is a conditional UPDATE on the current state, so a double click, or
  // click-all racing a single click, claims a row once. The row doubles as the trial log he asked
  // for: when the code arrived, when he clicked, how it ended. A code value is never stored.
  () => {
    exec(`CREATE TABLE IF NOT EXISTS ai_code_holds (
            id           TEXT PRIMARY KEY,
            block_id     TEXT,
            run_id       TEXT,
            profile_id   TEXT,
            job_id       TEXT,
            company      TEXT,
            title        TEXT,
            ats          TEXT,
            url          TEXT,
            code_from    TEXT,
            code_at      TEXT,
            expires_at   TEXT NOT NULL,
            state        TEXT NOT NULL DEFAULT 'pending',
            created_at   TEXT NOT NULL,
            clicked_at   TEXT,
            clicked_by   TEXT,
            finished_at  TEXT,
            detail       TEXT
          );`);
    exec('CREATE INDEX IF NOT EXISTS idx_codeholds_state ON ai_code_holds(state, created_at DESC);');
  },

  // WHEN DID THE WALL START (Pierre, 30 Nov 2026). expireWalledTasks retired a walled task once its
  // CREATION was a day old, so an old Indeed job put back after Pierre cleared a check was retired
  // the first time it met the wall again: 3 of 118 within the hour, live. The day now counts from
  // when the task was first pushed into the future and kept there (queuePatch sets and clears it).
  // Rows walled right now start their day at this upgrade.
  () => {
    exec('ALTER TABLE auto_apply_tasks ADD COLUMN walled_since TEXT;');
    const t = new Date().toISOString();
    run("UPDATE auto_apply_tasks SET walled_since = ? WHERE state = 'queued' AND scheduled_at IS NOT NULL AND scheduled_at > ?", [t, t]);
  },

  // EVERY WALL LIFT, AND WHAT IT BOUGHT (Pierre, 2 Dec 2026: "make it where it gets utilized"). One row per
  // /auto-apply/wall-lifted; next_wall_at is set by the next /auto-apply/wall-up for the same site, so
  // wallLiftStats can say how many applications each lift turned into before the wall came back.
  () => {
    exec(`CREATE TABLE IF NOT EXISTS wall_lifts (
            id            TEXT PRIMARY KEY,
            host          TEXT NOT NULL,
            source        TEXT,
            at            TEXT NOT NULL,
            waited_s      INTEGER,
            clicks        INTEGER,
            requeued      INTEGER NOT NULL DEFAULT 0,
            pulled        INTEGER NOT NULL DEFAULT 0,
            burst_until   TEXT,
            next_wall_at  TEXT
          );`);
    exec('CREATE INDEX IF NOT EXISTS idx_wall_lifts_host_at ON wall_lifts(host, at DESC);');
  },

  // EVERY TAILORED RÉSUMÉ IS KEPT (Pierre, 2 Dec 2026): one row per résumé written for an
  // application, linked to its job (directly, or through the AI run that wrote it), with the exact
  // source text and a hash, so he can open later what was actually sent. Deleting the job keeps
  // the row: the record of what went out is never lost with it.
  () => {
    exec(`CREATE TABLE IF NOT EXISTS application_documents (
            id           TEXT PRIMARY KEY,
            job_id       TEXT REFERENCES jobs(id) ON DELETE SET NULL,
            task_id      TEXT,
            run_id       TEXT,
            kind         TEXT NOT NULL DEFAULT 'resume',
            family       TEXT,
            base_name    TEXT,
            company      TEXT,
            pdf_path     TEXT,
            body_path    TEXT,
            source_text  TEXT,
            sha256       TEXT,
            size_bytes   INTEGER,
            created_at   TEXT NOT NULL,
            sent_at      TEXT
          );`);
    exec('CREATE INDEX IF NOT EXISTS idx_appdocs_job ON application_documents(job_id, created_at DESC);');
    exec('CREATE INDEX IF NOT EXISTS idx_appdocs_run ON application_documents(run_id);');
  },

  // WHY EACH RÉSUMÉ LOOKS THE WAY IT DOES (plan v2 chunk D, 2 Dec 2026): the library assembler
  // records its fit score, every block it picked with the reason, the writing-standards checklist
  // and the standards version, so the "Résumés sent" view can show them next to the PDF.
  () => {
    const cols = new Set(all('PRAGMA table_info(application_documents)').map((c) => c.name));
    for (const [name, type] of [['fit_score', 'REAL'], ['blocks_json', 'TEXT'], ['checklist_json', 'TEXT'], ['standards_version', 'TEXT']]) {
      if (!cols.has(name)) exec(`ALTER TABLE application_documents ADD COLUMN ${name} ${type}`);
    }
  },

];

// SUCCESS-TRUTH quarantine (shared by the migration above and exported for tests).
// Returns the number of rows downgraded. Idempotent: trustworthy rows are skipped,
// already-quarantined rows are no longer `done` so they won't match again.
function quarantineUntrustworthyDone() {
  const before = get(
    `SELECT COUNT(*) AS n FROM auto_apply_tasks
      WHERE state = 'done'
        AND ( submission_evidence IS NULL
           OR TRIM(submission_evidence) = ''
           OR submission_evidence LIKE '%"type":"success-signal"%'
           OR submission_evidence LIKE '%"type": "success-signal"%'
           OR submission_evidence LIKE '%confirmation text%' )`).n;
  exec(`
    UPDATE auto_apply_tasks
       SET state = 'awaiting_review',
           last_error = 'submit evidence was not trustworthy (legacy/static success signal) — please re-verify'
     WHERE state = 'done'
       AND (
            submission_evidence IS NULL
         OR TRIM(submission_evidence) = ''
         OR submission_evidence LIKE '%"type":"success-signal"%'
         OR submission_evidence LIKE '%"type": "success-signal"%'
         OR submission_evidence LIKE '%confirmation text%'
       );
  `);
  return before;
}

// Is a submission_evidence object TRUSTWORTHY (the inverse of the quarantine criteria above)?
// Trustworthy = present, NOT the legacy static `success-signal` type, and NOT a "confirmation
// text/url" detail that was regex-matched against pre-existing page copy with no before/after
// baseline. The R1 `verified` type and the genuine `confirmation`/`confirmed` modal-close are
// trustworthy. Used by queuePatch (FIX 2) to clear stale failure text off a verified done.
// Accepts the parsed object OR a JSON string; any malformed input → false (treat as untrusted).
function isTrustworthyEvidence(evidence) {
  if (!evidence) return false;
  let e = evidence;
  if (typeof e === 'string') { e = safeParse(e, null); if (!e) return false; }
  if (typeof e !== 'object') return false;
  const type = String(e.type || '').toLowerCase();
  if (!type || type === 'success-signal') return false;
  // `probable` is the OPPOSITE of a proof — it is the honest label reconcileStaleRunning stamps on
  // a submit whose confirmation the navigation destroyed. It exists so counting can separate
  // "probably went through" from "no idea", and must never be mistaken for the evidence that lets
  // a row hold `done` or have its failure text cleared.
  if (type === 'probable') return false;
  const detail = String(e.detail || '').toLowerCase();
  if (/confirmation text/.test(detail)) return false;
  return true;
}

// Recover R1-trustworthy submission evidence from a task TRANSCRIPT when the evidence object
// itself was lost in transit. The executor's evidence-bearing task-progress PATCH is fire-and-
// forget (executor.js report → .catch(()=>{})); when the apply tab is torn down right after a
// verified submit, that PATCH can be dropped and only background's STATE-ONLY reconcile lands —
// so queuePatch saw `done` with no evidence and downgraded a genuinely VERIFIED submission to
// awaiting_review. But the executor logs its R1 verdict into the transcript BEFORE that final
// report, and it ONLY logs these markers AFTER R1's strict POST-CLICK verification passed:
//   • "trace:submit → DONE evidence=verified:<reason>"      (vlog)
//   • "submitted — verified (<reason>)"                      (done report transcriptAppend)
//   • "✓ application submitted (<reason>)"                   (logLine)
// where <reason> ∈ {text-became-success, new-confirmation-node, confirm-signal:*}. Those are
// POST-CLICK NEW-evidence DIFF signals — the strongest, unambiguous proof a submit landed.
// We DELIBERATELY do NOT auto-recover on two weaker/legacy markers:
//   • "application submitted (confirmation)" / "success-signal" — the legacy pre-R1 STATIC
//     signal (Activision / Canada Job Bank false positives) R1+quarantine exist to reject.
//   • "apply-form-closed" — a corroborating (form-dismissed-after-submit) signal the executor
//     accepts live, but an adversarial audit flagged it as borderline when the evidence object
//     is GONE; rather than risk telling the user they applied when they may not have, those
//     stay in awaiting_review for human confirmation. (Trustworthiness > recall here.)
// `post-nav-confirmation` is the marker detector.js writes when it reads a confirmation on the
// document a submit NAVIGATED to (see claimRaceLostSubmit). It belongs in this set for the same
// reason the others do — it is a POST-CLICK signal on evidence that did not exist before the click,
// and it carries a strictly STRONGER guarantee than an in-document DOM diff: the document itself
// is new. It is written from a different content world than the executor's, so its state PATCH and
// its evidence can be lost independently; this is what recovers the latter.
const R1_TRUSTWORTHY_TRANSCRIPT_RX =
  /evidence=verified:(text-became-success|new-confirmation-node|confirm-signal[^\s|]*|post-nav-confirmation)|(?:application submitted|submitted — verified) \((text-became-success|new-confirmation-node|confirm-signal[^)]*|post-nav-confirmation)\)/i;
function recoverVerifiedEvidenceFromTranscript(transcript) {
  let steps = transcript;
  if (typeof steps === 'string') steps = safeParse(steps, []);
  if (!Array.isArray(steps)) return null;
  for (let i = steps.length - 1; i >= 0; i--) {   // scan newest→oldest; the verdict is near the end
    const s = steps[i];
    const text = String((s && (s.text || s.note)) || '');
    const m = text.match(R1_TRUSTWORTHY_TRANSCRIPT_RX);
    if (m) {
      const reason = String(m[1] || m[2] || '').toLowerCase();
      if (!reason || reason === 'confirmation' || reason === 'success-signal') continue;   // never the legacy static signal
      return { type: 'verified', reason, detail: 'recovered-from-transcript', at: now() };
    }
  }
  return null;
}

// RECOVER race-lost verified submissions already sitting in awaiting_review. Promote BACK to
// `done` the rows whose TRANSCRIPT carries an R1-trustworthy post-click marker (so the lost
// evidence object is reconstructed from the proven verdict), stamping recovered evidence and
// clearing the stale downgrade error. Skips the legacy "(confirmation)"/success-signal rows
// (no trustworthy marker → recoverVerifiedEvidenceFromTranscript returns null). Idempotent:
// once promoted to `done` a row no longer matches the awaiting_review filter. Returns the count.
function recoverRaceLostSubmissions() {
  const rows = all(
    `SELECT id, transcript FROM auto_apply_tasks
      WHERE state = 'awaiting_review'
        AND ( transcript LIKE '%evidence=verified:%'
           OR transcript LIKE '%submitted — verified (%'
           OR transcript LIKE '%application submitted (text-became-success%'
           OR transcript LIKE '%application submitted (new-confirmation-node%'
           OR transcript LIKE '%application submitted (apply-form-closed%'
           OR transcript LIKE '%post-nav-confirmation%'
           OR transcript LIKE '%application submitted (confirm-signal%' )`);
  let n = 0;
  for (const r of rows) {
    const ev = recoverVerifiedEvidenceFromTranscript(r.transcript);
    if (!ev) continue;
    run(`UPDATE auto_apply_tasks
            SET state = 'done', submission_evidence = ?, last_error = NULL,
                park_reason = NULL, pending_questions = '[]', updated_at = ?
          WHERE id = ?`, [JSON.stringify(ev), now(), r.id]);
    n++;
  }
  return n;
}

// Stamp `probable` evidence on awaiting_review rows that were filed as race-losses BEFORE the
// evidence existed. Never changes state, never invents a proof — it only says WHICH KIND of unknown
// each row is, so counting can separate "probably went through" from "no idea". Returns the count.
function creditRaceLostBacklog() {
  const rows = all(
    `SELECT id, transcript FROM auto_apply_tasks
      WHERE state = 'awaiting_review'
        AND (submission_evidence IS NULL OR TRIM(submission_evidence) = '')
        AND last_error LIKE '%AFTER the final submit was clicked%'`);
  let n = 0;
  for (const r of rows) {
    if (!SUBMIT_INTENT_GROUNDED_RX.test(String(r.transcript || ''))) continue;
    run(`UPDATE auto_apply_tasks
            SET submission_evidence = ?,
                last_error = 'probably submitted — the submit was clicked on a verified form and the confirmation navigation ended the run before it could be read (not retried, to avoid a duplicate application)'
          WHERE id = ?`,
    [JSON.stringify({
      type: 'probable',
      reason: 'race-lost-after-submit-click',
      detail: 'recovered from a grounded pre-click marker in the transcript',
      at: now(),
    }), r.id]);
    n++;
  }
  if (n) log.info(`credited ${n} race-lost submission(s) as probable`);
  return n;
}

function userVersion() {
  const r = get('PRAGMA user_version');
  return r ? (r.user_version ?? Object.values(r)[0] ?? 0) : 0;
}

function runMigrations() {
  const current = userVersion();
  if (current >= MIGRATIONS.length) return;
  for (let v = current; v < MIGRATIONS.length; v++) {
    if (v > 0) backupNow(`pre-v${v + 1}`);
    transaction(() => {
      MIGRATIONS[v]();
      exec('PRAGMA user_version = ' + String(v + 1));
    });
    log.info(`migrated schema → v${v + 1}`);
  }
}

// ============================================================
// Open / close / backup
// ============================================================
// node-sqlite3-wasm guards the DB file with a mkdir-based `<file>.lock` directory. If the app
// exits UNCLEANLY -- a crash, a force-kill, or an installer that overlaps a still-running instance
// -- that lock directory leaks, and then EVERY later launch throws "database is locked" on the
// first query, so db.open() fails, the server never starts, and the app "won't boot / goes gray
// and stops". Confirmed on Dad's laptop 2026-07-22 (re-running the installer over his first install
// left a stale lock) and reproduced locally by planting the lock dir.
//
// Electron's single-instance lock (main.js requestSingleInstanceLock) guarantees we are the ONLY
// JAT instance, so a lock present at open time is ALWAYS stale -- no live owner can exist. Clear
// it before opening; if the very first query still reports locked, clear once more and retry, then
// let a genuine failure surface.
function openDbClearingStaleLock(file) {
  const lockDir = file + '.lock';
  const clearStale = () => {
    try { if (fs.existsSync(lockDir)) { fs.rmSync(lockDir, { recursive: true, force: true }); log.warn('cleared a stale jat.db.lock before opening the database'); } } catch {}
  };
  clearStale();
  let d = new Database(file);
  try {
    d.exec('PRAGMA user_version');            // force real DB access so a lock surfaces HERE, not mid-migration
  } catch (e) {
    if (!/database is locked/i.test(String(e && e.message))) throw e;
    try { d.close(); } catch {}
    clearStale();
    d = new Database(file);
    d.exec('PRAGMA user_version');            // still locked after clearing → genuine problem, let it throw
  }
  return d;
}

function open(userDataDir) {
  if (db) return db;
  userDir = userDataDir;
  if (!fs.existsSync(userDataDir)) fs.mkdirSync(userDataDir, { recursive: true });
  const file = path.join(userDataDir, 'jat.db');
  db = openDbClearingStaleLock(file);
  exec('PRAGMA foreign_keys = ON');
  runMigrations();
  migrateSecrets();
  migrateGmailQuery();
  migrateGmailBackfill();
  migrateMemoryPlaceholders();
  migrateImplausibleCompanies();
  migrateForceVacuumOnce();
  log.info('opened', file);
  return db;
}

function close() {
  if (db) { try { db.close(); } catch {} db = null; }
}

function backupDir() {
  const dir = path.join(userDir, 'backups');
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function backupNow(tag) {
  if (!db || !userDir) return null;
  const name = `jat-${tag || new Date().toISOString().slice(0, 10)}.db`;
  const dest = path.join(backupDir(), name);
  try {
    const escaped = (dest + '.tmp').replace(/'/g, "''");
    exec(`VACUUM INTO '${escaped}'`);
    if (fs.existsSync(dest)) fs.rmSync(dest);
    fs.renameSync(dest + '.tmp', dest);
    log.info('backup →', dest);
    return dest;
  } catch (e) {
    try { fs.rmSync(dest + '.tmp', { force: true }); } catch {}
    log.error('backup failed', e.message);
    return null;
  }
}

function dailyBackup() {
  const cfg = getSettings().backups || {};
  const keep = cfg.keep || 7;
  const today = new Date().toISOString().slice(0, 10);
  const dest = path.join(backupDir(), `jat-${today}.db`);
  if (!fs.existsSync(dest)) backupNow(today);

  // 1) Daily rotation by COUNT (newest `keep` date-named files survive).
  const dated = fs.readdirSync(backupDir())
    .filter((f) => /^jat-\d{4}-\d{2}-\d{2}\.db$/.test(f)).sort();
  while (dated.length > keep) {
    const victim = dated.shift();
    try { fs.rmSync(path.join(backupDir(), victim)); } catch {}
  }

  // 2) TOTAL SIZE BUDGET across EVERY backup file. The old rotation only matched the
  //    date-named pattern, so jat-manual-*.db and the per-migration jat-pre-vN.db files
  //    were never pruned at all (measured live: 14 such files, 82MB, one more added every
  //    migration forever). And each daily backup is a FULL copy — 14 x ~48MB was 675MB for
  //    a 38MB database. A byte budget bounds the folder no matter how big the DB gets or
  //    what naming a future backup uses. Newest files survive; today's is never deleted.
  const budget = Math.max(50, cfg.maxTotalMb || 300) * 1024 * 1024;
  let all2 = [];
  try {
    all2 = fs.readdirSync(backupDir())
      .filter((f) => f.endsWith('.db'))
      .map((f) => { const p = path.join(backupDir(), f); let st = null; try { st = fs.statSync(p); } catch {} return st ? { f, p, size: st.size, mtime: st.mtimeMs } : null; })
      .filter(Boolean)
      .sort((a, b) => b.mtime - a.mtime);   // newest first
  } catch { return; }
  let total = all2.reduce((n, x) => n + x.size, 0);
  const keepName = path.basename(dest);
  for (let i = all2.length - 1; i >= 0 && total > budget; i--) {
    const victim = all2[i];
    if (victim.f === keepName) continue;   // never drop today's backup
    try { fs.rmSync(victim.p); total -= victim.size; log.info('backup budget: removed', victim.f); } catch {}
  }
}

// Bound the database: prune stale rows past their retention, then (at most once per
// vacuumEveryDays) compact the file to reclaim disk. Never touches jobs, matched/
// manual emails, profiles, qa, documents — only churny logs. Safe to call repeatedly.
function maintenance() {
  if (!db) return { events: 0, tasks: 0, emails: 0, discovery: 0, vacuumed: false };
  const m = getSettings().maintenance || {};
  const cut = (days, fallback) => new Date(Date.now() - Math.max(1, days || fallback) * 86400 * 1000).toISOString();
  let events = 0, tasks = 0, emails = 0, discovery = 0, transcripts = 0, aiLog = 0;
  // Teach screenshots are deleted by REFERENCE COUNT (maybeDeleteScreenshot), but nothing
  // ever sets demonstrations.screenshot_id / recipe_steps.screenshot_id — so every capture
  // was orphaned at birth and NOTHING could ever collect it. Measured on a live install:
  // 1,992 files / 43MB, 100% orphaned, growing ~57/day forever. Sweep orphans past a grace
  // window (recent ones are kept in case the linkage is restored), unlinking the PNG too.
  const shots = pruneOrphanScreenshots(cut(m.screenshotRetentionDays, 14));
  // Junk-keyed learned answers (ids / field names / option words saved AS the question).
  // qaLookup is fuzzy, so these can answer a REAL question with the wrong value — clearing
  // them is a correctness fix, not just tidying. New writes are already blocked in qaRecord.
  let junkQa = 0;
  try {
    // Spare anything the USER entered themselves (mirrored from a locked profile field with
    // lineage 'user') — they are allowed a terse label; only machine-captured junk goes.
    const bad = all('SELECT id, question, answer_lineage FROM qa')
      .filter((r) => isJunkQuestionKey(r.question) && !/"source"\s*:\s*"user"/.test(String(r.answer_lineage || '')));
    if (bad.length) {
      transaction(() => { for (const r of bad) { run('DELETE FROM qa WHERE id = ?', [r.id]); junkQa++; } });
    }
  } catch (e) { log.warn('junk-qa prune failed', e.message); }
  transaction(() => {
    events = run('DELETE FROM events WHERE timestamp < ?', [cut(m.eventRetentionDays, 400)])?.changes || 0;
    tasks = run("DELETE FROM auto_apply_tasks WHERE state IN ('skipped','failed') AND updated_at < ?", [cut(m.taskRetentionDays, 60)])?.changes || 0;
    // Null the big transcript blob of TERMINAL tasks past the window — keep the row + its
    // submission_evidence (separate column) so history/reward survive; only the ~14MB of trails go.
    // done/skipped/failed only: recoverVerifiedEvidenceFromTranscript targets awaiting_* states, so
    // those transcripts are never touched here.
    transcripts = run("UPDATE auto_apply_tasks SET transcript = NULL WHERE transcript IS NOT NULL AND state IN ('skipped','failed','done') AND updated_at < ?", [cut(m.transcriptClearDays, 14)])?.changes || 0;
    aiLog = run('DELETE FROM ai_log WHERE ts < ?', [cut(m.aiLogRetentionDays, 30)])?.changes || 0;
    // unmatched only; keep user-dismissed ones so a stale dismissal can't resurface as a suggestion.
    emails = run("DELETE FROM emails WHERE matched_job_id IS NULL AND (match_source IS NULL OR match_source NOT IN ('dismissed','manual')) AND created_at < ?", [cut(m.emailRetentionDays, 365)])?.changes || 0;
    // Cascades to job_discovery_provenance + discovery_fallbacks (FK ON DELETE CASCADE) — the
    // provenance table (biggest by row count) shrinks with this.
    discovery = run('DELETE FROM discovery_batches WHERE started_at < ?', [cut(m.discoveryRetentionDays, 30)])?.changes || 0;
    // ZERO-YIELD purge (v11.85): a scan that found nothing is pure noise. The ATS feed used to write
    // one such batch per empty dedup scan (~12k rows + provenance) — scanToken no longer creates them,
    // but this clears the backlog + any straggler beyond 6h, regardless of the retention window.
    const emptyCut = new Date(Date.now() - 6 * 3600 * 1000).toISOString();
    discovery += run("DELETE FROM discovery_batches WHERE (found_count IS NULL OR found_count = 0) AND (accepted_count IS NULL OR accepted_count = 0) AND started_at < ?", [emptyCut])?.changes || 0;
    // The safety governor only ever asks about the last 24h, but keep a week so a human can see the
    // shape of a run after the fact — that history is what made the restriction diagnosable at all.
    run('DELETE FROM platform_touches WHERE at < ?', [cut(7, 7)]);
  });
  // VACUUM must run OUTSIDE a transaction; gate it so it doesn't run every call.
  let vacuumed = false;
  const last = kvGet('lastVacuumAt');
  const everyMs = Math.max(1, m.vacuumEveryDays || 7) * 86400 * 1000;
  if (!last || (Date.now() - Date.parse(last)) > everyMs) {
    try { exec('VACUUM'); kvSet('lastVacuumAt', new Date().toISOString()); vacuumed = true; } catch (e) { log.warn('VACUUM failed', e.message); }
  }
  if (events || tasks || emails || discovery || transcripts || aiLog || shots || junkQa || vacuumed) log.info(`maintenance: pruned ${events} events, ${tasks} tasks, ${emails} emails, ${discovery} discovery batches, ${aiLog} ai-log, ${shots} orphan screenshots, ${junkQa} junk answers; cleared ${transcripts} transcripts${vacuumed ? ' + vacuumed' : ''}`);
  return { events, tasks, emails, discovery, transcripts, aiLog, shots, junkQa, vacuumed };
}

// Delete teach screenshots that NOTHING references and that are older than `cutoffIso`,
// removing the PNG from disk as well. Returns the number swept.
function pruneOrphanScreenshots(cutoffIso) {
  if (!db) return 0;
  let rows = [];
  try {
    rows = all(`
      SELECT ts.id, ts.path FROM teach_screenshots ts
      WHERE (ts.ts IS NULL OR ts.ts < ?)
        AND NOT EXISTS (SELECT 1 FROM demonstrations d WHERE d.screenshot_id = ts.id)
        AND NOT EXISTS (SELECT 1 FROM recipe_steps rs WHERE rs.screenshot_id = ts.id)
      LIMIT 5000`, [cutoffIso]);
  } catch (e) { log.warn('orphan screenshot scan failed', e.message); return 0; }
  if (!rows.length) return 0;
  let n = 0;
  transaction(() => {
    for (const r of rows) {
      if (r.path) { try { fs.unlinkSync(r.path); } catch {} }
      run('DELETE FROM teach_screenshots WHERE id = ?', [r.id]);
      n++;
    }
  });
  return n;
}

// ============================================================
// Secrets at rest (Electron safeStorage; see secretstore.js)
// ============================================================
const secrets = require('./secretstore');

// Settings paths + kv keys that hold credentials → sealed at rest, opened in memory.
// Everything else stays plaintext.
const SECRET_SETTINGS = [
  ['ai', 'claude.apiKey'],
  ['ai', 'chatgpt.apiKey'],
  ['ai', 'remote.token'],           // AI relay peer's node token — sealed at rest, redacted to clients
  ['gmail', 'clientSecret'],
  ['sessionSync', 'sourceToken'],   // Dad's node token — sealed at rest, redacted to clients
];
const SECRET_KV = new Set(['gmailTokens', 'emailAccounts']);

function getPath(obj, dotted) {
  return dotted.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
}
function setPath(obj, dotted, val) {
  const keys = dotted.split('.');
  let o = obj;
  for (let i = 0; i < keys.length - 1; i++) {
    if (o[keys[i]] == null || typeof o[keys[i]] !== 'object') o[keys[i]] = {};
    o = o[keys[i]];
  }
  o[keys[keys.length - 1]] = val;
}

// On upgrade, re-write existing plaintext secrets through the sealing path. Idempotent,
// gated by a flag; a no-op when no keychain is available (leaves plaintext, retries next
// launch) and under tests (non-Electron).
function migrateSecrets() {
  if (!secrets.available() || kvGet('secretsEncrypted')) return;
  try {
    transaction(() => {
      for (const key of SECRET_KV) {
        const v = kvGet(key);           // open() passes legacy plaintext through
        if (v != null) kvSet(key, v);   // seal() tags it
      }
      for (const [section, dotted] of SECRET_SETTINGS) {
        const raw = safeParse(get('SELECT value FROM settings WHERE section = ?', [section])?.value, null);
        if (!raw) continue;
        const v = getPath(raw, dotted);
        if (typeof v === 'string' && v && !secrets.isSealed(v)) {
          setPath(raw, dotted, secrets.seal(v));
          run('INSERT INTO settings (section, value) VALUES (?, ?) ON CONFLICT(section) DO UPDATE SET value = excluded.value', [section, JSON.stringify(raw)]);
        }
      }
      kvSet('secretsEncrypted', true);   // atomic with the sealing — a rollback clears it so a failed run retries cleanly
    });
    log.info('secrets migrated to encrypted-at-rest');
  } catch (e) { log.warn('secret migration failed (will retry next launch)', e.message); }
}

// ============================================================
// Settings
// ============================================================
function getSettings() {
  const rows = db ? all('SELECT section, value FROM settings') : [];
  const stored = {};
  for (const r of rows) stored[r.section] = safeParse(r.value, {});
  const merged = {};
  for (const k of Object.keys(DEFAULTS)) merged[k] = deepMerge(DEFAULTS[k], stored[k]);
  // Auto-repair the work-mode/location split on every read (idempotent). This makes a
  // bad stored config — e.g. "remote" typed as a location — heal itself the next time
  // any code path reads settings, with no separate migration step.
  if (merged.autoApply) merged.autoApply = normalizeAutoApply(merged.autoApply);
  // Decrypt secret fields for in-memory use (callers like the AI/email layers need the
  // real value). The API layer re-redacts before sending anything to a client.
  for (const [section, dotted] of SECRET_SETTINGS) {
    const v = getPath(merged[section], dotted);
    if (secrets.isSealed(v)) setPath(merged[section], dotted, secrets.open(v));
  }
  return merged;
}

function patchSettings(patch) {
  transaction(() => {
    for (const [section, value] of Object.entries(patch || {})) {
      if (!(section in DEFAULTS)) continue;
      const cur = safeParse(get('SELECT value FROM settings WHERE section = ?', [section])?.value, {});
      const next = deepMerge(cur, value);
      // Secret fields: a blank incoming value PRESERVES the stored secret (so the UI,
      // which never receives the real key, can't erase it by saving a blank field);
      // a non-blank value is sealed before it hits disk.
      for (const [sec, dotted] of SECRET_SETTINGS) {
        if (sec !== section) continue;
        const incoming = getPath(value, dotted);
        if (incoming === undefined) continue;           // not in this patch → deepMerge kept cur (already sealed)
        if (typeof incoming !== 'string') { setPath(next, dotted, getPath(cur, dotted) || ''); continue; }   // non-string → never store; preserve
        const trimmed = incoming.trim();
        if (!trimmed) setPath(next, dotted, getPath(cur, dotted) || '');         // blank → preserve the stored (sealed) value
        else if (!secrets.isSealed(trimmed)) setPath(next, dotted, secrets.seal(trimmed));
      }
      run('INSERT INTO settings (section, value) VALUES (?, ?) ' +
          'ON CONFLICT(section) DO UPDATE SET value = excluded.value',
          [section, JSON.stringify(next)]);
    }
  });
  return getSettings();
}

// One-time upgrade (v11.48): the old Gmail query 'from:jobs-noreply@linkedin.com' only fetched
// LinkedIn's OWN confirmations/alerts — employer + ATS rejection / assessment / interview / offer
// emails were never pulled, so the pipeline never moved past 'submitted'. Replace the STALE narrow
// query with the broad job-mail default AND reset the sync watermark so the last 30 days are
// re-scanned with it (pulling the status emails already sitting in the inbox). Only upgrades the
// stale LinkedIn-only query (or an empty one) — never clobbers a query the user customised.
function migrateGmailQuery() {
  if (!db) return;
  try {
    if (kvGet('gmailQueryBroadV1')) return;
    const OLD = 'from:jobs-noreply@linkedin.com';
    const cur = safeParse(get("SELECT value FROM settings WHERE section = 'gmail'")?.value, {});
    const broad = (DEFAULTS.gmail && DEFAULTS.gmail.query) || OLD;
    if ((!cur.query || cur.query === OLD) && broad !== OLD) {
      patchSettings({ gmail: { query: broad } });
      kvSet('gmailWatermark', 0);   // re-scan the last 30 days with the broad query
      log.info('migrated Gmail query → broad job-mail query; reset watermark for a re-scan');
    }
    kvSet('gmailQueryBroadV1', 1);
  } catch (e) { log.warn && log.warn('gmail query migration skipped:', e.message); }
}

// One-time (v11.49): the v11.48 re-scan ran under a 300-email cap that the broad query's LinkedIn
// volume crowded out, so it only reached ~2 weeks back and older employer rejection/assessment
// emails were missed (and the watermark then advanced past them). Now that the backfill cap is
// raised (gmail.js), reset the watermark ONCE more so the next sync does a full 30-day backfill and
// catches the status emails that were cut off. Only when Gmail is actually connected.
function migrateGmailBackfill() {
  if (!db) return;
  try {
    if (kvGet('gmailBackfillV2')) return;
    const g = safeParse(get("SELECT value FROM settings WHERE section = 'gmail'")?.value, {});
    if (g.enabled) { kvSet('gmailWatermark', 0); log.info('reset Gmail watermark for a full backfill (raised cap)'); }
    kvSet('gmailBackfillV2', 1);
  } catch (e) { log.warn && log.warn('gmail backfill migration skipped:', e.message); }
}

// One-time purge of placeholder-poisoned learned answers (e.g. "Select an option" captured from an
// unselected dropdown). These poison the reuse path — the bot re-serves the placeholder, the control
// never gets set, and the form parks. Going forward they're rejected on write + skipped on read; this
// clears the ones already stored so the bot stops re-using them.
function migrateMemoryPlaceholders() {
  if (!db) return;
  try {
    if (kvGet('memoryPlaceholderPurgeV1')) return;
    let pf = 0, qa = 0;
    for (const r of all('SELECT id, value FROM profile_fields')) if (isPlaceholderAnswer(r.value)) { run('DELETE FROM profile_fields WHERE id = ?', [r.id]); pf++; }
    for (const r of all('SELECT id, answer FROM qa')) if (isPlaceholderAnswer(r.answer)) { run('DELETE FROM qa WHERE id = ?', [r.id]); qa++; }
    if (pf || qa) log.info(`purged placeholder-poisoned learned answers: ${pf} profile_fields + ${qa} qa`);
    kvSet('memoryPlaceholderPurgeV1', 1);
  } catch (e) { log.warn && log.warn('memory placeholder purge skipped:', e.message); }
}

// v11.82.0 perf release: the tightened retention (discovery 90→30, transcript-clear, ai_log prune)
// deletes a large backlog on the first maintenance() run, but VACUUM is gated to once/7d — so clear
// the gate ONCE here so the next maintenance tick compacts the freed pages back to the OS. Guarded by
// a kv flag so it only happens on the upgrade, not every boot.
// One-shot repair of the rows written before the company write boundary existed (v11.126.0).
// Same shape as migrateMemoryPlaceholders: gated by a kv flag so it runs once on the upgrade,
// never every boot. repairImplausibleCompanies is itself idempotent, so a re-run is harmless.
function migrateImplausibleCompanies() {
  if (!db) return;
  try {
    // BUMP THE FLAG WHENEVER A NEW RULE LANDS, the same way migrateForceVacuumOnce does. The
    // repair only rewrites rows the CURRENT guard refuses, so a rule added after V1 ran leaves
    // its own rows uncorrected for ever. V2 is the EEO-boilerplate rule: on 2026-08-26 five real
    // GitLab applications were filed under the company "underrepresented groups", and their URLs
    // (job-boards.greenhouse.io/gitlab/...) name the employer plainly. Idempotent, so a machine
    // that already ran V1 simply repairs the newly-refused rows and stops.
    //
    // V4 is the ATS-navigation rule plus the employer-domain fallback. Caught live: the PC node
    // was mid-apply to a Samsara role filed under the company "Departments". Across the 3,000
    // tracked jobs the platform slugs are the larger share -- "smartapply" on 42 rows and
    // "job-boards" on 25 -- and those only became repairable once atsCompanyFromUrl learned to
    // read the employer's own domain, because none of them sit on an ATS board URL.
    if (kvGet('companyGuardRepairV4')) return;
    const fixed = repairImplausibleCompanies();
    kvSet('companyGuardRepairV4', 1);
    if (fixed && fixed.length) log.info && log.info(`company repair: corrected ${fixed.length} row(s)`);
  } catch (e) { log.warn && log.warn('company repair migration skipped:', e.message); }
}

function migrateForceVacuumOnce() {
  if (!db) return;
  try {
    // Bump the flag per release that needs a one-time reclaim. v11.85 tightened retention hard after
    // the DB hit 74MB; force a compact on this upgrade so the freed pages return to the OS immediately.
    if (kvGet('forceVacuumV1185')) return;
    kvSet('lastVacuumAt', '');   // falsy → next maintenance() VACUUMs regardless of the day gate
    kvSet('forceVacuumV1185', 1);
  } catch (e) { log.warn && log.warn('force-vacuum migration skipped:', e.message); }
}


// A POST-SUBMIT CONFIRMATION HEADING IS NOT A JOB TITLE.
// v11.125.0 refused one in the extension's ctxFromMeta, but probePage's very next step is
// readPrimaryHeading(), which is reached BECAUSE the refusal emptied the title — so the heading
// came back in through the side door. Live 2026-08-24, after that release, a VERIFIED Affirm
// submission (job_84e2b208, job-boards.greenhouse.io/affirm/jobs/7663436003) still renamed its job
// to "Thank you for applying to Affirm.". The extension side is closed too, but this copy is what
// protects the store from a build already deployed. Byte-identical to detector.js's
// CONFIRMATION_TITLE_RX; tests/company-guard.test.mjs asserts they stay that way.
//
// Blanking the title is the whole fix: upsertJob keeps `prev.title` on update, and refuses to
// CREATE an untitled job — which is exactly how a confirmation credits a submission against the
// row it belongs to without renaming it.
const CONFIRMATION_TITLE_RX = /^\s*(?:thanks?\b|thank you\b|merci\b|application (?:submitted|received|complete|confirmation|sent)|your application\b|submission (?:received|complete)|congratulations\b|we(?:'| ha)ve received)/i;
function isConfirmationTitle(value) {
  return CONFIRMATION_TITLE_RX.test(String(value == null ? '' : value));
}

// ── AN EMPLOYER IS A NAME, NOT PROSE ─────────────────────────────────────────────────────────
// The other half of the v11.125.0 cross-contamination fix (defect 3b). That release stopped a
// post-submit confirmation heading from being accepted as a TITLE, and stopped the ATS routing
// label from being accepted as an EMPLOYER — but only the exact routing labels. Nothing stopped
// an arbitrary heading lifted off the job description from landing in `company`, and inferring a
// company from a heading is exactly what detector.js does when the page carries no employer of
// its own (job-boards.greenhouse.io never does). Live 2026-08-24, on the first two Affirm runs
// after that release:
//     task_58b8b766   company: "affirm" → "What You'll Do"
//     task_3f9cf09d   company: "affirm" → "What you’ll do"
// and a third, task_b7c16686, took "Growth)" — the tail of its own title
// "Senior Software Engineer, Backend (PBA - Growth)" split on the " - " separator.
//
// Four classes are refused, each one measured on a real corrupted row:
//   1. ROUTING LABEL — "job-boards", "boards", "apply", "smartapply", "embed", an ATS brand.
//   2. UNBALANCED FRAGMENT — "Growth)". A name never carries one half of a bracket pair; that
//      is the signature of a string that was cut out of a longer one.
//   3. JD SECTION HEADING — "What You'll Do", "About Tailscale", "Back to jobs",
//      "Team Member Resource Groups". Enumerable, and no employer is called any of them.
//   4. SENTENCE — "We champion every identity." Marketing copy: a sentence opener plus three or
//      more words, or an internal ". " sentence break ("Learn. Develop. Succeed").
//
// The failure mode of a false positive is deliberately harmless: upsertJob falls back to
// `prev.company`, so a rejected value means the row KEEPS THE EMPLOYER IT ALREADY HAD, and a
// brand-new row is simply created without one. A blank company is honest; a wrong one is not.
// Enforced HERE, at the storage boundary, so no client version — including the extension build
// already loaded in the applier's Chrome — can write one.
const COMPANY_ROUTING_RX = /^(?:job-?boards?|boards?|jobs?|apply|applications?|smart-?apply|embed|careers?|recruiting|recruitment|hiring|talent|greenhouse|lever|ashby|ashbyhq|workday|myworkdayjobs|workable|bamboohr|smartrecruiters|zip-?recruiter|icims|taleo|linkedin|indeed|glassdoor|www|app|apps|secure|my)$/i;
const JD_SECTION_HEADING_RX = /^(?:what\s+(?:you|we|to)\b|who\s+(?:you|we)\b|about\b|the\s+role\b|your\s+(?:role|impact|team|day)\b|responsibilities\b|requirements\b|qualifications\b|benefits\b|perks\b|why\s+(?:join|us|work)\b|how\s+(?:we|you)\b|our\s+(?:team|stack|values|mission|culture|process)\b|back\s+to\s+jobs?\b|job\s+description\b|role\s+overview\b|nice\s+to\s+have\b|must\s+have\b|equal\s+(?:opportunity|employment)\b|thank\s+you\b|apply\s+(?:now|for)\b)|\bresource\s+groups?$/i;
const SENTENCE_OPENER_RX = /^(?:we|our|us|i|you|your|it|its|they|their|this|that|these|those|here|there|come|join|build|help|let|meet|discover|learn|imagine|ready)\b/i;
// An abbreviation is not a sentence break. "Warner Bros. Discovery", "Johnson & Johnson Inc.
// Canada" and "St. Jude Medical" are all real employers, and the rule below refused every one of
// them -- a period, a space, a capital. That was a latent false positive for as long as the rule
// has existed (those companies simply could never be stored), and the employer-domain repair
// turned it into an active one: it would have rewritten "Warner Bros. Discovery" to the slug
// "wbd". Mask the period on a known abbreviation, and on a single-letter initial ("J. P. Morgan"),
// before asking whether the string breaks into sentences.
const NAME_ABBREV_RX = /\b(?:bros|st|ste|inc|ltd|llc|llp|co|corp|plc|pty|mt|ft|dr|mr|mrs|ms|jr|sr|ave|blvd|rd|dept|univ|assn|intl|natl|mfg|svcs|no|vs|etc|approx|est)\.(?=\s)/gi;
const INITIAL_RX = /\b[A-Za-z]\.(?=\s)/g;
const stripAbbrevPeriods = (s) => String(s).replace(NAME_ABBREV_RX, (m) => m.slice(0, -1)).replace(INITIAL_RX, (m) => m.slice(0, -1));
const INTERNAL_SENTENCE_BREAK_RX = /\w\.\s+[A-Z]/;
// (5) A stylesheet, not an employer. Indeed's job page inlines a <style> block next to the company
// element, and when the normal selector misses, the scraper's fallback grabs the whole rule text:
//   ".css-1h4l2d7{font-family:'Indeed Sans','Noto Sans',…;-webkit-text-decoration:underline…}"
// Rare (2 rows in 1500) but it lands in the LARGEST source — Indeed is ~1,950 of the tracked jobs —
// and a company field holding a stylesheet poisons every later match on that employer. Caught here,
// server-side on ingest, rather than in the extension: this protects every source at once and does
// not need the applier's Chrome extension to be reloaded to take effect.
const CSS_BLOB_RX = /(?:^|[\s;{])(?:-webkit-|-moz-|-ms-)[a-z-]+\s*:|\.css-[a-z0-9]|\bfont-family\s*:|\btext-decoration\s*:|\bdisplay\s*:\s*(?:block|flex|grid|inline)\b/i;
// (6) EEO / diversity boilerplate, which is on almost every ATS page and is never a company.
//
// LIVE 2026-08-26: an application to GitLab was filed under the company
// "underrepresented groups" — scraped out of GitLab's own equal-opportunity paragraph
// ("...we encourage applications from underrepresented groups..."). None of the rules above
// matched it: it is not a routing word, not a JD heading, does not open like a sentence, has
// no internal break, and is not CSS. It is simply a fragment of the one paragraph that appears
// on every ATS posting in existence, which is exactly why it will keep happening.
//
// Phrases, never single words. "Diversity" alone could plausibly sit in a real company name;
// "all qualified applicants" could not.
const EEO_BOILERPLATE_RX = /\b(?:underrepresented|equal opportunity|all qualified applicants|without regard to|regardless of (?:race|gender|age|sex|religion)|veteran status|protected (?:class|veteran)|reasonable accommodation|affirmative action|we encourage applications)\b/i;

// (7) The page CHROME, not the employer. Observed live: seven AutoTrader applications filed under
//     "Careers Privacy Notice - AutoTrader - AutoTrader.ca" -- a browser <title>, scraped whole.
//     Rules (1)-(6) all passed it: it is not a routing word on its own, not a JD heading, does not
//     open like a sentence, has no internal sentence break, is not CSS, and is not EEO text.
//
//     Phrases only, and legal-boilerplate ones at that. The constraint this had to respect is real:
//     "sign in solutions inc" is a GENUINE employer in this database, so anything keying on "sign
//     in", "careers" or "privacy" as bare words would have started refusing a real company.
//     These seven rows are repairable rather than merely refusable, because their URL
//     (job-boards.greenhouse.io/autotradercanada/...) names the employer outright.
//     'site ?map' was in the first draft and came straight back out: it refused
//     'Sitemap Digital Inc'. It caught nothing in the observed data, so it was cost with no
//     benefit -- exactly the trade this rule set exists to avoid.
const PAGE_CHROME_RX = /\b(?:privacy (?:notice|policy|statement)|cookie (?:policy|notice|preferences)|terms (?:of use|of service|and conditions)|accessibility statement|all rights reserved)\b/i;
// (8) ATS NAVIGATION LABELS AND PLATFORM SLUGS. A careers page is mostly navigation, and when the
// employer cannot be found the scraper settles on whatever heading or hostname is nearest. Caught
// live: the PC node was mid-apply to a Samsara role with the company recorded as "Departments" --
// the Greenhouse filter heading. Measured across the 3,000 tracked jobs, the platform slugs are
// the bigger half: "smartapply" (42 rows) and "job-boards" (25) are hostnames, not employers.
// Matched WHOLE-STRING, not as a substring: "Teams" is not a company but "Microsoft Teams
// Engineering Ltd" would be, and a company legitimately called "Engineering Inc" keeps its suffix.
const ATS_NAV_LABEL_RX = /^(?:all\s+)?(?:departments?|engineering|teams?|roles?|openings?|open\s+(?:roles?|positions?)|current\s+openings?|our\s+team|join\s+us|work\s+with\s+us|life\s+at|positions?|opportunities|vacancies|search\s+jobs?|view\s+all\s+jobs?|browse\s+jobs?)$/i;
const ATS_PLATFORM_SLUG_RX = /^(?:smartapply|job-boards?|boards|myworkdayjobs|workdayjobs|icims|taleo|jobvite|workable|breezy|recruitee|smartrecruiters|bamboohr|successfactors|brassring|applytojob|jazzhr|ultipro|ukg|herefish|bullhorn|recruiting|apply|app|jobs|careers)$/i;

function isImplausibleCompany(value) {
  const s = String(value == null ? '' : value).trim();
  if (!s) return false;                                    // empty is not "implausible", just absent
  if (COMPANY_ROUTING_RX.test(s)) return true;             // (1)
  const open = (s.match(/[([]/g) || []).length;
  const close = (s.match(/[)\]]/g) || []).length;
  if (open !== close) return true;                         // (2)
  if (JD_SECTION_HEADING_RX.test(s)) return true;          // (3)
  const words = s.split(/\s+/).filter(Boolean);
  if (SENTENCE_OPENER_RX.test(s) && words.length >= 3) return true;   // (4a)
  if (INTERNAL_SENTENCE_BREAK_RX.test(stripAbbrevPeriods(s))) return true;   // (4b)
  if (CSS_BLOB_RX.test(s)) return true;                              // (5)
  if (EEO_BOILERPLATE_RX.test(s)) return true;                       // (6)
  if (PAGE_CHROME_RX.test(s)) return true;                           // (7)
  if (ATS_NAV_LABEL_RX.test(s)) return true;                         // (8a)
  if (ATS_PLATFORM_SLUG_RX.test(s)) return true;                     // (8b)
  return false;
}

// The employer an ATS board URL states in its own path — `job-boards.greenhouse.io/<token>/…`,
// `jobs.lever.co/<token>/…`, `jobs.ashbyhq.com/<token>/…`. That token is what the healthy rows
// already store (lowercase: "affirm", "gitlab", "faire"), which is what makes it a safe repair
// value rather than a guess. `embed` is Greenhouse's iframe route, not a company.
const ATS_BOARD_TOKEN_RX = /^https?:\/\/(?:(?:job-boards|boards)\.greenhouse\.io|jobs\.lever\.co|jobs\.ashbyhq\.com)\/([^/?#]+)/i;
// Hosts that are ATS platforms or job boards. On these the DOMAIN is the vendor, never the
// employer, so the domain fallback below must refuse them outright.
const PLATFORM_HOST_RX = /(?:greenhouse\.io|lever\.co|ashbyhq\.com|myworkdayjobs\.com|workday\.com|icims\.com|taleo\.net|jobvite\.com|workable\.com|breezy\.hr|recruitee\.com|smartrecruiters\.com|bamboohr\.com|successfactors\.com|brassring\.com|applytojob\.com|jazzhr\.com|indeed\.com|linkedin\.com|glassdoor\.[a-z.]+|ziprecruiter\.com|monster\.[a-z.]+|dice\.com|smartapply\.[a-z.]+|google\.com|ultipro\.com|ukg\.(?:com|net)|herefish\.com|bullhorn(?:staffing)?\.com|jobs\.[a-z]{2,3}$)/i;

function atsCompanyFromUrl(url) {
  const raw = String(url || '');
  const m = ATS_BOARD_TOKEN_RX.exec(raw);
  if (m) {
    let token = '';
    try { token = decodeURIComponent(m[1]); } catch { token = m[1]; }
    token = token.trim();
    if (token && !COMPANY_ROUTING_RX.test(token)) return token;
    return '';
  }
  // FALLBACK: a role hosted on the EMPLOYER'S OWN SITE names the employer in its domain.
  // Caught live: samsara.com/company/careers/roles/7992889 had been stored with the company
  // "Departments" (the page's filter heading). The registrable domain is the one thing on that
  // URL that cannot be a heading. Platform and job-board hosts are excluded above, because
  // there the domain is the vendor -- that is exactly the "smartapply"/"job-boards" corruption
  // this repair exists to undo, and deriving it from the host would re-create it.
  let host = '';
  try { host = new URL(raw).hostname.replace(/^www\./i, ''); } catch { return ''; }
  if (!host || PLATFORM_HOST_RX.test(host)) return '';
  const parts = host.split('.').filter(Boolean);
  if (parts.length < 2) return '';
  // Take the registrable label: the part before the public suffix, allowing for co.uk / com.au.
  const idx = (parts.length >= 3 && /^(?:co|com|org|net|gov|ac)$/i.test(parts[parts.length - 2]))
    ? parts.length - 3 : parts.length - 2;
  const label = (parts[idx] || '').trim();
  if (!label || label.length < 2) return '';
  if (COMPANY_ROUTING_RX.test(label) || isImplausibleCompany(label)) return '';
  return label;
}

// Repair the rows the missing guard already wrote. UNAMBIGUOUS ONLY: the job must be hosted on an
// ATS board whose URL names the employer, and the stored company must be one the guard above now
// refuses. Anything else is left alone — a company that merely looks odd is not evidence of
// corruption, and overwriting it would be the same mistake in the other direction. Idempotent:
// once repaired the row no longer matches. Returns the rows changed so the migration + tests can
// assert on it.
function repairImplausibleCompanies() {
  const fixed = [];
  for (const r of all('SELECT id, company, job_url, title FROM jobs')) {
    if (!isImplausibleCompany(r.company)) continue;
    const token = atsCompanyFromUrl(r.job_url);
    if (!token) continue;
    run('UPDATE jobs SET company = ?, norm_key = ?, updated_at = ? WHERE id = ?',
        [token, r.title ? normKey(r.title) + '|' + normKey(token) : null, now(), r.id]);
    fixed.push({ id: r.id, from: r.company, to: token });
  }
  if (fixed.length) log.info(`repaired ${fixed.length} job(s) whose company had been overwritten with page text`);
  return fixed;
}

// ---- kv ----
function kvGet(key) {
  if (!db) return null;
  const r = get('SELECT value FROM kv WHERE key = ?', [key]);
  if (!r) return null;
  const raw = SECRET_KV.has(key) ? secrets.open(r.value) : r.value;
  return safeParse(raw, null);
}
function kvSet(key, value) {
  if (!db) return;
  let stored = JSON.stringify(value);
  if (SECRET_KV.has(key)) stored = secrets.seal(stored);
  run('INSERT INTO kv (key, value) VALUES (?, ?) ' +
      'ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      [key, stored]);
}

// ============================================================
// Jobs
// ============================================================
function rowToJob(row) {
  if (!row) return null;
  return {
    id: row.id,
    // Whose application this is (v23). Null on every row created before that migration and on any
    // row whose caller did not name an owner, which readers treat as the default profile.
    profileId: row.profile_id || null,
    externalId: row.external_id || null,
    source: row.source || null,
    status: row.status,
    title: row.title || '',
    company: row.company || '',
    location: row.location || '',
    jobUrl: row.job_url || '',
    description: row.description || '',
    compensation: row.compensation || '',
    workMode: row.work_mode || '',
    employmentType: row.employment_type || '',
    attachments: safeParse(row.attachments, []),
    answers: safeParse(row.answers, {}),
    notes: row.notes || '',
    nextAction: row.next_action || '',
    dueAt: row.due_at || null,
    needsReview: !!row.needs_review,
    fitScore: row.fit_score ?? null,
    fitData: safeParse(row.fit_data, null),
    tags: safeParse(row.tags, []),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    submittedAt: row.submitted_at || null,
  };
}

function rowToEvent(row) {
  if (!row) return null;
  return {
    id: row.id, jobId: row.job_id, type: row.type, source: row.source,
    timestamp: row.timestamp, summary: row.summary,
    data: safeParse(row.data, null),
  };
}

function findExisting({ externalId, source, jobUrl, title, company }) {
  if (externalId && source) {
    const r = get('SELECT * FROM jobs WHERE source = ? AND external_id = ? LIMIT 1', [source, externalId]);
    if (r) return r;
  }
  const urlNorm = normJobUrl(jobUrl);
  if (urlNorm) {
    const r = get('SELECT * FROM jobs WHERE job_url_norm = ? LIMIT 1', [urlNorm]);
    if (r) return r;
  }
  if (title && company) {
    const r = get('SELECT * FROM jobs WHERE norm_key = ? LIMIT 1', [normKey(title) + '|' + normKey(company)]);
    if (r) return r;
  }
  return null;
}

function elevatedStatus(current, incoming) {
  const co = STATUS_ORDER[current] || 0;
  const ino = STATUS_ORDER[incoming] || 0;
  if (TERMINAL.has(current)) return current;
  if (ino > co) return incoming;
  return current;
}

function crossedSubmitted(prev, incoming) {
  return (STATUS_ORDER[incoming] || 0) >= STATUS_ORDER.submitted
      && (STATUS_ORDER[prev] || 0) < STATUS_ORDER.submitted;
}

function mergeAttachments(prev, incoming) {
  const seen = new Set((prev || []).map((a) => `${a.role}|${a.name}`));
  const out = [...(prev || [])];
  for (const a of incoming || []) {
    const k = `${a.role}|${a.name}`;
    if (!seen.has(k)) { out.push(a); seen.add(k); }
  }
  return out;
}

// Annotate jobs with auto-apply PROVENANCE for the UI: whether the auto-apply pipeline
// ever touched the job (`autoApply`), and HOW it was submitted (`via`: 'auto' if a
// completed auto-apply task exists, 'manual' if it reached submitted+ without one, else
// null = not submitted yet). One batched query, so list views stay cheap.
const SUBMITTED_PLUS = new Set(['submitted', 'contacted', 'interview_1', 'interview_2', 'interview_final', 'offer', 'hired', 'rejected', 'ghosted']);
function annotateAutoApply(jobs) {
  if (!jobs || !jobs.length) return jobs || [];
  const ids = jobs.map((j) => j.id);
  const place = ids.map(() => '?').join(',');
  const map = {};
  // "Submitted via auto-apply" = the executor reached a done OR awaiting_review task
  // (awaiting_review = submit was clicked, pending confirm). A merely failed/skipped
  // task does NOT count — those never actually submitted. hasAutoTask flags that an AUTO
  // (mode='auto') task existed at all, so a manual finish on top of it is "auto-assisted".
  for (const r of all(
    `SELECT job_id,
            MAX(CASE WHEN state IN ('done','awaiting_review') THEN 1 ELSE 0 END) AS hasSubmitted,
            MAX(CASE WHEN mode = 'auto' THEN 1 ELSE 0 END) AS hasAutoTask
       FROM auto_apply_tasks WHERE job_id IN (${place}) GROUP BY job_id`, ids)) map[r.job_id] = r;
  // Did the AI AGENT drive this one? Separate table, separate engine: ai_runs is the agent loop
  // (it reads the page and decides), auto_apply_tasks is the extension executor (it follows the
  // recipe). Both end in a submitted application and until now both rendered as "Auto", so there
  // was no way to tell which engine earned a result — the single most useful thing to know when
  // judging whether the AI approach is working.
  const ai = {};
  for (const r of all(
    `SELECT job_id, COUNT(*) AS runs,
            MAX(CASE WHEN status = 'done' THEN 1 ELSE 0 END) AS hasDone
       FROM ai_runs WHERE job_id IN (${place}) GROUP BY job_id`, ids)) ai[r.job_id] = r;
  for (const j of jobs) {
    const m = map[j.id];
    const a = ai[j.id];
    j.autoApply = !!m || (Array.isArray(j.tags) && j.tags.includes('auto-apply'));
    j.aiRuns = a ? a.runs : 0;
    // via: 'ai' = the agent loop submitted it; 'auto' = the extension executor did;
    // 'auto-assisted' = an auto task ran but the human finished; 'manual' = submitted with no
    // machine involved; null = not submitted yet.
    //
    // The extension is checked FIRST and wins a tie on purpose. Its `hasSubmitted` is grounded in
    // a task state the executor only reaches after a verified submit, whereas an ai_run merely
    // being attached to the job proves the agent looked at it, not that it filed anything. Giving
    // the weaker signal precedence would let a failed agent run steal credit for an extension
    // submission, and every AI success number built on top would be inflated.
    if (m && m.hasSubmitted) j.via = 'auto';
    else if (a && SUBMITTED_PLUS.has(j.status)) j.via = 'ai';
    else if (SUBMITTED_PLUS.has(j.status)) j.via = (m && m.hasAutoTask) ? 'auto-assisted' : 'manual';
    else j.via = null;
  }
  return jobs;
}

// LEAN column set for list views: every field rowToJob emits EXCEPT the heavy blobs
// (description ~5MB across the table, plus attachments/answers/fit_data). rowToJob tolerates the
// absent columns (row.description||'' → '', safeParse(undefined,[])→[]) so the returned object shape
// is IDENTICAL — the omitted fields just come back empty. Any consumer that needs the real
// description/answers/attachments/fitData uses getJob()/`/jobs/:id` (the FAT single-item path).
// This is what turns /jobs from a 16MB payload into ~1MB. Pass { full:true } for a lossless dump
// (exportAll). See the perf audit (v11.82.0).
const JOB_LEAN_COLS = 'id, profile_id, external_id, source, status, title, company, location, job_url, '
  + 'compensation, work_mode, employment_type, notes, next_action, due_at, needs_review, '
  + 'fit_score, tags, created_at, updated_at, submitted_at';

function listJobs({ status, source, needsReview, q, limit, offset, full } = {}) {
  let sql = `SELECT ${full ? '*' : JOB_LEAN_COLS} FROM jobs WHERE 1=1`;
  const args = [];
  if (status) { sql += ' AND status = ?'; args.push(status); }
  if (source) { sql += ' AND source = ?'; args.push(source); }
  if (needsReview !== undefined) { sql += ' AND needs_review = ?'; args.push(needsReview ? 1 : 0); }
  if (q) {
    sql += ' AND (title LIKE ? OR company LIKE ? OR location LIKE ? OR notes LIKE ?)';
    const like = `%${q}%`;
    args.push(like, like, like, like);
  }
  sql += ' ORDER BY updated_at DESC';
  const lim = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Number(limit) : 0;
  if (lim) { sql += ' LIMIT ?'; args.push(lim); }
  const off = Number.isFinite(Number(offset)) && Number(offset) > 0 ? Number(offset) : 0;
  if (lim && off) { sql += ' OFFSET ?'; args.push(off); }
  return annotateAutoApply(all(sql, args).map(rowToJob));
}

function getJob(id) {
  const j = rowToJob(get('SELECT * FROM jobs WHERE id = ?', [id]));
  return j ? annotateAutoApply([j])[0] : j;
}

// Narrow scan for the ATS board-API harvester (ats-boards.js): just id + job_url for postings hosted
// on the three ATS whose company tokens we harvest. Replaces a listJobs({}) that loaded EVERY job
// (now lean, but still all rows + an annotateAutoApply GROUP BY) once/minute during active runs.
function jobUrlsForAtsHarvest() {
  return all("SELECT id, job_url FROM jobs WHERE job_url LIKE '%greenhouse.io%' OR job_url LIKE '%lever.co%' OR job_url LIKE '%ashbyhq.com%'");
}

function listEvents(jobId, limit = 200) {
  const lim = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Number(limit) : 200;
  return all('SELECT * FROM events WHERE job_id = ? ORDER BY timestamp DESC LIMIT ?', [jobId, lim])
    .map(rowToEvent);
}

function listRecentEvents(limit = 100) {
  const lim = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Number(limit) : 100;
  return all('SELECT * FROM events ORDER BY timestamp DESC LIMIT ?', [lim]).map(rowToEvent);
}

function recordEvent({ jobId, type, source, summary, data }) {
  const ev = {
    id: uid('evt'),
    job_id: jobId,
    type: String(type || 'note'),
    source: source || 'extension',
    timestamp: now(),
    summary: summary || '',
    data: data ? JSON.stringify(data) : null,
  };
  run(`INSERT INTO events (id, job_id, type, source, timestamp, summary, data)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [ev.id, ev.job_id, ev.type, ev.source, ev.timestamp, ev.summary, ev.data]);
  return rowToEvent(ev);
}

// upsertJob — pipeline + manual create. opts.manual=true bypasses dedup.
function upsertJob(input, opts = {}) {
  const incoming = {
    externalId: input.externalId || null,
    source: input.source || null,
    // WRITE BOUNDARY for the title — see isConfirmationTitle. Blanked rather than rejected so a
    // confirmation still credits the submission against the row it belongs to.
    title: isConfirmationTitle(input.title) ? '' : String(input.title || '').slice(0, 300),
    // WRITE BOUNDARY for the employer. A heading scraped off the job description is not one —
    // see isImplausibleCompany. Refusing it here means the update below falls back to
    // `prev.company` and the row keeps the employer it already had.
    company: isImplausibleCompany(input.company) ? '' : String(input.company || '').slice(0, 300),
    location: String(input.location || '').slice(0, 300),
    jobUrl: String(input.jobUrl || '').slice(0, 2000),
    description: String(input.description || '').slice(0, 16000),
    compensation: String(input.compensation || '').slice(0, 300),
    workMode: String(input.workMode || '').slice(0, 100),
    employmentType: String(input.employmentType || '').slice(0, 100),
    status: STATUS_ORDER[input.status] ? input.status : 'started',
    submittedAt: (() => { const d = input.submittedAt ? Date.parse(input.submittedAt) : NaN; return Number.isNaN(d) ? null : new Date(d).toISOString(); })(),
    attachments: Array.isArray(input.attachments) ? input.attachments : null,
    // WRITE BOUNDARY for a job's captured answers. `isPlaceholderAnswer` already guards the
    // learned-answer stores, but nothing guarded the job's own answers blob — so "Select an
    // option" was recorded as the submitted answer on 5 live jobs (ALTEN, Aptino ×4, NLB ×2,
    // BuzzClan ×2, Astra-North). A placeholder means the dropdown was NEVER SET: recording it
    // claims an answer that was not given, and it later reads back as though the field was
    // handled. Strip them here so no client version — including builds already deployed — can
    // persist one.
    answers: stripPlaceholderAnswers(input.answers),
    notes: input.notes !== undefined ? String(input.notes || '') : undefined,
    nextAction: input.nextAction !== undefined ? String(input.nextAction || '') : undefined,
    dueAt: input.dueAt !== undefined ? (input.dueAt || null) : undefined,
    needsReview: !!input.needsReview,
    tags: Array.isArray(input.tags) ? input.tags : undefined,
  };

  const existing = opts.manual ? null : findExisting(incoming);
  const ts = now();

  // A JOB WITH NO TITLE IS NOT A JOB — never CREATE one.
  // Updating a known row with an empty title is fine and deliberate (the title falls back to the
  // row's own below), and it is how the post-submit confirmation page credits a submission without
  // renaming the job. But a capture that matches NOTHING and carries no title has no identity at
  // all: minting a row for it puts an untitled ghost in the application history. Refused with a
  // well-formed result so every caller's `action`/`statusChanged` branches simply do not fire.
  if (!existing && !incoming.title) {
    log.warn(`upsertJob: refusing to create an untitled job (${incoming.jobUrl || 'no url'})`);
    return { job: null, action: 'rejected', previousStatus: null, statusChanged: false };
  }

  if (!existing) {
    const id = uid('job');
    run(`INSERT INTO jobs (
      id, external_id, source, status, title, company, location, job_url,
      job_url_norm, norm_key, description, compensation, work_mode, employment_type,
      attachments, answers, notes, next_action, due_at, needs_review, tags,
      created_at, updated_at, submitted_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id, incoming.externalId, incoming.source, incoming.status,
      incoming.title, incoming.company, incoming.location, incoming.jobUrl,
      normJobUrl(incoming.jobUrl) || null,
      (incoming.title && incoming.company) ? normKey(incoming.title) + '|' + normKey(incoming.company) : null,
      incoming.description, incoming.compensation, incoming.workMode, incoming.employmentType,
      incoming.attachments ? JSON.stringify(incoming.attachments) : null,
      incoming.answers ? JSON.stringify(incoming.answers) : null,
      incoming.notes ?? '', incoming.nextAction ?? '', incoming.dueAt ?? null,
      incoming.needsReview ? 1 : 0,
      incoming.tags ? JSON.stringify(incoming.tags) : null,
      ts, ts,
      incoming.status === 'submitted' ? (incoming.submittedAt || ts) : null,   // historical date for imports
    ]);
    if (!opts.skipHarvest) harvestAnswersToProfile(incoming.answers, { jobId: id, source: incoming.source, status: incoming.status });
    // P3: a job created already-submitted (e.g. a manual apply captured at submit) distills
    // into recipes. Lazy-require avoids a circular load (distiller requires db); best-effort.
    if (incoming.status === 'submitted') { try { require('./distiller').distillJob(id, resolveProfileId(incoming.source)); } catch {} }
    // WHOSE APPLICATION IS THIS. Set on creation only: an existing row keeps the person who made
    // it, so a later touch by the other applicant cannot silently reassign their history. A caller
    // that says nothing leaves it NULL, which the duplicate check reads as the default profile,
    // preserving today's behaviour for Pierre exactly.
    const owner = opts.profileId || input.profileId || null;
    if (owner) { try { run('UPDATE jobs SET profile_id = ? WHERE id = ?', [owner, id]); } catch { /* pre-v23 db */ } }
    return { job: getJob(id), action: 'created', previousStatus: null, statusChanged: true };
  }

  const prev = rowToJob(existing);
  let action = 'updated';
  let nextStatus = elevatedStatus(prev.status, incoming.status);

  // Re-application: a fresh pipeline capture against a terminal job re-opens it.
  if (TERMINAL.has(prev.status) && !opts.manual && input._source === 'extension'
      && (STATUS_ORDER[incoming.status] || 0) <= STATUS_ORDER.submitted) {
    nextStatus = incoming.status;
    action = 'reopened';
  }

  const title = incoming.title || prev.title;
  const company = incoming.company || prev.company;
  const jobUrl = incoming.jobUrl || prev.jobUrl;

  run(`UPDATE jobs SET
    title=?, company=?, location=?, job_url=?, job_url_norm=?, norm_key=?,
    description=?, compensation=?, work_mode=?, employment_type=?,
    external_id=?, source=?, status=?, attachments=?, answers=?,
    notes=?, next_action=?, due_at=?, needs_review=?, tags=?,
    updated_at=?, submitted_at=?
    WHERE id=?`,
  [
    title, company,
    incoming.location || prev.location,
    jobUrl,
    normJobUrl(jobUrl) || null,
    (title && company) ? normKey(title) + '|' + normKey(company) : null,
    incoming.description || prev.description,
    incoming.compensation || prev.compensation,
    incoming.workMode || prev.workMode,
    incoming.employmentType || prev.employmentType,
    incoming.externalId || prev.externalId,
    incoming.source || prev.source,
    nextStatus,
    incoming.attachments
      ? JSON.stringify(mergeAttachments(prev.attachments, incoming.attachments))
      : (prev.attachments?.length ? JSON.stringify(prev.attachments) : null),
    incoming.answers
      ? JSON.stringify({ ...prev.answers, ...incoming.answers })
      : (Object.keys(prev.answers || {}).length ? JSON.stringify(prev.answers) : null),
    incoming.notes !== undefined ? incoming.notes : prev.notes,
    incoming.nextAction !== undefined ? incoming.nextAction : prev.nextAction,
    incoming.dueAt !== undefined ? incoming.dueAt : prev.dueAt,
    incoming.needsReview ? 1 : (prev.needsReview ? 1 : 0),
    incoming.tags ? JSON.stringify([...new Set([...(prev.tags || []), ...incoming.tags])])
                  : (prev.tags?.length ? JSON.stringify(prev.tags) : null),
    ts,
    prev.submittedAt || (crossedSubmitted(prev.status, nextStatus) ? (incoming.submittedAt || ts) : null),
    existing.id,
  ]);

  if (!opts.skipHarvest) harvestAnswersToProfile(incoming.answers, { jobId: existing.id, source: incoming.source || prev.source, status: incoming.status || prev.status });

  const after = getJob(existing.id);
  // P3: a job that just crossed into 'submitted' distills its answers into recipes. Lazy
  // require (distiller requires db) avoids a circular load; best-effort, never fatal.
  if (crossedSubmitted(prev.status, nextStatus)) {
    try { require('./distiller').distillJob(existing.id, resolveProfileId(incoming.source || prev.source)); } catch {}
  }
  return {
    job: after,
    action,
    previousStatus: prev.status,
    statusChanged: prev.status !== after.status,
  };
}

// patchJob — manual edits. null clears; undefined keeps.
// Wrapped in a (reentrant) transaction so the read-modify-read cycle is atomic
// against concurrent writers (dashboard + extension + gmail can all PATCH).
function patchJob(id, patch) {
  return transaction(() => patchJobInner(id, patch));
}
function patchJobInner(id, patch) {
  const cur = getJob(id);
  if (!cur) return null;
  const ts = now();
  const pick = (key, curVal) => {
    if (!(key in patch)) return curVal;
    return patch[key] === null ? '' : patch[key];
  };
  const title = pick('title', cur.title);
  const company = pick('company', cur.company);
  const jobUrl = pick('jobUrl', cur.jobUrl);
  const status = STATUS_ORDER[patch.status] ? patch.status : cur.status;
  const fitData = ('fitData' in patch) ? patch.fitData : cur.fitData;
  const tags = ('tags' in patch) ? patch.tags : cur.tags;

  run(`UPDATE jobs SET
    title=?, company=?, location=?, job_url=?, job_url_norm=?, norm_key=?,
    description=?, compensation=?, work_mode=?, employment_type=?, source=?,
    status=?, notes=?, next_action=?, due_at=?, needs_review=?,
    fit_score=?, fit_data=?, tags=?, submitted_at=?, updated_at=?
    WHERE id=?`,
  [
    title, company,
    pick('location', cur.location),
    jobUrl,
    normJobUrl(jobUrl) || null,
    (title && company) ? normKey(title) + '|' + normKey(company) : null,
    pick('description', cur.description),
    pick('compensation', cur.compensation),
    pick('workMode', cur.workMode),
    pick('employmentType', cur.employmentType),
    pick('source', cur.source),
    status,
    pick('notes', cur.notes),
    pick('nextAction', cur.nextAction),
    ('dueAt' in patch) ? (patch.dueAt || null) : cur.dueAt,
    ('needsReview' in patch) ? (patch.needsReview ? 1 : 0) : (cur.needsReview ? 1 : 0),
    ('fitScore' in patch) ? patch.fitScore : cur.fitScore,
    fitData ? JSON.stringify(fitData) : null,
    (Array.isArray(tags) && tags.length) ? JSON.stringify(tags) : null,
    (patch.status && crossedSubmitted(cur.status, patch.status) && !cur.submittedAt) ? ts : cur.submittedAt,
    ts,
    id,
  ]);
  return { job: getJob(id), previousStatus: cur.status, statusChanged: cur.status !== status };
}

// GHOSTING sweep: a job that was SUBMITTED but got NO response after `days` is ghosted — a real
// pipeline outcome the user wants surfaced. Only still-'submitted' jobs are swept: any reply would
// have elevated them (contacted/interview/offer) or a rejection email would have set 'rejected', so
// remaining 'submitted' past the threshold means silence. submitted_at (fallback updated_at) older
// than the cutoff → terminal 'ghosted'. Idempotent + forward (never touches a job that already moved).
function sweepGhosted({ days = 28 } = {}) {
  const n = Math.max(7, Number(days) || 28);
  const cutoff = new Date(Date.now() - n * 86400000).toISOString();
  const rows = all(`SELECT id FROM jobs WHERE status = 'submitted' AND COALESCE(submitted_at, updated_at) < ?`, [cutoff]);
  let swept = 0;
  for (const r of rows) {
    const res = patchJob(r.id, { status: 'ghosted' });
    if (res?.statusChanged) {
      recordEvent({ jobId: r.id, type: 'status_changed', source: 'ghost-sweep', summary: `submitted → ghosted (no response in ${n}d)`, data: { from: 'submitted', to: 'ghosted', days: n } });
      swept++;
    }
  }
  return { swept, scanned: rows.length };
}

function deleteJob(id) {
  const r = run('DELETE FROM jobs WHERE id = ?', [id]);
  return (r?.changes ?? 0) > 0;
}

function stats() {
  const rows = all('SELECT status, COUNT(*) AS n FROM jobs GROUP BY status');
  const byStatus = {};
  for (const r of rows) byStatus[r.status] = r.n;
  const total = Object.values(byStatus).reduce((a, b) => a + b, 0);
  const weekAgo = new Date(Date.now() - 7 * 86400 * 1000).toISOString();
  const thisWeek = get('SELECT COUNT(*) AS n FROM jobs WHERE created_at >= ?', [weekAgo]).n;
  const needsReview = get('SELECT COUNT(*) AS n FROM jobs WHERE needs_review = 1').n;
  const bySource = {};
  for (const r of all('SELECT source, COUNT(*) AS n FROM jobs GROUP BY source')) {
    bySource[r.source || 'unknown'] = r.n;
  }
  // Manual vs auto-apply split — CONSISTENT with annotateAutoApply's per-job `via` tagging (the
  // "via" badges on the applications list). A job is BY HAND **only when no mode='auto' task ever ran
  // for it**. The old "submittedTotal − done-tasks" was wrong: it dumped every auto-apply that ended
  // awaiting_review / skipped / failed — plus Gmail-confirmed captures the bot had tracked — into
  // "manual", inflating it to ~49%. Now: manual = no auto task at all; auto = the rest (bot-involved),
  // further broken into bot-SUBMITTED (a done/awaiting_review task) vs CAPTURED (bot tracked it but it
  // reached submitted via Gmail/sync). auto + manual === submittedTotal so the dashboard math is clean.
  const sp = [...SUBMITTED_PLUS];
  const ph = sp.map(() => '?').join(',');
  const submittedTotal = sp.reduce((s, st) => s + (byStatus[st] || 0), 0);
  const submittedManual = get(
    `SELECT COUNT(*) AS n FROM jobs j WHERE j.status IN (${ph})
       AND NOT EXISTS (SELECT 1 FROM auto_apply_tasks t WHERE t.job_id = j.id AND t.mode = 'auto')`, sp).n;
  const submittedAuto = Math.max(0, submittedTotal - submittedManual);
  const submittedAutoSubmitted = get(
    `SELECT COUNT(*) AS n FROM jobs j WHERE j.status IN (${ph})
       AND EXISTS (SELECT 1 FROM auto_apply_tasks t WHERE t.job_id = j.id AND t.state IN ('done','awaiting_review'))`, sp).n;
  const submittedAutoAssisted = Math.max(0, submittedAuto - submittedAutoSubmitted);
  const dayAgo = new Date(Date.now() - 86400 * 1000).toISOString();
  const submittedToday = get("SELECT COUNT(*) AS n FROM auto_apply_tasks WHERE state = 'done' AND updated_at >= ?", [dayAgo]).n;
  // Pipeline funnel + response signal for the dashboard.
  const reached = (sts) => sts.reduce((s, st) => s + (byStatus[st] || 0), 0);
  const responded = reached(['contacted', 'interview_1', 'interview_2', 'interview_final', 'offer', 'hired']);
  const interviews = reached(['interview_1', 'interview_2', 'interview_final', 'offer', 'hired']);
  const offers = reached(['offer', 'hired']);
  const responseRate = submittedTotal ? Math.round(100 * responded / submittedTotal) : null;
  return {
    total, thisWeek, needsReview, byStatus, bySource,
    submittedTotal, submittedAuto, submittedManual, submittedToday,
    submittedAutoSubmitted, submittedAutoAssisted,
    funnel: { submitted: submittedTotal, responded, interviews, offers, responseRate },
  };
}

// Per-day submission activity for the dashboard sparkline — auto (completed auto-apply
// tasks) vs manual (jobs that reached submitted+ without one). Last `days` days, oldest→newest.
function activityTrend({ days = 14 } = {}) {
  const n = Math.max(1, Math.min(60, Number(days) || 14));
  const out = [];
  const idx = {};
  for (let i = n - 1; i >= 0; i--) {
    const d = new Date(Date.now() - i * 86400 * 1000).toISOString().slice(0, 10);
    const row = { date: d, auto: 0, manual: 0 };
    idx[d] = row; out.push(row);
  }
  const since = out[0].date;
  for (const r of all("SELECT substr(updated_at,1,10) AS d, COUNT(*) AS n FROM auto_apply_tasks WHERE state='done' AND substr(updated_at,1,10) >= ? GROUP BY d", [since])) {
    if (idx[r.d]) idx[r.d].auto = r.n;
  }
  // Manual = a job's status became submitted via a NON-auto-apply event (passive capture,
  // manual change, sync), counted on the event day.
  for (const r of all(
    `SELECT substr(e.timestamp,1,10) AS d, COUNT(DISTINCT e.job_id) AS n
       FROM events e
      WHERE e.type='status_changed' AND e.source NOT IN ('auto-apply','system')
        AND substr(e.timestamp,1,10) >= ?
        AND NOT EXISTS (SELECT 1 FROM auto_apply_tasks t WHERE t.job_id=e.job_id AND t.state IN ('done','awaiting_review'))
      GROUP BY d`, [since])) {
    if (idx[r.d]) idx[r.d].manual = r.n;
  }
  return out;
}

// ============================================================
// QA (learned answers)
// ============================================================
// Filler tokens dropped before keying — English first, then common French so a
// bilingual user's EN/FR variants of the same question collapse to one key.
const QA_FILLERS = new Set((
  'please kindly select choose enter provide specify the a an your you do did does ' +
  'are is have has had will would can could how many much what which with in for of to at on ' +
  // French
  'veuillez selectionnez choisissez entrez indiquez precisez votre vos le la les un une des du de ' +
  'est sont avez quel quelle quels quelles combien dans pour sur au aux et ou si vous tu ton ta tes ' +
  // French elided articles (d', l', j', qu', n', c', s', t', m') leave a bare letter after folding
  'd l j c s t m n qu etes etre suis es a ont'
).split(' '));

// Bilingual canonicalization: rewrite a French (accent-folded) token onto its
// shared English token so "Parlez-vous français" and "Do you speak French" key
// alike. English tokens map to themselves (identity), so existing keys are
// unchanged — only French is rewritten.
const QA_CANON = {
  francais: 'french', anglais: 'english', espagnol: 'spanish', allemand: 'german',
  annee: 'years', annees: 'years', ans: 'years', an: 'years',
  experiences: 'experience',
  courriel: 'email', mail: 'email', adresse: 'address',
  prenom: 'firstname', telephone: 'phone', tel: 'phone', portable: 'phone',
  ville: 'city', pays: 'country', langue: 'language', langues: 'language',
  numero: 'number', mois: 'months', semaine: 'weeks', semaines: 'weeks',
  niveau: 'level', nom: 'name', noms: 'name',
  parlez: 'speak', parler: 'speak', parle: 'speak', parlons: 'speak',
  salaire: 'salary', remuneration: 'salary', poste: 'position',
  diplome: 'degree', formation: 'education',
  competence: 'skill', competences: 'skill',
  autorisation: 'authorization', autorise: 'authorized',
  travail: 'work', travailler: 'work', travaille: 'work', emploi: 'work',
  disponibilite: 'availability', disponible: 'available', preavis: 'notice',
};
function normalizeQuestion(q) {
  const folded = String(q || '').toLowerCase()
    .normalize('NFD').replace(/[̀-ͯ]/g, '');
  // Bag-of-words key: canonicalize, drop fillers, dedup, and SORT so word order
  // ("email address" vs "address email" / EN vs FR) doesn't fork the key.
  const toks = new Set();
  for (let t of folded.split(/[^a-z0-9]+/)) {
    if (!t) continue;
    t = QA_CANON[t] || t;
    if (QA_FILLERS.has(t)) continue;
    toks.add(t);
  }
  return [...toks].sort().join(' ').slice(0, 120);
}

// Heuristic language tag for a label/answer — advisory only (drives the UI
// badge), never a hard part of the key (the key is already EN/FR-collapsed).
const FR_HINT_RX = /\b(vous|votre|vos|français|francais|combien|années|prénom|courriel|veuillez|quel|quelle|salaire|expérience|téléphone|adresse|disponibilité|formation|compétences?)\b/i;
function guessLocale(text) { return FR_HINT_RX.test(String(text || '')) ? 'fr' : 'en'; }

// A dropdown/radio PLACEHOLDER ("Select an option", "Choose…", "--", FR "Sélectionner…") is NOT an
// answer. The harvester sometimes captured an UNSELECTED control's placeholder as the "answer",
// poisoning memory: the bot then re-"answers" with that garbage, the control never actually gets set,
// and the form parks (the live "AI rescue" parks on work-auth / language / proficiency / relocate).
// Reject these on WRITE and skip them on READ; migrateMemoryPlaceholders() purges existing ones.
const PLACEHOLDER_ANSWER_RX = /^(?:(?:select|choose|s[ée]lectionne[rz]|choisir)(?:\s+(?:an?\s+|une?\s+|votre\s+|your\s+)?(?:option|answer|value|one|choice|response|r[ée]ponse|valeur))?\.{0,4}|please\s+(?:select|choose)\b.*|pick\s+(?:an?\s+)?(?:option|one)|--+|—+|\.{2,}|click\s+to\s+select|none\s+selected|veuillez\s+(?:s[ée]lectionner|choisir)\b.*)$/i;
function isPlaceholderAnswer(v) {
  const s = String(v == null ? '' : v).trim();
  return !s || PLACEHOLDER_ANSWER_RX.test(s);
}

// ── A BARE URL IS ALMOST NEVER THE ANSWER TO A SCREENING QUESTION ────────────────────────────
// Live 2026-08-24, four rows in profile_fields carried the value
// `https://birdseyeaccount.bamboohr.com/careers/280` — ONE BambooHR posting's "link to this job"
// field, mis-attributed onto three unrelated questions:
//     • "…by selecting I agree… processed in accordance with reddit's candidate privacy policy"
//     • "before seeing this job posting, how familiar were you with faire as a company"
//     • "how did you find this job posting url"
// Recall matches profile_fields on an EXACT key, so reddit's consent question could never
// self-heal: every future reddit application would answer a consent checkbox with a careers URL.
//
// Two classes are rejected here, at the write boundary, so no client version — including builds
// already deployed to the laptop — can persist one:
//   1. a bare URL answering a question that does not ask for a URL at all;
//   2. a bare URL answering a question that asks for THIS POSTING's own link ("link to this job",
//      "how did you find this job posting url"). Those are answerable only per-job, so a stored
//      value is guaranteed to be another job's URL — which is exactly how the BambooHR link
//      escaped its posting in the first place.
// Genuinely reusable URL answers — LinkedIn profile, GitHub, portfolio, personal website, "other
// links" — ask for a URL and are not self-referential, so they are untouched.
const BARE_URL_ANSWER_RX = /^(?:https?:\/\/|www\.)\S+$/i;
const URL_ASKING_Q_RX = /\b(url|urls|links?|website|websites|web\s?site|homepage|home\s?page|profile|portfolio|linkedin|github|gitlab|bitbucket|twitter|dribbble|behance|stack\s?overflow|blog|repo|repository)\b/i;
const SELF_REFERENTIAL_JOB_Q_RX = /\b(?:this|the|current)\s+(?:job|posting|position|role|opening|vacancy|req|requisition|listing|application)\b/i;
function isMisattributedUrlAnswer(question, value) {
  if (!BARE_URL_ANSWER_RX.test(String(value == null ? '' : value).trim())) return false;
  const q = String(question == null ? '' : question);
  if (!URL_ASKING_Q_RX.test(q)) return true;              // (1) the question never asked for a link
  return SELF_REFERENTIAL_JOB_Q_RX.test(q);              // (2) asks for THIS posting's own link
}

// ── A SITE-INTERNAL IDENTIFIER IS NOT AN ANSWER ──────────────────────────────────────────────
// LinkedIn's Easy Apply options are scraped WITH their form-element URN attached, so a parked
// task's option list reads, verbatim:
//     "no no urn:li:fsd_formelement:urn:li:jobs_applyformcommon_easyapplyformelement:(4440016720,34185170082,multiplechoice)"
// The AI-answer pass is told to reply with one of the given options, so it did — measured
// 2026-08-24 on the first run of "JAT AI Answers" that ever got past its HTTP 500. Its JUDGEMENT
// was right ("no" — 2 years' experience, no Salesforce); the VALUE was a job-specific identifier
// carrying posting id 4440016720.
//
// Storing it would have been permanent: recall is keyed on the question, so every future
// Salesforce screening question would be answered with one dead posting's internal id, matching no
// option on any form. The live store had ZERO of these when this guard was written — this job was
// about to write the first. Refused at both halves of memory, like the URL guard above.
const OPAQUE_TOKEN_ANSWER_RX = /\burn:[a-z0-9][\w.-]*:/i;
function isOpaqueTokenAnswer(value) {
  return OPAQUE_TOKEN_ANSWER_RX.test(String(value == null ? '' : value));
}

// Sweep both halves of learned memory for rows the write boundary would now refuse. Idempotent —
// once deleted a row cannot match again. Returns the counts so the migration + tests can assert.
function purgeMisattributedUrlAnswers() {
  let pf = 0, qa = 0;
  for (const r of all('SELECT id, label, value FROM profile_fields')) {
    if (isMisattributedUrlAnswer(r.label, r.value)) { run('DELETE FROM profile_fields WHERE id = ?', [r.id]); pf++; }
  }
  for (const r of all('SELECT id, question, answer FROM qa')) {
    if (isMisattributedUrlAnswer(r.question, r.answer)) { run('DELETE FROM qa WHERE id = ?', [r.id]); qa++; }
  }
  if (pf || qa) log.info(`purged URL-poisoned learned answers: ${pf} profile_field(s), ${qa} qa row(s)`);
  return { profileFields: pf, qa };
}

// Drop every placeholder-valued entry from a job's captured answers. Returns null when nothing
// real is left, so a job whose only "answers" were unset dropdowns is honestly recorded as
// having none. Array values are filtered member-wise (multi-selects).
function stripPlaceholderAnswers(answers) {
  if (!answers || typeof answers !== 'object') return null;
  const out = {};
  for (const [k, v] of Object.entries(answers)) {
    if (Array.isArray(v)) {
      const kept = v.filter((x) => !isPlaceholderAnswer(x));
      if (kept.length) out[k] = kept;
      continue;
    }
    if (isPlaceholderAnswer(v)) continue;
    out[k] = v;
  }
  return Object.keys(out).length ? out : null;
}

// Would this string pollute the store if kept as a QUESTION? Measured on the live DB:
// 231 of 2,641 qa rows (9%) are keyed by junk rather than a question — React element ids
// ("rn", "r1s", "r20"), bare field names ("name", "email", "city") and option/UI text
// ("yes", "oui", "easy apply"). They are written when a control has no resolvable label and
// the client falls back to input.name / the element id.
// These are not merely useless: qaLookup is FUZZY, so such a key can match a REAL screening
// question later and answer it with the wrong value. Observed live:
//     "oui"  -> "84301"      (a postal code as the answer to a French yes/no)
//     "name" -> "Plex Hub"
// The extension guards its own write path; this is the server-side backstop so ANY client —
// or an older extension build — cannot reintroduce them. Conservative on purpose: a genuine
// screening question is multi-word and descriptive, so this cannot reject one.
const QA_UI_NOISE_RX = /^(easy apply|apply|apply now|submit|submit application|next|continue|save|back|review|done|yes|no|oui|non|true|false|select|choose|search|name|email|phone|city|country|resume|cv)$/i;
function isJunkQuestionKey(q) {
  const t = String(q == null ? '' : q).replace(/\s+/g, ' ').trim();
  if (t.length < 8) return true;                    // too short to be a real question
  if (!/\s/.test(t)) return true;                   // single token → a field name or an id
  if (QA_UI_NOISE_RX.test(t)) return true;          // button / option / field-name noise
  if (/^r[0-9a-z]{1,4}$/i.test(t)) return true;     // React-generated element id
  if (/^[«»]/.test(t)) return true;                 // React id rendered with guillemets («rj»)
  if (/^q_[0-9a-f]{8,}$/i.test(t)) return true;     // smartapply field id
  if (/^[0-9a-f]{8}-[0-9a-f-]{12,}$/i.test(t)) return true;   // uuid
  return false;
}

function qaRecord({ profileId, question, answer, source, fieldType, lineageSource }) {
  if (isSensitiveKey(question)) return null;   // write-boundary safety rail (see profileFieldUpsert)
  const qn = normalizeQuestion(question);
  if (!qn || answer == null || answer === '') return null;
  if (isPlaceholderAnswer(answer)) return null;   // never store a dropdown placeholder as an answer
  if (isMisattributedUrlAnswer(question, answer)) return null;   // the OTHER half of the memory pair — see profileFieldUpsert
  if (isOpaqueTokenAnswer(answer)) return null;                  // …and the same for a scraped widget URN
  // Never AUTO-LEARN an id / field-name / option word AS the question. Scoped to machine-
  // captured writes on purpose: a user-entered profile field is high-trust and mirrors here
  // with lineageSource 'user', and the user is allowed a terse label. The junk comes from the
  // capture path falling back to input.name / the element id when a control has no label.
  if (lineageSource !== 'user' && isJunkQuestionKey(question)) return null;
  if (!profileId) { log.warn('qaRecord: missing profileId — answer not saved'); return null; }
  const cur = get('SELECT * FROM qa WHERE profile_id = ? AND question_norm = ?', [profileId, qn]);
  const ts = now();
  // answer_lineage (P1): a capped JSON trail of HOW each answer was obtained
  // ({source,matched_label,field_type,ts}) — the Observer stamps 'manual' for answers
  // the user entered by hand; this powers P3/P6 credit assignment (boost answers that
  // led to interviews) without changing the stored answer itself.
  const lineEntry = { source: lineageSource || source || 'capture', matched_label: String(question).slice(0, 120), field_type: fieldType || null, ts };
  const lineage = cur ? safeParse(cur.answer_lineage, []) : [];
  lineage.push(lineEntry);
  const lineageJson = JSON.stringify(lineage.slice(-10));
  if (cur) {
    const sources = new Set(safeParse(cur.sources, []));
    if (source) sources.add(source);
    run('UPDATE qa SET answer = ?, seen_count = seen_count + 1, sources = ?, answer_lineage = ?, updated_at = ? WHERE id = ?',
        [String(answer).slice(0, 2000), JSON.stringify([...sources]), lineageJson, ts, cur.id]);
    return get('SELECT * FROM qa WHERE id = ?', [cur.id]);
  }
  const row = {
    id: uid('qa'), qn, question: String(question).slice(0, 500),
    answer: String(answer).slice(0, 2000),
    sources: JSON.stringify(source ? [source] : []), ts,
  };
  run(`INSERT INTO qa (id, profile_id, question_norm, question, answer, seen_count, sources, answer_lineage, updated_at)
       VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)`,
      [row.id, profileId, row.qn, row.question, row.answer, row.sources, lineageJson, row.ts]);
  return get('SELECT * FROM qa WHERE id = ?', [row.id]);
}

// Optional `cache` (from makeMemoryCache) turns the per-question DB round-trip into an in-memory
// lookup — critical for queueParkedQuestions/queueNeedsYou which call this once PER pending question
// across dozens of tasks, and every unanswered question falls to the fuzzy scan below (which
// otherwise re-reads all of a profile's qa rows from the DB each time).
// RECALL GATE (see ai/answer-shape.js for the live evidence). Two questions that differ only
// in the company name score 0.83 under the bag-of-words overlap below, so Geotab's and
// Robinhood's screening answers were served on a 1Password application. And an answer whose
// SHAPE does not fit the question ("Toronto, ON" for a yes/no compliance disclosure) is wrong
// even when the words line up. Both checks apply to the EXACT match too: memory already holds
// rows poisoned by the profile-string bug, and gating on read repairs them without touching
// the live store. `opts.options` — when the caller knows the field's own option list — lets a
// verbatim option through regardless of shape.
// The questions where a wrong answer is not a wrong answer, it is a false statement of fact about
// the candidate. Work authorisation, sponsorship, citizenship, clearance. Answer one of these wrong
// and an offer can be withdrawn after it is signed.
// THE TRAILING \b USED TO KILL EVERY PREFIX BRANCH. `\b(work authoriz|...)\b` cannot match
// "work authorization": the closing boundary needs a non-word character after "authoriz", and the
// next character is "a". So `work authoriz` and `legally authoriz` were DEAD, and
// isHighStakesQuestion('Do you have work authorization in the US?') returned false — meaning the
// autofill bundle would have shipped a SCRAPED answer to it onto a real form. Found 2026-09-05
// from a live laptop park: "Will you require our assistance with work authorization now or in the
// future?". "Are you legally authorized to work in Canada?" only ever passed because a DIFFERENT
// branch, `authorized to work`, happened to match it, which is how a dead branch stays hidden.
//
// Same family as the three regexes written with a literal backspace instead of \\b: the pattern did
// not error, it silently matched nothing. Each stem now carries its own \\w* so prefixes complete,
// and both spellings (authoriz/authoris) are accepted.
const HIGH_STAKES_RECALL = /\b(?:work \s*authori[sz]\w*|authori[sz]\w*\s+to\s+work|legally\s+(?:authori[sz]\w*|eligible|entitled)|right\s+to\s+work|eligible\s+to\s+work|sponsor\w*|visa\w*|h-?1b|work\s+permit\w*|citizen\w*|permanent\s+resident\w*|green\s+card|security\s+clearance|lived\s+(?:in|outside)|resided\s+(?:in|outside)|residency\w*|citoyennet\w*|l[\u00e9e]galement\s+autoris\w*|autoris\w*\s+(?:\w+\s+)?[\u00e0a]\s+travailler|parrainage|permis\s+de\s+travail|r[\u00e9e]sidence\s+permanente|habilitation\s+de\s+s[\u00e9e]curit)/i;

// Did a person actually give this answer, or was it scraped off a form?
function answeredByAHuman(row) {
  const raw = row && (row.answer_lineage || row.answerLineage);
  if (!raw) return false;
  let v;
  try { v = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch { return false; }
  // Lineage is an append-only LIST of where this answer came from. Only the newest entry produced
  // the answer sitting in the row today, so a human answer that a later scrape overwrote must not
  // keep vouching for the value that replaced it.
  const entries = Array.isArray(v) ? v : [v];
  const latest = entries[entries.length - 1];
  return String(latest && latest.source) === 'user';
}

// Exported so the autofill bundle can apply the same rule. The bundle is the OTHER way an answer
// reaches a real form: it ships harvested fields to the extension, which matches them locally, with
// no recall path involved at all.
// SELF-IDENTIFICATION IS HIGH STAKES TOO, AND IT WAS NOT IN THE GATE.
//
// Found in the live bank 2026-09-05. The rail above refuses to serve a HARVESTED answer to a
// work-authorisation question, because a value scraped off some other form is not Pierre saying
// something about himself. Exactly the same argument applies to a protected characteristic, and
// none of them were covered:
//
//     "Do you identify as an Indigenous person in Canada?"     answer "1"     lineage: indeed
//     "do you identify as a member of the 2slgbtqia community" answer "0"     seen 26 times
//     "preferred pronouns"                                     answer "He/Him" lineage: indeed
//
// None of those came from Pierre. The lineage on each names a job board, not 'user'.
//
// MEASURED, because the first reading of this was wrong and worth recording. Only the PRONOUN rows
// were actually being served: answer-shape.recallAllowed passes "He/Him" for a text question and
// refuses a bare "1" or "0" for a yes/no one, so the Indigenous and 2SLGBTQIA rows were stopped by
// the shape gate rather than by any policy. That is luck, not design. Had either form stored "Yes"
// instead of a radio's raw value, it would have been served. `seen_count` counts times RECORDED on
// the write path, not times served, so 26 means the question kept being re-captured across four
// sites, not that the answer went onto 26 forms.
//
// The gap this closes is the policy one: a protected characteristic should not depend on a shape
// check happening to reject the value that was stored.
//
// A HUMAN-TYPED self-ID answer is still served, deliberately. If Pierre types his pronouns into
// the block queue, that is him choosing to disclose, and this rail is not the place to overrule
// him. Only harvested ones are refused. The AI path refuses to fill these at all, separately, via
// SELF_ID_RX in ai/guardrails.js; this gate covers the other two ways an answer reaches a form,
// recall and the autofill bundle that server.js ships to the extension.
//
// pronouns? is bounded on purpose: "how do we pronounce your name?" is a real question on four
// live postings, it is a fact about him, and it must stay answerable.
const SELF_ID_RECALL = /\b(?:gender\b|gender identity|transgender\b|sexual orientation|lgbtq|2slgbtq|race\b|racial\b|ethnicit\w*|ethnic origin|hispanic|latino|veteran\b|reservist\b|military status|disabilit\w*|disabled\b|visible minorit\w*|employment equity|aboriginal\b|indigenous\b|first nations|m[\u00e9e]tis\b|inuit\b|self[- ]?identif\w*|diversity survey|demographic\w*|pronouns?\b|pronoms?\b|origine ethnique|minorit[\u00e9e] visible|identit[\u00e9e] de genre|orientation sexuelle|autochtone\w*|identification volontaire|genre\b)/i;

function isHighStakesQuestion(q) {
  const s = String(q || '');
  return HIGH_STAKES_RECALL.test(s) || SELF_ID_RECALL.test(s);
}

function recallOk(asked, row, opts) {
  try {
    // A HARVESTED WORK-AUTHORISATION ANSWER IS NEVER SERVED.
    //
    // Found on 2026-09-04 in the live bank: "are you legally authorized to work in the united
    // states" answered "Yes", and "yes i have us work authorization as a us citizen or us permanent
    // resident green card holder" answered "Yes". Pierre is a Canadian citizen who needs
    // sponsorship for a US role. Those answers were captured off forms, not typed by him, and the
    // shape gate waved them through because "Yes" is a perfectly good shape for a yes/no question.
    // Meanwhile the TRUE Canadian answer was being refused. Exactly backwards.
    //
    // His own typed answer to one of these is trustworthy and is still recalled. Anything else
    // escalates once, and resolving that block records the answer with 'user' lineage, so the
    // question is asked at most one more time.
    if (isHighStakesQuestion(asked) && !answeredByAHuman(row)) {
      log.info(`recall: refusing a harvested answer to a work-authorisation or self-ID question — "${String(asked).slice(0, 70)}"`);
      return false;
    }
    // A START DATE IN THE PAST IS ALWAYS WRONG. Thirteen live rows held one, every one servable,
    // because the shape gate asks whether a date answers a date question and it does. See
    // answer-shape.staleStartDate; it is deliberately narrow, so a birth date and a graduation date
    // are untouched. Since 3 Dec 2026 a stored start DATE is served rolled (today + notice, see
    // answer-shape.rollStartDate), so it is judged as it will be served.
    if (answerShape.staleStartDate(asked, answerShape.rollStartDate(asked, row.answer != null ? row.answer : row.value, new Date(), noticeDays()))) {
      log.info(`recall: refusing a start date that has already passed — "${String(asked).slice(0, 60)}"`);
      return false;
    }
    return answerShape.recallAllowed(asked, row.question || row.label || '', row.answer != null ? row.answer : row.value, opts && opts.options);
  } catch { return true; }   // a guard must never take down the lookup
}

// Notice period in days for rolling start dates: settings.autoApply.noticeDays, else 14.
function noticeDays() {
  try { const n = Number(getSettings().autoApply.noticeDays); if (n > 0 && n <= 120) return n; } catch { /* unset */ }
  return answerShape.DEFAULT_NOTICE_DAYS;
}
// A stored start DATE is served as today + notice (answer-shape.rollStartDate), at both recall paths.
function rollRow(question, row, key) {
  if (!row || row[key] == null) return row;
  const rolled = answerShape.rollStartDate(question, row[key], new Date(), noticeDays());
  return rolled === row[key] ? row : { ...row, [key]: rolled, rolledFrom: row[key] };
}
function qaLookup(profileId, question, cache, opts) {
  return rollRow(question, qaLookupRaw(profileId, question, cache, opts), 'answer');
}
function qaLookupRaw(profileId, question, cache, opts) {
  const qn = normalizeQuestion(question);
  if (!qn || !profileId) return null;
  const c = cache ? cache.qa(profileId) : null;
  const gate = !(opts && opts.ungated);
  const exact = c ? c.byNorm.get(qn) : get('SELECT * FROM qa WHERE profile_id = ? AND question_norm = ?', [profileId, qn]);
  if (exact && !isPlaceholderAnswer(exact.answer) && (!gate || recallOk(question, exact, opts))) {
    return { ...exact, match: 'exact', score: 1 };
  }
  // AN EXACT MATCH SHORT-CIRCUITS, EVEN WHEN IT IS REJECTED.
  //
  // Falling through to the fuzzy search here meant that a rejected answer to THIS question was
  // replaced by an accepted answer to a DIFFERENT one. Live repro (2026-09-04): Pierre answered
  // "How many years of experience do you have with Kubernetes?" with "None. My deploy stack is
  // Docker and GitHub Actions" — the shape gate wants a number for a "how many years" question, so
  // it dropped his answer and served "2" from an unrelated row instead. His own words, discarded,
  // and a wrong number submitted in their place.
  //
  // If we have his answer to exactly this question and cannot use it, the honest result is that we
  // do not know — which makes the agent escalate and auto-apply park, rather than guess.
  if (exact) {
    log.info(`recall: exact answer for "${String(question).slice(0, 60)}" failed the shape gate — reporting unknown rather than substituting another question's answer`);
    return null;
  }
  const want = new Set(qn.split(' ').filter(Boolean));
  if (!want.size) return null;
  let best = null;
  for (const row of (c ? c.rows : all('SELECT * FROM qa WHERE profile_id = ?', [profileId]))) {
    if (isPlaceholderAnswer(row.answer)) continue;   // a placeholder is not an answer — don't serve it
    const have = row.__tok || tokenize(row.question_norm);   // precomputed when it came from the cache
    let hit = 0;
    for (const t of want) if (have.has(t)) hit++;
    // Query-coverage scoring: a short query fully contained in a wordier
    // stored question is a match. Require ≥2 shared tokens to avoid
    // single-word coincidences, falling back to symmetric overlap.
    const coverage = hit / want.size;
    const symmetric = hit / Math.max(want.size, have.size);
    const score = (hit >= 2 && coverage >= 0.75) ? coverage : symmetric;
    if (score < 0.6) continue;
    if (gate && !recallOk(question, row, opts)) continue;
    if (!best || score > best.score) best = { ...row, match: 'fuzzy', score };
  }
  return best;
}

function qaList(profileId, limit = 500) {
  if (!profileId) return [];
  return all('SELECT * FROM qa WHERE profile_id = ? ORDER BY updated_at DESC LIMIT ?', [profileId, limit]);
}
// MERGED answer memory for the AI prompts (answerQuestion + applyRescue). The AI paths used to
// see only the `qa` table and NOT the locked `profile_fields` (the answers the user explicitly
// gave — French level, contractor rate, .NET years…), so those saved answers were never reused and
// the same question kept parking. This surfaces BOTH, profile-fields first (highest trust: locked,
// user-given), deduped by normalized question. Returns [{question, answer}].
// `opts.question` — the question currently being asked, when the caller knows it. Memory rows
// naming a DIFFERENT company are dropped from the prompt entirely. Without this the recall gate
// in qaLookup is only half the fix: the AI path does not call qaLookup at all, it is handed this
// list verbatim, and a model shown "How did you hear about Geotab? → LinkedIn" while answering a
// 1Password form will happily copy it across. Same rule, applied one layer up.
function answerMemory(profileId, limit = 16, opts = {}) {
  if (!profileId) return [];
  const asked = opts && opts.question ? String(opts.question) : '';
  const crossCompany = (q) => {
    if (!asked) return false;
    try { return answerShape.brandConflict(asked, q); } catch { return false; }
  };
  const out = [];
  for (const f of profileFieldList(profileId)) {
    const q = f.label || ''; const a = f.value || '';
    if (q && a && !isPlaceholderAnswer(a) && !crossCompany(q)) out.push({ question: q, answer: a });   // never feed a placeholder back to the AI
  }
  for (const r of qaList(profileId, 60)) {
    if (r.question && r.answer != null && r.answer !== '' && !isPlaceholderAnswer(r.answer) && !crossCompany(r.question)) out.push({ question: r.question, answer: r.answer });
  }
  const seen = new Set(); const dedup = [];
  for (const x of out) { const k = normalizeQuestion(x.question); if (k && !seen.has(k)) { seen.add(k); dedup.push(x); } }
  return dedup.slice(0, limit);
}
function qaDelete(id) { return (run('DELETE FROM qa WHERE id = ?', [id])?.changes ?? 0) > 0; }

// Correct a learned answer IN PLACE, keeping the question and its seen_count.
//
// Deliberately separate from qaRecord: that path is for MACHINE capture and applies write
// boundaries (placeholders, junk keys, misattributed URLs) designed to stop bad captures landing.
// This path is a human deliberately fixing a row the audit flagged, so those capture-time rails do
// not apply — but the placeholder rail does, because "correcting" an answer to "-- No answer --"
// would silently recreate the exact junk the audit exists to remove.
function qaSetAnswer(id, answer) {
  const a = String(answer == null ? '' : answer).trim();
  if (!a) throw new Error('an answer cannot be blank — delete the row instead');
  // Two checks on purpose: isPlaceholderAnswer guards machine capture and is narrow, while the
  // audit's isNonAnswer also knows the strings that actually turned up in the live bank
  // ("-- No answer --", "on"). Either one is enough to refuse.
  if (isPlaceholderAnswer(a) || require('./answer-audit').isNonAnswer(a)) {
    throw new Error(`"${a}" is a placeholder, not an answer — delete the row instead`);
  }
  const changed = run('UPDATE qa SET answer = ?, updated_at = ? WHERE id = ?', [a, now(), id])?.changes ?? 0;
  if (!changed) return null;
  return get('SELECT * FROM qa WHERE id = ?', [id]);
}

// ============================================================
// Profile fields — dynamic, auto-harvested, EN/FR-keyed store.
// As applications are captured, every answer fans out here keyed by a
// language-collapsed question. Newest non-empty answer wins, unless the user
// locked the row by editing it in the dashboard. Powers the Profile page and
// the reverse-autofill of new applications.
// ============================================================
function humanizeKey(slug) {
  return String(slug || '').replace(/[_\-]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function pfRow(r) {
  if (!r) return null;
  return {
    id: r.id, profileId: r.profile_id, keyNorm: r.key_norm, label: r.label, locale: r.locale,
    value: r.value || '', fieldType: r.field_type || '',
    sourceJobId: r.source_job_id || null, source: r.source || '',
    confidence: r.confidence, locked: !!r.locked, seenCount: r.seen_count,
    updatedAt: r.updated_at,
  };
}

function profileFieldUpsert({ profileId, question, value, locale, fieldType, sourceJobId, source, confidence, fromUser, lineageSource }) {
  const label = String(question || '').trim();
  // WRITE-BOUNDARY SAFETY RAIL (non-negotiable): never persist credentials/payment/EEO,
  // no matter who calls this (Observer, harvest, import, AI). Layered with the caller-side
  // filters so a single missed check can't leak a password/CVV/security-answer to memory.
  if (isSensitiveKey(label)) return null;
  const keyNorm = normalizeQuestion(label);
  const val = value == null ? '' : String(value).trim().slice(0, 2000);
  if (!keyNorm || !val) return null;
  if (isPlaceholderAnswer(val)) return null;   // never store a dropdown placeholder ("Select an option") as a learned answer
  // A URL captured against a question that never asked for one (or asks for THIS job's own link)
  // is a mis-attribution, not an answer — see isMisattributedUrlAnswer.
  if (isMisattributedUrlAnswer(label, val)) {
    log.warn(`profileFieldUpsert: refusing a bare URL as the answer to "${label.slice(0, 80)}"`);
    return null;
  }
  // A scraped widget identifier is not an answer either — see isOpaqueTokenAnswer.
  if (isOpaqueTokenAnswer(val)) {
    log.warn(`profileFieldUpsert: refusing a site-internal identifier as the answer to "${label.slice(0, 80)}"`);
    return null;
  }
  if (!profileId) { log.warn('profileFieldUpsert: missing profileId — answer not saved:', label); return null; }
  const ts = now();
  const loc = locale || guessLocale(label) || 'en';
  const cur = get('SELECT * FROM profile_fields WHERE profile_id = ? AND key_norm = ?', [profileId, keyNorm]);
  const suppressed = cur && cur.locked && !fromUser;   // user-locked row, auto harvest
  if (cur) {
    if (suppressed) {
      run('UPDATE profile_fields SET seen_count = seen_count + 1, updated_at = ? WHERE id = ?', [ts, cur.id]);
    } else {
      run(`UPDATE profile_fields SET value=?, label=?, locale=?,
           field_type=COALESCE(?, field_type), source_job_id=COALESCE(?, source_job_id),
           source=COALESCE(?, source), confidence=?, locked=?, seen_count=seen_count+1, updated_at=?
           WHERE id=?`,
          [val, label || cur.label, loc, fieldType || null, sourceJobId || null, source || null,
           confidence != null ? confidence : cur.confidence, fromUser ? 1 : cur.locked, ts, cur.id]);
    }
  } else {
    run(`INSERT INTO profile_fields
         (id, profile_id, key_norm, label, locale, value, field_type, source_job_id, source, confidence, locked, seen_count, updated_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
        [uid('pf'), profileId, keyNorm, label || keyNorm, loc, val, fieldType || null, sourceJobId || null,
         source || null, confidence != null ? confidence : 0.5, fromUser ? 1 : 0, ts, ts]);
  }
  // Keep this profile's executor free-text memory in sync, except when a locked
  // row suppressed the write.
  if (!suppressed) { try { qaRecord({ profileId, question: label, answer: val, source, fieldType, lineageSource: lineageSource || (fromUser ? 'user' : 'manual') }); } catch {} }
  return pfRow(get('SELECT * FROM profile_fields WHERE profile_id = ? AND key_norm = ?', [profileId, keyNorm]));
}

function profileFieldList(profileId) {
  if (!profileId) return [];
  return all('SELECT * FROM profile_fields WHERE profile_id = ? ORDER BY locked DESC, seen_count DESC, updated_at DESC', [profileId]).map(pfRow);
}
function profileFieldSet(id, { value, locked, label }) {
  const cur = get('SELECT * FROM profile_fields WHERE id = ?', [id]);
  if (!cur) return null;
  run('UPDATE profile_fields SET value=?, label=?, locked=?, updated_at=? WHERE id=?',
      [value !== undefined ? String(value).slice(0, 2000) : cur.value,
       label !== undefined ? String(label).slice(0, 300) : cur.label,
       locked !== undefined ? (locked ? 1 : 0) : cur.locked, now(), id]);
  const row = pfRow(get('SELECT * FROM profile_fields WHERE id = ?', [id]));
  if (row && row.value) { try { qaRecord({ profileId: cur.profile_id, question: row.label, answer: row.value }); } catch {} }
  return row;
}
function profileFieldDelete(id) { return (run('DELETE FROM profile_fields WHERE id = ?', [id])?.changes ?? 0) > 0; }

function profileFieldLookup(profileId, question, cache, opts) {
  return rollRow(question, profileFieldLookupRaw(profileId, question, cache, opts), 'value');
}
function profileFieldLookupRaw(profileId, question, cache, opts) {
  const qn = normalizeQuestion(question);
  if (!qn || !profileId) return null;
  const c = cache ? cache.pf(profileId) : null;
  const gate = !(opts && opts.ungated);
  // Same two gates as qaLookup — this is the OTHER half of the recall path, and it is the half
  // that answered "are there any post-employment restrictions from your current employer?" with
  // the stored employer name "Tacel". `label`/`value` are its column names for question/answer.
  const fits = (r) => recallOk(question, { question: r.label, answer: r.value }, opts);
  const exact = c ? c.byNorm.get(qn) : get('SELECT * FROM profile_fields WHERE profile_id = ? AND key_norm = ?', [profileId, qn]);
  if (exact && !isPlaceholderAnswer(exact.value) && (!gate || fits(exact))) {
    return { ...pfRow(exact), match: 'exact', score: 1 };
  }
  const want = new Set(qn.split(' ').filter(Boolean));
  if (!want.size) return null;
  let best = null;
  for (const r of (c ? c.rows : all('SELECT * FROM profile_fields WHERE profile_id = ?', [profileId]))) {
    if (isPlaceholderAnswer(r.value)) continue;   // a placeholder is not an answer — don't serve it
    const have = r.__tok || tokenize(r.key_norm);   // precomputed when it came from the cache
    let hit = 0; for (const t of want) if (have.has(t)) hit++;
    const coverage = hit / want.size;
    const symmetric = hit / Math.max(want.size, have.size);
    const score = (hit >= 2 && coverage >= 0.75) ? coverage : symmetric;
    if (score < 0.6) continue;
    if (gate && !fits(r)) continue;
    if (!best || score > best.score) best = { ...pfRow(r), match: 'fuzzy', score };
  }
  return best;
}

// Build a structured profile.data from harvested learned answers (so the
// PROFILE_PATTERNS autofill path works even when the user never saved a
// structured profile). Used as the last fallback in queueNext.
const LEARNED_TO_PROFILE = [
  [/first.?name|given.?name|prenom|firstname/, 'firstName'],
  [/last.?name|surname|family.?name|lastname/, 'lastName'],
  [/full.?name|legal.?name|^name$/, 'fullName'],
  [/preferred.?name|nickname/, 'preferredName'],
  [/email|courriel/, 'email'],
  [/phone|mobile|telephone|cell/, 'phone'],
  [/address.?2|apartment|unit|suite/, 'address2'],
  [/address|street/, 'address1'],
  [/^city$|\bcity\b|ville/, 'city'],
  [/province|state\b|region/, 'state'],
  [/postal|zip/, 'postalCode'],
  [/country|pays/, 'country'],
  [/linkedin/, 'linkedinUrl'],
  [/github/, 'githubUrl'],
  [/portfolio|website/, 'portfolioUrl'],
  [/work.?authoriz|authorized.?work/, 'workAuthorization'],
  [/sponsor|visa/, 'sponsorshipRequired'],
  [/salary|compensation|remuneration/, 'salaryExpectation'],
  [/years?.*experience|experience.*years?/, 'yearsExperience'],
  [/notice|start.?date|availab/, 'noticePeriod'],
  [/degree|diploma/, 'highestDegree'],
  [/university|college|school/, 'university'],
  [/major|field.?of.?study/, 'major'],
  [/graduation/, 'graduationYear'],
  [/citizen/, 'citizenship'],
];
// Bridge (memory → profile): derive structured profile values from a profile's
// OWN learned memory. Highest-confidence learned value wins per mapped key.
function memoryToProfileData(profileId) {
  const out = {}; const best = {};
  for (const f of profileFieldList(profileId)) {
    if (!f.value) continue;
    const hay = (f.label || f.keyNorm || '').toLowerCase();
    for (const [rx, key] of LEARNED_TO_PROFILE) {
      if (rx.test(hay)) {
        if (best[key] === undefined || f.confidence > best[key]) { out[key] = f.value; best[key] = f.confidence; }
        break;
      }
    }
  }
  return out;
}
function deriveProfileFromLearned(profileId) {
  const data = memoryToProfileData(profileId);
  return Object.keys(data).length ? { id: 'derived', name: 'From learned answers', data } : null;
}

// Everything the extension needs to pre-fill a new application: the source-matched
// profile + THAT profile's harvested memory fields.
function profileAutofillBundle(source) {
  const profile = profileForSource(source);
  const fields = profile ? profileFieldList(profile.id).filter((f) => f.value) : [];
  return { profileId: profile ? profile.id : null, fields, profile: profile ? { id: profile.id, name: profile.name, data: profile.data } : null };
}

// EEO / demographic / sensitive questions are NEVER retained in memory — the
// server-side backstop to the extension's NEVER_AUTOFILL_RX, so even a buggy or
// malicious client can't POST protected-class answers (race/gender/disability/
// veteran/criminal-history/SSN/DOB) into long-lived profile memory.
// Two classes are blocked: (1) EEO / demographic / protected-class, and (2) — added for
// the always-on Observer — CREDENTIALS & PAYMENT. The credential terms are deliberately
// precise so they never eat legitimate fields: `security.?(question|answer)` (NOT bare
// "security", so "security clearance" passes), `\bpin\b` (word-bounded, so "Pinterest"/
// "shipping" pass), `pass(word|code|phrase)` (so "passport"/"compass" don't false-match).
// `pronoun` is deliberately ABSENT, matching the extension's NEVER_AUTOFILL_RX, which dropped it at
// Pierre's explicit request. This backstop must agree with the client: while it still listed
// `pronoun`, the answer could never be RETAINED, so autofill had nothing to recall and every posting
// asking "Pronouns *" parked forever — 12 such jobs blocked live on 2026-08-08 on a question he had
// already said to answer. Gender identity, transgender status, race, disability, veteran status and
// criminal history all remain blocked here — those stay the user's call, and `gender` below still
// catches "gender identity" regardless.
const SENSITIVE_RX = /(ethnic|race\b|gender|\bsex\b|disabilit|veteran|criminal|convict|\bcrimes?\b|background.?check|felony|sexual.?orientation|\blgbtq?|\bssn\b|social.?security|date.?of.?birth|\bdob\b|pass(word|code|phrase)|\bpwd\b|payment|credit.?card|card.?number|\bcardnum|\bcvv\b|\bcvc2?\b|security.?code|\bpin\b|\biban\b|routing.?number|bank.?account|sort.?code|\bpassport\b|credential|security.?(question|answer)|secret.?(question|answer))/i;
function isSensitiveKey(key) {
  const k = String(key || '');
  try { return SENSITIVE_RX.test(k) || SENSITIVE_RX.test(humanizeKey(k)); } catch { return SENSITIVE_RX.test(k); }
}

// UI-noise guard: passive capture occasionally scrapes job-board chrome (the search
// box, filter sliders, nav) into "answers". Never let that pollute profile memory.
const JUNK_KEY_RX = /^(search( search)?|filter|sort( by)?|skip to (main )?content|menu|home|messaging|notifications|my network|jobs?|sign in|join now|easy apply|save[d]?|dismiss|rd|rb|rm|show more|see more|distance|date posted)$/i;
function isJunkAnswer(key, value) {
  let k = '';
  try { k = humanizeKey(String(key || '')).trim().toLowerCase(); } catch { k = String(key || '').trim().toLowerCase(); }
  if (!k || k.length < 2) return true;
  if (JUNK_KEY_RX.test(k)) return true;
  const v = String(value == null ? '' : value).trim();
  if (!v) return true;
  if (v.toLowerCase() === k) return true;                          // "search search"-style echo
  if (/slider|range/.test(k) && /^[\d.\s-]{1,4}$/.test(v)) return true;  // filter-slider thumb values
  return false;
}

// Fan a job's captured answers into a profile's memory (called from upsertJob).
// The owning profile = the source-matched profile (else the default).
function harvestAnswersToProfile(answers, { profileId, jobId, source, status } = {}) {
  if (!answers || typeof answers !== 'object') return 0;
  let enabled = true;
  try { enabled = getSettings().harvest.enabled !== false; } catch {}
  if (!enabled) return 0;
  const pid = profileId || resolveProfileId(source);
  // SELF-LEARNING: answers from an application that actually went through (submitted —
  // manual OR auto) demonstrably worked, so learn them with HIGH confidence; in-progress
  // captures stay tentative. High-confidence answers are preferred next time.
  const confidence = status === 'submitted' ? 0.85 : 0.6;
  // LINEAGE: a passive/manual capture is normally 'manual'. But if an AUTO auto-apply task
  // exists for this job (mode='auto', regardless of how it ended), then the user finishing
  // or stepping in on that apply is an AUTO-ASSISTED capture — the auto run set it up and a
  // human assisted. Distinguish it so the apply-method breakdown can show "auto (assisted)"
  // vs pure "manual". (A 'supervised'/'review' task is NOT auto — leave those as manual.)
  let lineageSource = 'manual';
  if (jobId) {
    try {
      const autoTask = get(
        "SELECT 1 FROM auto_apply_tasks WHERE job_id = ? AND mode = 'auto' LIMIT 1", [jobId]);
      if (autoTask) lineageSource = 'auto-assisted';
    } catch {}
  }
  let n = 0;
  for (const [key, raw] of Object.entries(answers)) {
    if (isSensitiveKey(key)) continue;
    const value = Array.isArray(raw) ? raw.join(', ') : raw;
    if (value == null || String(value).trim() === '') continue;
    if (isJunkAnswer(key, value)) continue;   // never harvest job-board UI noise
    try {
      if (profileFieldUpsert({ profileId: pid, question: humanizeKey(key), value, sourceJobId: jobId, source, confidence, lineageSource })) n++;
    } catch {}
  }
  return n;
}

// ============================================================
// Apprenticeship Engine — Observer (navigation log + ATS classifier)  [P2]
// ============================================================
// The Observer records the human navigation path (page visits, board→ATS handoff
// edges, submits) so recipes can attribute every step to an (ats, company) pair and
// learn which boards funnel to which ATS. classifyAts is the single, node-testable
// source of truth for "what ATS is this URL and which company does it encode" — it
// mirrors the extension's detectSource() (sites/index.js) but adds the iCIMS/
// SuccessFactors/Taleo/Bamboo/Ashby/SmartRecruiters/Jobvite/direct families the
// design needs. Anything unrecognized with an apply-looking URL is 'direct'.

const APPLY_URL_RX = /(apply|application|career|jobs?|gh_jid|requisition|posting)/i;
// Boards = aggregators a human starts on; ATS = the system a real apply runs in. A
// board→ATS transition across a referrer is a 'handoff' edge (the whole point of P2).
const ATS_BOARDS = new Set(['linkedin', 'indeed', 'glassdoor']);
const ATS_SYSTEMS = new Set(['workday', 'greenhouse', 'lever', 'icims', 'successfactors', 'taleo', 'bamboo', 'ashby', 'smartrecruiters', 'jobvite']);

// normKey-style company canonicalization (lowercase + strip non-alphanumerics), reused
// from the company_key convention so attribution joins the recipe tables cleanly.
function normCompanyKey(s) {
  const k = String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
  return k || null;
}

// classifyAts(url) → { ats, companyKey, host }. Robust to bad/relative URLs.
// companyKey is extracted only where the ATS encodes it in the URL (greenhouse/lever/
// workday/ashby/icims/smartrecruiters); null otherwise (the caller passes the known
// company separately for linkedin/indeed/direct).
function classifyAts(url) {
  let u;
  try { u = new URL(String(url)); } catch { return { ats: 'direct', companyKey: null, host: '' }; }
  const host = u.hostname.replace(/^www\./, '').toLowerCase();
  const segs = u.pathname.split('/').filter(Boolean);

  // Workday — <company>.wdN.myworkdayjobs.com / wdN.myworkdaysite.com
  let mm = host.match(/^([a-z0-9-]+)\.wd\d+\.myworkdayjobs\.com$/) || host.match(/^([a-z0-9-]+)\.wd\d+\.myworkdaysite\.com$/);
  if (mm) return { ats: 'workday', companyKey: normCompanyKey(mm[1]), host };
  if (/myworkdayjobs\.com$|myworkdaysite\.com$|\.workday\.com$/.test(host)) return { ats: 'workday', companyKey: null, host };

  // Greenhouse — boards.greenhouse.io/<company>/... (also job-boards.* + embed host)
  if (/(^|\.)greenhouse\.io$/.test(host)) {
    return { ats: 'greenhouse', companyKey: (segs[0] && segs[0] !== 'embed') ? normCompanyKey(segs[0]) : null, host };
  }

  // Lever — jobs.lever.co/<company>/...
  if (/(^|\.)lever\.co$/.test(host)) return { ats: 'lever', companyKey: normCompanyKey(segs[0]), host };

  // Ashby — jobs.ashbyhq.com/<company>/...
  if (/(^|\.)ashbyhq\.com$/.test(host)) return { ats: 'ashby', companyKey: normCompanyKey(segs[0]), host };

  // iCIMS — careers-<company>.icims.com  (also <company>.icims.com)
  if (/(^|\.)icims\.com$/.test(host)) {
    const sub = host.replace(/\.icims\.com$/, '').replace(/^careers[-.]?/, '');
    return { ats: 'icims', companyKey: normCompanyKey(sub), host };
  }

  // SmartRecruiters — careers.smartrecruiters.com/<company>/... / <company>.smartrecruiters.com
  if (/(^|\.)smartrecruiters\.com$/.test(host)) {
    const sub = host.replace(/\.smartrecruiters\.com$/, '');
    const co = (sub && sub !== 'careers' && sub !== 'jobs' && sub !== 'www') ? sub : segs[0];
    return { ats: 'smartrecruiters', companyKey: normCompanyKey(co), host };
  }

  // SuccessFactors — *.successfactors.com / careers*.sap (SAP-hosted)
  if (/(^|\.)successfactors\.com$/.test(host) || /(^|\.)successfactors\.eu$/.test(host) || /^careers.*\.sap\b/.test(host)) {
    return { ats: 'successfactors', companyKey: null, host };
  }

  // Taleo — *.taleo.net
  if (/(^|\.)taleo\.net$/.test(host)) return { ats: 'taleo', companyKey: null, host };

  // BambooHR — <company>.bamboohr.com
  if (/(^|\.)bamboohr\.com$/.test(host)) {
    const sub = host.replace(/\.bamboohr\.com$/, '');
    return { ats: 'bamboo', companyKey: (sub && sub !== 'www') ? normCompanyKey(sub) : null, host };
  }

  // Jobvite — *.jobvite.com / jobs.jobvite.com/<company>/...
  if (/(^|\.)jobvite\.com$/.test(host)) {
    const sub = host.replace(/\.jobvite\.com$/, '');
    const co = (sub && sub !== 'jobs' && sub !== 'app' && sub !== 'www') ? sub : segs[0];
    return { ats: 'jobvite', companyKey: normCompanyKey(co), host };
  }

  // Boards — company lives in query/path, not the host → companyKey null (caller supplies).
  if (/(^|\.)linkedin\.com$/.test(host)) return { ats: 'linkedin', companyKey: null, host };
  if (/(^|\.)indeed\.[a-z.]+$/.test(host)) return { ats: 'indeed', companyKey: null, host };
  // Glassdoor — a board (like LinkedIn/Indeed). The company is encoded in the slug, not the
  // host, so companyKey is null here UNLESS the URL exposes a derivable employer slug
  // (/Overview/Working-at-<Company>-EI_... or job-listing/<title>-at-<company>-JV_...). When
  // it derives one we pass it; otherwise null and the caller supplies job.company. Glassdoor
  // frequently REDIRECTS to an external ATS — that handoff is already handled by the P2
  // nav/handoff edge + classifyAts on the destination, so we only classify the host itself.
  if (/(^|\.)glassdoor\.[a-z.]+$/.test(host)) {
    let companyKey = null;
    let m = u.pathname.match(/\/Overview\/Working-at-([\w.-]+?)-EI_/i)
      || u.pathname.match(/\/job-listing\/.*?-at-([\w.-]+?)-(?:JV_|SRCH_)/i);
    if (m && m[1]) companyKey = normCompanyKey(m[1]);
    return { ats: 'glassdoor', companyKey: companyKey || null, host };
  }

  // Anything else that looks like an apply/careers page → a direct company-site apply.
  return { ats: 'direct', companyKey: null, host };
}

// nav_events rolling cap: keep the newest N events per profile, pruned on insert, so the
// log can't grow unbounded (design Risk #8). 2000 ≈ weeks of heavy manual applying.
const NAV_EVENTS_CAP = 2000;

// recordNavEvent — write one navigation event for the Observer. Classifies the url (and
// referrer) via classifyAts, infers 'handoff' on a board→ATS transition when kind isn't
// given, falls back the company attribution to the caller-supplied company, then enforces
// the rolling cap. All ids TEXT (uid). Returns the inserted row.
function recordNavEvent({ profileId, url, referrer, kind, sessionId, company } = {}) {
  const pid = profileId || ensureDefaultProfileId();
  const cur = classifyAts(url);
  const ref = referrer ? classifyAts(referrer) : { ats: null, companyKey: null, host: '' };
  // Handoff edge: the referrer and the current page are different ATS families AND the
  // pair is exactly board↔ATS-system (e.g. linkedin → workday) — the moment a human
  // leaves an aggregator for the real applicant-tracking system.
  const isHandoff = !!ref.ats && ref.ats !== cur.ats
    && ((ATS_BOARDS.has(ref.ats) && ATS_SYSTEMS.has(cur.ats)) || (ATS_SYSTEMS.has(ref.ats) && ATS_BOARDS.has(cur.ats)));
  const finalKind = kind || (isHandoff ? 'handoff' : 'visit');
  const companyKey = cur.companyKey || normCompanyKey(company);
  const row = {
    id: uid('nav'), profile_id: pid, session_id: sessionId || null,
    url_norm: normJobUrl(url) || (url ? String(url).toLowerCase() : null),
    host: cur.host || null, ats: cur.ats, company_key: companyKey,
    referrer_norm: referrer ? (normJobUrl(referrer) || String(referrer).toLowerCase()) : null,
    kind: finalKind, ts: now(),
  };
  run(`INSERT INTO nav_events (id, profile_id, session_id, url_norm, host, ats, company_key, referrer_norm, kind, ts)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [row.id, row.profile_id, row.session_id, row.url_norm, row.host, row.ats, row.company_key, row.referrer_norm, row.kind, row.ts]);
  // Enforce the rolling cap: drop everything past the newest NAV_EVENTS_CAP for this profile.
  run('DELETE FROM nav_events WHERE profile_id = ? AND id NOT IN (SELECT id FROM nav_events WHERE profile_id = ? ORDER BY ts DESC LIMIT ?)',
      [pid, pid, NAV_EVENTS_CAP]);
  return row;
}

// Read helper (newest-first), mainly for tests + the future distiller session grouping.
function navEventsForProfile(profileId, limit = NAV_EVENTS_CAP) {
  const lim = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Number(limit) : NAV_EVENTS_CAP;
  return all('SELECT * FROM nav_events WHERE profile_id = ? ORDER BY ts DESC LIMIT ?', [profileId, lim]);
}

// ============================================================
// Apprenticeship Engine — Recipe Store + Transfer  [P3]
// ============================================================
// Recipes are the transfer unit: a target page resolves to (ats, company_key), and
// `resolveRecipe` blends the scope='ats' recipe (transfers furthest — one Workday apply
// teaches every Workday company) with the scope='company' overlay (company-specific
// screening), company winning on label-pattern conflict. The distiller (distiller.js)
// synthesizes these rows from a completed application's harvested answers; replay (P5)
// consumes them. All ids TEXT (uid), matching the rest of the schema.

function rowToRecipe(r) {
  if (!r) return null;
  return {
    id: r.id, profileId: r.profile_id, scope: r.scope, ats: r.ats,
    companyKey: r.company_key || null, siteDomain: r.site_domain || null,
    confidence: r.confidence, rewardScore: r.reward_score,
    successCount: r.success_count, failCount: r.fail_count, seenCount: r.seen_count,
    createdAt: r.created_at, updatedAt: r.updated_at,
  };
}

// upsertRecipe — insert-or-update an ats_recipes row keyed by UNIQUE(profile_id, scope,
// ats, company_key). On a repeat, bump seen_count + updated_at (and refresh site_domain
// if newly known). company_key is normalized; NULL for scope='ats'. Returns the row.
function upsertRecipe({ profileId, scope, ats, companyKey, siteDomain } = {}) {
  const pid = profileId || ensureDefaultProfileId();
  const sc = scope === 'company' ? 'company' : 'ats';
  const at = String(ats || '').toLowerCase().trim();
  if (!at) return null;
  // scope='ats' recipes are company-agnostic — never key them to a company.
  const ck = sc === 'company' ? (normCompanyKey(companyKey) || null) : null;
  const ts = now();
  const cur = ck == null
    ? get('SELECT * FROM ats_recipes WHERE profile_id = ? AND scope = ? AND ats = ? AND company_key IS NULL', [pid, sc, at])
    : get('SELECT * FROM ats_recipes WHERE profile_id = ? AND scope = ? AND ats = ? AND company_key = ?', [pid, sc, at, ck]);
  if (cur) {
    run('UPDATE ats_recipes SET seen_count = seen_count + 1, site_domain = COALESCE(?, site_domain), updated_at = ? WHERE id = ?',
        [siteDomain || null, ts, cur.id]);
    return rowToRecipe(get('SELECT * FROM ats_recipes WHERE id = ?', [cur.id]));
  }
  const id = uid('recipe');
  run(`INSERT INTO ats_recipes (id, profile_id, scope, ats, company_key, site_domain, confidence, reward_score, success_count, fail_count, seen_count, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 0.5, 0, 0, 0, 1, ?, ?)`,
      [id, pid, sc, at, ck, siteDomain || null, ts, ts]);
  return rowToRecipe(get('SELECT * FROM ats_recipes WHERE id = ?', [id]));
}

function getRecipe(profileId, scope, ats, companyKey) {
  const pid = profileId;
  const sc = scope === 'company' ? 'company' : 'ats';
  const at = String(ats || '').toLowerCase().trim();
  if (!pid || !at) return null;
  const ck = sc === 'company' ? (normCompanyKey(companyKey) || null) : null;
  const r = ck == null
    ? get('SELECT * FROM ats_recipes WHERE profile_id = ? AND scope = ? AND ats = ? AND company_key IS NULL', [pid, sc, at])
    : get('SELECT * FROM ats_recipes WHERE profile_id = ? AND scope = ? AND ats = ? AND company_key = ?', [pid, sc, at, ck]);
  return rowToRecipe(r);
}

function rowToStep(r) {
  if (!r) return null;
  return {
    id: r.id, recipeId: r.recipe_id, stepIndex: r.step_index, action: r.action,
    labelPattern: r.label_pattern || null, fieldType: r.field_type || null,
    strategy: r.strategy || null, options: safeParse(r.options, null),
    validationPattern: r.validation_pattern || null, advanceText: r.advance_text || null,
    medianDelayMs: r.median_delay_ms ?? null, confidence: r.confidence ?? null,
    // T3 locator bundle (additive; null on pre-enrichment steps).
    selector: r.selector || null, xpath: r.xpath || null, attrs: r.attrs || null,
    html: r.html || null, screenshotId: r.screenshot_id || null,
    source: r.source || null, defaultValue: r.default_value ?? null,
    updatedAt: r.updated_at,
  };
}

// upsertRecipeStep — a recipe's step is identified by (recipe_id, label_pattern). If a step
// with the same label_pattern already exists, update it in place; otherwise append at the
// next free step_index. `options` is stored as JSON. Returns the step row.
//
// T3: ALSO accepts + persists the locator bundle (selector/xpath/attrs/html/screenshotId/
// source/defaultValue). All optional + backward-compatible (existing answer-only callers
// pass none, write nothing new). `attrs` is JSON-stringified if an object. On UPDATE of an
// existing step, the locator columns are refreshed ONLY when the incoming value is non-null
// (COALESCE) so a fresh demonstration without a selector never wipes a good one.
function upsertRecipeStep({ recipeId, stepIndex, action, labelPattern, fieldType, strategy, options, advanceText, medianDelayMs, confidence,
                            selector, xpath, attrs, html, screenshotId, source, defaultValue } = {}) {
  if (!recipeId) return null;
  const lp = labelPattern != null ? String(labelPattern) : null;
  const ts = now();
  const opts = options == null ? null : (typeof options === 'string' ? options : JSON.stringify(options));
  const attrsStr = attrs == null ? null : (typeof attrs === 'string' ? attrs : JSON.stringify(attrs));
  const cur = lp != null
    ? get('SELECT * FROM recipe_steps WHERE recipe_id = ? AND label_pattern = ?', [recipeId, lp])
    : null;
  if (cur) {
    run(`UPDATE recipe_steps SET
         action=COALESCE(?, action), field_type=COALESCE(?, field_type),
         strategy=COALESCE(?, strategy), options=COALESCE(?, options),
         advance_text=COALESCE(?, advance_text), median_delay_ms=COALESCE(?, median_delay_ms),
         confidence=COALESCE(?, confidence),
         selector=COALESCE(?, selector), xpath=COALESCE(?, xpath), attrs=COALESCE(?, attrs),
         html=COALESCE(?, html), screenshot_id=COALESCE(?, screenshot_id),
         source=COALESCE(?, source), default_value=COALESCE(?, default_value),
         updated_at=?
         WHERE id=?`,
        [action || null, fieldType || null, strategy || null, opts,
         advanceText ?? null, medianDelayMs ?? null, confidence ?? null,
         selector ?? null, xpath ?? null, attrsStr, html ?? null, screenshotId ?? null,
         source ?? null, defaultValue ?? null, ts, cur.id]);
    return rowToStep(get('SELECT * FROM recipe_steps WHERE id = ?', [cur.id]));
  }
  // Append: next index = caller-supplied, else max+1 for this recipe.
  let idx = Number.isFinite(Number(stepIndex)) ? Number(stepIndex)
    : ((get('SELECT MAX(step_index) AS m FROM recipe_steps WHERE recipe_id = ?', [recipeId])?.m ?? -1) + 1);
  const id = uid('step');
  run(`INSERT INTO recipe_steps (id, recipe_id, step_index, action, label_pattern, field_type, strategy, options, validation_pattern, advance_text, median_delay_ms, confidence,
       selector, xpath, attrs, html, screenshot_id, source, default_value, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, recipeId, idx, String(action || 'fill'), lp, fieldType || null, strategy || null, opts,
       advanceText ?? null, medianDelayMs ?? null, confidence ?? null,
       selector ?? null, xpath ?? null, attrsStr, html ?? null, screenshotId ?? null,
       source ?? null, defaultValue ?? null, ts]);
  return rowToStep(get('SELECT * FROM recipe_steps WHERE id = ?', [id]));
}

// Ordered steps for a recipe (step_index ascending = replay order).
function recipeSteps(recipeId) {
  if (!recipeId) return [];
  return all('SELECT * FROM recipe_steps WHERE recipe_id = ? ORDER BY step_index ASC', [recipeId]).map(rowToStep);
}

// markRecipeOutcome — bump the mechanical success/fail counters after a replay (or a
// distilled completed application). Used now by the distiller; later by the replayer.
function markRecipeOutcome(recipeId, { success } = {}) {
  if (!recipeId) return null;
  const col = success ? 'success_count' : 'fail_count';
  run(`UPDATE ats_recipes SET ${col} = ${col} + 1, updated_at = ? WHERE id = ?`, [now(), recipeId]);
  return rowToRecipe(get('SELECT * FROM ats_recipes WHERE id = ?', [recipeId]));
}

// recordRecipeCorrection(recipeId, payload) — the replay/teach feedback surface [P5 + T4].
//
// TWO modes, decided by whether a REPLACEMENT bundle is supplied:
//
//  • AUTHORITATIVE REWRITE (T4 — Live Teach & Correct): when the user watches a
//    supervised run, hits "Fix this", and picks the correct element / value, the
//    payload carries a replacement locator/value
//    ({ labelPattern, selector, xpath, attrs, html, value, fieldType, action }).
//    We find the step matching labelPattern (or CREATE it), upsertRecipeStep it with
//    the new selector/xpath/attrs/html/default_value/field_type, source:'correction',
//    and HIGH confidence (0.95 — user-authoritative). A confirmed correction is a
//    POSITIVE signal, so we BUMP the recipe's confidence (not decay) and credit it.
//    The credential rail holds: a sensitive label NEVER stores a value or html.
//
//  • DECAY (today's P5 behavior): with NO replacement (a plain "this was wrong" with
//    no fix), we DECAY the recipe's confidence (*0.8, floored at 0.1 so it stays
//    revivable), bump fail_count, and decay the named step's confidence too.
//
// Backward-compatible: existing callers pass only { labelPattern } → pure decay path.
function recordRecipeCorrection(recipeId, payload = {}) {
  if (!recipeId) return null;
  const ts = now();
  const r = get('SELECT * FROM ats_recipes WHERE id = ?', [recipeId]);
  if (!r) return null;

  const { labelPattern, selector, xpath, attrs, html, value, fieldType, action } = payload || {};
  // A replacement is given when any locator OR a value is supplied alongside a label.
  const hasReplacement = labelPattern != null && String(labelPattern).trim() &&
    (selector != null || xpath != null || attrs != null || html != null || value != null);

  if (hasReplacement) {
    const lp = String(labelPattern);
    // Credential rail (authoritative): never persist a value/html for a sensitive field.
    const sensitive = isSensitiveKey(lp);
    const CONF = 0.95;   // user-confirmed → authoritative
    upsertRecipeStep({
      recipeId,
      action: action || null,
      labelPattern: lp,
      fieldType: fieldType || null,
      selector: selector != null ? String(selector) : null,
      xpath: xpath != null ? String(xpath) : null,
      attrs: attrs != null ? attrs : null,
      html: sensitive ? null : (html != null ? String(html) : null),
      defaultValue: sensitive ? null : (value != null ? String(value) : null),
      source: 'correction',
      confidence: CONF,
    });
    // A confirmed correction is a positive signal: raise the recipe's confidence
    // toward CONF (never lower it), credit a success, and touch updated_at.
    const bumped = Math.min(CONF, Math.max(Number(r.confidence) || 0.5, (Number(r.confidence) || 0.5) * 0.5 + CONF * 0.5));
    run('UPDATE ats_recipes SET confidence = ?, success_count = success_count + 1, updated_at = ? WHERE id = ?',
        [bumped, ts, recipeId]);
    return rowToRecipe(get('SELECT * FROM ats_recipes WHERE id = ?', [recipeId]));
  }

  // --- no replacement → today's decay behavior ---
  const decayed = Math.max(0.1, (Number(r.confidence) || 0.5) * 0.8);
  run('UPDATE ats_recipes SET confidence = ?, fail_count = fail_count + 1, updated_at = ? WHERE id = ?',
      [decayed, ts, recipeId]);
  if (labelPattern != null && String(labelPattern).trim()) {
    const lp = String(labelPattern);
    const step = get('SELECT * FROM recipe_steps WHERE recipe_id = ? AND label_pattern = ?', [recipeId, lp]);
    if (step) {
      const sc = Math.max(0.1, (Number(step.confidence) || 0.5) * 0.8);
      run('UPDATE recipe_steps SET confidence = ?, updated_at = ? WHERE id = ?', [sc, ts, step.id]);
    }
  }
  return rowToRecipe(get('SELECT * FROM ats_recipes WHERE id = ?', [recipeId]));
}

// resolveRecipe(ats, companyKey, profileId) — the transfer engine. Fetch the scope='ats'
// recipe (transfers across every company on that ATS) and the scope='company' overlay
// (this company's specifics), then merge their steps by label_pattern: COMPANY OVERLAY
// WINS on conflict, the ATS recipe fills the rest. Returns the merged ordered steps plus a
// 0..1 coverage score and a blended confidence, so discovery can prefer ATSes it knows.
function resolveRecipe(ats, companyKey, profileId) {
  const pid = profileId || ensureDefaultProfileId();
  const atsRecipe = getRecipe(pid, 'ats', ats, null);
  const companyRecipe = companyKey ? getRecipe(pid, 'company', ats, companyKey) : null;
  const atsSteps = atsRecipe ? recipeSteps(atsRecipe.id) : [];
  const companySteps = companyRecipe ? recipeSteps(companyRecipe.id) : [];

  // Merge by label_pattern, company overlay winning. Company steps come first (their
  // specifics gate the flow), then any ATS steps not already covered by a company label.
  const byLabel = new Map();
  const merged = [];
  for (const s of companySteps) {
    const key = s.labelPattern || `__co_${merged.length}`;
    if (!byLabel.has(key)) { byLabel.set(key, true); merged.push({ ...s, scope: 'company' }); }
  }
  for (const s of atsSteps) {
    const key = s.labelPattern || `__ats_${merged.length}`;
    if (byLabel.has(key)) continue;   // company overlay already provides this field
    byLabel.set(key, true);
    merged.push({ ...s, scope: 'ats' });
  }
  merged.forEach((s, i) => { s.stepIndex = i; });

  // Coverage (0..1): how complete this resolution is. With no steps at all it's 0. With an
  // ATS recipe it covers the generic fields; a company overlay adds the company specifics.
  // Define it as the distinct merged-step count saturating toward 1 (≥6 fields ≈ a full
  // form), with a small bonus when a company overlay is present (specifics are covered).
  const base = merged.length ? Math.min(1, merged.length / 6) : 0;
  const overlayBonus = (companyRecipe && companySteps.length) ? 0.15 : 0;
  const coverage = merged.length ? Math.min(1, base * 0.85 + overlayBonus) : 0;
  // Blend confidence: company overlay weighted toward, falling back to whichever exists.
  const ac = atsRecipe ? (atsRecipe.confidence ?? 0.5) : null;
  const cc = companyRecipe ? (companyRecipe.confidence ?? 0.5) : null;
  let confidence = 0;
  if (ac != null && cc != null) confidence = cc * 0.6 + ac * 0.4;
  else if (cc != null) confidence = cc;
  else if (ac != null) confidence = ac;

  return {
    steps: merged,
    coverage,
    confidence,
    atsRecipeId: atsRecipe ? atsRecipe.id : null,
    companyRecipeId: companyRecipe ? companyRecipe.id : null,
  };
}

// One-shot backfill: harvest answers from EVERY past application into the GIVEN
// profile's memory. Oldest first so the newest answer to a repeated question wins.
// Bypasses the harvest setting — this is an explicit user action.
function backfillProfileFromJobs(profileId) {
  const pid = profileId || ensureDefaultProfileId();
  let fields = 0, jobs = 0;
  const allJobs = listJobs({});
  allJobs.sort((a, b) => new Date(a.updatedAt || 0) - new Date(b.updatedAt || 0));
  for (const j of allJobs) {
    const ans = j.answers;
    if (!ans || typeof ans !== 'object' || !Object.keys(ans).length) continue;
    let got = 0;
    for (const [key, raw] of Object.entries(ans)) {
      if (isSensitiveKey(key)) continue;
      const value = Array.isArray(raw) ? raw.join(', ') : raw;
      if (value == null || String(value).trim() === '') continue;
      try { if (profileFieldUpsert({ profileId: pid, question: humanizeKey(key), value, sourceJobId: j.id, source: j.source, confidence: 0.6 })) got++; } catch {}
    }
    if (got) { fields += got; jobs++; }
  }
  return { jobs, fields };
}

// ============================================================
// Profiles
// ============================================================
function listProfiles() {
  return all('SELECT * FROM profiles ORDER BY is_default DESC, name')
    .map((r) => ({
      id: r.id, name: r.name, isDefault: !!r.is_default,
      sourceAssignments: safeParse(r.source_assignments, []),
      data: safeParse(r.data, {}), updatedAt: r.updated_at,
    }));
}

function saveProfile({ id, name, isDefault, sourceAssignments, data }) {
  const ts = now();
  const savedId = transaction(() => {
    if (isDefault) run('UPDATE profiles SET is_default = 0');
    if (id && get('SELECT id FROM profiles WHERE id = ?', [id])) {
      run('UPDATE profiles SET name=?, is_default=?, source_assignments=?, data=?, updated_at=? WHERE id=?',
          [name || 'Profile', isDefault ? 1 : 0, JSON.stringify(sourceAssignments || []),
           JSON.stringify(data || {}), ts, id]);
      return id;
    }
    const nid = uid('prof');
    run('INSERT INTO profiles (id, name, is_default, source_assignments, data, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
        [nid, name || 'Profile', isDefault ? 1 : 0,
         JSON.stringify(sourceAssignments || []), JSON.stringify(data || {}), ts]);
    return nid;
  });
  return listProfiles().find((p) => p.id === savedId);
}

function deleteProfile(id) { return (run('DELETE FROM profiles WHERE id = ?', [id])?.changes ?? 0) > 0; }

function profileForSource(source) {
  const allP = listProfiles();
  if (!allP.length) return null;
  const norm = String(source || '').toLowerCase();
  return allP.find((p) => (p.sourceAssignments || []).some((s) => norm.includes(String(s).toLowerCase())))
      || allP.find((p) => p.isDefault)
      || allP[0];
}

// There must always be a home profile for memory; create a default one if the
// user has none (e.g. deleted them all).
function ensureDefaultProfileId() {
  const cur = get('SELECT id FROM profiles WHERE is_default = 1 LIMIT 1')?.id || get('SELECT id FROM profiles LIMIT 1')?.id;
  if (cur) return cur;
  const nid = uid('prof');
  run("INSERT INTO profiles (id, name, is_default, source_assignments, data, updated_at) VALUES (?, 'Main', 1, '[]', '{}', ?)", [nid, now()]);
  return nid;
}
// Which profile a job's memory belongs to: the source-matched profile, else the default.
function resolveProfileId(source) {
  const p = profileForSource(source);
  return (p && p.id && p.id !== 'derived') ? p.id : ensureDefaultProfileId();
}

// Canonical labels for the structured profile keys (used when pushing the
// structured profile down into memory as learned answers).
const PROFILE_KEY_LABELS = {
  firstName: 'First name', lastName: 'Last name', fullName: 'Full name', preferredName: 'Preferred name',
  email: 'Email', phone: 'Phone', address1: 'Address', address2: 'Address line 2', city: 'City',
  state: 'State / Province', postalCode: 'Postal / ZIP code', country: 'Country',
  linkedinUrl: 'LinkedIn URL', githubUrl: 'GitHub URL', portfolioUrl: 'Portfolio / website',
  workAuthorization: 'Work authorization', sponsorshipRequired: 'Sponsorship required',
  salaryExpectation: 'Salary expectation', yearsExperience: 'Years of experience',
  noticePeriod: 'Notice period / availability', highestDegree: 'Highest degree',
  university: 'University / college', major: 'Major / field of study', graduationYear: 'Graduation year',
  citizenship: 'Citizenship', headline: 'Headline', summary: 'Summary', securityClearance: 'Security clearance',
};

// Bridge (profile → memory): push a profile's structured fields down into its OWN
// memory as locked, high-confidence learned answers, so auto-apply + the answer
// ladder know them. Skips empty/non-scalar + skills/summary/internal keys.
function pushProfileDataToMemory(profileId, data) {
  if (!profileId || !data || typeof data !== 'object') return { pushed: 0 };
  let pushed = 0;
  for (const [key, raw] of Object.entries(data)) {
    // Only scalar fields belong in Q&A memory — skip skills/summary, the
    // work/education history arrays, internal keys, and any non-scalar value.
    if (key === 'skills' || key === 'summary' || key === 'workHistory' || key === 'educationHistory' || String(key).startsWith('_')) continue;
    if (raw && typeof raw === 'object') continue;
    const value = raw;
    if (value == null || String(value).trim() === '') continue;
    const label = PROFILE_KEY_LABELS[key] || humanizeKey(key);
    try { if (profileFieldUpsert({ profileId, question: label, value, fromUser: true, confidence: 1, source: 'profile' })) pushed++; } catch {}
  }
  return { pushed };
}

// ============================================================
// Documents
// ============================================================
// Normalize legacy role spellings on read so old rows match the canonical
// vocabulary the UI/filters use (resume | cover_letter | other).
function canonRole(role) {
  const r = String(role || 'resume');
  if (r === 'coverLetter') return 'cover_letter';
  return r;
}

function docRow(r, { withText } = {}) {
  if (!r) return null;
  return {
    id: r.id, name: r.name, role: canonRole(r.role), filePath: r.file_path,
    hasText: !!r.text_content,
    textContent: withText ? (r.text_content || '') : undefined,
    keywords: safeParse(r.keywords, []),
    lastModified: r.last_modified || null,
    indexedAt: r.indexed_at || null,
    folderId: r.folder_id || null,
    source: r.source || 'upload',
    label: r.label || '',
    importance: r.importance || 0,
    sizeBytes: r.size_bytes, mime: r.mime, isDefault: !!r.is_default, createdAt: r.created_at,
  };
}

function listDocuments(filter = {}) {
  const where = [], params = [];
  if (filter.role && filter.role !== 'all') { where.push('role = ?'); params.push(filter.role); }
  if (filter.source) { where.push('source = ?'); params.push(filter.source); }
  if (filter.folderId) { where.push('folder_id = ?'); params.push(filter.folderId); }
  let sql = 'SELECT * FROM documents';
  if (where.length) sql += ' WHERE ' + where.join(' AND ');
  sql += ' ORDER BY is_default DESC, importance DESC, created_at DESC';
  let rows = all(sql, params).map((r) => docRow(r));
  if (filter.q) {
    const q = String(filter.q).toLowerCase();
    rows = rows.filter((d) => d.name.toLowerCase().includes(q)
      || (d.keywords || []).some((k) => String(k).toLowerCase().includes(q)));
  }
  return rows;
}
function getDocument(id, opts = {}) {
  return docRow(get('SELECT * FROM documents WHERE id = ?', [id]), opts);
}
function documentByPath(filePath) {
  return docRow(get('SELECT * FROM documents WHERE file_path = ?', [filePath]));
}
function addDocument({ name, role, filePath, textContent, sizeBytes, mime, isDefault, source, keywords, lastModified, folderId, importance, label }) {
  const id = uid('doc');
  const ts = now();
  role = canonRole(role);
  transaction(() => {
    if (isDefault) run('UPDATE documents SET is_default = 0 WHERE role = ?', [role]);
    run(`INSERT INTO documents (id, name, role, file_path, text_content, size_bytes, mime, is_default, created_at, keywords, last_modified, indexed_at, folder_id, source, importance, label)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [id, name, role, filePath, textContent || null,
         sizeBytes || 0, mime || '', isDefault ? 1 : 0, ts,
         keywords ? JSON.stringify(keywords) : null, lastModified || null,
         textContent ? ts : null, folderId || null, source || 'upload', importance || 0, label || null]);
  });
  return getDocument(id);
}
function patchDocument(id, { name, role, isDefault, textContent, label }) {
  const cur = get('SELECT * FROM documents WHERE id = ?', [id]);
  if (!cur) return null;
  role = role !== undefined ? canonRole(role) : cur.role;
  transaction(() => {
    if (isDefault) run('UPDATE documents SET is_default = 0 WHERE role = ?', [role]);
    run('UPDATE documents SET name=?, role=?, is_default=?, text_content=?, label=? WHERE id=?',
        [name ?? cur.name, role,
         isDefault !== undefined ? (isDefault ? 1 : 0) : cur.is_default,
         textContent !== undefined ? textContent : cur.text_content,
         label !== undefined ? label : cur.label, id]);
  });
  return getDocument(id);
}
function deleteDocument(id) {
  const cur = get('SELECT * FROM documents WHERE id = ?', [id]);
  if (!cur) return false;
  run('DELETE FROM documents WHERE id = ?', [id]);
  // Only remove files WE created (uploads/harvests under userData/documents);
  // a linked folder merely INDEXES the user's own files — never delete those.
  if (cur.source !== 'folder') {
    try { if (cur.file_path && fs.existsSync(cur.file_path)) fs.rmSync(cur.file_path); } catch {}
  }
  return true;
}
function defaultDocument(role = 'resume') {
  const r = get('SELECT * FROM documents WHERE role = ? ORDER BY is_default DESC, created_at DESC LIMIT 1', [canonRole(role)]);
  return r ? docRow(r, { withText: true }) : null;
}

// ---- keyword extraction (deterministic, offline) ----
const KW_STOP = new Set((
  'the of and to a an in for on with is are was were be been being at by from as it this that these those ' +
  'or if then else not no yes you your our we us they them their his her its will would can could should may ' +
  'have has had do does did but so than into over under about above below up down out off all any each more ' +
  'most some such only own same other which who whom what when where why how also per via etc using used use ' +
  'work working experience years year team teams role roles within across ability able strong excellent good'
).split(' '));
function extractKeywords(text, topN = 12) {
  const freq = new Map();
  for (const raw of String(text || '').toLowerCase().split(/[^a-z0-9+#.]+/)) {
    const t = raw.replace(/^\.+|\.+$/g, '');
    if (t.length < 3 || t.length > 30) continue;
    if (KW_STOP.has(t) || /^\d+$/.test(t)) continue;
    freq.set(t, (freq.get(t) || 0) + 1);
  }
  return [...freq.entries()].sort((a, b) => b[1] - a[1]).slice(0, topN).map(([t]) => t);
}

// ============================================================
// Document folders — link a local directory and index its files (filename +
// mtime + extracted text + keywords) into the library. The crawl/extract lives
// in server.js (async); these helpers are the sync store side.
// ============================================================
function folderRow(r) {
  if (!r) return null;
  return {
    id: r.id, path: r.path, label: r.label || '', roleHint: r.role_hint || 'other',
    fileCount: r.file_count, lastScanAt: r.last_scan_at || null,
    enabled: !!r.enabled, createdAt: r.created_at,
  };
}
function folderList() { return all('SELECT * FROM document_folders ORDER BY created_at DESC').map(folderRow); }
function folderGet(id) { return folderRow(get('SELECT * FROM document_folders WHERE id = ?', [id])); }
function folderAdd({ path: p, label, roleHint }) {
  const ex = get('SELECT * FROM document_folders WHERE path = ?', [p]);
  if (ex) return folderRow(ex);
  const id = uid('fold');
  run('INSERT INTO document_folders (id, path, label, role_hint, file_count, enabled, created_at) VALUES (?, ?, ?, ?, 0, 1, ?)',
      [id, p, label || '', roleHint || 'auto', now()]);
  return folderGet(id);
}
function folderTouch(id, fileCount) {
  run('UPDATE document_folders SET file_count=?, last_scan_at=? WHERE id=?', [fileCount || 0, now(), id]);
  return folderGet(id);
}
function folderDelete(id, { pruneDocs } = {}) {
  if (!get('SELECT id FROM document_folders WHERE id = ?', [id])) return false;
  if (pruneDocs) run('DELETE FROM documents WHERE folder_id = ?', [id]);   // never unlinks disk files (source='folder')
  else run('UPDATE documents SET folder_id = NULL WHERE folder_id = ?', [id]);
  run('DELETE FROM document_folders WHERE id = ?', [id]);
  return true;
}
// Insert-or-update a folder-indexed file, deduped by its real path so re-scans
// don't duplicate. Never sets is_default.
function upsertFolderDocument({ folderId, name, filePath, role, textContent, sizeBytes, mime, lastModified, keywords, importance }) {
  const ex = get('SELECT * FROM documents WHERE file_path = ?', [filePath]);
  const ts = now();
  role = canonRole(role || 'other');
  if (ex) {
    run(`UPDATE documents SET name=?, role=?, text_content=?, size_bytes=?, mime=?, keywords=?, last_modified=?, indexed_at=?, folder_id=?, importance=?, source='folder' WHERE id=?`,
        [name, role, textContent || null, sizeBytes || 0, mime || '',
         keywords ? JSON.stringify(keywords) : null, lastModified || null, ts, folderId || ex.folder_id, importance || 0, ex.id]);
    return getDocument(ex.id);
  }
  return addDocument({ name, role, filePath, textContent, sizeBytes, mime, source: 'folder', keywords, lastModified, folderId, importance });
}

// Remove all folder-indexed docs whose source file no longer exists on disk
// (so an auto-rescan after a delete/rename prunes stale entries).
function pruneMissingFolderDocs(folderId) {
  let removed = 0;
  for (const r of all('SELECT id, file_path FROM documents WHERE folder_id = ? AND source = ?', [folderId, 'folder'])) {
    try { if (!fs.existsSync(r.file_path)) { run('DELETE FROM documents WHERE id = ?', [r.id]); removed++; } } catch {}
  }
  return removed;
}

// ============================================================
// Discovery ledger (JobSpy primary, browser fallback)
// ============================================================
const DISCOVERY_STATUSES = new Set(['running', 'ok', 'empty', 'blocked', 'rate_limited', 'parser_drift', 'timeout', 'unavailable', 'failed']);

function discoveryBatchStart({ provider, source, keyword, location, fallbackOf } = {}) {
  const id = uid('disc');
  run(`INSERT INTO discovery_batches
       (id, provider, source, keyword, location, status, fallback_of, started_at)
       VALUES (?, ?, ?, ?, ?, 'running', ?, ?)`,
      [id, String(provider || 'unknown'), String(source || 'unknown'), keyword || '', location || '', fallbackOf || null, now()]);
  return discoveryBatchGet(id);
}

function discoveryBatchGet(id) {
  const r = get('SELECT * FROM discovery_batches WHERE id = ?', [id]);
  if (!r) return null;
  return {
    id: r.id, provider: r.provider, source: r.source, keyword: r.keyword || '', location: r.location || '',
    status: r.status, found: r.found_count || 0, accepted: r.accepted_count || 0,
    duplicates: r.duplicate_count || 0, rejected: r.rejected_count || 0,
    error: r.error || null, diagnostics: safeParse(r.diagnostics, {}), fallbackOf: r.fallback_of || null,
    startedAt: r.started_at, completedAt: r.completed_at || null,
  };
}

function discoveryBatchComplete(id, { status, found, accepted, duplicates, rejected, error, diagnostics } = {}) {
  const finalStatus = DISCOVERY_STATUSES.has(status) ? status : 'failed';
  run(`UPDATE discovery_batches SET status=?, found_count=?, accepted_count=?, duplicate_count=?, rejected_count=?,
       error=?, diagnostics=?, completed_at=? WHERE id=?`,
      [finalStatus, Number(found) || 0, Number(accepted) || 0, Number(duplicates) || 0, Number(rejected) || 0,
       error ? String(error).slice(0, 2000) : null, JSON.stringify(diagnostics || {}), now(), id]);
  return discoveryBatchGet(id);
}

function discoveryBatchList({ limit = 50, source } = {}) {
  const n = Math.max(1, Math.min(500, Number(limit) || 50));
  const rows = source
    ? all('SELECT id FROM discovery_batches WHERE source=? ORDER BY started_at DESC LIMIT ?', [source, n])
    : all('SELECT id FROM discovery_batches ORDER BY started_at DESC LIMIT ?', [n]);
  return rows.map((r) => discoveryBatchGet(r.id));
}

function discoveryRecordJob({ jobId, batchId, provider, source, rawUrl, applyCapability = 'unknown' } = {}) {
  if (!jobId || !batchId) return false;
  run(`INSERT OR REPLACE INTO job_discovery_provenance
       (job_id, batch_id, provider, source, raw_url, apply_capability, discovered_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [jobId, batchId, provider || 'unknown', source || 'unknown', rawUrl || null,
       ['easy_apply', 'external', 'unknown'].includes(applyCapability) ? applyCapability : 'unknown', now()]);
  return true;
}

function discoveryFallbackQueue({ batchId, source, keyword, location, reason } = {}) {
  if (!batchId || !source) return null;
  const id = uid('dfb');
  run(`INSERT OR IGNORE INTO discovery_fallbacks
       (id, batch_id, source, keyword, location, state, reason, created_at)
       VALUES (?, ?, ?, ?, ?, 'queued', ?, ?)`,
      [id, batchId, source, keyword || '', location || '', reason || 'primary provider failed', now()]);
  return get('SELECT * FROM discovery_fallbacks WHERE batch_id=? AND source=?', [batchId, source]);
}

function discoveryFallbackNext() {
  const stale = new Date(Date.now() - 5 * 60000).toISOString();
  run("UPDATE discovery_fallbacks SET state='queued', claimed_at=NULL WHERE state='claimed' AND claimed_at < ?", [stale]);
  const r = get("SELECT * FROM discovery_fallbacks WHERE state='queued' ORDER BY created_at ASC LIMIT 1");
  if (!r) return null;
  run("UPDATE discovery_fallbacks SET state='claimed', claimed_at=? WHERE id=? AND state='queued'", [now(), r.id]);
  return get('SELECT * FROM discovery_fallbacks WHERE id=?', [r.id]);
}

function discoveryFallbackComplete(id, { ok, error } = {}) {
  const r = get('SELECT * FROM discovery_fallbacks WHERE id=?', [id]);
  if (!r) return null;
  run("UPDATE discovery_fallbacks SET state=?, reason=COALESCE(?,reason), completed_at=? WHERE id=?",
      [ok ? 'done' : 'failed', error ? String(error).slice(0, 1000) : null, now(), id]);
  return get('SELECT * FROM discovery_fallbacks WHERE id=?', [id]);
}

function discoveryHealth() {
  const latest = all(`SELECT b.* FROM discovery_batches b
    JOIN (SELECT source, MAX(started_at) AS mx FROM discovery_batches GROUP BY source) x
      ON x.source=b.source AND x.mx=b.started_at ORDER BY b.source`).map((r) => discoveryBatchGet(r.id));
  const pending = get("SELECT COUNT(*) AS n FROM discovery_fallbacks WHERE state IN ('queued','claimed')")?.n || 0;
  const lastSuccess = get("SELECT MAX(completed_at) AS at FROM discovery_batches WHERE status IN ('ok','empty')")?.at || null;
  return { providers: latest, pendingFallbacks: pending, lastSuccess };
}

function reconcileDiscovery({ olderThanMinutes = 10 } = {}) {
  const cutoff = new Date(Date.now() - Math.max(1, olderThanMinutes) * 60000).toISOString();
  const interrupted = run(`UPDATE discovery_batches SET status='failed', error=COALESCE(error,'discovery interrupted before completion'), completed_at=?
    WHERE status='running' AND started_at < ?`, [now(), cutoff])?.changes || 0;
  const staleClaims = run("UPDATE discovery_fallbacks SET state='queued', claimed_at=NULL WHERE state='claimed' AND claimed_at < ?", [cutoff])?.changes || 0;
  return { interrupted, staleClaims };
}

// AI RUNS THAT DIED WITH THE PROCESS. An ai_runs row is set to 'running' when the agent starts and
// only ever leaves that state when the agent itself finishes it. If the app is restarted mid-run -
// a crash, an update, a keeper restart - nothing ever writes the ending, and the row says "running"
// forever.
//
// Measured 2026-09-08 after several app restarts: /ai-apply/performance reported 13 runs, 8 done,
// 0 failed and 2 STILL RUNNING, hours after the process that owned them had gone. The count is read
// as live work, so orphans make the agent look permanently busy and quietly misreport the failure
// rate as better than it is - nothing that never ends is ever counted as a failure.
//
// A run older than the cutoff whose process is gone cannot resume, so record what actually happened
// rather than leaving a row that lies. Same shape as reconcileDiscovery above, deliberately: this is
// the third table to need it, and they should be recognisably the same repair.
function reconcileAiRuns({ olderThanMinutes = 30 } = {}) {
  // NOT clamped to >= 1, matching retryStaleQueue: the parameter means "how old must a run be before
  // we call it orphaned", so a NEGATIVE value means "no minimum age". That is the only way a test can
  // reach this path without sleeping a real minute, because started_at is stamped by aiRunCreate and
  // `started_at < cutoff` is false when both are written in the same instant. Production callers pass
  // 30 and are unaffected.
  const cutoff = new Date(Date.now() - (Number(olderThanMinutes) || 0) * 60000).toISOString();
  return run(`UPDATE ai_runs
     SET status='failed', ended_at=?,
         stop_reason=COALESCE(stop_reason,'interrupted'),
         error=COALESCE(error,'the app stopped while this run was in flight, so it never reported an ending')
     WHERE status='running' AND started_at < ?`, [now(), cutoff])?.changes || 0;
}

// A SOURCE THAT IS STILL BEING SEARCHED AND HAS STOPPED RETURNING ANYTHING.
//
// This is the failure that hid for six days. LinkedIn discovery produced 12 to 50 jobs a day until
// 2026-09-02 and exactly zero on every day after, because LinkedIn moved job search to an AI-powered
// results page and the scraper's selectors stopped matching. It reported `found: 0`, which is
// EXACTLY what a search legitimately finds when its freshness window is quiet. Nothing anywhere
// could tell a dead scraper from a slow week, so nobody looked, while the lane kept spending 8
// searches an hour of the budget that exists to protect an account restricted in August.
//
// The two facts together are unambiguous, and neither is on its own: we are still SPENDING searches
// on this platform, and it has produced NO job for days. A quiet niche still yields the occasional
// posting; a broken scraper yields precisely none, forever.
//
// Reported, never acted on automatically. Disabling a source is a judgement about someone's job
// search, and the honest move is to say "this looks dead" loudly rather than to switch it off.
function deadSources({ quietHours = 48 } = {}) {
  const quietCutoff = new Date(Date.now() - Math.max(1, quietHours) * 3600000).toISOString();
  const searchWindow = new Date(Date.now() - 24 * 3600000).toISOString();
  const out = [];
  let rows = [];
  try {
    rows = all(`SELECT platform, COUNT(*) AS searches, MAX(at) AS lastSearch
                  FROM platform_touches
                 WHERE kind = 'search' AND at >= ?
                 GROUP BY platform`, [searchWindow]) || [];
  } catch { return out; }
  for (const r of rows) {
    if (!r.platform || !r.searches) continue;
    const last = get('SELECT MAX(created_at) AS at FROM jobs WHERE source = ?', [r.platform])?.at || null;
    if (last && last >= quietCutoff) continue;              // still producing, nothing to say
    out.push({
      platform: r.platform,
      searchesLast24h: r.searches,
      lastJobAt: last,
      quietHours: last ? Math.round((Date.now() - Date.parse(last)) / 3600000) : null,
    });
  }
  return out;
}

// AWAITING_REVIEW ROWS THE PAGE ALREADY REJECTED.
//
// awaiting_review means "submitted, but we could not prove it" - the honest maybe. For some rows it
// is not a maybe at all: the page answered in words, "Your form needs corrections. Missing entry for
// required field: ...", and the executor filed it as a maybe anyway. That was fixed on 2026-09-08
// going forward, but the backlog it produced is still sitting in the review queue.
//
// Measured that day: 112 rows awaiting review, 34 of them carrying an explicit rejection, every one
// on an Ashby-hosted form. Those are applications to Supabase, Cohere, Wealthsimple, Vanta, GitLab
// and others that Pierre believes are pending and which were never submitted at all. Counting them
// is the difference between a review queue and a pile of false hope.
function falseMaybes() {
  try {
    return get(`SELECT COUNT(*) AS n FROM auto_apply_tasks
                 WHERE state = 'awaiting_review'
                   AND (transcript LIKE '%needs corrections%' OR transcript LIKE '%Missing entry for required%')`)?.n || 0;
  } catch { return 0; }
}

function pipelineHealth() {
  const staleCutoff = new Date(Date.now() - 8 * 60000).toISOString();
  const lastTaskActivity = get('SELECT MAX(updated_at) AS at FROM auto_apply_tasks')?.at || null;
  const lastSubmission = get("SELECT MAX(updated_at) AS at FROM auto_apply_tasks WHERE state='done'")?.at || null;
  const staleTasks = get("SELECT COUNT(*) AS n FROM auto_apply_tasks WHERE state IN ('running','scheduled') AND updated_at < ?", [staleCutoff])?.n || 0;
  const invalidWaits = get(`SELECT COUNT(*) AS n FROM auto_apply_tasks WHERE state IN ('awaiting_input','parked')
    AND (pending_questions IS NULL OR TRIM(pending_questions) IN ('','[]','null'))`)?.n || 0;
  return { discovery: discoveryHealth(), lastTaskActivity, lastSubmission, staleTasks, invalidWaits, deadSources: deadSources(), falseMaybes: falseMaybes() };
}

// ============================================================
// Auto-apply queue
// ============================================================
function taskSiteKey(job) {
  const source = String(job?.source || job?._src || '').trim().toLowerCase();
  const url = String(job?.jobUrl || job?.job_url || job?._url || '').trim();
  try {
    const cls = classifyAts(url);
    if (cls?.ats && cls.ats !== 'direct') return `ats:${cls.ats}`;
    const host = new URL(url).hostname.replace(/^www\./, '').toLowerCase();
    if (host) return `host:${host}`;
  } catch {}
  if (source) return `source:${source}`;
  return '';
}

function classifyQueueFailure(input = {}) {
  const pending = Array.isArray(input.pendingQuestions) ? input.pendingQuestions : safeParse(input.pending_questions, []);
  const tr = Array.isArray(input.transcript) ? input.transcript : safeParse(input.transcript, []);
  const trail = tr.slice(-8).map((e) => e && (e.text || e.note || e.step || '')).join(' ');
  const text = [
    input.lastError || input.last_error || '',
    input.parkReason || input.park_reason || '',
    pending.map((q) => `${q?.question || ''} ${q?.reason || ''}`).join(' '),
    trail,
  ].join(' ').toLowerCase();
  const source = String(input.source || input._src || input.job?.source || '').toLowerCase();
  const state = String(input.state || '').toLowerCase();
  const fingerprints = tr.filter((e) => e?.kind === 'recovery' && e?.fingerprint).map((e) => e.fingerprint);
  const repeatedFingerprint = fingerprints.length >= 2 && fingerprints.slice(-2).every((f) => f === fingerprints[fingerprints.length - 1]);
  const mk = (failureClass, action, label) => ({ failureClass, action, label });
  if (state === 'done') return mk('submitted', 'complete', 'Submitted');
  if (state === 'awaiting_review') return mk('review_gate', 'user', 'Ready for review');
  if (['queued', 'scheduled', 'running'].includes(state)) return mk('in_flight', 'wait', 'In flight');
  // RÉSUMÉ REQUIRED (LinkedIn full-page / Indeed smartapply): a résumé is genuinely needed but none
  // could be auto-attached (no saved résumé selected, no upload control found). TERMINAL + user-
  // actionable — re-dispatching can NEVER satisfy it. Checked BEFORE the generic missing_info /
  // parked branch (so it gets its own honest dashboard bucket) and BEFORE the transient_page regex
  // (whose legacy "resume attachment failed" phrasing used to send it into an endless 4× retry).
  if (input.parkReason === 'resume_required' || input.park_reason === 'resume_required'
      || /r[eé]sum[eé] required|resume required|add a r[eé]sum[eé]|could not find an upload control|select your .{0,20}r[eé]sum[eé]/.test(text)) {
    return mk('resume_required', 'user', 'Résumé needed — add or select one');
  }
  // THE SITE REJECTED THE FORM, in words, after the click. Distinct from every bucket around it:
  // it is not a maybe-submit (awaiting_review), not a site gate (the site is talking to us, not
  // blocking us), and not a question for the user (nobody asked one). The executor only writes this
  // when a node carrying a validation complaint APPEARED after the submit click, so it is an answer
  // from the page rather than an inference.
  //
  // 'retry': a re-dispatch re-scans a form the site has just marked invalid, and the fields it
  // complained about are visibly required on the second pass. Attempts are still capped, so a form
  // that cannot be satisfied retires normally instead of looping.
  //
  // Placed ABOVE missing_info deliberately. The site's own wording is frequently "missing entry for
  // required field", and the generic branch below would read that as an unanswered question and park
  // the task for a human — with no question attached for them to answer, which pipelineHealth
  // already counts as a defect (invalidWaits).
  if (/the site rejected the submission|submit rejected by the page/.test(text)) {
    return mk('submit_rejected', 'retry', 'Site rejected the form, retries');
  }
  if (pending.length || state === 'parked' || state === 'awaiting_input' || /missing answer|needs your answer|no confident answer|legal\/eligibility|unanswered question/.test(text)) {
    return mk('missing_info', 'user', 'Needs your answer, then retries');
  }
  if (/easyapply-limit|easy apply.*limit|daily.*limit/.test(text)) return mk('easyapply_cooldown', 'wait', 'Easy Apply cooldown');
  // SITE BOT-GATE (Cloudflare / CAPTCHA / verify wall, or a host under the dispatch
  // breaker's cooldown). This is the SITE blocking automation — NOT a failure of our
  // flow, and distinct from a benign "sign in / captcha" gate the user can clear inline.
  // Must precede `site_gate` (its regex also matches "human"). Honest metrics (R3) read
  // this as the "site bot-gate" bucket, separate from our-flow failures and real submits.
  if (input.parkReason === 'bot_challenge' || input.park_reason === 'bot_challenge'
      || /bot.?challenge|bot-challenge cooldown|verification wall|needs human verification/.test(text)) {
    return mk('bot_challenge', 'inspect', 'Site bot-challenge (Cloudflare/CAPTCHA)');
  }
  if (/captcha|human|unusual activity|login required|sign into|sign-in required|sign in required|sign.?in required|site sign.?in|required before applying|connectez-vous/.test(text)) return mk('site_gate', 'user', 'Site gate needs you');
  if (/external|company site|employer site|not auto-applicable|apply on the company site|postuler sur le site/.test(text)) return mk('external_site', 'inspect', 'External site skipped');
  // Account-walled ATS (Workday/iCIMS/Taleo park as "account required" / "account/login required")
  // needs a human login we never auto-do → TERMINAL (user), never retry. And an external company
  // site we couldn't ground a form on → TERMINAL (inspect). These MUST precede the transient-retry
  // bucket below: re-dispatching a job that can't be auto-submitted just burns the retry cap (4×)
  // on windows that should go to winnable Easy-Apply jobs (observed live: 5 such tasks at attempts 2–4).
  if (/account[\s/]*(?:login[\s/]*)?required|account\/login\b/.test(text)) return mk('site_gate', 'user', 'Account/login required');
  if (/no easy apply opener|no drivable form|couldn'?t drive the company|company application site could not/.test(text)) return mk('external_site', 'inspect', 'External site not auto-applicable');
  if (source === 'glassdoor' && /hydrate|no advance|did not open|application not open/.test(text)) return mk('external_site', 'inspect', 'Glassdoor posting was not auto-applicable');
  if (state === 'failed' && repeatedFingerprint) return mk('repeated_failure', 'inspect', 'Same screen failed repeatedly, needs inspection');
  if (/occlud|throttl|hydrate|not top frame|not loaded|component|timed out|interrupted|page stopped|stuck|no advance|did not change|did not attach|max steps|resume attachment|résumé did not attach|could not complete/.test(text)) {
    return mk('transient_page', 'retry', 'Transient page/load issue, retries');
  }
  // Chrome tab / MV3 service-worker teardown RACES ("No tab with id …", tab closed mid-run, the
  // messaging port dying when the SW is evicted, an extension reload orphaning the content script).
  // These are recoverable on the next dispatch (a fresh tab), so RETRY rather than dying as a raw
  // terminal unknown_failure with an ugly Chrome error string. (Observed live: "No tab with id …".)
  if (/no tab with id|no tab with the given|tab (?:was|got) closed|frame (?:was|got) removed|message port closed|receiving end does not exist|extension context invalidated/.test(text)) {
    return mk('transient_page', 'retry', 'Browser tab/worker race, retries');
  }
  if (/already applied|punished|excluded keyword|above your level|academic\/research|relevance skip|needs ~\d+ yrs/.test(text)) return mk('relevance_skip', 'skip', 'Skipped by rules');
  if (state === 'skipped') return mk('skipped_other', 'inspect', 'Skipped, inspectable');
  if (state === 'failed') return mk('unknown_failure', 'inspect', 'Failed, needs inspection');
  return mk('none', 'wait', 'No issue');
}

function rowToTask(r) {
  if (!r) return null;
  const failure = classifyQueueFailure(r);
  return {
    id: r.id, jobId: r.job_id, state: r.state, mode: r.mode,
    scheduledAt: r.scheduled_at, walledSince: r.walled_since || null, attempts: r.attempts, lastError: r.last_error,
    rescueCount: r.rescue_count || 0,
    selfHealCount: r.self_heal_count || 0,
    transcript: safeParse(r.transcript, []),
    parkReason: r.park_reason || null,
    applyRoute: r.apply_route || null,
    routeState: r.route_state || null,
    submissionEvidence: safeParse(r.submission_evidence, null),
    handoffToken: r.handoff_token || null,
    pendingQuestions: safeParse(r.pending_questions, []),
    failureClass: failure.failureClass,
    failureAction: failure.action,
    failureLabel: failure.label,
    createdAt: r.created_at, updatedAt: r.updated_at,
  };
}

// queueCounts() — how many tasks are in each state, WITHOUT reading the tasks.
//
// The Dashboard needs exactly three numbers (queued, awaiting_review, awaiting_input) to render
// one chip: "Auto-apply - N queued - M need you". It was getting them by downloading the whole
// queue and counting in JavaScript: measured on the real node, 1,334 tasks and 1,152,389 bytes
// on EVERY dashboard load, to produce three integers. The rest of the dashboard's ten calls
// come to about 60 KB combined, so this one request was 95% of the page.
//
// It cannot be served from /auto-apply/live instead, which was the obvious shortcut: those
// counts are for the CURRENT RUN, not the whole table. Measured side by side on the same node,
// awaiting_review was 90 in the queue and 1 in the session. Swapping them would have quietly
// changed what the chip reports rather than just making it cheaper.
// queuedBySource() — how many QUEUED tasks each source owns, without reading the tasks.
//
// The caller needs this to answer a question the queue depth alone cannot: how many of the
// waiting tasks can this machine actually run? On the PC every one of its 21 queued tasks is
// LinkedIn or Indeed, both deliberately set to role:'none' there so it can never re-trigger the
// LinkedIn restriction. They are permanently undispatchable on that node, and only a human
// changing the role frees them -- yet the dashboard counted them as queue depth and the node
// reported "pacing", which reads as "about to work" rather than "has nothing it may touch".
//
// Counted in SQL for the same reason queueCounts() is: the honest alternative was queueList(),
// which returns 1.1 MB to answer a question about integers.
function queuedBySource() {
  const out = {};
  const sql = `SELECT LOWER(COALESCE(j.source, '')) AS src, COUNT(*) AS n
               FROM auto_apply_tasks t JOIN jobs j ON j.id = t.job_id
               WHERE t.state = 'queued' GROUP BY src`;
  for (const r of all(sql)) out[r.src || 'unknown'] = r.n;
  return out;
}

function queueCounts() {
  const out = {};
  for (const r of all('SELECT state, COUNT(*) AS n FROM auto_apply_tasks GROUP BY state')) {
    out[r.state] = r.n;
  }
  return out;
}

function queueList({ state, full } = {}) {
  let sql = `SELECT t.*, j.title AS _title, j.company AS _company, j.job_url AS _url, j.source AS _src
             FROM auto_apply_tasks t JOIN jobs j ON j.id = t.job_id`;
  const args = [];
  if (state) { sql += ' WHERE t.state = ?'; args.push(state); }
  sql += ' ORDER BY t.created_at DESC';
  return all(sql, args).map((r) => {
    const task = rowToTask(r);   // parses transcript so classifyQueueFailure can read its trail + fingerprints
    const job = { title: r._title, company: r._company, jobUrl: r._url, source: r._src };
    if (full) return { ...task, job };   // FAT: lossless export needs transcript + evidence
    // LEAN (the 17MB /queue fix): the list view never renders the transcript/evidence blobs
    // (~13.9MB across the table) — it shows the failure label + a one-line "last step" + a
    // Transcript button that lazily GETs /queue/:id. Derive lastLog/hasTranscript from the parsed
    // transcript FIRST, THEN drop the heavy keys. This is derive-then-strip, NOT
    // SELECT-except-transcript: classifyQueueFailure (inside rowToTask above) needs the transcript
    // trail + recovery fingerprints or 'repeated_failure' collapses to 'unknown_failure'
    // (autoapply-policy.test.mjs feeds a queueList item straight into it).
    const tr = Array.isArray(task.transcript) ? task.transcript : [];
    const last = tr.filter((e) => e && (e.text || e.note)).slice(-1)[0] || null;
    const lean = { ...task, job, hasTranscript: tr.length > 0, lastLog: last ? String(last.text || last.note || '') : '' };
    delete lean.transcript; delete lean.submissionEvidence; delete lean.routeState; delete lean.handoffToken;
    return lean;
  });
}

// Single FULL task (incl. transcript + evidence) for the lazy /queue/:id detail fetch — the queue
// list is lean (no transcript), so the Transcript panel pulls the blob on demand from here.
function queueGet(id) {
  return rowToTask(get('SELECT * FROM auto_apply_tasks WHERE id = ?', [id]));
}

function queueActiveSiteKeys() {
  return all(
    `SELECT t.id AS task_id, t.state, j.title, j.company, j.source, j.job_url
       FROM auto_apply_tasks t JOIN jobs j ON j.id = t.job_id
      WHERE t.state IN ('scheduled','running')
      ORDER BY t.scheduled_at ASC`
  ).map((r) => ({
    taskId: r.task_id,
    state: r.state,
    siteKey: taskSiteKey(r),
    source: r.source || '',
    title: r.title || '',
    company: r.company || '',
    jobUrl: r.job_url || '',
  })).filter((r) => r.siteKey);
}

// Auto-apply OUTCOME history for the dashboard's "submissions data" view: every
// task touched in the last N days, joined to its job, projected to a single 'reason'
// + an 'outcome' bucket, plus rollup counts. Time signal is updated_at (the last
// state transition — auto_apply_tasks has no separate finished_at column).
function queueHistory({ days = 7, state } = {}) {
  const cutoff = new Date(Date.now() - Math.max(1, days) * 86400 * 1000).toISOString();
  let sql = `SELECT t.*, j.title AS _title, j.company AS _company, j.job_url AS _url,
                    j.source AS _src, j.status AS _status, j.submitted_at AS _submittedAt
             FROM auto_apply_tasks t JOIN jobs j ON j.id = t.job_id
             WHERE t.updated_at >= ?`;
  const args = [cutoff];
  if (state) { sql += ' AND t.state = ?'; args.push(state); }
  sql += ' ORDER BY t.updated_at DESC';
  const OUTCOME = {
    done: 'submitted', awaiting_review: 'needs_you', failed: 'failed',
    parked: 'needs_you', awaiting_input: 'needs_you', skipped: 'skipped',
    queued: 'pending', scheduled: 'pending', running: 'running',
  };
  const items = all(sql, args).map((r) => {
    const t = rowToTask(r);
    const reason = t.lastError || t.parkReason || (t.pendingQuestions[0] && t.pendingQuestions[0].reason) || '';
    return {
      taskId: t.id, jobId: t.jobId, state: t.state, mode: t.mode,
      outcome: OUTCOME[t.state] || t.state, reason,
      failureClass: t.failureClass, failureAction: t.failureAction, failureLabel: t.failureLabel,
      updatedAt: t.updatedAt, createdAt: t.createdAt, pendingQuestions: t.pendingQuestions,
      job: { title: r._title, company: r._company, jobUrl: r._url, source: r._src, status: r._status, submittedAt: r._submittedAt },
    };
  });
  const rollup = { submitted: 0, failed: 0, needs_you: 0, skipped: 0, pending: 0, running: 0, total: items.length };
  for (const it of items) rollup[it.outcome] = (rollup[it.outcome] || 0) + 1;
  return { items, rollup };
}

// Aggregated breakdown for the Auto-apply chart: how many applications total,
// split by OUTCOME (submitted/failed/needs_you/skipped/pending), by BOARD
// (linkedin/indeed/…), by ROUTE (easy-apply vs external), plus the top skip/fail
// reasons — all over the last N days. updated_at is the time signal.
function queueBreakdown({ days = 30 } = {}) {
  const cutoff = new Date(Date.now() - Math.max(1, days) * 86400 * 1000).toISOString();
  const rows = all(
    `SELECT t.state, t.last_error, t.park_reason, t.apply_route, j.source AS src
     FROM auto_apply_tasks t JOIN jobs j ON j.id = t.job_id
     WHERE t.updated_at >= ?`, [cutoff]);
  const OUTCOME = {
    done: 'submitted', awaiting_review: 'needs_you', failed: 'failed',
    parked: 'needs_you', awaiting_input: 'needs_you', skipped: 'skipped',
    queued: 'pending', scheduled: 'pending', running: 'running',
  };
  const byOutcome = {}, byBoard = {}, byRoute = {}, byFailureClass = {}, byFailureAction = {}, reasons = {};
  const bump = (obj, k1, k2) => {
    if (!obj[k1]) obj[k1] = {};
    obj[k1][k2] = (obj[k1][k2] || 0) + 1;
  };
  for (const r of rows) {
    const oc = OUTCOME[r.state] || r.state;
    byOutcome[oc] = (byOutcome[oc] || 0) + 1;
    bump(byBoard, (r.src || 'other').toLowerCase(), oc);
    bump(byRoute, r.apply_route || 'unknown', oc);
    const failure = classifyQueueFailure(r);
    if (failure.failureClass && failure.failureClass !== 'none') byFailureClass[failure.failureClass] = (byFailureClass[failure.failureClass] || 0) + 1;
    if (failure.action) byFailureAction[failure.action] = (byFailureAction[failure.action] || 0) + 1;
    if (oc === 'failed' || oc === 'skipped' || oc === 'needs_you') {
      const reason = String(r.last_error || r.park_reason || '').slice(0, 80) || '(unspecified)';
      reasons[reason] = (reasons[reason] || 0) + 1;
    }
  }
  const topReasons = Object.entries(reasons)
    .sort((a, b) => b[1] - a[1]).slice(0, 8)
    .map(([reason, count]) => ({ reason, count }));
  return { total: rows.length, days, byOutcome, byBoard, byRoute, byFailureClass, byFailureAction, topReasons };
}

// ============================================================
// R3 — HONEST run-scoped metrics.
// ============================================================
// A "done" now means a VERIFIED submit (R1 success-truth + terminal-integrity guard),
// bot-gates/site-gates are a DISTINCT category (R2), not our failures, and unverified
// submits sit in their own honest "maybe" bucket. summarizeRun is a PURE function over
// raw auto_apply_tasks rows (the same shape classifyQueueFailure already reads) so it is
// importable + testable under node with no DB. It buckets every row through the single
// source of truth (classifyQueueFailure → failureClass) and computes two clearly-labelled
// rates so the headline can never be inflated by false positives or by site gates.
//
// Buckets (mutually exclusive, every dispatched row lands in exactly one):
//   verified_done   — failureClass 'submitted' (R1-trustworthy submit ONLY)
//   awaiting_review — 'review_gate' (submitted-but-unverified; the honest "maybe")
//   bot_challenge   — 'bot_challenge' (R2: Cloudflare/CAPTCHA/verify-wall — SITE blocked us)
//   site_gate       — 'site_gate' (benign sign-in/captcha wall — site blocked us)
//   flow_failed     — our flow genuinely failed (no-advance, missing form, executor error,
//                     repeated failure, unknown failure)
//   needs_you       — 'missing_info' (a real unanswered question — neither a submit nor a
//                     flow failure; pending on the human)
//   skipped         — out-of-scope: filters/dupes/non-applicable (external site, relevance)
//   in_flight       — queued/scheduled/running (counted in dispatched but not yet resolved)
//
// RATES (both labelled; awaiting_review NEVER counts as verified):
//   rawRate       = verified_done / dispatched                        (brutally honest)
//   supportedRate = verified_done / (dispatched − bot_challenge − site_gate − skipped − in_flight)
//                   (rate over jobs we could actually drive to a submit decision)
const RUN_BUCKET = {
  submitted: 'verified_done',
  review_gate: 'awaiting_review',
  bot_challenge: 'bot_challenge',
  site_gate: 'site_gate',
  external_site: 'skipped',
  relevance_skip: 'skipped',
  missing_info: 'needs_you',
  in_flight: 'in_flight',
  easyapply_cooldown: 'in_flight',
};
function summarizeRun(rows = []) {
  const counts = {
    dispatched: 0, verified_done: 0, awaiting_review: 0,
    site_gate: 0, bot_challenge: 0, flow_failed: 0,
    needs_you: 0, skipped: 0, in_flight: 0,
  };
  for (const r of rows || []) {
    counts.dispatched++;
    const fc = classifyQueueFailure(r).failureClass;
    const bucket = RUN_BUCKET[fc] || 'flow_failed';   // transient/repeated/unknown/other → our failure
    counts[bucket]++;
  }
  const rate = (num, den) => (den > 0 ? num / den : 0);
  const drivable = counts.dispatched - counts.bot_challenge - counts.site_gate - counts.skipped - counts.in_flight;
  return {
    counts,
    rawRate: rate(counts.verified_done, counts.dispatched),
    supportedRate: rate(counts.verified_done, drivable),
    drivable: Math.max(0, drivable),
  };
}

// Run-scoped honest breakdown for the dashboard. The "current run" is the auto-apply
// session that began when the master switch was last turned ON (settings.autoApply.startedAt,
// stamped in server.js). Falls back to the last 24h when no run marker exists. Loads the raw
// rows touched since the run started and feeds them to the pure summarizeRun.
function queueRunSummary({ startedAt } = {}) {
  const since = startedAt || new Date(Date.now() - 24 * 3600 * 1000).toISOString();
  const rows = all(
    `SELECT t.state, t.last_error, t.park_reason, t.pending_questions, t.transcript, j.source AS source
       FROM auto_apply_tasks t JOIN jobs j ON j.id = t.job_id
      WHERE t.updated_at >= ?`, [since]);
  return { since, ...summarizeRun(rows) };
}

// Live snapshot for the Auto-apply "Running now" panel: the in-flight workers
// (state='running' tasks — their count IS the live parallel-worker number) with
// each one's current step + elapsed, the queue depth, and a session tally by
// outcome since the user pressed Start. Submitted = done ONLY (review-stops and
// parks are counted separately, honestly).
function queueLive({ startedAt } = {}) {
  const running = all(
    `SELECT t.*, j.title AS _title, j.company AS _company, j.source AS _src, j.job_url AS _url
     FROM auto_apply_tasks t JOIN jobs j ON j.id = t.job_id
     WHERE t.state = 'running' ORDER BY t.scheduled_at ASC`
  ).map((r) => {
    const tk = rowToTask(r);
    const tr = tk.transcript || [];
    const last = tr[tr.length - 1] || null;
    const seen = tr.filter((e) => e && e.kind === 'seen').slice(-2);
    return {
      taskId: tk.id, title: r._title || '', company: r._company || '', source: r._src || '',
      step: last ? String(last.text || last.note || last.step || '').slice(0, 120) : 'starting…',
      // Rich live detail — the app's Auto-apply page renders a per-worker card from this:
      // the last several transcript lines ARE what the runner is seeing / filling /
      // answering right now, plus its route, attempt count, any pending questions + URL.
      trail: tr.slice(-9).map((e) => ({
        ts: e.ts || null,
        kind: e.kind || 'log',
        level: e.level || 'info',
        text: String(e.text || e.note || e.step || '').slice(0, 170),
        fields: Array.isArray(e.fields) ? e.fields.slice(0, 8) : [],
        buttons: Array.isArray(e.buttons) ? e.buttons.slice(0, 8) : [],
        url: e.url || '',
      })),
      seen: seen.map((e) => ({
        ts: e.ts || null,
        text: String(e.text || '').slice(0, 260),
        fields: Array.isArray(e.fields) ? e.fields.slice(0, 10) : [],
        buttons: Array.isArray(e.buttons) ? e.buttons.slice(0, 10) : [],
        url: e.url || '',
      })),
      route: tk.applyRoute || null,
      attempts: tk.attempts || 0,
      siteKey: taskSiteKey(r),
      failureClass: tk.failureClass, failureAction: tk.failureAction, failureLabel: tk.failureLabel,
      pendingQuestions: (tk.pendingQuestions || []).slice(0, 6),
      jobUrl: r._url || '',
      startedAt: tk.scheduledAt || tk.updatedAt, mode: tk.mode,
    };
  });
  const cnt = (st) => get('SELECT COUNT(*) AS n FROM auto_apply_tasks WHERE state = ?', [st]).n;
  const scheduled = cnt('scheduled');
  const queuedDepth = cnt('queued');
  // Session window = since the master switch was last turned ON (fallback: 24h).
  const since = startedAt || new Date(Date.now() - 24 * 3600 * 1000).toISOString();
  const by = {};
  for (const r of all('SELECT state, COUNT(*) AS n FROM auto_apply_tasks WHERE updated_at >= ? GROUP BY state', [since])) by[r.state] = r.n;
  const session = {
    submitted: by.done || 0,
    readyForReview: by.awaiting_review || 0,
    parked: by.parked || 0,
    needsYou: by.awaiting_input || 0,
    skipped: by.skipped || 0,
    failed: by.failed || 0,
  };
  session.finished = session.submitted + session.readyForReview + session.parked + session.needsYou + session.skipped + session.failed;
  return { running, active: running.length, scheduled, queuedDepth, session, activeSites: queueActiveSiteKeys() };
}

// Pool refresh when discovery is exhausted (found jobs but all already tried):
// re-queue stale FAILED tasks (transient errors like the old "not top frame" race,
// which the current engine no longer hits) whose job isn't already submitted, capped
// by attempts so a permanently-dead job can't churn forever. Excludes skipped
// (relevance won't change) and awaiting_input/parked (those genuinely need the user).
// Environmental failures — Chrome backgrounded/occluded/THROTTLED the apply tab, or LinkedIn's
// SPA simply hadn't hydrated yet. These are NOT the job's fault: the same posting usually applies
// fine once its window is uncovered. We retry them WITHOUT charging an attempt, so a few unlucky
// backgrounded passes can't exile an otherwise-applyable Easy-Apply job to the permanent dead
// pool (the live DB had 163 transient LinkedIn failures stuck at the attempt cap from exactly
// this). Genuine flow failures (stuck/max-steps/no-advance) still consume an attempt so a truly
// broken job retires at maxAttempts. The maxAgeHours ceiling retires anything (even environmental)
// that has been failing for a full day, so nothing retries forever.
// Failures that say nothing about THIS job, so they must not consume its attempt budget.
// retryStaleQueue retires a task once attempts hits maxAttempts, so anything counted here decides
// whether a job is permanently abandoned.
//
// Added 2026-08-09 — `timed out / interrupted` and the host-wall reasons:
//   • "timed out / interrupted — will retry" is written by reconcileStaleRunning when a DISPATCH was
//     stranded (MV3 evicted the service worker before the executor could start). The job was never
//     opened, let alone attempted. Note this is deliberately NOT "apply timed out after 5.5 min",
//     which means the executor really did run and burn the budget — that still charges an attempt.
//   • a verification wall / host cooldown is the SITE refusing automation. Nothing about the posting.
// Measured live on the laptop: 210 tasks failing for these reasons, 15 of them already sitting at
// attempts=4 — permanently retired without ever having been applied to. That is the same class of
// loss as the 2026-07-20 incident, arriving slowly instead of all at once.
// How many times ONE task may be self-healed before it is left failed. The attempts cap cannot do
// this job for environmental failures (they charge no attempt by design) and the maxAgeHours
// ceiling cannot either (it filters on updated_at, which the retry rewrites). At ~29 min per
// cycle, 4 bounds a stuck task to ~2 hours of one runner instead of the 14+ hours measured live.
const MAX_SELF_HEALS = 4;
const ENVIRONMENTAL_FAILURE_RX = /occlud|throttl|hydrat|page stopped advancing|backgrounded|never hydrated|timed out \/ interrupted|verification wall|host.?cooldown/i;
function retryStaleQueue({ olderThanMinutes = 30, maxAttempts = 3, limit = 25, maxAgeHours = 24 } = {}) {
  // NOT clamped to >=1. The parameter means "how old must the failure be before we retry it", so a
  // NEGATIVE value means "no minimum age" — the only way a test can exercise this path without
  // sleeping a real minute, since `updated_at < cutoff` is false when the failure was written in
  // the same instant as the cutoff. Production callers pass 20-30 and are unaffected.
  const cutoff = new Date(Date.now() - (Number(olderThanMinutes) || 0) * 60000).toISOString();
  const ageFloor = new Date(Date.now() - Math.max(1, maxAgeHours) * 3600000).toISOString();
  const rows = all(
    `SELECT t.*, j.source AS _src, j.job_url AS _url FROM auto_apply_tasks t JOIN jobs j ON j.id = t.job_id
     WHERE t.state = 'failed' AND t.updated_at < ? AND t.updated_at >= ?
       AND COALESCE(t.attempts, 0) < ?
       AND j.status != 'submitted'
     ORDER BY t.updated_at ASC LIMIT ?`, [cutoff, ageFloor, maxAttempts, limit]);
  let n = 0;
  for (const r of rows) {
    const failure = classifyQueueFailure(r);
    if (failure.action !== 'retry') continue;
    const environmental = ENVIRONMENTAL_FAILURE_RX.test(String(r.last_error || ''));
    // HARD BOUND. An environmental failure charges no attempt (deliberately — the site being
    // occluded says nothing about the posting), and the maxAgeHours ceiling above filters on
    // updated_at, which this very retry rewrites. So for a task that keeps failing environmentally
    // BOTH brakes fail open and it retries forever, holding the runner slot.
    //
    // Live 2026-08-12: one Greenhouse posting looped every ~29 min for 14+ hours on the laptop's
    // only runner. attempts stayed 0 the whole time, so nothing could ever retire it.
    //
    // This counter is the brake that cannot be reset by the retry itself. When it is spent the task
    // stays 'failed' and the runner moves on to the other 300+ jobs waiting behind it.
    if ((Number(r.self_heal_count) || 0) >= MAX_SELF_HEALS) continue;
    if (queuePatch(r.id, {
      state: 'queued', lastError: null, handoffToken: null,
      attemptsDelta: environmental ? 0 : 1,
      selfHealDelta: 1,
      transcriptAppend: { note: `self-heal retry after ${failure.failureClass}${environmental ? ' (environmental — no attempt charged)' : ''}` },
    })) n++;
  }
  return n;
}

// Tasks stuck in 'running'/'scheduled' (an SW eviction abandoned the launch, or the
// executor hung on a frozen tab) never reconcile themselves — they hold the pool slot
// and STALL the whole pipeline (zero new applies). Flip ones with no activity for
// `olderThanMinutes` back to retriable 'failed' so the slot frees + the job retries.
// Reclaim tasks stuck in-flight. `scheduledOlderThanMinutes` (default = olderThanMinutes) lets a
// caller reclaim STRANDED 'scheduled' rows faster than genuinely-'running' ones: a dispatched task
// flips scheduled→running within ~10s (the executor starts fast), so a 'scheduled' row older than a
// couple minutes was interrupted (e.g. MV3 evicted the SW right after dispatch). This matters because
// the extension pump now counts scheduled+running as busy slots (reconcileAaTabsAndSlots) — a stranded
// 'scheduled' row would otherwise pin the serial slot until the 8-min running-timeout, re-creating the
// ~9-min apply gap the slot fix removed.
// A task whose transcript shows we already CLICKED a final submit must never be silently retried.
// The click is recorded as `isFinalSubmit("…")=true` immediately before the click, and a verified
// completion as `submitted — verified`. If the run then dies (tab hung, MV3 evicted the SW) the
// executor never gets to report, so the only surviving evidence is the transcript.
const CLICKED_FINAL_SUBMIT_RX = /isfinalsubmit\([^)]*\)=true|submitted — verified|clicking final submit|submit-intent /i;

// The PRE-CLICK markers that say a grounded final submit was about to happen.
//
//   • `submit-intent … grounded=true` — written and AWAITED by executor.js immediately before the
//     click, precisely so a teardown cannot erase it. It means strictly more than
//     `isFinalSubmit(...)=true` (which only says a button was RECOGNISED as final): the run had
//     already cleared every safety net — no parked questions, no native-validation blockers, no
//     CAPTCHA gate — and was one statement away from clicking.
//   • `trace:submit baseline … formGrounded=true` — the success-truth baseline snapshot, taken in
//     the same pre-click breath and already present on rows written by earlier versions. Including
//     it is what lets the EXISTING backlog be judged by the same rule as new runs, instead of the
//     fix only helping from today onwards.
//
// `grounded` is R1's own gate: it means the form was the verified apply surface, not a loose
// fallback. Without it we make no claim at all.
const SUBMIT_INTENT_GROUNDED_RX = /submit-intent [^\n]*grounded=true|trace:submit baseline [^\n]*formGrounded=true/i;

// `scheduledOlderThanMinutes` DEFAULTS TO 2, not to olderThanMinutes. The comment above explains
// why a stranded 'scheduled' row must be reclaimed far sooner than a genuinely 'running' one — but
// only ONE of four call sites was passing it, and the pipeline watchdog (the one that runs every
// 60s, and so the one that matters) was not. Every stranded claim therefore pinned a worker slot
// for 8 minutes instead of 2.
//
// Measured live on the laptop 2026-08-09: ~9 stranded claims per hour, steady, each with
// entries=1 and last transcript line "scheduled (mode=auto)" — i.e. the extension claimed the task
// and died before the executor started, so it never ran at all. Ruled out first: my own deploys
// (the failures are evenly spread, not clustered at deploy times) and a tab leak (renderer count
// held steady at 13 across five minutes). Defaulting here rather than fixing three call sites means
// a future caller cannot reintroduce it by omission.
// A claim the executor never picked up leaves a transcript containing nothing but the dispatcher's
// own "scheduled (mode=auto)" note — no navigation, no fill, no click. That is not a failure of the
// job; it is a dispatch that never happened.
function neverStarted(transcript) {
  const raw = String(transcript || '');
  if (!raw.trim() || raw === '[]') return true;
  let notes = [];
  try { notes = JSON.parse(raw); } catch { return false; }   // unparseable → treat as real activity
  if (!Array.isArray(notes) || !notes.length) return true;
  const label = (e) => String((e && (e.note || e.text || e.step)) || '');
  // Only THIS hand-out counts (Pierre, 2 Dec 2026). The test used to read the whole history, so a job
  // that had EVER run before - every job a wall lift put back - was failed as "timed out" when the
  // extension did not pick its new hand-out up within 2 minutes: 31 of the Indeed jobs requeued on
  // 1 Dec ended 'failed' with "scheduled (mode=auto)" as their last line and 0 attempts.
  let from = 0;
  for (let i = notes.length - 1; i >= 0; i--) { if (/^scheduled \(mode=/i.test(label(notes[i]))) { from = i; break; } }
  return notes.slice(from).every((e) => {
    const t = label(e);
    return !t || /^scheduled \(mode=|^self-heal retry after/i.test(t);
  });
}

function reconcileStaleRunning({ olderThanMinutes = 8, scheduledOlderThanMinutes = 2 } = {}) {
  // Not clamped to >=1: these mean "how long must it have been idle", so a NEGATIVE value means
  // "no minimum" and is the only way a test can drive this path without sleeping a real minute.
  // Production callers pass 8 and 5.
  const runCut = new Date(Date.now() - (Number(olderThanMinutes) || 0) * 60000).toISOString();
  const schedCut = new Date(Date.now() - (Number(scheduledOlderThanMinutes) || 0) * 60000).toISOString();
  const rows = all("SELECT id, state, transcript FROM auto_apply_tasks WHERE (state='running' AND updated_at < ?) OR (state='scheduled' AND updated_at < ?)", [runCut, schedCut]);
  for (const r of rows) {
    // NEVER PICKED UP — put it back in the queue instead of burning it as a failure.
    //
    // Measured on the laptop 2026-08-12: of 185 tasks that died with "timed out / interrupted",
    // **127 had a near-empty transcript** — the executor never ran at all. They were claimed,
    // marked 'scheduled', and reaped 2 minutes later because the applier's Chrome had not got to
    // them (it was busy, or the SW had been evicted). Recording those as FAILED is wrong twice
    // over: it slanders a perfectly good posting, and it buries the real signal — that dispatches
    // are being claimed faster than they can be executed — inside a generic timeout bucket.
    //
    // Back to 'queued', no attempt charged, and a distinct reason so the rate is countable.
    if (r.state === 'scheduled' && neverStarted(r.transcript)) {
      run("UPDATE auto_apply_tasks SET state='queued', last_error=NULL, handoff_token=NULL, updated_at=? WHERE id=?", [now(), r.id]);
      continue;
    }
    // DUPLICATE-APPLICATION GUARD. Flipping every stale task to retriable 'failed' assumes nothing
    // happened — but a run can die AFTER the final submit was clicked and before the confirmation
    // could be read. Live 2026-08-09, a Greenhouse task: `chose "Submit application"` →
    // `isFinalSubmit(...)=true` → the run stalled → this reconciler marked it
    // "timed out / interrupted — will retry" and requeued it. That re-applies to a job Pierre may
    // already have applied to, which is worse for him than a missed application: employers see a
    // duplicate, and we would never know.
    //
    // We cannot prove it submitted (that is why the verified-evidence rule exists), so we do not
    // claim it did. We route it to awaiting_review — the state that already means "submit was
    // clicked, outcome unknown, confirm it" — instead of quietly doing it again.
    const tx = String(r.transcript || '');
    if (CLICKED_FINAL_SUBMIT_RX.test(tx)) {
      // DEGRADE TO "PROBABLY SUBMITTED", NOT TO "UNKNOWN".
      // A row carrying the grounded submit-intent marker was one statement away from the click on
      // a verified apply surface, having cleared every guard that exists to stop a doomed submit.
      // Recording that as an outcome we know nothing about is what made the ATS lane look like it
      // had never submitted anything: all 7 of its real 2026-08-24 applications were filed this
      // way, and the "0 of 137" conclusion was drawn from the `done` count they were missing from.
      //
      // It stays awaiting_review — `done` still requires proof, and that invariant is not for
      // sale — but it now carries evidence saying WHICH KIND of unknown it is, so counting can
      // tell "probably went through" apart from "we have no idea".
      const grounded = SUBMIT_INTENT_GROUNDED_RX.test(tx);
      const ev = grounded ? JSON.stringify({
        type: 'probable',
        reason: 'race-lost-after-submit-click',
        detail: 'the submit was clicked on a grounded form; the confirmation navigation ended the run before it could be read',
        at: now(),
      }) : null;
      run(`UPDATE auto_apply_tasks SET state='awaiting_review',
             last_error=?,
             submission_evidence=COALESCE(?, submission_evidence),
             updated_at=? WHERE id=?`,
      [grounded
        ? 'probably submitted — the submit was clicked on a verified form and the confirmation navigation ended the run before it could be read (not retried, to avoid a duplicate application)'
        : 'interrupted AFTER the final submit was clicked — confirm whether this went through (not retried, to avoid a duplicate application)',
      ev, now(), r.id]);
      continue;
    }
    run("UPDATE auto_apply_tasks SET state='failed', last_error=COALESCE(NULLIF(last_error,''),'timed out / interrupted — will retry'), updated_at=? WHERE id=?", [now(), r.id]);
  }
  return rows.length;
}

// One-shot cleanup: tasks misfiled as awaiting_input/parked that carry NO real
// pending question are transient automation failures (the Easy-Apply form never
// hydrated, the page stalled, max steps, etc.) — NOT genuine "needs you" intake.
// Flip them to 'failed' so they (a) stop blocking discovery from re-queueing the
// job, (b) become retriable via retryStaleQueue, and (c) stop inflating a phantom
// "needs you" count. Genuine intake (real pending questions) is left untouched.
function reclaimDeadParks() {
  const rows = all(
    `SELECT id FROM auto_apply_tasks
      WHERE state IN ('awaiting_input','parked')
        AND (pending_questions IS NULL OR TRIM(pending_questions) IN ('', '[]', 'null'))`);
  for (const r of rows) {
    run("UPDATE auto_apply_tasks SET state='failed', last_error=COALESCE(NULLIF(last_error,''), park_reason, 'auto-apply could not complete'), updated_at=? WHERE id=?", [now(), r.id]);
  }
  return rows.length;
}

// RETIRE PARKS THAT CAN NEVER BE ANSWERED.
// reclaimDeadParks above catches parks with NO question. This catches the ones that LOOK answerable
// but aren't, which is worse: they sit in "needs you" looking like work for Pierre, and the real
// questions hide among them. Measured live 2026-08-09: 86 parked jobs, of which the largest buckets
// were 13 "Sign into this site in Chrome", 6 combobox screen-reader strings, and 2 CAPTCHAs — none
// answerable, several dating to Aug 3. The queue had stopped being a signal.
//
// Three provably-unactionable classes, each with the right bound:
//   • UI noise — a combobox's screen-reader help scraped as a question. Never a question at all, so
//     no age bound is needed. New ones stopped at source in v11.90.12; this clears the backlog.
//   • CAPTCHA gates — standing policy is never to auto-solve, and Pierre chose to skip rather than
//     handle them, so a CAPTCHA park is dead on arrival.
//   • Site sign-in gates — he genuinely COULD action these, so they get a generous age bound; after
//     a week untouched on some random ATS, it is not happening and the job is stale anyway.
// How many times the park-rescue watchdog may resurrect one task before giving up on it.
// 3 is enough for a genuinely transient park (a page that failed to load, a question memory
// learned between attempts) and small enough that an unfixable one stops costing budget within
// minutes rather than never.
const MAX_PARK_RESCUES = 3;
const UI_NOISE_Q_RX = /results? available|use up and down|press enter to select|press escape|press tab to select/i;

// SERVER-SIDE BACKSTOP for "this is not a question".
//
// The extension has its own guard (autofill.js isJunkQuestionText), but the applier laptop runs
// whatever build is deployed there — it was three versions behind when this was written — so a
// client-only fix does not reach the live queue. Anything that reaches the server is filtered
// here too, which also releases junk ALREADY parked in the store rather than only stopping new
// junk. Real strings from the live needs-you queue:
//     'required' ×9 · 'a required field' ×9 · 'select...' · 'Review'
//     '.remix-css-1a0ro4n-requiredinput{opacity:0;…}'
//     '5 results available. Use Up and Down to choose options…'
//     '0-4 / 5-10 / 10+ question_8901966005[]'
const JUNK_Q_VALIDATION_RX = /^\s*(?:a|this|the)?\s*(?:required|mandatory|requis|obligatoire|champ\s+obligatoire|this\s+field\s+is\s+required|required\s+field|field\s+is\s+required)\s*[.*:!]?\s*$/i;
const JUNK_Q_BUTTON_RX = /^\s*(?:review|next|continue|submit|submit\s+application|save|back|done|apply|apply\s+now|easy\s+apply|close|cancel|edit|previous|skip)\s*$/i;
const JUNK_Q_PLACEHOLDER_RX = /^\s*(?:(?:please\s+)?(?:select|choose|pick|s[ée]lectionne[rz]|choisir)(?:\s+(?:an?|one|your|votre|une?)?\s*(?:option|answer|value|choice|one|r[ée]ponse|valeur)?)?|[-–—.·•\s]+|n\/?a|none\s+selected|start\s+typing)\s*[.…]{0,3}\s*$/i;
const JUNK_Q_CSS_RX = /[.#][\w-]+\s*\{|\{[^}]{0,200}[\w-]+\s*:\s*[^;}]+[;}]|!important|@media\b|opacity\s*:\s*\d/i;
const JUNK_Q_FIELDNAME_RX = /(?:^|\s)(?:question_\d{4,}|[A-Za-z_][\w-]*)\[\]\s*$|^\s*question_\d{4,}\s*$|\bq_[0-9a-f]{12,}\b/i;
function isJunkQuestionText(text) {
  const t = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
  if (!t) return true;
  if (!/[a-z]/i.test(t)) return true;
  if (UI_NOISE_Q_RX.test(t)) return true;
  if (JUNK_Q_VALIDATION_RX.test(t)) return true;
  if (JUNK_Q_BUTTON_RX.test(t)) return true;
  if (JUNK_Q_PLACEHOLDER_RX.test(t)) return true;
  if (JUNK_Q_CSS_RX.test(t)) return true;
  if (JUNK_Q_FIELDNAME_RX.test(t)) return true;
  if (isJunkQuestionKey(t)) return true;   // ids, single tokens, bare option words
  return false;
}
const CAPTCHA_Q_RX = /captcha|robot check|verification wall/i;
const SITE_LOGIN_Q_RX = /sign in(to| to) this site|sign into this site|log in(to| to) this site/i;

function retireUnanswerableParks({ loginAfterDays = 7, limit = 500 } = {}) {
  const rows = all(
    `SELECT id, pending_questions, updated_at FROM auto_apply_tasks
      WHERE state IN ('awaiting_input','parked')
        AND pending_questions IS NOT NULL
        AND TRIM(pending_questions) NOT IN ('', '[]', 'null')
      LIMIT ?`, [limit]);
  const loginCutoff = Date.now() - Math.max(1, loginAfterDays) * 86400000;
  let retired = 0;
  for (const r of rows) {
    let qs = [];
    try { qs = JSON.parse(r.pending_questions) || []; } catch { continue; }
    if (!Array.isArray(qs) || !qs.length) continue;
    const texts = qs.map((q) => String((q && q.question) || ''));
    // EVERY question must be unactionable — one real question keeps the whole park alive, because
    // answering it is what unblocks the application.
    const allNoise = texts.every((t) => isJunkQuestionText(t));
    const allCaptcha = texts.every((t) => CAPTCHA_Q_RX.test(t));
    const allLogin = texts.every((t) => SITE_LOGIN_Q_RX.test(t));
    let why = null;
    if (allNoise) why = 'parked on combobox screen-reader text, not a question — retired';
    else if (allCaptcha) why = 'CAPTCHA gate — not auto-solvable by policy, retired rather than parked forever';
    else if (allLogin && Date.parse(r.updated_at || '') < loginCutoff) {
      why = `site sign-in gate untouched for ${loginAfterDays}d — retired (the posting is stale by now)`;
    }
    if (!why) continue;
    run("UPDATE auto_apply_tasks SET state='skipped', pending_questions='[]', last_error=?, updated_at=? WHERE id=?",
        [why, now(), r.id]);
    retired++;
  }
  return retired;
}

// EXPIRE TASKS STUCK BEHIND A HOST WALL. The dispatch breaker parks a task behind a Cloudflare /
// verification wall by pushing scheduled_at into the FUTURE and leaving it 'queued' — deliberately,
// because on 2026-07-20 skipping them destroyed 40+ never-attempted jobs in ten minutes and a
// TRANSIENT wall must never discard work. But a wall that does NOT lift leaves those tasks queued
// forever. Live: 65 Indeed jobs sat behind Indeed's wall (oldest 6 days) and had to be cleared BY
// HAND in nearly every check-up on 2026-08-07/08/09 — the single most repeated manual intervention
// in this system, and the thing this loop exists to eliminate.
//
// The bound resolves both concerns: a transient wall (hours) still defers and retries untouched;
// only a task that has been un-dispatchable for a full day is retired. `attempts = 0` is the
// signature of the 07-20 bug (never even tried), so age — not attempts — is the correct gate here.
//
// NOT FOR AI-LANE ATS ROWS (2026-11-30). A future scheduled_at is not proof of a wall: the lane
// partition (Server-PC lane-partition.mjs) holds every Greenhouse / Lever / Ashby row 30 days out on
// purpose, so the extension lane never picks a form it cannot finish while the AI lane still can.
// This sweep read that hold as "walled for a day" and retired them untried. Measured on Pierre's
// node: 44 of the 63 Greenhouse/Lever/Ashby jobs created in 14 days were skipped with this exact
// message and attempts=0 - the best-replying lane (Lever 4.0%, Greenhouse 0.93% vs LinkedIn 0.09%)
// losing 70% of its supply. Those hosts have no Cloudflare wall in the extension's breaker, so
// leaving them out costs nothing the sweep was built for.
const AI_LANE_ATS_URL_SQL = `(lower(coalesce(j.job_url, '')) LIKE '%greenhouse.io%'
           OR lower(coalesce(j.job_url, '')) LIKE '%lever.co%'
           OR lower(coalesce(j.job_url, '')) LIKE '%ashbyhq.com%')`;
function expireWalledTasks({ olderThanHours = 24, limit = 200 } = {}) {
  const cutoff = new Date(Date.now() - Math.max(1, olderThanHours) * 3600 * 1000).toISOString();
  const rows = all(
    `SELECT t.id AS id FROM auto_apply_tasks t
       LEFT JOIN jobs j ON j.id = t.job_id
      WHERE t.state = 'queued'
        AND t.scheduled_at IS NOT NULL
        AND t.scheduled_at > ?        -- still deferred into the future = still walled
        AND t.walled_since IS NOT NULL
        AND t.walled_since < ?        -- and it has been walled for the full bound (not: created that long ago)
        AND NOT ${AI_LANE_ATS_URL_SQL} -- a lane-partition hold, not a wall (see above)
      ORDER BY t.walled_since ASC LIMIT ?`,
    [now(), cutoff, limit]);
  for (const r of rows) {
    run(`UPDATE auto_apply_tasks SET state='skipped', walled_since=NULL,
           last_error='host verification wall did not lift within ' || ? || 'h — retired so it stops holding a queue slot',
           updated_at=? WHERE id=?`,
        [String(olderThanHours), now(), r.id]);
  }
  return rows.length;
}

// A HOST'S WALL LIFTED (Pierre, 30 Nov 2026). Pierre answered the "Verify you are human" page himself, in the
// applier Chrome, from the Nexus Pulse bot-check viewer (BotView reports the moment the page stopped being a wall).
// The jobs that wall stopped go back to work at once instead of waiting out the breaker or a manual clear:
//   - 'awaiting_review' rows on the human-check pile for Cloudflare ("pile: Cloudflare check ...") -> 'queued', due now.
//     They never reached a form (the wall was at page open), so no attempt is charged.
//   - 'queued' rows the breaker deferred into the future -> due now. NOT the AI-lane ATS rows: the lane partition holds
//     those 30 days out on purpose (see AI_LANE_ATS_URL_SQL above).
// Only that host's family is touched: "ca.indeed.com" -> every *indeed.com job, never another site's.
function wallHostFamily(site) {
  const h = String(site || '').trim().toLowerCase().replace(/^https?:\/\//, '').split(/[/?#:]/)[0].replace(/^www\./, '');
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(h)) return null;
  const parts = h.split('.');
  // registrable part: the last two labels, or three for a two-letter country second level (co.uk, com.au)
  const two = parts.slice(-2).join('.');
  return parts.length >= 3 && /^(co|com|org|net|gov|ac)$/.test(parts[parts.length - 2]) && parts[parts.length - 1].length === 2
    ? parts.slice(-3).join('.') : two;
}

// THE BURST AFTER A REAL LIFT (Pierre, 2 Dec 2026: "make it where it gets utilized, not where it just gets another one
// right after"). A person (or Cloudflare itself, on the same page) just cleared the check, so that site's clearance is
// fresh in the applier Chrome. For WALL_BURST_MINUTES the dispatcher scans and ranks that site's queued jobs first
// (best fit first, through every normal gate: budget, pacing gap, safety governor) and Indeed discovery searches wait,
// so the clearance is spent on applications instead of page loads. The burst ends early when the wall comes back.
const WALL_BURST_MINUTES = 20;
const WALL_LIFT_SOURCES_THAT_BURST = new Set(['botview', 'user']);
const wallHostSql = (fam) => ({
  sql: `(lower(coalesce(j.job_url, '')) LIKE ? OR lower(coalesce(j.job_url, '')) LIKE ?)`,
  args: [`%://${fam}/%`, `%.${fam}/%`],
});

function wallLifted({ site, limit = 300, source = 'unknown', waitedS = null, clicks = null, burstMinutes = WALL_BURST_MINUTES } = {}) {
  const fam = wallHostFamily(site);
  if (!fam) return { ok: false, error: 'site must be a host name like ca.indeed.com' };
  const t = now();
  const hostSql = `(lower(coalesce(j.job_url, '')) LIKE ? OR lower(coalesce(j.job_url, '')) LIKE ?)`;
  const hostArgs = [`%://${fam}/%`, `%.${fam}/%`];
  const piled = all(
    `SELECT t.id AS id FROM auto_apply_tasks t JOIN jobs j ON j.id = t.job_id
      WHERE t.state = 'awaiting_review' AND t.last_error LIKE 'pile: Cloudflare%' AND ${hostSql}
      ORDER BY t.updated_at ASC LIMIT ?`, [...hostArgs, limit]);
  for (const r of piled) {
    run(`UPDATE auto_apply_tasks SET state='queued', scheduled_at=?, walled_since=NULL, updated_at=?,
           last_error='wall lifted (' || ? || ') - back in the queue, no attempt charged' WHERE id=? AND state='awaiting_review'`,
        [t, t, fam, r.id]);
  }
  const deferred = all(
    `SELECT t.id AS id FROM auto_apply_tasks t JOIN jobs j ON j.id = t.job_id
      WHERE t.state = 'queued' AND t.scheduled_at IS NOT NULL AND t.scheduled_at > ? AND ${hostSql}
        AND NOT ${AI_LANE_ATS_URL_SQL}
      ORDER BY t.created_at ASC LIMIT ?`, [t, ...hostArgs, limit]);
  for (const r of deferred) run(`UPDATE auto_apply_tasks SET scheduled_at=?, walled_since=NULL, updated_at=? WHERE id=? AND state='queued'`, [t, t, r.id]);
  const src = String(source || 'unknown').slice(0, 20);
  const id = `wl_${crypto.randomUUID()}`;
  let burstUntil = null;
  if (WALL_LIFT_SOURCES_THAT_BURST.has(src)) {
    const mins = Math.max(1, Math.min(60, Number(burstMinutes) || WALL_BURST_MINUTES));
    burstUntil = new Date(Date.now() + mins * 60e3).toISOString();
    kvSet('wallBurst', { host: fam, until: burstUntil, liftId: id, at: t });
  }
  if (src === 'botview') kvSet('humanRelaySeenAt', t);
  wallStreakClear(fam);   // a real lift ends the back-off at once
  const num = (v) => (v === null || v === undefined || !Number.isFinite(Number(v)) ? null : Math.round(Number(v)));
  run(`INSERT INTO wall_lifts (id, host, source, at, waited_s, clicks, requeued, pulled, burst_until)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, [id, fam, src, t, num(waitedS), num(clicks), piled.length, deferred.length, burstUntil]);
  return { ok: true, host: fam, requeued: piled.length, pulledForward: deferred.length, liftId: id, burstUntil };
}

// The wall is back on a site (BotView saw it go up). Closes the open lift's window for the stats and ends its burst.
function wallUp({ site, source = 'unknown' } = {}) {
  const fam = wallHostFamily(site);
  if (!fam) return { ok: false, error: 'site must be a host name like ca.indeed.com' };
  const t = now();
  const open = get('SELECT id FROM wall_lifts WHERE host = ? AND next_wall_at IS NULL ORDER BY at DESC LIMIT 1', [fam]);
  if (open) run('UPDATE wall_lifts SET next_wall_at = ? WHERE id = ?', [t, open.id]);
  const b = kvGet('wallBurst');
  let burstEnded = false;
  if (b && b.host === fam && b.until && Date.parse(b.until) > Date.now()) { kvSet('wallBurst', { ...b, until: t, endedBy: 'wall-up' }); burstEnded = true; }
  if (String(source) === 'botview') kvSet('humanRelaySeenAt', t);
  const streak = wallStreakBump(fam);
  return { ok: true, host: fam, closedLift: open ? open.id : null, burstEnded, streak: streak.count, backoffUntil: streak.until };
}

// The burst running now, or null.
function wallBurst() {
  const b = kvGet('wallBurst');
  if (!b || !b.host || !b.until || !(Date.parse(b.until) > Date.now())) return null;
  return b;
}

// The queued tasks on the burst's site (the dispatcher scans and ranks these first), or null when no burst runs.
function wallBurstTaskIds() {
  const b = wallBurst();
  if (!b) return null;
  const h = wallHostSql(b.host);
  const rows = all(`SELECT t.id AS id FROM auto_apply_tasks t JOIN jobs j ON j.id = t.job_id
                     WHERE t.state = 'queued' AND ${h.sql}`, h.args);
  return { burst: b, ids: new Set(rows.map((r) => r.id)) };
}

// WALL BACK-OFF (Pierre's slip, 7 Dec 2026). Dad's applier met the same unpassed Indeed check 47 times in a day: the
// extension's breaker lets go after ~30 min, the next job opens the check again, waits ~12 min, times out, and the
// breaker re-arms - around the clock, with nobody there to tick it. Each wall-up that arrives with no lift since the
// last one makes the next try wait longer (on top of the breaker): 1st wall 0, 2nd 60 min, 3rd 120, 4th 240, then 360.
// A real lift (/auto-apply/wall-lifted) clears it at once. Wall-ups less than WALL_STREAK_DEDUPE_MIN apart are the
// same check seen twice (two tabs, a re-detect) and do not count again. Never touches the check itself.
const WALL_BACKOFF_STEPS_MIN = [0, 60, 120, 240, 360];
const WALL_STREAK_DEDUPE_MIN = 10;
function wallBackoffMinutes(count) {
  const n = Math.max(1, Math.floor(Number(count) || 1));
  return WALL_BACKOFF_STEPS_MIN[Math.min(n, WALL_BACKOFF_STEPS_MIN.length) - 1];
}
function wallStreakBump(fam, nowMs = Date.now()) {
  const all0 = kvGet('wallStreak') || {};
  const cur = all0[fam] || null;
  const dupe = cur && cur.lastAt && nowMs - Date.parse(cur.lastAt) < WALL_STREAK_DEDUPE_MIN * 60e3;
  const count = dupe ? cur.count : (cur ? cur.count : 0) + 1;
  const mins = wallBackoffMinutes(count);
  const until = mins > 0 ? new Date(nowMs + mins * 60e3).toISOString() : null;
  const next = { host: fam, count, firstAt: cur ? cur.firstAt : new Date(nowMs).toISOString(),
    lastAt: dupe ? cur.lastAt : new Date(nowMs).toISOString(), until: dupe ? cur.until : until, minutes: dupe ? cur.minutes : mins };
  kvSet('wallStreak', { ...all0, [fam]: next });
  return next;
}
function wallStreakClear(fam) {
  const all0 = kvGet('wallStreak') || {};
  if (!all0[fam]) return false;
  const { [fam]: _gone, ...rest } = all0;
  kvSet('wallStreak', rest);
  return true;
}
// host family -> { host, count, until, ... } for every back-off still holding now.
function wallHolds(nowMs = Date.now()) {
  const m = new Map();
  const all0 = kvGet('wallStreak') || {};
  for (const [fam, v] of Object.entries(all0)) if (v && v.until && Date.parse(v.until) > nowMs) m.set(fam, v);
  return m;
}

// SHARED INDEED LOCK (same slip). Pierre's and Dad's appliers leave the house through ONE public IP, so two lanes
// opening Indeed at once (or one opening it while the other is walled) is what Cloudflare scores. A relay on
// Server-PC posts Pierre's Indeed state here (/auto-apply/peer-lease); this lane then holds its own Indeed work while
// the peer started an Indeed job in the last windowMinutes or is walled. A lease older than PEER_LEASE_STALE_MIN is
// ignored (the relay died: work as before), and an instance that never got a lease is unaffected.
const PEER_LEASE_STALE_MIN = 10;
const PEER_LEASE_WINDOW_MIN = 25;
function peerLeaseSet({ host, lastStartAt = null, walled = false, from = 'peer' } = {}) {
  const fam = wallHostFamily(host);
  if (!fam) return { ok: false, error: 'host must be a host name like indeed.com' };
  const ls = lastStartAt && Number.isFinite(Date.parse(lastStartAt)) ? new Date(Date.parse(lastStartAt)).toISOString() : null;
  const v = { host: fam, lastStartAt: ls, walled: !!walled, from: String(from || 'peer').slice(0, 20), receivedAt: now() };
  kvSet('peerLease', { ...(kvGet('peerLease') || {}), [fam]: v });
  return { ok: true, ...v };
}
// The peer's hold on host family `fam` right now, or null.
function peerLeaseHold(fam, { windowMinutes = PEER_LEASE_WINDOW_MIN, nowMs = Date.now() } = {}) {
  const v = (kvGet('peerLease') || {})[fam];
  if (!v || !v.receivedAt || nowMs - Date.parse(v.receivedAt) > PEER_LEASE_STALE_MIN * 60e3) return null;
  if (v.walled) return { ...v, why: 'peer-walled', until: null };
  if (v.lastStartAt) {
    const until = Date.parse(v.lastStartAt) + Math.max(1, Number(windowMinutes) || PEER_LEASE_WINDOW_MIN) * 60e3;
    if (until > nowMs) return { ...v, why: 'peer-active', until: new Date(until).toISOString() };
  }
  return null;
}
function peerLeases() { return kvGet('peerLease') || {}; }

// BotView has talked to this instance lately, so a person can be reached about a bot check from the Nexus Pulse viewer.
function humanRelayActive({ withinDays = 7 } = {}) {
  const at = kvGet('humanRelaySeenAt');
  return !!(at && Date.now() - Date.parse(at) < withinDays * 864e5);
}

// What each lift bought: applications started on that site, and confirmed submissions, between the lift and the next
// wall (or now). Confirmed = the task is done with verified or confirmation-email evidence, submitted in that window.
function wallLiftStats({ days = 3, host = null } = {}) {
  const since = new Date(Date.now() - Math.max(0.1, Math.min(30, Number(days) || 3)) * 864e5).toISOString();
  const lifts = host
    ? all('SELECT * FROM wall_lifts WHERE at >= ? AND host = ? ORDER BY at ASC', [since, wallHostFamily(host) || host])
    : all('SELECT * FROM wall_lifts WHERE at >= ? ORDER BY at ASC', [since]);
  const nowIso = now();
  const trusted = (ev) => { try { const e = JSON.parse(ev || 'null'); return !!(e && (e.type === 'verified' || e.type === 'confirmation-email')); } catch { return false; } };
  return lifts.map((l) => {
    const end = l.next_wall_at || nowIso;
    const h = wallHostSql(l.host);
    const rows = all(`SELECT t.state, t.transcript, t.submission_evidence, j.submitted_at
                        FROM auto_apply_tasks t JOIN jobs j ON j.id = t.job_id
                       WHERE t.updated_at >= ? AND ${h.sql}`, [l.at, ...h.args]);
    let attempted = 0;
    let confirmed = 0;
    for (const r of rows) {
      let tr = [];
      try { tr = JSON.parse(r.transcript || '[]'); } catch { tr = []; }
      if (Array.isArray(tr) && tr.some((e) => e && e.ts >= l.at && e.ts < end && /^executor started/i.test(String(e.note || '')))) attempted++;
      if (r.state === 'done' && r.submitted_at && r.submitted_at >= l.at && r.submitted_at < end && trusted(r.submission_evidence)) confirmed++;
    }
    const anySite = get(`SELECT COUNT(*) AS n FROM auto_apply_tasks t JOIN jobs j ON j.id = t.job_id
                          WHERE t.state = 'done' AND j.submitted_at >= ? AND j.submitted_at < ?
                            AND (t.submission_evidence LIKE '%"type":"verified"%' OR t.submission_evidence LIKE '%"type":"confirmation-email"%')`, [l.at, end]);
    return {
      id: l.id, host: l.host, source: l.source, at: l.at, waitedS: l.waited_s, clicks: l.clicks,
      requeued: l.requeued, pulledForward: l.pulled, burstUntil: l.burst_until, nextWallAt: l.next_wall_at,
      minutesToNextWall: l.next_wall_at ? Math.round((Date.parse(l.next_wall_at) - Date.parse(l.at)) / 6e3) / 10 : null,
      attempted, confirmed, confirmedAnySite: (anySite && anySite.n) || 0,
    };
  });
}

// Repair PASSIVE-CAPTURE false submits: auto-apply-discovered jobs that the page
// detector stamped 'submitted' even though their auto-apply task never actually
// completed (a clicked-but-failed Easy-Apply / external flow — the "I never applied to
// that" bug). Conservative: only jobs tagged auto-apply, currently 'submitted', with at
// least one auto-apply task but NONE done/awaiting_review, and whose submit was NOT a
// manual user change. Reverts them to 'started' so the ledger is honest. Idempotent.
function reconcileFalseSubmits() {
  const rows = all(
    `SELECT j.id FROM jobs j
      WHERE j.status = 'submitted' AND j.tags LIKE '%auto-apply%'
        AND EXISTS (SELECT 1 FROM auto_apply_tasks t WHERE t.job_id = j.id)
        AND NOT EXISTS (SELECT 1 FROM auto_apply_tasks t WHERE t.job_id = j.id AND t.state IN ('done','awaiting_review'))
        AND NOT EXISTS (SELECT 1 FROM events e WHERE e.job_id = j.id AND e.type = 'status_changed' AND e.source IN ('manual','user'))`);
  for (const r of rows) {
    run("UPDATE jobs SET status='started', updated_at=? WHERE id=?", [now(), r.id]);
    recordEvent({ jobId: r.id, type: 'status_changed', source: 'system', summary: 'Reverted a false auto-apply submit (the application never actually completed)', data: {} });
  }
  return rows.length;
}

function queueAdd(jobId, { mode, force = false } = {}) {
  if (!getJob(jobId)) return null;
  // The MOST RECENT task for this job governs whether it may be (re)queued.
  const last = get('SELECT * FROM auto_apply_tasks WHERE job_id = ? ORDER BY updated_at DESC, rowid DESC LIMIT 1', [jobId]);
  if (last) {
    // Discovery path: only ever queues a BRAND-NEW job. Any existing task (in-flight,
    // genuine intake, already applied, OR a transient failure) is left to the retry /
    // intake systems (retryStaleQueue, queueRetryParked). This is the fix for the
    // starvation bug: a transient failure misfiled as awaiting_input used to block
    // re-queue forever, so a saturated search space zeroed out the whole queue.
    if (!force) return null;
    // force = manual "queue this job": re-attempt unless it's genuinely in flight.
    const inFlight = ['queued', 'scheduled', 'running', 'awaiting_review'].includes(last.state);
    if (inFlight) return rowToTask(last);
    if (last.state !== 'done') {
      run("UPDATE auto_apply_tasks SET state='queued', last_error=NULL, park_reason=NULL, pending_questions=NULL, handoff_token=NULL, submission_evidence=NULL, updated_at=? WHERE id=?", [now(), last.id]);
      return rowToTask(get('SELECT * FROM auto_apply_tasks WHERE id=?', [last.id]));
    }
    // already applied (done) + force → fall through and create a fresh task.
  }
  const id = uid('task');
  const ts = now();
  run(`INSERT INTO auto_apply_tasks (id, job_id, state, mode, created_at, updated_at)
       VALUES (?, ?, 'queued', ?, ?, ?)`,
      [id, jobId, mode === 'auto' ? 'auto' : 'review', ts, ts]);
  return rowToTask(get('SELECT * FROM auto_apply_tasks WHERE id = ?', [id]));
}

function queuePatch(id, { state, scheduledAt, lastError, transcriptAppend, attemptsDelta, selfHealDelta, mode, parkReason, pendingQuestions, applyRoute, routeState, submissionEvidence, handoffToken }) {
  const cur = get('SELECT * FROM auto_apply_tasks WHERE id = ?', [id]);
  if (!cur) return null;
  if (state && !QUEUE_STATES.has(state)) return null;
  let nextState = state || cur.state;
  let nextError = lastError !== undefined ? lastError : cur.last_error;
  let nextParkReason = parkReason !== undefined ? parkReason : cur.park_reason;
  let nextPending = pendingQuestions !== undefined ? (pendingQuestions || []).slice(0, 40) : safeParse(cur.pending_questions, []);
  let nextEvidence = submissionEvidence !== undefined ? submissionEvidence : safeParse(cur.submission_evidence, null);

  // Terminal-state integrity is enforced at the storage boundary. Executors can be
  // interrupted or old extension versions can omit fields, but the ledger must never
  // contain an unexplained failure, a fake user-wait, or an unproven submission.
  // A SUBMITTED APPLICATION CANNOT BECOME UNSUBMITTED. If the row already carries VERIFIED
  // evidence, no later patch may move it off 'done'. The rule below already guards the opposite
  // direction (done without evidence gets downgraded); this is the missing half.
  //
  // Live 2026-07-20: pausing auto-apply patched in-flight rows to 'skipped', and a recovery script
  // requeued rows by their skip reason — between them, 5 real applications (dcbel Inc, Intégral,
  // Systematix, Farber, one smartapply) were rewritten from 'done' to 'skipped'. The submissions
  // had happened; only the ledger was wrong, so the day read 50 instead of 55 and those employers
  // could have been re-applied to. Enforcing it HERE covers every caller — the executor's cancel(),
  // background's teardown reconcile, maintenance scripts, and anything written later — instead of
  // trusting each one to remember.
  //
  // Deliberately narrow: only `type:"verified"` evidence (the R1-proven markers) is protected, and
  // only against leaving 'done'. Everything else patches normally.
  if (nextState && nextState !== 'done' && cur.state === 'done') {
    let proven = false;
    try {
      const ev = safeParse(cur.submission_evidence, null);
      proven = !!(ev && ev.type === 'verified');
    } catch { proven = false; }
    if (proven) {
      const attempted = nextState;
      nextState = 'done';
      nextError = null;
      nextParkReason = null;
      // Keep whatever the caller wanted to record — transcriptAppend accepts an array — so the
      // refusal is added to the history rather than erasing why the patch was attempted.
      const refusal = {
        kind: 'recovery',
        note: `refused to move a VERIFIED submission out of done (attempted → ${attempted}) — the application was already sent`,
      };
      transcriptAppend = transcriptAppend
        ? (Array.isArray(transcriptAppend) ? [...transcriptAppend, refusal] : [transcriptAppend, refusal])
        : refusal;
    }
  }
  if (nextState === 'failed' && !String(nextError || '').trim()) nextError = 'auto-apply failed without a diagnostic';
  if (nextState === 'skipped' && !String(nextError || '').trim()) {
    // Derive an HONEST reason instead of the opaque fallback. A skip with no diagnostic is almost
    // always a user/teardown STOP — cancel() records a "stopped by …" transcript note even when an
    // older extension omits the lastError field. Reading it here makes the dashboard + doctor show
    // "stopped by you" for a deliberate pause instead of the alarming "skipped without a diagnostic".
    const trail = `${transcriptAppend ? JSON.stringify(transcriptAppend) : ''} ${String(cur.transcript || '').slice(-800)}`.toLowerCase();
    //
    // AND KEEP A FRAGMENT, BECAUSE THE TRANSCRIPT IS ABOUT TO BE DELETED.
    //
    // maintenance.transcriptClearDays is 3: the transcript of every terminal task is nulled after
    // three days. So a skip that says only "without a diagnostic" is permanently undiagnosable
    // from that point on. Live 2026-09-06: 59 such tasks, every one with an empty transcript, all
    // beyond recovery.
    //
    // The trail still exists HERE, at the moment the reason is written, and last_error is not
    // pruned. Carrying 140 characters of it across costs nothing and is the difference between
    // "we can find out" and "that is gone". An empty trail is itself worth recording: it says the
    // skip arrived carrying nothing, which points at the reporter rather than the run.
    const tail = trail.replace(/\s+/g, ' ').trim().slice(-140);
    nextError = /stopped (?:from dashboard|by )|auto-apply (?:stopped|paused)|user[- ]?stop|\bcancell?ed\b/.test(trail)
      ? 'stopped by you (auto-apply was paused)'
      : (tail
        ? `auto-apply skipped without a diagnostic — trail: ${tail}`
        : 'auto-apply skipped without a diagnostic (and no transcript either)');
  }
  if ((nextState === 'awaiting_input' || nextState === 'parked') && !nextPending.some((q) => q && String(q.question || q.reason || '').trim())) {
    nextState = 'failed';
    nextError = String(nextError || nextParkReason || 'user-wait state had no actionable question');
    nextParkReason = null;
    nextPending = [];
  }
  if (nextState === 'done' && !nextEvidence) {
    // The evidence object can be lost in transit: the executor's evidence-bearing task-progress
    // PATCH is fire-and-forget and gets dropped when the apply tab is torn down right after a
    // verified submit, leaving only background's STATE-ONLY reconcile — which would downgrade a
    // genuinely VERIFIED submission. Before downgrading, try to RECOVER the evidence from the
    // transcript (already persisted by earlier task-progress writes): the executor logs its R1
    // post-click verdict there and ONLY for trustworthy reasons. If found, the submit was proven
    // → keep it `done`. Otherwise (no trustworthy marker) downgrade for honest human re-verify.
    const recovered = recoverVerifiedEvidenceFromTranscript(cur.transcript);
    if (recovered) {
      nextEvidence = recovered;
    } else {
      nextState = 'awaiting_review';
      nextError = 'submit was reported without confirmation evidence — please verify';
    }
  }
  // FIX 2: a VERIFIED done must carry NO contradictory failure text. An earlier retry attempt
  // on this row commonly left a stale last_error ("submit was reported without confirmation —
  // please confirm") / park_reason / pending_questions, so a genuinely verified submission
  // LOOKED unconfirmed/false. When a done lands with TRUSTWORTHY evidence (the R1 `verified`
  // type or the genuine `confirmation`/`confirmed` modal-close — NOT the legacy static
  // `success-signal`), null out the stale failure fields. This NEVER weakens the guard above
  // (an evidence-LESS done is still downgraded to awaiting_review first); it only cleans a
  // contradictory error off a done that IS trustworthy. Defensive mirror of the executor's
  // own done report (which now sets lastError:null at the source).
  if (nextState === 'done' && isTrustworthyEvidence(nextEvidence)) {
    nextError = null; nextParkReason = null; nextPending = [];
  }
  const transcript = safeParse(cur.transcript, []);
  if (transcriptAppend) {
    const items = Array.isArray(transcriptAppend) ? transcriptAppend : [transcriptAppend];
    for (const it of items) transcript.push({ ts: now(), ...((typeof it === 'object') ? it : { note: String(it) }) });
  }
  // Cap the stored transcript: last 200 entries AND ≤32KB serialized, so one pathological run can't
  // bloat the row. Transcripts were the single biggest DB hog (perf audit v11.82.0). Keep ≥1 entry.
  let trTrim = transcript.slice(-200);
  let trJson = JSON.stringify(trTrim);
  while (trJson.length > 32768 && trTrim.length > 1) { trTrim = trTrim.slice(1); trJson = JSON.stringify(trTrim); }
  // walled_since: the moment a queued task was first pushed into the future (a host wall, the breaker). Kept while it is
  // handed out and walled again, cleared when it is let go now or ends; expireWalledTasks ages walls from it.
  const nextScheduled = scheduledAt !== undefined ? scheduledAt : cur.scheduled_at;
  const deferred = nextState === 'queued' && !!nextScheduled && Date.parse(nextScheduled) > Date.now() + 60 * 1000;
  const nextWalledSince = deferred ? (cur.walled_since || now())
    : (nextState === 'scheduled' || nextState === 'running' || (nextState === 'queued' && scheduledAt === undefined)) ? (cur.walled_since || null)
    : null;
  run(`UPDATE auto_apply_tasks SET
       state = ?, mode = ?, scheduled_at = ?, attempts = attempts + ?, self_heal_count = self_heal_count + ?, last_error = ?,
       transcript = ?, park_reason = ?, pending_questions = ?, apply_route = COALESCE(?, apply_route),
       route_state = COALESCE(?, route_state), submission_evidence = ?, handoff_token = ?,
       walled_since = ?, updated_at = ? WHERE id = ?`,
      [nextState,
       mode || cur.mode,
       nextScheduled,
       attemptsDelta || 0,
       selfHealDelta || 0,
       nextError,
       trJson,
       nextParkReason,
       JSON.stringify(nextPending),
       (applyRoute !== undefined && applyRoute !== null) ? String(applyRoute) : null,
       (routeState !== undefined && routeState !== null) ? String(routeState) : null,
       nextEvidence ? JSON.stringify(nextEvidence) : null,
       handoffToken !== undefined ? handoffToken : cur.handoff_token,
       nextWalledSince,
       now(), id]);
  return rowToTask(get('SELECT * FROM auto_apply_tasks WHERE id = ?', [id]));
}

// ---- self-healing intake ----
// Distinct outstanding questions across all parked tasks, dropping any the
// knowledge base can now answer (so the intake only asks what's truly missing).
// Request-scoped snapshot of a profile's learned memory (qa + profile_fields) so the parked/needs-you
// queue resolves dozens of pending questions with ONE load per table instead of a DB round-trip AND a
// fuzzy full-scan per question. Lazily loads per profile id; a norm-keyed Map serves the exact hit,
// the row list the fuzzy fallback. A single request's data doesn't change under it, so a snapshot is
// safe. Pass the returned object as the `cache` arg to profileFieldLookup/qaLookup.
// TOKENS ARE PART OF THE CACHE, and that is the whole point of this function.
//
// Both fuzzy lookups score a question against every stored row by intersecting word sets. The
// rows were already cached; the TOKEN SETS were not, so `new Set(r.key_norm.split(' '))` ran once
// per row PER QUESTION. On Pierre's laptop that is 2,744 profile fields and a comparable qa table,
// against ~150 outstanding questions — on the order of a million Set allocations to answer one
// request. Measured cost of GET /auto-apply/needs-you: 1,566 ms, and the Applications page awaits
// it alongside the job list, so the whole screen waited on it.
//
// Splitting once per row, here, makes the inner loop a plain set-intersection. Attached
// NON-ENUMERABLE so `{ ...row }` in the callers cannot leak it into an API response.
function tokenize(text) {
  return new Set(String(text || '').split(' ').filter(Boolean));
}
function withTokens(rows, col) {
  for (const r of rows) {
    Object.defineProperty(r, '__tok', { value: tokenize(r[col]), enumerable: false, configurable: true });
  }
  return rows;
}

function makeMemoryCache() {
  const qaByPid = new Map();
  const pfByPid = new Map();
  return {
    qa(pid) {
      if (!qaByPid.has(pid)) {
        const rows = withTokens(all('SELECT * FROM qa WHERE profile_id = ?', [pid]), 'question_norm');
        qaByPid.set(pid, { rows, byNorm: new Map(rows.map((r) => [r.question_norm, r])) });
      }
      return qaByPid.get(pid);
    },
    pf(pid) {
      if (!pfByPid.has(pid)) {
        const rows = withTokens(all('SELECT * FROM profile_fields WHERE profile_id = ?', [pid]), 'key_norm');
        pfByPid.set(pid, { rows, byNorm: new Map(rows.map((r) => [r.key_norm, r])) });
      }
      return pfByPid.get(pid);
    },
  };
}

// Batch job_id -> source in ONE (chunked) query, replacing the getJob()-per-parked-task N+1 — each
// getJob() was a SELECT * (incl. the ~1.5KB description) + an annotateAutoApply query, and these queue
// callers only ever needed the source to resolve a profile id.
function jobSourcesFor(jobIds) {
  const ids = [...new Set((jobIds || []).filter(Boolean))];
  const out = {};
  for (let i = 0; i < ids.length; i += 400) {
    const chunk = ids.slice(i, i + 400);
    for (const r of all(`SELECT id, source FROM jobs WHERE id IN (${chunk.map(() => '?').join(',')})`, chunk)) out[r.id] = r.source;
  }
  return out;
}

// "AI RESCUE" IS NOT A QUESTION, AND IT IS A THIRD OF THE QUEUE.
//
// executor.js parks the literal string 'AI rescue' as a last resort, when its AI rescue could not
// name a field and no required field had an answerable label. That was a deliberate choice: a row
// the user cannot answer is still a signal that the job needs attention, and dropping it would let
// the task retry-loop silently. Fair. But measured on the laptop 2026-09-05, 114 of 334 parked
// tasks carry it, and for 91 of them it is the ONLY parked question. So a third of the needs-you
// queue was a row Pierre could look at and do nothing about.
//
// The information was never actually missing. Every one of those 114 stores a `reason` written by
// the model, and every one says exactly what is wanted:
//     'A required field is ungroundable from the provided facts: "how did you hear about this
//      position?" ... the listed options do not include Indeed.'
//     "The page has a required driver's license question, but the candidate profile/resume does
//      not state whether Pierre has a valid driver's licence."
// The queue just showed the marker instead of the reason.
//
// Worse in queueParkedQuestions, which dedupes on the normalized question: 114 different questions
// collapsed to ONE key, so 113 were invisible and answering the survivor would have written an
// answer filed under "AI rescue" into the bank.
//
// So both read paths present the reason. A quoted question inside it is used verbatim when there
// is one (10% of them); otherwise the reason prose stands as the question, which is still a thing
// he can read and act on. Nothing is written back: this is presentation, the stored row is
// untouched, and the marker survives on the object as `rescueMarker` for anything that needs it.
const RESCUE_MARKER = 'AI rescue';
const RESCUE_QUOTED_RX = /["\u201c'`]([^"\u201c\u201d'`]{8,180}\?)["\u201d'`]/;
function humanizeRescueQuestion(q) {
  if (!q || String(q.question || '').trim() !== RESCUE_MARKER) return q;
  const reason = String(q.reason || '').replace(/\s+/g, ' ').trim();
  if (!reason) return q;                       // nothing to say: leave the marker rather than blank it
  const m = reason.match(RESCUE_QUOTED_RX);
  return { ...q, question: (m ? m[1] : reason).trim(), rescueMarker: true };
}

function queueParkedQuestions() {
  const out = [];
  const seen = new Set();
  const cache = makeMemoryCache();
  const tasks = all("SELECT * FROM auto_apply_tasks WHERE state = 'parked'").map(rowToTask);
  const srcByJob = jobSourcesFor(tasks.map((t) => t.jobId));
  for (const t of tasks) {
    const pid = resolveProfileId(srcByJob[t.jobId]);   // check against THIS job's profile memory
    for (const raw of t.pendingQuestions || []) {
      const q = humanizeRescueQuestion(raw);
      if (!q || !q.question) continue;
      if (isJunkQuestionText(q.question)) continue;   // not a question — never ask it (see isJunkQuestionText)
      const key = normalizeQuestion(q.question);
      if (!key || seen.has(key)) continue;
      // already learned it (for this job's profile)? then it's not outstanding.
      if (profileFieldLookup(pid, q.question, cache) || qaLookup(pid, q.question, cache)) continue;
      seen.add(key);
      out.push({ question: q.question, fieldType: q.fieldType || 'text', options: q.options || null, reason: q.reason || 'missing answer', taskId: t.id, jobId: t.jobId });
    }
  }
  return out;
}

// Tasks that need the USER to act — surfaced in the Applications page so they can be
// finished there: parked / awaiting_input (a missing answer) and awaiting_review
// (a review-mode stop). Each carries its job + the still-outstanding questions (filtered
// through the same profile-memory check as queueParkedQuestions, so we never re-ask what
// the profile already knows).
function queueNeedsYou() {
  const rows = all(
    `SELECT t.*, j.title AS _title, j.company AS _company, j.source AS _src, j.job_url AS _url, j.status AS _status
       FROM auto_apply_tasks t JOIN jobs j ON j.id = t.job_id
      WHERE t.state IN ('parked', 'awaiting_input', 'awaiting_review')
      ORDER BY t.updated_at DESC LIMIT 100`);
  const cache = makeMemoryCache();
  return rows.map((r) => {
    const tk = rowToTask(r);
    const pid = resolveProfileId(r._src);
    const questions = (tk.pendingQuestions || []).map(humanizeRescueQuestion).filter((q) => q && q.question
      && !isJunkQuestionText(q.question)     // not a question — never put it in the needs-you queue
      && !profileFieldLookup(pid, q.question, cache) && !qaLookup(pid, q.question, cache));
    return {
      taskId: tk.id, jobId: tk.jobId, state: tk.state, route: tk.applyRoute || null,
      reason: tk.lastError || tk.parkReason || '',
      title: r._title || '', company: r._company || '', source: r._src || '',
      jobUrl: r._url || '', jobStatus: r._status || '',
      questions, updatedAt: tk.updatedAt,
    };
  });
}

// Re-check every parked task; if its profile's memory now answers ALL its pending
// questions, flip it back to 'queued' so the next paced tick retries it.
function queueRetryParked() {
  let requeued = 0;
  const cache = makeMemoryCache();
  const tasks = all("SELECT * FROM auto_apply_tasks WHERE state = 'parked'").map(rowToTask);
  const srcByJob = jobSourcesFor(tasks.map((t) => t.jobId));
  for (const t of tasks) {
    const pid = resolveProfileId(srcByJob[t.jobId]);
    const pend = t.pendingQuestions || [];
    // UI noise cannot block a retry. A combobox's screen-reader help ("1 result available.Use Up
    // and Down…") is not a question, so memory can never "answer" it — and because this filter
    // required stillMissing to reach ZERO, a single junk string pinned the whole task in 'parked'
    // FOREVER. Live 2026-08-09: parks reading "needs 5 answer(s)" where memory already answered
    // four and the fifth was scraped screen-reader text. Those are recoverable applications, not
    // questions for Pierre. New junk stopped at source in v11.90.12; this releases the backlog.
    const stillMissing = pend.filter((q) => q && q.question
      && !isJunkQuestionText(q.question)
      && !profileFieldLookup(pid, q.question, cache) && !qaLookup(pid, q.question, cache));
    // A PARK THAT RECORDS NO QUESTION CANNOT BE ANSWERED BY ANYBODY.
    //
    // Live on the laptop 2026-09-05: 15 tasks parked with a reason reading "needs 1 answer(s)" or
    // "needs 2 answer(s)" and pending_questions EMPTY. The question list was lost between the
    // executor detecting it and the park being written. Pierre cannot answer a question nobody
    // recorded, the agent cannot either, and the rescue above never fires because it requires
    // pend.length to be non-zero. So they sit in the needs-you queue for ever, looking like work
    // that is waiting on him.
    //
    // The honest recovery is a retry: put it back in the queue so the executor rediscovers what it
    // actually needs. Bounded by the same rescue counter, so a task that keeps losing its questions
    // stops after MAX_PARK_RESCUES and stays parked rather than looping.
    const claimsAnswers = /needs \d+ answer/i.test(String(t.parkReason || ''));
    if (!pend.length && claimsAnswers) {
      if ((Number(t.rescueCount) || 0) >= MAX_PARK_RESCUES) continue;
      run(
        "UPDATE auto_apply_tasks SET state = 'queued', park_reason = NULL, pending_questions = NULL, rescue_count = rescue_count + 1, updated_at = ? WHERE id = ?",
        [now(), t.id],
      );
      requeued++;
      continue;
    }

    if (pend.length && stillMissing.length === 0) {
      // BOUNDED. Without this the rescue is a hot loop: requeue clears park_reason,
      // pending_questions AND the failure record, so the attempts cap can never bite, the task
      // parks again on the same unfixable condition, and the watchdog rescues it 60 seconds later.
      // Live 2026-08-11: 2-3 rescues/minute for 24h against three Greenhouse jobs that answer 401
      // "User is not logged in" — memory could satisfy their questions, so the rescue always fired,
      // but the questions were never why they failed. It spent the entire Indeed apply budget on
      // claims that stranded and submitted nothing at all.
      //
      // After MAX_PARK_RESCUES the task STAYS parked, which is the honest outcome: it surfaces in
      // the needs-you queue for a human instead of silently consuming the account's daily budget.
      if ((Number(t.rescueCount) || 0) >= MAX_PARK_RESCUES) continue;
      // AN ANSWER THE EXECUTOR ALREADY HAD IS NOT A REASON TO TRY AGAIN.
      //
      // Live on Server-PC 2026-12-04: an Indeed job (Medfar) parked on "How many years of
      // experience do you have with C#?" (asked in French and English). Memory "answered" it, so
      // this rescue requeued it. The executor could not use that answer, parked on the same
      // question, and was rescued again. Every lap took one of Indeed's 3 slots an hour while
      // fresh, answerable jobs waited behind it.
      //
      // So after the first rescue, a task goes back in line only when every question it parked on
      // has an answer saved AFTER that park: Pierre answered it, or memory learned it since. An
      // answer that was already there when it parked has been tried and did not help. Indeed jobs
      // need the new answer even the first time, because Indeed slots are the scarce budget.
      // Without a newer answer the task stays parked, in the needs-you queue, for Pierre.
      const firstRescue = (Number(t.rescueCount) || 0) === 0;
      const scarce = srcByJob[t.jobId] === 'indeed';
      if (!firstRescue || scarce) {
        const parkedAt = Date.parse(t.updatedAt || '') || 0;
        const answeredAt = (q) => {
          const hit = profileFieldLookup(pid, q.question, cache) || qaLookup(pid, q.question, cache);
          return Date.parse((hit && (hit.updatedAt || hit.updated_at || hit.createdAt || hit.created_at)) || '') || 0;
        };
        const real = pend.filter((q) => q && q.question && !isJunkQuestionText(q.question));
        if (real.length && !real.every((q) => answeredAt(q) > parkedAt)) continue;
      }
      run(
        "UPDATE auto_apply_tasks SET state = 'queued', park_reason = NULL, pending_questions = NULL, rescue_count = rescue_count + 1, updated_at = ? WHERE id = ?",
        [now(), t.id],
      );
      requeued++;
    }
  }
  return requeued;
}

// Intake: the user answered a parked question. Save it into the memory of EVERY
// profile that has a parked task asking it (so each of those tasks can retry),
// or the default profile if none match.
function saveIntakeAnswer({ question, value, fieldType }) {
  if (!question || value == null || String(value).trim() === '') return 0;
  const key = normalizeQuestion(question);
  const pids = new Set();
  const tasks = all("SELECT * FROM auto_apply_tasks WHERE state = 'parked'").map(rowToTask);
  const srcByJob = jobSourcesFor(tasks.map((t) => t.jobId));
  for (const t of tasks) {
    if ((t.pendingQuestions || []).some((q) => q && q.question && normalizeQuestion(q.question) === key)) {
      pids.add(resolveProfileId(srcByJob[t.jobId]));
    }
  }
  if (!pids.size) pids.add(ensureDefaultProfileId());
  let n = 0;
  for (const pid of pids) { try { if (profileFieldUpsert({ profileId: pid, question, value, fieldType, fromUser: true, confidence: 1 })) n++; } catch {} }
  return n > 0 ? 1 : 0;
}

function queueDelete(id) {
  return (run('DELETE FROM auto_apply_tasks WHERE id = ?', [id])?.changes ?? 0) > 0;
}

function queueRunStats() {
  const dayAgo = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
  const hourAgo = new Date(Date.now() - 3600 * 1000).toISOString();
  const doneDay = get(
    `SELECT COUNT(*) AS n FROM auto_apply_tasks WHERE state IN ('done','awaiting_review') AND updated_at >= ?`,
    [dayAgo]).n;
  const doneHour = get(
    `SELECT COUNT(*) AS n FROM auto_apply_tasks WHERE state IN ('done','awaiting_review') AND updated_at >= ?`,
    [hourAgo]).n;
  // SOFT DAILY CAP (anti-ban): EVERY apply DISPATCH in the rolling 24h — submits
  // (done/awaiting_review) PLUS attempts that reached a terminal outcome (failed/skipped/
  // parked/awaiting_input). Whole-session shaping: a marathon of failed attempts is just as
  // much a throttle/ban signal as successes, so both count toward the cap.
  const dispatchedDay = get(
    `SELECT COUNT(*) AS n FROM auto_apply_tasks
     WHERE state IN ('done','awaiting_review','failed','skipped','parked','awaiting_input')
       AND updated_at >= ?
       AND COALESCE(last_error,'') NOT LIKE 'skipped early:%'   -- retired before dispatch (v11.161.0): no tab was opened
       AND COALESCE(last_error,'') NOT LIKE 'filtered:%'        -- intake / pre-dispatch filter: no tab
       AND COALESCE(last_error,'') NOT LIKE 'retired %'         -- bulk backlog clean-ups (3 Dec): no tab
       AND COALESCE(last_error,'') NOT LIKE 'duplicate role:%'`, // lane-partition rule 7: no tab. Measured 3 Dec: Dad stopped at 150/150 with 46 rows that never opened a tab
    [dayAgo]).n;
  const lastRun = get(
    `SELECT MAX(updated_at) AS t FROM auto_apply_tasks WHERE state IN ('done','awaiting_review','failed')`).t;
  // Last START (scheduled_at) — the gap between applications is paced from when
  // the previous one *began*, not finished, so a self-driving serial loop and a
  // parallel pool both space their launches correctly without stalling.
  const lastStart = get(
    `SELECT MAX(scheduled_at) AS t FROM auto_apply_tasks WHERE scheduled_at IS NOT NULL`).t;
  return { doneDay, doneHour, dispatchedDay, lastRun, lastStart };
}

// PER-SITE start clock (parallel pacing). taskSiteKey is a JS classifier (not a column),
// so we compute the most-recent scheduled_at PER siteKey over a short recent window in JS.
// Used by queueNext so concurrency>1 paces starts WITHIN a site (anti-throttle) while letting
// DIFFERENT sites start immediately — instead of a single global clock that re-serializes the
// whole pool. Bounded scan (default 30 min) keeps it cheap; the gap is only minutes wide.
function lastStartBySiteKey({ minutes = 30 } = {}) {
  const since = new Date(Date.now() - Math.max(1, minutes) * 60000).toISOString();
  const rows = all(
    `SELECT t.scheduled_at AS s, j.source AS source, j.job_url AS job_url
       FROM auto_apply_tasks t JOIN jobs j ON j.id = t.job_id
      WHERE t.scheduled_at IS NOT NULL AND t.scheduled_at >= ?`, [since]);
  const m = {};
  for (const r of rows) {
    const k = taskSiteKey({ source: r.source, job_url: r.job_url });
    if (!k) continue;
    if (!m[k] || r.s > m[k]) m[k] = r.s;
  }
  return m;
}

// ============================================================
// LinkedIn Easy Apply daily cap (~50/24h) — detect, cool down, pivot.
// The executor reports `easyapply-limit` when LinkedIn shows its limit modal; the
// server then sets a cooldown so queueNext skips Easy-Apply jobs (but keeps dispatching
// external/company-site ones) until it expires. We also LEARN the per-account threshold
// by recording how many Easy-Apply submissions landed in the rolling 24h when we hit it,
// keeping the MAX ever observed as the best estimate of the real cap.
// ============================================================

// Rolling-24h count of Easy-Apply submissions that reached a terminal "submitted" state.
// Easy-Apply = apply_route 'easy-apply' OR (route unknown AND the job is a LinkedIn source).
function easyApplySubmitted24h() {
  const dayAgo = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
  const r = get(
    `SELECT COUNT(*) AS n FROM auto_apply_tasks t LEFT JOIN jobs j ON j.id = t.job_id
     WHERE t.state IN ('done','awaiting_review') AND t.updated_at >= ?
       AND (t.apply_route = 'easy-apply'
            OR (t.apply_route IS NULL AND LOWER(COALESCE(j.source,'')) = 'linkedin'))`,
    [dayAgo]);
  return r ? r.n : 0;
}

// How long an EXPLICIT "easyapply-limit" from LinkedIn outranks the local early-reset heuristic.
// See easyApplyCooledDown() for why this exists.
const EARLY_RESET_BLACKOUT_MS = 60 * 60 * 1000;

function setEasyApplyCooldown({ hours = 24 } = {}) {
  const until = new Date(Date.now() + Math.max(0, hours) * 3600 * 1000).toISOString();
  kvSet('easyApplyLimitUntil', until);
  // Remember WHEN LinkedIn last actually refused us, not just when the timer would expire.
  kvSet('easyApplyLimitSeenAt', Date.now());
  // Learn the threshold: record the count we'd reached when the cap hit, keeping the MAX
  // ever observed (it may not be exactly 50, and it's per-account).
  const submitted = easyApplySubmitted24h();
  const prev = Number(kvGet('easyApplyObservedLimit')) || 0;
  const observed = Math.max(prev, submitted);
  if (observed > 0) kvSet('easyApplyObservedLimit', observed);
  return { until, observedLimit: observed, submitted24h: submitted };
}

// Every address that IS the user, for inbound/outbound detection (see email-direction.js).
// Sourced from what the app already knows rather than a new setting nobody would fill in: the
// harvested profile fields (autofill has written the user's email into dozens of forms, so it is
// reliably there) plus any connected mailbox. Deduped and canonicalised by the caller.
function selfEmailAddresses() {
  const out = new Set();
  try {
    for (const r of all(
      `SELECT DISTINCT value FROM profile_fields
        WHERE value LIKE '%@%.%' AND (key_norm LIKE '%email%' OR label LIKE '%email%' OR label LIKE '%mail%')`,
    )) {
      const v = String(r.value || '').trim().toLowerCase();
      if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) out.add(v);
    }
  } catch {}
  try {
    for (const acct of (kvGet('emailAccounts') || [])) {
      const v = String(acct && (acct.user || acct.email) || '').trim().toLowerCase();
      if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) out.add(v);
    }
  } catch {}
  return [...out];
}

// ---- email triage ledger -----------------------------------------------------------------------
// "Did we look at this one?" must be answerable for every single email. These four functions are
// the whole contract: record a decision, read the decisions, and — the important one — list what
// has NO decision yet, which is the only honest definition of "not yet considered".

function triageRecord({ emailId, route, category, reason, decidedBy, confidence = 0 }) {
  if (!emailId) return null;
  const at = new Date().toISOString();
  run(
    `INSERT INTO email_triage (email_id, route, category, reason, decided_by, confidence, at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(email_id) DO UPDATE SET
       route=excluded.route, category=excluded.category, reason=excluded.reason,
       decided_by=excluded.decided_by, confidence=excluded.confidence, at=excluded.at`,
    [emailId, String(route), category || null, reason || null, String(decidedBy || 'rules'), Number(confidence) || 0, at],
  );
  return { emailId, route, category, reason, decidedBy, confidence, at };
}

// Emails with NO triage row. This is the backlog, and it is the number that says whether the
// pipeline is actually thorough — not how many it classified, but how many it never reached.
function triageUnreviewed({ limit = 500 } = {}) {
  return all(
    `SELECT e.id, e.subject, e.body, e.snippet, e.from_name AS fromName, e.from_addr AS fromAddr,
            e.sent_at AS sentAt, e.category, e.matched_job_id AS matchedJobId
       FROM emails e
       LEFT JOIN email_triage t ON t.email_id = e.id
      WHERE t.email_id IS NULL
      ORDER BY e.sent_at DESC
      LIMIT ?`,
    [Math.max(1, Number(limit) || 500)],
  );
}

// Everything routed to 'escalate' and not yet decided by the model — the queue Sonnet works through.
function triagePendingEscalations({ limit = 200 } = {}) {
  return all(
    `SELECT e.id, e.subject, e.body, e.snippet, e.from_name AS fromName, e.from_addr AS fromAddr,
            e.sent_at AS sentAt, e.category, e.matched_job_id AS matchedJobId
       FROM emails e
       JOIN email_triage t ON t.email_id = e.id
      WHERE t.route = 'escalate' AND t.decided_by <> 'sonnet'
      ORDER BY e.sent_at DESC
      LIMIT ?`,
    [Math.max(1, Number(limit) || 200)],
  );
}

// APPLY THE VERDICTS. Triage that only fills a ledger is a nicer way of missing things — the 12
// rejections, 7 assessments and 6 interviews Sonnet found were still sitting in a table while every
// one of those applications showed its old stage.
//
// Reuses the existing elevation rules exactly (gmailStatusFromCategory, forward-only, never touch a
// terminal job) so an email-driven stage change means the same thing however it was classified.
// Three things stop it doing damage:
//   • OUTBOUND mail never elevates — Pierre replying to a rejection is not the employer rejecting
//     him twice, and a quoted rejection in his own reply must not be read as news.
//   • Only confident verdicts count. A model that says "rejection, 0.4" is a question, not news.
//   • Forward-only, and terminal jobs are left alone, exactly as the Gmail path already behaves.
function applyTriageVerdicts({ minConfidence = 0.7, selfAddresses = [] } = {}) {
  const direction = require('./email-direction');
  const rows = all(
    `SELECT t.email_id, t.category, t.confidence, e.matched_job_id AS jobId, e.from_addr AS fromAddr,
            e.subject, e.match_source AS matchSource
       FROM email_triage t
       JOIN emails e ON e.id = t.email_id
      WHERE t.decided_by = 'sonnet' AND e.matched_job_id IS NOT NULL`,
  );
  const applied = [];
  const skipped = { outbound: 0, lowConfidence: 0, unmatchedSource: 0, noChange: 0 };
  for (const r of rows) {
    if (!direction.canElevate(direction.directionOf(r, selfAddresses))) { skipped.outbound++; continue; }
    if ((Number(r.confidence) || 0) < minConfidence) { skipped.lowConfidence++; continue; }
    if (r.matchSource !== 'auto' && r.matchSource !== 'manual') { skipped.unmatchedSource++; continue; }
    const st = gmailStatusFromCategory(r.category);
    if (!st) { skipped.noChange++; continue; }
    const job = getJob(r.jobId);
    if (!job || TERMINAL.has(job.status)) { skipped.noChange++; continue; }
    if ((STATUS_ORDER[st] || 0) <= (STATUS_ORDER[job.status] || 0)) { skipped.noChange++; continue; }
    patchJob(r.jobId, { status: st });
    recordEvent({
      jobId: r.jobId,
      type: 'status',
      source: 'email-triage',
      summary: `stage moved to ${st} — email triage read "${String(r.subject || '').slice(0, 80)}"`,
      data: { emailId: r.email_id, category: r.category, confidence: r.confidence, from: job.status, to: st },
    });
    applied.push({ jobId: r.jobId, from: job.status, to: st, category: r.category, subject: r.subject });
  }
  return { applied, skipped };
}

// High-value verdicts with NO application behind them. A rejection or interview the matcher could
// not tie to a job is not noise — it is the matcher missing something, and it is the one class of
// finding that should reach a human rather than a counter.
function triageOrphans({ limit = 100, selfAddresses = [] } = {}) {
  const direction = require('./email-direction');
  const rows = all(
    `SELECT t.email_id AS id, t.category, t.confidence, t.reason,
            e.subject, e.from_name AS fromName, e.from_addr AS fromAddr, e.sent_at AS sentAt
       FROM email_triage t
       JOIN emails e ON e.id = t.email_id
      WHERE t.category IN ('offer','interview','assessment','rejection')
        AND e.matched_job_id IS NULL
      ORDER BY e.sent_at DESC
      LIMIT ?`,
    [Math.max(1, Number(limit) || 100)],
  );
  return rows.filter((r) => direction.canElevate(direction.directionOf(r, selfAddresses)));
}

function triageCoverage() {
  const total = Number(get('SELECT COUNT(*) AS n FROM emails')?.n) || 0;
  const reviewed = Number(get('SELECT COUNT(*) AS n FROM email_triage')?.n) || 0;
  const byRoute = {};
  for (const r of all('SELECT route, COUNT(*) AS n FROM email_triage GROUP BY route')) byRoute[r.route] = Number(r.n) || 0;
  const byDecider = {};
  for (const r of all('SELECT decided_by, COUNT(*) AS n FROM email_triage GROUP BY decided_by')) byDecider[r.decided_by] = Number(r.n) || 0;
  const pendingAi = Number(get("SELECT COUNT(*) AS n FROM email_triage WHERE route='escalate' AND decided_by<>'sonnet'")?.n) || 0;
  return {
    totalEmails: total,
    reviewed,
    unreviewed: Math.max(0, total - reviewed),
    coveredPct: total ? Math.round((reviewed / total) * 100) : 100,
    byRoute,
    byDecider,
    pendingAi,
  };
}

// ---- platform touch ledger (safety governor) ---------------------------------------------------
// Every outbound touch of a rate-limited platform is recorded here — a discovery search and an
// apply dispatch count the SAME, because LinkedIn counted them the same. See app/src/safety.js.

// 'visit' is a THIRD kind, and deliberately not a synonym for either of the other two: it is a page
// we loaded and walked away from. It is not an application (it must not eat the apply budget) and
// it is not a search (it scraped no result list), so it counts against neither — while still being
// on the record, because it IS traffic the platform saw.
const TOUCH_KINDS = new Set(['apply', 'search', 'visit']);

function recordPlatformTouch(platform, kind, at = new Date(), ref = null) {
  const p = String(platform || '').toLowerCase();
  let k = String(kind || '').toLowerCase();
  if (!TOUCH_KINDS.has(k)) k = 'search';
  if (!p) return null;
  run('INSERT INTO platform_touches (platform, kind, at, ref) VALUES (?, ?, ?, ?)',
      [p, k, at.toISOString(), ref ? String(ref) : null]);
  return { platform: p, kind: k, at: at.toISOString(), ref: ref ? String(ref) : null };
}

// Reclassify one task's apply charge as a mere page view. Idempotent (the second call matches no
// 'apply' row and returns 0) and scoped by ref, so it can never touch a different task's charge.
function downgradePlatformTouch(ref) {
  const r = String(ref || '');
  if (!r) return 0;
  const before = get("SELECT COUNT(*) AS n FROM platform_touches WHERE ref = ? AND kind = 'apply'", [r]);
  const n = (before && Number(before.n)) || 0;
  if (n) run("UPDATE platform_touches SET kind = 'visit' WHERE ref = ? AND kind = 'apply'", [r]);
  return n;
}

// Refund ONE charge: the most recent 'apply' row for this task. Used by the wall-only refund, which
// must not also hand back an earlier, real session of the same task.
function downgradeLatestPlatformTouch(ref) {
  const r = String(ref || '');
  if (!r) return 0;
  const row = get("SELECT id FROM platform_touches WHERE ref = ? AND kind = 'apply' ORDER BY at DESC, id DESC LIMIT 1", [r]);
  if (!row) return 0;
  run("UPDATE platform_touches SET kind = 'visit' WHERE id = ?", [row.id]);
  return 1;
}

// Rolling counts the governor decides on. Both windows in one pass so a decision can never be made
// against two different "nows".
function platformTouchCounts(platform, now = Date.now()) {
  const p = String(platform || '').toLowerCase();
  const dayAgo = new Date(now - 24 * 3600 * 1000).toISOString();
  const hourAgo = new Date(now - 3600 * 1000).toISOString();
  const out = { search: { day: 0, hour: 0 }, apply: { day: 0, hour: 0 }, visit: { day: 0, hour: 0 } };
  for (const r of all(
    `SELECT kind,
            COUNT(*)                                  AS day,
            SUM(CASE WHEN at >= ? THEN 1 ELSE 0 END)  AS hour
       FROM platform_touches
      WHERE platform = ? AND at >= ?
      GROUP BY kind`,
    [hourAgo, p, dayAgo],
  )) {
    // Accumulate rather than assign: an unrecognised kind folds into 'search' (fail-safe), and two
    // kinds folding to the same bucket must SUM, not overwrite one another.
    const k = TOUCH_KINDS.has(r.kind) ? r.kind : 'search';
    out[k].day += Number(r.day) || 0;
    out[k].hour += Number(r.hour) || 0;
  }
  return out;
}

// When was this platform last touched in this LANE. Asking for 'apply' includes 'visit', and that
// asymmetry is the point: a downgraded charge stops counting against the apply BUDGET (it was never
// an application) but it absolutely still counts for SPACING (a job page we opened is traffic the
// platform saw). Measuring the gap from applications alone would let a run of external postings
// arrive back-to-back with no spacing at all — the exact burst pattern the gap exists to prevent.
function lastPlatformTouchAt(platform, kind) {
  const p = String(platform || '').toLowerCase();
  const isApply = String(kind || '').toLowerCase() === 'apply';
  const r = isApply
    ? get("SELECT at FROM platform_touches WHERE platform = ? AND kind IN ('apply','visit') ORDER BY at DESC LIMIT 1", [p])
    : get("SELECT at FROM platform_touches WHERE platform = ? AND kind = 'search' ORDER BY at DESC LIMIT 1", [p]);
  return r && r.at ? Date.parse(r.at) : 0;
}

// The REAL-application clock: 'apply' rows only, deliberately excluding the refunded 'visit' rows
// that lastPlatformTouchAt folds in. The governor paces against this one so a run of external
// postings costs only the minimum gap, not a full paced interval each — see safety.decideTouch.
function lastPlatformApplyAt(platform) {
  const r = get("SELECT at FROM platform_touches WHERE platform = ? AND kind = 'apply' ORDER BY at DESC LIMIT 1",
                [String(platform || '').toLowerCase()]);
  return r && r.at ? Date.parse(r.at) : 0;
}

function prunePlatformTouches(days = 7) {
  const cutoff = new Date(Date.now() - Math.max(1, Number(days) || 7) * 86400000).toISOString();
  const before = get('SELECT COUNT(*) AS n FROM platform_touches WHERE at < ?', [cutoff]);
  run('DELETE FROM platform_touches WHERE at < ?', [cutoff]);
  return (before && Number(before.n)) || 0;
}

function easyApplyCooledDown() {
  const until = kvGet('easyApplyLimitUntil');
  if (!until) return false;
  if (Date.now() >= new Date(until).getTime()) return false;   // fixed 24h expiry — the safety net
  // EARLY RESET DETECTION (the "switch back to Easy-Apply the instant the cap frees up"): LinkedIn's
  // Easy-Apply cap is a ROLLING 24h (~50). As earlier applies age out of that window there's headroom
  // again well BEFORE the fixed timer expires. So the moment the live rolling-24h count drops a safe
  // margin below the observed limit, treat the cap as reset and resume Easy-Apply right away (external
  // mode ends). The margin is a hysteresis band so it doesn't thrash one-apply-at-a-time at the edge.
  //
  // MULTI-NODE CORRECTION. easyApplySubmitted24h() counts only THIS node's applies, but the cap is
  // per ACCOUNT. With two nodes on one LinkedIn account neither can see the other's usage, so both
  // stay below `observed - margin` forever and the early reset fires permanently — each node decides
  // the cap is free while LinkedIn is actively refusing it. Live 2026-08-08: laptop counted 19 and
  // the PC 16 against an observed limit of 40; combined they had spent ~35 and LinkedIn was rejecting
  // every attempt, yet BOTH reported cooledDown=false and kept dispatching. That is an unbounded loop
  // of refused requests against an account that had already been warned for automated access.
  //
  // An explicit easyapply-limit from LinkedIn is ground truth about the ACCOUNT; the local count is
  // only ever a guess about this node. So for a blackout window after a real refusal, LinkedIn wins.
  // After that the early reset may resume, preserving fast recovery when the rolling window frees up.
  const seenAt = Number(kvGet('easyApplyLimitSeenAt')) || 0;
  if (seenAt && (Date.now() - seenAt) < EARLY_RESET_BLACKOUT_MS) return true;
  const observed = Number(kvGet('easyApplyObservedLimit')) || 0;
  if (observed > 0) {
    const margin = Math.max(2, Math.round(observed * 0.1));
    if (easyApplySubmitted24h() < observed - margin) return false;
  }
  return true;
}

// ---- SIGNED-OUT LATCH -------------------------------------------------------------------------
// The executor reports `signed_out` when it sees LinkedIn's sign-in wall. One such report is enough:
// a signed-out browser cannot apply to anything on LinkedIn, so continuing to dispatch LinkedIn jobs
// only produces sign-in-wall requests — the exact behaviour that got this account warned. The latch
// makes LinkedIn jobs ineligible until a LinkedIn task actually succeeds again, which clears it
// automatically (no manual reset, and no risk of it sticking after Pierre signs back in).
function setSignedOut(reason = '') {
  kvSet('linkedInSignedOutAt', Date.now());
  if (reason) kvSet('linkedInSignedOutReason', String(reason).slice(0, 300));
  return signedOutStatus();
}
function clearSignedOut() {
  kvSet('linkedInSignedOutAt', 0);
  kvSet('linkedInSignedOutReason', '');
}
function isSignedOut() {
  return (Number(kvGet('linkedInSignedOutAt')) || 0) > 0;
}
function signedOutStatus() {
  const at = Number(kvGet('linkedInSignedOutAt')) || 0;
  return {
    signedOut: at > 0,
    since: at ? new Date(at).toISOString() : null,
    minutes: at ? Math.round((Date.now() - at) / 60000) : 0,
    reason: kvGet('linkedInSignedOutReason') || '',
  };
}
// Is this job dispatchable given the signed-out latch? Non-LinkedIn work is unaffected — a signed-out
// LinkedIn session says nothing about Greenhouse/Lever/Indeed, so the node keeps earning elsewhere
// instead of going fully idle. Mirrors easyApplyEligible's shape deliberately.
function signedOutEligible(job) {
  if (!isSignedOut()) return true;
  if (!job) return true;
  if (String(job.source || '').toLowerCase() === 'linkedin') return false;
  try { if (classifyAts(job.jobUrl).ats === 'linkedin') return false; } catch {}
  return true;
}

// EASY-APPLY SUPPLY EXHAUSTION — the second reason to relax easyApplyOnly.
//
// easyApplyCooledDown() covers one case: LinkedIn's daily Easy-Apply CAP is spent. It does not cover
// the case seen repeatedly in production — the cap is fine, but the queue simply holds no one-click
// work, so every dispatch fast-skips ("no Easy Apply on this posting" / "external posting") and the
// node produces nothing while looking busy. Measured 2026-08-20 on Pierre's PC: linkedin 6 applied
// vs 13 skipped; his Indeed batch was 0 applied vs 8 skipped, every one external.
//
// Judge by OUTCOMES, not by a capability flag: JobSpy-discovered jobs are all
// applyCapability:'unknown', so counting flagged jobs would report an exhaustion that is not real.
// If the most recent terminal outcomes contain NO application at all and are dominated by
// "no Easy Apply" skips, one-click supply is exhausted and holding the filter on only burns queue.
//
// Self-correcting by construction: the moment ONE easy-apply application lands, applied > 0 and this
// returns false again, so easy-apply is re-prioritised automatically — no timer, no stored state.
function easyApplySupplyExhausted({ window = 25, minSkips = 10 } = {}) {
  let rows = [];
  try {
    rows = all(`SELECT state, last_error FROM auto_apply_tasks
                 WHERE state IN ('done','verified_done','awaiting_review','skipped')
                   AND COALESCE(last_error,'') NOT LIKE 'skipped early:%'
                 ORDER BY updated_at DESC LIMIT ?`, [Math.max(1, Number(window) || 25)]);
  } catch { return false; }
  // Too little history to judge — never relax on a thin sample.
  if (rows.length < minSkips) return false;
  const applied = rows.filter((r) => ['done', 'verified_done', 'awaiting_review'].includes(String(r.state))).length;
  if (applied > 0) return false;
  const noEasyApply = rows.filter((r) => /no easy apply|external posting|external . apply on the company site/i.test(String(r.last_error || ''))).length;
  return noEasyApply >= minSkips;
}

function easyApplyStatus() {
  const until = kvGet('easyApplyLimitUntil') || null;
  return {
    cooledDown: easyApplyCooledDown(),
    until,
    observedLimit: Number(kvGet('easyApplyObservedLimit')) || null,
    submitted24h: easyApplySubmitted24h(),
  };
}

// PREDICTED EXTERNAL (v11.161.0). Is this a LinkedIn posting we can already tell has NO Easy Apply,
// before a dispatch slot is spent finding out? JobSpy's LinkedIn results carry no LinkedIn job id
// (externalId) and no Easy-Apply flag (applyCapability 'unknown'), while the extension's own scrape
// of the f_AL (Easy Apply) search always records the id. Measured on Pierre's live queue 30 Nov
// 2026: LinkedIn tasks WITHOUT an id finished 1 done out of ~108 (the rest "no Easy Apply" /
// external skips, each costing a full open-the-tab-and-look cycle plus the pacing gap after it);
// tasks WITH an id finished 428 done. Shadow run on a copy of that DB (11.161 build): no-id rows
// found by JobSpy finished 0 done + 1 awaiting review of 23; no-id rows with NO provenance row at
// all (older rows / ingests without a batch) finished 1 done of 88; rows with an id, 435 done.
// So: LinkedIn + no externalId predicts external, UNLESS provenance says the extension's browser
// scrape (or any non-JobSpy provider) found it, or it was recorded as easy_apply.
function predictedExternalLinkedIn(job) {
  if (!job || !job.id || job.externalId) return false;
  let linkedin = String(job.source || '').toLowerCase() === 'linkedin';
  if (!linkedin) { try { linkedin = classifyAts(job.jobUrl).ats === 'linkedin'; } catch {} }
  if (!linkedin) return false;
  let row = null;
  try {
    row = get(`SELECT provider, apply_capability FROM job_discovery_provenance
                WHERE job_id=? ORDER BY discovered_at DESC LIMIT 1`, [job.id]);
  } catch { return false; }
  if (!row) return true;   // no provenance: older JobSpy-era row - behaves the same (1 done of 88)
  if (String(row.apply_capability || '') === 'easy_apply') return false;
  return String(row.provider || '') === 'jobspy';
}

// Is this candidate job dispatchable RIGHT NOW given the Easy-Apply cooldown? During a
// cooldown LinkedIn Easy-Apply jobs are NOT eligible (we'd just waste the cap), but
// external/company-site jobs (workday/greenhouse/lever/glassdoor/indeed/direct/…) still
// flow. When not cooled down, everything is eligible (purely additive).
function easyApplyEligible(job) {
  if (!easyApplyCooledDown()) return true;
  if (!job) return true;
  if (String(job.source || '').toLowerCase() === 'linkedin') return false;
  try {
    if (classifyAts(job.jobUrl).ats === 'linkedin') return false;
  } catch {}
  return true;
}

// ============================================================
// AI log
// ============================================================
function aiLog(entry) {
  run(`INSERT INTO ai_log (id, ts, provider, model, kind, ms, ok, error, prompt_chars, response_chars, job_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [uid('ai'), now(), entry.provider || '', entry.model || '', entry.kind || '',
       entry.ms || 0, entry.ok ? 1 : 0, entry.error || null,
       entry.promptChars || 0, entry.responseChars || 0, entry.jobId || null]);
}

// Every model call made for one application, newest first. This is the per-application answer to
// "what did the AI do here" - which questions, which model, how long, and which ones failed.
function aiLogForJob(jobId, limit = 200) {
  if (!jobId) return [];
  return all('SELECT * FROM ai_log WHERE job_id = ? ORDER BY ts DESC LIMIT ?', [String(jobId), limit]);
}
function aiLogList(limit = 100) {
  return all('SELECT * FROM ai_log ORDER BY ts DESC LIMIT ?', [limit]);
}

// ---- AI Apply run transcripts (chunk 2) -----------------------------------
function aiRunCreate({ profileId, goal = '', autonomy = 'prepare', maxSteps = null, maxChars = null } = {}) {
  const id = uid('run');
  run(`INSERT INTO ai_runs (id, profile_id, goal, autonomy, status, max_steps, max_chars, started_at)
       VALUES (?, ?, ?, ?, 'running', ?, ?, ?)`,
      [id, resolveProfileId(profileId), String(goal || ''), autonomy === 'auto' ? 'auto' : 'prepare',
       maxSteps, maxChars, now()]);
  return id;
}

// Counters are accumulated with SQL arithmetic rather than read-modify-write, so two writers
// (the loop and a later resume) can never clobber each other's totals.
function aiStepAppend(runId, step = {}) {
  const id = uid('step');
  const seq = Number(step.seq);
  if (!Number.isInteger(seq) || seq < 0) throw new Error('aiStepAppend needs an integer seq');
  run(`INSERT INTO ai_steps (id, run_id, seq, ts, thought, tool, args, ok, result, error,
                             refused, ms, provider, model, prompt_chars, response_chars)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, runId, seq, now(), step.thought || null, step.tool || null,
       step.args == null ? null : JSON.stringify(step.args),
       step.ok === false ? 0 : 1, step.result == null ? null : String(step.result),
       step.error || null, step.refused ? 1 : 0, step.ms || 0,
       step.provider || null, step.model || null,
       step.promptChars || 0, step.responseChars || 0]);
  run(`UPDATE ai_runs SET steps = steps + 1,
                          prompt_chars = prompt_chars + ?,
                          response_chars = response_chars + ?,
                          provider = COALESCE(?, provider),
                          model = COALESCE(?, model)
       WHERE id = ?`,
      [step.promptChars || 0, step.responseChars || 0, step.provider || null, step.model || null, runId]);
  return id;
}

function aiRunFinish(runId, { status = 'done', stopReason = null, error = null, summary = null } = {}) {
  run(`UPDATE ai_runs SET status = ?, ended_at = ?, stop_reason = ?, error = ?, summary = ?
       WHERE id = ?`,
      [status, now(), stopReason, error ? String(error).slice(0, 500) : null,
       summary ? String(summary).slice(0, 4000) : null, runId]);
}

// ---- escalation blocks (chunk 7) ------------------------------------------
// Urgency decides WHERE it shows up, not how it is stored: 'alert' wakes Pierre at his desk
// (CAPTCHA, account wall, password, a lapsed login), 'queue' waits on the person's own page.
// code_ready: an emailed code is filled in and the form waits for Pierre's tap (ai/email-code.js).
const BLOCK_ALERT_KINDS = new Set(['captcha', 'account', 'password', 'auth_lapsed', 'payment', 'code_ready']);

// `urgency` may be forced by the caller for the one case the kind cannot express: a sign-in that
// has lapsed on a provider ANOTHER provider is covering for. It is worth telling Pierre about, and
// it is not worth waking him for, and only the caller knows which of the two it is.
function aiBlockCreate({ runId = null, profileId, jobId = null, kind, question, detail = null,
  company = null, title = null, url = null, urgency = null } = {}) {
  const k = String(kind || 'needs_answer');
  const q = String(question || '').trim();
  if (!q) throw new Error('a block must say what it needs');
  const id = uid('blk');
  run(`INSERT INTO ai_blocks (id, run_id, profile_id, job_id, kind, question, detail,
                              company, title, url, urgency, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?)`,
      [id, runId, resolveProfileId(profileId), jobId, k, q.slice(0, 2000),
       detail ? String(detail).slice(0, 4000) : null,
       company, title, url,
       urgency === 'alert' || urgency === 'queue' ? urgency : (BLOCK_ALERT_KINDS.has(k) ? 'alert' : 'queue'),
       now()]);
  return get('SELECT * FROM ai_blocks WHERE id = ?', [id]);
}

function aiBlockList({ profileId = null, status = 'open', limit = 200 } = {}) {
  const where = [];
  const args = [];
  if (profileId) { where.push('profile_id = ?'); args.push(resolveProfileId(profileId)); }
  if (status && status !== 'all') { where.push('status = ?'); args.push(status); }
  args.push(limit);
  return all(`SELECT * FROM ai_blocks ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
              ORDER BY (urgency = 'alert') DESC, created_at DESC LIMIT ?`, args);
}

function aiBlockGet(id) { return get('SELECT * FROM ai_blocks WHERE id = ?', [id]); }

// Resolving a block is the ONLY way an answer enters the bank from an escalation, and it records
// it as `user` lineage — a human said this, so it is high trust and exempt from the capture-time
// junk rails that exist to catch scraped values.
function aiBlockResolve(id, answer, { learn = true } = {}) {
  const b = aiBlockGet(id);
  if (!b) return null;
  const a = String(answer == null ? '' : answer).trim();
  if (!a) throw new Error('an answer is required to resolve a block');
  run('UPDATE ai_blocks SET status = ?, answer = ?, resolved_at = ? WHERE id = ?',
      ['resolved', a.slice(0, 4000), now(), id]);
  // Only a real screening question is worth remembering. A CAPTCHA or a "press submit" is a one
  // off, and storing it would pollute the bank with un-reusable rows.
  if (learn && b.kind === 'needs_answer') {
    try { qaRecord({ profileId: b.profile_id, question: b.question, answer: a, lineageSource: 'user', source: 'ai-apply-block' }); }
    catch (e) { log.warn('block answer not learned:', e.message); }
  }
  return aiBlockGet(id);
}

function aiBlockDismiss(id) {
  const changed = run("UPDATE ai_blocks SET status = 'dismissed', resolved_at = ? WHERE id = ?", [now(), id])?.changes ?? 0;
  return changed ? aiBlockGet(id) : null;
}

// ---------------------------------------------------------------------------
// Pending confirmations (ai_code_holds). See the v26 migration for the why.
// ---------------------------------------------------------------------------
const CODE_HOLD_FINAL = new Set(['submitted', 'failed', 'expired']);
function rowToHold(r) {
  if (!r) return null;
  return {
    id: r.id, blockId: r.block_id, runId: r.run_id, profileId: r.profile_id, jobId: r.job_id,
    company: r.company, title: r.title, ats: r.ats, url: r.url, codeFrom: r.code_from,
    codeAt: r.code_at, expiresAt: r.expires_at, state: r.state, createdAt: r.created_at,
    clickedAt: r.clicked_at, clickedBy: r.clicked_by, finishedAt: r.finished_at, detail: r.detail,
  };
}
function codeHoldCreate({ blockId = null, runId = null, profileId = null, jobId = null, company = null, title = null,
  ats = null, url = null, codeFrom = null, codeAt = null, expiresAt } = {}) {
  if (!expiresAt) throw new Error('a hold needs an expiry');
  const id = uid('hold');
  run(`INSERT INTO ai_code_holds (id, block_id, run_id, profile_id, job_id, company, title, ats, url,
                                  code_from, code_at, expires_at, state, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
  [id, blockId, runId, profileId ? resolveProfileId(profileId) : null, jobId, company, title, ats, url,
    codeFrom, codeAt, expiresAt, now()]);
  return codeHoldGet(id);
}
function codeHoldGet(id) { return rowToHold(get('SELECT * FROM ai_code_holds WHERE id = ?', [id])); }
function codeHoldByBlock(blockId) {
  return rowToHold(get('SELECT * FROM ai_code_holds WHERE block_id = ? ORDER BY created_at DESC LIMIT 1', [blockId]));
}
// A pending row past its expiry, or a submitting row nobody finished (the app restarted mid-click),
// is closed here so no surface ever shows a hold whose form is gone.
function codeHoldSweep() {
  const t = now();
  run(`UPDATE ai_code_holds SET state = 'expired', finished_at = ?, detail = COALESCE(detail, 'expired before a click')
        WHERE state = 'pending' AND expires_at <= ?`, [t, t]);
  const stuck = new Date(Date.now() - 10 * 60e3).toISOString();
  run(`UPDATE ai_code_holds SET state = 'failed', finished_at = ?, detail = 'the click was taken but the form never reported back'
        WHERE state = 'submitting' AND clicked_at <= ?`, [t, stuck]);
}
function codeHoldList({ view = 'recent', profileId = null, limit = 100 } = {}) {
  codeHoldSweep();
  const where = [];
  const args = [];
  if (profileId) { where.push('profile_id = ?'); args.push(resolveProfileId(profileId)); }
  if (view === 'pending') where.push("state = 'pending'");
  else if (view !== 'all') {
    where.push("(state IN ('pending','submitting') OR finished_at >= ?)");
    args.push(new Date(Date.now() - 15 * 60e3).toISOString());
  }
  args.push(Math.max(1, Math.min(500, Number(limit) || 100)));
  return all(`SELECT * FROM ai_code_holds ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
              ORDER BY created_at DESC LIMIT ?`, args).map(rowToHold);
}
// Pierre's click. Claims each still-pending, unexpired row exactly once.
function codeHoldClaim({ ids = null, all: every = false, by = 'pulse' } = {}) {
  codeHoldSweep();
  const targets = every
    ? all("SELECT id FROM ai_code_holds WHERE state = 'pending'").map((r) => r.id)
    : [...new Set((ids || []).map(String))].slice(0, 50);
  const t = now();
  return targets.map((id) => {
    const changed = run(`UPDATE ai_code_holds SET state = 'submitting', clicked_at = ?, clicked_by = ?
                          WHERE id = ? AND state = 'pending' AND expires_at > ?`,
    [t, String(by).slice(0, 40), id, t])?.changes ?? 0;
    // A DRY-RUN hold (POST /ai-apply/code-holds/test) has no form behind it. It proves the click
    // path from Nexus Pulse end to end and finishes at once, sending nothing.
    if (changed === 1 && (codeHoldGet(id) || {}).runId === DRY_RUN_HOLD) {
      codeHoldFinish(id, 'submitted', 'dry run: the click arrived; nothing was sent');
    }
    const cur = codeHoldGet(id);
    return { id, claimed: changed === 1, state: cur ? cur.state : 'unknown' };
  });
}
const DRY_RUN_HOLD = 'dry-run';
function codeHoldCreateDryRun({ minutes = 5, company = 'DRY RUN (nothing is sent)', title = 'Test of the Nexus Pulse click' } = {}) {
  const m = Math.max(1, Math.min(30, Number(minutes) || 5));
  return codeHoldCreate({ runId: DRY_RUN_HOLD, company, title, ats: 'test', codeFrom: 'test',
    codeAt: now(), expiresAt: new Date(Date.now() + m * 60e3).toISOString() });
}
// pending -> expired, or submitting -> submitted | failed. Returns the row when THIS call moved it.
function codeHoldFinish(id, state, detail = null) {
  if (!CODE_HOLD_FINAL.has(state)) throw new Error(`not a final hold state: ${state}`);
  const from = state === 'expired' ? ['pending'] : ['submitting'];
  const changed = run(`UPDATE ai_code_holds SET state = ?, finished_at = ?, detail = COALESCE(?, detail)
                        WHERE id = ? AND state IN (${from.map(() => '?').join(',')})`,
  [state, now(), detail ? String(detail).slice(0, 400) : null, id, ...from])?.changes ?? 0;
  return changed ? codeHoldGet(id) : null;
}
// A new run for a person means the previous run's browser, and any form it held, is gone.
function codeHoldExpireForProfile(profileId, why = 'a new run started, so the held form is gone') {
  return run(`UPDATE ai_code_holds SET state = 'expired', finished_at = ?, detail = ?
               WHERE state = 'pending' AND COALESCE(run_id, '') <> 'dry-run'
                 AND (profile_id = ? OR (? IS NULL AND profile_id IS NULL))`,
  [now(), why, profileId ? resolveProfileId(profileId) : null, profileId ? resolveProfileId(profileId) : null])?.changes ?? 0;
}

function aiBlockCounts(profileId = null) {
  const rows = profileId
    ? all("SELECT urgency, COUNT(*) AS n FROM ai_blocks WHERE status='open' AND profile_id = ? GROUP BY urgency", [resolveProfileId(profileId)])
    : all("SELECT urgency, COUNT(*) AS n FROM ai_blocks WHERE status='open' GROUP BY urgency");
  const out = { open: 0, alert: 0, queue: 0 };
  for (const r of rows) { out[r.urgency] = r.n; out.open += r.n; }
  return out;
}

// LINK A RUN TO THE APPLICATION IT SUBMITTED.
//
// ai_runs.job_id was added by migration and read by aiPerformance/annotateAutoApply, but nothing
// ever wrote it, so the AI lane always showed 0 credited (runs.withJob = 0) even when it submitted.
// Only fills a NULL: a run credits exactly one job and a later call never re-points it.
function aiRunLinkJob(runId, jobId) {
  if (!runId || !jobId) return false;
  if (!get('SELECT id FROM jobs WHERE id = ?', [jobId])) return false;
  run('UPDATE ai_runs SET job_id = ? WHERE id = ? AND job_id IS NULL', [jobId, runId]);
  return true;
}

// ---- Application documents: every tailored résumé, kept and linked (Pierre, 2 Dec 2026) ----
const APPDOC_TEXT_CAP = 1024 * 1024;
const normPath = (p) => String(p || '').replace(/\\/g, '/').toLowerCase();

const appDocJson = (s) => { if (!s) return null; try { return JSON.parse(s); } catch { return null; } };

function appDocRow(r, { withText = false } = {}, jobIdFallback = null) {
  if (!r) return null;
  const out = {
    id: r.id, jobId: r.job_id || jobIdFallback || null, taskId: r.task_id || null, runId: r.run_id || null,
    kind: r.kind, family: r.family || null, baseName: r.base_name || null, company: r.company || null,
    pdfPath: r.pdf_path || null, bodyPath: r.body_path || null, sha256: r.sha256 || null,
    sizeBytes: r.size_bytes == null ? null : r.size_bytes, createdAt: r.created_at, sentAt: r.sent_at || null,
    fitScore: r.fit_score == null ? null : r.fit_score, blocks: appDocJson(r.blocks_json), checklist: appDocJson(r.checklist_json),
    standardsVersion: r.standards_version || null,
  };
  if (withText) out.sourceText = r.source_text == null ? '' : r.source_text;
  return out;
}

// The hash is of the PDF that went out when it is on disk, else of the source text.
function appDocHash(pdfPath, sourceText) {
  try {
    if (pdfPath && fs.existsSync(pdfPath) && fs.statSync(pdfPath).size <= 25 * 1024 * 1024) {
      return crypto.createHash('sha256').update(fs.readFileSync(pdfPath)).digest('hex');
    }
  } catch {}
  return crypto.createHash('sha256').update(String(sourceText || ''), 'utf8').digest('hex');
}

function appDocAdd({ jobId = null, taskId = null, runId = null, kind = 'resume', family = null, baseName = null,
  company = null, pdfPath = null, bodyPath = null, sourceText = '', sizeBytes = null, createdAt = null,
  fitScore = null, blocks = null, checklist = null, standardsVersion = null } = {}) {
  let job = jobId && get('SELECT id FROM jobs WHERE id = ?', [jobId]) ? jobId : null;
  // Written inside an AI run: the run already knows its job when the ledger linked it.
  if (!job && runId) {
    const r = get('SELECT job_id FROM ai_runs WHERE id = ?', [runId]);
    if (r && r.job_id) job = r.job_id;
  }
  const text = String(sourceText == null ? '' : sourceText).slice(0, APPDOC_TEXT_CAP);
  const id = uid('adoc');
  run(`INSERT INTO application_documents (id, job_id, task_id, run_id, kind, family, base_name, company,
         pdf_path, body_path, source_text, sha256, size_bytes, created_at, sent_at,
         fit_score, blocks_json, checklist_json, standards_version)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`,
      [id, job, taskId || null, runId || null, String(kind || 'resume').slice(0, 40), family || null,
       baseName ? String(baseName).slice(0, 300) : null, company ? String(company).slice(0, 300) : null,
       pdfPath || null, bodyPath || null, text, appDocHash(pdfPath, text),
       Number.isFinite(Number(sizeBytes)) && sizeBytes !== null ? Number(sizeBytes) : null, createdAt || now(),
       fitScore == null || !Number.isFinite(Number(fitScore)) ? null : Number(fitScore),
       blocks ? JSON.stringify(blocks).slice(0, 200000) : null, checklist ? JSON.stringify(checklist).slice(0, 200000) : null,
       standardsVersion ? String(standardsVersion).slice(0, 40) : null]);
  return appDocRow(get('SELECT * FROM application_documents WHERE id = ?', [id]));
}

// attach_file put this PDF on a form: the first attach is when it was sent. Returns rows stamped.
function appDocMarkSent(pdfPath, at = null) {
  const p = normPath(pdfPath);
  if (!p) return 0;
  const r = run(`UPDATE application_documents SET sent_at = ?
                  WHERE sent_at IS NULL AND REPLACE(LOWER(pdf_path), '\\', '/') = ?`, [at || now(), p]);
  return r?.changes ?? 0;
}

// Linked directly, or through an AI run that was linked to this job (also after the résumé was written).
function appDocsForJob(jobId) {
  if (!jobId) return [];
  return all(`SELECT * FROM application_documents
               WHERE job_id = ?
                  OR (job_id IS NULL AND run_id IS NOT NULL AND run_id IN (SELECT id FROM ai_runs WHERE job_id = ?))
               ORDER BY created_at DESC`, [jobId, jobId]).map((r) => appDocRow(r, {}, jobId));
}

function appDocGet(id, { withText = false } = {}) {
  return appDocRow(get('SELECT * FROM application_documents WHERE id = ?', [id]), { withText });
}

// BACKFILL from the per-application folders the by-hand lane and write_resume already leave on disk
// (<root>/<company-slug>[-role-words]/PierreSalama_X.pdf + its .html or body.html). A folder is
// linked only to the ONE job it can mean: same employer (spacing and Inc/Ltd/.ca ignored), the jobs
// he actually applied to first, the role words in the folder name when they match a title, and
// then the application dated within 3 days of the PDF. Anything still ambiguous stays unlinked.
// Idempotent: a PDF already recorded is never added twice.
const BACKFILL_SUFFIX_RE = /(incorporated|inc|ltd|limited|llc|corp|corporation|co|ca|canada|technologies|technology|software|labs|group|hq|io|app)$/;
function appDocsBackfill(root) {
  const out = { folders: 0, linked: 0, unmatched: 0, ambiguous: 0, already: 0, details: [] };
  let entries = [];
  try { entries = fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()); } catch { return out; }
  const slug = (s) => String(s || '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  const compact = (s) => slug(s).replace(/-/g, '');
  const byCompany = new Map();
  const add = (k, j) => { if (!k) return; if (!byCompany.has(k)) byCompany.set(k, new Map()); byCompany.get(k).set(j.id, j); };
  for (const j of all('SELECT id, title, company, status, submitted_at FROM jobs WHERE company IS NOT NULL AND company <> \'\'')) {
    const k = compact(j.company);
    add(k, j);
    let s = k;
    for (let i = 0; i < 3 && BACKFILL_SUFFIX_RE.test(s); i++) { s = s.replace(BACKFILL_SUFFIX_RE, ''); if (s.length >= 3) add(s, j); }
  }
  const DAY = 86400e3;
  for (const d of entries) {
    out.folders += 1;
    const folder = path.join(root, d.name);
    const parts = slug(d.name).split('-').filter(Boolean);
    let jobs = null; let rest = [];
    for (let n = parts.length; n >= 1 && !jobs; n--) {
      const k = parts.slice(0, n).join('');
      if (byCompany.has(k)) { jobs = [...byCompany.get(k).values()]; rest = parts.slice(n); }
    }
    if (!jobs) { out.unmatched += 1; out.details.push({ folder: d.name, result: 'no employer' }); continue; }
    let files = [];
    try { files = fs.readdirSync(folder); } catch {}
    const pdf = files.find((f) => /\.pdf$/i.test(f) && !/cover/i.test(f));
    const html = files.find((f) => /\.html$/i.test(f) && !/cover|render/i.test(f) && f !== 'body.html');
    const srcFile = files.includes('body.html') ? 'body.html' : html;
    if (!pdf && !srcFile) { out.unmatched += 1; out.details.push({ folder: d.name, result: 'no résumé file' }); continue; }
    const pdfPath = pdf ? path.join(folder, pdf) : null;
    let size = null; let created = null;
    try { const st = fs.statSync(pdfPath || path.join(folder, srcFile)); size = pdfPath ? st.size : null; created = st.mtime.toISOString(); } catch {}
    // 1. The applications he actually sent. With none on file, the employer's only job.
    const sent = jobs.filter((j) => SUBMITTED_PLUS.has(j.status) || j.submitted_at);
    let cands = sent.length ? sent : jobs;
    // 2. Role words in the folder name must match the title. When they match none ("devprod-ai",
    //    "eup"), the folder is for a posting the ledger does not hold, and a date match would link
    //    it to the wrong application, so it stays unlinked.
    if (rest.length) {
      const byWords = cands.filter((j) => { const t = slug(j.title).split('-'); return rest.every((w) => t.includes(w)); });
      if (!byWords.length) { out.ambiguous += 1; out.details.push({ folder: d.name, result: `no title has "${rest.join(' ')}"` }); continue; }
      cands = byWords;
    }
    // 3. The application dated closest to the PDF, within 3 days.
    if (cands.length > 1 && created) {
      const at = Date.parse(created);
      const near = cands.filter((j) => j.submitted_at && Math.abs(Date.parse(j.submitted_at) - at) <= 3 * DAY);
      if (near.length) cands = near;
    }
    if (cands.length !== 1) { out.ambiguous += 1; out.details.push({ folder: d.name, result: `${cands.length} jobs fit` }); continue; }
    if (pdfPath && get("SELECT id FROM application_documents WHERE REPLACE(LOWER(pdf_path), char(92), '/') = ?", [normPath(pdfPath)])) {
      out.already += 1; continue;
    }
    let text = '';
    try { if (srcFile) text = fs.readFileSync(path.join(folder, srcFile), 'utf8'); } catch {}
    const row = appDocAdd({ jobId: cands[0].id, kind: 'resume', company: cands[0].company, pdfPath,
      bodyPath: srcFile ? path.join(folder, srcFile) : null, sourceText: text, sizeBytes: size, createdAt: created });
    // A by-hand application that went in: the résumé in its folder is the one he attached.
    if (cands[0].submitted_at) {
      run('UPDATE application_documents SET sent_at = ? WHERE id = ? AND sent_at IS NULL', [cands[0].submitted_at, row.id]);
    }
    out.linked += 1;
    out.details.push({ folder: d.name, result: 'linked', jobId: cands[0].id });
  }
  return out;
}

// Backfill: a finished run with no job that overlaps in time with EXACTLY ONE AI-logged submitted
// job (tag AI-APPLY) that no other run already claims. Link only - never creates or edits a job,
// so nothing is double counted. Ambiguous windows stay unlinked.
function aiRunsBackfillJobLinks() {
  const runs = all(`SELECT id, started_at, ended_at FROM ai_runs
                     WHERE job_id IS NULL AND status = 'done' AND ended_at IS NOT NULL`);
  let linked = 0;
  for (const r of runs) {
    const lo = new Date(new Date(r.started_at).getTime() - 60000).toISOString();
    const hi = new Date(new Date(r.ended_at).getTime() + 120000).toISOString();
    const cands = all(`SELECT j.id FROM jobs j
                        WHERE j.status = 'submitted' AND j.tags LIKE '%AI-APPLY%'
                          AND COALESCE(j.submitted_at, j.created_at) >= ? AND COALESCE(j.submitted_at, j.created_at) <= ?
                          AND NOT EXISTS (SELECT 1 FROM ai_runs a WHERE a.job_id = j.id)`, [lo, hi]);
    if (cands.length === 1) { run('UPDATE ai_runs SET job_id = ? WHERE id = ? AND job_id IS NULL', [cands[0].id, r.id]); linked++; }
  }
  return linked;
}

function aiRunGet(runId) { return get('SELECT * FROM ai_runs WHERE id = ?', [runId]); }
function aiRunSteps(runId, limit = 1000) {
  return all('SELECT * FROM ai_steps WHERE run_id = ? ORDER BY seq ASC LIMIT ?', [runId, limit]);
}
function aiRunList({ profileId = null, limit = 50 } = {}) {
  return profileId
    ? all('SELECT * FROM ai_runs WHERE profile_id = ? ORDER BY started_at DESC LIMIT ?', [resolveProfileId(profileId), limit])
    : all('SELECT * FROM ai_runs ORDER BY started_at DESC LIMIT ?', [limit]);
}
function aiUsage() {
  return all(`SELECT provider, COUNT(*) AS calls, SUM(ms) AS total_ms,
              SUM(ok) AS ok_calls FROM ai_log GROUP BY provider`);
}

// IS THE AI APPROACH ACTUALLY WORKING? — one query set behind one screen.
//
// The numbers that answer that were spread across three places and could not be compared:
// ai_log knows how many model calls happened but not whether an application came out the other
// end; auto_apply_tasks knows about applications but not which engine drove them; ai_runs knew
// neither until job_id existed. Worse, the provider totals are LIFETIME and dominated by history,
// so a chain that has been fixed still reads as broken — the windowed view is the honest one.
//
// `days` is a window, not a total, for exactly that reason. Live 2026-09-07: the lifetime numbers
// said claude succeeded 31% of the time, while the last 24 hours said 100%. Both were true; only
// the second described the current build.
function aiPerformance({ days = 7 } = {}) {
  const cut = new Date(Date.now() - Math.max(1, Number(days) || 7) * 86400000).toISOString();

  // Model calls in the window, split by provider. ok=0 rows are the whole point: a provider that
  // is being called and always failing is invisible in a success-only count.
  const providers = all(
    `SELECT provider, COUNT(*) AS calls, SUM(ok) AS ok_calls, SUM(ms) AS total_ms
       FROM ai_log WHERE ts >= ? GROUP BY provider ORDER BY calls DESC`, [cut]);

  // What the model was actually asked to do. 'answer-question' is a screening question on a real
  // form; the rest is scaffolding.
  const kinds = all(
    `SELECT COALESCE(kind,'(none)') AS kind, COUNT(*) AS calls, SUM(ok) AS ok_calls
       FROM ai_log WHERE ts >= ? GROUP BY kind ORDER BY calls DESC LIMIT 12`, [cut]);

  // A FAILURE COUNTER THAT COULD NEVER COUNT A FAILURE.
  //
  // This bucketed `status = 'error'`. The agent loop writes exactly three statuses - 'done',
  // 'failed' and 'stopped' (agent-loop.js) - and 'error' is written nowhere in the codebase. So the
  // panel reported failed:0 no matter what happened, and 'stopped' was not counted at all.
  //
  // Seen live 2026-09-08: total 13, done 8, failed 0, running 2. Eight and two do not make thirteen,
  // and the three missing runs were the ones worth looking at. Reading it left to right, the agent
  // had never failed once - while six runs in the same table said 'failed'.
  //
  // `other` exists so this cannot happen again quietly: every run lands in exactly one bucket, so a
  // status added later shows up as an unexplained number instead of vanishing, and the four buckets
  // are guaranteed to sum to total.
  const runs = get(
    `SELECT COUNT(*) AS total,
            SUM(CASE WHEN status = 'done'    THEN 1 ELSE 0 END) AS done,
            SUM(CASE WHEN status = 'failed'  THEN 1 ELSE 0 END) AS failed,
            SUM(CASE WHEN status = 'stopped' THEN 1 ELSE 0 END) AS stopped,
            SUM(CASE WHEN status = 'running' THEN 1 ELSE 0 END) AS running,
            SUM(CASE WHEN status NOT IN ('done','failed','stopped','running') THEN 1 ELSE 0 END) AS other,
            SUM(CASE WHEN job_id IS NOT NULL THEN 1 ELSE 0 END) AS withJob
       FROM ai_runs WHERE started_at >= ?`, [cut]) || {};

  // Applications by engine, using the SAME precedence as annotateAutoApply so the two screens can
  // never disagree: a verified extension submit outranks a merely-attached agent run.
  const engine = get(
    `SELECT
       SUM(CASE WHEN t.sub = 1 THEN 1 ELSE 0 END)                      AS extension,
       SUM(CASE WHEN (t.sub IS NULL OR t.sub = 0) AND a.runs > 0 THEN 1 ELSE 0 END) AS agent
     FROM jobs j
     LEFT JOIN (SELECT job_id, MAX(CASE WHEN state IN ('done','awaiting_review') THEN 1 ELSE 0 END) AS sub
                  FROM auto_apply_tasks GROUP BY job_id) t ON t.job_id = j.id
     LEFT JOIN (SELECT job_id, COUNT(*) AS runs FROM ai_runs
                 WHERE job_id IS NOT NULL GROUP BY job_id) a ON a.job_id = j.id
     WHERE j.submitted_at IS NOT NULL AND j.submitted_at >= ?`, [cut]) || {};

  // CAN THIS NUMBER MEAN WHAT IT LOOKS LIKE IT MEANS?
  //
  // The `agent` count above joins ai_runs on job_id. That column was added by migration and is read
  // in three places, and NOTHING has ever written it: aiRunCreate takes no jobId, applyRunner never
  // sees one, and /ai-apply/start is driven by a free-text goal with no job attached. So the join
  // matches nothing and `agent` is structurally pinned at 0.
  //
  // Read on the dashboard, "extension 56 · agent 0" says the AI agent has achieved nothing in a
  // week. The data cannot support that claim. It equally fits an agent that submitted plenty whose
  // runs were never linked to a job, and on 2026-09-08 there were 18 runs and 10 completions in
  // exactly that state.
  //
  // So report the ambiguity next to the number instead of letting the number speak alone. When
  // unlinkedAgentRuns is non-zero, `agent` is not a measurement of anything. This is the third
  // metric today that could only ever report one answer; the pattern is a column read by a query
  // and written by nobody.
  const unlinkedAgentRuns = get(
    'SELECT COUNT(*) AS n FROM ai_runs WHERE job_id IS NULL AND started_at >= ?', [cut])?.n || 0;

  return {
    days: Number(days) || 7,
    since: cut,
    providers,
    kinds,
    // Every bucket the query computes is passed through. The SQL and this object are the same shape
    // written twice, and they had already drifted once: the query gained columns and the panel kept
    // showing the old four, so the new numbers were computed and thrown away. Adding a bucket means
    // adding it in BOTH places, and ai-performance-buckets.test.mjs fails if they stop summing.
    runs: {
      total: runs.total || 0, done: runs.done || 0, failed: runs.failed || 0,
      stopped: runs.stopped || 0, running: runs.running || 0, other: runs.other || 0,
      withJob: runs.withJob || 0,
    },
    submittedBy: { extension: engine.extension || 0, agent: engine.agent || 0, unlinkedAgentRuns },
  };
}

// ============================================================
// Export / import
// ============================================================
function exportAll() {
  return {
    exportedAt: now(),
    schema: userVersion(),
    jobs: listJobs({ full: true }),   // FAT dump: lossless backup needs description/answers/attachments/fitData
    events: all('SELECT * FROM events').map(rowToEvent),
    settings: getSettings(),
    qa: all('SELECT * FROM qa').map((r) => ({ profileId: r.profile_id, question: r.question, answer: r.answer })),
    // The v6 per-profile learned memory — the most expensive-to-rebuild data in the
    // app. Was missing from export entirely, so "export everything" silently dropped it.
    profileFields: all('SELECT * FROM profile_fields').map((r) => ({
      profileId: r.profile_id, question: r.label || r.key_norm, value: r.value, confidence: r.confidence,
    })),
    profiles: listProfiles(),
    documents: listDocuments(),
    queue: queueList({ full: true }),   // FAT dump: lossless backup needs transcript + submission_evidence
    discoveryBatches: discoveryBatchList({ limit: 500 }),
  };
}

function importAll(payload) {
  if (!payload || typeof payload !== 'object'
    || (!Array.isArray(payload.jobs) && !Array.isArray(payload.qa) && !Array.isArray(payload.profileFields))) {
    throw new Error('not a JAT export file');
  }
  // Import MUTATES existing rows (upsertJob elevates status / merges answers), so
  // snapshot first — importing the wrong file is then recoverable.
  const backup = db ? backupNow('pre-import-' + new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')) : null;
  let jobs = 0, events = 0, qa = 0, profileFields = 0;
  const importPid = ensureDefaultProfileId();   // imported answers land in the default profile unless their profile still exists
  const existing = new Set(listProfiles().map((p) => p.id));
  const pidFor = (id) => (id && existing.has(id)) ? id : importPid;   // FK-safe: never reference a profile that isn't there
  transaction(() => {
    for (const j of payload.jobs || []) { upsertJob(j); jobs++; }
    for (const e of payload.events || []) {
      if (e.jobId && getJob(e.jobId)) { recordEvent(e); events++; }
    }
    for (const q of payload.qa || []) {
      if (q.question && q.answer) { qaRecord({ profileId: pidFor(q.profileId), question: q.question, answer: q.answer }); qa++; }
    }
    for (const f of payload.profileFields || []) {
      if (f && f.question && f.value != null && !isSensitiveKey(f.question)) {
        try { profileFieldUpsert({ profileId: pidFor(f.profileId), question: f.question, value: f.value, confidence: f.confidence || 0.6 }); profileFields++; } catch {}
      }
    }
  });
  return { jobs, events, qa, profileFields, backup };
}

// Irreversible "delete all my data": clears every user-data table and disconnects linked
// accounts (Gmail/IMAP) + clears API keys. Keeps the pairing token + non-secret app prefs
// so the app stays usable + paired. Returns per-table deleted counts.
function wipeAllData() {
  if (!db) return { ok: false, deleted: {} };
  // Last-ditch recovery snapshot before the one irreversible op — the typed-DELETE
  // confirm prevents misclicks, this makes even a regretted/wrong-account wipe undoable.
  const backup = backupNow('pre-wipe-' + new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-'));
  const tables = ['discovery_fallbacks', 'job_discovery_provenance', 'discovery_batches', 'emails', 'auto_apply_tasks', 'events', 'ai_log', 'qa', 'profile_fields', 'profiles', 'documents', 'document_folders', 'jobs'];
  const deleted = {};
  transaction(() => {
    for (const t of tables) deleted[t] = run(`DELETE FROM ${t}`)?.changes || 0;
    run("DELETE FROM kv WHERE key IN ('gmailTokens', 'emailAccounts')");
    for (const [section, dotted] of SECRET_SETTINGS) {
      const raw = safeParse(get('SELECT value FROM settings WHERE section = ?', [section])?.value, null);
      if (!raw) continue;
      setPath(raw, dotted, '');
      run('INSERT INTO settings (section, value) VALUES (?, ?) ON CONFLICT(section) DO UPDATE SET value = excluded.value', [section, JSON.stringify(raw)]);
    }
  });
  try { exec('VACUUM'); } catch (e) { log.warn('post-wipe VACUUM failed', e.message); }
  log.warn('wipeAllData: cleared all user data + disconnected accounts');
  return { ok: true, deleted, backup };
}

// Import the user's pre-existing applications (scraped from LinkedIn/Indeed "applied
// jobs"). Each goes through upsertJob (so dedup + forward-only status are reused),
// forced to status 'submitted' with the REAL applied date, tagged 'imported', and
// with answer-harvest skipped (an import must not teach the profile). New rows count
// as 'created', dedup hits as 'merged'.
function bulkImportApplications(items, { source } = {}) {
  const list = (Array.isArray(items) ? items : []).slice(0, 800);
  let created = 0, merged = 0, skipped = 0;
  transaction(() => {
    for (const it of list) {
      const title = String(it.title || '').trim();
      if (!title) { skipped++; continue; }
      const r = upsertJob({
        externalId: it.externalId || null,
        source: it.source || source || null,
        title,
        company: String(it.company || '').trim(),
        location: it.location || '',
        jobUrl: it.jobUrl || '',
        status: 'submitted',
        submittedAt: it.appliedAt || it.submittedAt || null,
        tags: ['imported'],
      }, { skipHarvest: true });
      if (r.action === 'created') created++; else merged++;
      try { recordEvent({ jobId: r.job.id, type: 'imported', source: 'import', summary: `Imported from ${it.source || source || 'sync'}` }); } catch {}
    }
  });
  return { created, merged, skipped, total: list.length };
}

// ============================================================
// Email integration (synced mailbox emails associated to jobs)
// ============================================================
function rowToEmail(r) {
  if (!r) return null;
  return {
    id: r.id, accountId: r.account_id, provider: r.provider, uid: r.uid,
    messageId: r.message_id, threadId: r.thread_id,
    from: r.from_addr, fromName: r.from_name, to: r.to_addr,
    subject: r.subject, snippet: r.snippet, body: r.body, sentAt: r.sent_at,
    category: r.category, matchedJobId: r.matched_job_id,
    matchConfidence: r.match_confidence, matchSource: r.match_source, createdAt: r.created_at,
  };
}
// Insert or update a synced email (dedup by account+uid). A user override
// (manual/dismissed) is never clobbered by a later re-sync.
function emailUpsert(e) {
  // An emailed application code never sits in the email table: keep the message, drop the code.
  try {
    const red = require('./ai/email-code').redactCodeMail(e);
    if (red) e = { ...e, ...red };
  } catch { /* redaction is best effort; never break a sync */ }
  const existing = get('SELECT * FROM emails WHERE account_id = ? AND uid = ?', [e.accountId, e.uid]);
  if (existing) {
    const pinned = existing.match_source === 'manual' || existing.match_source === 'dismissed' ? 1 : 0;
    run(`UPDATE emails SET from_addr=?, from_name=?, to_addr=?, subject=?, snippet=?, body=?, sent_at=?, message_id=?, thread_id=?,
         category = COALESCE(?, category),
         matched_job_id   = CASE WHEN ? THEN matched_job_id ELSE ? END,
         match_confidence = CASE WHEN ? THEN match_confidence ELSE ? END,
         match_source     = CASE WHEN ? THEN match_source ELSE ? END
         WHERE id = ?`,
      [e.from || '', e.fromName || '', e.to || '', e.subject || '', e.snippet || '', e.body || '', e.sentAt || null, e.messageId || null, e.threadId || null,
       e.category || null,
       pinned, e.matchedJobId || null, pinned, e.matchConfidence || 0, pinned, e.matchSource || null, existing.id]);
    return { id: existing.id, action: 'updated' };
  }
  const id = uid('email');
  run(`INSERT INTO emails (id, account_id, provider, uid, message_id, thread_id, from_addr, from_name, to_addr,
       subject, snippet, body, sent_at, category, matched_job_id, match_confidence, match_source, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [id, e.accountId, e.provider || null, e.uid ?? null, e.messageId || null, e.threadId || null,
     e.from || '', e.fromName || '', e.to || '', e.subject || '', e.snippet || '', e.body || '', e.sentAt || null,
     e.category || null, e.matchedJobId || null, e.matchConfidence || 0, e.matchSource || null, now()]);
  return { id, action: 'created' };
}
function emailsForJob(jobId) {
  return all(`SELECT * FROM emails WHERE matched_job_id = ? AND match_source IN ('auto','manual') ORDER BY sent_at DESC`, [jobId]).map(rowToEmail);
}
function emailSuggestionsForJob(jobId) {
  return all(`SELECT * FROM emails WHERE matched_job_id = ? AND match_source = 'suggested' ORDER BY match_confidence DESC`, [jobId]).map(rowToEmail);
}
function setEmailMatch(emailId, { jobId, source, confidence } = {}) {
  if (!get('SELECT id FROM emails WHERE id = ?', [emailId])) return null;
  run('UPDATE emails SET matched_job_id = ?, match_source = ?, match_confidence = ? WHERE id = ?',
    [jobId || null, source || (jobId ? 'manual' : 'dismissed'), confidence ?? (jobId ? 1 : 0), emailId]);
  return rowToEmail(get('SELECT * FROM emails WHERE id = ?', [emailId]));
}
function listEmails({ q, unmatchedOnly, limit = 100 } = {}) {
  let sql = 'SELECT * FROM emails'; const args = []; const where = [];
  if (unmatchedOnly) where.push('matched_job_id IS NULL');   // no job → available to link (incl. orphaned-by-delete)
  // SEARCH THE BODY TOO.
  //
  // Subject and sender only, which sounds reasonable until you look at what an ATS actually sends.
  // A Greenhouse or Ashby confirmation arrives from no-reply@greenhouse-mail.io or
  // no-reply@ashbyhq.com and the employer is frequently named nowhere but the body. Live on
  // 2026-09-04: eleven companies had an application recorded as "submit clicked but could not be
  // verified", and searching for them returned nothing at all for ten of them, which read as
  // evidence the application never landed. It was evidence of nothing.
  if (q) {
    const k = '%' + q + '%';
    where.push('(subject LIKE ? OR from_addr LIKE ? OR from_name LIKE ? OR body LIKE ? OR snippet LIKE ?)');
    args.push(k, k, k, k, k);
  }
  if (where.length) sql += ' WHERE ' + where.join(' AND ');
  sql += ' ORDER BY sent_at DESC LIMIT ?'; args.push(Math.min(500, limit));
  return all(sql, args).map(rowToEmail);
}
function emailStats() {
  const one = (sql) => get(sql)?.n || 0;
  const total = one('SELECT COUNT(*) n FROM emails');
  const matched = one("SELECT COUNT(*) n FROM emails WHERE match_source IN ('auto','manual') AND matched_job_id IS NOT NULL");
  const suggested = one("SELECT COUNT(*) n FROM emails WHERE match_source = 'suggested' AND matched_job_id IS NOT NULL");
  const byCategory = {}; for (const r of all('SELECT category, COUNT(*) n FROM emails GROUP BY category')) byCategory[r.category || 'other'] = r.n;
  const byAccount = {}; for (const r of all('SELECT account_id, COUNT(*) n, MAX(sent_at) latest FROM emails GROUP BY account_id')) byAccount[r.account_id] = { count: r.n, latest: r.latest };
  return { total, matched, suggested, unmatched: total - matched - suggested, byCategory, byAccount };
}
// Per-account resumable sync cursor (highest IMAP UID synced).
function emailCursor(accountId) { return kvGet('emailCursor:' + accountId) || { uid: 0, syncedAt: null }; }
function setEmailCursor(accountId, cur) { kvSet('emailCursor:' + accountId, cur); }
// Jobs the matcher considers when associating an incoming email.
// The jobs an incoming email could plausibly be about.
//
// This used to be "the 2000 newest rows", which was fine when the ledger was applications. It is
// not fine now: discovery adds thousands of untouched postings, so the window fills with jobs
// nobody has ever applied to and pushes the real applications out of it. Measured on the server
// laptop on 2026-09-04: 51 of 396 submitted rows sat outside the window, so a rejection or an
// interview invitation for any of them could never be matched to anything.
//
// An application he actually made is ALWAYS a candidate, however old. The recency window stays on
// top of that, for the confirmation emails that arrive before a row has been marked anything.
const MATCHABLE_STATES = ['submitted', 'applied', 'contacted', 'assessment',
  'interview_1', 'interview_2', 'interview_final', 'offer', 'hired', 'rejected', 'ghosted'];
function jobsForMatching() {
  const cols = 'id, title, company, source, submitted_at, created_at';
  const marks = MATCHABLE_STATES.map(() => '?').join(', ');
  const rows = all(
    `SELECT ${cols} FROM jobs WHERE status IN (${marks})
     UNION
     SELECT ${cols} FROM jobs WHERE id IN (SELECT id FROM jobs ORDER BY created_at DESC LIMIT 2000)
     ORDER BY created_at DESC`,
    MATCHABLE_STATES,
  );
  return rows.map((r) => ({ id: r.id, title: r.title, company: r.company, source: r.source, submittedAt: r.submitted_at, createdAt: r.created_at }));
}
// Re-run classification + matching over ALREADY-STORED emails — used once after a classifier or
// matcher upgrade so the existing inbox is corrected, not just future syncs. NEVER touches
// user-pinned rows (match_source manual/dismissed). matchFn(email) → { category, matchedJobId,
// matchConfidence, matchSource }. Returns { processed, changed }.
function reprocessEmails(matchFn) {
  let processed = 0, changed = 0, elevated = 0;
  for (const row of all("SELECT * FROM emails WHERE match_source IS NULL OR match_source IN ('auto','suggested')")) {
    processed++;
    let a; try { a = matchFn(rowToEmail(row)); } catch { continue; }
    if (!a) continue;
    const cat = a.category || row.category, mj = a.matchedJobId || null, ms = a.matchSource || null, mc = a.matchConfidence || 0;
    if (cat !== row.category || mj !== row.matched_job_id || ms !== row.match_source) {
      run('UPDATE emails SET category=?, matched_job_id=?, match_confidence=?, match_source=? WHERE id=?', [cat, mj, mc, ms, row.id]);
      changed++;
    }
    // ALWAYS elevate a matched auto/manual email — NOT only when the row changed. A rejection/
    // interview that was correctly classified in an OLD sync but never moved the board (the email
    // integration predates per-match elevation) stays mis-staged forever otherwise: the category is
    // unchanged on reprocess, so the old "skip unchanged" guard never elevated it. elevateJobFromEmailRow
    // is forward-only + idempotent, so re-running on already-correct jobs is a no-op (the live bug: a
    // matched rejection email left its job at 'started' / 'submitted' instead of 'rejected').
    if (mj && (ms === 'auto' || ms === 'manual')) { try { if (elevateJobFromEmailRow({ matched_job_id: mj, category: cat, match_source: ms })) elevated++; } catch {} }
  }
  return { processed, changed, elevated };
}

// ============================================================
// Reward Engine — credit assignment + confirm-and-train  [P6]
// ============================================================
// The north-star loop: an interview/offer reply matched to an application is the only signal
// that turns "we applied" into "this WORKED". recordOutcome writes the ledger row and fans
// FRACTIONAL, CONFIDENCE-WEIGHTED, CLIPPED credit to the answers + recipe that produced the
// application. The guardrail (design "poisoned-reward"): effectiveReward = reward * confidence
// clamped to [-1, 1], so one lenient mislabel can never dominate. 'suggested' (unconfirmed)
// rewards are HELD — they are only credited once the user confirms the link.

function clamp(x, lo, hi) { return Math.max(lo, Math.min(hi, Number(x) || 0)); }

// Read the reward ledger for a job (newest first). Used by tests now; by P7 rankJob next, to
// blend an application's reward history into discovery/queue ranking.
function outcomesForJob(jobId) {
  return all('SELECT * FROM application_outcomes WHERE job_id = ? ORDER BY ts DESC', [jobId])
    .map((r) => ({
      id: r.id, jobId: r.job_id, profileId: r.profile_id, recipeId: r.recipe_id || null,
      ats: r.ats || null, companyKey: r.company_key || null, reward: r.reward,
      rewardKind: r.reward_kind, emailId: r.email_id || null,
      credited: safeParse(r.credited, { qa_ids: [], recipe_ids: [] }), ts: r.ts,
    }));
}

// Locate the (ats, companyKey) for a job from its URL (so credit can find the recipe used).
function jobAtsCompany(job) {
  const c = classifyAts(job && job.jobUrl);
  return { ats: c.ats, companyKey: c.companyKey || normCompanyKey(job && job.company) };
}

// Bump a qa answer's reward_score by `delta` (in place). Returns true if a row was updated.
function bumpQaReward(qaId, delta) {
  if (!qaId || !delta) return false;
  return (run('UPDATE qa SET reward_score = COALESCE(reward_score, 0) + ?, updated_at = ? WHERE id = ?',
    [delta, now(), qaId])?.changes ?? 0) > 0;
}
// Bump a recipe's reward_score by `delta` (in place). Returns true if a row was updated.
function bumpRecipeReward(recipeId, delta) {
  if (!recipeId || !delta) return false;
  return (run('UPDATE ats_recipes SET reward_score = COALESCE(reward_score, 0) + ?, updated_at = ? WHERE id = ?',
    [delta, now(), recipeId])?.changes ?? 0) > 0;
}

// recordOutcome — write one application_outcomes ledger row and, for POSITIVE rewards, fan
// the clipped/confidence-weighted credit to the answers + recipe that produced it. For a
// MILD-NEGATIVE (rejection) we write the ledger row but DO NOT dock the recipe/answer
// mechanical credit (the application *worked* — rejection only feeds fit/relevance ranking in
// P7). Returns the inserted row id + the credited {qa_ids, recipe_ids}.
function recordOutcome({ jobId, profileId, recipeId, ats, companyKey, reward, rewardKind, emailId, credited } = {}) {
  if (!jobId) return null;
  const job = getJob(jobId);
  if (!job) return null;
  const pid = profileId || resolveProfileId(job.source);
  const ac = jobAtsCompany(job);
  const finalAts = ats || ac.ats || null;
  const finalCompanyKey = companyKey || ac.companyKey || null;
  const effective = clamp(reward, -1, 1);     // already-weighted reward, clipped to [-1,1]

  const creditOut = (credited && typeof credited === 'object')
    ? { qa_ids: [...(credited.qa_ids || [])], recipe_ids: [...(credited.recipe_ids || [])] }
    : { qa_ids: [], recipe_ids: [] };

  // POSITIVE → fan credit. (Negative/zero outcomes are ledger-only: rejection is fit-rank
  // only, so the recipe/answers keep their mechanical-success credit.)
  if (effective > 0) {
    // (a) the qa answers used in this application — located by the job's answer labels.
    for (const label of Object.keys(job.answers || {})) {
      if (!label || isSensitiveKey(label)) continue;
      // UNGATED on purpose: this is credit assignment for an application that already went
      // out, so it must find the row that was actually used — including rows the recall gate
      // would now refuse to serve again.
      const hit = qaLookup(pid, label, null, { ungated: true });
      if (hit && hit.id && !creditOut.qa_ids.includes(hit.id)) {
        if (bumpQaReward(hit.id, effective)) creditOut.qa_ids.push(hit.id);
      }
    }
    // (b) the recipe used — the task's recorded recipe_id for this job if present, else the
    // (ats, company) the apply resolves to.
    let credRecipeId = recipeId || null;
    if (!credRecipeId) {
      const task = get("SELECT recipe_id FROM auto_apply_tasks WHERE job_id = ? AND recipe_id IS NOT NULL ORDER BY updated_at DESC LIMIT 1", [jobId]);
      credRecipeId = (task && task.recipe_id) || null;
    }
    if (!credRecipeId && finalAts) {
      const resolved = resolveRecipe(finalAts, finalCompanyKey, pid);
      credRecipeId = resolved.atsRecipeId || resolved.companyRecipeId || null;
    }
    if (credRecipeId && bumpRecipeReward(credRecipeId, effective) && !creditOut.recipe_ids.includes(credRecipeId)) {
      creditOut.recipe_ids.push(credRecipeId);
    }
    if (credRecipeId && !recipeId) recipeId = credRecipeId;   // stamp the ledger row with it
  }

  const id = uid('outcome');
  run(`INSERT INTO application_outcomes (id, job_id, profile_id, recipe_id, ats, company_key, reward, reward_kind, email_id, credited, ts)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [id, jobId, pid, recipeId || null, finalAts, finalCompanyKey, effective, rewardKind || 'submitted',
     emailId || null, JSON.stringify(creditOut), now()]);
  return { id, jobId, profileId: pid, recipeId: recipeId || null, ats: finalAts, companyKey: finalCompanyKey,
    reward: effective, rewardKind: rewardKind || 'submitted', emailId: emailId || null, credited: creditOut };
}

// creditOutcomeForEmail(emailId) — the email→reward entry point. An email earns/credits an
// outcome only when it is LINKED ('auto' or 'manual') and classifies to a NON-ZERO reward.
// 'suggested' rows are held (their reward is released by confirmEmailLink). Credit is
// confidence-weighted: effectiveReward = baseReward * matchConfidence, clipped to [-1,1].
function creditOutcomeForEmail(emailId) {
  const row = get('SELECT * FROM emails WHERE id = ?', [emailId]);
  if (!row) return { ok: false, reason: 'no-email' };
  if (!row.matched_job_id) return { ok: false, reason: 'unlinked' };
  if (row.match_source !== 'auto' && row.match_source !== 'manual') return { ok: false, reason: 'held' };
  // Don't double-credit the same email.
  if (get('SELECT id FROM application_outcomes WHERE email_id = ? LIMIT 1', [emailId])) return { ok: false, reason: 'already-credited' };

  const { classifyEmailReward } = require('./email');
  const { kind, reward } = classifyEmailReward(row.category || classifyFromEmailRow(row));
  if (!reward) return { ok: false, reason: 'neutral' };

  const conf = clamp(row.match_confidence, 0, 1) || 0;
  const effective = clamp(reward * conf, -1, 1);   // CONFIDENCE-WEIGHTED + CLIPPED
  if (!effective) return { ok: false, reason: 'zero-after-weight' };

  const job = getJob(row.matched_job_id);
  const pid = job ? resolveProfileId(job.source) : ensureDefaultProfileId();
  const out = recordOutcome({
    jobId: row.matched_job_id, profileId: pid, reward: effective,
    rewardKind: kind === 'rejection' ? 'rejection' : 'email_reply', emailId,
  });
  return { ok: !!out, reward: effective, rewardKind: kind, outcome: out };
}
// Re-derive a category from a stored email row if `category` was never persisted.
function classifyFromEmailRow(row) {
  try { return require('./email').classify(row.subject || '', row.body || ''); } catch { return 'other'; }
}

// emailsNeedingConfirm(profileId) — the confirm-this-link inbox: 'suggested' emails that have
// a candidate job, newest first. (profileId is accepted for symmetry/future per-profile
// scoping; emails are not yet profile-scoped, so it filters only when jobs carry a profile.)
function emailsNeedingConfirm(profileId, limit = 100) {
  const rows = all(
    `SELECT * FROM emails WHERE match_source = 'suggested' AND matched_job_id IS NOT NULL
       ORDER BY sent_at DESC LIMIT ?`, [Math.min(500, limit)]);
  return rows.map((r) => {
    const e = rowToEmail(r);
    const job = e.matchedJobId ? getJob(e.matchedJobId) : null;
    return { ...e, candidate: job ? { id: job.id, title: job.title, company: job.company, status: job.status } : null };
  }).filter((e) => !profileId || e.candidate);
}

// A compact, labeled training example the matcher can later use to tune thresholds. Stored as
// a capped kv list (no new table needed): email-features + the human decision. Keep it simple.
function recordMatchTrainingExample({ email, jobId, decision }) {
  const key = 'matchTraining';
  const list = kvGet(key) || [];
  list.push({
    decision,                                  // 'confirm' | 'dismiss'
    fromDomain: (String(email.from || '').split('@')[1] || '').toLowerCase(),
    subjectKey: normKey(email.subject || '').slice(0, 120),
    category: email.category || null,
    matchConfidence: email.matchConfidence ?? null,
    jobId: jobId || email.matchedJobId || null,
    ts: now(),
  });
  // Rolling cap so the kv blob can't grow unbounded.
  kvSet(key, list.slice(-500));
  return list.length;
}

// confirmEmailLink(emailId, { jobId, confirm }) — the confirm-and-train action. On confirm:
//   • set match_source='manual', link to jobId (or keep the suggested candidate),
//   • apply the forward-only STATUS_ORDER elevation to the job (the email's classified status),
//   • persist a POSITIVE training example,
//   • RELEASE the held reward via creditOutcomeForEmail.
// On dismiss: set match_source='dismissed' + a NEGATIVE training example (no reward).
function confirmEmailLink(emailId, { jobId, confirm } = {}) {
  const row = get('SELECT * FROM emails WHERE id = ?', [emailId]);
  if (!row) return { ok: false, error: 'no such email' };
  const e = rowToEmail(row);

  if (!confirm) {
    run("UPDATE emails SET match_source = 'dismissed' WHERE id = ?", [emailId]);
    recordMatchTrainingExample({ email: e, jobId: null, decision: 'dismiss' });
    return { ok: true, email: rowToEmail(get('SELECT * FROM emails WHERE id = ?', [emailId])), credited: null };
  }

  const linkJobId = jobId || row.matched_job_id;
  if (!linkJobId) return { ok: false, error: 'no candidate job to confirm' };
  // Promote to a manual (user-confirmed) link at full confidence.
  run("UPDATE emails SET matched_job_id = ?, match_source = 'manual', match_confidence = CASE WHEN match_confidence < 0.85 THEN 0.85 ELSE match_confidence END WHERE id = ?",
    [linkJobId, emailId]);

  // Forward-only status elevation from the email's classified status (reuse the existing
  // ladder via patchJob, which enforces elevation + never demotes a terminal job).
  const job = getJob(linkJobId);
  if (job) {
    const emailStatus = gmailStatusFromCategory(e.category) || null;
    if (emailStatus) {
      const cur = STATUS_ORDER[job.status] || 0;
      const inc = STATUS_ORDER[emailStatus] || 0;
      if (!TERMINAL.has(job.status) && (inc > cur || (emailStatus === 'rejected'))) {
        const r = patchJob(linkJobId, { status: emailStatus });
        if (r?.statusChanged) {
          recordEvent({
            jobId: linkJobId, type: 'status_changed', source: 'email-confirm',
            summary: `${r.previousStatus} → ${emailStatus} (confirmed email: "${(e.subject || '').slice(0, 80)}")`,
            data: { from: r.previousStatus, to: emailStatus, emailId },
          });
        }
      }
    }
  }

  recordMatchTrainingExample({ email: { ...e, matchedJobId: linkJobId }, jobId: linkJobId, decision: 'confirm' });
  // RELEASE the held reward now that the link is confirmed.
  const credited = creditOutcomeForEmail(emailId);
  return { ok: true, email: rowToEmail(get('SELECT * FROM emails WHERE id = ?', [emailId])), credited };
}

// Map an email-integration category (email.js classify) → a job status for forward elevation.
// Mirrors gmail.js's status ladder so the IMAP/Gmail confirm path elevates consistently.
function gmailStatusFromCategory(category) {
  switch (category) {
    case 'offer':                    return 'offer';
    case 'interview':                return 'interview_1';
    case 'assessment':               return 'assessment';
    case 'rejection':                return 'rejected';
    case 'recruiter':                return 'contacted';
    case 'application_confirmation': return 'submitted';
    default:                         return null;
  }
}

// Elevate a job's pipeline STAGE from a matched email's category (confirmation→submitted,
// assessment→assessment, interview→interview_1, offer→offer, rejection→rejected,
// recruiter→contacted). Forward-only — never demotes, never touches a terminal job. This is what
// makes the pipeline reflect the inbox automatically on every auto/manual match (sync + reprocess),
// instead of only on a manual one-click confirm. Returns the new status or null (no change).
function elevateJobFromEmailRow(row) {
  if (!row || !row.matched_job_id) return null;
  if (row.match_source !== 'auto' && row.match_source !== 'manual') return null;
  const st = gmailStatusFromCategory(row.category);
  if (!st) return null;
  const job = getJob(row.matched_job_id);
  if (!job || TERMINAL.has(job.status)) return null;
  if ((STATUS_ORDER[st] || 0) <= (STATUS_ORDER[job.status] || 0)) return null;   // forward-only
  patchJob(row.matched_job_id, { status: st });
  return st;
}
function elevateJobFromEmail(emailId) {
  return elevateJobFromEmailRow(get('SELECT matched_job_id, category, match_source FROM emails WHERE id = ?', [emailId]));
}

// THREAD-BASED MATCHING ("trace the reply back to the original submission"): an inbound email
// that is part of a conversation we already linked — same Gmail thread_id, OR whose
// In-Reply-To / References headers name the Message-ID of an email we already matched — inherits
// that email's job, even when the sender/subject no longer name the company or role (a recruiter
// replying from a personal address, a bare "Re: your application"). We inherit ONLY from
// confidently-matched emails (auto/manual), never from an unconfirmed 'suggested' guess, so a bad
// guess can't propagate down a thread. Returns { jobId, via } or null.
// Look up a stored job by its posting URL. Used by the watchlist to attach an alert to the job
// row it just ingested; matches on the normalised URL so tracking parameters don't defeat it.
function findJobByUrl(url) {
  const raw = String(url || '').trim();
  if (!raw) return null;
  const norm = normJobUrl(raw) || raw;
  const row = get('SELECT * FROM jobs WHERE job_url_norm = ? OR job_url = ? ORDER BY created_at DESC LIMIT 1', [norm, raw]);
  return row ? rowToJob(row) : null;
}

function findJobByThread({ threadId, inReplyTo, references, excludeEmailId } = {}) {
  const msgIds = [];
  const push = (v) => { if (v == null) return; for (const m of String(v).split(/\s+/)) { const t = m.trim().replace(/^<|>$/g, ''); if (t) msgIds.push(t); } };
  push(inReplyTo); push(references);
  // 1) Reply-chain: an email whose Message-ID we stored AND already matched (strongest — RFC 5322).
  if (msgIds.length) {
    const ph = msgIds.map(() => '?').join(',');
    const row = get(
      `SELECT matched_job_id FROM emails
         WHERE matched_job_id IS NOT NULL AND match_source IN ('auto','manual')
           AND REPLACE(REPLACE(message_id,'<',''),'>','') IN (${ph})
           ${excludeEmailId ? 'AND id != ?' : ''}
         ORDER BY sent_at DESC LIMIT 1`,
      excludeEmailId ? [...msgIds, excludeEmailId] : msgIds);
    if (row?.matched_job_id) return { jobId: row.matched_job_id, via: 'reply-chain' };
  }
  // 2) Same provider thread (Gmail thread_id) already matched.
  if (threadId) {
    const row = get(
      `SELECT matched_job_id FROM emails
         WHERE thread_id = ? AND matched_job_id IS NOT NULL AND match_source IN ('auto','manual')
           ${excludeEmailId ? 'AND id != ?' : ''}
         ORDER BY sent_at DESC LIMIT 1`,
      excludeEmailId ? [threadId, excludeEmailId] : [threadId]);
    if (row?.matched_job_id) return { jobId: row.matched_job_id, via: 'thread' };
  }
  return null;
}

// ============================================================
// Strict Relevance + Punishment Gate + unified rankJob  [P7]
// ============================================================
// The user's explicit negative signal (punish a single job, a job-type title pattern, or an
// ENTIRE company) plus the geo/work-authorization down-rank, blended with deterministic fit +
// reward history into ONE rankJob(job, profileId) score that discovery + queueNext consume.
// Every id is TEXT (uid). Punishments DECAY by default (decay_at = now + decayDays*86400s);
// a 0/null decayDays stores NULL = permanent. A matching ACTIVE punishment hard-excludes a
// job (isPunished) and zeroes-out its rank; an EXPIRED one no longer counts (eligibility
// restored). The geo gate is a BOUNDED ranking lever, never a punishment, gated by a TRUTHFUL
// authorization read — it never fabricates work authorization.

const PUNISH_DEFAULT_DECAY_DAYS = 90;   // the agreed decaying default (design Open-Q #8)

// punish — insert one punishments row. decayDays:
//   • undefined            → default 90-day decay
//   • 0 | null             → PERMANENT (decay_at = NULL)
//   • a positive number    → decay_at = now + decayDays*86400s
function punish({ profileId, kind, pattern, weight, decayDays } = {}) {
  const pid = profileId || ensureDefaultProfileId();
  const k = String(kind || '').toLowerCase();
  if (!['job', 'job_type', 'company'].includes(k)) return null;
  const pat = String(pattern == null ? '' : pattern).trim();
  if (!pat) return null;
  // company punishments are keyed by company_key so they join the recipe/job attribution.
  const storedPattern = k === 'company' ? (normCompanyKey(pat) || pat.toLowerCase()) : pat;
  let decayAt = null;   // permanent
  const days = decayDays === undefined ? PUNISH_DEFAULT_DECAY_DAYS : Number(decayDays);
  if (days && Number.isFinite(days) && days > 0) decayAt = new Date(Date.now() + days * 86400 * 1000).toISOString();
  const id = uid('punish');
  run(`INSERT INTO punishments (id, profile_id, kind, pattern, weight, decay_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [id, pid, k, storedPattern, weight != null ? Number(weight) : 1.0, decayAt, now()]);
  return { id, profileId: pid, kind: k, pattern: storedPattern, weight: weight != null ? Number(weight) : 1.0, decayAt, createdAt: now() };
}

function unpunish(id) { return (run('DELETE FROM punishments WHERE id = ?', [id])?.changes ?? 0) > 0; }

// listPunishments(profileId) — ACTIVE punishments (decay_at NULL = permanent, or still in the
// future), newest first. Expired rows are filtered out (they no longer apply).
function listPunishments(profileId) {
  const pid = profileId || ensureDefaultProfileId();
  const nowIso = now();
  return all('SELECT * FROM punishments WHERE profile_id = ? AND (decay_at IS NULL OR decay_at > ?) ORDER BY created_at DESC', [pid, nowIso])
    .map((r) => ({ id: r.id, profileId: r.profile_id, kind: r.kind, pattern: r.pattern, weight: r.weight, decayAt: r.decay_at || null, createdAt: r.created_at }));
}

// punishmentPenalty(job, profileId) → number in [0,1]. 1.0 when an ACTIVE punishment matches
// this job (company_key match, OR a job_type pattern matched against the title — tried first as
// a regex, falling back to a case-insensitive substring, OR a job-id match), else 0. Expired
// punishments (decay_at passed) are excluded by the query, so they never count.
function punishmentPenalty(job, profileId) {
  if (!job) return 0;
  const pid = profileId || resolveProfileId(job.source);
  const active = all('SELECT * FROM punishments WHERE profile_id = ? AND (decay_at IS NULL OR decay_at > ?)', [pid, now()]);
  if (!active.length) return 0;
  const companyKey = normCompanyKey(job.company) || jobAtsCompany(job).companyKey || null;
  const title = String(job.title || '');
  for (const p of active) {
    if (p.kind === 'company') {
      if (companyKey && String(p.pattern || '').toLowerCase() === String(companyKey).toLowerCase()) return 1;
    } else if (p.kind === 'job') {
      if (job.id && String(p.pattern) === String(job.id)) return 1;
    } else if (p.kind === 'job_type') {
      const pat = String(p.pattern || '');
      if (!pat) continue;
      let matched = false;
      try { matched = new RegExp(pat, 'i').test(title); }
      catch { matched = title.toLowerCase().includes(pat.toLowerCase()); }
      if (!matched && title.toLowerCase().includes(pat.toLowerCase())) matched = true;   // substring fallback even when the regex is valid but didn't fire
      if (matched) return 1;
    }
  }
  return 0;
}

// isPunished(job, profileId) — boolean hard-exclusion gate for discovery + queueNext.
function isPunished(job, profileId) { return punishmentPenalty(job, profileId) > 0; }

// punishCompanyCascade(profileId, companyKey) — apply a fresh company punishment to the LIVE
// queue: every QUEUED/scheduled auto_apply_task for that company's jobs is set to 'skipped'
// with last_error 'punished company', so the block takes effect immediately (not just on the
// next discovery pass). Returns the count of tasks skipped.
function punishCompanyCascade(profileId, companyKey) {
  const ck = normCompanyKey(companyKey);
  if (!ck) return 0;
  const ts = now();
  // Match jobs by normalized company name OR by the company encoded in the job URL.
  const rows = all(
    `SELECT t.id, j.company AS company, j.job_url AS jobUrl
       FROM auto_apply_tasks t JOIN jobs j ON j.id = t.job_id
      WHERE t.state IN ('queued','scheduled')`);
  let n = 0;
  for (const r of rows) {
    const jobCk = normCompanyKey(r.company) || classifyAts(r.jobUrl).companyKey || null;
    if (jobCk && String(jobCk).toLowerCase() === ck.toLowerCase()) {
      run("UPDATE auto_apply_tasks SET state = 'skipped', last_error = 'punished company', updated_at = ? WHERE id = ?", [ts, r.id]);
      n++;
    }
  }
  return n;
}

// ---- geo / work-authorization gate (truthful, bounded ranking lever) ----
// Read the user's work authorization ONLY from truthful sources: the structured
// profile.data.workAuthRegions (array | comma/semicolon string) or profile.data.workAuthorization
// /citizenship free text, OR a LOCKED profile_fields row whose label matches the work-auth regex.
// Never fabricated; absent → unknown → no penalty (don't over-filter).
const WORK_AUTH_LABEL_RX = /work.?authoriz|authorized to work|authori[sz]ed.?work|citizen|visa|eligible to work|right to work|work.?permit/i;

function workAuthText(profileId, profile) {
  const parts = [];
  const d = (profile && profile.data) || profile || null;
  if (d && typeof d === 'object') {
    if (Array.isArray(d.workAuthRegions)) parts.push(d.workAuthRegions.join(', '));
    else if (typeof d.workAuthRegions === 'string') parts.push(d.workAuthRegions);
    if (d.workAuthorization) parts.push(String(d.workAuthorization));
    if (d.citizenship) parts.push(String(d.citizenship));
  }
  // A locked profile_fields row the user set themselves (truthful, user-edited).
  if (profileId) {
    try {
      for (const f of all('SELECT label, value FROM profile_fields WHERE profile_id = ? AND locked = 1', [profileId])) {
        if (f.value && WORK_AUTH_LABEL_RX.test(String(f.label || ''))) parts.push(String(f.value));
      }
    } catch {}
  }
  return parts.filter(Boolean).join(' | ').trim();
}

// Does this job look remote? (work_mode field or title/location/description text.)
const REMOTE_RX = /\b(remote|work from home|wfh|télétravail|teletravail|distanciel)\b/i;
const ONSITE_RX = /\b(on-?site|in-?office|in-?person|on-?premise)\b/i;
function jobIsRemote(job) {
  const hay = `${job?.workMode || ''} ${job?.title || ''} ${job?.location || ''}`;
  if (REMOTE_RX.test(hay)) return true;
  if (REMOTE_RX.test(String(job?.description || '').slice(0, 600))) return true;
  return false;
}

// geoPenalty(job, profileId) → number in [0, GEO_PENALTY_MAX].
//   • remote job (+ user has SOME authorization on file)  → 0  (remote expands scope)
//   • on-site job in a region the user is NOT authorized for → GEO_PENALTY_MAX (down-rank)
//   • unknown authorization OR unknown region              → 0  (never over-filter / fabricate)
// This is a RANKING lever only: it never excludes a job and never asserts authorization the
// user hasn't stated. Authorization is matched truthfully — a region token from the job's
// location must appear in the user's stated authorization for an on-site job to be in-scope.
const GEO_PENALTY_MAX = 0.5;
function geoPenalty(job, profileId, profile) {
  if (!job) return 0;
  const pid = profileId || resolveProfileId(job.source);
  // Resolve the profile (for its structured data.workAuthRegions/workAuthorization) when the
  // caller didn't pass one — match by id first, else the source-matched profile.
  let prof = profile;
  if (!prof) {
    try { prof = listProfiles().find((p) => p.id === pid) || profileForSource(job.source) || null; } catch { prof = null; }
  }
  const auth = workAuthText(pid, prof);
  if (!auth) return 0;                       // TRUTH GATE: no authorization on file → never penalize (no guessing)
  if (jobIsRemote(job)) return 0;            // remote + authorized somewhere → in-scope
  const loc = String(job.location || '').trim();
  if (!loc) return 0;                        // unknown region → don't over-filter
  // On-site with a known region: in-scope only if a meaningful location token appears in the
  // user's stated authorization. Otherwise it's an unauthorized-region on-site role → down-rank.
  const authLc = auth.toLowerCase();
  const tokens = loc.toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length >= 3);
  const inScope = tokens.some((t) => authLc.includes(t));
  return inScope ? 0 : GEO_PENALTY_MAX;
}

// rewardBonus(job, profileId) → number in [0, REWARD_BONUS_MAX]. A bounded bonus from this
// (ats, company)'s track record: the average application_outcomes.reward for the company plus
// the resolved recipe's reward_score, squashed so interviews/offers float a company up without
// letting one outcome dominate.
const REWARD_BONUS_MAX = 0.3;
function rewardBonus(job, profileId) {
  if (!job) return 0;
  const pid = profileId || resolveProfileId(job.source);
  const ac = jobAtsCompany(job);
  const companyKey = ac.companyKey;
  let signal = 0;
  if (companyKey) {
    const agg = get(
      'SELECT AVG(reward) AS avgR, COUNT(*) AS n FROM application_outcomes WHERE profile_id = ? AND company_key = ?',
      [pid, companyKey]);
    if (agg && agg.n) signal += Number(agg.avgR) || 0;
  }
  // The resolved recipe's reward_score (credit assignment bumps it on interview replies).
  try {
    const resolved = resolveRecipe(ac.ats, companyKey, pid);
    const rid = resolved.companyRecipeId || resolved.atsRecipeId;
    if (rid) {
      const r = get('SELECT reward_score FROM ats_recipes WHERE id = ?', [rid]);
      if (r && r.reward_score) signal += Number(r.reward_score) * 0.5;   // recipe signal weighted half the company-outcome signal
    }
  } catch {}
  if (signal <= 0) return 0;
  // Saturating squash so the bonus is bounded by REWARD_BONUS_MAX.
  return REWARD_BONUS_MAX * (signal / (signal + 1));
}

// stalenessPenalty(job) → small [0, STALE_PENALTY_MAX] decay by job age (updatedAt|createdAt),
// so an older posting ranks slightly lower than an otherwise-equal fresh one.
const STALE_PENALTY_MAX = 0.1;
function stalenessPenalty(job) {
  const ref = job && (job.updatedAt || job.createdAt);
  const t = ref ? Date.parse(ref) : NaN;
  if (!Number.isFinite(t)) return 0;
  const ageDays = (Date.now() - t) / 86400000;
  if (ageDays <= 7) return 0;
  // Linear ramp from 0 (7 days) to STALE_PENALTY_MAX (90+ days old).
  return STALE_PENALTY_MAX * clamp((ageDays - 7) / (90 - 7), 0, 1);
}

// rankJob(job, profileId, opts?) → composite score (higher = better). Blends:
//   base fit (fit.js, 0..1)  + rewardBonus (≤0.3)  − geoPenalty (≤0.5)  − stalenessPenalty (≤0.1)
//   − punishment: an ACTIVE matching punishment returns a strongly negative rank (effectively
//     excluded while active). opts may carry { profile, resumeText } so callers that already have
//     them avoid a re-load; otherwise the source-matched profile is used.
function rankJob(job, profileId, opts = {}) {
  if (!job) return 0;
  const pid = profileId || resolveProfileId(job.source);
  // Punishment is a hard floor: while active, the job is excluded from ranking selection.
  if (punishmentPenalty(job, pid) > 0) return -1;
  let profile = opts.profile || null;
  if (!profile) { try { profile = listProfiles().find((p) => p.id === pid) || profileForSource(job.source) || null; } catch { profile = null; } }
  const resumeText = opts.resumeText || '';
  let base = 0;
  try { base = (fitScore(job, profile, resumeText).score || 0) / 100; } catch { base = 0; }
  const rank = base + rewardBonus(job, pid) - geoPenalty(job, pid, profile) - stalenessPenalty(job);
  return rank;
}

// ============================================================
// Teach & Correct — demonstrations + screenshots [v2 T1]
// ============================================================
const DEMOS_KEEP_PER_KEY = 3;   // keep the newest N demonstrations per (profile, ats, label)

// Record one full-fidelity demonstration step (a real click/fill the user did). The
// credential rail is enforced HERE too: for a sensitive field we keep the locator
// (so we know WHERE it is) but NEVER the value / HTML / screenshot.
function recordDemonstration(d = {}) {
  const pid = d.profileId || ensureDefaultProfileId();
  const label = String(d.label || '');
  const sensitive = isSensitiveKey(label);
  const labelNorm = normalizeQuestion(label);
  const id = uid('demo');
  run(`INSERT INTO demonstrations
       (id, profile_id, session_id, job_id, ats, company_key, step_index, action, label, label_norm,
        field_type, selector, xpath, attrs, html, value, screenshot_id, delay_ms, source, ts)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [id, pid, d.sessionId || null, d.jobId || null, d.ats || null, d.companyKey || null,
       d.stepIndex != null ? d.stepIndex : null, d.action || null, label.slice(0, 300), labelNorm,
       d.fieldType || null, d.selector || null, d.xpath || null,
       d.attrs ? JSON.stringify(d.attrs).slice(0, 4000) : null,
       sensitive ? null : (d.html != null ? String(d.html).slice(0, 8000) : null),
       sensitive ? null : (d.value != null ? String(d.value).slice(0, 2000) : null),
       sensitive ? null : (d.screenshotId || null),
       d.delayMs != null ? d.delayMs : null, d.source || 'manual', now()]);
  pruneDemonstrations(pid, d.ats || null, labelNorm);
  return get('SELECT * FROM demonstrations WHERE id = ?', [id]);
}

// Keep the newest N demonstrations per (profile, ats, label); prune older rows + their
// now-orphaned screenshots. Bounded storage, freshest truth always retained.
function pruneDemonstrations(profileId, ats, labelNorm, keepN = DEMOS_KEEP_PER_KEY) {
  if (!labelNorm) return 0;
  const stale = all(
    `SELECT id, screenshot_id FROM demonstrations
     WHERE profile_id = ? AND IFNULL(ats,'') = IFNULL(?, '') AND label_norm = ?
     ORDER BY ts DESC LIMIT -1 OFFSET ?`, [profileId, ats, labelNorm, keepN]);
  for (const r of stale) {
    run('DELETE FROM demonstrations WHERE id = ?', [r.id]);
    if (r.screenshot_id) maybeDeleteScreenshot(r.screenshot_id);
  }
  return stale.length;
}

function demonstrationsFor(profileId, { ats, companyKey, labelNorm } = {}) {
  const pid = profileId || ensureDefaultProfileId();
  const where = ['profile_id = ?']; const args = [pid];
  if (ats) { where.push('ats = ?'); args.push(ats); }
  if (companyKey) { where.push('company_key = ?'); args.push(companyKey); }
  if (labelNorm) { where.push('label_norm = ?'); args.push(labelNorm); }
  return all(`SELECT * FROM demonstrations WHERE ${where.join(' AND ')} ORDER BY session_id, step_index, ts`, args);
}

// demonstrationsForSession — T3 enrichment source. All demos for one teach/apply session
// (and/or one job), ordered by step_index then ts so the distiller can walk them in
// capture order and reason about freshness. Either filter may be omitted.
function demonstrationsForSession(profileId, { sessionId, jobId } = {}) {
  const pid = profileId || ensureDefaultProfileId();
  const where = ['profile_id = ?']; const args = [pid];
  if (sessionId != null) { where.push('session_id = ?'); args.push(sessionId); }
  if (jobId != null) { where.push('job_id = ?'); args.push(jobId); }
  return all(`SELECT * FROM demonstrations WHERE ${where.join(' AND ')} ORDER BY step_index, ts`, args);
}

function recordTeachScreenshot({ profileId, path: p, w, h, bytes } = {}) {
  const id = uid('shot');
  run('INSERT INTO teach_screenshots (id, profile_id, path, w, h, bytes, ts) VALUES (?,?,?,?,?,?,?)',
      [id, profileId || null, p || null, w || null, h || null, bytes || null, now()]);
  return id;
}

// Delete a screenshot file + row only when nothing references it anymore.
function maybeDeleteScreenshot(screenshotId) {
  if (!screenshotId) return;
  if (get('SELECT 1 FROM demonstrations WHERE screenshot_id = ? LIMIT 1', [screenshotId])) return;
  if (get('SELECT 1 FROM recipe_steps WHERE screenshot_id = ? LIMIT 1', [screenshotId])) return;
  const row = get('SELECT path FROM teach_screenshots WHERE id = ?', [screenshotId]);
  if (row && row.path) { try { fs.unlinkSync(row.path); } catch {} }
  run('DELETE FROM teach_screenshots WHERE id = ?', [screenshotId]);
}

// ============================================================
// Review / Audit dashboard — "Taught Procedures" [v2 T5]
// ============================================================
// A step "needs attention" when it's low-confidence (the replayer is unsure it picks the
// right element), was recently CORRECTED (the user just fixed it — surface it so they can
// verify the fix stuck), or is fail-prone (a recipe with more fails than successes drags
// every one of its steps onto the list). Pure read-side flag; nothing is mutated.
const NEEDS_ATTN_CONF = 0.5;                         // confidence below this → attention
const RECENT_CORRECTION_MS = 7 * 24 * 60 * 60 * 1000; // a correction within a week is "recent"
function stepNeedsAttention(step, recipe) {
  const conf = Number(step.confidence);
  if (Number.isFinite(conf) && conf < NEEDS_ATTN_CONF) return true;
  if (step.source === 'correction' && step.updatedAt) {
    const age = Date.now() - new Date(step.updatedAt).getTime();
    if (Number.isFinite(age) && age >= 0 && age < RECENT_CORRECTION_MS) return true;
  }
  // Fail-prone: the parent recipe has diverged more than it has succeeded.
  if (recipe && (Number(recipe.failCount) || 0) > (Number(recipe.successCount) || 0) &&
      (Number(recipe.failCount) || 0) > 0) return true;
  return false;
}

// listRecipesWithSteps(profileId) — the full Taught-Procedures bundle for a profile: every
// recipe (scope ats|company) with its ordered steps, each carrying a `needsAttention` flag.
// Steps are returned in step_index order (= replay order). `company` is the company_key for
// scope='company' recipes, null for the cross-company ATS recipe. Read-only.
function listRecipesWithSteps(profileId) {
  const pid = profileId || ensureDefaultProfileId();
  const recipes = all(
    `SELECT * FROM ats_recipes WHERE profile_id = ?
     ORDER BY ats ASC, (company_key IS NULL) DESC, company_key ASC`, [pid]).map(rowToRecipe);
  return recipes.map((r) => {
    const steps = recipeSteps(r.id).map((s) => ({ ...s, needsAttention: stepNeedsAttention(s, r) }));
    return {
      ...r,
      company: r.companyKey || null,
      steps,
      attentionCount: steps.filter((s) => s.needsAttention).length,
    };
  });
}

// updateRecipeStepFields(stepId, patch) — edit ONE recipe step from the review dashboard.
// Supported edits: defaultValue (the learned answer), labelPattern (rename the field),
// scope (move the step to this recipe's ats↔company sibling recipe), stepIndex (reorder),
// action. The credential rail is authoritative: a step whose (current OR new) label is
// sensitive can NEVER be given a value — the edit is applied but defaultValue stays null.
// Returns the updated step row, or null if the step is gone.
function updateRecipeStepFields(stepId, { defaultValue, labelPattern, scope, stepIndex, action } = {}) {
  if (!stepId) return null;
  const row = get('SELECT * FROM recipe_steps WHERE id = ?', [stepId]);
  if (!row) return null;
  const ts = now();
  const sets = []; const args = [];

  // Resolve the effective label (after a rename) to decide the credential rail.
  const newLabel = labelPattern !== undefined && labelPattern !== null ? String(labelPattern) : null;
  const effectiveLabel = newLabel != null ? newLabel : (row.label_pattern || '');
  const sensitive = isSensitiveKey(effectiveLabel);

  if (newLabel != null) { sets.push('label_pattern = ?'); args.push(newLabel); }
  if (action !== undefined && action !== null) { sets.push('action = ?'); args.push(String(action)); }
  if (Number.isFinite(Number(stepIndex))) { sets.push('step_index = ?'); args.push(Number(stepIndex)); }
  if (defaultValue !== undefined) {
    // RAIL: refuse to persist a value on a sensitive field — keep it null no matter what.
    sets.push('default_value = ?');
    args.push(sensitive ? null : (defaultValue == null ? null : String(defaultValue)));
  }

  // scope flip: move the step into this recipe's sibling recipe of the other scope
  // (ats↔company), creating it if needed. A scope='company' target needs a company_key —
  // reuse the source recipe's company_key, else fall back to its ats name.
  if (scope === 'ats' || scope === 'company') {
    const src = get('SELECT * FROM ats_recipes WHERE id = ?', [row.recipe_id]);
    if (src && src.scope !== scope) {
      const companyKey = scope === 'company'
        ? (normCompanyKey(src.company_key) || normCompanyKey(src.ats) || src.ats)
        : null;
      const dest = upsertRecipe({ profileId: src.profile_id, scope, ats: src.ats, companyKey });
      if (dest && dest.id !== row.recipe_id) {
        const nextIdx = (get('SELECT MAX(step_index) AS m FROM recipe_steps WHERE recipe_id = ?', [dest.id])?.m ?? -1) + 1;
        sets.push('recipe_id = ?'); args.push(dest.id);
        if (!Number.isFinite(Number(stepIndex))) { sets.push('step_index = ?'); args.push(nextIdx); }
      }
    }
  }

  if (!sets.length) return rowToStep(get('SELECT * FROM recipe_steps WHERE id = ?', [stepId]));
  sets.push('updated_at = ?'); args.push(ts);
  args.push(stepId);
  run(`UPDATE recipe_steps SET ${sets.join(', ')} WHERE id = ?`, args);
  return rowToStep(get('SELECT * FROM recipe_steps WHERE id = ?', [stepId]));
}

// deleteRecipeStep(stepId) — remove a step from the review dashboard and clean up its
// now-orphaned screenshot (maybeDeleteScreenshot is a no-op if anything still points at it).
// Returns true if a row was removed.
function deleteRecipeStep(stepId) {
  if (!stepId) return false;
  const row = get('SELECT screenshot_id FROM recipe_steps WHERE id = ?', [stepId]);
  if (!row) return false;
  run('DELETE FROM recipe_steps WHERE id = ?', [stepId]);
  if (row.screenshot_id) maybeDeleteScreenshot(row.screenshot_id);
  return true;
}

// getTeachScreenshotPath(id) — the on-disk PNG path for a teach screenshot, for serving it
// to the dashboard. Null if unknown.
function getTeachScreenshotPath(id) {
  if (!id) return null;
  const row = get('SELECT path FROM teach_screenshots WHERE id = ?', [id]);
  return (row && row.path) || null;
}

module.exports = {
  open, close, backupNow, dailyBackup, maintenance, transaction,
  getSettings, patchSettings, normalizeAutoApply, kvGet, kvSet,
  listJobs, getJob, upsertJob, patchJob, deleteJob, sweepGhosted, stats, activityTrend,
  listEvents, listRecentEvents, recordEvent,
  qaRecord, isHighStakesQuestion, qaLookup, qaList, answerMemory, qaDelete, qaSetAnswer, normalizeQuestion, guessLocale,
  answerShape,   // re-exported so callers that already hold `db` can reach the recall gates
  isPlaceholderAnswer, stripPlaceholderAnswers, isJunkQuestionText,
  humanizeRescueQuestion,
  isMisattributedUrlAnswer, purgeMisattributedUrlAnswers,
  isImplausibleCompany, atsCompanyFromUrl, repairImplausibleCompanies,
  isOpaqueTokenAnswer,
  isConfirmationTitle,
  profileFieldUpsert, profileFieldList, profileFieldSet, profileFieldDelete,
  profileFieldLookup, profileAutofillBundle, harvestAnswersToProfile, backfillProfileFromJobs, deriveProfileFromLearned,
  memoryToProfileData, pushProfileDataToMemory, ensureDefaultProfileId, resolveProfileId,
  classifyAts, normCompanyKey, recordNavEvent, navEventsForProfile, isSensitiveKey,
  upsertRecipe, getRecipe, upsertRecipeStep, recipeSteps, markRecipeOutcome, recordRecipeCorrection, resolveRecipe,
  recordDemonstration, pruneDemonstrations, demonstrationsFor, demonstrationsForSession, recordTeachScreenshot, maybeDeleteScreenshot, pruneOrphanScreenshots,
  queueCounts, queuedBySource, listRecipesWithSteps, updateRecipeStepFields, deleteRecipeStep, getTeachScreenshotPath,
  listProfiles, saveProfile, deleteProfile, profileForSource,
  listDocuments, getDocument, addDocument, patchDocument, deleteDocument, defaultDocument,
  extractKeywords, folderList, folderGet, folderAdd, folderTouch, folderDelete, upsertFolderDocument,
  documentByPath, pruneMissingFolderDocs, listFolderEnabled: () => folderList().filter((f) => f.enabled),
  discoveryBatchStart, discoveryBatchGet, discoveryBatchComplete, discoveryBatchList, discoveryRecordJob,
  discoveryFallbackQueue, discoveryFallbackNext, discoveryFallbackComplete, discoveryHealth, reconcileDiscovery, reconcileAiRuns, deadSources, falseMaybes, pipelineHealth,
  queueList, queueGet, queueHistory, queueBreakdown, jobUrlsForAtsHarvest, summarizeRun, queueRunSummary, queueLive, queueAdd, queuePatch, queueDelete, queueRunStats, queueParkedQuestions, queueNeedsYou, queueRetryParked, retryStaleQueue, reconcileStaleRunning, reclaimDeadParks, reconcileFalseSubmits, quarantineUntrustworthyDone, recoverRaceLostSubmissions, recoverVerifiedEvidenceFromTranscript, creditRaceLostBacklog, isTrustworthyEvidence, saveIntakeAnswer,
  classifyQueueFailure, taskSiteKey, queueActiveSiteKeys, lastStartBySiteKey,
  setEasyApplyCooldown, easyApplyCooledDown, easyApplySupplyExhausted, predictedExternalLinkedIn, easyApplyStatus, easyApplyEligible, easyApplySubmitted24h,
  recordPlatformTouch, downgradePlatformTouch, downgradeLatestPlatformTouch, platformTouchCounts, lastPlatformTouchAt, lastPlatformApplyAt, prunePlatformTouches,
  triageRecord, triageUnreviewed, triagePendingEscalations, triageCoverage,
  applyTriageVerdicts, triageOrphans, selfEmailAddresses,
  setSignedOut, clearSignedOut, isSignedOut, signedOutStatus, signedOutEligible,
  aiPerformance,
  aiLogForJob,
  expireWalledTasks, retireUnanswerableParks, wallLifted, wallHostFamily, wallUp, wallBurst, wallBurstTaskIds, humanRelayActive, wallLiftStats,
  wallBackoffMinutes, wallStreakBump, wallStreakClear, wallHolds, peerLeaseSet, peerLeaseHold, peerLeases,
  aiLog, aiLogList, aiUsage,
  aiRunCreate, aiStepAppend, aiRunFinish, aiRunLinkJob, aiRunsBackfillJobLinks,
  appDocAdd, appDocMarkSent, appDocsForJob, appDocGet, appDocsBackfill, aiRunGet, aiRunSteps, aiRunList,
  aiBlockCreate, aiBlockList, aiBlockGet, aiBlockResolve, aiBlockDismiss, codeHoldCreate, codeHoldCreateDryRun, codeHoldGet, codeHoldByBlock, codeHoldList, codeHoldClaim, codeHoldFinish, codeHoldExpireForProfile, codeHoldSweep, aiBlockCounts,
  exportAll, importAll, bulkImportApplications, wipeAllData,
  emailUpsert, emailsForJob, emailSuggestionsForJob, setEmailMatch, listEmails, emailStats, emailCursor, setEmailCursor, jobsForMatching, findJobByThread, gmailStatusFromCategory, reprocessEmails, elevateJobFromEmail, findJobByUrl,
  recordOutcome, creditOutcomeForEmail, emailsNeedingConfirm, confirmEmailLink, outcomesForJob,
  punish, unpunish, listPunishments, punishmentPenalty, isPunished, punishCompanyCascade,
  geoPenalty, rankJob,
  STATUS_ORDER, TERMINAL, normJobUrl, normKey,
};
