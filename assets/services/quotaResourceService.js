import { quotaRepo, quotaResourceUsageRepo, resourceRepo } from '../data/repository.js?v=6.15';
import { uid } from '../utils/dom.js?v=6.15';
import { transactRecords } from '../data/importRepository.js?v=6.15';
import { recordQuotaPrice } from '../utils/quotaPricing.js?v=6.15';
import { assertQuotaPricingUnchanged } from '../utils/quotaEditing.js?v=6.15';
import { getDataProfile } from '../data/storage.js?v=6.15';
import { quotaPriceStatus } from '../utils/costing.js?v=6.15';
import { resourcePriceService, selectUsableResourcePrice, assertPriceUsableForCosting } from './resourcePriceService.js?v=6.15';
import { assertResourceAvailableForNewUse } from './resourceService.js?v=6.15';
import { normalizeQuotaBreakdown, QUOTA_BREAKDOWN_KEYS } from '../utils/quotaBreakdown.js?v=6.15';

export const quotaResourceService = {
  async list(quotaItemId) {
    return await quotaResourceUsageRepo.byQuota(quotaItemId);
  },

  async removeUsage(usageId) {
    return transactRecords(async repos => {
      const rows = await repos.quotaResourceUsageRepo.all();
      const usage = rows.find(row => row.id === usageId);
      if (usage) await repos.quotaResourceUsageRepo.replaceAll(rows.filter(row => row.id !== usageId));
      return usage || null;
    });
  },

  async compareUsage(usageId) {
    const usage = await quotaResourceUsageRepo.findById(usageId);
    if (!usage) throw new Error('定额资源用量不存在');
    const [resource, currentPrice] = await Promise.all([
      resourceRepo.findById(usage.resourceId),
      resourcePriceService.getCurrentPrice(usage.resourceId, payloadPricingContext(usage)),
    ]);
    const staleReasons = getUsageComparisonReasons(usage, resource, currentPrice);
    const currentCost = currentPrice
      ? calculateUsageCost(usage.quantityPerUnit, usage.lossRate, currentPrice.unitPrice)
      : 0;
    return {
      usage,
      resource,
      currentPrice,
      stale: staleReasons.length > 0,
      staleReasons,
      priceDelta: roundCost(Number(currentPrice?.unitPrice || 0) - Number(usage.priceSnapshot?.unitPrice || 0)),
      currentCost,
      costDelta: roundCost(currentCost - Number(usage.calculatedCost || 0)),
    };
  },

  async compareUsages(quotaItemId) {
    const usages = await quotaResourceUsageRepo.byQuota(quotaItemId);
    return await Promise.all(usages.map(usage => this.compareUsage(usage.id)));
  },

  async refreshUsageSnapshot(usageId) {
    return transactRecords(async repos => {
      const usage = await repos.quotaResourceUsageRepo.findById(usageId);
      if (!usage) throw new Error('定额资源用量不存在');
      const resource = await repos.resourceRepo.findById(usage.resourceId);
      if (!resource) throw new Error('材料或设备已失效，无法刷新快照');
      assertResourceCurrency(await repos.quotaRepo.findById(usage.quotaItemId));
      const context = payloadPricingContext(usage);
      const currentPrice = selectUsableResourcePrice(resource, await repos.resourcePriceRepo.all(), context);
      if (!currentPrice) throw new Error('当前材料或设备没有可用价格');
      assertResourceAvailableForNewUse(resource);
      assertPriceUsableForCosting(currentPrice, resource, { context: 'quota', pricingContext: context });
      const updated = { ...usage, resourceType: resource.resourceType, selectedPriceId: currentPrice.id,
        priceSnapshot: snapshotPrice(currentPrice), calculatedCost: calculateUsageCost(usage.quantityPerUnit, usage.lossRate, currentPrice.unitPrice),
        updatedAt: new Date().toISOString() };
      await repos.quotaResourceUsageRepo.upsert(updated);
      return updated;
    });
  },

  async saveUsage(payload = {}) {
    return transactRecords(async repos => {
      const quota = await repos.quotaRepo.findById(payload.quotaItemId);
      if (!quota) throw new Error('定额不存在');
      assertResourceCurrency(quota);
      const resource = await repos.resourceRepo.findById(payload.resourceId);
      if (!resource) throw new Error('材料或设备不存在');
      assertResourceAvailableForNewUse(resource);
      const quantityPerUnit = Number(payload.quantityPerUnit);
      const lossRate = Number(payload.lossRate || 0);
      if (!Number.isFinite(quantityPerUnit) || quantityPerUnit < 0) throw new Error('单位用量不能为负数');
      if (!Number.isFinite(lossRate) || lossRate < 0) throw new Error('损耗率不能为负数');
      const price = payload.selectedPriceId
        ? await repos.resourcePriceRepo.findById(payload.selectedPriceId)
        : selectUsableResourcePrice(resource, await repos.resourcePriceRepo.all(), payloadPricingContext(payload));
      if (!price || price.resourceId !== payload.resourceId) throw new Error('所选价格不存在或不属于当前材料/设备');
      assertPriceUsableForCosting(price, resource, { context: 'quota', pricingContext: payload.pricingContext || {} });
      const priceSnapshot = snapshotPrice(price);
      const usage = {
        id: payload.id || uid(),
        quotaItemId: payload.quotaItemId,
        resourceId: payload.resourceId,
        resourceType: resource.resourceType,
        quantityPerUnit,
        lossRate,
        pricingContext: { ...payload.pricingContext },
        selectedPriceId: price.id,
        priceSnapshot,
        calculatedCost: calculateUsageCost(quantityPerUnit, lossRate, priceSnapshot.unitPrice),
        updatedAt: new Date().toISOString(),
      };
      await repos.quotaResourceUsageRepo.upsert(usage);
      return usage;
    });
  },

  async calculateComposition(quotaItemId) {
    const quota = await quotaRepo.findById(quotaItemId);
    if (!quota) throw new Error('定额不存在');
    const usages = await quotaResourceUsageRepo.byQuota(quotaItemId);
    return sumUsages(usages);
  },

  async applyComposition(quotaItemId, { baseBreakdown, editBase, expectedComposition, profile } = {}) {
    return transactRecords(async repos => {
      if (profile && profile !== getDataProfile()) throw new Error('资料库已切换，请重新打开定额');
      const quota = await repos.quotaRepo.findById(quotaItemId);
      if (!quota) throw new Error('定额不存在');
      assertResourceCurrency(quota);
      if (editBase) assertQuotaPricingUnchanged(editBase, quota);
      const usages = (await repos.quotaResourceUsageRepo.all()).filter(row => row.quotaItemId === quotaItemId);
      const composition = sumUsages(usages);
      if (expectedComposition && (composition.material !== expectedComposition.material || composition.equipment !== expectedComposition.equipment)) {
        throw Object.assign(new Error('材料或设备的用量、价格已变化，请核对新合计后再应用'), { code: 'QUOTA_COMPOSITION_CHANGED' });
      }
      if (baseBreakdown != null) validateBaseBreakdown(baseBreakdown);
      const breakdown = { ...normalizeQuotaBreakdown(baseBreakdown ?? quota.breakdown), 材料: composition.material, 设备: composition.equipment };
      const priceTotal = roundCost(Object.values(breakdown).reduce((sum, value) => sum + value, 0));
      const updated = { ...quota, breakdown, useBreakdown: true, breakdownOrigin: '资源组成', priceTotal,
        priceStatus: quotaPriceStatus(priceTotal), priceMissing: false, updatedAt: new Date().toISOString() };
      recordQuotaPrice(quota, updated, { kind: 'composition', reason: '应用材料和设备用量及价格快照' });
      await repos.quotaRepo.upsert(updated);
      return updated;
    });
  },
};

function assertResourceCurrency(quota) {
  if (quota?.currency && quota.currency !== 'CNY') throw new Error(`材料和设备价格以 CNY 计价，当前定额使用 ${quota.currency}`);
}

function sumUsages(usages) {
  const material = roundCost(usages.filter(item => item.resourceType === 'material').reduce((sum, item) => sum + Number(item.calculatedCost || 0), 0));
  const equipment = roundCost(usages.filter(item => item.resourceType === 'equipment').reduce((sum, item) => sum + Number(item.calculatedCost || 0), 0));
  return { material, equipment, total: roundCost(material + equipment) };
}

function roundCost(value) {
  return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
}

function calculateUsageCost(quantityPerUnit, lossRate, unitPrice) {
  return roundCost(Number(quantityPerUnit || 0) * (1 + Number(lossRate || 0) / 100) * Number(unitPrice || 0));
}

function payloadPricingContext(value = {}) {
  return { ...value.pricingContext, priceBasis: 'delivered' };
}

function snapshotPrice(price = {}) {
  return {
    unitPrice: Number(price.unitPrice),
    priceBasis: price.priceBasis || '',
    sourceType: price.sourceType || '',
    taxIncluded: Boolean(price.taxIncluded),
    taxRate: Number(price.taxRate || 0),
    region: { ...(price.region || {}) },
    priceDate: price.priceDate || '',
    validFrom: price.validFrom || '',
    validTo: price.validTo || '',
    supplier: price.supplier || '',
    installationScope: price.installationScope || '',
    sourceName: price.supplier || price.sourceType || '',
  };
}

export function getUsageComparisonReasons(usage, resource, currentPrice) {
  if (!resource) return ['resourceMissing'];
  const reasons = [];
  if (resource.status === 'inactive') reasons.push('resourceInactive');
  if (!currentPrice) return [...reasons, 'currentPriceMissing'];
  if (usage.resourceType !== resource.resourceType) reasons.push('resourceType');
  if (usage.selectedPriceId !== currentPrice.id) reasons.push('selectedPriceId');
  const fields = ['unitPrice', 'priceBasis', 'sourceType', 'supplier', 'priceDate', 'validFrom', 'validTo', 'taxIncluded', 'taxRate', 'installationScope'];
  fields.forEach(field => {
    if (String(usage.priceSnapshot?.[field] ?? '') !== String(currentPrice[field] ?? '')) reasons.push(field);
  });
  if (JSON.stringify(normalizeRegion(usage.priceSnapshot?.region)) !== JSON.stringify(normalizeRegion(currentPrice.region))) reasons.push('region');
  return reasons;
}

function normalizeRegion(region = {}) {
  return {
    province: String(region?.province || ''),
    city: String(region?.city || ''),
    district: String(region?.district || ''),
  };
}

function validateBaseBreakdown(breakdown) {
  if (!breakdown || typeof breakdown !== 'object' || Array.isArray(breakdown)) throw new Error('分项费用格式无效');
  QUOTA_BREAKDOWN_KEYS.forEach(key => {
    if (!Object.prototype.hasOwnProperty.call(breakdown, key)) throw new Error(`缺少分项费用「${key}」`);
    const value = Number(breakdown[key]);
    if (!Number.isFinite(value) || value < 0) throw new Error(`分项费用「${key}」必须是非负数`);
  });
}
