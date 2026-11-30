PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email_normalized TEXT NOT NULL UNIQUE,
  email_display TEXT NOT NULL,
  allowlisted INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  last_login_at TEXT,
  deletion_blocked INTEGER NOT NULL DEFAULT 0,
  deletion_generation INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS beta_invites (
  id TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL UNIQUE,
  max_uses INTEGER NOT NULL DEFAULT 10,
  used_count INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  rotated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_beta_invites_active ON beta_invites(active, created_at DESC);

CREATE TABLE IF NOT EXISTS beta_invite_redemptions (
  email_normalized TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  invite_id TEXT NOT NULL REFERENCES beta_invites(id),
  redeemed_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_beta_redemptions_invite ON beta_invite_redemptions(invite_id);

CREATE TABLE IF NOT EXISTS otp_challenges (
  id TEXT PRIMARY KEY,
  email_normalized TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 5,
  consumed_at TEXT,
  created_at TEXT NOT NULL,
  request_ip_hash TEXT
);
CREATE INDEX IF NOT EXISTS idx_otp_email_created ON otp_challenges(email_normalized, created_at DESC);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  auth_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  user_agent_hash TEXT
);
CREATE INDEX IF NOT EXISTS idx_sessions_owner ON sessions(owner_id);

CREATE TABLE IF NOT EXISTS rate_limits (
  key TEXT NOT NULL,
  window_start INTEGER NOT NULL,
  count INTEGER NOT NULL,
  PRIMARY KEY (key, window_start)
);

CREATE TABLE IF NOT EXISTS applications (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  company_name TEXT NOT NULL,
  company_key TEXT NOT NULL,
  job_title TEXT NOT NULL,
  site_key TEXT,
  site_job_id TEXT,
  site_application_id TEXT,
  recruitment_batch TEXT,
  location TEXT,
  jd_summary TEXT,
  jd_text TEXT,
  channel TEXT NOT NULL DEFAULT '未知',
  job_url TEXT,
  canonical_job_url TEXT,
  status_url TEXT,
  status_url_scope TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  has_applied INTEGER NOT NULL DEFAULT 0,
  applied_at TEXT,
  applied_at_precision TEXT NOT NULL DEFAULT 'unknown',
  first_viewed_at TEXT,
  last_viewed_at TEXT,
  form_started_at TEXT,
  last_status_changed_at TEXT,
  manual_status_at TEXT,
  last_progress_at TEXT,
  stage_received_at TEXT,
  stage_anchor_at TEXT,
  stage_last_notified_anchor TEXT,
  last_site_observed_at TEXT,
  last_reviewed_at TEXT,
  deadline_at TEXT,
  deadline_precision TEXT,
  interview_round INTEGER,
  round_label TEXT,
  interview_scheduled_at TEXT,
  last_interview_completed_at TEXT,
  source_methods_json TEXT NOT NULL DEFAULT '[]',
  latest_event_id TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  archived_at TEXT,
  archive_reason TEXT,
  last_b_notified_at TEXT,
  last_a_notified_at TEXT,
  deletion_generation INTEGER NOT NULL DEFAULT 0,
  CHECK (status IN ('pending','applied','assessment','interview','offer','rejected','closed')),
  CHECK (has_applied IN (0,1)),
  CHECK (has_applied = 1 OR status IN ('pending','closed'))
);
CREATE INDEX IF NOT EXISTS idx_apps_owner_updated ON applications(owner_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_apps_owner_status ON applications(owner_id, status);
CREATE INDEX IF NOT EXISTS idx_apps_owner_archived ON applications(owner_id, archived_at);
CREATE INDEX IF NOT EXISTS idx_apps_owner_sitejob ON applications(owner_id, site_key, site_job_id);
CREATE INDEX IF NOT EXISTS idx_apps_owner_canonical ON applications(owner_id, canonical_job_url);
CREATE INDEX IF NOT EXISTS idx_apps_owner_siteapp ON applications(owner_id, site_key, site_application_id);

CREATE TABLE IF NOT EXISTS application_history (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  application_id TEXT NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
  event_id TEXT,
  from_status TEXT,
  to_status TEXT,
  changed_fields_json TEXT NOT NULL DEFAULT '{}',
  changed_at TEXT NOT NULL,
  source_method TEXT NOT NULL,
  reason TEXT
);
CREATE INDEX IF NOT EXISTS idx_history_app ON application_history(owner_id, application_id, changed_at DESC);

CREATE TABLE IF NOT EXISTS application_field_sources (
  application_id TEXT NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  field TEXT NOT NULL,
  source_method TEXT NOT NULL,
  event_id TEXT,
  confidence TEXT NOT NULL DEFAULT 'medium' CHECK (confidence IN ('low','medium','high')),
  source_detail TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (application_id, field)
);

CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client_event_id TEXT NOT NULL,
  source_method TEXT NOT NULL,
  event_type TEXT NOT NULL,
  site_key TEXT,
  site_job_id TEXT,
  site_application_id TEXT,
  application_id TEXT REFERENCES applications(id) ON DELETE SET NULL,
  occurred_at TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  received_at TEXT NOT NULL,
  schema_version TEXT NOT NULL,
  adapter_version TEXT,
  parser_version TEXT,
  evidence_level TEXT NOT NULL,
  evidence_code TEXT,
  payload_json TEXT NOT NULL DEFAULT '{}',
  payload_hash TEXT NOT NULL,
  processing_state TEXT NOT NULL DEFAULT 'pending',
  review_reason TEXT,
  clock_skew_flag INTEGER NOT NULL DEFAULT 0,
  processed_at TEXT,
  processing_error TEXT,
  connection_id TEXT,
  mailbox TEXT,
  uidvalidity TEXT,
  uid TEXT,
  UNIQUE (owner_id, source_method, client_event_id),
  CHECK (processing_state IN ('pending','applied','ignored','failed'))
);
CREATE INDEX IF NOT EXISTS idx_events_owner_received ON events(owner_id, received_at DESC);
CREATE INDEX IF NOT EXISTS idx_events_owner_app ON events(owner_id, application_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_events_mail_source ON events(connection_id, mailbox, uidvalidity, uid) WHERE connection_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS review_items (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  reason_code TEXT NOT NULL,
  summary TEXT NOT NULL,
  evidence_json TEXT NOT NULL DEFAULT '{}',
  suggested_changes_json TEXT NOT NULL DEFAULT '{}',
  candidates_json TEXT NOT NULL DEFAULT '[]',
  source_event_id TEXT REFERENCES events(id) ON DELETE SET NULL,
  source_mail_id TEXT,
  status TEXT NOT NULL DEFAULT 'open',
  resolution_json TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  resolved_at TEXT,
  CHECK (status IN ('open','resolved','dismissed'))
);
CREATE INDEX IF NOT EXISTS idx_reviews_owner_status ON review_items(owner_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS review_resolutions (
  id TEXT PRIMARY KEY,
  review_id TEXT NOT NULL REFERENCES review_items(id) ON DELETE CASCADE,
  owner_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  result_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (review_id, idempotency_key)
);

CREATE TABLE IF NOT EXISTS plugin_pairings (
  id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL UNIQUE,
  request_secret_hash TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  device_name TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  owner_id TEXT REFERENCES users(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL,
  approved_at TEXT,
  exchanged_at TEXT,
  created_at TEXT NOT NULL,
  CHECK (status IN ('pending','approved','exchanged','expired'))
);
CREATE INDEX IF NOT EXISTS idx_pairings_owner ON plugin_pairings(owner_id);

CREATE TABLE IF NOT EXISTS plugin_devices (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device_name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  binding_version INTEGER NOT NULL DEFAULT 1,
  pairing_id TEXT,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_heartbeat_at TEXT,
  last_event_at TEXT,
  server_revoked_at TEXT,
  device_cleanup_state TEXT NOT NULL DEFAULT 'unknown',
  device_cleanup_ack_at TEXT,
  CHECK (device_cleanup_state IN ('unknown','acknowledged'))
);
CREATE INDEX IF NOT EXISTS idx_devices_owner ON plugin_devices(owner_id);

CREATE TABLE IF NOT EXISTS mail_connections (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  mode TEXT NOT NULL,
  scan_since TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'connecting',
  consent_version TEXT NOT NULL,
  credential_ciphertext TEXT,
  credential_iv TEXT,
  credential_tag TEXT,
  last_sync_attempt_at TEXT,
  last_sync_success_at TEXT,
  last_error_code TEXT,
  last_error_message TEXT,
  binding_version INTEGER NOT NULL DEFAULT 1,
  sync_lease_until TEXT,
  sync_lease_owner TEXT,
  first_scan_total INTEGER,
  first_scan_processed INTEGER NOT NULL DEFAULT 0,
  last_sync_stats_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (mode IN ('headers_only','recruitment_body')),
  CHECK (status IN ('connecting','connected','syncing','degraded','reauth_required','disconnected'))
);
CREATE INDEX IF NOT EXISTS idx_mail_owner ON mail_connections(owner_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_mail_owner_active ON mail_connections(owner_id) WHERE status <> 'disconnected';

CREATE TABLE IF NOT EXISTS mail_cursors (
  connection_id TEXT NOT NULL REFERENCES mail_connections(id) ON DELETE CASCADE,
  owner_id TEXT NOT NULL,
  mailbox TEXT NOT NULL,
  uidvalidity TEXT,
  last_uid TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (connection_id, mailbox)
);

CREATE TABLE IF NOT EXISTS mail_messages (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  connection_id TEXT NOT NULL REFERENCES mail_connections(id) ON DELETE CASCADE,
  mailbox TEXT NOT NULL,
  uidvalidity TEXT NOT NULL,
  uid TEXT NOT NULL,
  message_id TEXT,
  subject_excerpt TEXT,
  from_domain TEXT,
  received_at TEXT,
  category TEXT,
  processing_state TEXT NOT NULL DEFAULT 'pending',
  review_item_id TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (connection_id, mailbox, uidvalidity, uid)
);

CREATE TABLE IF NOT EXISTS notification_preferences (
  owner_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  mode TEXT NOT NULL DEFAULT 'all',
  review_frequency TEXT NOT NULL DEFAULT 'daily',
  review_threshold_days INTEGER NOT NULL DEFAULT 14,
  last_review_digest_at TEXT,
  stage_followup_days INTEGER NOT NULL DEFAULT 7 CHECK (stage_followup_days IN (0,7,14)),
  version INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL,
  CHECK (mode IN ('all','changes_only','review_only','off')),
  CHECK (review_frequency IN ('weekly_monday','daily')),
  CHECK (review_threshold_days BETWEEN 7 AND 30)
);

CREATE TABLE IF NOT EXISTS notification_outbox (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  application_id TEXT NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
  event_id TEXT,
  kind TEXT NOT NULL,
  summary TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  consumed_batch_id TEXT,
  source_received_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_outbox_owner_pending ON notification_outbox(owner_id, consumed_batch_id);

CREATE TABLE IF NOT EXISTS notification_batches (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  business_date TEXT NOT NULL,
  channel TEXT NOT NULL DEFAULT 'email',
  status TEXT NOT NULL,
  subject TEXT,
  item_count_a INTEGER NOT NULL DEFAULT 0,
  item_count_b INTEGER NOT NULL DEFAULT 0,
  provider_message_id TEXT,
  error_code TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (owner_id, business_date, channel),
  CHECK (status IN ('pending','sending','sent','failed','delivery_unknown','skipped_empty','cancelled'))
);

CREATE TABLE IF NOT EXISTS notification_batch_items (
  batch_id TEXT NOT NULL REFERENCES notification_batches(id) ON DELETE CASCADE,
  owner_id TEXT NOT NULL,
  application_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  snapshot_json TEXT NOT NULL,
  PRIMARY KEY (batch_id, application_id, kind)
);

CREATE TABLE IF NOT EXISTS reminder_links (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  application_id TEXT NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
  action TEXT NOT NULL DEFAULT 'reviewed_no_change',
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  completed_at TEXT,
  confirmation_result_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_reminder_owner_app ON reminder_links(owner_id, application_id);

CREATE TABLE IF NOT EXISTS reminder_confirmations (
  id TEXT PRIMARY KEY,
  link_id TEXT NOT NULL REFERENCES reminder_links(id) ON DELETE CASCADE,
  owner_id TEXT NOT NULL,
  application_id TEXT NOT NULL,
  application_version INTEGER NOT NULL,
  idempotency_key TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  token_ciphertext TEXT NOT NULL,
  token_iv TEXT NOT NULL,
  token_tag TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'ready',
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  consumed_at TEXT,
  UNIQUE (link_id, idempotency_key),
  CHECK (state IN ('ready','consumed','expired'))
);

CREATE TABLE IF NOT EXISTS deletion_jobs (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  status TEXT NOT NULL,
  scope_json TEXT NOT NULL DEFAULT '{}',
  progress_json TEXT NOT NULL DEFAULT '{}',
  requested_at TEXT NOT NULL,
  completed_at TEXT,
  error_code TEXT,
  CHECK (status IN ('requested','blocking_writes','deleting','awaiting_device_ack','completed','failed'))
);

CREATE TABLE IF NOT EXISTS deletion_guards (
  owner_id TEXT PRIMARY KEY,
  generation INTEGER NOT NULL,
  blocked_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS idempotency_keys (
  owner_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  status_code INTEGER NOT NULL,
  response_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  PRIMARY KEY (owner_id, scope, key)
);

CREATE TABLE IF NOT EXISTS audit_log (
  id TEXT PRIMARY KEY,
  owner_id TEXT,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  target_type TEXT,
  target_id TEXT,
  meta_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_owner ON audit_log(owner_id, created_at DESC);


-- v1.1.0 Agent assistant: sessions/messages/tool audits/pending write actions.
CREATE TABLE IF NOT EXISTS agent_sessions (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT,
  context_resume_id TEXT REFERENCES resumes(id) ON DELETE SET NULL,
  context_application_id TEXT REFERENCES applications(id) ON DELETE SET NULL,
  summary_text TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  archived_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_agent_sessions_owner ON agent_sessions(owner_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS agent_messages (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES agent_sessions(id) ON DELETE CASCADE,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  meta_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  CHECK (role IN ('user','assistant','context_boundary'))
);
CREATE INDEX IF NOT EXISTS idx_agent_messages_session ON agent_messages(session_id, created_at ASC);

CREATE TABLE IF NOT EXISTS agent_tool_runs (
  id TEXT PRIMARY KEY,
  session_id TEXT REFERENCES agent_sessions(id) ON DELETE CASCADE,
  message_id TEXT REFERENCES agent_messages(id) ON DELETE SET NULL,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tool_name TEXT NOT NULL,
  input_json TEXT NOT NULL DEFAULT '{}',
  output_summary_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'ok',
  latency_ms INTEGER,
  prompt_tokens INTEGER,
  completion_tokens INTEGER,
  created_at TEXT NOT NULL,
  CHECK (status IN ('ok','error'))
);
CREATE INDEX IF NOT EXISTS idx_agent_tool_runs_session ON agent_tool_runs(session_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_agent_tool_runs_created ON agent_tool_runs(created_at);

CREATE TABLE IF NOT EXISTS agent_pending_actions (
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
CREATE INDEX IF NOT EXISTS idx_agent_pending_owner ON agent_pending_actions(owner_id, status, created_at DESC);

INSERT OR IGNORE INTO meta (key, value) VALUES ('data_revision', '1');
INSERT OR IGNORE INTO meta (key, value) VALUES ('schema_version', '1');

-- 管理员模板版本和邮件审计；不保存真实验证码正文或 SMTP 凭据。
CREATE TABLE IF NOT EXISTS mail_template_versions (
  template_id TEXT NOT NULL, version INTEGER NOT NULL, definition_json TEXT NOT NULL,
  actor TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(template_id, version)
);
CREATE TABLE IF NOT EXISTS mail_deliveries (
  id TEXT PRIMARY KEY, owner_id TEXT, recipient TEXT NOT NULL, kind TEXT NOT NULL,
  subject TEXT NOT NULL, versions_json TEXT NOT NULL DEFAULT '{}', context_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL, transport TEXT NOT NULL, provider_message_id TEXT,
  error_code TEXT, error_message TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS mail_test_runs (
  id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, request_key TEXT NOT NULL, request_hash TEXT NOT NULL DEFAULT '',
  mode TEXT NOT NULL, recipient TEXT NOT NULL, application_id TEXT, template_id TEXT,
  status TEXT NOT NULL, result_json TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  UNIQUE(owner_id, request_key)
);

CREATE INDEX IF NOT EXISTS idx_mail_deliveries_owner ON mail_deliveries(owner_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_mail_test_owner ON mail_test_runs(owner_id, created_at DESC);
-- 简历版本与 AI 报告（文本/画像属于用户个人数据；不保存原始文件二进制）
CREATE TABLE IF NOT EXISTS resumes (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  filename TEXT NOT NULL,
  mime TEXT,
  size INTEGER NOT NULL,
  text TEXT NOT NULL,
  text_chars INTEGER NOT NULL,
  profile_json TEXT,
  status TEXT NOT NULL DEFAULT 'parsed',
  error_code TEXT,
  error_message TEXT,
  is_current INTEGER NOT NULL DEFAULT 0,
  parent_resume_id TEXT,
  target_application_id TEXT,
  rewrite_summary_json TEXT,
  export_docx_path TEXT,
  layout_meta_json TEXT,
  structured_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (status IN ('parsed','analyzing','ready','failed'))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_resume_current ON resumes(owner_id) WHERE is_current = 1;
CREATE INDEX IF NOT EXISTS idx_resumes_owner ON resumes(owner_id, created_at DESC);

CREATE TABLE IF NOT EXISTS user_profiles (
  owner_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  preferred_locations_json TEXT NOT NULL DEFAULT '[]',
  salary_expectation TEXT,
  work_mode TEXT,
  career_direction TEXT,
  industry_preferences_json TEXT NOT NULL DEFAULT '[]',
  company_preferences_json TEXT NOT NULL DEFAULT '[]',
  summary_text TEXT,
  status TEXT NOT NULL DEFAULT 'draft',
  onboarding_completed_at TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (status IN ('draft','confirmed'))
);

CREATE TABLE IF NOT EXISTS resume_rewrite_drafts (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  source_resume_id TEXT REFERENCES resumes(id) ON DELETE SET NULL,
  application_id TEXT REFERENCES applications(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'ready',
  jd_analysis_json TEXT,
  alignment_json TEXT,
  blocks_json TEXT,
  report_json TEXT,
  proposed_name TEXT,
  progress_percent INTEGER NOT NULL DEFAULT 100,
  progress_label TEXT,
  qa_context_json TEXT,
  summary_enabled INTEGER NOT NULL DEFAULT 1,
  result_resume_id TEXT REFERENCES resumes(id) ON DELETE SET NULL,
  error_message TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (status IN ('ready','failed','confirmed'))
);
CREATE INDEX IF NOT EXISTS idx_rewrite_drafts_owner ON resume_rewrite_drafts(owner_id, updated_at DESC);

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

CREATE TABLE IF NOT EXISTS ai_reports (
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
  interview_result_json TEXT,
  error_code TEXT,
  error_message TEXT,
  created_at TEXT NOT NULL,
  completed_at TEXT,
  CHECK (kind IN ('resume','compare','recommend','match')),
  CHECK (status IN ('running','ready','failed'))
);
CREATE INDEX IF NOT EXISTS idx_ai_reports_owner ON ai_reports(owner_id, kind, created_at DESC);

-- 单岗位匹配中的“用户确认补充”：只追加用户明确确认的一段经历/技能/偏好，
-- 不改写简历画像，也不推断熟练程度或成果。报告结果保留当时的依据快照。
CREATE TABLE IF NOT EXISTS ai_match_corrections (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  report_id TEXT NOT NULL REFERENCES ai_reports(id) ON DELETE CASCADE,
  application_id TEXT NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
  dimension TEXT NOT NULL,
  original_judgment TEXT NOT NULL,
  user_text TEXT NOT NULL,
  proposed_field TEXT NOT NULL DEFAULT 'other',
  scope TEXT NOT NULL DEFAULT 'application',
  created_at TEXT NOT NULL,
  CHECK (dimension IN ('hard_gate','skills','experience','industry','preference','achievements')),
  CHECK (proposed_field IN ('skill','experience','industry','achievement','preference','other')),
  CHECK (scope IN ('application','all')),
  UNIQUE (owner_id, report_id, dimension, user_text)
);
CREATE INDEX IF NOT EXISTS idx_ai_match_corrections_owner
  ON ai_match_corrections(owner_id, application_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ai_match_corrections_report
  ON ai_match_corrections(report_id, created_at);

-- 招聘进展自动工作流的审计/重试记录；原始邮件正文不在此重复存储。
CREATE TABLE IF NOT EXISTS ai_ingest_runs (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  source_method TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'running',
  attempts INTEGER NOT NULL DEFAULT 0,
  llm_model TEXT,
  jev_model TEXT,
  judge_mode TEXT,
  rule_version TEXT NOT NULL DEFAULT 'auto-intake-v1',
  extraction_json TEXT,
  jev_json TEXT,
  decision TEXT,
  reason_code TEXT,
  application_id TEXT REFERENCES applications(id) ON DELETE SET NULL,
  before_status TEXT,
  after_status TEXT,
  error_code TEXT,
  error_message TEXT,
  next_retry_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (status IN ('running','completed','review','ignored','retry','failed')),
  UNIQUE(event_id)
);
CREATE INDEX IF NOT EXISTS idx_ai_ingest_retry ON ai_ingest_runs(status, next_retry_at);
CREATE INDEX IF NOT EXISTS idx_ai_ingest_owner ON ai_ingest_runs(owner_id, created_at DESC);
