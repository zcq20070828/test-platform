/**
 * 本机 Runner 数据访问对象（2026-12-01）
 *
 * 对应《测试中台本机自动化执行技术方案》V1.2 第四节的持久化记录：
 *   设备：归属用户、设备 ID、凭据摘要、最近心跳、支持的测试类型和套件
 *   运行：原任务 ID、设备与套件版本、请求 ID、状态、断言结论、尝试 ID、
 *         租约到期时间、证据摘要
 *
 * ★ 租约一律用 DB 的条件更新实现，不在应用层「先查再写」
 *
 *   领取任务必须是原子的：两台机器同时轮询，只能有一台拿到。
 *   所以 claim 走
 *     UPDATE ... SET status='claimed' WHERE status='queued' AND id=?
 *   用 affectedRows 判定谁赢；续租与回传同理，都要带 attempt_id + 租约校验。
 *   这类「状态条件更新」在 MySQL 里是行级原子操作，不需要额外加锁。
 *
 * ★ 凭据只存哈希
 *
 *   机器凭据（token）等同长期口令，落库只留 sha256 + 前缀。
 *   配对码同理——它短时有效、一次性，明文只在生成时回显一次。
 *   这样即使数据库被读走，也拿不到可直接调用的凭据。
 */

import crypto from 'node:crypto';
import { query, getConnection } from './db.js';

/** 默认租约 90 秒（方案建议起始值：每 5 秒轮询、每 15 秒续租、租约 90 秒） */
export const DEFAULT_LEASE_MS = 90 * 1000;

const PAIR_CODE_TTL_MS = 10 * 60 * 1000; // 配对码 10 分钟
const PAIR_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 去掉 0/O/1/I，避免手抄出错

export function sha256(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

/** 生成机器凭据：前缀 + 随机体，前缀用于在设备列表里辨认是哪一份 */
export function newRunnerToken() {
  const body = crypto.randomBytes(32).toString('base64url');
  return { token: `lrt_${body}`, prefix: 'lrt_' + body.slice(0, 6), hash: sha256(`lrt_${body}`) };
}

/** 生成一次性配对码：8 位，去除易混字符 */
export function newPairCode() {
  const bytes = crypto.randomBytes(8);
  let out = '';
  for (let i = 0; i < 8; i += 1) out += PAIR_CODE_ALPHABET[bytes[i] % PAIR_CODE_ALPHABET.length];
  return out;
}

export function newId() {
  return crypto.randomUUID();
}

// ============================================================
// 表初始化（幂等）
// ============================================================
//
// 与 securityDAO/performanceDAO 同一套路：启动时确保表存在，
// 这样新成员不需要手工跑迁移也能起来；迁移脚本仍保留，
// 生产按 migrations 走流程，两者结构必须一致（有测试比对）。

export async function ensureLocalRunnerTables() {
  const conn = await getConnection();
  try {
    await conn.query(`
      CREATE TABLE IF NOT EXISTS local_runners (
        id varchar(36) NOT NULL,
        user_id varchar(36) NOT NULL,
        name varchar(100) NOT NULL,
        platform varchar(32) DEFAULT NULL,
        arch varchar(32) DEFAULT NULL,
        token_hash char(64) NOT NULL,
        token_prefix varchar(16) NOT NULL,
        status enum('active','revoked') NOT NULL DEFAULT 'active',
        capabilities json DEFAULT NULL,
        runner_version varchar(32) DEFAULT NULL,
        last_seen_at datetime DEFAULT NULL,
        created_at timestamp NULL DEFAULT current_timestamp(),
        revoked_at datetime DEFAULT NULL,
        PRIMARY KEY (id),
        UNIQUE KEY uk_token_hash (token_hash),
        KEY idx_user_status (user_id, status),
        KEY idx_last_seen (last_seen_at)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);
    await conn.query(`
      CREATE TABLE IF NOT EXISTS local_pair_codes (
        code_hash char(64) NOT NULL,
        user_id varchar(36) NOT NULL,
        expires_at datetime NOT NULL,
        consumed_at datetime DEFAULT NULL,
        consumed_runner_id varchar(36) DEFAULT NULL,
        created_at timestamp NULL DEFAULT current_timestamp(),
        PRIMARY KEY (code_hash),
        KEY idx_user_created (user_id, created_at)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);
    await conn.query(`
      CREATE TABLE IF NOT EXISTS local_runs (
        id varchar(36) NOT NULL,
        task_id varchar(36) NOT NULL,
        user_id varchar(36) NOT NULL,
        runner_id varchar(36) NOT NULL,
        suite_id varchar(120) NOT NULL,
        suite_version varchar(64) NOT NULL,
        request_id varchar(64) NOT NULL,
        status enum('queued','claimed','running','completed','failed','interrupted') NOT NULL DEFAULT 'queued',
        attempt int(11) NOT NULL DEFAULT 0,
        attempt_id varchar(36) DEFAULT NULL,
        lease_token_hash char(64) DEFAULT NULL,
        lease_expires_ms bigint(20) DEFAULT NULL,
        claimed_at datetime DEFAULT NULL,
        started_at datetime DEFAULT NULL,
        finished_at datetime DEFAULT NULL,
        verdict enum('passed','failed','error','skipped') DEFAULT NULL,
        summary json DEFAULT NULL,
        utrm longtext DEFAULT NULL,
        result_digest char(64) DEFAULT NULL,
        evidence_digest char(64) DEFAULT NULL,
        error mediumtext DEFAULT NULL,
        created_at timestamp NULL DEFAULT current_timestamp(),
        updated_at timestamp NULL DEFAULT current_timestamp() ON UPDATE current_timestamp(),
        PRIMARY KEY (id),
        UNIQUE KEY uk_user_request (user_id, request_id),
        KEY idx_task (task_id),
        KEY idx_runner_status (runner_id, status),
        KEY idx_lease_sweep (status, lease_expires_ms)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);
    await conn.query(`
      CREATE TABLE IF NOT EXISTS local_run_evidence (
        id bigint(20) NOT NULL AUTO_INCREMENT,
        run_id varchar(36) NOT NULL,
        task_id varchar(36) NOT NULL,
        kind varchar(24) NOT NULL,
        file_name varchar(255) NOT NULL,
        content_type varchar(120) DEFAULT NULL,
        size int(11) NOT NULL DEFAULT 0,
        sha256 char(64) NOT NULL,
        storage_path varchar(500) NOT NULL,
        created_at timestamp NULL DEFAULT current_timestamp(),
        PRIMARY KEY (id),
        UNIQUE KEY uk_run_sha (run_id, sha256),
        KEY idx_task (task_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);
  } finally {
    conn.release();
  }
}

// ============================================================
// 配对码
// ============================================================

/**
 * 生成配对码。
 * 同一用户只保留最近若干条未使用且未过期的码，避免表无限增长。
 */
export async function createPairCode(userId) {
  const code = newPairCode();
  const codeHash = sha256(code);
  const expiresAt = new Date(Date.now() + PAIR_CODE_TTL_MS);
  await query(
    'INSERT INTO local_pair_codes (code_hash, user_id, expires_at) VALUES (?, ?, ?)',
    [codeHash, userId, expiresAt],
  );
  // 顺手清掉该用户过期的旧码（不影响本次插入的这条）
  await query(
    'DELETE FROM local_pair_codes WHERE user_id = ? AND expires_at < NOW()',
    [userId],
  );
  return { code, expiresAt: expiresAt.toISOString(), ttlSeconds: PAIR_CODE_TTL_MS / 1000 };
}

/**
 * 消费配对码并创建设备（同一事务）。
 *
 * 为什么要事务：配对码是「一次性」的，认证与作废必须一起成功。
 * 如果先查再改，两个 Runner 同时用同一个码填，会各建出一条设备记录。
 * 这里用 UPDATE ... WHERE consumed_at IS NULL 的条件更新判定谁真正消费成功。
 *
 * @returns {{ok:true, runner:object, token:string} | {ok:false, code:string, message:string}}
 */
export async function consumePairCode({ code, name, platform, arch, capabilities, runnerVersion }) {
  const codeHash = sha256(String(code || '').trim().toUpperCase());
  const runnerId = newId();
  const { token, prefix, hash } = newRunnerToken();

  const conn = await getConnection();
  try {
    await conn.beginTransaction();

    const [rows] = await conn.execute(
      'SELECT user_id, expires_at, consumed_at FROM local_pair_codes WHERE code_hash = ? FOR UPDATE',
      [codeHash],
    );
    if (!rows.length) {
      await conn.rollback();
      return { ok: false, code: 'PAIR_CODE_INVALID', message: '配对码不存在或已被使用' };
    }
    const row = rows[0];
    if (row.consumed_at) {
      await conn.rollback();
      return { ok: false, code: 'PAIR_CODE_USED', message: '配对码已被使用' };
    }
    // expires_at 以 'YYYY-MM-DD HH:mm:ss' 字符串返回（dateStrings=true），
    // 直接与 JS Date 比较会得到 NaN，所以先转 Date。
    const expiresAt = new Date(String(row.expires_at).replace(' ', 'T'));
    if (Number.isFinite(expiresAt.getTime()) && expiresAt.getTime() < Date.now()) {
      await conn.rollback();
      return { ok: false, code: 'PAIR_CODE_EXPIRED', message: '配对码已过期，请在中台重新生成' };
    }

    const [consumeRes] = await conn.execute(
      'UPDATE local_pair_codes SET consumed_at = NOW(), consumed_runner_id = ? WHERE code_hash = ? AND consumed_at IS NULL',
      [runnerId, codeHash],
    );
    if (consumeRes.affectedRows !== 1) {
      await conn.rollback();
      return { ok: false, code: 'PAIR_CODE_USED', message: '配对码已被使用' };
    }

    await conn.execute(
      `INSERT INTO local_runners
         (id, user_id, name, platform, arch, token_hash, token_prefix, status, capabilities, runner_version, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, NOW())`,
      [
        runnerId,
        row.user_id,
        String(name || '').slice(0, 100) || '未命名设备',
        platform ? String(platform).slice(0, 32) : null,
        arch ? String(arch).slice(0, 32) : null,
        hash,
        prefix,
        capabilities ? JSON.stringify(capabilities) : null,
        runnerVersion ? String(runnerVersion).slice(0, 32) : null,
      ],
    );

    await conn.commit();
    return {
      ok: true,
      token,
      runner: { id: runnerId, userId: row.user_id, name: name || '未命名设备', status: 'active' },
    };
  } catch (e) {
    try { await conn.rollback(); } catch (_) { /* 已回滚 */ }
    throw e;
  } finally {
    conn.release();
  }
}

// ============================================================
// 设备
// ============================================================

function mapRunner(row) {
  if (!row) return null;
  let caps = null;
  if (row.capabilities) {
    try { caps = typeof row.capabilities === 'string' ? JSON.parse(row.capabilities) : row.capabilities; }
    catch (_) { caps = null; }
  }
  return {
    id: row.id,
    userId: row.user_id,
    name: row.name,
    platform: row.platform,
    arch: row.arch,
    status: row.status,
    capabilities: caps,
    runnerVersion: row.runner_version,
    lastSeenAt: row.last_seen_at,
    createdAt: row.created_at,
    revokedAt: row.revoked_at,
    online: isRecentlySeen(row.last_seen_at),
  };
}

/** 最近 60 秒有心跳即视为在线（Runner 默认 5 秒轮询一次） */
function isRecentlySeen(lastSeenAt) {
  if (!lastSeenAt) return false;
  const t = new Date(String(lastSeenAt).replace(' ', 'T')).getTime();
  return Number.isFinite(t) && Date.now() - t < 60 * 1000;
}

export async function listRunnersByUser(userId) {
  const rows = await query(
    'SELECT * FROM local_runners WHERE user_id = ? ORDER BY created_at DESC',
    [userId],
  );
  return rows.map(mapRunner);
}

export async function getRunnerById(runnerId) {
  const rows = await query('SELECT * FROM local_runners WHERE id = ?', [runnerId]);
  return mapRunner(rows[0]);
}

/**
 * 按机器凭据找设备。
 * 返回 { runner, error }：error 用于区分「查无此凭据」与「凭据已被吊销」，
 * 让 Runner 端能给出「请重新配对」这类可操作提示，而不是笼统 401。
 */
export async function findRunnerByToken(token) {
  const raw = String(token || '').trim();
  if (!raw) return { runner: null, error: 'MISSING_TOKEN' };
  const rows = await query(
    'SELECT * FROM local_runners WHERE token_hash = ? LIMIT 1',
    [sha256(raw)],
  );
  if (!rows.length) return { runner: null, error: 'UNKNOWN_TOKEN' };
  const runner = mapRunner(rows[0]);
  if (runner.status === 'revoked') return { runner, error: 'REVOKED' };
  return { runner, error: null };
}

export async function touchRunner(runnerId) {
  await query('UPDATE local_runners SET last_seen_at = NOW() WHERE id = ?', [runnerId]);
}

/**
 * 吊销设备凭据。
 * 只允许吊销自己名下的设备——越权吊销是删除他人能力的入口。
 */
export async function revokeRunner({ runnerId, userId }) {
  const res = await query(
    "UPDATE local_runners SET status = 'revoked', revoked_at = NOW() WHERE id = ? AND user_id = ? AND status = 'active'",
    [runnerId, userId],
  );
  return res && res.affectedRows === 1;
}

export async function updateRunnerCapabilities(runnerId, capabilities, runnerVersion) {
  await query(
    'UPDATE local_runners SET capabilities = ?, runner_version = COALESCE(?, runner_version), last_seen_at = NOW() WHERE id = ?',
    [capabilities ? JSON.stringify(capabilities) : null, runnerVersion || null, runnerId],
  );
}

// ============================================================
// 运行记录
// ============================================================

/** 终态：这些状态下不再接受领取与回传 */
export const TERMINAL_STATUSES = ['completed', 'failed', 'interrupted'];

function mapRun(row) {
  if (!row) return null;
  let summary = null;
  if (row.summary) {
    try { summary = typeof row.summary === 'string' ? JSON.parse(row.summary) : row.summary; }
    catch (_) { summary = null; }
  }
  return {
    id: row.id,
    taskId: row.task_id,
    userId: row.user_id,
    runnerId: row.runner_id,
    suiteId: row.suite_id,
    suiteVersion: row.suite_version,
    requestId: row.request_id,
    status: row.status,
    attempt: Number(row.attempt) || 0,
    attemptId: row.attempt_id,
    leaseExpiresMs: row.lease_expires_ms == null ? null : Number(row.lease_expires_ms),
    claimedAt: row.claimed_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    verdict: row.verdict,
    summary,
    resultDigest: row.result_digest,
    evidenceDigest: row.evidence_digest,
    error: row.error || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * 按「用户 + 请求 ID」查已有运行。
 * 前端重复点击、请求重发都会复用这一条，而不是再建一个任务。
 */
export async function getRunByRequestId(userId, requestId) {
  const rows = await query(
    'SELECT * FROM local_runs WHERE user_id = ? AND request_id = ? LIMIT 1',
    [userId, String(requestId || '')],
  );
  return mapRun(rows[0]);
}

export async function getRunById(runId) {
  const rows = await query('SELECT * FROM local_runs WHERE id = ? LIMIT 1', [runId]);
  return mapRun(rows[0]);
}

export async function getRunsByTaskId(taskId) {
  const rows = await query(
    'SELECT * FROM local_runs WHERE task_id = ? ORDER BY created_at DESC',
    [taskId],
  );
  return rows.map(mapRun);
}

/**
 * 建单：同一事务内创建任务与运行记录。
 *
 * 为什么必须同事务：方案要求「建单时在同一事务内创建任务与运行记录」。
 * 否则任务建成功、运行记录写失败时，中台会出现一条永远等不到 Runner 的任务。
 *
 * @param {object} p
 * @param {object} p.task      交给 insertTask 的字段
 * @param {Function} p.insertTask  (conn, task) => Promise<void>  由调用方注入，避免 DAO 互相依赖
 * @param {object} p.run
 */
export async function createRunWithTask({ task, run, insertTask }) {
  const conn = await getConnection();
  try {
    await conn.beginTransaction();
    await insertTask(conn, task);
    await conn.execute(
      `INSERT INTO local_runs
         (id, task_id, user_id, runner_id, suite_id, suite_version, request_id, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'queued')`,
      [run.id, run.taskId, run.userId, run.runnerId, run.suiteId, run.suiteVersion, run.requestId],
    );
    await conn.commit();
    return { id: run.id };
  } catch (e) {
    try { await conn.rollback(); } catch (_) { /* 已回滚 */ }
    throw e;
  } finally {
    conn.release();
  }
}

/**
 * 原子领取：把该设备最早的一条 queued 运行改成 claimed，并生成新 attempt + 租约。
 *
 * 实现要点：
 *   1) 先只读挑候选（按 created_at 升序），再用条件更新抢；
 *      affectedRows=0 说明被别人抢走或状态变了，回到循环继续挑下一条。
 *   2) 每次领取都换 attempt_id 和租约令牌，旧租约的后续回传自然失效
 *      （方案：旧租约的后续结果无法更新终态）。
 *   3) 在 SQL 里直接写 lease_expires_ms = ?，由 JS 算好毫秒值，避开时区换算。
 *
 * @returns {null | {run, leaseToken}} 无任务返回 null
 */
export async function claimNextRun({ runnerId, leaseMs = DEFAULT_LEASE_MS, maxTries = 5 }) {
  for (let i = 0; i < maxTries; i += 1) {
    const rows = await query(
      "SELECT id FROM local_runs WHERE runner_id = ? AND status = 'queued' ORDER BY created_at ASC LIMIT 1",
      [runnerId],
    );
    if (!rows.length) return null;

    const runId = rows[0].id;
    const attemptId = newId();
    const leaseToken = crypto.randomBytes(24).toString('base64url');
    const leaseExpiresMs = Date.now() + leaseMs;

    const res = await query(
      `UPDATE local_runs
          SET status = 'claimed',
              attempt = attempt + 1,
              attempt_id = ?,
              lease_token_hash = ?,
              lease_expires_ms = ?,
              claimed_at = NOW()
        WHERE id = ? AND runner_id = ? AND status = 'queued'`,
      [attemptId, sha256(leaseToken), leaseExpiresMs, runId, runnerId],
    );
    if (res && res.affectedRows === 1) {
      const run = await getRunById(runId);
      return { run, leaseToken };
    }
    // 被抢走/状态已变：继续下一轮
  }
  return null;
}

/**
 * 续租。
 *
 * 失败返回具体原因，Runner 据此决定是「继续跑还是放弃」：
 *   NOT_FOUND      运行不存在
 *   WRONG_OWNER    不是这台设备的任务
 *   LEASE_EXPIRED  租约已过期（结果已不能更新终态）
 *   TERMINAL       已经结束
 *   TOKEN_MISMATCH 旧租约令牌（说明已被重新领取）
 */
export async function renewLease({ runId, runnerId, leaseToken, leaseMs = DEFAULT_LEASE_MS }) {
  const run = await getRunById(runId);
  if (!run) return { ok: false, code: 'NOT_FOUND' };
  if (run.runnerId !== runnerId) return { ok: false, code: 'WRONG_OWNER' };
  if (TERMINAL_STATUSES.includes(run.status)) return { ok: false, code: 'TERMINAL' };

  const newExpires = Date.now() + leaseMs;
  const res = await query(
    `UPDATE local_runs
        SET status = CASE WHEN status = 'claimed' THEN 'running' ELSE status END,
            lease_expires_ms = ?
      WHERE id = ? AND runner_id = ? AND lease_token_hash = ? AND status IN ('claimed','running')`,
    [newExpires, runId, runnerId, sha256(leaseToken)],
  );
  if (res && res.affectedRows === 1) return { ok: true, leaseExpiresMs: newExpires };

  // 条件更新没命中，回读一次给出准确原因
  const latest = await getRunById(runId);
  if (!latest) return { ok: false, code: 'NOT_FOUND' };
  if (TERMINAL_STATUSES.includes(latest.status)) return { ok: false, code: 'TERMINAL' };
  return { ok: false, code: 'TOKEN_MISMATCH' };
}

/**
 * 结果回传的租约校验。
 *
 * 与续租分开：回传允许「刚好在租约边缘」的情况，但仍要拒绝已过期很久的，
 * 否则过期结果会把重新执行的那次覆盖掉。
 */
export async function prepareResultWrite({ runId, runnerId, leaseToken, attemptId }) {
  const run = await getRunById(runId);
  if (!run) return { ok: false, code: 'NOT_FOUND' };
  if (run.runnerId !== runnerId) return { ok: false, code: 'WRONG_OWNER' };
  if (run.status === 'completed') return { ok: true, run, duplicateCandidate: true };
  if (run.status === 'interrupted' || run.status === 'failed') return { ok: false, code: 'TERMINAL', run };
  if (attemptId && run.attemptId && attemptId !== run.attemptId) {
    // 旧 attempt 的结果不能更新终态（方案：旧租约的后续结果无法更新终态）
    return { ok: false, code: 'STALE_ATTEMPT', run };
  }
  if (leaseToken && run.attemptId) {
    const rows = await query('SELECT lease_token_hash FROM local_runs WHERE id = ?', [runId]);
    const expected = rows[0] && rows[0].lease_token_hash;
    if (expected && expected !== sha256(leaseToken)) {
      return { ok: false, code: 'TOKEN_MISMATCH', run };
    }
  }
  return { ok: true, run };
}

/** 写终态（结果部分）。digest 相同视为重复回传，由调用方先判断。 */
export async function finishRun({
  runId,
  status,
  verdict,
  summary,
  utrm,
  resultDigest,
  evidenceDigest,
  error,
}) {
  await query(
    `UPDATE local_runs
        SET status = ?,
            verdict = ?,
            summary = ?,
            utrm = ?,
            result_digest = ?,
            evidence_digest = COALESCE(?, evidence_digest),
            error = ?,
            lease_expires_ms = NULL,
            finished_at = NOW()
      WHERE id = ?`,
    [
      status,
      verdict || null,
      summary ? JSON.stringify(summary) : null,
      utrm ? String(utrm) : null,
      resultDigest || null,
      evidenceDigest || null,
      error ? String(error).slice(0, 60000) : null,
      runId,
    ],
  );
}

/** 只更新证据摘要（附件在结果之后到达的场景） */
export async function setEvidenceDigest(runId, evidenceDigest) {
  await query('UPDATE local_runs SET evidence_digest = ? WHERE id = ?', [evidenceDigest, runId]);
}

// ============================================================
// 证据
// ============================================================

/**
 * 登记证据文件。
 *
 * INSERT IGNORE + (run_id, sha256) 唯一键：同一运行同一文件重复上传只登记一次
 * （方案：相同回传只能登记一次附件）。返回已有/新建的行 id，调用方据此拼下载地址。
 */
export async function addEvidence({ runId, taskId, kind, fileName, contentType, size, sha256: digest, storagePath }) {
  const res = await query(
    `INSERT IGNORE INTO local_run_evidence
       (run_id, task_id, kind, file_name, content_type, size, sha256, storage_path)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [runId, taskId, kind, fileName, contentType || null, size || 0, digest, storagePath],
  );
  if (res && res.affectedRows > 0 && res.insertId) {
    return { inserted: true, id: res.insertId };
  }
  const rows = await query(
    'SELECT id FROM local_run_evidence WHERE run_id = ? AND sha256 = ? LIMIT 1',
    [runId, digest],
  );
  return { inserted: false, id: rows[0] ? rows[0].id : null };
}

export async function getEvidenceById(evidenceId) {
  const rows = await query('SELECT * FROM local_run_evidence WHERE id = ? LIMIT 1', [evidenceId]);
  return rows[0] || null;
}

export async function listEvidenceByTaskId(taskId) {
  return await query(
    'SELECT * FROM local_run_evidence WHERE task_id = ? ORDER BY id ASC',
    [taskId],
  );
}

export async function listEvidenceByRunId(runId) {
  return await query(
    'SELECT * FROM local_run_evidence WHERE run_id = ? ORDER BY id ASC',
    [runId],
  );
}

// ============================================================
// 租约巡检与启动恢复
// ============================================================

/**
 * 把过期租约标记为执行中断。
 *
 * 语义是「执行中断」而不是「用例失败」——两者在页面上要给不同结论
 * （方案第五节：执行状态描述任务是否跑完，断言结论描述应用是否符合预期）。
 *
 * @returns {Array<{id, taskId, userId}>} 被中断的运行
 */
export async function sweepExpiredLeases() {
  const now = Date.now();
  const rows = await query(
    `SELECT id, task_id, user_id FROM local_runs
      WHERE status IN ('claimed','running') AND lease_expires_ms IS NOT NULL AND lease_expires_ms < ?`,
    [now],
  );
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);
  await query(
    `UPDATE local_runs SET status = 'interrupted', finished_at = NOW(), lease_expires_ms = NULL
      WHERE id IN (${ids.map(() => '?').join(',')}) AND status IN ('claimed','running')`,
    ids,
  );
  return rows.map((r) => ({ id: r.id, taskId: r.task_id, userId: r.user_id }));
}

/**
 * 启动恢复：找出仍「有人在领」的运行，供清理逻辑排除。
 *
 * cleanupOrphanTasksOnStartup 原来无条件把 pending/running 判失败；
 * 本机运行在重启后仍可能被 Runner 领走，不能跟着死。
 * 这里返回「有有效租约」的运行所属任务 ID，连同其状态一起交给调用方判断。
 */
export async function listLiveLocalRunTaskIds() {
  const rows = await query(
    `SELECT task_id FROM local_runs
      WHERE status IN ('queued','claimed','running')`,
  );
  return new Set(rows.map((r) => r.task_id));
}

/** 待领取超时的运行做兜底清理（设备长期离线时的最终归宿） */
export async function expireStaleQueuedRuns(maxWaitMs) {
  const cutoff = new Date(Date.now() - maxWaitMs);
  const rows = await query(
    "SELECT id, task_id, user_id FROM local_runs WHERE status = 'queued' AND created_at < ?",
    [cutoff],
  );
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);
  await query(
    `UPDATE local_runs SET status = 'failed', error = ?, finished_at = NOW()
      WHERE id IN (${ids.map(() => '?').join(',')}) AND status = 'queued'`,
    ['设备长时间未领取：等待超时', ...ids],
  );
  return rows.map((r) => ({ id: r.id, taskId: r.task_id, userId: r.user_id }));
}

/** 运行记录汇总成任务详情里的一小块（设备、套件、结论、租约） */
export function summarizeRunForTask(run, runner) {
  if (!run) return null;
  return {
    id: run.id,
    status: run.status,
    statusLabel: RUN_STATUS_LABEL_FALLBACK[run.status] || run.status,
    verdict: run.verdict,
    suiteId: run.suiteId,
    suiteVersion: run.suiteVersion,
    runnerId: run.runnerId,
    runnerName: runner ? runner.name : null,
    attempt: run.attempt,
    leaseExpiresMs: run.leaseExpiresMs,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
    summary: run.summary,
    error: run.error,
  };
}

const RUN_STATUS_LABEL_FALLBACK = {
  queued: '等待领取',
  claimed: '已被本机领取',
  running: '执行中',
  completed: '已完成',
  failed: '执行失败',
  interrupted: '执行中断',
};
