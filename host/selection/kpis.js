/**
 * dsh-amazon-research · host/selection/kpis.js
 *
 * 选品十维体检 + 一票否决 + 分档引擎（纯函数 / 无网络 / 无第三方依赖）。
 *
 * 口径来源（与《亚马逊选品实操指南》一致）：
 *   - 第三部分「选品的十大维度」：市场容量与竞争、趋势、价格、评分与评价、
 *     新品占比、季节性、质量与退货、物流、供应链、侵权认证；
 *   - 第四部分「维度排除法」：趋势上升、新品占比、低评论占比、体量、差评可解决、
 *     认证专利、利润；
 *   - 一票否决：大类目、集中度 > 70%、评价壁垒 > 1 万、我方计划 SKU > 3、专利风险、
 *     易碎/抛货、净利率 < 15%、退货率 > 10% 且差评不可解决。
 *
 * 纪律：缺失字段一律记「未知」，不计入命中率分母，并在报告「待复核」里列出；
 * 不用行业常识补 ASIN / 售价 / 评论数 / 销量。
 */
import { landedCost } from '../sourcing/cost-model.js';
import { assessDataConfidence, buildEvidenceChain } from './evidence.js';
import { analyzeMarketProof } from './market-proof.js';

export const OK = '达标';
export const WARN = '警戒';
export const BAD = '不达标';
export const UNKNOWN = '未知';

export const TIERS = Object.freeze(['一档', '二档', '三档', '待复核', '淘汰']);
export const MIN_JUDGED = 6;

/** 十维编号 → 名称（与你方法论第三部分一致）。 */
export const DIMENSIONS = Object.freeze({
  1: '市场容量与竞争热度',
  2: '产品趋势',
  3: '价格区间',
  4: '评分数量与星级',
  5: '新品占有率',
  6: '季节性 / 节日性',
  7: '质量、退货与变体',
  8: '运输便利性',
  9: '供应链优势',
  10: '侵权、认证与类目审核',
  11: '利润空间',
});

const ALIASES = {
  asin: ['ASIN', 'asin', '商品ASIN', '子ASIN'],
  name: ['商品名称', 'name', 'title', '标题', '产品名称'],
  url: ['链接', 'url', '商品链接', 'detailUrl'],
  sourceLabel: ['来源', '数据来源', 'source', '采集来源'],
  collectedAt: ['采集时间', '抓取时间', 'collectedAt', 'fetchedAt'],
  brand: ['品牌', 'brand', '卖家精灵品牌'],
  categoryPath: ['类目路径', 'categoryPath', '类目', 'category'],
  priceUSD: ['售价USD', 'priceUSD', '售价', 'price', '价格USD'],
  rating: ['评分', 'rating', '星级'],
  reviews: ['评论数', 'reviews', '评价数'],
  monthlySales: ['月销', 'monthlySales', '月销量', '卖家精灵销量'],
  bsrRank: ['BSR排名', 'bsrRank', 'BSR', '卖家精灵BSR'],
  monthlyPurchases: ['月购买量', 'monthlyPurchases'],
  fbaFeeUSD: ['FBA配送费USD', 'fbaFeeUSD', '配送费USD', 'FBA费USD', '卖家精灵FBA费'],
  // 卖家精灵口径毛利率（平台自算）：采购价没采到时，用它看这一段「有没有肉」
  refGrossMargin: ['卖家精灵毛利率', '毛利率', 'spriteGrossMargin'],
  weightG: ['重量g', 'weightG', '件重g'],
  lengthCm: ['长cm', 'lengthCm'],
  widthCm: ['宽cm', 'widthCm'],
  heightCm: ['高cm', 'heightCm'],
  purchaseCNY: ['采购价CNY', 'purchaseCNY', '采购价', '估算采购成本CNY'],
  // 包装对齐：Amazon 一个可售单位 = 几个 1688 单件
  packUnits: ['包装对齐', 'packUnits', '每个可售单位件数', '件数'],
  unitPriceCNY: ['单件采购价CNY', 'unitPriceCNY', '单件价CNY'],
  offerUrl: ['1688链接', 'offerUrl'],
  adPct: ['广告占比', 'adPct', '广告占比%'],
  returnPct: ['退货率', 'returnPct'],
  categoryReturnPct: ['类目退货率', 'categoryReturnPct', '类目退货比例'],
  commissionPct: ['佣金占比', 'commissionPct'],
  firstMileUSD: ['头程USD', 'firstMileUSD'],
  otherUSD: ['其他USD', 'otherUSD', '仓储其他USD'],
  fbaExtraUSD: ['FBA附加费USD', '入库配置费USD', 'fbaExtraUSD'],
  brandConcentrationPct: ['品牌集中度%', '品牌集中度', 'brandConcentrationPct'],
  sellerConcentrationPct: ['卖家集中度%', '卖家集中度'],
  top10Reviews: ['前10评价数', 'top10Reviews', '类目前十评价数'],
  newProductPct: ['新品占比%', '新品占比', 'newProductPct'],
  top100Units: ['Top100月销', 'top100Units', '类目Top100月销'],
  trend: ['趋势', 'trend'],
  seasonality: ['季节性', 'seasonality'],
  fragile: ['易碎', 'fragile'],
  competitorVariants: ['竞品变体数', 'competitorVariants', '卖家精灵变体数', '变体数', 'variants'],
  plannedSkuCount: ['我方计划SKU数', '计划SKU数', 'plannedSkuCount', '计划变体数'],
  patentRisk: ['专利风险', 'patentRisk'],
  certification: ['认证', 'certification', '认证要求'],
  supplierCount: ['供应商数', 'supplierCount'],
  reviewPain: ['差评痛点', 'reviewPain', '差评点'],
  abaRank: ['ABA排名', 'abaRank', 'ABA'],
  netMarginInput: ['净利率', 'netMargin'],
  tier: ['档位'],
  // 关税 / FBA 尺寸 / 退货处置 / 销售单位口径
  htsCode: ['HTS编码', 'HTS', 'htsCode', '海关编码', 'HS编码'],
  dutyRatePct: ['关税税率%', '关税税率', 'dutyRatePct', '合计关税%', '关税%', '关税'],
  baseDutyPct: ['基础关税%', '基础关税', 'baseDutyPct', 'HTS基础税率%'],
  section301Pct: ['301关税%', '301关税', '301', 'section301Pct', '加征关税%'],
  dutyPerUnitUSD: ['每件关税USD', 'dutyPerUnitUSD'],
  returnFeePerUnitUSD: ['退货处理费USD', 'returnFeePerUnitUSD', '退件处理费USD'],
  returnRecoveryRate: ['退货残值率', 'returnRecoveryRate', '可二次销售比例'],
  saleUnit: ['销售单位', 'saleUnit', '售卖单位'],
  purchaseUnit: ['采购单位', 'purchaseUnit'],
  material: ['材质', 'material', '材料'],
  competitors: ['竞品清单', 'competitors', 'TOP竞品', 'Top竞品'],
  keywords: ['关键词结构', 'keywords'],
  reviews: ['评论明细', 'reviews', '差评原文'],
  reviewThemes: ['差评主题', 'reviewThemes', '差评归类'],
  trendMonths: ['趋势数据', 'trendMonths', '月度趋势'],
  fto: ['FTO', 'FTO检索', 'fto', '专利检索'],
};

function rawOf(row, key) {
  for (const alias of ALIASES[key] || []) {
    if (!row || !Object.hasOwn(row, alias)) continue;
    const value = row[alias];
    // 空的占位值（'' / null / undefined）不算命中，继续找下一个别名，
    // 否则「BSR=空但卖家精灵BSR 有值」这类兜底会失效。
    if (value === null || value === undefined) continue;
    if (typeof value === 'string' && value.trim() === '') continue;
    return value;
  }
  return undefined;
}

/** 数字解析：去 % / 货币符号 / 千分位；空值与「未取到」返回 null。 */
export function num(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string') return null;
  const text = value.trim().replace(/[,\s]/g, '').replace(/^[¥$]/, '').replace(/%$/, '');
  if (!text || /^(na|n\/a|none|-|—|未取到|tbd)$/i.test(text)) return null;
  const n = Number(text);
  return Number.isFinite(n) ? n : null;
}

function str(value) {
  if (value === undefined || value === null) return '';
  const text = String(value).trim();
  return /^(na|n\/a|none|-|—|未取到|tbd)$/i.test(text) ? '' : text;
}

/** 百分比输入归一：15 / 0.15 → 0.15；>1.5 视为百分数。 */
function ratio(value) {
  const n = num(value);
  if (n === null) return null;
  return n > 1.5 ? n / 100 : n;
}

/** 布尔/文字风险判断（「是/有/高/疑似/存在」都算命中）。 */
function riskText(value) {
  return /是|有|高|疑似|存在|风险|y|yes/i.test(str(value));
}

/** 「未检索 / 待确认 / 未取到」这类占位值不能当成「无风险」，一律记未知。 */
function isPendingValue(text) {
  return /未检索|未查|待查|待确认|待核实|未知|需核查|需人工|需 FTO|需FTO|TBD/i.test(String(text || ''));
}

function levelOf(path) {
  const text = str(path);
  if (!text) return 0;
  return text.replace(/>/g, '|').replace(/\//g, '|').split('|').filter((part) => part.trim()).length;
}

/** 规范化一条候选品（中英文列名都接受），只做字段搬运，不补数。 */
export function normalizeCandidate(row = {}) {
  const dims = {
    lengthCm: num(rawOf(row, 'lengthCm')),
    widthCm: num(rawOf(row, 'widthCm')),
    heightCm: num(rawOf(row, 'heightCm')),
  };
  let weightG = num(rawOf(row, 'weightG'));
  if (weightG === null && dims.lengthCm && dims.widthCm && dims.heightCm) {
    // 体积重：长 × 宽 × 高(cm) ÷ 6000 = kg → g（公式是估算值，报告会标注）
    weightG = (dims.lengthCm * dims.widthCm * dims.heightCm) / 6000 * 1000;
  }
  return {
    asin: str(rawOf(row, 'asin')),
    name: str(rawOf(row, 'name')),
    url: str(rawOf(row, 'url')),
    sourceLabel: str(rawOf(row, 'sourceLabel')),
    collectedAt: str(rawOf(row, 'collectedAt')),
    pageContract: row?.pageContract && typeof row.pageContract === 'object' ? structuredClone(row.pageContract) : null,
    fieldEvidence: row?.fieldEvidence && typeof row.fieldEvidence === 'object' ? structuredClone(row.fieldEvidence) : {},
    brand: str(rawOf(row, 'brand')),
    categoryPath: str(rawOf(row, 'categoryPath')),
    priceUSD: num(rawOf(row, 'priceUSD')),
    rating: num(rawOf(row, 'rating')),
    reviews: num(rawOf(row, 'reviews')),
    monthlySales: num(rawOf(row, 'monthlySales')),
    refGrossMargin: (() => { const v = ratio(rawOf(row, 'refGrossMargin')); return v; })(),
    bsrRank: num(rawOf(row, 'bsrRank')),
    monthlyPurchases: num(rawOf(row, 'monthlyPurchases')),
    fbaFeeUSD: num(rawOf(row, 'fbaFeeUSD')),
    weightG,
    dims,
    purchaseCNY: num(rawOf(row, 'purchaseCNY')),
    // 「包装对齐」可能是文本（如「20 个装」），先按数字取，再从文本里提取件数
    packUnits: num(rawOf(row, 'packUnits')) ?? (() => {
      const text = str(rawOf(row, 'packUnits'));
      if (!text) return null;
      const digits = text.split('').filter((ch) => ch >= '0' && ch <= '9').join('');
      const n = digits ? Number(digits) : null;
      return n !== null && n > 0 ? n : null;
    })(),
    unitPriceCNY: num(rawOf(row, 'unitPriceCNY')),
    offerUrl: str(rawOf(row, 'offerUrl')),
    adPct: ratio(rawOf(row, 'adPct')),
    // 退货率：采集表实测优先；只给了类目退货率时用它，并保留来源，避免「报告引用 10.1%、利润按 5% 算」。
    returnPctInput: ratio(rawOf(row, 'returnPct')),
    categoryReturnPct: ratio(rawOf(row, 'categoryReturnPct')),
    returnPct: ratio(rawOf(row, 'returnPct')) ?? ratio(rawOf(row, 'categoryReturnPct')),
    commissionPct: ratio(rawOf(row, 'commissionPct')),
    firstMileUSD: num(rawOf(row, 'firstMileUSD')),
    otherUSD: num(rawOf(row, 'otherUSD')),
    fbaExtraUSD: num(rawOf(row, 'fbaExtraUSD')),
    brandConcentrationPct: num(rawOf(row, 'brandConcentrationPct')),
    sellerConcentrationPct: num(rawOf(row, 'sellerConcentrationPct')),
    top10Reviews: num(rawOf(row, 'top10Reviews')),
    newProductPct: num(rawOf(row, 'newProductPct')),
    top100Units: num(rawOf(row, 'top100Units')),
    trend: str(rawOf(row, 'trend')),
    seasonality: str(rawOf(row, 'seasonality')),
    fragile: str(rawOf(row, 'fragile')),
    competitorVariants: num(rawOf(row, 'competitorVariants')),
    plannedSkuCount: num(rawOf(row, 'plannedSkuCount')),
    patentRisk: str(rawOf(row, 'patentRisk')),
    certification: str(rawOf(row, 'certification')),
    supplierCount: num(rawOf(row, 'supplierCount')),
    reviewPain: str(rawOf(row, 'reviewPain')),
    abaRank: num(rawOf(row, 'abaRank')),
    netMarginInput: ratio(rawOf(row, 'netMarginInput')),
    tierInput: str(rawOf(row, 'tier')),
    // 关税与费用
    htsCode: str(rawOf(row, 'htsCode')),
    dutyRatePct: num(rawOf(row, 'dutyRatePct')),
    baseDutyPct: num(rawOf(row, 'baseDutyPct')),
    section301Pct: num(rawOf(row, 'section301Pct')),
    dutyPerUnitUSD: num(rawOf(row, 'dutyPerUnitUSD')),
    returnFeePerUnitUSD: num(rawOf(row, 'returnFeePerUnitUSD')),
    returnRecoveryRate: ratio(rawOf(row, 'returnRecoveryRate')),
    // 销售单位口径：1688「只/件」vs Amazon「套/对/副」
    saleUnit: str(rawOf(row, 'saleUnit')),
    purchaseUnit: str(rawOf(row, 'purchaseUnit')),
    material: str(rawOf(row, 'material')),
    // 市场证据（竞品/关键词/差评/趋势/FTO）
    competitors: row && Array.isArray(row.competitors) ? row.competitors : (rawOf(row, 'competitors') || null),
    keywords: row && Array.isArray(row.keywords) ? row.keywords : (rawOf(row, 'keywords') || null),
    reviews: row && Array.isArray(row.reviews) ? row.reviews : (rawOf(row, 'reviews') || null),
    reviewThemes: row && Array.isArray(row.reviewThemes) ? row.reviewThemes : (rawOf(row, 'reviewThemes') || null),
    trendMonths: row && Array.isArray(row.trendMonths) ? row.trendMonths : (rawOf(row, 'trendMonths') || null),
    fto: row && row.fto && typeof row.fto === 'object' ? row.fto : (rawOf(row, 'fto') || null),
    raw: row,
  };
}

/**
 * 全成本净利测算：优先按行内参数（采购价/件重/配送费/广告/退货/佣金）算；
 * 缺采购价时退回调用方给定的「净利率」字段；都没有则返回 null（未知）。
 */
export function computeMargin(c, { fx = 6.7, costFx = null, settleFx = 6.6, channel = 'amazon-fba', profile = null, freight = null } = {}) {
  const costRate = costFx === null || costFx === undefined ? fx : costFx;
  // 包装对齐：采集表若给的是「1688 单件价」，必须乘以 Amazon 一个可售单位的件数，
  // 否则采购成本会被低估 10~100 倍（实测：20 个装手套夹，¥1.70/个 当成整包价 → 少算 20 倍）。
  // 优先级：显式可售单位成本（采购价CNY）> 单件价 × 件数。
  const packUnits = c.packUnits && c.packUnits > 0 ? c.packUnits : null;
  const unitPrice = c.unitPriceCNY;
  let purchaseCNY = c.purchaseCNY;
  let purchaseSource = '采集表采购价CNY（可售单位成本）';
  if (purchaseCNY === null && unitPrice !== null && packUnits !== null) {
    purchaseCNY = Number((unitPrice * packUnits).toFixed(4));
    purchaseSource = '单件价 ¥' + unitPrice.toFixed(2) + ' × ' + packUnits + ' 件/可售单位';
  }
  if (purchaseCNY === null) {
    if (c.netMarginInput !== null) {
      return { netMargin: c.netMarginInput, source: '行内净利率字段（未接入采购价，无法拆解）', profit: null };
    }
    return null;
  }
  // 平台佣金是**平台属性**：Amazon 用采集表里的类目佣金（服饰 17% / 家居 15% 等），
  // 非 Amazon 渠道一律用渠道模型的佣金率，不能拿 Amazon 的佣金去算 TK Shop。
  const referralRate = channel.startsWith('amazon') ? (c.commissionPct ?? undefined) : undefined;
  const calc = landedCost({
    channel,
    priceCNY: purchaseCNY,
    weightG: c.weightG,
    dims: c.dims,
    priceUSD: c.priceUSD,
    fbaFeeUSD: c.fbaFeeUSD ?? undefined,
    referralRate,
    adRate: c.adPct ?? undefined,
    returnRate: c.returnPct ?? undefined,
    returnFeePerUnitUSD: c.returnFeePerUnitUSD ?? undefined,
    returnRecoveryRate: c.returnRecoveryRate ?? undefined,
    otherUSD: c.otherUSD ?? undefined,
    fbaExtraUSD: c.fbaExtraUSD ?? undefined,
    htsCode: c.htsCode || undefined,
    dutyRatePct: c.dutyRatePct ?? undefined,
    baseDutyPct: c.baseDutyPct ?? undefined,
    section301Pct: c.section301Pct ?? undefined,
    dutyPerUnitUSD: c.dutyPerUnitUSD ?? undefined,
    saleUnit: c.saleUnit || undefined,
    purchaseUnit: c.purchaseUnit || undefined,
    packUnits: c.packUnits ?? undefined,
    costFx: costRate,
    settleFx,
    profile,
    freight,
    firstMileUSD: c.firstMileUSD ?? undefined,
    fx,
  });
  if (!calc) return null;
  let { firstMileUSD, totalCostUSD, netProfitUSD, netMargin } = calc;
  let source = purchaseSource + ' + 头程 + FBA + 佣金 + 广告 + 退货 + 关税 + 其它（全成本）';
  if (c.firstMileUSD !== null && calc.totalCostUSD !== null) {
    totalCostUSD = calc.totalCostUSD - calc.firstMileUSD + c.firstMileUSD;
    netProfitUSD = calc.priceUSD - totalCostUSD;
    netMargin = netProfitUSD / calc.priceUSD;
    firstMileUSD = c.firstMileUSD;
    // 实测头程覆盖后，人民币口径要同步重算（结算汇率不变）
    calc.totalCostCNY = Number((totalCostUSD * calc.settleFx).toFixed(2));
    calc.netProfitCNY = Number((netProfitUSD * calc.settleFx).toFixed(2));
    calc.priceCNY_settle = Number((calc.priceUSD * calc.settleFx).toFixed(2));
    source = '采购价 + 实测头程 + FBA + 佣金 + 广告 + 退货 + 关税 + 其它（全成本）';
  }
  if (calc.netMargin === null) {
    // 头程缺失或尺寸越过标准件上限（配送费未知）时，不拿 0 或小件费率凑净利率。
    source = (calc.firstMileUSD === null ? '头程未取到可用报价' : '配送费未知（' + calc.fbaSizeLabel + '）')
      + '，净利率无法计算：' + (calc.notes || []).join('；');
  } else if (calc.incomplete) {
    source += '；⚠ 缺 ' + calc.missingCosts.join('/') + '（净利率为未计该项口径）';
  }
  return {
    netMargin,
    source,
    profit: {
      priceUSD: calc.priceUSD,
      purchaseCNY,
      purchaseUSD: calc.purchaseUSD,
      firstMileUSD,
      fbaFeeUSD: calc.fbaFeeUSD,
      fbaEstimated: calc.fbaEstimated,
      fbaMustVerify: calc.fbaMustVerify,
      fbaSizeTier: calc.fbaSizeTier,
      fbaSizeLabel: calc.fbaSizeLabel,
      fbaSizeBlocking: calc.fbaSizeBlocking,
      commissionUSD: calc.referralUSD,
      referralUSD: calc.referralUSD,
      adUSD: calc.adUSD,
      returnUSD: calc.returnUSD,
      otherUSD: calc.otherUSD,
      fbaExtraUSD: calc.fbaExtraUSD,
      dutyUSD: calc.dutyUSD,
      duty: calc.duty,
      dutySensitivity: calc.dutySensitivity,
      returnSensitivity: calc.returnSensitivity,
      returnModel: calc.returnModel,
      unitBasis: calc.unitBasis,
      totalCostUSD,
      netProfitUSD,
      netMargin,
      incomplete: calc.incomplete,
      missingCosts: calc.missingCosts,
      blocking: calc.blocking,
      logisticsRatio: calc.logisticsRatio,
      purchaseRatio: calc.purchaseRatio,
      // 双汇率口径：成本项按成本汇率折美元，利润额按结算汇率折人民币
      costFx: calc.costFx,
      settleFx: calc.settleFx,
      totalCostCNY: calc.totalCostCNY,
      netProfitCNY: calc.netProfitCNY,
      priceCNY_settle: calc.priceCNY_settle,
      grossProfitCNY: calc.grossProfitCNY,
      grossProfitUSD: calc.grossProfitUSD,
      grossMargin: calc.grossMargin,
      params: calc.params,
      sources: calc.sources,
      channel: calc.channel,
      channelLabel: calc.channelLabel,
      notes: calc.notes,
    },
  };
}

function check(key, dimension, label, status, value, note) {
  return { key, dimension, dimensionLabel: DIMENSIONS[dimension] || String(dimension), label, status, value, note: note || '' };
}

function statusFrom(condition, okStatus = OK, badStatus = BAD) {
  return condition ? okStatus : badStatus;
}

/**
 * 单个候选品的十维体检。
 * @returns {{asin:string, tier:string, hitRate:number, judgedCount:number, checks:Array, vetoes:Array, unknown:Array, margin:number|null, profit:object|null}}
 */
export function evaluateCandidate(row, { fx = 6.7, costFx = null, settleFx = 6.6, smallVolumeUnits = 200, channel = 'amazon-fba', profile = null, freight = null } = {}) {
  const c = normalizeCandidate(row);
  const checks = [];
  const vetoes = [];
  const unknown = [];
  const marginInfo = computeMargin(c, { fx, costFx, settleFx, channel, profile, freight });
  const margin = marginInfo ? marginInfo.netMargin : null;
  const smallVolume = c.monthlySales !== null && c.monthlySales > 0 && c.monthlySales <= smallVolumeUnits;
  // 市场证据（竞品/关键词/差评/趋势/FTO）：与利润同层，采购闸门和报告共用。
  const preAdContributionUSD = marginInfo?.profit && marginInfo.netMargin !== null
    ? (marginInfo.profit.netProfitUSD || 0) + (marginInfo.profit.adUSD || 0)
    : null;
  const marketProof = analyzeMarketProof(row, { preAdContributionUSD });

  const add = (item) => {
    checks.push(item);
    if (item.status === UNKNOWN) unknown.push(item.label);
    return item;
  };
  const veto = (code, label, detail) => vetoes.push({ code, label, detail });

  // 1) 市场容量与竞争热度 ------------------------------------------------
  if (c.top100Units === null) add(check('capacity', 1, '类目市场容量（Top100 月销）', UNKNOWN, '—'));
  else if (c.top100Units >= 100000 && c.top100Units <= 300000) add(check('capacity', 1, '类目市场容量（Top100 月销）', OK, String(Math.round(c.top100Units)), '落在 10 万–30 万理想带'));
  else if (c.top100Units < 10000) add(check('capacity', 1, '类目市场容量（Top100 月销）', BAD, String(Math.round(c.top100Units)), '需求过小（类目级）'));
  else add(check('capacity', 1, '类目市场容量（Top100 月销）', WARN, String(Math.round(c.top100Units)), '偏大或偏小，竞争/需求需再确认'));

  // —— 类目级指标：只判「这个类目值不值得进」，不逐品否决 ——
  // 品牌集中度 / 前十评价数 / 新品占比 / 市场容量 都是**类目**的属性，
  // 同一个类目里每个 ASIN 都一样。若按单品维度否决，会出现「整批候选被同一条理由全部淘汰」
  // （实测：集中度 88.7% → 38 个候选全被判「品牌集中度过高」淘汰）。
  // 正确做法：类目级风险在批次汇总里提示，淘汰与否由单品自身指标决定。
  const classRisks = [];
  if (c.brandConcentrationPct === null) add(check('concentration', 1, '类目品牌集中度', UNKNOWN, '—'));
  else if (c.brandConcentrationPct < 50) add(check('concentration', 1, '类目品牌集中度', OK, c.brandConcentrationPct.toFixed(0) + '%'));
  else if (c.brandConcentrationPct <= 70) add(check('concentration', 1, '类目品牌集中度', WARN, c.brandConcentrationPct.toFixed(0) + '%', '头部中等集中'));
  else {
    add(check('concentration', 1, '类目品牌集中度', BAD, c.brandConcentrationPct.toFixed(0) + '%', '大牌垄断（类目级风险）'));
    classRisks.push('类目品牌集中度 ' + c.brandConcentrationPct.toFixed(0) + '% > 70%，头部垄断：正面竞争不划算，需换人群/场景/价格带切入');
  }

  if (c.top10Reviews === null) add(check('reviewBarrier', 4, '类目前十评价数', UNKNOWN, '—'));
  else if (c.top10Reviews < 1000) add(check('reviewBarrier', 4, '类目前十评价数', OK, String(Math.round(c.top10Reviews))));
  else if (c.top10Reviews <= 10000) add(check('reviewBarrier', 4, '类目前十评价数', WARN, String(Math.round(c.top10Reviews)), '类目级评价壁垒'));
  else {
    add(check('reviewBarrier', 4, '类目前十评价数', BAD, String(Math.round(c.top10Reviews)), '评价壁垒过高（类目级风险）'));
    classRisks.push('类目前 10 名评价数 ' + Math.round(c.top10Reviews) + ' > 10000，评价壁垒高，新链接起量慢');
  }

  // 竞品清单：没有 Top N 拆解，「错位差异化」就只是口号，必须逐条画像。
  if (!marketProof.competitors.ready) {
    add(check('competitorTable', 1, '竞品 Top N 拆解', UNKNOWN, String(marketProof.competitors.count || 0) + ' 条', '需 ≥5 个竞品，含售价/评论数/上架时间；只用类目平均值无法定位打法'));
  } else {
    const cp = marketProof.competitors;
    add(check('competitorTable', 1, '竞品 Top N 拆解', OK,
      cp.count + ' 条｜售价中位 $' + (cp.priceMedian === null ? '—' : cp.priceMedian.toFixed(2))
      + '｜评论中位 ' + (cp.reviewMedian === null ? '—' : Math.round(cp.reviewMedian))
      + '｜6 个月内新品 ' + (cp.newEntrants6m === null ? '未取到' : cp.newEntrants6m + ' 个'),
      '用于确定切入价格带与评论壁垒，不参与一票否决'));
  }

  if (c.newProductPct === null) add(check('newShare', 5, '类目新品占比', UNKNOWN, '—'));
  else if (c.newProductPct >= 10 && c.newProductPct <= 25) add(check('newShare', 5, '类目新品占比', OK, c.newProductPct.toFixed(0) + '%', '10%–25%：仍有新卖家空间'));
  else if (c.newProductPct < 5) add(check('newShare', 5, '类目新品占比', BAD, c.newProductPct.toFixed(0) + '%', '阶层固化'));
  else add(check('newShare', 5, '类目新品占比', WARN, c.newProductPct.toFixed(0) + '%', '流动但拥挤/或偏冷'));

  // 2) 产品趋势 ----------------------------------------------------------
  if (!c.trend) add(check('trend', 2, '产品趋势', UNKNOWN, '—'));
  else if (/下降|衰退|下滑/.test(c.trend)) add(check('trend', 2, '产品趋势', WARN, c.trend, '趋势下行需谨慎'));
  else add(check('trend', 2, '产品趋势', OK, c.trend));

  if (c.abaRank === null) add(check('aba', 2, 'ABA 排名', UNKNOWN, '—'));
  else if (c.abaRank >= 100000 && c.abaRank <= 200000) add(check('aba', 2, 'ABA 排名', OK, String(Math.round(c.abaRank)), '落在 10–20 万'));
  else if (c.abaRank >= 50000 && c.abaRank <= 400000) add(check('aba', 2, 'ABA 排名', WARN, String(Math.round(c.abaRank)), '偏离 10–20 万'));
  else add(check('aba', 2, 'ABA 排名', BAD, String(Math.round(c.abaRank)), '过大或过小'));

  // 关键词结构：没有搜索量与 CPC，广告占比就是拍脑袋，盈亏平衡 CPC 也无从判断。
  const kw = marketProof.keywords;
  if (!kw.ready) {
    add(check('keywordStructure', 2, '关键词结构（搜索量/CPC）', UNKNOWN,
      kw.count ? kw.count + ' 个关键词，缺搜索量或 CPC' : '—',
      '补主关键词月搜索量、CPC、首页评论中位数；三平台竞价差异大，必须用本站点数据'));
  } else {
    const breakEven = kw.breakEvenCpcAt8Pct;
    add(check('keywordStructure', 2, '关键词结构（搜索量/CPC）',
      kw.primary.abaRank !== null && kw.primary.abaRank > 1000000 ? WARN : OK,
      kw.primary.keyword + '：月搜索 ' + Math.round(kw.primary.searchVolume)
      + '｜CPC ' + (kw.weightedCpc === null ? '未取到' : '$' + kw.weightedCpc.toFixed(2))
      + '｜盈亏平衡 CPC ' + (breakEven === null ? '未取到' : '$' + breakEven.toFixed(2)),
      breakEven !== null && kw.weightedCpc !== null && kw.weightedCpc > breakEven
        ? '实际 CPC 高于盈亏平衡 CPC：这个价位打不起广告，先改价/改成本'
        : '仅作首轮出价边界；转化率变化后必须重算'));
  }

  // 单一月份截面 ≠ 趋势：至少 3 个月才能判断是在涨还是在退。
  const tr = marketProof.trend;
  if (!tr.ready) {
    add(check('trendSeries', 2, '多周期趋势', UNKNOWN, tr.months ? tr.months + ' 个月' : '—', '补 ≥3 个月月销/价格/新上架数；单月截面不能当趋势'));
  } else {
    add(check('trendSeries', 2, '多周期趋势', tr.direction === '下降' ? WARN : OK,
      tr.months + ' 个月｜销量 ' + (tr.direction || '—')
      + '｜价格变化 ' + (tr.priceChange === null ? '未取到' : (tr.priceChange * 100).toFixed(0) + '%')
      + '｜新上架变化 ' + (tr.newEntrantTrend === null ? '未取到' : tr.newEntrantTrend),
      tr.direction === '下降' ? '近 3 个月下行，先查是季节性还是需求退潮' : '趋势与价格同步观察，每 7–14 天更新'));
  }

  // 3) 价格区间 ----------------------------------------------------------
  if (c.priceUSD === null) add(check('priceBand', 3, '售价区间', UNKNOWN, '—'));
  else if (c.priceUSD >= 15 && c.priceUSD <= 45) add(check('priceBand', 3, '售价区间', OK, '$' + c.priceUSD.toFixed(2), '稳健价带'));
  else if (c.priceUSD < 10) add(check('priceBand', 3, '售价区间', BAD, '$' + c.priceUSD.toFixed(2), '利润被物流吃掉'));
  else add(check('priceBand', 3, '售价区间', WARN, '$' + c.priceUSD.toFixed(2), c.priceUSD > 80 ? '需品牌与售后' : '偏离 15–45 美元'));

  const purchaseRatio = marginInfo?.profit?.purchaseRatio ?? (c.priceUSD && c.purchaseCNY !== null ? (c.purchaseCNY / (costFx ?? fx)) / c.priceUSD : null);
  if (purchaseRatio === null) add(check('purchaseRatio', 3, '采购成本占售价', UNKNOWN, '—'));
  else if (purchaseRatio <= 0.25) add(check('purchaseRatio', 3, '采购成本占售价', OK, (purchaseRatio * 100).toFixed(0) + '%'));
  else if (purchaseRatio <= 0.35) add(check('purchaseRatio', 3, '采购成本占售价', WARN, (purchaseRatio * 100).toFixed(0) + '%'));
  else add(check('purchaseRatio', 3, '采购成本占售价', BAD, (purchaseRatio * 100).toFixed(0) + '%', '抗风险能力差'));

  // 销售单位口径：1688 按「只/件」报价、Amazon 按「套/对/副」售卖时，不填对齐件数会差整倍数。
  const unitBasis = marginInfo?.profit?.unitBasis || null;
  if (unitBasis && unitBasis.ambiguous) {
    add(check('unitBasis', 3, '销售单位口径', BAD,
      '销售「' + unitBasis.saleUnit + '」≠ 采购「' + unitBasis.purchaseUnit + '」，未填件数',
      '补「包装对齐」件数（1 套 = 几件/几只），否则采购成本可能差 2–6 倍'));
  } else if (unitBasis && unitBasis.packUnits) {
    add(check('unitBasis', 3, '销售单位口径', OK, '1 ' + (unitBasis.saleUnit || '可售单位') + ' = ' + unitBasis.packUnits + ' ' + (unitBasis.purchaseUnit || '件'), '采购价已按可售单位折算'));
  } else if (unitBasis && unitBasis.saleUnit) {
    add(check('unitBasis', 3, '销售单位口径', UNKNOWN, unitBasis.saleUnit, '确认采购报价单位与售卖单位一致，并写进采集表'));
  } else {
    add(check('unitBasis', 3, '销售单位口径', UNKNOWN, '—', '写明销售单位（套/对/副）与采购单位（只/件）'));
  }

  // 4) 评分与评价 --------------------------------------------------------
  if (c.rating === null) add(check('rating', 4, '评分星级', UNKNOWN, '—'));
  else if (c.rating >= 4.3) add(check('rating', 4, '评分星级', OK, c.rating.toFixed(1)));
  else if (c.rating >= 4.0) add(check('rating', 4, '评分星级', WARN, c.rating.toFixed(1)));
  else add(check('rating', 4, '评分星级', WARN, c.rating.toFixed(1), '低评分 = 质量/体验差异化入口'));

  const mined = marketProof.reviews;
  if (c.reviewPain) {
    add(check('reviewPain', 7, '差评可解决性', OK, c.reviewPain, '已归纳出可解决差评点'));
  } else if (mined.themes.length > 0) {
    const top = mined.themes.slice(0, 3).map((theme) => theme.label + '×' + theme.count).join('、');
    add(check('reviewPain', 7, '差评可解决性', mined.ready ? OK : WARN,
      top + (mined.negativeSampleSize ? '（差评样本 ' + mined.negativeSampleSize + ' 条）' : ''),
      mined.ready
        ? '已归类差评并给出改进入口；改动效果仍需样品实测'
        : '差评样本不足：至少 10 条 1–3 星评论才能判断是普遍问题还是个例'));
  } else {
    add(check('reviewPain', 7, '差评可解决性', UNKNOWN, '—', '未抓取差评，需补 1–3 星评论并按主题归类'));
  }

  // 6) 季节性 ------------------------------------------------------------
  if (!c.seasonality) add(check('seasonality', 6, '季节性', UNKNOWN, '—'));
  else if (/强|季节|节日/.test(c.seasonality)) add(check('seasonality', 6, '季节性', WARN, c.seasonality, '备货与现金流压力'));
  else add(check('seasonality', 6, '季节性', OK, c.seasonality));

  // 7) 质量、退货与变体 --------------------------------------------------
  // 退货率口径必须能对账：采集表填 5%、类目报告写 10.1% 时，主表用的是哪一个要写清楚。
  const returnFromCategoryOnly = c.returnPctInput === null && c.categoryReturnPct !== null;
  if (c.returnPctInput !== null && c.categoryReturnPct !== null && Math.abs(c.returnPctInput - c.categoryReturnPct) > 0.01) {
    add(check('returnRateBasis', 7, '退货率口径一致性', WARN,
      '采集表 ' + (c.returnPctInput * 100).toFixed(1) + '%｜类目 ' + (c.categoryReturnPct * 100).toFixed(1) + '%',
      '主表按采集表值测算，但类目值更高：按类目重算的净利率见退货敏感性，不要引用类目退货率却用低值算利润'));
  } else if (returnFromCategoryOnly) {
    add(check('returnRateBasis', 7, '退货率来源', OK, '类目退货率 ' + (c.returnPct * 100).toFixed(1) + '%', '未填采集表退货率，已用类目值；有实测后替换'));
  }
  if (c.returnPct === null) add(check('returns', 7, '退货率', UNKNOWN, '—'));
  else if (c.returnPct <= 0.05) add(check('returns', 7, '退货率', OK, (c.returnPct * 100).toFixed(0) + '%'));
  else if (c.returnPct <= 0.10) add(check('returns', 7, '退货率', WARN, (c.returnPct * 100).toFixed(0) + '%'));
  else {
    add(check('returns', 7, '退货率', BAD, (c.returnPct * 100).toFixed(0) + '%', '需按 10%+ 重算利润，并确认退货件是否可二次销售'));
    // 差评证据可以来自平铺文字，也可以来自已归类的主题；两者都算「有可解决点」。
    const hasPainEvidence = Boolean(c.reviewPain) || marketProof.reviews.themes.length > 0;
    if (!hasPainEvidence) veto('RETURNS', '退货率过高', '退货率 ' + (c.returnPct * 100).toFixed(0) + '% > 10% 且未归纳出可解决差评点');
  }

  // 材质：201 不锈钢含锰、耐蚀性弱，潮湿柜体（厨房/卫浴）易起锈点，是差评与退货的头号来源。
  if (!c.material) {
    add(check('material', 7, '材质与使用环境', UNKNOWN, '—', '补材质牌号（如 201/304/冷轧钢）与表面处理'));
  } else if (/201/.test(c.material)) {
    add(check('material', 7, '材质与使用环境', WARN, c.material, '201 不锈钢耐蚀性弱：潮湿/厨房/卫浴场景易起锈；改 304 或明确标注使用环境'));
  } else if (/304|316/.test(c.material)) {
    add(check('material', 7, '材质与使用环境', OK, c.material, '304/316 耐蚀性可覆盖潮湿场景'));
  } else {
    add(check('material', 7, '材质与使用环境', WARN, c.material, '非不锈钢：需确认镀层、盐雾与承重测试'));
  }

  // 竞品 Listing 变体数反映竞争结构，不等于我方首发 SKU 数。库存否决只看我方计划。
  if (c.competitorVariants === null) add(check('competitorVariants', 7, '竞品 Listing 变体数', UNKNOWN, '—'));
  else add(check('competitorVariants', 7, '竞品 Listing 变体数', c.competitorVariants > 12 ? WARN : OK, String(c.competitorVariants), c.competitorVariants > 12 ? '竞品靠多变体聚合评价，需评估单 SKU 切入难度' : '仅作竞争结构参考'));
  if (c.plannedSkuCount === null) add(check('plannedSkuCount', 7, '我方计划 SKU 数', UNKNOWN, '—', '必须与竞品变体数分开填写'));
  else if (c.plannedSkuCount > 3) {
    add(check('plannedSkuCount', 7, '我方计划 SKU 数', BAD, String(c.plannedSkuCount), '新卖家首发不建议 > 3'));
    veto('PLANNED_SKUS', '首发 SKU 过多', '我方计划 SKU 数 ' + c.plannedSkuCount + ' > 3');
  } else add(check('plannedSkuCount', 7, '我方计划 SKU 数', OK, String(c.plannedSkuCount)));

  // 8) 运输便利性 --------------------------------------------------------
  const logisticsRatio = marginInfo?.profit?.logisticsRatio ?? null;
  if (logisticsRatio === null) add(check('logistics', 8, '物流占售价', UNKNOWN, '—', '缺 FBA / 头程 / 售价'));
  else if (logisticsRatio >= 0.10 && logisticsRatio <= 0.15) add(check('logistics', 8, '物流占售价', OK, (logisticsRatio * 100).toFixed(0) + '%'));
  else if (logisticsRatio <= 0.20) add(check('logistics', 8, '物流占售价', WARN, (logisticsRatio * 100).toFixed(0) + '%'));
  else add(check('logistics', 8, '物流占售价', BAD, (logisticsRatio * 100).toFixed(0) + '%', '> 20% 建议放弃'));

  // FBA 尺寸分段：长条件（滑轨/杆/支架）最容易在这里被误判成小件。
  const profit = marginInfo?.profit || null;
  if (!profit || profit.fbaSizeTier === 'unknown') {
    add(check('fbaSizeTier', 8, 'FBA 尺寸分段', UNKNOWN, '尺寸未取到',
      '补包装长宽高（cm）；长边 >18in 即越过大号标准件，费率与仓储费结构完全不同'));
  } else if (profit.fbaSizeBlocking) {
    add(check('fbaSizeTier', 8, 'FBA 尺寸分段', BAD, profit.fbaSizeLabel,
      '进入大件/超大件：配送费未计，必须用费用预览器按实测包装复算，另计入库配置费与仓储费'));
  } else if (profit.fbaSizeTier === 'large_bulky' || profit.fbaSizeTier === 'oversize') {
    add(check('fbaSizeTier', 8, 'FBA 尺寸分段', WARN, profit.fbaSizeLabel + '｜配送费 $' + (profit.fbaFeeUSD ?? '未取到'),
      '大件分段：已按给定配送费计入，但仓储、入库配置费与旺季附加费仍需单列；长条件优先考虑组合装/改短/FBM'));
  } else {
    add(check('fbaSizeTier', 8, 'FBA 尺寸分段', profit.fbaMustVerify ? WARN : OK,
      profit.fbaSizeLabel + '｜配送费 $' + (profit.fbaFeeUSD ?? '未取到'),
      profit.fbaMustVerify ? '分段已越过小号标准件：费率需用费用预览器确认，不要沿用旧报价' : '与重量档一致'));
  }

  if (c.fragile && riskText(c.fragile)) {
    add(check('fragile', 8, '易碎 / 抛货', BAD, c.fragile, '头程与退货风险高'));
    veto('FRAGILE', '易碎 / 抛货', '标记为「' + c.fragile + '」');
  } else if (c.fragile) {
    add(check('fragile', 8, '易碎 / 抛货', OK, c.fragile));
  } else {
    add(check('fragile', 8, '易碎 / 抛货', UNKNOWN, '—', '未确认包装形态'));
  }
  if (c.weightG !== null && c.weightG > 2000) {
    add(check('oversize', 8, '大件抛货', BAD, Math.round(c.weightG) + 'g', '> 2kg 头程/FBA 费用高'));
    veto('OVERSIZE', '大件抛货', '单件 ' + Math.round(c.weightG) + 'g > 2000g');
  }
  const hasAllDims = c.dims.lengthCm > 0 && c.dims.widthCm > 0 && c.dims.heightCm > 0;
  if (!hasAllDims) add(check('dimensionIntegrity', 8, '包装尺寸证据', UNKNOWN, '—', '需实测包装长宽高（cm）'));
  else {
    const dimensionalWeightG = (c.dims.lengthCm * c.dims.widthCm * c.dims.heightCm) / 5;
    const ratioToScale = c.weightG && c.weightG > 0 ? dimensionalWeightG / c.weightG : null;
    const suspicious = ratioToScale !== null && ratioToScale > 4;
    add(check('dimensionIntegrity', 8, '包装尺寸证据', suspicious ? WARN : OK,
      c.dims.lengthCm + '×' + c.dims.widthCm + '×' + c.dims.heightCm + 'cm',
      suspicious ? '体积重约为实重 ' + ratioToScale.toFixed(1) + ' 倍；可能发生 inch/cm 重复换算或未填包装尺寸，必须复测后再采购' : '按 cm 原样使用；不做二次单位换算'));
  }

  // 9) 供应链 ------------------------------------------------------------
  if (c.supplierCount === null) add(check('supplyChain', 9, '供应商数量', UNKNOWN, '—', '需人工确认工厂资源'));
  else if (c.supplierCount >= 2) add(check('supplyChain', 9, '供应商数量', OK, String(c.supplierCount)));
  else add(check('supplyChain', 9, '供应商数量', WARN, String(c.supplierCount), '单一供应风险'));

  // 10) 侵权 / 认证 ------------------------------------------------------
  // FTO：软关（缓冲阻尼）等结构是专利重灾区，必须逐项给出检索结论。
  const fto = marketProof.fto;
  if (fto.blocked) {
    add(check('fto', 10, 'FTO 逐项检索', BAD, fto.status, '检索命中侵权风险：先做规避设计或换款，不要上架'));
    veto('FTO', 'FTO 检索命中风险', fto.status);
  } else if (!fto.complete) {
    add(check('fto', 10, 'FTO 逐项检索', UNKNOWN, fto.status,
      '缺 ' + (fto.missing.join('、') || '检索结论') + '；未完成检索不能按「无风险」计'));
  } else {
    add(check('fto', 10, 'FTO 逐项检索', OK, '外观/实用新型/商标/图片版权均无阻断', '检索时间 ' + fto.searchedAt));
  }

  if (!c.patentRisk) add(check('patent', 10, '专利/商标风险', UNKNOWN, '—', '必须人工查 WIPO / 商标'));
  else if (isPendingValue(c.patentRisk)) add(check('patent', 10, '专利/商标风险', UNKNOWN, c.patentRisk, '尚未完成检索，不能按「无风险」计'));
  else if (riskText(c.patentRisk)) {
    add(check('patent', 10, '专利/商标风险', BAD, c.patentRisk));
    veto('PATENT', '专利 / 商标风险', c.patentRisk);
  } else add(check('patent', 10, '专利/商标风险', OK, c.patentRisk));

  if (!c.certification) add(check('certification', 10, '认证要求', UNKNOWN, '—'));
  else if (isPendingValue(c.certification)) add(check('certification', 10, '认证要求', UNKNOWN, c.certification, '未确认证书状态'));
  else if (/缺|未|无|不适用|不需要|无需/.test(c.certification) || /^(无|none)$/i.test(c.certification)) {
    add(check('certification', 10, '认证要求', OK, c.certification));
  } else add(check('certification', 10, '认证要求', WARN, c.certification, '需确认证书是否拿得到'));

  // 11) 利润 -------------------------------------------------------------
  // 关税：没有 HTS 税率就不是完整利润；主表按 0 计只是「未计关税」口径。
  if (!profit || !profit.duty || profit.duty.missing) {
    add(check('duty', 11, '关税 / HTS', UNKNOWN,
      profit?.duty?.htsCode || '—',
      '补 HTS 编码与实际税率（基础税率 + 301 加征）；报告已给出 7.5% / 25% 敏感性，但不能替代真实税率'));
  } else {
    add(check('duty', 11, '关税 / HTS', OK,
      (profit.duty.htsCode || '未填 HTS') + '｜' + (profit.duty.rate * 100).toFixed(1) + '%｜$' + (profit.dutyUSD ?? 0).toFixed(2),
      profit.duty.source));
  }

  if (margin === null) add(check('netMargin', 11, '净利率', UNKNOWN, '—', marginInfo?.source || '缺售价/采购价/配送费'));
  else if (margin > 0.30) add(check('netMargin', 11, '净利率', OK, (margin * 100).toFixed(1) + '%', marginInfo.source));
  else if (margin > 0.25) add(check('netMargin', 11, '净利率', WARN, (margin * 100).toFixed(1) + '%', smallVolume ? '小体量需 > 30%' : '过主红线 25%，未到 30%'));
  else if (margin >= 0.15) add(check('netMargin', 11, '净利率', WARN, (margin * 100).toFixed(1) + '%', '15%–25%：只能靠体量'));
  else {
    add(check('netMargin', 11, '净利率', BAD, (margin * 100).toFixed(1) + '%', '< 15%'));
    veto('MARGIN', '净利率过低', '净利率 ' + (margin * 100).toFixed(1) + '% < 15%');
  }

  if (c.adPct === null) add(check('adRatio', 11, '广告占售价', UNKNOWN, '—'));
  else if (c.adPct >= 0.08 && c.adPct <= 0.12) add(check('adRatio', 11, '广告占售价', OK, (c.adPct * 100).toFixed(0) + '%'));
  else if (c.adPct <= 0.15) add(check('adRatio', 11, '广告占售价', WARN, (c.adPct * 100).toFixed(0) + '%'));
  else add(check('adRatio', 11, '广告占售价', BAD, (c.adPct * 100).toFixed(0) + '%', '> 15% 危险'));

  // 类目层级（一票否决：大类目不做）
  const depth = levelOf(c.categoryPath);
  if (depth === 0) add(check('categoryDepth', 1, '类目层级', UNKNOWN, '—', '未提供类目路径'));
  else if (depth >= 3) add(check('categoryDepth', 1, '类目层级', OK, depth + ' 级', c.categoryPath));
  else {
    add(check('categoryDepth', 1, '类目层级', BAD, depth + ' 级', '必须下钻到三、四级'));
    veto('CATEGORY_DEPTH', '大类目不做', '只到 ' + depth + ' 级类目，必须下钻到三、四级细分类目');
  }

  const judged = checks.filter((item) => item.status !== UNKNOWN);
  const okCount = judged.filter((item) => item.status === OK).length;
  const hitRate = judged.length > 0 ? okCount / judged.length : 0;

  let tier;
  let tierReason;
  if (vetoes.length > 0) {
    tier = '淘汰';
    tierReason = '命中一票否决：' + vetoes.map((v) => v.label).join('、');
  } else if (margin === null || judged.length < MIN_JUDGED) {
    tier = '待复核';
    tierReason = margin === null ? '缺净利率，无法给档位' : '可判定 KPI 仅 ' + judged.length + ' 项（< ' + MIN_JUDGED + '），不给档位';
  } else if (hitRate >= 0.8 && margin > 0.30) {
    tier = '一档';
    tierReason = '命中率 ' + Math.round(hitRate * 100) + '%，净利率 ' + (margin * 100).toFixed(1) + '%';
  } else if (hitRate >= 0.6 && margin >= 0.25 && !(smallVolume && margin <= 0.30)) {
    tier = '二档';
    tierReason = '命中率 ' + Math.round(hitRate * 100) + '%，净利率 ' + (margin * 100).toFixed(1) + '%';
  } else {
    tier = '三档';
    tierReason = smallVolume && margin !== null && margin > 0.25 && margin <= 0.30
      ? '小体量（≤' + smallVolumeUnits + ' 单）净利率需 > 30%，当前 ' + (margin * 100).toFixed(1) + '%'
      : '命中率 ' + Math.round(hitRate * 100) + '%，净利率 ' + (margin === null ? '未知' : (margin * 100).toFixed(1) + '%');
  }

  const evidenceChain = buildEvidenceChain({ candidate: { checks, vetoes, classRisks, fieldEvidence: c.fieldEvidence, pageContract: c.pageContract } });
  return {
    asin: c.asin,
    name: c.name,
    url: c.url,
    brand: c.brand,
    categoryPath: c.categoryPath,
    priceUSD: c.priceUSD,
    rating: c.rating,
    reviews: c.reviews,
    monthlySales: c.monthlySales,
    smallVolume,
    margin,
    marginSource: marginInfo ? marginInfo.source : null,
    profit: marginInfo ? marginInfo.profit : null,
    checks,
    judgedCount: judged.length,
    hitRate,
    marketProof,
    vetoes: evidenceChain.vetoes,
    classRisks,
    evidenceChain,
    dataConfidence: assessDataConfidence({ checks, margin, priceUSD: c.priceUSD, provenance: { offerUrl: c.offerUrl } }),
    unknown,
    tier,
    tierReason,
    provenance: {
      source: c.sourceLabel,
      collectedAt: c.collectedAt,
      listingUrl: c.url,
      offerUrl: c.offerUrl,
      categoryPath: c.categoryPath,
      pageContract: c.pageContract,
      fieldEvidence: c.fieldEvidence,
    },
    inputs: {
      priceUSD: c.priceUSD,
      // 可售单位采购成本（已按包装对齐折算）+ 折算依据，报告里要能核
      purchaseCNY: marginInfo && marginInfo.profit ? marginInfo.profit.purchaseCNY : c.purchaseCNY,
      unitPriceCNY: c.unitPriceCNY,
      packUnits: c.packUnits,
      packAligned: Boolean(c.unitPriceCNY !== null && c.packUnits),
      weightG: c.weightG,
      dims: c.dims,
      htsCode: c.htsCode || null,
      dutyRatePct: c.dutyRatePct,
      section301Pct: c.section301Pct,
      dutyPerUnitUSD: c.dutyPerUnitUSD,
      returnFeePerUnitUSD: c.returnFeePerUnitUSD,
      returnRecoveryRate: c.returnRecoveryRate,
      saleUnit: c.saleUnit || null,
      purchaseUnit: c.purchaseUnit || null,
      material: c.material || null,
      plannedSkuCount: c.plannedSkuCount,
      competitorVariants: c.competitorVariants,
      fbaFeeUSD: c.fbaFeeUSD,
      adPct: c.adPct,
      returnPct: c.returnPct,
      returnPctInput: c.returnPctInput,
      categoryReturnPct: c.categoryReturnPct,
      returnFromCategoryOnly: c.returnPctInput === null && c.categoryReturnPct !== null,
      commissionPct: c.commissionPct,
      firstMileUSD: c.firstMileUSD,
      otherUSD: c.otherUSD,
      fbaExtraUSD: c.fbaExtraUSD,
      brandConcentrationPct: c.brandConcentrationPct,
      top10Reviews: c.top10Reviews,
      newProductPct: c.newProductPct,
      top100Units: c.top100Units,
      abaRank: c.abaRank,
    },
    flags: {
      hasPain: Boolean(c.reviewPain),
      seasonality: c.seasonality,
      trend: c.trend,
      newProductPct: c.newProductPct,
      brandConcentrationPct: c.brandConcentrationPct,
      logisticsRatio,
    },
  };
}

/** 批量体检：排序（档位优先、净利率次之）+ 汇总（分档、共性短板、待复核项）。 */
export function evaluateBatch(rows, opts = {}) {
  const list = Array.isArray(rows) ? rows : [];
  // 保留源行索引：排序后仍能把闸门证据精确绑定回原始行，避免重复/空 ASIN 串证据。
  const results = list.map((row, sourceIndex) => ({ ...evaluateCandidate(row, opts), sourceIndex }));
  const channelId = opts.channel || 'amazon-fba';
  const order = { '一档': 0, '二档': 1, '三档': 2, '待复核': 3, '淘汰': 4 };
  results.sort((a, b) => {
    const diff = (order[a.tier] ?? 9) - (order[b.tier] ?? 9);
    if (diff !== 0) return diff;
    return (b.margin ?? -1) - (a.margin ?? -1);
  });
  const tiers = Object.fromEntries(TIERS.map((tier) => [tier, results.filter((item) => item.tier === tier).length]));
  const margins = results.map((item) => item.margin).filter((value) => typeof value === 'number');
  const gaps = new Map();
  for (const item of results) {
    for (const checkItem of item.checks) {
      if (checkItem.status !== BAD && checkItem.status !== WARN) continue;
      const hit = gaps.get(checkItem.label) || { label: checkItem.label, dimension: checkItem.dimensionLabel, fail: 0, warn: 0 };
      if (checkItem.status === BAD) hit.fail += 1;
      else hit.warn += 1;
      gaps.set(checkItem.label, hit);
    }
  }
  return {
    total: results.length,
    results,
    summary: {
      channel: channelId,
      tiers,
      avgMargin: margins.length ? margins.reduce((sum, value) => sum + value, 0) / margins.length : null,
      commonGaps: [...gaps.values()].sort((a, b) => (b.fail * 2 + b.warn) - (a.fail * 2 + a.warn)).slice(0, 8),
      vetoed: results.filter((item) => item.vetoes.length > 0).length,
      classRisks: [...new Set(results.flatMap((item) => item.classRisks || []))],
      needsReview: results.filter((item) => item.tier === '待复核').map((item) => ({ asin: item.asin, name: item.name, missing: item.unknown })),
    },
  };
}
