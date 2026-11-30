// 视图：定额库
import { filterQuotaRows, quotaService } from '../services/quotaService.js?v=6.15';
import { boqService } from '../services/boqService.js?v=6.15';
import { fmtMoney, esc, $, openModal, closeModal, toast, scopedDom } from '../utils/dom.js?v=6.15';
import { exportQuotaLibraryExcel, exportQuotaTemplate } from '../data/excel.js?v=6.15&build=20260818f';
import { finiteAmount, quotaPriceStatus, roundMoney } from '../utils/costing.js?v=6.15';
import { changedQuotaFields, quotaEditValues } from '../utils/quotaEditing.js?v=6.15';
import { getDataProfile } from '../data/storage.js?v=6.15';
import { quotaPrice, quotaStatus } from '../utils/quotaPricing.js?v=6.15';
import { quotaTracePanel } from './quotaTrace.js?v=6.15';
import { BREAKDOWN_KEYS, compositionPanelShell, normalizeBreakdown, parseQuotaBreakdownInputValues } from './quotaResourceComposition.js?v=6.15';
import { mountQuotaResourceComposition } from './quotaResourceCompositionPanel.js?v=6.15';
import { BUILTIN_SPECIALTIES, normalizeSpecialty } from '../utils/specialty.js?v=6.15';

const BREAKDOWN_COLORS = ['bg-blue-600', 'bg-emerald-500', 'bg-cyan-600', 'bg-amber-500', 'bg-purple-500', 'bg-sky-500', 'bg-rose-400'];
const QUOTA_PAGE_SIZE = 20;
const filterState = { keyword: '', category: '', specialty: '', unit: '', priceStatus: '', page: 1 };
const editorState = { selectedId: '', modalItem: null, copyFrom: '' };
let listRequest = 0;
let lastRows = [];

const emptyQuota = () => ({
  id: '',
  category: '',
  specialty: '',
  name: '',
  feature: '',
  work: '',
  rule: '',
  unit: '',
  priceTotal: null,
  breakdown: normalizeBreakdown(),
  useBreakdown: false,
  tags: [],
});

function exposeQuotaActions() {
  window.__quota = {
    openTrace: (view, params) => {
      if (!document.getElementById('modal')?.classList.contains('hidden')) closeModal();
      return window.__app.go(view, params);
    },
    newItem: () => openQuotaForm(emptyQuota(), 'new'),
    select: id => selectQuota(id),
    edit: () => {
      const it = selectedItem();
      if (it) openQuotaForm(it, 'edit');
    },
    composition: () => {
      const it = selectedItem();
      if (it) openQuotaCompositionModal(it);
    },
    copy: () => copySelectedQuota(),
    addToBoq: () => addSelectedToBoq(),
    remove: id => removeQuota(id),
    save: () => saveFromModal(),
    aiAssist: mode => aiAssistQuotaForm(mode),
    toggleBreakdown: checked => {
      document.getElementById('qf_bd')?.classList.toggle('hidden', !checked);
      updateBreakdownSum();
    },
    updateBreakdownSum,
    editBreakdown: () => {
      editorState.modalItem.breakdownOrigin = '手工调整';
      updateBreakdownSum();
    },
    clearFilters: () => {
      filterState.keyword = '';
      filterState.category = '';
      filterState.specialty = '';
      filterState.unit = '';
      filterState.priceStatus = '';
      filterState.page = 1;
      render(document.getElementById('workspace'), { preserveSelection: true });
    },
    showMissing: () => {
      filterState.priceStatus = 'missing';
      filterState.page = 1;
      render(document.getElementById('workspace'), { preserveSelection: true });
    },
    setPage: page => {
      filterState.page = Math.max(1, Number(page) || 1);
      renderList();
    },
    exportLibrary: () => exportLibrary(),
  };
}

export async function render(workspace = document.getElementById('workspace'), { preserveSelection = false } = {}) {
  const params = window.__app?.state?.routeParams || {};
  if (!preserveSelection) {
    if (params.resetFilters) {
      Object.assign(filterState, { keyword: '', priceStatus: '', specialty: '', category: '', unit: '', page: 1 });
      delete params.resetFilters;
    }
    if (params.keyword != null) filterState.keyword = params.keyword;
    if (params.priceStatus != null) filterState.priceStatus = params.priceStatus;
    editorState.selectedId = params.selectedId || params.quotaItemIds?.[0] || '';
  }
  const routeNotice = quotaRouteNotice(params);
  const allRows = await quotaService.list();
  const cats = [...new Set(allRows.map(item => item.category || '未分类'))].sort();
  const specialties = [...new Set(allRows.map(item => normalizeSpecialty(item.specialty)).filter(Boolean))].sort();
  const units = [...new Set(allRows.map(item => item.unit).filter(Boolean))].sort();
  if (workspace.isInvalidated) return;
  exposeQuotaActions();
  workspace.innerHTML = `
    <div class="page-frame library-workbench h-full flex flex-col">
      <section class="library-toolbar library-toolbar--compact shrink-0">

        ${routeNotice ? `<div role="status" class="mt-3 border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800">${esc(routeNotice)}</div>` : ''}

        <div class="library-filter-row">
          <div class="relative min-w-0">
            <input id="qKw" value="${esc(filterState.keyword)}" placeholder="搜索编码、名称、特征、地区或版本"
              class="h-10 w-full border border-slate-300 bg-white pl-10 pr-3 text-sm" />
            <span class="material-symbols-outlined absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 text-[19px]">search</span>
          </div>
          <div class="library-filter-controls"><select id="qCat" class="h-10 min-w-[130px] border border-slate-300 bg-white px-2 text-sm">
            <option value="">全部分类</option>
            ${cats.map(c => `<option value="${esc(c)}" ${filterState.category === c ? 'selected' : ''}>${esc(c)}</option>`).join('')}
          </select>
          <select id="qSpecialty" class="h-10 min-w-[130px] border border-slate-300 bg-white px-2 text-sm">
            <option value="">全部专业</option>
            ${[...new Set([...BUILTIN_SPECIALTIES, ...specialties])].map(value => `<option value="${esc(value)}" ${filterState.specialty === value ? 'selected' : ''}>${esc(value)}</option>`).join('')}
          </select>
          <select id="qUnit" class="h-10 min-w-[110px] border border-slate-300 bg-white px-2 text-sm">
            <option value="">全部单位</option>
            ${units.map(u => `<option value="${esc(u)}" ${filterState.unit === u ? 'selected' : ''}>${esc(u)}</option>`).join('')}
          </select>
          <select id="qPrice" class="h-10 min-w-[120px] border border-slate-300 bg-white px-2 text-sm">
            <option value="">价格状态</option>
            <option value="priced" ${filterState.priceStatus === 'priced' ? 'selected' : ''}>已有单价</option>
            <option value="missing" ${filterState.priceStatus === 'missing' ? 'selected' : ''}>缺单价</option>
            <option value="zero" ${filterState.priceStatus === 'zero' ? 'selected' : ''}>零单价</option>
            <option value="adjustment" ${filterState.priceStatus === 'adjustment' ? 'selected' : ''}>负价调整</option>
          </select>
          <button onclick="window.__quota.clearFilters()" class="h-10 px-3 text-sm border border-slate-300 bg-white text-slate-600 hover:bg-slate-50">清除筛选</button><span class="library-toolbar-divider" aria-hidden="true"></span><button id="btnTpl" class="h-10 px-3 text-sm border border-slate-300 bg-white text-slate-700 hover:bg-slate-50">下载模板</button><button id="btnExport" class="h-10 px-3 text-sm border border-slate-300 bg-white text-slate-700 hover:bg-slate-50">导出定额库</button><button id="btnImport" class="h-10 px-3 text-sm border border-teal-300 bg-white text-teal-700">导入 Excel</button><button onclick="window.__quota.newItem()" class="h-10 px-4 text-sm brand-bg text-white">新增定额</button></div>
        </div>
      </section>

      <div id="quotaKpis" class="library-summary-grid shrink-0">${kpiStrip(allRows)}</div>

      <div id="quotaSplit" class="library-split ${editorState.selectedId ? 'library-split--detail' : 'library-split--list-only'}">
        <section class="library-list-pane flex flex-col">
          <div class="px-4 py-3 border-b border-slate-200 flex items-center justify-between shrink-0">
            <div>
              <div class="font-semibold text-slate-900">定额条目</div>
              <div id="qCount" class="mt-1 text-xs text-slate-500">加载中...</div>
            </div>
            <button onclick="window.__quota.showMissing()" class="px-3 py-1.5 text-xs rounded border border-amber-200 bg-amber-50 text-amber-700 hover:bg-amber-100">查看缺单价</button>
          </div>
          <div class="mobile-card-list divide-y divide-slate-100" id="qMobileList"></div>
          <div class="mobile-table overflow-auto scroll-thin flex-1 min-h-0">
            <table class="w-full text-sm table-fixed">
              <thead>
                <tr class="text-left border-b">
                  <th class="py-2.5 px-3 w-28">专业</th><th class="py-2.5 px-3 w-32">分类</th>
                  <th class="px-3 w-52">定额名称</th>
                  <th class="px-3">项目特征</th>
                  <th class="px-3 w-16">单位</th>
                  <th class="px-3 w-28 text-right">综合单价(元)</th>
                  <th class="px-3 w-24 text-center">状态</th>
                </tr>
              </thead>
              <tbody id="qList"></tbody>
            </table>
          </div>
          <div id="qPager" class="px-4 py-3 border-t border-slate-200 bg-white shrink-0"></div>
        </section>

        ${editorState.selectedId ? '<aside id="quotaInspector" class="library-detail-pane"></aside>' : ''}
      </div>

      <section id="quotaBottom" class="grid grid-cols-3 gap-4 shrink-0"></section>
    </div>
  `;

  $('#qKw', workspace).oninput = e => { filterState.keyword = e.target.value; filterState.page = 1; renderList(workspace); };
  $('#qCat', workspace).onchange = e => { filterState.category = e.target.value; filterState.page = 1; renderList(workspace); };
  $('#qSpecialty', workspace).onchange = e => { filterState.specialty = e.target.value; filterState.page = 1; renderList(workspace); };
  $('#qUnit', workspace).onchange = e => { filterState.unit = e.target.value; filterState.page = 1; renderList(workspace); };
  $('#qPrice', workspace).onchange = e => { filterState.priceStatus = e.target.value; filterState.page = 1; renderList(workspace); };
  $('#btnImport', workspace).onclick = importExcel;
  $('#btnTpl', workspace).onclick = () => exportQuotaTemplate().catch(error => toast(error.message || '模板下载失败', 'error'));
  $('#btnExport', workspace).onclick = exportLibrary;
  await renderList(workspace, allRows);
}

async function exportLibrary() {
  try {
    const rows = await quotaService.list();
    await exportQuotaLibraryExcel(rows);
    toast(`已导出 ${rows.length} 条定额（含专业和人材机拆分）`, 'success');
  } catch (error) {
    toast(error?.message || '定额库导出失败', 'error');
  }
}

export function quotaRouteNotice(params = {}) {
  if (params.healthReason !== 'pending-resource-updates') return '';
  const count = Math.max(0, Number(params.affectedCount) || 0);
  return `来自“资源健康”：${count} 条定额的材料/设备价格或元数据已变更，请打开人材机组成对比并确认刷新快照。`;
}

async function renderList(workspace = document.getElementById('workspace'), initialRows) {
  const document = scopedDom(workspace);
  const request = ++listRequest;
  const selectedId = editorState.selectedId;
  const [allRows, trace] = await Promise.all([initialRows || quotaService.list(), selectedId ? quotaService.trace(selectedId) : null]);
  const rows = filterQuotaRows(allRows, filterState);
  if (request !== listRequest || workspace.isInvalidated || !document.getElementById('qList')) return;
  const selected = rows.find(row => row.id === selectedId);
  if (selected) selected.trace = trace;
  lastRows = rows;
  if (editorState.selectedId && !rows.some(row => row.id === editorState.selectedId)) editorState.selectedId = '';
  const pagination = paginateQuotas(rows, filterState.page);
  filterState.page = pagination.page;

  document.getElementById('quotaKpis').innerHTML = kpiStrip(allRows);
  document.getElementById('qCount').textContent = rows.length ? `显示 ${pagination.start}-${pagination.end} / ${allRows.length} 条` : `显示 0 / ${allRows.length} 条`;
  document.getElementById('qList').innerHTML = quotaRows(pagination.rows);
  document.getElementById('qMobileList').innerHTML = quotaMobileCards(pagination.rows);
  document.getElementById('qPager').innerHTML = pager(pagination);
  const inspectorEl = document.getElementById('quotaInspector');
  if (inspectorEl) inspectorEl.innerHTML = inspector(selectedItem());
  const split = document.getElementById('quotaSplit');
  split?.classList.toggle('library-split--detail', Boolean(editorState.selectedId));
  split?.classList.toggle('library-split--list-only', !editorState.selectedId);
  document.getElementById('quotaBottom').innerHTML = bottomPanels(allRows);
  document.querySelectorAll('[data-mobile-quota]').forEach(button => button.onclick = () => selectQuota(button.dataset.mobileQuota));
}

function quotaRows(rows) {
  if (!rows.length) {
    return `<tr><td colspan="7" class="py-12 text-center text-slate-400">没有匹配的定额条目。可调整筛选条件，或点击「导入 Excel」上传定额库。</td></tr>`;
  }
  return rows.map(it => {
    const active = editorState.selectedId === it.id;
    const missing = isQuotaMissing(it);
    return `
      <tr class="border-b border-slate-100 cursor-pointer ${active ? 'bg-teal-50/80 shadow-[inset_3px_0_0_#0f766e]' : 'hover:bg-slate-50'}" onclick="window.__quota.select('${it.id}')">
        <td class="py-2.5 px-3"><span class="badge badge-gray">${esc(it.specialty || '通用')}</span></td>
        <td class="py-2.5 px-3"><span class="badge badge-blue">${esc(it.category || '未分类')}</span></td>
        <td class="px-3 font-semibold text-slate-800 truncate" title="${esc(it.name)}">${esc(it.name)}${quotaEditionLabel(it)}</td>
        <td class="px-3 text-slate-600 truncate" title="${esc(it.feature || '')}">${esc(it.feature || '-')}</td>
        <td class="px-3 font-medium text-slate-700">${esc(it.unit || '-')}</td>
        <td class="px-3 text-right tabular-nums text-slate-900">${missing ? '-' : fmtMoney(it.priceTotal, it.currency)}</td>
        <td class="px-3 text-center">${priceBadge(it)}</td>
      </tr>
    `;
  }).join('');
}

function quotaEditionLabel(item) {
  const label = [item.code, item.applicableRegion, item.edition].filter(Boolean).join(' · ');
  return label ? `<span class="block truncate text-xs font-normal text-slate-500">${esc(label)}</span>` : '';
}

function quotaMobileCards(rows) {
  if (!rows.length) return '<div class="px-5 py-12 text-center text-sm text-slate-400">没有匹配的定额条目。请调整筛选条件，或导入定额库。</div>';
  return rows.map(it => {
    const missing = isQuotaMissing(it);
    return `<button type="button" class="w-full px-4 py-3 text-left hover:bg-teal-50/50" data-mobile-quota="${esc(it.id)}">
      <div class="flex items-start gap-3"><div class="min-w-0 flex-1"><div class="flex items-center gap-2"><span class="badge badge-gray">${esc(it.specialty || '通用')}</span><span class="badge badge-blue">${esc(it.category || '未分类')}</span>${priceBadge(it)}</div><div class="mt-2 truncate font-semibold text-slate-900">${esc(it.name || '未命名定额')}${quotaEditionLabel(it)}</div><div class="mt-1 line-clamp-2 text-xs leading-5 text-slate-500">${esc(it.feature || '未填写项目特征')}</div></div><div class="shrink-0 text-right"><div class="text-xs text-slate-500">${esc(it.unit || '-')}</div><div class="mt-2 font-semibold tabular-nums ${missing ? 'text-amber-700' : 'text-slate-900'}">${missing ? '待补价' : fmtMoney(it.priceTotal, it.currency)}</div><span class="material-symbols-outlined mt-2 text-slate-400" aria-hidden="true">chevron_right</span></div></div>
    </button>`;
  }).join('');
}

export function paginateQuotas(rows = [], page = 1, pageSize = QUOTA_PAGE_SIZE) {
  const total = Array.isArray(rows) ? rows.length : 0;
  const safeSize = Math.max(1, Number(pageSize) || QUOTA_PAGE_SIZE);
  const totalPages = Math.max(1, Math.ceil(total / safeSize));
  const safePage = Math.min(totalPages, Math.max(1, Number(page) || 1));
  const startIndex = (safePage - 1) * safeSize;
  return {
    total,
    page: safePage,
    totalPages,
    start: total ? startIndex + 1 : 0,
    end: Math.min(total, startIndex + safeSize),
    rows: rows.slice(startIndex, startIndex + safeSize),
  };
}

function pager({ total, page, totalPages, start, end }) {
  const pageButtons = quotaPageTokens(page, totalPages)
    .map(value => value === 'ellipsis'
      ? '<span aria-hidden="true">...</span>'
      : `<button onclick="window.__quota.setPage(${value})" class="h-7 min-w-7 px-1 rounded ${value === page ? 'bg-teal-700 text-white' : 'border border-slate-200 bg-white text-slate-600'}">${value}</button>`)
    .join('');
  return `
    <div class="flex items-center gap-3 text-xs text-slate-500">
      <span>共 ${start && end ? `${start}-${end} / ` : ''}${total} 条</span>
      <span class="rounded border border-slate-200 bg-slate-50 px-2 py-1">20 条/页</span>
      <div class="flex-1"></div>
      <button onclick="window.__quota.setPage(${page - 1})" class="h-7 w-7 rounded border border-slate-200 ${page <= 1 ? 'text-slate-400' : 'bg-white text-slate-600'}" ${page <= 1 ? 'disabled' : ''}>‹</button>
      ${pageButtons}${totalPages > 3 ? '<span>...</span>' : ''}
      <button onclick="window.__quota.setPage(${page + 1})" class="h-7 w-7 rounded border border-slate-200 ${page >= totalPages ? 'text-slate-400' : 'bg-white text-slate-600'}" ${page >= totalPages ? 'disabled' : ''}>›</button>
      <span>前往</span>
      <input value="${page}" min="1" max="${totalPages}" onchange="window.__quota.setPage(this.value)" type="number" class="h-7 w-10 rounded border border-slate-200 bg-white text-center" aria-label="前往页码" />
      <span>页</span>
    </div>
  `;
}

export function quotaPageTokens(page, totalPages) {
  const total = Math.max(1, Number(totalPages) || 1);
  const current = Math.min(total, Math.max(1, Number(page) || 1));
  if (total <= 7) return Array.from({ length: total }, (_, index) => index + 1);
  const tokens = [1];
  const start = Math.max(2, current - 1);
  const end = Math.min(total - 1, current + 1);
  if (start > 2) tokens.push('ellipsis');
  for (let value = start; value <= end; value += 1) tokens.push(value);
  if (end < total - 1) tokens.push('ellipsis');
  tokens.push(total);
  return tokens;
}

function kpiStrip(rows) {
  const total = rows.length;
  const missing = rows.filter(isQuotaMissing).length;
  const priced = total - missing;
  const pricedRate = total ? Math.round(priced / total * 1000) / 10 : 0;
  const missingRate = total ? Math.round(missing / total * 1000) / 10 : 0;
  return `
    ${kpiCard('定额总数', total, '条', 'table_chart', 'text-teal-700', '')}
    ${kpiCard('已有单价', priced, '条', 'paid', 'text-emerald-700', `${pricedRate}%`)}
    ${kpiCard('缺单价', missing, '条', 'warning', 'text-orange-600', `${missingRate}%`)}
  `;
}

function kpiCard(label, value, unit, icon, color, note) {
  return `<div class="library-metric-card px-4 py-3">
    <div class="flex items-start justify-between">
      <div>
        <div class="text-xs font-medium text-slate-500">${label}</div>
        <div class="mt-2 flex items-end gap-2">
          <span class="text-2xl font-semibold tabular-nums text-slate-950">${value}</span>
          <span class="pb-1 text-xs text-slate-500">${unit}</span>
          ${note ? `<span class="pb-1 text-xs font-semibold ${color}">${note}</span>` : ''}
        </div>
      </div>
      <span class="icon-surface icon-surface-slate ${color}">
        <span class="material-symbols-outlined icon-kpi">${icon}</span>
      </span>
    </div>
  </div>`;
}

function inspector(it) {
  if (!it) {
    return `<div class="h-full flex items-center justify-center text-center p-8">
      <div>
        <div class="mx-auto mb-3 h-12 w-12 rounded-lg bg-slate-100 text-slate-400 flex items-center justify-center">
          <span class="material-symbols-outlined text-[26px]">fact_check</span>
        </div>
        <div class="font-semibold text-slate-700">选择定额查看明细</div>
        <div class="mt-1 text-sm text-slate-500">从左侧列表选择一条定额，或点击新增创建定额。</div>
      </div>
    </div>`;
  }

  const missing = isQuotaMissing(it);
  const rows = breakdownRows(it);
  const splitTotal = roundMoney(rows.reduce((total, row) => total + row.value, 0));
  return `
    <div class="h-full flex flex-col">
      <div class="px-4 py-4 border-b border-slate-200 shrink-0">
        <div class="flex items-start justify-between gap-3">
          <div class="min-w-0">
            <h2 class="mt-2 text-xl font-semibold leading-7 text-slate-950">${esc(it.name || '未命名定额')}</h2>
            <div class="mt-2 flex flex-wrap gap-2">
              <span class="badge badge-blue">${esc(it.category || '未分类')}</span>
              ${priceBadge(it)}
            </div>
          </div>
          <button onclick="window.__quota.remove('${it.id}')" class="h-8 w-8 rounded border border-slate-200 text-slate-400 hover:bg-red-50 hover:text-red-600" title="删除">
            <span class="material-symbols-outlined text-[18px]">delete</span>
          </button>
        </div>
      </div>

      <div class="flex-1 min-h-0 overflow-auto scroll-thin p-4 space-y-4">
        <div class="grid grid-cols-3 divide-x divide-slate-200 rounded-lg border border-slate-200 bg-slate-50">
          ${detailMetric('单位', esc(it.unit || '-'))}
          ${detailMetric('综合单价', missing ? '-' : fmtMoney(it.priceTotal, it.currency))}
          ${detailMetric('价格状态', PRICE_LABELS[quotaStatus(it)])}
        </div>

        ${detailBlock('定额编码', it.code || '未填写定额编码。')}
        ${detailBlock('项目特征', it.feature || '未填写项目特征。')}
        ${detailBlock('工作内容', it.work || '未填写工作内容。')}
        ${detailBlock('计算规则', it.rule || '未填写计算规则。')}
        ${detailBlock('套用情况', `清单库条目 ${it.libraryUsageCount || 0} 条，项目清单行 ${it.projectUsageCount || 0} 条。`)}

        <section>
          <div class="mb-3 flex items-center justify-between">
            <div class="font-semibold text-slate-800">费用拆分（${esc(it.currency || 'CNY')} / ${esc(it.unit || '单位')}）</div>
            <div class="text-xs text-slate-500">${rows.length ? '分项合计 ' + fmtMoney(splitTotal, it.currency) : ''}</div>
          </div>
          <div class="space-y-3">
            ${rows.length ? rows.map(breakdownBar).join('') : '<p class="text-sm text-slate-500">未启用费用拆分</p>'}
            ${rows.length && it.breakdownOrigin ? detailBlock('分项依据', it.breakdownOrigin) : ''}
            ${rows.length && !missing && splitTotal !== roundMoney(quotaPrice(it)) ? `<p class="text-xs text-amber-800">分项合计 ${fmtMoney(splitTotal, it.currency)}，项目按综合单价 ${fmtMoney(quotaPrice(it), it.currency)} 套用。</p>` : ''}
          </div>
        </section>
        ${quotaTracePanel(it)}
      </div>

      <div class="px-4 py-4 border-t border-slate-200 bg-white shrink-0">
        <div class="grid grid-cols-2 gap-2">
          <button onclick="window.__quota.edit()" class="h-10 text-sm brand-bg text-white flex items-center justify-center gap-1.5">
            <span class="material-symbols-outlined text-[18px]">edit</span>编辑定额
          </button>
          <button onclick="window.__quota.composition()" class="h-10 text-sm border border-slate-300 bg-white text-slate-700 flex items-center justify-center gap-1.5 hover:bg-slate-50">
            <span class="material-symbols-outlined text-[18px]">inventory_2</span>资源组成
          </button>
          <button onclick="window.__quota.copy()" class="h-10 text-sm border border-slate-300 bg-white text-slate-700 hover:bg-slate-50 flex items-center justify-center gap-1.5">
            <span class="material-symbols-outlined text-[18px]">content_copy</span>复制
          </button>
          <button onclick="window.__quota.addToBoq()" class="h-10 text-sm border border-slate-300 bg-white text-slate-700 hover:bg-slate-50 flex items-center justify-center gap-1.5">
            <span class="material-symbols-outlined text-[18px]">playlist_add</span>加入清单
          </button>
        </div>
        ${missing ? `<div class="mt-3 rounded-lg border border-amber-200 bg-amber-50 px-3 py-3 text-sm text-amber-800">
          <div class="flex items-center gap-2 font-semibold"><span class="material-symbols-outlined text-[18px]">warning</span>价格提醒</div>
          <div class="mt-1 text-xs leading-5">该定额缺少综合单价，加入报价会按 0 计价，建议先补价。</div>
        </div>` : ''}
      </div>
    </div>
  `;
}

function detailMetric(label, value) {
  return `<div class="px-3 py-3">
    <div class="text-xs text-slate-500">${label}</div>
    <div class="mt-1 text-base font-semibold tabular-nums text-slate-900">${value}</div>
  </div>`;
}

function detailBlock(title, value) {
  return `<section>
    <div class="mb-1 text-sm font-semibold text-slate-800">${title}</div>
    <div class="text-sm leading-6 text-slate-600">${esc(value)}</div>
  </section>`;
}

function breakdownRows(it) {
  if (!it.useBreakdown) return [];
  const parts = normalizeBreakdown(it.breakdown);
  const magnitude = BREAKDOWN_KEYS.reduce((sum, key) => sum + Math.abs(parts[key]), 0);
  return BREAKDOWN_KEYS.map(key => ({
    key, value: parts[key], ratio: magnitude ? Math.abs(parts[key]) / magnitude : 0,
  }));
}

function breakdownBar(row, index) {
  return `<div class="grid grid-cols-[56px_minmax(0,1fr)_72px_52px] items-center gap-2 text-xs">
    <div class="font-medium text-slate-600">${row.key}</div>
    <div class="h-2 rounded-full bg-slate-100 overflow-hidden">
      <div class="h-full rounded-full ${BREAKDOWN_COLORS[index]}" style="width:${Math.round(row.ratio * 100)}%"></div>
    </div>
    <div class="text-right tabular-nums text-slate-700">${row.value.toFixed(2)}</div>
    <div class="text-right tabular-nums text-slate-400" title="占各分项金额绝对值之和的比例">${Math.round(row.ratio * 100)}%</div>
  </div>`;
}

function bottomPanels(rows) {
  const missingRows = rows.filter(isQuotaMissing);
  const unitMissing = rows.filter(row => !row.unit);
  const unclassified = rows.filter(row => !row.category || row.category === '未分类');
  const recent = rows.filter(row => row.updatedAt).sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''))).slice(0, 3);
  return `
    <div class="rounded-lg border border-slate-200 bg-white p-4">
      <div class="mb-3 flex items-center justify-between">
        <div class="font-semibold text-slate-900">最近修改</div>
      </div>
      <div class="space-y-2">${recent.length ? recent.map(row => bottomRow(row, new Date(row.updatedAt).toLocaleDateString('zh-CN'))).join('') : emptyBottom('暂无修改记录')}</div>
    </div>
    <div class="rounded-lg border border-slate-200 bg-white p-4">
      <div class="mb-3 flex items-center justify-between">
        <div class="font-semibold text-slate-900">资料待完善</div>
      </div>
      <div class="space-y-2">
        ${qualityRow('缺单价条目', missingRows.length, 'warning', 'text-red-600')}
        ${qualityRow('单位缺失条目', unitMissing.length, 'warning', 'text-amber-600')}
        ${qualityRow('分类未识别条目', unclassified.length, 'description', 'text-orange-600')}
      </div>
    </div>
    <div class="rounded-lg border border-slate-200 bg-white p-4">
      <div class="mb-3 flex items-center justify-between">
        <div class="font-semibold text-slate-900">缺单价待补（共 ${missingRows.length} 条）</div>
        <button onclick="window.__quota.showMissing()" class="text-xs text-slate-500 hover:text-teal-700">更多 ›</button>
      </div>
      <div class="space-y-2">${missingRows.slice(0, 3).map(row => bottomRow(row, row.unit || '待补价')).join('') || emptyBottom('暂无缺单价条目')}</div>
    </div>
  `;
}

function bottomRow(item, label) {
  return `<button type="button" class="flex w-full items-center justify-between gap-2 text-left text-sm hover:text-teal-700" onclick="window.__quota.select(${esc(JSON.stringify(item.id))})">
    <span class="truncate">${esc(item.name || '-')}</span><span class="shrink-0 text-xs text-slate-500">${esc(label)}</span></button>`;
}

function qualityRow(label, value, icon, cls) {
  return `<div class="flex items-center gap-2 text-sm">
    <span class="material-symbols-outlined text-[17px] ${cls}">${icon}</span>
    <span class="text-slate-700">${label}</span>
    <div class="flex-1"></div>
    <span class="font-semibold tabular-nums ${cls}">${value}</span>
    <span class="text-xs text-slate-500">条</span>
  </div>`;
}

function emptyBottom(text) {
  return `<div class="py-5 text-center text-sm text-slate-400">${esc(text)}</div>`;
}

const PRICE_LABELS = { available: '已定价', adjustment: '负价调整', zero: '零单价', missing: '缺单价' };
function priceBadge(it) {
  const status = quotaStatus(it);
  const tone = status === 'missing' ? 'red' : status === 'available' ? 'green' : 'yellow';
  return `<span class="badge badge-${tone}">${PRICE_LABELS[status]}</span>`;
}

function isQuotaMissing(it) { return quotaStatus(it) === 'missing'; }

function selectedItem() {
  return lastRows.find(row => row.id === editorState.selectedId) || null;
}

async function selectQuota(id) {
  if (!lastRows.some(row => row.id === id)) Object.assign(filterState, { keyword: '', category: '', specialty: '', unit: '', priceStatus: '', page: 1 });
  editorState.selectedId = id;
  await render(document.getElementById('workspace'), { preserveSelection: true });
  if (editorState.selectedId === id && window.matchMedia('(max-width: 767px)').matches) openModal('定额详情', inspector(selectedItem()));
}

async function removeQuota(id) {
  if (!confirm('确定删除该定额？未被引用时可直接删除。')) return;
  let usage;
  try {
    usage = await quotaService.remove(id);
  } catch (err) {
    if (err?.code !== 'QUOTA_IN_USE') throw err;
    const detail = `项目清单 ${err.usage.projectLineCount} 条、清单库 ${err.usage.libraryItemCount} 条正在引用。强制删除会保留项目当前单价，但标记这些行“关联定额已删除”；清单库会解除关联。确定继续？`;
    if (!confirm(detail)) return;
    usage = await quotaService.remove(id, { force: true });
  }
  if (editorState.selectedId === id) editorState.selectedId = '';
  if (!document.getElementById('modal')?.classList.contains('hidden')) closeModal();
  await render(document.getElementById('workspace'), { preserveSelection: true });
  toast(usage.total ? `已删除，已处理 ${usage.total} 处引用` : '已删除');
}

function openQuotaForm(item, mode = 'edit', original = item, reviewing = false) {
  const draft = {
    ...emptyQuota(),
    ...item,
    id: mode === 'copy' ? '' : item.id,
    name: mode === 'copy' ? `${item.name || '未命名定额'} 副本` : item.name,
    breakdown: normalizeBreakdown(item.breakdown),
    tags: [...(item.tags || [])],
  };
  editorState.modalItem = draft;
  editorState.editBase = mode === 'edit' ? quotaEditValues(original) : null;
  editorState.profile = getDataProfile();
  editorState.copyFrom = mode === 'copy' ? item.id : '';
  editorState.previousPriceNote = mode === 'edit' ? original.priceNote || '' : '';
  const title = mode === 'new' ? '新增定额' : mode === 'copy' ? '复制为新定额' : '编辑定额';
  const review = reviewing ? `<p class="mb-3 rounded border border-amber-200 bg-amber-50 p-3 text-sm">已载入最新记录并合并你的修改。库内单价 ${esc(editPriceText(quotaEditValues(original)))}，请核对后保存。</p>` : '';
  openModal(title, `<div id="qf_conflict" role="alert" tabindex="-1" hidden></div>${review}${quotaForm(draft)}`, `
    <button onclick="window.__modalClose ? window.__modalClose() : document.getElementById('modal').classList.add('hidden')" class="px-3 py-1.5 text-sm border border-slate-300 bg-white text-slate-700 rounded">取消</button>
    <button id="qf_save" onclick="window.__quota.save()" class="px-3 py-1.5 text-sm brand-bg text-white rounded">保存定额</button>
  `);
  updateBreakdownSum();
  mountQuotaResourceComposition(draft, { editBase: editorState.editBase, onConflict: showQuotaEditConflict,
    onApplied: syncAppliedCompositionToForm, getBaseBreakdown: captureQuotaFormBreakdown });
}

function openQuotaCompositionModal(item) {
  const quota = { ...item, breakdown: normalizeBreakdown(item.breakdown) };
  openModal('资源组成', `<div class="text-sm text-slate-700">${compositionPanelShell(quota)}</div>`, `
    <button onclick="window.__modalClose ? window.__modalClose() : document.getElementById('modal').classList.add('hidden')" class="rounded border border-slate-300 bg-white px-3 py-1.5 text-sm text-slate-700">关闭</button>
  `);
  mountQuotaResourceComposition(quota, { onApplied: async () => { await renderList(); },
    onConflict: error => { openQuotaCompositionModal(error.current); toast('库价已更新，请复核组成预览', 'error'); } });
}

function syncAppliedCompositionToForm(updated) {
  editorState.modalItem = { ...(editorState.modalItem || {}), ...updated, breakdown: normalizeBreakdown(updated.breakdown) };
  if (editorState.editBase) {
    const saved = quotaEditValues(updated);
    for (const key of ['priceTotal', 'breakdown', 'useBreakdown', 'breakdownOrigin']) editorState.editBase[key] = saved[key];
  }
  const useBreakdown = document.getElementById('qf_usebd');
  if (!useBreakdown) return;
  useBreakdown.checked = true;
  document.getElementById('qf_bd')?.classList.remove('hidden');
  document.getElementById('qf_price').value = updated.priceTotal || 0;
  BREAKDOWN_KEYS.forEach(key => {
    const input = document.querySelector(`#qf_bd input[data-bd="${key}"]`);
    if (input) input.value = updated.breakdown?.[key] || 0;
  });
  updateBreakdownSum();
}

function captureQuotaFormBreakdown() {
  const rawValues = {};
  BREAKDOWN_KEYS.forEach(key => {
    const input = document.querySelector(`#qf_bd input[data-bd="${key}"]`);
    rawValues[key] = input?.value ?? '';
  });
  return parseQuotaBreakdownInputValues(rawValues);
}

function quotaForm(it) {
  const b = it.breakdown || {};
  return `
    <div class="space-y-4 text-sm text-slate-700">
      <section class="rounded-lg border border-teal-200 bg-teal-50 px-4 py-3">
        <div class="flex items-center justify-between gap-4">
          <div class="min-w-0">
            <div class="flex items-center gap-2 font-semibold text-teal-950">
              <span class="material-symbols-outlined text-[18px] text-teal-700" aria-hidden="true">auto_awesome</span>
              AI 辅助录入
            </div>
            <div class="mt-1 text-xs text-teal-800/80">根据名称和项目特征补全资料。费用可按综合单价单独试算。</div>
          </div>
          <div class="flex shrink-0 items-center gap-2">
            <button type="button" onclick="window.__quota.aiAssist('fill')" class="h-8 px-3 text-xs font-medium brand-bg text-white flex items-center gap-1">
              <span class="material-symbols-outlined text-[16px]" aria-hidden="true">magic_button</span>AI 补全
            </button>
            <button type="button" onclick="window.__quota.aiAssist('breakdown')" class="h-8 px-3 text-xs font-medium border border-teal-300 bg-white text-teal-800 hover:bg-teal-50 flex items-center gap-1">
              <span class="material-symbols-outlined text-[16px]" aria-hidden="true">account_tree</span>按比例试算
            </button>
          </div>
        </div>
      </section>

      <section class="rounded-lg border border-slate-200 bg-white p-4">
        <div class="mb-3 font-semibold text-slate-900">基础信息</div>
        <div class="grid grid-cols-2 md:grid-cols-4 gap-3">
          <datalist id="quotaSpecialties">${BUILTIN_SPECIALTIES.map(value => `<option value="${esc(value)}"></option>`).join('')}</datalist>
          <label class="block">
            <span class="text-xs font-medium text-slate-500">定额编码</span>
            <input id="qf_code" class="mt-1 h-10 w-full border bg-slate-50 px-3 text-sm" value="${esc(it.code || '')}" />
          </label>
          <label class="block">
            <span class="text-xs font-medium text-slate-500">专业</span>
            <input id="qf_specialty" list="quotaSpecialties" class="mt-1 h-10 w-full border bg-slate-50 px-3 text-sm" placeholder="可自定义；留空为通用" value="${esc(it.specialty || '')}" />
          </label>
          <label class="block">
            <span class="text-xs font-medium text-slate-500">分类</span>
            <input id="qf_cat" class="mt-1 h-10 w-full border bg-slate-50 px-3 text-sm" value="${esc(it.category)}" />
          </label>
          <label class="block">
            <span class="text-xs font-medium text-slate-500">单位</span>
            <input id="qf_unit" class="mt-1 h-10 w-full border bg-slate-50 px-3 text-sm" value="${esc(it.unit)}" />
          </label>
          <label class="block">
            <span class="text-xs font-medium text-slate-500">综合单价（${esc(it.currency || 'CNY')}）</span>
            <input id="qf_price" oninput="window.__quota.updateBreakdownSum()" placeholder="待补价" type="number" step="0.01" class="mt-1 h-10 w-full border bg-slate-50 px-3 text-sm tabular-nums" value="${isQuotaMissing(it) ? '' : quotaPrice(it)}" />
          </label>
          <label class="block">
            <span class="text-xs font-medium text-slate-500">关键词标签</span>
            <input id="qf_tags" class="mt-1 h-10 w-full border bg-slate-50 px-3 text-sm" placeholder="土方, 人工, 水池" value="${esc((it.tags || []).join(','))}" />
          </label>
        </div>
      </section>

      <section class="rounded-lg border border-slate-200 bg-white p-4">
        <div class="mb-3 font-semibold text-slate-900">定额内容</div>
        <div class="grid grid-cols-2 gap-3">
          <label class="block col-span-2">
            <span class="text-xs font-medium text-slate-500">清单名称 <span class="text-red-500">*</span></span>
            <input id="qf_name" class="mt-1 h-10 w-full border bg-slate-50 px-3 text-sm" value="${esc(it.name)}" />
          </label>
          <label class="block col-span-2">
            <span class="text-xs font-medium text-slate-500">项目特征</span>
            <textarea id="qf_feature" rows="3" class="mt-1 w-full border bg-slate-50 px-3 py-2 text-sm leading-6 resize-y">${esc(it.feature || '')}</textarea>
          </label>
          <label class="block">
            <span class="text-xs font-medium text-slate-500">工作内容</span>
            <textarea id="qf_work" rows="4" class="mt-1 w-full border bg-slate-50 px-3 py-2 text-sm leading-6 resize-y">${esc(it.work || '')}</textarea>
          </label>
          <label class="block">
            <span class="text-xs font-medium text-slate-500">工程量计算规则</span>
            <textarea id="qf_rule" rows="4" class="mt-1 w-full border bg-slate-50 px-3 py-2 text-sm leading-6 resize-y">${esc(it.rule || '')}</textarea>
          </label>
        </div>
      </section>

      <section class="rounded-lg border border-slate-200 bg-white p-4">
        <div class="mb-3 flex items-start justify-between gap-4">
          <div>
            <div class="font-semibold text-slate-900">人材机拆分</div>
            <div class="mt-1 text-xs text-slate-500">启用后，右侧详情会按拆分项展示价格组成。</div>
          </div>
          <label class="flex items-center gap-3 cursor-pointer select-none">
            <span class="text-sm font-medium text-slate-700">启用拆分</span>
            <input id="qf_usebd" type="checkbox" onchange="window.__quota.toggleBreakdown(this.checked)" class="peer sr-only" ${it.useBreakdown ? 'checked' : ''}/>
            <span class="relative h-6 w-11 rounded-full bg-slate-300 transition peer-checked:bg-teal-700 after:absolute after:left-1 after:top-1 after:h-4 after:w-4 after:rounded-full after:bg-white after:transition peer-checked:after:translate-x-5"></span>
          </label>
        </div>
        <div id="qf_bd" class="${it.useBreakdown ? '' : 'hidden'}">
          <div class="grid grid-cols-2 md:grid-cols-4 gap-3">
            ${BREAKDOWN_KEYS.map(key => `
              <label class="block rounded-lg border border-slate-200 bg-slate-50 p-3">
                <span class="text-xs font-medium text-slate-500">${key}</span>
                <input data-bd="${key}" oninput="window.__quota.editBreakdown()" type="number" step="0.01" class="mt-1 h-9 w-full border bg-white px-2 text-sm tabular-nums" value="${b[key] || 0}" />
              </label>
            `).join('')}
          </div>
          <div class="mt-3 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-600" id="qf_bdsum">分项合计：¥0</div>
        </div>
      </section>
      <details class="rounded-lg border border-slate-200 bg-white p-4">
        <summary class="cursor-pointer font-semibold text-slate-900">定额来源与调价依据</summary>
        <div class="mt-3 grid grid-cols-2 gap-3">
          ${[['source', '定额来源'], ['applicableRegion', '适用地区'], ['edition', '定额版本'], ['priceNote', '调价依据']].map(([key, label]) =>
            `<label class="block"><span class="text-xs text-slate-500">${label}</span><input id="qf_${key}" value="${esc(it[key] || '')}" class="mt-1 h-10 w-full border bg-slate-50 px-3 text-sm"></label>`).join('')}
        </div>
      </details>
      ${compositionPanelShell(it)}
    </div>
  `;
}

function inferQuotaIntent(it) {
  const text = `${it.name || ''} ${it.feature || ''} ${(it.tags || []).join(' ')}`.toLowerCase();
  const has = (...words) => words.some(word => text.includes(word.toLowerCase()));
  if (has('防水', '防腐', '涂料', '卷材')) return 'waterproof';
  if (has('土方', '挖土', '开挖', '回填', '运土', '弃土')) return 'earthwork';
  if (has('钢筋')) return 'rebar';
  if (has('混凝土', '砼', '垫层', '池壁', '底板')) return 'concrete';
  if (has('管道', '管线', '电缆', '桥架', '阀门')) return 'pipe';
  if (has('设备', '水泵', '泵', '格栅', '曝气', '风机', '搅拌机')) return 'equipment';
  return 'default';
}

function suggestedUnit(intent, it) {
  const text = `${it.name || ''} ${it.feature || ''}`;
  if (/(钢筋)/.test(text)) return 't';
  if (/(防水|防腐|涂料|模板|抹灰|找平|铺贴)/.test(text)) return 'm²';
  if (/(管道|管线|电缆|桥架|桩|栏杆)/.test(text)) return 'm';
  if (/(设备|水泵|泵|阀门|格栅|风机|搅拌机)/.test(text)) return '台';
  if (/(土方|开挖|回填|混凝土|砼|垫层|砂石|碎石)/.test(text)) return 'm³';
  if (intent === 'equipment') return '台';
  if (intent === 'pipe') return 'm';
  if (intent === 'waterproof') return 'm²';
  return it.unit || 'm³';
}

function suggestedCategory(intent) {
  const categories = {
    earthwork: '土石方与支护',
    concrete: '混凝土与钢筋',
    rebar: '混凝土与钢筋',
    waterproof: '防水防腐',
    pipe: '安装管线',
    equipment: '安装设备',
    default: '其他',
  };
  return categories[intent] || categories.default;
}

function suggestedWork(intent) {
  const works = {
    earthwork: '施工准备、测量放线、机械或人工开挖、修坡清底、场内堆放或装车外运。',
    concrete: '基层清理、混凝土运输、浇筑、振捣、养护、缺陷修补及成品保护。',
    rebar: '钢筋调直、切断、弯制、绑扎或焊接、安装定位、保护层控制。',
    waterproof: '基层清理、阴阳角及节点处理、涂刷或铺贴防水层、收头密封、成品保护。',
    pipe: '材料转运、测量下料、管道安装连接、支架固定、试压或通水检查。',
    equipment: '开箱检查、基础复核、吊装就位、找平找正、固定连接及单机检查。',
    default: '施工准备、材料转运、现场安装或施工、质量检查、成品保护。',
  };
  return works[intent] || works.default;
}

function suggestedRule(unit) {
  if (unit === 'm³') return '按设计图示尺寸以体积计算。';
  if (unit === 'm²') return '按设计图示尺寸以面积计算，扣除规则按当前定额口径执行。';
  if (unit === 'm') return '按设计图示中心线长度计算。';
  if (unit === 't') return '按设计图示钢筋理论重量计算。';
  if (unit === '台' || unit === '套') return `按设计图示设备数量以${unit}计算。`;
  return `按设计图示工程量以${unit || '计量单位'}计算。`;
}

function suggestedTags(intent, it) {
  const base = {
    earthwork: ['土方', '开挖', '机械'],
    concrete: ['混凝土', '水池', '浇筑'],
    rebar: ['钢筋', '绑扎', '水池'],
    waterproof: ['防水', '防腐', '水池'],
    pipe: ['管道', '安装', '试压'],
    equipment: ['设备', '安装', '调试'],
    default: ['常用定额', '污水处理'],
  }[intent] || [];
  return [...new Set([...(it.tags || []), ...base])].slice(0, 6);
}

function breakdownSuggestion(total, intent) {
  const ratios = {
    earthwork: { 人工: 0.1, 材料: 0, 设备: 0, 机械: 0.75, 管理费: 0.06, 利润: 0.06, 风险: 0.03 },
    concrete: { 人工: 0.18, 材料: 0.55, 设备: 0, 机械: 0.12, 管理费: 0.06, 利润: 0.06, 风险: 0.03 },
    rebar: { 人工: 0.22, 材料: 0.58, 设备: 0, 机械: 0.05, 管理费: 0.06, 利润: 0.06, 风险: 0.03 },
    waterproof: { 人工: 0.25, 材料: 0.55, 设备: 0, 机械: 0.04, 管理费: 0.07, 利润: 0.06, 风险: 0.03 },
    pipe: { 人工: 0.18, 材料: 0.58, 设备: 0, 机械: 0.1, 管理费: 0.06, 利润: 0.06, 风险: 0.02 },
    equipment: { 人工: 0.15, 材料: 0, 设备: 0.65, 机械: 0.08, 管理费: 0.05, 利润: 0.05, 风险: 0.02 },
    default: { 人工: 0.2, 材料: 0.45, 设备: 0, 机械: 0.2, 管理费: 0.06, 利润: 0.06, 风险: 0.03 },
  }[intent] || {};
  const result = {};
  let used = 0;
  BREAKDOWN_KEYS.forEach((key, index) => {
    if (index === BREAKDOWN_KEYS.length - 1) {
      result[key] = Math.max(0, Math.round((total - used) * 100) / 100);
      return;
    }
    result[key] = Math.round((total * (ratios[key] || 0)) * 100) / 100;
    used += result[key];
  });
  return result;
}

function buildQuotaSuggestion(it) {
  const intent = inferQuotaIntent(it);
  const unit = suggestedUnit(intent, it);
  return {
    category: suggestedCategory(intent),
    unit,
    tags: suggestedTags(intent, it),
    work: suggestedWork(intent),
    rule: suggestedRule(unit),
    breakdown: breakdownSuggestion(parseFloat(it.priceTotal) || 0, intent),
  };
}

function setFieldValue(id, value, overwrite = false) {
  const el = document.getElementById(id);
  if (!el || value == null || value === '') return false;
  if (!overwrite && `${el.value || ''}`.trim()) return false;
  el.value = value;
  return true;
}

function applyQuotaSuggestion(suggestion, mode) {
  let changed = 0;
  if (mode === 'breakdown') {
    if (!(Number(document.getElementById('qf_price')?.value) > 0)) return 0;
    document.getElementById('qf_usebd').checked = true;
    editorState.modalItem.breakdownOrigin = '比例试算';
    window.__quota.toggleBreakdown(true);
    BREAKDOWN_KEYS.forEach(key => {
      const input = document.querySelector(`#qf_bd input[data-bd="${key}"]`);
      input.value = suggestion.breakdown[key] || 0;
    });
    updateBreakdownSum();
    return 1;
  }
  changed += setFieldValue('qf_cat', suggestion.category, false) ? 1 : 0;
  changed += setFieldValue('qf_unit', suggestion.unit, false) ? 1 : 0;
  changed += setFieldValue('qf_work', suggestion.work, false) ? 1 : 0;
  changed += setFieldValue('qf_rule', suggestion.rule, false) ? 1 : 0;

  const tagInput = document.getElementById('qf_tags');
  if (tagInput) {
    const merged = [...new Set([...(tagInput.value || '').split(/[,，]/).map(s => s.trim()).filter(Boolean), ...(suggestion.tags || [])])];
    if (merged.length && merged.join(', ') !== tagInput.value) {
      tagInput.value = merged.join(', ');
      changed += 1;
    }
  }

  return changed;
}

function aiAssistQuotaForm(mode = 'fill') {
  const it = syncModalDraft();
  if (!it.name && !it.feature) {
    toast('先填写清单名称或项目特征，AI 才能判断定额类型。', 'error');
    document.getElementById('qf_name')?.focus();
    return;
  }
  const suggestion = buildQuotaSuggestion(it);
  const changed = applyQuotaSuggestion(suggestion, mode);
  syncModalDraft();
  if (!changed) {
    toast(mode === 'breakdown' ? '请先填写大于零的综合单价' : '当前字段已填写，可检查后保存。');
    return;
  }
  toast(mode === 'breakdown' ? '已按比例试算，保存后会保留试算依据' : 'AI 已补全空白字段，请检查后保存', 'success');
}

function syncModalDraft() {
  const it = editorState.modalItem || emptyQuota();
  const val = id => document.getElementById(id)?.value;
  it.category = (val('qf_cat') || '').trim();
  it.specialty = (val('qf_specialty') || '').trim();
  it.code = (val('qf_code') || '').trim();
  it.unit = (val('qf_unit') || '').trim();
  it.priceTotal = finiteAmount(val('qf_price'));
  for (const key of ['source', 'edition', 'applicableRegion', 'priceNote']) it[key] = (val('qf_' + key) || '').trim();
  it.tags = (val('qf_tags') || '').split(/[,，]/).map(s => s.trim()).filter(Boolean);
  it.name = (val('qf_name') || '').trim();
  it.feature = (val('qf_feature') || '').trim();
  it.work = (val('qf_work') || '').trim();
  it.rule = (val('qf_rule') || '').trim();
  it.useBreakdown = !!document.getElementById('qf_usebd')?.checked;
  const breakdown = { ...emptyQuota().breakdown };
  document.querySelectorAll('#qf_bd input[data-bd]').forEach(el => {
    breakdown[el.dataset.bd] = parseFloat(el.value) || 0;
  });
  it.breakdown = breakdown;
  editorState.modalItem = it;
  return it;
}

function updateBreakdownSum() {
  const el = document.getElementById('qf_bdsum');
  if (!el) return;
  const sum = Array.from(document.querySelectorAll('#qf_bd input[data-bd]')).reduce((total, input) => total + (parseFloat(input.value) || 0), 0);
  const price = finiteAmount(document.getElementById('qf_price')?.value);
  const origin = editorState.modalItem?.breakdownOrigin;
  el.textContent = [origin, `分项合计 ${fmtMoney(sum, editorState.modalItem?.currency)}`, price !== null && roundMoney(sum) !== roundMoney(price) ? `项目按综合单价 ${fmtMoney(price, editorState.modalItem?.currency)} 套用` : ''].filter(Boolean).join(' · ');
}

async function saveFromModal() {
  const it = syncModalDraft();
  if (!it.name) {
    toast('请填写清单名称', 'error');
    return;
  }
  const button = document.getElementById('qf_save');
  if (!button || button.disabled) return;
  button.disabled = true;
  try {
    const fields = {};
    for (const key of ['id', 'code', 'name', 'category', 'specialty', 'unit', 'feature', 'work', 'rule', 'priceTotal',
      'breakdown', 'useBreakdown', 'tags', 'breakdownOrigin', 'source', 'edition', 'applicableRegion', 'priceNote']) fields[key] = it[key];
    const reason = it.priceNote !== editorState.previousPriceNote ? it.priceNote : '';
    const saved = await quotaService.save(fields, { copyFrom: editorState.copyFrom, reason, editBase: editorState.editBase, profile: editorState.profile });
    editorState.selectedId = saved.id;
    editorState.modalItem = null;
    closeModal();
    await render(document.getElementById('workspace'), { preserveSelection: true });
    toast('已保存', 'success');
  } catch (error) {
    if (error.code === 'QUOTA_EDIT_CONFLICT') showQuotaEditConflict(error);
    else toast(error.message || '保存定额失败', 'error');
  } finally {
    button.disabled = false;
  }
}

function editPriceText(fields) {
  const price = fields.priceTotal === null ? '待补价' : fmtMoney(fields.priceTotal, fields.currency);
  return [price, fields.unit].filter(Boolean).join(' / ');
}

function showQuotaEditConflict(error) {
  const panel = document.getElementById('qf_conflict');
  if (!panel || !editorState.editBase) return;
  const labels = { name: '名称', category: '分类', code: '编码', specialty: '专业', unit: '计价单位', currency: '币种',
    feature: '项目特征', work: '工作内容', rule: '计算规则', edition: '版本', applicableRegion: '地区', source: '来源',
    priceTotal: '综合单价', priceNote: '调价依据', breakdown: '费用拆分', useBreakdown: '拆分方式', breakdownOrigin: '分项依据', tags: '标签' };
  const latest = quotaEditValues(error.current), draft = quotaEditValues(syncModalDraft(), { draft: true });
  panel.hidden = false;
  panel.className = 'mb-3 rounded border border-amber-300 bg-amber-50 p-3 text-sm text-amber-950';
  const priceLine = latest.priceTotal !== draft.priceTotal || latest.unit !== draft.unit || latest.currency !== draft.currency
    ? `<p class="mt-1">最新单价 ${esc(editPriceText(latest))}，草稿单价 ${esc(editPriceText(draft))}。</p>` : '';
  panel.innerHTML = `<strong>${esc(error.fields.map(key => labels[key] || key).join('、'))}已在其他页面修改。</strong>${priceLine}
    <div class="mt-2 flex flex-wrap gap-3"><button type="button" data-reconcile="merge" class="underline">保留我的修改并复核</button>
    <button type="button" data-reconcile="reload" class="underline">载入最新记录</button></div>`;
  panel.focus();
  panel.onclick = async event => {
    const action = event.target.closest('[data-reconcile]')?.dataset.reconcile;
    if (!action) return;
    try {
      if (getDataProfile() !== editorState.profile) throw new Error('资料库已切换，请重新打开定额');
      const changes = changedQuotaFields(editorState.editBase, syncModalDraft());
      const current = await quotaService.get(latest.id);
      if (!current) throw new Error('这条定额已删除');
      if (document.getElementById('qf_conflict') !== panel || document.getElementById('modal').classList.contains('hidden')) return;
      if (action === 'reload') return openQuotaForm(current);
      const merged = { ...current, ...changes };
      if ('priceTotal' in changes) {
        merged.priceStatus = quotaPriceStatus(changes.priceTotal);
        merged.priceMissing = merged.priceStatus === 'missing';
      }
      openQuotaForm(merged, 'edit', current, true);
    } catch (err) { toast(err.message || '读取最新定额失败', 'error'); }
  };
}

function copySelectedQuota() {
  const it = selectedItem();
  if (!it) return;
  openQuotaForm(it, 'copy');
}

async function addSelectedToBoq() {
  const it = selectedItem();
  const projectId = window.__app?.state?.currentProjectId;
  if (!it) return;
  if (!projectId) {
    toast('先去「我的项目」新建/选择项目，或进入「工程量清单」选择项目后再加入清单。', 'error');
    return;
  }
  try {
    await boqService.addFromQuota(projectId, it.id, 0);
    await renderList();
    toast('已加入当前项目清单', 'success');
  } catch (error) {
    toast(error.message || '加入清单失败', 'error');
  }
}

async function importExcel() {
  await window.__app.go('ai-import', { targetType: 'quota' });
}

function showImportResult(r) {
  openModal('Excel 导入结果', `
    <div class="grid grid-cols-4 gap-2 text-sm mb-4">
      ${summaryBox('总行数', r.total)}
      ${summaryBox('成功', r.success)}
      ${summaryBox('失败', r.failed)}
      ${summaryBox('缺单价', r.missingPrice)}
    </div>
    <div class="text-sm text-gray-600 mb-2">新增 ${r.added} 条，更新 ${r.updated} 条，跳过 ${r.skipped} 条。</div>
    ${(r.warnings || []).length ? `
      <div class="border border-amber-200 bg-amber-50 rounded p-3 max-h-56 overflow-auto scroll-thin">
        <div class="font-medium text-amber-800 mb-1">需要注意</div>
        <ul class="list-disc pl-5 text-sm text-amber-800 space-y-1">
          ${r.warnings.slice(0, 30).map(w => `<li>${esc(w)}</li>`).join('')}
        </ul>
        ${r.warnings.length > 30 ? `<div class="text-xs text-amber-700 mt-2">仅显示前 30 条提示。</div>` : ''}
      </div>
    ` : '<div class="text-sm text-gray-500">未发现导入警告。</div>'}
  `, `<button onclick="window.__modalClose ? window.__modalClose() : document.getElementById('modal').classList.add('hidden')" class="px-3 py-1.5 text-sm brand-bg text-white rounded">知道了</button>`);
}

function summaryBox(label, value) {
  return `<div class="border rounded p-3 bg-white">
    <div class="text-xs text-gray-500">${label}</div>
    <div class="text-xl font-semibold tabular-nums">${value}</div>
  </div>`;
}
