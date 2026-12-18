'use strict';

/**
 * 黑盒测试用例设计方法（9 种）确定性生成器
 *
 * 与九维穷举模型（9DEM）互补：
 *   - 九维回答「测什么维度」（用户/数据/流程/操作/安全/性能/网络环境/终端环境/兼容性）
 *   - 本模块回答「用什么方法设计」（等价类/边界值/因果图/判定表/正交试验/错误推测/场景法/状态迁移/功能图）
 *
 * 设计原则：
 *   1. 只根据输入中的结构化信息生成用例，信息不足时返回 skipped + guidance，不臆造业务细节；
 *   2. 跨方法去重：同一「输入+步骤+预期」只保留一条，合并标注命中的方法与维度；
 *   3. 纯函数、无副作用，便于在 LLM 工具链中作为确定性基线。
 *
 * @version 1.0.0
 */

const METHODS = {
  equivalence:    { key: 'M1', label: '等价类划分法' },
  boundary:       { key: 'M2', label: '边界值分析法' },
  causeEffect:    { key: 'M3', label: '因果图法' },
  decisionTable:  { key: 'M4', label: '判定表法' },
  orthogonal:     { key: 'M5', label: '正交试验法' },
  errorGuessing:  { key: 'M6', label: '错误推测法' },
  scenario:       { key: 'M7', label: '场景法' },
  stateTransition:{ key: 'M8', label: '状态迁移法' },
  functionGraph:  { key: 'M9', label: '功能图法' },
};

const METHOD_KEYS = Object.keys(METHODS);

const MAX_CASES_PER_METHOD = 40;
const MAX_COMBINATIONS = 64;

const METHOD_GUIDANCE = {
  equivalence: '在需求中找出每个输入域（字段/参数/选项），按「有效 / 无效」划分等价类，每个等价类至少 1 条用例。需要 inputSpec 或 fields。',
  boundary: '在需求中找出连续区间、长度、数量、时间等边界，取上点/下点/内点/离点（min-1、min、min+1、max-1、max、max+1）。需要 inputSpec 或 fields。',
  causeEffect: '把输入条件作为「原因」、输出/状态作为「结果」，列出原因-结果对应关系与约束（E 互斥/I 包含/O 唯一/R 要求），每条规则 1 条用例。需要 causes + effects + rules。',
  decisionTable: '列出条件桩与动作桩，按规则列组合成判定表，每条规则 1 条用例；补一条「所有条件均不满足」的默认规则。需要 rules（含 conditions/actions）。',
  orthogonal: '找出多个因子及其水平，用 2-wise 覆盖代替全组合（因子数 ≥ 2 才有意义）。需要 factors，或至少 2 个枚举型字段。',
  errorGuessing: '基于经验补充异常用例：空值/null、超长、特殊字符、SQL 注入、XSS、全角/emoji、负数/0、重复提交、并发、越权、非法状态跳转。需要 inputSpec 或 fields 以生成具体输入。',
  scenario: '梳理业务流程的基本流、备选流、异常流，每条路径 1 条用例。需要 scenarios（name/type/steps）。',
  stateTransition: '列出状态、事件与迁移，合法迁移必须全覆盖，非法迁移（当前状态不接受该事件）必须覆盖。需要 states + transitions。',
  functionGraph: '按功能分解列出功能节点、前置/后置条件与调用依赖，逐个功能验证正常调用与前置条件不满足的异常。需要 functions。',
};

// ---------------------------------------------------------------- 工具函数

function toArray(v) {
  if (v == null) return [];
  return Array.isArray(v) ? v : [v];
}

/**
 * 按字段语义生成「长度正确、内容像真实数据」的边界值（2026-12-09）
 *
 * 原来边界/等价类一律用 `'A'.repeat(n)`。生产任务 5fc4d268 的交付物里
 * 大量 clientId="AAAAAAAA…"、creditToken="AAAA…"，审核判「占位输入，不可执行」，
 * 是这轮低分最重的一类 major。
 * 边界用例的判据是**长度**，长度必须保持；内容换成符合字段语义的值：
 *   clientId/appId → CID+数字   sign/token/hash → 十六进制
 *   phone/mobile → 数字         uid/traceId → 十六进制
 *   其它 → 无规律字母数字串（不能用字母表顺序，否则又成了占位串）
 */
function realisticValue(field, len) {
  const n = Math.max(0, Math.min(Number(len) || 0, 600));
  if (n === 0) return '';
  const f = String(field || '').toLowerCase();
  const digits = '0123456789';
  const hex = '0123456789abcdef';
  const mixed = 'k7m3x9q2v5t8w4z6n1r0b';
  const fill = (alphabet) => {
    let out = '';
    for (let i = 0; i < n; i += 1) out += alphabet[i % alphabet.length];
    return out;
  };
  if (/phone|mobile|tel/.test(f)) return fill(digits);
  if (/sign|token|secret|hash|sha|md5/.test(f)) return fill(hex);
  if (/uid|uuid|traceid|devid|orderid/.test(f)) return fill(hex);
  if (/clientid|appid|skillid|skillkey/.test(f)) return ('CID' + fill(digits)).slice(0, n);
  if (/name|title/.test(f)) return ('AutoTest' + fill(mixed)).slice(0, n);
  return fill(mixed);
}

function normLabel(item, idx) {
  if (item == null) return `#${idx + 1}`;
  if (typeof item === 'string') return item;
  return item.desc || item.name || item.label || item.id || `#${idx + 1}`;
}

function normId(item, idx, prefix) {
  if (item && typeof item === 'object' && item.id) return String(item.id);
  return `${prefix}${idx + 1}`;
}

function clip(list, max) {
  return list.length > max ? list.slice(0, max) : list;
}

function makeCase(methodKey, data) {
  const meta = METHODS[methodKey];
  const c = {
    method: methodKey,
    methodKey: meta.key,
    methodLabel: meta.label,
    name: data.name,
    dimension: data.dimension || '② 数据',
    layer: data.layer || '正常',
    precondition: data.precondition || '系统已部署且可访问对应功能',
    input: data.input,
    steps: data.steps || '',
    expected: data.expected,
    priority: data.priority || '高',
    trace: data.trace || '',
  };
  // 接口归属（2026-11-26）：数据类用例是按字段生成的，字段属于哪个接口
  // 是确定性的，必须在这里记下来，不能留给下游按名字猜。
  // 实测任务 539f4597：下游猜出「模块标 accessCodeValidate，步骤调 smsValidate」，
  // 审核判「用例名与步骤接口错配」。
  if (data.endpoint) c.endpoint = data.endpoint;
  // 规则指纹要透传：makeCase 是白名单拷贝，不带这一项
  // 交叉去重就会失效（因果图与判定表各展开一遍，重复约 22 条）
  if (data.ruleSig) c.ruleSig = data.ruleSig;
  return c;
}

/**
 * 按字段归属给用例打接口标记
 *
 * inputSpec 是一个**扁平**的字段集合，但同一份需求里往往有 8 个接口，
 * 每个接口只认自己那几个参数。过去不区分，于是「mobile 调 smsSend」
 * （原文 smsSend 要的是 loginName）、「给 getAuthUrlInfo 传 clawUid」
 * （原文该接口只校验 refer/origin/sign）这类错配满篇都是。
 *
 * @param {Object} caseObj 用例
 * @param {Object} fieldEndpointMap 字段 → 接口
 * @param {string} field 该用例针对的字段
 * @returns {Object} 打上 endpoint 的用例
 */
function attachEndpoint(caseObj, fieldEndpointMap, field) {
  if (!caseObj || !fieldEndpointMap || typeof fieldEndpointMap !== 'object') return caseObj;
  const ep = fieldEndpointMap[field];
  // OPTIONS/HEAD 是协议预检，不是被测业务接口（2026-12-01）
  if (ep && ep.method && /^(?:OPTIONS|HEAD)$/i.test(ep.method)) return caseObj;
  if (ep && ep.path) caseObj.endpoint = { method: ep.method || '', path: ep.path };
  return caseObj;
}

/** 统一去重键：忽略用例名称，聚焦「输入 + 步骤 + 预期」 */
function dedupeKey(c) {
  const norm = (v) => String(v == null ? '' : v)
    .toLowerCase()
    .replace(/\s+/g, '')
    .replace(/[，。；、,.;:"'`|｜]/g, '');
  return `${norm(c.input)}|${norm(c.steps)}|${norm(c.expected)}`;
}

/**
 * 跨方法去重：同一「输入+步骤+预期」合并为一条，保留首个，合并方法/维度标注
 * @param {Array} cases
 * @returns {{cases: Array, duplicates: Array}}
 */
function dedupeCases(cases) {
  const map = new Map();
  const duplicates = [];
  for (const c of cases) {
    const key = dedupeKey(c);
    const kept = map.get(key);
    if (!kept) {
      map.set(key, {
        ...c,
        methodKeys: [c.methodKey],
        methods: [c.methodLabel],
        dimensions: [c.dimension],
        methodLabel: c.methodLabel,
        dimension: c.dimension,
      });
      continue;
    }
    if (!kept.methodKeys.includes(c.methodKey)) {
      kept.methodKeys.push(c.methodKey);
      kept.methods.push(c.methodLabel);
    }
    if (!kept.dimensions.includes(c.dimension)) kept.dimensions.push(c.dimension);
    kept.methodLabel = kept.methods.join('+');
    kept.dimension = kept.dimensions.join('+');
    kept.mergedCount = (kept.mergedCount || 1) + 1;
    duplicates.push({ kept: kept.name, mergedFrom: `${c.methodKey} ${c.name}`, key });
  }
  return { cases: [...map.values()], duplicates };
}

// ---------------------------------------------------------------- 输入归一化

/**
 * 判断一个键是不是真正的「可测字段」（2026-11-26）
 *
 * 模型传 inputSpec 时常把接口路径、请求头集合、统计说明当成字段。
 * 实测任务 26a56e33：`/custody/validate`、`commonHeaders` 被当成字符串字段，
 * 按长度展开后 183 条用例全不可执行，审核判 6 个 blocker 一票否决。
 *
 * 过滤放在这一层而不是只放在 invoker 里 —— 因为 executeDesignMethods
 * 也可能被别处直接调用，只挡一个入口等于没挡。
 */
function isRealFieldName(key) {
  const k = String(key || '').trim();
  if (!k) return false;
  // `requirement` 是 buildInputSpecFromTask 的占位字段名（把整份需求当字符串）。
  // 它不是业务字段，按长度展开会造出「等价类-requirement-长度合法」
  // `len(requirement)<=3683` 这种用例 —— 而需求里根本没有 requirement 这个字段。
  // 实测任务 397c42a1：58 条 DC 用例全建在这个假字段上，审核判 blocker 一票否决
  // （「DC-001~058 测需求中不存在的 requirement 字段」）。
  // 另两个入口（9dem-invoker / dimension-cases）早有这道排除，这里漏了。
  if (k.toLowerCase() === 'requirement') return false;
  if (/^\//.test(k) || /^[a-z]+:\/\//i.test(k)) return false;          // 接口路径
  if (/^(?:common)?headers?$|^请求头$|^公共请求头$|^requestHeaders$/i.test(k)) return false;
  if (/headers?$/i.test(k) && !/^[a-z]*(?:id|code|token|key)$/i.test(k)) return false;
  if (/[（(]/u.test(k)) return false;                                   // 说明文字
  if (/说明|分区|统计|口径|完整度|要素|矩阵|清单|备注/.test(k)) return false;
  if (k.length > 24 && /[\s、，,。；;]/.test(k)) return false;
  // 2026-12-15：文档名/项目名不是字段名（实测 inputSpec 键是项目需求全名）
  if (/需求|文档|方案|报告|规格|说明书|PRD|user_?story/i.test(k)) return false;
  if (k.length >= 14 && /[\u4e00-\u9fa5]/.test(k)) return false;
  return true;
}

function normalizeSpec(input) {
  const spec = input.inputSpec || input.spec || {};
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) return {};
  const out = {};
  for (const [k, v] of Object.entries(spec)) {
    if (isRealFieldName(k)) out[k] = v;
  }
  return out;
}

function fieldBounds(spec) {
  const out = {};
  for (const [field, raw] of Object.entries(spec)) {
    const s = raw || {};
    const type = String(s.type || 'string').toLowerCase();
    const info = { type, values: toArray(s.values || s.enum) };
    if (type === 'number' || type === 'integer') {
      // 数值字段没有显式范围时，**不再默认 0~100**（2026-12-01）
      //
      // 与字符串 maxLength 默认 255 是同一类错误：把行业默认值当需求事实。
      // 实测任务 c0bf9eff：authType（需求只定义 0/1/2）、expireTime（毫秒正整数）
      // 被当成 0~100 的数值域，生成了 50/99/100 的等价类与边界用例，
      // 审核判 2 个 blocker「编造取值范围」。
      //
      // 现在：需求给了 min/max/range 才当有界；否则 hasNumericBounds=false，
      // 不生成「范围内/越界」这类依赖范围的用例。
      const hasMin = s.min != null && Number.isFinite(Number(s.min));
      const hasMax = s.max != null && Number.isFinite(Number(s.max));
      const rangeArr = Array.isArray(s.range) ? s.range : null;
      const rangeOk = !!(rangeArr && Number.isFinite(Number(rangeArr[0])) && Number.isFinite(Number(rangeArr[1])));
      info.min = hasMin ? Number(s.min) : (rangeOk ? Number(rangeArr[0]) : null);
      info.max = hasMax ? Number(s.max) : (rangeOk ? Number(rangeArr[1]) : null);
      info.hasNumericBounds = Number.isFinite(info.min) && Number.isFinite(info.max) && info.max >= info.min;
    } else if (type === 'string') {
      const len = Array.isArray(s.length) ? s.length : null;
      info.minLength = s.minLength != null ? Number(s.minLength) : (len ? Number(len[0]) : 0);
      info.maxLength = s.maxLength != null ? Number(s.maxLength) : (len ? Number(len[1]) : null);
      if (!Number.isFinite(info.minLength)) info.minLength = 0;
      // 不再给 maxLength 兜底 255（2026-11-26）
      //
      // 兜底 255 等于凭空造一个需求里没有的长度上限，然后基于它铺边界用例 ——
      // 与「禁止把行业默认值当成需求事实」是同一条原则。
      // 实测任务 26a56e33：模型把 `/custody/validate`、`commonHeaders` 当字段传进来，
      // 这两者都没有长度定义，于是拼出「0<=len(/custody/validate)<=undefined」——
      // undefined 甚至直接漏进了交付物，审核判 blocker。
      // 现在：没有长度定义就留 null，hasLengthBounds 判定为 false，
      // 长度类用例整批跳过（不生成胜过生成错的）。
      if (s.maxLength != null && !Number.isFinite(Number(s.maxLength))) info.maxLength = null;
      info.hasLengthBounds = Number.isFinite(info.maxLength) && info.maxLength > 0;
      info.pattern = s.pattern || '';
    }
    out[field] = info;
  }
  return out;
}

function normalizeRules(input) {
  const causes = toArray(input.causes);
  const effects = toArray(input.effects);
  const rawRules = toArray(input.rules);
  const rules = [];
  rawRules.forEach((r, i) => {
    if (!r || typeof r !== 'object') return;
    if (r.conditions && typeof r.conditions === 'object') {
      rules.push({
        id: r.id || `R${i + 1}`,
        conditions: Object.entries(r.conditions).map(([k, v]) => ({ id: k, value: !!v })),
        actions: Object.entries(r.actions || {}).filter(([, v]) => v !== false).map(([k]) => k),
      });
      return;
    }
    const on = toArray(r.causes || r.when || r.if);
    const off = toArray(r.excludes || r.else || r.notCauses);
    const eff = toArray(r.effects || r.then || r.actions);
    if (!on.length && !eff.length) return;
    const conditions = [];
    causes.forEach((c, ci) => {
      const id = normId(c, ci, 'C');
      if (on.some((x) => normId({ id: x }, 0, 'C') === id || normLabel(x, 0) === normLabel(c, ci))) {
        conditions.push({ id, value: true });
      } else if (off.some((x) => String(x) === id)) {
        conditions.push({ id, value: false });
      }
    });
    rules.push({ id: r.id || `R${i + 1}`, conditions, actions: eff.map((e) => normLabel(e, 0)) });
  });
  return { causes, effects, rules };
}

function normalizeStates(input) {
  const raw = input.states;
  let list = [];
  let transitions = toArray(input.transitions);
  if (Array.isArray(raw)) {
    list = raw;
  } else if (raw && typeof raw === 'object') {
    list = toArray(raw.states || raw.list);
    if (!transitions.length) transitions = toArray(raw.transitions);
  }
  const states = list.map((s, i) => (typeof s === 'string' ? s : (s && (s.name || s.id)) || `S${i + 1}`));
  const events = [];
  const trs = transitions.map((t, i) => {
    if (!t || typeof t !== 'object') return null;
    const from = String(t.from != null ? t.from : (t.source || ''));
    const to = String(t.to != null ? t.to : (t.target || ''));
    const event = String(t.event != null ? t.event : (t.trigger || `E${i + 1}`));
    if (!from || !to) return null;
    if (!events.includes(event)) events.push(event);
    return { from, to, event, valid: t.valid !== false };
  }).filter(Boolean);
  return { states, events, transitions: trs };
}

function normalizeFunctions(input) {
  return toArray(input.functions).map((f, i) => {
    if (typeof f === 'string') return { id: `F${i + 1}`, name: f, preconditions: [], postconditions: [], dependsOn: [] };
    return {
      id: String(f.id || `F${i + 1}`),
      name: String(f.name || f.label || `功能${i + 1}`),
      preconditions: toArray(f.preconditions || f.pre),
      postconditions: toArray(f.postconditions || f.post),
      dependsOn: toArray(f.dependsOn || f.deps),
    };
  });
}

// 需求形态判定（与 dimension-cases / requirement-context 共用同一判据）
const { detectHasUI } = require('./requirement-context');

// ---------------------------------------------------------------- M1 等价类划分法

function genEquivalence(input) {
  const spec = normalizeSpec(input);
  const bounds = fieldBounds(spec);
  if (!Object.keys(bounds).length) {
    return { cases: [], skipped: true, reason: '未提供 inputSpec/fields' };
  }
  const cases = [];
  for (const [field, info] of Object.entries(bounds)) {
    if (info.type === 'number' || info.type === 'integer') {
      // 需求没给范围就只生成一条「典型值」用例，不编造 min/max
      if (!info.hasNumericBounds) {
        cases.push(makeCase('equivalence', {
          name: `等价类-${field}-有效取值`,
          layer: '正常',
          input: `${field}=1`,
          expected: '正常接受并处理',
          trace: `有效等价类 ${field} 取正数（取值范围需求未定义，不设边界用例）`,
        }));
        continue;
      }
      const mid = Math.floor((info.min + info.max) / 2);
      cases.push(makeCase('equivalence', {
        name: `等价类-${field}-范围内有效值`,
        layer: '正常',
        input: `${field}=${mid}`,
        expected: '接口/功能正常处理，返回成功结果',
        trace: `有效等价类 ${info.min}<=${field}<=${info.max}`,
      }));
      cases.push(makeCase('equivalence', {
        name: `等价类-${field}-小于下界`,
        layer: '异常',
        input: `${field}=${info.min - 1}`,
        expected: '拒绝处理并返回明确的参数错误提示，不返回 5xx',
        priority: '中',
        trace: `无效等价类 ${field}<${info.min}`,
      }));
      cases.push(makeCase('equivalence', {
        name: `等价类-${field}-大于上界`,
        layer: '异常',
        input: `${field}=${info.max + 1}`,
        expected: '拒绝处理并返回明确的参数错误提示，不返回 5xx',
        priority: '中',
        trace: `无效等价类 ${field}>${info.max}`,
      }));
    } else if (info.type === 'enum') {
      if (!info.values.length) continue;
      cases.push(makeCase('equivalence', {
        name: `等价类-${field}-枚举有效值(${String(info.values[0])})`,
        layer: '正常',
        input: `${field}=${info.values[0]}`,
        expected: '功能按该枚举值正常处理',
        trace: `有效等价类 ${field} ∈ ${JSON.stringify(info.values)}`,
      }));
      cases.push(makeCase('equivalence', {
        name: `等价类-${field}-枚举非法值`,
        layer: '异常',
        input: `${field}=__ILLEGAL__`,
        expected: '拒绝非法枚举值并给出可用取值提示',
        priority: '中',
        trace: `无效等价类 ${field} ∉ ${JSON.stringify(info.values)}`,
      }));
    } else if (info.type === 'boolean') {
      cases.push(makeCase('equivalence', {
        name: `等价类-${field}-true`,
        layer: '正常',
        input: `${field}=true`,
        expected: '按 true 分支处理并返回对应结果',
      }));
      cases.push(makeCase('equivalence', {
        name: `等价类-${field}-false`,
        layer: '正常',
        input: `${field}=false`,
        expected: '按 false 分支处理并返回对应结果',
        priority: '中',
      }));
    } else {
      // 字符串：没有长度定义就不生成长度类用例（2026-11-26）
      //
      // 过去 maxLength 兜底 255，于是「长度合法/过短/过长」三条照发，
      // 用例里写着项目需求从未定义的长度上限。现在 hasLengthBounds=false
      // 时只留一条「非空取值」用例，证明字段可用，不假装知道它的长度边界。
      if (!info.hasLengthBounds) {
        cases.push(makeCase('equivalence', {
          name: `等价类-${field}-有效取值`,
          layer: '正常',
          input: `${field}="${realisticValue(field, 8)}"`,
          expected: '正常接受并处理',
          trace: `有效等价类 ${field} 取非空值（长度上限需求未定义，不设边界用例）`,
        }));
        continue;
      }
      const mid = Math.max(info.minLength, Math.floor((info.minLength + info.maxLength) / 2));
      cases.push(makeCase('equivalence', {
        name: `等价类-${field}-长度合法`,
        layer: '正常',
        input: `${field}="${realisticValue(field, Math.max(1, Math.min(mid, 32)))}"`,
        expected: '正常接受并处理',
        trace: `有效等价类 ${info.minLength}<=len(${field})<=${info.maxLength}`,
      }));
      if (info.minLength > 0) {
        cases.push(makeCase('equivalence', {
          name: `等价类-${field}-长度过短`,
          layer: '异常',
          input: `${field}="${realisticValue(field, Math.max(0, info.minLength - 1))}"`,
          expected: '拒绝并提示长度不足',
          priority: '中',
          trace: `无效等价类 len(${field})<${info.minLength}`,
        }));
      }
      cases.push(makeCase('equivalence', {
        name: `等价类-${field}-长度过长`,
        layer: '异常',
        input: `${field}="${realisticValue(field, Math.min(info.maxLength + 1, 600))}"`,
        expected: '拒绝并提示长度超限，不截断入库、不返回 5xx',
        priority: '中',
        trace: `无效等价类 len(${field})>${info.maxLength}`,
      }));
      if (info.pattern) {
        cases.push(makeCase('equivalence', {
          name: `等价类-${field}-格式合法`,
          layer: '正常',
          input: `${field}=匹配 ${info.pattern} 的样例`,
          expected: '格式校验通过',
          priority: '中',
          trace: `有效等价类 匹配 ${info.pattern}`,
        }));
        cases.push(makeCase('equivalence', {
          name: `等价类-${field}-格式非法`,
          layer: '异常',
          input: `${field}=不匹配 ${info.pattern} 的样例`,
          expected: '拒绝并提示格式要求',
          priority: '中',
          trace: `无效等价类 不匹配 ${info.pattern}`,
        }));
      }
    }
  }
  return { cases: clip(cases, MAX_CASES_PER_METHOD), skipped: false };
}

// ---------------------------------------------------------------- M2 边界值分析法

function genBoundary(input) {
  const spec = normalizeSpec(input);
  const bounds = fieldBounds(spec);
  if (!Object.keys(bounds).length) {
    return { cases: [], skipped: true, reason: '未提供 inputSpec/fields' };
  }
  const cases = [];
  for (const [field, info] of Object.entries(bounds)) {
    if (info.type === 'number' || info.type === 'integer') {
      // 没有范围就没有边界点，硬造 min-1/max+1 就是编造取值域
      if (!info.hasNumericBounds) continue;
      // 边界层级必须按**取值本身**判，不能按标签判（2026-12-04 修）。
      //
      // 定长/单点区间（min==max，如固定长度编码）时标签会自相矛盾：
      // min+1 与 max+1 落到同一个值，一个标正常、一个标异常，
      // 生成两条「同一输入相反预期」的用例。实测任务 13be1250 的
      // DC-022/DC-023 正是这么被判冲突的，而且是系统自己生成的，
      // 模型与外科式修复都改不动。
      const layerOf = (v) => {
        if (v < info.min || v > info.max) return '异常';
        if (v === info.min || v === info.max) return '边界';
        return '正常';
      };
      const points = [
        { v: info.min - 1, tag: 'min-1' },
        { v: info.min, tag: 'min' },
        { v: info.min + 1, tag: 'min+1' },
        { v: Math.floor((info.min + info.max) / 2), tag: '内点' },
        { v: info.max - 1, tag: 'max-1' },
        { v: info.max, tag: 'max' },
        { v: info.max + 1, tag: 'max+1' },
      ];
      if (info.type === 'integer') points.forEach((p) => { p.v = Math.round(p.v); });
      const seenV = new Set();
      for (const p of points) {
        if (seenV.has(p.v)) continue;   // 同值只留一条，杜绝相反预期
        seenV.add(p.v);
        const layer = layerOf(p.v);
        cases.push(makeCase('boundary', {
          name: `边界值-${field}-${p.tag}(${p.v})`,
          layer,
          input: `${field}=${p.v}`,
          expected: layer === '异常'
            ? '拒绝越界值并返回参数错误，不产生脏数据'
            : '按边界规则正确处理，结果与需求一致',
          priority: p.tag === 'min' || p.tag === 'max' ? '高' : '中',
          trace: `边界 ${field}=${p.tag}`,
        }));
      }
    } else if (info.type === 'string') {
      // 没有长度定义就不造边界点（2026-11-26）
      // 过去 maxLength 兜底 255，会生成 maxLength=255/maxLength+1=256 这类
      // 需求里根本不存在的边界值，等于把行业默认值写进交付物。
      if (!info.hasLengthBounds) continue;
      // 与数值型同一修法：定长字段（min==max，如手机号 11 位、MD5 32 位）
      // 按标签判层级会让同一长度出现「正常/异常」两种预期（2026-12-04）。
      const layerOfLen = (n) => {
        if (n < info.minLength || n > info.maxLength) return '异常';
        if (n === info.minLength || n === info.maxLength) return '边界';
        return '正常';
      };
      const points = [
        { n: info.minLength - 1, tag: 'minLength-1' },
        { n: info.minLength, tag: 'minLength' },
        { n: info.minLength + 1, tag: 'minLength+1' },
        { n: info.maxLength - 1, tag: 'maxLength-1' },
        { n: info.maxLength, tag: 'maxLength' },
        { n: info.maxLength + 1, tag: 'maxLength+1' },
      ].filter((p) => p.n >= 0);
      const seenN = new Set();
      for (const p of points) {
        if (seenN.has(p.n)) continue;   // 同长度只留一条
        seenN.add(p.n);
        const layer = layerOfLen(p.n);
        cases.push(makeCase('boundary', {
          name: `边界值-${field}-${p.tag}(${p.n}字符)`,
          layer,
          input: `${field}="${realisticValue(field, Math.min(p.n, 600))}"`,
          expected: layer === '异常'
            ? '拒绝超长/过短输入并给出明确提示'
            : '按长度边界规则正常处理',
          priority: '中',
          trace: `边界 len(${field})=${p.tag}`,
        }));
      }
    } else if (info.type === 'enum' && info.values.length) {
      const picks = [info.values[0], info.values[info.values.length - 1]];
      for (const v of picks) {
        cases.push(makeCase('boundary', {
          name: `边界值-${field}-枚举端点(${String(v)})`,
          layer: '边界',
          input: `${field}=${v}`,
          expected: '枚举端点值正常处理',
          priority: '中',
          trace: '枚举首/末元素',
        }));
      }
    }
  }
  return { cases: clip(cases, MAX_CASES_PER_METHOD), skipped: false };
}

/**
 * 因果/判定表用例要落到真实字段与真实码值（2026-11-27）
 *
 * 实测交付物里这两类方法的用例长这样：
 *   input  = C1=true & C2=true
 *   expect = 产生结果:成功
 * C1/C2 是原因编号，「成功」是效果名 —— 执行的人不知道要改哪个字段、
 * 也不知道该断言哪个码。审核判「用 C1=true 等抽象符号，未落到任何真实请求字段，
 * 且未承接原文 14 个返回码的实际触发条件」，这是 logic 77 条里的大头。
 *
 * 改法（全部确定性）：
 *   ① 输入列换成原因**名称**（模型给的 causes[].name，通常就含字段名）
 *   ② 预期列按效果语义绑定需求里的成功码/失败判据
 */
function causeLabelMap(causes) {
  const m = new Map();
  for (const c of toArray(causes)) {
    if (!c || c.id == null) continue;
    // 只收「有业务含义的名称」。模型常只给编号（name 缺省或等于 id），
    // 那种条目无法落到真实字段，帮不上忙（2026-12-01）。
    const name = String(c.name || c.desc || '').trim();
    if (name && name !== String(c.id)) m.set(String(c.id), name);
  }
  return m;
}

/**
 * 判断这份 rules 是否「只有符号、没有业务含义」
 *
 * 实测任务 42c09835 的 blocker：
 *   「因果图/判定表用例仅给 C1~C8、E1~E7 符号，无字段映射与取值，
 *     输入列不构成报文，无法执行」
 * 根因：模型传的 causes/effects 只有 id，没有 name；
 * 渲染出来就是 `C1=true 且 C2=true` → `产生结果：E1`，
 * 执行的人不知道要改哪个字段、断言什么结果。
 *
 * 判据：所有参与规则的原因都没有名称 → 这类用例不该生成。
 */
function rulesLackBusinessMeaning(causes, rules) {
  const labelMap = causeLabelMap(causes);
  if (!labelMap.size) return true;
  const used = new Set();
  for (const r of rules) for (const c of r.conditions) used.add(String(c.id));
  if (!used.size) return true;
  let named = 0;
  for (const id of used) if (labelMap.has(id)) named += 1;
  // 超过一半的原因没有名称 → 判为无业务含义
  return named / used.size < 0.5;
}

function renderRuleConditions(rule, labelMap, withYesNo) {
  return rule.conditions.map((c) => {
    const id = String(c.id);
    const label = labelMap.get(id) || id;
    const val = withYesNo ? (c.value ? '是' : '否') : String(c.value);
    // 模型经常把 cause.name 直接写成编号（name='C1'），
    // 这时 `C1（C1）` 仍是占位标签，没有任何业务信息。
    // 实测审核判「条件为『C1（C1）=true 且 C3=true』占位标签，无业务可映射」29 条。
    // 标签与编号相同时只保留编号，避免产生 "X（X）" 这种空转表述。
    return label && label !== id ? `${label}（${id}）=${val}` : `${id}=${val}`;
  }).join(' 且 ');
}

/**
 * 效果编号 → 业务名称（2026-12-18）
 *
 * 模型常把 effects 写成 `{id:'E1', name:'resultcode=130082 clientId 不能为空'}`，
 * 而 rules 里 actions 只写 `{E1:true}`。旧实现直接拼 actions 的 key，
 * 预期就成了「产生结果：E1」——执行者不知道 E1 是什么，还会被落地补强
 * 误追加「业务成功码 103000」，失败规则被断言成成功。
 * 有 name 时必须用 name；没有 name 才退回编号。
 */
function effectLabelMap(effects) {
  const m = new Map();
  for (const e of toArray(effects)) {
    if (!e || e.id == null) continue;
    const name = String(e.name || e.desc || '').trim();
    if (name && name !== String(e.id)) m.set(String(e.id), name);
  }
  return m;
}

function resolveRuleActionNames(actions, effectMap) {
  return (Array.isArray(actions) ? actions : [])
    .map((a) => {
      const k = String(a);
      return (effectMap && effectMap.get(k)) || k;
    })
    .filter(Boolean);
}

function renderRuleExpectation(actions, input, effectMap = null) {
  const names = resolveRuleActionNames(actions, effectMap).join('、');
  if (!names) return '不产生任何结果';
  const okCode = input && input.successCode && input.successCode.code;
  const isSuccess = /成功|通过|正常|允许|接受|有效/.test(names);
  const isFail = /失败|拒绝|错误|异常|不允许|拦截|非法|不能为空|缺失|不合法|越界|超限/.test(names);
  // 效果名称里已写明具体码值（resultcode=130082 / code=103101）时原样保留，
  // 这是最可判定的断言，不要再补「成功码」。
  const statedCode = names.match(/(?:result_?code|code)\s*[=:：]\s*["“]?(\d{3,8})["”]?/i);
  if (statedCode) return `产生结果：${names}（可判定：${statedCode[0]}）`;
  if (isSuccess && okCode) return `产生结果：${names}（resultcode=${okCode}）`;
  if (isFail) {
    return okCode
      ? `产生结果：${names}（返回失败码，且 resultcode 不等于成功码 ${okCode}）`
      : `产生结果：${names}（返回失败码，响应体含错误描述）`;
  }
  return `产生结果：${names}`;
}

/** 规则指纹：条件集合 + 动作集合（用于因果图/判定表交叉去重） */
function ruleSignature(rule) {
  const conds = rule.conditions.map((c) => `${c.id}:${c.value ? 1 : 0}`).sort().join(',');
  const acts = rule.actions.slice().sort().join(',');
  return `${conds}|${acts}`;
}

// ---------------------------------------------------------------- M3 因果图法

function genCauseEffect(input) {
  const { causes, effects, rules } = normalizeRules(input);
  if (!causes.length || !effects.length || !rules.length) {
    return { cases: [], skipped: true, reason: '缺少 causes / effects / rules' };
  }
  // 只有符号没有业务名称时不生成：产出的用例无法执行（2026-12-01）
  if (rulesLackBusinessMeaning(causes, rules)) {
    return {
      cases: [],
      skipped: true,
      reason: 'causes/effects 只有编号没有字段名（如仅 C1/E1），无法映射到真实入参与结果；'
        + '请在 causes[].name 中给出字段级描述（如「clawUid 为空」）后重试',
    };
  }
  const cases = [];
  const labelMap = causeLabelMap(causes);
  const effectMap = effectLabelMap(effects);
  for (const rule of rules) {
    const condText = renderRuleConditions(rule, labelMap, false) || '(无条件)';
    /**
     * 用例名只放「规则编号 + 条件摘要」（2026-12-03）
     *
     * 原来把全部条件（可达数百字）塞进用例名，实测交付物里出现
     * 「因果图-规则R1(clawUid 传入非空值（C1）=true 且 sign 与约定字段串 MD5 一致（C2）=true
     *   且 interfaceVersion 非空（C3）=true 且 …)」这种一屏放不下的名字，
     * 审核判 format major「用例名不可读、无法据以定位」。
     * 名称只取前 2 个条件的**标签**做摘要，完整条件仍放在输入数据列。
     */
    const labels = rule.conditions.slice(0, 2)
      .map((c) => labelMap.get(String(c.id)) || String(c.id))
      .filter(Boolean);
    const shortName = labels.length
      ? `${labels.join('+')}${rule.conditions.length > 2 ? `等${rule.conditions.length}项` : ''}`
      : '条件组合';
    cases.push(makeCase('causeEffect', {
      name: `因果图-规则${rule.id}（${shortName}）`,
      dimension: /状态|流程|流转|审批/i.test(resolveRuleActionNames(rule.actions, effectMap).join('')) ? '③ 流程' : '② 数据',
      layer: '正常',
      input: condText,
      expected: renderRuleExpectation(rule.actions, input, effectMap),
      priority: '高',
      trace: `因果规则 ${rule.id}`,
      ruleSig: ruleSignature(rule),
    }));
    // 反例：该规则的首个原因取反
    const first = rule.conditions[0];
    if (first) {
      const flippedRule = {
        conditions: rule.conditions.map((c, i) => (i === 0 ? { id: c.id, value: !c.value } : c)),
        actions: rule.actions,
      };
      const flipped = renderRuleConditions(flippedRule, labelMap, false);
      cases.push(makeCase('causeEffect', {
        name: `因果图-规则${rule.id}反例(${first.id}取反)`,
        layer: '异常',
        input: flipped,
        /**
         * 反例预期必须唯一可判（2026-12-03）
         *
         * 原来写「该规则不成立，不产生本条结果；若命中其他规则则按其结论返回」——
         * 二选一，执行者不知道该按哪个验收，审核判 assertion major。
         * 改用「不产生本条动作」这个**可观察否证**：本条规则的动作名不在响应里出现。
         */
        expected: `不产生本条结果：响应中不出现「${resolveRuleActionNames(rule.actions, effectMap).join('、') || '本条动作'}」对应的提示或状态变更`,
        priority: '中',
        trace: `因果规则 ${rule.id} 取反`,
        ruleSig: '',
      }));
    }
  }
  return { cases: clip(cases, MAX_CASES_PER_METHOD), skipped: false };
}

// ---------------------------------------------------------------- M4 判定表法

function genDecisionTable(input) {
  const { causes, rules } = normalizeRules(input);
  if (!rules.length) {
    return { cases: [], skipped: true, reason: '缺少 rules（含 conditions/actions）' };
  }
  // 同因果图：只有符号不生成
  if (rulesLackBusinessMeaning(causes, rules)) {
    return {
      cases: [],
      skipped: true,
      reason: 'rules 的条件/动作只有编号（如 C1/E1）没有业务名称，无法映射到真实入参与结果',
    };
  }
  const cases = [];
  const labelMap = causeLabelMap(input && input.causes);
  const effectMap = effectLabelMap(input && input.effects);
  for (const rule of rules) {
    const condText = renderRuleConditions(rule, labelMap, true) || '(默认)';
    // 与因果图同理：名称只放条件摘要，完整条件在输入列（2026-12-03）
    const dtLabels = rule.conditions.slice(0, 2)
      .map((c) => labelMap.get(String(c.id)) || String(c.id))
      .filter(Boolean);
    const dtShort = dtLabels.length
      ? `${dtLabels.join('+')}${rule.conditions.length > 2 ? `等${rule.conditions.length}项` : ''}`
      : '条件组合';
    cases.push(makeCase('decisionTable', {
      name: `判定表-规则${rule.id}（${dtShort}）`,
      dimension: /状态|流程|流转|审批/i.test(resolveRuleActionNames(rule.actions, effectMap).join('')) ? '③ 流程' : '② 数据',
      layer: '正常',
      input: `条件：${condText}`,
      expected: renderRuleExpectation(rule.actions, input, effectMap),
      priority: '高',
      trace: `判定表规则列 ${rule.id}`,
      ruleSig: ruleSignature(rule),
    }));
  }
  // 全不满足：用业务标签而非 C1=N（2026-12-03）
  const allOff = rules[0].conditions
    .map((c) => `${labelMap.get(String(c.id)) || c.id}=否`)
    .join('、');
  cases.push(makeCase('decisionTable', {
    name: '判定表-所有条件均不满足',
    layer: '异常',
    input: `条件:${allOff}`,
    expected: '不触发任何动作，给出明确的未命中提示，不产生副作用',
    priority: '中',
    trace: '判定表默认规则',
  }));
  return { cases: clip(cases, MAX_CASES_PER_METHOD), skipped: false };
}

// ---------------------------------------------------------------- M5 正交试验法

function buildCoveringArray(levels, maxCases) {
  const total = levels.reduce((a, l) => a * l.length, 1);
  if (total <= maxCases) {
    const rows = [];
    const rec = (i, acc) => {
      if (i === levels.length) { rows.push(acc.slice()); return; }
      for (let li = 0; li < levels[i].length; li += 1) { acc.push(li); rec(i + 1, acc); acc.pop(); }
    };
    rec(0, []);
    return { rows, mode: 'full' };
  }
  const uncovered = new Set();
  for (let i = 0; i < levels.length; i += 1) {
    for (let j = i + 1; j < levels.length; j += 1) {
      for (let a = 0; a < levels[i].length; a += 1) {
        for (let b = 0; b < levels[j].length; b += 1) uncovered.add(`${i}:${a}-${j}:${b}`);
      }
    }
  }
  const rows = [];
  let guard = 0;
  while (uncovered.size && rows.length < maxCases && guard < maxCases * 60) {
    guard += 1;
    const first = uncovered.values().next().value;
    const [p1, p2] = first.split('-');
    const [i1, a1] = p1.split(':').map(Number);
    const [i2, a2] = p2.split(':').map(Number);
    const row = new Array(levels.length).fill(-1);
    row[i1] = a1;
    row[i2] = a2;
    for (let k = 0; k < levels.length; k += 1) {
      if (row[k] !== -1) continue;
      let bestIdx = 0;
      let bestScore = -1;
      for (let li = 0; li < levels[k].length; li += 1) {
        let score = 0;
        for (let j = 0; j < levels.length; j += 1) {
          if (j === k || row[j] === -1) continue;
          const key = k < j ? `${k}:${li}-${j}:${row[j]}` : `${j}:${row[j]}-${k}:${li}`;
          if (uncovered.has(key)) score += 1;
        }
        if (score > bestScore) { bestScore = score; bestIdx = li; }
      }
      row[k] = bestIdx;
    }
    for (let i = 0; i < levels.length; i += 1) {
      for (let j = i + 1; j < levels.length; j += 1) uncovered.delete(`${i}:${row[i]}-${j}:${row[j]}`);
    }
    rows.push(row);
  }
  return { rows, mode: 'pairwise' };
}

/**
 * 把一个因子水平翻译成可观测的判定结论
 *
 * 正交用例过去统一写「组合场景下功能行为一致，无异常报错与状态错乱」——典型弱断言：
 * 不管什么组合都写同一句，执行时无法判断对错，门禁只能判它不可用
 * （实测任务 590f：18 条正交用例全被这句拖垮，占全部不可用的近四成）。
 *
 * 这里按「因子名 + 水平值」给每个组合生成具体判据，并保留兜底分支
 * （回落到页面可访问 + 无 5xx 这类仍可判定的结论）。
 *
 * @param {string} factorName
 * @param {string|number|boolean} value
 * @param {{loggedOut?: boolean}} [ctx] - 同一组合里是否含「未登录」，避免拼出自相矛盾的结论
 */
function expectedForLevel(factorName, value, ctx = {}) {
  const f = String(factorName);
  const v = String(value);
  const isTrue = /^(?:true|是|已登录|开启|启用|有权限)$/i.test(v);
  const isFalse = /^(?:false|否|未登录|关闭|禁用|无权限)$/i.test(v);

  // 登录态
  if (/登录态|登录状态|认证|login|auth/i.test(f)) {
    if (isFalse) return '页面跳转至登录页且地址含 /login，接口返回 401 且响应体不含业务数据';
    // 不写具体业务码：各系统成功码不同，实测托管系统是 103000 而这里曾写死 0，
    // 落地后 101 行断言与需求冲突被审核一票否决。HTTP 200 是协议层事实，可以断言。
    return '页面停留在目标页不跳转登录，接口返回 200 且返回业务成功码';
  }
  // 角色 / 权限
  if (/角色|权限|role|perm/i.test(f)) {
    if (/只读|访客|无权限/.test(v)) return `以「${v}」身份调用写接口返回 403，页面不展示写操作按钮`;
    return `以「${v}」身份访问返回 200，列表仅出现授权范围内的数据行`;
  }
  // 网络
  if (/网络|network|信号|带宽/i.test(f)) {
    if (/弱网|3g|2g|低带宽|限速/.test(v)) return '请求在 30 秒内完成并返回 200，加载期间显示 loading，超时提示可重试';
    if (/断网|离线|offline/.test(v)) return '请求失败并提示网络异常，恢复网络后重试返回 200';
    return `在「${v}」下请求返回 200 且返回业务成功码，无 5xx`;
  }
  // 端 / 平台 / 浏览器
  if (/平台|端|系统|浏览器|设备|机型|分辨率|platform|browser|device|os/i.test(f)) {
    // 被测对象是接口时，「页面加载/按钮可见」这种断言与它无关（2026-11-26）
    //
    // 实测任务 7028b200：16 条正交用例的预期全是「页面加载返回 200 且关键元素可见」，
    // 而被测对象是 /custody/preAuth 这类后端接口，根本没有页面——
    // 审核判「与 preAuth 接口无关，16 条预期文字完全相同，无法区分」。
    if (!ctx.hasUI) {
      if (ctx.loggedOut) {
        return `在「${v}」下接口返回未认证错误码，响应体不含任何业务数据`;
      }
      return `在「${v}」下接口返回业务成功码，响应体含该操作对应的业务字段且值符合预期，无 5xx`;
    }
    if (ctx.loggedOut) {
      // 未登录时页面本来就该跳登录页，不能要求「目标页加载成功」——那会拼出自相矛盾的结论
      return `${v} 端跳转登录页后页面加载返回 HTTP 200，登录页元素可见可点击，控制台无 JS 报错`;
    }
    return `${v} 端页面加载返回 HTTP 200，关键操作按钮可见可点击，控制台无 JS 报错`;
  }
  // 布尔开关
  if (isTrue) return `开启「${f}」后接口返回 200，受该开关控制的字段/入口出现在响应中`;
  if (isFalse) return `关闭「${f}」后接口返回 200，受该开关控制的字段/入口不出现或返回 403`;

  /**
   * 兜底：仍然可判定，但必须区分「测接口」还是「测界面」（2026-12-04）
   *
   * 实测任务 2299dc51 的 DC-031~035：因子是 interfaceVersion，不匹配上面任何
   * 分类，落进这个兜底分支，于是 5 条正交用例的预期统一写成
   * 「interfaceVersion=1.0 组合下**页面加载返回 200 且关键元素可见**，接口无 5xx」
   * —— 被测对象是 /custody/preAuth 这类接口，返回 JSON，没有页面和元素。
   * 门禁 assertionKind 判错配，审核也判「接口错配且不可判定」。
   *
   * 兜底分支同样要看 ctx.hasUI：无 UI 时只断言协议层与业务码，不提页面/元素。
   */
  if (!ctx.hasUI) {
    return `${f}=${v} 组合下接口返回业务成功码，响应体含该操作对应的业务字段且值符合预期，无 5xx`;
  }
  return `${f}=${v} 组合下页面加载返回 200 且关键元素可见，接口无 5xx`;
}

function genOrthogonal(input) {
  let factors = input.factors;
  if (Array.isArray(factors)) {
    const obj = {};
    factors.forEach((f, i) => {
      const name = f && (f.name || f.factor || f.label) ? (f.name || f.factor || f.label) : `F${i + 1}`;
      obj[name] = toArray(f && (f.levels || f.values));
    });
    factors = obj;
  }
  if (!factors || typeof factors !== 'object') {
    const bounds = fieldBounds(normalizeSpec(input));
    const derived = {};
    for (const [field, info] of Object.entries(bounds)) {
      if (info.type === 'enum' && info.values.length >= 2) derived[field] = info.values;
      else if (info.type === 'boolean') derived[field] = [true, false];
    }
    factors = derived;
  }
  const names = Object.keys(factors || {}).filter((n) => toArray(factors[n]).length >= 2);
  if (names.length < 2) {
    return { cases: [], skipped: true, reason: '有效因子少于 2 个（需要 factors 或 ≥2 个枚举/布尔字段）' };
  }

  /**
   * 适用性过滤：因子全是「环境类」且原文没要求多端 → 不生成（2026-12-14）
   *
   * 实测登录需求产出 36 条「⑨ 兼容性 / 正交试验」：平台 × 浏览器 × 版本全组合，
   * 审核逐条判「需求外」和「环境不可执行」（Safari 17 × Windows 11）。
   * 正交试验的价值在**业务因子**的组合覆盖（用户类型 × 状态 × 渠道）；
   * 纯环境矩阵只有在原文明确要求多端兼容时才有意义。
   *
   * 判据：所有因子名都命中环境类关键词，且原文没有兼容/多端/机型/浏览器等要求 → skip。
   * 只要有一个业务因子（如 status/type/channel），就照常生成。
   */
  const ENV_FACTOR_RE = /平台|系统|浏览器|设备|终端|版本|分辨率|机型|网络|platform|browser|device|os|network|version|resolution/i;
  const allEnv = names.every((n) => ENV_FACTOR_RE.test(n));
  const reqText = String((input && (input.requirementText || input.task)) || '');
  // 2026-12-14：同 lib/case-quality-gate.js wantsEnvCompat 口径——
  // 裸 `/兼容/` 会被「分析范围：功能 / 接口 / 兼容性 / 安全 / 埋点」这类套话误命中
  const wantsMultiEnv = /(?:兼容|适配)[^。；;\n]{0,24}(?:浏览器|机型|分辨率|Android|iOS|Chrome|Safari|Firefox|Edge|设备|WebView|平台|客户端|终端)|多端|多浏览器|多机型|机型矩阵|多分辨率|分辨率适配|浏览器兼容|(?:Android|iOS)\s*[与和/、,]\s*(?:Android|iOS)/i.test(reqText);
  if (allEnv && !wantsMultiEnv) {
    return {
      cases: [],
      skipped: true,
      reason: `因子全为环境类（${names.join('/')}）且原文未要求多端兼容，正交组合属需求外内容`,
    };
  }
  const levels = names.map((n) => toArray(factors[n]));
  const { rows, mode } = buildCoveringArray(levels, Math.min(MAX_COMBINATIONS, MAX_CASES_PER_METHOD));
  const compatFactor = names.some((n) => /平台|系统|浏览器|设备|终端|版本|分辨率|机型|platform|browser|device|os/i.test(n));
  // 被测对象有没有 UI：没有就不能断言「页面/按钮可见」（2026-11-26）
  const hasUI = input && typeof input.hasUI === 'boolean'
    ? input.hasUI
    : detectHasUI(String(input?.requirementText || input?.task || ''));
  const cases = rows.map((row, idx) => {
    const combo = names.map((n, i) => `${n}=${levels[i][row[i]]}`);
    // 同一组合内是否有「未登录」，决定端侧判据要不要换成登录页
    const loggedOut = names.some((n, i) => /登录态|登录状态|认证|login|auth/i.test(n)
      && /^(?:false|否|未登录)$/i.test(String(levels[i][row[i]])));
    /**
     * 端侧因子是否该用接口断言：看这条用例能不能落到具体接口（2026-12-04）
     *
     * 需求同时有 UI 与接口时（托管系统就是：有授权页也有 /custody/* 接口），
     * detectHasUI 会返回 true，于是端侧因子一律生成「页面加载/按钮可见」。
     * 但正交组合的另一维常常是 interfaceVersion / clientId 这类**接口参数**——
     * 这条用例实际是打接口的，断言界面就没法执行。
     *
     * 判据：组合里出现接口参数类因子的名字（interfaceVersion/clientId/sign/…）
     * 或该组合能落到 fieldEndpointMap 里的接口 → 这条用例按接口语义断言。
     */
    const API_FACTOR_RE = /interfaceVersion|clientId|sign|timestamp|traceId|accessToken|creditToken|authToken|accessCode|appId|uuid|clawUid|skillId|devId|platformType|authType/i;
    const comboLooksApi = names.some((n, i) => API_FACTOR_RE.test(String(n)));
    /**
     * 兼容性维度的正交用例按接口断言，除非因子明确是「浏览器/机型渲染」
     *
     * 实测任务 27ee928e 的 CP-001：因子是「客户端/版本」，comboLooksApi 为假，
     * 于是 caseHasUI 为真 → 断言写「四个客户端接口均返回 200，响应元素位置一致，
     * 调用方日志无 JS 报错」，而系统落盘时步骤写「记录 POST /custody/preAuth 的响应体」。
     * 一句话里既有接口返回、又有元素位置和 JS 报错，执行者不知道该看响应还是看界面，
     * 门禁判「接口/UI 断言错配」，三轮重试都改不掉（这是系统生成的用例）。
     *
     * 判据：维度会落到「⑨ 兼容性」且需求里有接口 → 按接口语义断言；
     * 只有因子明确指向浏览器渲染（browser/机型/分辨率）时才允许 UI 断言。
     */
    const RENDER_FACTOR_RE = /浏览器|browser|机型|分辨率|渲染|render|device|设备/i;
    const hasEndpoint = !!(input && input.fieldEndpointMap && Object.keys(input.fieldEndpointMap).length);
    const compatApiOnly = compatFactor && hasEndpoint && !names.some((n) => RENDER_FACTOR_RE.test(String(n)));
    const caseHasUI = hasUI && !comboLooksApi && !compatApiOnly;
    const expectations = names.map((n, i) => expectedForLevel(n, levels[i][row[i]], {
      loggedOut, hasUI: caseHasUI, comboLooksApi, hasEndpoint,
    }));
    return makeCase('orthogonal', {
      dimension: compatFactor ? '⑨ 兼容性' : '② 数据',
      name: `正交组合-${String(idx + 1).padStart(2, '0')}(${mode})`,
      layer: '正常',
      input: combo.join(', '),
      expected: expectations.join('；'),
      priority: '中',
      trace: `正交覆盖 ${mode}，因子 ${names.join('/')}`,
    });
  });
  return { cases, skipped: false, mode, factors: names };
}

// ---------------------------------------------------------------- M6 错误推测法

const HEURISTIC_PAYLOADS = [
  { tag: '空值', build: (f, info) => `${f}=${info.type === 'string' ? '""' : 'null'}`, expected: '按必填规则拒绝或走默认值，不崩溃' },
  { tag: 'null 字面量', build: (f) => `${f}=null`, expected: '拒绝 null 并返回参数错误' },
  // 超长输入：需求没定义长度上限时不能说「超长」——
  // 没有基准就无所谓超。改用固定 600 字符的「明显偏长值」，
  // 并且不把它命名为「超长」而是「超长（无上限定义，验证不崩溃）」。
  // 实测踩过：maxLength 改为可空后，`null + 50 = 50` 会生成 50 字符的"超长"值，
  // 名字与内容矛盾。
  {
    tag: '超长输入',
    build: (f, info) => {
      const base = Number.isFinite(info.maxLength) && info.maxLength > 0 ? info.maxLength + 50 : 600;
      return `${f}="${realisticValue(f, Math.min(base, 600))}"`;
    },
    expected: '拒绝超长输入，不截断入库、不返回 5xx',
  },
  // 注意：这里刻意不含 | 和换行。这些字符在 Markdown 表格里是结构字符，
  // 会直接把单元格切断，导致整行用例错位（实测 DC-081 的步骤被切断成 `~\``）。
  // 特殊字符覆盖的目的（触发转义/白名单缺陷）用 !@#$%^&*()_+<>?/\ 已足够。
  { tag: '特殊字符', build: (f) => `${f}="!@#$%^&*()_+<>?/\\~\`"`, expected: '按字符白名单/转义处理，不报错且不产生 5xx' },
  { tag: 'SQL 注入', build: (f) => `${f}="' OR '1'='1"`, expected: '参数化查询生效，不执行注入语句、不泄露数据库错误' },
  { tag: 'XSS 载荷', build: (f) => `${f}="<script>alert(1)</script>"`, expected: '输出转义，脚本不执行' },
  { tag: '全角/emoji', build: (f) => `${f}="测试😀ＡＢＣ"`, expected: '按字符集规则处理，不出现乱码或截断异常' },
];

function genErrorGuessing(input) {
  const bounds = fieldBounds(normalizeSpec(input));
  const fields = Object.keys(bounds);
  if (!fields.length) {
    return { cases: [], skipped: true, reason: '未提供 inputSpec/fields，无法生成具体异常输入' };
  }
  const cases = [];
  for (const field of fields) {
    const info = bounds[field];
    for (const h of HEURISTIC_PAYLOADS) {
      if (h.tag === '超长输入' && info.type !== 'string') continue;
      // 需求没定义长度上限时，没有「超长」的基准 —— 不生成这类用例。
      // 保留了也没有可判定结论（无法断言"超过多少算超"）。
      if (h.tag === '超长输入' && !info.hasLengthBounds) continue;
      const secPayload = h.tag === 'SQL 注入' || h.tag === 'XSS 载荷';
      cases.push(makeCase('errorGuessing', {
        name: `错误推测-${field}-${h.tag}`,
        dimension: secPayload ? '⑤ 安全' : '② 数据',
        layer: '异常',
        input: h.build(field, info),
        expected: h.expected,
        priority: h.tag === 'SQL 注入' || h.tag === 'XSS 载荷' ? '高' : '中',
        trace: `经验规则 ${h.tag}`,
      }));
    }
    if (info.type === 'number' || info.type === 'integer') {
      cases.push(makeCase('errorGuessing', {
        name: `错误推测-${field}-负数/零`,
        layer: '边界',
        input: `${field}=0 与 ${field}=-1`,
        expected: '按业务规则拒绝或按 0 处理，不出现负数金额/数量越界',
        priority: '中',
        trace: '经验规则 数值边界反例',
      }));
    }
  }
  cases.push(makeCase('errorGuessing', {
    name: '错误推测-重复提交',
    dimension: '④ 操作',
    layer: '异常',
    input: '同一请求连续提交两次（相同业务单号/相同幂等键）',
    expected: '幂等或限流生效，不产生重复业务写入',  // 不写「扣减」：那是交易域词，通用系统里属编造
    priority: '高',
    trace: '经验规则 幂等',
  }));
  cases.push(makeCase('errorGuessing', {
    name: '错误推测-并发操作',
    dimension: '④ 操作',
    layer: '异常',
    input: '同一数据被两个会话并发修改并先后提交',
    expected: '乐观锁/版本号生效，后提交方得到冲突提示，不静默覆盖',
    priority: '中',
    trace: '经验规则 并发',
  }));
  return { cases: clip(cases, MAX_CASES_PER_METHOD), skipped: false };
}

// ---------------------------------------------------------------- M7 场景法

function genScenario(input) {
  const scenarios = toArray(input.scenarios);
  if (!scenarios.length) {
    return { cases: [], skipped: true, reason: '未提供 scenarios（基本流/备选流/异常流）' };
  }
  const cases = [];
  scenarios.forEach((sc, i) => {
    const name = typeof sc === 'string' ? sc : (sc.name || `场景${i + 1}`);
    const type = typeof sc === 'string' ? 'basic' : String(sc.type || sc.kind || 'basic');
    const steps = typeof sc === 'string' ? '' : toArray(sc.steps).map((s, si) => `${si + 1}.${typeof s === 'string' ? s : (s.action || s.step || '')}`).join(' ');
    const layer = /exception|异常/i.test(type) ? '异常' : /alternative|备选/i.test(type) ? '边界' : '正常';
    cases.push(makeCase('scenario', {
      name: `场景-${name}`,
      dimension: '③ 流程',
      layer,
      precondition: (typeof sc === 'object' && sc.precondition) || '系统已部署且可访问对应功能',
      input: (typeof sc === 'object' && sc.input) || name,
      steps,
      expected: (typeof sc === 'object' && sc.expected) || (layer === '正常' ? '基本流完整走通，业务结果与需求一致' : '备选/异常流被正确识别并给出预期提示，数据不落错状态'),
      priority: layer === '正常' ? '高' : '中',
      trace: `场景类型 ${type}`,
    }));
  });
  return { cases: clip(cases, MAX_CASES_PER_METHOD), skipped: false };
}

// ---------------------------------------------------------------- M8 状态迁移法

function genStateTransition(input) {
  const { states, events, transitions } = normalizeStates(input);
  if (!transitions.length) {
    return { cases: [], skipped: true, reason: '未提供 states/transitions' };
  }
  const cases = [];
  for (const t of transitions) {
    cases.push(makeCase('stateTransition', {
      name: `状态迁移-${t.from}→${t.to}(${t.event})`,
      dimension: '③ 流程',
      layer: t.valid ? '正常' : '异常',
      precondition: `当前状态为「${t.from}」`,
      input: `触发事件 ${t.event}`,
      expected: t.valid
        ? `状态迁移到「${t.to}」，相关字段与提示同步更新`
        : `迁移被拒绝，保持「${t.from}」并给出非法操作提示`,
      priority: t.valid ? '高' : '中',
      trace: `合法/非法迁移 ${t.from}-${t.event}->${t.to}`,
    }));
  }
  const allStates = [...new Set([...states, ...transitions.flatMap((t) => [t.from, t.to])])];
  const allEvents = [...new Set([...events, ...transitions.map((t) => t.event)])];
  let invalid = 0;
  for (const state of allStates) {
    for (const event of allEvents) {
      if (invalid >= 12) break;
      const exists = transitions.some((t) => t.from === state && t.event === event);
      if (exists) continue;
      invalid += 1;
      cases.push(makeCase('stateTransition', {
        name: `状态迁移-非法(${state}+${event})`,
        dimension: '③ 流程',
        layer: '异常',
        precondition: `当前状态为「${state}」`,
        input: `触发未定义事件 ${event}`,
        expected: '拒绝该事件，状态不变，记录审计日志，不抛未捕获异常',
        priority: '中',
        trace: '非法迁移覆盖',
      }));
    }
  }
  return { cases: clip(cases, MAX_CASES_PER_METHOD), skipped: false };
}

// ---------------------------------------------------------------- M9 功能图法

function genFunctionGraph(input) {
  const functions = normalizeFunctions(input);
  if (!functions.length) {
    return { cases: [], skipped: true, reason: '未提供 functions（功能节点与前后置条件）' };
  }
  const cases = [];
  for (const f of functions) {
    cases.push(makeCase('functionGraph', {
      name: `功能图-${f.name}-正常调用`,
      dimension: '④ 操作',
      layer: '正常',
      precondition: f.preconditions.length ? `满足前置条件:${f.preconditions.join('、')}` : '系统已部署且可访问对应功能',
      input: `调用功能 ${f.name}${f.dependsOn.length ? `（依赖 ${f.dependsOn.join('、')}）` : ''}`,
      expected: f.postconditions.length ? `满足后置条件:${f.postconditions.join('、')}` : '功能返回成功，结果与需求一致',
      priority: '高',
      trace: `功能节点 ${f.id}`,
    }));
    if (f.preconditions.length) {
      cases.push(makeCase('functionGraph', {
        name: `功能图-${f.name}-前置条件不满足`,
        dimension: '④ 操作',
        layer: '异常',
        precondition: `未满足前置条件:${f.preconditions[0]}`,
        input: `直接调用功能 ${f.name}`,
        expected: '拒绝调用并给出前置条件未满足的明确提示，不产生副作用',
        priority: '中',
        trace: `功能节点 ${f.id} 前置条件反例`,
      }));
    }
  }
  return { cases: clip(cases, MAX_CASES_PER_METHOD), skipped: false };
}

// ---------------------------------------------------------------- 汇总

const GENERATORS = {
  equivalence: genEquivalence,
  boundary: genBoundary,
  causeEffect: genCauseEffect,
  decisionTable: genDecisionTable,
  orthogonal: genOrthogonal,
  errorGuessing: genErrorGuessing,
  scenario: genScenario,
  stateTransition: genStateTransition,
  functionGraph: genFunctionGraph,
};

/**
 * 按指定方法生成用例
 * @param {Object} options
 * @param {Object} [options.input] - { inputSpec|spec, causes, effects, rules, factors, scenarios, states, transitions, functions }
 * @param {Array<string>} [options.methods] - 方法键，默认全部 9 种
 * @param {boolean} [options.dedupe=true] - 是否跨方法去重
 * @returns {Object}
 */
function executeDesignMethods(options) {
  const opts = options || {};
  const input = opts.input || {};
  const requested = (toArray(opts.methods).length ? toArray(opts.methods) : METHOD_KEYS)
    .map((m) => String(m))
    .filter((m) => Object.prototype.hasOwnProperty.call(GENERATORS, m));

  const results = [];
  const allCases = [];
  const byMethod = {};
  /**
   * 因果图 / 判定表 交叉去重（2026-11-27）
   *
   * 两者吃的是同一份 rules：因果图按「原因真假」展开，判定表按「条件 Y/N」展开，
   * 渲染措辞不同但**规则完全相同**。按键（输入+预期）去重抓不到，
   * 实测一份交付物里「因果图 R1~R11（DC-059~080）」与
   * 「判定表 R1~R11（DC-081~092）」条件动作完全等同，重复约 22 条，
   * 审核判 duplicate major。
   *
   * 判据用规则指纹（条件集合 + 动作集合），与渲染文本无关。
   */
  const seenRuleSig = new Map(); // sig -> 首次出现的用例编号（方法名）
  const ruleDeduped = [];

  for (const key of requested) {
    const meta = METHODS[key];
    let out;
    try {
      out = GENERATORS[key](input) || { cases: [], skipped: false };
    } catch (e) {
      out = { cases: [], skipped: true, reason: `生成异常:${e.message}` };
    }
    const cases = Array.isArray(out.cases) ? out.cases : [];
    // 统一补接口归属（2026-11-26）
    // 各生成器都能从字段名知道用例针对谁，但都不愿意记这个信息。
    // 在出口处统一打标，避免每个生成器各写一遍、也避免漏掉。
    const fem = input.fieldEndpointMap;
    if (fem && typeof fem === 'object') {
      for (const c of cases) {
        if (c && !c.endpoint) {
          // 从用例的 input 里取字段名（`field="..."` / `field=123`）
          const m = String(c.input || '').match(/^\s*([A-Za-z_\u4e00-\u9fa5][\w\u4e00-\u9fa5.]*)\s*=/);
          if (m) attachEndpoint(c, fem, m[1]);
        }
      }
    }
    // 同一份规则被因果图与判定表各展开一遍时，只保留先出现的那一套
    const kept = [];
    for (const c of cases) {
      const sig = c && c.ruleSig;
      if (sig) {
        if (seenRuleSig.has(sig)) {
          ruleDeduped.push({ method: meta.label, ruleSig: sig, keptBy: seenRuleSig.get(sig) });
          continue; // 规则重复，丢弃
        }
        seenRuleSig.set(sig, meta.label);
      }
      kept.push(c);
    }
    if (kept.length !== cases.length) {
      console.log(`[DesignMethods] ${meta.label} 因与因果图/判定表规则重复，丢弃 ${cases.length - kept.length} 条`);
    }
    byMethod[meta.key] = kept.length;
    allCases.push(...kept);
    results.push({
      method: key,
      methodKey: meta.key,
      methodLabel: meta.label,
      caseCount: kept.length,
      skipped: !!out.skipped,
      reason: out.reason || (out.skipped ? '' : undefined),
      guidance: out.skipped ? METHOD_GUIDANCE[key] : undefined,
      mode: out.mode,
      factors: out.factors,
      cases,
    });
  }

  const deduped = opts.dedupe === false ? { cases: allCases, duplicates: [] } : dedupeCases(allCases);
  const coveredMethods = results.filter((r) => r.caseCount > 0).map((r) => r.methodKey);
  const skippedMethods = results.filter((r) => r.caseCount === 0).map((r) => r.methodKey);
  const dimensionsCovered = [...new Set(deduped.cases.map((c) => c.dimension).filter(Boolean))];

  return {
    methods: results,
    cases: deduped.cases,
    duplicates: deduped.duplicates,
    stats: {
      requestedMethods: requested.length,
      methodsWithCases: coveredMethods.length,
      skippedMethods,
      // 口径必须自洽：规则级去重（因果图/判定表）丢弃的条数也要算进总量，
      // 否则「去重前 N → 去重后 M，移除 K」三处数字对不上，
      // 而这正是审核反复判「统计口径自相矛盾」的地方。
      totalCasesBeforeDedupe: allCases.length + ruleDeduped.length,
      uniqueCases: deduped.cases.length,
      duplicatesRemoved: deduped.duplicates.length + ruleDeduped.length,
      ruleDuplicatesRemoved: ruleDeduped.length,
      byMethod,
      methodCoverage: requested.length ? Math.round((coveredMethods.length / requested.length) * 100) : 0,
      dimensionsCovered,
    },
  };
}

module.exports = {
  METHODS,
  METHOD_KEYS,
  METHOD_GUIDANCE,
  executeDesignMethods,
  dedupeCases,
  // 单方法入口，便于单测与按需调用
  genEquivalence,
  genBoundary,
  genCauseEffect,
  genDecisionTable,
  genOrthogonal,
  genErrorGuessing,
  genScenario,
  genStateTransition,
  genFunctionGraph,
  buildCoveringArray,
};
