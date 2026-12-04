import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { selectCategory } from '../host/category.js';

/** 模拟卖家精灵 MCP v2 返回：形状按 2026-12 实测响应构造（category_search/report_detail/trend/top_list/asin_list） */
function makeProviders() {
  const calls = [];
  return {
    calls,
    async call(provider, tool, args) {
      calls.push({ provider, tool, args });
      if (tool === 'category_search') {
        return { items: [{ categoryId: '11091801:11974521:8882489011', name: 'Cell Phones & Accessories:Cell Phones', productCount: 8885 }], page: { cursor: 0, hasMore: false, size: 100 } };
      }
      if (tool === 'category_report_detail') {
        return {
          productCount: 8885,
          totalUnits: 120000,
          totalSales: 120000,
          totalRevenue: 9000000,
          avgPrice: 75,
          avgSales: 1200,
          avgRevenue: 90000,
          avgRating: 4.2,
          avgReviews: 850,
          avgBsr: 5000,
          brandConcentration: 0.62,
          sellerConcentration: 0.28,
          newCount: 12,
          newSalesRatio: 0.03,
          name: 'Cell Phones',
          dataMonth: null,
          periodStart: '2026-11-05',
          periodEnd: '2026-12-04',
        };
      }
      if (tool === 'category_trend') {
        return {
          dataMonth: '202610',
          metrics: [
            { metric: 'industrySales', buckets: [{ key: '202609', label: '202609', sales: 110000, revenue: 8300000 }, { key: '202610', label: '202610', sales: 120000, revenue: 9000000 }] },
            { metric: 'price', buckets: [{ label: '0-150', products: 300, sales: 40000, revenue: 3000000, salesShare: 0.3333, productShare: 0.3 }] },
            { metric: 'ratingValue', buckets: [{ label: '4.0-4.3', products: 400, sales: 60000, salesShare: 0.5, productShare: 0.4 }] },
            { metric: 'ratingsCount', buckets: [{ label: '1-50', products: 500, sales: 50000, salesShare: 0.42, productShare: 0.45 }] },
            { metric: 'shelfTime', buckets: [{ label: '1个月', productShare: 0.03 }, { label: '3个月', productShare: 0.03 }, { label: '半年', productShare: 0.04 }, { label: '1年', productShare: 0.08 }] },
            { metric: 'sellerType', buckets: [{ label: 'FBA', productShare: 0.95 }, { label: 'FBM', productShare: 0.05 }] },
            { metric: 'sellerNation', buckets: [{ label: '中国', productShare: 0.6, salesShare: 0.67 }] },
            { metric: 'apVideo', buckets: [{ label: '有A+有视频', productShare: 0.5 }, { label: '无A+无视频', productShare: 0.5 }] },
          ],
          periodStart: '2026-11-05',
          periodEnd: '2026-12-04',
        };
      }
      if (tool === 'category_top_list') {
        return {
          dataMonth: '202610',
          dimension: args && args.dimension,
          items: [
            { brand: 'Apple', products: 120, sales: 42000, revenue: 38000000, revenueShare: 0.35, salesShare: 0.35, newProducts: 4, avgPrice: 900, rating: 4.5, reviews: 8000 },
            { brand: 'Samsung', products: 90, sales: 32000, revenue: 16000000, revenueShare: 0.2667, salesShare: 0.2667, newProducts: 6, avgPrice: 500, rating: 4.3, reviews: 5000 },
            { brand: 'Motorola', products: 60, sales: 18000, revenue: 3600000, revenueShare: 0.15, salesShare: 0.15, newProducts: 3, avgPrice: 200, rating: 4.1, reviews: 3000 },
          ],
        };
      }
      if (tool === 'category_demand_report') {
        return {
          asinCount: 12000,
          days: 365,
          dataStatus: 'OK',
          ratioComparison: { returnRatio: 9.68, avgReturnRatio: 9.5, searchToPurchaseRatio: 11.27 },
          goodsTrendItems: [{ date: '2026-10-01', glanceViews: 1495537, unitSold: 63900 }],
          popularKeywordItems: [{ keyword: 'cell phone', searchVolume: 1200000 }],
          lastUpdatedTime: '2026-11-20T16:00:00Z',
        };
      }
      if (tool === 'asin_list') {
        return {
          items: [
            { asin: 'B0001', title: 'Phone A', price: 299, rating: 4.4, reviewCount: 1200, brand: 'Apple', sellerName: 'Apple Store', monthlySales: 9000, monthlyRevenue: 2691000, availableDate: '2021-03-01' },
            { asin: 'B0002', title: 'Phone B', price: 199, rating: 4.1, reviewCount: 800, brand: 'Samsung', sellerName: 'Samsung US', monthlySales: 6000, monthlyRevenue: 1194000, availableDate: '2022-06-15' },
          ],
          page: { cursor: 0, hasMore: false, size: 20 },
        };
      }
      throw new Error('未预期的工具: ' + tool);
    },
  };
}

test('selectCategory 完成取数、评分与报告落盘', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsr-cat-'));
  try {
    const providers = makeProviders();
    const result = await selectCategory({
      providers,
      dataDir: root,
      outputRoot: root,
      provider: 'sellersprite',
      marketplace: 'US',
      category: 'Cell Phones',
      limit: 20,
      unitCost: 30,
    });
    assert.equal(result.ok, true);
    assert.equal(result.stage, 'completed');
    assert.ok(result.runId);
    assert.equal(result.score.max, 92);
    assert.ok(result.score.total > 0 && result.score.total <= 92);
    assert.ok(result.artifacts.some((a) => a.name === 'report.md'));
    assert.ok(result.artifacts.some((a) => a.name === 'scores.json'));

    const report = await readFile(join(result.dir, 'report.md'), 'utf8');
    assert.match(report, /结论|评级|评分/);
    const scores = JSON.parse(await readFile(join(result.dir, 'scores.json'), 'utf8'));
    assert.equal(scores.max, 92);
    assert.ok(Array.isArray(scores.dimensions) && scores.dimensions.length === 5);

    const tools = providers.calls.map((c) => c.tool);
    assert.ok(tools.includes('category_search'));
    assert.ok(tools.includes('category_report_detail'));
    assert.ok(tools.includes('category_trend'));
    assert.ok(tools.includes('category_top_list'));
    assert.ok(tools.includes('asin_list'));
    assert.ok(tools.includes('category_demand_report'));
    assert.equal(result.usage.calls, 6);
    assert.equal(result.market.structure.returnRatio, 9.68);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('selectCategory 缺参数时报 INVALID_ARGS', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsr-cat-'));
  try {
    await assert.rejects(
      () => selectCategory({ providers: makeProviders(), dataDir: root, outputRoot: root }),
      (error) => error.code === 'INVALID_ARGS',
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
