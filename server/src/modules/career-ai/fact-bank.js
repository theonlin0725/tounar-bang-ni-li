import { all, one, run } from '../../db.js';
import { AppError, newId, normalizeWhitespace, nowIso, safeJsonParse } from '../../util.js';

export const FACT_BANK_CATEGORIES = ['experience', 'project', 'metric', 'skill', 'highlight'];
const CATEGORY_SET = new Set(FACT_BANK_CATEGORIES);
const SOURCE_SET = new Set(['manual', 'flash_qa']);

function normalizeCategory(value, fallback = 'project') {
  const clean = String(value || '').trim().toLowerCase();
  return CATEGORY_SET.has(clean) ? clean : fallback;
}

function normalizeTags(tags) {
  const raw = Array.isArray(tags)
    ? tags
    : (typeof tags === 'string' ? tags.split(/[,，、;；\n]/) : []);
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    const clean = normalizeWhitespace(item, 30);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= 12) break;
  }
  return out;
}

function normalizeTitle(value) {
  const clean = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (!clean || clean.length > 120) {
    throw new AppError(400, 'VALIDATION_ERROR', '素材标题需在 1–120 字之间');
  }
  return clean;
}

function normalizeContent(value) {
  const clean = String(value ?? '').replace(/\u0000/g, '').replace(/\r\n?/g, '\n').trim();
  if (clean.length < 4 || clean.length > 2000) {
    throw new AppError(400, 'VALIDATION_ERROR', '素材内容需在 4–2000 字之间');
  }
  return clean;
}

function normalizeDedupKey(value) {
  return String(value || '').replace(/[\s\p{P}]/gu, '').toLowerCase();
}

function projection(row) {
  if (!row) return null;
  return {
    id: row.id,
    category: row.category,
    title: row.title,
    content: row.content,
    related_organization: row.related_organization || null,
    source: row.source || 'manual',
    source_draft_id: row.source_draft_id || null,
    tags: safeJsonParse(row.tags_json, []),
    created_at: row.created_at,
    updated_at: row.updated_at
  };
}

export function listFactBank(ownerId, { limit = 50, category = null } = {}) {
  const size = Math.max(1, Math.min(200, Number(limit) || 50));
  const cleanCategory = category ? String(category).trim().toLowerCase() : null;
  if (cleanCategory && CATEGORY_SET.has(cleanCategory)) {
    return all(
      'SELECT * FROM user_fact_bank WHERE owner_id = ? AND category = ? ORDER BY updated_at DESC, id DESC LIMIT ?',
      [ownerId, cleanCategory, size]
    ).map(projection);
  }
  return all(
    'SELECT * FROM user_fact_bank WHERE owner_id = ? ORDER BY updated_at DESC, id DESC LIMIT ?',
    [ownerId, size]
  ).map(projection);
}

export function createFactBankItem(ownerId, {
  category = 'project',
  title,
  content,
  related_organization = null,
  source = 'manual',
  source_draft_id = null,
  tags = []
} = {}) {
  const cleanTitle = normalizeTitle(title);
  const cleanContent = normalizeContent(content);
  const cleanCategory = normalizeCategory(category, 'project');
  const cleanOrg = related_organization ? normalizeWhitespace(related_organization, 120) || null : null;
  const cleanSource = SOURCE_SET.has(String(source || '').trim()) ? String(source).trim() : 'manual';
  const cleanDraftId = source_draft_id ? normalizeWhitespace(source_draft_id, 80) || null : null;
  const cleanTags = normalizeTags(tags);
  const id = newId('fact');
  const now = nowIso();
  run(
    `INSERT INTO user_fact_bank
      (id, owner_id, category, title, content, related_organization, source, source_draft_id, tags_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [id, ownerId, cleanCategory, cleanTitle, cleanContent, cleanOrg, cleanSource, cleanDraftId, JSON.stringify(cleanTags), now, now]
  );
  return projection(one('SELECT * FROM user_fact_bank WHERE id = ? AND owner_id = ?', [id, ownerId]));
}

export function updateFactBankItem(ownerId, id, patch = {}) {
  const existing = one('SELECT * FROM user_fact_bank WHERE id = ? AND owner_id = ?', [String(id || ''), ownerId]);
  if (!existing) throw new AppError(404, 'FACT_BANK_NOT_FOUND', '项目素材不存在');
  const nextTitle = 'title' in patch ? normalizeTitle(patch.title) : existing.title;
  const nextContent = 'content' in patch ? normalizeContent(patch.content) : existing.content;
  const nextCategory = 'category' in patch ? normalizeCategory(patch.category, existing.category) : existing.category;
  const nextOrg = 'related_organization' in patch
    ? (patch.related_organization ? normalizeWhitespace(patch.related_organization, 120) || null : null)
    : existing.related_organization;
  const nextTags = 'tags' in patch ? normalizeTags(patch.tags) : safeJsonParse(existing.tags_json, []);
  const now = nowIso();
  run(
    `UPDATE user_fact_bank
     SET category = ?, title = ?, content = ?, related_organization = ?, tags_json = ?, updated_at = ?
     WHERE id = ? AND owner_id = ?`,
    [nextCategory, nextTitle, nextContent, nextOrg, JSON.stringify(nextTags), now, existing.id, ownerId]
  );
  return projection(one('SELECT * FROM user_fact_bank WHERE id = ? AND owner_id = ?', [existing.id, ownerId]));
}

export function deleteFactBankItem(ownerId, id) {
  const existing = one('SELECT id FROM user_fact_bank WHERE id = ? AND owner_id = ?', [String(id || ''), ownerId]);
  if (!existing) throw new AppError(404, 'FACT_BANK_NOT_FOUND', '项目素材不存在');
  run('DELETE FROM user_fact_bank WHERE id = ? AND owner_id = ?', [existing.id, ownerId]);
  return { deleted: true, id: existing.id };
}

export function saveFlashAnswersToFactBank(ownerId, answers = [], { sourceDraftId = null } = {}) {
  if (!Array.isArray(answers) || !answers.length) return [];
  const existingRows = all('SELECT * FROM user_fact_bank WHERE owner_id = ? ORDER BY updated_at DESC, id DESC', [ownerId]);
  const byDedup = new Map();
  for (const row of existingRows) {
    const key = normalizeDedupKey(row.content);
    if (key && !byDedup.has(key)) byDedup.set(key, projection(row));
  }
  const results = [];
  for (const entry of answers) {
    if (!entry || typeof entry !== 'object') continue;
    const rawAnswer = String(entry.answer ?? entry.content ?? '').replace(/\u0000/g, '').replace(/\r\n?/g, '\n').trim();
    if (!rawAnswer) continue;
    const rawQuestion = String(entry.question || '').replace(/\s+/g, ' ').replace(/[？?]+$/, '').trim();
    const derivedTitle = String(entry.title || rawQuestion || '闪问补充事实').replace(/\s+/g, ' ').trim().slice(0, 60) || '闪问补充事实';
    let contentText = rawAnswer;
    if (contentText.length < 4 && rawQuestion) {
      contentText = `${rawQuestion.slice(0, 40)}：${rawAnswer}`;
    }
    if (contentText.length < 4) continue;
    contentText = contentText.slice(0, 2000);
    const dedupKey = normalizeDedupKey(contentText);
    if (!dedupKey) continue;
    if (byDedup.has(dedupKey)) {
      results.push(byDedup.get(dedupKey));
      continue;
    }
    const created = createFactBankItem(ownerId, {
      category: normalizeCategory(entry.category, 'project'),
      title: derivedTitle,
      content: contentText,
      related_organization: entry.related_organization || null,
      source: 'flash_qa',
      source_draft_id: sourceDraftId,
      tags: Array.isArray(entry.tags) ? entry.tags : []
    });
    byDedup.set(dedupKey, created);
    results.push(created);
  }
  return results;
}

export function factBankContextForPrompt(ownerId, { maxItems = 25, maxChars = 6000 } = {}) {
  const items = listFactBank(ownerId, { limit: maxItems });
  const compact = [];
  let totalChars = 2;
  for (const item of items) {
    const record = {
      id: item.id,
      category: item.category,
      title: String(item.title || '').slice(0, 100),
      content: String(item.content || '').slice(0, 600),
      ...(item.related_organization ? { related_organization: item.related_organization } : {}),
      ...(item.tags?.length ? { tags: item.tags.slice(0, 6) } : {})
    };
    const serializedLen = JSON.stringify(record).length + 1;
    if (compact.length > 0 && totalChars + serializedLen > maxChars) break;
    if (compact.length === 0 && serializedLen > maxChars) {
      record.content = record.content.slice(0, Math.max(40, maxChars - 200));
    }
    compact.push(record);
    totalChars += serializedLen;
  }
  return compact;
}
