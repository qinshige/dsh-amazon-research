import test from 'node:test';
import assert from 'node:assert/strict';
import { collectCategoryV2, mapAsinRows, newRatioFromShelfTime, resolveCategoryNodeV2, TREND_METRICS } from '../host/providers/sellersprite-v2.js';

/** 最小 v2 响应桩：只覆盖适配层读到的字段 */
function makeCall(overrides = {}) {
  const calls = [];
  const call = async (tool, args) => {
    calls.push({ tool, args });
    if (overrides[tool]) return overrides[tool](args);
    if (tool === 'category_search') return { items: [{ categoryId: '1:2:3', name: 'Node A', productCount: 10 }, { categoryId: '1:2:4', name: 'Node B', productCount: 900 }] };
    if (tool === 'category_report_detail') return { productCount: 900, totalSales: 100000, totalRevenue: 2000000, avgPrice: 20, avgSales: 111, avgRevenue: 2222 };
    if (tool === 'category_trend') return { dataMonth: '202610', metrics: [] };
    if (tool === 'category_top_list') return { items: [] };
    if (tool === 'category_demand_report') return { ratioComparison: { returnRatio: 9.68 } };
    if (tool === 'asin_list') return { items: [] };
    throw new Error('unexpected tool ' + tool);
  };
  return { call, calls };
}

test('resolveCategoryNodeV2 优先选商品数最多的完整路径节点', async () => {
  const { call, calls } = makeCall();
  const node = await resolveCategoryNodeV2({ call, marketplace: 'US', keyword: 'drawer slides' });
  assert.equal(calls[0].tool, 'category_search');
  assert.equal(node.resolvedPath, '1:2:4');
  assert.equal(node.candidates.length, 2);
  // 显式 nodeIdPath 时不查接口
  const { call: call2, calls: calls2 } = makeCall();
  const pinned = await resolveCategoryNodeV2({ call: call2, marketplace: 'US', nodeIdPath: '9:9:9' });
  assert.equal(pinned.resolvedPath, '9:9:9');
  assert.equal(calls2.length, 0);
});

test('resolveCategoryNodeV2 无完整路径时报 NODE_NOT_FOUND', async () => {
  const { call } = makeCall({ category_search: () => ({ items: [{ categoryId: 'abc', name: 'root' }] }) });
  await assert.rejects(() => resolveCategoryNodeV2({ call, marketplace: 'US', keyword: 'x' }), (e) => e.code === 'NODE_NOT_FOUND');
});

test('newRatioFromShelfTime 把区间桶累加成 1/3/6/12 个月', () => {
  const trend = { metrics: [{ metric: 'shelfTime', buckets: [{ label: '1个月', productShare: 0.02 }, { label: '3个月', productShare: 0.03 }, { label: '半年', productShare: 0.02 }, { label: '1年', productShare: 0.1 }] }] };
  const r = newRatioFromShelfTime(trend);
  assert.equal(r.l1, 0.02);
  assert.ok(Math.abs(r.l3 - 0.05) < 1e-9);
  assert.ok(Math.abs(r.l6 - 0.07) < 1e-9);
  assert.ok(Math.abs(r.l12 - 0.17) < 1e-9);
  assert.equal(newRatioFromShelfTime({ metrics: [] }).l1, null);
});

test('mapAsinRows 解析父体、代表口径与上架天数', () => {
  const rows = mapAsinRows({ items: [{ asin: 'B01', title: 't', price: 10, rating: 4.5, reviewCount: 12, brand: 'X', sellerName: 'S', monthlySales: 30, monthlyRevenue: 300, availableDate: '2026-11-04', parent: 'B00P', monthlySalesScope: 'representative_variant' }] });
  assert.equal(rows[0].parentAsin, 'B00P');
  assert.equal(rows[0].salesScope, 'representative_variant');
  assert.equal(rows[0].units, 30);
  assert.ok(rows[0].listingDays >= 0);
});

test('collectCategoryV2 汇总大盘/分布/品牌/退货率，并按父体去重', async () => {
  const warnings = [];
  const { call, calls } = makeCall({
    category_report_detail: () => ({
      productCount: 900, totalSales: 100000, totalRevenue: 2000000, avgPrice: 20, avgSales: 111, avgRevenue: 2222, avgBsr: 5000, avgRating: 4.3, avgReviews: 300,
    }),
    category_trend: () => ({
      dataMonth: '202610',
      periodStart: '2026-10-05',
      periodEnd: '2026-11-04',
      metrics: [
        { metric: 'industrySales', buckets: [{ key: '202610', label: '202610', sales: 90000, revenue: 1800000 }] },
        { metric: 'price', buckets: [{ label: '0-10', products: 10, sales: 1000, revenue: 5000, salesShare: 0.01, productShare: 0.02 }] },
        { metric: 'shelfTime', buckets: [{ label: '1个月', productShare: 0.1 }] },
        { metric: 'sellerType', buckets: [{ label: 'FBA', productShare: 0.8 }, { label: 'FBM', productShare: 0.2 }] },
      ],
    }),
    category_top_list: () => ({ items: [{ brand: 'A', products: 3, sales: 100, revenue: 1000, revenueShare: 0.4 }, { brand: 'B', products: 2, sales: 50, revenue: 500, revenueShare: 0.2 }] }),
    category_demand_report: () => ({ days: 365, ratioComparison: { returnRatio: 9.68, searchToPurchaseRatio: 11 }, goodsTrendItems: [{ date: '2026-10-01', glanceViews: 100, unitSold: 50 }], popularKeywordItems: [{ keyword: 'kw', searchVolume: 10 }] }),
    asin_list: () => ({
      items: [
        { asin: 'B01', parent: 'B00P', monthlySales: 5000, monthlyRevenue: 50000, monthlySalesScope: 'representative_variant', brand: 'A' },
        { asin: 'B02', parent: 'B00P', monthlySales: 5000, monthlyRevenue: 50000, monthlySalesScope: 'representative_variant', brand: 'A' },
        { asin: 'B03', parent: 'B00Q', monthlySales: 2000, monthlyRevenue: 20000, monthlySalesScope: 'representative_variant', brand: 'B' },
      ],
    }),
  });
  const out = await collectCategoryV2({ call, marketplace: 'US', nodeIdPath: '1:2:3', label: 'Demo', limit: 20, warnings });

  // 显式传 nodeIdPath 时不查 category_search：report/trend/top_list/demand/asin_list 共 5 次
  assert.equal(calls.length, 5);
  assert.deepEqual(calls.map((c) => c.tool), ['category_report_detail', 'category_trend', 'category_top_list', 'category_demand_report', 'asin_list']);
  assert.equal(calls.find((c) => c.tool === 'category_trend').args.metrics.length, TREND_METRICS.length);
  assert.equal(calls.find((c) => c.tool === 'asin_list').args.bestSellingVariant, true);

  // 父体去重：B00P 两行只留一行
  assert.equal(out.products.length, 2);
  assert.equal(out.products[0].units, 5000);
  assert.ok(warnings.some((w) => w.includes('按父体去重')));

  // Top3 商品集中度按父体代表销量 / 类目总销量
  assert.ok(Math.abs(out.nodeRow.top3ProductCrn - 0.07) < 1e-9);

  assert.equal(out.nodeRow.returnRatio, 9.68);
  assert.equal(out.nodeRow.fbaProportion, 80);
  assert.equal(out.nodeRow.l1NewRatio, 0.1);
  assert.ok(Math.abs(out.nodeRow.top3BrandCrn - 0.6) < 1e-9);
  assert.equal(out.distributions.brandCoverage, 'sample');

  assert.equal(out.distributions.price.items.length, 1);
  assert.equal(out.meta.dataMonth, '202610');
  assert.equal(out.meta.demand.topKeywords[0].keyword, 'kw');
});

test('collectCategoryV2 指定月份失败时回退近 30 天并通知', async () => {
  const warnings = [];
  let attempt = 0;
  const { call } = makeCall({
    category_report_detail: (args) => {
      attempt += 1;
      if (args.currentMonth) throw new Error('月份未归档');
      return { productCount: 10, totalSales: 100 };
    },
    category_trend: () => ({ dataMonth: '202610', metrics: [] }),
  });
  const out = await collectCategoryV2({ call, marketplace: 'US', nodeIdPath: '1:2:3', label: 'Demo', month: '202599', warnings });
  assert.equal(attempt, 2);
  assert.ok(warnings.some((w) => w.includes('回退近 30 天')));
  assert.equal(out.nodeRow.totalProducts, 10);
});

test('collectCategoryV2 退货率缺失时降级为未知并留 warning', async () => {
  const warnings = [];
  const { call } = makeCall({
    category_demand_report: () => { throw new Error('no data'); },
  });
  const out = await collectCategoryV2({ call, marketplace: 'US', nodeIdPath: '1:2:3', label: 'Demo', warnings });
  assert.equal(out.nodeRow.returnRatio, null);
  assert.ok(warnings.some((w) => w.includes('退货率未取到')));
});
