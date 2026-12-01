import { after, before, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '../..');
const DATA = path.join(ROOT, '.tmp', 'tests', 'mail-instant-sync');
let fake;
let fakePort;
let db;
let util;
let connections;
let sync;

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

before(async () => {
  fs.rmSync(DATA, { recursive: true, force: true });
  fs.mkdirSync(DATA, { recursive: true });
  const requests = [];
  fake = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    let body = {};
    try { body = JSON.parse(raw || '{}'); } catch { /* keep empty */ }
    requests.push({ url: req.url, body });
    req.requests = requests;
    if (requests.length === 1) {
      // 模拟不认识 reasoning 字段的 OpenAI-compatible 网关。
      res.statusCode = 400;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ error: { message: 'unknown field reasoning' } }));
      return;
    }
    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ model: 'fake-openrouter', choices: [{ message: { content: '{"ok":true}' } }] }));
  });
  fake.__requests = requests;
  fakePort = await listen(fake);
  process.env.DATA_DIR = DATA;
  process.env.DB_PATH = path.join(DATA, 'tounar.sqlite');
  process.env.ENABLE_SCHEDULER = '0';
  process.env.ENABLE_MAIL_SCHEDULER = '0';
  process.env.ENABLE_REMINDER_SCHEDULER = '0';
  process.env.IMAP_PORT = '1';
  process.env.IMAP_CONNECT_TIMEOUT_MS = '300';
  process.env.AI_API_URL = `http://127.0.0.1:${fakePort}/openrouter/v1`;
  process.env.AI_API_KEY = 'test-openrouter-key';
  process.env.AI_MODEL = 'deepseek/deepseek-v4.1-flash';
  process.env.AI_LLM_TIMEOUT_MS = '5000';
  db = await import('../src/db.js');
  util = await import('../src/util.js');
  connections = await import('../src/modules/data-capture/mail/connections.js');
  sync = await import('../src/modules/data-capture/mail/sync.js');
  db.getDb();
  db.run(`INSERT INTO users (id,email_normalized,email_display,allowlisted,created_at) VALUES (?,?,?,?,?)`,
    ['usr_mail_instant', 'mail-instant@test.local', 'mail-instant@test.local', 1, util.nowIso()]);
});

after(async () => {
  db?.closeDb();
  await new Promise((resolve) => fake?.close(resolve));
  fs.rmSync(DATA, { recursive: true, force: true });
});

function insertConnection(id, { status = 'connected', leaseUntil = null, stats = null } = {}) {
  const at = util.nowIso();
  db.run(`INSERT INTO mail_connections
    (id, owner_id, email, mode, scan_since, status, consent_version, binding_version,
     sync_lease_until, sync_lease_owner, last_sync_stats_json, created_at, updated_at)
    VALUES (?, ?, 'mail-instant@163.com', 'recruitment_body', ?, ?, 'MAIL_RECRUITMENT_READ_V2', 1, ?, ?, ?, ?, ?)`,
  [id, 'usr_mail_instant', at, status, leaseUntil, leaseUntil ? 'lease_test' : null,
    stats ? JSON.stringify(stats) : null, at, at]);
}

it('triggerMailSync 在返回 202 前原子置 syncing 并返回 sync_run_id（零竞态）', () => {
  insertConnection('mailconn_instant');
  const result = connections.triggerMailSync('usr_mail_instant', 'mailconn_instant');
  // 同步断言：不给 setImmediate/IMAP 任何插队机会。
  const row = db.one('SELECT status, last_sync_stats_json FROM mail_connections WHERE id = ?', ['mailconn_instant']);
  const stats = JSON.parse(row.last_sync_stats_json);
  assert.equal(result.__status, 202);
  assert.equal(result.accepted, true);
  assert.equal(result.queued, false);
  assert.match(result.sync_run_id, /^msync/);
  assert.equal(result.status, 'syncing');
  assert.equal(row.status, 'syncing');
  assert.equal(stats.sync_run_id, result.sync_run_id);
  assert.equal(stats.phase, 'connecting');
  assert.equal(stats.queued_resync, false);
  assert.equal(stats.started_at, stats.started_at && new Date(stats.started_at).toISOString());
  db.run("UPDATE mail_connections SET status='disconnected' WHERE id = ?", ['mailconn_instant']);
});

it('忙时再次触发返回 queued 并登记 pendingResync，完成后可消费', () => {
  const future = new Date(Date.now() + 5 * 60000).toISOString();
  insertConnection('mailconn_busy', {
    status: 'syncing', leaseUntil: future,
    stats: { sync_run_id: 'msync_existing', phase: 'scanning', scanned: 3, total: 10 }
  });
  const result = connections.triggerMailSync('usr_mail_instant', 'mailconn_busy');
  assert.equal(result.__status, 202);
  assert.equal(result.accepted, true);
  assert.equal(result.queued, true);
  assert.equal(result.sync_run_id, 'msync_existing');
  assert.equal(result.status, 'syncing');
  assert.match(result.note, /自动补扫/);
  assert.equal(sync.hasPendingResync('mailconn_busy'), true);
  const row = db.one('SELECT last_sync_stats_json FROM mail_connections WHERE id = ?', ['mailconn_busy']);
  const stats = JSON.parse(row.last_sync_stats_json);
  assert.equal(stats.queued_resync, true);
  assert.equal(stats.sync_run_id, 'msync_existing');
  assert.equal(sync.consumePendingResync('mailconn_busy'), true);
  assert.equal(sync.hasPendingResync('mailconn_busy'), false);
  assert.equal(sync.consumePendingResync('mailconn_busy'), false);
  db.run("UPDATE mail_connections SET status='disconnected' WHERE id = ?", ['mailconn_busy']);
});

it('chatJsonCompletion 对 OpenRouter 附 reasoning=false，遇 400 自动去掉后重试一次', async () => {
  const llm = await import('../src/modules/recruitment-intake/llm.js');
  const result = await llm.chatJsonCompletion({ system: 'system', user: 'user' });
  assert.equal(result.content, '{"ok":true}');
  const requests = fake.__requests;
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[0].body.reasoning, { enabled: false });
  assert.equal(requests[0].body.temperature, 0);
  assert.deepEqual(requests[0].body.response_format, { type: 'json_object' });
  assert.equal('reasoning' in requests[1].body, false);
  assert.equal(requests[1].body.temperature, 0);
  assert.equal(requests[1].body.messages[0].content, 'system');
});

it('runBucketedConcurrency 同桶按 UID 严格串行、不同桶并发', async () => {
  const items = [
    { bucketKey: 'co:a', uid: 3 }, { bucketKey: 'co:a', uid: 1 }, { bucketKey: 'co:a', uid: 2 },
    { bucketKey: 'co:b', uid: 4 }, { bucketKey: 'co:b', uid: 5 },
    { bucketKey: 'co:c', uid: 6 }
  ];
  const order = new Map();
  const activeByBucket = new Map();
  let active = 0;
  let maxActive = 0;
  let maxPerBucket = 0;
  const startedAt = Date.now();
  await sync.runBucketedConcurrency(items, 3, async (item) => {
    const bucketActive = (activeByBucket.get(item.bucketKey) || 0) + 1;
    activeByBucket.set(item.bucketKey, bucketActive);
    maxPerBucket = Math.max(maxPerBucket, bucketActive);
    active += 1;
    maxActive = Math.max(maxActive, active);
    if (!order.has(item.bucketKey)) order.set(item.bucketKey, []);
    order.get(item.bucketKey).push(item.uid);
    await new Promise((resolve) => setTimeout(resolve, 60));
    active -= 1;
    activeByBucket.set(item.bucketKey, bucketActive - 1);
  });
  const elapsed = Date.now() - startedAt;
  assert.deepEqual(order.get('co:a'), [1, 2, 3]);
  assert.deepEqual(order.get('co:b'), [4, 5]);
  assert.deepEqual(order.get('co:c'), [6]);
  assert.equal(maxPerBucket, 1, '同一个公司桶内必须串行');
  assert.ok(maxActive >= 2, `不同公司应并发，实际 maxActive=${maxActive}`);
  assert.ok(elapsed < 300, `3 路并发耗时应明显低于串行 6×60ms，实际 ${elapsed}ms`);
});
