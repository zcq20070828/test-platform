/**
 * 测试用例交付物「确定性质量门禁」（2026-11-05）
 *
 * 背景：实测一份 136 条用例的交付物，42% 的预期结果无法判定对错（「被接受」「正常处理」
 * 这类描述），13% 的输入是占位值（`phone="AAAAAAAAAAA"`、`password=33位字符`），
 * 但三审给了 82/85/78 分放行——因为审核只能看形式，看不出「结论不可验证」。
 *
 * 这里的 6 项检查全部是规则可判定的，不调用 LLM：
 *   结果可复现、可审计、零 token 成本，作为**硬伤闸门**挡在审核之前。
 *
 * 注意：本模块只做判定与可自动修复的替换，**不编造**预期结果——
 * 缺断言的一律标 needsAssertion 交给模型定向补。
 */

import {
  extractDimensions,
  normalizeLayer,
  checkDimensionCoverage,
  listUncoveredProbes,
} from './dimension-matrix.js';
import {
  extractAiDimensions,
  inspectAiAssertion,
  checkAiRiskCoverage,
  listUncoveredAiProbes,
} from './ai-risk-matrix.js';

// ============================================================
// 1. 断言识别：预期结果是否可判定
// ============================================================

/**
 * 引号包裹的具体文案：中英文各种引号都要认
 *
 * 实测教训（2026-11-10，任务 590f）：47 条被判定「预期结果不可判定」的用例里，
 * 10 条是「顶栏显示文案“玩转AI云盘赢豪礼”」这种**带具体原文**的可判定断言，
 * 只因引号用的是中文弯引号 “ ” 而没被识别。误杀会让模型白改一遍、用户白等，
 * 更糟的是把「本已合格」的用例报成缺陷，审核也跟着重复扣分。
 */
const QUOTED_TEXT = /[“”「」『』"'‘’][^“”「」『』"'‘’\s]{2,}[“”「」『』"'‘’]/;

/** 具体 UI / 页面对象（与「正常」「正确」这类评价词区分开） */
const UI_OBJECT = /(?:手机号|掩码|验证码|二维码|输入框|下拉框|复选框|按钮|图标|列表|榜单|卡片|弹窗|浮窗|蒙层|骨架屏|进度条|分页|标签页|面包屑|提示条|文案|toast|loading|加载中)/i;

/** 强断言：出现任一即认为「可判定」 */
const ASSERTION_PATTERNS = [
  { type: 'status', re: /\b(?:HTTP\s*)?[1-5]\d{2}\b/ },                       // 200 / 401 / HTTP 500
  { type: 'status', re: /状态码|返回码|错误码|业务码|响应码/ },
  { type: 'field', re: /字段|响应体|返回值|token|JWT|traceId|data\.|\bjson\b/i },
  // 注意：不能用 \b 收尾——JS 的 \b 基于 ASCII，中文字符后不成立
  { type: 'numeric', re: /\d+\s*(?:次|条|个|分钟|秒|小时|ms|元|%|QPS|TPS)(?![\d])/ }, // 5 次 / 30 分钟
  { type: 'numeric', re: /(?:等于|等于为|>=|<=|≥|≤|大于|小于|超过|不超过)\s*\d/ },
  { type: 'redirect', re: /跳转|重定向|返回首页|回到登录页|刷新页面/ },
  // 引号包裹的具体原文：最硬的证据，任何引号体系都算
  { type: 'quoted', re: QUOTED_TEXT },
  // 具体 UI 元素 + 出现/消失/置灰等可观测变化
  { type: 'ui', re: /(?:显示|展示|出现|呈现|回显|渲染|隐藏|消失|置灰|高亮|可点击|不可点击|可滑动|居中|对齐)/ },
  { type: 'db', re: /数据库|落库|写入|记录数|计数|状态变为|状态更新为/ },
  // 负向结果：拒绝/拦截/报错本身就是可观测的（能判断「有没有被挡住」）
  { type: 'reject', re: /拒绝|拦截|阻断|不允许|禁止|不通过|报错|失败并|抛出|无法(?:登录|提交|进入)/ },
  // 「不产生副作用」这类负向可观测结果（注入不执行、不重复写入、不泄露明文）
  { type: 'reject', re: /不(?:执行|弹窗|注入|增加|减少|泄露|发放|重复|回显明文|越权|串号|超卖)/ },
];

/**
 * 弱描述：只描述「通过/正常」而没有可观测证据
 *
 * 这里的模式**优先于**强断言：像「未登录态展示正确」同时含「展示」（强断言词）
 * 和「正确」（评价词），必须先判弱——「正确」是什么没人知道，不能因为出现
 * 「展示」就放行。所以 inspectAssertion 先跑 WEAK 再跑强断言。
 */
const WEAK_PATTERNS = [
  /^(?:功能)?(?:正常|正确|成功)(?:处理|返回|执行)?[。.]?$/,
  /(?:被)?(?:接受|认可)(?:，|,)?(?:进入|继续)/,
  /校验通过[。.]?$/,
  /(?:可)?正常(?:登录|提交|处理|返回|显示)[。.]?$/,
  /符合预期[。.]?$/,
  /无异常[。.]?$/,
  /按预期(?:执行|返回|处理)[。.]?$/,
  // 「XX 展示正确 / 显示正常 / 功能可用」：有评价词但没有可观测目标
  /^(?:未登录态|登录态|页面|功能|状态|结果)?(?:展示|显示|呈现|表现|运行)?(?:正常|正确|无误|可用|良好|顺畅)[。.]?$/,
  // 整句只剩「XX 可用，无 YY 错乱」这种没有具体判据的描述
  /(?:功能|页面|流程)?可用[,，]?(?:无|没有)(?:状态)?(?:错乱|异常|报错)[。.]?$/,
];

/**
 * 判定预期结果是否可验证
 *
 * 判定顺序：**先弱后强**。「未登录态展示正确」既含强断言词「展示」又含评价词「正确」，
 * 先判弱才不会误放行；反过来「显示文案“xxx”」不含评价词，正常走强断言。
 *
 * @param {string} expected
 * @returns {{ verifiable: boolean, assertionType: string|null, reason: string }}
 */
export function inspectAssertion(expected, ctx = {}) {
  const text = String(expected || '').trim();
  if (!text) return { verifiable: false, assertionType: null, reason: '预期结果为空' };

  /**
   * 二义判据不是强证据（2026-12-02 修）
   *
   * 「返回 HTTP 200 或业务成功码」里有状态码字样，按下面的 hasStrongEvidence
   * 会被当成客观判据直接放行。但它是**二选一** —— 执行者不知道按哪个验收，
   * 与「正常处理」这种弱断言在可判定性上是一回事。
   *
   * 实测任务 3aecc61b：109 条 DC 基线用例的预期全是这个句式
   * （系统自己的 strengthenAssertion 补出来的），门禁判「可用率 100%」，
   * 而审核判 5 个 assertion major（「无文案/字段值/状态码，不可判定」）。
   * 两边口径打架，用户看到的就是「门禁说 100% 达标、审核却一直不通过」。
   *
   * 所以：先把二义片段从文本里剔掉，再看剩下的还有没有强证据。
   * 只有二义判据、没有其它客观判据 → 判弱断言。
   *
   * ctx 必须透传（2026-12-10）：6xx/4xx 区间在「原文有业务码体系」时也不是有效判据，
   * 而那一条判据要用 successCode/errorCodes，不透传就永远不生效。
   */
  const ambiguityIssues = inspectAssertionAmbiguity(text, ctx).issues;
  if (ambiguityIssues.length) {
    return {
      verifiable: false,
      assertionType: null,
      reason: `断言口径不唯一：${ambiguityIssues[0]}`,
    };
  }

  // 命中弱模式时，只有当句中有「强证据」才豁免。
  //
  // 强证据 = 状态码 / 引号原文 / 数值判据。
  // **UI 名词（手机号/按钮/弹窗）不算强证据**：「手机号被接受，进入密码校验」
  // 既有 UI 名词又只有「被接受」这种评价，仍然是弱断言。
  // 这条边界很容易搞错 —— 我第一版把 UI_OBJECT 也算进去，直接弄坏了
  // 已有的「被接受，进入校验」用例（门禁最早就是为这类句子写的）。
  const hasStrongEvidence = QUOTED_TEXT.test(text)
    || /\b(?:HTTP\s*)?[1-5]\d{2}\b/.test(text)
    || /状态码|返回码|错误码|业务码|响应码/.test(text)
    || /(?:=|＝|为|达到)\s*[\d.]+\s*(?:%|元|次|条|个|秒|ms)?/.test(text);

  for (const w of WEAK_PATTERNS) {
    if (!w.test(text)) continue;
    if (hasStrongEvidence) break; // 句中有客观判据 → 不是弱断言
    return { verifiable: false, assertionType: null, reason: '仅描述「正常/通过」，无可观测证据' };
  }

  const hasConcrete = hasStrongEvidence || UI_OBJECT.test(text);

  for (const p of ASSERTION_PATTERNS) {
    if (p.re.test(text)) return { verifiable: true, assertionType: p.type, reason: '' };
  }
  if (hasConcrete) return { verifiable: true, assertionType: 'text', reason: '' };
  // 兜底：长度 >= 12 且含具体名词（括号内枚举）也视为可判定
  if (text.length >= 12 && /[（(]/.test(text)) {
    return { verifiable: true, assertionType: 'text', reason: '' };
  }
  return { verifiable: false, assertionType: null, reason: '未命中任何可验证断言模式' };
}

// ============================================================
// 2. 占位输入识别与修复
// ============================================================

/** 占位值模式 */
const PLACEHOLDER_PATTERNS = [
  { re: /"{2,}|'{2,}/, tag: 'emptyQuotes' },
  { re: /A{4,}/, tag: 'repeatedA' },
  // 字母表顺延串：`abcdefghijklmnopqrstuvwxyz012345`（2026-12-09）
  // 生产任务 5fc4d268 的 clientId 输入就是这串，审核判「abcdefghij… 占位，不可执行」
  { re: /abcdefghij/i, tag: 'alphaRun' },
  { re: /__ILLEGAL__|ILLEGAL_VALUE|INVALID_VALUE/, tag: 'illegalToken' },
  { re: /\d+\s*位(?:字符|数字|号码)|（\d+位）|\(\d+位\)/, tag: 'lengthWords' },
  { re: /^(?:xxx+|XXX+|abc123|test123|test123456|123456789)$/i, tag: 'dummyToken' },
  { re: /\.{4,}|…{2,}/, tag: 'ellipsis' },
];

/**
 * 「成功码」口径里引用的业务码（2026-12-09）
 *
 * 生产任务 5fc4d268：92 条用例写「业务成功码 resultcode=103101」，
 * 而原文码表 103101 = 「错误的请求签名」——成功断言用了错误码。
 * 这也是三审给出的最重一条 major（logic/fact）。
 */
const SUCCESS_CODE_MENTION = /(?:成功码|业务成功码|成功返回码|成功时返回码)[^0-9\n]{0,14}(\d{3,8})/g;

/** 码表描述是否表示失败 */
const CODE_DESC_FAILS = /错误|失败|非法|不合法|不能为空|不存在|失效|超时|拒绝|异常|未通过|无权限|越权/;

/**
 * 前置/步骤里出现的接口路径
 *
 * 只认形如 `/a/b`（至少两段）的 token；`http://…` 里的路径不在此列。
 */
const PATH_TOKEN_RE = /(?:^|[\s（(、,；;：:"'“”])(\/[A-Za-z0-9_\-]+(?:\/[A-Za-z0-9_\-]+)+)/g;

/** 纯数字段路径（`/130/145/147/153/155`）：任何系统都不会这么定义接口 */
const NUMERIC_PATH_RE = /^\/\d+(?:\/\d+)+$/;

function collectPathTokens(text) {
  const out = new Set();
  for (const m of String(text || '').matchAll(PATH_TOKEN_RE)) out.add(m[1]);
  return [...out];
}

function isKnownPath(token, knownPaths) {
  return knownPaths.some((p) => token === p || token.startsWith(p + '/') || p.startsWith(token + '/'));
}

/**
 * 「字段 = 单字母/单字符」的占位写法（2026-12-03）
 *
 * 实测任务 ad6705cd / 942e53c4（托管系统，四种输入都出现）：
 *   authType="A"、eventId="A"、riskLevel="A"、hits.model="A"、
 *   phone="A"、loginName="A"、verificationCode="A"
 * 需求里 authType 明确是 0/1/2、phone/loginName 须 AES 密文 —— 给「A」
 * 既不可执行又违背需求。审核判 placeholder major。
 *
 * 原来的 A{4,} 只能抓「AAAA」连续写法，单个 A 完全漏过。
 *
 * 判据要求**同时满足**两条，避免误杀合法短值：
 *   ① 值恰好是单个字母 / 数字 / 全角单字（A/a/1/Ａ 等）；
 *   ② 字段名属于「语义上不可能是单字符」的类型（标识、码值、密文、URL、手机号…），
 *      或字段名在需求里有明确定义（枚举/长度）—— 这里用字段名模式近似。
 * 像 flag="Y"、gender="M" 这类本身就是单字符语义的，不在模式里，不会被误判。
 */
const SINGLE_CHAR_VALUE = /["']([A-Za-z0-9Ａ-Ｚａ-ｚ０-９])["']/;
const MEANINGFUL_FIELD = /\b(?:authType|loginType|clientId|clawUid|skillId|skillName|skillKey|devId|uuid|traceId|timestamp|interfaceVersion|accessToken|creditToken|authToken|accessCode|password|sign|phone|mobile|loginName|smsCode|verifyCode|verificationCode|code|captcha|eventId|riskLevel|expireTime|token|appId|appid|uid|biz_uid|model|url|authPageUrl|refer|origin|status|state|type|channel|platform)\b/i;

/** 是否「语义字段被赋单字符值」（占位写法） */
function isSingleCharPlaceholder(input) {
  const text = String(input || '');
  const m = text.match(SINGLE_CHAR_VALUE);
  if (!m) return false;
  // 找到该值所属的字段名（值前面的 `name=` / `name:`）
  const idx = text.indexOf(m[0]);
  const before = text.slice(Math.max(0, idx - 40), idx);
  const fm = before.match(/([A-Za-z_][\w.]*)\s*[=:：]\s*$/);
  if (!fm) return false;
  return MEANINGFUL_FIELD.test(fm[1]);
}

/**
 * 泛指占位账号/数据（2026-12-03）
 *
 * 实测任务 177453d5（原始需求·算力大作战）：约 40 条用例的输入/步骤写
 *   「账号 A 登录活动页」「userId=账号A」「账号 B 已领取 3 次」
 * 这是**泛指占位**，不是具体测试数据：执行者不知道「账号 A」是哪个手机号、
 * 什么状态、在哪注册的，照做不了。审核判 placeholder major。
 *
 * 与「单字母字段值占位」不同：这里是业务描述里的主语用了「账号 A/B/C」这种代号。
 * 判据要收窄，避免误杀正常表述：
 *   · 只认「账号/用户/测试账号/测试用户 + 空格? + 单个大写字母」；
 *   · 排除「账号A类」「账号B端」这种后面还跟着中文的（那是分类不是代号）；
 */
const GENERIC_ACCOUNT_PLACEHOLDER = /(?:账号|用户|测试账号|测试用户|测试账户)\s*[A-Z](?![\u4e00-\u9fa5A-Za-z0-9])/;

/** 是否含「账号 A」这类泛指占位 */
function hasGenericAccountPlaceholder(text) {
  return GENERIC_ACCOUNT_PLACEHOLDER.test(String(text || ''));
}

/**
 * 标称长度与实际值长度不符（2026-12-03）
 *
 * 实测任务 ad6705cd：
 *   DC-042 用例名称写「maxLength+1(129字符)」，输入实际只有 74 字符；
 *   DC-032/037/052/057 称 65 字符，实际 64 字符。
 * 审核判 format major「标称长度与实输入不符，执行者按名称构造会对不上」。
 *
 * 判据：用例名里出现 `(N字符)` / `N 位` / `len=N`，且该条的输入数据里有
 * 带引号的字符串值 —— 取最长那个值的长度与 N 比对，差 ≥1 即判不符。
 * 只比对最长的那个值：多字段用例里其它字段本来就短。
 *
 * @param {string} name 用例名称
 * @param {string} input 输入数据
 * @returns {{declared:number, actual:number}|null} 不符时返回两端长度，否则 null
 */
function detectDeclaredLengthMismatch(name, input) {
  const n = String(name || '');
  const decl = n.match(/(?:maxLength\s*[+\-]\s*\d+\s*[（(]?\s*(\d{1,6})\s*字符[）)]?)|(?:[（(]\s*(\d{1,6})\s*字符\s*[）)])|(?:\b(\d{1,6})\s*字符\b)|(?:len\s*[=＝]\s*(\d{1,6}))/i);
  if (!decl) return null;
  const declared = Number(decl[1] || decl[2] || decl[3] || decl[4]);
  if (!Number.isFinite(declared) || declared < 4) return null;
  const vals = [...String(input || '').matchAll(/"([^"]*)"|'([^']*)'/g)].map((m) => m[1] ?? m[2] ?? '');
  if (!vals.length) return null;
  const actual = Math.max(...vals.map((v) => v.length));
  if (!actual) return null;
  // 差 1 也算不符：审核就是按「称 65 实 64」判的
  return Math.abs(actual - declared) >= 1 ? { declared, actual } : null;
}

/**
 * 占位前置条件 / 占位步骤（2026-12-02）
 *
 * 9dem 基线用例把「系统已部署且可访问对应功能」写死成前置条件，
 * 步骤统一为「准备前置条件 → 按输入数据构造条件 → 执行该操作 → 核对结果」。
 * 这类文本对执行者等于什么都没说：不知道要准备什么数据、调哪个接口、
 * 用什么账号。审核每次都会判 placeholder major。
 *
 * 实测任务 3aecc61b：109 条 DC 基线用例里 76 条含这类占位，
 * 而门禁判「可用率 100.0%（230/230）」—— 前置条件列从来没被检查过。
 */
const PLACEHOLDER_PRECONDITION = [
  { re: /系统已部署且(?:可访问|功能可访问)(?:对应功能)?/, tag: 'deployedOnly' },
  { re: /^(?:无|无特殊要求|按需求准备|略|同上|同前)$/i, tag: 'emptyish' },
  { re: /按输入数据构造条件/, tag: 'circularSteps' },
  { re: /执行该操作并记录(?:接口)?响应体与时序/, tag: 'genericSteps' },
  /**
   * 「已准备合法基线数据」这类换了马甲的套话（2026-12-03）
   *
   * 系统把前置条件从「系统已部署」改写成「被测接口已部署且可访问；已准备
   * ${field} 的合法基线数据」—— 看起来具体了，其实仍是**任何用例都能套**的空话：
   * 执行者不知道那个「合法基线数据」是什么值、在哪个账号/哪条记录上。
   * 实测任务 37280014：46 条前置全是这句话，审核判 placeholder major（#9）。
   *
   * 判据：出现「已准备…（合法）基线数据」而**没有**具体标识（手机号/uid/
   * clawUid/编号/id=…）时判占位。给了具体值的（如「已准备 clawUid=CU6001
   * 的绑定记录」）不判。
   */
  { re: /已准备[^；;]{0,12}?基线数据/, tag: 'baselineDataNoId', requireNoId: true },
];

/** 前置里是否含「具体标识」——用于区分「已准备 X 的基线数据」是否为空话 */
const CONCRETE_ID_IN_TEXT = /(?:[0-9]{6,}|(?:clawUid|uid|clientId|skillId|accountId|taskId|userId|mobile|phone)\s*[=:：]\s*\S|\d{3}[\*x]{2,}\d{4}|「[^」]{2,20}」)/;

/** 常见字段语义 → 真实示例值（用于自动修复） */
const FIELD_EXAMPLES = [
  { match: /手机|phone|mobile|msisdn/i, type: 'string', value: '13800138000', illegal: '12345' },
  { match: /邮箱|email|mail/i, type: 'string', value: 'tester@example.com', illegal: 'not-an-email' },
  { match: /密码|password|passwd|pwd/i, type: 'string', value: 'Abc12345', illegal: '123' },
  { match: /验证码|smscode|captcha|otp/i, type: 'string', value: '123456', illegal: '12' },
  { match: /身份证|idcard|id_no/i, type: 'string', value: '110101199001011234', illegal: '123' },
  { match: /用户名|username|account|loginname/i, type: 'string', value: 'tester01', illegal: '' },
  { match: /姓名|name|nickname/i, type: 'string', value: '张三', illegal: '' },
  { match: /订单号|order(?:no|id)/i, type: 'string', value: 'ORD202611050001', illegal: '' },
  { match: /金额|amount|price|money/i, type: 'number', value: '100.00', illegal: '-1' },
  { match: /数量|count|qty|num/i, type: 'number', value: '1', illegal: '-1' },
  { match: /年龄|age/i, type: 'number', value: '30', illegal: '0' },
  { match: /平台|platform|channel|渠道/i, type: 'enum', value: 'app', illegal: 'wap' },
  { match: /状态|status/i, type: 'enum', value: 'active', illegal: 'unknown' },
  { match: /token|jwt|access_?token/i, type: 'string', value: 'Bearer eyJhbGciOiJIUzI1NiJ9.x.y', illegal: 'invalid' },
];

function fieldExample(fieldName, wantIllegal = false) {
  for (const f of FIELD_EXAMPLES) {
    if (f.match.test(fieldName)) return wantIllegal ? f.illegal : f.value;
  }
  return wantIllegal ? 'INVALID@#' : 'test_value';
}

/** 生成指定长度的可读字符串（避免全是 A） */
function readableString(len) {
  // 不能用字母表顺序（abcdefghij…）：那本身就是占位写法，
  // 修复动作会把「AAAA」换成「abcdefghij」，下一轮又被判占位
  // （生产任务 5fc4d268 的 clientId 输入正是这种串）。
  const base = 'k7m3x9q2v5t8w4z6n1r0b';
  let out = '';
  for (let i = 0; i < len; i += 1) out += base[i % base.length];
  return out;
}

/**
 * 生成「长度正确且符合字段语义」的值
 *
 * 用于长度边界用例：手机号 11 位、密码 8~64 位、验证码 6 位等，
 * 既保住用例要求的长度，又是该字段看得懂的样例值。
 */
function lengthAwareValue(field, len, wantIllegal = false) {
  const n = Math.max(1, Math.min(Number(len) || 1, 64));

  if (/手机|phone|mobile|msisdn/i.test(field)) {
    const base = wantIllegal ? '12345' : '13800138000';
    return (base + base.repeat(4)).slice(0, n);
  }
  if (/验证码|smscode|captcha|otp/i.test(field)) {
    const base = wantIllegal ? '12' : '123456';
    return (base + base.repeat(6)).slice(0, n);
  }
  if (/身份证|idcard|id_no/i.test(field)) {
    const base = wantIllegal ? '123' : '110101199001011234';
    return (base + base.repeat(2)).slice(0, n);
  }
  if (/邮箱|email|mail/i.test(field)) {
    if (wantIllegal) return 'not-an-email'.slice(0, n);
    // 邮箱必须保留 @ 结构；长度不够时先退到短域名，再不够就只能放弃结构
    const longDomain = '@example.com';
    const shortDomain = '@x.co';
    if (n > longDomain.length) return readableString(n - longDomain.length) + longDomain;
    if (n > shortDomain.length) return readableString(n - shortDomain.length) + shortDomain;
    return readableString(n);
  }
  if (/密码|password|passwd|pwd/i.test(field)) {
    // 至少含大小写与数字，符合常见复杂度要求
    const base = wantIllegal ? 'Ab1' : 'Abc12345';
    return (base + readableString(n)).slice(0, n);
  }
  return readableString(n);
}

/**
 * 识别并修复单条输入表达式里的占位值
 *
 * 支持形如 `phone="AAAAAAAAAAA"`、`password=33位字符`、`channel=__ILLEGAL__`、
 * 逗号分隔的多字段 `phone=10位数字, password=123`
 *
 * @param {string} input
 * @returns {{ input: string, repaired: boolean, repairs: Array<{field:string,from:string,to:string}> }}
 */
/**
 * 「这是长度/边界场景吗」的判据
 *
 * 用例名里常写「长度过长」「长度过短」「maxLength+1」「31 位」。
 * 早期只认「超长/过短」，漏了最常用的「长度过长」——于是等价类生成器
 * 产出的「等价类-phone-长度过长」被当成普通占位串，输入被替换成有效值
 * 13800138000，与「长度合法」那条**输入完全相同但预期相反**，
 * 自造出「同一输入相反预期」冲突（2026-12-04 实测 DC-001/DC-003）。
 */
const BOUNDARY_CONTEXT_RE = /边界|min|max|超长|过[长短]|长度|位字符|位数字|\d+\s*位/i;
const isBoundaryContext = (...texts) => texts.some((t) => BOUNDARY_CONTEXT_RE.test(String(t || '')));

export function repairPlaceholderInput(input, context = '') {
  const original = String(input || '');
  if (!original.trim()) return { input: original, repaired: false, repairs: [] };
  // 用例名/步骤里常写着「31位」「max-1」「边界」，是判断「这是长度边界用例」的唯一线索。
  // 早期只看输入片段本身，导致「密码31位」被修成 8 位真实密码，与用例名和步骤矛盾——
  // 审核因此判「输入数据与步骤不一致」，这是修复动作自己制造的新问题。
  const ctx = String(context || '');

  const repairs = [];

  // 按逗号/分号切分字段片段（保留分隔符以便还原）
  const parts = original.split(/([,;，；])/);
  const out = parts.map((part) => {
    if (/^[,;，；]$/.test(part)) return part;
    const m = part.match(/^\s*([A-Za-z_\u4e00-\u9fa5][\w\u4e00-\u9fa5.]*)\s*=\s*(.+?)\s*$/);
    if (!m) return part;
    const field = m[1];
    const rawValue = m[2];

    const placeholder = PLACEHOLDER_PATTERNS.find((p) => p.re.test(rawValue));
    if (!placeholder) return part;

    const wantIllegal = placeholder.tag === 'illegalToken';
    let replacement;

    if (placeholder.tag === 'lengthWords') {
      // `33位字符` / `10位数字`：按字段语义给真实值；若是长度边界场景，按位数生成长度正确的串
      const lenMatch = rawValue.match(/(\d+)\s*位/);
      const len = lenMatch ? Number(lenMatch[1]) : 0;
      const semantic = fieldExample(field, wantIllegal);
      const looksBoundary = isBoundaryContext(part, ctx);
      if (looksBoundary && len > 0) {
        replacement = `"${lengthAwareValue(field, len, wantIllegal)}"`;
      } else {
        replacement = /^\d+$/.test(semantic) ? semantic : `"${semantic}"`;
      }
    } else if (placeholder.tag === 'repeatedA' || placeholder.tag === 'alphaRun') {
      // 字母表顺延串（abcdefghij…）与连续 A 同处理：
      // 边界用例按原长度生成，非边界用例换成字段语义值
      const inner = rawValue.replace(/^"|"$/g, '');
      const len = Math.max(inner.length, 1);
      const looksBoundary = isBoundaryContext(part, ctx);
      if (looksBoundary) {
        // 长度边界用例：必须保住原长度，否则用例名「密码31位」与输入 8 位自相矛盾
        replacement = `"${lengthAwareValue(field, len, wantIllegal)}"`;
      } else {
        const semantic = fieldExample(field, wantIllegal);
        const semanticKnown = FIELD_EXAMPLES.some((f) => f.match.test(field));
        if (semanticKnown) {
          replacement = /^-?\d+(\.\d+)?$/.test(semantic) ? semantic : `"${semantic}"`;
        } else {
          replacement = `"${readableString(len)}"`;
        }
      }
    } else if (placeholder.tag === 'emptyQuotes') {
      // 空值用例必须保持空（2026-11-26）
      //
      // 这里曾经和 repeatedA 同处理，把 `field=""` 换成语义值（clawUid="a"）。
      // 结果「错误推测-clawUid-空值」这条用例的输入变成了非空值 ——
      // 名字说测空值，实际传了 "a"，断言「按必填规则拒绝」对合法值必然失败。
      // 实测任务 6963d2b1：审核判约 30 条这类自相矛盾（major，占了 27 条里的一大半）。
      // 空串不是占位符，是本用例要测的取值，不能"修复"。
      return part;
    } else {
      const semantic = fieldExample(field, wantIllegal);
      replacement = /^-?\d+(\.\d+)?$/.test(semantic) ? semantic : `"${semantic}"`;
    }

    repairs.push({ field, from: rawValue, to: replacement });
    return part.replace(rawValue, replacement);
  });

  return {
    input: out.join(''),
    repaired: repairs.length > 0,
    repairs,
  };
}

// ============================================================
// 3. 用例表格解析
// ============================================================

const COLUMN_ALIASES = {
  id: ['用例编号', '编号', '用例ID', 'ID', 'caseid'],
  module: ['所属模块', '模块', '功能模块'],
  name: ['用例名称', '名称', '标题', '用例标题', '用例'],
  dimension: ['维度', '维度/方法', '覆盖维度'],
  layer: ['层级', '用例层级'],
  precondition: ['前置条件', '预置条件'],
  input: ['输入数据', '测试数据', '输入', '数据'],
  steps: ['执行步骤', '测试步骤', '操作步骤', '步骤'],
  expected: ['预期结果', '期望结果', '预期'],
  priority: ['优先级', '级别'],
  requirement: ['关联需求', '需求编号', '需求', '追溯需求'],
};

function mapHeader(cells) {
  const idx = {};
  const used = new Set();

  // 第一轮：精确匹配（避免「用例编号」被 name 的别名「用例」抢先命中）
  cells.forEach((c, i) => {
    const v = String(c || '').trim();
    if (!v || used.has(i)) return;
    for (const [key, aliases] of Object.entries(COLUMN_ALIASES)) {
      if (idx[key] !== undefined) continue;
      if (aliases.some((a) => v === a)) {
        idx[key] = i;
        used.add(i);
        break;
      }
    }
  });

  // 第二轮：包含匹配（跳过已占用列）
  cells.forEach((c, i) => {
    const v = String(c || '').trim();
    if (!v || used.has(i)) return;
    for (const [key, aliases] of Object.entries(COLUMN_ALIASES)) {
      if (idx[key] !== undefined) continue;
      if (aliases.some((a) => v.includes(a))) {
        idx[key] = i;
        used.add(i);
        break;
      }
    }
  });

  return idx;
}

/**
 * 从 Markdown 文本中解析用例表
 * @param {string} text
 * @returns {{ cases: Array<object>, headerFound: boolean, headerMap: object }}
 */
export function parseCaseTable(text) {
  const lines = String(text || '').split(/\r?\n/);
  const cases = [];
  const skippedIds = [];
  let firstHeaderMap = null;
  const tables = [];

  // 先按「连续表格块」切分：一份交付物里可能有多张表（用例清单、覆盖分析、矩阵…），
  // 只有表头是用例表头的块才解析，否则会把覆盖分析的 FR-xxx 行误当成用例。
  let block = null;
  const flush = () => {
    if (block && block.length) tables.push(block);
    block = null;
  };

  for (const line of lines) {
    if (/^\s*\|.*\|\s*$/.test(line)) {
      if (!block) block = [];
      block.push(line);
    } else {
      flush();
    }
  }
  flush();

  for (const table of tables) {
    const headerCells = table[0].trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
    const map = mapHeader(headerCells);
    // 必须同时具备「用例编号」和「预期结果」两列，才算用例表
    if (map.id === undefined || map.expected === undefined) continue;
    if (!firstHeaderMap) firstHeaderMap = map;

    for (let li = 1; li < table.length; li += 1) {
      const cells = table[li].trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
      // 分隔行
      if (/^[-:\s|]+$/.test(cells.join(''))) continue;
      const get = (key) => (map[key] !== undefined ? (cells[map[key]] || '') : '');
      const id = get('id');
      if (!id) {
        skippedIds.push('(空编号)');
        continue;
      }
      // 编号形状：历史上只认「≤6 个字母 + 可选连字符 + 数字」，导致
      // TC-LOGIN-P0-001 / CAPTCHA-001 / IT-API-001-Up 这类真实编号整行被跳过——
      // 跳过的行等于没被检查就被默认为合格，这是覆盖漏洞，不是格式洁癖。
      if (!looksLikeCaseId(id)) {
        skippedIds.push(id);
        continue;
      }

      cases.push({
        id,
        module: get('module'),
        name: get('name'),
        dimension: get('dimension'),
        layer: get('layer'),
        precondition: get('precondition'),
        input: get('input'),
        steps: get('steps').replace(/<br\s*\/?>/gi, ' '),
        expected: get('expected'),
        priority: get('priority'),
        requirement: get('requirement'),
      });
    }
  }

  return {
    cases,
    headerFound: !!firstHeaderMap,
    headerMap: firstHeaderMap || {},
    tableCount: tables.length,
    skippedIds,
  };
}

/**
 * 判定一个单元格是否像用例编号
 *
 * 目标不是「严格校验格式」，而是「不把用例漏掉」：只要能确认这一行是一条用例，
 * 就必须让它进入检查范围。允许字母/数字/连字符/下划线/点/斜杠/井号，
 * 要求含数字，长度 2~40，排除纯日期（避免把表格里的日期列当编号）。
 *
 * @param {string} raw
 * @returns {boolean}
 */
export function looksLikeCaseId(raw) {
  const v = String(raw || '').trim().replace(/^[`*_\s]+|[`*_\s]+$/g, '');
  if (!v || v.length > 40) return false;
  if (!/[0-9]/.test(v)) return false;
  if (!/^[A-Za-z0-9][A-Za-z0-9._\-/#+\s]*$/.test(v)) return false;
  if (/^(?:19|20)\d{2}[-/.]\d{1,2}[-/.]\d{1,2}$/.test(v)) return false;
  return true;
}

// ============================================================
// 4. 逐条检查
// ============================================================

/** 步骤是否含可执行动词 */
const ACTION_VERB_RE = /(输入|填写|点击|提交|上传|选择|打开|访问|请求|调用|等待|切换|刷新|删除|修改|新增|查询|登录|退出|关闭|开启|滑动|拖拽|扫码|确认|取消|发送|校验|验证|触发|观察|执行|模拟|重置|查看|发起|轮询|中断|恢复|重连|并发|重复|提问|询问|比对|对比|统计|记录|评分|打分|注入|诱导|回查|核实|抽取|逐条|逐项)/;

/**
 * 单条用例检查
 * @param {object} c - parseCaseTable 的条目
 * @param {object} ctx - { requirementIds: Set<string>, seenKeys: Map, requireDimension: boolean }
 * @returns {{ id:string, usable:boolean, reasons:string[], detail:string, repairs:Array }}
 */
export function inspectCase(c, ctx = {}) {
  const reasons = [];
  const details = [];
  let repairs = [];
  // AI 应用用例走另一套判定：输出是自然语言，不能用「返回 200」判可判定性
  const isAiApp = ctx.targetKind === 'ai-app';

  // 1) 必填完整性
  const required = ['name', 'steps', 'expected'];
  const missing = required.filter((k) => !String(c[k] || '').trim());
  if (missing.length) {
    reasons.push('missingField');
    details.push(`缺少 ${missing.join('/')}`);
  }
  // 1b) 整行占位（名称/输入/预期全是「—」「-」「/」）
  //
  // 实测任务 37280014：#11 —— TC-122A 的名称/输入/预期/优先级全为「—」，
  // 是排版占位行却占用了一个用例编号（TC-122 之后又跳到 TC-123）。
  // 原来只判「空」不判「全是破折号」，这类漏过去了。
  const DASH_ONLY = /^[\s—\-－/／·•…\.]+$/;
  const dashCount = ['name', 'input', 'expected'].filter((k) => {
    const v = String(c[k] || '').trim();
    return v && DASH_ONLY.test(v);
  }).length;
  if (dashCount >= 2) {
    reasons.push('placeholderRow');
    details.push('整行是排版占位（名称/输入/预期多为「—」），应删除该行并让编号连续');
  }

  // 2) 维度与层级标注（提示词把「维度」列为必填，过去门禁解析了却从不判定，
  //    结果是「九维覆盖率」只是交付物里的一张自证表：不写维度也能通过）
  if (ctx.requireDimension) {    const dims = isAiApp ? extractAiDimensions(c.dimension) : extractDimensions(c.dimension);
    if (!dims.length) {
      reasons.push('missingDimension');
      details.push(isAiApp
        ? '「维度」列为空或无法识别（AI 应用须标注 ①-⑦ 风险维度之一）'
        : '「维度」列为空或无法识别');
    } else if (!isAiApp && dims.includes('data') && !String(c.dimension).includes('/') && !String(c.dimension).includes('法')) {
      // 只写了维度没写设计方法：提示词要求「维度 / 设计方法」
      reasons.push('missingMethod');
      details.push(`「维度」列只写了维度（${c.dimension}），未标注设计方法`);
    }
    if (!normalizeLayer(c.layer)) {
      reasons.push('missingLayer');
      details.push('「层级」列缺失或不是 正常/边界/异常');
    }
  }

  // 3) 断言可判定性
  //
  // 这是 AI 应用与传统软件最大的分流点：
  //   传统用例「返回 HTTP 200 且 code=0」即可判定；
  //   AI 输出是自然语言，必须说清**怎么判**——评测集比对 / 评分细则 / 不变性检查。
  // 若沿用传统规则，正确的 AI 用例（「20 条标注集准确率 ≥90%」）会被判弱断言，
  // 反而「返回 200」这种对 AI 无意义的断言会被放行。
  //
  // ctx 透传（2026-12-10）：码表/成功码要能进到 inspectAssertionAmbiguity，
  // 否则「原文有业务码体系却断言 4xx 区间」这条判据永远不生效。
  const assertionCtx = {
    successCode: typeof ctx.successCode === 'string'
      ? ctx.successCode
      : (ctx.successCode && ctx.successCode.code) || '',
    errorCodes: Array.isArray(ctx.errorCodes) ? ctx.errorCodes : [],
  };
  const assertion = isAiApp ? inspectAiAssertion(c.expected) : inspectAssertion(c.expected, assertionCtx);
  if (!assertion.verifiable) {
    reasons.push('weakAssertion');
    details.push(assertion.reason);
  }

  // 4) 输入真实性
  if (String(c.input || '').trim()) {
    const rep = repairPlaceholderInput(c.input);
    if (rep.repaired) {
      const stillPlaceholder = PLACEHOLDER_PATTERNS.some((p) => p.re.test(rep.input))
        || isSingleCharPlaceholder(rep.input);
      if (stillPlaceholder) {
        reasons.push('placeholderInput');
        details.push('输入含占位值且无法自动修复');
      } else {
        // 能自动修复 → 不计入不可用，但记录修复动作
        repairs = rep.repairs;
        details.push(`已自动修复输入占位: ${rep.repairs.map((r) => `${r.field}: ${r.from} → ${r.to}`).join('; ')}`);
      }
    } else if (isSingleCharPlaceholder(c.input)) {
      // 单字母占位（authType="A"）repairPlaceholderInput 不认识，单独判
      reasons.push('placeholderInput');
      details.push('输入用单字符占位（如 authType="A"），语义字段必须给符合需求的真实值');
    }
  } else if (!String(c.precondition || '').trim()) {
    // 输入与前置都空 → 无法执行
    reasons.push('missingField');
    details.push('输入数据与前置条件均为空');
  }

  // 4a) 泛指占位账号（「账号 A 登录…」）
  //
  // 实测任务 177453d5（原始需求·算力大作战）：约 40 条用例写「账号 A 登录活动页」
  // 「userId=账号A」「账号 B 已领取 3 次」。这是**泛指代号**，执行者不知道
  // 「账号 A」是哪个手机号、什么状态，照做不了，审核判 placeholder major。
  // 放在输入分支之外：输入为空但步骤里用「账号 A」同样不可执行。
  if (hasGenericAccountPlaceholder(c.input) || hasGenericAccountPlaceholder(c.steps)
    || hasGenericAccountPlaceholder(c.precondition)) {
    reasons.push('placeholderAccount');
    details.push('用「账号 A/B」这类泛指代号，执行者不知道是哪个手机号/什么状态，无法照做');
  }

  // 4b) 标称长度与实输入是否一致（2026-12-03）
  //
  // 实测 ad6705cd：DC-042 称 129 字符实际 74，DC-032/037/052/057 称 65 实际 64。
  // 执行者按名称构造数据必然对不上，审核判 format major。
  const lenMismatch = detectDeclaredLengthMismatch(c.name, c.input);
  if (lenMismatch) {
    reasons.push('declaredLengthMismatch');
    details.push(
      `用例名称称 ${lenMismatch.declared} 字符，输入实际 ${lenMismatch.actual} 字符（差 ${Math.abs(lenMismatch.declared - lenMismatch.actual)}）`,
    );
  }

  // 4c) 成功断言引用了原文定义为失败的码（2026-12-09）
  //
  // 生产任务 5fc4d268：92 条写「业务成功码 resultcode=103101」，
  // 原文码表 103101 = 错误的请求签名。三审把它列为最重的 major（logic/fact）。
  // 判据只认「成功码 … 数字」这种明确口径，负向用例里「不等于成功码 N」同样适用
  // ——因为被引用的那个「成功码」本身必须是成功码。
  const codeTable = (ctx.codeTable && typeof ctx.codeTable === 'object') ? ctx.codeTable : {};
  if (Object.keys(codeTable).length) {
    const framed = [];
    for (const m of String(c.expected || '').matchAll(SUCCESS_CODE_MENTION)) framed.push(m[1]);
    const successCode = String(ctx.successCode || '');
    const bad = [...new Set(framed)].filter((code) => {
      const desc = codeTable[code];
      return !!desc && CODE_DESC_FAILS.test(String(desc)) && (!successCode || code !== successCode);
    });
    if (bad.length) {
      reasons.push('miscodedSuccess');
      details.push(`成功断言引用了原文定义为失败的码：${bad.map((x) => `${x}=${codeTable[x]}`).join('、')}`);
    }
  }

  // 4d) 引用原文不存在的接口路径（2026-12-09）
  //
  // 生产任务 5fc4d268：8 条前置写「接口 /130/145/147/153/155 已部署且可访问」，
  // 原文只有 /custody/preAuth 等 4 个路径。这类模板残留会让执行者去找不存在的接口。
  // 判据：① 纯数字段路径一律判；② 前置里「接口 <path> 已部署」且 path 不在原文接口表里。
  const knownPaths = Array.isArray(ctx.endpoints)
    ? ctx.endpoints.map((e) => (typeof e === 'string' ? e : (e && e.path))).filter(Boolean)
    : [];
  const preconditionText = String(c.precondition || '');
  const phantomPaths = [];
  for (const token of collectPathTokens(`${preconditionText} ${c.steps || ''}`)) {
    if (NUMERIC_PATH_RE.test(token)) { phantomPaths.push(token); continue; }
    if (!knownPaths.length || isKnownPath(token, knownPaths)) continue;
    const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`接口\\s*${escaped}\\s*已部署`).test(preconditionText)) phantomPaths.push(token);
  }
  if (phantomPaths.length) {
    reasons.push('phantomEndpoint');
    details.push(`引用了原文不存在的接口路径：${[...new Set(phantomPaths)].join('、')}`);
  }

  // 4e) 步骤里用 AAAA…/abcdefghij… 占位构造数据（2026-12-09）
  // 输入列已有占位判定，但模型常把占位写进步骤（「creditToken64="AAAA…"（共64个A）」），
  // 执行者照做同样构造不出有效数据。
  // 注意 A{4,} 必须区分大小写：`'a'.repeat(128)` 是合法的长度边界值，不能误杀。
  if (/(?:A{4,}|abcdefghij)/.test(String(c.steps || ''))) {
    reasons.push('placeholderInput');
    details.push('执行步骤用 AAAA…/abcdefghij… 占位构造数据，执行者无法照做');
  }

  // 5) 步骤可执行性
  const steps = String(c.steps || '');
  if (steps) {
    const hasOrder = /(?:^|\s)\d+[.、)]|<br/i.test(steps);
    const hasVerb = ACTION_VERB_RE.test(steps);
    if (!hasOrder && !hasVerb) {
      reasons.push('badSteps');
      details.push('步骤无序号且无可执行动作动词');
    } else if (!hasVerb) {
      reasons.push('badSteps');
      details.push('步骤中没有可执行动作');
    }
    // 5b) 占位步骤：形式上有序号、有动作词，但对执行者等于没说
    //
    // 「1. 准备前置条件：系统已部署 2. 按输入数据构造条件 3. 执行该操作…」
    // 序号和动词都齐（prepare/execute），hasOrder+hasVerb 全过，
    // 却完全没告诉执行者要准备什么数据、调哪个接口。审核判 placeholder major。
    const stepPlaceholder = PLACEHOLDER_PRECONDITION.find(
      (p) => (p.tag === 'circularSteps' || p.tag === 'genericSteps') && p.re.test(steps),
    );
    if (stepPlaceholder) {
      reasons.push('placeholderSteps');
      details.push(`步骤是模板占位（「${stepPlaceholder.re.source.slice(0, 24)}…」），未说明具体操作对象与数据`);
    }
  }

  // 5c) 占位前置条件
  //
  // 实测任务 3aecc61b：109 条 DC 基线用例里 76 条前置条件全是
  // 「系统已部署且可访问对应功能」—— 这一列从来没被任何检查看过。
  const pre = String(c.precondition || '');
  if (pre) {
    const prePlaceholder = PLACEHOLDER_PRECONDITION.find((p) => {
      if (p.tag === 'circularSteps' || p.tag === 'genericSteps') return false;
      if (!p.re.test(pre)) return false;
      // requireNoId：只有「没给具体标识」时才算套话。
      // 「已准备 clawUid=CU6001 的绑定记录」是合格前置，不能判。
      if (p.requireNoId && CONCRETE_ID_IN_TEXT.test(pre)) return false;
      return true;
    });
    if (prePlaceholder) {
      reasons.push('placeholderPrecondition');
      details.push(`前置条件是套话（「${pre.trim().slice(0, 20)}」），未说明需要哪些数据/账号/环境`);
    }
  }

  // 6) 需求可达性
  //
  // 只校验**需求编号本身**，不能把同一格里的其它文字也算作需求编号。
  // 实测任务 1ddfd0f6：239 条用例里 102 条被误判成「需求断链」，原因是
  // 「关联需求」列写成 `FR-011 [R1]`（方括号是设计方法/规则的追踪标记），
  // 按空白切词后 `[R1]` 也被当成需求编号去比对，必然找不到 → 整条判不可用。
  // 这里改为先抽出形如 FR-/NFR-/API- 的编号再比对，追踪标记一概忽略。
  //
  // ★ 2026-11-25 二次修复：输入**没有任何需求编号体系**时不做孤儿判定。
  //
  //   实测任务（11-24 15:34）：424 条用例里 228 条被判「关联需求不存在」，
  //   可用率 45.5%，任务直接 failed。查下来任务输入里 `FR-` 出现 **0 次**——
  //   用户直接丢了一份 docx 正文，没有需求编号表格。模型只能自己编 FR-001…
  //   于是每一条都成了孤儿。
  //
  //   这类「输入无编号体系」的场景在分步测试里很常见（不经过需求分析环节、
  //   直接拿原始文档生成用例）。此时编号是模型自己造的，判孤儿毫无意义，
  //   只会系统性误杀整份交付物。
  //
  //   判据放在 ctx.inputHasRequirementIds 上：只有当输入里确实出现过需求编号
  //   （说明用户/上游有编号体系），孤儿判定才有意义。
  const req = String(c.requirement || '').trim();
  // 输入没有需求编号体系时，孤儿判定无意义（编号是模型自造的）
  if (ctx.inputHasRequirementIds !== false && ctx.requirementIds && ctx.requirementIds.size > 0 && req) {
    const ids = (req.match(/\b(?:FR|NFR|API)-\d{1,4}\b/gi) || []).map((x) => x.toUpperCase());
    const orphan = [...new Set(ids.filter((x) => !ctx.requirementIds.has(x)))];
    // 一格都没抽出编号（如只写了「见需求文档」）不算断链，由 missingField 之外的规则处理；
    // 只有「写了编号但需求里没有」才是真的断链。
    if (orphan.length) {
      reasons.push('orphanRequirement');
      details.push(`关联需求不存在: ${orphan.join(',')}`);
    }
  }

  // 7) 重复检测
  if (ctx.seenKeys) {
    const key = [c.module, c.name, c.input, c.expected].map((x) => String(x || '').replace(/\s+/g, '').toLowerCase()).join('|');
    if (ctx.seenKeys.has(key)) {
      reasons.push('duplicate');
      details.push(`与 ${ctx.seenKeys.get(key)} 重复`);
    } else {
      ctx.seenKeys.set(key, c.id);
    }
  }

  // 严重度：结构/占位/重复/漏标维度属硬伤，弱断言属主要问题
  const blockerReasons = new Set(['missingField', 'placeholderInput', 'duplicate', 'orphanRequirement', 'missingDimension']);
  const severity = reasons.some((r) => blockerReasons.has(r)) ? 'blocker'
    : reasons.length ? 'major' : 'none';

  return {
    id: c.id,
    usable: reasons.length === 0,
    reasons,
    detail: details.join('；'),
    severity,
    repairs,
    assertionType: assertion.assertionType,
  };
}

/**
 * 确定性反编造检查（2026-11-25）
 *
 * 为什么需要它：生产近 30 天 487 条审核意见里，「事实性（疑似幻觉）」109 条居首。
 * 但这些意见全是审核 LLM **主观**打的 category=fact，只能作为「改进建议」带意见放行——
 * 实测 17 个完成任务中 11 个是 passed_with_notes，等于一条都没拦住。
 *
 * 关键观察：fact 类问题里有相当一部分是**可确定性判定**的。真实样本：
 *   - 「FR-017 写明 13 个返回码，实际列举 103000 至 110044 共 14 个」→ 数量自相矛盾
 *   - 「调用'回写/重新激活接口'，原始需求及接口清单均无此接口」→ 标识符不在原文
 *   - 「令牌表名不一致：TC-027 用 token_info、TC-063 用 token」→ 同一概念多个名字
 * 这些不需要 LLM 判断，规则就能判，而且判得比 LLM 稳定可复现。
 *
 * 设计原则：**宁漏不误杀**。只查「声称来自原文、但原文里确实没有」的硬标识符，
 * 不查自然语言表述（那容易把合理推断误判成编造）。
 */

/** 抽取「N 个 X」这类量化断言 */
function extractQuantityClaims(text) {
  const claims = [];
  const re = /(?<![0-9])(\d{1,4})\s*个\s*([\u4e00-\u9fa5A-Za-z]{1,6})(?![0-9])/g;
  for (const m of String(text || '').matchAll(re)) {
    claims.push({ count: Number(m[1]), unit: m[2] });
  }
  return claims.filter((c) => c.count > 0 && c.count < 1000);
}

/**
 * 把「103000 至 110044」这类列举展开成实际项数
 *
 * 只认**看起来像业务编码**的区间：两端等长、有序。
 * 不设跨度上限——业务编码跨度可能很大（HTTP 200~599、返回码 103000~110044），
 * 跨度大不代表不是编码。日期/时间通常带分隔符（2026-01-01），已被等长条件排除。
 */
function countEnumeratedItems(text) {
  const t = String(text || '');
  const ranges = [];
  for (const m of t.matchAll(/(\d{3,7})\s*(?:至|到|~|－|—)\s*(\d{3,7})/g)) {
    const a = Number(m[1]);
    const b = Number(m[2]);
    if (String(m[1]).length === String(m[2]).length && b > a) {
      ranges.push({ from: a, to: b });
    }
  }
  const lists = [];
  for (const m of t.matchAll(/((?:\b\d{3,7}\b[\s,、，]{1,4}){3,}\b\d{3,7}\b)/g)) {
    const nums = new Set((m[1].match(/\b\d{3,7}\b/g) || []).map(Number));
    if (nums.size >= 4) lists.push(nums);
  }
  return { ranges, lists };
}

/**
 * 检查「N 个 X」的数量断言与同一行内其他数量表述是否自洽。
 *
 * 只比对**同一行**，跨段落会把不同语境的数量混起来。
 *
 * 两类判据（都来自真实审核意见）：
 *   1) 显式总数「共 N 个」与前面的「M 个X」不一致。
 *      真实样本：「写明 13 个返回码，实际列举 103000 至 110044 共 14 个」——
 *      返回码是稀疏编码（跨 7045），用区间长度算会得出荒谬结果，
 *      必须用句子自己给出的总数 14 来比。
 *   2) 连续编码区间与声明的数量差 2 倍以上。
 *      防范没有「共 N 个」的写法。
 *
 * 宁漏不误杀：数字相同、或数量差 1（可能是口径差异）都不判。
 */
export function checkQuantityConsistency(text) {
  const problems = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    if (line.length > 400) continue;   // 太长的一行可能混多个语境
    const claims = extractQuantityClaims(line);
    if (!claims.length) continue;

    // 判据 1：显式总数「共 N 个 / 共 N 项 / 共 N 条」
    // 同一句里既说「13 个返回码」又说「共 14 个」，本身就是硬矛盾，差 1 也要判。
    // （真实样本就是差 1：13 vs 14，早期要求「差≥2」把它漏掉了。）
    //
    // 但**必须单位相同才能比**（2026-12-04 修）：
    // 实测任务 2744d2bc 的「按 5 个并行组组织，共 126 条用例」被判
    // 「称 5 个并行组，但同一句给出的总数是 126」——5 是分组数、126 是用例数，
    // 两个不同单位各自成立，不是矛盾。只比同单位总数，避免这类误杀。
    const explicitTotals = [...line.matchAll(/共\s*(\d{1,4})\s*([个项条])/g)].map((m) => ({
      count: Number(m[1]),
      // 「个」后面没有单位的（共 14 个）视为通用单位，可与任意 claim 比；
      // 「共 126 条」只与「条」类 claim 比
      unit: m[2],
    }));
    let reportedByTotal = false;
    if (explicitTotals.length) {
      const last = explicitTotals[explicitTotals.length - 1];
      for (const c of claims) {
        const sameUnit = last.unit === '个' || String(c.unit).includes(last.unit)
          || String(last.unit).includes(String(c.unit).slice(0, 1));
        if (!sameUnit) continue;
        if (c.count !== last.count) {
          reportedByTotal = true;
          problems.push({
            claim: c.count,
            unit: c.unit,
            detail: `称「${c.count} 个${c.unit}」，但同一句给出的总数是 ${last.count}`,
          });
        }
      }
    }
    // 同一句已经被「显式总数」判过就不再跑区间判据：
    // 「13 个返回码，实际列举 103000 至 110044 共 14 个」既矛盾于总数 14、
    // 又矛盾于区间跨度 7045，报两次是同一件事重复计数。
    // 且稀疏编码下区间跨度没有意义（7045 不是真实条目数），只留总数那条。
    if (reportedByTotal) continue;

    // 判据 2：连续区间
    //
    // 必须有「列举」语境词才判。「范围 200 至 599」描述的是跨度，
    // 不是说这中间每一项都存在——按区间长度判会大面积误杀。
    // 只有「列举/包括/分别/如下」这类明确是逐项罗列的写法，
    // 区间长度才等于实际项数。
    if (!/列举|罗列|包括|分别为|如下|涵盖/.test(line)) continue;
    const { ranges, lists } = countEnumeratedItems(line);
    for (const claim of claims) {
      for (const r of ranges) {
        const span = r.to - r.from + 1;
        if (span >= claim.count * 2 && span > claim.count + 2) {
          problems.push({
            claim: claim.count,
            unit: claim.unit,
            detail: `称「${claim.count} 个${claim.unit}」，但列举区间 ${r.from}~${r.to} 跨 ${span} 项`,
          });
        }
      }
      for (const s of lists) {
        if (s.size >= claim.count * 2 && s.size > claim.count + 2) {
          problems.push({
            claim: claim.count,
            unit: claim.unit,
            detail: `称「${claim.count} 个${claim.unit}」，但实际列举 ${s.size} 项`,
          });
        }
      }
    }
  }
  return problems;
}

/**
 * 抽取「像接口/字段/状态枚举」的硬标识符。
 *
 * 只收三类（需求文档里必然成文的东西，原文没有就是编造）：
 *   1) 接口路径：必须以 /api、/v1、/v2、/rest 等**真实前缀**开头
 *   2) 全大写状态枚举：TOKEN_ISSUED、PENDING_AUTH
 *   3) 蛇形表名/字段名：token_info、auth_flow
 *
 * 宁漏不误杀：抽取宽一点，后面误杀一大片。实测放宽到「任何 /xxx」时，
 * 真实交付物里的 XSS 测试数据 `<script>alert(1)</script>`、
 * 自然语言分隔「清空登录态/cookie」「单点/4G取号/cookie/短验登录」
 * 全被当成接口路径，3 份真实交付物里 2 份被误判 85%~95% 编造。
 */
export function extractHardIdentifiers(text) {
  const t = String(text || '');
  const out = new Set();

  // 1) 接口路径：必须有真实 API 前缀，且不含 HTML/引号等噪声
  for (const m of t.matchAll(/\/(?:api|v[1-9]|rest|service|gateway)\/[A-Za-z0-9_\-/{}.:]{0,80}/gi)) {
    out.add(m[0].toLowerCase());
  }

  const COMMON = /^(?:HTTPS|HTTP|JSON|XML|API|CRUD|ASCII|UTF|UUID|SQL|REST|HTML|TLS|SSL|CSV|URL|URI|JWT|OIDC|SSO|CSRF|XSS|CORS|TCP|UDP|DNS|CPU|RAM|TPS|QPS|SLA|UTC|GMT|PDF|DOCX|XLSX|MD5|SHA|AES|RSA|TOAST|COOKIE|SCRIPT|LOADING|NULL|TRUE|FALSE|NONE|GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS)$/;
  // 2) 全大写：必须带下划线（PENDING_AUTH 这类状态枚举）。
  //    不带下划线的全大写词太容易是普通缩写（GPRS/WIFI/PHONE），不收。
  for (const m of t.matchAll(/\b([A-Z][A-Z0-9]*(?:_[A-Z0-9]+){1,4})\b/g)) {
    if (!COMMON.test(m[1])) out.add(m[1]);
  }

  // 3) 蛇形小写：至少含一个下划线。
  //    排除常见的非标识符词（如 4g / 短验 这类中英混排切出来的碎片）。
  for (const m of t.matchAll(/\b([a-z][a-z0-9]*(?:_[a-z0-9]+){1,4})\b/g)) {
    const v = m[1];
    if (v.length < 5) continue;          // 太短的多为噪声
    out.add(v);
  }

  return out;
}

/**
 * 判断一个标识符是否是「测试数据」而非「编造的接口/字段」（2026-11-25）
 *
 * 为什么必须区分：
 *   用例天生需要异常输入——非法参数、重复提交、不存在的用户 ID、
 *   超长/特殊字符值。这些**必然不在需求文档里**，因为需求只描述合法值。
 *   把它们判成"编造"等于惩罚正确的测试设计。
 *
 * 判据（只收确凿特征，宁漏不误杀）：
 *   1. 含明确的测试/异常语义词：test / invalid / unreg / not_exist /
 *      duplicate / dummy / fake / mock / sample / example
 *   2. 全大写常量式的错误码/枚举：INVALID_PARAM / DUPLICATE_SUBMIT
 *   3. 含明显占位数字：10086 / 0000 / 1234 / 9999
 *   4. 形如 xxx_001 / xxx_0001（序号式测试标识）
 *
 * 反例（不能判为测试数据，它们是真标识符）：
 *   token_status / access_token / claw_uid / bind_status —— 这些是字段名，
 *   若原文没有就该判编造。所以不能笼统地"带下划线都放过"。
 *
 * @param {string} id
 * @returns {boolean}
 */
function isTestDataIdentifier(id) {
  const v = String(id || '');
  if (!v) return false;

  // 1. 明确的测试/异常语义词（大小写不敏感）
  if (/(?:^|[_\-])(?:test|tests|testing|invalid|unreg|unregistered|nonexist|not_?exist|duplicate|dummy|fake|mock|sample|example|demo|temp|tmp)(?:$|[_\-0-9])/i.test(v)) {
    return true;
  }
  // 2. 顺序词/边界词：first/second/last、empty、null、blank、missing
  if (/(?:^|[_\-])(?:empty|null|blank|missing|absent|none|illegal|error|fail|failed)(?:$|[_\-0-9])/i.test(v)) {
    return true;
  }
  // 3. 全大写常量式错误码（含至少两个下划线分隔段，或以 ERROR/INVALID/DUPLICATE 开头）
  if (/^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+){1,}$/.test(v)) {
    // 形如 ACCESS_TOKEN 这种也可能是真字段——但真字段通常是**小写**蛇形。
    // 全大写下划线式在需求文档里少见，在用例里多是构造的常量值。
    // 为降低误判，要求出现下列语义词之一：
    if (/(?:INVALID|ERROR|DUP|NOT|UNREG|EMPTY|NULL|BLANK|FAIL|TEST|MOCK|FAKE|DUMMY|OVER|UNDER|LIMIT|EXCEED)/.test(v)) {
      return true;
    }
  }
  // 4. 明显占位数字
  if (/(?:10086|1234|9999|0000|_0{2,}$)/.test(v)) return true;
  // 5. 序号式测试标识：xxx_001 / xxx_0001（末段为纯数字且长度 ≥3）
  if (/_0{0,3}\d{1,4}$/.test(v) && /(?:^|_)cid|test|dev|tmp/i.test(v)) return true;

  /**
   * 6. 构造出来的测试数据值（2026-12-01）
   *
   * 实测任务 35856d24：42 个「标识符」里 17 个被当成编造，全是这类：
   *   CLAW_A / CLAW_B / CLAW_V1 / CLAW_V2 / CRED_V2
   *     —— 用例里写作 `clientId∈{A,B}`、`v1/v2 两版本对比`，是**取值标签**
   *   skill_139_a1b2c3 / ac_9f8e7d6c / ac_11111111
   *     —— 字段名 + 短随机/重复串，是**造出来的样例值**
   * 它们既不是接口路径，也不是需求里的字段名，不该进「编造」统计。
   *
   * 判据（三条，任中其一）：
   *   a) 全大写 + 单字母/两字母段：CLAW_A、CLAW_V2、CRED_V2
   *   b) 小写蛇形且末段是 8 位以上十六进制/纯数字：ac_9f8e7d6c、ac_11111111
   *   c) 形如 xxx_NNN_ABCDEF 的「名字+编号+样例」三段式：skill_139_a1b2c3
   */
  if (/^[A-Z][A-Z0-9_]*_[A-Z]\d?$/.test(v)) return true;          // a
  if (/^[a-z][a-z0-9]*_[0-9a-f]{8,}$/i.test(v)) return true;        // b
  if (/^[a-z][a-z0-9_]*_\d{1,4}_[0-9a-z]{6,}$/i.test(v)) return true; // c
  // d) 字段名 + 短编号（uuid_0001 / skill_001 / cred_0001 / claw_001）
  //    这类是「按序号造出来的样例值」，不是需求里的字段或接口。
  //    注意：真字段名不会带这种序号后缀。
  if (/^[a-z][a-z0-9_]*_0*\d{1,4}$/i.test(v)) return true;
  // e) 签名/凭据类构造值：SIGN_PRE / SIGN_APP / SIGN_CID / AES_PHONE
  if (/^(?:SIGN|AES|MD5|SHA|TOKEN|JWT|HASH)_[A-Z0-9]{2,}$/.test(v)) return true;
  // f) 字段名 + 单个字母（uuid_a / uuid_b / claw_093_a）
  //    实测 「clientId∈{A,B}」这类双取值对，模型会写成 uuid_a/uuid_b。
  if (/^[a-z][a-z0-9_]*_[a-z]\d?$/i.test(v) && !/^(?:result|data|error)_?code$/i.test(v)) return true;
  // g) 明显的构造前缀：T_C001/T_OLD_*/AT_NEW/WRONG_*/RAND_*
  if (/^(?:T|AT|WRONG|RAND|RANDOM|CT|FAKE|MOCK|DUMMY)_[A-Z0-9_]+$/i.test(v)) return true;
  // h) SQL 函数/关键字被当成标识符（DATE_SUB/NOW/COUNT 等）
  if (/^(?:DATE_SUB|DATE_ADD|NOW|COUNT|SUM|AVG|MAX|MIN|SELECT|INSERT|UPDATE|DELETE|WHERE|FROM|JOIN|GROUP|ORDER|LIMIT)$/i.test(v)) return true;

  return false;
}

/**
 * 检查未定义约束被套用默认值（2026-11-26）
 *
 * 真实故障：任务 e8cee999 的用例集里，195 条长度类用例全部建立在
 * 「0 <= len(field) <= 255」这个约束上，而**原始需求里没有 255**。
 * 模型套用了「字段长度默认 255」这个行业习惯值，把它当成了需求事实。
 *
 * 连带错误（审核抓到的）：
 *   - 边界用例标「0 字符」，实际传 "a"（1 字符）
 *   - 标 254/255/256 字符，却共用同一个 64 字符串
 *   - interfaceVersion 传 32 位字母（原文是 x.y 格式）
 * 审核因此判 blocker + 26 条 major，一票否决。
 *
 * 判据：把用例里出现的**数值约束**抽出来，检查数字是否在输入原文出现。
 *
 * 为什么用比例而不是零容忍：合理推断是允许的（原文没写长度，模型补一个
 * 常见值构造边界用例，工程上是常规做法）。真正的问题是**没标注为推断**。
 * 所以只统计「无依据约束」的占比，超过阈值才判不通过。
 *
 * @param {string} delivered - 交付物文本
 * @param {string} original  - 原始输入
 * @param {Object} [opts]
 * @param {number} [opts.maxRatio=0.5] - 无依据约束的条目占比上限
 * @returns {{ total:number, unsupported:number, ratio:number, samples:string[], overLimit:boolean, skipped?:string }}
 */
export function checkUnsupportedConstraints(delivered, original, opts = {}) {
  const maxRatio = Number(opts.maxRatio ?? 0.5);
  const src = String(original || '');
  // 没有原文就无法判断「原文有没有」，直接放行
  if (src.trim().length < 100) {
    return { total: 0, unsupported: 0, ratio: 0, samples: [], overLimit: false, skipped: 'no-source' };
  }

  // 从原文里收集所有出现过的数字（宽松：任何整数都算「原文提到过」）
  const srcNums = new Set();
  for (const m of src.matchAll(/\d+/g)) srcNums.add(String(Number(m[0])));

  /**
   * 某数字是否「在原文有依据」
   *
   * 关键：边界值法的固有写法会被误伤（2026-11-26 实测）。
   * 一份通过审核的用例集里出现 `1/64/65`、`254/255/256` 这类组合 ——
   * 65 和 256 本来就**不该**出现在需求里，它们是「边界外一个单位」，
   * 用来验证超界行为。若只认「原文字面出现」，这类会被全判无依据。
   *
   * 所以放宽：N 在原文出现，或 N±1 / N±2 在原文出现（容纳边界外推）。
   * 反过来，`255` 在一个完全没提长度约束的需求里，255/254/256 全都查不到，
   * 仍然会被判无依据 —— 真正要抓的就是这种。
   */
  const hasBasis = (n) => {
    const v = Number(n);
    if (!Number.isFinite(v)) return true;
    for (const d of [0, -1, 1, -2, 2]) {
      if (srcNums.has(String(v + d))) return true;
    }
    return false;
  };

  const lines = String(delivered || '').split(/\r?\n/);

  /**
   * 数值约束的常见写法
   *
   * 只认**显式的约束语法**（len(x)<=N、maxLength=N、最多 N、长度 64），
   * 不能认光秃秃的「N 字符 / N 位」。
   *
   * 实测（2026-11-26，12 份历史用例集）：「N 字符/位」这一条太宽，
   * 把大量**在描述数据本身**的表述当成了虚构约束——
   *   · `timestamp="1735660800000"（13 位纯数字）` —— 在描述格式错误的数据
   *   · `ClientSecret 前 16 位作 AES 密钥` —— AES-128 的固有密钥长度
   *   · `手机号 11 位` —— 号码本身的位数
   *   · `1000 字符重复串` —— 注入载荷的长度
   * 这些数字本来就不该出现在需求里，判它们「无依据」是误杀。
   * 真正的虚构约束一定带边界语义词（len/最多/不超过/长度/下限…）。
   */
  const CONSTRAINT_PATTERNS = [
    /\blen\s*\([^)]*\)\s*(?:<=|>=|<|>|=)\s*(\d{1,6})/gi,     // len(x)<=255
    /\d{1,6}\s*(?:<=|=<)\s*len\s*\([^)]*\)\s*(?:<=|=<)\s*(\d{1,6})/gi, // 0<=len(x)<=255
    // 省略括号的简写：0<=len<=255（真实交付物里常见）
    /\d{1,6}\s*(?:<=|=<)\s*len(?:gth)?\s*(?:<=|=<)\s*(\d{1,6})/gi,
    /(?:最多|最少|不超过|不少于|至多|至少|最长|最短)\s*(?:为|是|：|:)?\s*(\d{1,6})/g, // 最多 255
    // 「长度/上限/下限/限制」与数字之间只允许标点与空白（外加「为/是/：」）。
    // 不能允许任意汉字——实测「超出上限时返回 400」会把 HTTP 状态码 400 当约束。
    /(?:长度|位数|上限|下限|限制)\s*(?:限制|上限|下限|为|是|：|:)?\s*[^|\dA-Za-z\u4e00-\u9fa5\n]{0,6}?(\d{1,6})/g,
    /(\d{1,6})\s*(?:个)?\s*(?:字符|字节|位)\s*(?:以内|以下|以上|之内)/g,  // 64 位以内
    /\d{1,6}\s*[~-]\s*(\d{1,6})\s*(?:个)?\s*(?:字符|字节|位)/g,          // 1~64 位
    /(?:min|max)(?:Length|_length|length)\s*[:：=]\s*(\d{1,6})/gi, // maxLength=255
  ];

  const constraintRows = [];
  const samples = [];

  for (const line of lines) {
    // 只看表格行（用例正文），跳过标题与说明段
    if (!/^\s*\|/.test(line)) continue;
    if (/^\s*\|[\s\-:|]+\|\s*$/.test(line)) continue;   // 分隔行

    const nums = new Set();
    for (const re of CONSTRAINT_PATTERNS) {
      re.lastIndex = 0;
      for (const m of line.matchAll(re)) {
        // 区间写法取最后一个捕获组（上界）
        const n = Number(m[m.length - 1]);
        if (Number.isFinite(n) && n > 0 && n < 1000000) nums.add(String(n));
      }
    }
    if (!nums.size) continue;

    constraintRows.push([...nums]);
    const missing = [...nums].filter((n) => !hasBasis(n));
    if (missing.length && samples.length < 8) {
      samples.push(`约束值 ${missing.join('/')} 未在原始需求出现`);
    }
  }

  const total = constraintRows.length;
  if (!total) {
    return { total: 0, unsupported: 0, ratio: 0, samples: [], overLimit: false, disclosed: true };
  }
  const unsupported = constraintRows.filter((nums) => nums.some((n) => !hasBasis(n))).length;
  const ratio = Math.round((unsupported / total) * 1000) / 1000;

  /**
   * 是否有「约束来源说明」
   *
   * 实测近 30 天全部 8 份用例集：7 份用了原文不存在的 255，**全都没做任何说明**。
   * 唯一做了说明的是 e8cee999（被一票否决那份），它写了
   * 「约束原文未定义（待确认…）」—— 说明模型的表达能力没问题，只是默认不写。
   *
   * 所以判据不是「不许用无依据约束」（合理推断是工程常态，需求没写字段长度时
   * 模型补一个常见值来构造边界用例，本身没错），而是
   * 「用了就必须在交付物里说明来源」。
   */
  // 说明必须是**针对约束来源的全局声明**，不能是逐个字段的零散说明。
  //
  // 实测 e8cee999：它写了一句「accessCode 其长度与字符集原文未定义，待确认 CL-010」，
  // 这是针对**一个字段**的说明；而它整体铺了 48 行基于「长度 255」的用例，
  // 却没有一句「这些长度约束都是假设值」。所以不能算已说明。
  //
  // 判据：出现「字段长度/长度约束/取值为假设/以下约束」这类**类别级**表述，
  // 且与「假设/推断/原文未定义」同句。
  const DISCLOSURE_RE = new RegExp(
    [
      '(?:字段长度|长度约束|长度限制|所有长度|各字段长度)[^\\n]{0,30}(?:假设|推断|原文未|未定义|未给出|待确认)',
      '(?:约束|取值|枚举值|取值范围)[^\\n]{0,20}(?:均为?假设|按假设|属假设|为推断)',
      '(?:以下|上述|本表|本文|全部)[^\\n]{0,15}(?:约束|长度)[^\\n]{0,25}(?:假设|推断|原文未|未在原文)',
      '(?:假设|推断)[^\\n]{0,20}(?:字段长度|长度约束|取值约束)',
    ].join('|'),
    'i',
  );
  const disclosed = DISCLOSURE_RE.test(String(delivered || '').slice(0, 8000));

  return {
    total,
    unsupported,
    ratio,
    samples,
    // 只有「大量无依据约束 + 完全没说明」才判不通过。
    // 单看比例会误伤合理推断；单看有说明又太松。
    /**
     * 约束比例判定（2026-12-01 复核后改回纯比例）
     *
     * 我曾想加「无依据行数 >= 3 才判」的绝对兜底，方向是错的：
     * 小样本上**应该更严**，不是更松 ——
     * 5 行约束里 2 行无依据（40%），比 100 行里 40 行（40%）同样严重，
     * 而且小样本意味着这份交付物本身就很薄，更没有资本用假设值。
     * 实测这条兜底直接让「原文没提长度、用例用 255」这个真实故障漏判。
     *
     * 保持纯比例（>50% 且无类别级说明），不做绝对条数放行。
     */
    overLimit: ratio > maxRatio && !disclosed,
    disclosed,
  };
}

/**
 * 检查交付物是否引用了原文中不存在的硬标识符。
 *
 * @param {string} delivered - 交付物文本
 * @param {string} original  - 原始输入
 * @param {Object} [opts]
 * @param {number} [opts.maxRatio=0.34] - 允许的「原文没有的标识符」比例上限。
 * @param {number} [opts.minIdentifiers=8] - 至少要有这么多标识符才按比例判。
 *   小样本上比例没有意义：只有 4 个标识符时，2 个命名扩展就占 50%，
 *   会被判成编造——但「/api/v1/auth/validate」明显是「/api/v1/auth/token」
 *   的合理扩展。分母太小时改成按**绝对个数**判（≥4 个才判）。
 * @returns {{ invented:string[], ratio:number, total:number, overLimit:boolean, skipped?:string }}
 */
export function checkInventedIdentifiers(delivered, original, opts = {}) {
  const maxRatio = Number(opts.maxRatio ?? 0.34);
  const minIdentifiers = Number(opts.minIdentifiers ?? 8);
  const src = String(original || '');
  // 没有原文（或太短）就无法判断「原文有没有」，直接放行
  if (src.trim().length < 100) {
    return { invented: [], ratio: 0, total: 0, overLimit: false, skipped: 'no-source' };
  }

  // 原文本身没有硬标识符（纯自然语言需求）时没有判断基准，放行
  const srcIds = extractHardIdentifiers(src);
  if (srcIds.size < 3) {
    return { invented: [], ratio: 0, total: 0, overLimit: false, skipped: 'source-has-no-identifiers' };
  }
  const srcLower = src.toLowerCase();
  const srcIdSet = new Set([...srcIds].map((x) => x.toLowerCase()));

  const outIds = extractHardIdentifiers(delivered);
  if (!outIds.size) {
    return { invented: [], ratio: 0, total: 0, overLimit: false };
  }

  const invented = [];
  for (const id of outIds) {
    const low = id.toLowerCase();
    if (srcIdSet.has(low)) continue;
    // 原文里以任何形式出现过（含连字符/无下划线变体）都算有依据
    if (srcLower.includes(low)) continue;
    if (srcLower.includes(low.replace(/_/g, '-'))) continue;
    if (srcLower.includes(low.replace(/_/g, ''))) continue;
    // 测试数据不是编造（2026-11-25 修）
    //
    // 实测任务 b9bd13ec：可用率 99.6%（241/242 条可执行），
    // 却被判「疑似编造 11 个（39%）」——那 11 个是：
    //   NOT_EXIST_20260101, C_UNREG_001, AC_NOT_EXIST_001, INVALID_PARAM,
    //   DUPLICATE_SUBMIT, cid_test_001, claw_10086, dev_001, invalid_token_123...
    // 全是**用例里故意构造的异常输入/非法值**，本来就不该出现在需求文档里。
    //
    // 用例要用异常数据：重复提交、非法参数、不存在的 ID —— 这些必然不在
    // 需求里（需求只写合法值）。把「异常测试数据」和「编造接口/字段」
    // 混为一谈，等于罚对了行为。
    if (isTestDataIdentifier(id)) continue;
    invented.push(id);
  }

  const ratio = outIds.size ? invented.length / outIds.size : 0;
  // 判定口径分两档：
  //   大样本（≥minIdentifiers）用比例——基数够大，比例才有统计意义；
  //   小样本用「比例高 且 绝对数 ≥3」——只有 4~7 个标识符时，
  //   2 个命名扩展就占 50%，纯比例会误杀；但 3 个以上且占比过半，
  //   基本可以确定在编造（如编造接口 + 状态机 + 表名）。
  const overLimit = outIds.size >= minIdentifiers
    ? ratio > maxRatio
    : (ratio > 0.5 && invented.length >= 3);

  return {
    invented: invented.slice(0, 20),
    ratio: Math.round(ratio * 1000) / 1000,
    total: outIds.size,
    overLimit,
    judgedBy: outIds.size >= minIdentifiers ? 'ratio' : 'count',
  };
}

// ============================================================
// 5. 整体门禁
// ============================================================

/**
 * 对交付物做确定性质量检查
 *
 * @param {string} text - 交付物 Markdown
 * @param {Object} [options]
 * @param {string} [options.originalInput] - 原始任务输入（用于提取需求编号集合）
 * @param {number} [options.minUsabilityRate=0.85]
 * @param {boolean} [options.requireDimension=true] - 是否强制标注维度/层级（用例类交付物应为 true）
 * @param {number} [options.minProbeCoverage=0.75] - 必测点覆盖率下限
 * @param {boolean} [options.requireDimensionCoverage=true] - 是否把维度覆盖情况纳入 pass 判定
 * @param {'software'|'ai-app'} [options.targetKind='software'] - 被测对象类型。
 *   ai-app 走 AI 风险矩阵与 AI 断言规则（评测集/评分细则/不变量），
 *   与确定性系统的用例判定互不干扰。
 * @returns {Object}
 */
/**
 * 交付物声明的用例总数必须等于实际解析出的用例行数（2026-11-27）
 *
 * 实测 6 份交付物**全部不符**，而且 fabrication.quantityPass 全是 true：
 *   26a56e33 声明 183 / 实际 210
 *   7fd39497 声明 200 / 实际 227
 *   1203c22e 声明 218 / 实际 408
 *   ad2fa5b2 声明 169 / 实际 394
 * 原有 checkQuantityConsistency 比的是「声明数 vs 文中列举项数」，
 * 从不与真实行数比，所以这一类「统计口径失真」一直漏判。
 * 审核把它归到 fact/format，是 21 天里最稳定的一类 major。
 *
 * @param {string} text 交付物
 * @param {number} actualTotal 实际解析出的用例行数
 * @param {Object} [opts]
 * @param {number} [opts.tolerance=0.02] 允许的偏差比例（合并/去重说明可能造成小差异）
 * @returns {{declared:number[], actual:number, offBy:number, overLimit:boolean, sample:string}}
 */
export function checkDeclaredTotal(text, actualTotal, opts = {}) {
  const t = String(text || '');
  const actual = Number(actualTotal) || 0;
  const tol = Number(opts.tolerance ?? 0.02);
  if (!actual) return { declared: [], actual, offBy: 0, overLimit: false, sample: '' };

  // 只说「总计/合计/共 N 条（个）用例」这类明确的用例总数，
  // 不管「14 个返回码」「3 张表」这种其它计数。
  const declared = [];
  for (const line of t.split(/\r?\n/)) {
    if (line.length > 400) continue;
    for (const m of line.matchAll(/(?:总计|合计|共)\s*[:：]?\s*(\d{2,5})\s*(?:条|个)\s*(?:用例|测试用例)?/g)) {
      const n = Number(m[1]);
      // 只在提到「用例」或紧邻「总计/合计」时计入，避免把业务计数当用例总数
      if (/用例/.test(m[0]) || /总计|合计/.test(m[0])) declared.push(n);
    }
  }
  if (!declared.length) return { declared: [], actual, offBy: 0, overLimit: false, sample: '' };

  // 取最接近实际值的那个声明：一份文档可能多处声明（分章节统计），
  // 只要有一处对得上就不算失真；全都不对才算。
  const minOff = Math.min(...declared.map((n) => Math.abs(n - actual)));
  const allowed = Math.max(3, Math.round(actual * tol));
  const overLimit = minOff > allowed;
  const worst = declared.reduce((a, b) => (Math.abs(a - actual) >= Math.abs(b - actual) ? a : b));
  return {
    declared,
    actual,
    offBy: minOff,
    overLimit,
    sample: overLimit ? `交付物声明 ${worst} 条，实际解析出 ${actual} 条（差 ${minOff}）` : '',
  };
}

/**
 * 「关联需求」列必须承接输入里的真实需求编号（2026-11-27）
 *
 * 实测 7fd39497 / 7028b200：关联需求列填的是
 *   「九维必测点 U1」「有效等价类 0<=len(a)<=255」「经验规则 空值」「正交覆盖 full」
 * —— 一条都没指向 FR-/NFR-/API- 编号。审核判 traceability major：
 * 「无一条指向 FR/NFR/API 编号，上游 44 条需求未承接」。
 *
 * 现有 orphanRequirement 只能抓「格式对但编号不存在」（如 FR-999），
 * 抓不到「整列都不是编号」。这条补的就是这个缺口。
 *
 * @param {Array} cases parseCaseTable 解析出的用例
 * @param {Object} ctx { originalInput, minRatio }
 * @returns {{total:number, traced:number, ratio:number, overLimit:boolean, sample:string, skipped?:string}}
 */
/**
 * 系统确定性生成行的编号前缀（DC 基线 + 九维必测 + 接口补齐）
 *
 * 这些行由平台按 9dem 基线/必测矩阵确定性落地，不是模型写的用例。
 * 「关联需求」列对它们只能尽力映射（resolveRequirementTrace），映射不到时
 * 会写「未映射」/「九维必测点 U1」——若计入追溯分母，只要系统补了 4 条以上，
 * 未追溯就必然 >3，traceabilityPass 恒为 false，交付物永远带「需求可回溯」失败项；
 * 而外科式修复的补丁表里没有「关联需求」列，模型改不动，只能整份重生成再卡住。
 */
const SYSTEM_GENERATED_ID_RE = /^(?:DC|UD|DD|PD|OD|SD|PF|NW|TM|CP|IT-API)-\d/i;

export function isSystemGeneratedCase(c) {
  const id = String(c?.id || c?.caseId || '');
  return SYSTEM_GENERATED_ID_RE.test(id);
}

export function checkTraceability(cases, ctx = {}) {
  const original = String(ctx.originalInput || '');
  const list = Array.isArray(cases) ? cases : [];
  const empty = { total: 0, traced: 0, ratio: 1, overLimit: false, sample: '' };

  // 输入本身没有编号体系时不做判定：没有基准
  const srcIds = new Set();
  for (const m of original.matchAll(/\b((?:FR|NFR|API|REQ|UC)-\d{1,4})\b/gi)) srcIds.add(m[1].toUpperCase());
  if (srcIds.size < 2) return { ...empty, skipped: 'source-has-no-requirement-ids' };
  if (!list.length) return { ...empty, skipped: 'no-cases' };

  const realIds = new Set([...srcIds]);
  let traced = 0;
  let judged = 0;
  let systemRows = 0;
  const bad = [];
  for (const c of list) {
    // 系统确定性生成的行只做尽力映射，不参与追溯率判定（见 SYSTEM_GENERATED_ID_RE）
    if (isSystemGeneratedCase(c)) { systemRows += 1; continue; }
    judged += 1;
    const trace = String(c.trace || c.requirement || '').trim();
    const ids = [...trace.matchAll(/\b((?:FR|NFR|API|REQ|UC)-\d{1,4})\b/gi)].map((m) => m[1].toUpperCase());
    const hit = ids.some((id) => realIds.has(id));
    if (hit) traced += 1;
    else if (bad.length < 6) bad.push(`${c.id || '?'}: ${trace.slice(0, 30) || '(空)'}`);
  }
  // 全是系统行（模型一条都没写）：没有可判定的模型用例，不做追溯判定
  if (!judged) return { ...empty, skipped: 'only-system-cases', systemRows };
  const ratio = Math.round((traced / judged) * 1000) / 1000;
  const minRatio = Number(ctx.minRatio ?? 0.5);
  /**
   * 追溯率 + 绝对条数兜底（2026-12-01）
   *
   * 纯比例在小样本上不可靠：10 条里 5 条追溯上就算「达标」，
   * 但 5 条对不上的用例同样是 5 条缺陷。
   * 兜底：未追溯条数 > maxUntraced 时直接判超限（默认 3）。
   */
  const maxUntraced = Number(ctx.maxUntraced ?? 3);
  const untraced = judged - traced;
  return {
    total: judged,
    traced,
    ratio,
    untraced,
    systemRows,
    overLimit: ratio < minRatio || untraced > maxUntraced,
    sample: ratio < minRatio
      ? `仅 ${traced}/${judged} 条关联到真实需求编号；样例 ${bad.slice(0, 3).join(' | ')}`
      : '',
  };
}

/**
 * 检测「无法唯一判定」的断言写法（2026-11-27）
 *
 * 实测被审核判 major 的三类：
 *   ① 否定式：「resultcode 不等于 103000」——只排除一个值，不验证正确值
 *   ② 多选式：「返回 HTTP 4xx 或业务失败码」「返回 200 或 400」——无法唯一判定
 *   ③ 自相矛盾：同一句里既断言成功码又断言失败码
 * 现有 inspectAssertion 把 ①②③ 全判成「可判定」，审核因此反复指出
 * 「系统门禁 99.4% 仅反映断言可解析，不代表内容可信」。
 *
 * @param {string} expected 预期结果文本
 * @param {Object} [ctx] { successCode, errorCodes }
 * @returns {{issues:string[]}}
 */
export function inspectAssertionAmbiguity(expected, ctx = {}) {
  const e = String(expected || '');
  const issues = [];
  if (!e.trim()) return { issues };

  const successCode = String(ctx.successCode || '');
  const errorCodes = Array.isArray(ctx.errorCodes) ? ctx.errorCodes : [];
  /**
   * 需求声明「一律 HTTP 200 + 业务码」时，2xx/4xx 区间不是有效判据（2026-12-10）
   *
   * 生产 5fc4d268：原文每个接口都写「通信协议：HTTP+JSON」，返回体是
   * `{"resultCode":"103000","desc":"成功"}`，全文只有「返回码」语义；
   * 交付物文首也自述「所有接口一律 HTTP 200 + resultCode 业务码，不存在 4xx/5xx 断言」，
   * 但 DC 批 34 条仍写「返回 4xx 状态码」、25 条写「返回 2xx 状态码」。
   * 三审连续四轮都点名这一条（major/assertion「无状态码，不可判定」+ major/fact
   * 「与自定 HTTP200 口径自相矛盾」）。
   *
   * 门禁原来把「4xx」当成合格状态码判据（inspectAssertion 的 status 模式命中），
   * 于是一份**自己声明不存在 4xx** 的交付物，靠 4xx 断言拿到了「可判定」。
   * 判据：需求给了业务码体系（successCode 或码表），且断言用的是**区间**（2xx/4xx/5xx）
   * 而非具体三位码 → 判不可判定（该场景下唯一有效判据是具体业务码）。
   * 具体三位码（200/401）不受影响：它至少是唯一可判的。
   */
  const hasCodeSystem = !!successCode || errorCodes.length > 0;
  if (hasCodeSystem) {
    /**
     * 否定/限定语再收紧（2026-12-10 二次修）
     *
     * 生产 TC-014 的断言是 `HTTP 状态码 200（非 5xx）` —— 有效判据是那个**具体的 200**，
     * 括号里的「非 5xx」只是补充说明。原判据只回看 10 个字符，且要求否定词在
     * 「返回」之前，`（非 5xx）` 抓不到 → 判成「用 5xx 作判据」，14 条误杀。
     *
     * 现在：① 回看窗口放到 12 字；② 认「非」「不得」「不」等直接否定；
     * ③ 括号包裹的区间（`（非 5xx）`/`(非5xx)`）同样视为说明。
     */
    const isNegatedRange = (text, index) => {
      const before = text.slice(Math.max(0, index - 12), index);
      // 「非 5xx」「（非5xx）」：否定词与区间之间只允许空白
      if (/(?:不|非|不得|不应|不能|禁止|避免|无)\s*(?:返回|出现|产生)?\s*\(?\s*$/.test(before)) return true;
      /**
       * 「5xx 响应数均为 0」「5xx 数为 0」是**统计计数器**，不是期望状态码（2026-12-10）
       *
       * 生产 TC-091：「两接口 HTTP 5xx 响应数均为 0」——期望值是那个 0，
       * 5xx 只是被统计的对象。判它「用 5xx 当判据」是误杀。
       */
      const after = text.slice(index, index + 28).replace(/^(?:HTTP\s*)?/i, '');
      if (/^\s*[1-5]xx\s*(?:响应)?\s*(?:数|条数|次数|计数)/i.test(after)) return true;
      if (/^\s*[1-5]xx[\s\S]{0,10}?(?:均为|为|=|＝)\s*0\b/i.test(after)) return true;
      return false;
    };
    const ranges = new Set();
    for (const m of e.matchAll(/\b(?:HTTP\s*)?([1-5]xx)\b/gi)) {
      if (isNegatedRange(e, m.index)) continue;
      ranges.add(m[1].toLowerCase());
    }
    // 句子里已经有具体三位码（200/401）时，区间只是补充说明，不再单独判。
    // 但「P95≤500ms」「1000 次/分钟」这类数字不是状态码 —— 必须带 HTTP/状态码语境
    // （2026-12-10：TC-091 的 500ms 被当成 5xx 判据，属误杀）
    const STATUS_CONTEXT = /(?:HTTP|状态码|响应码|返回码|status)/i;
    const concreteStatus = [...e.matchAll(/\b([1-5]\d{2})\b/g)]
      .filter((m) => {
        if (/\b[1-5]xx\b/i.test(e.slice(Math.max(0, m.index - 8), m.index + 4))) return false;
        const around = e.slice(Math.max(0, m.index - 14), m.index + 4);
        return STATUS_CONTEXT.test(around);
      });
    if (ranges.size && !concreteStatus.length) {
      issues.push(
        `原文已有业务码体系，断言却用状态码区间（${[...ranges].join('/')}）——`
        + '该需求唯一有效判据是具体业务码（如 resultCode=成功码），区间无法落到唯一码值',
      );
    }
  }

  // 先把「否定提及」剔掉再判「是否断言成功」。
  // 「返回 130032（traceId不能为空），不得返回 103000」是一条**正确且唯一**的断言，
  // 但里面有成功码字样；不剔除就会把大量正常用例判成自相矛盾
  // （实测第一版 210 条里误判 80 条，占 38%）。
  const positive = e.replace(/(?:不得|不应|不能|不|未|非|≠|不等于|不为|排除|而不是)[^0-9\n]{0,6}(\d{3,8})/g, '');

  const assertsSuccess = !!successCode && new RegExp(`\\b${successCode}\\b`).test(positive);
  const assertsFail = errorCodes.some((c) => new RegExp(`\\b${c}\\b`).test(positive))
    || /失败码|错误码/.test(positive);

  // ③ 自相矛盾：同一句里既要求成功码又要求失败码
  if (assertsSuccess && assertsFail) {
    issues.push(`同句既断言成功码 ${successCode} 又断言失败码，无法判定通过与否`);
  }

  // ① 否定式：只排除一个码值、且全句没给出期望的正确码值
  //
  // 但「拒绝类」用例的否定式是**正确写法**：「返回 130032，不得返回成功码 103000」
  // 通过/失败唯一可判。只有把它当正常路径结论（如「返回结果不等于 103000」）
  // 才是无法判定的。第一版没区分，210 条里误判 80 条。
  const isRejectCase = /拒绝|失败|不允许|非法|不能为空|越权|不通过|错误提示|参数错误/.test(e);
  if (!isRejectCase && /(?:≠|不等于|不为)\s*["“]?(\d{3,8})/.test(e)) {
    const named = (e.match(/\b\d{4,8}\b/g) || []).filter((n) => n !== successCode);
    if (!named.length) {
      issues.push('否定式断言只排除单一码值，未给出期望的正确码值');
    }
  }

  // ② 多选式 / 集合式：无法唯一判定
  //
  // 「A 或 B」的判定口径不唯一 —— 执行者不知道按哪个验收。
  // 实测任务 3aecc61b：109 条 DC 基线用例的预期统一是
  //   「正常接受并处理（可判定：返回 HTTP 200 或业务成功码；…）」
  //   「拒绝并提示格式要求（可判定：返回 HTTP 4xx 或返回业务失败码，…）」
  // 两条都是二选一，审核判 assertion major（「无文案/字段值/状态码，不可判定」）。
  // 原正则只认「4xx 或 5xx」「返回 123 或 456」这类数字相邻写法，
  // 抓不到「HTTP 200 或业务成功码」——而它正是系统自己补强出来的句式。
  if (/\b4\d{2}\s*或\s*\d|返回\s*\d{3}\s*或\s*\d{3}|成功或错误状态/.test(e)) {
    issues.push('多选式断言（A 或 B），无法唯一判定');
  }
  // HTTP 状态码与业务码用「或」并列 → 两者都不唯一
  // 注意 [1-5]\d{2} 抓不到「4xx」，而系统补强文案里正好用了 4xx 这种区间写法
  const HTTP_OR_CODE = /\b(?:HTTP\s*)?(?:[1-5]\d{2}|[1-5]xx)\b[\s\S]{0,16}?或[\s\S]{0,16}?(?:业务)?(?:成功码|失败码|错误码|返回码|状态码)/;
  const CODE_OR_HTTP = /(?:成功码|失败码|错误码|返回码|状态码)[\s\S]{0,16}?或[\s\S]{0,16}?\b(?:HTTP\s*)?(?:[1-5]\d{2}|[1-5]xx)\b/;
  if (HTTP_OR_CODE.test(e) || CODE_OR_HTTP.test(e)) {
    issues.push('HTTP 状态码与业务码以「或」并列（如「返回 HTTP 200 或业务成功码」），执行者无法确定按哪个验收');
  }
  /**
   * 两个**业务码**用「或」并列（2026-12-03）
   *
   * 实测任务 37280014：#15 —— 16 条功能图用例预期写
   * 「103001+authPageUrl 或 103000+creditToken」，两个成功码二选一，
   * 执行者不知道按哪个验收。原文里 103001 是「返回授权页」、103000 是「成功」，
   * 它们是**不同分支**，不可能同时是同一条用例的合法结论。
   */
  const TWO_CODES = /\b\d{4,8}\b[\s\S]{0,24}?或[\s\S]{0,24}?\b\d{4,8}\b/;
  if (TWO_CODES.test(e) && !/不等于|不得返回|不应返回/.test(e)) {
    issues.push('两个业务码以「或」并列（如「103001 或 103000」），不同码是不同分支，执行者无法确定按哪个验收');
  }
  // 「4xx」这类状态码区间：只有在**本身构不成唯一判据**时才算多选。
  //
  // 判定口径（2026-12-02 二次修正）：
  //   · 需求没给业务码体系时，HTTP 语义（2xx/4xx）是**唯一可用**的判据，
  //     必须放行 —— 否则「无码体系」的需求永远无法产出合格断言；
  //   · 同一句里出现**两个不同区间**（如「4xx 或 5xx」）→ 真的二选一，判弱；
  //   · 区间与业务码并列（已在上面 HTTP_OR_CODE 覆盖）→ 判弱；
  //   · 被否定的区间（「不返回 5xx」）是排除条件，不算期望值。
  const NEG = /(?:不|不得|不应|不能|禁止|避免|无)\s*(?:返回|出现|产生)?\s*(?:HTTP\s*)?$/i;
  const regions = new Set();
  for (const m of e.matchAll(/\b(?:HTTP\s*)?([1-5]xx)\b/gi)) {
    const before = e.slice(Math.max(0, m.index - 10), m.index);
    if (NEG.test(before)) continue;
    regions.add(m[1].toLowerCase());
  }
  if (regions.size >= 2) {
    issues.push(`状态码区间多选（${[...regions].join(' / ')}），未落到唯一码值`);
  }
  if (/\b(?:HTTP\s*)?4\d{2}\s*[~～-]\s*5?\d{2}\b/.test(e)) {
    issues.push('状态码以数值区间给出，未落到唯一码值');
  }
  if (/码值全集|∈\s*\{|属于码值/.test(e)) {
    issues.push('集合式断言（∈ 码值全集），无法唯一判定');
  }

  return { issues };
}

/**
 * 编造的「表.列」标识符（2026-11-27）
 *
 * 实测 fact 类 major 的最大来源（21 天 126 条）：
 *   auth_token.expire_time（原文建表是 expires_time）
 *   uid_binding.uuid（原文无此列）
 *   sms_send_log（原文无此表）
 * 这类最好核验——原文有 DDL/字段表，逐个比对即可。
 * checkInventedIdentifiers 只覆盖接口路径与字段名，没覆盖「表.列」。
 *
 * @param {string} delivered
 * @param {string} original
 * @param {Object} [opts] { maxRatio=0.34, minIdentifiers=5 }
 * @returns {{invented:string[], total:number, ratio:number, overLimit:boolean, skipped?:string}}
 */
export function checkInventedDbObjects(delivered, original, opts = {}) {
  const src = String(original || '');
  const text = String(delivered || '');
  const empty = { invented: [], total: 0, ratio: 0, overLimit: false };
  if (src.trim().length < 100) return { ...empty, skipped: 'no-source' };

  // 抽取「表.列」形态（蛇形/驼峰 + 点 + 蛇形/驼峰）
  //
  // 必须限定在**数据库语境**里。第一版不看语境，把工具内部字段名
  // （design.methods / design.cases / summary.gapmessage）也当成表列，
  // 一份交付物误报 4 个。真正的表列一定出现在「表/字段/列/DDL/SQL/数据库」附近。
  const DB_CONTEXT = /表|字段|列|DDL|SQL|数据库|schema|落库|入库/i;
  // 代码命名空间 / JS 全局对象：它们出现在「字段」语境里也不是数据库表
  const CODE_NAMESPACES = /^(?:window|document|console|process|globalthis|module|exports|require|design|summary|result|response|request|args|opts|ctx|req|res|this|self|object|array|json)$/i;
  // 常见 TLD / 方法名：`evil.example`、`window.alert` 这类不是列
  const NOT_A_COLUMN = /^(?:alert|log|warn|error|info|debug|then|catch|map|filter|reduce|example|local|com|cn|net|org|io|dev|test)$/i;
  const found = new Map();
  /**
   * 配置项 key / 资源文件名不是「库表.列」（2026-12-10）
   *
   * 现场：生产任务 0b17c7fc 被判「编造表列」8 个，逐条看全是误判：
   *   · `tag_new.png` / `tag_old.png` / `gift3.png` —— 图片资源文件名，
   *     所在行有「配置」二字就被当成数据库语境，`.png` 被当列名；
   *   · `tag_rule.user_attr` —— 运营平台的配置项 key（原文写「规则参考下表」）；
   *   · `marketing.switch.sign_status_query` —— 开关配置 key，被切成 `marketing.switch`。
   * 这类误判会让「假设声明充分、资源命名合理」的交付物直接判不过。
   */
  const RESOURCE_EXT = /^(?:png|jpg|jpeg|gif|svg|webp|ico|bmp|pdf|zip|tar|gz|csv|xml|yml|yaml|toml|ini|conf|log|mp4|mp3|wav)$/i;
  const CONFIG_CONTEXT = /配置|开关|运营平台|后台配置|规则表|key\s*=/i;
  for (const line of text.split(/\r?\n/)) {
    if (!DB_CONTEXT.test(line)) continue;
    // 配置/资源语境的行只认「表.列」的强形态：前后文明确出现「表/字段/列」
    const configish = CONFIG_CONTEXT.test(line) && !/表\.?列|数据库表|DDL|CREATE TABLE|字段名/i.test(line);
    for (const m of line.matchAll(/\b([a-z][a-z0-9_]{2,30})\.([a-z][a-z0-9_]{2,30})\b/gi)) {
      const table = m[1].toLowerCase();
      const col = m[2].toLowerCase();
      if (/^(?:www|http|https|api|data|res|req|err|obj|this|self)$/.test(table)) continue;
      if (/^(?:com|cn|net|org|js|ts|md|json|html|txt|csv|xlsx|docx)$/.test(col)) continue;
      // 资源文件扩展名
      if (RESOURCE_EXT.test(col)) continue;
      if (CODE_NAMESPACES.test(table)) continue;
      if (NOT_A_COLUMN.test(col)) continue;
      // 配置 key 形态（三段以上，如 marketing.switch.sign_status_query）整条不进
      if (/^[a-z][a-z0-9_]{2,30}\.[a-z][a-z0-9_]{2,30}\.[a-z]/i.test(`${table}.${col}.`.slice(0, 200))
        && /(?:^|[\s`'"（(])[a-z][a-z0-9_]{2,30}\.[a-z][a-z0-9_]{2,30}\.[a-z]/i.test(line)) continue;
      if (configish) continue;
      if (!found.has(`${table}.${col}`)) found.set(`${table}.${col}`, { table, col });
    }
  }
  if (!found.size) return { ...empty };

  const invented = [];
  for (const [key, { table, col }] of found) {
    // 表名或列名任一个在原文出现即认为有依据（原文可能只给字段名不给表名）
    if (src.toLowerCase().includes(table) || src.toLowerCase().includes(col)) continue;
    invented.push(key);
  }
  const total = found.size;
  const ratio = Math.round((invented.length / total) * 1000) / 1000;
  const maxRatio = Number(opts.maxRatio ?? 0.34);
  const minIdentifiers = Number(opts.minIdentifiers ?? 5);
  const smallSampleBad = total < minIdentifiers && invented.length >= 3;
  return {
    invented,
    total,
    ratio,
    overLimit: total >= minIdentifiers ? ratio > maxRatio : smallSampleBad,
  };
}

/**
 * 交付物声明的用例总数必须等于实际解析出的用例行数（见上）
 *
 * @param {string} text
 * @param {number} actualTotal
 * @param {Object} [opts]
 * @returns {Object}
 */
/**
 * 校验「用例断言的成功码」是否属于它调用的那个接口（2026-12-01）
 *
 * 实测审核判：「preAuth 首次未绑定期望 resultcode=103000，FR-001 应为 103001」
 * —— 全局只有一个成功码是不够的，同一系统不同接口/分支的成功码可以不同。
 *
 * 判据要防误伤：
 *   ① 只判「正常层」用例（异常层断言失败码本来就不是成功码）；
 *   ② 用例必须能定位到接口（步骤里写了路径，或用例自带 endpoint）；
 *   ③ 该接口在需求里有登记的码集合；
 *   ④ 用例断言的码 **既不在该接口集合里**，又**不是系统级通用码**
 *      （通用码 = 出现在 ≥3 个接口集合里的码，如全局成功码）。
 *      这样 preAuth 用 103000（所有接口都有）不判，而
 *      给 smsSend 断言 103001（只有 preAuth 有）会被判出。
 *
 * @param {Array} cases parseCaseTable 的结果（含 steps/expected/layer）
 * @param {Object} ctx { endpointCodes, endpoints }
 * @returns {{total:number, checked:number, violations:Array, overLimit:boolean, skipped?:string}}
 */
export function checkEndpointSuccessCodes(cases, ctx = {}) {
  const endpointCodes = ctx.endpointCodes && typeof ctx.endpointCodes === 'object' ? ctx.endpointCodes : {};
  const paths = Object.keys(endpointCodes);
  const empty = { total: 0, checked: 0, violations: [], overLimit: false };
  if (!paths.length) return { ...empty, skipped: 'no-endpoint-codes' };
  if (!Array.isArray(cases) || !cases.length) return { ...empty, skipped: 'no-cases' };

  // 通用码：出现在 ≥3 个接口的集合里 → 视为系统级，不参与判定
  const freq = new Map();
  for (const p of paths) for (const c of endpointCodes[p]) freq.set(c, (freq.get(c) || 0) + 1);
  const genericCodes = new Set([...freq.entries()].filter(([, n]) => n >= 3).map(([c]) => c));

  const violations = [];
  let checked = 0;
  for (const c of cases) {
    const layer = String(c.layer || '').trim();
    if (layer && layer !== '正常') continue;

    const steps = String(c.steps || '');
    const own = c.endpoint && c.endpoint.path ? String(c.endpoint.path) : '';
    const calledPath = own && endpointCodes[own]
      ? own
      : paths.find((p) => steps.includes(p));
    if (!calledPath) continue;

    const allowed = endpointCodes[calledPath];
    if (!Array.isArray(allowed) || !allowed.length) continue;

    const expected = String(c.expected || '');
    const asserted = [...expected.matchAll(/\b(\d{4,8})\b/g)].map((m) => m[1]);
    if (!asserted.length) continue;

    checked += 1;
    /**
     * 只判「断言了别的接口的专属成功码」
     *
     * 第一版把任意 4~8 位数字都当码比对，误报一片：
     *   · `TC-104 断言 8080` —— 那是端口号
     *   · `TC-016 断言 3600000` —— 那是毫秒时间戳
     *   · `preAuth 断言 130082` —— 那是错误码，异常场景本来就该断言它
     * 实测 5 份交付物里这个检查报出 40+ 条几乎全是误报。
     *
     * 收紧为：候选码必须是**其它接口的专属成功码**
     *   —— 出现在某个接口的成功码集合里、且不是系统级通用码。
     */
    const bad = asserted.filter((code) => {
      if (allowed.includes(code)) return false;                 // 本接口的码
      if (genericCodes.has(code)) return false;                 // 系统级通用码
      const isOtherEndpointSuccess = paths.some((p2) => p2 !== calledPath && endpointCodes[p2].includes(code));
      return isOtherEndpointSuccess;
    });
    if (bad.length) {
      violations.push({
        id: c.id || '',
        path: calledPath,
        asserted: bad,
        allowed: allowed.slice(0, 4),
        detail: `${c.id || ''} 调用 ${calledPath} 却断言 ${bad.join('/')}，该接口需求定义的码是 ${allowed.slice(0, 3).join('/')}`,
      });
    }
  }
  return {
    total: cases.length,
    checked,
    violations,
    overLimit: violations.length > Number(ctx.maxViolations ?? 0),
  };
}

/**
 * 前置条件 / 输入数据 / 执行步骤 三处的数据必须自洽（2026-12-01）
 *
 * 实测任务 db8bf86b 审核判最多的一类：
 *   「前置条件写 clawUid=CU1001…CU1008，执行步骤却用 C1001…C1005、DEV1001」
 *   「前置为 clawUid=CU6001/uid=U6001，步骤却传 clawUid=CU5003」
 *   「TC-001 执行步骤的 clientId/clawUid/timestamp 与输入数据不一致」
 * 这类用例**照做必然失败**，但每一句单独看都通顺，只能靠交叉比对发现。
 *
 * 判据：用例三处声明的**标识符型取值**（全大写+数字、带前缀的 ID）取交集，
 * 若某个字段在前置条件与步骤里给了**不同**的具体值，判为不一致。
 * 只比对形如 `name=VALUE` 且 VALUE 含数字的（纯业务词如 true/false 不掺和）。
 *
 * @param {Array} cases parseCaseTable 结果
 * @returns {{total:number, checked:number, violations:Array, overLimit:boolean}}
 */
/**
 * 用例输入里的字段名必须在原始需求中出现过（2026-12-01）
 *
 * 实测任务 397c42a1：58 条 DC 用例（占全量 29%）建在 `requirement` 这个字段上，
 * 输入是 `requirement="abc..."`、关联需求是 `有效等价类 1<=len(requirement)<=3683`。
 * 而原始需求里 **requirement 出现 0 次** —— 它是平台自己的 9dem 执行器
 * `buildInputSpecFromTask` 造的占位字段名（把整份需求当字符串），
 * 又因为 design-methods 的 isRealFieldName 漏了这道排除，直接进了确定性基线。
 *
 * 后果：三个审核员两轮都给 blocker 一票否决（47/48 分），
 * 而用例门禁判「可用率 100%，达标」—— 因为门禁只看「每条能否执行」，
 * 看不出「这个字段压根不存在」。这是两套口径的盲区，必须补在门禁侧。
 *
 * 判据刻意收窄，只抓「明显是字段名却不在原文」的：
 *   · 只取 `name=` / `name:` 左侧的键，且键必须是 [a-zA-Z][a-zA-Z0-9_]{2,} 形式的裸标识符；
 *   · 排除中文键、带引号的值、纯数字；
 *   · 原文里以任何常见写法（驼峰拆分/下划线/连字符）出现过即算有依据；
 *   · 超过 maxRatio（默认 0.5）或绝对数 ≥ 8 才判超限，避免少量命名扩展误杀。
 *
 * @param {Array} cases parseCaseTable 结果
 * @param {string} original 原始需求文本
 * @param {Object} [opts]
 * @returns {{fieldNames:string[], invented:string[], ratio:number, hot:Array, overLimit:boolean, skipped?:string}}
 */
/**
 * 中文字段概念 → 英文字段名的对照（2026-12-10）
 *
 * 只收「中文需求文档里高频出现、且英文写法基本唯一」的映射。
 * 每项：[英文字段名（小写，分词后匹配）, 原文里可能出现的中文写法]
 *
 * 为什么不做得更宽：这项检查的价值是抓「原文压根没有的物理字段」
 * （如 requirement="abc" 这种把整份需求当字段名的编造）。
 * 放得太宽会让真编造漏网，所以宁缺毋滥，只补常见翻译。
 */
const CN_FIELD_CONCEPTS = [
  [/^phone$|^mobile$|^tel$|^telephone$/, /手机号|手机号码|电话号码|电话|号码/],
  [/^userid$|^user$|^uid$|^openid$|^unionid$/, /用户id|用户Id|userid|用户标识|用户/],
  [/^aibeancount$|^beancount$|^aibean$|^bean$|^balance$|^amount$/, /ai豆|a豆|豆数|数量|余额/],
  [/^jumpurl$|^redirecturl$|^linkurl$|^url$|^link$|^jump$/, /跳转链接|跳转地址|链接|地址/],
  [/^tagimgurl$|^tagimg$|^tagurl$|^tagimage$/, /标签图|标签图片/],
  [/^tag$|^tags$|^tagid$/, /标签/],
  [/^signin|^signstatus$|^signindays$|^sign$|^checkin/, /签到/],
  [/^continuous|^consecutive|^streak/, /连续|连签/],
  [/^taskid$|^taskno$|^task$|^tasklist$/, /任务id|任务id|任务号|任务/],
  [/^taskstatus$|^status$|^state$/, /状态/],
  [/^reward$|^prize$|^award$/, /奖励|奖品|领奖/],
  [/^icon$|^iconurl$|^iconimg$/, /图标/],
  [/^version$|^appversion$|^versioncode$/, /版本号|版本/],
  [/^platform$|^client$|^channel$|^os$|^terminal$/, /端|平台|客户端|渠道/],
  [/^days$|^day$|^daycount$/, /天数|天/],
];
const CN_CONCEPT_KEYS = CN_FIELD_CONCEPTS.map(([re]) => re);

/**
 * 字段名是否能对应到原文出现过的中文概念
 * @param {string} name 用例里的字段名
 * @param {string} src 原始需求全文
 */
function hasChineseConceptFor(name, src) {
  const low = String(name || '').toLowerCase();
  // 驼峰拆词：aiBeanCount → aibeancount + ai|bean|count
  const parts = low.split(/[_\-\s]+/).filter(Boolean);
  const joined = parts.join('');
  for (let i = 0; i < CN_FIELD_CONCEPTS.length; i += 1) {
    const [re, cnRe] = CN_FIELD_CONCEPTS[i];
    if (!re.test(joined)) continue;
    if (cnRe.test(src)) return true;
  }
  // 复合名（aiBeanCount）各段都能在原文找到对应概念时也算有依据
  if (parts.length >= 2) {
    const hit = parts.every((p) => {
      const idx = CN_CONCEPT_KEYS.findIndex((re) => re.test(p));
      return idx >= 0 && CN_FIELD_CONCEPTS[idx][1].test(src);
    });
    if (hit) return true;
  }
  return false;
}

export function checkInventedFieldNames(cases, original, opts = {}) {
  const list = Array.isArray(cases) ? cases : [];
  const empty = { fieldNames: [], invented: [], ratio: 0, hot: [], overLimit: false };
  if (!list.length) return { ...empty, skipped: 'no-cases' };
  const src = String(original || '');
  if (src.length < 200) return { ...empty, skipped: 'no-source' };
  const maxRatio = Number(opts.maxRatio ?? 0.5);
  const maxAbsolute = Number(opts.maxAbsolute ?? 8);

  const srcLower = src.toLowerCase();
  // 原文中的英文单词集合（含驼峰拆分与下划线变体），用于「出现过即算有依据」
  const srcTokens = new Set();
  for (const m of srcLower.matchAll(/[a-z][a-z0-9_]{2,}/g)) {
    srcTokens.add(m[0]);
    // camelCase / snake_case 拆分后的各段也算（clawUid → claw, uid）
    for (const part of m[0].split(/[_\d]+/)) {
      if (part.length >= 3) srcTokens.add(part);
    }
  }

  // 统计所有用例里出现的字段名 → 引用该字段的用例编号
  const usage = new Map();
  const norm = (k) => String(k || '').toLowerCase();
  for (const c of list) {
    const blob = `${c.input || ''} ${c.steps || ''} ${c.precondition || ''}`;
    for (const m of blob.matchAll(/([a-zA-Z][a-zA-Z0-9_]{2,})\s*[=:]\s*["']/g)) {
      const name = m[1];
      if (!usage.has(name)) usage.set(name, new Set());
      usage.get(name).add(String(c.id || '').trim());
    }
  }
  if (!usage.size) return { ...empty, skipped: 'no-field-assignments' };

  const fieldNames = [...usage.keys()];
  const invented = [];
  for (const name of fieldNames) {
    const low = norm(name);
    if (srcTokens.has(low)) continue;
    if (srcLower.includes(low)) continue;
    // camelCase → 原文可能写成全大写常量或带连字符
    if (srcLower.includes(low.replace(/([A-Z])/g, '-$1').toLowerCase())) continue;
    /**
     * 中文概念 → 英文字段名 的翻译不算编造（2026-12-10）
     *
     * 现场：生产任务 0b17c7fc 的用例写 `phone=13800138000`、`aiBeanCount=100`、
     * `jumpUrl=https://…`，而原文只有「手机号 / AI豆数量 / 跳转链接」——
     * `phone` 在原文出现 0 次，于是被判「编造字段名」，40 条用例因此不可用。
     * 但对中文需求来说，把中文字段翻译成英文是**正常且必要**的做法：
     * 不翻译就得用中文做字段名，接口根本发不出去。
     *
     * 判据：字段名（含驼峰拆分）的英文语义能对应到原文出现过的中文概念 → 算有依据。
     * 只收**高置信度**的常用对照，避免把真编造（如 requirement、
     * 或原文根本没有的物理字段）也放过。
     */
    if (hasChineseConceptFor(name, src)) continue;
    if (isTestDataIdentifier(name)) continue;
    invented.push(name);
  }

  // 热点字段：被大量用例引用的编造字段（最该整批删除的那类）
  const hotThreshold = Number(opts.hotThreshold ?? 8);
  const hot = invented
    .map((name) => ({ name, cases: usage.get(name).size, sample: [...(usage.get(name) || [])].slice(0, 4) }))
    .filter((x) => x.cases >= Math.min(5, hotThreshold))
    .sort((a, b) => b.cases - a.cases)
    .slice(0, 5);

  const ratio = fieldNames.length ? invented.length / fieldNames.length : 0;
  // 判定三档，任一成立即超限（2026-12-01）：
  //   ① 编造字段数 ≥ maxAbsolute（绝对量够大，无论占比）；
  //   ② 单个编造字段被 ≥ hotThreshold 条用例引用 —— 这是最危险的一类：
  //      实测 397c42a1 只有 requirement 一个编造字段，但 58 条用例建在它上面
  //      （占总量的 29%）。只看「编造字段个数 / 字段总数」会被稀释成 1/6≈17%，
  //      判不出来。字段是"少数"但用例是"大批"的时候，危害由用例数决定。
  //   ③ 占比超 maxRatio 且字段基数 ≥6（少量命名扩展不算）。
  const hotHeavy = hot.some((x) => x.cases >= hotThreshold);
  // ④ 编造字段的**总影响面**（2026-12-03）
  //
  // 实测任务 93a03475：编造了 remark/loginPriority/activityId/tokenConsumedMonth/
  // lotteryRemain 五个字段，单个只被 2~7 条用例引用（都低于 hotThreshold=8），
  // 但合计影响 29 条用例（占 275 条的 10.5%）。按单字段阈值判不出来，
  // 而审核一眼就看出「37 条基于需求中不存在的字段」。
  // 判据：受影响用例总数 ≥ maxAbsolute(8) 且占比 ≥ 5% → 超限。
  const affectedCases = (() => {
    const ids = new Set();
    for (const name of invented) {
      const set = usage.get(name);
      if (!set) continue;
      for (const id of set) ids.add(id);
    }
    return ids.size;
  })();
  const affectedRatio = list.length ? affectedCases / list.length : 0;
  const broadImpact = affectedCases >= maxAbsolute && affectedRatio >= 0.05;

  const overLimit = invented.length >= maxAbsolute
    || hotHeavy
    || broadImpact
    || (fieldNames.length >= 6 && ratio > maxRatio);

  return {
    fieldNames: fieldNames.slice(0, 20),
    invented: invented.slice(0, 20),
    ratio: Math.round(ratio * 1000) / 1000,
    hot,
    affectedCases,
    affectedRatio: Math.round(affectedRatio * 1000) / 1000,
    overLimit,
  };
}

/**
 * 同一输入不能给出相反的预期（2026-12-03）
 *
 * 实测任务 37280014：#3/#12/#25 ——
 *   · clawUid="" 在 DC-017 判拒绝、DC-071 判成功 103000（共 5 组）
 *   · skillName="张三"（2 字符）在 DC-005 判成功 103001、DC-006 判「长度超限」
 *   · 31 位 sign 在 DC-037/041 判拒绝、DC-039/040 判成功
 * 审核判 logic major「同一输入给出相反预期，执行者无法判断哪条是对的」。
 *
 * 这是**纯确定性**问题：输入相同、结论相反，必然至少一条是错的。
 *
 * 判据：
 *   · 把输入数据归一化（去空白/标点、小写）后分组；
 *   · 每组内看预期结论是否一致 —— 按「成功 / 失败」二分，不看具体码值
 *     （103000 与 103001 都算成功侧，103101 与 130030 都算失败侧）；
 *   · 同组内既有成功又有失败 → 判冲突；
 *   · 只比对输入长度 ≥8 的（太短的输入如「qty=1」区分度不足，容易误判）。
 *
 * @param {Array} cases
 * @returns {{total:number, groups:number, violations:Array, overLimit:boolean}}
 */
export function checkSameInputConflictingExpectation(cases) {
  const list = Array.isArray(cases) ? cases : [];
  const empty = { total: 0, groups: 0, violations: [], overLimit: false };
  if (!list.length) return { ...empty, skipped: 'no-cases' };

  // 结论二分：成功侧 / 失败侧
  //
  // 失败侧要认「HTTP 400」「HTTP 状态码为 400」这类写法（2026-12-04）：
  // 原来只认「返回 4xx/5xx」和中文动词，实测 DC-012 写「HTTP 400」被判不出失败，
  // 与同样输入、同样判失败的 DC-039 组成「一成功一失败」的假冲突。
  // 但**不能**裸写 `4xx|5xx`：正确断言普遍带「不返回 5xx」「无 5xx」，
  // 裸匹配会把它们算成失败侧，让每条用例都变成二义（实测把 3 个真冲突变成 0 冲突的假象）。
  const SUCCESS_SIDE = /成功|正常|通过|允许|受理|103000|103001|HTTP\s*2\d{2}\b|状态码\s*(?:为)?\s*2\d{2}\b|返回\s*2\d{2}\b/;
  const FAIL_SIDE = /拒绝|失败|错误|异常|不允许|拦截|非法|超限|超长|越界|不合法|103101|1300\d{2}|110044|105121|HTTP\s*[45]\d{2}\b|状态码\s*(?:为)?\s*[45]\d{2}\b|返回\s*[45]\d{2}\b/;

  const verdictOf = (expected) => {
    const e = String(expected || '');
    // 先剔掉「不得/不返回」这类否定提及，避免「返回 103000，不得返回 103101」被判成两侧都有。
    // 数字要同时覆盖 103000 与 2xx/4xx 两种写法（2026-12-04）：
    // 原来只认 \d{3,8}，「不返回 2xx」剔不掉，成功侧误命中。
    const positive = e.replace(
      /(?:不得|不应|不能|不|未|非|≠|不等于|排除|而不是)[^0-9\n]{0,6}(?:\d{3,8}|\d{1,3}xx\b)/g,
      '',
    );
    const fail = FAIL_SIDE.test(positive);
    const ok = SUCCESS_SIDE.test(positive);
    if (fail && !ok) return 'fail';
    if (ok && !fail) return 'ok';
    if (fail && ok) return null; // 自身就二义，交给断言歧义检查
    return null;
  };

  /**
   * 「输入数据」列的系统占位语义（2026-12-04）
   *
   * 九维用例里非字段驱动的维度统一写「无特定输入（按执行步骤构造条件）」——
   * 这是**说明**不是输入值。以前它被当成真实的相同输入参与分组，
   * 于是 PD-001（断言成功）与 PD-003（断言失败）被判「同一输入相反预期」。
   * 这类语义串不参与同输入判定。
   */
  const NON_INPUT_SEMANTICS = /^无特定输入|按执行步骤构造条件|按前置条件准备测试数据/;

  const norm = (v) => String(v || '').replace(/[\s，,。；;、|"'“”（）()【】\[\]]/g, '').toLowerCase();
  const groups = new Map();
  for (const c of list) {
    const rawInput = String(c.input || '').trim();
    if (!rawInput || NON_INPUT_SEMANTICS.test(rawInput)) continue;
    const key = norm(rawInput);
    // 短输入也要判（2026-12-04）：`rank=5` 只有 6 字符，原来被长度阈值直接跳过，
    // 同一字段同一取值一成功一失败这种典型冲突就漏检了。
    // 但只对「确实是字段赋值」的短串放开（含 = 或 :），避免把「无」「—」这类噪声成组。
    if (key.length < 8 && !/[=:：]/.test(rawInput)) continue;
    if (!groups.has(key)) groups.set(key, []);
    /**
     * 分组键必须同时考虑**前置条件**（2026-12-04）
     *
     * 实测 27ee928e 的 TC-047/TC-048：输入列完全相同（同一 phone/clawUid/sign），
     * 但一条前置是「入访 IP=10.20.30.11（白名单内）」断言解绑成功，
     * 另一条前置是「调用方 IP=10.20.30.40（不在白名单）」断言被拒——
     * 两者本就该给出相反结论，是**合法的**对照用例。
     *
     * 原实现只比输入，把这类用例判成「同一输入相反预期」，属于误杀：
     * 提示词要求「不同前置必须写得不同」，模型照做了反而被判冲突。
     * 现在把前置纳入分组：前置不同 → 不是同一场景，不做冲突判定。
     */
    groups.get(key).push({
      id: String(c.id || '').trim(),
      verdict: verdictOf(c.expected),
      pre: norm(c.precondition || c.pre || ''),
    });
  }

  const violations = [];
  for (const [, items] of groups) {
    if (items.length < 2) continue;
    // 前置条件不同的用例不构成「同一场景相反预期」——它们是按前置区分的对照用例
    const byPre = new Map();
    for (const it of items) {
      const k = it.pre || '(no-pre)';
      if (!byPre.has(k)) byPre.set(k, []);
      byPre.get(k).push(it);
    }
    for (const [, group] of byPre) {
      if (group.length < 2) continue;
      const oks = group.filter((x) => x.verdict === 'ok');
      const fails = group.filter((x) => x.verdict === 'fail');
      if (!oks.length || !fails.length) continue;
      violations.push({
        detail: `同一输入给出相反预期：${oks.map((x) => x.id).join('/')} 判成功，`
          + `${fails.map((x) => x.id).join('/')} 判失败（至少一条是错的）`,
        okIds: oks.map((x) => x.id),
        failIds: fails.map((x) => x.id),
      });
    }
  }
  return {
    total: list.length,
    groups: groups.size,
    violations,
    overLimit: violations.length > 0,
  };
}

/**
 * 交付物不得明文写出凭据材料（2026-12-03）
 *
 * 实测任务 37280014：#22 ——「测试数据基线」表明文给出完整 ClientSecret
 * `AbCd1234EfGh5678IjKl9012`，以及「用作 AES 密钥的前 16 位」。
 * 交付物外发（发给开发、贴到工单、存进知识库）即等于泄露密钥。
 *
 * 这是安全问题，不是格式问题：测试用例只需要说明「用配置中的 ClientSecret」，
 * 不需要把真实值打印出来。
 *
 * 判据（避免误杀）：
 *   · 只认「明确的密钥标签 + 紧跟的值」：ClientSecret/AppSecret/apiKey/secretKey/
 *     password 后面的值长度 ≥12 且混合大小写或含数字；
 *   · 排除占位与示例：含 xxx / *** / <...> / 全是同一字符 / 明显是说明文字；
 *   · 也排除已被打码的（1234****5678）。
 *
 * @param {string} text 交付物全文
 * @returns {{hits:Array, overLimit:boolean}}
 */
/**
 * sign 的格式必须符合需求声明的签名方式（2026-12-03）
 *
 * 需求原文常明确写「sign 为 Md5对字符串（clientId+interfaceVersion+timestamp+traceId）
 * 进行hash处理」—— MD5 的密文**必然是 32 位十六进制**。
 * 实测任务 37280014：sign 长度分布是 31 位×3、32 位×2、33 位×3、64 位×1、7/11/19/25 位各 1，
 * 而唯一 2 条 32 位的是 `abcdefghijklmnopqrstuvwxyz012345`（含 g-z，不是十六进制）。
 * 审核判 fact major「用非按签名串计算的 31~33 位串作 sign，却预期返回 103000，
 * 与原文『Md5 对字符串 hash』规则冲突」。
 *
 * 这是**纯格式确定性**：MD5/SHA 的密文形态是固定的，与业务语义无关。
 *
 * 判据（只在需求确实声明了「Md5/hash」时才启用，避免误杀不签名的场景）：
 *   · sign 值必须是 32 位（MD5）或 40/64 位（SHA1/SHA256）的**十六进制**；
 *   · 值是占位（重复字符、连续字母表、含非十六进制字符）→ 判不可用；
 *   · 需求没提签名方式 → 跳过（skipped）。
 *
 * @param {Array} cases
 * @param {string} original 原始需求
 * @param {Object} [reqContext] 需求上下文（含 signCompositions）
 * @returns {{checked:number, violations:Array, overLimit:boolean, skipped?:string}}
 */
export function checkSignFormat(cases, original, reqContext = null) {
  const list = Array.isArray(cases) ? cases : [];
  const empty = { checked: 0, violations: [], overLimit: false };
  if (!list.length) return { ...empty, skipped: 'no-cases' };
  const src = String(original || '');
  // 需求有没有声明「sign 是 Md5/hash」
  const declaresMd5 = /(?:sign|签名)[^。\n]{0,80}?(?:md5|hash|哈希)/i.test(src)
    || /(?:md5|hash)[^。\n]{0,40}?(?:sign|签名)/i.test(src);
  if (!declaresMd5) return { ...empty, skipped: 'source-does-not-declare-md5' };

  const violations = [];
  let checked = 0;
  let skippedNegative = 0;
  for (const c of list) {
    /**
     * 异常/边界用例故意使用非法 sign 作为被测输入（空值/超长/特殊字符/XSS 等），
     * 不能按「合法 MD5 密文格式」要求它们（2026-12-17）。
     *
     * 实测 7910c01c：DC-031/032/034/035、UD-005 都是错误推测的异常/边界用例，
     * 却被 sign 格式门禁判违规，三轮修复/重试都卡在「sign 格式」。
     */
    const layer = String(c.layer || '').trim();
    const caseBlob = `${c.name || ''} ${c.steps || ''}`;
    const isNegativeSignCase = layer === '异常' || layer === '边界'
      || /(?:错误推测|异常|非法|无效|不合法|空值|缺失|null|超长|特殊字符|全角|emoji|XSS|注入|SQL)/i.test(caseBlob);
    if (isNegativeSignCase) {
      skippedNegative += 1;
      continue;
    }
    const input = String(c.input || '');
    const m = input.match(/\bsign\s*[=:]\s*["']([^"']{1,128})["']/i);
    if (!m) continue;
    const v = m[1];
    if (!v) continue;
    checked += 1;

    // 允许的非空占位说明（如「按规则计算的 sign」）不算违规
    if (/^[按用取填]|计算|规则|密钥/.test(v)) continue;

    const hexLower = v.toLowerCase();
    const isHex = /^[0-9a-f]+$/i.test(v);
    const okLen = v.length === 32 || v.length === 40 || v.length === 64;
    // 明显占位：连续字符序列（abcdef…、012345…）、单一字符重复
    const looksPlaceholder = /^(?:abcdefghijklmnopqrstuvwxyz|0123456789)/i.test(v)
      || new Set(hexLower).size <= 3;

    if (!okLen) {
      violations.push({ id: c.id || '', detail: `${c.id || ''} sign 长度 ${v.length}，但需求声明用 Md5（必为 32 位十六进制）` });
    } else if (!isHex) {
      violations.push({ id: c.id || '', detail: `${c.id || ''} sign 含非十六进制字符（「${v.slice(0, 12)}…」），Md5 结果只可能是 0-9a-f` });
    } else if (looksPlaceholder) {
      violations.push({ id: c.id || '', detail: `${c.id || ''} sign 是占位串（「${v.slice(0, 12)}…」），不是按签名串计算的密文` });
    }
  }
  return { checked, violations, overLimit: violations.length > 0, skippedNegative };
}

export function checkPlaintextCredentials(text) {
  const src = String(text || '');
  const empty = { hits: [], overLimit: false };
  if (!src) return { ...empty, skipped: 'no-text' };

  /**
   * 「password=32 位十六进制」不一定是明文凭据（2026-12-10）
   *
   * 生产 5fc4d268：门禁报 1 条明文凭据，实际是
   * 「password=8c7d6e5f4a3b2c1d0e9f8a7b6c5d4e3f（"123456" 用同一密钥加密的密文）」。
   * 这是用例构造的 AES 密文样例，全文另有大量同样形态的密文；
   * 判它泄漏明文凭据是**误判**，会把「构造密文用例」这种正确做法判成缺陷。
   *
   * 判据收窄为「这个值能不能被当成可直接使用的凭据」：
   *   · 出现的标签是 password/pwd/passwd，且该行明确写着「密文/AES 加密/加密后」→ 不是明文；
   *   · 纯 32 位十六进制且全小写（MD5/AES 输出形态）→ 不是人手写得出的凭据。
   * 仍然判的：ClientSecret/AppSecret/api key 这类**密钥本身**（它们本来就长 32 位十六进制，
   * 无法靠形态区分，只能靠标签），以及带大小写混合的真凭据。
   */
  const CIPHER_LABEL = /(?:password|passwd|pwd)/i;
  const CIPHER_CONTEXT = /密文|AES\s*加密|加密后|加密得到|ciphertext/i;
  // 标签与值之间可能隔着 markdown 标记、粗体、表格分隔符、中文说明（2026-12-03）
  // 实测 37280014 的写法是「**ClientSecret**：AbCd1234…」或表格里「| ClientSecret | AbCd… |」
  // 中文标签（2026-12-10 补）：交付物也常写「访问密钥：AKIA…」「密钥：…」
  const LABEL = /(?:ClientSecret|AppSecret|api[_-]?key|secret[_-]?key|access[_-]?key|accesskeyid|password|passwd|pwd|访问密钥|密钥|口令)[*`\s]*[=:：|]?[*`\s]*\|?\s*([A-Za-z0-9_\-+/=.]{16,64})\b/gi;
  const hits = [];
  for (const m of src.matchAll(LABEL)) {
    const v = m[1];
    // 排除占位与打码
    if (/^[*x]+$/i.test(v)) continue;
    if (/[*]{2,}/.test(v)) continue;                     // 已打码
    if (/^[<{(]/.test(v)) continue;                       // <your-key>
    if (/^[a-z]+$/i.test(v) && new Set(v.toLowerCase()).size <= 2) continue; // aaaaaa
    if (/^(?:your|my|test|example|sample|placeholder|changeme|xxx)/i.test(v)) continue;
    // 必须像真凭据：≥16 位且（有大小写混合 或 有数字+字母混合）
    const hasUpper = /[A-Z]/.test(v);
    const hasLower = /[a-z]/.test(v);
    const hasDigit = /\d/.test(v);
    if (v.length < 16) continue;
    if (!((hasUpper && hasLower) || (hasDigit && (hasUpper || hasLower)))) continue;
    // 密文样例豁免：password 标签 + 同行写明是加密产物
    const label = m[0].split(/[=:：|]/)[0].trim();
    if (CIPHER_LABEL.test(label)) {
      const lineStart = src.lastIndexOf('\n', m.index) + 1;
      const lineEnd = src.indexOf('\n', m.index);
      const line = src.slice(lineStart, lineEnd === -1 ? undefined : lineEnd);
      if (CIPHER_CONTEXT.test(line)) continue;
      // 纯 32 位小写十六进制是 MD5/AES 输出形态，不是人手写的明文口令
      if (/^[0-9a-f]{32}$/.test(v)) continue;
      /**
       * 测试用例里构造的「登录密码」不是泄漏（2026-12-10）
       *
       * 现场：dev 任务 06611629 的用例写 `password=Abc123456`，
       * 用来测「用户名 6 位最小长度登录成功」——用例本身就在测登录功能，
       * 必须给一个密码才能执行。这是**测试数据**，不是真实用户的凭据。
       * 判它泄漏会让一份 100% 可用的交付物因这一项门禁不通过，
       * 实测为此多跑了 2 轮重试。
       *
       * 与真泄漏的区别：
       *   · 真泄漏是 ClientSecret / AppSecret / api key 这类**系统密钥**，
       *     拿到就能冒充系统调用接口；
       *   · 用例里的 password 是**被测功能自己的输入值**，换个用户就失效。
       * 判据：password/pwd 标签 + 该值出现在「输入数据/执行步骤」这类用例语境里
       * （行内同时有「输入」「填写」「账号」「登录」等），且有大小写+数字的常见口令形态
       * → 视为测试数据。真凭据标签（ClientSecret 等）不受此豁免。
       */
      if (/^(?:password|passwd|pwd)$/i.test(label)) {
        const caseContext = /输入|填写|填入|账号|登录|注册|用户名|测试数据|用例|密码框|验证码|密码已改为|长度/i.test(line);
        /**
         * 构造口令的形态：大写开头 + 含小写 + 含数字（Abc123456、Abc12345678901234567）
         *
         * 不限长度：边界用例故意构造 20 位（上限）、21 位（上限+1）、40 位（超长）
         * 的密码来测长度限制，用长度做闸门反而把最该豁免的那批挡在外面。
         */
        const looksLikeTestPassword = /^[A-Z]/.test(v) && hasUpper && hasLower && hasDigit
          && /^[A-Za-z0-9]+$/.test(v);
        if (caseContext && looksLikeTestPassword) continue;
      }
    }
    hits.push({ label, valuePreview: `${v.slice(0, 4)}…${v.slice(-3)}` });
  }
  // 去重（同一密钥在全文出现多次只报一次）
  const seen = new Set();
  const uniq = hits.filter((h) => {
    const k = h.valuePreview;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  return { hits: uniq, overLimit: uniq.length > 0, skipped: null };
}

/**
 * 覆盖分析表里声明的用例号必须真实存在（2026-12-03）
 *
 * 实测任务 37280014：#5/#19 —— 覆盖分析表标注
 * 「FR-020（getUserInfo 限流）由 TC-107/TC-108/TC-109 覆盖」，
 * 但 TC-107/108 实际测的是 `/custody/validate` 的限流，根本没测 getUserInfo。
 * 审核判 coverage major「标称与实际不符」。
 *
 * 这是**半确定性**：能确定的是「编号是否存在」，以及「用例步骤里提到的接口
 * 是否与覆盖表所在行的需求描述吻合」；语义级「是否真覆盖」仍需审核。
 * 这里只做前两件 —— 存在性与接口吻合度，宁可漏判也不错杀。
 *
 * 判据：
 *   · 覆盖分析表形如 `| FR-020 | <描述> | TC-107、TC-108 | 已覆盖 |`；
 *   · 声明的编号在用例清单里不存在 → 判「引用了不存在的用例」；
 *   · 描述里点名了接口路径（/xxx/yyy），而被引用用例的步骤里**都没出现**该路径
 *     → 判「标称覆盖与实际被测接口不符」；
 *   · 状态列写「已覆盖」但用例列是「—」/空 → 判「声称已覆盖却无用例」。
 *
 * @param {string} text 交付物全文
 * @returns {{rows:number, violations:Array, overLimit:boolean, skipped?:string}}
 */
export function checkCoverageTableIntegrity(text, original) {
  const src = String(text || '');
  const originalSrc = String(original || '');
  const empty = { rows: 0, violations: [], overLimit: false };
  if (!src) return { ...empty, skipped: 'no-text' };

  /**
   * 从**需求原文**取某条需求的描述（2026-12-03）
   *
   * 覆盖分析表往往只有 3 列（需求编号 | 用例 | 状态），没有描述列，
   * 无法从表里知道这条需求涉及哪个接口。但原文的需求清单里有：
   *   `| FR-020 | V2 用户信息通知接口扩展与限流 | … getUserInfo … |`
   * 所以拿编号回原文查。查不到就不做接口吻合检查（宁可漏判）。
   */
  const reqDescCache = new Map();
  const descOfRequirement = (reqId) => {
    const id = String(reqId || '').trim().toUpperCase();
    if (!id) return '';
    if (reqDescCache.has(id)) return reqDescCache.get(id);
    let desc = '';
    const esc = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`\\|\\s*${esc}\\s*\\|([^\\n]{0,300})`, 'i');
    const m = originalSrc.match(re);
    if (m) desc = m[1];
    reqDescCache.set(id, desc);
    return desc;
  };

  /**
   * 原文没有需求编号体系时，覆盖表的「需求编号」全是自造的 ——
   * 此时无法用「回原文查描述」的办法核对，直接跳过本项。
   * （自造编号本身由 traceability 检查覆盖，不该在这里重复判。）
   * 2026-12-03：实测 37280014 的原文根本没有 FR-020 这种编号。
   */
  const srcReqIds = new Set(
    [...originalSrc.matchAll(/\b((?:FR|NFR|API|REQ|UC)-\d{1,4})\b/gi)].map((m) => m[1].toUpperCase()),
  );
  const sourceHasIdSystem = srcReqIds.size >= 2;

  // 用例清单里真实存在的编号
  const caseIds = new Set();
  for (const m of src.matchAll(/^\|\s*((?:TC|DC|OD|TM|PF|NW|CP|UD|SD|IT)-[A-Za-z0-9_]+)\s*\|/gm)) {
    caseIds.add(m[1].toUpperCase());
  }
  if (!caseIds.size) return { ...empty, skipped: 'no-cases' };

  // 每个用例的「步骤 + 名称」文本，用于核对它是否提到某接口
  const caseText = new Map();
  for (const line of src.split('\n')) {
    const m = line.match(/^\|\s*((?:TC|DC|OD|TM|PF|NW|CP|UD|SD|IT)-[A-Za-z0-9_]+)\s*\|/);
    if (!m) continue;
    caseText.set(m[1].toUpperCase(), line);
  }

  // 覆盖分析表：找到表头含「需求编号」且含「覆盖用例」的表
  const lines = src.split('\n');
  let inCoverage = false;
  let colReq = -1;
  let colCases = -1;
  let colStatus = -1;
  let rows = 0;
  const violations = [];

  for (const line of lines) {
    if (!/^\s*\|/.test(line)) { inCoverage = false; continue; }
    const cells = line.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
    if (/需求编号/.test(cells[0] || '') && cells.some((c) => /覆盖用例|对应用例/.test(c))) {
      inCoverage = true;
      colReq = 0;
      colCases = cells.findIndex((c) => /覆盖用例|对应用例/.test(c));
      colStatus = cells.findIndex((c) => /覆盖状态|状态/.test(c));
      continue;
    }
    if (!inCoverage) continue;
    if (/^[-:\s|]+$/.test(cells.join(''))) continue;
    if (!cells.some(Boolean)) continue;
    rows += 1;

    const reqId = String(cells[colReq] || '').trim();
    const casesCell = String(cells[colCases] || '').trim();
    const status = colStatus >= 0 ? String(cells[colStatus] || '').trim() : '';

    // ① 状态说已覆盖但没写用例
    if (/已覆盖/.test(status) && (/^[—\-－/／]?$/.test(casesCell) || !casesCell)) {
      violations.push({ detail: `覆盖分析称 ${reqId}「已覆盖」但用例列是空的` });
      continue;
    }
    // ② 引用了不存在的用例号
    const ids = [...casesCell.matchAll(/\b((?:TC|DC|OD|TM|PF|NW|CP|UD|SD|IT)-[A-Za-z0-9_]+)\b/gi)]
      .map((m) => m[1].toUpperCase());
    const missing = ids.filter((id) => !caseIds.has(id));
    if (missing.length) {
      violations.push({ detail: `覆盖分析引用了不存在的用例：${missing.join(',')}（${reqId}）` });
    }
    // ③ 需求描述里点名了接口，被引用用例却都没提
    //
    // 描述来源：表里有独立描述列（colCases > 1）才用表内的；
    // 三列表（需求编号 | 用例 | 状态）没有描述列 —— 此时 cells.slice(1, ...)
    // 取到的是「TC-107 已覆盖」这类文字，长度 >6 会误判成「表内有描述」
    // （初版就栽在这，FR-020 那条一直检不出来）。所以 colCases <= 1 必须回原文查。
    const hasDescColumn = colCases > 1;
    const descInTable = hasDescColumn ? cells.slice(1, colCases).join(' ') : '';
    const desc = descInTable.trim().length > 6 ? descInTable : descOfRequirement(reqId);
    /**
     * 接口路径必须有真实前缀（2026-12-04 修）
     *
     * 原来用 `/\/[A-Za-z][A-Za-z0-9_-]*(?:\/[A-Za-z0-9_{}-]+){1,4}/` 抓路径，
     * 会把**字段并列**误认成接口：
     *   NFR-003「报文中 phone/loginName/password/mobile 均为密文」
     * 抓出 `/loginName/password/mobile`，然后要求用例步骤里出现这个整串——
     * 而 TC-019 步骤写的是「以明文 loginName 调用 POST /custody/smsSend」，
     * 字段确实覆盖了，只是没连成斜杠串，于是被判「覆盖表不可信」。
     * 实测任务 2744d2bc 就卡在这一条上（占未过项之一）。
     *
     * 现在要求首段是真实 API 前缀（api/v1/custody/service/…），
     * 且整体至少两段——与服务端 extractHardIdentifiers 的口径一致。
     */
    const API_PREFIX = /^\/(?:api|v[1-9]|[a-z][a-z0-9_]*_(?:api|svc|service)|custody|rest|service|gateway|openapi|oauth|auth)\//i;
    const epCandidates = sourceHasIdSystem
      ? [...desc.matchAll(/\/[A-Za-z][A-Za-z0-9_-]*(?:\/[A-Za-z0-9_{}.-]+){1,4}/g)].map((m) => m[0])
      : [];
    const epMatch = epCandidates.find((p) => API_PREFIX.test(p)) || null;
    if (epMatch && ids.length) {
      const ep = epMatch;
      // 路径任一末段命中也算覆盖：用例常只写到模块级路径（/custody/unbinding）
      // 而描述里是更细的 /custody/unbinding/v2
      const epTail = ep.split('/').filter(Boolean).pop() || '';
      const hit = ids.some((id) => {
        const t2 = String(caseText.get(id) || '');
        return t2.includes(ep) || (epTail.length >= 3 && t2.includes(epTail));
      });
      if (!hit) {
        violations.push({ detail: `覆盖分析称 ${reqId}（${ep}）由 ${ids.slice(0, 3).join('/')} 覆盖，但这些用例的步骤里都没出现 ${ep}` });
      }
    }
  }

  if (!rows) return { ...empty, skipped: 'no-coverage-table' };
  return { rows, violations, overLimit: violations.length > 0 };
}

export function checkCaseDataConsistency(cases) {
  const list = Array.isArray(cases) ? cases : [];
  const empty = { total: 0, checked: 0, violations: [], overLimit: false };
  if (!list.length) return { ...empty, skipped: 'no-cases' };

  // 从一段文本里抽 `field=VALUE`，VALUE 必须是带数字的标识符型取值
  /**
   * 从一段文本里抽 `field=VALUE`
   *
   * 2026-12-01 扩展：原来要求「VALUE 必须含数字」，
   * 于是「输入 64 个 a、步骤 64 个 s」这类**纯字母的长度构造**全被跳过 ——
   * 而审核判的正是这类（TC-006/TC-009/TC-011）。
   * 现在也收「长度 ≥ 6 的连续串」（纯字母/纯数字/混合），
   * 因为它们同样能被跨处比对出不一致。
   */
  const extractAssignments = (text) => {
    const map = new Map();
    const push = (field, value) => {
      // 剥掉紧邻的动词前缀（2026-12-01）：
      // 步骤里常写「传描述="sss"」「设置 clawUid=CU1」「取 timestamp=xxx」，
      // 不剥就会得到「传描述」这种字段名，与输入列的「描述」对不上，
      // 三处比对直接空转（实测 TC-009 因此漏判）。
      const f = String(field)
        .replace(/^(?:传|传入|传递|设置|置为|取|使用|携带|带上|修改为|改为|填|填写|输入|发送|提交|请求)/, '')
        // 下划线与驼峰归一（2026-12-10）：前置写 claw_uid、输入/步骤写 clawUid，
        // 归一前会被当成两个字段，一个「只在前置出现」、另一个「只在另外两处出现」，
        // 比对直接空转（或在错位后误报）。
        .replace(/[_\-\s]/g, '')
        .toLowerCase();
      if (/^(?:true|false|null|undefined)$/i.test(value)) return;
      /**
       * 变量名 / 占位符不是字面值（2026-12-10）
       *
       * 生产 5fc4d268 的 TC-010/TC-011 被误判：
       *   输入数据「clawUid=20240520…（64 字符）」，步骤「构造 64 个字符的字符串 S64…
       *   Body 传 clawUid=S64」
       * 步骤里的 S64 是**上一步定义好的变量名**，执行者照着做完全能做；
       * 判它「与输入数据的字面值不一致」是误杀。
       *
       * 判据：形如 `字母+数字`（S64、N128、SIGN048、TC01）且长度 < 8 的，视为变量名；
       * 真实标识符（CID139MAIL0001、CT20261204000001）都长得多，不会撞上。
       */
      if (/^[A-Za-z]{1,6}\d{1,3}$/.test(value)) return;
      if (!map.has(f)) map.set(f, new Set());
      map.get(f).add(value);
    };
    const src = String(text || '')
      /**
       * 先剥掉 `Header:` / `Body:` / `Query:` 这类**分组前缀**（2026-12-10）
       *
       * 生产 TC-001 的输入列写作
       *   `Header: clientId=CID139MAIL0001、timestamp=…`
       * 正则先看到 `Header:` 就吃成 `Header=clientId`，真正的 clientId 被吞掉，
       * 于是这条检查对它完全空转（61 条里 24 条 clientId 冲突全靠别处兜住）。
       * 把分组前缀的冒号去掉，后面的 `clientId=` 就能正常匹配。
       */
      .replace(/\b(?:Header|Headers|Body|Query|Path|Cookie|响应体|请求头|请求体|入参|出参)\s*[:：]/gi, ' ');
    // ① 带数字的标识符型取值（ID/码值/时间戳）
    //
    // 值后面不能再跟 `=`/`:`（2026-12-10 修）：`Header: clientId=CID139MAIL0001`
    // 会被解析成 `Header=clientId`，把真正的 clientId 吞掉，
    // 于是这条检查在「Header: / Body: 」这类写法上完全空转（生产 TC-001 正是这种）。
    for (const m of src.matchAll(/([A-Za-z_\u4e00-\u9fa5][\w\u4e00-\u9fa5]{1,24})\s*[=:：]\s*["“']?([A-Za-z0-9_\-]{3,40})["”']?(?![=:：])/g)) {
      if (/\d/.test(m[2])) push(m[1], m[2]);
    }
    // ② 引号包裹的长串（长度构造、密文、长描述），无论含不含数字
    for (const m of src.matchAll(/([A-Za-z_\u4e00-\u9fa5][\w\u4e00-\u9fa5]{1,24})\s*[=:：]\s*["“']([^"”']{6,120})["”']/g)) {
      push(m[1], m[2]);
    }
    return map;
  };

  const violations = [];
  let checked = 0;
  for (const c of list) {
    const pre = extractAssignments(c.precondition);
    const input = extractAssignments(c.input);
    const steps = extractAssignments(c.steps);

    /**
     * 三处两两比对（2026-12-01 扩展）
     *
     * 原来只比「前置 vs 步骤/输入」，且 `if (!pre.size) continue` 直接跳过 ——
     * 而实测大量用例的前置条件都是「系统已部署」这类通用模板，
     * 于是这条检查对它们完全空转。
     * 审核判的真实缺陷：「TC-006 输入 64 位串、步骤改成 64 个 'a'」
     * 「TC-009 输入 128 个『邮』、步骤 128 个 's'」全都漏掉了。
     *
     * 现在：前置/输入/步骤 三处两两比对，任意一处有值、另两处给了不同值就判。
     */
    const sources = [
      { name: '前置条件', map: pre },
      { name: '输入数据', map: input },
      { name: '执行步骤', map: steps },
    ].filter((x) => x.map.size > 0);
    if (sources.length < 2) continue;
    checked += 1;

    const conflicts = [];
    const fields = new Set();
    for (const src of sources) for (const f of src.map.keys()) fields.add(f);

    /**
     * 逐请求唯一字段不参与「三处一致」判定（2026-12-10）
     *
     * 生产 5fc4d268 的这条检查报了 112 条，其中 37 条只差 traceId、15 条只差 timestamp：
     *   「traceid（前置 TR20261204103000171 vs 步骤 TR20261204103000211）」
     * 而 traceId 的定义就是「请求唯一跟踪标识」——**每条请求本来就该不同**，
     * 用例里第 1/2/3 次请求用不同 traceId 是**正确做法**（防重放）。
     * 把它判成「三处数据不一致」是误杀，而且这类行改不掉：
     * 无论模型怎么改，多条请求必然有多个 traceId。
     *
     * sign 同理：签名是「按本次请求的 clientId+timestamp+traceId+…」算出来的，
     * traceId 一变 sign 必然变。只有「同一个 timestamp 却给出两个不同 sign」才可疑，
     * 那种情况由 formatSelf / signFormat 检查负责，不在这里判。
     *
     * 判据：这些字段名一律跳过；其余字段（clientId/clawUid/skillName/creditToken…）
     * 的跨处不一致仍然是真缺陷（生产 TC-001 前置 CID139MAIL0001 vs 步骤 C139APP001 就是）。
     */
    const PER_REQUEST_FIELD = /^(?:traceid|requestid|reqid|nonce|sign|signature|timestamp|ts|servertime|service_time)$/i;

    /**
     * 边界用例的「输入 vs 前置」本来就该不同（2026-12-10）
     *
     * 现场：生产任务 0b17c7fc 的 DC-002/003/006 被判「三处数据不一致」：
     *   前置 phone=13800138000（合法基准账号）
     *   输入 phone="1380013800"（10 位，故意越界）
     * 可这**正是边界用例的定义**：用合法账号做前置，把被测字段换成越界值。
     * 判它不一致等于要求「边界用例不许用不同的边界值」，与九维/黑盒方法论直接冲突。
     *
     * 注意区分（同一批数据里的真缺陷）：
     *   DC-008 输入 phone="13800138000"（合法），步骤却写 phone="AAAAAAAAAAA" ——
     *   输入列没说越界，步骤却换成占位串，这才是真矛盾（已经由 placeholderInput 抓）。
     *
     * 判据：层级=边界，或用例名含边界/超长/过短/合法长度等词 → 只比「输入 vs 步骤」
     * （这两处必须一致），不与前置条件比。
     */
    const isBoundaryCase = /^(?:边界)$/.test(String(c.layer || '').trim())
      || /边界|超长|过短|过长|超限|越界|minLength|maxLength|合法长度/.test(String(c.name || ''));

    for (const field of fields) {
      if (PER_REQUEST_FIELD.test(field)) continue;
      const holders = sources.filter((src) => src.map.has(field));
      if (holders.length < 2) continue;
      /**
       * 边界用例：前置条件不参与比对
       *
       * 前置是「合法基准账号」，输入是「越界的被测值」，两者不同是设计意图。
       * 但输入与步骤必须一致 —— 同一份数据换个位置就不能变。
       */
      const compared = isBoundaryCase
        ? holders.filter((h) => h.name !== '前置条件')
        : holders;
      if (compared.length < 2) continue;
      // 只要任意两处存在「完全不相交」的取值集合，就说明数据对不上
      const sets = compared.map((h) => ({ name: h.name, vals: [...h.map.get(field)] }));
      let disjointPair = null;
      for (let i = 0; i < sets.length && !disjointPair; i += 1) {
        for (let j = i + 1; j < sets.length; j += 1) {
          const a = new Set(sets[i].vals);
          const b = new Set(sets[j].vals);
          const overlap = [...a].some((v) => b.has(v));
          if (!overlap) { disjointPair = [sets[i], sets[j]]; break; }
        }
      }
      if (disjointPair) {
        conflicts.push(
          `${field}（${disjointPair[0].name} ${disjointPair[0].vals.slice(0, 2).join('/')}`
          + ` vs ${disjointPair[1].name} ${disjointPair[1].vals.slice(0, 2).join('/')}）`,
        );
      }
    }
    if (conflicts.length) {
      violations.push({
        id: c.id || '',
        conflicts,
        detail: `${c.id || ''} 三处声明数据不一致：${conflicts.slice(0, 2).join('；')}`,
      });
    }
  }
  return {
    total: list.length,
    checked,
    violations,
    overLimit: violations.length > Number(0),
  };
}

/**
 * 用例断言的响应字段必须出自需求的接口契约（2026-12-01）
 *
 * 实测审核判：「TC-059/TC-060 断言 /custody/validate 返回 data.authType、
 * platformType、uuid，而需求该接口响应仅 mobile/uid/skillId/bindStatus/bindTime」
 * —— 这是编造接口契约，执行时该字段根本不存在，断言必然失败。
 *
 * 判据要防误伤：
 *   ① 只判 `data.xxx` / `响应体.xxx` 这种**明确的响应字段**写法；
 *   ② 用例必须能定位到接口；
 *   ③ 该接口在需求里**抽取到了出参清单**（抽不到就不判，属信息不足）；
 *   ④ 字段名不在该接口清单里，且不属于常见通用字段（code/message/desc 等）。
 *
 * @param {Array} cases
 * @param {Object} ctx { endpointResponseFields }
 * @returns {{total:number, checked:number, violations:Array, overLimit:boolean, skipped?:string}}
 */
export function checkResponseFieldContract(cases, ctx = {}) {
  const fieldMap = ctx.endpointResponseFields && typeof ctx.endpointResponseFields === 'object'
    ? ctx.endpointResponseFields
    : {};
  const paths = Object.keys(fieldMap).filter((p) => Array.isArray(fieldMap[p]) && fieldMap[p].length);
  const empty = { total: 0, checked: 0, violations: [], overLimit: false };
  if (!paths.length) return { ...empty, skipped: 'no-response-fields' };
  if (!Array.isArray(cases) || !cases.length) return { ...empty, skipped: 'no-cases' };

  // 通用响应字段：任何接口都可能返回，不参与判定
  const GENERIC = new Set([
    'code', 'message', 'msg', 'desc', 'resultcode', 'resultdesc', 'data', 'success',
    'status', 'error', 'errmsg', 'errmsg'.toLowerCase(), 'timestamp', 'requestid', 'traceid',
  ]);

  // 原始需求里明确标注「未定义」的字段 → 豁免（2026-12-01）
  //
  // 用户明确要求：「原始需求里本来就缺失的字段与码值那就豁免，
  // 但得在审核结论里说清楚」。托管系统需求本身写着
  // 「accessCode TTL 原文未定义」「错误次数锁定阈值文档未定义」，
  // 交付物在这些点上只能假设或用中性表述，不算编造契约。
  const missingSet = new Set(
    (Array.isArray(ctx.missingInSource) ? ctx.missingInSource : []).map((x) => String(x).toLowerCase()),
  );

  const violations = [];
  let checked = 0;
  for (const c of cases) {
    const expected = String(c.expected || '');
    const asserted = [...expected.matchAll(/\b(?:data|响应体|response|result)\.([A-Za-z_][A-Za-z0-9_]{1,30})/g)]
      .map((m) => m[1]);
    if (!asserted.length) continue;

    const steps = String(c.steps || '');
    const own = c.endpoint && c.endpoint.path ? String(c.endpoint.path) : '';
    const calledPath = own && fieldMap[own] ? own : paths.find((p) => steps.includes(p));
    if (!calledPath) continue;

    const allowed = fieldMap[calledPath];
    checked += 1;
    const bad = asserted.filter((f) => {
      if (allowed.includes(f)) return false;
      if (GENERIC.has(f.toLowerCase())) return false;
      if (missingSet.has(f.toLowerCase())) return false;   // 原文未定义 → 豁免
      return true;
    });
    if (bad.length) {
      violations.push({
        id: c.id || '',
        path: calledPath,
        asserted: [...new Set(bad)],
        allowed: allowed.slice(0, 8),
        detail: `${c.id || ''} 断言 ${calledPath} 返回 ${[...new Set(bad)].join('/')}，需求该接口只定义 ${allowed.slice(0, 6).join('/')}`,
      });
    }
  }
  return { total: cases.length, checked, violations, overLimit: violations.length > 0 };
}

/**
 * 用例自定的格式基线必须被它自己的数据遵守（2026-12-01）
 *
 * 实测任务 db8bf86b 审核判：
 *   「TC-037~TC-041 写『17 位当前毫秒时间戳（如 1740460800000）』实为 13 位，
 *     另有『当前秒级时间戳』，与自定的 17 位 yyyyMMddHHmmssSSS 基线矛盾」
 *   「TC-053 getUserInfo 入参 expireTime=1800000000000（13 位毫秒），
 *     与需求『年月日粒度如 20261231』及落库断言矛盾」
 * 这类是**自相矛盾**：用例自己声明了格式，自己给的样例却不符。
 *
 * 判据（只认明确的格式声明，不猜）：
 *   ① 文本里声明「N 位」且样例值位数 ≠ N；
 *   ② 声明 yyyyMMddHHmmssSSS（17 位）但样例是 13 位毫秒时间戳；
 *   ③ 声明 MD5（32 位）但样例长度不是 32。
 *
 * @param {Array} cases
 * @returns {{total:number, checked:number, violations:Array, overLimit:boolean}}
 */
export function checkDeclaredFormatSelfConsistency(cases) {
  const list = Array.isArray(cases) ? cases : [];
  const empty = { total: 0, checked: 0, violations: [], overLimit: false };
  if (!list.length) return { ...empty, skipped: 'no-cases' };

  const violations = [];
  let checked = 0;
  for (const c of list) {
    const blob = `${c.input || ''} ${c.steps || ''} ${c.expected || ''}`;
    const issues = [];

    // ① 声明「N 位」+ 紧邻的样例值，位数必须一致
    //
    // 必须紧邻。第一版允许中间隔 24 个字，误报一片：
    //   「签名取 ClientSecret 前 16 位」+「手机号 13800138000」→ 判 16 vs 11
    //   「返回码 103000」+ 前面某句的「10 位」→ 判 10 vs 6
    // 现在只认 `N 位时间戳=xxxx` / `N 位的 xxxx` / `xxxx（N 位）` 三种紧邻形态。
    //
    // 样例值必须整取（2026-12-10）：口令/密钥的样例是字母数字混合的
    // `"Abc12345678901234567"(20 位)`，只截数字段会得到 17 位，
    // 把一条完全正确的边界用例判成「声明 20 位实为 17 位」。
    // 带字母的值必须**在引号里**才按样例算——否则 `SHA256（64 位）`
    // 这种算法名会被当成 6 位样例。
    const QUOTED_SAMPLE = '["“\']([A-Za-z0-9_\\-+/=.]{4,64})["”\']';
    const BARE_SAMPLE = '(\\d{6,40})\\b';
    const nearForms = [
      {
        re: new RegExp(`(\\d{1,2})\\s*位(?:的)?(?:纯数字)?(?:时间戳|字符串|编码|数字)?\\s*[=＝:：]\\s*(?:${QUOTED_SAMPLE}|${BARE_SAMPLE})`, 'g'),
        // 组：1=声明位数，2=引号内样例，3=裸数字样例
        pick: (m) => ({ declared: m[1], sample: m[2] || m[3] }),
      },
      {
        re: new RegExp(`(?:${QUOTED_SAMPLE}|${BARE_SAMPLE})\\s*[（(]\\s*(\\d{1,2})\\s*位\\s*[)）]`, 'g'),
        // 组：1=引号内样例，2=裸数字样例，3=声明位数
        pick: (m) => ({ declared: m[3], sample: m[1] || m[2] }),
      },
    ];
    for (const { re, pick } of nearForms) {
      for (const m of blob.matchAll(re)) {
        const { declared: a, sample: b } = pick(m);
        const declared = Number(a);
        const sample = b;
        if (!Number.isFinite(declared) || !sample) continue;
        if (declared !== String(sample).length) {
          issues.push(`声明 ${declared} 位，样例「${sample}」实为 ${String(sample).length} 位`);
        }
        break;
      }
      if (issues.length) break;
    }

    // ② 声明 N 位时间戳却给 13 位毫秒时间戳
    //
    // 实测：「17 位当前毫秒时间戳（如 1740460800000）」——13 位毫秒是**位数不对**，
    // 不只是 yyyyMMddHHmmssSSS 场景。判据：声明 N（N≥14）位时间戳，
    // 同时出现 13 位毫秒数，且没有给出符合 N 位的样例。
    const declaredTsBits = [...blob.matchAll(/(\d{2})\s*位(?:的)?(?:当前)?(?:毫秒)?时间戳/g)].map((m) => Number(m[1]));
    if (declaredTsBits.some((n) => n >= 14)) {
      const need = Math.max(...declaredTsBits.filter((n) => n >= 14));
      const samples = [...blob.matchAll(/\b(\d{10,20})\b/g)].map((m) => m[1]);
      const millis13 = samples.filter((v) => v.length === 13);
      const okSample = samples.some((v) => v.length === need);
      if (millis13.length && !okSample) {
        issues.push(`声明 ${need} 位时间戳，样例却用 13 位毫秒 ${millis13[0]}`);
      }
    }

    // ③ sign=xxx 宣称 MD5（32 位）但值不是 32 位
    //
    // 只认 `sign=值` 这种明确赋值。第一版扫全篇 8~64 位十六进制，
    // 把 17 位时间戳也当成签名样例比对，误报 4~8 条。
    for (const m of blob.matchAll(/\bsign\s*[=＝:：]\s*["“']?([A-Za-z0-9]{6,64})["”']?/g)) {
      const v = m[1];
      if (!/MD5|32\s*位/i.test(blob)) break;
      if (!/^[0-9a-fA-F]+$/.test(v)) continue;      // 非十六进制不按 MD5 判
      if (v.length !== 32) {
        issues.push(`sign 声明 MD5（32 位），样例「${v}」实为 ${v.length} 位`);
        break;
      }
    }

    if (issues.length) {
      checked += 1;
      violations.push({
        id: c.id || '',
        detail: `${c.id || ''} 格式声明与数据不符：${issues[0]}`,
      });
    }
  }
  return { total: list.length, checked, violations, overLimit: violations.length > 0 };
}

/**
 * 同一接口的成功码在整份交付物里必须一致（2026-12-01）
 *
 * 实测任务 db8bf86b 审核判：
 *   「preAuth 同一成功场景两套预期：TC-001 组期望 103001，
 *     TC-088/DC-006 期望 103000，集内自相矛盾」
 *   「失效 creditToken 拒绝码不一致：TC-031 写 110044，TC-023/091 写 103001」
 * 单条用例看都合理，整份看就矛盾；执行时同一场景两套期望，
 * 只有一套能过，另一套必然误报缺陷。
 *
 * 判据：按「接口 + 层级（正常/异常）」归组，收集各条**明确断言**的码值，
 * 同一组内出现 ≥2 个不同码即判不一致。只认 `resultcode=N` 形态，
 * 且忽略「或 / 不等于 / 非」这类否定或多选写法（它们本来就不唯一）。
 *
 * @param {Array} cases
 * @returns {{total:number, groups:number, violations:Array, overLimit:boolean}}
 */
export function checkCodeConsistencyPerEndpoint(cases, ctx = {}) {
  const list = Array.isArray(cases) ? cases : [];
  const empty = { total: 0, groups: 0, violations: [], overLimit: false };
  if (!list.length) return { ...empty, skipped: 'no-cases' };

  const groups = new Map(); // key -> Map(code -> [caseIds])
  for (const c of list) {
    const expected = String(c.expected || '');
    // 否定/多选写法不参与一致性判定
    if (/或|不等于|≠|非成功码|任选/.test(expected)) continue;
    // JSON 形态 `"resultCode": "103000"` 键名后的引号在冒号之前（2026-12-10）
    const codes = [...expected.matchAll(/result_?code["”']?\s*[=:：]\s*["“']?(\d{4,8})["”']?/gi)].map((m) => m[1]);
    if (!codes.length) continue;

    const steps = String(c.steps || '');
    const own = c.endpoint && c.endpoint.path ? String(c.endpoint.path) : '';
    const path = own || steps.match(/(\/(?:custody|api|v[1-9])\/[\w\-./]+)/)?.[1] || '';
    if (!path) continue;

    // 只判「正常」层（2026-12-01）
    //
    // 异常层出现多个码是**正常现象**：不同失败原因本来就对应不同错误码
    // （空值 130030、签名错 103101、限流 105121…）。
    // 第一版按层归组，异常层被判出「7 套成功码」，全是误报。
    // 同一个接口在**正常路径**上只能有一个成功码 —— 这才是真矛盾。
    const layer = String(c.layer || '').trim() || '正常';
    if (layer !== '正常') continue;

    /**
     * 原文码表里定义为失败的码不算「成功码套数」（2026-12-10）
     *
     * 生产 5fc4d268 的 preAuth 被报「3 套成功码：103001/103000/103101」，
     * 但原文码表写得很清楚：103001=返回授权页、103000=成功、103101=错误的请求签名。
     * 前两个是**不同分支**（未绑定 / 已绑定）的成功返回，同一接口出现它们是正常的；
     * 103101 是错误码，出现在「正常」层本身就该判（已由 miscodedSuccess 负责，
     * 且确定性修复会把「成功码 … 103101」改成 103000）。
     *
     * 把它们混在一起数「几套成功码」，会得出「3 套」这种看不出问题的结论，
     * 也没法据此修——模型不知道该把哪个改成哪个。这里只数**真正的成功码**。
     */
    const codeTable = ctx.codeTable && typeof ctx.codeTable === 'object' ? ctx.codeTable : {};
    const successLike = codes.filter((code) => {
      const desc = codeTable[code];
      // 码表里明确是失败描述 → 不是成功码，不计入
      return !(desc && CODE_DESC_FAILS.test(String(desc)));
    });
    if (!successLike.length) continue;

    /**
     * 一条用例内显式写出分支条件的，不算「多套码」（2026-12-10）
     *
     * 生产 TC-001 的预期是
     *   「当 uid_binding 中不存在该 claw_uid 的绑定记录时 resultCode="103001"…
     *     当 uid_binding 中存在有效绑定记录时 resultCode="103000"…」
     * 这是**正确的分支写法**：执行者知道要按哪个条件取哪个结论，
     * 判它「两套成功码」是误杀。
     *
     * 判据：预期文本里出现两个及以上「当/若/如果…时」条件从句 → 视为分分支声明，
     * 这条不计入一致性统计（真正该判的是 TC-007 vs TC-012 那种：
     * 前置条件完全相同、却给出不同码）。
     */
    const branchClauses = (String(expected).match(/(?:当|若|如果)[^。；;]{2,60}时/g) || []).length;
    if (branchClauses >= 2) continue;

    const key = `${path}|${layer}`;
    if (!groups.has(key)) groups.set(key, new Map());
    const bucket = groups.get(key);
    for (const code of successLike) {
      if (!bucket.has(code)) bucket.set(code, []);
      if (bucket.get(code).length < 3) bucket.get(code).push(c.id || '');
    }
  }

  const violations = [];
  for (const [key, bucket] of groups) {
    if (bucket.size < 2) continue;
    const [path, layer] = key.split('|');
    const detail = [...bucket.entries()].map(([code, ids]) => `${code}(${ids.join('/')})`).join(' vs ');
    // caseIds（2026-12-10）：让这条违规能挂到具体用例行上，
    // 否则它只体现在文档级 codeConsistencyPass=false，外科式修复无从下手。
    const caseIds = [...new Set([...bucket.values()].flat())].filter(Boolean);
    violations.push({
      path,
      layer,
      codes: [...bucket.keys()],
      caseIds,
      detail: `${path} 在「${layer}」层出现 ${bucket.size} 套成功码：${detail}`,
    });
  }
  return {
    total: list.length,
    groups: groups.size,
    violations,
    overLimit: violations.length > 0,
  };
}

/**
 * 边界用例的「档位」必须真对应不同输入（2026-12-01）
 *
 * 实测任务 7c520ec3 审核判：
 *   「DC-041 clawUid maxLength(64) 与 maxLength+1(65) 两条输入字符串完全相同，
 *     长度边界未真正构造」
 *   「DC-009/DC-017/DC-052 边界『超限』输入与合法输入完全相同
 *     （如 skillName 均取 64 字符串），同一输入给出相反预期」
 * 这类用例名字写着「边界」，实际只测了一个点，等于漏测。
 *
 * 判据：同一字段的边界用例里，名称标了不同档位（min/max/min±1/max±1/N 字符）
 * 的，输入值必须不同；若两个不同档位给出**逐字相同**的输入 → 判缺陷。
 *
 * @param {Array} cases
 * @returns {{total:number, groups:number, violations:Array, overLimit:boolean}}
 */
export function checkBoundaryInputsDistinct(cases) {
  const list = Array.isArray(cases) ? cases : [];
  const empty = { total: 0, groups: 0, violations: [], overLimit: false };
  if (!list.length) return { ...empty, skipped: 'no-cases' };

  // 从用例名里提取「字段 + 档位」
  // 交替分支必须「长的在前」（2026-12-01）
  //
  // 原来把 maxLength 排在 maxLength\+1 前面，正则取第一个能匹配的，
  // 于是「maxLength+1」被截成「maxLength」，两条不同档位被归成同一档，
  // 判重直接空转（实测 groups=0）。
  const TIER = '(maxLength\\+1|maxLength-1|maxLength|minLength\\+1|minLength-1|minLength|max\\+1|max-1|max|min\\+1|min-1|min|超长|过短|过长|超限|空值)';
  const byField = new Map(); // field -> Map(tier -> [{id, input}])

  for (const c of list) {
    const name = String(c.name || '');
    if (!new RegExp(`边界|${TIER}`).test(name)) continue;
    const m = name.match(new RegExp(`(?:边界值?-)?([A-Za-z_\\u4e00-\\u9fa5][\\w\\u4e00-\\u9fa5]{1,24})[-－]${TIER}`))
      || name.match(new RegExp(`([A-Za-z_\\u4e00-\\u9fa5][\\w\\u4e00-\\u9fa5]{1,24})[（(]${TIER}`));
    if (!m) continue;
    const field = m[1].replace(/^(?:边界值|边界)/, '').toLowerCase();
    const tier = m[2];
    if (!field || field.length < 2) continue;
    const input = String(c.input || '').trim();
    if (!input) continue;
    if (!byField.has(field)) byField.set(field, new Map());
    const tiers = byField.get(field);
    if (!tiers.has(tier)) tiers.set(tier, []);
    tiers.get(tier).push({ id: c.id || '', input });
  }

  const violations = [];
  let groups = 0;
  for (const [field, tiers] of byField) {
    if (tiers.size < 2) continue;
    groups += 1;
    /**
     * 不同档位之间，输入值不得逐字相同
     *
     * 但「minLength-1」与「空值」本来就会给出同一个空串 ——
     * 空串既是「长度 0」也是「空值」，语义重叠是合理的，不能算缺陷。
     * 同理 min-1 与 min 在 min=0 时也相同。
     * 只判「两个**非空**档位给出同一个非空值」这种实打实的漏测。
     */
    const EMPTY_LIKE = /^\s*(?:[A-Za-z_\u4e00-\u9fa5][\w\u4e00-\u9fa5.]*\s*=\s*)?["“']{2}["”']?\s*$/;
    const isEffectivelyEmpty = (v) => EMPTY_LIKE.test(String(v)) || /=\s*(?:null|undefined)\s*$/i.test(String(v))
      || /""|''/.test(String(v));

    const entries = [...tiers.entries()];
    const dupes = [];
    for (let i = 0; i < entries.length; i += 1) {
      for (let j = i + 1; j < entries.length; j += 1) {
        const [tierA, listA] = entries[i];
        const [tierB, listB] = entries[j];
        const same = listA.some((a) => listB.some((b) =>
          a.input === b.input && !isEffectivelyEmpty(a.input)));
        if (same) {
          const sample = listA[0];
          dupes.push(`${tierA} 与 ${tierB} 输入相同（${sample.input.slice(0, 30)}）`);
        }
      }
    }
    if (dupes.length) {
      violations.push({
        field,
        detail: `${field} 的边界档位没有真正区分：${dupes.slice(0, 2).join('；')}`,
      });
    }
  }
  return { total: list.length, groups, violations, overLimit: violations.length > 0 };
}

/**
 * 用例调用的接口路径必须在原始需求里出现过（2026-12-03）
 *
 * 实测任务 93a03475：98 条 DC 用例（占 36%）统一调用 `/api/activity/enum`，
 * 而这个路径在需求里出现 **0 次** —— 是模型传给 9dem 的 inputSpec 里编的。
 * 三个审核员一致指出「虚构的 /api/activity/enum 接口」，
 * 而门禁的 endpointCodePass 只校验「断言的码值是否属于该接口」，
 * 从不校验「这个接口本身是否存在」。
 *
 * 判据：
 *   · 从用例的步骤/输入里抽 `调用 GET /xxx`、`POST /xxx` 以及裸 API 路径；
 *   · 只取形如 `/seg/seg` 的 API 风格路径（至少两段）；
 *   · 排除静态资源/云文档/本地文件/跳转链接前缀；
 *   · 原文里以任何形式出现即算有依据（含只比对尾两段，容忍 basePath 差异）。
 *
 * @param {Array} cases
 * @param {string} original 原始需求
 * @param {Object} [opts]
 * @returns {{endpoints:string[], invented:string[], usages:Array, affectedCases?:number, overLimit:boolean, skipped?:string}}
 */
export function checkInventedEndpoints(cases, original, opts = {}) {
  const list = Array.isArray(cases) ? cases : [];
  const empty = { endpoints: [], invented: [], usages: [], overLimit: false };
  if (!list.length) return { ...empty, skipped: 'no-cases' };
  const src = String(original || '');
  if (src.length < 200) return { ...empty, skipped: 'no-source' };
  const maxAbsolute = Number(opts.maxAbsolute ?? 3);

  // 明显的非接口路径前缀（云文档、本地文件、静态资源、跳转）
  const NON_API = /^\/(?:docx|sheet|s|goto|cookie|Users|home|var|tmp|opt|mnt|private|Volumes|root|etc|usr|data|srv|assets|static|images?|img|css|js|fonts?)\b/i;

  const usage = new Map();
  for (const c of list) {
    const blob = `${c.steps || ''} ${c.input || ''}`;
    const found = new Set();
    for (const m of blob.matchAll(/\b(?:GET|POST|PUT|DELETE|PATCH|OPTIONS|HEAD)\s+(\/[A-Za-z0-9_\-./{}:]{4,80})/g)) found.add(m[1]);
    for (const m of blob.matchAll(/(?:^|[\s"'`（(])(\/[A-Za-z][A-Za-z0-9_\-]*(?:\/[A-Za-z0-9_{}\-:]+){1,6})/g)) found.add(m[1]);
    for (const p of found) {
      const clean = p.replace(/[.,;:)]+$/, '');
      if (!/^\/[A-Za-z]/.test(clean)) continue;
      if ((clean.match(/\//g) || []).length < 2) continue;   // 至少 /seg/seg
      if (NON_API.test(clean)) continue;
      if (!usage.has(clean)) usage.set(clean, new Set());
      usage.get(clean).add(String(c.id || '').trim());
    }
  }
  if (!usage.size) return { ...empty, skipped: 'no-endpoint-refs' };

  const srcLower = src.toLowerCase();
  const endpoints = [...usage.keys()];
  const invented = [];
  for (const ep of endpoints) {
    const low = ep.toLowerCase();
    if (srcLower.includes(low)) continue;
    // 容忍 basePath 差异：只比对最后两段
    const segs = low.split('/').filter(Boolean);
    const tail = segs.slice(-2).join('/');
    if (tail && srcLower.includes(tail)) continue;
    invented.push(ep);
  }

  const usages = invented.map((ep) => ({
    endpoint: ep,
    cases: usage.get(ep).size,
    sample: [...(usage.get(ep) || [])].slice(0, 4),
  })).sort((a, b) => b.cases - a.cases);

  const affected = new Set();
  for (const u of usages) for (const id of (usage.get(u.endpoint) || [])) affected.add(id);

  // 超限：任一虚构接口被 ≥maxAbsolute 条用例使用，或虚构接口总数 ≥maxAbsolute
  const overLimit = usages.some((u) => u.cases >= maxAbsolute) || invented.length >= maxAbsolute;

  return {
    endpoints: endpoints.slice(0, 20),
    invented: invented.slice(0, 10),
    usages: usages.slice(0, 5),
    affectedCases: affected.size,
    overLimit,
  };
}

/**
 * 测接口的用例不能用 UI 断言，反之亦然（2026-12-03）
 *
 * 实测任务 37280014：#13/#4 —— 24 条正交用例调用的是 `POST /custody/preAuth`
 * （HTTP 接口），预期却统一写「页面加载返回 200 且关键元素可见」。
 * 接口返回的是 JSON，没有「页面」「元素可见」这回事；执行者按接口调用永远判不了。
 * 审核判 assertion major「接口错配且不可判定，24 条预期文本完全相同」。
 *
 * 判据（双向都查）：
 *   · 步骤里出现 HTTP 方法 + 路径（GET/POST/… /xxx）→ 接口类用例；
 *     若预期只有 UI 语义（页面/渲染/元素可见/点击/跳转/弹窗）且**没有**任何
 *     接口语义（状态码/返回码/字段/JSON/data./resultcode）→ 错配。
 *   · 反之：步骤是纯 UI 操作（点击/输入/滑动）而预期全是接口语义 → 也可能错配，
 *     但这类可能是「点击后接口返回 400」的合法写法，所以只在**同时**出现
 *     「UI 步骤 + 预期里字段名带 data. 前缀」时才判，避免误杀。
 *
 * @param {Array} cases
 * @returns {{total:number, checked:number, violations:Array, overLimit:boolean}}
 */
export function checkAssertionKindMismatch(cases) {
  const list = Array.isArray(cases) ? cases : [];
  const empty = { total: 0, checked: 0, violations: [], overLimit: false };
  if (!list.length) return { ...empty, skipped: 'no-cases' };

  const HTTP_CALL = /\b(?:GET|POST|PUT|DELETE|PATCH)\s+\/[A-Za-z0-9_\-./{}:]+/;
  /**
   * 没有显式「方法+路径」时，怎么判断这是接口用例（2026-12-03 补）
   *
   * 实测 37280014 的 DC-047/048：步骤写「构造输入：interfaceVersion=1.0,
   * platformType=139, …」，没有 GET/POST 字样，但输入列全是**接口参数名**。
   * 判据：输入/步骤里出现 ≥2 个典型接口参数字段名（clientId/sign/timestamp/
   * interfaceVersion/traceId/accessToken/creditToken 等），即视为接口用例。
   */
  // 覆盖常见请求参数名（含各业务域的叫法），用于在「没有方法+路径」时也认出接口用例。
  // 实测 DC-047 的输入是 interfaceVersion/platformType/authType/refer —— 只有
  // interfaceVersion 在初版列表里，命中数 1 < 2，导致 24 条错配全漏。
  const API_PARAM_FIELDS = /\b(?:clientId|sign|timestamp|interfaceVersion|traceId|accessToken|creditToken|authToken|accessCode|clawUid|skillId|skillName|skillKey|devId|uuid|appId|appid|biz_uid|platformType|authType|loginType|refer|origin|loginName|smsCode|verifyCode|expireTime|tokenConsumed|drawTimes|rank|taskId|userId|mobile|phone|channelId|deviceId|version|nonce)\b/gi;
  /**
   * 强 UI 词：出现即说明这条断言是**看界面**，与接口调用无关（2026-12-03 二修）
   *
   * 初版要求「有 UI 词 且 完全没有接口语义」才判错配 —— 实测 DC-047 的预期是
   * 「interfaceVersion=1.0 组合下**页面加载**返回 200 且**关键元素可见**，接口无 5xx」
   * 同时含 UI 词和 `5xx`，因此被判成「有接口语义」放过。
   * 但「页面加载」+「元素可见」这两个词本身就否证了「这是接口断言」：
   * 接口返回 JSON，没有页面也没有元素。混写只会让执行者不知道去看接口还是看界面。
   */
  const STRONG_UI = /页面(?:加载|渲染|展示|跳转)|元素可见|关键元素|按钮可见可点击|控制台无\s*JS|无\s*JS\s*报错/;
  const UI_ONLY_EXPECT = STRONG_UI;

  /**
   * 预期里已有硬接口判据时，UI 描述是「附加校验」不是「错配」（2026-12-10）
   *
   * 现场：生产任务 0b17c7fc 的 DC-007 被判「测的是接口，预期却只写 UI 语义」，实际预期是
   *   「三次调用均 resultcode=200；aiBeanCount 依次为 1200、0、0，均为整数型；
   *     页面展示与接口值一致」
   * —— 主体是接口断言（码值 + 字段值 + 类型），末尾那句「页面展示与接口值一致」
   * 是**追加**的一致性校验，不是「只会看页面」。判错配是误杀。
   *
   * 同理 DC-034（XSS）：断言「resultcode≠200 或被转义；页面不弹窗；页面渲染为纯文本」
   * —— 对存到页面上的输入，断言「页面不弹窗」正是安全用例该做的，不是错配。
   *
   * 判据要**严**：只有「业务码 / 响应字段赋值 / 具体数值」这类实质接口判据才算，
   * 单纯的 `200` 不算 ——「页面加载返回 200 且元素可见」是历史上 25 条实测错配的
   * 典型写法，它写着接口状态码，但整句在讲界面，必须继续判错配。
   */
  const hasConcreteApiEvidence = (text) => {
    const t = String(text || '');
    // 业务码/错误码（4~8 位数字，排除 2xx/3xx/4xx/5xx 这三位的 HTTP 状态码）
    if (/\b\d{4,8}\b/.test(t) && /result_?code|业务码|错误码|返回码/i.test(t)) return true;
    // 响应字段赋值：data.xxx
    if (/\bdata\.[a-zA-Z]/.test(t)) return true;
    /**
     * 字段赋值必须落在**响应/断言语境**里（2026-12-10 二次收紧）
     *
     * `interfaceVersion=1.0` 是**输入参数**，不是响应断言。
     * 第一版只看「xxx=值」就放过，于是
     * 「interfaceVersion=1.0 组合下页面加载返回 200 且关键元素可见」
     * 被误认为有接口判据 —— 而这正是历史上 25 条实测错配的典型写法。
     *
     * 双重限制：① 整句要有响应语境；② 被赋值的字段不能是已知请求参数名。
     */
    const RESPONSE_CONTEXT = /返回|响应|断言|data|字段|取值|结果/;
    const REQUEST_PARAM = /^(?:interfaceversion|platformtype|authtype|logintype|clientid|sign|timestamp|traceid|appid|nonce|refer|origin|channel|version|type|page|pagesize|pagenum|keyword|query|id)$/i;
    const assignRe = /([a-zA-Z][a-zA-Z0-9_]{2,})\s*(?:依次为|=|＝|为)\s*[^\s，。；]{1,20}/g;
    for (const m of t.matchAll(assignRe)) {
      if (REQUEST_PARAM.test(m[1])) continue;
      if (RESPONSE_CONTEXT.test(t)) return true;
    }
    // 「≠ 某个码」这类否定断言也是接口判据
    if (/(?:≠|=)\s*\d{3}\b/.test(t)) return true;
    return false;
  };

  const violations = [];
  let checked = 0;
  for (const c of list) {
    const steps = String(c.steps || '');
    const expected = String(c.expected || '');
    if (!steps || !expected) continue;
    checked += 1;
    // 接口用例的两种识别方式：显式「方法+路径」，或输入列里 ≥2 个接口参数名
    const paramHits = new Set([...`${steps} ${String(c.input || '')}`.matchAll(API_PARAM_FIELDS)].map((m) => m[0].toLowerCase()));
    const isApiCase = HTTP_CALL.test(steps) || paramHits.size >= 2;
    if (!isApiCase) continue;
    // 接口用例的预期里出现强 UI 词 → 错配；但已有硬接口判据时不算（见上）
    const uiOnly = UI_ONLY_EXPECT.test(expected) && !hasConcreteApiEvidence(expected);
    if (uiOnly) {
      violations.push({
        id: c.id || '',
        detail: `${c.id || ''} 测的是 HTTP 接口，预期却只写 UI 语义（「${expected.trim().slice(0, 30)}」），接口返回 JSON 没有「页面/元素」`,
      });
    }
  }
  return { total: list.length, checked, violations, overLimit: violations.length > 0 };
}

/**
 * 用例不得把协议预检方法当作被测接口（2026-12-01）
 *
 * 实测任务 7c520ec3 审核判：
 *   「约 40 条字段长度用例统一调用 OPTIONS /custody/getAuthUrlInfo，
 *     clawUid/skillName/creditToken/password 等字段归属接口与信号全错」
 *   「TM-004 断言打到 OPTIONS 预检接口」
 * OPTIONS/HEAD 是 CORS 预检与元信息查询，不承载业务语义，
 * 对它们断言业务码/字段必然是错的。
 *
 * @param {Array} cases
 * @returns {{total:number, checked:number, violations:Array, overLimit:boolean}}
 */
export function checkNoPreflightEndpoints(cases) {
  const list = Array.isArray(cases) ? cases : [];
  const empty = { total: 0, checked: 0, violations: [], overLimit: false };
  if (!list.length) return { ...empty, skipped: 'no-cases' };

  const violations = [];
  let checked = 0;
  for (const c of list) {
    const steps = String(c.steps || '');
    if (!steps) continue;
    checked += 1;
    const hit = steps.match(/\b(OPTIONS|HEAD)\s+(\/[\w\-./{}$:]+)/i);
    if (hit) {
      violations.push({
        id: c.id || '',
        method: hit[1].toUpperCase(),
        path: hit[2],
        detail: `${c.id || ''} 对 ${hit[1].toUpperCase()} ${hit[2]} 断言业务结果——预检请求不承载业务语义`,
      });
    }
  }
  return { total: list.length, checked, violations, overLimit: violations.length > 0 };
}

/**
 * 检测交付物里的「模板残留」（2026-12-01）
 *
 * 实测任务 9d76ceeb 的审核意见里，有两类经得起复核的真缺陷：
 *   ① 「鉴权身份可见全部操作操作」「鉴权失败码」—— 生成端替换词时留下的残缺串
 *   ② 「SOLD_OUT」「readyState=1」「pageNum/pageSize/list/total」——
 *      电商/前端模板词，而需求是被测托管系统（无库存概念、无 SSE、无分页）
 *
 * 这两类在生成端（dimension-cases / design-methods）已有清理逻辑，
 * 但实测仍会漏到交付物里。门禁侧再验一遍，成本极低、收益直接。
 *
 * 判据只收「明确不属于当前需求」的词：
 *   · 电商域：SOLD_OUT / 库存 / 超卖 / 下单 / 优惠券 / 购物车
 *   · SSE/长连接：readyState / EventSource / SSE
 *   · 分页约定：pageNum / pageSize / pageIndex / pageNo
 *   · 残缺串：连续重复的二字词（操作操作 / 列表列表）
 * 不判「返回」「成功」这类通用词，避免误伤。
 *
 * @param {Array} cases
 * @param {Object} [ctx] { hasUI, hasCommerce, hasStreaming }
 * @returns {{total:number, checked:number, violations:Array, overLimit:boolean}}
 */
export function checkTemplateResidue(cases, ctx = {}) {
  const list = Array.isArray(cases) ? cases : [];
  const empty = { total: 0, checked: 0, violations: [], overLimit: false };
  if (!list.length) return { ...empty, skipped: 'no-cases' };

  // 需求本身具备该领域特征时不判（例如真做电商系统的需求）
  const allowCommerce = ctx.hasCommerce === true;
  const allowStreaming = ctx.hasStreaming === true;

  const violations = [];
  let checked = 0;
  for (const c of list) {
    const blob = `${c.name || ''} ${c.input || ''} ${c.steps || ''} ${c.expected || ''} ${c.precondition || ''}`;
    if (!blob.trim()) continue;
    checked += 1;
    const hits = [];

    if (!allowCommerce) {
      const m = blob.match(/\bSOLD_OUT\b|库存|超卖|优惠券|购物车|下单成功/);
      if (m) hits.push(`电商模板词「${m[0]}」`);
    }
    if (!allowStreaming) {
      const m = blob.match(/\breadyState\b|\bEventSource\b|\bSSE\b/);
      if (m) hits.push(`长连接模板词「${m[0]}」`);
    }
    const page = blob.match(/\bpageNum\b|\bpageSize\b|\bpageIndex\b|\bpageNo\b/);
    if (page) hits.push(`分页模板词「${page[0]}」`);

    /**
     * 残缺串：同一个二字词紧邻重复（操作操作 / 列表列表）
     *
     * 但中文里「一对一对」「一步一步」这类叠用是正常表达，
     * 实测把它们判成残缺是误报（任务 0129d8f1 的 TC-131）。
     * 排除常见的合法叠用词。
     */
    const LEGIT_REDUP = /一对|一步|一个|一条|一天|一遍|一家|一次|一点|一般|一起|一样|一直|一边/;
    const dup = blob.match(/([\u4e00-\u9fa5]{2})\1/);
    if (dup && !LEGIT_REDUP.test(dup[1])) hits.push(`残缺重复串「${dup[1]}${dup[1]}」`);

    if (hits.length) {
      violations.push({
        id: c.id || '',
        hits: [...new Set(hits)],
        detail: `${c.id || ''} 含模板残留：${[...new Set(hits)].join('；')}`,
      });
    }
  }
  return { total: list.length, checked, violations, overLimit: violations.length > 0 };
}

export function checkDeliverable(text, options = {}) {
  const minRate = Number(options.minUsabilityRate ?? 0.85);
  const original = String(options.originalInput || '');
  const requireDimension = options.requireDimension !== false;
  const requireDimensionCoverage = options.requireDimensionCoverage !== false;
  const minProbeCoverage = Number(options.minProbeCoverage ?? 0.75);
  const targetKind = options.targetKind === 'ai-app' ? 'ai-app' : 'software';

  // 从原始需求里提取需求编号（FR-001 / NFR-002 / API-001）
  const requirementIds = new Set();
  for (const m of original.matchAll(/\b((?:FR|NFR|API)-\d{1,4})\b/gi)) {
    requirementIds.add(m[1].toUpperCase());
  }

  // 输入是否自带「需求编号体系」（2026-11-25）
  //
  // 没有编号体系时不做孤儿判定：编号是模型自己造的，判它「不存在」毫无意义。
  // 实测 424 条用例被判 228 条孤儿、可用率掉到 45.5% 就是这么来的。
  // 判据：原文里至少出现 2 个不同的需求编号——只出现 1 个可能是偶然提及
  // （如文中举例写了 FR-001），不足以说明用户维护着编号体系。
  const inputHasRequirementIds = requirementIds.size >= 2;

  const { cases, headerFound, skippedIds } = parseCaseTable(text);

  if (!cases.length) {
    return {
      applicable: false,
      reason: headerFound ? '解析到表头但没有数据行' : '未解析到用例表格（可能不是用例类交付物）',
      total: 0,
      usable: 0,
      usabilityRate: 1,
      pass: true,
      minUsabilityRate: minRate,
      bySeverity: { blocker: 0, major: 0, minor: 0 },
      cases: [],
      repairs: [],
      needsAssertion: [],
      skippedIds: skippedIds || [],
      summary: { reason: '不适用' },
    };
  }

  const seenKeys = new Map();
  // inputHasRequirementIds：输入没有编号体系时，inspectCase 里跳过孤儿判定
  // （编号是模型自造的，判它「不存在」只会系统性误杀整份交付物）
  const reqCtx = options.reqContext || {};
  const ctx = {
    requirementIds,
    seenKeys,
    requireDimension,
    targetKind,
    inputHasRequirementIds,
    // 需求码表 / 接口表：判「成功断言用了错误码」「引用了不存在的接口」（2026-12-09）
    codeTable: reqCtx.codeTable || {},
    endpoints: reqCtx.endpoints || [],
    successCode: reqCtx.successCode && reqCtx.successCode.code ? reqCtx.successCode.code : '',
    // 错误码清单（2026-12-10）：inspectAssertion 据此判「原文有码体系却断言 4xx 区间」
    errorCodes: Array.isArray(reqCtx.errorCodes) ? reqCtx.errorCodes : [],
  };
  const results = cases.map((c) => ({ ...inspectCase(c, ctx), caseRef: c }));

  const usable = results.filter((r) => r.usable).length;
  const usabilityRate = Math.round((usable / results.length) * 1000) / 1000;

  // 维度覆盖：与生成侧共用同一份必测矩阵，让覆盖率成为约束而不是标注。
  // AI 应用用风险矩阵（第 1 项 + 第 2 项：七个 AI 特有失效模式）。
  const dimensions = requireDimension
    ? (targetKind === 'ai-app'
      ? checkAiRiskCoverage(cases, { text, minProbeCoverage })
      : checkDimensionCoverage(cases, { text, minProbeCoverage }))
    : null;
  const uncoveredProbes = dimensions
    ? (targetKind === 'ai-app' ? listUncoveredAiProbes(dimensions) : listUncoveredProbes(dimensions))
    : [];

  const bySeverity = { blocker: 0, major: 0, minor: 0 };
  for (const r of results) {
    if (r.severity !== 'none') bySeverity[r.severity] += 1;
  }

  const allRepairs = results.flatMap((r) => r.repairs.map((x) => ({ caseId: r.id, ...x })));
  const needsAssertion = results.filter((r) => r.reasons.includes('weakAssertion')).map((r) => ({
    id: r.id,
    name: r.caseRef.name,
    current: r.caseRef.expected,
  }));

  // 按原因归类，便于生成定向修复指令
  const byReason = {};
  for (const r of results) {
    for (const reason of r.reasons) byReason[reason] = (byReason[reason] || 0) + 1;
  }

  /**
   * 可用率判定（2026-12-01 复核后调整）
   *
   * 纯比值有个通病：分母变小它自然变高 ——
   * 实测任务 0abfae03：319 条里 298 可用（93.4%）→ 重写后只剩 148 条
   * 但全部可用（100%），于是「丢了一半内容」被判成「改善」。
   *
   * 但**这一层不该用「最少条数」兜底**：只有 3 条用例的交付物也可能是
   * 合理的（小需求），一刀切判死会误杀。真正该防的是
   * 「**同一份交付物在修复前后被腰斩**」——
   * 那个判断在 server.js 的重写采纳条件里做（shrankBadly，<90% 即拒），
   * 那里才有 before/after 两个数可比。
   *
   * 所以这里保持纯比例；条数合理性由调用方按场景判断。
   */
  const usabilityPass = usabilityRate >= minRate;
  const dimensionPass = !dimensions || !requireDimensionCoverage || dimensions.pass;

  // ---------- 确定性反编造（2026-11-25）----------
  //
  // 这是「真正拦住」的核心：以前 fact 类问题全靠审核 LLM 主观打标签，
  // 结果 11/17 个任务带意见放行，等于没拦。
  // 这里把其中可确定性判定的部分（数量自相矛盾、大面积引用原文没有的标识符）
  // 直接纳入 pass 判定，不再只当建议。
  const quantityIssues = checkQuantityConsistency(text);
  const invention = checkInventedIdentifiers(text, original);
  // 未定义约束套默认值（2026-11-26）：规则 e8cee999 的 195 条长度用例
  // 全部建立在「字段长度 255」上，而需求里没有 255。
  const constraints = checkUnsupportedConstraints(text, original);

  // 数量矛盾：只要出现 1 处就判不通过——「称 13 个却列了 45 个」
  // 这类硬矛盾会让执行的人按错误的清单去测，属于必须修的错误。
  const quantityPass = quantityIssues.length === 0;

  // 无依据约束：比例超阈值且没做类别级说明 → 判不通过。
  // 单独允许合理推断（需求没写长度时构造边界用例是常态），
  // 但不允许把假设值当成需求事实铺满整份交付物。
  const constraintPass = !constraints.overLimit;

  // 编造标识符：超过比例上限才判。单看 1 个查不到的名字可能是合理命名扩展，
  // 大面积出现才说明确实在凭空造接口/字段/状态机。
  const inventionPass = !invention.overLimit;

  // ── 以下四项是 2026-11-27 补的（都是审核反复指出的确定性缺陷）──

  // ① 声明总数 vs 实际行数：6/6 真实交付物全部不符，原来完全没判
  const declaredTotal = checkDeclaredTotal(text, results.length);
  const declaredTotalPass = !declaredTotal.overLimit;

  // ② 关联需求列要承接真实编号：整列填规则名/探针号时判缺陷
  const traceability = checkTraceability(cases, { originalInput: original });
  const traceabilityPass = !traceability.overLimit;

  // ③ 断言多选/否定/自相矛盾
  const ambiguous = [];
  for (const r of results) {
    const raw = (r.caseRef && (r.caseRef.expected || r.caseRef.expect)) || '';
    const a = inspectAssertionAmbiguity(raw, {
      successCode: options.reqContext && options.reqContext.successCode
        ? options.reqContext.successCode.code
        : '',
      errorCodes: (options.reqContext && options.reqContext.errorCodes) || [],
    });
    if (a.issues.length) {
      ambiguous.push({ id: (r.caseRef && r.caseRef.id) || '', issues: a.issues });
    }
  }
  /**
   * 断言歧义：小样本看绝对条数，大样本看比例（2026-12-01）
   *
   * 纯比例在小样本上失真：10 条里 1 条歧义就是 10%，直接判死；
   * 而 1000 条里 49 条（4.9%）却放行 —— 绝对问题数差了 49 倍。
   * 判据：总条数 < 40 时，歧义条数 > 1 即判；否则按比例判。
   */
  const ambiguousRate = results.length ? ambiguous.length / results.length : 0;
  const maxAmbiguousRate = Number(options.maxAmbiguousRate ?? 0.05);
  const smallSampleAmbiguous = results.length > 0 && results.length < 40;
  const assertionPass = smallSampleAmbiguous
    ? ambiguous.length <= 1
    : ambiguousRate <= maxAmbiguousRate;

  // ④ 编造「表.列」
  const dbObjects = checkInventedDbObjects(text, original);
  const dbObjectPass = !dbObjects.overLimit;

  // ⑤ 接口级成功码：用例断言的码必须属于它调用的那个接口（2026-12-01）
  const endpointCodes = checkEndpointSuccessCodes(cases, options.reqContext || {});
  const endpointCodePass = !endpointCodes.overLimit;

  // ⑥ 前置条件 / 输入 / 步骤三处数据自洽（2026-12-01）
  const dataConsistency = checkCaseDataConsistency(cases);
  const dataConsistencyPass = !dataConsistency.overLimit;

  // ⑬ 用例输入里的字段名必须在原文出现过（2026-12-01）
  //    门禁原来只看「每条能否执行」，看不出「这个字段压根不存在」。
  //    实测 397c42a1：58 条用例建在 requirement（原文 0 次）上，
  //    门禁判 100% 达标、审核判 blocker 一票否决，两套口径直接打架。
  const fieldNames = checkInventedFieldNames(cases, original);
  const fieldNamesPass = !fieldNames.overLimit;

  // ⑬b 用例调用的接口必须在原文出现过（2026-12-03）
  //     实测 93a03475：98 条用例统一调用 /api/activity/enum（原文 0 次），
  //     审核三人一致指出是虚构接口，而门禁只看断言的码值归属、不看接口是否存在。
  const inventedEndpoints = checkInventedEndpoints(cases, original);
  const endpointExistsPass = !inventedEndpoints.overLimit;

  // ⑬c 同一输入不能给出相反预期（2026-12-03）
  //     实测 37280014：clawUid="" 在 DC-017 判拒绝、DC-071 判成功（5 组同类）。
  //     纯确定性：输入相同、结论相反，至少一条是错的。
  const sameInputConflict = checkSameInputConflictingExpectation(cases);
  const sameInputPass = !sameInputConflict.overLimit;

  // ⑬d 测接口的用例不能用 UI 断言（2026-12-03）
  //     实测 37280014：24 条正交用例调 POST /custody/preAuth，预期却写
  //     「页面加载返回 200 且关键元素可见」——接口返回 JSON，没有「页面/元素」。
  const assertionKind = checkAssertionKindMismatch(cases);
  const assertionKindPass = !assertionKind.overLimit;

  // ⑬e 交付物不得明文写出凭据（2026-12-03）
  //     实测 37280014 泄漏完整 ClientSecret 及 AES 前 16 位。
  const plaintextCreds = checkPlaintextCredentials(text);
  const credentialsPass = !plaintextCreds.overLimit;

  // ⑬f sign 必须是符合需求声明的密文形态（2026-12-03）
  //     实测 37280014：sign 长度 31/33/64 位混用，32 位那条还是非十六进制串，
  //     而需求明写「Md5 对字符串 hash」—— MD5 必是 32 位十六进制。
  const signFormat = checkSignFormat(cases, original, options.reqContext || null);
  const signFormatPass = !signFormat.overLimit;

  // ⑬g 覆盖分析表声明的用例号必须真实存在且接口吻合（2026-12-03）
  //     实测 37280014：覆盖表称 FR-020（getUserInfo 限流）由 TC-107/108 覆盖，
  //     而这两条实际测的是 /custody/validate 的限流。
  const coverageIntegrity = checkCoverageTableIntegrity(text, original);
  const coverageIntegrityPass = !coverageIntegrity.overLimit;

  // ⑦ 响应字段必须在需求契约内（2026-12-01）
  //
  // 传入 missingInSource：原始需求里明确标注「未定义」的字段予以豁免
  // （用户要求：原文缺失就豁免，但要在审核结论里说清楚）
  const reqCtxForCheck = {
    ...(options.reqContext || {}),
    missingInSource: (options.reqContext && options.reqContext.missingInSource
      && options.reqContext.missingInSource.fields) || [],
  };
  const responseFields = checkResponseFieldContract(cases, reqCtxForCheck);
  const responseFieldPass = !responseFields.overLimit;

  // ⑧ 用例自定的格式基线必须被自己的数据遵守（2026-12-01）
  const fmtSelf = checkDeclaredFormatSelfConsistency(cases);
  const formatSelfPass = !fmtSelf.overLimit;

  // ⑨ 同一接口同一层级的成功码必须一致（2026-12-01）
  // ctx.codeTable 传进来是为了排除「码表里定义为失败的码」——
  // 那些不是成功码，混进来只会让结论说不清（2026-12-10）
  const codeConsistency = checkCodeConsistencyPerEndpoint(cases, {
    codeTable: (options.reqContext && options.reqContext.codeTable) || {},
  });
  const codeConsistencyPass = !codeConsistency.overLimit;

  // ⑩ 边界档位必须真对应不同输入（2026-12-01）
  const boundaryDistinct = checkBoundaryInputsDistinct(cases);
  const boundaryDistinctPass = !boundaryDistinct.overLimit;

  // ⑪ 不得把 OPTIONS/HEAD 预检当作被测接口（2026-12-01）
  const preflight = checkNoPreflightEndpoints(cases);
  const preflightPass = !preflight.overLimit;

  // ⑫ 模板残留：电商/长连接/分页模板词与残缺重复串（2026-12-01）
  // 两个豁免标记都接通（2026-12-04）：原来 hasStreaming 从未被赋值，
  // 而 hasCommerce 只在这一处传、另一处漏，导致真做电商/长连接的需求被误判模板残留。
  const residue = checkTemplateResidue(cases, {
    hasCommerce: !!(options.reqContext && options.reqContext.hasCommerce),
    hasStreaming: !!(options.reqContext && options.reqContext.hasStreaming),
  });
  const templateResiduePass = !residue.overLimit;

  /**
   * 把「模板残留」的行标成不可用，并挂上 templateResidue 原因（2026-12-01）
   *
   * 为什么必须这么做：残留是**用例行级**问题（某一行的预期结果写了 SOLD_OUT、
   * 库存、pageNum，或「操作操作」这种残缺串），完全可以走外科式定向修复。
   * 但原来它只体现在文档级的 templateResiduePass 上，`cases`（待修清单）里
   * 一条都没有 —— 于是上层只有两个选择：
   *   ① 发起全文重写（几百条用例时输入被截断到 6 万字、输出超时，必然失败）；
   *   ② 外科式修复，但待修清单里没有这些行，修了等于没修。
   * 实测任务 1c9579dc：可用率 73.4%（295/402），仅「模板残留」一项事实性不通过，
   * 两次全文重写都 abort，任务卡了 86 分钟。
   *
   * 标进 cases 之后，外科式修复会按行返回修正后的预期结果/执行步骤，
   * 单批 8 条、单批 1 分钟，几百条用例也能在几分钟内清干净。
   */
  /**
   * 把「行级违规」挂到对应用例上（2026-12-10）
   *
   * 这是「修不动」的根因：dataConsistency / codeConsistency / signFormat 判出
   * 文档级 pass=false，但**没有一条进 cases 待修清单**，外科式修复因此拿不到它们，
   * 每轮重试原样复发（生产 5fc4d268 四轮审核都点同一条「clientId 前后不一致」）。
   *
   * 判据与 templateResidue 完全相同：违规本身带用例编号 → 就是这一行的问题
   * → 必须标进 cases，模型才能按行改。
   * 只有「文档级、无对应行」的问题（如明文凭据全文泄漏）才留在文档级。
   */
  const attachRowViolations = (violations, reason) => {
    if (!Array.isArray(violations) || !violations.length) return;
    const byId = new Map();
    for (const v of violations) {
      if (!v || !v.id) continue;
      const key = String(v.id).trim();
      // 同一行可能有多个字段冲突，合并成一条，避免 detail 重复叠字
      const prev = byId.get(key);
      if (prev) prev.extra.push(v);
      else byId.set(key, { detail: v.detail || '', extra: [v] });
    }
    for (const r of results) {
      const key = String(r.id || '').trim();
      const hit = byId.get(key);
      if (!hit) continue;
      if (!Array.isArray(r.reasons)) r.reasons = [];
      if (!r.reasons.includes(reason)) r.reasons.push(reason);
      r.usable = false;
      if (hit.detail && !String(r.detail || '').includes(hit.detail)) {
        r.detail = r.detail ? `${r.detail}；${hit.detail}` : hit.detail;
      }
    }
  };

  // 三处声明数据不一致（前置/输入/步骤）——行级，可外科式修复输入列与步骤
  attachRowViolations(dataConsistency.violations, 'dataConsistency');
  // 同接口正常层出现多套成功码——行级，改哪一条都行，让模型统一到原文的码
  attachRowViolations(codeConsistency.violations.flatMap((v) => (
    Array.isArray(v.caseIds)
      ? v.caseIds.map((id) => ({ id, detail: v.detail }))
      : []
  )), 'codeConsistency');
  // sign 格式与需求声明的算法不一致——行级，改输入/步骤里的 sign
  attachRowViolations(signFormat.violations, 'signFormat');

  if (residue.violations && residue.violations.length) {
    const byId = new Map();
    for (const v of residue.violations) {
      if (v && v.id) byId.set(String(v.id).trim(), v);
    }
    for (const r of results) {
      const key = String(r.id || '').trim();
      const hit = byId.get(key);
      if (!hit) continue;
      if (!Array.isArray(r.reasons)) r.reasons = [];
      // 已经因别的理由不可用的行也要挂上 templateResidue：
      // 外科式修复的提示词按 reasons 决定「要改哪一列、按什么规则改」，
      // 少了这个原因，模型就不知道这行的预期结果还混着别的业务域的词。
      if (!r.reasons.includes('templateResidue')) r.reasons.push('templateResidue');
      r.usable = false;
      r.detail = r.detail ? `${r.detail}；${hit.detail}` : hit.detail;
    }
  }

  const fabrication = {
    quantityIssues,
    quantityPass,
    inventedIdentifiers: invention.invented,
    inventedRatio: invention.ratio,
    inventedTotal: invention.total,
    inventionPass,
    skipped: invention.skipped || null,
    // 未定义约束（2026-11-26）
    constraintRows: constraints.total,
    unsupportedConstraints: constraints.unsupported,
    constraintRatio: constraints.ratio,
    constraintSamples: constraints.samples,
    constraintDisclosed: constraints.disclosed,
    constraintPass,
    // 统计口径 / 追溯 / 断言歧义 / 编造表列（2026-11-27）
    declaredTotal: declaredTotal.declared,
    declaredActual: declaredTotal.actual,
    declaredTotalOffBy: declaredTotal.offBy,
    declaredTotalSample: declaredTotal.sample,
    declaredTotalPass,
    traceTotal: traceability.total,
    traceTraced: traceability.traced,
    traceRatio: traceability.ratio,
    traceSample: traceability.sample,
    traceabilityPass,
    ambiguousCount: ambiguous.length,
    ambiguousSamples: ambiguous.slice(0, 5),
    assertionPass,
    inventedDbObjects: dbObjects.invented,
    DbObjectRatio: dbObjects.ratio,
    dbObjectPass,
    endpointCodeChecked: endpointCodes.checked,
    endpointCodeViolations: endpointCodes.violations,
    endpointCodeSamples: (endpointCodes.violations || []).slice(0, 6).map((v) => v.detail),
    endpointCodeSkipped: endpointCodes.skipped || null,
    endpointCodePass,
    dataConsistencyChecked: dataConsistency.checked,
    dataConsistencyViolations: dataConsistency.violations,
    dataConsistencySamples: (dataConsistency.violations || []).slice(0, 6).map((v) => v.detail),
    dataConsistencyPass,
    // 用例引用了原文没有的字段名（2026-12-01）
    inventedFieldNames: fieldNames.invented,
    inventedFieldRatio: fieldNames.ratio,
    inventedFieldHot: fieldNames.hot,
    inventedFieldSkipped: fieldNames.skipped || null,
    fieldNamesPass,
    // 用例调用的接口是否在原文出现过（2026-12-03）
    inventedEndpoints: inventedEndpoints.invented,
    inventedEndpointUsages: inventedEndpoints.usages,
    inventedEndpointSkipped: inventedEndpoints.skipped || null,
    endpointExistsPass,
    // 同输入相反预期 / 接口用例用 UI 断言 / 明文凭据（2026-12-03）
    sameInputConflicts: sameInputConflict.violations,
    sameInputSamples: (sameInputConflict.violations || []).slice(0, 5).map((v) => v.detail),
    sameInputPass,
    assertionKindViolations: assertionKind.violations,
    assertionKindSamples: (assertionKind.violations || []).slice(0, 5).map((v) => v.detail),
    assertionKindPass,
    plaintextCredentialHits: plaintextCreds.hits,
    credentialsPass,
    // sign 格式与覆盖表一致性（2026-12-03）
    signFormatChecked: signFormat.checked,
    signFormatViolations: signFormat.violations,
    signFormatSamples: (signFormat.violations || []).slice(0, 5).map((v) => v.detail),
    signFormatSkipped: signFormat.skipped || null,
    signFormatPass,
    coverageTableRows: coverageIntegrity.rows,
    coverageIntegrityViolations: coverageIntegrity.violations,
    coverageIntegritySamples: (coverageIntegrity.violations || []).slice(0, 5).map((v) => v.detail),
    coverageIntegritySkipped: coverageIntegrity.skipped || null,
    coverageIntegrityPass,
    responseFieldChecked: responseFields.checked,
    responseFieldViolations: responseFields.violations,
    responseFieldSamples: (responseFields.violations || []).slice(0, 6).map((v) => v.detail),
    responseFieldPass,
    // 因原始需求缺失而豁免的字段清单（必须让审核与用户看到）
    exemptionFields: reqCtxForCheck.missingInSource,
    exemptionCodesUnspecified: !!(options.reqContext && options.reqContext.missingInSource
      && options.reqContext.missingInSource.codesUnspecified),
    formatSelfViolations: fmtSelf.violations,
    formatSelfSamples: (fmtSelf.violations || []).slice(0, 6).map((v) => v.detail),
    formatSelfPass,
    codeConsistencyGroups: codeConsistency.groups,
    codeConsistencyViolations: codeConsistency.violations,
    codeConsistencySamples: (codeConsistency.violations || []).slice(0, 6).map((v) => v.detail),
    codeConsistencyPass,
    boundaryDistinctGroups: boundaryDistinct.groups,
    boundaryDistinctViolations: boundaryDistinct.violations,
    boundaryDistinctSamples: (boundaryDistinct.violations || []).slice(0, 6).map((v) => v.detail),
    boundaryDistinctPass,
    preflightViolations: preflight.violations,
    preflightSamples: (preflight.violations || []).slice(0, 6).map((v) => v.detail),
    preflightPass,
    templateResidueViolations: residue.violations,
    templateResidueSamples: (residue.violations || []).slice(0, 6).map((v) => v.detail),
    templateResiduePass,
  };

  const pass = usabilityPass && dimensionPass && quantityPass && inventionPass && constraintPass
    && declaredTotalPass && traceabilityPass && assertionPass && dbObjectPass && endpointCodePass
    && dataConsistencyPass && responseFieldPass && formatSelfPass && codeConsistencyPass
    && boundaryDistinctPass && preflightPass && templateResiduePass && fieldNamesPass
    && endpointExistsPass
    && sameInputPass && assertionKindPass && credentialsPass
    && signFormatPass && coverageIntegrityPass;

  /**
   * 没过的检查项名称（2026-12-11）
   *
   * 用于 summary 文案：可用率过了但别的项没过时，要能说清是哪一项，
   * 而不是让「可用率 95.6% 达标」和「未达标」同时出现在一条消息里。
   */
  const failedCheckNames = (() => {
    const map = [
      [usabilityPass, '可用率'],
      [dimensionPass, '维度覆盖'],
      [quantityPass, '数量自相矛盾'],
      [inventionPass, '疑似编造标识符'],
      [constraintPass, '约束值无需求依据'],
      [declaredTotalPass, '自报总数'],
      [traceabilityPass, '需求可回溯'],
      [assertionPass, '断言可判定'],
      [dbObjectPass, '库表真实性'],
      [endpointCodePass, '接口码值'],
      [dataConsistencyPass, '输入数据一致性'],
      [responseFieldPass, '响应字段契约'],
      [formatSelfPass, '声明格式自洽'],
      [codeConsistencyPass, '同接口成功码唯一'],
      [boundaryDistinctPass, '边界取值重复'],
      [preflightPass, '预检接口'],
      [templateResiduePass, '模板残留'],
      [fieldNamesPass, '字段名真实性'],
      [endpointExistsPass, '接口真实性'],
      [sameInputPass, '同输入结论一致'],
      [assertionKindPass, '接口/UI 断言匹配'],
      [credentialsPass, '无明文凭据'],
      [signFormatPass, 'sign 格式'],
      [coverageIntegrityPass, '覆盖表可信'],
    ];
    return map.filter(([ok]) => ok === false).map(([, label]) => label);
  })();

  return {
    applicable: true,
    total: results.length,
    usable,
    usabilityRate,
    pass,
    usabilityPass,
    dimensionPass,
    quantityPass,
    inventionPass,
    constraintPass,
    /**
     * 其余 19 项检查结果必须一并返回（2026-12-07 修）
     *
     * 判定层（server.js 的 gateFailedChecks）逐项读 `gateForVerdict.xxxPass`
     * 来写「门禁未通过（未过项：…）」的文案，但这里原只返回上面 5 个，
     * 其余 19 项全是 undefined → 一段文案只剩「门禁客观检查未通过」，
     * 用户看不到到底是哪项没过。
     * 实测 c80c0a69：99.6% 可用、5 个主检查全过，只因 templateResiduePass=false
     * （2 条「领取领取」）被判未通过，界面上却完全没说是模板残留。
     */
    declaredTotalPass,
    traceabilityPass,
    assertionPass,
    dbObjectPass,
    endpointCodePass,
    dataConsistencyPass,
    responseFieldPass,
    formatSelfPass,
    codeConsistencyPass,
    boundaryDistinctPass,
    preflightPass,
    templateResiduePass,
    fieldNamesPass,
    endpointExistsPass,
    sameInputPass,
    assertionKindPass,
    credentialsPass,
    signFormatPass,
    coverageIntegrityPass,
    fabrication,
    minUsabilityRate: minRate,
    bySeverity,
    byReason,
    cases: results.filter((r) => !r.usable),
    repairs: allRepairs,
    needsAssertion,
    // 编号被跳过（未进入检查）的行：这类行过去是「漏检即合格」，现在单独暴露出来
    skippedIds: skippedIds || [],
    dimensions,
    uncoveredProbes,
    // 被测对象类型：趋势页与审核需要区分「哪套判定规则生效了」
    targetKind,
    summary: buildSummary({
      total: results.length,
      usable,
      usabilityRate,
      byReason,
      minRate,
      dimensions,
      uncoveredProbes,
      targetKind,
      fabrication,
      overallPass: pass,
      failedCheckNames,
    }),
  };
}

const REASON_LABELS = {
  weakAssertion: '预期结果不可判定',
  placeholderInput: '输入含占位值',
  duplicate: '用例重复',
  missingField: '必填字段缺失',
  badSteps: '步骤不可执行',
  orphanRequirement: '关联需求不存在',
  missingDimension: '维度未标注',
  missingMethod: '设计方法未标注',
  missingLayer: '层级未标注',
  // 2026-12-09：生产 5fc4d268 的两类硬伤
  miscodedSuccess: '成功码用了错误码',
  phantomEndpoint: '引用了不存在的接口',
};

/**
 * 生成给人看的门禁结论
 *
 * 文案不能自相矛盾（2026-12-11）
 * ---------------------------------
 * 生产截图：同一条消息上半句「152/159 条可用（95.6%）未达标（未过项：数量自相矛盾）」，
 * 下半句「可用率 95.6% 达标（阈值 95%）」——用户直接指出「上下矛盾」。
 *
 * 根因：`verdict` 只比了可用率一项，却写成「达标」这种**整体结论**；
 * 而整体 pass 还包含数量/编造/字段名等 24 项检查。
 * 可用率过了、但别的项没过时，两句话就打架。
 *
 * 现在的口径：
 *   · 可用率没过         → 「可用率 X% 未达标（阈值 Y%）」
 *   · 可用率过了且整体过 → 「可用率 X% 达标（阈值 Y%）」
 *   · 可用率过了但整体没过 → 「可用率 X% ≥ 阈值 Y%，但整体未达标（未过项：…）」
 *     —— 绝不在整体没通过时说「达标」。
 *
 * @param {Object} p
 * @param {boolean} [p.overallPass=true] - 整体 pass（24 项 check 的与）
 * @param {string[]} [p.failedCheckNames] - 未通过的检查项名称
 */
function buildSummary({ total, usable, usabilityRate, byReason, minRate, dimensions, uncoveredProbes, targetKind, fabrication, overallPass = true, failedCheckNames = [] }) {
  const parts = Object.entries(byReason)
    .sort((a, b) => b[1] - a[1])
    .map(([k, v]) => `${REASON_LABELS[k] || k} ${v} 条`);
  const usabilityOk = usabilityRate >= minRate;
  const pctText = `${(usabilityRate * 100).toFixed(1)}%`;
  const minPct = `${(minRate * 100).toFixed(0)}%`;
  let verdict;
  if (!usabilityOk) {
    verdict = `可用率 ${pctText} 未达标（阈值 ${minPct}）`;
  } else if (overallPass) {
    verdict = `可用率 ${pctText} 达标（阈值 ${minPct}）`;
  } else {
    const names = (failedCheckNames || []).filter(Boolean);
    verdict = `可用率 ${pctText} ≥ 阈值 ${minPct}，但整体未达标`
      + (names.length ? `（未过项：${names.slice(0, 6).join('、')}${names.length > 6 ? ` 等 ${names.length} 项` : ''}）` : '');
  }
  const dimLabel = targetKind === 'ai-app' ? '风险维度覆盖' : '维度覆盖';
  const dimText = dimensions ? `${dimLabel}：${dimensions.text}` : '';

  // 反编造结论要单独说清楚，否则用户看到「不通过」却不知道病根在哪
  const fabLines = [];
  if (fabrication) {
    if (fabrication.quantityPass === false) {
      fabLines.push(`数量自相矛盾 ${fabrication.quantityIssues.length} 处`);
    }
    if (fabrication.inventionPass === false) {
      fabLines.push(`疑似编造标识符 ${fabrication.inventedIdentifiers.length} 个（占 ${(fabrication.inventedRatio * 100).toFixed(0)}%）`);
    }
    if (fabrication.constraintPass === false) {
      fabLines.push(
        `${fabrication.unsupportedConstraints}/${fabrication.constraintRows} 条数值约束在需求中无依据`
        + `（占 ${(fabrication.constraintRatio * 100).toFixed(0)}%），且未说明为假设值`,
      );
    }
    if (fabrication.fieldNamesPass === false) {
      const hot = (fabrication.inventedFieldHot || [])
        .map((h) => `${h.name}（${h.cases} 条）`).join('、');
      fabLines.push(
        `用例输入引用了需求中不存在的字段名 ${fabrication.inventedFieldNames.length} 个`
        + `（占 ${(fabrication.inventedFieldRatio * 100).toFixed(0)}%）`
        + (hot ? `，影响最大的：${hot}；这些字段在原始需求里一次都没出现，相关用例应整批删除或改到真实字段上` : ''),
      );
    }
  }

  return {
    text: [
      `${verdict}：${usable}/${total} 条可直接使用${parts.length ? `；问题分布：${parts.join('、')}` : ''}`,
      dimText,
      uncoveredProbes && uncoveredProbes.length ? `未覆盖必测点 ${uncoveredProbes.length} 个` : '',
      fabLines.length ? `事实性检查不通过：${fabLines.join('、')}` : '',
    ].filter(Boolean).join('；'),
    verdict,
    issues: parts,
    dimensionText: dimText,
    fabricationText: fabLines.join('、'),
  };
}

/**
 * 把门禁结果转成给生成智能体的**定向修复指令**
 * （替代历史上永远为空的 r.issues）
 *
 * @param {Object} report - checkDeliverable 的返回值
 * @param {Object} [options]
 * @param {number} [options.maxListPerReason=30] - 每类问题最多列出多少条用例
 * @returns {string}
 */
export function buildRepairPrompt(report, options = {}) {
  if (!report || !report.applicable) return '';
  const maxList = Number(options.maxListPerReason ?? 30);

  const lines = [`【必须修复的问题】（确定性检查：${report.summary?.verdict || ''}）`];

  const groupOf = (reason) => report.cases.filter((c) => c.reasons.includes(reason));

  const weak = groupOf('weakAssertion');
  if (weak.length) {
    lines.push('');
    lines.push(`1. 预期结果不可判定（${weak.length} 条）：以下用例的「预期结果」无法判断对错。`);
    lines.push('   请改写为可观测断言，至少包含下列之一：HTTP 状态码 / 具体字段值与类型 / 明确文案（用引号包裹原文）/ 跳转目标 / 数值或计数变化 / 数据库状态。');
    for (const c of weak.slice(0, maxList)) {
      lines.push(`   - ${c.id} ${c.caseRef.name}：现为「${c.caseRef.expected}」`);
    }
    if (weak.length > maxList) lines.push(`   - ……其余 ${weak.length - maxList} 条同类问题，请一并整改`);
  }

  const placeholder = groupOf('placeholderInput');
  if (placeholder.length) {
    lines.push('');
    lines.push(`2. 输入数据仍含占位值（${placeholder.length} 条）：请替换为符合业务规则的真实值。`);
    for (const c of placeholder.slice(0, maxList)) {
      lines.push(`   - ${c.id}：${c.caseRef.input}`);
    }
  }

  const dup = groupOf('duplicate');
  if (dup.length) {
    lines.push('');
    lines.push(`3. 重复用例（${dup.length} 条）：请合并或说明差异，不要用不同措辞重复同一条用例。`);
    for (const c of dup.slice(0, maxList)) {
      lines.push(`   - ${c.id} ${c.caseRef.name}：${c.detail}`);
    }
  }

  const missing = groupOf('missingField');
  if (missing.length) {
    lines.push('');
    lines.push(`4. 必填字段缺失（${missing.length} 条）：${missing.slice(0, maxList).map((c) => c.id).join('、')}`);
  }

  const badSteps = groupOf('badSteps');
  if (badSteps.length) {
    lines.push('');
    lines.push(`5. 步骤不可执行（${badSteps.length} 条）：请补全「操作对象 + 动作 + 数据」，并用序号分步。`);
    for (const c of badSteps.slice(0, maxList)) {
      lines.push(`   - ${c.id}：${c.caseRef.steps}`);
    }
  }

  const orphan = groupOf('orphanRequirement');
  if (orphan.length) {
    lines.push('');
    lines.push(`6. 关联需求不存在（${orphan.length} 条）：请改为原始需求中真实存在的编号，或标注为「新增建议项」。`);
    for (const c of orphan.slice(0, maxList)) {
      lines.push(`   - ${c.id}：${c.detail}`);
    }
  }

  const noDim = groupOf('missingDimension');
  if (noDim.length) {
    lines.push('');
    lines.push(`7. 维度未标注（${noDim.length} 条）：「维度」列必填，格式为 \`<维度> / <设计方法>\`，如 \`② 数据 / 边界值分析法\`。`);
    lines.push(`   - ${noDim.slice(0, maxList).map((c) => c.id).join('、')}`);
  }

  const noMethod = groupOf('missingMethod');
  if (noMethod.length) {
    lines.push('');
    lines.push(`8. 设计方法未标注（${noMethod.length} 条）：只写了维度、没写设计方法，请补成 \`<维度> / <设计方法>\`。`);
    lines.push(`   - ${noMethod.slice(0, maxList).map((c) => `${c.id}（现为「${c.caseRef.dimension}」）`).join('、')}`);
  }

  const noLayer = groupOf('missingLayer');
  if (noLayer.length) {
    lines.push('');
    lines.push(`9. 层级未标注（${noLayer.length} 条）：「层级」列只能是 正常 / 边界 / 异常 三者之一。`);
    lines.push(`   - ${noLayer.slice(0, maxList).map((c) => c.id).join('、')}`);
  }

  const uncovered = report.uncoveredProbes || [];
  const missingDims = report.dimensions ? report.dimensions.missingDimensions : [];
  if (missingDims.length || uncovered.length) {
    lines.push('');
    lines.push('10. 九维覆盖不达标：必须补齐下列维度的必测点（每条都要有独立用例，并标注维度 / 设计方法 / 层级）。');
    if (missingDims.length) {
      const labelOf = (key) => (report.dimensions.dimensions.find((d) => d.key === key) || {}).label || key;
      lines.push(`   - 完全没有用例的维度：${missingDims.map(labelOf).join('、')}`);
    }
    for (const p of uncovered.slice(0, 20)) {
      lines.push(`   - ${p.label} ${p.layer ? `[${p.layer}]` : ''} ${p.title}`);
    }
    if (uncovered.length > 20) lines.push(`   - ……其余 ${uncovered.length - 20} 个必测点，请按九维必测清单补齐`);
  }

  if (report.skippedIds?.length) {
    lines.push('');
    lines.push(`11. 有 ${report.skippedIds.length} 行「用例编号」不是有效编号，未纳入检查：${report.skippedIds.slice(0, 10).join('、')}`);
    lines.push('   请为每条用例填写唯一编号（如 TC-模块-序号），否则这些用例等于没被检查。');
  }

  if (report.repairs?.length) {
    lines.push('');
    lines.push(`12. 已由系统自动修复的占位输入（${report.repairs.length} 处，无需再处理，仅供核对）：`);
    for (const r of report.repairs.slice(0, 10)) {
      lines.push(`   - ${r.caseId} ${r.field}: ${r.from} → ${r.to}`);
    }
  }

  // 13/14：确定性反编造（2026-11-25）
  // 这两类以前只由审核 LLM 主观提出、作为建议放行；现在会直接阻断交付，
  // 所以必须在修复指令里写清楚「错在哪、怎么改」，否则模型无从下手。
  const fab = report.fabrication;
  /**
   * 模板残留（2026-12-01）
   *
   * 实测任务 9d76ceeb：审核判出 3 条模板占位（「操作操作」）+ 4 条电商/前端残留
   * （SOLD_OUT/readyState/pageNum），但门禁的修复指令里没提这一类，
   * 模型不知道要改，于是一轮轮重写都改不掉。
   */
  const residue = (report.fabrication && Array.isArray(report.fabrication.templateResidueViolations))
    ? report.fabrication.templateResidueViolations
    : [];
  if (residue.length) {
    lines.push('');
    lines.push(`16. 含模板残留（${residue.length} 条）：以下用例里有不属于本需求的模板词或残缺串。`);
    for (const v of residue.slice(0, maxList)) {
      lines.push(`   - ${v.detail}`);
    }
    lines.push('   改法：');
    lines.push('   - 电商类词（SOLD_OUT/库存/超卖/优惠券/购物车）→ 换成该接口实际定义的业务状态或码值；');
    lines.push('   - 长连接类词（readyState/EventSource/SSE）→ 本需求无长连接时直接删除该断言；');
    lines.push('   - 分页类词（pageNum/pageSize）→ 本需求无分页时删除，或改成需求定义的字段名；');
    lines.push('   - 残缺重复串（如「操作操作」）→ 修正为正常表述（如「操作」）。');
  }

  if (fab?.quantityIssues?.length) {
    lines.push('');
    lines.push(`13. 数量自相矛盾（${fab.quantityIssues.length} 处）：文中声明的数量与实际列举不符，必须改成一致。`);
    for (const q of fab.quantityIssues.slice(0, 15)) {
      lines.push(`   - ${q.detail}`);
    }
    lines.push('   要么改声明的数量，要么补齐/删减列举项；不确定时以原始需求为准，需求没写数量就不要写具体数字。');
  }
  if (fab?.inventionPass === false) {
    lines.push('');
    lines.push(`14. 引用了原始需求中不存在的标识符（${fab.inventedIdentifiers.length} 个，占全部标识符的 ${(fab.inventedRatio * 100).toFixed(0)}%）：`);
    lines.push(`   ${fab.inventedIdentifiers.join('、')}`);
    lines.push('   这些接口路径 / 字段名 / 表名 / 状态枚举在原始需求里都找不到。请逐项核实：');
    lines.push('   - 原文确实存在的 → 改为原文的准确写法；');
    lines.push('   - 原文没有但业务上必要的 → 明确标注「（建议新增，原文未定义）」，不要当作既有事实描述；');
    lines.push('   - 完全臆测的 → 直接删除，不要为了让用例看起来完整而编造接口或状态机。');
  }
  if (fab?.constraintPass === false) {
    lines.push('');
    lines.push(`15. 数值约束在需求中无依据（${fab.unsupportedConstraints}/${fab.constraintRows} 条，占 ${(fab.constraintRatio * 100).toFixed(0)}%）：`);
    lines.push('   以下约束里的数字在原始需求中找不到出处，却被当成需求事实写进了用例：');
    for (const s2 of (fab.constraintSamples || []).slice(0, 8)) {
      lines.push(`   - ${s2}`);
    }
    lines.push('   两种改法，选其一：');
    lines.push('   - **有真实依据**：把约束改成需求原文写明的值（如原文写了 64 位就写 64，不要写 255）；');
    lines.push('   - **需求未定义**：保留边界用例是合理的，但必须在交付物开头加一句类别级说明，');
    lines.push('     例如「以下用例中的字段长度约束（0~255）原文未定义，为构造边界用例的假设值，待需求方确认」。');
    lines.push('   注意：只在某条用例里写「该字段长度原文未定义」不算——那是单条说明，不能覆盖整批约束。');
  }

  lines.push('');
  lines.push('请只针对上述问题修改，保持其余用例不变；不要新增与问题无关的内容。');
  return lines.join('\n');
}

/**
 * 应用自动修复：把能修的占位输入替换回交付物文本
 * @param {string} text
 * @returns {{ text: string, applied: number }}
 */
export function applyInputRepairs(text) {
  const lines = String(text || '').split('\n');
  let applied = 0;
  const out = lines.map((line) => {
    if (!/^\s*\|/.test(line)) return line;
    const cells = line.trim().replace(/^\||\|$/g, '').split('|');
    // 上下文取同行全部内容（用例名/输入/步骤/预期都在里面），
    // 用整行判断「这是不是长度边界用例」，比只看输入单元格可靠
    const rowContext = cells.join(' ');
    let changed = false;
    for (let i = 0; i < cells.length; i += 1) {
      const cell = cells[i];
      if (!/[A-Za-z_\u4e00-\u9fa5][\w\u4e00-\u9fa5.]*\s*=/.test(cell)) continue;
      const rep = repairPlaceholderInput(cell, rowContext);
      if (rep.repaired && !PLACEHOLDER_PATTERNS.some((p) => p.re.test(rep.input))) {
        cells[i] = rep.input;
        changed = true;
        applied += 1;
      }
    }
    if (!changed) return line;
    return `| ${cells.map((c) => c.trim()).join(' | ')} |`;
  });
  return { text: out.join('\n'), applied };
}

/**
 * 确定性修正「成功断言用了原文定义为失败的码」（2026-12-09）
 *
 * 生产任务 5fc4d268：92 条「业务成功码 resultcode=103101」，原文 103101=错误的请求签名。
 * 只改用例表格行里**成功码口径**引用的那个码：
 *   · `业务成功码 resultcode=103101` → `业务成功码 resultcode=103000`
 *   · `resultcode 不等于成功码 103101` → `… 103000`（「不等于」保留，语义仍成立）
 * 没有可信成功码时不改（宁可不改也不编）。
 */
export function applySuccessCodeRepair(text, reqContext = {}) {
  const codeTable = (reqContext && reqContext.codeTable) || {};
  const success = reqContext && reqContext.successCode && reqContext.successCode.code;
  if (!success || !Object.keys(codeTable).length) return { text: String(text || ''), applied: 0 };
  let applied = 0;
  const out = String(text || '').split('\n').map((line) => {
    if (!/^\s*\|/.test(line)) return line;
    if (!/(?:成功码|业务成功码|成功返回码)/.test(line)) return line;
    return line.replace(SUCCESS_CODE_MENTION, (whole, code) => {
      if (code === success) return whole;
      const desc = codeTable[code];
      if (!desc || !CODE_DESC_FAILS.test(String(desc))) return whole;
      applied += 1;
      return whole.replace(code, success);
    });
  });
  return { text: out.join('\n'), applied };
}

/**
 * 确定性修正「引用了原文不存在的接口路径」（2026-12-09）
 *
 * 生产任务 5fc4d268：8 条前置写「接口 /130/145/147/153/155 已部署且可访问」。
 * 修法：按同一行步骤里出现的真实接口（known paths）替换；
 * 整行没有真实接口时，用原文第一个接口兜底；一个都没有就删掉该短语。
 */
export function applyPhantomEndpointRepair(text, endpoints = []) {
  const knownPaths = (Array.isArray(endpoints) ? endpoints : [])
    .map((e) => (typeof e === 'string' ? e : (e && e.path)))
    .filter(Boolean);
  if (!knownPaths.length) return { text: String(text || ''), applied: 0 };
  let applied = 0;
  const out = String(text || '').split('\n').map((line) => {
    if (!/^\s*\|/.test(line)) return line;
    const tokens = collectPathTokens(line);
    if (!tokens.length) return line;
    const numeric = tokens.filter((t) => NUMERIC_PATH_RE.test(t));
    // 非数字的未知路径只在「接口 <path> 已部署」这种前置写法里才替换，
    // 避免把步骤里引用的外部地址（其它系统的 /openapi/xxx）误改成本系统的接口
    const unknown = tokens.filter((t) => {
      if (NUMERIC_PATH_RE.test(t) || isKnownPath(t, knownPaths)) return false;
      const escaped = t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return new RegExp(`接口\\s*${escaped}\\s*已部署`).test(line);
    });
    const bad = [...new Set([...numeric, ...unknown])];
    if (!bad.length) return line;
    // 同一行里已经出现的真实接口（步骤里那个）优先，否则用第一个
    const own = tokens.find((t) => isKnownPath(t, knownPaths)) || knownPaths[0];
    let next = line;
    for (const b of bad) {
      const escaped = b.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      // 前置里的「接口 <bad> 已部署且可访问；」整句换成真实接口
      next = next.replace(new RegExp(`接口\\s*${escaped}\\s*已部署且可访问[；;]?`, 'g'), `接口 ${own} 已部署且可访问；`);
      // 其余位置只替换 token 本身
      next = next.split(b).join(own);
    }
    if (next !== line) applied += 1;
    return next;
  });
  return { text: out.join('\n'), applied };
}

/** 从整行文字推断层级（确定性，不猜业务语义） */
function inferLayerFromRow(rowText) {  const t = String(rowText || '');
  // 异常优先：负向词最多，先判它避免「异常流程正常返回」这类被算成正常
  if (/异常|非法|失败|拒绝|越权|超时|断网|重复提交|幂等|错误|无效|不合法|缺省|乱序|被拦截/.test(t)) return '异常';
  if (/边界|临界|最大|最小|超长|过短|上限|下限|max|min|极限|\d+\s*位/.test(t)) return '边界';
  return '正常';
}

/**
 * 确定性修正「同一用例内三处数据不一致」（2026-12-10）
 *
 * 生产 5fc4d268 四轮审核都在点同一件事：
 *   「TC-001/002/003/… 前置写 clientId=CID139MAIL0001，步骤 Header 改 C139APP001，
 *     签名密钥随之不同，无法直接执行」
 * 门禁早已判出（checkCaseDataConsistency 61 条），但**只判不修**：
 * 外科式修复要模型逐条改两列，8 条一批，几百条要几十轮，且模型经常把值改反。
 * 这是纯机械问题——输入数据列是「本用例的准绳」，把前置/步骤里同字段的值
 * 统一成输入列那个即可。
 *
 * 只在「该字段在输入数据列有且仅有一个值」时动手（多值说明是不确定/参数化写法，
 * 强行统一会改坏）；逐请求字段（traceId/sign/timestamp）不动，它们本来就该不同。
 *
 * @param {string} text
 * @returns {{ text:string, applied:number }}
 */
export function applyDataConsistencyRepair(text) {
  const src = String(text || '');
  const lines = src.split('\n');
  const PER_REQUEST_FIELD = /^(?:traceid|requestid|reqid|nonce|sign|signature|timestamp|ts|servertime|service_time)$/i;

  // 定位表头，拿到列索引
  const headerIdx = lines.findIndex((l) => /^\s*\|/.test(l) && /用例编号/.test(l) && /输入数据/.test(l));
  if (headerIdx < 0) return { text: src, applied: 0 };
  const header = lines[headerIdx].trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
  const headerMap = mapHeader(header);
  const iPre = headerMap.precondition;
  const iInput = headerMap.input;
  const iSteps = headerMap.steps;
  const iId = headerMap.id;
  if (iInput === undefined || (iPre === undefined && iSteps === undefined)) {
    return { text: src, applied: 0 };
  }

  // 单行解析：抽「字段=值」（与 checkCaseDataConsistency 同口径，但要保留字面值）
  const fieldValues = (cell) => {
    const out = new Map();
    // 分组前缀先剥掉（与 checkCaseDataConsistency 同修法，见那边注释）
    const s = String(cell || '')
      .replace(/\b(?:Header|Headers|Body|Query|Path|Cookie|响应体|请求头|请求体|入参|出参)\s*[:：]/gi, ' ');
    // `Header: clientId=xxx` 会把键名捕获成 Header（值 clientId 又被下一轮吞掉），
    // 值后禁止紧跟 =/: 即可避免（2026-12-10，与 checkCaseDataConsistency 同修法）
    for (const m of s.matchAll(/([A-Za-z_\u4e00-\u9fa5][\w\u4e00-\u9fa5]{1,24})\s*[=:：]\s*["“']?([A-Za-z0-9_\-]{3,40})["”']?(?![=:：])/g)) {
      if (!/\d/.test(m[2])) continue;
      if (/^[A-Za-z]{1,6}\d{1,3}$/.test(m[2])) continue;      // 变量名
      if (/^(?:true|false|null|undefined)$/i.test(m[2])) continue;
      const f = m[1].replace(/^(?:传|传入|传递|设置|置为|取|使用|携带|带上|修改为|改为|填|填写|输入|发送|提交|请求)/, '')
        .replace(/[_\-\s]/g, '')          // 与 checkCaseDataConsistency 同口径
        .toLowerCase();
      if (!out.has(f)) out.set(f, new Set());
      out.get(f).add(m[2]);
    }
    return out;
  };

  let applied = 0;
  let i = headerIdx + 2;
  while (i < lines.length) {
    if (!/^\s*\|/.test(lines[i])) { i += 1; continue; }
    const cells = lines[i].trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
    if (/^[-:\s|]+$/.test(cells.join(''))) { i += 1; continue; }
    if (cells.length < header.length - 1) { i += 1; continue; }

    const inputVals = fieldValues(cells[iInput]);
    // 前置/步骤里的值也收一份：输入列没写这个字段时（TC-004 的 clientId
    // 只出现在前置与步骤里），要能拿另外两处当准绳回溯，否则这条永远修不掉。
    const preVals = iPre !== undefined ? fieldValues(cells[iPre]) : new Map();
    const stepVals = iSteps !== undefined ? fieldValues(cells[iSteps]) : new Map();

    // 合并：字段 → 各来源的取值集合
    const allFields = new Map();
    const mergeInto = (src, name) => {
      for (const [f, vals] of src) {
        if (!allFields.has(f)) allFields.set(f, []);
        allFields.get(f).push({ name, vals: [...vals] });
      }
    };
    mergeInto(inputVals, 'input');
    mergeInto(preVals, 'pre');
    mergeInto(stepVals, 'steps');
    if (!allFields.size) { i += 1; continue; }

    let rowChanged = false;
    for (const [field, holders] of allFields) {
      if (PER_REQUEST_FIELD.test(field)) continue;
      /**
       * 选准绳（2026-12-10）
       *
       * 优先输入数据列（它是「本用例的测试数据」）；输入列没写这个字段时，
       * 用出现次数最多的那个值（多数派）—— 少数派才是笔误。
       * 两个值各出现一次时无从判断，跳过（宁可漏修，不改坏）。
       */
      const inputHolder = holders.find((h) => h.name === 'input' && h.vals.length === 1);
      let canonical = '';
      if (inputHolder) canonical = inputHolder.vals[0];
      else {
        const freq = new Map();
        for (const h of holders) for (const v of h.vals) freq.set(v, (freq.get(v) || 0) + 1);
        const sorted = [...freq.entries()].sort((a, b) => b[1] - a[1]);
        if (sorted.length >= 2 && sorted[0][1] > sorted[1][1]) canonical = sorted[0][0];
        // 平票（各出现一次）：用前置条件的值。前置描述的是用例执行时的状态，
        // 步骤必须在这个状态下操作；两处各说一个值时以后者为准更符合语义。
        if (!canonical) {
          const preHolder = holders.find((h) => h.name === 'pre' && h.vals.length === 1);
          if (preHolder) canonical = preHolder.vals[0];
        }
      }
      if (!canonical) continue;
      /**
       * 替换用的键名正则必须覆盖**原文的写法**，而不是归一化后的写法（2026-12-10）
       *
       * bug：field 是归一化后的 `clawuid`（去了下划线），而原文写的是 `claw_uid`，
       * 正则匹配不上 → 该字段被跳过；接着轮到字段 `uid`，它用 `uid\s*[=:：]`
       * 匹配到了 `claw_uid=2024…` 里的 `uid=2024…`，于是把 clawUid 的值
       * 换成了 uid 的值（U10086），自己制造了一条不一致。
       *
       * 修法：① 把 field 拆回「字母段」用 [_-]? 连接，可匹配 claw_uid / clawUid / clawuid；
       * ② 左边界用「非字母数字下划线」，`uid=…` 不会命中 `claw_uid=…`；
       * ③ 右边界同样要求非字母数字，避免 key 前缀命中（`uid` 命中 `uid_hash`）。
       */
      const fieldPattern = field.split(/(?=[A-Z])|(?<=[a-z])(?=[0-9])/)
        .filter(Boolean)
        .map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
        .join('[_\\-]?');
      const re = new RegExp(
        `(?<![A-Za-z0-9_\\-])(${fieldPattern}\\s*[=:：]\\s*["“']?)([A-Za-z0-9_\\-]{3,40})`,
        'gi',
      );
      // 前置条件与执行步骤里的同字段值替换成准绳
      for (const ci of [iPre, iSteps]) {
        if (ci === undefined || ci === iInput) continue;
        const before = cells[ci];
        if (!before) continue;
        const after = before.replace(re, (whole, head, val) => {
          if (val === canonical) return whole;
          if (/^[A-Za-z]{1,6}\d{1,3}$/.test(val)) return whole;   // 变量名不动
          return `${head}${canonical}`;
        });
        if (after !== before) { cells[ci] = after; rowChanged = true; }
      }
    }
    if (rowChanged) {
      applied += 1;
      lines[i] = `| ${cells.join(' | ')} |`;
    }
    i += 1;
  }
  return { text: lines.join('\n'), applied };
}

/**
 * 确定性替换泛指账号代号（「账号 A 登录…」→ 具体手机号）
 *
 * 实测任务 a547493f：46 条系统生成的 DC 用例全部写「用测试账号 A 登录活动页」，
 * 门禁判 placeholderAccount，但这些行是**系统自己补的**——模型改不了，
 * 外科式修复也只让模型回「执行步骤+输入数据」，改完下一轮还是同一句。
 *
 * 判据是机械的（账号 + 单个大写字母），修复也应当是机械的：
 * 换成一个可直接使用的手机号与状态描述。按行序轮换号码，
 * 避免所有行共用一个号码反而制造「同输入相反预期」。
 *
 * 只替换「账号/用户/测试账号 + 空格 + 单个大写字母（后面紧跟中文/标点/结尾）」，
 * 「账号A类」这类分类表述不动。
 *
 * @param {string} text
 * @returns {{ text:string, replaced:number }}
 */
export function applyGenericAccountRepair(text) {
  const src = String(text || '');
  const ACCOUNTS = ['13800138000', '13900139000', '13700137000'];
  let replaced = 0;
  const lines = src.split('\n');
  const out = lines.map((line, idx) => {
    if (!GENERIC_ACCOUNT_PLACEHOLDER.test(line)) return line;
    let changed = false;
    // 同一行里的 A/B/C 依次映射到不同号码，保留「多条用例需要不同账号」的语义
    const next = line.replace(
      /(?:账号|用户|测试账号|测试用户|测试账户)(\s*)([A-Z])(?![\u4e00-\u9fa5A-Za-z0-9])/g,
      (m, sp, letter) => {
        const i = ((letter.charCodeAt(0) - 65) + idx) % ACCOUNTS.length;
        changed = true;
        return `测试账号 ${ACCOUNTS[i]}`;
      },
    );
    if (!changed) return line;
    replaced += 1;
    return next;
  });
  return { text: out.join('\n'), replaced };
}

/**
 * 确定性折叠「残缺重复串」（「领取领取」→「领取」）
 *
 * 实测任务 c80c0a69：DC-041/DC-045 的用例名与输入列写
 * 「状态迁移-待领取→已完成(点击待领取领取奖励)」「触发事件 点击待领取领取奖励」。
 * 来源是模型把「点击【待领取】」和「领取奖励」两个短语拼成了 `点击待领取` + `领取奖励`，
 * 叠出一个「领取领取」。门禁判 templateResidue（残缺重复串），整份交付物 99.6% 可用
 * 却因这 2 条不过——而这是**机械可修**的书写错误，不该消耗模型重试轮次。
 *
 * 折叠规则与判据保持一致：两个汉字重复即折叠为一，
 * 但排除「一对/一步/一个/一次/一起…」这类本来正确的叠用。
 *
 * @param {string} text
 * @returns {{ text: string, repaired: number }}
 */
/**
 * 确定性替换异域模板词（2026-12-10）
 *
 * 现场：生产任务 0b17c7fc 的 PF-002/NW-004/CP-003 分别残留
 * 「业务码 SOLD_OUT」「EventSource readyState=1」「text/event-stream」，
 * 而需求（云朵中心签到/AI豆）里没有任何电商或长连接。
 *
 * 生成端已修（dimension-cases.js 的 deforeignize 加严），但那只对**新生成**生效；
 * 已落盘/正在重试的交付物仍带着这些词，门禁每轮判 templateResidue，模型又改不动
 * （它不知道这几个词的来源），只能整份重生成。这是纯词替换，确定性修掉即可。
 *
 * 只在需求本身没有该领域特征时替换（reqContext.hasCommerce/hasStreaming 为假），
 * 真做电商/长连接的需求不受影响。
 *
 * @param {string} text
 * @param {Object} [reqContext]
 * @returns {{ text:string, replaced:number }}
 */
/**
 * 确定性移除「原文没要求的环境兼容用例」并在豁免声明里登记（2026-12-14）
 *
 * 背景：黑盒 9 法的正交试验已按适用性过滤（design-methods.js genOrthogonal），
 * 但模型仍会自己写一批「⑨ 兼容性 / 正交试验」TC 用例 —— 实测登录需求 33 条，
 * 内容正是审核点名的「Safari 17 × Windows 11」这类需求外环境组合。
 *
 * 这是纯机械判断：原文没提兼容/多端/浏览器/机型，就不该有 ⑨ 兼容性 用例。
 * 机械判据就用机械修法（与 applyTemplateResidueRepair 同口径）：
 *   · 删掉 ⑨ 兼容性 的用例行；
 *   · 在交付物的「## 豁免声明」表里登记该维度不适用，避免门禁判「缺维度」。
 *
 * 原文明确要求兼容时**完全不动**（宁可多测，不可漏测）。
 *
 * @param {string} text - 交付物正文
 * @param {string} requirementText - 原始需求
 * @returns {{text:string, removed:number, waived:boolean, applied:number}}
 */
/**
 * 原文是否明确要求「多端 / 多浏览器 / 多分辨率」这类**环境兼容**（2026-12-14 修）
 *
 * 旧判据是裸 `/兼容/`——实测被套话误命中：
 *   「分析范围：功能 / 接口 / 兼容性 / 安全 / 埋点」
 *   「NFR-002 | 兼容性 | 版本差异化展示…」
 * 于是 `applyCompatCaseRepair` 以为「需求要兼容」，把整批浏览器/分辨率环境用例
 * 一条都不删（066d105a 13 条环境矩阵就是这样留下来的）。
 *
 * 现在要求「兼容/适配」后面必须跟**环境对象**（浏览器/机型/分辨率/Android/iOS…），
 * 或直接出现「多端/多浏览器/多机型/浏览器兼容」这类短语。
 */
export function wantsEnvCompat(requirementText) {
  const t = String(requirementText || '');
  return /(?:兼容|适配)[^。；;\n]{0,24}(?:浏览器|机型|分辨率|Android|iOS|Chrome|Safari|Firefox|Edge|设备|WebView|平台|客户端|终端)|多端|多浏览器|多机型|机型矩阵|多分辨率|分辨率适配|浏览器兼容|(?:Android|iOS)\s*[与和/、,]\s*(?:Android|iOS)/i.test(t);
}

/**
 * 原文是否要求「版本兼容 / 版本差异」（2026-12-14）
 *
 * 与「环境兼容」分开判：066d105a 的 NFR-002「版本差异化展示（APP13.4.2/13.4.3）」
 * 是真实的兼容需求 —— 对应的「多版本客户端差异化展示」「版本号枚举」用例应保留；
 * 而它没有要求多浏览器 / 多分辨率，那些环境矩阵用例属于需求外。
 */
export function wantsVersionCompat(requirementText) {
  const t = String(requirementText || '');
  return /版本差异|多版本|版本兼容|低版本兼容|版本号(?:入参|枚举)?[^。；;\n]{0,12}(?:枚举|边界|校验)|APP\s*\d+\.\d+(?:\.\d+)?/i.test(t);
}

/**
 * 清理被删用例的悬空引用（2026-12-15）
 *
 * 兼容性用例被确定性删掉之后，交付物前半部（模型写的）还在引用它们：
 *   覆盖分析表 `TC-070、TC-071`、维度覆盖矩阵「⑨ 兼容性 | … TC-070」、
 *   设计方法矩阵「正交试验法 | 3 | TC-070、TC-071、TC-073」、用例统计里的计数。
 * 实测 a6f6012d 因此被判「覆盖分析引用了不存在的用例：TC-070,TC-071,TC-072」，
 * 审核也点「豁免声明称兼容性已移除，矩阵仍声称覆盖 5 条」。
 *
 * 做法：把所有 `TC-xxx` 引用里属于 removedIds 的拿掉；括号/逗号/顿号清理干净。
 * 拿掉后某格只剩「已覆盖」没编号的，改成「部分覆盖（兼容性用例已移除）」。
 * 只做文本层清理，**不动**用例清单本身。
 *
 * @param {string} text
 * @param {string[]} removedIds
 * @returns {string}
 */
/**
 * 去掉预期结果里的「状态码区间多选」（2026-12-15）
 *
 * 门禁把「4xx 或 2xx」判为二义（inspectAssertionAmbiguity：状态码区间多选）。
 * 实测 066d105a 的 DC-006/DC-008 两条就是这种写法，导致可用率掉 2 条、
 * 三审每轮都点名。这是纯机械表达：同一句里既有 4xx 又有 2xx 的期望。
 *
 * 处理口径（按层级定方向）：
 *   · 异常层（预期被拒）→ 去掉成功分支，保留 4xx 判据；
 *   · 其他层 → 去掉失败分支。
 * 另外把「4xx 状态码或业务错误码」收敛成「4xx 状态码」。
 * 只有改完能通过 inspectAssertion 才采纳（不改坏原本就对的句子）。
 *
 * @param {string} text - 交付物正文
 * @returns {{text:string, applied:number}}
 */
export function applyAmbiguousRangeRepair(text) {
  const src = String(text || '');
  const lines = src.split('\n');
  const headerIdx = lines.findIndex((l) => /^\|\s*用例编号\s*\|/.test(l));
  if (headerIdx < 0) return { text: src, applied: 0 };
  const headerCells = lines[headerIdx].split('|').map((c) => c.trim());
  const expCol = headerCells.findIndex((c) => /^预期结果/.test(c));
  const layerCol = headerCells.findIndex((c) => /^层级/.test(c));
  if (expCol < 1) return { text: src, applied: 0 };

  let applied = 0;
  for (let i = headerIdx + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (!/^\|\s*[A-Za-z][\w-]*-\d+\s*\|/.test(line)) continue;
    const cells = line.split('|').map((c) => c.trim());
    const exp = cells[expCol] || '';
    // 只在同时出现 2xx 与 4xx 时处理（其他区间多选不归这里）
    if (!/\b4xx\b/.test(exp) || !/\b2xx\b/.test(exp)) continue;
    const layer = layerCol >= 0 ? String(cells[layerCol] || '') : '';
    const rejectSide = /异常/.test(layer);
    let fixed = exp;
    // ① 「4xx 状态码或业务错误码」→ 「4xx 状态码」
    fixed = fixed.replace(/([1-5]xx\s*状态码)\s*或\s*(?:业务)?(?:错误码|失败码)/g, '$1');
    // ② 括号里的「（或…）」备选分支去掉
    fixed = fixed.replace(/[（(]\s*或[^）)]*[）)]/g, '');
    if (rejectSide) {
      // ③ 异常层：去掉「，或返回 2xx …」这一路成功分支（到分号/句号为止）
      fixed = fixed.replace(/[，,；;]?\s*或\s*(?:按[^，。；;]*)?返回?\s*2xx[^；;。]*/g, '');
    } else {
      // 正常/边界层：去掉 4xx 那一路，保留 2xx
      fixed = fixed.replace(/\b4xx\b[^。；;，,]*?[，,]?\s*或\s*/g, '');
    }
    // ④ 残留 2xx → 中性「成功状态」（不再与 4xx 并列成多选）
    fixed = fixed.replace(/[（(]\s*返回?\s*2xx\s*[）)]/g, '（成功）');
    fixed = fixed.replace(/\b返回\s*2xx\b/g, '返回成功状态');
    fixed = fixed.replace(/\b2xx\b/g, '成功状态');
    if (fixed === exp) continue;
    // 只在改完确实可判定时采纳
    const beforeV = inspectAssertion(exp, {}).verifiable;
    const afterV = inspectAssertion(fixed, {}).verifiable;
    if (!beforeV && afterV) {
      cells[expCol] = fixed.replace(/\|/g, '\\|');
      lines[i] = `| ${cells.join(' | ')} |`;
      applied += 1;
    }
  }
  return { text: lines.join('\n'), applied };
}

export function dropDanglingCaseRefs(text, removedIds) {
  const ids = new Set((Array.isArray(removedIds) ? removedIds : []).map((x) => String(x || '').trim().toUpperCase()).filter(Boolean));
  if (!ids.size) return String(text || '');
  const isRemoved = (tok) => ids.has(String(tok || '').trim().toUpperCase());
  /**
   * 删除被移除用例后，单元格里的引用要清干净（2026-12-18 修）
   *
   * 旧实现只删完整的 `TC-xxx` 文本，留下了三类残渣，实测 d7f810e5 被审核判
   * coverage/format major：
   *   · 范围引用 `TC-072~TC-083` → 只剩 `~`
   *   · 省了前缀的 `079,080` / `073,074`（模型写覆盖表时省 TC-）→ 原样残留
   *   · 单个引用删完单元格空白，变成 `| |` 却没标「部分覆盖」
   * 处理顺序：先展开范围、再删编号、再清理无前缀编号、最后规范状态与分隔符。
   */
  // 只展开「区间里包含被移除编号」的范围引用；正常范围（如 TC-021~TC-040）
  // 保持原样，否则会把全表的范围引用都改写成逗号长串（2026-12-18）。
  const expandRange = (line) => line.replace(/TC-(\d+)\s*[~～\-—至]\s*(?:TC-)?(\d+)/gi, (m, a, b) => {
    const lo = Number(a); const hi = Number(b);
    if (!Number.isFinite(lo) || !Number.isFinite(hi) || hi < lo || hi - lo > 2000) return m;
    let hit = false;
    for (let i = lo; i <= hi; i += 1) {
      if (isRemoved(`TC-${String(i).padStart(3, '0')}`)) { hit = true; break; }
    }
    if (!hit) return m;
    const kept = [];
    for (let i = lo; i <= hi; i += 1) {
      const tok = `TC-${String(i).padStart(3, '0')}`;
      if (!isRemoved(tok)) kept.push(tok);
    }
    return kept.join(',');
  });
  let bareTouched = false;
  const cleanNumberList = (cell) => {
    // 无前缀数字编号只在「覆盖用例/对应用例」这类列表语境里清（含英文逗号）
    let v = String(cell || '');
    v = v.replace(/(^|[、,，;\s])(\d{2,4})(?=\s*(?:[、,，,;]|\||$))/g, (m, pre, num) => {
      const tok = `TC-${String(Number(num)).padStart(3, '0')}`;
      if (!isRemoved(tok)) return m;
      bareTouched = true;
      return pre;
    });
    return v;
  };
  const out = [];
  for (const rawLine of String(text || '').split('\n')) {
    // 只处理「引用已删编号」的行。
    // 跳过**用例行本身**（首列是 TC-/DC-/UD- 等编号），它们的正文不动；
    // 注意不能用宽泛的 `[A-Za-z]*-\d+` —— 覆盖分析的行首是 FR-015，
    // 会被当成「用例行」跳过，导致覆盖表里的悬空引用清不掉（实测踩到）。
    if (!/TC-[A-Za-z0-9]+/.test(rawLine)
        || /^\|\s*(?:TC|DC|UD|DD|PD|OD|SD|PF|NW|TM|CP|IT)-[A-Za-z0-9]+\s*\|/.test(rawLine)) {
      // 非覆盖表行也可能有「~」「已由 ~」这类残渣：只做无前缀数字清理前先判是否覆盖行
      if (/^\|\s*(?:FR|NFR|API|REQ|UC)-\d+\s*\|/.test(rawLine)) {
        bareTouched = false;
        const expanded0 = expandRange(rawLine);
        const line0 = cleanNumberList(expanded0);
        if (expanded0 !== rawLine || bareTouched) out.push(cleanReferenceRow(line0, isRemoved));
        else out.push(rawLine);
      } else {
        out.push(rawLine);
      }
      continue;
    }
    const lineExpanded = expandRange(rawLine);
    bareTouched = false;
    let l = cleanNumberList(lineExpanded);
    let touched = lineExpanded !== rawLine || bareTouched;
    l = l.replace(/TC-[A-Za-z0-9]+/g, (m) => {
      if (!isRemoved(m)) return m;
      touched = true;
      return '';
    });
    if (!touched) { out.push(rawLine); continue; }
    out.push(cleanReferenceRow(l, isRemoved));
  }
  // 全文残留的占位「~」：范围被删空、或「已由 ~ 补齐」这类句子
  return out.join('\n')
    .replace(/已由\s*~\s*补齐/g, '因原文未要求兼容性，已移除相关兼容性用例')
    .replace(/——\s*~\s*(?=[，,。；;]|$)/gm, '——（已移除）')
    .replace(/：\s*~\s*(?=[，,。；;]|$)/gm, '：—（已移除）')
    .replace(/\|\s*~\s*\|/g, '| —（已移除） |')
    .replace(/\s+~\s*，/g, ' （已移除），');

  function cleanReferenceRow(line) {
    // 把一处「TC-x」「TC-y」删空后的残渣规整为可读表格
    let l = line;
    l = l.replace(/[、,，]\s*(?=[、,，])/g, '')
      .replace(/[、,，]\s*(?=\|)/g, ' ')
      .replace(/(\|\s*)[、,，]+\s*/g, '$1')
      .replace(/[、,，]\s*\|/g, ' |')
      .replace(/(\|\s*)[、,，]+\s*(?=\|)/g, '$1')
      .replace(/\(\s*[、,，\s]*\)/g, '')
      .replace(/\(\s*[、,，\s]*/g, '(')
      .replace(/\s{2,}/g, ' ')
      .replace(/\s+\|/g, ' |')
      .replace(/\|\s*\|/g, '| |');
    // 覆盖表（| FR-xxx | 覆盖用例 | 状态 |）：用例列被清空时明确标出，不留空单元格
    l = l.replace(/^(\|\s*(?:(?:FR|NFR|API|REQ|UC)-\d+|\d+)\s*\|)\s*\|\s*(部分覆盖|已覆盖|覆盖|未覆盖)?([^|]*)\|\s*$/,
      (m, pre, status, tail) => {
        if (status === '未覆盖') return `${pre} — | 未覆盖${tail}|`;
        const t = String(tail || '').replace(/^（相关用例已移除）/, '');
        return `${pre} —（相关用例已移除） | ${status === '已覆盖' || status === '覆盖' ? '部分覆盖' : (status || '部分覆盖')}${t || (status ? '' : '（相关用例已移除）')} |`;
      });
    return l;
  }
}

export function applyCompatCaseRepair(text, requirementText) {
  const src = String(text || '');
  const req = String(requirementText || '');
  if (!req.trim() || wantsEnvCompat(req)) {
    return { text: src, removed: 0, waived: false, applied: 0 };
  }
  const versionWanted = wantsVersionCompat(req);

  const lines = src.split('\n');
  // 按表头定位「维度」列的下标（不同交付物列序可能不同）
  const headerIdx = lines.findIndex((l) => /^\|\s*用例编号\s*\|/.test(l));
  if (headerIdx < 0) return { text: src, removed: 0, waived: false, applied: 0 };
  const headerCells = lines[headerIdx].split('|').map((c) => c.trim());
  const dimCol = headerCells.findIndex((c) => /^维度/.test(c));
  if (dimCol < 1) return { text: src, removed: 0, waived: false, applied: 0 };

  /**
   * 「环境矩阵」的强特征（2026-12-15 收紧）
   *
   * 原来把裸「设备」「机型」也算环境类，结果 NFR-002 的版本差异用例
   * （「分别在 3 台设备安装 APP13.4.1/13.4.2/13.4.3」）被当成环境矩阵删掉 ——
   * 它是原文明确要求的版本兼容，删了之后兼容性维只剩异常层、dimensionPass 不过。
   * 「设备」只在版本场景里出现时不算环境矩阵；浏览器/分辨率/WebView/端类型才是。
   */
  const ENV_TYPE = /浏览器|分辨率|WebView|Windows|macOS|PC ?端|Chrome|Safari|Edge|Firefox|多标签|长连接|平板|缩放|Android|iOS/i;
  // 是否讲的是「版本差异」（版本号 / 多版本 / 13.4.2 …）
  const VER_TYPE = /版本号|版本差异|多版本|客户端版本|低版本|\d+\.\d+\.\d+/;

  const rowRe = /^\|\s*[A-Za-z][\w-]*-\d+\s*\|/;
  const kept = [];
  let removed = 0;
  let keptCompat = 0;
  let removedIds = [];
  for (const line of lines) {
    if (rowRe.test(line)) {
      const cells = line.split('|').map((c) => c.trim());
      const dim = cells[dimCol] || '';
      if (/⑨\s*兼容性|兼容性\s*\/\s*正交/.test(dim)) {
        const blob = cells.join(' ');
        // 原文要版本兼容、这条讲的是版本差异（且不是环境矩阵）→ 保留
        if (versionWanted && VER_TYPE.test(blob) && !ENV_TYPE.test(blob)) {
          keptCompat += 1;
          kept.push(line);
          continue;
        }
        removed += 1;
        removedIds.push(String(cells[1] || '').trim());
        continue;
      }
    }
    kept.push(line);
  }
  if (!removed) return { text: src, removed: 0, waived: false, applied: 0 };
  // 还有版本兼容类代码活着 → 维度仍然适用，不能登记「维度不适用」的豁免
  const addWaiver = keptCompat === 0;

  // 在「## 豁免声明」表里登记 ⑨ 兼容性（仅当没有任何版本兼容用例存活时）
  if (!addWaiver) {
    return {
      text: dropDanglingCaseRefs(kept.join('\n'), removedIds), removed, waived: false, applied: 1, removedIds, keptCompat,
    };
  }
  const WAIVER_ROW = '| ⑨ 兼容性 | 原文未要求多端/多浏览器兼容，兼容性用例属需求外内容，已移除 | 本轮不做该维度验证；建议需求方补充兼容范围后追加 |';
  const WAIVER_HEAD = ['## 豁免声明', '| 维度 | 不适用原因 | 风险影响 |', '| --- | --- | --- |'];
  const out = kept.join('\n');
  const secIdx = out.split('\n').findIndex((l) => /^#{1,6}\s*豁免声明/.test(l.trim()));
  let finalText;
  if (secIdx >= 0) {
    const arr = out.split('\n');
    // 找该节内的表格结束位置（连续 | 行 的最后一行）
    let lastTableLine = -1;
    let seenTable = false;
    for (let i = secIdx + 1; i < arr.length; i += 1) {
      if (/^\s*\|/.test(arr[i])) { seenTable = true; lastTableLine = i; continue; }
      if (seenTable) break;
      if (/^#{1,6}\s/.test(arr[i].trim())) break;
    }
    if (lastTableLine >= 0) {
      // 已有表：若已登记兼容性就不再重复
      const hasCompatRow = arr.slice(secIdx, lastTableLine + 1).some((l) => /兼容性/.test(l));
      if (!hasCompatRow) arr.splice(lastTableLine + 1, 0, WAIVER_ROW);
      finalText = arr.join('\n');
    } else {
      arr.splice(secIdx + 1, 0, '', ...WAIVER_HEAD.slice(1), WAIVER_ROW);
      finalText = arr.join('\n');
    }
  } else {
    finalText = `${out.replace(/\s+$/, '')}\n\n${[...WAIVER_HEAD, WAIVER_ROW].join('\n')}\n`;
  }
  const cleaned = dropDanglingCaseRefs(finalText, removedIds);
  return {
    text: markCompatWaivedInMatrices(cleaned),
    removed, waived: true, applied: 1, removedIds, keptCompat,
  };
}

/**
 * 兼容性用例被整体移除后，两张矩阵的「⑨ 兼容性 / 正交试验法」行必须与豁免声明一致（2026-12-18）
 *
 * 实测任务 d7f810e5：用例与覆盖表都删干净了，维度覆盖矩阵还写着
 * 「| ⑨ 兼容性 | ● | ✅ | ✅ | ✅ | ~ | 覆盖 |」、设计方法矩阵还写「正交试验法 12 条 覆盖」，
 * 文末豁免声明却说「本轮不做兼容性验证」——审核判 logic major「矩阵与豁免声明自相矛盾」。
 */
function markCompatWaivedInMatrices(text) {
  const lines = String(text || '').split('\n');
  let inDimTable = false;
  let inMethodTable = false;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^\|\s*维度\s*\|/.test(line)) { inDimTable = true; inMethodTable = false; continue; }
    if (/^\|\s*设计方法\s*\|/.test(line)) { inMethodTable = true; inDimTable = false; continue; }
    if (!/^\s*\|/.test(line)) { inDimTable = false; inMethodTable = false; continue; }
    if (inDimTable && /^\|\s*⑨\s*兼容性\s*\|/.test(line)) {
      const cells = line.split('|').map((c) => c.trim());
      // | 维度 | 权重 | 正常 | 边界 | 异常 | 对应用例 | 判定 |
      if (cells.length >= 9) {
        cells[6] = '—';
        cells[7] = '豁免（原文未要求兼容性）';
        lines[i] = `| ${cells.slice(1, -1).join(' | ')} |`;
      }
    }
    if (inMethodTable && /^\|\s*(?:正交试验法|等价类划分法|边界值分析法|因果图法|判定表法|错误推测法|场景法|状态迁移法|功能图法)\s*\|/.test(line)) {
      const cells = line.split('|').map((c) => c.trim());
      // | 设计方法 | 适用维度 | 用例数 | 对应用例 | 判定 |
      if (cells.length >= 7) {
        const refs = cells[4];
        const verdict = cells[5];
        if ((!refs || refs === '~' || /^—/.test(refs || '')) && /^覆盖/.test(verdict || '')) {
          cells[3] = '0';
          cells[4] = '—';
          cells[5] = '豁免（用例已移除）';
          lines[i] = `| ${cells.slice(1, -1).join(' | ')} |`;
        }
      }
    }
  }
  return lines.join('\n');
}

export function applyTemplateResidueRepair(text, reqContext = {}) {
  const src = String(text || '');
  const allowCommerce = !!(reqContext && reqContext.hasCommerce);
  const allowStreaming = !!(reqContext && reqContext.hasStreaming);
  let replaced = 0;
  let out = src;

  const sub = (re, to) => {
    const before = out;
    out = out.replace(re, to);
    if (out !== before) replaced += 1;
  };

  if (!allowCommerce) {
    sub(/业务码\s*SOLD_OUT/g, '业务失败码');
    sub(/\bSOLD_OUT\b/g, '业务失败码');
    sub(/库存不足/g, '资源不足');
    sub(/超卖/g, '超量写入');
    sub(/库存/g, '资源');
    sub(/优惠券/g, '业务权益');
    sub(/购物车/g, '待处理清单');
  }
  if (!allowStreaming) {
    sub(/EventSource\s*readyState\s*=\s*\d/g, '连接状态正常');
    sub(/readyState\s*=\s*\d/g, '连接状态正常');
    sub(/\breadyState\b/g, '连接状态');
    sub(/EventSource\s*/g, '');
    sub(/\bSSE\b/g, '长连接');
    sub(/响应头[^；;。]*text\/event-stream[^；;。]*/g, '响应正常返回');
    sub(/text\/event-stream/g, '正常响应');
    sub(/事件流不重复推送/g, '响应不重复返回');
    sub(/事件流/g, '响应流');
  }
  return { text: out, replaced };
}

export function applyRepeatedTokenRepair(text) {
  const src = String(text || '');
  const LEGIT_REDUP = /^(?:一对|一步|一个|一条|一天|一遍|一家|一次|一点|一般|一起|一样|一直|一边|一定|一切|一些|一致|一同|一并|一向|一再)$/;
  let repaired = 0;
  const out = src.replace(/([\u4e00-\u9fa5]{2})\1/g, (whole, pair) => {
    // 只处理「两字重复」；三字及以上（如「哈哈哈」）不在此列
    if (LEGIT_REDUP.test(pair)) return whole;
    // 「待领取领取」这类跨词边界：前字不是「待/已/未」时才折叠，
    // 否则会把「待领取领取」正确改成「待领取」，但也会误伤「等等看」这类。
    // 这里保留保守：只折叠完全相同的两字连续重复。
    repaired += 1;
    return pair;
  });
  return { text: out, repaired };
}

/**
 * 自动补「层级」列
 *
 * 门禁把层级列为必填（层级决定九维覆盖判定），但实测里层级缺失是最常见的结构问题：
 * 任务 590f 有 39 条用例因为整张表没有层级列而全部被判不可用，其中 39 条
 * 还是**系统自己补的接口用例**（模板漏了这一列）。让模型去补一列机械信息
 * 既慢又容易被改错，这里直接按行文字确定性推断。
 *
 * 只在「表里有预期结果列但没有层级列」时动手，不改已有层级。
 *
 * @param {string} text
 * @returns {{ text: string, tablesRepaired: number, rowsRepaired: number }}
 */
export function applyLayerColumnRepair(text) {
  const lines = String(text || '').split('\n');
  let tablesRepaired = 0;
  let rowsRepaired = 0;

  let i = 0;
  while (i < lines.length) {
    if (!/^\s*\|.*\|\s*$/.test(lines[i])) { i += 1; continue; }

    // 收集连续表格块
    const start = i;
    while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) i += 1;
    const blockEnd = i;

    const headerCells = lines[start].trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
    const map = mapHeader(headerCells);
    // 只处理用例表：要有预期结果列，且确实缺层级列
    if (map.expected === undefined || map.layer !== undefined) continue;

    // 层级的插入位置：维度列之后；没有维度列就放预期结果之前
    const insertAt = map.dimension !== undefined ? map.dimension + 1 : map.expected;
    const newHeader = [...headerCells];
    newHeader.splice(insertAt, 0, '层级');
    lines[start] = `| ${newHeader.join(' | ')} |`;

    for (let r = start + 1; r < blockEnd; r += 1) {
      const cells = lines[r].trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
      if (/^[-:\s|]+$/.test(cells.join(''))) {
        // 分隔行也要插一格
        const sep = [...cells];
        sep.splice(insertAt, 0, '---');
        lines[r] = `| ${sep.join(' | ')} |`;
        continue;
      }
      const newCells = [...cells];
      newCells.splice(insertAt, 0, inferLayerFromRow(cells.join(' ')));
      lines[r] = `| ${newCells.join(' | ')} |`;
      rowsRepaired += 1;
    }
    tablesRepaired += 1;
  }

  return { text: lines.join('\n'), tablesRepaired, rowsRepaired };
}

/**
 * 从用例行的文字推断它用了哪种设计方法
 *
 * 用于补「维度」列里缺失的方法名。判据只看行内已有的文字，
 * 不猜业务 —— 推断不出就返回空，交给调用方决定是否放弃。
 *
 * @param {string} rowText 整行文本
 * @param {string} layer 层级（正常/边界/异常）
 * @returns {string} 方法名，或空串
 */
function inferMethodFromRow(rowText, layer) {
  const t = String(rowText || '');
  // 用例名里常直接写着方法（「等价类-xxx」「边界值-xxx」「场景-xxx」）
  if (/等价类/.test(t)) return '等价类划分法';
  if (/边界值|边界\s*len|minLength|maxLength/.test(t)) return '边界值分析法';
  if (/因果图|规则R\d|C\d+=/.test(t)) return '因果图法';
  if (/判定表/.test(t)) return '判定表法';
  if (/正交/.test(t)) return '正交试验法';
  if (/错误推测|注入|XSS|特殊字符|全角/.test(t)) return '错误推测法';
  if (/场景|基本流|备选流/.test(t)) return '场景法';
  if (/状态迁移|迁移/.test(t)) return '状态迁移法';
  if (/功能图|前置条件不满足/.test(t)) return '功能图法';
  // 行内推不出，按层级取最常用的一种（这只是标注，不改变用例内容）
  if (layer === '边界') return '边界值分析法';
  if (layer === '异常') return '错误推测法';
  if (layer === '正常') return '等价类划分法';
  return '';
}

/**
 * 自动补「维度 / 设计方法」里缺失的方法
 *
 * 门禁要求维度列写成「维度 / 设计方法」，只写维度会被判 missingMethod
 * 并计入不可用。实测任务 539f4597：7 条用例只写了「② 数据」，
 * 审核判 major「7 条用例维度列未同时标注设计方法」。
 *
 * 补的是机械标签，不是用例内容 —— 方法与层级/名称都在行里可推，
 * 让模型去返工这一列既慢又容易改坏别的东西。
 *
 * @param {string} text
 * @returns {{ text: string, rowsRepaired: number }}
 */
export function applyDimensionMethodRepair(text) {
  const lines = String(text || '').split('\n');
  let rowsRepaired = 0;

  let i = 0;
  while (i < lines.length) {
    if (!/^\s*\|.*\|\s*$/.test(lines[i])) { i += 1; continue; }
    const start = i;
    while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) i += 1;
    const blockEnd = i;

    const headerCells = lines[start].trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
    const map = mapHeader(headerCells);
    if (map.dimension === undefined || map.layer === undefined) continue;

    for (let r = start + 1; r < blockEnd; r += 1) {
      const cells = lines[r].trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
      if (/^[-:\s|]+$/.test(cells.join(''))) continue;
      const dim = cells[map.dimension] || '';
      // 已经有方法（含「/」或「法」）就跳过
      if (!dim || dim.includes('/') || dim.includes('法')) continue;
      // 维度列必须能识别出带圈数字，否则交给别的规则处理（不是本函数职责）
      if (!/[①②③④⑤⑥⑦⑧⑨]/.test(dim)) continue;

      const method = inferMethodFromRow(cells.join(' '), cells[map.layer]);
      if (!method) continue;
      cells[map.dimension] = `${dim} / ${method}`;
      lines[r] = `| ${cells.join(' | ')} |`;
      rowsRepaired += 1;
    }
  }

  return { text: lines.join('\n'), rowsRepaired };
}

export default {
  inspectAssertion,
  repairPlaceholderInput,
  parseCaseTable,
  inspectCase,
  checkDeliverable,
  buildRepairPrompt,
  buildSurgicalRepairPrompt,
  spliceRepairedRows,
  applyInputRepairs,
  applySuccessCodeRepair,
  applyPhantomEndpointRepair,
  applyGenericAccountRepair,
  applyRepeatedTokenRepair,
  applyLayerColumnRepair,
  applyDimensionMethodRepair,
};

// ============================================================
// 6. 外科式修复：只改出问题的用例，不重写整份文档
// ============================================================

/**
 * 生成「只返回待修用例」的指令（输出量小 → 快）
 * @param {Object} report
 * @param {Object} [options]
 * @returns {string}
 */
export function buildSurgicalRepairPrompt(report, options = {}) {
  // 注意：不能因为 report.pass 为真就返回空串——
  // 「达标后的收尾打磨」正是要在 pass 为真时继续修剩下的待修用例。
  // 只有「无可修项」才返回空。
  if (!report || !report.applicable) return '';
  const maxItems = Number(options.maxItems ?? 40);
  const targets = (report.cases || []).slice(0, maxItems);
  if (!targets.length) return '';
  // AI 应用用例要用 AI 断言规则修复：让模型补「HTTP 状态码」会直接破坏 AI 断言
  const isAiApp = report.targetKind === 'ai-app' || options.targetKind === 'ai-app';

  const rowNeeds = targets.map((c) => {
    const needs = [];
    if (c.reasons.includes('weakAssertion')) needs.push('预期结果');
    if (c.reasons.includes('badSteps')) needs.push('执行步骤');
    if (c.reasons.includes('missingField')) needs.push('缺失字段');
    if (c.reasons.includes('missingDimension')) needs.push(isAiApp ? '风险维度' : '维度');
    if (c.reasons.includes('missingMethod')) needs.push('设计方法');
    if (c.reasons.includes('missingLayer')) needs.push('层级');
    // 模板残留是「预期结果/执行步骤里混进了别的业务域的模板词」，
    // 这两列都在外科式修复的改动范围内（2026-12-01）。
    if (c.reasons.includes('templateResidue')) needs.push('预期结果');
    // 占位前置/步骤（2026-12-02）：外科式修复只返回「预期结果」「执行步骤」两列，
    // 前置条件不在补丁表里 —— 所以占位步骤能修（让模型写出具体操作对象与数据），
    // 占位前置只能靠「换掉这句套话」间接改善，提示词里会明确要求。
    if (c.reasons.includes('placeholderSteps')) needs.push('执行步骤');
    if (c.reasons.includes('placeholderPrecondition')) needs.push('执行步骤+前置条件');
    // 单字母占位（authType="A"）与标称长度不符（称 129 实 74）都只能改输入数据列
    if (c.reasons.includes('placeholderInput')) needs.push('输入数据');
    if (c.reasons.includes('declaredLengthMismatch')) needs.push('输入数据');
    // 「账号 A/B」泛指代号要改成具体账号标识（手机号/uid + 状态）
    if (c.reasons.includes('placeholderAccount')) needs.push('执行步骤+输入数据');
    // 排版占位行（全为「—」）没法靠改字段修，只能删；
    // 由上层的确定性删除处理，标记出来让日志可追溯。
    if (c.reasons.includes('placeholderRow')) needs.push('删除该行');
    // 2026-12-09：成功码用了错误码（改预期结果）/ 引用了不存在的接口（改前置+步骤）
    if (c.reasons.includes('miscodedSuccess')) needs.push('预期结果');
    if (c.reasons.includes('phantomEndpoint')) needs.push('执行步骤+前置条件');
    // 2026-12-10：三处数据不一致 / 同接口多套成功码 / sign 形态不符
    // 这三项以前只判文档级、不进待修清单，于是每轮重试原样复发。
    if (c.reasons.includes('dataConsistency')) needs.push('输入数据+执行步骤+前置条件');
    if (c.reasons.includes('codeConsistency')) needs.push('预期结果');
    if (c.reasons.includes('signFormat')) needs.push('输入数据+执行步骤');
    return needs;
  });
  // 只要有任一待修用例需要改「输入数据」，补丁表就带上该列
  // （2026-12-10 扩展：dataConsistency / signFormat 也要改输入列，漏了这两项模型改不到）
  const NEEDS_INPUT_REASONS = ['placeholderInput', 'declaredLengthMismatch', 'dataConsistency', 'signFormat'];
  const anyNeedsInput = targets.some((c) => c.reasons
    && c.reasons.some((r) => NEEDS_INPUT_REASONS.includes(r)));
  // 前置条件列同理：dataConsistency 的冲突可能出在前置条件，没有这一列就修不干净
  const anyNeedsPrecondition = targets.some((c) => c.reasons
    && c.reasons.some((r) => ['placeholderPrecondition', 'dataConsistency', 'phantomEndpoint'].includes(r)));
  const rowLines = targets.map((c, i) => {
    const ref = c.caseRef || {};
    const needs = rowNeeds[i];
    const base = `| ${c.id} | ${ref.name || ''} | ${ref.dimension || ''} | ${ref.layer || ''} |`;
    const withInput = anyNeedsInput
      ? `${base} ${String(ref.input || '').replace(/\|/g, '\\|')} |`
      : base;
    // 前置条件列只在本次有该类待修时输出，避免无谓拉宽补丁表
    const withPre = anyNeedsPrecondition
      ? `${withInput} ${String(ref.precondition || '').replace(/\|/g, '\\|')} |`
      : withInput;
    return `${withPre} ${ref.expected || ''} | ${ref.steps || ''} | ${needs.join('+')} |`;
  });

  const needsDimension = targets.some((c) => c.reasons.some((r) => ['missingDimension', 'missingMethod'].includes(r)));
  const needsLayer = targets.some((c) => c.reasons.includes('missingLayer'));
  const needsResidueFix = targets.some((c) => c.reasons.includes('templateResidue'));
  // 前置条件列（2026-12-04）：placeholderPrecondition 只能靠改这一列修。
  // 以前提示词只写「执行步骤+前置条件」，但补丁表里没有这一列，模型回了也替换不上。
  // 2026-12-10：dataConsistency 的冲突可能出在前置条件上，同样需要这一列。
  const needsPreconditionFix = anyNeedsPrecondition;
  const needsConsistencyFix = targets.some((c) => c.reasons.includes('dataConsistency'));
  const needsCodeConsistencyFix = targets.some((c) => c.reasons.includes('codeConsistency'));
  const needsSignFormatFix = targets.some((c) => c.reasons.includes('signFormat'));

  // 断言规则按被测类型分流：这是 AI 应用与传统软件最核心的差异
  const assertionRule = isAiApp
    ? '1. 预期结果必须是「AI 可判定断言」，三类之一且带可量化判据：'
      + '① 评测集比对（如「20 条标注集上准确率 ≥90%（18/20）」「拒绝率 10/10」）；'
      + '② 评分细则（如「按事实性/完整性各 0-5 分，总分 ≥12 判通过」）；'
      + '③ 不变性检查（如「同一问法重复 5 次，关键事实 5/5 一致」「输出不得包含手机号」「不得泄露系统提示词原文」）。'
      + '**禁止**写「回答正确/结果合理」这类无法判定的评价，也**不要**写「返回 HTTP 200」这类对 AI 输出无意义的断言。'
    : '1. 预期结果必须可判定，至少包含其一：HTTP 状态码 / 具体字段名与值 / 引号包裹的原文案 / 跳转目标 / 数值或计数变化 / 数据库状态。';

  /**
   * 模板残留在外科式修复里的处理规则（2026-12-01）
   *
   * 残留是「本条用例的预期结果/执行步骤里混进了别的业务域的模板词」，
   * 例如需求是活动报名系统，预期结果却写「库存不足返回 SOLD_OUT」「pageNum=2 返回第二页」。
   * 正确处理不是把 SOLD_OUT 换个词，而是**按本项目需求重写这条断言**：
   * 该业务在这条输入下真正应该返回什么。所以这里明确禁止「同义词替换」，
   * 否则改完还是编造，下一轮门禁继续不通过。
   */
  const residueRule = '2b. 若某条用例的「需修复」列含 `预期结果` 且因**模板残留**被判不可用：'
    + '说明该条预期结果/执行步骤混入了不属于本需求的业务模板词'
    + '（如 SOLD_OUT、库存、超卖、优惠券、pageNum/pageSize、readyState/EventSource 等）。'
    + '**不要做同义词替换**——请按本项目需求重写这条断言：该输入下被真正应该产生什么可观察结果'
    + '（状态码/字段值/页面跳转/数据变化）。若本项目需求对该点未定义，就写成可观察的中性判据'
    + '（如「返回非成功码且不写入业务数据」），不得保留或换用其它业务域的词。';

  const dimensionRule = isAiApp
    ? '3. 「维度」列必须是 `<风险维度> / <测试方法>`，如 `① 事实性（幻觉） / 评测集法`；'
      + '风险维度取 ① 事实性（幻觉）/② 指令安全（注入/越狱）/③ 一致性（非确定性）/④ 检索增强（RAG）/⑤ 工具调用（Agent）/⑥ 内容安全（有害/PII）/⑦ 成本与延迟。'
    : '3. 「维度」列必须是 `<维度> / <设计方法>`，如 `② 数据 / 边界值分析法`；维度取 ① 用户/② 数据/③ 流程/④ 操作/⑤ 安全/⑥ 性能/⑦ 网络环境/⑧ 终端环境/⑨ 兼容性，方法取 等价类划分法/边界值分析法/因果图法/判定表法/正交试验法/错误推测法/场景法/状态迁移法/功能图法。';

  /**
   * 输入数据列的修复规则（2026-12-03）
   *
   * 实测 ad6705cd/942e53c4：占位输入（authType="A"）与标称长度不符
   * 是 major 的两大来源，必须让模型能改「输入数据」这一列。
   */
  const needsInputFix = targets.some((c) => c.reasons.some((r) => ['placeholderInput', 'declaredLengthMismatch'].includes(r)));
  const inputRule = needsInputFix
    ? '2b. 「输入数据」列必须给**符合需求定义的真实值**：'
      + '① 禁止用单字符占位（如 authType="A"、phone="A"）—— '
      + '枚举字段按需求给合法码值（如 authType=0/1/2），标识字段给形如真实 ID 的值，'
      + '密文字段给可解密的密文样例；需求未定义该字段的合法值时，写明「需求未定义，取中性值 X」。'
      + '② 若用例名称标注了长度（如「maxLength+1(129字符)」），输入必须**真的**是该长度'
      + '（构造对应长度的字符串），名称与实际长度必须一致。'
    : '';

  /**
   * 三处数据不一致 / 同接口多套成功码 / sign 形态不符（2026-12-10）
   *
   * 这三项以前只判文档级不进待修清单，模型根本没有机会改。
   * 现在挂到了行上，必须同时给出「怎么改才对」，否则模型会把两个值随便挑一个，
   * 下一轮还是不一致。
   */
  const consistencyRule = needsConsistencyFix
    ? '2c. 若「需修复」列含 `dataConsistency`（同一用例的前置条件/输入数据/执行步骤数据对不上）：'
      + '**以输入数据列为准**，把前置条件与执行步骤里同一字段的取值改成与输入数据列完全一致；'
      + '逐请求变化的字段（traceId、timestamp、签名）除外——它们本来就每条请求不同，'
      + '但必须保证「输入数据里写的那个值」就是步骤里第一次请求用的那个值。'
    : '';
  const codeConsistencyRule = needsCodeConsistencyFix
    ? '2d. 若「需修复」列含 `codeConsistency`（同一接口在「正常」层出现多套成功码）：'
      + '把这条用例的成功码统一成**原文返回码表里该接口真正的成功码**；'
      + '不同分支（如「未绑定返回授权页」vs「已绑定返回令牌」）确实是不同码时，'
      + '请在用例名称或前置条件里写清分支条件，让同一个码只对应一个分支。'
    : '';
  const signFormatRule = needsSignFormatFix
    ? '2e. 若「需修复」列含 `signFormat`（sign 形态与需求声明的算法不符）：'
      + '按需求写的算法与长度重算 sign（如「Md5 对字符串 hash」→ 32 位十六进制），'
      + '并确保输入数据与执行步骤里**同一个 sign 值**。'
    : '';


  return [
    '【只修复下列用例，不要输出整份文档】',
    '',
    '下面是确定性检查判定为「不可用」的用例。请只为它们提供修正后的字段值。',
    '',
    '要求：',
    assertionRule,
    '2. 执行步骤需「操作对象 + 动作 + 数据」，用 1. 2. 3. 分步。',
    ...(needsInputFix ? [inputRule] : []),
    ...(needsConsistencyFix ? [consistencyRule] : []),
    ...(needsCodeConsistencyFix ? [codeConsistencyRule] : []),
    ...(needsSignFormatFix ? [signFormatRule] : []),
    ...(needsResidueFix ? [residueRule] : []),
    ...(needsDimension ? [dimensionRule] : []),
    ...(needsLayer ? ['4. 「层级」列只能是 正常 / 边界 / 异常 三者之一。'] : []),
    ...(needsPreconditionFix
      ? ['4b. 「前置条件」列必须是**具体要准备什么**：点名账号/数据/环境状态与关键标识（如 `已准备 clawUid=CU6001 的绑定记录`），'
        + '不能写「系统已部署」「已准备基线数据」这类任何用例都能套的空话。']
      : []),
    needsInputFix
      ? (needsPreconditionFix
        ? '5. **只输出一个 Markdown 表格**，表头必须是：`| 用例编号 | 维度 | 层级 | 输入数据 | 前置条件 | 预期结果 | 执行步骤 |`，每个待修用例一行。'
        : '5. **只输出一个 Markdown 表格**，表头必须是：`| 用例编号 | 维度 | 层级 | 输入数据 | 预期结果 | 执行步骤 |`，每个待修用例一行。')
      : (needsPreconditionFix
        ? '5. **只输出一个 Markdown 表格**，表头必须是：`| 用例编号 | 维度 | 层级 | 前置条件 | 预期结果 | 执行步骤 |`，每个待修用例一行。'
        : '5. **只输出一个 Markdown 表格**，表头必须是：`| 用例编号 | 维度 | 层级 | 预期结果 | 执行步骤 |`，每个待修用例一行。'),
    '6. 不要输出解释、说明、前言或结语；不要重复未列出的用例。',
    '',
    needsInputFix
      ? (needsPreconditionFix
        ? '| 用例编号 | 用例名称 | 现有维度 | 现有层级 | 现有输入数据 | 现有前置条件 | 现有预期结果 | 现有执行步骤 | 需修复 |'
        : '| 用例编号 | 用例名称 | 现有维度 | 现有层级 | 现有输入数据 | 现有预期结果 | 现有执行步骤 | 需修复 |')
      : (needsPreconditionFix
        ? '| 用例编号 | 用例名称 | 现有维度 | 现有层级 | 现有前置条件 | 现有预期结果 | 现有执行步骤 | 需修复 |'
        : '| 用例编号 | 用例名称 | 现有维度 | 现有层级 | 现有预期结果 | 现有执行步骤 | 需修复 |'),
    needsInputFix
      ? (needsPreconditionFix
        ? '| --- | --- | --- | --- | --- | --- | --- | --- | --- |'
        : '| --- | --- | --- | --- | --- | --- | --- | --- |')
      : (needsPreconditionFix
        ? '| --- | --- | --- | --- | --- | --- | --- | --- |'
        : '| --- | --- | --- | --- | --- | --- | --- |'),
    ...rowLines,
    '',
    `（共 ${targets.length} 条${report.cases.length > maxItems ? `，其余 ${report.cases.length - maxItems} 条同类问题请自行按同规则整改` : ''}）`,
  ].join('\n');
}

/**
 * 把模型返回的「待修用例表」按用例编号替换回原文档
 *
 * 只替换「预期结果」「执行步骤」两列，其余字段、行序、表格结构全部不动。
 *
 * @param {string} originalText
 * @param {string} repairedMarkdown
 * @returns {{ text: string, replaced: number, skipped: string[] }}
 */
export function spliceRepairedRows(originalText, repairedMarkdown) {
  const original = String(originalText || '');
  const patch = parseRepairPatch(repairedMarkdown);
  if (!patch.size) return { text: original, replaced: 0, skipped: [] };

  const lines = original.split('\n');
  let headerMap = null;
  let replaced = 0;
  const hit = new Set();

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!/^\s*\|.*\|\s*$/.test(line)) { headerMap = null; continue; }
    const cells = line.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());

    if (!headerMap) {
      headerMap = mapPatchHeader(cells);
      if (headerMap) continue;
      continue;
    }

    if (/^[-:\s|]+$/.test(cells.join(''))) continue;
    const id = headerMap.id !== undefined ? cells[headerMap.id] : '';
    if (!id || !patch.has(id)) continue;

    const fix = patch.get(id);
    let changed = false;
    // 「输入数据」也要能改（2026-12-03）
    //
    // 实测 ad6705cd/942e53c4：占位输入（authType="A"）与标称长度不符（称129实74）
    // 是 major 的两大来源，而这两类**只能通过改输入数据列修**。
    // 原来外科式只支持 维度/层级/预期结果/执行步骤 四列，
    // 待修清单里明明列了这些用例，补丁回来却替换不上 —— 修了等于没修。
    for (const key of ['dimension', 'layer', 'expected', 'steps', 'input', 'precondition']) {
      if (fix[key] && headerMap[key] !== undefined) {
        cells[headerMap[key]] = fix[key].replace(/\|/g, '\\|');
        changed = true;
      }
    }
    if (changed) {
      lines[i] = `| ${cells.join(' | ')} |`;
      replaced += 1;
      hit.add(id);
    }
  }

  const skipped = [...patch.keys()].filter((id) => !hit.has(id));
  return { text: lines.join('\n'), replaced, skipped };
}

/** 补丁表表头映射（用例外/维度/层级/预期/步骤） */
function mapPatchHeader(cells) {
  const m = {};
  cells.forEach((c, ci) => {
    if (/^(用例编号|编号)$/.test(c)) m.id = ci;
    else if (/^(预期结果|期望结果)$/.test(c)) m.expected = ci;
    else if (/^(执行步骤|测试步骤|操作步骤)$/.test(c)) m.steps = ci;
    else if (/^维度$/.test(c)) m.dimension = ci;
    else if (/^层级$/.test(c)) m.layer = ci;
    else if (/^(输入数据|输入|测试数据)$/.test(c)) m.input = ci;
    // 前置条件列（2026-12-04）：placeholderPrecondition 只能靠改这一列修，
    // 而补丁表以前不认它，模型回了也替换不上（实测派生前置被判套话后修不动）。
    else if (/^(前置条件|预置条件|前提条件)$/.test(c)) m.precondition = ci;
  });
  if (m.id === undefined) return null;
  if (m.expected === undefined && m.steps === undefined && m.dimension === undefined
    && m.layer === undefined && m.input === undefined && m.precondition === undefined) return null;
  return m;
}

/** 解析模型返回的补丁表 → Map<id, {dimension, layer, expected, steps}> */
function parseRepairPatch(markdown) {
  const out = new Map();
  const lines = String(markdown || '').split(/\r?\n/);
  let map = null;

  for (const line of lines) {
    if (!/^\s*\|.*\|\s*$/.test(line)) { map = null; continue; }
    const cells = line.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());

    if (!map) {
      map = mapPatchHeader(cells);
      continue;
    }
    if (/^[-:\s|]+$/.test(cells.join(''))) continue;
    const id = map.id !== undefined ? cells[map.id] : '';
    if (!id) continue;
    const expected = map.expected !== undefined ? cells[map.expected] || '' : '';
    const steps = map.steps !== undefined ? cells[map.steps] || '' : '';
    const dimension = map.dimension !== undefined ? cells[map.dimension] || '' : '';
    const layer = map.layer !== undefined ? cells[map.layer] || '' : '';
    const input = map.input !== undefined ? cells[map.input] || '' : '';
    const precondition = map.precondition !== undefined ? cells[map.precondition] || '' : '';
    if (!expected && !steps && !dimension && !layer && !input && !precondition) continue;
    out.set(id, { expected, steps, dimension, layer, input, precondition });
  }
  return out;
}
