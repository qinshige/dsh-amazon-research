import { resolveChannel } from './channels.js';
import { getFreightRules, firstMileFeeCNY } from './freight-rules.js';

/**
 * dsh-amazon-research · host/sourcing/cost-model.js
 * 全成本落地测算 + 净利率口径的利润判定（纯函数 / ESM / 无网络 / 无第三方依赖）。
 *
 * 口径来源（工作区既有方法论）：
 *   - research/supply/supply_成本与变体.md §2：
 *       毛利额 = 售价 − 采购成本 − 头程物流 − 平台佣金(15%) − FBA 配送费 − 广告(10%) − 退货损耗(5%)
 *       净利率 = 毛利额 ÷ 售价
 *       红线：净利率 > 25%（小体量品 > 30%）；物流占售价 10%–15%（> 20% 建议放弃）；采购占售价 ≤ 25%
 *   - 知识库《亚马逊选品实操指南》：
 *       「去掉采购、头程、配送费、佣金、10% 广告成本、5% 退货成本；建议利润率超过 25% 以上的才考虑」
 *       「利润低的产品能够去做体量也可以接受（15%-20% 利润率），体量较小（100-200 单）利润率要高于 30%」
 *       「15-20 美金的售价，采购价要控制在 30 人民币以下，配送费在 4.5 美金以下」
 *       「1688 的图片千万不要用」→ 报告层给图片/外观专利提醒
 *
 * 两个口径必须分清（评分与报告都会写明）：
 *   - 毛利率 grossMargin：只扣采购 + 头程 + FBA（上游五维「毛利率档位」口径）
 *   - 净利率 netMargin：扣完佣金 + 广告 + 退货 + 其它（**本模块口径**，更严格、更接近真实到手）
 *   两者**不可直接比较**，分数变化不代表同一口径下变高。
 *
 * 数据纪律：所有估算参数在 notes 里标注「估算值」，页面实测值标注「实测值」。
 */

const OZ_TO_G = 28.349523125;

/** 厘米 → 英寸（FBA 尺寸分段用英寸）。 */
const CM_PER_INCH = 2.54;
/** 磅 → 克。 */
const G_PER_LB = 453.59237;

/** 净利率红线（主红线）：> 25% 才考虑。 */
export const NET_MARGIN_REDLINE = 0.25;
/** 小体量品净利率红线：> 30%（KB：体量较小 100–200 单的产品利润率要高于 30%）。 */
export const SMALL_VOLUME_NET_MARGIN_REDLINE = 0.3;
/** 利润低但可跑体量的下限（KB：15%–20% 利润率也可接受）。 */
export const VOLUME_ACCEPTABLE_NET_MARGIN = 0.15;
/** 物流（头程 + FBA）占售价的理想带。 */
export const LOGISTICS_RATIO_MIN = 0.1;
export const LOGISTICS_RATIO_MAX = 0.15;
/** 物流占售价超过该值 → 提示放弃。 */
export const LOGISTICS_RATIO_ABORT = 0.2;
/** 采购成本占售价上限（KB 低价段约束）。 */
export const PURCHASE_RATIO_MAX = 0.25;
/** KB 硬约束：$15–20 售价段 → 采购价 ≤ ¥30 且 FBA 配送费 < $4.5。 */
export const LOW_PRICE_BAND = Object.freeze({
  minUSD: 15,
  maxUSD: 20,
  maxPurchaseCNY: 30,
  maxFbaFeeUSD: 4.5,
});

/**
 * 成本口径档（用户口径，v0.4.9 起为默认）：
 *   - 平台佣金 6%
 *   - 广告 10%
 *   - 退货 5%
 *   - 其它费用 0（暂不计）
 *   - 头程按**实时海运 / 空运运价**折算（见 host/sourcing/freight.js）
 *
 * 为什么佣金是 6%：这是跨境直发（TikTok Shop 美国站）多数类目的实际费率。
 * ⚠️ Amazon 美国站的**平台佣金通常按类目在 8%~17%**（工具/家居 15%、服饰 17%），
 * 若走 Amazon 渠道请用 referralRate 覆盖，否则净利率会被高估。
 */
export const DEFAULT_COST_PARAMS = Object.freeze({
  /** 成本汇率：把人民币成本（1688 采购价等）折成美元时用。 */
  costFx: 6.7,
  /** 结算汇率：把美元收入折成人民币结算时用。 */
  settleFx: 6.6,
  /** 兼容旧字段：等价于 costFx。 */
  fx: 6.7,
  /** 头程默认运输方式：sea | air | express */
  freightMode: 'sea',
  /** 头程兜底费率（¥/kg）：实时接口与手动值都没有时用内置表 */
  firstMilePerKgCNY: 18,
  /** 平台佣金 */
  referralRate: 0.06,
  /** 广告 */
  adRate: 0.1,
  /** 退货损耗 */
  returnRate: 0.05,
  /** 其它费用（仓储/操作等）：用户口径暂时不计 */
  otherUSD: 0,
});

/** FBA 配送费档位（**估算值**：按美国站小号标准件费率，重量取自 1688 详情页件重）。 */
export const FBA_FEE_TIERS = Object.freeze([
  Object.freeze({ key: 'small_4oz', label: '小号标准件 ≤4oz', maxOz: 4, feeUSD: 3.22 }),
  Object.freeze({ key: 'small_8oz', label: '小号标准件 4–8oz', maxOz: 8, feeUSD: 3.4 }),
  Object.freeze({ key: 'small_12oz', label: '小号标准件 8–12oz', maxOz: 12, feeUSD: 3.55 }),
  Object.freeze({ key: 'small_16oz', label: '小号标准件 12–16oz', maxOz: 16, feeUSD: 3.77 }),
  Object.freeze({ key: 'large_standard', label: '大号标准件 >16oz', maxOz: Infinity, feeUSD: 5.3 }),
]);

/**
 * TikTok Shop 美区 FBT 履约费档位（**实测 2026 费率**，单件订单口径）。
 * 来源：ttcalc.shop《TikTok Shop FBT Fees 2026》/ howcalculate.com《TikTok FBT 2026 Fees》
 * （2026-12-07 检索核对）。多件订单有折扣：2 件（4–8oz）$2.91/件、3 件 $2.36/件、
 * 4 件以上 $1.93/件；仓储 60 天免费；退货处理费 $0.35–$1.00/件。
 * >2lb 档费率表未列，按 1–2lb 档 $5.71 作下限估并标 mustVerify。
 */
export const FBT_FEE_TIERS = Object.freeze([
  Object.freeze({ key: 'fbt_4oz', label: 'FBT ≤4oz', maxOz: 4, feeUSD: 4.28, estimated: false }),
  Object.freeze({ key: 'fbt_8oz', label: 'FBT 4–8oz', maxOz: 8, feeUSD: 4.52, estimated: false }),
  Object.freeze({ key: 'fbt_12oz', label: 'FBT 8–12oz', maxOz: 12, feeUSD: 4.7, estimated: false }),
  Object.freeze({ key: 'fbt_2lb', label: 'FBT 1–2lb', maxOz: 32, feeUSD: 5.71, estimated: false }),
  Object.freeze({ key: 'fbt_over2lb', label: 'FBT >2lb（费率表未列，按 1–2lb 档下限估）', maxOz: Infinity, feeUSD: 5.71, estimated: true }),
]);

/** 把任意值安全转成有限数字。 */
function num(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    const cleaned = value.trim().replace(/,/g, '').replace(/%$/, '');
    if (cleaned === '') return null;
    const parsed = Number(cleaned);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/** 四舍五入到指定小数位。 */
function round(value, digits = 2) {
  const factor = 10 ** digits;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

/** 把 0~1 比例转成 0~1；非法返回 null。 */
function asRatio(value) {
  const parsed = num(value);
  if (parsed === null || parsed < 0) return null;
  if (parsed > 1) return parsed <= 100 ? parsed / 100 : null;
  return parsed;
}

/**
 * 把可能是**负数**的比例解析成 -1~1（或 -100~100 写法）。
 *
 * 为什么需要它：净利率可以是负（售价低于全成本）。若沿用 asRatio，
 * 负净利率会被当成「非法值 → null」→ 既被判定成「数据缺失」，
 * 又会被 aggregateNetMargin 当成「未算出净利率」排除出加权，
 * 导致加权净利率被系统性高估（实测：真实 -9% 被算成 +43%）。
 */
function asSignedRatio(value) {
  const parsed = num(value);
  if (parsed === null) return null;
  if (parsed < -1) return parsed >= -100 ? parsed / 100 : null;
  if (parsed > 1) return parsed <= 100 ? parsed / 100 : null;
  return parsed;
}

/** 百分比展示。 */
function pct(ratio, digits = 2) {
  return (ratio * 100).toFixed(digits) + '%';
}

/** 金额展示（USD）。 */
function usd(value, digits = 2) {
  const parsed = num(value);
  if (parsed === null) return '未取到';
  return '$' + parsed.toFixed(digits);
}

/**
 * FBA 尺寸分段边界（美国站**参考规则**，用于判定落在哪一档，不承诺当年费率）。
 *
 * 关键：配送费由「尺寸分段 + 计费重」共同决定，单看重量会把长条件（滑轨、窗帘杆、支架）
 * 误判成小号标准件——18 英寸以上的长边直接越过「大号标准件」上限，进入大件/超大件，
 * 费率是小件的数倍，且还有入库配置费、月度仓储费、旺季附加费。
 * 因此：超出大号标准件时**不给费率**，标记 blocking，必须用费用预览器按实测包装复算。
 */
export const FBA_SIZE_TIERS = Object.freeze([
  Object.freeze({ key: 'small_standard', label: '小号标准件', maxLongestIn: 15, maxMedianIn: 12, maxShortestIn: 0.75, maxWeightG: 16 * OZ_TO_G }),
  Object.freeze({ key: 'large_standard', label: '大号标准件', maxLongestIn: 18, maxMedianIn: 14, maxShortestIn: 8, maxWeightG: 20 * G_PER_LB }),
  Object.freeze({ key: 'large_bulky', label: '大件（Large bulky）', maxLongestIn: 59, maxMedianIn: 33, maxShortestIn: 33, maxWeightG: 50 * G_PER_LB }),
]);

/** 大号标准件参考费率（沿用旧版估算值，只作占位，必须用费用预览器复算）。 */
export const LARGE_STANDARD_REFERENCE_USD = 5.3;

/**
 * 按包装尺寸判定 FBA 尺寸分段（英寸；输入为厘米）。
 * @param {{weightG?:number|null, dims?:{lengthCm?:number|null,widthCm?:number|null,heightCm?:number|null}|null}} input
 * @returns {{key:string,label:string,longestIn:number|null,medianIn:number|null,shortestIn:number|null,dimsCm:object|null,weightG:number|null,confidence:string,blocking:boolean,reason:string|null}}
 */
export function classifyFbaSize(input = {}) {
  const dims = input.dims && typeof input.dims === 'object' ? input.dims : null;
  const lengthCm = num(dims?.lengthCm);
  const widthCm = num(dims?.widthCm);
  const heightCm = num(dims?.heightCm);
  const grams = num(input.weightG);
  const hasDims = lengthCm !== null && lengthCm > 0 && widthCm !== null && widthCm > 0 && heightCm !== null && heightCm > 0;
  if (!hasDims) {
    return {
      key: 'unknown',
      label: '尺寸未取到',
      longestIn: null,
      medianIn: null,
      shortestIn: null,
      dimsCm: null,
      weightG: grams,
      confidence: 'low',
      blocking: false,
      reason: '缺包装长宽高（cm），无法判定是否越过小号/大号标准件上限',
    };
  }
  const sides = [lengthCm, widthCm, heightCm].map((cm) => cm / CM_PER_INCH).sort((a, b) => b - a);
  const [longestIn, medianIn, shortestIn] = sides;
  const dimsCm = { lengthCm, widthCm, heightCm };
  const tier = FBA_SIZE_TIERS.find((item) => longestIn <= item.maxLongestIn
    && medianIn <= item.maxMedianIn
    && shortestIn <= item.maxShortestIn
    && (grams === null || grams <= item.maxWeightG));
  if (!tier) {
    return {
      key: 'oversize',
      label: '超大件',
      longestIn: round(longestIn, 2),
      medianIn: round(medianIn, 2),
      shortestIn: round(shortestIn, 2),
      dimsCm,
      weightG: grams,
      confidence: 'high',
      blocking: true,
      reason: '包装尺寸/重量超出大件上限，FBA 费率与仓储费必须用费用预览器复算；不套用小件费率',
    };
  }
  return {
    key: tier.key,
    label: tier.label,
    longestIn: round(longestIn, 2),
    medianIn: round(medianIn, 2),
    shortestIn: round(shortestIn, 2),
    dimsCm,
    weightG: grams,
    confidence: grams === null ? 'low' : 'medium',
    blocking: tier.key === 'large_bulky',
    reason: tier.key === 'large_bulky'
      ? '最长边超过大号标准件 18in 上限，进入大件分段：配送费、入库配置费与仓储费均显著高于小件，必须按实测包装复算'
      : null,
  };
}

/**
 * 按重量估算 FBA 配送费（**估算值**）。
 * 档位来源：research/supply/supply_成本与变体.md §2.3（小号标准 ≤4oz $3.22 / 4–8oz $3.40 /
 * 8–12oz $3.55 / 12–16oz $3.77；>16oz 按大号标准 $5.30 估，区间 $5.10–$5.50）。
 * @param {number|null} weightG 件重（克）
 * @returns {{feeUSD:number, tier:string, label:string, oz:number|null, weightG:number|null, estimated:boolean, reason:string|null}}
 */
export function estimateFbaFee(weightG) {
  const grams = num(weightG);
  if (grams === null || !(grams > 0)) {
    const tier = FBA_FEE_TIERS[0];
    return {
      feeUSD: tier.feeUSD,
      tier: tier.key,
      label: tier.label,
      oz: null,
      weightG: null,
      estimated: true,
      reason: '未取到件重，按小号标准件最低档 $3.22 估算（重量越大实际配送费越高）',
    };
  }
  const oz = grams / OZ_TO_G;
  const tier = FBA_FEE_TIERS.find((item) => oz <= item.maxOz) ?? FBA_FEE_TIERS[FBA_FEE_TIERS.length - 1];
  return {
    feeUSD: tier.feeUSD,
    tier: tier.key,
    label: tier.label,
    oz: round(oz, 2),
    weightG: grams,
    estimated: true,
    reason: null,
  };
}

/**
 * 尺寸分段 + 重量联合估算 FBA 配送费。
 *
 * 与只看重量的版本的区别：
 *   - 有包装尺寸时先判分段；越过 18in 大号标准件上限 → feeUSD = null（blocking），
 *     由调用方把净利率标成「未知」，而不是继续用小件费率算出一个虚假的 28% 净利率；
 *   - 落在大号标准件 → 给参考值但标记 mustVerify，要求费用预览器复算；
 *   - 小号标准件 → 沿用现有重量档（估算值）。
 *
 * @param {{weightG?:number|null, dims?:object|null}} input
 */
export function estimateFbaFeeDetailed(input = {}) {
  const grams = num(input?.weightG);
  const size = classifyFbaSize({ weightG: grams, dims: input?.dims });
  if (size.blocking) {
    return {
      feeUSD: null,
      tier: size.key,
      label: size.label,
      oz: grams !== null ? round(grams / OZ_TO_G, 2) : null,
      weightG: grams,
      estimated: true,
      mustVerify: true,
      blocking: true,
      size,
      reason: size.reason,
    };
  }
  if (size.key === 'large_standard') {
    return {
      feeUSD: LARGE_STANDARD_REFERENCE_USD,
      tier: 'large_standard',
      label: '大号标准件',
      oz: grams !== null ? round(grams / OZ_TO_G, 2) : null,
      weightG: grams,
      estimated: true,
      mustVerify: true,
      blocking: false,
      size,
      reason: '按大号标准件参考值估算；尺寸/重量已进入大号标准件，必须用费用预览器复算，并另计入库配置费与仓储费',
    };
  }
  const base = estimateFbaFee(grams);
  return { ...base, mustVerify: size.key === 'unknown', blocking: false, size };
}

/**
 * 解析关税（HTS + 301 等）。
 *
 * 纪律：关税**不能默认 0**。没有税率时返回 dutyUSD=0 但 missing=true，
 * 报告必须写「未计关税」，并同时给出 7.5% / 25% 两档敏感性；
 * 只有显式给出税率或每件税额才算已计入。
 *
 * @param {object} input
 * @param {number} input.declaredValueUSD 申报价值（通常≈采购价 FOB；不含运保）
 * @param {number} [input.baseDutyPct] HTS 基础税率（%）
 * @param {number} [input.section301Pct] 301 加征（%）
 * @param {number} [input.otherDutyPct] 其它加征（%）
 * @param {number} [input.dutyRatePct] 直接给合计税率（%），优先于分项
 * @param {number} [input.dutyPerUnitUSD] 直接给每件税额（USD），最高优先
 * @param {string} [input.htsCode] HTS 编码
 * @returns {{dutyUSD:number|null, rate:number|null, htsCode:string, components:object|null, missing:boolean, source:string}}
 */
export function resolveDuty(input = {}) {
  const src = input && typeof input === 'object' ? input : {};
  const htsCode = typeof src.htsCode === 'string' ? src.htsCode.trim() : '';
  const perUnit = num(src.dutyPerUnitUSD);
  if (perUnit !== null && perUnit >= 0) {
    return { dutyUSD: round(perUnit, 4), rate: null, htsCode, components: null, missing: false, source: '手动每件税额' };
  }
  const direct = num(src.dutyRatePct);
  const base = num(src.baseDutyPct);
  const s301 = num(src.section301Pct);
  const other = num(src.otherDutyPct);
  let ratePct = null;
  if (direct !== null) ratePct = direct;
  else if (base !== null || s301 !== null || other !== null) ratePct = (base ?? 0) + (s301 ?? 0) + (other ?? 0);
  if (ratePct === null) {
    return {
      dutyUSD: 0,
      rate: null,
      htsCode,
      components: null,
      missing: true,
      source: '未取到 HTS 税率',
    };
  }
  const declared = num(src.declaredValueUSD) ?? 0;
  return {
    dutyUSD: round(declared * ratePct / 100, 4),
    rate: round(ratePct / 100, 4),
    htsCode,
    components: { base: base ?? null, section301: s301 ?? null, other: other ?? null },
    missing: false,
    source: direct !== null ? '手动合计税率' : 'HTS 分项税率',
  };
}

/** 关税敏感性默认档（0% / 7.5% / 25%）：只用于展示，不写进主利润表。 */
export const DUTY_SCENARIO_RATES = Object.freeze([0, 0.075, 0.25]);

/**
 * 按渠道解析履约成本。
 *   - amazon-fba：按件重档位表（FBA 配送费）
 *   - amazon-fbm：无平台配送费（买家运费自理 / 自行处理退货）
 *   - 跨境直发：每件基础 + 每 kg 增量（头程并入，不再单算）
 */
function resolveFulfillment(channel, { givenFeeUSD, weightG, assumedWeightG, dims }) {
  if (givenFeeUSD !== null) {
    return {
      feeUSD: givenFeeUSD,
      label: '按给定值',
      estimated: false,
      reason: null,
      oz: null,
      weightG,
      size: classifyFbaSize({ weightG, dims }),
      blocking: false,
      mustVerify: false,
    };
  }
  if (channel.fulfillment === 'fbm') {
    return {
      feeUSD: 0,
      label: '自发货（无平台配送费）',
      estimated: false,
      reason: '买家运费与退货处理需自行承担',
      oz: null,
      weightG,
      size: classifyFbaSize({ weightG, dims }),
      blocking: false,
      mustVerify: false,
    };
  }
  if (channel.fulfillment === 'cross') {
    const grams = weightG !== null && weightG > 0 ? weightG : assumedWeightG;
    const feeUSD = channel.fulfillmentBaseUSD + (grams / 1000) * channel.fulfillmentPerKgUSD;
    return {
      feeUSD,
      label: '跨境直发物流（每件 $' + channel.fulfillmentBaseUSD.toFixed(2) + ' + $' + channel.fulfillmentPerKgUSD.toFixed(2) + '/kg）',
      estimated: true,
      reason: '跨境运费为估算值，按实际渠道报价替换',
      oz: null,
      weightG: grams,
      size: classifyFbaSize({ weightG, dims }),
      blocking: false,
      mustVerify: false,
    };
  }
  if (channel.fulfillment === 'fbt') {
    // TikTok FBT 仓配：按美区 2026 实测费率档（单件订单），不再代理 FBA 费率。
    const oz = weightG !== null && weightG > 0 ? weightG / 28.3495 : null;
    const tier = FBT_FEE_TIERS.find((item) => oz !== null && oz <= item.maxOz) ?? FBT_FEE_TIERS[FBT_FEE_TIERS.length - 1];
    return {
      feeUSD: tier ? tier.feeUSD : null,
      label: tier ? tier.label + '（TikTok FBT 美区 2026 费率档）' : '未取到',
      estimated: tier ? tier.estimated : true,
      reason: tier.estimated
        ? 'FBT >2lb 档费率表未列，按 1–2lb 档 $5.71 作下限估，实际费率更高，需以 TikTok 商家后台账单替换'
        : 'TikTok FBT 美区 2026 实测费率档（单件订单；多件订单 2 件起 $2.91/件、3 件 $2.36、4 件以上 $1.93）',
      oz,
      weightG,
      size: classifyFbaSize({ weightG, dims }),
      blocking: false,
      mustVerify: tier ? tier.estimated : true,
    };
  }
  return estimateFbaFeeDetailed({ weightG, dims });
}

/**
 * 单件全成本拆解（纯函数）。
 *
 * @param {object} params
 * @param {number} params.priceCNY 1688 采购价（阶梯价已选定，CNY/件）
 * @param {number|null} [params.weightG] 件重（克），用于头程与 FBA 档位
 * @param {number} [params.costFx=6.7] 成本汇率 CNY/USD（人民币成本折美元）
 * @param {number} [params.settleFx=6.6] 结算汇率 CNY/USD（美元收入折人民币结算）
 * @param {number} [params.fx=6.7] 兼容旧字段，等价于 costFx
 * @param {number} [params.firstMilePerKgCNY=18] 头程 ¥/kg（兜底；优先用 params.freight 的实时运价）
 * @param {object} [params.freight] 头程运价（host/sourcing/freight.js 的 resolveFreight 结果）
 * @param {object} [params.profile] 成本口径档（host/sourcing/cost-profile.js）：
 *   { referralRate, adRate, returnRate, otherUSD, freightMode }，优先级高于渠道默认值
 * @param {number} [params.referralRate=0.15] 平台佣金
 * @param {number|null} [params.fbaFeeUSD=null] 给定则用（实测值），否则按重量档估算
 * @param {number} [params.affiliateRate=0] 达人佣金（TikTok 联盟营销；渠道模型默认 10%，Amazon 为 0）
 * @param {object} [params.freightRules] 头程货代规则（host/sourcing/freight-rules.js）：{ profile, shipmentUnits }
 *   给了就按「计费重 = max(实际重量, 体积重÷6000)、每票最低 12kg」算头程并按发货件数摊到单件
 * @param {number|null} [params.oversizeFeeUSD=null] 超规纸箱附加费（每件摊销 USD；按箱规用 oversizeFeeCNY 算出后传入）
 * @param {number} [params.adRate=0.10] 广告
 * @param {number} [params.returnRate=0.05] 退货损耗
 * @param {number} [params.otherUSD=0] 仓储/其它（用户口径：暂不计）
 * @param {number} params.priceUSD 售价（Amazon 侧，USD）
 * @param {object} [params.sources] 每个参数的来源标注（'实测值' / '估算值'）
 * @param {string} [params.channel] 销售渠道 id：amazon-fba / amazon-fbm / tiktok-shop / tiktok-fbt（默认 amazon-fba）
 * @param {string} [params.channel] 销售渠道 id：amazon-fba / amazon-fbm / tiktok-shop / tiktok-fbt（默认 amazon-fba）
 * @param {string[]} [params.notes] 额外备注
 * @returns {object|null} 测算结果；售价或采购价不可用时返回 null
 */
export function landedCost(params = {}) {
  const source = params && typeof params === 'object' ? params : {};
  const channel = resolveChannel(source.channel);
  const purchaseCNY = num(source.priceCNY);
  const sellingUSD = num(source.priceUSD);
  if (purchaseCNY === null || purchaseCNY < 0 || sellingUSD === null || !(sellingUSD > 0)) return null;

  const def = DEFAULT_COST_PARAMS;
  // 双汇率：成本项用成本汇率折美元；收入/利润回款用结算汇率折人民币。
  const costFx = positiveOr(source.costFx, positiveOr(source.fx, def.costFx));
  const settleFx = positiveOr(source.settleFx, def.settleFx);
  // 头程：优先用传入的 freight（实时海运/空运运价），其次显式费率，最后渠道兜底。
  const freight = source.freight && typeof source.freight === 'object' ? source.freight : null;
  const givenFirstMileUSD = num(source.firstMileUSD);
  const hasGivenFirstMile = givenFirstMileUSD !== null && givenFirstMileUSD >= 0;
  // 实时路径缺报价时不可静默回落估算；但也不能整份测算返回 null——
  // 尺寸分段、单位口径、关税都不依赖头程，丢掉它们会让报告看不见「这是大件」这种致命信息。
  // 口径：头程未知 → firstMileUSD=null → 总成本/净利率一律 null，并写进 missingCosts。
  const freightMissing = Boolean(freight) && !hasGivenFirstMile && (!(num(freight.perKgCNY) > 0) || !(num(source.weightG) > 0));
  const firstMilePerKgCNY = freight
    ? (num(freight.perKgCNY) ?? 0)
    : nonNegativeOr(source.firstMilePerKgCNY, nonNegativeOr(channel.firstMilePerKgCNY, def.firstMilePerKgCNY));
  // 成本口径档优先于渠道默认值（用户口径：佣金 6% / 广告 10% / 退货 5% / 其它 0）。
  const profile = source.profile && typeof source.profile === 'object' ? source.profile : null;
  const referralRate = rateOr(source.referralRate, profile ? profile.referralRate : channel.referralRate);
  const adRate = rateOr(source.adRate, profile ? profile.adRate : channel.adRate);
  const returnRate = rateOr(source.returnRate, profile ? profile.returnRate : channel.returnRate);
  const otherUSD = nonNegativeOr(source.otherUSD, profile ? profile.otherUSD : channel.otherUSD);
  // 达人佣金：TK 联盟营销口径（Amazon 渠道为 0）；显式参数 > 口径档 > 渠道默认
  const affiliateRate = rateOr(source.affiliateRate, profile ? profile.affiliateRate : (channel.affiliateRate ?? 0));

  const weightGrams = num(source.weightG);
  const hasWeight = weightGrams !== null && weightGrams > 0;

  const givenFba = num(source.fbaFeeUSD);
  const useGivenFba = givenFba !== null && givenFba >= 0;

  const purchaseUSD = purchaseCNY / costFx;
  // 件重未知时，头程**不能按 0 计**——那会系统性高估净利率（实测：浴巾挂钩重量未取到，
  // 头程按 0 算会让净利率从 -84% 虚高到 +31%）。这里按保守假设 500g（中号标准件档）计，
  // 并在 notes 里标注「件重未取到，头程按 500g 保守假设」。
  const assumedWeightG = hasWeight ? weightGrams : (num(source.assumedWeightG) ?? 500);

  const dims = source.dims && typeof source.dims === 'object' ? source.dims : null;
  const hasDims = Boolean(dims && num(dims.lengthCm) > 0 && num(dims.widthCm) > 0 && num(dims.heightCm) > 0);
  const fba = resolveFulfillment(channel, {
    givenFeeUSD: useGivenFba ? givenFba : null,
    weightG: hasWeight ? weightGrams : null,
    assumedWeightG,
    dims,
  });
  // 尺寸分段越过标准件上限时，配送费保持 null：不用小件费率去凑一个虚假净利率。
  const fbaFeeUSD = fba.feeUSD === null || fba.feeUSD === undefined ? null : num(fba.feeUSD);
  const fbaKnown = fbaFeeUSD !== null;
  // 货代计费规则（雄达美森等）：给了规则就按「计费重 = max(实际重量, 体积重÷6000)、每票最低 12kg」
  // 算头程并按发货件数摊到单件——货代原话：做毛利成本测算要按最低 12kg 计算，不要按实际重量。
  const freightRulesInput = source.freightRules && typeof source.freightRules === 'object' ? source.freightRules : null;
  // 最低计费按「整票」算：一票 = shipmentUnits 件，计费重按整票总重 × 费率再摊到单件。
  // 传单件重量会让 >12kg 的整票被误判为「不足最低计费」，系统性低估头程、高估净利率。
  const rulesUnits = Math.max(1, Math.round(num(freightRulesInput?.shipmentUnits) ?? 1));
  const rulesCalc = freightRulesInput
    ? firstMileFeeCNY({
      profile: getFreightRules(freightRulesInput.profile),
      perKgCNY: firstMilePerKgCNY,
      actualWeightKg: (assumedWeightG / 1000) * rulesUnits,
      dims,
      shipmentUnits: rulesUnits,
    })
    : null;
  const firstMileUSD = hasGivenFirstMile
    ? givenFirstMileUSD
    : (freightMissing ? null : (rulesCalc ? rulesCalc.perUnitCNY / costFx : (assumedWeightG / 1000) * firstMilePerKgCNY / costFx));
  const referralUSD = sellingUSD * referralRate;
  const adUSD = sellingUSD * adRate;

  // 退货损失 = 退款 + 退货处理费 − 可回收残值。
  // 注意：FBA 出库配送费与被退件的采购成本已经按「每件发货」计入上面的行，
  // 这里只补「整单退款 + 处理费 − 残值」，避免重复扣一次货值。
  const returnFeePerUnitUSD = nonNegativeOr(source.returnFeePerUnitUSD, 0);
  const returnRecoveryRate = rateOr(source.returnRecoveryRate, 0);
  const returnFeeUSD = returnRate * returnFeePerUnitUSD;
  const returnRecoveryUSD = returnRate * returnRecoveryRate * sellingUSD;
  const returnUSD = sellingUSD * returnRate + returnFeeUSD - returnRecoveryUSD;

  // 关税：不能默认 0；未取到税率时按 0 计但标记 missing，并给出 7.5%/25% 敏感性。
  const duty = resolveDuty({
    htsCode: source.htsCode,
    baseDutyPct: source.baseDutyPct ?? source.dutyBasePct,
    section301Pct: source.section301Pct,
    otherDutyPct: source.otherDutyPct,
    dutyRatePct: source.dutyRatePct,
    dutyPerUnitUSD: source.dutyPerUnitUSD,
    declaredValueUSD: purchaseUSD,
  });
  const dutyUSD = duty.missing ? 0 : (duty.dutyUSD ?? 0);
  // FBA 附加费（入库配置费 + 月度仓储 + 旺季附加 + 长期仓储）按每件摊销传入；不传就是未计入，不假装为 0。
  const fbaExtraUSD = nonNegativeOr(source.fbaExtraUSD, 0);
  // 达人佣金（TK 联盟营销）：按售价百分比计；Amazon 渠道默认 0。
  const affiliateUSD = sellingUSD * affiliateRate;
  // 超规纸箱附加费（雄达美森：每触发一个条件 180 元，条件可叠加）：按箱规用
  // oversizeFeeCNY 算出整票费用后，按发货件数摊销成每件 USD 传入；不传就是未计入。
  const oversizeFeeUSD = num(source.oversizeFeeUSD);

  // 销售单位口径：1688「只/件」与 Amazon「套/对/副」必须显式对齐，否则利润表会差整倍数。
  const saleUnit = typeof source.saleUnit === 'string' ? source.saleUnit.trim() : '';
  const purchaseUnit = typeof source.purchaseUnit === 'string' ? source.purchaseUnit.trim() : '';
  const packUnits = num(source.packUnits);
  const unitAmbiguous = Boolean(saleUnit && purchaseUnit && saleUnit !== purchaseUnit && !(packUnits > 0));

  // 头程未知时不能给出总数：宁可 null，也不把 0 当成运费。
  const costReady = fbaKnown && firstMileUSD !== null;
  const totalCostUSD = costReady
    ? purchaseUSD + firstMileUSD + referralUSD + fbaFeeUSD + fbaExtraUSD + adUSD + returnUSD + otherUSD + dutyUSD + affiliateUSD + (oversizeFeeUSD ?? 0)
    : null;
  const netProfitUSD = totalCostUSD === null ? null : sellingUSD - totalCostUSD;
  const grossProfitUSD = costReady ? sellingUSD - purchaseUSD - firstMileUSD - fbaFeeUSD - fbaExtraUSD - dutyUSD : null;
  const grossMargin = grossProfitUSD === null ? null : grossProfitUSD / sellingUSD;
  const netMargin = netProfitUSD === null ? null : netProfitUSD / sellingUSD;
  const logisticsUSD = costReady ? firstMileUSD + fbaFeeUSD + fbaExtraUSD : null;
  const logisticsRatio = logisticsUSD === null ? null : logisticsUSD / sellingUSD;
  const purchaseRatio = purchaseUSD / sellingUSD;

  // 关税敏感性：同一结构下把税率换成 0% / 7.5% / 25%（或用户给定税率），看净利率是否被打穿。
  const dutyScenarioRates = [...DUTY_SCENARIO_RATES];
  if (duty.rate !== null && !dutyScenarioRates.includes(duty.rate)) dutyScenarioRates.push(duty.rate);
  const dutySensitivity = costReady && !unitAmbiguous
    ? dutyScenarioRates.sort((a, b) => a - b).map((rate) => {
      const cost = purchaseUSD + firstMileUSD + referralUSD + fbaFeeUSD + adUSD + returnUSD + otherUSD + affiliateUSD + purchaseUSD * rate;
      const profit = sellingUSD - cost;
      return { rate: round(rate, 4), dutyUSD: round(purchaseUSD * rate, 4), netMargin: round(profit / sellingUSD, 4) };
    })
    : [];

  // 退货率敏感性：用户口径 5% 与类目实测（如 10.1%）必须能同屏对比。
  const returnRates = [...new Set([returnRate, 0.08, 0.101, 0.15].map((value) => round(value, 4)))].sort((a, b) => a - b);
  const returnSensitivity = costReady && !unitAmbiguous
    ? returnRates.map((rate) => {
      const ret = sellingUSD * rate + rate * returnFeePerUnitUSD - rate * returnRecoveryRate * sellingUSD;
      const cost = purchaseUSD + firstMileUSD + referralUSD + fbaFeeUSD + adUSD + ret + otherUSD + dutyUSD + affiliateUSD + (oversizeFeeUSD ?? 0);
      return { rate, returnUSD: round(ret, 4), netMargin: round((sellingUSD - cost) / sellingUSD, 4) };
    })
    : [];

  const src = (source.sources && typeof source.sources === 'object') ? source.sources : {};
  const notes = [];
  const push = (text) => {
    if (typeof text === 'string' && text !== '' && !notes.includes(text)) notes.push(text);
  };

  push(`采购价 ¥${purchaseCNY.toFixed(2)}（${src.purchase ?? '实测值'}，1688 阶梯价已选定）`);
  push(hasWeight
    ? `件重 ${round(weightGrams, 1)} g（${src.weight ?? '实测值'}，1688 详情页商品件重尺）`
    : `件重未取到：头程按 ${round(assumedWeightG, 0)}g 保守假设计（${src.weight ?? '未取到'}），FBA 按小号标准件最低档估算；本行净利率置信度低`);
  push(`成本汇率 ${costFx} CNY/USD（人民币成本折美元）｜结算汇率 ${settleFx} CNY/USD（美元收入折人民币）`);
  push(`渠道：${channel.label}`);
  if (firstMileUSD === null) push('头程：未取到可用报价（缺 CNY/kg 或件重）——总成本与净利率记 null，不按 0 或内置估算补齐；补线路报价或逐件实测头程后再判');
  else if (hasGivenFirstMile) push('头程 ' + usd(firstMileUSD) + '（手动指定每件运费）');
  else if (firstMilePerKgCNY > 0) push(`头程 ¥${firstMilePerKgCNY}/kg（${freight ? freight.label + '｜时效 ' + freight.transitDays + '｜来源 ' + freight.source + (freight.fetchedAt ? '（' + freight.fetchedAt + '）' : '') : (src.firstMile ?? '估算值')}；附加费以实际报价为准）`);
  else push('头程：跨境直发渠道，运费并入履约成本，不单算');
  if (rulesCalc) {
    const ruleProfile = getFreightRules(freightRulesInput.profile);
    push(`头程计费规则：${ruleProfile.label}｜计费重 ${rulesCalc.billableKg}kg ÷ ${rulesCalc.shipmentUnits} 件 × ¥${firstMilePerKgCNY}/kg = ¥${rulesCalc.perUnitCNY.toFixed(3)}/件` + (rulesCalc.minChargeApplied ? `（货物计费重不足最低计费 ${ruleProfile.minChargeKgPerShipment}kg/票，按最低收——货代规则：测算按最低 12kg 计，不要按实际重量）` : '') + '｜' + ruleProfile.chargeableRule + '｜DDP 包税');
  }
  if (oversizeFeeUSD !== null && oversizeFeeUSD > 0) push(`超规纸箱附加费摊销 ${usd(oversizeFeeUSD)}/件（雄达美森：每触发一个条件 180 元/票，条件可叠加；按箱规用 oversizeFeeCNY 算出整票费用后摊销）`);
  push(`平台佣金 ${pct(referralRate)}（${src.referral ?? '估算值'}，渠道默认值）`);
  const fulfillmentLabel = channel.fulfillment === 'fba' ? 'FBA 配送费' : '履约成本';
  push(`${fulfillmentLabel} ${usd(fba.feeUSD)}（${src.fba ?? (useGivenFba ? '实测值' : '估算值')}，${fba.label}${fba.reason ? '；' + fba.reason : ''}）`);
  if (fba.size) {
    push(hasDims
      ? `尺寸分段：${fba.size.label}（最长边 ${fba.size.longestIn}in，次长边 ${fba.size.medianIn}in，最短边 ${fba.size.shortestIn}in，件重 ${hasWeight ? round(weightGrams, 0) + 'g' : '未取到'}）；分段按参考规则判定，费率以费用预览器为准`
      : '尺寸分段：未取到包装长宽高（cm），无法判定是否为大号标准件/大件；长条件（滑轨、杆、支架）必须实测包装尺寸再定费率');
  }
  push(`FBA 附加费 ${usd(fbaExtraUSD)}（${src.fbaExtra ?? (fbaExtraUSD > 0 ? '实测值' : '未计入：入库配置费/月度仓储/旺季附加费未提供')}）`);
  push(`广告 ${pct(adRate)}（${src.ad ?? '估算值'}，经验默认值：新卖家按 12%–15% 更稳）`);
  if (affiliateRate > 0) push(`达人佣金 ${pct(affiliateRate)}（${src.affiliate ?? '渠道默认值'}，TK 联盟营销口径；Amazon 渠道为 0）`);
  push(duty.missing
    ? '关税：未取到 HTS 税率，主表按 0 计——净利率是「未计关税」口径，不能当最终利润；见关税敏感性'
    : `关税：${duty.htsCode || '未填 HTS'}，合计税率 ${pct(duty.rate ?? 0)}（${duty.source}），每件 ${usd(dutyUSD)}`);
  push(`退货：按 ${pct(returnRate)} 退款损失（${src.return ?? '估算值'}）${returnFeePerUnitUSD > 0 ? ' + 每退件 $' + returnFeePerUnitUSD.toFixed(2) + ' 处理费' : ''}${returnRecoveryRate > 0 ? ' − 残值回收 ' + pct(returnRecoveryRate) : '；未计残值，按不可二次销售保守处理'}；出库配送费与货值已按每件发货计入，本行不重复扣`);
  if (unitAmbiguous) {
    push(`销售单位口径冲突：销售单位「${saleUnit}」与采购单位「${purchaseUnit}」不同，但未填「包装对齐」件数——采购成本可能差整倍数，禁止据此下单`);
  } else if (saleUnit || purchaseUnit) {
    push(`销售单位口径：1 ${saleUnit || '可售单位'} = ${packUnits > 0 ? packUnits + ' ' + (purchaseUnit || '件') : (purchaseUnit || '采购单位')}（已对齐）`);
  }
  push(`仓储/其它 ${usd(otherUSD)}（${src.other ?? (otherUSD > 0 ? '估算值' : '用户口径：暂不计其它费用')}）`);
  push('口径：净利率 = （售价 − 采购 − 头程 − 履约 − 佣金 − 达人 − 广告 − 退货 − 其它 − 关税 − 超规）÷ 售价（扣完全部科目）');
  if (Array.isArray(source.notes)) {
    for (const note of source.notes) push(note);
  }

  const nullSafe = (value, digits = 4) => (value === null || value === undefined || !Number.isFinite(value) ? null : round(value, digits));
  const missingCosts = [...(fbaKnown ? [] : ['fba']), ...(firstMileUSD === null ? ['firstMile'] : []), ...(duty.missing ? ['duty'] : []), ...(unitAmbiguous ? ['unitBasis'] : [])];

  return {
    priceUSD: round(sellingUSD, 2),
    priceCNY: round(purchaseCNY, 2),
    purchaseUSD: round(purchaseUSD, 4),
    firstMileUSD: nullSafe(firstMileUSD),
    referralUSD: round(referralUSD, 4),
    fbaFeeUSD: nullSafe(fbaFeeUSD),
    adUSD: round(adUSD, 4),
    affiliateUSD: round(affiliateUSD, 4),
    returnUSD: round(returnUSD, 4),
    otherUSD: round(otherUSD, 4),
    dutyUSD: round(dutyUSD, 4),
    fbaExtraUSD: round(fbaExtraUSD, 4),
    totalCostUSD: nullSafe(totalCostUSD),
    grossProfitUSD: nullSafe(grossProfitUSD),
    netProfitUSD: nullSafe(netProfitUSD),
    grossMargin: nullSafe(grossMargin),
    netMargin: nullSafe(netMargin),
    logisticsUSD: nullSafe(logisticsUSD),
    logisticsRatio: nullSafe(logisticsRatio),
    purchaseRatio: round(purchaseRatio, 4),
    // 双汇率口径：利润额按结算汇率折人民币（结算汇率与成本汇率不同时，
    // 成本项已在 costFx 下折美元，净利率会与单汇率口径有系统性差异）。
    costFx: round(costFx, 4),
    settleFx: round(settleFx, 4),
    profile: profile ? { referralRate, adRate, returnRate, otherUSD, freightMode: profile.freightMode || null } : null,
    freight: freight ? { mode: freight.mode, label: freight.label, perKgCNY: freight.perKgCNY, transitDays: freight.transitDays, source: freight.source, fetchedAt: freight.fetchedAt || null } : null,
    // 人民币口径利润（结算口径）
    priceCNY_settle: round(sellingUSD * settleFx, 2),
    totalCostCNY: totalCostUSD === null ? null : round(totalCostUSD * settleFx, 2),
    netProfitCNY: netProfitUSD === null ? null : round(netProfitUSD * settleFx, 2),
    grossProfitCNY: grossProfitUSD === null ? null : round(grossProfitUSD * settleFx, 2),
    purchaseCNY_actual: round(purchaseCNY, 2),
    costCNY_actual: round(purchaseCNY + (assumedWeightG / 1000) * firstMilePerKgCNY, 2),
    fbaEstimated: fba.estimated,
    fbaMustVerify: Boolean(fba.mustVerify),
    fbaTier: fba.tier,
    fbaLabel: fba.label,
    fbaSizeTier: fba.size ? fba.size.key : 'unknown',
    fbaSizeLabel: fba.size ? fba.size.label : '尺寸未取到',
    fbaSizeBlocking: Boolean(fba.blocking),
    incomplete: missingCosts.length > 0,
    missingCosts,
    blocking: Boolean(fba.blocking),
    duty: {
      htsCode: duty.htsCode,
      rate: duty.rate,
      missing: duty.missing,
      source: duty.source,
      components: duty.components,
    },
    dutySensitivity,
    returnSensitivity,
    returnModel: {
      feePerUnitUSD: round(returnFeePerUnitUSD, 4),
      recoveryRate: round(returnRecoveryRate, 4),
      feeUSD: round(returnFeeUSD, 4),
      recoveryUSD: round(returnRecoveryUSD, 4),
    },
    unitBasis: {
      saleUnit: saleUnit || null,
      purchaseUnit: purchaseUnit || null,
      packUnits: packUnits && packUnits > 0 ? packUnits : null,
      ambiguous: unitAmbiguous,
    },
    weightG: hasWeight ? round(weightGrams, 1) : null,
    assumedWeightG: hasWeight ? null : round(assumedWeightG, 0),
    weightMissing: !hasWeight,
    params: {
      costFx,
      settleFx,
      firstMilePerKgCNY,
      referralRate,
      adRate,
      affiliateRate,
      returnRate,
      otherUSD,
      dutyUSD,
      oversizeFeeUSD,
    },
    sources: {
      purchase: src.purchase ?? '实测值',
      weight: src.weight ?? '实测值',
      fx: src.fx ?? '估算值',
      firstMile: src.firstMile ?? '估算值',
      referral: src.referral ?? '估算值',
      fba: src.fba ?? (useGivenFba ? '实测值' : '估算值'),
      ad: src.ad ?? '估算值',
      affiliate: src.affiliate ?? (affiliateRate > 0 ? '渠道默认值' : '不适用'),
      return: src.return ?? '估算值',
      other: src.other ?? '估算值',
      fbaExtra: src.fbaExtra ?? (fbaExtraUSD > 0 ? '实测值' : '未计入'),
      duty: duty.missing ? '未取到' : duty.source,
    },
    channel: channel.id,
    channelLabel: channel.label,
    notes,
  };
}

/** 取正数；非法回退默认值。 */
function positiveOr(value, fallback) {
  const parsed = num(value);
  return parsed !== null && parsed > 0 ? parsed : fallback;
}

/** 取 0~1 的比例；非法回退默认值。 */
function rateOr(value, fallback) {
  const parsed = num(value);
  if (parsed === null || parsed < 0) return fallback;
  if (parsed > 1) return parsed <= 100 ? parsed / 100 : fallback;
  return parsed;
}

/** 取非负数；非法回退默认值。 */
function nonNegativeOr(value, fallback) {
  const parsed = num(value);
  return parsed !== null && parsed >= 0 ? parsed : fallback;
}

/**
 * 利润判定（红线四查）。口径与《亚马逊选品实操指南》一致：
 *   ① 净利率：> 25% 才考虑；体量小（100–200 单）需 > 30%；15%–20% 可跑体量
 *   ② 物流（头程 + FBA）占售价：目标 10%–15%，> 20% 提示放弃
 *   ③ 采购价占售价：≤ 25%
 *   ④ $15–20 售价段硬约束：采购价 ≤ ¥30 且 FBA < $4.5
 *
 * @param {object} input
 * @returns {object} { verdict, status, checks[], reasons[], thresholds }
 */
export function judgeProfit(input = {}) {
  const src = input && typeof input === 'object' ? input : {};
  const margin = asSignedRatio(src.netMargin);
  const logistics = asRatio(src.logisticsRatio);
  const purchase = asRatio(src.purchaseRatio);
  const priceUSD = num(src.priceUSD);
  const purchaseCNY = num(src.purchaseCNY);
  const fbaFeeUSD = num(src.fbaFeeUSD);
  const smallVolume = src.smallVolume === true || (num(src.volumeUnits) !== null && num(src.volumeUnits) <= 200);

  const checks = [];
  const reasons = [];

  // ① 净利率判定
  if (margin === null) {
    checks.push({
      key: 'net_margin',
      name: '净利率判定',
      rule: '净利率 > 25%（体量小需 > 30%）',
      value: '未取到',
      status: '数据缺失',
      note: '缺净利率，无法判定红线',
    });
  } else {
    let status;
    let note;
    if (margin > SMALL_VOLUME_NET_MARGIN_REDLINE) {
      status = '通过';
      note = '同时满足主红线 25% 与体量红线 30%';
    } else if (margin > NET_MARGIN_REDLINE) {
      status = smallVolume ? '未达小体量红线' : '通过';
      note = smallVolume ? '过主红线 25%，未达体量小所需的 30%' : '过主红线 25%';
    } else if (margin >= VOLUME_ACCEPTABLE_NET_MARGIN) {
      status = '可以做体量';
      note = '15%–25% 区间：利润低但可跑体量（KB：15%–20% 利润率也可接受）';
    } else {
      status = '未达标';
      note = '低于 25% 主红线';
    }
    checks.push({
      key: 'net_margin',
      name: '净利率判定',
      rule: smallVolume
        ? '净利率 > 25%（体量小需 > 30%）'
        : '净利率 > 25%（体量小需 > 30%）',
      value: pct(margin),
      status,
      note,
      threshold: smallVolume ? SMALL_VOLUME_NET_MARGIN_REDLINE : NET_MARGIN_REDLINE,
    });
  }

  // ② 物流占售价比
  if (logistics === null) {
    checks.push({
      key: 'logistics',
      name: '物流占售价比',
      rule: '目标 10%–15%，> 20% 提示放弃',
      value: '未取到',
      status: '数据缺失',
      note: '缺头程或 FBA 费，无法判定',
    });
  } else if (logistics > LOGISTICS_RATIO_ABORT) {
    checks.push({
      key: 'logistics',
      name: '物流占售价比',
      rule: '目标 10%–15%，> 20% 提示放弃',
      value: pct(logistics),
      status: '提示放弃',
      note: '物流（头程 + FBA）占售价超过 20%，建议放弃',
      threshold: LOGISTICS_RATIO_ABORT,
    });
  } else if (logistics > LOGISTICS_RATIO_MAX) {
    checks.push({
      key: 'logistics',
      name: '物流占售价比',
      rule: '目标 10%–15%，> 20% 提示放弃',
      value: pct(logistics),
      status: '偏离理想带',
      note: '超出 10%–15% 理想带但未超 20%',
    });
  } else if (logistics < LOGISTICS_RATIO_MIN) {
    checks.push({
      key: 'logistics',
      name: '物流占售价比',
      rule: '目标 10%–15%，> 20% 提示放弃',
      value: pct(logistics),
      status: '通过',
      note: '低于 10% 理想带下限（多为件重很轻或售价偏高）',
    });
  } else {
    checks.push({
      key: 'logistics',
      name: '物流占售价比',
      rule: '目标 10%–15%，> 20% 提示放弃',
      value: pct(logistics),
      status: '通过',
      note: '落在 10%–15% 理想带',
    });
  }

  // ③ 采购价占售价比
  if (purchase === null) {
    checks.push({
      key: 'purchase',
      name: '采购价占售价比',
      rule: '≤ 25%',
      value: '未取到',
      status: '数据缺失',
      note: '缺采购价，无法判定',
    });
  } else if (purchase <= PURCHASE_RATIO_MAX) {
    checks.push({
      key: 'purchase',
      name: '采购价占售价比',
      rule: '≤ 25%',
      value: pct(purchase),
      status: '通过',
      note: '采购成本占比可控',
    });
  } else {
    checks.push({
      key: 'purchase',
      name: '采购价占售价比',
      rule: '≤ 25%',
      value: pct(purchase),
      status: '未达标',
      note: '采购成本占售价超过 25%',
      threshold: PURCHASE_RATIO_MAX,
    });
  }

  // ④ $15–20 售价段硬约束
  const inBand = priceUSD !== null && priceUSD >= LOW_PRICE_BAND.minUSD && priceUSD <= LOW_PRICE_BAND.maxUSD;
  if (!inBand) {
    checks.push({
      key: 'low_price_band',
      name: '$15–20 售价硬约束',
      rule: `采购价 ≤ ¥${LOW_PRICE_BAND.maxPurchaseCNY} 且 FBA < $${LOW_PRICE_BAND.maxFbaFeeUSD}`,
      value: priceUSD === null ? '未取到' : usd(priceUSD),
      status: '不适用',
      note: priceUSD === null ? '缺售价，无法判定适用性' : '售价不在 $15–20 区间，该约束不适用',
    });
  } else {
    const purchaseOk = purchaseCNY === null ? null : purchaseCNY <= LOW_PRICE_BAND.maxPurchaseCNY;
    const fbaOk = fbaFeeUSD === null ? null : fbaFeeUSD < LOW_PRICE_BAND.maxFbaFeeUSD;
    if (purchaseOk === null || fbaOk === null) {
      checks.push({
        key: 'low_price_band',
        name: '$15–20 售价硬约束',
        rule: `采购价 ≤ ¥${LOW_PRICE_BAND.maxPurchaseCNY} 且 FBA < $${LOW_PRICE_BAND.maxFbaFeeUSD}`,
        value: usd(priceUSD),
        status: '数据缺失',
        note: '缺采购价或 FBA 费，无法完整判定',
      });
    } else if (purchaseOk && fbaOk) {
      checks.push({
        key: 'low_price_band',
        name: '$15–20 售价硬约束',
        rule: `采购价 ≤ ¥${LOW_PRICE_BAND.maxPurchaseCNY} 且 FBA < $${LOW_PRICE_BAND.maxFbaFeeUSD}`,
        value: usd(priceUSD),
        status: '通过',
        note: `采购价 ¥${purchaseCNY.toFixed(2)}、FBA ${usd(fbaFeeUSD)} 均在约束内`,
      });
    } else {
      checks.push({
        key: 'low_price_band',
        name: '$15–20 售价硬约束',
        rule: `采购价 ≤ ¥${LOW_PRICE_BAND.maxPurchaseCNY} 且 FBA < $${LOW_PRICE_BAND.maxFbaFeeUSD}`,
        value: usd(priceUSD),
        status: '未达标',
        note: [
          purchaseOk === false ? `采购价 ¥${purchaseCNY.toFixed(2)} 超 ¥${LOW_PRICE_BAND.maxPurchaseCNY}` : null,
          fbaOk === false ? `FBA ${usd(fbaFeeUSD)} 不低于 $${LOW_PRICE_BAND.maxFbaFeeUSD}` : null,
        ].filter(Boolean).join('；'),
      });
    }
  }

  for (const check of checks) {
    if (check.status === '提示放弃') reasons.push(check.name + '：' + check.note);
    else if (check.status === '未达标' || check.status === '未达小体量红线') reasons.push(check.name + '：' + check.note);
  }

  const marginCheck = checks[0];
  let verdict = '通过';
  let status = 'pass';
  if (checks.some((check) => check.status === '提示放弃')) {
    verdict = '提示放弃';
    status = 'fail';
  } else if (marginCheck.status === '未达标') {
    verdict = '未达标';
    status = 'fail';
  } else if (marginCheck.status === '未达小体量红线') {
    verdict = '未达小体量红线';
    status = 'warn';
  } else if (marginCheck.status === '可以做体量') {
    verdict = '可以做体量';
    status = 'warn';
  } else if (marginCheck.status === '数据缺失') {
    verdict = '数据缺失';
    status = 'unknown';
  } else if (checks.some((check) => check.status === '未达标')) {
    verdict = '有条件通过';
    status = 'warn';
  }

  return {
    verdict,
    status,
    checks,
    reasons,
    thresholds: {
      netMargin: NET_MARGIN_REDLINE,
      smallVolumeNetMargin: SMALL_VOLUME_NET_MARGIN_REDLINE,
      volumeAcceptableNetMargin: VOLUME_ACCEPTABLE_NET_MARGIN,
      logisticsRatioMin: LOGISTICS_RATIO_MIN,
      logisticsRatioMax: LOGISTICS_RATIO_MAX,
      logisticsRatioAbort: LOGISTICS_RATIO_ABORT,
      purchaseRatioMax: PURCHASE_RATIO_MAX,
      lowPriceBand: LOW_PRICE_BAND,
    },
    smallVolume,
  };
}


/**
 * 按目标净利率倒推「采购价上限」（元/件）。
 *
 * 公式（照抄 research/supply/supply_成本与变体.md §2.2 反推式）：
 *   采购$ + 头程$ + FBA$ = 售价 × (1 − 佣金 − 广告 − 退货 − 目标净利率) − 其它$
 * 用法：1688 真实采购价还没拿到时，先看「这个细分最多能花多少钱采购」。
 *
 * @param {object} input
 * @returns {{maxPurchaseUSD:number, maxPurchaseCNY:number, firstMileUSD:number, fbaFeeUSD:number, targetNetMargin:number}|null} 售价撑不起目标净利率时返回 null
 */
export function maxPurchaseCNYForNetMargin(input = {}) {
  const src = input && typeof input === 'object' ? input : {};
  const price = num(src.priceUSD);
  if (price === null || !(price > 0)) return null;
  const def = DEFAULT_COST_PARAMS;
  // 采购价上限按**成本汇率**折算（采购是人民币成本，与结算汇率无关）
  const fx = positiveOr(src.costFx, positiveOr(src.fx, def.costFx));
  const firstMilePerKgCNY = positiveOr(src.firstMilePerKgCNY, def.firstMilePerKgCNY);
  const referralRate = rateOr(src.referralRate, def.referralRate);
  const adRate = rateOr(src.adRate, def.adRate);
  const returnRate = rateOr(src.returnRate, def.returnRate);
  const otherUSD = nonNegativeOr(src.otherUSD, def.otherUSD);
  const target = asRatio(src.targetNetMargin ?? NET_MARGIN_REDLINE);
  if (target === null) return null;
  const givenFee = num(src.fbaFeeUSD);
  const fbaFeeUSD = givenFee !== null && givenFee >= 0 ? givenFee : estimateFbaFee(src.weightG).feeUSD;
  const grams = num(src.weightG);
  const firstMileUSD = grams !== null && grams > 0 ? (grams / 1000) * firstMilePerKgCNY / fx : 0;
  const headroom = price * (1 - referralRate - adRate - returnRate - target) - firstMileUSD - fbaFeeUSD - otherUSD;
  if (!(headroom > 0)) return null;
  return {
    maxPurchaseUSD: round(headroom, 4),
    maxPurchaseCNY: round(headroom * fx, 2),
    firstMileUSD: round(firstMileUSD, 4),
    fbaFeeUSD: round(fbaFeeUSD, 4),
    targetNetMargin: target,
  };
}
/**
 * 子市场净利率汇总（加权）：优先按月总销量加权，其次按售价加权，最后取算术平均。
 * 用于把「多个细分市场的净利率」折成类目层面的代表净利率。
 *
 * @param {Array<object>} rows 每条至少含 netMargin（0~1）；可选 units / priceUSD / name
 * @param {{totalUnits?:number|null}} [options] totalUnits 用于算覆盖度
 * @returns {{netMargin:number|null, basis:string, count:number, missingCount:number, min:number|null, max:number|null, coveredUnits:number, totalUnits:number|null, coverageRatio:number|null, notes:string[]}}
 */
export function aggregateNetMargin(rows, options = {}) {
  const list = Array.isArray(rows) ? rows.filter((row) => row && typeof row === 'object') : [];
  const valid = [];
  let missingCount = 0;
  for (const row of list) {
    const margin = asSignedRatio(row.netMargin);
    if (margin === null) {
      missingCount += 1;
      continue;
    }
    valid.push({
      margin,
      units: num(row.units),
      priceUSD: num(row.priceUSD),
      name: String(row.name ?? ''),
    });
  }
  const notes = [];
  if (valid.length === 0) {
    return {
      netMargin: null,
      basis: '无有效净利率',
      count: 0,
      missingCount,
      min: null,
      max: null,
      coveredUnits: 0,
      totalUnits: num(options.totalUnits),
      coverageRatio: null,
      notes: ['没有任何子市场算出净利率，无法加权'],
    };
  }

  const margins = valid.map((row) => row.margin);
  const min = Math.min(...margins);
  const max = Math.max(...margins);
  let basis = '子市场净利率算术平均';
  let weighted = 0;
  let weightSum = 0;
  if (valid.every((row) => row.units !== null && row.units > 0)) {
    basis = '按子市场月总销量加权';
    for (const row of valid) {
      weighted += row.margin * row.units;
      weightSum += row.units;
    }
  } else if (valid.every((row) => row.priceUSD !== null && row.priceUSD > 0)) {
    basis = '按子市场售价加权';
    for (const row of valid) {
      weighted += row.margin * row.priceUSD;
      weightSum += row.priceUSD;
    }
  } else {
    for (const row of valid) {
      weighted += row.margin;
      weightSum += 1;
    }
  }
  const netMargin = weightSum > 0 ? weighted / weightSum : null;

  const coveredUnits = valid.reduce((sum, row) => sum + (row.units !== null && row.units > 0 ? row.units : 0), 0);
  const totalUnits = num(options.totalUnits);
  const coverageRatio = totalUnits !== null && totalUnits > 0 && coveredUnits > 0 ? coveredUnits / totalUnits : null;

  notes.push(`加权方式：${basis}（参与加权 ${valid.length} 个子市场）`);
  if (missingCount > 0) notes.push(`另有 ${missingCount} 个子市场未算出净利率，未参与加权`);
  notes.push(`净利率区间 ${pct(min)} – ${pct(max)}`);
  if (coverageRatio !== null) {
    notes.push(`覆盖 ${coveredUnits.toLocaleString('en-US')} 件，占子市场总销量 ${pct(coverageRatio)}`);
  }

  return {
    netMargin: netMargin === null ? null : round(netMargin, 4),
    basis,
    count: valid.length,
    missingCount,
    min: round(min, 4),
    max: round(max, 4),
    coveredUnits,
    totalUnits,
    coverageRatio: coverageRatio === null ? null : round(coverageRatio, 4),
    notes,
  };
}

/**
 * 从 1688 阶梯价里取「起批量对应价」（最小 qty 档 = MOQ 档）。
 * 不取搜索页卡片价：卡片价只是入口 SKU 最低价，不是实际拿货价。
 */
export function pickTierPrice(priceTiers) {
  const tiers = (Array.isArray(priceTiers) ? priceTiers : [])
    .map((tier) => ({ qty: num(tier?.qty), priceCNY: num(tier?.priceCNY) }))
    .filter((tier) => tier.priceCNY !== null && tier.priceCNY >= 0);
  if (tiers.length === 0) return null;
  const sorted = [...tiers].sort((a, b) => (a.qty ?? 0) - (b.qty ?? 0));
  const first = sorted[0];
  return {
    qty: first.qty,
    priceCNY: first.priceCNY,
    tiers: sorted,
  };
}
