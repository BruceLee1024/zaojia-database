import assert from 'node:assert/strict';
import {
  aggregateReferenceProjects, analyzeReferenceSamples, compareReferenceProject, estimateFromIndicators,
  indicatorService, projectRegionLabel, referenceProjectRows,
} from '../assets/services/indicatorService.js?v=6.15';
import { projectRepo, boqRepo, dataFactRepo, indicatorRepo } from '../assets/data/repository.js?v=6.15';
import { explainIndicators } from '../assets/services/aiAssistService.js?v=6.15';
import { tryLocalCommand } from '../assets/ai/localCommands.js?v=6.15';

const base = {
  type: '污水处理厂', status: 'archived', area: 100, dailyCapacity: 1, scale: '小型', structure: '钢筋砼',
  currency: 'CNY', pricingRegion: { province: '江苏', city: '南京' }, priceYear: '2026',
  stage: '投标报价', taxIncluded: true, costScope: '建安工程费',
  areaScopeConfirmed: true, capacityScopeConfirmed: true,
};

const sample = (id, name, fields = {}) => ({ ...base, id, name, ...fields });

export async function testIndicatorAggregation() {
  const cny = sample('bid', '江苏人民币投标');
  const usd1 = sample('usd1', '浙江美元预算', { currency: 'USD', stage: '预算', pricingRegion: { province: '浙江', city: '杭州' }, priceYear: '2025' });
  const usd2 = sample('usd2', '江苏美元结算', { currency: 'USD', stage: '结算参考', priceYear: '2024' });
  const mixed = [cny, usd1, usd2];
  const mixedFacts = [formalFact('bid', 1000), formalFact('usd1', 3000), formalFact('usd2', 5000)];
  assert.equal(projectRegionLabel(cny), '江苏 · 南京');
  assert.equal(projectRegionLabel(cny, 'province'), '江苏');
  assert.equal(projectRegionLabel(cny, 'district'), '未填写');

  const groups = aggregateReferenceProjects(mixed, mixedFacts, 'type');
  assert.deepEqual(groups.map(row => [row.currency, row.total.median, row.projectIds]), [
    ['USD', 4000, ['usd1', 'usd2']], ['CNY', 1000, ['bid']],
  ]);
  assert.deepEqual(groups[0].samples.map(row => [row.dims.region, row.dims.year, row.dims.stage]), [
    ['浙江 · 杭州', '2025', '预算'], ['江苏 · 南京', '2024', '结算参考'],
  ]);
  const filters = { region: '江苏', stage: '投标报价', year: '2026' };
  const aggregated = aggregateReferenceProjects(mixed, mixedFacts, 'province', filters);
  assert.deepEqual(aggregated.map(row => [row.key, row.count, row.currency, row.total.median]), [['江苏', 1, 'CNY', 1000]]);
  assert.equal(aggregated[0].area.median, 10);
  assert.equal(aggregated[0].water.median, 0.1);

  const projects = [
    ...mixed,
    sample('settlement', '江苏人民币结算', { stage: '结算参考' }),
    sample('past', '江苏人民币旧年投标', { priceYear: '2025' }),
    sample('differentRegion', '浙江人民币投标', { pricingRegion: { province: '浙江' } }),
    sample('legacy', '旧案例', { taxIncluded: null, costScope: '', priceYear: '', archivedAt: '2026-01-01' }),
    sample('unconfirmed', '规模待核对', { areaScopeConfirmed: false, capacityScopeConfirmed: false }),
    sample('noFact', '旧案例未回填', { totalCost: 200 }),
    sample('target', '美国项目', { status: 'doing', totalCost: 6000, currency: 'USD', stage: '结算参考', priceYear: '2024' }),
  ];
  const facts = [
    ...mixedFacts, formalFact('settlement', 9000), formalFact('past', 2000), formalFact('differentRegion', 7000),
    formalFact('legacy', 80000), formalFact('unconfirmed', 3000),
    { ...formalFact('bid', 900000), id: 'older', updatedAt: '2025-01-01' },
    { ...formalFact('bid', 700000), id: 'candidate', status: 'candidate', updatedAt: '2030-01-01' },
    { ...formalFact('usd2', 400, 'category_cost'), payload: { category: '土方', amount: 400 } },
  ];
  const full = analyzeReferenceSamples(projects, facts);
  const cnyEstimates = estimateFromIndicators(full.indicators, { area: 100, dailyCapacity: 1 }).byArea.filter(row => row.currency === 'CNY');
  assert.deepEqual(cnyEstimates.map(row => [row.indicator.region, row.indicator.year, row.indicator.stage, row.mid, row.indicator.sampleProjectIds]), [
    ['江苏 · 南京', '2026', '投标报价', 1000, ['bid']],
    ['江苏 · 南京', '2026', '结算参考', 9000, ['settlement']],
    ['江苏 · 南京', '2025', '投标报价', 2000, ['past']],
    ['浙江', '2026', '投标报价', 7000, ['differentRegion']],
  ], '同币种也必须按阶段、年份和地区各组估算');

  const filtered = analyzeReferenceSamples(projects, facts, filters);
  const total = filtered.indicators.find(item => item.metricKey === 'totalCost');
  assert.deepEqual(total.sampleProjectIds, ['bid', 'unconfirmed']);
  assert.equal(total.median, 2000);
  assert.deepEqual(filtered.indicators.find(item => item.metricKey === 'areaCost').sampleProjectIds, ['bid']);
  assert.ok(full.reviewItems.find(item => item.project.id === 'legacy').reasons.includes('计价期待核对'));
  assert.ok(filtered.reviewItems.find(item => item.project.id === 'unconfirmed').reasons.includes('建筑面积与费用范围待确认'));
  const cases = referenceProjectRows(projects, facts);
  assert.equal(cases.find(row => row.project.id === 'noFact').totalCost, 200);
  assert.equal(cases.find(row => row.project.id === 'legacy').totalCost, 80000);
  const noSelf = compareReferenceProject(cny, [], cases, facts);
  assert.deepEqual(noSelf.metrics[0].indicator.sampleProjectIds, ['unconfirmed']);
  assert.equal(noSelf.metrics[1].status.label, '无同口径样本');
  assert.ok(compareReferenceProject(projects.find(p => p.id === 'legacy'), [], cases, facts).reviewItems.length);

  const previousWindow = globalThis.window;
  const previousStorage = globalThis.localStorage;
  const memory = new Map();
  globalThis.window = { idbKeyval: { get: async key => memory.get(key), set: async (key, rows) => memory.set(key, rows) } };
  globalThis.localStorage = { getItem: () => null, setItem: () => {} };
  try {
    await projectRepo.replaceAll(projects);
    await dataFactRepo.replaceAll(facts);
    await boqRepo.replaceAll([{ id: 'target-line', projectId: 'target', name: '土方', majorCategory: '土方', qty: 1, unitPrice: 800, amount: 800 }]);
    await indicatorRepo.replaceAll([{ typeKey: '旧指标缓存', metric: '总造价(元)', median: 999999, n: 50 }]);
    const estimates = await indicatorService.estimate(filters, { area: 100, dailyCapacity: 1 });
    assert.equal(estimates.byArea.length, 1);
    assert.equal(estimates.byArea[0].mid, 1000);
    assert.equal(estimates.byWater[0].mid, 1000);
    const explanation = explainIndicators({ estimate: await indicatorService.estimate({}, { area: 100 }) }).summary;
    for (const value of ['投标报价', '结算参考', '建安工程费', 'CNY', 'USD', '3,000.00', '江苏人民币结算']) assert.ok(explanation.includes(value));
    const localEstimate = await tryLocalCommand('估算污水厂建筑面积 100 ㎡');
    for (const value of ['100 ㎡', '9,000.00 CNY', '5,000.00 USD', '江苏人民币投标', '结算参考']) assert.ok(localEstimate.msg.includes(value), value);
    const localBenchmark = await tryLocalCommand('美国项目对标');
    assert.match(localBenchmark.msg, /\$ 800\.00，同类中位 \$ 400\.00/);
    assert.ok(localBenchmark.msg.includes('江苏美元结算'));
  } finally {
    globalThis.window = previousWindow;
    globalThis.localStorage = previousStorage;
  }
}

function formalFact(projectId, totalCost, factType = 'project_cost') {
  return {
    id: `${factType}:${projectId}`, sourceId: projectId, projectId, status: 'formal',
    sourceType: 'archived_project', factType, payload: { totalCost }, updatedAt: '2026-11-01',
  };
}
