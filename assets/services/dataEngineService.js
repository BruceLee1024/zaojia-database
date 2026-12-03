import { lineMissingPrice } from '../utils/quotaPricing.js?v=6.15';
// 本地数据引擎：把导入、版本、归档项目沉淀为可追溯样本
import {
  projectRepo,
  boqRepo,
  versionRepo,
  dataFactRepo,
  dataCandidateRepo,
  dataJobRepo,
  dataQualityReportRepo,
} from '../data/repository.js?v=6.15';
import { uid } from '../utils/dom.js?v=6.15';
import { finiteAmount, storedLineAmount } from '../utils/costing.js?v=6.15';
import { categoryGuess } from '../utils/stats.js?v=6.15';
import { indicatorService } from './indicatorService.js?v=6.15';
import { projectPricingBasis } from '../utils/pricingBasis.js?v=6.15';
import { transactRecords } from '../data/importRepository.js?v=6.15';

const FORMAL_SOURCES = new Set(['archived_project', 'version']);
const PIPELINE_STAGES = ['采集', '标准化', '质量检查', '沉淀入库', '指标重建'];

export const dataEngineService = {
  async ingestBOQ(projectId, source = {}, repos = { boqRepo, dataCandidateRepo, dataFactRepo, dataQualityReportRepo, dataJobRepo }) {
    const sourceType = source.sourceType || 'current_boq';
    const sourceId = source.sourceId || projectId;
    const projectLines = source.lines ?? await repos.boqRepo.byProject(projectId);
    const batchId = source.batchId || (sourceType === 'unified_table_import' ? source.sourceId : '');
    const lines = batchId ? projectLines.filter(line => line.batchId === batchId && !line.restoredFromVersionId) : projectLines;
    const meta = { projectId, sourceType, sourceId, batchId: batchId || '', sourceName: source.sourceName || '' };
    const job = { ...meta, id: batchId || uid(), type: 'ingest_boq', status: 'success', stages: stageLog(PIPELINE_STAGES.slice(0, 4)),
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
    const [all, facts] = await Promise.all([repos.dataCandidateRepo.all(), repos.dataFactRepo.all()]);
    const belongs = fact => fact.projectId === projectId && fact.sourceType === sourceType && fact.sourceId === sourceId;
    const previous = new Map(all.filter(belongs).map(fact => [fact.lineageId || lineageFor(fact), fact]));
    const promoted = new Set(facts.filter(belongs).map(fact => fact.lineageId || lineageFor(fact)));
    const candidates = lines.map(line => makeLineFact(line, { ...meta, jobId: job.id, status: 'candidate' }))
      .filter(fact => !promoted.has(fact.lineageId)).map(fact => {
        const old = previous.get(fact.lineageId);
        return old ? { ...fact, id: old.id, createdAt: old.createdAt, status: old.status } : fact;
      });
    await repos.dataCandidateRepo.replaceAll([...all.filter(fact => !belongs(fact)), ...candidates]);
    const report = await this.analyzeQuality({ ...meta, jobId: job.id, lines }, repos.dataQualityReportRepo);
    Object.assign(job, { candidateCount: candidates.length, reportId: report.id, qualityScore: report.qualityScore });
    await repos.dataJobRepo.replaceAll([...(await repos.dataJobRepo.all()).filter(item => item.id !== job.id), job]);
    return { job, candidates, report };
  },

  async ingestVersion(versionId, repos = { versionRepo, projectRepo, dataJobRepo, dataFactRepo, dataQualityReportRepo }) {
    const version = await repos.versionRepo.findById(versionId);
    if (!version) throw new Error('报价版本不存在');
    const job = await createJob('ingest_version', { projectId: version.projectId, sourceType: 'version', sourceId: version.id, stages: stageLog(['采集']) }, repos.dataJobRepo);
    const facts = [
      makeProjectFact(version, { sourceType: 'version', sourceId: version.id, versionId, projectId: version.projectId, jobId: job.id }),
      ...(version.lines || []).map(line => makeLineFact(line, { sourceType: 'version', sourceId: version.id, versionId, projectId: version.projectId, jobId: job.id })),
      ...categoryFacts(version.lines || [], { sourceType: 'version', sourceId: version.id, versionId, projectId: version.projectId, jobId: job.id }),
    ];
    await touchJobStage(job.id, '标准化', repos.dataJobRepo);
    await replaceFacts(facts, 'version', version.id, repos.dataFactRepo);
    await touchJobStage(job.id, '沉淀入库', repos.dataJobRepo);
    const project = await repos.projectRepo.findById(version.projectId);
    const report = await this.analyzeQuality({ project, projectId: version.projectId, sourceType: 'version', sourceId: version.id, versionId, jobId: job.id, lines: version.lines || [] }, repos.dataQualityReportRepo);
    await touchJobStage(job.id, '质量检查', repos.dataJobRepo);
    await finishJob(job.id, { status: 'success', factCount: facts.length, reportId: report.id, qualityScore: report.qualityScore }, repos.dataJobRepo);
    return { job, facts, report };
  },

  async ingestArchivedProject(projectId, options = {}, repos) {
    if (!repos) return transactRecords(workspace => this.ingestArchivedProject(projectId, options, workspace));
    const project = await repos.projectRepo.findById(projectId);
    if (!project) throw new Error('项目不存在');
    if (project.status !== 'archived') throw new Error('请先收录项目为案例');
    const requestedVersionId = options.versionId || project.archivedSnapshotVersionId;
    const snapshot = requestedVersionId ? await repos.versionRepo.findById(requestedVersionId) : null;
    const snapshotVersion = snapshot?.projectId === projectId ? snapshot : null;
    if (options.versionId && !snapshotVersion) throw new Error('案例归档版本不存在');
    const versionId = snapshotVersion?.id || '';
    const lines = snapshotVersion?.lines || await repos.boqRepo.byProject(projectId);
    const job = await createJob('ingest_archived_project', { projectId, sourceType: 'archived_project', sourceId: projectId, stages: stageLog(['采集']) }, repos.dataJobRepo);
    const projectSnapshot = {
      ...project,
      lines,
      totalCost: snapshotVersion?.totalCost ?? project.totalCost,
      pricingBasis: snapshotVersion?.pricingBasis ?? projectPricingBasis(project),
    };
    const facts = [
      makeProjectFact(projectSnapshot, { sourceType: 'archived_project', sourceId: projectId, projectId, versionId, jobId: job.id }),
      ...lines.map(line => makeLineFact(line, { sourceType: 'archived_project', sourceId: projectId, projectId, versionId, jobId: job.id })),
      ...categoryFacts(lines, { sourceType: 'archived_project', sourceId: projectId, projectId, versionId, jobId: job.id }),
    ];
    await touchJobStage(job.id, '标准化', repos.dataJobRepo);
    await replaceFacts(facts, 'archived_project', projectId, repos.dataFactRepo);
    await touchJobStage(job.id, '沉淀入库', repos.dataJobRepo);
    const report = await this.analyzeQuality({ projectId, sourceType: 'archived_project', sourceId: projectId, versionId, jobId: job.id, lines, project }, repos.dataQualityReportRepo);
    await touchJobStage(job.id, '质量检查', repos.dataJobRepo);
    if (!options.skipRebuild) {
      await this.rebuildIndicators({ skipBackfill: true }, repos);
      await touchJobStage(job.id, '指标重建', repos.dataJobRepo);
    }
    await finishJob(job.id, { status: 'success', factCount: facts.length, reportId: report.id, qualityScore: report.qualityScore }, repos.dataJobRepo);
    return { job, facts, report };
  },

  async analyzeQuality(scope = {}, reportRepo = dataQualityReportRepo) {
    const lines = scope.lines || (scope.projectId ? await boqRepo.byProject(scope.projectId) : await boqRepo.all());
    const project = scope.project || (!scope.batchId && scope.projectId ? await projectRepo.findById(scope.projectId) : null);
    const duplicateKeys = new Map();
    lines.forEach(line => {
      const key = [line.code, line.name, line.feature, line.unit].map(v => String(v || '').trim()).join('|');
      duplicateKeys.set(key, (duplicateKeys.get(key) || 0) + 1);
    });
    const issues = [];
    const missingPrice = lines.filter(lineMissingPrice);
    const zeroQty = lines.filter(line => !(Number(line.qty) > 0));
    const unmatchedQuota = lines.filter(line => line.lineType !== 'other_charge' && !line.quotaItemId);
    const duplicates = lines.filter(line => duplicateKeys.get([line.code, line.name, line.feature, line.unit].map(v => String(v || '').trim()).join('|')) > 1);
    if (project && !(Number(project.totalCost) > 0)) issues.push({ type: 'zero_total', severity: 'high', message: '项目总造价为 0，不能作为高可信样本' });
    if (missingPrice.length) issues.push({ type: 'missing_price', severity: 'high', count: missingPrice.length, message: `${missingPrice.length} 条清单缺少综合单价` });
    if (zeroQty.length) issues.push({ type: 'zero_qty', severity: 'medium', count: zeroQty.length, message: `${zeroQty.length} 条清单工程量为 0` });
    if (unmatchedQuota.length) issues.push({ type: 'unmatched_quota', severity: 'medium', count: unmatchedQuota.length, message: `${unmatchedQuota.length} 条清单未匹配定额` });
    if (duplicates.length) issues.push({ type: 'duplicate_line', severity: 'low', count: duplicates.length, message: `${duplicates.length} 条清单疑似重复` });
    const matched = lines.length - unmatchedQuota.length;
    const qualityScore = scoreQuality(lines.length, { missingPrice: missingPrice.length, zeroQty: zeroQty.length, unmatchedQuota: unmatchedQuota.length, duplicateLines: duplicates.length, zeroTotal: project && !(Number(project.totalCost) > 0) });
    const report = {
      id: scope.batchId || uid(), scope: scope.batchId ? 'batch' : scope.projectId ? 'project' : 'database',
      sourceName: scope.sourceName || '', batchId: scope.batchId || '',
      projectId: scope.projectId || '',
      versionId: scope.versionId || '',
      sourceType: scope.sourceType || 'manual_scan',
      sourceId: scope.sourceId || scope.projectId || '',
      jobId: scope.jobId || '',
      totalLines: lines.length,
      missingPrice: missingPrice.length,
      zeroQty: zeroQty.length,
      unmatchedQuota: unmatchedQuota.length,
      duplicateLines: duplicates.length,
      matchRate: lines.length ? matched / lines.length : 0,
      qualityScore,
      qualityLevel: issues.some(i => i.severity === 'high') ? '低可信' : issues.some(i => i.severity === 'medium') ? '需复核' : '可用',
      issues,
      recommendations: recommendationsFor(issues),
      createdAt: new Date().toISOString(),
    };
    if (scope.batchId) await reportRepo.replaceAll([...(await reportRepo.all()).filter(item => item.id !== report.id), report]);
    else await reportRepo.upsert(report);
    return report;
  },

  async promoteCandidates(ids = []) {
    const candidates = await dataCandidateRepo.all();
    const chosen = candidates.filter(c => ids.includes(c.id));
    if (!chosen.length) return { promoted: 0 };
    const now = new Date().toISOString();
    const facts = chosen.map(c => ({ ...c, id: uid(), status: 'formal', promotedAt: now, updatedAt: now, lineageId: c.lineageId || lineageFor(c) }));
    await dataFactRepo.replaceAll([...(await dataFactRepo.all()), ...facts]);
    await dataCandidateRepo.replaceAll(candidates.filter(c => !ids.includes(c.id)));
    await this.rebuildIndicators();
    return { promoted: facts.length };
  },

  async rebuildIndicators(options = {}, repos) {
    if (!repos) return transactRecords(workspace => this.rebuildIndicators(options, workspace));
    if (!options.skipBackfill) await this.backfillArchivedProjects({ skipRebuild: true }, repos);
    return indicatorService.recompute({}, repos);
  },

  async runPipeline() {
    const job = await createJob('run_pipeline', { sourceType: 'all', sourceId: 'all', stages: stageLog(['采集']) });
    await this.backfillArchivedProjects({ skipRebuild: true });
    await touchJobStage(job.id, '标准化');
    const report = await this.analyzeQuality({ sourceType: 'pipeline_scan', sourceId: job.id, jobId: job.id });
    await touchJobStage(job.id, '质量检查');
    await this.rebuildIndicators({ skipBackfill: true });
    await touchJobStage(job.id, '指标重建');
    await finishJob(job.id, { status: 'success', reportId: report.id, qualityScore: report.qualityScore });
    return { job, report };
  },

  async backfillArchivedProjects(options = {}, repos) {
    if (!repos) return transactRecords(workspace => this.backfillArchivedProjects(options, workspace));
    const [projects, facts] = await Promise.all([repos.projectRepo.all(), repos.dataFactRepo.all()]);
    const archived = projects.filter(p => p.status === 'archived');
    let count = 0;
    for (const project of archived) {
      const hasFact = facts.some(f => f.factType === 'project_cost' && f.sourceType === 'archived_project' && f.sourceId === project.id);
      if (!hasFact) {
        await this.ingestArchivedProject(project.id, { skipRebuild: true }, repos);
        count++;
      }
    }
    if (count && !options.skipRebuild) await this.rebuildIndicators({ skipBackfill: true }, repos);
    return { count };
  },

  /** 项目取消收录或删除时，移除失去来源的整理记录并重建指标。 */
  async discardProjectArtifacts(projectId, { includeVersions = false } = {}, repos) {
    if (!repos) return transactRecords(workspace => this.discardProjectArtifacts(projectId, { includeVersions }, workspace));
    const belongsToProject = item => item.projectId === projectId;
    const archivedSource = item => item.sourceType === 'archived_project';
    const shouldRemove = item => belongsToProject(item) && (includeVersions || archivedSource(item));
    const artifacts = [repos.dataFactRepo, repos.dataCandidateRepo, repos.dataJobRepo, repos.dataQualityReportRepo];
    await Promise.all(artifacts.map(async repo => {
      const rows = await repo.all();
      await repo.replaceAll(rows.filter(item => !shouldRemove(item)));
    }));
    await this.rebuildIndicators({ skipBackfill: true }, repos);
  },

  async clearCandidates() {
    await dataCandidateRepo.replaceAll([]);
  },

  async dashboard() {
    const [facts, candidates, jobs, reports, projects] = await Promise.all([
      dataFactRepo.all(),
      dataCandidateRepo.all(),
      dataJobRepo.all(),
      dataQualityReportRepo.all(),
      projectRepo.all(),
    ]);
    const archived = projects.filter(p => p.status === 'archived');
    const backfillNeeded = archived.filter(p => !facts.some(f => f.factType === 'project_cost' && f.sourceType === 'archived_project' && f.sourceId === p.id)).length;
    const lastReports = reports.slice().sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
    const sourceSummary = summarizeBy([...facts, ...candidates], 'sourceType');
    return {
      facts,
      candidates,
      reports,
      jobs: jobs.sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || '')).slice(0, 8),
      lowQuality: reports.filter(r => r.qualityLevel === '低可信').length,
      qualityScore: lastReports.length ? Math.round(lastReports.reduce((s, r) => s + Number(r.qualityScore || 0), 0) / lastReports.length) : 0,
      lastReport: lastReports[0] || null,
      sourceSummary,
      backfillNeeded,
      stageSummary: pipelineSummary(jobs),
    };
  },
};

function makeProjectFact(source, meta) {
  const lines = source.lines || [];
  const totalCost = finiteAmount(source.totalCost) ?? lines.reduce((s, line) => s + storedLineAmount(line), 0);
  return {
    id: uid(),
    factType: 'project_cost',
    status: FORMAL_SOURCES.has(meta.sourceType) ? 'formal' : 'candidate',
    sourceType: meta.sourceType,
    sourceId: meta.sourceId,
    projectId: meta.projectId,
    versionId: meta.versionId || '',
    lineId: '',
    jobId: meta.jobId || '',
    schemaVersion: 1,
    lineageId: lineageFor({ factType: 'project_cost', sourceType: meta.sourceType, sourceId: meta.sourceId, projectId: meta.projectId, versionId: meta.versionId || '', lineId: '' }),
    datasetKey: datasetKey(meta.sourceType, meta.sourceId),
    payload: {
      name: source.name || '',
      totalCost,
      pricingBasis: source.pricingBasis || (meta.sourceType === 'version' ? { currency: source.currency } : projectPricingBasis(source)),
      lineCount: lines.length || source.lineCount || 0,
      missingPriceCount: lines.length ? lines.filter(lineMissingPrice).length : source.missingPriceCount || 0,
    },
    quality: qualityForProject(totalCost, lines),
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    normalizedAt: new Date().toISOString(),
  };
}

function makeLineFact(line, meta) {
  const amount = storedLineAmount(line);
  return {
    id: uid(),
    factType: 'boq_line',
    status: meta.status || (FORMAL_SOURCES.has(meta.sourceType) ? 'formal' : 'candidate'),
    sourceType: meta.sourceType,
    sourceId: meta.sourceId,
    projectId: meta.projectId,
    versionId: meta.versionId || '',
    lineId: line.id || '',
    jobId: meta.jobId || '',
    schemaVersion: 1,
    lineageId: lineageFor({ factType: 'boq_line', sourceType: meta.sourceType, sourceId: meta.sourceId, projectId: meta.projectId, versionId: meta.versionId || '', lineId: line.id || '' }),
    datasetKey: datasetKey(meta.sourceType, meta.sourceId),
    payload: {
      quotaItemId: line.quotaItemId || '',
      code: line.code || '',
      name: line.name || '',
      feature: line.feature || '',
      unit: line.unit || '',
      qty: Number(line.qty || 0),
      factor: Number(line.factor || 1),
      unitPrice: Number(line.unitPrice || 0),
      amount, amountRule: line.amountRule || '', sourceAmount: line.sourceAmount ?? null,
      batchId: line.batchId || '', sourceName: line.sourceName || '', sheetName: line.sourceSheetName || line.sheetName || '',
      regionId: line.regionId || '', sourceRowNumbers: line.sourceRowNumbers || (line.sourceRowNumber ? [line.sourceRowNumber] : []),
      category: line.majorCategory || line.category || categoryGuess(line.name || ''),
    },
    quality: qualityForLine(line),
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    normalizedAt: new Date().toISOString(),
  };
}

function categoryFacts(lines, meta) {
  const groups = {};
  lines.forEach(line => {
    const cat = line.majorCategory || line.category || categoryGuess(line.name || '');
    groups[cat] = (groups[cat] || 0) + storedLineAmount(line);
  });
  return Object.entries(groups).map(([category, amount]) => ({
    id: uid(),
    factType: 'category_cost',
    status: FORMAL_SOURCES.has(meta.sourceType) ? 'formal' : 'candidate',
    sourceType: meta.sourceType,
    sourceId: meta.sourceId,
    projectId: meta.projectId,
    versionId: meta.versionId || '',
    lineId: '',
    jobId: meta.jobId || '',
    schemaVersion: 1,
    lineageId: lineageFor({ factType: 'category_cost', sourceType: meta.sourceType, sourceId: meta.sourceId, projectId: meta.projectId, versionId: meta.versionId || '', lineId: category }),
    datasetKey: datasetKey(meta.sourceType, meta.sourceId),
    payload: { category, amount },
    quality: { level: amount > 0 ? '可用' : '低可信', issues: amount > 0 ? [] : ['zero_amount'] },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    normalizedAt: new Date().toISOString(),
  }));
}

function qualityForLine(line) {
  const issues = [];
  if (lineMissingPrice(line)) issues.push('missing_price');
  if (!(Number(line.qty) > 0)) issues.push('zero_qty');
  if (line.lineType !== 'other_charge' && !line.quotaItemId) issues.push('unmatched_quota');
  const score = scoreQuality(1, {
    missingPrice: lineMissingPrice(line) ? 1 : 0,
    zeroQty: !(Number(line.qty) > 0) ? 1 : 0,
    unmatchedQuota: line.lineType === 'other_charge' || line.quotaItemId ? 0 : 1,
    duplicateLines: 0,
  });
  return {
    level: issues.includes('missing_price') ? '低可信' : issues.length ? '需复核' : '可用',
    score,
    missingPrice: lineMissingPrice(line),
    matchConfidence: line.quotaItemId ? 1 : 0,
    issues,
  };
}

function qualityForProject(totalCost, lines) {
  const issues = [];
  if (!(Number(totalCost) > 0)) issues.push('zero_total');
  if (lines.some(lineMissingPrice)) issues.push('missing_price');
  return { level: issues.length ? '低可信' : '可用', score: scoreQuality(lines.length, { missingPrice: lines.filter(lineMissingPrice).length, zeroTotal: !(Number(totalCost) > 0) }), issues };
}

async function replaceFacts(facts, sourceType, sourceId, repo = dataFactRepo) {
  const all = await repo.all();
  await repo.replaceAll([
    ...all.filter(f => !(f.sourceType === sourceType && f.sourceId === sourceId)),
    ...facts,
  ]);
}

async function createJob(type, meta, repo = dataJobRepo) {
  const job = { id: uid(), type, status: 'running', stages: stageLog(), ...meta, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  await repo.upsert(job);
  return job;
}

async function finishJob(id, patch, repo = dataJobRepo) {
  const all = await repo.all();
  await repo.replaceAll(all.map(job => job.id === id ? { ...job, ...patch, updatedAt: new Date().toISOString() } : job));
}

async function touchJobStage(id, stage, repo = dataJobRepo) {
  const all = await repo.all();
  const now = new Date().toISOString();
  await repo.replaceAll(all.map(job => {
    if (job.id !== id) return job;
    const stages = stageLog();
    (job.stages || []).forEach(s => {
      const found = stages.find(it => it.name === s.name);
      if (found) Object.assign(found, s);
    });
    const current = stages.find(s => s.name === stage);
    if (current) Object.assign(current, { status: 'done', at: now });
    return { ...job, stages, updatedAt: now };
  }));
}

function stageLog(done = []) {
  const now = new Date().toISOString();
  return PIPELINE_STAGES.map(name => ({ name, status: done.includes(name) ? 'done' : 'pending', at: done.includes(name) ? now : '' }));
}

function scoreQuality(totalLines, counts = {}) {
  let score = 100;
  const base = Math.max(1, totalLines || 1);
  score -= (counts.missingPrice || 0) / base * 35;
  score -= (counts.zeroQty || 0) / base * 20;
  score -= (counts.unmatchedQuota || 0) / base * 20;
  score -= (counts.duplicateLines || 0) / base * 8;
  if (counts.zeroTotal) score -= 25;
  return Math.max(0, Math.round(score));
}

function recommendationsFor(issues) {
  if (!issues.length) return ['当前数据可进入正式样本池。'];
  const map = {
    zero_total: '先刷新项目总造价，确认清单合价已正确汇总。',
    missing_price: '优先补齐综合单价为空或为 0 的清单项。',
    zero_qty: '复核工程量为 0 的清单，确认是否为暂估或漏填。',
    unmatched_quota: '补充定额匹配关系，提升后续推荐和指标归类准确性。',
    duplicate_line: '检查疑似重复清单，避免同一工作内容重复计价。',
  };
  return issues.map(i => map[i.type]).filter(Boolean);
}

function lineageFor(obj) {
  return [obj.factType, obj.sourceType, obj.sourceId, obj.projectId, obj.versionId || '', obj.lineId || ''].join('::');
}

function datasetKey(sourceType, sourceId) {
  return `${sourceType || 'unknown'}:${sourceId || ''}`;
}

function summarizeBy(items, key) {
  return items.reduce((acc, item) => {
    const val = item[key] || 'unknown';
    acc[val] = (acc[val] || 0) + 1;
    return acc;
  }, {});
}

function pipelineSummary(jobs) {
  const summary = {};
  PIPELINE_STAGES.forEach(stage => { summary[stage] = 0; });
  jobs.forEach(job => (job.stages || []).forEach(stage => {
    if (stage.status === 'done') summary[stage.name] = (summary[stage.name] || 0) + 1;
  }));
  return summary;
}
