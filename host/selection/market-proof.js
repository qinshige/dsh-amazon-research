/*
 * 市场证据层：竞品清单、关键词结构、差评挖掘、多周期趋势、FTO。
 *
 * 这一层只回答三个问题：
 *   1) 具体在打谁（Top N 竞品画像，而不是类目平均值）；
 *   2) 流量从哪来、买一次点击要多少钱（关键词搜索量 / CPC / 首页评论壁垒）；
 *   3) 产品做不做得成（差评能否修、软关等结构是否触碰专利）。
 *
 * 纪律：所有字段只从输入搬运与聚合；缺就是缺（null / 空数组），
 * 不用行业常识补数字，也不给「无侵权」的法律结论。
 */

const PENDING = /未检索|未查|待查|待确认|待核实|未知|需核查|需人工|需FTO|需 FTO|tbd/i;

function num(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string') return null;
  const text = value.trim().replace(/[,$¥\s]/g, '').replace(/%$/, '');
  if (!text || /^(na|n\/a|none|-|—|未知|未取到|tbd)$/i.test(text)) return null;
  const parsed = Number(text);
  return Number.isFinite(parsed) ? parsed : null;
}

function str(value) {
  if (value === null || value === undefined) return '';
  const text = String(value).trim();
  return /^(na|n\/a|none|-|—|未知|未取到|tbd)$/i.test(text) ? '' : text;
}

function bool(value) {
  if (value === true || value === false) return value;
  const text = str(value);
  if (!text) return null;
  if (/^(是|有|yes|y|true|1)$/i.test(text)) return true;
  if (/^(否|无|no|n|false|0)$/i.test(text)) return false;
  return null;
}

function median(values) {
  const list = values.filter((value) => typeof value === 'number' && Number.isFinite(value)).sort((a, b) => a - b);
  if (list.length === 0) return null;
  const mid = Math.floor(list.length / 2);
  return list.length % 2 === 0 ? (list[mid - 1] + list[mid]) / 2 : list[mid];
}

function quantile(values, q) {
  const list = values.filter((value) => typeof value === 'number' && Number.isFinite(value)).sort((a, b) => a - b);
  if (list.length === 0) return null;
  const pos = (list.length - 1) * q;
  const base = Math.floor(pos);
  const rest = pos - base;
  return list[base + 1] !== undefined ? list[base] + rest * (list[base + 1] - list[base]) : list[base];
}

function pick(row, keys) {
  for (const key of keys) {
    if (row && Object.prototype.hasOwnProperty.call(row, key)) {
      const value = row[key];
      if (value !== null && value !== undefined && !(typeof value === 'string' && value.trim() === '')) return value;
    }
  }
  return null;
}

function toArray(value) {
  if (Array.isArray(value)) return value.filter((item) => item && typeof item === 'object');
  return [];
}

/** 月份差：支持 ISO 日期与「3 个月前」这类文本。 */
function monthsAgo(value, now = Date.now()) {
  const text = str(value);
  if (!text) return null;
  const direct = num(text);
  if (direct !== null) return direct > 0 ? direct : null;
  const date = Date.parse(text);
  if (Number.isFinite(date)) return Math.max(0, (now - date) / (1000 * 60 * 60 * 24 * 30.44));
  const relative = text.match(/(\d+(?:\.\d+)?)\s*(个月|月|month|mo|年|year|天|day)/i);
  if (relative) {
    const amount = Number(relative[1]);
    const unit = relative[2].toLowerCase();
    if (unit === '年' || unit === 'year') return amount * 12;
    if (unit === '天' || unit === 'day') return amount / 30.44;
    return amount;
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* 竞品清单                                                             */
/* ------------------------------------------------------------------ */

function normalizeCompetitor(item) {
  return {
    asin: str(pick(item, ['asin', 'ASIN', '子ASIN'])),
    brand: str(pick(item, ['brand', '品牌'])),
    priceUSD: num(pick(item, ['priceUSD', 'price', '售价USD', '售价', '价格'])),
    rating: num(pick(item, ['rating', '评分', '星级'])),
    reviews: num(pick(item, ['reviews', '评论数', '评分数', 'ratingCount'])),
    monthlySales: num(pick(item, ['monthlySales', '月销', '月销量'])),
    variants: num(pick(item, ['variants', '变体数'])),
    listedMonths: monthsAgo(pick(item, ['listedAt', '上架时间', '上架日期', 'listedDate'])),
    aPlus: bool(pick(item, ['aPlus', 'A+', 'A+页面'])),
    video: bool(pick(item, ['video', '视频', '是否有视频'])),
    coupon: bool(pick(item, ['coupon', '优惠券', '是否有优惠券'])),
    brandRegistered: bool(pick(item, ['brandRegistered', '品牌备案', 'Brand Registry'])),
    bsr: num(pick(item, ['bsr', 'BSR', 'BSR排名'])),
  };
}

export function analyzeCompetitors(rawList) {
  const list = toArray(rawList).map(normalizeCompetitor);
  if (list.length === 0) {
    return {
      ready: false, count: 0, rows: [], priceMedian: null, priceP25: null, priceP75: null,
      reviewMedian: null, reviewMin: null, newEntrants6m: null, newEntrants12m: null,
      aPlusShare: null, videoShare: null, couponShare: null, brandRegisteredShare: null,
      missing: ['竞品清单'],
    };
  }
  const prices = list.map((item) => item.priceUSD).filter((value) => value !== null && value > 0);
  const reviews = list.map((item) => item.reviews).filter((value) => value !== null && value >= 0);
  // 占比只在覆盖过半时才有意义：1/5 条填了 A+ 不能推出「100% 都有 A+」。
  const share = (field) => {
    const known = list.filter((item) => item[field] !== null);
    if (known.length < Math.ceil(list.length * 0.5)) return null;
    return known.filter((item) => item[field] === true).length / known.length;
  };
  const months = list.map((item) => item.listedMonths).filter((value) => value !== null);
  return {
    ready: list.length >= 5 && prices.length >= Math.ceil(list.length * 0.8),
    count: list.length,
    rows: list,
    priceMedian: median(prices),
    priceP25: quantile(prices, 0.25),
    priceP75: quantile(prices, 0.75),
    reviewMedian: median(reviews),
    reviewMin: reviews.length ? Math.min(...reviews) : null,
    newEntrants6m: months.length ? months.filter((value) => value <= 6).length : null,
    newEntrants12m: months.length ? months.filter((value) => value <= 12).length : null,
    aPlusShare: share('aPlus'),
    videoShare: share('video'),
    couponShare: share('coupon'),
    brandRegisteredShare: share('brandRegistered'),
    missing: [
      prices.length < Math.ceil(list.length * 0.8) ? '竞品售价（≥80% 行）' : null,
      reviews.length < Math.ceil(list.length * 0.8) ? '竞品评论数（≥80% 行）' : null,
      months.length === 0 ? '竞品上架时间' : null,
      list.length < 5 ? '竞品条数 ≥ 5' : null,
    ].filter(Boolean),
  };
}

/* ------------------------------------------------------------------ */
/* 关键词结构                                                           */
/* ------------------------------------------------------------------ */

function normalizeKeyword(item) {
  return {
    keyword: str(pick(item, ['keyword', '关键词', '搜索词'])),
    searchVolume: num(pick(item, ['searchVolume', '月搜索量', '搜索量', 'volume'])),
    cpcUSD: num(pick(item, ['cpcUSD', 'CPC', 'cpc', '建议竞价'])),
    abaRank: num(pick(item, ['abaRank', 'ABA排名', 'ABA'])),
    topOfPageReviewMedian: num(pick(item, ['topOfPageReviewMedian', '首页评论中位数', '关键词首页评论中位数'])),
    topOfPageReviewMin: num(pick(item, ['topOfPageReviewMin', '首页最低评论数', '关键词首页最低评论数'])),
    month: str(pick(item, ['month', '数据月份', '月份'])),
  };
}

export function analyzeKeywords(rawList, { preAdContributionUSD = null } = {}) {
  const list = toArray(rawList).map(normalizeKeyword).filter((item) => item.keyword);
  if (list.length === 0) {
    return {
      ready: false, count: 0, rows: [], primary: null, totalVolume: null, weightedCpc: null,
      breakEvenCpcAt8Pct: null, keywordPageMedianReviews: null, keywordPageMinReviews: null,
      missing: ['关键词结构'],
    };
  }
  const withVolume = list.filter((item) => item.searchVolume !== null && item.searchVolume > 0);
  const primary = [...list].sort((a, b) => (b.searchVolume ?? -1) - (a.searchVolume ?? -1))[0] || null;
  const totalVolume = withVolume.length ? withVolume.reduce((sum, item) => sum + item.searchVolume, 0) : null;
  const cpcRows = list.filter((item) => item.cpcUSD !== null && item.cpcUSD >= 0);
  const weightedCpc = cpcRows.length
    ? cpcRows.reduce((sum, item) => sum + item.cpcUSD * (item.searchVolume ?? 1), 0)
      / cpcRows.reduce((sum, item) => sum + (item.searchVolume ?? 1), 0)
    : null;
  return {
    ready: Boolean(primary && primary.searchVolume !== null && cpcRows.length > 0),
    count: list.length,
    rows: list,
    primary,
    totalVolume,
    weightedCpc,
    // 盈亏平衡 CPC：扣广告前单件贡献 × 目标转化率（8%）；只是首轮出价边界。
    breakEvenCpcAt8Pct: preAdContributionUSD === null ? null : preAdContributionUSD * 0.08,
    keywordPageMedianReviews: primary ? primary.topOfPageReviewMedian : null,
    keywordPageMinReviews: primary ? primary.topOfPageReviewMin : null,
    missing: [
      primary && primary.searchVolume !== null ? null : '主关键词月搜索量',
      cpcRows.length > 0 ? null : 'CPC / 建议竞价',
      primary && primary.topOfPageReviewMedian !== null ? null : '关键词首页评论中位数',
    ].filter(Boolean),
  };
}

/* ------------------------------------------------------------------ */
/* 差评挖掘                                                             */
/* ------------------------------------------------------------------ */

const PAIN_THEMES = Object.freeze([
  {
    key: 'noise',
    label: '噪音/异响',
    pattern: /噪音|异响|响声|吱|吵|noise|noisy|squeak|squeal|rattle|sound/i,
    fix: '检查阻尼机构与滚珠配合公差，补润滑与消音垫，量化分贝后再上架',
  },
  {
    key: 'jam',
    label: '卡顿/不顺滑',
    pattern: /卡顿|卡住|不顺|涩|拉不动|jam|stuck|sticky|not smooth|stiff|hard to (slide|pull|open)/i,
    fix: '锁定轨道公差与滚珠等级，做 5000 次开合耐久；安装公差写进说明书',
  },
  {
    key: 'rust',
    label: '生锈/腐蚀',
    pattern: /生锈|锈|腐蚀|氧化|掉漆|rust|corrosion|corrode|tarnish|peel/i,
    fix: '换 304 或加镀层/盐雾 ≥48h；吸收 201 材质在潮湿场景的起锈风险',
  },
  {
    key: 'size',
    label: '尺寸/长度不符',
    pattern: /尺寸|太长|太短|长度不对|装不下|wrong size|too (short|long|small|big)|not fit|doesn't fit|does not fit/i,
    fix: '规格矩阵标注「柜体净宽 vs 滑轨长度」，配打孔模板与测量视频，减少选错',
  },
  {
    key: 'holes',
    label: '孔位/螺丝对不上',
    pattern: /孔位|螺丝|对不上|孔距|misalign|hole(s)? (don't|do not|not) (line|align)|screw holes|predrilled/i,
    fix: '给孔位图 + 纸质/贴纸打孔模板；标注适配柜体孔距，不做「通用」宣称',
  },
  {
    key: 'install',
    label: '安装困难',
    pattern: /安装|难装|装不上|说明书|instruction|install|difficult to install|confusing/i,
    fix: '重做图示说明书与 3 分钟安装视频；配件按步骤分袋编号',
  },
  {
    key: 'missing-parts',
    label: '缺件/少配件',
    pattern: /缺件|少件|漏发|缺螺丝|missing (part|screw|piece)|not included/i,
    fix: '出货前称重复核 + 配件清单拍照；包装内加配件核对卡',
  },
  {
    key: 'scratch',
    label: '划痕/磕碰',
    pattern: /划痕|刮花|磕碰|变形|凹陷|scratch|dent|bent|damaged/i,
    fix: '长条件加护角与内衬，做 1m 多面跌落；外箱加「勿压」标识',
  },
  {
    key: 'load',
    label: '承重不足/下坠',
    pattern: /承重|塌|下坠|变形|sag|sagging|weight|load|collapse|bend/i,
    fix: '按额定负载做静载与疲劳测试，页面标注真实承重与安装基层要求',
  },
  {
    key: 'softclose',
    label: '缓冲/关闭不严',
    pattern: /缓冲|阻尼|关不严|回弹|soft.?close|damper|doesn't close|won't close/i,
    fix: '阻尼器批次一致性抽检；标注适用门板重量，超重需双阻尼',
  },
]);

/**
 * 差评挖掘：优先用结构化 themes；只有原始评论时按双语主题词归类。
 * @param {object} input { reviewThemes?: Array, reviews?: Array<{rating,text,date,asin}> }
 */
export function analyzeReviews(input = {}) {
  const themes = toArray(input.reviewThemes);
  const reviews = toArray(input.reviews);
  const negatives = reviews.filter((item) => {
    const rating = num(pick(item, ['rating', '评分', '星级']));
    return rating === null || rating <= 3;
  });
  const texts = negatives.map((item) => str(pick(item, ['text', 'content', '评论', '内容'])));
  const result = [];
  for (const theme of PAIN_THEMES) {
    let count = 0;
    let quote = '';
    if (themes.length > 0) {
      const hit = themes.find((item) => theme.pattern.test(str(pick(item, ['theme', '主题', '痛点']))));
      if (hit) {
        count = num(pick(hit, ['count', '条数', '数量'])) ?? 0;
        quote = str(pick(hit, ['quote', '原话', '样例']));
      }
    } else {
      for (const text of texts) {
        if (text && theme.pattern.test(text)) {
          count += 1;
          if (!quote) quote = text.slice(0, 80);
        }
      }
    }
    if (count > 0) {
      result.push({
        key: theme.key,
        label: theme.label,
        count,
        share: negatives.length ? count / negatives.length : null,
        quote,
        fix: theme.fix,
        fixable: true,
      });
    }
  }
  if (themes.length > 0 && result.length === 0) {
    for (const item of themes) {
      const label = str(pick(item, ['theme', '主题', '痛点']));
      if (!label) continue;
      result.push({
        key: 'custom',
        label,
        count: num(pick(item, ['count', '条数', '数量'])) ?? 0,
        share: null,
        quote: str(pick(item, ['quote', '原话', '样例'])),
        fix: str(pick(item, ['fix', '改进', '对策'])) || '需人工给出改进方案',
        fixable: bool(pick(item, ['fixable', '可解决'])) ?? null,
      });
    }
  }
  result.sort((a, b) => b.count - a.count);
  return {
    ready: result.length > 0 && (negatives.length >= 10 || themes.length > 0),
    sampleSize: reviews.length,
    negativeSampleSize: negatives.length,
    themes: result,
    fixableCount: result.filter((item) => item.fixable === true).length,
    missing: [
      reviews.length === 0 && themes.length === 0 ? '差评样本（原始评论或结构化主题）' : null,
      negatives.length > 0 && negatives.length < 10 ? '差评样本 ≥ 10 条' : null,
    ].filter(Boolean),
  };
}

/* ------------------------------------------------------------------ */
/* 多周期趋势                                                           */
/* ------------------------------------------------------------------ */

export function analyzeTrend(rawSeries) {
  const list = toArray(rawSeries).map((item) => ({
    month: str(pick(item, ['month', '月份', '数据月份'])),
    units: num(pick(item, ['units', '月销量', '月销'])),
    bsr: num(pick(item, ['bsr', 'BSR', 'BSR排名'])),
    priceUSD: num(pick(item, ['priceUSD', '售价', '均价'])),
    newListings: num(pick(item, ['newListings', '新上架数', '新品数'])),
  })).filter((item) => item.month || item.units !== null);
  if (list.length === 0) {
    return { ready: false, months: 0, series: [], direction: null, priceChange: null, newEntrantTrend: null, missing: ['多周期趋势（≥3 个月）'] };
  }
  const units = list.map((item) => item.units).filter((value) => value !== null);
  const prices = list.map((item) => item.priceUSD).filter((value) => value !== null && value > 0);
  const newListings = list.map((item) => item.newListings).filter((value) => value !== null);
  const direction = units.length >= 2
    ? (units[units.length - 1] > units[0] * 1.1 ? '上升' : (units[units.length - 1] < units[0] * 0.9 ? '下降' : '平稳'))
    : null;
  return {
    ready: list.length >= 3 && units.length >= 3,
    months: list.length,
    series: list,
    direction,
    unitsChange: units.length >= 2 && units[0] > 0 ? units[units.length - 1] / units[0] - 1 : null,
    priceChange: prices.length >= 2 && prices[0] > 0 ? prices[prices.length - 1] / prices[0] - 1 : null,
    newEntrantTrend: newListings.length >= 2 ? newListings[newListings.length - 1] - newListings[0] : null,
    missing: list.length < 3 ? ['多周期趋势（≥3 个月）'] : [],
  };
}

/* ------------------------------------------------------------------ */
/* FTO（自由实施检索）                                                   */
/* ------------------------------------------------------------------ */

export function analyzeFto(rawFto) {
  const fto = rawFto && typeof rawFto === 'object' ? rawFto : {};
  const statusText = str(pick(fto, ['status', '结论', '检索结论']));
  const searchedAt = str(pick(fto, ['searchedAt', '检索日期', 'date']));
  const databases = str(pick(fto, ['databases', '数据库', '检索库']));
  const fields = {
    designPatent: str(pick(fto, ['designPatent', '外观专利'])),
    utilityPatent: str(pick(fto, ['utilityPatent', '实用新型', '发明'])),
    trademark: str(pick(fto, ['trademark', '商标'])),
    imageCopyright: str(pick(fto, ['imageCopyright', '图片版权', '版权'])),
  };
  const blocked = /侵权|有风险|命中|blocked|risk|infring/i.test(statusText)
    || Object.values(fields).some((value) => /侵权|有风险|命中|risk|infring/i.test(value));
  const pending = PENDING.test(statusText) || !searchedAt || Object.values(fields).some((value) => !value || PENDING.test(value));
  return {
    blocked,
    pending,
    complete: !blocked && !pending,
    status: statusText || '未检索',
    searchedAt: searchedAt || null,
    databases: databases || null,
    fields,
    missing: [
      searchedAt ? null : '检索日期',
      databases ? null : '检索数据库',
      Object.entries(fields).filter(([, value]) => !value || PENDING.test(value)).map(([key]) => key).length
        ? '外观/实用新型/商标/图片版权逐项结论'
        : null,
    ].filter(Boolean),
  };
}

/* ------------------------------------------------------------------ */
/* 汇总                                                                */
/* ------------------------------------------------------------------ */

/**
 * 汇总市场证据，供十维体检、采购闸门与报告共用。
 * @param {object} row 原始候选行（中英文列名均可）
 * @param {{preAdContributionUSD?:number|null}} [options]
 */
export function analyzeMarketProof(row = {}, options = {}) {
  const competitors = analyzeCompetitors(pick(row, ['competitors', '竞品清单', 'TOP竞品', 'Top竞品']));
  // 兼容旧采集表：只有「核心关键词 / 月搜索量 / CPC」平铺列时，先合成一条关键词记录。
  let keywordInput = pick(row, ['keywords', '关键词结构', '关键词']);
  if (!Array.isArray(keywordInput) || keywordInput.length === 0) {
    const flatKeyword = str(pick(row, ['核心关键词', 'coreKeyword', '主关键词']));
    if (flatKeyword) {
      keywordInput = [{
        keyword: flatKeyword,
        searchVolume: pick(row, ['关键词月搜索量', 'searchVolume', '月搜索量']),
        cpcUSD: pick(row, ['CPC', 'cpcUSD', '建议竞价USD']),
        abaRank: pick(row, ['ABA排名', 'abaRank']),
        topOfPageReviewMedian: pick(row, ['关键词首页评论中位数', 'keywordPageMedianReviews']),
      }];
    }
  }
  const keywords = analyzeKeywords(keywordInput, options);
  const reviews = analyzeReviews({
    reviewThemes: pick(row, ['reviewThemes', '差评主题', '差评归类']),
    reviews: pick(row, ['reviews', '评论明细', '差评原文']),
  });
  const trend = analyzeTrend(pick(row, ['trendMonths', '趋势数据', '月度趋势']));
  const fto = analyzeFto(pick(row, ['fto', 'FTO', 'FTO检索', '专利检索']));
  const missing = [
    competitors.ready ? null : '竞品清单（Top N，含售价/评论/上架时间）',
    keywords.ready ? null : '关键词结构（搜索量 + CPC + 首页评论）',
    reviews.ready ? null : '差评挖掘（≥10 条差评或结构化主题）',
    trend.ready ? null : '多周期趋势（≥3 个月）',
    fto.complete ? null : 'FTO/商标逐项检索结论',
  ].filter(Boolean);
  const total = 5;
  return {
    competitors,
    keywords,
    reviews,
    trend,
    fto,
    missing,
    score: (total - missing.length) / total,
    ready: missing.length === 0,
  };
}
