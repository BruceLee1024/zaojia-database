// 复盘笔记与个人经验库
import { projectRepo, boqRepo, versionRepo, experienceSessionRepo } from '../data/repository.js?v=6.15';
import { lineMissingPrice } from '../utils/quotaPricing.js?v=6.15';
import { experienceService } from '../services/experienceService.js?v=6.15';
import { indicatorService } from '../services/indicatorService.js?v=6.15';
import { esc, fmt, fmtMoney, openModal, closeModal, toast, scopedDom } from '../utils/dom.js?v=6.15';
import { caseMoney, sampleEvidenceList, samplePricingLabel } from './indicatorEvidence.js?v=6.15';

const noteFilters = { keyword: '', status: '', projectType: '', processType: '', costCategory: '', expired: '' };
const experienceState = {
  ...noteFilters,
  selectedId: '',
  selectedProjectId: '',
  selectedSessionId: '',
  activeQuestionIndex: 0,
  projectKeyword: '',
  projectStatus: '',
  pageMode: 'queue',
  answerSessionId: '',
  answerDrafts: {},
  selectedEvidenceIds: [],
  caseKeyword: '',
  caseFilter: '',
  caseSort: 'similarity',
  showNoteFilters: false,
};
let lastRouteParams;
let experienceRenderId = 0;

export async function render(workspace = document.getElementById('workspace')) {
  const appState = window.__app?.state;
  if (!canRender(workspace)) return;
  const requestId = ++experienceRenderId;
  const params = appState?.routeParams;
  if (params && params !== lastRouteParams) {
    lastRouteParams = params;
    if (params.projectId) experienceState.selectedProjectId = params.projectId;
    if (params.sessionId) {
      experienceState.selectedSessionId = params.sessionId;
      experienceState.pageMode = 'review';
    } else if (params.selectedId || params.keyword != null) {
      selectLibraryNote(params.selectedId);
      if (!params.selectedId) experienceState.keyword = params.keyword;
    }
  }
  if (experienceState.pageMode === 'library') {
    const [kb, projects] = await Promise.all([experienceService.listKnowledgeBase(currentFilters()), projectRepo.all()]);
    if (!canRender(workspace, requestId)) return;
    const selected = kb.items.find(card => card.id === experienceState.selectedId) || kb.items[0] || null;
    experienceState.selectedId = selected?.id || '';
    renderPage(workspace, libraryPanel(kb, selected, projects));
    bindPageTabs(workspace);
    bindLibrary(workspace, selected);
    return;
  }

  const [projects, boq, versions, dashboard] = await Promise.all([
    projectRepo.all(), boqRepo.all(), versionRepo.all(), experienceService.dashboard(),
  ]);
  if (!canRender(workspace, requestId)) return;
  const sessions = dashboard.sessions || [];
  const cards = dashboard.cards || [];
  const projectRows = buildReviewProjectRows(projects, boq, versions, sessions, cards);
  const requestedSession = sessions.find(session => session.id === experienceState.selectedSessionId);
  if (experienceState.pageMode === 'review' && requestedSession?.confirmedCardId && requestedSession.status === 'confirmed') {
    selectLibraryNote(requestedSession.confirmedCardId);
    return render(workspace);
  }
  const currentId = (experienceState.pageMode === 'review' && requestedSession?.projectId) || experienceState.selectedProjectId || appState?.currentProjectId;
  const currentRow = projectRows.find(row => row.project.id === currentId) || projectRows[0];
  const currentProject = currentRow?.project;
  const currentSession = currentRow?.sessions.find(session => session.id === experienceState.selectedSessionId && session.status !== 'confirmed')
    || currentRow?.sessions.filter(session => session.status !== 'confirmed').sort(byUpdatedDesc)[0]
    || null;
  experienceState.selectedProjectId = currentProject?.id || '';
  experienceState.selectedSessionId = currentSession?.id || '';
  if (currentSession && experienceState.answerSessionId !== currentSession.id) loadSessionAnswers(currentSession);
  if (!currentSession && experienceState.pageMode === 'review') experienceState.pageMode = 'queue';
  const benchmark = currentProject ? await indicatorService.benchmarkProject(currentProject.id) : null;
  if (!canRender(workspace, requestId)) return;
  const context = renderCostReference(currentProject, benchmark) + renderRelatedCases(currentProject, projectRows);
  const reviewing = experienceState.pageMode === 'review' && currentSession;
  const body = reviewing
    ? `<div class="grid items-start gap-3 xl:grid-cols-[minmax(0,1fr)_300px]">
        <section class="card min-w-0 overflow-hidden p-0">${renderReviewWorkspace(currentSession, currentProject, currentRow)}</section>
        <aside class="card min-w-0 overflow-hidden p-0">${renderProjectSummary(currentProject, currentSession, currentRow)}${context}</aside>
      </div>`
    : `<div class="grid items-start gap-3 xl:grid-cols-[300px_minmax(0,1fr)]">
        ${reviewProjectList(projectRows, currentProject?.id)}
        <section class="card min-w-0 overflow-hidden p-0">${projectReviewPanel(currentRow, currentSession, cards, context)}</section>
      </div>`;
  renderPage(workspace, body);
  bindPageTabs(workspace, currentSession);
  bindReviewWorkspace(sessions, cards, projectRows, currentProject, benchmark, scopedDom(workspace));
}

function canRender(workspace, requestId = experienceRenderId) {
  return requestId === experienceRenderId && !workspace?.isInvalidated && window.__app?.state?.currentView === 'experience';
}

function renderPage(workspace, body) {
  const inLibrary = experienceState.pageMode === 'library';
  const tab = (mode, label, active) => `<button type="button" data-exp-mode="${mode}" aria-pressed="${active}" class="min-h-9 rounded-md px-3 text-sm font-medium ${active ? 'bg-white text-teal-800 shadow-sm' : 'text-slate-600 hover:text-slate-900'}">${label}</button>`;
  workspace.innerHTML = `
    <div class="page-frame min-h-full flex flex-col gap-3">
      <header class="card flex flex-wrap items-center justify-between gap-3 px-4 py-3">
        <h1 class="sr-only text-base font-semibold text-slate-900 sm:not-sr-only">复盘笔记</h1>
        <div role="group" aria-label="复盘笔记视图" class="flex gap-1 rounded-lg bg-slate-100 p-1">
          ${tab('queue', '项目复盘', !inLibrary)}
          ${tab('library', '经验库', inLibrary)}
        </div>
      </header>
      ${body}
    </div>`;
}

function bindPageTabs(workspace, session) {
  workspace.querySelectorAll('[data-exp-mode]').forEach(button => button.onclick = async () => {
    const mode = button.dataset.expMode;
    if (mode === experienceState.pageMode) return;
    try {
      if (experienceState.pageMode === 'review') await persistCurrentAnswer(session, false);
      if (!canRender(workspace)) return;
      experienceState.pageMode = mode;
      await render();
    } catch (error) {
      toast(error.message || '切换视图失败', 'error');
    }
  });
}

function selectLibraryNote(id = '') {
  Object.assign(experienceState, noteFilters, { pageMode: 'library', selectedId: id });
}

function loadSessionAnswers(session) {
  experienceState.answerSessionId = session.id;
  experienceState.answerDrafts = { ...(session.answers || {}) };
  const firstUnanswered = (session.questions || []).findIndex(question => !String(session.answers?.[question.id] || '').trim());
  experienceState.activeQuestionIndex = firstUnanswered >= 0 ? firstUnanswered : Math.max(0, (session.questions || []).length - 1);
  experienceState.selectedEvidenceIds = [];
}

function byUpdatedDesc(a, b) {
  return (b.updatedAt || b.createdAt || '').localeCompare(a.updatedAt || a.createdAt || '');
}

function buildReviewProjectRows(projects, boq, versions, sessions, cards) {
  return projects.map(project => {
    const lines = boq.filter(line => line.projectId === project.id);
    const projectVersions = versions.filter(version => version.projectId === project.id);
    const projectSessions = sessions.filter(session => session.projectId === project.id);
    const pending = projectSessions.some(session => session.status !== 'confirmed');
    const confirmed = cards.some(card => card.projectId === project.id && card.reviewStatus === 'confirmed');
    const missing = lines.filter(lineMissingPrice).length;
    const latestSession = projectSessions.slice().sort(byUpdatedDesc)[0];
    return {
      project,
      lines,
      versions: projectVersions,
      sessions: projectSessions,
      missing,
      zeroQty: lines.filter(line => !(Number(line.qty) > 0)).length,
      pending,
      confirmed,
      reviewStatus: pending ? 'in_progress' : confirmed ? 'completed' : 'pending',
      latestAt: latestSession?.updatedAt || project.updatedAt || project.createdAt || '',
    };
  }).sort((a, b) => {
    const rank = row => row.pending ? 0 : row.confirmed ? 4 : row.versions.length ? 1 : row.missing ? 2 : 3;
    return rank(a) - rank(b) || b.latestAt.localeCompare(a.latestAt);
  });
}

function filterReviewProjects(rows) {
  const keyword = experienceState.projectKeyword.trim().toLowerCase();
  return rows.filter(row => {
    const blob = `${row.project.name || ''} ${row.project.type || ''} ${row.project.process || ''}`.toLowerCase();
    if (keyword && !blob.includes(keyword)) return false;
    return !experienceState.projectStatus || row.reviewStatus === experienceState.projectStatus;
  });
}

function reviewProjectList(rows, selectedProjectId) {
  const filtered = filterReviewProjects(rows);
  return `<aside class="card min-w-0 overflow-hidden p-0">
    <div class="space-y-2 border-b border-slate-200 px-3 py-3">
      <label class="sr-only" for="expProjectKeyword">搜索项目</label>
      <input id="expProjectKeyword" class="h-9 w-full rounded border border-slate-300 bg-white px-2.5 text-sm" placeholder="搜索项目名称或工艺" value="${esc(experienceState.projectKeyword)}" />
      <label class="sr-only" for="expProjectStatus">项目复盘状态</label>
      <select id="expProjectStatus" class="h-9 w-full rounded border border-slate-300 bg-white px-2 text-sm">
        <option value="">全部项目</option>
        ${[['pending', '待复盘'], ['in_progress', '进行中'], ['completed', '已完成']].map(([key, label]) => `<option value="${key}" ${experienceState.projectStatus === key ? 'selected' : ''}>${label}</option>`).join('')}
      </select>
    </div>
    <div class="divide-y divide-slate-100">
      ${filtered.length ? filtered.map(row => reviewProjectCard(row, row.project.id === selectedProjectId)).join('')
        : `<p class="px-4 py-6 text-sm text-slate-500">${rows.length ? '没有符合条件的项目。' : '暂无项目。'}</p>`}
    </div>
  </aside>`;
}

function reviewProjectCard(row, active) {
  const status = row.pending ? ['进行中', 'badge-yellow'] : row.confirmed ? ['已完成', 'badge-green'] : ['待复盘', 'badge-gray'];
  const meta = [row.project.type, row.project.process, row.versions.length ? `${row.versions.length} 个报价版本` : ''].filter(Boolean);
  return `<button type="button" data-review-project="${esc(row.project.id)}" aria-pressed="${active}" class="w-full px-3.5 py-3 text-left ${active ? 'bg-teal-50/70' : 'bg-white hover:bg-slate-50'}">
    <div class="flex items-start justify-between gap-2">
      <span class="min-w-0 break-words text-sm font-medium ${active ? 'text-teal-900' : 'text-slate-900'}">${esc(row.project.name || '未命名项目')}</span>
      <span class="badge ${status[1]} shrink-0">${status[0]}</span>
    </div>
    ${meta.length ? `<div class="mt-1 text-xs text-slate-500">${esc(meta.join(' · '))}</div>` : ''}
  </button>`;
}

function projectReviewPanel(row, session, cards, context) {
  if (!row) return `<div class="p-6">
    <h2 class="font-semibold text-slate-900">从一个项目开始复盘</h2>
    <button type="button" onclick="window.__app.go('projects',{action:'new'})" class="mt-3 rounded px-3 py-2 text-sm brand-bg text-white">新建项目</button>
  </div>`;
  const { project } = row;
  const notes = cards.filter(card => card.projectId === project.id && card.reviewStatus !== 'archived').sort(byUpdatedDesc);
  const meta = [project.type, project.process, project.scale].filter(Boolean);
  const questions = session?.questions || [];
  const answered = questions.filter(q => String(experienceState.answerDrafts[q.id] ?? session.answers?.[q.id] ?? '').trim()).length;
  return `
    <div class="flex flex-wrap items-start justify-between gap-3 border-b border-slate-200 px-4 py-4 sm:px-5">
      <div class="min-w-0">
        <h2 class="break-words text-lg font-semibold text-slate-900">${esc(project.name || '未命名项目')}</h2>
        ${meta.length ? `<div class="mt-1 text-sm text-slate-500">${esc(meta.join(' · '))}</div>` : ''}
      </div>
      ${session
        ? `<button type="button" data-inline-session="${esc(session.id)}" class="rounded px-3 py-2 text-sm brand-bg text-white">继续复盘</button>`
        : `<button type="button" data-inline-start="${esc(project.id)}" class="rounded px-3 py-2 text-sm brand-bg text-white">${notes.length ? '开始新复盘' : '开始复盘'}</button>`}
    </div>
    <div class="px-4 py-4 sm:px-5">
      <div class="grid grid-cols-2 gap-2 lg:grid-cols-4">
        ${summaryMetric('清单明细', `${fmt(row.lines.length)} 条`)}
        ${summaryMetric('报价版本', `${fmt(row.versions.length)} 个`)}
        ${summaryMetric('缺单价', `${fmt(row.missing)} 条`)}
        ${summaryMetric('已保存笔记', `${fmt(notes.length)} 条`)}
      </div>
      ${session ? `<div class="mt-3 rounded border border-teal-200 bg-teal-50/50 px-3 py-2 text-sm text-teal-900">${session.draft ? '已生成草稿，待确认保存' : `已回答 ${answered} / ${questions.length} 题`}</div>` : ''}
    </div>
    ${renderSavedNotesPanel(notes)}
    ${context}`;
}

function renderReviewWorkspace(session, project, row) {
  const questions = session.questions || [];
  const index = Math.max(0, Math.min(experienceState.activeQuestionIndex || 0, Math.max(questions.length - 1, 0)));
  experienceState.activeQuestionIndex = index;
  const question = questions[index];
  const answer = getActiveAnswer(session);
  const evidence = buildReviewEvidence(session, project, row?.lines || [], row?.versions || [], question?.id);
  if (!question) return `<div class="flex-1 p-6"><div class="rounded-lg border border-dashed border-slate-300 bg-slate-50 p-8 text-center"><div class="font-semibold text-slate-800">当前没有待回答问题</div><div class="mt-2 text-sm text-slate-500">可以退出复盘，或使用 AI 补问生成新的问题。</div><button data-review-ai-refine class="mt-4 px-3 py-2 text-sm brand-bg text-white rounded">AI 补问</button></div></div>`;
  const answered = answeredQuestions(session);
  const progress = Math.round(answered / questions.length * 100);
  return `<div class="review-workspace flex flex-col min-w-0">
    <div class="px-4 py-3 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3"><div class="min-w-0"><div class="flex items-center gap-2"><button data-review-exit class="text-slate-500 hover:text-teal-700" aria-label="退出复盘"><span class="material-symbols-outlined">arrow_back</span></button><div class="font-semibold text-slate-900 truncate">当前复盘：${esc(project.name)}</div></div><div class="mt-1 ml-8 text-xs text-slate-500">${esc(project.type || '未分类')} · ${esc(project.capacity || project.scale || '规模未填写')} · ${esc(project.process || '工艺未填写')}</div></div><div class="text-right text-xs text-slate-500">问题进度（共 ${questions.length} 题）<div class="mt-1 font-semibold text-teal-700">${index + 1} / ${questions.length}</div></div></div>
    <div class="px-4 pt-4 overflow-auto scroll-thin flex-1 space-y-4">
      <div><div class="flex items-center justify-between text-xs text-slate-500"><span id="reviewAnswered">已回答 ${answered} 题</span><span id="reviewPercent">${progress}%</span></div><div class="mt-1 h-2 rounded-full bg-slate-100 overflow-hidden" id="reviewProgress" role="progressbar" aria-label="复盘进度" aria-valuenow="${progress}" aria-valuemin="0" aria-valuemax="100"><div id="reviewProgressFill" class="h-2 rounded-full bg-teal-600" style="width:${progress}%"></div></div></div>
      <section class="rounded-xl border border-teal-200 bg-white p-4 shadow-sm"><div class="flex items-center gap-2 text-xs text-teal-700"><span class="badge badge-blue">问题 ${index + 1}</span><span>${esc(question.tag || question.level || '报价判断')}</span></div><h2 class="mt-3 text-lg font-semibold text-slate-900">${esc(question.prompt || question.title || '请补充这次报价的关键判断')}</h2><p class="mt-2 text-sm leading-6 text-slate-500">${esc(question.guidance || question.description || '结合下方依据，记录影响报价结果的原因、判断和适用边界。')}</p><label for="reviewAnswerInput" class="mt-4 block text-xs font-medium text-slate-600">你的回答</label><textarea id="reviewAnswerInput" rows="6" maxlength="1000" class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2.5 text-sm leading-6 focus:border-teal-500 focus:ring-2 focus:ring-teal-100" placeholder="写下这次报价中最值得留给未来自己的判断…">${esc(answer)}</textarea><div class="mt-1 text-right text-xs text-slate-400"><span id="reviewAnswerCount">${String(answer).length}</span> / 1000</div></section>
      <section><div class="flex items-center justify-between"><div><div class="font-semibold text-slate-800">关联依据</div><div class="mt-1 text-xs text-slate-500">点击依据可加入回答，保留可追溯来源。</div></div><span class="text-xs text-slate-400">${evidence.length} 条</span></div><div class="mt-2 grid grid-cols-1 md:grid-cols-2 gap-2">${evidence.length ? evidence.map(renderEvidenceCard).join('') : '<div class="md:col-span-2 rounded-lg border border-dashed border-slate-300 bg-slate-50 p-4 text-sm text-slate-500">暂无可直接引用的依据，可以先回答问题，之后再补充资料。</div>'}</div></section>
      <section><div class="text-xs font-medium text-slate-500">快速选择</div><div class="mt-2 flex flex-wrap gap-2">${['材料价格上涨','设计变更增加工程量','签证变更多','施工组织影响','设备选型变更','不可抗力因素','管理费用超支','其他原因'].map(chip => `<button data-review-chip="${esc(chip)}" class="rounded-full border border-slate-300 bg-white px-2.5 py-1 text-xs text-slate-600 hover:border-teal-400 hover:text-teal-700">${esc(chip)}</button>`).join('')}</div></section>
    </div>
    <div class="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-slate-200 bg-white px-4 py-3">
      <div class="flex flex-wrap gap-2">
        <button type="button" data-review-prev ${index === 0 ? 'disabled' : ''} class="rounded border border-slate-300 px-3 py-1.5 text-sm disabled:opacity-40">上一题</button>
        <button type="button" data-review-save-draft class="rounded border border-slate-300 px-3 py-1.5 text-sm text-slate-700">暂存进度</button>
      </div>
      <div class="flex flex-wrap gap-2">
        <button type="button" data-review-ai-refine class="rounded border border-slate-300 px-3 py-1.5 text-sm text-slate-700">补充追问</button>
        <button type="button" data-review-generate-draft class="rounded px-3 py-1.5 text-sm ${index === questions.length - 1 && !session.draft ? 'brand-bg text-white' : 'border border-teal-300 text-teal-700'}">${session.draft ? '根据回答更新草稿' : '生成草稿'}</button>
        ${session.draft ? '<button type="button" data-review-confirm class="rounded px-3 py-1.5 text-sm brand-bg text-white">核对草稿</button>' : ''}
        ${index < questions.length - 1 ? `<button type="button" data-review-save-next class="rounded px-3 py-1.5 text-sm ${session.draft ? 'border border-teal-300 text-teal-700' : 'brand-bg text-white'}">${String(answer).trim() ? '保存并下一题' : '下一题'}</button>` : ''}
      </div>
    </div>
  </div>`;
}

function friendlyEvidenceText(text) {
  return String(text || '').replaceAll('进入正式样本池', '可作为后续参考案例').replaceAll('正式样本池', '后续参考案例').replaceAll('候选样本', '待检查记录').replaceAll('数据引擎', '系统检查').replaceAll('质量报告', '资料质量检查');
}

function buildReviewEvidence(session, project, lines, versions, questionId = 'question') {
  const list = [];
  const prefix = `${session.id}-${questionId}`;
  versions.slice(0, 3).forEach(v => list.push({ id: `${prefix}-version-${v.id}`, title: v.name || v.versionName || '报价版本', source: '报价版本', value: fmt(v.totalCost || v.amount || project?.totalCost || 0), date: v.createdAt || v.updatedAt }));
  const missing = lines.filter(lineMissingPrice);
  if (missing.length) list.push({ id: `${prefix}-risk-missing-price`, title: `${missing.length} 条清单缺少单价`, source: '工程量风险', value: '待补充', risk: true });
  const zero = lines.filter(line => !(Number(line.qty) > 0));
  if (zero.length) list.push({ id: `${prefix}-risk-zero-qty`, title: `${zero.length} 条工程量需要检查`, source: '工程量风险', value: '需检查', risk: true });
  (session.context?.evidence?.recommendations || []).slice(0, 3).forEach((item, i) => list.push({ id: `${prefix}-recommendation-${i}`, title: friendlyEvidenceText(item?.title || item?.message || item), source: '系统检查建议', value: '可引用' }));
  return list.slice(0, 6);
}

function renderEvidenceCard(evidence) {
  const selected = experienceState.selectedEvidenceIds.includes(evidence.id);
  return `<button type="button" data-review-evidence="${esc(evidence.id)}" data-evidence-title="${esc(evidence.title)}" aria-pressed="${selected ? 'true' : 'false'}" class="text-left rounded-lg border ${selected ? 'border-teal-500 bg-teal-50/70' : 'border-slate-200 bg-white'} p-3 hover:border-teal-400"><div class="flex items-start justify-between gap-2"><span class="material-symbols-outlined text-[18px] ${evidence.risk ? 'text-amber-600' : 'text-teal-700'}">${evidence.risk ? 'warning' : 'description'}</span><span class="text-[11px] ${selected ? 'text-teal-700' : 'text-slate-400'}">${selected ? '已引用' : '引用'}</span></div><div class="mt-2 text-sm font-medium text-slate-800 line-clamp-2">${esc(evidence.title)}</div><div class="mt-1 text-xs text-slate-500">${esc(evidence.source)} · ${esc(evidence.date || '当前资料')}</div><div class="mt-1 text-xs ${evidence.risk ? 'text-amber-700' : 'text-slate-600'}">${esc(evidence.value || '')}</div></button>`;
}

function renderSavedNotesPanel(notes) {
  return `<section class="border-b border-slate-200">
    <div class="flex flex-wrap items-center justify-between gap-2 px-4 pt-3 pb-2 sm:px-5">
      <h3 class="text-sm font-semibold text-slate-900">项目笔记</h3>
      <button type="button" data-show-all-notes class="text-sm text-teal-700 hover:underline">打开经验库</button>
    </div>
    ${notes.length ? `<div class="divide-y divide-slate-100 px-4 pb-2 sm:px-5">
      ${notes.slice(0, 3).map(card => `<button type="button" data-note-view="${esc(card.id)}" class="flex w-full items-start justify-between gap-3 rounded px-2 py-2.5 text-left hover:bg-slate-50">
        <span class="min-w-0">
          <span class="block break-words text-sm font-medium text-slate-900">${esc(card.title || '未命名笔记')}</span>
          ${card.lesson ? `<span class="mt-1 block line-clamp-2 text-sm text-slate-600">${esc(card.lesson)}</span>` : ''}
        </span>
        <span class="badge ${statusBadgeClass(card.reviewStatus)} shrink-0">${statusLabel(card.reviewStatus)}</span>
      </button>`).join('')}
    </div>` : '<p class="px-4 pb-4 text-sm text-slate-500 sm:px-5">该项目暂无已保存的复盘笔记。</p>'}
  </section>`;
}

function renderProjectSummary(project, session, row) {
  if (!project) return '';
  const total = Number(project.totalCost || session?.context?.project?.totalCost || 0);
  const missing = row?.missing || session?.context?.missingPriceCount || 0;
  const zeroQty = row?.zeroQty || session?.context?.zeroQtyCount || 0;
  const progress = session ? Math.round(Object.keys(session.answers || {}).length / Math.max(1, (session.questions || []).length) * 100) : 0;
  return `<details class="border-b border-slate-200"><summary class="cursor-pointer list-none px-4 py-3 font-semibold text-slate-800">项目摘要 <span class="float-right text-xs font-normal text-slate-400">展开</span></summary><div class="px-3 pb-3 grid grid-cols-2 gap-2">${summaryMetric('总造价', fmt(total))}${summaryMetric('缺单价', fmt(missing))}${summaryMetric('0 工程量', fmt(zeroQty))}${summaryMetric('复盘进度', `${progress}%`)}</div></details>`;
}

function renderCostReference(project, benchmark) {
  if (!project) return '';
  const total = benchmark?.metrics?.find(metric => metric.key === 'totalCost');
  const area = benchmark?.metrics?.find(metric => metric.key === 'areaCost');
  const water = benchmark?.metrics?.find(metric => metric.key === 'waterCost');
  const status = total?.status?.label || '样本不足';
  const statusTone = status === '合理区间' ? 'text-emerald-700' : status === '偏高' ? 'text-rose-700' : status === '偏低' ? 'text-blue-700' : 'text-amber-700';
  const metricText = metric => metric?.status.label === '待核对' ? '待核对' : metric?.value != null ? `${fmt(metric.value)} ${esc(metric.unit)}` : '暂无资料';
  return `<details class="border-b border-slate-200"><summary class="cursor-pointer list-none px-4 py-3 font-semibold text-slate-800">造价参考 <span class="float-right text-xs font-normal ${statusTone}">${esc(status)}</span></summary><div class="px-3 pb-3 space-y-3"><div class="grid grid-cols-2 gap-2">${summaryMetric('同口径案例', `${benchmark?.sampleCount || 0} 个`)}${summaryMetric('可信度', benchmark?.confidence || '暂无资料')}${summaryMetric('单方造价', metricText(area))}${summaryMetric('单水造价', metricText(water))}</div><div class="rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs leading-5 text-slate-600">${esc(benchmark?.conclusion || '当前没有可用造价参考。')}</div><button type="button" data-benchmark-detail class="w-full rounded border border-teal-300 bg-white px-3 py-2 text-xs text-teal-700 hover:bg-teal-50">查看参考依据</button></div></details>`;
}

function summaryMetric(label, value) {
  return `<div class="rounded border border-slate-200 bg-slate-50 px-2.5 py-2"><div class="text-[11px] text-slate-500">${label}</div><div class="mt-1 font-semibold tabular-nums text-slate-800 truncate">${value}</div></div>`;
}

function renderRelatedCases(project, rows) {
  const candidates = rows.filter(row => row.project.id !== project?.id && row.project.status === 'archived');
  const scored = candidates.map(row => {
    let score = 0;
    const reasons = [];
    if (row.project.type && row.project.type === project?.type) { score += 5; reasons.push('同项目类型'); }
    if (row.project.process && row.project.process === project?.process) { score += 4; reasons.push('同工艺'); }
    if (row.project.scale && row.project.scale === project?.scale) { score += 2; reasons.push('同规模'); }
    if (row.project.structure && row.project.structure === project?.structure) { score += 1; reasons.push('同结构'); }
    if (row.versions.length) score += 1;
    if (!row.missing) score += 2;
    const area = Number(project?.area || 0);
    const rowArea = Number(row.project.area || 0);
    const distance = area && rowArea ? Math.abs(area - rowArea) / Math.max(area, rowArea) : 1;
    if (distance < 0.3) score += 2;
    const unitCost = row.project.area ? Number(row.project.totalCost || 0) / Number(row.project.area) : 0;
    return { ...row, similarity: score, reason: reasons.slice(0, 2).join('、') || '可作为补充参考', unitCost };
  });
  const filtered = scored.filter(row => {
    const keyword = experienceState.caseKeyword.trim().toLowerCase();
    const blob = `${row.project.name || ''} ${row.project.type || ''} ${row.project.process || ''} ${row.project.structure || ''}`.toLowerCase();
    if (keyword && !blob.includes(keyword)) return false;
    if (experienceState.caseFilter === 'type' && row.project.type !== project?.type) return false;
    if (experienceState.caseFilter === 'process' && row.project.process !== project?.process) return false;
    if (experienceState.caseFilter === 'version' && !row.versions.length) return false;
    if (experienceState.caseFilter === 'complete' && row.missing) return false;
    return true;
  }).sort((a, b) => experienceState.caseSort === 'recent' ? b.latestAt.localeCompare(a.latestAt) : experienceState.caseSort === 'unit' ? Math.abs(a.unitCost - Number(project?.totalCost || 0) / Math.max(1, Number(project?.area || 0))) - Math.abs(b.unitCost - Number(project?.totalCost || 0) / Math.max(1, Number(project?.area || 0))) : experienceState.caseSort === 'total' ? Number(b.project.totalCost || 0) - Number(a.project.totalCost || 0) : b.similarity - a.similarity).slice(0, 3);
  return `<details class="border-b border-slate-200"><summary class="cursor-pointer list-none px-4 py-3 font-semibold text-slate-800">相关案例 <span class="float-right text-xs font-normal text-slate-400">${filtered.length} 条</span></summary><div class="px-3 pb-3 space-y-2"><input id="reviewCaseKeyword" class="h-8 w-full rounded border border-slate-300 px-2 text-xs" placeholder="搜索项目、类型、工艺或结构" value="${esc(experienceState.caseKeyword)}" /><div class="grid grid-cols-2 gap-2"><select id="reviewCaseFilter" class="h-8 rounded border border-slate-300 px-2 text-xs"><option value="">全部案例</option><option value="type" ${experienceState.caseFilter === 'type' ? 'selected' : ''}>同项目类型</option><option value="process" ${experienceState.caseFilter === 'process' ? 'selected' : ''}>同工艺</option><option value="version" ${experienceState.caseFilter === 'version' ? 'selected' : ''}>有报价版本</option><option value="complete" ${experienceState.caseFilter === 'complete' ? 'selected' : ''}>价格完整</option></select><select id="reviewCaseSort" class="h-8 rounded border border-slate-300 px-2 text-xs"><option value="similarity" ${experienceState.caseSort === 'similarity' ? 'selected' : ''}>相似度最高</option><option value="recent" ${experienceState.caseSort === 'recent' ? 'selected' : ''}>最近收录</option><option value="unit" ${experienceState.caseSort === 'unit' ? 'selected' : ''}>单位造价接近</option><option value="total" ${experienceState.caseSort === 'total' ? 'selected' : ''}>总造价从高到低</option></select></div>${filtered.length ? filtered.map(caseRow => `<div class="rounded-lg border border-slate-200 bg-white p-3"><div class="flex items-start justify-between gap-2"><div class="min-w-0"><div class="font-medium text-slate-800 truncate">${esc(caseRow.project.name)}</div><div class="mt-1 text-[11px] text-slate-500">${esc(caseRow.project.type || '未分类')} · ${esc(caseRow.project.process || caseRow.project.structure || '资料未填写')}</div></div><span class="badge badge-blue">${esc(caseRow.reason)}</span></div><div class="mt-2 grid grid-cols-2 gap-2 text-[11px] text-slate-500"><span>总造价 <b class="text-slate-800">${fmt(caseRow.project.totalCost || 0)}</b></span><span>单位造价 <b class="text-slate-800">${caseRow.unitCost ? fmt(caseRow.unitCost) : '暂无资料'}</b></span><span>报价版本 <b class="text-slate-800">${caseRow.versions.length} 个</b></span><span>收录时间 <b class="text-slate-800">${esc((caseRow.latestAt || '').slice(0, 10) || '-')}</b></span></div><button type="button" data-case-detail="${esc(caseRow.project.id)}" class="mt-2 text-xs text-teal-700 hover:underline">查看案例</button></div>`).join('') : '<div class="rounded border border-dashed border-slate-300 bg-slate-50 p-4 text-center text-xs text-slate-500">当前没有匹配的可用案例。</div>'}<button type="button" data-show-more-cases class="w-full rounded border border-slate-300 bg-white px-3 py-2 text-xs text-slate-600">查看更多案例</button></div></details>`;
}

function caseDetailPanel(row, cards, canCite) {
  const project = row.project;
  const unitCost = project.area ? Number(project.totalCost || 0) / Number(project.area) : 0;
  const note = cards.find(card => card.projectId === project.id && card.reviewStatus === 'confirmed');
  return `<div class="space-y-4 text-sm"><div class="grid grid-cols-2 gap-2">${summaryMetric('项目类型', project.type || '未分类')}${summaryMetric('工艺类型', project.process || '暂无资料')}${summaryMetric('总造价', fmt(project.totalCost || 0))}${summaryMetric('单位造价', unitCost ? fmt(unitCost) : '暂无资料')}${summaryMetric('清单条数', fmt(row.lines.length))}${summaryMetric('缺单价', fmt(row.missing))}${summaryMetric('报价版本', `${row.versions.length} 个`)}${summaryMetric('收录时间', (row.latestAt || '').slice(0, 10) || '暂无资料')}</div>${note ? `<div class="rounded border border-slate-200 bg-slate-50 p-3"><div class="font-medium text-slate-800">可复用复盘笔记</div><div class="mt-1 text-xs leading-5 text-slate-600">${esc(note.lesson || note.title || '暂无结论')}</div></div>` : '<div class="rounded border border-dashed border-slate-300 bg-slate-50 p-3 text-xs text-slate-500">该案例暂无已确认的复盘笔记。</div>'}<div class="flex flex-wrap gap-2"><button type="button" data-case-open-boq="${esc(project.id)}" class="rounded border border-slate-300 bg-white px-3 py-1.5 text-xs text-slate-700">打开项目清单</button>${canCite ? `<button type="button" data-case-add-evidence data-case-title="${esc(project.name)}" class="rounded border border-teal-300 bg-teal-50 px-3 py-1.5 text-xs text-teal-700">加入当前回答依据</button>` : ''}</div></div>`;
}

function benchmarkDetailPanel(benchmark) {
  if (!benchmark) return '<div class="p-4 text-sm text-slate-500">当前没有可用的造价参考数据。</div>';
  const total = benchmark.metrics?.find(metric => metric.key === 'totalCost');
  const currency = benchmark.basis.currency;
  return `<div class="space-y-4 text-sm">
    <div class="text-xs text-slate-500">${esc(samplePricingLabel(benchmark.dims, benchmark.basis.pricingDate))}</div>
    <div class="grid grid-cols-2 gap-2">${summaryMetric('同口径案例', `${benchmark.sampleCount} 个`)}${summaryMetric('当前总造价', caseMoney(total?.value, currency))}</div>
    <p class="text-slate-600">${esc(benchmark.conclusion)}</p>
    ${benchmark.metrics.map(metric => `<section><h3 class="font-medium">${esc(metric.label)}</h3>${sampleEvidenceList(metric.indicator?.samples, sample => `${fmt(sample.value)} ${metric.unit}`)}</section>`).join('')}
    ${benchmark.deviations.length ? `<section><h3 class="font-medium">成本构成偏差</h3><ul class="mt-2 space-y-2">${benchmark.deviations.slice(0, 5).map(item => `<li class="flex justify-between gap-3 rounded border border-slate-200 bg-white px-3 py-2 text-xs"><span>${esc(item.category)}</span><span class="tabular-nums ${item.delta >= 0 ? 'text-rose-700' : 'text-teal-700'}">${item.delta >= 0 ? '+' : ''}${fmtMoney(item.delta, currency)} ${currency}</span></li>`).join('')}</ul></section>` : ''}
  </div>`;
}

function bindReviewWorkspace(sessions, cards, projectRows, currentProject, benchmark, document) {
  bindInput('expProjectKeyword', (value, input) => { experienceState.projectKeyword = value; renderDebounced(input); }, document);
  bindSelect('expProjectStatus', value => { experienceState.projectStatus = value; render(); }, document);
  document.querySelectorAll('[data-review-project]').forEach(button => button.onclick = () => {
    experienceState.selectedProjectId = button.dataset.reviewProject;
    experienceState.selectedSessionId = '';
    experienceState.answerSessionId = '';
    experienceState.answerDrafts = {};
    experienceState.selectedEvidenceIds = [];
    window.__app.state.currentProjectId = button.dataset.reviewProject;
    render();
  });
  document.querySelectorAll('[data-inline-start]').forEach(button => bindAction(button, () => openReview({ projectId: button.dataset.inlineStart, sourceType: 'manual_review' }), '复盘初始化失败'));
  document.querySelectorAll('[data-inline-session]').forEach(button => bindAction(button, () => openSession(button.dataset.inlineSession), '打开复盘失败'));
  document.querySelectorAll('[data-note-view], [data-show-all-notes]').forEach(button => button.onclick = async () => {
    selectLibraryNote(button.dataset.noteView);
    await render();
    if (button.dataset.noteView) focusNoteDetail();
  });
  const caseRefresh = () => { experienceState.caseKeyword = document.getElementById('reviewCaseKeyword')?.value || ''; experienceState.caseFilter = document.getElementById('reviewCaseFilter')?.value || ''; experienceState.caseSort = document.getElementById('reviewCaseSort')?.value || 'similarity'; render(); };
  document.getElementById('reviewCaseKeyword')?.addEventListener('input', () => { clearTimeout(window.__reviewCaseTimer); window.__reviewCaseTimer = setTimeout(caseRefresh, 180); });
  document.getElementById('reviewCaseFilter')?.addEventListener('change', caseRefresh);
  document.getElementById('reviewCaseSort')?.addEventListener('change', caseRefresh);
  const active = sessions.find(s => s.id === experienceState.selectedSessionId);
  const question = active?.questions?.[experienceState.activeQuestionIndex];
  const openCases = (title, rows) => {
    const canCite = Boolean(question && isReviewOpen(active.id));
    openModal(title, rows.map(row => caseDetailPanel(row, cards, canCite)).join('<div class="my-3 border-t border-slate-200"></div>') || '<p class="p-4 text-sm text-slate-500">暂无可用案例。</p>');
    const modal = globalThis.document.getElementById('modal');
    modal.querySelectorAll('[data-case-open-boq]').forEach(button => bindAction(button, async () => {
      if (canCite) await persistCurrentAnswer(active, false);
      closeModal();
      await window.__app.go('boq', { projectId: button.dataset.caseOpenBoq });
    }, '打开项目清单失败'));
    modal.querySelectorAll('[data-case-add-evidence]').forEach(button => button.onclick = async () => {
      if (!canCite || !isReviewOpen(active.id)) return;
      const answer = getActiveAnswer(active);
      const evidence = `案例依据 ${button.dataset.caseTitle}`;
      const value = answer.includes(evidence) ? answer : [answer, evidence].filter(Boolean).join('\n');
      if (value.length > 1000) {
        toast('回答已接近 1000 字，请缩短后再添加依据', 'error');
        return;
      }
      experienceState.answerDrafts[question.id] = value;
      closeModal();
      await render();
      toast('案例依据已加入当前回答', 'success');
    });
  };
  document.querySelectorAll('[data-case-detail]').forEach(button => button.onclick = () => {
    const row = projectRows.find(item => item.project.id === button.dataset.caseDetail);
    if (row) openCases('相关案例详情', [row]);
  });
  document.querySelector('[data-show-more-cases]')?.addEventListener('click', () => {
    openCases('相关案例', projectRows.filter(row => row.project.status === 'archived' && row.project.id !== currentProject?.id).slice(0, 20));
  });
  document.querySelector('[data-benchmark-detail]')?.addEventListener('click', () => openModal('造价参考依据', benchmarkDetailPanel(benchmark)));
  bindAction(document.querySelector('[data-review-exit]'), async () => {
    await persistCurrentAnswer(active, false);
    experienceState.pageMode = 'queue';
    await render();
  }, '暂存复盘失败');
  document.getElementById('reviewAnswerInput')?.addEventListener('input', event => {
    if (!question) return;
    experienceState.answerDrafts[question.id] = event.target.value;
    document.getElementById('reviewAnswerCount').textContent = String(event.target.value.length);
    const answered = answeredQuestions(active);
    const progress = Math.round(answered / active.questions.length * 100);
    document.getElementById('reviewAnswered').textContent = `已回答 ${answered} 题`;
    document.getElementById('reviewPercent').textContent = `${progress}%`;
    document.getElementById('reviewProgress').setAttribute('aria-valuenow', String(progress));
    document.getElementById('reviewProgressFill').style.width = `${progress}%`;
    const next = document.querySelector('[data-review-save-next]');
    if (next) next.textContent = event.target.value.trim() ? '保存并下一题' : '下一题';
  });
  bindAction(document.querySelector('[data-review-prev]'), () => navigateQuestion(active, -1), '暂存复盘失败');
  bindAction(document.querySelector('[data-review-save-next]'), () => navigateQuestion(active, 1), '暂存复盘失败');
  bindAction(document.querySelector('[data-review-save-draft]'), () => persistCurrentAnswer(active), '暂存复盘失败');
  bindAction(document.querySelector('[data-review-ai-refine]'), async () => {
    if (!active) return;
    const refined = await experienceService.refineQuestions(active.id, experienceState.answerDrafts);
    if (!isReviewOpen(active.id)) return;
    await render();
    toast(refined.followUpSource === 'ai' ? '已补充 AI 追问' : '已补充本地追问', 'success');
  }, '补问失败');
  bindAction(document.querySelector('[data-review-generate-draft]'), async () => {
    if (!active) return;
    const draft = await experienceService.draftCard(active.id, experienceState.answerDrafts);
    if (!isReviewOpen(active.id)) return;
    await render();
    if (isReviewOpen(active.id) && globalThis.document.getElementById('modal')?.classList.contains('hidden')) {
      openDraftPreview(active.id, draft);
      if (Object.keys(active.draftEdits || {}).length) toast('草稿已更新，保留手动修改', 'success');
    }
  }, '草稿生成失败');
  document.querySelector('[data-review-confirm]')?.addEventListener('click', () => {
    if (active?.draft) openDraftPreview(active.id, active.draft);
  });
  document.querySelectorAll('[data-review-chip]').forEach(button => button.addEventListener('click', () => { if (!question) return; const text = button.dataset.reviewChip; const current = getActiveAnswer(active); const has = current.includes(text); experienceState.answerDrafts[question.id] = has ? current.replace(`；${text}`, '').replace(text, '').trim() : `${current}${current ? '；' : ''}${text}`; button.setAttribute('aria-pressed', String(!has)); const input = document.getElementById('reviewAnswerInput'); if (input) { input.value = experienceState.answerDrafts[question.id]; input.dispatchEvent(new Event('input')); } }));
  document.querySelectorAll('[data-review-evidence]').forEach(button => button.addEventListener('click', () => {
    const id = button.dataset.reviewEvidence;
    const title = button.dataset.evidenceTitle || '';
    const idx = experienceState.selectedEvidenceIds.indexOf(id);
    const input = document.getElementById('reviewAnswerInput');
    const marker = `依据：${title}`;
    if (idx >= 0) {
      experienceState.selectedEvidenceIds.splice(idx, 1);
      if (input) input.value = input.value.split('；').filter(part => part.trim() !== marker).join('；');
    } else {
      experienceState.selectedEvidenceIds.push(id);
      if (input && title && !input.value.includes(marker)) input.value = `${input.value}${input.value ? '；' : ''}${marker}`;
    }
    input?.dispatchEvent(new Event('input'));
    button.setAttribute('aria-pressed', String(idx < 0));
    button.classList.toggle('border-teal-500', idx < 0);
    button.classList.toggle('bg-teal-50/70', idx < 0);
  }));
}

function answeredQuestions(session) {
  return (session.questions || []).filter(question => String(experienceState.answerDrafts[question.id] ?? session.answers?.[question.id] ?? '').trim()).length;
}

function getActiveAnswer(session) {
  const question = session?.questions?.[experienceState.activeQuestionIndex];
  return question ? (experienceState.answerDrafts[question.id] ?? session.answers?.[question.id] ?? '') : '';
}

function isReviewOpen(id) {
  return window.__app?.state?.currentView === 'experience' && experienceState.pageMode === 'review' && experienceState.selectedSessionId === id;
}

async function persistCurrentAnswer(session, notify = true) {
  if (!session || experienceState.answerSessionId !== session.id) return;
  await experienceService.saveProgress(session.id, { answers: experienceState.answerDrafts });
  if (notify) toast('进度已暂存', 'success');
}

async function navigateQuestion(session, delta) {
  if (!session) return;
  await persistCurrentAnswer(session, false);
  if (!isReviewOpen(session.id)) return;
  experienceState.activeQuestionIndex = Math.max(0, Math.min((session.questions || []).length - 1, experienceState.activeQuestionIndex + delta));
  experienceState.selectedEvidenceIds = [];
  await render();
  globalThis.document.getElementById('reviewAnswerInput')?.focus({ preventScroll: true });
}

function openDraftPreview(sessionId, draft) {
  openModal('核对笔记草稿', `<fieldset id="expReviewFields" class="min-w-0">${draftForm(draft)}</fieldset>`, `
    <button type="button" id="expDraftCancel" class="rounded border border-slate-300 px-3 py-2 text-sm disabled:opacity-50">暂存并返回</button>
    <button type="button" id="expDraftSave" class="rounded px-3 py-2 text-sm brand-bg text-white disabled:opacity-50">确认保存到经验库</button>`, {
    onDismiss: () => document.getElementById('expDraftCancel').click(),
  });
  const initial = collectDraftPatch();
  const getAnswers = () => experienceState.answerSessionId === sessionId ? experienceState.answerDrafts : {};
  bindNoteModalActions([
    ['expDraftCancel', async fields => {
      await experienceService.saveProgress(sessionId, { answers: getAnswers(), draftPatch: collectDraftChanges(initial) });
      if (!fields.isConnected) return;
      closeModal({ skipDismiss: true });
      toast('草稿已暂存', 'success');
      if (isReviewOpen(sessionId)) {
        await render();
        document.querySelector('#workspace [data-review-confirm]')?.focus({ preventScroll: true });
      }
    }, '暂存草稿失败'],
    ['expDraftSave', async fields => {
      const card = await experienceService.confirmCard(sessionId, collectDraftPatch(), getAnswers());
      if (!fields.isConnected) return;
      closeModal({ skipDismiss: true });
      toast('复盘笔记已保存', 'success');
      if (!isReviewOpen(sessionId)) return;
      selectLibraryNote(card.id);
      await render();
      focusNoteDetail();
    }, '保存笔记失败'],
  ]);
}

export async function openReview({ projectId, versionId = '', sourceType = 'manual_review' } = {}) {
  const startingView = window.__app?.state?.currentView;
  try {
    const session = await experienceService.startReview({ projectId, versionId, sourceType });
    if (window.__app?.state?.currentView !== startingView) return;
    if (startingView === 'experience' && (experienceState.pageMode !== 'queue' || experienceState.selectedProjectId !== projectId)) return;
    await showSession(session);
  } catch (error) {
    toast(error.message || '复盘初始化失败', 'error');
  }
}

export async function openSession(sessionId) {
  const session = await experienceSessionRepo.findById(sessionId);
  if (!session) {
    toast('复盘会话不存在', 'error');
    return;
  }
  if (session.status === 'confirmed' && session.confirmedCardId) {
    await window.__app.go('experience', { selectedId: session.confirmedCardId });
    return;
  }
  await showSession(session);
}

async function showSession(session) {
  experienceState.selectedProjectId = session.projectId;
  experienceState.selectedSessionId = session.id;
  if (window.__app?.state?.currentView === 'experience') {
    loadSessionAnswers(session);
    experienceState.pageMode = 'review';
    await render();
    document.getElementById('reviewAnswerInput')?.focus({ preventScroll: true });
  } else renderReview(session, session.draft || null);
}

function renderReview(session, draft = null) {
  const extraction = draft?.extraction || session.extraction || null;
  openModal('生成报价复盘笔记', `
    <fieldset id="expReviewFields" class="min-w-0 space-y-4 text-sm text-slate-700">
      <section class="rounded-lg border border-slate-200 bg-white overflow-hidden">
        <div class="px-4 py-3 flex items-start justify-between gap-4">
          <div class="flex items-start gap-3 min-w-0">
            <div class="h-10 w-10 rounded-lg border border-teal-200 bg-teal-50 text-teal-700 flex items-center justify-center shrink-0">
              <span class="material-symbols-outlined text-[22px]">psychology_alt</span>
            </div>
            <div class="min-w-0">
              <div class="flex flex-wrap items-center gap-2">
                <div class="font-semibold text-slate-900 truncate">${esc(session.projectNameSnapshot || '当前项目')}</div>
                <span class="badge badge-blue">${esc(sourceLabel(session.sourceType))}</span>
              </div>
              <div class="mt-1 text-xs leading-5 text-slate-500">${esc(session.versionNameSnapshot || '当前工作稿')} · 追问只生成草稿，确认后才保存到复盘笔记</div>
            </div>
          </div>
          <div class="flex items-center gap-2 shrink-0">
            <span class="badge ${session.questionSource === 'ai' ? 'badge-green' : 'badge-gray'}">${session.questionSource === 'ai' ? 'AI 追问' : '本地兜底'}</span>
            ${(session.questions || []).some(q => q.level === 'L2') ? `<span class="badge ${session.followUpSource === 'ai' ? 'badge-green' : 'badge-gray'}">L2 补问</span>` : ''}
          </div>
        </div>
        <div class="border-t border-slate-200 bg-slate-50 px-4 py-3 grid grid-cols-2 md:grid-cols-4 gap-2">
          ${reviewMetric('清单', session.context?.lineCount || 0, '条', 'list_alt')}
          ${reviewMetric('缺单价', session.context?.missingPriceCount || 0, '条', 'priority_high', session.context?.missingPriceCount ? 'amber' : 'teal')}
          ${reviewMetric('0 工程量', session.context?.zeroQtyCount || 0, '条', 'exposure_zero', session.context?.zeroQtyCount ? 'amber' : 'teal')}
          ${reviewMetric('系数异常', session.context?.factorRiskCount || 0, '条', 'tune', session.context?.factorRiskCount ? 'amber' : 'teal')}
        </div>
      </section>

      <div class="grid grid-cols-1 lg:grid-cols-[minmax(0,1.05fr)_minmax(340px,.95fr)] gap-4 items-start">
        <section class="rounded-lg border border-slate-200 bg-white overflow-hidden">
          <div class="px-4 py-3 border-b border-slate-200 flex items-start justify-between gap-3">
            <div class="min-w-0">
              <div class="font-semibold text-slate-800">AI 追问卡片</div>
              <div class="mt-1 text-xs leading-5 text-slate-500">${questionSourceText(session)}</div>
            </div>
            <span class="badge badge-gray shrink-0">${(session.questions || []).length} 问</span>
          </div>
          <div class="px-4 py-3 border-b border-slate-100 grid grid-cols-3 gap-2 bg-slate-50/70">
            ${reviewStep('L0', '事实背景', '项目/清单/版本', 'done')}
            ${reviewStep('L1', '首轮追问', session.questionSource === 'ai' ? 'AI 生成' : '本地模板', 'done')}
            ${reviewStep('L2', '递进补问', (session.questions || []).some(q => q.level === 'L2') ? (session.followUpSource === 'ai' ? 'AI 已补问' : '本地已补问') : '回答后生成', (session.questions || []).some(q => q.level === 'L2') ? 'done' : 'pending')}
          </div>
          ${reviewQualityPanel(extraction)}
          <div class="p-3 space-y-3 max-h-[430px] overflow-auto scroll-thin">
            ${(session.questions || []).map((q, idx) => questionCard(q, idx, (session.answers || {})[q.id] || '')).join('')}
          </div>
        </section>

        <section class="rounded-lg border border-slate-200 bg-white overflow-hidden">
          <div class="px-4 py-3 border-b border-slate-200 flex items-start justify-between gap-3">
            <div class="min-w-0">
              <div class="font-semibold text-slate-800">复盘笔记草稿</div>
              <div class="mt-1 text-xs leading-5 text-slate-500">确认后保存，并可被 AI 查询引用。</div>
            </div>
            <span class="badge ${draft ? 'badge-green' : 'badge-gray'} shrink-0">${draft ? `萃取 ${extraction?.score ?? '-'} 分` : '待生成'}</span>
          </div>
          <div class="p-3 max-h-[520px] overflow-auto scroll-thin bg-slate-50/70">
            ${draft ? draftForm(draft) : draftEmptyState(extraction)}
          </div>
        </section>
      </div>
    </fieldset>
  `, `
    <div class="flex w-full flex-wrap items-center justify-between gap-3">
      <div class="text-xs text-slate-500">${extractionFooterHint(extraction)}</div>
      <div class="flex flex-wrap items-center gap-2">
        <button id="expRefine" class="inline-flex items-center gap-1.5 px-3 py-1.5 text-sm border rounded text-slate-700 border-slate-300 bg-white hover:bg-slate-50">
          <span class="material-symbols-outlined text-[16px]">auto_awesome</span>AI 补问
        </button>
        <button id="expDraft" class="inline-flex items-center gap-1.5 px-3 py-1.5 text-sm border rounded text-teal-700 border-teal-300 bg-teal-50 hover:bg-teal-100">
          <span class="material-symbols-outlined text-[16px]">edit_note</span>${draft ? '根据回答更新草稿' : '生成草稿'}
        </button>
        <button id="expConfirm" class="inline-flex items-center gap-1.5 px-3 py-1.5 text-sm brand-bg text-white rounded ${draft ? '' : 'opacity-50'}">
          <span class="material-symbols-outlined text-[16px]">inventory_2</span>保存笔记
        </button>
        <button type="button" id="expReviewClose" class="rounded border border-slate-300 bg-white px-3 py-1.5 text-sm">暂存并关闭</button>
      </div>
    </div>
  `, { onDismiss: () => document.getElementById('expReviewClose').click() });
  const initial = draft ? collectDraftPatch() : null;
  const saveProgress = answers => experienceService.saveProgress(session.id, {
    answers,
    draftPatch: initial ? collectDraftChanges(initial) : undefined,
  });
  bindNoteModalActions([
    ['expReviewClose', async fields => {
      await saveProgress(collectAnswers());
      if (!fields.isConnected) return;
      closeModal({ skipDismiss: true });
      toast(draft ? '草稿已暂存' : '进度已暂存', 'success');
    }, '暂存复盘失败'],
    ['expRefine', async fields => {
      const answers = collectAnswers();
      if (draft) await saveProgress(answers);
      const refined = await experienceService.refineQuestions(session.id, answers);
      if (!fields.isConnected) return;
      renderReview(refined, refined.draft);
      toast(refined.followUpSource === 'ai' ? 'AI 已补充递进追问' : '已补充本地追问', 'success');
    }, '补问失败'],
    ['expDraft', async fields => {
      const answers = collectAnswers();
      if (draft) await saveProgress(answers);
      const nextDraft = await experienceService.draftCard(session.id, answers);
      const fresh = await experienceSessionRepo.findById(session.id);
      if (!fields.isConnected) return;
      renderReview(fresh, nextDraft);
      if (draft && Object.keys(fresh.draftEdits || {}).length) toast('草稿已更新，保留手动修改', 'success');
    }, '草稿生成失败'],
    ['expConfirm', async fields => {
      if (!draft) throw new Error('请先生成草稿');
      const card = await experienceService.confirmCard(session.id, collectDraftPatch(), collectAnswers());
      if (!fields.isConnected) return;
      closeModal({ skipDismiss: true });
      toast('复盘笔记已保存', 'success');
      if (window.__app?.state?.currentView === 'experience') {
        selectLibraryNote(card.id);
        await render();
      }
    }, '保存笔记失败'],
  ]);
}

const noteStatuses = [['confirmed', '可用'], ['needs_review', '需复核'], ['archived', '已收起']];

function currentFilters() {
  return Object.fromEntries(Object.keys(noteFilters).map(key => [key, experienceState[key]]));
}

function libraryPanel(kb, selected, projects) {
  const filtering = Object.values(currentFilters()).some(Boolean);
  const optionsFor = (items, allLabel) => [['', allLabel], ...(items || []).map(value => [value, value])];
  return `
    <div class="grid items-start gap-3 xl:grid-cols-[minmax(300px,0.9fr)_minmax(0,1.5fr)]">
      <section id="expLibraryList" class="card min-w-0 overflow-hidden p-0" aria-label="笔记列表">
        <div class="space-y-3 border-b border-slate-200 p-3.5 sm:p-4">
          <div class="grid gap-2 sm:grid-cols-[minmax(0,1fr)_104px]">
            ${filterInput('搜索笔记', 'expKw', experienceState.keyword, '标题、经验结论、项目或关键词')}
            ${filterSelect('状态', 'expStatus', experienceState.status, [['', '未收起'], ...noteStatuses])}
          </div>
          <details id="expMoreFilters" ${experienceState.showNoteFilters ? 'open' : ''}>
            <summary class="cursor-pointer text-xs text-slate-600 hover:text-teal-700">更多筛选</summary>
            <div class="mt-2 grid grid-cols-2 gap-2">
              ${filterSelect('项目类型', 'expProjectType', experienceState.projectType, optionsFor(kb.facets.projectTypes, '全部类型'))}
              ${filterSelect('工艺类型', 'expProcessType', experienceState.processType, optionsFor(kb.facets.processTypes, '全部工艺'))}
              ${filterSelect('成本分类', 'expCostCategory', experienceState.costCategory, optionsFor(kb.facets.costCategories, '全部分类'))}
              ${filterSelect('有效期', 'expExpired', experienceState.expired, [['', '全部'], ['active', '未到期'], ['expired', '已过期']])}
            </div>
          </details>
          <div class="flex items-center justify-between gap-2 text-xs text-slate-500">
            <span role="status">${fmt(kb.items.length)} 条笔记</span>
            ${filtering ? '<button type="button" id="expResetFilters" class="text-teal-700 hover:underline">清除筛选</button>' : ''}
          </div>
        </div>
        <div class="divide-y divide-slate-100 xl:max-h-[min(610px,68vh)] overflow-y-auto">
          ${kb.items.length ? kb.items.map(card => cardItem(card, card.id === selected?.id)).join('')
            : `<div class="px-4 py-6 text-sm text-slate-500">
                ${filtering ? '没有符合筛选条件的笔记。' : kb.stats.total ? '当前没有未收起的笔记。' : '完成一次项目复盘后，笔记会保存在这里。'}
                ${kb.stats.total === 0 ? '<button type="button" data-exp-mode="queue" class="mt-2 block font-medium text-teal-700 hover:underline">去项目复盘</button>' : ''}
              </div>`}
        </div>
      </section>
      ${selected ? `<article class="card min-w-0 overflow-hidden p-0" aria-labelledby="expNoteTitle">${detailPanel(selected, projects.some(project => project.id === selected.projectId))}</article>` : ''}
    </div>`;
}

function cardItem(card, active) {
  const meta = [card.projectNameSnapshot, card.costCategory].filter(Boolean);
  const expired = isExpiredDate(card.expiresAt);
  return `<button type="button" data-exp-card="${esc(card.id)}" aria-pressed="${active}" class="w-full px-4 py-3 text-left ${active ? 'bg-teal-50/70' : 'bg-white hover:bg-slate-50'}">
    <span class="flex items-start justify-between gap-2">
      <span class="min-w-0 break-words text-sm font-semibold ${active ? 'text-teal-900' : 'text-slate-900'}">${esc(card.title || '未命名笔记')}</span>
      <span class="badge ${statusBadgeClass(card.reviewStatus)} shrink-0">${statusLabel(card.reviewStatus)}</span>
    </span>
    ${meta.length ? `<span class="mt-1 block truncate text-xs text-slate-500">${esc(meta.join(' · '))}</span>` : ''}
    ${card.lesson ? `<span class="mt-1.5 block line-clamp-2 break-words text-sm leading-5 text-slate-600">${esc(card.lesson)}</span>` : ''}
    ${expired ? '<span class="mt-1 block text-xs text-amber-700">已过期</span>' : ''}
  </button>`;
}

function detailPanel(card, hasSourceProject) {
  const meta = [card.projectNameSnapshot, card.versionNameSnapshot || sourceLabel(card.sourceType)].filter(Boolean);
  const expired = isExpiredDate(card.expiresAt);
  const tags = Array.from(new Set(card.keywords || card.tags || [])).slice(0, 6);
  return `
    <header class="border-b border-slate-200 px-4 py-4 sm:px-5">
      <button type="button" id="expBackToNotes" class="mb-3 inline-flex items-center gap-1 text-sm font-medium text-teal-700 xl:hidden"><span class="material-symbols-outlined text-[16px]" aria-hidden="true">arrow_back</span>返回列表</button>
      <div class="flex flex-wrap items-start justify-between gap-3">
        <div class="min-w-0 flex-1 basis-52">
          <div class="flex flex-wrap items-start gap-2">
            <h2 id="expNoteTitle" tabindex="-1" class="break-words text-lg font-semibold leading-6 text-slate-900">${esc(card.title || '未命名笔记')}</h2>
            <span class="badge ${statusBadgeClass(card.reviewStatus)}">${statusLabel(card.reviewStatus)}</span>
          </div>
          <div class="mt-1 break-words text-sm text-slate-500">${esc(meta.join(' · '))}</div>
        </div>
        <div class="flex flex-wrap gap-2">
          <button type="button" id="expReviseNote" class="min-h-9 rounded border border-slate-300 px-3 text-sm text-slate-700 hover:bg-slate-50">修订笔记</button>
          <button type="button" id="expCopyNote" class="min-h-9 rounded px-3 text-sm brand-bg text-white">复制笔记</button>
        </div>
      </div>
      <div class="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-slate-500">
        <span id="expReuseCount">已引用 ${fmt(card.reuseCount || 0)} 次</span>
        ${card.expiresAt ? `<span class="${expired ? 'text-amber-700' : ''}">${expired ? '已过期' : '有效期至'} ${esc(card.expiresAt)}</span>` : ''}
        ${hasSourceProject ? '<button type="button" id="expOpenSource" class="text-teal-700 hover:underline">查看项目清单</button>' : ''}
      </div>
    </header>
    <div class="space-y-3 p-4 sm:p-5">
      ${detailBlock('经验结论', card.lesson, 'border-teal-200 bg-teal-50/60')}
      <div class="grid gap-3 lg:grid-cols-2">
        ${detailBlock('适用边界', card.applicability)}
        ${detailBlock('风险提示', card.risks)}
      </div>
      ${card.evidence ? detailBlock('证据来源', card.evidence) : ''}
      ${card.evidenceRefs?.length ? evidenceRefs(card.evidenceRefs) : ''}
      ${tags.length ? `<div class="flex flex-wrap gap-1.5" aria-label="关键词">${tags.map(tag => `<span class="badge badge-blue break-all">${esc(tag)}</span>`).join('')}</div>` : ''}
      <details class="rounded border border-slate-200">
        <summary class="cursor-pointer px-3 py-2 text-sm font-medium text-slate-700">维护笔记</summary>
        <div class="space-y-3 px-3 pb-3">
          <div class="grid grid-cols-2 gap-2">
            ${textInput('笔记类型', 'expKnowledgeType', card.knowledgeType || '报价复盘')}
            ${textInput('领域分类', 'expDomainCategory', card.domainCategory)}
            ${textInput('项目类型', 'expDetailProjectType', card.projectType)}
            ${textInput('工艺类型', 'expDetailProcessType', card.processType)}
            ${textInput('成本分类', 'expDetailCostCategory', card.costCategory)}
            ${selectInput('审核状态', 'expReviewStatus', card.reviewStatus, noteStatuses)}
          </div>
          ${textInput('关键词', 'expKeywords', (card.keywords || []).join('，'))}
          <label class="block text-xs font-medium text-slate-500">有效期
            <input id="expDetailExpiresAt" type="date" class="mt-1 h-9 w-full rounded border border-slate-300 px-2 text-sm" value="${esc(card.expiresAt || '')}" />
          </label>
          <label class="block text-xs font-medium text-slate-500">复核备注
            <textarea id="expReviewNote" rows="2" class="mt-1 w-full rounded border border-slate-300 px-2 py-1.5 text-sm">${esc(card.reviewNote || '')}</textarea>
          </label>
          <div class="flex flex-wrap gap-2">
            <button type="button" id="expSaveMeta" class="rounded px-3 py-1.5 text-sm brand-bg text-white">保存维护</button>
            <button type="button" id="expNeedsReview" class="rounded border border-amber-300 px-3 py-1.5 text-sm text-amber-700">标记复核</button>
            ${card.reviewStatus !== 'archived' ? '<button type="button" id="expArchive" class="rounded border border-slate-300 px-3 py-1.5 text-sm text-slate-600">收起笔记</button>' : ''}
          </div>
        </div>
      </details>
      <details class="rounded border border-slate-200">
        <summary class="cursor-pointer px-3 py-2 text-sm font-medium text-slate-700">萃取质量</summary>
        <div class="px-3 pb-3">${extractionDetail(card)}</div>
      </details>
    </div>`;
}

function bindLibrary(workspace, card) {
  const document = scopedDom(workspace);
  bindInput('expKw', (value, input) => { experienceState.keyword = value; renderDebounced(input); }, document);
  const filters = { expStatus: 'status', expProjectType: 'projectType', expProcessType: 'processType', expCostCategory: 'costCategory', expExpired: 'expired' };
  for (const [id, key] of Object.entries(filters)) bindSelect(id, value => { experienceState[key] = value; render(); }, document);
  const moreFilters = document.getElementById('expMoreFilters');
  moreFilters?.addEventListener('toggle', () => { experienceState.showNoteFilters = moreFilters.open; });
  document.getElementById('expResetFilters')?.addEventListener('click', async () => {
    Object.assign(experienceState, noteFilters);
    await render();
    globalThis.document.getElementById('expKw')?.focus();
  });
  document.querySelectorAll('[data-exp-card]').forEach(button => button.onclick = async () => {
    experienceState.selectedId = button.dataset.expCard;
    await render();
    focusNoteDetail();
  });
  document.getElementById('expBackToNotes')?.addEventListener('click', () => {
    document.getElementById('expLibraryList')?.scrollIntoView({ block: 'start' });
    document.getElementById('expKw')?.focus({ preventScroll: true });
  });
  if (!card) return;
  const read = id => document.getElementById(id)?.value.trim() || '';
  document.getElementById('expOpenSource')?.addEventListener('click', () => window.__app.go('boq', { projectId: card.projectId }));
  document.getElementById('expReviseNote')?.addEventListener('click', () => openNoteRevision(card));
  bindAction(document.getElementById('expSaveMeta'), async () => {
    await experienceService.updateCard(card.id, {
      domainCategory: read('expDomainCategory'), knowledgeType: read('expKnowledgeType'),
      projectType: read('expDetailProjectType'), processType: read('expDetailProcessType'),
      costCategory: read('expDetailCostCategory'), keywords: splitWords(read('expKeywords')),
      reviewStatus: read('expReviewStatus'), expiresAt: read('expDetailExpiresAt'), reviewNote: read('expReviewNote'),
    });
    toast('笔记已更新', 'success');
    await render();
  }, '笔记更新失败');
  bindAction(document.getElementById('expNeedsReview'), async () => {
    await experienceService.markNeedsReview(card.id, read('expReviewNote'));
    toast('已标记为需复核', 'success');
    await render();
  }, '标记复核失败');
  bindAction(document.getElementById('expArchive'), async () => {
    if (!confirm('确定收起这条笔记？')) return;
    await experienceService.archiveCard(card.id);
    toast('笔记已收起', 'success');
    await render();
  }, '收起笔记失败');
  bindAction(document.getElementById('expCopyNote'), async () => {
    if (!navigator.clipboard?.writeText) throw new Error('当前浏览器无法访问剪贴板');
    await navigator.clipboard.writeText(formatCopiedNote(card));
    if (card.reviewStatus === 'confirmed' && !isExpiredDate(card.expiresAt)) {
      const saved = await experienceService.recordReuse(card.id);
      const count = document.getElementById('expReuseCount');
      if (count && saved && experienceState.pageMode === 'library' && experienceState.selectedId === card.id) count.textContent = `已引用 ${fmt(saved.reuseCount)} 次`;
    }
    toast('笔记已复制', 'success');
  }, '无法复制，请检查浏览器权限');
}

function openNoteRevision(card) {
  const source = [card.projectNameSnapshot, card.versionNameSnapshot].filter(Boolean).join(' · ');
  openModal('修订笔记', `<fieldset id="expReviewFields" class="min-w-0 space-y-3">
    ${source ? `<p class="break-words text-sm text-slate-500">${esc(source)}</p>` : ''}
    ${noteContentForm(card)}
  </fieldset>`, `
    <button type="button" id="expRevisionCancel" class="rounded border border-slate-300 px-3 py-2 text-sm disabled:opacity-50">取消</button>
    <button type="button" id="expRevisionSave" class="rounded px-3 py-2 text-sm brand-bg text-white disabled:opacity-50">保存修订</button>`, {
    onDismiss: () => document.getElementById('expRevisionCancel').click(),
  });
  bindNoteModalActions([
    ['expRevisionCancel', () => closeModal({ skipDismiss: true })],
    ['expRevisionSave', async fields => {
      await experienceService.updateCard(card.id, collectNoteContent());
      if (!fields.isConnected) return;
      closeModal({ skipDismiss: true });
      toast('修订已保存', 'success');
      if (experienceState.pageMode !== 'library') return;
      await render();
      if (experienceState.selectedId === card.id) focusNoteDetail();
    }, '保存修订失败'],
  ]);
}

function focusNoteDetail() {
  const title = document.getElementById('expNoteTitle');
  title?.focus({ preventScroll: true });
  if (window.innerWidth < 1280) title?.closest('article')?.scrollIntoView({ block: 'start' });
}

function formatCopiedNote(card) {
  const fields = [
    ['来源', [card.projectNameSnapshot, card.versionNameSnapshot].filter(Boolean).join(' · ')],
    ['经验结论', card.lesson], ['适用边界', card.applicability], ['风险提示', card.risks], ['证据来源', card.evidence],
  ];
  const status = isExpiredDate(card.expiresAt) ? '已过期' : statusLabel(card.reviewStatus);
  return [
    card.title || '复盘笔记',
    status !== '可用' ? `状态 ${status}` : '',
    ...fields.filter(([, value]) => value).map(([label, value]) => `${label}\n${value}`),
  ].filter(Boolean).join('\n\n');
}

function bindAction(button, action, failureMessage) {
  button?.addEventListener('click', async () => {
    if (button.disabled) return;
    button.disabled = true;
    try {
      await action();
    } catch (error) {
      toast(error.message || failureMessage, 'error');
    } finally {
      button.disabled = false;
    }
  });
}

function bindNoteModalActions(actions) {
  const fields = document.getElementById('expReviewFields');
  const buttons = actions.map(([id]) => document.getElementById(id));
  const setPending = pending => {
    fields.disabled = pending;
    buttons.forEach(button => { button.disabled = pending; });
  };
  actions.forEach(([, action, failureMessage], index) => bindAction(buttons[index], async () => {
    setPending(true);
    try {
      await action(fields);
    } finally {
      setPending(false);
    }
  }, failureMessage));
}

function filterInput(label, id, value, placeholder) {
  return `<label class="block text-xs font-medium text-slate-500">${label}
    <input id="${id}" class="mt-1 h-9 w-full rounded border border-slate-300 bg-white px-2 text-sm" value="${esc(value || '')}" placeholder="${esc(placeholder || '')}" />
  </label>`;
}

function filterSelect(label, id, value, options) {
  return `<div class="min-w-0">
    <label for="${id}" class="block text-xs font-medium text-slate-500">${label}</label>
    <select id="${id}" class="mt-1 h-9 w-full rounded border border-slate-300 bg-white px-2 text-sm">
      ${options.map(([v, text]) => `<option value="${esc(v)}" ${value === v ? 'selected' : ''}>${esc(text)}</option>`).join('')}
    </select>
  </div>`;
}

function textInput(label, id, value) {
  return `<label class="block text-xs font-medium text-slate-500">${label}
    <input id="${id}" class="mt-1 h-9 w-full rounded border border-slate-300 bg-white px-2 text-sm" value="${esc(value || '')}" />
  </label>`;
}

function selectInput(label, id, value, options) {
  return `<div class="min-w-0">
    <label for="${id}" class="block text-xs font-medium text-slate-500">${label}</label>
    <select id="${id}" class="mt-1 h-9 w-full rounded border border-slate-300 bg-white px-2 text-sm">
      ${options.map(([v, text]) => `<option value="${v}" ${value === v ? 'selected' : ''}>${text}</option>`).join('')}
    </select>
  </div>`;
}

function evidenceRefs(refs = []) {
  return `<div class="rounded border border-slate-200 bg-white p-3">
    <div class="text-xs font-medium text-slate-500">证据链</div>
    <div class="mt-2 space-y-1 text-sm text-slate-700">
      ${refs.length ? refs.map(ref => `<div>• ${esc(ref.type || 'source')}：${esc(ref.label || ref.id || '-')}</div>`).join('') : '<div class="text-slate-400">暂无结构化证据链</div>'}
    </div>
  </div>`;
}

function extractionDetail(card) {
  const extraction = card.extraction || {};
  const score = Number(card.extractionScore ?? extraction.score ?? 0);
  const gaps = card.extractionGaps || extraction.gaps || [];
  const checks = card.extractionChecks || extraction.checks || [];
  const tone = qualityTone(score);
  return `<div class="rounded border border-slate-200 bg-white p-3">
    <div class="flex items-center justify-between gap-3">
      <div>
        <div class="text-xs font-medium text-slate-500">萃取质量</div>
        <div class="mt-1 text-sm font-semibold ${tone.text}">${esc(card.extractionLevel || extraction.level || '待评估')}</div>
      </div>
      <div class="text-right">
        <div class="text-lg font-semibold tabular-nums ${tone.text}">${fmt(score)}<span class="ml-1 text-xs font-normal text-slate-500">分</span></div>
        <div class="text-[11px] text-slate-500">证据 / 边界 / 风险</div>
      </div>
    </div>
    <div class="mt-3 h-1.5 rounded bg-slate-100 overflow-hidden"><div class="h-1.5 rounded ${tone.bar}" style="width:${Math.max(4, Math.min(100, score))}%"></div></div>
    <div class="mt-2 text-xs leading-5 text-slate-600">${esc(card.extractionSummary || extraction.summary || '暂无萃取评估')}</div>
    ${checks.length ? `<div class="mt-3 grid grid-cols-2 gap-2">${checks.slice(0, 4).map(qualityCheckPill).join('')}</div>` : ''}
    ${gaps.length ? `<div class="mt-3 rounded border border-amber-200 bg-amber-50 px-3 py-2 text-xs leading-5 text-amber-800">需补齐：${gaps.map(g => esc(g.label || g.key)).join('、')}</div>` : ''}
  </div>`;
}

function detailBlock(title, text, tone = 'border-slate-200 bg-white') {
  return `<section class="rounded border p-3 ${tone}">
    <h3 class="text-xs font-semibold text-slate-700">${title}</h3>
    <p class="mt-1 whitespace-pre-wrap break-words text-sm leading-6 text-slate-800">${esc(text || '待补充')}</p>
  </section>`;
}

function bindInput(id, fn, document = globalThis.document) {
  const input = document.getElementById(id);
  input?.addEventListener('input', event => { if (!event.isComposing) fn(input.value, input); });
}

function bindSelect(id, fn, document = globalThis.document) {
  document.getElementById(id)?.addEventListener('change', e => fn(e.target.value));
}

function renderDebounced(input) {
  clearTimeout(renderDebounced.timer);
  renderDebounced.timer = setTimeout(async () => {
    if (!input?.isConnected || window.__app?.state?.currentView !== 'experience') return;
    const focused = globalThis.document.activeElement === input;
    const start = input.selectionStart;
    const end = input.selectionEnd;
    await render();
    if (focused && window.__app?.state?.currentView === 'experience' && globalThis.document.activeElement === globalThis.document.body) {
      const next = globalThis.document.getElementById(input.id);
      next?.focus({ preventScroll: true });
      next?.setSelectionRange(start, end);
    }
  }, 160);
}

function splitWords(text) {
  return String(text || '').split(/[，,\s]+/).map(v => v.trim()).filter(Boolean);
}

function collectAnswers() {
  const answers = {};
  document.querySelectorAll('[data-exp-answer]').forEach(el => {
    answers[el.dataset.expAnswer] = el.value.trim();
  });
  return answers;
}

function collectNoteContent() {
  return {
    title: document.getElementById('expTitle')?.value.trim() || '',
    lesson: document.getElementById('expLesson')?.value.trim() || '',
    applicability: document.getElementById('expApplicability')?.value || '',
    risks: document.getElementById('expRisks')?.value || '',
    evidence: document.getElementById('expEvidence')?.value || '',
  };
}

function collectDraftPatch() {
  return {
    ...collectNoteContent(),
    category: document.getElementById('expCategory')?.value || '',
    tags: splitWords(document.getElementById('expTags')?.value),
    trigger: document.getElementById('expTrigger')?.value || '',
    expiresAt: document.getElementById('expExpiresAt')?.value || '',
    confidence: document.getElementById('expConfidence')?.value || '',
  };
}

function collectDraftChanges(initial) {
  return Object.fromEntries(Object.entries(collectDraftPatch())
    .filter(([field, value]) => JSON.stringify(value) !== JSON.stringify(initial[field])));
}

function noteContentForm(note) {
  return `
    ${input('标题', 'expTitle', note.title)}
    ${area('经验结论', 'expLesson', note.lesson, 3)}
    <div class="grid gap-2 sm:grid-cols-2">
      ${area('适用边界', 'expApplicability', note.applicability, 2)}
      ${area('风险提示', 'expRisks', note.risks, 2)}
    </div>
    ${area('证据来源', 'expEvidence', note.evidence, 2)}`;
}

function draftForm(draft) {
  return `
    <div class="space-y-3">
      ${noteContentForm(draft)}
      <details class="rounded border border-slate-200">
        <summary class="cursor-pointer px-3 py-2 text-sm font-medium text-slate-700">标签和有效期</summary>
        <div class="space-y-2 px-3 pb-3">
          <div class="grid gap-2 sm:grid-cols-2">
            ${input('分类', 'expCategory', draft.category)}
            ${input('可信度', 'expConfidence', draft.confidence)}
          </div>
          ${input('标签', 'expTags', Array.isArray(draft.tags) ? draft.tags.join('，') : draft.tags)}
          ${input('触发场景', 'expTrigger', draft.trigger)}
          <label class="block text-xs font-medium text-slate-500">有效期
            <input id="expExpiresAt" type="date" class="mt-1 h-9 w-full rounded border border-slate-300 px-2 text-sm" value="${esc(draft.expiresAt || '')}" />
          </label>
        </div>
      </details>
      ${draft.extraction ? `<details class="rounded border border-slate-200">
        <summary class="cursor-pointer px-3 py-2 text-sm font-medium text-slate-700">萃取质量</summary>
        <div class="px-3 pb-3">${draftQualityStrip(draft.extraction)}</div>
      </details>` : ''}
    </div>
  `;
}

function input(label, id, value) {
  return `<label class="block text-xs font-medium text-slate-500">${label}
    <input id="${id}" class="mt-1 h-9 w-full rounded border border-slate-300 bg-white px-2 text-sm" value="${esc(value || '')}" />
  </label>`;
}

function area(label, id, value, rows) {
  return `<div class="min-w-0">
    <label for="${id}" class="block text-xs font-medium text-slate-500">${label}</label>
    <textarea id="${id}" rows="${rows}" class="mt-1 w-full rounded border border-slate-300 bg-white px-2 py-1.5 text-sm">${esc(value || '')}</textarea>
  </div>`;
}

function reviewMetric(label, value, unit, icon, tone = 'teal') {
  return `<div class="rounded border border-slate-200 bg-white px-3 py-2">
    <div class="flex items-center justify-between gap-2">
      <div class="text-[11px] text-slate-500">${label}</div>
      <span class="material-symbols-outlined text-[16px] ${toneText(tone)}">${icon}</span>
    </div>
    <div class="mt-1 font-semibold tabular-nums text-slate-900">${fmt(value)}<span class="ml-1 text-[11px] font-normal text-slate-500">${unit}</span></div>
  </div>`;
}

function reviewStep(level, title, desc, status = 'pending') {
  const done = status === 'done';
  return `<div class="rounded border ${done ? 'border-teal-200 bg-white' : 'border-slate-200 bg-white'} px-2.5 py-2">
    <div class="flex items-center gap-1.5">
      <span class="inline-flex h-5 w-5 items-center justify-center rounded-full ${done ? 'bg-teal-600 text-white' : 'bg-slate-100 text-slate-500'} text-[10px] font-semibold">${level}</span>
      <span class="text-xs font-medium text-slate-700">${title}</span>
    </div>
    <div class="mt-1 truncate text-[11px] text-slate-500">${esc(desc)}</div>
  </div>`;
}

function reviewQualityPanel(extraction) {
  const score = Number(extraction?.score || 0);
  const gaps = extraction?.gaps || [];
  const checks = extraction?.checks || [];
  const tone = qualityTone(score);
  return `<div class="px-4 py-3 border-b border-slate-100 bg-white">
    <div class="flex items-center justify-between gap-3">
      <div class="min-w-0">
        <div class="font-semibold text-slate-800">萃取完整度</div>
        <div class="mt-1 text-xs leading-5 text-slate-500">${esc(extraction?.summary || '回答后会自动判断证据、边界和风险是否足够沉淀。')}</div>
      </div>
      <div class="text-right shrink-0">
        <div class="text-lg font-semibold tabular-nums ${tone.text}">${fmt(score)}<span class="ml-1 text-xs font-normal text-slate-500">分</span></div>
        <div class="text-[11px] text-slate-500">${esc(extraction?.level || '待评估')}</div>
      </div>
    </div>
    <div class="mt-3 h-1.5 rounded bg-slate-100 overflow-hidden"><div class="h-1.5 rounded ${tone.bar}" style="width:${Math.max(4, Math.min(100, score))}%"></div></div>
    ${checks.length ? `<div class="mt-3 grid grid-cols-2 md:grid-cols-4 gap-2">${checks.slice(0, 4).map(qualityCheckPill).join('')}</div>` : ''}
    ${gaps.length ? `<div class="mt-3 rounded border border-amber-200 bg-amber-50 px-3 py-2 text-xs leading-5 text-amber-800">建议继续追问：${gaps.slice(0, 2).map(g => esc(g.label)).join('、')}</div>` : ''}
  </div>`;
}

function qualityCheckPill(check) {
  const ok = check.status === 'ok';
  const partial = check.status === 'partial';
  const cls = ok ? 'border-teal-200 bg-teal-50 text-teal-800' : partial ? 'border-amber-200 bg-amber-50 text-amber-800' : 'border-slate-200 bg-slate-50 text-slate-600';
  const icon = ok ? 'check_circle' : partial ? 'radio_button_partial' : 'error';
  return `<div class="rounded border ${cls} px-2.5 py-2">
    <div class="flex items-center gap-1.5">
      <span class="material-symbols-outlined text-[15px]">${icon}</span>
      <span class="text-xs font-medium">${esc(check.label)}</span>
    </div>
    <div class="mt-1 truncate text-[11px] opacity-80">${esc(check.message || '')}</div>
  </div>`;
}

function questionCard(q, index, answer) {
  const isFollowUp = q.level === 'L2';
  return `<label class="block rounded-lg border ${isFollowUp ? 'border-blue-200 bg-blue-50/40' : 'border-slate-200 bg-white'} p-3">
    <div class="flex items-center justify-between gap-2">
      <div class="flex items-center gap-2 min-w-0">
        <span class="inline-flex h-6 w-6 items-center justify-center rounded border ${isFollowUp ? 'border-blue-200 bg-white text-blue-700' : 'border-teal-200 bg-teal-50 text-teal-700'} text-[11px] font-semibold">${isFollowUp ? 'L2' : `Q${index + 1}`}</span>
        <span class="font-semibold text-slate-800 truncate">${esc(q.label)}</span>
      </div>
      ${isFollowUp ? '<span class="badge badge-blue shrink-0">递进</span>' : ''}
    </div>
    <div class="mt-2 text-xs leading-5 text-slate-600">${esc(q.prompt)}</div>
    <textarea data-exp-answer="${esc(q.id)}" rows="3" class="mt-2 w-full rounded border border-slate-300 bg-white px-3 py-2 text-sm leading-5" placeholder="写下这次判断、依据或适用边界...">${esc(answer || '')}</textarea>
  </label>`;
}

function draftEmptyState(extraction = null) {
  return `<div class="flex min-h-[360px] flex-col items-center justify-center rounded-lg border border-dashed border-slate-300 bg-white px-6 text-center">
    <div class="h-11 w-11 rounded-lg border border-slate-200 bg-slate-50 text-slate-500 flex items-center justify-center">
      <span class="material-symbols-outlined text-[22px]">edit_document</span>
    </div>
    <div class="mt-3 font-medium text-slate-800">等待生成复盘笔记草稿</div>
    <div class="mt-1 max-w-[280px] text-xs leading-5 text-slate-500">先回答关键追问，再点击“AI 生成草稿”。AI 内容会保持草稿状态，确认后才会保存到复盘笔记。</div>
    ${extraction ? `<div class="mt-3 rounded border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-600">当前萃取完整度 ${fmt(extraction.score || 0)} 分，${esc(extraction.gaps?.length ? '建议先补齐追问缺口' : '已具备生成草稿条件')}</div>` : ''}
    <div class="mt-4 grid grid-cols-3 gap-2 w-full max-w-[320px]">
      ${miniProcessPill('结论', 'lesson')}
      ${miniProcessPill('边界', 'rule')}
      ${miniProcessPill('证据', 'fact_check')}
    </div>
  </div>`;
}

function draftQualityStrip(extraction) {
  const score = Number(extraction?.score || 0);
  const tone = qualityTone(score);
  return `<div class="rounded border ${score >= 70 ? 'border-teal-200 bg-teal-50' : 'border-amber-200 bg-amber-50'} px-3 py-2">
    <div class="flex items-center justify-between gap-3">
      <div class="min-w-0">
        <div class="text-xs font-medium ${tone.text}">萃取质量：${esc(extraction?.level || '待评估')}</div>
        <div class="mt-1 text-[11px] leading-4 text-slate-600">${esc(extraction?.summary || '')}</div>
      </div>
      <div class="shrink-0 text-sm font-semibold tabular-nums ${tone.text}">${fmt(score)}分</div>
    </div>
  </div>`;
}

function miniProcessPill(label, icon) {
  return `<div class="rounded border border-slate-200 bg-slate-50 px-2 py-2">
    <span class="material-symbols-outlined text-[16px] text-slate-500">${icon}</span>
    <div class="mt-1 text-[11px] text-slate-600">${label}</div>
  </div>`;
}

function extractionFooterHint(extraction) {
  if (!extraction) return '流程：回答追问 → 生成草稿 → 用户确认保存';
  const score = Number(extraction.score || 0);
  if (score >= 85) return '复盘内容较完整，可生成草稿并确认保存';
  if (score >= 70) return '已达到保存条件，建议补齐高亮缺口后再确认';
  return '当前萃取仍偏薄，建议先点“AI 补问”补证据、边界或风险';
}

function qualityTone(score) {
  return Number(score || 0) >= 70
    ? { text: 'text-teal-700', bar: 'bg-teal-600' }
    : { text: 'text-amber-700', bar: 'bg-amber-500' };
}

function metric(label, value, unit) {
  return `<div class="rounded border border-slate-200 bg-slate-50 px-2 py-1.5">
    <div class="text-[11px] text-slate-500">${label}</div>
    <div class="mt-0.5 font-semibold tabular-nums text-slate-900">${value}<span class="ml-1 text-[11px] font-normal text-slate-500">${unit}</span></div>
  </div>`;
}

function toneText(tone) {
  return tone === 'amber' ? 'text-amber-700'
    : tone === 'teal' ? 'text-teal-700'
    : 'text-slate-700';
}

function questionSourceText(session) {
  const hasL2 = (session.questions || []).some(q => q.level === 'L2');
  const l1 = session.questionSource === 'ai' ? 'L1 由 AI 根据当前项目动态生成' : 'L1 使用本地模板';
  if (!hasL2) return `${l1}，可继续生成 L2 补问`;
  return `${l1}，L2 ${session.followUpSource === 'ai' ? '由 AI 递进补问' : '由本地规则补问'}`;
}

function statusLabel(status) {
  return status === 'needs_review' ? '需复核' : status === 'archived' ? '已收起' : '可用';
}

function statusBadgeClass(status) {
  return status === 'needs_review' ? 'badge-yellow' : status === 'archived' ? 'badge-gray' : 'badge-green';
}

function isExpiredDate(value) {
  if (!value) return false;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return false;
  return date.getTime() < Date.now();
}

function sourceLabel(sourceType = '') {
  return {
    version_saved: '保存版本复盘',
    quote_audit: '报价审查复盘',
    project_archive: '案例收录复盘',
    ai_review: 'AI 发起复盘',
  }[sourceType] || '手动复盘';
}
