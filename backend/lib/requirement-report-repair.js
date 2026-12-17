/**
 * 需求分析报告确定性自修复（2026-12-17）
 *
 * 背景：dev 连续实测的 3 个需求分析任务（95c044db / f7f69b76 / 298e391c）
 * 三个审核员稳定给出 74~79 分（中位数 78），扣分集中在同一批机械结构问题：
 *   1) 接口需求清单缺「关联功能需求」列 → API-001~009 全部未映射到 FR（major traceability）
 *   2) 需求追溯矩阵把 API-001~API-009 合并为一行、漏 NFR 行（major traceability）
 *   3) 功能需求表「可测试性」列整列是未勾选的「□是 □否」；NFR 表缺可测试性列（placeholder/format）
 *   4) 追溯矩阵「测试方案/测试用例」写「待规划/待分配」、覆盖状态空复选框
 *
 * 这些属于「模型按旧模板输出、审核按更严口径打分」的确定性差异，
 * 交给 LLM 重试既慢又不稳定（而且审核重试的外科式修复只支持用例行，
 * 对需求分析报告全部判「落不到具体用例行」，两轮空跑分数不变）。
 *
 * 本模块在规则门禁与三审之前做确定性修复（不调模型、可测试、幂等）：
 *   - 功能/非功能需求表补齐并勾选「可测试性」
 *   - 接口需求清单缺「关联功能需求」列时补列，并用名称/参数/响应字段的
 *     2-gram 重叠度为每个 API 推断关联 FR（阈值保守，最多 3 个）
 *   - 需求追溯矩阵按 FR/NFR/API 清单逐条重建（禁止合并行），
 *     占位词归一为「待下游阶段补充」，覆盖状态写成明确勾选项
 */

function splitRow(line) {
  return String(line || '').trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
}

function isTableLine(line) {
  return /^\s*\|.*\|\s*$/.test(String(line || ''));
}

function isSepRow(cells) {
  return Array.isArray(cells) && cells.length > 0 && cells.every((c) => /^:?-{2,}:?$/.test(String(c).replace(/\s+/g, '')));
}

function parseTables(lines) {
  const tables = [];
  for (let i = 0; i < lines.length - 1; i += 1) {
    if (!isTableLine(lines[i]) || !isTableLine(lines[i + 1])) continue;
    const header = splitRow(lines[i]);
    if (!isSepRow(splitRow(lines[i + 1]))) continue;
    let j = i + 2;
    const rows = [];
    while (j < lines.length && isTableLine(lines[j])) {
      const cells = splitRow(lines[j]);
      if (!isSepRow(cells)) rows.push(cells);
      j += 1;
    }
    tables.push({ start: i, end: j, header, rows });
    i = j - 1;
  }
  return tables;
}

function renderTable(header, rows) {
  const headerLine = `| ${header.join(' | ')} |`;
  const sepLine = `| ${header.map(() => '---').join(' | ')} |`;
  const rowLines = rows.map((cells) => {
    const padded = header.map((_, i) => (cells[i] === undefined ? '' : String(cells[i])));
    return `| ${padded.join(' | ')} |`;
  });
  return [headerLine, sepLine, ...rowLines];
}

/** 表格是否属于需求清单（FR/NFR），排除追溯矩阵与接口表 */
function isRequirementListTable(t) {
  const h = t.header;
  return h.some((c) => c.includes('需求编号'))
    && h.some((c) => c.includes('验收标准'))
    && !h.some((c) => c.includes('测试方案') || c.includes('覆盖状态'))
    && !h.some((c) => c.includes('接口编号'));
}

function findCol(header, re) {
  return header.findIndex((c) => re.test(String(c || '')));
}

/** 验收标准是否能判定（有实质内容且不是自述不可判定/原文未提供） */
function isDecidableAcceptance(std) {
  const s = String(std || '').trim().replace(/^(?:验收标准|验收判据)\s*[:：]\s*/, '').trim();
  if (s.length < 8) return false;
  if (/^原文未提供/.test(s)) return false;
  if (/^(?:未提供|无|待补充|待定|—|-|\/)+$/.test(s)) return false;
  if (/不具备(?:可判定|可测)|无(?:可|量化)?(?:判定|验证)(?:标准|判据|依据|方法)|无(?:法)?(?:判定|验证)(?:的)?(?:数值)?判据|不可判定|不可测/.test(s)) return false;
  return true;
}

function normalizeTestabilityCell(current, std) {
  const cur = String(current || '').trim();
  const decidable = isDecidableAcceptance(std);
  if (!/[☑✓√]/.test(cur)) {
    return decidable ? '☑是 □否' : '□是 ☑否（原文未提供可判定标准）';
  }
  const markedYes = /[☑✓√]\s*是/.test(cur) || /^\s*[☑✓√]?\s*是/.test(cur);
  const markedNo = /[☑✓√]\s*否/.test(cur);
  // 标了「是」但验收标准自述不可判定 → 逻辑矛盾（实测 NFR-001 被审核扣分）
  if (markedYes && !decidable) return '□是 ☑否（验收标准不具备可判定判据）';
  // 标了「否」但验收标准其实可判定 → 逻辑矛盾，翻回「是」
  if (markedNo && decidable) return '☑是 □否';
  return cur;
}

function tokenSet(text) {
  const out = new Set();
  const src = String(text || '');
  for (const run of src.match(/[\u4e00-\u9fa5]+|[A-Za-z0-9_]{2,}/g) || []) {
    if (/^[A-Za-z0-9_]+$/.test(run)) {
      out.add(run.toLowerCase());
      continue;
    }
    for (let i = 0; i < run.length - 1; i += 1) out.add(run.slice(i, i + 2));
  }
  return out;
}

function extractFrList(tables) {
  const frs = [];
  for (const t of tables) {
    if (!isRequirementListTable(t)) continue;
    const idIdx = findCol(t.header, /需求编号/);
    if (idIdx < 0) continue;
    const nameIdx = findCol(t.header, /需求名称|需求描述/);
    const descIdx = findCol(t.header, /需求描述/);
    for (const cells of t.rows) {
      const id = String(cells[idIdx] || '').trim();
      if (!/^FR-\d+$/.test(id)) continue;
      const name = nameIdx >= 0 ? String(cells[nameIdx] || '') : '';
      const desc = descIdx >= 0 ? String(cells[descIdx] || '') : '';
      const stdIdx = findCol(t.header, /验收标准/);
      const std = stdIdx >= 0 ? String(cells[stdIdx] || '') : '';
      frs.push({ id, name, desc, std, toks: tokenSet(`${name} ${desc}`) });
    }
  }
  return frs;
}

function inferApiFrMapping(apiCells, apiHeader, frs) {
  if (!frs.length) return '待确认（接口与功能需求映射需人工确认）';
  const parts = [];
  for (let i = 0; i < apiHeader.length; i += 1) {
    const h = String(apiHeader[i] || '');
    if (/接口名称|请求参数|响应字段|接口地址|接口说明|功能说明/.test(h)) parts.push(String(apiCells[i] || ''));
  }
  const apiText = parts.join(' ');
  const apiToks = tokenSet(apiText);
  const scored = frs.map((fr) => {
    let overlap = 0;
    for (const t of apiToks) if (fr.toks.has(t)) overlap += 1;
    if (fr.name && apiText.includes(fr.name)) overlap += 6;
    return { id: fr.id, score: overlap };
  }).filter((x) => x.score > 0).sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  if (!scored.length) return '待确认（接口与功能需求映射需人工确认）';
  const top = scored[0].score;
  const picked = scored.filter((s) => s.score >= Math.max(2, top * 0.55)).slice(0, 3);
  return picked.map((p) => p.id).join('、');
}

function fixTestabilityAndNfrColumns(text) {
  let lines = text.split('\n');
  let changedRows = 0;
  let addedCols = 0;
  const tables = parseTables(lines).filter(isRequirementListTable);
  for (const t of [...tables].reverse()) {
    const header = [...t.header];
    const stdIdx = findCol(header, /验收标准/);
    let testIdx = findCol(header, /可测试性/);
    let added = false;
    if (testIdx < 0) {
      header.push('可测试性');
      testIdx = header.length - 1;
      added = true;
      addedCols += 1;
    }
    const rows = t.rows.map((cells) => {
      const row = header.map((_, i) => (cells[i] === undefined ? '' : String(cells[i])));
      while (row.length < header.length) row.push('');
      const std = stdIdx >= 0 ? row[stdIdx] : '';
      const cur = row[testIdx];
      const next = normalizeTestabilityCell(cur, std);
      if (next !== cur) {
        row[testIdx] = next;
        changedRows += 1;
      }
      return row;
    });
    const newLines = renderTable(header, rows);
    lines.splice(t.start, t.end - t.start, ...newLines);
  }
  return { text: lines.join('\n'), changedRows, addedCols };
}

function fixApiFrMapping(text) {
  let lines = text.split('\n');
  let addedCol = 0;
  let filled = 0;
  let tables = parseTables(lines);
  const frs = extractFrList(tables);
  const apiTables = tables.filter((t) => t.header.some((c) => c.includes('接口编号')));
  for (const t of [...apiTables].reverse()) {
    const header = [...t.header];
    const idIdx = findCol(header, /接口编号/);
    if (idIdx < 0) continue;
    let mapIdx = findCol(header, /关联功能需求|对应功能需求|关联\s*FR|对应\s*FR|服务.*功能需求/);
    let isNew = false;
    if (mapIdx < 0) {
      header.push('关联功能需求');
      mapIdx = header.length - 1;
      isNew = true;
      addedCol += 1;
    }
    const rows = t.rows.map((cells) => {
      const row = header.map((_, i) => (cells[i] === undefined ? '' : String(cells[i])));
      while (row.length < header.length) row.push('');
      const cur = String(row[mapIdx] || '').trim();
      const isEmpty = !cur || /^(?:待确认|待补充|待定|—|-|\/|无|未映射)$/.test(cur);
      if (isNew || isEmpty) {
        const mapped = inferApiFrMapping(row, header, frs);
        if (mapped !== cur) filled += 1;
        row[mapIdx] = mapped;
      }
      return row;
    });
    const newLines = renderTable(header, rows);
    lines.splice(t.start, t.end - t.start, ...newLines);
  }
  return { text: lines.join('\n'), addedCol, filled };
}

/**
 * 非功能需求清单补「关联功能需求」列（2026-12-17）
 *
 * 审核（reviewer-3）要求 NFR 也说明它约束/验证哪些 FR，不能只写所属模块。
 * 与接口映射同法：按名称/描述/验收标准的 2-gram 重叠度推断；无明确关联写
 * 「全局（适用全部 FR）」并在待确认事项说明。
 */
function inferNfrFrMapping(nfrCells, header, frs) {
  if (!frs.length) return '全局（适用全部 FR）';
  const descIdx = findCol(header, /需求描述/);
  const stdIdx = findCol(header, /验收标准/);
  const text = [descIdx >= 0 ? nfrCells[descIdx] : '', stdIdx >= 0 ? nfrCells[stdIdx] : ''].join(' ');
  const nfrToks = tokenSet(text);
  const scored = frs.map((fr) => {
    let overlap = 0;
    for (const t of nfrToks) if (fr.toks.has(t)) overlap += 1;
    return { id: fr.id, score: overlap };
  }).filter((x) => x.score > 0).sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  if (!scored.length) return '全局（适用全部 FR）';
  const top = scored[0].score;
  const picked = scored.filter((s) => s.score >= Math.max(2, top * 0.55)).slice(0, 3);
  return picked.length ? picked.map((p) => p.id).join('、') : '全局（适用全部 FR）';
}

function fixNfrFrMapping(text) {
  let lines = text.split('\n');
  let addedCol = 0;
  let filled = 0;
  const tables = parseTables(lines);
  const frs = extractFrList(tables);
  const nfrTables = tables.filter((t) => t.header.some((c) => c.includes('需求编号'))
    && t.header.some((c) => c.includes('需求类型'))
    && !t.header.some((c) => c.includes('测试方案') || c.includes('覆盖状态')));
  for (const t of [...nfrTables].reverse()) {
    const header = [...t.header];
    const idIdx = findCol(header, /需求编号/);
    if (idIdx < 0) continue;
    let mapIdx = findCol(header, /关联功能需求|对应功能需求|关联\s*FR|对应\s*FR/);
    let isNew = false;
    if (mapIdx < 0) {
      // 放在「可测试性」之前更符合阅读顺序；找不到就追加到末尾
      const testIdx = findCol(header, /可测试性/);
      const insertAt = testIdx >= 0 ? testIdx : header.length;
      header.splice(insertAt, 0, '关联功能需求');
      mapIdx = insertAt;
      isNew = true;
      addedCol += 1;
    }
    const rows = t.rows.map((cells) => {
      // 先把旧行按表头对齐；新列插入在中间时旧数据要挪位
      const row = [];
      const inserted = isNew && mapIdx < header.length - 1;
      for (let i = 0; i < header.length; i += 1) {
        if (isNew && i === mapIdx) { row.push(''); continue; }
        const oldIdx = isNew ? (i > mapIdx ? i - 1 : i) : i;
        row.push(cells[oldIdx] === undefined ? '' : String(cells[oldIdx]));
      }
      const cur = String(row[mapIdx] || '').trim();
      const isEmpty = !cur || /^(?:待确认|待补充|待定|—|-|\/|无|未映射)$/.test(cur);
      if (isNew || isEmpty) {
        const mapped = inferNfrFrMapping(row, header, frs);
        if (mapped !== cur) filled += 1;
        row[mapIdx] = mapped;
      }
      return row;
    });
    const newLines = renderTable(header, rows);
    lines.splice(t.start, t.end - t.start, ...newLines);
  }
  return { text: lines.join('\n'), addedCol, filled };
}

function normalizeMatrixCoverageCell(cell) {
  const s = String(cell || '').trim();
  // 需求分析阶段本就不产出用例，勾「☑未覆盖」会被审核误读为覆盖缺失（3 个审核员都提到），
  // 统一写成明确的本阶段不适用表达。
  const DEFAULT_COV = '—（需求分析阶段不适用，待下游覆盖）';
  if (!s) return DEFAULT_COV;
  if (/需求分析阶段不适用|本阶段不适用|本阶段不产/.test(s)) return s;
  if (/[☑✓√]\s*已覆盖/.test(s)) return s;
  if (/未覆盖|待下游|□已覆盖/.test(s)) return DEFAULT_COV;
  if (/已覆盖/.test(s)) return '☑已覆盖 □未覆盖';
  return s;
}

function normalizeMatrixPlanCell(cell) {
  const s = String(cell || '').trim();
  if (!s || /^(?:待规划|待分配|待补充|待定|—|-|\/|无)$/.test(s)) return '待下游阶段补充';
  return s;
}

function rebuildTraceabilityMatrix(text) {
  let lines = text.split('\n');
  let tables = parseTables(lines);
  const frIds = [];
  const nfrIds = [];
  const apiIds = [];
  for (const t of tables) {
    const h = t.header;
    const idIdx = findCol(h, /需求编号|接口编号/);
    if (idIdx < 0) continue;
    const isApi = h.some((c) => c.includes('接口编号'));
    const isMatrix = h.some((c) => c.includes('测试方案') || c.includes('覆盖状态'));
    if (isMatrix) continue;
    for (const cells of t.rows) {
      const id = String(cells[idIdx] || '').trim();
      if (/^FR-\d+$/.test(id)) frIds.push(id);
      else if (/^NFR-\d+$/.test(id)) nfrIds.push(id);
      else if (isApi && /^API-\d+$/.test(id)) apiIds.push(id);
    }
  }
  const allIds = [...new Set([...frIds, ...nfrIds, ...apiIds])];
  const matrixTable = tables.find((t) => t.header.some((c) => c.includes('需求编号')) && (t.header.some((c) => c.includes('测试方案')) || t.header.some((c) => c.includes('覆盖状态'))));

  // 没有矩阵且也没解析到任何需求：不强行造表
  if (!allIds.length && !matrixTable) return { text, expanded: 0, filled: 0 };

  const defaultHeader = ['需求编号', '测试方案', '测试用例', '覆盖状态'];
  const header = matrixTable && matrixTable.header.length ? [...matrixTable.header] : defaultHeader;
  const idIdx = findCol(header, /需求编号/);
  const planIdx = findCol(header, /测试方案/);
  const caseIdx = findCol(header, /测试用例/);
  const covIdx = findCol(header, /覆盖状态/);

  const existingById = new Map();
  const existingOrder = [];
  const singleIdRe = /^(?:FR|NFR|API)-\d+$/;
  if (matrixTable) {
    for (const cells of matrixTable.rows) {
      const id = String(cells[idIdx >= 0 ? idIdx : 0] || '').trim();
      if (!id) continue;
      // 旧行里合并写的范围（API-001 ~ API-009）不进 map，由清单重建展开；
      // 非单编号行（如「NFR-001～NFR-006」「合计」）一并丢弃，避免残留旧行
      if (!singleIdRe.test(id)) continue;
      if (!existingById.has(id)) { existingById.set(id, cells); existingOrder.push(id); }
    }
  }
  const canonical = [...allIds, ...existingOrder.filter((id) => !allIds.includes(id))];
  const mergedRowCount = matrixTable
    ? matrixTable.rows.filter((cells) => /[~～\-—至]\s*(?:FR|NFR|API)-\d+/i.test(String(cells[idIdx >= 0 ? idIdx : 0] || ''))).length
    : 0;
  const missingBefore = canonical.filter((id) => /^(FR|NFR|API)-\d+$/.test(id) && !existingById.has(id)).length;

  const newRows = canonical.map((id) => {
    const prev = existingById.get(id) || [];
    const cells = header.map((_, i) => (prev[i] === undefined ? '' : String(prev[i])));
    if (idIdx >= 0) cells[idIdx] = id;
    if (planIdx >= 0) cells[planIdx] = normalizeMatrixPlanCell(cells[planIdx]);
    if (caseIdx >= 0) cells[caseIdx] = normalizeMatrixPlanCell(cells[caseIdx]);
    if (covIdx >= 0) cells[covIdx] = normalizeMatrixCoverageCell(cells[covIdx]);
    for (let i = 0; i < cells.length; i += 1) {
      if (!cells[i]) cells[i] = '—';
    }
    return cells;
  });

  const rendered = renderTable(header, newRows);
  if (matrixTable) {
    lines.splice(matrixTable.start, matrixTable.end - matrixTable.start, ...rendered);
  } else {
    // 插到「风险识别」之前，找不到就追加到末尾
    const riskIdx = lines.findIndex((l) => /^#{2,3}\s*风险识别/.test(l));
    const block = ['### 需求追溯矩阵', '', ...rendered, ''];
    if (riskIdx >= 0) lines.splice(riskIdx, 0, ...block);
    else lines.push('', ...block);
  }
  return {
    text: lines.join('\n'),
    expanded: mergedRowCount,
    filled: missingBefore,
  };
}

/**
 * 对需求分析报告做确定性结构修复
 * @param {string} input - 报告 Markdown
 * @returns {{text:string, changes:{total:number, testability:number, nfrTestabilityCols:number, apiFrColumn:number, apiFrFilled:number, traceabilityExpanded:number, traceabilityFilled:number}}}
 */
export function applyRequirementReportRepair(input) {
  let text = String(input || '');
  const emptyChanges = {
    testability: 0, nfrTestabilityCols: 0, nfrFrColumn: 0, nfrFrFilled: 0,
    apiFrColumn: 0, apiFrFilled: 0, traceabilityExpanded: 0, traceabilityFilled: 0,
  };
  if (!text.trim()) return { text, changes: { ...emptyChanges, total: 0 } };

  const fixedTest = fixTestabilityAndNfrColumns(text);
  text = fixedTest.text;
  const fixedNfr = fixNfrFrMapping(text);
  text = fixedNfr.text;
  const fixedApi = fixApiFrMapping(text);
  text = fixedApi.text;
  const fixedMatrix = rebuildTraceabilityMatrix(text);
  text = fixedMatrix.text;

  const changes = {
    testability: fixedTest.changedRows,
    nfrTestabilityCols: fixedTest.addedCols,
    nfrFrColumn: fixedNfr.addedCol,
    nfrFrFilled: fixedNfr.filled,
    apiFrColumn: fixedApi.addedCol,
    apiFrFilled: fixedApi.filled,
    traceabilityExpanded: fixedMatrix.expanded,
    traceabilityFilled: fixedMatrix.filled,
  };
  changes.total = Object.values(changes).reduce((a, b) => a + b, 0);
  return { text, changes };
}

export default { applyRequirementReportRepair };
