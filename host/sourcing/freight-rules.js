/**
 * dsh-amazon-research · host/sourcing/freight-rules.js
 *
 * 头程物流规则库：货代口径写成**数据 + 纯函数**，报告引用本模块而不是口头转述。
 *
 * 收录：雄达货代 · 美森海派（美森 CLX 正班，现阶段主力渠道）。
 *   适用链路：1688 拿货 → 货代上海集货仓 → 美森海派头程 → TikTok FBT-FC 仓
 *     （同时支持派送美国家庭私人仓）。
 *   来源：用户知识库《TikTok美区FBT备货-雄达货代全部沟通汇总》
 *     （与货代全部沟通记录，2026-12 核对）。
 *
 * 纪律：规则原文不改写；数字全部来自沟通记录；
 *   未与货代文字确认的项标「待确认」；费率类数字（¥12/kg 等）属测算口径，以货代实际报价为准。
 */

/** 头程规则档案。 */
export const FREIGHT_PROFILES = Object.freeze({
  'xiongda-meisen': Object.freeze({
    id: 'xiongda-meisen',
    label: '雄达美森海派（美森 CLX 正班，海运 + UPS/FedEx 末端）',
    carrier: '雄达货代',
    destination: 'TikTok FBT-FC 仓（同时支持派送美国家庭私人仓）',
    /** 最低计费：货物不足 12kg 按 12kg 收费（每票） */
    minChargeKgPerShipment: 12,
    /** 体积重：体积重(kg) = 长×宽×高(cm) ÷ 6000 */
    volumeDivisor: 6000,
    /** 计费重取「实际重量、体积重」两者取大 */
    chargeableRule: '计费重 = max(实际重量, 体积重)',
    /** 单箱重量上限：≤22.5kg，超重产生超重附加费 */
    boxMaxKg: 22.5,
    /** 纸箱尺寸附加费：每触发一个条件 180 元，条件可重复叠加 */
    oversizeFeeCNYPerCondition: 180,
    oversizeConditions: Object.freeze([
      Object.freeze({ id: 'longestSideGt120Cm', label: '最长边＞120cm' }),
      Object.freeze({ id: 'secondSideGt75Cm', label: '第二长边＞75cm' }),
      Object.freeze({ id: 'girthGt265Cm', label: '纸箱周长＞265cm' }),
    ]),
    /** DDP 包税：关税包含在内；海关查验/退运/重发产生费用货代全包 */
    ddp: true,
    /** 国内集货仓储（上海自营仓）：入仓起前 7 天免费 */
    storage: Object.freeze({
      freeDays: 7,
      overage: Object.freeze([
        Object.freeze({ maxDays: 15, rateCNYPerCuPerDay: 2 }),
        Object.freeze({ maxDays: 30, rateCNYPerCuPerDay: 2.5 }),
        Object.freeze({ maxDays: Infinity, rateCNYPerCuPerDay: 3 }),
      ]),
      minBillableCubicM: 1,
      note: '不足 1 立方按 1 立方计费；货物进仓后不走该货代出货不享受 7 天免费期',
    }),
    /** 保险：货代自有保价只赔丢件；破损挤压不在赔付范围 */
    insurance: Object.freeze({
      payout: '丢失部分货值均值 + 对应运费',
      ratio: '1:100',
      excludes: '货物破损、挤压不在赔付范围；标签打印模糊/贴歪折角造成 FBT 仓拒收退回不属于丢件',
      commercialRate: 0.003,
      commercialNote: '可选商业货运险：货值的千分之三（0.3%），自愿选购；五金货物建议试单就购买',
    }),
    /** FBT 外箱箱唛：TikTok 商家后台导出 PDF → 货代代打印代贴 */
    fbtLabel: Object.freeze({
      printFeeCNY: 1.5,
      perBox: 2,
      source: 'TikTok 商家后台新建 FBT 入库计划，直接导出 PDF',
      note: '每箱建议贴 2 张，条码不能被胶带覆盖；❌禁止交给 1688 工厂打印粘贴（条码模糊/贴错，损失自担）',
    }),
    /** 货代进仓唛头：1688 供应商只贴这一张 */
    inboundLabelNote: '由货代提供，含报备编号、SKU、箱号；1688 供应商只贴进仓唛头，不贴任何平台标签',
    /** 海卡（现阶段不用）：最低 800kg/托 */
    skid: Object.freeze({
      minKgPerPallet: 800,
      maxCbmPerPallet: 2,
      maxKgPerPallet: 1000,
      domesticPalletCNY: 160,
      usPalletUSD: 30,
      note: '海卡现阶段暂不使用；400–800kg 区间依旧只能走海派；单票＜400kg 走海派，≥800kg 再评估海卡',
    }),
    rulesSource: '用户知识库《TikTok美区FBT备货-雄达货代全部沟通汇总》',
  }),
});

export const DEFAULT_FREIGHT_PROFILE = 'xiongda-meisen';

/** 取正数；非法返回 null。 */
function toNum(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    const cleaned = value.trim().replace(/,/g, '').replace(/%$/, '');
    if (cleaned === '') return null;
    const parsed = Number(cleaned);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/** 取有限数字；非法返回 null（允许 0）。 */
function toFinite(value) {
  const parsed = toNum(value);
  return parsed === null ? null : (parsed >= 0 ? parsed : null);
}

export function getFreightRules(id) {
  const key = String(id || '').trim().toLowerCase();
  return Object.hasOwn(FREIGHT_PROFILES, key) ? FREIGHT_PROFILES[key] : FREIGHT_PROFILES[DEFAULT_FREIGHT_PROFILE];
}

/** 体积重（kg）= 长×宽×高(cm) ÷ 6000；缺任一尺寸返回 null。 */
export function volumeWeightKg(dims, profile = getFreightRules()) {
  const lengthCm = toFinite(dims?.lengthCm);
  const widthCm = toFinite(dims?.widthCm);
  const heightCm = toFinite(dims?.heightCm);
  if (lengthCm === null || widthCm === null || heightCm === null) return null;
  return (lengthCm * widthCm * heightCm) / (profile.volumeDivisor || 6000);
}

/**
 * 计费重（kg）= max(实际重量, 体积重)；两者都缺返回 null。
 * 规则原文：计费重取「实际重量、体积重」两者取大。
 */
export function chargeableWeightKg({ actualWeightKg = null, dims = null } = {}, profile = getFreightRules()) {
  const actual = toFinite(actualWeightKg);
  const volume = volumeWeightKg(dims, profile);
  if (actual === null && volume === null) return null;
  return Math.max(actual ?? 0, volume ?? 0);
}

/**
 * 头程费用（¥）按货代计费规则算：
 *   - 计费重 = max(实际重量, 体积重)；
 *   - 每票最低计费 minChargeKgPerShipment（货物不足按最低收）；
 *   - 费用 = 计费重 × ¥/kg，再按发货件数摊到单件。
 *
 * @returns {{billableKg:number, feeCNY:number, perUnitCNY:number, shipmentUnits:number,
 *   minChargeApplied:boolean, volumeWeightKg:number|null, note:string}}
 */
export function firstMileFeeCNY({ perKgCNY = null, actualWeightKg = null, dims = null, shipmentUnits = 1 } = {}, profile = getFreightRules()) {
  const rate = toFinite(perKgCNY);
  const chargeable = chargeableWeightKg({ actualWeightKg, dims }, profile);
  if (rate === null || chargeable === null) {
    return { billableKg: null, feeCNY: null, perUnitCNY: null, shipmentUnits: 0, minChargeApplied: false, volumeWeightKg: volumeWeightKg(dims, profile), note: '缺运价（CNY/kg）或重量/尺寸，无法计算头程' };
  }
  const units = Math.max(1, Math.round(toFinite(shipmentUnits) ?? 1));
  const billableKg = Math.max(chargeable, profile.minChargeKgPerShipment || 0);
  const feeCNY = billableKg * rate;
  return {
    billableKg: Math.round(billableKg * 1000) / 1000,
    feeCNY: Math.round(feeCNY * 100) / 100,
    perUnitCNY: Math.round((feeCNY / units) * 1000) / 1000,
    shipmentUnits: units,
    minChargeApplied: chargeable < (profile.minChargeKgPerShipment || 0),
    volumeWeightKg: volumeWeightKg(dims, profile),
    note: minChargeAppliedNote(profile, chargeable, billableKg),
  };
}

/** 不足最低计费重时的说明（货代原话：做毛利成本测算要按最低 12kg 计算，不要按实际重量）。 */
function minChargeAppliedNote(profile, chargeable, billable) {
  return '货物合计 ' + (Math.round(chargeable * 1000) / 1000) + 'kg ＜ 最低计费 '
    + (profile.minChargeKgPerShipment || 0) + 'kg/票，按 ' + billable + 'kg 计费（货代规则：不足按最低收）';
}

/**
 * 触发超规纸箱附加费的条件列表（长边＞120cm / 第二长边＞75cm / 周长＞265cm）。
 * @returns {string[]} 触发的条件 id 列表（可重复叠加计费）
 */
export function oversizeConditions(dims = {}, profile = getFreightRules()) {
  const lengthCm = toFinite(dims?.lengthCm);
  const widthCm = toFinite(dims?.widthCm);
  const heightCm = toFinite(dims?.heightCm);
  if (lengthCm === null || widthCm === null || heightCm === null) return [];
  const sides = [lengthCm, widthCm, heightCm].sort((a, b) => b - a);
  const girth = 2 * (sides[1] + sides[2]);
  const triggered = [];
  if (sides[0] > 120) triggered.push('longestSideGt120Cm');
  if (sides[1] > 75) triggered.push('secondSideGt75Cm');
  if (girth > 265) triggered.push('girthGt265Cm');
  return triggered;
}

/** 超规纸箱附加费（¥/票）：每触发一个条件 180 元，条件重复叠加。 */
export function oversizeFeeCNY(dims = {}, profile = getFreightRules()) {
  const count = oversizeConditions(dims, profile).length;
  return count * (profile.oversizeFeeCNYPerCondition || 0);
}

/**
 * 国内集货仓储费（¥/票）：入仓起前 7 天免费；
 *   8–15 天 2 元/方/天、16–30 天 2.5 元/方/天、31 天以上 3 元/方/天；不足 1 方按 1 方计费。
 */
export function storageFeeCNY({ cubicM = null, days = 0 } = {}, profile = getFreightRules()) {
  const volume = toFinite(cubicM);
  const dayCount = toFinite(days) ?? 0;
  if (volume === null || dayCount <= (profile.storage?.freeDays || 0)) return 0;
  const billableVolume = Math.max(volume, profile.storage?.minBillableCubicM || 1);
  const overage = profile.storage?.overage || [];
  const tier = overage.find((item) => dayCount <= (item.maxDays ?? Infinity)) ?? overage[overage.length - 1];
  if (!tier) return 0;
  const billableDays = Math.max(1, Math.ceil(dayCount - (profile.storage?.freeDays || 0)));
  return Math.round(billableVolume * tier.rateCNYPerCuPerDay * billableDays * 100) / 100;
}

/** 商业货运险（¥/票）：货值的千分之三（0.3%）。 */
export function insuranceFeeCNY(valueCNY = 0, profile = getFreightRules()) {
  const value = toFinite(valueCNY) ?? 0;
  return Math.round(value * (profile.insurance?.commercialRate || 0.003) * 100) / 100;
}

/** FBT 外箱箱唛打印粘贴费（¥/票）：1.5 元/张 × 每箱 2 张 × 箱数。 */
export function fbtLabelFeeCNY(boxCount = 1, profile = getFreightRules()) {
  const boxes = Math.max(1, Math.round(toFinite(boxCount) ?? 1));
  return Math.round(boxes * (profile.fbtLabel?.printFeeCNY || 0) * (profile.fbtLabel?.perBox || 2) * 100) / 100;
}

/** 一句话规则摘要（写进报告口径行）。 */
export function freightRulesNote(profile = getFreightRules()) {
  return '头程规则：' + profile.label + '｜最低计费 ' + (profile.minChargeKgPerShipment || 0) + 'kg/票'
    + '｜计费重取实际与体积重（÷6000）取大｜单箱 ≤' + (profile.boxMaxKg || 0) + 'kg'
    + '｜超规纸箱 ' + (profile.oversizeFeeCNYPerCondition || 0) + ' 元/条件'
    + (profile.ddp ? '｜DDP 包税' : '')
    + '（规则来源：' + profile.rulesSource + '）';
}
