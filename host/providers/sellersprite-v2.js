/**
 * 卖家精灵 MCP v2 适配层（v1 于 2026-12-08 下线）。
 *
 * v1 → v2 不是换 URL 就行：49 个工具只有 asin_detail / asin_sales_trend 同名。
 * 类目研究在 v2 里被拆成 4 个新工具：
 *   category_search        → 关键词/节点解析，返回完整 nodeIdPath（冒号分隔）
 *   category_report_detail → 类目大盘（总量、均价、集中度、新品、卖家国别）
 *   category_trend         → 一次拿齐 9 类分布（价格/评分/评分数/上架时间/卖家类型/国别/A+/视频/行业销量）
 *   category_top_list      → 品牌 · 卖家 · 商品 TopN（份额口径）
 *   asin_list              → 头部商品明细（品牌/卖家/月销/月销额/上架日期）
 *
 * 本模块只做「v2 原始响应 → v1 归一化器能吃的形状」的搬运，不编数字：
 * 取不到的字段留 null 并写 warnings（例如 v2 不提供类目退货率）。
 */

/** 一次 category_trend 调用能拿到的全部分布指标（服务端上限 9 个） */
export const TREND_METRICS = [
  'industrySales',
  'shelfTime',
  'shelfTrend',
  'ratingsCount',
  'ratingValue',
  'price',
  'sellerType',
  'sellerNation',
  'apVideo',
];

const num = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const str = (value) => (typeof value === 'string' ? value : '');

function clamp(value, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return min;
  return Math.max(min, Math.min(max, Math.round(n)));
}

/** 把 category_trend 的某个 metric 折成 normalizeDistribution 能吃的行 */
export function bucketsOf(trend, metric) {
  const list = (trend && Array.isArray(trend.metrics) ? trend.metrics : []).find((m) => m && m.metric === metric);
  return list && Array.isArray(list.buckets) ? list.buckets : [];
}

function bucketRows(trend, metric, extra = {}) {
  return bucketsOf(trend, metric)
    .map((bucket) => ({
      label: str(bucket.label) || str(bucket.key),
      products: num(bucket.products),
      units: num(bucket.sales),
      revenue: num(bucket.revenue),
      salesRatio: num(bucket.salesShare),
      revenueRatio: num(bucket.revenueShare),
      asinRatio: num(bucket.productShare),
      ...extra,
    }))
    .filter((row) => row.label);
}

/** 按标签关键字取分桶占比（0~1），取不到返回 null */
function shareOf(trend, metric, matchers) {
  const buckets = bucketsOf(trend, metric);
  for (const bucket of buckets) {
    const label = str(bucket.label) || str(bucket.key);
    if (matchers.some((needle) => label.includes(needle))) {
      const share = num(bucket.productShare) ?? num(bucket.salesShare);
      if (share !== null) return share;
    }
  }
  return null;
}

/** 上架时间分桶是区间（1个月/3个月/半年/1年…），累计成「N 个月内上架占比」 */
export function newRatioFromShelfTime(trend) {
  const l1 = shareOf(trend, 'shelfTime', ['1个月']);
  const m3 = shareOf(trend, 'shelfTime', ['3个月']);
  const m6 = shareOf(trend, 'shelfTime', ['半年']);
  const m12 = shareOf(trend, 'shelfTime', ['1年']);
  const sum = (...items) => {
    const vals = items.filter((v) => v !== null);
    if (!vals.length) return null;
    return vals.reduce((a, b) => a + b, 0);
  };
  return {
    l1,
    l3: sum(l1, m3),
    l6: sum(l1, m3, m6),
    l12: sum(l1, m3, m6, m12),
  };
}

/** asin_list 行 → Product（normalizeProducts 认的字段名） */
export function mapAsinRows(payload) {
  const rows = Array.isArray(payload && payload.items) ? payload.items : Array.isArray(payload) ? payload : [];
  const now = Date.now();
  return rows.map((row) => {
    let launchDays = null;
    const available = str(row.availableDate);
    if (available) {
      const ts = Date.parse(available);
      if (Number.isFinite(ts)) launchDays = Math.max(0, Math.round((now - ts) / 86400000));
    }
    return {
      asin: str(row.asin),
      title: str(row.title),
      price: num(row.price),
      rating: num(row.rating),
      reviews: num(row.reviewCount) ?? num(row.totalReview),
      brand: str(row.brand),
      seller: str(row.sellerName) || str(row.seller),
      sellerSource: str(row.sellerNation),
      units: num(row.monthlySales),
      revenue: num(row.monthlyRevenue),
      listingDays: launchDays,
      parentAsin: str(row.parent),
      salesScope: str(row.monthlySalesScope),
      fulfillment: str(row.fulfillment),
      bsr: num(row.bsr),
      imageUrl: str(row.imageUrl),
      highlight: str(row.highlight),
      weight: num(row.pkgWeight),
      dimensions: str(row.pkgDimensions),
      nodeIdPath: str(row.nodeIdPath),
    };
  });
}

/**
 * 解析类目节点：返回 nodeIdPath（完整冒号路径）+ 候选列表。
 * v2 的 category_search 支持 keyword / categoryId，深度节点必须用完整路径。
 */
export async function resolveCategoryNodeV2({ call, marketplace, keyword, nodeIdPath }) {
  if (nodeIdPath) {
    return { resolvedPath: String(nodeIdPath).trim(), resolvedLabel: String(keyword || nodeIdPath), candidates: [] };
  }
  const payload = await call('category_search', { marketplace, keyword, includeSubcategories: true });
  const items = Array.isArray(payload && payload.items) ? payload.items : [];
  const usable = items
    .filter((row) => str(row.categoryId).includes(':'))
    .map((row) => ({
      nodeIdPath: str(row.categoryId),
      label: str(row.name) || str(row.categoryId),
      products: num(row.productCount) || 0,
    }));
  const leaf = usable.filter((node) => (node.products || 0) > 0).sort((a, b) => (b.products || 0) - (a.products || 0));
  const candidates = (leaf.length ? leaf : usable).slice(0, 8);
  if (!candidates.length) {
    const err = new Error('未找到类目节点：' + keyword + '。请换英文关键词，或直接提供 nodeIdPath（可从卖家精灵类目页复制完整冒号路径）。');
    err.code = 'NODE_NOT_FOUND';
    throw err;
  }
  return { resolvedPath: candidates[0].nodeIdPath, resolvedLabel: candidates[0].label || keyword, candidates };
}

/**
 * 一次类目取数：report_detail + trend + top_list(brand) + asin_list，共 4 次调用。
 * 返回 { nodeRow, distributions, products, meta }，可直接喂 buildMarket。
 */
export async function collectCategoryV2({ call, marketplace, nodeIdPath, label, limit = 50, month, warnings = [] }) {
  const monthNum = month ? Number(String(month).replace(/[^0-9]/g, '')) : null;
  const monthStr = monthNum ? String(monthNum) : null;

  // 1) 类目大盘
  const reportArgs = { marketplace, categoryId: nodeIdPath, dataRange: 'LAST_30_DAYS', sampleCount: 100, topN: 10, language: 'EN' };
  if (monthNum) reportArgs.currentMonth = monthNum;
  let report;
  try {
    report = await call('category_report_detail', reportArgs);
  } catch (error) {
    if (monthNum) {
      warnings.push('指定月份 ' + monthStr + ' 的类目大盘取数失败（' + String(error && error.message ? error.message : error) + '），已回退近 30 天口径');
      delete reportArgs.currentMonth;
      report = await call('category_report_detail', reportArgs);
    } else {
      throw error;
    }
  }
  if (!report || typeof report !== 'object') throw new Error('category_report_detail 未返回数据（节点可能不是叶子类目或月份未归档）');

  // 2) 9 类分布一次拿齐
  const trendArgs = { marketplace, categoryId: nodeIdPath, metrics: TREND_METRICS, topN: 100, months: 6 };
  if (monthStr) trendArgs.dataMonth = monthStr;
  let trend = { metrics: [] };
  try {
    trend = await call('category_trend', trendArgs);
  } catch (error) {
    warnings.push('类目分布取数失败（category_trend）：' + String(error && error.message ? error.message : error));
  }

  // 3) 品牌 TopN（v2 只给 Top N，不是全量品牌表）
  let brandTop = { items: [] };
  try {
    const brandArgs = { marketplace, categoryId: nodeIdPath, dimension: 'brand', topN: 10 };
    if (monthStr) brandArgs.dataMonth = monthStr;
    brandTop = await call('category_top_list', brandArgs);
  } catch (error) {
    warnings.push('品牌 TopN 取数失败（category_top_list/brand）：' + String(error && error.message ? error.message : error));
  }

  // 4) 类目需求（退货率 / 搜索购买比 / 月度浏览与销量 / 热门关键词搜索量）
  let demand = null;
  try {
    demand = await call('category_demand_report', { marketplace, categoryId: nodeIdPath });
  } catch (error) {
    warnings.push('类目需求报告取数失败（category_demand_report）：退货率按未知处理 — ' + String(error && error.message ? error.message : error));
  }

  // 5) 头部商品（bestSellingVariant=true → 每个父体只返回畅销代表，避免变体重复计销量）
  let products = [];
  try {
    const listArgs = {
      marketplace,
      categoryId: nodeIdPath,
      bestSellingVariant: true,
      orderField: 'total_units',
      desc: true,
      page: { size: clamp(limit, 10, 100) },
    };
    if (monthStr) listArgs.dataMonth = monthStr;
    const list = await call('asin_list', listArgs);
    const rows = mapAsinRows(list).filter((row) => row.asin);
    // 双保险：即使服务端忽略 bestSellingVariant，也按父体去重（保留销量最大的一行）
    const byParent = new Map();
    for (const row of rows) {
      const key = row.parentAsin || row.asin;
      const prev = byParent.get(key);
      if (!prev || (row.units || 0) > (prev.units || 0)) byParent.set(key, row);
    }
    products = [...byParent.values()]
      .sort((a, b) => (b.units || 0) - (a.units || 0))
      .slice(0, clamp(limit, 10, 100));
    if (rows.length > products.length) {
      warnings.push('头部商品已按父体去重：' + rows.length + ' 行 → ' + products.length + ' 个父体（v2 变体代表口径，避免重复计销量）');
    }
    if (products.some((row) => row.salesScope === 'representative_variant')) {
      warnings.push('asin_list 的月销量为「父体代表变体」口径（monthlySalesScope=representative_variant），不是该子 ASIN 独立销量');
    }
  } catch (error) {
    warnings.push('头部商品明细取数失败（asin_list）：' + String(error && error.message ? error.message : error));
  }

  // ---- 组装 ----
  const brandRows = (Array.isArray(brandTop && brandTop.items) ? brandTop.items : []).map((row) => ({
    brand: str(row.brand),
    products: num(row.products) ?? 0,
    units: num(row.sales) ?? 0,
    revenue: num(row.revenue) ?? 0,
    revenueRatio: num(row.revenueShare),
    salesRatio: num(row.salesShare),
    newProducts: num(row.newProducts) ?? 0,
    avgPrice: num(row.avgPrice),
    rating: num(row.rating),
    ratings: num(row.reviews) ?? 0,
  }));

  const totalUnits = num(report.totalSales);
  const sumShare = (rows, key) => (totalUnits && totalUnits > 0
    ? rows.reduce((acc, row) => acc + (num(row[key]) || 0), 0)
    : null);

  const productShares = products
    .slice(0, 3)
    .map((row) => (totalUnits && totalUnits > 0 ? (num(row.units) || 0) / totalUnits : null));
  const top3ProductCrn = productShares.length && productShares.every((v) => v !== null)
    ? productShares.reduce((a, b) => a + b, 0)
    : null;

  const shares = brandRows.map((row) => num(row.revenueRatio)).filter((v) => v !== null);
  const crn = (n) => (shares.length ? shares.slice(0, n).reduce((a, b) => a + b, 0) : null);

  const sellerType = bucketsOf(trend, 'sellerType');
  const typeShare = (matchers) => {
    const hit = sellerType.find((bucket) => matchers.some((needle) => (str(bucket.label) || str(bucket.key)).includes(needle)));
    const share = hit ? num(hit.productShare) ?? num(hit.salesShare) : null;
    return share === null ? null : share * 100; // 归一化器按「百分数」消费
  };
  const fbaShare = typeShare(['FBA']);
  const fbmShare = typeShare(['FBM']);
  const amzSelf = typeShare(['Amazon自营', 'AMZ']);

  const newRatio = newRatioFromShelfTime(trend);

  const distributions = {
    price: { items: bucketRows(trend, 'price') },
    rating: { items: bucketRows(trend, 'ratingValue') },
    ratingsCount: { items: bucketRows(trend, 'ratingsCount') },
    listingDate: { items: bucketRows(trend, 'shelfTime') },
    sellerCountry: { items: bucketRows(trend, 'sellerNation').map((row) => ({ ...row, country: row.label })) },
    sellerType: { items: bucketRows(trend, 'sellerType') },
    demandTrend: {
      items: bucketsOf(trend, 'industrySales').map((bucket) => ({
        label: str(bucket.label) || str(bucket.key),
        units: num(bucket.sales),
        revenue: num(bucket.revenue),
      })),
    },
    brand: { items: brandRows },
    // 品牌行只覆盖 Top10 样本，报告据此标注口径，不假装是完整品牌表
    brandCoverage: 'sample',
    // 分桶来自 category_trend 的 TopN 样本，报告在第五节标注
    note: 'TopN=100 样本分桶（category_trend / category_top_list），非类目全量；占比分母是样本销量',
  };

  const nodeRow = {
    nodeIdPath,
    nodeLabelPath: label || str(report.name),
    totalProducts: num(report.productCount),
    totalUnits,
    totalRevenue: num(report.totalRevenue),
    avgPrice: num(report.avgPrice),
    avgUnits: num(report.avgSales),
    avgRevenue: num(report.avgRevenue),
    avgBsr: num(report.avgBsr),
    avgRating: num(report.avgRating),
    avgRatings: num(report.avgReviews),
    top3ProductCrn,
    top3BrandCrn: crn(3),
    top5BrandCrn: crn(5),
    top10BrandCrn: crn(10),
    top3SellerCrn: null,
    fbaProportion: fbaShare,
    fbmProportion: fbmShare,
    amazonSelfProportion: amzSelf,
    // 退货率来自 category_demand_report（亚马逊后台选品指南针口径，近 365 天）
    returnRatio: demand && demand.ratioComparison ? num(demand.ratioComparison.returnRatio) : null,
    l1NewRatio: newRatio.l1,
    l3NewRatio: newRatio.l3,
    l6NewRatio: newRatio.l6,
    l12NewRatio: newRatio.l12,
    newProductUnits: num(report.newAvgSales),
    newProductCount: num(report.newCount),
    newSalesRatio: num(report.newSalesRatio),
  };

  if (!trend.metrics || !trend.metrics.length) warnings.push('v2 分布数据缺失：价格带/评分/上架时间等维度评分会按未知处理');
  if (fbaShare === null) warnings.push('卖家类型分布缺失，FBA/FBM/自营结构按未知处理');
  if (demand && demand.ratioComparison && num(demand.ratioComparison.returnRatio) !== null) {
    warnings.push('类目退货率 ' + num(demand.ratioComparison.returnRatio).toFixed(2) + '% 来自 category_demand_report（选品指南针口径，近 ' + (num(demand.days) || 365) + ' 天，非 30 天）');
  } else {
    warnings.push('类目退货率未取到（category_demand_report 缺失），利润测算请填采集表退货率或后台口径，缺省按用户假设 5% 并标注');
  }
  if (num(report.productCount) && num(report.totalSales) === null && num(report.totalRevenue) === null) {
    warnings.push('v2 大盘未返回销量/销额（可能为子类目汇总口径），总量维度按未知处理');
  }

  return {
    nodeRow,
    distributions,
    products,
    meta: {
      dataMonth: str(trend.dataMonth) || (report.dataMonth ? String(report.dataMonth) : ''),
      periodStart: str(trend.periodStart) || str(report.periodStart),
      periodEnd: str(trend.periodEnd) || str(report.periodEnd),
      report,
      trendMetrics: (trend.metrics || []).map((m) => m.metric),
      demand: demand
        ? {
          returnRatio: demand.ratioComparison ? num(demand.ratioComparison.returnRatio) : null,
          searchToPurchaseRatio: demand.ratioComparison ? num(demand.ratioComparison.searchToPurchaseRatio) : null,
          days: num(demand.days),
          lastUpdatedTime: str(demand.lastUpdatedTime),
          monthly: (Array.isArray(demand.goodsTrendItems) ? demand.goodsTrendItems : []).map((row) => ({
            date: str(row.date),
            glanceViews: num(row.glanceViews),
            unitSold: num(row.unitSold),
          })),
          topKeywords: (Array.isArray(demand.popularKeywordItems) ? demand.popularKeywordItems : []).map((row) => ({
            keyword: str(row.keyword).trim(),
            searchVolume: num(row.searchVolume),
          })),
        }
        : null,
    },
  };
}
