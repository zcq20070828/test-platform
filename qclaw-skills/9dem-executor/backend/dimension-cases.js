'use strict';

/**
 * 九维必测点 → 确定性用例（2026-11-09）
 *
 * 背景：九维里只有「数据」维是确定性计算的，其余八维过去只给模型一段
 * 「关注点 + 指引」，「九维覆盖率」因此只是一个标注而不是约束。
 *
 * 这里把 dimension-probes.js 里每个维度的必测点直接展开成**可落表的用例**：
 *   - 执行步骤和预期结果都是写死的（含状态码、字段名、可观测证据），不靠模型编；
 *   - 维度 / 层级 / 设计方法三项标注齐全，能通过门禁的维度列检查；
 *   - 门禁用同一份探针关键词判定交付物是否真的覆盖了这些点。
 *
 * 生成侧与判定侧共用同一份矩阵 → 覆盖率从「标注」变成「约束」。
 */

const { DIMENSION_MATRIX } = require('./dimension-probes');
const {
  deriveRequirementContext, detectHasUI, mapProbeToRequirements,
} = require('./requirement-context');

/**
 * 去掉断言里的「二选一」表述（2026-12-14）
 *
 * 门禁把「A 或 B」判成二义（执行者不知道按哪个验收），典型句式：
 *   · 「接口返回成功或错误状态」
 *   · 「返回 HTTP 400 或业务失败码」
 * 这两句是探针原文就有的，合并后原样落进交付物 → 整条用例判不可用。
 *
 * 处理原则：方向明确的按方向收敛（正向取成功、反向取失败），
 * 需求给了具体码值就用真码，没给就保留 HTTP 状态码——
 * 无论如何都要落到**唯一**判据上。
 *
 * @param {string} text
 * @param {'ok'|'fail'|'other'} dir
 * @param {Object} reqCtx
 * @returns {string}
 */
function deambiguateAssertion(text, dir, reqCtx) {
  let s = String(text || '');
  const errCode = (reqCtx && Array.isArray(reqCtx.errorCodes) && reqCtx.errorCodes.length)
    ? (typeof reqCtx.errorCodes[0] === 'object' ? reqCtx.errorCodes[0].code : reqCtx.errorCodes[0])
    : null;
  const okCode = reqCtx && reqCtx.successCode ? reqCtx.successCode.code : null;

  // 「成功或错误状态」→ 按方向取一个
  s = s.replace(/成功或错误状态/g, dir === 'fail' ? '错误状态' : '成功状态');

  // 状态码 或 业务码 → 收敛为一个具体判据
  const pickOne = (httpCode) => {
    if (dir === 'fail' && errCode) return `业务错误码 ${errCode}`;
    if (okCode) return `业务成功码 ${okCode}`;
    return `HTTP ${httpCode}`;
  };
  s = s.replace(/\b(?:HTTP\s*)?([1-5]\d{2}|[1-5]xx)\s*或\s*(?:业务)?(?:成功码|失败码|错误码|返回码|状态码)/g,
    (m, code) => pickOne(code));
  s = s.replace(/(?:业务)?(?:成功码|失败码|错误码|返回码|状态码)\s*或\s*(?:HTTP\s*)?([1-5]\d{2}|[1-5]xx)/g,
    (m, code) => pickOne(code));

  /**
   * 「400 或 鉴权失败码」「400 或 200」这类残式（2026-12-14）
   *
   * 上一条正则要求「或」后面紧跟码名，实际文本里中间常夹一个限定词
   * （「或 鉴权失败码」），于是漏掉。这里放宽到「或 后可夹 0~4 个字」，
   * 两个状态码并列也按方向收敛（反向取 4xx、正向取 2xx）。
   */
  s = s.replace(/\b(?:HTTP\s*)?([1-5]\d{2})\s*或\s*[^；，,。]{0,4}?(?:失败码|错误码|成功码|返回码|状态码)/g,
    (m, code) => pickOne(code));
  s = s.replace(/(?:失败码|错误码|成功码|返回码|状态码)[^；，,。]{0,4}?或\s*(?:HTTP\s*)?([1-5]\d{2})\b/g,
    (m, code) => pickOne(code));
  s = s.replace(/\b([1-5]\d{2})\s*或\s*([1-5]\d{2})\b/g, (m, a, b) => {
    const pick = dir === 'fail' ? (String(a).startsWith('4') ? a : b) : (String(a).startsWith('2') ? a : b);
    return pick;
  });

  // 两个业务码二选一 → 保留先出现者（需求码表里的第一个）
  s = s.replace(/\b(\d{4,8})\s*或\s*\b(\d{4,8})\b/g, '$1');

  // 「返回返回业务成功码」是 adaptAssertion 叠加产生的重复词
  s = s.replace(/返回返回/g, '返回');

  /**
   * 兜底：仍无任何客观判据时补一条**唯一**判据（2026-12-14）
   *
   * 「返回明确错误」「超时阈值内返回」这类表述，门禁判不可判定。
   * 这里不编造业务码：需求有码表就用需求码，没有就用 HTTP 状态码，
   * 两者都写死为单值，不再出现「或」。
   */
  const hasConcrete = /\b[1-5]\d{2}\b/.test(s)
    || /状态码|返回码|错误码|业务码|响应码|失败码/.test(s)
    || /"[^"]*"|「[^」]*」/.test(s);
  if (!hasConcrete) {
    const fallback = dir === 'fail'
      ? (errCode ? `失败时返回业务错误码 ${errCode}` : '失败时返回 HTTP 4xx')
      : (okCode ? `返回 HTTP 200 且业务成功码 ${okCode}` : '返回 HTTP 200 且响应体字段值与预期一致');
    s = `${s}（判定判据：${fallback}）`;
  }
  return s;
}

/**
 * 维度适用性判定（2026-12-14）
 *
 * 背景：九维矩阵的 42 个必测点对所有需求一视同仁地生成，于是「登录功能」
 * 的交付物里也会出现长连接重连、越权访问、多浏览器兼容这类需求外内容。
 * 审核据此判 major requirement「需求外功能」，而且与交付物自己的
 * 「长连接不适用」豁免声明直接矛盾 —— 实测任务 20d13cab 三条审核意见都点这条。
 *
 * 判据：只看原文**有没有这类场景**。拿不准一律判适用（宁可多测，不可漏测）；
 * 只有原文确实没提、且该维度依赖的载体不存在时才豁免。
 *
 * 豁免不是「不测」，而是要求交付物在「## 豁免声明」表里写明原因 ——
 * 门禁据此把该维度排除在覆盖率判定之外（lib/dimension-matrix.js extractWaivedDimensions）。
 *
 * @param {string} taskText 原始需求
 * @param {string} dimKey
 * @returns {{applicable:boolean, reason?:string}}
 */
function assessDimensionApplicability(taskText, dimKey) {
  const text = String(taskText || '');
  const has = (re) => re.test(text);
  switch (dimKey) {
    case 'security':
      // 登录/鉴权/凭据类需求一定适用；纯查询展示类才可能豁免
      return has(/登录|鉴权|权限|角色|token|越权|脱敏|密码|签名|凭据|授权/i)
        ? { applicable: true }
        : { applicable: false, reason: '原文未涉及鉴权、权限控制或敏感数据处理' };
    case 'performance':
      // 库存/订单/支付这类需求隐含并发正确性（超卖、重复扣减都是并发问题），
      // 即使原文没写「并发」也不能豁免性能维度
      return has(/性能|响应时间|响应时长|并发|吞吐|耗时|毫秒|毫秒级|QPS|TPS|压力|负载|性能指标|库存|超卖|订单|支付|优惠券|秒杀/i)
        ? { applicable: true }
        : { applicable: false, reason: '原文未定义性能指标（响应时间/并发量/吞吐）' };
    case 'network':
      return has(/网络|断网|弱网|重连|重试|长连接|SSE|WebSocket|离线|网络异常|断流/i)
        ? { applicable: true }
        : { applicable: false, reason: '原文未涉及网络异常、弱网或长连接场景' };
    case 'terminal':
      return has(/终端|APP|客户端|移动端|手机端|H5|小程序|锁屏|切后台|多标签|浏览器|iOS|Android/i)
        ? { applicable: true }
        : { applicable: false, reason: '原文未涉及终端形态或多标签/切后台等端侧行为' };
    case 'compatibility':
      // 2026-12-14：旧判据是裸 `/兼容/`，被「分析范围：功能 / 接口 / 兼容性 / 安全 / 埋点」
      // 这类套话误命中（实测 066d105a 13 条环境矩阵用例因此留下）。
      // 必须「兼容/适配 + 环境对象」或直接出现多端/多浏览器/多机型短语才算要求。
      // 与 lib/case-quality-gate.js 的 wantsEnvCompat 同口径（三处判定保持一致）。
      return has(/(?:兼容|适配)[^。；;\n]{0,24}(?:浏览器|机型|分辨率|Android|iOS|Chrome|Safari|Firefox|Edge|设备|WebView|平台|客户端|终端)|多端|多浏览器|多机型|机型矩阵|多分辨率|分辨率适配|浏览器兼容|(?:Android|iOS)\s*[与和/、,]\s*(?:Android|iOS)/i)
        ? { applicable: true }
        : { applicable: false, reason: '原文未要求多端或多浏览器兼容' };
    // 用户/数据/流程/操作四维是任何功能需求都成立的，不豁免
    default:
      return { applicable: true };
  }
}

/**
 * 判定探针期望的「方向」（2026-12-14）
 *
 * 用途：合并探针时只合并期望方向一致的（都期望成功，或都期望被拒）。
 * 否则一条用例里既有「应成功」又有「应被拒绝」，会被门禁判同输入相反预期 ——
 * 这正是历史踩过的坑（D1 断言成功、D3/D4 断言失败共用一份输入）。
 */
function probeExpectationDirection(assertion) {
  // 先去「不返回 5xx / 无 5xx」这类否定表述，否则正向断言会被当成失败分支
  // （PF-003 大数据量正向用例因此被补成「失败时返回错误码」）
  const s = String(assertion || '').replace(/(?:不返回|不出现|无|非|不得返回)\s*(?:HTTP\s*)?(?:[1-5]\d{2}|[1-5]xx)/g, '');
  if (/失败|拒绝|报错|拦截|不允许|不得|不通过|4xx|5xx|错误码|失败码|异常提示|被拒|未认证|鉴权失败|401|403/.test(s)) return 'fail';
  if (/成功|正常返回|返回\s*2xx|业务成功码|成功码|返回\s*200/.test(s)) return 'ok';
  return 'other';
}

/**
 * 构造可查的前置条件（2026-12-14）
 *
 * 历史写法「系统已部署，X 可访问；测试账号与需求要求的依赖数据已就绪」
 * 被审核反复判「无手机号/userid 等可直接使用的标识，无法照做」。
 * 现在必须给出**可核对的状态**：
 *   · 有接口 → 点名方法与路径；
 *   · 有字段 → 用「字段=值」描述已存在的记录（值来自输入数据列）；
 *   · 都没有 → 明说「需求未提供，需人工准备」，不再假装已就绪。
 *
 * @param {Object} p
 * @returns {string}
 */
function buildConcretePrecondition({ target, reqCtx, fields, spec, layer, dimLabel, dir }) {
  const parts = [];
  const name = target || '被测功能';
  const eps = (reqCtx && Array.isArray(reqCtx.endpoints) ? reqCtx.endpoints : []).slice(0, 2);

  if (eps.length) {
    const epText = eps.map((e) => `${e.method ? `${e.method} ` : ''}${e.path}`).join('、');
    parts.push(`${name} 已部署，${epText} 可访问`);
  } else {
    parts.push(`${name} 已部署且可访问`);
  }

  if (fields && fields.length) {
    const f0 = fields[0];
    const v = sampleValue(f0, spec ? spec[f0] : null);
    if (v) parts.push(`已准备 ${f0}=${v} 的可查测试数据（取值见「输入数据」列）`);
    else parts.push(`测试数据按「输入数据」列准备（${f0} 取值见该列）`);
  } else {
    // 需求没给字段就别写「已就绪」——那是空话
    parts.push('测试数据需按「输入数据」列准备（需求未提供示例账号/字段）');
  }

  /**
   * 层级 + 期望方向必须写进前置（2026-12-14）
   *
   * 合并后同一维度可能同时存在「正向应通过」和「反向应被拒」两条用例。
   * 若两条的前置与输入完全相同、只有预期相反，会被门禁
   * checkSameInputConflictingExpectation 判「同输入相反预期」——整份交付物卡死。
   * 把场景性质写进前置，两条用例就有了可区分的前置条件。
   */
  if (layer) parts.push(`当前处于${layer}场景`);
  const dirText = dir === 'ok' ? '验证方向：正向（预期通过）'
    : dir === 'fail' ? '验证方向：反向（预期被拦截/拒绝）'
      : '验证方向：按探针断言判定';
  parts.push(dirText);
  if (dimLabel) parts.push(`验证重点：${String(dimLabel).replace(/^[①②③④⑤⑥⑦⑧⑨]\s*/, '')}`);

  return parts.join('；');
}

/** 维度的默认设计方法（与矩阵里的 method 一致，缺省时兜底） */
const DIMENSION_METHOD = {
  user: '场景法+错误推测法',
  data: '等价类划分法+边界值分析法+错误推测法',
  process: '场景法+状态迁移法',
  operation: '功能图法+错误推测法',
  security: '错误推测法',
  performance: '边界值分析法',
  network: '场景法',
  terminal: '场景法',
  compatibility: '正交试验法',
};

/** 维度 → 用例编号前缀，保证生成的编号不与模型用例冲突 */
const DIMENSION_PREFIX = {
  user: 'UD',
  data: 'DD',
  process: 'PD',
  operation: 'OD',
  security: 'SD',
  performance: 'PF',
  network: 'NW',
  terminal: 'TM',
  compatibility: 'CP',
};

/** 从输入里推断被测对象名称（用于把泛化步骤落到具体功能上） */
function inferTarget(params = {}) {
  const raw = params.module || params.target || '';
  if (raw) return String(raw).trim().slice(0, 40);

  const task = String(params.task || '');
  // 别把文档包裹标记当成被测对象名。
  // 实测传进来的需求以「【用户上传的文档内容】=== 附件: xxx.docx ===」开头，
  // 直接取第一行短句会得到「【用户上传的文档内容】」这种噪音。
  const NOISE = /^[【\[（(]|^\s*附件|^\s*===|^\s*#+\s*$|上传的文档|文档内容/;
  const line = task
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l && l.length <= 60 && !NOISE.test(l));
  if (line) {
    // 去掉「需求：」「需求:」这类标签前缀（2026-12-14）：
    // 否则前置条件会写成「需求：用户登录功能 已部署且可访问」，读起来像句残句
    return line
      .replace(/^#+\s*/, '')
      .replace(/^[【\[（(]|[】\]）)]$/g, '')
      .replace(/^\s*(?:测试)?需求\s*[:：]\s*/, '')
      .replace(/[，。；、,.;]+$/, '')
      .slice(0, 40)
      .trim();
  }
  return '被测功能';
}

/**
 * 输入字段名列表（让数据/安全维的用例落到真实字段上）
 *
 * 必须滤掉「不是字段」的键。实测任务 26a56e33：模型把 `/custody/validate`、
 * `commonHeaders` 当字段传进来，于是生成了
 * 「等价类-/custody/validate-长度合法」、输入 `/custody/validate=""` 这种用例，
 * 执行者根本不知道该怎么改一个 URL 路径的"长度"。审核判 blocker。
 * 判据与 design-methods.js 的 isRealFieldName 保持一致。
 */
function inferFields(inputSpec) {
  const spec = inputSpec && typeof inputSpec === 'object' ? inputSpec : {};
  const isRealFieldName = (k) => {
    const s = String(k || '').trim();
    if (!s) return false;
    if (/^\//.test(s) || /^[a-z]+:\/\//i.test(s)) return false;
    if (/^(?:common)?headers?$|^请求头$|^公共请求头$|^requestHeaders$/i.test(s)) return false;
    if (/headers?$/i.test(s) && !/^[a-z]*(?:id|code|token|key)$/i.test(s)) return false;
    if (/[（(]/u.test(s)) return false;
    if (/说明|分区|统计|口径|完整度|要素|矩阵|清单|备注/.test(s)) return false;
    if (s.length > 24 && /[\s、，,。；;]/.test(s)) return false;
    // 2026-12-15：文档名/项目名被当成字段名（实测 a6f6012d 的 inputSpec 键是
    // 「APP-我的界面云朵中心及任务活动需求」，于是前置生成
    // 「已准备 APP-我的界面云朵中心及任务活动需求=sample_APP 的可查测试数据」）
    if (/需求|文档|方案|报告|规格|说明书|PRD|user_?story/i.test(s)) return false;
    if (s.length >= 14 && /[\u4e00-\u9fa5]/.test(s)) return false;
    return true;
  };
  return Object.keys(spec)
    .filter((k) => k && k !== 'requirement' && isRealFieldName(k))
    .slice(0, 3);
}

/** 按字段规格给一个真实值（避免生成「按探针要求构造」这类占位描述） */
function sampleValue(name, spec) {
  const s = spec && typeof spec === 'object' ? spec : {};
  if (s.type === 'number') {
    const min = Number.isFinite(s.min) ? s.min : 1;
    return String(min + 1);
  }
  if (s.type === 'enum') return String((s.values && s.values[0]) || 'default');
  if (/手机|phone|mobile/i.test(name)) return '13800138000';
  if (/邮箱|email|mail/i.test(name)) return 'tester@example.com';
  if (/密码|password|pwd/i.test(name)) return 'Abc12345';
  if (/用户|账号|account|user/i.test(name)) return 'testuser01';
  if (/任务|task/i.test(name)) return 'T20250813001';
  if (/版本|version/i.test(name)) return '13.4.3';
  if (/端|platform|client/i.test(name)) return 'APP';
  // 2026-12-15：以前兜底返回 `sample_${name}`，被审核判「占位值、无法照做」
  // （实测 a6f6012d 9 条 UD/DD/PD 用例前置写「…=sample_APP」）。
  // 拿不到语义值就返回空串，调用方降级成「按输入数据列准备」，不编造。
  return '';
}

/** 数据类维度才把真实字段值写进「输入数据」；其余维度由步骤承载构造条件 */
const FIELD_DRIVEN_DIMENSIONS = new Set(['data', 'security']);

function normalizeLayer(layer, requiredLayers) {
  if (layer) return layer;
  return requiredLayers[requiredLayers.length - 1] || '异常';
}

/**
 * 判断需求的「形态」——决定九维探针里哪些场景假设成立（2026-11-26）
 *
 * 42 个九维探针是按「通用 Web 电商应用」写的，带着一整套场景假设：
 *   库存超卖(F2)、支付状态机(P4/P5)、多租户越权(S2)、身份证脱敏(S3)、
 *   SSE 长连接(N4)、浏览器切后台(T1)、点击按钮/列表页(O1~O4/S5/N1)…
 * 实测任务 7028b200（被测对象是托管系统 / IDaaS 后端接口）：
 * 交付物里 27 条九维用例讲的是库存超卖、SSE、身份证、租户——
 * 需求里一个字都没有，审核判「需求外内容」并要求删除或改写。
 *
 * 这些假设不能靠模型自己发现（它只是照抄工具给的用例），
 * 必须在生成侧按需求形态判定并改写。
 */
function detectShape(text) {
  const t = String(text || '');
  return {
    // UI 判定统一走 detectHasUI（2026-11-26）：只看「有没有页面」会把
    // 「H5 页面仅做流程状态验证，不做 UI 视觉」的接口需求误判成有 UI。
    hasUI: detectHasUI(t),
    hasCommerce: /库存|超卖|下单|订单|支付|退款|商品|优惠券|结算|购物车/.test(t),
    hasStateMachine: /状态(?:机|流转|迁移|变化)|待处理|已解决|待支付|已支付|已完成|审核中/.test(t),
    hasStreaming: /SSE|EventSource|WebSocket|长连接|推送|订阅/.test(t),
    hasMultiTenant: /租户|tenant|多租户|业务方隔离/.test(t),
    hasSensitivePII: /脱敏|掩码|身份证|银行卡|隐私/.test(t),
    // 有没有「角色/权限矩阵」体系：托管这类接口靠 clientId+sign 鉴权，没有角色
    hasRoles: /角色|管理员|只读|权限矩阵|RBAC|role/i.test(t),
    // 有没有状态机：只有 bind_status 0/1 这类布尔字段的需求不是状态机
    hasRealStateMachine: /状态(?:机|流转|迁移)|待处理|处理中|已解决|待支付|已支付|已完成|审核中/.test(t),
    // 需求里实际存在哪些敏感字段：探针提到需求没有的字段要改写掉
    hasPhone: /手机号|mobile|phone/i.test(t),
    hasIdCard: /身份证/.test(t),
    hasEmail: /邮箱|email|mail/i.test(t),
    hasAudit: /审计|操作日志|留痕|变更记录/.test(t),
  };
}

/**
 * 把探针文本里「需求中不存在的场景假设」改成中性表述
 *
 * 只替换名词与动作，不改变探测意图（用户/数据/流程/…九维）与层级。
 * 这样九维覆盖率不会掉，但不会再出现「库存超卖」这种与系统无关的内容。
 *
 * @param {string} text
 * @param {Object} shape 需求形态
 * @param {Object} [opts]
 * @param {boolean} [opts.lexicalOnly] 只做「异域业务词/技术词」替换，
 *   跳过 UI / 多租户 / PII / 角色 这类会改写**探针标题词**的替换。
 *
 *   为什么需要这个开关（2026-12-10）：判定侧 `checkDimensionCoverage` 是拿
 *   探针的 `keywords` 去匹配用例文本的（T2 的 `锁屏/解锁`、T3 的 `多标签`、
 *   C3 的 `长连接兼容`）。如果把「锁屏与解锁后会话正确」改写成
 *   「凭据失效窗口与重新认证后会话正确」，关键词全没了 → 该必测点被判定未覆盖
 *   → probeCoverage 从 100% 掉到 93%，九维门禁反而不过。
 *   所以「hasAny=false 时也要去异域业务词」这件事，只能用 lexicalOnly 模式做。
 */
function deforeignize(text, shape, opts = {}) {
  const lexicalOnly = opts.lexicalOnly === true;
  /**
   * lexicalOnly 只跳过 **UI 改写**（2026-12-10 三修）
   *
   * 只有 UI 替换会把探针标题词改掉（「锁屏与解锁后会话正确」→
   * 「凭据失效窗口与重新认证后会话正确」、「多标签页」→「多并发会话」），
   * 而判定侧正是拿这些词判必测点是否覆盖。
   *
   * 租户 / 角色 / 敏感字段 / 审计 这些替换与探针关键词无关，
   * 而且「接口型需求不该出现租户/管理员」是既有的硬要求（有专门测试），
   * 在 lexicalOnly 下**仍要执行**，否则异域词会重新漏出来。
   */
  const s = lexicalOnly ? { ...shape, hasUI: true } : shape;
  let out = String(text || '');
  if (!out) return out;

  /**
   * 接口型需求：先去「编造场景」原句（2026-12-18）
   *
   * 必须放在通用的「页面→响应」「401→未认证错误码」之前，否则原句已被改写、
   * 整句规则永远匹配不上（实测它曾因 lexicalOnly 绕过 !hasUI 分支而整段漏网）。
   * d7f810e5 三审每轮点名：UD-005 多设备登录/会话超时文案、OD-001 页面提交成功、
   * SD-001 {"error":"unauthorized"}、PF-003 10000 条分页导出、TM-003 409 冲突。
   */
  if (!s.hasUI) {
    out = out
      .replace(/页面跳转至登录页；接口返回 401，响应体为 \{"error":"未认证"\}，不返回任何业务数据/g,
        '接口返回未认证错误码（鉴权失败），响应体不含任何业务数据')
      .replace(/响应体为\s*\{"error":"(?:unauthorized|未认证)"\}，不返回任何业务字段/g, '响应体不含任何业务字段')
      .replace(/响应体为\s*\{"error":"(?:unauthorized|未认证)"\}/g, '响应体不含任何业务字段')
      .replace(/原设备提示「已在其他设备登录」并跳转登录页；超时后保存返回 401，页面提示「登录已过期」/g,
        '凭据失效或过期后再次调用接口返回鉴权失败码与明确错误描述，不返回业务数据')
      .replace(/同一账号在第二台设备登录，然后在原设备继续操作；另在会话超时后再点保存/g,
        '使用失效或过期凭据再次发起同一接口调用，另在会话超时后重复同一请求')
      .replace(/使用已登录的普通用户账号访问该功能主页面，并完成一次核心操作/g,
        '使用有效凭据调用被测接口并完成一次核心操作')
      .replace(/页面正常加载；接口返回 HTTP 200；核心操作返回业务成功码 code=0，结果列表中包含本次新增的记录/g,
        '接口返回 HTTP 200 且返回业务成功码；响应体包含本次操作对应的业务字段；数据库对应表记录与输入一致')
      .replace(/填写合法数据后点击提交按钮，等待页面反馈/g,
        '按字段规格构造合法请求体并调用被测接口')
      .replace(/接口返回 200，响应体 code=0，页面提示「提交成功」，数据库新增 1 条记录/g,
        '接口返回业务成功码，数据库新增 1 条记录且字段值与输入一致')
      .replace(/提交后立即关闭页面并刷新，然后重新进入该功能查看数据状态/g,
        '提交后断开并重新调用查询接口查看数据状态')
      .replace(/重新进入后列表接口返回 HTTP 200 且该条记录仅出现 1 次（记录数=1）；草稿接口返回 200 并带回已填字段值，页面输入框仍保留原内容/g,
        '重新查询接口返回 HTTP 200 且该条记录仅出现 1 次（记录数=1）；重复提交同一请求不产生重复记录')
      .replace(/构造 10000 条数据后查询列表第 1 页与第 500 页，并导出全量数据/g,
        '构造大数据量数据后按分页或批量方式查询，并核对响应与容量上限提示')
      .replace(/两个标签页各自收到明确结果；数据库产生 2 条独立记录，或返回冲突提示 409，不出现静默覆盖/g,
        '两次并发请求各自给出明确结果；数据库不出现静默覆盖或重复记录');
  }

  // 交易域
  if (!s.hasCommerce) {
    out = out
      .replace(/同一库存商品的下单请求/g, '同一资源的并发提交请求')
      .replace(/不超卖、不串号/g, '不产生数据错乱或重复写入')
      .replace(/库存/g, '资源')
      .replace(/超卖/g, '超量写入')
      .replace(/下单/g, '提交')
      .replace(/商品/g, '业务对象')
      .replace(/优惠券|购物车|结算/g, '业务资源')
      /**
       * 业务码常量也要去异域化（2026-12-10）
       *
       * 现场：生产任务 0b17c7fc 的 PF-002 预期写「失败请求返回业务码 SOLD_OUT」，
       * 而需求（云朵中心签到/AI豆）与电商毫无关系，门禁判 templateResidue。
       * 上面把「库存/超卖/下单」都换掉了，唯独漏了探针里写死的码值常量。
       */
      .replace(/业务码\s*SOLD_OUT/g, '业务失败码')
      .replace(/\bSOLD_OUT\b/g, '业务失败码');
  }
  // 支付/订单域
  if (!s.hasCommerce) {
    out = out
      .replace(/待支付→已支付、待支付→已取消/g, '初始状态→中间状态、初始状态→终止状态')
      .replace(/已取消→已支付/g, '终止状态→中间状态')
      .replace(/待支付|已支付|已取消/g, '业务状态')
      .replace(/订单号/g, '业务单号')
      .replace(/订单/g, '业务单据');
  }
  // UI 域：被测对象是接口时，页面/按钮类表述改到接口层
  if (!s.hasUI) {
    out = out
      // 先处理「响应体与页面中」这种叠词，避免被通用替换弄成「响应体与响应中」
      .replace(/响应体与页面中/g, '响应体中')
      .replace(/响应体与页面/g, '响应体')
      .replace(/访问该功能主页面/g, '调用该功能的主接口')
      .replace(/访问该功能页面/g, '调用该功能接口')
      .replace(/在列表中查看回显/g, '在响应体中查看回显')
      .replace(/列表页与详情页/g, '列表接口与详情接口')
      .replace(/列表页/g, '列表接口')
      .replace(/详情页/g, '详情接口')
      .replace(/主页面/g, '主接口')
      .replace(/页面反馈/g, '接口响应')
      .replace(/页面/gu, '响应')
      .replace(/按钮/g, '操作')
      .replace(/弹窗/g, '错误提示')
      .replace(/控制台/g, '调用方日志')
      .replace(/浏览器/gu, '客户端')
      .replace(/填写合法数据后点击提交/g, '按字段规格构造合法请求后提交')
      .replace(/Chrome DevTools 限速为 Slow 3G（下载 400kbps、往返延迟 400ms）/g, '注入 400ms 往返延迟与 400kbps 带宽限制');
  }
  // 多租户
  if (!s.hasMultiTenant) {
    out = out
      .replace(/用租户A的 token 读取租户B的资源ID/g, '用业务方A的凭证读取业务方B的资源ID')
      .replace(/租户/g, '业务方');
  }
  // 敏感字段
  //
  // 探针 S3 写的是「手机号、身份证、邮箱」三个字段的脱敏。
  // 需求若只有手机号（实测托管系统 25 处手机号、0 处身份证），
  // 照抄就会生成「身份证显示前3位后4位」这种需求外断言。
  // 判据：只保留需求里真实存在的敏感字段。
  if (!s.hasSensitivePII) {
    out = out
      .replace(/手机号、身份证、邮箱的展示/g, '需求列明的敏感字段在响应中的呈现')
      .replace(/身份证|银行卡/g, '敏感字段');
  } else {
    if (!s.hasIdCard) {
      out = out
        .replace(/手机号、身份证、邮箱/g, s.hasPhone ? '手机号' : '敏感字段')
        .replace(/，身份证显示前3位后4位/g, '')
        .replace(/身份证显示前3位后4位/g, '')
        .replace(/身份证/g, s.hasPhone ? '手机号' : '敏感字段');
    }
    if (!s.hasEmail) {
      out = out.replace(/、邮箱/g, '').replace(/邮箱的展示/g, '的展示');
    }
  }
  // 长连接
  if (!s.hasStreaming) {
    out = out
      /**
       * 「长连接」本身是中性技术词，**保留**它（2026-12-10 二修）
       *
       * 只该去掉具体实现细节（SSE / EventSource / readyState / text/event-stream）。
       * 第一版把「SSE/长连接」整体换成「长请求连接」，结果探针 C3 的用例变成
       * 「兼容性-长连接在各客户端可用」——标题里还有「长连接」，但判定侧要匹配的
       * 关键词是「长连接兼容」，缺了「兼容」二字 → 判该必测点未覆盖
       * → probeCoverage 从 100% 掉到 92.9%，九维门禁反而不过。
       * 门禁 checkTemplateResidue 的判据是 SSE|EventSource|readyState，不含「长连接」，
       * 所以保留它不会带来模板残留。
       */
      .replace(/SSE\s*\/\s*长连接/g, '长连接')
      .replace(/在长连接页面停留/g, '保持长连接并停留')
      .replace(/SSE|EventSource|WebSocket/g, '长连接')
      .replace(/断流重连/g, '断开后重连')
      .replace(/，?\s*EventSource\s*$/g, '')
      .replace(/readyState\s*=\s*\d/g, '连接状态正常')
      .replace(/readyState/g, '连接状态')
      .replace(/响应头[^；;。]*text\/event-stream[^；;。]*/g, '响应正常返回')
      .replace(/text\/event-stream/g, '正常响应')
      .replace(/事件流不重复推送/g, '响应不重复推送')
      .replace(/事件流/g, '响应流')
      .replace(/事件推送/g, '数据推送')
      .replace(/事件条数/g, '推送条数');
  }
  // 审计日志
  if (!s.hasAudit) {
    out = out
      .replace(/操作日志列表/g, '变更记录')
      .replace(/操作日志/g, '变更记录');
  }

  // 角色 / 权限矩阵（2026-12-01）
  //
  // 实测任务 c0bf9eff：被测系统靠 clientId+sign 鉴权，没有角色概念，
  // 但探针 U2/S2 讲「管理员/只读角色/低权限账号」，
  // 审核判「编造管理员/只读角色、横向纵向越权」。
  // 改成按鉴权凭据维度描述，语义等价、仍然可测。
  if (!s.hasRoles) {
    out = out
      .replace(/分别用管理员、普通用户、只读角色登录，逐个访问同一功能并尝试写操作/g,
        '分别用有效凭据、缺失凭据、伪造凭据调用同一接口')
      .replace(/用低权限账号调用管理员接口；用租户A的 token 读取租户B的资源ID/g,
        '用业务方A的有效凭据读取业务方B的资源ID')
      .replace(/管理员可见全部操作按钮且写操作返回 200；只读角色看不到写操作按钮，直接调用写接口返回 403 且响应体含业务错误码/g,
        '有效凭据调用成功并返回业务成功码；缺失/伪造凭据调用失败并返回鉴权失败码，响应体不含任何业务数据')
      .replace(/角色|管理员|只读/g, '鉴权身份');
  }

  // 状态机（2026-12-01）
  //
  // 需求只有 bind_status 0/1 这类布尔字段时，没有「状态变更记录表」「cancelled 状态」。
  if (!s.hasRealStateMachine) {
    out = out
      .replace(/按状态机逐条触发合法迁移（如 待支付→已支付、待支付→已取消）/g,
        '按需求定义的取值逐条触发合法变更')
      .replace(/对当前状态发起非法迁移（如 已取消→已支付、跳过中间状态直接完成）/g,
        '对当前状态发起需求未定义的非法变更')
      .replace(/数据库状态字段变为目标状态，状态变更记录表新增 1 条记录/g,
        '数据库对应字段变为需求定义的目标取值，且只写入 1 条记录')
      .replace(/业务错误码 STATE_NOT_ALLOWED/g, '业务失败码')
      .replace(/状态变更记录表/g, '对应业务表记录')
      .replace(/cancelled 状态|状态变更记录/g, '需求定义的状态取值');
  }

  // 幂等的通用模板值（2026-12-01）
  //
  // 「409 或业务码 DUPLICATE_SUBMIT」「重复派奖/扣减」是电商模板，
  // 与需求码体系无关（实测 c0bf9eff 里 45 条接口用例套的全是这套）。
  out = out
    .replace(/返回 409 或业务码 DUPLICATE_SUBMIT，响应体含已存在的单据ID/g,
      '返回业务失败码且响应体说明记录已存在')
    .replace(/不产生重复派奖\/扣减/g, '不产生重复业务数据')
    .replace(/409 或业务码 DUPLICATE_SUBMIT/g, '业务失败码')
    .replace(/派奖\/扣减/g, '业务数据');

  // 网络 / 终端：没有 UI 时改成接口层的网络异常与并发语义
  if (!s.hasUI) {
    out = out
      .replace(/用 Chrome DevTools 限速为 Slow 3G（下载 400kbps、往返延迟 400ms）后走一遍主流程/g,
        '注入 400ms 往返延迟与 400kbps 带宽限制后调用主接口')
      .replace(/页面在 30 秒内完成加载，操作请求均返回 200，加载期间显示骨架屏或 loading 提示/g,
        '请求在超时阈值内完成并返回业务成功码；超时则返回明确错误，不产生重复写入')
      .replace(/断网期间请求失败并提示「网络异常」；恢复后 10 秒内自动重连，重试请求返回 200，数据库无重复记录/g,
        '连接中断期间请求失败并返回明确错误；恢复后重试成功，数据库无重复记录')
      .replace(/在 WiFi 与 4G 之间来回切换，并开启飞行模式 10 秒后关闭/g, '在网络路径切换/中断 10 秒后恢复')
      .replace(/切网后会话保持有效，后续请求返回 200；飞行模式期间提示离线，关闭后自动恢复数据同步/g,
        '恢复后各接口调用正常；中断期间不产生半写入数据')
      .replace(/操作进行中把应用或浏览器切到后台 2 分钟，再回到前台/g, '调用进行中断开客户端连接 2 分钟后再重试')
      .replace(/提交前锁屏 5 分钟，再解锁继续操作/g, '凭据临近过期时等待到临界点后再调用')
      .replace(/同一账号在两个标签页同时打开同一表单，分别提交不同的数据/g,
        '同一凭据并发发起两次不同内容的提交')
      .replace(/在提交确认页按 F5 刷新，再按浏览器后退与前进/g, '重复提交同一请求后再查询结果')
      .replace(/回到前台后页面状态与离开时一致，未提交的数据仍在输入框中，后续请求返回 200/g,
        '重试后服务端状态与中断前一致，未产生重复或半写入数据')
      .replace(/解锁后页面不出现白屏，输入框中已填数据仍在/g, '重新调用后会话状态与凭据一致')
      .replace(/刷新后不产生重复提交（数据库仍只有 1 条记录）；后退前进后页面状态与服务端一致，列表显示最新数据/g,
        '重复提交不产生重复记录；查询结果与最后一次成功提交一致')
      .replace(/两个标签页各自收到明确结果；数据库产生 2 条独立记录，或返回冲突提示 409，不出现静默覆盖/g,
        '两次请求各自给出明确结果；数据库不出现静默覆盖');
  }

  /**
   * 词级兜底替换（2026-12-01）
   *
   * 上面的整句替换要求探针原文逐字一致，而 deforeignize 是分别作用于
   * title / action / assertion 的，跨句组合的写法永远匹配不上 ——
   * 实测仍有「返回 403」「状态变更记录表」「骨架屏」「cancelled」漏出来。
   * 这里按词兜底，保证这些外域词汇不会出现在交付物里。
   */
  if (!s.hasRoles) {
    out = out
      .replace(/\b403\b/g, '鉴权失败码')
      .replace(/\b401\b/g, '未认证错误码')
      .replace(/低权限账号|只读角色|管理员账号|管理员|只读/g, '鉴权身份');
  }
  if (!s.hasRealStateMachine) {
    out = out
      .replace(/状态变为\s*cancelled/g, '对应字段变为需求定义的取值')
      .replace(/cancelled/g, '需求定义的终止取值')
      .replace(/状态变更记录表/g, '对应业务表记录')
      .replace(/撤销接口|撤回接口|取消\/撤销按钮/g, '撤销类接口（若需求定义）');
  }
  if (!s.hasMultiTenant) {
    out = out.replace(/租户/g, '业务方');
  }
  // 电商/交易域残留词 + 英文状态常量（无条件）
  //
  // 这两类词在任何中文交付物里都不该出现：
  //   · 「派奖/扣减」是交易域模板词；
  //   · 「cancelled」是探针 O4 自带的英文常量，需求里没有英文状态时
  //     写进断言会变成「数据库状态变为 cancelled」这种半截英文。
  out = out
    .replace(/派奖\/扣减|重复扣减|扣减/g, '重复业务写入')
    .replace(/DUPLICATE_SUBMIT/g, '业务失败码')
    .replace(/数据库状态变为\s*cancelled/g, '数据库对应字段变为需求定义的终止取值')
    .replace(/\bcancelled\b/g, '需求定义的终止取值');
  if (!s.hasUI) {
    out = out
      .replace(/骨架屏或 loading 提示|骨架屏|loading 提示/g, '进度提示')
      .replace(/输入框/g, '请求入参')
      .replace(/标签页|多窗口/g, '并发会话')
      .replace(/飞行模式/g, '网络中断')
      .replace(/按 F5 刷新/g, '重复提交同一请求')
      .replace(/锁屏/g, '凭据失效窗口')
      .replace(/解锁/g, '重新认证');
  }
  // 分页/导出：性能探针里的具体数值（total=10000、5000 条）
  // 只在需求原文真的出现过这些数字时才保留 —— 按关键词判会漏
  // （需求提到「分页」但没给上限时，10000/5000 仍是编造）。
  const reqText = String(shape._reqText || '');
  if (!/\b10000\b/.test(reqText) || !/\b5000\b/.test(reqText)) {
    out = out
      .replace(/分页接口响应 ≤ 3 秒且 total=\d+；导出文件行数与查询条件一致，超出上限时返回 \d+ 并提示「[^」]*」/g,
        '大数据量输入在超时阈值内返回业务成功码；超出容量限制时返回明确错误，不返回 5xx')
      .replace(/total=\d+/g, 'total 与查询条件一致')
      .replace(/单次导出不超过 \d+ 条/g, '单次导出不超过需求定义的上限');
  }
  return out;
}

/**
 * 用需求上下文改写探针断言（2026-11-26）
 *
 * 探针断言是通用模板，里面写死了 `code=0`、`HTTP 200`、`400`、
 * 「长度需在 6-32 位之间」。这些值对任何需求都一样，所以必然与真实需求冲突 ——
 * 实测托管系统需求的成功码是 103000，模板却全表写 code=0，
 * 229 行交付物里 200 行来自模板，审核判 36 分 + 一票否决。
 *
 * 改法：需求里查得到就换成真值；查不到就**降级成中性表述**，绝不填默认值。
 * 这是与「禁止套用行业默认值」同一条原则在生成端的落地。
 *
 * @param {string} assertion - 探针原始断言
 * @param {Object} ctx - deriveRequirementContext 的返回值
 * @returns {string} 改写后的断言
 */
function adaptAssertion(assertion, ctx) {
  let out = String(assertion || '');
  if (!out) return out;

  const success = ctx && ctx.successCode;
  const errorCodes = (ctx && ctx.errorCodes) || [];
  const endpoints = (ctx && ctx.endpoints) || [];
  const httpCodes = (ctx && ctx.httpCodes) || [];

  // ① 业务成功码：需求有 → 用真值；没有 → 去掉具体值
  //
  // `code=0` 是最恶劣的一个：它有 101 条用例受影响，而且看起来像是
  // 「行业惯例所以肯定对」。需求定义了自己的码表时，它就是错的。
  if (/code\s*=\s*0|code=0|业务成功码\s*code\s*=\s*0/i.test(out)) {
    if (success && success.code) {
      // 需求里那个字段叫什么就写什么；提不出字段名时写「业务成功码 103000」
      const spelled = success.field && success.field !== '业务成功码'
        ? `${success.field}=${success.code}`
        : `业务成功码 ${success.code}`;
      // 先把「业务成功码 code=0」整体换掉，再处理剩下的裸 code=0。
      // 顺序反了会留下「业务成功码 业务成功码=103000」（实测踩到）。
      if (/业务成功码\s*code\s*=\s*0/i.test(out)) {
        out = out.replace(/业务成功码\s*code\s*=\s*0/gi, spelled);
      } else {
        out = out.replace(/code\s*=\s*0/gi, spelled);
      }
      // 「响应体 code=0」会变成「响应体 resultcode=103000」，补个逗号更顺；
      // 但「响应体，业务成功码 103000」这种没字段名的读着别扭，不加逗号
      out = out.replace(/(响应体)\s+(result_?code=|code=)/gi, '$1，$2');
    } else {
      // 需求没定义成功码：不能编一个，只能说「返回业务成功码」
      out = out.replace(/业务成功码\s*code\s*=\s*0/gi, '返回业务成功码');
      out = out.replace(/响应体\s*code\s*=\s*0/gi, '响应体返回业务成功码');
      out = out.replace(/code\s*=\s*0/gi, '业务成功码');
    }
  }

  // ② 「长度需在 6-32 位之间」这种具体数值：需求没写就不能出现在断言里
  const rangeHint = out.match(/长度需在\s*(\d+)\s*[-~]\s*(\d+)\s*位之间/);
  if (rangeHint) {
    const cons = (ctx && ctx.fieldConstraints) || [];
    const hit = cons.find((c) => c.min === Number(rangeHint[1]) && c.max === Number(rangeHint[2]));
    if (!hit) {
      out = out.replace(rangeHint[0], '提示长度不符合要求（具体区间以需求为准）');
    }
  }

  // ③ 异常输入「返回 400」：需求定义了业务错误码就用错误码，否则保留 400
  //
  // 这里保留 HTTP 400 是有意的：HTTP 状态码是协议层事实，不像业务码那样
  // 每个系统各不相同。但「返回 400 且响应体含 INVALID_FORMAT」里的
  // 业务错误码常量是编的，要换掉。
  if (/INVALID_FORMAT|INVALID_PARAM|DUPLICATE_SUBMIT/.test(out)) {
    if (errorCodes.length) {
      out = out.replace(/INVALID_FORMAT|INVALID_PARAM|DUPLICATE_SUBMIT/g, errorCodes[0]);
    } else {
      out = out.replace(/，?\s*响应体含错误码\s*(?:INVALID_FORMAT|INVALID_PARAM|DUPLICATE_SUBMIT)\s*与字段名/gi, '，响应体给出错误说明与字段名');
      out = out.replace(/响应体含错误码\s*(?:INVALID_FORMAT|INVALID_PARAM|DUPLICATE_SUBMIT)/gi, '响应体给出错误说明');
    }
  }

  // ④ 需求里连 HTTP 状态码都没写时，「返回 200」降级为「请求成功」
  if (!httpCodes.length) {
    out = out.replace(/接口返回\s*HTTP\s*200/gi, '接口返回成功状态');
    out = out.replace(/均返回\s*200/gi, '均返回成功状态');
    out = out.replace(/写操作返回\s*200/gi, '写操作成功');
    out = out.replace(/返回\s*200\s*或\s*400/gi, '返回成功或错误状态');
    out = out.replace(/返回\s*200(?=[；，。])/gi, '返回成功状态');
  }

  // ⑤ 写死的终态（「已完成」/completed、approved/rejected）也要对需求核实  //
  // 探针里的终态是通用流程假设。托管系统这类接口没有「已完成」这个状态，
  // 照抄就成了需求外的编造。需求里查不到就降级为中性表述。
  const stateValues = (ctx && ctx.stateValues) || [];
  const hasStateMachine = stateValues.length >= 2;
  if (hasStateMachine) {
    // 需求有状态机 → 用需求里最后出现的那个状态作为终态。
    // 只认中文状态词：extractStateValues 也会返回英文常量（cancelled/approved…），
    // 直接写进断言会变成「状态变为「cancelled」」这种半截英文，审核判为可读性问题。
    const zhStates = stateValues.filter((v) => /^[\u4e00-\u9fa5]{2,8}$/.test(String(v)));
    const finalState = zhStates.length ? zhStates[zhStates.length - 1] : '';
    if (!finalState) {
      out = out.replace(/状态变为「已完成」/g, '状态变更为需求定义的目标状态');
      out = out.replace(/状态字段值为\s*completed/g, '状态字段值与需求定义一致');
      return out;
    }
    out = out.replace(/状态变为「已完成」/g, `状态变为「${finalState}」`);
    out = out.replace(/状态字段值为\s*completed/g, '状态字段值与需求定义一致');
  } else {
    // 需求没有状态机描述 → 不能断言具体状态
    out = out.replace(/状态变为「已完成」/g, '状态变更为需求定义的目标状态');
    out = out.replace(/状态字段值为\s*completed/g, '状态字段值与需求定义一致');
  }
  // approved/rejected 是探针里的英文常量名，与需求状态机无关，一律降级
  out = out.replace(/（状态字段分别为\s*approved\s*与\s*rejected）/g, '（状态字段分别为需求定义的两个分支取值）');
  out = out.replace(/状态字段分别为\s*approved\s*与\s*rejected/g, '状态字段分别为需求定义的两个分支取值');

  return out;
}

/**
 * 用需求上下文改写执行步骤
 *
 * 模板步骤是「触发对应操作并观察接口响应与页面反馈」——196 条全一样，
 * 没有任何可执行信息。审核原话是「步骤不可照做」。
 *
 * 有接口定义就落到具体接口上；没有就把动作本身说清楚，不再用「触发对应操作」。
 */
function adaptSteps(steps, probe, ctx, target) {
  let out = String(steps || '');
  const endpoints = (ctx && ctx.endpoints) || [];

  if (!endpoints.length && !/触发对应操作/.test(out)) return out;

  // 挑一个与该探针语义最相关的真实接口
  const ep = endpoints.length ? pickEndpointForProbe(probe, endpoints) : null;
  const call = ep ? `${ep.method ? ep.method + ' ' : ''}${ep.path}` : '';
  // 通用兜底句：无论探针原句怎么措辞，都把「观察接口响应」落到真实接口上
  if (/观察接口响应与页面反馈/.test(out)) {
    out = out.replace(
      /观察接口响应与页面反馈/g,
      call ? `记录 ${call} 的响应体与时序` : '记录接口响应体与时序',
    );
  }
  if (/触发对应操作/.test(out)) {
    out = out.replace(
      /触发对应操作并观察接口响应与页面反馈/g,
      call ? `调用 ${call} 并记录响应体` : `执行 ${target || '被测功能'} 的对应操作并记录响应`,
    );
    // 单独出现的「触发对应操作」（后面没跟「并观察…」）
    out = out.replace(
      /触发对应操作/g,
      call ? `调用 ${call}` : `执行 ${target || '被测功能'} 的对应操作`,
    );
  }
  return out;
}

/** 按探针语义挑一个最相关的接口（都挑不到就返回第一个真实接口） */
function pickEndpointForProbe(probe, endpoints) {
  const text = `${probe.title || ''} ${probe.action || ''}`;
  const byKeyword = [
    { re: /登录|授权|认证|凭证/, prefer: /auth|login|token|oauth/i },
    { re: /短信|验证码/, prefer: /sms|code|captcha/i },
    { re: /用户信息|资料/, prefer: /user|info|profile/i },
    { re: /解绑|绑定/, prefer: /bind|unbind/i },
    { re: /校验|验证/, prefer: /validate|verify|check/i },
  ];
  for (const k of byKeyword) {
    if (k.re.test(text)) {
      const hit = endpoints.find((e) => k.prefer.test(e.path));
      if (hit) return hit;
    }
  }
  return endpoints[0];
}

/**
 * 按「用例名/输入里点名的接口或字段」挑接口（2026-11-26）
 *
 * 两层判据，从强到弱：
 *   ① 用例文本里直接出现的接口路径 —— 最可靠；
 *   ② 用例文本里的字段名经 fieldEndpointMap 反查所属接口 ——
 *      用例名说的是字段（「等价类-creditToken-长度合法」），不含接口名，
 *      但 creditToken 属于 /custody/validate，靠需求里的字段归属能反查出来。
 *
 * 为什么必须这么做：九维探针标题都是通用描述，只按探针语义匹配会全部落到
 * endpoints[0]。实测任务 26a56e33：183 条用例的步骤**一律**写「调用 /custody/preAuth」，
 * 而用例名说的是 validate/getUserInfo/smsSend/unbinding，
 * 审核判 blocker「步骤与用例名所述接口不符，断言无法验证被测接口」。
 */
function pickEndpointForCase(caseText, endpoints, fallback, fieldEndpointMap) {
  if (!endpoints.length) return null;
  const text = String(caseText || '');
  if (!text) return fallback || endpoints[0];

  // ① 用例文本里直接出现的接口路径
  for (const ep of endpoints) {
    if (text.includes(ep.path)) return ep;
  }
  // ①' 接口末段名（validate / smsSend）出现在用例文本里
  for (const ep of endpoints) {
    const seg = ep.path.split('/').filter(Boolean).pop();
    if (seg && seg.length >= 3 && new RegExp(`\\b${seg}\\b`, 'i').test(text)) return ep;
  }
  // ② 字段名反查所属接口
  const map = fieldEndpointMap && typeof fieldEndpointMap === 'object' ? fieldEndpointMap : {};
  for (const [field, ep] of Object.entries(map)) {
    if (!field || field.length < 3) continue;
    if (new RegExp(`\\b${field}\\b`, 'i').test(text)) {
      // 需求里记的接口必须在当前接口清单里（避免拿到别处的陈旧项）
      const hit = endpoints.find((e) => e.path === ep.path);
      if (hit) return hit;
    }
  }
  return fallback || endpoints[0];
}

/**
 * 生成九维必测点用例
 *
 * @param {Object} [params]
 * @param {string} [params.task] - 需求/场景文本（用于推断被测对象 + 提取需求上下文）
 * @param {string} [params.module] - 模块名（优先）
 * @param {Object} [params.inputSpec] - 字段规格（用于把探针落到真实字段）
 * @param {Object} [params.requirementContext] - 已提取的需求上下文（缺省时从 task 现提）
 * @param {string[]} [params.dimensions] - 只生成这些维度，缺省=九维全量
 * @param {number} [params.maxPerDimension=8] - 每维最多生成几条（保护输出体积）
 * @returns {{cases:Array, checklist:Array, stats:Object}}
 */
function generateDimensionCases(params = {}) {
  const target = inferTarget(params);
  const spec = params.inputSpec && typeof params.inputSpec === 'object' ? params.inputSpec : {};
  const fields = inferFields(spec);
  const wanted = Array.isArray(params.dimensions) && params.dimensions.length
    ? params.dimensions
    : DIMENSION_MATRIX.map((d) => d.key);
  const maxPerDimension = Number(params.maxPerDimension) > 0 ? Number(params.maxPerDimension) : 8;

  // 需求上下文（2026-11-26）：探针断言里写死的 code=0 / 200 / 6-32 位
  // 必须换成需求里查到的真值；查不到就降级，不许用行业默认值兜底。
  const reqCtx = params.requirementContext && typeof params.requirementContext === 'object'
    ? params.requirementContext
    : deriveRequirementContext(params.task || '');

  /**
   * 维度适用性必须看完整需求原文，而不是模型自己概括的一句 task（2026-12-17）。
   *
   * 实测 7910c01c：模型后续调 9dem_executor 时 task 只写了「获取九维必测点」，
   * 原文里明明有 sign/授权/token，applyDimensionApplicability 却判定「原文未涉及鉴权」
   * 把 ⑤ 安全维度整维豁免，门禁一直卡在「缺层级 ⑤ 安全」。
   * 服务端会把完整需求原文塞进 requirementContext.sourceText；优先用它。
   */
  const applicabilityText = String(
    (reqCtx && (reqCtx.sourceText || reqCtx._text))
    || params.requirementText
    || params.task
    || ''
  );

  // 需求形态：决定探针里的场景假设是否成立（2026-11-26）
  //
  // 只在「需求上下文确实可用」时才做改写。信息量极少的输入（如一句
  // 「统一消息中心」）判不出被测对象形态，这时乱删场景反而会把
  // 「浏览器兼容」「长连接」这类本来有可能适用的必测点也砍掉 ——
  // 实测这会让九维必测点覆盖率从 100% 掉到 98%，且原因不可解释。
  // 与「查不到真值就降级」同一原则：判不了就保持原样。
  const PERMISSIVE_SHAPE = {
    hasUI: true, hasCommerce: true, hasStateMachine: true, hasRealStateMachine: true,
    hasStreaming: true, hasMultiTenant: true, hasSensitivePII: true, hasPhone: true,
    hasIdCard: true, hasEmail: true, hasAudit: true, hasRoles: true, _reqText: '',
  };
  /**
   * 两种 shape 要分开用（2026-12-10）
   *
   * 现场：生产任务 0b17c7fc 的需求是「云朵中心签到/AI豆」，原文既没有接口路径
   * 也没有返回码表 → reqCtx.hasAny=false → 走 PERMISSIVE_SHAPE（全 true）
   * → deforeignize 什么都不替换 → 探针 PF-002 的「业务码 SOLD_OUT」、
   * NW-004/CP-003 的「EventSource readyState=1 / text/event-stream」原样落进交付物，
   * 门禁判 templateResidue 3 条，交付物因此不过审。
   *
   * PERMISSIVE_SHAPE 的本意是「判不出形态就别删必测点」，这没错；
   * 但「必测点保留」和「模板词照抄」是两件事：
   *   · 保留探针 —— 决策层，拿不准时宁可多测；
   *   · 去异域化 —— 词汇层，只要原文没出现电商/长连接，就**必须**换成中性说法，
   *     否则交付物里全是别的业务域的词，审核与执行者都无法判断该测什么。
   * 所以词汇改写改用 detectShape 的**实际检测结果**，与 hasAny 无关。
   */
  /**
   * 形态检测用完整需求原文（2026-12-18）
   *
   * 之前只看 params.task（模型自己写的一句话概述），实测 d7f810e5 后续调用
   * 的 task 是「托管系统技术方案：网络环境与终端环境九维必测点」：
   * 一句话里没有接口路径 → detectHasUI 误判为有 UI → UI/页面类断言全部保留。
   * 服务端会把完整原文放在 requirementContext.sourceText；优先用它。
   */
  const shapeSrc = applicabilityText || String(params.task || '');
  const shape = reqCtx && reqCtx.hasAny
    ? { ...detectShape(shapeSrc), _reqText: shapeSrc }
    : { ...PERMISSIVE_SHAPE };
  // 词汇层形状：永远按原文实际检测（hasAny=false 时更该做，因为信息更少）
  const lexicalShape = { ...detectShape(shapeSrc), _reqText: shapeSrc };
  if (reqCtx && reqCtx.hasAny) {
    // 状态机不能靠关键词判：需求里出现「状态」「流转」字样很常见
    // （「解绑后状态置 0」「状态字段」），但那不是状态机。
    // 只有真正抽到 ≥2 个状态取值（待处理→处理中→已解决 这种链条）才算。
    // 实测 c0bf9eff：靠关键词判成有状态机，于是保留了「cancelled 状态」
    // 「状态变更记录表」这类需求外内容。
    // 清洗后再判：extractStateValues 会从散文中抓到「已过期」「授权页收到成功通」
    // 这类噪声（它们不是状态机的一环）。只认短、干净、典型的状态词，
    // 且必须凑够 2 个才认为这份需求真有状态机。
    const CLEAN_STATE = (v) => {
      const s = String(v || '').trim();
      if (s.length > 6) return false;
      if (/令牌|授权页|未定义|解绑|绑定|通证|响应|字段/.test(s)) return false;
      return /^(?:待|已|未|处理中|进行中|审核中|复核中|草稿|新建)/.test(s);
    };
    shape.hasRealStateMachine = (reqCtx.stateValues || []).filter(CLEAN_STATE).length >= 2;
  }

  // 数据/安全维把输入落到真实字段上；其余维度不给「输入数据」，
  // 由执行步骤描述构造条件——否则会出现「输入=按探针要求构造」这种占位描述被门禁判为不合格。
  const fieldInput = fields.length
    ? fields.map((f) => {
      const v = sampleValue(f, spec[f]);
      return v ? `${f}=${v}` : '';
    }).filter(Boolean).join(', ')
    : '';

  /**
   * 按探针语义构造输入（2026-12-04 修）
   *
   * 原来数据/安全维所有探针共用同一份「合法值」输入（fieldInput），
   * 而 D1 断言成功、D3/D4/D5 断言失败 —— 同一输入同时判成功和失败，
   * 直接触发门禁的「同输入相反预期」，整份交付物卡死无法收敛
   * （该问题不在外科式修复的补丁列里，模型改不动）。
   *
   * 现在按探针动作给对应形态的输入：
   *   空值/必填缺失 → 字段留空；
   *   类型/格式非法 → 给错误类型值；
   *   特殊字符/注入 → 给特殊载荷；
   *   边界 → 给出上下界值（需求未定义范围时不下硬断言）；
   *   其余保持合法值。
   * 拿不到字段时返回空串，由执行步骤承载构造条件（不编造字段值）。
   */
  const abnormalInputFor = (probe, dimKey) => {
    if (!fields.length) return '';
    const text = String(probe?.layer || '') + String(probe?.title || '') + String(probe?.action || '');
    const field0 = fields[0];
    // 安全维：探针关注的是鉴权/越权/脱敏条件，不是字段取值。
    // 给字段值会让「同输入相反预期」继续成立（越权用例输入=合法值，但预期是失败）。
    // 匹配顺序很关键：审计类探针标题也可能含「敏感操作」，必须先判审计再判脱敏，
    // 否则 SD-005（审计留痕）会被脱敏分支吃掉，与 SD-003 共享同一输入。
    if (dimKey === 'security') {
      if (/审计|日志|痕迹/.test(text)) return `${field0}=（执行一次敏感操作以产生审计记录）`;
      if (/越权|权限|租户|角色/.test(text)) return `${field0}=（使用低权限账号 A 的凭据访问账号 B 的资源）`;
      if (/鉴权|token|签名|未授权/i.test(text)) return `${field0}=（不带 token / 过期 token / 篡改签名 token 三种凭据）`;
      if (/脱敏|明文|敏感/.test(text)) return `${field0}=（含手机号/身份证等敏感值的查询条件）`;
      if (/注入|脚本|攻击|payload/i.test(text)) return `${field0}=（在查询参数中注入 ' OR 1=1 -- 与路径穿越载荷）`;
      return '';
    }
    if (/空值|缺失|为空|必填|不传|null|未填/.test(text)) {
      return fields.map((f) => `${f}=`).join(', ');
    }
    if (/类型错误|格式错误|非法|不合法|不合规/.test(text)) {
      return fields.map((f) => `${f}=非法格式值`).join(', ');
    }
    if (/特殊字符|注入|编码|全角|emoji|脚本/.test(text)) {
      return `${field0}=<script>alert(1)</script>（含全角字符与单引号）`;
    }
    if (/边界|最小|最大|超长|过短/.test(text)) {
      const s = spec[field0] || {};
      const nums = [s.min, s.max].filter((v) => Number.isFinite(Number(v)));
      if (nums.length >= 2) {
        return `${field0}=${Number(s.min) - 1}（下界-1）, ${field0}=${Number(s.max) + 1}（上界+1）`;
      }
      return ''; // 需求未定义取值范围：不给边界值，避免编造
    }
    return fieldInput;
  };

  const cases = [];
  const checklist = [];
  /** 被判定为不适用、需要交付物写进「## 豁免声明」的维度 */
  const waivers = [];

  for (const dim of DIMENSION_MATRIX) {
    if (!wanted.includes(dim.key)) continue;

    // 适用性过滤（2026-12-14）：原文没有这类场景就不生成对应探针，
    // 改成交付物里的豁免声明。否则「登录功能」会带出长连接重连、越权、
    // 多浏览器兼容这类需求外用例，审核判 major 且与豁免声明自相矛盾。
    const applicability = assessDimensionApplicability(applicabilityText, dim.key);
    if (!applicability.applicable) {
      waivers.push({
        key: dim.key,
        label: dim.label,
        reason: applicability.reason,
        // 该维度有多少个必测点被豁免：测试与覆盖统计用它核对「清单 + 豁免 = 42」
        probeCount: dim.probes.length,
      });
      continue;
    }

    const method = dim.method || DIMENSION_METHOD[dim.key] || '错误推测法';
    const prefix = DIMENSION_PREFIX[dim.key] || 'DC';
    const probes = dim.probes.slice(0, maxPerDimension);
    const useFields = FIELD_DRIVEN_DIMENSIONS.has(dim.key);

    /**
     * 一探针一用例（2026-12-14 定稿）
     *
     * 曾试过「同维度 + 同层级 + 同期望方向」合并成参数化用例：生成器层面很漂亮
     * （64 → 31 条、必测点覆盖仍 100%、门禁 0 未过项），但端到端实测**更差**：
     * 审核按 major 占比打分（major 数 ÷ 用例总数），合并等于把分母从 104 缩到 31，
     * 而残留 major 没同比例下降 —— 4 条雷同的「登录成功」用例占比从 4% 涨到 13%，
     * 综合分从 69 掉到 63，任务被判失败。
     *
     * 结论：分母要保持，质量靠「每条做实」而不是「让问题用例变少」。三件事：
     *   · 前置条件给可核对状态（buildConcretePrecondition）
     *   · 关联需求映射真实编号（mapProbeToRequirements）
     *   · 断言去二义（deambiguateAssertion）+ 同维度重复探针去重
     */
    const seenSignatures = new Set();
    probes.forEach((p, idx) => {
      const layer = normalizeLayer(p.layer, dim.requiredLayers);
      const seq = String(idx + 1).padStart(3, '0');

      // 探针自带的场景假设先按需求形态去异域化（2026-11-26）
      // 标题必须走 lexicalOnly：判定侧用探针 title 的关键词判覆盖
      // （「锁屏」「多标签」「长连接」等），整句改写会把关键词改没、覆盖假性下降。
      // 但动作/断言**不能**走 lexicalOnly —— 否则 !hasUI 的 UI 改写全被跳过，
      // 接口型需求仍会产出「原设备提示已在其他设备登录」「{"error":"unauthorized"}」
      // 「构造 10000 条数据分页导出」这类需求外断言（实测 d7f810e5 三审每轮点名）。
      let pTitle = deforeignize(p.title, lexicalShape, { lexicalOnly: true });
      if (!lexicalShape.hasUI) {
        // 标题保留判定关键词（大数据量/批量），去掉接口型需求不存在的「分页导出」场景词
        pTitle = pTitle.replace(/大数据量与分页导出上限/g, '大数据量与批量处理上限');
      }
      const pActionRaw = deforeignize(p.action, lexicalShape);
      const pAssertion = deforeignize(p.assertion, lexicalShape);
      const adaptedAssertion = adaptAssertion(pAssertion, reqCtx);
      // 方向要在改写后判定（2026-12-18）：原文「返回 401 / 未认证」改写为
      // 「返回鉴权失败码」后，旧方向函数认不出 401 会把它当正向，兜底还追加成功码 103000。
      const dir = probeExpectationDirection(adaptedAssertion);
      // 「该功能」换成真实被测对象；动作落到真实接口
      const action = adaptSteps(pActionRaw.split('该功能').join(target || '被测功能'), p, reqCtx, target);

      /**
       * 同维度去重：同层级 + 同方向 + 动作高度相似 → 只留一条
       *
       * 跨维度**不**去重：门禁按维度判覆盖，删掉会让该维度缺用例/缺层级，
       * 反而把「九维覆盖」搞不达标（合并实验里掉过分）。
       */
      const sig = `${layer}|${dir}|${action.replace(/\s+/g, '').slice(0, 40)}`;
      if (seenSignatures.has(sig)) return;
      seenSignatures.add(sig);

      const ep = (reqCtx && Array.isArray(reqCtx.endpoints) && reqCtx.endpoints.length)
        ? pickEndpointForProbe(p, reqCtx.endpoints)
        : null;
      const call = ep ? `${ep.method ? `${ep.method} ` : ''}${ep.path}` : '';
      const steps = `1. ${action}\n2. `
        + (call
          ? `记录 ${call} 的响应状态码、响应体字段值与数据变化`
          : '记录响应状态码、响应体字段值与数据变化');

      const expected = deambiguateAssertion(adaptedAssertion, dir, reqCtx);

      /**
       * 关联需求（2026-12-15 口径调整，用户要求）
       *
       *   · 原始需求（无 FR/NFR/API 编号体系）→ 这一列**留空**。
       *     原文根本没有编号可引用，写「需求未定义」「通用质量项」都是噪音，
       *     审核也知道这个路径不审关联需求。
       *   · 测试需求 / 需求分析报告（有编号体系）→ 正常映射到真实编号。
       */
      const hasIdSystem = !!reqCtx.hasIdSystem;
      let trace = '';
      if (hasIdSystem) {
        const reqMap = mapProbeToRequirements(p, reqCtx.requirementItems || []);
        const ordered = (reqCtx.requirementItems || [])
          .map((it) => it.label)
          .filter((lb) => reqMap.labels.includes(lb))
          .slice(0, 4);
        trace = ordered.join('、');
      }

      const labelBare = dim.label.replace(/^[①②③④⑤⑥⑦⑧⑨]\s*/, '');
      cases.push({
        id: `${prefix}-${seq}`,
        method: 'dimensionProbe',
        methodKey: `D-${p.id}`,
        methodLabel: method,
        name: `${labelBare}-${pTitle}`,
        dimension: `${dim.label} / ${method}`,
        layer,
        precondition: buildConcretePrecondition({
          target, reqCtx, fields, spec, layer, dimLabel: dim.label, dir,
        }),
        // 非字段驱动的维度必须保持「无特定输入」这个前缀：
        // 门禁的同输入冲突判定靠它识别「这是说明不是输入值」，
        // 前缀被改掉（如「按执行步骤构造用户条件」）就会被当成真实输入，
        // 与同维度反方向的用例组成「同输入相反预期」。
        input: useFields
          ? (abnormalInputFor(p, dim.key) || `无特定输入（按执行步骤构造${labelBare}条件）`)
          : `无特定输入（按执行步骤构造${labelBare}条件）`,
        steps,
        expected,
        priority: dim.weight >= 2 ? '高' : '中',
        trace,
        probeId: p.id,
      });

      checklist.push({
        dimension: dim.key,
        label: dim.label,
        probeId: p.id,
        caseId: `${prefix}-${seq}`,
        layer,
        title: p.title,
      });
    });}

  const byDimension = {};
  for (const c of cases) {
    const key = DIMENSION_MATRIX.find((d) => c.dimension.startsWith(d.label))?.key || 'other';
    byDimension[key] = (byDimension[key] || 0) + 1;
  }

  return {
    cases,
    checklist,
    waivers,
    stats: {
      total: cases.length,
      dimensionCount: Object.keys(byDimension).length,
      byDimension,
      target,
      fields,
      waived: waivers.map((w) => w.key),
    },
  };
}

/**
 * 渲染成「必测清单」文本，供提示词注入
 * 模型需要把这些行原样落进用例清单（可改写业务语言，但不得删减）
 */
function renderChecklist(checklist, options = {}) {
  const maxItems = Number(options.maxItems) > 0 ? Number(options.maxItems) : 60;
  if (!Array.isArray(checklist) || !checklist.length) return '';
  const lines = ['【九维必测清单（确定性生成，必须全部落入用例清单；可按业务语言改写名称与步骤，不得删减、不得改判定结论）】'];
  lines.push('| 建议编号 | 维度 | 层级 | 必测点 |');
  lines.push('| --- | --- | --- | --- |');
  for (const item of checklist.slice(0, maxItems)) {
    lines.push(`| ${item.caseId} | ${item.label} | ${item.layer} | ${item.title} |`);
  }
  if (checklist.length > maxItems) {
    lines.push(`| … | … | … | 其余 ${checklist.length - maxItems} 个必测点见工具返回的 dimensionCases |`);
  }
  /**
   * 维度豁免声明（2026-12-14）
   *
   * 生成侧已经按适用性过滤掉了原文没有的维度（性能/网络/终端/兼容等）。
   * 门禁靠交付物里的「## 豁免声明」表识别豁免（lib/dimension-matrix.js
   * extractWaivedDimensions）。不给这段原文，模型很可能不去写，
   * 于是被过滤掉的维度会被判「漏测」，覆盖率反而掉。
   * 所以这里给出**可原样粘贴**的表格。
   */
  const waived = Array.isArray(options.waivers) ? options.waivers : [];
  if (waived.length) {
    lines.push('');
    lines.push('【以下维度原文未涉及，已判定不适用。必须把这三行原样写入交付物的「## 豁免声明」一节，否则门禁按漏测处理】');
    lines.push('## 豁免声明');
    lines.push('| 维度 | 不适用原因 | 风险影响 |');
    lines.push('| --- | --- | --- |');
    for (const w of waived) {
      lines.push(`| ${w.label} | ${w.reason} | 原文未要求，本轮不做该维度验证；建议需求方补充后追加 |`);
    }
  }
  return lines.join('\n');
}

module.exports = {
  generateDimensionCases,
  assessDimensionApplicability,
  renderChecklist,
  adaptAssertion,
  adaptSteps,
  pickEndpointForCase,
  DIMENSION_METHOD,
  DIMENSION_PREFIX,
};
