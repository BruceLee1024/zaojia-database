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
  if (line.quotaItemId) {
    if (finiteAmount(line.unitPrice) === null) return true;
    if (Number(line.unitPrice) !== 0) return false;
    if (line.quotaPriceStatus) return line.quotaPriceStatus === 'missing';
  }
  return hasMissingPrice(line.unitPrice);
}

export function parseQuotaUnit(unit = '') {
  const text = String(unit || '').trim().replace(/[０-９．]/g, char => char.normalize('NFKC'));
  const match = /^(\d+(?:\.\d+)?)\s*([^\d\s].*)$/.exec(text);
  if (!match) return { unitBase: 1, normalizedUnit: text };
  return { unitBase: Number(match[1]) || 1, normalizedUnit: match[2].trim() };
}

const unitAliases = { 平方米: 'm2', 平米: 'm2', 立方米: 'm3', 米: 'm', 千克: 'kg', 公斤: 'kg', 吨: 't' };
export function unitKey(unit) {
  const key = String(unit || '').normalize('NFKC').replace(/\s/g, '').toLowerCase();
  return unitAliases[key] || key;
}

export function quotaUnitsPerLineUnit(lineUnit, quotaUnit) {
  const line = parseQuotaUnit(lineUnit), quota = parseQuotaUnit(quotaUnit);
  if (!line.normalizedUnit || !quota.normalizedUnit || unitKey(line.normalizedUnit) !== unitKey(quota.normalizedUnit)) return null;
  return line.unitBase / quota.unitBase;
}

export function recordQuotaPrice(before, after, source = {}) {
  const changed = !before || quotaPrice(before) !== quotaPrice(after) || quotaStatus(before) !== quotaStatus(after) || before.unit !== after.unit;
  if (changed) {
    after.priceHistory = [...(before?.priceHistory || []), {
      at: after.updatedAt, before: before ? quotaPrice(before) : null, beforeUnit: before?.unit || '',
      beforeStatus: before ? quotaStatus(before) : '', price: quotaPrice(after), unit: after.unit || '',
      status: quotaStatus(after), ...source,
    }];
  }
  return after;
}
