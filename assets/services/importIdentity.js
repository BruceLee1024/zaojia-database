import { parseQuotaUnit } from './boqQuotaRelationService.js?v=6.15';
import { normalizeSpecialty } from '../utils/specialty.js?v=6.15';

const part = value => String(value ?? '').trim().normalize('NFKC').replace(/\s+/g, ' ').toLowerCase();

export function quotaIdentity(item) {
  const unit = parseQuotaUnit(part(item.unit));
  return JSON.stringify([part(normalizeSpecialty(item.specialty)), part(item.name), part(item.feature),
    part(item.normalizedUnit || unit.normalizedUnit), Number(item.unitBase) || unit.unitBase]);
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
  if (matches.length < 2) return { existing: matches[0] };
  const existing = matches.find(item => item.id === choice);
  const alternatives = matches.map(({ id, code, name, feature, unit, priceTotal, defaultQty }) =>
    ({ id, code, name, feature, unit, price: priceTotal ?? defaultQty }));
  if (existing) return { existing, alternatives };
  if (choice === 'skip') return { status: 'skipped', alternatives, message: '已选择跳过同身份记录' };
  return { status: 'conflict', alternatives, message: '库中有多条同身份记录，请选择目标或跳过' };
}

const ignored = new Set(['id', 'updatedAt', 'createdAt', 'sheetName', 'regionId', 'sourceRowNumber', 'sourceRowNumbers']);
export function importFieldChanges(before, after) {
  if (!before) return [];
  return Object.keys(after).filter(key => !ignored.has(key) && JSON.stringify(before[key] ?? '') !== JSON.stringify(after[key] ?? ''))
    .map(field => ({ field, before: before[field] ?? '', after: after[field] ?? '' }));
}
