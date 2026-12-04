import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createTools } from '../host/tools.js';

const AMAZON_SITES = ['US', 'UK', 'DE', 'FR', 'IT', 'ES', 'CA', 'JP', 'MX', 'AU', 'IN', 'AE', 'BR'];

async function fixture(t, config = { marketplace: 'US', provider: 'sellersprite' }) {
  const dir = await mkdtemp(join(tmpdir(), 'market-routing-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'config.json'), JSON.stringify({ ...config, platform: 'amazon', outputRoot: join(dir, 'runs') }));
  const calls = [];
  const providers = {
    list: () => [{ id: 'sellersprite', label: 'Sellersprite' }, { id: 'sellersprite-web', label: 'Amazon Web' }, { id: 'sorftime', label: 'Sorftime' }],
    status: async (id) => ({ id, ok: true, configured: true }),
    call: async (id, tool, args) => { calls.push({ id, tool, args }); return { ok: true }; },
  };
  const tools = Object.fromEntries(createTools({ ctx: {}, dataDir: dir, secrets: null, providers, version: 'test' }).map((tool) => [tool.name, tool]));
  return { dir, tools, calls };
}

test('插件只注册 Amazon 工具，Saudi/Trendyol 工具已移除', async (t) => {
  const { tools } = await fixture(t);
  assert.deepEqual(Object.keys(tools).sort(), ['mcp_call', 'research_category_select', 'research_page', 'research_product_select', 'research_provider_status', 'research_runs', 'research_unit_cost']);
  assert.equal(tools.research_saudi_discovery, undefined);
  assert.equal(tools.research_saudi_source, undefined);
  assert.equal(tools.research_market_macro, undefined);
});

test('品类工具平台固定 amazon、站点只列 Amazon，Trendyol/SA 参数一律拒绝', async (t) => {
  const { tools } = await fixture(t);
  const props = tools.research_category_select.parameters.properties;
  assert.deepEqual(props.platform.enum, ['amazon']);
  assert.deepEqual(props.marketplace.enum, AMAZON_SITES);
  assert.deepEqual(props.provider.enum, ['sellersprite', 'sellersprite-web']);
  assert.equal(props.pages, undefined, 'Trendyol 专属的分页参数应移除');
  assert.equal(props.detailTopN, undefined);
  const rejected = await tools.research_category_select.execute({ platform: 'trendyol', category: 'x' });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.error.code, 'UNSUPPORTED_PLATFORM');
  for (const args of [{ marketplace: 'SA' }, { marketplace: 'TR' }, { marketplace: 'NL' }]) {
    const result = await tools.research_category_select.execute({ category: 'x', ...args });
    assert.equal(result.ok, false, JSON.stringify(args));
    assert.equal(result.error.code, 'INVALID_SITE');
  }
});

test('单品工具不接受 platform / candidates 等沙特模板参数', async (t) => {
  const { tools } = await fixture(t);
  const props = tools.research_product_select.parameters.properties;
  assert.equal(props.platform, undefined);
  assert.equal(props.candidates, undefined);
  for (const args of [{ action: 'plan', platform: 'trendyol' }, { action: 'screen', candidates: [] }, { action: 'screen' }]) {
    const result = await tools.research_product_select.execute(args);
    assert.equal(result.ok, false, JSON.stringify(args));
  }
});

test('mcp_call 只转发 Amazon 载荷，schema 不接受平台/站点参数', async (t) => {
  const { tools, calls } = await fixture(t);
  const params = tools.mcp_call.parameters;
  assert.deepEqual(Object.keys(params.properties).sort(), ['args', 'provider', 'saveToFile', 'tool']);
  assert.equal(params.additionalProperties, false, '多余参数（platform / marketplace）在 schema 层就应被拒绝');
  assert.deepEqual(params.properties.provider.enum, ['sellersprite', 'sorftime']);
  const saudi = await tools.mcp_call.execute({ provider: 'sellersprite', tool: 'asin_detail', args: { marketplace: 'SA', asin: 'x' } });
  assert.equal(saudi.ok, false);
  assert.equal(saudi.error.code, 'UNSUPPORTED_MARKET');
  const saudiUrl = await tools.mcp_call.execute({ provider: 'sellersprite', tool: 'asin_detail', args: { url: 'https://www.amazon.sa/dp/B0TEST12345' } });
  assert.equal(saudiUrl.ok, false);
  const base = { provider: 'sellersprite', tool: 'asin_detail', args: { marketplace: 'US', asins: ['B0TEST12345'] }, saveToFile: false };
  const ok = await tools.mcp_call.execute(base);
  assert.equal(ok.ok, true);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, base.args);
});

test('research_page 描述不再提 Trendyol', async (t) => {
  const { tools } = await fixture(t);
  assert.doesNotMatch(tools.research_page.description, /Trendyol/i);
  assert.match(tools.research_page.description, /Amazon/);
});
