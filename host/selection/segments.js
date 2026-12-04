/**
 * dsh-amazon-research · host/selection/segments.js
 *
 * 分位段分析：回答「卖家/品牌集中度高的类目里，第 50–100 名还有没有利润可做」。
 *
 * 为什么需要（老卖家的真实打法）：
 *   Top3 集中度 88% 看着吓人，但那说明**头部很贵**（评论多、评论壁垒高、利润被压）。
 *   真正的机会常在**中长尾**：销量第 20–100 名的链接评论少、售价接近头部、利润反而更高。
 *   所以不能只看类目集中度就否掉整个类目 —— 要按销量分段看每一段的价格/评论/利润。
 *
 * 分段口径：按样本内销量排名切
 *   S1  头部   1–10
 *   S2  腰部   11–30
 *   S3  中长尾 31–50
 *   S4  长尾   51–100
 */
import { landedCost } from '../sourcing/cost-model.js';

export const SEGMENTS = Object.freeze([
  { id: 'S1', label: '头部（1–10）', from: 1, to: 10 },
  { id: 'S2', label: '腰部（11–30）', from: 11, to: 30 },
  { id: 'S3', label: '中长尾（31–50）', from: 31, to: 50 },
  { id: 'S4', label: '长尾（51–100）', from: 51, to: 100 },
]);

function num(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string') return null;
  const cleaned = value.trim().replace(/[,$¥\s]/g, '').replace(/%$/, '');
  if (!cleaned || /^(na|n\/a|none|-|—|未取到|tbd)$/i.test(cleaned)) return null;
  const parsed = Number(cleaned);
  return Number.isFinite(parsed) ? parsed : null;
}

/** 百分比归一：50 / 0.5 → 0.5；>1.5 视为百分数。 */
function pct(value) {
  const n = num(value);
  if (n === null) return null;
  return n > 1.5 ? n / 100 : n;
}

function avg(list, pick) {
  const values = list.map(pick).filter((v) => typeof v === 'number' && Number.isFinite(v));
  return values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
}

function median(list, pick) {
  const values = list.map(pick).filter((v) => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);
  if (!values.length) return null;
  const mid = Math.floor(values.length / 2);
  return values.length % 2 ? values[mid] : (values[mid - 1] + values[mid]) / 2;
}

/**
 * 按销量排名切片并逐段算：价格带、评论数、变体数、净利率、能不能做。
 * @param {{rows:Array<object>, channel?:string, fx?:number, profile?:object}} input
 *   rows 必须是采集表行（已含 售价USD / 评论数 / 采购价CNY / 重量g 等）
 */
export function analyzeSegments({ rows = [], channel = 'amazon-fba', fx = 6.7, costFx = null, settleFx = 6.6, profile = null, freight = null, costProfile = null } = {}) {
  const scored = rows.map((row, index) => {
    const price = num(row['售价USD'] ?? row.priceUSD);
    // 销量：优先我们自己的实测月销，其次用卖家精灵扩展抓到的销量
    const units = num(row['月销'] ?? row.monthlySales) ?? num(row['卖家精灵销量'] ?? row.spriteUnits);
    // BSR：优先实测 BSR，其次卖家精灵精确 BSR（比类目大类排名更准）
    const bsr = num(row['BSR'] ?? row.bsr) ?? num(row['卖家精灵BSR'] ?? row.spriteBsr);
    const reviews = num(row['评论数'] ?? row.reviews);
    // 参考毛利率：卖家精灵口径（平台自算毛利率，非本插件全成本净利率）
    const refGross = pct(row['卖家精灵毛利率'] ?? row['毛利率'] ?? row.spriteGrossMargin);
    return { row, index, price, units, bsr, reviews, refGross, asin: row.ASIN || row.asin || '' };
  });
  scored.sort((a, b) => {
    if (a.bsr !== null && b.bsr !== null) return a.bsr - b.bsr;
    if (a.bsr !== null) return -1;
    if (b.bsr !== null) return 1;
    if (a.reviews !== null && b.reviews !== null) return b.reviews - a.reviews;
    if (a.units !== null && b.units !== null) return b.units - a.units;
    return a.index - b.index;
  });
  const priced = scored.map((item, seq) => ({ ...item, seq }));
  const withBsr = priced.filter((item) => item.bsr !== null).length;
  const withReviews = priced.filter((item) => item.reviews !== null).length;

  const segments = [];
  for (const seg of SEGMENTS) {
    const slice = priced.filter((item) => {
      const rank = item.seq + 1;
      return rank >= seg.from && rank <= seg.to;
    });
    if (slice.length === 0) {
      segments.push({ ...seg, count: 0, note: '样本不足（需要更多候选）' });
      continue;
    }
    const margins = [];
    const pricedCount = { count: 0 };
    for (const item of slice) {
      const row = item.row;
      const price = num(row['售价USD'] ?? row.priceUSD);
      const purchase = num(row['采购价CNY'] ?? row.purchaseCNY);
      const unitPrice = num(row['单件采购价CNY'] ?? row.unitPriceCNY);
      const packUnits = num(row['每个可售单位件数'] ?? row.packUnits);
      let costCNY = purchase;
      if (costCNY === null && unitPrice !== null && packUnits) costCNY = unitPrice * packUnits;
      if (costCNY === null || !price) continue;
      const calc = landedCost({
        channel,
        priceCNY: costCNY,
        weightG: num(row['重量g'] ?? row.weightG),
        dims: {
          lengthCm: num(row['长cm'] ?? row.lengthCm),
          widthCm: num(row['宽cm'] ?? row.widthCm),
          heightCm: num(row['高cm'] ?? row.heightCm),
        },
        htsCode: row['HTS编码'] ?? row.htsCode,
        baseDutyPct: num(row['基础关税%'] ?? row['基础关税'] ?? row.baseDutyPct),
        section301Pct: num(row['301关税%'] ?? row['301关税'] ?? row.section301Pct),
        priceUSD: price,
        adRate: num(row['广告占比'] ?? row.adPct) ?? undefined,
        returnRate: num(row['退货率'] ?? row.returnPct) ?? undefined,
        referralRate: channel.startsWith('amazon') ? (num(row['佣金占比'] ?? row.commissionPct) ?? undefined) : undefined,
        costFx: costFx === null || costFx === undefined ? fx : costFx,
        settleFx,
        profile: costProfile || undefined,
        freight: freight || undefined,
      });
      // 尺寸越过大号标准件时配送费未知，净利率为 null：不能进分段均值，否则分段利润会比主表乐观。
      if (!calc || calc.netMargin === null) continue;
      margins.push(calc.netMargin);
      pricedCount.count += 1;
    }
    const avgMargin = margins.length ? margins.reduce((a, b) => a + b, 0) / margins.length : null;
    const medianMargin = median(margins, (v) => v);
    const positive = margins.filter((v) => v > 0).length;
    const good = margins.filter((v) => v >= 0.25).length;
    const avgReviews = avg(slice, (item) => num(item.row['评论数'] ?? item.row.reviews));
    const avgPrice = avg(slice, (item) => item.price);
    const medPrice = median(slice, (item) => item.price);
    const avgVariants = avg(slice, (item) => num(item.row['变体数'] ?? item.row.variants));
    const avgUnits = avg(slice, (item) => item.units);
    // 卖家精灵口径毛利率（平台自算）：采购价没采到的品也能看这一段的「有没有肉」
    const refGrossList = slice.map((item) => item.refGross).filter((v) => v !== null && v !== undefined);
    const refGrossAvg = refGrossList.length ? refGrossList.reduce((a, b) => a + b, 0) / refGrossList.length : null;
    const refGrossMedian = median(refGrossList, (v) => v);
    // 能不能做：用画像净利率红线（没有画像时按 25%）
    const redline = profile && typeof profile.marginRedline === 'number' ? profile.marginRedline : 0.25;
    let verdict = '数据不足';
    let why = '';
    if (margins.length === 0) {
      if (refGrossAvg !== null) {
        verdict = refGrossAvg >= redline ? '可做（参考毛利率）' : (refGrossAvg > 0 ? '只能跑体量（参考毛利率）' : '暂不做（参考毛利率）');
        why = '该段无 1688 实测采购价，只能用卖家精灵口径毛利率 ' + (refGrossAvg * 100).toFixed(1) + '% 判断（覆盖 ' + refGrossList.length + '/' + slice.length + ' 个；这不是全成本净利率，扣掉广告/退货/头程后会低）';
      } else {
        verdict = '缺采购价';
        why = '该段没有可测算利润的候选（缺 1688 实测采购价）';
      }
    } else if (avgMargin >= redline + 0.05) {
      verdict = '可做';
      why = '平均净利率 ' + (avgMargin * 100).toFixed(1) + '% 高于红线 ' + (redline * 100).toFixed(0) + '%，且中位净利率 ' + (medianMargin * 100).toFixed(1) + '%，' + good + '/' + margins.length + ' 个达 25%';
    } else if (avgMargin >= redline) {
      verdict = '可小批量试';
      why = '平均净利率 ' + (avgMargin * 100).toFixed(1) + '% 刚过红线 ' + (redline * 100).toFixed(0) + '%，' + good + '/' + margins.length + ' 个达 25%';
    } else if (avgMargin > 0) {
      verdict = '只能跑体量';
      why = '平均净利率 ' + (avgMargin * 100).toFixed(1) + '%，低于红线；' + positive + '/' + margins.length + ' 个为正，靠走量';
    } else {
      verdict = '暂不做';
      why = '平均净利率 ' + (avgMargin * 100).toFixed(1) + '%，整体亏损';
    }
    segments.push({
      ...seg,
      count: slice.length,
      pricedCount: pricedCount.count,
      avgPrice,
      medianPrice: medPrice,
      avgReviews,
      avgVariants,
      avgUnits,
      refGrossAvg,
      refGrossMedian,
      refGrossCount: refGrossList.length,
      avgMargin,
      medianMargin,
      positiveRatio: margins.length ? positive / margins.length : null,
      goodRatio: margins.length ? good / margins.length : null,
      verdict,
      why,
      asins: slice.map((item) => item.asin).filter(Boolean),
    });
  }
  return {
    segments,
    total: priced.length,
    basis: withBsr >= priced.length * 0.5 ? 'BSR 升序（页面实测值）' : (withReviews >= priced.length * 0.5 ? '评论数降序（销量代理）' : '采集顺序'),
    withBsr,
    note: '分段按 ' + (withBsr >= priced.length * 0.5 ? 'BSR 升序' : (withReviews >= priced.length * 0.5 ? '评论数降序（销量代理）' : '采集顺序')) + ' 切，覆盖样本内前 100 名；样本来自实际采集的候选，不是类目全量。',
  };
}
