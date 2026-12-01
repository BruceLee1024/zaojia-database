// 视图：独立清单库
import { boqLibraryService } from '../services/boqLibraryService.js?v=6.15&build=20261127r1';
import { calculateQuotaRelations, defaultQuotaLink } from '../services/boqQuotaRelationService.js?v=6.15';
import { quotaPrice, quotaStatus, quotaUnitsPerLineUnit } from '../utils/quotaPricing.js?v=6.15';
import { suggestLibraryItem } from '../services/aiAssistService.js?v=6.15';
import { projectRepo, quotaRepo } from '../data/repository.js?v=6.15';
import { getDataProfile } from '../data/storage.js?v=6.15';
import { exportBoqLibraryExcel, exportImportTemplate } from '../data/excel.js?v=6.15&build=20261127r1';
import { fmtMoney, esc, openModal, closeModal, toast, scopedDom } from '../utils/dom.js?v=6.15';
import { ICONS } from '../utils/icons.js?v=6.15';
import { QUOTA_BREAKDOWN_KEYS } from '../utils/quotaBreakdown.js?v=6.15';

const state = { keyword: '', selectedId: '' };
let items = [];

export async function render(workspace = document.getElementById('workspace'), { preserveSelection = false } = {}) {
  const route = window.__app && window.__app.state ? window.__app.state.routeParams || {} : {};
  if (!preserveSelection) {
    if (route.keyword != null || route.resetFilters) state.keyword = route.keyword || '';
    state.selectedId = route.selectedId || '';
  }
  window.__boqLibrary = { select: id => select(workspace, id), create, edit, apply, copy, importExcel, exportLibrary };
  workspace.innerHTML = `
    <div class="page-frame library-workbench h-full flex flex-col">
      <section class="library-toolbar library-toolbar--compact">
        <div class="library-filter-row"><div class="relative"><input id="libKeyword" value="${esc(state.keyword)}" placeholder="搜索清单编码 / 名称 / 项目特征" class="h-10 w-full border px-3 text-sm" /></div><div class="library-filter-controls"><button id="libTemplate" class="h-10 px-3 border border-slate-300 bg-white text-sm text-slate-700">下载组合模板</button><button onclick="window.__boqLibrary.exportLibrary()" class="h-10 px-3 border border-slate-300 bg-white text-sm text-slate-700">导出清单库</button><button id="libImport" class="h-10 px-3 border border-teal-300 bg-white text-sm text-teal-700">导入 Excel</button><button onclick="window.__boqLibrary.create()" class="h-10 px-4 brand-bg text-white text-sm">新建清单</button></div></div>
      </section>
      <div id="libraryMetrics" class="library-summary-grid library-summary-grid--4"></div>
      <div id="librarySplit" class="library-split ${state.selectedId ? 'library-split--detail' : 'library-split--list-only'}"><section class="library-list-pane overflow-auto"><table class="w-full text-sm"><thead class="sticky top-0 bg-slate-50"><tr><th class="p-3 text-left">清单编码</th><th class="p-3 text-left">清单名称</th><th class="p-3 text-left">项目特征</th><th class="p-3 text-left">单位</th><th class="p-3 text-right">默认工程量</th><th class="p-3 text-left">人材机组成</th><th class="p-3 text-center">关联定额</th></tr></thead><tbody id="libraryRows"></tbody></table></section><aside id="libraryDetail" class="library-detail-pane"></aside></div>
    </div>`;
  const document = scopedDom(workspace);
  document.getElementById('libImport').onclick = importExcel;
  document.getElementById('libTemplate').onclick = () => exportImportTemplate('boq_quota_bundle').catch(error => toast(error.message || '模板下载失败', 'error'));
  document.getElementById('libKeyword').oninput = function (event) { state.keyword = event.target.value; renderRows(workspace); };
  await renderRows(workspace);
}

async function renderRows(workspace = document.getElementById('workspace')) {
  const document = scopedDom(workspace);
  items = await boqLibraryService.list({ keyword: state.keyword });
  if (state.selectedId && !items.some(function (item) { return item.id === state.selectedId; })) state.selectedId = '';
  const all = await boqLibraryService.list({});
  const refs = all.reduce(function (sum, item) { return sum + (Number(item.referenceCount) || 0); }, 0);
  const water = all.filter(function (item) { return /水处理|污水/.test((item.major || '') + (item.scope || '')); }).length;
  const added = all.filter(function (item) { return (item.createdAt || '').slice(0, 7) === new Date().toISOString().slice(0, 7); }).length;
  document.getElementById('libraryMetrics').innerHTML = buildLibraryMetricCards({ total: all.length, water, added, references: refs }).map(metric).join('');
  document.getElementById('libraryRows').innerHTML = items.length ? items.map(function (item) { return `<tr data-library-id="${item.id}" class="border-t cursor-pointer hover:bg-teal-50 ${item.id === state.selectedId ? 'bg-teal-50' : ''}"><td class="p-3 text-teal-700">${esc(item.code || '-')}</td><td class="p-3 font-medium">${esc(item.name)}</td><td class="p-3 text-slate-500">${esc(item.feature || '-')}</td><td class="p-3">${esc(item.unit)}</td><td class="p-3 text-right">${item.defaultQty || 0}</td><td class="p-3">${breakdownSummary(item.referenceBreakdown)}</td><td class="p-3 text-center"><span class="badge ${item.quotaCount ? 'badge-green' : 'badge-gray'}">${item.quotaCount || 0} 条</span></td></tr>`; }).join('') : '<tr><td colspan="7" class="p-12 text-center text-slate-400">暂无清单，可新建或导入 Excel。</td></tr>';
  document.querySelectorAll('[data-library-id]').forEach(function (row) { row.onclick = function () { select(workspace, row.dataset.libraryId); }; });
  renderDetail(workspace, items.find(function (item) { return item.id === state.selectedId; }));
  const split = document.getElementById('librarySplit');
  split?.classList.toggle('library-split--detail', Boolean(state.selectedId));
  split?.classList.toggle('library-split--list-only', !state.selectedId);
}

const METRIC_TONES = {
  blue: { surface: 'icon-surface-blue', note: 'text-blue-700' },
  teal: { surface: 'icon-surface-teal', note: 'text-teal-700' },
  amber: { surface: 'icon-surface-amber', note: 'text-amber-700' },
  slate: { surface: 'icon-surface-slate', note: 'text-slate-500' },
};

export function buildLibraryMetricCards({ total = 0, water = 0, added = 0, references = 0 } = {}) {
  const number = function (value) { return Number(value || 0).toLocaleString('en-US'); };
  const ratio = total ? `${Math.round(water / total * 1000) / 10}%` : '0%';
  return [
    { label: '清单总数', value: number(total), unit: '个', note: '全部标准清单', icon: ICONS.resource.boq, tone: 'blue' },
    { label: '水处理工程清单', value: number(water), unit: '个', note: `占比 ${ratio}`, icon: 'water_drop', tone: 'teal' },
    { label: '本月新增清单', value: number(added), unit: '个', note: '本月新增', icon: ICONS.action.add, tone: 'blue' },
    { label: '被引用次数', value: number(references), unit: '次', note: '累计引用', icon: 'trending_up', tone: 'amber' },
  ];
}

function metric(card) {
  const tone = METRIC_TONES[card.tone] || METRIC_TONES.blue;
  return `<div class="library-metric-card px-4 py-3"><div class="kpi-content-top flex h-full gap-3"><div class="icon-surface ${tone.surface}"><span class="material-symbols-outlined icon-kpi">${card.icon}</span></div><div class="min-w-0"><div class="text-xs font-medium text-slate-500">${esc(card.label)}</div><div class="mt-1 flex items-baseline gap-2"><span class="text-2xl font-semibold leading-tight tabular-nums text-slate-950">${esc(card.value)}</span><span class="text-xs text-slate-500">${esc(card.unit)}</span></div><div class="mt-1 text-xs font-medium ${tone.note}">${esc(card.note)}</div></div></div></div>`;
}
function select(workspace, id) { state.selectedId = id; render(workspace, { preserveSelection: true }); }
async function exportLibrary() {
  try {
    const rows = await boqLibraryService.list({});
    await exportBoqLibraryExcel(rows);
    toast(`已导出 ${rows.length} 条清单及关联定额信息`, 'success');
  } catch (error) { toast(error?.message || '清单库导出失败', 'error'); }
}
export function getLibraryDetailSummary(item = {}) {
  const source = String(item.source || '').trim();
  const version = String(item.version || '').trim();
  const project = String(item.lastReferencedProjectName || '').trim();
  const date = String(item.lastReferencedAt || '').slice(0, 10);
  return {
    code: String(item.code || '').trim() || '未编码',
    sourceLabel: [source || '未标注来源', version].filter(Boolean).join(' · '),
    statusLabel: item.status === 'inactive' ? '已停用' : '启用',
    qty: String(item.defaultQty ?? 0),
    quotaCount: Number(item.quotaCount ?? item.quotaRelations?.length ?? item.quotaItemIds?.length) || 0,
    referenceLabel: `${Number(item.referenceCount) || 0} 次`,
    lastReference: [project, date].filter(Boolean).join(' · ') || '尚未引用',
  };
}

export function buildLibraryEditPayload(existing = {}, fields = {}) {
  const clean = function (value) { return String(value ?? '').trim(); };
  const quotaItemIds = Array.isArray(fields.quotaItemIds) ? fields.quotaItemIds : [];
  return {
    ...existing,
    code: clean(fields.code), name: clean(fields.name), feature: clean(fields.feature), unit: clean(fields.unit),
    defaultQty: Number(fields.defaultQty) || 0,
    major: clean(fields.major), scope: clean(fields.scope), structureGroup: clean(fields.structureGroup),
    source: clean(fields.source), version: clean(fields.version), status: fields.status === 'inactive' ? 'inactive' : 'active',
    note: clean(fields.note), quotaItemIds: [...new Set(quotaItemIds.map(clean).filter(Boolean))],
  };
}

export function applyLibraryAISuggestions(fields = {}, selectedQuotaIds = [], result = {}) {
  const editable = new Set(['feature', 'unit', 'major', 'scope', 'structureGroup']);
  const nextFields = {};
  (result.suggestions || []).forEach(function (suggestion) {
    if (suggestion.apply && editable.has(suggestion.field)) nextFields[suggestion.field] = suggestion.suggestedValue;
  });
  const quotaItemIds = [...new Set([...(selectedQuotaIds || []), ...(result.quotaSuggestions || []).filter(function (suggestion) { return suggestion.apply; }).map(function (suggestion) { return suggestion.quotaId; }).filter(Boolean)])];
  return { fields: nextFields, quotaItemIds };
}

function renderDetail(workspace, item) {
  const target = workspace.querySelector('#libraryDetail');
  if (!target) return;
  if (!item) {
    target.innerHTML = `<div class="h-full flex items-center justify-center p-8 text-center"><div><div class="icon-surface icon-surface-slate mx-auto mb-3"><span class="material-symbols-outlined icon-empty">${ICONS.resource.boq}</span></div><div class="font-semibold text-slate-700">选择清单查看详情</div><div class="mt-1 text-sm text-slate-500">从左侧列表选择一条标准清单。</div></div></div>`;
    return;
  }
  const detail = getLibraryDetailSummary(item);
  target.innerHTML = `<div class="h-full flex flex-col"><div class="shrink-0 border-b border-slate-200 px-4 py-4"><div class="flex items-start justify-between gap-3"><div class="min-w-0"><div class="text-xs font-semibold text-teal-700">${esc(detail.code)}</div><h2 class="mt-2 text-xl font-semibold leading-7 text-slate-950">${esc(item.name || '未命名清单')}</h2><div class="mt-2 flex flex-wrap gap-2"><span class="badge badge-blue">${esc(detail.sourceLabel)}</span><span class="rounded border px-2 py-0.5 text-xs ${item.status === 'inactive' ? 'border-slate-200 bg-slate-50 text-slate-500' : 'border-emerald-200 bg-emerald-50 text-emerald-700'}">${esc(detail.statusLabel)}</span></div></div><span class="material-symbols-outlined icon-page text-slate-300">article</span></div></div><div class="flex-1 min-h-0 overflow-auto scroll-thin p-4 space-y-5"><div class="grid grid-cols-3 divide-x divide-slate-200 rounded-lg border border-slate-200 bg-slate-50">${detailMetric('单位', item.unit || '-')}${detailMetric('参考组成价', item.referencePriceStatus === 'missing' && item.quotaCount ? '待核对' : item.quotaCount ? fmtMoney(item.referenceUnitPrice, item.referenceCurrency) : '-')}${detailMetric('套用定额', `${detail.quotaCount} 项`)}</div>${breakdownSection(item.referenceBreakdown, detail.quotaCount)}${detailSection('项目特征', item.feature || '未填写项目特征。', 'whitespace-pre-line')}${quotaRelationsSection(item)}${detailSection('适用信息', `<div class="grid grid-cols-2 gap-3"><div><div class="text-xs text-slate-500">专业</div><div class="mt-1 text-sm text-slate-700">${esc(item.major || '未设置')}</div></div><div><div class="text-xs text-slate-500">适用范围</div><div class="mt-1 text-sm text-slate-700">${esc(item.scope || '未设置')}</div></div><div><div class="text-xs text-slate-500">结构分组</div><div class="mt-1 text-sm text-slate-700">${esc(item.structureGroup || '未设置')}</div></div><div><div class="text-xs text-slate-500">版本</div><div class="mt-1 text-sm text-slate-700">${esc(item.version || '未设置')}</div></div></div>`, 'raw')}${detailSection('引用记录', `<div class="flex items-center justify-between gap-4"><div><div class="text-xs text-slate-500">累计被引用</div><div class="mt-1 text-lg font-semibold tabular-nums text-slate-900">${esc(detail.referenceLabel)}</div></div><div class="min-w-0 text-right"><div class="text-xs text-slate-500">最近引用</div><div class="mt-1 truncate text-sm text-slate-700" title="${esc(detail.lastReference)}">${esc(detail.lastReference)}</div></div></div>`, 'raw')}${item.note ? detailSection('备注', item.note, 'whitespace-pre-line') : ''}</div><div class="shrink-0 border-t border-slate-200 bg-white p-4"><button onclick="window.__boqLibrary.edit()" class="mb-2 h-10 w-full border border-teal-700 text-sm text-teal-700 flex items-center justify-center gap-1.5"><span class="material-symbols-outlined icon-action">${ICONS.action.edit}</span>编辑清单</button><button type="button" onclick="window.__boqLibrary.copy()" class="mb-2 h-9 w-full border border-slate-300 text-sm">复制清单</button><button onclick="window.__boqLibrary.apply()" class="h-10 w-full text-sm brand-bg text-white flex items-center justify-center gap-1.5"><span class="material-symbols-outlined icon-action">${ICONS.action.apply}</span>加入项目清单</button><div class="mt-2 text-center text-xs text-slate-500">套用时会复制当前定额关系和价格快照，项目内可独立调整。</div></div></div>`;
}

function breakdownSummary(breakdown = {}) {
  const labels = { 人工: '人', 材料: '材', 设备: '设', 机械: '机' };
  const values = Object.entries(labels).filter(([key]) => Number(breakdown[key] || 0)).map(([key, label]) => `${label}${Number(breakdown[key]).toLocaleString('zh-CN', { maximumFractionDigits: 2 })}`);
  return values.length ? `<span class="text-xs text-slate-600">${esc(values.join(' · '))}</span>` : '<span class="text-xs text-slate-400">-</span>';
}

function breakdownSection(breakdown = {}, quotaCount = 0) {
  if (!quotaCount) return `<section><div class="mb-2 text-sm font-semibold text-slate-800">人材机组成</div><div class="rounded border border-dashed border-slate-200 py-4 text-center text-sm text-slate-400">关联定额后自动汇总人、材、机价格组成</div></section>`;
  return `<section><div class="mb-2 flex items-center justify-between"><div class="text-sm font-semibold text-slate-800">人材机组成</div><div class="text-xs text-slate-500">按每计量单位汇总</div></div><div class="grid grid-cols-4 gap-2">${QUOTA_BREAKDOWN_KEYS.map(key => `<div class="rounded border border-slate-200 bg-slate-50 px-2 py-2"><div class="text-xs text-slate-500">${esc(key)}</div><div class="mt-1 text-sm font-semibold tabular-nums text-slate-900">${Number(breakdown[key] || 0).toLocaleString('zh-CN', { maximumFractionDigits: 2 })}</div></div>`).join('')}</div></section>`;
}

function quotaRelationsSection(item) {
  const { rows } = calculateQuotaRelations(item.quotaRelations || [], item.defaultQty);
  const body = rows.length ? rows.map((relation, index) => {
    const quota = relation.quotaSnapshot || {};
    const value = Number(relation.quantityValue || 0);
    const contribution = relation.contributionUnitPrice;
    const status = relation.referenceStatus === 'missing' ? '<span class="badge badge-red">引用失效</span>'
      : relation.referenceStatus === 'snapshot' ? '<span class="badge badge-gray">随表快照</span>'
      : relation.quantityStatus === 'needs_review' ? '<span class="badge badge-yellow">用量待核对</span>'
      : Number(quota.priceTotal) < 0 ? '<span class="badge badge-yellow">调整</span>' : '';
    return `<div class="rounded border border-slate-200 bg-slate-50 p-3"><div class="flex items-start gap-2"><span class="text-xs text-slate-400">${index + 1}</span><div class="min-w-0 flex-1"><div class="font-medium text-slate-800">${esc(quota.code || '未编码')} · ${esc(quota.name || '未命名定额')} ${status}</div><div class="mt-1 text-xs text-slate-500">${esc(quota.unit || '-')} · ${relation.quantityBasis === 'total' ? '总套用量' : '单位含量'} ${value.toLocaleString('zh-CN')} · 快照价 ${quotaStatus(quota) === 'missing' ? '待补价' : fmtMoney(quota.priceTotal, quota.currency)}</div><div class="mt-1 text-xs font-medium ${contribution < 0 ? 'text-amber-700' : 'text-teal-700'}">贡献单价 ${relation.quantityStatus === 'needs_review' || quotaStatus(quota) === 'missing' ? '待核对' : contribution.toLocaleString('zh-CN', { maximumFractionDigits: 4 }) + ' ' + esc(quota.currency || 'CNY')}</div></div></div></div>`;
  }).join('') : '<div class="rounded border border-dashed border-slate-200 py-5 text-center text-sm text-slate-400">尚未套用定额</div>';
  return `<section><div class="mb-2 flex items-center justify-between"><div class="text-sm font-semibold text-slate-800">套用定额</div><div class="text-xs text-slate-500">${rows.length} 条关系</div></div><div class="space-y-2">${body}</div></section>`;
}

function detailMetric(label, value) { return `<div class="px-3 py-3"><div class="text-xs text-slate-500">${label}</div><div class="mt-1 text-base font-semibold tabular-nums text-slate-900">${esc(value)}</div></div>`; }
function detailSection(title, value, className) { return `<section><div class="mb-2 text-sm font-semibold text-slate-800">${title}</div><div class="text-sm leading-6 text-slate-600 ${className === 'raw' ? '' : className}">${className === 'raw' ? value : esc(value)}</div></section>`; }

async function edit() {
  const profile = getDataProfile();
  const item = await boqLibraryService.get(state.selectedId);
  if (!item) return;
  const quotas = await quotaRepo.all();
  if (profile !== getDataProfile()) return;
  const catalog = new Map(quotas.map(q => [q.id, q]));
  const entries = item.quotaRelations.map(link => ({ quota: catalog.get(link.quotaItemId) || link.quotaSnapshot, link: { ...link }, selected: true }));
  const linked = new Set(item.quotaItemIds);
  for (const quota of quotas) if (!linked.has(quota.id)) entries.push({ quota, link: null, selected: false });
  openModal('编辑清单', `<div id="libraryEditConflict" role="alert" tabindex="-1" hidden></div>${libraryEditForm(item)}`, `<button onclick="window.__modalClose()" class="px-3 py-1.5 border">取消</button><button id="libraryAIAssist" class="px-3 py-1.5 border border-teal-700 text-teal-700">AI 辅助完善</button><button id="saveLibraryEdit" class="px-3 py-1.5 bg-teal-700 text-white">保存</button>`);
  const quotaList = document.getElementById('libraryQuotaList');
  const quotaSearch = document.getElementById('libraryQuotaSearch');
  const unitInput = document.getElementById('libraryEditUnit');
  const linkFor = entry => entry.link || defaultQuotaLink({ unit: unitInput.value }, entry.quota);
  const updateCount = () => { document.getElementById('libraryQuotaCount').textContent = `已选择 ${entries.filter(e => e.selected).length} 项`; };
  function renderQuotaOptions() {
    const keyword = quotaSearch.value.trim().toLowerCase();
    quotaList.innerHTML = entries.map((entry, index) => {
      const { quota, selected } = entry, link = linkFor(entry);
      if (keyword && ![quota.code, quota.name, quota.unit].join(' ').toLowerCase().includes(keyword)) return '';
      const pending = link.quantityStatus === 'needs_review';
      return `<div data-link-index="${index}" class="grid grid-cols-[auto_1fr_88px_90px] items-center gap-2 border-b border-slate-100 px-3 py-2 text-sm">
        <input aria-label="选择${esc(quota.name)}" data-library-quota-id="${esc(quota.id)}" type="checkbox" ${selected ? 'checked' : ''}>
        <span class="min-w-0"><b>${esc(quota.name)}</b> ${esc(quota.code || '')}<span class="block text-xs text-slate-500">${esc(link.quotaSnapshot.unit || '无单位')} · 快照价 ${quotaStatus(link.quotaSnapshot) === 'missing' ? '待补价' : fmtMoney(quotaPrice(link.quotaSnapshot), link.quotaSnapshot.currency)}${link.source?.rowNumber ? ' · 原表第 ' + esc(link.source.rowNumber) + ' 行' : ''}</span></span>
        <select aria-label="套用方式" data-library-quota-basis="${esc(quota.id)}" class="h-8 border px-1 text-xs"><option value="per_unit">单位含量</option><option value="total" ${link.quantityBasis === 'total' ? 'selected' : ''}>总套用量</option></select>
        <label class="min-w-0"><input aria-label="定额套用量" data-library-quota-qty="${esc(quota.id)}" type="number" step="any" placeholder="待核量" value="${pending && !link.quantityValue ? '' : Number(link.quantityValue)}" class="h-8 w-full border px-1 text-right text-xs">
        ${pending && selected ? '<button type="button" data-confirm-qty class="text-xs text-teal-700 underline">确认用量</button>' : ''}</label></div>`;
    }).join('') || '<div class="p-3 text-xs">没有匹配的定额</div>';
    updateCount();
  }
  quotaList.onchange = event => {
    const input = event.target, index = input.closest('[data-link-index]')?.dataset.linkIndex;
    if (index == null) return;
    const entry = entries[index];
    if (input.hasAttribute('data-library-quota-id')) {
      entry.selected = input.checked;
    } else if (input.hasAttribute('data-library-quota-basis')) {
      const link = linkFor(entry);
      entry.link = { ...link, quantityBasis: input.value, quantityStatus: 'needs_review', quantityOrigin: 'manual' };
    } else return;
    renderQuotaOptions();
  };
  const setQuantity = input => {
    const entry = entries[input.closest('[data-link-index]').dataset.linkIndex];
    const supplied = input.value !== '' && Number.isFinite(input.valueAsNumber);
    entry.link = { ...linkFor(entry), quantityOrigin: 'manual', quantityStatus: supplied ? 'confirmed' : 'needs_review', quantityValue: supplied ? input.valueAsNumber : 0 };
    if (supplied) input.parentElement.querySelector('[data-confirm-qty]')?.remove();
  };
  quotaList.oninput = event => { if (event.target.hasAttribute('data-library-quota-qty')) setQuantity(event.target); };
  quotaList.onclick = event => {
    if (event.target.hasAttribute('data-confirm-qty')) setQuantity(event.target.parentElement.querySelector('input'));
  };
  let previousUnit = unitInput.value;
  unitInput.onchange = () => {
    if (previousUnit === unitInput.value) return;
    previousUnit = unitInput.value;
    for (const entry of entries) {
      if (!entry.link || entry.link.quantityBasis === 'total') continue;
      if (entry.link.quantityOrigin === 'unit') {
        const ratio = quotaUnitsPerLineUnit(unitInput.value, entry.link.quotaSnapshot.unit);
        entry.link = { ...entry.link, quantityValue: ratio ?? 0, quantityStatus: ratio === null ? 'needs_review' : 'confirmed' };
      } else entry.link.quantityStatus = 'needs_review';
    }
    renderQuotaOptions();
  };
  quotaSearch.oninput = renderQuotaOptions;
  renderQuotaOptions();
  document.getElementById('libraryAIAssist').onclick = async function () {
    const button = document.getElementById('libraryAIAssist');
    const current = {
      code: document.getElementById('libraryEditCode').value, name: document.getElementById('libraryEditName').value,
      feature: document.getElementById('libraryEditFeature').value, unit: document.getElementById('libraryEditUnit').value,
      major: document.getElementById('libraryEditMajor').value, scope: document.getElementById('libraryEditScope').value,
      structureGroup: document.getElementById('libraryEditStructureGroup').value,
    };
    button.disabled = true;
    button.textContent = 'AI 分析中…';
    try {
      const result = await suggestLibraryItem(current, quotas);
      renderLibraryAISuggestions(result, current, ids => {
        for (const entry of entries) if (ids.includes(entry.quota.id)) entry.selected = true;
        unitInput.dispatchEvent(new Event('change'));
        renderQuotaOptions();
      });
    } catch (err) {
      toast(`AI 建议生成失败：${err.message || err}`, 'error');
    } finally {
      button.disabled = false;
      button.textContent = 'AI 辅助完善';
    }
  };
  document.getElementById('saveLibraryEdit').onclick = async function () {
    if (this.disabled) return;
    this.disabled = true;
    const field = function (id) { return document.getElementById(id).value; };
    const payload = buildLibraryEditPayload(item, {
      code: field('libraryEditCode'), name: field('libraryEditName'), feature: field('libraryEditFeature'), unit: field('libraryEditUnit'), defaultQty: field('libraryEditDefaultQty'),
      major: field('libraryEditMajor'), scope: field('libraryEditScope'), structureGroup: field('libraryEditStructureGroup'), source: field('libraryEditSource'),
      version: field('libraryEditVersion'), status: document.getElementById('libraryEditStatus').value, note: field('libraryEditNote'), quotaItemIds: entries.filter(e => e.selected).map(e => e.quota.id),
    });
    payload.quotaRelations = entries.filter(entry => entry.selected).map(linkFor);
    try {
      await boqLibraryService.save(payload, { editBase: item, profile });
      closeModal();
      await render(document.getElementById('workspace'), { preserveSelection: true });
      toast('清单已更新', 'success');
    } catch (err) {
      if (err.code !== 'BOQ_LIBRARY_EDIT_CONFLICT') return toast(err.message, 'error');
      const conflict = document.getElementById('libraryEditConflict');
      if (!conflict) return;
      conflict.hidden = false;
      conflict.className = 'mb-3 rounded border border-amber-300 bg-amber-50 p-3 text-sm text-amber-950';
      conflict.innerHTML = `<div>${esc(err.message)}</div><button type="button" class="mt-2 underline">载入最新清单</button>`;
      conflict.querySelector('button').onclick = edit;
      conflict.focus();
    } finally { this.disabled = false; }
  };
}

function renderLibraryAISuggestions(result, current, selectSuggested) {
  let target = document.getElementById('libraryAISuggestions');
  if (!target) {
    document.getElementById('libraryEditFeature')?.closest('label')?.insertAdjacentHTML('afterend', '<div id="libraryAISuggestions"></div>');
    target = document.getElementById('libraryAISuggestions');
  }
  if (!target) return;
  const fieldLabel = { feature: '项目特征', unit: '单位', major: '专业', scope: '适用范围', structureGroup: '结构分组' };
  const fieldRows = (result.suggestions || []).map(function (suggestion, index) {
    return `<label class="flex gap-2 rounded border border-slate-200 p-2 text-sm"><input type="checkbox" data-library-ai-index="${index}"${suggestion.apply ? ' checked' : ''} /><span class="min-w-0"><span class="font-medium text-slate-800">${esc(fieldLabel[suggestion.field] || suggestion.field)}：${esc(suggestion.suggestedValue)}</span><span class="ml-2 text-xs ${suggestion.confidence === 'high' ? 'text-emerald-700' : 'text-amber-700'}">${esc(suggestion.confidence || 'medium')}</span><span class="mt-0.5 block text-xs text-slate-500">${esc(suggestion.reason || '')}</span></span></label>`;
  }).join('');
  const quotaRows = (result.quotaSuggestions || []).map(function (suggestion, index) {
    return `<label class="flex gap-2 rounded border border-slate-200 p-2 text-sm"><input type="checkbox" data-library-ai-quota-index="${index}"${suggestion.apply ? ' checked' : ''} /><span class="min-w-0"><span class="font-medium text-slate-800">${esc(suggestion.name || '未命名定额')}</span><span class="ml-2 text-xs text-teal-700">${esc(suggestion.code || '')}</span><span class="ml-2 text-xs text-slate-500">${esc(suggestion.unit || '-')} · ${esc(suggestion.confidence || 'medium')}</span><span class="mt-0.5 block text-xs text-slate-500">${esc(suggestion.reason || '')}</span></span></label>`;
  }).join('');
  target.innerHTML = `<section class="rounded-lg border border-teal-200 bg-teal-50 p-3"><div class="font-medium text-teal-900">AI 辅助建议</div><div class="mt-0.5 text-xs text-teal-800">${esc(result.summary || '')}${result.source === 'remote' ? ' · 已使用远端增强' : ' · 本地规则'}</div>${result.warnings?.length ? `<div class="mt-2 text-xs text-amber-700">${esc(result.warnings.join('；'))}</div>` : ''}<div class="mt-3 space-y-2">${fieldRows || '<div class="text-sm text-slate-500">暂无字段建议</div>'}</div>${quotaRows ? `<div class="mt-3 border-t border-teal-200 pt-3"><div class="mb-2 text-sm font-medium text-slate-800">推荐关联定额</div><div class="space-y-2">${quotaRows}</div></div>` : ''}<div class="mt-3 flex justify-end"><button id="applyLibraryAISuggestions" class="h-8 px-3 border border-teal-700 bg-white text-sm text-teal-700">应用选中建议</button></div></section>`;
  document.getElementById('applyLibraryAISuggestions').onclick = function () {
    const selectedFields = (result.suggestions || []).map(function (suggestion, index) { return { ...suggestion, apply: document.querySelector(`[data-library-ai-index="${index}"]`)?.checked || false }; });
    const selectedQuotas = (result.quotaSuggestions || []).map(function (suggestion, index) { return { ...suggestion, apply: document.querySelector(`[data-library-ai-quota-index="${index}"]`)?.checked || false }; });
    const applied = applyLibraryAISuggestions(current, [], { suggestions: selectedFields, quotaSuggestions: selectedQuotas });
    Object.entries(applied.fields).forEach(function ([field, value]) {
      const input = document.getElementById(`libraryEdit${field.charAt(0).toUpperCase()}${field.slice(1)}`);
      if (input) input.value = value;
    });
    selectSuggested(applied.quotaItemIds);
    toast('已应用选中的 AI 建议，保存后才会更新清单库。', 'success');
  };
}

function libraryEditForm(item) {
  const value = function (field) { return esc(item[field] ?? ''); };
  return `<div class="max-h-[65vh] space-y-4 overflow-auto pr-1 text-sm"><div class="grid grid-cols-2 gap-3"><label>清单编码<input id="libraryEditCode" value="${value('code')}" class="mt-1 h-9 w-full border px-2" /></label><label>清单名称 <span class="text-red-600">*</span><input id="libraryEditName" value="${value('name')}" class="mt-1 h-9 w-full border px-2" /></label><label>单位 <span class="text-red-600">*</span><input id="libraryEditUnit" value="${value('unit')}" class="mt-1 h-9 w-full border px-2" /></label><label>默认工程量<input id="libraryEditDefaultQty" type="number" min="0" step="any" value="${value('defaultQty')}" class="mt-1 h-9 w-full border px-2" /></label></div><label class="block">项目特征<textarea id="libraryEditFeature" class="mt-1 min-h-16 w-full border px-2 py-1.5">${value('feature')}</textarea></label><div class="grid grid-cols-2 gap-3"><label>专业<input id="libraryEditMajor" value="${value('major')}" class="mt-1 h-9 w-full border px-2" /></label><label>适用范围<input id="libraryEditScope" value="${value('scope')}" class="mt-1 h-9 w-full border px-2" /></label><label>结构分组<input id="libraryEditStructureGroup" value="${value('structureGroup')}" class="mt-1 h-9 w-full border px-2" /></label><label>来源<input id="libraryEditSource" value="${value('source')}" class="mt-1 h-9 w-full border px-2" /></label><label>版本<input id="libraryEditVersion" value="${value('version')}" class="mt-1 h-9 w-full border px-2" /></label><label>状态<select id="libraryEditStatus" class="mt-1 h-9 w-full border px-2"><option value="active"${item.status === 'inactive' ? '' : ' selected'}>启用</option><option value="inactive"${item.status === 'inactive' ? ' selected' : ''}>停用</option></select></label></div><label class="block">备注<textarea id="libraryEditNote" class="mt-1 min-h-16 w-full border px-2 py-1.5">${value('note')}</textarea></label><section><div class="mb-1 flex items-center justify-between"><label for="libraryQuotaSearch" class="font-medium text-slate-800">关联定额</label><span id="libraryQuotaCount" class="text-xs text-slate-500"></span></div><input id="libraryQuotaSearch" placeholder="搜索定额编码 / 名称 / 单位" class="h-9 w-full border px-2" /><div id="libraryQuotaList" class="mt-2 max-h-48 overflow-auto rounded border border-slate-200"></div></section></div>`;
}

function create() { openModal('新建清单', '<label class="block text-sm">清单名称 <input id="newName" class="mt-1 h-9 w-full border px-2" /></label><label class="mt-3 block text-sm">单位 <input id="newUnit" class="mt-1 h-9 w-full border px-2" /></label><label class="mt-3 block text-sm">项目特征 <textarea id="newFeature" class="mt-1 w-full border px-2"></textarea></label>', '<button onclick="window.__modalClose()" class="px-3 py-1.5 border">取消</button><button id="saveNewLibrary" class="px-3 py-1.5 bg-teal-700 text-white">保存</button>'); document.getElementById('saveNewLibrary').onclick = async function () { try { await boqLibraryService.save({ name: document.getElementById('newName').value, unit: document.getElementById('newUnit').value, feature: document.getElementById('newFeature').value }); closeModal(); render(); } catch (err) { toast(err.message, 'error'); } }; }
async function copy() {
  if (!state.selectedId) return;
  try {
    const item = await boqLibraryService.copy(state.selectedId);
    state.selectedId = item.id;
    state.keyword = '';
    await render(document.getElementById('workspace'), { preserveSelection: true });
    toast('已复制清单和定额快照', 'success');
  } catch (error) { toast(error.message, 'error'); }
}

async function apply() {
  const item = items.find(row => row.id === state.selectedId);
  if (!item) return;
  const projects = (await projectRepo.all()).filter(project => project.status !== 'archived');
  if (!projects.length) return toast('请先建立可编辑的项目', 'error');
  const activeId = window.__app.state.currentProjectId;
  openModal('加入项目清单', `<label>目标项目<select id="libraryTargetProject" class="mt-2 h-10 w-full border px-2">
    ${!projects.some(p => p.id === activeId) && projects.length > 1 ? '<option value="">请选择项目</option>' : ''}
    ${projects.map(project => `<option value="${esc(project.id)}" ${project.id === activeId ? 'selected' : ''}>${esc(project.name)}</option>`).join('')}</select></label>`,
    '<button onclick="window.__modalClose()" class="border px-3 py-1.5">取消</button><button id="libraryConfirmProject" class="brand-bg px-3 py-1.5 text-white">加入项目</button>');
  document.getElementById('libraryConfirmProject').onclick = async function () {
    const projectId = document.getElementById('libraryTargetProject').value;
    if (!projectId) return toast('请选择目标项目', 'error');
    this.disabled = true;
    try {
      const line = await boqLibraryService.applyToProject(item.id, projectId);
      closeModal();
      await window.__app.go('boq', { projectId, activeId: line.id, resetFilters: true });
    } catch (error) { toast(error.message, 'error'); } finally { this.disabled = false; }
  };
}
function importExcel() { window.__app.go('importer', { mode: 'hub', targetType: 'boq_library' }); }
