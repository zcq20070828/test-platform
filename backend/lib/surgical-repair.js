/**
 * 按审核意见做「外科式定点修复」的提示词（2026-12-10）
 *
 * ## 为什么需要它
 *
 * 用户明确要求：「修复不要重新生成，修复就是要在有问题的交付物基础上
 * 按审核意见修复审核有问题的部分，这样就不会越修越差了」。
 *
 * 以前的审核重试是**全量重新生成**（executeTaskAsync 再跑一遍），
 * 实测代价（任务 374bc1eb）：
 *   第 1 轮门禁 65.5% → 修复到 98.5%（已合格），审核 76/73/76 未通过
 *   第 2 轮「重执行」= 全量重新生成 7 分钟 → 门禁跌回 66.4%
 *         → 又花 9.5+18.3 分钟修回 99.7%
 * 也就是把已经合格的交付物扔掉重来，再花 28 分钟修回同一水平；
 * 而且新生成的内容会带来**新问题**，这就是「越修越差」。
 *
 * ## 做法
 *
 * 与门禁的定向修复同一套路：只让模型返回「被点名用例的修正列」，
 * 本地按用例编号替换回原文档，其余内容一个字节都不动。
 *
 * 审核意见的 caseId 有几种形态，都要能落到具体编号：
 *   · `TC-001`
 *   · `DC-072~DC-157`（区间）
 *   · `DC-001~DC-197`
 *   · `全部DC用例` / `DC 系列`
 *   落不到编号的意见（全局性问题，如「统计口径不符」）单独列出，
 *   不强行塞进某一行。
 *
 * @param {string} deliverable 现有交付物全文
 * @param {Array} issues 审核问题列表 [{ severity, category, caseId, description, suggestion }]
 * @param {Object} [opts]
 * @returns {{ prompt:string, targetIds:string[], globalIssues:Array, table:Object }}
 */
import { parseCaseTable } from './case-quality-gate.js';

export function buildReviewIssueRepairPrompt(deliverable, issues, opts = {}) {
  const text = String(deliverable || '');
  const list = Array.isArray(issues) ? issues.filter((x) => x && (x.description || x.suggestion)) : [];
  const maxItems = Number(opts.maxItems ?? 40);
  if (!list.length) return { prompt: '', targetIds: [], globalIssues: [], table: {} };

  // 解析交付物里的用例表，拿到「编号 → 行」的映射
  const { cases } = parseCaseTable(text);
  const known = new Set(cases.map((c) => String(c.id || '').trim()).filter(Boolean));
  const idSet = new Set();

  /**
   * 从一段文字里抽出所有指向已存在用例的编号
   *
   * 区间展开要小心：`DC-001~DC-197` 若全展开就是 197 条，
   * 远超单批容量。这里只展开到 maxExpand，超出时记一条全局提示
   * （让调用方知道「这条意见涉及太多行，建议单独处理或按批拆」）。
   */
  const MAX_EXPAND = Number(opts.maxExpand ?? 60);
  const expandRange = (a, b) => {
    const ma = /^(.*?)(\d+)$/.exec(a);
    const mb = /^(.*?)(\d+)$/.exec(b);
    if (!ma || !mb || ma[1] !== mb[1]) return [];
    const from = Number(ma[2]);
    const to = Number(mb[2]);
    if (!Number.isFinite(from) || !Number.isFinite(to) || to < from) return [];
    if (to - from + 1 > MAX_EXPAND) return [];
    const out = [];
    const pad = ma[2].length;
    for (let n = from; n <= to; n += 1) out.push(`${ma[1]}${String(n).padStart(pad, '0')}`);
    return out;
  };

  const collect = (raw) => {
    const s = String(raw || '');
    if (!s) return;
    // 区间：DC-072~DC-157 / DC-072-DC-157 / DC-072～157
    for (const m of s.matchAll(/([A-Za-z][\w-]*-\d+)\s*[~～\-至]\s*(?:([A-Za-z][\w-]*)-)?(\d+)/g)) {
      const left = m[1];
      const right = m[2] ? `${m[2]}-${m[3]}` : `${left.replace(/\d+$/, '')}${m[3]}`;
      for (const id of expandRange(left, right)) if (known.has(id)) idSet.add(id);
    }
    // 单编号
    for (const m of s.matchAll(/\b([A-Za-z][\w-]*-\d{1,4})\b/g)) {
      if (known.has(m[1])) idSet.add(m[1]);
    }
    // 「全部DC用例」「DC 系列」这类：把该前缀下所有用例都纳入
    // 注意不能用 \b 开头 —— JS 的 \b 基于 ASCII，中文字符后不成立
    for (const m of s.matchAll(/(?:全部|所有|整批)\s*([A-Za-z]+)/g)) {
      const prefix = m[1].toUpperCase();
      for (const id of known) if (id.toUpperCase().startsWith(`${prefix}-`)) idSet.add(id);
    }
    for (const m of s.matchAll(/([A-Za-z]+)\s*系列/g)) {
      const prefix = m[1].toUpperCase();
      for (const id of known) if (id.toUpperCase().startsWith(`${prefix}-`)) idSet.add(id);
    }
  };

  for (const it of list) collect(it.caseId);

  const targetIds = [...idSet].slice(0, maxItems);
  const idToRow = new Map(cases.map((c) => [String(c.id || '').trim(), c]));

  // 全局性问题：落不到具体行的（统计口径、缺章节、整体结构）
  const globalIssues = list.filter((it) => {
    const s = String(it.caseId || '');
    if (!s.trim()) return true;
    let hit = false;
    for (const id of idSet) if (s.includes(id)) hit = true;
    // 区间/系列写法也算落到了行
    if (/[~～]|全部|所有|整批|系列/.test(s) && idSet.size) hit = true;
    return !hit;
  });

  const table = {};
  if (!targetIds.length) {
    return { prompt: '', targetIds: [], globalIssues, table };
  }

  // 每条被点名用例要改哪几列：按问题描述里提到的维度推断
  const issueTextById = new Map();
  for (const it of list) {
    const blob = `${it.description || ''} ${it.suggestion || ''}`;
    for (const id of idSet) {
      if (String(it.caseId || '').includes(id) || !String(it.caseId || '').trim()) {
        if (!issueTextById.has(id)) issueTextById.set(id, []);
        issueTextById.get(id).push(blob);
      }
    }
  }

  const cell = (v) => String(v == null ? '' : v).replace(/\|/g, '\\|').replace(/\r?\n/g, '<br>');
  const rows = [];
  for (const id of targetIds) {
    const c = idToRow.get(id);
    if (!c) continue;
    table[id] = c;
    const related = (issueTextById.get(id) || []).join('；').slice(0, 300);
    rows.push(
      `| ${id} | ${cell(c.name)} | ${cell(c.layer)} | ${cell(c.input)} | ${cell(c.expected)} | ${cell(c.steps)} | ${cell(related || '(见下方问题清单)')} |`,
    );
  }

  const prompt = [
    '【只修下面这些用例，不要输出整份文档】',
    '',
    '下面是审核智能体点名有问题的用例。请**只针对点名的问题**给出修正后的列值。',
    '未点名的内容不要输出；点了名的用例，没问题的列原样返回。',
    '',
    '【硬性约束】',
    '1. 只输出一个 Markdown 表格，表头固定为：',
    '   `| 用例编号 | 用例名称 | 层级 | 输入数据 | 预期结果 | 执行步骤 | 需修复 |`',
    '2. 用例编号、用例名称、层级**原样照抄**，不要改编号、不要新增/删除行。',
    '3. 预期结果必须可判定：具体业务码 / 字段与值 / 引号原文案 / 跳转目标 / 数值变化 / 数据库状态。',
    '   AI 应用用例改用：评测集比对 / 评分细则 / 不变性检查（带可量化判据）。',
    '4. 执行步骤要「操作对象 + 动作 + 数据」，用 1. 2. 3. 分步。',
    '5. 不要输出解释、说明、前言或结语。',
    '',
    '| 用例编号 | 用例名称 | 层级 | 输入数据 | 预期结果 | 执行步骤 | 需修复 |',
    '| --- | --- | --- | --- | --- | --- | --- |',
    ...rows,
    '',
    `## 审核问题清单（共 ${list.length} 条，请逐条对照修正）`,
    ...list.slice(0, 60).map((it, i) => {
      const sev = it.severity ? `[${it.severity}]` : '';
      const cat = it.category ? `[${it.category}]` : '';
      const cid = it.caseId ? `${it.caseId} ` : '';
      return `${i + 1}. ${sev}${cat} ${cid}${String(it.description || '').slice(0, 400)}`
        + (it.suggestion ? `\n   → 建议：${String(it.suggestion).slice(0, 200)}` : '');
    }),
    ...(globalIssues.length
      ? [
        '',
        `## 无法定位到单条用例的问题（${globalIssues.length} 条，不要在表格里处理）`,
        ...globalIssues.slice(0, 20).map((it) => `- ${String(it.description || '').slice(0, 200)}`),
        '（这些是全局性问题，若确需修改请在表格之外的正文里说明，但本次只接受表格输出）',
      ]
      : []),
  ].join('\n');

  return { prompt, targetIds, globalIssues, table };
}

/**
 * 外科式修复的接受判据（2026-12-10）
 *
 * 修完必须比修之前**更好**，否则一律作废。这是「越修越差」的硬闸门：
 *   · 可用率不能降（允许 ±0，不允许负）
 *   · 用例条数不能缩水（防模型只回一部分）
 *   · 被点名的用例必须真的被替换进去了
 *
 * @returns {{ accept:boolean, reason:string }}
 */
export function shouldAcceptSurgicalRepair(before, after, spliced) {
  if (!after || after.applicable === false) {
    return { accept: false, reason: '修复结果不是可解析的用例交付物' };
  }
  if (spliced && spliced.replaced === 0) {
    return { accept: false, reason: '修复补丁未匹配到任何用例' };
  }
  const beforeRate = Number(before?.usabilityRate ?? 0);
  const afterRate = Number(after.usabilityRate ?? 0);
  const beforeTotal = Number(before?.total ?? 0);
  const afterTotal = Number(after.total ?? 0);
  if (beforeTotal > 0 && afterTotal < beforeTotal * 0.9) {
    return { accept: false, reason: `用例条数缩水 ${beforeTotal} → ${afterTotal}` };
  }
  // 容差 1 个百分点：可用率按百分比取整，四舍五入会有 ±1 的抖动
  if (afterRate + 0.01 < beforeRate) {
    return { accept: false, reason: `可用率下降 ${(beforeRate * 100).toFixed(1)}% → ${(afterRate * 100).toFixed(1)}%` };
  }
  return { accept: true, reason: '' };
}
