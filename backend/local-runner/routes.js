/**
 * 本机自动化执行 · 服务端路由（2026-12-01）
 *
 * 对应技术方案第四节「服务端和本机接口」：
 *
 *   中台用户   POST /api/local-test/pair-codes              生成短时一次性配对码
 *   中台用户   GET  /api/local-test/runners                 本人可用设备 + 在线状态 + 套件能力
 *   中台用户   POST /api/local-test/runs                    建单（设备 + 套件 + 请求 ID）
 *   中台用户   GET  /api/local-test/runs/:runId             运行详情
 *   中台用户   POST /api/local-test/runners/:id/revoke      吊销设备凭据
 *   Runner     POST /api/local-test/runners/pair            消费配对码，领取机器凭据
 *   Runner     POST /api/local-test/runner/claim            原子领取任务
 *   Runner     POST /api/local-test/runner/runs/:id/renew   续租
 *   Runner     PUT  /api/local-test/runner/runs/:id/result  回传结果 + 证据
 *   中台用户   GET  /api/tasks/:taskId/local-evidence/:evidenceId/download  证据下载
 *
 * 认证分两套：
 *   - 用户接口走 authenticate（JWT），设备与运行都校验归属；
 *   - Runner 接口走机器凭据（Authorization: Bearer lrt_xxx），
 *     只认「凭据 → 设备」这一条链路，不接受用户 JWT——避免拿登录态冒充设备。
 *
 * 依赖注入：server.js 里的 pool / broadcast / fs 能力通过 createLocalRunnerRouter 传进来，
 * 这样本模块不需要反向 import server.js（它已经两万四千行，反向依赖会成环）。
 */

import express from 'express';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import multer from 'multer';

import * as localRunnerDAO from '../database/local-runner-dao.js';
import { DEFAULT_LEASE_MS } from '../database/local-runner-dao.js';
import { insertTaskWithConn } from '../database/task-dao.js';
import {
  MAX_TOTAL_EVIDENCE_BYTES,
  buildTaskResultMarkdown,
  classifyEvidence,
  computeEvidenceDigest,
  computeResultDigest,
  computeVerdict,
  evidenceDisplayName,
  normalizeUtrm,
  sha256Buffer,
  taskStatusFor,
  verdictLabel,
} from './protocol.js';
/** 本机执行只跑 Web 套件；后续接小程序/App 时在这里加类型 */
const SUPPORTED_TEST_TYPES = ['web'];
/** 等待领取的默认上限：2 小时（方案要求「等待领取和实际执行分别设超时」） */
const DEFAULT_QUEUE_WAIT_MS = 2 * 60 * 60 * 1000;

/**
 * @param {object} deps
 * @param {Function} deps.authenticate   用户 JWT 中间件
 * @param {Function} deps.broadcast      SSE 广播（type/taskId/userId）
 * @param {Function} deps.buildArtifact  统一交付物构造器（server.js 的唯一入口）
 * @param {Function} deps.createTaskOutputFile 注册交付件（写 task_output_files）
 * @param {Function} deps.getTaskById    任务读取（判归属）
 * @param {Function} deps.updateTask     任务更新
 * @param {Function} deps.canAccessTask  任务权限判定
 * @param {string}   deps.platformRoot   仓库根（证据落 runtime/ 下）
 * @param {Function} [deps.saveChatHistory] 可选：把结果写进任务对话流
 * @returns {import('express').Router}
 */
export function createLocalRunnerRouter(deps) {
  const {
    authenticate,
    broadcast = () => {},
    buildArtifact = null,
    createTaskOutputFile = null,
    getTaskById,
    updateTask,
    canAccessTask,
    platformRoot,
  } = deps;

  const router = express.Router();

  // 证据落盘目录：runtime/local-runs/<taskId>/<runId>/
  // 放在 runtime/ 下是因为该目录已整体不进版本控制，且与其它运行产物同域。
  const EVIDENCE_ROOT = path.join(platformRoot, 'runtime', 'local-runs');

  // ------------------------------------------------------------
  // 认证：机器凭据
  // ------------------------------------------------------------
  //
  // 不想复用 authenticate：它只认用户 JWT。设备凭据是长期口令，
  // 两者混在一个中间件里，将来任何一处放宽都会导致「设备能当用户用」。
  async function authenticateRunner(req, res, next) {
    try {
      const header = req.headers.authorization || '';
      const token = String(header).replace(/^Bearer\s+/i, '').trim();
      const { runner, error } = await localRunnerDAO.findRunnerByToken(token);
      if (!runner) {
        return res.status(401).json({
          error: error === 'MISSING_TOKEN' ? '未提供设备凭据' : '设备凭据无效，请重新配对',
          code: error,
        });
      }
      if (error === 'REVOKED') {
        return res.status(401).json({ error: '设备凭据已被吊销，请重新配对', code: 'RUNNER_REVOKED' });
      }
      req.runner = runner;
      return next();
    } catch (e) {
      console.error(`[LocalRunner] 凭据校验失败: ${e.message}`);
      return res.status(500).json({ error: '设备认证失败' });
    }
  }

  // ============================================================
  // 用户侧：配对码与设备
  // ============================================================

  /** 生成配对码（短时、一次性） */
  router.post('/pair-codes', authenticate, async (req, res) => {
    try {
      const out = await localRunnerDAO.createPairCode(req.user.id);
      res.status(201).json({
        code: out.code,
        expiresAt: out.expiresAt,
        ttlSeconds: out.ttlSeconds,
        hint: '在 Runner 里填入中台地址与该配对码；配对码只能用一次。',
      });
    } catch (e) {
      console.error(`[LocalRunner] 生成配对码失败: ${e.message}`);
      res.status(500).json({ error: '生成配对码失败' });
    }
  });

  /** 本人设备列表（含在线状态与已登记套件） */
  router.get('/runners', authenticate, async (req, res) => {
    try {
      const runners = await localRunnerDAO.listRunnersByUser(req.user.id);
      res.json({ runners, supportedTestTypes: SUPPORTED_TEST_TYPES });
    } catch (e) {
      console.error(`[LocalRunner] 读取设备失败: ${e.message}`);
      res.status(500).json({ error: '读取设备列表失败' });
    }
  });

  /** 吊销设备 */
  router.post('/runners/:runnerId/revoke', authenticate, async (req, res) => {
    try {
      const ok = await localRunnerDAO.revokeRunner({
        runnerId: req.params.runnerId,
        userId: req.user.id,
      });
      if (!ok) return res.status(404).json({ error: '设备不存在、已吊销或不属于当前用户' });
      res.json({ success: true });
    } catch (e) {
      console.error(`[LocalRunner] 吊销设备失败: ${e.message}`);
      res.status(500).json({ error: '吊销失败' });
    }
  });

  /** 运行详情（用户查看「本机运行」当前状态） */
  router.get('/runs/:runId', authenticate, async (req, res) => {
    try {
      const run = await localRunnerDAO.getRunById(req.params.runId);
      if (!run) return res.status(404).json({ error: '运行不存在' });
      if (run.userId !== req.user.id && req.user.role !== 'admin') {
        return res.status(403).json({ error: '无权访问此运行' });
      }
      const runner = await localRunnerDAO.getRunnerById(run.runnerId);
      res.json({ run: localRunnerDAO.summarizeRunForTask(run, runner) });
    } catch (e) {
      console.error(`[LocalRunner] 读取运行失败: ${e.message}`);
      res.status(500).json({ error: '读取运行失败' });
    }
  });

  // ============================================================
  // 用户侧：本机建单
  // ============================================================

  /**
   * 建单：创建任务 + 运行记录（同一事务），任务直接进队列等 Runner 领。
   *
   * 幂等：同一用户同一 requestId 复用原任务（方案：连续点击或请求重发）。
   * 这里**先查后建**，并在唯一键冲突时回读——并发重发也能收敛到一条。
   */
  router.post('/runs', authenticate, async (req, res) => {
    const userId = req.user.id;
    const body = req.body || {};
    const runnerId = String(body.runnerId || '').trim();
    const suiteId = String(body.suiteId || '').trim();
    const suiteVersion = String(body.suiteVersion || '').trim();
    const requestId = String(body.requestId || '').trim();
    const input = String(body.input || '').trim();

    if (!runnerId) return res.status(400).json({ error: '缺少设备 ID（runnerId）' });
    if (!suiteId) return res.status(400).json({ error: '缺少套件 ID（suiteId）' });
    if (!suiteVersion) return res.status(400).json({ error: '缺少套件版本（suiteVersion）' });
    if (!requestId) return res.status(400).json({ error: '缺少请求 ID（requestId）' });
    if (requestId.length > 64) return res.status(400).json({ error: 'requestId 过长（≤64）' });

    try {
      // ① 幂等：同一请求 ID 已经建过单，直接返回原任务
      const existing = await localRunnerDAO.getRunByRequestId(userId, requestId);
      if (existing) {
        const task = await getTaskById(existing.taskId).catch(() => null);
        return res.status(200).json({
          taskId: existing.taskId,
          runId: existing.id,
          reused: true,
          task: task || null,
          run: localRunnerDAO.summarizeRunForTask(existing, null),
        });
      }

      // ② 设备必须属于当前用户且未吊销
      const runner = await localRunnerDAO.getRunnerById(runnerId);
      if (!runner) return res.status(404).json({ error: '设备不存在' });
      if (runner.userId !== userId) {
        console.warn(`[LocalRunner] 越权建单被拒：用户 ${userId} 试图使用设备 ${runnerId}（属于 ${runner.userId}）`);
        return res.status(403).json({ error: '该设备不属于当前用户' });
      }
      if (runner.status === 'revoked') {
        return res.status(409).json({ error: '设备凭据已被吊销，请重新配对' });
      }

      // ③ 套件版本必须是该设备登记过的（方案：运行配置限定为预登记的套件）
      const suites = (runner.capabilities && Array.isArray(runner.capabilities.suites))
        ? runner.capabilities.suites
        : [];
      if (suites.length) {
        const hit = suites.find((s) => String(s.id) === suiteId);
        if (!hit) {
          return res.status(400).json({
            error: `设备未登记套件 ${suiteId}`,
            suites: suites.map((s) => ({ id: s.id, name: s.name, version: s.version })),
          });
        }
        if (hit.version && String(hit.version) !== suiteVersion) {
          return res.status(409).json({
            error: `套件版本不匹配：设备登记的是 ${hit.version}，请求的是 ${suiteVersion}`,
            code: 'SUITE_VERSION_MISMATCH',
          });
        }
      }

      // ④ 建任务与运行记录（同一事务）
      const taskId = crypto.randomUUID();
      const runId = crypto.randomUUID();
      const taskInput = input || `在本机 ${runner.name} 上执行套件 ${suiteId}@${suiteVersion}`;
      const now = new Date();

      await localRunnerDAO.createRunWithTask({
        task: {
          id: taskId,
          type: 'ui-e2e',
          source: 'step',
          status: 'pending',
          input: taskInput,
          agentId: 'ui-e2e-executor',
          priority: 'normal',
          userId,
          requireReview: false, // 本机执行是确定性结果，不需要 AI 审核
          createdAt: now,
          updatedAt: now,
        },
        run: { id: runId, taskId, userId, runnerId, suiteId, suiteVersion, requestId },
        insertTask: insertTaskWithConn,
      });

      // ⑤ 广播：任务出现在「分步测试」与任务列表里
      try {
        broadcast({
          type: 'task_created',
          taskId,
          targetUserId: userId,
          task: {
            id: taskId,
            type: 'ui-e2e',
            source: 'step',
            status: 'pending',
            agent: 'ui-e2e-executor',
            agentId: 'ui-e2e-executor',
            agentName: 'UI/E2E测试',
            input: taskInput,
            userId,
            run: { id: runId, status: 'queued', suiteId, suiteVersion, runnerName: runner.name },
          },
        });
        broadcast({
          type: 'local_run_status',
          taskId,
          targetUserId: userId,
          runId,
          status: 'queued',
          message: `任务已提交到 ${runner.name}，等待领取`,
        });
      } catch (e) {
        console.warn(`[LocalRunner] 建单广播失败（不影响执行）: ${e.message}`);
      }

      res.status(201).json({ taskId, runId, reused: false });
    } catch (e) {
      // 并发重发撞唯一键：回读已有的那条，视为幂等成功
      if (e && (e.code === 'ER_DUP_ENTRY' || e.errno === 1062)) {
        const existing = await localRunnerDAO.getRunByRequestId(userId, requestId).catch(() => null);
        if (existing) {
          return res.status(200).json({ taskId: existing.taskId, runId: existing.id, reused: true });
        }
      }
      console.error(`[LocalRunner] 建单失败: ${e.message}`);
      res.status(500).json({ error: '建单失败', detail: e.message });
    }
  });

  // ============================================================
  // Runner 侧：配对
  // ============================================================

  router.post('/runners/pair', async (req, res) => {
    const body = req.body || {};
    const code = String(body.code || '').trim();
    if (!code) return res.status(400).json({ error: '缺少配对码' });

    try {
      const out = await localRunnerDAO.consumePairCode({
        code,
        name: body.name,
        platform: body.platform,
        arch: body.arch,
        capabilities: body.capabilities,
        runnerVersion: body.runnerVersion,
      });
      if (!out.ok) {
        const status = out.code === 'PAIR_CODE_EXPIRED' ? 410 : 400;
        return res.status(status).json({ error: out.message, code: out.code });
      }
      console.log(`[LocalRunner] 设备配对成功 id=${out.runner.id} user=${out.runner.userId} name=${out.runner.name}`);
      res.status(201).json({
        runnerId: out.runner.id,
        token: out.token, // 只此一次返回明文
        name: out.runner.name,
        polling: { intervalMs: 5000, renewEveryMs: 15000, leaseMs: DEFAULT_LEASE_MS },
      });
    } catch (e) {
      console.error(`[LocalRunner] 配对失败: ${e.message}`);
      res.status(500).json({ error: '配对失败' });
    }
  });

  // ============================================================
  // Runner 侧：领取 / 续租 / 回传
  // ============================================================

  /** 原子领取。无任务返回 204（方案约定） */
  router.post('/runner/claim', authenticateRunner, async (req, res) => {
    try {
      await localRunnerDAO.touchRunner(req.runner.id);
      // 上报能力（Runner 每次启动/套件变更都会带上，服务端据此做版本校验）
      if (req.body && req.body.capabilities) {
        await localRunnerDAO.updateRunnerCapabilities(
          req.runner.id,
          req.body.capabilities,
          req.body.runnerVersion,
        );
      }

      const claimed = await localRunnerDAO.claimNextRun({
        runnerId: req.runner.id,
        leaseMs: DEFAULT_LEASE_MS,
      });
      if (!claimed) return res.status(204).end();

      const { run, leaseToken } = claimed;
      const task = await getTaskById(run.taskId).catch(() => null);
      broadcast({
        type: 'local_run_status',
        taskId: run.taskId,
        targetUserId: run.userId,
        runId: run.id,
        status: 'running',
        message: `已被 ${req.runner.name} 领取，开始执行`,
      });

      res.json({
        runId: run.id,
        taskId: run.taskId,
        attemptId: run.attemptId,
        attempt: run.attempt,
        leaseToken,
        leaseExpiresMs: run.leaseExpiresMs,
        suiteId: run.suiteId,
        suiteVersion: run.suiteVersion,
        // 套件内容由 Runner 本机读取（方案：本机据此读取预登记的测试环境），
        // 服务端只下发标识，不传步骤——测试账号与本机路径留在电脑上。
        input: task ? String(task.input || '').slice(0, 4000) : '',
      });
    } catch (e) {
      console.error(`[LocalRunner] 领取失败: ${e.message}`);
      res.status(500).json({ error: '领取失败' });
    }
  });

  /** 续租。失效租约返回 409（方案约定） */
  router.post('/runner/runs/:runId/renew', authenticateRunner, async (req, res) => {
    try {
      await localRunnerDAO.touchRunner(req.runner.id);
      const out = await localRunnerDAO.renewLease({
        runId: req.params.runId,
        runnerId: req.runner.id,
        leaseToken: String((req.body && req.body.leaseToken) || ''),
        leaseMs: DEFAULT_LEASE_MS,
      });
      if (!out.ok) {
        const status = out.code === 'NOT_FOUND' ? 404 : 409;
        return res.status(status).json({ error: '租约已失效，请停止执行', code: out.code });
      }
      res.json({ leaseExpiresMs: out.leaseExpiresMs });
    } catch (e) {
      console.error(`[LocalRunner] 续租失败: ${e.message}`);
      res.status(500).json({ error: '续租失败' });
    }
  });

  // 证据上传走内存暂存：单个证据按白名单限长（≤25MB），
  // 落盘前还要校验类型、大小和摘要，先写临时文件反而多一次 IO。
  const evidenceUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 25 * 1024 * 1024, files: 40, fields: 40 },
  });

  /**
   * 结果回传（multipart）。
   *
   * 字段：
   *   result  JSON 字符串 { attemptId, leaseToken, utrm, executionError?, startedAt?, finishedAt?, evidence?:[{name,sha256}] }
   *   files   证据文件（screenshot / log / utrm）
   *
   * 幂等：
   *   - 已 completed 且 resultDigest 一致 → 返回已确认结果，不重复登记附件
   *   - 已 completed 但摘要冲突 → 409 拒绝覆盖
   */
  router.put('/runner/runs/:runId/result', authenticateRunner, evidenceUpload.any(), async (req, res) => {
    const runId = req.params.runId;
    try {
      await localRunnerDAO.touchRunner(req.runner.id);

      let payload = {};
      const rawResult = req.body && req.body.result;
      if (rawResult) {
        try { payload = typeof rawResult === 'string' ? JSON.parse(rawResult) : rawResult; }
        catch (_) { return res.status(400).json({ error: 'result 不是合法 JSON' }); }
      } else {
        return res.status(400).json({ error: '缺少 result 字段' });
      }

      // ① 租约/归属/attempt 校验
      const pre = await localRunnerDAO.prepareResultWrite({
        runId,
        runnerId: req.runner.id,
        leaseToken: payload.leaseToken,
        attemptId: payload.attemptId,
      });
      if (!pre.ok) {
        const status = pre.code === 'NOT_FOUND' ? 404 : 409;
        console.warn(`[LocalRunner] 拒绝回传 run=${runId} code=${pre.code}`);
        return res.status(status).json({ error: resultRejectMessage(pre.code), code: pre.code });
      }
      const run = pre.run;

      // ② 计算本次结果摘要
      const normalized = normalizeUtrm(payload.utrm);
      const executionError = payload.executionError ? String(payload.executionError).slice(0, 8000) : null;
      const testcases = normalized.ok ? normalized.testcases : [];
      const resultDigest = computeResultDigest({ testcases, error: executionError });

      // ③ 幂等：已完成的运行
      if (run.status === 'completed') {
        if (run.resultDigest === resultDigest) {
          return res.json({ status: 'completed', verdict: run.verdict, duplicate: true });
        }
        return res.status(409).json({
          error: '该运行已回传过不同结果，拒绝覆盖',
          code: 'RESULT_CONFLICT',
        });
      }

      // ④ UTRM 不合法 → 按执行异常落终态（不能假装成功）
      if (!normalized.ok) {
        await finalizeFailure({
          run, req, res,
          message: `${normalized.message}（${normalized.code}）`,
        });
        return;
      }

      const summary = normalized.summary;
      const verdict = computeVerdict({
        summary,
        executionError,
        testcaseCount: summary.total,
      });

      // ⑤ 保存证据文件
      const files = Array.isArray(req.files) ? req.files : [];
      const savedEvidence = [];
      let totalBytes = 0;
      for (const f of files) {
        totalBytes += f.size || 0;
        if (totalBytes > MAX_TOTAL_EVIDENCE_BYTES) {
          return res.status(413).json({
            error: `证据总量超过 ${Math.round(MAX_TOTAL_EVIDENCE_BYTES / 1024 / 1024)}MB 上限`,
            code: 'EVIDENCE_TOO_LARGE',
          });
        }
        // multer 的 originalname 是 latin1 编码的中文，需还原（与 KB 上传同一处理）
        const originalName = fixMulterFilename(f.originalname);
        const cls = classifyEvidence(originalName, f.size);
        if (!cls.ok) {
          return res.status(400).json({ error: cls.reason, code: 'EVIDENCE_REJECTED' });
        }
        const digest = sha256Buffer(f.buffer);
        // 客户端声明的摘要必须与实收一致（方案：服务端校验文件类型、大小与摘要）
        const declared = (Array.isArray(payload.evidence) ? payload.evidence : [])
          .find((e) => e && String(e.name || '') === originalName);
        if (declared && declared.sha256 && String(declared.sha256) !== digest) {
          return res.status(400).json({
            error: `证据摘要不匹配：${originalName}`,
            code: 'EVIDENCE_DIGEST_MISMATCH',
          });
        }

        const dir = path.join(EVIDENCE_ROOT, run.taskId, run.id);
        await fsp.mkdir(dir, { recursive: true });
        const displayName = evidenceDisplayName(cls.kind, originalName, savedEvidence.length);
        const storagePath = path.join(dir, displayName);
        await fsp.writeFile(storagePath, f.buffer);

        const add = await localRunnerDAO.addEvidence({
          runId: run.id,
          taskId: run.taskId,
          kind: cls.kind,
          fileName: displayName,
          contentType: f.mimetype || null,
          size: f.size,
          sha256: digest,
          storagePath,
        });
        savedEvidence.push({ id: add.id, name: displayName, kind: cls.kind, contentType: f.mimetype, size: f.size, sha256: digest, path: storagePath });
      }

      // ⑥ 登记为任务交付件（附件与运行终态一起落定）
      const artifacts = await registerEvidenceAsArtifacts({
        run, savedEvidence, buildArtifact, createTaskOutputFile,
      });
      const evidenceDigest = savedEvidence.length
        ? computeEvidenceDigest(savedEvidence)
        : run.evidenceDigest || null;

      // ⑦ 写终态
      const status = taskStatusFor({ verdict, executionError });
      await localRunnerDAO.finishRun({
        runId: run.id,
        status,
        verdict,
        summary,
        utrm: JSON.stringify(normalized.utrm),
        resultDigest,
        evidenceDigest,
        error: executionError,
      });

      // ⑧ 更新原任务：状态 + 正文 + 交付物
      const runnerMeta = await localRunnerDAO.getRunnerById(run.runnerId).catch(() => null);
      const resultMd = executionError
        ? `# 本机执行结果 · 执行异常\n\n${executionError}`
        : buildTaskResultMarkdown({
          run: { ...run, finishedAt: new Date().toISOString() },
          runner: runnerMeta,
          utrm: normalized.utrm,
          summary,
          verdict,
          evidenceNames: savedEvidence.map((e) => e.name),
        });

      await applyTaskOutcome({ run, status, verdict, resultMd, executionError, artifacts, broadcast, updateTask });

      console.log(`[LocalRunner] 回传完成 run=${run.id} task=${run.taskId} verdict=${verdict} 证据=${savedEvidence.length}`);

      res.json({
        status,
        verdict,
        verdictLabel: verdictLabel(verdict, summary),
        summary,
        artifacts,
      });
    } catch (e) {
      console.error(`[LocalRunner] 回传失败 run=${runId}: ${e.message}`);
      res.status(500).json({ error: '回传失败', detail: e.message });
    }
  });

  /** 结果不合法时的统一落终态 */
  async function finalizeFailure({ run, message, res }) {
    const resultDigest = computeResultDigest({ testcases: [], error: message });
    await localRunnerDAO.finishRun({
      runId: run.id,
      status: 'failed',
      verdict: 'error',
      summary: { total: 0, passed: 0, failed: 0, skipped: 0, duration: 0 },
      utrm: null,
      resultDigest,
      error: message,
    });
    await applyTaskOutcome({
      run,
      status: 'failed',
      verdict: 'error',
      resultMd: `# 本机执行结果 · 执行异常\n\n${message}`,
      executionError: message,
      artifacts: [],
      broadcast,
      updateTask,
    });
    res.status(422).json({ status: 'failed', verdict: 'error', error: message, code: 'UTRM_INVALID' });
  }

  // ============================================================
  // 用户侧：证据下载
  // ============================================================

  /**
   * 证据下载 / 预览。
   *
   * 为什么不复用 /api/tasks/:id/artifacts/:artifactId/download：
   * 那条路由在任务 failed 时直接 400「任务已失败」，而本机执行最需要的
   * 恰恰是「失败时的截图」。这里按证据记录独立鉴权（任务归属）并放行失败态。
   *
   * 为什么还要 /preview：前端 ArtifactCard 是把 downloadUrl 的 `/download`
   * 换成 `/preview` 来取预览地址。只实现 download 时，卡片上两个按钮都在，
   * 点「预览」却 404 —— 失败截图看不到，本机执行最有用的部分就废了。
   * 两者共用同一段逻辑（inline 返回原文件即可）。
   */
  async function sendEvidence(req, res) {
    const task = await getTaskById(req.params.taskId);
    if (!task) return res.status(404).json({ error: '任务不存在' });
    if (!canAccessTask(task, req)) return res.status(403).json({ error: '无权访问此任务' });

    const row = await localRunnerDAO.getEvidenceById(Number(req.params.evidenceId));
    if (!row || row.task_id !== req.params.taskId) {
      return res.status(404).json({ error: '证据不存在' });
    }
    if (!row.storage_path || !fs.existsSync(row.storage_path)) {
      return res.status(410).json({ error: '证据文件已被清理' });
    }

    const ext = path.extname(row.storage_path).toLowerCase();
    const mime = {
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.webp': 'image/webp',
      '.log': 'text/plain; charset=utf-8',
      '.txt': 'text/plain; charset=utf-8',
      '.json': 'application/json; charset=utf-8',
    }[ext] || 'application/octet-stream';

    res.setHeader('Content-Type', mime);
    res.setHeader(
      'Content-Disposition',
      `inline; filename="${encodeURIComponent(row.file_name)}"; filename*=UTF-8''${encodeURIComponent(row.file_name)}`,
    );
    return res.sendFile(path.resolve(row.storage_path));
  }

  router.get('/tasks/:taskId/local-evidence/:evidenceId/download', authenticate, async (req, res) => {
    try {
      await sendEvidence(req, res);
    } catch (e) {
      console.error(`[LocalRunner] 证据下载失败: ${e.message}`);
      if (!res.headersSent) res.status(500).json({ error: '证据下载失败' });
    }
  });

  router.get('/tasks/:taskId/local-evidence/:evidenceId/preview', authenticate, async (req, res) => {
    try {
      await sendEvidence(req, res);
    } catch (e) {
      console.error(`[LocalRunner] 证据预览失败: ${e.message}`);
      if (!res.headersSent) res.status(500).json({ error: '证据预览失败' });
    }
  });

  return router;
}

// ============================================================
// 内部工具
// ============================================================

function resultRejectMessage(code) {
  switch (code) {
    case 'NOT_FOUND': return '运行不存在';
    case 'WRONG_OWNER': return '该运行不属于当前设备';
    case 'STALE_ATTEMPT': return '该尝试已失效（任务可能已被重新领取），结果不再接受';
    case 'TOKEN_MISMATCH': return '租约令牌不匹配，结果不再接受';
    case 'TERMINAL': return '运行已结束，结果不再接受';
    default: return '结果不被接受';
  }
}

/** multer 收到的中文文件名会变成 latin1 乱码，这里还原（与 KB 上传同一处理） */
function fixMulterFilename(name) {
  const raw = String(name || '');
  try {
    const reparsed = Buffer.from(raw, 'latin1').toString('utf8');
    if (/[\u4e00-\u9fff]/.test(reparsed) && !/[\u4e00-\u9fff]/.test(raw)) return reparsed;
  } catch (_) { /* 解析失败就用原值 */ }
  return raw;
}

/**
 * 把证据登记为任务交付件。
 *
 * 用 server.js 传进来的 buildArtifact 构造对象——它是全仓唯一入口，
 * 自己另拼一份必然又出现「有的有 downloadUrl、有的没有」。
 */
async function registerEvidenceAsArtifacts({ run, savedEvidence, buildArtifact, createTaskOutputFile }) {
  if (!savedEvidence.length) return [];
  const out = [];
  for (let i = 0; i < savedEvidence.length; i += 1) {
    const ev = savedEvidence[i];
    if (createTaskOutputFile) {
      try {
        await createTaskOutputFile(run.taskId, ev.path, { versionSource: 'evidence' });
      } catch (e) {
        console.warn(`[LocalRunner] 登记交付件失败 ${ev.path}: ${e.message}`);
      }
    }
    if (buildArtifact) {
      out.push(buildArtifact({
        taskId: run.taskId,
        filePath: ev.path,
        id: `local-evidence-${ev.id}`,
        name: ev.name,
        downloadUrl: `/api/local-test/tasks/${run.taskId}/local-evidence/${ev.id}/download`,
      }));
    }
  }
  return out;
}

/** 把运行结论写回原任务（状态、正文、交付物）并广播 */
async function applyTaskOutcome({ run, status, verdict, resultMd, executionError, artifacts, broadcast, updateTask }) {
  await updateTask(run.taskId, {
    status,
    result: resultMd,
    error: executionError || null,
    completedAt: new Date().toISOString(),
    artifacts,
  });

  broadcast({
    type: status === 'completed' ? 'task_completed' : 'task_error',
    taskId: run.taskId,
    targetUserId: run.userId,
    task: {
      id: run.taskId,
      status,
      result: resultMd,
      artifacts,
      error: executionError || null,
      agent: 'ui-e2e-executor',
      agentId: 'ui-e2e-executor',
      userId: run.userId,
      runVerdict: verdict,
    },
    runId: run.id,
    verdict,
    message: verdict === 'passed'
      ? '本机执行完成：全部通过'
      : verdict === 'failed'
        ? '本机执行完成：用例失败（详见任务详情与截图）'
        : executionError || '本机执行异常',
  });
  broadcast({
    type: 'local_run_status',
    taskId: run.taskId,
    targetUserId: run.userId,
    runId: run.id,
    status,
    verdict,
    message: verdict === 'passed' ? '执行完成，全部通过' : '执行完成，存在失败或异常',
  });
}

export default createLocalRunnerRouter;
