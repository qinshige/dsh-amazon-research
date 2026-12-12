import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FREIGHT_PROFILES,
  getFreightRules,
  volumeWeightKg,
  chargeableWeightKg,
  firstMileFeeCNY,
  oversizeConditions,
  oversizeFeeCNY,
  storageFeeCNY,
  insuranceFeeCNY,
  fbtLabelFeeCNY,
  freightRulesNote,
} from '../host/sourcing/freight-rules.js';
import { landedCost } from '../host/sourcing/cost-model.js';

const R = () => getFreightRules('xiongda-meisen');

test('规则库：雄达美森规则与知识库原文一致', () => {
  const p = R();
  assert.equal(p.minChargeKgPerShipment, 12);
  assert.equal(p.volumeDivisor, 6000);
  assert.equal(p.boxMaxKg, 22.5);
  assert.equal(p.oversizeFeeCNYPerCondition, 180);
  assert.equal(p.ddp, true);
  assert.deepEqual(p.oversizeConditions.map((c) => c.id), [
    'longestSideGt120Cm',
    'secondSideGt75Cm',
    'girthGt265Cm',
  ]);
  assert.equal(p.storage.freeDays, 7);
  assert.equal(p.insurance.commercialRate, 0.003);
  assert.equal(p.fbtLabel.printFeeCNY, 1.5);
  assert.equal(p.fbtLabel.perBox, 2);
  assert.equal(p.skid.minKgPerPallet, 800);
  assert.match(p.rulesSource, /雄达/);
});

test('体积重 = 长×宽×高 ÷ 6000，缺尺寸返回 null', () => {
  assert.equal(volumeWeightKg({ lengthCm: 40, widthCm: 30, heightCm: 20 }), 4);
  assert.equal(volumeWeightKg({ lengthCm: 120, widthCm: 60, heightCm: 50 }), 60);
  assert.equal(volumeWeightKg({ lengthCm: 40, widthCm: 30 }), null);
  assert.equal(volumeWeightKg(null), null);
});

test('计费重 = max(实际重量, 体积重)，都缺返回 null', () => {
  assert.equal(chargeableWeightKg({ actualWeightKg: 3, dims: { lengthCm: 40, widthCm: 30, heightCm: 20 } }), 4);
  assert.equal(chargeableWeightKg({ actualWeightKg: 9 }), 9);
  assert.equal(chargeableWeightKg({ dims: { lengthCm: 40, widthCm: 30, heightCm: 20 } }), 4);
  assert.equal(chargeableWeightKg({}), null);
});

test('头程费用：不足 12kg 按最低计费，按发货件数摊到单件', () => {
  const r = firstMileFeeCNY({ perKgCNY: 12, actualWeightKg: 10, shipmentUnits: 10 });
  assert.equal(r.billableKg, 12);
  assert.equal(r.minChargeApplied, true);
  assert.equal(r.feeCNY, 144);
  assert.equal(r.perUnitCNY, 14.4);
  assert.match(r.note, /最低计费/);
  const big = firstMileFeeCNY({ perKgCNY: 12, actualWeightKg: 30, shipmentUnits: 1 });
  assert.equal(big.billableKg, 30);
  assert.equal(big.minChargeApplied, false);
  assert.equal(big.feeCNY, 360);
  const vol = firstMileFeeCNY({ perKgCNY: 12, actualWeightKg: 2, dims: { lengthCm: 60, widthCm: 50, heightCm: 40 }, shipmentUnits: 1 });
  assert.equal(vol.billableKg, 20, '体积重 20kg 大于实重 2kg，按体积重计费');
  assert.equal(vol.volumeWeightKg, 20);
});

test('超规纸箱附加费：每条件 180 元，条件重复叠加', () => {
  assert.deepEqual(oversizeConditions({ lengthCm: 50, widthCm: 40, heightCm: 30 }), []);
  assert.equal(oversizeFeeCNY({ lengthCm: 50, widthCm: 40, heightCm: 30 }), 0);
  const tri = oversizeConditions({ lengthCm: 130, widthCm: 80, heightCm: 60 });
  assert.equal(tri.length, 3);
  assert.ok(tri.includes('longestSideGt120Cm'));
  assert.ok(tri.includes('secondSideGt75Cm'));
  assert.ok(tri.includes('girthGt265Cm'));
  assert.equal(oversizeFeeCNY({ lengthCm: 130, widthCm: 80, heightCm: 60 }), 540);
  const one = oversizeConditions({ lengthCm: 130, widthCm: 40, heightCm: 30 });
  assert.deepEqual(one, ['longestSideGt120Cm']);
});

test('国内集货仓储费：前 7 天免费，之后阶梯计费，不足 1 方按 1 方', () => {
  assert.equal(storageFeeCNY({ cubicM: 2, days: 7 }), 0);
  assert.equal(storageFeeCNY({ cubicM: 2, days: 12 }), 20, '2方×2元×5天');
  assert.equal(storageFeeCNY({ cubicM: 2, days: 20 }), 65, '2方×2.5元×13天');
  assert.equal(storageFeeCNY({ cubicM: 2, days: 40 }), 198, '2方×3元×33天');
  assert.equal(storageFeeCNY({ cubicM: 0.4, days: 12 }), 10, '不足1方按1方：1×2×5');
  assert.equal(storageFeeCNY({ cubicM: 2, days: 0 }), 0);
});

test('商业货运险 0.3% 与 FBT 箱唛 1.5 元×2 张×箱数', () => {
  assert.equal(insuranceFeeCNY(10000), 30);
  assert.equal(insuranceFeeCNY(0), 0);
  assert.equal(fbtLabelFeeCNY(3), 9);
  assert.equal(fbtLabelFeeCNY(1), 3);
});

test('规则摘要一句话写进口径行', () => {
  const note = freightRulesNote();
  assert.match(note, /最低计费 12kg\/票/);
  assert.match(note, /÷6000/);
  assert.match(note, /180 元\/条件/);
  assert.match(note, /DDP 包税/);
});

test('landedCost：tiktok-fbt 渠道按雄达美森规则算头程 + 佣金 6% + 达人 10%', () => {
  const result = landedCost({
    priceCNY: 30,
    weightG: 500,
    priceUSD: 20,
    costFx: 6.7,
    channel: 'tiktok-fbt',
    freightRules: { profile: 'xiongda-meisen', shipmentUnits: 100 },
  });
  assert.ok(result, '应产出核算结果');
  // 头程：计费重 0.5kg → 最低 12kg/票 × ¥12 = ¥144 ÷ 100 件 = ¥1.44/件 ≈ $0.2149
  assert.ok(Math.abs(result.firstMileUSD - 6 / 6.7) < 1e-3, '头程应按整票 50kg 计费（500g×100 件）后摊销');
  assert.ok(Math.abs(result.affiliateUSD - 2.0) < 1e-9, '达人佣金 10%');
  assert.ok(Math.abs(result.referralUSD - 1.2) < 1e-9, '平台佣金 6%');
  assert.ok(result.fbaFeeUSD > 0, 'FBT 尾程按尺寸分段估算');
  assert.equal(result.channel, 'tiktok-fbt');
  assert.match(result.channelLabel, /TikTok/);
  const cost = result.purchaseUSD + result.firstMileUSD + result.fbaFeeUSD
    + result.referralUSD + result.affiliateUSD + result.adUSD + result.returnUSD;
  assert.ok(Math.abs(result.totalCostUSD - cost) < 0.01, '总成本含达人佣金与头程规则费用');
  assert.ok(result.netMargin > 0.10, '该示例净利率应为正（500g 落 1–2lb 档 $5.71 实测费率后约 13.6%，低于 25% 红线——真实 FBT 费率让低客单重货更难做）');
  assert.ok(result.notes.some((n) => n.includes('头程计费规则') && n.includes('50kg')), 'notes 应按整票 50kg 写明计费过程');
  assert.ok(result.notes.some((n) => n.includes('达人佣金')), 'notes 应写明达人佣金口径');
});

test('landedCost：超规纸箱附加费摊销计入总成本', () => {
  const base = {
    priceCNY: 30,
    weightG: 500,
    priceUSD: 20,
    costFx: 6.7,
    channel: 'tiktok-fbt',
    freightRules: { profile: 'xiongda-meisen', shipmentUnits: 100 },
    oversizeFeeUSD: 5.4,
  };
  const result = landedCost(base);
  assert.ok(result.notes.some((n) => n.includes('超规')), 'notes 应提示超规纸箱附加费');
  const noOversize = landedCost({ ...base, oversizeFeeUSD: undefined });
  assert.ok(Math.abs(result.totalCostUSD - noOversize.totalCostUSD - 5.4) < 0.01, '超规费应逐件计入');
});

test('landedCost：整票不足 12kg 时按最低计费（轻小件试单口径）', () => {
  const result = landedCost({
    priceCNY: 0.24,
    weightG: 15,
    priceUSD: 17.98,
    costFx: 6.7,
    channel: 'tiktok-fbt',
    freightRules: { profile: 'xiongda-meisen', shipmentUnits: 100 },
  });
  assert.ok(Math.abs(result.firstMileUSD - 1.44 / 6.7) < 1e-3, '整票 1.5kg 不足 12kg 按最低计，摊到 100 件');
  assert.ok(result.notes.some((n) => n.includes('不足最低计费')), 'notes 应提示按最低 12kg 计费');
});

test('landedCost：tiktok-fbt 支持 affiliateRate 覆盖（达人佣金可调）', () => {
  const result = landedCost({
    priceCNY: 30,
    weightG: 500,
    priceUSD: 20,
    costFx: 6.7,
    channel: 'tiktok-fbt',
    affiliateRate: 0.15,
    freightRules: { profile: 'xiongda-meisen', shipmentUnits: 100 },
  });
  assert.ok(Math.abs(result.affiliateUSD - 3.0) < 1e-9, '达人佣金按 15% 覆盖');
  assert.equal(result.params.affiliateRate, 0.15);
});

test('FBT 尾程按美区 2026 实测费率档（不再代理 FBA 费率）', () => {
  // ≤4oz $4.28 / 4–8oz $4.52 / 8–12oz $4.70 / 1–2lb $5.71；>2lb 表未列按下限估且 mustVerify
  const small = landedCost({ priceCNY: 30, priceUSD: 20, weightG: 40, costFx: 6.7, channel: 'tiktok-fbt', dims: { lengthCm: 15, widthCm: 10, heightCm: 2 } });
  assert.ok(Math.abs(small.fbaFeeUSD - 4.28) < 1e-9, '40g（1.4oz）落 ≤4oz 档 $4.28');
  const mid = landedCost({ priceCNY: 30, priceUSD: 20, weightG: 305, costFx: 6.7, channel: 'tiktok-fbt', dims: { lengthCm: 61, widthCm: 3.8, heightCm: 3.8 } });
  assert.ok(Math.abs(mid.fbaFeeUSD - 4.7) < 1e-9, '305g（10.8oz）落 8–12oz 档 $4.70');
  const lb = landedCost({ priceCNY: 30, priceUSD: 20, weightG: 900, costFx: 6.7, channel: 'tiktok-fbt', dims: { lengthCm: 30, widthCm: 20, heightCm: 10 } });
  assert.ok(Math.abs(lb.fbaFeeUSD - 5.71) < 1e-9, '900g（1.9lb）落 1–2lb 档 $5.71');
  const big = landedCost({ priceCNY: 200, priceUSD: 60, weightG: 2940, costFx: 6.7, channel: 'tiktok-fbt', dims: { lengthCm: 50, widthCm: 30, heightCm: 20 } });
  assert.ok(Math.abs(big.fbaFeeUSD - 5.71) < 1e-9, '2940g（>2lb）按 1–2lb 档下限估 $5.71');
  assert.ok(big.notes.some((n) => n.includes('下限估')), 'notes 应提示 >2lb 按下限估');
});
