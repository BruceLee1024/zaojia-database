import { esc, fmt, fmtMoney } from '../utils/dom.js?v=6.15';

export function samplePricingLabel(dims, date) {
  return [dims.currency || '币种待核对', dims.region, date || dims.year, dims.stage, dims.taxStatus || '含税状态待核对', dims.costScope || '费用范围待核对'].join(' · ');
}

export function caseMoney(value, currency) {
  if (!Number.isFinite(value)) return '—';
  return currency ? `${fmtMoney(value, currency)} ${currency}` : `${fmt(value)}（币种待核对）`;
}

export function sampleEvidenceList(samples, valueLabel) {
  if (!samples?.length) return '<p class="text-xs text-slate-500">无入选项目</p>';
  return `<ul class="divide-y divide-slate-100 text-sm">${samples.map(sample => `
    <li class="flex flex-wrap items-start justify-between gap-x-3 gap-y-1 py-2">
      <div class="min-w-0"><div class="font-medium text-slate-800">${esc(sample.projectName)}</div>
      <div class="text-xs leading-5 text-slate-500">${esc(samplePricingLabel(sample.dims, sample.pricingDate))}${sample.sourceType === 'version' ? ' · 报价版本' : ''}${sample.sourceStatus === 'candidate' ? ' · 候选' : ''}</div></div>
      <span class="shrink-0 tabular-nums text-slate-700">${esc(valueLabel(sample))}</span>
    </li>`).join('')}</ul>`;
}
