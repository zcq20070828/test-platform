/**
 * 本机执行协议（纯函数，无 IO）
 *
 * 放在这里的都是「必须能被确定性判定」的规则：
 *   - UTRM 怎么校验、怎么算通过/失败/跳过
 *   - 结果摘要怎么算（决定重复回传是幂等还是冲突）
 *   - 证据文件怎么验类型、怎么算摘要
 *   - 任务结论怎么由「执行状态 + 断言结论」推导
 *
 * 为什么不塞进 server.js：这些规则要能被单元测试直接 import 验证，
 * 而不是靠 grep 源码文本。server.js 已两万四千行，再往里堆只会更难测。
 */

import crypto from 'node:crypto';

/** 证据文件类型白名单：只收这些，避免把可执行文件混进证据目录 */
export const EVIDENCE_RULES = [
  { kind: 'screenshot', re: /\.(png|jpe?g|webp)$/i, maxBytes: 25 * 1024 * 1024 },
  { kind: 'log', re: /\.(log|txt)$/i, maxBytes: 10 * 1024 * 1024 },
  { kind: 'utrm', re: /\.json$/i, maxBytes: 20 * 1024 * 1024 },
];

/** 单次回传证据总量上限（与 nginx client_max_body_size 50m 同口径） */
export const MAX_TOTAL_EVIDENCE_BYTES = 45 * 1024 * 1024;

/**
 * 校验并归一化 UTRM。
 *
 * 只信任结构，不信任 Runner 报上来的 summary：
 * 方案第五节要求「按 UTRM 的逐条用例计算通过、失败和跳过数」。
 * 如果直接采信汇总字段，一个把 failed 写成 0 的 Runner 就能让失败任务显示通过。
 *
 * @returns {{ok:true, testcases:Array, summary:object} | {ok:false, code:string, message:string}}
 */
export function normalizeUtrm(raw) {
  if (raw == null) return { ok: false, code: 'MISSING_UTRM', message: '结果缺少 UTRM' };
  let doc = raw;
  if (typeof raw === 'string') {
    try { doc = JSON.parse(raw); }
    catch (_) { return { ok: false, code: 'UTRM_NOT_JSON', message: 'UTRM 不是合法 JSON' }; }
  }
  if (!doc || typeof doc !== 'object') {
    return { ok: false, code: 'UTRM_INVALID', message: 'UTRM 必须是对象' };
  }
  if (!Array.isArray(doc.testcases)) {
    return { ok: false, code: 'UTRM_NO_TESTCASES', message: 'UTRM 缺少 testcases 数组' };
  }

  const allowed = new Set(['passed', 'failed', 'skipped']);
  const testcases = doc.testcases.map((tc, i) => {
    const status = allowed.has(String(tc && tc.status)) ? String(tc.status) : 'failed';
    return {
      name: String((tc && (tc.name || tc.title)) || `case-${i + 1}`).slice(0, 500),
      status,
      duration: Number.isFinite(Number(tc && tc.duration)) ? Number(tc.duration) : 0,
      error: tc && tc.error ? String(tc.error).slice(0, 4000) : null,
      // 步骤明细保留（失败定位要用），但限长避免单条用例撑爆 longtext
      steps: Array.isArray(tc && tc.steps) ? tc.steps.slice(0, 200) : undefined,
      screenshot: tc && tc.screenshot ? String(tc.screenshot).slice(0, 500) : null,
      url: tc && tc.url ? String(tc.url).slice(0, 2000) : null,
    };
  });

  const summary = {
    total: testcases.length,
    passed: testcases.filter((t) => t.status === 'passed').length,
    failed: testcases.filter((t) => t.status === 'failed').length,
    skipped: testcases.filter((t) => t.status === 'skipped').length,
    duration: testcases.reduce((s, t) => s + (t.duration || 0), 0),
  };

  return { ok: true, testcases, summary, utrm: { ...doc, testcases, summary } };
}

/**
 * 断言结论。
 *
 * 方案第五节把「执行状态」和「断言结论」分开：
 *   passed    有断言失败 → 应用不符合预期，但流程正常跑完了
 *   failed    用例跑完了且有失败
 *   skipped   全部跳过（没验证任何东西，不能算通过）
 *   error     环境不可用 / 没执行任何用例 / Runner 报执行异常
 *
 * 顺序很重要：执行异常优先于用例结论——浏览器都没起来时，
 * 「0 条失败」不代表通过。
 */
export function computeVerdict({ summary, executionError, testcaseCount }) {
  if (executionError) return 'error';
  const total = testcaseCount == null ? (summary && summary.total) || 0 : testcaseCount;
  if (!total) return 'error';
  if (summary.failed > 0) return 'failed';
  if (summary.passed === 0 && summary.skipped > 0) return 'skipped';
  if (summary.passed === 0 && summary.skipped === 0) return 'error';
  return 'passed';
}

/**
 * 结果摘要：重复回传「一致则幂等、冲突则拒绝」的判据。
 *
 * 只取会影响结论的字段——用例名、状态、错误、执行异常。
 * 不取 duration / 时间戳：同一份结果重传两次，耗时字段常有毫秒级差异，
 * 把它们算进摘要会让幂等永远不成立。
 */
export function computeResultDigest({ testcases, error }) {
  const canonical = JSON.stringify({
    error: error || null,
    testcases: (testcases || []).map((t) => ({ name: t.name, status: t.status, error: t.error || null })),
  });
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

/** 证据清单摘要：按「文件名 + sha256」排序后哈希，与上传顺序无关 */
export function computeEvidenceDigest(files) {
  const list = (files || [])
    .map((f) => ({ name: String(f.name || f.fileName || ''), sha: String(f.sha256 || '') }))
    .sort((a, b) => (a.name + a.sha).localeCompare(b.name + b.sha));
  return crypto.createHash('sha256').update(JSON.stringify(list)).digest('hex');
}

export function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/**
 * 证据文件准入：返回 { ok, kind, reason }。
 * 用扩展名判定类型（下载时按扩展名给 Content-Type，类型判错会导致图片预览失败）。
 */
export function classifyEvidence(fileName, size) {
  const name = String(fileName || '');
  const bytes = Number(size) || 0;
  const rule = EVIDENCE_RULES.find((r) => r.re.test(name));
  if (!rule) return { ok: false, reason: `不支持的文件类型：${name}` };
  if (bytes <= 0) return { ok: false, reason: `空文件：${name}` };
  if (bytes > rule.maxBytes) {
    return { ok: false, reason: `${name} 超过 ${Math.round(rule.maxBytes / 1024 / 1024)}MB 上限` };
  }
  return { ok: true, kind: rule.kind };
}

/** 由文件名推导证据在任务里的展示名（避免同名覆盖） */
export function evidenceDisplayName(kind, fileName, index) {
  const base = String(fileName || '').split(/[\\/]/).pop() || `${kind}-${index}`;
  return `${String(index + 1).padStart(2, '0')}-${base}`;
}

/**
 * 任务状态：执行状态与断言结论分开（方案第五节）。
 *
 *   跑完（不管断言通过与否）→ completed，断言结论放 verdict
 *   执行异常（浏览器缺失 / 目标不可达 / 全部跳过）→ failed
 *
 * 这样「已完成 · 用例失败」才能显示出来，附件也能下载；
 * 而「执行异常」走失败通道并带上具体原因。
 */
export function taskStatusFor({ verdict, executionError }) {
  if (executionError) return 'failed';
  if (verdict === 'error') return 'failed';
  return 'completed';
}

/** 断言结论的中文标签（后端与前端共用一套措辞） */
export function verdictLabel(verdict, summary) {
  if (verdict === 'passed') return '已完成 · 全部通过';
  if (verdict === 'failed') {
    const failed = summary && summary.failed ? `（${summary.failed} 条失败）` : '';
    return `已完成 · 用例失败${failed}`;
  }
  if (verdict === 'skipped') return '已完成 · 全部跳过（未验证任何用例）';
  return '执行异常';
}

/**
 * 生成任务正文（result）。
 *
 * 用确定性模板而不是让模型总结：本机执行的结果本来就结构化，
 * 再让 LLM 复述一遍既慢又可能改数字。
 */
export function buildTaskResultMarkdown({ run, runner, utrm, summary, verdict, evidenceNames }) {
  const lines = [];
  const label = verdictLabel(verdict, summary);
  lines.push(`# 本机执行结果 · ${label}`);
  lines.push('');
  lines.push('| 项 | 值 |');
  lines.push('| --- | --- |');
  lines.push(`| 运行 ID | ${run.id} |`);
  lines.push(`| 设备 | ${runner && runner.name ? runner.name : run.runnerId} |`);
  lines.push(`| 套件 | ${run.suiteId} @ ${run.suiteVersion} |`);
  lines.push(`| 用例 | 共 ${summary.total} · 通过 ${summary.passed} · 失败 ${summary.failed} · 跳过 ${summary.skipped} |`);
  lines.push(`| 耗时 | ${(summary.duration / 1000).toFixed(1)} 秒 |`);
  if (run.startedAt) lines.push(`| 开始 | ${run.startedAt} |`);
  if (run.finishedAt) lines.push(`| 结束 | ${run.finishedAt} |`);
  lines.push('');

  if (summary.failed > 0) {
    lines.push('## 失败用例');
    lines.push('');
    for (const tc of utrm.testcases.filter((t) => t.status === 'failed')) {
      lines.push(`- **${tc.name}**：${tc.error || '断言失败'}`);
    }
    lines.push('');
  }
  if (summary.skipped > 0) {
    lines.push('## 跳过用例');
    lines.push('');
    for (const tc of utrm.testcases.filter((t) => t.status === 'skipped')) {
      lines.push(`- ${tc.name}${tc.error ? `：${tc.error}` : ''}`);
    }
    lines.push('');
  }
  if (evidenceNames && evidenceNames.length) {
    lines.push('## 证据文件');
    lines.push('');
    for (const n of evidenceNames) lines.push(`- ${n}`);
    lines.push('');
  }
  return lines.join('\n');
}

/** 运行状态的中文标签（任务详情与前端共用） */
export const RUN_STATUS_LABELS = {
  queued: '等待领取',
  claimed: '已被本机领取',
  running: '执行中',
  completed: '已完成',
  failed: '执行失败',
  interrupted: '执行中断',
};

export function isTerminalRunStatus(status) {
  return status === 'completed' || status === 'failed' || status === 'interrupted';
}
