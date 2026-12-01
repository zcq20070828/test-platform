'use strict';

/**
 * 需求上下文提取（2026-11-26）
 *
 * 背景：九维必测点用例过去是「凭空展开」的 —— 42 个探针的断言里写死
 * `code=0`、`HTTP 200`、`400`、「长度需在 6-32 位之间」，完全不看需求实际定义了什么。
 *
 * 实测代价（任务 7fd39497）：229 行交付物里 200 行来自这套模板，
 *   · 101 行断言 code=0，而需求唯一成功码是 103000
 *   · 196 行步骤写「触发对应操作并观察接口响应」，无法照做
 *   · 37 处 0~255 长度，需求从未提及
 * 审核判 36 分 + 一票否决，理由是「系统检查仅核结构」。
 *
 * 修法：把断言里的这些值变成**从需求里查到的**值；查不到就不写具体值，
 * 改成中性的可观测表述（例如「返回业务成功码」而不是「返回 code=0」）。
 * 绝不用行业默认值兜底 —— 那正是要根治的毛病。
 */

/** 需求里出现过的 HTTP 状态码（白名单，避免把版本号/年份当状态码） */
const HTTP_CODES = [200, 201, 202, 204, 400, 401, 403, 404, 405, 409, 422, 429, 500, 502, 503, 504];

/**
 * 从需求文本里提取业务成功码
 *
 * 实测形态：
 *   · `resultcode="103000"`              ← 引号包裹，最常见
 *   · `resultCode=“103000”`              ← 中文引号
 *   · `resultcode=103000`
 *   · `成功码 103000` / `成功码为 103000`
 *   · `原文 resultcode=“103000”、resultDesc=“成功”`
 *
 * @returns {{ code:string, field:string }|null} 找不到返回 null，调用方必须走降级
 */
function extractSuccessCode(text) {
  const src = String(text || '');
  if (!src) return null;

  // 明确写了「成功码」的，优先级最高：它一定是业务码。
  //
  // 但必须先排除否定用法（2026-12-01）：
  // 实测「解密失败返回**非成功码**（103308 或待定码）」里，
  // 「成功码」三字被「非」否定，正则却照样抓到了 103308，
  // 于是全局成功码被判成解密失败码，40 条自动补强的断言正负颠倒。
  const labeledRe = /(?:成功码|成功返回码|业务成功码)[^\d]{0,12}(\d{3,8})/gi;
  for (const m of src.matchAll(labeledRe)) {
    const before = src.slice(Math.max(0, m.index - 6), m.index);
    if (/非|不是|并非|错误|失败/.test(before)) continue;   // 「非成功码（103308）」不算
    return { code: m[1], field: '业务成功码' };
  }

  // resultcode / resultCode / code 后面跟数字（引号可有可无）
  // 只认 4 位以上：3 位多半是 HTTP 状态码或行内编号
  const candidates = [];
  const re = /(?:result_?code|resultCode|statusCode|\bcode)\s*[=:：]\s*["“'']?(\d{3,8})["”'']?/gi;
  for (const m of src.matchAll(re)) {
    const v = Number(m[1]);
    if (!Number.isFinite(v)) continue;
    // 排除 HTTP 状态码（它们确实会以 code=200 的形式出现在文档里）
    if (HTTP_CODES.includes(v)) continue;
    candidates.push({ code: m[1], raw: m[0] });
  }
  if (!candidates.length) return null;

  /**
   * 选成功码：按**上下文语义**打分，不能只看频次（2026-12-01）
   *
   * 实测事故：托管系统需求分析报告里 103308（解密失败码）出现次数最多，
   * 于是被判成"全局成功码"，导致所有自动补强的断言都写成
   * 「业务成功码 103308」—— 约 40 条用例的正负判定被整体倒置，
   * 审核判「把解密失败码当成功码」。
   *
   * 判据：看码值前后各 30 字里有没有成功/失败语义词；
   * 成功 +3、失败 -3，取分数最高者；全为负分时**不猜**，直接返回 null，
   * 让调用方降级为「返回业务成功码」这种中性表述。
   */
  const scoreOf = (code) => {
    let score = 0;
    // 只看**码值之前**的语义词：表格行里「成功」和「失败」往往同现，
    // 两侧都看会把两种信号叠加成 0 或互相抵消，实测仍选错。
    for (const m of src.matchAll(new RegExp(`([^\\n]{0,32})${code}`, 'g'))) {
      // 先剥掉紧邻的字段名前缀（resultCode= / code:），否则它会把
      // 「合法…→ resultCode=」这类语义词挤出匹配窗口
      const before = m[1].replace(/(?:result_?code|statusCode|code)\s*[=:：]\s*$/i, '');
      if (/(?:成功|正确|通过|合法|有效)[^。；|\n]{0,20}$/.test(before)) score += 3;
      if (/(?:失败|错误|不合法|非法|异常|超时|不能为空|解密失败|校验失败|拒绝)[^。；|\n]{0,20}$/.test(before)) score -= 3;
    }
    return score;
  };
  const freq = new Map();
  for (const c of candidates) {
    const f = freq.get(c.code) || { code: c.code, count: 0 };
    f.count += 1;
    freq.set(c.code, f);
  }
  const ranked = [...freq.values()]
    .map((x) => ({ ...x, score: scoreOf(x.code) }))
    .sort((a, b) => (b.score - a.score) || (b.count - a.count));
  const top = ranked[0];
  if (!top || top.score <= 0) {
    // 分不出成功/失败 → 不编一个，交给调用方降级
    return null;
  }

  // 只有 1 个候选且只出现 1 次时也接受：需求只定义了一个码
  const fieldMatch = candidates.find((c) => c.code === top.code);
  const fieldName = fieldMatch
    ? (/result_?code/i.test(fieldMatch.raw) ? 'resultcode' : 'code')
    : '业务成功码';
  return { code: top.code, field: fieldName };
}

/**
 * 提取失败时的错误码（用于「异常输入应被拒绝」类断言）
 *
 * 需求常写「返回 103308」「错误码 130059」这类。找不到就返回空数组，
 * 断言改用「返回非成功码 / 业务错误码」这种中性表述。
 */
function extractErrorCodes(text) {
  const src = String(text || '');
  const codes = new Set();
  for (const m of src.matchAll(/(?:错误码|失败码|返回码|响应码)\s*[=:：是为]?\s*["“'']?(\d{3,8})/gi)) {
    const v = Number(m[1]);
    if (!HTTP_CODES.includes(v)) codes.add(m[1]);
  }
  // 码表写法：`103308＝手机号不合法`、`103008＝「手机号不合法」`
  // 全角/半角等号都算，等号后面可以是中文（实测需求里不带引号）
  for (const m of src.matchAll(/(\d{4,8})\s*[=＝]\s*[「“"\u4e00-\u9fa5]/g)) {
    const v = Number(m[1]);
    if (!HTTP_CODES.includes(v)) codes.add(m[1]);
  }
  // 「原文码表 103308」「码表 130059」「原文 130059」「错误 103308」
  // 「原文」和数字之间可能有空格，用 \s* 但要限定前缀，避免抓到普通数字
  for (const m of src.matchAll(/(?:码表|错误|失败|异常|原文)\s*(\d{4,8})/g)) {
    const v = Number(m[1]);
    if (!HTTP_CODES.includes(v)) codes.add(m[1]);
  }
  return [...codes].filter((c) => c.length >= 4).slice(0, 12);
}

/**
 * 提取需求里出现的 HTTP 状态码
 *
 * 只认明确写成「HTTP 200」「状态码 403」的，不认随便出现的数字。
 */
function extractHttpCodes(text) {
  const src = String(text || '');
  const found = new Set();
  for (const m of src.matchAll(/(?:HTTP|http|状态码|StatusCode|status)\s*[=:：\s]\s*(\d{3})/g)) {
    if (HTTP_CODES.includes(Number(m[1]))) found.add(Number(m[1]));
  }
  return [...found].sort();
}

/**
 * 提取接口定义（路径 + 方法）
 *
 * 实测形态：`POST /custody/preAuth`、`/custody/validate`、`GET /api/v1/order`
 */
function extractEndpoints(text) {
  const src = String(text || '');
  const eps = [];
  const seen = new Set();
  const re = /\b(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+(\/[\w\-./{}$:]+)/gi;
  for (const m of src.matchAll(re)) {
    const key = `${m[1].toUpperCase()} ${m[2]}`;
    if (seen.has(key)) continue;
    seen.add(key);
    eps.push({ method: m[1].toUpperCase(), path: m[2] });
  }
  // 只有路径没有方法的（需求里常这么写）
  for (const m of src.matchAll(/[（(\s`"「](\/[\w\-]+\/[\w\-./{}$:]+)/g)) {
    const p = m[2] || m[1];
    if (!p || seen.has(p)) continue;
    if (eps.some((e) => e.path === p)) continue;
    // 过滤掉明显不是接口路径的（如 / 分隔的普通文本）
    if (!/^\/[a-z][\w\-]*\//i.test(p)) continue;
    seen.add(p);
    eps.push({ method: '', path: p });
  }
  return eps.slice(0, 20);
}

/**
 * 提取状态机的状态取值
 *
 * 实测形态：「待处理 → 处理中 → 已解决」、「状态变为『已完成』」
 *
 * 两轮收紧（都踩过）：
 *   ① 只按「中文词 + 箭头」抓，把「业务服务端→IDaaS」「否则…」
 *      这类流程叙述当成了状态值（7fd39497 抓到 8 个全是噪声）；
 *   ② 再按「状态 X」抓，又把「timestamp 防重放：重放请求拒绝 状态 重放判定」
 *      这种**约束条目里的名词**抓了进来（同一份需求）。
 *
 * 所以判据改为：状态词必须自身以状态前缀开头（待/已/未/处理中…），
 * 或者明确是箭头序列的一环。宁可返回空数组（调用方会降级成中性表述），
 * 也不要拿噪声去替换断言 —— 替换错了比不替换更糟。
 */
function extractStateValues(text) {
  const src = String(text || '');
  const vals = new Set();

  // 状态词前缀白名单。不在这个表里的词一律不当状态
  const STATE_PREFIX = /^(?:待|已|未|正在|处理中|进行中|完成|关闭|取消|驳回|通过|审核中|复核中|草稿|新建|已提交|提交中|支付中|已支付|发货|已发货|收货|已收货|退款|已退款|归档|已归档|失效|已失效|激活|已激活|锁定|已锁定|解绑|已解绑|绑定|已绑定|授权|已授权|冻结|已冻结|上线|已上线|下线|已下线)/;

  const isStateWord = (v) => {
    if (!v) return false;
    const s = v.trim();
    if (s.length < 2 || s.length > 8) return false;
    if (/(?:服务端|客户端|系统|平台|用户|接口|页面|IDaaS|否则|上述|如下|判定|约束|字段|枚举)/.test(s)) return false;
    return STATE_PREFIX.test(s);
  };

  // ① 箭头序列：A → B → C，两端都必须是状态词
  const chainRe = /[「“']?([\u4e00-\u9fa5]{2,8})[」”']?\s*(?:→|->|=>)\s*[「“']?([\u4e00-\u9fa5]{2,8})[」”']?/g;
  for (const m of src.matchAll(chainRe)) {
    if (isStateWord(m[1])) vals.add(m[1].trim());
    if (isStateWord(m[2])) vals.add(m[2].trim());
  }

  // ② 中文流程叙述：「提交后为待处理，领取后变为处理中，完成变为已解决」
  //
  // 这类需求不用箭头，靠「为/变为/转为」串起状态。
  // 两端都取，且必须都是状态词 —— 只取变化后的值会漏掉起始态（如「待处理」）。
  const verbRe = /[「“']?([\u4e00-\u9fa5]{2,8})[」”']?\s*(?:后|时|之后)?\s*(?:变为|变成|转为|置为|更新为|为)\s*[「“']?([\u4e00-\u9fa5]{2,8})[」”']?/g;
  for (const m of src.matchAll(verbRe)) {
    if (isStateWord(m[1])) vals.add(m[1].trim());
    if (isStateWord(m[2])) vals.add(m[2].trim());
  }

  // ③ 「状态变为X」「状态流转到X」——动词必须是变更语义
  for (const m of src.matchAll(/状态(?:值|字段)?\s*(?:变为|变成|转为|流转到|更新为)\s*[「“']?([\w\u4e00-\u9fa5]{2,10})[」”']?/g)) {
    const v = m[1].trim();
    if (v.length >= 2 && v.length <= 10) vals.add(v);
  }

  // ④ 英文状态常量（需求里直接用英文枚举时）
  for (const m of src.matchAll(/\b(pending|processing|in_progress|completed|approved|rejected|failed|cancelled|canceled|open|closed|resolved|paid|shipped)\b/gi)) {
    vals.add(m[1].toLowerCase());
  }

  // 至少要凑出一个「链条」才算这份需求真有状态机：
  // 只有 1 个孤立的词时，多半是从某句话里误抓的，不足以支撑替换断言。
  return vals.size >= 2 ? [...vals].slice(0, 12) : [];
}

/**
 * 提取字段的长度/取值范围约束
 *
 * 只认需求里**明确写了**的，例如「最长 64 位」「1-100 字符」「不超过 200」。
 * 没写就返回空 —— 调用方不得自己补一个默认值。
 */
function extractFieldConstraints(text) {
  const src = String(text || '');
  const out = [];
  // 「clawUid 最长 64 位」「标题 1-100 字符」「最多 200 字符」
  for (const m of src.matchAll(/([\w\u4e00-\u9fa5]{2,20})\s*[^。；\n]{0,10}?(?:最长|最多|不超过|上限|长度)\s*(?:为|是|：|:)?\s*(\d{1,6})\s*(?:个)?\s*(?:字符|字节|位)?/g)) {
    const n = Number(m[2]);
    if (n > 0 && n < 1000000) out.push({ field: m[1].trim(), max: n });
  }
  // 「1-100 字符」「6~32 位」
  for (const m of src.matchAll(/([\w\u4e00-\u9fa5]{2,20})\s*[^。；\n]{0,10}?(\d{1,6})\s*[-~～]\s*(\d{1,6})\s*(?:个)?\s*(?:字符|字节|位)/g)) {
    const lo = Number(m[2]);
    const hi = Number(m[3]);
    if (lo > 0 && hi > lo && hi < 1000000) out.push({ field: m[1].trim(), min: lo, max: hi });
  }
  return out.slice(0, 20);
}

/**
 * 提取「字段 → 所属接口」的映射
 *
 * 用例名说的是字段（如「等价类-creditToken-长度合法」），不含接口名。
 * 光按用例名匹配接口必然匹配不到，全部落到第一个接口 —— 实测任务 26a56e33
 * 就是 183 条用例的步骤**一律**写「调用 /custody/preAuth」，
 * 而 creditToken 属于 validate、loginName 属于 smsSend。
 *
 * 做法：找出每个接口定义所在的那一行/那一段，把它附近的字段名记到该接口名下。
 * 只在需求确实写了「某接口用哪些字段」时才有结果，猜不到就返回空。
 *
 * @returns {Object} 字段名 → {method, path}
 */
function extractFieldEndpointMap(text) {
  const src = String(text || '');
  const map = {};
  if (!src) return map;

  // 逐行扫：一行里既有接口路径、又有「必填/选填 字段列表」的，建立归属
  for (const line of src.split(/\r?\n/)) {
    const epMatch = line.match(/(GET|POST|PUT|PATCH|DELETE)?\s*(\/[\w\-]+\/[\w\-./{}$:]+)/i);
    if (!epMatch) continue;
    const ep = {
      method: (epMatch[1] || '').toUpperCase(),
      path: epMatch[2],
    };

    // 该行里的字段名：中文/英文标识符，出现在「必填」「选填」「Body」「参数」附近
    const fieldPart = line.match(/(?:必填|选填|Body|参数|请求头|headers?)[:：]?\s*([^|。；\n]{2,200})/i);
    const scope = fieldPart ? fieldPart[1] : line;
    for (const m of scope.matchAll(/\b([a-zA-Z_][a-zA-Z0-9_]{2,30})\b/g)) {
      const name = m[1];
      // 过滤掉中文语境里的普通英文单词与接口自身片段
      if (/^(?:http|https|json|body|post|get|put|delete|true|false|null|string|number)$/i.test(name)) continue;
      if (ep.path.includes(`/${name}`)) continue;
      if (!map[name]) map[name] = ep;
    }
  }
  return map;
}

/**
 * 判断需求描述的被测对象有没有「可测的 UI」
 *
 * 不能只看有没有「页面」二字。实测托管系统需求里有 14 处页面/H5/浏览器，
 * 但全是「H5 页面仅做流程状态与页面跳转结果验证，不做 UI 视觉与适配性验证」——
 * 据此判 hasUI=true，就会生成「页面加载返回 200、按钮可见可点击、控制台无 JS 报错」
 * 这类与接口无关的断言（审核判「与 preAuth 接口无关」）。
 *
 * 判据：必须出现**UI 动作词**（按钮/点击/输入框/表单/弹窗/下拉/勾选），
 * 或者在明确否定 UI 之外、UI 名词出现得足够多（≥3 次且没有「不做 UI」声明）。
 */
function detectHasUI(text) {
  const t = String(text || '');
  if (!t) return false;
  // 需求明说不做 UI，直接判无 UI
  if (/不做\s*(?:UI|视觉|适配|前端)|无前端|不含前端|仅以\s*URL|仅做流程状态/.test(t)) return false;
  // 有真实 UI 动作 → 一定是 UI 系统
  if (/按钮|点击|输入框|表单|弹窗|下拉|勾选|菜单项|悬浮|拖拽/.test(t)) return true;

  // 只有 UI 名词、没有动作词的，看有没有接口定义：
  // 接口文档里「页面」「H5」会大量出现（授权页/H5 页面/页面跳转），
  // 但它们不是被测 UI —— 实测托管系统需求 14 处页面/H5，0 处按钮/点击，
  // 却有 10 个接口，判成有 UI 就会生成「页面元素可见」这种无关断言。
  const uiNouns = (t.match(/页面|浏览器|前端|H5|控制台|图标|菜单|布局/g) || []).length;
  if (uiNouns < 3) return false;
  const hasEndpoints = /\b(?:GET|POST|PUT|PATCH|DELETE)\s+\/|\/[\w-]+\/[\w/-]+/.test(t);
  return !hasEndpoints;
}

/**
 * 提取「接口 → 该接口定义的返回码」映射（2026-12-01）
 *
 * 实测审核意见：「preAuth 首次未绑定期望 resultcode=103000，FR-001 应为 103001」
 * —— 全局只有一个成功码（103000）是不够的：同一个系统里不同接口、
 * 不同分支的成功码可以不同（preAuth 未绑定返回授权页是 103001，
 * 已绑定返回令牌才是 103000）。
 *
 * 判据：需求的功能需求表每行既有接口路径、又有 resultcode 取值，
 * 取该行的码值计入这个接口的「允许码集合」。
 * 同一路径出现多行（不同分支）时集合取并集 —— 两个都算对。
 *
 * @param {string} text 需求原文
 * @returns {Object} { '/custody/preAuth': ['103001','103000'], ... }
 */
function extractEndpointCodes(text) {
  const src = String(text || '');
  const map = {};
  if (!src) return map;
  for (const line of src.split(/\r?\n/)) {
    // 只看「含接口路径」的行（表格行或需求条目）
    const paths = [...line.matchAll(/(\/custody\/[\w\-./]+|\/(?:api|v[1-9])\/[\w\-./]+)/g)].map((m) => m[1]);
    if (!paths.length) continue;
    // 该行出现的业务码：resultcode=103000 / resultCode="103001"
    const codes = [...line.matchAll(/result_?code\s*[=:：]\s*["“']?(\d{4,8})["”']?/gi)].map((m) => m[1]);
    if (!codes.length) continue;
    for (const p of paths) {
      if (!map[p]) map[p] = [];
      for (const c of codes) if (!map[p].includes(c)) map[p].push(c);
    }
  }
  return map;
}

/**
 * 提取「接口 → 该接口声明的响应字段」（2026-12-01）
 *
 * 实测审核判：「TC-059/TC-060 断言 /custody/validate 返回 data.authType、
 * platformType、uuid，而需求该接口响应仅 mobile/uid/skillId/bindStatus/bindTime」
 * —— 用例断言了需求从未定义的响应字段，属于编造接口契约。
 *
 * 判据：需求里「接口路径 + 返回/响应/data.xxx」同行出现时，
 * 取该行所有 data.xxx 与「返回 a、b、c」列举的字段名。
 *
 * @param {string} text
 * @returns {Object} { '/custody/validate': ['mobile','uid','skillId','bindStatus','bindTime'] }
 */
function extractEndpointResponseFields(text) {
  const src = String(text || '');
  const map = {};
  if (!src) return map;
  for (const line of src.split(/\r?\n/)) {
    const paths = [...line.matchAll(/(\/custody\/[\w\-./]+|\/(?:api|v[1-9])\/[\w\-./]+)/g)].map((m) => m[1]);
    if (!paths.length) continue;
    // 只处理提到「返回/响应/出参」的行
    if (!/返回|响应|出参/.test(line)) continue;

    const fields = new Set();
    // data.xxx / response.xxx
    for (const m of line.matchAll(/\b(?:data|response|result)\.([A-Za-z_][A-Za-z0-9_]{1,30})/g)) {
      fields.add(m[1]);
    }
    // 「返回 a、b、c」列举（中文顿号/逗号分隔的标识符）
    for (const m of line.matchAll(/返回\s*([A-Za-z_][A-Za-z0-9_]{1,30}(?:\s*[、,，]\s*[A-Za-z_][A-Za-z0-9_]{1,30}){1,12})/g)) {
      for (const f of m[1].split(/[、,，]/)) {
        const name = f.trim();
        if (/^[A-Za-z_][A-Za-z0-9_]{1,30}$/.test(name)) fields.add(name);
      }
    }
    // 「同时含 a、b、c，字段类型…」这类写法（实测 validate 的 bindTime 在这里）
    for (const m of line.matchAll(/含\s*([A-Za-z_][A-Za-z0-9_]{1,30}(?:\s*[、,，]\s*[A-Za-z_][A-Za-z0-9_]{1,30}){1,12})/g)) {
      for (const f of m[1].split(/[、,，]/)) {
        const name = f.trim();
        if (/^[A-Za-z_][A-Za-z0-9_]{1,30}$/.test(name)) fields.add(name);
      }
    }
    // 「返回 xxx」「额外返回 xxx」「直接返回 xxx」单个字段的写法（2026-12-01）
    //
    // 实测漏抓两条导致误报：
    //   「不返回授权页而直接返回 access_token」—— 单个字段，不是顿号列举
    //   「auth 模式下额外返回 maskPhone 掩码」—— 后面跟中文，不是纯标识符
    // 判据：返回/给出/输出 后面跟着的 snake_case 或 camelCase 标识符。
    for (const m of line.matchAll(/(?:返回|给出|输出)\s*([a-z][A-Za-z0-9_]{2,30})(?![A-Za-z0-9_])/g)) {
      fields.add(m[1]);
    }
    if (!fields.size) continue;
    for (const p of paths) {
      if (!map[p]) map[p] = [];
      for (const f of fields) if (!map[p].includes(f)) map[p].push(f);
    }
  }
  return map;
}

/**
 * 提取「原始需求明确标注缺失」的项（2026-12-01）
 *
 * 用户明确要求：「原始需求里本来就缺失的字段与码值那就豁免，
 * 但得在审核结论里说清楚」。
 *
 * 实测托管系统需求本身就写着：
 *   「返回码文档未定义（Q-10）」「错误次数锁定阈值文档未定义」
 *   「accessCode TTL 原文未定义」「mark 格式原文未给」
 * 这些点上交付物只能做假设或不断言 —— 不是编造。
 *
 * 判据：句子里有「未定义/未给出/未提供/待确认/待补充/TBD」这类措辞，
 * 且该句提到具体字段名或码值位置 → 该字段进入豁免清单。
 *
 * @param {string} text
 * @returns {{fields:string[], codes:string[], raw:string[]}}
 */
function extractMissingInSource(text) {
  const src = String(text || '');
  const fields = new Set();
  let codesUnspecified = false;
  const raw = [];
  const MARK = /未定义|未给出|未提供|待确认|待补充|待澄清|未明确|TBD|文档未给/;

  // 按「句」切（中文句号/分号/换行），不是按行 ——
  // 表格行动辄上千字，按行取字段会把整行的所有词都算进来。
  for (const sentence of src.split(/[。；\n]/)) {
    if (!MARK.test(sentence)) continue;
    const clipped = sentence.trim().slice(0, 200);
    if (clipped && raw.length < 40) raw.push(clipped);

    // 只收**紧邻缺失标记**的那个名字（2026-12-01，第二版）
    //
    // 第一版收整个句子里的英文标识符，50 个候选里混进了 custody/validate/smsSend
    // 这类接口名 —— 它们出现在句子里但并不是「被标注缺失的东西」。
    // 判据改为：MARK 之前 30 字内、离 MARK 最近的英文字段名或「XX 的 YY」形态。
    const markIdx = sentence.search(MARK);
    if (markIdx > 0) {
      const before = sentence.slice(Math.max(0, markIdx - 40), markIdx);
      // 最近的英文标识符
      // 用「词尾完整」匹配：要求名字后面紧跟非字母（或正好在 before 结尾），
      // 这样被截断的 'pireTime'（expireTime 的后半）不会被当成字段名。
      const ids = [...before.matchAll(/(?:^|[^A-Za-z0-9_])([A-Za-z][A-Za-z0-9_]{2,30})(?=[^A-Za-z0-9_]|$)/g)];
      if (ids.length) {
        const last = ids[ids.length - 1][1];
        const NOISE = /^(?:the|and|for|not|with|null|true|false|data|code|desc|from|this|that|url|http|https|api|post|get)$/i;
        // 字段名应当含大写（驼峰）或下划线，或全是常见小写词；纯小写短词多半是普通英文
        const looksField = /[A-Z]/.test(last) || /_/.test(last) || last.length >= 5;
        if (!NOISE.test(last) && looksField) fields.add(last);
      }
      // 「XX 的 长度/格式/阈值」形态（中文名词）
      // 中文侧只收「XX 的 长度/格式/阈值 未定义」这种紧凑形态，
      // 且 XX 必须是 2~6 字的名词（'的有效时间窗口数' 这类要剔掉）
      const zh = before.match(/([\u4e00-\u9fa5]{2,6})(?:的)?(?:具体)?(?:值|格式|长度|阈值|上限|范围|文案|规则)\s*$/);
      if (zh && !/^(?:原文|文档|需求|该|此|上述|本条)/.test(zh[1])) {
        fields.add(zh[1]);
      }
    }
    // 「XX 的 具体值/格式/阈值 未定义」
    for (const m of sentence.matchAll(/([\u4e00-\u9fa5]{2,10})(?:的)?(?:具体)?(?:值|格式|长度|规则|阈值|上限|范围|文案)(?:均|也)?(?:未定义|未给出|待确认)/g)) {
      fields.add(m[1]);
    }
    if (/返回码|码值|result_?code|错误码/i.test(sentence)) codesUnspecified = true;
  }
  return { fields: [...fields], codesUnspecified, raw };
}

/**
 * 一次性提取完整需求上下文
 *
 * @param {string} requirementText - 原始需求文本
 * @returns {Object} 上下文；各字段可能为 null/空数组，调用方必须能处理缺失
 */
function deriveRequirementContext(requirementText) {
  const text = String(requirementText || '');
  const success = extractSuccessCode(text);
  const endpoints = extractEndpoints(text);
  return {
    successCode: success,
    errorCodes: extractErrorCodes(text),
    httpCodes: extractHttpCodes(text),
    endpoints,
    fieldEndpointMap: extractFieldEndpointMap(text),
    // 接口级返回码：不同接口/分支的成功码可以不同（preAuth 未绑定是 103001）
    endpointCodes: extractEndpointCodes(text),
    // 接口声明的响应字段：用例断言 data.xxx 时必须出自这里
    endpointResponseFields: extractEndpointResponseFields(text),
    // 原始需求里明确标注缺失的项：这些点上的假设/不断言不算编造
    missingInSource: extractMissingInSource(text),
    hasUI: detectHasUI(text),
    stateValues: extractStateValues(text),
    fieldConstraints: extractFieldConstraints(text),
    // 有没有真正拿到可用的需求上下文（决定模板要不要降级）
    hasAny: !!(success || endpoints.length || extractHttpCodes(text).length),
  };
}

module.exports = {
  deriveRequirementContext,
  detectHasUI,
  extractSuccessCode,
  extractErrorCodes,
  extractHttpCodes,
  extractEndpoints,
  extractFieldEndpointMap,
  extractEndpointCodes,
  extractEndpointResponseFields,
  extractMissingInSource,
  extractStateValues,
  extractFieldConstraints,
};
