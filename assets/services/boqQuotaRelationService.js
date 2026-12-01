import {
  boqLibraryQuotaRelationRepo,
  projectBoqQuotaRelationRepo,
} from '../data/repository.js?v=6.15';
import { transactRecords } from '../data/importRepository.js?v=6.15';
import { uid } from '../utils/dom.js?v=6.15';
import { calculateAmount, quotaPriceStatus, roundMoney } from '../utils/costing.js?v=6.15';
import { normalizeQuotaBreakdown, QUOTA_BREAKDOWN_KEYS } from '../utils/quotaBreakdown.js?v=6.15';
import { parseQuotaUnit, quotaPrice, quotaStatus, quotaUnitsPerLineUnit } from '../utils/quotaPricing.js?v=6.15';
export { parseQuotaUnit } from '../utils/quotaPricing.js?v=6.15';

const now = () => new Date().toISOString();

export function quotaSnapshot(quota = {}, overrides = {}) {
  const parsed = parseQuotaUnit(overrides.unit ?? quota.unit);
  const price = Number(overrides.priceTotal ?? quotaPrice(quota));
  return {
    id: quota.id || '', code: String(overrides.code ?? quota.code ?? '').trim(),
    name: String(overrides.name ?? quota.name ?? '').trim(), feature: String(overrides.feature ?? quota.feature ?? '').trim(),
    unit: String(overrides.unit ?? quota.unit ?? '').trim(), ...parsed, currency: quota.currency || 'CNY',
    ...(quota.specialty !== undefined ? { specialty: quota.specialty } : {}),
    source: quota.source || '', edition: quota.edition || '', applicableRegion: quota.applicableRegion || '',
    priceNote: quota.priceNote || '', lastImport: structuredCloneSafe(overrides.lastImport ?? quota.lastImport ?? null),
    priceTotal: price, breakdown: structuredCloneSafe(overrides.breakdown ?? quota.breakdown ?? {}),
    priceStatus: overrides.priceProvided === undefined && overrides.priceTotal === undefined ? quotaStatus(quota) : quotaPriceStatus(price, overrides.priceProvided ?? true), updatedAt: quota.updatedAt || '',
  };
}

export function normalizeQuotaRelation(relation = {}, { scope = 'library', ownerId = '', projectId = '', order = 0 } = {}) {
  const saved = relation.quotaSnapshot || {};
  const priceTotal = saved.priceTotal ?? relation.sourceUnitPrice ?? relation.priceTotal;
  const snapshot = quotaSnapshot(saved, {
    code: relation.quotaSnapshot?.code ?? relation.code,
    name: relation.quotaSnapshot?.name ?? relation.name,
    unit: relation.quotaSnapshot?.unit ?? relation.unit,
    priceTotal, priceProvided: quotaStatus({ ...saved, priceTotal }) !== 'missing',
  });
  return {
    ...relation,
    id: relation.id || uid(),
    ...(scope === 'project'
      ? { projectId: relation.projectId || projectId, projectBoqLineId: relation.projectBoqLineId || ownerId }
      : { boqLibraryItemId: relation.boqLibraryItemId || ownerId }),
    quotaItemId: relation.quotaItemId || snapshot.id || '',
    sortOrder: Number.isFinite(Number(relation.sortOrder)) ? Number(relation.sortOrder) : order,
    quantityBasis: relation.quantityBasis === 'total' ? 'total' : 'per_unit',
    quantityValue: Number.isFinite(Number(relation.quantityValue)) ? Number(relation.quantityValue) : 1,
    adjustmentFactor: Number.isFinite(Number(relation.adjustmentFactor)) ? Number(relation.adjustmentFactor) : 1,
    quotaSnapshot: snapshot,
    sourceQty: finiteOrNull(relation.sourceQty), sourceUnitPrice: finiteOrNull(relation.sourceUnitPrice), sourceAmount: finiteOrNull(relation.sourceAmount),
    referenceStatus: relation.referenceStatus || (relation.quotaItemId || snapshot.id ? 'active' : 'unlinked'),
    quantityStatus: relation.quantityStatus || 'confirmed', source: structuredCloneSafe(relation.source || {}),
    createdAt: relation.createdAt || now(), updatedAt: now(),
  };
}

export function calculateQuotaRelations(relations = [], boqQty = 0, lineFactor = 1) {
  const parentQty = Number(boqQty) || 0;
  const rows = [...relations].sort((a, b) => Number(a.sortOrder || 0) - Number(b.sortOrder || 0)).map(relation => {
    const price = Number(relation.quotaSnapshot?.priceTotal ?? relation.sourceUnitPrice ?? 0) || 0;
    const factor = Number(relation.adjustmentFactor ?? 1);
    const value = Number(relation.quantityValue) || 0;
    const totalQty = relation.quantityBasis === 'total' ? value : parentQty * value;
    const amount = roundMoney(totalQty * price * factor);
    const contributionUnitPrice = relation.quantityBasis === 'total' ? (parentQty ? amount / parentQty : 0) : value * price * factor;
    const contributionBreakdown = Object.fromEntries(QUOTA_BREAKDOWN_KEYS.map(key => [
      key,
      Number(relation.quotaSnapshot?.breakdown?.[key] || 0) * factor * (relation.quantityBasis === 'total' ? (parentQty ? value / parentQty : 0) : value),
    ]));
    return { ...relation, totalQty, effectivePrice: price, amount, contributionUnitPrice, contributionBreakdown };
  });
  const rawUnitPrice = rows.reduce((sum, row) => sum + row.contributionUnitPrice, 0);
  const breakdown = normalizeQuotaBreakdown(rows.reduce((sum, row) => {
    QUOTA_BREAKDOWN_KEYS.forEach(key => { sum[key] = Number(sum[key] || 0) + Number(row.contributionBreakdown?.[key] || 0); });
    return sum;
  }, {}));
  const currencies = new Set(rows.map(row => row.quotaSnapshot?.currency || 'CNY'));
  const calculable = currencies.size === 1 && rows.every(row => row.quantityStatus !== 'needs_review' && (row.quantityBasis !== 'total' || parentQty > 0));
  const unitPrice = calculable ? roundMoney(rawUnitPrice) : 0;
  const priced = calculable && rows.every(row => quotaStatus(row.quotaSnapshot) !== 'missing');
  const amount = roundMoney(rows.reduce((sum, row) => sum + row.amount, 0));
  // Fixed quantities are priced for the whole line. Its rounded display unit price can lose cents.
  const hasFixedQuantity = rows.some(row => row.quantityBasis === 'total');
  const lineAmount = hasFixedQuantity && calculable ? roundMoney(calculateAmount(1, amount, lineFactor))
    : calculateAmount(parentQty, unitPrice, lineFactor);
  return { rows, currency: currencies.size === 1 ? [...currencies][0] : '', unitPrice, priceStatus: quotaPriceStatus(hasFixedQuantity ? rawUnitPrice : unitPrice, priced),
    amount, lineAmount, breakdown, calculable };
}

export function defaultQuotaLink(item, quota, quotaItemId = quota?.id) {
  const ratio = quota ? quotaUnitsPerLineUnit(item.unit, quota.unit) : null;
  return {
    quotaItemId, quotaSnapshot: quotaSnapshot(quota || { id: quotaItemId }),
    quantityBasis: 'per_unit', quantityValue: ratio ?? 0, quantityOrigin: 'unit',
    quantityStatus: ratio === null ? 'needs_review' : 'confirmed', referenceStatus: quota ? 'active' : 'missing',
  };
}

export function libraryQuotaLinks(item, stored, quotasById) {
  if (stored.length) return stored.map(row => {
    // Older editors supplied one even when the two units were different. The
    // stored value might also be intentional, so ask before using it again.
    const unknownOne = !row.quantityOrigin && !row.source?.relationMethod && row.quantityBasis === 'per_unit'
      && Number(row.quantityValue) === 1 && quotaUnitsPerLineUnit(item.unit, row.quotaSnapshot?.unit) !== 1;
    return unknownOne ? { ...row, quantityStatus: 'needs_review' } : row;
  }).sort((a, b) => Number(a.sortOrder || 0) - Number(b.sortOrder || 0));
  const ids = item.quotaItemIds || [];
  return ids.map((id, order) => {
    const link = defaultQuotaLink(item, quotasById.get(id), id);
    if (ids.length > 1) link.quantityStatus = 'needs_review';
    return normalizeQuotaRelation(link, { ownerId: item.id, order });
  });
}

// Materialize legacy ID-only links on use, in the same transaction as their owner.
export async function loadLibraryLinks(repos, item) {
  const all = await repos.boqLibraryQuotaRelationRepo.all();
  const stored = all.filter(row => row.boqLibraryItemId === item.id);
  if (stored.length || !item.quotaItemIds?.length) return libraryQuotaLinks(item, stored);
  const quotas = new Map((await repos.quotaRepo.all()).map(row => [row.id, row]));
  const links = libraryQuotaLinks(item, [], quotas);
  await repos.boqLibraryQuotaRelationRepo.replaceAll([...all, ...links]);
  return links;
}

export async function storeLibraryLinks(repos, item, links) {
  const all = await repos.boqLibraryQuotaRelationRepo.all();
  const normalized = links.map((link, order) => normalizeQuotaRelation({ ...link, boqLibraryItemId: item.id, sortOrder: order }, { ownerId: item.id, order }));
  item.quotaItemIds = [...new Set(normalized.map(link => link.quotaItemId).filter(Boolean))];
  await repos.boqLibraryQuotaRelationRepo.replaceAll([...all.filter(link => link.boqLibraryItemId !== item.id), ...normalized]);
  return normalized;
}

export async function storeProjectLinks(repos, templates, projectId, lineId) {
  const all = await repos.projectBoqQuotaRelationRepo.all();
  const copies = templates.map((link, order) => normalizeQuotaRelation({
    ...link, id: '', boqLibraryItemId: undefined, sourceLibraryRelationId: link.id, projectId, projectBoqLineId: lineId,
  }, { scope: 'project', ownerId: lineId, projectId, order }));
  await repos.projectBoqQuotaRelationRepo.replaceAll([...all.filter(row => row.projectBoqLineId !== lineId), ...copies]);
  return copies;
}

export const boqQuotaRelationService = {
  async libraryRelations(id, { migrateLegacy = true } = {}) {
    if (!migrateLegacy) return (await boqLibraryQuotaRelationRepo.byBoqLibraryItem(id)).sort((a,b) => a.sortOrder - b.sortOrder);
    return transactRecords(async repos => {
      const item = await repos.boqLibraryRepo.findById(id);
      return item ? loadLibraryLinks(repos, item) : [];
    });
  },

  async replaceLibraryRelations(id, links) {
    return transactRecords(async repos => {
      const item = await repos.boqLibraryRepo.findById(id);
      if (!item) throw new Error('清单库条目不存在');
      const normalized = await storeLibraryLinks(repos, item, links);
      await repos.boqLibraryRepo.update(id, { quotaItemIds: item.quotaItemIds, updatedAt: now() });
      return normalized;
    });
  },

  async projectRelations(projectBoqLineId) {
    return (await projectBoqQuotaRelationRepo.byBoqLine(projectBoqLineId)).sort((a, b) => Number(a.sortOrder || 0) - Number(b.sortOrder || 0));
  },

  async copyLibraryToProject(boqLibraryItemId, projectId, projectBoqLineId) {
    return transactRecords(async repos => {
      const item = await repos.boqLibraryRepo.findById(boqLibraryItemId);
      if (!item) throw new Error('清单库条目不存在');
      return storeProjectLinks(repos, await loadLibraryLinks(repos, item), projectId, projectBoqLineId);
    });
  },
};

function finiteOrNull(value) { return value === '' || value === null || value === undefined || !Number.isFinite(Number(value)) ? null : Number(value); }
function structuredCloneSafe(value) { return value && typeof value === 'object' ? JSON.parse(JSON.stringify(value)) : value; }
