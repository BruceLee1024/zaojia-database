import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { exportCostEstimateExcel } from '../assets/data/excel.js?v=6.15';
import {
  calculateCostAmount,
  calculateControlPriceDiscount,
  costEstimationService,
  COST_SOURCE_OPTIONS,
  hasCostPrice,
  normalizeCostSettings,
  normalizeCostSourceReference,
  summarizeCostEstimate,
} from '../assets/services/costEstimationService.js?v=test-cost-estimation';
import { costSourceReferenceService, rankHistoryReferences, rankIndicatorReferences, rankQuotaReferences, rankResourceReferences } from '../assets/services/costSourceReferenceService.js?v=test-cost-source-reference';
import { generateCostSuggestions } from '../assets/services/costAiEstimationService.js?v=test-cost-ai';

export function testCostEstimationMath() {
  const emptySummary = summarizeCostEstimate([], {});
  assert.equal(emptySummary.decisionReady, false, '空清单不应该显示已达到目标利润');

  const lines = [
    { id: 'priced', qty: 10, factor: 1, unitPrice: 100, amount: 1000, costUnitPrice: 70 },
    { id: 'missing', qty: 5, factor: 1, unitPrice: 100, amount: 500 },
    { id: 'excluded', qty: 2, factor: 1, unitPrice: 100, amount: 200, costUnitPrice: 50, costIncluded: false },
  ];
  const summary = summarizeCostEstimate(lines, {
    taxRate: 9, measureRate: 2, targetProfitRate: 10, provisionalAmount: 100, otherAmount: 50, recoveryAmount: 20,
  });
  assert.equal(summary.fullBidTotal, 1700);
  assert.equal(summary.bidTotal, 1500);
  assert.equal(summary.excludedBidTotal, 200);
  assert.equal(summary.directCost, 700);
  assert.equal(summary.measureCost, 14);
  assert.equal(summary.preTaxCost, 844);
  assert.equal(summary.taxAmount, 75.96);
  assert.equal(summary.totalCost, 919.96);
  assert.equal(summary.expectedProfit, 580.04);
  assert.equal(summary.profitMargin, 580.04 / 1500);
  assert.equal(summary.coverage, 0.5);
  assert.equal(summary.valueCoverage, 2 / 3);
  assert.equal(summary.missingCount, 1);
  assert.equal(summary.missingBidAmount, 500);
  assert.equal(summary.pendingCount, 0);
  assert.equal(summary.targetCost, 1350);
  assert.equal(summary.costHeadroom, 430.04);
  assert.equal(summary.decisionReady, false);

  assert.equal(hasCostPrice({ costUnitPrice: 0 }), true, '显式零成本不是缺价');
  assert.equal(hasCostPrice({ costUnitPrice: -20 }), true, '回收或冲减允许负成本');
  assert.equal(hasCostPrice({ costUnitPrice: '' }), false);
  assert.equal(calculateCostAmount({ qty: 3, factor: 1.1, costUnitPrice: -20 }), -66);
  assert.equal(COST_SOURCE_OPTIONS.some(option => option.value === 'enterprise_quota'), true);
  assert.equal(COST_SOURCE_OPTIONS.some(option => option.value === 'control_price_discount'), true);
  assert.equal(calculateControlPriceDiscount(100, 10), 90);
  assert.equal(calculateControlPriceDiscount(123.45, 8.5), 112.96);
  assert.throws(() => calculateControlPriceDiscount(100, 100), /下浮率/);
  assert.throws(() => calculateControlPriceDiscount(-1, 10), /控制综合单价/);
  const normalizedReference = normalizeCostSourceReference({ id: 'history:1', type: 'history', label: '历史项目 A', unitPrice: 88 }, 'history');
  assert.equal(normalizedReference.id, 'history:1');
  assert.equal(normalizedReference.unitPrice, 88);
  assert.equal(Number.isNaN(Date.parse(normalizedReference.linkedAt)), false);
  assert.throws(() => normalizeCostSourceReference({ id: 'x', type: 'resource', label: '错误来源' }, 'history'), /不一致/);
  const quotaReference = normalizeCostSourceReference({
    id: 'enterprise-quota:q1', type: 'enterprise_quota', sourceId: 'q1', quotaItemId: 'q1', label: 'TJ-5 · C30混凝土',
    version: '2026-A', breakdown: { 人工: 12, 材料: 55 }, unitPrice: 75,
  }, 'enterprise_quota');
  assert.equal(quotaReference.quotaItemId, 'q1');
  assert.equal(quotaReference.version, '2026-A');
  assert.deepEqual(quotaReference.breakdown, { 人工: 12, 材料: 55 });
  const controlPriceReference = normalizeCostSourceReference({
    id: 'control-price-discount:1', type: 'control_price_discount', label: '控制价下浮 10%',
    baseUnitPrice: 100, rate: 10, priceBasis: '含税控制价', unitPrice: 90,
  }, 'control_price_discount');
  assert.equal(controlPriceReference.baseUnitPrice, 100);
  assert.equal(controlPriceReference.rate, 10);
  assert.equal(controlPriceReference.priceBasis, '含税控制价');
  assert.equal(controlPriceReference.unitPrice, 90);
  assert.deepEqual(normalizeCostSettings({ taxRate: '', measureRate: '', provisionalAmount: '' }), {
    taxRate: 9, measureRate: 2, targetProfitRate: 8, riskCostRatio: 90, quoteFactorRate: 85, provisionalAmount: 0, otherAmount: 0, recoveryAmount: 0,
  });
  assert.throws(() => normalizeCostSettings({ taxRate: 101 }), /费率/);
  assert.throws(() => normalizeCostSettings({ recoveryAmount: -1 }), /不能为负数/);
  assert.throws(() => normalizeCostSettings({ targetProfitRate: 100 }), /目标利润率/);
  assert.throws(() => normalizeCostSettings({ riskCostRatio: 0 }), /预警线/);
  assert.throws(() => normalizeCostSettings({ quoteFactorRate: 201 }), /折算默认比例/);

  const reviewSummary = summarizeCostEstimate([
    { qty: 1, amount: 100, costUnitPrice: 70, costReviewStatus: 'pending' },
  ], { taxRate: 0, measureRate: 0, targetProfitRate: 20 });
  assert.equal(reviewSummary.pendingCount, 1);
  assert.equal(reviewSummary.pendingBidAmount, 100);
  assert.equal(reviewSummary.riskBidAmount, 100);
  assert.equal(reviewSummary.decisionReady, false);
  assert.equal(reviewSummary.targetCost, 80);
  assert.equal(reviewSummary.costHeadroom, 10);
  assert.equal(reviewSummary.minimumBidForTarget, 87.5);

  const customFactorSuggestion = generateCostSuggestions([
    { id: 'no-reference', name: '临时设施', unit: '项', unitPrice: 100 },
  ], { quoteFactorRate: 70 });
  assert.equal(customFactorSuggestion.suggestions[0].suggestedPrice, 70);
  assert.equal(customFactorSuggestion.suggestions[0].reason.includes('70%'), true);

  const history = rankHistoryReferences(
    { id: 'current', projectId: 'p-current', code: 'TJ-5', name: 'C30混凝土', unit: 'm³' },
    [{ id: 'p-old', name: '方兴大道', status: 'archived', archivedAt: '2025-01-01', currency: 'CNY' }],
    [{ id: 'old-line', projectId: 'p-old', code: 'TJ-5', name: 'C30混凝土', unit: 'm³', costUnitPrice: 86 }],
    { id: 'p-current', currency: 'CNY' },
  );
  assert.equal(history[0].sourceId, 'old-line');
  assert.equal(history[0].unitPrice, 86);
  assert.equal(history[0].canApplyPrice, true);

  const quotas = rankQuotaReferences(
    { code: 'TJ-5', name: 'C30混凝土', unit: 'm³' },
    [{ id: 'q1', code: 'TJ-5', name: 'C30混凝土', unit: 'm³', category: '土建', priceTotal: 75, version: '2026-A', currency: 'CNY', breakdown: { 人工: 12, 材料: 55, 机械: 8 } }],
    { currency: 'CNY' },
  );
  assert.equal(quotas[0].source, 'enterprise_quota');
  assert.equal(quotas[0].quotaItemId, 'q1');
  assert.equal(quotas[0].unitPrice, 75);
  assert.equal(quotas[0].canApplyPrice, true);
  assert.equal(quotas[0].detail.includes('人工 12'), true);
  assert.equal(rankQuotaReferences({ name: 'C30混凝土', unit: 'm²' }, [{ id: 'q2', name: 'C30混凝土', unit: 'm³', priceTotal: 75 }])[0].canApplyPrice, false);
  assert.equal(rankQuotaReferences({ name: '临时设施', unit: '项' }, [{ id: 'q3', name: '人工挖土', unit: 'm³', priceTotal: 30 }]).length, 1, '无自动匹配时仍应允许人工选择企业定额');

  const resources = rankResourceReferences(
    { name: 'C30混凝土', unit: 'm³' },
    [{ id: 'r1', name: 'C30商品混凝土', unit: 'm³', preferredPriceId: 'rp1' }],
    [{ id: 'rp1', resourceId: 'r1', unitPrice: 420, taxIncluded: false, sourceType: 'supplier_quote', priceDate: '2000-01-01', status: 'active', currency: 'CNY' }],
    { currency: 'CNY' },
  );
  assert.equal(resources[0].sourceId, 'rp1');
  assert.equal(resources[0].canApplyPrice, true);

  const indicators = rankIndicatorReferences(
    { name: '混凝土工程' },
    [{ typeKey: '公共建筑', metric: '分项造价-混凝土(元)', category: '混凝土', median: 1000, n: 6, confidence: '中可信' }],
  );
  assert.equal(indicators[0].canApplyPrice, false, '经验指标只作校核依据，不应直接覆盖清单单价');

  const aiSuggestions = generateCostSuggestions([
    { id: 'ai-history', projectId: 'p-current', code: 'TJ-5', name: 'C30混凝土', unit: 'm³', unitPrice: 100 },
    { id: 'ai-factor', projectId: 'p-current', name: '临时设施', unit: '项', unitPrice: 1000 },
  ], {
    projects: [{ id: 'p-old', name: '历史案例', status: 'archived', currency: 'CNY' }, { id: 'p-current', currency: 'CNY' }],
    allLines: [{ id: 'history-line', projectId: 'p-old', code: 'TJ-5', name: 'C30混凝土', unit: 'm³', costUnitPrice: 72 }],
    resources: [], prices: [],
  });
  assert.equal(aiSuggestions.suggestions.length, 2);
  assert.equal(aiSuggestions.suggestions[0].suggestedPrice, 72);
  assert.equal(aiSuggestions.suggestions[0].costSource, 'history');
  assert.equal(aiSuggestions.suggestions[0].confidence, 'high');
  assert.equal(aiSuggestions.suggestions[0].apply, true);
  assert.equal(aiSuggestions.suggestions[1].suggestedPrice, 850);
  assert.equal(aiSuggestions.suggestions[1].confidence, 'low');
  assert.equal(aiSuggestions.suggestions[1].apply, false);

  const quotaAiSuggestions = generateCostSuggestions([
    { id: 'ai-quota', projectId: 'p-current', code: 'TJ-5', name: 'C30混凝土', unit: 'm³', unitPrice: 100 },
  ], {
    quotas: [{ id: 'q1', code: 'TJ-5', name: 'C30混凝土', unit: 'm³', priceTotal: 75, version: '2026-A', currency: 'CNY' }],
    projects: [{ id: 'p-current', currency: 'CNY' }], allLines: [], resources: [], prices: [],
  });
  assert.equal(quotaAiSuggestions.suggestions[0].costSource, 'enterprise_quota');
  assert.equal(quotaAiSuggestions.suggestions[0].suggestedPrice, 75);
  assert.equal(quotaAiSuggestions.suggestions[0].costSourceRef.quotaItemId, 'q1');
}

const priceProject = { id: 'cost-project', name: '成本测算项目', status: 'doing', totalCost: 1000, currency: 'CNY', pricingDate: '2020-06-01', pricingRegion: { province: '江苏', city: '南京' } };
const material = { id: 'r', name: 'C30混凝土', unit: 'm³', status: 'active' };
const validPrice = { id: 'valid', resourceId: material.id, unitPrice: 320, taxIncluded: false, currency: 'CNY', status: 'active', region: { province: '江苏' }, priceDate: '2000-01-01', validTo: '2099-01-01' };
const referencePrices = [
  validPrice,
  { ...validPrice, id: 'usd', currency: 'USD', unitPrice: 10 },
  { ...validPrice, id: 'expired', validTo: '2021-01-01' },
  { ...validPrice, id: 'date', validFrom: '2021-01-01' },
  { ...validPrice, id: 'region', region: { province: '江苏', city: '苏州' } },
  { ...validPrice, id: 'project', projectId: 'another-project' },
  { ...validPrice, id: 'withdrawn', status: 'withdrawn' },
  { ...validPrice, id: 'unknown', currency: '' },
];

function assertResourcePricingReasons(references) {
  assert.equal(references.find(item => item.sourceId === 'valid').canApplyPrice, true);
  const expected = [
    ['usd', '币种不一致'], ['expired', '价格已过期'], ['date', '未覆盖项目计价日期'],
    ['region', '地区与项目不匹配'], ['project', '限定用于其他项目'], ['withdrawn', '已撤回'], ['unknown', '币种待核对'],
  ];
  for (const [id, reason] of expected) {
    const item = references.find(row => row.sourceId === id);
    assert.equal(item.canApplyPrice, false, id);
    assert.ok(item.applyIssues.some(text => text.includes(reason)), id);
  }
}

export async function testCostEstimationPersistence() {
  const memory = new Map();
  const previousWindow = globalThis.window;
  const previousLocalStorage = globalThis.localStorage;
  globalThis.localStorage = {
    getItem: key => memory.get(`local:${key}`) ?? null,
    setItem: (key, value) => memory.set(`local:${key}`, value),
  };
  globalThis.window = {
    idbKeyval: {
      get: async key => memory.get(key),
      set: async (key, value) => memory.set(key, value),
    },
  };
  const repo = await import('../assets/data/repository.js?v=6.15');
  const pastProject = { id: 'cost-past', name: '历史项目', status: 'archived', currency: 'CNY', pricingRegion: priceProject.pricingRegion };
  await repo.projectRepo.replaceAll([priceProject, pastProject]);
  await repo.boqRepo.replaceAll([
    { id: 'cost-line-1', projectId: 'cost-project', name: '池壁', unit: 'm³', qty: 10, factor: 1, unitPrice: 100, amount: 1000 },
    { id: 'cost-line-old', projectId: pastProject.id, name: '池壁', unit: 'm³', costUnitPrice: 68 },
  ]);

  const updated = await costEstimationService.updateLine('cost-line-1', {
    costUnitPrice: 72, costSource: 'history', costNote: '同地区历史项目', costReviewStatus: 'reviewed',
  });
  assert.equal(updated.costAmount, 720);
  assert.equal(updated.costSource, 'history');
  await costEstimationService.updateSettings('cost-project', { taxRate: 9, measureRate: 2, recoveryAmount: 10 });
  const loaded = await costEstimationService.load('cost-project');
  assert.equal(loaded.summary.directCost, 720);
  assert.equal(loaded.summary.totalCost, 789.6);

  const count = await costEstimationService.applyQuoteFactor('cost-project', 0.8, { onlyMissing: false });
  assert.equal(count, 1);
  const factored = (await repo.boqRepo.byProject('cost-project'))[0];
  assert.equal(factored.costUnitPrice, 80);
  assert.equal(factored.costReviewStatus, 'pending');
  assert.equal(factored.costSource, 'quote_factor');

  await costEstimationService.updateLine('cost-line-1', { costUnitPrice: null });
  const aiCount = await costEstimationService.applyAiSuggestions('cost-project', [{
    lineId: 'cost-line-1', suggestedPrice: 68, costSource: 'history', sourceLabel: '历史项目 · 池壁', reason: '同编码同单位历史内部成本价',
    costSourceRef: { id: 'history:cost-line-old', sourceId: 'cost-line-old', type: 'history', label: '历史项目 · 池壁', unitPrice: 68 },
  }]);
  assert.equal(aiCount, 1);
  const aiPriced = (await repo.boqRepo.byProject('cost-project'))[0];
  assert.equal(aiPriced.costUnitPrice, 68);
  assert.equal(aiPriced.costReviewStatus, 'pending');
  assert.equal(aiPriced.costSourceRef.id, 'history:cost-line-old');
  assert.equal(aiPriced.costNote.includes('AI建议：'), true);

  const lines = ['manual-price', 'ai-price', 'withdrawn-price'].map(id => ({ id, projectId: priceProject.id, name: material.name, unit: material.unit, qty: 2, amount: 800, unitPrice: 400 }));
  await repo.boqRepo.replaceAll(lines);
  const expiring = { ...validPrice, id: 'confirm-vs-preview', resourceId: 'second-material' };
  const secondMaterial = { ...material, id: 'second-material', name: '不锈钢管' };
  await repo.resourceRepo.replaceAll([material, secondMaterial]);
  await repo.resourcePriceRepo.replaceAll([...referencePrices, expiring]);
  await repo.boqRepo.update('withdrawn-price', { name: secondMaterial.name });
  const manual = lines[0];
  const references = await costSourceReferenceService.list(manual, 'resource');
  assertResourcePricingReasons(references);
  const valid = references.find(item => item.sourceId === 'valid');
  const foreign = references.find(item => item.sourceId === 'usd');
  const costPatch = reference => ({ costSource: 'resource', costSourceRef: reference, costUnitPrice: reference.unitPrice, costReviewStatus: 'pending' });
  await assert.rejects(() => costEstimationService.updateLine(manual.id, costPatch(foreign)), /币种不一致/);
  const cited = await costEstimationService.updateLine(manual.id, { costSource: 'resource', costSourceRef: { ...foreign, mode: 'cite' } });
  assert.equal(hasCostPrice(cited), false);
  assert.equal(cited.costSourceRef.currency, 'USD');
  assert.equal(cited.costSourceRef.mode, 'cite');
  const applied = await costEstimationService.updateLine(manual.id, costPatch(valid));
  assert.equal(applied.costAmount, 640);
  assert.equal(applied.costSourceRef.validTo, '2099-01-01');

  const aiContext = { projects: [priceProject], resources: [material, secondMaterial], prices: [...referencePrices, expiring] };
  const suggestions = generateCostSuggestions(await repo.boqRepo.byProject(priceProject.id), aiContext).suggestions;
  assert.deepEqual(suggestions.map(row => row.costSourceRef.sourceId), ['valid', expiring.id]);
  await assert.rejects(() => costEstimationService.applyAiSuggestions(priceProject.id, [
    { ...suggestions[0], suggestedPrice: valid.unitPrice + 1 },
  ]), /带入单价与来源单价不一致/);
  assert.equal(hasCostPrice(await repo.boqRepo.findById('ai-price')), false);
  const invalidOnly = generateCostSuggestions([manual], { ...aiContext, prices: referencePrices.filter(item => item.id !== 'valid') }).suggestions[0];
  assert.equal(invalidOnly.costSource, 'quote_factor');
  assert.equal(invalidOnly.apply, false);
  await repo.resourcePriceRepo.update(expiring.id, { status: 'withdrawn' });
  await assert.rejects(() => costEstimationService.updateLine('withdrawn-price', costPatch(suggestions[1].costSourceRef)), /价格已撤回/);
  await assert.rejects(() => costEstimationService.applyAiSuggestions(priceProject.id, suggestions), /价格已撤回/);
  assert.equal(hasCostPrice(await repo.boqRepo.findById('ai-price')), false, '同一批中的失效报价不得导致部分写入');
  assert.equal(await costEstimationService.applyAiSuggestions(priceProject.id, [suggestions[0]]), 1);
  assert.equal((await repo.boqRepo.findById('ai-price')).costSourceRef.sourceId, 'valid');

  await repo.projectRepo.update('cost-project', { status: 'archived' });
  await assert.rejects(() => costEstimationService.updateLine('manual-price', { costUnitPrice: 70 }), /只读状态/);
  await testResourceTaxAndManualReplacement(repo);
  globalThis.window = previousWindow;
  globalThis.localStorage = previousLocalStorage;
}

async function testResourceTaxAndManualReplacement(repo) {
  const project = { ...priceProject, id: 'supplier-tax', costSettings: { taxRate: 9, measureRate: 0 } };
  const line = { id: 'priced-by-supplier', projectId: project.id, name: material.name, unit: material.unit, qty: 1, amount: 150, unitPrice: 150 };
  const gross = { ...validPrice, id: 'gross-nine', unitPrice: 109, taxIncluded: true, taxRate: 9 };
  const unknownRate = { ...gross, id: 'unknown-rate', taxRate: 0 };
  const unknownTaxStatus = { ...gross, id: 'unknown-status', taxIncluded: undefined };
  const prices = [gross, unknownRate, unknownTaxStatus];
  await repo.projectRepo.upsert(project);
  await repo.resourcePriceRepo.replaceAll(prices);
  await repo.boqRepo.upsert(line);
  const candidates = await costSourceReferenceService.list(line, 'resource');
  const supplier = candidates.find(row => row.sourceId === gross.id);
  const onlyCite = candidates.find(row => row.sourceId === unknownRate.id);
  assert.deepEqual([supplier.sourceUnitPrice, supplier.taxRate, supplier.unitPrice, supplier.canApplyPrice], [109, 9, 100, true]);
  assert.deepEqual([onlyCite.sourceUnitPrice, onlyCite.unitPrice, onlyCite.canApplyPrice], [109, null, false]);
  assert.ok(onlyCite.applyIssues.includes('含税资源价的来源税率待核对'));
  assert.ok(candidates.find(row => row.sourceId === unknownTaxStatus.id).applyIssues.includes('来源报价的含税状态待核对'));

  const patch = { costSource: 'resource', costSourceRef: supplier, costUnitPrice: 100, costReviewStatus: 'pending' };
  await assert.rejects(() => costEstimationService.updateLine(line.id, { ...patch, costUnitPrice: 109 }), /带入单价与来源单价不一致/);
  await assert.rejects(() => costEstimationService.updateLine(line.id, { ...patch, costSourceRef: onlyCite }), /来源税率待核对/);
  const cited = await costEstimationService.updateLine(line.id, { costSource: 'resource', costSourceRef: { ...onlyCite, mode: 'cite' } });
  assert.deepEqual([cited.costSourceRef.mode, cited.costSourceRef.sourceUnitPrice, hasCostPrice(cited)], ['cite', 109, false]);

  const applied = await costEstimationService.updateLine(line.id, { ...patch, costNote: '引用：供应商报价\n工地交货' });
  assert.deepEqual([applied.costSourceRef.sourceUnitPrice, applied.costSourceRef.unitPrice, applied.costSourceRef.taxRate], [109, 100, 9]);
  const { summary } = await costEstimationService.load(project.id);
  assert.deepEqual([summary.directCost, summary.taxAmount, summary.totalCost], [100, 9, 109]);
  const verified = await costEstimationService.updateLine(line.id, { costReviewStatus: 'reviewed' }, { expectedCostUnitPrice: 100 });
  assert.equal(verified.costSourceRef.id, supplier.id);
  const manual = await costEstimationService.updateLine(line.id, { costUnitPrice: 80, costSource: 'resource', costReviewStatus: 'reviewed' });
  assert.deepEqual([manual.costSource, manual.costSourceRef, manual.costReviewStatus, manual.costNote], ['manual', null, 'pending', '工地交货']);
  assert.equal((await costEstimationService.load(project.id)).summary.decisionReady, false);
  await assert.rejects(() => costEstimationService.updateLine(line.id, { costReviewStatus: 'reviewed' }, { expectedCostUnitPrice: 100 }), /成本单价已变化/);
  await costEstimationService.updateLine(line.id, { costReviewStatus: 'reviewed' }, { expectedCostUnitPrice: 80 });
  assert.equal((await costEstimationService.load(project.id)).summary.decisionReady, true);

  await costEstimationService.updateLine(line.id, { costUnitPrice: null });
  const [ai] = generateCostSuggestions([line], { projects: [project], resources: [material], prices }).suggestions;
  assert.deepEqual([ai.costSource, ai.suggestedPrice, ai.costSourceRef.sourceUnitPrice], ['resource', 100, 109]);
  assert.equal(await costEstimationService.applyAiSuggestions(project.id, [ai]), 1);
  assert.equal((await costEstimationService.load(project.id)).summary.totalCost, 109);
  assert.equal(await costEstimationService.applyQuoteFactor(project.id, 0.8, { onlyMissing: false }), 1);
  const factored = await repo.boqRepo.findById(line.id);
  assert.deepEqual([factored.costUnitPrice, factored.costSource, factored.costSourceRef, factored.costReviewStatus],
    [120, 'quote_factor', null, 'pending']);
}

export async function testCostWorkbookMatchesCurrentQuantity() {
  const xlsx = createRequire(import.meta.url)('../assets/vendor/xlsx/xlsx.full.min.js');
  const previousXlsx = globalThis.XLSX;
  let exported;
  globalThis.XLSX = { ...xlsx, writeFile: book => { exported = book; } };
  try {
    const lines = [{ name: '泵', qty: 3, factor: 1, amount: 2400, costUnitPrice: 600, costAmount: 1200 }];
    await exportCostEstimateExcel({ name: '泵站' }, lines, summarizeCostEstimate(lines));
    const summary = xlsx.utils.sheet_to_json(exported.Sheets['测算汇总'], { header: 1 });
    const detail = xlsx.utils.sheet_to_json(exported.Sheets['清单覆价明细'], { header: 1 });
    assert.equal(summary.find(row => row[0] === '直接成本')[1], 1800);
    assert.deepEqual(detail[1].slice(8, 11), [600, 1800, 0.75]);
  } finally {
    globalThis.XLSX = previousXlsx;
  }
}
