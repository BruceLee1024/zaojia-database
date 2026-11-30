import { finiteAmount } from './costing.js?v=6.15';
import { normalizeQuotaBreakdown } from './quotaBreakdown.js?v=6.15';
import { quotaPrice, quotaStatus } from './quotaPricing.js?v=6.15';

const textFields = ['code', 'name', 'category', 'specialty', 'unit', 'feature', 'work', 'rule', 'source', 'edition', 'applicableRegion', 'priceNote', 'breakdownOrigin'];
const priceFields = ['priceTotal', 'breakdown', 'useBreakdown', 'breakdownOrigin', 'priceNote'];
const basisFields = ['unit', 'currency', 'code', 'specialty', 'feature', 'edition', 'applicableRegion'];
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// Capture only editable values, including the difference between an unknown price and an explicit zero.
export function quotaEditValues(quota, { draft = false } = {}) {
  const fields = Object.fromEntries(textFields.map(key => [key, String(quota[key] ?? '').trim()]));
  return { id: quota.id, ...fields, currency: quota.currency || 'CNY',
    priceTotal: draft ? finiteAmount(quota.priceTotal) : quotaStatus(quota) === 'missing' ? null : quotaPrice(quota),
    breakdown: normalizeQuotaBreakdown(quota.breakdown), useBreakdown: Boolean(quota.useBreakdown),
    tags: (quota.tags || []).map(tag => String(tag).trim()).filter(Boolean) };
}

export function changedQuotaFields(base, data) {
  const draft = quotaEditValues(data, { draft: true });
  return Object.fromEntries(Object.keys(draft)
    .filter(key => key !== 'id' && Object.hasOwn(data, key) && !equal(draft[key], base[key]))
    .map(key => [key, draft[key]]));
}

function conflict(current, fields) {
  return Object.assign(new Error('这条定额已在其他页面更新，请核对最新记录'), { code: 'QUOTA_EDIT_CONFLICT', current, fields: [...fields] });
}

export function mergeQuotaEdit(base, data, current) {
  if (base.id !== current.id) throw new Error('定额记录已切换，请重新打开');
  const latest = quotaEditValues(current);
  const desired = changedQuotaFields(base, data);
  const patch = Object.fromEntries(Object.entries(desired).filter(([key, value]) => !equal(value, latest[key])));
  const keys = Object.keys(patch);
  const concurrent = key => !equal(latest[key], base[key]) && !equal(latest[key], desired[key]);
  const conflicts = new Set(keys.filter(concurrent));
  // A price and the units, edition and specification it was quoted for must be reviewed together.
  const related = keys.some(key => priceFields.includes(key)) ? [...priceFields, ...basisFields]
    : keys.some(key => basisFields.includes(key)) ? priceFields : [];
  for (const key of related.filter(concurrent)) conflicts.add(key);
  if (conflicts.size) throw conflict(current, conflicts);
  return patch;
}

export function assertQuotaPricingUnchanged(base, current) {
  const latest = quotaEditValues(current);
  const conflicts = [...priceFields, ...basisFields].filter(key => !equal(latest[key], base[key]));
  if (conflicts.length) throw conflict(current, conflicts);
}
