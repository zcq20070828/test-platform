/**
 * 按智能体区分的确定性质量规则（2026-11-06 · 阶段四 4.3）
 *
 * 之前只有 test-case-generator 有确定性检查（因为它有可解析的用例表）。
 * 其他交付物（需求分析、测试方案、执行报告、缺陷报告…）没有可解析的统一表格，
 * 就用「结构 + 要素 + 反编造」三类规则来查：
 *
 *   - section   ：必须出现的章节
 *   - table     ：必须存在的表格及其列
 *   - pattern   ：必须出现的可验证要素（编号、状态码、复现步骤…）
 *   - forbid    ：禁止出现的编造/占位痕迹
 *
 * 全部是规则可判定的，不调用 LLM；结果可复现、可审计。
 * 输出结构与 case-quality-gate 对齐，便于复用同一套落库/广播/门禁逻辑。
 */

// ============================================================
// 规则原语
// ============================================================

function hasSection(text, patterns) {
  return patterns.some((p) => p.test(text));
}

function countMatches(text, re) {
  const m = text.match(re);
  return m ? m.length : 0;
}

/**
 * 找出含指定列的表格，返回**最大**数据行数（表头行之后的非分隔行）
 *
 * 注意：不能在离开表格时把计数清零——文档末尾的空行会触发「离开表格」，
 * 那样最后一行的统计会被丢弃（早期实现踩过这个坑）。
 */
function tableRowsWithColumns(text, columns) {
  const lines = String(text || '').split(/\r?\n/);
  let inTable = false;
  let matched = false;
  let rows = 0;
  let best = 0;

  const closeTable = () => {
    if (matched && rows > best) best = rows;
    inTable = false;
    matched = false;
    rows = 0;
  };

  for (const line of lines) {
    if (!/^\s*\|.*\|\s*$/.test(line)) { closeTable(); continue; }
    const cells = line.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
    if (!inTable) {
      inTable = true;
      matched = columns.every((col) => cells.some((c) => c === col || c.includes(col)));
      rows = 0;
      continue;
    }
    if (/^[-:\s|]+$/.test(cells.join(''))) continue;
    if (matched) rows += 1;
  }
  closeTable();
  return best;
}

/** 是否包含指定表格（不要求行数） */
function hasTableWithColumns(text, columns) {
  const lines = String(text || '').split(/\r?\n/);
  for (const line of lines) {
    if (!/^\s*\|.*\|\s*$/.test(line)) continue;
    const cells = line.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
    if (columns.every((col) => cells.some((c) => c === col || c.includes(col)))) return true;
  }
  return false;
}

/**
 * 提取「同时含指定列」的表格的数据行（2026-11-25）
 *
 * 需求分析的实质检查要逐行看内容（描述是否为空、是否标注可测试性），
 * 只有行数不够。返回每行 { 列名: 值 }。
 *
 * 匹配方式与 tableRowsWithColumns 一致：
 *   只要表头某个单元格包含目标列名就算命中（「需求描述」能命中「需求描述（含业务规则）」）。
 * 同一张表里目标列各取第一个命中的表头单元格。
 *
 * @param {string} text
 * @param {string[]} columns 目标列名
 * @returns {Array<Object<string,string>>} 数据行；找不到表时返回空数组
 */
function extractTableRows(text, columns) {
  const lines = String(text || '').split(/\r?\n/);
  const all = [];
  let headerMap = null;

  const flushIfBetter = () => { headerMap = null; };

  for (const line of lines) {
    if (!/^\s*\|.*\|\s*$/.test(line)) { flushIfBetter(); continue; }
    const cells = line.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
    if (/^[-:\s|]+$/.test(cells.join(''))) continue;

    if (!headerMap) {
      const map = {};
      for (const col of columns) {
        const idx = cells.findIndex((c) => c === col || c.includes(col));
        if (idx >= 0) map[col] = idx;
      }
      // 全部目标列都找到了才算这是目标表
      if (Object.keys(map).length === columns.length) headerMap = map;
      continue;
    }

    const row = {};
    for (const [col, idx] of Object.entries(headerMap)) {
      row[col] = cells[idx] !== undefined ? cells[idx] : '';
    }
    if (Object.values(row).some((v) => String(v).trim())) all.push(row);
  }

  return all;
}

/** 表格里某列的去重值（用于校验编号唯一性） */
function columnValues(text, columnName) {
  const lines = String(text || '').split(/\r?\n/);
  const values = [];
  let idx = -1;
  for (const line of lines) {
    if (!/^\s*\|.*\|\s*$/.test(line)) { idx = -1; continue; }
    const cells = line.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
    if (idx === -1) {
      idx = cells.findIndex((c) => c === columnName || c.includes(columnName));
      continue;
    }
    if (/^[-:\s|]+$/.test(cells.join(''))) continue;
    if (idx >= 0 && cells[idx]) values.push(cells[idx]);
  }
  return values;
}

// ============================================================
// 各智能体的规则集
// ============================================================

const RULES = {
  'test-requirement-analyzer': [
    {
      id: 'noToolLeak',
      category: 'format',
      severity: 'major',
      weight: 15,
      desc: '交付物正文泄露工具内部信息（工具名/返回字段/调试字段）',
      // 2026-11-25 实测：任务 20a2b068（输入「你好」）正文第一段写着
      //   「解析说明:requirement_parser 对输入文本(sourceLength = 45 字符)的解析结果为
      //    modules / functionalPoints / acceptanceCriteria / priority / edgeCases 全部为空」
      // 这是工具内部返回值，普通用户看不懂也不需要看。
      //
      // 判据只收**确凿的内部标识**：
      //   - 工具名 requirement_parser / requirement-parser
      //   - 调试字段 sourceLength= / tool= / success=true
      //   - 返回字段的**组合**（单个 "priority" 是正常业务词，
      //     同时出现 functionalPoints 与 acceptanceCriteria 才算泄漏）
      // 宁漏不误杀：这些词在正常报告里不会成对出现。
      check: (t) => {
        const text = String(t || '');
        if (/requirement[_-]parser/i.test(text)) return false;
        if (/\b(?:sourceLength|tool)\s*=/.test(text)) return false;
        if (/\bsuccess\s*=\s*(?:true|false)/i.test(text)) return false;
        const fieldHits = ['functionalPoints', 'acceptanceCriteria', 'edgeCases', 'modules']
          .filter((k) => new RegExp(`\\b${k}\\b`).test(text));
        if (fieldHits.length >= 2) return false;
        return true;
      },
    },
    {
      id: 'hasFunctionalList',
      category: 'structure',
      severity: 'blocker',
      weight: 25,
      desc: '缺少「功能需求清单」或需求表格',
      // 列名同义容忍（2026-12-04）：以前只认字面「需求编号」，
      // 模型写成「需求ID」「编号」「需求标识」时整份报告被判 blocker 直接拒交付。
      // 这属于格式差异，不是缺内容；真正的缺失（压根没有需求表）仍判 blocker。
      check: (t) => ['需求编号', '需求ID', '需求 ID', '编号', '需求标识'].some(
        (col) => tableRowsWithColumns(t, [col]) >= 1,
      ),
    },
    {
      id: 'hasNonFunctional',
      category: 'coverage',
      severity: 'major',
      weight: 15,
      desc: '未识别非功能需求（性能/安全/兼容性等）',
      check: (t) => /非功能需求|性能需求|安全需求|兼容性需求/.test(t),
    },
    {
      id: 'hasAcceptance',
      category: 'coverage',
      severity: 'major',
      weight: 15,
      desc: '未给出验收标准或可测试性判断',
      check: (t) => /验收标准|可测试性|测试要点/.test(t),
    },
    {
      id: 'traceability',
      category: 'traceability',
      severity: 'major',
      weight: 15,
      desc: '缺少需求追溯矩阵或追溯说明',
      check: (t) => /追溯矩阵|需求追溯|追溯关系/.test(t),
    },
    {
      id: 'noPlaceholderIds',
      category: 'fabrication',
      severity: 'blocker',
      weight: 20,
      desc: '需求编号使用占位符（如 FR-xxx）而非真实编号',
      check: (t) => {
        // 只看「需求编号」列里的占位符，不做全文正则（2026-11-25 修）。
        //
        // 原来直接 countMatches(t, /\b(?:FR|NFR|API)-x{2,}\b/) 扫全文，两处误报：
        //   1) 门禁自己的「质量提示」banner 里引用了规则描述「(如 FR-xxx)」，
        //      于是这份文档被判「使用了占位编号」——**门禁检查自己的提示文本**，
        //      会自我强化，一次不通过就永远不通过；
        //   2) 追溯矩阵里 `TC-SMS-xxx` / `TC-API-xxx` 是「待补充用例编号」的占位，
        //      属于正常写法，不是需求编号占位。
        // 现在只取「需求编号」列的实际取值来判断。
        const rows = extractTableRows(t, ['需求编号']);
        const fromTable = rows.map((r) => String(r['需求编号'] || ''));
        if (fromTable.length) {
          return fromTable.every((v) => !/\b(?:FR|NFR|API)-x{2,}\b/i.test(v));
        }
        // 没有可解析的需求表时退回全文判断，但排除质量提示 banner 那一行
        const body = String(t || '').split(/\r?\n/)
          .filter((l) => !/质量提示|确定性检查|noPlaceholderIds/.test(l))
          .join('\n');
        return countMatches(body, /\b(?:FR|NFR|API)-x{2,}\b/gi) === 0;
      },
    },
    {
      id: 'noInventedApi',
      category: 'fabrication',
      severity: 'major',
      weight: 10,
      desc: '接口清单为空却出现接口测试断言',
      check: (t) => {
        const hasApiTable = hasTableWithColumns(t, ['接口编号']);
        const mentionsApiTest = /接口测试|API\s*测试/i.test(t);
        return !(mentionsApiTest && !hasApiTable && !/API-\d+/.test(t));
      },
    },

    // ── 以下四条是「实质检查」（2026-11-25）──
    //
    // 背景：原来 6 条规则全是「有没有」——有没有需求编号表格、有没有提到
    // 「非功能需求」、有没有「验收标准」字样。一份把章节标题写全、
    // 但每条需求都是空泛描述的报告能拿满分（生产 4 个任务全是 100%）。
    //
    // 这四条开始判「对不对」，全部是规则可判定的（不调 LLM）：
    //   1) 每条功能需求是否真有描述（不是空行/占位）
    //   2) 描述里是否含可验证的具体要素（字段名/数值/状态码/规则），
    //      纯形容词堆砌（「优化体验」「提升效率」）判不可验证
    //   3) 是否标注了可测试性（☑是/☑否 或 可测试/不可测试）
    //   4) 是否为输入里没出现的需求凭空编号（防编造）——只在输入有编号体系时查
    {
      id: 'functionalDescNotEmpty',
      category: 'substance',
      severity: 'blocker',
      weight: 15,
      desc: '功能需求清单存在空描述行（只有编号没有内容）',
      check: (t) => {
        const rows = extractTableRows(t, ['需求编号', '需求描述']);
        if (!rows.length) return true;  // 没解析到就交给 hasFunctionalList 判
        const empty = rows.filter((r) => {
          const desc = String(r['需求描述'] || '').replace(/[\s\-—]/g, '');
          // 空、或只写了「待补充」「TBD」这类占位
          const isTooShort = desc.length < 4;
          const isPlaceholder = /^(待补充|待定|tbd|todo|暂无|无)$/i.test(desc);
          return isTooShort || isPlaceholder;
        });
        return empty.length === 0;
      },
    },
    {
      id: 'functionalDescVerifiable',
      category: 'substance',
      severity: 'major',
      weight: 15,
      desc: '过多功能需求描述为纯形容词（无可验证要素）',
      check: (t) => {
        const rows = extractTableRows(t, ['需求编号', '需求描述']);
        if (rows.length < 3) return true;  // 样本太少不判

        // 先排除「明显有具体信息」的描述——宁可漏判也不要误杀。
        //
        // 第一版用的正则只认「字段名/数值+单位/状态码/规则词」，
        // 实测把「周期 2026-06-15 至 10-31，支持运营平台上下线」
        // 「主标题、副标题、两个任务模块标题均可配置」这类**很具体**的描述
        // 判成了纯形容词（44% 误判）。真实需求描述大量是中文业务语义，
        // 不可能都带字段名。
        //
        // 改成：只要出现数字、专有名词特征（引号原文/英文标识/括号列举）、
        // 或具体动作对象，就算「有可验证要素」。真正要抓的是
        // 「优化用户体验」「提升系统性能」这种没有任何对象和判据的空话。
        const concrete = new RegExp([
          '\\d',                                  // 任何数字（日期/长度/次数/阈值）
          '[A-Za-z_]{3,}',                        // 英文标识（字段名/接口名）
          '[\\u201c\\u201d\\u300c\\u300d"][^\\u201c\\u201d\\u300c\\u300d"]+[\\u201c\\u201d\\u300c\\u300d"]', // 引号原文（用 unicode 转义，避免标点被转换）
          '[\\uff08(][^\\uff08\\uff09()]+[\\uff09)]',  // 括号列举
          '仅|必须|不得|不超过|最多|至少|互斥|优先级|唯一|上限|下限|支持|可配置|显示|跳转|校验',
        ].join('|'));

        const vague = rows.filter((r) => !concrete.test(String(r['需求描述'] || '')));
        // 允许 1/4 以内是概述性需求（如「活动整体流程」这类），超过说明整份报告偏空泛
        return vague.length / rows.length <= 0.25;
      },
    },
    {
      id: 'testabilityMarked',
      category: 'substance',
      severity: 'major',
      weight: 15,
      desc: '功能需求未标注可测试性（☑是/☑否 或 可测试/不可测试）',
      check: (t) => {
        const rows = extractTableRows(t, ['需求编号', '可测试性']);
        if (!rows.length) return true;
        const marked = rows.filter((r) => {
          const v = String(r['可测试性'] || '');
          return /☑|✓|√|是|否|可测试|不可测试|待定/.test(v) && v.replace(/[\s☐☑□]/g, '').length > 0;
        });
        return marked.length / rows.length >= 0.8;
      },
    },
    {
      id: 'noInventedRequirementIds',
      category: 'fabrication',
      severity: 'major',
      weight: 15,
      desc: '需求编号在输入里不存在（疑似编造）',
      // 只在能拿到原始输入时判（checkByAgentRules 会传 ctx.originalInput）。
      // 输入本身没有编号体系时不判——那时候编号是模型自己建的体系，不算编造。
      check: (t, ctx) => {
        const original = String(ctx?.originalInput || '');
        if (!original) return true;
        const inputIds = new Set(
          (original.match(/\b(?:FR|NFR|API)-\d{1,4}\b/gi) || []).map((x) => x.toUpperCase())
        );
        if (inputIds.size < 2) return true;   // 输入无编号体系 → 不判
        const outIds = new Set(
          (String(t).match(/\b(?:FR|NFR|API)-\d{1,4}\b/gi) || []).map((x) => x.toUpperCase())
        );
        if (!outIds.size) return true;
        const invented = [...outIds].filter((id) => !inputIds.has(id));
        // 允许少量扩展编号（如把 §3.2 拆成 FR-101），超过 20% 说明大范围编造
        return invented.length / outIds.size <= 0.2;
      },
    },
  ],

  'test-scheme-generator': [
    {
      id: 'hasStrategy',
      category: 'structure',
      severity: 'blocker',
      weight: 30,
      desc: '缺少测试策略章节',
      check: (t) => /测试策略|测试方法|测试类型/.test(t),
    },
    {
      id: 'hasResource',
      category: 'structure',
      severity: 'major',
      weight: 20,
      desc: '缺少测试资源（人力/环境/工具）说明',
      check: (t) => /测试资源|人力资源|测试环境|测试工具/.test(t),
    },
    {
      id: 'hasCriteria',
      category: 'structure',
      severity: 'blocker',
      weight: 25,
      desc: '缺少准入/准出标准',
      check: (t) => /准入|准出|启动条件|结束条件/.test(t),
    },
    {
      id: 'noVagueRisk',
      category: 'fabrication',
      severity: 'major',
      weight: 15,
      desc: '风险项只写「存在风险」而无应对措施',
      check: (t) => {
        const hasRisk = /风险/.test(t);
        if (!hasRisk) return true;
        return /应对措施|缓解措施|规避|应急预案|风险应对/.test(t);
      },
    },
    {
      id: 'quantifiedEstimate',
      category: 'evidence',
      severity: 'major',
      weight: 10,
      desc: '工作量/工期无量化数字',
      check: (t) => /\d+\s*(?:人天|人日|小时|天|周|工作日)/.test(t),
    },
  ],

  'test-data-generator': [
    {
      id: 'hasDataTable',
      category: 'structure',
      severity: 'blocker',
      weight: 35,
      desc: '缺少测试数据清单表格',
      check: (t) => hasTableWithColumns(t, ['数据编号']) || hasTableWithColumns(t, ['数据名称']),
    },
    {
      id: 'hasEnoughRows',
      category: 'coverage',
      severity: 'major',
      weight: 20,
      desc: '数据条目少于 3 条，覆盖不足',
      check: (t) => tableRowsWithColumns(t, ['数据编号']) >= 3 || tableRowsWithColumns(t, ['数据名称']) >= 3,
    },
    {
      id: 'hasMasking',
      category: 'compliance',
      severity: 'blocker',
      weight: 30,
      desc: '未说明脱敏状态或脱敏规则',
      check: (t) => /脱敏/.test(t),
    },
    {
      id: 'noRawSensitive',
      category: 'compliance',
      severity: 'blocker',
      weight: 15,
      desc: '出现疑似未脱敏的真实手机号',
      check: (t) => countMatches(t, /(?<!\d)1[3-9]\d{9}(?!\d)/g) === 0,
    },
  ],

  'api-executor': [
    {
      id: 'hasCaseTable',
      category: 'structure',
      severity: 'blocker',
      weight: 30,
      desc: '缺少用例执行记录表格',
      check: (t) => (hasTableWithColumns(t, ['用例编号']) && tableRowsWithColumns(t, ['用例编号']) >= 1),
    },
    {
      id: 'hasRealStatus',
      category: 'evidence',
      severity: 'blocker',
      weight: 30,
      desc: '未出现真实 HTTP 状态码，疑似未真实执行',
      check: (t) => countMatches(t, /\b[1-5]\d{2}\b/g) >= 2,
    },
    {
      id: 'hasResultColumn',
      category: 'structure',
      severity: 'major',
      weight: 20,
      desc: '缺少执行结果/状态列',
      check: (t) => hasTableWithColumns(t, ['执行结果']) || hasTableWithColumns(t, ['状态']),
    },
    {
      id: 'noFabricatedPass',
      category: 'fabrication',
      severity: 'blocker',
      weight: 20,
      desc: '声称全部通过但没有任何请求证据（URL/方法）',
      check: (t) => {
        const claimsAllPass = /全部通过|100%\s*(?:通过|成功)/.test(t);
        if (!claimsAllPass) return true;
        return /(?:GET|POST|PUT|DELETE|PATCH)\s+\/|https?:\/\//.test(t);
      },
    },
  ],

  'ui-e2e-executor': [
    {
      id: 'hasCaseTable',
      category: 'structure',
      severity: 'blocker',
      weight: 25,
      desc: '缺少用例执行记录表格',
      check: (t) => hasTableWithColumns(t, ['用例编号']) && tableRowsWithColumns(t, ['用例编号']) >= 1,
    },
    {
      id: 'hasEvidence',
      category: 'evidence',
      severity: 'blocker',
      weight: 30,
      desc: '未出现截图/日志等执行证据',
      check: (t) => /截图|screenshot|日志|console|trace/.test(t),
    },
    {
      id: 'hasResultColumn',
      category: 'structure',
      severity: 'major',
      weight: 20,
      desc: '缺少执行结果/状态列',
      check: (t) => hasTableWithColumns(t, ['执行结果']) || hasTableWithColumns(t, ['状态']),
    },
    {
      id: 'noFabricatedPass',
      category: 'fabrication',
      severity: 'blocker',
      weight: 25,
      desc: '声称通过但没有可访问的目标地址',
      check: (t) => {
        const claims = /通过|成功/.test(t);
        if (!claims) return true;
        return /https?:\/\/|localhost/.test(t);
      },
    },
  ],

  'defect-analyzer': [
    {
      id: 'hasDefectId',
      category: 'structure',
      severity: 'blocker',
      weight: 25,
      desc: '缺少规范的缺陷编号（BUG-xxx）',
      check: (t) => /BUG-\d+/.test(t),
    },
    {
      id: 'hasReproSteps',
      category: 'structure',
      severity: 'blocker',
      weight: 25,
      desc: '缺少复现步骤',
      check: (t) => /复现步骤|重现步骤|Steps to reproduce/i.test(t),
    },
    {
      id: 'hasRootCause',
      category: 'evidence',
      severity: 'blocker',
      weight: 30,
      desc: '缺少根因分析',
      check: (t) => /根因|root\s*cause/i.test(t),
    },
    {
      id: 'hasSeverity',
      category: 'structure',
      severity: 'major',
      weight: 20,
      desc: '缺少严重程度/优先级判定',
      check: (t) => /严重程度|严重级别|优先级/.test(t),
    },
  ],

  'test-reporter': [
    {
      id: 'hasStatsTable',
      category: 'structure',
      severity: 'blocker',
      weight: 30,
      desc: '缺少测试数据统计表',
      check: (t) => /总用例数|用例总数|执行数/.test(t),
    },
    {
      id: 'hasNumbers',
      category: 'evidence',
      severity: 'blocker',
      weight: 30,
      desc: '统计无具体数字，疑似未基于真实结果',
      check: (t) => countMatches(t, /\d+/g) >= 5,
    },
    {
      id: 'hasConclusion',
      category: 'structure',
      severity: 'major',
      weight: 20,
      desc: '缺少测试结论',
      check: (t) => /测试结论|总体结论|结论/.test(t),
    },
    {
      id: 'noFakeScore',
      category: 'fabrication',
      severity: 'blocker',
      weight: 20,
      desc: '给出精确质量评分但无计算依据',
      check: (t) => {
        const hasScore = /(?:质量|综合)\s*评分[:：]\s*\d+/.test(t);
        if (!hasScore) return true;
        return /计算公式|权重|依据|指标/.test(t);
      },
    },
  ],

  'data-masking': [
    {
      id: 'hasRecords',
      category: 'structure',
      severity: 'blocker',
      weight: 30,
      desc: '缺少脱敏记录（字段 + 脱敏方式）',
      check: (t) => /字段/.test(t) && (hasTableWithColumns(t, ['字段']) || /脱敏方式|脱敏方法|掩码/.test(t)),
    },
    {
      id: 'hasRule',
      category: 'structure',
      severity: 'blocker',
      weight: 30,
      desc: '未说明具体脱敏规则',
      check: (t) => /掩码|替换|哈希|加密|屏蔽|\*{2,}/.test(t),
    },
    {
      id: 'noRawSensitive',
      category: 'compliance',
      severity: 'blocker',
      weight: 40,
      desc: '仍存在未脱敏的真实手机号/身份证',
      check: (t) => countMatches(t, /(?<!\d)1[3-9]\d{9}(?!\d)/g) === 0
        && countMatches(t, /(?<!\d)\d{17}[\dXx](?!\d)/g) === 0,
    },
  ],

  'security-sentinel': [
    {
      id: 'hasFindingsTable',
      category: 'structure',
      severity: 'blocker',
      weight: 30,
      desc: '缺少漏洞/发现清单表格',
      check: (t) => hasTableWithColumns(t, ['严重度']) || hasTableWithColumns(t, ['风险等级']) || hasTableWithColumns(t, ['漏洞']),
    },
    {
      id: 'hasSeverity',
      category: 'structure',
      severity: 'blocker',
      weight: 25,
      desc: '缺少风险等级判定',
      check: (t) => /严重|高危|中危|低危|critical|high|medium|low/i.test(t),
    },
    {
      id: 'hasEvidence',
      category: 'evidence',
      severity: 'blocker',
      weight: 30,
      desc: '缺少扫描工具或验证证据',
      check: (t) => /semgrep|trivy|nuclei|nmap|nikto|bandit|gitleaks|扫描|PoC|复现/i.test(t),
    },
    {
      id: 'noInventedCve',
      category: 'fabrication',
      severity: 'major',
      weight: 15,
      desc: '出现 CVE 编号但无对应验证说明',
      check: (t) => {
        const cves = countMatches(t, /CVE-\d{4}-\d{4,}/g);
        if (cves === 0) return true;
        return /验证|复现|影响版本|poc/i.test(t);
      },
    },
  ],

  'performance-tester': [
    {
      id: 'hasMetrics',
      category: 'evidence',
      severity: 'blocker',
      weight: 35,
      desc: '缺少性能指标（TPS/RT/错误率）',
      check: (t) => /tps|qps|响应时间|rt\b|错误率|吞吐/i.test(t),
    },
    {
      id: 'hasNumbers',
      category: 'evidence',
      severity: 'blocker',
      weight: 30,
      desc: '指标无具体数值',
      check: (t) => countMatches(t, /\d+(?:\.\d+)?\s*(?:ms|s|秒|tps|qps|%)/gi) >= 3,
    },
    {
      id: 'hasToolEvidence',
      category: 'evidence',
      severity: 'major',
      weight: 20,
      desc: '缺少压测工具或脚本执行证据',
      check: (t) => /jmeter|k6|locust|压测脚本|并发数/.test(t),
    },
    {
      id: 'hasConclusion',
      category: 'structure',
      severity: 'major',
      weight: 15,
      desc: '缺少性能结论或瓶颈分析',
      check: (t) => /瓶颈|结论|建议/.test(t),
    },
  ],

  'compatibility-coordinator': [
    {
      id: 'hasMatrix',
      category: 'structure',
      severity: 'blocker',
      weight: 35,
      desc: '缺少兼容性矩阵结果',
      check: (t) => /浏览器|platform|视口|分辨率|矩阵/.test(t),
    },
    {
      id: 'hasResults',
      category: 'structure',
      severity: 'blocker',
      weight: 35,
      desc: '缺少逐项通过/失败结果',
      check: (t) => /通过|失败/.test(t) && hasTableWithColumns(t, ['状态']) || hasTableWithColumns(t, ['结果']),
    },
    {
      id: 'hasEvidence',
      category: 'evidence',
      severity: 'major',
      weight: 30,
      desc: '缺少控制台错误/请求失败等证据',
      check: (t) => /控制台|console|请求失败|错误/.test(t),
    },
  ],

  'test-script-generator': [
    {
      id: 'hasCodeBlock',
      category: 'structure',
      severity: 'blocker',
      weight: 40,
      desc: '未产出可执行脚本代码块',
      check: (t) => /```(?:js|javascript|ts|typescript|python|py|java|sh|bash)/i.test(t),
    },
    {
      id: 'hasAssertion',
      category: 'evidence',
      severity: 'blocker',
      weight: 35,
      desc: '脚本中缺少断言语句',
      check: (t) => /expect\(|assert|should\.|Assert\.|assertEquals|toBe\(/.test(t),
    },
    {
      id: 'hasFrameworkHint',
      category: 'structure',
      severity: 'major',
      weight: 25,
      desc: '未说明所用测试框架',
      check: (t) => /jest|vitest|playwright|pytest|cypress|junit|testng|newman/i.test(t),
    },
  ],
};

/**
 * 取某智能体的规则集（无配置时返回 null，表示不做确定性检查）
 * @param {string} agentId
 * @returns {Array|null}
 */
/**
 * 所有交付物共用的规则（2026-11-25）
 *
 * getRulesFor 会把它们追加到任意智能体的规则集里。
 * 这些都是「不管哪种交付物都该成立」的要求，不针对具体类型。
 */
const COMMON_RULES = [
  {
    id: 'projectNameNoExplanation',
    category: 'format',
    severity: 'major',
    weight: 15,
    desc: '「项目名称」一栏附加了来源说明（会让交付物文件名变成一长串解释）',
    // 实测任务 ad2fa5b2 的交付物里写着：
    //   项目名称：托管系统（IDaaS 认证服务端）—— 来源：输入文档标题「托管系统技术方案」
    //             及附件名，未作归纳
    // 后半句是模型在解释「这个名字从哪来的」，属于说明文字。
    // 但项目名会被用作交付物文件名，于是文件名变成：
    //   「托管系统——_来源：输入文档标题「托管系统技术方案」及附件名，未作归纳测试用例.md」
    //
    // 判据：只检查「项目名称」这一行/单元格里有没有解释性标记。
    // 不全文扫「来源」二字——报告里写「需求来源：产品需求」是完全正常的。
    check: (t) => {
      const text = String(t || '');
      // 表格行：| 项目名称 | xxx |
      const tableCells = [...text.matchAll(/^\|\s*项目名称\s*\|\s*([^|\n]*)\|/gm)].map((m) => m[1]);
      // 列表行：- 项目名称：xxx
      const listItems = [...text.matchAll(/^[-*+]\s*(?:\*\*)?项目名称(?:\*\*)?\s*[:：]\s*([^\n]*)/gm)]
        .map((m) => m[1]);
      const values = [...tableCells, ...listItems];
      if (!values.length) return true;   // 没有项目名称栏位，不判
      /**
       * 解释性标记（2026-12-09 补）
       *
       * 实测生产任务 ce23ef92 漏判：模型写
       *   项目名称：中国移动云盘_算力大作战_活动（取自输入文档标题与文件名，
       *             原样引用；原文「活动名称」字段为空，活动ID为_…）
       * 原判据只认「来源/出处」和破折号，这条以「取自」开头、括号内 57 字，
       * 两条都没命中，于是交付物带着 77 字的「项目名」通过了审核。
       * 新增三类：括号内含解释措辞、括号内容超过 40 字（真实项目名的括号补充
       * 都很短，合法例「(活动ID: National_TokenPK / 全网算力大作战)」33 字）。
       */
      const hasExplanation = (v) => /(?:——|—|--|–)\s*(?:来源|出处|说明|依据|取自|备注)/
        .test(v)
        || /[,，。;；]\s*(?:未作|已按|取自|来源|出处)/.test(v)
        || /[（(][^（）()]{0,40}(?:来源|出处)[^（）()]{0,40}[)）]/.test(v)
        || /(?:来源|出处)\s*[:：]/.test(v)
        || /[（(][^（）()]*(?:取自|原样引用|原文|未提供|未填写|为空|说明|依据|备注|推断|待确认|未作归纳|输入文档|附件名)[^（）()]*[)）]/.test(v)
        || /[（(][^（）()]{41,}[)）]/.test(v);
      return !values.some(hasExplanation);
    },
  },
];

/**
 * getRulesFor：某智能体的完整规则集 = 自有规则 + 通用规则
 *
 * 注意 test-case-generator 不在 RULES 里 —— 它的逐条检查走独立引擎
 * case-quality-gate.js（能解析用例表格，判得比通用规则细）。
 * 但通用规则（如「项目名称不许带说明」）对它同样适用，
 * 所以这里不能因为 RULES 没这个 key 就返回 null。
 */

/**
 * 需求分析专属的「交付物自洽性」规则（2026-11-27）
 *
 * 近 21 天需求分析交付物 42 条 major 里，requirement 11 / logic 10 / fact 7
 * 全部集中在四类问题上，且都是规则可判定的（不调 LLM）。
 * 单独放一个数组再在 getRulesFor 里追加，避免改动上面那份大规则字面量。
 */
/**
 * 取出「含指定表头列」的表格的全部行（含所有列原文）
 *
 * 为什么不用 extractTableRows：它只映射传入的目标列，
 * 拿到的行对象里只有「需求编号」一个键（或只有「可测试性」）
 * —— 判「整行是否全是占位」「这一行有没有待澄清项」时看不到其它列，
 * 于是前者恒真（vals 为空 → meaningful 为空 → 全判占位），后者恒假。
 * 实测这两个规则第一版 8/8 全是误判。
 *
 * @param {string} text
 * @param {string} requiredCol 表头必须包含的列名（如「需求编号」）
 * @returns {{header:string[], rows:string[][]}}
 */
function tableRowsWithAllCells(text, requiredCol) {
  const lines = String(text || '').split(/\r?\n/);
  let headerIdx = -1;
  for (let i = 0; i < lines.length; i += 1) {
    const l = lines[i];
    if (!/^\s*\|.*\|\s*$/.test(l)) continue;
    const cells = l.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
    if (cells.some((c) => c.includes(requiredCol))) { headerIdx = i; break; }
  }
  if (headerIdx < 0) return { header: [], rows: [] };
  const header = lines[headerIdx].trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
  const rows = [];
  for (let i = headerIdx + 1; i < lines.length; i += 1) {
    const l = lines[i];
    if (!/^\s*\|.*\|\s*$/.test(l)) break;
    const cells = l.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
    if (/^[-:\s|]+$/.test(cells.join(''))) continue;   // 分隔行
    rows.push(cells);
  }
  return { header, rows };
}

/** 解析文档里全部 Markdown 表格（2026-12-17：需求分析的跨表一致性规则需要） */
function allMarkdownTables(text) {
  const lines = String(text || '').split(/\r?\n/);
  const tables = [];
  for (let i = 0; i < lines.length - 1; i += 1) {
    if (!/^\s*\|.*\|\s*$/.test(lines[i]) || !/^\s*\|.*\|\s*$/.test(lines[i + 1])) continue;
    const header = lines[i].trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
    const sepCells = lines[i + 1].trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
    if (!sepCells.every((c) => /^:?-{2,}:?$/.test(c.replace(/\s+/g, '')))) continue;
    const rows = [];
    let j = i + 2;
    while (j < lines.length && /^\s*\|.*\|\s*$/.test(lines[j])) {
      const cells = lines[j].trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
      if (!/^[-:\s|]+$/.test(cells.join(''))) rows.push(cells);
      j += 1;
    }
    tables.push({ header, rows });
    i = j - 1;
  }
  return tables;
}

const REQUIREMENT_ANALYSIS_EXTRA_RULES = [
  {
    id: 'testabilityNoOpenCl',
    category: 'logic',
    severity: 'major',
    weight: 15,
    desc: '判定「可测」的需求同时挂着未闭合待澄清项（违反自身口径）',
    // 实测样本：「FR-008 记『是』，但验收标准③写明『并入 CL-012 跟踪修复』，
    // 而 CL-012 未闭合，违反本报告自定『零待澄清项方可记是』口径」。
    // 判据：同一行里既标「是/可测」又出现「待澄清/CL-xxx 未闭合/待 CL」。
    check: (t) => {
      const { header, rows } = tableRowsWithAllCells(t, '可测试性');
      if (!header.length || !rows.length) return true;   // 没有可测试性列，不判（避免误杀）
      const idx = header.findIndex((c) => c.includes('可测试性'));
      if (idx < 0) return true;
      for (const cells of rows) {
        const v = String(cells[idx] || '');
        const markedYes = /^\s*[☑✓√]?\s*是/.test(v) || /^\s*是\s*$/.test(v);
        if (!markedYes) continue;
        // 看**整行**有没有未闭合待澄清项（不只这一格）
        const rowText = cells.join(' ');
        if (/待澄清|未闭合|待\s*CL|CL-\d+\s*未/.test(rowText)) return false;
      }
      return true;
    },
  },
  {
    id: 'noSelfEndorsement',
    category: 'substance',
    severity: 'major',
    weight: 10,
    desc: '交付物含自我背书式结论（准入条件已满足/零依据条目 0 条等）',
    // 实测样本：「需求分析阶段准入条件已满足」「矛盾消除」
    // 「零依据条目：0 条」「已全面覆盖」。这是过程话术，不是交付内容。
    check: (t) => {
      const body = String(t || '')
        .split(/\r?\n/)
        .filter((l) => !/质量提示|确定性检查/.test(l))
        .join('\n');
      return !/(?:准入条件已满足|准入已满足|矛盾已?消除|零依据条目|已全面覆盖|全部可定位|已逐条核验|经核验全部存在)/.test(body);
    },
  },
  {
    id: 'noPlaceholderRows',
    category: 'placeholder',
    severity: 'major',
    weight: 10,
    desc: '需求表存在整行占位（所有内容列都是「未知/待补充」）',
    // 实测样本：44 行里 10 行整行「未知」（23%），矩阵虚胖。
    check: (t) => {
      const { header, rows } = tableRowsWithAllCells(t, '需求编号');
      if (!header.length || !rows.length) return true;
      const idIdx = header.findIndex((c) => /需求编号|编号|序号/.test(c));
      const PLACEHOLDER = /^(?:未知|待补充|待确认|待定|未提供|无|N\/?A|-|—|\/)$/i;
      let bad = 0;
      for (const cells of rows) {
        // 跳过「需求编号」这一列，看其余列有没有任何实质内容
        const others = cells.filter((v, i) => i !== idIdx && v)
          .map((v) => v.trim());
        const meaningful = others.filter((v) => v && !PLACEHOLDER.test(v));
        if (!meaningful.length) bad += 1;
      }
      return bad / rows.length <= 0.1;
    },
  },
  {
    id: 'requirementCountMatches',
    category: 'fact',
    severity: 'major',
    weight: 15,
    desc: '声明的需求条目数与实际条数不符',
    // 实测样本：原文 FR22+NFR12=34，报告改成 30+14+9=53 并称「旧口径废止」；
    // 另有「称 V1 接口条数＝8，但括号内只列举了 7 个」。
    check: (t) => {
      const { rows } = tableRowsWithAllCells(t, '需求编号');
      if (!rows.length) return true;
      const actual = rows.length;
      const declared = [];
      for (const line of String(t || '').split(/\r?\n/)) {
        if (line.length > 400) continue;
        for (const m of line.matchAll(/(?:需求|条目|功能需求)\s*(?:总计|合计|共)\s*[:：]?\s*(\d{2,4})\s*(?:条|个|项)?/g)) {
          declared.push(Number(m[1]));
        }
        for (const m of line.matchAll(/(?:总计|合计|共)\s*[:：]?\s*(\d{2,4})\s*(?:条|个|项)\s*(?:需求|功能需求)/g)) {
          declared.push(Number(m[1]));
        }
      }
      if (!declared.length) return true;
      const allowed = Math.max(2, Math.round(actual * 0.05));
      return declared.every((n) => Math.abs(n - actual) <= allowed);
    },
  },
  // ── 以下三条来自 2026-12-17 三个 78 分需求分析任务的审核共识 ──
  // 三个审核员稳定扣在：接口表没有关联 FR 映射 / 追溯矩阵把 API 合并一行或漏 NFR /
  // 可测试性整列留空框。均属确定性可判的结构问题，纳入规则门禁守住。
  {
    id: 'apiFrMapping',
    category: 'traceability',
    severity: 'major',
    weight: 15,
    desc: '接口需求清单缺少「关联功能需求」列，或存在未映射 FR 的接口',
    check: (t) => {
      const apiTable = allMarkdownTables(t).find((tb) => tb.header.some((c) => c.includes('接口编号')));
      if (!apiTable || !apiTable.rows.length) return true;
      const mapIdx = apiTable.header.findIndex((c) => /关联功能需求|对应功能需求|关联\s*FR|对应\s*FR|服务.*功能需求/.test(c));
      if (mapIdx < 0) return false;
      return apiTable.rows.every((cells) => {
        const v = String(cells[mapIdx] || '').trim();
        return v && !/^(?:待确认|待补充|待定|—|-|\/|无|未映射)$/.test(v);
      });
    },
  },
  {
    id: 'nfrFrMapping',
    category: 'traceability',
    severity: 'major',
    weight: 15,
    desc: '非功能需求清单缺少「关联功能需求」列或未标注约束/验证哪些 FR',
    check: (t) => {
      const nfrTable = allMarkdownTables(t).find((tb) => tb.header.some((c) => c.includes('需求编号'))
        && tb.header.some((c) => c.includes('需求类型'))
        && !tb.header.some((c) => c.includes('覆盖状态')));
      if (!nfrTable || !nfrTable.rows.length) return true;
      const mapIdx = nfrTable.header.findIndex((c) => /关联功能需求|对应功能需求|关联\s*FR|对应\s*FR/.test(c));
      if (mapIdx < 0) return false;
      return nfrTable.rows.every((cells) => {
        const v = String(cells[mapIdx] || '').trim();
        return v && !/^(?:待确认|待补充|待定|—|-|\/|无|未映射)$/.test(v);
      });
    },
  },
  {
    id: 'traceabilityComplete',
    category: 'traceability',
    severity: 'major',
    weight: 15,
    desc: '需求追溯矩阵未逐条覆盖全部 FR/NFR/API（存在合并行或漏行）',
    check: (t) => {
      const tables = allMarkdownTables(t);
      const ids = new Set();
      for (const tb of tables) {
        const isMatrix = tb.header.some((c) => c.includes('测试方案') || c.includes('覆盖状态'));
        if (isMatrix) continue;
        const idIdx = tb.header.findIndex((c) => c.includes('需求编号') || c.includes('接口编号'));
        if (idIdx < 0) continue;
        for (const cells of tb.rows) {
          const id = String(cells[idIdx] || '').trim();
          if (/^(?:FR|NFR|API)-\d+$/.test(id)) ids.add(id);
        }
      }
      if (!ids.size) return true;
      const matrix = tables.find((tb) => tb.header.some((c) => c.includes('需求编号')) && (tb.header.some((c) => c.includes('测试方案')) || tb.header.some((c) => c.includes('覆盖状态'))));
      if (!matrix) return false;
      const matrixIds = new Set();
      for (const cells of matrix.rows) {
        const id = String(cells[0] || '').trim();
        // 合并行（API-001~API-009 / NFR-001～NFR-006）直接判不合格
        if (/^(?:FR|NFR|API)-\d+\s*[~～\-—至]\s*(?:FR|NFR|API)-\d+$/i.test(id)) return false;
        if (/^(?:FR|NFR|API)-\d+$/.test(id)) matrixIds.add(id);
      }
      for (const id of ids) if (!matrixIds.has(id)) return false;
      return true;
    },
  },
  {
    id: 'testabilityChecked',
    category: 'placeholder',
    severity: 'major',
    weight: 15,
    desc: '功能/非功能需求「可测试性」列缺失或仍是未勾选空框',
    check: (t) => {
      const tables = allMarkdownTables(t).filter((tb) => tb.header.some((c) => c.includes('需求编号'))
        && tb.header.some((c) => c.includes('验收标准'))
        && !tb.header.some((c) => c.includes('测试方案') || c.includes('覆盖状态')));
      if (!tables.length) return true;
      for (const tb of tables) {
        const idx = tb.header.findIndex((c) => c.includes('可测试性'));
        if (idx < 0) return false; // NFR 表也必须有可测试性列，与 FR 表同口径
        for (const cells of tb.rows) {
          const v = String(cells[idx] || '').trim();
          const checked = /[☑✓√]/.test(v) || (/可测试|不可测试/.test(v) && !/[□☐]/.test(v));
          if (!checked) return false;
        }
      }
      return true;
    },
  },
];

export function getRulesFor(agentId) {
  const own = RULES[agentId] || null;
  // 只给「有确定性检查的智能体」配通用规则。
  // 完全陌生的 agentId 仍返回 null，保持「未配置规则」的语义。
  if (!own && !COMMON_RULE_AGENTS.has(agentId)) return null;
  const extra = agentId === 'test-requirement-analyzer' ? REQUIREMENT_ANALYSIS_EXTRA_RULES : [];
  return [...(own || []), ...extra, ...COMMON_RULES];
}

/**
 * 需要通用规则、但没有自有规则集的智能体
 *
 * test-case-generator 的逐条判定在 case-quality-gate 里，
 * 这里只补它需要的通用项（项目名规范）。
 */
const COMMON_RULE_AGENTS = new Set([
  'test-case-generator',
  'ai-app-tester',
]);

/** 支持确定性检查的智能体列表 */
export function listRuleAgents() {
  return Object.keys(RULES);
}

// ============================================================
// 执行检查
// ============================================================

/**
 * 按规则集检查交付物
 *
 * @param {string} agentId
 * @param {string} text - 交付物正文
 * @param {Object} [options]
 * @param {number} [options.minPassRate=0.8] - 通过阈值（按权重）
 * @returns {Object} 与 case-quality-gate 对齐的结构
 */
export function checkWithRules(agentId, text, options = {}) {
  const rules = getRulesFor(agentId);
  const minPassRate = Number(options.minPassRate ?? 0.8);

  if (!rules || !rules.length) {
    return {
      applicable: false,
      reason: `智能体 ${agentId} 未配置确定性规则`,
      agentId,
      total: 0,
      usable: 0,
      usabilityRate: 1,
      pass: true,
      minUsabilityRate: minPassRate,
      bySeverity: { blocker: 0, major: 0, minor: 0 },
      byReason: {},
      cases: [],
      repairs: [],
      needsAssertion: [],
      summary: { reason: '不适用' },
    };
  }

  const body = String(text || '');
  if (!body.trim()) {
    return {
      applicable: true,
      agentId,
      total: rules.length,
      usable: 0,
      usabilityRate: 0,
      pass: false,
      minUsabilityRate: minPassRate,
      bySeverity: { blocker: rules.length, major: 0, minor: 0 },
      byReason: { empty: rules.length },
      cases: rules.map((r) => ({ id: r.id, usable: false, reasons: ['empty'], detail: r.desc })),
      repairs: [],
      needsAssertion: [],
      summary: { text: '交付物为空', verdict: '交付物为空', issues: ['交付物为空'] },
    };
  }

  const totalWeight = rules.reduce((a, r) => a + r.weight, 0);
  let passedWeight = 0;
  const failed = [];
  const bySeverity = { blocker: 0, major: 0, minor: 0 };
  const byReason = {};

  for (const rule of rules) {
    let ok = false;
    try {
      // 传 ctx 让规则能拿到原始输入（如「需求编号是否编造」需要跟输入比对）
      ok = rule.check(body, { originalInput: options.originalInput || '', agentId }) === true;
    } catch (_) {
      ok = false;  // 规则自身异常按未通过处理，避免静默放行
    }
    if (ok) {
      passedWeight += rule.weight;
    } else {
      failed.push({
        id: rule.id,
        usable: false,
        reasons: [rule.category],
        detail: rule.desc,
        severity: rule.severity,
      });
      bySeverity[rule.severity] = (bySeverity[rule.severity] || 0) + 1;
      byReason[rule.category] = (byReason[rule.category] || 0) + 1;
    }
  }

  const usabilityRate = Math.round((passedWeight / totalWeight) * 1000) / 1000;
  // blocker 级规则一旦未通过即整体不通过：权重只用于算分数，
  // 不能让「占位编号」「未脱敏」这类硬伤靠其他规则拿分达标。
  const hasBlockerFailure = failed.some((f) => f.severity === 'blocker');
  const pass = usabilityRate >= minPassRate && !hasBlockerFailure;
  const issues = failed.map((f) => `${f.detail}（${f.id}）`);

  return {
    applicable: true,
    agentId,
    total: rules.length,
    usable: rules.length - failed.length,
    usabilityRate,
    pass,
    minUsabilityRate: minPassRate,
    bySeverity,
    byReason,
    cases: failed,
    repairs: [],
    needsAssertion: [],
    summary: {
      text: `${pass ? '通过' : '未通过'}（权重得分 ${(usabilityRate * 100).toFixed(1)}%，阈值 ${(minPassRate * 100).toFixed(0)}%${hasBlockerFailure ? '，存在阻断级问题' : ''}）${issues.length ? `；问题：${issues.join('；')}` : ''}`,
      verdict: pass ? '达标' : (hasBlockerFailure ? '存在阻断级问题' : '未达标'),
      blockerFailed: hasBlockerFailure,
      issues,
    },
  };
}

/**
 * 生成可读的问题清单，供日志/前端展示
 * @param {Object} report
 * @returns {string}
 */
export function formatRuleIssues(report) {
  if (!report || !report.applicable || report.pass) return '';
  const lines = [`【${report.agentId} 确定性检查未通过】`];
  for (const f of report.cases || []) {
    lines.push(`- [${f.severity}] ${f.detail}（${f.id}）`);
  }
  return lines.join('\n');
}

export default { getRulesFor, listRuleAgents, checkWithRules, formatRuleIssues };
