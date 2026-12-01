#!/usr/bin/env node
/**
 * 本机 Runner 客户端（2026-12-01）
 *
 * 对应技术方案第二/三节：Runner 装在每台测试电脑上，负责配对、领任务、回传，
 * 执行时用本机 Playwright 启动 Chromium 打开**本机地址**的待测网页。
 *
 * 运行方式：
 *   node runner/index.js pair    --server https://qa.example.com --code ABCD1234 --name "我的 Mac"
 *   node runner/index.js run     [--config ./runner.config.json]
 *   node runner/index.js status
 *
 * 设计要点：
 *   1) 只做出站连接。电脑不开入站端口，也不要求与中台同网段。
 *   2) 套件在配置里预登记（id / version / steps / baseUrl）。
 *      中台只下发套件 ID 与版本，测试账号与本机路径留在电脑上。
 *   3) 每台电脑一次只跑一单：轮询到任务后串行执行，执行期间继续续租。
 *   4) 结果与证据先在本地暂存，回传失败在租约内重试；
 *      租约失效（409）就停手，绝不覆盖别人那次执行。
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_CONFIG_PATH = path.join(HERE, 'runner.config.json');
const STATE_PATH = path.join(HERE, '.runner-state.json');

const POLL_INTERVAL_MS = 5000;
const RENEW_INTERVAL_MS = 15000;

// ============================================================
// 工具
// ============================================================

function log(...args) {
  console.log(`[Runner ${new Date().toISOString().slice(11, 19)}]`, ...args);
}

function fail(msg) {
  console.error(`[Runner] ${msg}`);
  process.exitCode = 1;
  throw new Error(msg);
}

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function readJson(filePath, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (_) {
    return fallback;
  }
}

async function writeJson(filePath, value) {
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  // 凭据文件只给本用户读
  await fsp.writeFile(filePath, JSON.stringify(value, null, 2), { mode: 0o600 });
  try { await fsp.chmod(filePath, 0o600); } catch (_) { /* 非 POSIX 平台忽略 */ }
}

// ============================================================
// 配置与状态
// ============================================================

function loadConfig(configPath) {
  const file = configPath || DEFAULT_CONFIG_PATH;
  const cfg = readJson(file);
  if (!cfg) {
    fail(`找不到配置 ${file}。先执行 pair，或从 runner.config.example.json 复制一份。`);
  }
  if (!cfg.server) fail('配置缺少 server（中台地址，例如 https://qa.example.com）');
  if (!Array.isArray(cfg.suites) || !cfg.suites.length) fail('配置缺少 suites（至少一个套件）');
  for (const s of cfg.suites) {
    if (!s.id || !s.version) fail(`套件缺少 id 或 version：${JSON.stringify(s).slice(0, 120)}`);
    if (!Array.isArray(s.cases) || !s.cases.length) fail(`套件 ${s.id} 缺少 cases`);
  }
  return { ...cfg, configPath: file };
}

function loadState() {
  return readJson(STATE_PATH, null);
}

async function saveState(state) {
  await writeJson(STATE_PATH, state);
}

// ============================================================
// HTTP 客户端
// ============================================================

function createClient({ server, token }) {
  const base = String(server).replace(/\/+$/, '');

  async function call(method, urlPath, { body, headers } = {}) {
    const res = await fetch(`${base}${urlPath}`, {
      method,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body && !(body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}),
        ...(headers || {}),
      },
      body: body instanceof FormData ? body : (body ? JSON.stringify(body) : undefined),
    });
    const text = await res.text();
    let json = null;
    if (text) {
      try { json = JSON.parse(text); } catch (_) { json = { raw: text }; }
    }
    return { status: res.status, ok: res.ok, json };
  }

  // token 必须一起带出去：回传（multipart）走的是原生 fetch，
  // 需要在调用处自己拼 Authorization 头。只返回 call 会让那里拿不到凭据，
  // 拼出 `Bearer undefined` —— 现场表现是「领取正常、回传一直 401」。
  return { base, token, call };
}

// ============================================================
// pair：用一次性配对码换机器凭据
// ============================================================

async function cmdPair(argv) {
  const server = argv.server || argv.s;
  const code = argv.code || argv.c;
  const name = argv.name || os.hostname();
  if (!server || !code) {
    fail('用法：node runner/index.js pair --server https://qa.example.com --code ABCD1234 [--name 设备名]');
  }

  const configPath = argv.config || DEFAULT_CONFIG_PATH;
  const existing = readJson(configPath, null) || {};
  const suites = existing.suites || [];

  const client = createClient({ server, token: null });
  log(`向 ${server} 配对…`);
  const res = await client.call('POST', '/api/local-test/runners/pair', {
    body: {
      code: String(code).trim().toUpperCase(),
      name,
      platform: process.platform,
      arch: process.arch,
      runnerVersion: '1.0.0',
      capabilities: {
        testTypes: ['web'],
        browsers: ['chromium'],
        suites: suites.map((s) => ({ id: s.id, name: s.name || s.id, version: s.version })),
      },
    },
  });

  if (!res.ok) {
    fail(`配对失败（${res.status}）：${(res.json && (res.json.error || res.json.code)) || '未知错误'}`);
  }

  const state = {
    server: client.base,
    runnerId: res.json.runnerId,
    token: res.json.token,
    name: res.json.name,
    pairedAt: new Date().toISOString(),
    polling: res.json.polling,
  };
  await saveState(state);

  // 把 server 写进配置，后续 run 不用再传
  if (!existing.server) {
    await writeJson(configPath, { ...existing, server: client.base, suites });
  }

  log(`配对成功：设备 ${res.json.runnerId}（${res.json.name}）`);
  log(`凭据已保存到 ${STATE_PATH}（权限 600，请勿提交到版本库）`);
  log(suites.length
    ? `已登记套件：${suites.map((s) => `${s.id}@${s.version}`).join(', ')}`
    : `当前还没有套件。把套件写进 ${configPath} 的 suites 后再启动 run。`);
}

// ============================================================
// run：轮询领任务 → 执行 → 回传
// ============================================================

async function cmdRun(argv) {
  const config = loadConfig(argv.config);
  const state = loadState();
  if (!state || !state.token) fail('还没有配对。先执行 pair。');

  const client = createClient({ server: config.server || state.server, token: state.token });
  const suiteMap = new Map(config.suites.map((s) => [String(s.id), s]));
  const capabilities = {
    testTypes: ['web'],
    browsers: ['chromium'],
    suites: config.suites.map((s) => ({ id: s.id, name: s.name || s.id, version: s.version })),
  };

  log(`Runner 启动：${client.base} 设备 ${state.runnerId}`);
  log(`套件：${[...suiteMap.keys()].join(', ')}`);
  log(`轮询间隔 ${POLL_INTERVAL_MS}ms，执行中每 ${RENEW_INTERVAL_MS}ms 续租`);

  // 常驻循环：一次一单，串行
  for (;;) {
    let claim;
    try {
      claim = await client.call('POST', '/api/local-test/runner/claim', {
        body: { capabilities, runnerVersion: '1.0.0' },
      });
    } catch (e) {
      // 中台不可达：等下一轮，不要退出
      log(`领取失败（网络）：${e.message}；${POLL_INTERVAL_MS}ms 后重试`);
      await sleep(POLL_INTERVAL_MS);
      continue;
    }

    if (claim.status === 401) {
      fail('设备凭据已失效或被吊销，请重新 pair。');
    }
    if (claim.status === 204) {
      await sleep(POLL_INTERVAL_MS);
      continue;
    }
    if (!claim.ok) {
      log(`领取返回 ${claim.status}：${(claim.json && claim.json.error) || ''}；稍后重试`);
      await sleep(POLL_INTERVAL_MS);
      continue;
    }

    const job = claim.json;
    const suite = suiteMap.get(String(job.suiteId));
    if (!suite) {
      log(`收到未登记的套件 ${job.suiteId}@${job.suiteVersion}，按执行异常回传`);
      await submitErrorResult(client, job, `Runner 未登记套件 ${job.suiteId}`);
      continue;
    }
    if (String(suite.version) !== String(job.suiteVersion)) {
      log(`套件版本不匹配（本机 ${suite.version}，中台 ${job.suiteVersion}），按执行异常回传`);
      await submitErrorResult(client, job, `套件版本不匹配：本机 ${suite.version}，要求 ${job.suiteVersion}`);
      continue;
    }

    try {
      await executeJob({ client, job, suite });
    } catch (e) {
      log(`执行异常：${e.message}`);
      await submitErrorResult(client, job, e.message).catch((err) => {
        log(`异常结果也没能回传：${err.message}`);
      });
    }
  }
}

/**
 * 执行一单：启动浏览器、跑用例、续租、回传。
 *
 * 续租用独立定时器，而不是在每个步骤之间插入——单步可能卡很久（等待元素），
 * 靠步骤边界续租会在长等待里误过期。
 */
async function executeJob({ client, job, suite }) {
  const { loadPlaywright } = await loadExecutor();
  const playwright = loadPlaywright();
  if (!playwright) {
    await submitErrorResult(client, job, '本机缺少 Playwright，请重新安装 Runner（安装包内含依赖）');
    return;
  }

  log(`领取到任务 ${job.taskId}（运行 ${job.runId}），套件 ${job.suiteId}@${job.suiteVersion}`);

  let leaseAlive = true;
  let browser = null;
  const renewTimer = setInterval(async () => {
    if (!leaseAlive) return;
    try {
      const r = await client.call('POST', `/api/local-test/runner/runs/${job.runId}/renew`, {
        body: { leaseToken: job.leaseToken },
      });
      if (!r.ok) {
        leaseAlive = false;
        log(`续租被拒（${r.status} ${(r.json && r.json.code) || ''}），停止执行`);
        // 租约失效：关浏览器，让正在跑的用例尽快失败退出
        if (browser) await browser.close().catch(() => {});
      }
    } catch (e) {
      // 网络抖动不算租约失效，下一轮继续
      log(`续租网络异常：${e.message}`);
    }
  }, RENEW_INTERVAL_MS);

  const startedAt = new Date().toISOString();
  const evidenceFiles = [];
  let utrm = null;
  let executionError = null;

  try {
    /**
     * 浏览器启动。
     *
     * 套件可写 `"channel": "chrome"` 用本机已装的 Google Chrome：
     *   - 办公网限制下载时不必再拉 ~200MB 的 Chromium（方案第二节的离线场景）；
     *   - 也可以用来验证「真实用户浏览器」下的表现。
     * 不写 channel 时用 Playwright 自带的 Chromium（首次启动自动准备）。
     */
    browser = await playwright.chromium.launch({
      headless: suite.headless !== false,
      ...(suite.channel ? { channel: String(suite.channel) } : {}),
    });
  } catch (e) {
    executionError = `浏览器启动失败：${e.message}`;
    clearInterval(renewTimer);
    await submitErrorResult(client, job, executionError);
    return;
  }

  const testcases = [];
  try {
    const context = await browser.newContext({
      viewport: suite.viewport || { width: 1280, height: 720 },
      ignoreHTTPSErrors: true,
    });
    context.setDefaultTimeout(suite.timeout || 15000);

    const vars = { ...(suite.vars || {}) };
    for (const [i, c] of suite.cases.entries()) {
      if (!leaseAlive) break;
      const result = await runCase({ context, suite, rawCase: c, index: i, evidenceFiles });
      testcases.push(result);
      log(`${result.status === 'passed' ? 'PASS' : 'FAIL'} ${result.name}${result.error ? ` :: ${result.error}` : ''}`);
      if (result.status === 'failed' && suite.stopOnFail) break;
    }
    await context.close();
  } catch (e) {
    executionError = `执行过程异常：${e.message}`;
  } finally {
    clearInterval(renewTimer);
    if (browser) await browser.close().catch(() => {});
  }

  const summary = {
    total: testcases.length,
    passed: testcases.filter((t) => t.status === 'passed').length,
    failed: testcases.filter((t) => t.status === 'failed').length,
    skipped: testcases.filter((t) => t.status === 'skipped').length,
    duration: testcases.reduce((s, t) => s + (t.duration || 0), 0),
  };
  utrm = {
    tool: 'local-runner',
    timestamp: new Date().toISOString(),
    suite: { id: suite.id, version: suite.version },
    summary,
    testcases,
  };

  // 日志文件也算证据：失败时用户打开就能看到逐条输出
  const logPath = path.join(os.tmpdir(), `local-runner-${job.runId}.log`);
  await fsp.writeFile(logPath, [
    `运行 ${job.runId} · 任务 ${job.taskId}`,
    `套件 ${suite.id}@${suite.version}`,
    `开始 ${startedAt}`,
    `结束 ${new Date().toISOString()}`,
    `结果 共${summary.total} 通过${summary.passed} 失败${summary.failed} 跳过${summary.skipped}`,
    executionError ? `执行异常 ${executionError}` : '',
    '',
    ...testcases.map((t) => `[${t.status}] ${t.name} (${t.duration}ms)${t.error ? ` :: ${t.error}` : ''}`),
  ].filter(Boolean).join('\n'), 'utf8');
  evidenceFiles.push(logPath);

  await submitResult({ client, job, utrm, executionError, evidenceFiles });
}

/**
 * 单个用例执行。
 *
 * 复用平台的步骤语义（goto/click/fill/expectText…），但不 import 平台的执行器：
 * 安装包只带 Runner 与 Playwright，不能依赖仓库内其它目录。
 * 步骤实现保持与 qclaw-skills/ui-direct-invoker 同名同参，套件可以直接复用。
 */
async function runCase({ context, suite, rawCase, index, evidenceFiles }) {
  const started = Date.now();
  const name = rawCase.name || `case-${index + 1}`;
  const steps = Array.isArray(rawCase.steps) ? rawCase.steps : [];
  const page = await context.newPage();
  page.setDefaultTimeout(suite.timeout || 15000);

  let errorMsg = null;
  const executed = [];
  try {
    for (const [i, step] of steps.entries()) {
      const r = await runStep(page, step, { baseUrl: suite.baseUrl, vars: suite.vars || {} });
      executed.push({ step: i + 1, action: step.action || step.type, ok: r.ok, detail: r.detail, error: r.error });
      if (!r.ok) {
        errorMsg = `步骤 ${i + 1}（${step.action || step.type}）${r.error}`;
        break;
      }
    }
  } catch (e) {
    errorMsg = `未捕获异常：${e.message}`;
  }

  let screenshot = null;
  if (errorMsg && suite.screenshotOnFail !== false) {
    try {
      const shotPath = path.join(os.tmpdir(), `local-runner-${Date.now()}-case-${index + 1}.png`);
      await page.screenshot({ path: shotPath, fullPage: true });
      evidenceFiles.push(shotPath);
      screenshot = path.basename(shotPath);
    } catch (_) { /* 截图失败不影响结果 */ }
  }

  const url = (() => { try { return page.url(); } catch (_) { return null; } })();
  await page.close().catch(() => {});

  return {
    name,
    status: errorMsg ? 'failed' : 'passed',
    duration: Date.now() - started,
    error: errorMsg,
    steps: executed,
    screenshot,
    url,
  };
}

async function runStep(page, rawStep, ctx) {
  const step = renderTemplate(rawStep || {}, ctx.vars);
  const action = String(step.action || step.type || '').toLowerCase();
  const timeout = step.timeout || 15000;
  const sel = step.selector || step.target || step.locator;
  const url = (u) => joinUrl(ctx.baseUrl, u);

  const need = (names) => {
    for (const n of names) {
      if (step[n] === undefined || step[n] === null || step[n] === '') return `缺少参数 ${n}`;
    }
    return null;
  };

  try {
    switch (action) {
      case 'goto':
      case 'navigate': {
        const miss = need(['url']); if (miss) return { ok: false, error: miss };
        await page.goto(url(step.url), { waitUntil: step.waitUntil || 'domcontentloaded', timeout });
        return { ok: true, detail: `goto ${url(step.url)}` };
      }
      case 'click': {
        const miss = need(['selector']); if (miss) return { ok: false, error: miss };
        await page.click(sel, { timeout });
        return { ok: true, detail: `click ${sel}` };
      }
      case 'fill': {
        const miss = need(['selector', 'value']); if (miss) return { ok: false, error: miss };
        await page.fill(sel, String(step.value), { timeout });
        return { ok: true, detail: `fill ${sel}` };
      }
      case 'type': {
        const miss = need(['selector', 'value']); if (miss) return { ok: false, error: miss };
        await page.type(sel, String(step.value), { delay: step.delay || 0, timeout });
        return { ok: true, detail: `type ${sel}` };
      }
      case 'press': {
        const key = step.key || step.value;
        if (!key) return { ok: false, error: '缺少参数 key' };
        if (sel) await page.press(sel, key, { timeout });
        else await page.keyboard.press(key);
        return { ok: true, detail: `press ${key}` };
      }
      case 'select': {
        const miss = need(['selector', 'value']); if (miss) return { ok: false, error: miss };
        await page.selectOption(sel, String(step.value), { timeout });
        return { ok: true, detail: `select ${sel}` };
      }
      case 'wait': {
        await page.waitForTimeout(Number(step.ms || step.value || 1000));
        return { ok: true, detail: `wait ${step.ms || step.value || 1000}ms` };
      }
      case 'waitfor': {
        const miss = need(['selector']); if (miss) return { ok: false, error: miss };
        await page.waitForSelector(sel, { state: step.state || 'visible', timeout });
        return { ok: true, detail: `waitFor ${sel}` };
      }
      case 'reload': {
        await page.reload({ waitUntil: 'domcontentloaded', timeout });
        return { ok: true, detail: 'reload' };
      }
      case 'expecttext':
      case 'expect_text': {
        const miss = need(['selector']); if (miss) return { ok: false, error: miss };
        const actual = ((await page.textContent(sel, { timeout })) || '').trim();
        const want = String(step.text !== undefined ? step.text : step.value || '');
        const hit = step.contains === false ? actual === want : actual.includes(want);
        if (!hit) {
          return { ok: false, error: `文本断言失败：期望${step.contains === false ? '等于' : '包含'} "${want}"，实际 "${actual.slice(0, 300)}"` };
        }
        return { ok: true, detail: `expectText ${sel}` };
      }
      case 'expectvisible': {
        const miss = need(['selector']); if (miss) return { ok: false, error: miss };
        if (!(await page.isVisible(sel))) return { ok: false, error: `元素不可见：${sel}` };
        return { ok: true, detail: `expectVisible ${sel}` };
      }
      case 'expecthidden': {
        const miss = need(['selector']); if (miss) return { ok: false, error: miss };
        if (await page.isVisible(sel)) return { ok: false, error: `元素仍然可见：${sel}` };
        return { ok: true, detail: `expectHidden ${sel}` };
      }
      case 'expecturl': {
        const miss = need(['url']); if (miss) return { ok: false, error: miss };
        const want = String(step.url);
        const actual = page.url();
        if (!actual.includes(want)) return { ok: false, error: `URL 断言失败：期望包含 "${want}"，实际 "${actual}"` };
        return { ok: true, detail: `expectUrl ${want}` };
      }
      case 'expecttitle': {
        const want = String(step.text !== undefined ? step.text : step.value || '');
        const actual = await page.title();
        if (!actual.includes(want)) return { ok: false, error: `标题断言失败：期望包含 "${want}"，实际 "${actual}"` };
        return { ok: true, detail: `expectTitle ${want}` };
      }
      case 'expectcount': {
        const miss = need(['selector']); if (miss) return { ok: false, error: miss };
        const n = await page.locator(sel).count();
        const want = Number(step.count !== undefined ? step.count : step.value);
        if (n !== want) return { ok: false, error: `数量断言失败：期望 ${want}，实际 ${n}` };
        return { ok: true, detail: `expectCount ${sel}=${want}` };
      }
      case 'screenshot': {
        const p = path.join(os.tmpdir(), `local-runner-${Date.now()}-${String(step.name || 'shot').replace(/[^\w.-]+/g, '_')}.png`);
        await page.screenshot({ path: p, fullPage: !!step.fullPage });
        return { ok: true, detail: 'screenshot' };
      }
      default:
        return { ok: false, error: `不支持的步骤类型：${action}` };
    }
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

function joinUrl(baseUrl, u) {
  const s = String(u || '');
  if (/^https?:\/\//i.test(s) || s.startsWith('data:') || s.startsWith('file://')) return s;
  if (!baseUrl) return s;
  return String(baseUrl).replace(/\/+$/, '') + (s.startsWith('/') ? s : `/${s}`);
}

function renderTemplate(value, vars) {
  if (typeof value === 'string') {
    return value.replace(/\{\{\s*([\w.$-]+)\s*\}\}/g, (m, key) => {
      const v = vars[key];
      return v === undefined || v === null ? m : String(v);
    });
  }
  if (Array.isArray(value)) return value.map((v) => renderTemplate(v, vars));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = renderTemplate(v, vars);
    return out;
  }
  return value;
}

// ============================================================
// 回传
// ============================================================

async function submitResult({ client, job, utrm, executionError, evidenceFiles }) {
  const form = new FormData();
  const evidence = [];
  for (const p of evidenceFiles) {
    const name = path.basename(p);
    const digest = sha256File(p);
    evidence.push({ name, sha256: digest });
    form.append('files', new Blob([await fsp.readFile(p)], { type: guessMime(name) }), name);
  }
  form.append('result', JSON.stringify({
    attemptId: job.attemptId,
    leaseToken: job.leaseToken,
    utrm,
    executionError: executionError || null,
    evidence,
    startedAt: utrm.timestamp,
    finishedAt: new Date().toISOString(),
  }));

  // 回传重试：网络错误退避重试；409（租约失效/结果冲突）立即停手
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const res = await fetch(`${client.base}/api/local-test/runner/runs/${job.runId}/result`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${client.token}` },
        body: form,
      });
      const text = await res.text();
      let json = null;
      try { json = text ? JSON.parse(text) : null; } catch (_) { json = { raw: text }; }

      if (res.ok) {
        log(`回传成功：${(json && (json.verdictLabel || json.verdict)) || '已确认'}`);
        return;
      }
      if (res.status === 409 || res.status === 410) {
        log(`回传被拒（${res.status} ${(json && json.code) || ''}）：${(json && json.error) || ''}；不再重试`);
        return;
      }
      log(`回传失败 ${res.status}：${(json && json.error) || ''}（第 ${attempt} 次）`);
    } catch (e) {
      log(`回传网络异常：${e.message}（第 ${attempt} 次）`);
    }
    if (attempt < 3) await sleep(2000 * attempt);
  }
  log(`回传最终失败，本地证据保留在临时目录，可手工补传`);
}

async function submitErrorResult(client, job, message) {
  const form = new FormData();
  form.append('result', JSON.stringify({
    attemptId: job.attemptId,
    leaseToken: job.leaseToken,
    utrm: { tool: 'local-runner', timestamp: new Date().toISOString(), summary: { total: 0, passed: 0, failed: 0, skipped: 0, duration: 0 }, testcases: [] },
    executionError: message,
    evidence: [],
  }));
  const res = await fetch(`${client.base}/api/local-test/runner/runs/${job.runId}/result`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${client.token}` },
    body: form,
  });
  if (!res.ok) {
    const text = await res.text();
    log(`异常结果回传失败 ${res.status}：${text.slice(0, 300)}`);
  }
}

function guessMime(name) {
  if (/\.png$/i.test(name)) return 'image/png';
  if (/\.jpe?g$/i.test(name)) return 'image/jpeg';
  if (/\.webp$/i.test(name)) return 'image/webp';
  if (/\.json$/i.test(name)) return 'application/json';
  return 'text/plain';
}

/**
 * Playwright 解析。
 *
 * 两条路径：
 *   1) 安装包场景：依赖就在本目录 node_modules，`import('playwright')` 直接可用；
 *   2) 开发态：仓库只把 playwright 装在 backend/ 下，本目录没有。
 *      这时不能用 `import('<abs dir>')` —— ESM 不支持目录导入，
 *      会抛 ERR_UNSUPPORTED_DIR_IMPORT 并被当成「缺 Playwright」，
 *      现场表现是任务全部「执行异常：本机缺少 Playwright」。
 *      必须走 createRequire，按包名解析。
 */
async function loadExecutor() {
  try {
    const pw = await import('playwright');
    return { loadPlaywright: () => pw };
  } catch (_) { /* 继续尝试开发态路径 */ }

  const { createRequire } = await import('node:module');
  const candidates = [
    path.join(HERE, 'package.json'),
    path.join(HERE, '..', 'backend', 'package.json'),
    path.join(process.cwd(), 'package.json'),
  ];
  for (const pkg of candidates) {
    try {
      const req = createRequire(pkg);
      // 必须在这里真解析一次：createRequire 本身不失败，
      // 失败发生在 req('playwright')，只包住 createRequire 会把错误漏到执行期。
      const pw = req('playwright');
      return { loadPlaywright: () => pw };
    } catch (_) { /* 试下一个 */ }
  }
  return { loadPlaywright: () => null };
}

// ============================================================
// status
// ============================================================

async function cmdStatus(argv) {
  const state = loadState();
  if (!state) fail('还没有配对。先执行 pair。');
  const config = readJson(argv.config || DEFAULT_CONFIG_PATH, { suites: [] });
  const client = createClient({ server: config.server || state.server, token: state.token });
  log(`中台 ${client.base}`);
  log(`设备 ${state.runnerId}（${state.name || '未命名'}）配对于 ${state.pairedAt}`);
  const res = await client.call('GET', '/api/local-test/runners').catch((e) => ({ ok: false, status: 0, json: { error: e.message } }));
  if (!res.ok) {
    log(`查询设备失败 ${res.status}：${(res.json && res.json.error) || ''}`);
    return;
  }
  const me = (res.json.runners || []).find((r) => r.id === state.runnerId);
  log(me ? `设备状态 ${me.status}，${me.online ? '在线' : '离线'}，最近心跳 ${me.lastSeenAt || '无'}` : '中台上找不到该设备（可能已被吊销）');
  log(`本地套件：${(config.suites || []).map((s) => `${s.id}@${s.version}`).join(', ') || '无'}`);
}

// ============================================================
// 入口
// ============================================================

function parseArgv(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i].startsWith('--')) {
      const key = argv[i].slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) { out[key] = next; i += 1; }
      else out[key] = true;
    }
  }
  return out;
}

const [, , cmd, ...rest] = process.argv;
const argv = parseArgv(rest);

const commands = { pair: cmdPair, run: cmdRun, status: cmdStatus };
if (!commands[cmd]) {
  console.error(`用法：node runner/index.js <pair|run|status> [选项]`);
  process.exit(1);
}
commands[cmd](argv).catch((e) => {
  console.error(`[Runner] ${e.message}`);
  process.exit(1);
});
