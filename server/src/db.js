import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { config } from './config.js';
import { newId, nowIso } from './util.js';

let db = null;
let txDepth = 0;
let persistenceHook = null;

export function setPersistenceHook(hook) {
  persistenceHook = hook || null;
}

function notifyCommittedWrite() {
  if (txDepth === 0 && persistenceHook) persistenceHook();
}

export function getDb() {
  if (!db) db = openDatabase(config.dbPath);
  return db;
}

export function openDatabase(dbPath) {
  if (dbPath !== ':memory:') fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
  const instance = new DatabaseSync(dbPath);
  instance.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  const schema = fs.readFileSync(new URL('./schema.sql', import.meta.url), 'utf8');
  instance.exec(schema);
  migrate(instance);
  return instance;
}

/* 2026-11 单岗位匹配复用 ai_reports。旧库的 kind CHECK 不包含 match，
   SQLite 不能直接改 CHECK，只能重建表；报告行和（可能已存在的）子表都保留。
   新库由 schema.sql 直接建出带 match 的表，不会进入重建分支。 */
function migrateAiReports(instance) {
  const table = instance.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'ai_reports'").get();
  const sql = String(table?.sql || '');
  if (sql && !sql.includes("'match'")) {
    instance.exec('PRAGMA foreign_keys = OFF');
    try {
      instance.exec(`BEGIN;
        CREATE TABLE ai_reports_match_migration (
          id TEXT PRIMARY KEY,
          owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          kind TEXT NOT NULL,
          resume_id TEXT REFERENCES resumes(id) ON DELETE SET NULL,
          application_ids_json TEXT NOT NULL DEFAULT '[]',
          parent_report_id TEXT REFERENCES ai_reports(id) ON DELETE SET NULL,
          report_version TEXT,
          context_json TEXT,
          status TEXT NOT NULL DEFAULT 'running',
          result_json TEXT,
          error_code TEXT,
          error_message TEXT,
          created_at TEXT NOT NULL,
          completed_at TEXT,
          CHECK (kind IN ('resume','compare','recommend','match')),
          CHECK (status IN ('running','ready','failed'))
        );
        INSERT INTO ai_reports_match_migration
          (id, owner_id, kind, resume_id, application_ids_json, status, result_json,
           error_code, error_message, created_at, completed_at)
        SELECT id, owner_id, kind, resume_id, application_ids_json, status, result_json,
           error_code, error_message, created_at, completed_at FROM ai_reports;
        DROP TABLE ai_reports;
        ALTER TABLE ai_reports_match_migration RENAME TO ai_reports;
        CREATE INDEX IF NOT EXISTS idx_ai_reports_owner ON ai_reports(owner_id, kind, created_at DESC);
        COMMIT;`);
    } catch (err) {
      try { instance.exec('ROLLBACK'); } catch { /* already rolled back */ }
      throw err;
    } finally {
      instance.exec('PRAGMA foreign_keys = ON');
    }
  }
  const addColumn = (tableName, column, definition) => {
    if (!instance.prepare(`PRAGMA table_info(${tableName})`).all().some((c) => c.name === column)) {
      instance.exec(`ALTER TABLE ${tableName} ADD COLUMN ${column} ${definition}`);
    }
  };
  addColumn('ai_reports', 'parent_report_id', 'TEXT');
  addColumn('ai_reports', 'report_version', 'TEXT');
  addColumn('ai_reports', 'context_json', 'TEXT');
}

/* v1.1.1: agent_pending_actions 新增 update_profile 动作类型，旧 CHECK
   只能重建表；旧 pending/confirmed 行完整保留（无入站外键）。 */
function migrateAgentPendingActions(instance) {
  const table = instance.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'agent_pending_actions'").get();
  const sql = String(table?.sql || '');
  if (!sql || sql.includes("'update_job_fields'")) return;
  instance.exec('PRAGMA foreign_keys = OFF');
  try {
    instance.exec(`BEGIN;
      CREATE TABLE agent_pending_actions_v111 (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES agent_sessions(id) ON DELETE CASCADE,
        message_id TEXT REFERENCES agent_messages(id) ON DELETE SET NULL,
        owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        action_type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        summary_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        result_json TEXT,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        resolved_at TEXT,
        CHECK (action_type IN ('update_status','rewrite_resume','update_profile','update_job_fields')),
        CHECK (status IN ('pending','confirmed','cancelled','expired','failed'))
      );
      INSERT INTO agent_pending_actions_v111
        (id, session_id, message_id, owner_id, action_type, payload_json, summary_json,
         status, result_json, expires_at, created_at, resolved_at)
      SELECT id, session_id, message_id, owner_id, action_type, payload_json, summary_json,
         status, result_json, expires_at, created_at, resolved_at FROM agent_pending_actions;
      DROP TABLE agent_pending_actions;
      ALTER TABLE agent_pending_actions_v111 RENAME TO agent_pending_actions;
      CREATE INDEX IF NOT EXISTS idx_agent_pending_owner ON agent_pending_actions(owner_id, status, created_at DESC);
      COMMIT;`);
  } catch (err) {
    try { instance.exec('ROLLBACK'); } catch { /* already rolled back */ }
    throw err;
  } finally {
    instance.exec('PRAGMA foreign_keys = ON');
  }
}

/* 轻量迁移：D06 冻结（2026-10-22）后新装库默认 daily；
   老库一次性把 weekly_monday 迁到 daily，并补 D08 的待确认摘要时间列。 */
function migrate(instance) {
  const addColumn = (table, column, definition) => {
    if (!instance.prepare(`PRAGMA table_info(${table})`).all().some(c => c.name === column)) instance.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  };
  addColumn('notification_preferences', 'stage_followup_days', 'INTEGER NOT NULL DEFAULT 7 CHECK (stage_followup_days IN (0,7,14))');
  addColumn('notification_outbox', 'source_received_at', 'TEXT');
  addColumn('applications', 'jd_text', 'TEXT');
  addColumn('applications', 'jd_status', "TEXT NOT NULL DEFAULT 'missing'");
  addColumn('applications', 'capture_source', 'TEXT');
  addColumn('applications', 'stage_received_at', 'TEXT');
  addColumn('resumes', 'parent_resume_id', 'TEXT');
  addColumn('resumes', 'target_application_id', 'TEXT');
  addColumn('resumes', 'rewrite_summary_json', 'TEXT');
  addColumn('resumes', 'export_docx_path', 'TEXT');
  addColumn('resumes', 'layout_meta_json', 'TEXT');
  addColumn('resumes', 'structured_json', 'TEXT');
  addColumn('resume_rewrite_drafts', 'progress_percent', 'INTEGER NOT NULL DEFAULT 100');
  addColumn('resume_rewrite_drafts', 'progress_label', 'TEXT');
  addColumn('resume_rewrite_drafts', 'qa_context_json', 'TEXT');
  addColumn('resume_rewrite_drafts', 'summary_enabled', 'INTEGER NOT NULL DEFAULT 1');
  instance.exec(`
    CREATE TABLE IF NOT EXISTS user_fact_bank (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      category TEXT NOT NULL DEFAULT 'project',
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      related_organization TEXT,
      source TEXT NOT NULL DEFAULT 'manual',
      source_draft_id TEXT,
      tags_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      CHECK (category IN ('experience','project','metric','skill','highlight'))
    );
    CREATE INDEX IF NOT EXISTS idx_fact_bank_owner ON user_fact_bank(owner_id, updated_at DESC);
  `);
  addColumn('applications', 'stage_anchor_at', 'TEXT');
  addColumn('applications', 'stage_last_notified_anchor', 'TEXT');
  addColumn('applications', 'manual_status_at', 'TEXT');
  addColumn('ai_ingest_runs', 'rule_version', "TEXT NOT NULL DEFAULT 'auto-intake-v1'");
  addColumn('ai_ingest_runs', 'judge_mode', 'TEXT');
  migrateAiReports(instance);
  migrateAgentPendingActions(instance);
  addColumn('ai_reports', 'interview_result_json', 'TEXT');
  addColumn('mail_connections', 'last_sync_stats_json', 'TEXT');
  addColumn('application_field_sources', 'confidence', "TEXT NOT NULL DEFAULT 'medium' CHECK (confidence IN ('low','medium','high'))");
  addColumn('application_field_sources', 'source_detail', 'TEXT');
  if (!instance.prepare("SELECT value FROM meta WHERE key = 'migration_phase2_confidence'").get()) {
    instance.exec("UPDATE application_field_sources SET confidence = 'high' WHERE source_method = 'manual'");
    instance.prepare("INSERT INTO meta(key,value) VALUES ('migration_phase2_confidence','1')").run();
  }
  if (!instance.prepare("SELECT value FROM meta WHERE key = 'migration_phase2_followup'").get()) {
    instance.exec(`UPDATE notification_outbox SET source_received_at = COALESCE(
      (SELECT m.received_at FROM events e JOIN mail_messages m ON e.owner_id=m.owner_id AND e.connection_id=m.connection_id
        AND e.mailbox=m.mailbox AND e.uidvalidity=m.uidvalidity AND e.uid=m.uid WHERE e.id=notification_outbox.event_id), occurred_at)
      WHERE source_received_at IS NULL;
      UPDATE applications SET stage_received_at = COALESCE(last_status_changed_at, applied_at),
        stage_anchor_at = MAX(COALESCE(last_status_changed_at, applied_at, ''), COALESCE(interview_scheduled_at, ''))
        WHERE status IN ('assessment','interview') AND stage_anchor_at IS NULL;`);
    instance.prepare("INSERT INTO meta (key, value) VALUES ('migration_phase2_followup', '1')").run();
  }
  if (!instance.prepare("SELECT value FROM meta WHERE key = 'migration_phase2_mail_link'").get()) {
    instance.exec(`UPDATE review_items SET source_mail_id = (
      SELECT m.id FROM events e JOIN mail_messages m ON m.owner_id = e.owner_id
        AND m.connection_id = e.connection_id AND m.mailbox = e.mailbox
        AND m.uidvalidity = e.uidvalidity AND m.uid = e.uid
      WHERE e.id = review_items.source_event_id AND e.owner_id = review_items.owner_id
      LIMIT 1) WHERE status = 'open' AND source_mail_id IS NULL`);
    instance.prepare("INSERT INTO meta (key, value) VALUES ('migration_phase2_mail_link', '1')").run();
  }
  addColumn('notification_preferences', 'last_review_digest_at', 'TEXT');
  addColumn('mail_test_runs', 'request_hash', "TEXT NOT NULL DEFAULT ''");
  const done = instance.prepare("SELECT value FROM meta WHERE key = 'migration_d06_daily'").get();
  if (!done) {
    instance.exec("UPDATE notification_preferences SET review_frequency = 'daily' WHERE review_frequency = 'weekly_monday'");
    instance.prepare("INSERT INTO meta (key, value) VALUES ('migration_d06_daily', '1')").run();
  }
}

export function closeDb() {
  if (db) {
    try { db.close(); } catch { /* ignore */ }
    db = null;
  }
}

export function transaction(fn) {
  const database = getDb();
  if (txDepth > 0) return fn(database);
  database.exec('BEGIN IMMEDIATE');
  txDepth++;
  let committed = false;
  try {
    const result = fn(database);
    database.exec('COMMIT');
    committed = true;
    return result;
  } catch (err) {
    try { database.exec('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  } finally {
    txDepth--;
    if (committed) notifyCommittedWrite();
  }
}

export function one(sql, params = []) {
  return getDb().prepare(sql).get(...params) || null;
}

export function all(sql, params = []) {
  return getDb().prepare(sql).all(...params);
}

export function run(sql, params = []) {
  const result = getDb().prepare(sql).run(...params);
  notifyCommittedWrite();
  return result;
}

export function bumpRevision() {
  getDb().prepare("UPDATE meta SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT) WHERE key = 'data_revision'").run();
  notifyCommittedWrite();
}

export function dataRevision() {
  return one("SELECT value FROM meta WHERE key = 'data_revision'")?.value || '1';
}

export function ensurePreferences(ownerId) {
  getDb().prepare(`INSERT OR IGNORE INTO notification_preferences
    (owner_id, mode, review_frequency, review_threshold_days, version, updated_at)
    VALUES (?, 'all', 'daily', 14, 1, ?)`).run(ownerId, nowIso());
  notifyCommittedWrite();
}

export function getUserByEmail(email) {
  return one('SELECT * FROM users WHERE email_normalized = ?', [email]);
}

export function getApplication(ownerId, applicationId) {
  return one('SELECT * FROM applications WHERE id = ? AND owner_id = ?', [applicationId, ownerId]);
}

export function markApplicationChanged(ownerId, applicationId, eventId, sourceMethod, fields, options = {}) {
  const app = one('SELECT * FROM applications WHERE id = ? AND owner_id = ?', [applicationId, ownerId]);
  if (!app) return null;
  fields = { ...fields };
  const targetStatus = fields.status || app.status;
  if (!('stage_anchor_at' in fields) && ['assessment', 'interview'].includes(targetStatus) && (targetStatus !== app.status || ('interview_scheduled_at' in fields && fields.interview_scheduled_at !== app.interview_scheduled_at))) {
    const event = eventId ? one('SELECT source_method, occurred_at, payload_json FROM events WHERE id = ? AND owner_id = ?', [eventId, ownerId]) : null;
    const payload = event ? JSON.parse(event.payload_json || '{}') : {};
    const received = targetStatus === app.status ? (app.stage_received_at || app.last_status_changed_at || nowIso())
      : (event?.source_method === 'mail' ? (payload.source_received_at || event.occurred_at) : fields.last_status_changed_at || event?.occurred_at || nowIso());
    fields.stage_received_at = received;
    const scheduled = targetStatus === 'interview' ? (fields.interview_scheduled_at ?? app.interview_scheduled_at) : null;
    fields.stage_anchor_at = scheduled && Date.parse(scheduled) > Date.parse(received) ? scheduled : received;
    if (targetStatus !== app.status) { fields.last_reviewed_at = null; fields.stage_last_notified_anchor = null; }
  }
  const changed = Object.keys(fields);
  if (!changed.length) return app;
  const sets = changed.map((f) => `${f} = ?`).join(', ');
  const values = changed.map((f) => fields[f]);
  getDb().prepare(`UPDATE applications SET ${sets}, updated_at = ?, version = version + 1 WHERE id = ? AND owner_id = ?`)
    .run(...values, nowIso(), applicationId, ownerId);
  notifyCommittedWrite();
  getDb().prepare(`INSERT INTO application_history
    (id, owner_id, application_id, event_id, from_status, to_status, changed_fields_json, changed_at, source_method, reason)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(
      newId('hist'),
      ownerId,
      applicationId,
      eventId || null,
      app.status,
      fields.status || app.status,
      JSON.stringify(Object.fromEntries(changed.map((k) => [k, { from: app[k], to: fields[k] }]))),
      nowIso(),
      sourceMethod,
      options.reason || null
    );
  notifyCommittedWrite();
  for (const field of changed) {
    const sourceEvent = eventId ? one('SELECT payload_json FROM events WHERE id = ? AND owner_id = ?', [eventId, ownerId]) : null;
    const payload = sourceEvent ? JSON.parse(sourceEvent.payload_json || '{}') : {};
    const confidence = sourceMethod === 'manual' ? 'high' : (options.fieldConfidence?.[field] || payload.field_confidence?.[field] || 'medium');
    const sourceDetail = options.sourceDetails?.[field] ?? payload.field_sources?.[field] ?? null;
    getDb().prepare(`INSERT INTO application_field_sources
      (application_id, owner_id, field, source_method, event_id, updated_at, confidence, source_detail)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(application_id, field) DO UPDATE SET source_method=excluded.source_method,
        event_id=excluded.event_id, updated_at=excluded.updated_at, confidence=excluded.confidence, source_detail=excluded.source_detail`)
      .run(applicationId, ownerId, field, sourceMethod, eventId || null, nowIso(), confidence, sourceDetail);
    notifyCommittedWrite();
  }
  bumpRevision();
  notifyCommittedWrite();
  return one('SELECT * FROM applications WHERE id = ? AND owner_id = ?', [applicationId, ownerId]);
}
