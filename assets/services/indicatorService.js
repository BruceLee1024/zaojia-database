import { boqRepo, dataCandidateRepo, dataFactRepo, projectRepo } from '../data/repository.js?v=6.15';
import { storedLineAmount } from '../utils/costing.js?v=6.15';
import { projectPricingBasis, pricingRegionOf, taxStatusLabel } from '../utils/pricingBasis.js?v=6.15';
import { stats, categoryGuess } from '../utils/stats.js?v=6.15';
import { transactRecords } from '../data/importRepository.js?v=6.15';

const UNSET = '未填写';
const BUSINESS_FIELDS = ['type', 'scale', 'structure', 'process'];
const PRICING_FIELDS = {
  currency: '币种', region: '地区', year: '计价期', stage: '计价阶段', taxStatus: '含税状态', costScope: '费用范围',
};
const PROJECT_METRICS = [
  { key: 'totalCost', name: '总造价', suffix: '' },
  { key: 'areaCost', name: '单方造价', suffix: '/㎡' },
  { key: 'waterCost', name: '单水造价', suffix: '/(m³·d)' },
];

export function projectRegionLabel(project = {}, level = 'full') {
  const { province, city, district } = pricingRegionOf(project);
  if (level === 'province') return province || UNSET;
  if ((level === 'city' && !city) || (level === 'district' && !district)) return UNSET;
  return [province, city, level === 'city' ? '' : district].filter(Boolean).join(' · ') || UNSET;
}

export function projectDims(project = {}) {
  return dimensions(projectPricingBasis(project));
}

function dimensions(basis) {
  return {
    type: basis.type || UNSET, scale: basis.scale || UNSET,
    process: basis.process || UNSET, structure: basis.structure || UNSET,
    region: projectRegionLabel(basis),
    province: projectRegionLabel(basis, 'province'),
    city: projectRegionLabel(basis, 'city'),
    district: projectRegionLabel(basis, 'district'),
    year: basis.priceYear || UNSET,
    stage: basis.stage || UNSET,
    currency: basis.currency,
    taxStatus: taxStatusLabel(basis.taxIncluded),
    costScope: basis.costScope,
  };
}

function isKnown(value) {
  return value && value !== UNSET;
}

export function matchesReferenceFilters(dims, filters = {}, { includeUnknown = false } = {}) {
  return Object.entries(filters).every(([key, expected]) => {
    if (!expected || !Object.hasOwn(dims, key)) return true;
    if (includeUnknown && !isKnown(dims[key])) return true;
    if (key === 'region') return [dims.region, dims.province, dims.city].includes(expected);
    return String(dims[key]) === String(expected);
  });
}

function totalIssues(dims) {
  return Object.entries(PRICING_FIELDS).filter(([key]) => !isKnown(dims[key])).map(([, label]) => `${label}待核对`);
}

function newestProjectFacts(projects, facts, options) {
  const byProject = new Map(projects.map(project => [project.id, project]));
  const rank = fact => (fact.sourceType === 'archived_project' ? 2 : 0) + (fact.status === 'formal' ? 1 : 0);
  const latest = new Map();
  for (const fact of facts) {
    if (fact.factType !== 'project_cost' || !(fact.status === 'formal' || (options.includeCandidates && fact.status === 'candidate'))) continue;
    const project = byProject.get(fact.projectId);
    if (!project) continue;
    if (fact.sourceType === 'archived_project') {
      if (project.status !== 'archived') continue;
      if (project.archivedSnapshotVersionId && fact.versionId && project.archivedSnapshotVersionId !== fact.versionId) continue;
    } else if (!(options.includeVersions && fact.sourceType === 'version')) continue;
    const old = latest.get(fact.projectId);
    if (!old || rank(fact) > rank(old) || (rank(fact) === rank(old) && factDate(fact) >= factDate(old))) {
      latest.set(fact.projectId, fact);
    }
  }
  return latest;
}

function factDate(fact) {
  return String(fact.updatedAt || fact.createdAt || '');
}

export function referenceProjectRows(projects = [], facts = [], options = {}) {
  const latest = newestProjectFacts(projects, facts, options);
  return projects.filter(project => project.status === 'archived' || latest.has(project.id)).map(project => {
    const fact = latest.get(project.id);
    const legacyBasis = fact?.sourceType === 'version' ? {} : project;
    const basis = projectPricingBasis(fact?.payload?.pricingBasis ?? { ...legacyBasis, currency: fact?.payload?.currency ?? legacyBasis.currency });
    const totalCost = positiveCost(fact?.payload?.totalCost ?? (fact ? null : project.totalCost));
    const row = pricedProject(project, basis, totalCost);
    const issues = [...row.issues];
    if (!fact) issues.push('缺少正式造价记录');
    if (!totalCost) issues.push('总造价待核对');
    return { ...row, fact, issues };
  });
}

function positiveCost(raw) {
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : null;
}

function pricedProject(project, basis, totalCost) {
  const dims = dimensions(basis);
  return {
    project, basis, dims, totalCost,
    issues: totalIssues(dims),
    areaCost: basis.areaScopeConfirmed && totalCost ? totalCost / basis.area : null,
    waterCost: basis.capacityScopeConfirmed && totalCost ? totalCost / (basis.dailyCapacity * 10000) : null,
  };
}

function pendingRows(samples, filters) {
  return samples.filter(row => matchesReferenceFilters(row.dims, filters, { includeUnknown: true }))
    .flatMap(row => {
      const reasons = [
        ...row.issues,
        ...(row.basis.area && !row.basis.areaScopeConfirmed ? ['建筑面积与费用范围待确认'] : []),
        ...(row.basis.dailyCapacity && !row.basis.capacityScopeConfirmed ? ['日处理量与费用范围待确认'] : []),
      ];
      return reasons.length ? [{ project: row.project, reasons }] : [];
    });
}

export function aggregateReferenceProjects(projects = [], facts = [], dimension = 'type', filters = {}) {
  const grouped = new Map();
  for (const row of referenceProjectRows(projects, facts)) {
    const { dims } = row;
    const key = dims[dimension] || UNSET;
    if (row.issues.length || !isKnown(key) || !matchesReferenceFilters(dims, filters)) continue;
    const groupKey = JSON.stringify([key, dims.currency, dims.taxStatus, dims.costScope]);
    if (!grouped.has(groupKey)) grouped.set(groupKey, { key, rows: [] });
    grouped.get(groupKey).rows.push(row);
  }
  return [...grouped.values()].map(({ key, rows }) => {
    const { currency, taxStatus, costScope } = rows[0].dims;
    const area = stats(rows.map(row => row.areaCost).filter(Number.isFinite));
    const water = stats(rows.map(row => row.waterCost).filter(Number.isFinite));
    return {
      key, currency, taxStatus, costScope, count: rows.length,
      total: stats(rows.map(row => row.totalCost)), area, water,
      areaCoverage: (area?.n || 0) / rows.length,
      waterCoverage: (water?.n || 0) / rows.length,
      projectIds: rows.map(row => row.project.id),
      samples: rows.map(row => evidence(row, row.totalCost)),
      areaSamples: rows.filter(row => Number.isFinite(row.areaCost)).map(row => evidence(row, row.areaCost)),
      waterSamples: rows.filter(row => Number.isFinite(row.waterCost)).map(row => evidence(row, row.waterCost)),
    };
  }).sort((a, b) => b.count - a.count || a.key.localeCompare(b.key) || a.currency.localeCompare(b.currency));
}

function confidenceOf(n, dispersion, outlierCount) {
  let score = n >= 10 ? 4 : n >= 5 ? 3 : n >= 3 ? 2 : 1;
  if (dispersion > 0.8) score -= 1;
  if (dispersion > 1.4) score -= 1;
  if (outlierCount) score -= 1;
  return { confidence: ['仅参考', '低可信', '中可信', '高可信'][Math.max(0, score - 1)], confidenceScore: score };
}

function evidence(row, value) {
  return {
    projectId: row.project.id, projectName: row.project.name || '未命名项目',
    factId: row.fact?.id, sourceType: row.fact?.sourceType, sourceStatus: row.fact?.status,
    pricingDate: row.basis.pricingDate, dims: row.dims, value,
  };
}

function summarizeIndicator(indicator, excludeOutliers) {
  const raw = stats(indicator.samples.map(sample => sample.value));
  const iqr = raw.p75 - raw.p25;
  const outliers = new Set(raw.n < 4 ? [] : indicator.samples.filter(sample => sample.value < raw.p25 - 1.5 * iqr || sample.value > raw.p75 + 1.5 * iqr));
  const samples = excludeOutliers ? indicator.samples.filter(sample => !outliers.has(sample)) : indicator.samples;
  const values = samples.map(sample => sample.value);
  const summary = stats(values);
  const dispersion = Math.abs((summary.p75 - summary.p25) / (summary.median || 1));
  return {
    ...indicator, ...summary, samples, values, rawN: raw.n, iqr: summary.p75 - summary.p25, dispersion,
    sampleProjectIds: samples.map(sample => sample.projectId),
    sampleYears: samples.map(sample => sample.dims.year),
    outlierCount: outliers.size, excludeOutliers: Boolean(excludeOutliers),
    ...confidenceOf(summary.n, dispersion, outliers.size),
    updatedAt: new Date().toISOString(),
  };
}

function metricUnit(currency, suffix = '') {
  return `${currency === 'CNY' ? '元' : currency || '币种待核对'}${suffix}`;
}

function factSourceKey(fact) {
  return JSON.stringify([fact.projectId, fact.sourceType, fact.sourceId, fact.versionId || '']);
}

function categoryCosts(facts) {
  const bySource = new Map();
  facts.filter(fact => fact.factType === 'category_cost')
    .sort((a, b) => factDate(a).localeCompare(factDate(b)))
    .forEach(fact => {
      const key = factSourceKey(fact);
      if (!bySource.has(key)) bySource.set(key, new Map());
      bySource.get(key).set(fact.payload?.category || UNSET, fact);
    });
  return bySource;
}

function buildIndicators(samples, facts, filters, { excludeOutliers } = {}) {
  const indicators = new Map();
  const costs = categoryCosts(facts);
  for (const row of samples) {
    if (row.issues.length || !matchesReferenceFilters(row.dims, filters)) continue;
    const { currency, taxStatus, costScope, region, year, stage, type, scale, structure } = row.dims;
    const typeKey = [type, scale, structure].join(' / ');
    const add = (metricKey, name, unit, value, category = '') => {
      if (!Number.isFinite(value)) return;
      const level = category ? 'subitem' : 'project';
      const key = JSON.stringify([type, scale, structure, currency, taxStatus, costScope, region, year, stage, metricKey, category]);
      if (!indicators.has(key)) {
        indicators.set(key, {
          key, typeKey, metricKey, metric: `${name}(${unit})`, unit, currency, taxStatus, costScope, region, year, stage, level, category, samples: [],
        });
      }
      indicators.get(key).samples.push(evidence(row, value));
    };
    PROJECT_METRICS.forEach(metric => add(metric.key, metric.name, metricUnit(currency, metric.suffix), row[metric.key]));
    for (const [category, fact] of costs.get(factSourceKey(row.fact)) || []) {
      const amount = Number(fact.payload?.amount);
      if (fact.status !== row.fact.status || !Number.isFinite(amount)) continue;
      add('categoryCost', `分项造价-${category}`, metricUnit(currency), amount, category);
      add('categoryShare', `分项造价占比-${category}`, '%', amount / row.totalCost * 100, category);
    }
  }
  return [...indicators.values()].map(indicator => summarizeIndicator(indicator, excludeOutliers));
}

export function analyzeReferenceSamples(projects, facts, filters = {}, options = {}) {
  const samples = referenceProjectRows(projects, facts, options);
  return { indicators: buildIndicators(samples, facts, filters, options), reviewItems: pendingRows(samples, filters) };
}

function benchmarkStatus(value, indicator, needsReview = false) {
  if (needsReview) return { label: '待核对', tone: 'gray', percentile: 0 };
  if (!indicator || !Number.isFinite(value)) return { label: '无同口径样本', tone: 'gray', percentile: 0 };
  const { p25, p75, min, max, n } = indicator;
  const percentile = Math.max(0, Math.min(100, Math.round((value - min) / (max - min || 1) * 100)));
  if (n < 3) return { label: '仅作参考', tone: 'yellow', percentile };
  if (value < p25) return { label: '偏低', tone: 'blue', percentile };
  if (value > p75) return { label: '偏高', tone: 'red', percentile };
  return { label: '合理区间', tone: 'green', percentile };
}

function categoryTotals(lines) {
  const groups = new Map();
  for (const line of lines) {
    const category = line.majorCategory || line.category || categoryGuess(line.name);
    groups.set(category, (groups.get(category) || 0) + storedLineAmount(line));
  }
  return groups;
}

export function compareReferenceProject(project, lines, samples, facts, filters = {}, options = {}) {
  const snapshot = samples.find(row => row.project.id === project.id);
  const groups = categoryTotals(lines);
  const total = positiveCost(project.totalCost) || positiveCost([...groups.values()].reduce((sum, amount) => sum + amount, 0));
  const target = project.status === 'archived' && snapshot?.fact
    ? snapshot : pricedProject(project, projectPricingBasis(project), total);
  const { basis, dims } = target;
  const reviewItems = [...target.issues];
  if (!basis.type) reviewItems.push('项目类型待核对');
  if (!target.totalCost && !reviewItems.includes('总造价待核对')) reviewItems.push('总造价待核对');
  const peers = reviewItems.length ? [] : samples.filter(row => row.project.id !== project.id
    && row.dims.region === dims.region
    && Object.keys(PRICING_FIELDS).every(key => row.dims[key] === dims[key])
    && BUSINESS_FIELDS.every(key => row.dims[key] === dims[key]));
  const pool = buildIndicators(peers, facts, filters, options);
  const metrics = PROJECT_METRICS.map(metric => {
    const value = target[metric.key];
    const indicator = Number.isFinite(value) ? pool.find(item => item.metricKey === metric.key) : undefined;
    const unit = metricUnit(basis.currency, metric.suffix);
    const scopeIssue = metric.key === 'areaCost' ? '建筑面积与费用范围待确认' : '日处理量与费用范围待确认';
    const confirmed = metric.key === 'areaCost' ? basis.areaScopeConfirmed : basis.capacityScopeConfirmed;
    const issue = metric.key !== 'totalCost' && !confirmed ? scopeIssue : '';
    return {
      key: metric.key, label: `${metric.name}(${unit})`, unit, value, indicator, issue,
      status: benchmarkStatus(value, indicator, Boolean(reviewItems.length || issue)),
    };
  });
  const deviations = [...groups.entries()].flatMap(([category, amount]) => {
    const indicator = pool.find(item => item.metricKey === 'categoryCost' && item.category === category);
    if (!indicator) return [];
    return [{ category, amount, median: indicator.median, delta: amount - indicator.median, ratio: amount / target.totalCost * 100 }];
  }).sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));
  const main = metrics[0];
  return {
    project, dims, basis, reviewItems, sampleCount: main.indicator?.n || 0,
    confidence: main.indicator?.confidence || '无样本', metrics, deviations,
    conclusion: benchmarkConclusion(main, reviewItems),
  };
}

function benchmarkConclusion(total, reviewItems) {
  if (reviewItems.length) return `待核对：${reviewItems.join('、')}。`;
  if (!total.indicator) return '当前条件下没有同口径历史样本。';
  const diff = (total.value - total.indicator.median) / total.indicator.median * 100;
  return `本项目总造价较同类中位数${diff >= 0 ? '高' : '低'} ${Math.abs(diff).toFixed(1)}%，${total.status.label}。`;
}

export function estimateFromIndicators(indicators, input = {}) {
  function results(key, scale) {
    if (!Number.isFinite(scale) || scale <= 0) return [];
    return indicators.filter(item => item.metricKey === key).map(item => ({
      low: item.p25 * scale, mid: item.median * scale, high: item.p75 * scale,
      n: item.n, currency: item.currency, indicator: item,
    }));
  }
  return {
    byArea: results('areaCost', Number(input.area)),
    byWater: results('waterCost', Number(input.dailyCapacity) * 10000),
  };
}

async function readReferenceData(options = {}, repos = { projectRepo, dataFactRepo, dataCandidateRepo }) {
  const [projects, facts, candidates] = await Promise.all([
    repos.projectRepo.all(), repos.dataFactRepo.all(), options.includeCandidates ? repos.dataCandidateRepo.all() : [],
  ]);
  return { projects, facts: [...facts, ...candidates] };
}

export const indicatorService = {
  async list(filters = {}, options = {}) {
    const { projects, facts } = await readReferenceData(options);
    return analyzeReferenceSamples(projects, facts, filters, options).indicators;
  },
  async recompute(options = {}, repos) {
    if (!repos) return transactRecords(workspace => this.recompute(options, workspace));
    const { projects, facts } = await readReferenceData(options, repos);
    const { indicators } = analyzeReferenceSamples(projects, facts, {}, options);
    await repos.indicatorRepo.replaceAll(indicators);
    return indicators;
  },
  async benchmarkProject(projectId, filters = {}, options = {}) {
    const [{ projects, facts }, lines] = await Promise.all([readReferenceData(), boqRepo.byProject(projectId)]);
    const project = projects.find(item => item.id === projectId);
    return project ? compareReferenceProject(project, lines, referenceProjectRows(projects, facts), facts, filters, options) : null;
  },
  async estimate(filters = {}, input = {}, options = {}) {
    return estimateFromIndicators(await this.list(filters, options), input);
  },
  async byTypeKey(typeKey) {
    return (await this.list()).filter(indicator => indicator.typeKey === typeKey);
  },
  projectDims,
};
