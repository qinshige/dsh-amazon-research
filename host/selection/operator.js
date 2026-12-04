/*
 * 老运营决策层：不重复十维打分，而是回答「现在能走到哪一步、下一笔钱能不能花」。
 * 所有缺失证据都保持 unknown；门槛不会把“有机会”误写成“已批准采购”。
 */

function n(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string') return null;
  const text = value.trim().replace(/[,$¥\s]/g, '').replace(/%$/, '');
  if (!text || /^(na|n\/a|none|-|—|未知|未取到|tbd)$/i.test(text)) return null;
  const parsed = Number(text);
  return Number.isFinite(parsed) ? parsed : null;
}

function s(value) {
  if (value === null || value === undefined) return '';
  const text = String(value).trim();
  return /^(na|n\/a|none|-|—|未知|未取到|tbd)$/i.test(text) ? '' : text;
}

function ratio(value) {
  const parsed = n(value);
  if (parsed === null) return null;
  return parsed > 1.5 ? parsed / 100 : parsed;
}

function first(row, aliases) {
  for (const key of aliases) {
    if (row && Object.prototype.hasOwnProperty.call(row, key)) {
      const value = row[key];
      if (value !== '' && value !== null && value !== undefined) return value;
    }
  }
  return null;
}

/**
 * 文本状态解析：pass / fail / pending / null。
 *
 * 关键区分：「未完成 / 待测试」是**还没做**（未知，暂停），不是**做失败了**（失败，停止）。
 * 两者混在一起会把「还没打样」误报成「样品不合格」，让人以为产品被否决。
 */
function textState(value) {
  const text = s(value);
  if (!text) return null;
  if (/未完成|未做|待做|待测试|尚未|未开始|pending|in progress/i.test(text)) return 'pending';
  // 先判否定词；“未通过/不合格”都包含正向词根，顺序反了会误放行。
  if (/失败|不合格|有风险|侵权|缺失|未通过|未核|fail|blocked|reject/i.test(text)) return 'fail';
  if (/通过|合格|完成|已核|已取得|已提供|已盖章|已签|无风险|无需|不需要|pass|clear|approved|verified/i.test(text)) return 'pass';
  return null;
}

function textPass(value) {
  const state = textState(value);
  if (state === 'pass') return true;
  if (state === 'fail') return false;
  return null;
}

function gate(id, label, checks) {
  const failed = checks.filter((item) => item.status === 'fail');
  const unknown = checks.filter((item) => item.status === 'unknown');
  return {
    id,
    label,
    status: failed.length ? 'fail' : (unknown.length ? 'unknown' : 'pass'),
    checks,
    missing: unknown.map((item) => item.label),
    failures: failed.map((item) => item.label),
  };
}

function check(label, pass, evidence, action) {
  return {
    label,
    status: pass === true ? 'pass' : (pass === false ? 'fail' : 'unknown'),
    evidence: evidence || '—',
    action: action || '',
  };
}

function moneyScenario(name, p, mods) {
  if (!p || !p.priceUSD) return null;
  const price = p.priceUSD * mods.price;
  const purchase = (p.purchaseUSD || 0) * mods.purchase;
  const firstMile = (p.firstMileUSD || 0) * mods.firstMile;
  const fulfillment = (p.fbaFeeUSD || 0) + mods.fulfillmentAdd;
  const referralRate = p.priceUSD > 0 ? (p.referralUSD ?? p.commissionUSD ?? 0) / p.priceUSD : 0;
  const adRate = Math.max(mods.adFloor, p.priceUSD > 0 ? (p.adUSD || 0) / p.priceUSD + mods.adAdd : mods.adFloor);
  const returnRate = Math.max(mods.returnFloor, p.priceUSD > 0 ? (p.returnUSD || 0) / p.priceUSD + mods.returnAdd : mods.returnFloor);
  const referral = price * referralRate;
  const ad = price * adRate;
  const returns = price * returnRate;
  const coupon = price * mods.couponRate;
  const other = (p.otherUSD || 0) + mods.otherAdd;
  // 关税按申报价（≈采购价）随采购价同比例变化；已确认税率才计入，未取到时不假装已知。
  const dutyRate = p.duty && p.duty.missing === false ? (p.duty.rate ?? 0) : 0;
  const duty = purchase * dutyRate;
  const totalCost = purchase + firstMile + fulfillment + referral + ad + returns + coupon + other + duty;
  const netProfit = price - totalCost;
  return {
    id: name,
    label: mods.label,
    assumptions: mods.assumptions + (dutyRate > 0 ? '；含关税 ' + (dutyRate * 100).toFixed(1) + '%' : ''),
    priceUSD: Number(price.toFixed(4)),
    dutyUSD: Number(duty.toFixed(4)),
    purchaseUSD: Number(purchase.toFixed(4)),
    fulfillmentUSD: Number(fulfillment.toFixed(4)),
    referralRate,
    adRate,
    returnRate,
    couponRate: mods.couponRate,
    totalCostUSD: Number(totalCost.toFixed(4)),
    netProfitUSD: Number(netProfit.toFixed(4)),
    netMargin: Number((netProfit / price).toFixed(6)),
  };
}

export function buildStressScenarios(candidate) {
  const p = candidate?.profit;
  // 基线的配送费本身未知（如越过大号标准件）时，三档压力利润都建立在空气上：
  // 宁可不出场景，也不能用 0 配送费凑一个「压力下仍赚钱」的结论。
  if (!p || p.netMargin === null || p.fbaFeeUSD === null || p.fbaFeeUSD === undefined) return [];
  const dutyNote = p.duty && p.duty.missing ? '；未计关税' : '';
  return [
    moneyScenario('optimistic', p, {
      label: '乐观', price: 1, purchase: 0.95, firstMile: 0.95, fulfillmentAdd: 0,
      adFloor: 0.08, adAdd: -0.02, returnFloor: 0.03, returnAdd: -0.01,
      couponRate: 0, otherAdd: 0,
      assumptions: '售价不变；采购/头程各降 5%；广告不低于 8%；退货不低于 3%' + dutyNote,
    }),
    {
      id: 'base',
      label: '基准',
      assumptions: '完全复用主利润表（金额和净利率不二次计算）' + dutyNote,
      priceUSD: p.priceUSD,
      purchaseUSD: p.purchaseUSD,
      fulfillmentUSD: p.fbaFeeUSD,
      referralRate: p.params?.referralRate ?? ((p.referralUSD ?? p.commissionUSD ?? 0) / p.priceUSD),
      adRate: p.params?.adRate ?? ((p.adUSD || 0) / p.priceUSD),
      returnRate: p.params?.returnRate ?? ((p.returnUSD || 0) / p.priceUSD),
      couponRate: 0,
      totalCostUSD: p.totalCostUSD,
      netProfitUSD: p.netProfitUSD,
      netMargin: p.netMargin,
    },
    moneyScenario('stress', p, {
      label: '压力', price: 0.90, purchase: 1.15, firstMile: 1.20, fulfillmentAdd: 0.50,
      adFloor: 0.15, adAdd: 0.05, returnFloor: 0.08, returnAdd: 0.03,
      couponRate: 0.05, otherAdd: 0.20,
      assumptions: '售价降 10%；采购涨 15%；头程涨 20%；履约 +$0.50；广告至少 15%；退货至少 8%；优惠券 5%；其它 +$0.20' + dutyNote,
    }),
  ].filter(Boolean);
}

function buildQcChecks(candidate, raw) {
  const context = [candidate?.name, first(raw, ['差评痛点', 'reviewPainPoints', '痛点']), first(raw, ['精确SKU规格', 'skuSpec', '采购SKU'])]
    .map(s).filter(Boolean).join(' ');
  const checks = [
    '规格一致性：销售单位数量、尺寸、重量、材料与包装逐项核对',
    '抽样外观与功能：记录缺陷数、照片、供应商批次和可追溯标签',
    '包装运输：1 m 多面跌落后复检破损、散件、刮花和功能',
  ];
  if (/胶|粘|adhes|picture hang|strip/i.test(context)) {
    checks.push('粘接：按目标墙面做 24/72 小时静载、冷热循环、移除残胶与墙面损伤测试');
  }
  if (/金属|不锈钢|生锈|rust|steel|hook/i.test(context)) {
    checks.push('金属件：毛刺/锐边、涂层附着、潮湿锈蚀、额定负载与永久变形测试');
  }
  if (/拉链|缝线|织带|腰带|绑带|zipper|seam|strap|bungee/i.test(context)) {
    checks.push('织物/弹性件：拉伸恢复、缝线拉脱、扣具强度与反复开合耐久测试');
  }
  if (/塑料|卡扣|clip|plastic/i.test(context)) {
    checks.push('塑料/卡扣：低温脆裂、反复开合、夹持力衰减与锐边检查');
  }
  if (/滑轨|轨道|抽屉|slide|rail|runner/i.test(context)) {
    checks.push('长条件：1 m 多面跌落与横向受力，确认滑轨不弯、两端不塌');
    checks.push('闭门机构：阻尼回弹/闭合一致性抽检 30 次，记录异响与关不严比例');
  }
  return checks;
}

function buildCashFlow(candidate, raw, targetMonthlyUnits, profile) {
  const p = candidate.profit;
  const purchaseCNY = candidate.inputs?.purchaseCNY;
  if (!p || purchaseCNY === null || purchaseCNY === undefined) return null;
  const costFx = p.costFx || 6.7;
  const dutyRate = p.duty && p.duty.missing === false ? (Number(p.duty.rate) || 0) : 0;
  // 关税在清关时实付，属于预付现金。
  const perUnitPrepaidCNY = purchaseCNY * (1 + dutyRate) + ((p.firstMileUSD || 0) + (p.otherUSD || 0) + (p.adUSD || 0)) * costFx;
  const leadTimeDays = n(first(raw, ['总交期天', '交期天', 'leadTimeDays']));
  const reorderLeadDays = n(first(raw, ['补货周期天', 'reorderLeadDays'])) ?? leadTimeDays;
  const moq = n(first(raw, ['MOQ', '最小起订量', 'moq']));
  const monthlyUnits = n(first(raw, ['目标月销', 'targetMonthlyUnits'])) ?? targetMonthlyUnits ?? profile?.targetMonthlyUnits ?? 100;
  const dailyUnits = monthlyUnits / 30;
  const reorderPoint = reorderLeadDays === null ? null : Math.ceil(dailyUnits * reorderLeadDays * 1.3);
  const ranges = [50, 100].map((units) => ({
    units,
    prepaidCapitalCNY: Number((perUnitPrepaidCNY * units).toFixed(2)),
    inventoryDaysAtTarget: Number((units / dailyUnits).toFixed(1)),
  }));
  return {
    definition: '预付现金=货款+关税+入仓头程+其它逐件费用+首批广告金；不把成交后扣的 FBA 配送费算成预付库存资金',
    monthlyUnits,
    leadTimeDays,
    reorderLeadDays,
    reorderPoint,
    moq,
    ranges,
    risks: [
      leadTimeDays === null ? '交期未知：不能给出可靠补货点' : null,
      moq === null ? 'MOQ 未核实：现金占用可能被供应商起订量抬高' : null,
      reorderPoint !== null && reorderPoint > 100 ? '按目标月销和交期，补货点高于 100 件；首批 50–100 件可能在验证完成前断货' : null,
    ].filter(Boolean),
  };
}

export function buildOperatorDecision(candidate, raw = {}, { profile = null, targetMonthlyUnits = null, freight = null } = {}) {
  const keyword = s(first(raw, ['核心关键词', 'coreKeyword', '主关键词']));
  const searchVolume = n(first(raw, ['关键词月搜索量', 'searchVolume', '月搜索量']));
  const cpcUSD = n(first(raw, ['CPC', 'cpcUSD', '建议竞价USD']));
  const keywordPageMedianReviews = n(first(raw, ['关键词首页评论中位数', 'keywordPageMedianReviews', '首页评论中位数']));
  const keywordPageMinReviews = n(first(raw, ['关键词首页最低评论数', 'keywordPageMinReviews', '首页最低评论数']));
  const targetRankRoute = s(first(raw, ['目标排名路线', 'targetRankRoute', '目标广告位/自然位']));
  const quoteDate = s(first(raw, ['报价日期', 'quoteDate', '采购报价日期']));
  const skuSpec = s(first(raw, ['精确SKU规格', 'skuSpec', '采购SKU']));
  const quoteVerified = textPass(first(raw, ['报价已进详情核验', 'quoteVerified', '1688核价状态']));
  const freightStatusText = s(first(raw, ['头程报价状态', 'freightQuoteStatus', '运价已确认']));
  const freightStatus = /估算|未确认|待报价|estimate|unconfirmed/i.test(freightStatusText)
    ? false
    : (/确认|已报价|实时报价|confirmed|verified/i.test(freightStatusText) ? true : null);
  const qcStatus = textPass(first(raw, ['QC测试状态', 'qcStatus', '样品测试状态']));
  const packedMeasured = textPass(first(raw, ['包装尺寸重量已实测', 'packedMeasured', '包装实测状态']));
  const feeRecalculated = textPass(first(raw, ['Amazon费用已复算', 'feeRecalculated', '费用复算状态']));
  const ipStatus = textPass(first(raw, ['FTO检索状态', 'ipStatus', '专利商标检索状态']));
  const complianceStatus = textPass(first(raw, ['合规复核状态', 'complianceStatus', '认证复核状态']));
  const supplierSamples = n(first(raw, ['已打样供应商数', 'supplierSamples', '样品供应商数']));
  const stress = buildStressScenarios(candidate);
  const stressCase = stress.find((item) => item.id === 'stress') || null;
  const dimensionsCheck = (candidate.checks || []).find((item) => item.key === 'dimensionIntegrity');
  const reviewBarrier = (candidate.checks || []).find((item) => item.key === 'reviewBarrier');
  const bsrRank = n(first(raw, ['BSR排名', 'bsrRank', 'BSR', '卖家精灵BSR']));
  const trend = s(first(raw, ['趋势', 'trend', '产品趋势']));
  const demandSignals = [
    candidate.monthlySales > 0 ? '竞品月销' : null,
    bsrRank > 0 ? 'BSR 排名' : null,
    candidate.reviews > 0 ? '评论存量' : null,
    candidate.inputs?.top100Units > 0 ? 'Top100 月销' : null,
    candidate.inputs?.abaRank > 0 ? 'ABA 排名' : null,
    searchVolume > 0 ? '关键词搜索量' : null,
    trend && !/下降|下滑|衰退/.test(trend) ? '趋势信号' : null,
  ].filter(Boolean);

  const gates = [
    gate('demand', '真实需求', [
      check('至少 2 个需求信号', demandSignals.length >= 2 ? true : null, demandSignals.join('、'), '优先补关键词/ABA/趋势等跨来源证据，不能只看一个竞品销量'),
    ]),
    gate('entry', '可执行切入口', [
      check('核心关键词', keyword ? true : null, keyword, '补 1–3 个高相关关键词'),
      check('关键词月搜索量', searchVolume !== null ? true : null, searchVolume === null ? '' : String(searchVolume), '补关键词月搜索量与数据月份'),
      check('CPC/建议竞价', cpcUSD !== null ? true : null, cpcUSD === null ? '' : '$' + cpcUSD, '用实际 CPC 重算广告盈亏平衡'),
      check('关键词首页评论分布', keywordPageMedianReviews !== null || keywordPageMinReviews !== null ? true : null, keywordPageMedianReviews === null && keywordPageMinReviews === null ? '' : '中位数 ' + (keywordPageMedianReviews ?? '—') + ' / 最低 ' + (keywordPageMinReviews ?? '—'), '采集关键词首页评论中位数和最低评论数'),
      check('类目评论壁垒', reviewBarrier && reviewBarrier.status !== '未知' ? true : null, reviewBarrier?.value, '补前十评价数'),
      check('目标排名路线', targetRankRoute ? true : null, targetRankRoute, '明确先打哪个广告位、自然位和长尾词'),
    ]),
    gate('source', '精确 SKU 与核价', [
      check('1688 详情报价', candidate.provenance?.offerUrl && quoteVerified === true ? true : null, candidate.provenance?.offerUrl, '必须进详情页核验数量阶梯价'),
      check('报价日期', quoteDate ? true : null, quoteDate, '记录报价日期与采购数量'),
      check('精确 SKU/包装数量', skuSpec ? true : null, skuSpec, '锁定与销售单位一致的规格'),
      check('至少 2 家可替代供应商', candidate.checks?.find((item) => item.key === 'supplyChain')?.status === '达标' ? true : null, candidate.checks?.find((item) => item.key === 'supplyChain')?.value, '避免单一供应风险'),
    ]),
    gate('supplier', '供应商尽调', (() => {
      const qualityReport = textPass(first(raw, ['质量测试报告', 'qualityReport', '承重盐雾报告']));
      const packagingTest = textPass(first(raw, ['包装抗压测试', 'packagingTest', '跌落测试']));
      const paymentTerms = s(first(raw, ['账期', 'paymentTerms']));
      const leadDays = n(first(raw, ['总交期天', '交期天', 'leadTimeDays']));
      const moq = n(first(raw, ['MOQ', '最小起订量', 'moq']));
      const audit = s(first(raw, ['是否验厂', 'factoryAudit', '验厂']));
      return [
        check('承重/盐雾/耐久测试报告', qualityReport, s(first(raw, ['质量测试报告', 'qualityReport', '承重盐雾报告'])), '向工厂要盖章的第三方或自测报告，不接受口头承诺'),
        check('包装抗压/跌落测试', packagingTest, s(first(raw, ['包装抗压测试', 'packagingTest', '跌落测试'])), '长条件必须做，包装是退货与差评的主要来源'),
        check('MOQ 与交期已确认', moq !== null && leadDays !== null ? true : null,
          'MOQ ' + (moq ?? '未取到') + '｜交期 ' + (leadDays ?? '未取到') + ' 天', '写进采购合同，交期按旺季上浮'),
        check('账期/验厂', paymentTerms || audit ? true : null,
          [paymentTerms, audit].filter(Boolean).join('｜'), '确认付款方式、验厂结论与质保责任'),
      ];
    })()),
    gate('sample', '样品与 QC', [
      check('3 家供应商打样', supplierSamples >= 3 ? true : null, supplierSamples === null ? '' : String(supplierSamples), '每家 2–3 件，执行同一测试表'),
      check('QC 测试通过', qcStatus, s(first(raw, ['QC测试状态', 'qcStatus', '样品测试状态'])), '按差评痛点做负载/温度/耐久/破损测试'),
    ]),
    gate('logistics', '包装与费用复测', [
      check('实测包装尺寸和重量', packedMeasured, dimensionsCheck?.value, '实测装箱后的长宽高和计费重'),
      check('尺寸数据无异常', dimensionsCheck?.status === '达标' ? true : null, dimensionsCheck?.note, '异常数据先按未知暂停采购，复测后再判断；不自动改 inch/cm'),
      check('Amazon 费用复算', feeRecalculated, candidate.profit?.fbaEstimated ? '当前 FBA 为估算' : '当前 FBA 为输入值', '用实测包装在费用预览器复算'),
      check('头程运价有来源', freightStatus === false ? null : (freightStatus === true || (freight && freight.source && freight.source !== 'missing') ? true : null), freightStatus === false ? '已标注为估算/未确认' : freight?.note, '¥/kg 估算不能当确认报价'),
    ]),
    gate('compliance', '知识产权与合规', [
      check('FTO/商标检索完成且无阻断', ipStatus, s(first(raw, ['FTO检索状态', 'ipStatus', '专利商标检索状态'])), '记录检索人、日期、数据库与结论'),
      check('类目/材料/标签合规复核', complianceStatus, s(first(raw, ['合规复核状态', 'complianceStatus', '认证复核状态'])), '未知时暂停，不把“无需认证”当法律结论'),
    ]),
    gate('structure', '尺寸、关税与单位口径', (() => {
      const profit = candidate.profit || null;
      const unit = profit?.unitBasis || {};
      const feeKnown = profit?.fbaFeeUSD !== null && profit?.fbaFeeUSD !== undefined;
      const dutyKnown = Boolean(profit?.duty) && profit.duty.missing === false;
      const unitKnown = unit.ambiguous === false && (unit.packUnits !== null || (unit.saleUnit && unit.saleUnit === unit.purchaseUnit));
      return [
        check('FBA 尺寸分段与配送费', feeKnown ? true : null,
          profit ? (profit.fbaSizeLabel || '未取到') + '｜配送费 ' + (feeKnown ? '$' + Number(profit.fbaFeeUSD).toFixed(2) : '未取到') : '',
          '实测包装长宽高后用费用预览器复算；长边 >18in 按大件/超大件计，另加仓储与入库配置费'),
        check('关税/HTS 税率', dutyKnown ? true : null,
          profit?.duty ? ((profit.duty.htsCode || '未填 HTS') + '｜' + (profit.duty.rate === null ? '税率未取到' : (profit.duty.rate * 100).toFixed(1) + '%')) : '',
          '补 HTS 编码与基础税率、301 加征；未取到税率时报告只算「未计关税」口径'),
        check('销售单位口径一致', unitKnown ? true : null,
          unit.saleUnit || unit.purchaseUnit ? ('销售 ' + (unit.saleUnit || '—') + ' / 采购 ' + (unit.purchaseUnit || '—') + (unit.packUnits ? ' × ' + unit.packUnits : '')) : '',
          '1688 按「只/件」、Amazon 按「套/对/副」时，必须填「包装对齐」件数，否则成本差整倍数'),
      ];
    })()),
    gate('market', '竞品、关键词、差评与趋势', (() => {
      const mp = candidate.marketProof || null;
      if (!mp) return [check('市场证据', null, '')];
      const cp = mp.competitors;
      const kw = mp.keywords;
      return [
        check('竞品 Top N 拆解', cp.ready ? true : null,
          cp.count ? cp.count + ' 条｜售价中位 ' + (cp.priceMedian === null ? '—' : '$' + cp.priceMedian.toFixed(2)) + '｜评论中位 ' + (cp.reviewMedian === null ? '—' : Math.round(cp.reviewMedian)) : '',
          '取 Top 5–20 竞品的售价/评论/评分/上架时间/A+/视频/优惠券/品牌备案'),
        check('关键词结构与 CPC', kw.ready ? true : null,
          kw.primary ? kw.primary.keyword + '｜月搜索 ' + Math.round(kw.primary.searchVolume ?? 0) + '｜CPC ' + (kw.weightedCpc === null ? '未取到' : '$' + kw.weightedCpc.toFixed(2)) : '',
          '补主关键词月搜索量、CPC、首页评论中位数；广告占比必须能被 CPC 与转化率解释'),
        check('差评挖掘与改进入口', mp.reviews.ready ? true : null,
          mp.reviews.themes.length ? mp.reviews.themes.slice(0, 3).map((t) => t.label + '×' + t.count).join('、') : '',
          '抓 1–3 星差评 ≥10 条并按主题归类，写明可验证的改进动作'),
        check('多周期趋势', mp.trend.ready ? true : null,
          mp.trend.months ? mp.trend.months + ' 个月｜' + (mp.trend.direction || '—') : '',
          '补 ≥3 个月的月销/均价/新上架数；单月截面不能当趋势'),
        check('FTO 逐项检索', mp.fto.complete ? true : null,
          mp.fto.complete ? '外观/实用新型/商标/版权均无阻断（' + mp.fto.searchedAt + '）' : mp.fto.status,
          '软关等结构是专利重灾区：逐项检索并记录日期、数据库与结论'),
      ];
    })()),
    gate('economics', '压力利润', [
      check('基准净利为正', candidate.margin !== null ? candidate.margin > 0 : null, candidate.margin === null ? '' : (candidate.margin * 100).toFixed(1) + '%', '补齐采购、头程、FBA、佣金、广告、退货和其它费用'),
      check('压力净利率 ≥ 15%', stressCase ? stressCase.netMargin >= 0.15 : null, stressCase ? (stressCase.netMargin * 100).toFixed(1) + '%' : '', '谈价、减重、提价或降低获客成本'),
    ]),
  ];

  const testImpressions = n(first(raw, ['测试展示量', 'testImpressions']));
  const testClicks = n(first(raw, ['测试有效点击', 'testClicks']));
  const testOrders = n(first(raw, ['测试订单数', 'testOrders']));
  const testReturns = n(first(raw, ['测试退货数', 'testReturns']));
  const ctr = testImpressions > 0 && testClicks !== null ? testClicks / testImpressions : null;
  const conversion = testClicks > 0 && testOrders !== null ? testOrders / testClicks : null;
  const returnRate = testOrders > 0 && testReturns !== null ? testReturns / testOrders : null;
  const preAdContributionUSD = candidate.profit ? candidate.profit.netProfitUSD + (candidate.profit.adUSD || 0) : null;
  const breakEvenCpcAt8Pct = preAdContributionUSD === null ? null : preAdContributionUSD * 0.08;
  const testGate = gate('market-test', '小批量实测', [
    check('展示 ≥ 1000', testImpressions === null ? null : testImpressions >= 1000, testImpressions === null ? '' : String(testImpressions), '样本不足不扩货'),
    check('有效点击 ≥ 50', testClicks === null ? null : testClicks >= 50, testClicks === null ? '' : String(testClicks), '观察 50–100 个有效点击'),
    check('订单 ≥ 20', testOrders === null ? null : testOrders >= 20, testOrders === null ? '' : String(testOrders), '观察 20–30 单'),
    check('转化率 ≥ 8%', conversion === null ? null : conversion >= 0.08, conversion === null ? '' : (conversion * 100).toFixed(1) + '%', '低于门槛先改主图/价格/产品，不扩货'),
    check('实测退货率 ≤ 10%', returnRate === null ? null : returnRate <= 0.10, returnRate === null ? '' : (returnRate * 100).toFixed(1) + '%', '退货/缺陷超门槛立即停投'),
  ]);
  gates.push(testGate);

  const hardFail = candidate.tier === '淘汰' || candidate.vetoes?.length > 0;
  const preTest = gates.filter((item) => item.id !== 'market-test');
  const preTestFail = preTest.some((item) => item.status === 'fail');
  const preTestUnknown = preTest.some((item) => item.status === 'unknown');
  let stage;
  let action;
  if (hardFail) {
    stage = '停止/淘汰';
    action = '先解决一票否决；未解决前不打样、不备货。';
  } else if (preTestFail) {
    stage = '停止/淘汰';
    action = '前置证据已明确失败；停止下单与投放，修复后必须重新跑完整闸门。';
  } else if (testGate.status === 'fail') {
    // 已经发生的失败实测优先级高于任何尚未补齐的前置证据，不能被 unknown 掩盖。
    stage = '停止/淘汰';
    action = '小批量实测已明确失败；停止补货与继续投放，先修复产品、页面、价格或供应链。';
  } else if (gates.find((item) => item.id === 'demand')?.status !== 'pass') {
    stage = '需求验证候选';
    action = '补足至少 2 个需求信号，并优先加入跨来源验证，再花样品钱。';
  } else if (preTestUnknown) {
    stage = '样品验证候选';
    action = '只允许询价和 3 家打样；证据闸门通过前不下首批。';
  } else if (testGate.status === 'unknown') {
    stage = '小批量测试候选';
    action = '样品通过后，1 个主 SKU 下 50–100 件；达到展示/点击/订单阈值后再决定补货。';
  } else {
    stage = '可补货候选';
    action = '按补货点滚动补货；每 7–14 天更新竞品、CPC、转化和退货快照。';
  }

  return {
    version: 'operator-v2',
    stage,
    action,
    gates,
    missingEvidence: gates.flatMap((item) => item.missing.map((missing) => item.label + '：' + missing)),
    failedEvidence: gates.flatMap((item) => item.failures.map((failure) => item.label + '：' + failure)),
    stress,
    cashFlow: buildCashFlow(candidate, raw, targetMonthlyUnits, profile),
    testProtocol: {
      samples: '3 家供应商，每家 2–3 件；统一记录规格、材料、包装、缺陷与破坏性测试结果',
      qcChecks: buildQcChecks(candidate, raw),
      // 把退货率从 10% 压下去的杠杆是「选错/装错」，不是售后话术。
      returnReduction: [
        '规格矩阵：长度 × 安装方式 × 承重 × 孔距，一屏可查',
        '打孔模板（纸质/贴纸）+ 3 分钟测量视频，随包装附',
        '配件分袋编号 + 核对卡，减少缺件与装错',
        '标题/SKU 写明「1 套 = 几件」，避免按只/副误购',
      ],
      // 冷启动与包装阶梯是运营假设，不是数据结论；报告会标明「假设」。
      launchPlan: [
        '包装阶梯（假设，按竞品价格带验证）：2 对装做低价入口 / 6 对装做主推 / 10 对装做客单提升，先只上 1 个',
        '冷启动（假设）：Vine 先到 10–15 条评论，再开精准长尾；Coupon 控制在 5% 以内，不靠折扣拉排名',
        '广告结构（假设）：1 个自动 + 2 个精准手动（核心词 + 长尾），按盈亏平衡 CPC 设上限，7 天看一次搜索词',
      ],
      firstBatch: '样品门槛通过后，1 个主 SKU，50–100 件总量',
      observe: '至少 1000 展示、50–100 有效点击、20–30 单；样本不足不扩货',
      kill: [
        '样品关键功能/QC 任一失败：换供应商或终止',
        '尺寸/重量复测使压力净利率 < 15%：谈价或终止',
        '有效点击 ≥ 50 且转化率 < 8%：暂停投放，先改产品/价格/页面',
        '订单 ≥ 20 且退货/缺陷率 > 10%：停止补货',
        '压力场景单件利润 ≤ 0：不下单',
      ],
      replenish: '仅当门槛样本全部满足、压力利润仍达标、无合规阻断，才进入补货候选',
    },
    attackSurface: (() => {
      const mp = candidate.marketProof || {};
      const kwRows = mp.keywords?.rows || [];
      const primary = mp.keywords?.primary || null;
      const cp = mp.competitors || null;
      const reviewThemes = mp.reviews?.themes || [];
      return {
        keyword,
        searchVolume: searchVolume ?? primary?.searchVolume ?? null,
        abaRank: candidate.inputs?.abaRank ?? primary?.abaRank ?? null,
        cpcUSD: cpcUSD ?? mp.keywords?.weightedCpc ?? null,
        keywordPageMedianReviews: keywordPageMedianReviews ?? mp.keywords?.keywordPageMedianReviews ?? null,
        keywordPageMinReviews: keywordPageMinReviews ?? mp.keywords?.keywordPageMinReviews ?? null,
        categoryReviewBarrier: reviewBarrier?.value ?? null,
        targetRankRoute,
        targetConversion: 0.08,
        preAdContributionUSD,
        breakEvenCpcAt8Pct,
        cpcHeadroomUSD: cpcUSD === null || breakEvenCpcAt8Pct === null ? null : breakEvenCpcAt8Pct - cpcUSD,
        // 竞品画像：直接给「打谁、从哪个价格带进、要不要跟 A+」
        competitorCount: cp?.count ?? 0,
        competitorPriceMedian: cp?.priceMedian ?? null,
        competitorPriceP25: cp?.priceP25 ?? null,
        competitorPriceP75: cp?.priceP75 ?? null,
        competitorReviewMedian: cp?.reviewMedian ?? null,
        competitorNewEntrants6m: cp?.newEntrants6m ?? null,
        aPlusShare: cp?.aPlusShare ?? null,
        videoShare: cp?.videoShare ?? null,
        couponShare: cp?.couponShare ?? null,
        keywordCount: kwRows.length,
        reviewThemes: reviewThemes.slice(0, 5),
      };
    })(),
    metrics: { keyword, searchVolume, cpcUSD, demandSignals, testImpressions, testClicks, testOrders, ctr, conversion, returnRate },
  };
}
