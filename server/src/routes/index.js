import crypto from 'node:crypto';
import { jdEnabled, extractJd } from '../modules/jd-extraction/service.js';
import { recognizeJdCompany } from '../modules/jd-extraction/vision.js';
import { getApplication, markApplicationChanged, transaction } from '../db.js';
import { config, featureFlags } from '../config.js';
import { all, dataRevision, one, run } from '../db.js';
import { route, jsonStatus, stripInternal } from '../http.js';
import {
  AppError, assert, newId, nowIso, safeEqualHex, safeJsonParse, sha256, STATUS_LABELS
} from '../util.js';
import {
  authMe, clearSessionCookie, reauthenticate, requestOtp, requireAuth, requireRecentAuth, revokeSession,
  sessionCookie, verifyOtp
} from '../auth.js';
import { withIdempotency } from '../idempotency.js';
import { getProfile, saveProfile } from '../modules/profile/service.js';
import {
  confirmRewriteDraft, deleteRewriteDraft, generateFlashQuestions, generateRewriteDraft,
  getRewriteDraft, listActiveRewriteDrafts, listRewriteDrafts, updateRewriteDraft
} from '../modules/career-ai/rewrite-workbench.js';
import {
  createFactBankItem, deleteFactBankItem, listFactBank, updateFactBankItem
} from '../modules/career-ai/fact-bank.js';
import { readResumeDocx, writeResumeDocx } from '../modules/career-ai/docx-exporter.js';
import {
  applicationDetail, ledgerResponse, reviewDetail, reviewList
} from '../domain/ledger.js';
import {
  archiveApplication, assignReview, correctApplication, markApplicationReviewed, resolveReview, setApplicationStatusManually, undoReview, undoAutomaticMail
} from '../domain/reviews.js';
import { manualCreate, getPreferences } from '../domain/applications.js';
import {
  authenticateDevice, cleanupAck, createPairing, approvePairing, deviceSelf, exchangePairing, heartbeat,
  ingestBatch, revokeDevice
} from '../modules/data-capture/plugin.js';
import {
  createMailConnection, disconnectMailConnection, getMailConnection, listMailConnections,
  reauthorizeMailConnection, triggerMailSync, updateMailConnectionMode
} from '../modules/data-capture/mail/connections.js';
import { batchPreview, prepareReminderConfirmation, reminderLinkRead, runReminders } from '../modules/mail-push/reminders.js';
import { confirmReviewIntake } from '../modules/recruitment-intake/confirm.js';
import {
  getDeletionJob, latestDeletionJob, requestDeletion
} from '../domain/deletion.js';
import { runTick, schedulerStatus } from '../jobs/scheduler.js';
import {
  addMatchCorrection, aiStatus, analyzeResume, correctResumeText, createResumeFromBuffer,
  createResumeFromText, currentResume, getReport, getResume, interviewQuestionsForReport,
  listMatchCorrections, listMatchReports, listResumes, matchApplication, recommendForOwner,
  renameResume, setCurrentResume
} from '../modules/career-ai/service.js';

import { registerMailAdminRoutes } from '../modules/mail-push/admin.js';
import {
  cancelAgentAction, confirmAgentAction, createAgentSession, deleteAgentSession, getAgentContext,
  getAgentMessages, getAgentSessions, streamAgentChat, updateAgentContext
} from '../modules/agent/api.js';

function requireAdmin(auth) {
  if (!config.adminEmails.has(auth.user.email_normalized)) {
    throw new AppError(403, 'ADMIN_REQUIRED', '仅管理员可访问该功能');
  }
}
function optionalAuth(req) {
  try {
    return requireAuth(req);
  } catch {
    return null;
  }
}

function publicUser(user) {
  return { email: user.email_display, owner_id: user.id, allowlisted: !!user.allowlisted };
}

function deviceProjection(device) {
  return {
    id: device.id,
    name: device.device_name,
    binding_version: device.binding_version,
    created_at: device.created_at,
    expires_at: device.expires_at || null,
    last_heartbeat_at: device.last_heartbeat_at,
    last_event_at: device.last_event_at,
    server_revoked_at: device.server_revoked_at,
    device_cleanup_state: device.device_cleanup_state,
    device_cleanup_ack_at: device.device_cleanup_ack_at
  };
}

function issueSessionResponse(result) {
  return jsonStatus(200, {
    user: result.user,
    expires_at: result.session.expiresAt,
    message: '登录成功'
  }, {
    'Set-Cookie': sessionCookie(result.session.token, config.sessionDays * 86400)
  });
}

export function registerRoutes() {
  registerMailAdminRoutes();
  // ---------- auth ----------
  route('POST', '/api/v1/auth/request-otp', async (req) => requestOtp(req.body.email, req), { public: true, csrf: false });
  route('POST', '/api/v1/auth/verify-otp', async (req) => {
    const result = await verifyOtp(req.body.email, req.body.code, req, req.body.invite_code || '');
    return issueSessionResponse(result);
  }, { public: true, csrf: false });
  route('POST', '/api/v1/auth/logout', (req) => {
    revokeSession(req);
    return jsonStatus(200, { logged_out: true }, { 'Set-Cookie': clearSessionCookie() });
  });
  route('POST', '/api/v1/auth/reauthenticate', async (req) => {
    const auth = requireAuth(req);
    const result = await reauthenticate(req, req.body.email, req.body.code);
    return { ...result, email: auth.user.email_display };
  });

  route('GET', '/api/v1/me', (req) => {
    const auth = requireAuth(req);
    const mail = one('SELECT * FROM mail_connections WHERE owner_id = ? ORDER BY created_at DESC LIMIT 1', [auth.ownerId]);
    const devices = all('SELECT * FROM plugin_devices WHERE owner_id = ? ORDER BY created_at DESC', [auth.ownerId]);
    const deletion = latestDeletionJob(auth.ownerId);
    const mailStats = mail ? safeJsonParse(mail.last_sync_stats_json, null) : null;
    const intakeHealth = {
      retry: Number(one("SELECT COUNT(*) AS n FROM ai_ingest_runs WHERE owner_id = ? AND status = 'retry'", [auth.ownerId])?.n || 0),
      failed: Number(one("SELECT COUNT(*) AS n FROM review_items WHERE owner_id = ? AND status = 'open' AND reason_code = 'AI_RETRY_EXHAUSTED'", [auth.ownerId])?.n || 0)
    };
    return {
      data: {
        ...authMe(auth),
        user: { ...authMe(auth).user, ...publicUser(auth.user) },
        mail_connection: mail ? {
          id: mail.id, email: mail.email, mode: mail.mode, status: mail.status,
          scan_since: mail.scan_since,
          last_sync_success_at: mail.last_sync_success_at, last_error_code: mail.last_error_code,
          last_error_message: mail.last_error_message,
          first_scan_total: mail.first_scan_total, first_scan_processed: mail.first_scan_processed,
          binding_version: mail.binding_version,
          sync_stats: mailStats,
          remaining: mailStats?.remaining ?? null
        } : null,
        intake_health: intakeHealth,
        scheduler: schedulerStatus(),
        plugin_devices: devices.map(deviceProjection),
        notification_preferences: getPreferences(auth.ownerId),
        deletion_job: deletion,
        data_revision: dataRevision(),
        server_time: nowIso(),
        feature_decisions: featureFlags
      }
    };
  });

  // ---------- plugin pairing (extension) ----------
  route('POST', '/api/v1/plugin-pairings', (req) => {
    const result = createPairing(req.body || {});
    return jsonStatus(201, { data: result });
  }, { public: true, csrf: false });
  route('POST', '/api/v1/plugin-pairings/exchange', (req) => {
    const result = exchangePairing(req.body || {});
    return { data: result };
  }, { public: true, csrf: false });
  route('POST', '/api/v1/plugin-pairings/approve', (req) => {
    const auth = requireAuth(req);
    const code = String(req.body.code || '');
    if (!/^[A-Z2-9]{8}$/i.test(code)) throw new AppError(400, 'PAIRING_CODE_INVALID', '请输入 8 位配对码');
    return { data: approvePairing(auth.ownerId, req.body.pairing_id || null, code) };
  });
  route('POST', '/api/v1/plugin-pairings/:id/approve', (req) => {
    const auth = requireAuth(req);
    return { data: approvePairing(auth.ownerId, req.params.id, req.body.code) };
  });

  route('GET', '/api/v1/plugin-jd/config', (req) => {
    authenticateDevice(req);
    return {data:{enabled:jdEnabled()}};
  }, {public:true});
  route('POST', '/api/v1/plugin-jd/extract', async (req) => {
    const device = authenticateDevice(req);
    return {data:await extractJd(device.owner_id, req.body || {}, {visionDevice:device.id})};
  }, {public:true,csrf:false});
  route('POST', '/api/v1/plugin-jd/company-vision', async (req) => {
    const device = authenticateDevice(req);
    return {data:await recognizeJdCompany(device.owner_id, device.id, req.body || {})};
  }, {public:true,csrf:false});
  route('POST', '/api/v1/applications/:id/organize-jd', async (req) => {
    const auth = requireAuth(req);
    const app = getApplication(auth.ownerId,req.params.id);
    if (!app) throw new AppError(404,'NOT_FOUND','记录不存在');
    if (app.version !== req.body.expected_version) throw new AppError(409,'VERSION_CONFLICT','记录已更新，请刷新');
    if (one("SELECT field FROM application_field_sources WHERE owner_id = ? AND application_id = ? AND field IN ('jd_text','jd_summary') AND source_method = 'manual'",[auth.ownerId,app.id])) throw new AppError(409,'JD_MANUAL_PROTECTED','正文有人工修改，已保留原文');
    // Existing records only reorganize their saved source, never fetch arbitrary URLs.
    const result = await extractJd(auth.ownerId,{url:app.job_url,text:[app.job_title,app.company_name,app.location,app.jd_text || app.jd_summary || ''].filter(Boolean).join('\n')});
    if (!result.job) throw new AppError(422,'JD_NOT_FOUND','原文不足以识别岗位，请在原网站重新采集');
    transaction(()=>{
      const latest = getApplication(auth.ownerId,app.id);
      if (!latest || latest.version !== app.version) throw new AppError(409,'VERSION_CONFLICT','整理期间记录已更新，请刷新');
      const protectedJd = one("SELECT field FROM application_field_sources WHERE owner_id = ? AND application_id = ? AND field IN ('jd_text','jd_summary') AND source_method = 'manual'",[auth.ownerId,app.id]);
      if (protectedJd) throw new AppError(409,'JD_MANUAL_PROTECTED','正文有人工修改，请保留原文或在原网站重新核对');
      markApplicationChanged(auth.ownerId,app.id,null,'plugin',{jd_text:result.job.jd_text,jd_summary:result.job.jd_summary,jd_status:'complete'},
        {reason:'岗位内容整理',fieldConfidence:{jd_text:'high',jd_summary:'high'}});
    });
    return {data:{usage:result.usage,estimated_cost:result.estimated_cost,cached:result.cached}};
  });

  // ---------- device API ----------
  route('POST', '/api/v1/events/batch', (req) => {
    const device = authenticateDevice(req);
    const result = ingestBatch(device, req.body || {}, req);
    return { ...result, request_id: req.requestId };
  }, { public: true, csrf: false });
  route('GET', '/api/v1/plugin-devices/self', (req) => {
    return { data: deviceSelf(req) };
  }, { public: true });
  route('POST', '/api/v1/plugin-devices/heartbeat', (req) => {
    return { data: heartbeat(req) };
  }, { public: true, csrf: false });
  route('POST', '/api/v1/plugin-devices/cleanup-ack', (req) => {
    return { data: cleanupAck(req, req.body || {}) };
  }, { public: true, csrf: false });
  route('GET', '/api/v1/plugin-devices', (req) => {
    const auth = requireAuth(req);
    const devices = all('SELECT * FROM plugin_devices WHERE owner_id = ? ORDER BY created_at DESC', [auth.ownerId]);
    return { data: devices.map(deviceProjection) };
  });
  route('POST', '/api/v1/plugin-devices/:id/revoke', (req) => {
    const auth = requireAuth(req);
    return { data: revokeDevice(auth.ownerId, req.params.id) };
  });

  // ---------- ledger ----------
  route('GET', '/api/v1/ledger-updates', (req) => {
    const auth = requireAuth(req);
    const since = req.query.get('since');
    if (since && !Number.isFinite(Date.parse(since))) throw new AppError(400, 'VALIDATION_ERROR', '更新时间格式不正确');
    return { data: { data_revision: dataRevision(), mail_updates: all(`SELECT DISTINCT application_id FROM application_history
      WHERE owner_id = ? AND source_method = 'mail' AND changed_at > ? AND from_status <> to_status`, [auth.ownerId, since || nowIso()]).map(x => x.application_id) } };
  });
  route('POST', '/api/v1/applications/:id/undo-mail', (req) => {
    const auth = requireAuth(req);
    return withIdempotency({ ownerId: auth.ownerId, scope: `mail.undo:${req.params.id}`, req,
      handler: () => ({ data: undoAutomaticMail({ ownerId: auth.ownerId, applicationId: req.params.id, historyId: req.body.history_id, expectedVersion: req.body.expected_version }) }) });
  });
  route('GET', '/api/v1/ledger', (req) => {
    const auth = requireAuth(req);
    return ledgerResponse(auth.ownerId, Object.fromEntries(req.query.entries()));
  });
  route('GET', '/api/v1/applications/:id', (req) => {
    const auth = requireAuth(req);
    return applicationDetail(auth.ownerId, req.params.id);
  });
  route('POST', '/api/v1/applications/manual', (req) => {
    const auth = requireAuth(req);
    return withIdempotency({
      ownerId: auth.ownerId, scope: 'application.manual', req,
      handler: () => {
        const app = manualCreate({ ownerId: auth.ownerId, body: req.body || {}, idempotencyKey: req.headers['idempotency-key'] });
        return jsonStatus(201, { data: applicationDetail(auth.ownerId, app.id).data });
      }
    });
  });
  route('POST', '/api/v1/applications/:id/status', (req) => {
    const auth = requireAuth(req);
    return withIdempotency({
      ownerId: auth.ownerId, scope: `application.status:${req.params.id}`, req,
      handler: () => {
        const result = setApplicationStatusManually({
          ownerId: auth.ownerId,
          applicationId: req.params.id,
          expectedVersion: req.body.expected_version,
          status: req.body.status,
          appliedAt: req.body.applied_at,
          appliedAtPrecision: req.body.applied_at_precision,
          reason: req.body.reason || '用户手动修改状态',
          actor: 'user'
        });
        return { data: { ...applicationDetail(auth.ownerId, req.params.id).data, changed: result.changed } };
      }
    });
  });
  route('POST', '/api/v1/applications/:id/corrections', (req) => {
    const auth = requireAuth(req);
    return withIdempotency({
      ownerId: auth.ownerId, scope: `application.correction:${req.params.id}`, req,
      handler: () => {
        const result = correctApplication({
          ownerId: auth.ownerId,
          applicationId: req.params.id,
          expectedVersion: req.body.expected_version,
          changes: req.body.changes || {},
          reason: req.body.reason
        });
        return { data: { ...applicationDetail(auth.ownerId, req.params.id).data, changed: result.changed } };
      }
    });
  });
  route('POST', '/api/v1/applications/:id/reviewed', (req) => {
    const auth = requireAuth(req);
    return withIdempotency({
      ownerId: auth.ownerId, scope: `application.reviewed:${req.params.id}`, req,
      handler: () => {
        const result = markApplicationReviewed({
          ownerId: auth.ownerId,
          applicationId: req.params.id,
          expectedVersion: req.body.expected_version,
          context: req.body.context || 'ledger',
          confirmationToken: req.body.confirmation_token || null
        });
        return {
          data: {
            application: applicationDetail(auth.ownerId, req.params.id).data,
            reviewed_at: result.reviewed_at,
            changed: result.changed,
            completed: result.completed
          }
        };
      }
    });
  });
  route('POST', '/api/v1/applications/:id/archive', (req) => {
    const auth = requireAuth(req);
    return withIdempotency({
      ownerId: auth.ownerId, scope: `application.archive:${req.params.id}`, req,
      handler: () => {
        const result = archiveApplication({
          ownerId: auth.ownerId,
          applicationId: req.params.id,
          expectedVersion: req.body.expected_version,
          archive: req.body.archive !== false,
          reason: req.body.reason
        });
        return { data: { ...applicationDetail(auth.ownerId, req.params.id).data, changed: result.changed } };
      }
    });
  });

  // ---------- reviews ----------
  route('GET', '/api/v1/application-search', (req) => {
    const auth = requireAuth(req);
    const term = String(req.query.get('q') || '').trim().slice(0, 100).toLowerCase();
    const rows = all('SELECT id, company_name, job_title, status, applied_at, version FROM applications WHERE owner_id = ? AND archived_at IS NULL ORDER BY updated_at DESC', [auth.ownerId]);
    return { data: rows.filter(a => `${a.company_name} ${a.job_title}`.toLowerCase().includes(term)).slice(0, 50) };
  });
  route('GET', '/api/v1/review-items', (req) => {
    const auth = requireAuth(req);
    return reviewList(auth.ownerId, Object.fromEntries(req.query.entries()));
  });
  route('POST', '/api/v1/review-items/:id/undo', (req) => {
    const auth = requireAuth(req);
    return withIdempotency({ ownerId: auth.ownerId, scope: `review.undo:${req.params.id}`, req,
      handler: () => ({ data: undoReview({ ownerId: auth.ownerId, reviewId: req.params.id, expectedVersion: req.body.expected_version }) }) });
  });
  route('GET', '/api/v1/review-items/:id', (req) => {
    const auth = requireAuth(req);
    return reviewDetail(auth.ownerId, req.params.id);
  });
  route('POST', '/api/v1/review-items/:id/intake', async (req) => {
    const auth = requireAuth(req);
    return withIdempotency({
      ownerId: auth.ownerId, scope: `review.intake:${req.params.id}`, req,
      handler: async () => {
        const result = await confirmReviewIntake({
          ownerId: auth.ownerId, reviewId: req.params.id,
          expectedVersion: req.body.expected_version,
          idempotencyKey: req.headers['idempotency-key']
        });
        return {
          data: {
            ...result,
            trace: result.trace ? { ...result.trace, request_id: req.requestId } : result.trace,
            application: result.application?.id
              ? applicationDetail(auth.ownerId, result.application.id).data
              : null
          }
        };
      }
    });
  });
  route('POST', '/api/v1/review-items/:id/assign', (req) => {
    const auth = requireAuth(req);
    return withIdempotency({
      ownerId: auth.ownerId, scope: `review.assign:${req.params.id}`, req,
      handler: () => {
        const result = assignReview({
          ownerId: auth.ownerId,
          reviewId: req.params.id,
          expectedVersion: req.body.expected_version,
          status: req.body.status,
          appliedAt: req.body.applied_at,
          appliedAtPrecision: req.body.applied_at_precision,
          applicationId: req.body.application_id || null,
          expectedApplicationVersion: req.body.expected_application_version,
          changes: req.body.changes || {},
          reason: req.body.reason,
          actor: 'user',
          idempotencyKey: req.headers['idempotency-key']
        });
        return {
          data: {
            review: { ...result.review, resolution: safeJsonParse(result.review.resolution_json, null) },
            created: !!result.created,
            already_resolved: !!result.already_resolved,
            application: result.application ? applicationDetail(auth.ownerId, result.application.id).data : null
          }
        };
      }
    });
  });
  route('POST', '/api/v1/review-items/:id/resolve', (req) => {
    const auth = requireAuth(req);
    return withIdempotency({
      ownerId: auth.ownerId, scope: `review.resolve:${req.params.id}`, req,
      handler: () => {
        const result = resolveReview({
          ownerId: auth.ownerId,
          reviewId: req.params.id,
          expectedVersion: req.body.expected_version,
          action: req.body.action,
          applicationId: req.body.application_id,
          expectedApplicationVersion: req.body.expected_application_version,
          changes: req.body.changes || {},
          reason: req.body.reason,
          idempotencyKey: req.headers['idempotency-key']
        });
        return {
          data: {
            review: result.review,
            already_resolved: !!result.already_resolved,
            application: result.application ? applicationDetail(auth.ownerId, result.application.id).data : null
          }
        };
      }
    });
  });

  // ---------- resume / AI career analysis ----------
  // ---------- v1.1.1 user profile ----------
  route('GET', '/api/v1/profile', (req) => {
    const auth = requireAuth(req);
    return { data: getProfile(auth.ownerId) };
  });
  route('PUT', '/api/v1/profile', (req) => {
    const auth = requireAuth(req);
    return withIdempotency({
      ownerId: auth.ownerId,
      scope: 'profile.save',
      req,
      handler: () => ({ data: { profile: saveProfile(auth.ownerId, req.body || {}, { status: req.body?.status === 'draft' ? 'draft' : 'confirmed' }) } })
    });
  });

  route('GET', '/api/v1/ai/status', (req) => {
    const auth = requireAuth(req);
    return { data: aiStatus(auth.ownerId) };
  });
  route('GET', '/api/v1/resumes', (req) => {
    const auth = requireAuth(req);
    const result = listResumes(auth.ownerId, {
      limit: req.query.get('limit'),
      cursor: req.query.get('cursor')
    });
    return { data: result.items, page: result.page };
  });
  route('GET', '/api/v1/resumes/current', (req) => {
    const auth = requireAuth(req);
    return { data: currentResume(auth.ownerId) };
  });
  route('GET', '/api/v1/resumes/:id', (req) => {
    const auth = requireAuth(req);
    return { data: getResume(auth.ownerId, req.params.id, { includeText: true }) };
  });
  route('POST', '/api/v1/resumes', async (req) => {
    const auth = requireAuth(req);
    const raw = String(req.body.data_base64 || '');
    if (!raw) throw new AppError(400, 'VALIDATION_ERROR', '缺少简历文件数据');
    if (raw.length > 7_200_000) throw new AppError(413, 'RESUME_TOO_LARGE', '简历文件不能超过 5 MB');
    const buffer = Buffer.from(raw, 'base64');
    if (!buffer.length) throw new AppError(400, 'VALIDATION_ERROR', '简历文件为空或 base64 无效');
    return jsonStatus(201, { data: await createResumeFromBuffer({
      ownerId: auth.ownerId, filename: req.body.filename, mime: req.body.mime, buffer
    }) });
  });
  route('POST', '/api/v1/resumes/text', async (req) => {
    const auth = requireAuth(req);
    return jsonStatus(201, { data: await createResumeFromText({ ownerId: auth.ownerId, text: req.body.text, filename: req.body.filename }) });
  });
  route('POST', '/api/v1/resumes/:id/analyze', async (req) => {
    const auth = requireAuth(req);
    return { data: await analyzeResume(auth.ownerId, req.params.id) };
  });
  route('PUT', '/api/v1/resumes/:id/text', (req) => {
    const auth = requireAuth(req);
    return { data: correctResumeText(auth.ownerId, req.params.id, req.body.text) };
  });
  route('PATCH', '/api/v1/resumes/:id', (req) => {
    const auth = requireAuth(req);
    return { data: renameResume(auth.ownerId, req.params.id, req.body?.filename) };
  });
  route('GET', '/api/v1/career-ai/fact-bank', (req) => {
    const auth = requireAuth(req);
    return {
      data: listFactBank(auth.ownerId, {
        limit: req.query.get('limit'),
        category: req.query.get('category') || null
      })
    };
  });
  route('POST', '/api/v1/career-ai/fact-bank', (req) => {
    const auth = requireAuth(req);
    return jsonStatus(201, { data: createFactBankItem(auth.ownerId, req.body || {}) });
  });
  route('PATCH', '/api/v1/career-ai/fact-bank/:id', (req) => {
    const auth = requireAuth(req);
    return { data: updateFactBankItem(auth.ownerId, req.params.id, req.body || {}) };
  });
  route('DELETE', '/api/v1/career-ai/fact-bank/:id', (req) => {
    const auth = requireAuth(req);
    return { data: deleteFactBankItem(auth.ownerId, req.params.id) };
  });
  route('POST', '/api/v1/resumes/rewrite/flash-questions', async (req) => {
    const auth = requireAuth(req);
    const body = req.body || {};
    return {
      data: await generateFlashQuestions({
        ownerId: auth.ownerId,
        resumeId: body.resume_id,
        applicationId: body.application_id,
        requirements: body.requirements || ''
      })
    };
  });
  route('GET', '/api/v1/resumes/rewrite/drafts', (req) => {
    const auth = requireAuth(req);
    const result = listRewriteDrafts(auth.ownerId, {
      limit: req.query.get('limit'),
      cursor: req.query.get('cursor'),
      status: req.query.get('status') || 'all'
    });
    return { data: result.items, page: result.page };
  });
  route('POST', '/api/v1/resumes/rewrite/drafts', async (req) => {
    const auth = requireAuth(req);
    const body = req.body || {};
    const draft = await generateRewriteDraft({
      ownerId: auth.ownerId,
      resumeId: body.resume_id,
      applicationId: body.application_id,
      requirements: body.requirements || '',
      intensity: body.intensity || 'deep',
      flashAnswers: body.flash_answers,
      saveAnswersToBank: body.save_answers_to_bank,
      useFactBank: body.use_fact_bank,
      includeSummary: body.include_summary
    });
    return jsonStatus(201, { data: draft });
  });
  route('GET', '/api/v1/career-ai/rewrite-drafts/active', (req) => {
    const auth = requireAuth(req);
    return { data: listActiveRewriteDrafts(auth.ownerId) };
  });
  route('GET', '/api/v1/resumes/rewrite/drafts/:id', (req) => {
    const auth = requireAuth(req);
    return { data: getRewriteDraft(auth.ownerId, req.params.id) };
  });
  route('PATCH', '/api/v1/resumes/rewrite/drafts/:id', (req) => {
    const auth = requireAuth(req);
    return { data: updateRewriteDraft(auth.ownerId, req.params.id, req.body || {}) };
  });
  route('DELETE', '/api/v1/resumes/rewrite/drafts/:id', (req) => {
    const auth = requireAuth(req);
    return { data: deleteRewriteDraft(auth.ownerId, req.params.id) };
  });
  route('POST', '/api/v1/resumes/rewrite/drafts/:id/confirm', (req) => {
    const auth = requireAuth(req);
    return withIdempotency({
      ownerId: auth.ownerId,
      scope: `resume.rewrite.confirm:${req.params.id}`,
      req,
      handler: () => ({ data: confirmRewriteDraft(auth.ownerId, req.params.id, req.body || {}) })
    });
  });
  route('GET', '/api/v1/resumes/:id/export.docx', (req, res) => {
    const auth = requireAuth(req);
    const resume = getResume(auth.ownerId, req.params.id, { includeText: true });
    let file = readResumeDocx(resume.export_docx_path);
    if (!file) {
      const written = writeResumeDocx({ ownerId: auth.ownerId, resumeId: resume.id, text: resume.text, title: resume.filename });
      run('UPDATE resumes SET export_docx_path = ? WHERE id = ? AND owner_id = ?',
        [written.relativePath, resume.id, auth.ownerId]);
      file = readResumeDocx(written.relativePath);
    }
    if (!file) throw new AppError(404, 'EXPORT_NOT_FOUND', 'Word 文件生成失败，请重试');
    const ascii = String(resume.filename || 'resume').replace(/[^A-Za-z0-9_.-]+/g, '_').replace(/\.docx$/i, '') || 'resume';
    res.writeHead(200, {
      'Content-Type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'Content-Disposition': `attachment; filename="${ascii}.docx"; filename*=UTF-8''${encodeURIComponent(`${resume.filename || '简历'}.docx`)}`,
      'Content-Length': String(file.buffer.length),
      'Cache-Control': 'no-store'
    });
    res.end(file.buffer);
    return null;
  });
  route('POST', '/api/v1/resumes/:id/current', (req) => {
    const auth = requireAuth(req);
    return { data: setCurrentResume(auth.ownerId, req.params.id) };
  });
  route('POST', '/api/v1/ai/compare', () => {
    throw new AppError(410, 'AI_COMPARE_RETIRED', '多岗位对比已下线；请使用单岗位匹配或「看过没投」岗位推荐。');
  });
  route('POST', '/api/v1/ai/match', async (req) => {
    const auth = requireAuth(req);
    return { data: await matchApplication({
      ownerId: auth.ownerId,
      applicationId: req.body.application_id,
      parentReportId: req.body.parent_report_id || null
    }) };
  });
  route('GET', '/api/v1/ai/match-reports', (req) => {
    const auth = requireAuth(req);
    const result = listMatchReports(auth.ownerId, req.query.get('application_id') || null, {
      limit: req.query.get('limit'), cursor: req.query.get('cursor')
    });
    return { data: result.items, page: result.page };
  });
  route('GET', '/api/v1/ai/reports/:id/corrections', (req) => {
    const auth = requireAuth(req);
    return { data: listMatchCorrections(auth.ownerId, req.params.id) };
  });
  route('POST', '/api/v1/ai/reports/:id/corrections', (req) => {
    const auth = requireAuth(req);
    return withIdempotency({
      ownerId: auth.ownerId,
      scope: `ai.match.correction:${req.params.id}`,
      req,
      handler: () => {
        const result = addMatchCorrection({
          ownerId: auth.ownerId,
          reportId: req.params.id,
          dimension: req.body.dimension,
          originalJudgment: req.body.original_judgment,
          userText: req.body.user_text,
          proposedField: req.body.proposed_field,
          scope: req.body.scope
        });
        return jsonStatus(201, { data: result });
      }
    });
  });
  route('POST', '/api/v1/ai/reports/:id/interview-questions', async (req) => {
    const auth = requireAuth(req);
    return { data: await interviewQuestionsForReport(auth.ownerId, req.params.id) };
  });
  route('POST', '/api/v1/ai/recommend', async (req) => {
    const auth = requireAuth(req);
    const { report, result } = await recommendForOwner(auth.ownerId, { resumeId: req.body?.resume_id || null });
    return { data: { report, result } };
  });
  route('GET', '/api/v1/ai/reports/:id', (req) => {
    const auth = requireAuth(req);
    return { data: getReport(auth.ownerId, req.params.id) };
  });

  // ---------- v1.1.0 agent assistant ----------
  route('GET', '/api/v1/agent/context', (req) => {
    const auth = requireAuth(req);
    return { data: getAgentContext(auth.ownerId, req.query.get('session_id') || null) };
  });
  route('GET', '/api/v1/agent/sessions', (req) => {
    const auth = requireAuth(req);
    return { data: getAgentSessions(auth.ownerId) };
  });
  route('POST', '/api/v1/agent/sessions', (req) => {
    const auth = requireAuth(req);
    return jsonStatus(201, { data: createAgentSession(auth.ownerId, req.body || {}) });
  });
  route('PATCH', '/api/v1/agent/sessions/:id/context', (req) => {
    const auth = requireAuth(req);
    return { data: updateAgentContext(auth.ownerId, req.params.id, req.body || {}) };
  });
  route('DELETE', '/api/v1/agent/sessions/:id', (req) => {
    const auth = requireAuth(req);
    return { data: deleteAgentSession(auth.ownerId, req.params.id) };
  });
  route('GET', '/api/v1/agent/sessions/:id/messages', (req) => {
    const auth = requireAuth(req);
    return { data: getAgentMessages(auth.ownerId, req.params.id) };
  });
  route('POST', '/api/v1/agent/sessions/:id/chat', async (req, res) => {
    const auth = requireAuth(req);
    await streamAgentChat({ ownerId: auth.ownerId, sessionId: req.params.id, body: req.body || {}, res, req });
    return null;
  });
  route('POST', '/api/v1/agent/actions/:id/confirm', (req) => {
    const auth = requireAuth(req);
    return withIdempotency({
      ownerId: auth.ownerId,
      scope: `agent.action.confirm:${req.params.id}`,
      req,
      handler: () => ({ data: confirmAgentAction(auth.ownerId, req.params.id, req.body || {}) })
    });
  });
  route('POST', '/api/v1/agent/actions/:id/cancel', (req) => {
    const auth = requireAuth(req);
    return withIdempotency({
      ownerId: auth.ownerId,
      scope: `agent.action.cancel:${req.params.id}`,
      req,
      handler: () => ({ data: cancelAgentAction(auth.ownerId, req.params.id) })
    });
  });

  // ---------- mail ----------
  route('POST', '/api/v1/mail-connections', (req) => {
    const auth = requireAuth(req);
    return jsonStatus(202, { data: createMailConnection(auth.ownerId, req.body || {}) });
  });
  route('GET', '/api/v1/mail-connections', (req) => {
    const auth = requireAuth(req);
    return { data: listMailConnections(auth.ownerId) };
  });
  route('GET', '/api/v1/mail-connections/:id', (req) => {
    const auth = requireAuth(req);
    return { data: getMailConnection(auth.ownerId, req.params.id) };
  });
  route('POST', '/api/v1/mail-connections/:id/disconnect', (req) => {
    const auth = requireAuth(req);
    return { data: disconnectMailConnection(auth.ownerId, req.params.id) };
  });
  route('POST', '/api/v1/mail-connections/:id/reauthorize', (req) => {
    const auth = requireAuth(req);
    return jsonStatus(202, { data: reauthorizeMailConnection(auth.ownerId, req.params.id, req.body || {}) });
  });
  route('POST', '/api/v1/mail-connections/:id/mode', (req) => {
    const auth = requireAuth(req);
    const result = updateMailConnectionMode(auth.ownerId, req.params.id, req.body || {});
    return result.__status ? jsonStatus(result.__status, { data: result }) : { data: result };
  });
  route('POST', '/api/v1/mail-connections/:id/sync', (req) => {
    const auth = requireAuth(req);
    return jsonStatus(202, { data: triggerMailSync(auth.ownerId, req.params.id) });
  });

  // ---------- notifications ----------
  route('GET', '/api/v1/notification-preferences', (req) => {
    const auth = requireAuth(req);
    return { data: getPreferences(auth.ownerId), decision: 'D06 frozen 2026-10-22: daily digest, B-class 7-day per-record throttle' };
  });
  route('PUT', '/api/v1/notification-preferences', (req) => {
    const auth = requireAuth(req);
    const current = getPreferences(auth.ownerId);
    if (req.body.expected_version != null && Number(req.body.expected_version) !== current.version) {
      throw new AppError(409, 'VERSION_CONFLICT', '提醒设置已更新，请刷新后重试', { details: { current_version: current.version } });
    }
    const mode = req.body.mode ?? current.mode;
    const frequency = req.body.review_frequency ?? current.review_frequency;
    const threshold = req.body.review_threshold_days ?? current.review_threshold_days;
    const stageDays = req.body.stage_followup_days ?? current.stage_followup_days;
    if (![0, 7, 14].includes(Number(stageDays))) throw new AppError(400, 'VALIDATION_ERROR', '阶段回看只能选择 7 天、14 天或关闭');
    if (!['all', 'changes_only', 'review_only', 'off'].includes(mode)) throw new AppError(400, 'VALIDATION_ERROR', 'mode 无效');
    if (!['weekly_monday', 'daily'].includes(frequency)) throw new AppError(400, 'VALIDATION_ERROR', 'review_frequency 无效');
    if (!Number.isInteger(Number(threshold)) || Number(threshold) < 7 || Number(threshold) > 30) {
      throw new AppError(400, 'VALIDATION_ERROR', 'review_threshold_days 只能是 7–30');
    }
    run(`UPDATE notification_preferences SET mode = ?, review_frequency = ?, review_threshold_days = ?, stage_followup_days = ?,
         version = version + 1, updated_at = ? WHERE owner_id = ?`,
    [mode, frequency, Number(threshold), Number(stageDays), nowIso(), auth.ownerId]);
    return { data: getPreferences(auth.ownerId), decision: 'D06 frozen 2026-10-22: daily digest, B-class 7-day per-record throttle' };
  });
  route('GET', '/api/v1/notification-preferences/preview', (req) => {
    const auth = requireAuth(req);
    requireAdmin(auth);
    return { data: batchPreview(auth.ownerId), decision: 'D06/D08 frozen 2026-10-22; preview does not send or mark anything' };
  });

  // ---------- reminder links ----------
  route('GET', '/api/v1/reminder-links/:token', (req) => {
    const auth = optionalAuth(req);
    if (!auth) {
      return { data: { login_required: true, message: '请先用邮箱验证码登录；打开本页不会标记任何状态' } };
    }
    return { data: reminderLinkRead(auth.ownerId, req.params.token) };
  }, { public: true });
  route('POST', '/api/v1/reminder-links/:token/confirmations', (req) => {
    const auth = requireAuth(req);
    if (String(req.headers['x-tounar-action'] || '') !== 'explicit-confirm') {
      throw new AppError(400, 'VALIDATION_ERROR', '只有用户明确点击确认后才能准备动作凭据');
    }
    return withIdempotency({
      ownerId: auth.ownerId, scope: `reminder.confirmation:${req.params.token}`, req,
      handler: () => {
        const result = prepareReminderConfirmation({
          ownerId: auth.ownerId,
          token: req.params.token,
          expectedVersion: req.body.expected_version,
          idempotencyKey: req.headers['idempotency-key']
        });
        return { data: result };
      }
    });
  });

  // ---------- deletion ----------
  route('POST', '/api/v1/data-deletions', (req) => {
    const auth = requireRecentAuth(req);
    return withIdempotency({
      ownerId: auth.ownerId, scope: 'data.deletion', req,
      handler: () => {
        const result = requestDeletion(auth.ownerId, { ...(req.body || {}), current_session_id: auth.session.id });
        return jsonStatus(result.__status || 202, { data: stripInternal(result) });
      }
    });
  });
  route('GET', '/api/v1/data-deletions', (req) => {
    const auth = requireAuth(req, { allowDeletionBlocked: true });
    return { data: latestDeletionJob(auth.ownerId) };
  });
  route('GET', '/api/v1/data-deletions/:id', (req) => {
    const auth = requireAuth(req, { allowDeletionBlocked: true });
    return { data: getDeletionJob(auth.ownerId, req.params.id) };
  });

  // ---------- internal scheduler ----------
  route('POST', '/api/v1/internal/tick', async (req) => {
    requireInternalToken(req);
    const result = await runTick({
      force: !!req.body.force,
      mail: !!req.body.mail,
      reminders: !!req.body.reminders
    });
    return { data: { scheduler: schedulerStatus(), result } };
  }, { public: true, csrf: false });
  route('GET', '/api/v1/internal/status', (req) => {
    requireInternalToken(req);
    return { data: schedulerStatus() };
  }, { public: true });

  // ---------- decisions / gates ----------
  route('GET', '/api/v1/meta/decisions', (req) => {
    requireAuth(req);
    return {
      data: {
        decisions: featureFlags,
        gates: {
          G01: { status: 'blocked_external', note: '未接入 WorkBuddy OTP/会话/DB/RLS；当前为本地 OTP + SQLite 替代实现' },
          G02: { status: 'blocked_external', note: '无真实 QQ IMAP 授权码与真实 SMTP 凭据；协议代码已实现但供应商验收未完成' },
          G03: { status: 'partially_verified_local', note: '本地配对/撤销/清理回执协议已实现并测试；未在真实 WorkBuddy 环境验证' },
          G04: { status: 'blocked_external', note: '无 ≥8 家校招站点真实登录态、TOS 与脱敏样例；适配器框架与通用页面解析已实现，逐站验收待补' },
          cron: { status: 'blocked_external', note: '生产外部 cron/任务身份未配置；本地 scheduler 可运行' },
          smtp: { status: config.mailMode === 'smtp' ? 'configured' : 'development_outbox', note: '开发 outbox 不代表真实送达' }
        }
      }
    };
  });
}

function requireInternalToken(req) {
  const viaQuery = String(req.query?.get?.('tick_token') || '');
  const viaBody = String(req.body?.tick_token || '');
  // 托管平台网关实测（2026-10-24 探针）：剥离 X-Internal-Token，并给每个请求注入自己的
  // Authorization（长约 379 的 JWT）。因此 query/body 通道优先，头通道只作本地兜底。
  const header = String(req.headers['x-internal-token'] || '');
  const bearer = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const supplied = viaBody || viaQuery || header || bearer;
  const expected = config.internalTickToken;
  if (!supplied || !safeEqualHex(sha256(supplied), sha256(expected))) {
    throw new AppError(401, 'UNAUTHENTICATED', '内部调度令牌无效 [tickauth-v3]');
  }
}
