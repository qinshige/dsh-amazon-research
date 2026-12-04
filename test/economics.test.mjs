import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyFbaSize, estimateFbaFeeDetailed, landedCost, resolveDuty } from '../host/sourcing/cost-model.js';
import { analyzeCompetitors, analyzeKeywords, analyzeMarketProof, analyzeReviews, analyzeTrend } from '../host/selection/market-proof.js';
import { evaluateCandidate } from '../host/selection/kpis.js';
import { buildOperatorDecision } from '../host/selection/operator.js';
import { renderSelectionReport } from '../host/selection/report.js';
import { buildDecisionBrief } from '../host/selection/brief.js';
import { getProfile } from '../host/selection/profiles.js';

const FX = 6.7;

/** 生成「N 个月前」的 ISO 日期，避免测试随系统时间失效。 */
function monthsAgoIso(months) {
  const date = new Date();
  date.setMonth(date.getMonth() - months);
  return date.toISOString().slice(0, 10);
}

/** 一个「成本完整、市场证据完整」的基准候选：抽屉滑轨（长条件）。 */
const baseRow = {
  ASIN: 'B0SLIDE001',
  商品名称: 'Soft Close Drawer Slides 18 inch',
  售价USD: 39.99,
  采购价CNY: 16,
  重量g: 900,
  长cm: 24,
  宽cm: 12,
  高cm: 6,
  广告占比: 10,
  退货率: 5,
  佣金占比: 15,
  类目路径: 'Tools & Home Improvement > Hardware > Drawer Slides',
  销售单位: '套',
  采购单位: '套',
  HTS编码: '8302.42',
  基础关税: 3.9,
  '301关税': 25,
  Top100月销: 150000,
  '品牌集中度%': 35,
  前10评价数: 800,
  '新品占比%': 15,
  趋势: '上升',
  季节性: '平稳',
  计划SKU数: 2,
  竞品变体数: 6,
  专利风险: '无',
  认证: '无强制认证',
  供应商数: 3,
};

test('关税：未取到 HTS 税率时不按 0 当最终结论，并给出敏感性', () => {
  const result = landedCost({ priceCNY: 18, priceUSD: 29.99, weightG: 900, costFx: FX, returnRate: 0.05 });
  assert.equal(result.duty.missing, true);
  assert.equal(result.dutyUSD, 0);
  assert.ok(result.missingCosts.includes('duty'));
  // 0% / 7.5% / 25% 三档必须都在，且净利率随税率单调下降。
  const rates = result.dutySensitivity.map((row) => row.rate);
  assert.deepEqual(rates, [0, 0.075, 0.25]);
  const margins = result.dutySensitivity.map((row) => row.netMargin);
  assert.ok(margins[0] > margins[1] && margins[1] > margins[2]);
  assert.match(result.notes.join('\n'), /未取到 HTS 税率/);
});

test('关税：按申报价值（采购价）计征，不按售价', () => {
  const result = landedCost({
    priceCNY: 16, priceUSD: 39.99, weightG: 900, costFx: FX,
    htsCode: '8302.42', baseDutyPct: 3.9, section301Pct: 25,
  });
  assert.equal(result.duty.missing, false);
  assert.equal(result.duty.rate, 0.289);
  // 16 / 6.7 = 2.388 USD 申报价 × 28.9%
  assert.equal(result.dutyUSD.toFixed(3), (16 / FX * 0.289).toFixed(3));
});

test('尺寸分段：长边超过 18in 判为大件，配送费未知、净利率置空', () => {
  const size = classifyFbaSize({ weightG: 900, dims: { lengthCm: 50, widthCm: 12, heightCm: 6 } });
  assert.equal(size.key, 'large_bulky');
  assert.equal(size.blocking, true);
  assert.ok(size.longestIn > 18);

  const detail = estimateFbaFeeDetailed({ weightG: 900, dims: { lengthCm: 50, widthCm: 12, heightCm: 6 } });
  assert.equal(detail.feeUSD, null);

  const result = landedCost({ priceCNY: 18, priceUSD: 29.99, weightG: 900, costFx: FX, dims: { lengthCm: 50, widthCm: 12, heightCm: 6 } });
  assert.equal(result.fbaFeeUSD, null);
  assert.equal(result.netMargin, null);
  assert.equal(result.blocking, true);
  assert.ok(result.missingCosts.includes('fba'));
});

test('尺寸分段：标准件内仍按重量给估算费，但大号标准件标必须复算', () => {
  const small = classifyFbaSize({ weightG: 300, dims: { lengthCm: 18, widthCm: 10, heightCm: 1.5 } });
  assert.equal(small.key, 'small_standard');

  const large = estimateFbaFeeDetailed({ weightG: 900, dims: { lengthCm: 40, widthCm: 20, heightCm: 10 } });
  assert.equal(large.tier, 'large_standard');
  assert.equal(large.mustVerify, true);
  assert.ok(large.feeUSD > 0);
});

test('退货敏感性：类目 10.1% 与默认 5% 必须能同屏对比', () => {
  const result = landedCost({ priceCNY: 18, priceUSD: 29.99, weightG: 900, costFx: FX, returnRate: 0.05, dutyRatePct: 0 });
  const rates = result.returnSensitivity.map((row) => row.rate);
  assert.ok(rates.includes(0.0507) || rates.includes(0.0508) || rates.includes(0.0509) || rates.includes(0.05));
  assert.ok(rates.some((rate) => Math.abs(rate - 0.101) < 1e-6));
  const byRate = Object.fromEntries(result.returnSensitivity.map((row) => [row.rate.toFixed(3), row.netMargin]));
  assert.ok(byRate['0.101'] < byRate['0.050']);
});

test('销售单位口径：套≠副且没有件数时标记冲突并阻止完整测算', () => {
  const result = landedCost({
    priceCNY: 18, priceUSD: 29.99, weightG: 900, costFx: FX,
    saleUnit: '套', purchaseUnit: '副',
  });
  assert.equal(result.unitBasis.ambiguous, true);
  assert.ok(result.missingCosts.includes('unitBasis'));

  const aligned = landedCost({
    priceCNY: 18, priceUSD: 29.99, weightG: 900, costFx: FX,
    saleUnit: '套', purchaseUnit: '副', packUnits: 2,
  });
  assert.equal(aligned.unitBasis.ambiguous, false);
  assert.equal(aligned.unitBasis.packUnits, 2);
});

test('resolveDuty：每件税额优先，分项税率可相加', () => {
  assert.equal(resolveDuty({ dutyPerUnitUSD: 1.2, baseDutyPct: 25 }).dutyUSD, 1.2);
  assert.equal(resolveDuty({ declaredValueUSD: 10, baseDutyPct: 3.9, section301Pct: 25 }).dutyUSD.toFixed(3), '2.890');
  assert.equal(resolveDuty({}).missing, true);
});

test('竞品清单：聚合中位价、评论中位、新品占比与 A+ 覆盖', () => {
  const result = analyzeCompetitors([
    { asin: 'A', priceUSD: 20, reviews: 100, 上架时间: monthsAgoIso(2), aPlus: true, video: false },
    { asin: 'B', priceUSD: 30, reviews: 300, 上架时间: monthsAgoIso(8), aPlus: false, video: true },
    { asin: 'C', priceUSD: 40, reviews: 500, 上架时间: monthsAgoIso(30), aPlus: false },
    { asin: 'D', priceUSD: 25, reviews: 200, 上架时间: monthsAgoIso(4), aPlus: true, coupon: true },
    { asin: 'E', priceUSD: 35, reviews: 400, 上架时间: monthsAgoIso(40), aPlus: false, brandRegistered: true },
  ]);
  assert.equal(result.count, 5);
  assert.equal(result.ready, true);
  assert.equal(result.priceMedian, 30);
  assert.equal(result.reviewMedian, 300);
  assert.equal(result.aPlusShare, 0.4);
  assert.equal(result.newEntrants6m, 2);
});

test('关键词：加权 CPC 与盈亏平衡 CPC 可对照，缺搜索量不算 ready', () => {
  const result = analyzeKeywords([
    { keyword: 'drawer slides', 月搜索量: 10000, CPC: 1.0 },
    { keyword: 'soft close slides', 月搜索量: 25000, CPC: 1.5 },
  ], { preAdContributionUSD: 10 });
  assert.equal(result.ready, true);
  assert.equal(result.primary.keyword, 'soft close slides');
  assert.equal(result.breakEvenCpcAt8Pct.toFixed(2), '0.80');
  assert.ok(result.weightedCpc > 1.0 && result.weightedCpc < 1.5);

  const missing = analyzeKeywords([{ keyword: 'drawer slides', CPC: 1.0 }]);
  assert.equal(missing.ready, false);
  assert.ok(missing.missing.includes('主关键词月搜索量'));
});

test('差评挖掘：中英文主题都能归类，样本不足时不算 ready', () => {
  const mined = analyzeReviews({
    reviews: [
      { rating: 1, text: 'very noisy, rattles every time' },
      { rating: 2, text: '抽屉卡顿，拉起来很涩' },
      { rating: 1, text: 'started to rust after a month' },
      { rating: 2, text: 'screws missing and holes do not line up' },
    ],
  });
  const labels = mined.themes.map((theme) => theme.label);
  assert.ok(labels.includes('噪音/异响'));
  assert.ok(labels.includes('卡顿/不顺滑'));
  assert.ok(labels.includes('生锈/腐蚀'));
  assert.ok(labels.includes('孔位/螺丝对不上'));
  assert.equal(mined.ready, false, '4 条差评不足以判断普遍性');

  const structured = analyzeReviews({ reviewThemes: [{ 主题: '噪音/异响', 条数: 40, 原话: 'rattles', 可解决: true }] });
  assert.equal(structured.ready, true);
  assert.equal(structured.fixableCount, 1);
});

test('趋势：少于 3 个月不算趋势；3 个月可判方向', () => {
  assert.equal(analyzeTrend([{ month: '2026-09', 月销量: 100 }]).ready, false);
  const trend = analyzeTrend([
    { month: '2026-08', 月销量: 100, 售价: 30 },
    { month: '2026-09', 月销量: 110, 售价: 30 },
    { month: '2026-10', 月销量: 130, 售价: 29 },
  ]);
  assert.equal(trend.ready, true);
  assert.equal(trend.direction, '上升');
  assert.ok(trend.priceChange < 0);
});

test('FTO：未完成逐项检索按未知处理，命中风险按阻断处理', () => {
  const pending = analyzeMarketProof({}).fto;
  assert.equal(pending.complete, false);
  assert.equal(pending.blocked, false);

  const blocked = analyzeMarketProof({
    'FTO检索': { 检索日期: '2026-11-01', 数据库: 'WIPO', 外观专利: '无阻断', 实用新型: '命中 US123456 侵权风险' },
  }).fto;
  assert.equal(blocked.blocked, true);
  assert.equal(blocked.complete, false);
});

test('十维体检：长条件不会用小件费率算出虚假净利率', () => {
  const candidate = evaluateCandidate({ ...baseRow, 长cm: 50 }, { channel: 'amazon-fba' });
  assert.equal(candidate.margin, null);
  assert.equal(candidate.tier, '待复核');
  const check = candidate.checks.find((item) => item.key === 'fbaSizeTier');
  assert.equal(check.status, '不达标');
});

test('十维体检：单位口径冲突进检查项，不被静默忽略', () => {
  const candidate = evaluateCandidate({ ...baseRow, 采购单位: '副' }, { channel: 'amazon-fba' });
  const check = candidate.checks.find((item) => item.key === 'unitBasis');
  assert.equal(check.status, '不达标');
  assert.equal(candidate.profit.unitBasis.ambiguous, true);
});

test('采购闸门：成本完整但缺市场证据时停在样品验证', () => {
  const row = { ...baseRow, 长cm: 24 };
  const candidate = evaluateCandidate(row, { channel: 'amazon-fba' });
  assert.ok(candidate.margin > 0, '成本口径应能算出净利率');
  const decision = buildOperatorDecision(candidate, row, { profile: getProfile('beginner'), targetMonthlyUnits: 100 });
  assert.equal(decision.stage, '样品验证候选');
  const marketGate = decision.gates.find((item) => item.id === 'market');
  assert.equal(marketGate.status, 'unknown');
  assert.ok(marketGate.missing.length >= 4);
});

test('报告：关税敏感性与 FBA 尺寸分段必须出现在正文', () => {
  const row = {
    ...baseRow,
    竞品清单: [
      { asin: 'B1', priceUSD: 27.99, reviews: 320, 上架时间: '2025-02-01', aPlus: true },
      { asin: 'B2', priceUSD: 31.5, reviews: 120, 上架时间: '2025-07-01', video: true },
      { asin: 'B3', priceUSD: 25.99, reviews: 780, 上架时间: '2023-09-01' },
      { asin: 'B4', priceUSD: 33, reviews: 65, 上架时间: '2025-09-01', coupon: true },
      { asin: 'B5', priceUSD: 29, reviews: 210, 上架时间: '2024-12-01' },
    ],
    关键词结构: [{ keyword: 'soft close drawer slides', 月搜索量: 24000, CPC: 1.35, 首页评论中位数: 420 }],
    评论明细: Array.from({ length: 12 }, (_, index) => ({ rating: 1, text: index % 3 === 0 ? 'rattles and noisy' : (index % 3 === 1 ? 'drawer gets stuck' : 'rust spots after two weeks') })),
    趋势数据: [
      { month: '2026-08', 月销量: 5200, 售价: 30.5 },
      { month: '2026-09', 月销量: 5600, 售价: 30.1 },
      { month: '2026-10', 月销量: 6100, 售价: 29.99 },
    ],
    FTO检索: { 检索日期: '2026-11-20', 数据库: 'WIPO/USPTO/商标局', 外观专利: '无阻断', 实用新型: '无阻断', 商标: '无阻断', 图片版权: '无阻断', 结论: '通过' },
  };
  const candidate = evaluateCandidate(row, { channel: 'amazon-fba' });
  const profile = getProfile('beginner');
  candidate.brief = buildDecisionBrief({ candidate, profile, targetMonthlyUnits: 100, fx: FX });
  candidate.operatorDecision = buildOperatorDecision(candidate, row, { profile, targetMonthlyUnits: 100 });
  const md = renderSelectionReport({
    title: '滑轨测试',
    marketplace: 'US',
    generatedAt: '2026-12-03T00:00:00Z',
    batch: { results: [candidate], summary: { tiers: { [candidate.tier]: 1 }, commonGaps: [], vetoed: 0, needsReview: [], avgMargin: candidate.margin } },
    fx: FX,
    profile,
  });
  assert.match(md, /关税敏感性/);
  assert.match(md, /竞品 Top N 拆解/);
  assert.match(md, /关键词结构/);
  assert.match(md, /差评挖掘/);
  assert.match(md, /多周期趋势/);
  assert.match(md, /FBA 尺寸分段/);
  assert.match(md, /8302\.42/);
});

test('退货率口径：采集表 5% 与类目 10.1% 不一致时标出，主表用采集值', () => {
  const row = { ...baseRow, 长cm: 24, 退货率: 5, 类目退货率: 10.1 };
  const candidate = evaluateCandidate(row, { channel: 'amazon-fba' });
  const check = candidate.checks.find((item) => item.key === 'returnRateBasis');
  assert.equal(check.status, '警戒');
  assert.match(check.value, /5\.0%/);
  assert.match(check.value, /10\.1%/);
  // 主表用采集值 5%，敏感性里必须能看到 10.1%
  assert.ok(candidate.profit.returnSensitivity.some((item) => Math.abs(item.rate - 0.101) < 1e-6));
});

test('退货率口径：只给类目退货率时直接采用，并标注来源', () => {
  const row = { ...baseRow, 长cm: 24, 退货率: undefined, 类目退货率: 10.1 };
  const candidate = evaluateCandidate(row, { channel: 'amazon-fba' });
  const check = candidate.checks.find((item) => item.key === 'returnRateBasis');
  assert.equal(check.label, '退货率来源');
  assert.equal(check.status, '达标');
  assert.ok(Math.abs(candidate.inputs.returnPct - 0.101) < 1e-9);
});

test('首批资金：关税计入预付现金，不只算货款', () => {
  const row = { ...baseRow, 长cm: 24 };
  const candidate = evaluateCandidate(row, { channel: 'amazon-fba' });
  const brief = buildDecisionBrief({ candidate, profile: getProfile('beginner'), targetMonthlyUnits: 100, fx: FX });
  assert.ok(brief.batch.dutyCNY > 0, '关税应作为预付现金的一部分');
  assert.equal(
    brief.batch.capitalCNY,
    brief.batch.goodsCNY + brief.batch.dutyCNY + brief.batch.inboundCNY + brief.batch.launchAdsCNY + brief.batch.prepOtherCNY,
  );
});

test('FBA 附加费：传入后计入总成本，未传时明确写未计入', () => {
  const withExtra = landedCost({ priceCNY: 16, priceUSD: 39.99, weightG: 900, costFx: FX, dutyRatePct: 0, fbaExtraUSD: 1.1 });
  const without = landedCost({ priceCNY: 16, priceUSD: 39.99, weightG: 900, costFx: FX, dutyRatePct: 0 });
  assert.ok(Math.abs((withExtra.totalCostUSD - without.totalCostUSD) - 1.1) < 1e-6);
  assert.match(without.notes.join('\n'), /未计入：入库配置费/);
});
