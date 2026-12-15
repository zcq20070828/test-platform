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
 * 解析需求里的「返回码表」：`| 103000 | 成功 |` → { '103000': '成功', ... }
 *
 * 2026-12-09：生产任务 5fc4d268 把 103101（错误的请求签名）当成业务成功码，
 * 92 条用例断言「业务成功码 resultcode=103101」。原文码表其实写得很清楚：
 *   103000 成功 / 103001 返回授权页信息 / 103101 错误的请求签名 / …
 * 但 extractSuccessCode 只认「成功码」字样和 `resultcode=NNN` 赋值，
 * 码表这种「码 + 描述」的写法完全读不到 → 返回 null → 调用方无值可用，
 * 模型就自己挑了一个（第一个/第三个码）。
 * 这里把码表读出来，供成功码推导和门禁判断「是不是把错误码当成功码」。
 */
function extractCodeTable(text) {
  const src = String(text || '');
  const table = {};
  // 只认纯码表行：两个单元格、第一格是数字
  for (const m of src.matchAll(/^\|\s*(\d{3,8})\s*\|\s*([^|\n]{1,60})\s*\|\s*$/gm)) {
    const code = m[1];
    const desc = m[2].trim();
    if (!table[code]) table[code] = desc;
  }
  return table;
}

/** 从码表里挑成功码：优先描述恰为「成功」，其次含成功/正常且不含失败词 */
function successCodeFromTable(text) {
  const table = extractCodeTable(text);
  const entries = Object.entries(table);
  if (!entries.length) return null;
  const failWord = /错误|失败|非法|不合法|不能为空|不存在|失效|超时|拒绝|异常|未通过|无权限|越权/;
  const exact = entries.find(([, d]) => /^成功$/.test(String(d).trim()));
  const field = /\bresult_?code\b/i.test(text) ? 'resultcode' : '业务成功码';
  if (exact) return { code: exact[0], field };
  const okDesc = entries.find(([, d]) => !failWord.test(d) && /成功|正常|通过|^ok$/i.test(String(d)));
  if (okDesc) return { code: okDesc[0], field };
  return null;
}

/**
 * 从需求文本里提取业务成功码
 *
 * 实测形态：
 *   · `resultcode="103000"`              ← 引号包裹，最常见
 *   · `resultCode=“103000”`              ← 中文引号
 *   · `resultcode=103000`
 *   · `成功码 103000` / `成功码为 103000`
 *   · `原文 resultcode=“103000”、resultDesc=“成功”`
 *   · 返回码表 `| 103000 | 成功 |`（2026-12-09 补，见 extractCodeTable）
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
  //
  // 还必须**不跨句/不跨列表分隔**（2026-12-04）：
  // 实测任务 44345f3b 的全局成功码被抽成 1001，而原文是
  // 「前 1000 次全部正常返回成功码；第 1001 次被限流拒绝」——
  // 原来的 `[^\d]{0,12}` 允许跨过分号，把「第 1001 次」当成成功码，
  // 于是 4 条 IT-API 用例断言「resultcode=1001」（原文成功码是 103000），
  // 三个审核员都判「编造成功码」，任务被否决。
  // 现在窗口内不允许出现分号/句号/逗号顿号/竖线等分隔符。
  const labeledRe = /(?:成功码|成功返回码|业务成功码)([^0-9；;。.\n|，,、）)】\]]{0,12})(\d{3,8})/gi;
  for (const m of src.matchAll(labeledRe)) {
    const before = src.slice(Math.max(0, m.index - 6), m.index);
    if (/非|不是|并非|错误|失败/.test(before)) continue;   // 「非成功码（103308）」不算
    return { code: m[2], field: '业务成功码' };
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
  // 文档只有「码 + 描述」的返回码表、没有任何赋值/标注写法时，
  // 从码表里取（2026-12-09，生产 5fc4d268：码表 103000=成功，模型却挑了 103101）
  if (!candidates.length) return successCodeFromTable(src);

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
    // 分不出成功/失败 → 先看码表；码表也没有就交给调用方降级
    return successCodeFromTable(src);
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
  /**
   * 只收业务方法（2026-12-01）
   *
   * 实测任务 7c520ec3：约 40 条字段长度用例统一调用
   * `OPTIONS /custody/getAuthUrlInfo` —— OPTIONS/HEAD 是协议预检，
   * 不是被测业务接口；把它们当接口会生成「对预检请求断言业务码」这类无意义用例。
   */
  const re = /\b(GET|POST|PUT|PATCH|DELETE)\s+(\/[\w\-./{}$:]+)/gi;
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
    /**
     * 排除本机文件路径（2026-12-01）
     *
     * 实测事故：附件注入时会在正文里写一行 `[原文件] /Users/xxx/runtime/uploads/batch-xxx/`，
     * 它被当成「无方法的接口路径」收进来，于是接口码值检查去匹配
     * /Users/.../batch-xxx/ 这个假接口，永远匹配不上。
     * 判据：常见系统根目录前缀一律排除。
     */
    if (/^\/(?:Users|home|var|tmp|opt|mnt|private|Volumes|root|etc|usr|data|srv)\//i.test(p)) continue;
    // 带文件扩展名的也不是接口
    if (/\.(?:md|txt|json|ya?ml|docx?|xlsx?|pdf|png|jpe?g|html?|csv|log|zip)$/i.test(p)) continue;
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

  /**
   * 先排除**非业务接口的 URL**（2026-12-07 修）
   *
   * 实测任务 c80c0a69：需求文档里带了一个飞书文档链接
   * `https://xxx.feishu.cn/docx/KPEAd1m9uoJ5bnxOPRLciHSbnff`，
   * 本函数把 `/docx/KPEAd1m…` 当成接口路径，并把同一段里的
   * feishu / openbrd / doc_app_id / blockId / blockType 这些**飞书 OpenAPI 字段**
   * 记成了业务字段。后果：
   *   · 生成器按字段名反查接口，造出 `/api/token/consume` 这类不存在的路径；
   *   · 门禁的 checkInventedEndpoints 判「虚构接口」，整份 99.6% 可用的交付物不过。
   * 判据：路径首段是文档/协作平台/静态资源/跳转类前缀时跳过整行。
   */
  const NON_BIZ_PATH = /^\/(?:Users|home|private|Volumes|var|tmp|opt|mnt|root|etc|usr|data|srv)\b/i;
  // 文档/协作平台与静态资源类前缀（不含 Users 这类本地路径，见上一条）
  const NON_BIZ_PATH2 = /^\/(?:docx|docs|doc|sheets?|slides?|wiki|drive|file|files|s|goto|redirect|cookie|assets?|static|images?|img|css|js|fonts?)\b/i;
  // 文档协作平台的第三方字段：不是被测系统的业务字段
  const DOC_PLATFORM_FIELDS = /^(?:feishu|lark|openbrd|open_?id|doc_?app_?id|blockId|blockType|block_?id|block_?type|tenant_?key|obj_?token|wiki_?token|file_?token|revision|spreadsheetToken)$/i;

  // 逐行扫：一行里既有接口路径、又有「必填/选填 字段列表」的，建立归属
  for (const line of src.split(/\r?\n/)) {
    /**
     * App 深链不是 HTTP 接口（2026-12-07）
     *
     * 实测 c80c0a69：原文「安卓 IOS 客户端内直接跳：mcloud://main/navigationColumn?params=…」
     * 被抽成接口 /main/navigationColumn，进而让生成器给字段编出调用路径。
     * 判据：`scheme://` 形式（mcloud://、app://、myapp://）整行跳过。
     */
    if (/[a-zA-Z][a-zA-Z0-9+.\-]*:\/\//.test(line) && !/^\s*(?:GET|POST|PUT|PATCH|DELETE)/i.test(line)) continue;
    const epMatch = line.match(/(GET|POST|PUT|PATCH|DELETE)?\s*(\/[\w\-]+\/[\w\-./{}$:]+)/i);
    if (!epMatch) continue;
    const epPath = epMatch[2];
    if (NON_BIZ_PATH.test(epPath) || NON_BIZ_PATH2.test(epPath)) continue;   // 本地路径/文档链接/静态资源，不是业务接口
    const ep = {
      method: (epMatch[1] || '').toUpperCase(),
      path: epPath,
    };

    // 该行里的字段名：中文/英文标识符，出现在「必填」「选填」「Body」「参数」附近
    const fieldPart = line.match(/(?:必填|选填|Body|参数|请求头|headers?)[:：]?\s*([^|。；\n]{2,200})/i);
    const scope = fieldPart ? fieldPart[1] : line;
    for (const m of scope.matchAll(/\b([a-zA-Z_][a-zA-Z0-9_]{2,30})\b/g)) {
      const name = m[1];
      // 过滤掉中文语境里的普通英文单词与接口自身片段
      if (/^(?:http|https|json|body|post|get|put|delete|true|false|null|string|number)$/i.test(name)) continue;
      // 文档平台元数据字段不是业务字段（2026-12-07）
      if (DOC_PLATFORM_FIELDS.test(name)) continue;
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
 * 提取「接口 → 该接口定义的返回码」映射（2026-12-01，2026-12-10 改为分段）
 *
 * 实测审核意见：「preAuth 首次未绑定期望 resultcode=103000，FR-001 应为 103001」
 * —— 全局只有一个成功码（103000）是不够的：同一个系统里不同接口、
 * 不同分支的成功码可以不同（preAuth 未绑定返回授权页是 103001，
 * 已绑定返回令牌才是 103000）。
 *
 * 需求正文有两种常见写法，都要支持：
 *   A) 「接口地址：/custody/preAuth」独立成行，返回码示例在几十行之后（真实需求文档）。
 *      第一版按「同一行既有路径又有 resultcode」取，这种写法永远拿不到 →
 *      endpointCodes 恒为 {} → checkEndpointSuccessCodes 整项 skipped。
 *   B) 功能需求表格里每行同时给出接口与码（需求分析报告的「功能需求清单」）：
 *      `| FR-001 | 预凭证—未绑定 | POST /custody/preAuth | ①无绑定记录 → resultcode="103001" |`
 *
 * 两种都按「路径 → 码并集」累计；同一路径多行（不同分支）时取并集，两个都算对。
 *
 * @param {string} text 需求原文
 * @returns {Object} { '/custody/preAuth': ['103001','103000'], ... }
 */
function extractEndpointCodes(text) {
  const src = String(text || '');
  const map = {};
  if (!src) return map;
  const lines = src.split(/\r?\n/);
  const PATH_IN_LINE = /(\/custody\/[\w\-./]+|\/(?:api|v[1-9])\/[\w\-./]+)/g;
  // JSON 形态是 `"resultCode": "103000"` —— 键名后的引号在冒号之前，
  // 原来的 `result_?code\s*[=:：]` 在 JSON 上一处也匹配不到，
  // 这也是 endpointCodes 恒为 {} 的第二个原因（2026-12-10）。
  const CODE_RE = /result_?code["”']?\s*[=:：]\s*["“']?(\d{4,8})["”']?/gi;

  const addCodes = (paths, codes) => {
    for (const p of paths) {
      if (!map[p]) map[p] = [];
      for (const c of codes) if (!map[p].includes(c)) map[p].push(c);
    }
  };

  let currentPaths = [];
  for (const line of lines) {
    const codes = [...line.matchAll(CODE_RE)].map((m) => m[1]);
    const addr = /接口地址\s*[:：]\s*(\/[^\s，。；,;]+)/.exec(line);

    if (addr) {
      // 写法 A：开启新的接口段
      currentPaths = [addr[1].replace(/[）)]$/, '')];
      if (codes.length) addCodes(currentPaths, codes);
      continue;
    }

    /**
     * 写法 B：本行自带路径 + 码（表格行 / 需求条目）。
     *
     * 必须要求「同一行同时有路径和码」——这正是第一版的判据，
     * 对写法 A 无效，但对写法 B 是唯一正确的判据。
     * 放在分段逻辑之前判，避免被 `currentPaths` 覆盖。
     */
    const linePaths = [...line.matchAll(PATH_IN_LINE)].map((m) => m[1]);
    if (linePaths.length && codes.length) {
      addCodes([...new Set(linePaths)], codes);
    }

    // 段内码值（写法 A 的后续行）
    const headingLike = linePaths.length && /接口名称|接口说明|接口描述|接口地址/.test(line);
    if (headingLike) currentPaths = [...new Set(linePaths)];
    if (!currentPaths.length || !codes.length) continue;
    addCodes(currentPaths, codes);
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
/**
 * 抽取需求条目，供九维必测点做「关联需求」回溯（2026-12-14）
 *
 * 为什么需要：必测点用例过去把「关联需求」写成「九维必测点 D1」或「未映射」，
 * 实测 64/166 条（43%）无法回溯，审核判「跨环节承接整列断裂」。
 * 但直接把探针硬映射到 FR 编号又会造假 —— 需求里根本没有这些编号。
 *
 * 所以分两种口径：
 *   · 原文有显式编号（FR-/NFR-/API-）→ 用真编号；
 *   · 原文只有「1. 2. 3.」这种编号列表 → 记为「需求第 N 条」，**不发明 FR 编号**
 *     （编造的 FR 编号会被门禁判 orphanRequirement，历史踩过）。
 * 一条都抽不到时返回空数组，调用方据此写「需求未定义该场景」。
 *
 * @param {string} text
 * @returns {Array<{id:string, label:string, kind:'explicit'|'ordinal', text:string}>}
 */
function extractRequirementItems(text) {
  const src = String(text || '');
  const out = [];
  const seen = new Set();

  // ① 显式编号：表格行 `| FR-001 | 名称 |` 或列表 `FR-001 名称`
  const explicitRe = /(?:^|\|)\s*((?:FR|NFR|API)-\d{1,4})\s*(?:\||[:：\s])\s*([^\n|]{2,120})/gi;
  for (const m of src.matchAll(explicitRe)) {
    const id = m[1].toUpperCase();
    if (seen.has(id)) continue;
    seen.add(id);
    // 整行文本一并保留（名称 + 描述 + 验收标准）：需求分析报告的表格里
    // 名称只占 10 来字，探针概念词（如「对账」「越权」「脱敏」）多在描述/验收标准列，
    // 只取名称会让 42 个必测点映射率只有 6/42（实测）；带上整行后 30/42
    const line = src.split('\n').find((l) => l.includes(id) && /^\s*\|/.test(l)) || '';
    const whole = line.replace(/^\s*\||\|\s*$/g, '').split('|').map((x) => x.trim()).filter(Boolean).join(' ');
    out.push({ id, label: id, kind: 'explicit', text: (whole || String(m[2] || '')).trim() });
  }

  // ② 编号列表：`1. xxx` / `2、xxx`。只在没有显式编号时才用，
  //    否则同一段需求会出现两套编号，映射结果不稳定。
  if (!out.length) {
    const ordinalRe = /^\s*(\d{1,2})\s*[.、)）]\s*([^\n]{6,200})$/gm;
    for (const m of src.matchAll(ordinalRe)) {
      const n = Number(m[1]);
      if (!Number.isFinite(n) || n < 1 || n > 50) continue;
      const label = `需求第 ${n} 条`;
      if (seen.has(label)) continue;
      seen.add(label);
      out.push({ id: label, label, kind: 'ordinal', text: String(m[2] || '').trim() });
    }
  }

  return out;
}

/**
 * 必测点语义 → 需求里可能出现的概念词（2026-12-14）
 *
 * 为什么不能用字符重合：首版拿探针标题的二元组去 includes 需求条目，
 * 「合法登录态下的主流程可用」和「未登录访问受限页」都含「登录」，
 * 于是把主流程挂到了第 5 条（受限页）——词面相近、语义相反，属错误归因。
 * 反过来换成严格阈值后，带 FR 编号的需求也一条都匹配不上。
 *
 * 所以按**测试意图**映射：探针讲了什么概念，就去需求里找承载该概念的那几条。
 * 命中 2 个及以上概念词才算，且允许一条用例挂多条需求（登录成功确实同时对应
 * 「正确凭据登录」和「返回 token」两条）。
 */
const PROBE_CONCEPTS = [
  // generic=true：几乎所有用例都会提到登录。一旦命中更具体的概念
  // （网络/终端/性能/兼容…），就不再采用它，否则「锁屏解锁后会话正确」
  // 会被挂到「用户名密码登录」那条需求上（实测踩到）
  { key: 'login', generic: true, probe: /登录|凭证|会话|token|登录态/i, req: ['登录', 'token', '凭据', '认证', '会话', '跳转首页'] },
  { probe: /密码|锁定|错误次数/, req: ['密码', '锁定', '错误次数', '失败次数'] },
  { probe: /越权|鉴权|权限|租户|角色/, req: ['权限', '越权', '鉴权', '403', '角色', '只能查看'] },
  { probe: /状态迁移|状态流转|合法状态|非法状态/, req: ['状态', '流转', '迁移', '已支付', '待支付'] },
  { probe: /取消|撤销|回滚|幂等|重复操作|重复提交/, req: ['取消', '撤销', '回滚', '幂等', '重复', '只生效一次'] },
  { probe: /边界|长度|超长|过短|min|max/i, req: ['长度', '字符', '位', '范围', '最多', '上限', '下限', '不得超过'] },
  { probe: /空值|必填|缺失|为空/, req: ['必填', '为空', '缺失', '非空', '不传'] },
  { probe: /格式|类型|非法|不合法|合法值/, req: ['格式', '类型', '非法', '合法', '校验'] },
  { probe: /性能|响应时间|并发|吞吐|大数据量|资源耗尽/, req: ['响应', '秒', '毫秒', '并发', 'TPS', '耗时', '超时'] },
  { probe: /网络|断网|弱网|超时|重连|长连接/, req: ['网络', '断网', '超时', '重试', '重连', '长连接'] },
  { probe: /兼容|浏览器|分辨率|终端|锁屏|切后台|多标签|刷新/, req: ['浏览器', '分辨率', '终端', '客户端', 'APP', 'H5', '多端'] },
  { probe: /库存|订单|金额|优惠|商品|支付/, req: ['库存', '订单', '金额', '优惠', '商品', '支付', '回调', '签名'] },
  { probe: /脱敏|敏感|隐私|明文/, req: ['脱敏', '敏感', '隐私', '明文', '掩码'] },
  { probe: /注入|攻击|脚本|payload/i, req: ['注入', '攻击', '转义', '校验', '特殊字符'] },
];

/**
 * 把一条必测点映射到相关的需求条目（2026-12-14）
 *
 * @param {{title?:string, action?:string, assertion?:string}} probe
 * @param {Array} items - extractRequirementItems 的输出
 * @param {Object} [options]
 * @param {number} [options.maxLabels=3]
 * @returns {{labels:string[], matched:boolean}}
 */
function mapProbeToRequirements(probe, items, options = {}) {
  const list = Array.isArray(items) ? items : [];
  const maxLabels = Number(options.maxLabels) > 0 ? Number(options.maxLabels) : 3;
  if (!list.length) return { labels: [], matched: false };

  const probeText = `${probe?.title || ''} ${probe?.action || ''} ${probe?.assertion || ''}`;
  const hits = PROBE_CONCEPTS.filter((c) => c.probe.test(probeText));
  // 专用概念优先（2026-12-14）：「登录」这种通用概念几乎每条用例都沾边，
  // 一旦同时命中网络/终端/性能/兼容等专用概念，就丢掉通用概念，
  // 否则「锁屏解锁后会话正确」会被挂到「用户名密码登录」那条需求上。
  const specific = hits.filter((c) => !c.generic);
  const chosen = specific.length ? specific : hits;
  const concepts = new Set();
  for (const c of chosen) for (const w of c.req) concepts.add(w);
  if (!concepts.size) return { labels: [], matched: false };

  const scored = [];
  for (const item of list) {
    const itemText = String(item.text || '');
    let score = 0;
    for (const w of concepts) if (itemText.includes(w)) score += 1;
    // 需求条目自己提到的接口/字段名命中也算（端点级证据）
    if (score > 0) scored.push({ item, score });
  }
  if (!scored.length) return { labels: [], matched: false };

  scored.sort((a, b) => b.score - a.score);
  const top = scored[0].score;
  // 只取与最高分同档的条目，且至少命中 2 个概念词；
  // 这样「登录」这种高频词单独出现不会把一堆无关条目挂上去
  if (top < 2) return { labels: [], matched: false };
  const labels = [];
  for (const s of scored) {
    if (s.score < top) break;
    if (labels.length >= maxLabels) break;
    if (!labels.includes(s.item.label)) labels.push(s.item.label);
  }
  return { labels, matched: labels.length > 0 };
}

function extractMissingInSource(text) {
  const src = String(text || '');
  const MARK = /未定义|未给出|未提供|待确认|待补充|待澄清|未明确|TBD|文档未给/;

  /**
   * 「这个英文标识符在原文里**真的被当成字段用过**吗」
   *
   * 只靠「离缺失标记最近」不够 —— 实测 29 个候选里有 6 个是纯噪声：
   *   AES / TTL / Redis / Body / API / NFR
   * 它们出现在句子里，但从来不是字段（是算法名、缩写、技术组件、章节号）。
   * 而真正的字段一定会在需求里以「必填/选填 X」「data.X」「X=」出现。
   *
   * 判据：必须有至少一处「字段语境」的用法。
   * 这一步把噪声从 29 降到 20 左右，且不会误删真字段
   * （devId 3 次、type 4 次、interfaceVersion 7 次都保留）。
   */
  const usedAsField = (name) => {
    const n = String(name);
    const rx = new RegExp(
      `(?:必填|选填)[^\\n]{0,40}\\b${n}\\b`
      + `|\\bdata\\.${n}\\b`
      + `|\\b${n}\\s*[=＝]`
      + `|字段[^\\n]{0,10}\\b${n}\\b`
      // 名字后面直接跟属性词（「accessCode 的有效期…未定义」）也算——
      // 紧邻缺失标记本身就是它被当作字段讨论的证据，
      // 不要求全文另有「必填/选填」旁证（短输入常常没有）。
      + `|\\b${n}\\s*(?:的)?\\s*(?:值|格式|长度|有效期|阈值|上限|下限|范围|TTL|语义|口径)`,
      'i',
    );
    return rx.test(src);
  };

  /**
   * 「缺失标记修饰的是这个字段吗」
   *
   * 必须紧邻，且中间不能隔着别的实词。
   * 实测噪声来源：
   *   「可用 ClientSecret 前16位 AES 解密还原（推断，待确认）」
   *     → 待确认修饰整句结论，不是 AES
   *   「客户端不获得 token（失败提示待确认）」
   *     → 缺的是提示，不是 token
   * 判据：名字与 MARK 之间**只允许**出现「的 / 取值 / 格式 / 具体 / 值 / 、」
   * 这类修饰词，不能有动词或其它名词。
   */
  /**
   * 名字与缺失标记之间允许出现的字（2026-12-01，第三版）
   *
   * 实测真实的写法有：
   *   「accessCode TTL 原文」（紧跟「原文」）
   *   「devId）缺失的错误码原文」（隔着「）缺失的错误码」）
   *   「timestamp 防重放的有效时间窗口数值」（隔着「防重放的有效时间窗口」）
   * 而噪声是：
   *   「AES 解密还原为原手机号（推断，待确认）」← 中间有动词「解密还原为」
   *   「客户端不获得 token（失败提示待确认）」← 中间有动词「不获得」
   *
   * 判据：中间**不得出现动词**（获得/返回/解密/还原/调用/生成/触发/写入 等），
   * 也不得出现句读（，,）。其余（括号、量词、属性词）允许。
   */
  const VERB_LIKE = /获得|返回|解密|加密|还原|调用|生成|触发|写入|读取|查询|校验|判断|处理|展示|携带|提供|传递|指定|选择|使用|进行|进入|跳转|失败|成功/;
  const adjacentOk = (between) => {
    const t = String(between || '');
    if (/[，,]/.test(t)) return false;          // 跨了逗号 → 不是同一个话题
    if (VERB_LIKE.test(t)) return false;        // 中间有动词 → 缺的是动作结果，不是这个字段
    return true;
  };

  const fields = new Set();
  let codesUnspecified = false;
  const raw = [];

  for (const sentence of src.split(/[。；\n]/)) {
    if (!MARK.test(sentence)) continue;
    const clipped = sentence.trim().slice(0, 200);
    if (clipped && raw.length < 40) raw.push(clipped);

    const markIdx = sentence.search(MARK);
    if (markIdx <= 0) continue;
    // 标记前 30 字（放宽一点，让「X 的 取值 未给出」整段落在窗口里）
    const before = sentence.slice(Math.max(0, markIdx - 30), markIdx);

    // ① 英文标识符：从后往前找**第一个通过全部校验**的（2026-12-01 第六版）
    //
    // 取「最后一个」会踩坑：`accessCode 的有效期 TTL 原文未定义` 里
    // 最后一个是 TTL（噪声词），排除后就什么都不剩了，
    // 而真正被标注缺失的 accessCode 在它前面。
    const NOISE = /^(?:the|and|for|not|with|null|true|false|data|code|desc|from|this|that|url|http|https|api|post|get|body|ddl|sql|nfr|fr|ttl|aes|md5|sha|json|xml|html|csv|id|key)$/i;
    const ids = [...before.matchAll(/(?:^|[^A-Za-z0-9_])([A-Za-z][A-Za-z0-9_]{2,30})(?=[^A-Za-z0-9_]|$)/g)];
    for (let i = ids.length - 1; i >= 0; i -= 1) {
      const m = ids[i];
      const name = m[1];
      if (NOISE.test(name)) continue;
      const afterName = before.slice((m.index || 0) + m[0].length);
      if (!adjacentOk(afterName)) continue;
      if (!usedAsField(name)) continue;
      fields.add(name);
      break;   // 只收离缺失标记最近的那一个真字段
    }

    // ② 中文：「XX 的 取值/格式/阈值 未给出」——XX 必须紧邻属性词
    /**
     * 中文侧：只收「已知字段类型词 + 属性」的严格形态（2026-12-01 第四版）
     *
     * 实测噪声：「timestamp 防重放的有效时间窗口数值未定义」
     * 被抽成「效时间窗口数」—— 它描述的是**窗口数值**，不是字段名。
     * 而且这种中文短语进清单毫无用处：用例里断言的是英文字段。
     *
     * 判据收紧到：XX 必须是需求里常见的字段概念（验证码/手机号/密码/令牌/
     * 长度/有效期…），且后面紧跟属性词。抽不准就不收 ——
     * 中文侧本来就只是补充，宁可少收也不要放噪声进豁免清单。
     */
    /**
     * 中文侧：整串必须**就是**一个已知字段概念 + 属性词（2026-12-01 第五版）
     *
     * 前几版一直在「窗口大小选多大」上打转，结果 `有效期\s时间窗口数值`
     * 被截成「效时间窗口数」—— 起点错位、结尾是「数」。
     * 现在改成：用已知词逐个匹配，要求「词 + 可选 的 + 属性词」**整段恰好**结束在
     * 缺失标记前。不靠 {2,6} 猜长度。
     */
    const ZH_FIELD_WORDS = [
      '验证码', '手机号', '密码', '令牌', '凭证', '签名', '时间戳', '有效期',
      '长度', '序号', '编号', '状态', '类型', '金额', '数量', '名称', '地址',
      '密钥', '密文', '明文', '授权码', '票据', '白名单', '限流', '频次', '并发',
    ];
    const ATTR = '(?:的)?(?:具体)?(?:值|格式|长度|阈值|上限|下限|范围|文案|语义|口径)';
    for (const word of ZH_FIELD_WORDS) {
      if (new RegExp(`${word}\\s*${ATTR}\\s*$`).test(before)) {
        fields.add(word);
        break;
      }
    }

    if (/返回码|码值|result_?code|错误码/i.test(sentence)) codesUnspecified = true;
  }
  return { fields: [...fields], codesUnspecified, raw };
}

/**
 * 提取签名串的字段构成（2026-12-03）
 *
 * 需求原文常见写法：
 *   「| sign | 字符串 | 是 | Md5对字符串（clientId+interfaceVersion+timestamp+traceId）进行hash处理 |」
 *   「sign 为指定字段串的 Md5（clientId+interfaceVersion+timestamp+traceId+clawUid+...）」
 *
 * 这是**确定性可提取**的规则：签名串由哪几个字段按顺序拼接而成。
 * 实测任务 37280014：#2 —— 原文 smsSend 明确是四字段
 * （clientId+interfaceVersion+timestamp+traceId），而 TC-009 第 4 组按五字段
 * （多加了 loginName）算 sign 并期望 103000，与原文定义冲突，审核判 fact major。
 *
 * @param {string} text
 * @returns {Array<{fields:string[], raw:string, near?:string}>} 去重后的签名构成列表
 */
function extractSignCompositions(text) {
  const src = String(text || '');
  const out = [];
  const seen = new Set();

  // 形态一：括号里用 + 连接的字段清单，前面 30 字内出现 sign/Md5/hash
  const RE_BRACKET = /(?:sign|签名)[^。\n]{0,60}?[（(]([A-Za-z][A-Za-z0-9_]*(?:\s*[+＋]\s*[A-Za-z][A-Za-z0-9_]*){1,12})[)）]/gi;
  for (const m of src.matchAll(RE_BRACKET)) {
    const fields = m[1].split(/\s*[+＋]\s*/).map((x) => x.trim()).filter(Boolean);
    if (fields.length < 2) continue;
    const key = fields.map((f) => f.toLowerCase()).sort().join('|');
    if (seen.has(key)) continue;
    seen.add(key);
    const near = src.slice(Math.max(0, m.index - 60), m.index + m[0].length).replace(/\s+/g, ' ');
    out.push({ fields, raw: m[0].trim(), near });
  }

  // 形态二：表格里「Md5对字符串（A+B+C）」独立出现（sign 在别的单元格）
  const RE_MD5 = /Md5\s*对?字符串[^（(]{0,10}[（(]([A-Za-z][A-Za-z0-9_]*(?:\s*[+＋]\s*[A-Za-z][A-Za-z0-9_]*){1,12})[)）]/gi;
  for (const m of src.matchAll(RE_MD5)) {
    const fields = m[1].split(/\s*[+＋]\s*/).map((x) => x.trim()).filter(Boolean);
    if (fields.length < 2) continue;
    const key = fields.map((f) => f.toLowerCase()).sort().join('|');
    if (seen.has(key)) continue;
    seen.add(key);
    const near = src.slice(Math.max(0, m.index - 60), m.index + m[0].length).replace(/\s+/g, ' ');
    out.push({ fields, raw: m[0].trim(), near });
  }

  return out;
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
    // 返回码表（code → 描述）：门禁据此判「成功断言用了错误码」
    codeTable: extractCodeTable(text),
    fieldEndpointMap: extractFieldEndpointMap(text),
    // 接口级返回码：不同接口/分支的成功码可以不同（preAuth 未绑定是 103001）
    endpointCodes: extractEndpointCodes(text),
    // 接口声明的响应字段：用例断言 data.xxx 时必须出自这里
    endpointResponseFields: extractEndpointResponseFields(text),
    // 原始需求里明确标注缺失的项：这些点上的假设/不断言不算编造
    missingInSource: extractMissingInSource(text),
    // 需求条目（2026-12-14）：九维必测点的「关联需求」列从这里取真编号。
    // 2026-12-15 口径调整（用户要求）：
    //   · 原始需求（无 FR/NFR/API 编号体系）→ 关联需求列**留空**，审核不审这一列；
    //   · 测试需求/需求分析报告（有编号体系）→ 正常映射并审核。
    requirementItems: extractRequirementItems(text),
    // 原文有没有可引用的需求编号体系（≥2 个显式 FR/NFR/API 编号，与门禁同口径）
    hasIdSystem: (() => {
      const ids = new Set([...text.matchAll(/\b((?:FR|NFR|API|REQ|UC)-\d{1,4})\b/gi)].map((m) => m[1].toUpperCase()));
      return ids.size >= 2;
    })(),
    hasUI: detectHasUI(text),
    stateValues: extractStateValues(text),
    fieldConstraints: extractFieldConstraints(text),
    // 签名串由哪些字段拼成（2026-12-03）：用例里的 sign 必须按这个清单算
    signCompositions: extractSignCompositions(text),
    /**
     * 需求本身有没有长连接 / 电商域（2026-12-04）
     *
     * 门禁的 checkTemplateResidue 早就支持 hasStreaming / hasCommerce 豁免，
     * 但这两个值**从来没有被传进来**（reqContext 里没这两个字段），
     * 于是「SSE」「pageNum」这类词一律被判模板残留。
     * 实测任务 2299dc51 的 TC-170 前置写「已建立长连接（轮询或 SSE）」被判残留，
     * 而该需求确实没有任何长连接定义 —— 判得对，但得先把判据接通。
     */
    hasStreaming: /\bSSE\b|EventSource|WebSocket|长连接|断流重连|事件流|实时推送/.test(text),
    hasCommerce: /库存|超卖|SKU|优惠券|购物车|下单|订单号|商品/.test(text),
    // 有没有真正拿到可用的需求上下文（决定模板要不要降级）
    hasAny: !!(success || endpoints.length || extractHttpCodes(text).length),
  };
}

module.exports = {
  deriveRequirementContext,
  detectHasUI,
  extractSuccessCode,
  extractCodeTable,
  extractErrorCodes,
  extractHttpCodes,
  extractEndpoints,
  extractFieldEndpointMap,
  extractEndpointCodes,
  extractEndpointResponseFields,
  extractMissingInSource,
  extractRequirementItems,
  mapProbeToRequirements,
  extractStateValues,
  extractFieldConstraints,
  extractSignCompositions,
};
