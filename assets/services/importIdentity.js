import { parseQuotaUnit, unitKey } from '../utils/quotaPricing.js?v=6.15';
import { normalizeSpecialty } from '../utils/specialty.js?v=6.15';
import { CURRENCY_OPTIONS, normalizeCurrency } from '../utils/currency.js?v=6.15';

const part = value => String(value ?? '').trim().normalize('NFKC').replace(/\s+/g, ' ').toLowerCase();

export function quotaIdentity(item) {
  const unit = parseQuotaUnit(part(item.unit));
  return JSON.stringify([part(normalizeSpecialty(item.specialty)), part(item.name), part(item.feature),
    unitKey(unit.normalizedUnit), unit.unitBase]);
}

const quotaQualifiers = ['code', 'applicableRegion', 'edition'];

export function quotaImportCurrency(value) {
  const text = part(value);
  if (!text || ['rmb', '元'].includes(text)) return 'CNY';
  return normalizeCurrency(text, '') || CURRENCY_OPTIONS.find(item => item.label === text)?.code || '';
}

export function quotaFileIdentity(item) {
  return JSON.stringify([quotaIdentity(item), ...quotaQualifiers.map(key => part(item[key])), quotaImportCurrency(item.currency)]);
}

export function quotaMatchesQualifiers(target, source) {
  return quotaImportCurrency(target.currency) === quotaImportCurrency(source.currency)
    && quotaQualifiers.every(key => !part(source[key]) || part(source[key]) === part(target[key]));
}

export function libraryIdentity(item) {
  return part(item.code) ? JSON.stringify(['code', part(item.code)])
    : JSON.stringify(['description', part(item.name), part(item.feature), part(item.unit)]);
}

export function indexIdentities(items, identity) {
  const index = new Map();
  for (const item of items) {
    const key = identity(item);
    if (!index.has(key)) index.set(key, []);
    index.get(key).push(item);
  }
  return index;
}

export function resolveImportMatch(matches = [], choice) {
  if (!choice && matches.length < 2) return { existing: matches[0] };
  const existing = matches.find(item => item.id === choice);
  const alternatives = matches.map(importMatchOption);
  if (choice === 'skip') return { status: 'skipped', alternatives, matchChoice: choice, message: '已选择跳过此行' };
  if (existing) return { existing, alternatives };
  if (choice) return { status: 'conflict', alternatives, matchChoice: choice, message: '上次选中的记录已删除或不再匹配，请重新选择目标或跳过' };
  return { status: 'conflict', alternatives, message: '库中有多条同身份记录，请选择目标或跳过' };
}

export function importMatchOption({ id, code, name, feature, unit, priceTotal, defaultQty, applicableRegion, edition, currency }) {
  return { id, code, name, feature, unit, price: priceTotal ?? defaultQty, applicableRegion, edition, currency };
}

const ignored = new Set(['id', 'updatedAt', 'createdAt', 'sheetName', 'regionId', 'sourceRowNumber', 'sourceRowNumbers', 'lastImport', 'priceHistory']);
export function importFieldChanges(before, after) {
  if (!before) return [];
  return Object.keys(after).filter(key => !ignored.has(key) && JSON.stringify(before[key] ?? '') !== JSON.stringify(after[key] ?? ''))
    .map(field => ({ field, before: before[field] ?? '', after: after[field] ?? '' }));
}
