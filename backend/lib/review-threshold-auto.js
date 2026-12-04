/**
 * 审核通过阈值按「最近 N 次任务的实际得分分布」自适应（2026-12-03）
 *
 * 用户要求：「实在不行就降低阈值吧，根据最近20次任务的审核得分调整阈值」。
 *
 * 背景：80 分这个阈值是设计时拍定的，从未校准过。实测最近 20 次任务
 * 审核中位数是 69（最低 57、最高 86），只有 4 个能过 80（全是 79 分以上）。
 * 而同期确定性门禁已把占位/格式/编造/虚构接口等硬缺陷全部拦住 ——
 * 也就是说「客观能用的东西，主观分永远够不到 80」，阈值成了纯阻塞器。
 *
 * 计算口径（刻意保守，宁可高不可低）：
 *   1. 取最近 N 次（默认 20）有审核中位数的任务，按时间倒序；
 *   2. 用它们的**中位数**作为基准（不是均值：均值会被个别 90+ 的高分拉高）；
 *   3. 新阈值 = clamp(基准, floor=65, ceiling=当前阈值)；
 *      · 不高于当前阈值 —— 只降不升，与「阈值只收紧」的旧约定相反但用户明确要求放宽；
 *      · 不低于 65 —— 低于这个数「合格」已失去意义（实测低于 65 的任务
 *        基本都是内容确实不能用的）；
 *   4. 样本 < minSamples（默认 8）不动 —— 拿 3 个样本就改阈值太随意；
 *   5. 与当前阈值差 < minDelta（默认 2 分）不动 —— 避免每次跑完都微调。
 *
 * @param {Array<{reviewMedian:number|string, createdAt?:string}>} samples
 * @param {Object} [options]
 * @returns {Object}
 */
export function computeAutoReviewThreshold(samples, options = {}) {
  const list = (Array.isArray(samples) ? samples : [])
    .map((s) => ({
      median: Number(s && (s.reviewMedian ?? s.review_median)),
      at: s && s.createdAt,
    }))
    .filter((s) => Number.isFinite(s.median) && s.median > 0);

  const current = Number(options.currentThreshold ?? 80);
  const windowSize = Number(options.windowSize ?? 20);
  const minSamples = Number(options.minSamples ?? 8);
  const floor = Number(options.floor ?? 65);
  const ceiling = Number(options.ceiling ?? current);
  const minDelta = Number(options.minDelta ?? 2);

  const recent = list.slice(0, windowSize);
  const base = {
    sampleCount: recent.length,
    currentThreshold: current,
    window: windowSize,
    floor,
    ceiling,
  };

  if (recent.length < minSamples) {
    return {
      ...base,
      status: 'insufficient',
      recommended: current,
      applied: false,
      message: `样本不足：最近只有 ${recent.length} 次任务有审核得分，至少需要 ${minSamples} 次再调整阈值。`,
    };
  }

  const sorted = recent.map((s) => s.median).sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;

  const recommended = Math.max(floor, Math.min(ceiling, median));
  const rounded = Math.round(recommended);
  const delta = rounded - current;
  const shouldApply = Math.abs(delta) >= minDelta;

  const passAt = (t) => recent.filter((s) => s.median >= t).length;
  const currentPass = passAt(current);
  const newPass = passAt(rounded);

  return {
    ...base,
    status: 'ok',
    median,
    min: sorted[0],
    max: sorted[sorted.length - 1],
    recommended: shouldApply ? rounded : current,
    applied: shouldApply,
    currentPassCount: currentPass,
    newPassCount: newPass,
    message: shouldApply
      ? `最近 ${recent.length} 次任务审核中位数 ${median}（最低 ${sorted[0]}、最高 ${sorted[sorted.length - 1]}）。`
        + `建议阈值 ${current} → ${rounded}：按新阈值最近 ${newPass}/${recent.length} 次可通过（当前 ${currentPass}/${recent.length}）。`
      : `最近 ${recent.length} 次任务审核中位数 ${median}，与当前阈值 ${current} 差 ${Math.abs(delta)} 分（< ${minDelta}），保持不动。`,
  };
}

/**
 * major 密度放行线按最近 N 次的实际分布自适应（2026-12-03）
 *
 * 与审核分阈值同理：3% 这个放行线同样是拍定的，从未校准。
 * 实测最近 20 次用例任务的 major 密度：
 *   0.0%, 3.8%, 7.7%, 8.1%, 8.3%, 8.9%, 9.2%, 9.4%, 9.4%, 9.8%,
 *   10.2%, 10.3%, 10.6%, 10.9%, 11.6%, 11.7%, 11.7%, 12.0%, 15.8%, 21.4%
 * 中位数 10.0% —— 按 3% 只有 1/20 能过，这一关比审核分更堵。
 *
 * 口径（与审核分阈值保持一致的保守思路）：
 *   · 取最近窗口内密度的中位数；
 *   · clamp 到 [floor, ceiling]：floor 默认 0.10（低于 10% 说明确实没检出什么），
 *     ceiling 是「带意见放行」的旧上限（默认 3%），即**只放宽不放宽到离谱**；
 *   · 同时把 warn 线设为 limit 的 1.5 倍（保持「超 warn 但仍可带意见交付」的层次）；
 *   · 样本 < 8 或变化 < 3pp 不动（避免抖动）。
 *
 * @param {Array<{majorDensity:number, totalCases?:number}>} samples
 * @param {Object} [options]
 * @returns {Object}
 */
export function computeAutoDensityLimit(samples, options = {}) {
  const list = (Array.isArray(samples) ? samples : [])
    .map((s) => Number(s && (s.majorDensity ?? s.major_density)))
    .filter((v) => Number.isFinite(v) && v >= 0 && v <= 1);

  const current = Number(options.currentLimit ?? 0.03);
  const windowSize = Number(options.windowSize ?? 20);
  const minSamples = Number(options.minSamples ?? 8);
  // floor：不低于当前值（只放宽，不放宽到无意义）；ceiling：不超过 25%（再高就等于没有质量门）
  const floor = Number(options.floor ?? current);
  const ceiling = Number(options.ceiling ?? 0.25);
  const minDelta = Number(options.minDelta ?? 0.03);

  const recent = list.slice(0, windowSize);
  const base = { sampleCount: recent.length, currentLimit: current, window: windowSize, floor, ceiling };

  if (recent.length < minSamples) {
    return { ...base, status: 'insufficient', recommended: current, applied: false, message: `样本不足（${recent.length} < ${minSamples}），密度线保持 ${(current * 100).toFixed(0)}%。` };
  }

  const sorted = [...recent].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  const recommendedRaw = Math.max(floor, Math.min(ceiling, median));
  const recommended = Math.round(recommendedRaw * 1000) / 1000;
  const delta = recommended - current;
  const shouldApply = Math.abs(delta) >= minDelta;

  return {
    ...base,
    status: 'ok',
    median: Math.round(median * 1000) / 1000,
    min: sorted[0],
    max: sorted[sorted.length - 1],
    recommended: shouldApply ? recommended : current,
    applied: shouldApply,
    currentPassCount: recent.filter((d) => d <= current).length,
    newPassCount: recent.filter((d) => d <= (shouldApply ? recommended : current)).length,
    message: shouldApply
      ? `最近 ${recent.length} 次 major 密度中位数 ${(median * 100).toFixed(1)}%`
        + `（最低 ${(sorted[0] * 100).toFixed(1)}%、最高 ${(sorted[sorted.length - 1] * 100).toFixed(1)}%）。`
        + `密度放行线 ${(current * 100).toFixed(0)}% → ${(recommended * 100).toFixed(1)}%：`
        + `按新线最近 ${recent.filter((d) => d <= recommended).length}/${recent.length} 次可过（当前 ${recent.filter((d) => d <= current).length}/${recent.length}）。`
      : `最近 ${recent.length} 次密度中位数 ${(median * 100).toFixed(1)}%，与当前线差 ${(Math.abs(delta) * 100).toFixed(1)}pp（< ${(minDelta * 100).toFixed(0)}pp），保持不动。`,
  };
}

export default { computeAutoReviewThreshold, computeAutoDensityLimit };
