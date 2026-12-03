import { normalizeCurrency } from './currency.js?v=6.15';

export function calendarDate(value) {
  const text = String(value ?? '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return '';
  const date = new Date(`${text}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === text ? text : '';
}

function knownText(value) {
  const text = String(value ?? '').trim();
  return ['-', '未填写', '未知', '待核对'].includes(text) ? '' : text;
}

export function pricingRegionOf(project = {}) {
  const region = project.pricingRegion || {};
  const structured = ['province', 'city', 'district'].map(key => knownText(region[key]));
  const [province = '', city = '', district = ''] = structured.some(Boolean)
    ? structured
    : knownText(project.region).split(/\s*[·・/／]\s*/);
  return { province, city, district };
}

export function projectPricingBasis(project = {}) {
  const pricingDate = calendarDate(project.pricingDate);
  const priceYear = [project.priceYear, project.baseYear].map(knownText).find(year => /^\d{4}$/.test(year));
  const area = positiveNumber(project.area ?? project.buildingArea);
  const dailyCapacity = positiveNumber(project.dailyCapacity);
  const costScope = knownText(project.costScope);
  return {
    currency: normalizeCurrency(project.currency, ''),
    pricingRegion: pricingRegionOf(project),
    pricingDate,
    priceYear: pricingDate.slice(0, 4) || priceYear || '',
    stage: knownText(project.stage),
    taxIncluded: typeof project.taxIncluded === 'boolean' ? project.taxIncluded : null,
    costScope,
    area,
    dailyCapacity,
    areaScopeConfirmed: Boolean(area && costScope && project.areaScopeConfirmed === true),
    capacityScopeConfirmed: Boolean(dailyCapacity && costScope && project.capacityScopeConfirmed === true),
    type: knownText(project.type),
    scale: knownText(project.scale),
    structure: knownText(project.structure),
    process: knownText(project.process || project.processType),
  };
}

function positiveNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : 0;
}

export function taxStatusLabel(taxIncluded) {
  if (taxIncluded === true) return '含税';
  if (taxIncluded === false) return '未税';
  return '';
}
