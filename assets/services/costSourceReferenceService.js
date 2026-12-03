import { boqRepo, projectRepo, quotaRepo, resourcePriceRepo, resourceRepo } from '../data/repository.js?v=6.15';
import { categoryGuess } from '../utils/stats.js?v=6.15';
import { normalizeQuotaBreakdown } from '../utils/quotaBreakdown.js?v=6.15';
import { normalizeCurrency } from '../utils/currency.js?v=6.15';
import { calendarDate, projectPricingBasis, pricingRegionOf, taxStatusLabel } from '../utils/pricingBasis.js?v=6.15';
import { localDateKey } from '../utils/localDate.js?v=6.15';
import { indicatorService } from './indicatorService.js?v=6.15';
import { isPriceEffective } from './resourcePriceService.js?v=6.15';
import { roundMoney } from '../utils/costing.js?v=6.15';

const LINKED_PRICE_SOURCES = ['history', 'enterprise_quota', 'resource'];

export const costSourceReferenceService = {
  async list(line = {}, source = '') {
    const project = await projectRepo.findById(line.projectId);
    if (source === 'history') {
      const [projects, lines] = await Promise.all([projectRepo.all(), boqRepo.all()]);
      return rankHistoryReferences(line, projects, lines, project);
    }
    if (source === 'enterprise_quota') return rankQuotaReferences(line, await quotaRepo.all(), project);
    if (source === 'resource') {
      const [resources, prices] = await Promise.all([resourceRepo.all(), resourcePriceRepo.all()]);
      return rankResourceReferences(line, resources, prices, project);
    }
    if (source === 'experience') return rankIndicatorReferences(line, await indicatorService.list());
    return [];
  },
};

function withPriceValidation(reference, line, project, sourceUnit, { scopedRegion, validity = false, unavailable = '' } = {}) {
  const basis = projectPricingBasis(project || {});
  const targetRegion = basis.pricingRegion;
  const reasons = [];
  if (!Number.isFinite(reference.unitPrice) && !unavailable) reasons.push('来源没有可用单价');
  if (!sameUnit(line.unit, sourceUnit)) reasons.push('单位不一致');
  if (unavailable) reasons.push(unavailable);
  if (!basis.currency || !reference.currency) reasons.push('项目或来源币种待核对');
  else if (basis.currency !== reference.currency) reasons.push(`币种不一致（项目 ${basis.currency}，来源 ${reference.currency}）`);
  if (reference.scopeProjectId && reference.scopeProjectId !== project?.id) reasons.push('价格限定用于其他项目');
  if (scopedRegion) {
    const sourceRegion = reference.region;
    const overlaps = Object.keys(sourceRegion).every(key => !sourceRegion[key] || sourceRegion[key] === targetRegion[key]);
    const specificToTarget = Boolean(reference.scopeProjectId && reference.scopeProjectId === project?.id);
    if (!overlaps) reasons.push('价格适用地区与项目不匹配');
    else if (!Object.values(sourceRegion).some(Boolean) && Object.values(targetRegion).some(Boolean) && !specificToTarget) {
      reasons.push('价格适用地区待核对');
    }
  }
  if (validity && reference.status !== 'withdrawn') {
    reasons.push(...validityIssues(reference, basis));
  }
  return { ...reference, canApplyPrice: reasons.length === 0, applyIssues: reasons };
}

function validityIssues(reference, basis) {
  const from = calendarDate(reference.validFrom || reference.date);
  const to = calendarDate(reference.validTo);
  if (!from || (reference.validTo && !to) || (to && to < from)) return ['价格有效期待核对'];
  const today = localDateKey();
  const validity = { ...reference, validFrom: from, validTo: to };
  if (!isPriceEffective(validity, today)) return [to && to < today ? '价格已过期' : '价格尚未生效'];
  if (!basis.pricingDate && basis.priceYear && basis.priceYear !== today.slice(0, 4)) return ['请补填项目计价日期'];
  if (!isPriceEffective(validity, basis.pricingDate || today)) return ['价格有效期未覆盖项目计价日期'];
  return [];
}

function regionLabel(region) {
  return Object.values(region).filter(Boolean).join(' · ');
}

function quotaReference(line, quota, project) {
  const unitPrice = optionalNumber(quota.priceTotal);
  const breakdown = normalizeQuotaBreakdown(quota.breakdown);
  const priced = unitPrice != null && unitPrice > 0 && quota.priceMissing !== true && quota.priceStatus !== 'missing';
  const currency = normalizeCurrency(quota.currency, '');
  const region = pricingRegionOf(quota);
  const composition = Object.entries(breakdown)
    .filter(([, value]) => Number(value) !== 0)
    .map(([key, value]) => `${key} ${number(value)}`)
    .join('、');
  return withPriceValidation({
    id: `enterprise-quota:${quota.id}`, source: 'enterprise_quota', sourceId: quota.id, quotaItemId: quota.id,
    label: `${quota.code ? `${quota.code} · ` : ''}${quota.name || '未命名企业定额'}`,
    detail: [quota.category || '未分类', quota.unit || '无单位', currency || '币种待核对', regionLabel(region), quota.version ? `版本 ${quota.version}` : '', composition || '暂无价格组成'].filter(Boolean).join(' · '),
    unitPrice, currency, region, date: quota.updatedAt || quota.createdAt || '', version: quota.version || '', breakdown,
    score: matchScore(line, quota) + (line.quotaItemId && line.quotaItemId === quota.id ? 80 : 0) + (priced ? 8 : 0),
  }, line, project, quota.unit, { scopedRegion: Boolean(regionLabel(region)), unavailable: priced ? '' : '定额单价待补' });
}

export function rankQuotaReferences(line = {}, quotas = [], project) {
  return sortReferences(quotas.map(quota => quotaReference(line, quota, project)), 100);
}

function historyReference(line, candidate, sourceProject, project) {
  const basis = projectPricingBasis(sourceProject || {});
  const costPrice = optionalNumber(candidate.costUnitPrice);
  const unitPrice = costPrice ?? optionalNumber(candidate.unitPrice);
  const currency = costPrice == null && candidate.sourceCurrency
    ? normalizeCurrency(candidate.sourceCurrency, '') : basis.currency;
  const region = basis.pricingRegion;
  const priceName = costPrice != null ? '历史内部成本价' : '历史投标综合价';
  return withPriceValidation({
    id: `history:${candidate.id}`, source: 'history', sourceId: candidate.id, projectId: candidate.projectId,
    label: `${sourceProject?.name || '历史项目'} · ${candidate.name || '未命名清单'}`,
    detail: [candidate.code || '未编码', candidate.unit || '无单位', priceName, currency || '币种待核对', regionLabel(region), basis.pricingDate || basis.priceYear, basis.stage].filter(Boolean).join(' · '),
    unitPrice, currency, region, date: sourceProject?.archivedAt || sourceProject?.updatedAt || candidate.costUpdatedAt || '',
    score: matchScore(line, candidate) + (sourceProject?.status === 'archived' ? 12 : 0) + (costPrice != null ? 8 : 0),
  }, line, project, candidate.unit, { scopedRegion: true });
}

export function rankHistoryReferences(line = {}, projects = [], lines = [], project) {
  const projectMap = new Map(projects.map(item => [item.id, item]));
  const target = project || projectMap.get(line.projectId);
  return sortReferences(lines
    .filter(candidate => candidate.id !== line.id && candidate.projectId !== line.projectId)
    .map(candidate => historyReference(line, candidate, projectMap.get(candidate.projectId), target))
    .filter(candidate => candidate.unitPrice != null && candidate.score > 0), 20);
}

function resourceReference(line, resource, price, project) {
  const score = textScore(`${line.name || ''} ${line.feature || ''} ${line.code || ''}`, `${resource?.name || ''} ${resource?.specModel || resource?.specification || ''} ${resource?.code || ''}`)
    + (resource?.preferredPriceId === price.id ? 10 : 0);
  const sourceLabel = ({ official: '官方信息价', supplier_quote: '供应商报价', transaction: '历史成交价' })[price.sourceType] || price.sourceType || '价格记录';
  const basisLabel = ({ ex_factory: '出厂价', delivered: '到场价', installed_composite: '安装综合价' })[price.priceBasis] || price.priceBasis;
  const currency = normalizeCurrency(price.currency, '');
  const region = pricingRegionOf(typeof price.region === 'object' ? { pricingRegion: price.region } : price);
  const from = price.validFrom || price.priceDate || '';
  const scopeProjectId = price.projectId || '';
  const sourceUnitPrice = optionalNumber(price.unitPrice);
  const recordedTaxRate = optionalNumber(price.taxRate);
  // Existing price records also use zero when the source rate was never entered.
  const taxRate = recordedTaxRate > 0 && recordedTaxRate <= 100 ? recordedTaxRate : null;
  let unitPrice = sourceUnitPrice;
  let taxIssue = '';
  if (price.taxIncluded === true) {
    unitPrice = taxRate && sourceUnitPrice != null ? roundMoney(sourceUnitPrice / (1 + taxRate / 100)) : null;
    if (!taxRate) taxIssue = '含税资源价的来源税率待核对';
  } else if (price.taxIncluded !== false) {
    unitPrice = null;
    taxIssue = '来源报价的含税状态待核对';
  }
  const availabilityIssue = !resource || resource.status === 'inactive' ? '材料设备不可用于新计价' : price.status === 'withdrawn' ? '价格已撤回' : '';
  return withPriceValidation({
    id: `resource:${price.id}`, source: 'resource', sourceId: price.id, resourceId: price.resourceId,
    label: [resource?.name || '材料设备', resource?.specModel || resource?.specification].filter(Boolean).join(' · '),
    detail: [sourceLabel, basisLabel, price.supplier, price.priceDate || '价格日期待核对', resource?.unit || '无单位',
      currency || '币种待核对', taxStatusLabel(price.taxIncluded), taxRate ? `来源税率 ${taxRate}%` : '',
      regionLabel(region) || '适用地区待核对',
      scopeProjectId ? `限定项目 ${scopeProjectId}` : '',
      `有效期 ${from || '起始日期待核对'} – ${price.validTo || '无截止日期'}`,
    ].filter(Boolean).join(' · '),
    unitPrice, sourceUnitPrice, taxRate, currency, region, scopeProjectId, priceBasis: price.priceBasis,
    taxIncluded: price.taxIncluded, date: price.priceDate || '',
    validFrom: from, validTo: price.validTo || '', status: price.status, score,
  }, line, project, resource?.unit, { scopedRegion: true, validity: true, unavailable: availabilityIssue || taxIssue });
}

export function rankResourceReferences(line = {}, resources = [], prices = [], project) {
  const resourceMap = new Map(resources.map(item => [item.id, item]));
  return sortReferences(prices
    .filter(price => optionalNumber(price.unitPrice) != null)
    .map(price => resourceReference(line, resourceMap.get(price.resourceId), price, project))
    .filter(candidate => candidate.score > 0), 20);
}

export function isLinkedPriceSource(source) {
  return LINKED_PRICE_SOURCES.includes(source);
}

export async function validateCurrentCostReference(line, project, source, reference, repos) {
  const id = reference?.sourceId;
  let current;
  if (source === 'enterprise_quota' && id) {
    const quota = await repos.quotaRepo.findById(id);
    if (quota) current = quotaReference(line, quota, project);
  } else if (source === 'history' && id) {
    const candidate = await repos.boqRepo.findById(id);
    if (candidate && candidate.id !== line.id && candidate.projectId !== line.projectId) {
      current = historyReference(line, candidate, await repos.projectRepo.findById(candidate.projectId), project);
    }
  } else if (source === 'resource' && id) {
    const price = await repos.resourcePriceRepo.findById(id);
    if (price) current = resourceReference(line, await repos.resourceRepo.findById(price.resourceId), price, project);
  }
  if (!current || current.id !== reference.id) throw new Error('价格依据已变化，请重新选择来源');
  if (!current.canApplyPrice) throw new Error(current.applyIssues.join('；'));
  if (optionalNumber(reference.unitPrice) !== current.unitPrice) throw new Error('来源单价已变化，请重新选择价格');
  if (source === 'resource' && reference.sourceUnitPrice != null
    && (optionalNumber(reference.sourceUnitPrice) !== current.sourceUnitPrice || optionalNumber(reference.taxRate) !== current.taxRate)) {
    throw new Error('来源报价或税率已变化，请重新选择价格');
  }
  return { ...current, type: source, mode: 'apply' };
}

export function rankIndicatorReferences(line = {}, indicators = []) {
  const category = categoryGuess(line.name || '');
  return indicators
    .map(indicator => {
      const categoryMatch = normalize(indicator.category) && normalize(line.name).includes(normalize(indicator.category)) ? 60 : 0;
      const score = categoryMatch + textScore(`${category} ${line.name || ''}`, `${indicator.metric || ''} ${indicator.category || ''}`);
      const sourceId = indicator.key || `${indicator.typeKey || ''}:${indicator.metric || ''}`;
      return {
        id: `experience:${sourceId}`, source: 'experience', sourceId,
        label: indicator.metric || '经验指标',
        detail: [indicator.typeKey || '未分类', indicator.currency, indicator.region, indicator.year, indicator.stage, indicator.taxStatus, indicator.costScope, `中位数 ${number(indicator.median)}`, `${indicator.n || 0} 个样本`].filter(Boolean).join(' · '),
        unitPrice: null, canApplyPrice: false, date: indicator.updatedAt || '', score,
      };
    })
    .filter(candidate => candidate.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 20);
}

function sortReferences(references, limit) {
  return references.sort((a, b) => Number(b.canApplyPrice) - Number(a.canApplyPrice) || b.score - a.score || String(b.date).localeCompare(String(a.date))).slice(0, limit);
}

function matchScore(target, candidate) {
  const codeScore = target.code && candidate.code && normalize(target.code) === normalize(candidate.code) ? 100 : 0;
  const nameScore = normalize(target.name) === normalize(candidate.name) && target.name ? 80 : textScore(target.name, candidate.name);
  return codeScore + nameScore + (sameUnit(target.unit, candidate.unit) ? 10 : 0);
}

function textScore(left, right) {
  const a = normalize(left);
  const b = normalize(right);
  if (!a || !b) return 0;
  if (a === b) return 80;
  if (a.includes(b) || b.includes(a)) return 45;
  const aTokens = tokens(a);
  const bTokens = new Set(tokens(b));
  return aTokens.reduce((score, token) => score + (bTokens.has(token) ? Math.max(5, Math.min(20, token.length * 3)) : 0), 0);
}

function tokens(value) {
  return String(value || '').match(/[\u4e00-\u9fa5]{2,}|[a-z0-9]{2,}/g) || [];
}

function normalize(value) {
  return String(value || '').trim().toLowerCase().replace(/[\s\-_/()（）]/g, '');
}

function sameUnit(left, right) {
  return Boolean(normalize(left) && normalize(left) === normalize(right));
}

function optionalNumber(value) {
  if (value === '' || value === null || value === undefined) return null;
  const numberValue = Number(value);
  return Number.isFinite(numberValue) ? numberValue : null;
}

function number(value) {
  return Number(value || 0).toLocaleString('zh-CN', { maximumFractionDigits: 2 });
}
