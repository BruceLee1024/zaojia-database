// 视图：Excel 导入工作台
import { projectService } from '../services/projectService.js?v=6.15';
import { commitImport, planImport } from '../services/importWorkflowService.js?v=6.15';
import { quotaService } from '../services/quotaService.js?v=6.15';
import { suggestImportMapping, suggestImportRepairs, suggestQuotaBatchCleanup } from '../services/aiAssistService.js?v=6.15';
import { quotaRepo } from '../data/repository.js?v=6.15';
import { parseExcel, exportImportTemplate, SOURCE_LOCATION } from '../data/excel.js?v=6.15&build=20261127r1';
import { listImportBatches, newImportBatchId } from '../data/importRepository.js?v=6.15';
import { getStorageStatus } from '../data/storage.js?v=6.15';
import { IMPORT_FIELD_DEFS, applyMappingTemplate, buildImportMapping, createHeaderFingerprint, matchMappingTemplate, resolveImportPricing } from '../services/importMappingService.js?v=6.15&build=20261127r1';
import { createMappingTemplate, deleteMappingTemplate, duplicateMappingTemplate, getMappingTemplate, listMappingTemplates, markMappingTemplateUsed, saveMappingTemplate } from '../services/importMappingTemplateService.js?v=6.15';
import { esc, fmtMoney, openModal, closeModal, toast } from '../utils/dom.js?v=6.15';
import { hasMissingPrice } from '../utils/costing.js?v=6.15';
import { categoryGuess } from '../utils/stats.js?v=6.15';

const PREVIEW_PAGE_SIZES = [20, 50, 100];
const HUB_TARGETS = {
  project_boq: { label: '工程量清单', icon: 'list_alt', description: '指定项目的计价明细' },
  boq_library: { label: '清单库', icon: 'format_list_bulleted', description: '可跨项目复用的清单' },
  boq_quota_bundle: { label: '清单及定额组合', icon: 'account_tree', description: '清单与套用定额关系' },
  quota: { label: '常用定额', icon: 'menu_book', description: '定额子目与综合单价' },
  material: { label: '材料库', icon: 'category', description: '材料规格与价格' },
  equipment: { label: '设备库', icon: 'precision_manufacturing', description: '设备型号与价格' },
};

const SAMPLE_ROWS = [
  { 序号: 1, 项目名称: '土方开挖（基坑）', 项目特征: '挖土深度 ≤3m，含支撑', 计量单位: 'm³', 工程数量: '125.600', 综合单价: '86.35', 工艺段: '生化池', 费用分类: '土建工程' },
  { 序号: 2, 项目名称: '土方回填', 项目特征: '分层回填，夯实系数0.93', 计量单位: 'm³', 工程数量: '98.400', 综合单价: '', 工艺段: '生化池', 费用分类: '土建工程' },
  { 序号: 3, 项目名称: 'C30混凝土垫层', 项目特征: '厚100mm', 计量单位: 'm³', 工程数量: '6.850', 综合单价: '', 工艺段: '生化池', 费用分类: '土建工程' },
  { 序号: 4, 项目名称: '钢筋制作安装', 项目特征: 'HPB300 φ12以内', 计量单位: 't', 工程数量: '2.350', 综合单价: '5420', 工艺段: '生化池', 费用分类: '钢筋工程' },
  { 序号: 5, 项目名称: '模板安装拆除', 项目特征: '组合钢模板', 计量单位: '', 工程数量: '', 综合单价: '42.80', 工艺段: '生化池', 费用分类: '模板工程' },
  { 序号: 6, 项目名称: '曝气管道 DN200', 项目特征: 'UPVC 管，承插连接', 计量单位: 'm', 工程数量: '86', 综合单价: '125.60', 工艺段: '生化池', 费用分类: '安装工程' },
  { 序号: 7, 项目名称: '不锈钢格栅', 项目特征: '304不锈钢，栅隙10mm', 计量单位: '套', 工程数量: '12', 综合单价: '3850', 工艺段: '格栅间', 费用分类: '设备购置' },
  { 序号: 8, 项目名称: '污泥泵（潜水）', 项目特征: 'Q=25m³/h，H=15m', 计量单位: '台', 工程数量: '2', 综合单价: '', 工艺段: '污泥泵房', 费用分类: '设备购置' },
  { 序号: 9, 项目名称: '电缆敷设', 项目特征: 'YJV-1kV-4×16', 计量单位: 'm', 工程数量: '320', 综合单价: '23.50', 工艺段: '污泥泵房', 费用分类: '安装工程' },
];

const state = {
  mode: 'hub',
  projects: [],
  storageStatus: { mode: 'browser', directoryName: '' },
  projectId: '',
  fileName: '', batchId: '',
  fileSize: 0,
  rawRows: [],
  headers: [],
  mapping: {},
  mappingMeta: {},
  mappingSources: {},
  fixedValues: {},
  amountRule: 'calculated',
  templates: [],
  templateRecommendation: null,
  activeTemplateId: '',
  draftAvailable: false,
  activeIssueTab: 'errors',
  previewOnlyIssues: false,
  keyword: '',
  previewPage: 1,
  previewPageSize: 50,
  selectedRows: new Set(),
  importMode: 'append',
  hubSelectedType: 'project_boq',
  hubImportResult: null, batches: [], historyPage: 1,
};

export async function render(workspace = document.getElementById('workspace')) {
  const params = window.__app?.state?.routeParams || {};
  const [projects, storageStatus, batches] = await Promise.all([
    projectService.list(),
    getStorageStatus(), listImportBatches(),
  ]);
  if (workspace.isInvalidated) return;
  state.projects = projects;
  state.batches = batches; state.historyPage = 1;
  state.storageStatus = storageStatus;
  if (params.mode === 'boq') state.mode = 'boq';
  if (params.mode === 'hub') state.mode = 'hub';
  if (params.targetType && Object.hasOwn(HUB_TARGETS, params.targetType)) state.hubSelectedType = params.targetType;
  if (params.importResult) {
    state.hubImportResult = normalizeHubImportResult(params.importResult);
  }
  else if (!Object.keys(params).length || params.mode === 'hub') state.hubImportResult = null;
  const candidates = state.mode === 'hub' ? hubProjects() : projects;
  state.projectId = [params.projectId, params.importResult?.projectId, state.projectId, window.__app?.state?.currentProjectId]
    .find(id => candidates.some(project => project.id === id)) || candidates[0]?.id || '';
  refreshTemplates();
  state.draftAvailable = Boolean(readDraft());
  exposeImporterActions(workspace);
  if (params.action === 'quota') {
    window.__app.state.routeParams = {};
    setTimeout(() => importQuotaExcel(), 0);
  }
  if (state.mode === 'boq' && !state.projects.length) {
    state.mode = 'hub';
    toast('导入清单前需要先建立项目档案。');
    window.__app.go('projects', { action: 'new', returnTo: 'importer' });
    return;
  }
  if (state.mode === 'boq') {
    if (!state.rawRows.length) loadSample();
    paint(workspace);
    return;
  }
  renderHub(workspace);
}

function exposeImporterActions(workspace) {
  window.__importer = {
    showHub: () => {
      state.mode = 'hub';
      renderHub(workspace);
    },
    historyPage: page => { state.historyPage = page; renderHub(workspace); },
    openBatch: id => window.__app.go('ai-import', { batchId: id, returnTo: 'importer' }),
    createHubProject: () => window.__app.go('projects', { action: 'new', returnTo: 'importer' }),
    goBackup: () => {
      toast('JSON 备份导入仍在「数据与备份」中执行。');
      window.__app.go('settings');
    },
    goVersions: () => {
      toast('历史报价版本来自工程量清单里的「保存报价版本」。');
      if (state.projectId) window.__app.go('boq', { projectId: state.projectId });
      else window.__app.go('boq');
    },
    selectHubType: type => {
      if (workspace.isInvalidated || !Object.hasOwn(HUB_TARGETS, type)) return;
      state.hubSelectedType = type;
      renderHub(workspace);
      workspace.querySelector(`[data-hub-type="${type}"]`)?.focus({ preventScroll: true });
    },
    continueHubImport: () => openHubImport(workspace),
    dismissHubImportResult: () => {
      state.hubImportResult = null;
      renderHub(workspace);
    },
    openImportedBoq: () => {
      const projectId = state.hubImportResult?.projectId || state.projectId;
      if (projectId) window.__app.go('boq', { projectId });
    },
    pickFile: () => pickFile(workspace),
    handleFile: file => handleFile(file, workspace),
    setProject: id => {
      state.projectId = id;
      window.__app.state.currentProjectId = id;
      refreshTemplates();
      paint();
    },
    setMapping: (key, value) => {
      state.mapping[key] = value;
      state.mappingSources[key] = { type: value ? 'column' : 'none', value };
      if (!value) delete state.fixedValues[key];
      state.mappingMeta[key] = {
        ...(state.mappingMeta[key] || {}),
        source: value,
        candidateSource: value,
        confidence: value ? 'manual' : 'none',
        status: value ? 'confirmed' : 'missing',
        reason: value ? '已由你手动确认来源列' : '未选择来源列',
      };
      state.selectedRows.clear();
      state.previewPage = 1;
      paint();
    },
    setMappingMode: (key, type) => {
      if (type === 'fixed' && !canUseFixedValue(key)) return;
      state.mappingSources[key] = { type, value: type === 'column' ? (state.mapping[key] || '') : '' };
      if (type !== 'column') state.mapping[key] = '';
      if (type !== 'fixed') delete state.fixedValues[key];
      state.mappingMeta[key] = {
        ...(state.mappingMeta[key] || {}),
        status: type === 'fixed' ? 'fixed' : 'missing',
        reason: type === 'fixed' ? '将使用固定填充值' : '未选择来源列',
      };
      paint();
    },
    setFixedValue: (key, value) => {
      state.mappingSources[key] = { type: 'fixed', value };
      state.fixedValues[key] = value;
      state.mapping[key] = '';
      state.mappingMeta[key] = { ...(state.mappingMeta[key] || {}), status: 'fixed', reason: value ? '将使用固定填充值' : '请输入固定值' };
      state.previewPage = 1;
      paint();
    },
    setAmountRule: value => {
      state.amountRule = ['calculated', 'sourceAmount', 'deriveUnitPrice'].includes(value) ? value : 'calculated';
      paint();
    },
    autoMap: () => {
      applyMappingResult(buildImportMapping(state.headers, state.rawRows));
      state.activeTemplateId = '';
      state.previewPage = 1;
      toast(mappingToastMessage('已自动确认字段'), 'success');
      paint();
    },
    aiMap: async () => {
      const result = await suggestImportMapping(state.headers, state.rawRows.slice(0, 10));
      applyMappingResult(result);
      state.previewPage = 1;
      toast(result.summary || 'AI 已识别字段映射', 'success');
      paint();
    },
    clearMapping: () => {
      state.mapping = {};
      state.mappingMeta = {};
      state.mappingSources = {};
      state.fixedValues = {};
      state.amountRule = 'calculated';
      state.activeTemplateId = '';
      state.previewPage = 1;
      paint();
    },
    setIssueTab: tab => {
      state.activeIssueTab = tab;
      paint();
    },
    setPreviewIssues: checked => {
      state.previewOnlyIssues = checked;
      state.previewPage = 1;
      paint();
    },
    setKeyword: value => {
      state.keyword = value;
      state.previewPage = 1;
      paint();
    },
    setPreviewPage: page => {
      state.previewPage = Math.max(1, Number(page) || 1);
      paint();
    },
    setPreviewPageSize: size => {
      state.previewPageSize = PREVIEW_PAGE_SIZES.includes(Number(size)) ? Number(size) : 50;
      state.previewPage = 1;
      paint();
    },
    useCandidate: key => {
      const candidate = state.mappingMeta[key]?.candidateSource;
      if (!candidate) return;
      state.mapping[key] = candidate;
      state.mappingSources[key] = { type: 'column', value: candidate };
      state.mappingMeta[key] = {
        ...state.mappingMeta[key],
        source: candidate,
        confidence: 'manual',
        status: 'confirmed',
        reason: '已由你确认候选来源列',
      };
      state.previewPage = 1;
      paint();
    },
    setMode: mode => {
      state.importMode = mode;
      paint();
    },
    toggleRow: index => {
      const n = Number(index);
      if (state.selectedRows.has(n)) state.selectedRows.delete(n);
      else state.selectedRows.add(n);
      paint();
    },
    saveDraft,
    restoreDraft,
    showTemplateMenu,
    showTemplateManager,
    showSaveTemplate,
    saveTemplateForm,
    updateActiveTemplate,
    applyTemplate,
    deleteTemplate,
    duplicateTemplate,
    confirmImport,
    repairMissingPrice: () => {
      state.rawRows = state.rawRows.map(row => {
        const src = state.mapping.unitPrice;
        if (!src || !hasMissingPrice(row[src])) return row;
        return { ...row, [src]: '' };
      });
      toast('缺单价条目已保留为待询价状态');
      paint();
    },
    repairUnitFromPrevious,
    mapUnknownCategory,
    mergeDuplicateRows,
    downloadTemplate: () => exportImportTemplate(state.hubSelectedType).catch(error => toast(error.message || '模板下载失败', 'error')),
    goBOQ: () => {
      if (state.projectId) window.__app.go('boq', { projectId: state.projectId });
    },
  };
}

export function normalizeHubImportResult(result = {}) {
  return {
    projectId: String(result.projectId || ''),
    success: Math.max(0, Number(result.success) || 0),
    missingPrice: Math.max(0, Number(result.missingPrice) || 0),
    total: Math.max(0, Number(result.total) || 0),
    sourceName: String(result.sourceName || '项目工程量清单'),
  };
}

function renderHub(workspace = document.getElementById('workspace')) {
  const storageLabel = state.storageStatus.mode === 'folder' ? '本地文件夹' : '浏览器本地库';
  const resultProject = state.projects.find(project => project.id === state.hubImportResult?.projectId);
  workspace.innerHTML = `
    <div class="page-frame min-h-full pb-5">
      <header class="flex flex-col gap-3 border-b border-slate-200 pb-5 sm:flex-row sm:items-end sm:justify-between">
        <h1 class="text-2xl font-semibold tracking-tight text-slate-950">导入资料</h1>
        <div class="flex flex-wrap items-center gap-2 text-xs text-slate-500" aria-label="存储状态">
          <span class="pulse-dot" aria-hidden="true"></span>
          <span>数据保存在${esc(storageLabel)}</span>
          <button type="button" onclick="window.__importer.goBackup()" class="font-medium text-teal-700 hover:underline">备份与恢复</button>
        </div>
      </header>

      ${state.hubImportResult ? hubImportResultBanner(resultProject) : ''}

      <div class="mt-5 grid grid-cols-1 items-start gap-5 xl:grid-cols-[minmax(0,1fr)_300px]">
        <section class="min-w-0 rounded-xl border border-slate-200 bg-white p-4 sm:p-5" aria-labelledby="import-type-title">
          <h2 id="import-type-title" class="text-base font-semibold text-slate-900">资料类型</h2>
          <div class="mt-3 grid grid-cols-2 gap-2 md:grid-cols-3" role="group" aria-labelledby="import-type-title">
            ${Object.entries(HUB_TARGETS).map(([type, target]) => hubTypeCard(type, target)).join('')}
          </div>
          ${hubUploadPanel()}
        </section>

        <section class="min-w-0 rounded-xl border border-slate-200 bg-white" aria-labelledby="recent-import-title">
          <h2 id="recent-import-title" class="border-b border-slate-200 px-4 py-3 font-semibold text-slate-900">最近导入记录</h2>
          <div class="divide-y divide-slate-100">${hubRecentImports()}</div>
        </section>
      </div>
    </div>
  `;
  bindHubUpload(workspace);
}

function hubImportResultBanner(activeProject) {
  const result = state.hubImportResult;
  const projectName = activeProject?.name || '当前项目';
  return `<section class="mt-4 rounded-xl border border-teal-200 bg-teal-50/70 px-5 py-4" role="status" aria-live="polite">
    <div class="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
      <div class="flex gap-3"><span class="material-symbols-outlined icon-page text-teal-700">task_alt</span><div><h2 class="font-semibold text-teal-950">清单已导入，先完成复核再进入报价编制</h2><p class="mt-1 text-sm text-teal-900/80">${esc(result.sourceName)}已写入“${esc(projectName)}”：成功 ${result.success} 条${result.missingPrice ? `，其中 ${result.missingPrice} 条缺少单价` : ''}。请先核对质检结果和缺价条目。</p></div></div>
      <div class="flex shrink-0 gap-2"><button type="button" onclick="window.__importer.dismissHubImportResult()" class="h-9 px-3 text-sm border border-teal-300 bg-white text-teal-800 hover:bg-teal-50">留在导入中心</button><button type="button" onclick="window.__importer.openImportedBoq()" class="h-9 px-3 text-sm brand-bg text-white">进入报价编制</button></div>
    </div>
  </section>`;
}

function hubTypeCard(type, { label, icon, description }) {
  const selected = state.hubSelectedType === type;
  return `<button type="button" data-hub-type="${type}" onclick="window.__importer.selectHubType('${type}')" aria-pressed="${selected}" class="flex min-h-[68px] min-w-0 items-start gap-2 rounded-lg border px-2 py-3 text-left transition-colors sm:px-3 ${selected ? 'border-teal-600 bg-teal-50 text-teal-950' : 'border-slate-200 bg-white text-slate-900 hover:border-teal-300'}">
    <span class="material-symbols-outlined icon-inline shrink-0 ${selected ? 'text-teal-700' : 'text-slate-500'}" aria-hidden="true">${icon}</span>
    <span class="min-w-0"><span class="block text-sm font-semibold">${label}</span><span class="mt-0.5 block text-xs leading-4 text-slate-600">${description}</span></span>
  </button>`;
}

function hubUploadPanel() {
  const target = HUB_TARGETS[state.hubSelectedType];
  const projectImport = state.hubSelectedType === 'project_boq';
  const projects = projectImport ? hubProjects() : [];
  const canUpload = !projectImport || projects.length > 0;
  return `<section class="mt-5 border-t border-slate-200 pt-4" aria-labelledby="upload-file-title">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <h3 id="upload-file-title" class="text-sm font-semibold text-slate-900">上传${target.label}</h3>
      <div class="flex flex-wrap gap-3">
        ${canUpload ? '<button type="button" onclick="window.__importer.continueHubImport()" class="text-sm text-slate-600 hover:text-teal-700">CSV 设置</button>' : ''}
        <button type="button" onclick="window.__importer.downloadTemplate()" class="inline-flex items-center gap-1 text-sm font-medium text-teal-700 hover:underline"><span class="material-symbols-outlined icon-inline" aria-hidden="true">download</span>下载模板</button>
      </div>
    </div>
    ${projectImport ? `<div class="mt-3 flex flex-wrap items-center gap-2">
      ${projects.length ? `<label for="hubImportProject" class="text-sm text-slate-700">导入项目</label><select id="hubImportProject" name="projectId" class="h-9 min-w-0 max-w-full rounded border border-slate-300 bg-white px-2 text-sm">${projects.map(project => `<option value="${esc(project.id)}" ${project.id === state.projectId ? 'selected' : ''}>${esc(project.name)}</option>`).join('')}</select>` : '<span class="text-sm text-slate-600">工程量清单需要关联一个可编辑项目。</span>'}
      <button type="button" onclick="window.__importer.createHubProject()" class="h-9 rounded border border-slate-300 bg-white px-3 text-sm text-slate-700 hover:bg-slate-50">新建项目</button>
    </div>` : ''}
    ${canUpload ? `<label id="hubImportDrop" for="hubImportFile" class="mt-3 flex min-h-[112px] w-full cursor-pointer flex-col items-center justify-center rounded-lg border border-dashed border-slate-300 bg-slate-50/70 px-3 py-3 text-center hover:border-teal-500 focus-within:ring-2 focus-within:ring-teal-600 focus-within:ring-offset-2">
      <span class="material-symbols-outlined icon-page text-teal-700" aria-hidden="true">cloud_upload</span>
      <span id="hubImportPrompt" class="mt-2 text-sm font-semibold text-slate-800" aria-live="polite">选择文件或拖到这里</span>
      <span id="hubImportFileHelp" class="mt-1 text-xs text-slate-500">.xlsx、.xls、.csv · 单文件不超过 200 MB</span>
      <input id="hubImportFile" name="importFile" type="file" accept=".xlsx,.xls,.csv" aria-labelledby="hubImportPrompt" aria-describedby="hubImportFileHelp" class="sr-only">
    </label>` : ''}
  </section>`;
}

function hubProjects() {
  return state.projects.filter(project => project.status !== 'archived');
}

function bindHubUpload(workspace) {
  const projectPicker = workspace.querySelector('#hubImportProject');
  projectPicker?.addEventListener('change', () => {
    if (workspace.isInvalidated) return;
    state.projectId = projectPicker.value;
    window.__app.state.currentProjectId = projectPicker.value;
  });
  bindFileControls(workspace.querySelector('#hubImportFile'), workspace.querySelector('#hubImportDrop'), file => openHubImport(workspace, file));
}

function openHubImport(workspace, file) {
  if (workspace.isInvalidated) return;
  const targetType = state.hubSelectedType;
  const projectId = targetType === 'project_boq' ? state.projectId : '';
  if (targetType === 'project_boq' && !hubProjects().some(project => project.id === projectId)) return;
  const params = { targetType, projectId, returnTo: 'importer' };
  if (file) {
    params.importFile = file;
    const prompt = workspace.querySelector('#hubImportPrompt');
    if (prompt) prompt.textContent = '正在读取表格…';
    const input = workspace.querySelector('#hubImportFile');
    if (input) input.disabled = true;
  } else params.openUpload = true;
  return window.__app.go('ai-import', params);
}

function hubRecentRow(icon, fileName, type, count, status, badgeClass, batchId) {
  return `<div class="flex items-center gap-3 px-5 py-3">
    <span class="flex h-8 w-8 shrink-0 items-center justify-center rounded border border-slate-200 bg-slate-50 text-slate-600"><span class="material-symbols-outlined icon-inline">${icon}</span></span>
    <div class="min-w-0 flex-1"><div class="truncate text-sm font-medium text-slate-800">${esc(fileName)}</div><div class="mt-0.5 text-xs text-slate-500">${esc(type)} · ${esc(count)}</div></div>
    <span class="badge ${badgeClass}">${esc(status)}</span>
    ${batchId ? `<button type="button" class="text-xs text-teal-700 underline" onclick="window.__importer.openBatch(${esc(JSON.stringify(batchId))})">查看批次</button>` : ''}
  </div>`;
}

function hubRecentImports() {
  const meta = {
    project_boq: ['list_alt', '项目清单'], boq_library: ['format_list_bulleted', '清单库'], boq_quota_bundle: ['account_tree', '清单及定额组合'], quota: ['menu_book', '常用定额'],
    material: ['category', '材料库'], equipment: ['precision_manufacturing', '设备库'],
  };
  let records = [];
  try { records = JSON.parse(localStorage.getItem('costdb_import_history_v1') || '[]'); } catch { records = []; }
  const batches = state.batches;
  const legacy = state.storageStatus.profile === 'personal' && Array.isArray(records) && records.length ? `<details class="px-5 py-3 text-xs text-slate-600"><summary>旧记录 · 仅有摘要（资料库归属未知，${records.length} 条）</summary>${records.map(record => `<p class="mt-2">${esc(record.sourceName || '未命名文件')} · 写入 ${Number(record.committed) || 0} 行</p>`).join('')}</details>` : '';
  if (!batches.length) return legacy || '<div class="px-5 py-8 text-center text-sm text-slate-400">暂无真实导入记录</div>';
  const pages = Math.ceil(batches.length / 5), page = Math.min(state.historyPage, pages);
  return batches.slice((page - 1) * 5, page * 5).map(record => {
    const [icon, label] = meta[record.targetType] || ['upload_file', '数据'];
    const warning = record.outcome !== 'success' || Object.values(record.phases || {}).some(value => ['failed','pending'].includes(value));
    const status = { partial_recovery: '待核对', rolled_back: '已回滚', awaiting_write: '待恢复' }[record.outcome] || (warning ? '待复核' : '已完成');
    const count = record.phases?.business === 'awaiting_write' ? '等待写入' : record.counts.committed == null ? '写入待核对' : `${record.counts.committed} 条写入`;
    return hubRecentRow(icon, record.sourceName || '未命名文件', label, `${count} · ${new Date(record.importedAt).toLocaleString('zh-CN')}`, status, warning ? 'badge-yellow' : 'badge-green', record.id);
  }).join('') + (pages > 1 ? `<div class="flex justify-end gap-3 px-5 py-2 text-xs"><button ${page === 1 ? 'disabled' : ''} onclick="window.__importer.historyPage(${page - 1})">上一页</button>${page} / ${pages}<button ${page === pages ? 'disabled' : ''} onclick="window.__importer.historyPage(${page + 1})">下一页</button></div>` : '') + legacy;
}

function paint(workspace = document.getElementById('workspace')) {
  const project = currentProject();
  const mappedRows = getMappedRows();
  const quality = analyzeRows(mappedRows);
  const filteredRows = filterPreviewRows(mappedRows, quality);
  const hasUploaded = Boolean(state.fileName);

  workspace.innerHTML = `
    <div class="page-frame h-[calc(100dvh-112px)] min-h-[620px] flex flex-col">
      <div class="mb-3 flex items-center gap-3">
        <button onclick="window.__importer.showHub()" class="h-10 w-10 border border-slate-300 bg-white text-slate-600 hover:bg-slate-50 flex items-center justify-center" title="返回导入中心" aria-label="返回导入中心">
          <span class="material-symbols-outlined text-[20px]">arrow_back</span>
        </button>
        <div>
          <div class="text-lg font-semibold text-slate-900">当前任务：导入项目清单</div>
          <div class="mt-0.5 text-xs text-slate-500">把 Excel 清单整理成可编辑的项目清单，先检查，再保存到当前项目。</div>
        </div>
        <div class="flex-1"></div>
        <label class="h-10 min-w-[260px] rounded-lg border border-slate-300 bg-white px-3 text-sm text-slate-700 flex items-center gap-2">
          <span class="material-symbols-outlined text-[18px] text-blue-600">domain</span>
          <select class="w-full bg-transparent outline-none" onchange="window.__importer.setProject(this.value)">
            ${state.projects.map(p => `<option value="${p.id}" ${p.id === state.projectId ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}
          </select>
        </label>
        <button onclick="window.__importer.saveDraft()" class="h-10 px-4 text-sm border border-slate-300 bg-white hover:bg-slate-50 flex items-center gap-1.5">
          <span class="material-symbols-outlined text-[18px]">save</span>保存草稿
        </button>
        <button onclick="window.__importer.confirmImport()" class="h-10 px-4 text-sm brand-bg text-white flex items-center gap-1.5">
          <span class="material-symbols-outlined text-[18px]">download_done</span>保存到项目
        </button>
      </div>

      <div class="grid grid-cols-[minmax(0,1fr)_350px] gap-4 flex-1 min-h-0">
        <section class="min-w-0 min-h-0 flex flex-col gap-3">
          ${uploadZone(hasUploaded)}
          ${fileSummary(hasUploaded, mappedRows.length)}
          ${mappingGrid()}
          ${previewTable(filteredRows, quality)}
        </section>
        <aside class="min-w-0 border-l border-slate-200 pl-4">
          ${qualityPanel(quality, project)}
        </aside>
      </div>
    </div>
  `;
  bindUploadEvents(workspace);
}

function uploadZone(hasUploaded) {
  return `
    <div id="importDropZone" class="shrink-0 rounded-lg border border-dashed ${hasUploaded ? 'border-teal-300 bg-teal-50/40' : 'border-blue-300 bg-white'} px-5 py-4">
      <input id="importFileInput" type="file" accept=".xlsx,.xls" class="hidden" />
      <button onclick="window.__importer.pickFile()" class="w-full flex items-center justify-center gap-4 text-left">
          <span class="h-11 w-11 rounded-lg border border-blue-200 bg-blue-50 text-blue-600 flex items-center justify-center">
          <span class="material-symbols-outlined text-[28px]">upload_file</span>
        </span>
        <span>
          <span class="block font-semibold text-slate-900">${hasUploaded ? '重新选择 Excel 文件' : '点击或拖拽 Excel 文件到此处上传'}</span>
          <span class="mt-1 block text-xs text-slate-500">支持 .xlsx / .xls，建议单文件不超过 200MB。上传后先做字段映射与质量检查。</span>
        </span>
      </button>
    </div>
  `;
}

function fileSummary(hasUploaded, count) {
  const size = state.fileSize ? `${(state.fileSize / 1024 / 1024).toFixed(2)} MB` : '示例数据';
  return `
    <div class="shrink-0 rounded-lg border border-slate-200 bg-white p-3">
      <div class="grid grid-cols-[minmax(220px,1.5fr)_repeat(4,minmax(100px,0.7fr))] items-center divide-x divide-slate-200">
        <div class="min-w-0 pr-4 flex items-center gap-3">
          <span class="h-11 w-11 rounded-lg border border-emerald-200 bg-emerald-50 text-emerald-700 flex items-center justify-center">
            <span class="material-symbols-outlined text-[26px]">csv</span>
          </span>
          <div class="min-w-0">
            <div class="font-semibold text-slate-900 truncate">${esc(state.fileName || '污水厂清单_2026.xlsx')}</div>
            <div class="mt-1 flex items-center gap-2 text-xs text-slate-500">
              <span class="badge ${hasUploaded ? 'badge-green' : 'badge-yellow'}">${hasUploaded ? '已解析' : '示例预览'}</span>
              <span>${size}</span>
            </div>
          </div>
        </div>
        ${summaryCell(count.toLocaleString('zh-CN'), '总行数')}
        ${summaryCell(state.headers.length, '总列数')}
        ${summaryCell('清单明细', 'Sheet')}
        <div class="pl-4 text-right">
          <button onclick="window.__importer.pickFile()" class="text-sm font-medium text-teal-700 hover:underline">重新解析</button>
        </div>
      </div>
    </div>
  `;
}

function summaryCell(value, label) {
  return `<div class="px-4">
    <div class="text-base font-semibold tabular-nums text-slate-900">${value}</div>
    <div class="mt-1 text-xs text-slate-500">${label}</div>
  </div>`;
}

function mappingGrid() {
  const recommendation = state.templateRecommendation;
  return `
    <section class="shrink-0 rounded-lg border border-slate-200 bg-white overflow-hidden">
      <div class="px-4 py-3 border-b border-slate-200 flex items-center gap-3">
        <div>
          <div class="font-semibold text-slate-900">字段映射</div>
          <div class="mt-1 text-xs text-slate-500">系统已按常见表头自动匹配；可保存为模板、使用固定值或手动调整来源列。</div>
        </div>
        <div class="flex-1"></div>
        <button onclick="window.__importer.showTemplateMenu()" class="px-2.5 py-1.5 text-xs text-slate-700 hover:bg-slate-50 border border-slate-300 bg-white inline-flex items-center gap-1"><span class="material-symbols-outlined text-[15px]">bookmark</span>模板</button>
        <button onclick="window.__importer.showSaveTemplate()" class="px-2.5 py-1.5 text-xs text-teal-700 hover:bg-teal-50 border border-teal-200 bg-white">另存模板</button>
        ${state.activeTemplateId ? '<button onclick="window.__importer.updateActiveTemplate()" class="px-2.5 py-1.5 text-xs text-teal-700 hover:bg-teal-50 border border-teal-200 bg-white">更新当前模板</button>' : ''}
        <button onclick="window.__importer.aiMap()" class="px-2.5 py-1.5 text-xs text-teal-700 hover:bg-teal-50 border border-teal-200 bg-teal-50 inline-flex items-center gap-1">
          <span class="material-symbols-outlined text-[15px]">auto_awesome</span>AI 识别字段
        </button>
        <button onclick="window.__importer.autoMap()" class="px-2.5 py-1.5 text-xs text-teal-700 hover:bg-teal-50 border border-teal-200 bg-white">自动映射</button>
        <button onclick="window.__importer.clearMapping()" class="px-2.5 py-1.5 text-xs text-slate-600 hover:bg-slate-50 border border-slate-200 bg-white">清空映射</button>
        ${state.draftAvailable ? '<button onclick="window.__importer.restoreDraft()" class="px-2.5 py-1.5 text-xs text-slate-600 hover:bg-slate-50 border border-slate-200 bg-white">恢复草稿</button>' : ''}
      </div>
      ${recommendation ? templateRecommendationCard(recommendation) : ''}
      <div class="px-4 py-2 border-b border-slate-100 bg-slate-50 flex items-center gap-3 text-xs text-slate-600">
        <span class="font-medium text-slate-700">金额规则</span>
        <select onchange="window.__importer.setAmountRule(this.value)" class="h-7 rounded border border-slate-300 bg-white px-2 text-xs">
          <option value="calculated" ${state.amountRule === 'calculated' ? 'selected' : ''}>数量 × 综合单价</option>
          <option value="sourceAmount" ${state.amountRule === 'sourceAmount' ? 'selected' : ''}>优先使用 Excel 合价</option>
          <option value="deriveUnitPrice" ${state.amountRule === 'deriveUnitPrice' ? 'selected' : ''}>合价 ÷ 数量补单价</option>
        </select>
        <span class="text-slate-400">当前规则会同步用于预览与保存。</span>
      </div>
      <div class="max-h-[220px] overflow-auto scroll-thin">
        <table class="w-full min-w-[760px] table-fixed text-sm">
          <colgroup>
            <col class="w-[30%]" />
            <col class="w-[22%]" />
            <col class="w-[34%]" />
            <col class="w-[14%]" />
          </colgroup>
          <thead class="sticky top-0 z-10 bg-slate-50 text-xs text-slate-500">
            <tr class="text-left">
              <th class="px-3 py-2 whitespace-nowrap">Excel 列名（来源）</th>
              <th class="px-3 whitespace-nowrap">系统字段</th>
              <th class="px-3 whitespace-nowrap">识别示例</th>
              <th class="px-3 whitespace-nowrap">状态</th>
            </tr>
          </thead>
          <tbody>
            ${IMPORT_FIELD_DEFS.map(def => mappingRow(def)).join('')}
          </tbody>
        </table>
      </div>
    </section>
  `;
}

function mappingRow(def) {
  const source = state.mapping[def.key] || '';
  const mappingSource = state.mappingSources[def.key] || { type: source ? 'column' : 'none', value: source };
  const isFixed = mappingSource.type === 'fixed';
  const sample = isFixed ? (state.fixedValues[def.key] || '') : source ? firstNonEmpty(state.rawRows, source) : '';
  const meta = state.mappingMeta[def.key] || { status: source ? 'confirmed' : 'missing', reason: source ? '已确认来源列' : '未找到可识别的来源列' };
  const status = mappingStatus(meta);
  return `
    <tr class="border-t border-slate-100">
      <td class="py-2 px-3">
        <div class="flex gap-1.5">
          <select class="h-8 w-24 rounded border border-slate-300 bg-white px-1.5 text-xs" onchange="window.__importer.setMappingMode('${def.key}', this.value)">
            <option value="column" ${mappingSource.type === 'column' ? 'selected' : ''}>Excel 列</option>
            ${canUseFixedValue(def.key) ? `<option value="fixed" ${mappingSource.type === 'fixed' ? 'selected' : ''}>固定值</option>` : ''}
            <option value="none" ${mappingSource.type === 'none' ? 'selected' : ''}>不映射</option>
          </select>
          ${isFixed ? `<input value="${esc(state.fixedValues[def.key] || '')}" oninput="window.__importer.setFixedValue('${def.key}', this.value)" placeholder="输入固定值" class="h-8 min-w-0 flex-1 rounded border border-slate-300 bg-white px-2 text-sm" />` : mappingSource.type === 'none' ? '<div class="h-8 flex-1 rounded border border-dashed border-slate-200 px-2 flex items-center text-xs text-slate-400">不参与导入</div>' : `<select class="h-8 min-w-0 flex-1 rounded border border-slate-300 bg-white px-2 text-sm" onchange="window.__importer.setMapping('${def.key}', this.value)"><option value="">请选择列</option>${state.headers.map(h => `<option value="${esc(h)}" ${source === h ? 'selected' : ''}>${esc(h)}</option>`).join('')}</select>`}
        </div>
      </td>
      <td class="px-3 font-medium text-slate-800">
        ${esc(def.label)} ${def.required ? '<span class="text-red-500">*</span>' : ''}
      </td>
      <td class="px-3 text-slate-600"><div class="truncate" title="${esc(sample || '-')}">${esc(sample || '-')}</div></td>
      <td class="px-3">
        <div class="whitespace-nowrap">${status.badge}</div>
        <div class="mt-1 truncate text-[11px] text-slate-500" title="${esc(meta.reason || '')}">${esc(meta.reason || '')}</div>
        ${!source && meta.candidateSource ? `<button onclick="window.__importer.useCandidate('${def.key}')" class="mt-1 text-[11px] font-medium text-teal-700 hover:underline">使用候选列</button>` : ''}
      </td>
    </tr>
  `;
}

function mappingStatus(meta) {
  if (meta.status === 'template') return { badge: '<span class="badge badge-blue">模板应用</span>' };
  if (meta.status === 'fixed') return { badge: '<span class="badge badge-blue">固定值</span>' };
  if (meta.status === 'template-missing') return { badge: '<span class="badge badge-red">模板列缺失</span>' };
  if (meta.status === 'confirmed') return { badge: '<span class="badge badge-green">已确认</span>' };
  if (meta.status === 'needs-review') return { badge: '<span class="badge badge-yellow">待确认</span>' };
  return { badge: '<span class="badge badge-gray">未找到</span>' };
}

function templateRecommendationCard(recommendation) {
  const template = getMappingTemplate(recommendation.templateId);
  if (!template) return '';
  const detail = recommendation.missingSources.length ? `缺少：${recommendation.missingSources.join('、')}` : '所有模板列均可用';
  return `<div class="mx-4 mt-3 rounded border border-teal-200 bg-teal-50 px-3 py-2 flex items-center gap-3 text-xs">
    <span class="material-symbols-outlined text-teal-700 text-[18px]">tips_and_updates</span>
    <div class="min-w-0 flex-1"><span class="font-semibold text-teal-900">推荐模板：${esc(template.name)}</span><span class="ml-2 text-teal-800">匹配 ${recommendation.score}% · ${recommendation.matchedFields.length} 个字段</span><div class="mt-0.5 truncate text-teal-800/80">${esc(detail)}</div></div>
    <button onclick="window.__importer.applyTemplate('${template.id}')" class="px-2.5 py-1.5 border border-teal-300 bg-white text-teal-800 hover:bg-teal-100">应用模板</button>
  </div>`;
}

function previewTable(rows, quality) {
  const total = getMappedRows().length;
  const pageCount = Math.max(1, Math.ceil(rows.length / state.previewPageSize));
  const page = Math.min(state.previewPage, pageCount);
  const pageStart = (page - 1) * state.previewPageSize;
  const pageRows = rows.slice(pageStart, pageStart + state.previewPageSize);
  const firstRow = rows.length ? pageStart + 1 : 0;
  const lastRow = pageStart + pageRows.length;
  return `
    <section class="rounded-lg border border-slate-200 bg-white overflow-hidden flex-1 min-h-[260px] flex flex-col">
      <div class="px-4 py-3 border-b border-slate-200 flex items-center gap-3 shrink-0">
        <div>
          <div class="font-semibold text-slate-900">数据预览</div>
          <div class="mt-1 text-xs text-slate-500">共 ${total.toLocaleString('zh-CN')} 行，当前筛选 ${rows.length.toLocaleString('zh-CN')} 行，已选中 ${state.selectedRows.size} 行。</div>
        </div>
        <div class="flex-1"></div>
        <label class="flex items-center gap-2 text-xs text-slate-600">
          <input type="checkbox" ${state.previewOnlyIssues ? 'checked' : ''} onchange="window.__importer.setPreviewIssues(this.checked)" />
          仅显示问题行
        </label>
        <div class="relative w-72">
          <input value="${esc(state.keyword)}" oninput="window.__importer.setKeyword(this.value)" placeholder="搜索清单名称 / 项目特征"
            class="h-9 w-full rounded border border-slate-300 bg-white pl-9 pr-3 text-sm" />
          <span class="material-symbols-outlined absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 text-[18px]">search</span>
        </div>
      </div>
      <div class="overflow-auto scroll-thin flex-1">
        <table class="w-full text-sm table-fixed">
          <thead>
            <tr class="text-left border-b">
              <th class="py-2 px-3 w-12">序号</th>
              <th class="px-3 w-52">清单名称</th>
              <th class="px-3">项目特征</th>
              <th class="px-3 w-16">单位</th>
              <th class="px-3 w-24 text-right">工程量</th>
              <th class="px-3 w-28 text-right">综合单价</th>
              <th class="px-3 w-28 text-right">合价</th>
              <th class="px-3 w-24">工艺段</th>
              <th class="px-3 w-28">成本分类</th>
            </tr>
          </thead>
          <tbody>
            ${pageRows.length ? pageRows.map(row => previewRow(row, quality)).join('') : `<tr><td colspan="9" class="py-10 text-center text-slate-400">没有符合条件的预览行。</td></tr>`}
          </tbody>
        </table>
      </div>
      <div class="px-4 py-3 border-t border-slate-200 bg-white flex items-center gap-2 text-xs text-slate-500 shrink-0">
        <span>显示 ${firstRow}-${lastRow} / ${rows.length.toLocaleString('zh-CN')} 行</span>
        <span class="text-slate-300">|</span>
        <span class="${quality.errorCount ? 'text-red-600' : 'text-teal-700'}">${quality.errorCount ? `需修正 ${quality.errorCount} 个问题` : '检查通过'}</span>
        <div class="flex-1"></div>
        <label class="flex items-center gap-1.5">
          <span>每页</span>
          <select onchange="window.__importer.setPreviewPageSize(this.value)" class="h-7 rounded border border-slate-300 bg-white px-1.5 text-xs">
            ${PREVIEW_PAGE_SIZES.map(size => `<option value="${size}" ${state.previewPageSize === size ? 'selected' : ''}>${size}</option>`).join('')}
          </select>
          <span>条</span>
        </label>
        <div class="flex items-center gap-1">
          <button onclick="window.__importer.setPreviewPage(${page - 1})" ${page === 1 ? 'disabled' : ''} title="上一页" aria-label="上一页" class="h-7 w-7 border border-slate-200 bg-white text-slate-600 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-40 flex items-center justify-center"><span class="material-symbols-outlined text-[16px]">chevron_left</span></button>
          <span class="min-w-16 text-center tabular-nums">${page} / ${pageCount}</span>
          <button onclick="window.__importer.setPreviewPage(${page + 1})" ${page === pageCount ? 'disabled' : ''} title="下一页" aria-label="下一页" class="h-7 w-7 border border-slate-200 bg-white text-slate-600 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-40 flex items-center justify-center"><span class="material-symbols-outlined text-[16px]">chevron_right</span></button>
        </div>
      </div>
    </section>
  `;
}

function previewRow(row, quality) {
  const hasIssue = quality.issueRows.has(row.index);
  const rowBg = hasIssue ? 'bg-amber-50/40' : 'hover:bg-slate-50';
  const priceMissing = quality.priceMapped && hasMissingPrice(row.unitPrice);
  return `
    <tr class="border-b border-slate-100 ${rowBg}">
      <td class="py-2 px-3 tabular-nums text-slate-500">${row.index + 1}</td>
      <td class="px-3 font-medium text-slate-800 truncate" title="${esc(row.name)}">${esc(row.name || '-')}</td>
      <td class="px-3 text-slate-600 truncate" title="${esc(row.feature)}">${esc(row.feature || '-')}</td>
      <td class="px-3 ${!row.unit ? 'bg-red-50 text-red-700' : ''}">${esc(row.unit || '缺失')}</td>
      <td class="px-3 text-right tabular-nums ${row.qty <= 0 ? 'bg-amber-50 text-amber-700' : ''}">${formatNumber(row.qty)}</td>
      <td class="px-3 text-right tabular-nums ${priceMissing ? 'bg-amber-50 text-amber-700' : !quality.priceMapped ? 'text-slate-400' : ''}">
        ${!quality.priceMapped ? '未映射' : priceMissing ? '-' : fmtMoney(row.unitPrice)}
      </td>
      <td class="px-3 text-right tabular-nums ${state.amountRule === 'sourceAmount' ? 'text-teal-700 font-medium' : 'text-slate-600'}">${fmtMoney(row.amount)}</td>
      <td class="px-3 text-slate-600 truncate">${esc(row.process || '-')}</td>
      <td class="px-3 text-slate-600 truncate">${esc(row.costCategory || categoryGuess(row.name))}</td>
    </tr>
  `;
}

function qualityPanel(quality, project) {
  const repairs = suggestImportRepairs(getMappedRows(), quality, { project }).suggestions || [];
  const errorTabLabel = quality.errorCount
    ? `错误 (${quality.errorCount})`
    : quality.priceMapped ? '错误 (0)' : '待确认 (1)';
  const tabs = [
    ['errors', errorTabLabel],
    ['warnings', `警告 (${quality.warningCount})`],
    ['suggestions', `建议 (${quality.suggestionCount})`],
  ];
  return `
    <div class="h-full flex flex-col min-h-0">
      <div class="shrink-0">
        <div class="font-semibold text-slate-900">导入检查</div>
        <div class="mt-2 grid grid-cols-3 gap-2">
          ${metricBox('识别行', quality.total, '')}
          ${metricBox('可保存', quality.importable, 'text-teal-700')}
          ${metricBox('质量分', `${quality.score}`, quality.score >= 80 ? 'text-teal-700' : 'text-amber-700')}
        </div>
        <div class="mt-4 flex border-b border-slate-200">
          ${tabs.map(([key, label]) => `<button onclick="window.__importer.setIssueTab('${key}')" class="px-4 py-2 text-sm border-b-2 ${state.activeIssueTab === key ? 'border-teal-600 text-teal-700 font-semibold' : 'border-transparent text-slate-500'}">${label}</button>`).join('')}
        </div>
        <div class="mt-3 text-xs text-slate-500">共 <span class="text-red-600 font-semibold">${quality.errorCount + quality.warningCount}</span> 条问题，涉及 ${quality.issueRows.size} 行。</div>
      </div>

      <div class="mt-3 flex-1 min-h-0 overflow-auto scroll-thin space-y-3 pr-1">
        ${issueCards(quality)}
        ${repairs.length ? `<div class="rounded-lg border border-teal-200 bg-teal-50 p-3">
          <div class="flex items-center gap-2 font-medium text-teal-900">
            <span class="material-symbols-outlined text-[17px]">auto_awesome</span>AI 修复建议
          </div>
          <div class="mt-2 space-y-2 text-xs text-teal-900">
            ${repairs.slice(0, 8).map(item => `<div class="rounded border border-teal-200 bg-white/80 px-2 py-2">
              <div class="font-medium">第 ${Number(item.rowIndex || 0) + 1} 行 · ${esc(item.type)}</div>
              <div class="mt-1 leading-5">${esc(item.suggestion)}</div>
            </div>`).join('')}
          </div>
          ${repairs.length > 8 ? `<div class="mt-2 text-xs text-teal-800/80">另有 ${repairs.length - 8} 条建议未显示。</div>` : ''}
        </div>` : ''}
      </div>

      <div class="mt-4 shrink-0 rounded-lg border border-slate-200 bg-white p-3">
        <div class="flex items-center gap-2">
          <span class="material-symbols-outlined text-[18px] text-teal-700">inventory_2</span>
          <div class="font-medium text-slate-900">保存目标</div>
        </div>
        <div class="mt-2 text-xs text-slate-500">项目：${esc(project?.name || '未选择项目')}</div>
        <div class="mt-3 grid grid-cols-2 gap-2">
          <label class="rounded border border-slate-200 bg-slate-50 px-2 py-2 text-xs">
            <input type="radio" name="importMode" value="append" ${state.importMode === 'append' ? 'checked' : ''} onchange="window.__importer.setMode('append')" />
            追加到当前清单
          </label>
          <label class="rounded border border-slate-200 bg-slate-50 px-2 py-2 text-xs">
            <input type="radio" name="importMode" value="replace" ${state.importMode === 'replace' ? 'checked' : ''} onchange="window.__importer.setMode('replace')" />
            覆盖当前清单
          </label>
        </div>
        <div class="mt-3 flex gap-2">
          <button onclick="window.__importer.goBOQ()" class="flex-1 h-9 text-sm border border-slate-300 bg-white hover:bg-slate-50">打开清单</button>
          <button onclick="window.__importer.confirmImport()" class="flex-1 h-9 text-sm brand-bg text-white">保存到项目</button>
        </div>
      </div>
    </div>
  `;
}

function metricBox(label, value, cls) {
  return `<div class="rounded border border-slate-200 bg-white px-3 py-2">
    <div class="text-[11px] text-slate-500">${label}</div>
    <div class="mt-1 text-lg font-semibold tabular-nums ${cls || 'text-slate-900'}">${value}</div>
  </div>`;
}

function issueCards(quality) {
  const issues = state.activeIssueTab === 'errors' ? [
    {
      icon: 'functions',
      tone: quality.amountRuleInvalid ? 'red' : 'green',
      title: quality.amountRuleInvalid ? '金额规则缺少合价来源列' : '金额规则可用',
      desc: quality.amountRuleInvalid ? '当前规则依赖 Excel 合价列，请先映射“合价”字段，或改回数量乘单价。' : `当前使用：${amountRuleLabel(state.amountRule)}`,
      rows: [],
      action: '',
      handler: '',
    },
    {
      icon: 'rule',
      tone: 'red',
      title: `必填字段未映射（${quality.requiredUnmapped.length}）`,
      desc: '名称、单位和工程量必须绑定 Excel 列后才能保存。',
      rows: [],
      action: '',
      handler: '',
    },
    {
      icon: 'link_off',
      tone: 'red',
      title: `模板列缺失（${quality.templateMissing.length}）`,
      desc: quality.templateMissing.length ? quality.templateMissing.map(item => item.label || item.key).join('、') : '当前模板引用的列都存在。',
      rows: [],
      action: '',
      handler: '',
    },
    {
      icon: quality.priceMapped ? 'error' : 'info',
      tone: quality.priceMapped ? 'red' : 'amber',
      title: priceIssueTitle(quality),
      desc: priceIssueDescription(quality),
      rows: quality.missingPrice,
      action: quality.priceMapped ? '批量设为待询价' : '',
      handler: quality.priceMapped ? 'repairMissingPrice' : '',
    },
    {
      icon: 'error',
      tone: 'red',
      title: `单位缺失（${quality.missingUnit.length}）`,
      desc: '存在单位为空或无法识别的行，会影响指标口径。',
      rows: quality.missingUnit,
      action: '使用上一行单位',
      handler: 'repairUnitFromPrevious',
    },
  ] : state.activeIssueTab === 'warnings' ? [
    {
      icon: 'warning',
      tone: 'amber',
      title: `无法识别分类（${quality.unknownCategory.length}）`,
      desc: '成本分类无法稳定匹配到系统分类，建议先归到其他分类。',
      rows: quality.unknownCategory,
      action: '映射到其他分类',
      handler: 'mapUnknownCategory',
    },
    {
      icon: 'warning',
      tone: 'amber',
      title: `工程量为 0（${quality.zeroQty.length}）`,
      desc: '工程量为空或为 0 的行会导致合价为 0。',
      rows: quality.zeroQty,
      action: '仅保留预警',
      handler: '',
    },
    {
      icon: 'warning',
      tone: 'amber',
      title: `合价不一致（${quality.amountMismatch.length}）`,
      desc: 'Excel 合价与工程量乘综合单价存在大于 0.01 的差异，系统不会自动改写原数据。',
      rows: quality.amountMismatch,
      action: '',
      handler: '',
    },
  ] : [
    {
      icon: 'tips_and_updates',
      tone: 'blue',
      title: `重复清单项（${quality.duplicates.length}）`,
      desc: '存在重复的清单名称及项目特征，可合并后再保存。',
      rows: quality.duplicates,
      action: '合并重复项',
      handler: 'mergeDuplicateRows',
    },
    {
      icon: 'check_circle',
      tone: 'green',
      title: `已通过检查项（${quality.passCount}）`,
      desc: '这些行已具备保存所需的名称、单位、工程量字段。',
      rows: [],
      action: '',
      handler: '',
    },
  ];

  return issues.map(issueCard).join('');
}

function priceIssueTitle(quality) {
  if (quality.priceMapped) return `缺单价（${quality.missingPrice.length}）`;
  return quality.priceField.status === 'needs-review' ? '单价列待确认' : '未识别单价列';
}

function priceIssueDescription(quality) {
  if (quality.priceMapped) return '存在综合单价为空或非数字的行，保存后将按 0 计价。';
  if (quality.priceField.status === 'needs-review') return `检测到候选列“${quality.priceField.candidateSource}”，因置信度不足未自动使用，请在字段映射区确认。`;
  return '源文件中未找到可识别的综合单价列。若文件本身没有报价，可继续保存并在后续补价。';
}

function issueCard(issue) {
  const colors = {
    red: 'border-red-200 bg-red-50/40 text-red-700',
    amber: 'border-amber-200 bg-amber-50/40 text-amber-700',
    blue: 'border-blue-200 bg-blue-50/40 text-blue-700',
    green: 'border-emerald-200 bg-emerald-50/40 text-emerald-700',
  };
  const rows = issue.rows.slice(0, 4);
  return `
    <div class="rounded-lg border ${colors[issue.tone] || colors.blue} bg-white overflow-hidden">
      <div class="px-3 py-3 flex items-start gap-2">
        <span class="material-symbols-outlined text-[18px] mt-0.5">${issue.icon}</span>
        <div class="min-w-0 flex-1">
          <div class="font-semibold text-slate-900">${esc(issue.title)}</div>
          <div class="mt-1 text-xs text-slate-500">${esc(issue.desc)}</div>
          ${rows.length ? `<div class="mt-3 space-y-1 text-xs text-slate-600">${rows.map(r => `<div>第 ${r.index + 1} 行　${esc(r.name || '未命名清单')}</div>`).join('')}<div>...</div></div>` : ''}
          ${issue.action ? `<div class="mt-3 text-right"><button onclick="${issue.handler ? `window.__importer.${issue.handler}()` : ''}" class="px-3 py-1.5 text-xs rounded border border-slate-300 bg-white text-slate-700 hover:bg-slate-50">${esc(issue.action)}</button></div>` : ''}
        </div>
      </div>
    </div>
  `;
}

function bindUploadEvents(workspace = document.getElementById('workspace')) {
  bindFileControls(workspace.querySelector('#importFileInput'), workspace.querySelector('#importDropZone'), file => handleFile(file, workspace));
}

function bindFileControls(input, dropZone, onFile) {
  if (!input || !dropZone) return;
  const selectFile = files => {
    if (!files?.length || input.disabled) return;
    if (files.length > 1) return toast('一次只能导入一个表格文件。', 'error');
    return onFile(files[0]);
  };
  input.onchange = () => {
    selectFile(input.files);
    input.value = '';
  };
  dropZone.ondragover = event => {
    if (!Array.from(event.dataTransfer?.types || []).includes('Files')) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
    dropZone.classList.add('ring-2', 'ring-teal-300');
  };
  dropZone.ondragleave = event => {
    if (!dropZone.contains(event.relatedTarget)) dropZone.classList.remove('ring-2', 'ring-teal-300');
  };
  dropZone.ondrop = event => {
    event.preventDefault();
    dropZone.classList.remove('ring-2', 'ring-teal-300');
    selectFile(event.dataTransfer?.files);
  };
}

function pickFile(workspace = document.getElementById('workspace')) {
  workspace.querySelector('#importFileInput')?.click();
}

async function handleFile(file, workspace = document.getElementById('workspace')) {
  if (!file) return;
  try {
    const rows = await parseExcel(file, { includeLocation: true });
    if (!rows.length) {
      toast('文件为空或第一个工作表没有可读取的数据', 'error');
      return;
    }
    state.batchId = newImportBatchId();
    state.fileName = file.name;
    state.fileSize = file.size || 0;
    state.rawRows = rows;
    state.headers = Object.keys(rows[0] || {});
    applyMappingResult(buildImportMapping(state.headers, state.rawRows));
    refreshTemplateRecommendation();
    state.selectedRows.clear();
    state.previewPage = 1;
    toast(`已解析 ${rows.length} 行，${mappingToastMessage('自动确认')}`, 'success');
    paint(workspace);
  } catch (err) {
    console.error(err);
    toast(`解析失败：${err.message}`, 'error');
  }
}

async function importQuotaExcel() {
  await window.__app.go('ai-import', { targetType: 'quota' });
}

function showQuotaImportResult(result) {
  openModal('常用定额导入结果', `
    <div class="grid grid-cols-4 gap-2 text-sm mb-4">
      ${importResultBox('总行数', result.total)}
      ${importResultBox('成功', result.success)}
      ${importResultBox('失败', result.failed)}
      ${importResultBox('缺单价', result.missingPrice)}
    </div>
    <div class="text-sm text-slate-600 mb-3">新增 ${result.added} 条，更新 ${result.updated} 条，跳转到我的定额库后可继续筛选缺单价或加入项目清单。</div>
    ${(result.warnings || []).length ? `
      <div class="rounded-lg border border-amber-200 bg-amber-50 p-3 max-h-56 overflow-auto scroll-thin">
        <div class="font-medium text-amber-900 mb-1">需要注意</div>
        <ul class="list-disc pl-5 text-sm text-amber-800 space-y-1">
          ${result.warnings.slice(0, 30).map(w => `<li>${esc(w)}</li>`).join('')}
        </ul>
        ${result.warnings.length > 30 ? `<div class="text-xs text-amber-700 mt-2">仅显示前 30 条提示。</div>` : ''}
      </div>
    ` : '<div class="text-sm text-slate-500">未发现导入警告。</div>'}
  `, `
    <button id="quotaAiClean" class="px-3 py-1.5 text-sm border border-teal-300 text-teal-700 rounded">AI 清洗导入定额</button>
    <button onclick="window.__modalClose ? window.__modalClose() : document.getElementById('modal').classList.add('hidden')" class="px-3 py-1.5 text-sm brand-bg text-white rounded">知道了</button>
  `);
  document.getElementById('quotaAiClean').onclick = showQuotaBatchCleanup;
}

async function showQuotaBatchCleanup() {
  const result = await suggestQuotaBatchCleanup(await quotaRepo.all());
  const rows = result.suggestions || [];
  openModal('AI 清洗定额库', `
    <div class="space-y-4 text-sm">
      <div class="rounded border border-teal-200 bg-teal-50 p-3 text-teal-900">${esc(result.summary)}</div>
      <div class="max-h-[52vh] overflow-auto scroll-thin rounded border border-slate-200 bg-white">
        <table class="w-full text-xs">
          <thead class="sticky top-0 bg-slate-50 text-left text-slate-500"><tr><th class="py-2 px-2 w-10">应用</th><th class="px-2">名称</th><th class="px-2">分类</th><th class="px-2">单位</th><th class="px-2">特征/规则</th></tr></thead>
          <tbody>
            ${rows.map((row, index) => `<tr class="border-t">
              <td class="py-2 px-2"><input type="checkbox" data-quota-clean="${index}" ${row.apply ? 'checked' : ''} /></td>
              <td class="px-2 font-medium">${esc(row.name || '')}</td>
              <td class="px-2">${esc(row.category || '')}</td>
              <td class="px-2">${esc(row.unit || '')}</td>
              <td class="px-2 text-slate-500">${esc(row.feature || row.rule || '')}</td>
            </tr>`).join('')}
          </tbody>
        </table>
      </div>
    </div>
  `, `
    <button onclick="window.__modalClose ? window.__modalClose() : document.getElementById('modal').classList.add('hidden')" class="px-3 py-1.5 text-sm border rounded">取消</button>
    <button id="quotaCleanApply" class="px-3 py-1.5 text-sm brand-bg text-white rounded">应用选中清洗</button>
  `);
  document.getElementById('quotaCleanApply').onclick = async () => {
    const selected = Array.from(document.querySelectorAll('[data-quota-clean]:checked')).map(input => rows[Number(input.dataset.quotaClean)]).filter(Boolean);
    for (const row of selected) {
      await quotaRepo.update(row.id, {
        category: row.category,
        unit: row.unit,
        tags: row.tags,
        feature: row.feature,
        work: row.work,
        rule: row.rule,
      });
    }
    closeModal();
    toast(`已清洗 ${selected.length} 条定额`, 'success');
    window.__app.go('quota');
  };
}

function importResultBox(label, value) {
  return `<div class="rounded border border-slate-200 bg-white p-3">
    <div class="text-xs text-slate-500">${esc(label)}</div>
    <div class="mt-1 text-xl font-semibold tabular-nums text-slate-900">${esc(value)}</div>
  </div>`;
}

function loadSample() {
  state.batchId = newImportBatchId();
  state.fileName = '';
  state.fileSize = 0;
  state.rawRows = SAMPLE_ROWS;
  state.headers = Object.keys(SAMPLE_ROWS[0]);
  applyMappingResult(buildImportMapping(state.headers, state.rawRows));
  refreshTemplateRecommendation();
  state.previewPage = 1;
}

function applyMappingResult(result) {
  state.mapping = result.mapping || {};
  state.mappingMeta = result.fields || {};
  state.mappingSources = Object.fromEntries(Object.entries(state.mapping).map(([key, value]) => [key, { type: value ? 'column' : 'none', value: value || '' }]));
  state.fixedValues = { ...(result.fixedValues || {}) };
  Object.keys(state.fixedValues).forEach(key => {
    state.mappingSources[key] = { type: 'fixed', value: state.fixedValues[key] };
    state.mappingMeta[key] = { ...(state.mappingMeta[key] || {}), status: 'fixed', reason: '将使用固定填充值' };
  });
  state.amountRule = result.amountRule || 'calculated';
}

function mappingToastMessage(prefix) {
  const fields = Object.values(state.mappingMeta);
  const confirmed = fields.filter(field => field.status === 'confirmed').length;
  const pending = fields.filter(field => field.status === 'needs-review').length;
  return `${prefix} ${confirmed} 项${pending ? `，${pending} 项待确认` : ''}`;
}

function getMappedRows() {
  return state.rawRows.map((row, index) => {
    const rawName = mappedValue(row, 'name');
    const rawFeature = mappedValue(row, 'feature');
    const split = splitNameFeature(rawName, rawFeature);
    const qty = parseNumber(mappedValue(row, 'qty'));
    const sourceUnitPrice = parseNumber(mappedValue(row, 'unitPrice'));
    const rawAmount = mappedValue(row, 'amount');
    const sourceAmount = String(rawAmount ?? '').trim() ? Number(String(rawAmount).replace(/[,，]/g, '')) : null;
    const pricing = resolveImportPricing({ qty, unitPrice: sourceUnitPrice, amount: sourceAmount, amountRule: state.amountRule });
    return {
      index,
      source: row,
      name: split.name,
      feature: split.feature,
      unit: mappedValue(row, 'unit'),
      qty: pricing.qty,
      unitPrice: pricing.unitPrice,
      sourceAmount: pricing.sourceAmount,
      calculatedAmount: pricing.calculatedAmount,
      amount: pricing.amount,
      process: mappedValue(row, 'process'),
      costCategory: mappedValue(row, 'costCategory'),
    };
  });
}

function analyzeRows(rows) {
  const missingName = rows.filter(row => !row.name);
  const missingUnit = rows.filter(row => row.name && !row.unit);
  const priceField = state.mappingMeta.unitPrice || {};
  const amountField = state.mappingMeta.amount || {};
  const priceMapped = Boolean(state.mapping.unitPrice);
  const amountMapped = Boolean(state.mapping.amount);
  const amountRuleInvalid = (state.amountRule === 'sourceAmount' || state.amountRule === 'deriveUnitPrice') && !amountMapped;
  const missingPrice = priceMapped ? rows.filter(row => row.name && hasMissingPrice(row.unitPrice)) : [];
  const zeroQty = rows.filter(row => row.name && !(row.qty > 0));
  const unknownCategory = rows.filter(row => row.name && !row.costCategory && categoryGuess(row.name) === '其他');
  const requiredUnmapped = IMPORT_FIELD_DEFS.filter(def => def.required && !hasMappedValue(def.key));
  const templateMissing = Object.values(state.mappingMeta).filter(field => field.status === 'template-missing');
  const amountMismatch = rows.filter(row => row.name && row.sourceAmount > 0 && row.qty > 0 && row.unitPrice > 0 && Math.abs(row.sourceAmount - row.calculatedAmount) > 0.01);
  const derivablePrice = state.amountRule === 'deriveUnitPrice'
    ? rows.filter(row => row.name && row.sourceAmount > 0 && row.qty > 0 && !parseNumber(mappedValue(row.source, 'unitPrice')))
    : [];
  const seen = new Map();
  const duplicates = [];
  rows.forEach(row => {
    if (!row.name) return;
    const key = `${row.name}|${(row.feature || '').slice(0, 30)}`;
    if (seen.has(key)) duplicates.push(row);
    else seen.set(key, row.index);
  });
  const issueRows = new Set([...missingName, ...missingUnit, ...missingPrice, ...zeroQty, ...unknownCategory, ...duplicates].map(r => r.index));
  const errorCount = missingName.length + missingUnit.length + missingPrice.length + requiredUnmapped.length + templateMissing.length + (amountRuleInvalid ? 1 : 0);
  const warningCount = zeroQty.length + unknownCategory.length + amountMismatch.length;
  const suggestionCount = duplicates.length;
  const importable = rows.filter(row => row.name && row.unit && row.qty > 0).length;
  const score = rows.length ? Math.max(35, Math.round(100 - ((errorCount * 2 + warningCount + suggestionCount * 0.5) / rows.length) * 100)) : 0;
  return {
    total: rows.length,
    importable,
    score,
    missingName,
    missingUnit,
    missingPrice,
    priceField,
    priceMapped,
    amountField,
    amountMapped,
    amountRuleInvalid,
    requiredUnmapped,
    templateMissing,
    amountMismatch,
    derivablePrice,
    zeroQty,
    unknownCategory,
    duplicates,
    issueRows,
    errorCount,
    warningCount,
    suggestionCount,
    passCount: Math.max(0, rows.length - issueRows.size),
  };
}

function filterPreviewRows(rows, quality) {
  let next = rows;
  if (state.previewOnlyIssues) next = next.filter(row => quality.issueRows.has(row.index));
  const kw = state.keyword.trim().toLowerCase();
  if (kw) {
    next = next.filter(row => `${row.name} ${row.feature} ${row.process} ${row.costCategory}`.toLowerCase().includes(kw));
  }
  return next;
}

async function confirmImport() {
  if (!state.projectId) {
    toast('请先选择项目', 'error');
    return;
  }
  const quality = analyzeRows(getMappedRows());
  if (quality.requiredUnmapped.length) {
    toast(`请先完成必填字段映射：${quality.requiredUnmapped.map(field => field.label).join('、')}`, 'error');
    return;
  }
  if (quality.templateMissing.length) {
    toast('模板存在缺失来源列，请重新选择对应 Excel 列后再保存', 'error');
    return;
  }
  if (quality.amountRuleInvalid) {
    toast('当前金额规则需要先映射合价列', 'error');
    return;
  }
  const rows = getMappedRows().map(row => {
    const origin = row.source[SOURCE_LOCATION] || { sheetName: state.fileName ? '原表行号待核对' : '示例预览', sourceRowNumbers: [] };
    const issues = [];
    if (!row.name) issues.push({ severity: 'error', message: '缺少清单名称' });
    if (!row.unit) issues.push({ severity: 'error', message: '缺少计量单位' });
    if (!(row.qty > 0)) issues.push({ severity: 'error', message: '工程量必须大于 0' });
    return { id: `detail-${row.index}`, ...origin, importable: !issues.length, issues, data: {
      code: '', name: row.name, feature: row.feature, unit: row.unit, qty: row.qty, factor: 1, unitPrice: row.unitPrice,
      amount: row.amount, sourceAmount: row.sourceAmount, sourceSheetName: origin.sheetName,
      priceMissing: hasMissingPrice(row.unitPrice), structureGroup: row.costCategory || categoryGuess(row.name),
    } };
  });
  const valid = rows.filter(row => row.importable).length;
  if (!valid) return toast('没有可保存的清单行', 'error');
  if (!state.fileName && !confirm('当前显示的是示例预览数据。确认后会保存到所选项目清单。确定保存？')) return;
  const preview = { rows, targetType: 'project_boq', amountRule: state.amountRule, counts: { total: rows.length, valid, skipped: 0 } };
  state.batchId ||= newImportBatchId();
  const options = { projectId: state.projectId, sourceName: state.fileName || '示例预览数据', mode: state.importMode, batchId: state.batchId };
  try {
    const plan = await planImport(preview, options);
    const d = plan.report.domainResult;
    if (state.importMode === 'replace' && !confirm(`覆盖 ${d.replaced} 行，项目总价 ${fmtMoney(d.previousTotal, d.currency)} → ${fmtMoney(d.totalCost, d.currency)}。确定覆盖？`)) return;
    const batch = await commitImport(preview, { ...options, expectedSignature: plan.signature });
    if (batch.phases.business !== 'committed' || ['failed', 'pending'].includes(batch.phases.index) || ['failed', 'pending'].includes(batch.phases.folder)) {
      return window.__app.go('ai-import', { batchId: batch.id });
    }
    toast(`已保存 ${batch.counts.committed} 条清单`, 'success');
    window.__app.state.currentProjectId = options.projectId;
    window.__app.go('importer', { mode: 'hub', importResult: {
      projectId: options.projectId, success: batch.counts.committed, missingPrice: batch.counts.pending,
      total: batch.counts.total, sourceName: batch.sourceName,
    } });
  } catch (err) {
    console.error(err);
    toast(`保存失败：${err.message}`, 'error');
  }
}

function saveDraft() {
  const payload = {
    projectId: state.projectId,
    fileName: state.fileName,
    fileSize: state.fileSize,
    rawRows: state.rawRows, rowOrigins: state.rawRows.map(row => row[SOURCE_LOCATION] || null), batchId: state.batchId,
    headers: state.headers,
    mapping: state.mapping,
    mappingMeta: state.mappingMeta,
    mappingSources: state.mappingSources,
    fixedValues: state.fixedValues,
    amountRule: state.amountRule,
    activeTemplateId: state.activeTemplateId,
    savedAt: new Date().toISOString(),
  };
  localStorage.setItem('importer_draft', JSON.stringify(payload));
  state.draftAvailable = true;
  toast('导入草稿已保存到本机', 'success');
}

function restoreDraft() {
  const draft = readDraft();
  if (!draft?.rawRows?.length) {
    toast('没有可恢复的导入草稿');
    return;
  }
  state.projectId = draft.projectId || state.projectId;
  state.fileName = draft.fileName || '';
  state.fileSize = draft.fileSize || 0;
  state.rawRows = draft.rawRows;
  state.batchId = draft.batchId || newImportBatchId();
  state.rawRows.forEach((row, i) => { if (draft.rowOrigins?.[i]) row[SOURCE_LOCATION] = draft.rowOrigins[i]; });
  state.headers = draft.headers?.length ? draft.headers : Object.keys(draft.rawRows[0] || {});
  state.mapping = draft.mapping || {};
  state.mappingMeta = draft.mappingMeta || {};
  state.mappingSources = draft.mappingSources || Object.fromEntries(Object.entries(state.mapping).map(([key, value]) => [key, { type: value ? 'column' : 'none', value: value || '' }]));
  state.fixedValues = draft.fixedValues || {};
  state.amountRule = draft.amountRule || 'calculated';
  state.activeTemplateId = draft.activeTemplateId || '';
  state.previewPage = 1;
  refreshTemplates();
  refreshTemplateRecommendation();
  toast('已恢复本机导入草稿', 'success');
  paint();
}

function refreshTemplates() {
  state.templates = listMappingTemplates({ projectId: state.projectId });
}

function refreshTemplateRecommendation() {
  if (!state.headers.length) {
    state.templateRecommendation = null;
    return;
  }
  const matches = state.templates
    .map(template => ({ ...matchMappingTemplate(template, state.headers), templateId: template.id }))
    .filter(match => match.status === 'recommended')
    .sort((a, b) => b.score - a.score);
  state.templateRecommendation = matches[0] || null;
}

function showTemplateMenu() {
  refreshTemplates();
  const templates = state.templates;
  openModal('字段映射模板', `
    <div class="space-y-3 text-sm">
      <div class="rounded border border-teal-200 bg-teal-50 px-3 py-2 text-teal-900">模板仅保存在当前浏览器本地；应用前会核对当前 Excel 表头，不会静默覆盖映射。</div>
      ${templates.length ? `<div class="space-y-2">${templates.map(template => {
        const match = state.headers.length ? matchMappingTemplate(template, state.headers) : null;
        return `<div class="rounded border border-slate-200 bg-white px-3 py-3 flex items-center gap-3"><div class="min-w-0 flex-1"><div class="font-medium text-slate-900">${esc(template.name)} <span class="ml-1 text-xs font-normal text-slate-500">${template.scope === 'project' ? '项目专属' : '全局'}</span></div><div class="mt-1 text-xs text-slate-500">${match ? `当前文件匹配 ${match.score}%` : '选择 Excel 后可计算匹配率'} · ${amountRuleLabel(template.amountRule)}</div></div><button onclick="window.__importer.applyTemplate('${template.id}')" class="px-3 py-1.5 border border-teal-300 text-teal-700 hover:bg-teal-50">应用</button></div>`;
      }).join('')}</div>` : '<div class="py-5 text-center text-slate-500">还没有映射模板。完成一次映射后，可将其保存为全局或项目专属模板。</div>'}
    </div>
  `, `<button onclick="window.__importer.showTemplateManager()" class="px-3 py-1.5 text-sm border border-slate-300 bg-white">管理模板</button><button onclick="window.__importer.showSaveTemplate()" class="px-3 py-1.5 text-sm brand-bg text-white">另存当前映射</button>`);
}

function showSaveTemplate(templateId = '') {
  const existing = templateId ? getMappingTemplate(templateId) : null;
  const template = existing || buildCurrentTemplate();
  openModal(existing ? '编辑字段映射模板' : '另存字段映射模板', `
    <div class="space-y-4 text-sm">
      <label class="block"><span class="block mb-1 text-slate-600">模板名称</span><input id="mappingTemplateName" value="${esc(template.name || '')}" placeholder="例如：设计院工程量清单" class="h-9 w-full rounded border border-slate-300 px-3" /></label>
      <div class="grid grid-cols-2 gap-3">
        <label class="rounded border border-slate-200 p-3"><input type="radio" name="mappingTemplateScope" value="global" ${template.scope !== 'project' ? 'checked' : ''} /> 全局模板<div class="mt-1 text-xs text-slate-500">所有项目均可使用</div></label>
        <label class="rounded border border-slate-200 p-3"><input type="radio" name="mappingTemplateScope" value="project" ${template.scope === 'project' ? 'checked' : ''} /> 项目专属<div class="mt-1 text-xs text-slate-500">仅当前项目可见</div></label>
      </div>
      <label class="block"><span class="block mb-1 text-slate-600">金额规则</span><select id="mappingTemplateAmountRule" class="h-9 w-full rounded border border-slate-300 px-3"><option value="calculated" ${template.amountRule === 'calculated' ? 'selected' : ''}>数量 × 综合单价</option><option value="sourceAmount" ${template.amountRule === 'sourceAmount' ? 'selected' : ''}>优先使用 Excel 合价</option><option value="deriveUnitPrice" ${template.amountRule === 'deriveUnitPrice' ? 'selected' : ''}>合价 ÷ 数量补单价</option></select></label>
      <div class="rounded border border-slate-200 bg-slate-50 p-3 text-xs text-slate-600">将保存 ${Object.values(template.mapping || {}).filter(Boolean).length} 个来源列，以及 ${Object.values(template.fixedValues || {}).filter(Boolean).length} 个固定值。模板不保存 Excel 明细数据。</div>
    </div>
  `, `<button onclick="window.__modalClose()" class="px-3 py-1.5 text-sm border border-slate-300 bg-white">取消</button><button onclick="window.__importer.saveTemplateForm('${template.id || ''}')" class="px-3 py-1.5 text-sm brand-bg text-white">保存模板</button>`);
}

function saveTemplateForm(templateId = '') {
  const name = document.getElementById('mappingTemplateName')?.value?.trim();
  const scope = document.querySelector('input[name="mappingTemplateScope"]:checked')?.value || 'global';
  const amountRule = document.getElementById('mappingTemplateAmountRule')?.value || 'calculated';
  try {
    const existing = templateId ? getMappingTemplate(templateId) : null;
    const current = existing || buildCurrentTemplate();
    const saved = saveMappingTemplate({
      ...(existing || {}), ...current, id: templateId || undefined, name, scope,
      projectId: scope === 'project' ? state.projectId : '', amountRule,
    });
    state.activeTemplateId = saved.id;
    refreshTemplates();
    refreshTemplateRecommendation();
    closeModal();
    toast('字段映射模板已保存到本机', 'success');
    paint();
  } catch (err) {
    toast(err.message, 'error');
  }
}

function showTemplateManager() {
  refreshTemplates();
  const groups = [
    ['全局模板', state.templates.filter(template => template.scope === 'global')],
    ['当前项目模板', state.templates.filter(template => template.scope === 'project')],
  ];
  openModal('管理字段映射模板', `<div class="space-y-5 text-sm">${groups.map(([title, templates]) => `<section><div class="mb-2 font-semibold text-slate-800">${title}</div>${templates.length ? `<div class="space-y-2">${templates.map(template => `<div class="rounded border border-slate-200 bg-white px-3 py-2 flex items-center gap-2"><div class="min-w-0 flex-1"><div class="font-medium">${esc(template.name)}</div><div class="mt-1 text-xs text-slate-500">${amountRuleLabel(template.amountRule)} · 最近使用 ${template.lastUsedAt ? new Date(template.lastUsedAt).toLocaleDateString('zh-CN') : '未使用'}</div></div><button onclick="window.__importer.showSaveTemplate('${template.id}')" class="text-xs text-slate-700 hover:underline">编辑</button><button onclick="window.__importer.duplicateTemplate('${template.id}')" class="text-xs text-slate-700 hover:underline">复制</button><button onclick="window.__importer.deleteTemplate('${template.id}')" class="text-xs text-red-600 hover:underline">删除</button></div>`).join('')}</div>` : '<div class="rounded border border-dashed border-slate-200 px-3 py-3 text-xs text-slate-400">暂无模板</div>'}</section>`).join('')}</div>`, `<button onclick="window.__importer.showSaveTemplate()" class="px-3 py-1.5 text-sm brand-bg text-white">新建模板</button>`);
}

function applyTemplate(id) {
  const template = getMappingTemplate(id);
  if (!template) {
    toast('模板不存在或已删除', 'error');
    return;
  }
  if (!state.headers.length) {
    toast('请先选择 Excel 文件，再应用模板', 'error');
    return;
  }
  applyMappingResult(applyMappingTemplate(template, state.headers, state.rawRows));
  state.activeTemplateId = id;
  markMappingTemplateUsed(id);
  refreshTemplates();
  state.templateRecommendation = null;
  state.previewPage = 1;
  closeModal();
  toast(`已应用模板“${template.name}”，请确认待确认字段`, 'success');
  paint();
}

function updateActiveTemplate() {
  const template = getMappingTemplate(state.activeTemplateId);
  if (!template) {
    state.activeTemplateId = '';
    toast('当前模板已不存在，请另存为新模板', 'error');
    paint();
    return;
  }
  try {
    saveMappingTemplate({ ...template, ...buildCurrentTemplate(), id: template.id, name: template.name, scope: template.scope, projectId: template.projectId });
    refreshTemplates();
    refreshTemplateRecommendation();
    toast(`已更新模板“${template.name}”`, 'success');
    paint();
  } catch (err) {
    toast(err.message, 'error');
  }
}

function deleteTemplate(id) {
  const template = getMappingTemplate(id);
  if (!template || !confirm(`删除模板“${template.name}”？已保存的数据不会受影响。`)) return;
  deleteMappingTemplate(id);
  if (state.activeTemplateId === id) state.activeTemplateId = '';
  refreshTemplates();
  refreshTemplateRecommendation();
  showTemplateManager();
  toast('模板已删除', 'success');
}

function duplicateTemplate(id) {
  const copy = duplicateMappingTemplate(id);
  showSaveTemplateWithTemplate(copy);
}

function showSaveTemplateWithTemplate(template) {
  openModal('复制字段映射模板', `<div class="space-y-4 text-sm"><label class="block"><span class="block mb-1 text-slate-600">模板名称</span><input id="mappingTemplateName" value="${esc(template.name)}" class="h-9 w-full rounded border border-slate-300 px-3" /></label><label class="block"><span class="block mb-1 text-slate-600">金额规则</span><select id="mappingTemplateAmountRule" class="h-9 w-full rounded border border-slate-300 px-3"><option value="calculated" ${template.amountRule === 'calculated' ? 'selected' : ''}>数量 × 综合单价</option><option value="sourceAmount" ${template.amountRule === 'sourceAmount' ? 'selected' : ''}>优先使用 Excel 合价</option><option value="deriveUnitPrice" ${template.amountRule === 'deriveUnitPrice' ? 'selected' : ''}>合价 ÷ 数量补单价</option></select></label><input type="hidden" id="mappingTemplateCopy" value="${esc(JSON.stringify(template))}" /></div>`, `<button onclick="window.__modalClose()" class="px-3 py-1.5 text-sm border border-slate-300 bg-white">取消</button><button onclick="window.__importer.saveTemplateFormFromCopy()" class="px-3 py-1.5 text-sm brand-bg text-white">保存副本</button>`);
  window.__importer.saveTemplateFormFromCopy = () => {
    try {
      const payload = JSON.parse(document.getElementById('mappingTemplateCopy')?.value || '{}');
      const scope = payload.scope === 'project' ? 'project' : 'global';
      saveMappingTemplate({ ...payload, id: undefined, name: document.getElementById('mappingTemplateName')?.value?.trim(), scope, projectId: scope === 'project' ? state.projectId : '', amountRule: document.getElementById('mappingTemplateAmountRule')?.value });
      refreshTemplates();
      closeModal();
      toast('模板副本已保存', 'success');
    } catch (err) { toast(err.message, 'error'); }
  };
}

function buildCurrentTemplate() {
  const mapping = {};
  Object.entries(state.mappingSources).forEach(([key, source]) => {
    if (source.type === 'column' && state.mapping[key]) mapping[key] = state.mapping[key];
  });
  return createMappingTemplate({
    scope: 'global',
    mapping,
    fixedValues: state.fixedValues,
    amountRule: state.amountRule,
    headerFingerprint: createHeaderFingerprint(state.headers),
  });
}

function amountRuleLabel(rule) {
  return rule === 'sourceAmount' ? '优先使用 Excel 合价' : rule === 'deriveUnitPrice' ? '合价 ÷ 数量补单价' : '数量 × 综合单价';
}

function repairUnitFromPrevious() {
  const src = state.mapping.unit;
  if (!src) return;
  let previous = '';
  state.rawRows = state.rawRows.map(row => {
    const current = valueOf(row, src);
    if (current) {
      previous = current;
      return row;
    }
    if (!previous) return row;
    return { ...row, [src]: previous };
  });
  toast('已用上一行单位补齐可识别空值', 'success');
  paint();
}

function mapUnknownCategory() {
  const src = state.mapping.costCategory;
  if (!src) {
    state.headers = [...state.headers, '成本分类'];
    state.mapping.costCategory = '成本分类';
  }
  const target = state.mapping.costCategory;
  state.rawRows = state.rawRows.map(row => ({ ...row, [target]: row[target] || '其他分类' }));
  toast('未识别分类已暂映射为其他分类', 'success');
  paint();
}

function mergeDuplicateRows() {
  const rows = getMappedRows();
  const seen = new Set();
  state.rawRows = rows
    .filter(row => {
      const key = `${row.name}|${(row.feature || '').slice(0, 30)}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .map(row => row.source);
  toast('已移除重复清单项，保留首条记录', 'success');
  paint();
}

function currentProject() {
  return state.projects.find(p => p.id === state.projectId) || null;
}

function valueOf(row, key) {
  if (!key) return '';
  const value = row[key];
  return value === undefined || value === null ? '' : String(value).trim();
}

function mappedValue(row, key) {
  const source = state.mappingSources[key];
  if (source?.type === 'fixed') return String(state.fixedValues[key] ?? source.value ?? '').trim();
  if (source?.type === 'none') return '';
  return valueOf(row, state.mapping[key] || source?.value);
}

function hasMappedValue(key) {
  const source = state.mappingSources[key];
  if (source?.type === 'fixed') return Boolean(state.fixedValues[key] || source.value);
  return Boolean(state.mapping[key] || source?.value);
}

function canUseFixedValue(key) {
  return key === 'process' || key === 'costCategory';
}

function readDraft() {
  try {
    const draft = JSON.parse(localStorage.getItem('importer_draft') || 'null');
    return draft && typeof draft === 'object' ? draft : null;
  } catch {
    return null;
  }
}

function firstNonEmpty(rows, key) {
  const hit = rows.find(row => valueOf(row, key));
  return hit ? valueOf(hit, key) : '';
}

function splitNameFeature(rawName, rawFeature) {
  const text = String(rawName || '').trim();
  if (!text) return { name: '', feature: String(rawFeature || '').trim() };
  const lines = text.split(/\r?\n/).map(x => x.trim()).filter(Boolean);
  if (lines.length > 1 && !rawFeature) {
    return { name: lines[0], feature: lines.slice(1).join('\n') };
  }
  return { name: text, feature: String(rawFeature || '').trim() };
}

function parseNumber(value) {
  if (value === undefined || value === null || value === '') return 0;
  const cleaned = String(value).replace(/[,，¥￥\s]/g, '');
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : 0;
}

function formatNumber(value) {
  if (!(value > 0)) return '-';
  return Number(value).toLocaleString('zh-CN', { maximumFractionDigits: 3 });
}
