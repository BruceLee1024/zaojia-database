import { finiteAmount, hasMissingPrice, quotaPriceStatus, roundMoney } from './costing.js?v=6.15';
import { normalizeQuotaBreakdown } from './quotaBreakdown.js?v=6.15';

export function quotaPrice(quota = {}) {
  const amount = finiteAmount(quota.priceTotal);
  if (amount !== null) return amount;
  if (!quota.useBreakdown || quota.priceStatus === 'missing' || quota.priceMissing) return 0;
  return roundMoney(Object.values(normalizeQuotaBreakdown(quota.breakdown)).reduce((sum, part) => sum + part, 0));
}

export function quotaStatus(quota = {}) {
  const price = quotaPrice(quota);
  if (price !== 0) return quotaPriceStatus(price);
  const provided = quota.priceStatus === 'zero' ||
    (finiteAmount(quota.priceTotal) !== null && quota.priceStatus !== 'missing' && quota.priceMissing !== true);
  return quotaPriceStatus(price, provided);
}

export function lineMissingPrice(line) {
  if (line.pricingMode === 'composition' && line.quotaPriceStatus) return line.quotaPriceStatus === 'missing';
  if (line.quotaItemId) {
    if (finiteAmount(line.unitPrice) === null) return true;
    if (Number(line.unitPrice) !== 0) return false;
    if (line.quotaPriceStatus) return line.quotaPriceStatus === 'missing';
    if (line.priceMissing === false) return false;
  }
  return hasMissingPrice(line.unitPrice);
}

export function parseQuotaUnit(unit = '') {
  const text = String(unit || '').trim().replace(/[０-９．]/g, char => char.normalize('NFKC'));
  const match = /^(\d+(?:\.\d+)?)\s*([^\d\s].*)$/.exec(text);
  if (!match) return { unitBase: 1, normalizedUnit: text };
  return { unitBase: Number(match[1]), normalizedUnit: match[2].trim() };
}

const unitAliases = { 平方米: 'm2', 平米: 'm2', 平方厘米: 'cm2', 公顷: 'ha', 立方米: 'm3', 升: 'l', 毫升: 'ml',
  千米: 'km', 公里: 'km', 米: 'm', 厘米: 'cm', 毫米: 'mm', 千克: 'kg', 公斤: 'kg', 吨: 't', 克: 'g' };
const metricUnits = {
  m: ['length', 1], km: ['length', 1000], cm: ['length', 0.01], mm: ['length', 0.001],
  m2: ['area', 1], cm2: ['area', 0.0001], mm2: ['area', 0.000001], ha: ['area', 10000],
  m3: ['volume', 1], l: ['volume', 0.001], ml: ['volume', 0.000001], cm3: ['volume', 0.000001],
  kg: ['mass', 1], t: ['mass', 1000], g: ['mass', 0.001],
};
export function unitKey(unit) {
  const key = String(unit || '').normalize('NFKC').replace(/\s/g, '').toLowerCase();
  return Object.hasOwn(unitAliases, key) ? unitAliases[key] : key;
}

export function quotaUnitsPerLineUnit(lineUnit, quotaUnit) {
  const line = parseQuotaUnit(lineUnit), quota = parseQuotaUnit(quotaUnit);
  const from = unitKey(line.normalizedUnit), to = unitKey(quota.normalizedUnit);
  if (!from || !to || !line.unitBase || !quota.unitBase) return null;
  if (from === to) return line.unitBase / quota.unitBase;
  if (!Object.hasOwn(metricUnits, from) || !Object.hasOwn(metricUnits, to)) return null;
  const [lineDimension, lineScale] = metricUnits[from];
  const [quotaDimension, quotaScale] = metricUnits[to];
  if (lineDimension !== quotaDimension) return null;
  return (line.unitBase * lineScale) / (quota.unitBase * quotaScale);
}

export function recordQuotaPrice(before, after, source = {}) {
  const changed = !before || quotaPrice(before) !== quotaPrice(after) || quotaStatus(before) !== quotaStatus(after) || before.unit !== after.unit;
  if (changed) {
    after.priceHistory = [...(before?.priceHistory || []), {
      at: after.updatedAt, before: before ? quotaPrice(before) : null, beforeUnit: before?.unit || '', beforeCurrency: before?.currency || 'CNY',
      beforeStatus: before ? quotaStatus(before) : '', price: quotaPrice(after), unit: after.unit || '', currency: after.currency || 'CNY',
      status: quotaStatus(after), ...source,
    }];
  }
  return after;
}
