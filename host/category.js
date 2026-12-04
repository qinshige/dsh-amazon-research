import { scoreMarket } from './scoring.js';
import { renderCategoryReport, renderScoresJson, renderDashboardHtml, toCsv } from './report.js';
import { assertOk, buildMarket } from './normalize.js';
import { collectCategoryV2, resolveCategoryNodeV2 } from './providers/sellersprite-v2.js';
import { createRun, writeArtifacts } from './runs.js';

/** 简单 slug（用于表头/文件名） */
function slug(text) {
  return String(text || 'market').trim().replace(/[^\p{L}\p{N}]+/gu, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'market';
}

/** 递归展开表格行（品牌/价格带等） */
function flattenRows(kind, rows) {
  return (rows || []).map((row) => ({ kind, ...row }));
}

/**
 * Amazon 品类选品主流程（Sellersprite）：
 * 卖家精灵 MCP v2：category_search → category_report_detail → category_trend（9 类分布）→
 * category_top_list（品牌）→ category_demand_report（退货率/需求）→ asin_list（头部商品，按父体去重）
 * → 归一化 → 五维评分 → 报告落盘。
 */
export async function selectCategory({ providers, dataDir, outputRoot, provider = 'sellersprite', marketplace = 'US', category, nodeIdPath, limit = 50, month, unitCost = null, signal } = {}) {
  const usage = { calls: 0, byTool: {}, errors: [] };
  const warnings = [];
  const t0 = Date.now();

  const callTool = async (tool, args) => {
    const started = Date.now();
    usage.calls += 1;
    usage.byTool[tool] = (usage.byTool[tool] || 0) + 1;
    try {
      const payload = await providers.call(provider, tool, args, { signal });
      usage.byTool[tool + ':ms'] = (usage.byTool[tool + ':ms'] || 0) + (Date.now() - started);
      return assertOk(payload, tool);
    } catch (error) {
      usage.errors.push({ tool, message: String(error && error.message ? error.message : error) });
      throw error;
    }
  };

  if (!category && !nodeIdPath) {
    const err = new Error('缺少参数：请提供 category（类目关键词，如 "Cell Phones"）或 nodeIdPath（类目节点路径）');
    err.code = 'INVALID_ARGS';
    throw err;
  }

  // 1) 节点解析（v2: category_search 返回完整冒号路径）
  const resolved = await resolveCategoryNodeV2({ call: callTool, marketplace, keyword: category, nodeIdPath });
  const resolvedPath = resolved.resolvedPath;
  const resolvedLabel = resolved.resolvedLabel || category || resolvedPath;
  const candidates = resolved.candidates;
  if (String(resolvedPath).split(':').length < 2) warnings.push('当前 nodeIdPath 层级较浅，根节点统计可能全 0，建议下钻到叶子类目');

  // 2) 类目取数（v2 一次拿齐：大盘 + 9 类分布 + 品牌 TopN + 头部商品）
  const collected = await collectCategoryV2({
    call: callTool,
    marketplace,
    nodeIdPath: resolvedPath,
    label: resolvedLabel,
    limit: Number(limit) || 50,
    month,
    warnings,
  });
  const { nodeRow, distributions, products, meta } = collected;
  if (!products.length) warnings.push('头部商品明细为空（asin_list），TopN 竞品与集中度只能依赖品牌 TopN 样本');

  // 3) 归一化
  const effectiveMonth = meta.dataMonth || (month ? String(month) : '');
  if (month && effectiveMonth && String(month) !== effectiveMonth) {
    warnings.push('请求月份 ' + month + '，实际返回 ' + effectiveMonth + '（服务端按最新可用归档月返回）');
  }
  const market = buildMarket({
    provider,
    marketplace,
    month: effectiveMonth,
    nodeIdPath: resolvedPath,
    label: resolvedLabel,
    nodeRow,
    distributions,
    products,
    fetchedAt: new Date().toISOString(),
    warnings,
  });
  market.dataMonth = effectiveMonth || null;
  market.periodStart = meta.periodStart || null;
  market.periodEnd = meta.periodEnd || null;
  market.trendMetrics = meta.trendMetrics || [];
  market.v2 = {
    tools: ['category_search', 'category_report_detail', 'category_trend', 'category_top_list', 'category_demand_report', 'asin_list'],
    report: meta.report,
    demand: meta.demand || null,
  };
  market.demand = meta.demand || null;
  market.rawMarketItems = [meta.report].filter(Boolean);

  const score = scoreMarket(market, { unitCost });
  if (unitCost === null || unitCost === undefined) warnings.push('未提供采购成本（unitCost），利润维度按价格带估算，仅供初筛；接入 1688 成本后请重跑');

  // 6) 落盘
  const generatedAt = new Date().toISOString();
  const run = await createRun({ rootDir: outputRoot, kind: 'category', title: resolvedLabel || category || resolvedPath, site: marketplace, label: slug(resolvedLabel || category || 'market'), registryDir: dataDir });
  const reportMd = renderCategoryReport({ market, score, site: marketplace, generatedAt, warnings });
  const manifest = {
    runId: run.runId,
    kind: 'category',
    title: resolvedLabel || category || resolvedPath,
    site: marketplace,
    marketplace,
    provider,
    nodeIdPath: resolvedPath,
    month: month || '',
    params: { category: category || '', limit: Number(limit) || 50, unitCost: unitCost ?? null },
    usage: { ...usage, totalMs: Date.now() - t0 },
    fetchedAt: market.fetchedAt,
    createdAt: generatedAt,
    warnings,
    score: { total: score.total, max: score.max, normalized: score.normalized, grade: score.grade },
  };
  const tables = {
    'tables/market.csv': toCsv([{ metric: '月销量', value: market.totals.units }, { metric: '月销额', value: market.totals.revenue }, { metric: '在售商品数', value: market.totals.products }, { metric: '均价', value: market.avgs.price }, { metric: 'Top3 品牌集中度', value: market.concentration.top3BrandCrn }], ['metric', 'value']),
    'tables/brands.csv': toCsv(flattenRows('brand', market.distributions.brand), ['kind', 'brand', 'products', 'units', 'revenue', 'unitsRatio', 'rating', 'avgPrice']),
    'tables/price_bands.csv': toCsv(flattenRows('price', market.distributions.price), ['kind', 'label', 'products', 'units', 'revenue', 'unitsRatio']),
    'tables/top_products.csv': toCsv(market.products, ['asin', 'title', 'price', 'rating', 'reviews', 'brand', 'monthlySales', 'monthlyRevenue']),
  };
  const artifacts = await writeArtifacts(run, {
    'manifest.json': manifest,
    'market.json': market,
    'scores.json': renderScoresJson(score),
    'report.md': reportMd,
    'dashboard.html': renderDashboardHtml({ market, score, generatedAt }),
    ...tables,
  });

  return {
    ok: true,
    stage: 'completed',
    runId: run.runId,
    dir: run.dir,
    site: marketplace,
    provider,
    label: market.label,
    nodeIdPath: resolvedPath,
    candidates,
    score: { total: score.total, max: score.max, normalized: score.normalized, grade: score.grade, dimensions: score.dimensions, notes: score.notes },
    market: {
      totals: market.totals,
      avgs: market.avgs,
      concentration: market.concentration,
      structure: market.structure,
      newRatio: market.newRatio,
    },
    artifacts,
    warnings,
    usage: { calls: usage.calls, errors: usage.errors.length, totalMs: Date.now() - t0 },
    reportPath: run.dir + '/report.md',
  };
}
